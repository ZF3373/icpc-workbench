/**
 * 插件卡片（应用商店网格里的一张）。
 *
 * 结构固定：头部（图标 + 名称 + 版本）/ 中部（两行简介）/ 底部（状态标签组 + 操作区）。
 * 状态只有三种，各自的操作区不同：
 *   · 已安装 —— 1px 绿色描边 + 极浅绿底，操作区是「开关（启用中）」+「更多」（卸载藏在这里）；
 *   · 可更新 —— 白底，操作区是主按钮「更新插件」+「更多」；
 *   · 未安装 —— 白底，操作区只有一个主按钮「安装」。
 * 整张卡可点开右侧抽屉看详情与配置；卡片内部的控件自己吃掉点击，不会误触抽屉。
 */
import type { CSSProperties } from 'react'
import { Dropdown } from 'antd'
import type { MenuProps } from 'antd'
import {
  IconBolt,
  IconCalendar,
  IconCheck,
  IconCode,
  IconMore,
  IconPlugin,
  IconTrash,
} from '../../components/icons'
import type { PluginCardModel } from './pluginViewModel'

export interface PluginCardProps {
  card: PluginCardModel
  /** 图标底色（平台品牌色）；没有平台信息时留空走中性色 */
  accentColor?: string
  busy: boolean
  onOpen: (card: PluginCardModel) => void
  onToggle: (card: PluginCardModel, enabled: boolean) => void
  onInstall: (card: PluginCardModel) => void
  onUninstall: (card: PluginCardModel) => void
}

function KindGlyph({ kind, size }: { kind: string; size: number }) {
  if (kind === 'platform') return <IconCode size={size} />
  if (kind === 'feature') return <IconBolt size={size} />
  if (kind === 'review-scheduler') return <IconCalendar size={size} />
  return <IconPlugin size={size} />
}

/** 两段式开关：轨道与滑块都按 Token 时长过渡，开合是滑过去的而不是跳过去的 */
function PluginSwitch({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean
  disabled: boolean
  label: string
  onChange: (next: boolean) => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`plugin-switch${checked ? ' is-on' : ''}`}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="plugin-switch-track">
        <span className="plugin-switch-thumb" />
      </span>
      <span className="plugin-switch-text">{checked ? '启用中' : '已停用'}</span>
    </button>
  )
}

export default function PluginCard({
  card,
  accentColor,
  busy,
  onOpen,
  onToggle,
  onInstall,
  onUninstall,
}: PluginCardProps) {
  const installed = card.installed
  const moreMenu: MenuProps['items'] = [
    { key: 'detail', label: '查看详情与配置' },
    { key: 'uninstall', label: '卸载（数据保留）', icon: <IconTrash size={14} />, danger: true },
  ]

  const onMore: MenuProps['onClick'] = ({ key, domEvent }) => {
    domEvent.stopPropagation()
    if (key === 'detail') onOpen(card)
    else if (key === 'uninstall') onUninstall(card)
  }

  const glyphStyle = accentColor ? ({ '--plugin-accent': accentColor } as CSSProperties) : undefined

  return (
    <article
      className={`plugin-card is-${card.state}${installed && !installed.enabled ? ' is-disabled' : ''}`}
      onClick={() => onOpen(card)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onOpen(card)
        }
      }}
      tabIndex={0}
      role="button"
      aria-label={`${card.name} 详情与配置`}
    >
      <header className="plugin-card-head">
        <span className="plugin-card-glyph" style={glyphStyle} aria-hidden="true">
          <KindGlyph kind={card.kind} size={18} />
        </span>
        <span className="plugin-card-name" title={card.name}>
          {card.name}
        </span>
        {card.version && <span className="plugin-card-version">{card.version}</span>}
      </header>

      <p className="plugin-card-desc">{card.description}</p>

      <footer className="plugin-card-foot">
        <span className="plugin-card-tags">
          {card.tags.map((tag) => (
            <span key={tag.text} className={`plugin-tag is-${tag.tone}`}>
              {tag.tone === 'green' && <IconCheck size={10} strokeWidth={2.4} />}
              {tag.text}
            </span>
          ))}
        </span>

        <span className="plugin-card-actions">
          {card.state === 'installed' && installed ? (
            <PluginSwitch
              checked={installed.enabled}
              disabled={busy}
              label={`${installed.enabled ? '停用' : '启用'} ${card.name}`}
              onChange={(next) => onToggle(card, next)}
            />
          ) : (
            <button type="button" className="plugin-card-primary" disabled={busy} onClick={() => onInstall(card)}>
              {busy ? '处理中…' : card.state === 'update' ? '更新插件' : '安装'}
            </button>
          )}

          {installed && (
            <Dropdown menu={{ items: moreMenu, onClick: onMore }} trigger={['click']} placement="bottomRight">
              <button type="button" className="plugin-card-more" aria-label={`${card.name} 更多操作`} disabled={busy}>
                <IconMore size={16} />
              </button>
            </Dropdown>
          )}
        </span>
      </footer>
    </article>
  )
}
