import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { cppCompletionCandidates, cppTabCandidates, cppTabSuggestion, cppWordBefore } from '../src/cppCompletions'

describe('cppWordBefore', () => {
  it('取光标前最后一个标识符', () => {
    assert.deepEqual(cppWordBefore('int ret'), { from: 4, word: 'ret' })
    assert.deepEqual(cppWordBefore('#inc'), { from: 0, word: '#inc' })
    assert.deepEqual(cppWordBefore('std::ve'), { from: 0, word: 'std::ve' })
  })

  it('光标前不是标识符时返回 null', () => {
    assert.equal(cppWordBefore(''), null)
    assert.equal(cppWordBefore('a + '), null)
  })
})

describe('C++ Tab 补全', () => {
  it('唯一匹配时给出补全词', () => {
    assert.equal(cppTabSuggestion('int ret'), 'return')
    assert.equal(cppTabSuggestion('#inc'), '#include <bits/stdc++.h>')
    assert.equal(cppTabSuggestion('usi'), 'using namespace std;')
  })

  it('完整关键字继续走缩进，不被更长关键字替换', () => {
    assert.equal(cppTabSuggestion('if'), null)
    assert.equal(cppTabSuggestion('for'), null)
    assert.equal(cppTabSuggestion('do'), null)
    assert.equal(cppTabSuggestion('const'), null)
  })

  it('多候选时不直接插入，交给候选列表', () => {
    assert.ok(cppCompletionCandidates('ma').includes('map'))
    assert.ok(cppCompletionCandidates('ma').includes('max'))
    assert.ok(cppTabCandidates('ma').length > 1)
    assert.equal(cppTabSuggestion('ma'), null)
  })

  it('单字符前缀与无匹配不触发补全', () => {
    assert.equal(cppTabSuggestion('r'), null)
    assert.equal(cppTabSuggestion('zzz'), null)
  })
})
