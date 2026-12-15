import { useState } from 'react'
import { Alert, Button, Input, List, Modal, Space, Typography } from 'antd'
import { api, post } from '../api'

interface Preview {
  moves: Array<{ id: number; title: string; from: string; to: string }>;
  extensions: Array<{ planId: number; endDate: string }>;
  revision: string;
}

export default function DayAvailability({ date, reason, onChanged }: { date: string; reason: string | undefined; onChanged: () => void }) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const blocked = reason === undefined
  const endpoint = '/api/checkins/availability/' + date

  async function apply() {
    setBusy(true)
    setError('')
    try {
      const payload = { blocked, reason: text }
      if (!preview) {
        setPreview(await post<Preview>(endpoint + '/preview', payload))
      } else {
        await api(endpoint, { method: 'PUT', body: JSON.stringify({ ...payload, revision: preview.revision }) })
        setOpen(false)
        onChanged()
      }
    } catch (failure) { setError((failure as Error).message); setPreview(null) }
    finally { setBusy(false) }
  }

  return <Space wrap style={{ marginBottom: 10 }}>
    {!blocked && <Typography.Text type="secondary">当天不排新题{reason ? ' · ' + reason : ''}</Typography.Text>}
    <Button size="small" disabled={date < localDate()} onClick={() => {
      setText(reason ?? ''); setPreview(null); setError(''); setOpen(true)
    }}>{blocked ? '当天不排新题' : '恢复当天容量'}</Button>
    <Modal open={open} title={date + (blocked ? ' · 当天不排新题' : ' · 恢复当天容量')}
      okText={preview ? '确认保存' : '预览'} cancelText="取消" confirmLoading={busy} onCancel={() => setOpen(false)} onOk={() => void apply()}>
      {blocked ? <Input.TextArea value={text} maxLength={300} placeholder="填写事由（可选）"
        onChange={event => { setText(event.target.value); setPreview(null) }} /> : <p>恢复当天的新题容量。已顺延的任务保留当前日期。</p>}
      {error && <Alert type="error" showIcon message={error} />}
      {preview && <>
        <p>{preview.moves.length ? `将顺延 ${preview.moves.length} 道练习，延长 ${preview.extensions.length} 份计划` : '本次没有任务需要顺延'}</p>
        <div style={{ maxHeight: 260, overflow: 'auto' }}>
          <List dataSource={preview.moves} renderItem={move => <List.Item key={move.id}>{move.title} → {move.to}</List.Item>} />
        </div>
      </>}
    </Modal>
  </Space>
}

function localDate() {
  const now = new Date()
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-')
}
