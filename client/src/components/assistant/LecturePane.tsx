/**
 * 交互讲解分屏（画板右栏）：订阅当前画板的消息派生事件流，交给 LectureCanvas 回放。
 *
 * 画板级事件流：把当前画板 assistant 消息的 content 按序传给 LectureCanvas，
 * 同一画板跨轮次累积；新建画板/切换画板的操作由上层注入并持久化。
 *
 * 自由调节大小：
 * - 拖拽左边缘改栏宽（280–760px，localStorage 持久化，双击复位）
 * - 宽度到最小后继续往右拖过阈值：直接把画板「撕出」为悬浮窗（松手即成窗，跟手移动）
 * - 画板内容缩放（50–200%，工具栏 −/+/重置 或 Alt+滚轮，持久化），
 *   只缩 SVG/面板内容，不动整页 --app-zoom
 * - 画板可拖出为悬浮窗（LectureCanvas 内实现）：标题栏拖动位置、四边四角缩放，
 *   分屏原位留占位提示，可随时收回
 *
 * 「问 AI 这一步」：画板里点选格子后，onAsk 把画板引用问题交给上层
 * （添加引用，确认后发送）。
 */
import { memo, useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { getAppZoom } from '../../appZoom'
import { writeJson } from '../../persistence'
import LectureCanvas, { type LectureCanvasProps } from '../../lectureCanvas/LectureCanvas'
import { shouldTearOut, tearDragMove, type TearDrag } from '../../lectureCanvas/tearOut'

export type LecturePaneProps = Omit<LectureCanvasProps, 'scale' | 'onScale' | 'onResetScale'>

/** 栏宽与内容缩放的持久化键与界限 */
const WIDTH_KEY = 'icpc-lecture-pane-width'
const SCALE_KEY = 'icpc-lecture-scale'
export const MIN_WIDTH = 280
export const MAX_WIDTH = 760
export const MIN_SCALE = 50
export const MAX_SCALE = 200
export const SCALE_STEP = 10
export const DEFAULT_WIDTH = 560

function readWidth(): number {
  try {
    const v = Number(localStorage.getItem(WIDTH_KEY))
    if (Number.isFinite(v) && v >= MIN_WIDTH && v <= MAX_WIDTH) return v
  } catch {
    /* 忽略 */
  }
  return DEFAULT_WIDTH
}

function readScale(): number {
  try {
    const v = Number(localStorage.getItem(SCALE_KEY))
    if (Number.isFinite(v) && v >= MIN_SCALE && v <= MAX_SCALE) return v
  } catch {
    /* 忽略 */
  }
  return 100
}

function LecturePaneInner(props: LecturePaneProps) {
  const [width, setWidth] = useState(readWidth)
  const [scale, setScale] = useState(readScale)
  const drag = useRef<TearDrag | null>(null)
  /** 拖拽末次指针位置（撕出时悬浮窗跟着指针落位） */
  const lastPointer = useRef({ x: 0, y: 0 })
  /** 画板注册的撕出入口：阈值触发时调用，画板在指针处变悬浮窗 */
  const tearRef = useRef<((clientX: number, clientY: number) => void) | null>(null)
  /** 撕出预览态：拖手高亮 + 提示文案 */
  const [tearing, setTearing] = useState(false)
  const registerTearOut = useCallback((tear: (clientX: number, clientY: number) => void) => {
    tearRef.current = tear
    return () => { tearRef.current = null }
  }, [])

  useEffect(() => () => {
    document.body.classList.remove('is-lecture-resizing')
  }, [])

  // Alt+滚轮 缩放画板内容（capture 在 appZoom 之前判断，命中画板就消费掉）
  useEffect(() => {
    const onWheel = (e: WheelEvent): void => {
      if (!e.altKey || e.deltaY === 0) return
      const target = e.target instanceof Element ? e.target : null
      if (!target?.closest('.lecture-pane, .lecture-fullscreen, .lecture-float')) return
      e.preventDefault()
      e.stopPropagation()
      setScale((cur) => {
        const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, cur + (e.deltaY < 0 ? SCALE_STEP : -SCALE_STEP)))
        try {
          localStorage.setItem(SCALE_KEY, String(next))
        } catch {
          /* 忽略 */
        }
        return next
      })
    }
    window.addEventListener('wheel', onWheel, { capture: true, passive: false })
    return () => window.removeEventListener('wheel', onWheel, true)
  }, [])

  /** 工具栏 −/+：同样走持久化（与 Alt+滚轮 / 重置共用一份存储） */
  const changeScale = useCallback((next: number) => {
    const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, next))
    setScale(clamped)
    try {
      localStorage.setItem(SCALE_KEY, String(clamped))
    } catch {
      /* 忽略 */
    }
  }, [])

  const resetScale = useCallback(() => {
    changeScale(100)
  }, [changeScale])

  return (
    <aside
      className={`lecture-pane${tearing ? ' is-tearing' : ''}`}
      aria-label="交互讲解画板"
      style={{ width, ['--lecture-scale' as string]: scale / 100 }}
      data-lecture-scale={scale}
      data-tear-hint={tearing ? '松手撕出为悬浮窗' : undefined}
    >
      <div
        className="lecture-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整画板宽度；到最窄后继续右拖可撕出悬浮窗"
        title="拖拽调宽；到最窄后继续右拖，松手撕出为悬浮窗"
        onPointerDown={(e: ReactPointerEvent<HTMLDivElement>) => {
          if (e.button !== 0 || !e.isPrimary) return
          e.currentTarget.setPointerCapture(e.pointerId)
          drag.current = { startX: e.clientX, startWidth: e.currentTarget.parentElement?.offsetWidth ?? width, torn: false }
          lastPointer.current = { x: e.clientX, y: e.clientY }
          document.body.classList.add('is-lecture-resizing')
        }}
        onPointerMove={(e: ReactPointerEvent<HTMLDivElement>) => {
          if (!drag.current || !e.isPrimary) return
          lastPointer.current = { x: e.clientX, y: e.clientY }
          const moved = tearDragMove(drag.current, e.clientX, getAppZoom(), MIN_WIDTH, MAX_WIDTH)
          drag.current = moved.drag
          setWidth(moved.width)
          setTearing(moved.drag.torn)
        }}
        onLostPointerCapture={() => {
          const session = drag.current
          drag.current = null
          document.body.classList.remove('is-lecture-resizing')
          setTearing(false)
          if (shouldTearOut(session) && tearRef.current) {
            tearRef.current(lastPointer.current.x, lastPointer.current.y)
            return
          }
          writeJson(WIDTH_KEY, width)
        }}
        onDoubleClick={() => {
          setWidth(DEFAULT_WIDTH)
          writeJson(WIDTH_KEY, DEFAULT_WIDTH)
        }}
      />
      <LectureCanvas
        {...props}
        onScale={changeScale}
        scale={scale}
        onResetScale={resetScale}
        onTearOutRegister={registerTearOut}
      />
    </aside>
  )
}

const LecturePane = memo(LecturePaneInner)
export default LecturePane
