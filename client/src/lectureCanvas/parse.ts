/**
 * 交互讲解画布：```canvas 围栏块扫描 + JSONL 事件解析。
 *
 * 与 aiBlocks.ts 的五类结构化块（流结束后出按钮）不同，canvas 块要在**流式期间
 * 实时渲染**——因此解析必须容忍「块还没写完」：`findFenceBlocks` 的 `closed=false`
 * 块照常返回，块内已完成的行逐行解析，半截 JSON 静默跳过（下一帧会重新解析全文，
 * 解析是无状态的纯函数，不是增量消费，所以不需要缓冲拼接）。
 *
 * 坏行策略：单行 JSON 不合法 / t 未知 / 必填字段缺失 → 跳过该行并计数，
 * 绝不炸整块——AI 写错一条指令只损失那一步演示，讲解继续。
 */
import { findFenceBlocks, type FenceBlock } from '../aiBlocks'
import type {
  ArrayEvent,
  CanvasEvent,
  GraphEvent,
  MatrixEvent,
  OpAction,
  OpEvent,
  PtrEvent,
  TextEvent,
} from './types'

/** canvas 围栏块的 info string 名（大小写不敏感由 findFenceBlocks 处理） */
export const CANVAS_BLOCK_NAME = 'canvas'

/** 一个解析成功的 canvas 块：事件列表 + 位置信息（剥正文用） */
export interface CanvasBlock {
  /** 解析成功的事件（按出现顺序）；坏行不在此列 */
  events: CanvasEvent[]
  /** 坏行条数（UI 可据此提示「某步未能渲染」，通常静默） */
  badLines: number
  /** 是否真正闭合（流式期间最后一块恒为 false，照常渲染已完成部分） */
  closed: boolean
  start: number
  end: number
}

/** 单行 JSON → 事件；返回 null 表示该行不可用（注释/空行/半截/校验失败） */
function parseLine(line: string): CanvasEvent | null {
  const trimmed = line.trim()
  if (trimmed === '' || trimmed.startsWith('//')) return null
  let obj: unknown
  try {
    obj = JSON.parse(trimmed)
  } catch {
    return null // 半截 JSON（流式未写完）或非法 JSON：跳过
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return null
  const rec = obj as Record<string, unknown>
  if (typeof rec.t !== 'string' || typeof rec.id !== 'string' || rec.id === '') return null
  switch (rec.t) {
    case 'array':
      return parseArrayEvent(rec)
    case 'matrix':
      return parseMatrixEvent(rec)
    case 'graph':
      return parseGraphEvent(rec)
    case 'text':
      return parseTextEvent(rec)
    case 'ptr':
      return parsePtrEvent(rec)
    case 'op':
      return parseOpEvent(rec)
    default:
      return null // 未知类型：向前兼容——旧前端跳过新指令而不炸
  }
}

const isStr = (v: unknown): v is string => typeof v === 'string'
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isCell = (v: unknown): v is string | number | null =>
  v === null || isStr(v) || isNum(v)

function optTitle(rec: Record<string, unknown>): string | undefined {
  return isStr(rec.title) && rec.title.trim() !== '' ? rec.title : undefined
}

function parseArrayEvent(rec: Record<string, unknown>): ArrayEvent | null {
  if (!Array.isArray(rec.values) || rec.values.length === 0 || !rec.values.every(isCell)) return null
  const title = optTitle(rec)
  return { t: 'array', id: rec.id as string, ...(title ? { title } : {}), values: rec.values as ArrayEvent['values'] }
}

function parseMatrixEvent(rec: Record<string, unknown>): MatrixEvent | null {
  const rows = isNum(rec.rows) ? Math.floor(rec.rows) : undefined
  const cols = isNum(rec.cols) ? Math.floor(rec.cols) : undefined
  const rowLabels = labelsOf(rec.rowLabels)
  const colLabels = labelsOf(rec.colLabels)
  const values = valuesOf(rec.values)
  // 尺寸必须可推导：rows/cols 显式给出，或由行列名 / values 的形状推出
  const rowLabelN = rowLabels?.length ?? 0
  const colLabelN = colLabels?.length ?? 0
  const rawValues: unknown[] = Array.isArray(rec.values) ? rec.values : []
  const valuesIsGrid = rawValues.length > 0 && Array.isArray(rawValues[0])
  const derivedRows = rows ?? (rowLabelN > 0 ? rowLabelN : valuesIsGrid ? rawValues.length : 1)
  const derivedCols = cols ?? (colLabelN > 0 ? colLabelN : rowLabelN > 0 ? Math.max(1, Math.floor((values?.length ?? 0) / rowLabelN)) : valuesIsGrid ? Math.max(1, Math.floor((values?.length ?? 0) / Math.max(1, rawValues.length))) : (values?.length ?? 0))
  if (!Number.isInteger(derivedRows) || !Number.isInteger(derivedCols) || derivedRows <= 0 || derivedCols <= 0) return null
  const title = optTitle(rec)
  return {
    t: 'matrix',
    id: rec.id as string,
    ...(title ? { title } : {}),
    rows: derivedRows,
    cols: derivedCols,
    ...(rowLabels && rowLabels.length === derivedRows ? { rowLabels } : {}),
    ...(colLabels && colLabels.length === derivedCols ? { colLabels } : {}),
    ...(values ? { values } : {}),
  }
}

/** 行/列名（全字符串数组才有效） */
function labelsOf(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.length > 0 && v.every(isStr) ? (v as string[]) : undefined
}

/** 铺值数组（一维）或二维行数组（AI 常见写法，fold 层识别首元素是否数组） */
function valuesOf(v: unknown): Array<string | number | null> | undefined {
  if (!Array.isArray(v) || v.length === 0) return undefined
  if (Array.isArray(v[0])) {
    // 二维形式 → 行优先铺平；格子逐个校验
    const flat: Array<string | number | null> = []
    for (const row of v as unknown[]) {
      if (!Array.isArray(row)) return undefined
      for (const cell of row) {
        if (!isCell(cell)) return undefined
        flat.push(cell)
      }
    }
    return flat
  }
  return v.every(isCell) ? (v as Array<string | number | null>) : undefined
}

function parseGraphEvent(rec: Record<string, unknown>): GraphEvent | null {
  if (!Array.isArray(rec.nodes)) return null
  const nodes: GraphEvent['nodes'] = []
  const seen = new Set<string>()
  for (const n of rec.nodes) {
    if (n === null || typeof n !== 'object' || Array.isArray(n)) continue
    const nr = n as Record<string, unknown>
    if (!isStr(nr.id) || nr.id === '' || seen.has(nr.id)) continue
    seen.add(nr.id)
    nodes.push({
      id: nr.id,
      ...(isStr(nr.label) && nr.label !== '' ? { label: nr.label } : {}),
      ...(isNum(nr.weight) ? { weight: nr.weight } : {}),
      ...(isNum(nr.x) ? { x: nr.x } : {}),
      ...(isNum(nr.y) ? { y: nr.y } : {}),
      ...(isNum(nr.fx) ? { fx: nr.fx } : {}),
      ...(isNum(nr.fy) ? { fy: nr.fy } : {}),
    })
  }
  if (nodes.length === 0) return null
  const edges: GraphEvent['edges'] = []
  if (Array.isArray(rec.edges)) {
    for (const e of rec.edges) {
      if (!Array.isArray(e) || e.length < 2) continue
      const [u, v, w] = e as unknown[]
      if (!isStr(u) || !isStr(v) || !seen.has(u) || !seen.has(v)) continue
      edges.push(isNum(w) ? [u, v, w] : [u, v])
    }
  }
  const LAYOUTS: readonly GraphEvent['layout'][] = ['force', 'circle', 'tree', 'bipartite', 'grid']
  const rawLayout = isStr(rec.layout) ? rec.layout : ''
  // 缺省布局：force（坐标节点 pinned，只排未钉住的）；旧 'grid' 仍接受
  const layout: GraphEvent['layout'] = LAYOUTS.includes(rawLayout as GraphEvent['layout'])
    ? (rawLayout as GraphEvent['layout'])
    : 'force'
  const directed = rec.directed === true
  const root = isStr(rec.root) && seen.has(rec.root) ? rec.root : undefined
  const title = optTitle(rec)
  return {
    t: 'graph',
    id: rec.id as string,
    ...(title ? { title } : {}),
    nodes,
    edges,
    layout,
    ...(directed ? { directed } : {}),
    ...(root ? { root } : {}),
  }
}

function parseTextEvent(rec: Record<string, unknown>): TextEvent | null {
  if (!isStr(rec.body) || rec.body.trim() === '') return null
  const title = optTitle(rec)
  return { t: 'text', id: rec.id as string, ...(title ? { title } : {}), body: rec.body }
}

function parsePtrEvent(rec: Record<string, unknown>): PtrEvent | null {
  if (!isStr(rec.panel) || rec.panel === '') return null
  if (!isNum(rec.at) || rec.at < 0 || !Number.isInteger(rec.at)) return null
  if (!isStr(rec.label) || rec.label.trim() === '' || rec.label.length > 4) return null
  const color = isStr(rec.color) && /^#[0-9a-fA-F]{3,8}$/.test(rec.color) ? rec.color : undefined
  return {
    t: 'ptr',
    id: rec.id as string,
    panel: rec.panel,
    at: rec.at,
    label: rec.label.trim(),
    ...(color ? { color } : {}),
  }
}

const OP_ACTIONS: readonly OpAction[] = [
  'select',
  'highlight',
  'patch',
  'clear',
  'setValue',
  'delete',
  'move',
  'algo',
]

function parseOpEvent(rec: Record<string, unknown>): OpEvent | null {
  if (!isStr(rec.panel) || rec.panel === '') return null
  if (!isStr(rec.act) || !OP_ACTIONS.includes(rec.act as OpAction)) return null
  const act = rec.act as OpAction
  const idx = Array.isArray(rec.idx) ? rec.idx.filter((v): v is number | string => isNum(v) || isStr(v)) : undefined
  const value = isCell(rec.value) ? rec.value : undefined
  const note = isStr(rec.note) && rec.note.trim() !== '' ? rec.note : undefined
  // move 必须指明指针与新位置；setValue 必须带 value；algo 必须带 value；
  // 其余动作至少要有 idx 之一
  if (act === 'move' && (!isStr(rec.ptr) || !rec.ptr || !isNum(rec.to) || !Number.isInteger(rec.to) || rec.to < 0)) return null
  if (act === 'setValue' && value === undefined) return null
  if (act === 'algo' && !isStr(rec.value)) return null
  if (act !== 'move' && act !== 'algo' && !idx?.length) return null
  const ptr = isStr(rec.ptr) ? rec.ptr : undefined
  const to = isNum(rec.to) ? rec.to : undefined
  return {
    t: 'op',
    id: rec.id as string,
    panel: rec.panel,
    act,
    ...(idx && idx.length > 0 ? { idx } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(ptr !== undefined ? { ptr } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(note ? { note } : {}),
  }
}

/**
 * 扫出回复中全部 canvas 块（按出现顺序）。
 * 复用 aiBlocks 的 CommonMark 围栏扫描（容忍 ```json canvas / 4 反引号 / 未闭合）。
 */
export function extractCanvasBlocks(reply: string): CanvasBlock[] {
  const fences: FenceBlock[] = findFenceBlocks(reply, CANVAS_BLOCK_NAME)
  return fences.map((f) => {
    const events: CanvasEvent[] = []
    let badLines = 0
    for (const line of f.body.split('\n')) {
      const ev = parseLine(line)
      if (ev) events.push(ev)
      else if (line.trim() !== '' && !line.trim().startsWith('//')) badLines++
    }
    return { events, badLines, closed: f.closed, start: f.start, end: f.end }
  })
}

/**
 * 剥掉全部 canvas 块后的正文（消息气泡里渲染 Markdown 用）。
 * 与 aiBlocks.stripFenceSpans 同款偏移剥离；空位不补占位（组件会按需放芯片）。
 */
export function stripCanvasBlocks(reply: string, blocks: readonly CanvasBlock[]): string {
  let out = reply
  for (const b of [...blocks].sort((x, y) => y.start - x.start)) {
    out = out.slice(0, b.start) + out.slice(b.end)
  }
  return out.trim()
}
