import { useEffect, useState } from 'react'
import { Alert, Col, Form, InputNumber, Modal, Row, Select, Space } from 'antd'
import type { TrainingPreferences } from '../../../shared/src/trainingProfile.ts'
import { api } from '../api'

type Fields = { mode: 'off' | 'range' | 'below'; min?: number; max?: number; gap?: number; weekdayLimits: number[]; weeklyTarget?: number; tagShare: number;
  recommendationRange?: { min?: number; max?: number } };
const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

export default function TrainingPreferencesModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [form] = Form.useForm<Fields>()
  const mode = Form.useWatch('mode', form)
  const [error, setError] = useState('')
  const [ready, setReady] = useState(false)
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let active = true
    api<{ preferences: TrainingPreferences }>('/api/stats/training-profile').then(({ preferences }) => {
      if (!active) return
      form.setFieldsValue({ ...preferences, ...preferences.exclusion })
      setReady(true)
    }).catch(reason => { if (active) setError((reason as Error).message) })
    return () => { active = false }
  }, [form])
  return <Modal open title="训练设置" onCancel={onClose} okText="保存" cancelText="取消" confirmLoading={saving}
    okButtonProps={{ disabled: !ready }} onOk={async () => {
      const value = await form.validateFields().catch(() => null)
      if (!value) return
      const exclusion = value.mode === 'range' ? { mode: value.mode, min: value.min, max: value.max }
        : value.mode === 'below' ? { mode: value.mode, gap: value.gap } : { mode: 'off' }
      setSaving(true)
      try {
        const range = value.recommendationRange
        const recommendationRange = range?.min != null || range?.max != null ? range : undefined
        await api('/api/stats/training-preferences', { method: 'PUT', body: JSON.stringify({ exclusion, weekdayLimits: value.weekdayLimits, weeklyTarget: value.weeklyTarget, tagShare: value.tagShare, recommendationRange }) })
        onSaved()
        onClose()
      } catch (reason) { setError((reason as Error).message) }
      finally { setSaving(false) }
    }}>
    {error && <Alert type="error" showIcon message={error} />}
    <Form form={form} layout="vertical" disabled={!ready}>
      <Form.Item name="mode" label="能力评估中的签到题" rules={[{ required: true }]}>
        <Select options={[{ value: 'off', label: '统计全部难度' }, { value: 'range', label: '排除指定难度区间' }, { value: 'below', label: '按与近期实力的差距排除' }]} />
      </Form.Item>
      {mode === 'range' && <Space>
        <Form.Item name="min" label="排除下限" rules={[{ required: true }]}><InputNumber min={0} max={4000} precision={0} /></Form.Item>
        <Form.Item name="max" label="排除上限" rules={[{ required: true }]}><InputNumber min={0} max={4000} precision={0} /></Form.Item>
      </Space>}
      {mode === 'below' && <Form.Item name="gap" label="低于近期实力多少分" rules={[{ required: true }]}><InputNumber min={0} max={3500} precision={0} /></Form.Item>}
      <Form.Item label="共用推荐区间" extra="两项留空使用自动区间。进行中的目标阶段优先采用该阶段已确认的区间。">
        <Space wrap>
          <Form.Item name={['recommendationRange', 'min']} label="推荐下限"><InputNumber min={0} max={4000} precision={0} /></Form.Item>
          <Form.Item name={['recommendationRange', 'max']} label="推荐上限"><InputNumber min={0} max={4000} precision={0} /></Form.Item>
        </Space>
      </Form.Item>
      <Form.Item name="tagShare" label="单标签最多占题单的百分比" rules={[{ required: true }]}><InputNumber min={5} max={100} precision={0} addonAfter="%" /></Form.Item>
      <Form.Item name="weeklyTarget" label="每周新题目标上限" extra="留空时不设全局周上限；新生成和顺延的练习会遵守此上限。">
        <InputNumber min={1} max={50} precision={0} placeholder="不设上限" />
      </Form.Item>
      <Form.Item label="每周各日新题上限" extra="填 0 表示固定休息日">
        <Row gutter={[8, 8]}>
          {[1, 2, 3, 4, 5, 6, 0].map(day => <Col key={day} xs={12} sm={6}>
            <Form.Item name={['weekdayLimits', day]} label={WEEK[day]} rules={[{ required: true }]}>
              <InputNumber min={0} max={20} precision={0} />
            </Form.Item>
          </Col>)}
        </Row>
      </Form.Item>
    </Form>
  </Modal>
}
