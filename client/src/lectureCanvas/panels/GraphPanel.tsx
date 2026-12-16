/**
 * 图面板：节点圆 + 边线（重边并行曲线 / 自环 / 有向箭头）+ 权重 + 状态着色
 * + 算法叠加（桥/MST/最短路高亮、割点徽章、凸包多边形）。
 *
 * 借鉴 xcpc-plugins graph-editor 的 renderer.computeEdgeGeometries（MIT）：
 * 同一对节点的重边按 multiIdx 展开并行二次贝塞尔；自环用三次贝塞尔绕节点一圈；
 * 有向边端点收缩出箭头。坐标由 fold 的布局器产出（已归一到 360×340 视区）。
 */
import { memo, useMemo, useState } from 'react'
import type { GraphPanelState } from '../types'
import type { PanelPickProps } from '../pick'

const R = 22
const CURVE = 22

interface EdgeGeom {
  d: string
  labelX: number
  labelY: number
  /** 有向箭头：终点角度 */
  endAngle: number
  tx: number
  ty: number
}

/** 二次贝塞尔并行曲线 / 自环（与 graph-editor 同思路，坐标已是屏幕系） */
function edgeGeom(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  multiIdx: number,
  multiCount: number,
  isLoop: boolean,
): EdgeGeom {
  if (isLoop) {
    // 自环：从节点上方出发绕一圈回到右上
    const baseAngle = -Math.PI / 2 + multiIdx * 0.85
    const spread = 0.44
    const a1 = baseAngle - spread
    const a2 = baseAngle + spread
    const reach = R * 2.4 + multiIdx * 12
    const sx = ax + Math.cos(a1) * R
    const sy = ay + Math.sin(a1) * R
    const tx = ax + Math.cos(a2) * R
    const ty = ay + Math.sin(a2) * R
    const c1x = ax + Math.cos(a1 - 0.4) * reach
    const c1y = ay + Math.sin(a1 - 0.4) * reach
    const c2x = ax + Math.cos(a2 + 0.4) * reach
    const c2y = ay + Math.sin(a2 + 0.4) * reach
    const labelX = 0.125 * sx + 0.375 * c1x + 0.375 * c2x + 0.125 * tx
    const labelY = 0.125 * sy + 0.375 * c1y + 0.375 * c2y + 0.125 * ty
    return { d: `M ${sx} ${sy} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${tx} ${ty}`, labelX, labelY, endAngle: Math.atan2(ty - c2y, tx - c2x), tx, ty }
  }
  const dx = bx - ax
  const dy = by - ay
  const dist = Math.hypot(dx, dy) || 1
  // 垂直向量（方向稳定：总是从 a 指向 b 的左手侧）
  const nx = -dy / dist
  const ny = dx / dist
  const offset = multiCount > 1 ? (multiIdx - (multiCount - 1) / 2) * CURVE : 0
  const mx = (ax + bx) / 2 + nx * offset
  const my = (ay + by) / 2 + ny * offset
  // 端点收缩到圆周
  const sDx = mx - ax
  const sDy = my - ay
  const sDist = Math.hypot(sDx, sDy) || 1
  const sx = ax + (sDx / sDist) * R
  const sy = ay + (sDy / sDist) * R
  const tDx = bx - mx
  const tDy = by - my
  const tDist = Math.hypot(tDx, tDy) || 1
  const tx = bx - (tDx / tDist) * (R + 3)
  const ty = by - (tDy / tDist) * (R + 3)
  const labelX = 0.25 * sx + 0.5 * mx + 0.25 * tx
  const labelY = 0.25 * sy + 0.5 * my + 0.25 * ty
  return { d: `M ${sx} ${sy} Q ${mx} ${my}, ${tx} ${ty}`, labelX, labelY, endAngle: Math.atan2(ty - my, tx - mx), tx, ty }
}

function nodeFill(s: GraphPanelState, id: string): string {
  const n = s.nodes.find((x) => x.id === id)
  if (!n) return 'var(--lecture-cell)'
  if (n.selected) return 'var(--lecture-select)'
  if (n.highlighted) return 'var(--lecture-highlight)'
  if (n.patched) return 'var(--lecture-patch)'
  return 'var(--lecture-cell)'
}

function GraphPanelInner({ st, sel, onPick, onEdit }: { st: GraphPanelState } & PanelPickProps & { onEdit?: (id: string, raw: string) => void }) {
  // 视框贴住内容包围盒：布局器把图居中在 360×340 里，小图四周会剩大片空白——
  // 按节点坐标 + 半径/自环/权重留白裁掉空边，画板里图不再独占一大块空区域。
  const box = useMemo(() => {
    if (st.nodes.length === 0) return { x: 0, y: 0, w: 360, h: 340 }
    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity
    for (const nd of st.nodes) {
      minX = Math.min(minX, nd.x)
      maxX = Math.max(maxX, nd.x)
      minY = Math.min(minY, nd.y)
      maxY = Math.max(maxY, nd.y)
    }
    const padX = R + 34
    const padY = R + 40
    const x = Math.max(0, minX - padX)
    const y = Math.max(0, minY - padY)
    return {
      x,
      y,
      w: Math.min(360, maxX + padX) - x,
      h: Math.min(340, maxY + padY) - y,
    }
  }, [st.nodes])
  const width = box.w
  const height = box.h
  const pos = new Map(st.nodes.map((n) => [n.id, n]))
  const picked = sel?.idxs ?? []
  const isPicked = (id: string): boolean => picked.includes(id)
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const commit = (): void => {
    if (editing !== null) onEdit?.(editing, draft)
    setEditing(null)
  }
  const editingNode = editing !== null ? pos.get(editing) : undefined
  return (
    <div className="lecture-svg-box">
    <svg
      className={`lecture-svg${onPick ? ' is-pickable' : ''}`}
      style={{ ['--lecture-width' as string]: `${width}px` }}
      viewBox={`${box.x} ${box.y} ${width} ${height}`}
      role="img"
      aria-label={st.title ?? '图面板'}
    >
      {/* 凸包多边形（几何模式） */}
      {st.hull && st.hull.length >= 3 && (
        <polygon
          points={st.hull
            .map((id) => {
              const n = pos.get(id)
              return n ? `${n.x},${n.y}` : null
            })
            .filter((p): p is string => p !== null)
            .join(' ')}
          className="lecture-hull"
          fill="none"
        />
      )}
      {st.edges.map((e, i) => {
        const a = pos.get(e.u)
        const b = pos.get(e.v)
        if (!a || !b) return null
        const g = edgeGeom(a.x, a.y, b.x, b.y, e.multiIdx ?? 0, e.multiCount ?? 1, e.u === e.v)
        const cls = e.algoHit ? 'lecture-edge is-algo' : e.traversed ? 'lecture-edge is-traversed' : 'lecture-edge'
        return (
          <g key={i}>
            <path d={g.d} className={cls} fill="none" />
            {st.directed && (
              <polygon
                points={arrowPoints(g.tx, g.ty, g.endAngle)}
                className={cls}
              />
            )}
            {e.weight !== undefined && (
              <text x={g.labelX} y={g.labelY - 4} className="lecture-edge-weight" textAnchor="middle">
                {e.weight}
              </text>
            )}
          </g>
        )
      })}
      {st.nodes.map((n) => (
        <g
          key={n.id}
          className={`lecture-node-g${onPick ? ' is-clickable' : ''}${isPicked(n.id) ? ' is-picked' : ''}`}
          style={{ transform: `translate(${n.x}px, ${n.y}px)`, transition: 'transform 200ms ease' }}
          onClick={onPick ? () => onPick(n.id) : undefined}
          onDoubleClick={onEdit ? () => { setEditing(n.id); setDraft(n.weight === undefined ? '' : String(n.weight)) } : undefined}
        >
          <circle r={R} cx={0} cy={0} className="lecture-node" style={{ fill: nodeFill(st, n.id) }} />
          <text x={0} y={0} className="lecture-node-text" textAnchor="middle" dominantBaseline="central">
            {n.label}
          </text>
          {n.weight !== undefined && (
            <text x={R + 6} y={-R} className="lecture-edge-weight">
              {n.weight}
            </text>
          )}
          {n.badge && (
            <text x={R - 4} y={-R + 2} className="lecture-node-badge">
              {n.badge}
            </text>
          )}
        </g>
      ))}
      {st.algoSummary && <title>{st.algoSummary}</title>}
    </svg>
    {onEdit && editingNode && (
      <input
        className="lecture-cell-editor"
        style={{
          left: `${((editingNode.x - R - box.x) / width) * 100}%`,
          top: `${((editingNode.y - R - box.y) / height) * 100}%`,
          width: `${((R * 2) / width) * 100}%`,
          height: `${((R * 2) / height) * 100}%`,
        }}
        value={draft}
        autoFocus
        aria-label={`编辑节点 ${editingNode.label} 的权重`}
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

/** 箭头三角（指向终点，边长 8） */
function arrowPoints(tx: number, ty: number, angle: number): string {
  const s = 8
  const back = angle + Math.PI
  const x1 = tx + Math.cos(back) * s
  const y1 = ty + Math.sin(back) * s
  const x2 = tx + Math.cos(angle + Math.PI / 2) * (s / 2)
  const y2 = ty + Math.sin(angle + Math.PI / 2) * (s / 2)
  const x3 = tx + Math.cos(angle - Math.PI / 2) * (s / 2)
  const y3 = ty + Math.sin(angle - Math.PI / 2) * (s / 2)
  return `${x1},${y1} ${x2},${y2} ${x3},${y3}`
}

const GraphPanel = memo(GraphPanelInner)
export default GraphPanel
