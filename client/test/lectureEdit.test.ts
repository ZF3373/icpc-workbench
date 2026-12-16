/**
 * 画板编辑覆盖层：值解析、叠加不污染回放态、改动摘要的单测。
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { applyOverrides, describeOverrides, hasOverrides, parseEditValue } from '../src/lectureCanvas/edit'
import type { PanelState } from '../src/lectureCanvas/types'

const arr: PanelState = {
  kind: 'array', id: 'a', title: '样例', values: [0, 1, 3],
  selected: new Set(), highlighted: new Set(), patched: new Set(), ptrs: [],
}
const mat: PanelState = {
  kind: 'matrix', id: 'm', rows: 2, cols: 2, rowLabels: ['r0', 'r1'], colLabels: ['c0', 'c1'],
  values: [1, 2, 3, 4], selected: new Set(), highlighted: new Set(), patched: new Set(), ptrs: [],
}
const graph: PanelState = {
  kind: 'graph', id: 'g', nodes: [
    { id: 'n0', label: '0', x: 0, y: 0, pinned: false, selected: false, highlighted: false, patched: false, weight: 5 },
    { id: 'n1', label: '1', x: 1, y: 1, pinned: false, selected: false, highlighted: false, patched: false },
  ], edges: [],
}
const text: PanelState = { kind: 'text', id: 't', body: '原标注' }

describe('parseEditValue', () => {
  test('空串=null、数字=数值、其余字符串', () => {
    assert.equal(parseEditValue('  '), null)
    assert.equal(parseEditValue('42'), 42)
    assert.equal(parseEditValue('-3.5'), -3.5)
    assert.equal(parseEditValue('x'), 'x')
  })
})

describe('applyOverrides', () => {
  test('数组改值不污染原态，未改面板保持引用', () => {
    const out = applyOverrides([arr, mat], { a: { kind: 'array', values: { 2: 9 } } })
    assert.deepEqual(out[0]!.kind === 'array' && out[0].values, [0, 1, 9])
    assert.deepEqual(arr.values, [0, 1, 3])
    assert.equal(out[1], mat)
  })

  test('越界下标忽略；矩阵按线性下标', () => {
    const out = applyOverrides([mat], { m: { kind: 'matrix', values: { 3: 0, 99: 1 } } })
    assert.deepEqual(out[0]!.kind === 'matrix' && out[0].values, [1, 2, 3, 0])
  })

  test('图节点权重覆盖；文字整段替换', () => {
    const out = applyOverrides([graph, text], {
      g: { kind: 'graph', weights: { n1: 7 } },
      t: { kind: 'text', body: '新标注' },
    })
    const g = out[0]!
    assert.equal(g.kind === 'graph' && g.nodes[1]!.weight, 7)
    assert.equal(out[1]!.kind === 'text' && out[1].body, '新标注')
  })
})

describe('hasOverrides / describeOverrides', () => {
  test('空覆盖=false；摘要带面板名与位置', () => {
    assert.equal(hasOverrides({}), false)
    const ov = { a: { kind: 'array' as const, values: { 2: 9 } }, m: { kind: 'matrix' as const, values: { 3: 0 } } }
    assert.equal(hasOverrides(ov), true)
    const summary = describeOverrides([arr, mat], ov)
    assert.match(summary, /「样例」 a\[2\]=9/)
    assert.match(summary, /\(r1,c1\)=0/)
  })
})
