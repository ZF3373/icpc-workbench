/**
 * 图布局器（借鉴 xcpc-plugins graph-editor 的 physics.ts，MIT，重写适配本协议）。
 *
 * 与 graph-editor 的差异：本模块是**纯函数**（输入节点/边 → 写坐标），无 requestAnimationFrame、
 * 无 DOM——画板在 fold 后一次性布局，不做持续模拟。force 布局预热若干步后收敛，
 * 坐标节点 / fx,fy 节点 pinned 不动。
 *
 * 布局选择：
 * - tree      叶子宽度递归（xGap 按子树宽），多棵树并排，root 优先
 * - bipartite 二染色分左右两列（非二分图按奇偶兜底）
 * - circle    环形（半径随 n 自适应，借鉴 applyCircleLayout）
 * - grid      网格
 * - force     Fruchterman-Reingold 简化版（库仑斥力 + 弹簧 + 中心重力），
 *             有坐标的节点 pinned，其余从环形初始化预热
 */

export interface LayoutNode {
  id: string
  x: number
  y: number
  pinned: boolean
}

export interface LayoutEdge {
  u: string
  v: string
}

export type GraphLayout = 'force' | 'circle' | 'tree' | 'bipartite' | 'grid'

/** 写回坐标（就地修改传入节点）。确定性：无 Math.random，同一输入恒产同一布局。 */
export function applyLayout(
  nodes: LayoutNode[],
  edges: LayoutEdge[],
  layout: GraphLayout,
  opts: { directed?: boolean; root?: string } = {},
): void {
  if (nodes.length === 0) return
  switch (layout) {
    case 'tree':
      applyTreeLayout(nodes, edges, opts.root ?? null)
      break
    case 'bipartite':
      applyBipartiteLayout(nodes, edges)
      break
    case 'circle':
      applyCircleLayout(nodes)
      break
    case 'grid':
      applyGridLayout(nodes)
      break
    case 'force':
    default:
      applyForceLayout(nodes, edges)
      break
  }
}

/** 树布局：叶子宽度递归（借鉴 applyTreeLayout），多棵树并排，整体居中。 */
export function applyTreeLayout(
  nodes: LayoutNode[],
  edges: LayoutEdge[],
  rootId: string | null,
): void {
  const adj = new Map<string, string[]>()
  for (const nd of nodes) adj.set(nd.id, [])
  for (const e of edges) {
    if (e.u === e.v) continue
    adj.get(e.u)?.push(e.v)
    adj.get(e.v)?.push(e.u)
  }
  const orderedRoots: string[] = []
  if (rootId && adj.has(rootId)) orderedRoots.push(rootId)
  for (const nd of nodes) if (nd.id !== rootId) orderedRoots.push(nd.id)

  const visited = new Set<string>()
  const childrenMap = new Map<string, string[]>()
  const trees: string[] = []
  for (const r of orderedRoots) {
    if (visited.has(r)) continue
    trees.push(r)
    const q = [r]
    visited.add(r)
    while (q.length > 0) {
      const u = q.shift()!
      const ch: string[] = []
      for (const v of adj.get(u) ?? []) {
        if (!visited.has(v)) {
          visited.add(v)
          ch.push(v)
          q.push(v)
        }
      }
      childrenMap.set(u, ch)
    }
  }

  const widthMap = new Map<string, number>()
  const calcWidth = (u: string): number => {
    const ch = childrenMap.get(u) ?? []
    if (ch.length === 0) {
      widthMap.set(u, 1)
      return 1
    }
    let w = 0
    for (const v of ch) w += calcWidth(v)
    widthMap.set(u, w)
    return w
  }

  const xGap = 84
  const yGap = 86
  const pos = new Map<string, { x: number; y: number }>()
  let offsetX = 0
  for (const root of trees) {
    const totalW = calcWidth(root)
    const assign = (u: string, left: number, depth: number): void => {
      const w = widthMap.get(u) ?? 1
      pos.set(u, { x: (left + w / 2) * xGap, y: depth * yGap })
      let cur = left
      for (const v of childrenMap.get(u) ?? []) {
        const vw = widthMap.get(v) ?? 1
        assign(v, cur, depth + 1)
        cur += vw
      }
    }
    assign(root, offsetX, 0)
    offsetX += totalW + 1.2
  }

  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const p of pos.values()) {
    minX = Math.min(minX, p.x)
    maxX = Math.max(maxX, p.x)
    minY = Math.min(minY, p.y)
    maxY = Math.max(maxY, p.y)
  }
  const cx = (minX + maxX) / 2
  const cy = (minY + maxY) / 2
  for (const nd of nodes) {
    const p = pos.get(nd.id)
    if (p) {
      nd.x = p.x - cx
      nd.y = p.y - cy
    }
  }
}

/** 二分图布局：染色分左右两列（借鉴 applyBipartiteLayout）。 */
export function applyBipartiteLayout(nodes: LayoutNode[], edges: LayoutEdge[]): void {
  const adj = new Map<string, string[]>()
  for (const nd of nodes) adj.set(nd.id, [])
  for (const e of edges) {
    if (e.u === e.v) continue
    adj.get(e.u)?.push(e.v)
    adj.get(e.v)?.push(e.u)
  }
  const color = new Map<string, 0 | 1>()
  for (const start of nodes) {
    if (color.has(start.id)) continue
    color.set(start.id, 0)
    const q = [start.id]
    while (q.length > 0) {
      const u = q.shift()!
      for (const v of adj.get(u) ?? []) {
        if (!color.has(v)) {
          color.set(v, color.get(u) === 0 ? 1 : 0)
          q.push(v)
        }
      }
    }
  }
  const left: LayoutNode[] = []
  const right: LayoutNode[] = []
  for (const nd of nodes) {
    if ((color.get(nd.id) ?? 0) === 0) left.push(nd)
    else right.push(nd)
  }
  const colX = 130
  const rowGap = 72
  left.forEach((nd, i) => {
    nd.x = -colX
    nd.y = (i - (left.length - 1) / 2) * rowGap
  })
  right.forEach((nd, i) => {
    nd.x = colX
    nd.y = (i - (right.length - 1) / 2) * rowGap
  })
}

export function applyCircleLayout(nodes: LayoutNode[]): void {
  const n = nodes.length
  if (n === 0) return
  const r = Math.max(85, (n * 54) / (2 * Math.PI))
  nodes.forEach((nd, i) => {
    const a = (2 * Math.PI * i) / n - Math.PI / 2
    nd.x = Math.cos(a) * r
    nd.y = Math.sin(a) * r
  })
}

export function applyGridLayout(nodes: LayoutNode[]): void {
  const n = nodes.length
  if (n === 0) return
  const cols = Math.ceil(Math.sqrt(n))
  nodes.forEach((nd, i) => {
    nd.x = (i % cols) * 100
    nd.y = Math.floor(i / cols) * 90
  })
}

/**
 * 力导向：库仑斥力 + 弹簧 + 中心重力，预热 warm 步后清速度。
 * pinned（有坐标 / fx,fy）的节点不动；未 pinned 的从环形初始化。
 * 无随机数：重叠时用「下标哈希」方向抖动，保证确定性。
 */
export function applyForceLayout(
  nodes: LayoutNode[],
  edges: LayoutEdge[],
  opts: { warm?: number; idealLen?: number } = {},
): void {
  const n = nodes.length
  if (n === 0) return
  const warm = opts.warm ?? 120
  const idealLen = opts.idealLen ?? 115
  // 未定位的节点环形初始化（有坐标的保持原位）
  const free = nodes.filter((nd) => !nd.pinned)
  if (free.length > 0) {
    const r = Math.max(85, (free.length * 54) / (2 * Math.PI))
    free.forEach((nd, i) => {
      const a = (2 * Math.PI * i) / free.length - Math.PI / 2
      nd.x = Math.cos(a) * r
      nd.y = Math.sin(a) * r
    })
  }
  if (n === 1) return

  const idx = new Map<string, number>()
  nodes.forEach((nd, i) => idx.set(nd.id, i))
  const vx = new Float64Array(n)
  const vy = new Float64Array(n)
  const repulsion = 7800
  const springK = 0.045
  const gravity = 0.008
  const damping = 0.82
  const maxStep = 22

  for (let step = 0; step < warm; step++) {
    const fx = new Float64Array(n)
    const fy = new Float64Array(n)
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let dx = nodes[i].x - nodes[j].x
        let dy = nodes[i].y - nodes[j].y
        let distSq = dx * dx + dy * dy
        if (distSq < 1) {
          // 确定性抖动（替代 graph-editor 的 Math.random）
          const h = (i * 73856093) ^ (j * 19349663)
          dx = (h & 1) === 0 ? 2 : -2
          dy = (h & 2) === 0 ? 1.5 : -1.5
          distSq = dx * dx + dy * dy
        }
        const dist = Math.sqrt(distSq)
        const force = repulsion / distSq
        const ux = (dx / dist) * force
        const uy = (dy / dist) * force
        fx[i] += ux
        fy[i] += uy
        fx[j] -= ux
        fy[j] -= uy
      }
    }
    // 重边只算一根弹簧（与 graph-editor 相同，避免重边把两点压到一起）
    const seenPairs = new Set<string>()
    for (const e of edges) {
      const u = idx.get(e.u)
      const v = idx.get(e.v)
      if (u === undefined || v === undefined || u === v) continue
      const key = u < v ? `${u}:${v}` : `${v}:${u}`
      if (seenPairs.has(key)) continue
      seenPairs.add(key)
      const dx = nodes[v].x - nodes[u].x
      const dy = nodes[v].y - nodes[u].y
      const dist = Math.hypot(dx, dy) || 0.01
      const force = (dist - idealLen) * springK
      const ux = (dx / dist) * force
      const uy = (dy / dist) * force
      fx[u] += ux
      fy[u] += uy
      fx[v] -= ux
      fy[v] -= uy
    }
    let meanX = 0
    let meanY = 0
    for (let i = 0; i < n; i++) {
      meanX += nodes[i].x
      meanY += nodes[i].y
    }
    meanX /= n
    meanY /= n
    for (let i = 0; i < n; i++) {
      const nd = nodes[i]
      if (nd.pinned) {
        vx[i] = 0
        vy[i] = 0
        continue
      }
      fx[i] -= (nd.x - meanX) * gravity
      fy[i] -= (nd.y - meanY) * gravity
      vx[i] = (vx[i] + fx[i]) * damping
      vy[i] = (vy[i] + fy[i]) * damping
      const speed = Math.hypot(vx[i], vy[i])
      if (speed > maxStep) {
        vx[i] = (vx[i] / speed) * maxStep
        vy[i] = (vy[i] / speed) * maxStep
      }
      nd.x += vx[i]
      nd.y += vy[i]
    }
  }
  // 收敛后清速度（本模块不持续模拟）
  vx.fill(0)
  vy.fill(0)
}
