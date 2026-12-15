import { useMemo } from 'react'
import { Button, Card, Collapse, Col, Empty, Progress, Row, Space, Tag, Typography } from 'antd'
import { ArrowRightOutlined, ReadOutlined, TrophyOutlined } from '@ant-design/icons'
import { useNavigate } from 'react-router-dom'
import type { LearningNode, LearningRoadmap } from '../../../shared/src/learning.ts'
import { LEARNING_STAGE_LABELS, LEARNING_STATE_LABELS } from '../../../shared/src/learning.ts'
import { templateTierLabel } from '../../../shared/src/templateTiers.ts'
import InlineError from './InlineError'
import PageSkeleton from './PageSkeleton'

const STATE_COLOR: Record<LearningNode['state'], string> = {
  mastered: 'success', practicing: 'processing', learning: 'cyan', ready: 'default', prerequisite: 'warning',
}

export default function LearningRoadmapPanel({ roadmap, loading, error, onRetry, query, onlyWeak, onSelect }: {
  roadmap: LearningRoadmap | null
  loading: boolean
  error: string | null
  onRetry: () => void
  query: string
  onlyWeak: boolean
  onSelect: (node: LearningNode) => void
}) {
  const nav = useNavigate()
  const categories = useMemo(() => {
    const grouped = new Map<string, { name: string; nodes: LearningNode[] }>()
    for (const node of roadmap?.nodes ?? []) {
      const category = grouped.get(node.categoryKey) ?? { name: node.categoryName, nodes: [] }
      category.nodes.push(node)
      grouped.set(node.categoryKey, category)
    }
    return [...grouped.entries()]
  }, [roadmap])
  const achievements = useMemo(() => {
    const nodes = roadmap?.nodes ?? []
    const mastered = nodes.filter(node => node.state === 'mastered')
    const tried = nodes.filter(node => node.mastery.attempts > 0)
    const badges = [
      { key: 'first', title: '迈出第一步', detail: '完成第一个知识点的实战练习', done: tried.length > 0 },
      { key: 'five', title: '五项入门', detail: '5 个知识点达到实战掌握', done: mastered.length >= 5 },
      { key: 'ten', title: '十项掌握', detail: '10 个知识点达到实战掌握', done: mastered.length >= 10 },
      { key: 'categories', title: '跨域练习', detail: '在 3 个课程分类中完成过练习', done: new Set(tried.map(node => node.categoryKey)).size >= 3 },
      { key: 'advanced', title: '挑战进阶', detail: '至少一个进阶知识点达到实战掌握', done: nodes.some(node => node.stage === 'advanced' && node.state === 'mastered') },
    ]
    return { badges, mastered: mastered.length, total: nodes.length }
  }, [roadmap])
  if (loading) return <PageSkeleton blocks={3} blockHeight={140} />
  if (error) return <InlineError message={error} hint="学习路线暂时未加载，可重试；掌握度地图仍可查看。" onRetry={onRetry} />
  if (!roadmap) return null
  const needle = query.trim().toLowerCase()
  const matches = (node: LearningNode) => (!needle || `${node.name} ${node.categoryName} ${node.outline}`.toLowerCase().includes(needle))
    && (!onlyWeak || node.mastery.attempts >= 5 && (node.mastery.evidenceGap ?? node.mastery.gap) >= 2)
  const filtered = categories.map(([key, category]) => ({
    key, name: category.name, all: category.nodes, nodes: category.nodes.filter(matches),
  })).filter(c => c.nodes.length > 0)
  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card size="small">
        <Space wrap size="large">
          <Typography.Text strong>课程知识点 {roadmap.summary.total}</Typography.Text>
          <span>实战已掌握 <b>{roadmap.summary.mastered}</b></span>
          <span>学习与练习中 <b>{roadmap.summary.practicing}</b></span>
          <span>可开始或继续 <b>{roadmap.summary.ready}</b></span>
        </Space>
        <Typography.Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0 }}>
          {roadmap.explanation}
        </Typography.Paragraph>
      </Card>

      <Card size="small" title={<Space><TrophyOutlined /><span>技能树与成就</span></Space>}>
        <Space direction="vertical" style={{ width: '100%' }} size="middle">
          <div><Typography.Text strong>实战掌握进度</Typography.Text><Progress percent={achievements.total ? Math.round(achievements.mastered / achievements.total * 100) : 0}
            format={() => `${achievements.mastered} / ${achievements.total}`} /></div>
          <Row gutter={[8, 8]}>
            {achievements.badges.map(badge => <Col key={badge.key} xs={24} sm={12} xl={8}>
              <Card size="small" style={{ height: '100%', opacity: badge.done ? 1 : 0.66 }}>
                <Space align="start"><TrophyOutlined style={{ color: badge.done ? 'var(--amber)' : 'var(--text-3)', marginTop: 4 }} />
                  <div><Typography.Text strong>{badge.title}</Typography.Text><br /><Typography.Text type="secondary">{badge.detail}</Typography.Text>
                    <div><Tag color={badge.done ? 'gold' : 'default'}>{badge.done ? '已解锁' : '未解锁'}</Tag></div></div></Space>
              </Card>
            </Col>)}
          </Row>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            技能树使用现有课程先修关系；成就按当前账号视角的真实练习证据计算，不额外保存或修改掌握度。
          </Typography.Text>
        </Space>
      </Card>

      {!needle && !onlyWeak && roadmap.recommendations.length > 0 && (
        <div>
          <Typography.Title level={5} style={{ marginTop: 0 }}>下一步学什么</Typography.Title>
          <Row gutter={[12, 12]}>
            {roadmap.recommendations.map(recommendation => {
              const node = roadmap.nodes.find(n => n.code === recommendation.code)!
              return (
                <Col key={node.code} xs={24} md={8}>
                  <Card size="small" title={node.name} style={{ height: '100%' }}>
                    <Space wrap size={4}>
                      <Tag>{node.categoryName}</Tag><Tag>{LEARNING_STAGE_LABELS[node.stage]}</Tag>
                      <Tag color={STATE_COLOR[node.state]}>{LEARNING_STATE_LABELS[node.state]}</Tag>
                    </Space>
                    <Typography.Paragraph type="secondary" style={{ marginTop: 10, minHeight: 44 }}>
                      {recommendation.reason}
                    </Typography.Paragraph>
                    <Space wrap>
                      <Button type="primary" size="small" onClick={() => onSelect(node)}>查看学习路径</Button>
                      <Button size="small" icon={<ArrowRightOutlined />} onClick={() => {
                        const course = node.templates.find(t => t.status !== 'mastered') ?? node.templates[0]
                        nav(recommendation.action === 'course' && course
                          ? `/templates?q=${encodeURIComponent(course.name)}`
                          : `/problems?tag=${encodeURIComponent(node.name)}`)
                      }}>{recommendation.action === 'course' ? '去学课程' : '去练习'}</Button>
                    </Space>
                  </Card>
                </Col>
              )
            })}
          </Row>
        </div>
      )}

      {filtered.length === 0 ? <Card><Empty description="当前筛选下没有匹配的课程知识点" /></Card> : (
        <Collapse
          defaultActiveKey={filtered.slice(0, 2).map(c => c.key)}
          items={filtered.map(category => ({
            key: category.key,
            label: <Space wrap><ReadOutlined /><b>{category.name}</b><Typography.Text type="secondary">
              实战已掌握 {category.all.filter(n => n.state === 'mastered').length} / {category.all.length}
              {category.nodes.length !== category.all.length && ` · 筛选匹配 ${category.nodes.length}`}
            </Typography.Text></Space>,
            children: <Space direction="vertical" size={12} style={{ width: '100%' }}>
              {(['foundation', 'core', 'advanced'] as const).map(stage => {
                const nodes = category.nodes.filter(n => n.stage === stage)
                if (!nodes.length) return null
                return <div key={stage}>
                  <Typography.Text strong>{LEARNING_STAGE_LABELS[stage]}</Typography.Text>
                  <Row gutter={[8, 8]} style={{ marginTop: 8 }}>
                    {nodes.map(node => <Col key={node.code} xs={24} md={12} xl={8}>
                      <button type="button" className="mastery-tag" onClick={() => onSelect(node)}
                        style={{ width: '100%', textAlign: 'start', borderLeft: `3px solid ${node.state === 'mastered' ? 'var(--green)' : node.ready ? 'var(--brand)' : 'var(--border)'}` }}>
                        <b>{node.name}</b>
                        <span className="mastery-tag-meta">{templateTierLabel(node.difficulty)} · {LEARNING_STATE_LABELS[node.state]}</span>
                        <span className="mastery-tag-meta">
                          {node.mastery.solved} 题通过 · {node.templates.filter(t => t.status === 'mastered').length}/{node.templates.length} 门课程已学
                          {node.sample === 'limited' ? ' · 样本不足' : node.sample === 'none' ? ' · 尚无通过证据' : ''}
                        </span>
                        <Progress percent={Math.round(node.mastery.level / 4 * 100)} showInfo={false} size="small" style={{ margin: 0 }} />
                      </button>
                    </Col>)}
                  </Row>
                </div>
              })}
            </Space>,
          }))}
        />
      )}
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        路线是基于现有课程的规则建议，不是经过验证的能力测评。课程标为已掌握不会直接提高实战掌握度；原有地图档位和复习调度保持各自口径。
      </Typography.Text>
    </Space>
  )
}

export function LearningPathDetails({ node, roadmap, onSelect }: {
  node: LearningNode
  roadmap: LearningRoadmap
  onSelect: (node: LearningNode) => void
}) {
  const byCode = new Map(roadmap.nodes.map(n => [n.code, n]))
  return <Card size="small" title="学习路径">
    <Space wrap size={4}>
      <Tag>{LEARNING_STAGE_LABELS[node.stage]}</Tag>
      <Tag>{templateTierLabel(node.difficulty)}</Tag>
      <Tag color={STATE_COLOR[node.state]}>{LEARNING_STATE_LABELS[node.state]}</Tag>
    </Space>
    <Typography.Paragraph style={{ marginTop: 8 }}>{node.outline}</Typography.Paragraph>
    <Typography.Text strong>建议先修</Typography.Text>
    <div style={{ marginTop: 6, marginBottom: 12 }}>
      {node.prerequisiteCodes.length ? <Space wrap size={4}>{node.prerequisiteCodes.map(code => {
        const prerequisite = byCode.get(code)!
        return <Button key={code} size="small" onClick={() => onSelect(prerequisite)}>
          {prerequisite.name}{node.missingPrerequisiteCodes.includes(code) ? ' · 待补充证据' : ' · 已具备基础'}
        </Button>
      })}</Space> : <Typography.Text type="secondary">可直接从关联课程开始。</Typography.Text>}
    </div>
    {node.nextCodes.length > 0 && <>
      <Typography.Text strong>后续可学</Typography.Text>
      <div style={{ marginTop: 6 }}><Space wrap size={4}>{node.nextCodes.map(code => {
        const next = byCode.get(code)!
        return <Button key={code} type="link" size="small" onClick={() => onSelect(next)}>{next.name}</Button>
      })}</Space></div>
    </>}
    <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 10, marginBottom: 0 }}>
      先修仅作建议，所有课程与练习始终可以打开。课程状态属于本人，练习证据随当前账号视角变化。
    </Typography.Paragraph>
  </Card>
}
