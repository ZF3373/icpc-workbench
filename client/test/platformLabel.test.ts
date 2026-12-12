/**
 * 平台下拉标签：插件停用的平台必须自带一句说明。
 *
 * 停用插件后平台不会从「浏览已有数据」的筛选里整条消失（数据还在），
 * 但此时它同步不了 —— 名字不带说明，用户只会看到「平台在，却用不了」，当成软件坏了。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { platformOptionLabel } from '../src/platformCatalog'
import { catalogEntry, seedCatalog } from './catalogFixture'

test('插件启用中的平台：标签就是平台名', () => {
  seedCatalog([
    catalogEntry('luogu', { name: '洛谷' }),
    catalogEntry('shumeng', { name: '曙梦OJ', pluginDisabled: true, enabled: false, hasData: true }),
  ]);
  assert.equal(platformOptionLabel({ id: 'luogu', name: '洛谷' }), '洛谷');
  assert.equal(
    platformOptionLabel({ id: 'shumeng', name: '曙梦OJ' }),
    '曙梦OJ（插件已停用）',
  );
  // 目录里没有的平台（插件刚装还没刷新）：原样回退，不加多余说明
  assert.equal(platformOptionLabel({ id: 'brandnew', name: '新平台' }), '新平台');
});
