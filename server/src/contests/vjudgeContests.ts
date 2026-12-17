/**
 * VJudge 赛事数据源（vjudge.net）。
 *
 * 2026-12-17 实测：赛事列表页是 SPA，数据来自 DataTables 风格的公开接口
 * `GET /contest/data?draw=1&start=0&length=100&category=all&running={1|2|3}&sortCol=4&sortDir=desc`
 * （匿名 200，`Accept: application/json`）。`running` 是站内筛选值：
 * 1 = scheduled（即将开始）、2 = running（进行中）、3 = ended（已结束）。
 *
 * 响应 `{ data: [[contestId, title, type, beginMs, endMs, openness, contestants, manager, groupName, groupShortName, isFav, avatar], ...] }`。
 * - 时间列是毫秒 epoch；
 * - `contestOpenness`：0 = 公开，1 = 受保护，2 = 私有 —— 赛事中心只展示公开场次
 *   （私有/受保护是别人班级或小队的训练赛，公开列表里也不该出现）；
 * - 每种查询最多返回 100 行（服务端 length 上限）；按 `sortCol=4`（date 列）倒序，
 *   ended 这一页就是最近结束的一批；
 * - 标题里带 HTML 实体（如 `&#34;`），解析时要解码。
 */
import type { ContestInfo } from '../../../shared/src/index.ts';

const VJUDGE_DATA = 'https://vjudge.net/contest/data';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PAGE_SIZE = 100;
const CACHE_MS = 60 * 60 * 1000;

/** 站内 running 筛选值：1 未开始 / 2 进行中 / 3 已结束 */
const VJUDGE_STATUSES = [1, 2, 3] as const;

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

/** 比赛名 → 展示分类（粗分类，认不出落「比赛」） */
export function classifyVjudgeContest(name: string): string {
  const n = name.toLowerCase();
  if (n.includes('ccpc')) return 'CCPC';
  if (n.includes('icpc')) return 'ICPC';
  if (n.includes('周赛') || n.includes('weekly')) return '周赛';
  return '比赛';
}

/**
 * 一行 `/contest/data` 的 data[] → ContestInfo（不是数组 / 缺字段 / 非公开 → null）。
 *
 * 列位：0 contestId、1 title、2 type、3 beginMs、4 endMs、5 contestOpenness。
 */
export function toVjudgeContest(row: unknown): ContestInfo | null {
  if (!Array.isArray(row)) return null;
  const id = String(row[0] ?? '').trim();
  if (!/^\d+$/.test(id)) return null;
  if (Number(row[5]) !== 0) return null; // 只纳入公开场次（1 受保护 / 2 私有）
  const begin = Number(row[3]);
  const end = Number(row[4]);
  const name = decodeHtmlEntities(String(row[1] ?? '')).trim();
  if (name === '') return null;
  const durationMinutes = Number.isFinite(begin) && Number.isFinite(end) && end > begin
    ? Math.round((end - begin) / 60_000)
    : 0;
  return {
    id: `vj-${id}`,
    platform: 'vjudge',
    name,
    category: classifyVjudgeContest(name),
    startTimeIso: Number.isFinite(begin) && begin > 0 ? new Date(begin).toISOString() : null,
    durationMinutes,
    phase: 'UNKNOWN', // 阶段由聚合器按开始时间 + 时长统一推导（见 contestPhase）
    url: `https://vjudge.net/contest/${id}`,
  };
}

/** 解析 `/contest/data` 响应；不是预期结构（接口变化 / 风控页）返回 null（调用方抛错降级）。 */
export function parseVjudgeContestData(body: unknown): ContestInfo[] | null {
  if (!body || typeof body !== 'object') return null;
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) return null;
  const out: ContestInfo[] = [];
  for (const row of data) {
    const c = toVjudgeContest(row);
    if (c) out.push(c);
  }
  return out;
}

let cache: { at: number; contests: ContestInfo[] } | null = null;

export async function fetchVjudgeContests(fetchFn: typeof fetch = fetch, force = false): Promise<ContestInfo[]> {
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache.contests;
  const seen = new Set<string>();
  const contests: ContestInfo[] = [];
  for (const status of VJUDGE_STATUSES) {
    const url =
      `${VJUDGE_DATA}?draw=1&start=0&length=${PAGE_SIZE}&category=all&running=${status}` +
      '&title=&owner=&sortCol=4&sortDir=desc';
    const res = await fetchFn(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'application/json',
        Referer: 'https://vjudge.net/contest',
        'X-Requested-With': 'XMLHttpRequest',
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`VJudge 赛事接口 HTTP ${res.status}`);
    const body = (await res.json().catch(() => null)) as unknown;
    const parsed = parseVjudgeContestData(body);
    if (parsed === null) throw new Error('VJudge 赛事接口返回非 JSON（接口变化）');
    for (const c of parsed) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      contests.push(c);
    }
  }
  cache = { at: Date.now(), contests };
  return contests;
}
