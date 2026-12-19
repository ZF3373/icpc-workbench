import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, App as AntdApp, Button, Card, Col, Input, Pagination, Row, Segmented, Select, Space, Tag, Tooltip } from 'antd'
import { BarChartOutlined, ClockCircleOutlined, HistoryOutlined, RedoOutlined, RobotOutlined, SearchOutlined, StarFilled, StarOutlined } from '@ant-design/icons'
import { useNavigate, useSearchParams } from 'react-router-dom'
import PageHeader from '../components/PageHeader'
import OfficialContestBoard from '../components/OfficialContestBoard'
import PlatformTag from '../components/PlatformTag'
import PageSkeleton from '../components/PageSkeleton'
import EmptyState from '../components/EmptyState'
import InlineError from '../components/InlineError'
import ContestAnalysisModal from '../components/ContestAnalysisModal'
import ProblemNoteButton from '../components/ProblemNoteButton'
import FeatureModal from '../components/FeatureModal'
import { featuresForSurface, useFeatures, type FeatureDescriptor } from '../features'
import { api } from '../api'
import { useDebounced } from '../useDebounced'
import { fmtDateTime } from '../formatTime.ts'
import { platformName } from '../ui'
import { platformOptionLabel, useVisiblePlatforms } from '../platformCatalog'
import {
  contestViewParams, endedAgo, filterParticipated, followedToContestInfo, fmtTimeHm,
  groupContestsByDay, readContestView, upsolveProgress, visibleFollows,
  type ContestTab, type ContestView, type EvidenceFilter, type FollowedContestView, type ProgressFilter,
} from './contestsView'
import { coalesceRequest, createContestsCache, isContestsCacheFresh, type InFlightRequest } from './contestsCache'
import type { ContestInfo, ParticipatedContest } from '../types'
import type { ContestRatingStatus, OfficialBoardResponse, PlatformId } from '../../../shared/src/index.ts'

// antd 预设色由 theme.algorithm 配对亮暗前景与底色，不替换成 CSS 变量。
// 分类色收敛（UI 优化方案）：去掉 purple/magenta/lime，13 种预设 → 9 种；ICPC 用 gold 呼应金银铜牌语义。
const CATEGORY_COLOR: Record<string, string> = {
  'Div. 1': 'volcano', 'Div. 2': 'geekblue', 'Div. 3': 'cyan', 'Div. 4': 'green',
  Educational: 'blue', Global: 'gold', ICPC: 'gold', ABC: 'blue', ARC: 'orange',
  AGC: 'red', AHC: 'cyan', 月赛: 'gold', 入门赛: 'green', 重现赛: 'default',
  训练: 'processing', 周赛: 'gold', 小白月赛: 'cyan', 挑战赛: 'volcano', 练习赛: 'blue', 校赛: 'geekblue',
}
const EVIDENCE_TAG: Record<string, { color: string; label: string; detail: string }> = {
  contest: { color: 'green', label: '现场参赛', detail: 'Codeforces 明确标记为比赛期间的正式或非正式参赛提交。' },
  virtual: { color: 'blue', label: '虚拟赛', detail: 'Codeforces 明确标记为虚拟赛提交。' },
  gym: { color: 'geekblue', label: 'gym 训练', detail: '根据短时间集中作答推测的 gym 训练，不能确认是否实际组队参赛。' },
  'key-pattern': { color: 'cyan', label: '比赛提交', detail: '来自计蒜客参赛同步记录；QOJ 的比赛题号本身不作为参赛证据。' },
  'calendar-window': { color: 'default', label: '赛时提交', detail: '根据该场比赛的官方赛程与赛时提交匹配。' },
  heuristic: { color: 'default', label: '疑似参赛', detail: '缺少官方赛程，根据集中提交推测，可能是练习或补题。' },
  'joined-list': { color: 'gold', label: '平台记录', detail: '平台参赛历史中有这场记录；逐条提交可能尚未同步。' },
}
const RATING_STATUS_TAG: Record<ContestRatingStatus, { color: string; label: string }> = {
  rated: { color: 'green', label: 'Rated 正式参赛' },
  unrated: { color: 'default', label: '非正式参赛' },
  pending: { color: 'gold', label: 'Rating 待确认' },
}
const PAGE_SIZE = 18
interface ContestsResponse {
  contests: ContestInfo[]
  total?: number
  categories?: string[]
  failures: Partial<Record<PlatformId, string>>
  /** 当前用户已关注的赛事 id 集合（卡片上标 ★） */
  followed?: string[]
}
interface FollowsResponse { follows: FollowedContestView[] }
interface ParticipatedResponse {
  contests: ParticipatedContest[]
  sourceFailures?: Partial<Record<PlatformId, string>>
  refreshing?: PlatformId[]
}
interface ContestFitResponse {
  fit: Array<{ id: string; label: string; basis: string }>
  canFetch: boolean
}
interface FitView {
  fit: Record<string, { label: string; basis: string }>
  canFetch: boolean
}

const participatedCache = createContestsCache<'participated', ParticipatedResponse>(1)
const calendarCache = createContestsCache<string, ContestsResponse>(24)
const followsCache = createContestsCache<'follows', FollowedContestView[]>(1)
const officialCache = createContestsCache<'official', OfficialBoardResponse>(1)
const fitCache = createContestsCache<string, FitView>(16)
const participatedInFlight = new Map<string, InFlightRequest<ParticipatedResponse>>()
const followsInFlight = new Map<string, InFlightRequest<FollowsResponse>>()
const calendarInFlight = new Map<string, InFlightRequest<ContestsResponse>>()
const officialInFlight = new Map<string, InFlightRequest<OfficialBoardResponse>>()
const fitInFlight = new Map<string, InFlightRequest<ContestFitResponse>>()

function calendarTabOf(key: string): ContestTab | null {
  const queryStart = key.indexOf('?')
  if (queryStart < 0) return null
  const type = new URLSearchParams(key.slice(queryStart + 1)).get('type')
  return type === 'upcoming' || type === 'running' || type === 'finished' ? type : null
}

function withFollowedState(data: ContestsResponse, key: string, followed: boolean): ContestsResponse {
  const ids = new Set(data.followed ?? [])
  if (followed) ids.add(key)
  else ids.delete(key)
  return { ...data, followed: [...ids] }
}

function patchCalendarFollowed(
  prev: { key: string; data: ContestsResponse } | null,
  key: string,
  followed: boolean,
): { key: string; data: ContestsResponse } | null {
  if (!prev) return prev
  return { ...prev, data: withFollowedState(prev.data, key, followed) }
}

function fmtStart(iso: string | null): string {
  return fmtDateTime(iso ?? '', '时间待定')
}
function fmtDuration(minutes: number): string {
  return minutes >= 60 ? `${Math.floor(minutes / 60)} 小时${minutes % 60 ? ` ${minutes % 60} 分` : ''}` : `${minutes} 分钟`
}
function countdown(iso: string): string {
  const diff = Date.parse(iso) - Date.now()
  if (diff <= 0) return '已开始'
  const days = Math.floor(diff / 86_400_000)
  const hours = Math.floor((diff % 86_400_000) / 3_600_000)
  const minutes = Math.floor((diff % 3_600_000) / 60_000)
  if (days > 0) return `${days} 天 ${hours} 小时后`
  if (hours > 0) return `${hours} 小时 ${minutes} 分后`
  return minutes > 0 ? `${minutes} 分钟后` : '即将开始'
}
function remaining(iso: string, minutes: number): string {
  const diff = Date.parse(iso) + minutes * 60_000 - Date.now()
  if (diff <= 0) return '已结束'
  const hours = Math.floor(diff / 3_600_000)
  const mins = Math.floor((diff % 3_600_000) / 60_000)
  return hours > 0 ? `剩 ${hours} 小时 ${mins} 分结束` : mins > 0 ? `剩 ${mins} 分钟结束` : '即将结束'
}
function fmtFailures(failures: Partial<Record<PlatformId, string>>): string {
  return Object.entries(failures).filter(([, value]) => value).map(([id, value]) => `${platformName(id as PlatformId)}：${value}`).join('；')
}

export default function Contests() {
  // React 19 下 antd 静态 message 静默失效，必须用 App 上下文实例
  const { message } = AntdApp.useApp()
  const nav = useNavigate()
  const [params, setParams] = useSearchParams()
  // 平台筛选只列已启用的平台（停用的平台不再出现在赛事日历里；「我参加的」仍含 QOJ）
  const entryPlatforms = useVisiblePlatforms('entry')
  const entryPlatformIds = useMemo(() => new Set(entryPlatforms.map((p) => p.id as PlatformId)), [entryPlatforms])
  const view = readContestView(params)
  const { tab, platform, query, category, progress, evidence, ratingStatus, sort } = view
  const setView = (patch: Partial<ContestView>) => {
    const next = readContestView(contestViewParams({ ...view, ...patch, page: patch.page ?? 1 }))
    setParams(contestViewParams(next), { replace: patch.query !== undefined })
  }
  const clearFilters = () => setView({ platform: undefined, query: '', category: '', progress: 'all', evidence: 'all', ratingStatus: 'all', sort: 'date' })
  const hasFilters = !!(platform || query.trim() || category || progress !== 'all' || evidence !== 'all' || ratingStatus !== 'all')
  const debouncedQuery = useDebounced(query, 250)

  const calendarParams = new URLSearchParams({ type: tab, limit: String(PAGE_SIZE), offset: String((view.page - 1) * PAGE_SIZE) })
  if (platform) calendarParams.set('platform', platform)
  if (debouncedQuery.trim()) calendarParams.set('q', debouncedQuery.trim())
  if (category) calendarParams.set('category', category)
  // 参赛页的筛选和分页全部在已同步的快照上完成，不触发额外的平台拉取。
  const requestKey = tab === 'participated' || tab === 'followed' ? tab : `/api/contests?${calendarParams}`
  const [calendarState, setCalendarState] = useState<{ key: string; data: ContestsResponse } | null>(null)
  const cachedCalendar = tab === 'participated' || tab === 'followed' ? undefined : calendarCache.get(requestKey)
  const exactCalendar = tab === 'participated' || tab === 'followed'
    ? null
    : calendarState?.key === requestKey ? calendarState.data : cachedCalendar?.data ?? null
  // 同一页签内改筛选/翻页时保留上一份结果，避免整页退回骨架；切到其它页签不借用旧页签内容。
  const sameTabCalendar = tab !== 'participated' && tab !== 'followed' && calendarState && calendarTabOf(calendarState.key) === tab
    ? calendarState.data
    : null
  const data = exactCalendar ?? sameTabCalendar
  const [participated, setParticipated] = useState<ParticipatedResponse | null>(() => participatedCache.get('participated')?.data ?? null)
  /** 关注列表（服务端快照；关注 / 取消后立即以服务端返回的完整列表替换，保证排序与服务端一致） */
  const [follows, setFollows] = useState<FollowedContestView[] | null>(() => followsCache.get('follows')?.data ?? null)
  /** 关注按钮在途：同一张卡片防止连点重复请求；其它卡片不阻塞 */
  const [followBusy, setFollowBusy] = useState<string | null>(null)
  /** 在途 key 的同步镜像：toggleFollow 的守卫与收尾都读它，不受闭包旧值影响 */
  const followBusyRef = useRef<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<{ key: string; message: string } | null>(null)
  // 「官方赛事」独立于平台日历：单独接口、单独状态，失败不拖累原赛事列表
  const [officialBoard, setOfficialBoard] = useState<OfficialBoardResponse | null>(() => officialCache.get('official')?.data ?? null)
  const [officialLoading, setOfficialLoading] = useState(() => officialCache.get('official') === undefined)
  const [officialError, setOfficialError] = useState<string | null>(null)
  const loadError = error?.key === requestKey ? error.message : null
  const reqSeq = useRef(0)
  const officialSeq = useRef(0)

  const load = useCallback(async (key: string, force = false, revalidate = false) => {
    const seq = ++reqSeq.current
    const bypassCache = force || revalidate
    setError(null)
    try {
      if (key === 'participated') {
        const cached = participatedCache.get('participated')
        if (!bypassCache && cached && isContestsCacheFresh(cached)) {
          setParticipated(cached.data)
          setLoading(false)
          return
        }
        if (seq === reqSeq.current) setLoading(force || !cached)
        const result = await coalesceRequest(participatedInFlight, 'participated', force, signal =>
          api<ParticipatedResponse>(force ? '/api/contests/participated/refresh' : '/api/contests/participated', {
            method: force ? 'POST' : 'GET', signal,
          }))
        participatedCache.set('participated', result)
        if (seq !== reqSeq.current) return
        setParticipated(result)
      } else if (key === 'followed') {
        const cached = followsCache.get('follows')
        if (!bypassCache && cached && isContestsCacheFresh(cached)) {
          setFollows(cached.data)
          setLoading(false)
          return
        }
        if (seq === reqSeq.current) setLoading(force || !cached)
        const result = await coalesceRequest(followsInFlight, 'follows', force, signal =>
          api<FollowsResponse>('/api/contests/follows', { signal }))
        followsCache.set('follows', result.follows)
        if (seq !== reqSeq.current) return
        setFollows(result.follows)
      } else {
        const cached = calendarCache.get(key)
        if (!bypassCache && cached && isContestsCacheFresh(cached)) {
          setCalendarState({ key, data: cached.data })
          setLoading(false)
          return
        }
        if (seq === reqSeq.current) setLoading(force || !cached)
        const result = await coalesceRequest(calendarInFlight, key, force, signal =>
          api<ContestsResponse>(force ? `${key}&refresh=1` : key, { signal }))
        calendarCache.set(key, result)
        if (seq !== reqSeq.current) return
        setCalendarState({ key, data: result })
      }
    } catch (cause) {
      const aborted = (cause as { name?: string } | null)?.name === 'AbortError'
      if (seq === reqSeq.current && !aborted) setError({ key, message: (cause as Error).message })
    } finally {
      if (seq === reqSeq.current) setLoading(false)
    }
  }, [])
  useEffect(() => { void load(requestKey) }, [requestKey, load])
  // 切页/卸载不中止在途请求：让它继续写入缓存，返回时直接命中。
  useEffect(() => () => { ++reqSeq.current; ++officialSeq.current }, [])

  const loadOfficial = useCallback(async (force = false) => {
    const seq = ++officialSeq.current
    const cached = officialCache.get('official')
    if (!force && cached && isContestsCacheFresh(cached)) {
      setOfficialBoard(cached.data)
      setOfficialError(null)
      setOfficialLoading(false)
      return
    }
    setOfficialLoading(force || !cached)
    try {
      const result = await coalesceRequest(officialInFlight, 'official', force, signal =>
        api<OfficialBoardResponse>(force ? '/api/contests/official?refresh=1' : '/api/contests/official', { signal }))
      officialCache.set('official', result)
      if (seq !== officialSeq.current) return
      setOfficialBoard(result)
      setOfficialError(null)
    } catch (cause) {
      if (seq === officialSeq.current && (cause as { name?: string } | null)?.name !== 'AbortError') {
        setOfficialError((cause as Error).message)
      }
    } finally {
      if (seq === officialSeq.current) setOfficialLoading(false)
    }
  }, [])
  useEffect(() => { void loadOfficial() }, [loadOfficial])

  /**
   * 关注 / 取消关注。乐观更新（点一下立刻变 ★），失败回滚并提示；
   * 成功后用服务端返回的完整列表覆盖（它才是提醒器读的那份）。
   * 日历页的卡片同步维护 calendarState.followed，刷新前各页签的 ★ 保持一致。
   *
   * 在途判定必须走 ref：原先 finally 里比对的是闭包捕获的 followBusy（发起请求前恒为 null），
   * `setFollowBusy(null)` 永远不执行，按钮就会一直转圈（2026-12-02 用户反馈）。
   */
  const toggleFollow = useCallback(async (contest: ContestInfo) => {
    const key = contest.id
    if (followBusyRef.current === key) return
    followBusyRef.current = key
    const knownFollows = follows ?? followsCache.get('follows')?.data ?? null
    const previousFollowsEntry = followsCache.get('follows')
    const wasFollowed = knownFollows?.some(f => f.contestKey === key) ?? (calendarState?.data.followed ?? []).includes(key)
    const nextFollowed = !wasFollowed
    const snapshot = follows
    const asFollowed: FollowedContestView = {
      contestKey: key, platform: contest.platform, name: contest.name,
      startTimeMs: contest.startTimeIso ? Date.parse(contest.startTimeIso) : null,
      durationMinutes: contest.durationMinutes, url: contest.url, createdAt: new Date().toISOString(),
    }
    const optimisticFollows = wasFollowed
      ? (knownFollows ?? []).filter(f => f.contestKey !== key)
      : [...(knownFollows ?? []), asFollowed]
    setFollows(optimisticFollows)
    followsCache.set('follows', optimisticFollows, previousFollowsEntry?.at ?? 0)
    calendarCache.updateAll(entry => withFollowedState(entry, key, nextFollowed))
    setCalendarState(prev => patchCalendarFollowed(prev, key, nextFollowed))
    setFollowBusy(key)
    try {
      const result = wasFollowed
        ? await api<FollowsResponse>(`/api/contests/follows/${encodeURIComponent(key)}`, { method: 'DELETE' })
        : await api<FollowsResponse>(`/api/contests/follows/${encodeURIComponent(key)}`, { method: 'PUT', body: JSON.stringify(contest) })
      const confirmedFollowed = result.follows.some(f => f.contestKey === key)
      setFollows(result.follows)
      followsCache.set('follows', result.follows)
      calendarCache.updateAll(entry => withFollowedState(entry, key, confirmedFollowed))
      setCalendarState(prev => patchCalendarFollowed(prev, key, confirmedFollowed))
    } catch (cause) {
      setFollows(snapshot)
      if (previousFollowsEntry) followsCache.set('follows', previousFollowsEntry.data, previousFollowsEntry.at)
      else followsCache.delete('follows')
      calendarCache.updateAll(entry => withFollowedState(entry, key, wasFollowed))
      setCalendarState(prev => patchCalendarFollowed(prev, key, wasFollowed))
      message.error(`关注操作失败：${(cause as Error).message}`)
    } finally {
      // 收尾同样比对 ref（本次发起时写入的 key），而不是闭包里的旧 state
      if (followBusyRef.current === key) {
        followBusyRef.current = null
        setFollowBusy(null)
      }
    }
  }, [follows, calendarState, message])

  const refreshing = participated?.refreshing ?? []
  useEffect(() => {
    if (tab !== 'participated' || refreshing.length === 0 || loading) return
    const controller = new AbortController()
    let inFlight = false
    const seq = reqSeq.current
    const timer = window.setInterval(async () => {
      if (inFlight || document.hidden) return
      inFlight = true
      try {
        const result = await api<ParticipatedResponse>('/api/contests/participated', { signal: controller.signal })
        if (seq !== reqSeq.current || controller.signal.aborted) return
        participatedCache.set('participated', result)
        setParticipated(result)
      } catch { /* 轮询失败保留已加载记录，下次重试。 */ }
      finally { inFlight = false }
    }, 20_000)
    return () => { window.clearInterval(timer); controller.abort() }
  }, [tab, refreshing.length, loading])

  const [, setTick] = useState(0)
  const dataRef = useRef(data)
  dataRef.current = data
  useEffect(() => {
    if (tab === 'participated') return
    const timer = window.setInterval(() => {
      setTick(value => value + 1)
      if (tab === 'finished' || loading || document.hidden) return
      const crossed = dataRef.current?.contests.some(c => {
        if (!c.startTimeIso) return false
        const start = Date.parse(c.startTimeIso)
        return tab === 'upcoming' ? start <= Date.now() : start + c.durationMinutes * 60_000 <= Date.now()
      })
      if (crossed) void load(requestKey, false, true)
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [tab, loading, requestKey, load])

  // 从旧链接打开超出范围的页，或刷新后总数减少时，回到最后一个有效页。
  useEffect(() => {
    const exactTotal = exactCalendar?.total
    if (tab === 'participated' || query !== debouncedQuery || exactTotal == null || view.page <= Math.max(1, Math.ceil(exactTotal / PAGE_SIZE))) return
    setParams(previous => contestViewParams({ ...readContestView(previous), page: Math.max(1, Math.ceil(exactTotal / PAGE_SIZE)) }), { replace: true })
  }, [tab, query, debouncedQuery, exactCalendar?.total, view.page, setParams])

  const history = filterParticipated(participated?.contests ?? [], view)
  const items = data?.contests ?? []
  const ready = tab === 'participated' ? participated !== null : tab === 'followed' ? follows !== null : data !== null
  const failures = tab === 'participated' ? participated?.sourceFailures ?? {} : tab === 'followed' ? {} : data?.failures ?? {}
  const categories = data?.categories ?? [...new Set(items.map(c => c.category))]
  // 平台下拉：只看当前可见平台的**运行时**清单（主程序不再内置任何 OJ）。
  const platformOptions = entryPlatforms
    .filter((p) => entryPlatformIds.has(p.id as PlatformId))
    .map((p) => ({ value: p.id as PlatformId, label: platformOptionLabel({ id: p.id, name: platformName(p.id) }) }))
  const reload = () => { void load(requestKey, true); void loadOfficial(true) }
  /** 关注页签的卡片：客户端按关键词 / 平台筛选（关注列表通常很短，不必走服务端分页） */
  const followedSet = new Set(follows?.map(f => f.contestKey) ?? data?.followed ?? [])
  const followedItems = visibleFollows(follows ?? [])
    .filter(f => !platform || f.platform === platform)
    .filter(f => {
      const terms = query.normalize('NFKC').toLocaleLowerCase().trim().split(/\s+/).filter(Boolean)
      const text = [f.name, f.contestKey, platformName(f.platform)].join(' ').normalize('NFKC').toLocaleLowerCase()
      return terms.every(t => text.includes(t))
    })
    .map(followedToContestInfo)

  /**
   * 各页签的条目总数。关注页签必须按筛选后的 followedItems 算：
   * 它不走服务端分页，`data` 在该页签恒为 null，原先落到 `data?.total ?? 0` 就是 0，
   * 渲染分支随即命中「total === 0」的空状态——follows 里有数据也显示「暂无已排期的比赛」，
   * 看起来就像关注后列表不更新（2026-12-02 用户反馈）。
   */
  const total = tab === 'participated' ? history.length : tab === 'followed' ? followedItems.length : data?.total ?? data?.contests.length ?? 0
  const page = Math.min(view.page, Math.max(1, Math.ceil(total / PAGE_SIZE)))
  const historyPage = history.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)

  // 单场赛时分析弹窗：每张参赛卡一个「赛事分析」按钮，一次只开一场
  const [analysisContest, setAnalysisContest] = useState<ParticipatedContest | null>(null)
  const featureList = useFeatures()
  const toolbarFeatures = useMemo(() => featuresForSurface(featureList, 'contests.toolbar'), [featureList])
  const cardFeatures = useMemo(() => featuresForSurface(featureList, 'contests.finishedCard'), [featureList])
  const cardFeaturesFor = (platform: string) => cardFeatures.filter(feature =>
    !feature.platforms?.length || feature.platforms.includes(platform))
  const [activeFeature, setActiveFeature] = useState<{ feature: FeatureDescriptor; contestId?: string } | null>(null)
  const [fit, setFit] = useState<Record<string, { label: string; basis: string }>>({})
  const [fitRevision, setFitRevision] = useState(0)
  const [fitLoading, setFitLoading] = useState(false)
  const [canFetchFit, setCanFetchFit] = useState(false)
  const requestedFit = useRef(0)
  const fitItems = tab === 'followed' ? followedItems : items
  const fitIds = tab === 'participated' ? '' : fitItems.map(item => item.id).join(',')
  useEffect(() => {
    if (!fitIds) { setFit({}); return }
    let active = true
    const refresh = fitRevision !== 0 && requestedFit.current !== fitRevision
    requestedFit.current = fitRevision
    const cached = fitCache.get(fitIds)
    if (!refresh && cached && isContestsCacheFresh(cached)) {
      setFit(cached.data.fit)
      setCanFetchFit(cached.data.canFetch)
      setFitLoading(false)
      return
    }
    if (cached) {
      setFit(cached.data.fit)
      setCanFetchFit(cached.data.canFetch)
    }
    setFitLoading(refresh)
    void coalesceRequest(fitInFlight, fitIds, refresh, signal =>
      api<ContestFitResponse>(
        '/api/training/contest-fit?ids=' + encodeURIComponent(fitIds) + (refresh ? '&refresh=1' : ''), { signal }))
      .then(value => {
        const nextFit = Object.fromEntries(value.fit.map(item => [item.id, item]))
        fitCache.set(fitIds, { fit: nextFit, canFetch: value.canFetch })
        if (!active) return
        setFit(nextFit)
        setCanFetchFit(value.canFetch)
      })
      .catch((cause) => {
        if ((cause as { name?: string } | null)?.name === 'AbortError') return
        if (active && !cached) setFit({})
      })
      .finally(() => { if (active) setFitLoading(false) })
    return () => { active = false }
  }, [fitIds, fitRevision])
  const openFeature = (feature: FeatureDescriptor, contestId?: string) => setActiveFeature({ feature, contestId })

  return (
    <div className="contests-page" aria-busy={loading}>
      <PageHeader title="赛事中心" description="挑选下一场比赛，回顾参赛表现，跟进补题。" extra={
        <Space wrap>
          {toolbarFeatures.map(feature => (
            <Button key={feature.id} icon={<ClockCircleOutlined />} onClick={() => openFeature(feature)}>{feature.label}</Button>
          ))}
          {tab !== 'participated' && canFetchFit && <Button onClick={() => setFitRevision(value => value + 1)} loading={fitLoading}>补充适合度依据</Button>}
          <Tooltip title={tab === 'participated' ? '重新同步各平台参赛记录，已有列表在更新期间保留。' : tab === 'followed' ? '重新读取关注列表。' : '重新获取各平台赛事日程。'}>
            <Button icon={<RedoOutlined />} loading={loading} onClick={reload}>刷新</Button>
          </Tooltip>
        </Space>
      } />
      <div className="contest-tabs">
        <Segmented block value={tab} onChange={value => setView({ tab: value as ContestTab, category: '' })} options={[
          { label: '即将开始', value: 'upcoming' }, { label: '进行中', value: 'running' },
          { label: '最近结束', value: 'finished' }, { label: '我关注的', value: 'followed' }, { label: '我参加的', value: 'participated' },
        ]} />
      </div>
      {tab === 'upcoming' && (
        <OfficialContestBoard board={officialBoard} loading={officialLoading} error={officialError}
          onRetry={() => void loadOfficial(true)} />
      )}
      <div className="contest-toolbar" role="search" aria-label="筛选赛事">
        <Input className="contest-search" aria-label="搜索赛事" placeholder="搜索比赛名称或场次号" maxLength={200}
          prefix={<SearchOutlined />} allowClear value={query} onChange={event => setView({ query: event.target.value })} />
        <Select aria-label="筛选平台" allowClear placeholder="全部平台" value={platform} options={platformOptions}
          onChange={value => setView({ platform: value, category: '' })} />
        {tab === 'participated' ? <>
          <Select aria-label="补题进度" value={progress} onChange={value => setView({ progress: value as ProgressFilter })} options={[
            { value: 'all', label: '全部补题进度' }, { value: 'pending', label: '还有题待补' },
            { value: 'complete', label: '已全部 AC' }, { value: 'unknown', label: '进度待确认' },
          ]} />
          <Select aria-label="参赛依据" value={evidence} onChange={value => setView({ evidence: value as EvidenceFilter })} options={[
            { value: 'all', label: '全部参赛依据' }, { value: 'recorded', label: '平台记录与赛时提交' }, { value: 'inferred', label: '训练与推测记录' },
          ]} />
          <Select aria-label="Rating 变化" value={ratingStatus} onChange={value => setView({ ratingStatus: value as ContestView['ratingStatus'] })} options={[
            { value: 'all', label: '全部 Rating 类型' }, { value: 'rated', label: 'Rated 正式参赛' },
            { value: 'unrated', label: '非正式参赛' }, { value: 'pending', label: 'Rating 待确认' },
          ]} />
          <Select aria-label="历史排序" value={sort} onChange={value => setView({ sort: value })} options={[
            { value: 'date', label: '最近参赛优先' }, { value: 'activity', label: '最近补题 / 活动优先' },
          ]} />
        </> : tab !== 'followed' && <Select aria-label="比赛分类" allowClear placeholder="全部分类" value={category || undefined}
          options={[...new Set([...categories, ...(category ? [category] : [])])].map(value => ({ value, label: value }))}
          onChange={value => setView({ category: value ?? '' })} />}
        {hasFilters && <Button type="text" onClick={clearFilters}>清除筛选</Button>}
      </div>
      <div className="contest-results-bar" aria-live="polite">
        <span>{ready ? <>共 <strong>{tab === 'followed' ? follows?.length ?? 0 : total}</strong> 场{hasFilters ? '符合筛选' : tab === 'participated' ? '参赛与训练记录' : tab === 'followed' ? '关注的比赛（赛前提醒只对这里面的场次触发）' : '比赛'}</> : '正在加载赛事…'}</span>
        <span title={Intl.DateTimeFormat().resolvedOptions().timeZone}>{tab === 'participated' ? '补题进度以已同步记录为准' : tab === 'followed' ? '按开赛时间排序 · 本地时间' : tab === 'upcoming' ? '按开赛时间排序 · 本地时间' : tab === 'running' ? '即将结束的比赛优先 · 本地时间' : '最近结束的比赛优先 · 本地时间'}</span>
      </div>

      {tab === 'participated' && refreshing.length > 0 && <Alert className="contest-alert" type="info" showIcon
        message={`正在更新赛事记录与题目总数：${refreshing.map(platformName).join('、')}，完成后自动显示。`} />}
      {Object.keys(failures).length > 0 && <Alert className="contest-alert" type="warning" showIcon
        message={`部分平台暂不可用：${fmtFailures(failures)}。当前仅显示已取得的数据。`} />}
      {loadError && ready && <Alert className="contest-alert" type="warning" showIcon message={`更新失败，保留已加载记录：${loadError}`}
        action={<Button size="small" onClick={reload}>重试</Button>} />}

      {!ready && !loadError ? <PageSkeleton stats={false} blocks={3} blockHeight={230} />
        : !ready && loadError ? <Card><InlineError message={loadError} hint="赛事加载失败，请重试。" onRetry={reload} retrying={loading} /></Card>
        : tab === 'followed' && (follows?.length ?? 0) === 0 ? <Card><EmptyState
          title="还没有关注的比赛"
          description="在「即将开始」里点卡片右上角的 ☆ 关注一场比赛；开赛前提醒只会对已关注的场次触发，不再对所有邻近比赛弹窗。"
          actions={[
            { label: '去挑一场比赛', type: 'primary', onClick: () => setView({ tab: 'upcoming' }) },
            { label: '重新加载', onClick: reload },
          ]} /></Card>
        : total === 0 ? <Card><EmptyState
          title={hasFilters ? '没有符合筛选的比赛' : tab === 'participated' ? '暂无参赛记录' : tab === 'running' ? '当前没有进行中的比赛' : tab === 'finished' ? '暂无近期比赛记录' : '暂无已排期的比赛'}
          description={platform === 'qoj'
            ? 'QOJ 的比赛题号只能确定题目归属，缺少可靠参赛证据的场次不会列入。补题记录仍可在「题目管理」中查看。'
            : hasFilters ? tab === 'participated' ? '试试其他关键词或清除筛选；缺少官方总题数或逐条提交的场次归入「进度待确认」。' : '试试其他关键词、平台或分类，也可以清除筛选。'
              : tab === 'participated' ? '绑定平台账号并同步提交后，可查看参赛历史。平台记录与训练推测会分别标明。'
                : '当前数据源未返回这个阶段的比赛，可以切换页签或稍后刷新。'}
          actions={[
            hasFilters ? { label: '清除筛选', type: 'primary', onClick: clearFilters }
              : tab === 'participated' ? { label: '绑定与同步账号', type: 'primary', onClick: () => nav('/settings') }
                : { label: tab === 'upcoming' ? '查看进行中的比赛' : '查看即将开始的比赛', type: 'primary', onClick: () => setView({ tab: tab === 'upcoming' ? 'running' : 'upcoming' }) },
            { label: '重新加载', onClick: reload },
          ]} /></Card>
          : tab === 'participated' ? <Row gutter={[16, 16]}>{historyPage.map(c => <Col xs={24} lg={12} xl={8} key={c.key}>
            <ParticipationCard contest={c} onReview={() => nav(`/ai?contest=${encodeURIComponent(c.key)}`)}
              onAnalyze={() => setAnalysisContest(c)}
              /* 查看该场提交（issue #70）：落到数据概览的写题历史并预置比赛筛选，
                 赛时/赛后切换在那里做 —— 复盘时要对比的正是同一道题的两条提交 */
              onSubmissions={() => nav(`/?contestKey=${encodeURIComponent(c.key)}`)} />
          </Col>)}</Row>
            : tab === 'followed' ? groupContestsByDay(followedItems).map(group => <section className="contest-day-section" key={group.key}>
              <div className="contest-day-head"><span className="contest-day-title">{group.label}</span><span className="contest-day-count">{group.items.length} 场</span></div>
              <Row gutter={[16, 16]}>{group.items.map(c => <Col xs={24} lg={12} xl={8} key={c.id}>
                <CalendarCard contest={c} mode={c.startTimeIso && Date.parse(c.startTimeIso) + c.durationMinutes * 60_000 <= Date.now() ? 'finished' : c.startTimeIso && Date.parse(c.startTimeIso) <= Date.now() ? 'running' : 'upcoming'}
                  fit={fit[c.id]} features={cardFeaturesFor(c.platform)} onOpenFeature={feature => openFeature(feature, c.id)} followed busy={followBusy === c.id} onToggleFollow={() => void toggleFollow(c)} />
              </Col>)}</Row>
            </section>)
            : tab === 'running' ? <Row gutter={[16, 16]}>{items.map(c => <Col xs={24} lg={12} xl={8} key={c.id}>
              <CalendarCard contest={c} mode={tab} fit={fit[c.id]} features={cardFeaturesFor(c.platform)} onOpenFeature={feature => openFeature(feature, c.id)}
                followed={followedSet.has(c.id)} busy={followBusy === c.id} onToggleFollow={() => void toggleFollow(c)} />
            </Col>)}</Row>
              : groupContestsByDay(items).map(group => <section className="contest-day-section" key={group.key}>
                <div className="contest-day-head"><span className="contest-day-title">{group.label}</span><span className="contest-day-count">{group.items.length} 场</span></div>
                <Row gutter={[16, 16]}>{group.items.map(c => <Col xs={24} lg={12} xl={8} key={c.id}><CalendarCard contest={c} mode={tab} fit={fit[c.id]}
                  features={cardFeaturesFor(c.platform)} onOpenFeature={feature => openFeature(feature, c.id)} followed={followedSet.has(c.id)} busy={followBusy === c.id}
                  onToggleFollow={() => void toggleFollow(c)} /></Col>)}</Row>
              </section>)}
      {ready && total > PAGE_SIZE && tab !== 'followed' && <div className="contest-pagination"><Pagination current={page} total={total} pageSize={PAGE_SIZE}
        showSizeChanger={false} showLessItems onChange={value => setView({ page: value })} showTotal={count => `共 ${count} 场`} /></div>}
      {analysisContest && <ContestAnalysisModal contest={analysisContest} onClose={() => setAnalysisContest(null)} />}
      <FeatureModal feature={activeFeature?.feature ?? null} contestId={activeFeature?.contestId} open={activeFeature !== null}
        onClose={() => setActiveFeature(null)} />
    </div>
  )
}

function ParticipationCard({ contest: c, onReview, onAnalyze, onSubmissions }: {
  contest: ParticipatedContest; onReview: () => void; onAnalyze: () => void; onSubmissions: () => void
}) {
  const progress = upsolveProgress(c)
  const evidence = EVIDENCE_TAG[c.evidence] ?? { color: 'default', label: '依据待确认', detail: '暂无法识别这条参赛记录的依据。' }
  const ratingStatus = c.ratingStatus ?? (c.source?.ratingChange == null ? 'pending' : 'rated')
  const ratingTag = RATING_STATUS_TAG[ratingStatus]
  return <Card size="small" className="contest-card">
    <div className="today-problem-head"><PlatformTag id={c.platform} /><Tooltip title={evidence.detail}><Tag color={evidence.color}>{evidence.label}</Tag></Tooltip><Tag color={ratingTag.color}>{ratingTag.label}</Tag></div>
    {c.url ? <a className="today-problem-title" href={c.url} target="_blank" rel="noreferrer">{c.name ?? `${platformName(c.platform)} · ${c.contestId}`} ↗</a>
      : <span className="today-problem-title">{c.name ?? `${platformName(c.platform)} · ${c.contestId}`}</span>}
    <div className="contest-meta"><Tooltip title={c.timeIsApproximate ? '时间来自提交活动近似，完整官方赛程未知。' : '官方比赛时间'}><span><ClockCircleOutlined /> {c.timeIsApproximate ? '约 ' : ''}{fmtStart(c.startTimeIso)}</span></Tooltip><span>{c.submissionCount > 0 ? `${c.submissionCount} 次提交` : '逐条提交未同步'}</span></div>
    <div className="contest-statgrid">
      {(c.submissionCount > 0 || c.source?.acceptedCount != null) && <div className="contest-stat"><span className="contest-stat-label">{(c.accounts?.length ?? 0) > 1 ? '合并 AC' : '当前 AC'}</span>
        <span className={`contest-stat-value${progress.status === 'complete' ? ' contest-stat-done' : ''}`}>{c.acCountIsLowerBound ? '≥' : ''}{c.acProblemCount}
          {progress.total !== null && <span className="contest-stat-denom">/{progress.total}</span>}</span>
      </div>}
      {c.submissionCount === 0 && c.source?.acceptedCount == null && progress.total !== null && <div className="contest-stat"><span className="contest-stat-label">总题数</span><span className="contest-stat-value">{progress.total}</span></div>}
      {c.inContestAcProblemCount !== null && <div className="contest-stat"><span className="contest-stat-label">赛中 AC</span><span className="contest-stat-value contest-stat-value-dim">{c.inContestAcProblemCount}</span></div>}
      {c.source?.rank != null && <div className="contest-stat"><span className="contest-stat-label">排名</span><span className="contest-stat-value contest-stat-value-dim">{c.source.rank}</span></div>}
      {c.source?.rating != null && <div className="contest-stat"><span className="contest-stat-label">Rating</span><span className="contest-stat-value contest-stat-value-dim">{c.source.rating}
        {!!c.source.ratingChange && <span className={`contest-stat-delta ${c.source.ratingChange > 0 ? 'contest-stat-delta-up' : 'contest-stat-delta-down'}`}>{c.source.ratingChange > 0 ? '+' : ''}{c.source.ratingChange}</span>}</span></div>}
    </div>
    <div className={`contest-progress-note${progress.status === 'complete' ? ' is-complete' : progress.status === 'pending' ? ' is-pending' : ''}`}>
      {progress.status === 'complete' ? '已全部 AC' : progress.status === 'pending' ? `还有 ${progress.remaining} 题待补` : c.acCountIsLowerBound ? '提交明细不全，AC 为已知下限，补题进度待确认' : c.submissionCount === 0 ? '缺少逐条提交，补题进度待确认' : '总题数未同步，补题进度待确认'}
    </div>
    {c.accounts && c.accounts.length > 1 && <div className="contest-footnote">合并账号：{c.accounts.join('、')}；{c.source?.account ? `排名、Rating 与赛中 AC 来自 ${c.source.account}` : '赛中 AC 按账号合并'}。</div>}
    <div className="contest-card-actions">
      {/* 比赛笔记（issue #71）：选题/换题等决策记在整场比赛下，赛后再翻回来 */}
      <ProblemNoteButton
        target={{ contestKey: c.key }}
        subject={c.name || c.key}
        variant="text"
      />
      <Button size="small" type="link" icon={<BarChartOutlined />} className="contest-review-action" onClick={onAnalyze}>赛事分析</Button>
      <Button size="small" type="link" icon={<HistoryOutlined />} className="contest-review-action" onClick={onSubmissions}>查看提交</Button>
      <Button size="small" type="link" icon={<RobotOutlined />} className="contest-review-action" onClick={onReview}>去 AI 复盘</Button>
    </div>
  </Card>
}

function CalendarCard({ contest: c, mode, followed = false, busy = false, onToggleFollow, fit, features, onOpenFeature }: {
  contest: ContestInfo; mode: Exclude<ContestTab, 'participated' | 'followed'>
  /** 已关注（实心 ★）；未传 = 该页签不显示关注按钮 */
  followed?: boolean; busy?: boolean; onToggleFollow?: () => void
  fit?: { label: string; basis: string }
  /** 由功能插件提供的卡片操作（如「虚拟参赛」）；没有安装对应插件时为空 */
  features?: FeatureDescriptor[]
  onOpenFeature?: (feature: FeatureDescriptor) => void
}) {
  return <Card size="small" className="contest-card">
    <div className="today-problem-head">
      <PlatformTag id={c.platform} /><Tag color={CATEGORY_COLOR[c.category] ?? 'default'}>{c.category}</Tag>
      {onToggleFollow && <Tooltip title={followed ? '取消关注（同时取消赛前热身优先）' : '关注并准备参加：开赛前提醒，且在 24 小时赛前热身中优先'}>
        <Button type="text" size="small" className="contest-follow-btn" aria-label={followed ? '取消关注' : '关注比赛'}
          aria-pressed={followed} loading={busy} disabled={busy}
          icon={followed ? <StarFilled style={{ color: '#faad14' }} /> : <StarOutlined />} onClick={onToggleFollow} />
      </Tooltip>}
    </div>
    <a className="today-problem-title" href={c.url} target="_blank" rel="noreferrer">{c.name} ↗</a>
    <div className="contest-meta"><span><ClockCircleOutlined /> {fmtDuration(c.durationMinutes)}</span><span>{mode === 'running' ? fmtStart(c.startTimeIso) : fmtTimeHm(c.startTimeIso)}</span></div>
    {c.startTimeIso && <div className={`contest-countdown${mode === 'finished' ? ' contest-countdown-dim' : ''}`}>
      {mode === 'upcoming' ? countdown(c.startTimeIso) : mode === 'running' ? remaining(c.startTimeIso, c.durationMinutes) : endedAgo(c.startTimeIso, c.durationMinutes)}
    </div>}
    {(fit || c.ratedRange) && <div className="contest-card-actions">
      {fit && <Tooltip title={fit.basis}><Tag color={fit.label === '适合训练' ? 'success' : 'default'}>{fit.label}</Tag></Tooltip>}
      {c.ratedRange && <Tag title="平台公布的计分区间">计分范围 {c.ratedRange}</Tag>}
    </div>}
    {mode === 'finished' && (features?.length ?? 0) > 0 && <div className="contest-card-actions">
      {features!.map(feature => <Button key={feature.id} type="link" size="small" icon={<ClockCircleOutlined />}
        onClick={() => onOpenFeature?.(feature)}>{feature.label}</Button>)}
    </div>}
  </Card>
}
