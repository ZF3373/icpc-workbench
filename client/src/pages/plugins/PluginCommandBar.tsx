/**
 * 底部悬浮的「随心输入」栏：既是插件搜索框，也是快捷指令入口。
 *
 * 渲染到 document.body 而不是页面里：`.page-content` 带 `contain: layout paint`，
 * 会成为 fixed 后代的包含块并把它们裁进自己的盒子 —— 浮在页面里会跟着内容区滚动、
 * 还会被内容区边界切掉（AssistantDock 用 createPortal 也是同一个原因）。
 *
 * 指令（回车执行，纯前端解析，不联网）：
 *   · `安装 <名称>` / `更新 <名称>` → 对匹配的官方插件直接发起安装/更新
 *   · `启用 <名称>` / `停用 <名称>` / `卸载 <名称>` → 对匹配的已安装插件执行动作
 *   · 其余内容按关键词过滤卡片（名称 / 描述 / 分类 / 平台 / 标签）
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { IconClose, IconSearch, IconSend } from '../../components/icons'
import { parsePluginCommand, type PluginCommand } from './pluginViewModel'

interface PluginCommandBarProps {
  query: string
  onQueryChange: (next: string) => void
  onRunCommand: (command: PluginCommand) => void
  /** 当前网格里可见的卡片数（指令态下是「指令里的名称」匹配到的结果） */
  resultCount: number
  total: number
  onClear: () => void
  busy: boolean
}

export default function PluginCommandBar({
  query,
  onQueryChange,
  onRunCommand,
  resultCount,
  total,
  onClear,
  busy,
}: PluginCommandBarProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [focused, setFocused] = useState(false)
  const command = useMemo(() => parsePluginCommand(query), [query])

  // `/` 聚焦搜索框（输入框自身聚焦时不抢焦点）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return
      const el = e.target as HTMLElement | null
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return
      e.preventDefault()
      inputRef.current?.focus()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const submit = () => {
    if (command) onRunCommand(command)
  }

  const hint = command
    ? `回车执行：${
        command.action === 'install' ? '安装 / 更新' : command.action === 'enable' ? '启用' : command.action === 'disable' ? '停用' : '卸载'
      }「${command.keyword}」` + (resultCount === 0 ? ' · 没有匹配的插件' : resultCount > 1 ? ` · 匹配 ${resultCount} 个，将操作第一个` : '')
    : query.trim() === ''
      ? '搜索插件，或输入「安装 AtCoder」「停用 洛谷」这类指令'
      : `已匹配 ${resultCount} / ${total} 个插件`

  return createPortal(
    <div className={`plugin-command-bar${focused ? ' is-focused' : ''}`} role="search" aria-label="插件搜索与快捷指令">
      <div className="plugin-command-field">
        <IconSearch size={16} className="plugin-command-icon" />
        <input
          ref={inputRef}
          type="text"
          className="plugin-command-input"
          value={query}
          placeholder="随心输入：搜索插件，或「安装 AtCoder」「停用 洛谷」"
          aria-label="随心输入"
          onChange={(e) => onQueryChange(e.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              submit()
            } else if (e.key === 'Escape' && query !== '') {
              e.preventDefault()
              onClear()
            }
          }}
        />
        {query !== '' && (
          <button type="button" className="plugin-command-clear" onClick={onClear} aria-label="清空输入">
            <IconClose size={14} />
          </button>
        )}
        {command && (
          <button
            type="button"
            className="plugin-command-run"
            disabled={busy}
            onClick={submit}
            aria-label="执行指令"
          >
            <IconSend size={14} />
          </button>
        )}
      </div>
      <div className="plugin-command-hint">{hint}</div>
    </div>,
    document.body,
  )
}
