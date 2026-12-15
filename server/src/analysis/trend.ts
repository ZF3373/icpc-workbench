import type { Db } from '../db/index.ts';
import {
  bucketForDifficulty,
  fetchLiteRows,
  type MutableStat,
  type SubmissionLiteRow,
  type StatsFilter,
} from './stats.ts';

export interface TrendPoint {
  week: string;
  attempts: number;
  ac: number;
  solved: number;
  avgDifficulty: number | null;
  /** 该周 AC 题按难度桶的计数 */
  difficultyDist: Record<string, number>;
}

/** ISO-8601 周键，如 2026-W33。 */
export function getWeekKey(d: Date): string {
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - dayNum + 3);
  const firstThursday = new Date(Date.UTC(date.getUTCFullYear(), 0, 4));
  const week =
    1 +
    Math.round(
      ((date.getTime() - firstThursday.getTime()) / 86400000 -
        3 +
        ((firstThursday.getUTCDay() + 6) % 7)) /
        7,
    );
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/**
 * 趋势窗口的 SQL 下界（ISO 字符串）。
 * 窗口按 UTC 日划分（getWeekKey 用 submitted_at 的 UTC 日期），横轴首周是
 * 「now 的 UTC 日往前 (weeks-1) 周」所在的那一周 —— 注意它可能从该周的周一更早开始，
 * 因此下界取其**周一零点**，而不是 cursor 当日：否则首周会漏掉周一至 cursor 之间的提交，
 * 让首周计数变小。再往前多留一天纯属保守余量（多出的行属于上一周，不在输出窗口内，不影响结果）。
 */
function trendWindowStart(now: Date, weeks: number): string {
  const cursor = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - (weeks - 1) * 7 * 86400000;
  const dayNum = (new Date(cursor).getUTCDay() + 6) % 7;
  return new Date(cursor - (dayNum + 1) * 86400000).toISOString();
}

export function computeTrend(
  db: Db,
  userId: number,
  weeks = 12,
  /** 锚定"当前周"，默认系统时间；测试注入固定时间 */
  now: Date = new Date(),
  /** 账号/平台作用域（多账号统计隔离）；省略 = 全部账号，与既有调用行为一致 */
  scope: StatsFilter = {},
  /** 已拉取好的提交行（summary 内复用同一份快照）；必须与 scope 同作用域 */
  rows?: SubmissionLiteRow[],
): TrendPoint[] {
  // 行序显式固定为 (platform, account, id)：difficultyDist 的键序取决于各难度桶首次出现的
  // 先后，而带时间窗的查询原本会走 idx_submissions_user_time（按时间序），键序会随之改变。
  // 这是唯一一处把「不排序的索引扫描序」固化成对外可见结构的依赖，故在此显式钉住。
  const explicitRange = Boolean(scope.from || scope.to);
  const weekKey = explicitRange
    ? (date: Date) => getWeekKey(new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())))
    : getWeekKey;
  const allRows =
    rows ??
    fetchLiteRows(db, userId, { ...scope, from: scope.from ?? trendWindowStart(now, weeks) }, 's.platform, s.account, s.id');
  const byWeek = new Map<string, MutableStat>();
  const solvedByWeek = new Map<string, Set<string>>();
  const acDifficultyByWeek = new Map<string, number[]>();
  const distByWeek = new Map<string, Map<string, number>>();

  for (const r of allRows) {
    const wk = weekKey(new Date(r.submitted_at));
    const isAc = r.verdict === 'AC';
    bump(byWeek, wk, isAc);
    if (isAc) {
      if (!solvedByWeek.has(wk)) solvedByWeek.set(wk, new Set());
      solvedByWeek.get(wk)!.add(`${r.platform}:${r.problem_key}`);
      if (r.difficulty !== null && Number.isFinite(r.difficulty)) {
        if (!acDifficultyByWeek.has(wk)) acDifficultyByWeek.set(wk, []);
        acDifficultyByWeek.get(wk)!.push(r.difficulty);
      }
      const bucket = bucketForDifficulty(r.difficulty);
      if (!distByWeek.has(wk)) distByWeek.set(wk, new Map());
      const dist = distByWeek.get(wk)!;
      dist.set(bucket, (dist.get(bucket) ?? 0) + 1);
    }
  }

  // 横轴固定为含当前周在内的最近 N 个连续自然周，无提交的周补 0：
  // 若只取有数据的周，空周会被跳过，柱子位置与日期标注错位
  const cursor = explicitRange ? new Date(now.getFullYear(), now.getMonth(), now.getDate() - (weeks - 1) * 7) : new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - (weeks - 1) * 7 * 86400000,
  );
  const points: TrendPoint[] = [];
  for (let i = 0; i < weeks; i++) {
    const wk = weekKey(cursor);
    const s = byWeek.get(wk) ?? { attempts: 0, ac: 0 };
    const diffs = acDifficultyByWeek.get(wk) ?? [];
    const avg =
      diffs.length === 0
        ? null
        : Math.round((diffs.reduce((a, b) => a + b, 0) / diffs.length) * 10) / 10;
    const dist: Record<string, number> = {};
    for (const [bucket, count] of distByWeek.get(wk) ?? new Map()) {
      dist[bucket] = count;
    }
    points.push({
      week: wk,
      attempts: s.attempts,
      ac: s.ac,
      solved: solvedByWeek.get(wk)?.size ?? 0,
      avgDifficulty: avg,
      difficultyDist: dist,
    });
    if (explicitRange) cursor.setDate(cursor.getDate() + 7);
    else cursor.setUTCDate(cursor.getUTCDate() + 7);
  }
  return points;
}

function bump(map: Map<string, MutableStat>, key: string, isAc: boolean): void {
  const cur = map.get(key) ?? { attempts: 0, ac: 0 };
  cur.attempts += 1;
  if (isAc) cur.ac += 1;
  map.set(key, cur);
}
