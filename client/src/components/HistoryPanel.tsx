/**
 * 写题历史查询面板（issue #19）：按平台/结果/时间/关键词查历史刷题记录。
 * 数据源为后端 submissions ⋈ problems（平台同步 / 导入写入）。
 * 查询本身只读；操作列提供就近的轻操作（标记 AC / 卡在哪 / 复习队列），不必切回题目管理。
 * 嵌在「数据概览」内，不单独占一个侧边栏板块。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Badge, Button, DatePicker, Input, Modal, Popconfirm, Select, Space, Table, Tag, Tooltip, Typography, App as AntdApp } from 'antd'
import type { ColumnsType } from 'antd/es/table'
import { ClearOutlined, CheckOutlined, ReadOutlined } from '@ant-design/icons'
import dayjs, { type Dayjs } from 'dayjs'
import type { PlatformId } from '../../../shared/src/index.ts'
import { platformOptionLabel, useVisiblePlatforms } from '../platformCatalog'
import { del, get, post } from '../api'
import PlatformTag from './PlatformTag'
import IntentPopover from './IntentPopover'
import { codeOptionsFromTags, intentBadgeSummary } from '../intentOptions'
import { difficultyColor } from '../ui'
import HiddenCell from './HiddenCell'
import ProblemNoteButton from './ProblemNoteButton'
import { shouldHideDifficulty, useProblemVisibility } from '../problemVisibility'
import type { AccountScope } from '../accountScope'
import type { StatisticsBounds } from '../statisticsRange'
import { historyProblemTarget, historyRowKey } from '../historyView'
import { fetchProblemNotePresence } from '../noteSummaries'
import { problemIdentityOf } from '../problemIdentity'

type View = 'problem' | 'submission'
type ResultFilter = 'all' | 'ac' | 'failed'

interface ProblemItem {
  problemId: number
  platform: PlatformId
  /** 题目所属平台（与 platform 同值；新服务端显式下发） */
  problemPlatform?: PlatformId
  identity?: string
  problemKey: string
  title: string
  difficulty: number | null
  url: string | null
  /** 题目标签（展示名）：「卡在哪」弹窗据此映射知识点候选 */
  tags?: string[]
  attempts: number
  acCount: number
  lastSubmittedAt: string
  /** 已在复习队列时为复习条目 id（用于移出），旧服务端可能缺省 */
  reviewItemId?: number | null
  /** 卡点聚合（服务端附加，旧服务端缺省 = 不显示角标） */
  intentCount?: number
  worstIntent?: string | null
}

interface SubmissionItem {
  id: number
  /** 单次提交 id 的显式别名 */
  submissionId?: number
  problemId?: number
  /** 题目所属平台：笔记 / 复习 / 卡点等题目级操作只认它 */
  platform: PlatformId
  problemPlatform?: PlatformId
  /** 提交来源平台：VJudge 转发时与原题平台不同 */
  sourcePlatform?: PlatformId
  identity?: string
  problemKey: string
  title: string
  verdict: string
  language: string | null
  submittedAt: string
  url: string | null
  tags?: string[]
  /** 该题全部提交里的 AC 次数：操作列据此决定是否显示「标记 AC」 */
  acCount?: number
  reviewItemId?: number | null
  intentCount?: number
  worstIntent?: string | null
  /** 该次提交在 OJ 的详情页（issue #69）；服务端算不出来时为 null */
  submissionUrl?: string | null
  /** 平台侧提交号 */
  externalId?: string | null
  /** 提交语境（CF 下发：contest / virtual / practice），赛时/赛后筛选的展示依据 */
  context?: string | null
  /** 提交归属账号（同一场比赛有正式参赛与 VP 时用来区分） */
  account?: string
}

/** 两种视图的行形状不同，按视图各自取字段 */
type HistoryItem = Partial<ProblemItem & SubmissionItem>

interface PlatformAgg {
  platform: PlatformId
  platformName: string
  submissions: number
  problems: number
}

interface HistoryPage {
  view: View
  items: HistoryItem[]
  total: number
  page: number
  pageSize: number
  hasMore: boolean
  platforms: PlatformAgg[]
  /** 比赛筛选的说明（issue #70）：无法归属某场比赛时解释原因 */
  scopeNote?: string
}

const PAGE_SIZE = 20

const VIEW_TABS: Array<{ key: View; label: string }> = [
  { key: 'problem', label: '按题目' },
  { key: 'submission', label: '逐条提交' },
]

const RESULT_TABS: Array<{ key: ResultFilter; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'ac', label: 'AC' },
  { key: 'failed', label: '未通过' },
]

/** verdict 着色：AC 绿、跳过灰、其余红 */
function verdictColor(v: string): string {
  if (v === 'AC') return 'green'
  if (v === 'SKIPPED') return 'default'
  return 'red'
}

const fmtTime = (iso: string) => dayjs(iso).format('YYYY-MM-DD HH:mm')

/**
 * 参赛阶段（issue #70）：把提交按「赛时 / 赛后补题」筛出来。
 * 赛时口径含虚拟赛 —— 虚拟赛的提交时间落在今天，用时间窗判定会全部判错，
 * 所以后端优先用平台自报的 context，这一点在界面上要写清（避免用户以为筛选漏了）。
 */
const PHASE_TABS: Array<{ key: ContestPhase; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'during', label: '赛时' },
  { key: 'after', label: '赛后' },
]

type ContestPhase = 'during' | 'after' | 'all'

/** 从 URL 读筛选条件：赛事中心「查看提交」跳过来时带 contestKey（issue #70） */
function readContestKeyFromUrl(): string | undefined {
  if (typeof window === 'undefined') return undefined
  return new URLSearchParams(window.location.search).get('contestKey') ?? undefined
}

/** GET /api/submissions/:id/source 的响应（issue #69） */
interface SubmissionSource {
  submissionId: number
  submissionUrl: string
  source: string
  language: string | null
  fetchedAt: string
  cached: boolean
}

const ProblemLink = ({ url, children }: { url?: string | null; children: ReactNode }) =>
  url ? <a href={url} target="_blank" rel="noreferrer">{children}</a> : <>{children}</>

export default function HistoryPanel({ scope, dateRange, refreshKey = 0 }: {
  scope?: AccountScope
  dateRange?: StatisticsBounds
  refreshKey?: number
}) {
  const { message } = AntdApp.useApp()
  // issue #68：未 AC 题目的难度可按偏好隐藏（与题目管理页同一份偏好）
  const visibility = useProblemVisibility()
  // 从赛事中心「查看提交」跳进来时直接落到逐条提交视图：比赛的赛时/赛后只有逐条才有意义
  const [view, setView] = useState<View>(() => (readContestKeyFromUrl() ? 'submission' : 'problem'))
  const [platform, setPlatform] = useState<PlatformId>()
  /** 提交来源平台（账号作用域里的 platform 也是提交来源，须与题目平台分开） */
  const [sourcePlatform, setSourcePlatform] = useState<PlatformId>()
  // 平台筛选只列已启用的平台（已停用但库里还有数据的平台保留，旧数据仍可查看）
  const filterPlatforms = useVisiblePlatforms('data')
  const [result, setResult] = useState<ResultFilter>('all')
  /**
   * 按比赛 + 阶段筛选（issue #70）。contestKey 初值从 URL 读：赛事中心「查看提交」
   * 跳过来时带着它，用户落地就能看到该场赛时/赛后的提交。
   */
  const [contestKey, setContestKey] = useState<string | undefined>(readContestKeyFromUrl)
  const [phase, setPhase] = useState<ContestPhase>('all')
  const [range, setRange] = useState<[Dayjs | null, Dayjs | null] | null>(null)
  const [q, setQ] = useState<string>()
  const [qInput, setQInput] = useState('')
  const [rows, setRows] = useState<HistoryItem[]>([])
  /** 当前页笔记有无状态（批量摘要）；null = 接口不可用，按钮逐行回退 */
  const [notePresence, setNotePresence] = useState<Record<string, boolean> | null>(null)
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [platforms, setPlatforms] = useState<PlatformAgg[]>([])
  /** 比赛筛选的服务端说明（issue #70）：为空表示筛选正常工作 */
  const [scopeNote, setScopeNote] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  /** 源码查看弹窗（issue #69）：null = 关闭 */
  const [sourceView, setSourceView] = useState<{ title: string; data: SubmissionSource } | null>(null)
  const [sourceLoading, setSourceLoading] = useState(false)

  const params = useMemo(() => {
    const p = new URLSearchParams()
    p.set('view', view)
    if (platform) p.set('platform', platform)
    if (scope?.platform) p.set('sourcePlatform', scope.platform)
    else if (sourcePlatform) p.set('sourcePlatform', sourcePlatform)
    if (scope?.account) p.set('account', scope.account)
    if (result !== 'all') p.set('result', result)
    // 时间窗按「用户本地日界」下发为 ISO 时刻：表格里显示的是本地时间，
    // 若直发 YYYY-MM-DD 会被后端当 UTC 日界，本地 00:00–07:59 的提交会掉出所选当天
    if (dateRange) {
      if (dateRange.from) p.set('from', dateRange.from)
      if (dateRange.to) p.set('to', new Date(Date.parse(dateRange.to) + 1).toISOString())
    } else {
      if (range?.[0]) p.set('from', range[0].startOf('day').toISOString())
      if (range?.[1]) p.set('to', range[1].add(1, 'day').startOf('day').toISOString())
    }
    if (q) p.set('q', q)
    // 比赛筛选只对逐条提交有意义：按题聚合视图里一场比赛的边界被「这道题的全部提交」抹掉了
    if (contestKey) {
      p.set('contestKey', contestKey)
      if (phase !== 'all') p.set('phase', phase)
    }
    return p
  }, [view, platform, sourcePlatform, result, range, q, scope, dateRange, contestKey, phase])

  // 只允许「最新一次请求」落地：连点筛选/翻页时会有多个请求在途，
  // 晚到的旧响应若照常写回，会把旧视图的行 + 它的 total/page 一起盖上去，
  // 且之后没有新请求来自愈纠正（界面就长期停在错的数据上）。
  const reqSeq = useRef(0)

  const load = useCallback(
    (nextPage: number) => {
      const seq = (reqSeq.current += 1)
      setLoading(true)
      // 切换视图时先清空：否则旧形状的行会套上新列，rowKey 撞车导致 DOM 残留
      setRows([])
      const p = new URLSearchParams(params)
      p.set('page', String(nextPage))
      p.set('pageSize', String(PAGE_SIZE))
      get<HistoryPage>(`/api/history/submissions?${p.toString()}`)
        .then(async (res) => {
          if (seq !== reqSeq.current) return
          const presence = await fetchProblemNotePresence(res.items.map((item) => {
            const target = historyProblemTarget(item)
            return target
              ? { ...target, identity: item.identity ?? problemIdentityOf(target.platform, target.problemKey) }
              : { platform: '', problemKey: '' }
          }))
          if (seq !== reqSeq.current) return
          setRows(res.items)
          setNotePresence(presence)
          setTotal(res.total)
          setPage(res.page)
          setPlatforms(res.platforms)
          setScopeNote(res.scopeNote ?? null)
        })
        .catch((e: Error) => {
          if (seq === reqSeq.current) message.error(e.message)
        })
        .finally(() => {
          if (seq === reqSeq.current) setLoading(false)
        })
    },
    [params, message],
  )

  // 条件变化 → 回到第 1 页重新取数
  const queryKey = params.toString()
  useEffect(() => {
    load(1)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryKey, refreshKey])

  useEffect(() => () => { reqSeq.current += 1 }, [])

  const resetFilters = () => {
    setPlatform(undefined)
    setSourcePlatform(undefined)
    setResult('all')
    setRange(null)
    setContestKey(undefined)
    setPhase('all')
    setQ(undefined)
    setQInput('')
    // 地址栏里的 contestKey 也要清：否则刷新页面又被它带回来
    if (typeof window !== 'undefined' && window.location.search.includes('contestKey=')) {
      const url = new URL(window.location.href)
      url.searchParams.delete('contestKey')
      window.history.replaceState(null, '', url.toString())
    }
  }

  const addToReview = async (r: HistoryItem) => {
    const target = historyProblemTarget(r)
    if (!target) return
    try {
      const res = await post<{ alreadyInQueue: boolean; nextDueOn: string }>('/api/reviews', target)
      message.success(
        `「${r.problemKey}」${res.alreadyInQueue ? '已在复习队列' : '已加入复习队列'}，下次到期 ${res.nextDueOn}`,
      )
      load(page)
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  const removeFromReview = async (r: HistoryItem) => {
    if (r.reviewItemId == null) return
    try {
      await del(`/api/reviews/${r.reviewItemId}`)
      message.success(`「${r.problemKey}」已移出复习队列`)
      load(page)
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  /** 复习队列按钮：已在队列显示绿色对勾（点击移出），否则书本图标（点击加入） */
  const reviewCell = (r: HistoryItem) =>
    r.reviewItemId != null ? (
      <Tooltip title="已加入复习队列，点击移出">
        <Button
          size="small"
          type="text"
          className="review-added-btn"
          icon={<CheckOutlined />}
          aria-label="移出复习队列"
          onClick={() => void removeFromReview(r)}
        />
      </Tooltip>
    ) : (
      <Tooltip title="加入复习队列（间隔复习）">
        <Button size="small" type="text" icon={<ReadOutlined />} aria-label="加入复习队列" onClick={() => void addToReview(r)} />
      </Tooltip>
    )

  /** 标记 AC（补录没有同步到的通过记录），与题目管理页同口径写 /api/import/manual */
  const markAc = async (r: HistoryItem) => {
    const target = historyProblemTarget(r)
    if (!target) return
    try {
      await post('/api/import/manual', {
        platform: target.platform,
        rows: [
          {
            problemKey: target.problemKey,
            title: r.title,
            verdict: 'AC',
            difficulty: r.difficulty ?? undefined,
            tags: r.tags,
            url: r.url ?? undefined,
          },
        ],
      })
      message.success(`已标记 ${r.problemKey} 为 AC`)
      load(page)
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  /**
   * 操作列：复习队列 + 「卡在哪」（数据概览也能就近声明卡点，不必切回题目管理）。
   * 记过卡点的题在「卡在哪」按钮右上角挂计数角标（悬停给「卡过 N 次 · 最差卡点」全文），
   * 记录/撤销后 onChanged 重拉当前页，角标随最新聚合走。
   */
  const actionsCell = (r: HistoryItem) => {
    const target = historyProblemTarget(r)
    const noteIdentity = target ? (r.identity ?? problemIdentityOf(target.platform, target.problemKey)) : null
    return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
      {/* 题目笔记（issue #71）：写题历史里就近记一笔，不必切回题目管理 */}
      {target && (
        <ProblemNoteButton
          target={target}
          subject={`[${r.problemKey}] ${r.title ?? ''}`}
          initialHasNote={notePresence === null || noteIdentity === null ? undefined : Boolean(notePresence[noteIdentity])}
          onSaved={(hasNote) => {
            if (noteIdentity === null) return
            setNotePresence((prev) => (prev === null ? prev : { ...prev, [noteIdentity]: hasNote }))
          }}
        />
      )}
      {/* 查看代码（issue #69）：逐条视图才有单次提交；首次点开会访问 OJ 详情页并缓存 */}
      {view === 'submission' && (r.submissionId ?? r.id) != null && r.submissionUrl && (
        <Tooltip title="取这次提交的源码（首次会访问 OJ 提交页，之后直接读本地缓存）">
          <Button
            size="small"
            type="text"
            loading={sourceLoading}
            aria-label="查看代码"
            onClick={() => void viewSource(r)}
          >
            代码
          </Button>
        </Tooltip>
      )}
      {view === 'problem' && (r.acCount ?? 0) === 0 && (
        // 防误触：与题目管理页同款气泡确认（写入的 AC 记录无撤销入口）
        <Popconfirm
          title="标记为 AC？"
          description="补录一条本地 AC 记录，计入 AC 率、已解题数与能力值估计"
          okText="确认标记"
          cancelText="取消"
          onConfirm={() => void markAc(r)}
        >
          <Button size="small" type="text">
            标记 AC
          </Button>
        </Popconfirm>
      )}
      {/*
        platform / problemKey 两种视图的行都必带（HistoryItem 的 Partial 只为视图形状差异），
        这里收窄成 undefined 守卫只为过类型；真缺省时整格退化为只有复习按钮
      */}
      {target && (
        <Badge
          count={r.intentCount ?? 0}
          size="small"
          title={intentBadgeSummary(r.intentCount ?? 0, r.worstIntent) ?? undefined}
        >
          <IntentPopover
            {...target}
            codeOptions={codeOptionsFromTags(r.tags ?? [])}
            onSuccess={(m) => message.success(m)}
            onError={(m) => message.error(m)}
            // 记录/撤销后重拉当前页：行内角标随最新聚合走；Popover 自行关闭，无需 onDone
            onChanged={() => load(page)}
          />
        </Badge>
      )}
      {reviewCell(r)}
    </span>
    )
  }

  const keyCell = (r: HistoryItem) => (
    <span className="mono">
      <ProblemLink url={r.url}>{r.problemKey}</ProblemLink>
    </span>
  )

  const problemCols: ColumnsType<HistoryItem> = [
    {
      title: '最近提交',
      dataIndex: 'lastSubmittedAt',
      width: 140,
      render: (v: string | undefined) => <span className="mono">{v ? fmtTime(v) : '-'}</span>,
    },
    {
      title: '题目平台',
      dataIndex: 'platform',
      width: 104,
      render: (_v, r) => (r.problemPlatform ?? r.platform ? <PlatformTag id={(r.problemPlatform ?? r.platform)!} /> : '-'),
    },
    { title: '题号', dataIndex: 'problemKey', width: 120, render: (_v, r) => keyCell(r) },
    {
      title: '标题',
      dataIndex: 'title',
      ellipsis: true,
      render: (v: string, r) => <ProblemLink url={r.url}>{v}</ProblemLink>,
    },
    {
      title: '难度',
      dataIndex: 'difficulty',
      width: 76,
      align: 'right',
      render: (v: number | null | undefined, r) =>
        shouldHideDifficulty(visibility, r.acCount) ? (
          <HiddenCell />
        ) : v == null ? (
          <span style={{ color: 'var(--text-3)' }}>-</span>
        ) : (
          <span className="rating-pill mono" style={{ color: difficultyColor(v) }}>{v}</span>
        ),
    },
    {
      title: '提交/AC',
      key: 'counts',
      width: 92,
      align: 'right',
      render: (_v, r) => (
        <span>
          {r.attempts} / <span style={{ color: (r.acCount ?? 0) > 0 ? 'var(--green)' : undefined }}>{r.acCount ?? 0}</span>
        </span>
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 170,
      render: (_v, r) => actionsCell(r),
    },
  ]

  /**
   * 「查看代码」（issue #69）：首次点开才访问 OJ 提交详情页，取到即落库缓存。
   * 各平台有最小间隔，服务端会回 429 + retryAfterMs —— 这里把提示原样透出来，
   * 用户知道「等一下再点」而不是以为坏了。
   */
  const viewSource = async (r: HistoryItem) => {
    const submissionId = r.submissionId ?? r.id
    if (submissionId == null) return
    setSourceLoading(true)
    try {
      const res = await get<SubmissionSource>(`/api/submissions/${submissionId}/source`)
      setSourceView({ title: `[${r.problemKey}] ${r.title ?? ''} · ${r.verdict ?? ''}`, data: res })
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setSourceLoading(false)
    }
  }

  const submissionCols: ColumnsType<HistoryItem> = [
    {
      title: '时间',
      dataIndex: 'submittedAt',
      width: 140,
      render: (v: string | undefined) => <span className="mono">{v ? fmtTime(v) : '-'}</span>,
    },
    {
      title: '题目平台',
      dataIndex: 'platform',
      width: 104,
      render: (_v, r) => (r.problemPlatform ?? r.platform ? <PlatformTag id={(r.problemPlatform ?? r.platform)!} /> : '-'),
    },
    {
      title: '提交来源',
      dataIndex: 'sourcePlatform',
      width: 104,
      render: (_v, r) => (r.sourcePlatform ?? r.platform ? <PlatformTag id={(r.sourcePlatform ?? r.platform)!} /> : '-'),
    },
    { title: '题号', dataIndex: 'problemKey', width: 120, render: (_v, r) => keyCell(r) },
    { title: '标题', dataIndex: 'title', ellipsis: true },
    {
      title: '提交页',
      key: 'submission',
      width: 92,
      render: (_v, r) =>
        // 提交详情页（issue #69）：这条提交在 OJ 上的位置。
        // 拿不到链接（平台路由未知 / 手动导入）时显示横杠，而不是给一个可能 404 的死链。
        r.submissionUrl ? (
          <Tooltip title="在 OJ 打开这次提交">
            <a className="mono" href={r.submissionUrl} target="_blank" rel="noreferrer">
              打开 ↗
            </a>
          </Tooltip>
        ) : (
          <span style={{ color: 'var(--text-3)' }}>-</span>
        ),
    },
    {
      title: '结果',
      dataIndex: 'verdict',
      width: 88,
      render: (v: string | undefined) => (v ? <Tag color={verdictColor(v)}>{v}</Tag> : '-'),
    },
    {
      title: '语言',
      dataIndex: 'language',
      width: 110,
      ellipsis: true,
      // 洛谷接口只给数字 langId（无公开名称字典），原样显示会被误读成语言名；
      // 带上 ".0" 尾巴的历史值同样要识别（迁移前的旧库、旧版桌面端写入）
      render: (v: string | null | undefined) =>
        v == null || v === '' ? (
          '-'
        ) : /^\d+(\.\d+)?$/.test(v) ? (
          <Tooltip title="洛谷接口只返回平台语言 ID，暂无 ID→语言名 的公开映射">
            <span style={{ color: 'var(--text-3)' }}>ID {v}</span>
          </Tooltip>
        ) : (
          v
        ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 104,
      render: (_v, r) => actionsCell(r),
    },
  ]

  return (
    <div className="history-panel">
      <div className="history-platform-bar">
        {platforms.length === 0 ? (
          <Typography.Text type="secondary">当前条件下没有写题记录</Typography.Text>
        ) : (
          platforms.map((p) => (
            <Tag
              key={p.platform}
              className={`history-platform-chip${platform === p.platform ? ' is-active' : ''}`}
              onClick={() => setPlatform(platform === p.platform ? undefined : p.platform)}
            >
              {p.platformName} · {p.problems} 题 / {p.submissions} 次
            </Tag>
          ))
        )}
      </div>

      <div className="filter-row">
        <div className="status-tabs">
          {VIEW_TABS.map((t) => (
            <button key={t.key} type="button" className={view === t.key ? 'is-active' : ''} onClick={() => setView(t.key)}>
              {t.label}
            </button>
          ))}
        </div>
        <div className="status-tabs">
          {RESULT_TABS.map((t) => (
            <button key={t.key} type="button" className={result === t.key ? 'is-active' : ''} onClick={() => setResult(t.key)}>
              {t.label}
            </button>
          ))}
        </div>
        <Select
          allowClear
          placeholder="题目平台"
          style={{ width: 136 }}
          value={platform}
          onChange={setPlatform}
          options={filterPlatforms.map((p) => ({ value: p.id, label: platformOptionLabel(p) }))}
        />
        <Select
          allowClear
          placeholder="提交来源"
          style={{ width: 136 }}
          value={scope?.platform ?? sourcePlatform}
          disabled={Boolean(scope?.platform)}
          onChange={setSourcePlatform}
          options={filterPlatforms.map((p) => ({ value: p.id, label: platformOptionLabel(p) }))}
        />
        {/* 按比赛 + 阶段筛选（issue #70）：赛事中心「查看提交」跳过来时自动带上 contestKey。
            赛时口径含虚拟赛（平台自报的 context 优先于时间窗），阶段选择因此只在选定比赛时出现 */}
        {contestKey && (
          <>
            <Tag
              closable
              color="geekblue"
              onClose={() => {
                setContestKey(undefined)
                setPhase('all')
              }}
              title="当前只看这一场比赛的提交"
            >
              比赛 {contestKey}
            </Tag>
            <div className="status-tabs">
              {PHASE_TABS.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  className={phase === t.key ? 'is-active' : ''}
                  onClick={() => setPhase(t.key)}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </>
        )}
        {!dateRange && <DatePicker.RangePicker
          value={range as [Dayjs, Dayjs] | null}
          onChange={(v) => setRange(v && v[0] && v[1] ? [v[0], v[1]] : null)}
          allowClear
          placeholder={['开始日期', '结束日期']}
        />}
        <Input.Search
          allowClear
          placeholder="搜索题号 / 标题"
          style={{ width: 180 }}
          value={qInput}
          onChange={(e) => setQInput(e.target.value)}
          onSearch={(v) => setQ(v || undefined)}
        />
        <Button icon={<ClearOutlined />} onClick={resetFilters}>
          重置
        </Button>
      </div>

      {/* 源码查看弹窗：只读展示，不去编辑器（复盘场景是「看」而不是「改」） */}
      {sourceView && (
        <Modal
          open
          title={sourceView.title}
          width={900}
          footer={
            <Space>
              <a href={sourceView.data.submissionUrl} target="_blank" rel="noreferrer">
                在 OJ 打开 ↗
              </a>
              <Button onClick={() => setSourceView(null)}>关闭</Button>
            </Space>
          }
          onCancel={() => setSourceView(null)}
        >
          <p className="muted-note" style={{ marginTop: 0 }}>
            {sourceView.data.language ? `语言：${sourceView.data.language} · ` : ''}
            {sourceView.data.cached ? '来自本地缓存' : '刚从 OJ 拉取并已缓存'}
            {sourceView.data.fetchedAt ? `（${dayjs(sourceView.data.fetchedAt).format('YYYY-MM-DD HH:mm')}）` : ''}
          </p>
          <pre className="submission-source" aria-label="提交源码">
            {sourceView.data.source}
          </pre>
        </Modal>
      )}

      {/* 比赛筛选无法归属时说明原因（issue #70）：让「这场没有提交」与「筛不出来」可区分 */}
      {scopeNote && (
        <Typography.Text type="warning" style={{ display: 'block', margin: '4px 0 8px' }} role="status">
          {scopeNote}
        </Typography.Text>
      )}

      <Table<HistoryItem>
        // 逐条视图同一道题有多条提交，必须优先用提交 id；按题视图才退回 problemId。
        rowKey={historyRowKey}
        size="small"
        loading={loading}
        columns={view === 'problem' ? problemCols : submissionCols}
        dataSource={rows}
        // 逐条视图新增「提交来源」列；操作列与平台列都留足宽度，避免横向滚动抖动
        scroll={{ x: view === 'problem' ? 900 : 980 }}
        pagination={{
          current: page,
          pageSize: PAGE_SIZE,
          total,
          showSizeChanger: false,
          showTotal: (t) => `共 ${t} ${view === 'problem' ? '题' : '条提交'}`,
          onChange: (next) => load(next),
        }}
        locale={{
          emptyText: (
            <div style={{ padding: '20px 0' }}>
              <p>没有匹配的写题记录。</p>
              <Typography.Text type="secondary">
                历史记录来自各平台同步或导入的提交数据，可在「题目管理 → 导入题目」中补充后再来查看。
              </Typography.Text>
            </div>
          ),
        }}
      />
    </div>
  )
}
