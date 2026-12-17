/**
 * 「插件」页的三块内容（2026-12 从设置页独立出来，单独成页）。
 *
 * 1. **已安装**：启用/停用/卸载、版本、来源、签名状态、加载错误；
 * 2. **官方插件**：应用内列出的可安装官方插件（验签通过才可安装），离线时展示上次缓存并提示；
 * 3. **非官方插件**：本机路径或第三方下载链接，来源不受限制，但**必须确认风险自负**
 *    （明示敏感数据风险）。
 * 4. **分类**：顶部按插件类型筛选；已安装 / 官方两个列表内部按类型分组展示。
 *
 * 卸载的语义在界面上要讲清楚：只删插件文件，**已有数据保留**，重新安装即恢复 ——
 * 否则用户会担心「卸了插件我的提交记录没了」而不敢卸。
 *
 * 这里只负责内容；页头（标题 / 描述）由 pages/Plugins.tsx 提供。
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { App as AntdApp, Alert, Button, Card, Empty, Input, List, Segmented, Space, Switch, Tag, Typography } from 'antd'
import {
  AppstoreOutlined,
  CalendarOutlined,
  CloudDownloadOutlined,
  DeleteOutlined,
  DownloadOutlined,
  FolderOpenOutlined,
  GlobalOutlined,
  ReloadOutlined,
  RobotOutlined,
  ThunderboltOutlined,
  WarningOutlined,
} from '@ant-design/icons'
import {
  disablePlugin,
  enablePlugin,
  fetchInstalledPlugins,
  fetchOfficialPlugins,
  installLocalPlugin,
  installOfficialPlugin,
  installUrlPlugin,
  uninstallPlugin,
  type InstalledPlugin,
  type OfficialPlugin,
} from '../../plugins'
import { refreshPlatformCatalog } from '../../platformCatalog'
import { refreshFeatureCatalog } from '../../features'
import { hasPluginUpdate } from './pluginUpdate'

const KIND_ORDER = ['platform', 'feature', 'ai-provider', 'review-scheduler'] as const
type PluginKindKey = (typeof KIND_ORDER)[number]

interface KindMeta {
  label: string
  color: string
  description: string
  icon: ReactNode
}

const KIND_META: Record<PluginKindKey, KindMeta> = {
  platform: {
    label: 'OJ 平台',
    color: 'blue',
    description: '提交同步、题库与赛事日历',
    icon: <GlobalOutlined />,
  },
  feature: {
    label: '功能模块',
    color: 'purple',
    description: '独立功能与页面入口',
    icon: <ThunderboltOutlined />,
  },
  'ai-provider': {
    label: 'AI 提供商',
    color: 'cyan',
    description: '模型服务接入',
    icon: <RobotOutlined />,
  },
  'review-scheduler': {
    label: '复习排期算法',
    color: 'gold',
    description: '自定义复习计划算法',
    icon: <CalendarOutlined />,
  },
}

const FALLBACK_KIND_META: KindMeta = {
  label: '其他插件',
  color: 'default',
  description: '未识别的插件类型',
  icon: <AppstoreOutlined />,
}

function kindMeta(kind?: string): KindMeta {
  return KIND_META[kind as PluginKindKey] ?? (kind ? { ...FALLBACK_KIND_META, label: kind } : FALLBACK_KIND_META)
}

function kindRank(kind?: string): number {
  const index = KIND_ORDER.indexOf((kind ?? '') as PluginKindKey)
  return index === -1 ? KIND_ORDER.length : index
}

function groupByKind<T extends { kind?: string }>(items: T[]): Array<{ kind: string; items: T[] }> {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const kind = item.kind || 'unknown'
    const list = groups.get(kind)
    if (list) list.push(item)
    else groups.set(kind, [item])
  }
  return [...groups.entries()]
    .sort(([a], [b]) => kindRank(a) - kindRank(b))
    .map(([kind, groupItems]) => ({ kind, items: groupItems }))
}

function PluginKindGroups<T extends { kind?: string }>({ items, renderItem, emptyText }: {
  items: T[]
  renderItem: (item: T) => ReactNode
  emptyText: ReactNode
}) {
  const groups = groupByKind(items)
  if (groups.length === 0) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={emptyText} />
  }
  return (
    <div className="plugin-kind-groups">
      {groups.map(({ kind, items: groupItems }) => {
        const meta = kindMeta(kind)
        return (
          <section className="plugin-kind-group" key={kind}>
            <div className="plugin-kind-group-head">
              <Tag color={meta.color} icon={meta.icon}>{meta.label}</Tag>
              <span className="plugin-kind-group-count">{groupItems.length} 个</span>
              {meta.description && <span className="plugin-kind-group-desc">{meta.description}</span>}
            </div>
            <List size="small" dataSource={groupItems} renderItem={(item) => renderItem(item)} />
          </section>
        )
      })}
    </div>
  )
}

/** 来源标签：官方 = 验签通过；其余两种来源都无法证明发布方身份 */
const SOURCE_LABEL: Record<InstalledPlugin['source'], { text: string; color: string }> = {
  official: { text: '官方', color: 'green' },
  local: { text: '本地', color: 'default' },
  'third-party': { text: '第三方', color: 'orange' },
}

const { Text, Paragraph } = Typography

export default function PluginsPanel() {
  const { message, modal } = AntdApp.useApp()
  const [installed, setInstalled] = useState<InstalledPlugin[]>([])
  const [loaded, setLoaded] = useState<string[]>([])
  const [apiVersion, setApiVersion] = useState<number | null>(null)
  const [official, setOfficial] = useState<OfficialPlugin[]>([])
  const [officialStale, setOfficialStale] = useState(false)
  const [officialError, setOfficialError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [localPath, setLocalPath] = useState('')
  const [zipUrl, setZipUrl] = useState('')
  const [kindFilter, setKindFilter] = useState<'all' | PluginKindKey>('all')

  const loadInstalled = useCallback(async () => {
    try {
      const r = await fetchInstalledPlugins()
      setInstalled(r.plugins)
      setLoaded(r.loaded ?? [])
      setApiVersion(r.apiVersion)
    } catch (e) {
      message.error(`读取已安装插件失败：${(e as Error).message}`)
    }
  }, [message])

  const loadOfficial = useCallback(
    async (refresh = false) => {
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
    },
    [],
  )

  useEffect(() => {
    void loadInstalled()
    void loadOfficial()
  }, [loadInstalled, loadOfficial])

  /** 装卸后刷新平台目录：插件带来的平台要立刻出现在同步/题库等入口里 */
  const afterChange = async () => {
    await loadInstalled()
    await refreshPlatformCatalog()
    // 功能插件装 / 卸 / 启停后，赛事中心等功能入口要立即出现或消失
    await refreshFeatureCatalog()
  }

  const doInstallOfficial = async (p: OfficialPlugin) => {
    const update = p.hasUpdate === true || hasPluginUpdate(p)
    setBusy(p.id)
    try {
      await installOfficialPlugin(p.id, p.installed)
      message.success(update ? `已更新 ${p.name} → ${p.version}` : `已安装 ${p.name} ${p.version}`)
      await afterChange()
      await loadOfficial()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(null)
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
        icon: <WarningOutlined style={{ color: 'var(--amber)' }} />,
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

  const doInstallLocal = async () => {
    const path = localPath.trim()
    if (path === '') {
      message.warning('请填写插件文件夹或 .zip 的完整路径')
      return
    }
    const agreed = await confirmRisk('安装本地插件？', '这个插件来自你本机的文件，没有经过官方签名验证。')
    if (!agreed) return
    setBusy('local')
    try {
      const r = await installLocalPlugin(path, { acknowledgeLocal: true, overwrite: true })
      message.success(`已安装插件 ${String((r.plugin as { name?: string })?.name ?? '')}`.trim())
      setLocalPath('')
      await afterChange()
    } catch (e) {
      const err = e as Error & { code?: string }
      message.error(
        err.code === 'PLUGIN_LOCAL_CONFIRM_REQUIRED' || err.code === 'PLUGIN_RISK_CONFIRM_REQUIRED'
          ? '安装已取消（未确认风险）'
          : err.message,
      )
    } finally {
      setBusy(null)
    }
  }

  const doInstallFromUrl = async () => {
    const url = zipUrl.trim()
    if (!/^https?:\/\//i.test(url)) {
      message.warning('请填写插件 .zip 的下载链接（以 http:// 或 https:// 开头）')
      return
    }
    const agreed = await confirmRisk('安装第三方插件？', `插件包将从下面的链接下载，来源不受限制，发布方身份无法验证：${url}`)
    if (!agreed) return
    setBusy('url')
    try {
      const r = await installUrlPlugin(url, { acknowledgeRisk: true, overwrite: true })
      message.success(`已安装插件 ${String((r.plugin as { name?: string })?.name ?? '')}`.trim())
      setZipUrl('')
      await afterChange()
    } catch (e) {
      const err = e as Error & { code?: string }
      message.error(
        err.code === 'PLUGIN_LOCAL_CONFIRM_REQUIRED' || err.code === 'PLUGIN_RISK_CONFIRM_REQUIRED'
          ? '安装已取消（未确认风险）'
          : err.message,
      )
    } finally {
      setBusy(null)
    }
  }

  const doToggle = async (p: InstalledPlugin, enabled: boolean) => {
    setBusy(p.id)
    try {
      if (enabled) await enablePlugin(p.id)
      else await disablePlugin(p.id)
      message.success(`已${enabled ? '启用' : '停用'} ${p.name}`)
      await afterChange()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  const doUninstall = (p: InstalledPlugin) => {
    modal.confirm({
      title: `卸载 ${p.name}？`,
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
        setBusy(p.id)
        try {
          const r = await uninstallPlugin(p.id)
          message.success(
            r.retainedPlatforms.length > 0
              ? `已卸载 ${p.name}；平台数据已保留（${r.retainedPlatforms.join('、')}）`
              : `已卸载 ${p.name}`,
          )
          await afterChange()
        } catch (e) {
          message.error((e as Error).message)
        } finally {
          setBusy(null)
        }
      },
    })
  }

  const renderInstalled = (p: InstalledPlugin) => {
    const isLoaded = loaded.includes(p.id)
    const versionMismatch = apiVersion !== null && p.apiVersion !== apiVersion
    return (
      <List.Item
        key={p.id}
        actions={[
          <Switch
            key="toggle"
            size="small"
            checked={p.enabled}
            loading={busy === p.id}
            onChange={(v) => void doToggle(p, v)}
          />,
          <Button
            key="del"
            size="small"
            danger
            icon={<DeleteOutlined />}
            loading={busy === p.id}
            onClick={() => doUninstall(p)}
          >
            卸载
          </Button>,
        ]}
      >
        <List.Item.Meta
          title={
            <Space size={6} wrap>
              <Text strong>{p.name}</Text>
              <Tag color="blue">{p.version}</Tag>
              {!p.manifestOk && <Tag color="red">文件损坏</Tag>}
              {p.enabled && !isLoaded && <Tag color="red">未加载</Tag>}
              {!p.enabled && <Tag>已停用</Tag>}
            </Space>
          }
          description={
            /*
             * 来源 / 签名 / 平台 / 接口版本等次要信息统一放在第二行；
             * 插件类型由列表分组标题展示，行内不再重复。
             */
            <Space size={6} wrap className="plugin-row-meta">
              <Tag color={SOURCE_LABEL[p.source].color}>{SOURCE_LABEL[p.source].text}</Tag>
              {p.signed && <Tag color="green">已签名</Tag>}
              <span>
                {p.platformIds.length > 0
                  ? `平台：${p.platformIds.join('、')}`
                  : p.featureIds.length > 0
                    ? `功能：${p.featureIds.join('、')}`
                    : '非平台插件'}
              </span>
              <span>接口 v{p.apiVersion}</span>
              {versionMismatch && (
                <Text type="danger">（与本程序 v{apiVersion} 不匹配）</Text>
              )}
              {p.lastError && (
                <Text type="danger">加载错误：{p.lastError}</Text>
              )}
            </Space>
          }
        />
      </List.Item>
    )
  }

  const renderOfficial = (p: OfficialPlugin) => {
    const update = p.hasUpdate === true || hasPluginUpdate(p)
    return (
      <List.Item
        key={p.id}
        actions={[
          <Button
            key="install"
            size="small"
            type="primary"
            icon={update ? <ReloadOutlined /> : <DownloadOutlined />}
            loading={busy === p.id}
            onClick={() => void doInstallOfficial(p)}
          >
            {update ? '更新插件' : p.installed ? '重新安装' : '安装'}
          </Button>,
        ]}
      >
        <List.Item.Meta
          title={
            <Space size={6} wrap>
              <Text strong>{p.name}</Text>
              <Tag color="blue">{p.version}</Tag>
              {p.installed && <Tag color="green">已安装 {p.installedVersion}</Tag>}
              {update && <Tag color="orange">有新版本</Tag>}
            </Space>
          }
          description={<span style={{ fontSize: 12 }}>{p.description ?? ''}</span>}
        />
      </List.Item>
    )
  }

  function filterItems<T extends { kind?: string }>(items: T[]): T[] {
    return kindFilter === 'all' ? items : items.filter((item) => item.kind === kindFilter)
  }

  /** 类型筛选的数字取「已安装 + 官方列表」的并集，避免离线时显示 0。 */
  const knownKinds = new Map<string, string>()
  for (const plugin of installed) if (plugin.kind) knownKinds.set(plugin.id, plugin.kind)
  for (const plugin of official) if (plugin.kind && !knownKinds.has(plugin.id)) knownKinds.set(plugin.id, plugin.kind)
  const kindCounts = Object.fromEntries(
    KIND_ORDER.map((kind) => [kind, [...knownKinds.values()].filter((value) => value === kind).length]),
  ) as Record<PluginKindKey, number>

  const filteredInstalled = filterItems(installed)
  const filteredOfficial = filterItems(official)
  const countText = (shown: number, total: number) => (kindFilter === 'all' ? total : `${shown} / ${total}`)
  const currentKindLabel = kindFilter === 'all' ? '' : kindMeta(kindFilter).label
  const kindFilterOptions = [
    {
      value: 'all',
      label: (
        <span className="plugin-kind-filter-label">
          <AppstoreOutlined />全部<span className="plugin-kind-filter-count">{knownKinds.size}</span>
        </span>
      ),
    },
    ...KIND_ORDER.map((kind) => ({
      value: kind,
      label: (
        <span className="plugin-kind-filter-label">
          {KIND_META[kind].icon}{KIND_META[kind].label}
          <span className="plugin-kind-filter-count">{kindCounts[kind]}</span>
        </span>
      ),
    })),
  ]

  return (
    <div className="plugins-page">
      <div className="plugins-category-bar">
        <Segmented
          className="plugin-kind-filter"
          value={kindFilter}
          options={kindFilterOptions}
          onChange={(value) => setKindFilter(value as 'all' | PluginKindKey)}
        />
        <span className="plugins-category-hint">按插件类型筛选</span>
      </div>

      <div className="plugins-panel">
      <div className="plugins-col">
      <Card
        title={
          <span className="settings-section-title">
            <AppstoreOutlined />已安装（{countText(filteredInstalled.length, installed.length)}）
          </span>
        }
      >
        <Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }}>
          功能模块不必都打包进安装包：装哪个插件就有哪个功能，卸载后已有数据保留。
          插件与主程序在同一进程内运行（没有沙箱）。官方插件经过签名验证；安装其它来源的插件前，需要你确认风险自负。
        </Paragraph>

        <PluginKindGroups
          items={filteredInstalled}
          renderItem={renderInstalled}
          emptyText={installed.length === 0 ? '还没有安装任何外置插件' : `当前分类没有已安装的${currentKindLabel}插件`}
        />
        <div className="muted-note">
          停用插件 = 这个插件的功能（含它带来的 OJ 平台）暂时不加载，<b>数据一律保留</b>：
          平台仍会出现在已有数据的筛选里，重新启用即恢复同步。
        </div>
      </Card>

      </div>

      <div className="plugins-col plugins-col-sticky">

      <Card
        title={
          <span className="settings-section-title">
            <CloudDownloadOutlined />官方插件（{countText(filteredOfficial.length, official.length)}）
          </span>
        }
        extra={
          <Button
            size="small"
            icon={<ReloadOutlined />}
            loading={loading}
            onClick={() => void loadOfficial(true)}
          >
            刷新列表
          </Button>
        }
      >
        {officialStale && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 8 }}
            message="官方插件列表暂时不可用"
            description={
              <span style={{ fontSize: 12 }}>
                {officialError ? `原因：${officialError}。` : ''}
                已安装的插件不受影响，可稍后点「刷新列表」重试；没有网络时可以直接用下面的本地安装。
              </span>
            }
          />
        )}
        <PluginKindGroups
          items={filteredOfficial}
          renderItem={renderOfficial}
          emptyText={official.length === 0 ? '官方列表为空或暂无可用插件' : `当前分类没有可安装的${currentKindLabel}官方插件`}
        />
      </Card>

      <Card
        title={
          <span className="settings-section-title">
            <FolderOpenOutlined />安装非官方插件
          </span>
        }
      >
        <Space.Compact style={{ width: '100%' }}>
          <Input
            placeholder="本机插件文件夹或 .zip 的完整路径，例如 D:\plugins\example-oj"
            value={localPath}
            onChange={(e) => setLocalPath(e.target.value)}
            onPressEnter={() => void doInstallLocal()}
          />
          <Button style={{ minWidth: 96 }} loading={busy === 'local'} onClick={() => void doInstallLocal()}>
            本地安装
          </Button>
        </Space.Compact>
        <Space.Compact style={{ width: '100%', marginTop: 12 }}>
          <Input
            placeholder="或填写插件 .zip 的下载链接，例如 https://example.com/plugin.zip"
            value={zipUrl}
            onChange={(e) => setZipUrl(e.target.value)}
            onPressEnter={() => void doInstallFromUrl()}
          />
          <Button style={{ minWidth: 96 }} type="primary" loading={busy === 'url'} onClick={() => void doInstallFromUrl()}>
            从链接安装
          </Button>
        </Space.Compact>
        <div className="muted-note">
          不限定只能安装官方插件，但非官方插件无法验证来源：安装前会要求你确认风险自负。
        </div>
      </Card>
      </div>
      </div>
    </div>
  )
}
