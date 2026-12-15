import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { createDb, type Db } from '../src/db/index.ts';
import { loadTaxonomy } from '../src/knowledge/taxonomy.ts';
import { PREREQUISITES, computeLearningRoadmap, stageFor } from '../src/learning/roadmap.ts';
import { learningRoutes } from '../src/routes/learning.ts';
import { listenForTest } from './test-listen.ts';

function submission(db: Db, key: string, account: string, tag: string, verdict = 'AC'): void {
  db.prepare('INSERT OR IGNORE INTO problems (platform, problem_key, title, tags) VALUES (?, ?, ?, ?)')
    .run('codeforces', key, key, JSON.stringify([tag]));
  const problem = db.prepare('SELECT id FROM problems WHERE platform = ? AND problem_key = ?')
    .get('codeforces', key) as { id: number };
  db.prepare('INSERT INTO submissions (user_id, platform, account, problem_id, verdict, submitted_at, external_id) VALUES (1, ?, ?, ?, ?, ?, ?)')
    .run('codeforces', account, problem.id, verdict, new Date().toISOString(), `${account}-${key}-${verdict}`);
}

test('学习路线仅使用当前taxonomy及真实课程，空库不虚构掌握', t => {
  const db = createDb(':memory:');
  t.after(() => db.close());
  const roadmap = computeLearningRoadmap(db, 1);
  const taxonomyCodes = new Set(loadTaxonomy().categories.flatMap(c => c.points.map(p => p.code)));
  assert.ok(roadmap.nodes.length >= 180);
  assert.ok(roadmap.nodes.every(n => taxonomyCodes.has(n.code) && n.templates.length > 0));
  assert.equal(roadmap.summary.mastered, 0);
  assert.ok(roadmap.nodes.every(n => n.mastery.solved === 0 && n.sample === 'none'));
  assert.equal(roadmap.recommendations.length, 3);
  assert.ok(roadmap.recommendations.every(r => roadmap.nodes.find(n => n.code === r.code)?.ready));
});

test('先修引用有效且无环，阶段取自现有课程难度', () => {
  const codes = new Set(loadTaxonomy().categories.flatMap(c => c.points.map(p => p.code)));
  const visiting = new Set<string>();
  const done = new Set<string>();
  function visit(code: string): void {
    assert.ok(codes.has(code), `未知知识点 ${code}`);
    assert.equal(visiting.has(code), false, `先修关系有环 ${code}`);
    if (done.has(code)) return;
    visiting.add(code);
    for (const dependency of PREREQUISITES[code] ?? []) visit(dependency);
    visiting.delete(code);
    done.add(code);
  }
  Object.keys(PREREQUISITES).forEach(visit);
  assert.equal(stageFor(1), 'foundation');
  assert.equal(stageFor(2), 'foundation');
  assert.equal(stageFor(3), 'core');
  assert.equal(stageFor(4), 'advanced');
});

test('课程已学只满足先修，不伪造实战掌握', t => {
  const db = createDb(':memory:');
  t.after(() => db.close());
  const before = computeLearningRoadmap(db, 1).nodes.find(n => n.code === 'basic.binary-search')!;
  assert.equal(before.ready, false);
  for (const template of ['intro-sort-basic', 'intro-complexity']) {
    db.prepare("INSERT INTO template_progress (template_id, user_id, status) VALUES (?, 1, 'mastered')").run(template);
  }
  const after = computeLearningRoadmap(db, 1).nodes.find(n => n.code === 'basic.binary-search')!;
  assert.equal(after.ready, true);
  assert.equal(after.mastery.level, 0);
  assert.equal(after.state, 'ready');
  assert.deepEqual(after.missingPrerequisiteCodes, []);
});

test('已学课程但缺少练习时建议去验证，不反复要求重学同课', t => {
  const db = createDb(':memory:');
  t.after(() => db.close());
  db.prepare("INSERT INTO template_progress (template_id, user_id, status) VALUES ('intro-array-loop', 1, 'mastered')").run();
  const recommendation = computeLearningRoadmap(db, 1).recommendations.find(r => r.code === 'intro.array-loop');
  assert.ok(recommendation);
  assert.equal(recommendation.action, 'practice');
  assert.match(recommendation.reason, /实战证据/);
});

test('账号练习证据隔离，课程状态保持本人的共用口径', t => {
  const db = createDb(':memory:');
  t.after(() => db.close());
  for (let i = 0; i < 10; i++) submission(db, `${1200 + i}A`, 'main', 'binary search');
  submission(db, '1400A', 'alt', 'binary search', 'WA');
  db.prepare("INSERT INTO template_progress (template_id, user_id, status) VALUES ('binary-search', 1, 'learning')").run();
  const main = computeLearningRoadmap(db, 1, { platform: 'codeforces', account: 'main' });
  const alt = computeLearningRoadmap(db, 1, { platform: 'codeforces', account: 'alt' });
  const mainNode = main.nodes.find(n => n.code === 'basic.binary-search')!;
  const altNode = alt.nodes.find(n => n.code === 'basic.binary-search')!;
  assert.equal(mainNode.mastery.solved, 10);
  assert.equal(mainNode.state, 'mastered');
  assert.equal(altNode.mastery.solved, 0);
  assert.equal(altNode.mastery.attempts, 1);
  assert.equal(altNode.state, 'practicing');
  assert.deepEqual(mainNode.templates, altNode.templates);
  assert.equal(main.recommendations.some(r => r.code === 'basic.binary-search'), false);
});

test('少量通过题只能标为小样本，不称为已掌握', t => {
  const db = createDb(':memory:');
  t.after(() => db.close());
  submission(db, '1510A', 'main', 'binary search');
  const node = computeLearningRoadmap(db, 1).nodes.find(n => n.code === 'basic.binary-search')!;
  assert.equal(node.sample, 'limited');
  assert.equal(node.state, 'practicing');
  assert.equal(node.mastery.level, 1);
});

test('前后续路径互相对应，已有高级练习不被先修规则抹除', t => {
  const db = createDb(':memory:');
  t.after(() => db.close());
  for (let i = 0; i < 10; i++) submission(db, `${1800 + i}A`, 'main', 'segment tree');
  const route = computeLearningRoadmap(db, 1);
  const tree = route.nodes.find(n => n.code === 'ds.segtree')!;
  for (const code of tree.prerequisiteCodes) assert.ok(route.nodes.find(n => n.code === code)!.nextCodes.includes(tree.code));
  assert.ok(tree.missingPrerequisiteCodes.length > 0);
  assert.equal(tree.state, 'mastered');
  assert.equal(tree.mastery.solved, 10);
});

test('路线是只读投影，不新增第二套进度状态', t => {
  const db = createDb(':memory:');
  t.after(() => db.close());
  const before = db.prepare('SELECT total_changes() AS changes').get() as { changes: number };
  computeLearningRoadmap(db, 1);
  const after = db.prepare('SELECT total_changes() AS changes').get() as { changes: number };
  assert.equal(after.changes, before.changes);
});

test('路线接口拒绝无平台账号、重复参数和非法平台，合法账号可读取', async t => {
  const db = createDb(':memory:');
  const app = express();
  app.use('/api/learning', learningRoutes(db));
  const server = await listenForTest(app);
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/learning/roadmap`;
  for (const query of ['?account=main', '?platform=invalid', '?platform=codeforces&account=', '?platform=codeforces&account=a&account=b']) {
    assert.equal((await fetch(base + query)).status, 400, query);
  }
  const res = await fetch(base + '?platform=codeforces&account=main');
  assert.equal(res.status, 200);
  const body = await res.json() as { nodes: unknown[]; rulesVersion: string };
  assert.ok(body.nodes.length >= 180);
  assert.equal(body.rulesVersion, 'icpc-route-1');
});
