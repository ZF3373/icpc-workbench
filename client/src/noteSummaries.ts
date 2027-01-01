/** 笔记摘要的批量读取（POST /api/notes/summaries）。
 * 题目列表一次请求拿回整页「有没有笔记」，点击某行时再由按钮取全文。 */
import { post } from './api'
import { problemIdentityOf } from './problemIdentity'

export interface NoteSummary {
  summary: string
  updatedAt: string
}

export interface NoteSummariesResponse {
  problems: Record<string, NoteSummary>
  contests: Record<string, NoteSummary>
}

export interface NoteSummaryRef {
  platform: string
  problemKey: string
  identity?: string
}

/**
 * 批量读取当前页题目的「有/无笔记」状态。
 * 返回 null 表示接口失败：调用方据此让每个按钮回退到按需 GET，旧服务端也不会坏。
 * 只保留请求过的题目键，避免摘要接口未来的附加字段污染当前页状态。
 */
export async function fetchProblemNotePresence(refs: NoteSummaryRef[]): Promise<Record<string, boolean> | null> {
  const unique = new Map<string, { platform: string; problemKey: string }>()
  for (const ref of refs) {
    if (!ref.platform || !ref.problemKey) continue
    const identity = ref.identity ?? problemIdentityOf(ref.platform, ref.problemKey)
    if (!unique.has(identity)) unique.set(identity, { platform: ref.platform, problemKey: ref.problemKey })
  }
  if (unique.size === 0) return {}
  try {
    const res = await post<NoteSummariesResponse>('/api/notes/summaries', {
      problems: [...unique.values()],
    })
    const out: Record<string, boolean> = {}
    for (const identity of unique.keys()) out[identity] = Boolean(res.problems?.[identity])
    return out
  } catch {
    return null
  }
}
