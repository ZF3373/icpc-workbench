import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createShumengAdapter,
  objectIdToTimestamp,
  isLoginRedirect,
  isLoggedInHydroUser,
  parseHydroUserContext,
  parseShumengJson,
  shumengPidOf,
  submissionTimeIso,
} from '../src/adapters/shumeng.ts';
import { getAdapter } from '../src/adapters/index.ts';
import { registerFixturePlatforms } from './helpers/fixturePlatforms.ts';
import { SyncError } from '../src/adapters/types.ts';
import { parseProblemListText } from '../src/problems/parseProblemList.ts';
import { toCfRating } from '../../shared/src/difficulty.ts';
import { getPlatform } from '../src/platform/index.ts';

/**
 * 曙梦 OJ 适配器测试（oj.shumeng.tech，Hydro JSON 模式）。
 *
 * 与代码源/DashOJ 的差异：
 * - 记录页**仅本人可见**：匿名/无 Cookie → 200 + {"url":"/login?..."}，因此 Cookie 是硬前提；
 * - rdocs[].pid 是数字 docId，题号在 pdict[docId].pid（AAA1000 / thu1001），落库与题目页都用它；
 * - rdoc 带 judgeAt（ISO8601）时优先，缺失回退 ObjectId 前缀。
 */

function oidPrefix(ts: number): string {
  return ts.toString(16).padStart(8, '0');
}
function oid(ts: number, suffix: string): string {
  return `${oidPrefix(ts)}${suffix.padEnd(16, '0').slice(0, 16)}`;
}

const ST = {
  WAITING: 0, ACCEPTED: 1, WRONG_ANSWER: 2, TIME_EXCEEDED: 3, MEMORY_EXCEEDED: 4,
  OUTPUT_EXCEEDED: 5, RUNTIME_ERROR: 6, COMPILE_ERROR: 7, SYSTEM_ERROR: 8,
  CANCELED: 9, ETC: 10, HACKED: 11, JUDGING: 20, COMPILING: 21, FETCHED: 22,
  IGNORED: 30, FORMAT_ERROR: 31, HACK_SUCCESSFUL: 32, HACK_UNSUCCESSFUL: 33,
} as const;

function rdoc(o: { rid: string; pid: number; status: number; lang?: string; judgeAt?: string }): Record<string, unknown> {
  return {
    _id: o.rid,
    pid: o.pid,
    status: o.status,
    lang: o.lang ?? 'cc.cc20o2',
    score: o.status === ST.ACCEPTED ? 100 : 0,
    ...(o.judgeAt ? { judgeAt: o.judgeAt } : {}),
  };
}

interface Pdoc {
  docId: number;
  pid: string;
  title: string;
}

function jsonPage(rdocs: Record<string, unknown>[], pdict?: Record<string, Pdoc>): string {
  return JSON.stringify({ page: 1, rdocs, pdict: pdict ?? {} });
}

function router(
  pages: Record<string, string | (() => string)>,
  opts: { status?: number; location?: string; seenHeaders?: Record<string, string>[] } = {},
): typeof fetch {
  return async (input: string | URL | Request, init?: RequestInit) => {
    if (opts.seenHeaders) opts.seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
    const u = String(input);
    for (const [key, value] of Object.entries(pages)) {
      if (u.includes(key)) {
        if (opts.status === 302) return new Response('', { status: 302, headers: { location: opts.location ?? '/login' } });
        return new Response(typeof value === 'function' ? value() : value, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    return new Response(jsonPage([]), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

const PDICT: Record<string, Pdoc> = {
  '1': { docId: 1, pid: 'AAA1000', title: 'A+B Problem' },
  '15': { docId: 15, pid: 'AAA1001', title: 'A/B Problem' },
  '99': { docId: 99, pid: 'thu1001', title: '清华机试真题' },
};

// ---------- 纯函数 ----------

test('shumeng: objectIdToTimestamp extracts epoch seconds from ObjectId prefix', () => {
  assert.equal(objectIdToTimestamp(oid(1788768000, 'aabb')), 1788768000);
  assert.equal(objectIdToTimestamp('6a9e6f00deadbeefcafe1234'), 1788768000);
});

test('shumeng: isLoginRedirect detects Hydro login redirect body', () => {
  assert.equal(isLoginRedirect({ url: '/login?redirect=%2Frecord' }), true);
  assert.equal(isLoginRedirect({ url: '/record?x=1' }), false);
  assert.equal(isLoginRedirect({ rdocs: [] }), false);
  assert.equal(isLoginRedirect(null), false);
});

test('shumeng: submissionTimeIso prefers judgeAt, falls back to ObjectId prefix', () => {
  assert.equal(
    submissionTimeIso({ _id: oid(10, 'aa'), judgeAt: '2026-11-29T10:00:00.000Z' }),
    '2026-11-29T10:00:00.000Z',
  );
  assert.equal(submissionTimeIso({ _id: oid(1788768000, 'a1') }), '2026-09-07T08:00:00.000Z');
  assert.equal(submissionTimeIso({ _id: 'zzzzzzzz-nothex', judgeAt: 'not-a-date' }), null);
});

test('shumeng: pid 取站点语义题号，pdict 缺失时回退 docId', () => {
  assert.equal(shumengPidOf({ docId: 1, pid: 'AAA1000' }, 1), 'AAA1000');
  assert.equal(shumengPidOf({ docId: 1, pid: '  ' }, 1), '1');
  assert.equal(shumengPidOf(undefined, 7), '7');
});

// ---------- 登录身份（identify） ----------

const GUEST_HTML = `<script>
      window.UserContext = '{"_id":0,"mail":"Guest@hydro.local","uname":"Guest","role":"guest","authn":false}';
      window.UserContextNew = '{}';
</script>`;

const LOGGED_IN_HTML = `<script>
      window.UserContext = '{"_id":42,"mail":"a***@example.com","uname":"alice","role":"default","authn":true}';
      window.UserContextNew = '{}';
</script>`;

test('shumeng: parseHydroUserContext 解析游客/登录两种上下文', () => {
  assert.deepEqual(parseHydroUserContext(GUEST_HTML), {
    _id: 0,
    mail: 'Guest@hydro.local',
    uname: 'Guest',
    role: 'guest',
    authn: false,
  });
  assert.equal(parseHydroUserContext(LOGGED_IN_HTML)?.uname, 'alice');
  assert.equal(parseHydroUserContext(LOGGED_IN_HTML)?._id, 42);
  // 页面结构变化 / 非 Hydro 页
  assert.equal(parseHydroUserContext('<html>no context</html>'), null);
  assert.equal(parseHydroUserContext("window.UserContext = 'not json';"), null);
  // 未闭合的 JS 字符串也不能误判
  assert.equal(parseHydroUserContext("window.UserContext = '{\"_id\":1}"), null);
});

test('shumeng: isLoggedInHydroUser 游客判 false，真实账号判 true', () => {
  assert.equal(isLoggedInHydroUser(parseHydroUserContext(GUEST_HTML)), false);
  assert.equal(isLoggedInHydroUser(parseHydroUserContext(LOGGED_IN_HTML)), true);
  assert.equal(isLoggedInHydroUser({ _id: 0, uname: 'alice' }), false);
  assert.equal(isLoggedInHydroUser({ _id: 7, uname: 'Guest' }), false);
  assert.equal(isLoggedInHydroUser(null), false);
});

test('shumeng: identify 从首页 UserContext 反查账号，游客会话明确拒绝', async () => {
  const seen: Record<string, string>[] = [];
  const logged = createShumengAdapter(async (_input, init) => {
    seen.push((init?.headers ?? {}) as Record<string, string>);
    return new Response(LOGGED_IN_HTML, { status: 200, headers: { 'content-type': 'text/html' } });
  });
  const ok = await logged.identify!({ cookie: 'sid=good' });
  assert.equal(ok.ok, true);
  assert.equal(ok.handle, 'alice');
  assert.equal(ok.nickname, 'alice');
  assert.equal(seen[0].Cookie, 'sid=good');

  const guest = createShumengAdapter(
    async () => new Response(GUEST_HTML, { status: 200, headers: { 'content-type': 'text/html' } }),
  );
  const anon = await guest.identify!({ cookie: 'sid=anonymous' });
  assert.equal(anon.ok, false);
  assert.match(anon.message, /游客会话/);

  const noCookie = await guest.identify!({ cookie: '   ' });
  assert.equal(noCookie.ok, false);
  assert.match(noCookie.message, /尚未配置/);

  const broken = createShumengAdapter(
    async () => new Response('<html>changed</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
  );
  const bad = await broken.identify!({ cookie: 'sid=good' });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /页面结构/);
});

test('shumeng: 平台元数据的 identify 标记与适配器能力一致', () => {
  registerFixturePlatforms();
  const adapter = getAdapter('shumeng');
  assert.equal(typeof adapter?.identify, 'function');
  assert.equal(getPlatform('shumeng')?.meta.identify, true);
});

test('shumeng: parseShumengJson merges rdocs + pdict (pid/title/judgeAt)', () => {
  const rows = parseShumengJson({
    page: 1,
    rdocs: [
      rdoc({ rid: oid(1788768000, 'a1'), pid: 1, status: ST.ACCEPTED, judgeAt: '2026-11-29T10:00:00.000Z' }) as never,
    ],
    pdict: PDICT,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].docId, 1);
  assert.equal(rows[0].pid, 'AAA1000');
  assert.equal(rows[0].title, 'A+B Problem');
  assert.equal(rows[0].judgeAt, '2026-11-29T10:00:00.000Z');

  // pdict 缺失 → 题号回退 docId、标题回退题号
  const rows2 = parseShumengJson({
    page: 1,
    rdocs: [rdoc({ rid: oid(10, 'cc'), pid: 42, status: ST.ACCEPTED }) as never],
    pdict: {},
  });
  assert.equal(rows2[0].pid, '42');
  assert.equal(rows2[0].title, '42');
});

// ---------- fetchUserSubmissions ----------

test('shumeng: 无 Cookie 明确要求配置（评测记录仅本人可见）', async () => {
  const adapter = createShumengAdapter(router({}));
  await assert.rejects(() => adapter.fetchUserSubmissions('someone'), /需登录后访问.*sid/);
});

test('shumeng: 同步按 pid 落题号/链接，映射判定并跳过评测中', async () => {
  const seen: Record<string, string>[] = [];
  const fetchFn = router({
    'uidOrName=alice&page=1': jsonPage([
      rdoc({ rid: oid(1788768000, 'a1'), pid: 1, status: ST.ACCEPTED, judgeAt: '2026-11-29T10:00:00.000Z' }),
      rdoc({ rid: oid(1788767940, 'b2'), pid: 15, status: ST.COMPILE_ERROR, judgeAt: '2026-11-29T09:59:00.000Z' }),
      rdoc({ rid: oid(1788767880, 'c3'), pid: 99, status: ST.TIME_EXCEEDED, judgeAt: '2026-11-29T09:58:00.000Z' }),
      rdoc({ rid: oid(1788767820, 'd4'), pid: 1, status: ST.WAITING, judgeAt: '2026-11-29T09:57:00.000Z' }),
    ], PDICT),
  }, { seenHeaders: seen });
  const adapter = createShumengAdapter(fetchFn);
  const subs = await adapter.fetchUserSubmissions('alice', { cookie: 'sid=abc', pageDelayMs: 0 });
  assert.equal(subs.length, 3); // Waiting(status=0) 跳过
  assert.equal(subs[0].verdict, 'AC');
  assert.equal(subs[0].problem.platform, 'shumeng');
  assert.equal(subs[0].problem.problemKey, 'AAA1000');
  assert.equal(subs[0].problem.title, 'A+B Problem');
  assert.equal(subs[0].problem.url, 'https://oj.shumeng.tech/p/AAA1000');
  assert.equal(subs[0].language, 'cc.cc20o2');
  assert.equal(subs[0].externalId, oid(1788768000, 'a1'));
  assert.equal(subs[0].submittedAt, '2026-11-29T10:00:00.000Z');
  assert.equal(subs[1].verdict, 'CE');
  assert.equal(subs[2].verdict, 'TLE');
  // 请求头：Cookie + JSON 内容协商
  assert.equal(seen[0].Cookie, 'sid=abc');
  assert.equal(seen[0].Accept, 'application/json');
});

test('shumeng: 坏时间行跳过，正常行保留', async () => {
  const fetchFn = router({
    'uidOrName=alice&page=1': jsonPage([
      rdoc({ rid: 'zzzzzzzz-nothex', pid: 1, status: ST.ACCEPTED }),
      rdoc({ rid: oid(1788768000, 'a1'), pid: 1, status: ST.ACCEPTED, judgeAt: '2026-11-29T10:00:00.000Z' }),
    ], PDICT),
  });
  const adapter = createShumengAdapter(fetchFn);
  const subs = await adapter.fetchUserSubmissions('alice', { cookie: 'sid=abc', pageDelayMs: 0 });
  assert.equal(subs.length, 1);
  assert.equal(subs[0].externalId, oid(1788768000, 'a1'));
});

test('shumeng: 整页已知即停止翻页（增量提前终止）', async () => {
  let page2Fetched = false;
  const fetchFn = router({
    'uidOrName=alice&page=1': jsonPage([
      rdoc({ rid: oid(10, 'aa'), pid: 1, status: ST.ACCEPTED, judgeAt: '2026-01-01T00:00:00.000Z' }),
    ], PDICT),
    'uidOrName=alice&page=2': () => {
      page2Fetched = true;
      return jsonPage([rdoc({ rid: oid(5, 'bb'), pid: 1, status: ST.ACCEPTED, judgeAt: '2026-01-01T00:00:00.000Z' })], PDICT);
    },
  });
  const adapter = createShumengAdapter(fetchFn);
  const subs = await adapter.fetchUserSubmissions('alice', {
    cookie: 'sid=abc',
    knownExternalIds: new Set([oid(10, 'aa')]),
    pageDelayMs: 0,
  });
  assert.equal(page2Fetched, false);
  assert.equal(subs.length, 0);
});

// ---------- 错误路径 ----------

test('shumeng: 登录态失效（JSON 跳转）归为 auth_expired', async () => {
  const adapter = createShumengAdapter(
    router({ 'uidOrName=alice': JSON.stringify({ url: '/login?redirect=%2Frecord' }) }),
  );
  await assert.rejects(
    () => adapter.fetchUserSubmissions('alice', { cookie: 'sid=expired', pageDelayMs: 0 }),
    (e: unknown) => e instanceof SyncError && e.code === 'auth_expired' && /跳转登录/.test(e.message),
  );
});

test('shumeng: 302 跳登录同样归为 auth_expired', async () => {
  const adapter = createShumengAdapter(router({ 'uidOrName=alice': '' }, { status: 302 }));
  await assert.rejects(
    () => adapter.fetchUserSubmissions('alice', { cookie: 'sid=expired', pageDelayMs: 0 }),
    (e: unknown) => e instanceof SyncError && e.code === 'auth_expired',
  );
});

test('shumeng: 非 JSON 响应归为 schema_changed', async () => {
  const broken = createShumengAdapter(
    async () => new Response('<html>not json</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
  );
  await assert.rejects(
    () => broken.fetchUserSubmissions('alice', { cookie: 'sid=abc', pageDelayMs: 0 }),
    (e: unknown) => e instanceof SyncError && e.code === 'schema_changed',
  );
});

test('shumeng: checkAuth 区分有效/失效 Cookie', async () => {
  const okAdapter = createShumengAdapter(router({ 'uidOrName=alice': jsonPage([]) }));
  assert.equal((await okAdapter.checkAuth!({ cookie: 'sid=abc', handle: 'alice' })).ok, true);

  const expired = createShumengAdapter(
    router({ 'uidOrName=alice': JSON.stringify({ url: '/login?redirect=%2Frecord' }) }),
  );
  const r = await expired.checkAuth!({ cookie: 'sid=bad', handle: 'alice' });
  assert.equal(r.ok, false);
  assert.match(r.message, /Cookie 无效|过期/);

  // 未绑定账号：不做盲判
  const noHandle = await okAdapter.checkAuth!({ cookie: 'sid=abc' });
  assert.equal(noHandle.ok, false);
  assert.match(noHandle.message, /先.*填写用户名/);
});

// ---------- 注册 / 链接 / 难度 ----------

test('shumeng: registered via initAdapters, problemUrl format', () => {
  registerFixturePlatforms();
  assert.equal(getAdapter('shumeng')?.platform, 'shumeng');
  const adapter = createShumengAdapter();
  assert.equal(adapter.problemUrl({ problemKey: 'AAA1000' }), 'https://oj.shumeng.tech/p/AAA1000');
  assert.equal(adapter.problemUrl({ problemKey: 'thu1001' }), 'https://oj.shumeng.tech/p/thu1001');
});

test('shumeng: 题单链接识别出平台与语义题号', () => {
  const rows = parseProblemListText('https://oj.shumeng.tech/p/thu1001 清华机试真题');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].platform, 'shumeng');
  assert.equal(rows[0].problemKey, 'thu1001');
  assert.equal(rows[0].url, 'https://oj.shumeng.tech/p/thu1001');
});

test('shumeng: 难度按站内手工档位单独校准（不复用代码源线性表）', () => {
  assert.equal(toCfRating('shumeng', 1), 800);
  assert.equal(toCfRating('shumeng', 5), 1900);
  assert.equal(toCfRating('shumeng', 10), 2900);
  assert.equal(toCfRating('shumeng', 0), null);
  assert.equal(toCfRating('shumeng', 11), null);
});
