/**
 * 桌面端全局 AI 助手（独立置顶窗口）与主窗口之间的轻量桥接。
 *
 * 两个 WebView 同源但不共享 JS 上下文：
 * - 主窗口 → 助手窗口：localStorage 临时载荷 + 原生 `open_assistant_window`；
 * - 助手窗口 → 主窗口：localStorage 临时载荷 + 原生 `navigate_main_window`。
 *
 * 深链载荷只由消费方读取并删除，StrictMode 双执行与重复 storage 事件通过 id 去重。
 */
import { isTauriShell } from '../externalLinks'

export const ASSISTANT_WINDOW_PARAM = 'assistantWindow'
export const ASSISTANT_DEEP_LINK_KEY = 'icpc-assistant-deep-link-v1'
export const MAIN_NAV_KEY = 'icpc-main-navigate-v1'
/** AI 深链参数（Assistant 消费）：菜单/命令面板拦截时转交给助手窗口 */
export const AI_DEEP_PARAMS = ['plan', 'ask', 'contest', 'problem'] as const

const PAYLOAD_TTL_MS = 15_000

interface AssistantDeepLinkPayload {
  id: string
  search: string
  ts: number
}

interface MainNavigatePayload {
  id: string
  route: string
  ts: number
}

const seenPayloadIds = new Set<string>()

type TauriInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>

function rawInvoke(): TauriInvoke | null {
  const tauri = (window as unknown as { __TAURI__?: { core?: { invoke?: TauriInvoke } } }).__TAURI__
  return tauri?.core?.invoke ?? null
}

/** 调用 Tauri 命令；浏览器环境或调用失败时静默返回 null，不影响页面主流程 */
export async function tauriInvoke<T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T | null> {
  const invoke = rawInvoke()
  if (!invoke) return null
  try {
    return (await invoke(cmd, args)) as T
  } catch {
    return null
  }
}

export function isAssistantWindowDocument(): boolean {
  if (typeof window === 'undefined') return false
  return new URLSearchParams(window.location.search).get(ASSISTANT_WINDOW_PARAM) === '1'
}

function nextPayloadId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
  } catch {
    /* 非安全上下文回退 */
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function writePayload<T extends { id: string; ts: number }>(key: string, payload: T): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(payload))
    return true
  } catch {
    return false
  }
}

function parsePayload<T extends { id: string; ts: number }>(raw: string | null): T | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Partial<T>
    if (!value || typeof value.id !== 'string' || typeof value.ts !== 'number') return null
    if (Date.now() - value.ts > PAYLOAD_TTL_MS) return null
    return value as T
  } catch {
    return null
  }
}

/** 读取并删除挂起载荷：StrictMode 双挂载时第二次为空，不会重复消费 */
function takeStoredPayload<T extends { id: string; ts: number }>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key)
    const payload = parsePayload<T>(raw)
    if (!raw) return null
    localStorage.removeItem(key)
    if (!payload || seenPayloadIds.has(payload.id)) return null
    seenPayloadIds.add(payload.id)
    return payload
  } catch {
    return null
  }
}

function subscribePayload<T extends { id: string; ts: number }>(
  key: string,
  accept: (payload: T) => boolean,
  handler: (payload: T) => void,
): () => void {
  // 先处理挂载前写入的载荷（助手窗口刚创建 / 主窗口刚重载）
  const pending = takeStoredPayload<T>(key)
  if (pending && accept(pending)) handler(pending)

  const onStorage = (event: StorageEvent): void => {
    if (event.key !== key || !event.newValue) return
    const payload = parsePayload<T>(event.newValue)
    if (!payload || seenPayloadIds.has(payload.id) || !accept(payload)) return
    seenPayloadIds.add(payload.id)
    try {
      // 只清掉当前这条；若期间已被更新的载荷覆盖则保留新值给下一次事件
      if (localStorage.getItem(key) === event.newValue) localStorage.removeItem(key)
    } catch {
      /* 存储不可用时忽略 */
    }
    handler(payload)
  }
  window.addEventListener('storage', onStorage)
  return () => window.removeEventListener('storage', onStorage)
}

/** 去掉前导 `?`，只保留 AI 深链参数；没有有效参数时返回 null */
export function normalizeAssistantSearch(deepLink?: string): string | null {
  if (!deepLink) return null
  const raw = deepLink.startsWith('?') ? deepLink.slice(1) : deepLink
  const params = new URLSearchParams(raw)
  const picked = new URLSearchParams()
  for (const key of AI_DEEP_PARAMS) {
    const value = params.get(key)
    if (value !== null) picked.set(key, value)
  }
  const search = picked.toString()
  return search || null
}

/** 从普通页面 search 中摘出 AI 深链参数（保留宿主自己的 query） */
export function collectAiDeepLink(search: string): string | null {
  return normalizeAssistantSearch(search)
}

export function hasAiDeepLink(search: string): boolean {
  if (!search) return false
  const params = new URLSearchParams(search)
  return AI_DEEP_PARAMS.some((key) => params.has(key))
}

/** 移除 AI 深链参数后的 search（宿主 query 原样保留） */
export function stripAiDeepLink(search: string): string {
  const params = new URLSearchParams(search)
  for (const key of AI_DEEP_PARAMS) params.delete(key)
  params.delete(ASSISTANT_WINDOW_PARAM)
  return params.toString()
}

/**
 * 打开/唤起全局助手窗口。传入 deepLink 时把参数暂存给助手窗口消费；
 * 参数不随原生调用传递，避免新窗口 URL 与 storage 双重触发深链。
 */
export function openGlobalAssistant(deepLink?: string): void {
  if (!isTauriShell()) return
  const search = normalizeAssistantSearch(deepLink)
  if (search) {
    writePayload(ASSISTANT_DEEP_LINK_KEY, {
      id: nextPayloadId(),
      search,
      ts: Date.now(),
    } satisfies AssistantDeepLinkPayload)
  }
  void tauriInvoke('open_assistant_window')
}

export function subscribeAssistantDeepLink(handler: (search: string) => void): () => void {
  return subscribePayload<AssistantDeepLinkPayload>(
    ASSISTANT_DEEP_LINK_KEY,
    (payload) => typeof payload.search === 'string' && hasAiDeepLink(payload.search),
    (payload) => handler(payload.search),
  )
}

/** 助手窗口请求主窗口站内跳转（如「设置 → AI 配置」） */
export function requestMainNavigate(route: string): void {
  if (!isTauriShell()) return
  if (!route.startsWith('/') || route.startsWith('//')) return
  writePayload(MAIN_NAV_KEY, {
    id: nextPayloadId(),
    route,
    ts: Date.now(),
  } satisfies MainNavigatePayload)
  void tauriInvoke('navigate_main_window', { route })
}

export function subscribeMainNavigate(handler: (route: string) => void): () => void {
  if (!isTauriShell() || isAssistantWindowDocument()) return () => {}
  return subscribePayload<MainNavigatePayload>(
    MAIN_NAV_KEY,
    (payload) => typeof payload.route === 'string' && payload.route.startsWith('/') && !payload.route.startsWith('//'),
    (payload) => handler(payload.route),
  )
}

export function assistantShortcutLabel(): string {
  if (typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform)) return '⌘⌥I'
  return 'Ctrl+Alt+I'
}
