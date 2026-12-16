import CodeMirror from '@uiw/react-codemirror'
import {
  acceptCompletion,
  autocompletion,
  completionStatus,
  startCompletion,
  type CompletionContext,
  type CompletionResult,
} from '@codemirror/autocomplete'
import { indentWithTab } from '@codemirror/commands'
import { cpp } from '@codemirror/lang-cpp'
import { markdown as markdownLang } from '@codemirror/lang-markdown'
import { HighlightStyle, indentUnit, syntaxHighlighting } from '@codemirror/language'
import { EditorView, keymap, type Command } from '@codemirror/view'
import { EditorState, type Extension } from '@codemirror/state'
import { tags as t } from '@lezer/highlight'
import { useMemo } from 'react'
import { useIndentSize } from '../editorSettings'
import { CPP_COMPLETIONS, cppTabCandidates, cppTabSuggestion, cppWordBefore } from '../cppCompletions'

export type CodeEditorLanguage = 'cpp' | 'markdown'

interface CodeEditorProps {
  /** antd Form.Item 会注入 value/onChange，故为可选 */
  value?: string
  onChange?: (value: string) => void
  language: CodeEditorLanguage
  /** 固定高度（px）；fill=true 时忽略，改为撑满父容器 */
  height?: number
  /** 撑满父容器高度（模板全屏编辑的三栏布局用），父元素需有确定高度 */
  fill?: boolean
  placeholder?: string
  maxLength?: number
  /** 只读模式：隐藏光标、禁用编辑，用于代码展示 */
  readOnly?: boolean
  /** 编辑器创建后的回调：拿到 EditorView 引用（NoteEditor 工具栏插入语法用） */
  onCreateEditor?: (view: EditorView) => void
  /** 额外扩展（粘贴/拖拽图片等 DOM 事件处理）：调用方用 useMemo/ref 保持引用稳定 */
  extraExtensions?: Extension[]
  /** C++ 编辑器：开启关键字自动提示与 Tab 补全 */
  enableCppCompletion?: boolean
  /** 给 CodeMirror 内容区设置可访问名称（替代 textarea 的 aria-label） */
  ariaLabel?: string
}

/**
 * 编辑器外观：颜色全部走 index.css 设计系统的 --code-* 变量，
 * 亮/暗主题由 [data-theme] 切换变量值，无需重新挂载编辑器。
 */
const appTheme = EditorView.theme(
  {
    '&': { backgroundColor: 'transparent', color: 'var(--code-text)', fontSize: '12.5px' },
    '.cm-content': {
      fontFamily: "'Cascadia Code', ui-monospace, 'SFMono-Regular', Consolas, monospace",
      caretColor: 'var(--brand)',
      lineHeight: '1.6',
      // Cascadia Code 默认开编程连字（!= 渲染成 ≠），代码里容易误读，关闭
      fontVariantLigatures: 'none',
      fontFeatureSettings: "'calt' 0, 'liga' 0",
    },
    '.cm-cursor': { borderLeftColor: 'var(--brand)' },
    '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--code-gutter)', border: 'none' },
    '.cm-activeLine': { backgroundColor: 'var(--overlay-1)' },
    '.cm-activeLineGutter': { backgroundColor: 'var(--overlay-2)' },
    '&.cm-focused': { outline: 'none' },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': {
      backgroundColor: 'var(--brand-soft)',
    },
    '.cm-placeholder': { color: 'var(--text-3)' },
    '.cm-tooltip.cm-tooltip-autocomplete': {
      border: '1px solid var(--line)',
      borderRadius: '8px',
      backgroundColor: 'var(--surface)',
      overflow: 'hidden',
    },
    '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
      backgroundColor: 'var(--brand-soft)',
      color: 'var(--text)',
    },
  },
  { dark: true },
)

/** 语法配色：变量值随主题切换（暗色雾蓝系 / 亮色深调系），标签分组不变 */
const highlight = HighlightStyle.define([
  { tag: t.keyword, color: 'var(--code-keyword)' },
  { tag: [t.controlKeyword, t.moduleKeyword], color: 'var(--code-control)' },
  { tag: [t.name, t.deleted, t.character, t.propertyName, t.macroName], color: 'var(--code-text)' },
  { tag: [t.function(t.variableName), t.labelName], color: 'var(--code-func)' },
  { tag: [t.color, t.constant(t.name), t.standard(t.name)], color: 'var(--code-const)' },
  { tag: [t.definition(t.name), t.separator], color: 'var(--code-text)' },
  { tag: [t.typeName, t.className, t.number, t.changed, t.annotation, t.self, t.namespace], color: 'var(--code-type)' },
  { tag: [t.operator, t.operatorKeyword, t.url, t.escape, t.regexp, t.link, t.special(t.string)], color: 'var(--code-operator)' },
  { tag: [t.meta, t.comment], color: 'var(--code-comment)', fontStyle: 'italic' },
  { tag: t.strong, fontWeight: 'bold' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: [t.heading], color: 'var(--code-func)', fontWeight: 'bold' },
  { tag: [t.invalid], color: 'var(--code-invalid)' },
])

/** C++ 关键字补全源：与 Tab 补全共用同一份词表，避免两处不一致。 */
function cppCompletionSource(context: CompletionContext): CompletionResult | null {
  const token = context.matchBefore(/#?[A-Za-z_][A-Za-z0-9_:]*/)
  if (!token || (token.from === token.to && !context.explicit)) return null
  return {
    from: token.from,
    options: CPP_COMPLETIONS,
    validFor: /^#?[A-Za-z_][A-Za-z0-9_:]*$/,
  }
}

/**
 * Tab：补全弹窗打开时接受候选；否则前缀有唯一匹配时直接补全；多候选时打开列表；
 * 没有可补内容或已经是完整关键字时保留原有缩进行为。
 */
const cppTabCompletion: Command = (view) => {
  if (completionStatus(view.state) === 'active') return acceptCompletion(view)
  const { state } = view
  const selection = state.selection.main
  if (!selection.empty) return indentWithTab.run?.(view) ?? false
  const line = state.doc.lineAt(selection.head)
  const before = state.sliceDoc(line.from, selection.head)
  const suggestion = cppTabSuggestion(before)
  if (suggestion) {
    const token = cppWordBefore(before)
    if (!token) return false
    const from = selection.head - token.word.length
    view.dispatch({
      changes: { from, to: selection.head, insert: suggestion },
      selection: { anchor: from + suggestion.length },
      userEvent: 'input.complete',
    })
    return true
  }
  if (cppTabCandidates(before).length > 1) return startCompletion(view)
  return indentWithTab.run?.(view) ?? false
}

/** 通用代码编辑器：代码用 C++ 高亮，思路/大纲用 Markdown 高亮（GFM） */
export default function CodeEditor({
  value,
  onChange,
  language,
  height = 200,
  fill = false,
  placeholder,
  maxLength,
  readOnly = false,
  onCreateEditor,
  extraExtensions,
  enableCppCompletion = false,
  ariaLabel,
}: CodeEditorProps) {
  const indentSize = useIndentSize()
  const cppCompletion = enableCppCompletion && language === 'cpp' && !readOnly
  const extensions = useMemo(
    () => [
      language === 'cpp' ? cpp() : markdownLang(),
      // 缩进偏好来自设置页（2/4 空格）；indentWithTab 与自动缩进均读取此 facet
      indentUnit.of(' '.repeat(indentSize)),
      appTheme,
      syntaxHighlighting(highlight),
      ...(extraExtensions ?? []),
      ...(cppCompletion
        ? [autocompletion({ override: [cppCompletionSource], activateOnTyping: true })]
        : []),
      // 在编辑器内限长：仅靠 onChange 截断时，若截断后的值与上一帧相同（value prop 不变），
      // CodeMirror 文档不会回滚，出现「显示全文、保存被截」的不一致。changeFilter 直接
      // 拒绝会让文档超限的变更，文档本身永不超长，显示与保存始终一致。
      ...(maxLength ? [EditorState.changeFilter.of((tr) => tr.newDoc.length <= maxLength)] : []),
      ...(ariaLabel ? [EditorView.contentAttributes.of({ 'aria-label': ariaLabel })] : []),
      ...(readOnly
        ? [
            EditorView.editable.of(false),
            // 只读展示：彻底隐藏光标、活动行高亮、活动行号高亮，
            // 让代码块像静态展示而非可交互编辑器
            EditorView.theme({
              '&': { caretColor: 'transparent' },
              '.cm-cursor': { display: 'none' },
              '.cm-activeLine': { backgroundColor: 'transparent' },
              '.cm-activeLineGutter': { backgroundColor: 'transparent' },
            }),
          ]
        : [keymap.of(cppCompletion ? [{ key: 'Tab', run: cppTabCompletion }, indentWithTab] : [indentWithTab])]),
      EditorView.lineWrapping,
    ],
    [language, indentSize, readOnly, extraExtensions, maxLength, cppCompletion, ariaLabel],
  )
  return (
    <div className={`code-editor${fill ? ' code-editor-fill' : ''}`}>
      <CodeMirror
        value={value ?? ''}
        height={fill ? '100%' : `${height}px`}
        indentWithTab={false}
        theme={appTheme}
        extensions={extensions}
        onCreateEditor={(view) => onCreateEditor?.(view)}
        basicSetup={{
          foldGutter: false,
          searchKeymap: false,
          autocompletion: false,
          highlightActiveLine: !readOnly,
          highlightActiveLineGutter: !readOnly,
        }}
        placeholder={placeholder}
        editable={!readOnly}
        readOnly={readOnly}
        onChange={(v) => onChange?.(maxLength ? v.slice(0, maxLength) : v)}
      />
    </div>
  )
}
