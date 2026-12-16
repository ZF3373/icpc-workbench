/**
 * 悬浮窗四边 + 四角缩放把手（助手悬浮窗与画板悬浮窗共用）。
 *
 * 8 个透明命中条/角块叠在窗体边缘（样式见 index.css「边缘缩放把手」段），
 * 指针会话（按下/移动/松手）由窗体组件持有——这里只负责渲染与转发事件，
 * 角块排最后保证叠在边条之上，斜纹角标沿用旧的右下角视觉提示。
 */
import type { PointerEvent as ReactPointerEvent } from 'react'
import { RESIZE_EDGES, resizeEdgeLabel, type ResizeEdge } from '../lectureCanvas/floatLayout'

interface WindowResizeHandlesProps {
  /** 类名前缀：assistant-dock / lecture-float */
  prefix: string
  onPointerDown: (edge: ResizeEdge) => (event: ReactPointerEvent<HTMLElement>) => void
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void
  onPointerUp: () => void
}

export default function WindowResizeHandles({ prefix, onPointerDown, onPointerMove, onPointerUp }: WindowResizeHandlesProps) {
  return (
    <>
      {RESIZE_EDGES.map((edge) => (
        <div
          key={edge}
          className={`${prefix}-resize ${prefix}-resize-${edge}`}
          role="separator"
          aria-orientation={edge === 'n' || edge === 's' ? 'horizontal' : 'vertical'}
          aria-label={resizeEdgeLabel(edge)}
          onPointerDown={onPointerDown(edge)}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onLostPointerCapture={onPointerUp}
        />
      ))}
    </>
  )
}
