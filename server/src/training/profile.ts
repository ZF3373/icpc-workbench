import type { Db } from '../db/index.ts';
import { canonicalTag, TAG_SYNONYM_GROUPS } from '../../../shared/src/index.ts';
import type { DifficultyExclusion, TopicEvidence, TrainingPreferences, TrainingProfile } from '../../../shared/src/trainingProfile.ts';
import { fetchRows, safeTags, type StatsFilter } from '../analysis/stats.ts';
import { filterNoiseTags } from '../analysis/tags.ts';
import { problemIdentity } from '../problems/identity.ts';
import { estimateBreakdown, getAbilityOverride } from '../today/ability.ts';

const SETTINGS_KEY = 'training.preferences';
export const defaultTrainingPreferences: TrainingPreferences = {
  exclusion: { mode: 'off' }, weekdayLimits: [6, 6, 6, 6, 6, 6, 6], tagShare: 40,
};

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

export function validateTrainingPreferences(input: unknown): TrainingPreferences {
  const value = input as TrainingPreferences | null;
  if (!value || !Array.isArray(value.weekdayLimits) || value.weekdayLimits.length !== 7
    || value.weekdayLimits.some(n => !integer(n, 0, 20)) || !integer(value.tagShare, 5, 100)
    || (value.weeklyTarget != null && !integer(value.weeklyTarget, 1, 50))) {
    throw new Error('每日容量应为 0–20 道，标签占比应为 5–100%');
  }
  const rule = value.exclusion;
  if (!rule || !(rule.mode === 'off'
    || (rule.mode === 'range' && integer(rule.min, 0, 4000) && integer(rule.max, rule.min, 4000))
    || (rule.mode === 'below' && integer(rule.gap, 0, 3500)))) {
    throw new Error('签到题排除规则无效');
  }
  const exclusion: DifficultyExclusion = rule.mode === 'off' ? { mode: 'off' }
    : rule.mode === 'below' ? { mode: 'below', gap: rule.gap } : { mode: 'range', min: rule.min, max: rule.max };
  const range = value.recommendationRange;
  if (range !== undefined && (!range || !integer(range.min, 0, 4000) || !integer(range.max, range.min, 4000))) {
    throw new Error('推荐难度范围无效');
  }
  return { exclusion, weekdayLimits: [...value.weekdayLimits], tagShare: value.tagShare,
    ...(value.weeklyTarget == null ? {} : { weeklyTarget: value.weeklyTarget }),
    ...(range ? { recommendationRange: { min: range.min, max: range.max } } : {}) };
}

export function trainingPreferences(db: Db): TrainingPreferences {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(SETTINGS_KEY) as { value: string } | undefined;
  if (row) {
    try { return validateTrainingPreferences(JSON.parse(row.value)); } catch { /* Use defaults for obsolete settings. */ }
  }
  return defaultTrainingPreferences;
}

export function saveTrainingPreferences(db: Db, input: unknown): TrainingPreferences {
  const value = validateTrainingPreferences(input);
  db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(SETTINGS_KEY, JSON.stringify(value));
  return value;
}

export function excludedDifficulty(rule: DifficultyExclusion, base: number): readonly [number, number] | null {
  if (rule.mode === 'range') return [rule.min, rule.max];
  if (rule.mode === 'below') return [0, base - rule.gap - 1];
  return null;
}

export function canonicalTopics(tags: string[]): string[] {
  return [...new Set(filterNoiseTags(tags).map(canonicalTag))];
}

export function profileTraining(db: Db, userId: number, scope: StatsFilter = {}, target?: number, now = new Date()): TrainingProfile {
  const preferences = trainingPreferences(db);
  const estimate = estimateBreakdown(db, userId, 60, now);
  const band = excludedDifficulty(preferences.exclusion, estimate.target);
  const level = getAbilityOverride(db)?.level ?? (band ? estimateBreakdown(db, userId, 60, now, band).target : estimate.target);
  const excludes = (difficulty: number) => band && difficulty >= band[0] && difficulty <= band[1];
  const topics = new Map<string, Map<string, { accepted: boolean; difficulty: number | null; native: boolean }>>(
    TAG_SYNONYM_GROUPS.map(group => [group.name, new Map()]),
  );
  const excluded = new Set<string>();
  for (const row of fetchRows(db, userId, scope)) {
    if (row.verdict === 'SKIPPED') continue;
    const identity = problemIdentity({ platform: row.platform, problemKey: row.problem_key });
    const difficulty = row.difficulty !== null && row.difficulty > 0 ? row.difficulty : null;
    const native = identity.startsWith(row.platform + ':');
    const accepted = row.verdict === 'AC';
    for (const tag of canonicalTopics(safeTags(row.tags))) {
      let identities = topics.get(tag);
      if (!identities) { identities = new Map(); topics.set(tag, identities); }
      const previous = identities.get(identity);
      const useDifficulty = difficulty !== null && (previous?.difficulty == null || (native && !previous.native));
      identities.set(identity, {
        accepted: accepted || previous?.accepted === true,
        difficulty: useDifficulty ? difficulty : previous?.difficulty ?? null,
        native: useDifficulty ? native : previous?.native ?? false,
      });
    }
    if (accepted && difficulty !== null && excludes(difficulty)) excluded.add(identity);
  }
  const items: TopicEvidence[] = [...topics].map(([tag, identities]) => {
    const accepted = [...identities.values()].filter(item => item.accepted);
    const rated = accepted.flatMap(item => item.difficulty !== null ? [item.difficulty] : []).sort((a, b) => a - b);
    const attempted = identities.size;
    const status = attempted === 0 ? 'untouched' : attempted < 10 ? 'limited' : rated.length < 5 ? 'insufficient' : 'assessed';
    const p75 = status === 'assessed' ? rated[Math.ceil(0.75 * rated.length) - 1] : null;
    return { tag, attempted, accepted: accepted.length, ratedAccepted: rated.length, p75, gap: p75 === null ? null : (target ?? level) - p75, status };
  });
  const order = ['assessed', 'insufficient', 'limited', 'untouched'];
  items.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status)
    || (b.gap ?? 0) - (a.gap ?? 0) || b.attempted - a.attempted || a.tag.localeCompare(b.tag, 'zh-CN'));
  const ratings = db.prepare(`WITH rated AS (
    SELECT p.platform, p.account, p.rating, p.fetched_at,
           MAX(p.rating) OVER (PARTITION BY p.platform, p.account) AS peak,
           ROW_NUMBER() OVER (PARTITION BY p.platform, p.account ORDER BY p.end_ms DESC, p.start_ms DESC, p.fetched_at DESC, p.contest_id DESC) AS seq
    FROM participated_contests p WHERE p.user_id = ? AND p.rating IS NOT NULL AND p.rating > 0 AND p.rating_change IS NOT NULL
  ) SELECT r.platform, r.account, r.rating AS current, r.peak,
    COALESCE(s.last_sync_at, r.fetched_at) AS asOf,
    CASE WHEN s.platform IS NULL THEN NULL
      WHEN s.backlog_done=1 AND s.truncated=0 AND s.last_error IS NULL THEN 1 ELSE 0 END AS complete
    FROM rated r LEFT JOIN participation_sync s ON s.user_id = ? AND s.platform = r.platform AND s.account = r.account
    WHERE r.seq = 1 ORDER BY r.platform, r.account`).all(userId, userId) as unknown as TrainingProfile['ratings'];
  return { level, asOf: now.toISOString(), topics: items, excluded: excluded.size,
    ratings: ratings.map(row => ({ ...row, complete: row.complete === null ? null : Boolean(row.complete) })), preferences };
}

export function trainingLevel(db: Db, userId: number, now = new Date()): number {
  const estimate = estimateBreakdown(db, userId, 60, now);
  const band = excludedDifficulty(trainingPreferences(db).exclusion, estimate.target);
  return getAbilityOverride(db)?.level ?? (band ? estimateBreakdown(db, userId, 60, now, band).target : estimate.target);
}
