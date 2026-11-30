import type { ContestInfo } from '../../../shared/src/index.ts';
import { classifyDaimayuanContest, parseHydroContestPage, type HydroContestSite } from './hydroContest.ts';

/**
 * 代码源赛事数据源（bs.daimayuan.top，Hydro OJ；匿名可访问，无需登录）。
 * GET /contest?page={n} + `Accept: application/json` 与 DashOJ 同一结构（见 hydroContest.ts）。
 * 2026-11-30 实测：`tpcount: 5`，首页含「代码源挑战赛 Round 86」等未来排期与近期结束场次，
 * `beginAt/endAt` 为 ISO8601 UTC，`rated` 标明是否计分，`/contest/{docId}` 可访问。
 * 取前两页（未来排期 + 近期结束），进程内缓存 60 分钟；失败由聚合器降级跳过。
 */

const BASE = 'https://bs.daimayuan.top';
const PAGES = 2;
const PAGE_DELAY_MS = 400;

const SITE: HydroContestSite = {
  platform: 'daimayuan',
  idPrefix: 'dmy',
  urlBase: `${BASE}/contest`,
  classify: classifyDaimayuanContest,
};

let cache: { at: number; contests: ContestInfo[] } | null = null;
const CACHE_MS = 60 * 60 * 1000;

export async function fetchDaimayuanContests(fetchFn: typeof fetch = fetch, force = false): Promise<ContestInfo[]> {
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache.contests;
  const seen = new Set<string>();
  const contests: ContestInfo[] = [];
  for (let page = 1; page <= PAGES; page += 1) {
    const res = await fetchFn(`${BASE}/contest?page=${page}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        Accept: 'application/json',
        Referer: `${BASE}/contest`,
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`代码源赛事接口 HTTP ${res.status}`);
    const body = (await res.json().catch(() => null)) as unknown;
    const parsed = parseHydroContestPage(body, SITE);
    if (parsed === null) throw new Error('代码源赛事接口返回非 JSON（接口变化 / 需要登录）');
    if (parsed.length === 0) break;
    for (const c of parsed) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      contests.push(c);
    }
    // 站点自报总页数：翻到末尾即停，不为凑满 PAGES 多打一次
    const tpcount = typeof (body as { tpcount?: unknown }).tpcount === 'number' ? (body as { tpcount: number }).tpcount : null;
    if (tpcount !== null && page >= tpcount) break;
    if (page < PAGES) await new Promise((r) => setTimeout(r, PAGE_DELAY_MS));
  }
  cache = { at: Date.now(), contests };
  return contests;
}
