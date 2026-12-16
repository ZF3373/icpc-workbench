/**
 * 功能插件（kind=feature）回归测试：
 * 1. 清单校验只接受宿主认识的入口插槽与安全 UI 路径；
 * 2. 功能插件能真正加载 / 卸载，描述符随注册表出现与消失；
 * 3. 宿主 /api/features 路由能列出功能、静态提供插件 UI、把请求转发给 handle()；
 * 4. 只有界面没有服务端接口的功能插件也能加载，接口返回 404 而不是拖垮启动。
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createDb } from '../src/db/index.ts';
import {
  installFromLocalPath,
  listInstalledPlugins,
  loadPlugin,
  unloadPlugin,
  __resetPluginRuntime,
} from '../src/plugins/index.ts';
import { listFeatureDescriptors, listFeatures } from '../src/plugins/runtime.ts';
import { featureRoutes } from '../src/routes/features.ts';
import { listenForTest } from './test-listen.ts';
import { validatePluginManifest, PLUGIN_API_VERSION } from '../../shared/src/index.ts';
import { createFeature as createVirtualContestFeature } from '../../official-plugins/icpc-feature-virtual-contest/entry.ts';
import type { PluginContext } from '../../shared/src/plugin/sdk.ts';

function tmpdir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'icpc-feature-plugin-'));
}

function featureManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'demo-feature',
    name: '演示功能',
    version: '1.0.0',
    kind: 'feature',
    apiVersion: PLUGIN_API_VERSION,
    main: 'plugin.mjs',
    feature: {
      id: 'demo-feature',
      label: '演示功能',
      surfaces: ['contests.toolbar'],
      ui: 'ui.js',
    },
    ...overrides,
  };
}

function writeFeaturePlugin(dir: string, opts: { manifest?: Record<string, unknown>; code?: string; ui?: string } = {}): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(featureManifest(opts.manifest), null, 2));
  fs.writeFileSync(path.join(dir, 'plugin.mjs'), opts.code ?? `export function createFeature() {
  return { async handle(req) { return { method: req.method, path: req.path, body: req.body, query: req.query } } };
}`);
  fs.writeFileSync(path.join(dir, 'ui.js'), opts.ui ?? `export function mount(container) {
  container.textContent = 'demo';
  return () => { container.textContent = '' };
}`);
}

beforeEach(() => {
  __resetPluginRuntime();
});

test('功能插件清单：合法清单通过，非法插槽 / UI 路径 / 平台列表被拒绝', () => {
  const ok = validatePluginManifest(featureManifest({
    feature: {
      id: 'demo-feature',
      label: '演示功能',
      surfaces: ['contests.toolbar', 'contests.finishedCard'],
      platforms: ['codeforces', 'atcoder'],
      ui: 'ui.js',
    },
  }));
  assert.equal(ok.ok, true, ok.errors.join('；'));

  for (const [feature, expected] of [
    [{ id: 'demo-feature', label: '演示功能', surfaces: [], ui: 'ui.js' }, 'feature.surfaces'],
    [{ id: 'demo-feature', label: '演示功能', surfaces: ['contests.nowhere'], ui: 'ui.js' }, 'feature.surfaces'],
    [{ id: 'demo-feature', label: '演示功能', surfaces: ['contests.toolbar'], ui: '../ui.js' }, 'feature.ui'],
    [{ id: 'demo-feature', label: '演示功能', surfaces: ['contests.toolbar'], platforms: ['BAD ID'], ui: 'ui.js' }, 'feature.platforms'],
  ] as Array<[Record<string, unknown>, string]>) {
    const result = validatePluginManifest(featureManifest({ feature }));
    assert.equal(result.ok, false, `应拒绝：${expected}`);
    assert.ok(result.errors.some((e: string) => e.includes(expected)), `应报出 ${expected}：${result.errors.join('；')}`);
  }
});

test('功能插件：加载后出现在描述符里；卸载后入口与接口一起消失', async () => {
  const dir = tmpdir();
  const dataDir = tmpdir();
  const db = createDb(':memory:');
  try {
    const src = path.join(dir, 'src');
    writeFeaturePlugin(src);
    const installed = await installFromLocalPath(db, dataDir, src, { acknowledgeLocal: true });
    assert.equal(installed.ok, true, installed.error);
    const record = listInstalledPlugins(db, dataDir)[0]!;
    const loaded = await loadPlugin(db, dataDir, record);
    assert.ok(loaded, `功能插件应加载成功：${record.lastError ?? ''}`);

    const features = listFeatures();
    assert.equal(features.length, 1);
    assert.equal(features[0]!.spec.id, 'demo-feature');
    const descriptors = listFeatureDescriptors();
    assert.equal(descriptors.length, 1);
    assert.deepEqual(descriptors[0]!.surfaces, ['contests.toolbar']);
    assert.match(descriptors[0]!.uiUrl, /^\/api\/features\/demo-feature\/ui\.js\?v=1\.0\.0$/);

    unloadPlugin('demo-feature');
    assert.equal(listFeatures().length, 0);
    assert.equal(listFeatureDescriptors().length, 0);
  } finally {
    __resetPluginRuntime();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('功能插件路由：目录 / UI 静态文件 / 接口转发都可用；卸载后统一 404', async () => {
  const dir = tmpdir();
  const dataDir = tmpdir();
  const db = createDb(':memory:');
  const app = express();
  app.use(express.json());
  app.use('/api/features', featureRoutes());
  const server = await listenForTest(app);
  try {
    const src = path.join(dir, 'src');
    writeFeaturePlugin(src, {
      code: `export function createFeature() {
  return { async handle(req) {
    if (req.path === '/status') return { status: 201, body: { forwarded: true, method: req.method, body: req.body } };
    return { method: req.method, path: req.path, query: req.query, body: req.body };
  } };
}`,
      ui: `export function mount() { return () => {} }`,
    });
    assert.equal((await installFromLocalPath(db, dataDir, src, { acknowledgeLocal: true })).ok, true);
    assert.ok(await loadPlugin(db, dataDir, listInstalledPlugins(db, dataDir)[0]!));

    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const catalog = await fetch(`${base}/api/features`).then((r) => r.json()) as {
      features: Array<{ id: string; label: string; surfaces: string[]; uiUrl: string }>;
    };
    assert.equal(catalog.features.length, 1);
    assert.equal(catalog.features[0]!.label, '演示功能');

    const ui = await fetch(`${base}/api/features/demo-feature/ui.js`);
    assert.equal(ui.status, 200);
    assert.match(ui.headers.get('content-type') ?? '', /text\/javascript/);
    assert.match(await ui.text(), /export function mount/);

    const echo = await fetch(`${base}/api/features/demo-feature/echo?x=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    });
    assert.equal(echo.status, 200);
    assert.deepEqual(await echo.json(), {
      method: 'POST', path: '/echo', query: { x: '1' }, body: { hello: 'world' },
    });

    const envelope = await fetch(`${base}/api/features/demo-feature/status`);
    assert.equal(envelope.status, 201);
    assert.deepEqual(await envelope.json(), { forwarded: true, method: 'GET', body: {} });

    unloadPlugin('demo-feature');
    assert.equal((await fetch(`${base}/api/features`)).status, 200);
    assert.equal((await fetch(`${base}/api/features/demo-feature/ui.js`)).status, 404);
    assert.equal((await fetch(`${base}/api/features/demo-feature/echo`)).status, 404);
  } finally {
    __resetPluginRuntime();
    server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('功能插件：可以只有界面没有 handle()，服务端接口明确返回 404', async () => {
  const dir = tmpdir();
  const dataDir = tmpdir();
  const db = createDb(':memory:');
  const app = express();
  app.use(express.json());
  app.use('/api/features', featureRoutes());
  const server = await listenForTest(app);
  try {
    const src = path.join(dir, 'src');
    writeFeaturePlugin(src, { code: 'export function createFeature() { return {}; }' });
    assert.equal((await installFromLocalPath(db, dataDir, src, { acknowledgeLocal: true })).ok, true);
    const record = listInstalledPlugins(db, dataDir)[0]!;
    assert.ok(await loadPlugin(db, dataDir, record), record.lastError ?? '');
    assert.equal(listFeatureDescriptors().length, 1);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const response = await fetch(`${base}/api/features/demo-feature/anything`);
    assert.equal(response.status, 404);
    assert.match(((await response.json()) as { error: string }).error, /没有服务端接口/);
  } finally {
    __resetPluginRuntime();
    server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('功能 id 冲突：两个插件声明同一个功能 id 时第二个拒绝加载', async () => {
  const dir = tmpdir();
  const dataDir = tmpdir();
  const db = createDb(':memory:');
  try {
    const first = path.join(dir, 'first');
    writeFeaturePlugin(first);
    assert.equal((await installFromLocalPath(db, dataDir, first, { acknowledgeLocal: true })).ok, true);
    assert.ok(await loadPlugin(db, dataDir, listInstalledPlugins(db, dataDir)[0]!));

    const second = path.join(dir, 'second');
    writeFeaturePlugin(second, {
      manifest: { id: 'demo-feature-2', name: '演示功能 2' },
    });
    assert.equal((await installFromLocalPath(db, dataDir, second, { acknowledgeLocal: true })).ok, true);
    const record = listInstalledPlugins(db, dataDir).find((item) => item.id === 'demo-feature-2')!;
    assert.equal(await loadPlugin(db, dataDir, record), null);
    const error = listInstalledPlugins(db, dataDir).find((item) => item.id === 'demo-feature-2')!.lastError ?? '';
    assert.match(error, /功能 id "demo-feature" 已被占用/);
  } finally {
    __resetPluginRuntime();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('虚拟参赛入口：把插件路径映射到宿主训练服务（choices / accounts / start / sessions）', async () => {
  const calls: string[] = [];
  const training = {
    enabledCalendar: async () => [],
    virtualChoices: async () => {
      calls.push('choices');
      return { min: 800, max: 1600, level: 1200, choices: [] };
    },
    startVirtual: async (input: unknown) => {
      calls.push('start:' + JSON.stringify(input));
      return { id: 7, title: '演示比赛' };
    },
    enabledAccounts: () => {
      calls.push('accounts');
      return [{ platform: 'codeforces', handle: 'alice' }];
    },
    sessions: () => {
      calls.push('sessions');
      return [{ id: 7, title: '演示比赛', mode: 'virtual' }];
    },
    session: (id: number) => {
      calls.push('session:' + id);
      return { session: { id } };
    },
    finishSession: (id: number) => {
      calls.push('finish:' + id);
      return { session: { id, status: 'finished' } };
    },
    retrySession: (id: number) => {
      calls.push('retry:' + id);
      return { session: { id } };
    },
    setSessionFocus: (id: number, identity: unknown) => {
      calls.push('focus:' + id + ':' + String(identity));
      return { focusedIdentity: identity };
    },
  };
  const ctx = {
    apiVersion: PLUGIN_API_VERSION,
    pluginId: 'icpc-feature-virtual-contest',
    pluginDir: '.',
    dataDir: '.',
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    services: { training },
  } as unknown as PluginContext;
  const feature = createVirtualContestFeature(ctx);
  const handle = feature.handle!;

  assert.deepEqual(await handle({ method: 'GET', path: '/choices', query: {}, body: {} }), {
    min: 800, max: 1600, level: 1200, choices: [],
  });
  assert.deepEqual(await handle({ method: 'GET', path: '/accounts', query: {}, body: {} }), {
    accounts: [{ platform: 'codeforces', handle: 'alice' }],
  });
  assert.deepEqual(await handle({ method: 'GET', path: '/sessions', query: {}, body: {} }), {
    sessions: [{ id: 7, title: '演示比赛', mode: 'virtual' }],
  });
  assert.deepEqual(
    await handle({ method: 'POST', path: '/start', query: {}, body: { id: 'cf-1', accounts: { codeforces: 'alice' } } }),
    { session: { id: 7, title: '演示比赛' } },
  );
  assert.deepEqual(await handle({ method: 'GET', path: '/sessions/7', query: {}, body: {} }), { session: { id: 7 } });
  assert.deepEqual(await handle({ method: 'POST', path: '/sessions/7/finish', query: {}, body: {} }), {
    session: { id: 7, status: 'finished' },
  });
  assert.deepEqual(await handle({ method: 'POST', path: '/sessions/7/retry', query: {}, body: {} }), {
    session: { id: 7 },
  });
  assert.deepEqual(await handle({ method: 'POST', path: '/sessions/7/focus', query: {}, body: { identity: 'cf:1A' } }), {
    focusedIdentity: 'cf:1A',
  });
  assert.deepEqual(calls, [
    'choices', 'accounts', 'sessions', 'start:{"id":"cf-1","accounts":{"codeforces":"alice"}}',
    'session:7', 'finish:7', 'retry:7', 'focus:7:cf:1A',
  ]);

  await assert.rejects(
    async () => { await handle({ method: 'GET', path: '/nope', query: {}, body: {} }); },
    (error: Error & { status?: number }) => error.status === 404,
  );
});
