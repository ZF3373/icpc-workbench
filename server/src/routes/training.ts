import { Router } from 'express';
import type { Db } from '../db/index.ts';
import { DEFAULT_USER_ID } from '../constants.ts';
import { calendarCache } from '../contests/calendarCache.ts';
import { contestPhase } from '../contests/index.ts';
import { cfContestProblems } from '../contests/cfProblemset.ts';
import { fetchContestProblemSet } from '../contests/participationSources.ts';
import { readContestProblemSet } from '../contests/problemSetCache.ts';
import { activeTraining, finishTraining, listTraining, startTraining, TrainingError } from '../training/sessions.ts';
import { cfCachedSets, contestFit, timedContestId, virtualChoices } from '../training/contestSelection.ts';
import { previewMock, retryTimedSession, setTimedFocus, startMock, startVirtual, timedSummary, upcomingWarmup } from '../training/timed.ts';
import { localToday } from '../dates.ts';
import { savePlan } from '../plans/planService.ts';
import { enabledPlatformIds } from '../db/settings.ts';
import { problemIdentity } from '../problems/identity.ts';
import { listPlatformIds } from '../platform/registry.ts';
import { collectCodeforcesSamples } from '../../scripts/collect-codeforces-samples.ts';
import { fitSolveModel, readSolveModel, storeSolveModel } from '../training/solveModel.ts';

type ModelJob = { status: 'idle' | 'running' | 'complete' | 'failed'; current: number; total: number; contest: string | null; samples: number; error: string | null; startedAt: string | null; finishedAt: string | null };
const modelJob: ModelJob = { status: 'idle', current: 0, total: 0, contest: null, samples: 0, error: null, startedAt: null, finishedAt: null };

function modelStatus(db: Db) {
  const model = readSolveModel(db);
  return { job: { ...modelJob }, model: model ? { runAt: model.runAt, samples: model.samples, trainContests: model.trainContests,
    validationContests: model.validationContests, useful: model.useful, metrics: model.metrics, baseline: model.baseline } : null };
}

function sessionId(raw: string): number {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) throw new TrainingError('训练编号无效');
  return n;
}

export function trainingRoutes(db: Db): Router {
  const r = Router();
  const handle = (fn: (req: import('express').Request) => unknown) => async (req: import('express').Request, res: import('express').Response, next: import('express').NextFunction) => {
    try { res.json(await fn(req)); } catch (e) { if (e instanceof TrainingError) res.status(e.status).json({ error: e.message }); else next(e); }
  };
  r.get('/exclusions', handle(() => ({ exclusions: (db.prepare(`SELECT identity,reason,created_at AS createdAt
    FROM training_exclusions WHERE user_id=? ORDER BY created_at DESC,identity`).all(DEFAULT_USER_ID) as Array<{ identity: string; reason: string; createdAt: string }>)
    .map(row => ({ ...row, platform: row.identity.split(':', 1)[0] ?? null, problemKey: row.identity.slice(row.identity.indexOf(':') + 1), title: null })) })));
  r.post('/exclusions', handle(req => {
    const { platform, problemKey, reason = '' } = req.body ?? {};
    if (!listPlatformIds().includes(platform) || typeof problemKey !== 'string' || !problemKey.trim() || problemKey.trim().length > 100
      || typeof reason !== 'string' || reason.length > 300) throw new TrainingError('请填写有效的平台、题号和不超过 300 字的原因');
    const identity = problemIdentity({ platform, problemKey });
    if (!db.prepare('SELECT 1 FROM problems WHERE identity=?').get(identity)) throw new TrainingError('题库中找不到这道题');
    db.prepare(`INSERT INTO training_exclusions(user_id,identity,reason) VALUES(?,?,?)
      ON CONFLICT(user_id,identity) DO UPDATE SET reason=excluded.reason,created_at=datetime('now')`).run(DEFAULT_USER_ID, identity, reason.trim());
    return { identity };
  }));
  r.delete('/exclusions', handle(req => {
    const { identity } = req.body ?? {};
    if (typeof identity !== 'string' || !/^[a-z0-9_-]+:.+$/i.test(identity)) throw new TrainingError('屏蔽题身份无效');
    return { removed: db.prepare('DELETE FROM training_exclusions WHERE user_id=? AND identity=?').run(DEFAULT_USER_ID, identity).changes > 0 };
  }));
  r.get('/solve-model', handle(() => modelStatus(db)));
  r.post('/solve-model/train', handle(req => {
    if (modelJob.status === 'running') throw new TrainingError('模型训练已在进行中');
    const raw = req.body?.contests;
    const contests = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? raw.split(/[\s,;，；]+/).filter(Boolean) : [];
    const ids = [...new Set(contests)];
    if (ids.length < 10 || ids.length > 80 || ids.some(id => !/^[1-9]\d{0,5}$/.test(id))) throw new TrainingError('请输入 10–80 个已结束的 Codeforces 正式赛事编号');
    Object.assign(modelJob, { status: 'running', current: 0, total: ids.length, contest: null, samples: 0, error: null, startedAt: new Date().toISOString(), finishedAt: null });
    void (async () => {
      try {
        const samples = await collectCodeforcesSamples(ids, progress => Object.assign(modelJob, progress));
        const model = fitSolveModel(samples);
        storeSolveModel(db, model);
        Object.assign(modelJob, { status: 'complete', samples: samples.length, error: null, finishedAt: new Date().toISOString() });
      } catch (error) {
        Object.assign(modelJob, { status: 'failed', error: (error as Error).message.slice(0, 500), finishedAt: new Date().toISOString() });
      }
    })();
    return { started: true, total: ids.length };
  }));
  r.get('/virtual', handle(async () => {
    const enabled = new Set(enabledPlatformIds(db));
    const calendar = (await calendarCache.load(db) ?? []).filter(c => enabled.has(c.platform));
    const ended = calendar.filter(c => c.startTimeIso && Date.parse(c.startTimeIso) + c.durationMinutes * 60_000 < Date.now())
      .sort((a, b) => b.startTimeIso!.localeCompare(a.startTimeIso!));
    const cf = ended.find(c => c.platform === 'codeforces');
    const missing = (platform: 'atcoder' | 'nowcoder' | 'luogu') => ended
      .filter(c => c.platform === platform && readContestProblemSet(db, c.platform, timedContestId(c)) === null).slice(0, 2);
    const at = missing('atcoder'), nc = missing('nowcoder'), lg = missing('luogu');
    await Promise.allSettled([
      ...(cf ? [cfContestProblems(db, timedContestId(cf))] : []),
      ...at.map(c => fetchContestProblemSet(db, c.platform, timedContestId(c))),
      ...nc.map(c => fetchContestProblemSet(db, c.platform, timedContestId(c))),
      ...lg.map(c => fetchContestProblemSet(db, c.platform, timedContestId(c))),
    ]);
    return virtualChoices(db, calendar);
  }));
  r.get('/contest-fit', handle(async req => {
    const enabled = new Set(enabledPlatformIds(db));
    const calendar = (await calendarCache.load(db) ?? []).filter(c => enabled.has(c.platform));
    const ids = typeof req.query.ids === 'string' ? new Set(req.query.ids.split(',').slice(0, 48)) : new Set<string>();
    const requested = calendar.filter(c => ids.has(c.id));
    const providers = new Set(['atcoder', 'nowcoder', 'luogu']);
    const categories = new Set(requested.map(c => c.platform + ':' + c.category));
    const pending = [...requested.filter(c => contestPhase(c) === 'finished'),
      ...calendar.filter(c => contestPhase(c) === 'finished' && categories.has(c.platform + ':' + c.category))
        .sort((a, b) => b.startTimeIso!.localeCompare(a.startTimeIso!))];
    const seen = new Set<string>();
    const first = pending.filter(c => {
      if (seen.has(c.id) || !providers.has(c.platform)) return false;
      seen.add(c.id);
      return readContestProblemSet(db, c.platform, timedContestId(c)) === null;
    }).slice(0, 4);
    const cf = pending.find(c => c.platform === 'codeforces');
    const needCf = Boolean(cf && cfCachedSets(db).size === 0);
    if (req.query.refresh === '1') {
      await Promise.allSettled([
        ...(cf && needCf ? [cfContestProblems(db, timedContestId(cf))] : []),
        (async () => { for (const contest of first) await fetchContestProblemSet(db, contest.platform, timedContestId(contest)); })(),
      ]);
    }
    return { fit: contestFit(db, calendar, requested), canFetch: first.length > 0 || needCf };
  }));
  const enabledCalendar = async () => {
    const enabled = new Set(enabledPlatformIds(db));
    return (await calendarCache.load(db) ?? []).filter(c => enabled.has(c.platform));
  };
  r.get('/warmup', handle(async () => ({ warmup: upcomingWarmup(db, await enabledCalendar()) })));
  r.post('/warmup/schedule', handle(async req => {
    const { id, identities } = req.body ?? {};
    const warmup = upcomingWarmup(db, await enabledCalendar());
    if (!warmup || warmup.contest.id !== id || !Array.isArray(identities)) throw new TrainingError('热身题已变化，请刷新');
    const problems = warmup.problems.filter(p => identities.includes(p.identity)).slice(0, warmup.remainingCapacity);
    if (!problems.length) throw new TrainingError('今天没有可排入的热身题');
    const date = localToday();
    const planId = savePlan(db, DEFAULT_USER_ID, { title: '赛前热身 · ' + warmup.contest.name, goal: warmup.contest.name, days: 1, startDate: date,
      tasks: problems.map(p => ({ date, kind: 'practice', title: p.title + ' · ' + p.problemKey, platform: p.platform, problemKey: p.problemKey, url: p.url })) },
      'manual', JSON.stringify({ warmupFor: id }));
    return { planId, count: problems.length };
  }));
  r.post('/mock/preview', handle(req => previewMock(db, req.body ?? {})));
  r.post('/mock/start', handle(req => ({ session: startMock(db, req.body ?? {}) })));
  r.post('/virtual/start', handle(async req => ({ session: await startVirtual(db, await enabledCalendar(), req.body) })));
  r.get('/sessions', handle(() => ({ sessions: listTraining(db) })));
  r.get('/sessions/active', handle(() => ({ session: activeTraining(db) })));
  r.get('/sessions/:id', handle(req => timedSummary(db, sessionId(req.params.id!))));
  r.post('/sessions', handle(req => ({ session: startTraining(db, req.body) })));
  r.post('/sessions/:id/finish', handle(req => {
    const id = sessionId(req.params.id!);
    finishTraining(db, id);
    return timedSummary(db, id);
  }));
  r.post('/sessions/:id/retry', handle(req => retryTimedSession(db, sessionId(req.params.id!))));
  r.post('/sessions/:id/focus', handle(req => setTimedFocus(db, sessionId(req.params.id!), req.body?.identity)));
  r.get('/sessions/recent/:mode', handle(req => ({
    sessions: listTraining(db).filter(session => session.mode === req.params.mode),
  })));
  return r;
}
