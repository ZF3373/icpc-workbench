/**
 * FSRS-6（Free Spaced Repetition Scheduler）排期核心（issue #76）。
 *
 * 复习库原先只有「固定间隔阶梯 × 留存系数」一条路：阶梯只认三个按钮，不看这道题
 * 真正被记住的时间——一道题 3 天档点了「掌握」和 60 天档点了「掌握」，下一步走哪一档
 * 其实由人推着走，而不是由记忆强度决定。FSRS 反过来：每次反馈只更新两个状态量
 * **稳定度 S**（记忆衰减到 90% 可提取所需的间隔天数）与**难度 D**（1–10），
 * 再由目标保留率反解出下一次的间隔，于是「同一档不同题排同一天」这种伪影消失。
 *
 * 为什么内联实现而不直接依赖 ts-fsrs：
 * 1. 服务端要把排期打进 SEA 单文件可执行程序（server/scripts/build-exe.mjs），
 *    多带一个 npm 依赖就多一份构建/体积/许可证负担；这份实现只有 ~150 行纯函数。
 * 2. 客户端要**在按钮上预览**「困难/掌握/轻松各会排到几天后」，同一套公式必须
 *    前后端共用；shared/ 里的零依赖纯函数正好两边都能 import。
 * 3. 权重与公式在 FSRS-6 已冻结（ts-fsrs v5 的 default_w），数值与 ts-fsrs 一致，
 *    日后想换成真正的 ts-fsrs 只需替换本文件的实现，调用方不动。
 *
 * 与 ts-fsrs 的差异（有意为之）：
 * - 不实现 minutes 级 learning/relearning steps：本项目的复习粒度是「天」，
 *   最早的复习也在 1 天后（见 reviews/schedule.ts 的 FIRST_REVIEW_MIN_DAYS）。
 * - 不做 fuzz：本题库的到期日是**可解释、可复现**的（排到哪天就必须是哪天），
 *   随机抖动会让「今日训练 / 日历 / 复习库」三处口径对不上。
 * - 不在本文件读配置/写库：一切参数由调用方传入，纯函数便于单测。
 *
 * 算法文档：https://github.com/open-spaced-repetition/awesome-fsrs/wiki/The-Algorithm
 */

/** 复习反馈到 FSRS 评级的映射用到的评级（与 Anki 一致：1 Again / 2 Hard / 3 Good / 4 Easy） */
export type FsrsGrade = 1 | 2 | 3 | 4;

/** 调度算法标识：ladder = 固定阶梯（原有），fsrs = 记忆强度自适应 */
export type ReviewSchedulerId = 'ladder' | 'fsrs';

/** 复习条目的 FSRS 记忆状态（持久化在 review_items 的两列为空即「尚未建过 FSRS 状态」） */
export interface FsrsMemoryState {
  /** 记忆稳定度（天）：可提取概率掉到 90% 所需的时间 */
  stability: number;
  /** 难度（1–10）：越大越难记，同样答对涨的稳定度越少 */
  difficulty: number;
}

/** 一次复习的输入：状态可以为空（首次复习），elapsedDays 为距上次复习的天数 */
export interface FsrsReviewInput {
  stability: number | null;
  difficulty: number | null;
  elapsedDays: number;
  grade: FsrsGrade;
}

/** 一次复习的输出：新的记忆状态 + 本次落定的间隔（天）+ 复习当时的可提取概率 */
export interface FsrsReviewResult extends FsrsMemoryState {
  intervalDays: number;
  /** 复习那一刻的可提取概率（0–1）；首次复习没有「上次」，回 null */
  retrievability: number | null;
}

export interface FsrsParams {
  /** 21 个权重（FSRS-6）。缺省即官方默认值。 */
  w?: readonly number[];
  /** 目标记忆保留率，0.70–0.97 效果最好；越高复习越密 */
  requestRetention?: number;
  /** 最长间隔（天）：防止「稳定度足够大」的题两三年不回来 */
  maximumInterval?: number;
}

/**
 * FSRS-6 官方默认权重（与 ts-fsrs v5 的 default_w 逐位一致）。
 * 这些值是在 billions 级真实复习记录上优化出来的，个人用户不足以重新拟合，
 * 所以本项目只调「目标保留率」，不调权重。
 */
export const FSRS_W_DEFAULT: readonly number[] = [
  0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001,
  1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014,
  1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
];

/** 目标保留率的默认值与可选范围（低于 0.7 会忘得太多，高于 0.97 复习量爆炸） */
export const FSRS_DEFAULT_RETENTION = 0.9;
export const FSRS_RETENTION_MIN = 0.7;
export const FSRS_RETENTION_MAX = 0.97;
/** 最长间隔：默认 365 天（一年足够覆盖 ICPC 备赛周期，又不至于长到看不见） */
export const FSRS_DEFAULT_MAX_INTERVAL = 365;
export const FSRS_MAX_INTERVAL_MIN = 7;
export const FSRS_MAX_INTERVAL_MAX = 3650;

const S_MIN = 0.001;
const S_MAX = 36500;
const INIT_S_MAX = 100;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** 参数归一：权重长度不对/含非法值时回默认，保留率与最长间隔夹到安全区间 */
export function normalizeFsrsParams(params: FsrsParams = {}): {
  w: readonly number[];
  requestRetention: number;
  maximumInterval: number;
} {
  const w = params.w && params.w.length === 21 && params.w.every((x) => Number.isFinite(x))
    ? params.w
    : FSRS_W_DEFAULT;
  const retention = Number.isFinite(params.requestRetention)
    ? clamp(params.requestRetention as number, 0.5, 1)
    : FSRS_DEFAULT_RETENTION;
  const maxInterval = Number.isFinite(params.maximumInterval)
    ? Math.round(clamp(params.maximumInterval as number, 1, S_MAX))
    : FSRS_DEFAULT_MAX_INTERVAL;
  return { w, requestRetention: retention, maximumInterval: maxInterval };
}

/** 遗忘曲线的 decay / factor（由 w[20] 决定；FSRS-6 起 decay 是第 21 个可学参数） */
function decayFactor(w: readonly number[]): { decay: number; factor: number } {
  const decay = -clamp(w[20], 0.1, 0.8);
  const factor = Math.exp((1 / decay) * Math.log(0.9)) - 1;
  return { decay, factor };
}

/**
 * 可提取概率 R(t, S) = (1 + FACTOR · t / S)^DECAY。
 * t = 距上次复习天数，S = 稳定度：t = S 时正好 0.9（这就是「稳定度」的定义）。
 */
export function fsrsRetrievability(
  elapsedDays: number,
  stability: number,
  params: FsrsParams = {},
): number {
  const { w } = normalizeFsrsParams(params);
  const { decay, factor } = decayFactor(w);
  if (stability <= 0) return 0;
  return Math.pow(1 + (factor * Math.max(0, elapsedDays)) / stability, decay);
}

/** 首次复习的初始稳定度 S0(G) = max(w[G-1], 0.1) */
export function fsrsInitStability(grade: FsrsGrade, params: FsrsParams = {}): number {
  const { w } = normalizeFsrsParams(params);
  return clamp(Math.max(w[grade - 1], 0.1), S_MIN, INIT_S_MAX);
}

/** 首次复习的初始难度 D0(G) = clamp(w4 - e^{(G-1)·w5} + 1, 1, 10) */
export function fsrsInitDifficulty(grade: FsrsGrade, params: FsrsParams = {}): number {
  const { w } = normalizeFsrsParams(params);
  return clamp(w[4] - Math.exp((grade - 1) * w[5]) + 1, 1, 10);
}

/** 难度更新：ΔD = -w6·(G-3)·(10-D)/9，再向 D0(4) 均值回归 w7 比例 */
export function fsrsNextDifficulty(
  difficulty: number,
  grade: FsrsGrade,
  params: FsrsParams = {},
): number {
  const { w } = normalizeFsrsParams(params);
  const delta = -w[6] * (grade - 3);
  const damped = delta * ((10 - difficulty) / 9);
  const next = difficulty + damped;
  const reverted = w[7] * fsrsInitDifficulty(4, params) + (1 - w[7]) * next;
  return clamp(reverted, 1, 10);
}

/** 答对后的稳定度增长（Hard/Easy 各带一个惩罚/奖励系数 w15/w16） */
export function fsrsNextRecallStability(
  difficulty: number,
  stability: number,
  retrievability: number,
  grade: FsrsGrade,
  params: FsrsParams = {},
): number {
  const { w } = normalizeFsrsParams(params);
  const hardPenalty = grade === 2 ? w[15] : 1;
  const easyBonus = grade === 4 ? w[16] : 1;
  const sInc = 1 +
    Math.exp(w[8]) *
      (11 - difficulty) *
      Math.pow(stability, -w[9]) *
      (Math.exp((1 - retrievability) * w[10]) - 1) *
      hardPenalty *
      easyBonus;
  return clamp(stability * sInc, S_MIN, S_MAX);
}

/** 忘掉（Again）后的稳定度：永远不超过失手前的稳定度 */
export function fsrsNextForgetStability(
  difficulty: number,
  stability: number,
  retrievability: number,
  params: FsrsParams = {},
): number {
  const { w } = normalizeFsrsParams(params);
  const s = w[11] *
    Math.pow(difficulty, -w[12]) *
    (Math.pow(stability + 1, w[13]) - 1) *
    Math.exp((1 - retrievability) * w[14]);
  return clamp(s, S_MIN, S_MAX);
}

/** 同日重复复习（elapsed = 0）的短时稳定度：没有遗忘过程，不适用遗忘曲线 */
export function fsrsNextShortTermStability(
  stability: number,
  grade: FsrsGrade,
  params: FsrsParams = {},
): number {
  const { w } = normalizeFsrsParams(params);
  const sInc = Math.pow(stability, -w[19]) * Math.exp(w[17] * (grade - 3 + w[18]));
  // 答对（G≥3）时稳定度不允许下降：same-day 复习不该把进度往回打
  const masked = grade >= 3 ? Math.max(sInc, 1) : sInc;
  return clamp(stability * masked, S_MIN, S_MAX);
}

/**
 * 由稳定度反解间隔：I(S) = round(S · intervalModifier)，夹在 [1, maximumInterval]。
 * intervalModifier 只由目标保留率决定：保留率 0.9 时 I ≈ S，调高保留率则间隔整体缩短。
 */
export function fsrsIntervalDays(stability: number, params: FsrsParams = {}): number {
  const { w, requestRetention, maximumInterval } = normalizeFsrsParams(params);
  const { decay, factor } = decayFactor(w);
  const modifier = (Math.pow(requestRetention, 1 / decay) - 1) / factor;
  return clamp(Math.round(stability * modifier), 1, maximumInterval);
}

/**
 * 一次复习的状态推进（纯函数，不碰数据库）。
 *
 * 状态为空（首次复习）：稳定度/难度都取初始公式的结果，可提取概率回 null；
 * 状态存在：先算复习当时的可提取概率 R，再按评级推进。
 */
export function fsrsReview(input: FsrsReviewInput, params: FsrsParams = {}): FsrsReviewResult {
  const { w } = normalizeFsrsParams(params);
  const elapsed = Math.max(0, Math.floor(input.elapsedDays));
  const fresh = input.stability === null ||
    input.difficulty === null ||
    !(input.stability > 0) ||
    !(input.difficulty > 0);
  if (fresh) {
    const stability = fsrsInitStability(input.grade, params);
    const difficulty = fsrsInitDifficulty(input.grade, params);
    return {
      stability,
      difficulty,
      intervalDays: fsrsIntervalDays(stability, params),
      retrievability: null,
    };
  }

  const stability = input.stability as number;
  const difficulty = input.difficulty as number;
  const retrievability = fsrsRetrievability(elapsed, stability, params);

  let nextStability: number;
  if (input.grade === 1) {
    // Again：忘掉。先算失手后的稳定度，再与「最短收缩」取小（w17·w18 控制的收缩地板）
    const failed = fsrsNextForgetStability(difficulty, stability, retrievability, params);
    const floor = stability / Math.exp(w[17] * w[18]);
    nextStability = clamp(floor, S_MIN, failed);
  } else if (elapsed === 0) {
    // 同一天又点了一次：没有遗忘过程，走短时公式
    nextStability = fsrsNextShortTermStability(stability, input.grade, params);
  } else {
    nextStability = fsrsNextRecallStability(difficulty, stability, retrievability, input.grade, params);
  }

  const nextDifficulty = fsrsNextDifficulty(difficulty, input.grade, params);
  return {
    stability: nextStability,
    difficulty: nextDifficulty,
    intervalDays: fsrsIntervalDays(nextStability, params),
    retrievability: Math.round(retrievability * 10000) / 10000,
  };
}

/**
 * 三档反馈各自会排到几天后——复习库按钮的悬停提示与「这次点哪个」的决策依据。
 * 映射与真正落库的口径完全一致（见 fsrsGradeOfFeedback）。
 */
export function fsrsPreviewIntervals(
  input: Omit<FsrsReviewInput, 'grade'>,
  params: FsrsParams = {},
  grades: { hard: FsrsGrade; ok: FsrsGrade; easy: FsrsGrade } = { hard: 1, ok: 3, easy: 4 },
): { hard: number; ok: number; easy: number } {
  return {
    hard: fsrsReview({ ...input, grade: grades.hard }, params).intervalDays,
    ok: fsrsReview({ ...input, grade: grades.ok }, params).intervalDays,
    easy: fsrsReview({ ...input, grade: grades.easy }, params).intervalDays,
  };
}

/**
 * 复习库的三个按钮 → FSRS 评级。
 *
 * 只有三档，而 FSRS 有四个评级，必须放弃一个：
 * - 「困难」= 没答上来（Again）。校验：它的中文语义就是「没记住」，与 Again 一致；
 *   与阶梯模式把它计为 lapse（review_events 的失手次数、掌握证据里的折损）同口径。
 * - 「掌握」= Good、「轻松」= Easy。
 * - **不用 Hard**：Hard 在 FSRS 里是「勉强想起来」的通过档，语义介于掌握与困难之间，
 *   硬塞给它一个按钮会让「困难」这个既有统计口径（失手）失真。
 */
export function fsrsGradeOfFeedback(feedback: 'hard' | 'ok' | 'easy'): FsrsGrade {
  if (feedback === 'hard') return 1;
  if (feedback === 'easy') return 4;
  return 3;
}
