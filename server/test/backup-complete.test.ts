import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import express from 'express';
import type { AddressInfo } from 'node:net';
import JSZip from 'jszip';
import { createDb } from '../src/db/index.ts';
import { createBackup, applyPendingRestore, requestRestore, importBackupPackage, listBackups } from '../src/backup.ts';
import { exportBackupZip } from '../src/backupSnapshot.ts';
import { recoverInterruptedRestore } from '../src/backupRestore.ts';
import { backupsRoutes } from '../src/routes/backups.ts';
import { importRoutes } from '../src/routes/import.ts';
import { listenForTest } from './test-listen.ts';

function fixture(t: import('node:test').TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icpc-full-backup-'));
  const dbPath = path.join(dir, 'main.db');
  const db = createDb(dbPath);
  t.after(() => { try { db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  const annotations = path.join(dir, 'knowledge', 'annotations.jsonl');
  const image = path.join(dir, 'uploads', 'sample.png');
  const seedFiles = () => {
    fs.mkdirSync(path.dirname(annotations), { recursive: true });
    fs.mkdirSync(path.dirname(image), { recursive: true });
    fs.writeFileSync(annotations, '{"original":true}\n');
    fs.writeFileSync(image, 'original-image');
  };
  return { dir, dbPath, db, annotations, image, seedFiles };
}

test('完整恢复点同时回滚数据库、知识点源文件和图片，并移除较晚新增图片', t => {
  const f = fixture(t);
  f.seedFiles();
  f.db.prepare("INSERT INTO settings VALUES ('phase', 'before')").run();
  const backup = createBackup(f.db, 'manual');
  assert.equal(listBackups(f.db)[0].complete, true);
  f.db.prepare("UPDATE settings SET value = 'after' WHERE key = 'phase'").run();
  fs.writeFileSync(f.annotations, 'new-annotations');
  fs.writeFileSync(f.image, 'new-image');
  fs.writeFileSync(path.join(f.dir, 'uploads', 'later.png'), 'later');
  requestRestore(f.db, backup.file);
  f.db.close();
  assert.equal(applyPendingRestore(f.dbPath), backup.file);
  const restored = createDb(f.dbPath);
  try { assert.equal(restored.prepare("SELECT value FROM settings WHERE key = 'phase'").get()!.value, 'before'); }
  finally { restored.close(); }
  assert.equal(fs.readFileSync(f.annotations, 'utf8'), '{"original":true}\n');
  assert.equal(fs.readFileSync(f.image, 'utf8'), 'original-image');
  assert.equal(fs.existsSync(path.join(f.dir, 'uploads', 'later.png')), false);
  assert.equal(fs.existsSync(path.join(f.dir, 'restore-transaction.json')), false);
});

test('备份时附件不存在的状态也准确恢复，不保留后来出现的图片和标注', t => {
  const f = fixture(t);
  const backup = createBackup(f.db, 'manual');
  f.seedFiles();
  requestRestore(f.db, backup.file);
  f.db.close();
  assert.equal(applyPendingRestore(f.dbPath), backup.file);
  assert.equal(fs.existsSync(f.annotations), false);
  assert.equal(fs.existsSync(path.join(f.dir, 'uploads')), false);
});

test('配套文件快照失败则恢复点整体失败，列表中没有伪成功项', t => {
  const f = fixture(t);
  f.seedFiles();
  const original = fs.copyFileSync;
  const injected = t.mock.method(fs, 'copyFileSync', (...args: Parameters<typeof fs.copyFileSync>) => {
    if (String(args[0]) === f.image) throw new Error('injected snapshot failure');
    return original(...args);
  });
  assert.throws(() => createBackup(f.db, 'manual'), /injected snapshot failure/);
  injected.mock.restore();
  assert.equal(listBackups(f.db).length, 0);
  assert.deepEqual(fs.readdirSync(path.join(f.dir, 'backups')), []);
});

test('恢复途中图片落位失败时数据库与标注均回滚，标记保留且下次可重试', t => {
  const f = fixture(t);
  f.seedFiles();
  f.db.prepare("INSERT INTO settings VALUES ('phase', 'before')").run();
  const backup = createBackup(f.db, 'manual');
  f.db.prepare("UPDATE settings SET value = 'after' WHERE key = 'phase'").run();
  fs.writeFileSync(f.annotations, 'after-annotations');
  fs.writeFileSync(f.image, 'after-image');
  requestRestore(f.db, backup.file);
  f.db.close();
  const original = fs.renameSync;
  let failed = false;
  const injected = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof fs.renameSync>) => {
    if (!failed && String(args[0]).includes(`${path.sep}next${path.sep}`) && String(args[1]) === path.join(f.dir, 'uploads')) {
      failed = true;
      throw new Error('injected image install failure');
    }
    return original(...args);
  });
  assert.equal(applyPendingRestore(f.dbPath), null);
  injected.mock.restore();
  assert.equal(failed, true);
  assert.equal(fs.existsSync(path.join(f.dir, 'restore-pending.json')), true);
  assert.equal(fs.readFileSync(f.annotations, 'utf8'), 'after-annotations');
  assert.equal(fs.readFileSync(f.image, 'utf8'), 'after-image');
  const current = createDb(f.dbPath);
  try { assert.equal(current.prepare("SELECT value FROM settings WHERE key = 'phase'").get()!.value, 'after'); }
  finally { current.close(); }
  assert.equal(applyPendingRestore(f.dbPath), backup.file);
  assert.equal(fs.readFileSync(f.image, 'utf8'), 'original-image');
});

test('恢复后清理失败不会把已提交的数据重新回滚，后续启动可完成清理', t => {
  const f = fixture(t);
  const backup = createBackup(f.db, 'manual');
  f.db.prepare("INSERT INTO settings VALUES ('after', 'latest')").run();
  requestRestore(f.db, backup.file);
  f.db.close();
  const original = fs.rmSync;
  const injected = t.mock.method(fs, 'rmSync', (...args: Parameters<typeof fs.rmSync>) => {
    if (String(args[0]) === path.join(f.dir, 'restore-pending.json')) throw new Error('injected marker cleanup failure');
    return original(...args);
  });
  assert.throws(() => applyPendingRestore(f.dbPath), /injected marker cleanup failure/);
  injected.mock.restore();
  // Committed journal proves the state is complete; this only finishes cleanup.
  recoverInterruptedRestore(f.dbPath, path.join(f.dir, 'restore-pending.json'));
  const restored = createDb(f.dbPath);
  try { assert.equal(restored.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'after'").get()!.n, 0); }
  finally { restored.close(); }
  assert.equal(fs.existsSync(path.join(f.dir, 'restore-pending.json')), false);
});

test('恢复点伴生文件损坏时保留当前数据库与待恢复标记，不静默使用混合快照', t => {
  const f = fixture(t);
  f.seedFiles();
  const backup = createBackup(f.db, 'manual');
  f.db.prepare("INSERT INTO settings VALUES ('after', 'latest')").run();
  fs.writeFileSync(path.join(f.dir, 'backups', backup.file.replace(/\.db$/, '.snapshot'), 'uploads', 'sample.png'), 'corrupted');
  requestRestore(f.db, backup.file);
  f.db.close();
  assert.equal(applyPendingRestore(f.dbPath), null);
  const current = createDb(f.dbPath);
  try { assert.equal(current.prepare("SELECT value FROM settings WHERE key = 'after'").get()!.value, 'latest'); }
  finally { current.close(); }
  assert.equal(fs.existsSync(path.join(f.dir, 'restore-pending.json')), true);
  assert.equal(fs.readFileSync(f.image, 'utf8'), 'original-image');
});

test('完整恢复点的配套目录丢失不能静默当作旧数据库备份', t => {
  const f = fixture(t);
  const backup = createBackup(f.db, 'manual');
  f.db.prepare("INSERT INTO settings VALUES ('after', 'latest')").run();
  fs.rmSync(path.join(f.dir, 'backups', backup.file.replace(/\.db$/, '.snapshot')), { recursive: true, force: true });
  requestRestore(f.db, backup.file);
  f.db.close();
  assert.equal(applyPendingRestore(f.dbPath), null);
  const current = createDb(f.dbPath);
  try { assert.equal(current.prepare("SELECT value FROM settings WHERE key = 'after'").get()!.value, 'latest'); }
  finally { current.close(); }
  assert.equal(fs.existsSync(path.join(f.dir, 'restore-pending.json')), true);
});

test('进程在多路径替换间退出后，下一次启动先恢复原始状态', t => {
  const f = fixture(t);
  f.seedFiles();
  f.db.prepare("INSERT INTO settings VALUES ('phase', 'original')").run();
  const backup = createBackup(f.db, 'manual');
  f.db.prepare("UPDATE settings SET value = 'latest' WHERE key = 'phase'").run();
  f.db.close();
  const id = '0123456789abcdef';
  const transaction = path.join(f.dir, `.restore-${id}`);
  fs.mkdirSync(path.join(transaction, 'before'), { recursive: true });
  fs.renameSync(f.dbPath, path.join(transaction, 'before', '0'));
  fs.copyFileSync(path.join(f.dir, 'backups', backup.file), f.dbPath);
  fs.writeFileSync(path.join(f.dir, 'restore-pending.json'), JSON.stringify({ file: backup.file }));
  fs.writeFileSync(path.join(f.dir, 'restore-transaction.json'), JSON.stringify({
    version: 1, id, phase: 'applying', entries: [
      { target: 'database', hadOriginal: true, replacement: true },
      { target: 'wal', hadOriginal: false, replacement: false },
      { target: 'shm', hadOriginal: false, replacement: false },
    ],
  }));
  recoverInterruptedRestore(f.dbPath, path.join(f.dir, 'restore-pending.json'));
  const recovered = createDb(f.dbPath);
  try { assert.equal(recovered.prepare("SELECT value FROM settings WHERE key = 'phase'").get()!.value, 'latest'); }
  finally { recovered.close(); }
  assert.equal(fs.existsSync(path.join(f.dir, 'restore-pending.json')), true);
});

test('完整ZIP可异地留存再导入，不立即修改当前数据，恢复后配套文件完整', async t => {
  const f = fixture(t);
  f.seedFiles();
  const backup = createBackup(f.db, 'manual');
  const zip = await exportBackupZip(path.join(f.dir, 'backups', backup.file));
  fs.writeFileSync(f.image, 'current');
  const imported = await importBackupPackage(f.db, zip);
  assert.notEqual(imported.file, backup.file);
  assert.equal(fs.readFileSync(f.image, 'utf8'), 'current');
  assert.equal(listBackups(f.db).find(b => b.file === imported.file)!.complete, true);
  requestRestore(f.db, imported.file);
  f.db.close();
  assert.equal(applyPendingRestore(f.dbPath), imported.file);
  assert.equal(fs.readFileSync(f.image, 'utf8'), 'original-image');
});

test('恢复包拒绝路径穿越、符号链接、未列入清单文件与膨胀文件', async t => {
  const f = fixture(t);
  const source = createBackup(f.db, 'manual');
  const bytes = await exportBackupZip(path.join(f.dir, 'backups', source.file));
  const traversal = await JSZip.loadAsync(bytes);
  traversal.file('../escape.png', 'escape');
  await assert.rejects(importBackupPackage(f.db, await traversal.generateAsync({ type: 'nodebuffer' })), /目录穿越|路径|不支持的目录/);
  const symlink = await JSZip.loadAsync(bytes);
  symlink.file('uploads/link.png', '/etc/passwd', { unixPermissions: 0o120777 });
  await assert.rejects(importBackupPackage(f.db, await symlink.generateAsync({ type: 'nodebuffer', platform: 'UNIX' })), /符号链接/);
  const unexpected = await JSZip.loadAsync(bytes);
  unexpected.file('uploads/extra.png', 'extra');
  await assert.rejects(importBackupPackage(f.db, await unexpected.generateAsync({ type: 'nodebuffer' })), /清单以外/);
  const bomb = await JSZip.loadAsync(bytes);
  bomb.file('uploads/bomb.png', Buffer.alloc(5 * 1024 * 1024 + 1));
  await assert.rejects(importBackupPackage(f.db, await bomb.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })), /超过上限/);
  assert.equal(listBackups(f.db).length, 1);
  assert.equal(fs.existsSync(path.join(f.dir, 'escape.png')), false);
});

test('恢复包拒绝被篡改的校验值与伪造SQLite，失败不留下暂存文件', async t => {
  const f = fixture(t);
  const source = createBackup(f.db, 'manual');
  const bytes = await exportBackupZip(path.join(f.dir, 'backups', source.file));
  const corrupt = await JSZip.loadAsync(bytes);
  corrupt.file('database.db', 'bad');
  await assert.rejects(importBackupPackage(f.db, await corrupt.generateAsync({ type: 'nodebuffer' })), /校验值|大小/);
  const forged = await JSZip.loadAsync(bytes);
  const content = Buffer.from('not-a-real-database');
  const manifest = JSON.parse(await forged.file('manifest.json')!.async('string'));
  manifest.files = [{ path: 'database.db', bytes: content.length, sha256: crypto.createHash('sha256').update(content).digest('hex') }];
  forged.file('database.db', content);
  forged.file('manifest.json', JSON.stringify(manifest));
  await assert.rejects(importBackupPackage(f.db, await forged.generateAsync({ type: 'nodebuffer' })), /数据库大小|SQLite/);
  assert.equal(fs.readdirSync(path.join(f.dir, 'backups')).some(name => name.startsWith('.import-')), false);
});

test('预导入恢复点失败时整批停止，提交和题目均未写入', async t => {
  const f = fixture(t);
  // A file occupies the backups path; snapshot creation must fail.
  fs.writeFileSync(path.join(f.dir, 'backups'), 'blocked');
  const app = express();
  app.use(express.json());
  app.use('/api/import', importRoutes(f.db));
  const server = await listenForTest(app);
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const response = await fetch(`${base}/api/import/manual`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: 'codeforces', rows: Array.from({ length: 20 }, (_, i) => ({
      problemKey: `${2000 + i}A`, title: 'sample', verdict: 'AC', submittedAt: new Date().toISOString(),
    })) }),
  });
  assert.equal(response.status, 400);
  const error = await response.json() as { error: string };
  assert.match(error.error, /恢复点创建失败.*未写入/);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM submissions').get()!.n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM problems').get()!.n, 0);
  const csv = ['problemKey,title,verdict,difficulty,tags,url,submittedAt,language,externalId',
    ...Array.from({ length: 20 }, (_, i) => `${3000 + i}A,sample,AC,,,,2026-01-01T00:00:00.000Z,,csv-${i}`)].join('\n');
  const csvResponse = await fetch(`${base}/api/import/csv`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ platform: 'codeforces', csv }),
  });
  assert.equal(csvResponse.status, 400);
  assert.match(((await csvResponse.json()) as { error: string }).error, /恢复点创建失败.*未写入/);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM submissions').get()!.n, 0);
});

test('完整包下载与上传路由互通，原数据库下载保持兼容', async t => {
  const f = fixture(t);
  f.seedFiles();
  const backup = createBackup(f.db, 'manual');
  const app = express();
  app.use(express.json());
  app.use('/api/backups', backupsRoutes(f.db, { isDocker: false }));
  const server = await listenForTest(app);
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/backups`;
  const downloaded = await fetch(`${base}/${backup.file}/package`);
  assert.equal(downloaded.status, 200);
  assert.match(downloaded.headers.get('content-type')!, /application\/zip/);
  const imported = await fetch(`${base}/import-package`, { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: Buffer.from(await downloaded.arrayBuffer()) });
  assert.equal(imported.status, 200);
  const old = await fetch(`${base}/${backup.file}/download`);
  assert.equal(Buffer.from(await old.arrayBuffer()).subarray(0, 16).toString('latin1'), 'SQLite format 3\0');
  assert.equal(fs.existsSync(path.join(f.dir, 'restore-pending.json')), false);
});
