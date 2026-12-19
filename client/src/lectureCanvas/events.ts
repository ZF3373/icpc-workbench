import { extractCanvasBlocks, type CanvasBlock } from './parse'
import type { CanvasEvent, PanelState } from './types'

/** 会话时间轴、正文入口、画板与引用统一使用 0 基闭区间。 */
export interface StepRange {
  start: number
  end: number
}

/** 旧会话没有 canvasId 的历史消息都属于默认画板。 */
export const DEFAULT_CANVAS_ID = 'canvas-default'

type Turn = { id: string; role: string; content: string; canvasId?: string }
// 流式更新只替换末条消息对象；历史消息离开会话后不再持有其解析结果。
const parsed = new WeakMap<Turn, CanvasBlock[]>()

export function lectureTimeline(
  messages: readonly Turn[],
  canvasId: string = DEFAULT_CANVAS_ID,
) {
  const events: CanvasEvent[] = []
  const bases = new Map<string, number>()
  const origins: { messageId: string; start: number }[] = []
  for (const m of messages) {
    if (m.role !== 'assistant') continue
    if ((m.canvasId ?? DEFAULT_CANVAS_ID) !== canvasId) continue
    let blocks = parsed.get(m)
    if (!blocks) {
      blocks = extractCanvasBlocks(m.content)
      parsed.set(m, blocks)
    }
    if (blocks.length) bases.set(m.id, events.length)
    for (const block of blocks) {
      const origin = { messageId: m.id, start: events.length }
      for (const event of block.events) {
        events.push(event)
        origins.push(origin)
      }
    }
  }
  return { events, bases, origins }
}

export function lectureSegments(text: string, blocks: readonly CanvasBlock[], base: number) {
  let offset = 0
  let start = base
  const segments = blocks.map((block) => {
    const before = text.slice(offset, block.start)
    offset = block.end
    const end = start + block.events.length - 1
    const range = end >= start ? { start, end } : null
    start = end + 1
    const first = block.events[0]
    const explanation = block.events.find((e) => e.t === 'op' && e.note)
    const title = explanation?.t === 'op' ? explanation.note : first && 'title' in first ? first.title : undefined
    return { before, range, title, block }
  })
  return { segments, after: text.slice(offset) }
}

export type Playback =
  | { mode: 'following' }
  | { mode: 'paused'; step: number; end?: number }
  | { mode: 'playing'; step: number; end: number }

export function playRange({ start, end }: StepRange): Playback {
  return start < end ? { mode: 'playing', step: start, end } : { mode: 'paused', step: start }
}

export function advance(playback: Playback): Playback {
  if (playback.mode !== 'playing') return playback
  return playRange({ start: playback.step + 1, end: playback.end })
}

/** 暂停保留片段终点，拖动进度条或手动跳步则重新选择播放范围。 */
export function pausePlayback(playback: Playback, step: number): Playback {
  if (playback.mode === 'playing') return { ...playback, mode: 'paused' }
  return playback.mode === 'following' ? { mode: 'paused', step } : playback
}

export function resumePlayback(playback: Playback, total: number): Playback {
  if (playback.mode === 'paused' && playback.step < total - 1) {
    return playRange({ start: playback.step, end: playback.end ?? total - 1 })
  }
  return playRange({ start: 0, end: total - 1 })
}

export function stepNote(events: readonly CanvasEvent[], step: number) {
  const event = events[step]
  return event?.t === 'op' ? event.note : undefined
}

/** 说明只取当前操作与当时可见的面板，避免把其他步骤的判断当成本步原因。 */
export function stepAction(event: CanvasEvent, panel: PanelState): string {
  const position = (idx: number | string) => {
    if (panel.kind === 'matrix' && typeof idx === 'number') {
      const row = Math.floor(idx / panel.cols)
      const col = idx % panel.cols
      return `(${panel.rowLabels[row] ?? row}, ${panel.colLabels[col] ?? col})`
    }
    return panel.kind === 'graph' ? String(idx) : `[${idx}]`
  }
  switch (event.t) {
    case 'array': return '初始化数组'
    case 'matrix': return '初始化表格'
    case 'graph': return event.directed ? '构建有向图' : '构建无向图'
    case 'text': return event.title || '查看标注'
    case 'ptr': return `指针 ${event.label} 指向 ${position(event.at)}`
  }
  const targets = (event.idx ?? []).map(position).join('、')
  switch (event.act) {
    case 'move': return `指针 ${event.ptr} 移至 ${position(event.to!)}`
    case 'setValue': return `将 ${targets} 设为 ${event.value ?? '空'}`
    case 'highlight': return '高亮 ' + targets
    case 'select': return '选中 ' + targets
    case 'patch': return '标记完成 ' + targets
    case 'clear': return '清除标记 ' + targets
    case 'delete': return (panel.kind === 'graph' ? '删除节点 ' : '清空 ') + targets
    case 'algo': return panel.kind === 'graph' && panel.algoSummary ? panel.algoSummary : '更新图算法标记'
  }
}
