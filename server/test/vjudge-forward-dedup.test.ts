import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '../src/db/index.ts';
import { insertNormalized } from '../src/import/importService.ts';
import { computeOverall } from '../src/analysis/stats.ts';
import { computeHeatmap } from '../src/analysis/heatmap.ts';
import { computeTrend } from '../src/analysis/trend.ts';
import { computeWeakness } from '../src/analysis/weakness.ts';
import { buildPracticeSummary } from '../src/analysis/summary.ts';
import { createVjudgeAdapter, enrichVjudgeRemoteIds, fetchVjudgeRemoteRunId } from '../src/adapters/vjudge.ts';
import { getAdapter, register, unregisterAdapter } from '../src/adapters/registry.ts';
import { syncPlatform } from '../src/adapters/sync.ts';
import { fixVjudgeRemoteDuplicates } from '../src/db/vjudgeRemoteFix.ts';
import type { NormalizedSubmission } from '../../shared/src/index.ts';

/**
 * 回归（VJudge 转发站去重）：在 VJudge 上用**已绑定的原 OJ 账号**提交时，VJudge 只是把
 * 请求转发给原站 —— 同一次提交因此在两站各有一条记录：
 *
 *   原站  luogu 313691726  AC 2026-12-04T15:05:40Z
 *   VJudge vjudge 74619001  AC 2026-12-04T15:05:12Z
 *
 * 唯一键 (user_id, platform, account, external_id) 在两行之间毫无交集，两边各同步一次就是
 * 两条提交。唯一的「同一条」凭据是原站提交号
 * （VJudge 的 /solution/data/{runId} 下发 remoteRunId）。
 */

const T = (offsetSec: number) => new Date(Date.UTC(2026, 11, 4, 15, 5, 12) + offsetSec * 1000).toISOString();

/** 一条 VJudge 转发行（题目已映射回原 OJ）；remoteExternalId 可有可无 */
const forwarded = (over: Partial<NormalizedSubmission> = {}): NormalizedSubmission => ({
  externalId: '74619001',
  submittedAt: T(0),
  verdict: 'AC',
  language: 'C++',
  problem: {
    platform: 'luogu',
    problemKey: 'P1908',
    title: 'P1908',
    url: 'https://www.luogu.com.cn/problem/P1908',
    tags: [],
  },
  ...over,
});

/** 原站自己那次提交（提交号是原站的，题目平台与来源平台相同） */
const origin = (over: Partial<NormalizedSubmission> = {}): NormalizedSubmission => ({
  externalId: '313691726',
  submittedAt: T(28),
  verdict: 'AC',
  language: 'C++17',
  problem: {
    platform: 'luogu',
    problemKey: 'P1908',
    title: 'P1908',
    url: 'https://www.luogu.com.cn/problem/P1908',
    tags: [],
  },
  ...over,
});

const countSubs = (db: ReturnType<typeof createDb>) =>
  (db.prepare('SELECT COUNT(*) AS n FROM submissions').get() as { n: number }).n;

const viaVjudge = { account: 'forwarder', sourcePlatform: 'vjudge' } as const;
const viaLuogu = { account: 'native', sourcePlatform: 'luogu' } as const;

test('已核实的转发在重启后缺号重放仍只计一次，独立 run 不受影响', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vjudge-replay-'));
  try {
    for (const order of ['native', 'forward', 'startup']) {
      const file = join(dir, order + '.db');
      const before = createDb(file);
      try {
        const via = forwarded({ remoteExternalId: origin().externalId });
        if (order === 'forward') insertNormalized(before, 1, [via], viaVjudge);
        insertNormalized(before, 1, [origin()], viaLuogu);
        if (order === 'native') insertNormalized(before, 1, [via], viaVjudge);
        if (order === 'startup') {
          insertNormalized(before, 1, [forwarded()], viaVjudge);
          before.prepare("UPDATE submissions SET remote_external_id = ? WHERE platform = 'vjudge'").run(origin().externalId);
        }
      } finally { before.close(); }

      const db = createDb(file);
      try {
        assert.equal(countSubs(db), 1);
        const result = insertNormalized(db, 1, [forwarded(), forwarded({ externalId: '74619002' })], viaVjudge);
        assert.deepEqual(result, { imported: 1, skipped: 1 }, order);
        assert.equal(countSubs(db), 2);
        assert.equal(computeOverall(db, 1).solvedProblems, 1);
        db.prepare("DELETE FROM submissions WHERE platform = 'luogu'").run();
        assert.equal(insertNormalized(db, 1, [forwarded()], viaVjudge).imported, 1, '原站行删除后可重新同步');
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      } finally { db.close(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('补抓失败后，增量同步能重新核实缺号记录，已合并的 run 可正常早停', async () => {
  const db = createDb(':memory:');
  const previous = getAdapter('vjudge');
  const runId = 8500091;
  let queries = 0;
  register(createVjudgeAdapter(undefined, {
    async fetchPage(url) {
      if (url.includes('/status/data')) {
        return { status: 200, body: JSON.stringify({ data: [
          { runId, time: Date.parse(T(0)), oj: '洛谷', probNum: 'P1908', status: 'Accepted',
            processing: false, userName: viaVjudge.account },
        ] }) };
      }
      queries += 1;
      if (queries === 1) throw new Error('temporary failure');
      return { status: 200, body: JSON.stringify({ runId, remoteRunId: origin().externalId }) };
    },
  }));
  try {
    insertNormalized(db, 1, [origin()], viaLuogu);
    for (const count of [2, 1, 1]) {
      const result = await syncPlatform(db, 'vjudge', viaVjudge.account);
      assert.deepEqual(result.errors, []);
      assert.equal(countSubs(db), count);
      if (count === 1) assert.equal(result.imported, 0);
    }
    assert.equal(queries, 2);
  } finally {
    if (previous) register(previous);
    else unregisterAdapter('vjudge');
    db.close();
  }
});

test('补抓只认对应 run 的有效原站号，错行、占位值、非标量都不能作为合并凭据', async () => {
  const read = (body: object) => fetchVjudgeRemoteRunId('123', async () => ({ status: 200, body: JSON.stringify(body) }));
  assert.equal(await read({ runId: 124, remoteRunId: '456' }), null);
  for (const remoteRunId of [null, '', 0, -1, '000', 'unknown', 'manual:456', true, [456], {}, 1.5, 2 ** 54]) {
    assert.equal(await read({ runId: 123, remoteRunId }), null);
  }
  assert.equal(await read({ runId: 123, remoteRunId: 456 }), '456');
  assert.equal(await read({ runId: '123', remoteRunId: ' 456 ' }), '456');
});

test('同一原站号的多个转发均能核实，关联按用户与 VJudge 账号隔离', () => {
  const db = createDb(':memory:');
  try {
    db.exec("INSERT INTO users (id, username) VALUES (2, 'other')");
    const verified = forwarded({ remoteExternalId: origin().externalId });
    const second = forwarded({ externalId: '74619002', remoteExternalId: origin().externalId });
    insertNormalized(db, 1, [verified, second], viaVjudge);
    insertNormalized(db, 2, [verified], viaVjudge);
    insertNormalized(db, 1, [origin()], viaLuogu);
    assert.equal(computeOverall(db, 1).attempts, 1);
    assert.equal(computeOverall(db, 2).attempts, 1);
    assert.equal(fixVjudgeRemoteDuplicates(db).removed, 0);
    assert.equal(insertNormalized(db, 1, [forwarded(), forwarded({ externalId: second.externalId })], viaVjudge).skipped, 2);
    assert.equal(insertNormalized(db, 1, [forwarded()], { ...viaVjudge, account: 'other' }).imported, 1);
    assert.equal(insertNormalized(db, 1, [forwarded()], { ...viaVjudge, clearPlatform: 'vjudge' }).imported, 1);
    assert.equal(countSubs(db), 3);
  } finally { db.close(); }
});

test('同秒、同题、同判定的独立提交：两种同步顺序、重复同步和启动修复均保留两次 AC', () => {
  for (const remoteExternalId of [undefined, '313691727']) {
    for (const reverse of [false, true]) {
      const db = createDb(':memory:');
      try {
        const problem = { ...origin().problem, tags: ['dp'] };
        const steps = [
          () => insertNormalized(db, 1, [forwarded({ problem, remoteExternalId })], viaVjudge),
          () => insertNormalized(db, 1, [origin({ problem, submittedAt: T(0) })], viaLuogu),
        ];
        if (reverse) steps.reverse();
        for (const step of [...steps, ...steps]) step();
        assert.equal(fixVjudgeRemoteDuplicates(db).removed, 0);
        assert.equal(countSubs(db), 2);
        const now = new Date(T(0));
        const stats = computeOverall(db, 1);
        assert.deepEqual([stats.attempts, stats.ac, stats.solvedProblems], [2, 2, 1]);
        for (const { account, sourcePlatform: platform } of [viaVjudge, viaLuogu]) {
          assert.equal(computeOverall(db, 1, { platform, account }).attempts, 1);
        }
        const day = computeHeatmap(db, 1, { days: 1, now });
        const week = computeTrend(db, 1, 1, now)[0];
        assert.deepEqual([day.totalAttempts, day.totalAc, day.totalSolved], [2, 2, 1]);
        assert.deepEqual([week.attempts, week.ac, week.solved], [2, 2, 1]);
        const summary = buildPracticeSummary(db, 1).overall;
        assert.deepEqual([summary.submissions, summary.problems, summary.solved], [2, 1, 1]);
        const tag = computeWeakness(db, 1, { minAttempts: 1 }).items[0];
        assert.deepEqual([tag.attempts, tag.ac, tag.solved], [2, 2, 1]);
      } finally { db.close(); }
    }
  }
});

test('原站号相同才升级：忽略改判和排队时间差，采用原站账号，再同步不重复', () => {
  const db = createDb(':memory:');
  try {
    const direct = origin({ submittedAt: T(3000), context: 'contest' });
    const via = forwarded({ remoteExternalId: direct.externalId, verdict: 'WA' });
    insertNormalized(db, 1, [via], viaVjudge);
    insertNormalized(db, 1, [direct], viaLuogu);
    insertNormalized(db, 1, [via], viaVjudge);
    insertNormalized(db, 1, [direct], viaLuogu);
    assert.equal(countSubs(db), 1);
    const row = db.prepare('SELECT platform, account, verdict, submitted_at, context FROM submissions').get();
    assert.deepEqual({ ...row }, {
      platform: 'luogu', account: viaLuogu.account, verdict: 'AC', submitted_at: T(3000), context: 'contest',
    });
  } finally { db.close(); }
});

test('先缺号再补齐：仅清理已被确认的转发记录，其他同题提交不动', () => {
  for (const nativeFirst of [true, false]) {
    const db = createDb(':memory:');
    try {
      const other = forwarded({ externalId: '74619002' });
      insertNormalized(db, 1, [forwarded(), other], viaVjudge);
      if (nativeFirst) insertNormalized(db, 1, [origin()], viaLuogu);
      insertNormalized(db, 1, [forwarded({ remoteExternalId: origin().externalId })], viaVjudge);
      if (!nativeFirst) insertNormalized(db, 1, [origin()], viaLuogu);
      const ids = db.prepare('SELECT external_id FROM submissions ORDER BY external_id').all();
      assert.deepEqual(ids.map(r => r.external_id), [origin().externalId, other.externalId]);
    } finally { db.close(); }
  }
});

test('洛谷比赛题转正后立即核对整题的转发，保留独立提交和原站改判', () => {
  const db = createDb(':memory:');
  try {
    const temporary = { ...origin().problem, problemKey: 'T10001' };
    insertNormalized(db, 1, [
      origin({ problem: temporary, verdict: 'WA' }),
      origin({ problem: temporary, externalId: '80002' }),
    ], viaLuogu);
    insertNormalized(db, 1, [
      forwarded({ remoteExternalId: origin().externalId }),
      forwarded({ externalId: '90002', remoteExternalId: '80002' }),
      forwarded({ externalId: '90003', remoteExternalId: '80003' }),
      forwarded({ externalId: '90004' }),
    ], viaVjudge);
    assert.equal(countSubs(db), 6, '尚未确认 T 号和 P 号对应时不能按提交号猜题');
    assert.deepEqual(insertNormalized(db, 1, [origin()], viaLuogu), { imported: 1, skipped: 0 });
    const rows = db.prepare('SELECT external_id, verdict FROM submissions ORDER BY id').all();
    assert.deepEqual(rows.map(r => [r.external_id, r.verdict]), [
      [origin().externalId, 'AC'], ['80002', 'AC'], ['90003', 'AC'], ['90004', 'AC'],
    ]);
    insertNormalized(db, 1, [forwarded(), forwarded({ externalId: '90002' })], viaVjudge);
    assert.equal(countSubs(db), 4, '缺号重放也不会复活两条已确认的转发');
    assert.equal(fixVjudgeRemoteDuplicates(db).removed, 0, '不依赖重启修复');
  } finally { db.close(); }
});

test('VJudge 同一 run 改发正式题号并带回原站号时，不残留临时题号的重复记录', () => {
  const db = createDb(':memory:');
  try {
    insertNormalized(db, 1, [origin()], viaLuogu);
    insertNormalized(db, 1, [forwarded({ problem: { ...origin().problem, problemKey: 'T10001' } })], viaVjudge);
    assert.equal(countSubs(db), 2);
    insertNormalized(db, 1, [forwarded({ remoteExternalId: origin().externalId })], viaVjudge);
    assert.equal(countSubs(db), 1);
    assert.equal(db.prepare('SELECT platform FROM submissions').get()?.platform, 'luogu');
    assert.equal(insertNormalized(db, 1, [forwarded()], viaVjudge).skipped, 1);
  } finally { db.close(); }
});

test('已合并的 run 先由 VJudge 改发洛谷正式题号，缺号重放也保留原站身份和改判', () => {
  for (const nativeFirst of [true, false]) {
    for (const remoteExternalId of [undefined, origin().externalId]) {
      const db = createDb(':memory:');
      try {
        const problem = { ...origin().problem, problemKey: 'T10001' };
        const via = forwarded({ problem, remoteExternalId: origin().externalId });
        const direct = origin({ problem, context: 'contest' });
        if (nativeFirst) insertNormalized(db, 1, [direct], viaLuogu);
        insertNormalized(db, 1, [via, forwarded({ problem, externalId: '90002' })], viaVjudge);
        if (!nativeFirst) insertNormalized(db, 1, [direct], viaLuogu);
        const originalId = db.prepare("SELECT id FROM submissions WHERE platform = 'luogu'").get()!.id;

        const replay = forwarded({ remoteExternalId, verdict: 'WA' });
        assert.deepEqual(insertNormalized(db, 1, [replay], viaVjudge), { imported: 1, skipped: 0 });
        const rows = db.prepare(
          `SELECT s.id, s.account, s.external_id, s.verdict, s.context, p.problem_key
             FROM submissions s JOIN problems p ON p.id = s.problem_id ORDER BY s.platform`,
        ).all();
        assert.deepEqual(rows.map(r => [r.account, r.external_id, r.verdict, r.problem_key]), [
          ['native', direct.externalId, 'AC', 'P1908'], ['forwarder', '90002', 'AC', 'P1908'],
        ]);
        assert.equal(rows[0].id, originalId);
        assert.equal(rows[0].context, 'contest');
        assert.equal(computeOverall(db, 1).solvedProblems, 1);
        assert.equal(insertNormalized(db, 1, [via, forwarded()], viaVjudge).skipped, 2);
        assert.equal(insertNormalized(db, 1, [origin({ verdict: 'WA' })], viaLuogu).imported, 1);
        assert.equal(countSubs(db), 2);
        assert.equal(computeOverall(db, 1, { platform: 'luogu' }).ac, 0);
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      } finally { db.close(); }
    }
  }
});

test('旧关联不能跨账号、原站或冲突的原站号把临时题并入正式题', () => {
  const problem = { ...origin().problem, problemKey: 'T10001' };
  for (const [replay, account] of [
    [forwarded(), 'other'],
    [forwarded({ problem: { ...origin().problem, platform: 'codeforces' } }), viaVjudge.account],
    [forwarded({ remoteExternalId: '80002' }), viaVjudge.account],
  ] as const) {
    const db = createDb(':memory:');
    try {
      insertNormalized(db, 1, [origin({ problem })], viaLuogu);
      insertNormalized(db, 1, [forwarded({ problem, remoteExternalId: origin().externalId })], viaVjudge);
      insertNormalized(db, 1, [replay], { ...viaVjudge, account });
      // 再次缺号不能抹掉前一次返回的冲突证据。
      insertNormalized(db, 1, [{ ...replay, remoteExternalId: undefined }], { ...viaVjudge, account });
      assert.equal(fixVjudgeRemoteDuplicates(db).removed, 0);
      assert.equal(countSubs(db), 2);
      assert.equal(computeOverall(db, 1).solvedProblems, 2);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM problems WHERE problem_key = 'T10001'").get()?.n, 1);
    } finally { db.close(); }
  }
});

test('同一 run 的新原站号已匹配另一条原站提交，缺号重放不能再沿旧关联并题', () => {
  for (const order of ['native', 'forward', 'startup']) {
    const db = createDb(':memory:');
    try {
      const problem = { ...origin().problem, problemKey: 'T10001' };
      const next = origin({ externalId: '80002' });
      const replay = forwarded({ remoteExternalId: next.externalId });
      insertNormalized(db, 1, [origin({ problem })], viaLuogu);
      insertNormalized(db, 1, [forwarded({ problem, remoteExternalId: origin().externalId })], viaVjudge);
      if (order === 'forward') insertNormalized(db, 1, [replay], viaVjudge);
      insertNormalized(db, 1, [next], viaLuogu);
      if (order === 'native') insertNormalized(db, 1, [replay], viaVjudge);
      if (order === 'startup') {
        // 模拟旧库同时留有临时题关联和正式题的已核实转发行。
        db.prepare(`INSERT INTO submissions
          (user_id, platform, account, problem_id, verdict, submitted_at, external_id, remote_external_id)
          SELECT user_id, 'vjudge', ?, problem_id, verdict, submitted_at, ?, external_id
            FROM submissions WHERE external_id = ?`).run(viaVjudge.account, replay.externalId, next.externalId);
        assert.equal(fixVjudgeRemoteDuplicates(db).removed, 1);
      }
      assert.deepEqual(insertNormalized(db, 1, [forwarded({ verdict: 'WA' })], viaVjudge),
        { imported: 0, skipped: 1 }, order);
      const rows = db.prepare(
        `SELECT s.external_id, p.problem_key, s.verdict FROM submissions s
           JOIN problems p ON p.id = s.problem_id ORDER BY s.external_id`,
      ).all();
      assert.deepEqual(rows.map(r => [r.external_id, r.problem_key, r.verdict]), [
        [origin().externalId, 'T10001', 'AC'], [next.externalId, 'P1908', 'AC'],
      ], order);
      assert.equal(computeOverall(db, 1).solvedProblems, 2);
      assert.equal(fixVjudgeRemoteDuplicates(db).removed, 0);
      db.prepare('DELETE FROM submissions WHERE external_id = ?').run(origin().externalId);
      assert.equal(insertNormalized(db, 1, [forwarded()], viaVjudge).skipped, 1, order);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { db.close(); }
  }
});

test('未合并的 VJudge 行收到冲突原站号时不能搬走整道临时题或改判', () => {
  const db = createDb(':memory:');
  try {
    const problem = { ...origin().problem, problemKey: 'T10001' };
    insertNormalized(db, 1, [origin({ problem, externalId: '80003' }), origin()], viaLuogu);
    insertNormalized(db, 1, [forwarded({ problem, remoteExternalId: '80002' })], viaVjudge);
    const conflict = forwarded({ remoteExternalId: origin().externalId, verdict: 'WA' });
    assert.deepEqual(insertNormalized(db, 1, [conflict, forwarded()], viaVjudge), { imported: 0, skipped: 2 });
    assert.equal(computeOverall(db, 1).solvedProblems, 2);
    assert.equal(countSubs(db), 3);
    assert.equal(db.prepare("SELECT verdict FROM submissions WHERE platform = 'vjudge'").get()?.verdict, 'AC');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM deleted_problems').get()?.n, 0);
    // 原站确认同一提交从 T 转到 P 后，仍可正常并题和认领。
    insertNormalized(db, 1, [origin({ problem, externalId: '80002' }), origin({ externalId: '80002' })], viaLuogu);
    assert.equal(countSubs(db), 3);
    assert.equal(computeOverall(db, 1).solvedProblems, 1);
  } finally { db.close(); }
});

test('同一 run 在临时题阶段已出现两个原站号，不能凭缺号的正式题重放并题', () => {
  for (const linked of [false, true]) {
    const db = createDb(':memory:');
    try {
      const problem = { ...origin().problem, problemKey: 'T10001' };
      insertNormalized(db, 1, [
        origin({ problem, externalId: linked ? origin().externalId : '80003' }),
        origin({ externalId: '80002' }),
      ], viaLuogu);
      insertNormalized(db, 1, [
        forwarded({ problem, remoteExternalId: origin().externalId }),
        forwarded({ problem, remoteExternalId: '80002' }),
      ], viaVjudge);
      assert.equal(countSubs(db), 3);
      assert.equal(insertNormalized(db, 1, [forwarded()], viaVjudge).skipped, 1);
      assert.equal(computeOverall(db, 1).solvedProblems, 2);
      assert.equal(countSubs(db), 3);
    } finally { db.close(); }
  }
});

test('正式题关联不能挡住带有另一原站号的临时题转发', () => {
  const db = createDb(':memory:');
  try {
    const problem = { ...origin().problem, problemKey: 'T10001' };
    insertNormalized(db, 1, [origin()], viaLuogu);
    insertNormalized(db, 1, [forwarded({ remoteExternalId: origin().externalId })], viaVjudge);
    const different = forwarded({ problem, remoteExternalId: '80002' });
    assert.equal(insertNormalized(db, 1, [different], viaVjudge).imported, 1);
    assert.equal(insertNormalized(db, 1, [forwarded()], viaVjudge).skipped, 1);
    assert.equal(computeOverall(db, 1).solvedProblems, 2);
    assert.equal(countSubs(db), 2);
    assert.equal(db.prepare("SELECT remote_external_id FROM submissions WHERE platform = 'vjudge'").get()?.remote_external_id, '80002');
    // 原站也确认了另一条 T 号提交。即使两条冲突记录均已被原站认领，缺号仍不足以把两题合并。
    insertNormalized(db, 1, [origin({ problem, externalId: '80002' })], viaLuogu);
    insertNormalized(db, 1, [forwarded(), different, forwarded()], viaVjudge);
    assert.equal(computeOverall(db, 1).solvedProblems, 2);
    assert.equal(computeOverall(db, 1, { platform: 'luogu' }).attempts, 2);
    assert.equal(countSubs(db), 2);
  } finally { db.close(); }
});

test('冲突记录跨重启保留，原站认领后仍拦住缺号改题，核实改号或重置后清除', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vjudge-conflict-'));
  try {
    for (const resolve of ['native', 'verified', 'reset']) {
      const file = join(dir, resolve + '.db');
      const problem = { ...origin().problem, problemKey: 'T10001' };
      const via = forwarded({ remoteExternalId: origin().externalId });
      const before = createDb(file);
      try {
        insertNormalized(before, 1, [{ ...via, problem }, forwarded({ remoteExternalId: '80002' })], viaVjudge);
        assert.equal(before.prepare('SELECT COUNT(*) AS n FROM problems').get()?.n, 1);
      } finally { before.close(); }

      const db = createDb(file);
      try {
        assert.equal(insertNormalized(db, 1, [forwarded()], viaVjudge).skipped, 1);
        insertNormalized(db, 1, [origin({ problem })], viaLuogu);
        assert.equal(insertNormalized(db, 1, [forwarded()], viaVjudge).skipped, 1);
        assert.equal(db.prepare('SELECT problem_key FROM problems').get()?.problem_key, 'T10001');
        if (resolve === 'reset') {
          insertNormalized(db, 1, [], { ...viaVjudge, clearPlatform: 'vjudge' });
          assert.equal(insertNormalized(db, 1, [forwarded()], viaVjudge).imported, 1);
        } else {
          if (resolve === 'native') insertNormalized(db, 1, [origin()], viaLuogu);
          else insertNormalized(db, 1, [via], viaVjudge);
          assert.equal(db.prepare('SELECT problem_key FROM problems').get()?.problem_key, 'P1908');
          assert.equal(insertNormalized(db, 1, [forwarded()], viaVjudge).skipped, 1);
          assert.equal(countSubs(db), 1);
        }
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM vjudge_problem_conflicts').get()?.n, 0);
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      } finally { db.close(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('先收到洛谷正式题号时，迟到的临时题号不能把原站或转发记录改回 T 号', () => {
  for (const kind of ['native', 'forward', 'linked']) {
    const db = createDb(':memory:');
    try {
      const problem = { ...origin().problem, problemKey: 'T10001' };
      const remoteExternalId = kind === 'forward' ? '80002' : origin().externalId;
      insertNormalized(db, 1, [origin()], viaLuogu);
      if (kind !== 'native') insertNormalized(db, 1, [forwarded({ remoteExternalId })], viaVjudge);
      const stale = kind === 'native' ? origin({ problem, verdict: 'WA' })
        : forwarded({ problem, remoteExternalId, verdict: 'WA' });
      const options = kind === 'native' ? viaLuogu : viaVjudge;
      assert.deepEqual(insertNormalized(db, 1, [stale, { ...stale, remoteExternalId: undefined }], options),
        { imported: 0, skipped: 2 }, kind);
      assert.deepEqual(db.prepare('SELECT problem_key FROM problems').all().map(r => r.problem_key), ['P1908']);
      assert.equal(computeOverall(db, 1).ac, kind === 'forward' ? 2 : 1);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM deleted_problems').get()?.n, 0);
    } finally { db.close(); }
  }
});

test('存量核对只清除同一题已有关联的缺号重放，保留其他账号和独立 run', () => {
  const db = createDb(':memory:');
  try {
    insertNormalized(db, 1, [origin()], viaLuogu);
    insertNormalized(db, 1, [forwarded({ remoteExternalId: origin().externalId })], viaVjudge);
    insertNormalized(db, 1, [forwarded()], { ...viaVjudge, account: 'other' });
    insertNormalized(db, 1, [forwarded({ externalId: '90002' })], viaVjudge);
    // 旧版在 VJudge 先改号、原站随后改号的情况下会留下有明确关联但缺号的同题重复行。
    db.prepare(`INSERT INTO submissions (user_id, platform, account, problem_id, verdict, submitted_at, external_id)
      SELECT user_id, 'vjudge', ?, problem_id, 'AC', submitted_at, ? FROM submissions WHERE platform = 'luogu'`)
      .run(viaVjudge.account, forwarded().externalId);
    assert.equal(fixVjudgeRemoteDuplicates(db).removed, 1);
    assert.equal(fixVjudgeRemoteDuplicates(db).removed, 0);
    const rows = db.prepare("SELECT account, external_id FROM submissions WHERE platform = 'vjudge' ORDER BY account").all();
    assert.deepEqual(rows.map(r => [r.account, r.external_id]), [['forwarder', '90002'], ['other', forwarded().externalId]]);
  } finally { db.close(); }
});

test('旧库中的占位原站号允许重新补抓，已有有效但不同的原站号不受影响', () => {
  const db = createDb(':memory:');
  try {
    insertNormalized(db, 1, [origin()], viaLuogu);
    insertNormalized(db, 1, [forwarded(), forwarded({ externalId: '90002', remoteExternalId: '80002' })], viaVjudge);
    db.prepare("UPDATE submissions SET remote_external_id = '0' WHERE platform = 'vjudge' AND external_id = ?")
      .run(forwarded().externalId);
    assert.equal(fixVjudgeRemoteDuplicates(db).removed, 0);
    assert.equal(countSubs(db), 3);
    const pending = db.prepare("SELECT external_id FROM submissions WHERE platform = 'vjudge' AND remote_external_id IS NULL").all();
    assert.deepEqual(pending.map(r => r.external_id), [forwarded().externalId]);
    insertNormalized(db, 1, [], { ...viaVjudge, rechecks: [forwarded({ remoteExternalId: origin().externalId })] });
    assert.equal(countSubs(db), 2);
    assert.equal(db.prepare("SELECT remote_external_id FROM submissions WHERE platform = 'vjudge'").get()?.remote_external_id, '80002');
  } finally { db.close(); }
});

test('即使提交号相等也不能合并不同题目或不同原站的提交', () => {
  const db = createDb(':memory:');
  try {
    insertNormalized(db, 1, [origin()], viaLuogu);
    const rows = [
      forwarded({ problem: { ...origin().problem, problemKey: 'P1001' }, remoteExternalId: origin().externalId }),
      forwarded({ problem: { ...origin().problem, platform: 'codeforces' }, externalId: '74619003',
        remoteExternalId: origin().externalId }),
    ];
    insertNormalized(db, 1, rows, viaVjudge);
    fixVjudgeRemoteDuplicates(db);
    assert.equal(countSubs(db), 3);
  } finally { db.close(); }
});

test('VJudge 转发行带原站提交号：原站先入库时不再新增第二行', () => {
  const db = createDb(':memory:');
  try {
    // 原站先同步：库里已有原站那条提交
    insertNormalized(db, 1, [origin()], { account: '1892580', sourcePlatform: 'luogu' });
    assert.equal(countSubs(db), 1);

    // VJudge 后同步：同一次提交（remoteExternalId = 原站提交号）→ 跳过
    const r = insertNormalized(db, 1, [forwarded({ remoteExternalId: '313691726' })], {
      account: 'ZFhiehie',
      sourcePlatform: 'vjudge',
    });
    assert.deepEqual(r, { imported: 0, skipped: 1 }, '被认成同一条，不算新增');
    assert.equal(countSubs(db), 1, '提交数不翻倍');

    // 统计里这次提交只算一次（修复前是两次）
    const stats = computeOverall(db, 1);
    assert.equal(stats.attempts, 1);
    assert.equal(stats.ac, 1);
    assert.equal(stats.solvedProblems, 1);
  } finally { db.close(); }
});

test('VJudge 先入库时，原站那次提交把转发记录升级成原站身份（仍只有一行）', () => {
  const db = createDb(':memory:');
  try {
    insertNormalized(db, 1, [forwarded({ remoteExternalId: '313691726' })], {
      account: 'ZFhiehie',
      sourcePlatform: 'vjudge',
    });
    assert.equal(countSubs(db), 1);

    // 原站后同步：同一次提交，库里已有的那条其实是 VJudge 转发的
    const r = insertNormalized(db, 1, [origin()], { account: '1892580', sourcePlatform: 'luogu' });
    assert.equal(r.imported, 1, '升级了既有行，而不是插新行');
    assert.equal(countSubs(db), 1, '仍然只有一行');

    const row = db
      .prepare('SELECT platform, external_id, remote_external_id FROM submissions')
      .get() as { platform: string; external_id: string; remote_external_id: string | null };
    assert.equal(row.platform, 'luogu', '保留原站身份');
    assert.equal(row.external_id, '313691726', '换成原站提交号');
    assert.equal(row.remote_external_id, '313691726', '并记下它是哪一次原站提交');
  } finally { db.close(); }
});

test('VJudge 先到且缺原站号：同题、同判定、相隔 28 秒也保留两次提交', () => {
  const db = createDb(':memory:');
  try {
    // v0.17 之前落库的 VJudge 行：remote_external_id 为空
    insertNormalized(db, 1, [forwarded()], { account: 'ZFhiehie', sourcePlatform: 'vjudge' });
    assert.equal(countSubs(db), 1);

    const r = insertNormalized(db, 1, [origin()], { account: '1892580', sourcePlatform: 'luogu' });
    assert.equal(r.imported, 1);
    assert.equal(countSubs(db), 2);
    assert.equal(fixVjudgeRemoteDuplicates(db).removed, 0);
    assert.equal(countSubs(db), 2, '再次启动也不能猜测性归并');
  } finally { db.close(); }
});

test('没有原站提交号时维持原行为：拿不到凭据就不猜，两条各自保留', () => {
  const db = createDb(':memory:');
  try {
    insertNormalized(db, 1, [origin()], { account: '1892580', sourcePlatform: 'luogu' });
    insertNormalized(db, 1, [forwarded()], { account: 'ZFhiehie', sourcePlatform: 'vjudge' });
    // 两行都留着 —— 数据源没给出凭据时不做猜测性合并（宁可多一行，不能并错题）
    assert.equal(countSubs(db), 2);
  } finally { db.close(); }
});

test('同一次提交的原站号只对「转发到别的 OJ」的行生效（本应用没有的 OJ 不受影响）', () => {
  const db = createDb(':memory:');
  try {
    // 来源平台 == 题目平台（非转发）：remoteExternalId 不参与去重
    const self = origin({ remoteExternalId: '999' });
    const r1 = insertNormalized(db, 1, [self], { account: 'a', sourcePlatform: 'luogu' });
    const r2 = insertNormalized(db, 1, [origin()], { account: 'a', sourcePlatform: 'luogu' });
    assert.equal(r1.imported, 1);
    assert.equal(r2.imported, 0, '同账号同提交号照旧走唯一键');
    assert.equal(countSubs(db), 1);

    // 本应用没有的 OJ：落 vjudge 身份，不存在与原站撞行
    const unknownOj = forwarded({
      externalId: '74619002',
      remoteExternalId: '313691726',
      problem: {
        platform: 'vjudge',
        problemKey: 'SPOJ-TEST',
        title: 'SPOJ-TEST',
        url: 'https://vjudge.net/problem/SPOJ-TEST',
        tags: [],
      },
    });
    insertNormalized(db, 1, [unknownOj], { account: 'ZFhiehie', sourcePlatform: 'vjudge' });
    assert.equal(countSubs(db), 2, '未接入 OJ 的提交照常入库');
  } finally { db.close(); }
});

test('VJudge 适配器：列表接口不下发 remoteRunId，补抓时按行填上', async () => {
  const adapter = createVjudgeAdapter(async () => Response.json({ data: [
    { runId: 101, time: Date.UTC(2026, 11, 4, 15, 5, 12), oj: '洛谷', probNum: 'P1908', status: 'Accepted', processing: false, userName: 'Fantasy____' },
    { runId: 102, time: Date.UTC(2026, 11, 4, 15, 6, 12), oj: 'SPOJ', probNum: 'TEST', status: 'Accepted', processing: false, userName: 'Fantasy____' },
  ] }));
  const rows = await adapter.fetchUserSubmissions('Fantasy____', { pageDelayMs: 0 });
  assert.deepEqual(rows.map(r => r.externalId), ['101', '102']);

  // 写入层拿到的行还没有 remoteExternalId（列表接口没有这个字段）
  assert.ok(rows.every(r => r.remoteExternalId === undefined));

  const seen: string[] = [];
  await enrichVjudgeRemoteIds(rows, async (url) => {
    seen.push(url);
    if (url.endsWith('/101')) return { status: 200, body: JSON.stringify({ runId: 101, remoteRunId: '313691726' }) };
    return { status: 200, body: JSON.stringify({ runId: 102, remoteRunId: null }) };
  });

  assert.equal(rows[0]!.remoteExternalId, '313691726', '已接入的原 OJ：拿到原站提交号');
  assert.equal(rows[1]!.remoteExternalId, undefined, '未接入的 OJ 不去查、也拿不到');
  assert.deepEqual(seen.map(u => u.split('/').pop()), ['101'], '只对「转发到本应用已接入 OJ」的行发请求');
});

test('VJudge 适配器：远程提交号请求失败时降级，不影响同步', async () => {
  const adapter = createVjudgeAdapter(async () => Response.json({ data: [
    { runId: 201, time: Date.UTC(2026, 11, 4, 15, 5, 12), oj: '洛谷', probNum: 'P1908', status: 'Accepted', processing: false, userName: 'Fantasy____' },
  ] }));
  const rows = await adapter.fetchUserSubmissions('Fantasy____', { pageDelayMs: 0 });
  // 单条查询炸掉（网络/挑战页）→ 该行没有 remoteExternalId，其余字段完好
  await enrichVjudgeRemoteIds(rows, async () => { throw new Error('boom'); });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.remoteExternalId, undefined);
  assert.equal(rows[0]!.verdict, 'AC');
});

test('存量修复：只合并已有明确原站号的重复记录，保留原站行且幂等', () => {
  const db = createDb(':memory:');
  try {
    // 绕过新的去重，直接按旧行为造出两行（模拟老数据）
    insertNormalized(db, 1, [origin()], { account: '1892580', sourcePlatform: 'luogu' });
    insertNormalized(db, 1, [forwarded()], { account: 'ZFhiehie', sourcePlatform: 'vjudge' });
    db.prepare("UPDATE submissions SET remote_external_id = ? WHERE platform = 'vjudge'").run(origin().externalId);
    assert.equal(countSubs(db), 2, '造出重复');

    const r = fixVjudgeRemoteDuplicates(db);
    assert.deepEqual(r, { groups: 1, removed: 1, skipped: 0 });
    assert.equal(countSubs(db), 1);

    const row = db.prepare('SELECT platform, external_id, verdict FROM submissions').get() as
      | { platform: string; external_id: string; verdict: string }
      | undefined;
    assert.equal(row?.platform, 'luogu', '保留原站行');
    assert.equal(row?.external_id, '313691726');

    const stats = computeOverall(db, 1);
    assert.equal(stats.attempts, 1);
    assert.equal(stats.solvedProblems, 1);

    // 幂等：再跑一次是空操作
    assert.deepEqual(fixVjudgeRemoteDuplicates(db), { groups: 0, removed: 0, skipped: 0 });
    assert.equal(countSubs(db), 1);
  } finally { db.close(); }
});

test('存量修复：缺少原站号的 VJudge 行不强行配对', () => {
  const db = createDb(':memory:');
  try {
    insertNormalized(db, 1, [origin({ verdict: 'WA' })], { account: '1892580', sourcePlatform: 'luogu' });
    // 同题同用户，缺少原站号，无法确认是否是同一次提交。
    insertNormalized(db, 1, [forwarded({ submittedAt: T(2400) })], { account: 'ZFhiehie', sourcePlatform: 'vjudge' });
    const r = fixVjudgeRemoteDuplicates(db);
    assert.equal(r.removed, 0, '缺号时保留两条');
    assert.equal(countSubs(db), 2);
  } finally { db.close(); }
});
