/**
 * 回归：OJ（平台插件）卸载或停用后，其历史题目仍按设计保留在题库里，
 * 但绝不能再出现在「今日训练 → 今日推荐」的三档题单中。
 *
 * 平台注册表是「当前装了哪些 OJ」的唯一真相：插件卸载/停用即从注册表摘除，
 * 而 problems 表的行不会删。今日推荐候选题必须和训练候选池（candidatePool）同口径，
 * 只从当前已注册且已启用的平台里选。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { createDb, type Db } from '../src/db/index.ts';
import { todayRoutes } from '../src/routes/today.ts';
import { enabledPlatformIds } from '../src/db/settings.ts';
import { unregisterPlatform } from '../src/platform/index.ts';
import { __resetFixtureRegistration, registerFixturePlatforms } from './helpers/fixturePlatforms.ts';
import { listenForTest } from './test-listen.ts';
import type { TodayPlan } from '../../shared/src/index.ts';

function addProblems(db: Db, platform: string, prefix: string, difficulties: number[]): number[] {
  const ins = db.prepare(
    'INSERT INTO problems (platform, problem_key, title, difficulty, url, tags) VALUES (?, ?, ?, ?, NULL, ?)',
  );
  return difficulties.map((difficulty, i) =>
    Number(
      ins.run(platform, `${prefix}${i}_${difficulty}`, `${prefix}-${i}`, difficulty, '[]').lastInsertRowid,
    ),
  );
}

async function withTodayServer(
  fn: (db: Db, getPlan: () => Promise<TodayPlan>) => Promise<void>,
): Promise<void> {
  const db = createDb(':memory:');
  const app = express();
  app.use('/api/today', todayRoutes(db));
  const srv = await listenForTest(app);
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const getPlan = async (): Promise<TodayPlan> => {
    const res = await fetch(`${base}/api/today`);
    assert.equal(res.status, 200);
    return (await res.json()) as TodayPlan;
  };
  try {
    await fn(db, getPlan);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    db.close();
  }
}

const bandIds = (plan: TodayPlan): number[] =>
  plan.bands.flatMap((band) => band.problems.map((problem) => problem.id));

test('今日推荐：已卸载平台的题不再出现，其它平台不受影响，重新安装后恢复', async () => {
  await withTodayServer(async (db, getPlan) => {
    const qojIds = addProblems(db, 'qoj', 'q', [1300, 1310, 1320, 1330, 1340, 1350]);
    const cfIds = addProblems(db, 'codeforces', 'c', [1300, 1310, 1320, 1330, 1340, 1350]);
    try {
      const before = bandIds(await getPlan());
      assert.ok(
        qojIds.some((id) => before.includes(id)),
        '卸载前 qoj 的题会进入推荐',
      );
      assert.ok(
        cfIds.some((id) => before.includes(id)),
        '卸载前 codeforces 的题会进入推荐',
      );

      // 模拟 OJ 插件卸载：平台条目从注册表摘除（插件运行时 rollbackPlugin 走的就是这一步）
      assert.equal(unregisterPlatform('qoj'), true);
      const remaining = db.prepare("SELECT COUNT(*) AS c FROM problems WHERE platform = 'qoj'").get() as {
        c: number;
      };
      assert.equal(remaining.c, qojIds.length, '卸载只摘平台注册，历史题目仍保留在题库');

      const after = bandIds(await getPlan());
      assert.ok(after.length > 0, '其它已装平台的题照常出题');
      assert.ok(
        after.every((id) => !qojIds.includes(id)),
        '已卸载平台的题不进今日推荐',
      );
      assert.ok(
        cfIds.some((id) => after.includes(id)),
        '其它已装平台的题照常推荐',
      );

      // 重新安装（再次注册平台）：题目回到候选池
      __resetFixtureRegistration();
      registerFixturePlatforms();
      const restored = bandIds(await getPlan());
      assert.ok(
        qojIds.some((id) => restored.includes(id)),
        '重新安装后恢复推荐',
      );
    } finally {
      __resetFixtureRegistration();
      registerFixturePlatforms();
    }
  });
});

test('今日推荐：已停用平台的题不再出现，重新启用后恢复', async () => {
  await withTodayServer(async (db, getPlan) => {
    const cfIds = addProblems(db, 'codeforces', 'c', [1300, 1310, 1320, 1330, 1340, 1350]);
    const upsert = db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    upsert.run('adapter.codeforces.enabled', 'false');
    assert.ok(!enabledPlatformIds(db).includes('codeforces'));
    assert.deepEqual(bandIds(await getPlan()), [], '停用平台的题不进今日推荐');

    upsert.run('adapter.codeforces.enabled', 'true');
    const restored = bandIds(await getPlan());
    assert.ok(
      cfIds.some((id) => restored.includes(id)),
      '重新启用后恢复推荐',
    );
  });
});
