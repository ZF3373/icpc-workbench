/**
 * 全局 AI 助手窗口桥：深链参数归一化 / 摘取 / 剥离的纯函数单测。
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  hasAiDeepLink,
  normalizeAssistantSearch,
  stripAiDeepLink,
} from '../src/components/assistantGlobal'

describe('normalizeAssistantSearch：只保留 AI 深链参数', () => {
  test('保留全部四种 AI 参数并剥离窗口标记与其他 query', () => {
    const search = normalizeAssistantSearch(
      '?assistantWindow=1&plan=12&ask=%E4%BD%A0%E5%A5%BD&contest=cf-1&problem=cf:123A&tab=ai',
    )
    assert.equal(
      search,
      'plan=12&ask=%E4%BD%A0%E5%A5%BD&contest=cf-1&problem=cf%3A123A',
    )
  })

  test('多余前导问号与无问号写法等价', () => {
    assert.equal(normalizeAssistantSearch('ask=hello'), 'ask=hello')
    assert.equal(normalizeAssistantSearch('?ask=hello'), 'ask=hello')
  })

  test('没有 AI 参数时返回 null（只唤起窗口）', () => {
    assert.equal(normalizeAssistantSearch(), null)
    assert.equal(normalizeAssistantSearch(''), null)
    assert.equal(normalizeAssistantSearch('?assistantWindow=1&q=abc'), null)
  })
})

describe('hasAiDeepLink / stripAiDeepLink：宿主 query 保留', () => {
  test('识别宿主页面上的 AI 参数', () => {
    assert.equal(hasAiDeepLink('?q=abc&ask=hello'), true)
    assert.equal(hasAiDeepLink('?q=abc'), false)
  })

  test('剥离 AI 参数与窗口标记，只保留宿主自己的参数', () => {
    assert.equal(
      stripAiDeepLink('?q=abc&ask=hello&problem=cf%3A1A&assistantWindow=1'),
      'q=abc',
    )
    assert.equal(stripAiDeepLink('?ask=hello'), '')
  })
})
