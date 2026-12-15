import type { ContestInfo, PlatformId } from '../../../shared/src/index.ts';
import type { ContestProblemRef } from '../contests/participationSources.ts';
import type { Db } from '../db/index.ts';
import { DEFAULT_USER_ID } from '../constants.ts';
import { readContestProblemSet } from '../contests/problemSetCache.ts';
import { problemIdentity } from '../problems/identity.ts';
import { safeTags } from '../analysis/stats.ts';
import { contestIdOf } from '../contests/participated.ts';
import { canonicalTopics, profileTraining, trainingLevel } from './profile.ts';
import { focusTopics, type PoolProblem } from './problemPool.ts';
import { activeGoalRange, recommendationRange, stageRange } from './range.ts';

type RatingRow = { platform: PlatformId; problemKey: string; identity: string; title: string; difficulty: number | null; tags: string; url: string };
export type ContestProblem = Omit<PoolProblem, 'id' | 'difficulty' | 'publishedAt' | 'solvedCount'> & { difficulty: number | null };

export function timedContestId(contest: ContestInfo): string {
  return contest.id.replace(/^[^-]+-/, '');
}

export function isTimedPlatform(platform: PlatformId) {
  return platform === 'codeforces' || platform === 'atcoder' || platform === 'nowcoder' || platform === 'luogu';
}

export function contestBank(db: Db) {
  const rows = db.prepare("SELECT platform,problem_key AS problemKey,identity,title,difficulty,tags,url FROM problems")
    .all() as unknown as RatingRow[];
  const banks = new Map<string, Map<string, RatingRow>>();
  const byIdentity = new Map<string, RatingRow>();
  for (const row of rows) {
    const previous = byIdentity.get(row.identity);
    if (!previous || (row.identity.startsWith(row.platform + ':') && row.difficulty !== null && row.platform !== previous.platform)) {
      byIdentity.set(row.identity, row);
    }
    const id = contestIdOf(row.platform, row.problemKey, row.url)
      ?? (row.platform === 'dashoj' ? /dashoj\.com\/contest\/([^/?#]+)\/p\//.exec(row.url ?? '')?.[1] : undefined);
    if (!id) continue;
    const key = row.platform + ':' + id;
    const bank = banks.get(key) ?? new Map();
    bank.set(row.identity, row);
    banks.set(key, bank);
  }
  return { banks, byIdentity };
}

export function cfCachedSets(db: Db) {
  const row = db.prepare('SELECT payload FROM cf_problemset_cache WHERE id=1').get() as { payload: string } | undefined;
  const sets = new Map<string, ContestProblemRef[]>();
  if (!row) return sets;
  try {
    const parsed = JSON.parse(row.payload) as Record<string, { contestId?: number; rating?: number; name?: string; tags?: string[]; index?: string }>;
    for (const [id, item] of Object.entries(parsed)) {
      if (!item.contestId) continue;
      const key = String(item.contestId);
      if (!sets.has(key)) sets.set(key, []);
      sets.get(key)!.push({ id, title: item.name, rating: item.rating, tags: item.tags, index: item.index });
    }
  } catch { /* Missing or incompatible cache. */ }
  return sets;
}

export function contestProblems(db: Db, contest: ContestInfo, index: ReturnType<typeof contestBank>,
  cfSets: ReturnType<typeof cfCachedSets>): ContestProblem[] | null {
  const platform = contest.platform;
  const id = timedContestId(contest);
  const bank = index.banks.get(platform + ':' + id);
  const refs = readContestProblemSet(db, platform, id) ?? (platform === 'codeforces' ? cfSets.get(id) : undefined);
  if (!refs?.length) {
    if (!isTimedPlatform(platform) && !refs && bank) return [...bank.values()].flatMap(p => p.url && p.difficulty !== null
      ? [{ platform, problemKey: p.problemKey, identity: p.identity, title: p.title, difficulty: p.difficulty, url: p.url, tags: canonicalTopics(safeTags(p.tags)) }] : []);
    return null;
  }
  return refs.map(ref => {
    const identity = problemIdentity({ platform, problemKey: ref.id });
    const p = bank?.get(identity) ?? index.byIdentity.get(identity);
    const base = contest.url.replace(/\/$/, '');
    const url = platform === 'codeforces' ? base + '/problem/' + encodeURIComponent(ref.index ?? ref.id.slice(id.length))
      : platform === 'atcoder' ? base + '/tasks/' + encodeURIComponent(ref.id) : p?.url ?? contest.url;
    return { platform, problemKey: p?.platform === platform ? p.problemKey : ref.id, identity, title: p?.title ?? ref.title ?? ref.id,
      difficulty: p?.difficulty ?? (platform === 'codeforces' ? ref.rating ?? null : null), url,
      tags: canonicalTopics('tags' in ref && Array.isArray(ref.tags) ? [...safeTags(p?.tags ?? ''), ...ref.tags] : safeTags(p?.tags ?? '')) };
  });
}

export function virtualChoices(db: Db, calendar: ContestInfo[], focusTarget?: number) {
  const stageTarget = activeGoalRange(db, DEFAULT_USER_ID)?.target;
  const profile = profileTraining(db, DEFAULT_USER_ID, {}, focusTarget ?? stageTarget);
  const level = profile.level;
  const { min, max } = focusTarget === undefined ? recommendationRange(db, DEFAULT_USER_ID, level) : stageRange(focusTarget);
  const { ranked } = focusTopics(profile.topics);
  const focus = new Set(ranked);
  const attempted = new Set((db.prepare(`SELECT DISTINCT p.identity FROM submissions s JOIN problems p ON p.id=s.problem_id
    WHERE s.user_id=? AND s.verdict<>'SKIPPED'`).all(DEFAULT_USER_ID) as Array<{ identity: string }>).map(p => p.identity));
  const played = new Set((db.prepare(`SELECT platform||':'||contest_id AS key FROM participated_contests WHERE user_id=?
    UNION SELECT COALESCE(json_extract(session_data,'$.platform'),'codeforces')||':'||contest_id AS key
    FROM training_sessions WHERE user_id=? AND contest_id<>''`).all(DEFAULT_USER_ID, DEFAULT_USER_ID) as Array<{ key: string }>).map(row => row.key));
  const index = contestBank(db);
  const cfSets = cfCachedSets(db);
  const results = [];
  const now = Date.now();
  for (const contest of calendar) {
    if (!isTimedPlatform(contest.platform) || !contest.startTimeIso || contest.durationMinutes < 30 || contest.durationMinutes > 600) continue;
    if (Date.parse(contest.startTimeIso) + contest.durationMinutes * 60_000 > now) continue;
    if (played.has(contest.platform + ':' + timedContestId(contest))) continue;
    const problems = contestProblems(db, contest, index, cfSets);
    if (!problems) continue;
    const fresh = problems.filter(p => !attempted.has(p.identity));
    if (fresh.length < 3 || fresh.length / problems.length < 0.6) continue;
    const rated = fresh.flatMap(p => p.difficulty === null ? [] : [p.difficulty]);
    if (rated.length < 2) continue;
    const inBand = rated.filter(d => d >= min && d <= max).length;
    const weak = new Set(fresh.flatMap(p => p.tags.filter(t => focus.has(t))));
    const entry = Math.min(...rated) <= level;
    const challenge = Math.max(...rated) >= level + 150;
    const age = (now - Date.parse(contest.startTimeIso)) / (365.25 * 86_400_000);
    const score = 35 * inBand / fresh.length + 12 * weak.size + (entry ? 15 : 0) + (challenge ? 15 : 0)
      + Math.max(0, 10 - age) + fresh.length / problems.length * 10;
    results.push({ contest, score, total: problems.length, fresh: fresh.length, inBand, weakCount: weak.size, entry, challenge });
  }
  return { min, max, level, choices: results.sort((a, b) => b.score - a.score || b.contest.startTimeIso!.localeCompare(a.contest.startTimeIso!)).slice(0, 8) };
}

export function contestFit(db: Db, calendar: ContestInfo[], contests: ContestInfo[], now = Date.now()) {
  const level = trainingLevel(db, DEFAULT_USER_ID);
  const index = contestBank(db), sets = cfCachedSets(db);
  const resolved = new Map<string, number[]>();
  const difficulties = (c: ContestInfo): number[] => {
    if (!resolved.has(c.id)) {
      resolved.set(c.id, (contestProblems(db, c, index, sets) ?? []).flatMap(p => p.difficulty == null ? [] : [p.difficulty]).sort((a, b) => a - b));
    }
    return resolved.get(c.id)!;
  };
  const history = calendar.filter(c => c.startTimeIso && Date.parse(c.startTimeIso) + c.durationMinutes * 60_000 < now)
    .sort((a, b) => b.startTimeIso!.localeCompare(a.startTimeIso!));
  return contests.map(c => {
    const exact = difficulties(c);
    const related = exact.length >= 3 || ['比赛', '其他', '训练', 'UNKNOWN'].includes(c.category) ? [] : history.filter(p => p.platform === c.platform && p.category === c.category && p.id !== c.id)
      .slice(0, 24).map(difficulties).filter(r => r.length >= 3).slice(0, 5);
    const values = exact.length >= 3 ? exact : related.length >= 3 ? related.flat().sort((a, b) => a - b) : [];
    if (!values.length) {
      const cfRanges: Record<string, [number, number]> = {
        'Div. 4': [800, 1450], 'Div. 3': [900, 1750], 'Div. 2': [1250, 2150], 'Div. 1': [2150, 4000],
        Educational: [1000, 2250], 'Div. 1+2': [1950, 4000],
      };
      const hints = c.platform === 'codeforces' ? cfRanges[c.category] : undefined;
      return hints ? { id: c.id, label: level < hints[0] ? '可能偏难' : level > hints[1] ? '可能偏易' : '可考虑参加',
        basis: '按 ' + c.category + ' 经验区间粗估 · 尚无足够题目难度记录' }
        : { id: c.id, label: '证据不足', basis: '组别 ' + c.category + ' · 尚无足够难度记录' };
    }
    const first = values[Math.floor((values.length - 1) * 0.25)];
    const median = values[Math.floor((values.length - 1) * 0.5)];
    return { id: c.id, label: first > level + 150 ? '挑战' : median < level - 200 ? '练稳定性' : '适合训练',
      basis: (exact.length >= 3 ? '该场已知题目' : '本平台同组别 ' + related.length + ' 场') + ' · 难度中位 ' + median + ' · 当前估算 ' + level };
  });
}
