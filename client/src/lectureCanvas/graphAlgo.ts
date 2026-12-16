/**
 * 图算法叠加（借鉴 xcpc-plugins graph-editor 的 algos.ts，MIT，重写适配本协议）。
 *
 * 与 graph-editor 的差异：输入是本画布的节点/边渲染态，输出是**标记集**
 * （highlightNodes / highlightEdges / badges / hull），由 GraphPanel 渲染；
 * 不做 UI、不做 tab 状态。算法本身与 graph-editor 同思路：
 * Tarjan 桥割点、Kruskal MST、二染色、Dijkstra 最短路、Andrew 凸包、树直径/重心。
 *
 * 纯函数、无依赖，单测直接钉行为。
 */
import type { GraphEdgeView, GraphNodeView } from './types'

export type GraphAlgoId = 'bridges' | 'mst' | 'bipartite' | 'sp' | 'hull' | 'tree' | 'clear'

export interface GraphAlgoResult {
  summary: string
  /** 高亮节点 id（割点 / 路径 / 重心 / 奇环） */
  highlightNodes: Set<string>
  /** 高亮边 u\u0000v 键（桥 / MST / 最短路 / 凸包边） */
  highlightEdges: Set<string>
  /** 最短路精确选中的原始边，区分反向边和同向重边。 */
  pathEdges?: Set<GraphEdgeView>
  /** 节点徽章（割 / C / S / T） */
  badges: Map<string, string>
  /** 凸包顶点 id 环序（hull 算法才有） */
  hull: string[] | null
}

const ekey = (u: string, v: string): string => `${u}\u0000${v}`

function warning(summary: string): GraphAlgoResult {
  return { summary, highlightNodes: new Set(), highlightEdges: new Set(), badges: new Map(), hull: null }
}

/** 入口：algo 名 + 可选端点（最短路 [start, end]） */
export function computeGraphAlgo(
  algo: GraphAlgoId,
  nodes: readonly GraphNodeView[],
  edges: readonly GraphEdgeView[],
  opts: { directed?: boolean; endpoints?: string[] } = {},
): GraphAlgoResult | null {
  if (algo === 'clear' || nodes.length === 0) return null
  switch (algo) {
    case 'bridges':
      return opts.directed ? warning('桥与割点仅适用于无向图') : computeBridgesAndCuts(nodes, edges)
    case 'mst':
      return computeMST(nodes, edges)
    case 'bipartite':
      return computeBipartite(nodes, edges)
    case 'sp':
      return computeShortestPath(nodes, edges, opts.endpoints ?? [], opts.directed)
    case 'hull':
      return computeConvexHull(nodes)
    case 'tree':
      return opts.directed ? warning('树的直径与重心仅适用于无向树') : computeTreeProps(nodes, edges)
  }
}

/** Tarjan 桥 + 割点（跳父边用边编号，重边场景与 graph-editor 一致） */
export function computeBridgesAndCuts(
  nodes: readonly GraphNodeView[],
  edges: readonly GraphEdgeView[],
): GraphAlgoResult {
  const adj = new Map<string, Array<{ to: string; ei: number }>>()
  for (const n of nodes) adj.set(n.id, [])
  edges.forEach((e, ei) => {
    adj.get(e.u)?.push({ to: e.v, ei })
    if (e.u !== e.v) adj.get(e.v)?.push({ to: e.u, ei })
  })
  const dfn = new Map<string, number>()
  const low = new Map<string, number>()
  const bridges = new Set<string>()
  const cuts = new Set<string>()
  let timer = 0
  const dfs = (u: string, parentEi: number): void => {
    timer++
    dfn.set(u, timer)
    low.set(u, timer)
    let children = 0
    for (const { to: v, ei } of adj.get(u) ?? []) {
      if (ei === parentEi) continue
      if (!dfn.has(v)) {
        children++
        dfs(v, ei)
        low.set(u, Math.min(low.get(u)!, low.get(v)!))
        if (low.get(v)! > dfn.get(u)!) bridges.add(ekey(edges[ei]!.u, edges[ei]!.v))
        if (parentEi !== -1 && low.get(v)! >= dfn.get(u)!) cuts.add(u)
      } else {
        low.set(u, Math.min(low.get(u)!, dfn.get(v)!))
      }
    }
    if (parentEi === -1 && children > 1) cuts.add(u)
  }
  for (const n of nodes) if (!dfn.has(n.id)) dfs(n.id, -1)
  const badges = new Map<string, string>()
  for (const c of cuts) badges.set(c, '割')
  return {
    summary: `桥 ${bridges.size} 条，割点 ${cuts.size} 个`,
    highlightNodes: cuts,
    highlightEdges: bridges,
    badges,
    hull: null,
  }
}

/** Kruskal MST（无权边按 1 计） */
export function computeMST(
  nodes: readonly GraphNodeView[],
  edges: readonly GraphEdgeView[],
): GraphAlgoResult {
  const parent = new Map<string, string>()
  for (const n of nodes) parent.set(n.id, n.id)
  const find = (x: string): string => {
    let r = x
    while (parent.get(r) !== r) r = parent.get(r)!
    let cur = x
    while (cur !== r) {
      const next = parent.get(cur)!
      parent.set(cur, r)
      cur = next
    }
    return r
  }
  const weighted = edges
    .filter((e) => e.u !== e.v)
    .map((e) => ({ e, w: e.weight ?? 1 }))
    .sort((a, b) => a.w - b.w)
  const chosen = new Set<string>()
  let total = 0
  for (const { e, w } of weighted) {
    const ru = find(e.u)
    const rv = find(e.v)
    if (ru !== rv) {
      parent.set(ru, rv)
      chosen.add(ekey(e.u, e.v))
      total += w
    }
  }
  const roots = new Set(nodes.map((n) => find(n.id)))
  const totalStr = Number.isInteger(total) ? String(total) : total.toFixed(2)
  return {
    summary:
      roots.size === 1
        ? `MST ${chosen.size} 边，总权值 ${totalStr}`
        : `最小生成森林 ${chosen.size} 边（${roots.size} 棵树），总权值 ${totalStr}`,
    highlightNodes: new Set(),
    highlightEdges: chosen,
    badges: new Map(),
    hull: null,
  }
}

/** 二染色：是二分图给左右组高亮，否则找奇环 */
export function computeBipartite(
  nodes: readonly GraphNodeView[],
  edges: readonly GraphEdgeView[],
): GraphAlgoResult {
  const adj = new Map<string, string[]>()
  for (const n of nodes) adj.set(n.id, [])
  for (const e of edges) {
    adj.get(e.u)?.push(e.v)
    if (e.u !== e.v) adj.get(e.v)?.push(e.u)
  }
  const color = new Map<string, 0 | 1>()
  let oddU: string | null = null
  let oddV: string | null = null
  for (const start of nodes) {
    if (color.has(start.id)) continue
    color.set(start.id, 0)
    const q = [start.id]
    while (q.length > 0 && oddU === null) {
      const u = q.shift()!
      for (const v of adj.get(u) ?? []) {
        if (!color.has(v)) {
          color.set(v, color.get(u) === 0 ? 1 : 0)
          q.push(v)
        } else if (color.get(v) === color.get(u)) {
          oddU = u
          oddV = v
          break
        }
      }
    }
    if (oddU !== null) break
  }
  if (oddU !== null) {
    return {
      summary: '不是二分图（存在奇环）',
      highlightNodes: new Set([oddU, oddV!]),
      highlightEdges: new Set([ekey(oddU, oddV!)]),
      badges: new Map(),
      hull: null,
    }
  }
  const badges = new Map<string, string>()
  for (const n of nodes) badges.set(n.id, color.get(n.id) === 0 ? 'L' : 'R')
  return {
    summary: '是二分图',
    highlightNodes: new Set(nodes.map((n) => n.id)),
    highlightEdges: new Set(),
    badges,
    hull: null,
  }
}

/** Dijkstra 最短路（无权 = 1；负权/不可达给 warning 式 summary） */
export function computeShortestPath(
  nodes: readonly GraphNodeView[],
  edges: readonly GraphEdgeView[],
  endpoints: readonly string[],
  directed = false,
): GraphAlgoResult {
  const [s, t] = endpoints
  if (!s || !t || !nodes.some((n) => n.id === s) || !nodes.some((n) => n.id === t)) {
    return warning('最短路需要起点和终点（idx 传 [起点, 终点]）')
  }
  const adj = new Map<string, Array<{ to: string; edge: GraphEdgeView }>>()
  for (const n of nodes) adj.set(n.id, [])
  for (const edge of edges) {
    if ((edge.weight ?? 1) < 0) return warning('Dijkstra 最短路不支持负权边')
    adj.get(edge.u)?.push({ to: edge.v, edge })
    if (!directed && edge.u !== edge.v) adj.get(edge.v)?.push({ to: edge.u, edge })
  }
  const dist = new Map<string, number>()
  const prev = new Map<string, { from: string; edge: GraphEdgeView }>()
  const visited = new Set<string>()
  dist.set(s, 0)
  while (true) {
    let u: string | null = null
    let du = Infinity
    for (const [id, d] of dist) {
      if (!visited.has(id) && d < du) {
        u = id
        du = d
      }
    }
    if (u === null) break
    visited.add(u)
    if (u === t) break
    for (const { to, edge } of adj.get(u) ?? []) {
      if (visited.has(to)) continue
      const nd = du + (edge.weight ?? 1)
      if (nd < (dist.get(to) ?? Infinity)) {
        dist.set(to, nd)
        prev.set(to, { from: u, edge })
      }
    }
  }
  if (!dist.has(t)) {
    return { summary: `${s} 到 ${t} 不可达`, highlightNodes: new Set([s, t]), highlightEdges: new Set(), badges: new Map(), hull: null }
  }
  const pathNodes = new Set<string>([t])
  const pathEdges = new Set<GraphEdgeView>()
  const highlightEdges = new Set<string>()
  let cur = t
  while (cur !== s) {
    const p = prev.get(cur)
    if (!p || pathNodes.has(p.from)) return warning('最短路前驱异常，无法还原路径')
    pathEdges.add(p.edge)
    highlightEdges.add(ekey(p.from, cur))
    pathNodes.add(p.from)
    cur = p.from
  }
  const badges = new Map<string, string>([
    [s, 'S'],
    [t, 'T'],
  ])
  return {
    summary: `${s}→${t} 最短路 ${dist.get(t)}，经过 ${pathEdges.size} 条边`,
    highlightNodes: pathNodes,
    highlightEdges,
    pathEdges,
    badges,
    hull: null,
  }
}

/** Andrew 单调链凸包（Cartesian y-up；画布 y-down 需先取负，同 graph-editor） */
export function computeConvexHull(nodes: readonly GraphNodeView[]): GraphAlgoResult {
  if (nodes.length < 3) {
    return {
      summary: `凸包需要至少 3 个点（当前 ${nodes.length} 点）`,
      highlightNodes: new Set(nodes.map((n) => n.id)),
      highlightEdges: new Set(),
      badges: new Map(),
      hull: nodes.map((n) => n.id),
    }
  }
  const pts = nodes.map((n) => ({ id: n.id, x: n.x, y: -n.y })).sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y))
  const cross = (o: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }): number =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)
  const lower: typeof pts = []
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) lower.pop()
    lower.push(p)
  }
  const upper: typeof pts = []
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i]!
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) upper.pop()
    upper.push(p)
  }
  lower.pop()
  upper.pop()
  const hull = lower.concat(upper)
  let perim = 0
  let area2 = 0
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]!
    const b = hull[(i + 1) % hull.length]!
    perim += Math.hypot(b.x - a.x, b.y - a.y)
    area2 += a.x * b.y - b.x * a.y
  }
  const area = Math.abs(area2) / 2
  const highlightEdges = new Set<string>()
  for (let i = 0; i < hull.length; i++) {
    highlightEdges.add(ekey(hull[i]!.id, hull[(i + 1) % hull.length]!.id))
  }
  return {
    summary: `凸包 ${hull.length} 顶点，周长 ${perim.toFixed(2)}，面积 ${area.toFixed(2)}`,
    highlightNodes: new Set(hull.map((p) => p.id)),
    highlightEdges,
    badges: new Map(),
    hull: hull.map((p) => p.id),
  }
}

/** 树性质：直径 + 重心（按边数计算直径） */
export function computeTreeProps(
  nodes: readonly GraphNodeView[],
  edges: readonly GraphEdgeView[],
): GraphAlgoResult {
  const n = nodes.length
  const invalid = () => warning('输入不是树：需要连通且无环的无向图')
  if (n === 0 || edges.length !== n - 1) return invalid()
  const adj = new Map<string, string[]>()
  for (const node of nodes) adj.set(node.id, [])
  for (const { u, v } of edges) {
    if (u === v || !adj.has(u) || !adj.has(v)) return invalid()
    adj.get(u)!.push(v)
    adj.get(v)!.push(u)
  }
  // 两次 BFS 求直径，保留访问顺序供重心计算复用。
  const bfsFar = (start: string) => {
    const dist = new Map<string, number>([[start, 0]])
    const prev = new Map<string, string>()
    const order = [start]
    let far = start
    for (const u of order) {
      for (const v of adj.get(u)!) {
        if (dist.has(v)) continue
        dist.set(v, dist.get(u)! + 1)
        prev.set(v, u)
        if (dist.get(v)! > dist.get(far)!) far = v
        order.push(v)
      }
    }
    return { id: far, dist: dist.get(far)!, prev, order }
  }
  const a = bfsFar(nodes[0]!.id)
  // 无向图有 n−1 条边且连通，才是树（也排除了重边和环）。
  if (a.order.length !== n) return invalid()
  const b = bfsFar(a.id)
  const pathNodes = new Set<string>([b.id])
  const pathEdges = new Set<string>()
  let cur = b.id
  while (cur !== a.id) {
    const p = b.prev.get(cur)
    if (p === undefined) break
    pathEdges.add(ekey(p, cur))
    pathNodes.add(p)
    cur = p
  }
  // 逆 BFS 顺序先处理子树，避免长链递归溢出。
  const size = new Map<string, number>()
  const centroid = new Set<string>()
  let best = Infinity
  for (const u of a.order.reverse()) {
    let s = 1
    let maxSub = 0
    for (const v of adj.get(u)!) {
      if (v === a.prev.get(u)) continue
      const sv = size.get(v)!
      s += sv
      maxSub = Math.max(maxSub, sv)
    }
    maxSub = Math.max(maxSub, n - s)
    size.set(u, s)
    if (maxSub < best) {
      best = maxSub
      centroid.clear()
      centroid.add(u)
    } else if (maxSub === best) {
      centroid.add(u)
    }
  }
  const badges = new Map<string, string>()
  for (const c of centroid) badges.set(c, 'C')
  badges.set(a.id, 'A')
  badges.set(b.id, 'B')
  return {
    summary: `直径 ${b.dist}（${a.id}↔${b.id}），重心 ${[...centroid].join('/')}`,
    highlightNodes: new Set([...pathNodes, ...centroid]),
    highlightEdges: pathEdges,
    badges,
    hull: null,
  }
}
