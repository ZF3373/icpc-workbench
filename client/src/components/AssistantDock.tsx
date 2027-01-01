/**
 * AI 助手常驻悬浮窗：Assistant 挂在路由之外（App 根部），切到任何页面都不卸载——
 * 会话、流式回复、讲解画板全程保持，边看题/看数据边问 AI 不再来回切页。
 *
 * - 标题栏拖动位置、四边四角缩放（几何持久化，复用讲解画板悬浮窗的指针会话方案）
 * - 全屏展开铺满视口（Esc 先退全屏，再按一次才收起），与讲解画板全屏同一交互语言
 * - 全屏时直接拖标题栏边缘＝撕出：退出全屏变悬浮窗，窗体跟着指针走（浏览器撕标签页心智）
 * - 收起只留右下角气泡（生成中带旋转角标），点击/侧边栏菜单/深链随时唤起
 * - 气泡可拖动到任意位置（持久化）；拖动与点击按位移区分，拖完不误展开
 * - /ai 深链（?ask=/?plan=/?contest=/?problem=）由本组件消费后清参，
 *   外部页面 nav('/ai?…') 的既有用法不变，只是落点从整页变成悬浮窗
 * - Esc 收起（输入框/弹层自己消费掉的 Esc 不会冒到这里）
 */
import { lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { Button, Tooltip } from 'antd'
import { CompressOutlined, ExpandOutlined, LoadingOutlined, MinusOutlined, RobotOutlined } from '@ant-design/icons'
import { useLocation, useNavigate } from 'react-router-dom'
import ZoomControl from './ZoomControl'
import ErrorBoundary from './ErrorBoundary'
import WindowResizeHandles from './WindowResizeHandles'
import { getAppZoom } from '../appZoom'
import { subscribeZoomPreferences } from '../zoomPreferences'
import { resizeFloatRect, type FloatRect, type ResizeEdge } from '../lectureCanvas/floatLayout'
import { subscribeChat, getChatViewSnapshot } from '../pages/chatStore'
import { readFlag, writeFlag } from '../persistence'
import {
  AI_DEEP_PARAMS,
  DOCK_EXPAND_FLAG,
  DOCK_MIN_HEIGHT,
  DOCK_MIN_WIDTH,
  DOCK_OPEN_EVENT,
  clampBubblePos,
  clampDockRect,
  loadBubblePos,
  loadDockRect,
  readDockOpen,
  saveBubblePos,
  saveDockRect,
  writeDockOpen,
} from './assistantDockState'

// 助手页含消息流、Markdown/代码高亮等重依赖：悬浮窗收起时只渲染气泡，
// 第一次展开才加载正文模块；会话状态在 store 里，不影响后续收起/展开。
const Assistant = lazy(() => import('../pages/Assistant'))

/** 布局像素视口：html zoom 下 innerWidth 是屏幕像素，须换算 */
function layoutViewport(): { width: number; height: number } {
  const zoom = getAppZoom()
  return { width: window.innerWidth / zoom, height: window.innerHeight / zoom }
}

interface DockDrag {
  mode: 'move' | 'resize'
  edge?: ResizeEdge
  x: number
  y: number
  rect: FloatRect
}

/** 气泡拖动会话：位移超过 4px 才算拖动（否则是点击展开） */
interface BubbleDrag {
  startX: number
  startY: number
  originX: number
  originY: number
  moved: boolean
}

const BUBBLE_CLICK_SLOP = 4

export default function AssistantDock() {
  const nav = useNavigate()
  const loc = useLocation()
  const [open, setOpen] = useState(readDockOpen)
  const [expanded, setExpanded] = useState(() => readFlag(DOCK_EXPAND_FLAG))
  const [rect, setRect] = useState<FloatRect>(() => loadDockRect(layoutViewport()))
  /** 气泡位置（null = 默认右下角 CSS 定位） */
  const [bubblePos, setBubblePos] = useState<{ x: number; y: number } | null>(loadBubblePos)
  const drag = useRef<DockDrag | null>(null)
  const bubbleDrag = useRef<BubbleDrag | null>(null)
  /** 拖动刚结束的标记：紧随其后的 click 不展开（pointerup 会先清掉会话） */
  const bubbleDraggedRef = useRef(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  /** 进入 /ai 深链前的宿主路由：消费完参数后回到原页面，而不是把用户甩回数据概览 */
  const hostPathRef = useRef('/')
  const chat = useSyncExternalStore(subscribeChat, getChatViewSnapshot)
  const streaming = chat.sendingIds.size > 0

  /** 展开并聚焦输入框（菜单唤起 / 深链 / 气泡点击共用） */
  const openDock = useCallback(() => {
    setOpen(true)
    writeDockOpen(true)
    requestAnimationFrame(() => {
      const input = rootRef.current?.querySelector<HTMLTextAreaElement>('.plan-chat-input textarea')
      if (!input) return
      input.focus()
      input.setSelectionRange(input.value.length, input.value.length)
    })
  }, [])

  const closeDock = useCallback(() => {
    setOpen(false)
    writeDockOpen(false)
  }, [])

  useEffect(() => {
    const onOpen = (): void => openDock()
    window.addEventListener(DOCK_OPEN_EVENT, onOpen)
    return () => window.removeEventListener(DOCK_OPEN_EVENT, onOpen)
  }, [openDock])

  // 深链即「找 AI」：收起态下 Assistant 未挂载、没人消费参数，dock 自己看到深链就展开
  useEffect(() => {
    const params = new URLSearchParams(loc.search)
    if (AI_DEEP_PARAMS.some((key) => params.has(key))) openDock()
  }, [loc.search, openDock])

  // 记住当前宿主页面（/ai 是深链中转站，不算宿主）
  useEffect(() => {
    if (loc.pathname !== '/ai') hostPathRef.current = loc.pathname
  }, [loc.pathname])

  // /ai 深链兼容：外部页面仍 nav('/ai?ask=…')。Assistant 常驻挂载、消费 effect 依赖
  // 全局 URL，参数到位即被消费；这里负责离开 /ai 路由（停留会渲染空白内容区），
  // 回到进来前的页面。replace 保留 query：消费 effect 同帧仍能看到参数
  //（contest 还要等清单落定，清早了深链会被静默丢弃）。
  useEffect(() => {
    if (loc.pathname !== '/ai') return
    nav({ pathname: hostPathRef.current, search: loc.search }, { replace: true })
  }, [loc.pathname, loc.search, nav])

  // Esc：全屏先退全屏（与画板全屏一致），再按一次才收起；
  // 有弹层（Modal/Drawer/下拉/图片预览）或焦点在输入控件时不抢——
  // 那些场景的 Esc 语义是「关弹层/退出编辑」，不是收起整个助手
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (document.querySelector('.ant-modal-wrap:not([style*="display: none"]), .ant-drawer-open, .ant-select-open, .ant-dropdown:not(.ant-dropdown-hidden), .ant-popover:not(.ant-popover-hidden), .ant-image-preview-wrap')) return
      if (expanded) {
        setExpanded(false)
        writeFlag(DOCK_EXPAND_FLAG, false)
        return
      }
      const active = document.activeElement
      if (active instanceof Element && active.closest('textarea, input, .lecture-cell-editor')) return
      closeDock()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, expanded, closeDock])

  const toggleExpand = (): void => {
    setExpanded((cur) => {
      writeFlag(DOCK_EXPAND_FLAG, !cur)
      return !cur
    })
  }

  // 窗口 resize / 整页缩放都会改变布局视口：把悬浮窗收进视口
  useEffect(() => {
    const onResize = (): void => {
      setRect((cur) => {
        const next = clampDockRect(cur, layoutViewport())
        if (next !== cur) saveDockRect(next)
        return next
      })
      setBubblePos((cur) => {
        if (!cur) return cur
        const next = clampBubblePos(cur, layoutViewport())
        if (next.x !== cur.x || next.y !== cur.y) saveBubblePos(next)
        return next
      })
    }
    window.addEventListener('resize', onResize)
    const unsubscribe = subscribeZoomPreferences(onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      unsubscribe()
    }
  }, [])

  const startDrag = (mode: DockDrag['mode'], edge?: ResizeEdge) => (e: ReactPointerEvent<HTMLElement>): void => {
    if (e.button !== 0 || !e.isPrimary) return
    // 标题栏上的控件（缩放/收起）不触发拖动
    if (mode === 'move' && (e.target as Element).closest('button')) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    if (expanded && mode === 'move') {
      // 全屏撕出：以指针为窗体抓取点，退出全屏并续上移动会话（松手前一直跟手）
      const zoom = getAppZoom()
      const torn = clampDockRect(
        { x: e.clientX / zoom - rect.width / 2, y: e.clientY / zoom - 16, width: rect.width, height: rect.height },
        layoutViewport(),
      )
      setExpanded(false)
      writeFlag(DOCK_EXPAND_FLAG, false)
      setRect(torn)
      drag.current = { mode, edge, x: e.clientX, y: e.clientY, rect: torn }
    } else {
      drag.current = { mode, edge, x: e.clientX, y: e.clientY, rect }
    }
    document.body.classList.add('is-assistant-dragging')
  }
  const moveDrag = (e: ReactPointerEvent<HTMLElement>): void => {
    const session = drag.current
    if (!session || !e.isPrimary) return
    const zoom = getAppZoom()
    const dx = (e.clientX - session.x) / zoom
    const dy = (e.clientY - session.y) / zoom
    const viewport = layoutViewport()
    setRect(session.mode === 'move'
      ? clampDockRect({ ...session.rect, x: session.rect.x + dx, y: session.rect.y + dy }, viewport)
      : resizeFloatRect(session.rect, session.edge ?? 'se', dx, dy, viewport, { minWidth: DOCK_MIN_WIDTH, minHeight: DOCK_MIN_HEIGHT }))
  }
  const endDrag = (): void => {
    if (!drag.current) return
    drag.current = null
    document.body.classList.remove('is-assistant-dragging')
    setRect((cur) => {
      saveDockRect(cur)
      return cur
    })
  }

  useEffect(() => () => {
    document.body.classList.remove('is-assistant-dragging')
  }, [])

  // ---------- 气泡拖动：按住拖到任意位置，松手持久化；没拖动才算点击展开 ----------
  const startBubbleDrag = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    if (e.button !== 0 || !e.isPrimary) return
    const rectNow = e.currentTarget.getBoundingClientRect()
    const zoom = getAppZoom()
    bubbleDraggedRef.current = false
    bubbleDrag.current = {
      startX: e.clientX,
      startY: e.clientY,
      originX: rectNow.left / zoom,
      originY: rectNow.top / zoom,
      moved: false,
    }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const moveBubbleDrag = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    const session = bubbleDrag.current
    if (!session || !e.isPrimary) return
    const zoom = getAppZoom()
    const dx = (e.clientX - session.startX) / zoom
    const dy = (e.clientY - session.startY) / zoom
    if (!session.moved && Math.hypot(dx, dy) < BUBBLE_CLICK_SLOP) return
    session.moved = true
    setBubblePos(clampBubblePos({ x: session.originX + dx, y: session.originY + dy }, layoutViewport()))
  }
  const endBubbleDrag = (): void => {
    const session = bubbleDrag.current
    if (!session) return
    bubbleDrag.current = null
    if (session.moved) {
      bubbleDraggedRef.current = true
      setBubblePos((cur) => {
        if (cur) saveBubblePos(cur)
        return cur
      })
    }
  }
  const onBubbleClick = (): void => {
    if (bubbleDraggedRef.current) {
      bubbleDraggedRef.current = false
      return
    }
    openDock()
  }

  return createPortal(
    open ? (
      <div
        ref={rootRef}
        className={`assistant-dock${expanded ? ' is-expanded' : ''}`}
        role="dialog"
        aria-label="AI 助手（常驻悬浮窗）"
        style={expanded ? undefined : { left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
      >
        <div
          className="assistant-dock-header"
          onPointerDown={startDrag('move')}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onLostPointerCapture={endDrag}
        >
          <span className="assistant-dock-title">
            <RobotOutlined /> AI 助手
            {streaming && <LoadingOutlined className="assistant-dock-stream" />}
          </span>
          <span className="assistant-dock-actions">
            <ZoomControl kind="reply" compact />
            <Tooltip title={expanded ? '退出全屏（Esc）' : '全屏展开（铺满视口）'}>
              <Button
                size="small"
                type="text"
                icon={expanded ? <CompressOutlined /> : <ExpandOutlined />}
                onClick={toggleExpand}
                aria-label={expanded ? '退出全屏' : '全屏展开'}
              />
            </Tooltip>
            <Tooltip title="收起为气泡（Esc）；会话与生成不中断">
              <Button size="small" type="text" icon={<MinusOutlined />} onClick={closeDock} aria-label="收起 AI 助手" />
            </Tooltip>
          </span>
        </div>
        <div className="assistant-dock-body">
          <ErrorBoundary>
            <Suspense fallback={<div className="muted-note" style={{ padding: 16 }}>正在加载 AI 助手…</div>}>
              <Assistant />
            </Suspense>
          </ErrorBoundary>
        </div>
        {!expanded && (
          <WindowResizeHandles
            prefix="assistant-dock"
            onPointerDown={(edge) => startDrag('resize', edge)}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
          />
        )}
      </div>
    ) : (
      <Tooltip title="AI 助手：点击展开，可拖动位置（会话与生成不中断）" placement="left">
        <button
          type="button"
          className="assistant-dock-bubble"
          aria-label="展开 AI 助手（可拖动位置）"
          style={bubblePos ? { left: bubblePos.x, top: bubblePos.y, right: 'auto', bottom: 'auto' } : undefined}
          onPointerDown={startBubbleDrag}
          onPointerMove={moveBubbleDrag}
          onPointerUp={endBubbleDrag}
          onLostPointerCapture={endBubbleDrag}
          onClick={onBubbleClick}
        >
          <RobotOutlined />
          {streaming && <LoadingOutlined className="assistant-dock-bubble-stream" />}
        </button>
      </Tooltip>
    ),
    document.body,
  )
}
