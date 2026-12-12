/**
 * 外置插件子系统回归测试。
 *
 * 覆盖设计文档里的每一条风险：
 * 1. 加载通道（SEA 安全的动态 import）—— 真加载一个磁盘插件目录；
 * 2. 签名：验签通过 / 未签名 / 签名不符；
 * 3. 接口版本：过新 / 过旧 / 缺失；
 * 4. 平台 id 冲突：与内置平台重复；
 * 5. 卸载保留数据：装 → 写数据 → 卸 → 数据仍在 → 重装恢复；
 * 6. 站点限速并入节流表；
 * 7. 内置平台与外置插件走同一条注册路径（注册表里 origin 不同、能力同构）；
 * 8. 三类接口分开定义（AI 提供商 / 排期算法）；
 * 9. 官方列表失败不影响已有插件（离线回退）。
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { createDb } from '../src/db/index.ts';
import {
  installFromLocalPath,
  installFromStaging,
  installFromUrl,
  RISK_CONFIRM_REQUIRED,
  uninstallPlugin,
  listInstalledPlugins,
  loadAllPlugins,
  loadPlugin,
  setPluginActive,
  verifyPluginSignature,
  signPluginDir,
  computePluginDigest,
  fetchOfficialRegistry,
  __resetPluginRuntime,
  listPluginAiProviders,
  listReviewSchedulers,
  getReviewScheduler,
} from '../src/plugins/index.ts';
import { __setTrustedKeys, keyIdOf } from '../src/plugins/trustedKeys.ts';
import {
  registerHostIntervals,
  unregisterHostIntervals,
  listRuntimeHostIntervals,
} from '../src/net/hostThrottle.ts';
import { validatePluginManifest, PLUGIN_API_VERSION } from '../../shared/src/index.ts';
import {
  getPlatform,
  hasPlatform,
  listPlatforms,
  unregisterPlatform,
} from '../src/platform/index.ts';
import { getAdapter } from '../src/adapters/registry.ts';
import { userAgentFieldOf } from '../src/platform/index.ts';
import { contestIdOf, contestUrl as contestUrlOf } from '../src/contests/participated.ts';
import { readReviewScheduler, saveReviewScheduler, scheduleNextReview } from '../src/reviews/scheduler.ts';

// ---------------- 测试夹具 ----------------

function tmpdir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'icpc-plugin-test-'));
}

/** 写一个最小的平台插件目录 */
function writePlugin(
  dir: string,
  overrides: {
    manifest?: Record<string, unknown>;
    code?: string;
    /** 平台 id（清单 + 代码里的常量共用） */
    platformId?: string;
  } = {},
): void {
  const platformId = overrides.platformId ?? 'exampleoj';
  const manifest = {
    id: 'example-oj',
    name: '示例插件',
    version: '1.0.0',
    kind: 'platform',
    apiVersion: PLUGIN_API_VERSION,
    main: 'plugin.mjs',
    platform: {
      meta: {
        id: platformId,
        name: 'Example OJ',
        nameEn: 'Example OJ',
        hasOfficialApi: false,
        homepage: 'https://example-oj.test',
        sync: 'cookie',
        hasBank: false,
        difficultyScale: 'cf-rating',
        syncSources: ['practice'],
      },
      color: '#ff8800',
      hosts: { 'example-oj.test': 2000 },
      autoContinueDelayMs: 60_000,
    },
    ...(overrides.manifest ?? {}),
  };
  const code =
    overrides.code ??
    `export function createPlatform(ctx) {
  return {
    adapter: {
      knownIdsFilter: true,
      async fetchUserSubmissions(handle) {
        return [{ platform: '${platformId}', externalId: 'x1',
          problem: { platform: '${platformId}', problemKey: 'p1', title: 'T' },
          verdict: 'AC', submittedAt: '2026-01-01T00:00:00.000Z' }];
      },
      problemUrl(p) { return 'https://example-oj.test/problem/' + p.problemKey; },
    },
    credentialFields: [{ key: 'session', cookieName: 'SESSIONID', label: '登录会话' }],
  };
}`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(dir, 'plugin.mjs'), code);
}

/**
 * 每个用例**前后**都清理运行期状态。
 *
 * 只做「之后清理」不够：测试文件共享进程时（node --test --test-isolation=none），
 * 别的文件可能已经注册了同名平台，本文件的第一个用例就会被「平台 id 冲突」误伤。
 */
beforeEach(() => cleanup());

/** 清理运行期状态（平台注册 / 站点限速 / 插件运行时 / 信任键） */
function cleanup(): void {
  __resetPluginRuntime();
  unregisterPlatform('exampleoj');
  unregisterPlatform('exampleoj2');
  unregisterHostIntervals({ 'example-oj.test': 2000, 'example-oj2.test': 2000 });
  __setTrustedKeys(null);
}

// ---------------- 1. 清单校验 ----------------

test('清单校验：合法清单通过；缺 apiVersion / 版本过新 / 平台 id 非法都给出可读原因', () => {
  const ok = validatePluginManifest({
    id: 'demo',
    name: 'Demo',
    version: '1.0.0',
    kind: 'platform',
    apiVersion: PLUGIN_API_VERSION,
    main: 'plugin.mjs',
    platform: {
      meta: {
        id: 'demo',
        name: 'Demo',
        nameEn: 'Demo',
        hasOfficialApi: true,
        homepage: 'https://demo.test',
        sync: 'auto',
        hasBank: false,
        difficultyScale: 'cf-rating',
        syncSources: ['practice'],
      },
      color: '#123456',
      hosts: { 'demo.test': 1000 },
      autoContinueDelayMs: 60_000,
    },
  });
  assert.equal(ok.ok, true, ok.errors.join(';'));

  // meta 不完整（缺 homepage / hasBank / difficultyScale / syncSources）→ 拒绝。
  // 装上这种插件后设置页与同步管线会读到 undefined，必须在安装前拦下。
  const shallowMeta = validatePluginManifest({
    id: 'demo', name: 'Demo', version: '1.0.0', kind: 'platform', apiVersion: PLUGIN_API_VERSION, main: 'x.mjs',
    platform: {
      meta: { id: 'demo', name: 'Demo', nameEn: 'Demo', hasOfficialApi: true, sync: 'auto' },
      color: '#123456', hosts: { 'demo.test': 1000 }, autoContinueDelayMs: 60_000,
    },
  });
  assert.equal(shallowMeta.ok, false);
  for (const field of ['homepage', 'hasBank', 'difficultyScale', 'syncSources']) {
    assert.ok(shallowMeta.errors.some((e: string) => e.includes(`platform.meta.${field}`)), `应报出 ${field}`);
  }

  const missing = validatePluginManifest({ id: 'demo', name: 'D', version: '1.0.0', kind: 'platform', main: 'x.mjs' });
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((e: string) => e.includes('apiVersion')));

  const tooNew = validatePluginManifest({
    id: 'demo', name: 'D', version: '1.0.0', kind: 'platform', apiVersion: PLUGIN_API_VERSION + 1, main: 'x.mjs',
    platform: { meta: { id: 'demo', name: 'D', sync: 'auto' }, color: '#123456', hosts: { 'd.test': 900 }, autoContinueDelayMs: 60_000 },
  });
  assert.equal(tooNew.ok, false);
  assert.ok(tooNew.errors.some((e: string) => e.includes('高于本程序支持')));

  const badId = validatePluginManifest({
    id: 'demo', name: 'D', version: '1.0.0', kind: 'platform', apiVersion: 1, main: 'x.mjs',
    platform: { meta: { id: 'BAD ID!', name: 'D', sync: 'auto' }, color: '#123456', hosts: { 'd.test': 900 }, autoContinueDelayMs: 60_000 },
  });
  assert.equal(badId.ok, false);

  // 站点限速低于安全下限 → 拒绝（插件不得绕过风控下限）
  const slow = validatePluginManifest({
    id: 'demo', name: 'D', version: '1.0.0', kind: 'platform', apiVersion: 1, main: 'x.mjs',
    platform: { meta: { id: 'demo', name: 'D', sync: 'auto' }, color: '#123456', hosts: { 'd.test': 10 }, autoContinueDelayMs: 60_000 },
  });
  assert.equal(slow.ok, false);
  assert.ok(slow.errors.some((e: string) => e.includes('不得小于')));
});

// ---------------- 2. 加载通道 + 能力注册 ----------------

test('加载：磁盘上的 ESM 插件被真正 import，适配器与能力进入平台注册表', async () => {
  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    const dataDir = tmpdir();
    const src = path.join(dir, 'src');
    writePlugin(src);
    const res = await installFromLocalPath(db, dataDir, src, { acknowledgeLocal: true });
    assert.equal(res.ok, true, res.error);

    const record = listInstalledPlugins(db, dataDir).find((p) => p.id === 'example-oj')!;
    const loaded = await loadPlugin(db, dataDir, record);
    assert.ok(loaded, '插件应加载成功');
    assert.equal(getPlatform('exampleoj')?.origin.kind, 'plugin');
    assert.equal(getPlatform('exampleoj')?.color, '#ff8800');
    assert.ok(getAdapter('exampleoj'), '适配器视图也应登记（既有调用点依赖它）');

    // 能力可用：调用适配器真的能拿到归一化提交
    const adapter = getAdapter('exampleoj')!;
    const subs = await adapter.fetchUserSubmissions('someone');
    assert.equal(subs.length, 1);
    assert.equal(subs[0]!.problem.platform, 'exampleoj');
    assert.equal(subs[0]!.problem.problemKey, 'p1');
    // 凭据字段来自插件声明
    assert.equal(getPlatform('exampleoj')?.caps.credentialFields?.[0]?.cookieName, 'SESSIONID');
    db.close();
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('插件平台同构：官方插件（夹具）与本地安装的插件走同一条注册路径', async () => {
  // 主程序不再内置任何 OJ：codeforces 这条来自 test/setup.ts 注册的官方插件夹具。
  const onlyPlugin = getPlatform('codeforces');
  assert.ok(onlyPlugin);
  assert.equal(onlyPlugin.origin.kind, 'plugin');
  assert.ok(onlyPlugin.caps.adapter && onlyPlugin.caps.metaFetcher && onlyPlugin.caps.bankFetcher);
  assert.ok(onlyPlugin.hosts['codeforces.com'] > 0);
  assert.ok(onlyPlugin.autoContinueDelayMs > 0);

  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    const dataDir = tmpdir();
    const src = path.join(dir, 'src');
    writePlugin(src);
    await installFromLocalPath(db, dataDir, src, { acknowledgeLocal: true });
    const record = listInstalledPlugins(db, dataDir)[0]!;
    await loadPlugin(db, dataDir, record);
    const plugin = getPlatform('exampleoj');
    assert.ok(plugin);
    assert.equal(plugin.origin.kind, 'plugin');
    assert.equal(plugin.origin.pluginId, 'example-oj');
    assert.ok(plugin.hosts['example-oj.test'] > 0);
    assert.ok(plugin.autoContinueDelayMs > 0);
    // 同一条注册路径：两者都在 listPlatforms() 里
    const ids = listPlatforms().map((p) => p.id);
    assert.ok(ids.includes('codeforces'));
    assert.ok(ids.includes('exampleoj'));
    db.close();
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------- 3. 平台 id 冲突 ----------------

test('平台 id 冲突：两个插件不得声明同一个平台 id，拒绝并说明占用方', async () => {
  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    const dataDir = tmpdir();
    const first = path.join(dir, 'first');
    writePlugin(first);
    const okInstall = await installFromLocalPath(db, dataDir, first, { acknowledgeLocal: true });
    assert.equal(okInstall.ok, true, okInstall.error);

    // 另一个插件（不同插件 id）声明同一个平台 id → 拒绝
    const second = path.join(dir, 'second');
    writePlugin(second, { manifest: { id: 'example-oj-2', name: '示例插件 2' } });
    const res = await installFromLocalPath(db, dataDir, second, { acknowledgeLocal: true });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'PLUGIN_PLATFORM_CONFLICT');
    assert.match(res.error ?? '', /example-oj/);
    db.close();
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------- 4. 签名 ----------------

test('签名：官方安装必须验签通过；未签名 / 内容被改都拒绝', async () => {
  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    const dataDir = tmpdir();
    const src = path.join(dir, 'src');
    writePlugin(src);
    const manifestRaw = JSON.parse(fs.readFileSync(path.join(src, 'plugin.json'), 'utf8'));

    // 生成一次性密钥并把公钥登记为信任锚
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const pem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
    __setTrustedKeys({ [keyIdOf(publicKey)]: pem });

    // 未签名 → 官方安装拒绝
    const unsigned = installFromStaging(db, dataDir, src, { source: 'official' });
    assert.equal(unsigned.ok, false);
    assert.equal(unsigned.code, 'PLUGIN_SIGNATURE_INVALID');

    // 签名 → 通过
    const sig = signPluginDir(src, manifestRaw, privateKey);
    fs.writeFileSync(path.join(src, 'signature.json'), JSON.stringify(sig));
    assert.equal(verifyPluginSignature(src, manifestRaw).status, 'verified');
    const signed = installFromStaging(db, dataDir, src, { source: 'official' });
    assert.equal(signed.ok, true, signed.error);

    // 内容被改（代码动一个字节）→ 验签失败
    fs.appendFileSync(path.join(src, 'plugin.mjs'), '\n// tampered\n');
    const tampered = installFromStaging(db, dataDir, src, { source: 'official', overwrite: true });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.code, 'PLUGIN_SIGNATURE_INVALID');
    db.close();
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('签名：本地安装必须显式确认；确认后可装（未签名时）', async () => {
  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    const dataDir = tmpdir();
    const src = path.join(dir, 'src');
    writePlugin(src);
    const noConfirm = await installFromLocalPath(db, dataDir, src, {});
    assert.equal(noConfirm.ok, false);
    assert.equal(noConfirm.code, 'PLUGIN_LOCAL_CONFIRM_REQUIRED');
    assert.match(noConfirm.error ?? '', /Cookie/);

    const confirmed = await installFromLocalPath(db, dataDir, src, { acknowledgeLocal: true });
    assert.equal(confirmed.ok, true, confirmed.error);
    db.close();
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------- 5. 卸载保留数据 ----------------

test('卸载：只删插件与注册，题目/提交数据保留；重装后恢复可用', async () => {
  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    const dataDir = tmpdir();
    const src = path.join(dir, 'src');
    writePlugin(src);
    await installFromLocalPath(db, dataDir, src, { acknowledgeLocal: true });
    const record = listInstalledPlugins(db, dataDir)[0]!;
    await loadPlugin(db, dataDir, record);

    // 模拟插件平台的数据已经落库（submissions.platform 外键指向 platforms 表）
    db.prepare('INSERT INTO problems (platform, problem_key, title) VALUES (?, ?, ?)').run('exampleoj', 'p1', 'T');
    const problemId = (db.prepare('SELECT id FROM problems WHERE platform = ?').get('exampleoj') as { id: number }).id;
    db.prepare(
      'INSERT INTO submissions (user_id, platform, problem_id, external_id, verdict, submitted_at) VALUES (1, ?, ?, ?, ?, ?)',
    ).run('exampleoj', problemId, 'x1', 'AC', '2026-01-01T00:00:00.000Z');

    const removed = uninstallPlugin(db, dataDir, 'example-oj');
    assert.equal(removed.ok, true, removed.error);
    assert.deepEqual(removed.retainedPlatforms, ['exampleoj']);
    // 注册表里没有了，但数据行都还在
    assert.equal(hasPlatform('exampleoj'), false);
    assert.equal((db.prepare('SELECT count(*) c FROM submissions WHERE platform = ?').get('exampleoj') as { c: number }).c, 1);
    assert.equal((db.prepare('SELECT count(*) c FROM problems WHERE platform = ?').get('exampleoj') as { c: number }).c, 1);
    assert.equal((db.prepare('SELECT count(*) c FROM platforms WHERE id = ?').get('exampleoj') as { c: number }).c, 1);

    // 重装 → 平台回到注册表，旧数据立刻能用
    const again = await installFromLocalPath(db, dataDir, src, { acknowledgeLocal: true });
    assert.equal(again.ok, true, again.error);
    await loadPlugin(db, dataDir, listInstalledPlugins(db, dataDir)[0]!);
    assert.ok(getPlatform('exampleoj'));
    assert.equal((db.prepare('SELECT count(*) c FROM submissions WHERE platform = ?').get('exampleoj') as { c: number }).c, 1);
    db.close();
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('升级：已加载的插件覆盖安装后加载的是新代码，不会与自己的旧实例冲突', async () => {
  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    const dataDir = tmpdir();
    const v1 = path.join(dir, 'v1');
    const v2 = path.join(dir, 'v2');
    writePlugin(v1);
    writePlugin(v2, {
      manifest: { version: '1.1.0' },
      code: `export function createPlatform() {
  return {
    adapter: {
      knownIdsFilter: true,
      async fetchUserSubmissions() { return []; },
      problemUrl(p) { return 'https://example-oj.test/v2/' + p.problemKey; },
    },
  };
}`,
    });

    assert.equal((await installFromLocalPath(db, dataDir, v1, { acknowledgeLocal: true })).ok, true);
    assert.ok(await loadPlugin(db, dataDir, listInstalledPlugins(db, dataDir)[0]!));
    assert.equal(getAdapter('exampleoj')!.platform, 'exampleoj');

    // 覆盖安装新版本（前端「本地安装」与官方「重新安装」都走这条路径）
    const upgraded = await installFromLocalPath(db, dataDir, v2, { acknowledgeLocal: true, overwrite: true });
    assert.equal(upgraded.ok, true, upgraded.error);

    const record = listInstalledPlugins(db, dataDir)[0]!;
    assert.equal(record.version, '1.1.0');
    const reloaded = await loadPlugin(db, dataDir, record);
    assert.ok(reloaded, `升级后必须能重新加载，实际错误：${record.lastError ?? ''}`);
    assert.equal(record.lastError, null);
    // 运行的确实是新代码：problemUrl 带上了 v2 标记
    assert.equal(getAdapter('exampleoj')!.problemUrl({ problemKey: 'p1' }), 'https://example-oj.test/v2/p1');
    // 站点限速只登记一份（旧实例的登记已随卸载撤销）
    assert.deepEqual(Object.keys(listRuntimeHostIntervals()).filter((h) => h === 'example-oj.test'), [
      'example-oj.test',
    ]);
    db.close();
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('本地安装：源目录路径含中文也能安装（不依赖 fs.cpSync 的递归复制）', async () => {
  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    const dataDir = tmpdir();
    // 中文目录名：fs.cpSync(recursive) 在 Node v22 / Windows 上遇到非 ASCII 源路径会原生崩溃
    const src = path.join(dir, '下载的插件', '示例 OJ');
    writePlugin(src);
    const res = await installFromLocalPath(db, dataDir, src, { acknowledgeLocal: true });
    assert.equal(res.ok, true, res.error);
    assert.ok(await loadPlugin(db, dataDir, listInstalledPlugins(db, dataDir)[0]!));
    assert.equal(getAdapter('exampleoj')!.problemUrl({ problemKey: 'p1' }), 'https://example-oj.test/problem/p1');
    db.close();
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('停用：撤注册但保留文件与安装记录，重新启用恢复（数据不动）', async () => {
  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    const dataDir = tmpdir();
    const src = path.join(dir, 'src');
    writePlugin(src);
    await installFromLocalPath(db, dataDir, src, { acknowledgeLocal: true });
    const record = listInstalledPlugins(db, dataDir)[0]!;
    await loadPlugin(db, dataDir, record);

    const off = await setPluginActive(db, dataDir, 'example-oj', false);
    assert.equal(off.ok, true);
    assert.equal(hasPlatform('exampleoj'), false);
    assert.equal(listInstalledPlugins(db, dataDir)[0]!.enabled, false);

    const on = await setPluginActive(db, dataDir, 'example-oj', true);
    assert.equal(on.ok, true);
    assert.ok(getPlatform('exampleoj'));
    db.close();
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------- 6. 站点限速 ----------------

test('站点限速：插件声明的域名并入节流表；与已登记域名冲突或低于下限则拒绝', () => {
  const ok = registerHostIntervals({ 'plugin-oj.test': 1500 });
  assert.equal(ok.ok, true, ok.errors.join(';'));
  assert.equal(listRuntimeHostIntervals()['plugin-oj.test'], 1500);

  // 与其它插件已登记的域名冲突 → 拒绝（插件不得改别人的站点节奏）。
  // codeforces.com 由官方插件（测试夹具）声明，加载时已并入运行时覆盖表。
  const conflict = registerHostIntervals({ 'codeforces.com': 100 });
  assert.equal(conflict.ok, false);
  assert.ok(conflict.errors.some((e: string) => e.includes('已被其它插件登记')));

  // 低于安全下限 → 拒绝
  const tooFast = registerHostIntervals({ 'fast-oj.test': 10 });
  assert.equal(tooFast.ok, false);

  unregisterHostIntervals({ 'plugin-oj.test': 1500 });
  assert.equal(listRuntimeHostIntervals()['plugin-oj.test'], undefined);
});

test('站点限速：插件加载时自动登记，卸载时自动撤销', async () => {
  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    const dataDir = tmpdir();
    const src = path.join(dir, 'src');
    writePlugin(src);
    await installFromLocalPath(db, dataDir, src, { acknowledgeLocal: true });
    await loadPlugin(db, dataDir, listInstalledPlugins(db, dataDir)[0]!);
    assert.equal(listRuntimeHostIntervals()['example-oj.test'], 2000);

    await setPluginActive(db, dataDir, 'example-oj', false);
    assert.equal(listRuntimeHostIntervals()['example-oj.test'], undefined);
    db.close();
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------- 7. 接口版本 ----------------

test('接口版本：apiVersion 不匹配的插件拒绝加载并记错误，不影响其它插件', async () => {
  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    const dataDir = tmpdir();
    const src = path.join(dir, 'src');
    writePlugin(src, { manifest: { apiVersion: PLUGIN_API_VERSION + 1 } });
    // 安装时就会被清单校验拦下
    const res = await installFromLocalPath(db, dataDir, src, { acknowledgeLocal: true });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'PLUGIN_MANIFEST_INVALID');
    assert.match(res.error ?? '', /高于本程序支持/);
    db.close();
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------- 8. AI 提供商 / 排期算法（接口分开定义） ----------------

test('AI 提供商插件：注册后可查询，且带上插件来源', async () => {
  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    const dataDir = tmpdir();
    const src = path.join(dir, 'src');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(
      path.join(src, 'plugin.json'),
      JSON.stringify({
        id: 'acme-llm',
        name: 'ACME LLM',
        version: '1.0.0',
        kind: 'ai-provider',
        apiVersion: PLUGIN_API_VERSION,
        main: 'plugin.mjs',
        aiProvider: { id: 'acme', label: 'ACME', openAiCompatible: true, defaultBaseUrl: 'https://acme.test/v1' },
      }),
    );
    fs.writeFileSync(path.join(src, 'plugin.mjs'), 'export function createProvider() { return {}; }');
    const res = await installFromLocalPath(db, dataDir, src, { acknowledgeLocal: true });
    assert.equal(res.ok, true, res.error);
    await loadPlugin(db, dataDir, listInstalledPlugins(db, dataDir)[0]!);
    const providers = listPluginAiProviders();
    assert.equal(providers.length, 1);
    assert.equal(providers[0]!.id, 'acme');
    assert.equal(providers[0]!.pluginId, 'acme-llm');
    db.close();
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('排期算法插件：必须导出纯函数 schedule()；不纯的插件拒绝加载', async () => {
  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    const dataDir = tmpdir();
    const pure = path.join(dir, 'pure');
    fs.mkdirSync(pure, { recursive: true });
    fs.writeFileSync(
      path.join(pure, 'plugin.json'),
      JSON.stringify({
        id: 'sched-pure',
        name: '纯排期',
        version: '1.0.0',
        kind: 'review-scheduler',
        apiVersion: PLUGIN_API_VERSION,
        main: 'plugin.mjs',
        reviewScheduler: { id: 'simple', label: '简单间隔', deterministic: true },
      }),
    );
    fs.writeFileSync(
      path.join(pure, 'plugin.mjs'),
      `export function createScheduler() {
  return { schedule: (input) => ({ dueOn: input.reviewedAt.slice(0, 10), intervalDays: 3 }) };
}`,
    );
    const r1 = await installFromLocalPath(db, dataDir, pure, { acknowledgeLocal: true });
    assert.equal(r1.ok, true, r1.error);
    await loadPlugin(db, dataDir, listInstalledPlugins(db, dataDir)[0]!);
    assert.ok(getReviewScheduler('simple'));
    assert.equal(getReviewScheduler('simple')!.schedule({ state: null, rating: 2, reviewedAt: '2026-01-02T00:00:00.000Z' }).intervalDays, 3);

    // 非纯函数（读时钟）→ 冒烟校验拒绝
    const impure = path.join(dir, 'impure');
    fs.mkdirSync(impure, { recursive: true });
    fs.writeFileSync(
      path.join(impure, 'plugin.json'),
      JSON.stringify({
        id: 'sched-impure',
        name: '不纯排期',
        version: '1.0.0',
        kind: 'review-scheduler',
        apiVersion: PLUGIN_API_VERSION,
        main: 'plugin.mjs',
        reviewScheduler: { id: 'noisy', label: '随机', deterministic: true },
      }),
    );
    fs.writeFileSync(
      path.join(impure, 'plugin.mjs'),
      'export function createScheduler() { return { schedule: () => ({ dueOn: String(Math.random()) }) }; }',
    );
    const r2 = await installFromLocalPath(db, dataDir, impure, { acknowledgeLocal: true });
    assert.equal(r2.ok, true, r2.error);
    const record = listInstalledPlugins(db, dataDir).find((p) => p.id === 'sched-impure')!;
    const loaded = await loadPlugin(db, dataDir, record);
    assert.equal(loaded, null, '非纯函数必须拒绝加载');
    assert.match(record.lastError ?? listInstalledPlugins(db, dataDir).find((p) => p.id === 'sched-impure')!.lastError ?? '', /纯函数/);
    assert.equal(listReviewSchedulers().length, 1);
    db.close();
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------- 9. 官方列表离线可用 ----------------

test('官方列表：在线失败时回退磁盘缓存并标 stale；无缓存时返回空列表而不是抛错', async () => {
  const dataDir = tmpdir();
  try {
    // 无缓存 + 网络失败 → 空列表 + 错误原因（绝不抛出）
    const offline = await fetchOfficialRegistry(dataDir, {
      force: true,
      fetchFn: (async () => {
        throw new Error('network down');
      }) as unknown as typeof fetch,
    });
    assert.deepEqual(offline.plugins, []);
    assert.equal(offline.stale, true);
    assert.match(offline.error ?? '', /network down/);

    // 先成功一次写入缓存，再断网 → 返回缓存内容 + stale
    const good = await fetchOfficialRegistry(dataDir, {
      force: true,
      fetchFn: (async () =>
        Response.json({
          version: 1,
          plugins: [
            { id: 'demo', name: 'Demo', version: '1.0.0', kind: 'platform', apiVersion: 1, downloadUrl: 'https://x.test/a.zip', sha256: 'a'.repeat(64) },
          ],
        })) as unknown as typeof fetch,
    });
    assert.equal(good.plugins.length, 1);

    const cached = await fetchOfficialRegistry(dataDir, {
      force: true,
      fetchFn: (async () => {
        throw new Error('offline again');
      }) as unknown as typeof fetch,
    });
    assert.equal(cached.stale, true);
    assert.equal(cached.plugins.length, 1);
    assert.equal(cached.plugins[0]!.id, 'demo');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---------------- 10. 摘要稳定性 ----------------

test('签名摘要：与文件顺序无关但内容敏感；清单字段顺序不影响摘要', () => {
  const dir = tmpdir();
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'A');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'B');
    const m1 = { id: 'x', name: 'X', platform: { color: '#000000' } };
    const m2 = { platform: { color: '#000000' }, name: 'X', id: 'x' };
    assert.equal(computePluginDigest(dir, m1), computePluginDigest(dir, m2), '清单键顺序不应影响摘要');

    const before = computePluginDigest(dir, m1);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'A2');
    assert.notEqual(computePluginDigest(dir, m1), before, '文件内容变化必须改变摘要');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------- 11. loadAllPlugins 的失败隔离 ----------------

test('loadAllPlugins：坏插件只记错误，不影响其它插件与应用启动', async () => {
  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    const dataDir = tmpdir();
    const good = path.join(dir, 'good');
    writePlugin(good);
    await installFromLocalPath(db, dataDir, good, { acknowledgeLocal: true });

    // 手工塞一个坏插件（清单合法、代码会抛错）
    const bad = path.join(dir, 'bad');
    writePlugin(bad, { code: 'throw new Error("boom");' });
    const badDir = path.join(dataDir, 'plugins', 'bad-plugin');
    fs.rmSync(badDir, { recursive: true, force: true });
    fs.mkdirSync(badDir, { recursive: true });
    // 直接复制 good 的清单，只把代码换成会抛错的（id/平台 id 保持不冲突）
    const goodManifest = JSON.parse(fs.readFileSync(path.join(good, 'plugin.json'), 'utf8'));
    const badManifest = { ...goodManifest, id: 'bad-plugin', name: '坏插件', platform: { ...goodManifest.platform, meta: { ...goodManifest.platform.meta, id: 'exampleoj2' } } };
    fs.writeFileSync(path.join(badDir, 'plugin.json'), JSON.stringify(badManifest));
    fs.writeFileSync(path.join(badDir, 'plugin.mjs'), 'throw new Error("boom");');
    db.prepare(
      'INSERT INTO installed_plugins (id, name, version, kind, api_version, source, enabled) VALUES (?, ?, ?, ?, ?, ?, 1)',
    ).run('bad-plugin', '坏插件', '1.0.0', 'platform', 1, 'local');

    const result = await loadAllPlugins(db, dataDir);
    assert.ok(result.loaded.includes('example-oj'));
    assert.ok(result.failed.some((f) => f.id === 'bad-plugin'));
    assert.ok(hasPlatform('exampleoj'), '好插件照常注册');
    assert.equal(hasPlatform('exampleoj2'), false, '坏插件不注册');
    db.close();
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------- 12. 平台插件的可选钩子必须真的接进平台条目 ----------------

test('平台插件钩子：contestIdOf / contestUrl / userAgentField 由插件提供并生效', async () => {
  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    const dataDir = tmpdir();
    const src = path.join(dir, 'src');
    writePlugin(src, {
      code: `export function createPlatform() {
  return {
    adapter: {
      async fetchUserSubmissions() { return []; },
      problemUrl(p) { return 'https://example-oj.test/problem/' + p.problemKey; },
    },
    participation: { signal: 'joined-list' },
    contestIdOf: (key) => 'c-' + key,
    contestUrl: (id) => 'https://example-oj.test/contest/' + id,
    userAgentField: 'ua',
  };
}`,
    });
    assert.equal((await installFromLocalPath(db, dataDir, src, { acknowledgeLocal: true })).ok, true);
    assert.ok(await loadPlugin(db, dataDir, listInstalledPlugins(db, dataDir)[0]!));
    const entry = getPlatform('exampleoj')!;
    assert.equal(entry.caps.userAgentField, 'ua');
    assert.equal(userAgentFieldOf('exampleoj'), 'ua');
    assert.equal(contestIdOf('exampleoj' as never, 'p1', null), 'c-p1');
    assert.equal(contestUrlOf('exampleoj' as never, 'c-p1'), 'https://example-oj.test/contest/c-p1');
    db.close();
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------- 13. 排期插件：真正接管排期；输出不合法不落库；停用后设置复位 ----------------

/** 写一个排期插件目录（schedule 源码由调用方给出） */
function writeSchedulerPlugin(dir: string, id: string, algoId: string, body: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'plugin.json'),
    JSON.stringify({
      id,
      name: id,
      version: '1.0.0',
      kind: 'review-scheduler',
      apiVersion: PLUGIN_API_VERSION,
      main: 'plugin.mjs',
      reviewScheduler: { id: algoId, label: algoId, deterministic: true },
    }),
  );
  fs.writeFileSync(path.join(dir, 'plugin.mjs'), `export function createScheduler() { return { schedule: ${body} }; }`);
}

test('排期插件：选中的插件算法被读取并用于排期；停用插件后设置复位为阶梯', async () => {
  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    const dataDir = tmpdir();
    const src = path.join(dir, 'sched');
    writeSchedulerPlugin(
      src,
      'sched-fixed',
      'fixed3',
      `(input) => ({ dueOn: '2026-03-10', intervalDays: 3 })`,
    );
    assert.equal((await installFromLocalPath(db, dataDir, src, { acknowledgeLocal: true })).ok, true);
    assert.ok(await loadPlugin(db, dataDir, listInstalledPlugins(db, dataDir)[0]!));

    saveReviewScheduler(db, { scheduler: 'fixed3' });
    // 读取时必须保留插件算法 id（曾经非 fsrs 一律被归一成 ladder，插件从未接管过排期）
    assert.equal(readReviewScheduler(db).scheduler, 'fixed3');

    const schedule = scheduleNextReview(
      db,
      1,
      { id: 1, problemId: 1, platform: 'exampleoj', problemKey: 'p1', stage: 1, stability: null, difficulty: null, lastReviewedAt: null },
      'ok',
      '2026-03-01',
    );
    assert.equal(schedule.scheduler, 'fixed3');
    assert.equal(schedule.nextDueOn, '2026-03-10');
    assert.equal(schedule.intervalDays, 3);

    // 停用插件：设置不再指向一个不存在的算法
    assert.equal((await setPluginActive(db, dataDir, 'sched-fixed', false)).ok, true);
    assert.equal(readReviewScheduler(db).scheduler, 'ladder');
    db.close();
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('排期插件：返回不合法的排期（dueOn 不是日期）时回退内置算法，不把脏值写进排期', async () => {
  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    const dataDir = tmpdir();
    const src = path.join(dir, 'sched');
    // 通过加载时的冒烟（输出形状合法），但遇到特定输入会给出坏结果
    writeSchedulerPlugin(
      src,
      'sched-flaky',
      'flaky',
      `(input) => input.rating === 1 ? { dueOn: 'not-a-date', intervalDays: 'x' } : { dueOn: '2026-03-10', intervalDays: 3 }`,
    );
    assert.equal((await installFromLocalPath(db, dataDir, src, { acknowledgeLocal: true })).ok, true);
    assert.ok(await loadPlugin(db, dataDir, listInstalledPlugins(db, dataDir)[0]!));
    saveReviewScheduler(db, { scheduler: 'flaky' });

    const item = { id: 1, problemId: 1, platform: 'exampleoj', problemKey: 'p1', stage: 1, stability: null, difficulty: null, lastReviewedAt: null };
    const schedule = scheduleNextReview(db, 1, item, 'hard', '2026-03-01');
    // 'hard' 评分 → 插件给出坏结果 → 回退：仍是可写入的真实日期与数字
    assert.equal(schedule.scheduler, 'ladder');
    assert.equal(Number.isFinite(schedule.intervalDays), true);
    assert.match(schedule.nextDueOn, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(listInstalledPlugins(db, dataDir)[0]!.lastError ?? '', /SCHEDULER_BAD_OUTPUT/);
    db.close();
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------- 14. 签名文件损坏 = 验签失败（不是「未签名」） ----------------

test('签名：signature.json 存在但无法解析时判为 invalid，本地安装也拒绝', async () => {
  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    const dataDir = tmpdir();
    const src = path.join(dir, 'src');
    writePlugin(src);
    fs.writeFileSync(path.join(src, 'signature.json'), '{"keyId": "abc", "value": "o');
    assert.equal(verifyPluginSignature(src, { id: 'example-oj' }).status, 'invalid');
    const res = await installFromLocalPath(db, dataDir, src, { acknowledgeLocal: true });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'PLUGIN_SIGNATURE_INVALID');
    db.close();
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------- 15. zip 包：单个超大条目在解压途中就被拦下 ----------------

test('zip 安装：正常包可以安装；单个条目解压后超过体积上限 → 拒绝安装', async () => {
  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    const dataDir = tmpdir();

    // 正常 zip（带一层顶层目录，模拟压缩软件打包的结果）：本地安装走目录安装的同一流程
    const src = path.join(dir, 'src');
    writePlugin(src);
    const good = new JSZip();
    for (const f of fs.readdirSync(src)) good.file(`example-oj/${f}`, fs.readFileSync(path.join(src, f)));
    const zipPath = path.join(dir, 'example-oj.zip');
    fs.writeFileSync(zipPath, await good.generateAsync({ type: 'nodebuffer' }));
    const installed = await installFromLocalPath(db, dataDir, zipPath, { acknowledgeLocal: true });
    assert.equal(installed.ok, true, installed.error);
    assert.ok(await loadPlugin(db, dataDir, listInstalledPlugins(db, dataDir)[0]!));

    // 65MB 的零（压缩后极小）：解压总量越过 64MB 上限（在验签之前就被拦下）
    const bomb = new JSZip();
    bomb.file('plugin.json', '{}');
    bomb.file('big.bin', Buffer.alloc(65 * 1024 * 1024));
    const bombPath = path.join(dir, 'bomb.zip');
    fs.writeFileSync(bombPath, await bomb.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
    const res = await installFromLocalPath(db, dataDir, bombPath, { acknowledgeLocal: true });
    assert.equal(res.ok, false);
    assert.match(res.error ?? '', /体积上限/);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------- 16. 第三方链接安装：来源不受限，但必须确认风险自负 ----------------

test('第三方链接安装：未确认风险不下载；确认后可装并标记为第三方来源', async () => {
  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    const dataDir = tmpdir();
    const src = path.join(dir, 'src');
    writePlugin(src);
    const zip = new JSZip();
    for (const f of fs.readdirSync(src)) zip.file(`example-oj/${f}`, fs.readFileSync(path.join(src, f)));
    const buf = await zip.generateAsync({ type: 'nodebuffer' });
    // Response 的正文类型要求底层是 ArrayBuffer（JSZip 返回的是 Buffer<ArrayBufferLike>）
    const body = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
    let hits = 0;
    const fetchFn = (async () => {
      hits += 1;
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;

    // 没确认 → 拒绝，且根本不去下载
    const refused = await installFromUrl(db, dataDir, 'https://plugins.example/example-oj.zip', { fetchFn });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, RISK_CONFIRM_REQUIRED);
    assert.equal(hits, 0, '未确认风险时不应发起下载');

    const res = await installFromUrl(db, dataDir, 'https://plugins.example/example-oj.zip', {
      acknowledgeRisk: true,
      fetchFn,
    });
    assert.equal(res.ok, true, res.error);
    assert.equal(listInstalledPlugins(db, dataDir)[0]!.source, 'third-party');
    assert.ok(await loadPlugin(db, dataDir, listInstalledPlugins(db, dataDir)[0]!));
    assert.ok(getPlatform('exampleoj'));
    db.close();
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('第三方链接安装：本机 / 内网地址、非 http 协议、超限的包都被拒绝', async () => {
  const dir = tmpdir();
  try {
    const db = createDb(':memory:');
    let hits = 0;
    const big = new ArrayBuffer(65 * 1024 * 1024);
    const fetchFn = (async () => {
      hits += 1;
      return new Response(big, { status: 200 });
    }) as unknown as typeof fetch;

    for (const bad of [
      'http://127.0.0.1:8080/a.zip',
      'http://localhost/a.zip',
      'http://192.168.1.1/router.zip',
      'http://10.0.0.2/a.zip',
      'http://[::1]/a.zip',
      'ftp://plugins.example/a.zip',
      'not a url',
    ]) {
      const r = await installFromUrl(db, dir, bad, { acknowledgeRisk: true, fetchFn });
      assert.equal(r.ok, false, `应拒绝 ${bad}`);
      assert.equal(r.code, 'PLUGIN_URL_INVALID', `应判为链接非法 ${bad}`);
    }
    assert.equal(hits, 0, '非法链接不应发起下载');

    const tooLarge = await installFromUrl(db, dir, 'https://plugins.example/big.zip', {
      acknowledgeRisk: true,
      fetchFn,
    });
    assert.equal(tooLarge.ok, false);
    assert.equal(tooLarge.code, 'PLUGIN_TOO_LARGE');
    db.close();
  } finally {
    cleanup();
  }
});
