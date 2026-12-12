/**
 * 一次性核对：按官方索引从线上 Release 下载 luogu 1.0.1 并装进临时库，验证验签与平台注册。
 * 不进仓库测试集合（需要联网）：node --import tsx 手动跑。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDb } from '../src/db/index.ts';
import { installFromZipBuffer } from '../src/plugins/installer.ts';
import { listInstalledPlugins } from '../src/plugins/store.ts';
import { listPlatformDescriptors } from '../src/platform/index.ts';

const idx = (await (await fetch('https://zf3373.github.io/ICPCWorkbench-plugins/index.json', { cache: 'no-store' })).json()) as {
  plugins: Array<{ id: string; version: string; downloadUrl: string; sha256: string }>;
};
const entry = idx.plugins.find((p) => p.id === 'icpc-oj-luogu')!;
const res = await fetch(entry.downloadUrl, { redirect: 'follow' });
const buf = Buffer.from(await res.arrayBuffer());
const sha = (await import('node:crypto')).createHash('sha256').update(buf).digest('hex');
console.log(`下载 ${entry.id} v${entry.version}：${res.status} ${buf.length}B sha匹配=${sha === entry.sha256}`);

const db = createDb(':memory:');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'icpc-online-install-'));
const inst = await installFromZipBuffer(db, dataDir, buf, { overwrite: false });
console.log('安装结果：', inst.ok, inst.error ?? '', inst.plugin ?? '');
console.log('已安装：', listInstalledPlugins(db, dataDir).map((p) => `${p.id}@${p.version}`).join(', '));
const rec = listInstalledPlugins(db, dataDir).find((p) => p.id === 'icpc-oj-luogu')!;
await import('../src/plugins/index.ts').then(async (m) => {
  const loaded = await m.loadPlugin(db, dataDir, rec);
  console.log('加载：', loaded !== null);
});
console.log('平台注册表：', listPlatformDescriptors().map((p) => p.id).join(', '));
db.close();
fs.rmSync(dataDir, { recursive: true, force: true });
