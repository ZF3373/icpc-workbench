/**
 * 交互讲解画板（分屏右栏）：从**当前画板**的 assistant 消息派生事件流，按步回放。
 *
 * 数据流：当前画板的 assistant 消息（```canvas 块的 JSONL）→ 按消息顺序 extractCanvasBlocks
 *   → 扁平事件流（跨轮次累积）→ 本组件持有 step 游标 → foldPanels(events, step)
 *   → 面板渲染态列表 → SVG。
 *
 * 回放模型（algorithm-visualizer 式）：全部历史是一条事件流，上一步/下一步都是
 * 改游标重折叠。流式生成默认跟随末端，手动回跳后可点「跟随」恢复。
 *
 * 画板内连续性：事件流是**当前画板的**而不是单条回复的——同一画板上一轮画的板子
 * 这一轮还在，AI 可以用同 id 的 op 继续在旧面板上作画（服务端每轮注入当前画板快照）。
 * 用户可以新建多个画板并在标题栏下方切换，旧画板的消息不会混入当前事件流。
 *
 * 定位原文、引用整步和点选追问都使用同一游标；离开画板时暂停，引用保留当时的快照。
 *
 * 空间布局：面板单列流（侧栏/悬浮窗）/ 自适应换行网格（全屏），面板标题可点击折叠；
 * 窄容器（<640 布局像素）自动紧凑：非当前步面板收成标题条、当前步完整展示，
 * 图、数据与步说明同屏可见，不必来回滚动；手动展开/折叠优先于自动收起。
 * 右上角「展开」铺成全屏浮层，「拖出」把画板变成可拖动/可缩放的悬浮窗。
 * 两种浮层都用 position: fixed 挂 body —— 应用有 --app-zoom 整页缩放，
 * 挂页面节点内会被祖先裁剪；分屏原位只留占位提示（单实例，避免双份回放定时器）。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { Button, Tooltip } from 'antd'
import {
  CaretRightOutlined,
  StepBackwardOutlined,
  StepForwardOutlined,
  PauseOutlined,
  ReloadOutlined,
  PictureOutlined,
  ReadOutlined,
  ExpandOutlined,
  CompressOutlined,
  MessageOutlined,
  PlayCircleOutlined,
  ExportOutlined,
  ShrinkOutlined,
  EditOutlined,
  PlusOutlined,
} from '@ant-design/icons'
import { readFlag, readJson, writeFlag, writeJson } from '../persistence'
import { getAppZoom } from '../appZoom'
import WindowResizeHandles from '../components/WindowResizeHandles'
import { avoidRect, clampFloatRect, defaultFloatRect, isValidFloatRect, resizeFloatRect, type FloatRect, type ResizeEdge } from './floatLayout'
import { foldPanels, totalSteps } from './fold'
import { advance, pausePlayback, playRange, resumePlayback, stepAction, stepNote, type Playback, type StepRange } from './events'
import { makeReference, toggleSel, type PanelSelection, type CanvasReference } from './pick'
import { applyOverrides, describeOverrides, hasOverrides, parseEditValue, type EditOverrides, type PanelOverride } from './edit'
import type { CanvasEvent, PanelState } from './types'
import ArrayPanel from './panels/ArrayPanel'
import MatrixPanel from './panels/MatrixPanel'
import GraphPanel from './panels/GraphPanel'
import TextPanel from './panels/TextPanel'

/** 自动播放的步进间隔（毫秒） */
const AUTO_PLAY_INTERVAL = 1200
const SPEED_KEY = 'icpc-lecture-playback-speed'
const SPEEDS = [0.5, 1, 1.5, 2]
const PANEL_NAMES = { array: '数组', matrix: '矩阵', graph: '图', text: '标注' }
/** 画板是否展开为全屏浮层（localStorage 持久化，刷新后保持） */
const EXPAND_FLAG = 'icpc-lecture-expand'
/** 画板是否拖出为悬浮窗（与全屏互斥；几何另存 FLOAT_RECT_KEY） */
const FLOAT_FLAG = 'icpc-lecture-float'
const FLOAT_RECT_KEY = 'icpc-lecture-float-rect'
/** 折叠的面板 id 集合（localStorage 持久化；展开/还原不重置） */
const COLLAPSE_FLAG = 'icpc-lecture-collapsed-panels'

export interface LectureCanvasProps {
  events: readonly CanvasEvent[]
  sessionId: string
  /** 当前画板与会话内的全部画板（切换/新建入口在画板标题栏下方） */
  activeCanvasId?: string
  canvasBoards?: readonly { id: string; title: string }[]
  onSelectCanvas?: (boardId: string) => void
  onNewCanvas?: () => void
  segment: StepRange | null
  onStepChange: (step: number) => void
  onLocate: (step: number) => void
  /** 是否正在流式生成（决定游标是否自动跟随末端） */
  streaming: boolean
  /** 内容缩放百分比（50–200，由 LecturePane 持有与持久化；全屏浮层共用同一份） */
  scale?: number
  /** 缩放回调（工具栏 −/+）；不传则不显示缩放按钮 */
  onScale?: (next: number) => void
  /** 缩放重置 */
  onResetScale?: () => void
  /** 将画板引用交给输入框。 */
  onAsk: (reference: CanvasReference) => void
  /** 空画板时一键请求 AI 用画板演示（预填输入框，可编辑后发送）。 */
  onRequestDemo?: () => void
  /** 把文字预填进输入框（编辑并询问），不自动发送。 */
  onPrefill?: (text: string) => void
  /** 撕出入口注册器（LecturePane 传入）：画板把「在指针处撕出悬浮窗」的函数交给左缘拖手 */
  onTearOutRegister?: (tear: (clientX: number, clientY: number) => void) => () => void
}

/** 点选状态与「问 AI」引用文本的生成逻辑在 pick.ts（组件文件只导出组件） */

interface PanelEditOps {
  editMode: boolean
  textEditing: string | null
  onCellEdit: (panelId: string, idx: number, raw: string) => void
  onNodeEdit: (panelId: string, id: string, raw: string) => void
  onTextStart: (panelId: string) => void
  onTextCommit: (panelId: string, body: string) => void
}

function renderPanel(
  st: PanelState,
  sel: PanelSelection | null,
  onPick: (idx: number | string) => void,
  ops: PanelEditOps,
): ReactElement {
  switch (st.kind) {
    case 'array':
      return <ArrayPanel st={st} sel={sel?.panelId === st.id ? sel : null} onPick={onPick}
        onEdit={ops.editMode ? (idx, raw) => ops.onCellEdit(st.id, idx, raw) : undefined} />
    case 'matrix':
      return <MatrixPanel st={st} sel={sel?.panelId === st.id ? sel : null} onPick={onPick}
        onEdit={ops.editMode ? (idx, raw) => ops.onCellEdit(st.id, idx, raw) : undefined} />
    case 'graph':
      return <GraphPanel st={st} sel={sel?.panelId === st.id ? sel : null} onPick={onPick}
        onEdit={ops.editMode ? (id, raw) => ops.onNodeEdit(st.id, id, raw) : undefined} />
    case 'text':
      return <TextPanel st={st}
        editing={ops.editMode && ops.textEditing === st.id}
        onEditStart={ops.editMode ? () => ops.onTextStart(st.id) : undefined}
        onEditCommit={(body) => ops.onTextCommit(st.id, body)} />
  }
}

function loadCollapsed(key: string): Set<string> {
  try {
    const raw = localStorage.getItem(key)
    return new Set(raw ? (JSON.parse(raw) as string[]) : [])
  } catch {
    return new Set()
  }
}

/** 布局像素视口：html zoom 下 innerWidth 是屏幕像素，须换算 */
function layoutViewport(): { width: number; height: number } {
  const zoom = getAppZoom()
  return { width: window.innerWidth / zoom, height: window.innerHeight / zoom }
}

function loadFloatRect(): FloatRect {
  const viewport = layoutViewport()
  const saved = readJson<FloatRect>(FLOAT_RECT_KEY)
  return clampFloatRect(isValidFloatRect(saved) ? saved : defaultFloatRect(viewport), viewport)
}

/** 悬浮窗标题栏拖动 / 四边四角缩放的指针会话 */
interface FloatDrag {
  mode: 'move' | 'resize'
  edge?: ResizeEdge
  x: number
  y: number
  rect: FloatRect
}

/** 拖出/收回悬浮窗的图标按钮（空态复用，空画板也能先拖出去等演示） */
function FloatToggle({ floating, onToggle }: { floating: boolean; onToggle: () => void }) {
  return (
      <Tooltip title={floating ? '收回分屏（Esc）' : '拖出为悬浮窗（可拖动位置、拖边/角缩放）'}>
      <Button size="small" type="text" icon={floating ? <ShrinkOutlined /> : <ExportOutlined />}
        onClick={onToggle} aria-label={floating ? '收回分屏' : '拖出为悬浮窗'} />
    </Tooltip>
  )
}

function LectureCanvasInner({
  events,
  sessionId,
  activeCanvasId,
  canvasBoards,
  onSelectCanvas,
  onNewCanvas,
  segment,
  onStepChange,
  onLocate,
  streaming,
  scale,
  onScale,
  onResetScale,
  onAsk,
  onRequestDemo,
  onPrefill,
  onTearOutRegister,
}: LectureCanvasProps) {
  const total = totalSteps(events)
  const [playback, setPlayback] = useState<Playback>(() => segment ? playRange(segment) : { mode: 'following' })
  const playing = playback.mode === 'playing'
  const followingLive = playback.mode === 'following' && streaming
  const [speed, setSpeed] = useState(() => {
    const saved = readJson<number>(SPEED_KEY)
    return saved && SPEEDS.includes(saved) ? saved : 1
  })
  const step = playback.mode === 'following' ? total - 1 : Math.min(playback.step, total - 1)
  const collapseKey = `${COLLAPSE_FLAG}:${sessionId}${activeCanvasId ? `:${activeCanvasId}` : ''}`
  /** 全屏展开浮层 */
  const [expanded, setExpanded] = useState(() => readFlag(EXPAND_FLAG))
  /** 悬浮窗模式（拖出分屏；与全屏互斥） */
  const [floating, setFloating] = useState(() => readFlag(FLOAT_FLAG))
  const [floatRect, setFloatRect] = useState<FloatRect>(loadFloatRect)
  const floatDrag = useRef<FloatDrag | null>(null)
  /** 用户显式收起的面板 id（点击标题切换；默认全部展开，不自动收起） */
  const [collapsed, setCollapsed] = useState(() => loadCollapsed(collapseKey))
  useEffect(() => {
    setCollapsed(loadCollapsed(collapseKey))
  }, [collapseKey])
  /** 编辑模式：双击格子/节点/标注改值，改动叠加在回放态上 */
  const [editMode, setEditMode] = useState(false)
  const [overrides, setOverrides] = useState<EditOverrides>({})
  const [textEditing, setTextEditing] = useState<string | null>(null)
  /** 紧凑排版：容器实际宽度 < 640 布局像素时启用（ResizeObserver 跟随拖宽/缩放悬浮窗） */
  const [compact, setCompact] = useState(false)
  /** 视口高度（布局像素）：矮屏把紧凑阈值放宽到 0.9×视口高，保证「图+数据+说明」同屏 */
  const [viewportH, setViewportH] = useState(() => layoutViewport().height)
  useEffect(() => {
    const onResize = (): void => setViewportH(layoutViewport().height)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  const compactThreshold = Math.max(640, Math.min(900, Math.round(viewportH * 0.9)))
  const measureCompact = useCallback((el: HTMLElement) => {
    setCompact(el.getBoundingClientRect().width / getAppZoom() < compactThreshold)
  }, [compactThreshold])
  // 回调 ref：空态→有内容、分屏→portal 都会换 DOM 节点（StrictMode 下空依赖
  // effect 不会二次挂载），节点一换就重挂 ResizeObserver，观察的始终是当前节点。
  // 部分 WebView 没有 ResizeObserver：挂载时先量一次，再退回 window resize 兜底。
  const compactObserver = useRef<ResizeObserver | null>(null)
  const canvasRef = useCallback((el: HTMLDivElement | null) => {
    compactObserver.current?.disconnect()
    compactObserver.current = null
    if (!el) return
    measureCompact(el)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      measureCompact(el)
    })
    observer.observe(el)
    compactObserver.current = observer
  }, [measureCompact])
  useEffect(() => {
    if (typeof ResizeObserver !== 'undefined') return
    const onResize = (): void => {
      const el = document.querySelector<HTMLElement>('.lecture-float .lecture-canvas, .lecture-fullscreen .lecture-canvas, .lecture-pane .lecture-canvas')
      if (el) measureCompact(el)
    }
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [measureCompact, floating, expanded, floatRect])
  useEffect(() => {
    return () => compactObserver.current?.disconnect()
  }, [])
  /** 用户点选的格子/节点（真交互：可一键问 AI） */
  const [sel, setSel] = useState<PanelSelection | null>(null)
  const canvasEpoch = useRef(activeCanvasId)

  useEffect(() => {
    if (canvasEpoch.current === activeCanvasId) return
    canvasEpoch.current = activeCanvasId
    setOverrides({})
    setEditMode(false)
    setTextEditing(null)
  }, [activeCanvasId])

  // 点击同一段也要重新播放；流式追加不会改变已选片段的终点。
  useEffect(() => {
    setSel(null)
    setPlayback(segment ? playRange(segment) : { mode: 'following' })
  }, [segment, activeCanvasId])

  useEffect(() => {
    if (playback.mode === 'following' || (playback.end ?? playback.step) < total) return
    // 再次编辑会截断历史，不得在新回复中继续播放被删掉的步骤。
    setSel(null)
    setPlayback({ mode: 'following' })
  }, [total, playback])

  useEffect(() => {
    if (playback.mode !== 'playing') return
    const timer = setTimeout(() => setPlayback(advance), AUTO_PLAY_INTERVAL / speed)
    return () => clearTimeout(timer)
  }, [playback, speed])

  useEffect(() => onStepChange(step), [step, onStepChange])

  // Esc 退出全屏展开 / 收回悬浮窗
  useEffect(() => {
    if (!expanded && !floating) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        if (expanded) {
          setExpanded(false)
          writeFlag(EXPAND_FLAG, false)
        }
        if (floating) {
          setFloating(false)
          writeFlag(FLOAT_FLAG, false)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [expanded, floating])

  // 浏览器窗口变小时把悬浮窗收进视口（位置/尺寸偏好同时更新）
  useEffect(() => {
    if (!floating) return
    const onResize = (): void => {
      setFloatRect((cur) => {
        const next = clampFloatRect(cur, layoutViewport())
        writeJson(FLOAT_RECT_KEY, next)
        return next
      })
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [floating])

  useEffect(() => () => {
    document.body.classList.remove('is-lecture-floating')
  }, [])

  /** 悬浮窗给输入区让位：压住底部输入带时上移/压缩，引用条与输入框始终可点 */
  const yieldFloatToComposer = useCallback(() => {
    if (!floating) return
    // 预留带从「引用条（若有）否则输入区容器」顶边算到视口底，再留 12px 呼吸
    const anchor = document.querySelector('.lecture-reference')
      ?? document.querySelector('.plan-chat-input')
    if (!anchor) return
    const zoom = getAppZoom()
    const reserve = (window.innerHeight - anchor.getBoundingClientRect().top) / zoom + 12
    setFloatRect((cur) => {
      const next = avoidRect(cur, reserve, layoutViewport())
      if (next !== cur) writeJson(FLOAT_RECT_KEY, next)
      return next
    })
  }, [floating])
  // 引用条出现/消失、追问建议 chip 增减都会改变输入带顶边：观察左列尺寸变化重新让位
  useEffect(() => {
    if (!floating || typeof ResizeObserver === 'undefined') return
    const col = document.querySelector('.chat-left-col')
    if (!col) return
    const observer = new ResizeObserver(() => yieldFloatToComposer())
    observer.observe(col)
    return () => observer.disconnect()
  }, [floating, yieldFloatToComposer])
  useEffect(() => {
    if (!floating) return
    const onFocusIn = (e: FocusEvent): void => {
      if (e.target instanceof Element && e.target.closest('.chat-left-col textarea, .chat-left-col input')) yieldFloatToComposer()
    }
    document.addEventListener('focusin', onFocusIn)
    return () => document.removeEventListener('focusin', onFocusIn)
  }, [floating, yieldFloatToComposer])

  const folded = useMemo(() => foldPanels(events, step), [events, step])
  const panels = useMemo(() => applyOverrides(folded, overrides), [folded, overrides])

  /**
   * 当前步操作的面板 id：流式推进/手动步进时自动把它滚入画板可视区——
   * 否则面板一多，用户读着讲解文字却看不到正在讲的那张图（欧拉式「边讲边画」断链）。
   * 只在面板不完全可见时滚动（nearest 语义），不打断用户正在看的面板。
   */
  const wrapRef = useRef<HTMLDivElement>(null)
  const event = events[step]
  const activePanelId = event && ('panel' in event ? event.panel : event.id)
  const activePanel = panels.find((panel) => panel.id === activePanelId)
  useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap || !activePanelId) return
    const card = wrap.querySelector<HTMLElement>('.lecture-panel-card.is-active')
    if (!card) return
    const wrapRect = wrap.getBoundingClientRect()
    const cardRect = card.getBoundingClientRect()
    const zoom = getAppZoom()
    const margin = 12 * zoom
    if (cardRect.top < wrapRect.top + margin || cardRect.height > wrapRect.height - margin * 2) {
      wrap.scrollTop += (cardRect.top - wrapRect.top - margin) / zoom
    } else if (cardRect.bottom > wrapRect.bottom - margin) {
      wrap.scrollTop += (cardRect.bottom - wrapRect.bottom + margin) / zoom
    }
  }, [activePanelId, expanded, floating, floatRect])

  const note = stepNote(events, step)
  const caption = note ?? (activePanel ? stepAction(event, activePanel) : '找不到这一步对应的面板')
  const navigate = (target: Playback) => {
    setSel(null)
    setPlayback(target)
  }
  const seek = (target: number) => navigate({ mode: 'paused', step: target })
  const pause = () => setPlayback(pausePlayback(playback, step))
  const togglePlay = () => {
    if (playing || followingLive) pause()
    else if (streaming && step === total - 1) navigate({ mode: 'following' })
    else navigate(resumePlayback(playback, total))
  }
  const pick = (panelId: string, idx: number | string) => {
    pause()
    setSel((cur) => {
      const next = toggleSel(cur, panelId, idx)
      return next.idxs.length ? next : null
    })
  }
  const returnToChat = () => {
    pause()
    if (expanded) toggleExpand()
    // 悬浮窗不收回：它本就与对话并排可见，引用/定位后留在原地继续看
  }
  const quote = () => {
    const reference = makeReference(sel, panels, step, event)
    if (!reference) return
    if (hasOverrides(overrides)) {
      const summary = describeOverrides(panels, overrides)
      reference.label += ` · 用户改动：${summary}`
      reference.snapshot += `\n用户改动（请基于改后的值讲解/作画）：${summary}`
    }
    returnToChat()
    onAsk(reference)
    requestAnimationFrame(yieldFloatToComposer)
    setSel(null)
  }

  const setCellOverride = (panelId: string, idx: number, raw: string): void => {
    const value = parseEditValue(raw)
    setOverrides((cur) => {
      const prev = cur[panelId]
      const values = prev && (prev.kind === 'array' || prev.kind === 'matrix') ? prev.values : {}
      const kind = (folded.find((p) => p.id === panelId)?.kind ?? 'array') as 'array' | 'matrix'
      return { ...cur, [panelId]: { kind, values: { ...values, [idx]: value } } as PanelOverride }
    })
  }
  const setNodeOverride = (panelId: string, id: string, raw: string): void => {
    const trimmed = raw.trim()
    const weight = trimmed === '' ? undefined : Number(trimmed)
    setOverrides((cur) => {
      const prev = cur[panelId]
      const weights = prev && prev.kind === 'graph' ? prev.weights : {}
      return { ...cur, [panelId]: { kind: 'graph', weights: { ...weights, [id]: Number.isFinite(weight) ? weight : undefined } } as PanelOverride }
    })
  }
  const setTextOverride = (panelId: string, body: string): void => {
    setTextEditing(null)
    setOverrides((cur) => ({ ...cur, [panelId]: { kind: 'text', body } as PanelOverride }))
  }
  const editOps: PanelEditOps = {
    editMode,
    textEditing,
    onCellEdit: setCellOverride,
    onNodeEdit: setNodeOverride,
    onTextStart: setTextEditing,
    onTextCommit: setTextOverride,
  }
  const askEdited = (): void => {
    const reference = makeReference(sel, panels, step, event)
    const summary = describeOverrides(panels, overrides)
    if (reference) {
      reference.label += ` · 用户改动：${summary}`
      reference.snapshot += `\n用户改动（请基于改后的值讲解/作画）：${summary}`
      onAsk(reference)
    }
    onPrefill?.(`我把画板内容改成了：${summary}。请按改后的值继续讲解；若改动有误请指出。`)
    requestAnimationFrame(yieldFloatToComposer)
  }

  const toggleExpand = (): void => {
    setExpanded((v) => {
      writeFlag(EXPAND_FLAG, !v)
      return !v
    })
    // 全屏与悬浮互斥：进全屏即退出悬浮（toggleFloat 反向同理）
    setFloating((v) => {
      if (v) writeFlag(FLOAT_FLAG, false)
      return false
    })
  }
  const toggleFloat = (): void => {
    if (!floating) setFloatRect(loadFloatRect())
    setFloating(!floating)
    writeFlag(FLOAT_FLAG, !floating)
    if (expanded) {
      setExpanded(false)
      writeFlag(EXPAND_FLAG, false)
    }
  }
  /** 撕出：以指针位置为窗体左上角（略偏让标题栏在指针下），并直接进入标题栏拖动会话 */
  const tearOut = (clientX: number, clientY: number): void => {
    const zoom = getAppZoom()
    const viewport = layoutViewport()
    const saved = readJson<FloatRect>(FLOAT_RECT_KEY)
    const size = isValidFloatRect(saved) ? saved : defaultFloatRect(viewport)
    const rect = clampFloatRect({ x: clientX / zoom - 40, y: clientY / zoom - 16, width: size.width, height: size.height }, viewport)
    setFloatRect(rect)
    setFloating(true)
    writeFlag(FLOAT_FLAG, true)
    writeJson(FLOAT_RECT_KEY, rect)
    if (expanded) {
      setExpanded(false)
      writeFlag(EXPAND_FLAG, false)
    }
    // 松手后指针还按着：直接续上「移动」会话，悬浮窗跟手直到用户放开
    floatDrag.current = { mode: 'move', x: clientX, y: clientY, rect }
    document.body.classList.add('is-lecture-floating')
  }
  /** 供 LecturePane 的左缘拖手在撕出阈值触发时调用（ref 透传，避免闭包过期） */
  const tearOutRef = useRef(tearOut)
  tearOutRef.current = tearOut
  useEffect(() => {
    if (!onTearOutRegister) return
    return onTearOutRegister((x, y) => tearOutRef.current(x, y))
  }, [onTearOutRegister])
  const startFloatDrag = (mode: FloatDrag['mode'], edge?: ResizeEdge) => (e: ReactPointerEvent<HTMLElement>): void => {
    if (e.button !== 0 || !e.isPrimary) return
    // 标题栏上的控件（缩放/收回/展开）不触发拖动
    if (mode === 'move' && (e.target as Element).closest('button, .lecture-scale-group')) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    floatDrag.current = { mode, edge, x: e.clientX, y: e.clientY, rect: floatRect }
    document.body.classList.add('is-lecture-floating')
  }
  const moveFloatDrag = (e: ReactPointerEvent<HTMLElement>): void => {
    const drag = floatDrag.current
    if (!drag || !e.isPrimary) return
    const zoom = getAppZoom()
    const dx = (e.clientX - drag.x) / zoom
    const dy = (e.clientY - drag.y) / zoom
    const viewport = layoutViewport()
    setFloatRect(drag.mode === 'move'
      ? clampFloatRect({ ...drag.rect, x: drag.rect.x + dx, y: drag.rect.y + dy }, viewport)
      : resizeFloatRect(drag.rect, drag.edge ?? 'se', dx, dy, viewport))
  }
  const endFloatDrag = (): void => {
    if (!floatDrag.current) return
    floatDrag.current = null
    document.body.classList.remove('is-lecture-floating')
    setFloatRect((cur) => {
      writeJson(FLOAT_RECT_KEY, cur)
      return cur
    })
  }
  const toggleCollapse = (id: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      try {
        localStorage.setItem(collapseKey, JSON.stringify([...next]))
      } catch {
        /* 忽略 */
      }
      return next
    })
  }

  const playLabel = playing || followingLive ? '暂停' : streaming && step === total - 1 ? '恢复跟随' : '自动播放'
  const header = (
    <div
      className={`lecture-canvas-header${floating ? ' is-float-drag' : ''}`}
      onPointerDown={floating ? startFloatDrag('move') : undefined}
      onPointerMove={floating ? moveFloatDrag : undefined}
      onPointerUp={floating ? endFloatDrag : undefined}
      onLostPointerCapture={floating ? endFloatDrag : undefined}
    >
      <span className="lecture-canvas-title"><PictureOutlined /> 讲解画板</span>
      {followingLive && <span className="lecture-live">跟随中</span>}
      <span className="lecture-header-actions">
      <Tooltip title={editMode ? '退出编辑（双击格子/节点/标注可改值）' : '编辑画板内容（双击格子/节点/标注改值，改完可询问 AI）'}>
        <Button size="small" type="text" className={editMode ? 'is-on' : undefined} icon={<EditOutlined />}
          onClick={() => { setEditMode((v) => !v); setTextEditing(null) }} aria-label={editMode ? '退出编辑' : '编辑画板内容'} aria-pressed={editMode} />
      </Tooltip>
      {editMode && hasOverrides(overrides) && (
        <>
          <Button size="small" type="link" onClick={askEdited}>询问改动</Button>
          <Button size="small" type="text" onClick={() => setOverrides({})}>还原</Button>
        </>
      )}
      {onScale && (
        <span className="lecture-scale-group">
          <Tooltip title="缩小内容（Alt + 滚轮）">
            <Button size="small" type="text" disabled={(scale ?? 100) <= 50}
              onClick={() => onScale((scale ?? 100) - 10)} aria-label="缩小画板内容">−</Button>
          </Tooltip>
          <button type="button" className="lecture-scale-indicator" onClick={onResetScale} title="点击恢复 100%">
            {scale ?? 100}%
          </button>
          <Tooltip title="放大内容（Alt + 滚轮）">
            <Button size="small" type="text" disabled={(scale ?? 100) >= 200}
              onClick={() => onScale((scale ?? 100) + 10)} aria-label="放大画板内容">+</Button>
          </Tooltip>
        </span>
      )}
      <FloatToggle floating={floating} onToggle={toggleFloat} />
      <Tooltip title={expanded ? '还原画板（Esc）' : '展开画板'}>
        <Button size="small" type="text" icon={expanded ? <CompressOutlined /> : <ExpandOutlined />}
          onClick={toggleExpand} aria-label={expanded ? '还原画板' : '展开画板'} />
      </Tooltip>
      </span>
    </div>
  )

  const boardBar = (canvasBoards && canvasBoards.length > 0) || onNewCanvas ? (
    <div className="lecture-board-bar">
      <span className="lecture-board-label">画板</span>
      {canvasBoards && canvasBoards.length > 0 ? (
        <select
          className="lecture-board-select"
          aria-label="切换画板"
          value={activeCanvasId ?? canvasBoards[0]!.id}
          disabled={streaming || !onSelectCanvas}
          onChange={(e) => onSelectCanvas?.(e.target.value)}
          title="切换当前画板"
        >
          {canvasBoards.map((board, index) => (
            <option key={board.id} value={board.id}>
              {board.title || `画板 ${index + 1}`}
            </option>
          ))}
        </select>
      ) : (
        <span className="lecture-board-title">当前画板</span>
      )}
      <Tooltip title={streaming ? '生成结束后可新建画板' : '新建一块空白画板，旧画板保留可随时切回'}>
        <Button
          size="small"
          type="text"
          className="lecture-board-new"
          icon={<PlusOutlined />}
          disabled={streaming || !onNewCanvas}
          onClick={onNewCanvas}
          aria-label="新建画板"
        >
          <span className="lecture-board-new-label">新建画板</span>
        </Button>
      </Tooltip>
    </div>
  ) : null

  const toolbar = (
    <div className="lecture-canvas-toolbar">
      <Tooltip title="从头重放">
        <Button type="text" icon={<ReloadOutlined />} disabled={total < 2}
          onClick={() => navigate(playRange({ start: 0, end: total - 1 }))} aria-label="重放" />
      </Tooltip>
      <Tooltip title="上一步（←）">
        <Button type="text" icon={<StepBackwardOutlined />} disabled={step <= 0} onClick={() => seek(step - 1)} aria-label="上一步" />
      </Tooltip>
      <Tooltip title={playLabel}>
        <Button type="primary" shape="circle" icon={playing || followingLive ? <PauseOutlined /> : <CaretRightOutlined />}
          disabled={total < 2 && !streaming} onClick={togglePlay} aria-label={playLabel} />
      </Tooltip>
      <Tooltip title="下一步（→）">
        <Button type="text" icon={<StepForwardOutlined />} disabled={step >= total - 1} onClick={() => seek(step + 1)} aria-label="下一步" />
      </Tooltip>
      <select
        className="lecture-speed"
        aria-label="播放速度"
        value={speed}
        onChange={(e) => {
          const next = Number(e.target.value)
          setSpeed(next)
          writeJson(SPEED_KEY, next)
        }}
      >
        {SPEEDS.map((rate) => <option key={rate} value={rate}>{rate}×</option>)}
      </select>
      {playback.mode !== 'following' && (step < total - 1 || streaming) && (
        <Button size="small" type="link" onClick={() => navigate({ mode: 'following' })}>
          {streaming ? '跟随最新' : '回到最新'}
        </Button>
      )}
    </div>
  )

  const body = (
    <div
      className={`lecture-canvas${compact ? ' is-compact' : ''}`}
      ref={canvasRef}
      onKeyDown={(e) => {
        if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || (e.target as Element).closest('input, select')) return
        if (e.key === 'ArrowLeft' && step > 0) seek(step - 1)
        else if (e.key === 'ArrowRight' && step < total - 1) seek(step + 1)
        else return
        e.preventDefault()
      }}
    >
      {header}
      {boardBar}
      {/* 当前步说明置顶：步骤一变第一眼就能看到「为什么」，不用翻到面板下面找 */}
      <div className="lecture-current-note" key={step}>
        {sel && <button type="button" className="lecture-clear-selection" onClick={() => setSel(null)}>清除选择</button>}
        {caption}
      </div>
      <div className={`lecture-zoom-wrap${compact ? ' is-compact' : ''}`} ref={wrapRef}>
        <div className="lecture-canvas-panels">
          {panels.map((st) => {
            // 默认全部展开；只有用户点标题收起的才折叠（不自动收起内容）
            const isCollapsed = collapsed.has(st.id)
            return (
              <div
                key={st.id}
                data-panel-id={st.id}
                className={`lecture-panel-card is-${st.kind}${isCollapsed ? ' is-collapsed' : ''}${activePanelId === st.id ? ' is-active' : ''}`}
              >
                <button
                  type="button"
                  className="lecture-panel-head"
                  aria-expanded={!isCollapsed}
                  onClick={() => toggleCollapse(st.id)}
                  title={isCollapsed ? '展开此面板' : '折叠此面板'}
                >
                  <span className="lecture-panel-caret">{isCollapsed ? '▸' : '▾'}</span>
                  <span className="lecture-panel-title">{st.title ?? PANEL_NAMES[st.kind]}</span>
                  {overrides[st.id] && <span className="lecture-panel-edited">已改</span>}
                  {isCollapsed && st.id === activePanelId && <span className="lecture-panel-live">演示中</span>}
                </button>
                {!isCollapsed && (
                  <>
                    <div className="lecture-panel-content">
                      {renderPanel(st, sel, (idx) => pick(st.id, idx), editOps)}
                    </div>
                    {/* 紧凑排版隐藏卡片内备注：当前步说明已置顶，旧备注不再撑高卡片 */}
                    {!compact && 'algoSummary' in st && st.algoSummary && st.algoSummary !== caption && (
                      <div className="lecture-panel-note">{st.algoSummary}</div>
                    )}
                    {!compact && 'note' in st && st.note && st.id !== activePanelId && <div className="lecture-panel-note">{st.note}</div>}
                  </>
                )}
              </div>
            )
          })}
        </div>
      </div>
      <div className="lecture-ask-bar">
        <span className="lecture-step-indicator">第 {step + 1} / {total} 步</span>
        {editMode && <span className="lecture-edit-hint">双击格子/节点/标注改值</span>}
        <Button size="small" type="text" icon={<ReadOutlined />} onClick={() => {
          returnToChat()
          onLocate(step)
        }}>定位原文</Button>
        <Button size="small" type="link" icon={<MessageOutlined />} onClick={quote} disabled={!activePanel && !sel}>
          {sel ? `引用选中 (${sel.idxs.length})` : '追问这步'}
        </Button>
      </div>
      <input type="range" className="lecture-progress" aria-label="讲解进度" min={1} max={total}
        aria-valuetext={`第 ${step + 1} 步，共 ${total} 步`} value={step + 1} disabled={total < 2}
        onChange={(e) => seek(Number(e.target.value) - 1)} />
      {toolbar}
    </div>
  )

  if (total === 0) {
    const empty = (
      <div className="lecture-canvas-empty">
        {header}
        {boardBar}
        <div className="lecture-empty-body">
          <PictureOutlined />
          <div>{streaming ? '正在等待演示步骤…' : '讲解画板'}</div>
          <div className="lecture-canvas-empty-hint">讲解中的数组、表格和图会在这里逐步绘制。<br />点选格子或节点，就能针对它们追问。</div>
          {!streaming && onRequestDemo && (
            <Button size="small" type="primary" icon={<PlayCircleOutlined />} onClick={onRequestDemo}>
              让 AI 用画板演示
            </Button>
          )}
        </div>
      </div>
    )
    if (expanded) {
      return (
        <>
          <div className="lecture-pane-placeholder">
            <ExpandOutlined />
            <span>画板已展开</span>
            <Button size="small" type="link" onClick={toggleExpand}>还原分屏</Button>
          </div>
          {createPortal(
            <div
              className="lecture-fullscreen"
              role="dialog"
              aria-label="交互讲解画板（展开）"
              style={{ ['--lecture-scale' as string]: (scale ?? 100) / 100 }}
            >
              {empty}
            </div>,
            document.body,
          )}
        </>
      )
    }
    if (floating) {
      return (
        <>
          <div className="lecture-pane-placeholder">
            <ExportOutlined />
            <span>画板已拖出为悬浮窗</span>
            <Button size="small" type="link" onClick={toggleFloat}>收回分屏</Button>
          </div>
          {createPortal(
            <div
              className="lecture-float"
              role="dialog"
              aria-label="交互讲解画板（悬浮窗）"
              style={{ left: floatRect.x, top: floatRect.y, width: floatRect.width, height: floatRect.height }}
            >
              {empty}
              <WindowResizeHandles
                prefix="lecture-float"
                onPointerDown={(edge) => startFloatDrag('resize', edge)}
                onPointerMove={moveFloatDrag}
                onPointerUp={endFloatDrag}
              />
            </div>,
            document.body,
          )}
        </>
      )
    }
    return empty
  }

  // 展开/悬浮态：真实画板挂 body 浮层；原分屏只留一个占位提示（不渲染第二份实例，
  // 否则两份 fold/播放定时器同时跑，既浪费又会让步进只在其中一份生效）
  if (expanded) {
    return (
      <>
        <div className="lecture-pane-placeholder">
          <ExpandOutlined />
          <span>画板已展开</span>
          <Button size="small" type="link" onClick={toggleExpand}>还原分屏</Button>
        </div>
        {createPortal(
          <div className="lecture-fullscreen" role="dialog" aria-label="交互讲解画板（展开）" style={{ ['--lecture-scale' as string]: (scale ?? 100) / 100 }}>
            {body}
          </div>,
          document.body,
        )}
      </>
    )
  }

  if (floating) {
    return (
      <>
        <div className="lecture-pane-placeholder">
          <ExportOutlined />
          <span>画板已拖出为悬浮窗</span>
          <Button size="small" type="link" onClick={toggleFloat}>收回分屏</Button>
        </div>
        {createPortal(
          <div
            className="lecture-float"
            role="dialog"
            aria-label="交互讲解画板（悬浮窗）"
            style={{
              left: floatRect.x,
              top: floatRect.y,
              width: floatRect.width,
              height: floatRect.height,
              ['--lecture-scale' as string]: (scale ?? 100) / 100,
            }}
          >
            {body}
            <WindowResizeHandles
              prefix="lecture-float"
              onPointerDown={(edge) => startFloatDrag('resize', edge)}
              onPointerMove={moveFloatDrag}
              onPointerUp={endFloatDrag}
            />
          </div>,
          document.body,
        )}
      </>
    )
  }

  return body
}

const LectureCanvas = memo(LectureCanvasInner)
export default LectureCanvas

