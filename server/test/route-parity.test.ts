import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 启动副作用守卫：boot.ts 是唯一装配源。
 *
 * 历史：index.ts（tsx 开发）与 sea.ts（SEA 打包 / Docker）各写一遍启动副作用，
 * sea.ts 曾漏掉其中 4 项——applyPendingRestore（恢复点重启生效）、maybeDailyBackup
 * （每日自动备份）、configureSyncScheduler（截断同步的后台续拉）、
 * setRequestIntervalScale（限速倍率下发）——开发模式一切正常、打包版静默失效。
 *
 * 现在两个入口都只调 bootData / loadPluginsBeforeServe / rebuildKnowledgeIndex，
 * 副作用清单只有 boot.ts 一份。本测试锁定：
 * 1. boot.ts 里确实按序调用全部「启动即生效」副作用；
 * 2. index.ts / sea.ts 都调用这四个函数；
 * 3. 平台行播种晚于插件加载、随应用插件先装后载（boot.ts 内部顺序）。
 */
const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

const STARTUP_CALLS = [
  'applyPendingRestore(',
  'seedBuiltinBank(',
  'migratePlatformCookieToAccounts(',
  'configureSyncScheduler(',
  'setRequestIntervalScale(',
  'initKnowledgeStore(',
  'maybeDailyBackup(',
  'purgeAiAnnotations(',
  'loadAnnotationsIntoDb(',
];

test('boot.ts 按序执行全部启动副作用', () => {
  const src = fs.readFileSync(path.join(srcDir, 'boot.ts'), 'utf8');
  const order = callOrder(src);
  for (const { call, at } of order) {
    assert.ok(at >= 0, `boot.ts: ${call} 只在注释里出现（或已删除）——启动副作用实际未执行`);
  }
  for (let i = 1; i < order.length; i += 1) {
    assert.ok(
      order[i]!.at > order[i - 1]!.at,
      `boot.ts: 启动顺序错位——${order[i - 1]!.call} 必须早于 ${order[i]!.call}`,
    );
  }
});

test('index.ts 与 sea.ts 都调用 bootData / loadPluginsBeforeServe / rebuildKnowledgeIndex', () => {
  for (const file of ['index.ts', 'sea.ts']) {
    const src = fs.readFileSync(path.join(srcDir, file), 'utf8');
    for (const call of ['bootData(', 'loadPluginsBeforeServe(', 'rebuildKnowledgeIndex(']) {
      assert.ok(src.includes(call), `${file} 未调用 ${call}`);
    }
  }
});

test('boot.ts：平台行播种晚于插件加载，随应用插件先装后载', () => {
  const src = fs.readFileSync(path.join(srcDir, 'boot.ts'), 'utf8');
  const loadAt = src.indexOf('loadAllPlugins(');
  const seedAt = src.indexOf('seedRuntimePlatforms(');
  const bundledAt = src.indexOf('seedBundledPlugins(');
  assert.ok(loadAt >= 0, 'boot.ts: 未加载插件（loadAllPlugins）');
  assert.ok(seedAt >= 0, 'boot.ts: 未播种平台行（seedRuntimePlatforms）——同步写库会撞外键');
  assert.ok(seedAt > loadAt, 'boot.ts: seedRuntimePlatforms 必须晚于 loadAllPlugins');
  // 随应用附带的官方插件必须先装上再加载：升级上来的用户正是在这一步拿到全部 OJ 平台
  assert.ok(bundledAt >= 0, 'boot.ts: 未安装随应用插件（seedBundledPlugins）——升级后平台会凭空消失');
  assert.ok(bundledAt < loadAt, 'boot.ts: seedBundledPlugins 必须早于 loadAllPlugins');
});

/**
 * 顺序断言按出现位置单调递增；注释里的调用用「行首去注释后匹配」剔除——
 * 只查「有没有出现」时，把调用挪到错误位置（甚至注释掉整行）都能通过。
 */
function callOrder(src: string): Array<{ call: string; at: number }> {
  const order: Array<{ call: string; at: number }> = [];
  for (const call of STARTUP_CALLS) {
    // 逐行扫描并跳过注释行（`//` 或 `*` 起头），避免「注释里的调用」被当成真实调用
    let at = -1;
    let offset = 0;
    for (const line of src.split('\n')) {
      const trimmed = line.trimStart();
      const isComment = trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
      if (!isComment && line.includes(call)) {
        at = offset + line.indexOf(call);
        break;
      }
      offset += line.length + 1;
    }
    order.push({ call, at });
  }
  return order;
}
