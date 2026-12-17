import { Router } from 'express';
import type { ContestAnalysisResponse, ParticipatedContest, PlatformId } from '../../../shared/src/index.ts';
import { hasPlatform } from '../platform/index.ts';
import { asyncHandler } from '../asyncHandler.ts';
import { fetchAllContests, browseContests } from '../contests/index.ts';
import { calendarSourceContext } from '../contests/calendarContext.ts';
import { calendarCache } from '../contests/calendarCache.ts';
import { loadOfficialBoard } from '../contests/officialContests.ts';
import { deriveParticipatedContests } from '../contests/participated.ts';
import { contestRatingStatus, deriveContestAnalysis } from '../contests/contestAnalysis.ts';
import { refreshContestProblemSets } from '../contests/problemSetRefresh.ts';
import {
  kickBackgroundRefresh,
  loadParticipationSources,
  readParticipationSnapshot,
} from '../contests/participationSources.ts';
import type { Db } from '../db/index.ts';
import { enabledPlatformIds } from '../db/settings.ts';
import { throttledFetch } from '../net/hostThrottle.ts';
import { DEFAULT_USER_ID } from '../constants.ts';
import type { ContestInfo } from '../../../shared/src/index.ts';
import {
  followContest,
  followedKeySet,
  isFollowed,
  listFollows,
  pruneFollows,
  syncFromCalendar,
  unfollowContest,
} from '../contests/follows.ts';

const MAX_ANALYSIS_TAG_LENGTH = 40;
type AnalysisTagIdentity = { contestKey: string; platform: PlatformId; problemKey: string; tag: string };

export function contestsRoutes(db: Db, fetchFn: typeof fetch = throttledFetch): Router {
  const r = Router();

  const addRatingStatus = (contests: ParticipatedContest[]) => contests.map(contest => ({
    ...contest,
    ratingStatus: contestRatingStatus(contest),
  }));

  const currentContestAnalysis = async (targetKey?: string): Promise<ContestAnalysisResponse> => {
    const calendar = await calendarCache.load(db);
    const snapshot = readParticipationSnapshot(db);
    const contests = deriveParticipatedContests(db, { calendar, sources: snapshot.byPlatform });
    return {
      contests: deriveContestAnalysis(db, contests, { calendar, sources: snapshot.byPlatform, targetKey }),
      // 标签选择框候选：该用户已用过的赛时标签（多次使用的排前），不掺入题库全局词表
      usedTags: (db.prepare(`SELECT tag, COUNT(*) AS uses FROM contest_analysis_tags
        WHERE user_id = ? GROUP BY tag ORDER BY uses DESC, tag COLLATE NOCASE`)
        .all(DEFAULT_USER_ID) as Array<{ tag: string; uses: number }>).map(row => row.tag),
    };
  };

  const parseTagIdentity = (body: unknown): AnalysisTagIdentity | null => {
    if (!body || typeof body !== 'object') return null;
    const value = body as Record<string, unknown>;
    if (typeof value.contestKey !== 'string' || !/^[a-z]+:[\w.-]+$/.test(value.contestKey)) return null;
    if (typeof value.platform !== 'string' || !hasPlatform(value.platform)) return null;
    if (typeof value.problemKey !== 'string' || !value.problemKey.trim() || value.problemKey.length > 200) return null;
    if (typeof value.tag !== 'string') return null;
    const tag = value.tag.trim();
    if (!tag || Array.from(tag).length > MAX_ANALYSIS_TAG_LENGTH) return null;
    return { contestKey: value.contestKey, platform: value.platform as PlatformId, problemKey: value.problemKey.trim(), tag };
  };

  const hasAnalysisProblem = (response: ContestAnalysisResponse, item: AnalysisTagIdentity) =>
    response.contests.some(contest => contest.contest.key === item.contestKey
      && contest.problems.some(problem => problem.platform === item.platform && problem.problemKey === item.problemKey));

  const readProblemTags = (item: AnalysisTagIdentity): string[] =>
    (db.prepare(`SELECT tag FROM contest_analysis_tags
      WHERE user_id = ? AND contest_key = ? AND platform = ? AND problem_key = ? ORDER BY tag COLLATE NOCASE`)
      .all(DEFAULT_USER_ID, item.contestKey, item.platform, item.problemKey) as Array<{ tag: string }>).map(row => row.tag);

  // GET /api/contests?type=upcoming|running|finished&platform=&limit=
  // 聚合 Codeforces / AtCoder / 洛谷 / 牛客 / 代码源 / LeetCode / 计蒜客 / DashOJ / PTA / QOJ / VJudge 公开赛事
  //（各源独立缓存 60 分钟，单源失败降级跳过）。
  // 响应附带 followed：当前用户已关注的赛事 id 集合（卡片上标 ★）；关注快照随日历刷新同步改期。
  r.get('/', asyncHandler(async (req, res) => {
    // running 必须独立可见：开赛后约 2 小时内比赛既不在 upcoming 也没到 finished，
    // 缺这个档会让「进行中」的比赛从赛事中心两个页签同时消失（恰是最想看它的时候）
    const type = req.query.type === 'finished' ? 'finished' : req.query.type === 'running' ? 'running' : 'upcoming';
    const platform = typeof req.query.platform === 'string' ? req.query.platform : undefined;
    if (platform && !hasPlatform(platform)) {
      return res.status(400).json({ error: `platform 非法: ${platform}` });
    }
    try {
      const { contests, failures } = await fetchAllContests(fetchFn, req.query.refresh === '1', calendarSourceContext(db));
      calendarCache.remember(db, contests);
      // 日历到手后把关注项的快照对齐（改期 / 改名 / 时间待定→已定）；顺带清理早已结束的关注
      syncFromCalendar(db, contests);
      pruneFollows(db);
      // 已停用的平台不出现在赛事日历里（关注页签与赛后复盘不受影响：那是用户已有的数据）。
      // 日历本身仍整份拉取与缓存（见 fetchAllContests 的说明），这里只过滤浏览结果。
      const enabled = new Set(enabledPlatformIds(db));
      res.json({
        ...browseContests(
          contests.filter((c) => enabled.has(c.platform)),
          {
            type,
            ...(platform !== undefined ? { platform: platform as PlatformId } : {}),
            limit: Number(req.query.limit) || 40,
            offset: Number(req.query.offset) || 0,
            query: typeof req.query.q === 'string' ? req.query.q.slice(0, 200) : undefined,
            category: typeof req.query.category === 'string' ? req.query.category : undefined,
          },
        ),
        failures,
        followed: [...followedKeySet(db, DEFAULT_USER_ID)],
      });
    } catch (e) {
      res.status(502).json({ error: `赛事拉取失败：${(e as Error).message}` });
    }
  }));

  // GET /api/contests/official → 官方赛事：ICPC 官方赛历 + ICPC 北京总部公告 + 报名入口
  // 与 /api/contests 的 OJ 平台日历分开：官方赛历没有「平台」概念，也不参与 enabledPlatformIds 过滤。
  // 30 分钟进程内缓存；?refresh=1 强制重拉。单源失败走 failures，不影响另一源。
  r.get('/official', asyncHandler(async (req, res) => {
    res.json(await loadOfficialBoard(fetchFn, req.query.refresh === '1'));
  }));

  // GET /api/contests/follows → 关注列表（按开赛时间升序）；提醒器只看这里
  r.get('/follows', (_req, res) => {
    res.json({ follows: listFollows(db, DEFAULT_USER_ID) });
  });

  // PUT /api/contests/follows/:key  body: ContestInfo 快照（name/platform/startTimeIso/durationMinutes/url）
  // 关注一场比赛；已关注则更新快照。key 必须与 body.id 一致，防止把 A 场的快照写到 B 场下。
  r.put('/follows/:key', (req, res) => {
    const key = req.params.key;
    if (!/^[a-z]+-[\w.-]{1,120}$/.test(key)) return res.status(400).json({ error: `赛事标识无效：${key}` });
    const body = req.body as Partial<ContestInfo> | undefined;
    if (!body || typeof body !== 'object') return res.status(400).json({ error: '缺少赛事信息' });
    if (body.id !== key) return res.status(400).json({ error: '赛事标识与内容不一致' });
    if (typeof body.platform !== 'string' || !hasPlatform(body.platform)) {
      return res.status(400).json({ error: `platform 非法: ${String(body.platform)}` });
    }
    if (typeof body.name !== 'string' || !body.name.trim()) return res.status(400).json({ error: '赛事名称缺失' });
    const startMs = body.startTimeIso ? Date.parse(body.startTimeIso) : NaN;
    if (body.startTimeIso != null && !Number.isFinite(startMs)) return res.status(400).json({ error: '开赛时间格式无效' });
    followContest(db, DEFAULT_USER_ID, {
      id: key,
      platform: body.platform as PlatformId,
      name: body.name.trim().slice(0, 300),
      category: typeof body.category === 'string' ? body.category : '比赛',
      startTimeIso: Number.isFinite(startMs) ? new Date(startMs).toISOString() : null,
      durationMinutes: typeof body.durationMinutes === 'number' && Number.isFinite(body.durationMinutes) ? Math.max(0, Math.round(body.durationMinutes)) : 0,
      phase: typeof body.phase === 'string' ? body.phase : 'UNKNOWN',
      url: typeof body.url === 'string' && /^https?:\/\//.test(body.url) ? body.url : '',
    });
    res.json({ followed: true, follows: listFollows(db, DEFAULT_USER_ID) });
  });

  // DELETE /api/contests/follows/:key → 取消关注
  r.delete('/follows/:key', (req, res) => {
    const removed = unfollowContest(db, DEFAULT_USER_ID, req.params.key);
    res.json({ followed: false, removed, follows: listFollows(db, DEFAULT_USER_ID) });
  });

  // GET /api/contests/follows/:key → 单场关注状态（提醒器与卡片初始化用）
  r.get('/follows/:key', (req, res) => {
    res.json({ followed: isFollowed(db, DEFAULT_USER_ID, req.params.key) });
  });

  // GET /api/contests/participated
  // 赛后复盘「我参加的」：本地提交推导 + 平台参赛记录（落库持久化，增量拉取）。
  // 读库秒出；参赛记录超过 30 分钟未更新的平台触发后台增量刷新（不影响本次响应，
  // 下次打开/刷新可见）。「刷新」按钮请走 POST /participated/refresh 强制同步拉取。
  r.get('/participated', asyncHandler(async (_req, res) => {
    // 日历走持久化缓存（SWR）：参赛记录落库了，日历也要落库 —— 否则重启后
    // 第一次请求要先等 5 个平台源的网络拉取，「读库秒出」名不副实。
    // 过期时立即用库内旧值并后台重拉（归因的是历史比赛，分钟级陈旧无影响）。
    const calendar = await calendarCache.load(db);
    const snapshot = readParticipationSnapshot(db);
    const hasStored = Object.keys(snapshot.byPlatform).length > 0;
    if (!hasStored && snapshot.stalePlatforms.length > 0) {
      // 首次使用（库内还没有任何参赛记录）：同步初始化（带单次上限），避免首次打开是空列表。
      // 先等日历后台重拉落幕再同步：同一时刻并发打洛谷会把 joinedContests 挤兑超时
      await calendarCache.settled();
      const sources = await loadParticipationSources(db, calendar, { fetchFn });
      const contests = deriveParticipatedContests(db, { calendar, sources: sources.byPlatform });
      res.json({
        contests: addRatingStatus(contests),
        sourceFailures: sources.failures,
        refreshing: refreshContestProblemSets(db, contests, fetchFn).platforms,
      });
      return;
    }
    let refreshing: PlatformId[] = [];
    if (snapshot.stalePlatforms.length > 0) {
      // kick 返回 false = 已有一轮后台刷新在跑：这批过期平台同样正在被刷新，
      // 必须照实回报——返回 refreshing=[] 会让前端撤掉「正在后台更新」提示，
      // 用户既看不到提示也不会自动拿到新数据（kick 内部有去重，不会叠加第二 burst）
      // after=settled()：参赛刷新排到日历后台重拉之后，洛谷桶内不再自己挤自己
      kickBackgroundRefresh(db, calendar, fetchFn, calendarCache.settled());
      refreshing = snapshot.stalePlatforms;
    }
    const contests = deriveParticipatedContests(db, { calendar, sources: snapshot.byPlatform });
    const problemSets = refreshContestProblemSets(db, contests, fetchFn);
    res.json({
      contests: addRatingStatus(contests),
      sourceFailures: snapshot.failures,
      refreshing: [...new Set([...refreshing, ...problemSets.platforms])],
    });
  }));

  // POST /api/contests/participated/refresh
  // 强制同步拉取参赛记录（无视 30 分钟间隔；增量游标生效——backlog 已完成的平台
  // 通常只拉第 1 页，被单次上限截断的平台继续向后补全），返回刷新后的完整列表。
  // 用户点「刷新」往往刚看到失败横幅：此刻日历后台重拉可能还在飞，先等它落幕，
  // 否则 joinedContests 又被挤兑超时，刷新按钮点了等于白点
  r.post('/participated/refresh', asyncHandler(async (_req, res) => {
    const calendar = await calendarCache.load(db);
    await calendarCache.settled();
    const sources = await loadParticipationSources(db, calendar, { force: true, fetchFn });
    const contests = deriveParticipatedContests(db, { calendar, sources: sources.byPlatform });
    res.json({
      contests: addRatingStatus(contests),
      sourceFailures: sources.failures,
      refreshing: refreshContestProblemSets(db, contests, fetchFn).platforms,
    });
  }));

  // GET /api/contests/analysis: isolated projection over reliably attributed submissions.
  // ?contestKey=codeforces:1877 → 只推导这一场（赛事中心单场弹窗）；该场不满足
  // 可靠归属（证据不足/时间窗缺失）时返回 404，前端据此展示「这场没有可分析数据」。
  r.get('/analysis', asyncHandler(async (req, res) => {
    const contestKey = typeof req.query.contestKey === 'string' ? req.query.contestKey : undefined;
    const analysis = await currentContestAnalysis(contestKey && /^[a-z]+:[\w.-]+$/.test(contestKey) ? contestKey : undefined);
    if (contestKey && analysis.contests.length === 0) {
      return res.status(404).json({ error: '这场比赛缺少可靠的赛时数据，无法生成赛时分析。' });
    }
    res.json(analysis);
  }));

  // PUT /api/contests/analysis/tags: save a user-owned tag for one contest problem.
  r.put('/analysis/tags', asyncHandler(async (req, res) => {
    const item = parseTagIdentity(req.body);
    if (!item) return res.status(400).json({ error: `标签信息无效，标签长度需为 1-${MAX_ANALYSIS_TAG_LENGTH} 个字符。` });
    const analysis = await currentContestAnalysis();
    if (!hasAnalysisProblem(analysis, item)) return res.status(404).json({ error: '这道题不属于可可靠归属的参赛题单。' });
    db.prepare(`INSERT INTO contest_analysis_tags (user_id, contest_key, platform, problem_key, tag)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, contest_key, platform, problem_key, tag) DO NOTHING`)
      .run(DEFAULT_USER_ID, item.contestKey, item.platform, item.problemKey, item.tag);
    const { usedTags } = await currentContestAnalysis();
    res.json({ tags: readProblemTags(item), usedTags: usedTags ?? [] });
  }));

  // DELETE /api/contests/analysis/tags: remove only the selected contest-scoped tag.
  r.delete('/analysis/tags', asyncHandler(async (req, res) => {
    const item = parseTagIdentity(req.body);
    if (!item) return res.status(400).json({ error: `标签信息无效，标签长度需为 1-${MAX_ANALYSIS_TAG_LENGTH} 个字符。` });
    db.prepare(`DELETE FROM contest_analysis_tags
      WHERE user_id = ? AND contest_key = ? AND platform = ? AND problem_key = ? AND tag = ?`)
      .run(DEFAULT_USER_ID, item.contestKey, item.platform, item.problemKey, item.tag);
    const { usedTags } = await currentContestAnalysis();
    res.json({ tags: readProblemTags(item), usedTags: usedTags ?? [] });
  }));

  return r;
}
