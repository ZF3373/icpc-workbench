/**
 * 数组面板：一维格子 + 指针箭头 + 状态着色。
 * SVG rect+text；viewBox 固定、宽度 100% 自适应面板（preserveAspectRatio 让格子铺满可用宽）。
 * 格子可点击：点选的格子加高亮描边（用户「问 AI 这一步」的定位入口）。
 */
import { memo, useState } from 'react'
import type { ArrayPanelState } from '../types'
import type { PanelPickProps } from '../pick'

const CELL = 56
const GAP = 6

function cellFill(s: ArrayPanelState, i: number): string {
  if (s.selected.has(i)) return 'var(--lecture-select)'
  if (s.highlighted.has(i)) return 'var(--lecture-highlight)'
  if (s.patched.has(i)) return 'var(--lecture-patch)'
  return 'var(--lecture-cell)'
}

function ArrayPanelInner({ st, sel, onPick, onEdit }: { st: ArrayPanelState } & PanelPickProps & { onEdit?: (idx: number, raw: string) => void }) {
  const n = st.values.length
  const width = n * (CELL + GAP)
  const [editing, setEditing] = useState<number | null>(null)
  const [draft, setDraft] = useState('')
  // 只将同格指针分层，确保不同格子的箭头齐平，同格时标签也留在视口内。
  const counts = new Map<number, number>()
  const pointers = st.ptrs.map((ptr) => {
    const layer = counts.get(ptr.at) ?? 0
    counts.set(ptr.at, layer + 1)
    return { ...ptr, layer }
  })
  const top = pointers.length ? 16 + 16 * Math.max(...counts.values()) : 6
  const height = top + CELL + 24
  const picked = sel?.idxs ?? []
  const isPicked = (i: number): boolean => picked.includes(i)
  const commit = (): void => {
    if (editing !== null) onEdit?.(editing, draft)
    setEditing(null)
  }
  return (
    <div className="lecture-svg-box">
    <svg
      className={`lecture-svg${onPick ? ' is-pickable' : ''}`}
      style={{ ['--lecture-width' as string]: `${width}px` }}
      viewBox={`-3 0 ${width} ${height}`}
      role="img"
      aria-label={st.title ?? '数组面板'}
    >
      {Array.from({ length: n }, (_, i) => (
        <g
          key={i}
          className={`lecture-cell-g${onPick ? ' is-clickable' : ''}${isPicked(i) ? ' is-picked' : ''}`}
          onClick={onPick ? () => onPick(i) : undefined}
          onDoubleClick={onEdit ? () => { setEditing(i); setDraft(st.values[i] === null ? '' : String(st.values[i])) } : undefined}
        >
          <rect
            x={i * (CELL + GAP)}
            y={top}
            width={CELL}
            height={CELL}
            rx={6}
            className="lecture-cell"
            style={{ fill: cellFill(st, i) }}
          />
          <text x={i * (CELL + GAP) + CELL / 2} y={top + CELL / 2} className="lecture-cell-text" textAnchor="middle" dominantBaseline="central">
            {st.values[i] === null ? '' : String(st.values[i])}
          </text>
          <text x={i * (CELL + GAP) + CELL / 2} y={top + CELL + 16} className="lecture-cell-idx" textAnchor="middle">
            {i}
          </text>
        </g>
      ))}
      {pointers.map((p) => (
        <g key={p.id} className="lecture-ptr" style={{ transform: `translateX(${p.at * (CELL + GAP)}px)`, transition: 'transform 200ms ease' }}>
          <text x={CELL / 2} y={top - 14 - p.layer * 16} textAnchor="middle" className="lecture-ptr-label" style={{ fill: p.color }}>
            {p.label}
          </text>
          {p.layer === 0 && (
            <path d={`M ${CELL / 2 - 6} ${top - 10} h 12 l -6 7 Z`} style={{ fill: p.color }} />
          )}
        </g>
      ))}
    </svg>
    {onEdit && editing !== null && (
      <input
        className="lecture-cell-editor"
        style={{ left: `${((editing * (CELL + GAP) + 3) / width) * 100}%`, top: `${(top / height) * 100}%`, width: `${(CELL / width) * 100}%`, height: `${(CELL / height) * 100}%` }}
        value={draft}
        autoFocus
        aria-label={`编辑 a[${editing}]`}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit()
          else if (e.key === 'Escape') setEditing(null)
          e.stopPropagation()
        }}
      />
    )}
    </div>
  )
}

/** memo：流式期间每帧重折叠，未变化的面板靠 props 引用比较跳过重渲染 */
const ArrayPanel = memo(ArrayPanelInner)
export default ArrayPanel
