import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { platformVjudgeOjOf } from '../src/platformCatalog.ts'
import { officialCatalog, seedCatalog } from './catalogFixture.ts'

/**
 * 题单导出为 Virtual Judge Markdown 用的 OJ 字面量。
 *
 * 这张表此前是客户端里的一段 if/else（CF- / Luogu- / nowcoder- / QOJ-），与 VJudge 线上
 * 实际写法（CodeForces / 洛谷 / 牛客 / QOJ）**全都不一样** —— 导出的题单粘进 VJudge 认不出来。
 * 现在由各平台插件的 `caps.forwarding.vjudgeOj` 声明、服务端随目录下发；这里锁住
 * 「只登记 VJudge 上真实存在的 OJ」这条口径，以及「没声明就回退普通链接、不拼假 OJ」。
 */
describe('VJudge OJ 字面量映射（插件声明，随目录下发）', () => {
  it('已接入且 VJudge 收录的平台都有映射', () => {
    seedCatalog()
    for (const id of ['codeforces', 'atcoder', 'luogu', 'nowcoder', 'jisuanke', 'daimayuan', 'qoj']) {
      assert.ok(platformVjudgeOjOf(id), `${id} 必须有 VJudge 字面量`)
    }
  })

  it('映射值是 VJudge 线上写法（大小写与中文都对得上）', () => {
    seedCatalog()
    assert.equal(platformVjudgeOjOf('codeforces'), 'CodeForces')
    assert.equal(platformVjudgeOjOf('atcoder'), 'AtCoder')
    assert.equal(platformVjudgeOjOf('luogu'), '洛谷')
    assert.equal(platformVjudgeOjOf('nowcoder'), '牛客')
    assert.equal(platformVjudgeOjOf('qoj'), 'QOJ')
  })

  it('VJudge 上不存在的平台不登记（导出回退成普通链接，而不是拼一个假 OJ）', () => {
    seedCatalog()
    // DashOJ / LeetCode 不在 VJudge 的 OJ 列表里；vjudge 自己更不需要「转发到自己」
    assert.equal(platformVjudgeOjOf('dashoj'), null)
    assert.equal(platformVjudgeOjOf('leetcode'), null)
    assert.equal(platformVjudgeOjOf('vjudge'), null)
  })

  it('官方目录里登记的字面量只限 VJudge 真实收录的 OJ（防止新增插件时拼错）', () => {
    const known = new Set(['CodeForces', 'AtCoder', '洛谷', '牛客', '计蒜客', '代码源', 'QOJ'])
    for (const e of officialCatalog()) {
      if (e.vjudgeOj === null) continue
      assert.ok(known.has(e.vjudgeOj), `${e.id} 的字面量不在 VJudge 的 OJ 列表里：${e.vjudgeOj}`)
    }
  })

  it('插件没装（目录为空）时不产生任何字面量', () => {
    seedCatalog([])
    assert.equal(platformVjudgeOjOf('codeforces'), null)
  })
})
