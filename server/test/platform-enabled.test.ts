import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { createDb } from '../src/db/index.ts';
import { DEFAULT_USER_ID } from '../src/constants.ts';
import { listAdapters } from '../src/adapters/index.ts';
import { liveHostIntervalTable } from '../src/net/hostThrottle.ts';
import { calendarSourcePlatforms } from '../src/contests/index.ts';
import { hasPlatform, listPlatforms } from '../src/platform/registry.ts';
import { PARTICIPATED_PLATFORMS } from '../src/contests/participated.ts';
import { enabledPlatformIds, isPlatformEnabled, snapshotLookup, readSettingsSnapshot } from '../src/db/settings.ts';
import { settingsRoutes } from '../src/routes/settings.ts';
import { problemsRoutes } from '../src/routes/problems.ts';
import { contestsRoutes } from '../src/routes/contests.ts';
import { listenForTest } from './test-listen.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { FIXTURE_PLATFORM_DEFS } from './helpers/fixturePlatformDefs.ts';
import { FIXTURE_PLUGIN_ID, registerFixturePlatforms } from './helpers/fixturePlatforms.ts';

/**
 * 平台按需启用 + 「平台清单来自插件」的回归。
 *
 * 主程序不再内置任何 OJ：平台条目、元信息、颜色、站点限速、续拉间隔全部由插件提供。
 * 这里用测试夹具（等价于「官方插件全部装好」）钉住：
 * - 夹具平台定义自洽（id 唯一、颜色/限速/续拉间隔齐备）；
 * - 注册表里的能力与定义一致（日历 / 参赛 / 适配器 / 难度回填）；
 * - 站点限速经 `registerHostIntervals` 并入**活的**间隔表；
 * - 启用开关仍然按运行时清单生效。
 */

test('夹具平台定义：id 唯一，且颜色 / 限速 / 续拉间隔都齐备', () => {
  const ids = FIXTURE_PLATFORM_DEFS.map((def) => def.meta.id);
  assert.equal(new Set(ids).size, ids.length, '平台 id 不得重复');
  for (const def of FIXTURE_PLATFORM_DEFS) {
    const id = def.meta.id;
    assert.match(def.color, /^#[0-9a-f]{6}$/i, `${id} 的颜色应为 #rrggbb`);
    assert.ok(Object.keys(def.hosts).length > 0, `${id} 至少登记一个站点域名`);
    assert.ok(def.autoContinueDelayMs > 0, `${id} 的续拉间隔应为正数`);
  }
});

test('站点限速由平台条目登记进活表，键与值都一一对应', () => {
  registerFixturePlatforms();
  const live = liveHostIntervalTable();
  for (const def of FIXTURE_PLATFORM_DEFS) {
    const id = def.meta.id;
    for (const [host, ms] of Object.entries(def.hosts)) {
      assert.equal(live[host], ms, `${id} 的站点 ${host} 的最小请求间隔`);
    }
  }
});

test('赛事日历源、参赛记录支持的平台与平台定义的能力开关一致', () => {
  registerFixturePlatforms();
  // 赛事日历源直接来自平台注册表的能力（不再有独立写死的 SOURCES 表）
  const withCalendar = new Set(FIXTURE_PLATFORM_DEFS.filter((p) => p.meta.hasCalendar).map((p) => p.meta.id));
  assert.deepEqual([...calendarSourcePlatforms()].sort(), [...withCalendar].sort());
  const withParticipation = new Set(FIXTURE_PLATFORM_DEFS.filter((p) => p.meta.hasParticipation).map((p) => p.meta.id));
  assert.deepEqual([...PARTICIPATED_PLATFORMS].sort(), [...withParticipation].sort());
});

test('平台注册表：夹具 12 个平台全部注册，且都带适配器', () => {
  registerFixturePlatforms();
  for (const def of FIXTURE_PLATFORM_DEFS) {
    assert.ok(hasPlatform(def.meta.id), `${def.meta.id} 未注册到平台注册表`);
  }
  // 只断言夹具条目：同一进程里别的用例可能已装入其它插件（插件条目由插件测试自己覆盖）
  const fixtureEntries = listPlatforms().filter((e) => e.origin.pluginId === FIXTURE_PLUGIN_ID);
  for (const entry of fixtureEntries) {
    assert.ok(entry.caps.adapter, `${entry.id} 缺少适配器能力`);
  }
  assert.equal(
    fixtureEntries.length,
    FIXTURE_PLATFORM_DEFS.length,
    '夹具平台条目数与平台定义数必须一致',
  );
  // 难度回填能力：除 VJudge / PTA（官方插件也不提供）外都要有
  for (const entry of fixtureEntries) {
    if (entry.id === 'vjudge' || entry.id === 'pta') {
      assert.equal(entry.caps.metaFetcher, undefined, `${entry.id} 不应声明难度回填能力`);
    } else {
      assert.ok(entry.caps.metaFetcher, `${entry.id} 缺少难度回填能力`);
    }
  }
});

test('每个平台都有已注册的适配器，适配器也都对应清单里的平台', () => {
  registerFixturePlatforms();
  const registered = new Set(listAdapters().map((adapter) => adapter.platform));
  for (const def of FIXTURE_PLATFORM_DEFS) {
    assert.ok(registered.has(def.meta.id), `${def.meta.id} 没有注册适配器`);
  }
  for (const platform of registered) {
    // 适配器必须都有对应的已注册平台（含其它插件平台，它们同样走这条注册路径）
    assert.ok(hasPlatform(platform), `适配器 ${platform} 没有对应的平台条目`);
  }
});

/** 平台开关沿用旧键 adapter.<平台>.enabled；缺省即启用 */
test('平台启用状态：未配置时全部启用，设为 false 才停用', () => {
  const db = createDb(':memory:');
  try {
    // 启用清单来自运行时注册表（测试里是夹具平台 + 本进程内可能已装入的其它插件平台）
    const runtimeCount = listPlatforms().length;
    assert.ok(runtimeCount >= FIXTURE_PLATFORM_DEFS.length);
    assert.equal(enabledPlatformIds(db).length, runtimeCount);
    const upsert = db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    upsert.run('adapter.qoj.enabled', 'false');
    upsert.run('adapter.vjudge.enabled', 'true');
    const read = snapshotLookup(readSettingsSnapshot(db));
    assert.equal(isPlatformEnabled(read, 'qoj'), false);
    assert.equal(isPlatformEnabled(read, 'vjudge'), true);
    assert.equal(isPlatformEnabled(read, 'codeforces'), true, '未配置的平台默认启用');
    assert.ok(!enabledPlatformIds(db).includes('qoj'));
    assert.equal(enabledPlatformIds(db).length, runtimeCount - 1);
  } finally {
    db.close();
  }
});

async function postJson(base: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function withPlatformServer(
  fn: (db: ReturnType<typeof createDb>, base: string, neverCalled: () => boolean) => Promise<void>,
): Promise<void> {
  const db = createDb(':memory:');
  // 任何外网请求都不应发生：停用的平台既不拉题库，启用状态接口本身也不联网
  let called = false;
  const fetchFn = (async () => {
    called = true;
    return new Response('', { status: 404 });
  }) as typeof fetch;
  const app = express();
  app.use(express.json());
  app.use('/api/settings', settingsRoutes(db, DEFAULT_CONFIG));
  app.use('/api/problems', problemsRoutes(db, fetchFn));
  const srv = await listenForTest(app);
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  try {
    await fn(db, base, () => called);
  } finally {
    srv.close();
    db.close();
  }
}

test('GET /api/settings/platforms：默认全部启用；有提交记录的平台标记 hasData', async () => {
  await withPlatformServer(async (db, base) => {
    const problemId = db
      .prepare("INSERT INTO problems (platform, problem_key, title, tags) VALUES ('luogu', 'P1001', 'A + B Problem', '[]')")
      .run().lastInsertRowid;
    db.prepare(
      "INSERT INTO submissions (user_id, problem_id, platform, verdict, submitted_at) VALUES (?, ?, 'luogu', 'AC', '2026-01-01T00:00:00.000Z')",
    ).run(DEFAULT_USER_ID, problemId);
    const body = (await (await fetch(`${base}/api/settings/platforms`)).json()) as {
      platforms: Array<{ id: string; enabled: boolean; hasData: boolean }>;
    };
    assert.equal(body.platforms.length, listPlatforms().length);
    assert.ok(body.platforms.every((p) => p.enabled), '未配置过开关时全部启用');
    assert.equal(body.platforms.find((p) => p.id === 'luogu')?.hasData, true);
    assert.equal(body.platforms.find((p) => p.id === 'atcoder')?.hasData, false);
  });
});

test('POST /api/settings/platforms：一次设置启用清单，停用的平台不能再拉题库', async () => {
  await withPlatformServer(async (db, base, neverCalled) => {
    const saved = await postJson(base, '/api/settings/platforms', { enabled: ['codeforces', 'atcoder'] });
    assert.equal(saved.status, 200);

    const body = (await (await fetch(`${base}/api/settings/platforms`)).json()) as {
      platforms: Array<{ id: string; enabled: boolean }>;
    };
    assert.deepEqual(
      body.platforms.filter((p) => p.enabled).map((p) => p.id),
      ['codeforces', 'atcoder'],
    );

    // 停用的平台：同步层拒绝（sync.test 已覆盖），题库拉取同样拒绝且不向站点发请求
    const bank = await postJson(base, '/api/problems/bank', { platform: 'luogu', max: 50 });
    assert.equal(bank.status, 400);
    assert.match(String((await bank.json()).error), /已停用/);
    assert.equal(neverCalled(), false, '停用的平台不应向站点发请求');

    // 重新启用后恢复
    const restored = await postJson(base, '/api/settings/platforms', { enabled: ['luogu'] });
    assert.equal(restored.status, 200);
    const after = (await (await fetch(`${base}/api/settings/platforms`)).json()) as {
      platforms: Array<{ id: string; enabled: boolean }>;
    };
    assert.deepEqual(
      after.platforms.filter((p) => p.enabled).map((p) => p.id),
      ['luogu'],
    );
  });
});

test('POST /api/settings/platforms：清单含未知平台时整体拒绝，不写入任何开关', async () => {
  await withPlatformServer(async (db, base) => {
    const res = await postJson(base, '/api/settings/platforms', { enabled: ['codeforces', 'no-such-oj'] });
    assert.equal(res.status, 400);
    const body = (await (await fetch(`${base}/api/settings/platforms`)).json()) as {
      platforms: Array<{ id: string; enabled: boolean }>;
    };
    assert.ok(body.platforms.every((p) => p.enabled), '失败请求不应留下半更新的状态');
  });
});

test('赛事日历：已停用的平台不出现在浏览结果里，重新启用后恢复', async () => {
  let cfCalls = 0;
  const fetchStub = (async (input: string | URL | Request) => {
    if (String(input).includes('contest.list')) {
      cfCalls++;
      return Response.json({
        status: 'OK',
        result: [
          { id: 9901, name: 'Educational Round', phase: 'BEFORE', startTimeSeconds: Math.floor(Date.now() / 1000) + 86400, durationSeconds: 7200 },
        ],
      });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;
  const db = createDb(':memory:');
  const app = express();
  app.use(express.json());
  app.use('/api/settings', settingsRoutes(db, DEFAULT_CONFIG));
  app.use('/api/contests', contestsRoutes(db, fetchStub));
  const srv = await listenForTest(app);
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  try {
    const upcoming = async () =>
      (await (await fetch(`${base}/api/contests?type=upcoming`)).json()) as { total: number };
    assert.equal((await upcoming()).total, 1);

    assert.equal((await postJson(base, '/api/settings/platforms', { enabled: ['atcoder'] })).status, 200);
    assert.equal((await upcoming()).total, 0, 'Codeforces 停用后它的比赛不再出现');

    assert.equal((await postJson(base, '/api/settings/platforms', { enabled: ['codeforces'] })).status, 200);
    assert.equal((await upcoming()).total, 1, '重新启用后恢复');
    assert.equal(cfCalls, 1, '按启用状态过滤只作用于浏览结果，不触发重新拉取日历');
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    db.close();
  }
});
