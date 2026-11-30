/**
 * 赛事中心新接入平台的解析测试：
 * - Hydro 系共享解析（代码源 / DashOJ）：tdoc → ContestInfo、分类、时间待定、坏响应识别
 * - LeetCode GraphQL contestHistory 解析：originStartTime 优先、周赛/双周赛归类、坏响应识别
 * - 聚合器：新源接入后单源失败只降级、不拖垮其他平台
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ContestInfo } from '../../shared/src/index.ts';
import { classifyDashojContest, toDashojContest } from '../src/contests/dashojContests.ts';
import { classifyDaimayuanContest, parseHydroContestPage } from '../src/contests/hydroContest.ts';
import { classifyLeetcodeContest, parseLeetcodeContestPage, toLeetcodeContest } from '../src/contests/leetcodeContests.ts';
import { contestPhase, fetchAllContests } from '../src/contests/index.ts';

const HYDRO_SITE = {
  platform: 'daimayuan' as const,
  idPrefix: 'dmy',
  urlBase: 'https://bs.daimayuan.top/contest',
  classify: classifyDaimayuanContest,
};

test('Hydro 共享解析：tdoc → ContestInfo（代码源），时间待定 / 缺 docId / 坏响应', () => {
  const page = parseHydroContestPage({
    tpcount: 5,
    tdocs: [
      { docId: '68f0a1b2c3d4e5f60718293a', title: '代码源挑战赛 Round 86', beginAt: '2026-11-29T12:00:00.000Z', endAt: '2026-11-29T15:00:00.000Z', rated: true },
      { docId: '68f0a1b2c3d4e5f60718293b', title: '周赛 #12', beginAt: null, endAt: null },
      { title: '缺 docId 的脏数据', beginAt: '2026-11-29T12:00:00.000Z' },
    ],
  }, HYDRO_SITE);
  assert.ok(page);
  assert.equal(page.length, 2);
  const [c1, c2] = page;
  assert.equal(c1.id, 'dmy-68f0a1b2c3d4e5f60718293a');
  assert.equal(c1.platform, 'daimayuan');
  assert.equal(c1.category, '挑战赛');
  assert.equal(c1.startTimeIso, '2026-11-29T12:00:00.000Z');
  assert.equal(c1.durationMinutes, 180);
  assert.equal(c1.url, 'https://bs.daimayuan.top/contest/68f0a1b2c3d4e5f60718293a');
  assert.equal(c2.startTimeIso, null, 'beginAt 缺失 → 时间待定');
  assert.equal(c2.durationMinutes, 0);
  assert.equal(c2.category, '周赛');

  // 坏响应：不是对象 / 无 tdocs → null（调用方据此抛错降级）
  assert.equal(parseHydroContestPage(null, HYDRO_SITE), null);
  assert.equal(parseHydroContestPage({ html: '<login>' }, HYDRO_SITE), null);
  assert.equal(parseHydroContestPage({ tdocs: 'oops' }, HYDRO_SITE), null);
  // 结构正常但为空 → []（翻到末尾）
  assert.deepEqual(parseHydroContestPage({ tdocs: [] }, HYDRO_SITE), []);
  // 分类细节
  assert.equal(classifyDaimayuanContest('代码源 擂台赛 #3'), '擂台赛');
  assert.equal(classifyDaimayuanContest('ICPC 2026 网络赛'), 'ICPC');
  assert.equal(classifyDaimayuanContest('训练赛'), '训练赛');
  assert.equal(classifyDaimayuanContest('随便什么'), '比赛');
});

test('DashOJ 复用共享解析，保持 id 前缀 / URL / 分类', () => {
  const c = toDashojContest({ docId: '68aaaa', title: '蓝桥杯模拟赛', beginAt: '2026-12-01T12:00:00.000Z', endAt: '2026-12-01T17:00:00.000Z' });
  assert.ok(c);
  assert.equal(c.id, 'dashoj-68aaaa');
  assert.equal(c.url, 'https://dashoj.com/contest/68aaaa');
  assert.equal(c.category, '蓝桥杯');
  assert.equal(c.durationMinutes, 300);
  assert.equal(toDashojContest({ title: 'no id' }), null);
  assert.equal(classifyDashojContest('赏金周赛 #5'), '赏金周赛');
  assert.equal(classifyDashojContest('押题赛'), '模拟赛');
});

test('LeetCode contestHistory 解析：originStartTime 优先、归类、秒→毫秒', () => {
  const body = {
    data: {
      contestHistory: {
        totalNum: 656,
        contests: [
          { title: '第 530 场周赛', titleSlug: 'weekly-contest-530', startTime: 1795334400, duration: 5400, originStartTime: 1795334400 },
          { title: '第 180 场双周赛', titleSlug: 'biweekly-contest-180', startTime: 1795000000, duration: 5400, originStartTime: null },
          { title: '', titleSlug: '', startTime: 1, duration: 1 },
        ],
      },
    },
  };
  const parsed = parseLeetcodeContestPage(body);
  assert.ok(parsed);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].id, 'lc-weekly-contest-530');
  assert.equal(parsed[0].platform, 'leetcode');
  assert.equal(parsed[0].category, '周赛');
  assert.equal(parsed[0].startTimeIso, new Date(1795334400 * 1000).toISOString());
  assert.equal(parsed[0].durationMinutes, 90);
  assert.equal(parsed[0].url, 'https://leetcode.cn/contest/weekly-contest-530');
  // originStartTime 缺失 → 回退 startTime；双周赛归类
  assert.equal(parsed[1].startTimeIso, new Date(1795000000 * 1000).toISOString());
  assert.equal(parsed[1].category, '双周赛');
  // 改期：originStartTime 与 startTime 不同 → 以 origin 为准
  const moved = toLeetcodeContest({ title: 'x', titleSlug: 'weekly-contest-1', startTime: 1000, duration: 60, originStartTime: 2000 });
  assert.equal(moved!.startTimeIso, new Date(2000 * 1000).toISOString());
  // 坏响应
  assert.equal(parseLeetcodeContestPage(null), null);
  assert.equal(parseLeetcodeContestPage({ errors: [{ message: 'bad' }] }), null);
  assert.equal(parseLeetcodeContestPage({ data: { contestHistory: { contests: 'oops' } } }), null);
  assert.equal(classifyLeetcodeContest('weekly-contest-530', '第 530 场周赛'), '周赛');
  assert.equal(classifyLeetcodeContest('x', '某公司专场'), '比赛');
});

test('聚合器：接入代码源 / LeetCode 后，单源失败只降级、failures 记对平台', async () => {
  const dmy: ContestInfo[] = [{ id: 'dmy-x', platform: 'daimayuan', name: '挑战赛', category: '挑战赛', startTimeIso: '2026-12-06T12:00:00.000Z', durationMinutes: 180, phase: 'UNKNOWN', url: 'https://bs.daimayuan.top/contest/x' }];
  const lc: ContestInfo[] = [{ id: 'lc-weekly-contest-530', platform: 'leetcode', name: '周赛', category: '周赛', startTimeIso: '2026-12-06T10:30:00.000Z', durationMinutes: 90, phase: 'UNKNOWN', url: 'https://leetcode.cn/contest/weekly-contest-530' }];
  const fake: typeof fetch = async (input) => {
    const u = String(input);
    if (u.includes('codeforces.com')) return new Response(JSON.stringify({ status: 'OK', result: [] }), { status: 200 });
    if (u.includes('bs.daimayuan.top')) return new Response(JSON.stringify({ tpcount: 1, tdocs: [
      { docId: 'x', title: '代码源挑战赛 Round 1', beginAt: '2026-12-06T12:00:00.000Z', endAt: '2026-12-06T15:00:00.000Z' },
    ] }), { status: 200 });
    if (u.includes('leetcode.cn')) return new Response(JSON.stringify({ data: { contestHistory: { contests: [
      { title: '第 530 场周赛', titleSlug: 'weekly-contest-530', startTime: Date.parse('2026-12-06T10:30:00.000Z') / 1000, duration: 5400, originStartTime: Date.parse('2026-12-06T10:30:00.000Z') / 1000 },
    ] } } }), { status: 200 });
    // 其余平台：超时式失败，验证降级
    return new Response('', { status: 500 });
  };
  const { contests, failures } = await fetchAllContests(fake, true);
  const ids = contests.map((c) => c.id).sort();
  assert.ok(ids.includes('dmy-x') && ids.includes('lc-weekly-contest-530'), `应有新源：${ids.join(',')}`);
  assert.equal(contests.filter((c) => c.platform === 'daimayuan').length, 1);
  assert.equal(contests.filter((c) => c.platform === 'leetcode').length, 1);
  for (const p of ['atcoder', 'luogu', 'nowcoder', 'jisuanke', 'dashoj', 'pta'] as const) {
    assert.ok(failures[p], `${p} 应记入 failures`);
  }
  assert.equal(failures.codeforces, undefined, 'codeforces 成功不应记 failure');
  assert.equal(failures.daimayuan, undefined);
  assert.equal(failures.leetcode, undefined);
  // 阶段推导对新源同样生效
  assert.equal(contestPhase(dmy[0]!, Date.parse('2026-12-06T13:00:00.000Z')), 'running');
  assert.equal(contestPhase(lc[0]!, Date.parse('2026-12-05T13:00:00.000Z')), 'upcoming');
});
