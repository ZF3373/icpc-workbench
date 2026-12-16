import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { foldPanels } from '../src/lectureCanvas/fold'
import { computeTreeProps } from '../src/lectureCanvas/graphAlgo'
import type { GraphEvent, GraphPanelState, OpEvent } from '../src/lectureCanvas/types'

function graph(ids: string[], edges: GraphEvent['edges'], directed = false): GraphEvent {
  return { t: 'graph', id: 'g', layout: 'circle', nodes: ids.map((id) => ({ id })), edges, directed }
}

function algo(value: string, idx: string[] = []): OpEvent {
  return { t: 'op', id: value, panel: 'g', act: 'algo', value, idx }
}

function run(input: GraphEvent, ...ops: OpEvent[]): GraphPanelState {
  const [panel] = foldPanels([input, ...ops], ops.length)
  assert.ok(panel?.kind === 'graph')
  return panel
}

function assertNoOverlay(panel: GraphPanelState): void {
  assert.ok(panel.nodes.every((n) => !n.highlighted && !n.badge))
  assert.ok(panel.edges.every((e) => !e.algoHit))
  assert.equal(panel.hull, undefined)
}

describe('讲解画布：最短路', () => {
  test('有向边不能逆行，无向边仍可逆行', () => {
    const input = graph(['A', 'B'], [['A', 'B']], true)
    const reverse = algo('sp', ['B', 'A'])
    const directed = run(input, reverse)
    assert.match(directed.algoSummary ?? '', /不可达/)
    assert.ok(!directed.edges[0]!.algoHit)
    const undirected = run({ ...input, directed: false }, reverse)
    assert.match(undirected.algoSummary ?? '', /B→A 最短路 1/)
    assert.ok(undirected.edges[0]!.algoHit)
  })

  test('只高亮实际经过的边，不误选反向边或更重的同向重边', () => {
    const input = graph(['A', 'B', 'C'], [
      ['A', 'B', 9], ['B', 'A', 0], ['A', 'B', 2], ['B', 'C', 0], ['A', 'C', 5],
    ], true)
    const panel = run(input, algo('sp', ['A', 'C']))
    assert.match(panel.algoSummary ?? '', /A→C 最短路 2，经过 2 条边/)
    assert.deepEqual(panel.edges.map((e) => !!e.algoHit), [false, false, true, true, false])
    assert.deepEqual(panel.nodes.map((n) => n.badge), ['S', undefined, 'T'])
    assertNoOverlay(run(input, algo('sp', ['A', 'C']), algo('clear')))
  })

  test('有向和无向图均拒绝负权，错误摘要替换之前的标记', () => {
    for (const directed of [false, true]) {
      const input = graph(['A', 'B', 'C', 'D'], [['A', 'B'], ['B', 'C', -2], ['C', 'D']], directed)
      const panel = run(input, algo('bipartite'), algo('sp', ['A', 'D']))
      assert.match(panel.algoSummary ?? '', /负权/)
      assertNoOverlay(panel)
    }
  })
})

describe('讲解画布：树的直径与重心', () => {
  test('环、断开的图、自环、重边和有向图仅显示错误摘要', () => {
    const triangle: GraphEvent['edges'] = [['A', 'B'], ['B', 'C'], ['C', 'A']]
    for (const input of [
      graph(['A', 'B', 'C'], triangle),
      graph(['A', 'B', 'C', 'D'], triangle), // 边数恰为 n−1，仍不连通
      graph(['A', 'B', 'C'], [['A', 'B']]),
      graph(['A', 'B'], [['A', 'A']]),
      graph(['A', 'B', 'C'], [['A', 'B'], ['B', 'A']]),
      graph(['A', 'B'], [['A', 'B']], true),
    ]) {
      const panel = run(input, algo('tree'))
      assert.match(panel.algoSummary ?? '', /不是树|仅适用于无向树/)
      assertNoOverlay(panel)
    }
  })

  test('单点树和正常树保留直径、重心及完整路径高亮', () => {
    const single = run(graph(['A'], []), algo('tree'))
    assert.match(single.algoSummary ?? '', /直径 0.*重心 A/)
    const panel = run(graph(['A', 'B', 'C'], [['A', 'B'], ['B', 'C']]), algo('tree'))
    assert.match(panel.algoSummary ?? '', /直径 2.*重心 B/)
    assert.equal(panel.nodes[1]!.badge, 'C')
    assert.ok(panel.nodes.every((n) => n.highlighted))
    assert.ok(panel.edges.every((e) => e.algoHit))
  })

  test('长链不依赖递归调用栈', () => {
    const nodes = Array.from({ length: 12_001 }, (_, i) => ({
      id: String(i), label: String(i), x: i, y: 0, pinned: true, selected: false, highlighted: false, patched: false,
    }))
    const edges = nodes.slice(1).map(({ id }, i) => ({ u: String(i), v: id, traversed: false }))
    assert.match(computeTreeProps(nodes, edges).summary, /直径 12000.*重心 6000/)
  })
})
