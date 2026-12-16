/**
 * 矩阵面板（DP 表）：行列标签 + 线性下标状态着色 + 指针（指向线性下标的格子）。
 * 格子可点击：点选加高亮描边（「问 AI 这一步」的定位入口）。
 */
import { memo, useState } from 'react'
import type { MatrixPanelState } from '../types'
import type { PanelPickProps } from '../pick'

const CELL = 56
const GAP = 6
const PTR_H = 4

function cellFill(s: MatrixPanelState, linear: number): string {
  if (s.selected.has(linear)) return 'var(--lecture-select)'
  if (s.highlighted.has(linear)) return 'var(--lecture-highlight)'
  if (s.patched.has(linear)) return 'var(--lecture-patch)'
  return 'var(--lecture-cell)'
}

function MatrixPanelInner({ st, sel, onPick, onEdit }: { st: MatrixPanelState } & PanelPickProps & { onEdit?: (idx: number, raw: string) => void }) {
  const hasRowLabels = st.rowLabels.length > 0
  const hasColLabels = st.colLabels.length > 0
  const labelW = hasRowLabels ? 72 : 0
  const labelH = hasColLabels ? 26 : 0
  const width = labelW + st.cols * (CELL + GAP)
  const height = PTR_H + labelH + st.rows * (CELL + GAP) + 8

  const cellXY = (linear: number): { x: number; y: number } => ({
    x: labelW + (linear % st.cols) * (CELL + GAP),
    y: PTR_H + labelH + Math.floor(linear / st.cols) * (CELL + GAP),
  })

  const picked = sel?.idxs ?? []
  const isPicked = (i: number): boolean => picked.includes(i)
  const [editing, setEditing] = useState<number | null>(null)
  const [draft, setDraft] = useState('')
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
      aria-label={st.title ?? '矩阵面板'}
    >
      {hasColLabels &&
        st.colLabels.map((label, c) => (
          <text key={c} x={labelW + c * (CELL + GAP) + CELL / 2} y={PTR_H + labelH / 2} className="lecture-cell-idx" textAnchor="middle" dominantBaseline="central">
            {label}
          </text>
        ))}
      {hasRowLabels &&
        st.rowLabels.map((label, r) => (
          <text key={r} x={labelW - 8} y={PTR_H + labelH + r * (CELL + GAP) + CELL / 2} className="lecture-cell-idx" textAnchor="end" dominantBaseline="central">
            {label}
          </text>
        ))}
      {Array.from({ length: st.rows * st.cols }, (_, i) => {
        const { x, y } = cellXY(i)
        return (
          <g
            key={i}
            className={`lecture-cell-g${onPick ? ' is-clickable' : ''}${isPicked(i) ? ' is-picked' : ''}`}
            onClick={onPick ? () => onPick(i) : undefined}
            onDoubleClick={onEdit ? () => { setEditing(i); setDraft(st.values[i] === null ? '' : String(st.values[i])) } : undefined}
          >
            <rect x={x} y={y} width={CELL} height={CELL} rx={6} className="lecture-cell" style={{ fill: cellFill(st, i) }} />
            <text x={x + CELL / 2} y={y + CELL / 2} className="lecture-cell-text" textAnchor="middle" dominantBaseline="central">
              {st.values[i] === null ? '' : String(st.values[i])}
            </text>
          </g>
        )
      })}
      {st.ptrs.map((p) => {
        const { x, y } = cellXY(Math.min(p.at, st.rows * st.cols - 1))
        return (
          <text
            key={p.id}
            x={x + CELL / 2}
            y={y + 13}
            textAnchor="middle"
            className="lecture-ptr-label"
            style={{ fill: p.color, pointerEvents: 'none' }}
          >
            {p.label}↓
          </text>
        )
      })}
    </svg>
    {onEdit && editing !== null && (() => {
      const { x, y } = cellXY(editing)
      return (
        <input
          className="lecture-cell-editor"
          style={{ left: `${((x + 3) / width) * 100}%`, top: `${(y / height) * 100}%`, width: `${(CELL / width) * 100}%`, height: `${(CELL / height) * 100}%` }}
          value={draft}
          autoFocus
          aria-label={`编辑矩阵第 ${editing} 格`}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit()
            else if (e.key === 'Escape') setEditing(null)
            e.stopPropagation()
          }}
        />
      )
    })()}
    </div>
  )
}

const MatrixPanel = memo(MatrixPanelInner)
export default MatrixPanel
