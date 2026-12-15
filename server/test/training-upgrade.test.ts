import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDb } from '../src/db/index.ts';
import type { Db } from '../src/db/index.ts';
import { profileTraining, saveTrainingPreferences } from '../src/training/profile.ts';
import { previewDayOff, saveDayOff, scheduleIncomingTasks, taskCapacityByDate } from '../src/plans/availability.ts';
import { localToday } from '../src/dates.ts';
import { dateAfterDays } from '../src/reviews/schedule.ts';
import { confirmGoal, goalProgress, previewGoal } from '../src/plans/goals.ts';
import { recencyAndPopularity, yearScore } from '../src/training/problemPool.ts';
import { finishTraining, initTraining } from '../src/training/sessions.ts';
import { previewMock, startMock, startVirtual, timedSummary, upcomingWarmup } from '../src/training/timed.ts';
import { fitSolveModel, solveForecast, type SolveSample } from '../src/training/solveModel.ts';
import { recommendationRange } from '../src/training/range.ts';
import { bandRanges } from '../src/today/select.ts';
import { contestFit } from '../src/training/contestSelection.ts';
import { storeContestProblemSet } from '../src/contests/problemSetCache.ts';
import { followContest } from '../src/contests/follows.ts';
import { startSettlementWorker } from '../src/training/timed.ts';
import { createTimedSession } from '../src/training/sessions.ts';
import { validateAdjustment } from '../src/training/personalForecast.ts';
import { setImmediate as nextTick } from 'node:timers/promises';
import type { ContestInfo } from '../../shared/src/index.ts';

function add(db: Db, platform: string, key: string, rating: number, tag: string) {
  return Number(db.prepare('INSERT INTO problems(platform,problem_key,title,difficulty,tags,url) VALUES(?,?,?,?,?,?)')
    .run(platform, key, key, rating, JSON.stringify([tag]), 'https://example.com/' + key).lastInsertRowid);
}

function submit(db: Db, p: number, platform: string, account: string, at: string, verdict = 'AC') {
  db.prepare('INSERT INTO submissions(user_id,problem_id,platform,account,submitted_at,verdict) VALUES(1,?,?,?,?,?)')
    .run(p, platform, account, at, verdict);
}

test('专题画像以原题去重，按 0 / 9 / 10 道尝试分组，取有效 AC 的 P75', () => {
  const db = createDb(':memory:');
  try {
    const at = new Date().toISOString();
    for (let i = 0; i < 10; i++) {
      const id = add(db, 'codeforces', String(1000 + i) + 'A', i === 9 ? 3000 : 1000 + i * 100, 'binary search');
      submit(db, id, 'codeforces', 'main', at);
      if (i === 0) submit(db, id, 'codeforces', 'another', at);
      if (i < 9) submit(db, add(db, 'codeforces', String(2000 + i) + 'A', 1400, 'dp'), 'codeforces', 'main', at);
    }
    submit(db, add(db, 'luogu', 'CF1000A', 1000, '二分'), 'luogu', 'mirror', at);
    const topic = (tag: string) => profileTraining(db, 1).topics.find(item => item.tag === tag);
    assert.equal(topic('二分查找')?.attempted, 10);
    assert.equal(topic('二分查找')?.p75, 1700);
    assert.equal(topic('动态规划')?.status, 'limited');
    assert.ok(profileTraining(db, 1).topics.some(item => item.status === 'untouched'));
    saveTrainingPreferences(db, { exclusion: { mode: 'range', min: 0, max: 1200 }, weekdayLimits: [0, 2, 2, 2, 2, 2, 0], tagShare: 40 });
    assert.equal(topic('二分查找')?.attempted, 10);
    assert.equal(topic('二分查找')?.ratedAccepted, 10, '签到题排除只改变能力估算，不删除专题 AC 证据');
    assert.equal(topic('二分查找')?.p75, 1700);
    assert.equal(profileTraining(db, 1).excluded, 3);
  } finally { db.close(); }
});

test('指定休息日保留打卡，满额时跨日，同一预览不能重放', () => {
  const db = createDb(':memory:');
  try {
    const date = dateAfterDays(localToday(), 1);
    const next = dateAfterDays(date, 1);
    saveTrainingPreferences(db, { exclusion: { mode: 'off' }, weekdayLimits: [1, 1, 1, 1, 1, 1, 1], tagShare: 40 });
    db.prepare('INSERT INTO plans(user_id,title,start_date,end_date) VALUES(1,?,?,?)').run('计划', date, next);
    const task = db.prepare('INSERT INTO plan_tasks(plan_id,task_date,title,kind) VALUES(1,?,?,?)');
    task.run(date, '做完了', 'practice');
    task.run(date, '练习', 'practice');
    task.run(date, '比赛', 'contest');
    task.run(next, '已有任务', 'practice');
    db.prepare('INSERT INTO checkins(user_id,task_id,task_date) VALUES(1,1,?)').run(date);
    const input = { blocked: true, reason: '考试' };
    const preview = previewDayOff(db, 1, date, input);
    assert.deepEqual(preview.moves, [{ id: 2, planId: 1, title: '练习', from: date, to: dateAfterDays(date, 2) }]);
    saveDayOff(db, 1, date, { ...input, revision: preview.revision });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM plan_tasks').get()!.n, 4);
    assert.equal(db.prepare('SELECT task_date FROM checkins').get()!.task_date, date);
    assert.throws(() => saveDayOff(db, 1, date, { ...input, revision: preview.revision }), /重新预览/);
  } finally { db.close(); }
});

test('全局周题量上限作用于新计划，超过本周容量的题自动顺延到下周', () => {
  const db = createDb(':memory:');
  try {
    const today = localToday();
    saveTrainingPreferences(db, { exclusion: { mode: 'off' }, weekdayLimits: [20, 20, 20, 20, 20, 20, 20], weeklyTarget: 2, tagShare: 40 });
    const tasks = ['a', 'b', 'c'].map(title => ({ date: today, kind: 'practice', title }));
    const scheduled = scheduleIncomingTasks(db, 1, tasks);
    const weekLoads = new Map<string, number>();
    for (const task of scheduled) {
      const week = dateAfterDays(task.date, -((new Date(task.date + 'T00:00:00Z').getUTCDay() + 6) % 7));
      weekLoads.set(week, (weekLoads.get(week) ?? 0) + 1);
    }
    assert.deepEqual([...weekLoads.values()], [2, 1]);
    assert.ok(scheduled[2]!.date > today);
  } finally { db.close(); }
});

test('热身容量按指定日期计算，并遵守周题量和固定休息日', () => {
  const db = createDb(':memory:');
  try {
    const today = localToday();
    saveTrainingPreferences(db, { exclusion: { mode: 'off' }, weekdayLimits: [1, 1, 1, 1, 1, 1, 1], weeklyTarget: 2, tagShare: 40 });
    const next = dateAfterDays(today, 1);
    db.prepare('INSERT INTO plans(user_id,title,start_date,end_date) VALUES(1,?,?,?)').run('旧题', today, next);
    db.prepare('INSERT INTO plan_tasks(plan_id,task_date,title,kind) VALUES(1,?,?,?)').run(today, '题 A', 'practice');
    db.prepare('INSERT INTO plan_tasks(plan_id,task_date,title,kind) VALUES(1,?,?,?)').run(next, '题 B', 'practice');
    assert.equal(taskCapacityByDate(db, 1, today, 2), 0, '每日与周容量都已满');
    db.prepare("INSERT INTO settings(key,value) VALUES('training.preferences',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(JSON.stringify({ exclusion: { mode: 'off' }, weekdayLimits: [1, 1, 1, 1, 1, 1, 1], tagShare: 40 }));
    assert.equal(taskCapacityByDate(db, 1, dateAfterDays(next, 1), 2), 1, '只回指定训练日的剩余题数');
  } finally { db.close(); }
});

test('赛前热身优先使用赛事中心已关注的比赛，并只返回实际可排题数', () => {
  const db = createDb(':memory:');
  try {
    const now = Date.now();
    const contest: ContestInfo = { id: 'cf-900', platform: 'codeforces', name: '演示热身赛', category: 'Div. 3',
      startTimeIso: new Date(now + 3 * 60 * 60_000).toISOString(), durationMinutes: 120, phase: 'BEFORE', url: 'https://codeforces.com/contests/900' };
    followContest(db, 1, contest);
    for (let i = 0; i < 3; i++) add(db, 'codeforces', `900${String.fromCharCode(65 + i)}`, 950 + i * 60, 'greedy');
    saveTrainingPreferences(db, { exclusion: { mode: 'off' }, weekdayLimits: [2, 2, 2, 2, 2, 2, 2], weeklyTarget: 8, tagShare: 40 });
    const warmup = upcomingWarmup(db, [contest], now);
    assert.equal(warmup?.contest.id, contest.id);
    assert.equal(warmup?.problems.length, Math.min(2, warmup?.remainingCapacity ?? 0));
    assert.ok(warmup?.problems.every(problem => problem.platform === 'codeforces'));
  } finally { db.close(); }
});

test('目标计划确认保留阶段元数据，在负荷约束下把新题入库', () => {
  const db = createDb(':memory:');
  try {
    for (let i = 0; i < 20; i++) add(db, 'codeforces', String(1500 + i) + 'A', 1400 + i * 10, 'tag' + i);
    const input = { target: 1550, weekly: 5, startDate: localToday() };
    const preview = previewGoal(db, 1, input);
    assert.equal(preview.plan.tasks.length, 10);
    assert.equal(preview.stages.at(-1), 1550);
    const id = confirmGoal(db, 1, input, preview.revision);
    assert.equal(goalProgress(db, 1, id).total, 10);
    assert.throws(() => confirmGoal(db, 1, input, preview.revision), /重新预览/);
  } finally { db.close(); }
});

test('年份曲线达到新题、十年题和十五年以上题的锚点', () => {
  assert.deepEqual([0, 10, 15, 20].map(yearScore), [25, 9, 0, 0]);
  const now = Date.parse('2026-01-06T00:00:00Z');
  const tenYears = { publishedAt: '2016-01-06T00:00:00Z', solvedCount: 15000 };
  const fifteenYears = { publishedAt: '2011-01-06T00:00:00Z', solvedCount: 15000 };
  assert.ok(Math.abs(recencyAndPopularity(tenYears, now) - 21) < 0.1);
  assert.equal(recencyAndPopularity(fifteenYears, now), 0, '十五年以上题不再从历史解题人数获得额外热度分');
});

test('组卷能混排平台并绑定账号，限时结果只收窗口内提交，重跑初始化保留会话', () => {
  const db = createDb(':memory:');
  try {
    db.exec("INSERT INTO platform_accounts(user_id,platform,handle,enabled) VALUES(1,'codeforces','cf',1),(1,'atcoder','at',1)");
    for (let i = 0; i < 5; i++) {
      add(db, 'codeforces', String(1000 + i) + 'A', 1000 + i * 100, 'tag-' + i);
      add(db, 'atcoder', 'abc300_' + String.fromCharCode(97 + i), 1020 + i * 100, 'tag-a-' + i);
    }
    const options = { count: 4, minutes: 90, share: 100 };
    const preview = previewMock(db, options);
    assert.equal(preview.problems.length, 4);
    assert.equal(new Set(preview.problems.map(p => p.platform)).size, 2);
    const session = startMock(db, { ...options, revision: preview.revision });
    const question = preview.problems.find(p => p.platform === 'codeforces')!;
    const start = Date.parse(session.startedAt);
    submit(db, question.id, 'codeforces', 'other', new Date(start + 500).toISOString());
    submit(db, question.id, 'codeforces', 'cf', new Date(start - 500).toISOString());
    submit(db, question.id, 'codeforces', 'cf', new Date(start + 1_000).toISOString(), 'WA');
    submit(db, question.id, 'codeforces', 'cf', new Date(start + 2_000).toISOString());
    assert.equal(timedSummary(db, session.id, start + 1_500).acceptedCount, 0);
    finishTraining(db, session.id, start + 3_000);
    initTraining(db);
    const summary = timedSummary(db, session.id, start + 20_000);
    assert.equal(summary.acceptedCount, 1);
    assert.equal(summary.submissionCount, 2);
    assert.equal(summary.problems.find(p => p.platform === 'codeforces' && p.problemKey === question.problemKey)?.solvedBefore, true);
    assert.equal(summary.sync?.length, 2);
  } finally { db.close(); }
});

test('带完整题单的洛谷赛事可创建虚拟参赛并绑定洛谷账号', async () => {
  const db = createDb(':memory:');
  try {
    initTraining(db);
    db.prepare("INSERT INTO platform_accounts(user_id,platform,handle,enabled) VALUES(1,'luogu','luogu-main',1)").run();
    const refs = ['P70001', 'P70002', 'P70003'].map((key, index) => {
      add(db, 'luogu', key, 1000 + index * 100, 'dp');
      return { id: key, title: `题目 ${index + 1}` };
    });
    storeContestProblemSet(db, 'luogu', '700', refs);
    const contest: ContestInfo = { id: 'lg-700', platform: 'luogu', name: '洛谷周赛', category: '比赛',
      startTimeIso: new Date(Date.now() - 2 * 60 * 60_000).toISOString(), durationMinutes: 60,
      phase: 'finished', url: 'https://www.luogu.com.cn/contest/700' };
    const session = await startVirtual(db, [contest], { id: contest.id, accounts: { luogu: 'luogu-main' } });
    assert.equal(session.platform, 'luogu');
    assert.equal(session.mode, 'virtual');
    assert.equal(session.accounts?.[0]?.handle, 'luogu-main');
    assert.equal(session.contestUrl, contest.url);
  } finally { db.close(); }
});

test('模型按整场切分，方向编码共用，并在缺少验证模型时输出分档', () => {
  const samples: SolveSample[] = [];
  for (let contest = 0; contest < 12; contest++) {
    for (let i = 0; i < 60; i++) {
      samples.push({ contest: String(contest), start: 20200101 + contest, rating: 1000 + (i % 6) * 250, difficulty: 1300, position: i % 2 + 1,
        tags: [i % 2 ? 'binary search' : 'dp'], accepted: i % 2 === 0 || i % 6 === 5 });
    }
  }
  const model = fitSolveModel(samples);
  assert.equal(model.trainContests + model.validationContests, 12);
  assert.ok(model.features.topics.includes('二分查找'));
  assert.equal(solveForecast(1500, { platform: 'atcoder', difficulty: 1800, tags: [], key: 'abc300_d' }, model).likelihood, null);
});

test('目标计划的确认区间与今日训练共用，覆盖手动默认设置，三档之间无重叠', () => {
  const db = createDb(':memory:');
  try {
    const day = localToday();
    saveTrainingPreferences(db, { exclusion: { mode: 'off' }, weekdayLimits: [5, 5, 5, 5, 5, 5, 5], tagShare: 100,
      recommendationRange: { min: 1500, max: 1800 } });
    assert.equal(recommendationRange(db, 1, 1635).source, 'settings');
    for (let i = 0; i < 12; i++) add(db, 'codeforces', (3500 + i) + 'A', 1550 + i * 25, 'dp');
    const input = { target: 1800, weekly: 5, startDate: day, min: 1550, max: 1950 };
    const preview = previewGoal(db, 1, input);
    const planId = confirmGoal(db, 1, input, preview.revision);
    const range = recommendationRange(db, 1, 1635);
    assert.deepEqual([range.min, range.max, range.source], [1550, 1950, 'plan']);
    assert.equal('planId' in range && range.planId, planId);
    const bands = Object.values(bandRanges(1635, range));
    assert.equal(bands[0].min, 1550);
    assert.equal(bands.at(-1)!.max, 1950);
    assert.ok(bands.slice(1).every((band, i) => band.min === bands[i].max! + 1));
  } finally { db.close(); }
});

test('模拟训练各专题独立配额，限制签到数量并混合可用平台', () => {
  const db = createDb(':memory:');
  try {
    for (let i = 0; i < 12; i++) {
      const platform = i % 2 ? 'atcoder' : 'codeforces';
      const key = platform === 'atcoder' ? `abc${100 + i}_a` : `${3100 + i}A`;
      add(db, platform, key, i < 6 ? 1000 : 1250, i % 4 < 2 ? 'dp' : 'binary search');
    }
    const result = previewMock(db, { minutes: 180, count: 6, tags: ['dp', 'binary search'], topicShares: [
      { tag: 'dp', percent: 50 }, { tag: 'binary search', percent: 50 },
    ] });
    assert.deepEqual(result.quotas.map(row => [row.wanted, row.actual]), [[3, 3], [3, 3]]);
    assert.ok(result.warmups >= 1 && result.warmups <= 2);
    assert.equal(new Set(result.problems.map(row => row.platform)).size, 2);
    const small = previewMock(db, { minutes: 90, count: 3, tags: ['dp', 'binary search'], topicShares: [
      { tag: 'dp', percent: 55 }, { tag: 'binary search', percent: 45 },
    ] });
    assert.deepEqual(small.quotas.map(row => [row.wanted, row.actual]), [[2, 2], [1, 1]]);
  } finally { db.close(); }
});

test('已结束的牛客赛事使用已验证题单，未来同组别用同平台历史样本，缺证据如实标明', () => {
  const db = createDb(':memory:');
  try {
    const now = Date.parse('2026-12-01T00:00:00Z');
    const contests: ContestInfo[] = [1, 2, 3, 4].map(i => ({ id: 'nc-' + i, platform: 'nowcoder', name: '周赛 ' + i,
      category: '周赛', startTimeIso: new Date(now + (i - 3.5) * 86_400_000).toISOString(), durationMinutes: 120,
      phase: 'UNKNOWN', url: 'https://ac.nowcoder.com/acm/contest/' + i }));
    for (let i = 1; i <= 3; i++) {
      const keys = [i * 100 + 1, i * 100 + 2, i * 100 + 3].map(String);
      keys.forEach(key => add(db, 'nowcoder', key, 1250, 'dp'));
      storeContestProblemSet(db, 'nowcoder', String(i), keys.map(id => ({ id })));
    }
    const alt: ContestInfo = { ...contests[3], id: 'jsk-4', platform: 'jisuanke' };
    const result = contestFit(db, contests, [contests[0], contests[3], alt], now);
    assert.match(result[0].basis, /该场已知题目/);
    assert.match(result[1].basis, /同组别 3 场/);
    assert.equal(result[2].label, '证据不足');
  } finally { db.close(); }
});

test('训练结算重启补跑，只同步会话绑定账号并保留原截止时间', async () => {
  const db = createDb(':memory:');
  try {
    db.exec("INSERT INTO platform_accounts(user_id,platform,handle,enabled) VALUES(1,'codeforces','test_cf',1)");
    const start = Date.parse('2026-12-01T10:00:00Z');
    let now = start + 40 * 60_000;
    const session = createTimedSession(db, { title: '结算测试', minutes: 30, data: { mode: 'mock', platform: 'codeforces',
      requestKey: '1', accounts: [{ platform: 'codeforces', handle: 'test_cf' }], problems: [] } }, start);
    db.prepare("UPDATE training_settlement SET state='running' WHERE session_id=?").run(session.id);
    const calls: string[] = [];
    const run: typeof import('../src/adapters/sync.ts').syncPlatform = async (_db, platform, handle) => {
      calls.push(platform + ':' + handle);
      return { platform, handle, skipped: 0, imported: 0, errors: [] };
    };
    const first = startSettlementWorker(db, run, () => now);
    await nextTick();
    first();
    const interim = timedSummary(db, session.id, now);
    assert.equal(interim.session.finishedAt, session.deadlineAt);
    assert.equal(interim.sync?.[0].status, 'pending');
    now += 60_000;
    const second = startSettlementWorker(db, run, () => now);
    await nextTick();
    second();
    assert.deepEqual(calls, ['codeforces:test_cf', 'codeforces:test_cf']);
    assert.equal(timedSummary(db, session.id, now).sync?.[0].status, 'complete');
  } finally { db.close(); }
});

test('个人校准按场次留出，数据不足时继续群体估计', () => {
  const rows = Array.from({ length: 32 }, (_, i) => ({ session: Math.floor(i / 8), probability: 0.3, accepted: i % 8 !== 0 }));
  assert.equal(validateAdjustment(rows.slice(0, 15)), null);
  const adjustment = validateAdjustment(rows);
  assert.equal(adjustment?.count, 32);
  assert.ok(adjustment!.logOdds > 0);
});
