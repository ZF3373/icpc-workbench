import { useCallback, useEffect, useState } from 'react'
import { Alert, Button, Card, Input, Progress, Space, Statistic, Tag, Typography, App } from 'antd'
import { get, post } from '../../api'

interface Status {
  job: { status: 'idle' | 'running' | 'complete' | 'failed'; current: number; total: number; contest: string | null; samples: number; error: string | null; startedAt: string | null; finishedAt: string | null }
  model: null | { runAt: string; samples: number; trainContests: number; validationContests: number; useful: boolean;
    metrics: { auc: number; loss: number; brier: number; calibrationError: number }; baseline: { auc: number; loss: number; brier: number; calibrationError: number } }
}

export default function SolveModelCard() {
  const [status, setStatus] = useState<Status | null>(null)
  const [ids, setIds] = useState('')
  const [busy, setBusy] = useState(false)
  const { message } = App.useApp()
  const refresh = useCallback(async () => {
    try { setStatus(await get<Status>('/api/training/solve-model')) }
    catch (error) { message.error((error as Error).message) }
  }, [message])
  useEffect(() => { void refresh() }, [refresh])
  useEffect(() => {
    if (status?.job.status !== 'running') return
    const timer = window.setInterval(() => { void refresh() }, 2000)
    return () => window.clearInterval(timer)
  }, [refresh, status?.job.status])
  async function start() {
    setBusy(true)
    try { await post('/api/training/solve-model/train', { contests: ids }); await refresh(); message.success('已开始从 Codeforces 公开榜单训练并验证') }
    catch (error) { message.error((error as Error).message) }
    finally { setBusy(false) }
  }
  const model = status?.model
  const job = status?.job
  return <Card title="单题通过概率模型" size="small" style={{ marginTop: 16 }}>
    <Typography.Paragraph type="secondary">用 Codeforces 公开比赛榜单训练。需提供 10–80 个已结束正式赛编号，系统按比赛时间留出验证数据。只有模型在验证集上优于难度基线且校准达标，才会显示个人化概率。</Typography.Paragraph>
    <Input.TextArea rows={2} value={ids} onChange={event => setIds(event.target.value)} disabled={job?.status === 'running'}
      placeholder="比赛编号，以空格或逗号分隔，例如 1900 1901 1902…" />
    <Space wrap style={{ marginTop: 10 }}>
      <Button type="primary" onClick={() => void start()} loading={busy || job?.status === 'running'} disabled={job?.status === 'running'}>采集并训练</Button>
      <Button onClick={() => void refresh()}>刷新状态</Button>
      {job?.status === 'running' && <Tag color="processing">正在处理 {job.current}/{job.total} 场 · {job.contest ?? '准备中'} · {job.samples} 条样本</Tag>}
      {job?.status === 'complete' && <Tag color="success">最近一次训练已结束</Tag>}
    </Space>
    {job?.status === 'running' && <Progress style={{ marginTop: 8 }} percent={job.total ? Math.round(job.current * 100 / job.total) : 0} />}
    {job?.error && <Alert style={{ marginTop: 10 }} type="error" showIcon message={job.error} />}
    {model && <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', marginTop: 14 }}>
      <Statistic title="有效样本" value={model.samples} />
      <Statistic title="训练 / 验证赛事" value={`${model.trainContests} / ${model.validationContests}`} />
      <Statistic title="验证 AUC" value={model.metrics.auc.toFixed(3)} />
      <Statistic title="Log loss / 基线" value={`${model.metrics.loss.toFixed(3)} / ${model.baseline.loss.toFixed(3)}`} />
      <Tag color={model.useful ? 'success' : 'default'}>{model.useful ? '已启用个人化预测' : '证据未过门槛，使用难度分档'}</Tag>
    </div>}
    {!model && <Alert style={{ marginTop: 10 }} type="info" showIcon message="尚无训练模型。未达到数据和验证门槛时只显示难度档位，不显示通过概率。" />}
  </Card>
}
