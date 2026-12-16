/**
 * AI 助手常驻悬浮窗：默认几何 / 视口夹取 / 深链参数转交的单测。
 * 与 lectureFloat.test.ts 同口径：纯函数直测，坐标一律布局像素。
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  clampBubblePos,
  clampDockRect,
  defaultDockRect,
  dockDeepLinkSearch,
  DOCK_MIN_WIDTH,
  DOCK_MIN_HEIGHT,
} from '../src/components/assistantDockState'

const viewport = { width: 1440, height: 900 }

describe('defaultDockRect：首次展开的默认几何', () => {
  test('常规视口：400×640 窄窗靠右下停靠（不再默认占小半屏）', () => {
    const rect = defaultDockRect(viewport)
    assert.deepEqual(rect, { x: 1440 - 400 - 20, y: 900 - 640 - 20, width: 400, height: 640 })
  })

  test('小视口：整窗留在视口内且不小于最小尺寸', () => {
    const small = { width: 420, height: 400 }
    const rect = defaultDockRect(small)
    assert.ok(rect.width >= DOCK_MIN_WIDTH)
    assert.ok(rect.height >= DOCK_MIN_HEIGHT)
    assert.ok(rect.x >= 0 && rect.y >= 0)
  })
})

describe('clampDockRect：任何时刻整窗留在视口内', () => {
  test('拖出边界：位置夹回，尺寸不变', () => {
    const rect = clampDockRect({ x: -500, y: 9999, width: 480, height: 720 }, viewport)
    assert.equal(rect.x, 8)
    assert.equal(rect.y, 900 - 720 - 8)
    assert.equal(rect.width, 480)
    assert.equal(rect.height, 720)
  })

  test('缩放下限：宽高校验保底 DOCK_MIN（比画板悬浮窗大一档）', () => {
    const rect = clampDockRect({ x: 100, y: 100, width: 10, height: 10 }, viewport)
    assert.equal(rect.width, DOCK_MIN_WIDTH)
    assert.equal(rect.height, DOCK_MIN_HEIGHT)
  })

  test('窗口变小：先缩尺寸再夹位置', () => {
    const rect = clampDockRect({ x: 1200, y: 800, width: 480, height: 720 }, { width: 700, height: 500 })
    assert.ok(rect.width <= 700 - 16)
    assert.ok(rect.height <= 500 - 16)
    assert.ok(rect.x + rect.width <= 700 - 8)
    assert.ok(rect.y + rect.height <= 500 - 8)
  })
})

describe('dockDeepLinkSearch：/ai 深链转交当前页 URL', () => {
  test('无深链参数：返回 null（只唤起，不动路由）', () => {
    assert.equal(dockDeepLinkSearch('', ''), null)
    assert.equal(dockDeepLinkSearch('q=abc', 'lay2=123'), null)
  })

  test('ask 深链：并入当前页 query，宿主参数保留', () => {
    const search = dockDeepLinkSearch('q=abc', `ask=${encodeURIComponent('讲解 Tarjan')}`)
    const params = new URLSearchParams(search ?? '')
    assert.equal(params.get('q'), 'abc')
    assert.equal(params.get('ask'), '讲解 Tarjan')
  })

  test('多个深链参数全部转交，同名覆盖', () => {
    const search = dockDeepLinkSearch('problem=old%3A1', 'problem=cf%3A123A&plan=7')
    const params = new URLSearchParams(search ?? '')
    assert.equal(params.get('problem'), 'cf:123A')
    assert.equal(params.get('plan'), '7')
  })
})

describe('clampBubblePos：气泡任何时刻留在视口内', () => {
  test('拖出边界：夹回留白内（气泡 48px）', () => {
    assert.deepEqual(clampBubblePos({ x: -100, y: 9999 }, viewport), { x: 8, y: 900 - 48 - 8 })
    assert.deepEqual(clampBubblePos({ x: 9999, y: -5 }, viewport), { x: 1440 - 48 - 8, y: 8 })
  })

  test('视口内位置原样保留', () => {
    assert.deepEqual(clampBubblePos({ x: 300, y: 400 }, viewport), { x: 300, y: 400 })
  })

  test('极小视口不抛异常，左上角仍够得到', () => {
    const pos = clampBubblePos({ x: 500, y: 500 }, { width: 40, height: 40 })
    assert.equal(pos.x, 8)
    assert.equal(pos.y, 8)
  })
})
