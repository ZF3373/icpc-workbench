/**
 * 文字标注面板：要点/公式说明。`$…$` 行内公式用 KaTeX 渲染（与消息正文同款依赖），
 * 其余文本按纯文本渲染（不解析 Markdown，避免标注面板引入第二套排版规则）。
 */
import { memo, useMemo } from 'react'
import katex from 'katex'
import type { TextPanelState } from '../types'

/** 把 body 拆成 普通文本 / 行内公式 交替段（`$…$`，与 markdownMath 的行内口径一致） */
function splitMath(body: string): Array<{ math: boolean; text: string }> {
  const parts: Array<{ math: boolean; text: string }> = []
  let rest = body
  for (;;) {
    const start = rest.indexOf('$')
    if (start === -1) {
      if (rest) parts.push({ math: false, text: rest })
      return parts
    }
    const end = rest.indexOf('$', start + 1)
    if (end === -1) {
      parts.push({ math: false, text: rest })
      return parts
    }
    if (start > 0) parts.push({ math: false, text: rest.slice(0, start) })
    parts.push({ math: true, text: rest.slice(start + 1, end) })
    rest = rest.slice(end + 1)
  }
}

function TextPanelInner({ st, editing, onEditStart, onEditCommit }: {
  st: TextPanelState
  editing?: boolean
  onEditStart?: () => void
  onEditCommit?: (body: string) => void
}) {
  const segments = useMemo(() => splitMath(st.body), [st.body])
  if (editing) {
    return (
      <textarea
        className="lecture-text-editor"
        defaultValue={st.body}
        autoFocus
        aria-label="编辑标注内容"
        rows={Math.min(8, Math.max(3, st.body.split('\n').length + 1))}
        onBlur={(e) => onEditCommit?.(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) onEditCommit?.((e.target as HTMLTextAreaElement).value)
          else if (e.key === 'Escape') onEditCommit?.(st.body)
          e.stopPropagation()
        }}
      />
    )
  }
  return (
    <div className="lecture-text-panel" onDoubleClick={onEditStart}>
      {segments.map((seg, i) =>
        seg.math ? (
          <MathSpan key={i} tex={seg.text} />
        ) : (
          <span key={i}>{seg.text}</span>
        ),
      )}
    </div>
  )
}

function MathSpan({ tex }: { tex: string }) {
  // throwOnError: false —— 公式写错退回源码文本，与 Markdown.tsx 的 KaTeX 口径一致
  const html = useMemo(() => {
    try {
      return katex.renderToString(tex, { throwOnError: false, output: 'html' })
    } catch {
      return null
    }
  }, [tex])
  if (html === null) return <code>{tex}</code>
  return <span dangerouslySetInnerHTML={{ __html: html }} />
}

const TextPanel = memo(TextPanelInner)
export default TextPanel
