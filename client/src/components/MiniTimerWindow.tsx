import { useEffect, useState } from 'react'
import { Button, Space, Typography } from 'antd'
import { ClockCircleOutlined } from '@ant-design/icons'

export default function MiniTimerWindow() {
  const deadline = Number(new URLSearchParams(window.location.search).get('deadline'))
  const [now, setNow] = useState(Date.now())
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 250); return () => window.clearInterval(timer) }, [])
  const remaining = Math.max(0, deadline - now)
  const formatted = [Math.floor(remaining / 3_600_000), Math.floor(remaining / 60_000) % 60, Math.floor(remaining / 1000) % 60]
    .map(value => String(value).padStart(2, '0')).join(':')
  return <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 12, background: 'var(--surface-1)' }}>
    <Space direction="vertical" align="center" size={6}>
      <Typography.Text type="secondary"><ClockCircleOutlined /> ICPC Workbench 训练计时</Typography.Text>
      <Typography.Text strong style={{ fontSize: 38, lineHeight: 1.1, fontVariantNumeric: 'tabular-nums', color: remaining ? 'var(--text-1)' : 'var(--red)' }}>{formatted}</Typography.Text>
      <Typography.Text type="secondary">{remaining ? '窗口置顶，关闭此窗不会影响训练' : '计时结束'}</Typography.Text>
      <Button size="small" onClick={() => window.close()}>关闭小窗</Button>
    </Space>
  </div>
}
