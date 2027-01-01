import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Drawer,
  Dropdown,
  Form,
  Input,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Spin,
  Tag,
  Tooltip,
} from 'antd'
import {
  ArrowDownOutlined,
  ArrowUpOutlined,
  BulbOutlined,
  ClearOutlined,
  DownloadOutlined,
  DeleteOutlined,
  DownOutlined,
  EditOutlined,
  ExperimentOutlined,
  HolderOutlined,
  MergeCellsOutlined,
  PlusOutlined,
  SortAscendingOutlined,
  TagsOutlined,
  UndoOutlined,
} from '@ant-design/icons'
import dayjs from 'dayjs'
import type { PlatformId } from '../../../shared/src/index.ts'
import PageHeader from '../components/PageHeader'
import ProblemStudyButton from '../components/ProblemStudyButton'
import TargetQueue from '../components/TargetQueue'
import PlatformTag from '../components/PlatformTag'
import Markdown from '../components/Markdown'
import CardSkeleton from '../components/CardSkeleton'
import EmptyState from '../components/EmptyState'
import InlineError from '../components/InlineError'
import { del, get, patch, post } from '../api'
import { fmtDateTime } from '../formatTime.ts'
import { difficultyColor } from '../ui'
import { mergeSuggestedOrder } from '../listOrder'
import { moveListCard, swapListCard } from '../listCardOrder'
import { saveTextAsFile } from '../download'
import { platformVjudgeOjOf, useVisiblePlatforms } from '../platformCatalog'
import { platformName } from '../uiPlatform'

/**
 * 题单整理（issue #4）：导入平台题单（粘贴文本自动识别题号/链接），
 * 按知识点分类（题库 tags 规则 / AI / 手动），AI 读取题单内容给练习建议。
 */

interface ListItemRow {
  id: number
  title: string
  source_url: string | null
  created_at: string
  item_count: number
  category_count: number
  solved_count: number
  /** 卡片展示顺序（服务端 problem_lists.position，GET /api/lists 已按它升序返回） */
  position: number
}

interface ListItem {
  id: number
  platform: string
  problem_key: string
  title: string | null
  url: string | null
  category: string
  position: number
  difficulty: number | null
  tags: string[]
  solved: boolean
}

interface ListDetail {
  id: number
  title: string
  source_url: string | null
  created_at: string
  aiSuggestion: string | null
  aiSuggestionAt: string | null
  /** AI 建议的练习顺序（条目 id 数组）；null = 未生成或本次建议没带可执行顺序 */
  aiSuggestionOrder: number[] | null
  items: ListItem[]
}

/** ListRow 的 props：全部为可浅比较的原始值/稳定引用，memo 才能命中 */
interface ListRowProps {
  it: ListItem
  /** 全局 position 首位/末位（跨分组）：上移/下移按钮据此禁用 */
  isFirst: boolean
  isLast: boolean
  isDragging: boolean
  isDropTarget: boolean
  isJustDropped: boolean
  categoryOptions: string[]
  onDragHandleDown: (e: ReactMouseEvent, id: number) => void
  onRowDragEnter: (e: ReactMouseEvent, id: number) => void
  onMove: (id: number, delta: -1 | 1) => void
  onChangeCategory: (id: number, category: string) => void
  onRemove: (id: number) => void
}

/**
 * 题单详情的单行题目（分组视图与顺序视图共用）。
 * memo 化的动机：题单可到几百题，弹窗开关、重命名输入等任意父级状态变化
 * 都会让内联 renderRow 全量重建所有行；拆成组件后仅 props 变化的行重渲染
 * （拖拽时通常只有拖动行与落点行两个）。行为与原内联实现逐项一致。
 */
const ListRow = memo(function ListRow({
  it,
  isFirst,
  isLast,
  isDragging,
  isDropTarget,
  isJustDropped,
  categoryOptions,
  onDragHandleDown,
  onRowDragEnter,
  onMove,
  onChangeCategory,
  onRemove,
}: ListRowProps) {
  const link = it.url
  // 无题名（或历史数据里解析残留的 "https://" 假题名）时直接显示题号，
  // 此时旁边不再重复展示小字题号
  const rawTitle = it.title?.trim()
  const hasTitle = !!rawTitle && !/^https?:\/\//i.test(rawTitle)
  const name = hasTitle ? rawTitle : it.problem_key
  const rowClass = [
    'list-item-row',
    isDragging ? 'is-dragging' : '',
    isDropTarget ? 'is-drop-target' : '',
    isJustDropped ? 'is-just-dropped' : '',
  ]
    .filter(Boolean)
    .join(' ')
  return (
    <div
      className={rowClass}
      // 行内不再写临时高亮：拖拽态交给上面的 class（.is-dragging 也是 opacity，
      // 所以拖起时让出内联 opacity，否则已 AC 行的 0.55 会盖掉 .is-dragging）
      style={isDragging ? undefined : { opacity: it.solved ? 0.55 : 1 }}
      onMouseEnter={(e) => onRowDragEnter(e, it.id)}
      onMouseMove={(e) => onRowDragEnter(e, it.id)}
    >
      <Space size={8} wrap style={{ flex: 1 }}>
        <span className="list-item-reorder">
          <Tooltip title="拖拽排序">
            <span className="drag-handle" onMouseDown={(e) => onDragHandleDown(e, it.id)}>
              <HolderOutlined />
            </span>
          </Tooltip>
          <Tooltip title="上移">
            <Button
              type="text"
              size="small"
              className="reorder-btn"
              icon={<ArrowUpOutlined />}
              disabled={isFirst}
              onClick={() => onMove(it.id, -1)}
              aria-label="上移该题"
            />
          </Tooltip>
          <Tooltip title="下移">
            <Button
              type="text"
              size="small"
              className="reorder-btn"
              icon={<ArrowDownOutlined />}
              disabled={isLast}
              onClick={() => onMove(it.id, 1)}
              aria-label="下移该题"
            />
          </Tooltip>
        </span>
        <PlatformTag id={it.platform as PlatformId} />
        <ProblemStudyButton platform={it.platform as PlatformId} problemKey={it.problem_key} />
        {link ? (
          <a href={link} target="_blank" rel="noreferrer">
            <b>{name}</b>
          </a>
        ) : (
          <b>{name}</b>
        )}
        {hasTitle && rawTitle !== it.problem_key && (
          <span className="mono" style={{ fontSize: 12, color: 'var(--text-3)' }}>
            {it.problem_key}
          </span>
        )}
        {it.difficulty !== null && (
          <span className="mono" style={{ fontSize: 12, color: difficultyColor(it.difficulty) }}>
            {it.difficulty}
          </span>
        )}
        {it.solved && <Tag color="success">已AC</Tag>}
      </Space>
      <Space size={4}>
        <Select
          size="small"
          style={{ minWidth: 110 }}
          value={it.category}
          showSearch
          onChange={(v) => onChangeCategory(it.id, v)}
          options={categoryOptions.map((c) => ({ value: c, label: c }))}
        />
        <Popconfirm title="移除该题" okText="移除" cancelText="取消" onConfirm={() => onRemove(it.id)}>
          <Tooltip title="移除该题">
            <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label="移除该题" />
          </Tooltip>
        </Popconfirm>
      </Space>
    </div>
  )
})

export default function Lists() {
  // React 19 下 antd 静态 message 静默失效，必须用 App 上下文实例
  const { message } = AntdApp.useApp()
  const installedPlatforms = useVisiblePlatforms('entry')
  const installedPlatformNames = installedPlatforms.map((p) => p.name).join(' / ')
  const [lists, setLists] = useState<ListItemRow[]>([])
  const [loading, setLoading] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [detail, setDetail] = useState<ListDetail | null>(null)
  const [detailOpen, setDetailOpen] = useState(false)
  const [detailLoading, setDetailLoading] = useState(false)
  const [busy, setBusy] = useState<string | null>(null) // 正在进行的操作（classify/ai-classify/ai-suggest）
  const [suggest, setSuggest] = useState<string | null>(null) // AI 建议内容
  const [suggestOrder, setSuggestOrder] = useState<number[] | null>(null) // AI 建议的练习顺序（条目 id，来自缓存或本次生成）
  const [suggestOpen, setSuggestOpen] = useState(false)
  /** 详情抽屉视图：按分类分组（默认）/ 按练习顺序平铺——交错顺序只有平铺视图能如实展示 */
  const [view, setView] = useState<'group' | 'order'>('group')
  const [addItemOpen, setAddItemOpen] = useState(false) // 向已有题单追加题目
  const [mergeOpen, setMergeOpen] = useState(false)
  const [importForm] = Form.useForm()
  const [addItemForm] = Form.useForm()
  const [mergeForm] = Form.useForm()
  /** 列表取数失败原因：与「一道题单都没有」严格区分（失败给重试，空给下一步动作） */
  const [loadError, setLoadError] = useState<string | null>(null)

  const load = useCallback(() => {
    setLoading(true)
    setLoadError(null)
    get<ListItemRow[]>('/api/lists')
      .then(setLists)
      .catch((e: Error) => {
        setLoadError(e.message)
        message.error(e.message)
      })
      .finally(() => setLoading(false))
  }, [message])

  useEffect(load, [load])

  const openDetail = async (id: number) => {
    setDetailLoading(true)
    setDetailOpen(true)
    try {
      const d = await get<ListDetail>(`/api/lists/${id}`)
      setDetail(d)
      // 从 DB 缓存恢复 AI 建议（有缓存则直接显示，无需重新调 AI）
      setSuggest(d.aiSuggestion)
      setSuggestOrder(d.aiSuggestionOrder)
    } catch (e) {
      message.error((e as Error).message)
      setDetailOpen(false)
    } finally {
      setDetailLoading(false)
    }
  }

  const reloadDetail = () => detail && openDetail(detail.id)

  const exportDetail = (format: 'txt' | 'md') => {
    if (!detail) return
    if (detail.items.length === 0) {
      message.info('这份题单没有题目可导出')
      return
    }
    const lines = detail.items.map((item) => {
      const platform = item.platform as PlatformId
      const label = `${platformName(platform)} ${item.problem_key}`
      if (format === 'txt') return item.url ? `${label} ${item.url}` : label
      // Virtual Judge 的 `[problem:OJ-题号]` 语法：OJ 字面量必须与 VJudge 线上写法一致
      //（CodeForces / 洛谷 / 牛客 …），否则粘进 VJudge 认不出来。字面量由插件在清单里声明，
      // 经平台目录下发（见 platformCatalog.ts 的 platformVjudgeOjOf）。
      const oj = platformVjudgeOjOf(platform)
      if (oj) {
        const vjudgeId = `${oj}-${item.problem_key}`
        return item.url ? `[problem:${vjudgeId}] ${item.url}` : `[problem:${vjudgeId}]`
      }
      return item.url ? `- [${label}](${item.url})` : `- ${label}`
    })
    const safeTitle = detail.title.replace(/[\\/:*?"<>|]/g, '-').trim() || `题单-${detail.id}`
    void saveTextAsFile({
      filename: `${safeTitle}.${format}`,
      content: `${format === 'md' ? `# ${detail.title}\n\n` : ''}${lines.join('\n')}\n`,
      message,
      successText: format === 'md' ? 'Virtual Judge Markdown 题单已导出' : '题单题号已导出',
    })
  }

  const submitImport = async () => {
    const v = (await importForm.validateFields().catch(() => null)) as {
      title: string
      sourceUrl?: string
      raw: string
    } | null
    if (!v) return
    setBusy('import')
    try {
      const r = await post<{ id: number; imported: number; unrecognized: number }>('/api/lists', {
        title: v.title,
        raw: v.raw,
        sourceUrl: v.sourceUrl || undefined,
      })
      message.success(
        `已导入 ${r.imported} 道题${r.unrecognized > 0 ? `（${r.unrecognized} 行未识别已跳过）` : ''}`,
      )
      importForm.resetFields()
      setImportOpen(false)
      load()
      void openDetail(r.id)
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  // 合并多个题单：第一个选中的作为保留题单，其余题单并入后删除；服务端按候选身份去重
  const submitMerge = async () => {
    const v = (await mergeForm.validateFields().catch(() => null)) as { ids: number[]; title?: string } | null
    if (!v) return
    setBusy('merge')
    try {
      const r = await post<{ id: number; mergedLists: number; added: number; duplicates: number; totalItems: number }>(
        '/api/lists/merge',
        { ids: v.ids, title: v.title?.trim() || undefined },
      )
      message.success(
        '已合并 ' + r.mergedLists + ' 个题单，共 ' + r.totalItems + ' 题' + (r.duplicates > 0 ? '（去重 ' + r.duplicates + ' 道）' : ''),
      )
      mergeForm.resetFields()
      setMergeOpen(false)
      load()
      void openDetail(r.id)
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  // 向已有题单追加题目：与导入同格式（每行一题），服务端按身份去重跳过已存在的题
  const submitAddItems = async () => {
    if (!detail) return
    const v = (await addItemForm.validateFields().catch(() => null)) as { raw: string } | null
    if (!v) return
    setBusy('add-items')
    try {
      const r = await post<{ added: number; duplicates: number; unrecognized: number }>(
        `/api/lists/${detail.id}/items`,
        { raw: v.raw },
      )
      const extra: string[] = []
      if (r.duplicates > 0) extra.push(`${r.duplicates} 道已在题单中`)
      if (r.unrecognized > 0) extra.push(`${r.unrecognized} 行未识别`)
      const tail = extra.length > 0 ? `（${extra.join('，')}）` : ''
      if (r.added > 0) message.success(`已添加 ${r.added} 道题${tail}`)
      else message.info(`没有新题目${tail || '：题目均已存在'}`)
      addItemForm.resetFields()
      setAddItemOpen(false)
      reloadDetail()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  const runClassify = async (mode: 'rule' | 'ai') => {    if (!detail) return
    setBusy(mode === 'rule' ? 'classify' : 'ai-classify')
    try {
      const r = await post<{ updated: number; total: number }>(`/api/lists/${detail.id}/${mode === 'rule' ? 'classify' : 'ai-classify'}`, {})
      message.success(mode === 'rule' ? `按题库分类完成：更新 ${r.updated}/${r.total} 道` : `AI 分类完成：更新 ${r.updated}/${r.total} 道`)
      reloadDetail()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  const runSuggest = async (force = false) => {
    if (!detail) return
    // 有缓存且非强制刷新：直接打开 Modal 显示缓存内容，不重新请求
    if (!force && suggest) {
      setSuggestOpen(true)
      return
    }
    setBusy('ai-suggest')
    setSuggestOpen(true)
    setSuggest(null)
    try {
      const r = await post<{ reply: string; order?: number[] | null; cached?: boolean; cachedAt?: string }>(
        `/api/lists/${detail.id}/ai-suggest`,
        force ? { force: true } : {},
      )
      setSuggest(r.reply)
      setSuggestOrder(r.order ?? null)
    } catch (e) {
      if (!force) setSuggestOpen(false)
      message.error((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  const removeList = async (id: number) => {
    try {
      await del(`/api/lists/${id}`)
      message.success('题单已删除')
      if (detail?.id === id) setDetailOpen(false)
      load()
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  const changeCategory = async (itemId: number, category: string) => {
    try {
      await patch(`/api/lists/items/${itemId}`, { category })
      reloadDetail()
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  const removeItem = async (itemId: number) => {
    try {
      await del(`/api/lists/items/${itemId}`)
      reloadDetail()
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  // ---------- 拖拽排序（mouse 事件方案，与 SiderMenu / WebView2 兼容做法一致） ----------
  // 拖动行首手柄可把任意题移到任意位置（跨分类组也算），position 全量持久化到服务端；
  // 分类不受影响，分组视图由 position + category 派生。
  const [dragItemId, setDragItemId] = useState<number | null>(null)
  const [dragOver, setDragOver] = useState<{ id: number; pos: 'before' | 'after' } | null>(null)
  const dragIdRef = useRef<number | null>(null)
  const dragOverRef = useRef<{ id: number; pos: 'before' | 'after' } | null>(null)
  /** 释放后短暂高亮的行 id（配合 .list-item-row.is-just-dropped，900ms 后清除） */
  const [justDroppedId, setJustDroppedId] = useState<number | null>(null)
  const dropFlashTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 释放后的高亮定时器必须在卸载时清掉，否则会往已卸载组件里 setState
  useEffect(
    () => () => {
      if (dropFlashTimer.current !== null) clearTimeout(dropFlashTimer.current)
      dropFlashTimer.current = null
    },
    [],
  )

  const flashJustDropped = (id: number) => {
    if (dropFlashTimer.current !== null) clearTimeout(dropFlashTimer.current)
    setJustDroppedId(id)
    dropFlashTimer.current = setTimeout(() => {
      dropFlashTimer.current = null
      setJustDroppedId(null)
    }, 900)
  }

  const clearDrag = () => {
    dragIdRef.current = null
    dragOverRef.current = null
    setDragItemId(null)
    setDragOver(null)
  }

  /** 撤销提示的 key：连续排序时先销毁上一条，避免提示堆叠刷屏 */
  const msgKeyRef = useRef(0)

  /**
   * 把新顺序落库，并在成功后给出 3 秒「撤销」提示。
   * 用函数式 setDetail，不依赖 detail 闭包，避免 Drawer 关闭/重开后操作到旧引用。
   */
  const commitReorder = useCallback(
    async (nextItems: ListItem[], prevItems: ListItem[], listId: number) => {
      const sameOrder =
        nextItems.map((i) => i.id).join('\u0000') === prevItems.map((i) => i.id).join('\u0000')
      if (sameOrder) return
      setDetail((current) => (current && current.id === listId ? { ...current, items: nextItems } : current))
      try {
        await post(`/api/lists/${listId}/reorder`, { orderedIds: nextItems.map((i) => i.id) })
        const key = `list-reorder-${(msgKeyRef.current += 1)}`
        message.destroy(key)
        message.open({
          key,
          type: 'success',
          duration: 3,
          content: (
            <span>
              已调整做题顺序
              <Button
                type="link"
                size="small"
                icon={<UndoOutlined />}
                onClick={() => {
                  message.destroy(key)
                  setDetail((current) =>
                    current && current.id === listId ? { ...current, items: prevItems } : current,
                  )
                  post(`/api/lists/${listId}/reorder`, { orderedIds: prevItems.map((i) => i.id) })
                    .then(() => message.info('已恢复排序前的顺序'))
                    .catch((err) => message.error((err as Error).message))
                }}
              >
                撤销
              </Button>
            </span>
          ),
        })
      } catch (e) {
        message.error((e as Error).message)
        setDetail((current) => (current && current.id === listId ? { ...current, items: prevItems } : current))
      }
    },
    [message],
  )

  const applyReorder = useCallback(
    async (dragId: number, targetId: number, pos: 'before' | 'after') => {
      if (!detail || dragId === targetId) return
      const items = [...detail.items]
      const from = items.findIndex((i) => i.id === dragId)
      if (from === -1) return
      const [moved] = items.splice(from, 1)
      const to = items.findIndex((i) => i.id === targetId)
      if (to === -1) return
      items.splice(pos === 'after' ? to + 1 : to, 0, moved)
      await commitReorder(items, detail.items, detail.id)
    },
    [detail, commitReorder],
  )

  /** 键盘排序：在全局 position 列表中上移/下移一格（跨分类也允许） */
  const moveItemBy = useCallback(
    async (itemId: number, delta: -1 | 1) => {
      if (!detail) return
      const items = [...detail.items]
      const from = items.findIndex((i) => i.id === itemId)
      if (from === -1) return
      const to = from + delta
      if (to < 0 || to >= items.length) return
      const [moved] = items.splice(from, 1)
      items.splice(to, 0, moved)
      await commitReorder(items, detail.items, detail.id)
    },
    [detail, commitReorder],
  )

  /**
   * 「按建议重排」：把 AI 建议的练习顺序落为题单做题顺序。
   * 复用拖拽排序的落库与撤销（commitReorder）；建议没排到的题接在末尾。
   * 成功后切到「按练习顺序」视图——同类题交错的顺序只有在平铺视图里才看得见。
   */
  const applySuggestedOrder = async () => {
    if (!detail || !suggestOrder) return
    const nextItems = mergeSuggestedOrder(suggestOrder, detail.items)
    setSuggestOpen(false)
    setView('order')
    const sameOrder =
      nextItems.map((i) => i.id).join('\u0000') === detail.items.map((i) => i.id).join('\u0000')
    if (sameOrder) {
      message.info('当前顺序已与建议一致')
      return
    }
    await commitReorder(nextItems, detail.items, detail.id)
    reloadDetail()
  }

  // 拖拽中松手：按最近 hover 的落点执行重排（松手在列表外则丢弃）
  useEffect(() => {
    if (dragItemId === null) return
    const onUp = () => {
      const dragId = dragIdRef.current
      const over = dragOverRef.current
      clearDrag()
      if (dragId !== null && over && over.id !== dragId) {
        // 视觉反馈：落点行 900ms 高亮；落点判定逻辑本身不变
        flashJustDropped(over.id)
        void applyReorder(dragId, over.id, over.pos)
      }
    }
    document.addEventListener('mouseup', onUp)
    return () => document.removeEventListener('mouseup', onUp)
  }, [dragItemId, applyReorder])

  const startDrag = useCallback((e: ReactMouseEvent, itemId: number) => {
    e.preventDefault() // 阻止默认行为避免拖拽时选中文本
    if (dropFlashTimer.current !== null) {
      clearTimeout(dropFlashTimer.current)
      dropFlashTimer.current = null
    }
    setJustDroppedId(null)
    dragIdRef.current = itemId
    setDragItemId(itemId)
  }, [])

  // 落点上下半区在进入行与行内移动时都要更新：长行里指针从下半滑到上半不会重新触发 enter
  const rowDragEnter = useCallback((e: ReactMouseEvent, itemId: number) => {
    if (dragIdRef.current === null || dragIdRef.current === itemId) return
    const rect = e.currentTarget.getBoundingClientRect()
    const pos: 'before' | 'after' = e.clientY > rect.top + rect.height / 2 ? 'after' : 'before'
    if (dragOverRef.current?.id === itemId && dragOverRef.current?.pos === pos) return
    dragOverRef.current = { id: itemId, pos }
    setDragOver({ id: itemId, pos })
  }, [])

  // ---------- 题单卡片排序（P6-3 卡片化的延伸，同样走 mouse 事件 + ref） ----------
  // 只允许从卡片左上角的手柄发起：卡片本身的点击是「打开详情」，若整卡 mousedown 就能起拖，
  // 用户每次点卡片都会先进入拖拽态（点开详情变成拖完松手），这是最容易写错的地方。
  //
  // 落点语义 = **插位**（与条目拖拽一致）：指针在目标卡片上半区 → 插到目标之前，下半区 → 之后。
  // 不是互换：互换会让「4 拖到 1 前面」变成「4 和 1 对调」，其余卡片跟着乱。
  const [dragListId, setDragListId] = useState<number | null>(null)
  const [dragListOver, setDragListOver] = useState<{ id: number; pos: 'before' | 'after' } | null>(null)
  const dragListIdRef = useRef<number | null>(null)
  const dragListOverRef = useRef<{ id: number; pos: 'before' | 'after' } | null>(null)
  /** 落库时要用「当前」顺序算新顺序，而 mouseup 回调是文档级监听：用 ref 取最新值，不依赖渲染闭包 */
  const listsRef = useRef<ListItemRow[]>([])
  /** 释放后短暂高亮的卡片 id（配合 .list-card.is-just-dropped，900ms 后清除） */
  const [justDroppedListId, setJustDroppedListId] = useState<number | null>(null)
  const listDropFlashTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  /** 拖拽期间置位：拖完浏览器会补发一次 click，靠它吞掉那次「顺带点开详情」 */
  const swallowCardClickRef = useRef(false)

  useEffect(() => {
    listsRef.current = lists
  }, [lists])

  // 高亮定时器与条目拖拽的同理：卸载后必须清掉，否则往已卸载组件里 setState
  useEffect(
    () => () => {
      if (listDropFlashTimer.current !== null) clearTimeout(listDropFlashTimer.current)
      listDropFlashTimer.current = null
    },
    [],
  )

  const flashJustDroppedList = (id: number) => {
    if (listDropFlashTimer.current !== null) clearTimeout(listDropFlashTimer.current)
    setJustDroppedListId(id)
    listDropFlashTimer.current = setTimeout(() => {
      listDropFlashTimer.current = null
      setJustDroppedListId(null)
    }, 900)
  }

  /**
   * 新顺序落库：先乐观更新（拖完立刻看到结果），失败回滚并提示。
   * 成功后给 3 秒「撤销」——撤销同样要写回服务端，否则刷新又变回去。
   */
  const commitListOrder = useCallback(
    async (next: ListItemRow[], prev: ListItemRow[]) => {
      if (next === prev) return
      setLists(next)
      try {
        await post('/api/lists/reorder', { orderedIds: next.map((l) => l.id) })
        const key = `list-card-reorder-${(msgKeyRef.current += 1)}`
        message.destroy(key)
        message.open({
          key,
          type: 'success',
          duration: 3,
          content: (
            <span>
              已调整题单顺序
              <Button
                type="link"
                size="small"
                icon={<UndoOutlined />}
                onClick={() => {
                  message.destroy(key)
                  setLists(prev)
                  post('/api/lists/reorder', { orderedIds: prev.map((l) => l.id) })
                    .then(() => message.info('已恢复排序前的顺序'))
                    .catch((err) => message.error((err as Error).message))
                }}
              >
                撤销
              </Button>
            </span>
          ),
        })
      } catch (e) {
        message.error((e as Error).message)
        setLists(prev)
      }
    },
    [message],
  )

  /** 键盘/触屏路径：与相邻卡片交换一格，落库走同一份 commitListOrder */
  const moveListCardBy = (id: number, delta: -1 | 1) => {
    const prev = lists
    const next = swapListCard(prev, id, delta)
    if (next === prev) return // 首尾越界：纯函数已判过，这里不重复造请求
    void commitListOrder(next, prev)
  }

  const startListDrag = (e: ReactMouseEvent, id: number) => {
    e.preventDefault() // 避免拖拽时选中标题文字
    e.stopPropagation() // 手柄上的按下不参与卡片自身的任何交互
    if (listDropFlashTimer.current !== null) {
      clearTimeout(listDropFlashTimer.current)
      listDropFlashTimer.current = null
    }
    setJustDroppedListId(null)
    dragListIdRef.current = id
    setDragListId(id)
  }

  // 拖拽期间在 document 上跟踪指针：滑出网格或窗口也能收到 mouseup，不会留下「拖拽中」的僵态。
  // 落点用 e.target.closest('.list-card') 判定——mousedown 已 preventDefault，浏览器不会启动原生拖拽，
  // mousemove 的 target 始终是光标下的真实元素。
  useEffect(() => {
    if (dragListId === null) return
    const onMove = (e: MouseEvent) => {
      const dragId = dragListIdRef.current
      if (dragId === null) return
      const card = e.target instanceof Element ? e.target.closest<HTMLElement>('.list-card') : null
      const targetId = card ? Number(card.dataset.listId) : Number.NaN
      // 指针在空白处 / 悬停自己被拖的卡片：没有落点（松手即放弃）
      if (!card || !Number.isInteger(targetId) || targetId === dragId) {
        if (dragListOverRef.current !== null) {
          dragListOverRef.current = null
          setDragListOver(null)
        }
        return
      }
      const rect = card.getBoundingClientRect()
      const pos: 'before' | 'after' = e.clientY > rect.top + rect.height / 2 ? 'after' : 'before'
      if (dragListOverRef.current?.id === targetId && dragListOverRef.current.pos === pos) return
      dragListOverRef.current = { id: targetId, pos }
      setDragListOver({ id: targetId, pos })
    }
    const onUp = () => {
      const dragId = dragListIdRef.current
      const over = dragListOverRef.current
      dragListIdRef.current = null
      dragListOverRef.current = null
      setDragListId(null)
      setDragListOver(null)
      if (dragId === null) return
      // 松手后浏览器紧跟着补发一次 click（同一轮任务里）：手柄起拖、原地松手时这次 click
      // 会命中卡片本身，不吞掉就会「拖了一下顺便打开详情」。用一个短窗口的标记吞掉它，
      // 300ms 后自动失效，绝不会误伤下一次真实的点击。
      swallowCardClickRef.current = true
      setTimeout(() => {
        swallowCardClickRef.current = false
      }, 300)
      if (over === null || over.id === dragId) return
      const prev = listsRef.current
      const next = moveListCard(prev, dragId, over.id, over.pos)
      if (next === prev) return // 拖回原位：顺序没变就不落库，也不弹撤销
      flashJustDroppedList(over.id)
      void commitListOrder(next, prev)
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
    return () => {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
    }
  }, [dragListId, commitListOrder])

  // ---------- 重命名题单 ----------
  const [renameTarget, setRenameTarget] = useState<ListItemRow | null>(null)
  const [renameTitle, setRenameTitle] = useState('')
  const [renaming, setRenaming] = useState(false)

  const openRename = (l: ListItemRow) => {
    setRenameTarget(l)
    setRenameTitle(l.title)
  }

  const submitRename = async () => {
    if (!renameTarget) return
    const title = renameTitle.trim()
    // 空标题不发请求：服务端同样 400，前端先拦住可以少一次往返，提示也更直接
    if (!title) {
      message.error('题单名称不能为空')
      return
    }
    setRenaming(true)
    try {
      await patch<{ ok: boolean; id: number; title: string }>(`/api/lists/${renameTarget.id}`, { title })
      // 卡片与详情抽屉可能同时显示这份题单，两处都要换掉旧名字
      setLists((cur) => cur.map((l) => (l.id === renameTarget.id ? { ...l, title } : l)))
      setDetail((cur) => (cur && cur.id === renameTarget.id ? { ...cur, title } : cur))
      setRenameTarget(null)
      message.success('题单名称已更新')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setRenaming(false)
    }
  }

  // ---------- 一键清空题单内题目 ----------
  const clearListItems = async () => {
    if (!detail) return
    setBusy('clear-items')
    try {
      const r = await del<{ ok: boolean; removed: number }>(`/api/lists/${detail.id}/items`)
      message.success(`已清空 ${r.removed} 道题`)
      // 抽屉内容变空 + 卡片上的题数/分类数/已掌握数同步刷新
      reloadDetail()
      load()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  // 按分类分组：同分类合并成一组，组序 = 该分类在题单中的首次出现位置，组内保持原顺序。
  // 分类（按题库/AI）只改 category 不动 position——分组视图因此不会打乱导入时的整体先后关系。
  const groups = useMemo(() => {
    const out: Array<{ category: string; items: ListItem[] }> = []
    if (!detail) return out
    const byCategory = new Map<string, ListItem[]>()
    for (const it of detail.items) {
      const arr = byCategory.get(it.category)
      if (arr) arr.push(it)
      else byCategory.set(it.category, [it])
    }
    for (const [category, items] of byCategory) out.push({ category, items })
    return out
  }, [detail])

  /** 分类下拉的选项（行组件 memo 化：选项数组必须跨渲染稳定） */
  const categoryOptions = useMemo(
    () => [...new Set([...groups.map((x) => x.category), '其他'])],
    [groups],
  )

  /** 各题在全局 position 序中的下标：上移/下移按钮的首末位禁用据此判定（分组视图同样用全局序） */
  const posOf = useMemo(() => {
    const m = new Map<number, number>()
    detail?.items.forEach((i, idx) => m.set(i.id, idx))
    return m
  }, [detail])

  /**
   * 行级动作的稳定引用：ListRow memo 化后，props 里的回调必须跨渲染不变才能命中缓存，
   * 而 changeCategory/removeItem 依赖每次渲染都重建的闭包（reloadDetail → openDetail）。
   * 实现本体挂在 ref 上每轮刷新，转发函数永远不变。
   */
  const rowActionsRef = useRef({ changeCategory, removeItem })
  rowActionsRef.current = { changeCategory, removeItem }
  const onRowChangeCategory = useCallback(
    (id: number, category: string) => void rowActionsRef.current.changeCategory(id, category),
    [],
  )
  const onRowRemove = useCallback((id: number) => void rowActionsRef.current.removeItem(id), [])

  /** 单行渲染：分组视图与顺序视图共用（拖拽/上下移/改分类在两个视图下行为一致） */
  const renderRow = (it: ListItem) => {
    const total = detail?.items.length ?? 0
    return (
      <ListRow
        key={it.id}
        it={it}
        isFirst={posOf.get(it.id) === 0}
        isLast={posOf.get(it.id) === total - 1}
        isDragging={dragItemId === it.id}
        isDropTarget={dragOver?.id === it.id && dragItemId !== null && dragItemId !== it.id}
        isJustDropped={justDroppedId === it.id}
        categoryOptions={categoryOptions}
        onDragHandleDown={startDrag}
        onRowDragEnter={rowDragEnter}
        onMove={moveItemBy}
        onChangeCategory={onRowChangeCategory}
        onRemove={onRowRemove}
      />
    )
  }

  return (
    <div>
      <PageHeader
        title="题单整理"
        description={
          '导入题单（支持已安装 OJ 插件的题号或链接' +
          (installedPlatformNames ? '：' + installedPlatformNames : '；当前没有启用的 OJ 插件，请先到插件页安装') +
          '，每行一题），按知识点分类；AI 可读取题单内容结合你的弱项给出练习建议。卡片可拖动左上角手柄调整顺序（也可用卡片上的 ↑↓），点 ✎ 可重命名，支持将多个题单合并为一个。'
        }
        extra={
          <Space>
            <Button
              icon={<MergeCellsOutlined />}
              disabled={lists.length < 2}
              onClick={() => {
                mergeForm.resetFields()
                setMergeOpen(true)
              }}
            >
              合并题单
            </Button>
            <Button type="primary" icon={<PlusOutlined />} onClick={() => setImportOpen(true)}>
              导入题单
            </Button>
          </Space>
        }
      />
      <TargetQueue />
      {loading && lists.length === 0 ? (
        // 首屏用骨架屏占住卡片区：数据落地时只有内容变化，没有整页位移（§6.3）
        <Card>
          <CardSkeleton variant="list" rows={6} />
        </Card>
      ) : lists.length > 0 ? (
        // 题单卡片化（P6-3）：题数 / 分类数 / 已掌握进度 / 时间一眼可见，点卡片进详情。
        // 字段全部来自既有 GET /api/lists（item_count / category_count / solved_count / created_at），未新增请求。
        <Spin spinning={loading}>
          <div className="list-card-grid">
            {lists.map((l, index) => {
              const pct = l.item_count > 0 ? Math.round((l.solved_count / l.item_count) * 100) : 0
              const active = detailOpen && detail?.id === l.id
              const cardClass = [
                'list-card',
                'reorder-host',
                active ? 'is-active' : '',
                dragListId === l.id ? 'is-dragging' : '',
                // 落点高亮只给「别的」卡片：被拖的卡片自己永远不是落点
                dragListOver?.id === l.id && dragListId !== null && dragListId !== l.id ? 'is-drop-target' : '',
                justDroppedListId === l.id ? 'is-just-dropped' : '',
              ]
                .filter(Boolean)
                .join(' ')
              return (
                <div
                  key={l.id}
                  className={cardClass}
                  // 落点判定在 document 的 mousemove 里做，用 data-list-id 取卡片身份比解析 class 稳
                  data-list-id={l.id}
                  role="button"
                  tabIndex={0}
                  aria-label={`打开题单「${l.title}」详情`}
                  onClick={() => {
                    // 拖完松手时浏览器会补发一次 click，不能让它顺手把详情抽屉打开
                    if (swallowCardClickRef.current) return
                    void openDetail(l.id)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      void openDetail(l.id)
                    }
                  }}
                >
                  {/* 拖拽手柄：**只有这里** mousedown 才发起拖拽，卡片其余位置照常点开详情。
                      键盘用户不依赖拖拽——卡片底部的上移/下移按钮是等价路径。 */}
                  <span
                    className="list-card-drag-handle"
                    onMouseDown={(e) => startListDrag(e, l.id)}
                    aria-label={`拖动排序「${l.title}」`}
                  >
                    <HolderOutlined />
                  </span>
                  <div className="list-card-title" title={l.title}>
                    {l.title}
                  </div>
                  <div className="list-card-meta">
                    <span className="mono">{l.item_count} 题</span>
                    <span className="mono">{l.category_count} 个分类</span>
                    <span className="mono list-card-mastered">
                      已掌握 <b>{l.solved_count}/{l.item_count}</b> · {pct}%
                    </span>
                  </div>
                  {/* 进度条只是上面那行数字的可视化，读屏不必重复读一次 */}
                  <div
                    aria-hidden="true"
                    style={{ height: 4, borderRadius: 2, background: 'var(--line)', overflow: 'hidden' }}
                  >
                    <div style={{ width: `${pct}%`, height: '100%', background: 'var(--green)' }} />
                  </div>
                  <div className="list-card-meta">
                    <span className="mono">创建 {dayjs(l.created_at).format('YYYY-MM-DD')}</span>
                    {l.source_url ? (
                      <a href={l.source_url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
                        来源 ↗
                      </a>
                    ) : (
                      <span>粘贴导入</span>
                    )}
                  </div>
                  {/* 卡内操作：阻止冒泡，避免点删除/详情/改名时又触发一次卡片点击 */}
                  <div
                    className="list-card-actions"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => e.stopPropagation()}
                    role="presentation"
                  >
                    {/* 键盘/触屏排序：拖拽的无障碍替代，与全站 .reorder-controls 同一套样式 */}
                    <span className="reorder-controls">
                      <button
                        type="button"
                        className="reorder-btn"
                        disabled={index === 0}
                        title={`上移「${l.title}」`}
                        aria-label={`上移「${l.title}」`}
                        onClick={() => moveListCardBy(l.id, -1)}
                      >
                        <ArrowUpOutlined />
                      </button>
                      <button
                        type="button"
                        className="reorder-btn"
                        disabled={index === lists.length - 1}
                        title={`下移「${l.title}」`}
                        aria-label={`下移「${l.title}」`}
                        onClick={() => moveListCardBy(l.id, 1)}
                      >
                        <ArrowDownOutlined />
                      </button>
                    </span>
                    <Button
                      size="small"
                      type="text"
                      icon={<EditOutlined />}
                      title={`重命名「${l.title}」`}
                      aria-label={`重命名「${l.title}」`}
                      onClick={() => openRename(l)}
                    />
                    <Button size="small" type="link" onClick={() => void openDetail(l.id)}>
                      详情
                    </Button>
                    <Popconfirm
                      title="删除题单"
                      description="将删除题单及其全部条目"
                      okText="删除"
                      cancelText="取消"
                      onConfirm={() => removeList(l.id)}
                    >
                      <Button size="small" danger type="link">
                        删除
                      </Button>
                    </Popconfirm>
                  </div>
                </div>
              )
            })}
          </div>
        </Spin>
      ) : null}
      {/* 加载失败 ≠ 没有题单：失败给可重试的错误态，空给真实的下一步动作 */}
      {!loading && loadError && (
        <Card style={{ marginTop: 16 }}>
          <InlineError
            message={loadError}
            hint="题单列表没能取回来；重试即可，已导入的题单没有改动。"
            onRetry={load}
            retrying={loading}
          />
        </Card>
      )}
      {!loading && !loadError && lists.length === 0 && (
        <Card style={{ marginTop: 16 }}>
          <EmptyState
            title="还没有题单"
            description="导入平台题单后可以按知识点分类，AI 还能结合你的弱项给出练习建议。支持已安装 OJ 插件平台的题号或链接，每行一题。"
            action={{ label: '导入题单', type: 'primary', icon: <PlusOutlined />, onClick: () => setImportOpen(true) }}
          />
        </Card>
      )}

      <Drawer
        title={detail?.title}
        open={detailOpen}
        onClose={() => setDetailOpen(false)}
        width={720}
        extra={
          <Space wrap>
            <Dropdown
              trigger={['click']}
              menu={{
                items: [
                  { key: 'txt', label: '纯文本题号（.txt）' },
                  { key: 'md', label: 'Virtual Judge Markdown（.md）' },
                ],
                onClick: ({ key }) => exportDetail(key as 'txt' | 'md'),
              }}
              disabled={!detail?.items.length}
            >
              <Button size="small" icon={<DownloadOutlined />} disabled={!detail?.items.length}>
                导出题号 <DownOutlined />
              </Button>
            </Dropdown>
            <Button size="small" icon={<PlusOutlined />} loading={busy === 'add-items'} onClick={() => setAddItemOpen(true)}>
              添加题目
            </Button>
            <Button size="small" icon={<TagsOutlined />} loading={busy === 'classify'} onClick={() => void runClassify('rule')}>
              按题库分类
            </Button>
            <Button size="small" icon={<ExperimentOutlined />} loading={busy === 'ai-classify'} onClick={() => void runClassify('ai')}>
              AI 分类
            </Button>
            <Button size="small" type="primary" ghost icon={<BulbOutlined />} loading={busy === 'ai-suggest'} onClick={() => void runSuggest()}>
              AI 建议
            </Button>
            {/* 清空题目：题单本身保留（与「删除」严格区分），故用 Popconfirm 二次确认而不是直接删 */}
            <Popconfirm
              title={`清空「${detail?.title ?? ''}」的题目？`}
              description={`将删除该题单内全部 ${detail?.items.length ?? 0} 道题（题单本身保留，可重新导入/添加）`}
              okText="清空"
              cancelText="取消"
              okButtonProps={{ danger: true }}
              onConfirm={() => void clearListItems()}
            >
              <Button
                size="small"
                danger
                icon={<ClearOutlined />}
                disabled={!detail?.items.length}
                loading={busy === 'clear-items'}
              >
                清空题目
              </Button>
            </Popconfirm>
          </Space>
        }
      >
        {detailLoading && <Spin style={{ display: 'block', margin: '40px auto' }} />}
        {!detailLoading && detail && (
          <>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 8,
                marginBottom: 12,
              }}
            >
              <p style={{ color: 'var(--text-3)', fontSize: 12, margin: 0, flex: '1 1 320px' }}>
                共 {detail.items.length} 题 · 已完成 {detail.items.filter((i) => i.solved).length} 题；
                「按分类分组」把同类题合并成组（按首次出现排序），「按练习顺序」按做题顺序平铺——同类题不强制相邻；
                「按题库分类」依据已同步题库的标签，覆盖不到的用「AI 分类」或手动调整。拖动行首手柄可调整做题顺序，
                「AI 建议」生成后可一键「按建议重排」，「添加题目」可向题单追加新题。
              </p>
              <Segmented
                size="small"
                value={view}
                onChange={(v) => setView(v as 'group' | 'order')}
                options={[
                  { label: '按分类分组', value: 'group' },
                  { label: '按练习顺序', value: 'order' },
                ]}
              />
            </div>
            <div style={{ userSelect: dragItemId !== null ? 'none' : undefined }}>
            {view === 'group'
              ? groups.map((g) => (
                  <div key={g.category} style={{ marginBottom: 16 }}>
                    <div style={{ fontWeight: 600, marginBottom: 6 }}>
                      <Tag color="geekblue">{g.category}</Tag>
                      <span style={{ color: 'var(--text-3)', fontSize: 12 }}>{g.items.length} 题</span>
                    </div>
                    {g.items.map((it) => renderRow(it))}
                  </div>
                ))
              : detail.items.map((it) => renderRow(it))}
            </div>
            {/* 清空后 / 新建的空题单：给下一步动作，别留一片空白（§6.3 空态约定） */}
            {detail.items.length === 0 && (
              <EmptyState
                compact
                title="这份题单还没有题目"
                description="可以用「添加题目」粘贴题号或链接，也可以重新导入一份题单。"
                action={{
                  label: '添加题目',
                  type: 'primary',
                  icon: <PlusOutlined />,
                  onClick: () => setAddItemOpen(true),
                }}
              />
            )}
          </>
        )}
      </Drawer>

      <Modal
        title="重命名题单"
        open={renameTarget !== null}
        onCancel={() => setRenameTarget(null)}
        onOk={() => void submitRename()}
        okText="保存"
        cancelText="取消"
        confirmLoading={renaming}
        // Esc / 点遮罩关闭与「取消」同一语义：输入框内容不落库
        keyboard
        width={420}
      >
        <Input
          value={renameTitle}
          onChange={(e) => setRenameTitle(e.target.value)}
          onPressEnter={() => void submitRename()}
          autoFocus
          maxLength={60}
          showCount
          placeholder="如：二分专题 20 题"
        />
      </Modal>

      <Modal
        title="合并题单"
        open={mergeOpen}
        onCancel={() => setMergeOpen(false)}
        onOk={() => void submitMerge()}
        okText="合并"
        cancelText="取消"
        confirmLoading={busy === 'merge'}
        width={560}
      >
        <Form form={mergeForm} layout="vertical">
          <Form.Item
            name="ids"
            label="选择要合并的题单（按选择顺序）"
            rules={[
              { required: true, message: '请至少选择两个题单' },
              {
                validator: (_, value: unknown) =>
                  Array.isArray(value) && value.length >= 2
                    ? Promise.resolve()
                    : Promise.reject(new Error('请至少选择两个题单')),
              },
            ]}
          >
            <Select
              mode="multiple"
              allowClear
              placeholder="选择至少两个题单"
              optionFilterProp="label"
              options={lists.map((l) => ({ value: l.id, label: l.title + '（' + l.item_count + ' 题）' }))}
            />
          </Form.Item>
          <Form.Item name="title" label="合并后的题单名称（可选）" rules={[{ max: 60, message: '最多 60 字' }]}>
            <Input placeholder="留空则沿用第一个选中的题单名称" maxLength={60} showCount />
          </Form.Item>
        </Form>
        <Alert
          type="info"
          showIcon
          message="第一个选中的题单作为保留题单，其余题单合并后删除；重复题目只保留首次出现，题目顺序、分类与链接保持不变。"
        />
      </Modal>

      <Modal
        title="导入题单"
        open={importOpen}
        onCancel={() => setImportOpen(false)}
        onOk={submitImport}
        okText="导入"
        cancelText="取消"
        confirmLoading={busy === 'import'}
        width={640}
      >
        <Form form={importForm} layout="vertical">
          <Form.Item name="title" label="题单名称" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="如：二分专题 20 题" />
          </Form.Item>
          <Form.Item name="sourceUrl" label="来源链接（可选）">
            <Input placeholder="https://..." />
          </Form.Item>
          <Form.Item
            name="raw"
            label="题目列表（每行一题）"
            rules={[{ required: true, message: '请粘贴题目列表' }]}
          >
            <Input.TextArea
              rows={10}
              placeholder={
                '支持题号或已安装 OJ 插件平台的链接，自动识别平台：\nP1001 A+B Problem\nhttps://www.luogu.com.cn/problem/P1001\nCF1234A\nhttps://codeforces.com/contest/1234/problem/A\nabc300_a\nhttps://bs.daimayuan.top/p/7'
              }
            />
          </Form.Item>
          <Alert
            type="info"
            showIcon
            message="从平台题单页全选复制粘贴即可；仅识别当前已安装且启用的 OJ 插件对应平台的链接与题号，无法识别的行会自动跳过并在导入结果中提示。"
          />
        </Form>
      </Modal>

      <Modal
        title={detail ? `添加题目到「${detail.title}」` : '添加题目'}
        open={addItemOpen}
        onCancel={() => setAddItemOpen(false)}
        onOk={submitAddItems}
        okText="添加"
        cancelText="取消"
        confirmLoading={busy === 'add-items'}
        width={640}
      >
        <Form form={addItemForm} layout="vertical">
          <Form.Item
            name="raw"
            label="题目列表（每行一题）"
            rules={[{ required: true, message: '请粘贴题目列表' }]}
          >
            <Input.TextArea
              rows={6}
              placeholder={
                '与导入题单相同的格式，支持题号或链接：\nCF1234A\nhttps://www.luogu.com.cn/problem/P1001\nabc300_a\nhttps://bs.daimayuan.top/p/7'
              }
            />
          </Form.Item>
        </Form>
        <Alert
          type="info"
          showIcon
          message="新题目会追加到题单末尾并自动分类；已在题单中的题（含镜像同题）会自动跳过。"
        />
      </Modal>

      <Modal
        title="AI 练习建议"
        open={suggestOpen}
        onCancel={() => setSuggestOpen(false)}
        footer={
          suggest ? (
            <Space>
              {suggestOrder && (
                <Button
                  size="small"
                  type="primary"
                  icon={<SortAscendingOutlined />}
                  loading={busy === 'ai-suggest'}
                  onClick={() => void applySuggestedOrder()}
                >
                  按建议重排
                </Button>
              )}
              <Button size="small" loading={busy === 'ai-suggest'} onClick={() => void runSuggest(true)}>
                重新生成
              </Button>
            </Space>
          ) : null
        }
        width={640}
      >
        {suggest === null ? (
          <Spin style={{ display: 'block', margin: '32px auto' }} tip="AI 正在结合你的练习数据分析题单…" />
        ) : (
          <>
            <Markdown text={suggest} breaks />
            {!suggestOrder && (
              <Alert
                type="info"
                showIcon
                style={{ marginTop: 12 }}
                message="本次建议未包含可执行的练习顺序；点「重新生成」通常可拿到，生成后可一键「按建议重排」。"
              />
            )}
            {detail?.aiSuggestionAt && (
              <p style={{ color: 'var(--text-3)', fontSize: 12, marginTop: 12, textAlign: 'right' }}>
                生成于 {fmtDateTime(detail.aiSuggestionAt + 'Z')}
              </p>
            )}
          </>
        )}
      </Modal>
    </div>
  )
}
