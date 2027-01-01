import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import assert from 'node:assert/strict';
import express from 'express';
import { createDb, type Db } from '../src/db/index.ts';
import { insertNormalized } from '../src/import/importService.ts';
import { historyRoutes } from '../src/routes/history.ts';
import { notesRoutes } from '../src/routes/notes.ts';
import { reviewsRoutes } from '../src/routes/reviews.ts';
import { problemsRoutes } from '../src/routes/problems.ts';
import { listenForTest } from './test-listen.ts';

interface HistoryRow {
  id?: number;
  submissionId?: number;
  problemId: number;
  problemPlatform?: string;
  platform: string;
  sourcePlatform?: string | null;
  account?: string;
  externalId?: string;
  attempts?: number;
  acCount?: number;
  submissionUrl?: string | null;
  identity?: string;
  problemKey: string;
  reviewItemId?: number | null;
  intentCount?: number;
}

interface HistoryResp {
  items: HistoryRow[];
  total: number;
  platforms: Array<{ platform: string; submissions: number; problems: number }>;
}

async function assertOk(res: Response, label: string): Promise<Response> {
  if (res.status !== 200) assert.fail(`${label} 返回 ${res.status}: ${await res.text()}`);
  return res;
}

async function withApp<T>(run: (base: string, db: Db) => Promise<T>): Promise<T> {
  const db = createDb(':memory:');
  try {
    const app = express();
    app.use(express.json());
    app.use('/api/history', historyRoutes(db));
    app.use('/api/notes', notesRoutes(db));
    app.use('/api/reviews', reviewsRoutes(db));
    app.use('/api/problems', problemsRoutes(db));
    const srv = await listenForTest(app);
    try {
      return await run(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`, db);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  } finally {
    db.close();
  }
}

function seedCodeforcesHistory(db: Db) {
  const problem = {
    platform: 'codeforces', problemKey: '1000A', title: 'Codehorses T-shirts', tags: ['greedy'], difficulty: 1200,
  };
  insertNormalized(db, 1, [
    { problem, externalId: '8410001', submittedAt: '2026-12-04T10:00:00.000Z', verdict: 'AC', language: 'C++' },
    { problem, externalId: 'vjudge-2', submittedAt: '2026-12-04T10:05:00.000Z', verdict: 'WA', language: 'C++' },
  ], { account: 'vjudge-user', sourcePlatform: 'vjudge' });
  // 老库尚无 submission_url 时，由提交来源平台现算链接。
  db.exec("UPDATE submissions SET submission_url = NULL WHERE external_id = '8410001'");
}

for (const first of ['luogu', 'vjudge']) {
  test(`写题历史：${first} 先同步，已核实的转发只在原站账号显示，独立 run 仍归 VJudge`, async () => {
    await withApp(async (base, db) => {
      const problem = { platform: 'luogu', problemKey: 'P1908', title: '逆序对', tags: [] };
      const native = { problem, externalId: '81001', submittedAt: '2026-12-04T10:00:00.000Z', verdict: 'AC' as const };
      const via = { ...native, externalId: '91001' };
      const origin = { sourcePlatform: 'luogu', account: 'native' };
      const relay = { sourcePlatform: 'vjudge', account: 'forwarder' };
      const syncOrigin = () => insertNormalized(db, 1, [native], origin);
      const syncRelay = () => insertNormalized(db, 1, [{ ...via, remoteExternalId: native.externalId }], relay);
      for (const sync of first === 'luogu' ? [syncOrigin, syncRelay] : [syncRelay, syncOrigin]) sync();
      insertNormalized(db, 1, [via], relay); // 已核实的 run 缺号重放

      async function history(view: 'submission' | 'problem', scope?: typeof origin) {
        const params = new URLSearchParams({ view, ...scope });
        const response = await assertOk(await fetch(`${base}/api/history/submissions?${params}`), view);
        return await response.json() as HistoryResp;
      }
      for (const view of ['submission', 'problem'] as const) {
        const all = await history(view);
        const own = await history(view, origin);
        const forwarded = await history(view, relay);
        assert.equal(all.total, 1);
        assert.deepEqual(own, all);
        assert.equal(all.platforms[0].submissions, 1);
        assert.equal(forwarded.total, 0);
        assert.deepEqual(forwarded.items, []);
        assert.deepEqual(forwarded.platforms, []);
        if (view === 'submission') {
          const row = own.items[0];
          assert.deepEqual([row.sourcePlatform, row.account, row.externalId], ['luogu', 'native', '81001']);
          assert.equal(row.submissionUrl, 'https://www.luogu.com.cn/record/81001');
        }
      }

      insertNormalized(db, 1, [{ ...via, externalId: '91002', remoteExternalId: '81002' }], relay);
      const independent = await history('submission', relay);
      assert.equal(independent.total, 1);
      assert.equal(independent.items[0].submissionUrl, 'https://vjudge.net/solution/91002');
      assert.equal((await history('submission', origin)).total, 1);
      assert.equal((await history('submission')).total, 2);
      const byProblem = await history('problem');
      assert.equal(byProblem.total, 1);
      assert.deepEqual([byProblem.items[0].attempts, byProblem.items[0].acCount], [2, 2]);
      for (const scope of [origin, relay]) {
        const scoped = await history('problem', scope);
        assert.deepEqual([scoped.items[0].attempts, scoped.items[0].acCount], [1, 1]);
      }
    });
  });
}

test('写题历史：VJudge 转发的 CF 题区分题目平台与提交来源，且两种视图定位一致', async () => {
  await withApp(async (base, db) => {
    seedCodeforcesHistory(db);
    const sub = await (await fetch(`${base}/api/history/submissions?view=submission&order=asc`)).json() as HistoryResp;
    assert.equal(sub.total, 2);
    assert.equal(sub.items.length, 2);
    assert.equal(sub.items[0].submissionUrl, 'https://vjudge.net/solution/8410001');
    assert.notEqual(sub.items[0].submissionId, sub.items[1].submissionId, '同一道题的不同提交不能共用 rowKey');
    assert.notEqual(sub.items[0].id, sub.items[1].id);
    for (const row of sub.items) {
      assert.equal(row.platform, 'codeforces');
      assert.equal(row.problemPlatform, 'codeforces');
      assert.equal(row.sourcePlatform, 'vjudge');
      assert.equal(row.problemKey, '1000A');
      assert.equal(row.identity, 'codeforces:1000a');
    }

    const prob = await (await fetch(`${base}/api/history/submissions?view=problem`)).json() as HistoryResp;
    assert.equal(prob.total, 1);
    assert.equal(prob.items[0].platform, 'codeforces');
    assert.equal(prob.items[0].problemPlatform, 'codeforces');
    assert.equal(prob.items[0].problemId, sub.items[0].problemId);

    // 题目平台筛选与提交来源筛选分开：都不再把 VJudge 转发题归到错误平台。
    const byProblem = await (await fetch(`${base}/api/history/submissions?view=submission&platform=codeforces`)).json() as HistoryResp;
    assert.equal(byProblem.total, 2);
    const wrongProblem = await (await fetch(`${base}/api/history/submissions?view=submission&platform=vjudge`)).json() as HistoryResp;
    assert.equal(wrongProblem.total, 0);
    const bySource = await (await fetch(`${base}/api/history/submissions?view=submission&sourcePlatform=vjudge`)).json() as HistoryResp;
    assert.equal(bySource.total, 2);
    const wrongSource = await (await fetch(`${base}/api/history/submissions?view=submission&sourcePlatform=codeforces`)).json() as HistoryResp;
    assert.equal(wrongSource.total, 0);
    const scoped = await (await fetch(`${base}/api/history/submissions?view=problem&platform=codeforces&sourcePlatform=vjudge&account=vjudge-user`)).json() as HistoryResp;
    assert.equal(scoped.total, 1);
  });
});

test('写题历史：逐条视图的题目平台可直接加入复习、保存笔记并记录卡点', async () => {
  await withApp(async (base, db) => {
    seedCodeforcesHistory(db);
    const sub = await (await fetch(`${base}/api/history/submissions?view=submission&order=asc`)).json() as HistoryResp;
    const row = sub.items[0];
    const target = `${row.platform}/${row.problemKey}`;

    // 1) 加入复习：修复前逐条视图用 vjudge/1000A 会 404。
    const reviewRes = await fetch(`${base}/api/reviews`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: row.platform, problemKey: row.problemKey }),
    });
    const review = await (await assertOk(reviewRes, '加入复习')).json() as { alreadyInQueue: boolean };
    assert.equal(review.alreadyInQueue, false);

    // 2) 保存题目笔记并批量读摘要：两种视图都能看到同一份笔记。
    const noteRes = await fetch(`${base}/api/notes/problem/${encodeURIComponent(row.platform!)}/${encodeURIComponent(row.problemKey)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '关键性质：分类后贪心匹配。' }),
    });
    const saved = await (await assertOk(noteRes, '保存笔记')).json() as { hasNote: boolean; revision: number };
    assert.equal(saved.hasNote, true);
    assert.equal(saved.revision, 1);

    const summariesRes = await fetch(`${base}/api/notes/summaries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ problems: [{ platform: row.platform, problemKey: row.problemKey }] }),
    });
    const summaries = await summariesRes.json() as { problems: Record<string, { summary: string }> };
    assert.match(summaries.problems[row.identity!]!.summary, /关键性质/);

    // 3) 记录卡点：仍用题目平台，不落到 VJudge 伪题号上。
    const intentRes = await fetch(`${base}/api/problems/${encodeURIComponent(row.platform!)}/${encodeURIComponent(row.problemKey)}/intent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ outcome: 'upsolved' }),
    });
    await assertOk(intentRes, '记录卡点');

    // 回到两种历史视图核对：复习状态、卡点聚合都已出现。
    for (const view of ['submission', 'problem']) {
      const latest = await (await fetch(`${base}/api/history/submissions?view=${view}`)).json() as HistoryResp;
      const item = latest.items.find((r) => r.problemId === row.problemId)!;
      assert.ok(item, `${view} 视图找不到 ${target}`);
      assert.notEqual(item.reviewItemId, null, `${view} 视图未显示已在复习队列`);
      assert.equal(item.intentCount, 1, `${view} 视图卡点聚合缺失`);
    }
  });
});
