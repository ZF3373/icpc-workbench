/**
 * 示例插件互操作自检：把 docs/examples/plugins/example-oj 真装进一个内存库并加载，
 * 验证「发布出去的示例」与主程序的接口是对得上的（防止示例随接口演进而腐烂）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDb } from '../src/db/index.ts';
import { installFromLocalPath, listInstalledPlugins, loadPlugin } from '../src/plugins/index.ts';
import { getPlatform, unregisterPlatform } from '../src/platform/index.ts';
import { unregisterHostIntervals } from '../src/net/hostThrottle.ts';
import { __resetPluginRuntime } from '../src/plugins/index.ts';
import { getAdapter } from '../src/adapters/registry.ts';

const exampleDir = path.resolve(import.meta.dirname, '..', '..', 'docs', 'examples', 'plugins', 'example-oj');

assert.ok(fs.existsSync(path.join(exampleDir, 'plugin.json')), '示例插件目录缺失: ' + exampleDir);

const db = createDb(':memory:');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'icpc-example-plugin-'));
try {
  const res = await installFromLocalPath(db, dataDir, exampleDir, { acknowledgeLocal: true });
  assert.equal(res.ok, true, res.error);
  await loadPlugin(db, dataDir, listInstalledPlugins(db, dataDir)[0]!);

  const entry = getPlatform('exampleoj');
  assert.ok(entry, '示例插件的平台应已注册');
  assert.equal(entry.origin.kind, 'plugin');
  assert.equal(entry.color, '#ff8800');
  assert.equal(entry.hosts['example-oj.test'], 2000);
  assert.equal(entry.autoContinueDelayMs, 60000);
  assert.ok(entry.caps.credentialFields?.length, '示例插件应声明凭据字段');
  assert.equal(entry.meta.name, 'Example OJ');
  const adapter = getAdapter('exampleoj');
  assert.ok(adapter, '示例插件的适配器应已注册');
  assert.equal(adapter.problemUrl({ problemKey: '1001' }), 'https://example-oj.test/problem/1001');
  console.log('示例插件加载通过：平台', entry.meta.id, '颜色', entry.color);
} finally {
  // 清理运行期注册：同进程跑多个测试文件时，残留的 exampleoj 会让别的用例撞「平台 id 冲突」
  __resetPluginRuntime();
  unregisterPlatform('exampleoj');
  unregisterHostIntervals({ 'example-oj.test': 2000 });
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
