/**
 * 随应用附带的官方插件（首启自动安装）与「插件停用后平台仍可见」。
 *
 * 两条要求都来自同一个用户痛点：主程序不再内置任何 OJ 之后，用户升级上来如果看不到平台，
 * 第一反应是「软件坏了」。因此：
 * 1. 安装包里附一份已签名的官方插件，首启自动装好（尊重卸载：卸载过的不自动装回）；
 * 2. 插件被停用时，平台仍出现在**数据筛选**里（标注「插件已停用」），而不是整条消失。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listenForTest } from './test-listen.ts';
import { createDb } from '../src/db/index.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { settingsRoutes } from '../src/routes/settings.ts';
import {
  bundledPluginsDir,
  listBundledPlugins,
  readBundledIndex,
  seedBundledPlugins,
} from '../src/plugins/bundled.ts';
import { listInstalledPlugins, setPluginEnabled, uninstallPlugin, installFromLocalPath, loadPlugin, unloadPlugin } from '../src/plugins/index.ts';
import { getPlatform, registerPlatform, unregisterPlatform } from '../src/platform/index.ts';
import { insertNormalized } from '../src/import/importService.ts';
import { syncPlatform } from '../src/adapters/sync.ts';
import { popJob, resolveJob, resetAgentForTests } from '../src/adapters/qojAgent.ts';
import { registerHostIntervals, unregisterHostIntervals } from '../src/net/hostThrottle.ts';

const repoServer = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLED_DIR = path.join(repoServer, 'assets', 'bundled-plugins');

function tmpData(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'icpc-bundled-test-'));
}

test('随包 VJudge 插件：详情错行时独立保留，增量补抓成功后仅留原站提交', async () => {
  const db = createDb(':memory:');
  const dataDir = tmpData();
  const previous = getPlatform('vjudge');
  const pluginId = 'icpc-oj-vjudge';
  const runId = 8500095;
  const at = Date.UTC(2026, 11, 4, 12);
  let lookups = 0;
  // 以本地响应驱动实际插件和同步入口，模拟重试时 VJudge 列表已翻不到旧行。
  popJob('vjudge');
  const timer = setInterval(() => {
    const job = popJob('vjudge');
    if (!job) return;
    const body = job.url.includes('/status/data')
      ? { data: lookups ? [] : [
          { runId, time: at, oj: '洛谷', probNum: 'P1908', status: 'Accepted', processing: false, userName: 'forwarder' },
        ] }
      : { runId: ++lookups === 1 ? runId + 1 : runId, remoteRunId: '987654' };
    resolveJob(job.id, 200, JSON.stringify(body));
  }, 5);
  try {
    unregisterPlatform('vjudge');
    if (previous) unregisterHostIntervals(previous.hosts);
    const install = await seedBundledPlugins(db, dataDir, { dir: BUNDLED_DIR, only: new Set([pluginId]) });
    assert.deepEqual(install.failed, []);
    const record = listInstalledPlugins(db, dataDir).find((p) => p.id === pluginId)!;
    assert.ok(await loadPlugin(db, dataDir, record));
    insertNormalized(db, 1, [{
      externalId: '987654', submittedAt: new Date(at).toISOString(), verdict: 'AC',
      problem: { platform: 'luogu', problemKey: 'P1908', title: 'P1908', tags: [] },
    }], { account: 'native' });
    for (const attempts of [2, 1, 1]) {
      const result = await syncPlatform(db, 'vjudge', 'forwarder');
      assert.deepEqual(result.errors, []);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM submissions').get()?.n, attempts);
    }
    assert.equal(lookups, 2);
    assert.equal(db.prepare('SELECT account FROM submissions').get()?.account, 'native');
  } finally {
    clearInterval(timer);
    resetAgentForTests();
    unloadPlugin(pluginId);
    if (previous) {
      registerPlatform(previous);
      registerHostIntervals(previous.hosts);
    }
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('随应用附带的插件清单：12 个官方 OJ + 1 个功能插件，包与 sha256 都在位', () => {
  const index = readBundledIndex(BUNDLED_DIR);
  assert.equal(index.length, 13, `应有 13 个随应用插件，实际 ${index.length}`);
  const ids = index.map((p) => p.id).sort();
  assert.deepEqual(ids, [
    'icpc-feature-virtual-contest',
    'icpc-oj-atcoder',
    'icpc-oj-codeforces',
    'icpc-oj-daimayuan',
    'icpc-oj-dashoj',
    'icpc-oj-jisuanke',
    'icpc-oj-leetcode',
    'icpc-oj-luogu',
    'icpc-oj-nowcoder',
    'icpc-oj-pta',
    'icpc-oj-qoj',
    'icpc-oj-shumeng',
    'icpc-oj-vjudge',
  ]);
  for (const p of index) {
    assert.ok(fs.existsSync(path.join(BUNDLED_DIR, p.file)), `${p.file} 应随包分发`);
    assert.match(p.sha256, /^[0-9a-f]{64}$/, `${p.id} 清单里应有 sha256`);
    assert.ok(p.size > 0);
    assert.ok(
      p.kind !== undefined && ['platform', 'feature', 'ai-provider', 'review-scheduler'].includes(p.kind),
      `${p.id} 清单里应有合法的插件类型`,
    );
  }
});

test('首启播种：13 个插件一次装好（验签通过），再跑一次全部跳过', async () => {
  const db = createDb(':memory:');
  const dataDir = tmpData();
  try {
    const first = await seedBundledPlugins(db, dataDir, { dir: BUNDLED_DIR });
    assert.deepEqual(first.failed, [], `不应有安装失败: ${JSON.stringify(first.failed)}`);
    assert.equal(first.installed.length, 13);
    assert.equal(listInstalledPlugins(db, dataDir).length, 13);

    // 幂等：第二次全部已在位 → 不动任何文件
    const second = await seedBundledPlugins(db, dataDir, { dir: BUNDLED_DIR });
    assert.deepEqual(second.installed, []);
    assert.equal(second.skipped.length, 13);
  } finally {
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('尊重卸载：用户卸载过的插件不会被下次启动自动装回，只有显式恢复才装', async () => {
  const db = createDb(':memory:');
  const dataDir = tmpData();
  try {
    await seedBundledPlugins(db, dataDir, { dir: BUNDLED_DIR });
    const removed = uninstallPlugin(db, dataDir, 'icpc-oj-luogu');
    assert.equal(removed.ok, true);
    assert.ok(!listInstalledPlugins(db, dataDir).some((p) => p.id === 'icpc-oj-luogu'));

    // 下次启动：不装回
    const restart = await seedBundledPlugins(db, dataDir, { dir: BUNDLED_DIR });
    assert.deepEqual(restart.installed, []);
    assert.ok(restart.skipped.some((s) => s.id === 'icpc-oj-luogu' && /卸载/.test(s.reason)));
    assert.ok(!listInstalledPlugins(db, dataDir).some((p) => p.id === 'icpc-oj-luogu'));

    // 插件页「恢复」：只补缺失的那个
    const restore = await seedBundledPlugins(db, dataDir, {
      dir: BUNDLED_DIR,
      only: new Set(['icpc-oj-luogu']),
      force: true,
    });
    assert.deepEqual(restore.installed, ['icpc-oj-luogu']);

    // 状态视图：previouslyInstalled 让界面能区分「从没装过」与「你卸载过」
    const status = listBundledPlugins(db, dataDir, BUNDLED_DIR);
    assert.equal(status.length, 13);
    const luogu = status.find((p) => p.id === 'icpc-oj-luogu')!;
    assert.equal(luogu.installed, true);
    assert.equal(luogu.previouslyInstalled, true);
  } finally {
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('插件停用后，平台仍出现在平台目录里并标注「插件已停用」', async () => {
  const db = createDb(':memory:');
  const dataDir = tmpData();
  const pluginSrc = tmpData();
  const config = { ...DEFAULT_CONFIG, dataDir };
  try {
    // 造一个不在夹具注册表里的平台插件（生产环境里「插件停用 → 平台不在注册表」正是这种情形）
    const manifest = {
      id: 'demo-plugin',
      name: '示例插件',
      version: '1.0.0',
      kind: 'platform',
      apiVersion: 1,
      main: 'plugin.mjs',
      platform: {
        meta: {
          id: 'demooj',
          name: '示例OJ',
          nameEn: 'DemoOJ',
          hasOfficialApi: false,
          homepage: 'https://demooj.test',
          sync: 'cookie',
          hasBank: false,
          difficultyScale: 'none',
          syncSources: ['none'],
        },
        color: '#123456',
        hosts: { 'demooj.test': 2000 },
        autoContinueDelayMs: 60000,
      },
    };
    fs.writeFileSync(path.join(pluginSrc, 'plugin.json'), JSON.stringify(manifest));
    fs.writeFileSync(
      path.join(pluginSrc, 'plugin.mjs'),
      'export function createPlatform() { return {}; }\n',
    );
    const inst = await installFromLocalPath(db, dataDir, pluginSrc, { acknowledgeLocal: true });
    assert.equal(inst.ok, true, inst.error);
    // 停用（不加载它：库里的 enabled=0 足以让 /platforms 走「已安装但停用」分支）
    setPluginEnabled(db, 'demo-plugin', false);

    const app = express();
    app.use(express.json());
    app.use('/api/settings', settingsRoutes(db, config));
    const srv = await listenForTest(app);
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/settings`;
    try {
      const res = await fetch(`${base}/platforms`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        platforms: Array<{ id: string; enabled: boolean; pluginDisabled: boolean; name: string }>;
      };
      const demo = body.platforms.find((p) => p.id === 'demooj');
      assert.ok(demo, '停用插件的平台不能整条消失（否则用户以为平台和数据都没了）');
      assert.equal(demo!.pluginDisabled, true);
      assert.equal(demo!.enabled, false);
      // 名称仍来自插件清单，界面不会显示成一个裸 id
      assert.equal(demo!.name, '示例OJ');
    } finally {
      srv.close();
    }
  } finally {
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(pluginSrc, { recursive: true, force: true });
  }
});

test('随包版本更高时升级（保留数据与用户的停用选择），更低时不动', async () => {
  const db = createDb(':memory:');
  const dataDir = tmpData();
  const dir = tmpData();
  try {
    await seedBundledPlugins(db, dataDir, { dir: BUNDLED_DIR });
    // 用户主动停用了洛谷插件：升级不能把它偷偷改回启用
    setPluginEnabled(db, 'icpc-oj-luogu', false);

    // 造一份「随包里的洛谷更新到 1.0.5」的清单（包内容仍用仓库里那份真实签名包）
    const entry = readBundledIndex(BUNDLED_DIR).find((p) => p.id === 'icpc-oj-luogu')!;
    const zip = fs.readFileSync(path.join(BUNDLED_DIR, entry.file));
    fs.writeFileSync(path.join(dir, 'luogu.zip'), zip);
    const writeIndex = (version: string): void => {
      fs.writeFileSync(
        path.join(dir, 'index.json'),
        JSON.stringify({
          version: 1,
          plugins: [
            {
              id: entry.id,
              name: entry.name,
              version,
              file: 'luogu.zip',
              sha256: crypto.createHash('sha256').update(zip).digest('hex'),
              size: zip.length,
            },
          ],
        }),
      );
    };

    writeIndex('9.9.9');
    const up = await seedBundledPlugins(db, dataDir, { dir });
    assert.deepEqual(up.failed, []);
    assert.deepEqual(up.upgraded.map((u) => [u.id, u.from, u.to]), [
      ['icpc-oj-luogu', entry.version, '9.9.9'],
    ]);
    // 升级不是「新装」，不能让它出现在 installed 里
    assert.deepEqual(up.installed, []);
    const after = listInstalledPlugins(db, dataDir).find((p) => p.id === 'icpc-oj-luogu')!;
    assert.ok(after, '升级后插件仍应在位');
    assert.equal(after.enabled, false, '升级不能覆盖用户的停用选择');

    // 随包更旧：不降级、不覆盖
    writeIndex('0.9.0');
    const down = await seedBundledPlugins(db, dataDir, { dir });
    assert.deepEqual(down.upgraded, []);
    assert.ok(down.skipped.some((s) => s.id === 'icpc-oj-luogu' && /已安装/.test(s.reason)));
  } finally {
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('随应用插件目录缺失时不报错（开发仓库没跑 --bundle 也能启动）', async () => {
  assert.equal(readBundledIndex(path.join(os.tmpdir(), 'no-such-bundled-dir')).length, 0);
  const db = createDb(':memory:');
  const dataDir = tmpData();
  try {
    const r = await seedBundledPlugins(db, dataDir, {
      dir: path.join(os.tmpdir(), 'no-such-bundled-dir'),
    });
    assert.deepEqual(r.installed, []);
    assert.deepEqual(r.failed, []);
    assert.equal(bundledPluginsDir(), path.join(repoServer, 'assets', 'bundled-plugins'));
  } finally {
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
