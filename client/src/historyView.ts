/** 写题历史行的稳定键与题目级操作定位（纯函数，供组件与单测共用）。 */
import type { PlatformId } from '../../shared/src/index.ts'

export interface HistoryRowIdentity {
  /** 单次提交 id（仅逐条视图） */
  id?: number
  submissionId?: number
  problemId?: number
  platform?: PlatformId
  /** 题目所属平台；缺失时回退到旧服务端下发的 platform */
  problemPlatform?: PlatformId
  problemKey?: string
}

/**
 * 同一道题的多条提交各有不同 submissionId，必须优先用提交 id 作 rowKey；
 * 按题聚合行没有提交 id，才退回 problemId。只按 problemId 会让逐条视图整表键冲突。
 */
export function historyRowKey(row: HistoryRowIdentity): string {
  const submissionId = row.submissionId ?? row.id
  if (submissionId != null) return `s-${submissionId}`
  if (row.problemId != null) return `p-${row.problemId}`
  return `k-${row.platform ?? ''}-${row.problemKey ?? ''}`
}

/**
 * 笔记 / 复习 / 卡点都是题目级数据，只认题目所属平台（problemPlatform），
 * 不能用提交来源平台（VJudge 转发题否则会 404 或写到另一道题上）。
 */
export function historyProblemTarget(
  row: HistoryRowIdentity,
): { platform: PlatformId; problemKey: string } | null {
  const platform = row.problemPlatform ?? row.platform
  if (!platform || !row.problemKey) return null
  return { platform, problemKey: row.problemKey }
}
