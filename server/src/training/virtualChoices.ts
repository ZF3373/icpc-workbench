/**
 * 虚拟参赛候选：先补拉最近缺失的官方题单，再交给训练引擎筛选。
 *
 * 这是 `/api/training/virtual` 与功能插件 `ctx.services.training.virtualChoices()` 的
 * 共用实现 —— 两个入口必须给出同一份候选，否则「页面选中的场次」会和旧入口不一致。
 */
import type { ContestInfo } from '../../../shared/src/index.ts';
import type { Db } from '../db/index.ts';
import { cfContestProblems } from '../contests/cfProblemset.ts';
import { fetchContestProblemSet } from '../contests/participationSources.ts';
import { readContestProblemSet } from '../contests/problemSetCache.ts';
import { virtualChoices, timedContestId } from './contestSelection.ts';

export async function loadVirtualChoices(db: Db, calendar: ContestInfo[]) {
  const ended = calendar
    .filter((contest) => contest.startTimeIso && Date.parse(contest.startTimeIso) + contest.durationMinutes * 60_000 < Date.now())
    .sort((a, b) => b.startTimeIso!.localeCompare(a.startTimeIso!));
  const latestCf = ended.find((contest) => contest.platform === 'codeforces');
  const missing = (platform: 'atcoder' | 'nowcoder' | 'luogu') => ended
    .filter((contest) => contest.platform === platform && readContestProblemSet(db, contest.platform, timedContestId(contest)) === null)
    .slice(0, 2);
  const atcoder = missing('atcoder');
  const nowcoder = missing('nowcoder');
  const luogu = missing('luogu');
  await Promise.allSettled([
    ...(latestCf ? [cfContestProblems(db, timedContestId(latestCf))] : []),
    ...atcoder.map((contest) => fetchContestProblemSet(db, contest.platform, timedContestId(contest))),
    ...nowcoder.map((contest) => fetchContestProblemSet(db, contest.platform, timedContestId(contest))),
    ...luogu.map((contest) => fetchContestProblemSet(db, contest.platform, timedContestId(contest))),
  ]);
  return virtualChoices(db, calendar);
}
