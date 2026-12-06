/**
 * 复习到期展示口径（今日训练 / 日历板块共用）。
 *
 * 抽成纯函数是为了让「哪天算到期、逾期怎么显示、排序按什么」只有一处定义：
 * 三个界面（复习库 / 今日训练 / 日历）对同一条目给出不同说法，用户就无从判断该信谁。
 */
import dayjs from 'dayjs'
import type { ReviewItem } from './types'
import type { PlatformId } from '../../shared/src/index.ts'

export interface DueText {
  /** 展示文案 */
  text: string
  /** 是否属于「现在就该做」（今日到期或已逾期） */
  due: boolean
  /** 已逾期（到期日早于今天） */
  overdue: boolean
}

/**
 * 到期文案。用本地日（dayjs）与日历页「今天」一致——
 * 用 toISOString() 取 UTC 日会让 UTC+8 用户在本地 0–8 点把「今日到期」判成逾期。
 */
export function dueText(item: ReviewItem, today = dayjs().format('YYYY-MM-DD')): DueText {
  if (item.nextDueOn < today) return { text: `逾期 ${item.nextDueOn}`, due: true, overdue: true }
  if (item.nextDueOn === today) return { text: '今日到期', due: true, overdue: false }
  return { text: item.nextDueOn, due: false, overdue: false }
}

/**
 * 排序：逾期最前（欠得越久越靠前），其次今日到期，再按到期日升序。
 * 同到期日按难度升序（先热身再做难的），难度未知沉底。
 */
export function sortDueItems(items: ReviewItem[], today = dayjs().format('YYYY-MM-DD')): ReviewItem[] {
  const rank = (i: ReviewItem): number => (i.nextDueOn < today ? 0 : i.nextDueOn === today ? 1 : 2)
  return [...items].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      a.nextDueOn.localeCompare(b.nextDueOn) ||
      (a.difficulty ?? Number.MAX_SAFE_INTEGER) - (b.difficulty ?? Number.MAX_SAFE_INTEGER) ||
      a.id - b.id,
  )
}

/** 统计「现在就该做」的数量（今日到期 + 逾期），与复习库页 dueCount 同口径 */
export function countDue(items: ReviewItem[], today = dayjs().format('YYYY-MM-DD')): number {
  return items.filter((i) => i.nextDueOn <= today).length
}

/** 在当前到期/全部队列内检索，保留原来的到期顺序。多个关键词须同时命中。 */
export function filterReviewItems(items: ReviewItem[], query: string, platform?: PlatformId): ReviewItem[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  return items.filter(item => {
    if (platform && item.platform !== platform) return false
    const text = [item.problemKey, item.title, ...item.tags, item.note ?? ''].join(' ').toLocaleLowerCase()
    return terms.every(term => text.includes(term))
  })
}

/** 比较本地日历日；UTC 日序差避免夏令时造成一天只有 23/25 小时的误差。 */
export function reviewTimingText(reviewedAt: string, dueOn: string): string {
  const timestamp = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(reviewedAt)
    ? reviewedAt.replace(' ', 'T') + 'Z' : reviewedAt
  const reviewedOn = dayjs(timestamp).format('YYYY-MM-DD')
  const days = Math.round((Date.parse(`${reviewedOn}T00:00:00Z`) - Date.parse(`${dueOn}T00:00:00Z`)) / 86_400_000)
  if (!Number.isFinite(days)) return '日期未知'
  return days > 0 ? `逾期 ${days} 天` : days < 0 ? `提前 ${-days} 天` : '按期复习'
}

/**
 * 反馈按钮的元信息：复习库 / 今日训练 / 日历共用同一套文案。
 *
 * 两种排期算法的「按钮后果」完全不同，提示文案必须跟着算法走（issue #76）：
 * - ladder：档位推进，困难 = 退回两档；
 * - fsrs：困难 = 判定为遗忘（Again，稳定度回落到失手值）、掌握 = Good、轻松 = Easy，
 *   具体排到几天后由当时的记忆状态算出，按钮上给不出定数，只能说明语义。
 * 定数由服务端按条目的记忆状态算好（ReviewItem.preview），这里只负责拼进提示。
 */
export const FEEDBACK_META = {
  ladder: [
    { key: 'hard' as const, label: '困难', tip: '困难 · 退回两档（不是从头再来）', danger: true },
    { key: 'ok' as const, label: '掌握', tip: '掌握 · 前进一档', danger: false },
    { key: 'easy' as const, label: '轻松', tip: '轻松 · 跳进两档', danger: false },
  ],
  fsrs: [
    { key: 'hard' as const, label: '困难', tip: '困难 · 记为遗忘（Again）：稳定度回落到失手值，间隔大幅缩短', danger: true },
    { key: 'ok' as const, label: '掌握', tip: '掌握 · 记为记住（Good）：稳定度按本次可提取概率增长', danger: false },
    { key: 'easy' as const, label: '轻松', tip: '轻松 · 记为轻松（Easy）：稳定度额外加成', danger: false },
  ],
} as const

/** 按算法取反馈按钮元信息（缺省阶梯，兼容尚未下发 scheduler 的旧数据/旧服务端） */
export function feedbackMeta(scheduler?: string) {
  return scheduler === 'fsrs' ? FEEDBACK_META.fsrs : FEEDBACK_META.ladder
}

/**
 * 反馈按钮的提示文案：FSRS 模式下把「这一档会排到几天后」直接算给用户看
 * （服务端已按条目算好 preview，前端只查表），阶梯模式仍只说明档位后果。
 */
export function feedbackTip(item: ReviewItem, meta: { key: 'hard' | 'ok' | 'easy'; tip: string }): string {
  const days = item.preview?.[meta.key]
  if (item.scheduler === 'fsrs' && typeof days === 'number') return `${meta.tip} · 约 ${days} 天后`
  return meta.tip
}

/**
 * 条目的排期表述（tooltip 与卡片内文案共用）：
 * - ladder：第 N 档 / X 天
 * - fsrs：稳定度 X.X 天 / 间隔 X 天（没复习过的新条目还没有稳定度）
 */
export function scheduleMeta(item: ReviewItem): string {
  const parts = [`间隔 ${item.intervalDays} 天`]
  if (item.scheduler === 'fsrs') {
    parts.push(item.stability ? `稳定度 ${item.stability.toFixed(1)} 天` : '尚未建立记忆状态')
    if (item.memoryDifficulty) parts.push(`记忆难度 ${item.memoryDifficulty.toFixed(1)}`)
  } else {
    parts.push(`第 ${item.stage + 1} 档`)
  }
  return parts.join(' · ')
}

/** 稳定度的口语化分档（给界面一个「这题记牢了吗」的快速判断） */
export function stabilityLabel(stability: number | null): string {
  if (stability === null) return '未建立'
  if (stability < 3) return '很生疏'
  if (stability < 10) return '刚记牢'
  if (stability < 30) return '较稳'
  if (stability < 120) return '稳定'
  return '长期记住'
}
