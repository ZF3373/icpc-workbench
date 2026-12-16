/**
 * 交互讲解画布：事件流 → 面板渲染态的折叠（fold）。
 *
 * 回放模型借鉴 algorithm-visualizer 的 frame：画布的全部历史是一条事件流，
 * 「第 N 步的画面」= fold(前 N 条事件)。上一步/下一步/自动播放都是改 N 重折叠，
 * 不存任何反向操作——指令幂等（同 id 后者覆盖前者），重放结果恒定。
 *
 * 纯函数、无 React 依赖，单测直接钉行为。
 */
import type {
  ArrayPanelState,
  CanvasEvent,
  GraphEdgeView,
  GraphNodeView,
  MatrixPanelState,
  PanelState,
  PtrEvent,
  TextPanelState,
} from './types'
import { PTR_COLOR_FALLBACK } from './types'
import { applyLayout, type LayoutEdge, type LayoutNode } from './graphLayout'
import { computeGraphAlgo, type GraphAlgoId, type GraphAlgoResult } from './graphAlgo'

/** 默认矩阵尺寸上限（防 AI 给出超大表拖垮渲染；超出的行/列截断） */
const MAX_MATRIX_ROWS = 12
const MAX_MATRIX_COLS = 12
/** 默认数组长度上限（同理截断） */
const MAX_ARRAY_LEN = 32

/** 折叠中的面板可变中间态（对外只暴露不可变的 PanelState） */
interface MutablePanels {
  order: string[]
  arrays: Map<string, ArrayPanelState>
  matrices: Map<string, MatrixPanelState>
  graphs: Map<string, MutableGraph>
  texts: Map<string, TextPanelState>
}

/** 图的折叠中间态：选中/高亮等标记挂在节点上 */
interface MutableGraph {
  id: string
  title?: string
  nodes: Map<string, GraphNodeView>
  edges: GraphEdgeView[]
  layout: 'force' | 'circle' | 'tree' | 'bipartite' | 'grid'
  directed: boolean
  root?: string
  note?: string
  /** 算法叠加（op act=algo 的最后一次结果） */
  algo?: GraphAlgoResult
}

function emptyPanels(): MutablePanels {
  return { order: [], arrays: new Map(), matrices: new Map(), graphs: new Map(), texts: new Map() }
}

/** 同 id 重建时保留面板顺序，并允许模型用新类型替换原来的面板。 */
function resetPanel(p: MutablePanels, id: string): void {
  if (!p.order.includes(id)) p.order.push(id)
  p.arrays.delete(id)
  p.matrices.delete(id)
  p.graphs.delete(id)
  p.texts.delete(id)
}

/** 取指针颜色：AI 给了合法色用之，否则按该面板已有指针数取回退色板 */
function ptrColor(ev: PtrEvent, existing: number): string {
  return ev.color ?? PTR_COLOR_FALLBACK[existing % PTR_COLOR_FALLBACK.length]!
}

type WithPtrs = { ptrs: Array<{ id: string; at: number; label: string; color: string }>; note?: string }

/** ptr / op.move 共用的指针维护：存在则更新位置，不存在则追加 */
function upsertPtr(target: WithPtrs, ev: PtrEvent, color?: string): void {
  const existing = target.ptrs.find((p) => p.id === ev.id)
  if (existing) {
    existing.at = ev.at
    existing.label = ev.label
    if (color) existing.color = color
  } else {
    target.ptrs.push({ id: ev.id, at: ev.at, label: ev.label, color: color ?? ptrColor(ev, target.ptrs.length) })
  }
}

/** op 目标下标归一：只保留面板范围内的非负整数（矩阵按线性下标） */
function cellIdxs(idxs: Array<number | string> | undefined, size: number): number[] {
  if (!idxs) return []
  const out: number[] = []
  for (const v of idxs) {
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < size) out.push(v)
  }
  return out
}

/** 对数组/矩阵共通的标记类动作（select/highlight/patch/clear/setValue/delete） */
function applyCellOp(
  target: ArrayPanelState | MatrixPanelState,
  ev: Extract<CanvasEvent, { t: 'op' }>,
): void {
  const size = target.kind === 'array' ? target.values.length : target.rows * target.cols
  const idxs = cellIdxs(ev.idx, size)
  switch (ev.act) {
    case 'select':
    case 'highlight':
    case 'patch': {
      const set = ev.act === 'select' ? target.selected : ev.act === 'highlight' ? target.highlighted : target.patched
      // 语义（对标 algorithm-visualizer）：patch 是排他标记（新的替换旧的），select/highlight 可并存
      if (ev.act === 'patch') set.clear()
      for (const i of idxs) set.add(i)
      break
    }
    case 'clear':
      for (const i of idxs) {
        target.selected.delete(i)
        target.highlighted.delete(i)
        target.patched.delete(i)
      }
      break
    case 'setValue': {
      for (const i of idxs) target.values[i] = ev.value ?? null
      break
    }
    case 'delete':
      for (const i of idxs) {
        target.values[i] = null
        target.selected.delete(i)
        target.highlighted.delete(i)
        target.patched.delete(i)
      }
      break
    default:
      break
  }
  if (ev.note !== undefined) target.note = ev.note
}

/** 图节点 op（idx 里是节点 id） */
function applyGraphOp(g: MutableGraph, ev: Extract<CanvasEvent, { t: 'op' }>): void {
  const ids = (ev.idx ?? []).filter((v): v is string => typeof v === 'string')
  switch (ev.act) {
    case 'select':
    case 'highlight':
    case 'patch': {
      const key = ev.act === 'select' ? 'selected' : ev.act === 'highlight' ? 'highlighted' : 'patched'
      if (ev.act === 'patch') for (const n of g.nodes.values()) n.patched = false
      for (const id of ids) {
        const n = g.nodes.get(id)
        if (n) n[key] = true
      }
      break
    }
    case 'clear':
      for (const id of ids) {
        const n = g.nodes.get(id)
        if (!n) continue
        n.selected = false
        n.highlighted = false
        n.patched = false
      }
      break
    case 'delete':
      for (const id of ids) g.nodes.delete(id)
      g.edges = g.edges.filter((e) => g.nodes.has(e.u) && g.nodes.has(e.v))
      break
    case 'setValue':
      // 图上的 setValue 作用于单节点标签
      if (ids.length === 1) {
        const n = g.nodes.get(ids[0]!)
        if (n && ev.value !== undefined && ev.value !== null) n.label = String(ev.value)
      }
      break
    case 'algo': {
      // 算法叠加：value = bridges|mst|bipartite|sp|hull|tree|clear
      // idx 传节点 id（最短路 [起点, 终点]）
      const algoName = typeof ev.value === 'string' ? ev.value : ''
      if (algoName === 'clear' || algoName === '') {
        g.algo = undefined
        break
      }
      const res = computeGraphAlgo(algoName as GraphAlgoId, [...g.nodes.values()], g.edges, {
        directed: g.directed,
        endpoints: ids,
      })
      if (res) g.algo = res
      break
    }
    default:
      break
  }
  if (ev.note !== undefined) g.note = ev.note
}

/**
 * 把事件流折叠到 `upto`（含）之前的全部事件，产出面板渲染态列表（按面板创建顺序）。
 *
 * @param events 全部事件（来自 extractCanvasBlocks 的顺序拼接）
 * @param upto   折叠到第几条事件（0 基，含）；越界自动收敛到 events.length - 1
 */
export function foldPanels(events: readonly CanvasEvent[], upto: number): PanelState[] {
  const p = emptyPanels()
  const last = Math.min(Math.max(upto, -1), events.length - 1)
  for (let i = 0; i <= last; i++) {
    const ev = events[i]
    if (!ev) continue
    switch (ev.t) {
      case 'array': {
        resetPanel(p, ev.id)
        const values = ev.values.slice(0, MAX_ARRAY_LEN)
        p.arrays.set(ev.id, {
          kind: 'array',
          id: ev.id,
          ...(ev.title ? { title: ev.title } : {}),
          values,
          selected: new Set(),
          highlighted: new Set(),
          patched: new Set(),
          ptrs: [],
        })
        break
      }
      case 'matrix': {
        const st = matrixState(ev)
        if (st) {
          resetPanel(p, ev.id)
          p.matrices.set(ev.id, st)
        }
        break
      }
      case 'graph': {
        const nodes = new Map<string, GraphNodeView>()
        for (const n of ev.nodes) {
          nodes.set(n.id, {
            id: n.id,
            label: n.label ?? n.id,
            ...(n.weight !== undefined ? { weight: n.weight } : {}),
            x: n.x ?? 0,
            y: n.y ?? 0,
            pinned: (n.fx !== undefined && n.fy !== undefined) || (n.x !== undefined && n.y !== undefined),
            selected: false,
            highlighted: false,
            patched: false,
          })
        }
        // 重边保留（multiIdx 标注并行曲线）；自环保留；同键无向重复边只留一条的
        // 旧语义只在「完全同 u,v,w」时去重（AI 重复发同一行）
        const edges: GraphEdgeView[] = []
        const pairCount = new Map<string, number>()
        for (const e of ev.edges) {
          const [u, v, w] = e
          if (!nodes.has(u) || !nodes.has(v)) continue
          const key = u < v ? `${u}\u0000${v}` : `${v}\u0000${u}`
          const idx = pairCount.get(key) ?? 0
          pairCount.set(key, idx + 1)
          edges.push({
            u,
            v,
            ...(w !== undefined ? { weight: w } : {}),
            traversed: false,
            multiIdx: idx,
            multiCount: 1,
          })
        }
        for (const e of edges) {
          const key = e.u < e.v ? `${e.u}\u0000${e.v}` : `${e.v}\u0000${e.u}`
          e.multiCount = pairCount.get(key) ?? 1
        }
        const g: MutableGraph = {
          id: ev.id,
          ...(ev.title ? { title: ev.title } : {}),
          nodes,
          edges,
          layout: ev.layout ?? 'force',
          directed: ev.directed === true,
          ...(ev.root ? { root: ev.root } : {}),
        }
        resetPanel(p, ev.id)
        p.graphs.set(ev.id, g)
        break
      }
      case 'text': {
        resetPanel(p, ev.id)
        p.texts.set(ev.id, { kind: 'text', id: ev.id, ...(ev.title ? { title: ev.title } : {}), body: ev.body })
        break
      }
      case 'ptr': {
        const arr = p.arrays.get(ev.panel)
        if (arr && ev.at < arr.values.length) {
          upsertPtr(arr, ev)
          break
        }
        const mat = p.matrices.get(ev.panel)
        if (mat && ev.at < mat.values.length) upsertPtr(mat, ev)
        break
      }
      case 'op': {
        const arr = p.arrays.get(ev.panel)
        if (arr) {
          if (ev.act === 'move' && ev.ptr) {
            const ptr = arr.ptrs.find((x) => x.id === ev.ptr)
            if (ptr && typeof ev.to === 'number' && ev.to >= 0 && ev.to < arr.values.length) {
              ptr.at = ev.to
              if (ev.note !== undefined) arr.note = ev.note
            }
            break
          }
          applyCellOp(arr, ev)
          break
        }
        const mat = p.matrices.get(ev.panel)
        if (mat) {
          if (ev.act === 'move' && ev.ptr) {
            const ptr = mat.ptrs.find((x) => x.id === ev.ptr)
            if (ptr && typeof ev.to === 'number' && ev.to >= 0 && ev.to < mat.rows * mat.cols) {
              ptr.at = ev.to
              if (ev.note !== undefined) mat.note = ev.note
            }
            break
          }
          applyCellOp(mat, ev)
          break
        }
        const g = p.graphs.get(ev.panel)
        if (g) {
          if (ev.act === 'move') break // 图没有指针语义（节点位置由布局器决定）
          applyGraphOp(g, ev)
          // traversed = 两端均已 patch（渲染层直接按节点状态推导，无需存边标记）
          for (const e of g.edges) {
            e.traversed = g.nodes.get(e.u)?.patched === true && g.nodes.get(e.v)?.patched === true
          }
        }
        break
      }
    }
  }
  return materialize(p)
}

/** 由创建事件构造矩阵渲染态（rows/cols 已由 parse 层推导为必填数字） */
function matrixState(ev: Extract<CanvasEvent, { t: 'matrix' }>): MatrixPanelState | null {
  const rows = ev.rows
  const cols = ev.cols
  if (rows > MAX_MATRIX_ROWS || cols > MAX_MATRIX_COLS) return null
  const values: Array<string | number | null> = new Array(rows * cols).fill(null)
  const rowLabels = (ev.rowLabels ?? []).slice(0, rows)
  const colLabels = (ev.colLabels ?? []).slice(0, cols)
  // parse 层已把二维形式铺平成行优先一维（超界部分由这里截断）
  const src = ev.values ?? []
  for (let i = 0; i < Math.min(values.length, src.length); i++) values[i] = src[i] ?? null
  return {
    kind: 'matrix',
    id: ev.id,
    ...(ev.title ? { title: ev.title } : {}),
    rows,
    cols,
    rowLabels: rowLabels.length === rows ? rowLabels : [],
    colLabels: colLabels.length === cols ? colLabels : [],
    values,
    selected: new Set(),
    highlighted: new Set(),
    patched: new Set(),
    ptrs: [],
  }
}

/** 可变中间态 → 不可变渲染态列表（按创建顺序；图在此布局坐标） */
function materialize(p: MutablePanels): PanelState[] {
  const out: PanelState[] = []
  for (const id of p.order) {
    const arr = p.arrays.get(id)
    if (arr) {
      out.push(arr)
      continue
    }
    const mat = p.matrices.get(id)
    if (mat) {
      out.push(mat)
      continue
    }
    const g = p.graphs.get(id)
    if (g) {
      layoutGraph(g)
      // 算法叠加标记写回节点/边（渲染层只读 PanelState）
      const algo = g.algo
      if (algo) {
        for (const n of g.nodes.values()) {
          if (algo.highlightNodes.has(n.id)) n.highlighted = true
          const badge = algo.badges.get(n.id)
          if (badge) n.badge = badge
        }
        for (const e of g.edges) {
          // 最短路按实际经过的边匹配，其他算法保留无向端点匹配语义。
          const hit = algo.pathEdges
            ? algo.pathEdges.has(e)
            : algo.highlightEdges.has(`${e.u}\u0000${e.v}`) || algo.highlightEdges.has(`${e.v}\u0000${e.u}`)
          if (hit) e.algoHit = true
        }
      }
      out.push({
        kind: 'graph',
        id: g.id,
        ...(g.title ? { title: g.title } : {}),
        nodes: [...g.nodes.values()],
        edges: g.edges,
        ...(g.note !== undefined ? { note: g.note } : {}),
        ...(g.directed ? { directed: true } : {}),
        ...(algo?.summary ? { algoSummary: algo.summary } : {}),
        ...(algo?.hull ? { hull: algo.hull } : {}),
      })
      continue
    }
    const txt = p.texts.get(id)
    if (txt) out.push(txt)
  }
  return out
}

/** 图布局：委托 graphLayout.applyLayout（force/circle/tree/bipartite/grid），
 *  坐标系平移到 viewBox 中心 (180,170) 并按包围盒缩放进可视区。确定性。 */
export function layoutGraph(g: MutableGraph): void {
  const nodes = [...g.nodes.values()]
  const n = nodes.length
  if (n === 0) return
  const layoutNodes: LayoutNode[] = nodes.map((nd) => ({ id: nd.id, x: nd.x, y: nd.y, pinned: nd.pinned }))
  const layoutEdges: LayoutEdge[] = g.edges.map((e) => ({ u: e.u, v: e.v }))
  applyLayout(layoutNodes, layoutEdges, g.layout, { directed: g.directed, root: g.root })
  // 包围盒 → 居中 + 缩放进 360×340 视区（留 40px 边距；单点放中间）
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const nd of layoutNodes) {
    minX = Math.min(minX, nd.x)
    maxX = Math.max(maxX, nd.x)
    minY = Math.min(minY, nd.y)
    maxY = Math.max(maxY, nd.y)
  }
  const cx = (minX + maxX) / 2
  const cy = (minY + maxY) / 2
  const spanX = maxX - minX
  const spanY = maxY - minY
  const fit = Math.min(1, 280 / Math.max(spanX, 1), 260 / Math.max(spanY, 1))
  for (let i = 0; i < n; i++) {
    const nd = nodes[i]!
    const ln = layoutNodes[i]!
    nd.x = 180 + (ln.x - cx) * fit
    nd.y = 170 + (ln.y - cy) * fit
  }
}

/** 总步数（交互条「N / M」的分母）：事件条数即步数 */
export function totalSteps(events: readonly CanvasEvent[]): number {
  return events.length
}
