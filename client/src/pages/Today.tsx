import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Alert, Button, Card, Col, Empty, Progress, Row, Select, Space, Tag, Tooltip, App as AntdApp } from 'antd'
import {
  BulbOutlined,
  CheckCircleOutlined,
  FireOutlined,
  RedoOutlined,
  ReadOutlined,
  SendOutlined,
  SyncOutlined,
} from '@ant-design/icons'
import PageHeader from '../components/PageHeader'
import TimedTraining from '../components/TimedTraining'
import { topicLabel } from '../topicLabel'
import TrainingPreferencesModal from '../components/TrainingPreferencesModal'
import ContestWarmup from '../components/ContestWarmup'
import ProblemStudyButton from '../components/ProblemStudyButton'
import TrainingExclusions, { ProblemExcludeButton } from '../components/TrainingExclusions'
import PlatformTag from '../components/PlatformTag'
import PageSkeleton from '../components/PageSkeleton'
import EmptyState from '../components/EmptyState'
import InlineError from '../components/InlineError'
import DueReviewList from '../components/DueReviewList'
import TodayTasks from '../components/TodayTasks'
import StatStrip from '../components/StatStrip'
import { syncTargets, type TrainingAccount } from '../trainingAccounts'
import { difficultyColor, tagColor } from '../ui'
import { sortDueItems } from '../reviewDue'
import { del, get, post } from '../api'
import { readJson, writeJson } from '../persistence.ts'
import type { StreakInfo, TodayPlan, TodayBandKey, TodayProblem } from '../types'
import type { AbilityLevelDetail, PlatformId, TodayPlanTask } from '../../../shared/src/index.ts'

/** 每档题量（与后端默认一致；「换一批」在同一档内轮换） */
const BAND_TONE: Record<TodayBandKey, string> = {
  consolidation: 'var(--blue)',
  core: 'var(--brand)',
  challenge: 'var(--amber)',
}

/** 换一批的进度按**本地日**存：刷新页面不该退回第一批，换日自动归零。
 *  不能用 toISOString()（UTC 日）——UTC+8 用户本地 0–8 点会拿到「昨天」，换日不归零，
 *  与服务端 recommended_on 的本地日口径错位（ Reminder.tsx 同款结论） */
const ROTATE_KEY = 'today.rotate.v1'

const localToday = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function readStoredRotate(): number {
  const s = readJson<{ date?: unknown; rotate?: unknown }>(ROTATE_KEY)
  if (!s) return 0
  return s.date === localToday() && Number.isInteger(s.rotate) && (s.rotate as number) > 0
    ? Math.min(500, s.rotate as number) // 与服务端 rotate 上限一致，防止 localStorage 无界增长
    : 0
}

function writeStoredRotate(rotate: number): void {
  // 隐私模式下写不了 localStorage，换一批照样能用
  writeJson(ROTATE_KEY, { date: localToday(), rotate })
}

/** 能力值构成 tooltip：解题口径 → 赛事 rating 混合 → 目标值，逐项拆开让用户核对 */
function levelDetailTip(detail?: AbilityLevelDetail): string | undefined {
  if (!detail || detail.base == null) return undefined
  const signed = (n: number) => `${n >= 0 ? '+' : ''}${n}`
  const parts = [`难度基数 ${detail.base}`, `通过率校准 ${signed(detail.performanceAdj)} → 解题口径 ${detail.solveTarget}`]
  if (detail.ratingAnchor !== null) {
    const conv =
      detail.ratingAnchorRaw !== null && detail.ratingAnchorRaw !== detail.ratingAnchor
        ? ` 原分 ${detail.ratingAnchorRaw} 换算`
        : ''
    parts.push(
      `rating 锚点 ${detail.ratingAnchor}（${detail.ratingAnchorPlatform ?? '赛事中心'}${conv}，${detail.ratingSamples} 场，权重 ${Math.round(detail.ratingWeight * 100)}%，多平台换算后取最高）`,
    )
  }
  if (detail.ratingTrendAdj !== 0) {
    parts.push(`其余平台分差趋势 ${signed(detail.ratingTrendAdj)}`)
  }
  parts.push(`目标 ${detail.target}`, `新证据 ${detail.newEvidence} 条（提交 + 参赛场次）`)
  return parts.join(' · ')
}

export default function Today() {
  const { message, modal } = AntdApp.useApp()
  const navigate = useNavigate()
  const [plan, setPlan] = useState<TodayPlan | null>(null)
  const [mockOpen, setMockOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [rotate, setRotate] = useState<number>(readStoredRotate)
  const [streak, setStreak] = useState<StreakInfo | null>(null)
  /** 正在同步的平台集合（按 platform 维度去重，同一平台同时只同步一次） */
  const [syncingPlatforms, setSyncingPlatforms] = useState<Set<string>>(new Set())
  /** 保留全部绑定账号，避免同平台后一个账号覆盖前一个。 */
  const [accounts, setAccounts] = useState<TrainingAccount[]>([])
  const [accountSelection, setAccountSelection] = useState('*')
  const [syncResults, setSyncResults] = useState<string[]>([])
  const [busyTaskIds, setBusyTaskIds] = useState<Set<number>>(new Set())
  const syncBusy = useRef(false)
  const checkingTasks = useRef(new Set<number>())

  // 只认最新一次请求：连点「换一批」会有多个 rotate 请求在途，旧响应晚到会把新一批盖掉
  const reqSeq = useRef(0)

  const load = useCallback(
    (rot: number, silent = false) => {
      const seq = (reqSeq.current += 1)
      if (!silent) {
        setLoading(true)
        setLoadError(null)
      }
      get<TodayPlan>(`/api/today?rotate=${rot}`)
        .then((res) => {
          if (seq === reqSeq.current) {
            setPlan(res)
            setLoadError(null)
          }
        })
        .catch((e: Error) => {
          if (seq === reqSeq.current) {
            setLoadError(e.message)
            setPlan(null)
          }
        })
        .finally(() => {
          // 只看「是否最新一次请求」，不看 silent：静默重拉晚于一次普通刷新返回时，
          // 数据已经落地，loading 也必须收掉，否则顶部刷新圈会一直转
          if (seq === reqSeq.current) setLoading(false)
        })
    },
    [],
  )

  useEffect(() => {
    load(rotate)
  }, [rotate, load])

  useEffect(() => {
    get<StreakInfo>('/api/checkins/streak')
      .then(setStreak)
      .catch(() => undefined)
    // 加载已绑定的平台账号（同步按钮需要 handle）
    get<{ accounts: TrainingAccount[] }>('/api/settings')
      .then((d) => {
        setAccounts(d.accounts)
      })
      .catch(() => message.warning('账号列表加载失败，请刷新今日训练后重试'))
  }, [message])

  const refreshProgress = () => {
    load(rotate, true)
    get<StreakInfo>('/api/checkins/streak').then(setStreak).catch(() => undefined)
  }

  const toggleTask = async (task: TodayPlanTask) => {
    if (checkingTasks.current.has(task.id)) return
    checkingTasks.current.add(task.id)
    setBusyTaskIds(new Set(checkingTasks.current))
    try {
      if (task.checked) await del(`/api/checkins/${task.id}`)
      else await post('/api/checkins', { taskId: task.id })
      refreshProgress()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      checkingTasks.current.delete(task.id)
      setBusyTaskIds(new Set(checkingTasks.current))
    }
  }

  const confirmAcTasks = async () => {
    try {
      const preview = await post<{ taskIds: number[]; tasks: TodayPlanTask[] }>('/api/checkins/auto-today', {})
      if (preview.taskIds.length === 0) return
      modal.confirm({
        title: `发现 ${preview.taskIds.length} 项今日已 AC 的练习任务`,
        content: <div><p>确认完成后将为以下任务打卡：</p>{preview.tasks.map((t) => <p key={t.id}>{t.plan_title} · {t.title}</p>)}</div>,
        okText: '确认并打卡', cancelText: '稍后处理',
        onOk: async () => {
          try {
            const result = await post<{ checked: number }>('/api/checkins/auto-today', { taskIds: preview.taskIds })
            message.success(`已为 ${result.checked} 项任务打卡`)
            refreshProgress()
          } catch (e) {
            message.error((e as Error).message)
            throw e
          }
        },
      })
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  /** 是否已在复习队列（以服务端 reviewItemId 为准，增删后立即静默重拉） */
  const isQueued = (p: TodayProblem) => p.reviewItemId != null

  const toggleReview = async (p: TodayProblem) => {
    try {
      if (p.reviewItemId != null) {
        await del(`/api/reviews/${p.reviewItemId}`)
        message.success(`「${p.problemKey}」已移出复习队列`)
      } else {
        const res = await post<{ alreadyInQueue: boolean; nextDueOn: string }>('/api/reviews', {
          platform: p.platform,
          problemKey: p.problemKey,
        })
        message.success(
          `「${p.problemKey}」${res.alreadyInQueue ? '已在复习队列' : '已加入复习队列'}，下次到期 ${res.nextDueOn}`,
        )
      }
      // 静默重拉：让 reviewItemId 回到真实值，再点一次才是「移出」而不是「重复加入」
      load(rotate, true)
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  /** 同步单个平台的提交记录（做完题后立即拉取最新 AC 状态） */
  const syncPlatform = async (platform?: PlatformId) => {
    if (syncBusy.current) return
    const targets = syncTargets(accounts, accountSelection, platform)
    if (targets.length === 0) {
      message.warning('没有可同步的账号，请选择全部账号或到「设置 → 平台账号」绑定并启用账号')
      return
    }
    syncBusy.current = true
    setSyncingPlatforms(new Set(targets.map((a) => a.platform)))
    const results: string[] = []
    setSyncResults([])
    try {
      for (const account of targets) {
        try {
          const r = await post<{ imported: number; errors: string[] }>(`/api/sync/${account.platform}`, { handle: account.handle })
          results.push(`${account.platform} / ${account.handle}：${r.errors.length ? r.errors.join('；') : `新增 ${r.imported} 条提交`}`)
        } catch (e) {
          results.push(`${account.platform} / ${account.handle}：${(e as Error).message}`)
        }
        setSyncResults([...results])
      }
      // 改判也可能没有新增行；无论 imported 数量都刷新任务与推荐。
      refreshProgress()
      await confirmAcTasks()
    } finally {
      syncBusy.current = false
      setSyncingPlatforms(new Set())
    }
  }

  const refreshBand = () => {
    setRotate((r) => {
      const next = r + 1
      writeStoredRotate(next)
      return next
    })
  }

  return (
    <div>
      <PageHeader
        title="今日训练"
        description="按你的能力水平自动分三档推荐 —— 不用纠结今天做什么"
        extra={
          <Space wrap>
          <Button onClick={() => setMockOpen(true)}>模拟训练</Button>
          <Button onClick={() => setSettingsOpen(true)}>训练设置</Button>
          <Select value={accountSelection} onChange={setAccountSelection} disabled={syncingPlatforms.size > 0}
            style={{ minWidth: 190, maxWidth: '100%' }} aria-label="训练同步账号"
            options={[{ value: '*', label: '全部已启用账号' }, ...syncTargets(accounts).map((a) => ({ value: `${a.platform}:${a.handle}`, label: `${a.platform} / ${a.handle}` }))]} />
          <Button icon={<SyncOutlined />} onClick={() => void syncPlatform()} loading={syncingPlatforms.size > 0}>同步所选账号</Button>
          <Button icon={<RedoOutlined />} onClick={refreshBand} loading={loading}>
            全部换一批
          </Button>
          </Space>
        }
      />
      <TimedTraining mode="mock" open={mockOpen} onClose={() => setMockOpen(false)} />
      {settingsOpen && <TrainingPreferencesModal onClose={() => setSettingsOpen(false)} onSaved={() => load(rotate)} />}
      {plan?.recommendationRange && <p className="muted-note">
        推荐区间 {plan.recommendationRange.min}–{plan.recommendationRange.max}
        {plan.recommendationRange.title ? ' · ' + plan.recommendationRange.title
          : plan.recommendationRange.source === 'settings' ? ' · 训练设置' : ' · 按近期能力估算'}
      </p>}
      <ContestWarmup onScheduled={() => load(rotate)} />
      {syncResults.length > 0 && <Alert style={{ marginBottom: 16 }} type="info" message={syncingPlatforms.size > 0 ? '同步进度' : '本次同步结果'}
        description={<div>{syncResults.map((text, i) => <div key={i}>{text}</div>)}</div>} closable onClose={() => setSyncResults([])} />}

      {loading && !plan ? (
        <PageSkeleton stats blocks={3} />
      ) : loadError ? (
        <InlineError
          message={loadError}
          hint="今日推荐加载失败；重试即可。"
          onRetry={() => load(rotate)}
          retrying={loading}
        />
      ) : !plan ? (
        <Card>
          <EmptyState
            title="暂无今日推荐"
            description="推荐依赖已同步的刷题记录。先到「设置」绑定平台账号并同步数据，或到「题目管理」手动导入题目。"
            action={{ label: '去题目管理', type: 'primary', onClick: () => navigate('/problems') }}
          />
        </Card>
      ) : plan.bands.length === 0 ? (
        <Card>
          <EmptyState
            title="暂无今日推荐"
            description="当前题库样本不足，无法生成三档推荐。同步更多平台提交或导入题目后再试。"
            action={{ label: '换一批试试', type: 'primary', onClick: refreshBand }}
          />
        </Card>
      ) : (
        <>
          {/* 能力概览条：与 Dashboard / 日历 / 模板库共用 StatStrip（数值语义色同一套
              data-value-tone：core=靛蓝核心 / warn=琥珀待办 / positive=绿正向 / neutral=主文字） */}
          <div style={{ marginBottom: 16 }}>
            <StatStrip
              items={[
                {
                  label: '估算能力值',
                  value: plan.level,
                  icon: <BulbOutlined />,
                  tone: 'cyan',
                  valueTone: 'core',
                  // 估算值必须能追问口径：悬浮在卡片上就能看到构成，不必翻到页面底部
                  tip: levelDetailTip(plan.levelDetail),
                },
                {
                  label: '到期复习',
                  value: plan.dueReviews,
                  icon: <ReadOutlined />,
                  tone: 'amber',
                  valueTone: plan.dueReviews > 0 ? 'warn' : 'neutral',
                },
                {
                  label: '连续打卡',
                  value: (
                    <>
                      {streak?.current ?? 0}
                      <span className="stat-suffix">天</span>
                    </>
                  ),
                  icon: <FireOutlined />,
                  tone: 'blue',
                  valueTone: 'neutral',
                },
                {
                  label: '今日计划',
                  value: plan.planProgress ? (
                    <>
                      {plan.planProgress.checked}/{plan.planProgress.total}
                      <span className="stat-suffix">项</span>
                    </>
                  ) : (
                    '—'
                  ),
                  icon: <CheckCircleOutlined />,
                  tone: 'green',
                  valueTone: 'positive',
                },
              ]}
            />
          </div>

          <TodayTasks tasks={plan.planTasks ?? []} busyIds={busyTaskIds} onToggle={(task) => void toggleTask(task)} onConfirmAc={() => void confirmAcTasks()} />

          {plan.dueReviewItems.length > 0 && (
            <Card
              size="small"
              style={{ marginBottom: 16 }}
              title={
                <Space>
                  <ReadOutlined style={{ color: 'var(--brand)' }} />
                  <span>
                    到期复习 ·{' '}
                    <b style={{ color: 'var(--amber)', fontVariantNumeric: 'tabular-nums' }}>{plan.dueReviews}</b> 道
                  </span>
                </Space>
              }
              extra={<Link to="/reviews">去复习库 →</Link>}
            >
              {/* 三档题单刻意排除了复习队列中的题，所以复习题必须在这里单独给出，
                  否则用户只知道「有 N 道该复习」却看不到是哪几道 */}
              <DueReviewList
                items={sortDueItems(plan.dueReviewItems)}
                onChanged={refreshProgress}
              />
            </Card>
          )}

          {/* 三档推荐标题栏 */}
          <div style={{ marginBottom: 12, display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--text-1)' }}>今日推荐</span>
            <span style={{ fontSize: 12, color: 'var(--text-3)' }}>按能力水平分三档，做完后同步数据推荐会进化</span>
            <span style={{ marginLeft: 'auto' }}><TrainingExclusions /></span>
          </div>

          <Row gutter={[16, 16]}>
            {plan.bands.map((band) => (
              <Col xs={24} lg={8} key={band.key}>
                <Card
                  title={
                    <span className="band-title">
                      <span className="band-dot" style={{ background: BAND_TONE[band.key] }} />
                      {band.label}
                      <span className="band-range mono" style={{ color: BAND_TONE[band.key] }}>
                        {band.range[0]}–{band.range[1]}
                      </span>
                    </span>
                  }
                  size="small"
                  style={{ height: '100%' }}
                  styles={{ body: { display: 'flex', flexDirection: 'column', gap: 8 } }}
                >
                  <div className="band-header">
                    <p className="band-desc" style={{ margin: 0 }}>{band.description}</p>
                    {band.problems.length > 0 && (
                      <span className="band-count">{band.problems.length} 道</span>
                    )}
                  </div>
                  {band.problems.length === 0 ? (
                    <Empty
                      description={`该难度段暂无候选题（题库 ${band.pool} 道）——可到「题目管理 → 拉取题库」扩充`}
                      image={Empty.PRESENTED_IMAGE_SIMPLE}
                    />
                  ) : (
                    band.problems.map((p) => (
                      <Card key={p.id} size="small" className="today-problem">
                        <div className="today-problem-head">
                          {p.difficulty != null && (
                            <span className="rating-pill mono" style={{ color: difficultyColor(p.difficulty) }}>
                              {p.difficulty}
                            </span>
                          )}
                          <PlatformTag id={p.platform as never} />
                        </div>
                        {p.url ? (
                          <a className="today-problem-title" href={p.url} target="_blank" rel="noreferrer">
                            {p.title} ↗
                          </a>
                        ) : (
                          <span className="today-problem-title">{p.title}</span>
                        )}
                        {!!p.recommendationReasons?.length && <Tooltip title={p.recommendationReasons.join('；')}>
                          <div style={{ fontSize: 11, color: 'var(--text-3)', marginTop: 4 }}>推荐依据 · {p.recommendationReasons[0]}</div>
                        </Tooltip>}
                        <div className="today-problem-foot">
                          <Space size={4} wrap>
                            {/* key 必须带来源前缀：这两组 Tag 是同一个 <Space> 的兄弟子节点，
                                React 按同一个 key 命名空间对齐它们。两边都用裸标签名时，
                                同一标签既是「弱项」又是普通标签就会撞 key（控制台报
                                duplicate key，且重复/丢项的渲染行为不受支持）。 */}
                            {p.fit && <Tag title={p.fit.basis === 'personal'
                              ? `经时间留出验证，按 ${p.fit.samples} 道个人限时尝试校准`
                              : p.fit.basis === 'population' ? `经留出比赛验证，训练样本 ${p.fit.samples} 题，验证 ${p.fit.validationContests} 场`
                                : '只按能力与题目难度分档，未显示通过概率'}>
                              {p.fit.label}{p.fit.likelihood === null ? '' : ` · ${p.fit.likelihood}%`}
                            </Tag>}
                            {p.weakTags.map((t) => (
                              <Tooltip title="根据专题 P75 与目标难度差距推荐补强" key={`weak:${t}`}>
                                <Tag className="weak-tag" color={tagColor(t)}>
                                  弱 · {topicLabel(t)}
                                </Tag>
                              </Tooltip>
                            ))}
                            {p.blindTags?.map((t) => (
                              <Tooltip title="该专题尚未练习、尝试不足 10 题，或有难度记录的 AC 样本不足" key={`blind:${t}`}>
                                <Tag color="purple">补盲 · {topicLabel(t)}</Tag>
                              </Tooltip>
                            ))}
                            {p.tags.slice(0, 2).map((t) => (
                              <Tag key={`tag:${t}`}>{topicLabel(t)}</Tag>
                            ))}
                          </Space>
                          <div className="today-problem-actions">
                              <ProblemStudyButton platform={p.platform} problemKey={p.problemKey} />
                            <ProblemExcludeButton platform={p.platform} problemKey={p.problemKey} title={p.title} onChanged={() => load(rotate, true)} />
                            <Tooltip title={isQueued(p) ? '已在复习队列，点击移出' : '加入复习队列（间隔复习）'}>
                              <Button
                                size="small"
                                type="text"
                                className={isQueued(p) ? 'review-added-btn' : undefined}
                                icon={isQueued(p) ? <CheckCircleOutlined /> : <ReadOutlined />}
                                onClick={() => void toggleReview(p)}
                              >
                                {isQueued(p) ? '已加入' : '复习'}
                              </Button>
                            </Tooltip>
                            <Tooltip title={`同步 ${p.platform} 的提交记录（做完题后点此拉取最新 AC 状态）`}>
                              <Button
                                size="small"
                                type="text"
                                icon={<SyncOutlined spin={syncingPlatforms.has(p.platform)} />}
                                disabled={syncingPlatforms.size > 0}
                                onClick={() => syncPlatform(p.platform as PlatformId)}
                              >
                                同步
                              </Button>
                            </Tooltip>
                          </div>
                        </div>
                      </Card>
                    ))
                  )}
                  {band.relaxed && (
                    <p className="band-desc" style={{ color: 'var(--amber)', marginTop: 'auto', paddingTop: 4 }}>
                      {band.relaxed}
                    </p>
                  )}
                </Card>
              </Col>
            ))}
          </Row>

          <Card size="small" style={{ marginTop: 16 }}>
            <div className="today-footer">
              <span
                className="today-footer-text"
                title={levelDetailTip(plan.levelDetail)}
              >
                <SendOutlined />{' '}
                {`能力值由解题难度与独立完成度加权估算，并按赛事中心同步到的 rating 记录纠偏；近 ${plan.cooldownDays} 天推荐过的题不再重复出现，做完题后同步数据，推荐会随之进化。`}
              </span>
              {plan.planProgress && (
                <Progress
                  className="gradient-progress today-footer-progress"
                  percent={Math.round((plan.planProgress.checked / plan.planProgress.total) * 100)}
                  size="small"
                />
              )}
            </div>
          </Card>
        </>
      )}
    </div>
  )
}
