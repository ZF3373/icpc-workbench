/**
 * 虚拟参赛 · 浏览器端界面。
 *
 * 宿主通过动态 import 加载本模块并调用 `mount(container, context)`。界面刻意使用原生
 * DOM 而不是 React/antd：插件包因此不需要携带一份框架运行时，也不会与宿主的 React
 * 版本产生两套状态。样式全部以 `vc-` 前缀隔离，颜色读取宿主的主题 CSS 变量。
 */
import type { ContestInfo } from '../../shared/src/index.ts'
import type { TrainingSession, TrainingSummary } from '../../shared/src/training.ts'
import { trainingSummaryMarkdown } from '../../shared/src/trainingSummary.ts'
import { CSS } from './styles.ts'

interface MountContext {
  featureId: string
  pluginId: string
  contestId?: string
  apiBase: string
  onClose: () => void
  openLocalCodeRunner?: () => void
}

interface Choice {
  contest: ContestInfo
  score: number
  total: number
  fresh: number
  inBand: number
  weakCount: number
  entry: boolean
  challenge: boolean
}

interface ChoicesPayload {
  min: number
  max: number
  level: number
  choices: Choice[]
}

interface AccountRow {
  platform: string
  handle: string
}

const SYNC_LABEL: Record<string, string> = {
  pending: '等待同步',
  running: '同步中',
  complete: '已同步',
  partial: '部分结果',
  manual: '可手动导入',
  failed: '同步失败',
}

const PLATFORM_LABEL: Record<string, string> = {
  codeforces: 'Codeforces',
  atcoder: 'AtCoder',
  nowcoder: '牛客',
  luogu: '洛谷',
}

function platformLabel(id: string): string {
  return PLATFORM_LABEL[id] ?? id
}

function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return '时间待定'
  const value = new Date(iso)
  if (Number.isNaN(value.getTime())) return iso
  return value.toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  })
}

function fmtClock(deadline: string, now: number): string {
  const seconds = Math.max(0, Math.ceil((Date.parse(deadline) - now) / 1000))
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((n) => String(n).padStart(2, '0')).join(':')
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function tag(text: string, tone: '' | 'success' | 'warn' | 'error' | 'brand' = ''): HTMLSpanElement {
  return el('span', `vc-tag${tone ? ` ${tone}` : ''}`, text)
}

function button(text: string, onClick: () => void, opts: { className?: string; title?: string; disabled?: boolean } = {}): HTMLButtonElement {
  const node = el('button', `vc-btn${opts.className ? ` ${opts.className}` : ''}`, text)
  node.type = 'button'
  if (opts.title) node.title = opts.title
  node.disabled = opts.disabled === true
  node.addEventListener('click', onClick)
  return node
}

function injectStyles(): void {
  if (document.getElementById('vc-plugin-style')) return
  const style = document.createElement('style')
  style.id = 'vc-plugin-style'
  style.textContent = CSS
  document.head.appendChild(style)
}

export function mount(container: HTMLElement, context: MountContext): () => void {
  injectStyles()
  const root = el('div', 'vc-root')
  container.appendChild(root)

  let disposed = false
  let loading = true
  let choices: ChoicesPayload | null = null
  let accounts: AccountRow[] = []
  let sessions: TrainingSession[] = []
  let summary: TrainingSummary | null = null
  let selectedContestId: string | null = context.contestId ?? null
  const selectedAccounts: Record<string, string> = {}
  let view: 'setup' | 'session' = 'setup'
  /** 入口页签：平台虚拟赛（现有行为，默认）/ 历史赛回放（RankLand VP 外链） */
  let setupTab: 'platform' | 'history' = 'platform'
  let busy = ''
  let error = ''
  let notice = ''
  let noticeError = false
  let noticeTimer: number | undefined
  let now = Date.now()
  let timeline = false
  let historyExpanded = false
  let timerHandle: number | undefined
  let pollHandle: number | undefined

  async function api<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
    const response = await fetch(context.apiBase + path, {
      method: init?.method ?? 'GET',
      headers: init?.body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    })
    const data = (await response.json().catch(() => ({}))) as { error?: string } & T
    if (!response.ok) throw new Error(data.error || `请求失败（HTTP ${response.status}）`)
    return data
  }

  function flash(message: string, isError = false): void {
    notice = message
    noticeError = isError
    if (noticeTimer !== undefined) window.clearTimeout(noticeTimer)
    noticeTimer = window.setTimeout(() => {
      notice = ''
      render()
    }, 2600)
    render()
  }

  function selectedChoice(): Choice | null {
    if (!choices || !selectedContestId) return null
    return choices.choices.find((item) => item.contest.id === selectedContestId) ?? null
  }

  function virtualSessions(): TrainingSession[] {
    return sessions.filter((session) => (session.mode ?? 'virtual') === 'virtual')
  }

  async function loadChoices(): Promise<void> {
    choices = await api<ChoicesPayload>('/choices')
    if (selectedContestId && !choices.choices.some((item) => item.contest.id === selectedContestId)) {
      const matched = choices.choices.find((item) => item.contest.id === context.contestId)
      if (matched) selectedContestId = matched.contest.id
    }
  }

  async function loadAccounts(): Promise<void> {
    const result = await api<{ accounts: AccountRow[] }>('/accounts')
    accounts = Array.isArray(result.accounts) ? result.accounts : []
  }

  async function loadSessions(): Promise<void> {
    const result = await api<{ sessions: TrainingSession[] }>('/sessions')
    sessions = Array.isArray(result.sessions) ? result.sessions : []
  }

  async function refreshSummary(): Promise<void> {
    if (!summary) return
    const next = await api<TrainingSummary>(`/sessions/${summary.session.id}`)
    if (disposed) return
    const changed = JSON.stringify(next) !== JSON.stringify(summary)
    summary = next
    now = Date.now()
    if (changed) render()
  }

  async function openSession(id: number): Promise<void> {
    busy = 'open'
    error = ''
    render()
    try {
      summary = await api<TrainingSummary>(`/sessions/${id}`)
      view = 'session'
      now = Date.now()
      timeline = false
      startClocks()
    } catch (reason) {
      error = (reason as Error).message
    } finally {
      busy = ''
      render()
    }
  }

  async function boot(): Promise<void> {
    loading = true
    render()
    const [choicesResult, accountsResult, sessionsResult] = await Promise.allSettled([
      loadChoices(), loadAccounts(), loadSessions(),
    ])
    if (disposed) return
    const failures = [choicesResult, accountsResult, sessionsResult]
      .filter((item): item is PromiseRejectedResult => item.status === 'rejected')
      .map((item) => (item.reason as Error).message)
    if (failures.length > 0) error = failures.join('；')
    const active = virtualSessions().find((session) => session.status !== 'finished')
    if (active) {
      loading = false
      await openSession(active.id)
      return
    }
    if (context.contestId && choices && !choices.choices.some((item) => item.contest.id === context.contestId)) {
      error = '这场比赛目前不在虚拟参赛候选里（可能已参加过，或题单/难度数据不足），请在下方另选一场。'
    }
    loading = false
    render()
  }

  function startClocks(): void {
    stopClocks()
    timerHandle = window.setInterval(() => {
      now = Date.now()
      updateTimerText()
    }, 1000)
    pollHandle = window.setInterval(() => {
      if (document.hidden || !summary) return
      const needsPoll = summary.session.status !== 'finished'
        || summary.sync?.some((item) => item.status === 'pending' || item.status === 'running')
      if (needsPoll) void refreshSummary().catch(() => { /* 轮询失败保留当前画面 */ })
    }, 5000)
  }

  function stopClocks(): void {
    if (timerHandle !== undefined) window.clearInterval(timerHandle)
    if (pollHandle !== undefined) window.clearInterval(pollHandle)
    timerHandle = undefined
    pollHandle = undefined
  }

  function updateTimerText(): void {
    const node = root.querySelector<HTMLElement>('[data-vc-timer]')
    if (!node || !summary) return
    const session = summary.session
    if (session.status === 'finished') {
      node.textContent = '已结束'
      node.className = 'vc-timer is-finished'
      return
    }
    if (session.status === 'elapsed') {
      node.textContent = '已到预定时间，正在结算…'
      node.className = 'vc-timer is-finished'
      return
    }
    const left = Math.max(0, Date.parse(session.deadlineAt) - now)
    node.textContent = fmtClock(session.deadlineAt, now)
    node.className = `vc-timer${left <= 5 * 60_000 ? ' is-urgent' : ''}`
  }

  async function startContest(): Promise<void> {
    const choice = selectedChoice()
    if (!choice) {
      error = '请先选择一场比赛'
      render()
      return
    }
    const platform = choice.contest.platform
    const available = accounts.filter((item) => item.platform === platform)
    const account = selectedAccounts[platform] ?? (available.length === 1 ? available[0]!.handle : '')
    if (!account) {
      error = `请先选择 ${platformLabel(platform)} 的提交账号`
      render()
      return
    }
    busy = 'start'
    error = ''
    render()
    try {
      const result = await api<{ session: TrainingSession }>('/start', {
        method: 'POST',
        body: { id: choice.contest.id, accounts: { [platform]: account } },
      })
      await loadSessions()
      await openSession(result.session.id)
    } catch (reason) {
      error = (reason as Error).message
      busy = ''
      render()
    }
  }

  async function finishContest(): Promise<void> {
    if (!summary) return
    if (!window.confirm('结束本次虚拟参赛？截止时间会锁定，随后同步已配置账号的提交。')) return
    busy = 'finish'
    error = ''
    render()
    try {
      summary = await api<TrainingSummary>(`/sessions/${summary.session.id}/finish`, { method: 'POST', body: {} })
      now = Date.now()
      startClocks()
    } catch (reason) {
      error = (reason as Error).message
    } finally {
      busy = ''
      render()
    }
  }

  async function retrySync(): Promise<void> {
    if (!summary) return
    busy = 'retry'
    error = ''
    render()
    try {
      summary = await api<TrainingSummary>(`/sessions/${summary.session.id}/retry`, { method: 'POST', body: {} })
      now = Date.now()
    } catch (reason) {
      error = (reason as Error).message
    } finally {
      busy = ''
      render()
    }
  }

  async function toggleFocus(identity: string | undefined, focused: boolean): Promise<void> {
    if (!summary || !identity) return
    busy = 'focus'
    try {
      summary = await api<TrainingSummary>(`/sessions/${summary.session.id}/focus`, {
        method: 'POST',
        body: { identity: focused ? null : identity },
      })
      now = Date.now()
    } catch (reason) {
      error = (reason as Error).message
    } finally {
      busy = ''
      render()
    }
  }

  function backToSetup(): void {
    view = 'setup'
    summary = null
    timeline = false
    stopClocks()
    void loadSessions().catch(() => { /* 历史列表刷新失败不阻塞返回 */ })
    render()
  }

  function downloadSummary(): void {
    if (!summary) return
    const text = trainingSummaryMarkdown(summary)
    const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `虚拟参赛-${summary.session.id}.md`
    anchor.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    flash('已导出复盘材料')
  }

  async function copySummary(): Promise<void> {
    if (!summary) return
    try {
      await navigator.clipboard.writeText(trainingSummaryMarkdown(summary))
      flash('已复制复盘材料，可粘贴到 AI 助手')
    } catch {
      flash('无法复制，请改用「导出复盘」', true)
    }
  }

  async function openMiniTimer(): Promise<void> {
    if (!summary) return
    const invoke = (window as unknown as {
      __TAURI__?: { core?: { invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown> } }
    }).__TAURI__?.core?.invoke
    if (!invoke) {
      flash('置顶计时器仅在桌面版可用', true)
      return
    }
    try {
      await invoke('open_timer_window', { deadline: Date.parse(summary.session.deadlineAt) })
    } catch (reason) {
      flash((reason as Error).message, true)
    }
  }

  function alertBox(message: string, tone: 'error' | 'warn' | 'info' | 'success' = 'error'): HTMLDivElement {
    return el('div', `vc-alert ${tone}`, message)
  }

  function panel(...children: Node[]): HTMLDivElement {
    const node = el('div', 'vc-panel')
    node.append(...children)
    return node
  }

  function panelHead(title: string, subtitle?: string, ...actions: Node[]): HTMLDivElement {
    const head = el('div', 'vc-panel-head')
    const left = el('div')
    left.append(el('h3', 'vc-title', title))
    if (subtitle) left.append(el('p', 'vc-subtitle', subtitle))
    head.append(left)
    if (actions.length > 0) {
      const right = el('div', 'vc-row')
      right.append(...actions)
      head.append(right)
    }
    return head
  }

  function statusTag(status: TrainingSession['status']): HTMLSpanElement {
    if (status === 'running') return tag('进行中', 'brand')
    if (status === 'elapsed') return tag('已到时间，待结算', 'warn')
    return tag('已结束', '')
  }

  function syncTags(data: TrainingSummary): HTMLSpanElement {
    const row = el('span', 'vc-row')
    for (const item of data.sync ?? []) {
      const tone = item.status === 'complete' ? 'success' : item.status === 'failed' ? 'error' : item.status === 'partial' ? 'warn' : ''
      const badge = tag(`${platformLabel(item.platform)} · ${SYNC_LABEL[item.status] ?? item.status}`, tone)
      if (item.error) badge.title = item.error
      row.append(badge)
    }
    if (!data.sync?.length) row.append(tag(data.syncedAfterWindow ? '记录已同步' : '同步记录待确认', ''))
    return row
  }

  function renderSetup(): void {
    const intro = panel(
      panelHead('虚拟参赛', '选一场已结束的比赛，按原比赛时长重新作答；结束后自动同步所选账号的提交记录。'),
      choices
        ? el('div', 'vc-muted', `按你当前的训练画像，建议难度区间 ${choices.min}–${choices.max} · 当前估算水平 ${choices.level}`)
        : el('div', 'vc-muted', '正在读取可用的比赛…'),
    )
    root.append(intro)

    const tabs = el('div', 'vc-setup-tabs')
    tabs.setAttribute('role', 'tablist')
    for (const tabDef of [{ key: 'platform', label: '平台虚拟赛' }, { key: 'history', label: '历史赛回放 · RankLand VP' }] as const) {
      const tab = el('button', 'vc-setup-tab' + (setupTab === tabDef.key ? ' is-active' : ''), tabDef.label)
      tab.type = 'button'
      tab.setAttribute('role', 'tab')
      tab.setAttribute('aria-selected', String(setupTab === tabDef.key))
      tab.addEventListener('click', () => {
        setupTab = tabDef.key
        error = ''
        render()
      })
      tabs.append(tab)
    }
    root.append(tabs)

    if (setupTab === 'history') {
      const historyPanel = panel()
      historyPanel.append(panelHead('历史赛回放 · RankLand VP', '408 场 ICPC / CCPC / 省赛 / 校赛 / Universal Cup 历史赛，按原始榜单回放'))
      historyPanel.append(el('div', 'vc-muted', '支持回放倍速 1×–60×、指定起始时间、手动记录提交。这是外部网站，将在新标签页打开。'))
      const linkRow = el('div', 'vc-row')
      const openLink = el('a', 'vc-btn primary vc-external-link', '打开 RankLand VP 选赛 ↗')
      openLink.href = 'https://vp.xcpc.link/'
      openLink.target = '_blank'
      openLink.rel = 'noreferrer noopener'
      linkRow.append(openLink, el('span', 'vc-footnote', '数据来源 RankLand · 非 RankLand 官方'))
      historyPanel.append(linkRow)
      root.append(historyPanel)
      return
    }

    if (error) root.append(alertBox(error))

    const listPanel = panel()
    listPanel.append(panelHead('选择比赛', choices ? `共 ${choices.choices.length} 场符合条件` : undefined,
      button('重新筛选', () => {
        loading = true
        error = ''
        render()
        void boot()
      }, { className: 'small' })))

    if (loading) {
      listPanel.append(el('div', 'vc-loading', '正在筛选可虚拟参赛的场次…'))
    } else if (!choices || choices.choices.length === 0) {
      listPanel.append(el('div', 'vc-empty',
        '暂无符合条件的比赛。虚拟参赛需要已结束、题单完整、且你还没做过的比赛；可以在赛事中心刷新赛程或稍后再试。'))
    } else {
      const list = el('div', 'vc-choice-list')
      for (const choice of choices.choices) {
        const selected = choice.contest.id === selectedContestId
        const item = el('button', `vc-choice${selected ? ' is-selected' : ''}`)
        item.type = 'button'
        item.append(el('div', 'vc-choice-name', choice.contest.name))
        const meta = el('div', 'vc-choice-meta')
        meta.append(
          el('span', '', `${platformLabel(choice.contest.platform)} · ${choice.contest.durationMinutes} 分钟`),
          el('span', '', fmtDateTime(choice.contest.startTimeIso)),
          el('span', '', `${choice.fresh}/${choice.total} 道没做过 · ${choice.inBand} 道落在练习区间`),
          el('span', '', `覆盖 ${choice.weakCount} 个薄弱专题`),
        )
        item.append(meta)
        const tags = el('div', 'vc-choice-tags')
        if (choice.entry) tags.append(tag('有签到题', 'success'))
        if (choice.challenge) tags.append(tag('含挑战题', 'warn'))
        if (choice.contest.category) tags.append(tag(choice.contest.category))
        if (tags.childElementCount > 0) item.append(tags)
        item.addEventListener('click', () => {
          selectedContestId = choice.contest.id
          error = ''
          render()
        })
        list.append(item)
      }
      listPanel.append(list)
    }

    const choice = selectedChoice()
    if (choice) {
      listPanel.append(el('div', 'vc-sep'))
      const detail = el('div', 'vc-row vc-grow')
      const info = el('div', 'vc-grow')
      info.append(el('div', 'vc-session-title', choice.contest.name))
      info.append(el('div', 'vc-muted',
        `${platformLabel(choice.contest.platform)} · ${choice.contest.durationMinutes} 分钟 · ${fmtDateTime(choice.contest.startTimeIso)}`))
      detail.append(info)
      listPanel.append(detail)

      const available = accounts.filter((item) => item.platform === choice.contest.platform)
      const accountRow = el('div', 'vc-row')
      accountRow.append(el('span', 'vc-muted', '提交账号'))
      const select = el('select', 'vc-select')
      select.setAttribute('aria-label', `${platformLabel(choice.contest.platform)} 提交账号`)
      const placeholder = el('option', '', available.length === 0 ? '该平台没有已启用账号' : '请选择已启用账号')
      placeholder.value = ''
      select.append(placeholder)
      for (const account of available) {
        const option = el('option', '', account.handle)
        option.value = account.handle
        select.append(option)
      }
      const chosen = selectedAccounts[choice.contest.platform]
        ?? (available.length === 1 ? available[0]!.handle : '')
      select.value = chosen
      select.addEventListener('change', () => {
        selectedAccounts[choice.contest.platform] = select.value
      })
      accountRow.append(select)
      if (available.length === 0) {
        accountRow.append(el('span', 'vc-footnote', '请先在「设置 → 账号」绑定并启用该平台账号。'))
      }
      listPanel.append(el('div', 'vc-sep'), accountRow)
      const actions = el('div', 'vc-row')
      actions.append(button(busy === 'start' ? '正在开始…' : `开始 ${choice.contest.durationMinutes} 分钟虚拟参赛`, () => {
        void startContest()
      }, { className: 'primary', disabled: busy !== '' || available.length === 0 }))
      if (context.openLocalCodeRunner) {
        actions.append(button('本地编译运行', () => context.openLocalCodeRunner?.(), { className: 'ghost' }))
      }
      actions.append(el('span', 'vc-footnote', '开始后倒计时按本地时间计算，关闭程序也会在原截止时间自动结算。'))
      listPanel.append(actions)
    }
    root.append(listPanel)

    const history = virtualSessions()
    if (history.length > 0) {
      const historyPanel = panel()
      historyPanel.append(panelHead('最近记录', `共 ${history.length} 场`,
        button(historyExpanded ? '收起' : '展开', () => {
          historyExpanded = !historyExpanded
          render()
        }, { className: 'small ghost' })))
      const items = el('div', 'vc-history')
      for (const session of history.slice(0, historyExpanded ? 30 : 3)) {
        const item = el('button', 'vc-history-item')
        item.type = 'button'
        const left = el('div')
        left.append(el('div', 'vc-history-title', session.title))
        left.append(el('div', 'vc-history-meta',
          `${fmtDateTime(session.startedAt)} · ${session.durationMinutes} 分钟 · ${session.status === 'finished' ? '已结束' : session.status === 'running' ? '进行中' : '待结算'}`))
        item.append(left)
        item.append(tag(session.status === 'finished' ? '查看复盘' : '继续查看', 'brand'))
        item.addEventListener('click', () => void openSession(session.id))
        items.append(item)
      }
      historyPanel.append(items)
      root.append(historyPanel)
    }
  }

  function problemsTable(data: TrainingSummary): HTMLDivElement {
    const wrap = el('div', 'vc-table-wrap')
    const table = el('table', 'vc-table')
    const head = el('thead')
    const headRow = el('tr')
    for (const label of ['题目', '难度', '结果', '首次 AC', '失败次数', '首末提交跨度', '主动计时']) {
      headRow.append(el('th', '', label))
    }
    head.append(headRow)
    const body = el('tbody')
    for (const problem of data.problems) {
      const row = el('tr')
      const titleCell = el('td')
      if (problem.url) {
        const link = el('a', '', problem.title || problem.problemKey)
        link.href = problem.url
        link.target = '_blank'
        link.rel = 'noreferrer'
        titleCell.append(link)
      } else {
        titleCell.textContent = problem.title || problem.problemKey
      }
      row.append(titleCell)
      row.append(el('td', 'num', data.session.status === 'finished' ? String(problem.difficulty ?? '未知') : '交卷后显示'))
      const resultCell = el('td')
      resultCell.append(tag(problem.accepted ? '已通过' : problem.attempts ? '提交未通过' : '未提交',
        problem.accepted ? 'success' : problem.attempts ? 'warn' : ''))
      if (problem.solvedBefore) resultCell.append(tag('历史 AC'))
      row.append(resultCell)
      row.append(el('td', 'num', problem.firstAcceptedMinutes == null ? '—' : `+${problem.firstAcceptedMinutes.toFixed(1)} 分`))
      row.append(el('td', 'num', problem.wrongAttempts == null ? '—' : String(problem.wrongAttempts)))
      row.append(el('td', 'num', problem.firstToLastMinutes == null ? '—' : `${problem.firstToLastMinutes.toFixed(1)} 分`))
      const focusCell = el('td', 'num')
      const focused = data.focusedIdentity === problem.identity
      if (data.session.status === 'running' && problem.identity) {
        focusCell.append(button(focused ? '停止本题计时' : '开始做这题', () => {
          void toggleFocus(problem.identity, focused)
        }, { className: 'small ghost', disabled: busy !== '' }))
      } else {
        focusCell.textContent = problem.trackedMinutes == null ? '—' : `${problem.trackedMinutes.toFixed(1)} 分`
      }
      row.append(focusCell)
      body.append(row)
    }
    table.append(head, body)
    wrap.append(table)
    return wrap
  }

  function submissionsTable(data: TrainingSummary): HTMLDivElement {
    const wrap = el('div', 'vc-table-wrap')
    const table = el('table', 'vc-table')
    const head = el('thead')
    const headRow = el('tr')
    for (const label of ['题目', '账号', '结果', '时间', '距开赛']) headRow.append(el('th', '', label))
    head.append(headRow)
    const body = el('tbody')
    for (const row of data.submissions) {
      const line = el('tr')
      line.append(el('td', '', row.title || row.problemKey))
      line.append(el('td', '', row.account || '手动导入'))
      line.append(el('td', '', row.verdict))
      line.append(el('td', 'num', fmtDateTime(row.submittedAt)))
      line.append(el('td', 'num', row.elapsedMinutes == null ? '—' : `+${row.elapsedMinutes.toFixed(1)} 分`))
      body.append(line)
    }
    if (data.submissions.length === 0) {
      const line = el('tr')
      const cell = el('td', 'vc-empty', '还没有同步到提交记录')
      cell.colSpan = 5
      line.append(cell)
      body.append(line)
    }
    table.append(head, body)
    wrap.append(table)
    return wrap
  }

  function renderSession(data: TrainingSummary): void {
    const session = data.session
    const running = session.status === 'running'
    const panelNode = panel()
    const headActions = el('div', 'vc-row')
    headActions.append(button('返回选场', backToSetup, { className: 'small ghost' }))
    headActions.append(button('刷新记录', () => {
      void refreshSummary().catch((reason: unknown) => {
        error = (reason as Error).message
        render()
      })
    }, { className: 'small', disabled: busy !== '' }))
    if (running) {
      headActions.append(button(busy === 'finish' ? '正在结束…' : '结束训练', () => void finishContest(), {
        className: 'small danger', disabled: busy !== '',
      }))
      headActions.append(button('打开置顶计时器', () => void openMiniTimer(), { className: 'small ghost' }))
      if (context.openLocalCodeRunner) {
        headActions.append(button('本地编译运行', () => context.openLocalCodeRunner?.(), { className: 'small ghost' }))
      }
    }
    if (session.status === 'finished' && data.sync?.length) {
      headActions.append(button(busy === 'retry' ? '正在补同步…' : '补同步', () => void retrySync(), {
        className: 'small', disabled: busy !== '',
      }))
    }
    panelNode.append(panelHead('虚拟参赛', undefined, ...(headActions.childElementCount > 0 ? [headActions] : [])))

    const titleRow = el('div', 'vc-session-head')
    titleRow.append(el('span', 'vc-session-title', session.title))
    titleRow.append(statusTag(session.status))
    const timer = el('span', 'vc-timer', session.status === 'finished' ? '已结束' : fmtClock(session.deadlineAt, now))
    timer.dataset.vcTimer = '1'
    if (session.status === 'finished') timer.classList.add('is-finished')
    titleRow.append(timer)
    panelNode.append(titleRow)
    panelNode.append(el('div', 'vc-muted',
      `开始于 ${fmtDateTime(session.startedAt)} · 预定截止 ${fmtDateTime(session.deadlineAt)} · ${platformLabel(session.platform)}`))
    panelNode.append(syncTags(data))

    const stats = el('div', 'vc-stats')
    for (const [label, value, green] of [
      ['已通过', data.acceptedCount, true],
      ['尝试过', data.attemptedCount, false],
      ['题目数', data.problems.length, false],
      ['提交数', data.submissionCount, false],
    ] as Array<[string, number, boolean]>) {
      const stat = el('div', 'vc-stat')
      stat.append(el('span', 'vc-stat-label', label))
      stat.append(el('span', `vc-stat-value${green ? ' green' : ''}`, String(value)))
      stats.append(stat)
    }
    panelNode.append(stats)

    const actions = el('div', 'vc-row')
    if (session.contestUrl) {
      const link = el('a', 'vc-btn small ghost', '打开原赛场 ↗')
      link.href = session.contestUrl
      link.target = '_blank'
      link.rel = 'noreferrer'
      actions.append(link)
    }
    if (session.status === 'finished') {
      actions.append(button('提交时间线', () => {
        timeline = !timeline
        render()
      }, { className: 'small ghost' }))
      actions.append(button('导出复盘', downloadSummary, { className: 'small ghost' }))
      actions.append(button('复制材料', () => void copySummary(), { className: 'small ghost' }))
    }
    if (actions.childElementCount > 0) panelNode.append(el('div', 'vc-sep'), actions)

    if (!data.problemSetKnown) {
      panelNode.append(alertBox('官方题单尚未取得，以下仅包含本地已知题目；可稍后刷新记录再试。', 'warn'))
    }
    if (session.status === 'elapsed') {
      panelNode.append(alertBox('已经到达预定截止时间，后台正在结算本场提交；稍等片刻会自动显示最终记录。', 'info'))
    }
    const pendingSync = data.sync?.some((item) => item.status === 'pending' || item.status === 'running')
    if (pendingSync) {
      panelNode.append(alertBox('正在同步本场提交记录，页面会每 5 秒自动刷新。', 'info'))
    }
    const failedSync = data.sync?.filter((item) => item.status === 'failed' || item.status === 'manual')
    if (failedSync && failedSync.length > 0) {
      panelNode.append(alertBox(
        `部分平台同步未完成：${failedSync.map((item) => `${platformLabel(item.platform)}（${item.error || SYNC_LABEL[item.status]}）`).join('；')}`,
        'warn',
      ))
    }

    panelNode.append(el('div', 'vc-sep'))
    panelNode.append(el('h4', 'vc-title', '题目表现'))
    panelNode.append(problemsTable(data))
    if (timeline) {
      panelNode.append(el('div', 'vc-sep'))
      panelNode.append(el('h4', 'vc-title', '提交时间线'))
      panelNode.append(submissionsTable(data))
    }
    root.append(panelNode)

    if (error) root.insertBefore(alertBox(error), panelNode)
  }

  function render(): void {
    if (disposed) return
    root.innerHTML = ''
    if (view === 'session' && summary) renderSession(summary)
    else renderSetup()
    if (notice) root.append(el('div', `vc-notice${noticeError ? ' error' : ''}`, notice))
  }

  const cleanup = (): void => {
    if (disposed) return
    disposed = true
    stopClocks()
    if (noticeTimer !== undefined) window.clearTimeout(noticeTimer)
    root.remove()
    if (!document.querySelector('.vc-root')) document.getElementById('vc-plugin-style')?.remove()
  }

  render()
  void boot()
  return cleanup
}
