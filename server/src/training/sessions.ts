import type { Db } from '../db/index.ts';
import { DEFAULT_USER_ID } from '../constants.ts';
import { contestIdOf } from '../contests/participated.ts';
import { readContestProblemSet } from '../contests/problemSetCache.ts';
import type { TrainingSession, TrainingSummary, TrainingSubmission } from '../../../shared/src/training.ts';

interface SessionRow {
  id: number; account: string; contest_id: string; title: string;
  duration_minutes: number; started_at: string; finished_at: string | null;
  session_data: string | null;
}
export interface TimedSessionData {
  mode: 'virtual' | 'mock';
  platform: TrainingSession['platform'];
  contestUrl?: string;
  accounts: NonNullable<TrainingSession['accounts']>;
  problems: Array<Pick<TrainingSummary['problems'][number], 'platform' | 'problemKey' | 'title' | 'url' | 'difficulty' | 'tags'>>;
  requestKey: string;
  predictionLevel?: number;
}
interface SubmissionRow {
  account: string; problemKey: string; title: string; url: string | null;
  difficulty: number | null; verdict: string; submittedAt: string; language: string | null;
}
export class TrainingError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** Additive tables in the existing database; one unfinished session per local user. */
export function initTraining(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS training_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    account TEXT NOT NULL,
    contest_id TEXT NOT NULL,
    title TEXT NOT NULL,
    duration_minutes INTEGER NOT NULL CHECK(duration_minutes BETWEEN 30 AND 600),
    started_at TEXT NOT NULL,
    finished_at TEXT,
    session_data TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_training_single_active
    ON training_sessions(user_id) WHERE finished_at IS NULL;`);
  if (!(db.prepare('PRAGMA table_info(training_sessions)').all() as Array<{ name: string }>).some(col => col.name === 'session_data')) {
    db.exec('ALTER TABLE training_sessions ADD COLUMN session_data TEXT');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS training_settlement (
    session_id INTEGER NOT NULL REFERENCES training_sessions(id) ON DELETE CASCADE,
    platform TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL DEFAULT 0, error TEXT, PRIMARY KEY(session_id, platform)
  );
  CREATE TABLE IF NOT EXISTS training_focus_segments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL REFERENCES training_sessions(id) ON DELETE CASCADE,
    identity TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_training_focus_active ON training_focus_segments(session_id) WHERE ended_at IS NULL;`);
}

function present(row: SessionRow, now: number): TrainingSession {
  const deadlineAt = new Date(Date.parse(row.started_at) + row.duration_minutes * 60_000).toISOString();
  const data = row.session_data ? JSON.parse(row.session_data) as TimedSessionData : null;
  return {
    id: row.id, platform: data?.platform ?? 'codeforces', account: row.account, contestId: row.contest_id,
    mode: data?.mode ?? 'virtual',
    ...(data ? { accounts: data.accounts, contestUrl: data.contestUrl } : {}),
    title: row.title, durationMinutes: row.duration_minutes, startedAt: row.started_at,
    deadlineAt, finishedAt: row.finished_at,
    status: row.finished_at ? 'finished' : now >= Date.parse(deadlineAt) ? 'elapsed' : 'running',
  };
}

export function readTimedData(db: Db, id: number): TimedSessionData | null {
  const row = db.prepare('SELECT session_data AS data FROM training_sessions WHERE user_id = ? AND id = ?')
    .get(DEFAULT_USER_ID, id) as { data: string | null } | undefined;
  return row?.data ? JSON.parse(row.data) as TimedSessionData : null;
}

export function createTimedSession(db: Db, input: { title: string; contestId?: string; minutes: number; data: TimedSessionData }, now = Date.now()): TrainingSession {
  db.exec('BEGIN IMMEDIATE');
  try {
    const active = activeTraining(db, now);
    if (active?.status === 'running') {
      if (readTimedData(db, active.id)?.requestKey !== input.data.requestKey) throw new TrainingError('已有进行中的限时训练', 409);
      db.exec('COMMIT');
      return active;
    }
    if (active) finishTraining(db, active.id, now);
    const result = db.prepare(`INSERT INTO training_sessions(user_id,account,contest_id,title,duration_minutes,started_at,session_data)
      VALUES(?,?,?,?,?,?,?)`).run(DEFAULT_USER_ID, input.data.accounts[0]?.handle ?? '', input.contestId ?? '', input.title, input.minutes,
      new Date(Math.floor(now / 1000) * 1000).toISOString(), JSON.stringify(input.data));
    const id = Number(result.lastInsertRowid);
    const insert = db.prepare('INSERT INTO training_settlement(session_id,platform,state) VALUES(?,?,?)');
    for (const a of input.data.accounts) insert.run(id, a.platform, a.handle ? 'pending' : 'manual');
    const resultSession = getTrainingSession(db, id, now);
    db.exec('COMMIT');
    return resultSession;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function getTrainingSession(db: Db, id: number, now = Date.now()): TrainingSession {
  const row = db.prepare('SELECT * FROM training_sessions WHERE user_id = ? AND id = ?')
    .get(DEFAULT_USER_ID, id) as unknown as SessionRow | undefined;
  if (!row) throw new TrainingError('找不到这次模拟训练记录', 404);
  return present(row, now);
}

export function activeTraining(db: Db, now = Date.now()): TrainingSession | null {
  const row = db.prepare('SELECT * FROM training_sessions WHERE user_id = ? AND finished_at IS NULL')
    .get(DEFAULT_USER_ID) as unknown as SessionRow | undefined;
  return row ? present(row, now) : null;
}

export function listTraining(db: Db, now = Date.now()): TrainingSession[] {
  return (db.prepare('SELECT * FROM training_sessions WHERE user_id = ? ORDER BY id DESC LIMIT 30')
    .all(DEFAULT_USER_ID) as unknown as SessionRow[]).map(row => present(row, now));
}

function localProblems(db: Db, contestId: string) {
  return (db.prepare(`SELECT problem_key AS problemKey, title, url, difficulty FROM problems
    WHERE platform = 'codeforces' AND problem_key LIKE ? ORDER BY problem_key COLLATE NOCASE`)
    .all(`${contestId}%`) as unknown as Array<{ problemKey: string; title: string; url: string | null; difficulty: number | null }>)
    .filter(row => contestIdOf('codeforces', row.problemKey, row.url) === contestId);
}

export function startTraining(db: Db, input: unknown, now = Date.now()): TrainingSession {
  if (!input || typeof input !== 'object') throw new TrainingError('请填写比赛编号、账号和时长');
  const body = input as Record<string, unknown>;
  if (body.platform !== undefined && body.platform !== 'codeforces') throw new TrainingError('本地模拟计时目前支持 Codeforces');
  if (typeof body.contestId !== 'string' || !/^[1-9]\d{0,6}$/.test(body.contestId)) throw new TrainingError('比赛编号需为有效的 Codeforces 数字编号');
  if (typeof body.account !== 'string' || !body.account.trim() || body.account.length > 100) throw new TrainingError('请选择已启用的 Codeforces 账号');
  const account = body.account.trim();
  const bound = db.prepare("SELECT handle FROM platform_accounts WHERE user_id = ? AND platform = 'codeforces' AND handle = ? AND enabled = 1")
    .get(DEFAULT_USER_ID, account);
  if (!bound) throw new TrainingError('该 Codeforces 账号未绑定或已停用，请先在设置中启用');
  if (typeof body.durationMinutes !== 'number' || !Number.isInteger(body.durationMinutes) || body.durationMinutes < 30 || body.durationMinutes > 600) {
    throw new TrainingError('训练时长需为 30–600 分钟的整数');
  }
  const refs = readContestProblemSet(db, 'codeforces', body.contestId);
  if (refs !== null && refs.length === 0) throw new TrainingError('该场官方题单当前为空，请先刷新官方题单后重试');
  if (!refs?.length && localProblems(db, body.contestId).length === 0) {
    throw new TrainingError('本地尚无这场比赛的题目，请先在题目管理拉取 Codeforces 题库，或刷新该场官方题单');
  }
  const active = activeTraining(db, now);
  if (active) {
    if (active.status === 'running') {
      // Double-clicks are idempotent, while a different request cannot overwrite a running timer.
      if (active.contestId === body.contestId && active.account === account && active.durationMinutes === body.durationMinutes) return active;
      throw new TrainingError('已有进行中的模拟训练，请先结束当前训练', 409);
    }
    db.prepare('UPDATE training_sessions SET finished_at = ? WHERE id = ? AND finished_at IS NULL')
      .run(active.deadlineAt, active.id);
  }
  const title = `Codeforces ${body.contestId}`;
  const startedAt = new Date(Math.floor(now / 1000) * 1000).toISOString();
  const result = db.prepare(`INSERT INTO training_sessions(user_id, account, contest_id, title, duration_minutes, started_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(DEFAULT_USER_ID, account, body.contestId, title, body.durationMinutes, startedAt);
  return getTrainingSession(db, Number(result.lastInsertRowid), now);
}

export function finishTraining(db: Db, id: number, now = Date.now()): TrainingSession {
  const session = getTrainingSession(db, id, now);
  if (!session.finishedAt) {
    const end = Math.max(Date.parse(session.startedAt), Math.min(now, Date.parse(session.deadlineAt)));
    db.prepare('UPDATE training_sessions SET finished_at = ? WHERE id = ? AND finished_at IS NULL')
      .run(new Date(end).toISOString(), id);
  }
  return getTrainingSession(db, id, now);
}

export function trainingSummary(db: Db, id: number, now = Date.now()): TrainingSummary {
  const session = getTrainingSession(db, id, now);
  const start = Date.parse(session.startedAt);
  const end = Math.min(now, Date.parse(session.finishedAt ?? session.deadlineAt));
  const refs = readContestProblemSet(db, 'codeforces', session.contestId);
  const allowed = refs === null ? null : new Set(refs.map(ref => ref.id.toLowerCase()));
  const bank = localProblems(db, session.contestId).filter(p => allowed === null || allowed.has(p.problemKey.toLowerCase()));
  const rows = (db.prepare(`SELECT s.account, p.problem_key AS problemKey, p.title, p.url, p.difficulty,
    s.verdict, s.submitted_at AS submittedAt, s.language FROM submissions s JOIN problems p ON p.id = s.problem_id
    WHERE s.user_id = ? AND s.platform = 'codeforces' AND s.account = ? AND p.problem_key LIKE ?
    ORDER BY s.submitted_at, s.id`).all(DEFAULT_USER_ID, session.account, `${session.contestId}%`) as unknown as SubmissionRow[])
    .filter(row => contestIdOf('codeforces', row.problemKey, row.url) === session.contestId
      && (allowed === null || allowed.has(row.problemKey.toLowerCase())));
  const inWindow = rows.filter(row => { const t = Date.parse(row.submittedAt); return t >= start && t < end; });
  const problems = new Map<string, TrainingSummary['problems'][number]>();
  for (const p of bank) problems.set(p.problemKey.toLowerCase(), {
    platform: 'codeforces', problemKey: p.problemKey, title: p.title,
    url: p.url ?? `https://codeforces.com/${Number(session.contestId) >= 100000 ? 'gym' : 'contest'}/${session.contestId}`,
    difficulty: p.difficulty, attempts: 0, accepted: false, solvedBefore: false, firstAcceptedMinutes: null,
  });
  for (const ref of refs ?? []) {
    const existing = problems.get(ref.id.toLowerCase());
    if (!existing) problems.set(ref.id.toLowerCase(), { platform: 'codeforces', problemKey: ref.id,
      title: ref.title || ref.id, url: `https://codeforces.com/${Number(session.contestId) >= 100000 ? 'gym' : 'contest'}/${session.contestId}`,
      difficulty: null, attempts: 0, accepted: false, solvedBefore: false, firstAcceptedMinutes: null });
  }
  for (const row of rows) {
    const p = problems.get(row.problemKey.toLowerCase());
    if (p && row.verdict === 'AC' && Date.parse(row.submittedAt) < start) p.solvedBefore = true;
  }
  for (const row of inWindow) {
    const p = problems.get(row.problemKey.toLowerCase());
    if (!p) continue;
    p.attempts++;
    if (row.verdict === 'AC') {
      p.accepted = true;
      p.firstAcceptedMinutes ??= (Date.parse(row.submittedAt) - start) / 60_000;
    }
  }
  const submissions: TrainingSubmission[] = inWindow.slice(0, 3000).map(row => ({
    platform: 'codeforces', account: row.account, problemKey: row.problemKey, title: row.title,
    verdict: row.verdict, submittedAt: row.submittedAt, language: row.language,
    elapsedMinutes: (Date.parse(row.submittedAt) - start) / 60_000, phase: 'virtual',
  }));
  const sync = db.prepare("SELECT last_sync_at AS lastSyncAt FROM platform_accounts WHERE user_id = ? AND platform = 'codeforces' AND handle = ?")
    .get(DEFAULT_USER_ID, session.account) as { lastSyncAt: string | null } | undefined;
  // A bounded days-sync records sync_runs without advancing the account's incremental cursor.
  const latestRun = db.prepare("SELECT MAX(finished_at) AS finishedAt FROM sync_runs WHERE user_id = ? AND platform = 'codeforces' AND handle = ? AND status = 'ok'")
    .get(DEFAULT_USER_ID, session.account) as { finishedAt: string | null };
  const lastSyncAt = [sync?.lastSyncAt, latestRun.finishedAt].filter((value): value is string => !!value && Number.isFinite(Date.parse(value)))
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
  return { session, observedUntil: new Date(end).toISOString(), problems: [...problems.values()], problemSetKnown: refs !== null,
    submissions, submissionCount: inWindow.length, submissionsTruncated: inWindow.length > submissions.length,
    acceptedCount: [...problems.values()].filter(p => p.accepted).length,
    attemptedCount: [...problems.values()].filter(p => p.attempts > 0).length,
    lastSyncAt, syncedAfterWindow: !!lastSyncAt && Date.parse(lastSyncAt) >= end };
}
