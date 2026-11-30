import type { ContestInfo } from '../../../shared/src/index.ts';

/** LeetCode：按场次 slug / 标题归类（周赛 / 双周赛 / 其他）；双周赛先判——「双周赛」标题含「周赛」子串 */
export function classifyLeetcodeContest(titleSlug: string, title: string): string {
  const s = titleSlug.toLowerCase();
  const n = title.toLowerCase();
  if (s.startsWith('biweekly') || n.includes('双周赛')) return '双周赛';
  if (s.startsWith('weekly') || n.includes('周赛')) return '周赛';
  return '比赛';
}

/**
 * LeetCode（leetcode.cn）赛事数据源：GraphQL `contestHistory(pageNum: N)`（匿名可访问）。
 *
 * 2026-11-30 实测：该查询返回按 startTime **倒序**的完整场次列表（totalNum 656），
 * 且**包含已排期的未来场次**（最新一条是当日开赛的第 530 场周赛），
 * 字段 `{ title, titleSlug, startTime(秒), duration(秒), originStartTime }`。
 * 因此这里不需要单独的 upcoming 查询：取前两页（约 40 场）即覆盖「未来排期 + 近期结束」。
 *
 * 注意：`contestHistory` 不接受 page/limit/numPerPage 参数（实测 GraphQL 400），
 * 只认 `pageNum`；每页条数由服务端固定。接口变化时由聚合器降级跳过。
 */

const GRAPHQL = 'https://leetcode.cn/graphql';
const QUERY = `query { contestHistory(pageNum: %d) { totalNum contests { title titleSlug startTime duration originStartTime } } }`;
const PAGES = 2;
const PAGE_DELAY_MS = 800;

interface LcContestNode {
  title?: string;
  titleSlug?: string;
  startTime?: number;
  duration?: number;
  originStartTime?: number | null;
}

export function toLeetcodeContest(c: LcContestNode): ContestInfo | null {
  const slug = typeof c.titleSlug === 'string' ? c.titleSlug.trim() : '';
  if (!slug) return null;
  // 以 originStartTime 为准（比赛被改期时 startTime 是原定时间，originStartTime 是实际时间）；
  // 缺失时回退 startTime。两者都是 unix 秒。
  const startSec = typeof c.originStartTime === 'number' && c.originStartTime > 0 ? c.originStartTime : c.startTime;
  const startMs = typeof startSec === 'number' && startSec > 0 ? startSec * 1000 : NaN;
  return {
    id: `lc-${slug}`,
    platform: 'leetcode',
    name: (c.title ?? '').trim() || slug,
    category: classifyLeetcodeContest(slug, c.title ?? ''),
    startTimeIso: Number.isFinite(startMs) ? new Date(startMs).toISOString() : null,
    durationMinutes: typeof c.duration === 'number' && c.duration > 0 ? Math.round(c.duration / 60) : 0,
    phase: 'UNKNOWN', // 阶段由聚合器按开始时间 + 时长统一推导（见 contestPhase）
    url: `https://leetcode.cn/contest/${slug}`,
  };
}

/** 解析一页 GraphQL 响应；结构不符返回 null（调用方据此抛错降级） */
export function parseLeetcodeContestPage(body: unknown): ContestInfo[] | null {
  if (!body || typeof body !== 'object') return null;
  const node = (body as { data?: { contestHistory?: { contests?: unknown } }; errors?: unknown }).data?.contestHistory;
  if (!node || !Array.isArray(node.contests)) return null;
  const out: ContestInfo[] = [];
  for (const raw of node.contests) {
    const c = toLeetcodeContest(raw as LcContestNode);
    if (c) out.push(c);
  }
  return out;
}

let cache: { at: number; contests: ContestInfo[] } | null = null;
const CACHE_MS = 60 * 60 * 1000;

export async function fetchLeetcodeContests(fetchFn: typeof fetch = fetch, force = false): Promise<ContestInfo[]> {
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache.contests;
  const seen = new Set<string>();
  const contests: ContestInfo[] = [];
  for (let page = 1; page <= PAGES; page += 1) {
    const res = await fetchFn(GRAPHQL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Referer: 'https://leetcode.cn/contest/',
        Origin: 'https://leetcode.cn',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
      body: JSON.stringify({ query: QUERY.replace('%d', String(page)), variables: {} }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`LeetCode 赛事接口 HTTP ${res.status}`);
    const body = (await res.json().catch(() => null)) as unknown;
    const parsed = parseLeetcodeContestPage(body);
    if (parsed === null) {
      const msg = (body as { errors?: Array<{ message?: string }> } | null)?.errors?.[0]?.message;
      throw new Error(`LeetCode 赛事接口响应异常${msg ? `：${msg}` : '（接口变化）'}`);
    }
    if (parsed.length === 0) break;
    for (const c of parsed) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      contests.push(c);
    }
    if (page < PAGES) await new Promise((r) => setTimeout(r, PAGE_DELAY_MS));
  }
  cache = { at: Date.now(), contests };
  return contests;
}
