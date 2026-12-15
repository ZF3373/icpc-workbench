import type { Db } from '../db/index.ts';
import { DEFAULT_USER_ID } from '../constants.ts';
import { problemIdentity } from '../problems/identity.ts';
import { safeTags } from '../analysis/stats.ts';
import { readProblemNote, problemNoteRevision } from '../notes/store.ts';

export function initStudy(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS problem_study (
    user_id INTEGER NOT NULL REFERENCES users(id), identity TEXT NOT NULL,
    note_revision INTEGER NOT NULL DEFAULT 0, favorite INTEGER NOT NULL DEFAULT 0,
    queued_at TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(user_id, identity));`);
  if (db.prepare("SELECT 1 FROM settings WHERE key='study.unifiedProblemNotes'").get()) return;

  type LegacyNote = { user_id: number; identity: string; note: string };
  const hasStudyNote = (db.prepare('PRAGMA table_info(problem_study)').all() as Array<{name: string}>)
    .some(column => column.name === 'note');
  db.exec('BEGIN IMMEDIATE');
  try {
    const oldStudy = hasStudyNote
      ? db.prepare("SELECT user_id,identity,note FROM problem_study WHERE trim(note)<>''").all() as LegacyNote[]
      : [];
    const oldReviews = db.prepare(`SELECT ri.user_id,p.identity,ri.note FROM review_items ri
      JOIN problems p ON p.id=ri.problem_id WHERE trim(ri.note)<>'' ORDER BY ri.id`).all() as LegacyNote[];
    const groups = new Map<string, LegacyNote[]>();
    for (const row of [...oldStudy, ...oldReviews]) {
      const key = JSON.stringify([row.user_id, row.identity]);
      const group = groups.get(key) ?? [];
      group.push(row);
      groups.set(key, group);
    }
    const save = db.prepare(`INSERT INTO problem_notes(user_id,identity,text) VALUES (?,?,?)
      ON CONFLICT(user_id,identity) DO UPDATE SET text=excluded.text,updated_at=datetime('now')`);
    for (const [first, ...rest] of groups.values()) {
      if (!first) continue;
      const current = readProblemNote(db, first.user_id, first.identity).text;
      const unique = [...new Set([current, first.note, ...rest.map(row => row.note)].filter(Boolean))];
      save.run(first.user_id, first.identity, unique.join('\n\n---\n\n'));
    }
    db.exec(`INSERT INTO problem_study(user_id,identity,note_revision,updated_at)
      SELECT user_id,identity,1,updated_at FROM problem_notes WHERE true
      ON CONFLICT(user_id,identity) DO UPDATE SET note_revision=MAX(problem_study.note_revision,1)`);
    if (hasStudyNote) db.exec('ALTER TABLE problem_study DROP COLUMN note');
    db.exec("UPDATE review_items SET note=NULL WHERE note IS NOT NULL AND trim(note)<>'';");
    db.exec("INSERT INTO settings(key,value) VALUES ('study.unifiedProblemNotes','1')");
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Preserve notes and study state when a database migration merges two problem identities. */
export function mergeProblemStudyIdentity(db: Db, sourceIdentity: string, targetIdentity: string): void {
  if (sourceIdentity === targetIdentity) return;
  const sourceNote = db.prepare('SELECT text FROM problem_notes WHERE user_id=? AND identity=?').get(DEFAULT_USER_ID, sourceIdentity) as { text: string } | undefined;
  const targetNote = db.prepare('SELECT text FROM problem_notes WHERE user_id=? AND identity=?').get(DEFAULT_USER_ID, targetIdentity) as { text: string } | undefined;
  if (sourceNote) {
    const texts = [...new Set([targetNote?.text, sourceNote.text].filter((text): text is string => Boolean(text)))];
    if (targetNote) {
      db.prepare("UPDATE problem_notes SET text=?,updated_at=datetime('now') WHERE user_id=? AND identity=?")
        .run(texts.join('\n\n---\n\n'), DEFAULT_USER_ID, targetIdentity);
      db.prepare('DELETE FROM problem_notes WHERE user_id=? AND identity=?').run(DEFAULT_USER_ID, sourceIdentity);
    } else {
      db.prepare('UPDATE problem_notes SET identity=? WHERE user_id=? AND identity=?').run(targetIdentity, DEFAULT_USER_ID, sourceIdentity);
    }
  }

  const source = db.prepare('SELECT note_revision,favorite,queued_at,updated_at FROM problem_study WHERE user_id=? AND identity=?')
    .get(DEFAULT_USER_ID, sourceIdentity) as { note_revision: number; favorite: number; queued_at: string | null; updated_at: string } | undefined;
  if (!source) return;
  const target = db.prepare('SELECT note_revision,favorite,queued_at,updated_at FROM problem_study WHERE user_id=? AND identity=?')
    .get(DEFAULT_USER_ID, targetIdentity) as { note_revision: number; favorite: number; queued_at: string | null; updated_at: string } | undefined;
  if (!target) {
    db.prepare('UPDATE problem_study SET identity=? WHERE user_id=? AND identity=?').run(targetIdentity, DEFAULT_USER_ID, sourceIdentity);
    return;
  }
  const queuedAt = !target.queued_at ? source.queued_at : !source.queued_at ? target.queued_at
    : target.queued_at < source.queued_at ? target.queued_at : source.queued_at;
  db.prepare('UPDATE problem_study SET note_revision=?,favorite=?,queued_at=?,updated_at=? WHERE user_id=? AND identity=?')
    .run(Math.max(target.note_revision, source.note_revision) + 1, Math.max(target.favorite, source.favorite), queuedAt,
      target.updated_at > source.updated_at ? target.updated_at : source.updated_at, DEFAULT_USER_ID, targetIdentity);
  db.prepare('DELETE FROM problem_study WHERE user_id=? AND identity=?').run(DEFAULT_USER_ID, sourceIdentity);
}

export function studyProblem(db: Db, platform: string, problemKey: string, userId = DEFAULT_USER_ID) {
  const identity = problemIdentity({ platform, problemKey });
  const problem = db.prepare(`SELECT id,platform,problem_key AS problemKey,title,url,difficulty,tags
    FROM problems WHERE identity=? ORDER BY CASE WHEN platform='luogu' THEN 1 ELSE 0 END,id LIMIT 1`)
    .get(identity) as { id: number; platform: string; problemKey: string; title: string; url: string | null; difficulty: number | null; tags: string } | undefined;
  if (!problem) return null;
  const state = db.prepare(`SELECT favorite,queued_at AS queuedAt,updated_at AS updatedAt
    FROM problem_study WHERE user_id=? AND identity=?`).get(userId, identity) as
    { favorite: number; queuedAt: string | null; updatedAt: string } | undefined;
  const stats = db.prepare(`SELECT COUNT(*) AS attempts,SUM(CASE WHEN verdict='AC' THEN 1 ELSE 0 END) AS accepted,
    MIN(CASE WHEN verdict='AC' THEN submitted_at END) AS firstAcceptedAt,
    MAX(CASE WHEN verdict='AC' THEN submitted_at END) AS lastAcceptedAt
    FROM submissions WHERE user_id=? AND problem_id IN (SELECT id FROM problems WHERE identity=?)`)
    .get(userId, identity);
  const review = db.prepare(`SELECT ri.id,ri.stage,ri.next_due_on AS nextDueOn FROM review_items ri
    JOIN problems p ON p.id=ri.problem_id WHERE ri.user_id=? AND p.identity=? ORDER BY ri.next_due_on LIMIT 1`)
    .get(userId, identity) ?? null;
  return { identity, problem: { ...problem, tags: safeTags(problem.tags) },
    note: readProblemNote(db, userId, identity).text, noteRevision: problemNoteRevision(db, userId, identity), favorite: !!state?.favorite,
    queuedAt: state?.queuedAt ?? null, updatedAt: state?.updatedAt ?? null, stats, review };
}
