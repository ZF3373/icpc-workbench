import { useCallback, useEffect, useState } from 'react'
import { App, Button, Input, List, Modal, Space, Tooltip } from 'antd'
import { EyeInvisibleOutlined, StopOutlined } from '@ant-design/icons'
import type { PlatformId } from '../../../shared/src/index.ts'
import { api, get, post } from '../api'

type Exclusion = { identity: string; platform: string | null; problemKey: string | null; title: string | null; reason: string; createdAt: string }

export function ProblemExcludeButton({ platform, problemKey, title, onChanged }: { platform: PlatformId; problemKey: string; title: string; onChanged: () => void }) {
  const [reason, setReason] = useState('')
  const { modal, message } = App.useApp()
  return <Tooltip title="将此题从后续推荐中屏蔽，提交、笔记和题库数据会保留">
    <Button size="small" type="text" icon={<StopOutlined />} aria-label="不再推荐此题" onClick={() => modal.confirm({
      title: '不再推荐这道题？', content: <div><p>「{title}」会从今后的训练推荐中排除。可在屏蔽列表中恢复。</p>
        <Input.TextArea maxLength={300} value={reason} placeholder="屏蔽原因（可选）" onChange={event => setReason(event.target.value)} /></div>, okText: '屏蔽', cancelText: '取消',
      onOk: async () => {
        try { await post('/api/training/exclusions', { platform, problemKey, reason }); setReason(''); message.success('已加入不再推荐列表'); onChanged() }
        catch (error) { message.error((error as Error).message); throw error }
      },
    })} />
  </Tooltip>
}

export default function TrainingExclusions() {
  const [open, setOpen] = useState(false)
  const [rows, setRows] = useState<Exclusion[]>([])
  const { message } = App.useApp()
  const refresh = useCallback(async () => {
    try { setRows((await get<{ exclusions: Exclusion[] }>('/api/training/exclusions')).exclusions) }
    catch (error) { message.error((error as Error).message) }
  }, [message])
  useEffect(() => { if (open) void refresh() }, [open, refresh])
  async function restore(identity: string) {
    try {
      await api('/api/training/exclusions', { method: 'DELETE', body: JSON.stringify({ identity }) })
      setRows(current => current.filter(row => row.identity !== identity))
      message.success('已恢复到推荐候选')
    } catch (error) { message.error((error as Error).message) }
  }
  return <>
    <Button size="small" icon={<EyeInvisibleOutlined />} onClick={() => setOpen(true)}>不再推荐列表</Button>
    <Modal open={open} title="不再推荐的题目" footer={null} onCancel={() => setOpen(false)} width={620}>
      <List locale={{ emptyText: '目前没有屏蔽题目' }} dataSource={rows} renderItem={row => <List.Item actions={[
        <Button key="restore" size="small" onClick={() => void restore(row.identity)}>恢复推荐</Button>,
      ]}>
        <List.Item.Meta title={<Space>{row.platform ?? row.identity.split(':')[0]} · {row.problemKey ?? row.identity.split(':').slice(1).join(':')}</Space>}
          description={<>{row.title ?? '题目已不在当前题库'}{row.reason ? ` · ${row.reason}` : ''}</>} />
      </List.Item>} />
    </Modal>
  </>
}
