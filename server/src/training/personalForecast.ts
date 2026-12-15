import type { Db } from '../db/index.ts';
import type { TopicEvidence } from '../../../shared/src/trainingProfile.ts';
import { canonicalTopics } from './profile.ts';
import { problemIdentity } from '../problems/identity.ts';
import { cfBaselineSignal, populationForecast, type SolveModel } from './solveModel.ts';

type Observation = { session: number; probability: number; accepted: boolean };
export type PersonalAdjustment = { logOdds: number; count: number };

function adjust(p: number, offset: number): number {
  return 1 / (1 + (1 / p - 1) * Math.exp(-offset));
}

function fitOffset(rows: Observation[]) {
  let offset = 0;
  for (let i = 0; i < 18; i++) {
    let gradient = offset * 4;
    let curvature = 4;
    for (const row of rows) {
      const predicted = adjust(row.probability, offset);
      gradient += predicted - Number(row.accepted);
      curvature += predicted * (1 - predicted);
    }
    offset -= gradient / curvature;
  }
  return Math.max(-1.5, Math.min(1.5, offset));
}

export function validateAdjustment(rows: Observation[]): PersonalAdjustment | null {
  const sessions = [...new Set(rows.map(r => r.session))];
  if (rows.length < 20 || sessions.length < 4) return null;
  const historical = new Set(sessions.slice(0, Math.max(2, Math.floor(sessions.length * 0.7))));
  const train = rows.filter(r => historical.has(r.session));
  const test = rows.filter(r => !historical.has(r.session));
  if (train.length < 12 || test.length < 5 || new Set(train.map(r => r.accepted)).size < 2) return null;
  const offset = fitOffset(train);
  const loss = (delta: number) => test.reduce((sum, row) => {
    const p = adjust(row.probability, delta);
    return sum - (row.accepted ? Math.log(p) : Math.log1p(-p));
  }, 0);
  return loss(offset) <= loss(0) * 0.99 ? { logOdds: fitOffset(rows), count: rows.length } : null;
}

export function personalAdjustment(db: Db, userId: number, model: SolveModel | null): PersonalAdjustment | null {
  const sessions = db.prepare(`SELECT id, started_at AS start, finished_at AS end, session_data AS data FROM training_sessions
    WHERE user_id=? AND finished_at IS NOT NULL AND session_data IS NOT NULL ORDER BY finished_at DESC,id DESC LIMIT 40`)
    .all(userId) as Array<{ id: number; start: string; end: string; data: string }>;
  const counts = db.prepare(`SELECT COUNT(*) AS n, MAX(CASE WHEN s.verdict='AC' THEN 1 ELSE 0 END) AS ac FROM submissions s
    JOIN problems p ON p.id=s.problem_id WHERE s.user_id=? AND s.platform='codeforces' AND s.account=?
    AND p.identity=? AND s.submitted_at>=? AND s.submitted_at<? AND s.verdict NOT IN ('SKIPPED','TESTING')`);
  const observed: Observation[] = [];
  for (const session of sessions.reverse()) {
    const data = JSON.parse(session.data) as import('./sessions.ts').TimedSessionData;
    const rating = data.predictionLevel;
    const handle = data.accounts.find(a => a.platform === 'codeforces')?.handle;
    if (rating === undefined || !handle) continue;
    for (const problem of data.problems) {
      if (problem.platform !== 'codeforces' || problem.difficulty == null) continue;
      const prob = populationForecast(rating, { ...problem, key: problem.problemKey, difficulty: problem.difficulty, tags: problem.tags ?? [] }, model)
        ?? cfBaselineSignal(rating, problem.difficulty, model);
      const { n, ac } = counts.get(userId, handle, problemIdentity(problem), session.start, session.end) as { n: number; ac: number | null };
      if (n) observed.push({ session: session.id, probability: prob, accepted: ac === 1 });
    }
  }
  return validateAdjustment(observed);
}

export function trainingForecast(level: number, problem: { platform: string; difficulty: number; tags: string[]; key: string },
  model: SolveModel | null, topics: Map<string, TopicEvidence>, personal: PersonalAdjustment | null) {
  const topicLevels = canonicalTopics(problem.tags).flatMap(tag => {
    const p75 = topics.get(tag)?.p75;
    return p75 == null ? [] : [p75];
  });
  const expected = topicLevels.length ? level * 0.75 + Math.min(...topicLevels) * 0.25 : level;
  const gap = problem.difficulty - expected;
  const population = populationForecast(level, problem, model);
  const ordinal = problem.platform === 'codeforces' ? (population ?? cfBaselineSignal(expected, problem.difficulty, model)) : null;
  const signal = ordinal === null ? null : personal ? adjust(ordinal, personal.logOdds) : ordinal;
  const label = signal === null ? gap < -100 ? '较稳' : gap <= 150 ? '同段' : '挑战'
    : signal >= 0.7 ? '较稳' : signal >= 0.35 ? '同段' : '挑战';
  const calibratedPersonal = ordinal !== null ? personal : null;
  const likelihood = calibratedPersonal ? Math.round(100 * adjust(ordinal!, calibratedPersonal.logOdds))
    : population === null ? null : Math.round(100 * population);
  const basis = calibratedPersonal ? 'personal' as const : population !== null ? 'population' as const : 'difficulty' as const;
  return { label, likelihood, basis,
    samples: calibratedPersonal?.count ?? (population !== null ? model?.samples : undefined),
    validationContests: calibratedPersonal ? undefined : population !== null ? model?.validationContests : undefined };
}
