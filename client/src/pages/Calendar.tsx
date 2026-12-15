import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Calendar, Card, Col, Row, Space, Tag, App as AntdApp } from 'antd'
import { CheckOutlined, FieldTimeOutlined, FireOutlined, ReadOutlined, TrophyOutlined } from '@ant-design/icons'
import type { Dayjs } from 'dayjs'
import dayjs from 'dayjs'
import { useNavigate } from 'react-router-dom'
import PageHeader from '../components/PageHeader'
import StatStrip from '../components/StatStrip'
import CardSkeleton from '../components/CardSkeleton'
import EmptyState from '../components/EmptyState'
import InlineError from '../components/InlineError'
import DueReviewList from '../components/DueReviewList'
import NoteCardButton from '../components/NoteCardButton'
import DayAvailability from '../components/DayAvailability'
import TrainingPreferencesModal from '../components/TrainingPreferencesModal'
import { sortDueItems } from '../reviewDue'
import { get, post, del } from '../api'
import { KIND_COLOR, KIND_LABEL } from '../ui'
import type { DayPlanInfo, DayTask, ReviewCalendarDay, ReviewItem, StreakInfo } from '../types'

export default function CalendarPage() {
  const { message } = AntdApp.useApp()
  const navigate = useNavigate()
  const [month, setMonth] = useState(dayjs().format('YYYY-MM'))
  const [daysOff, setDaysOff] = useState<Record<string, string>>({})
  const [trainingSettings, setTrainingSettings] = useState(false)
  const loadAvailability = useCallback(() => {
    void get<{ daysOff: Array<{date: string; reason: string}> }>('/api/checkins/availability').then(value => {
      setDaysOff(Object.fromEntries(value.daysOff.map(item => [item.date, item.reason])))
    }).catch(error => message.error((error as Error).message))
  }, [message])
  useEffect(() => { loadAvailability() }, [loadAvailability])
  const [monthData, setMonthData] = useState<Record<string, DayPlanInfo>>({})
  /** 该月每日到期复习数（角标用；不参与打卡口径） */
  const [reviewDays, setReviewDays] = useState<Record<string, ReviewCalendarDay>>({})
  const [selected, setSelected] = useState(dayjs().format('YYYY-MM-DD'))
  const [tasks, setTasks] = useState<DayTask[]>([])
  /** 选中日的到期复习条目（与计划任务分开展示，不计入打卡） */
  const [reviewItems, setReviewItems] = useState<ReviewItem[]>([])
  const [loadingTasks, setLoadingTasks] = useState(false)
  const [streak, setStreak] = useState<StreakInfo>({ current: 0, longest: 0, totalDays: 0 })
  /** 月历 / 当天任务各自的取数失败原因：失败不能伪装成「这天没有任务」 */
  const [monthError, setMonthError] = useState<string | null>(null)
  const [dayError, setDayError] = useState<string | null>(null)

  // 只认最新一次请求：快速切换月份/日期会有多个请求在途，旧响应晚到会盖掉新视图
  //（与 Today.tsx / HistoryPanel 的 reqSeq 护栏同款）
  // 月历数据与复习角标各用独立的 seq：两者是并行请求，不能共享同一个 seq
  const monthSeq = useRef(0)
  const reviewSeq = useRef(0)
  const loadMonth = useCallback((m: string) => {
    const seq1 = (monthSeq.current += 1)
    setMonthError(null)
    get<DayPlanInfo[]>(`/api/checkins?month=${m}`)
      .then((rows) => {
        if (seq1 !== monthSeq.current) return
        const map: Record<string, DayPlanInfo> = {}
        for (const r of rows) map[r.date] = r
        setMonthData(map)
      })
      .catch((e: Error) => {
        // 月历取不回来时格子里全成了「无任务」，只弹 toast 会让用户以为这个月真的没安排
        if (seq1 === monthSeq.current) setMonthError(e.message)
        message.error(e.message)
      })
    // 复习到期角标：独立接口，失败只影响角标，不该让整个月历报错
    //（复习数据缺失时角标不显示，计划任务的打卡视图仍然完整可信）
    const seq2 = (reviewSeq.current += 1)
    get<ReviewCalendarDay[]>(`/api/reviews/calendar?month=${m}`)
      .then((rows) => {
        if (seq2 !== reviewSeq.current) return
        const map: Record<string, ReviewCalendarDay> = {}
        for (const r of rows) map[r.date] = r
        setReviewDays(map)
      })
      .catch(() => {
        if (seq2 === reviewSeq.current) setReviewDays({})
      })
  }, [message])

  const daySeq = useRef(0)
  const loadDay = useCallback((d: string) => {
    const seq = (daySeq.current += 1)
    setLoadingTasks(true)
    setDayError(null)
    get<DayTask[]>(`/api/checkins/date/${d}`)
      .then((rows) => {
        if (seq !== daySeq.current) return
        setTasks(rows)
      })
      .catch((e: Error) => {
        // 同时清空 tasks：否则「上一天的任务」会留在卡片里，被当成这一天的安排
        if (seq === daySeq.current) {
          setDayError(e.message)
          setTasks([])
        }
        message.error(e.message)
      })
      .finally(() => {
        if (seq === daySeq.current) setLoadingTasks(false)
      })
    // 该日到期复习：与计划任务并行取，单独失败只清空复习区
    get<ReviewItem[]>(`/api/reviews?date=${d}`)
      .then((rows) => {
        if (seq === daySeq.current) setReviewItems(rows)
      })
      .catch(() => {
        if (seq === daySeq.current) setReviewItems([])
      })
  }, [message])

  const loadStreak = useCallback(() => {
    get<StreakInfo>('/api/checkins/streak')
      .then(setStreak)
      .catch(() => undefined) // 统计失败不打扰打卡主流程
  }, [])

  useEffect(() => {
    loadMonth(month)
    loadStreak()
  }, [month, loadMonth, loadStreak])

  useEffect(() => {
    loadDay(selected)
  }, [selected, loadDay])

  const toggle = async (t: DayTask) => {
    try {
      if (t.checked) {
        await del(`/api/checkins/${t.id}`)
        message.success('已取消打卡')
      } else {
        await post('/api/checkins', { taskId: t.id })
        message.success('打卡成功 ✓')
      }
      loadDay(selected)
      loadMonth(month)
      loadStreak()
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  const today = dayjs().format('YYYY-MM-DD')

  // 本月全勤摘要（卡片头展示）
  const monthInfos = Object.values(monthData).filter((i) => i.total > 0)
  const doneDays = monthInfos.filter((i) => i.checked === i.total).length

  // 完成度圆环几何：r=15.5 在 36×36 视图里留出 stroke 呼吸空间
  const RING_R = 15.5
  const RING_CIRC = 2 * Math.PI * RING_R

  // fullCellRender(date, info) 的 info 用不上：本格子的日期/完成度全部来自 monthData
  const renderCell = (date: Dayjs) => {
    const key = date.format('YYYY-MM-DD')
    const info = monthData[key]
    const review = reviewDays[key]
    const isSelected = key === selected
    const hasTasks = Boolean(info && info.total > 0)
    const done = hasTasks && info.checked === info.total
    const pct = hasTasks ? Math.round((info.checked / info.total) * 100) : 0
    // 有任务的日期弧线至少显示 8%：0/N 未开打也要有蓝色标识，否则与「无任务」无法区分
    const arcPct = done ? 100 : Math.max(pct, 8)
    const reviewCount = (review?.due ?? 0) + (review?.overdue ?? 0)
    const cellCls = [
      'calendar-cell',
      isSelected ? 'calendar-cell-selected' : '',
      done ? 'calendar-cell-done' : '',
      key === today ? 'calendar-today' : '',
      date.format('YYYY-MM') !== month ? 'calendar-cell-muted' : '',
    ]
      .filter(Boolean)
      .join(' ')
    // 角标只标「有到期复习」：复习不是计划任务，不参与打卡进度与连续天数，
    // 因此不并入下面的 checked/total 数字，只用一个小标记提示这天还有复习要做
    const cellTitle = [
      Object.hasOwn(daysOff, key) ? '当天不排新题' : null,
      hasTasks ? `${info.checked}/${info.total} 已打卡` : null,
      reviewCount > 0
        ? `到期复习 ${reviewCount} 道${review?.overdue ? `（含逾期 ${review.overdue} 道）` : ''}`
        : null,
    ]
      .filter(Boolean)
      .join(' · ')
    return (
      <div className={cellCls} title={cellTitle || undefined}>
        <span className="cell-ring-wrap">
          <svg className="cell-ring" viewBox="0 0 36 36" aria-hidden>
            <circle className="cell-ring-track" cx="18" cy="18" r={RING_R} />
            {hasTasks && (
              <circle
                className={`cell-ring-value${done ? ' cell-ring-done' : ''}`}
                cx="18"
                cy="18"
                r={RING_R}
                strokeDasharray={`${((arcPct / 100) * RING_CIRC).toFixed(2)} ${RING_CIRC.toFixed(2)}`}
              />
            )}
          </svg>
          <span className="cell-date">{date.date()}</span>
        </span>
        {(reviewCount > 0 || hasTasks) && (
          /* 复习角标与打卡数字同一行：日历格子高度固定（antd 表格行高），
             再添一整行会把内容挤到裁切。两者语义不同，用颜色与文案区分。 */
          <span className="cell-foot">
            {reviewCount > 0 && (
              <span className={`cell-review${review?.overdue ? ' cell-review-overdue' : ''}`}>
                复习{reviewCount}
              </span>
            )}
            {hasTasks && (
              <span className="cell-count">
                {done && <span className="cell-count-check">✓ </span>}
                {info.checked}/{info.total}
              </span>
            )}
          </span>
        )}
      </div>
    )
  }

  return (
    <div>
      <PageHeader title="日历打卡" description="每日训练打卡与连续记录"
        extra={<Button onClick={() => setTrainingSettings(true)}>训练容量</Button>} />
      {trainingSettings && <TrainingPreferencesModal onClose={() => setTrainingSettings(false)} onSaved={loadAvailability} />}
      <div style={{ marginBottom: 16 }}>
        <StatStrip
          items={[
            {
              label: '当前连续打卡',
              value: (
                <>
                  {streak.current}
                  <span className="stat-suffix">天</span>
                </>
              ),
              icon: <FireOutlined />,
              tone: 'amber',
              // 核心激励数字：core 靛蓝 + 加粗（valueTone 机制，见 StatStrip）
              valueTone: 'core',
            },
            {
              label: '最长连续打卡',
              value: (
                <>
                  {streak.longest}
                  <span className="stat-suffix">天</span>
                </>
              ),
              icon: <TrophyOutlined />,
              tone: 'cyan',
            },
            {
              label: '累计打卡天数',
              value: (
                <>
                  {streak.totalDays}
                  <span className="stat-suffix">天</span>
                </>
              ),
              icon: <FieldTimeOutlined />,
              tone: 'green',
            },
          ]}
        />
      </div>
      <Row gutter={[16, 16]}>
        <Col xs={24} xl={16}>
          <Card
            title="训练日历"
            extra={
              <span className="calendar-extra">
                点击日期查看当天计划并打卡 · 本月 <b>{doneDays}</b>/{monthInfos.length} 天全勤
              </span>
            }
            size="small"
          >
            {/* 月历取数失败：格子会全空，必须在日历上方说明，而不是让用户以为这个月没安排 */}
            {monthError && (
              <InlineError
                compact
                message={monthError}
                hint="本月打卡数据没能取回来，下面的日历暂不可信。"
                onRetry={() => loadMonth(month)}
              />
            )}
            <Calendar
              onSelect={(d: Dayjs) => setSelected(d.format('YYYY-MM-DD'))}
              onPanelChange={(d: Dayjs) => setMonth(d.format('YYYY-MM'))}
              /* antd 5 起 dateFullCellRender 已弃用（每次进日历页都刷一条控制台告警）。
                 官方迁移就是改名：fullCellRender(date, info) 直接接管整个「日」格子的内容，
                 与旧 dateFullCellRender(date) 的返回结构一致（仍是 .calendar-cell 那一层）。 */
              fullCellRender={renderCell}
            />
            <div className="calendar-legend" aria-hidden>
              <span>
                <i className="lg lg-none" />无任务
              </span>
              <span>
                <i className="lg lg-part" />进行中
              </span>
              <span>
                <i className="lg lg-done" />全部完成
              </span>
            </div>
          </Card>
        </Col>
        <Col xs={24} xl={8}>
          <Card title={`当天任务 · ${selected}`} size="small" style={{ minHeight: 360 }}>
            <DayAvailability key={selected} date={selected} reason={daysOff[selected]} onChanged={() => {
              loadAvailability()
              loadMonth(month)
              loadDay(selected)
            }} />
            {loadingTasks ? (
              <CardSkeleton variant="list" rows={3} />
            ) : dayError ? (
              /* 失败 ≠ 没有任务：旧实现只弹 toast，列表保持上一次的数据（或空）→ 卡片会显示
                 「当天没有计划任务」这种不实结论。这里给明确的错误块 + 重试。 */
              <InlineError
                compact
                message={dayError}
                hint="这一天的任务清单没能取回来，重试即可。"
                onRetry={() => loadDay(selected)}
                retrying={loadingTasks}
              />
            ) : tasks.length === 0 && reviewItems.length === 0 ? (
              <EmptyState
                compact
                title="当天没有计划任务"
                description="训练计划里的任务会自动排到日期上。先去「训练计划」建一个计划，或看看今天的推荐题。"
                actions={[
                  { label: '去训练计划', type: 'primary', onClick: () => navigate('/plans') },
                  { label: '看今日训练', onClick: () => navigate('/today') },
                ]}
              />
            ) : (
              <>
                {tasks.length === 0 ? (
                  /* 只有复习、没有计划任务：说清「这天没排计划，但有复习要做」，
                     而不是让复习区孤零零地挂在「当天没有计划任务」的旧空态下面 */
                  <p className="muted-note" style={{ marginTop: 0 }}>
                    当天没有计划任务，但有 {reviewItems.length} 道复习到期。
                  </p>
                ) : (
                  tasks.map((t) => {
                    const link = t.problem_url ?? t.url
                    const done = Boolean(t.checked)
                    return (
                      <Card
                        key={t.id}
                        size="small"
                        className={`task-card task-card-${t.kind}${done ? ' task-done' : ''}`}
                        style={{ marginBottom: 8 }}
                        styles={{ body: { padding: 12 } }}
                      >
                        <div className="task-row">
                          <div className="task-main">
                            <Space size={8} wrap>
                              <Tag color={KIND_COLOR[t.kind]}>{KIND_LABEL[t.kind]}</Tag>
                              {link ? (
                                <a className="task-title" href={link} target="_blank" rel="noreferrer">
                                  <b>{t.title}</b>
                                </a>
                              ) : (
                                <b className="task-title">{t.title}</b>
                              )}
                              {t.problem_key && <span className="task-key">{t.problem_key}</span>}
                            </Space>
                            {/* 备注改为点击弹卡查看：variant="text" 让备注正文本身即入口，
                              外观沿用原备注样式（12px / 次要色），不挤压列表观感 */}
                            {t.note && (
                              <NoteCardButton kind="task" variant="text" subject={t.title} text={t.note} />
                            )}
                            {link && (
                              <a className="task-link" href={link} target="_blank" rel="noreferrer">
                                {t.problem_title ?? '跳转做题'} ↗
                              </a>
                            )}
                          </div>
                          {done ? (
                            <Button size="small" icon={<CheckOutlined />} onClick={() => toggle(t)}>
                              已打卡
                            </Button>
                          ) : (
                            <Button size="small" type="primary" onClick={() => toggle(t)}>
                              打卡
                            </Button>
                          )}
                        </div>
                      </Card>
                    )
                  })
                )}
                {/* 到期复习：只读合并展示（可反馈推进排期、可跳题），刻意不提供打卡按钮——
                    复习条目不是 plan_task，勾选打卡会污染连续打卡与格子完成度的口径 */}
                {reviewItems.length > 0 && (
                  <Card
                    size="small"
                    style={{ marginTop: tasks.length > 0 ? 12 : 0 }}
                    title={
                      <Space>
                        <ReadOutlined style={{ color: 'var(--brand)' }} />
                        <span>
                          到期复习 · <b>{reviewItems.length}</b> 道
                        </span>
                      </Space>
                    }
                    extra={
                      <span className="muted-note" style={{ fontSize: 12 }}>
                        不计入打卡
                      </span>
                    }
                  >
                    <DueReviewList
                      compact
                      items={sortDueItems(reviewItems)}
                      onChanged={() => { loadDay(selected); loadMonth(month); loadStreak() }}
                    />
                  </Card>
                )}
              </>
            )}
          </Card>
        </Col>
      </Row>
    </div>
  )
}
