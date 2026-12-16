/**
 * 「拖边缘撕出悬浮窗」判定：普通调宽不触发、到最窄后继续右拖越过阈值才撕出。
 * 与 lectureFloat.test.ts 同口径：纯函数直测，坐标一律布局像素。
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { shouldTearOut, tearDragMove, TEAR_OUT_THRESHOLD, type TearDrag } from '../src/lectureCanvas/tearOut'

const MIN = 280
const MAX = 760
const start: TearDrag = { startX: 1000, startWidth: 480, torn: false }

describe('tearDragMove：调宽与撕出的分界', () => {
  test('往左拖变宽：不触发撕出', () => {
    const { width, drag } = tearDragMove(start, 900, 1, MIN, MAX)
    assert.equal(width, 580)
    assert.equal(drag.torn, false)
    assert.equal(shouldTearOut(drag), false)
  })

  test('往右拖到最窄：夹到 MIN，仍不撕出', () => {
    const { width, drag } = tearDragMove(start, 1200, 1, MIN, MAX)
    assert.equal(width, MIN)
    assert.equal(drag.torn, false)
  })

  test('到最窄后继续右拖但未过阈值：不撕出（防误触）', () => {
    const overshoot = TEAR_OUT_THRESHOLD - 1
    const { width, drag } = tearDragMove(start, 1000 + (480 - MIN) + overshoot, 1, MIN, MAX)
    assert.equal(width, MIN)
    assert.equal(drag.torn, false)
  })

  test('越过阈值：标记撕出，宽度仍夹在 MIN', () => {
    const overshoot = TEAR_OUT_THRESHOLD + 1
    const { width, drag } = tearDragMove(start, 1000 + (480 - MIN) + overshoot, 1, MIN, MAX)
    assert.equal(width, MIN)
    assert.equal(drag.torn, true)
    assert.equal(shouldTearOut(drag), true)
  })

  test('撕出是单向的：越过阈值后拖回左边也不回到调宽', () => {
    const torn = tearDragMove(start, 1400, 1, MIN, MAX).drag
    const back = tearDragMove(torn, 900, 1, MIN, MAX)
    assert.equal(back.drag.torn, true)
  })

  test('整页缩放：位移按 zoom 换算成布局像素', () => {
    // zoom=2：屏幕拖 400px = 布局 200px，480-200=280 恰好到 MIN
    const { width, drag } = tearDragMove(start, 1400, 2, MIN, MAX)
    assert.equal(width, MIN)
    assert.equal(drag.torn, false)
  })
})

describe('shouldTearOut：空会话不撕出', () => {
  test('null 会话返回 false', () => {
    assert.equal(shouldTearOut(null), false)
  })
})
