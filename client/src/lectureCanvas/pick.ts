/**
 * 面板点选交互的共享逻辑（Array/Matrix/Graph 三面板与 LectureCanvas 复用）。
 * 独立成文件：LectureCanvas.tsx 只导出组件（fast-refresh 约束），纯函数放这里。
 */
import { serializeCanvas } from './serialize'
import { stepAction } from './events'
import type { CanvasEvent, PanelState } from './types'

/** 点选状态（跨面板共享一份：同一时刻只有一组选中） */
export interface PanelSelection {
  /** 面板 id */
  panelId: string
  /** 数组/矩阵的线性下标；图用节点 id */
  idxs: Array<number | string>
}

export interface PanelPickProps {
  /** 用户点选状态（只传属于本面板的选中；null = 无） */
  sel?: PanelSelection | null
  /** 点击某个格子/节点（panelId 由面板自带，回调只需 idx；图传节点 id 字符串） */
  onPick?: (idx: number | string) => void
}

/** 一次点击：普通点击 = 选中该格（多选累加），再次点击已选格 = 取消 */
export function toggleSel(
  sel: PanelSelection | null,
  panelId: string,
  idx: number | string,
): PanelSelection {
  if (sel === null || sel.panelId !== panelId) return { panelId, idxs: [idx] }
  const has = sel.idxs.some((x) => x === idx)
  const idxs = has ? sel.idxs.filter((x) => x !== idx) : [...sel.idxs, idx]
  return { panelId, idxs }
}

/**
 * 选中位置 → 人话引用（与 serialize.ts 同口径：数组用下标，矩阵给 (行,列)，
 * 图给节点 label）。问题文本里带上「第 N 步」与面板 id，让 AI 能定位事件流位置。
 */
export function describeSelection(
  sel: PanelSelection,
  panels: readonly PanelState[],
  step: number,
): string | null {
  const st = panels.find((p) => p.id === sel.panelId)
  if (!st || sel.idxs.length === 0) return null
  let where = ''
  if (st.kind === 'array') {
    where = sel.idxs
      .filter((x): x is number => typeof x === 'number')
      .map((i) => `a[${i}]=${st.values[i] === null ? '空' : String(st.values[i])}`)
      .join('、')
  } else if (st.kind === 'matrix') {
    where = sel.idxs
      .filter((x): x is number => typeof x === 'number')
      .map((i) => {
        const r = Math.floor(i / st.cols)
        const c = i % st.cols
        const rl = st.rowLabels[r] ?? String(r)
        const cl = st.colLabels[c] ?? String(c)
        return `(${rl},${cl})=${st.values[i] === null ? '空' : String(st.values[i])}`
      })
      .join('、')
  } else if (st.kind === 'graph') {
    where = sel.idxs
      .filter((x): x is string => typeof x === 'string')
      .map((id) => {
        const label = st.nodes.find((x) => x.id === id)?.label
        return label && label !== id ? `${label}（${id}）` : id
      })
      .join('、')
  } else {
    return null
  }
  return `${referenceLabel(st, step)}选中 ${where}`
}

function referenceLabel(panel: PanelState, step: number) {
  const title = panel.title ? `「${panel.title}」` : ''
  return `（画板引用 · 第 ${step + 1} 步 · 面板 ${title}${panel.id}）`
}

export interface CanvasReference {
  label: string
  snapshot: string
}

/** 可引用整步（含公式），也可聚焦当时点选的格子。快照固定在引用时刻。 */
export function makeReference(
  sel: PanelSelection | null,
  panels: readonly PanelState[],
  step: number,
  event?: CanvasEvent,
): CanvasReference | null {
  const activeId = event && ('panel' in event ? event.panel : event.id)
  const focused = panels.find((p) => p.id === (sel?.panelId ?? activeId))
  if (!focused) return null
  const action = event && focused.id === activeId ? stepAction(event, focused) : ''
  const label = sel ? describeSelection(sel, panels, step) : referenceLabel(focused, step) + action
  if (!label) return null
  const snapshot = serializeCanvas([focused, ...panels.filter((p) => p !== focused)])
  const detail = sel && action ? `本步操作：${action}\n` : ''
  return { label, snapshot: `${label}\n${detail}${snapshot}` }
}
