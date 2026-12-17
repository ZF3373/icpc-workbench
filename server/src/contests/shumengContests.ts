/**
 * 曙梦 OJ（oj.shumeng.tech，Hydro 系）赛事数据源。
 *
 * 与代码源 / DashOJ 同为 Hydro，`GET /contest?page=N` + `Accept: application/json` 的
 * `{ page, tpcount, tdocs: [...] }` 结构与 hydroContest.ts 的共享解析一致；差异只有：
 * **曙梦的 /contest 需登录**（游客访问会被 302 到 /login，JSON 模式下回 `{"url":"/login?..."}`）。
 * 所以这里只在调用方给了已保存的 `cookie.shumeng`（平台级影子值）时才拉取，没配置就返回空表
 * （不报失败——用户没登录并不是故障）。
 */
import type { ContestInfo } from '../../../shared/src/index.ts';
import { parseHydroContestPage, type HydroContestSite } from './hydroContest.ts';

const BASE = 'https://oj.shumeng.tech';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CACHE_MS = 60 * 60 * 1000;

/** 曙梦赛事标题 → 分类（周赛 / 月赛 / 挑战赛 / ICPC 等，认不出落「比赛」） */
export function classifyShumengContest(name: string): string {
  const n = name.toLowerCase();
  if (n.includes('挑战赛')) return '挑战赛';
  if (n.includes('周赛')) return '周赛';
  if (n.includes('月赛')) return '月赛';
  if (n.includes('icpc')) return 'ICPC';
  if (n.includes('ccpc')) return 'CCPC';
  if (n.includes('练习') || n.includes('训练')) return '训练赛';
  return '比赛';
}

const SITE: HydroContestSite = {
  platform: 'shumeng',
  idPrefix: 'shumeng',
  urlBase: `${BASE}/contest`,
  classify: classifyShumengContest,
};

let cache: { at: number; contests: ContestInfo[] } | null = null;

export async function fetchShumengContests(
  fetchFn: typeof fetch = fetch,
  force = false,
  cookie = '',
): Promise<ContestInfo[]> {
  if (!cookie.trim()) return [];
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache.contests;
  const seen = new Set<string>();
  const contests: ContestInfo[] = [];
  for (let page = 1; page <= 2; page += 1) {
    const res = await fetchFn(`${BASE}/contest?page=${page}`, {
      headers: {
        'User-Agent': UA,
        Accept: 'application/json',
        Cookie: cookie,
        Referer: `${BASE}/contest`,
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`曙梦赛事接口 HTTP ${res.status}`);
    const body = (await res.json().catch(() => null)) as unknown;
    if (body && typeof body === 'object' && typeof (body as { url?: unknown }).url === 'string') {
      throw new Error('曙梦赛事需要登录：请先在设置页配置曙梦 OJ 的 Cookie');
    }
    const parsed = parseHydroContestPage(body, SITE);
    if (parsed === null) throw new Error('曙梦赛事接口返回非 JSON（接口变化 / 需要登录）');
    if (parsed.length === 0) break;
    for (const c of parsed) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      contests.push(c);
    }
    const tpcount = typeof (body as { tpcount?: unknown }).tpcount === 'number' ? (body as { tpcount: number }).tpcount : null;
    if (tpcount !== null && page >= tpcount) break;
  }
  cache = { at: Date.now(), contests };
  return contests;
}
