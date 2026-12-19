/**
 * 「插件中心」主面板：顶部筛选栏 + 单栏响应式网格 + 底部悬浮搜索。
 *
 * 旧版是「已安装 / 官方 / 非官方」三张整宽卡片左右分栏，同一个插件在两栏各出现一次。
 * 现在按 id 合并成一张卡片（见 pluginViewModel.ts），默认已安装置顶、其余按分类排；
 * 所有需要动脑的配置（本地路径安装、第三方链接、下载地址、校验值）都收进右侧抽屉。
 *
 * 卸载的语义在界面上要讲清楚：只删插件文件，**已有数据保留**，重新安装即恢复 ——
 * 否则用户会担心「卸了插件我的提交记录没了」而不敢卸。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { App as AntdApp, Alert, Button, Typography } from 'antd'
import { useNavigate } from 'react-router-dom'
import {
  disablePlugin,
  enablePlugin,
  fetchInstalledPlugins,
  fetchOfficialPlugins,
  installLocalPlugin,
  installOfficialPlugin,
  installUrlPlugin,
  restoreBundledPlugins,
  uninstallPlugin,
  type BundledPluginStatus,
  type InstalledPlugin,
  type OfficialPlugin,
} from '../../plugins'
import { refreshPlatformCatalog, usePlatformCatalogEntries } from '../../platformCatalog'
import { refreshFeatureCatalog } from '../../features'
import EmptyState from '../../components/EmptyState'
import { IconAlert, IconSync } from '../../components/icons'
import PluginCard from './PluginCard'
import PluginCommandBar from './PluginCommandBar'
import PluginDetailDrawer from './PluginDetailDrawer'
import {
  KIND_META,
  KIND_ORDER,
  buildPluginCards,
  filterPluginCards,
  findPluginByKeyword,
  parsePluginCommand,
  pluginKindCounts,
  sortPluginCards,
  type PluginCommand,
  type PluginCardModel,
  type PluginKindKey,
  type PluginStatusFilter,
} from './pluginViewModel'

const { Paragraph } = Typography

type KindFilter = 'all' | PluginKindKey

const STATUS_TABS: Array<{ value: PluginStatusFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'installed', label: '已安装' },
  { value: 'available', label: '未安装' },
]

export default function PluginsPanel() {
  const { message, modal } = AntdApp.useApp()
  const nav = useNavigate()
  const catalog = usePlatformCatalogEntries()

  const [installed, setInstalled] = useState<InstalledPlugin[]>([])
  const [loaded, setLoaded] = useState<string[]>([])
  const [apiVersion, setApiVersion] = useState<number | null>(null)
  const [bundled, setBundled] = useState<BundledPluginStatus[]>([])
  const [official, setOfficial] = useState<OfficialPlugin[]>([])
  const [officialStale, setOfficialStale] = useState(false)
  const [officialError, setOfficialError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [restoring, setRestoring] = useState(false)

  const [kindFilter, setKindFilter] = useState<KindFilter>('all')
  const [statusFilter, setStatusFilter] = useState<PluginStatusFilter>('all')
  const [query, setQuery] = useState('')
  const [activeId, setActiveId] = useState<string | null>(null)

  const loadInstalled = useCallback(async () => {
    try {
      const r = await fetchInstalledPlugins()
      setInstalled(r.plugins)
      setLoaded(r.loaded ?? [])
      setApiVersion(r.apiVersion)
      setBundled(r.bundled ?? [])
    } catch (e) {
      message.error(`读取已安装插件失败：${(e as Error).message}`)
    }
  }, [message])

  const loadOfficial = useCallback(async (refresh = false) => {
    setLoading(true)
    try {
      const r = await fetchOfficialPlugins(refresh)
      setOfficial(r.plugins)
      setOfficialStale(r.stale)
      setOfficialError(r.error)
    } catch (e) {
      // 官方列表不可用不影响任何已安装功能：只提示，不阻断
      setOfficialStale(true)
      setOfficialError((e as Error).message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadInstalled()
    void loadOfficial()
  }, [loadInstalled, loadOfficial])

  /** 装卸后刷新平台目录：插件带来的平台要立刻出现在同步/题库等入口里 */
  const afterChange = useCallback(async () => {
    await loadInstalled()
    await refreshPlatformCatalog()
    // 功能插件装 / 卸 / 启停后，赛事中心等功能入口要立即出现或消失
    await refreshFeatureCatalog()
  }, [loadInstalled])

  const platformNames = useMemo(
    () => new Map(catalog.map((entry) => [entry.id, entry.name])),
    [catalog],
  )

  const cards = useMemo(
    () => sortPluginCards(buildPluginCards({ installed, official, bundled, loaded, platformNames })),
    [installed, official, bundled, loaded, platformNames],
  )
  const kindCounts = useMemo(() => pluginKindCounts(cards), [cards])
  /**
   * 输入的是「安装 AtCoder」这类指令时，网格按**指令里的名称**过滤（而不是整句），
   * 这样回车前就能看到将要操作的是哪一张卡；普通关键词照常全文匹配。
   */
  const command = useMemo(() => parsePluginCommand(query), [query])
  const gridQuery = command ? command.keyword : query
  const visible = useMemo(
    () => filterPluginCards(cards, { kind: kindFilter, status: statusFilter, query: gridQuery }),
    [cards, kindFilter, statusFilter, gridQuery],
  )
  const activeCard = useMemo(() => cards.find((c) => c.id === activeId) ?? null, [cards, activeId])
  /** 随应用附带、但被你卸载过且没装回来的插件（需要手动「恢复」） */
  const missingBundled = useMemo(
    () => bundled.filter((b) => !b.installed && b.previouslyInstalled),
    [bundled],
  )

  const doInstall = async (card: PluginCardModel) => {
    if (!card.official) {
      message.warning('这个插件不在官方列表里，无法在线安装')
      return
    }
    const update = card.hasUpdate
    setBusy(card.id)
    try {
      await installOfficialPlugin(card.id, card.official.installed)
      message.success(
        update ? `已更新 ${card.name} → ${card.official.version}` : `已安装 ${card.name} ${card.official.version}`,
      )
      await afterChange()
      await loadOfficial()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  const doToggle = async (card: PluginCardModel, enabled: boolean) => {
    if (!card.installed) return
    setBusy(card.id)
    try {
      if (enabled) await enablePlugin(card.id)
      else await disablePlugin(card.id)
      message.success(`已${enabled ? '启用' : '停用'} ${card.name}`)
      await afterChange()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  const doUninstall = (card: PluginCardModel) => {
    modal.confirm({
      title: `卸载 ${card.name}？`,
      content: (
        <div style={{ fontSize: 13 }}>
          <Paragraph style={{ marginBottom: 6 }}>
            只删除插件文件，<b>已有的刷题数据全部保留</b>。
          </Paragraph>
          <Paragraph type="secondary" style={{ marginBottom: 0 }}>
            重新安装同一个插件后，这些数据会立刻恢复可用。
          </Paragraph>
        </div>
      ),
      okText: '卸载',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        setBusy(card.id)
        try {
          const r = await uninstallPlugin(card.id)
          message.success(
            r.retainedPlatforms.length > 0
              ? `已卸载 ${card.name}；平台数据已保留（${r.retainedPlatforms.join('、')}）`
              : `已卸载 ${card.name}`,
          )
          await afterChange()
          await loadOfficial()
        } catch (e) {
          message.error((e as Error).message)
        } finally {
          setBusy(null)
        }
      },
    })
  }

  const doRestoreBundled = async () => {
    setRestoring(true)
    try {
      const r = await restoreBundledPlugins()
      if (r.failed.length > 0) {
        message.warning(`已恢复 ${r.installed.length} 个，${r.failed.length} 个失败：${r.failed[0]?.error ?? ''}`)
      } else if (r.installed.length > 0) {
        message.success(`已恢复 ${r.installed.length} 个随应用附带的插件`)
      } else {
        message.info('没有需要恢复的插件')
      }
      await afterChange()
      await loadOfficial()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setRestoring(false)
    }
  }

  /**
   * 安装非官方插件前的风险确认。返回 true = 用户已确认「风险自负」。
   * 本地路径与第三方链接共用：插件与主程序同进程、没有沙箱，必须让人明确知道自己在放行什么。
   */
  const confirmRisk = (title: string, sourceNote: string) =>
    new Promise<boolean>((resolve) => {
      modal.confirm({
        title,
        icon: <IconAlert size={18} style={{ color: 'var(--amber)' }} />,
        width: 560,
        content: (
          <div style={{ fontSize: 13, lineHeight: '20px' }}>
            <Paragraph style={{ marginBottom: 6 }}>{sourceNote}</Paragraph>
            <Paragraph style={{ marginBottom: 6 }}>插件将与工作台在主程序进程内运行，因此它可以读取：</Paragraph>
            <ul style={{ paddingLeft: 20, margin: '0 0 8px' }}>
              <li>你的登录 Cookie 与 AI API Key</li>
              <li>刷题数据库（提交记录、笔记、复习计划）</li>
              <li>本机文件系统（工作台有权访问的部分）</li>
            </ul>
            <Paragraph type="warning" style={{ marginBottom: 0 }}>
              非官方插件无法验证来源，可能造成账号泄露或数据损坏。<b>是否安装由你自行决定，风险自负。</b>
            </Paragraph>
          </div>
        ),
        okText: '我了解风险，风险自负，安装',
        okButtonProps: { danger: true },
        cancelText: '取消',
        onOk: () => resolve(true),
        onCancel: () => resolve(false),
      })
    })

  const doInstallLocal = async (path: string): Promise<boolean> => {
    const agreed = await confirmRisk('安装本地插件？', '这个插件来自你本机的文件，没有经过官方签名验证。')
    if (!agreed) return false
    setBusy('local')
    try {
      const r = await installLocalPlugin(path, { acknowledgeLocal: true, overwrite: true })
      message.success(`已安装插件 ${String((r.plugin as { name?: string })?.name ?? '')}`.trim())
      await afterChange()
      return true
    } catch (e) {
      const err = e as Error & { code?: string }
      message.error(
        err.code === 'PLUGIN_LOCAL_CONFIRM_REQUIRED' || err.code === 'PLUGIN_RISK_CONFIRM_REQUIRED'
          ? '安装已取消（未确认风险）'
          : err.message,
      )
      return false
    } finally {
      setBusy(null)
    }
  }

  const doInstallFromUrl = async (url: string): Promise<boolean> => {
    const agreed = await confirmRisk(
      '安装第三方插件？',
      `插件包将从下面的链接下载，来源不受限制，发布方身份无法验证：${url}`,
    )
    if (!agreed) return false
    setBusy('url')
    try {
      const r = await installUrlPlugin(url, { acknowledgeRisk: true, overwrite: true })
      message.success(`已安装插件 ${String((r.plugin as { name?: string })?.name ?? '')}`.trim())
      await afterChange()
      return true
    } catch (e) {
      const err = e as Error & { code?: string }
      message.error(
        err.code === 'PLUGIN_LOCAL_CONFIRM_REQUIRED' || err.code === 'PLUGIN_RISK_CONFIRM_REQUIRED'
          ? '安装已取消（未确认风险）'
          : err.message,
      )
      return false
    } finally {
      setBusy(null)
    }
  }

  /** 悬浮搜索框里的快捷指令：按名称找到卡片后走与卡片按钮完全相同的动作 */
  const runCommand = (command: PluginCommand) => {
    const target = findPluginByKeyword(cards, command.keyword)
    if (!target) {
      message.warning(`没有找到名称匹配「${command.keyword}」的插件`)
      return
    }
    if (command.action === 'install') {
      void doInstall(target)
      return
    }
    if (!target.installed) {
      message.warning(`${target.name} 尚未安装`)
      return
    }
    if (command.action === 'uninstall') doUninstall(target)
    else if (command.action === 'enable') void doToggle(target, true)
    else void doToggle(target, false)
  }

  const resetFilters = () => {
    setKindFilter('all')
    setStatusFilter('all')
    setQuery('')
  }

  return (
    <div className="plugins-center">
      {officialStale && (
        <Alert
          type="warning"
          showIcon
          className="plugins-alert"
          message="官方插件列表暂时不可用"
          description={
            <span className="plugins-alert-desc">
              {officialError ? `原因：${officialError}。` : ''}
              已安装的插件不受影响，可稍后点「刷新官方列表」重试。
            </span>
          }
          action={
            <Button size="small" icon={<IconSync size={13} />} loading={loading} onClick={() => void loadOfficial(true)}>
              重试
            </Button>
          }
        />
      )}

      {missingBundled.length > 0 && (
        <Alert
          type="info"
          showIcon
          className="plugins-alert"
          message={`有 ${missingBundled.length} 个随应用附带的插件被卸载过`}
          description={
            <span className="plugins-alert-desc">
              卸载过的插件不会自动装回；需要时点「恢复」把它们装回来（已有数据会立刻恢复可用）。
            </span>
          }
          action={
            <Button size="small" loading={restoring} onClick={() => void doRestoreBundled()}>
              恢复
            </Button>
          }
        />
      )}

      <div className="plugins-toolbar">
        <div className="plugins-chips" role="tablist" aria-label="按分类筛选">
          <button
            type="button"
            role="tab"
            aria-selected={kindFilter === 'all'}
            className={`plugin-chip${kindFilter === 'all' ? ' is-selected' : ''}`}
            onClick={() => setKindFilter('all')}
          >
            全部
            <span className="plugin-chip-count">{kindCounts.all}</span>
          </button>
          {KIND_ORDER.map((kind) => (
            <button
              key={kind}
              type="button"
              role="tab"
              aria-selected={kindFilter === kind}
              className={`plugin-chip${kindFilter === kind ? ' is-selected' : ''}`}
              onClick={() => setKindFilter(kind)}
            >
              {KIND_META[kind].label}
              <span className="plugin-chip-count">{kindCounts[kind]}</span>
            </button>
          ))}
        </div>

        <div className="plugins-toolbar-right">
          <div className="plugins-status-tabs" role="group" aria-label="按安装状态筛选">
            {STATUS_TABS.map((tab) => (
              <button
                key={tab.value}
                type="button"
                className={`plugin-status-tab${statusFilter === tab.value ? ' is-selected' : ''}`}
                aria-pressed={statusFilter === tab.value}
                onClick={() => setStatusFilter(tab.value)}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <Button
            size="small"
            icon={<IconSync size={13} />}
            loading={loading}
            onClick={() => void loadOfficial(true)}
          >
            刷新
          </Button>
        </div>
      </div>

      {visible.length === 0 ? (
        <EmptyState
          icon={<IconAlert size={22} />}
          title={cards.length === 0 ? '还没有任何插件' : '没有符合条件的插件'}
          description={
            cards.length === 0
              ? '官方列表为空或暂时连不上；点「刷新」重试，或在任意插件的详情里用本机路径 / 链接安装。'
              : '换个关键词，或把筛选恢复成「全部」。'
          }
          action={
            cards.length === 0
              ? { label: '刷新官方列表', type: 'primary', icon: <IconSync size={14} />, onClick: () => void loadOfficial(true) }
              : { label: '重置筛选', type: 'primary', onClick: resetFilters }
          }
        />
      ) : (
        <div className="plugins-grid">
          {visible.map((card) => (
            <PluginCard
              key={card.id}
              card={card}
              accentColor={card.platformIds.length > 0 ? platformAccentOf(card, catalog) : undefined}
              busy={busy === card.id}
              onOpen={(c) => setActiveId(c.id)}
              onToggle={(c, next) => void doToggle(c, next)}
              onInstall={(c) => void doInstall(c)}
              onUninstall={doUninstall}
            />
          ))}
        </div>
      )}

      <PluginCommandBar
        query={query}
        onQueryChange={setQuery}
        onRunCommand={runCommand}
        resultCount={visible.length}
        total={cards.length}
        onClear={() => setQuery('')}
        busy={busy !== null}
      />

      <PluginDetailDrawer
        card={activeCard}
        onClose={() => setActiveId(null)}
        apiVersion={apiVersion}
        busy={busy !== null && activeCard !== null && busy === activeCard.id}
        onToggle={(c, next) => void doToggle(c, next)}
        onInstall={(c) => void doInstall(c)}
        onUninstall={doUninstall}
        onInstallLocal={doInstallLocal}
        onInstallUrl={doInstallFromUrl}
        onRefreshOfficial={() => void loadOfficial(true)}
        refreshing={loading}
        onOpenSettings={() => nav('/settings')}
      />
    </div>
  )
}

/** 卡片图标底色：取插件第一个平台的品牌色（目录里没有时返回 undefined 走中性色） */
function platformAccentOf(
  card: PluginCardModel,
  catalog: ReadonlyArray<{ id: string; color: string }>,
): string | undefined {
  const first = card.platformIds[0]
  if (!first) return undefined
  return catalog.find((entry) => entry.id === first)?.color
}
