import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parsePlatformCatalog,
  platformEntryOf,
  visiblePlatforms,
  type PlatformCatalogEntry,
} from '../src/platformCatalogCore.ts';
import { officialCatalog } from './catalogFixture.ts';

const disabled = (...ids: string[]) => (e: PlatformCatalogEntry) =>
  ids.includes(e.id) ? { ...e, enabled: false } : e;

/** 服务端下发的一行（最小形状） */
const row = (id: string, over: Record<string, unknown> = {}) => ({ id, ...over });

test('没装任何插件时没有任何平台（前端不再内置清单，页面不会凭空出现 OJ）', () => {
  assert.deepEqual(parsePlatformCatalog({ platforms: [] }), []);
  assert.deepEqual(visiblePlatforms([], 'entry'), []);
  assert.deepEqual(visiblePlatforms([], 'data'), []);
});

test('停用的平台不出现在新增类入口里，顺序沿用服务端下发顺序（注册顺序）', () => {
  const all = officialCatalog();
  const entries = all.map(disabled('luogu', 'qoj', 'vjudge'));
  assert.deepEqual(
    visiblePlatforms(entries, 'entry').map((p) => p.id),
    all.map((e) => e.id).filter((id) => !['luogu', 'qoj', 'vjudge'].includes(id)),
  );
});

test('停用但库里还有数据的平台保留在数据筛选里（否则旧数据无从查看）', () => {
  const entries = officialCatalog()
    .map(disabled('luogu', 'qoj'))
    .map((e) => (e.id === 'luogu' ? { ...e, hasData: true } : e));
  const dataIds = visiblePlatforms(entries, 'data').map((p) => p.id);
  assert.ok(dataIds.includes('luogu'), '有数据的停用平台仍可筛选');
  assert.ok(!dataIds.includes('qoj'), '没有数据的停用平台不出现');
  assert.ok(
    !visiblePlatforms(entries, 'entry').map((p) => p.id).includes('luogu'),
    '新增类入口不列停用平台',
  );
});

test('接口返回解析：结构不合法返回 null（调用方保持原状，不清空界面）', () => {
  assert.equal(parsePlatformCatalog(null), null);
  assert.equal(parsePlatformCatalog({}), null);
  assert.equal(parsePlatformCatalog({ platforms: 'x' }), null);
});

test('缺 id 的行被忽略，重复 id 只保留第一条', () => {
  const parsed = parsePlatformCatalog({
    platforms: [{ name: '无 id' }, row('luogu', { name: '洛谷', enabled: false, hasData: true }), row('luogu', { name: '重复' })],
  });
  assert.equal(parsed!.length, 1);
  assert.equal(parsed![0].name, '洛谷');
  assert.equal(parsed![0].enabled, false);
  assert.equal(parsed![0].hasData, true);
});

test('单个平台缺 enabled 视为启用；名称 / 颜色缺失时回退 id 与中性灰（不渲染成空白）', () => {
  const parsed = parsePlatformCatalog({ platforms: [row('luogu')] });
  assert.equal(parsed![0].enabled, true);
  assert.equal(parsed![0].name, 'luogu');
  assert.equal(parsed![0].color, '#8c8c8c');
  assert.equal(parsed![0].meta.name, 'luogu');
  assert.equal(parsed![0].meta.sync, 'cookie');
  assert.deepEqual(parsed![0].meta.syncSources, ['none']);
});

test('元信息与转发字面量随目录下发（hasCalendar / hasParticipation / vjudgeOj / hasAdapter）', () => {
  const parsed = parsePlatformCatalog({
    platforms: [
      row('qoj', {
        name: 'QOJ',
        color: '#b18cff',
        vjudgeOj: 'QOJ',
        hasAdapter: true,
        hasCalendar: true,
        hasParticipation: true,
        hasBank: true,
        sync: 'cookie',
        syncSources: ['contest'],
      }),
    ],
  });
  assert.equal(parsed![0].vjudgeOj, 'QOJ');
  assert.equal(parsed![0].hasAdapter, true);
  assert.equal(parsed![0].meta.hasCalendar, true);
  assert.equal(parsed![0].meta.hasParticipation, true);
  assert.deepEqual(parsed![0].meta.syncSources, ['contest']);
  // 没声明转发字面量 → null（导出不拼假 OJ）
  assert.equal(parsePlatformCatalog({ platforms: [row('dashoj')] })![0].vjudgeOj, null);
  assert.equal(parsePlatformCatalog({ platforms: [row('dashoj')] })![0].hasAdapter, false);
});

test('插件被停用：只在「有数据」的浏览筛选里保留，新增类入口一律不出现', () => {
  const entries = parsePlatformCatalog({
    platforms: [
      row('luogu', { name: '洛谷', enabled: false, hasData: true, pluginDisabled: true }),
      row('qoj', { name: 'QOJ', enabled: false, hasData: false, pluginDisabled: true }),
      row('codeforces', { name: 'Codeforces', enabled: true }),
    ],
  })!;
  assert.equal(entries.find((e) => e.id === 'luogu')!.pluginDisabled, true);
  // 新增类入口（同步 / 题库 / 录入）：停用插件的平台不出现
  assert.deepEqual(
    visiblePlatforms(entries, 'entry').map((p) => p.id),
    ['codeforces'],
  );
  // 浏览已有数据的筛选：有数据的停用平台仍要能选，否则旧数据无从查看
  assert.deepEqual(
    visiblePlatforms(entries, 'data').map((p) => p.id),
    ['luogu', 'codeforces'],
  );
});

test('服务端下发的平台全部进目录（前端没有清单可以用来过滤「未知平台」）', () => {
  const parsed = parsePlatformCatalog({ platforms: [row('no-such-oj', { enabled: true, hasData: true })] });
  assert.equal(parsed!.length, 1);
  assert.equal(visiblePlatforms(parsed!, 'entry').length, 1);
  assert.ok(platformEntryOf(parsed!, 'no-such-oj'));
  assert.equal(platformEntryOf(parsed!, 'other'), undefined);
});
