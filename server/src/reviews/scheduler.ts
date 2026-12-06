/**
 * 复习调度的「选算法」入口（issue #76）。
 *
 * 复习库现在支持两种排期算法，用户可在「设置 → 复习调度」里切换：
 * - ladder（默认，原有行为）：固定间隔阶梯 3/7/14/30/60/120/240/480 天 × 留存系数；
 * - fsrs：FSRS-6，按记忆稳定度与目标保留率算间隔（见 shared/src/fsrs.ts）。
 *
 * 为什么切换必须落库而不是纯前端偏好：排期写在 review_items.next_due_on 上，
 * 「今日训练 / 日历 / 计划排期 / AI 提示词」全都读这张表——算法只在服务端生效，
 * 换设备、换浏览器、桌面挂件看到的才是同一份排期。
 *
 * 切换算法**不改写已有排期**：下一次反馈时按新算法推进。理由是任何一次切换都会
 * 让已排好的日历抖动（今天到期的题突然被推到 40 天后），而用户点下切换时想的是
 * 「以后按这个排」，不是「把已有的复习全部重排」。FSRS 状态的初始化也发生在下一次
 * 反馈（首次复习 = 初始稳定度），因此从阶梯切过来不会丢历史——review_events 还在，
 * 失手次数照常统计。
 */
import type { Db } from '../db/index.ts';
import {
  FSRS_DEFAULT_MAX_INTERVAL,
  FSRS_DEFAULT_RETENTION,
  FSRS_MAX_INTERVAL_MAX,
  FSRS_MAX_INTERVAL_MIN,
  FSRS_RETENTION_MAX,
  FSRS_RETENTION_MIN,
  fsrsGradeOfFeedback,
  fsrsReview,
  normalizeFsrsParams,
  type ReviewSchedulerId,
} from '../../../shared/src/fsrs.ts';
import type { ReviewFeedback } from '../../../shared/src/index.ts';
import { collectRetentionSignals, retentionFactor } from './retention.ts';
import { dateAfterDays, scheduleNext, stageForIntervalDays } from './schedule.ts';

/** settings 表里三项配置的键（无前缀命名与 reminder.* / contestReminder.* 一致） */
export const REVIEW_SCHEDULER_KEY = 'review.scheduler';
export const REVIEW_FSRS_RETENTION_KEY = 'review.fsrs.retention';
export const REVIEW_FSRS_MAX_INTERVAL_KEY = 'review.fsrs.maxInterval';

export interface ReviewSchedulerSettings {
  scheduler: ReviewSchedulerId;
  /** 目标记忆保留率（仅 fsrs 生效） */
  retention: number;
  /** 最长间隔天数（仅 fsrs 生效） */
  maxInterval: number;
}

/** 读取当前调度配置；缺省/脏值一律回退到「阶梯 + 0.9 保留率 + 365 天」 */
export function readReviewScheduler(db: Db): ReviewSchedulerSettings {
  const rows = db
    .prepare('SELECT key, value FROM settings WHERE key IN (?, ?, ?)')
    .all(REVIEW_SCHEDULER_KEY, REVIEW_FSRS_RETENTION_KEY, REVIEW_FSRS_MAX_INTERVAL_KEY) as Array<{
    key: string;
    value: string;
  }>;
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const scheduler: ReviewSchedulerId = map.get(REVIEW_SCHEDULER_KEY) === 'fsrs' ? 'fsrs' : 'ladder';
  const retentionRaw = Number(map.get(REVIEW_FSRS_RETENTION_KEY));
  const maxIntervalRaw = Number(map.get(REVIEW_FSRS_MAX_INTERVAL_KEY));
  return {
    scheduler,
    retention: Number.isFinite(retentionRaw)
      ? Math.min(FSRS_RETENTION_MAX, Math.max(FSRS_RETENTION_MIN, Math.round(retentionRaw * 100) / 100))
      : FSRS_DEFAULT_RETENTION,
    maxInterval: Number.isFinite(maxIntervalRaw)
      ? Math.min(FSRS_MAX_INTERVAL_MAX, Math.max(FSRS_MAX_INTERVAL_MIN, Math.round(maxIntervalRaw)))
      : FSRS_DEFAULT_MAX_INTERVAL,
  };
}

/**
 * 保存调度配置。三个字段都可省略（只改其中一项）；校验失败抛 Error，
 * 由路由转成 400——这类错误文案是给用户看的，不含 SQL 细节。
 */
export function saveReviewScheduler(
  db: Db,
  patch: { scheduler?: unknown; retention?: unknown; maxInterval?: unknown },
): ReviewSchedulerSettings {
  const upsert = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  );
  if (patch.scheduler !== undefined) {
    if (patch.scheduler !== 'ladder' && patch.scheduler !== 'fsrs') {
      throw new Error("scheduler 需为 'ladder' | 'fsrs'");
    }
    upsert.run(REVIEW_SCHEDULER_KEY, patch.scheduler);
  }
  if (patch.retention !== undefined) {
    const value = Number(patch.retention);
    if (!Number.isFinite(value) || value < FSRS_RETENTION_MIN || value > FSRS_RETENTION_MAX) {
      throw new Error(`目标保留率需在 ${FSRS_RETENTION_MIN}–${FSRS_RETENTION_MAX} 之间`);
    }
    upsert.run(REVIEW_FSRS_RETENTION_KEY, String(Math.round(value * 100) / 100));
  }
  if (patch.maxInterval !== undefined) {
    const value = Number(patch.maxInterval);
    if (!Number.isInteger(value) || value < FSRS_MAX_INTERVAL_MIN || value > FSRS_MAX_INTERVAL_MAX) {
      throw new Error(`最长间隔需为 ${FSRS_MAX_INTERVAL_MIN}–${FSRS_MAX_INTERVAL_MAX} 的整数天`);
    }
    upsert.run(REVIEW_FSRS_MAX_INTERVAL_KEY, String(value));
  }
  return readReviewScheduler(db);
}

/** 当前配置对应的 FSRS 参数（台阶上只暴露保留率与最长间隔，权重用官方默认） */
export function fsrsParamsOf(settings: ReviewSchedulerSettings) {
  return normalizeFsrsParams({
    requestRetention: settings.retention,
    maximumInterval: settings.maxInterval,
  });
}

/** 排期计算所需的条目信息（路由与查询层共用一个形状） */
export interface ReviewScheduleItem {
  id: number;
  problemId: number;
  platform: string;
  problemKey: string;
  stage: number;
  stability: number | null;
  difficulty: number | null;
  /** 上次复习时刻（ISO 8601）；null = 从未复习 */
  lastReviewedAt: string | null;
}

/** 一次反馈落定的排期 */
export interface ReviewSchedule {
  scheduler: ReviewSchedulerId;
  stage: number;
  stability: number | null;
  difficulty: number | null;
  nextDueOn: string;
  intervalDays: number;
  /** 留存系数（仅阶梯模式有意义；FSRS 模式恒为 1，进库只为保持列可审计） */
  factor: number;
  /** 复习当时的可提取概率（仅 FSRS 模式给出，首次复习为 null） */
  retrievability: number | null;
}

/** 距上次复习的整天数；从未复习 / 时间戳非法 / 时钟回拨一律按 0 处理 */
export function elapsedDaysSince(lastReviewedAt: string | null, now: Date): number {
  if (!lastReviewedAt) return 0;
  const at = Date.parse(lastReviewedAt);
  if (!Number.isFinite(at)) return 0;
  return Math.max(0, Math.floor((now.getTime() - at) / 86_400_000));
}

/**
 * 算下一次排期。**两种算法都从这里出**，路由不要再各自拼装：
 * 一旦分叉，「今日训练 / 日历 / 复习库」三处口径就会慢慢走散。
 */
export function scheduleNextReview(
  db: Db,
  userId: number,
  item: ReviewScheduleItem,
  feedback: ReviewFeedback,
  todayStr: string,
  now: Date = new Date(),
  settings: ReviewSchedulerSettings = readReviewScheduler(db),
): ReviewSchedule {
  if (settings.scheduler === 'fsrs') {
    const result = fsrsReview(
      {
        stability: item.stability,
        difficulty: item.difficulty,
        elapsedDays: elapsedDaysSince(item.lastReviewedAt, now),
        grade: fsrsGradeOfFeedback(feedback),
      },
      fsrsParamsOf(settings),
    );
    return {
      scheduler: 'fsrs',
      // 档位仍然回填：换成「第 N 档」展示、以及切回阶梯算法时都能接得上
      stage: stageForIntervalDays(result.intervalDays),
      stability: result.stability,
      difficulty: result.difficulty,
      nextDueOn: dateAfterDays(todayStr, result.intervalDays),
      intervalDays: result.intervalDays,
      factor: 1,
      retrievability: result.retrievability,
    };
  }

  // 阶梯模式：原有行为，一字未改（含留存系数）
  const factor = retentionFactor(
    collectRetentionSignals(db, userId, {
      id: item.id,
      problemId: item.problemId,
      platform: item.platform,
      problemKey: item.problemKey,
    }),
  );
  const next = scheduleNext(item.stage, feedback, todayStr, factor);
  return {
    scheduler: 'ladder',
    stage: next.stage,
    stability: null,
    difficulty: null,
    nextDueOn: next.nextDueOn,
    intervalDays: next.intervalDays,
    factor,
    retrievability: null,
  };
}
