/** 官方赛事（ICPC 官方赛历 / ICPC 北京总部公告）解析与聚合测试。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { createDb } from '../src/db/index.ts';
import { contestsRoutes } from '../src/routes/contests.ts';
import { listenForTest } from './test-listen.ts';
import {
  clearOfficialBoardCache,
  fetchOfficialBoard,
  loadOfficialBoard,
  parseIcpcContests,
  parseIcpcSeason,
  parsePkuList,
} from '../src/contests/officialContests.ts';

test('ICPC season info 解析：合法返回，坏形状返回 null', () => {
  assert.deepEqual(parseIcpcSeason({ id: 9602, name: 'The 2026-2027 ICPC Asia East Contests', icpcYear: 2027 }),
    { id: 9602, name: 'The 2026-2027 ICPC Asia East Contests', icpcYear: 2027 });
  assert.equal(parseIcpcSeason(null), null);
  assert.equal(parseIcpcSeason({ id: '9602' }), null);
});

test('ICPC contests-under 解析：逐字段映射 + Regional Finder URL + 排序', () => {
  const rows = [
    { id: 9608, contest: 'The 2026 ICPC Asia Hong Kong Regional Contest', date: '2027-01-09', registrationStart: '2026-10-12', registrationEnd: '2026-11-14', regActive: false, capacity: 120, registered: 115, abbreviation: 'HongKong', contact: 'x@y' },
    { id: 9605, contest: 'The 2026 ICPC Asia East Continent Final Contest', date: '2027-01-26', registrationStart: '2026-12-21', registrationEnd: '2027-01-13', regActive: true, capacity: 300, registered: 0, abbreviation: 'Asia-East-Continent-Final', contact: 'z' },
    { id: 9700, contest: 'The 2026-2027 ICPC RSU Northeast Oklahoma Provincial Programming Contest', date: '2027-04-02', abbreviation: 'icpc-rsu-northeast-ok-provincial' },
    { id: 'bad', contest: 'bad id' },
  ];
  const parsed = parseIcpcContests(rows, 2027);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].id, 'icpc-9608');
  assert.equal(parsed[0].name, 'The 2026 ICPC Asia Hong Kong Regional Contest');
  assert.equal(parsed[0].date, '2027-01-09');
  assert.equal(parsed[0].registrationStart, '2026-10-12');
  assert.equal(parsed[0].registrationEnd, '2026-11-14');
  assert.equal(parsed[0].regActive, false);
  assert.equal(parsed[0].capacity, 120);
  assert.equal(parsed[0].registered, 115);
  assert.equal(parsed[0].url, 'https://icpc.global/regionals/finder/HongKong-2027');
  assert.equal(parsed[1].id, 'icpc-9605');
  assert.equal(parsed[1].regActive, true);
  // 非数组 / 空数组不会编造：
  assert.deepEqual(parseIcpcContests(null, 2027), []);
  assert.deepEqual(parseIcpcContests([], 2027), []);
});

test('ICPC 北京总部列表解析：只收带 [YYYY-MM-DD] 的条目，相对链接转绝对、实体解码', () => {
  const html = [
    '<ul class="item-list">',
    '<li><a href="94848a7ce90247fc8925ccd8273a38f0.htm">关于邀请Asia EC高校申请承办2027-2028年度ICPC系列赛事的通告<span class="s-dt">[2026-12-09]</span></a></li>',
    '<li><a href="16b0883826d74a238e0ca1423ea52a2e.htm">第51届国际大学生程序设计竞赛亚洲区域赛（成都）邀请函&amp;报名指南<span class="s-dt">[2026-10-16]</span></a></li>',
    '<li><a href="index.htm">更多</a></li>',
    '</ul>',
  ].join('\n');
  const notices = parsePkuList(html, 'notice', 'https://icpc.pku.edu.cn/tzgg/index.htm');
  assert.equal(notices.length, 2);
  assert.equal(notices[0].date, '2026-12-09');
  assert.equal(notices[0].title, '关于邀请Asia EC高校申请承办2027-2028年度ICPC系列赛事的通告');
  assert.equal(notices[0].url, 'https://icpc.pku.edu.cn/tzgg/94848a7ce90247fc8925ccd8273a38f0.htm');
  assert.equal(notices[0].kind, 'notice');
  assert.ok(notices[1].title.includes('&报名指南'), 'HTML 实体应解码为 &');
  assert.equal(notices[1].date, '2026-10-16');
  // 空响应不报错
  assert.deepEqual(parsePkuList('<html></html>', 'news', 'https://icpc.pku.edu.cn/xwdt/index.htm'), []);
});

function mkJson(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
}
function mkHtml(html: string): Response {
  return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
}

test('fetchOfficialBoard：两个源齐备 + 单源失败只记 failures 不拖垮另一源', async () => {
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url === 'https://icpc.global/api/contest/public/AEC') return mkJson({ id: 9602, name: 'The 2026-2027 ICPC Asia East Contests', icpcYear: 2027 });
    if (url.includes('/api/contest/public/contests-under/9602')) return mkJson([{ id: 9608, contest: 'The 2026 ICPC Asia Hong Kong Regional Contest', date: '2027-01-09', abbreviation: 'HongKong', capacity: 120, registered: 115 }]);
    if (url.includes('icpc.pku.edu.cn/tzgg')) return mkHtml('<li><a href="a.htm">通知 A<span class="s-dt">[2026-12-09]</span></a></li>');
    if (url.includes('icpc.pku.edu.cn/ssxx')) return mkHtml('<li><a href="b.htm">赛事 B<span class="s-dt">[2026-10-01]</span></a></li>');
    if (url.includes('icpc.pku.edu.cn/xwdt')) return mkHtml('');
    return new Response('', { status: 500 });
  };
  const board = await fetchOfficialBoard(fakeFetch);
  assert.equal(board.seasonName, 'The 2026-2027 ICPC Asia East Contests');
  assert.equal(board.icpcYear, 2027);
  assert.equal(board.contests.length, 1);
  assert.equal(board.notices.length, 2);
  assert.equal(board.failures.length, 0);
  assert.ok(board.links.some(l => l.url === 'https://icpc.global/register'));
  assert.ok(board.links.some(l => l.url === 'https://signup.ccpc.io/'));
  assert.ok(board.links.some(l => l.url === 'https://www.kdocs.cn/l/crFG2exv8gki'));

  // 只坏 ICPC 主源：Pku 的公告仍然返回，failures 记一条
  const failFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('icpc.global')) return new Response('', { status: 503 });
    if (url.includes('icpc.pku.edu.cn/tzgg')) return mkHtml('<li><a href="a.htm">通知 A<span class="s-dt">[2026-12-09]</span></a></li>');
    return mkHtml('');
  };
  const partial = await fetchOfficialBoard(failFetch);
  assert.equal(partial.contests.length, 0);
  assert.equal(partial.notices.length, 1);
  assert.equal(partial.failures.length, 1);
  assert.match(partial.failures[0]!, /ICPC 官方赛历/);
});

test('loadOfficialBoard：命中 30 分钟缓存；force 重拉；clear 清掉', async () => {
  clearOfficialBoardCache();
  let calls = 0;
  const fakeFetch: typeof fetch = async (input) => {
    calls++;
    const url = String(input);
    if (url === 'https://icpc.global/api/contest/public/AEC') return mkJson({ id: 9602, name: 'S', icpcYear: 2027 });
    if (url.includes('contests-under')) return mkJson([]);
    return mkHtml('');
  };
  const first = await loadOfficialBoard(fakeFetch);
  const firstCalls = calls;
  const cached = await loadOfficialBoard(fakeFetch);
  assert.equal(calls, firstCalls, '未过期应直接返回缓存');
  assert.equal(cached.fetchedAt, first.fetchedAt);
  await loadOfficialBoard(fakeFetch, true);
  assert.ok(calls > firstCalls, 'force 应重拉');
  clearOfficialBoardCache();
});

test('GET /api/contests/official 路由：返回官方赛历/公告/入口，且与 /api/contests 不冲突', async () => {
  clearOfficialBoardCache();
  const db = createDb(':memory:');
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url === 'https://icpc.global/api/contest/public/AEC') return mkJson({ id: 9602, name: 'The 2026-2027 ICPC Asia East Contests', icpcYear: 2027 });
    if (url.includes('contests-under/9602')) return mkJson([{ id: 9608, contest: 'The 2026 ICPC Asia Hong Kong Regional Contest', date: '2027-01-09', abbreviation: 'HongKong' }]);
    if (url.includes('icpc.pku.edu.cn/tzgg')) return mkHtml('<li><a href="a.htm">通知 A<span class="s-dt">[2026-12-09]</span></a></li>');
    return mkHtml('');
  };
  const app = express();
  app.use(express.json());
  app.use('/api/contests', contestsRoutes(db, fakeFetch));
  const server = await listenForTest(app);
  try {
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const res = await fetch(base + '/api/contests/official');
    assert.equal(res.status, 200);
    const body = (await res.json()) as { seasonName: string; contests: unknown[]; notices: unknown[]; links: unknown[] };
    assert.equal(body.seasonName, 'The 2026-2027 ICPC Asia East Contests');
    assert.equal(body.contests.length, 1);
    assert.equal(body.notices.length, 1);
    assert.equal(body.links.length, 3);
  } finally {
    server.close();
    db.close();
    clearOfficialBoardCache();
  }
});
