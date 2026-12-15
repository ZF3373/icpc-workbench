import type { Db } from '../db/index.ts';
import { estimateLevel } from './select.ts';
import type { AbilityLevelDetail } from '../../../shared/src/index.ts';
import type { PracticeSummary } from '../analysis/summary.ts';
import {
  countRatedContests,
  collectRatedContests,
  ratingEvidence,
  renderRatingEvidence,
  type RatingEvidence,
} from './abilityRating.ts';

/** AI 能力值调整的持久化结构（settings 表 key = ability.override） */
export interface AbilityOverride {
  level: number;
  reason?: string;
  updatedAt: string;
  /** 调整依据概述（AI 给出的理由，供用户复核） */
  basis?: string;
}

export const ABILITY_OVERRIDE_KEY = 'ability.override';

/** 缓慢校准状态（settings 表 key = ability.state）。level 为未取整浮点，发布时才 round 到百 */
export interface AbilityState {
  level: number;
  /** 上次校准时的全历史提交总数（排除 SKIPPED，含失败）：任何新练习都允许重新校准 */
  totalAttempts: number;
  /** 上次校准时的带 rating 参赛场次总数：新同步的 rating 记录同样算新证据 */
  totalRatedContests: number;
  updatedAt: string;
}

export const ABILITY_STATE_KEY = 'ability.state';

/** 读取 AI 调整的能力值（无 / 解析失败返回 null，不影响计算值） */
export function getAbilityOverride(db: Db): AbilityOverride | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(ABILITY_OVERRIDE_KEY) as
    | { value: string }
    | undefined;
  if (!row) return null;
  try {
    const v = JSON.parse(row.value) as AbilityOverride;
    return Number.isFinite(v?.level) && v.level > 0 ? v : null;
  } catch {
    return null;
  }
}

/** 保存 / 清除（level 传 null 时清除）AI 能力值调整 */
export function setAbilityOverride(db: Db, override: AbilityOverride | null): void {
  const del = db.prepare('DELETE FROM settings WHERE key = ?');
  const up = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  if (override) up.run(ABILITY_OVERRIDE_KEY, JSON.stringify(override));
  else del.run(ABILITY_OVERRIDE_KEY);
}

/** 读取缓慢校准状态（无 / 解析失败返回 null，触发升级引导路径） */
export function getAbilityState(db: Db): AbilityState | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(ABILITY_STATE_KEY) as
    | { value: string }
    | undefined;
  if (!row) return null;
  try {
    const v = JSON.parse(row.value) as AbilityState;
    if (!(Number.isFinite(v?.level) && v.level > 0 && Number.isInteger(v?.totalAttempts))) return null;
    // 旧版本状态里没有 totalRatedContests：按 0 起算，让已同步的 rating 历史在首次生效时
    // 算作新证据推一步（否则同步进来的 rating 要等下一次刷题提交才会影响能力值）
    return {
      ...v,
      totalRatedContests: Number.isInteger(v?.totalRatedContests) ? v.totalRatedContests : 0,
    };
  } catch {
    return null;
  }
}

export function saveAbilityState(db: Db, state: AbilityState): void {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(ABILITY_STATE_KEY, JSON.stringify(state));
}

// ---------------------------------------------------------------------------
// 加权解题证据模型
//
// 能力值不再是「近 60 天 AC 难度中位数」，而是：
//   1. 窗口内每道 AC 的题产生一条「解题证据」，按证据强度加权：
//      时效（半衰期平滑淡出）× 独立完成度（尝试次数 / 解题跨度 / 提交语境 / 卡点记录）
//      —— 赛后补题、拖了很多天的长磨题、看题解/视频讲解后才做出的题自动降权
//   2. 证据难度做加权中位数（高出未加权中位数 400+ 的离群样本再打五折）→ 难度基数
//   3. 同段难度（基数 ±200）的提交通过率做校准修正：高难度一发 AC 拉得上限，
//      低难度 AC 但失败成堆（通过率低）往下修
//   4. 赛事中心的 rating 记录做外部锚点：每个平台各自算近期 rated 场次的时效加权均值并
//      换算到 CF 标尺，**取换算后最高的那个**（备赛的人往往只在一个平台持续参赛，过期的
//      平台分不该拖住锚点）；混合权重上限 45%，单场只有 15%。只有换算有实测依据的平台
//      进锚点，其余平台的绝对分只按 rating_change 给 ±80 内的方向修正（标尺依据见
//      abilityRating.ts 文件头）
//   5. 有状态的缓慢校准：无新证据（练习提交 / 新同步的 rated 场次）不动；
//      有新证据时向目标值走夹紧的小步（升 +80 / 降 −150 封顶，升慢、回调略快），
//      训练后的能力值渐进爬升
// 全部权重集中在下方常量区，调整只改这里。
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** 时效半衰期占窗口的比例：60 天窗口 → 45 天半衰期，旧证据平滑淡出而非到期跳变 */
export const HALF_LIFE_RATIO = 0.75;
/** 尝试因子：每多 1 次尝试衰减 0.08，0.5 封底（一发入榜是满权重证据） */
export const ATTEMPT_DECAY = 0.08;
export const ATTEMPT_FLOOR = 0.5;
/** 解题跨度分档（首提交 → 首 AC）：同场（≤3h）满权重；拖天数的补题/长磨题逐档降权 */
export const SPAN_TIERS: ReadonlyArray<{ limitMs: number; factor: number }> = [
  { limitMs: 3 * HOUR_MS, factor: 1.0 },
  { limitMs: 1 * DAY_MS, factor: 0.85 },
  { limitMs: 3 * DAY_MS, factor: 0.7 },
  { limitMs: 14 * DAY_MS, factor: 0.55 },
  { limitMs: Number.POSITIVE_INFINITY, factor: 0.45 },
];
/** 语境因子：practice（赛后补题/题单练习）降权；contest/virtual 是当场发挥，满权重 */
export const CONTEXT_FACTORS: Readonly<Record<string, number>> = {
  contest: 1.0,
  virtual: 1.0,
  practice: 0.85,
};
/** 卡点因子：看题解/视频讲解后才做出来（cant_start/editorial）、赛时未做出的赛后补题（upsolved）证据强度打折最狠 */
export const INTENT_FACTORS: Readonly<Record<string, number>> = {
  cant_start: 0.45,
  editorial: 0.45,
  upsolved: 0.45,
  wrong_approach: 0.7,
  implementation: 0.85,
  slight_bug: 0.95,
};
/**
 * 单题质量权重下限。
 * 2026-11-30 从 0.25 降到 0.08：原值让一个「题龄 3 个半衰期（135 天）、还叠着补题/看题解折扣」的
 * 远古题仍保有 0.25 权重——与 3 天前刚满权重 AC 的新题（≈0.97）几乎同量级，
 * 时效衰减在底部被整体抬平，远古题拖住了基数。0.08 ≈ 3.5 个半衰期的自然衰减值。
 */
export const WEIGHT_FLOOR = 0.08;
/** 离群保护：难度高出未加权中位数 400 以上的样本，权重再减半（偶然题不抬基数） */
export const OUTLIER_MARGIN = 400;
export const OUTLIER_FACTOR = 0.5;
/** 窗口内样本下限：不足则回退全历史中位数 */
export const MIN_SAMPLES = 5;
/** 通过率校准：同段难度（基数 ±200）尝试 ≥8 次才生效；(r−0.5)×600，±150 封顶 */
export const ADJ_BAND = 200;
export const ADJ_MIN_ATTEMPTS = 8;
export const ADJ_SCALE = 600;
export const ADJ_CAP = 150;
/**
 * 平滑校准：新证据越多单步越接近目标值；步长升 +80 / 降 −150 夹紧。
 *
 * 2026-11-30 修正升向步长：原实现 `min(1, n / 6) × gap` 对大差距几乎不渐进——
 * 500 分差距 1 条新证据就 +83 直接触顶，「新证据越多越接近目标」形同虚设。
 * 现在升向超过 STEP_REFERENCE_GAP 的部分按 REFERENCE_GAP / gap 打折：差距 500 时
 * 1 条证据只走 +50，3 条 +100（封顶 +80），6 条 +80；差距 ≤ 300 的行为与原来完全一致。
 * 降向不变（见 calibrateStep）。
 */
export const STEP_EVIDENCE_DIVISOR = 6;
/** 升向步长开始打折的差距门槛：gap ≤ 300 不打折；更大差距按 300/gap 缩放 */
export const STEP_REFERENCE_GAP = 300;
export const STEP_UP_CAP = 80;
export const STEP_DOWN_CAP = -150;
export const LEVEL_FLOOR = 800;
export const LEVEL_CEIL = 3500;

const clampLevel = (v: number): number => Math.min(LEVEL_CEIL, Math.max(LEVEL_FLOOR, v));
const round100 = (v: number): number => Math.round(v / 100) * 100;

/** 窗口内一道 AC 的题 = 一条解题证据（按题去重，取首次 AC） */
export interface SolveEvidence {
  problemId: number;
  difficulty: number;
  /** 全部提交次数（含 AC，排除 SKIPPED） */
  attempts: number;
  /** 首提交 → 首 AC 的毫秒跨度（同场解题接近 0；补题/长磨题以天计） */
  spanMs: number;
  /** 首 AC 距 now 的毫秒（时效衰减依据） */
  ageMs: number;
  /** 首 AC 提交的语境（contest/virtual/practice；平台不下发为 null） */
  context: string | null;
  /** 该题记录过的卡点中证据折损最重的一个 outcome（无记录为 null） */
  intent: string | null;
}

/** 时效权重：半衰期指数衰减（题龄 0 满权重，一个半衰期减半） */
export function recencyWeight(ageMs: number, halfLifeMs: number): number {
  if (ageMs <= 0) return 1;
  return Math.pow(0.5, ageMs / Math.max(1, halfLifeMs));
}

export function attemptFactor(attempts: number): number {
  return Math.max(ATTEMPT_FLOOR, 1 - ATTEMPT_DECAY * (Math.max(1, attempts) - 1));
}

export function spanFactor(spanMs: number): number {
  for (const tier of SPAN_TIERS) {
    if (spanMs <= tier.limitMs) return tier.factor;
  }
  return SPAN_TIERS[SPAN_TIERS.length - 1].factor;
}

export function contextFactor(context: string | null): number {
  if (context == null) return 1.0;
  return CONTEXT_FACTORS[context] ?? 1.0;
}

export function intentFactor(outcome: string | null): number {
  if (outcome == null) return 1.0;
  return INTENT_FACTORS[outcome] ?? 1.0;
}

/** 单条证据的质量权重 = 时效 × 尝试 × 跨度 × 语境 × 卡点，WEIGHT_FLOOR 封底 */
export function qualityWeight(ev: SolveEvidence, halfLifeMs: number): number {
  const w =
    recencyWeight(ev.ageMs, halfLifeMs) *
    attemptFactor(ev.attempts) *
    spanFactor(ev.spanMs) *
    contextFactor(ev.context) *
    intentFactor(ev.intent);
  return Math.max(WEIGHT_FLOOR, w);
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** 加权中位数：按难度升序累计权重，取权重过半处（空表 / 总权重 ≤0 返回 null） */
export function weightedMedian(items: ReadonlyArray<{ difficulty: number; weight: number }>): number | null {
  const sorted = [...items].sort((a, b) => a.difficulty - b.difficulty);
  const total = sorted.reduce((sum, x) => sum + x.weight, 0);
  if (sorted.length === 0 || total <= 0) return null;
  let acc = 0;
  for (const x of sorted) {
    acc += x.weight;
    if (acc >= total / 2) return x.difficulty;
  }
  return sorted[sorted.length - 1].difficulty;
}

/**
 * 难度基数：证据难度的加权中位数，含离群保护——
 * 先取未加权中位数 M0，难度 > M0 + OUTLIER_MARGIN 的样本权重再乘 OUTLIER_FACTOR，
 * 「偶然做出一道远超水平的题」无法把基数带偏（需求：偶然题权重不能太高）。
 */
export function weightedBase(evidences: ReadonlyArray<SolveEvidence>, halfLifeMs: number): number | null {
  if (evidences.length === 0) return null;
  const m0 = median(evidences.map((e) => e.difficulty));
  const items = evidences.map((e) => ({
    difficulty: e.difficulty,
    weight:
      qualityWeight(e, halfLifeMs) *
      (m0 !== null && e.difficulty > m0 + OUTLIER_MARGIN ? OUTLIER_FACTOR : 1),
  }));
  return weightedMedian(items);
}

/**
 * 通过率校准：同段难度提交通过率 r 的修正项。
 * attempts < ADJ_MIN_ATTEMPTS 时不校准（样本不足）；否则 (r − 0.5) × ADJ_SCALE，±ADJ_CAP 封顶。
 * 一发 AC 堆出来的高通过率上修；低难度 AC 但失败成堆（r 低）下修。
 */
export function performanceAdjustment(attempts: number, ac: number): number {
  if (attempts < ADJ_MIN_ATTEMPTS) return 0;
  const r = ac / attempts;
  return Math.max(-ADJ_CAP, Math.min(ADJ_CAP, Math.round((r - 0.5) * ADJ_SCALE)));
}

/**
 * 单步缓慢校准：prev → target。newEvidence（新练习提交数）≤0 时原地不动；
 *   升向：步长 = gap × min(1, n / DIVISOR) × (gap ≤ REFERENCE_GAP ? 1 : REFERENCE_GAP / gap)，再封 +80
 *   降向：步长 = gap × min(1, n / DIVISOR)，再封 −150
 * 升向对**超过参考差距**的部分再打折：2 条新证据把 300 分差距走 1/3（+100→封顶 +80），
 * 而 500 分差距只走 1/5（+100→同样封顶但 1 条证据时 500 走 +50、300 走 +50）；
 * 差距越大越需要更多证据才走到封顶，小差距（≤300）行为与原实现完全一致。
 * 降向不归一：表现下滑要尽快校准回来是原有意图（20 次失败该一次走完 −180 就走完），
 * 原实现在降向本来就没触顶，不必一起改。
 */
export function calibrateStep(prev: number, target: number, newEvidence: number): number {
  if (newEvidence <= 0) return clampLevel(prev);
  const gap = target - prev;
  const byEvidence = Math.min(1, newEvidence / STEP_EVIDENCE_DIVISOR);
  const step = gap > 0 ? gap * byEvidence * (gap <= STEP_REFERENCE_GAP ? 1 : STEP_REFERENCE_GAP / gap) : gap * byEvidence;
  return clampLevel(prev + Math.max(STEP_DOWN_CAP, Math.min(STEP_UP_CAP, step)));
}

/** 窗口内 AC（首次 AC 落在窗口内）且有难度的题 → 解题证据列表；windowDays 传 null = 全历史 */
export function collectSolveEvidence(
  db: Db,
  userId: number,
  windowDays: number | null,
  now: Date = new Date(),
): SolveEvidence[] {
  const since = windowDays == null ? null : new Date(now.getTime() - windowDays * DAY_MS).toISOString();
  const rows = db
    .prepare(
      `SELECT p.id AS problem_id, p.platform AS platform, p.difficulty AS difficulty,
              fa.ac_at AS ac_at, MIN(s.submitted_at) AS first_at, COUNT(*) AS attempts,
              (SELECT s2.context FROM submissions s2
                WHERE s2.problem_id = p.id AND s2.user_id = ? AND s2.verdict = 'AC'
                ORDER BY s2.submitted_at ASC, s2.id ASC LIMIT 1) AS ac_context
         FROM submissions s
         JOIN problems p ON p.id = s.problem_id
         JOIN (SELECT problem_id, MIN(submitted_at) AS ac_at
                 FROM submissions
                WHERE user_id = ? AND verdict = 'AC'
                GROUP BY problem_id
               HAVING MIN(submitted_at) >= COALESCE(?, '0000-01-01')) fa
           ON fa.problem_id = p.id
        WHERE s.user_id = ? AND s.verdict != 'SKIPPED' AND p.difficulty IS NOT NULL
        GROUP BY p.id`,
    )
    .all(userId, userId, since, userId) as Array<{
    problem_id: number;
    platform: string;
    difficulty: number;
    ac_at: string;
    first_at: string;
    attempts: number;
    ac_context: string | null;
  }>;
  const intents = worstIntentByProblem(db, userId);
  const windows = contestWindows(db, userId);
  const nowMs = now.getTime();
  return rows
    .map((r) => {
      const acAt = Date.parse(r.ac_at);
      return {
        problemId: r.problem_id,
        difficulty: r.difficulty,
        attempts: r.attempts,
        spanMs: Math.max(0, acAt - Date.parse(r.first_at)),
        ageMs: Math.max(0, nowMs - acAt),
        // 平台下发语境（目前只有 Codeforces）优先；缺失时按已参加比赛的官方时间窗推断
        context: r.ac_context ?? inferContext(acAt, r.platform, windows),
        intent: intents.get(r.problem_id) ?? null,
      };
    })
    .filter((e) => Number.isFinite(e.difficulty) && e.difficulty > 0);
}

/**
 * 已参加比赛的**官方时间窗**（participated_contests.official_window = 1）：
 * 首 AC 落在 [start, end] 内即可判为赛时（contest）。
 * 只用官方赛程给的窗口：official_window=0 的旧记录是用 rating 结算时间反推的，
 * 那会把赛后握手期都当成赛时（见 schema.sql 的列注释与 contestScope.ts 的同类决定）。
 */
interface ContestWindow {
  platform: string;
  startMs: number;
  endMs: number;
}

function contestWindows(db: Db, userId: number): ContestWindow[] {
  const rows = db
    .prepare(
      `SELECT platform, start_ms, end_ms FROM participated_contests
        WHERE user_id = ? AND official_window = 1 AND start_ms IS NOT NULL AND end_ms IS NOT NULL AND end_ms > start_ms`,
    )
    .all(userId) as Array<{ platform: string; start_ms: number; end_ms: number }>;
  return rows.map((r) => ({ platform: r.platform, startMs: r.start_ms, endMs: r.end_ms }));
}

/**
 * 推断语境（用于平台不下发 context 的情况——目前除 Codeforces 外全部如此）：
 * - AC 时刻落在该平台某场已参加比赛的官方窗口内 → 'contest'（赛时发挥，满权重）
 * - 该平台**有**官方窗口记录、但 AC 在所有窗口之外 → 'practice'（补题 / 练习，降权）
 * - 该平台**没有任何**官方窗口记录（用户没同步参赛记录）→ null（语境未知，不降权）
 *
 * 第三条很关键：参赛记录是用户手动同步的，没同步不代表没参赛；若一律按 practice 降权，
 * 不同步赛事的用户会被系统性低估 15%。只有在「明确知道这个平台的比赛窗口」时，
 * 窗口外才有资格判成练习。
 */
export function inferContext(acMs: number, platform: string, windows: ReadonlyArray<ContestWindow>): string | null {
  let sawPlatform = false;
  for (const w of windows) {
    if (w.platform !== platform) continue;
    sawPlatform = true;
    if (acMs >= w.startMs && acMs <= w.endMs) return 'contest';
  }
  return sawPlatform ? 'practice' : null;
}

/** 一题多卡点时取证据折损最重的那个（与 INTENT_FACTORS 同源，避免 SQL 里再写一份映射） */
function worstIntentByProblem(db: Db, userId: number): Map<number, string> {
  const rows = db
    .prepare('SELECT problem_id, outcome FROM submission_intents WHERE user_id = ?')
    .all(userId) as Array<{ problem_id: number; outcome: string }>;
  const map = new Map<number, string>();
  for (const r of rows) {
    const cur = map.get(r.problem_id);
    if (cur === undefined || intentFactor(r.outcome) < intentFactor(cur)) map.set(r.problem_id, r.outcome);
  }
  return map;
}

/** 只读估算（不触碰校准状态）：基数 / 通过率校准 / rating 锚点 / 目标值 */
export interface AbilityBreakdown {
  /** 难度基数（round 到百展示；样本不足回退时与 solveTarget 相同） */
  base: number | null;
  performanceAdj: number;
  /** rating 锚点：各平台换算到 CF 标尺后取最高的那个（打折后）；无合格锚点 = null */
  ratingAnchor: number | null;
  /** 胜出锚点来自哪个平台（UI/AI 说明口径用） */
  ratingAnchorPlatform: string | null;
  /** 胜出平台的原分（换算前）；与 ratingAnchor 不同时说明这是换算来的 */
  ratingAnchorRaw: number | null;
  /** 胜出平台的 rated 场次数 */
  ratingSamples: number;
  /** 锚点在目标值里的混合权重（0–0.45；0 = rating 不参与，目标值纯由解题证据决定） */
  ratingWeight: number;
  /** AtCoder/牛客 等无标尺桥平台的近期分差修正（绝对分不进模型，±80 内） */
  ratingTrendAdj: number;
  /** 解题证据口径下的目标值（base + performanceAdj，未混 rating）；无 rating 证据时与 target 相同 */
  solveTarget: number;
  /** 最终目标值：解题估算与 rating 锚点按权重混合，再叠分差趋势（未做平滑） */
  target: number;
  /** 窗口内参与估算的解题证据条数（回退时为窗口内实际条数 0–4，不冒充全历史） */
  samples: number;
  /** 窗口内证据不足 MIN_SAMPLES，已回退到全历史去重中位数（不做通过率校准） */
  fallback: boolean;
  /** 参与本次基数计算的证据总数（未回退 = samples；回退 = 全历史条数） */
  samplesAllTime: number;
  /** 基数计算所用证据里的赛时 / 练习 / 未知语境条数（AI 与 UI 据此说明降权情况） */
  contestSolves: number;
  practiceSolves: number;
  unknownContextSolves: number;
}

/** rating 分量落进明细（anchor 取整便于展示，混合本身用未取整的均值） */
function ratingDetail(ev: RatingEvidence): Pick<AbilityBreakdown, 'ratingAnchor' | 'ratingAnchorPlatform' | 'ratingAnchorRaw' | 'ratingSamples' | 'ratingWeight' | 'ratingTrendAdj'> {
  return {
    ratingAnchor: ev.anchor === null ? null : Math.round(ev.anchor),
    ratingAnchorPlatform: ev.anchorPlatform,
    ratingAnchorRaw: ev.anchorRaw,
    ratingSamples: ev.anchorSamples,
    ratingWeight: ev.anchorWeight,
    ratingTrendAdj: ev.trendAdj,
  };
}

/** 基数计算所用证据的语境分布 */
function contextCounts(evidences: ReadonlyArray<SolveEvidence>): Pick<AbilityBreakdown, 'contestSolves' | 'practiceSolves' | 'unknownContextSolves'> {
  let contest = 0;
  let practice = 0;
  let unknown = 0;
  for (const e of evidences) {
    if (e.context === 'contest' || e.context === 'virtual') contest += 1;
    else if (e.context === 'practice') practice += 1;
    else unknown += 1;
  }
  return { contestSolves: contest, practiceSolves: practice, unknownContextSolves: unknown };
}

/**
 * 目标值 = 解题估算与 rating 锚点按置信权重混合 + 分差趋势。
 * 锚点取「各平台换算后最高的那个」（见 abilityRating.ts），单场只有 15% 权重，不会独裁。
 * 这里刻意不再 round 到百：基数与通过率校准已保证「无 rating 时目标值仍是整百」，
 * 而锚点是连续量、趋势只有 ±80 级，过早取整会把 rating 的影响抹平。
 */
function blendTarget(solveTarget: number, ev: RatingEvidence): number {
  const anchored =
    ev.anchor === null ? solveTarget : solveTarget * (1 - ev.anchorWeight) + ev.anchor * ev.anchorWeight;
  return clampLevel(Math.round(anchored + ev.trendAdj));
}

export function estimateBreakdown(
  db: Db, userId: number, windowDays: number, now: Date = new Date(), excluded?: readonly [number, number],
): AbilityBreakdown {
  const eligible = (difficulty: number) => !excluded || difficulty < excluded[0] || difficulty > excluded[1];
  const rating = ratingEvidence(collectRatedContests(db, userId), now);
  const evidences = collectSolveEvidence(db, userId, windowDays, now).filter(e => eligible(e.difficulty));
  if (evidences.length < MIN_SAMPLES) {
    // 回退：全历史去重中位数（沿用 estimateLevel 口径），不做通过率校准。
    // samples 透出**窗口内**的真实条数（0–4），全历史条数另给 samplesAllTime：
    // 旧实现把全历史条数塞进 samples，AI/UI 会把「近 60 天 0 条证据」读成「有几百条近期证据」。
    const allTime = collectSolveEvidence(db, userId, null, now).filter(e => eligible(e.difficulty));
    const solveTarget = estimateLevel(allTime.map((e) => e.difficulty));
    return {
      ...ratingDetail(rating),
      base: allTime.length > 0 ? solveTarget : null,
      performanceAdj: 0,
      solveTarget,
      target: blendTarget(solveTarget, rating),
      samples: evidences.length,
      fallback: true,
      samplesAllTime: allTime.length,
      ...contextCounts(allTime),
    };
  }
  const halfLifeMs = Math.max(1, windowDays * HALF_LIFE_RATIO) * DAY_MS;
  const base = weightedBase(evidences, halfLifeMs) ?? 1200;
  // 同段难度通过率：以基数为锚取 ±ADJ_BAND 的窗口内提交（含失败）
  const since = new Date(now.getTime() - windowDays * DAY_MS).toISOString();
  const band = db
    .prepare(
      `SELECT COUNT(*) AS attempts,
              COALESCE(SUM(CASE WHEN s.verdict = 'AC' THEN 1 ELSE 0 END), 0) AS ac
         FROM submissions s JOIN problems p ON p.id = s.problem_id
        WHERE s.user_id = ? AND s.verdict != 'SKIPPED' AND s.submitted_at >= ?
          AND p.difficulty IS NOT NULL AND p.difficulty BETWEEN ? AND ?
          AND (? IS NULL OR p.difficulty NOT BETWEEN ? AND ?)`,
    )
    .get(userId, since, base - ADJ_BAND, base + ADJ_BAND, excluded?.[0] ?? null, excluded?.[0] ?? null, excluded?.[1] ?? null) as { attempts: number; ac: number };
  const performanceAdj = performanceAdjustment(band.attempts, band.ac);
  const solveTarget = clampLevel(round100(base + performanceAdj));
  return {
    ...ratingDetail(rating),
    base: round100(base),
    performanceAdj,
    solveTarget,
    target: blendTarget(solveTarget, rating),
    samples: evidences.length,
    fallback: false,
    samplesAllTime: evidences.length,
    ...contextCounts(evidences),
  };
}

function countPracticeAttempts(db: Db, userId: number): number {
  const row = db
    .prepare("SELECT COUNT(*) AS c FROM submissions WHERE user_id = ? AND verdict != 'SKIPPED'")
    .get(userId) as { c: number };
  return row.c;
}

export interface AbilityComputation {
  /** 发布值：校准状态 round 到百 */
  level: number;
  detail: AbilityLevelDetail;
}

/**
 * 完整能力值计算（含缓慢校准状态）：
 * - 首次无状态（老用户升级 / 空库）：从旧口径（全历史中位数）出发走一步夹紧步长，避免首见跳变
 * - 无新证据（练习提交 + 新同步的 rated 参赛场次）：发布值保持不动（刷新页面不漂移），
 *   detail 里仍透出当前目标值
 * - 有新证据：状态向目标值走一小步并落库（失败堆出来的低通过率同样触发向下校准）
 *
 * 能力值**不按账号作用域**（2026-10 决定）：它估计的是「你这个人的水平」，
 * 校准轨迹只有 settings 里一行（ability.state）。描述性统计（AC 率 / 弱项 / 掌握度 /
 * 热力图）才随「账号视角」收窄——那里按作用域算没有状态问题，而这里若跟着收窄，
 * 切一次视角就改写一次校准轨迹，两个作用域的值会互相污染。
 */
export function computeAbilityDetail(db: Db, userId: number, windowDays = 60, now: Date = new Date()): AbilityComputation {
  const breakdown = estimateBreakdown(db, userId, windowDays, now);
  const totalAttempts = countPracticeAttempts(db, userId);
  const totalRatedContests = countRatedContests(db, userId);
  const state = getAbilityState(db);
  const evidence = totalAttempts + totalRatedContests;

  if (!state) {
    const start = bootstrapStart(db, userId, now);
    // 全部练习与参赛记录都算新证据（空库时 start=target=1200 原地落定）
    const level = calibrateStep(start, breakdown.target, Math.max(1, evidence));
    saveAbilityState(db, { level, totalAttempts, totalRatedContests, updatedAt: now.toISOString() });
    return {
      level: round100(level),
      detail: { ...breakdown, newEvidence: evidence },
    };
  }

  const newEvidence =
    Math.max(0, totalAttempts - state.totalAttempts) + Math.max(0, totalRatedContests - state.totalRatedContests);
  if (newEvidence <= 0) {
    return { level: round100(state.level), detail: { ...breakdown, newEvidence: 0 } };
  }
  const level = calibrateStep(state.level, breakdown.target, newEvidence);
  saveAbilityState(db, { level, totalAttempts, totalRatedContests, updatedAt: now.toISOString() });
  return { level: round100(level), detail: { ...breakdown, newEvidence } };
}

/** 升级引导起点：旧口径的全历史去重中位数（无数据回退 1200） */
function bootstrapStart(db: Db, userId: number, now: Date): number {
  const allTime = collectSolveEvidence(db, userId, null, now);
  return estimateLevel(allTime.map((e) => e.difficulty));
}

/** 估算能力值（兼容旧签名：三档分档等调用方拿发布值即可） */
export function computeAbility(db: Db, userId: number, windowDays = 60): number {
  return computeAbilityDetail(db, userId, windowDays).level;
}

/** 生效能力值：AI 调整优先于计算值；detail 透出构成（含 rating 锚点），供 UI 解释来源 */
export function effectiveAbility(db: Db, userId: number, windowDays = 60): {
  computed: number;
  detail: AbilityLevelDetail;
  override: AbilityOverride | null;
  effective: number;
} {
  const computed = computeAbilityDetail(db, userId, windowDays);
  const override = getAbilityOverride(db);
  return {
    computed: computed.level,
    detail: computed.detail,
    override,
    effective: override?.level ?? computed.level,
  };
}

const percentile = (sorted: number[], p: number): number | null => {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * (sorted.length - 1)));
  return sorted[idx];
};

/**
 * 能力评估数据（注入 AI 助手，Markdown）：赛事中心 rating 证据（锚点/趋势/最近场次）、
 * 模型明细（基数/通过率校准/解题口径目标/rating 混合后的目标/独立完成度）、
 * 近 60 天逐次 AC 难度的分位数/分布直方图/明细、全历史最高、12 周趋势、卡壳题——
 * 让 AI 能基于完整刷题情况独立判断真实水平，而不是默认信任计算基线。
 */
export function renderAbilityEvidence(db: Db, userId: number, summary: PracticeSummary, windowDays = 60): string {
  const since = new Date(Date.now() - windowDays * 86_400_000).toISOString();
  const recent = db
    .prepare(
      `SELECT p.difficulty, MAX(s.submitted_at) AS solved_at
        FROM submissions s JOIN problems p ON s.problem_id = p.id
        WHERE s.user_id = ? AND s.verdict = 'AC' AND p.difficulty IS NOT NULL AND s.submitted_at >= ?
        GROUP BY p.id ORDER BY solved_at DESC`,
    )
    .all(userId, since) as Array<{ difficulty: number; solved_at: string }>;
  const maxAll = db
    .prepare(
      `SELECT MAX(p.difficulty) AS d FROM submissions s JOIN problems p ON p.id = s.problem_id
        WHERE s.user_id = ? AND s.verdict = 'AC' AND p.difficulty IS NOT NULL`,
    )
    .get(userId) as { d: number | null };

  const L: string[] = [];
  const rated = collectRatedContests(db, userId);
  const rating = ratingEvidence(rated);
  L.push(...renderRatingEvidence(rated, rating));
  L.push(`### 近 ${windowDays} 天 AC 证据`);
  const diffs = recent.map((r) => r.difficulty).sort((a, b) => a - b);
  if (diffs.length === 0) {
    L.push(
      rating.ratedRecords > 0
        ? `- 近 ${windowDays} 天无带难度的 AC 记录：解题证据不足，只能依据上方 rating 记录评估，调整幅度要保守`
        : `- 近 ${windowDays} 天无带难度的 AC 记录，证据不足：不要建议调整能力值，先引导用户同步刷题数据`,
    );
    return L.join('\n');
  }
  // 模型明细：让 AI 知道计算基线怎么来的、哪些证据被降权了、rating 参与了多少
  const breakdown = estimateBreakdown(db, userId, windowDays);
  const signed = (n: number): string => `${n >= 0 ? '+' : ''}${n}`;
  const ratingNote =
    breakdown.ratingAnchor === null && breakdown.ratingTrendAdj === 0
      ? ''
      : `，混入 rating 锚点（多平台换算取最高：${breakdown.ratingAnchorPlatform ?? '无'} ${
          breakdown.ratingAnchor ?? '—'
        }、权重 ${Math.round(breakdown.ratingWeight * 100)}%、其余平台分差趋势 ${signed(
          breakdown.ratingTrendAdj,
        )}）后`;
  const evidences = collectSolveEvidence(db, userId, windowDays);
  const upsolved = evidences.filter((e) => e.spanMs > DAY_MS).length;
  const helped = evidences.filter((e) => e.intent != null && intentFactor(e.intent) <= 0.7).length;
  const upsolvedContest = evidences.filter((e) => e.intent === 'upsolved').length;
  const fallbackNote = breakdown.fallback
    ? `近 ${windowDays} 天证据不足（${breakdown.samples} 题 < ${MIN_SAMPLES}），已回退到全历史去重中位数（${breakdown.samplesAllTime} 题）且不做通过率校准——这是历史水位而非近期状态`
    : `证据 ${breakdown.samples} 题`;
  L.push(
    `- 模型估算：难度基数 ${breakdown.base ?? '—'}，通过率校准 ${signed(breakdown.performanceAdj)}，解题口径目标 ${
      breakdown.solveTarget
    }${ratingNote}目标 ${breakdown.target}（${fallbackNote}）`,
    `- 基数证据语境：赛时 ${breakdown.contestSolves} 题、练习/补题 ${breakdown.practiceSolves} 题（权重 ×${CONTEXT_FACTORS.practice}）、语境未知 ${breakdown.unknownContextSolves} 题。语境由平台下发（目前仅 Codeforces）或按已参加比赛的官方时间窗推断，平台无参赛记录时不猜`,
    `- 独立完成度：其中跨天解决（补题/长磨）${upsolved} 题、看题解或记过卡点后做出 ${helped} 题（含赛后补题 ${upsolvedContest} 题：赛时未做出、赛后借助题解等方法补上），这些在模型中已降权，不要因它们拉高基线`,
  );
  L.push(
    `- 近 ${windowDays} 天 AC ${diffs.length} 题：难度分位 P25=${percentile(diffs, 25)} / P50=${percentile(diffs, 50)} / P75=${percentile(diffs, 75)}；区间最高 ${diffs[diffs.length - 1]}；全历史最高 ${maxAll.d ?? '未知'}`,
  );
  // 直方图（200 分一档）
  const buckets = new Map<number, number>();
  for (const d of diffs) {
    const lo = Math.floor(d / 200) * 200;
    buckets.set(lo, (buckets.get(lo) ?? 0) + 1);
  }
  L.push(
    `- 难度分布（200 分一档）：${[...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([lo, n]) => `${lo}-${lo + 200}:${n}`).join(' ')}`,
  );
  // 最近 AC 明细（难度(日期)，新→旧，至多 25 条）
  L.push(
    `- 最近 AC（新→旧）：${recent.slice(0, 25).map((r) => `${r.difficulty}(${r.solved_at.slice(5, 10)})`).join(' ')}`,
  );
  // 12 周趋势
  if (summary.trend.length > 0) {
    L.push(`- 近 12 周趋势（周｜提交/AC/过题）：${summary.trend.map((t) => `${t.week.slice(5)}｜${t.attempts}/${t.ac}/${t.solved}`).join(' ')}`);
  }
  // 卡壳题（尝试 ≥3 未过，带难度的前 8 道）
  const stuck = summary.stuckProblems.filter((p) => p.attempts >= 3).slice(0, 8);
  if (stuck.length > 0) {
    L.push(`- 卡壳题（尝试≥3 次未通过）：${stuck.map((p) => `${p.platform}/${p.problemKey}（难度${p.difficulty ?? '未知'}）×${p.attempts}`).join(' ')}`);
  }
  return L.join('\n');
}
