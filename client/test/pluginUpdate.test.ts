/**
 * 官方插件列表「更新插件」按钮的判定：只有已安装且官方源版本比本机已装版本更高时才成立。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { comparePluginVersions, hasPluginUpdate, parsePluginVersion } from '../src/pages/plugins/pluginUpdate.ts'

describe('官方插件更新判定', () => {
  it('版本号按数字段比较，忽略 v 前缀与 prerelease 后缀', () => {
    assert.equal(comparePluginVersions('1.0.1', '1.0.0'), 1)
    assert.equal(comparePluginVersions('1.0.10', '1.0.9'), 1, '不能按字符串字典序比较')
    assert.equal(comparePluginVersions('1.0.0', '1.0.1'), -1)
    assert.equal(comparePluginVersions('v1.2.0', '1.2.0'), 0)
    assert.equal(comparePluginVersions('v1.0.0-beta.1', 'v0.9.9'), 1)
    assert.equal(comparePluginVersions('not-a-version', '0.0.1'), -1)
    assert.deepEqual(parsePluginVersion('v2.3.4'), [2, 3, 4])
    assert.equal(parsePluginVersion('bad'), null)
  })

  it('已安装且有更高版本 → 更新插件；同版 / 已装更新版 / 未安装 → 不显示更新', () => {
    assert.equal(hasPluginUpdate({ installed: true, installedVersion: '1.0.0', version: '1.0.1' }), true)
    assert.equal(hasPluginUpdate({ installed: true, installedVersion: '1.0.1', version: '1.0.1' }), false)
    assert.equal(hasPluginUpdate({ installed: true, installedVersion: '1.1.0', version: '1.0.1' }), false)
    assert.equal(hasPluginUpdate({ installed: false, installedVersion: null, version: '1.0.1' }), false)
    assert.equal(hasPluginUpdate({ installed: true, installedVersion: null, version: '1.0.1' }), false)
    assert.equal(hasPluginUpdate({ installed: true, installedVersion: '1.0.0', version: '1.0.1' }), true)
  })
})
