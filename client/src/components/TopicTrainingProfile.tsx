import { useEffect, useState } from 'react'
import { Alert, Card, Segmented, Space, Table, Tag, Typography } from 'antd'
import type { TopicEvidence, TrainingProfile } from '../../../shared/src/trainingProfile.ts'
import { get } from '../api'
import { fmtDateTime } from '../formatTime'
import { platformName } from '../ui'
import { topicLabel, topicMatches } from '../topicLabel'

const LABELS = { assessed: '可评估', insufficient: '难度证据不足', limited: '练习不足', untouched: '未接触' } as const

export default function TopicTrainingProfile({ endpoint, query, onlyWeak }: { endpoint: string; query: string; onlyWeak: boolean }) {
  const [data, setData] = useState<TrainingProfile | null>(null)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState<TopicEvidence['status'] | 'all'>('assessed')
  useEffect(() => {
    let active = true
    setData(null)
    setError('')
    get<TrainingProfile>(endpoint).then(value => { if (active) setData(value) })
      .catch(reason => { if (active) setError((reason as Error).message) })
    return () => { active = false }
  }, [endpoint])
  const rows = data?.topics.filter(row => (filter === 'all' || filter === row.status)
    && (!query || topicMatches(row.tag, query))
    && (!onlyWeak || (row.gap ?? 0) > 0)) ?? []
  return <Card size="small" title="专题训练证据">
    {error && <Alert type="error" message={error} showIcon />}
    {data && <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Space wrap>
        <Tag color="blue">近期估算 {data.level}</Tag>
        <Typography.Text type="secondary">已排除 {data.excluded} 道签到区间 AC 题</Typography.Text>
        {data.ratings.map(rating => <Tag key={rating.platform + ':' + rating.account} title={fmtDateTime(rating.asOf)}>
          {platformName(rating.platform)} · {rating.account} · Rating {rating.current} · {rating.complete ? '历史最高' : '已同步最高'} {rating.peak}
        </Tag>)}
      </Space>
      <Segmented value={filter} onChange={setFilter} options={[
        { value: 'assessed', label: '可评估' }, { value: 'insufficient', label: '难度证据不足' },
        { value: 'limited', label: '练习不足' }, { value: 'untouched', label: '未接触' }, { value: 'all', label: '全部' },
      ]} />
    </Space>}
    <Table<TopicEvidence> size="small" rowKey="tag" dataSource={rows} loading={!data && !error} pagination={{ pageSize: 12 }}
      scroll={{ x: 580 }} columns={[
        { title: '专题', dataIndex: 'tag', render: topicLabel }, { title: '尝试题数', dataIndex: 'attempted' },
        { title: 'AC 题数', dataIndex: 'accepted' }, { title: '有效难度样本', dataIndex: 'ratedAccepted' },
        { title: 'P75', dataIndex: 'p75', render: value => value ?? '—' },
        { title: '低于近期水平', dataIndex: 'gap', render: value => value > 0 ? value : '—' },
        { title: '样本', dataIndex: 'status', render: (value: TopicEvidence['status']) => LABELS[value] },
      ]} />
  </Card>
}
