import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PlatformId } from '../../shared/src/index.ts';
import { createDb, type Db } from '../src/db/index.ts';
import { insertNormalized } from '../src/import/importService.ts';
import { computeOverall } from '../src/analysis/stats.ts';
import { computeTrend } from '../src/analysis/trend.ts';
import { computeHeatmap } from '../src/analysis/heatmap.ts';
import { buildPracticeSummary } from '../src/analysis/summary.ts';
import { computeMastery } from '../src/analysis/mastery.ts';
import { computeWeakness } from '../src/analysis/weakness.ts';

/**
 * 回归：同一道题在总览 / 周趋势 / 热力图 / 汇总 / 掌握度里必须按同一个题目身份去重。
 * 提交来源平台（VJudge 转发）只决定平台分布归属，不能改变「解了几道题」。
 */
const NOW = new Date('2026-12-04T12:00:00.000Z');

let seq = 0;
function addAc(
  db: Db,
  problemPlatform: PlatformId,
  problemKey: string,
  sourcePlatform: PlatformId,
  submittedAt: string,
): void {
  seq += 1;
  insertNormalized(db, 1, [{
    externalId: `identity-${seq}`,
    submittedAt,
    verdict: 'AC',
    language: 'C++',
    problem: {
      platform: problemPlatform,
      problemKey,
      title: problemKey,
      tags: ['dp'],
      difficulty: 1500,
    },
  }], { account: `acct-${sourcePlatform}`, sourcePlatform });
}

function solvedEverywhere(db: Db) {
  const overall = computeOverall(db, 1);
  const trend = computeTrend(db, 1, 1, NOW);
  const heat = computeHeatmap(db, 1, { days: 1, now: NOW });
  const summary = buildPracticeSummary(db, 1);
  const mastery = computeMastery(db, 1);
  const weakness = computeWeakness(db, 1, { minAttempts: 1 }).items.find((item) => item.tag === '动态规划');
  return {
    overallSolved: overall.solvedProblems,
    overallAttempts: overall.attempts,
    trendSolved: trend.at(-1)?.solved,
    heatSolved: heat.totalSolved,
    summarySolved: summary.overall.solved,
    summaryProblems: summary.overall.problems,
    masterySolved: mastery.points.find((p) => p.tag === '动态规划')?.solved,
    weaknessSolved: weakness?.solved,
  };
}

test('统计身份去重：同一 CF 题直接提交两次，所有模块都只算 1 题', () => {
  const db = createDb(':memory:');
  try {
    addAc(db, 'codeforces', '1000A', 'codeforces', '2026-12-04T10:00:00.000Z');
    addAc(db, 'codeforces', '1000A', 'codeforces', '2026-12-04T10:05:00.000Z');
    assert.deepEqual(solvedEverywhere(db), {
      overallSolved: 1,
      overallAttempts: 2,
      trendSolved: 1,
      heatSolved: 1,
      summarySolved: 1,
      summaryProblems: 1,
      masterySolved: 1,
      weaknessSolved: 1,
    });
  } finally { db.close(); }
});

test('统计身份去重：同一题从 CF 与 VJudge 各提交一次，已解题仍为 1', () => {
  const db = createDb(':memory:');
  try {
    addAc(db, 'codeforces', '1000A', 'codeforces', '2026-12-04T10:00:00.000Z');
    addAc(db, 'codeforces', '1000A', 'vjudge', '2026-12-04T10:05:00.000Z');
    assert.deepEqual(solvedEverywhere(db), {
      overallSolved: 1,
      overallAttempts: 2,
      trendSolved: 1,
      heatSolved: 1,
      summarySolved: 1,
      summaryProblems: 1,
      masterySolved: 1,
      weaknessSolved: 1,
    });
    // 平台分布仍按提交来源：VJudge 的那条提交记在 VJudge 名下。
    const overall = computeOverall(db, 1);
    assert.deepEqual(
      overall.byPlatform.filter((p) => p.attempts > 0).map((p) => [p.platform, p.attempts, p.solved]),
      [['codeforces', 1, 1], ['vjudge', 1, 1]],
    );
  } finally { db.close(); }
});

test('统计身份去重：VJudge 转发到两个 OJ 的同号题，应按题目身份算 2 题', () => {
  const db = createDb(':memory:');
  try {
    addAc(db, 'codeforces', '1000', 'vjudge', '2026-12-04T10:00:00.000Z');
    addAc(db, 'luogu', '1000', 'vjudge', '2026-12-04T10:05:00.000Z');
    assert.deepEqual(solvedEverywhere(db), {
      overallSolved: 2,
      overallAttempts: 2,
      trendSolved: 2,
      heatSolved: 2,
      summarySolved: 2,
      summaryProblems: 2,
      masterySolved: 2,
      weaknessSolved: 2,
    });
  } finally { db.close(); }
});

test('统计身份去重：洛谷 CF 镜像与原站视为同一题', () => {
  const db = createDb(':memory:');
  try {
    addAc(db, 'codeforces', '1000A', 'codeforces', '2026-12-04T10:00:00.000Z');
    addAc(db, 'luogu', 'CF1000A', 'luogu', '2026-12-04T10:05:00.000Z');
    assert.deepEqual(solvedEverywhere(db), {
      overallSolved: 1,
      overallAttempts: 2,
      trendSolved: 1,
      heatSolved: 1,
      summarySolved: 1,
      summaryProblems: 1,
      masterySolved: 1,
      weaknessSolved: 1,
    });
  } finally { db.close(); }
});

test('跨天重复通过的原题：每天都亮格，全窗口只解一题，独立提交次数保留', () => {
  const db = createDb(':memory:');
  try {
    const now = new Date(2026, 11, 4, 12);
    addAc(db, 'luogu', 'AT_abc321_a', 'vjudge', new Date(2026, 11, 3, 12).toISOString());
    addAc(db, 'atcoder', 'abc321_a', 'atcoder', now.toISOString());
    const heat = computeHeatmap(db, 1, { days: 2, now });
    assert.deepEqual(heat.days.map((day) => day.solved), [1, 1]);
    assert.deepEqual([heat.totalAttempts, heat.totalAc, heat.totalSolved], [2, 2, 1]);
    assert.equal(heat.totalSolved, computeOverall(db, 1).solvedProblems);
  } finally { db.close(); }
});
