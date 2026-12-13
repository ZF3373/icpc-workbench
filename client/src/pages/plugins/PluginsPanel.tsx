/**
 * 「插件」页的三块内容（2026-12 从设置页独立出来，单独成页）。
 *
 * 1. **已安装**：启用/停用/卸载、版本、来源、签名状态、加载错误；
 * 2. **官方插件**：应用内列出的可安装官方插件（验签通过才可安装），离线时展示上次缓存并提示；
 * 3. **非官方插件**：本机路径或第三方下载链接，来源不受限制，但**必须确认风险自负**
 *    （明示敏感数据风险）。
 *
 * 卸载的语义在界面上要讲清楚：只删插件文件，**已有数据保留**，重新安装即恢复 ——
 * 否则用户会担心「卸了插件我的提交记录没了」而不敢卸。
 *
 * 这里只负责内容；页头（标题 / 描述）由 pages/Plugins.tsx 提供。
 */
import { useCallback, useEffect, useState } from 'react'
import { App as AntdApp, Alert, Button, Card, Empty, Input, List, Space, Switch, Tag, Typography } from 'antd'
import {
  AppstoreOutlined,
  CloudDownloadOutlined,
  DeleteOutlined,
  DownloadOutlined,
  FolderOpenOutlined,
  InboxOutlined,
  ReloadOutlined,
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
  restoreBundledPlugins,
  uninstallPlugin,
  type BundledPluginStatus,
  type InstalledPlugin,
  type OfficialPlugin,
} from '../../plugins'
import { refreshPlatformCatalog } from '../../platformCatalog'

const KIND_LABEL: Record<string, string> = {
  platform: 'OJ 平台',
  'ai-provider': 'AI 提供商',
  'review-scheduler': '复习排期算法',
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
  const [bundled, setBundled] = useState<BundledPluginStatus[]>([])
  const [loaded, setLoaded] = useState<string[]>([])
  const [apiVersion, setApiVersion] = useState<number | null>(null)
  const [official, setOfficial] = useState<OfficialPlugin[]>([])
  const [officialStale, setOfficialStale] = useState(false)
  const [officialError, setOfficialError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [localPath, setLocalPath] = useState('')
  const [zipUrl, setZipUrl] = useState('')

  const loadInstalled = useCallback(async () => {
    try {
      const r = await fetchInstalledPlugins()
      setInstalled(r.plugins)
      setBundled(r.bundled ?? [])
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
  }

  const doInstallOfficial = async (p: OfficialPlugin) => {
    setBusy(p.id)
    try {
      await installOfficialPlugin(p.id, p.installed)
      message.success(`已安装 ${p.name} ${p.version}`)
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

  const doRestoreBundled = async () => {
    setBusy('bundled')
    try {
      const r = await restoreBundledPlugins()
      if (r.installed.length > 0) message.success(`已恢复 ${r.installed.length} 个随应用插件`)
      else message.info('随应用插件都已在位，无需恢复')
      for (const f of r.failed) message.error(`${f.id} 恢复失败：${f.error}`)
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
             * 分类 / 来源 / 签名 / 平台 / 接口版本等次要信息统一放在第二行：
             * 之前它们与标题挤在同一行，卡片收窄后这行标签换行，行与行之间
             * 高低不齐（有的第二行是平台，有的第二行是标签）。分层后每行固定两行，
             * 第一行只留名字与状态（需要警惕的状态用红色/醒目标记），第二行是说明。
             */
            <Space size={6} wrap className="plugin-row-meta">
              <span>{KIND_LABEL[p.kind] ?? p.kind}</span>
              <span>{SOURCE_LABEL[p.source].text}</span>
              {p.signed && <span>已签名</span>}
              <span>
                平台：{p.platformIds.length > 0 ? p.platformIds.join('、') : '非平台插件'}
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

  return (
    <div className="plugins-panel">
      <div className="plugins-col">
      <Card
        title={
          <span className="settings-section-title">
            <AppstoreOutlined />已安装（{installed.length}）
          </span>
        }
      >
        <Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }}>
          功能模块不必都打包进安装包：装哪个插件就有哪个功能，卸载后已有数据保留。
          插件与主程序在同一进程内运行（没有沙箱）。官方插件经过签名验证；安装其它来源的插件前，需要你确认风险自负。
        </Paragraph>

        {installed.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有安装任何外置插件" />
        ) : (
          <List size="small" dataSource={installed} renderItem={renderInstalled} />
        )}
        <div className="muted-note">
          停用插件 = 这个插件的功能（含它带来的 OJ 平台）暂时不加载，<b>数据一律保留</b>：
          平台仍会出现在已有数据的筛选里，重新启用即恢复同步。
        </div>
      </Card>

      {bundled.length > 0 && (
        <Card
          title={
            <span className="settings-section-title">
              <InboxOutlined />随应用附带（{bundled.length}）
            </span>
          }
          extra={
            <Button
              size="small"
              loading={busy === 'bundled'}
              disabled={bundled.every((p) => p.installed)}
              onClick={() => void doRestoreBundled()}
            >
              {bundled.every((p) => p.installed) ? '全部在位' : '恢复缺失的'}
            </Button>
          }
        >
          <Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }}>
            这些官方插件包随安装包一起分发（已签名，安装时照常验签），首次启动会自动装好，
            所以更新之后平台不会「凭空消失」。随包版本比你在用的新时会自动升级（数据与启停状态不变）；
            卸载过的插件不会被自动装回来，需要时点右上角恢复。
          </Paragraph>
          <List
            size="small"
            dataSource={bundled}
            renderItem={(p) => (
              <List.Item>
                <List.Item.Meta
                  title={
                    <Space size={6} wrap>
                      <Text strong>{p.name}</Text>
                      <Tag color="blue">{p.version}</Tag>
                    </Space>
                  }
                  description={
                    /* 与「已安装」列表同一分层：第一行名字 + 版本，第二行是状态与说明 */
                    <Space size={6} wrap className="plugin-row-meta">
                      {p.installed ? (
                        <Tag color="green">已安装 {p.installedVersion}</Tag>
                      ) : p.previouslyInstalled ? (
                        <Tag color="orange">已卸载（不会自动装回）</Tag>
                      ) : (
                        <Tag color="red">未安装</Tag>
                      )}
                      <span>{p.id}</span>
                      <span>包大小 {(p.size / 1024).toFixed(0)} KB</span>
                    </Space>
                  }
                />
              </List.Item>
            )}
          />
        </Card>
      )}
      </div>

      <div className="plugins-col plugins-col-sticky">

      <Card
        title={
          <span className="settings-section-title">
            <CloudDownloadOutlined />官方插件（{official.length}）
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
        {official.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="官方列表为空或暂无可用插件" />
        ) : (
          <List
            size="small"
            dataSource={official}
            renderItem={(p) => (
              <List.Item
                actions={[
                  <Button
                    key="install"
                    size="small"
                    type="primary"
                    icon={<DownloadOutlined />}
                    loading={busy === p.id}
                    onClick={() => void doInstallOfficial(p)}
                  >
                    {p.installed ? '重新安装' : '安装'}
                  </Button>,
                ]}
              >
                <List.Item.Meta
                  title={
                    <Space size={6} wrap>
                      <Text strong>{p.name}</Text>
                      <Tag color="blue">{p.version}</Tag>
                      <Tag>{KIND_LABEL[p.kind] ?? p.kind}</Tag>
                      {p.installed && <Tag color="green">已安装 {p.installedVersion}</Tag>}
                    </Space>
                  }
                  description={<span style={{ fontSize: 12 }}>{p.description ?? ''}</span>}
                />
              </List.Item>
            )}
          />
        )}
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
  )
}
