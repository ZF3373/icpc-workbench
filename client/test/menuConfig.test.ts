import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MENU, MENU_GROUPS, MENU_FIXED_TOP, MENU_FIXED_BOTTOM, menuLabel } from '../src/menuConfig'

test('menu: 每个菜单项要么在分组里、要么是固定项（不会从导航里消失）', () => {
  // SiderMenu 只渲染 MENU_FIXED_TOP + MENU_GROUPS + MENU_FIXED_BOTTOM 三处；
  // 新增菜单项若漏挂到任何一处，导航里就静默少一个入口，这里兜住。
  const grouped = new Set(MENU_GROUPS.flatMap((g) => g.items))
  const rendered = new Set([...MENU_FIXED_TOP, ...MENU_FIXED_BOTTOM, ...grouped])
  for (const m of MENU) {
    assert.ok(rendered.has(m.key), `菜单项 ${m.key} 未出现在任何渲染位置`)
  }
})

test('menu: 固定项与分组不重叠，分组内无重复', () => {
  const grouped = MENU_GROUPS.flatMap((g) => g.items)
  for (const k of [...MENU_FIXED_TOP, ...MENU_FIXED_BOTTOM]) {
    assert.ok(!grouped.includes(k), `固定项 ${k} 不应同时出现在分组里`)
  }
  for (const g of MENU_GROUPS) {
    assert.equal(new Set(g.items).size, g.items.length, `分组 ${g.key} 内有重复项`)
  }
})

test('menu: 日历打卡固定在数据概览正下方（每日练习入口置顶）', () => {
  assert.deepEqual(MENU_FIXED_TOP, ['/', '/calendar'])
  // 赛事组不再包含打卡入口
  const contest = MENU_GROUPS.find((g) => g.key === 'contest')!
  assert.ok(!contest.items.includes('/calendar'))
})

test('menu: 插件独立成组「扩展」，不挂在设置里', () => {
  // 插件决定「软件有哪些能力」，不属于任何训练流程，也不该混在设置页
  const ext = MENU_GROUPS.find((g) => g.key === 'extensions')
  assert.ok(ext, '缺少「扩展」分组')
  assert.deepEqual(ext.items, ['/plugins'])
  assert.ok(!MENU_FIXED_BOTTOM.includes('/plugins'), '插件入口不应与设置/关于并列为固定项')
  assert.equal(menuLabel('/plugins'), '插件')
})

test('menu: AI 助手不在侧边栏（常驻悬浮窗，入口是气泡与命令面板）', () => {
  assert.ok(!MENU.some((m) => m.key === '/ai'), 'AI 助手不应出现在侧边栏菜单元数据里')
  const rendered = [...MENU_FIXED_TOP, ...MENU_FIXED_BOTTOM, ...MENU_GROUPS.flatMap((g) => g.items)]
  assert.ok(!rendered.includes('/ai'), 'AI 助手不应出现在任何侧边栏渲染位置')
})
