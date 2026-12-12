import { readJson, writeJson } from './persistence.ts'
import type { TemplateContentInfo } from './types'

/**
 * 模板库条目顺序：默认「已写优先」——写过模板的排在分类最前面，剩下的按课程顺序跟在后面。
 *
 * 为什么排序放在客户端：分类里的条目 = 内置课程（大纲顺序）+ 自建模板（创建顺序），
 * 服务端下发的那份顺序就是课程大纲本身，AI 写入目标、导出、下一课推荐都依赖它；
 * 「这一屏先看什么」只是显示偏好，不该传染给别的读接口，也不该写进库里。
 *
 * 序号的处理见 OrderedTemplateRow.ordinal：排序只换位置，不换编号。
 */

export const TEMPLATE_ORDER_KEY = 'icpc-template-order-v1'

export type TemplateOrderMode = 'written' | 'course'

/** 与本模块相关的条目字段：自建模板内容在自身字段上，内置条目内容在 content 上 */
export interface TemplateLike {
  custom?: boolean
  code?: string | null
  idea?: string | null
  content?: TemplateContentInfo | null
}

/** localStorage 可能残留旧值或手改值：只有明确的 'course' 才算课程顺序，其余一律回到已写优先 */
export function normalizeTemplateOrderMode(raw: unknown): TemplateOrderMode {
  return raw === 'course' ? 'course' : 'written'
}

export function readTemplateOrderMode(): TemplateOrderMode {
  return normalizeTemplateOrderMode(readJson<unknown>(TEMPLATE_ORDER_KEY))
}

export function writeTemplateOrderMode(mode: TemplateOrderMode): void {
  writeJson(TEMPLATE_ORDER_KEY, mode)
}

/**
 * 是否「写过模板」：自建模板天然算写过；内置条目看是否填过代码或思路。
 *
 * 口径必须与卡片上的「待写入」标签、导出 bundle 的收录条件一致 —— 三处各判一套的话，
 * 会出现「标着待写入却排在写过的一堆里」这种自相矛盾的界面。
 */
export function hasWrittenTemplate(t: TemplateLike): boolean {
  if (t.custom) return true
  return !!(t.content?.code?.trim() || t.content?.idea?.trim())
}

export interface OrderedTemplateRow<T> {
  template: T
  /**
   * 原始序号（1 起，按分类下发顺序算）：排序后卡片上仍然显示它。
   * 不用排序后的位置编号 —— 写一条模板就让后面的课全部换号，
   * 想找「第 07 讲」的人会当场找不着。
   */
  ordinal: number
}

export interface OrderedTemplates<T> {
  rows: OrderedTemplateRow<T>[]
  /** 已写优先时前段的条数：落在 (0, rows.length) 之间时，两段中间要画一条分界 */
  pinnedCount: number
}

export function orderCategoryTemplates<T extends TemplateLike>(
  templates: readonly T[],
  mode: TemplateOrderMode,
): OrderedTemplates<T> {
  const base = templates.map((template, index) => ({ template, ordinal: index + 1 }))
  if (mode === 'course') return { rows: base, pinnedCount: 0 }

  const pinned: OrderedTemplateRow<T>[] = []
  const rest: OrderedTemplateRow<T>[] = []
  // 两组内部都保持下发顺序：同一批写过的模板不该因为写的时间不同而互相插队
  for (const row of base) (hasWrittenTemplate(row.template) ? pinned : rest).push(row)
  return { rows: [...pinned, ...rest], pinnedCount: pinned.length }
}
