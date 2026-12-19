/**
 * 插件详情 / 配置抽屉。
 *
 * 列表页只留「名字 + 简介 + 标签 + 一个操作」，把原来挤在页面上的东西全收进这里：
 * 版本与接口匹配、加载错误、带来的平台 / 功能、下载地址与校验值、
 * 以及「本地路径 / 第三方链接」两条非官方安装入口（都在这里做完风险确认）。
 */
import { useState } from 'react'
import { App as AntdApp, Button, Descriptions, Drawer, Input, Switch, Typography } from 'antd'
import {
  IconAlert,
  IconCheck,
  IconExternal,
  IconPlus,
  IconSync,
  IconTrash,
} from '../../components/icons'
import type { PluginCardModel } from './pluginViewModel'

const { Paragraph, Text } = Typography

function formatSize(bytes?: number): string {
  if (typeof bytes !== 'number' || bytes <= 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

export interface PluginDetailDrawerProps {
  card: PluginCardModel | null
  onClose: () => void
  /** 主程序当前的插件接口版本（用于提示版本不匹配） */
  apiVersion: number | null
  busy: boolean
  onToggle: (card: PluginCardModel, enabled: boolean) => void
  onInstall: (card: PluginCardModel) => void
  onUninstall: (card: PluginCardModel) => void
  onInstallLocal: (path: string) => Promise<boolean>
  onInstallUrl: (url: string) => Promise<boolean>
  onRefreshOfficial: () => void
  refreshing: boolean
  onOpenSettings: () => void
}

export default function PluginDetailDrawer({
  card,
  onClose,
  apiVersion,
  busy,
  onToggle,
  onInstall,
  onUninstall,
  onInstallLocal,
  onInstallUrl,
  onRefreshOfficial,
  refreshing,
  onOpenSettings,
}: PluginDetailDrawerProps) {
  const { message } = AntdApp.useApp()
  const [localPath, setLocalPath] = useState('')
  const [zipUrl, setZipUrl] = useState('')
  const [localBusy, setLocalBusy] = useState(false)
  const [urlBusy, setUrlBusy] = useState(false)

  const installed = card?.installed ?? null
  const official = card?.official ?? null
  const versionMismatch =
    card !== null && apiVersion !== null && card.apiVersion !== null && card.apiVersion !== apiVersion

  const submitLocal = async () => {
    const path = localPath.trim()
    if (path === '') {
      message.warning('请填写插件文件夹或 .zip 的完整路径')
      return
    }
    setLocalBusy(true)
    try {
      if (await onInstallLocal(path)) setLocalPath('')
    } finally {
      setLocalBusy(false)
    }
  }

  const submitUrl = async () => {
    const url = zipUrl.trim()
    if (!/^https?:\/\//i.test(url)) {
      message.warning('请填写插件 .zip 的下载链接（以 http:// 或 https:// 开头）')
      return
    }
    setUrlBusy(true)
    try {
      if (await onInstallUrl(url)) setZipUrl('')
    } finally {
      setUrlBusy(false)
    }
  }

  return (
    <Drawer
      open={card !== null}
      onClose={onClose}
      width={480}
      destroyOnHidden
      title={card ? `${card.name} · 详情与配置` : '插件详情'}
    >
      {card && (
        <div className="plugin-drawer">
          <section className="plugin-drawer-section">
            <div className="plugin-drawer-title">{card.name}</div>
            <div className="plugin-drawer-meta">
              <span className="plugin-tag is-blue">v{card.version}</span>
              <span className="plugin-tag is-neutral">{card.kindLabel}</span>
              {card.author && <span className="plugin-tag is-neutral">{card.author}</span>}
              {card.tags.map((tag) => (
                <span key={tag.text} className={`plugin-tag is-${tag.tone}`}>
                  {tag.tone === 'green' && <IconCheck size={10} strokeWidth={2.4} />}
                  {tag.text}
                </span>
              ))}
            </div>
            <Paragraph className="plugin-drawer-desc">{card.description}</Paragraph>
          </section>

          <section className="plugin-drawer-section">
            <div className="plugin-drawer-subtitle">状态</div>
            {installed ? (
              <div className="plugin-drawer-row">
                <span className="plugin-drawer-row-label">启用</span>
                <Switch
                  size="small"
                  checked={installed.enabled}
                  loading={busy}
                  onChange={(next) => onToggle(card, next)}
                />
                <span className="plugin-drawer-row-note">
                  {installed.enabled ? '已启用，功能与平台入口可用' : '已停用，数据一律保留'}
                </span>
              </div>
            ) : (
              <div className="plugin-drawer-row">
                <span className="plugin-drawer-row-label">状态</span>
                <span className="plugin-drawer-row-note">未安装</span>
              </div>
            )}

            {installed && !installed.manifestOk && (
              <div className="plugin-drawer-alert">
                <IconAlert size={14} />
                <span>插件文件损坏或清单无法解析，重新安装可修复。</span>
              </div>
            )}
            {installed && installed.enabled && !card.loaded && (
              <div className="plugin-drawer-alert">
                <IconAlert size={14} />
                <span>已启用但没有被主程序加载，试试重新安装。</span>
              </div>
            )}
            {installed?.lastError && (
              <div className="plugin-drawer-alert">
                <IconAlert size={14} />
                <span>加载错误：{installed.lastError}</span>
              </div>
            )}
            {versionMismatch && (
              <div className="plugin-drawer-alert">
                <IconAlert size={14} />
                <span>
                  插件按接口 v{card.apiVersion} 编写，本程序是 v{apiVersion}，可能不兼容。
                </span>
              </div>
            )}
          </section>

          <section className="plugin-drawer-section">
            <div className="plugin-drawer-subtitle">详情</div>
            <Descriptions size="small" column={1} colon={false} className="plugin-drawer-desc-table">
              <Descriptions.Item label="插件 id">{card.id}</Descriptions.Item>
              {installed && <Descriptions.Item label="安装来源">{sourceText(installed.source)}</Descriptions.Item>}
              {installed && <Descriptions.Item label="安装时间">{installed.installedAt}</Descriptions.Item>}
              {official?.size ? <Descriptions.Item label="包大小">{formatSize(official.size)}</Descriptions.Item> : null}
              {official?.sha256 && (
                <Descriptions.Item label="SHA-256">
                  <span className="plugin-drawer-hash">{official.sha256}</span>
                </Descriptions.Item>
              )}
              {card.platformIds.length > 0 && (
                <Descriptions.Item label="带来的平台">{card.platformIds.join('、')}</Descriptions.Item>
              )}
              {card.featureIds.length > 0 && (
                <Descriptions.Item label="带来的功能">{card.featureIds.join('、')}</Descriptions.Item>
              )}
            </Descriptions>
            {official?.downloadUrl && (
              <a className="plugin-drawer-link" href={official.downloadUrl} target="_blank" rel="noreferrer">
                <IconExternal size={13} />
                官方下载页
              </a>
            )}
          </section>

          <section className="plugin-drawer-section">
            <div className="plugin-drawer-subtitle">配置</div>
            {card.platformIds.length > 0 ? (
              <div className="plugin-drawer-note">
                这个插件带来的平台账号与 Cookie 在「设置 → 平台与账号」里配置。
                <Button size="small" onClick={onOpenSettings}>
                  去设置
                </Button>
              </div>
            ) : (
              <div className="plugin-drawer-note">这个插件没有需要单独配置的项目。</div>
            )}
          </section>

          <section className="plugin-drawer-section">
            <div className="plugin-drawer-subtitle">操作</div>
            <div className="plugin-drawer-actions">
              {official && (
                <Button
                  type="primary"
                  loading={busy}
                  icon={card.hasUpdate ? <IconSync size={14} /> : <IconPlus size={14} />}
                  onClick={() => onInstall(card)}
                >
                  {card.hasUpdate ? '更新插件' : installed ? '重新安装' : '安装'}
                </Button>
              )}
              {installed && (
                <Button danger icon={<IconTrash size={14} />} loading={busy} onClick={() => onUninstall(card)}>
                  卸载
                </Button>
              )}
              <Button icon={<IconSync size={14} />} loading={refreshing} onClick={onRefreshOfficial}>
                刷新官方列表
              </Button>
            </div>
            <Text type="secondary" className="plugin-drawer-hint">
              卸载只删插件文件，已有的刷题数据全部保留；重新安装后立刻恢复可用。
            </Text>
          </section>

          <section className="plugin-drawer-section">
            <div className="plugin-drawer-subtitle">安装其它来源的插件</div>
            <Paragraph type="secondary" className="plugin-drawer-hint">
              不限定只能装官方插件，但非官方插件无法验证来源：安装前会要求你确认风险自负。
            </Paragraph>
            <div className="plugin-drawer-field">
              <Input
                placeholder="本机插件文件夹或 .zip 的完整路径"
                value={localPath}
                onChange={(e) => setLocalPath(e.target.value)}
                onPressEnter={() => void submitLocal()}
              />
              <Button loading={localBusy} onClick={() => void submitLocal()}>
                本地安装
              </Button>
            </div>
            <div className="plugin-drawer-field">
              <Input
                placeholder="或插件 .zip 的下载链接（https://…）"
                value={zipUrl}
                onChange={(e) => setZipUrl(e.target.value)}
                onPressEnter={() => void submitUrl()}
              />
              <Button loading={urlBusy} onClick={() => void submitUrl()}>
                从链接安装
              </Button>
            </div>
          </section>
        </div>
      )}
    </Drawer>
  )
}

function sourceText(source: NonNullable<PluginCardModel['installed']>['source']): string {
  if (source === 'official') return '官方列表（验签通过）'
  if (source === 'local') return '本机路径'
  return '第三方链接'
}
