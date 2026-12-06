/**
 * FSRS 排期（issue #76）的回归：算法本身 + 与复习库路由的接线。
 *
 * 关注三件事：
 * 1. 纯算法与 ts-fsrs 的 FSRS-6 口径一致（稳定度、可提取概率、间隔反解）；
 * 2. 切换算法**不改写已有排期**，只影响下一次反馈；
 * 3. 每次 FSRS 反馈都把 scheduler / 稳定度 / 可提取概率落进 review_events——
 *    否则「这次为什么排到 37 天后」事后无从解释。
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { Server } from 'node:http';
import { createDb, type Db } from '../src/db/index.ts';
import { reviewsRoutes } from '../src/routes/reviews.ts';
import {
  FSRS_DEFAULT_RETENTION,
  fsrsIntervalDays,
  fsrsPreviewIntervals,
  fsrsReview,
  fsrsRetrievability,
  fsrsGradeOfFeedback,
} from '../../shared/src/fsrs.ts';
import { readReviewScheduler, saveReviewScheduler, elapsedDaysSince } from '../src/reviews/scheduler.ts';
import { stageForIntervalDays } from '../src/reviews/schedule.ts';
import { localToday } from '../src/dates.ts';
import { listenForTest } from './test-listen.ts';

let db: Db;
let server: Server;
let base = '';

beforeEach(async () => {
  db = createDb(':memory:');
  const app = express();
  app.use(express.json());
  app.use('/api/reviews', reviewsRoutes(db));
  server = await listenForTest(app);
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
});

function addProblem(key = '1900F'): number {
  return Number(
    db.prepare("INSERT INTO problems (platform, problem_key, title, url) VALUES ('codeforces', ?, ?, ?)")
      .run(key, key, `https://codeforces.com/problemset/problem/${key}`).lastInsertRowid,
  );
}

function addItem(problemId: number): number {
  return Number(
    db.prepare('INSERT INTO review_items (user_id, problem_id, next_due_on) VALUES (1, ?, ?)')
      .run(problemId, localToday()).lastInsertRowid,
  );
}

async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as never };
}

// ---------- 纯算法 ----------

test('可提取概率在 t = S 时正好是 0.9（稳定度的定义）', () => {
  assert.ok(Math.abs(fsrsRetrievability(10, 10) - 0.9) < 0.001);
  assert.ok(fsrsRetrievability(0, 10) > 0.99, '刚复习完几乎必然记得');
  // t = 10·S 时约 0.69（FSRS 的幂律曲线比指数衰减平滑得多），t = 100·S 才降到 0.49
  assert.ok(fsrsRetrievability(100, 10) < 0.75, '远超稳定度之后概率明显下降');
  assert.ok(fsrsRetrievability(1000, 10) < 0.5);
});

test('首次复习按评级建立初始状态，三个按钮的初始稳定度递增', () => {
  const hard = fsrsReview({ stability: null, difficulty: null, elapsedDays: 0, grade: 1 });
  const ok = fsrsReview({ stability: null, difficulty: null, elapsedDays: 0, grade: 3 });
  const easy = fsrsReview({ stability: null, difficulty: null, elapsedDays: 0, grade: 4 });
  assert.equal(hard.retrievability, null, '首次复习没有「上次」，不回可提取概率');
  assert.ok(hard.stability < ok.stability && ok.stability < easy.stability);
  assert.ok(hard.difficulty > easy.difficulty, '勉强记住的题难度更高');
  for (const r of [hard, ok, easy]) assert.ok(r.intervalDays >= 1, '间隔至少 1 天');
});

test('答对会拉长间隔，忘记会明显缩短（同一记忆状态对照）', () => {
  const base0 = { stability: 30, difficulty: 5, elapsedDays: 30 };
  const again = fsrsReview({ ...base0, grade: 1 });
  const good = fsrsReview({ ...base0, grade: 3 });
  const easy = fsrsReview({ ...base0, grade: 4 });
  assert.ok(good.stability > 30, '记住必须让稳定度上升');
  assert.ok(easy.stability > good.stability, 'Easy 的加成高于 Good');
  assert.ok(again.stability <= 30, '忘记不能让稳定度上升');
  assert.ok(again.intervalDays < good.intervalDays);
});

test('最长间隔与目标保留率被真正尊重', () => {
  assert.ok(fsrsIntervalDays(10000, { maximumInterval: 30 }) <= 30);
  const low = fsrsIntervalDays(50, { requestRetention: 0.7 });
  const high = fsrsIntervalDays(50, { requestRetention: 0.97 });
  assert.ok(high < low, '要求记得更牢 → 间隔更短');
  assert.equal(fsrsIntervalDays(0.0001), 1, '再小的稳定度也至少排 1 天');
});

test('三档反馈预览与真正落库的评级一致', () => {
  const input = { stability: 20, difficulty: 5, elapsedDays: 20 };
  const preview = fsrsPreviewIntervals(input);
  assert.equal(preview.hard, fsrsReview({ ...input, grade: 1 }).intervalDays);
  assert.equal(preview.ok, fsrsReview({ ...input, grade: 3 }).intervalDays);
  assert.equal(preview.easy, fsrsReview({ ...input, grade: 4 }).intervalDays);
  assert.equal(fsrsGradeOfFeedback('hard'), 1);
  assert.equal(fsrsGradeOfFeedback('ok'), 3);
  assert.equal(fsrsGradeOfFeedback('easy'), 4);
});

test('elapsedDaysSince：从未复习 / 非法时间戳都按 0 处理', () => {
  const now = new Date('2026-11-20T12:00:00.000Z');
  assert.equal(elapsedDaysSince(null, now), 0);
  assert.equal(elapsedDaysSince('not-a-date', now), 0);
  assert.equal(elapsedDaysSince('2026-11-10T12:00:00.000Z', now), 10);
  assert.equal(elapsedDaysSince('2026-11-25T12:00:00.000Z', now), 0, '时钟回拨不产生负天数');
});

test('stageForIntervalDays：按「不小于」找档位，越界封顶', () => {
  assert.equal(stageForIntervalDays(1), 0);
  assert.equal(stageForIntervalDays(3), 0);
  assert.equal(stageForIntervalDays(4), 1);
  assert.equal(stageForIntervalDays(37), 4);
  assert.equal(stageForIntervalDays(99999), 7);
});

// ---------- 设置读写 ----------

test('默认是阶梯算法；保存 FSRS 后读回同一份配置', () => {
  const defaults = readReviewScheduler(db);
  assert.equal(defaults.scheduler, 'ladder');
  assert.equal(defaults.retention, FSRS_DEFAULT_RETENTION);
  saveReviewScheduler(db, { scheduler: 'fsrs', retention: 0.85, maxInterval: 120 });
  const next = readReviewScheduler(db);
  assert.equal(next.scheduler, 'fsrs');
  assert.equal(next.retention, 0.85);
  assert.equal(next.maxInterval, 120);
});

test('非法配置被拒绝，且不会污染已存值', () => {
  saveReviewScheduler(db, { scheduler: 'fsrs' });
  assert.throws(() => saveReviewScheduler(db, { scheduler: 'anki' }), /scheduler/);
  assert.throws(() => saveReviewScheduler(db, { retention: 0.5 }), /保留率/);
  assert.throws(() => saveReviewScheduler(db, { maxInterval: 0 }), /最长间隔/);
  assert.equal(readReviewScheduler(db).scheduler, 'fsrs');
});

// ---------- 路由接线 ----------

test('GET/POST /api/reviews/scheduler 往返', async () => {
  const before = await api('GET', '/api/reviews/scheduler');
  assert.equal((before.body as { scheduler: string }).scheduler, 'ladder');
  const saved = await api('POST', '/api/reviews/scheduler', { scheduler: 'fsrs', retention: 0.88 });
  assert.equal(saved.status, 200);
  assert.equal((saved.body as { retention: number }).retention, 0.88);
  const bad = await api('POST', '/api/reviews/scheduler', { scheduler: 'nope' });
  assert.equal(bad.status, 400);
});

test('阶梯模式下反馈仍按档位排期（不因新代码改变旧行为）', async () => {
  const pid = addProblem();
  const itemId = addItem(pid);
  const { body } = await api('POST', `/api/reviews/${itemId}/feedback`, { feedback: 'ok' });
  const res = body as { scheduler: string; stage: number; intervalDays: number };
  assert.equal(res.scheduler, 'ladder');
  assert.equal(res.stage, 1);
  assert.equal(res.intervalDays, 7, 'stage0 → stage1 = 7 天');
  const item = db.prepare('SELECT stability, difficulty FROM review_items WHERE id = ?').get(itemId) as {
    stability: number | null;
    difficulty: number | null;
  };
  assert.equal(item.stability, null, '阶梯模式不写 FSRS 状态');
  assert.equal(item.difficulty, null);
});

test('FSRS 模式：反馈推进记忆状态并落审计字段', async () => {
  saveReviewScheduler(db, { scheduler: 'fsrs' });
  const pid = addProblem();
  const itemId = addItem(pid);
  const first = await api('POST', `/api/reviews/${itemId}/feedback`, { feedback: 'ok' });
  const body = first.body as {
    scheduler: string;
    intervalDays: number;
    stability: number;
    difficulty: number;
    retrievability: number | null;
  };
  assert.equal(body.scheduler, 'fsrs');
  assert.ok(body.stability > 0);
  assert.ok(body.difficulty >= 1 && body.difficulty <= 10);
  assert.equal(body.retrievability, null, '首次复习没有可提取概率');
  assert.ok(body.intervalDays >= 1);

  const row = db.prepare('SELECT stability, difficulty, stage FROM review_items WHERE id = ?')
    .get(itemId) as { stability: number; difficulty: number; stage: number };
  assert.ok(Math.abs(row.stability - body.stability) < 1e-9, '状态要落回条目，下次反馈才能接着算');
  assert.equal(row.stage, stageForIntervalDays(body.intervalDays), '档位按实际间隔回填，便于切回阶梯');

  const ev = db.prepare('SELECT scheduler, stability_after, retrievability FROM review_events WHERE review_item_id = ?')
    .get(itemId) as { scheduler: string; stability_after: number; retrievability: number | null };
  assert.equal(ev.scheduler, 'fsrs');
  assert.ok(ev.stability_after > 0);
  assert.equal(ev.retrievability, null);
});

test('FSRS 模式：第二次反馈用上了上次的记忆状态与真实复习间隔', async () => {
  saveReviewScheduler(db, { scheduler: 'fsrs' });
  const pid = addProblem();
  const itemId = addItem(pid);
  await api('POST', `/api/reviews/${itemId}/feedback`, { feedback: 'ok' });
  // 把上次复习时间挪到 10 天前，模拟「过了 10 天才复习」
  const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
  db.prepare('UPDATE review_items SET last_reviewed_at = ? WHERE id = ?').run(tenDaysAgo, itemId);
  const second = await api('POST', `/api/reviews/${itemId}/feedback`, { feedback: 'ok' });
  const body = second.body as { stability: number; retrievability: number | null };
  assert.ok(body.retrievability !== null, '第二次复习要给出当时的可提取概率');
  assert.ok(body.retrievability! > 0 && body.retrievability! < 1);
  assert.ok(body.stability > 0);
});

test('FSRS 模式：困难（Again）后的间隔短于掌握（Good）', async () => {
  saveReviewScheduler(db, { scheduler: 'fsrs' });
  const pidA = addProblem('1900A');
  const pidB = addProblem('1900B');
  const itemA = addItem(pidA);
  const itemB = addItem(pidB);
  // 先用轻松把两题都推到较长的稳定度
  await api('POST', `/api/reviews/${itemA}/feedback`, { feedback: 'easy' });
  await api('POST', `/api/reviews/${itemB}/feedback`, { feedback: 'easy' });
  const hard = await api('POST', `/api/reviews/${itemA}/feedback`, { feedback: 'hard' });
  const good = await api('POST', `/api/reviews/${itemB}/feedback`, { feedback: 'ok' });
  assert.ok(
    (hard.body as { intervalDays: number }).intervalDays < (good.body as { intervalDays: number }).intervalDays,
  );
});

test('切换算法不重排已有到期日，只影响之后的一次反馈', async () => {
  const pid = addProblem();
  const itemId = addItem(pid);
  const due = '2027-03-15';
  db.prepare('UPDATE review_items SET next_due_on = ? WHERE id = ?').run(due, itemId);
  saveReviewScheduler(db, { scheduler: 'fsrs' });
  const item = db.prepare('SELECT next_due_on FROM review_items WHERE id = ?').get(itemId) as { next_due_on: string };
  assert.equal(item.next_due_on, due, '切换算法不能动已有排期');
  await api('POST', `/api/reviews/${itemId}/feedback`, { feedback: 'ok' });
  const after = db.prepare('SELECT next_due_on FROM review_items WHERE id = ?').get(itemId) as { next_due_on: string };
  assert.notEqual(after.next_due_on, due, '下一次反馈才按新算法推进');
});

test('列表条目带上算法标识与 FSRS 预览间隔', async () => {
  saveReviewScheduler(db, { scheduler: 'fsrs' });
  const pid = addProblem();
  addItem(pid);
  await api('POST', `/api/reviews/${pid}/feedback`, { feedback: 'ok' }).catch(() => undefined);
  const list = await api('GET', '/api/reviews');
  const items = list.body as unknown as Array<{
    scheduler: string;
    stability: number | null;
    preview: { hard: number; ok: number; easy: number } | null;
  }>;
  assert.equal(items.length, 1);
  assert.equal(items[0].scheduler, 'fsrs');
  assert.ok(items[0].preview, 'FSRS 模式要算好三种反馈的预览间隔');
  assert.ok(items[0].preview!.hard <= items[0].preview!.easy);
});
