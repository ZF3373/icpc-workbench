/**
 * 关注比赛（赛事中心 ★）测试：
 * - 持久化语义：关注 / 重复关注更新快照 / 取消 / 关注集合
 * - 日历同步改期、30 天后自动清理、时间待定不清理
 * - 路由：PUT 校验（key 与 body.id 一致、平台合法、时间格式）、DELETE、GET 列表排序
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { ContestInfo } from '../../shared/src/index.ts';
import { createDb } from '../src/db/index.ts';
import { DEFAULT_USER_ID } from '../src/constants.ts';
import { contestsRoutes } from '../src/routes/contests.ts';
import {
  followContest,
  followedKeySet,
  isFollowed,
  listFollows,
  pruneFollows,
  syncFromCalendar,
  unfollowContest,
} from '../src/contests/follows.ts';
import { listenForTest } from './test-listen.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-11-30T12:00:00.000Z');

const info = (id: string, over: Partial<ContestInfo> = {}): ContestInfo => ({
  id, platform: 'codeforces', name: `Contest ${id}`, category: 'Div. 2',
  startTimeIso: new Date(NOW + 2 * DAY).toISOString(), durationMinutes: 120, phase: 'BEFORE', url: `https://codeforces.com/contests/${id}`,
  ...over,
});

test('关注 / 取消 / 集合：重复关注更新快照而不是报错', () => {
  const db = createDb(':memory:');
  try {
    followContest(db, DEFAULT_USER_ID, info('cf-1'));
    followContest(db, DEFAULT_USER_ID, info('at-abc1', { platform: 'atcoder' }));
    assert.deepEqual([...followedKeySet(db, DEFAULT_USER_ID)].sort(), ['at-abc1', 'cf-1']);
    assert.equal(isFollowed(db, DEFAULT_USER_ID, 'cf-1'), true);

    // 改期：开赛时间后移一天 → 快照更新，行数不变
    followContest(db, DEFAULT_USER_ID, info('cf-1', { startTimeIso: new Date(NOW + 3 * DAY).toISOString(), name: 'Renamed' }));
    const list = listFollows(db, DEFAULT_USER_ID);
    assert.equal(list.length, 2);
    const cf1 = list.find(f => f.contestKey === 'cf-1')!;
    assert.equal(cf1.name, 'Renamed');
    assert.equal(cf1.startTimeMs, NOW + 3 * DAY);

    assert.equal(unfollowContest(db, DEFAULT_USER_ID, 'cf-1'), true);
    assert.equal(unfollowContest(db, DEFAULT_USER_ID, 'cf-1'), false, '再删一次返回 false');
    assert.equal(isFollowed(db, DEFAULT_USER_ID, 'cf-1'), false);
  } finally { db.close(); }
});

test('关注列表按开赛时间升序，时间待定排最后', () => {
  const db = createDb(':memory:');
  try {
    followContest(db, DEFAULT_USER_ID, info('cf-late', { startTimeIso: new Date(NOW + 5 * DAY).toISOString() }));
    followContest(db, DEFAULT_USER_ID, info('cf-early', { startTimeIso: new Date(NOW + 1 * DAY).toISOString() }));
    followContest(db, DEFAULT_USER_ID, info('cf-tbd', { startTimeIso: null }));
    assert.deepEqual(listFollows(db, DEFAULT_USER_ID).map(f => f.contestKey), ['cf-early', 'cf-late', 'cf-tbd']);
  } finally { db.close(); }
});

test('日历刷新同步改期 / 改名 / 时间待定→已定；未变的行不动', () => {
  const db = createDb(':memory:');
  try {
    followContest(db, DEFAULT_USER_ID, info('cf-a'));
    followContest(db, DEFAULT_USER_ID, info('cf-b', { startTimeIso: null }));
    followContest(db, DEFAULT_USER_ID, info('cf-c'));
    const changed = syncFromCalendar(db, [
      info('cf-a', { startTimeIso: new Date(NOW + 9 * DAY).toISOString() }), // 改期
      info('cf-b', { startTimeIso: new Date(NOW + 4 * DAY).toISOString() }), // 待定 → 已定
      info('cf-c'), // 未变
      info('cf-unfollowed'), // 未关注，忽略
    ]);
    assert.equal(changed, 2);
    const list = listFollows(db, DEFAULT_USER_ID);
    assert.equal(list.find(f => f.contestKey === 'cf-a')!.startTimeMs, NOW + 9 * DAY);
    assert.equal(list.find(f => f.contestKey === 'cf-b')!.startTimeMs, NOW + 4 * DAY);
    assert.equal(list.find(f => f.contestKey === 'cf-c')!.startTimeMs, NOW + 2 * DAY);
    // 日历里已不再出现的场次（被平台下架）保留关注关系，不删
    assert.equal(list.length, 3);
  } finally { db.close(); }
});

test('结束超过 30 天的关注自动清理；时间待定与未结束的保留', () => {
  const db = createDb(':memory:');
  try {
    followContest(db, DEFAULT_USER_ID, info('cf-old', { startTimeIso: new Date(NOW - 40 * DAY).toISOString() }));
    followContest(db, DEFAULT_USER_ID, info('cf-edge', { startTimeIso: new Date(NOW - 31 * DAY).toISOString(), durationMinutes: 2 * 24 * 60 }));
    followContest(db, DEFAULT_USER_ID, info('cf-recent', { startTimeIso: new Date(NOW - 10 * DAY).toISOString() }));
    followContest(db, DEFAULT_USER_ID, info('cf-future'));
    followContest(db, DEFAULT_USER_ID, info('cf-tbd', { startTimeIso: null }));
    const removed = pruneFollows(db, NOW);
    assert.equal(removed, 1, '只有 cf-old：cf-edge 的结束时刻（-31d + 2d）仍在 30 天内');
    assert.deepEqual(listFollows(db, DEFAULT_USER_ID).map(f => f.contestKey).sort(), ['cf-edge', 'cf-future', 'cf-recent', 'cf-tbd']);
  } finally { db.close(); }
});

test('路由：PUT 校验与快照落库、DELETE、GET 列表', async () => {
  const db = createDb(':memory:');
  const app = express();
  app.use(express.json());
  app.use('/api/contests', contestsRoutes(db, (async () => new Response('', { status: 404 })) as typeof fetch));
  const server = await listenForTest(app);
  const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/api/contests`;
  try {
    const body = info('cf-2000', { startTimeIso: new Date(NOW + 2 * DAY).toISOString() });
    const ok = await fetch(`${base}/follows/cf-2000`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(ok.status, 200);
    const okJson = (await ok.json()) as { followed: boolean; follows: Array<{ contestKey: string }> };
    assert.equal(okJson.followed, true);
    assert.equal(okJson.follows[0]?.contestKey, 'cf-2000');

    // key 与 body.id 不一致 → 400（防止把 A 场快照写到 B 场下）
    const mismatch = await fetch(`${base}/follows/cf-other`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(mismatch.status, 400);
    // 非法平台 → 400
    const badPlatform = await fetch(`${base}/follows/cf-2001`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, id: 'cf-2001', platform: 'nope' }) });
    assert.equal(badPlatform.status, 400);
    // 非法时间 → 400
    const badTime = await fetch(`${base}/follows/cf-2002`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, id: 'cf-2002', startTimeIso: 'yesterday' }) });
    assert.equal(badTime.status, 400);
    // 非法 key → 400
    const badKey = await fetch(`${base}/follows/CF%202000`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(badKey.status, 400);

    const list = (await (await fetch(`${base}/follows`)).json()) as { follows: Array<{ contestKey: string; name: string; startTimeMs: number }> };
    assert.equal(list.follows.length, 1);
    assert.equal(list.follows[0].name, 'Contest cf-2000');
    assert.equal(list.follows[0].startTimeMs, NOW + 2 * DAY);

    const status = (await (await fetch(`${base}/follows/cf-2000`)).json()) as { followed: boolean };
    assert.equal(status.followed, true);

    const del = (await fetch(`${base}/follows/cf-2000`, { method: 'DELETE' }));
    assert.equal((await del.json() as { removed: boolean }).removed, true);
    assert.equal((await (await fetch(`${base}/follows`)).json() as { follows: unknown[] }).follows.length, 0);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});
