import { createHash } from 'node:crypto';
import type { ContestInfo, PlatformId, SyncResult } from '../../../shared/src/index.ts';
import { listPlatformIds } from '../platform/registry.ts';
import type { TrainingSubmission, TrainingSummary } from '../../../shared/src/training.ts';
import type { Db } from '../db/index.ts';
import { DEFAULT_USER_ID } from '../constants.ts';
import { syncPlatform, isSyncBusyResult } from '../adapters/sync.ts';
import { localToday } from '../dates.ts';
import { fetchContestProblemSet } from '../contests/participationSources.ts';
import { problemIdentity } from '../problems/identity.ts';
import { taskCapacityByDate } from '../plans/availability.ts';
import { createTimedSession, finishTraining, getTrainingSession, readTimedData, TrainingError, trainingSummary, type TimedSessionData } from './sessions.ts';
import { canonicalTopics, profileTraining, trainingLevel } from './profile.ts';
import { candidatePool, focusTopics, rankPool, type PoolProblem } from './problemPool.ts';
import { selectMockProblems, type TopicShare } from './mockSelection.ts';
import { cfCachedSets, contestBank, contestFit, contestProblems, isTimedPlatform, timedContestId } from './contestSelection.ts';

type Settings = { minutes?: number; count?: number; platforms?: PlatformId[]; tags?: string[]; share?: number; topicShares?: TopicShare[] };
type SyncItem = NonNullable<TrainingSummary['sync']>[number];

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function minutesFor(difficulty: number, level: number) {
  if (difficulty <= level - 100) return 10;
  if (difficulty <= level + 100) return 25;
  return 45;
}

export function previewMock(db: Db, input: Settings = {}) {
  const { minutes = 120, platforms, tags } = input;
  const count = input.count ?? undefined;
  const share = input.share ?? undefined;
  if (!integer(minutes, 30, 600) || (count !== undefined && !integer(count, 3, 20))
    || (platforms !== undefined && (!Array.isArray(platforms) || platforms.some(p => !listPlatformIds().includes(p))))
    || (tags !== undefined && (!Array.isArray(tags) || tags.length > 20 || tags.some(t => typeof t !== 'string' || t.length > 100)))
    || (share !== undefined && !integer(share, 5, 100))) throw new TrainingError('请输入有效的时长、题量、专题和平台');
  const profile = profileTraining(db, DEFAULT_USER_ID);
  const { level } = profile;
  const chosenTags = canonicalTopics(tags ?? []);
  const entries = input.topicShares ?? [];
  if (!Array.isArray(entries) || entries.length > 20 || entries.some(s => typeof s?.tag !== 'string' || !integer(s.percent, 1, 100))) {
    throw new TrainingError('专题比例应为 1–100%');
  }
  const shares = entries.map(s => ({ ...s, tag: canonicalTopics([s.tag])[0] }));
  if (shares.some(s => !s.tag || (chosenTags.length && !chosenTags.includes(s.tag))) ||
    new Set(shares.map(s => s.tag)).size !== shares.length || shares.reduce((sum, s) => sum + s.percent, 0) > 100) {
    throw new TrainingError('只可为所选专题设置一次配额，总比例不得超过 100%');
  }
  const focus = chosenTags.length ? chosenTags : focusTopics(profile.topics).ranked;
  const requested = count ?? Math.max(3, Math.min(20, Math.floor(minutes / 10)));
  const threshold = share ?? (chosenTags.length === 1 ? 100 : Math.max(profile.preferences.tagShare, ...shares.map(s => s.percent)));
  const pool = candidatePool(db, DEFAULT_USER_ID, { min: Math.max(0, level - 450), max: level + 400, platforms });
  const eligible = chosenTags.length ? pool.filter(p => p.tags.some(t => chosenTags.includes(t))) : pool;
  const ranked = rankPool(eligible, level, focus);
  const select = (size: number) => selectMockProblems(ranked, size, threshold, shares,
    p => p.difficulty <= level - 100, size >= 7 ? 2 : 1, share !== undefined);
  const estimateCost = (items: PoolProblem[]) => items.reduce((total, p) => total + minutesFor(p.difficulty, level), 0);
  let wanted = requested;
  let selected = select(wanted);
  if (count === undefined) {
    while (wanted > 3 && (selected.problems.length < wanted || estimateCost(selected.problems.map(e => e.problem)) > minutes)) {
      wanted -= 1;
      selected = select(wanted);
    }
  }
  const problems = selected.problems.map(({ problem, topic }) => ({ ...problem, topic })).sort((a, b) => a.difficulty - b.difficulty || a.id - b.id);
  const estimate = estimateCost(problems);
  const revision = createHash('sha256').update(JSON.stringify([minutes, problems.map(p => [p.identity, p.topic])])).digest('hex');
  return { level, minutes, wanted, estimate, problems, revision, warmups: selected.warmups, quotas: selected.quotas };
}

function selectedAccounts(db: Db, platforms: PlatformId[], requested: unknown): TimedSessionData['accounts'] {
  const map = requested && typeof requested === 'object' ? requested as Record<string, unknown> : {};
  const list = db.prepare('SELECT platform, handle FROM platform_accounts WHERE user_id=? AND enabled=1 ORDER BY id')
    .all(DEFAULT_USER_ID) as Array<{ platform: PlatformId; handle: string }>;
  return platforms.map(platform => {
    const options = list.filter(row => row.platform === platform);
    const input = map[platform];
    const handle = input === undefined && options.length === 1 ? options[0].handle : input ?? null;
    if (handle !== null && (typeof handle !== 'string' || !options.some(row => row.handle === handle))) throw new TrainingError('请选择已启用的 ' + platform + ' 账号');
    return { platform, handle };
  });
}

export function startMock(db: Db, body: Settings & { revision?: string; accounts?: unknown }) {
  const preview = previewMock(db, body);
  if (preview.revision !== body.revision) throw new TrainingError('题库或配置已变化，请重新预览', 409);
  if (preview.problems.length < 3) throw new TrainingError('至少需要 3 道符合条件的题');
  const platforms = [...new Set(preview.problems.map(p => p.platform))];
  const accounts = selectedAccounts(db, platforms, body.accounts);
  const requestKey = JSON.stringify(['mock', preview.revision, accounts]);
  return createTimedSession(db, { title: '多平台模拟训练', minutes: preview.minutes,
    data: { mode: 'mock', platform: platforms[0], accounts, requestKey, predictionLevel: preview.level, problems: preview.problems.map(({ platform, problemKey, title, url, difficulty, tags }) =>
      ({ platform, problemKey, title, url, difficulty, tags })) } });
}

export async function startVirtual(db: Db, calendar: ContestInfo[], body: { id?: unknown; accounts?: unknown }) {
  const contest = calendar.find(c => c.id === body?.id && isTimedPlatform(c.platform));
  if (!contest?.startTimeIso || !integer(contest.durationMinutes, 30, 600)
    || Date.parse(contest.startTimeIso) + contest.durationMinutes * 60_000 >= Date.now()) {
    throw new TrainingError('请选择已结束且支持完整题单的 Codeforces、AtCoder、牛客或洛谷场次');
  }
  let problems = contestProblems(db, contest, contestBank(db), cfCachedSets(db));
  if (!problems) {
    await fetchContestProblemSet(db, contest.platform, timedContestId(contest));
    problems = contestProblems(db, contest, contestBank(db), cfCachedSets(db));
  }
  if (!problems?.length) throw new TrainingError('尚未获得官方题单，请稍后重试');
  const accounts = selectedAccounts(db, [contest.platform], body.accounts);
  if (!accounts[0].handle) throw new TrainingError('请先选择一个已启用的比赛账号');
  const requestKey = JSON.stringify(['virtual', contest.id, accounts]);
  return createTimedSession(db, { title: contest.name, contestId: timedContestId(contest), minutes: contest.durationMinutes,
    data: { mode: 'virtual', platform: contest.platform, contestUrl: contest.url, accounts, problems, requestKey, predictionLevel: trainingLevel(db, DEFAULT_USER_ID) } });
}

export function timedSummary(db: Db, id: number, now = Date.now()): TrainingSummary {
  const data = readTimedData(db, id);
  if (!data) return trainingSummary(db, id, now);
  const session = getTrainingSession(db, id, now);
  const end = Math.min(now, Date.parse(session.finishedAt ?? session.deadlineAt));
  const start = Date.parse(session.startedAt);
  const segments = db.prepare('SELECT identity, started_at AS start, ended_at AS end FROM training_focus_segments WHERE session_id=?')
    .all(id) as unknown as Array<{ identity: string; start: number; end: number | null }>;
  const tracked = new Map<string, number>();
  for (const segment of segments) {
    const duration = Math.max(0, Math.min(segment.end ?? end, end) - segment.start);
    tracked.set(segment.identity, (tracked.get(segment.identity) ?? 0) + duration);
  }
  const read = db.prepare(`SELECT s.platform,s.account,s.verdict,s.submitted_at AS submittedAt,s.language
    FROM problems p JOIN submissions s ON s.problem_id=p.id WHERE p.identity=? AND s.user_id=? AND s.platform=?
      AND (? IS NULL AND COALESCE(s.account,'')='' OR s.account=?) AND s.submitted_at<?
      AND (s.verdict='AC' OR s.submitted_at>=?) AND s.verdict<>'SKIPPED'
    ORDER BY s.submitted_at, s.id`);
  const submissions: TrainingSubmission[] = [];
  const problems = data.problems.map(p => {
    const identity = problemIdentity(p);
    const handle = data.accounts.find(a => a.platform === p.platform)?.handle ?? null;
    const rows = read.all(identity, DEFAULT_USER_ID, p.platform, handle, handle,
      new Date(end).toISOString(), session.startedAt) as unknown as Array<Pick<TrainingSubmission, 'platform' | 'account' | 'verdict' | 'submittedAt' | 'language'>>;
    const inWindow = rows.filter(r => Date.parse(r.submittedAt) >= start);
    for (const r of inWindow) {
      submissions.push({ ...r, problemKey: p.problemKey, title: p.title,
        elapsedMinutes: (Date.parse(r.submittedAt) - start) / 60_000, phase: data.mode === 'virtual' ? 'virtual' : 'practice' });
    }
    const firstAc = inWindow.find(r => r.verdict === 'AC');
    return { ...p, identity, tags: session.finishedAt || data.mode === 'mock' ? p.tags : [], attempts: inWindow.length,
      trackedMinutes: tracked.has(identity) ? tracked.get(identity)! / 60_000 : undefined,
      solvedBefore: rows.some(r => r.verdict === 'AC' && Date.parse(r.submittedAt) < start),
      accepted: Boolean(firstAc), firstAcceptedMinutes: firstAc ? (Date.parse(firstAc.submittedAt) - start) / 60_000 : null,
      wrongAttempts: inWindow.filter(r => r.verdict !== 'AC' && r.verdict !== 'TESTING').length,
      firstToLastMinutes: inWindow.length > 1 ? (Date.parse(inWindow.at(-1)!.submittedAt) - Date.parse(inWindow[0].submittedAt)) / 60_000 : null };
  });
  submissions.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
  const sync = db.prepare('SELECT platform,state AS status,error FROM training_settlement WHERE session_id=? ORDER BY platform')
    .all(id) as unknown as SyncItem[];
  return { session, problems, observedUntil: new Date(end).toISOString(), problemSetKnown: true,
    submissions: submissions.slice(0, 3000), submissionCount: submissions.length, submissionsTruncated: submissions.length > 3000,
    acceptedCount: problems.filter(p => p.accepted).length, attemptedCount: problems.filter(p => p.attempts > 0).length,
    lastSyncAt: null, syncedAfterWindow: sync.length > 0 && sync.every(s => s.status === 'complete'), sync,
    focusedIdentity: session.status === 'running' ? segments.find(segment => segment.end === null)?.identity : undefined };
}

export function setTimedFocus(db: Db, id: number, identity: unknown, now = Date.now()) {
  const session = getTrainingSession(db, id, now);
  const data = readTimedData(db, id);
  if (!data || session.status !== 'running') throw new TrainingError('本场已经停止计时');
  if (identity !== null && (typeof identity !== 'string' || !data.problems.some(p => problemIdentity(p) === identity))) {
    throw new TrainingError('题目不属于这场训练');
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE training_focus_segments SET ended_at=? WHERE session_id=? AND ended_at IS NULL').run(now, id);
    if (typeof identity === 'string') db.prepare('INSERT INTO training_focus_segments(session_id,identity,started_at) VALUES(?,?,?)').run(id, identity, now);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return timedSummary(db, id, now);
}

const running = new WeakSet<Db>();
export function startSettlementWorker(db: Db, run = syncPlatform, clock = Date.now) {
  let stopped = false;
  db.exec("UPDATE training_settlement SET state='pending' WHERE state='running'");
  const tick = async () => {
    if (stopped || running.has(db)) return;
    const now = clock();
    const elapsed = db.prepare("SELECT id FROM training_sessions WHERE finished_at IS NULL AND session_data IS NOT NULL AND julianday(started_at)+duration_minutes/1440.0 <= julianday(?)")
      .all(new Date(now).toISOString()) as Array<{ id: number }>;
    for (const row of elapsed) finishTraining(db, row.id, now);
    const job = db.prepare(`SELECT t.session_id AS id,t.platform,t.attempts,s.started_at AS start
      FROM training_settlement t JOIN training_sessions s ON s.id=t.session_id
      WHERE s.finished_at IS NOT NULL AND t.state='pending' AND t.next_at<=? ORDER BY t.next_at,t.session_id LIMIT 1`)
      .get(now) as { id: number; platform: PlatformId; attempts: number; start: string } | undefined;
    if (!job) return;
    const account = readTimedData(db, job.id)?.accounts.find(item => item.platform === job.platform)?.handle;
    const write = db.prepare('UPDATE training_settlement SET state=?,attempts=?,next_at=?,error=? WHERE session_id=? AND platform=?');
    const days = Math.max(2, Math.ceil((now - Date.parse(job.start)) / 86_400_000) + 1);
    const bound = account && db.prepare('SELECT 1 FROM platform_accounts WHERE user_id=? AND enabled=1 AND platform=? AND handle=?')
      .get(DEFAULT_USER_ID, job.platform, account);
    if (!account || !bound || days > 365) {
      write.run('manual', job.attempts, 0, '请同步或手动导入本场提交', job.id, job.platform);
      return;
    }
    write.run('running', job.attempts, 0, null, job.id, job.platform);
    running.add(db);
    try {
      const result = await run(db, job.platform, account, { days, triggeredBy: 'auto' });
      if (stopped) return;
      const state = syncState(result, job.attempts);
      write.run(state.status, state.attempts, state.retry ? clock() + state.retry : 0, state.error, job.id, job.platform);
    } catch (error) {
      if (!stopped) write.run('failed', job.attempts + 1, 0, (error as Error).message, job.id, job.platform);
    } finally { running.delete(db); }
  };
  const safeTick = () => void tick().catch(error => { if (!stopped) process.stderr.write('训练结算：' + String(error) + '\n'); });
  const timer = setInterval(safeTick, 5_000);
  timer.unref();
  safeTick();
  return () => { stopped = true; clearInterval(timer); };
}

function syncState(result: SyncResult, attempts: number) {
  if (isSyncBusyResult(result)) return { status: 'pending', attempts, retry: 30_000, error: null };
  if (!result.errors.length && !result.truncated && attempts === 0) return { status: 'pending', attempts: 1, retry: 60_000, error: null };
  if (result.errors.length) return { status: 'failed', attempts: attempts + 1, retry: 0, error: result.errors.join('；') };
  return { status: result.truncated ? 'partial' : 'complete', attempts: attempts + 1, retry: 0, error: result.truncated ? '达到平台拉取上限，结果可能不完整' : null };
}

export function retryTimedSession(db: Db, id: number) {
  const session = getTrainingSession(db, id);
  if (!session.finishedAt || !readTimedData(db, id)) throw new TrainingError('此会话尚未结束或使用旧版同步入口');
  db.prepare("UPDATE training_settlement SET state='pending', attempts=1, next_at=0, error=NULL WHERE session_id=? AND state IN ('failed','partial','manual','complete')")
    .run(id);
  return timedSummary(db, id);
}

export function upcomingWarmup(db: Db, calendar: ContestInfo[], now = Date.now()) {
  const soon = calendar.filter(c => c.startTimeIso && Date.parse(c.startTimeIso) > now && Date.parse(c.startTimeIso) - now <= 86_400_000)
    .sort((a, b) => a.startTimeIso!.localeCompare(b.startTimeIso!));
  const marked = new Set((db.prepare('SELECT contest_key AS id FROM contest_follows WHERE user_id=?').all(DEFAULT_USER_ID) as Array<{ id: string }>).map(row => row.id));
  const markedEvent = soon.find(c => marked.has(c.id));
  const fit = !markedEvent && soon.length > 1 ? contestFit(db, calendar, soon) : [];
  const event = markedEvent ?? soon.find(c => fit.some(x => x.id === c.id && x.label === '适合训练')) ?? soon[0];
  if (!event) return null;
  const profile = profileTraining(db, DEFAULT_USER_ID);
  const pool = candidatePool(db, DEFAULT_USER_ID, { min: Math.max(0, profile.level - 300), max: profile.level - 50 });
  const local = pool.filter(p => p.platform === event.platform);
  const ranked = rankPool(local.length >= 2 ? local : pool, profile.level - 175, []);
  const used = db.prepare(`SELECT COUNT(*) AS total FROM plans l JOIN plan_tasks t ON t.plan_id=l.id
    WHERE l.user_id=? AND l.source='manual' AND l.raw_prompt=?`).get(DEFAULT_USER_ID, JSON.stringify({ warmupFor: event.id })) as { total: number };
  const remaining = Math.max(0, 2 - used.total);
  const available = taskCapacityByDate(db, DEFAULT_USER_ID, localToday(), remaining);
  return { contest: event, problems: ranked.slice(0, available) as PoolProblem[], remainingCapacity: available };
}
