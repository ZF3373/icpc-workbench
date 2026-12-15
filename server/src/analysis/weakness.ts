import type {
  DifficultyWeakness,
  PlatformId,
  WeaknessItem,
  WeaknessProfile,
} from '../../../shared/src/index.ts';
import { canonicalTag, codeOfTag } from '../../../shared/src/index.ts';
import type { Db } from '../db/index.ts';
import {
  accountClause,
  bump,
  bucketForDifficulty,
  fetchRows,
  rate,
  round2,
  safeTags,
  timeClause,
  type StatsFilter,
  type MutableStat,
  type SubmissionRow,
} from './stats.ts';
import { filterNoiseTags } from './tags.ts';
import { conceptStatsFor, INFORMATIVENESS_FLOOR } from '../knowledge/conceptStats.ts';
import { loadPracticeEvidence } from './practiceEvidence.ts';
import { problemIdentity } from '../problems/identity.ts';

export type { DifficultyWeakness, WeaknessItem, WeaknessProfile };

export interface WeaknessOptions {
  minAttempts?: number;
  topN?: number;
  /** 覆盖 tags 列来源（双口径对比：'p.tags AS tags' = tag 口径；缺省 = 知识点口径） */
  tagsSql?: string;
  /** 账号/平台作用域：整体平均 AC 率（弱项基准）也随作用域收窄，见 accountClause */
  platform?: PlatformId;
  account?: string;
  from?: string;
  to?: string;
  /**
   * 已拉取好的提交行（summary 内与总体统计共用同一份快照，避免再跑一遍全量查询）。
   * 必须由同作用域、同 tagsSql 的 fetchRows 产出；给了 rows 时 tagsSql 不再生效。
   */
  rows?: SubmissionRow[];
}

/**
 * 弱项画像：相对用户自身总体 AC 率的偏差打分。
 * - 各 tag：gap = 总体AC率 - 该tagAC率（正 = 弱），过滤样本不足的 tag
 * - evidenceGap 叠加卡点和最近复习失手的证据缺口，用于排序与推荐，原始 gap 不变
 * - 各难度桶：同样偏差计算
 */
export function computeWeakness(
  db: Db,
  userId: number,
  opts: WeaknessOptions = {},
): WeaknessProfile {
  const minAttempts = opts.minAttempts ?? 5;
  const topN = opts.topN ?? 10;
  const scope = { platform: opts.platform, account: opts.account, from: opts.from, to: opts.to };
  const rows = opts.rows ?? fetchRows(db, userId, scope, opts.tagsSql);
  const totalAc = rows.filter((r) => r.verdict === 'AC').length;
  const avgAcRate = rate(rows.length, totalAc);

  const tagMap = new Map<string, MutableStat>();
  const solvedByTag = new Map<string, Set<string>>();
  const attemptedByTag = new Map<string, Set<string>>();
  const evidenceSolvedByTag = new Map<string, Set<string>>();
  const evidenceFor = loadPracticeEvidence(db, userId);
  for (const r of rows) {
    const isAc = r.verdict === 'AC';
    const identity = problemIdentity({ platform: r.platform, problemKey: r.problem_key });
    // 只统计算法能力维度标签：来源/赛事/年份等噪声标签不参与弱项画像；
    // 英文别名归并到中文规范名（dp → 动态规划），避免同一知识点拆成两个弱项条目
    for (const tag of new Set(filterNoiseTags(safeTags(r.tags)).map((t) => canonicalTag(t)))) {
      bump(tagMap, tag, isAc);
      if (!attemptedByTag.has(tag)) attemptedByTag.set(tag, new Set());
      attemptedByTag.get(tag)!.add(identity);
      if (isAc) {
        if (!solvedByTag.has(tag)) solvedByTag.set(tag, new Set());
        solvedByTag.get(tag)!.add(`${r.platform}:${r.problem_key}`);
        if (!evidenceSolvedByTag.has(tag)) evidenceSolvedByTag.set(tag, new Set());
        evidenceSolvedByTag.get(tag)!.add(identity);
      }
    }
  }

  // 难度分布（与 code 无关）只算一次、信息量按桶缓存；否则每 tag 都重跑同一条 GROUP BY 查询。
  const weightFor = buildWeightContext(db, userId, scope);

  const items: WeaknessItem[] = [...tagMap.entries()]
    .map(([tag, s]) => {
      const acRate = rate(s.attempts, s.ac);
      const gap = round2(avgAcRate - acRate);
      // 该 tag 对应的概念 code（粗类标签如「数学（综合）」也能取到）；
      // 取不到 code 时权重按 1 处理（不惩罚未纳入 taxonomy 的标签）
      const code = codeOfTag(tag);
      const weight = code === undefined ? 1 : weightFor(code);
      const evidence = evidenceFor(attemptedByTag.get(tag)!, evidenceSolvedByTag.get(tag) ?? new Set(), code);
      const evidenceGap = round2(gap + evidence.supportGap);
      return {
        tag,
        attempts: s.attempts,
        ac: s.ac,
        acRate,
        avgAcRate,
        gap,
        rank: round2(evidenceGap * weight),
        solved: solvedByTag.get(tag)?.size ?? 0,
        evidence,
        evidenceGap,
      };
    })
    .filter((i) => i.attempts >= minAttempts)
    .sort((a, b) => b.rank - a.rank)
    .slice(0, topN);

  const diffMap = new Map<string, MutableStat>();
  for (const r of rows) {
    bump(diffMap, bucketForDifficulty(r.difficulty), r.verdict === 'AC');
  }
  const byDifficulty: DifficultyWeakness[] = [...diffMap.entries()]
    .map(([bucket, s]) => {
      const acRate = rate(s.attempts, s.ac);
      return { bucket, attempts: s.attempts, ac: s.ac, acRate, gap: round2(avgAcRate - acRate) };
    })
    .filter((i) => i.attempts >= minAttempts)
    .sort((a, b) => b.gap - a.gap);

  return { items, byDifficulty, generatedAt: new Date().toISOString() };
}

/**
 * 预计算弱项加权的上下文：难度分布（与 code 无关）只查一次，信息量按难度桶缓存。
 * 返回 `code → 权重` 闭包供逐 tag 计算，避免每 tag 都重跑同一条 GROUP BY 查询、
 * 且逐 (tag × 桶) prepare+get（改为整桶 Map 一次取回）。
 */
function buildWeightContext(
  db: Db,
  userId: number,
  scope: StatsFilter,
): (code: string) => number {
  const clause = accountClause(scope);
  const time = timeClause(scope);
  const dist = db
    .prepare(
      `SELECT p.difficulty AS difficulty, COUNT(*) AS attempts
         FROM submissions s JOIN problems p ON p.id = s.problem_id
        WHERE s.user_id = ?${clause.sql}${time.sql}
        GROUP BY p.difficulty`,
    )
    .all(userId, ...clause.params, ...time.params) as unknown as Array<{
    difficulty: number | null;
    attempts: number;
  }>;
  const infoByBucket = new Map<string, Map<string, number>>();
  const infoOf = (bucket: string): Map<string, number> => {
    let m = infoByBucket.get(bucket);
    if (!m) {
      m = conceptStatsFor(db, bucket);
      infoByBucket.set(bucket, m);
    }
    return m;
  };
  return (code: string): number => {
    let total = 0;
    let weighted = 0;
    for (const r of dist) {
      const raw = infoOf(bucketForDifficulty(r.difficulty)).get(code);
      // 与 informativenessFor 同口径：未统计到 → 1；命中 → max(FLOOR, 原始值)。
      const w = raw === undefined ? 1 : Math.max(INFORMATIVENESS_FLOOR, raw);
      total += r.attempts;
      weighted += r.attempts * w;
    }
    return total === 0 ? 1 : weighted / total;
  };
}
