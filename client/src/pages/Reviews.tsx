import { useCallback, useEffect, useRef, useState } from 'react'
import dayjs from 'dayjs'
import { Button, Card, Input, Modal, Popconfirm, Select, Space, Tag, Tooltip, App as AntdApp } from 'antd'
import { DeleteOutlined, EditOutlined, HistoryOutlined, ReadOutlined, SearchOutlined } from '@ant-design/icons'
import { useNavigate } from 'react-router-dom'
import PageHeader from '../components/PageHeader'
import PageSkeleton from '../components/PageSkeleton'
import EmptyState from '../components/EmptyState'
import InlineError from '../components/InlineError'
import PlatformTag from '../components/PlatformTag'
import NoteWriterModal from '../components/NoteWriterModal'
import NoteCardButton from '../components/NoteCardButton'
import ReviewHistoryDrawer from '../components/ReviewHistoryDrawer'
import ProblemStudyButton from '../components/ProblemStudyButton'
import { difficultyColor, platformName } from '../ui'
import { del, get, patch, post } from '../api'
import { useReviewFeedback } from '../useReviewFeedback'
import { dueText, feedbackMeta, feedbackTip, filterReviewItems, scheduleMeta } from '../reviewDue'
import type { ReviewItem } from '../types'
import type { PlatformId } from '../../../shared/src/index.ts'
import { platformOptionLabel, useVisiblePlatforms } from '../platformCatalog'

export default function Reviews() {
  const { message } = AntdApp.useApp()
  const nav = useNavigate()
  const [items, setItems] = useState<ReviewItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [filter, setFilter] = useState<'due' | 'all'>('due')
  const [query, setQuery] = useState('')
  const [platform, setPlatform] = useState<PlatformId | 'all'>('all')
  // 平台筛选只列已启用的平台（已停用但库里还有数据的平台保留，旧数据仍可查看）
  const filterPlatforms = useVisiblePlatforms('data')
  const [historyItem, setHistoryItem] = useState<ReviewItem | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const [editing, setEditing] = useState<ReviewItem | null>(null)
  const [noteDraft, setNoteDraft] = useState('')
  /** 笔记保存中：写作弹窗按钮进 loading，期间不允许关闭（避免半截内容落盘） */
  const [savingNote, setSavingNote] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const [urlDraft, setUrlDraft] = useState('')
  const [titleDraft, setTitleDraft] = useState('')
  const [adding, setAdding] = useState(false)

  const load = useCallback((f: 'due' | 'all') => {
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    setLoading(true)
    setLoadError(null)
    get<ReviewItem[]>(`/api/reviews${f === 'due' ? '?due=1' : ''}`, { signal: ctrl.signal })
      .then((r) => {
        if (ctrl.signal.aborted) return
        setItems(r)
        setLoadError(null)
      })
      // 失败 ≠ 没有数据：接口失败时 items 保持空，旧实现会被下面的空态渲染成
      // 「复习队列还是空的 —— 到题目管理加题」，把一次超时误导成用户自己的问题。
      // 这里落到 loadError，由 InlineError 出错误态 + 重试（重试沿用当前筛选）。
      .catch((e: Error) => {
        if (ctrl.signal.aborted) return
        setLoadError(e.message)
        message.error(e.message)
      })
      .finally(() => { if (!ctrl.signal.aborted) setLoading(false) })
  }, [message])

  useEffect(() => {
    load(filter)
    return () => { abortRef.current?.abort() }
  }, [filter, load])

  const { feedback, pending } = useReviewFeedback(() => load(filter))

  const remove = async (item: ReviewItem) => {
    try {
      await del(`/api/reviews/${item.id}`)
      message.success('已移出复习队列')
      load(filter)
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  const saveNote = async () => {
    if (!editing || savingNote) return
    setSavingNote(true)
    try {
      await patch(`/api/reviews/${editing.id}`, { note: noteDraft, noteRevision: editing.noteRevision })
      message.success('笔记已保存')
      setEditing(null)
      load(filter)
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setSavingNote(false)
    }
  }

  // 队列内所有条目的算法是同一个（同一条服务端设置），取第一条即可；
  // 空队列时回退到阶梯文案（此时按钮也不渲染，只是给默认值一个稳定来源）。
  const feedbackItems = feedbackMeta(items[0]?.scheduler)
  const dueCount = items.filter((i) => i.nextDueOn <= dayjs().format('YYYY-MM-DD')).length
  const filteredItems = filterReviewItems(items, query, platform === 'all' ? undefined : platform)
  const hasFilters = query.trim() !== '' || platform !== 'all'
  const clearFilters = () => { setQuery(''); setPlatform('all') }

  const addFromUrl = async () => {
    if (adding || !urlDraft.trim()) return
    setAdding(true)
    try {
      const result = await post<{ alreadyInQueue: boolean; nextDueOn: string; title: string }>('/api/reviews/from-url', {
        url: urlDraft.trim(), title: titleDraft.trim(),
      })
      message.success(`「${result.title}」${result.alreadyInQueue ? '已在复习库' : '已加入复习库'}，下次到期 ${result.nextDueOn}`)
      setAddOpen(false)
      setUrlDraft('')
      setTitleDraft('')
      clearFilters()
      setFilter('all')
      load('all')
    } catch (error) { message.error((error as Error).message) }
    finally { setAdding(false) }
  }

  return (
    <div>
      <PageHeader
        title="复习库"
        description="AC 不等于从此记住 —— 间隔复习把短暂理解变成稳定能力"
        extra={
          <Space>
            <Button type="primary" onClick={() => setAddOpen(true)}>通过链接添加</Button>
            <Button type={filter === 'due' ? 'primary' : 'default'} onClick={() => setFilter('due')}>
              到期复习{dueCount > 0 ? ` · ${dueCount}` : ''}
            </Button>
            <Button type={filter === 'all' ? 'primary' : 'default'} onClick={() => setFilter('all')}>
              全部队列
            </Button>
          </Space>
        }
      />

      {(items.length > 0 || hasFilters) && (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, marginBottom: 16 }}>
          <Input value={query} onChange={event => setQuery(event.target.value)} allowClear prefix={<SearchOutlined />}
            placeholder="搜索题号、题名、知识点或笔记" aria-label="搜索复习队列"
            style={{ flex: '1 1 260px', maxWidth: 420 }} />
          <Select<PlatformId | 'all'> value={platform} onChange={setPlatform} aria-label="筛选复习平台" style={{ width: 160 }}
            options={[{ value: 'all', label: '全部平台' }, ...filterPlatforms.map(p => ({ value: p.id, label: platformOptionLabel(p) }))]} />
          {hasFilters && <Button type="link" onClick={clearFilters}>清除筛选</Button>}
          <span className="muted-note" role="status">显示 {filteredItems.length} / {items.length} 道</span>
        </div>
      )}

      {/* 首屏骨架：复习库是「一列复习卡」的列表页（没有统计带），用表格行占位贴近真实首屏。
          只在「还没有任何一行可显示」时占位：本页每次反馈 / 移除 / 存笔记都会重拉列表，
          若 loading 就整页退回骨架，点一下按钮全页闪一次。与 Problems / Contests 同款判断。 */}
      {loading && items.length === 0 ? (
        <PageSkeleton stats={false} table rows={4} />
      ) : loadError ? (
        /* 失败 ≠ 空态：接口失败时给可重试的错误态，而不是「复习队列还是空的」 */
        <InlineError
          message={loadError}
          hint="这块本来显示的是你的复习队列（到期时间、间隔档位与笔记），重试即按当前筛选重新拉取"
          onRetry={() => load(filter)}
          retrying={loading}
        />
      ) : hasFilters && filteredItems.length === 0 ? (
        <Card><EmptyState title="没有匹配的复习题" description="筛选仅作用于当前队列，可清除条件，或切换到全部队列查看。"
          actions={[
            { label: '清除筛选', type: 'primary', onClick: clearFilters },
            ...(filter === 'due' ? [{ label: '查看全部队列', type: 'default' as const, onClick: () => setFilter('all') }] : []),
          ]} /></Card>
      ) : items.length === 0 ? (
        <Card>
          {/* description 只解释「为什么是空的」，出路给成真按钮：去题目管理加题 / 切到另一个筛选 */}
          {filter === 'due' ? (
            <EmptyState
              title="暂无到期的复习"
              // 空态时 items 为空、读不到 scheduler：不写死某种算法的具体档位，
              // 否则切到 FSRS 后空态仍在念「3/7/14/30/60」的阶梯，与实际排期口径对不上
              description="复习项按各自的间隔排期，今天没有到期的说明都还没到该复习的那天；可以切到「全部队列」看待复习的题与具体间隔。"
              actions={[
                { label: '去题目管理加题', type: 'primary', onClick: () => nav('/problems') },
                { label: '查看全部队列', type: 'default', onClick: () => setFilter('all') },
              ]}
            />
          ) : (
            <EmptyState
              title="复习队列还是空的"
              description="复习队列靠手动加入：在题目管理里把错题和值得重做的题加进来，或到今日训练把推荐题加入复习。"
              actions={[
                { label: '去题目管理', type: 'primary', onClick: () => nav('/problems') },
                { label: '去看今日训练', type: 'default', onClick: () => nav('/today') },
              ]}
            />
          )}
        </Card>
      ) : (
        /* 卡片列表显式单列：列向 flex（任何断点下都不会被挤成多列或撑出横向滚动），
           gap 给出相邻复习卡之间的间距 —— 此前是默认块级堆叠、卡片紧贴无间距 */
        <div className="review-list" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {filteredItems.map((item) => {
            const due = dueText(item)
            return (
              <Card
                key={item.id}
                size="small"
                className="review-item"
                // ≤768px：卡片内「内容 | 操作」这一行转纵向，操作组整体下沉到内容下方
                // （@media(max-width:720px) 的老规则只覆盖 ≤720，这里用同一 class 统一到 768）
                classNames={{ body: 'card-actions-row' }}
              >
                <div className="review-item-main">
                  <div className="today-problem-head">
                    <PlatformTag id={item.platform} />
                    {item.difficulty != null && (
                      <span className="rating-pill mono" style={{ color: difficultyColor(item.difficulty) }}>
                        {item.difficulty}
                      </span>
                    )}
                    <Tooltip
                      title={`${scheduleMeta(item)} · 已复习 ${item.reviewCount} 次${
                        item.lapseCount > 0 ? `（其中 ${item.lapseCount} 次判为困难）` : ''
                      }`}
                    >
                      <Tag className="dot-tag" color={due.overdue ? 'error' : due.due ? 'processing' : 'default'}>
                        {due.text}
                      </Tag>
                    </Tooltip>
                  </div>
                  {item.url ? (
                    <a className="today-problem-title" href={item.url} target="_blank" rel="noreferrer">
                      [{item.problemKey}] {item.title} ↗
                    </a>
                  ) : (
                    <span className="today-problem-title">
                      [{item.problemKey}] {item.title}
                    </span>
                  )}
                  <ProblemStudyButton platform={item.platform} problemKey={item.problemKey} />
                  {/* 笔记入口：点击弹出笔记查看卡片（仿赛事中心弹窗），卡片内可直接进入编辑 */}
                  {item.note && (
                    <NoteCardButton
                      kind="review"
                      subject={`[${item.problemKey}] ${item.title}`}
                      text={item.note}
                      meta={(
                        <>
                          <span>{platformName(item.platform)}</span>
                          <span>{due.text}</span>
                          <span>{scheduleMeta(item)}</span>
                          {item.reviewCount > 0 && <span>已复习 {item.reviewCount} 次</span>}
                        </>
                      )}
                      onEdit={() => {
                        setEditing(item)
                        setNoteDraft(item.note ?? '')
                      }}
                    />
                  )}
                </div>
                <div className="review-item-actions">
                  {/* ≤768px：反馈 / 编辑 / 移除按钮行由横排转竖排下沉，避免窄屏被压成两行截断 */}
                  <Space size={6} wrap className="card-actions-row">
                    {feedbackItems.map((f) => (
                      <Tooltip key={f.key} title={feedbackTip(item, f)}>
                        <Button
                          size="small"
                          type={f.key === 'ok' ? 'primary' : 'default'}
                          danger={f.danger}
                          loading={pending === item.id}
                          disabled={pending !== null && pending !== item.id}
                          onClick={() => feedback(item, f.key)}
                        >
                          {f.label}
                        </Button>
                      </Tooltip>
                    ))}
                    <Button size="small" icon={<HistoryOutlined />} onClick={() => setHistoryItem(item)}>记录</Button>
                    <Button
                      size="small"
                      type="text"
                      icon={<EditOutlined />}
                      title="编辑笔记"
                      onClick={() => {
                        setEditing(item)
                        setNoteDraft(item.note ?? '')
                      }}
                    />
                    <Popconfirm title="移出复习队列？" okText="移除" cancelText="取消" onConfirm={() => remove(item)}>
                      <Tooltip title="移出队列">
                        <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label="移出队列" />
                      </Tooltip>
                    </Popconfirm>
                  </Space>
                </div>
              </Card>
            )
          })}
          <p className="muted-note" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <ReadOutlined /> 反馈节奏：困难 → 退回两档；掌握 → 进入下一档间隔（3/7/14/30/60/120/240/480 天）；轻松 → 跳进两档。
          </p>
        </div>
      )}

      <ReviewHistoryDrawer key={historyItem?.id ?? 'closed'} item={historyItem} onClose={() => setHistoryItem(null)} />

      <Modal title="通过题目链接加入复习库" open={addOpen} onCancel={() => { if (!adding) setAddOpen(false) }}
        onOk={addFromUrl} okText="加入复习库" cancelText="取消" confirmLoading={adding}
        okButtonProps={{ disabled: !urlDraft.trim() }} closable={!adding} maskClosable={!adding}>
        <p>支持洛谷、Codeforces（含 Gym）、AtCoder、代码源、牛客、力扣、计蒜客、QOJ，以及对应的 VJudge 链接。</p>
        <label htmlFor="review-url">题目链接</label>
        <Input id="review-url" autoFocus value={urlDraft} onChange={e => setUrlDraft(e.target.value)}
          disabled={adding} maxLength={2048} placeholder="https://www.luogu.com.cn/problem/P1001" style={{ margin: '8px 0 16px' }} />
        <label htmlFor="review-title">题目标题（可选）</label>
        <Input id="review-title" value={titleDraft} onChange={e => setTitleDraft(e.target.value)} disabled={adding}
          maxLength={300} placeholder="已有题目保留原信息；新题留空时显示题号" style={{ marginTop: 8 }} />
        <p className="muted-note">只添加复习题，不生成提交或 AC 记录。新题不会自动抓取题面；加入后可在全部队列中查看。</p>
      </Modal>

      {/* 复习笔记写作：与模板库「全屏三栏写作」同一套外壳（issue #52 后续反馈）。
          key 换条目时重挂：草稿与编辑器状态跟着条目走，不会串到下一道题 */}
      {editing && (
        <NoteWriterModal
          key={editing.id}
          kind="review"
          subject={`[${editing.problemKey}] ${editing.title}`}
          value={noteDraft}
          onChange={setNoteDraft}
          saving={savingNote}
          onSave={saveNote}
          onClose={() => setEditing(null)}
          maxLength={20000}
          placeholder="关键观察、易错点、下次复习先看什么……（Markdown 语法，可直接粘贴 / 拖入截图）"
          meta={(
            <>
              <span>{platformName(editing.platform)}</span>
              {editing.difficulty != null && <span>难度 {editing.difficulty}</span>}
              <span>{dueText(editing).text}</span>
              <span>{scheduleMeta(editing)}</span>
              {editing.reviewCount > 0 && <span>已复习 {editing.reviewCount} 次</span>}
              {editing.tags.length > 0 && <span>{editing.tags.slice(0, 4).join(' / ')}</span>}
            </>
          )}
          context={(
            <div className="note-writer-context">
              <p className="note-writer-context-lead">
                这道题下次到期 <b>{editing.nextDueOn}</b>
                {editing.lastReviewedAt ? `，上次复习 ${dayjs(editing.lastReviewedAt).format('YYYY-MM-DD')}` : '，还没有复习记录'}
                。
              </p>
              <ul className="note-writer-side-tips">
                <li>先写「关键观察」：一句话说清这题为什么想到这个做法。</li>
                <li>再写「易错点」：上次错在哪、边界条件是什么，下次复习先看这段。</li>
                <li>代码块用三反引号 cpp 包裹，预览里会高亮；截图直接粘贴上传。</li>
              </ul>
              <p className="note-writer-context-foot">
                反馈节奏：困难 → 退回两档；掌握 → 进入下一档间隔（3/7/14/30/60/120/240/480 天）；轻松 → 跳进两档。
              </p>
            </div>
          )}
        />
      )}
    </div>
  )
}
