import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDb } from '../src/db/index.ts';
import { insertNormalized } from '../src/import/importService.ts';
import { computeOverall } from '../src/analysis/stats.ts';
import { createVjudgeAdapter } from '../src/adapters/vjudge.ts';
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
 * 两条提交：提交数翻倍、AC 率被腰斩、热力图一天两点。唯一的「同一条」凭据是原站提交号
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

test('老数据（VJudge 行还没回填原站提交号）也能被原站同步接上', () => {
  const db = createDb(':memory:');
  try {
    // v0.17 之前落库的 VJudge 行：remote_external_id 为空
    insertNormalized(db, 1, [forwarded()], { account: 'ZFhiehie', sourcePlatform: 'vjudge' });
    assert.equal(countSubs(db), 1);

    const r = insertNormalized(db, 1, [origin()], { account: '1892580', sourcePlatform: 'luogu' });
    assert.equal(r.imported, 1);
    assert.equal(countSubs(db), 1, '按「同题目 + 时间邻近」接住，不再多一行');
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
  const { enrichVjudgeRemoteIds } = await import('../src/adapters/vjudge.ts');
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
  const { enrichVjudgeRemoteIds } = await import('../src/adapters/vjudge.ts');
  // 单条查询炸掉（网络/挑战页）→ 该行没有 remoteExternalId，其余字段完好
  await enrichVjudgeRemoteIds(rows, async () => { throw new Error('boom'); });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.remoteExternalId, undefined);
  assert.equal(rows[0]!.verdict, 'AC');
});

test('存量修复：把已落库的两行并成一行（保留原站行），且幂等', () => {
  const db = createDb(':memory:');
  try {
    // 绕过新的去重，直接按旧行为造出两行（模拟老数据）
    insertNormalized(db, 1, [origin()], { account: '1892580', sourcePlatform: 'luogu' });
    insertNormalized(db, 1, [forwarded()], { account: 'ZFhiehie', sourcePlatform: 'vjudge' });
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

test('存量修复：判定不同 / 时间相差太远的 VJudge 行不强行配对', () => {
  const db = createDb(':memory:');
  try {
    insertNormalized(db, 1, [origin({ verdict: 'WA' })], { account: '1892580', sourcePlatform: 'luogu' });
    // 同题目、同用户，但判定不同，且时间差 40 分钟 → 不是同一次提交
    insertNormalized(db, 1, [forwarded({ submittedAt: T(2400) })], { account: 'ZFhiehie', sourcePlatform: 'vjudge' });
    const r = fixVjudgeRemoteDuplicates(db);
    assert.equal(r.removed, 0, '判定不同的不能合并');
    assert.equal(countSubs(db), 2);
  } finally { db.close(); }
});
