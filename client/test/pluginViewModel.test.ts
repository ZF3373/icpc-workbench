/**
 * 插件中心视图模型的单元测试：按 id 合并三份数据源、排序、分类计数、筛选、快捷指令解析。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { InstalledPlugin, OfficialPlugin } from '../src/plugins.ts'
import {
  buildPluginCards,
  filterPluginCards,
  findPluginByKeyword,
  parsePluginCommand,
  pluginKindCounts,
  sortPluginCards,
} from '../src/pages/plugins/pluginViewModel.ts'

function installed(over: Partial<InstalledPlugin> = {}): InstalledPlugin {
  return {
    id: 'icpc-oj-atcoder',
    name: 'AtCoder',
    version: '1.0.0',
    kind: 'platform',
    apiVersion: 1,
    source: 'official',
    signed: true,
    enabled: true,
    installedAt: '2026-12-13 04:49:19',
    lastError: null,
    manifestOk: true,
    platformIds: ['atcoder'],
    featureIds: [],
    ...over,
  }
}

function official(over: Partial<OfficialPlugin> = {}): OfficialPlugin {
  return {
    id: 'icpc-oj-atcoder',
    name: 'AtCoder',
    version: '1.0.0',
    kind: 'platform',
    description: 'AtCoder 提交同步与题库',
    author: 'ZF3373',
    downloadUrl: 'https://example.com/atcoder.zip',
    apiVersion: 1,
    installed: true,
    installedVersion: '1.0.0',
    hasUpdate: false,
    ...over,
  }
}

describe('buildPluginCards', () => {
  it('同一个插件在已安装与官方列表里各一条时合并成一张卡', () => {
    const cards = buildPluginCards({
      installed: [installed()],
      official: [official()],
      loaded: ['icpc-oj-atcoder'],
    })
    assert.equal(cards.length, 1)
    assert.equal(cards[0]!.id, 'icpc-oj-atcoder')
    // 版本取本机已装版本，描述取官方源（已安装接口不带描述）
    assert.equal(cards[0]!.version, '1.0.0')
    assert.equal(cards[0]!.description, 'AtCoder 提交同步与题库')
    assert.equal(cards[0]!.state, 'installed')
  })

  it('官方源版本更高 → 可更新；未安装 → available', () => {
    const cards = buildPluginCards({
      installed: [installed()],
      official: [official({ version: '1.1.0', installedVersion: '1.0.0' })],
    })
    assert.equal(cards[0]!.hasUpdate, true)
    assert.equal(cards[0]!.state, 'update')

    const fresh = buildPluginCards({
      installed: [],
      official: [official({ installed: false, installedVersion: null })],
    })
    assert.equal(fresh[0]!.state, 'available')
  })

  it('官方源不可用时，随应用附带的插件仍能出现在网格里', () => {
    const cards = buildPluginCards({
      installed: [],
      official: [],
      bundled: [
        {
          id: 'icpc-oj-qoj',
          name: 'QOJ',
          version: '1.0.1',
          kind: 'platform',
          file: 'icpc-oj-qoj-1.0.1.zip',
          sha256: 'abc',
          size: 1024,
          installed: false,
          installedVersion: null,
          previouslyInstalled: true,
        },
      ],
    })
    assert.equal(cards.length, 1)
    assert.equal(cards[0]!.name, 'QOJ')
    // 没有官方描述时回落到分类说明，不能是空白
    assert.equal(cards[0]!.description, '提交同步、题库与赛事日历')
  })

  it('签名与来源合并成一个标签，减少行内同色胶囊', () => {
    const signed = buildPluginCards({ installed: [installed()], official: [] })[0]!
    assert.ok(signed.tags.some((t) => t.text === '官方 · 已签名'))
    const third = buildPluginCards({
      installed: [installed({ source: 'third-party', signed: false })],
      official: [],
    })[0]!
    assert.ok(third.tags.some((t) => t.text === '第三方'))
    assert.ok(!third.tags.some((t) => t.text.includes('已签名')))
  })
})

describe('sortPluginCards / pluginKindCounts', () => {
  it('已安装置顶，其余按分类顺序，再按名称', () => {
    const cards = sortPluginCards(
      buildPluginCards({
        installed: [installed({ id: 'b', name: 'Beta', platformIds: [] })],
        official: [
          official({ id: 'a', name: 'Alpha', kind: 'feature', installed: false, installedVersion: null }),
          official({ id: 'c', name: 'Gamma', installed: false, installedVersion: null }),
        ],
      }),
    )
    assert.deepEqual(
      cards.map((c) => c.name),
      ['Beta', 'Gamma', 'Alpha'],
    )
  })

  it('分类计数取并集：官方源离线时分类不会显示成 0', () => {
    const counts = pluginKindCounts(
      buildPluginCards({
        installed: [installed()],
        official: [official({ id: 'icpc-feature-x', kind: 'feature', name: '功能 X', installed: false, installedVersion: null })],
      }),
    )
    assert.equal(counts.all, 2)
    assert.equal(counts.platform, 1)
    assert.equal(counts.feature, 1)
    assert.equal(counts['ai-provider'], 0)
  })
})

describe('filterPluginCards', () => {
  const cards = buildPluginCards({
    installed: [installed()],
    official: [
      official({
        id: 'icpc-oj-qoj',
        name: 'QOJ',
        description: 'QOJ 提交同步与 ICPC 榜单难度回填',
        installed: false,
        installedVersion: null,
      }),
    ],
    platformNames: new Map([['atcoder', 'AtCoder']]),
  })

  it('按分类与安装状态过滤', () => {
    assert.equal(filterPluginCards(cards, { kind: 'platform', status: 'all', query: '' }).length, 2)
    assert.equal(filterPluginCards(cards, { kind: 'all', status: 'installed', query: '' }).length, 1)
    assert.equal(filterPluginCards(cards, { kind: 'all', status: 'available', query: '' })[0]!.name, 'QOJ')
  })

  it('关键词命中名称、描述与标签，且大小写不敏感', () => {
    assert.equal(filterPluginCards(cards, { kind: 'all', status: 'all', query: 'atcoder' }).length, 1)
    assert.equal(filterPluginCards(cards, { kind: 'all', status: 'all', query: '提交同步' }).length, 2)
    assert.equal(filterPluginCards(cards, { kind: 'all', status: 'all', query: '不存在的词' }).length, 0)
  })
})

describe('快捷指令解析', () => {
  it('识别动作词 + 名称', () => {
    assert.deepEqual(parsePluginCommand('安装 AtCoder'), { action: 'install', keyword: 'AtCoder' })
    assert.deepEqual(parsePluginCommand('停用 洛谷'), { action: 'disable', keyword: '洛谷' })
    assert.deepEqual(parsePluginCommand('卸载 QOJ'), { action: 'uninstall', keyword: 'QOJ' })
    assert.deepEqual(parsePluginCommand('enable codeforces'), { action: 'enable', keyword: 'codeforces' })
  })

  it('没有动作词 / 只有动作词时按普通搜索处理', () => {
    assert.equal(parsePluginCommand('AtCoder'), null)
    assert.equal(parsePluginCommand('安装'), null)
    assert.equal(parsePluginCommand('   '), null)
  })

  it('按名称查找：精确优先于前缀优先于包含', () => {
    const cards = buildPluginCards({
      installed: [],
      official: [
        official({ id: 'a', name: 'Code', installed: false, installedVersion: null }),
        official({ id: 'b', name: 'Codeforces', installed: false, installedVersion: null }),
      ],
    })
    assert.equal(findPluginByKeyword(cards, 'code')?.name, 'Code')
    assert.equal(findPluginByKeyword(cards, 'codef')?.name, 'Codeforces')
    assert.equal(findPluginByKeyword(cards, 'forces')?.name, 'Codeforces')
    assert.equal(findPluginByKeyword(cards, '没有这个'), null)
  })
})
