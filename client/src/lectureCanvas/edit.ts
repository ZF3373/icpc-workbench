/**
 * 画板「编辑并询问」的纯函数：用户改动叠加在折叠态上（不污染回放事件流），
 * 询问时把改动面板序列化进引用快照，AI 按用户改后的值继续讲/继续画。
 *
 * 覆盖层按面板 id 索引：数组/矩阵存线性下标→新值，图存节点 id→新权重，
 * 文字面板存整段 body。回放步进不丢改动（用户假设一直挂着），显式「还原」才清。
 */
import type { PanelState } from './types'

/** 单面板的用户覆盖层 */
export type PanelOverride =
  | { kind: 'array' | 'matrix'; values: Record<number, string | number | null> }
  | { kind: 'graph'; weights: Record<string, number | undefined> }
  | { kind: 'text'; body: string }

export type EditOverrides = Readonly<Record<string, PanelOverride>>

/** 编辑输入解析：空串=空格子(null)；纯数字=数值；其余按字符串（与画板值类型一致） */
export function parseEditValue(raw: string): string | number | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed)
  return trimmed
}

/** 把用户覆盖层叠到折叠态上（返回新对象，未改动的面板保持原引用利于 memo） */
export function applyOverrides(panels: readonly PanelState[], overrides: EditOverrides): PanelState[] {
  return panels.map((panel) => {
    const ov = overrides[panel.id]
    if (!ov) return panel
    if (ov.kind === 'text' && panel.kind === 'text') {
      return ov.body === panel.body ? panel : { ...panel, body: ov.body }
    }
    if ((ov.kind === 'array' || ov.kind === 'matrix') && (panel.kind === 'array' || panel.kind === 'matrix')) {
      const entries = Object.entries(ov.values)
      if (entries.length === 0) return panel
      const values = panel.values.slice()
      let changed = false
      for (const [key, value] of entries) {
        const idx = Number(key)
        if (!Number.isInteger(idx) || idx < 0 || idx >= values.length) continue
        if (values[idx] !== value) {
          values[idx] = value
          changed = true
        }
      }
      return changed ? { ...panel, values } : panel
    }
    if (ov.kind === 'graph' && panel.kind === 'graph') {
      const entries = Object.entries(ov.weights)
      if (entries.length === 0) return panel
      let changed = false
      const nodes = panel.nodes.map((node) => {
        if (!(node.id in ov.weights)) return node
        const weight = ov.weights[node.id]
        if (node.weight === weight) return node
        changed = true
        return { ...node, weight }
      })
      return changed ? { ...panel, nodes } : panel
    }
    return panel
  })
}

/** 是否存在任何用户改动（决定「还原」按钮与引用里的改動说明） */
export function hasOverrides(overrides: EditOverrides): boolean {
  return Object.values(overrides).some((ov) =>
    ov.kind === 'text' ? true : ov.kind === 'graph' ? Object.keys(ov.weights).length > 0 : Object.keys(ov.values).length > 0,
  )
}

/** 改动摘要（人话，进引用 label）：如「a[2]=9；(1,2)=4；节点 C 权重=7；标注已改」 */
export function describeOverrides(panels: readonly PanelState[], overrides: EditOverrides): string {
  const bits: string[] = []
  for (const panel of panels) {
    const ov = overrides[panel.id]
    if (!ov) continue
    const name = panel.title ? `「${panel.title}」` : panel.id
    if (ov.kind === 'text' && panel.kind === 'text') {
      bits.push(`${name} 标注改为「${ov.body.slice(0, 40)}${ov.body.length > 40 ? '…' : ''}」`)
    } else if (ov.kind === 'graph' && panel.kind === 'graph') {
      for (const [id, weight] of Object.entries(ov.weights)) {
        const label = panel.nodes.find((n) => n.id === id)?.label ?? id
        bits.push(`${name} 节点 ${label} 权重=${weight ?? '无'}`)
      }
    } else if ((ov.kind === 'array' || ov.kind === 'matrix') && (panel.kind === 'array' || panel.kind === 'matrix')) {
      for (const [key, value] of Object.entries(ov.values)) {
        const idx = Number(key)
        const where = panel.kind === 'array'
          ? `a[${idx}]`
          : `(${panel.rowLabels[Math.floor(idx / panel.cols)] ?? Math.floor(idx / panel.cols)},${panel.colLabels[idx % panel.cols] ?? idx % panel.cols})`
        bits.push(`${name} ${where}=${value === null ? '空' : String(value)}`)
      }
    }
  }
  return bits.join('；')
}
