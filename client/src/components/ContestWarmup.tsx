import { useCallback, useEffect, useState } from 'react'
import { Alert, App, Button, Card, Space, Tag, Typography } from 'antd'
import { get, post } from '../api'
import { fmtDateTime } from '../formatTime'
import { platformName } from '../ui'
import type { ContestInfo, PlatformId } from '../../../shared/src/index.ts'

type Warmup = {
  contest: ContestInfo;
  remainingCapacity: number;
  problems: Array<{ identity: string; platform: PlatformId; title: string; url: string; difficulty: number }>;
}

export default function ContestWarmup({ onScheduled }: { onScheduled: () => void }) {
  const { message } = App.useApp()
  const [warmup, setWarmup] = useState<Warmup | null>(null)
  const [busy, setBusy] = useState(false)
  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const value = await get<{ warmup: Warmup | null }>('/api/training/warmup', { signal })
      if (!signal?.aborted) setWarmup(value.warmup)
    } catch { /* The ordinary daily plan remains usable while the contest source is down. */ }
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])
  if (!warmup?.problems.length) return null

  async function schedule() {
    if (!warmup) return
    setBusy(true)
    try {
      const result = await post<{ count: number }>('/api/training/warmup/schedule', {
        id: warmup.contest.id, identities: warmup.problems.slice(0, warmup.remainingCapacity).map(p => p.identity),
      })
      message.success(`已将 ${result.count} 道热身题排入今天`)
      onScheduled()
      await load()
    } catch (error) { message.error((error as Error).message) }
    finally { setBusy(false) }
  }

  return <Card size="small" style={{ marginBottom: 16 }} title="赛前热身" extra={<Button size="small" loading={busy}
    disabled={warmup.remainingCapacity < 1} onClick={() => void schedule()}>排入今天</Button>}>
    <Typography.Paragraph type="secondary">{warmup.contest.name} · {fmtDateTime(warmup.contest.startTimeIso ?? '')}（本地时间）</Typography.Paragraph>
    {warmup.remainingCapacity < 1 && <Alert type="info" message="今天没有新题空位，可自行打开热身题。" />}
    <Space wrap>{warmup.problems.map(problem => <a key={problem.identity} href={problem.url} target="_blank" rel="noreferrer">
      {platformName(problem.platform)} · {problem.title} <Tag>{problem.difficulty}</Tag>
    </a>)}</Space>
  </Card>
}
