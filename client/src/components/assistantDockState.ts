/**
 * AI 助手常驻悬浮窗的几何与默认布局（纯函数，组件文件只导出组件——fast-refresh 约束）。
 *
 * 复用讲解画板 floatLayout 的视口夹取（坐标一律「布局像素」：屏幕坐标须除以 --app-zoom），
 * 只覆写最小尺寸与首次开窗的默认几何——助手要装下消息流 + 输入框，比画板悬浮窗大一档。
 */
import { clampFloatRect, isValidFloatRect, type FloatRect, type ViewportSize } from '../lectureCanvas/floatLayout'
import { isTauriShell } from '../externalLinks'
import { readJson, writeFlag, writeJson } from '../persistence'
import { AI_DEEP_PARAMS, isAssistantWindowDocument, openGlobalAssistant } from './assistantGlobal'

export { AI_DEEP_PARAMS }

/** 是否常驻展开（默认 true：常驻悬浮窗是主形态，收起只留角落气泡） */
export const DOCK_OPEN_FLAG = 'icpc-assistant-dock-open'
/** 窗口几何（拖动/缩放后持久化） */
export const DOCK_RECT_KEY = 'icpc-assistant-dock-rect'
/** 全屏展开（与讲解画板全屏同一交互语言；Esc 先退全屏再收起） */
export const DOCK_EXPAND_FLAG = 'icpc-assistant-dock-expand'
/** 收起态气泡的位置（可拖动；null = 默认右下角） */
export const DOCK_BUBBLE_POS_KEY = 'icpc-assistant-dock-bubble-pos'
/** 唤起事件：侧边栏「AI 助手」菜单项 / 深链 / 其他页面入口共用 */
export const DOCK_OPEN_EVENT = 'icpc-assistant-open'

/** 再小输入框和状态栏就挤不下了 */
export const DOCK_MIN_WIDTH = 380
export const DOCK_MIN_HEIGHT = 360
const DOCK_MARGIN = 12

const LIMITS = { minWidth: DOCK_MIN_WIDTH, minHeight: DOCK_MIN_HEIGHT }

/** 首次展开：靠右停靠的窄窗（宽 400），不再默认占掉小半个屏幕；要大视野用全屏 */
export function defaultDockRect(viewport: ViewportSize): FloatRect {
  const width = Math.min(400, Math.max(DOCK_MIN_WIDTH, viewport.width - DOCK_MARGIN * 2))
  const height = Math.min(640, Math.max(DOCK_MIN_HEIGHT, viewport.height - DOCK_MARGIN * 2 - 48))
  return {
    x: Math.max(DOCK_MARGIN, viewport.width - width - 20),
    y: Math.max(DOCK_MARGIN, viewport.height - height - 20),
    width,
    height,
  }
}

/** 任何时刻整窗留在视口内（拖动、缩放、窗口 resize、恢复持久化都走这里） */
export function clampDockRect(rect: FloatRect, viewport: ViewportSize): FloatRect {
  return clampFloatRect(rect, viewport, LIMITS)
}

/** localStorage 恢复：结构合法才认，且按当前视口重新夹取 */
export function loadDockRect(viewport: ViewportSize): FloatRect {
  const saved = readJson<FloatRect>(DOCK_RECT_KEY)
  return clampDockRect(isValidFloatRect(saved) ? saved : defaultDockRect(viewport), viewport)
}

export function saveDockRect(rect: FloatRect): void {
  writeJson(DOCK_RECT_KEY, rect)
}

/** 常驻默认展开；用户显式收起过才记忆为收起 */
export function readDockOpen(): boolean {
  try {
    return localStorage.getItem(DOCK_OPEN_FLAG) !== '0'
  } catch {
    return true
  }
}

export function writeDockOpen(open: boolean): void {
  writeFlag(DOCK_OPEN_FLAG, open)
}

/** 气泡位置（布局像素，左上角）；结构不合法回退 null（默认右下角） */
export function loadBubblePos(): { x: number; y: number } | null {
  const saved = readJson<{ x: number; y: number }>(DOCK_BUBBLE_POS_KEY)
  if (!saved || typeof saved.x !== 'number' || typeof saved.y !== 'number' || !Number.isFinite(saved.x) || !Number.isFinite(saved.y)) return null
  return saved
}

/** 把气泡夹进视口（留 8px 边距，任何时刻都够得到） */
export function clampBubblePos(pos: { x: number; y: number }, viewport: ViewportSize): { x: number; y: number } {
  const size = 48
  const margin = 8
  return {
    x: Math.min(Math.max(pos.x, margin), Math.max(margin, viewport.width - size - margin)),
    y: Math.min(Math.max(pos.y, margin), Math.max(margin, viewport.height - size - margin)),
  }
}

export function saveBubblePos(pos: { x: number; y: number }): void {
  writeJson(DOCK_BUBBLE_POS_KEY, pos)
}

/** 唤起常驻助手（展开并聚焦输入框）；dock 未挂载时事件被丢弃，由深链兜底 */
export function requestAssistantOpen(): void {
  // 桌面壳：主窗口唤起独立全局窗口；助手窗口内部只走本地事件，避免自我 invoke 循环
  if (isTauriShell() && !isAssistantWindowDocument()) {
    openGlobalAssistant()
    return
  }
  window.dispatchEvent(new CustomEvent(DOCK_OPEN_EVENT))
}

/**
 * 把 `/ai?…` 深链改写到当前路由：Assistant 常驻挂载、监听的是全局 URL，
 * 参数落在哪个路径都能被消费；整页跳转到 /ai 的旧行为会渲染空白内容区。
 * 无参数的纯唤起返回 null（只开窗口，不动路由）。
 */
export function dockDeepLinkSearch(currentSearch: string, aiSearch: string): string | null {
  const incoming = new URLSearchParams(aiSearch)
  if (!AI_DEEP_PARAMS.some((key) => incoming.has(key))) return null
  const next = new URLSearchParams(currentSearch)
  for (const key of AI_DEEP_PARAMS) {
    const value = incoming.get(key)
    if (value !== null) next.set(key, value)
  }
  return next.toString()
}
