import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { createDb, type Db } from '../src/db/index.ts';
import { insertNormalized } from '../src/import/importService.ts';
import { computeOverall } from '../src/analysis/stats.ts';
import { computeHeatmap } from '../src/analysis/heatmap.ts';
import { computeTrend } from '../src/analysis/trend.ts';
import { computeWeakness } from '../src/analysis/weakness.ts';
import { statsRoutes } from '../src/routes/stats.ts';
import { historyRoutes } from '../src/routes/history.ts';
import { listenForTest } from './test-listen.ts';

function add(db: Db, key: string, account: string, verdict: 'AC' | 'WA', date: Date): void {
  insertNormalized(db, 1, [{ problem: { platform: 'codeforces', problemKey: key, title: key, difficulty: 1200, tags: ['二分'] },
    verdict, submittedAt: date.toISOString(), externalId: `${key}-${account}-${date.getTime()}` }], { account });
}

test('overall, weakness, heatmap and trend share local-day bounds and account scope', t => {
  const db = createDb(':memory:'); t.after(() => db.close());
  const start = new Date(2026, 9, 26);
  const until = new Date(2026, 9, 27);
  add(db, '1A', 'main', 'AC', new Date(start.getTime() - 1));
  add(db, '2A', 'main', 'WA', start);
  add(db, '2A', 'main', 'AC', new Date(2026, 9, 26, 1));
  add(db, '2A', 'main', 'AC', new Date(until.getTime() - 1));
  add(db, '3A', 'main', 'AC', until);
  add(db, '4A', 'alt', 'AC', new Date(2026, 9, 26, 2));
  const scope = { platform: 'codeforces' as const, account: 'main', from: start.toISOString(), to: new Date(until.getTime() - 1).toISOString() };
  const stats = computeOverall(db, 1, scope);
  assert.equal(stats.attempts, 3); assert.equal(stats.ac, 2); assert.equal(stats.solvedProblems, 1);
  const weak = computeWeakness(db, 1, { ...scope, minAttempts: 1 });
  assert.equal(weak.items[0].attempts, 3); assert.equal(weak.items[0].ac, 2);
  const heat = computeHeatmap(db, 1, { ...scope, now: new Date(2026, 9, 26, 12) });
  assert.equal(heat.days.length, 1); assert.equal(heat.totalAttempts, 3); assert.equal(heat.totalAc, 2); assert.equal(heat.totalSolved, 1);
  const trend = computeTrend(db, 1, 1, new Date(2026, 9, 26, 12), scope);
  assert.equal(trend[0].attempts, 3); assert.equal(trend[0].ac, 2); assert.equal(trend[0].solved, 1);
});

test('empty selected range has no fabricated weak labels or accepted ratio', t => {
  const db = createDb(':memory:'); t.after(() => db.close());
  add(db, '1A', 'main', 'WA', new Date(2026, 8, 1));
  const filter = { from: new Date(2026, 9, 26).toISOString(), to: new Date(2026, 9, 26, 23, 59, 59, 999).toISOString() };
  assert.equal(computeOverall(db, 1, filter).attempts, 0);
  assert.deepEqual(computeWeakness(db, 1, filter).items, []);
});

test('API validates dates, lifetime includes old history, history account matches overview', async t => {
  const db = createDb(':memory:'); t.after(() => db.close());
  add(db, '1A', 'main', 'AC', new Date(2020, 0, 2, 1));
  add(db, '2A', 'alt', 'WA', new Date(2026, 9, 26, 1));
  const app = express(); app.use('/api/stats', statsRoutes(db)); app.use('/api/history', historyRoutes(db));
  const server = await listenForTest(app); t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const query of ['from=not-a-date', 'from=2026-02-30', 'from=2026-10-26&to=2026-10-25']) {
    assert.equal((await fetch(`${base}/api/stats?${query}`)).status, 400);
  }
  const scope = 'platform=codeforces&account=main';
  const heat = await (await fetch(`${base}/api/stats/heatmap?all=1&${scope}`)).json() as { from: string; totalAttempts: number };
  assert.equal(heat.from, '2020-01-02'); assert.equal(heat.totalAttempts, 1);
  const trend = await (await fetch(`${base}/api/stats/trend?all=1&${scope}`)).json() as Array<{ attempts: number }>;
  assert.equal(trend.reduce((sum, week) => sum + week.attempts, 0), 1);
  const history = await (await fetch(`${base}/api/history/submissions?${scope}`)).json() as { total: number; items: Array<{ problemKey: string }> };
  assert.equal(history.total, 1); assert.equal(history.items[0].problemKey, '1A');
});
