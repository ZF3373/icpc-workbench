import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createDb, type Db } from '../src/db/index.ts';
import { studyRoutes } from '../src/routes/study.ts';
import { writeProblemNote } from '../src/notes/store.ts';
import { notesRoutes } from '../src/routes/notes.ts';
import { reviewsRoutes } from '../src/routes/reviews.ts';
import { initStudy, studyProblem } from '../src/study/store.ts';
import { listReviewItems, listReviewItemsOn } from '../src/reviews/query.ts';
import { insertNormalized } from '../src/import/importService.ts';
import { errorHandler } from '../src/middleware.ts';
import { listenForTest } from './test-listen.ts';

interface StudyResponse {
  identity: string; note: string; noteRevision: number; favorite: boolean; queuedAt: string | null;
  updatedAt: string | null; problem: { platform: string; problemKey: string; tags: string[] };
  stats: { attempts: number; accepted: number }; review: { id: number } | null;
}
interface QueueResponse { total: number; page: number; pageSize: number; items: Array<{ identity: string; queuedAt: string; completed: boolean }> }
function problem(db: Db, platform = 'codeforces', key = '1919A'): number {
  return Number(db.prepare('INSERT INTO problems(platform,problem_key,title,tags) VALUES (?,?,?,?)')
    .run(platform, key, key, '["二分"]').lastInsertRowid);
}
function review(db: Db, id: number, note: string | null = null): number {
  return Number(db.prepare('INSERT INTO review_items(user_id,problem_id,note,next_due_on) VALUES (1,?,?,?)')
    .run(id, note, '2026-10-26').lastInsertRowid);
}
async function appFor(t: TestContext, db: Db) {
  const app = express(); app.use(express.json()); app.use('/study', studyRoutes(db)); app.use('/reviews', reviewsRoutes(db)); app.use('/notes', notesRoutes(db)); app.use(errorHandler);
  const server = await listenForTest(app); t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    raw: (url: string, body?: unknown, method = body === undefined ? 'GET' : 'PUT') => fetch(`${base}${url}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }),
    async state(platform = 'codeforces', problemKey = '1919A'): Promise<StudyResponse> {
      const response = await fetch(`${base}/study/problem?${new URLSearchParams({ platform, problemKey })}`);
      assert.equal(response.status, 200); return response.json() as Promise<StudyResponse>;
    },
    async queue(page = 1, pageSize = 100): Promise<QueueResponse> {
      const response = await fetch(`${base}/study/queue?page=${page}&pageSize=${pageSize}`);
      assert.equal(response.status, 200); return response.json() as Promise<QueueResponse>;
    },
  };
}

test('native and mirror share notes, favorite, queue, submission evidence and review projection', async t => {
  const db = createDb(':memory:'); t.after(() => db.close());
  const nativeId = problem(db); const mirrorId = problem(db, 'luogu', 'CF1919A');
  const reviewId = review(db, mirrorId);
  const app = await appFor(t, db);
  const response = await app.raw('/study/problem', { platform: 'luogu', problemKey: 'CF1919A', note: '同一份笔记', noteRevision: 0, favorite: true, queued: true });
  assert.equal(response.status, 200);
  const native = await app.state(); const mirror = await app.state('luogu', 'CF1919A');
  assert.deepEqual(native, mirror); assert.equal(native.problem.platform, 'codeforces');
  assert.equal(native.note, '同一份笔记'); assert.equal(native.noteRevision, 1); assert.equal(native.favorite, true); assert.ok(native.queuedAt);
  assert.equal(native.review?.id, reviewId); assert.equal((await app.queue()).total, 1);
  assert.equal(listReviewItems(db, 1)[0].note, native.note); assert.equal(listReviewItemsOn(db, 1, '2026-10-26', '2026-10-26')[0].noteRevision, 1);
  db.prepare('INSERT INTO submissions(user_id,platform,problem_id,external_id,verdict,submitted_at) VALUES (1,?,?,?,?,?)')
    .run('codeforces', nativeId, 'native-ac', 'AC', new Date().toISOString());
  assert.equal((await app.state('luogu', 'CF1919A')).stats.accepted, 1);
});

test('AtCoder mirrors share canonical note identity despite underscore shape', async t => {
  const db = createDb(':memory:'); t.after(() => db.close());
  problem(db, 'atcoder', 'abc321_a'); problem(db, 'luogu', 'AT_abc321_a');
  const app = await appFor(t, db);
  assert.equal((await app.raw('/study/problem', { platform: 'atcoder', problemKey: 'abc321_a', note: 'AtCoder笔记', noteRevision: 0 })).status, 200);
  const mirror = await app.state('luogu', 'AT_abc321_a');
  assert.equal(mirror.note, 'AtCoder笔记'); assert.equal(mirror.identity, 'atcoder:abc321a');
});

test('legacy conflicting mirror review notes migrate without losing content and remain idempotent', t => {
  const db = createDb(':memory:'); t.after(() => db.close());
  review(db, problem(db), '原题独有观察'); review(db, problem(db, 'luogu', 'CF1919A'), '镜像独有边界');
  db.exec("DELETE FROM settings WHERE key='study.unifiedProblemNotes'");
  initStudy(db);
  const initial = studyProblem(db, 'codeforces', '1919A')!;
  assert.match(initial.note, /原题独有观察/); assert.match(initial.note, /镜像独有边界/);
  assert.equal(initial.noteRevision, 1);
  initStudy(db);
  assert.deepEqual(studyProblem(db, 'luogu', 'CF1919A'), initial);
  writeProblemNote(db, 1, initial.identity, '后续人工整理', initial.noteRevision);
  initStudy(db);
  assert.equal(studyProblem(db, 'codeforces', '1919A')!.note, '后续人工整理');
});

test('removing review keeps note and rejoining review reads the same canonical note', async t => {
  const db = createDb(':memory:'); t.after(() => db.close());
  const id = review(db, problem(db)); const app = await appFor(t, db);
  assert.equal((await app.raw(`/reviews/${id}`, { note: '复习库写入的长期笔记', noteRevision: 0 }, 'PATCH')).status, 200);
  assert.equal((await app.raw(`/reviews/${id}`, undefined, 'DELETE')).status, 200);
  assert.equal((await app.state()).note, '复习库写入的长期笔记'); assert.equal((await app.state()).review, null);
  assert.equal((await app.raw('/reviews', { platform: 'codeforces', problemKey: '1919A' }, 'POST')).status, 200);
  assert.equal(listReviewItems(db, 1)[0].note, '复习库写入的长期笔记');
});

test('note optimistic lock returns 409 across review and study with atomic state rollback', async t => {
  const db = createDb(':memory:'); t.after(() => db.close());
  const id = review(db, problem(db)); const app = await appFor(t, db);
  assert.equal((await app.raw('/study/problem', { platform: 'codeforces', problemKey: '1919A', note: '窗口A', noteRevision: 0 })).status, 200);
  const conflict = await app.raw('/study/problem', { platform: 'codeforces', problemKey: '1919A', note: '窗口B旧稿', noteRevision: 0, favorite: true, queued: true });
  assert.equal(conflict.status, 409);
  const canonical = await (await app.raw('/notes/problem/luogu/CF1919A')).json() as { text: string; revision: number };
  assert.equal(canonical.text, '窗口A');
  assert.equal((await app.raw('/notes/problem/codeforces/1919A', { text: '旧版题库草稿', revision: 0 })).status, 409);
  const state = await app.state(); assert.equal(state.note, '窗口A'); assert.equal(state.favorite, false); assert.equal(state.queuedAt, null);
  assert.equal((await app.raw(`/reviews/${id}`, { note: '复习页旧稿', noteRevision: 0 }, 'PATCH')).status, 409);
  assert.equal((await app.raw(`/reviews/${id}`, { note: '复习页新稿', noteRevision: 1 }, 'PATCH')).status, 200);
  assert.equal((await app.state()).noteRevision, 2);
});

test('legacy unversioned review PATCH remains compatible, versioned study PUT never accepts missing revision', async t => {
  const db = createDb(':memory:'); t.after(() => db.close());
  const id = review(db, problem(db)); const app = await appFor(t, db);
  assert.equal((await app.raw(`/reviews/${id}`, { note: '旧接口兼容' }, 'PATCH')).status, 200);
  assert.equal((await app.raw('/study/problem', { platform: 'codeforces', problemKey: '1919A', note: '禁止无版本覆盖' })).status, 400);
  assert.equal((await app.state()).note, '旧接口兼容');
});

test('malformed study payloads and pagination are rejected, unknown problem stays 404', async t => {
  const db = createDb(':memory:'); t.after(() => db.close()); problem(db); const app = await appFor(t, db);
  const identity = { platform: 'codeforces', problemKey: '1919A' };
  for (const body of [null, [], 'wrong', { ...identity }, { ...identity, favorite: 1 }, { ...identity, queued: 'yes' },
    { ...identity, note: null, noteRevision: 0 }, { ...identity, note: 'a'.repeat(20001), noteRevision: 0 },
    { ...identity, note: 'text', noteRevision: -1 }, { ...identity, note: 'text', noteRevision: 0.5 },
    { ...identity, platform: 'bad', favorite: true }, { ...identity, problemKey: ' ', queued: true }, { ...identity, problemKey: 'x'.repeat(201), queued: true }]) {
    assert.equal((await app.raw('/study/problem', body)).status, 400, JSON.stringify(body)?.slice(0, 100));
  }
  for (const q of ['page=0', 'page=1.5', 'page=1000001', 'pageSize=101', 'pageSize=no', 'pageSize=0']) {
    assert.equal((await app.raw(`/study/queue?${q}`)).status, 400, q);
  }
  assert.equal((await app.raw('/study/problem?platform=unknown&problemKey=1919A')).status, 400);
  assert.equal((await app.raw('/study/problem?platform=codeforces&problemKey=missing')).status, 404);
  assert.equal((await app.raw('/study/problem', { ...identity, problemKey: 'missing', queued: true })).status, 404);
});

test('favorite and target queue are independent and toggles preserve note and revision', async t => {
  const db = createDb(':memory:'); t.after(() => db.close()); problem(db); const app = await appFor(t, db);
  const identity = { platform: 'codeforces', problemKey: '1919A' };
  await app.raw('/study/problem', { ...identity, note: '保留笔记', noteRevision: 0, favorite: true });
  assert.equal((await app.queue()).total, 0);
  await app.raw('/study/problem', { ...identity, queued: true });
  const queued = await app.state();
  await app.raw('/study/problem', { ...identity, queued: true });
  assert.equal((await app.state()).queuedAt, queued.queuedAt, 'repeated adding does not reset practice start');
  await app.raw('/study/problem', { ...identity, favorite: false });
  assert.equal((await app.queue()).total, 1);
  await app.raw('/study/problem', { ...identity, queued: false });
  const final = await app.state();
  assert.equal(final.note, '保留笔记'); assert.equal(final.noteRevision, 1); assert.equal(final.favorite, false); assert.equal(final.queuedAt, null);
});

test('only AC after current queue entry marks target complete, mirror AC is eligible', async t => {
  const db = createDb(':memory:'); t.after(() => db.close()); problem(db); problem(db, 'luogu', 'CF1919A'); const app = await appFor(t, db);
  const identity = { platform: 'codeforces' as const, problemKey: '1919A' };
  const old = new Date(Date.now() - 86400000);
  insertNormalized(db, 1, [{ problem: { ...identity, title: '1919A', tags: [] }, verdict: 'AC', submittedAt: old.toISOString(), externalId: 'old-ac' }]);
  await app.raw('/study/problem', { ...identity, queued: true });
  assert.equal((await app.queue()).items[0].completed, false);
  const queuedAt = (await app.state()).queuedAt!;
  insertNormalized(db, 1, [{ problem: { platform: 'luogu', problemKey: 'CF1919A', title: 'mirror', tags: [] }, verdict: 'AC',
    submittedAt: new Date(Date.parse(queuedAt) + 1000).toISOString(), externalId: 'new-mirror-ac' }]);
  assert.equal((await app.queue()).items[0].completed, true);
  await app.raw('/study/problem', { ...identity, queued: false });
  await app.raw('/study/problem', { ...identity, queued: true });
  // Set a deterministic next practice session after the prior accepted submission.
  db.prepare('UPDATE problem_study SET queued_at=?').run(new Date(Date.parse(queuedAt) + 2000).toISOString());
  assert.equal((await app.queue()).items[0].completed, false);
});

test('queue pagination does not truncate the 501st target and has stable non-overlapping pages', async t => {
  const db = createDb(':memory:'); t.after(() => db.close()); const app = await appFor(t, db);
  db.exec('BEGIN');
  for (let i = 1; i <= 501; i++) {
    problem(db, 'codeforces', `${i}A`);
    db.prepare('INSERT INTO problem_study(user_id,identity,queued_at,updated_at) VALUES (1,?,?,?)')
      .run(`codeforces:${i}a`, '2026-10-26T01:00:00.000Z', '2026-10-26T01:00:00.000Z');
  }
  db.exec('COMMIT');
  const seen = new Set<string>();
  for (let page = 1; page <= 6; page++) {
    const result = await app.queue(page); assert.equal(result.total, 501);
    assert.equal(result.items.length, page === 6 ? 1 : 100);
    for (const row of result.items) { assert.ok(!seen.has(row.identity)); seen.add(row.identity); }
  }
  assert.equal(seen.size, 501);
  const identity = { platform: 'codeforces', problemKey: '501A' };
  await app.raw('/study/problem', { ...identity, queued: true });
  assert.equal((await app.queue()).total, 501);
});

test('reopening a file database runs the legacy-note migration once and preserves edited state', t => {
  const dbPath = path.join(os.tmpdir(), `icpc-study-test-${randomUUID()}.db`);
  t.after(() => { for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${dbPath}${suffix}`, { force: true }); });
  let db = createDb(dbPath);
  review(db, problem(db), '原题旧笔记'); review(db, problem(db, 'luogu', 'CF1919A'), '镜像旧笔记');
  // Simulate an upstream pre-enhancement database on disk.
  db.exec("ALTER TABLE problem_study ADD COLUMN note TEXT NOT NULL DEFAULT ''; DELETE FROM settings WHERE key='study.unifiedProblemNotes'");
  db.prepare('INSERT INTO problem_study(user_id,identity,note,note_revision,favorite,queued_at,updated_at) VALUES(1,?,?,1,1,?,?)').run('codeforces:1919a', 'v0.1.0 旧题目笔记', '2026-10-26T01:00:00.000Z', '2026-10-26T01:00:00.000Z');
  db.close();
  db = createDb(dbPath);
  const initial = studyProblem(db, 'codeforces', '1919A')!;
  assert.match(initial.note, /v0.1.0 旧题目笔记/); assert.match(initial.note, /原题旧笔记/); assert.match(initial.note, /镜像旧笔记/);
  writeProblemNote(db, 1, initial.identity, '用户整理后的最终笔记', initial.noteRevision);
  db.prepare('UPDATE problem_study SET favorite=1,queued_at=?').run('2026-10-26T01:00:00.000Z'); db.close();
  db = createDb(dbPath);
  try {
    const result = studyProblem(db, 'luogu', 'CF1919A')!;
    assert.equal(result.note, '用户整理后的最终笔记'); assert.equal(result.noteRevision, 2); assert.equal(result.favorite, true);
    assert.equal(result.queuedAt, '2026-10-26T01:00:00.000Z');
  } finally { db.close(); }
});

test('upgrade keeps legacy notes and study flags while merging old Codeforces slash identities', t => {
  const dbPath = path.join(os.tmpdir(), `icpc-study-merge-${randomUUID()}.db`);
  t.after(() => { for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${dbPath}${suffix}`, { force: true }); });
  let db = createDb(dbPath);
  const oldId = problem(db, 'codeforces', '279/B');
  const canonicalId = problem(db, 'codeforces', '279B');
  review(db, oldId, '斜杠题复习笔记');
  review(db, canonicalId, '规范题复习笔记');
  db.exec("ALTER TABLE problem_study ADD COLUMN note TEXT NOT NULL DEFAULT ''; DELETE FROM settings WHERE key='study.unifiedProblemNotes'");
  db.prepare(`INSERT INTO problem_study(user_id,identity,note,note_revision,favorite,queued_at,updated_at)
    VALUES(1,'codeforces:279/b','斜杠题旧收藏笔记',4,1,'2026-10-26T01:00:00.000Z','2026-10-26T01:00:00.000Z')`).run();
  db.close();
  db = createDb(dbPath);
  try {
    const merged = studyProblem(db, 'codeforces', '279B')!;
    assert.match(merged.note, /斜杠题复习笔记/);
    assert.match(merged.note, /规范题复习笔记/);
    assert.match(merged.note, /斜杠题旧收藏笔记/);
    assert.equal(merged.favorite, true);
    assert.equal(merged.identity, 'codeforces:279b');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM review_items WHERE user_id=1 AND problem_id IN (?,?)').get(oldId, canonicalId)!.n, 1);
  } finally { db.close(); }
});

test('legacy malformed tags do not make the shared note drawer inaccessible', async t => {
  const db = createDb(':memory:'); t.after(() => db.close()); const id = problem(db);
  db.prepare('UPDATE problems SET tags=? WHERE id=?').run('not-json', id);
  const app = await appFor(t, db);
  assert.deepEqual((await app.state()).problem.tags, []);
});
