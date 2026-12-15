import { setTimeout } from 'node:timers/promises';
import type { SolveSample } from '../src/training/solveModel.ts';

type Problem = { contestId?: number; index: string; rating?: number; tags?: string[] };
type Results = { type?: string; points?: number; bestSubmissionTimeSeconds?: number };
type Standings = { contest: { type: string; phase: string; startTimeSeconds: number }; problems: Problem[];
  rows: Array<{ party: { participantType: string; members: Array<{ handle: string }> }; problemResults: Results[] }> };
type RatingChange = { handle: string; oldRating: number };

export async function collectCodeforcesSamples(contests: string[], onProgress?: (progress: { current: number; total: number; contest: string; samples: number }) => void): Promise<SolveSample[]> {
  const ids = [...new Set(contests)];
  if (ids.length < 10 || ids.length > 80 || ids.some(id => !/^[1-9]\d{0,5}$/.test(id))) {
    throw new Error('请输入 10–80 个已结束的 Codeforces 正式赛事编号');
  }
  let last = 0;
  async function api<T>(method: string, contest?: string): Promise<T> {
    const suffix = contest === undefined ? '' : '?contestId=' + contest;
    for (let attempt = 0; ; attempt++) {
      await setTimeout(Math.max(0, last + (attempt ? 4000 * attempt : 2100) - Date.now()));
      last = Date.now();
      try {
        const response = await fetch('https://codeforces.com/api/' + method + suffix, {
          signal: AbortSignal.timeout(55_000), headers: { 'User-Agent': 'ICPC Workbench public contest evaluation' },
        });
        if (!response.ok) {
          const error = new Error(method + ' HTTP ' + response.status);
          if (response.status === 400 || response.status === 404) throw Object.assign(error, { terminal: true });
          throw error;
        }
        const body = await response.json() as { status: string; result: T; comment?: string };
        if (body.status !== 'OK') throw Object.assign(new Error(method + ' ' + (body.comment ?? body.status)), { terminal: true });
        return body.result;
      } catch (error) {
        if (attempt >= 2 || (error as { terminal?: boolean }).terminal) throw error;
        console.warn(method + ' ' + (contest ?? '') + ' 重试：' + String(error));
      }
    }
  }

  const bank = await api<{ problems: Problem[] }>('problemset.problems');
  const index = new Map(bank.problems.map(p => [p.contestId + ':' + p.index, p]));
  const samples: SolveSample[] = [];
  for (const [contestIndex, contest] of ids.entries()) {
    try {
      const standings = await api<Standings>('contest.standings', contest);
      if (!['CF', 'ICPC'].includes(standings.contest.type) || standings.contest.phase !== 'FINISHED' || !(standings.contest.startTimeSeconds > 0)) {
        console.warn(contest + ' 跳过：缺少已结算的 Codeforces 正式赛榜单');
        continue;
      }
      const ratings = new Map((await api<RatingChange[]>('contest.ratingChanges', contest)).map(r => [r.handle.toLowerCase(), r.oldRating]));
      const official = standings.rows.filter(row => row.party.participantType === 'CONTESTANT' && row.party.members.length === 1
        && row.problemResults.length === standings.problems.length && (ratings.get(row.party.members[0].handle.toLowerCase()) ?? 0) >= 800);
      const stride = Math.max(1, Math.ceil(official.length / 150));
      for (let i = 0; i < official.length; i += stride) {
        const row = official[i];
        const rating = ratings.get(row.party.members[0].handle.toLowerCase())!;
        for (const [position, p] of standings.problems.entries()) {
          const result = row.problemResults[position];
          const meta = index.get(contest + ':' + p.index) ?? p;
          if (result?.type !== 'FINAL' || typeof meta.rating !== 'number' || typeof result.points !== 'number') continue;
          samples.push({ contest, start: standings.contest.startTimeSeconds, rating, difficulty: meta.rating,
            position: position + 1, tags: meta.tags ?? [], accepted: (result.bestSubmissionTimeSeconds ?? 0) > 0 && result.points > 0 });
        }
      }
      console.log('已处理比赛 ' + contest + ' · 累计样本 ' + samples.length);
    } catch (error) {
      console.warn(contest + ' 跳过：' + (error as Error).message);
    }
    onProgress?.({ current: contestIndex + 1, total: ids.length, contest, samples: samples.length });
  }
  return samples;
}
