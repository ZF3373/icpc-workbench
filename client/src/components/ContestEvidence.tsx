import { useEffect, useState } from 'react'
import { Alert, Button, Collapse, Input, Segmented, Space, Table, Tag, Typography } from 'antd'
import { get } from '../api'
import InlineError from './InlineError'
import ProblemStudyButton from './ProblemStudyButton'
import { compareCode, type DiffLine } from './codeDiff'
import type { PlatformId } from '../../../shared/src/index.ts'
import { openExternal } from '../externalLinks'

type TimelineRow = {
  id: number; account: string; platform: PlatformId; problemKey: string; title: string;
  submittedAt: string; verdict: string; context: string | null; submissionUrl: string | null;
}
type TimelineData = {
  total: number; items: TimelineRow[]; scopeNote?: string;
  contest?: { startMs: number | null; endMs: number | null; reliableWindow: boolean };
}
const PHASE = { contest: '赛时', virtual: '虚拟赛', practice: '补题 / 练习', unknown: '归属待确认' };

function timing(row: TimelineRow, contest: TimelineData['contest']) {
  const time = Date.parse(row.submittedAt);
  const start = contest?.reliableWindow ? contest.startMs : null;
  const end = contest?.reliableWindow ? contest.endMs : null;
  const context = row.context;
  const phase: keyof typeof PHASE = context === 'contest' || context === 'virtual' || context === 'practice'
    ? context : start != null && end != null && time >= start ? time < end ? 'contest' : 'practice' : 'unknown';
  return { phase, elapsed: phase !== 'virtual' && start != null ? (time - start) / 60_000 : null };
}

function LocalCodeComparison({ before, after, setBefore, setAfter }: {
  before: string; after: string; setBefore: (code: string) => void; setAfter: (code: string) => void
}) {
  const [result, setResult] = useState<DiffLine[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => { setResult(null); setError('') }, [before, after])
  const change = (value: string, setter: (text: string) => void) => { setter(value); setResult(null); setError('') }
  return <Space direction="vertical" style={{ width: '100%' }}>
    <Typography.Paragraph type="secondary" style={{ margin: 0 }}>粘贴同一道题的前后两个版本，在本机比较。代码不会上传给 AI，也不会自动保存；关闭赛事分析后清除。每份最多 500 行。</Typography.Paragraph>
    <div className="contest-code-inputs">
      <Input.TextArea aria-label="修改前代码" placeholder="修改前代码" value={before} onChange={e => change(e.target.value, setBefore)} rows={9} maxLength={120_000} spellCheck={false} />
      <Input.TextArea aria-label="修改后代码" placeholder="修改后代码" value={after} onChange={e => change(e.target.value, setAfter)} rows={9} maxLength={120_000} spellCheck={false} />
    </div>
    <Button disabled={!before || !after} onClick={() => { try { setResult(compareCode(before, after)); setError('') } catch (e) { setError((e as Error).message) } }}>比较代码</Button>
    {error && <Alert type="warning" message={error} />}
    {result && <>
      <Typography.Text type="secondary">新增 {result.filter(row => row.kind === 'add').length} 行 · 删除 {result.filter(row => row.kind === 'remove').length} 行{result.every(row => row.kind === 'same') ? ' · 两份代码相同' : ''}</Typography.Text>
      <pre className="contest-code-diff" aria-label="代码比较结果">{result.map((row, i) => <div key={i} className={`contest-diff-${row.kind}`}><span aria-hidden>{row.kind === 'add' ? '+' : row.kind === 'remove' ? '−' : ' '} </span>{row.text || ' '}</div>)}</pre>
    </>}
  </Space>
}

export default function ContestEvidence({ contestKey }: { contestKey: string }) {
  const [timeline, setTimeline] = useState<TimelineData | null>(null)
  const [error, setError] = useState('')
  const [sourceError, setSourceError] = useState('')
  const [loading, setLoading] = useState(false)
  const [reading, setReading] = useState(false)
  const [phase, setPhase] = useState('all')
  const [page, setPage] = useState(1)
  const [refresh, setRefresh] = useState(0)
  const [open, setOpen] = useState<string[]>(['timeline'])
  const [before, setBefore] = useState('')
  const [after, setAfter] = useState('')
  const pageSize = 12

  useEffect(() => {
    const controller = new AbortController()
    const query = new URLSearchParams({ view: 'submission', contestKey, phase, page: String(page), pageSize: String(pageSize), order: 'asc' })
    setLoading(true)
    setError('')
    get<TimelineData>(`/api/history/submissions?${query}`, { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setTimeline(data) })
      .catch((cause: Error) => { if (!controller.signal.aborted) { setError(cause.message); setTimeline(null) } })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [contestKey, phase, page, refresh])

  const loadSourceIntoDiff = async (id: number, side: 'before' | 'after') => {
    setReading(true)
    setSourceError('')
    try {
      const source = await get<{ source: string }>(`/api/submissions/${id}/source`)
      if (side === 'before') setBefore(source.source)
      else setAfter(source.source)
      setOpen(keys => Array.from(new Set([...keys, 'code'])))
    } catch (cause) {
      setSourceError((cause as Error).message)
    } finally {
      setReading(false)
    }
  }

  return <Collapse className="contest-evidence" activeKey={open}
    onChange={keys => setOpen(Array.isArray(keys) ? keys : [keys])} items={[
    { key: 'timeline', label: `提交时间线${timeline ? ` · ${timeline.total} 次` : ''}`, children:
      <Space direction="vertical" style={{ width: '100%' }}>
        <Space wrap>
          <Segmented value={phase} onChange={value => { setPhase(value); setPage(1) }}
            options={[{ label: '全部', value: 'all' }, { label: '赛时', value: 'during' }, { label: '赛后', value: 'after' }]} />
          <Button size="small" loading={loading} onClick={() => setRefresh(value => value + 1)}>刷新</Button>
        </Space>
        {timeline?.scopeNote && <Alert type="info" message={timeline.scopeNote} />}
        {error && <InlineError message={error} onRetry={() => setRefresh(value => value + 1)} compact />}
        {sourceError && <Alert type="warning" message={sourceError} />}
        <Table<TimelineRow> size="small" rowKey="id" scroll={{ x: 760 }} loading={loading}
          dataSource={timeline?.items ?? []} pagination={{ current: page, pageSize, total: timeline?.total ?? 0, onChange: setPage, showSizeChanger: false }}
          columns={[
            { title: '提交时间', dataIndex: 'submittedAt', render: value => new Date(value).toLocaleString('zh-CN', { hour12: false }) },
            { title: '距开赛', render: (_, row) => { const { elapsed } = timing(row, timeline?.contest); return elapsed === null ? '—' : `${elapsed.toFixed(1)} 分` } },
            { title: '账号', dataIndex: 'account', render: value => value || '未归属' },
            { title: '题目', render: (_, row) => <Space><span>{row.problemKey}</span><ProblemStudyButton platform={row.platform} problemKey={row.problemKey} /></Space> },
            { title: '结果', dataIndex: 'verdict', render: value => <Tag color={value === 'AC' ? 'success' : 'default'}>{value}</Tag> },
            { title: '阶段', render: (_, row) => <Tag>{PHASE[timing(row, timeline?.contest).phase]}</Tag> },
            { title: '提交 / 比较', render: (_, row) => row.submissionUrl ? <Space size={4} wrap>
                <Button type="link" size="small" onClick={() => void openExternal(row.submissionUrl!)}>详情</Button>
                <Button size="small" disabled={reading} onClick={() => void loadSourceIntoDiff(row.id, 'before')}>选为前版</Button>
                <Button size="small" disabled={reading} onClick={() => void loadSourceIntoDiff(row.id, 'after')}>选为后版</Button>
              </Space> : '—' },
          ]} />
      </Space> },
    { key: 'code', label: '代码比较 · 本地 Diff', children: <LocalCodeComparison before={before} after={after} setBefore={setBefore} setAfter={setAfter} /> },
  ]} />
}
