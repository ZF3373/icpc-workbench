import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchShumengBank, type BankCursor } from '../src/adapters/problemBank.ts';

/**
 * 曙梦 OJ 题库拉取测试（Hydro 整表 JSON）。
 *
 * 站点实测（2026-11-29）：GET /p?page=N + Accept:application/json →
 * `{ pcount: 450, ppcount: 9, pdocs: [{docId, pid, title, tag, nSubmit, nAccept, difficulty}] }`，每页 50。
 * 与 DashOJ 的关键差异：落库题号用 **pid 语义题号**（AAA1000 / thu1001），不是 docId；
 * 增量游标仍按 docId（Hydro 对题目追加的物理顺序）推进。
 */

const PAGE = 50;

function mockSite(total: number): { fetchFn: typeof fetch; requestedPages: number[]; ppcount: number } {
  const ppcount = Math.max(1, Math.ceil(total / PAGE));
  const docs = Array.from({ length: total }, (_, i) => {
    const docId = i + 1;
    return {
      docId,
      pid: `THU${String(docId).padStart(4, '0')}`,
      title: `机试题 ${docId}`,
      difficulty: 3, // 站点手工难度，避开 hydroDifficulty 复算
      nSubmit: 100,
      nAccept: 50,
      tag: ['清华机试'],
    };
  });
  const requestedPages: number[] = [];
  const fetchFn = async (input: string | URL | Request): Promise<Response> => {
    const u = String(input);
    const page = Number(/page=(\d+)/.exec(u)?.[1] ?? 1);
    requestedPages.push(page);
    const slice = docs.slice((page - 1) * PAGE, page * PAGE);
    return new Response(JSON.stringify({ pcount: total, ppcount, pdocs: slice }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchFn: fetchFn as typeof fetch, requestedPages, ppcount };
}

test('shumeng bank: 无游标 = 全量扫描，题号用 pid、链接用 /p/{pid}', async () => {
  const site = mockSite(120); // 3 页
  const r = await fetchShumengBank(site.fetchFn, { pageDelayMs: 0 });
  assert.equal(r.platform, 'shumeng');
  assert.equal(r.problems.length, 120);
  assert.equal(r.total, 120);
  assert.deepEqual(r.cursor, { maxDocId: 120, pcount: 120 } satisfies BankCursor);
  assert.deepEqual(site.requestedPages, [1, 2, 3]);
  assert.equal(r.problems[0].problemKey, 'THU0001');
  assert.equal(r.problems[0].url, 'https://oj.shumeng.tech/p/THU0001');
  assert.deepEqual(r.problems[0].tags, ['清华机试']);
  // 1-10 手工档位 → CF rating（曙梦单独校准：难度 3 → 1400）
  assert.equal(r.problems[0].difficulty, 1400);
  assert.equal(r.problems[0].nativeDifficulty, '3');
  assert.equal(r.problems[0].difficultyScale, 'hydro-1-10');
});

test('shumeng bank: 增量且无新增 → 空结果，只打首页+尾页', async () => {
  const site = mockSite(120);
  const r = await fetchShumengBank(site.fetchFn, {
    pageDelayMs: 0,
    incrementalFrom: { maxDocId: 120, pcount: 120 },
  });
  assert.equal(r.problems.length, 0);
  assert.deepEqual(r.cursor, { maxDocId: 120, pcount: 120 });
  assert.deepEqual(site.requestedPages, [1, 3]);
});

test('shumeng bank: 尾部新增只收 docId > 游标的题，游标前移', async () => {
  const site = mockSite(140); // 第 3 页 = docId 101..140
  const r = await fetchShumengBank(site.fetchFn, {
    pageDelayMs: 0,
    incrementalFrom: { maxDocId: 120, pcount: 120 },
  });
  assert.equal(r.problems.length, 20);
  assert.equal(r.problems[0].problemKey, 'THU0121');
  assert.equal(r.problems[19].problemKey, 'THU0140');
  assert.deepEqual(r.cursor, { maxDocId: 140, pcount: 140 });
});

test('shumeng bank: 总数下降（删题）→ 全量重扫并回落游标', async () => {
  const site = mockSite(100);
  const r = await fetchShumengBank(site.fetchFn, {
    pageDelayMs: 0,
    incrementalFrom: { maxDocId: 120, pcount: 120 },
  });
  assert.equal(r.problems.length, 100);
  assert.deepEqual(r.cursor, { maxDocId: 100, pcount: 100 });
});

test('shumeng bank: 非 JSON 响应给出可读错误', async () => {
  const fetchFn = async () => new Response('<html>challenge</html>', {
    status: 200,
    headers: { 'content-type': 'text/html' },
  });
  await assert.rejects(
    () => fetchShumengBank(fetchFn as typeof fetch, { pageDelayMs: 0 }),
    /曙梦 OJ题库接口返回非 JSON/,
  );
});
