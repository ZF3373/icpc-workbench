import { listenForTest } from './test-listen.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDb, type Db } from '../src/db/index.ts';
import { settingsRoutes } from '../src/routes/settings.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { DEFAULT_USER_ID } from '../src/constants.ts';
import { insertNormalized } from '../src/import/importService.ts';
import { decryptSettingValue } from '../src/secretStore.ts';

let db: Db;

/** Cookie / 账号凭据现在加密落库：断言原文时经此解密（明文遗留值原样返回）。 */
function cookiePlain(key: string): string | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return decryptSettingValue(row?.value, DEFAULT_CONFIG) ?? undefined;
}

async function withServer(fn: (db: Db, base: string) => Promise<void>): Promise<void> {
  db = createDb(':memory:');
  const app = express();
  app.use(express.json());
  app.use('/api/settings', settingsRoutes(db, DEFAULT_CONFIG));
  const srv = await listenForTest(app);
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/settings`;
  try {
    await fn(db, base);
  } finally {
    srv.close();
    db.close();
  }
}

test('binding a new handle on a bound platform adds a second account, existing data untouched', async () => {
  await withServer(async (db, base) => {
    // 模拟旧账号已同步成功过（多账号 v0.8：新绑定不再替换/清空旧账号）
    db.prepare(
      `INSERT INTO platform_accounts (user_id, platform, handle, last_sync_at, enabled)
       VALUES (?, 'codeforces', 'alice', ?, 1)`,
    ).run(DEFAULT_USER_ID, '2026-01-01T00:00:00.000Z');

    const res = await fetch(`${base}/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'codeforces', handle: 'bob' }),
    });
    assert.equal(res.status, 200);

    const rows = db
      .prepare('SELECT handle, last_sync_at, enabled FROM platform_accounts WHERE platform = ? ORDER BY id')
      .all('codeforces') as Array<{ handle: string; last_sync_at: string | null; enabled: number }>;
    assert.equal(rows.length, 2, '同平台两个账号并存');
    assert.deepEqual(
      rows.map((r) => r.handle),
      ['alice', 'bob'],
    );
    assert.equal(rows[0]!.last_sync_at, '2026-01-01T00:00:00.000Z', '旧账号增量起点不动');
    assert.equal(rows[1]!.last_sync_at, null, '新账号从未同步 → 下次全量');
    assert.equal(rows[1]!.enabled, 1);
  });
});

test('rebinding the same handle keeps last_sync_at (re-enables only)', async () => {
  await withServer(async (db, base) => {
    db.prepare(
      `INSERT INTO platform_accounts (user_id, platform, handle, last_sync_at, enabled)
       VALUES (?, 'codeforces', 'alice', ?, 0)`,
    ).run(DEFAULT_USER_ID, '2026-01-01T00:00:00.000Z');

    const res = await fetch(`${base}/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'codeforces', handle: 'alice' }),
    });
    assert.equal(res.status, 200);

    const acc = db
      .prepare("SELECT last_sync_at, enabled FROM platform_accounts WHERE platform = 'codeforces'")
      .get() as { last_sync_at: string | null; enabled: number };
    assert.equal(acc.last_sync_at, '2026-01-01T00:00:00.000Z'); // 增量起点保留
    assert.equal(acc.enabled, 1); // 重复绑定 = 重新启用
  });
});

test('first-time binding creates account with null last_sync_at', async () => {
  await withServer(async (db, base) => {
    const res = await fetch(`${base}/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'atcoder', handle: 'newbie' }),
    });
    assert.equal(res.status, 200);
    const acc = db
      .prepare("SELECT handle, last_sync_at FROM platform_accounts WHERE platform = 'atcoder'")
      .get() as { handle: string; last_sync_at: string | null };
    assert.equal(acc.handle, 'newbie');
    assert.equal(acc.last_sync_at, null);
  });
});

test('disable / re-enable an account', async () => {
  await withServer(async (db, base) => {
    await fetch(`${base}/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'codeforces', handle: 'alice' }),
    });

    // 停用 → 不参与同步，但绑定行与历史都在
    const off = await fetch(`${base}/accounts/enabled`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'codeforces', handle: 'alice', enabled: false }),
    });
    assert.equal(off.status, 200);
    const acc = db.prepare("SELECT enabled FROM platform_accounts WHERE platform = 'codeforces'").get() as {
      enabled: number;
    };
    assert.equal(acc.enabled, 0);

    // 非法 body → 400
    const bad = await fetch(`${base}/accounts/enabled`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'codeforces', handle: 'alice', enabled: 'yes' }),
    });
    assert.equal(bad.status, 400);

    // 重新启用
    const on = await fetch(`${base}/accounts/enabled`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'codeforces', handle: 'alice', enabled: true }),
    });
    assert.equal(on.status, 200);
  });
});

test('VJudge 改名和解绑同步更新转发关联和改题冲突，保留原站提交', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icpc-vjudge-acct-'));
  const db = createDb(path.join(dir, 'icpc.db'));
  const app = express();
  app.use(express.json());
  app.use('/api/settings', settingsRoutes(db, DEFAULT_CONFIG));
  const srv = await listenForTest(app);
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/settings/accounts`;
  const change = async (route: string, handle: string, newHandle?: string) => {
    const res = await fetch(base + route, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'vjudge', handle, newHandle }),
    });
    assert.equal(res.status, 200);
  };
  try {
    await change('', 'forwarder');
    const row = {
      externalId: '12711', verdict: 'AC' as const, submittedAt: '2026-12-10T10:00:00.000Z',
      problem: { platform: 'luogu', problemKey: 'P1001', title: 'P1001', tags: [] },
    };
    insertNormalized(db, 1, [row], { account: 'native' });
    const run = { ...row, externalId: '89101' };
    const pending = { ...row, externalId: '89102' };
    insertNormalized(db, 1, [
      { ...run, remoteExternalId: row.externalId },
      { ...pending, problem: { ...pending.problem, problemKey: 'T10001' }, remoteExternalId: '12712' },
      { ...pending, remoteExternalId: row.externalId },
    ], { account: 'forwarder', sourcePlatform: 'vjudge' });
    await change('/rename', 'forwarder', 'renamed');
    assert.equal(insertNormalized(db, 1, [run, pending], { account: 'renamed', sourcePlatform: 'vjudge' }).skipped, 2);
    assert.equal(db.prepare('SELECT account FROM vjudge_problem_conflicts').get()?.account, 'renamed');
    await change('/remove', 'renamed');
    assert.equal(db.prepare('SELECT count(*) AS n FROM vjudge_submission_links').get()?.n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM vjudge_problem_conflicts').get()?.n, 0);
    assert.deepEqual(db.prepare('SELECT account FROM submissions').all().map((r) => r.account), ['native']);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('remove account deletes its submissions, creates a restore point, other accounts untouched', async () => {
  // 删除前要创建恢复点（VACUUM INTO 需要文件路径），用临时文件库
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icpc-acct-'));
  const db = createDb(path.join(dir, 'icpc.db'));
  const app = express();
  app.use(express.json());
  app.use('/api/settings', settingsRoutes(db, DEFAULT_CONFIG));
  const srv = await listenForTest(app);
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/settings`;
  try {
    await fetch(`${base}/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'codeforces', handle: 'alice' }),
    });
    await fetch(`${base}/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'codeforces', handle: 'bob' }),
    });
    db.prepare(
      `INSERT INTO problems (platform, problem_key, title) VALUES ('codeforces', '1919A', 'T 1919A')`,
    ).run();
    const insSub = db.prepare(
      `INSERT INTO submissions (user_id, platform, account, problem_id, verdict, submitted_at, external_id)
       VALUES (?, 'codeforces', ?, (SELECT id FROM problems WHERE platform='codeforces' AND problem_key='1919A'), 'AC', '2026-01-01T00:00:00.000Z', ?)`,
    );
    insSub.run(DEFAULT_USER_ID, 'alice', 'e-alice-1');
    insSub.run(DEFAULT_USER_ID, 'alice', 'e-alice-2');
    insSub.run(DEFAULT_USER_ID, 'bob', 'e-bob-1');
    insSub.run(DEFAULT_USER_ID, '', 'manual-1'); // 手动导入（无账号来源）

    // 删除 alice：绑定行与 alice 的 2 条提交一起删除；bob 与手动导入保留
    const rm = await fetch(`${base}/accounts/remove`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'codeforces', handle: 'alice' }),
    });
    assert.equal(rm.status, 200);
    const body = (await rm.json()) as { ok: boolean; deletedSubmissions: number; backupFile: string };
    assert.equal(body.ok, true);
    assert.equal(body.deletedSubmissions, 2);
    assert.ok(body.backupFile.includes('pre-account-delete'));
    assert.ok(fs.existsSync(path.join(dir, 'backups', body.backupFile)), '恢复点文件应存在');

    const handles = db
      .prepare('SELECT handle FROM platform_accounts WHERE platform = ? ORDER BY id')
      .all('codeforces') as Array<{ handle: string }>;
    assert.deepEqual(
      handles.map((h) => h.handle),
      ['bob'],
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS c FROM submissions WHERE account = 'alice'").get() as { c: number }).c,
      0,
      'alice 的提交记录已删除',
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS c FROM submissions WHERE account = 'bob'").get() as { c: number }).c,
      1,
      'bob 的提交记录不受影响',
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS c FROM submissions WHERE account = ''").get() as { c: number }).c,
      1,
      '手动导入（无账号来源）不受影响',
    );

    // 删除不存在的账号 → 404
    const rm2 = await fetch(`${base}/accounts/remove`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'codeforces', handle: 'ghost' }),
    });
    assert.equal(rm2.status, 404);
  } finally {
    srv.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 账号改名（设置页账号小卡片「保存」路径） ----------

test('rename migrates binding, submissions and credential slot atomically', async () => {
  await withServer(async (db, base) => {
    await fetch(`${base}/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'codeforces', handle: 'typo-name' }),
    });
    db.prepare(
      `INSERT INTO problems (platform, problem_key, title) VALUES ('codeforces', '1919A', 'T 1919A')`,
    ).run();
    db.prepare(
      `INSERT INTO submissions (user_id, platform, account, problem_id, verdict, submitted_at, external_id)
       VALUES (?, 'codeforces', 'typo-name', (SELECT id FROM problems WHERE platform='codeforces' AND problem_key='1919A'), 'AC', '2026-01-01T00:00:00.000Z', 'e-1')`,
    ).run(DEFAULT_USER_ID);
    // 该账号的凭据槽位（账号级 Cookie）
    db.prepare("INSERT INTO settings (key, value) VALUES ('accountCreds.codeforces', ?)").run(
      JSON.stringify({ 'typo-name': { cookie: '_uid=x' } }),
    );

    // 改名：账号行、提交归属、凭据槽位一起迁移；last_sync_at 保留
    db.prepare(
      "UPDATE platform_accounts SET last_sync_at = '2026-02-02T00:00:00.000Z' WHERE handle = 'typo-name'",
    ).run();
    const res = await fetch(`${base}/accounts/rename`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'codeforces', handle: 'typo-name', newHandle: 'alice' }),
    });
    assert.equal(res.status, 200);

    const acc = db
      .prepare("SELECT handle, last_sync_at FROM platform_accounts WHERE platform = 'codeforces'")
      .get() as { handle: string; last_sync_at: string };
    assert.equal(acc.handle, 'alice');
    assert.equal(acc.last_sync_at, '2026-02-02T00:00:00.000Z', '增量起点保留');
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS c FROM submissions WHERE account = 'alice'").get() as { c: number }).c,
      1,
      '提交归属迁移到新 handle',
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS c FROM submissions WHERE account = 'typo-name'").get() as { c: number })
        .c,
      0,
    );
    const credsJson = cookiePlain('accountCreds.codeforces') ?? '{}';
    const creds = JSON.parse(credsJson) as Record<string, { cookie?: string }>;
    assert.equal(creds['typo-name'], undefined, '旧凭据槽位清掉');
    assert.equal(creds['alice']?.cookie, '_uid=x', '凭据槽位随改名迁移');

    // 重名拒绝：先绑 bob，再把 alice 改成 bob → 409
    await fetch(`${base}/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'codeforces', handle: 'bob' }),
    });
    const clash = await fetch(`${base}/accounts/rename`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'codeforces', handle: 'alice', newHandle: 'bob' }),
    });
    assert.equal(clash.status, 409);

    // 不存在的账号 → 404；同值改名 → 幂等 ok
    assert.equal(
      (
        await fetch(`${base}/accounts/rename`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ platform: 'codeforces', handle: 'ghost', newHandle: 'x' }),
        })
      ).status,
      404,
    );
    const same = await fetch(`${base}/accounts/rename`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'codeforces', handle: 'alice', newHandle: 'alice' }),
    });
    assert.equal(same.status, 200);
  });
});

// ---------- 改名 / 删号必须一并处理参赛记录两表（B17 / B18 回归） ----------

/** 给某账号播下参赛记录 + 增量游标（两表主键都含 account） */
function seedParticipation(handle: string): void {
  db.prepare(
    `INSERT INTO participated_contests (user_id, platform, account, contest_id, name, fetched_at)
     VALUES (?, 'codeforces', ?, 'c1', 'Round 1', '2026-01-01T00:00:00.000Z')`,
  ).run(DEFAULT_USER_ID, handle);
  db.prepare(
    `INSERT INTO participation_sync (user_id, platform, account, last_sync_at, backlog_done)
     VALUES (?, 'codeforces', ?, '2026-01-01T00:00:00.000Z', 1)`,
  ).run(DEFAULT_USER_ID, handle);
}

test('accounts/rename: 参赛记录与增量游标随账号一起迁移（不留幽灵 handle）', async () => {
  await withServer(async (db, base) => {
    db.prepare(
      "INSERT INTO platform_accounts (user_id, platform, handle, enabled) VALUES (?, 'codeforces', 'oldname', 1)",
    ).run(DEFAULT_USER_ID);
    seedParticipation('oldname');

    const res = await fetch(`${base}/accounts/rename`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'codeforces', handle: 'oldname', newHandle: 'newname' }),
    });
    assert.equal(res.status, 200);

    // 两表都迁到新 handle：否则新 handle 在 participation_sync 里没有行，
    // 会被判为「从未同步」而触发参赛记录全量重拉，旧 handle 的行则永久残留
    assert.deepEqual(
      (db.prepare('SELECT account FROM participated_contests').all() as Array<{ account: string }>).map(
        (r) => r.account,
      ),
      ['newname'],
    );
    assert.deepEqual(
      (db.prepare('SELECT account FROM participation_sync').all() as Array<{ account: string }>).map(
        (r) => r.account,
      ),
      ['newname'],
    );
    // backlog_done 一并保留（否则会重新翻完整页历史）
    const sync = db.prepare('SELECT backlog_done FROM participation_sync').get() as { backlog_done: number };
    assert.equal(sync.backlog_done, 1);
  });
});

test('accounts/rename: 目标 handle 残留过参赛记录时改名不撞主键', async () => {
  await withServer(async (db, base) => {
    db.prepare(
      "INSERT INTO platform_accounts (user_id, platform, handle, enabled) VALUES (?, 'codeforces', 'from1', 1)",
    ).run(DEFAULT_USER_ID);
    seedParticipation('from1');
    // 历史上同名账号留下的残留行（绑定表里已无该 handle）
    seedParticipation('to1');

    const res = await fetch(`${base}/accounts/rename`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'codeforces', handle: 'from1', newHandle: 'to1' }),
    });
    assert.equal(res.status, 200, '残留行不得让改名因 UNIQUE 冲突而 500');
    assert.deepEqual(
      (
        db.prepare('SELECT DISTINCT account FROM participated_contests').all() as Array<{ account: string }>
      ).map((r) => r.account),
      ['to1'],
    );
  });
});

test('accounts/rename: 同步历史（sync_runs.handle）与游标一并迁移，历史记录不挂旧 handle', async () => {
  /**
   * P2-C 复审：改名事务原先只迁 platform_accounts / submissions / participated_contests /
   * participation_sync，漏了 sync_runs.handle。同步中心的历史行因此永久挂着旧 handle：
   * - 新 handle 在历史里一条没有（「上次同步」看起来从没跑过）；
   * - 旧 handle 的逐条记录点「重试」会去同步一个已不存在的账号（404/空跑）。
   * 账号行、提交、参赛两表、同步历史必须一起搬，且游标（last_sync_at / sync_truncated /
   * backfill_page）与历史行的 imported/skipped 原样保留（不触发全量重拉、不丢审计数据）。
   * `newHandle` 目标残留过旧历史时也不能撞任何约束（sync_runs 无唯一键，只可能残留幽灵行，
   * 这里断言旧行确实"改名"而不是"被删或被复制"）。
   */
  await withServer(async (db, base) => {
    db.prepare(
      `INSERT INTO platform_accounts (user_id, platform, handle, last_sync_at, enabled, sync_truncated, backfill_page)
       VALUES (?, 'codeforces', 'oldname', '2026-02-02T00:00:00.000Z', 1, 1, 7)`,
    ).run(DEFAULT_USER_ID);
    db.prepare(
      `INSERT INTO sync_runs (user_id, platform, handle, started_at, finished_at, mode, status, imported, skipped, truncated)
       VALUES (?, 'codeforces', 'oldname', '2026-02-01T00:00:00.000Z', '2026-02-01T00:01:00.000Z', 'incremental', 'ok', 42, 3, 1)`,
    ).run(DEFAULT_USER_ID);

    const res = await fetch(`${base}/accounts/rename`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'codeforces', handle: 'oldname', newHandle: 'newname' }),
    });
    assert.equal(res.status, 200);

    const runs = db.prepare('SELECT handle, imported, skipped, truncated FROM sync_runs').all() as Array<{
      handle: string;
      imported: number;
      skipped: number;
      truncated: number;
    }>;
    assert.deepEqual(
      runs.map((r) => r.handle),
      ['newname'],
      '同步历史随账号改名，旧 handle 不得残留',
    );
    assert.equal(runs[0]!.imported, 42, '历史数据原样保留（只换归属，不改内容）');
    assert.equal(runs[0]!.skipped, 3);

    const acc = db
      .prepare(
        "SELECT last_sync_at, sync_truncated, backfill_page FROM platform_accounts WHERE handle = 'newname'",
      )
      .get() as { last_sync_at: string | null; sync_truncated: number; backfill_page: number | null };
    assert.equal(acc.last_sync_at, '2026-02-02T00:00:00.000Z', '增量起点保留');
    assert.equal(acc.sync_truncated, 1, '补全标记保留（不重头拉）');
    assert.equal(acc.backfill_page, 7, '补全游标保留（不重头拉）');
  });
});

test('accounts/remove: 参赛记录与增量游标随账号一起清除', async () => {
  /**
   * accounts/remove 会先建「删除前恢复点」，而 createBackup 需要真实的库文件路径
   * （内存库拿不到 → 500），所以这里必须用文件库，不能复用 withServer 的内存库。
   */
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-rm-'));
  const fileDb = createDb(path.join(dir, 'icpc.db'));
  const app = express();
  app.use(express.json());
  app.use(
    '/api/settings',
    settingsRoutes(fileDb, { ...DEFAULT_CONFIG, dbPath: path.join(dir, 'icpc.db'), dataDir: dir }),
  );
  const srv = await listenForTest(app);
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/settings`;
  try {
    fileDb
      .prepare(
        "INSERT INTO platform_accounts (user_id, platform, handle, enabled) VALUES (?, 'codeforces', 'goner', 1)",
      )
      .run(DEFAULT_USER_ID);
    fileDb
      .prepare(
        `INSERT INTO participated_contests (user_id, platform, account, contest_id, name, fetched_at)
       VALUES (?, 'codeforces', 'goner', 'c1', 'Round 1', '2026-01-01T00:00:00.000Z')`,
      )
      .run(DEFAULT_USER_ID);
    fileDb
      .prepare(
        `INSERT INTO participation_sync (user_id, platform, account, last_sync_at, backlog_done)
       VALUES (?, 'codeforces', 'goner', '2026-01-01T00:00:00.000Z', 1)`,
      )
      .run(DEFAULT_USER_ID);

    const res = await fetch(`${base}/accounts/remove`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'codeforces', handle: 'goner' }),
    });
    assert.equal(res.status, 200);
    // 「删除账号」承诺清掉该账号数据，就不该留下无主的参赛记录与游标
    assert.equal(
      (fileDb.prepare('SELECT COUNT(*) AS c FROM participated_contests').get() as { c: number }).c,
      0,
    );
    assert.equal(
      (fileDb.prepare('SELECT COUNT(*) AS c FROM participation_sync').get() as { c: number }).c,
      0,
    );
  } finally {
    srv.close();
    fileDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- Cookie 字段按需揭示（点眼睛显示原文） ----------

test('cookies/reveal: 平台级字段按名取回原文；configOnly 取 UA；未知字段拒绝', async () => {
  await withServer(async (db, base) => {
    await saveFields(base, 'luogu', { uid: '1892580', clientId: 'client-token-1' });
    const uid = await fetch(`${base}/cookies/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'luogu', fieldKey: 'uid' }),
    });
    assert.deepEqual(await uid.json(), { value: '1892580' });

    const ua = 'Mozilla/5.0 Reveal UA';
    await saveFields(base, 'qoj', { ua });
    const uaRes = await fetch(`${base}/cookies/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'qoj', fieldKey: 'ua' }),
    });
    assert.deepEqual(await uaRes.json(), { value: ua });

    const bad = await fetch(`${base}/cookies/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'luogu', fieldKey: 'nope' }),
    });
    assert.equal(bad.status, 400);

    // 没存过的字段 → 空串（不报错）
    const missing = await fetch(`${base}/cookies/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'daimayuan', fieldKey: 'sid' }),
    });
    assert.deepEqual(await missing.json(), { value: '' });
  });
});

test('cookies/reveal: 账号槽位返回自己的字段；槽位没有的不回退平台级（不外泄）', async () => {
  await withServer(async (db, base) => {
    await fetch(`${base}/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'luogu', handle: '1892580' }),
    });
    // 账号槽位只存 uid；平台级另存一套
    const save = await fetch(`${base}/cookies`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'luogu', handle: '1892580', cookieFields: { uid: 'acct-uid' } }),
    });
    assert.equal(save.status, 200);
    await saveFields(base, 'luogu', { uid: 'platform-uid', clientId: 'platform-client' });

    const own = await fetch(`${base}/cookies/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'luogu', handle: '1892580', fieldKey: 'uid' }),
    });
    assert.deepEqual(await own.json(), { value: 'acct-uid' });

    // 账号槽位没存 clientId：即使平台级有，也不借账号名下发
    const notOwn = await fetch(`${base}/cookies/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'luogu', handle: '1892580', fieldKey: 'clientId' }),
    });
    assert.deepEqual(await notOwn.json(), { value: '' });

    // 未绑定的 handle → 404
    const ghost = await fetch(`${base}/cookies/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'luogu', handle: 'ghost', fieldKey: 'uid' }),
    });
    assert.equal(ghost.status, 404);
  });
});

// ---------- Cookie 检测接口 ----------

import { register, getAdapter } from '../src/adapters/registry.ts';
import type { PlatformAdapter } from '../src/adapters/types.ts';

function fakeLuoguAdapter(checkAuth: PlatformAdapter['checkAuth']): PlatformAdapter {
  return {
    platform: 'luogu',
    async fetchUserSubmissions() {
      return [];
    },
    problemUrl: () => 'https://www.luogu.com.cn/problem/P1001',
    ...(checkAuth ? { checkAuth } : {}),
  };
}

test('POST /cookies/check uses body cookie when provided', async () => {
  const original = getAdapter('luogu');
  register(
    fakeLuoguAdapter(async (opts) => ({
      ok: opts.cookie === 'fresh',
      message: opts.cookie === 'fresh' ? 'Cookie 有效' : '过期',
    })),
  );
  await withServer(async (_db, base) => {
    const res = await fetch(`${base}/cookies/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'luogu', cookie: 'fresh' }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, message: 'Cookie 有效' });
  });
  if (original) register(original);
});

test('POST /cookies/check falls back to saved cookie in settings', async () => {
  const original = getAdapter('luogu');
  let seenCookie = '';
  register(
    fakeLuoguAdapter(async (opts) => {
      seenCookie = opts.cookie;
      return { ok: true, message: 'ok' };
    }),
  );
  await withServer(async (db, base) => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('cookie.luogu', 'saved-cookie')").run();
    const res = await fetch(`${base}/cookies/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'luogu' }),
    });
    assert.equal(res.status, 200);
    assert.equal(seenCookie, 'saved-cookie'); // 未传 cookie 时读已保存的
  });
  if (original) register(original);
});

test('POST /cookies/check reports missing cookie and unsupported platform', async () => {
  const original = getAdapter('luogu');
  register(fakeLuoguAdapter(async () => ({ ok: true, message: 'ok' })));
  await withServer(async (_db, base) => {
    const missing = await fetch(`${base}/cookies/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'luogu' }),
    });
    const body = (await missing.json()) as { ok: boolean; message: string };
    assert.equal(body.ok, false);
    assert.match(body.message, /尚未填写/);

    // codeforces 无 checkAuth（公开 API 平台）→ 提示不支持（不报错）
    const cf = await fetch(`${base}/cookies/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'codeforces', cookie: 'x' }),
    });
    const cfBody = (await cf.json()) as { ok: boolean; message: string };
    assert.equal(cf.status, 200);
    assert.match(cfBody.message, /无需登录|不支持/);
  });
  if (original) register(original);
});

test('cookies/check passes bound account handle to adapter checkAuth', async () => {
  await withServer(async (db, base) => {
    db.prepare(
      `INSERT INTO platform_accounts (user_id, platform, handle, enabled)
       VALUES (?, 'daimayuan', '5441', 1)`,
    ).run(DEFAULT_USER_ID);
    db.prepare("INSERT INTO settings (key, value) VALUES ('cookie.daimayuan', 'sid=tok')").run();

    // 通过临时替换 daimayuan 适配器捕获 checkAuth 收到的参数
    const { register, getAdapter } = await import('../src/adapters/registry.ts');
    const { registerFixturePlatforms } = await import('./helpers/fixturePlatforms.ts');
    registerFixturePlatforms(); // 本文件其他测试未初始化适配器注册表
    const seen: Array<{ cookie?: string; handle?: string }> = [];
    const real = getAdapter('daimayuan')!;
    register({
      ...real,
      checkAuth: async (opts) => {
        seen.push(opts);
        return { ok: true, message: 'captured' };
      },
    });
    try {
      const res = await fetch(`${base}/cookies/check`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ platform: 'daimayuan' }),
      });
      const body = (await res.json()) as { ok: boolean; message: string };
      assert.equal(body.ok, true);
      assert.deepEqual(seen, [{ cookie: 'sid=tok', handle: '5441' }]);
    } finally {
      register(real); // 还原，避免污染其他测试
    }
  });
});

test('GET / returns sync.maxSubmissions default; POST /sync saves and validates', async () => {
  await withServer(async (db, base) => {
    // 默认值 300（保守）
    const get1 = (await (await fetch(`${base}/`)).json()) as { sync: { maxSubmissions: number } };
    assert.equal(get1.sync.maxSubmissions, 300);

    // 保存合法值
    const res = await fetch(`${base}/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ maxSubmissions: 800 }),
    });
    assert.equal(res.status, 200);
    // 响应带完整的 sync 设置（Task 8 起含 autoContinueRounds，未传时保持默认 3；
    // Task 9 起含 jisuankePracticeSync，键缺失 = 默认开启；拉取速度起含 requestIntervalScale/
    // requestIntervalBase，未传倍率时保持默认 1×）。只断言本用例关心的字段，避免与新增字段强耦合。
    const saved = (await res.json()) as {
      maxSubmissions: number;
      autoContinueRounds: number;
      jisuankePracticeSync: boolean;
      requestIntervalScale: number;
    };
    assert.equal(saved.maxSubmissions, 800);
    assert.equal(saved.autoContinueRounds, 3);
    assert.equal(saved.jisuankePracticeSync, true);
    assert.equal(saved.requestIntervalScale, 1);
    // 持久化到 settings 表
    const row = db.prepare("SELECT value FROM settings WHERE key = 'sync.maxSubmissions'").get() as {
      value: string;
    };
    assert.equal(row.value, '800');
    // GET 回读已保存值
    const get2 = (await (await fetch(`${base}/`)).json()) as { sync: { maxSubmissions: number } };
    assert.equal(get2.sync.maxSubmissions, 800);

    // 越界值拒绝（< 100 下限 / > 1500 上限）
    const badLow = await fetch(`${base}/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ maxSubmissions: 50 }),
    });
    assert.equal(badLow.status, 400);
    const badHigh = await fetch(`${base}/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ maxSubmissions: 2000 }),
    });
    assert.equal(badHigh.status, 400);
  });
});

test('cookies/check injects saved browser UA (QOJ cf_clearance 绑定 UA)', async () => {
  await withServer(async (db, base) => {
    db.prepare(
      `INSERT INTO platform_accounts (user_id, platform, handle, enabled)
       VALUES (?, 'qoj', 'hieZF123', 1)`,
    ).run(DEFAULT_USER_ID);
    db.prepare(
      "INSERT INTO settings (key, value) VALUES ('cookie.qoj', 'UOJSESSID=tok; cf_clearance=cf')",
    ).run();
    const ua =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
    db.prepare("INSERT INTO settings (key, value) VALUES ('ua.qoj', ?)").run(ua);

    const { register, getAdapter } = await import('../src/adapters/registry.ts');
    const { registerFixturePlatforms } = await import('./helpers/fixturePlatforms.ts');
    registerFixturePlatforms();
    const seen: Array<{ cookie?: string; handle?: string; ua?: string }> = [];
    const real = getAdapter('qoj')!;
    register({
      ...real,
      checkAuth: async (opts) => {
        seen.push(opts);
        return { ok: true, message: 'captured' };
      },
    });
    try {
      const res = await fetch(`${base}/cookies/check`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ platform: 'qoj' }),
      });
      const body = (await res.json()) as { ok: boolean };
      assert.equal(body.ok, true);
      // 检测与同步必须用同一个 UA 来源，否则 cf_clearance 校验必然失败
      assert.deepEqual(seen, [{ cookie: 'UOJSESSID=tok; cf_clearance=cf', handle: 'hieZF123', ua }]);
    } finally {
      register(real);
    }
  });
});

// ---------- Cookie 字段级合并保存 ----------

/** 提交单字段合并请求，返回响应体 */
async function saveFields(
  base: string,
  platform: string,
  cookieFields: Record<string, string>,
): Promise<{
  status: number;
  body: { ok?: boolean; fields?: string[]; hasUa?: boolean; configured?: boolean; error?: string };
}> {
  const res = await fetch(`${base}/cookies`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ platform, cookieFields }),
  });
  return {
    status: res.status,
    body: (await res.json()) as {
      ok?: boolean;
      fields?: string[];
      hasUa?: boolean;
      configured?: boolean;
      error?: string;
    },
  };
}

test('cookieFields: QOJ 两个 Cookie 按名分框（UOJSESSID / cf_clearance）+ 浏览器 UA 单字段增量保存', async () => {
  await withServer(async (db, base) => {
    // ① 只把整段 Cookie 粘进 cf_clearance 框：后端按名字分派，UOJSESSID 也自动落位
    const fullCookie = 'cf_clearance=cf-tok; UOJSESSID=sess-tok';
    const r1 = await saveFields(base, 'qoj', { clearance: fullCookie });
    assert.equal(r1.status, 200);
    assert.deepEqual(r1.body.fields, ['UOJSESSID', 'cf_clearance']);
    assert.equal(r1.body.hasUa, false);
    assert.equal(
      cookiePlain('cookie.qoj'),
      'UOJSESSID=sess-tok; cf_clearance=cf-tok',
      '整段粘贴应被分派成两个按名 Cookie 项',
    );

    // ② 再补 UA：两项 Cookie 必须原样保留（这是「只改一个字段」的核心回归）
    const ua =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36 Edg/153.0.0.0';
    const r2 = await saveFields(base, 'qoj', { ua });
    assert.equal(r2.body.hasUa, true);
    assert.equal(
      cookiePlain('cookie.qoj'),
      'UOJSESSID=sess-tok; cf_clearance=cf-tok',
      'UA 不得写进 Cookie 头，且 Cookie 头不得被改动',
    );
    assert.equal(
      (db.prepare("SELECT value FROM settings WHERE key='ua.qoj'").get() as { value: string }).value,
      ua,
    );

    // ③ 字段总数 = 3（两个 Cookie 按名分框 + 一个 configOnly 的 UA）
    const { cookieFieldsOf } = await import('../../shared/src/index.ts');
    assert.deepEqual(
      cookieFieldsOf('qoj').map((f: { key: string }) => f.key),
      ['uojsessid', 'clearance', 'ua'],
    );

    // ④ 只提交旧键名 `session`（历史残留，已改名 uojsessid）应被拒绝，避免前端残留旧字段名时静默写坏数据
    const bad = await saveFields(base, 'qoj', { session: 'sess-only' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error ?? '', /未知 Cookie 字段/);
  });
});

test('cookieFields: 只补填一项时另一项保留（不再被空值覆盖）', async () => {
  await withServer(async (db, base) => {
    // 用洛谷双字段（_uid + __client_id）做这条回归：QOJ 的两项分别由独立输入框提交，
    // 逐项合并语义与洛谷一致，这里用洛谷即可覆盖同一段服务端逻辑。
    await saveFields(base, 'luogu', { clientId: 'abc-123' });
    assert.equal(cookiePlain('cookie.luogu'), '__client_id=abc-123');
    // 关键回归：只补填 _uid，已保存的 __client_id 必须保留
    const r2 = await saveFields(base, 'luogu', { uid: '1892580' });
    assert.equal(r2.status, 200);
    assert.equal(cookiePlain('cookie.luogu'), '_uid=1892580; __client_id=abc-123');
    assert.deepEqual(r2.body.fields, ['_uid', '__client_id']);

    // 覆盖其中一项：另一项仍保留
    const r3 = await saveFields(base, 'luogu', { clientId: 'xyz-999' });
    assert.equal(cookiePlain('cookie.luogu'), '_uid=1892580; __client_id=xyz-999');
    assert.equal(r3.body.ok, true);
  });
});

test('cookieFields: configOnly 字段（浏览器 UA）单独存储且不出现在 Cookie 头', async () => {
  await withServer(async (db, base) => {
    await saveFields(base, 'qoj', { clearance: 'cf_clearance=cf-tok; UOJSESSID=sess-token' });
    const ua =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    const r = await saveFields(base, 'qoj', { ua });
    assert.equal(r.status, 200);
    assert.equal(r.body.hasUa, true);

    const cookie = cookiePlain('cookie.qoj');
    assert.equal(cookie, 'UOJSESSID=sess-token; cf_clearance=cf-tok', 'UA 不得写进 Cookie 头');
    const stored = (db.prepare("SELECT value FROM settings WHERE key='ua.qoj'").get() as { value: string })
      .value;
    assert.equal(stored, ua);

    // GET 必须告知前端 UA 已配置（否则表单会误判未配置）
    const get1 = (await (await fetch(`${base}/`)).json()) as {
      cookies: Record<string, { configured: boolean; hasUa?: boolean }>;
    };
    assert.equal(get1.cookies.qoj?.configured, true);
    assert.equal(get1.cookies.qoj?.hasUa, true);

    // 显式清空 UA：只删 UA，Cookie 保留
    const r2 = await saveFields(base, 'qoj', { ua: '' });
    assert.equal(r2.body.hasUa, false);
    const afterClear = db.prepare("SELECT value FROM settings WHERE key='ua.qoj'").get();
    assert.equal(afterClear, undefined);
    assert.equal(cookiePlain('cookie.qoj'), 'UOJSESSID=sess-token; cf_clearance=cf-tok');
  });
});

test('cookieFields: 显式空串清空单个 Cookie 项；未知字段被拒绝', async () => {
  await withServer(async (db, base) => {
    await saveFields(base, 'luogu', { uid: '1892580' });

    // 空串 = 显式清空该项（其余保留）
    const r = await saveFields(base, 'luogu', { clientId: '' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.fields, ['_uid'], '显式空串只清空该项，_uid 保留');

    // 全部清空 → 记录被删除
    const r2 = await saveFields(base, 'luogu', { uid: '' });
    assert.equal(r2.body.configured, false);
    assert.equal(cookiePlain('cookie.luogu'), undefined);

    // 未知字段名 → 400（两端字段表必须一致，防止前端改名后静默写错）
    const bad = await saveFields(base, 'qoj', { nope: 'x' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error ?? '', /未知 Cookie 字段/);

    // 旧键名 `session`（UOJSESSID 已改名为 uojsessid）→ 400（防止前端残留旧字段名写坏数据）
    const legacy = await saveFields(base, 'qoj', { session: 'sess-only' });
    assert.equal(legacy.status, 400);
    assert.match(legacy.body.error ?? '', /未知 Cookie 字段/);

    // 未定义字段表的平台 → 400 并提示改用整条提交
    const noForm = await saveFields(base, 'codeforces', { session: 'x' });
    assert.equal(noForm.status, 400);
    assert.match(noForm.body.error ?? '', /未定义字段化 Cookie 表单/);
  });
});

test('cookieFields: 洛谷/代码源字段同样支持单字段增量保存', async () => {
  await withServer(async (db, base) => {
    // 洛谷两项：先只填 clientId，再补 uid
    await saveFields(base, 'luogu', { clientId: 'abc-123' });
    assert.equal(cookiePlain('cookie.luogu'), '__client_id=abc-123');
    await saveFields(base, 'luogu', { uid: '1892580' });
    assert.equal(cookiePlain('cookie.luogu'), '_uid=1892580; __client_id=abc-123');

    // 代码源 raw 字段：裸值与「Cookie: name=value」整段粘贴都能处理，
    // 且前缀剥离必须发生在前端拼装之后（否则会得到 sid=Cookie: sid=x）
    await saveFields(base, 'daimayuan', { sid: 'Cookie: sid=raw-sid-value' });
    assert.equal(cookiePlain('cookie.daimayuan'), 'sid=raw-sid-value');
    // 只传裸值（前端已剥前缀的正常路径）
    await saveFields(base, 'daimayuan', { sid: 'raw-sid-2' });
    assert.equal(cookiePlain('cookie.daimayuan'), 'sid=raw-sid-2');
  });
});

// ---------- Cookie 反查账号（identify） ----------

test('POST /cookies/identify：用已保存凭据反查 handle，并告知是否已绑定', async () => {
  const original = getAdapter('pta');
  let seenCookie = '';
  register({
    platform: 'pta',
    async fetchUserSubmissions() {
      return [];
    },
    problemUrl: () => 'https://pintia.cn',
    async identify(opts) {
      seenCookie = opts.cookie;
      return { ok: true, handle: '1693903232973955072', nickname: 'leonyret', message: 'ok' };
    },
  });
  await withServer(async (db, base) => {
    // 没有任何已保存凭据 → 明确提示，不打适配器
    const none = (await (
      await fetch(`${base}/cookies/identify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ platform: 'pta' }),
      })
    ).json()) as { ok: boolean; message: string };
    assert.equal(none.ok, false);
    assert.match(none.message, /Cookie/);
    assert.equal(seenCookie, '');

    // 桌面壳在「还没绑定账号」时把凭据写到平台级影子值：identify 必须读它
    db.prepare("INSERT INTO settings (key, value) VALUES ('cookie.pta', 'PTASession=tok')").run();
    const first = (await (
      await fetch(`${base}/cookies/identify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ platform: 'pta' }),
      })
    ).json()) as { ok: boolean; handle?: string; nickname?: string; bound: boolean };
    assert.equal(seenCookie, 'PTASession=tok');
    assert.equal(first.ok, true);
    assert.equal(first.handle, '1693903232973955072');
    assert.equal(first.nickname, 'leonyret');
    assert.equal(first.bound, false, '尚未绑定');

    // 绑定后同一识别结果应回 bound=true（桌面壳据此跳过重复绑定）
    db.prepare(
      `INSERT INTO platform_accounts (user_id, platform, handle, enabled) VALUES (?, 'pta', ?, 1)`,
    ).run(DEFAULT_USER_ID, '1693903232973955072');
    const again = (await (
      await fetch(`${base}/cookies/identify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ platform: 'pta' }),
      })
    ).json()) as { bound: boolean };
    assert.equal(again.bound, true);
  });
  if (original) register(original);
});

test('POST /cookies/identify：适配器未实现 identify / 平台非法时给出可读结果', async () => {
  await withServer(async (_db, base) => {
    const bad = await fetch(`${base}/cookies/identify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'nope' }),
    });
    assert.equal(bad.status, 400);

    // codeforces 没有 identify（公开 API 平台）→ 200 + ok:false，不是错误
    const cf = (await (
      await fetch(`${base}/cookies/identify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ platform: 'codeforces' }),
      })
    ).json()) as { ok: boolean; message: string };
    assert.equal(cf.ok, false);
    assert.match(cf.message, /手动填写|无法/);
  });
});
