/**
 * 讲解画板悬浮窗的几何计算（纯函数，组件文件只导出组件——fast-refresh 约束）。
 *
 * 坐标一律用「布局像素」：应用整体挂在 html { zoom: var(--app-zoom) } 下，
 * 屏幕坐标（clientX/innerWidth）须除以 zoom 才能与 fixed 元素的 left/top 同系。
 */

/** 悬浮窗最小尺寸：再小回放控件就挤不下了 */
export const FLOAT_MIN_WIDTH = 320
export const FLOAT_MIN_HEIGHT = 280
/** 距视口边缘的留白 */
const FLOAT_MARGIN = 8

export interface FloatRect {
  x: number
  y: number
  width: number
  height: number
}

export interface ViewportSize {
  width: number
  height: number
}

/** 首次拖出时的默认尺寸：不超过视口的 85%（小屏幕上不会一开窗就溢出） */
export function defaultFloatRect(viewport: ViewportSize): FloatRect {
  const width = Math.min(520, Math.max(FLOAT_MIN_WIDTH, Math.round(viewport.width * 0.85)))
  const height = Math.min(620, Math.max(FLOAT_MIN_HEIGHT, Math.round(viewport.height * 0.85)))
  return {
    x: Math.max(FLOAT_MARGIN, viewport.width - width - 24),
    y: Math.max(FLOAT_MARGIN, Math.round((viewport.height - height) / 2)),
    width,
    height,
  }
}

/**
 * 把矩形收进视口：先按视口缩尺寸（保底 MIN），再夹位置。
 * 拖拽移动、边/角缩放、窗口 resize、恢复持久化位置都走这里——
 * 悬浮窗任何时刻都不允许整个跑出屏幕（标题栏拖手必须始终可够到）。
 */
export function clampFloatRect(
  rect: FloatRect,
  viewport: ViewportSize,
  limits?: { minWidth?: number; minHeight?: number },
): FloatRect {
  const minWidth = limits?.minWidth ?? FLOAT_MIN_WIDTH
  const minHeight = limits?.minHeight ?? FLOAT_MIN_HEIGHT
  const width = Math.min(Math.max(rect.width, minWidth), Math.max(minWidth, viewport.width - FLOAT_MARGIN * 2))
  const height = Math.min(Math.max(rect.height, minHeight), Math.max(minHeight, viewport.height - FLOAT_MARGIN * 2))
  const maxX = Math.max(FLOAT_MARGIN, viewport.width - width - FLOAT_MARGIN)
  const maxY = Math.max(FLOAT_MARGIN, viewport.height - height - FLOAT_MARGIN)
  return {
    x: Math.min(Math.max(rect.x, FLOAT_MARGIN), maxX),
    y: Math.min(Math.max(rect.y, FLOAT_MARGIN), maxY),
    width,
    height,
  }
}

/** localStorage 恢复时的结构校验：字段齐全且为有限数才认（半截/旧格式数据回退默认） */
export function isValidFloatRect(value: unknown): value is FloatRect {
  if (typeof value !== 'object' || value === null) return false
  const rect = value as Record<string, unknown>
  return (['x', 'y', 'width', 'height'] as const).every(
    (key) => typeof rect[key] === 'number' && Number.isFinite(rect[key]),
  )
}

/** 缩放方位：四条边 + 四个角（助手悬浮窗与画板悬浮窗共用同一套边缘缩放语言） */
export type ResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

export const RESIZE_EDGES: readonly ResizeEdge[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']

const EDGE_LABELS: Record<ResizeEdge, string> = {
  n: '上边缘',
  s: '下边缘',
  e: '右边缘',
  w: '左边缘',
  ne: '右上角',
  nw: '左上角',
  se: '右下角',
  sw: '左下角',
}

/** 缩放把手的无障碍标签 */
export function resizeEdgeLabel(edge: ResizeEdge): string {
  return `拖拽${EDGE_LABELS[edge]}调整悬浮窗大小`
}

/**
 * 按方位缩放：拖哪条边哪条边动，对边钉住不动（se 即旧的右下角行为）。
 * 达到最小尺寸后继续拖，被拖的边停在原地（对边不跟着跑）；
 * 顶到视口边缘同理——被拖边最多贴到留白线，不会把窗体推走。
 * 视口比 MIN 还小时退化为「钉住对边、向右/下伸到 MIN」，再交给 clampFloatRect。
 */
export function resizeFloatRect(
  rect: FloatRect,
  edge: ResizeEdge,
  dx: number,
  dy: number,
  viewport: ViewportSize,
  limits?: { minWidth?: number; minHeight?: number },
): FloatRect {
  const minWidth = limits?.minWidth ?? FLOAT_MIN_WIDTH
  const minHeight = limits?.minHeight ?? FLOAT_MIN_HEIGHT
  const maxWidth = Math.max(minWidth, viewport.width - FLOAT_MARGIN * 2)
  const maxHeight = Math.max(minHeight, viewport.height - FLOAT_MARGIN * 2)
  let { x, y, width, height } = rect
  if (edge.includes('e')) {
    width = Math.min(Math.max(rect.width + dx, minWidth), maxWidth, Math.max(minWidth, viewport.width - FLOAT_MARGIN - rect.x))
  }
  if (edge.includes('s')) {
    height = Math.min(Math.max(rect.height + dy, minHeight), maxHeight, Math.max(minHeight, viewport.height - FLOAT_MARGIN - rect.y))
  }
  if (edge.includes('w')) {
    const right = rect.x + rect.width
    width = Math.min(Math.max(rect.width - dx, minWidth), Math.max(minWidth, right - FLOAT_MARGIN))
    x = right - width
  }
  if (edge.includes('n')) {
    const bottom = rect.y + rect.height
    height = Math.min(Math.max(rect.height - dy, minHeight), Math.max(minHeight, bottom - FLOAT_MARGIN))
    y = bottom - height
  }
  return clampFloatRect({ x, y, width, height }, viewport, limits)
}

/**
 * 悬浮窗给「对话输入区」让位：引用/聚焦输入框时若压住底部 reserve 高度带，
 * 先尽量上移，移不开再压缩高度（保底 MIN），保证输入框与引用条始终可点。
 * 不相交时原样返回（保持引用相等，避免无谓重渲染）。
 */
export function avoidRect(rect: FloatRect, reserve: number, viewport: ViewportSize): FloatRect {
  if (reserve <= 0) return rect
  const bottomLimit = viewport.height - reserve
  if (rect.y + rect.height <= bottomLimit) return rect
  const y = Math.max(FLOAT_MARGIN, bottomLimit - rect.height)
  const height = Math.max(FLOAT_MIN_HEIGHT, Math.min(rect.height, bottomLimit - y))
  if (y === rect.y && height === rect.height) return rect
  return clampFloatRect({ ...rect, y, height }, viewport)
}
