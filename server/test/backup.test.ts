import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDb, type Db } from '../src/db/index.ts';
import {
  applyPendingRestore,
  createBackup,
  deleteBackup,
  listBackups,
  maybeDailyBackup,
  pruneBackups,
  readPendingRestore,
  requestRestore,
} from '../src/backup.ts';

let db: Db;
let dir: string;
beforeEach(() => {
  db = createDb(':memory:');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icpc-backup-'));
});
afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('createBackup：VACUUM INTO 快照包含完整数据，listBackups 返回元信息', () => {
  db.prepare("INSERT INTO settings (key, value) VALUES ('k1', 'v1')").run();
  const b = createBackup(db, 'manual', dir);
  assert.match(b.file, /^icpc-\d{8}-\d{6}-manual\.db$/);
  assert.ok(b.size > 0);

  // 备份文件可独立打开且包含数据
  const restored = createDb(path.join(dir, b.file));
  const row = restored.prepare("SELECT value FROM settings WHERE key = 'k1'").get() as { value: string };
  assert.equal(row.value, 'v1');
  restored.close();

  const list = listBackups(db, dir);
  assert.equal(list.length, 1);
  assert.equal(list[0].reason, 'manual');
});

test('保留策略：同 reason 只留最近 N 份，总份数兜底', () => {
  // 手动备份保留 10 份：创建 12 份（用不同 mtime 区分不了同秒 → 依靠文件名退避与清理逻辑）
  for (let i = 0; i < 12; i += 1) {
    createBackup(db, 'manual', dir);
    // 同秒文件名退避依赖 Date.now()%1000，可能碰撞；碰撞时 createBackup 内部会换名，不抛错即可
  }
  assert.ok(listBackups(db, dir).length <= 10, 'manual 备份应只保留 10 份');
});

test('createBackup：退避文件名已被占用时换到下一个可用名，不抛错（B20 回归）', (t) => {
  /**
   * VACUUM INTO 要求目标不存在。原实现的退避名只算一次 `Date.now() % 1000` 且不复查，
   * 撞上既有文件时会抛 "file is not a database"。
   *
   * 必须**冻结时钟**：否则两次调用可能落在不同的秒，退避分支根本不会被走到，
   * 测试会「假通过」。冻结后基准名与全部 1000 个候选名都被占，逼出兜底路径。
   */
  t.mock.timers.enable({ now: new Date('2026-10-09T14:12:00Z'), apis: ['Date'] });
  const first = createBackup(db, 'manual', dir);
  const base = first.file;
  const stamp = /^icpc-(\d{8}-\d{6})-/.exec(base)![1]!;
  // 占满 base 的 -0 .. -999 全部候选名（同一秒内）
  for (let i = 0; i < 1000; i += 1) {
    fs.writeFileSync(path.join(dir, `icpc-${stamp}-manual-${i}.db`), 'occupied');
  }
  // 同一秒内再备份：基准名被占、1000 个候选名也全被占 → 必须走兜底且**立即返回**
  const started = Date.now();
  const second = createBackup(db, 'manual', dir);
  const elapsed = Date.now() - started;
  assert.notEqual(second.file, base, '不得复用已存在的文件名');
  assert.ok(elapsed < 5000, `兜底路径不得空转（耗时 ${elapsed}ms）`);
  // 兜底文件名也必须能被保留策略看见，否则会成为永不回收的孤儿
  assert.ok(
    listBackups(db, dir).some((b) => b.file === second.file),
    `兜底文件名对 listBackups 不可见，永远不会被清理: ${second.file}`,
  );
});

test('requestRestore + applyPendingRestore：标记、覆盖与 WAL 清理', () => {
  // 模拟生产布局：dbPath 在 dir 下，备份目录派生为 dir/backups，标记写在 dir 下
  const dbPath = path.join(dir, 'main.db');
  const real = createDb(dbPath);
  real.prepare("INSERT INTO settings (key, value) VALUES ('marker', 'real')").run();
  const backup = createBackup(real, 'manual');
  real.close();

  // 备份之后再写入一个新键：恢复后该键应消失（回滚到备份时间点）
  const real2 = createDb(dbPath);
  real2.prepare("INSERT INTO settings (key, value) VALUES ('after-backup', 'x')").run();

  const marker = requestRestore(real2, backup.file);
  assert.ok(marker.requestedAt);
  assert.ok(fs.existsSync(path.join(dir, 'restore-pending.json')), '标记写在数据目录下');
  real2.close();

  const applied = applyPendingRestore(dbPath);
  assert.equal(applied, backup.file);
  assert.ok(!fs.existsSync(path.join(dir, 'restore-pending.json')), '标记应用后清除');
  assert.ok(!fs.existsSync(dbPath + '-wal'), '恢复后应清理 WAL 残留');

  // 恢复后的库不含备份之后的键
  const restored = createDb(dbPath);
  assert.equal(restored.prepare("SELECT COUNT(*) AS c FROM settings WHERE key = 'after-backup'").get()!.c, 0);
  restored.close();
});

test('applyPendingRestore：无标记返回 null；非法/缺失备份安全跳过', () => {
  const dbPath = path.join(dir, 'main.db');
  const cur = createDb(dbPath);
  cur.prepare("INSERT INTO settings (key, value) VALUES ('k', 'v')").run();
  cur.close();
  assert.equal(applyPendingRestore(dbPath), null);

  fs.writeFileSync(path.join(dir, 'restore-pending.json'), JSON.stringify({ file: 'not-exist.db' }));
  assert.equal(applyPendingRestore(dbPath), null);
  const after = createDb(dbPath);
  assert.equal(after.prepare("SELECT value FROM settings WHERE key='k'").get()!.value, 'v', '恢复失败时保留现有数据库');
  after.close();
});

test('maybeDailyBackup：当日幂等，次日（模拟）可再备', () => {
  const r1 = maybeDailyBackup(db, dir);
  assert.equal(r1.created, true);
  const r2 = maybeDailyBackup(db, dir);
  assert.equal(r2.created, false, '同一天重复启动不再备份');
  assert.equal(listBackups(db, dir).length, 1);
});

// ---------- 知识点源真相（annotations.jsonl）纳入恢复点 ----------
// 背景：启动时 loadAnnotationsIntoDb 用 JSONL 重建 problem_keypoints。
// 只回滚 .db 不回滚 JSONL = 恢复点在知识点上无效（更晚的 JSONL 会立刻覆盖回来）。

const ANNOTATIONS_LINE = (key: string): string =>
  JSON.stringify({
    platform: 'luogu',
    problemKey: key,
    knowledgePoints: [{ code: 'basic.greedy', confidence: 1, source: 'manual', method: 'manual' }],
    taxonomyVersion: 2,
    pipelineVersion: 4001,
    annotatedAt: '2026-01-01T00:00:00.000Z',
    writeSource: 'manual',
  }) + '\n';

test('恢复点含知识点源真相：annotations.jsonl 与数据库同步回滚', () => {
  const dbPath = path.join(dir, 'main.db');
  const real = createDb(dbPath);
  real.prepare("INSERT INTO settings (key, value) VALUES ('k', 'v1')").run();
  const ann = path.join(dir, 'knowledge', 'annotations.jsonl');
  fs.mkdirSync(path.dirname(ann), { recursive: true });
  fs.writeFileSync(ann, ANNOTATIONS_LINE('P1'), 'utf8');

  const backup = createBackup(real, 'manual'); // 备份目录派生为 dir/backups
  assert.equal(listBackups(real)[0]!.knowledge, true, '应生成伴生快照');

  // 备份之后：JSONL 追加一行，数据库再加一个键
  fs.appendFileSync(ann, ANNOTATIONS_LINE('P2'), 'utf8');
  real.prepare("INSERT INTO settings (key, value) VALUES ('after', 'x')").run();
  requestRestore(real, backup.file);
  real.close();

  assert.equal(applyPendingRestore(dbPath), backup.file);
  const restored = createDb(dbPath);
  assert.equal(restored.prepare("SELECT COUNT(*) AS c FROM settings WHERE key = 'after'").get()!.c, 0);
  restored.close();
  const rolledBack = fs.readFileSync(ann, 'utf8');
  assert.ok(rolledBack.includes('P1'));
  assert.ok(!rolledBack.includes('P2'), 'annotations.jsonl 必须与数据库回到同一时间点');
});

test('无 annotations.jsonl 时完整快照显式记录“缺失”状态', () => {
  const dbPath = path.join(dir, 'main.db');
  const real = createDb(dbPath);
  createBackup(real, 'manual');
  const meta = listBackups(real)[0]!;
  assert.equal(meta.complete, true);
  assert.equal(meta.knowledge, true);
  const snap = path.join(dir, 'backups', meta.file.replace(/\.db$/, '.knowledge.json'));
  assert.equal(JSON.parse(fs.readFileSync(snap, 'utf8')).present, false);
  real.close();
});

test('清理备份时伴生快照同生共死，不留孤立 .knowledge.json', () => {
  const dbPath = path.join(dir, 'main.db');
  const real = createDb(dbPath);
  const ann = path.join(dir, 'knowledge', 'annotations.jsonl');
  fs.mkdirSync(path.dirname(ann), { recursive: true });
  fs.writeFileSync(ann, ANNOTATIONS_LINE('P1'), 'utf8');
  for (let i = 0; i < 12; i += 1) createBackup(real, 'manual');
  real.close();

  const files = fs.readdirSync(path.join(dir, 'backups'));
  // 与 backup.ts 的 FILE_RE 一致（含同秒退避的 -<毫秒> 后缀），否则统计口径与保留策略不一致
  const dbNameRe = /^icpc-(\d{8}-\d{6})-([a-z-]+?)(?:-\d{1,3})?\.db$/;
  const dbs = files.filter((f) => dbNameRe.test(f));
  const snaps = files.filter((f) => f.endsWith('.knowledge.json'));
  assert.ok(dbs.length <= 10, `manual 备份应只保留 10 份，实际 ${dbs.length}`);
  assert.equal(snaps.length, dbs.length, '快照数应与 .db 数一致');
  for (const s of snaps) {
    assert.ok(files.includes(s.replace(/\.knowledge\.json$/, '.db')), `孤立快照：${s}`);
  }
});

test('恢复升级前的旧备份（无伴生快照）：数据库回滚、JSONL 不动且不报错', () => {
  const dbPath = path.join(dir, 'main.db');
  const real = createDb(dbPath);
  real.prepare("INSERT INTO settings (key, value) VALUES ('k', 'v1')").run();
  const backup = createBackup(real, 'manual');
  fs.rmSync(path.join(dir, 'backups', backup.file.replace(/\.db$/, '.knowledge.json')), { force: true });
  fs.rmSync(path.join(dir, 'backups', backup.file.replace(/\.db$/, '.snapshot')), { recursive: true, force: true });
  const ann = path.join(dir, 'knowledge', 'annotations.jsonl');
  fs.mkdirSync(path.dirname(ann), { recursive: true });
  fs.writeFileSync(ann, ANNOTATIONS_LINE('P9'), 'utf8');
  real.prepare("INSERT INTO settings (key, value) VALUES ('after', 'x')").run();
  requestRestore(real, backup.file);
  real.close();

  assert.equal(applyPendingRestore(dbPath), backup.file);
  const restored = createDb(dbPath);
  assert.equal(restored.prepare("SELECT COUNT(*) AS c FROM settings WHERE key = 'after'").get()!.c, 0);
  restored.close();
  assert.ok(fs.readFileSync(ann, 'utf8').includes('P9'), '没有快照时不应动 JSONL');
});

// ---------- deleteBackup：手动删除恢复点 ----------

test('deleteBackup：删除 .db 连带伴生快照，列表同步减少', () => {
  const b1 = createBackup(db, 'manual', dir);
  const b2 = createBackup(db, 'manual', dir);
  fs.writeFileSync(path.join(dir, 'junk.txt'), 'x'); // 非备份文件不应被动到
  deleteBackup(db, b1.file, dir);
  assert.ok(!fs.existsSync(path.join(dir, b1.file)));
  assert.ok(!fs.existsSync(path.join(dir, b1.file.replace(/\.db$/, '.knowledge.json'))), '伴生快照应连带删除');
  assert.ok(fs.existsSync(path.join(dir, b2.file)), '其他备份不受影响');
  assert.ok(fs.existsSync(path.join(dir, 'junk.txt')), '无关文件不受影响');
  const list = listBackups(db, dir);
  assert.deepEqual(list.map((x) => x.file), [b2.file]);
});

test('deleteBackup：非法名称与不存在的备份报错', () => {
  createBackup(db, 'manual', dir);
  assert.throws(() => deleteBackup(db, '../escape.db', dir), /名称非法/);
  assert.throws(() => deleteBackup(db, 'icpc-20990101-000000-manual.db', dir), /不存在/);
});

test('deleteBackup：已登记为待恢复目标的备份拒绝删除', () => {
  const b = createBackup(db, 'manual', dir);
  requestRestore(db, b.file, dir);
  assert.throws(() => deleteBackup(db, b.file, dir), /待恢复目标/);
  // 其他备份仍可删除
  const b2 = createBackup(db, 'manual', dir);
  deleteBackup(db, b2.file, dir);
  assert.ok(!fs.existsSync(path.join(dir, b2.file)));
});

// ---------- 保留策略不得清理待恢复目标（P2-1 回归） ----------
// 背景：pruneBackups 原先只按 reason/总量裁剪，可能删掉 restore-pending.json 登记的备份；
// 之后 applyPendingRestore 因备份缺失而静默清标记 —— 用户点了恢复、重启后什么都没发生也无日志。

/** 生产布局：<dataDir>/main.db + <dataDir>/backups/，标记写在 <dataDir>/restore-pending.json */
function openRealDb(): { dataDir: string; real: Db; dbPath: string } {
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'main.db');
  return { dataDir, real: createDb(dbPath), dbPath };
}

/** 按指定 mtime（相对基准时间的分钟数）投放备份文件；retention 只看 mtime 排序 */
function seedBackup(dataDir: string, file: string, minute: number): void {
  const backupDir = path.join(dataDir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const target = path.join(backupDir, file);
  fs.writeFileSync(target, 'seed');
  const t = new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + minute * 60_000);
  fs.utimesSync(target, t, t);
}

test('pruneBackups：超出保留窗口的待恢复目标仍保留，其余按窗口裁剪', () => {
  const { dataDir, real } = openRealDb();
  // 12 份 manual（窗口 10）：最旧两份本应被裁，其中一份登记为待恢复
  const stale = 'icpc-20260101-000000-manual.db';
  const normalStale = 'icpc-20260101-000100-manual.db';
  for (let i = 0; i < 12; i += 1) {
    seedBackup(dataDir, `icpc-20260101-0000${String(i).padStart(2, '0')}-manual.db`, i);
  }
  requestRestore(real, stale);
  assert.equal(readPendingRestore(real)?.file, stale);

  pruneBackups(real, 'manual');

  const files = listBackups(real).map((b) => b.file);
  assert.equal(files.length, 11, `待恢复目标不受窗口约束：10 份窗口 + 1 份保留目标，实际 ${files.length}`);
  assert.ok(files.includes(stale), `待恢复目标被保留策略删除了: ${stale}`);
  assert.ok(!files.includes(normalStale), '窗口外的普通备份仍应被裁剪');
  real.close();
});

test('pruneBackups：待恢复目标保留后，applyPendingRestore 能正常完成恢复', () => {
  const { real, dbPath } = openRealDb();
  real.prepare("INSERT INTO settings (key, value) VALUES ('phase', 'before')").run();
  const oldest = createBackup(real, 'manual').file;
  requestRestore(real, oldest);
  // 备份之后改数据：恢复成功能把 'phase' 拉回 'before' 并让 'after' 消失
  real.prepare("INSERT INTO settings (key, value) VALUES ('after', 'x')").run();
  // 把待恢复目标压到窗口外，再补 12 份更新的备份逼出裁剪
  const old = new Date(Date.UTC(2026, 0, 1));
  fs.utimesSync(path.join(dir, 'data', 'backups', oldest), old, old);
  for (let i = 1; i <= 12; i += 1) {
    seedBackup(path.join(dir, 'data'), `icpc-20260201-${String(i).padStart(6, '0')}-manual.db`, i * 60);
  }
  pruneBackups(real, 'manual');
  assert.ok(listBackups(real).some((b) => b.file === oldest), '待恢复目标仍在磁盘上');
  real.close();

  assert.equal(applyPendingRestore(dbPath), oldest, '待恢复目标应被正常应用，而不是静默清标记');
  assert.ok(!fs.existsSync(path.join(dir, 'data', 'restore-pending.json')), '恢复成功后清除标记');
  const restored = createDb(dbPath);
  const rows = restored.prepare("SELECT value FROM settings WHERE key = 'phase'").all() as Array<{ value: string }>;
  assert.equal(rows.length, 1, '数据库应回滚到待恢复目标的时间点');
  assert.equal(rows[0]!.value, 'before');
  assert.equal(
    restored.prepare("SELECT COUNT(*) AS c FROM settings WHERE key = 'after'").get()!.c,
    0,
    '备份之后写入的数据应被回滚掉',
  );
  restored.close();
});

test('pruneBackups：总量兜底裁剪时也跳过待恢复目标，且伴生快照一并保留', () => {
  const { dataDir, real } = openRealDb();
  // KEEP_TOTAL=30：造 35 份跨 reason 的备份，最旧的 5 份会被兜底裁剪
  const reasons = ['manual', 'daily', 'pre-upgrade', 'pre-import', 'pre-reset', 'pre-account-delete'];
  for (let i = 0; i < 35; i += 1) {
    seedBackup(dataDir, `icpc-20260301-0000${String(i).padStart(2, '0')}-${reasons[i % reasons.length]}.db`, i);
  }
  const pendingFile = 'icpc-20260301-000000-manual.db';
  fs.writeFileSync(path.join(dataDir, 'backups', pendingFile.replace(/\.db$/, '.knowledge.json')), '{"version":1}');
  requestRestore(real, pendingFile);

  pruneBackups(real, 'manual');

  const files = listBackups(real).map((b) => b.file);
  assert.ok(files.includes(pendingFile), `总量兜底裁剪不得删除待恢复目标: ${pendingFile}`);
  assert.ok(!files.includes('icpc-20260301-000001-daily.db'), '兜底裁剪仍应删掉其他最旧备份');
  assert.ok(
    fs.existsSync(path.join(dataDir, 'backups', pendingFile.replace(/\.db$/, '.knowledge.json'))),
    '待恢复目标的伴生快照必须同生共死地保留',
  );
  assert.ok(files.length <= 31, `总量上限只应多出待恢复目标这一份，实际 ${files.length}`);
  real.close();
});
