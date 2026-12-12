import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createLuoguAdapter,
  fetchWithChallenge,
  __resetLuoguChallengeJarForTest,
} from '../src/adapters/luogu.ts';
import { createNowcoderAdapter } from '../src/adapters/nowcoder.ts';
import { ManualImportRequiredError } from '../src/adapters/types.ts';
import { getAdapter } from '../src/adapters/index.ts';
import { registerFixturePlatforms } from './helpers/fixturePlatforms.ts';

function router(
  handlers: Record<string, (url: string) => unknown>,
): typeof fetch {
  return async (input: string | URL | Request) => {
    const u = String(input);
    for (const [prefix, handler] of Object.entries(handlers)) {
      if (u.includes(prefix)) {
        const v = handler(u);
        if (typeof v === 'string') return new Response(v, { status: 200 });
        if (v && typeof v === 'object' && 'status' in v) {
          const r = v as { status: number; body: string; headers?: Record<string, string> };
          return new Response(r.body, {
            status: r.status,
            headers: r.headers ?? {},
          });
        }
        return new Response(JSON.stringify(v), { status: 200 });
      }
    }
    if (u.includes('submission-history')) return Response.json({ code: 0, data: { records: [] } });
    if (u.includes('contest-joined-history')) return Response.json({ code: 0, data: { dataList: [], pageInfo: { pageCount: 0 } } });
    return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
  };
}

const COOKIE = '__client_id=abc; _uid=123';

// ---------- 洛谷 ----------

test('luogu: without cookie throws ManualImportRequiredError, url works', async () => {
  const adapter = createLuoguAdapter();
  await assert.rejects(() => adapter.fetchUserSubmissions('uid'), ManualImportRequiredError);
  assert.equal(
    adapter.problemUrl({ problemKey: 'P1001' }),
    'https://www.luogu.com.cn/problem/P1001',
  );
});

test('luogu: checkAuth reports valid cookie via record/list self-check', async () => {
  const fetchFn = router({
    'record/list': (url) => {
      // 检测应从 Cookie 提取 _uid 并走同步同款接口
      assert.ok(url.includes('user=123'), 'checkAuth should use _uid from cookie');
      return { code: 200, currentData: { records: { result: [] } } };
    },
  });
  const adapter = createLuoguAdapter(fetchFn);
  const r = await adapter.checkAuth!({ cookie: COOKIE, csrf: 'tok' });
  assert.equal(r.ok, true);
});

test('luogu: checkAuth works with new Lentille structure (data.data.records)', async () => {
  // 洛谷升级 Lentille 管线后，_contentOnly=1 失效，需 x-lentille-request: content-only 请求头
  // 响应结构从 data.currentData.records 变为 data.data.records
  const fetchFn = router({
    'record/list': () => ({
      code: 200,
      data: { records: { result: [{ id: 1, status: 12, submitTime: 1700000000 }] } },
    }),
  });
  const adapter = createLuoguAdapter(fetchFn);
  const r = await adapter.checkAuth!({ cookie: COOKIE });
  assert.equal(r.ok, true);
});

test('luogu: checkAuth reports invalid cookie missing _uid', async () => {
  const adapter = createLuoguAdapter(router({}));
  const r = await adapter.checkAuth!({ cookie: '__client_id=abc' });
  assert.equal(r.ok, false);
  assert.match(r.message, /缺少 _uid/);
});

test('luogu: checkAuth reports expired cookie on 302 without fresh C3VK', async () => {
  const fetchFn = router({
    'record/list': () => ({ status: 302, body: '' }),
  });
  const adapter = createLuoguAdapter(fetchFn);
  const r = await adapter.checkAuth!({ cookie: COOKIE });
  assert.equal(r.ok, false);
  assert.match(r.message, /Cookie 无效或已过期/);
});

test('luogu: checkAuth reports non-JSON response as invalid', async () => {
  const fetchFn = router({
    'record/list': () => ({ status: 200, body: '<html>login page</html>' }),
  });
  const adapter = createLuoguAdapter(fetchFn);
  const r = await adapter.checkAuth!({ cookie: COOKIE });
  assert.equal(r.ok, false);
  assert.match(r.message, /返回非 JSON/);
});

test('luogu: checkAuth reports abnormal structure as invalid', async () => {
  const fetchFn = router({
    'record/list': () => ({ code: 403, currentData: null }),
  });
  const adapter = createLuoguAdapter(fetchFn);
  const r = await adapter.checkAuth!({ cookie: COOKIE });
  assert.equal(r.ok, false);
  assert.match(r.message, /结构异常/);
});

test('luogu: checkAuth tolerates network failure', async () => {
  const fetchFn = (async () => {
    throw new Error('fetch failed');
  }) as typeof fetch;
  const adapter = createLuoguAdapter(fetchFn);
  const r = await adapter.checkAuth!({ cookie: COOKIE });
  assert.equal(r.ok, false);
  assert.match(r.message, /网络异常/);
});

test('luogu: with cookie normalizes records and problem info', async () => {
  const fetchFn = router({
    'record/list': (url) => {
      const page = new URL(url).searchParams.get('page');
      if (page !== '1') {
        return { code: 200, currentData: { records: { result: [] } } };
      }
      return {
        code: 200,
        currentData: {
          records: {
            result: [
              // language 线上真实形态是数字 langId（洛谷不给名称字典）：夹具必须照实写，
              // 早先写成 'C++17' 字符串让「数字被存成 "34.0"」的 bug 一路漏测
              { id: 9001, status: 12, submitTime: 1700000000000, language: 34, problem: { pid: 'P1001', title: 'A+B Problem', difficulty: 2 } },
              { id: 9002, status: 14, submitTime: 1700000100000, language: 2, problem: { pid: 'P1002' } },
              { id: 9003, status: 11, submitTime: 1700000200000, problem: { pid: 'P1003' } },
              { id: 9004, status: 1, submitTime: 1700000300000, problem: { pid: 'P1004' } }, // 评测中：应被过滤
            ],
          },
        },
      };
    },
    '/problem/': (url) => {
      const pid = url.includes('P1001') ? 'P1001' : url.includes('P1002') ? 'P1002' : 'P1003';
      // 线上 Lentille 接口真实结构：data.problem（非 currentData），标题字段为 name（非 title）
      // tags 为 tag id 数组，经 /_lfe/tags 字典转名称
      return {
        code: 200,
        data: {
          problem: {
            pid,
            name: pid === 'P1001' ? 'A+B Problem' : `T ${pid}`,
            difficulty: pid === 'P1001' ? 2 : undefined,
            tags: pid === 'P1001' ? [42, 108] : [],
          },
        },
      };
    },
    '_lfe/tags': () => ({
      tags: [
        { id: 42, name: '入门' },
        { id: 108, name: '模拟' },
      ],
    }),
  });
  const adapter = createLuoguAdapter(fetchFn);
  const rows = await adapter.fetchUserSubmissions('123', { cookie: COOKIE, csrf: 'tok' });

  assert.equal(rows.length, 3); // 9004（评测中）被过滤
  const r0 = rows[0];
  assert.equal(r0.verdict, 'AC'); // status 12 = AC
  assert.equal(r0.problem.problemKey, 'P1001');
  assert.equal(r0.problem.title, 'A+B Problem');
  assert.equal(r0.problem.difficulty, 1000); // 洛谷难度 2（普及-）→ CF 1000（统一实测表：2 → 1000）
  assert.equal(r0.problem.nativeDifficulty, '2');
  assert.equal(r0.problem.difficultyScale, 'luogu-2026-06');
  assert.deepEqual(r0.problem.tags, ['入门', '模拟']);
  assert.equal(r0.problem.url, 'https://www.luogu.com.cn/problem/P1001');
  // 数字 langId 归一为整数字符串（不得出现 "34.0"），缺失语言的行不下发该键
  assert.equal(r0.language, '34');
  assert.equal(rows[1].language, '2');
  assert.equal('language' in rows[2], false);
  assert.equal(r0.externalId, '9001');
  assert.equal(new Date(r0.submittedAt).toISOString(), new Date(1700000000000).toISOString());
  assert.equal(rows[1].verdict, 'WA'); // status 14 = Unaccepted → WA
  assert.equal(rows[1].problem.title, 'T P1002');
  assert.equal('difficulty' in rows[1].problem, false); // 无难度时不写入
  assert.equal(rows[2].verdict, 'RE'); // status 11 = UKE → RE
});

test('luogu: fetchUserSubmissions works with new Lentille structure (data.data.records)', async () => {
  // 洛谷升级 Lentille 管线后响应结构从 data.currentData.records 变为 data.data.records
  const fetchFn = router({
    'record/list': (url) => {
      const page = new URL(url).searchParams.get('page');
      if (page !== '1') return { code: 200, data: { records: { result: [] } } };
      return {
        code: 200,
        data: {
          records: {
            result: [
              { id: 9301, status: 12, submitTime: 1700000000000, problem: { pid: 'P1001', difficulty: 2 } },
            ],
          },
        },
      };
    },
    '/problem/': () => ({ code: 200, data: { problem: { pid: 'P1001', difficulty: 2, tags: [] } } }),
    '_lfe/tags': () => ({ tags: [] }),
  });
  const adapter = createLuoguAdapter(fetchFn);
  const rows = await adapter.fetchUserSubmissions('123', { cookie: COOKIE });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].externalId, '9301');
  assert.equal(rows[0].verdict, 'AC');
});

test('luogu: 补全连续 2 个整页已知即收尾（回归：曾空扫满 30 页预算）', async () => {
  // 实测：库中已有全部提交时，补全模式旧实现会翻满页数预算（默认 30 次请求、0 新增）
  let calls = 0;
  const fetchFn = router({
    'record/list': (url) => {
      calls += 1;
      const page = Number(new URL(url).searchParams.get('page'));
      return {
        code: 200,
        data: {
          records: {
            result: [0, 1].map((i) => ({
              id: page * 1000 + i,
              status: 12,
              submitTime: 1_700_000_000 - i,
              problem: { pid: `P${page}${i}`, difficulty: 3, tags: [] },
            })),
          },
        },
      };
    },
  });
  const known = new Set(['1000', '1001', '2000', '2001', '3000', '3001']);
  const opts: { cookie: string; knownExternalIds: Set<string>; backfill: boolean; maxSubmissions: number; pageDelayMs: number; truncated?: boolean } = {
    cookie: COOKIE,
    knownExternalIds: known,
    backfill: true,
    maxSubmissions: 100, // 预算 = ⌈100/20⌉×2 = 10 页
    pageDelayMs: 0,
  };
  const rows = await createLuoguAdapter(fetchFn).fetchUserSubmissions('123', opts);
  assert.equal(rows.length, 0);
  assert.equal(calls, 2, '连续 2 个整页已知即停（旧实现会请求满 10 页）');
  assert.equal(opts.truncated, undefined, '补全到尽头不算截断');
});

test('luogu: 已知提交的平台侧题号变化（比赛 T 号 → 赛后正式 P 号）→ 重发该行', async () => {
  // 洛谷比赛题赛后转正：record/list 对同一提交号改发 P 号。若已知行仍被直接跳过，
  // 写入层永远看不到键变化，提交会永久指向失效的 T 号死链（issue：比赛同步题链接打不开）。
  const fetchFn = router({
    'record/list': (url) => {
      const page = new URL(url).searchParams.get('page');
      if (page !== '1') return { code: 200, data: { records: { result: [] } } };
      return {
        code: 200,
        data: {
          records: {
            result: [
              { id: 9301, status: 12, submitTime: 1700000000, problem: { pid: 'P17538', difficulty: 5 } },
            ],
          },
        },
      };
    },
    '/problem/': () => ({ code: 200, data: { problem: { pid: 'P17538', difficulty: 5, name: '音符方阵', tags: [] } } }),
    '_lfe/tags': () => ({ tags: [] }),
  });
  const adapter = createLuoguAdapter(fetchFn);
  const opts = (keys?: Map<string, string>) => ({
    cookie: COOKIE,
    knownExternalIds: new Set(['9301']),
    ...(keys ? { knownProblemKeys: keys } : {}),
  });
  // 库中仍是 T 号、平台改发 P 号 → 重发
  const rows = await adapter.fetchUserSubmissions('123', opts(new Map([['9301', 'T685864']])));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].problem.problemKey, 'P17538');
  assert.equal(rows[0].problem.title, '音符方阵');
  assert.equal(rows[0].problem.url, 'https://www.luogu.com.cn/problem/P17538');
  // 题号未变 → 维持整页已知跳过语义
  const same = await adapter.fetchUserSubmissions('123', opts(new Map([['9301', 'P17538']])));
  assert.equal(same.length, 0);
  // 未注入 knownProblemKeys（旧调用方）→ 维持跳过语义
  const legacy = await adapter.fetchUserSubmissions('123', opts());
  assert.equal(legacy.length, 0);
});

test('luogu: 秒级 submitTime 正确转毫秒（回归：曾被当毫秒解析全部落回 1970）', async () => {
  // 线上实测洛谷 record.submitTime 是 10 位秒级时间戳
  const fetchFn = router({
    'record/list': (url) => {
      const page = new URL(url).searchParams.get('page');
      if (page !== '1') return { code: 200, currentData: { records: { result: [] } } };
      return {
        code: 200,
        currentData: {
          records: {
            result: [
              { id: 9101, status: 12, submitTime: 1790000000, problem: { pid: 'P1001', difficulty: 2 } },
            ],
          },
        },
      };
    },
    '/problem/': () => ({ code: 200, data: { problem: { pid: 'P1001', difficulty: 2, tags: [] } } }),
    '_lfe/tags': () => ({ tags: [] }),
  });
  const adapter = createLuoguAdapter(fetchFn);
  const rows = await adapter.fetchUserSubmissions('123', { cookie: COOKIE });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].submittedAt, new Date(1790000000 * 1000).toISOString());
});

test('luogu: 题目页返回 data.problem.name（无 title）时标题取 name 而非退化 pid', async () => {
  // 回归：LuoguProblem 曾缺 name 字段，fetchProblemInfo 只读 p.title 得到 undefined，
  // 标题退化为 pid。线上 Lentille 接口标题字段为 name，需兼容取值。
  const fetchFn = router({
    'record/list': (url) => {
      const page = new URL(url).searchParams.get('page');
      if (page !== '1') return { code: 200, currentData: { records: { result: [] } } };
      return {
        code: 200,
        currentData: {
          records: {
            result: [
              { id: 9201, status: 12, submitTime: 1700000000000, problem: { pid: 'P3372' } },
            ],
          },
        },
      };
    },
    '/problem/': () => ({
      code: 200,
      data: { problem: { pid: 'P3372', name: '【模板】线段树 1', difficulty: 4, tags: [42, 523] } },
    }),
    '_lfe/tags': () => ({ tags: [{ id: 42, name: '线段树' }, { id: 523, name: '模板题' }] }),
  });
  const adapter = createLuoguAdapter(fetchFn);
  const rows = await adapter.fetchUserSubmissions('123', { cookie: COOKIE });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].problem.title, '【模板】线段树 1', '标题应取 name 而非退化成 pid');
  assert.deepEqual(rows[0].problem.tags, ['线段树', '模板题']);
});

test('luogu: 分页可超过 100 页（>2000 条提交的首次全量同步不被截断）', async () => {
  // 回归：原 MAX_PAGES=100，洛谷提交 >2000 的用户首次同步只拉到最近 100 页
  const PAGES = 120;
  let pageHits = 0;
  const fetchFn = router({
    'record/list': (url) => {
      const page = Number(new URL(url).searchParams.get('page'));
      pageHits += 1;
      if (page <= PAGES) {
        return {
          code: 200,
          currentData: {
            records: {
              result: [
                // 同一题目的多条提交（题目信息走缓存，避免逐题抓取拖慢测试）
                { id: 1000 + page, status: 12, submitTime: 1700000000000 + page, language: 28, problem: { pid: 'P1001', title: 'A+B Problem', difficulty: 2 } },
              ],
            },
          },
        };
      }
      return { code: 200, currentData: { records: { result: [] } } }; // 空页 → 终止
    },
  });
  const adapter = createLuoguAdapter(fetchFn);
  const rows = await adapter.fetchUserSubmissions('123', { cookie: COOKIE, csrf: 'tok', pageDelayMs: 0 });
  assert.equal(rows.length, PAGES);
  assert.equal(pageHits, PAGES + 1); // 拉到空页才停
});

test('luogu: 7000+ 提交分批拉取防封号（首刷截断 + 补全续拉 + 完成）', async () => {
  // 模拟用户反馈场景：7000 条提交（350 页 × 20 条），单次上限 1000 → 需多次同步补全
  const TOTAL_PAGES = 350;
  const PAGE_SIZE = 20;
  // 构造 350 页数据：每页 20 条 AC，id 全局唯一
  const fetchFn = router({
    'record/list': (url) => {
      const page = Number(new URL(url).searchParams.get('page'));
      if (page < 1 || page > TOTAL_PAGES) {
        return { code: 200, currentData: { records: { result: [] } } }; // 越界 → 空页终止
      }
      const result = Array.from({ length: PAGE_SIZE }, (_, i) => ({
        id: (page - 1) * PAGE_SIZE + i + 1,
        status: 12,
        submitTime: 1700000000 + (TOTAL_PAGES - page) * 100 + i,
        language: 28,
        problem: { pid: 'P1001', title: 'A+B', difficulty: 2 },
      }));
      return { code: 200, currentData: { records: { result } } };
    },
  });
  const adapter = createLuoguAdapter(fetchFn);

  // 模拟同步层的真实流程：每次同步注入已知 id（已入库的），补全模式跳过已知页续拉
  // 第一次同步：无已知 id，maxSubmissions=1000 → 拉 50 页后截断
  const known = new Set<string>();
  const mkOpts = (extra: Record<string, unknown>) => ({
    cookie: COOKIE,
    csrf: 'tok',
    maxSubmissions: 1000,
    pageDelayMs: 0,
    knownExternalIds: known,
    ...extra,
  }) as { truncated?: boolean; backfillReachedPage?: number; [k: string]: unknown };
  const opts1 = mkOpts({});
  const rows1 = await adapter.fetchUserSubmissions('123', opts1);
  assert.equal(rows1.length, 1000);
  assert.equal(opts1.truncated, true);
  for (const r of rows1) known.add(r.externalId); // 入库后成为已知

  // 第二次同步：补全模式从游标续拉，knownIds 跳过已入库页
  const opts2 = mkOpts({ backfill: true, backfillFromPage: opts1.backfillReachedPage });
  const rows2 = await adapter.fetchUserSubmissions('123', opts2);
  assert.equal(opts2.truncated, true);
  for (const r of rows2) known.add(r.externalId);

  // 第三次补全：继续续拉
  const opts3 = mkOpts({ backfill: true, backfillFromPage: opts2.backfillReachedPage });
  const rows3 = await adapter.fetchUserSubmissions('123', opts3);
  for (const r of rows3) known.add(r.externalId);

  // 验证三次拉取的 id 不重叠（knownIds 跳过已知页，分批正确无重复）
  const allIds = [...rows1, ...rows2, ...rows3].map((r) => r.externalId);
  assert.equal(new Set(allIds).size, allIds.length); // 无重复
  assert.equal(allIds.length, 3000); // 三批各 1000 条
});

test('luogu: non-success code throws (cookie invalid/risk control)', async () => {
  const fetchFn = router({
    'record/list': () => ({ code: 401, message: 'invalid token' }),
  });
  const adapter = createLuoguAdapter(fetchFn);
  await assert.rejects(
    () => adapter.fetchUserSubmissions('123', { cookie: 'bad' }),
    /响应异常/,
  );
});

test('luogu: missing structure throws instead of silent empty', async () => {
  const fetchFn = router({
    'record/list': () => ({ code: 200 }),
  });
  const adapter = createLuoguAdapter(fetchFn);
  await assert.rejects(
    () => adapter.fetchUserSubmissions('123', { cookie: 'c' }),
    /响应异常/,
  );
});

test('luogu: HTML login page (302 follow) throws clear not-logged-in error', async () => {
  const fetchFn = router({
    'record/list': () => ({ status: 200, body: '<!DOCTYPE html><html><head><title>登录</title></head><body>登录洛谷</body></html>' }),
  });
  const adapter = createLuoguAdapter(fetchFn);
  await assert.rejects(
    () => adapter.fetchUserSubmissions('123', { cookie: '__client_id=test; _uid=1' }),
    /未登录页面.*Cookie 无效或已过期/,
  );
});

test('luogu: 302 redirect (not logged in) throws clear login-required error', async () => {
  const fetchFn = router({
    'record/list': () => ({ status: 302, body: '' }),
  });
  const adapter = createLuoguAdapter(fetchFn);
  await assert.rejects(
    () => adapter.fetchUserSubmissions('123', { cookie: '__client_id=test; _uid=1' }),
    /登录跳转.*Cookie 无效或已过期/,
  );
});

test('luogu: C3VK challenge — 302 with new cookie then retry succeeds', async () => {
  let calls = 0;
  const fetchFn = router({
    'record/list': () => {
      calls += 1;
      if (calls === 1) {
        // 首次：302 + 下发新 C3VK（反爬挑战）
        return {
          status: 302,
          body: '<html><head><title>302 Found</title></head></html>',
          headers: { 'set-cookie': 'C3VK=118e41; Max-Age=300; Path=/' },
        };
      }
      if (calls === 2) {
        // 重试：带新 C3VK 后放行（第 1 页数据）
        return {
          code: 200,
          currentData: {
            records: {
              result: [{ id: 9001, status: 2, submitTime: 1700000000000, problem: { pid: 'P1001' } }],
            },
          },
        };
      }
      // 后续页为空 → 分页终止
      return { code: 200, currentData: { records: { result: [] } } };
    },
  });
  const adapter = createLuoguAdapter(fetchFn);
  const rows = await adapter.fetchUserSubmissions('12345678', {
    cookie: '__client_id=x; _uid=12345678; C3VK=old',
    csrf: 'tok',
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].externalId, '9001');
  assert.ok(calls >= 2); // 挑战后重试过
});

// ---------- 洛谷：匿名 C3VK 复用罐（回填逐题的实测瓶颈） ----------

/**
 * 假洛谷服务端：挑战码是**全站**的（实测 `Max-Age=300; Path=/`，同一枚可打不同题页）。
 * `issue` 决定 302 时下发什么（含「不下发」= 未登录），`ttl` 决定下发的 Max-Age。
 */
function fakeLuogu(opts: { issue?: boolean; ttl?: number } = {}) {
  const { issue = true, ttl = 300 } = opts;
  const cookiesSent: string[] = [];
  let accepted: string | null = null; // 服务端当前认的那一枚
  const fn = (async (_input: string | URL | Request, init?: RequestInit) => {
    const cookie = String((init?.headers as Record<string, string> | undefined)?.Cookie ?? '');
    cookiesSent.push(cookie);
    const sent = /C3VK=(\w+)/.exec(cookie)?.[1];
    if (sent !== undefined && sent === accepted) {
      // 放行：实测连 200 响应也会续签下一枚（值逐步 +1），罐子必须跟着更新
      accepted = `c${cookiesSent.length}`;
      return new Response(JSON.stringify({ data: { problem: { pid: 'P1', name: 'A', difficulty: 3, tags: [] } } }), {
        status: 200,
        headers: { 'set-cookie': `C3VK=${accepted}; Max-Age=${ttl}; Path=/` },
      });
    }
    if (!issue) return new Response(null, { status: 302 }); // 302 且不下发新码 = 真未登录
    accepted = `c${cookiesSent.length}`;
    return new Response(null, {
      status: 302,
      headers: { 'set-cookie': `C3VK=${accepted}; Max-Age=${ttl}; Path=/` },
    });
  }) as typeof fetch;
  return { fn, cookiesSent };
}

test('luogu: 匿名 C3VK 跨题复用（换一道题不再重走 302 挑战，逐题回填因此省一半请求）', async () => {
  __resetLuoguChallengeJarForTest();
  const { fn, cookiesSent } = fakeLuogu();
  const url = (pid: string) => `https://www.luogu.com.cn/problem/${pid}`;

  assert.equal((await fetchWithChallenge(fn, url('P1001'), '')).status, 200);
  assert.equal(cookiesSent.length, 2, '第一题：302 挑战 + 带码重试');

  assert.equal((await fetchWithChallenge(fn, url('P1002'), '')).status, 200);
  assert.equal(cookiesSent.length, 3, '第二题应直接带上罐子里的挑战码，只发 1 个请求');
  assert.match(cookiesSent[2] ?? '', /C3VK=/, '复用罐里的挑战码（实测 Path=/ 跨题有效）');
});

test('luogu: 挑战码过期（Max-Age 已用尽）后重新过挑战，不得拿旧码硬撞', async () => {
  __resetLuoguChallengeJarForTest();
  const { fn, cookiesSent } = fakeLuogu({ ttl: 0 }); // Max-Age=0 → 落地即过期
  const url = (pid: string) => `https://www.luogu.com.cn/problem/${pid}`;

  assert.equal((await fetchWithChallenge(fn, url('P1001'), '')).status, 200);
  assert.equal((await fetchWithChallenge(fn, url('P1002'), '')).status, 200);
  assert.equal(cookiesSent.length, 4, '两题各 2 个请求（挑战 + 重试），罐子没存下已过期的码');
  assert.equal(cookiesSent[2], '', '第二题的首请求不得带过期挑战码');
});

test('luogu: 302 且未下发新码时清空罐子（失效的码不反复撞）', async () => {
  __resetLuoguChallengeJarForTest();
  const warm = fakeLuogu();
  await fetchWithChallenge(warm.fn, 'https://www.luogu.com.cn/problem/P1001', '');
  assert.equal(warm.cookiesSent.length, 2, '先把罐子养上一枚有效挑战码');

  const { fn, cookiesSent } = fakeLuogu({ issue: false });
  const res = await fetchWithChallenge(fn, 'https://www.luogu.com.cn/problem/P1002', '');
  assert.equal(res.status, 302, '未登录语义照旧回给调用方');
  assert.match(cookiesSent[0] ?? '', /C3VK=/, '首请求仍带着罐子里那枚（正是被判失效的）');
  assert.equal((await fetchWithChallenge(fn, 'https://www.luogu.com.cn/problem/P1003', '')).status, 302);
  assert.equal(cookiesSent[1], '', '被判失效的挑战码不得留在罐子里给后面的题用');
});

test('luogu: 复用罐只服务匿名请求，登录 Cookie 不被掺入挑战码', async () => {
  __resetLuoguChallengeJarForTest();
  const anon = fakeLuogu();
  await fetchWithChallenge(anon.fn, 'https://www.luogu.com.cn/problem/P1001', '');

  const { fn, cookiesSent } = fakeLuogu({ issue: false }); // 登录态：302 就是 Cookie 失效
  await assert.rejects(async () => {
    const res = await fetchWithChallenge(fn, 'https://www.luogu.com.cn/record/list?user=1', COOKIE);
    if (res.status === 302) throw new Error('login required');
  }, /login required/);
  assert.deepEqual(cookiesSent, [COOKIE], '首请求必须原样带上用户 Cookie，不得注入罐子里的挑战码');
});

// ---------- 牛客 ----------

/** 构造牛客 practice-coding 页 HTML（表头 <th> + 数据行） */
function ncPage(rows: Array<[sid: string, pid: string, title: string, result: string, lang: string, time: string]>): string {
  const trs = rows
    .map(
      ([sid, pid, title, result, lang, time]) =>
        `<tr>
          <td><a href="/acm/contest/view-submission?submissionId=${sid}&uid=123">${sid}</a></td>
          <td><a href="/acm/problem/${pid}">${title}</a></td>
          <td><span>${result}</span></td>
          <td>30</td><td>1000</td><td>0</td><td>528</td>
          <td>${lang}</td><td>${time}</td>
        </tr>`,
    )
    .join('');
  return `<table><thead><tr><th>运行ID</th><th>题目</th><th>运行结果</th><th>得分</th><th>运行时间(ms)</th><th>使用内存(KB)</th><th>代码长度</th><th>使用语言</th><th>提交时间</th></tr></thead><tbody>${trs}</tbody></table>`;
}

test('nowcoder: parses practice-coding HTML without cookie, url works', async () => {
  const fetchFn = router({
    'practice-coding': (url) => {
      const page = new URL(url).searchParams.get('page');
      if (page !== '1') return ncPage([]); // 第二页空 → 停止
      return ncPage([
        ['5001', '10001', 'A+B', '答案正确', 'C++', '2026-08-02 20:29:23'],
        ['5002', '10002', 'B+C', '答案错误', 'Java', '2026-08-02 20:20:00'],
        ['5003', '10003', 'C+D', '运行超时', 'Python', '2026-08-02 19:59:55'],
      ]);
    },
  });
  const adapter = createNowcoderAdapter(fetchFn);
  // 无需 cookie（公开页面）
  const rows = await adapter.fetchUserSubmissions('87654321', {});

  assert.equal(rows.length, 3);
  assert.equal(rows[0].verdict, 'AC');
  assert.equal(rows[0].problem.problemKey, '10001');
  assert.equal(rows[0].problem.title, 'A+B');
  assert.equal(rows[0].problem.url, 'https://ac.nowcoder.com/acm/problem/10001');
  assert.equal(rows[0].externalId, '5001');
  assert.equal(rows[0].language, 'C++');
  assert.equal(rows[0].submittedAt, '2026-08-02T12:29:23.000Z'); // +08:00 → UTC
  assert.equal(rows[1].verdict, 'WA');
  assert.equal(rows[2].verdict, 'TLE');
  assert.equal(
    adapter.problemUrl({ problemKey: 'P1001' }),
    'https://ac.nowcoder.com/acm/problem/P1001',
  );
});

test('nowcoder: 增量依赖 knownExternalIds 精确判重，不用 since 时间截断', async () => {
  // 场景：提交时间早于 since（上次同步时刻）的新记录（评测/列表延迟导致）
  // 必须照常入库——时间截断会漏掉它（真实踩坑：84681878 提交于上次同步前却晚出现在列表）
  const fetchFn = router({
    'practice-coding': () =>
      ncPage([['5001', '10001', 'A+B', '答案正确', 'C++', '2026-08-01 10:00:00']]),
  });
  const adapter = createNowcoderAdapter(fetchFn);
  const rows = await adapter.fetchUserSubmissions('87654321', {
    since: '2026-08-02T00:00:00.000Z', // 晚于提交时间，也不应截断
  });
  assert.equal(rows.length, 1, '提交时间早于 since 的新记录必须入库（knownExternalIds 才是增量依据）');
  assert.equal(rows[0].externalId, '5001');
});

test('nowcoder: 整页已知时增量早停（knownExternalIds）', async () => {
  // 首页全为已知提交 → 不再翻更旧的页（增量早停，防全量重扫）
  let pageCalls = 0;
  const fetchFn = router({
    'practice-coding': (_url) => {
      pageCalls += 1;
      return ncPage([['5001', '10001', 'A+B', '答案正确', 'C++', '2026-08-01 10:00:00']]);
    },
  });
  const adapter = createNowcoderAdapter(fetchFn);
  const rows = await adapter.fetchUserSubmissions('87654321', {
    knownExternalIds: new Set(['5001']),
  });
  assert.equal(rows.length, 0);
  assert.equal(pageCalls, 1, '整页已知应只请求一页即停');
});

/**
 * 上面那条早停测试直接把 knownExternalIds 传进适配器，绕过了同步层的注入条件，
 * 因而测不到真正的断点：sync.ts 只对声明了 knownIdsFilter 的适配器注入该集合。
 * 牛客漏了这个标记 → 线上增量同步永远拿不到已知提交号（每轮全量重扫 + 永远报待补全）。
 */
test('nowcoder: 声明 knownIdsFilter，同步层才会注入 knownExternalIds', () => {
  // 不注入 fetch：这里只看契约标记，不会真的发请求
  assert.equal(createNowcoderAdapter().knownIdsFilter, true);
});

test('nowcoder: HTTP failure throws', async () => {
  const fetchFn = router({
    'practice-coding': () => ({ status: 403, body: '<html>blocked</html>' }),
  });
  const adapter = createNowcoderAdapter(fetchFn);
  await assert.rejects(
    () => adapter.fetchUserSubmissions('87654321', {}),
    /HTTP 403/,
  );
});

test('nowcoder: recognized empty table is a legitimate empty history', async () => {
  const fetchFn = router({
    'practice-coding': () => ncPage([]),
  });
  const adapter = createNowcoderAdapter(fetchFn);
  assert.deepEqual(await adapter.fetchUserSubmissions('87654321', {}), []);
});

test('nowcoder: unknown result maps to SKIPPED, short rows skipped', async () => {
  const html =
    '<table><tbody>' +
    // 正常行：未知状态
    '<tr><td><a href="/acm/contest/view-submission?submissionId=6001&uid=1">6001</a></td>' +
    '<td><a href="/acm/problem/20001">X</a></td><td>系统异常状态</td><td>0</td><td>1</td><td>2</td><td>3</td><td>C++</td><td>2026-08-01 10:00:00</td></tr>' +
    // 异常行：仅 8 列（缺提交时间）→ 应跳过不崩溃
    '<tr><td><a href="/acm/contest/view-submission?submissionId=6002&uid=1">6002</a></td>' +
    '<td><a href="/acm/problem/20002">Y</a></td><td>答案正确</td><td>0</td><td>1</td><td>2</td><td>3</td><td>C++</td></tr>' +
    '</tbody></table>';
  const fetchFn = router({
    'practice-coding': (url) => {
      const page = new URL(url).searchParams.get('page');
      return page === '1' ? html : ncPage([]);
    },
  });
  const adapter = createNowcoderAdapter(fetchFn);
  const rows = await adapter.fetchUserSubmissions('87654321', {});
  assert.equal(rows.length, 1); // 6002（8 列异常行）被跳过
  assert.equal(rows[0].externalId, '6001');
  assert.equal(rows[0].verdict, 'SKIPPED'); // 未知状态 → SKIPPED
});

test('luogu: C3VK challenge retry carries fresh cookie in request', async () => {
  const seenCookies: string[] = [];
  const fetchFn = router({
    'record/list': () => {
      return {
        status: 302,
        body: '',
        headers: { 'set-cookie': 'C3VK=118e41; Max-Age=300; Path=/' },
      };
    },
  });
  // 拦截 fetch 记录 Cookie 头
  const recordFetch: typeof fetch = async (input, init) => {
    const headers = init?.headers as Record<string, string> | undefined;
    seenCookies.push(headers?.Cookie ?? '');
    return fetchFn(input, init);
  };
  const adapter = createLuoguAdapter(recordFetch);
  // mock 每次 302 都下发新 C3VK → 挑战重试耗尽后 504
  await assert.rejects(
    () => adapter.fetchUserSubmissions('12345678', { cookie: '__client_id=x; _uid=12345678; C3VK=old', csrf: 'tok' }),
    /HTTP 504/,
  );
  // 重试请求的 Cookie 中 C3VK 已从 old 替换为 118e41
  assert.ok(seenCookies.some((c) => c.includes('C3VK=118e41')));
});

test('luogu: C3VK challenge exhaustion (always 302) reports HTTP 504', async () => {
  const fetchFn = router({
    'record/list': () => ({
      status: 302,
      body: '',
      headers: { 'set-cookie': 'C3VK=abc; Max-Age=300; Path=/' },
    }),
  });
  const adapter = createLuoguAdapter(fetchFn);
  await assert.rejects(
    () => adapter.fetchUserSubmissions('12345678', { cookie: '__client_id=x; _uid=1; C3VK=old', csrf: 'tok' }),
    /HTTP 504/,
  );
});

test('manual-required error carries code MANUAL_REQUIRED', () => {
  const e = new ManualImportRequiredError('luogu', '说明');
  assert.equal(e.code, 'MANUAL_REQUIRED');
  assert.match(e.message, /luogu/);
});

test('luogu/nowcoder registered in registry', () => {
  registerFixturePlatforms();
  assert.ok(getAdapter('luogu'));
  assert.ok(getAdapter('nowcoder'));
});

test('nowcoder: 瞬态/未终态结果（等待评测/运行中/系统错误/未知错误）不落库不计已知', async () => {
  // 契约（pagination.ts normalize）：评测中/瞬态行返回 null —— 既不计入已知也不计入新增。
  // 若按 SKIPPED 带真实提交号入库，该行下次同步即被判「已知」，终局判定（答案正确/答案错误）
  // 永远补不回来（永久丢数据）。洛谷对 status 0/1/-1 同口径。
  const fetchFn = router({
    'practice-coding': (url) => {
      const page = new URL(url).searchParams.get('page');
      if (page !== '1') return ncPage([]);
      return ncPage([
        ['6001', '10001', 'A+B', '答案正确', 'C++', '2026-08-02 20:29:23'],
        ['6002', '10002', 'B+C', '等待评测', 'C++', '2026-08-02 20:29:00'],
        ['6003', '10003', 'C+D', '运行中', 'C++', '2026-08-02 20:28:00'],
        ['6004', '10004', 'D+E', '系统错误', 'C++', '2026-08-02 20:27:00'],
        ['6005', '10005', 'E+F', '未知错误', 'C++', '2026-08-02 20:26:00'],
      ]);
    },
  });
  const adapter = createNowcoderAdapter(fetchFn);
  const rows = await adapter.fetchUserSubmissions('87654321', {});
  // 只有终态行产出；瞬态行等待终态出现后由后续同步正常导入
  assert.deepEqual(rows.map((r) => r.externalId), ['6001']);
});

test('luogu: 题目详情风控失败 → 退避后重试补全，而非进程级负缓存', async (t) => {
  // 旧实现在 302/异常时 problemCache.set(pid, {tags:[]})：进程生命周期内的「永久负缓存」，
  // 风控窗口过后同一适配器实例也拿不回难度/标题。改为 5 分钟退避（同 tagDictFailedAt 做法）。
  t.mock.timers.enable({ now: Date.parse('2026-09-01T00:00:00Z'), apis: ['Date'] });
  let problemOk = false;
  let problemCalls = 0;
  const recordPage = () => ({
    code: 200,
    data: {
      records: {
        result: [
          { id: 777, status: 12, language: 'C++14', submitTime: 1789000000, problem: { pid: 'P1001' } },
        ],
      },
    },
  });
  const fetchFn = router({
    'record/list': (url: string) => {
      const page = new URL(url).searchParams.get('page');
      return page === '1' ? recordPage() : { code: 200, data: { records: { result: [] } } };
    },
    '/problem/P1001': () => {
      problemCalls += 1;
      if (!problemOk) return { status: 504, body: '' }; // 风控窗口内失败
      return {
        code: 0,
        currentData: { problem: { pid: 'P1001', name: 'A+B Problem', difficulty: 1, tags: [7] } },
      };
    },
    '_lfe/tags': () => ({ tags: [{ id: 7, name: '暴力枚举' }] }),
  });
  const adapter = createLuoguAdapter(fetchFn);
  const first = await adapter.fetchUserSubmissions('uid', { cookie: COOKIE, pageDelayMs: 0 });
  assert.equal(first.length, 1);
  assert.equal(first[0].problem.difficulty, undefined, '风控窗口内：无难度可补');

  problemOk = true;
  t.mock.timers.setTime(Date.parse('2026-09-01T00:06:00Z')); // 越过 5 分钟退避期
  const second = await adapter.fetchUserSubmissions('uid', { cookie: COOKIE, pageDelayMs: 0 });
  assert.equal(problemCalls, 2, '退避期过后必须重试题目详情');
  assert.equal(second[0].problem.difficulty, 800, '重试成功 → 难度随提交补全（洛谷 1 档 → CF800）');
  assert.equal(second[0].problem.title, 'A+B Problem');
});

// ---------- 牛客：请求总量总闸 / 窗口早停 / 参赛超限降级 ----------

/**
 * 回归：页内扇出把「页预算」放大成「页预算 × 参赛场次」。
 * 旧实现 50 场参赛 × 3 页 = 156 次请求（同一份练习数据旧实现仅 4 次），
 * 50 场 × 90 页可到 4592 次；ac.nowcoder.com 全局下限 2000ms → 约 2.5 小时串行等待。
 */
test('nowcoder: 整轮请求总量有总闸，参赛场次不能把请求量放大成乘法', async () => {
  let requests = 0;
  const fetchFn: typeof fetch = async (input) => {
    requests += 1;
    const u = String(input);
    if (u.includes('contest-joined-history')) {
      const page = Number(new URL(u).searchParams.get('page'));
      const dataList = Array.from({ length: 10 }, (_, i) => ({ contestId: page * 100 + i }));
      return Response.json({ code: 0, data: { dataList, pageInfo: { pageCount: 6 } } });
    }
    if (u.includes('submission-history')) {
      return Response.json({
        code: 0,
        data: { records: Array.from({ length: 20 }, (_, i) => ({
          problem: { questionUuid: 'a'.repeat(31) + (i % 10), title: 'T' + i },
          submission: { id: 7000 + i, createdDate: Date.now() - i * 1000 },
          language: 'C++', status: { desc: '答案正确' },
        })) },
      });
    }
    if (u.includes('practice-coding')) {
      return new Response(ncPage(Array.from({ length: 10 }, (_, i) =>
        [String(9000 + i), '1000' + i, 'P' + i, '答案正确', 'C++', '2026-08-02 20:29:23'] as [string, string, string, string, string, string])), { status: 200 });
    }
    if (u.includes('status-list')) {
      return Response.json({ code: 0, data: { data: [], basicInfo: { pageCount: 99 } } });
    }
    return new Response('{}', { status: 404 });
  };

  const adapter = createNowcoderAdapter(fetchFn);
  await adapter.fetchUserSubmissions('87654321', { pageDelayMs: 0 });

  // 关键性质：请求量有上界，且**不随参赛场次线性放大**。
  // 上界 = 页数预算 90 × 每页固定来源 2 + 竞赛额度 60 = 240。
  assert.ok(requests <= 250, `整轮请求总量必须被总闸封住，实际 ${requests} 次`);
  assert.ok(requests >= 40, `总闸不能小到连正常分页都跑不动，实际 ${requests} 次`);
});

/** 同一场景的对照：参赛从 10 场涨到 50 场，请求量不应跟着涨（修复前是 990 → 4590） */
test('nowcoder: 请求量不随参赛场次线性增长（10 场 vs 50 场同量级）', async () => {
  const countWith = async (contestPages: number): Promise<number> => {
    let requests = 0;
    const fetchFn: typeof fetch = async (input) => {
      requests += 1;
      const u = String(input);
      if (u.includes('contest-joined-history')) {
        const page = Number(new URL(u).searchParams.get('page'));
        return Response.json({ code: 0, data: { dataList: Array.from({ length: 10 }, (_, i) => ({ contestId: page * 100 + i })), pageInfo: { pageCount: contestPages } } });
      }
      if (u.includes('submission-history')) return Response.json({ code: 0, data: { records: [] } });
      if (u.includes('practice-coding')) {
        const page = Number(new URL(u).searchParams.get('page'));
        return new Response('<table><thead><tr><th>运行ID</th><th>题目</th><th>运行结果</th></tr></thead><tbody>' + (page === 1
          ? Array.from({ length: 10 }, (_, i) =>
              `<tr><td><a href="x?submissionId=${9000 + i}">${9000 + i}</a></td><td><a href="/acm/problem/1000${i}">P${i}</a></td><td>答案正确</td><td>30</td><td>1000</td><td>0</td><td>528</td><td>C++</td><td>2026-08-02 20:29:23</td></tr>`).join('')
          : '') + '</tbody></table>', { status: 200 });
      }
      if (u.includes('status-list')) {
        const page = Number(new URL(u).searchParams.get('page'));
        return Response.json({ code: 0, data: { data: [], basicInfo: { pageCount: page < 90 ? 90 : 1 } } });
      }
      return new Response('{}', { status: 404 });
    };
    await createNowcoderAdapter(fetchFn).fetchUserSubmissions('87654321', { pageDelayMs: 0 });
    return requests;
  };

  const small = await countWith(1); // 10 场
  const large = await countWith(5); // 50 场
  assert.ok(large <= 250, `50 场也必须被总闸封住，实际 ${large} 次（修复前 4590 次）`);
  assert.ok(large - small <= 60, `参赛从 10 场涨到 50 场，请求量增量必须落在竞赛额度内，实际增量 ${large - small}`);
});

/** 回归：windowSince 早停丢失 —— 7 天窗口、数据全在窗口外时曾打满 542 次请求且 truncated 为空 */
test('nowcoder: windowSince 让窗口外的数据提前收尾，不再打满页预算', async () => {
  let requests = 0;
  const fetchFn: typeof fetch = async (input) => {
    requests += 1;
    const u = String(input);
    if (u.includes('practice-coding')) {
      return new Response(ncPage(Array.from({ length: 10 }, (_, i) =>
        [String(9000 + i), '1000' + i, 'P' + i, '答案正确', 'C++', '2020-01-01 10:00:00'] as [string, string, string, string, string, string])), { status: 200 });
    }
    if (u.includes('submission-history')) {
      return Response.json({ code: 0, data: { records: Array.from({ length: 20 }, (_, i) => ({
        problem: { questionUuid: 'b'.repeat(31) + (i % 10), title: 'T' + i },
        submission: { id: 5000 + i, createdDate: Date.parse('2020-01-01T00:00:00Z') },
        language: 'C++', status: { desc: '答案正确' },
      })) } });
    }
    if (u.includes('contest-joined-history')) return Response.json({ code: 0, data: { dataList: [], pageInfo: { pageCount: 0 } } });
    return new Response('{}', { status: 404 });
  };
  const adapter = createNowcoderAdapter(fetchFn);
  const opts: { pageDelayMs?: number; windowSince?: string; truncated?: boolean } = {
    pageDelayMs: 0,
    windowSince: '2026-08-01T00:00:00.000Z',
  };
  const rows = await adapter.fetchUserSubmissions('87654321', opts);
  assert.equal(rows.length, 0, '窗口外的行不应入库');
  assert.ok(requests <= 3, `窗口早停应只打首页就收尾，实际 ${requests} 次`);
  assert.equal(opts.truncated, undefined, '窗口早停不属于截断（同步中心不应显示待补全）');
});

/** 回归：参赛数 > 200 时整次同步失败（旧实现在第 20 页抛 manual_required，练习/社区结果一起丢） */
test('nowcoder: 参赛超过扫描上限时降级为只扫最近若干场，不整体失败', async () => {
  let joinPages = 0;
  const fetchFn: typeof fetch = async (input) => {
    const u = String(input);
    if (u.includes('contest-joined-history')) {
      joinPages += 1;
      const page = Number(new URL(u).searchParams.get('page'));
      const dataList = Array.from({ length: 10 }, (_, i) => ({ contestId: page * 100 + i }));
      return Response.json({ code: 0, data: { dataList, pageInfo: { pageCount: 40 } } });
    }
    if (u.includes('practice-coding')) {
      const page = new URL(u).searchParams.get('page');
      return new Response(page === '1'
        ? ncPage([['5001', '10001', 'A+B', '答案正确', 'C++', '2026-08-02 20:29:23']])
        : ncPage([]), { status: 200 });
    }
    if (u.includes('submission-history')) return Response.json({ code: 0, data: { records: [] } });
    if (u.includes('status-list')) return Response.json({ code: 0, data: { data: [], basicInfo: { pageCount: 1 } } });
    return new Response('{}', { status: 404 });
  };
  const adapter = createNowcoderAdapter(fetchFn);
  const opts: { pageDelayMs?: number; directScanNote?: string } = { pageDelayMs: 0 };
  const rows = await adapter.fetchUserSubmissions('87654321', opts);

  assert.equal(rows.length, 1, '练习段的结果必须保留（旧实现会连同练习一起丢掉）');
  assert.equal(rows[0].externalId, '5001');
  assert.ok(joinPages <= 20, `参赛列表扫描应封顶，实际翻到第 ${joinPages} 页`);
  assert.ok(joinPages >= 2, '应至少扫到填满上限为止');
  assert.match(opts.directScanNote ?? '', /只同步最近/, '被跳过的场次应通过 note 告知，而不是静默或报错');
});

/** 回归：合并来源日期不对齐——练习全在窗口外时，曾把同页/后续页窗口内的在线编程提交一起丢掉（0 入库） */
test('nowcoder: 练习全在窗口外不得丢掉窗口内的在线编程提交（按来源各自判窗口）', async () => {
  const DAY = 86400000;
  const windowSince = new Date(Date.now() - 7 * DAY).toISOString();
  const fetchFn: typeof fetch = async (input, init) => {
    const u = String(input);
    if (u.includes('contest-joined-history')) return Response.json({ code: 0, data: { dataList: [], pageInfo: { pageCount: 0 } } });
    if (u.includes('practice-coding')) {
      const page = Number(new URL(u).searchParams.get('page'));
      // 练习只有 1 页，且全部远在窗口外（2020 年）
      return new Response(page === 1
        ? ncPage(Array.from({ length: 10 }, (_, i) =>
            [String(9000 + i), '1000' + i, 'P' + i, '答案正确', 'C++', '2020-01-01 10:00:00'] as [string, string, string, string, string, string]))
        : ncPage([]), { status: 200 });
    }
    if (u.includes('submission-history')) {
      const pageNo = Number(JSON.parse(String(init?.body ?? '{}')).pageNo ?? 1);
      // 在线编程 3 页 × 20 条，全部在窗口内（1 天前）
      const records = pageNo <= 3 ? Array.from({ length: 20 }, (_, i) => ({
        problem: { questionUuid: String(pageNo).padStart(2, '0') + 'c'.repeat(28) + String(i).padStart(2, '0'), title: `C${pageNo}-${i}` },
        submission: { id: pageNo * 1000 + i, createdDate: Date.now() - DAY - pageNo * 1000 },
        language: 'C++', status: { desc: '答案正确' },
      })) : [];
      return Response.json({ code: 0, data: { records } });
    }
    return new Response('{}', { status: 404 });
  };
  const adapter = createNowcoderAdapter(fetchFn);
  const opts: { pageDelayMs?: number; windowSince?: string; truncated?: boolean } = { pageDelayMs: 0, windowSince };
  const rows = await adapter.fetchUserSubmissions('87654321', opts);
  assert.equal(rows.length, 60, '窗口内的 60 条在线编程提交必须全部入库（修复前被靠前的旧练习行挡死，0 入库）');
  assert.ok(rows.every((r) => r.problem.problemKey.startsWith('practice:')), '入库的应全是在线编程提交');
  assert.equal(opts.truncated, undefined, '窗口被完整覆盖，属自然结束而非截断');
});

/** 回归：请求总闸耗尽曾被返回 rawCount:0 判成「自然到底」，truncated=false → 尾部历史永不补全 */
test('nowcoder: 请求预算耗尽且仍有历史时如实报截断 + 续拉游标', async () => {
  const DAY = 86400000;
  const contests = Array.from({ length: 20 }, (_, i) => ({ contestId: 50000 + i }));
  const fetchFn: typeof fetch = async (input, init) => {
    const u = String(input);
    if (u.includes('contest-joined-history')) {
      const page = Number(new URL(u).searchParams.get('page'));
      return Response.json({ code: 0, data: { dataList: page === 1 ? contests.slice(0, 10) : contests.slice(10), pageInfo: { pageCount: 2 } } });
    }
    if (u.includes('practice-coding')) {
      const page = Number(new URL(u).searchParams.get('page'));
      // 练习 90 页全新提交（窗口内），第 91 页才空
      return new Response(page <= 90
        ? ncPage(Array.from({ length: 10 }, (_, i) =>
            [String(page * 1000 + i), String(9000 + page * 1000 + i), 'P' + i, '答案正确', 'C++', '2026-08-02 20:29:23'] as [string, string, string, string, string, string]))
        : ncPage([]), { status: 200 });
    }
    if (u.includes('submission-history')) {
      const pageNo = Number(JSON.parse(String(init?.body ?? '{}')).pageNo ?? 1);
      const records = pageNo <= 90 ? Array.from({ length: 20 }, (_, i) => ({
        problem: { questionUuid: String(pageNo).padStart(2, '0') + 'd'.repeat(28) + String(i).padStart(2, '0'), title: `C${pageNo}-${i}` },
        submission: { id: pageNo * 1000 + i, createdDate: Date.now() - DAY - pageNo * 1000 },
        language: 'C++', status: { desc: '答案正确' },
      })) : [];
      return Response.json({ code: 0, data: { records } });
    }
    if (u.includes('status-list')) {
      const p = new URL(u).searchParams;
      const page = Number(p.get('page'));
      const cid = Number(p.get('id'));
      const data = Array.from({ length: 20 }, (_, i) => ({
        submissionId: cid * 100000 + page * 100 + i, userId: 87654321, problemId: 7000 + i,
        index: 'A', statusMessage: '答案正确', submitTime: Date.now() - DAY - page * 3600000, problemName: `K${i}`,
      }));
      return Response.json({ code: 0, data: { data, basicInfo: { pageCount: 90 } } });
    }
    return new Response('{}', { status: 404 });
  };
  const adapter = createNowcoderAdapter(fetchFn);
  const opts: { pageDelayMs?: number; truncated?: boolean; backfillReachedPage?: number } = { pageDelayMs: 0 };
  await adapter.fetchUserSubmissions('87654321', opts);
  assert.equal(opts.truncated, true, '预算耗尽但历史未尽必须报截断（修复前误报自然到底，尾部永不补全）');
  assert.ok(typeof opts.backfillReachedPage === 'number' && opts.backfillReachedPage > 0, '应记下续拉游标供补全模式接续');
});
