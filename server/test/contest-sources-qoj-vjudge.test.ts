/**
 * 赛事中心新接入两个平台：QOJ（/contests 服务端渲染页面）与 VJudge（/contest/data 公开 JSON）。
 * 覆盖解析（真页样例行）、时长/时间口径、只收公开场次、接口失败降级。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyQojContest,
  fetchQojContests,
  parseQojContestsPage,
  parseQojDurationMinutes,
} from '../src/contests/qojContests.ts';
import {
  classifyVjudgeContest,
  fetchVjudgeContests,
  parseVjudgeContestData,
  toVjudgeContest,
} from '../src/contests/vjudgeContests.ts';
import { classifyShumengContest, fetchShumengContests } from '../src/contests/shumengContests.ts';

const QOJ_HTML = `
<html><head><title>Contests - QOJ.ac</title></head><body>
<h4> Current or upcoming contests </h4>
<div class="table-responsive"><table class="table table-bordered"><thead><tr><th>Name</th><th>Start time</th><th>Duration</th><th>Difficulty</th></tr></thead><tbody>
<tr class=table-default><td><a href="/contest/5607">The 2027 Prime Contest (The 5th Universal Cup Stage Ω: Atlantis) (Unrated)</a><sup><a style="color:red" href="/contest/5607/register">register</a></sup></td><td> <a href="https://www.timeanddate.com/worldclock/fixedtime.html?iso=20261224T1200&amp;p1=33"><time class="uoj-time" datetime="2026-12-24T12:00:00+08:00" data-fmt="datetime">2026-12-24 12:00:00</time></a></td><td>360 hours</td><td>?</td></tr>
<tr class=table-default><td><a href="/contest/5605">QOJ Beta Round #9</a><sup><a style="color:red" href="/contest/5605/register">register</a></sup></td><td> <a href="x"><time class="uoj-time" datetime="2026-12-18T18:30:00+08:00">2026-12-18 18:30:00</time></a></td><td>4 hours</td><td>?</td></tr>
<tr class=table-default><td><a href="/contest/5583">QOJ Beta Easy Round #3</a></td><td> <a href="x"><time class="uoj-time" datetime="2026-12-13T21:00:00+08:00">2026-12-13 21:00:00</time></a></td><td>2 hours 30 minutes</td><td>?</td></tr>
</tbody></table></div>
<h4> Ended contests </h4>
<table><tbody>
<tr class=table-default><td><a href="/contest/5601">M(IT)^2 Winter 2026-27 Advanced Team Round</a></td><td>-</td><td>3 hours</td><td>?</td></tr>
<tr class=table-default><td><a href="/contest/5580">NOI 2026 集训营 Day 3 (CTT 2026 Day 3)</a><br> <a href="/contest/5580?v=1">IOI 2027 中国国家队选拔 第一阶段 Day 3</a></td><td> <a href="x"><time class="uoj-time" datetime="2026-12-14T09:00:00+08:00">2026-12-14 09:00:00</time></a></td><td>5 hours</td><td>?</td></tr>
<tr class=table-default><td><a href="/contest/5580?v=1">duplicate alias</a></td><td><time datetime="2026-12-14T09:00:00+08:00"></time></td><td>5 hours</td><td>?</td></tr>
</tbody></table>
</body></html>
`;

test('QOJ /contests 页面解析：带 datetime 的行 → ContestInfo，无时间行跳过', () => {
  const contests = parseQojContestsPage(QOJ_HTML);
  assert.equal(contests.length, 4);
  const [a, b, c, d] = contests;
  assert.equal(a.id, 'qoj-5607');
  assert.equal(a.platform, 'qoj');
  assert.equal(a.name, 'The 2027 Prime Contest (The 5th Universal Cup Stage Ω: Atlantis) (Unrated)');
  assert.equal(a.category, 'Universal Cup');
  assert.equal(a.startTimeIso, '2026-12-24T04:00:00.000Z', '+08:00 的 datetime 要按真实时区换算');
  assert.equal(a.durationMinutes, 21600);
  assert.equal(a.url, 'https://qoj.ac/contest/5607');
  assert.equal(b.category, 'QOJ Round');
  assert.equal(b.durationMinutes, 240);
  assert.equal(c.durationMinutes, 150);
  assert.equal(c.startTimeIso, '2026-12-13T13:00:00.000Z');
  // 5580 行有两条链接 / 重复行：同 id 只保留第一条（名称取首个链接）
  assert.equal(d.id, 'qoj-5580');
  assert.equal(d.category, 'NOI');
  assert.equal(d.durationMinutes, 300);
  assert.equal(contests.filter((x) => x.id === 'qoj-5580').length, 1);
  // 没有 <time> 的历史行无法排期 → 不出现在结果里
  assert.ok(!contests.some((x) => x.id === 'qoj-5601'));
});

test('QOJ 时长文本与分类', () => {
  assert.equal(parseQojDurationMinutes('4 hours'), 240);
  assert.equal(parseQojDurationMinutes('2 hours 30 minutes'), 150);
  assert.equal(parseQojDurationMinutes('1 hour 20 minutes'), 80);
  assert.equal(parseQojDurationMinutes('1 hour'), 60);
  assert.equal(parseQojDurationMinutes(''), 0);
  assert.equal(classifyQojContest('The 2026 ICPC Asia Regional'), 'ICPC');
  assert.equal(classifyQojContest('CCPC 2026 网络赛'), 'CCPC');
  assert.equal(classifyQojContest('随便一场'), '比赛');
});

test('QOJ 赛事拉取：走传入 fetchFn，HTTP 错误 / 空解析抛错', async () => {
  const calls: string[] = [];
  const fake: typeof fetch = async (input) => {
    calls.push(String(input));
    return new Response(QOJ_HTML, { status: 200 });
  };
  const contests = await fetchQojContests(fake, true);
  assert.equal(calls[0], 'https://qoj.ac/contests');
  assert.ok(contests.length > 0);
  const failing: typeof fetch = async () => new Response('', { status: 403 });
  await assert.rejects(() => fetchQojContests(failing, true), /HTTP 403/);
  const challenge: typeof fetch = async () => new Response('<html><head><title>Just a moment...</title></head></html>', { status: 200 });
  await assert.rejects(() => fetchQojContests(challenge, true), /未解析到赛事/);
});

const VJ_BEGIN = Date.parse('2026-12-20T13:00:00.000Z');
const VJ_END = Date.parse('2026-12-20T18:00:00.000Z');
const vjRow = (id: number, title: string, openness = 0) => [id, title, 0, VJ_BEGIN, VJ_END, openness, 10, 'owner', null, null, 0, ''];

test('VJudge /contest/data 解析：列位映射、HTML 实体解码、只保留公开场次', () => {
  const body = {
    data: [
      vjRow(870296, 'ICPC 2026 &amp; 训练赛 &#34;A&#34;'),
      vjRow(870297, '私有场', 2),
      vjRow(870298, '受保护场', 1),
      [123],
      'not-an-array',
    ],
  };
  const parsed = parseVjudgeContestData(body);
  assert.ok(parsed);
  assert.equal(parsed.length, 1);
  const c = parsed[0];
  assert.equal(c.id, 'vj-870296');
  assert.equal(c.platform, 'vjudge');
  assert.equal(c.name, 'ICPC 2026 & 训练赛 "A"');
  assert.equal(c.category, 'ICPC');
  assert.equal(c.startTimeIso, '2026-12-20T13:00:00.000Z');
  assert.equal(c.durationMinutes, 300);
  assert.equal(c.url, 'https://vjudge.net/contest/870296');
  // 坏响应 → null（调用方抛错降级）
  assert.equal(parseVjudgeContestData(null), null);
  assert.equal(parseVjudgeContestData({ html: '<login>' }), null);
  assert.equal(parseVjudgeContestData({ data: 'oops' }), null);
  assert.equal(toVjudgeContest('x'), null);
  assert.equal(classifyVjudgeContest('CCPC 2026 女生专场'), 'CCPC');
});

test('VJudge 赛事拉取：跑 scheduled/running/ended 三个筛选，sortCol=4 按时长游标排序', async () => {
  const urls: string[] = [];
  const fake: typeof fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    const running = Number(new URL(url).searchParams.get('running'));
    return Response.json({ data: [vjRow(870000 + running, `run-${running}`)] });
  };
  const contests = await fetchVjudgeContests(fake, true);
  assert.equal(urls.length, 3);
  assert.deepEqual(urls.map((u) => new URL(u).searchParams.get('running')), ['1', '2', '3']);
  for (const u of urls) {
    const p = new URL(u).searchParams;
    assert.equal(p.get('sortCol'), '4');
    assert.equal(p.get('sortDir'), 'desc');
    assert.equal(p.get('length'), '100');
  }
  assert.deepEqual(contests.map((c) => c.id).sort(), ['vj-870001', 'vj-870002', 'vj-870003']);
  const failing: typeof fetch = async () => new Response('', { status: 500 });
  await assert.rejects(() => fetchVjudgeContests(failing, true), /HTTP 500/);
});

test('曙梦赛事：无 Cookie 直接返回空表（不报失败）；有 Cookie 走 Hydro JSON 解析', async () => {
  let calls = 0;
  const fake: typeof fetch = async (input, init) => {
    calls += 1;
    assert.match(String(input), /oj\.shumeng\.tech\/contest\?page=1/);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    assert.match(String(headers.Cookie), /sid=/);
    return Response.json({
      page: 1,
      tpcount: 1,
      tdocs: [
        {
          docId: '68f0a1b2c3d4e5f60718293a',
          title: '曙梦周赛 #1',
          beginAt: '2026-12-20T12:00:00.000Z',
          endAt: '2026-12-20T15:00:00.000Z',
        },
      ],
    });
  };
  assert.deepEqual(await fetchShumengContests(fake, true, ''), []);
  assert.equal(calls, 0, '没配置 Cookie 时不该打站点');
  const contests = await fetchShumengContests(fake, true, 'sid=abc');
  assert.equal(calls, 1);
  assert.equal(contests.length, 1);
  assert.equal(contests[0].id, 'shumeng-68f0a1b2c3d4e5f60718293a');
  assert.equal(contests[0].platform, 'shumeng');
  assert.equal(contests[0].category, '周赛');
  assert.equal(contests[0].url, 'https://oj.shumeng.tech/contest/68f0a1b2c3d4e5f60718293a');
  // 游客 / 失效 Cookie：Hydro JSON 模式返回 {"url":"/login?..."} → 明确报登录态错误
  const loginRedirect: typeof fetch = async () => Response.json({ url: '/login?redirect=%2Fcontest%3Fpage%3D1' });
  await assert.rejects(() => fetchShumengContests(loginRedirect, true, 'sid=old'), /需要登录/);
  assert.equal(classifyShumengContest('曙梦月赛'), '月赛');
});
