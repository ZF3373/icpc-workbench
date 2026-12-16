/**
 * 「拖边缘撕出悬浮窗」的判定（纯函数，组件文件只导出组件——fast-refresh 约束）。
 *
 * 分屏画板的左缘拖手本职是调宽：往左拖变宽、往右拖变窄。
 * 宽度已经到最小值后**继续往右拖**超过阈值，语义升级为「把画板从分屏里撕出来」——
 * 松手即变悬浮窗，窗体跟着指针走（浏览器拖标签页撕出新窗的同一套心智）。
 */

/** 到最小宽后继续往右拖多少布局像素才触发撕出（防误触：普通调宽不会越过这么多） */
export const TEAR_OUT_THRESHOLD = 72

/** 撕出后会话：记录起点与是否已越过阈值（越过前仍是普通调宽） */
export interface TearDrag {
  startX: number
  startWidth: number
  torn: boolean
}

/**
 * 指针移动一步：返回调宽用的新宽度与更新后的会话。
 * rawWidth 是按位移算出的未夹取宽度；低于 MIN 的部分累积为「往右多拖的距离」，
 * 越过阈值即标记 torn（单向：一旦决定撕出，本次拖拽不再回到调宽）。
 */
export function tearDragMove(
  drag: TearDrag,
  clientX: number,
  zoom: number,
  minWidth: number,
  maxWidth: number,
): { width: number; drag: TearDrag } {
  const rawWidth = drag.startWidth + (drag.startX - clientX) / zoom
  const width = Math.min(maxWidth, Math.max(minWidth, Math.round(rawWidth)))
  const torn = drag.torn || minWidth - rawWidth > TEAR_OUT_THRESHOLD
  return { width, drag: { ...drag, torn } }
}

/** 松手时是否应撕出为悬浮窗 */
export function shouldTearOut(drag: TearDrag | null): boolean {
  return drag !== null && drag.torn
}
