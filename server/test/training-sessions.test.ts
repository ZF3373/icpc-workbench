import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { createDb, type Db } from '../src/db/index.ts';
import { activeTraining, finishTraining, initTraining, listTraining, startTraining, trainingSummary, TrainingError } from '../src/training/sessions.ts';
import { historyRoutes } from '../src/routes/history.ts';
import { trainingRoutes } from '../src/routes/training.ts';
import { listenForTest } from './test-listen.ts';
import { storeContestProblemSet } from '../src/contests/problemSetCache.ts';

const START = Date.parse('2026-10-20T10:00:00.000Z');
const INPUT = { account: 'main', contestId: '1760', durationMinutes: 120 };

function setup(): Db {
  const db = createDb(':memory:');
  initTraining(db);
  db.prepare("INSERT INTO platform_accounts(user_id, platform, handle) VALUES (1, 'codeforces', 'main'), (1, 'codeforces', 'alt')").run();
  for (const key of ['1760A', '1760B', '17601A']) {
    db.prepare("INSERT INTO problems(platform, problem_key, title, url) VALUES ('codeforces', ?, ?, ?)")
      .run(key, `题 ${key}`, `https://codeforces.com/contest/${key === '17601A' ? '17601' : '1760'}/problem/${key.endsWith('B') ? 'B' : 'A'}`);
  }
  return db;
}

function submit(db: Db, account: string, problemKey: string, verdict: string, time: number, id: string) {
  const problem = db.prepare("SELECT id FROM problems WHERE platform = 'codeforces' AND problem_key = ?").get(problemKey) as { id: number };
  db.prepare("INSERT INTO submissions(user_id, platform, account, problem_id, verdict, submitted_at, external_id) VALUES (1, 'codeforces', ?, ?, ?, ?, ?)")
    .run(account, problem.id, verdict, new Date(time).toISOString(), id);
}

test('模拟计时：以持久化起点和wall clock恢复，不依赖前端tick', () => {
  const db = setup();
  try {
    const s = startTraining(db, INPUT, START + 510);
    assert.equal(s.startedAt, '2026-10-20T10:00:00.000Z');
    assert.equal(activeTraining(db, START + 60_000)?.id, s.id);
    assert.equal(activeTraining(db, START + 120 * 60_000)?.status, 'elapsed');
    assert.equal(listTraining(db, START + 30_000)[0]?.deadlineAt, '2026-10-20T12:00:00.000Z');
    initTraining(db);
    assert.equal(activeTraining(db, START + 61_000)?.startedAt, s.startedAt);
  } finally { db.close(); }
});

test('模拟计时：真实文件库关闭并重开后继续运行，表初始化不清空历史', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icpc-training-test-'));
  const file = path.join(dir, 'data.db');
  let db = createDb(file);
  try {
    initTraining(db);
    db.prepare("INSERT INTO platform_accounts(user_id, platform, handle) VALUES (1, 'codeforces', 'main')").run();
    db.prepare("INSERT INTO problems(platform, problem_key, title) VALUES ('codeforces', '1760A', '题 A')").run();
    const s = startTraining(db, INPUT, START);
    db.close();
    db = createDb(file);
    initTraining(db);
    const resumed = activeTraining(db, START + 3600_000);
    assert.equal(resumed?.id, s.id);
    assert.equal(resumed?.status, 'running');
    assert.equal(resumed?.deadlineAt, s.deadlineAt);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('模拟计时：双击同请求幂等，其他账号或场次不能覆盖正在运行的训练', () => {
  const db = setup();
  try {
    const first = startTraining(db, INPUT, START);
    const second = startTraining(db, INPUT, START + 1000);
    assert.equal(second.id, first.id);
    assert.throws(() => startTraining(db, { ...INPUT, account: 'alt' }, START + 2000), (e: unknown) => e instanceof TrainingError && e.status === 409);
    assert.equal(listTraining(db).length, 1);
  } finally { db.close(); }
});

test('模拟计时：到期后新开训练，旧记录按预定截止时间结算', () => {
  const db = setup();
  try {
    const first = startTraining(db, INPUT, START);
    const second = startTraining(db, INPUT, START + 121 * 60_000);
    assert.notEqual(second.id, first.id);
    const old = listTraining(db).find(row => row.id === first.id)!;
    assert.equal(old.finishedAt, first.deadlineAt);
    assert.equal(activeTraining(db, START + 122 * 60_000)?.id, second.id);
  } finally { db.close(); }
});

test('模拟计时：窗口只算所选账号、所选比赛，旧AC和截止时刻AC不冒充本次成果', () => {
  const db = setup();
  try {
    storeContestProblemSet(db, 'codeforces', '1760', [{ id: '1760A' }, { id: '1760B' }]);
    const s = startTraining(db, INPUT, START);
    submit(db, 'main', '1760A', 'AC', START - 1000, 'before');
    submit(db, 'main', '1760A', 'WA', START, 'at-start');
    submit(db, 'alt', '1760A', 'AC', START + 1000, 'other-account');
    submit(db, 'main', '17601A', 'AC', START + 2000, 'other-contest');
    submit(db, 'main', '1760B', 'AC', START + 60_000, 'during');
    submit(db, 'main', '1760B', 'AC', START + 90_000, 'repeat');
    submit(db, 'main', '1760A', 'AC', START + 120 * 60_000, 'at-deadline');
    const summary = trainingSummary(db, s.id, START + 130 * 60_000);
    assert.equal(summary.submissionCount, 3);
    assert.equal(summary.acceptedCount, 1);
    assert.equal(summary.attemptedCount, 2);
    assert.equal(summary.problemSetKnown, true);
    const a = summary.problems.find(p => p.problemKey === '1760A')!;
    assert.equal(a.solvedBefore, true);
    assert.equal(a.accepted, false);
    assert.equal(a.attempts, 1);
    assert.equal(summary.problems.find(p => p.problemKey === '1760B')?.firstAcceptedMinutes, 1);
    assert.deepEqual([...new Set(summary.submissions.map(row => row.account))], ['main']);
  } finally { db.close(); }
});

test('模拟计时：提前结束可重复调用，后续同步不扩张训练时间窗', () => {
  const db = setup();
  try {
    const s = startTraining(db, INPUT, START);
    submit(db, 'main', '1760A', 'AC', START + 1000, 'during');
    const first = finishTraining(db, s.id, START + 2000);
    const second = finishTraining(db, s.id, START + 6000);
    assert.equal(first.finishedAt, second.finishedAt);
    submit(db, 'main', '1760B', 'AC', START + 3000, 'after');
    assert.equal(trainingSummary(db, s.id, START + 7000).acceptedCount, 1);
    assert.equal(activeTraining(db), null);
  } finally { db.close(); }
});

test('模拟计时：同步时间只表示窗口结束后拉取，不承诺平台提交完整', () => {
  const db = setup();
  try {
    const s = startTraining(db, INPUT, START);
    finishTraining(db, s.id, START + 2000);
    assert.equal(trainingSummary(db, s.id, START + 7000).syncedAfterWindow, false);
    db.prepare("UPDATE platform_accounts SET last_sync_at = ? WHERE handle = 'main'").run(new Date(START + 3000).toISOString());
    assert.equal(trainingSummary(db, s.id, START + 7000).syncedAfterWindow, true);
  } finally { db.close(); }
});

test('模拟计时：days同步不推进账号游标时仍能看到最近成功同步时点', () => {
  const db = setup();
  try {
    const s = startTraining(db, INPUT, START);
    finishTraining(db, s.id, START + 2000);
    db.prepare(`INSERT INTO sync_runs(user_id, platform, handle, started_at, finished_at, mode, status)
      VALUES (1, 'codeforces', 'main', ?, ?, 'days', 'ok')`).run(new Date(START + 3000).toISOString(), new Date(START + 4000).toISOString());
    const summary = trainingSummary(db, s.id, START + 7000);
    assert.equal(summary.syncedAfterWindow, true);
    assert.equal(summary.lastSyncAt, new Date(START + 4000).toISOString());
  } finally { db.close(); }
});

test('模拟计时：没有官方题单时保留未知总题数，不能当作全场已完成', () => {
  const db = setup();
  try {
    const s = startTraining(db, INPUT, START);
    const summary = trainingSummary(db, s.id, START + 7000);
    assert.equal(summary.problemSetKnown, false);
    assert.equal(summary.problems.length, 2);
    assert.equal(summary.submissionCount, 0);
  } finally { db.close(); }
});

test('模拟计时：官方题单已知时不把陈旧题库成员计入全场', () => {
  const db = setup();
  try {
    storeContestProblemSet(db, 'codeforces', '1760', [{ id: '1760A' }]);
    const s = startTraining(db, INPUT, START);
    submit(db, 'main', '1760B', 'AC', START + 1000, 'stale');
    const summary = trainingSummary(db, s.id, START + 7000);
    assert.equal(summary.problemSetKnown, true);
    assert.deepEqual(summary.problems.map(p => p.problemKey), ['1760A']);
    assert.equal(summary.acceptedCount, 0);
    assert.equal(summary.submissionCount, 0);
  } finally { db.close(); }
});

test('模拟计时：拒绝非法编号、未绑定账号、非整数时长、未入库比赛和其他平台', () => {
  const db = setup();
  try {
    for (const input of [null, {}, { ...INPUT, contestId: '../1760' }, { ...INPUT, contestId: '99999' },
      { ...INPUT, account: 'missing' }, { ...INPUT, durationMinutes: '120' }, { ...INPUT, durationMinutes: 29 },
      { ...INPUT, durationMinutes: 600.5 }, { ...INPUT, platform: 'atcoder' }]) {
      assert.throws(() => startTraining(db, input, START), TrainingError);
    }
    assert.equal(activeTraining(db), null);
  } finally { db.close(); }
});

test('模拟训练API：并发开始同请求返回同一记录，非法编号400，不存在404', async () => {
  const db = setup(); let srv: Server | undefined;
  try {
    const app = express(); app.use(express.json()); app.use('/api/training', trainingRoutes(db));
    srv = await listenForTest(app);
    const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}/api/training`;
    const responses = await Promise.all([0, 1, 2].map(() => fetch(`${base}/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(INPUT) })));
    const bodies = await Promise.all(responses.map(r => r.json() as Promise<{ session: { id: number } }>));
    assert.ok(responses.every(r => r.ok));
    assert.equal(new Set(bodies.map(b => b.session.id)).size, 1);
    assert.equal((await fetch(`${base}/sessions/abc`)).status, 400);
    assert.equal((await fetch(`${base}/sessions/999999`)).status, 404);
    const finishResponse = await fetch(`${base}/sessions/${bodies[0]!.session.id}/finish`, { method: 'POST' });
    assert.equal(finishResponse.status, 200);
    assert.equal((await finishResponse.json() as { session: { status: string } }).session.status, 'finished');
  } finally { if (srv) await new Promise<void>(resolve => srv!.close(() => resolve())); db.close(); }
});

test('赛事时间线：同一比赛账号保留，practice不冒充赛时，虚拟赛不套官方开赛用时', async () => {
  const db = setup(); let srv: Server | undefined;
  try {
    submit(db, 'main', '1760A', 'WA', START + 1000, 'contest');
    submit(db, 'alt', '1760A', 'AC', START + 2000, 'virtual');
    submit(db, 'main', '1760B', 'AC', START + 3000, 'practice');
    db.prepare("UPDATE submissions SET context = external_id").run();
    db.prepare(`INSERT INTO participated_contests(user_id,platform,account,contest_id,name,start_ms,end_ms,official_window,fetched_at)
      VALUES (1,'codeforces','main','1760','Round 1760',?,?,1,datetime('now'))`).run(START, START + 7_200_000);
    const app = express(); app.use('/api/history', historyRoutes(db));
    srv = await listenForTest(app);
    const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}/api/history/submissions?view=submission&contestKey=codeforces:1760&order=asc`;
    const response = await fetch(base);
    assert.equal(response.status, 200);
    const data = await response.json() as { total: number; contest: { startMs: number }; items: Array<{ account: string; context: string }> };
    assert.equal(data.total, 3);
    assert.deepEqual(data.items.map(row => row.context), ['contest', 'virtual', 'practice']);
    assert.equal(data.items[1]?.account, 'alt');
    assert.equal(data.contest.startMs, START);
  } finally { if (srv) await new Promise<void>(resolve => srv!.close(() => resolve())); db.close(); }
});
