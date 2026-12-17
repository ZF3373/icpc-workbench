/**
 * 赛事中心「日历页签」（即将开始 / 进行中 / 最近结束）的展示层纯函数。
 *
 * 为什么单独抽出来：按天分组、时:分缩写、结束多久都是纯计算，放进组件里测不了
 * （仓库没有组件测试设施，见 assistantSessionOrder.ts 的说明）。这里只算展示数据，
 * 不碰请求、不碰 React 状态。
 */

import { type ContestInfo, type ContestRatingStatus, type OfficialBoardResponse, type OfficialContestItem, type ParticipatedContest, type PlatformId } from '../../../shared/src/index.ts'
import { catalogEntryOf, isCatalogReady, platformDisplayOf } from '../platformCatalog'

export type ContestTab = 'upcoming' | 'running' | 'finished' | 'participated' | 'followed'
export type ProgressFilter = 'all' | 'pending' | 'complete' | 'unknown'
export type EvidenceFilter = 'all' | 'recorded' | 'inferred'
export interface ContestView {
  tab: ContestTab
  platform?: PlatformId
  query: string
  category: string
  progress: ProgressFilter
  evidence: EvidenceFilter
  ratingStatus: 'all' | ContestRatingStatus
  sort: 'date' | 'activity'
  page: number
}

/**
 * 链接参数里的平台是否可选。
 *
 * 平台清单只来自运行时目录（主程序不再内置任何 OJ）：
 * - 目录已加载：没装插件的平台不存在，脏值一律丢弃；日历页签还要求平台声明了 `hasCalendar`
 *   （参赛页不要求 —— 有的平台有参赛记录但没有日历，如 QOJ）；
 * - 目录还没加载：只做形态校验，否则深链的平台筛选会在首屏被清掉。
 */
export function isSelectableContestPlatform(platform: string | null, tab: ContestTab): boolean {
  if (platform === null || platform === '') return false
  if (!isCatalogReady()) return true
  const entry = catalogEntryOf(platform)
  if (!entry) return false
  return tab === 'participated' || entry.meta.hasCalendar === true
}
export function readContestView(params: URLSearchParams): ContestView {
  const rawTab = params.get('tab')
  const tab: ContestTab = rawTab === 'running' || rawTab === 'finished' || rawTab === 'participated' || rawTab === 'followed' ? rawTab : 'upcoming'
  const rawPlatform = params.get('platform') as PlatformId
  const platform = isSelectableContestPlatform(rawPlatform, tab) ? rawPlatform : undefined
  const progress = params.get('progress')
  const evidence = params.get('evidence')
  const ratingStatus = params.get('ratingStatus')
  const page = Number(params.get('page') ?? 1)
  return {
    tab, platform, query: params.get('q') ?? '', category: tab === 'participated' ? '' : params.get('category') ?? '',
    progress: tab === 'participated' && (progress === 'pending' || progress === 'complete' || progress === 'unknown') ? progress : 'all',
    evidence: tab === 'participated' && (evidence === 'recorded' || evidence === 'inferred') ? evidence : 'all',
    ratingStatus: tab === 'participated' && (ratingStatus === 'rated' || ratingStatus === 'unrated' || ratingStatus === 'pending') ? ratingStatus : 'all',
    sort: tab === 'participated' && params.get('sort') === 'activity' ? 'activity' : 'date',
    page: Number.isSafeInteger(page) && page > 0 ? Math.min(10000, page) : 1,
  }
}

export function contestViewParams(view: ContestView): URLSearchParams {
  const params = new URLSearchParams()
  if (view.tab !== 'upcoming') params.set('tab', view.tab)
  if (view.platform) params.set('platform', view.platform)
  if (view.query) params.set('q', view.query)
  if (view.category) params.set('category', view.category)
  if (view.progress !== 'all') params.set('progress', view.progress)
  if (view.evidence !== 'all') params.set('evidence', view.evidence)
  if (view.ratingStatus !== 'all') params.set('ratingStatus', view.ratingStatus)
  if (view.sort !== 'date') params.set('sort', view.sort)
  if (view.page > 1) params.set('page', String(view.page))
  return params
}

/** 本地提交题数不能当总题数；缺提交明细也不能声称该场没交题。 */
export function upsolveProgress(c: ParticipatedContest): { status: Exclude<ProgressFilter, 'all'>; total: number | null; remaining: number | null } {
  const count = c.totalProblemCount ?? c.source?.problemCount
  const total = count != null && Number.isSafeInteger(count) && count > 0 ? count : null
  if (total !== null && c.acProblemCount >= total) return { status: 'complete', total, remaining: 0 }
  if (total === null || c.submissionCount === 0 || c.acCountIsLowerBound) return { status: 'unknown', total, remaining: null }
  return { status: 'pending', total, remaining: Math.max(0, total - c.acProblemCount) }
}

/** 平台记录 / 赛时信号与集中作答推测分开筛选，未知证据不冒充已确认。 */
export function filterParticipated(contests: readonly ParticipatedContest[], filter: Partial<ContestView>): ParticipatedContest[] {
  const normalize = (text: string) => text.normalize('NFKC').toLocaleLowerCase()
  const terms = normalize(filter.query ?? '').trim().split(/\s+/).filter(Boolean)
  const recorded = new Set(['contest', 'virtual', 'key-pattern', 'calendar-window', 'joined-list'])
  const timestamp = (iso: string | null) => {
    const time = iso ? Date.parse(iso) : NaN
    return Number.isFinite(time) ? time : -Infinity
  }
  return contests.filter(c => {
    if (filter.platform && c.platform !== filter.platform) return false
    if (filter.progress && filter.progress !== 'all' && upsolveProgress(c).status !== filter.progress) return false
    if (filter.evidence === 'recorded' && !recorded.has(c.evidence)) return false
    if (filter.evidence === 'inferred' && c.evidence !== 'gym' && c.evidence !== 'heuristic') return false
    const ratingStatus = c.ratingStatus ?? (c.source?.ratingChange == null ? 'pending' : c.source.ratingChange === 0 ? 'unrated' : 'rated')
    if (filter.ratingStatus && filter.ratingStatus !== 'all' && ratingStatus !== filter.ratingStatus) return false
    const platform = platformDisplayOf(c.platform)
    const text = normalize([c.name, c.contestId, c.platform, platform?.name, ...(c.accounts ?? [])].join(' '))
    return terms.every(term => text.includes(term))
  }).sort((a, b) => {
    const primary = filter.sort === 'activity'
      ? timestamp(b.lastSubmittedAt) - timestamp(a.lastSubmittedAt)
      : timestamp(b.startTimeIso) - timestamp(a.startTimeIso)
    if (primary && !Number.isNaN(primary)) return primary
    const secondary = timestamp(b.startTimeIso) - timestamp(a.startTimeIso)
    return secondary && !Number.isNaN(secondary) ? secondary : a.key.localeCompare(b.key)
  })
}

/** 参与按天分组的最小结构 */
export interface ContestLike {
  startTimeIso: string | null
}

export interface ContestDayGroup<T extends ContestLike> {
  /** 稳定 key：本地日期 yyyy-MM-dd；「时间待定」组为 none */
  key: string
  /** 展示标签：今天 · 10月3日 周五 / 明天 … / 昨天 … / 10月5日 周日 / 时间待定 */
  label: string
  items: T[]
}

/**
 * 按比赛开始时刻的**本地日历日**分组；组内保持传入顺序（API 已按时间排序），
 * 组按首次出现顺序排列。无开始时间 / 非法时间的场次归入末尾「时间待定」组。
 * 相对日仅区分 昨天/今天/明天 —— 更远的日期写星期几比「3 天后」直观，倒计时由卡片自己承担。
 */
export function groupContestsByDay<T extends ContestLike>(
  contests: readonly T[],
  now: Date = new Date(),
): ContestDayGroup<T>[] {
  const fmtDay = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' })
  const fmtWeek = new Intl.DateTimeFormat('zh-CN', { weekday: 'short' })
  const dayKey = (d: Date): string =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const startOfLocalDay = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const today = startOfLocalDay(now)

  const groups = new Map<string, ContestDayGroup<T>>()
  const pending: T[] = []
  for (const c of contests) {
    const d = c.startTimeIso ? new Date(c.startTimeIso) : null
    if (!d || !Number.isFinite(d.getTime())) {
      pending.push(c)
      continue
    }
    const key = dayKey(d)
    let g = groups.get(key)
    if (!g) {
      const diffDays = Math.round((startOfLocalDay(d) - today) / 86_400_000)
      const rel = diffDays === 0 ? '今天' : diffDays === 1 ? '明天' : diffDays === -1 ? '昨天' : null
      const base = `${fmtDay.format(d)} ${fmtWeek.format(d)}`
      g = { key, label: rel ? `${rel} · ${base}` : base, items: [] }
      groups.set(key, g)
    }
    g.items.push(c)
  }
  const out = [...groups.values()]
  if (pending.length > 0) out.push({ key: 'none', label: '时间待定', items: pending })
  return out
}

/** 分组卡内的开始时刻只显示时:分（日期由组头承担） */
export function fmtTimeHm(iso: string | null): string {
  if (!iso) return '时间待定'
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return '时间待定'
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** 关注列表条目（服务端 contests/follows.ts 的 FollowedContest 投影） */
export interface FollowedContestView {
  contestKey: string
  platform: PlatformId
  name: string
  startTimeMs: number | null
  durationMinutes: number
  url: string | null
  createdAt: string
}

/**
 * 关注条目 → 卡片用的 ContestInfo（id 必须还原为 contestKey：关注按钮靠它 PUT/DELETE）。
 * 关注表里不存分类，统一标「关注」—— 分组与倒计时只需要时间字段。
 */
export function followedToContestInfo(f: FollowedContestView): ContestInfo {
  return {
    id: f.contestKey,
    platform: f.platform,
    name: f.name,
    category: '关注',
    startTimeIso: f.startTimeMs === null ? null : new Date(f.startTimeMs).toISOString(),
    durationMinutes: f.durationMinutes,
    phase: 'UNKNOWN',
    url: f.url ?? '',
  }
}

/**
 * 关注页签的展示列表：未开始 / 进行中 / 最近 keepDays 天内结束的场次，按开赛时间升序；
 * 时间待定的排最后（仍然展示，用户才知道它还关注着、只是没排期）。
 */
export function visibleFollows<T extends FollowedContestView>(follows: readonly T[], now = Date.now(), keepDays = 30): T[] {
  const horizon = now - keepDays * 86_400_000
  return follows
    .filter(f => {
      if (f.startTimeMs === null) return true
      const endMs = f.startTimeMs + f.durationMinutes * 60_000
      return endMs >= horizon
    })
    .sort((a, b) => {
      if (a.startTimeMs === null && b.startTimeMs === null) return a.createdAt.localeCompare(b.createdAt)
      if (a.startTimeMs === null) return 1
      if (b.startTimeMs === null) return -1
      return a.startTimeMs - b.startTimeMs
    })
}

export type FollowPhase = 'upcoming' | 'running' | 'finished'
/** 关注卡片处于哪个阶段（卡片据此切换倒计时文案；无开赛时间按待定处理） */
export function followPhase(f: FollowedContestView, now = Date.now()): FollowPhase | null {
  if (f.startTimeMs === null) return null
  if (now < f.startTimeMs) return 'upcoming'
  if (now < f.startTimeMs + f.durationMinutes * 60_000) return 'running'
  return 'finished'
}

/**
 * 赛前提醒窗口的纯判定（提醒器每分钟调用一次；导出供单测）：
 * - 没开赛时间 / 已提醒过 / 已开赛 / 超出提醒窗口 → null（不提醒）
 * - 否则返回距开赛分钟数（≥1），供文案使用
 */
export function reminderDue(
  contest: Pick<FollowedContestView, 'contestKey' | 'startTimeMs'>,
  fired: Readonly<Record<string, string>>,
  now: number,
  windowMs: number,
): number | null {
  if (contest.startTimeMs === null) return null
  if (fired[contest.contestKey] !== undefined) return null
  const diff = contest.startTimeMs - now
  if (diff <= 0 || diff > windowMs) return null
  return Math.max(1, Math.round(diff / 60_000))
}

/** 最近结束页签：距结束多久（结束瞬间显示「刚刚结束」） */
export function endedAgo(iso: string, durationMinutes: number, now: number = Date.now()): string {
  const end = new Date(iso).getTime() + durationMinutes * 60_000
  const diff = now - end
  if (diff <= 60_000) return '刚刚结束'
  const d = Math.floor(diff / 86_400_000)
  const h = Math.floor((diff % 86_400_000) / 3_600_000)
  const m = Math.floor((diff % 3_600_000) / 60_000)
  if (d > 0) return `${d} 天 ${h} 小时前结束`
  if (h > 0) return `${h} 小时 ${m} 分前结束`
  return `${m} 分钟前结束`
}

/**
 * 「官方赛事」区块的显示数据：只留今天及以后 + 按日期升序。
 * 官方 API 的 date 是 YYYY-MM-DD 的日历日（无时刻），按本地日期串比较即可。
 */
export function officialUpcoming(
  board: OfficialBoardResponse | null | undefined,
  now: Date = new Date(),
): OfficialContestItem[] {
  const today = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-')
  return (board?.contests ?? [])
    .filter(c => c.date !== null && c.date >= today)
    .sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '') || a.id.localeCompare(b.id))
}

/** 官方公告列表：取最新 n 条（date 已在服务端倒序） */
export function latestOfficialNotices(board: OfficialBoardResponse | null | undefined, n = 5) {
  return (board?.notices ?? []).slice(0, n)
}
