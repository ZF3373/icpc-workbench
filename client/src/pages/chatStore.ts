/**
 * AI 助手的聊天 store（模块级，useSyncExternalStore 消费）：
 * 会话数据、localStorage 持久化、会话操作全部与 UI 组件解耦。
 *
 * 为什么放模块级而不是 React state：生成中切走页面再回来，async 流式回调仍在
 * 直接写 store——不依赖组件是否挂载；多个组件（主页面/输入区/侧栏行）按各自
 * 粒度订阅（视图快照 / input 字符串），见 getChatViewSnapshot 与 getInputSnapshot。
 */
import type { ChatFileAttachment, PlanChatTurn, TokenUsage } from '../api'
import { readJson, writeJson } from '../persistence.ts'
import { SpeedTracker } from './assistantStats'
import { restoreSessionOrder } from './assistantSessionOrder'
import { forgetSessionFiles } from './sessionFiles'
import { DEFAULT_CANVAS_ID } from '../lectureCanvas/events'


export interface ChatMsg extends PlanChatTurn {
  /**
   * 消息的稳定标识（列表 key 用）。
   *
   * 不能用数组下标：对话导航跳转、尤其「再次编辑后重发」截断数组时，
   * 相邻消息会复用错位的 DOM 与组件状态。历史会话里没有 id 的旧消息在
   * loadFromStorage 里补发（只在页面加载时生成一次，之后随会话一起持久化）。
   */
  id: string
  applied?: boolean
  /** 该消息中已写入模板库的 template-add 草稿下标（按消息内顺序，持久化防重载重复写入） */
  appliedTpl?: number[]
  /** 该消息的 list-create 块是否已导入题单 */
  appliedList?: boolean
  /** 该消息的 plan-create 块是否已生成训练计划 */
  appliedPlan?: boolean
  /** AI 的思维链内容（reasoning_content，如 DeepSeek-R1 / o1 模型） */
  reasoning?: string
  /** 本次回复的 token 用量（服务端 usage 事件） */
  usage?: TokenUsage
  /** 本轮流式生成实测时长（首 delta → 末 delta，毫秒）：与 usage 配合算真实 tok/s */
  durationMs?: number
  /** 该助手消息是一次失败回合（API 报错 / 空中止）：再次编辑时会被剔除，不回传给模型 */
  failed?: boolean
  /** 该助手回复绘制的画板；旧消息缺省时归入默认画板。 */
  canvasId?: string
}
export interface CanvasBoard {
  id: string
  title: string
  createdAt: number
}
export interface ChatSession {
  id: string
  title: string
  messages: ChatMsg[]
  planId: number | undefined
  listId: number | undefined
  /** 赛后复盘关联的比赛（ParticipatedContest.key，如 codeforces:1877），持久化在会话上 */
  contestKey?: string
  /**
   * 交互讲解模式：开启后 AI 在正文中穿插 ```canvas 画图指令，右侧画板同步演示。
   * 持久化在会话上（与 planId/listId 同级）：切回会话恢复当时的讲解形态。
   */
  lectureMode?: boolean
  /** 讲解时是否逐步提问，独立保留在各自的会话里。 */
  guidedLecture?: boolean
  /** 会话内的交互讲解画板；旧会话缺省时所有历史消息都属于默认画板。 */
  canvasBoards?: CanvasBoard[]
  activeCanvasId?: string
  /**
   * 「AI 图解此题」深链带来的题目（platform:problemKey）：随会话持久化，
   * 每轮请求直传服务端加入题面取证清单。与关联计划/题单可并存。
   */
  problemPlatform?: string
  problemKey?: string
  createdAt: number
  updatedAt: number
  pinned: boolean
}

export interface ChatState {
  sessions: ChatSession[]
  activeId: string
  input: string
  /** 正在流式生成的会话 id 集合（支持多会话并行输入输出） */
  sendingIds: Set<string>
}


// ---------- localStorage 持久化 ----------

const STORAGE_KEY = 'icpc-ai-sessions-v1'
export const MAX_SESSIONS = 50

function loadFromStorage(): ChatSession[] {
  const data = readJson<ChatSession[]>(STORAGE_KEY)
  if (!Array.isArray(data)) return []
  return data
    .filter(
      (s) =>
        typeof s.id === 'string' && Array.isArray(s.messages) && typeof s.createdAt === 'number',
    )
    .map((s) => {
      const canvasBoards = normalizeCanvasBoards(s.canvasBoards)
      return {
        id: s.id,
        title: typeof s.title === 'string' ? s.title : '新会话',
        // 旧版本会话没有消息 id：加载时补一次，之后随会话一起落 localStorage。
        // 只在加载时生成，流式追加/截断都不会再改已有消息的 id。
        messages: s.messages.map((m) =>
          m && typeof m === 'object' && typeof m.id === 'string'
            ? { ...m, ...(typeof m.canvasId === 'string' && m.canvasId !== '' ? { canvasId: m.canvasId } : {}) }
            : { ...m, id: newMsgId() },
        ),
        planId: typeof s.planId === 'number' ? s.planId : undefined,
        listId: typeof s.listId === 'number' ? s.listId : undefined,
        contestKey: typeof s.contestKey === 'string' && s.contestKey !== '' ? s.contestKey : undefined,
        lectureMode: !!s.lectureMode || undefined,
        guidedLecture: s.guidedLecture === true || undefined,
        canvasBoards,
        activeCanvasId:
          canvasBoards?.some((b) => b.id === s.activeCanvasId) ? s.activeCanvasId : undefined,
        problemPlatform: typeof s.problemPlatform === 'string' && s.problemPlatform !== '' ? s.problemPlatform : undefined,
        problemKey: typeof s.problemKey === 'string' && s.problemKey !== '' ? s.problemKey : undefined,
        createdAt: s.createdAt,
        updatedAt: typeof s.updatedAt === 'number' ? s.updatedAt : s.createdAt,
        pinned: !!s.pinned,
      }
    })
}

function normalizeCanvasBoards(raw: unknown): CanvasBoard[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const seen = new Set<string>()
  const boards: CanvasBoard[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const board = item as Partial<CanvasBoard>
    if (typeof board.id !== 'string' || board.id === '' || seen.has(board.id)) continue
    seen.add(board.id)
    boards.push({
      id: board.id,
      title: typeof board.title === 'string' && board.title.trim() ? board.title : `画板 ${boards.length + 1}`,
      createdAt: typeof board.createdAt === 'number' ? board.createdAt : 0,
    })
  }
  return boards.length > 0 ? boards : undefined
}

function saveToStorageNow(sessions: ChatSession[]): void {
  const toSave = sessions
    .filter((s) => s.messages.length > 0)
    .slice(0, MAX_SESSIONS)
    .map((s) => ({
      ...s,
      // dataUrl 是内存里的内联图片（base64 动辄数 MB）：只活在本次页面会话，绝不落盘
      messages: s.messages.map((m) =>
        m.attachments?.some((a) => a.dataUrl !== undefined)
          ? { ...m, attachments: m.attachments.map(({ dataUrl: _d, ...rest }) => rest) }
          : m,
      ),
    }))
  // localStorage 可能不可用或已满，静默忽略
  writeJson(STORAGE_KEY, toSave)
}

/**
 * 落盘防抖：流式生成期间 sessions 每 50ms 换一次引用（streamBuffer 攒批），
 * 同步全量 JSON.stringify 最多 50 个会话会每秒阻塞主线程约 20 次，长对话时
 * 卡顿比渲染还明显。trailing 500ms 已足够——生成中页面关闭前有 pagehide 兜底落盘。
 */
const SAVE_DEBOUNCE_MS = 500
let saveTimer: ReturnType<typeof setTimeout> | null = null

function saveToStorage(sessions: ChatSession[]): void {
  if (saveTimer !== null) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    saveToStorageNow(sessions)
  }, SAVE_DEBOUNCE_MS)
}

// 立即落盘挂起的写入（生成收尾 finally 与关页/切后台共用）：
// 防抖窗口内的最后一批更新不能丢。pagehide 在 bfcache 场景也可靠触发；
// visibilitychange 兜底移动端与部分嵌入 WebView。
export function flushPendingSave(): void {
  if (saveTimer === null) return
  clearTimeout(saveTimer)
  saveTimer = null
  saveToStorageNow(chatState.sessions)
}
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushPendingSave)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPendingSave()
  })
}

// ---------- 模块级 store ----------

export interface PendingAtt extends ChatFileAttachment {
  /** 图片本地预览用的 blob URL：只活在这条消息发出/移除前，绝不进会话存储与请求体 */
  previewUrl?: string
}

function newSessionId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
}

/**
 * 消息 id：`crypto.randomUUID` 可用就用它（浏览器与 secure context 下都有），
 * 否则退化为时间戳 + 随机串。只要求「同一会话内唯一且不再变化」，不做语义。
 */
export function newMsgId(): string {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  return `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export function createSession(planId?: number, listId?: number, contestKey?: string): ChatSession {
  const now = Date.now()
  return {
    id: newSessionId(),
    title: '新会话',
    messages: [],
    planId,
    listId,
    contestKey,
    createdAt: now,
    updatedAt: now,
    pinned: false,
  }
}

/** 会话的画板列表；没有新建过画板的旧会话返回一个合成的默认画板。 */
export function getSessionCanvasBoards(session: ChatSession | undefined): CanvasBoard[] {
  if (!session) return []
  if (session.canvasBoards && session.canvasBoards.length > 0) return session.canvasBoards
  return [{ id: DEFAULT_CANVAS_ID, title: '画板 1', createdAt: session.createdAt }]
}

export function getSessionCanvasId(session: ChatSession | undefined): string {
  if (!session) return DEFAULT_CANVAS_ID
  const boards = getSessionCanvasBoards(session)
  return boards.some((b) => b.id === session.activeCanvasId)
    ? session.activeCanvasId!
    : (boards[0]?.id ?? DEFAULT_CANVAS_ID)
}

/** 新建空白画板并立即切换过去；旧画板和消息保留，可随时切回。 */
export function createCanvasBoard(sessionId: string): string {
  const id = `canvas-${newMsgId()}`
  setChatState((prev) => ({
    ...prev,
    sessions: prev.sessions.map((s) => {
      if (s.id !== sessionId) return s
      const boards = getSessionCanvasBoards(s)
      const now = Date.now()
      return {
        ...s,
        canvasBoards: [
          ...boards,
          { id, title: `画板 ${boards.length + 1}`, createdAt: now },
        ],
        activeCanvasId: id,
        updatedAt: now,
      }
    }),
  }))
  return id
}

export function selectSessionCanvasBoard(sessionId: string, boardId: string): void {
  setChatState((prev) => ({
    ...prev,
    sessions: prev.sessions.map((s) => {
      if (s.id !== sessionId || getSessionCanvasId(s) === boardId) return s
      if (!getSessionCanvasBoards(s).some((b) => b.id === boardId)) return s
      return { ...s, activeCanvasId: boardId, updatedAt: Date.now() }
    }),
  }))
}

/** 切换指定会话的交互讲解模式（写回 store 并落盘） */
export function setSessionLectureMode(sessionId: string, on: boolean): void {
  setChatState((prev) => ({
    ...prev,
    sessions: prev.sessions.map((s) => (s.id === sessionId ? { ...s, lectureMode: on || undefined, updatedAt: Date.now() } : s)),
  }))
}

function initChatState(): ChatState {
  const saved = loadFromStorage()
  const sessions = saved.length > 0 ? saved : [createSession()]
  return { sessions, activeId: sessions[0].id, input: '', sendingIds: new Set() }
}

export let chatState: ChatState = initChatState()
const chatListeners = new Set<() => void>()

/**
 * 主页面订阅的视图快照（不含 input）：input 是高频瞬态（每击键一变），主页面这棵
 * 大组件树不该跟着它重渲染——sessions/activeId/sendingIds 引用都没变时视图快照
 * 对象保持不变，useSyncExternalStore 即判定「无变化」。input 的渲染收敛在 Composer
 * 组件内（按 input 字符串单独订阅）；事件处理器要读当前输入直接读 chatState.input。
 */
let chatView: Readonly<Omit<ChatState, 'input'>> = {
  sessions: chatState.sessions,
  activeId: chatState.activeId,
  sendingIds: chatState.sendingIds,
}

/** 进行中的会话 → AbortController，用于停止生成（非 React 状态，不触发渲染） */
export const sessionAbortControllers = new Map<string, AbortController>()

/** 进行中的会话 → 流式速率采样器（tok/s 估算）；生成结束/中止后在 finally 中移除 */
export const sessionSpeedTrackers = new Map<string, SpeedTracker>()

export function setChatState(updater: (prev: ChatState) => ChatState): void {
  const prev = chatState
  chatState = updater(chatState)
  // 仅在 sessions 引用变化时写 localStorage（input/sendingIds 变化不触发写入）
  if (chatState.sessions !== prev.sessions) saveToStorage(chatState.sessions)
  if (
    chatState.sessions !== prev.sessions ||
    chatState.activeId !== prev.activeId ||
    chatState.sendingIds !== prev.sendingIds
  ) {
    chatView = {
      sessions: chatState.sessions,
      activeId: chatState.activeId,
      sendingIds: chatState.sendingIds,
    }
  }
  chatListeners.forEach((l) => l())
}

export function subscribeChat(listener: () => void): () => void {
  chatListeners.add(listener)
  return () => {
    chatListeners.delete(listener)
  }
}

/** 主页面用：不含 input 的视图快照（引用稳定，见 chatView 的注释） */
export function getChatViewSnapshot() {
  return chatView
}

/** 输入框（Composer）用：字符串本身值稳定，相同内容不会误判为变化 */
export function getInputSnapshot(): string {
  return chatState.input
}

// ---------- 会话操作 ----------

export function createNewSession(): void {
  const s = createSession()
  setChatState((prev) => {
    // 内存数组与落盘口径对齐（saveToStorage 只存前 MAX_SESSIONS 个）：不淘汰的话
    // 第 51 个以后的旧会话只在内存活着，刷新后静默消失——用户以为删了，其实只是没存。
    // 置顶会话永远保留（pinned 优先于位置序）。
    const rest = prev.sessions.filter((x) => x.pinned)
    const unpinned = prev.sessions.filter((x) => !x.pinned)
    // 从最旧开始淘汰，但**绝不淘汰当前活跃会话**：旧写法先 pop() 再判断，发现 victim 是
    // 活跃会话时它已被弹出数组，该会话的消息随之静默丢失。改为先定位最旧的「非活跃」会话
    // 再移除；只剩活跃会话时宁可暂超上限也不丢数据（与置顶会话可超上限同口径）。
    while (rest.length + unpinned.length >= MAX_SESSIONS) {
      let idx = -1
      for (let i = unpinned.length - 1; i >= 0; i--) {
        if (unpinned[i].id !== prev.activeId) {
          idx = i
          break
        }
      }
      if (idx === -1) break
      unpinned.splice(idx, 1)
    }
    return { ...prev, sessions: [s, ...rest, ...unpinned], activeId: s.id, input: '' }
  })
}

export function switchToSession(id: string): void {
  setChatState((prev) => (prev.activeId === id ? prev : { ...prev, activeId: id, input: '' }))
}

/** 拖拽排序：将 fromId 对应的会话移动到 toId 对应会话的位置 */
export function reorderSessions(fromId: string, toId: string): void {
  setChatState((prev) => {
    const fromIdx = prev.sessions.findIndex((s) => s.id === fromId)
    const toIdx = prev.sessions.findIndex((s) => s.id === toId)
    if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return prev
    const next = [...prev.sessions]
    const [moved] = next.splice(fromIdx, 1)
    next.splice(toIdx, 0, moved!)
    return { ...prev, sessions: next }
  })
}

/** 撤销键盘/拖拽排序：按 id 序列还原顺序；列表已增删（id 对不上）时返回 false */
export function restoreSessionOrderByIds(orderedIds: string[]): boolean {
  const before = chatState.sessions
  const next = restoreSessionOrder(before, orderedIds)
  if (!next) return false
  setChatState((prev) => (prev.sessions === before ? { ...prev, sessions: next } : prev))
  return true
}

export function deleteSessionById(id: string): void {
  // 若该会话正在生成，中止其流式请求
  sessionAbortControllers.get(id)?.abort()
  sessionAbortControllers.delete(id)
  forgetSessionFiles(id) // 同步清理该会话的附件内容缓存
  setChatState((prev) => {
    const remaining = prev.sessions.filter((s) => s.id !== id)
    const sessions = remaining.length > 0 ? remaining : [createSession()]
    const activeId = prev.activeId === id ? sessions[0].id : prev.activeId
    const nextSending = new Set(prev.sendingIds)
    nextSending.delete(id)
    return { ...prev, sessions, activeId, input: '', sendingIds: nextSending }
  })
}

export function toggleSessionPin(id: string): void {
  setChatState((prev) => ({
    ...prev,
    sessions: prev.sessions.map((s) => (s.id === id ? { ...s, pinned: !s.pinned } : s)),
  }))
}

export function renameSession(id: string, title: string): void {
  const t = title.trim()
  setChatState((prev) => ({
    ...prev,
    sessions: prev.sessions.map((s) => (s.id === id ? { ...s, title: t || '新会话' } : s)),
  }))
}

export function updateActiveSessionPlanId(planId: number | undefined): void {
  setChatState((prev) => ({
    ...prev,
    sessions: prev.sessions.map((s) => (s.id === prev.activeId ? { ...s, planId } : s)),
  }))
}

export function updateActiveSessionListId(listId: number | undefined): void {
  setChatState((prev) => ({
    ...prev,
    sessions: prev.sessions.map((s) => (s.id === prev.activeId ? { ...s, listId } : s)),
  }))
}

export function updateActiveSessionContestKey(contestKey: string | undefined): void {
  setChatState((prev) => ({
    ...prev,
    sessions: prev.sessions.map((s) => (s.id === prev.activeId ? { ...s, contestKey } : s)),
  }))
}

/** 切换当前会话的交互讲解模式（lectureMode 挂在会话上，随会话持久化） */
export function updateActiveSessionLectureMode(on: boolean): void {
  setChatState((prev) => ({
    ...prev,
    sessions: prev.sessions.map((s) => (s.id === prev.activeId ? { ...s, lectureMode: on || undefined } : s)),
  }))
}

export function updateGuidedLecture(on: boolean): void {
  setChatState((prev) => ({
    ...prev,
    sessions: prev.sessions.map((s) => (s.id === prev.activeId ? { ...s, guidedLecture: on || undefined } : s)),
  }))
}

/** 给当前会话绑定「AI 图解此题」深链带来的题目（null = 清除） */
export function updateActiveSessionProblem(problem: { platform: string; problemKey: string } | null): void {
  setChatState((prev) => ({
    ...prev,
    sessions: prev.sessions.map((s) =>
      s.id === prev.activeId
        ? {
            ...s,
            problemPlatform: problem?.platform,
            problemKey: problem?.problemKey,
          }
        : s,
    ),
  }))
}

/** 更新当前会话的消息列表（async 回调安全：直接写 store，不依赖组件挂载） */
export function patchActiveSessionMessages(
  sessionId: string,
  fn: (msgs: ChatMsg[]) => ChatMsg[],
): void {
  setChatState((prev) => ({
    ...prev,
    sessions: prev.sessions.map((s) =>
      s.id === sessionId ? { ...s, messages: fn(s.messages), updatedAt: Date.now() } : s,
    ),
  }))
}
