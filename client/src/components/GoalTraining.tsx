import { useEffect, useState } from 'react'
import { Alert, Button, DatePicker, Form, InputNumber, List, Modal, Select, Space, Tag, Typography } from 'antd'
import dayjs, { type Dayjs } from 'dayjs'
import type { TrainingProfile } from '../../../shared/src/trainingProfile.ts'
import { get, post } from '../api'
import { platformName } from '../ui'
import { topicLabel } from '../topicLabel'

type Seed = { target: number; weekly: number; platform?: string; account?: string; previousId?: number };
type Fields = { target: number; weekly: number; startDate: Dayjs; min?: number; max?: number; accountIndex?: number };
interface Preview { initial: number; stages: number[]; index: number; stageTarget: number; min: number; max: number; wanted: number; missing: number;
  focus: string[]; revision: string; reused?: boolean; existingPlanId?: number | null; plan: { startDate: string; tasks: Array<{ title: string; date: string; url: string }> } }

export function GoalTrainingModal({ onClose, onCreated, seed }: { onClose: () => void; onCreated: (planId: number) => void; seed?: Seed }) {
  const [form] = Form.useForm<Fields>()
  const [profile, setProfile] = useState<TrainingProfile | null>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let active = true
    get<TrainingProfile>('/api/stats/training-profile').then(data => {
      if (!active) return
      setProfile(data)
      form.setFieldsValue({ target: seed?.target ?? Math.min(3500, Math.ceil((data.level + 150) / 50) * 50), weekly: seed?.weekly ?? data.preferences.weeklyTarget ?? 10,
        startDate: dayjs(), accountIndex: seed?.platform ? data.ratings.findIndex(r => r.platform === seed.platform && r.account === seed.account) : -1 })
    }).catch(failure => { if (active) setError((failure as Error).message) })
    return () => { active = false }
  }, [form, seed])

  async function submit() {
    const value = await form.validateFields().catch(() => null)
    if (!value || !profile) return
    const account = profile.ratings[value.accountIndex ?? -1]
    const input = {
      target: value.target, weekly: value.weekly, startDate: value.startDate.format('YYYY-MM-DD'),
      min: value.min ?? undefined, max: value.max ?? undefined, platform: seed?.platform ?? account?.platform, account: seed?.account ?? account?.account,
      previousId: seed?.previousId,
    }
    setBusy(true)
    setError('')
    try {
      if (!preview) {
        setPreview(await post<Preview>('/api/plans/goal/preview', input))
      } else {
        const { planId } = await post<{ planId: number }>('/api/plans/goal/confirm', { ...input, revision: preview.revision })
        onCreated(planId)
      }
    } catch (failure) { setPreview(null); setError((failure as Error).message) }
    finally { setBusy(false) }
  }

  return <Modal open title="按目标规划" onCancel={onClose} cancelText="取消" okText={preview ? '确认当前阶段' : '预览'}
    confirmLoading={busy} okButtonProps={{ disabled: !profile || (preview !== null && !preview.plan.tasks.length) }} onOk={() => void submit()}>
    <Form form={form} layout="vertical" disabled={!profile || busy} onValuesChange={() => setPreview(null)}>
      <Space wrap align="start">
        <Form.Item label="目标分" name="target" rules={[{ required: true }]}><InputNumber min={800} max={3500} precision={0} disabled={!!seed} /></Form.Item>
        <Form.Item label="每周新题量" name="weekly" rules={[{ required: true }]}><InputNumber min={1} max={50} precision={0} /></Form.Item>
        <Form.Item label="开始日期" name="startDate" rules={[{ required: true }]}><DatePicker disabledDate={value => value.isBefore(dayjs(), 'day')} /></Form.Item>
      </Space>
      <Form.Item label="训练证据范围" name="accountIndex">
        <Select disabled={!!seed} options={[{ value: -1, label: '全部账号' }, ...(profile?.ratings ?? []).map((row, index) =>
          ({ value: index, label: platformName(row.platform) + ' · ' + row.account + ' · ' + row.current }))]} />
      </Form.Item>
      <Space wrap>
        <Form.Item label="难度下限（可选）" name="min"><InputNumber min={0} max={4000} precision={0} /></Form.Item>
        <Form.Item label="难度上限（可选）" name="max"><InputNumber min={0} max={4000} precision={0} /></Form.Item>
      </Space>
    </Form>
    {!!profile?.ratings.length && <div style={{ margin: '8px 0 16px' }}>
      <Typography.Text strong>已同步参赛 Rating</Typography.Text>
      <List size="small" dataSource={profile.ratings} renderItem={row => <List.Item>
        <span>{platformName(row.platform)} · {row.account}</span>
        <span>最新记录 {row.current} · 同步记录峰值 {row.peak} · {row.complete === null ? '历史完整度未知' : row.complete ? '历史回溯完成' : '历史回溯未完成'}</span>
      </List.Item>} />
      <Typography.Text type="secondary">峰值与完整度依据本机已同步的参赛记录；未回溯完整时，峰值不代表账号生涯最高分。</Typography.Text>
    </div>}
    {error && <Alert type="error" message={error} showIcon />}
    {preview && <>
      <p>{preview.initial} → {preview.stages.join(' → ')} · 第 {preview.index + 1} 阶段 · 建议 {preview.min}–{preview.max}</p>
      {preview.reused && <Alert type="info" showIcon message="已复用此参数对应的阶段快照，题目和日期保持原样" description={preview.existingPlanId ? `该阶段已存在于计划 ${preview.existingPlanId}，再次确认不会重复创建。` : undefined} />}
      <Space wrap>{preview.focus.map(t => <Tag key={t}>{topicLabel(t)}</Tag>)}</Space>
      <p>计划从 {preview.plan.startDate} 开始，已排 {preview.plan.tasks.length} / {preview.wanted} 道</p>
      {!!preview.missing && <Alert type="warning" showIcon message={`当前难度、标签上限或日历容量还差 ${preview.missing} 道，可调整参数重新预览。`} />}
      <div style={{ maxHeight: 240, overflowY: 'auto' }}>
        <List dataSource={preview.plan.tasks} renderItem={p => <List.Item>{p.date} · <a href={p.url} target="_blank" rel="noreferrer">{p.title}</a></List.Item>} />
      </div>
    </>}
  </Modal>
}

type Progress = Seed & { total: number; accepted: number; percentage: number; ready: boolean; hasNext: boolean };

export function GoalTrainingProgress({ planId, onNext }: { planId: number; onNext: (seed: Seed) => void }) {
  const [value, setValue] = useState<Progress | null>(null)
  useEffect(() => {
    let active = true
    get<Progress>(`/api/plans/${planId}/goal`).then(progress => { if (active) setValue(progress) }).catch(() => { if (active) setValue(null) })
    return () => { active = false }
  }, [planId])
  return value && <Alert style={{ marginBottom: 12 }} showIcon type={value.ready ? 'success' : 'info'}
    message={`有效通过 ${value.accepted} / ${value.total} 道（${value.percentage}%） · ${value.ready ? '已达到升档建议' : '达到 10 道样本且通过率 70% 后建议升档'}`}
    action={value.hasNext && <Button size="small" onClick={() => onNext({ ...value, previousId: planId })}>规划下一阶段</Button>} />
}
