/**
 * 讲解画板悬浮窗几何：默认开窗、视口夹取与持久化恢复校验的单测。
 * 与 lectureCanvas.test.ts 同口径：纯函数直测，坐标一律布局像素。
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { avoidRect, clampFloatRect, defaultFloatRect, isValidFloatRect, resizeFloatRect, FLOAT_MIN_WIDTH, FLOAT_MIN_HEIGHT } from '../src/lectureCanvas/floatLayout'

const viewport = { width: 1440, height: 900 }

describe('defaultFloatRect：首次拖出的默认几何', () => {
  test('常规视口：520×620，靠右垂直居中', () => {
    const rect = defaultFloatRect(viewport)
    assert.deepEqual(rect, { x: 1440 - 520 - 24, y: 140, width: 520, height: 620 })
  })

  test('小视口：尺寸收到 85%，位置仍在视口内', () => {
    const small = { width: 360, height: 300 }
    const rect = defaultFloatRect(small)
    assert.ok(rect.width <= small.width)
    assert.ok(rect.height <= small.height)
    assert.ok(rect.x >= 0 && rect.y >= 0)
    assert.ok(rect.x + rect.width <= small.width)
    assert.ok(rect.y + rect.height <= small.height)
  })
})

describe('clampFloatRect：任何时刻整窗留在视口内', () => {
  test('拖出边界：位置夹回留白内，尺寸不变', () => {
    const rect = clampFloatRect({ x: -500, y: 9999, width: 520, height: 620 }, viewport)
    assert.equal(rect.x, 8)
    assert.equal(rect.y, 900 - 620 - 8)
    assert.equal(rect.width, 520)
    assert.equal(rect.height, 620)
  })

  test('缩放下限：宽高校验保底 MIN', () => {
    const rect = clampFloatRect({ x: 100, y: 100, width: 10, height: 10 }, viewport)
    assert.equal(rect.width, FLOAT_MIN_WIDTH)
    assert.equal(rect.height, FLOAT_MIN_HEIGHT)
  })

  test('窗口变小：先缩尺寸再夹位置，不整体跑出屏幕', () => {
    const rect = clampFloatRect({ x: 1200, y: 800, width: 520, height: 620 }, { width: 600, height: 400 })
    assert.ok(rect.width <= 600 - 16)
    assert.ok(rect.height <= 400 - 16)
    assert.ok(rect.x + rect.width <= 600 - 8)
    assert.ok(rect.y + rect.height <= 400 - 8)
  })

  test('极小视口（比 MIN 还小）：不抛异常且左上角仍可够到', () => {
    const rect = clampFloatRect({ x: 50, y: 50, width: 520, height: 620 }, { width: 200, height: 150 })
    assert.equal(rect.x, 8)
    assert.equal(rect.y, 8)
    assert.equal(rect.width, FLOAT_MIN_WIDTH)
    assert.equal(rect.height, FLOAT_MIN_HEIGHT)
  })
})

describe('isValidFloatRect：localStorage 恢复校验', () => {
  test('合法矩形通过', () => {
    assert.equal(isValidFloatRect({ x: 1, y: 2, width: 320, height: 280 }), true)
  })

  test('缺字段 / 非数值 / NaN / null 一律拒收', () => {
    assert.equal(isValidFloatRect(null), false)
    assert.equal(isValidFloatRect({ x: 1, y: 2, width: 320 }), false)
    assert.equal(isValidFloatRect({ x: '1', y: 2, width: 320, height: 280 }), false)
    assert.equal(isValidFloatRect({ x: 1, y: 2, width: Number.NaN, height: 280 }), false)
  })
})

describe('resizeFloatRect：四边四角缩放（拖哪边哪边动，对边钉住）', () => {
  const base = { x: 400, y: 200, width: 520, height: 620 }

  test('右下角（se）：位置不动，宽高随位移增长（旧行为不变）', () => {
    const rect = resizeFloatRect(base, 'se', 30, 40, viewport)
    assert.deepEqual(rect, { x: 400, y: 200, width: 550, height: 660 })
  })

  test('左边缘（w）：右缘钉住，左缘跟手', () => {
    const rect = resizeFloatRect(base, 'w', -50, 999, viewport)
    assert.deepEqual(rect, { x: 350, y: 200, width: 570, height: 620 })
  })

  test('上边缘（n）：底缘钉住，顶缘跟手（纵向位移以外不串扰）', () => {
    const rect = resizeFloatRect(base, 'n', 999, -60, viewport)
    assert.deepEqual(rect, { x: 400, y: 140, width: 520, height: 680 })
  })

  test('左上角（nw）：右下角钉住，两边同时跟手', () => {
    const rect = resizeFloatRect(base, 'nw', -20, -30, viewport)
    assert.deepEqual(rect, { x: 380, y: 170, width: 540, height: 650 })
  })

  test('左下角（sw）：右上角钉住', () => {
    const rect = resizeFloatRect(base, 'sw', 20, 30, viewport)
    assert.deepEqual(rect, { x: 420, y: 200, width: 500, height: 650 })
  })

  test('右上角（ne）：左下角钉住', () => {
    const rect = resizeFloatRect(base, 'ne', 20, -30, viewport)
    assert.deepEqual(rect, { x: 400, y: 170, width: 540, height: 650 })
  })

  test('缩到最小后继续拖：被拖边停在原地，对边不跑', () => {
    const shrunk = resizeFloatRect(base, 'w', 9999, 0, viewport)
    assert.equal(shrunk.width, FLOAT_MIN_WIDTH)
    assert.equal(shrunk.x + shrunk.width, base.x + base.width)
    const shrunkTop = resizeFloatRect(base, 'n', 0, 9999, viewport)
    assert.equal(shrunkTop.height, FLOAT_MIN_HEIGHT)
    assert.equal(shrunkTop.y + shrunkTop.height, base.y + base.height)
  })

  test('顶到视口边缘：被拖边最多贴到留白线，窗体不被推走', () => {
    const rect = resizeFloatRect(base, 'w', -9999, 0, viewport)
    assert.equal(rect.x, 8)
    assert.equal(rect.x + rect.width, base.x + base.width)
    const top = resizeFloatRect(base, 'n', 0, -9999, viewport)
    assert.equal(top.y, 8)
    assert.equal(top.y + top.height, base.y + base.height)
    const right = resizeFloatRect(base, 'e', 9999, 0, viewport)
    assert.equal(right.x, base.x)
    assert.equal(right.x + right.width, viewport.width - 8)
  })

  test('自定义最小尺寸（助手悬浮窗比画板大一档）同样生效', () => {
    const rect = resizeFloatRect({ x: 400, y: 200, width: 400, height: 640 }, 'nw', 9999, 9999, viewport, { minWidth: 380, minHeight: 360 })
    assert.equal(rect.width, 380)
    assert.equal(rect.height, 360)
    assert.equal(rect.x + rect.width, 800)
    assert.equal(rect.y + rect.height, 840)
  })
})

describe('avoidRect：给输入区让位', () => {
  test('不相交原样返回（引用相等）', () => {
    const rect = { x: 100, y: 100, width: 520, height: 400 }
    assert.equal(avoidRect(rect, 200, viewport), rect)
  })

  test('压住输入带：先上移，高度不变', () => {
    const rect = { x: 100, y: 400, width: 520, height: 400 }
    const out = avoidRect(rect, 200, viewport)
    assert.equal(out.height, 400)
    assert.equal(out.y, 900 - 200 - 400)
    assert.ok(out.y + out.height <= 900 - 200)
  })

  test('移不开：压缩高度保底 MIN，底边让出输入带', () => {
    const rect = { x: 100, y: 8, width: 520, height: 800 }
    const out = avoidRect(rect, 200, viewport)
    assert.equal(out.y, 8)
    assert.equal(out.height, 900 - 200 - 8)
  })
})
