import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, App, Button, Card, Empty, Form, InputNumber, List, Modal, Select, Space, Table, Tag, Typography } from 'antd'
import { useNavigate } from 'react-router-dom'
import { get, post } from '../api'
import { fmtDateTime } from '../formatTime'
import { saveTextAsFile } from '../download'
import { platformName } from '../ui'
import { topicLabel, topicMatches } from '../topicLabel'
import ProblemStudyButton from './ProblemStudyButton'
import LocalCodeDiff from './LocalCodeDiff'
import LocalCodeRunner from './LocalCodeRunner'
import type { ContestInfo, PlatformId } from '../../../shared/src/index.ts'
import { TAG_SYNONYM_GROUPS } from '../../../shared/src/index.ts'
import type { TrainingSession, TrainingSummary } from '../../../shared/src/training.ts'
import { isTauriShell } from '../externalLinks'
import { trainingSummaryMarkdown } from '../../../shared/src/trainingSummary.ts'
import { useVisiblePlatforms } from '../platformCatalog'

interface Match { contest: ContestInfo; total: number; fresh: number; inBand: number; weakCount: number }
interface MockOptions { minutes: number; count?: number; platforms?: PlatformId[]; tags?: string[]; share?: number;
  topicShares?: Array<{ tag: string; percent?: number }> }
interface MockPreview {
  minutes: number; estimate: number; level: number; wanted: number; warmups: number; revision: string;
  problems: Array<{ id: number; platform: PlatformId; difficulty: number }>;
  quotas: Array<{ tag: string; wanted: number; actual: number }>;
}
type Account = { handle: string; enabled: boolean };
const SYNC_LABEL = { pending: '等待同步', running: '同步中', complete: '已同步', partial: '部分结果', manual: '可手动导入', failed: '同步失败' };

function remaining(deadline: string, now: number): string {
  const seconds = Math.max(0, Math.ceil((Date.parse(deadline) - now) / 1000))
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(n => String(n).padStart(2, '0')).join(':')
}

export default function TimedTraining({ mode, open, choice, onClose }: {
  mode: 'virtual' | 'mock'; open: boolean; choice?: ContestInfo | null; onClose: () => void;
}) {
  const platforms = useVisiblePlatforms('entry')
  const { message, modal } = App.useApp()
  const navigate = useNavigate()
  const [form] = Form.useForm<MockOptions>()
  const chosenTopics = Form.useWatch('tags', form) ?? []
  const [matches, setMatches] = useState<Match[] | null>(null)
  const [range, setRange] = useState<[number, number] | null>(null)
  const [preview, setPreview] = useState<MockPreview | null>(null)
  const [contest, setContest] = useState<ContestInfo | null>(null)
  const [sessions, setSessions] = useState<TrainingSession[]>([])
  const [summary, setSummary] = useState<TrainingSummary | null>(null)
  const [accounts, setAccounts] = useState<Record<string, Account[]>>({})
  const [selected, setSelected] = useState<Partial<Record<PlatformId, string | null>>>({})
  const [now, setNow] = useState(Date.now())
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [timeline, setTimeline] = useState(false)
  const seq = useRef(0)
  const label = mode === 'virtual' ? '虚拟参赛' : '模拟训练'
  const session = summary?.session
  const sessionId = session?.id

  async function openMiniTimer() {
    const invoke = (window as unknown as { __TAURI__?: { core?: { invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown> } } }).__TAURI__?.core?.invoke
    if (!isTauriShell() || !invoke) { message.info('置顶计时器仅在桌面版可用'); return }
    try { await invoke('open_timer_window', { deadline: Date.parse(session?.deadlineAt ?? '') }) }
    catch (error) { message.error(error instanceof Error ? error.message : String(error)) }
  }

  const refresh = useCallback(async (id?: number) => {
    const request = ++seq.current
    try {
      const { sessions: rows } = await get<{ sessions: TrainingSession[] }>('/api/training/sessions/recent/' + mode)
      const active = id ?? rows.find(row => row.status !== 'finished')?.id ?? rows[0]?.id
      const latest = active ? await get<TrainingSummary>('/api/training/sessions/' + active) : null
      if (request !== seq.current) return
      setSessions(rows)
      setSummary(latest)
      setNow(Date.now())
      setError('')
    } catch (reason) { if (request === seq.current) setError((reason as Error).message) }
  }, [mode])
  useEffect(() => {
    const requests = seq
    void refresh()
    return () => { requests.current++ }
  }, [refresh])
  useEffect(() => {
    if (!sessionId) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    const polling = window.setInterval(() => {
      if (session?.status !== 'finished' || summary?.sync?.some(s => s.status === 'running' || s.status === 'pending')) void refresh(sessionId)
    }, 5000)
    return () => { window.clearInterval(timer); window.clearInterval(polling) }
  }, [sessionId, session?.status, summary?.sync, refresh])
  useEffect(() => {
    if (!open) return
    let active = true
    setError('')
    setContest(choice ?? null)
    setPreview(null)
    setSelected({})
    get<{ statuses: Array<{ platform: string; accounts: Account[] }> }>('/api/sync/status')
      .then(data => {
        if (active) setAccounts(Object.fromEntries(data.statuses.map(row => [row.platform, row.accounts.filter(a => a.enabled)])))
      }).catch(reason => { if (active) setError((reason as Error).message) })
    if (mode === 'virtual' && !choice) {
      setMatches(null)
      get<{ choices: Match[]; min: number; max: number }>('/api/training/virtual')
        .then(data => { if (active) { setMatches(data.choices); setRange([data.min, data.max]) } })
        .catch(reason => { if (active) { setError((reason as Error).message); setMatches([]) } })
    }
    return () => { active = false }
  }, [open, mode, choice])

  async function run<T>(action: () => Promise<T>) {
    setBusy(true)
    setError('')
    try { return await action() }
    catch (reason) { setError((reason as Error).message); return undefined }
    finally { setBusy(false) }
  }

  const selectedPlatforms = mode === 'virtual' ? contest ? [contest.platform] : []
    : [...new Set(preview?.problems.map(p => p.platform) ?? [])];

  async function submit() {
    if (mode === 'virtual' && !contest) return
    const fields = mode === 'mock' ? await form.validateFields().catch(() => null) : null
    if (mode === 'mock' && !fields) return
    const options = fields && { ...fields, topicShares: fields.topicShares?.filter(item => item?.percent != null) }
    if (mode === 'mock' && !preview) {
      const result = await run(() => post<MockPreview>('/api/training/mock/preview', options))
      if (result) setPreview(result)
      return
    }
    const body = mode === 'mock' ? { ...options, accounts: selected, revision: preview?.revision }
      : { id: contest?.id, accounts: selected };
    const result = await run(() => post<{ session: TrainingSession }>('/api/training/' + mode + '/start', body))
    if (result) { onClose(); await refresh(result.session.id) }
  }

  const finish = () => {
    if (!session) return
    modal.confirm({ title: '结束本次' + label + '？', content: '截止时间会锁定，随后同步已配置账号的提交。',
      okText: '结束并复盘', cancelText: '继续', onOk: async () => {
        try {
          await post('/api/training/sessions/' + session.id + '/finish')
          await refresh(session.id)
        } catch (reason) { message.error((reason as Error).message); throw reason }
      } })
  }

  const retry = async () => {
    if (!session) return
    await run(async () => {
      if (summary?.sync) {
        await post('/api/training/sessions/' + session.id + '/retry')
      } else {
        const days = Math.max(2, Math.ceil((Date.now() - Date.parse(session.startedAt)) / 86_400_000) + 1)
        if (days > 365) throw new Error('请在设置补全历史提交，再刷新本场记录')
        const data = await post<{ errors: string[] }>('/api/sync/codeforces', { handle: session.account, days })
        if (data.errors.length) throw new Error(data.errors.join('；'))
      }
      await refresh(session.id)
    })
  }

  return <>
    {(!open && error) && <Alert style={{ marginBottom: 12 }} type="error" showIcon message={error} />}
    {summary && session && <Card size="small" style={{ marginBottom: 16 }} title={label} extra={
      <Space wrap>
        <Button size="small" onClick={() => void refresh(session.id)}>刷新记录</Button>
        {session.status !== 'finished' && <Button size="small" danger onClick={finish}>结束训练</Button>}
        {session.status === 'finished' && <Button size="small" loading={busy} onClick={() => void retry()}>补同步</Button>}
      </Space>
    }>
      <Space direction="vertical" style={{ width: '100%' }}>
        <Space wrap>
          <Typography.Text strong>{session.title}</Typography.Text>
          <Typography.Text strong style={{ fontVariantNumeric: 'tabular-nums', fontSize: 21 }}>
            {session.status === 'finished' ? '已结束' : remaining(session.deadlineAt, now)}
          </Typography.Text>
          <span>{summary.acceptedCount} 题通过 / {summary.attemptedCount} 题尝试 / {summary.problems.length} 题{summary.problemSetKnown ? '' : '（本地已知）'}</span>
        </Space>
        <Typography.Text type="secondary">开始于 {fmtDateTime(session.startedAt)}。关闭程序后仍按原截止时间结算。</Typography.Text>
        {!!summary.sync?.length && <Space wrap>{summary.sync.map(sync => <Tag key={sync.platform} title={sync.error}
          color={sync.status === 'complete' ? 'success' : sync.status === 'failed' ? 'error' : 'default'}>{platformName(sync.platform)} · {SYNC_LABEL[sync.status]}</Tag>)}</Space>}
        {!summary.sync && !summary.syncedAfterWindow && <Alert type="info" showIcon message="这是旧版会话，可使用补同步拉取窗口内记录。" />}
        <Space wrap>
          {session.status !== 'finished' && <Button onClick={() => void openMiniTimer()}>打开置顶计时器</Button>}
          {session.contestUrl && <Button href={session.contestUrl} target="_blank" rel="noreferrer">打开原赛场</Button>}
          {session.status === 'finished' && <>
            <Button onClick={() => setTimeline(value => !value)}>{timeline ? '收起提交时间线' : '提交时间线'}</Button>
            <Button onClick={() => void saveTextAsFile({ filename: `训练-${session.id}.md`, content: trainingSummaryMarkdown(summary), mime: 'text/markdown;charset=utf-8', message })}>导出复盘</Button>
            <Button onClick={async () => {
              try { await navigator.clipboard.writeText(trainingSummaryMarkdown(summary)); message.success('已复制复盘材料'); navigate('/ai') }
              catch { message.error('无法复制，请导出复盘材料') }
            }}>复制材料，去 AI 复盘</Button>
          </>}
        </Space>
        <Table rowKey={p => p.platform + ':' + p.problemKey} size="small" pagination={{ pageSize: 10 }} scroll={{ x: 780 }} dataSource={summary.problems}
          columns={[
            { title: '题目', render: (_, p) => <a href={p.url} target="_blank" rel="noreferrer">{platformName(p.platform)} · {p.title}</a> },
            { title: '难度', dataIndex: 'difficulty', render: value => session.status === 'finished' ? value ?? '未知' : '交卷后显示' },
            { title: '结果', render: (_, p) => <Space><Tag color={p.accepted ? 'success' : p.attempts ? 'warning' : 'default'}>
              {p.accepted ? '已通过' : p.attempts ? '提交未通过' : '未提交'}</Tag>{p.solvedBefore && <Tag>历史 AC</Tag>}</Space> },
            { title: '首次 AC', dataIndex: 'firstAcceptedMinutes', render: value => value == null ? '—' : '+' + value.toFixed(1) + ' 分' },
            { title: '失败次数', dataIndex: 'wrongAttempts', render: value => value ?? '—' },
            { title: '首末提交跨度', dataIndex: 'firstToLastMinutes', render: value => value == null ? '—' : value.toFixed(1) + ' 分' },
            { title: '主动计时', dataIndex: 'trackedMinutes', render: (value: number | undefined, p) => {
              const focused = summary.focusedIdentity === p.identity
              return session.status === 'running' && p.identity ? <Button size="small" disabled={busy} onClick={() => void run(async () => {
                const updated = await post<TrainingSummary>('/api/training/sessions/' + session.id + '/focus', { identity: focused ? null : p.identity })
                ++seq.current
                setSummary(updated)
              })}>{focused ? '停止本题计时' : '开始做这题'}</Button> : value === undefined ? '—' : value.toFixed(1) + ' 分'
            } },
            { title: '专题', dataIndex: 'tags', render: (tags?: string[]) => tags?.map(topicLabel).join('、') || '—' },
            { title: '操作', render: (_, p) => <ProblemStudyButton platform={p.platform} problemKey={p.problemKey} label="笔记 / 复习" /> },
          ]} />
        {timeline && <Table rowKey={(_, i) => String(i)} size="small" dataSource={summary.submissions} pagination={{ pageSize: 10 }}
          scroll={{ x: 600 }} columns={[
            { title: '题目', dataIndex: 'title' }, { title: '账号', dataIndex: 'account' }, { title: '结果', dataIndex: 'verdict' },
            { title: '时间', dataIndex: 'submittedAt', render: value => fmtDateTime(value) },
            { title: '距开赛', dataIndex: 'elapsedMinutes', render: value => value == null ? '—' : '+' + value.toFixed(1) + ' 分' },
          ]} />}
      </Space>
    </Card>}
    <Modal open={open} onCancel={onClose} title={label} width={720} destroyOnHidden confirmLoading={busy} cancelText="取消"
      okText={mode === 'mock' && !preview ? '预览题卷' : '开始计时'}
      okButtonProps={{ disabled: mode === 'virtual' ? !contest : !!preview && preview.problems.length < 3 }} onOk={() => void submit()}>
      <Space direction="vertical" style={{ width: '100%' }} size="middle">
        <Space wrap><LocalCodeDiff /><LocalCodeRunner /></Space>
        {!!sessions.length && <Select aria-label={'查看' + label + '记录'} placeholder="查看训练记录" style={{ width: '100%' }} value={undefined}
          options={sessions.map(s => ({ value: s.id, label: s.title + ' · ' + fmtDateTime(s.startedAt) }))}
          onChange={id => { onClose(); void refresh(id) }} />}
        {error && <Alert type="error" showIcon message={error} />}
        {mode === 'virtual' ? <>
          {contest ? <Card size="small" title={contest.name}><span>{platformName(contest.platform)} · {contest.durationMinutes} 分钟 · 本地计时</span>
            {!choice && <Button type="link" onClick={() => setContest(null)}>重新选场</Button>}</Card>
            : <List loading={matches === null} dataSource={matches ?? []} locale={{ emptyText: <Empty description="暂无符合条件且题单已缓存的历史场次" /> }}
              header={range && '建议练习区间 ' + range.join('–')} renderItem={item => <List.Item actions={[<Button key="pick" size="small" onClick={() => setContest(item.contest)}>选择</Button>]}>
                <List.Item.Meta title={item.contest.name} description={`${item.fresh}/${item.total} 道没做过 · ${item.inBand} 道落在练习区间 · 覆盖 ${item.weakCount} 个薄弱专题`} />
              </List.Item>} />}
        </> : <>
          <Form form={form} layout="vertical" initialValues={{ minutes: 120 }} onValuesChange={() => setPreview(null)}>
            <Space wrap align="start">
              <Form.Item label="训练时长（分钟）" name="minutes" rules={[{ required: true }]}><InputNumber min={30} max={600} precision={0} /></Form.Item>
              <Form.Item label="出题数（留空自动）" name="count"><InputNumber min={3} max={20} precision={0} /></Form.Item>
              <Form.Item label="单标签上限（留空用设置）" name="share"><InputNumber min={5} max={100} precision={0} addonAfter="%" /></Form.Item>
            </Space>
            <Form.Item label="自选专题（留空练薄弱项）" name="tags">
              <Select mode="multiple" showSearch maxCount={20} options={TAG_SYNONYM_GROUPS.map(item => ({ value: item.name, label: topicLabel(item.name) }))}
                filterOption={(query, item) => Boolean(item?.value && topicMatches(item.value, query))}
                onChange={tags => {
                  const previous = form.getFieldValue('topicShares') as MockOptions['topicShares']
                  form.setFieldValue('topicShares', (tags as string[]).map(tag => ({ tag, percent: previous?.find(row => row.tag === tag)?.percent })))
                }} />
            </Form.Item>
            {chosenTopics.length > 0 && <Form.List name="topicShares">
              {fields => <Form.Item label="各专题目标占比" extra="总和最多 100%。留空部分由规则分配；多标签题只计入一个专题配额。">
                <Space wrap>
                  {fields.map(field => <Space key={field.key} direction="vertical" size={0}>
                    <Form.Item hidden name={[field.name, 'tag']}><input /></Form.Item>
                    <Form.Item name={[field.name, 'percent']} label={topicLabel(chosenTopics[field.name] ?? '')}>
                      <InputNumber min={1} max={100} precision={0} addonAfter="%" />
                    </Form.Item>
                  </Space>)}
                </Space>
              </Form.Item>}
            </Form.List>}
            <Form.Item label="平台（留空自动混排）" name="platforms">
              <Select mode="multiple" options={platforms.map(item => ({ value: item.id, label: platformName(item.id) }))} />
            </Form.Item>
          </Form>
          {preview && <Alert showIcon type={preview.estimate > preview.minutes || preview.problems.length < preview.wanted || !preview.warmups
              || preview.quotas.some(q => q.actual < q.wanted) ? 'warning' : 'info'}
            message={`已选 ${preview.problems.length}/${preview.wanted} 道 · ${preview.warmups} 道签到 · 预计 ${preview.estimate} 分钟`}
            description={<>
              <div>{selectedPlatforms.map(platform => platformName(platform) + ' ' + preview.problems.filter(p => p.platform === platform).length + ' 道').join(' · ')}</div>
              {!!preview.quotas.length && <div>{preview.quotas.map(q => `${topicLabel(q.tag)} ${q.actual}/${q.wanted} 道`).join(' · ')}</div>}
              {!preview.warmups && <div>当前条件下没有合适的签到题。</div>}
            </>} />}
        </>}
        {selectedPlatforms.map(platform => {
          const available = accounts[platform] ?? []
          return <Space key={platform} wrap>
            <span>{platformName(platform)} 提交账号</span>
            <Select aria-label={platformName(platform) + ' 提交账号'} style={{ minWidth: 200 }}
              placeholder={mode === 'virtual' ? '请选择已启用账号' : '手动导入或选择账号'}
              value={selected[platform] ?? (Object.hasOwn(selected, platform) ? 'manual' : available.length === 1 ? available[0].handle : undefined)}
              options={[...available.map(a => ({ value: a.handle, label: a.handle })), ...(mode === 'mock' ? [{ value: 'manual', label: '手动导入' }] : [])]}
              onChange={value => setSelected(previous => ({ ...previous, [platform]: value === 'manual' ? null : value }))} />
          </Space>
        })}
      </Space>
    </Modal>
  </>
}
