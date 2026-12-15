import type { PlatformId } from '../../../shared/src/index.ts';
import type { TopicEvidence } from '../../../shared/src/trainingProfile.ts';
import type { Db } from '../db/index.ts';
import { dateAfterDays } from '../reviews/schedule.ts';
import { localToday } from '../dates.ts';
import { safeTags } from '../analysis/stats.ts';
import { knowledgeTagsCoalesceSql, knowledgeTagsJoinSql, problemKeypointsCte } from '../knowledge/store.ts';
import { contestIdOf } from '../contests/participated.ts';
import { canonicalTopics } from './profile.ts';
import { enabledPlatformIds } from '../db/settings.ts';

export interface PoolProblem {
  id: number;
  platform: PlatformId;
  problemKey: string;
  identity: string;
  title: string;
  difficulty: number;
  tags: string[];
  url: string;
  publishedAt: string | null;
  solvedCount: number | null;
}
type Metadata = Map<string, { publishedAt: string | null; solvedCount: number | null }>;

export function yearScore(age: number | null): number {
  if (age === null) return 0;
  if (age <= 10) return 25 - 1.6 * Math.max(0, age);
  return Math.max(0, 9 - 1.8 * (age - 10));
}

export function recencyAndPopularity(problem: Pick<PoolProblem, 'publishedAt' | 'solvedCount'>, now = Date.now()): number {
  const released = problem.publishedAt ? Date.parse(problem.publishedAt) : NaN;
  const age = Number.isFinite(released) && released <= now ? (now - released) / (365.25 * 86_400_000) : null;
  const heat = Math.min(1, Math.max(0, (problem.solvedCount ?? 0) / 15_000)) * 12;
  const heatFactor = age === null ? 0.25 : age >= 15 ? 0 : 1 - 0.75 * Math.max(0, Math.min(1, (age - 10) / 5));
  return yearScore(age) + heat * heatFactor;
}

export function problemMetadata(db: Db, problems: Array<{ platform: string; problemKey: string; identity: string; url?: string | null }>): Metadata {
  const calendar = db.prepare('SELECT contests FROM calendar_cache WHERE id = 1').get() as { contests: string } | undefined;
  const cf = db.prepare('SELECT payload FROM cf_problemset_cache WHERE id = 1').get() as { payload: string } | undefined;
  const dates = new Map<string, string>();
  let popularity: Record<string, { solvedCount?: number }> = {};
  try {
    for (const row of JSON.parse(calendar?.contests ?? '[]') as Array<{ id: string; platform: string; startTimeIso: string | null }>) {
      if (row.startTimeIso) dates.set(row.platform + ':' + row.id.replace(/^[^-]+-/, ''), row.startTimeIso);
    }
  } catch { /* Network caches may be absent or obsolete. */ }
  try { popularity = JSON.parse(cf?.payload ?? '{}') ?? {}; } catch { /* Missing popularity is neutral. */ }
  const result: Metadata = new Map();
  for (const p of problems) {
    const colon = p.identity.indexOf(':');
    const native = p.identity.slice(0, colon) as PlatformId;
    const key = native === p.platform ? p.problemKey
      : native === 'atcoder' && p.platform === 'luogu' ? p.problemKey.replace(/^at_/i, '') : p.identity.slice(colon + 1);
    const contest = contestIdOf(native, key, native === p.platform ? p.url ?? null : null)
      ?? (native === 'atcoder' ? /^(.+)_([a-z]\d*)$/i.exec(key)?.[1] ?? null : null);
    result.set(p.identity, {
      publishedAt: contest ? dates.get(native + ':' + contest) ?? null : null,
      solvedCount: native === 'codeforces' ? popularity[key.toUpperCase()]?.solvedCount ?? null : null,
    });
  }
  return result;
}

export function candidatePool(db: Db, userId: number, opts: { min: number; max: number; platforms?: PlatformId[]; date?: string; includeRecentlySuggested?: boolean }): PoolProblem[] {
  const date = opts.date ?? localToday();
  const cutoff = dateAfterDays(date, -14);
  const rows = db.prepare(`WITH ${problemKeypointsCte(db)}, excluded(identity) AS (
    SELECT p.identity FROM submissions s JOIN problems p ON p.id=s.problem_id WHERE s.user_id=? AND s.verdict='AC'
    UNION SELECT p.identity FROM review_items r JOIN problems p ON p.id=r.problem_id WHERE r.user_id=?
    UNION SELECT p.identity FROM plan_tasks t JOIN plans l ON l.id=t.plan_id JOIN problems p ON p.id=t.problem_id
      WHERE l.user_id=? AND t.task_date>=? AND t.kind IN ('practice','topic')
    UNION SELECT p.identity FROM today_recommendations r JOIN problems p ON p.id=r.problem_id
      WHERE r.user_id=? AND r.recommended_on>=? AND r.recommended_on<? AND ?=0
    UNION SELECT identity FROM training_exclusions WHERE user_id=?
  ) SELECT p.id, p.platform, p.problem_key AS problemKey, p.identity, p.title, p.difficulty, p.url, ${knowledgeTagsCoalesceSql()}
    FROM problems p ${knowledgeTagsJoinSql()} WHERE p.difficulty BETWEEN ? AND ? AND p.url IS NOT NULL
      AND p.identity NOT IN (SELECT identity FROM excluded) ORDER BY p.id`)
    .all(userId, userId, userId, date, userId, cutoff, date, opts.includeRecentlySuggested ? 1 : 0, userId, opts.min, opts.max) as unknown as
    Array<Omit<PoolProblem, 'tags' | 'publishedAt' | 'solvedCount'> & { tags: string }>;
  const unique = new Map<string, typeof rows[number]>();
  const enabled = new Set(enabledPlatformIds(db));
  const allowed = opts.platforms?.length ? new Set(opts.platforms.filter(platform => enabled.has(platform))) : enabled;
  for (const row of rows) {
    if (!/^https?:\/\//i.test(row.url) || !allowed.has(row.platform)) continue;
    const previous = unique.get(row.identity);
    if (!previous || (row.identity.startsWith(row.platform + ':') && row.platform !== previous.platform)) unique.set(row.identity, row);
  }
  const metadata = problemMetadata(db, [...unique.values()]);
  return [...unique.values()].map(row => ({ ...row, ...metadata.get(row.identity)!, tags: canonicalTopics(safeTags(row.tags)) }));
}

export function focusTopics(topics: TopicEvidence[]) {
  const ranked = topics.filter(t => t.status === 'assessed' && (t.gap ?? 0) > 0).slice(0, 3).map(t => t.tag);
  const lessObserved = topics.filter(t => t.status === 'insufficient' || t.status === 'limited' || t.status === 'untouched');
  return { ranked, lessObserved: new Set(lessObserved.map(t => t.tag)) };
}

export function rankPool(pool: PoolProblem[], center: number, focus: string[], now = Date.now(), ageWeighted = true): PoolProblem[] {
  const weak = new Set(focus);
  const scored = pool.map(p => ({
    p, score: Math.min(2, p.tags.filter(t => weak.has(t)).length) * 42
      + Math.max(0, 38 - Math.abs(p.difficulty - center) / 8) + (ageWeighted ? recencyAndPopularity(p, now) : 0),
  }));
  return scored.sort((a, b) => b.score - a.score || a.p.id - b.p.id).map(row => row.p);
}

export function takeWithTagLimit(pool: PoolProblem[], count: number, share: number, seed: PoolProblem[] = []): PoolProblem[] {
  const limit = Math.max(1, Math.floor(count * share / 100));
  const counts = new Map<string, number>();
  const items: PoolProblem[] = [];
  const ids = new Set<string>();
  for (const p of [...seed, ...pool]) {
    if (ids.has(p.identity) || p.tags.some(t => (counts.get(t) ?? 0) >= limit)) continue;
    items.push(p);
    ids.add(p.identity);
    for (const tag of p.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    if (items.length === count) break;
  }
  return items;
}
