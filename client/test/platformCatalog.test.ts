import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PLATFORMS } from '../../shared/src/index.ts';
import {
  allPlatformsEnabled,
  parsePlatformCatalog,
  visiblePlatforms,
  type PlatformCatalogEntry,
} from '../src/platformCatalogCore.ts';

/** 把若干平台标记为停用，其余保持启用 */
function entriesWithDisabled(...disabled: string[]): PlatformCatalogEntry[] {
  return PLATFORMS.map((p) => ({
    id: p.id,
    enabled: !disabled.includes(p.id),
    hasData: false,
  }));
}

test('目录未加载时按全部启用处理（与旧行为一致，页面不会变空）', () => {
  const entries = allPlatformsEnabled();
  assert.equal(entries.length, PLATFORMS.length);
  assert.deepEqual(visiblePlatforms(entries, 'entry').map((p) => p.id), PLATFORMS.map((p) => p.id));
  assert.deepEqual(visiblePlatforms(entries, 'data').map((p) => p.id), PLATFORMS.map((p) => p.id));
});

test('停用的平台不出现在新增类入口里，顺序沿用平台清单', () => {
  const entries = entriesWithDisabled('luogu', 'qoj', 'vjudge');
  const ids = visiblePlatforms(entries, 'entry').map((p) => p.id);
  assert.deepEqual(ids, PLATFORMS.map((p) => p.id).filter((id) => !['luogu', 'qoj', 'vjudge'].includes(id)));
});

test('停用但库里还有数据的平台保留在数据筛选里（否则旧数据无从查看）', () => {
  const entries = entriesWithDisabled('luogu', 'qoj').map((e) =>
    e.id === 'luogu' ? { ...e, hasData: true } : e,
  );
  const dataIds = visiblePlatforms(entries, 'data').map((p) => p.id);
  assert.ok(dataIds.includes('luogu'), '有数据的停用平台仍可筛选');
  assert.ok(!dataIds.includes('qoj'), '没有数据的停用平台不出现');
  assert.ok(!visiblePlatforms(entries, 'entry').map((p) => p.id).includes('luogu'), '新增类入口不列停用平台');
});

test('接口返回解析：结构不合法返回 null（调用方保持原状，不清空界面）', () => {
  assert.equal(parsePlatformCatalog(null), null);
  assert.equal(parsePlatformCatalog({}), null);
  // 清单为空：每个平台都缺项 → 视为全部启用（与「单个平台缺项视为启用」同口径）
  const empty = parsePlatformCatalog({ platforms: [] });
  assert.ok(empty?.every((e) => e.enabled));
  // 平台清单缺失视为启用：宁可多显示，也不让一个平台凭空消失
  const partial = parsePlatformCatalog({ platforms: [{ id: 'luogu', enabled: false, hasData: true }] });
  assert.ok(partial);
  assert.equal(partial!.find((e) => e.id === 'luogu')?.enabled, false);
  assert.equal(partial!.find((e) => e.id === 'luogu')?.hasData, true);
  assert.equal(partial!.find((e) => e.id === 'codeforces')?.enabled, true);
});

test('未知平台的条目被忽略，清单外的东西不会进到平台下拉里', () => {
  const parsed = parsePlatformCatalog({
    platforms: [
      ...PLATFORMS.map((p) => ({ id: p.id, enabled: true, hasData: false })),
      { id: 'no-such-oj', enabled: true, hasData: true },
    ],
  });
  assert.equal(parsed!.length, PLATFORMS.length);
  assert.equal(visiblePlatforms(parsed!, 'entry').length, PLATFORMS.length);
});
