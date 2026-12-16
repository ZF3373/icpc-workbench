/**
 * 画板状态 → 文本快照：把折叠后的面板渲染态序列化成 AI 读得懂的一段话，
 * 随本轮问题发送（canvasContext / canvasReference）。
 *
 * 这是「交互讲解」真正的闭环所在：AI 必须知道画板上已经有什么（哪些面板、id、
 * 当前值、指针位置、标记状态），才能在后续轮次**沿用旧面板增量作画**而不是每轮
 * 重画一遍；用户选中格子提问时，选中位置也走同一份序列化口径进入提问文本。
 *
 * 纯函数；输入是 foldPanels 的产物，无 React / DOM 依赖。
 */
import type { PanelState } from './types'

/** 单面板快照上限：值截到 16 个、行列截到 8×8，防超大表把 prompt 撑爆 */
const MAX_SNAPSHOT_VALUES = 16
const MAX_SNAPSHOT_DIM = 8

/** 状态标记的紧凑记号：`!` 选中 / `*` 高亮 / `+` 已完成（patch） */
function marks(selected: boolean, highlighted: boolean, patched: boolean): string {
  let out = ''
  if (selected) out += '!'
  if (highlighted) out += '*'
  if (patched) out += '+'
  return out === '' ? '' : `(${out})`
}

/** 值显示：null → `·`（空格子），其余原样 */
function show(v: string | number | null): string {
  return v === null ? '·' : String(v)
}

/**
 * 序列化一份面板渲染态为若干行文本（不带面板间空行）。
 * 形如：
 *   [数组 a1]「样例」: 3 1 4 1 5
 *   [数组 a1]「样例」: 3(+) 1(*) … ；指针 L@0 R@4；当前备注: a[0]==a[4] ✓
 *   [矩阵 dp] 3行×4列 行[0,1,2] 列[0,1,2,3]: 1 2 …（第1行起超出略） ；指针 i@6
 *   [图 g]「最短路」节点 A B C D; 边 A-B(5) B-C(2); 已标记+(*)见节点后缀; 布局=环形
 */
export function serializePanel(p: PanelState): string[] {
  switch (p.kind) {
    case 'array': {
      const vals = p.values
        .slice(0, MAX_SNAPSHOT_VALUES)
        .map((v, i) => show(v) + marks(p.selected.has(i), p.highlighted.has(i), p.patched.has(i)))
      const trunc = p.values.length > MAX_SNAPSHOT_VALUES ? ` …共${p.values.length}个` : ''
      const ptrs = p.ptrs.map((t) => `${t.label}@${t.at}`).join(' ')
      const bits = [`[数组 ${p.id}]${p.title ? `「${p.title}」` : ''}: ${vals.join(' ')}${trunc}`]
      if (ptrs) bits.push(`指针 ${ptrs}`)
      if (p.note) bits.push(`备注: ${p.note}`)
      return bits
    }
    case 'matrix': {
      const maxShow = MAX_SNAPSHOT_DIM * MAX_SNAPSHOT_DIM
      const cells: string[] = []
      const total = p.rows * p.cols
      for (let i = 0; i < Math.min(total, maxShow); i++) {
        const r = Math.floor(i / p.cols)
        const c = i % p.cols
        const label =
          p.rowLabels[r] !== undefined && p.colLabels[c] !== undefined
            ? `${p.rowLabels[r]},${p.colLabels[c]}=`
            : `${i}=`
        cells.push(
          `${label}${show(p.values[i])}${marks(p.selected.has(i), p.highlighted.has(i), p.patched.has(i))}`,
        )
      }
      const head = `[矩阵 ${p.id}]${p.title ? `「${p.title}」` : ''} ${p.rows}行×${p.cols}列`
      const labels =
        p.rowLabels.length > 0 || p.colLabels.length > 0
          ? ` 行[${p.rowLabels.join(',')}] 列[${p.colLabels.join(',')}]`
          : ''
      const bits = [`${head}${labels}:`, cells.join(' ') + (total > maxShow ? ` …（共${total}格）` : '')]
      const ptrs = p.ptrs.map((t) => `${t.label}@${t.at}`).join(' ')
      if (ptrs) bits.push(`指针 ${ptrs}`)
      if (p.note) bits.push(`备注: ${p.note}`)
      return bits
    }
    case 'graph': {
      const tag = (id: string): string => {
        const n = p.nodes.find((x) => x.id === id)
        if (!n) return id
        const badge = n.badge ? `«${n.badge}»` : ''
        return id + badge + marks(n.selected, n.highlighted, n.patched)
      }
      const bits = [
        `[图 ${p.id}]${p.title ? `「${p.title}」` : ''}${p.directed ? '（有向）' : ''} 节点: ${p.nodes.map((n) => tag(n.id)).join(' ')}`,
        `边: ${p.edges.map((e) => `${e.u}-${e.v}${e.weight !== undefined ? `(${e.weight})` : ''}${e.traversed ? '(✓)' : ''}${e.algoHit ? '(⟡)' : ''}`).join(' ') || '（无边）'}`,
      ]
      if (p.algoSummary) bits.push(`算法: ${p.algoSummary}`)
      if (p.note) bits.push(`备注: ${p.note}`)
      return bits
    }
    case 'text':
      return [`[文字 ${p.id}]${p.title ? `「${p.title}」` : ''}: ${p.body}`]
  }
}

/**
 * 序列化整个画板（按创建顺序）。空画板返回空串。
 */
export function serializeCanvas(panels: readonly PanelState[]): string {
  if (panels.length === 0) return ''
  return panels.map((p) => serializePanel(p).join('；')).join('\n')
}
