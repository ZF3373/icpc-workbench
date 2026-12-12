import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  hasWrittenTemplate,
  normalizeTemplateOrderMode,
  orderCategoryTemplates,
} from '../src/templateOrder.ts'

const builtin = (id: string, code: string | null = null, idea: string | null = null) => ({
  id,
  custom: false,
  code,
  idea,
  content: { code, idea, complexity: null, url: null },
})

const custom = (id: string) => ({
  id,
  custom: true,
  code: 'int main() {}',
  idea: '',
  content: null,
})

describe('hasWrittenTemplate：与「待写入」标签、导出同口径', () => {
  it('内置条目：填过代码或思路才算写过', () => {
    assert.equal(hasWrittenTemplate(builtin('a', 'int x;', null)), true)
    assert.equal(hasWrittenTemplate(builtin('b', null, '维护前缀和')), true)
    assert.equal(hasWrittenTemplate(builtin('c')), false)
  })

  it('只有空白字符不算写过', () => {
    assert.equal(hasWrittenTemplate(builtin('a', '   ', '\n\t')), false)
  })

  it('没有 content 的内置条目（服务端未下发）不算写过', () => {
    assert.equal(hasWrittenTemplate({ custom: false, code: '', idea: '', content: null }), false)
  })

  it('自建模板一律算写过', () => {
    assert.equal(hasWrittenTemplate(custom('c-1')), true)
    // 建了但没填代码的自建模板也算：它是用户自己建的条目，不是课程大纲里的空位
    assert.equal(hasWrittenTemplate({ custom: true, code: '', idea: '', content: null }), true)
  })
})

describe('orderCategoryTemplates：已写优先', () => {
  const list = [
    builtin('t1'),
    builtin('t2', 'int a;'),
    builtin('t3'),
    custom('c-1'),
    builtin('t4', null, '结论先行'),
  ]

  it('写过的排前面，两组内部保持下发顺序', () => {
    const { rows } = orderCategoryTemplates(list, 'written')
    assert.deepEqual(
      rows.map((row) => row.template.id),
      ['t2', 'c-1', 't4', 't1', 't3'],
    )
  })

  it('pinnedCount 落在两组之间，供页面画分界', () => {
    assert.equal(orderCategoryTemplates(list, 'written').pinnedCount, 3)
  })

  it('序号沿用下发顺序，不随排序改变', () => {
    const { rows } = orderCategoryTemplates(list, 'written')
    assert.deepEqual(
      rows.map((row) => row.ordinal),
      [2, 4, 5, 1, 3],
    )
  })

  it('课程顺序模式原样返回，且不画分界', () => {
    const { rows, pinnedCount } = orderCategoryTemplates(list, 'course')
    assert.deepEqual(
      rows.map((row) => row.template.id),
      ['t1', 't2', 't3', 'c-1', 't4'],
    )
    assert.equal(pinnedCount, 0)
  })

  it('全都写过 / 全都没写过时不会出现「0 条写过」的分界', () => {
    const allWritten = [custom('c-1'), custom('c-2')]
    assert.equal(orderCategoryTemplates(allWritten, 'written').pinnedCount, allWritten.length)

    const noneWritten = [builtin('t1'), builtin('t2')]
    assert.equal(orderCategoryTemplates(noneWritten, 'written').pinnedCount, 0)
  })

  it('空分类返回空列表', () => {
    assert.deepEqual(orderCategoryTemplates([], 'written'), { rows: [], pinnedCount: 0 })
  })
})

describe('normalizeTemplateOrderMode：localStorage 旧值归一化', () => {
  it('只认 course，其余一律回到已写优先', () => {
    assert.equal(normalizeTemplateOrderMode('course'), 'course')
    assert.equal(normalizeTemplateOrderMode('written'), 'written')
    for (const raw of [undefined, null, '', 'Course', 0, [], {}]) {
      assert.equal(normalizeTemplateOrderMode(raw), 'written')
    }
  })
})
