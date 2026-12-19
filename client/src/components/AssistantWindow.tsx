/**
 * 桌面端全局 AI 助手原生窗口内的根组件（`?assistantWindow=1`）。
 *
 * - 气泡态（60×60）：圆形悬浮球，点击展开、按住拖动；生成中带旋转角标；
 * - 展开态：自绘标题栏（拖动/收起为气泡/隐藏）+ Assistant 页面；八向缩放由
 *   原生 `start_resize_dragging` 完成，WebView 只负责命中区；
 * - 主窗口发来的深链通过同源 localStorage 桥接，合并进 MemoryRouter 的 search，
 *   由 Assistant 自身的深链消费逻辑处理。
 */
import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { Button, Tooltip } from 'antd'
import { CloseOutlined, LoadingOutlined, MinusOutlined, RobotOutlined } from '@ant-design/icons'
import ErrorBoundary from './ErrorBoundary'
import { getChatViewSnapshot, subscribeChat } from '../pages/chatStore'
import {
  assistantShortcutLabel,
  subscribeAssistantDeepLink,
  tauriInvoke,
} from './assistantGlobal'

const Assistant = lazy(() => import('../pages/Assistant'))

const RESIZE_EDGES = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'] as const
type ResizeEdge = (typeof RESIZE_EDGES)[number]

/** 气泡窗 60×60 逻辑像素；留出余量避免高 DPI 取整误差 */
const BUBBLE_VIEWPORT_MAX = 96
/** 位移超过 5 物理像素才算拖动，否则抬起即展开 */
const BUBBLE_DRAG_SLOP = 5
const FOCUS_RETRY_DELAYS = [60, 180, 400, 800, 1400]

interface BubblePress {
  pointerId: number
  startX: number
  startY: number
  dragging: boolean
}

function isBubbleViewport(): boolean {
  return window.innerWidth <= BUBBLE_VIEWPORT_MAX && window.innerHeight <= BUBBLE_VIEWPORT_MAX
}

function focusComposer(retryDelays: readonly number[] = FOCUS_RETRY_DELAYS): void {
  let done = false
  const tryFocus = (): void => {
    if (done) return
    const input = document.querySelector<HTMLTextAreaElement>(
      '.assistant-window-body .plan-chat-input textarea',
    )
    if (!input) return
    done = true
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
  }
  tryFocus()
  if (done) return
  retryDelays.forEach((delay) => window.setTimeout(tryFocus, delay))
}

export default function AssistantWindow() {
  const loc = useLocation()
  const nav = useNavigate()
  const [bubble, setBubble] = useState(isBubbleViewport)
  const chat = useSyncExternalStore(subscribeChat, getChatViewSnapshot)
  const streaming = chat.sendingIds.size > 0

  const locRef = useRef(loc)
  const navRef = useRef(nav)
  locRef.current = loc
  navRef.current = nav

  const bubblePressRef = useRef<BubblePress | null>(null)

  // 原生窗口在气泡/展开间切换尺寸时同步视图形态
  useEffect(() => {
    const onResize = (): void => setBubble(isBubbleViewport())
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  // 主窗口深链 → MemoryRouter search（保留已有参数，仅覆盖新到的 AI 参数）
  useEffect(
    () =>
      subscribeAssistantDeepLink((search) => {
        const incoming = new URLSearchParams(search)
        const next = new URLSearchParams(locRef.current.search)
        incoming.forEach((value, key) => next.set(key, value))
        navRef.current(
          { pathname: locRef.current.pathname, search: next.toString() },
          { replace: true },
        )
      }),
    [],
  )

  // 展开后聚焦输入框（Assistant 为懒加载，分几次短重试等输入区出现）
  useEffect(() => {
    if (!bubble) focusComposer()
  }, [bubble])

  // 窗口从隐藏/后台恢复：若焦点停在标题栏按钮或 body，回到输入框，直接可打字
  useEffect(() => {
    const onWindowFocus = (): void => {
      if (isBubbleViewport()) return
      const active = document.activeElement
      const atRest =
        !active ||
        active === document.body ||
        (active instanceof Element && !!active.closest('.assistant-window-header'))
      if (atRest) focusComposer([0, 80, 240])
    }
    window.addEventListener('focus', onWindowFocus)
    return () => window.removeEventListener('focus', onWindowFocus)
  }, [])

  // Esc：先退弹层；输入中不抢；否则收起为气泡
  useEffect(() => {
    if (bubble) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (
        document.querySelector(
          '.ant-modal-wrap:not([style*="display: none"]), .ant-drawer-open, .ant-select-open, .ant-dropdown:not(.ant-dropdown-hidden), .ant-popover:not(.ant-popover-hidden), .ant-image-preview-wrap',
        )
      ) {
        return
      }
      const active = document.activeElement
      if (active instanceof Element && active.closest('textarea, input, .lecture-cell-editor')) return
      void tauriInvoke('collapse_assistant_window')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [bubble])

  const onBubblePointerDown = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    if (event.button !== 0 || !event.isPrimary) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    bubblePressRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      dragging: false,
    }
  }

  const onBubblePointerMove = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    const press = bubblePressRef.current
    if (!press || press.pointerId !== event.pointerId || press.dragging) return
    if (Math.hypot(event.clientX - press.startX, event.clientY - press.startY) < BUBBLE_DRAG_SLOP) {
      return
    }
    press.dragging = true
    event.preventDefault()
    void tauriInvoke('assistant_window_drag')
  }

  const onBubblePointerUp = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    const press = bubblePressRef.current
    if (!press || press.pointerId !== event.pointerId) return
    bubblePressRef.current = null
    if (press.dragging) return
    void tauriInvoke('open_assistant_window')
  }

  const onBubblePointerCancel = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    const press = bubblePressRef.current
    if (press && press.pointerId === event.pointerId) bubblePressRef.current = null
  }

  if (bubble) {
    const shortcut = assistantShortcutLabel()
    return (
      <div className="assistant-window-bubble-stage">
        <button
          type="button"
          className="assistant-window-bubble"
          aria-label="展开 AI 助手（可拖动位置）"
          title={`AI 助手：点击展开，按住拖动（${shortcut} 呼出/隐藏）`}
          onPointerDown={onBubblePointerDown}
          onPointerMove={onBubblePointerMove}
          onPointerUp={onBubblePointerUp}
          onPointerCancel={onBubblePointerCancel}
          onLostPointerCapture={onBubblePointerCancel}
          onContextMenu={(event) => event.preventDefault()}
        >
          <RobotOutlined />
          {streaming && <LoadingOutlined className="assistant-window-bubble-stream" spin />}
        </button>
      </div>
    )
  }

  const onHeaderPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || !event.isPrimary) return
    if (event.target instanceof Element && event.target.closest('button')) return
    event.preventDefault()
    void tauriInvoke('assistant_window_drag')
  }

  const onResizePointerDown =
    (edge: ResizeEdge) =>
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      if (event.button !== 0 || !event.isPrimary) return
      event.preventDefault()
      event.stopPropagation()
      void tauriInvoke('assistant_window_resize', { edge })
    }

  return (
    <div className="assistant-window-root">
      <div
        className="assistant-window-header"
        onPointerDown={onHeaderPointerDown}
        onContextMenu={(event) => event.preventDefault()}
      >
        <span className="assistant-window-title">
          <RobotOutlined />
          AI 助手
          {streaming && (
            <span className="assistant-window-stream">
              <LoadingOutlined spin />
              生成中
            </span>
          )}
        </span>
        <span className="assistant-window-actions">
          <Tooltip title="收起为悬浮球（Esc）">
            <Button
              size="small"
              type="text"
              icon={<MinusOutlined />}
              aria-label="收起为悬浮球"
              onClick={() => void tauriInvoke('collapse_assistant_window')}
            />
          </Tooltip>
          <Tooltip title={`隐藏（${assistantShortcutLabel()} 再次呼出）`}>
            <Button
              size="small"
              type="text"
              icon={<CloseOutlined />}
              aria-label="隐藏 AI 助手"
              onClick={() => void tauriInvoke('hide_assistant_window')}
            />
          </Tooltip>
        </span>
      </div>
      <div className="assistant-window-body">
        <Suspense
          fallback={
            <div className="assistant-window-loading">
              <LoadingOutlined spin />
              <span>正在加载 AI 助手…</span>
            </div>
          }
        >
          <ErrorBoundary>
            <Assistant />
          </ErrorBoundary>
        </Suspense>
      </div>
      {RESIZE_EDGES.map((edge) => (
        <div
          key={edge}
          className={`assistant-window-resize assistant-window-resize-${edge}`}
          aria-hidden="true"
          onPointerDown={onResizePointerDown(edge)}
        />
      ))}
    </div>
  )
}
