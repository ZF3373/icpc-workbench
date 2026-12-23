import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** AI 助手文字排版：只钉阅读体验的关键不变量，避免以后调样式时又把长文挤回一坨。 */
const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/index.css'), 'utf8')

/** 取某个选择器首次出现时的声明块（该文件里的简单规则都没有嵌套大括号）。 */
function cssBlock(selector: string): string {
  const start = css.indexOf(selector)
  assert.ok(start > 0, `index.css 里找不到 ${selector}`)
  return css.slice(start, css.indexOf('}', start))
}

/** 取主题块内的一个 CSS 变量值。 */
function tokenIn(selector: string, name: string): string {
  const value = new RegExp(`--${name}\\s*:\\s*([^;]+);`).exec(cssBlock(selector))?.[1]
  assert.ok(value, `${selector} 缺少 --${name}`)
  return value.trim()
}

test('AI 助手宽屏时把正文收在 900px 阅读栏内，窄窗自动贴边', () => {
  const block = cssBlock('.plan-chat-msgs {')
  assert.match(block, /--chat-read-width:\s*900px/)
  assert.match(block, /padding-left:\s*max\(0px, calc\(\(100% - var\(--chat-read-width\)\) \/ 2\)\)/)
  assert.match(block, /padding-right:\s*max\(6px, calc\(\(100% - var\(--chat-read-width\)\) \/ 2\)\)/)
})

test('用户与助手气泡用中性底色区分，不再依赖彩色底', () => {
  assert.match(cssBlock('.plan-chat-msg {'), /box-sizing:\s*border-box/)
  const user = cssBlock('.plan-chat-msg-user {')
  assert.match(user, /background:\s*var\(--surface-3\)/)
  assert.match(user, /border:\s*1px solid var\(--line\)/)
  assert.match(user, /width:\s*fit-content/)
  assert.match(user, /max-width:\s*min\(92%, 720px\)/)
  const assistant = cssBlock('.plan-chat-msg-assistant {')
  assert.match(assistant, /background:\s*var\(--surface\)/)
  assert.match(assistant, /border:\s*1px solid var\(--line\)/)
})

test('粗体不再换色相：两套主题都使用与正文同色的高对比文字', () => {
  for (const theme of [':root', "[data-theme='light']"]) {
    assert.equal(tokenIn(theme, 'strong-text'), tokenIn(theme, 'text'))
  }
  assert.match(cssBlock('.markdown-body strong {'), /color:\s*var\(--strong-text\)/)
})

test('Markdown 标题靠字阶与留白分层，不再画左侧竖条', () => {
  const heading = /\.markdown-body h1,\s*\.markdown-body h2,\s*\.markdown-body h3,\s*\.markdown-body h4\s*\{([^}]*)\}/.exec(css)?.[1]
  assert.ok(heading, '找不到 Markdown 标题规则')
  assert.match(heading, /font-weight:\s*650/)
  assert.doesNotMatch(heading, /border-left/)
  assert.ok(!/\.markdown-body h[1-4][^{]*\{[^}]*border-left/.test(css), '标题不应使用左侧色条')
  assert.match(css, /\.markdown-body h1,\s*\.markdown-body h2\s*\{[^}]*margin-top:\s*22px/)
})

test('表格改成轻量卡片：外框圆角、行间细分隔线，不出全网格', () => {
  const wrap = cssBlock('.md-table-wrap {')
  assert.match(wrap, /border:\s*1px solid var\(--line\)/)
  assert.match(wrap, /border-radius:\s*8px/)
  const cells = /\.markdown-body th,\s*\.markdown-body td\s*\{([^}]*)\}/.exec(css)?.[1]
  assert.ok(cells, '找不到表格单元格规则')
  assert.match(cells, /border-bottom:\s*1px solid var\(--line-soft\)/)
  assert.doesNotMatch(cells, /border:\s*1px solid var\(--line\)/)
})

test('松散列表里的段落收紧，避免每行都撑成一个小段落', () => {
  assert.match(cssBlock('.markdown-body li > p {'), /margin:\s*4px 0/)
  assert.match(cssBlock('.markdown-body li > p:first-child {'), /margin-top:\s*0/)
  assert.match(cssBlock('.markdown-body li > p:last-child {'), /margin-bottom:\s*0/)
})

test('AI 消息正文改用 13.5px 基准，并随「对话文字」缩放', () => {
  const block = cssBlock('.plan-chat-msg .assistant-message-text .markdown-body {')
  assert.match(block, /font-size:\s*calc\(13\.5px \* var\(--ai-reply-text-zoom, 1\)\)/)
})
