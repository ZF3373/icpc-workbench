/**
 * 赛事中心「官方赛事」数据源：ICPC 官方赛历 + ICPC 北京总部公告。
 *
 * 两个来源都是 2026-12-17 实测的公开入口：
 * - ICPC 官方赛历：icpc.global 的 Regional Finder 由公开 JSON API 驱动
 *   （/api/contest/public/AEC → contests-under/<id>），无登录、无鉴权。
 *   注意：xcpc.link 上推荐的 /regionals/upcoming 已失效（2026-12-17 实测只渲染 Help Center 空壳），
 *   现行为 /regionals/regionals → /regionals/finder/AEC。
 * - ICPC 北京总部：icpc.pku.edu.cn 的 tzgg / ssxx / xwdt 三个服务端 HTML 列表页。
 *
 * 本模块只做「只读公开数据 + 原链接」，不登录、不抓正文；单源失败按 failures 上报，不影响其他源。
 */
import type {
  OfficialBoardResponse,
  OfficialContestItem,
  OfficialNoticeItem,
  OfficialNoticeKind,
} from '../../../shared/src/officialContests.ts';
import { OFFICIAL_LINKS } from '../../../shared/src/officialContests.ts';

const ICPC_API_BASE = 'https://icpc.global/api/contest/public';
const ICPC_SEASON = 'AEC';
const ICPC_SITE = 'https://icpc.global';
const ICPC_FINDER = 'https://icpc.global/regionals/finder';
const PKU_BASE = 'https://icpc.pku.edu.cn/';

interface IcpcSeasonInfo {
  id: number;
  name: string;
  icpcYear: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function dateStr(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
  return m ? m[1] : null;
}

function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 解析 /api/contest/public/AEC 的赛季信息（形状不合法 → null） */
export function parseIcpcSeason(raw: unknown): IcpcSeasonInfo | null {
  const row = asRecord(raw);
  if (!row) return null;
  const id = numOrNull(row.id);
  const icpcYear = numOrNull(row.icpcYear);
  const name = str(row.name);
  if (id === null || icpcYear === null || !name) return null;
  return { id, name, icpcYear };
}

/** 解析 /api/contest/public/contests-under/<id> 的赛事数组 → OfficialContestItem[]。坏行跳过，不编造。 */
export function parseIcpcContests(raw: unknown, icpcYear: number | null): OfficialContestItem[] {
  if (!Array.isArray(raw)) return [];
  const out: OfficialContestItem[] = [];
  for (const item of raw) {
    const row = asRecord(item);
    if (!row) continue;
    const id = numOrNull(row.id);
    const name = str(row.contest);
    if (id === null || !name) continue;
    // contests-under/9602 实测混入了少数美国赛区条目（Oklahoma / Texas-Mexico 等）。
    // 官方赛事区只展示 Asia East 口径：ICPC Asia / ICPC China 系列；其余不猜，直接跳过。
    if (!/ICPC\s+(Asia|China)/i.test(name)) continue;
    const abbreviation = str(row.abbreviation) ?? '';
    const date = dateStr(row.date);
    const year = icpcYear ?? (date ? Number(date.slice(0, 4)) : null);
    const url = abbreviation && year
      ? ICPC_FINDER + '/' + encodeURIComponent(abbreviation) + '-' + year
      : ICPC_SITE + '/regionals/regionals';
    out.push({
      id: 'icpc-' + id,
      name,
      date,
      registrationStart: dateStr(row.registrationStart),
      registrationEnd: dateStr(row.registrationEnd),
      regActive: row.regActive === true,
      capacity: numOrNull(row.capacity),
      registered: numOrNull(row.registered),
      abbreviation,
      url,
    });
  }
  return out.sort((a, b) => (a.date ?? '9999').localeCompare(b.date ?? '9999') || a.id.localeCompare(b.id));
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/**
 * 解析 icpc.pku.edu.cn 的列表页（tzgg / ssxx / xwdt）。
 * 实测结构：<li><a href="xxx.htm">标题<span class="s-dt">[2026-12-09]</span></a></li>
 * 只接受带 [YYYY-MM-DD] 日期的条目（导航链接天然被跳过）。
 */
export function parsePkuList(html: string, kind: OfficialNoticeKind, pageUrl: string): OfficialNoticeItem[] {
  const out: OfficialNoticeItem[] = [];
  const re = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const innerText = decodeEntities(m[2].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim());
    const dm = /\[(\d{4}-\d{2}-\d{2})\]\s*$/.exec(innerText);
    if (!dm) continue;
    const title = innerText.replace(/\[(\d{4}-\d{2}-\d{2})\]\s*$/, '').trim();
    if (!title) continue;
    let url: string;
    try {
      url = new URL(m[1], pageUrl).toString();
    } catch {
      continue;
    }
    if (!url.startsWith('https://icpc.pku.edu.cn/')) continue;
    const file = url.split('/').pop()?.replace(/\.htm.*$/i, '').replace(/[^a-z0-9-]/gi, '').slice(0, 40) ?? '';
    out.push({ id: 'pku-' + kind + '-' + (file || String(out.length)), title, date: dm[1], url, kind });
  }
  out.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || a.id.localeCompare(b.id));
  return out;
}

async function fetchJson(fetchFn: typeof fetch, url: string): Promise<unknown> {
  const response = await fetchFn(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.json();
}

export interface FetchIcpcResult {
  seasonName: string | null;
  icpcYear: number | null;
  contests: OfficialContestItem[];
}

/** 拉 ICPC Asia East 官方赛历（两个接口：赛季信息 → contests-under）。任一环失败抛错（调用方记 failures）。 */
export async function fetchIcpcOfficial(fetchFn: typeof fetch): Promise<FetchIcpcResult> {
  const season = parseIcpcSeason(await fetchJson(fetchFn, ICPC_API_BASE + '/' + ICPC_SEASON));
  if (!season) throw new Error('赛季信息为空或格式不符');
  const rows = await fetchJson(fetchFn, ICPC_API_BASE + '/contests-under/' + season.id);
  return { seasonName: season.name, icpcYear: season.icpcYear, contests: parseIcpcContests(rows, season.icpcYear) };
}

export interface FetchPkuResult {
  notices: OfficialNoticeItem[];
  failures: string[];
}

const PKU_PAGES: Array<{ path: string; kind: OfficialNoticeKind; label: string }> = [
  { path: 'tzgg/index.htm', kind: 'notice', label: '通知公告' },
  { path: 'ssxx/index.htm', kind: 'event', label: '赛事信息' },
  { path: 'xwdt/index.htm', kind: 'news', label: '新闻动态' },
];

/** 拉 ICPC 北京总部三个列表页；单页失败计入 failures，其余页照常返回。 */
export async function fetchPkuNotices(fetchFn: typeof fetch): Promise<FetchPkuResult> {
  const notices: OfficialNoticeItem[] = [];
  const failures: string[] = [];
  const results = await Promise.allSettled(PKU_PAGES.map(async (page) => {
    const url = PKU_BASE + page.path;
    const response = await fetchFn(url, { headers: { accept: 'text/html' }, signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const html = await response.text();
    return parsePkuList(html, page.kind, url);
  }));
  results.forEach((result, index) => {
    const page = PKU_PAGES[index]!;
    if (result.status === 'fulfilled') notices.push(...result.value);
    else failures.push('ICPC 北京总部 ' + page.label + '：' + ((result.reason as Error).message || String(result.reason)));
  });
  notices.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || a.url.localeCompare(b.url));
  return { notices, failures };
}

/** 真实抓取（无缓存）：两个源并发，失败都写进 failures，数据照常返回能拿到的部分。 */
export async function fetchOfficialBoard(fetchFn: typeof fetch = fetch): Promise<OfficialBoardResponse> {
  const [icpc, pku] = await Promise.allSettled([fetchIcpcOfficial(fetchFn), fetchPkuNotices(fetchFn)]);
  const failures: string[] = [];
  let seasonName: string | null = null;
  let icpcYear: number | null = null;
  let contests: OfficialContestItem[] = [];
  if (icpc.status === 'fulfilled') {
    seasonName = icpc.value.seasonName;
    icpcYear = icpc.value.icpcYear;
    contests = icpc.value.contests;
  } else {
    failures.push('ICPC 官方赛历：' + ((icpc.reason as Error).message || String(icpc.reason)));
  }
  let notices: OfficialNoticeItem[] = [];
  if (pku.status === 'fulfilled') {
    notices = pku.value.notices;
    failures.push(...pku.value.failures);
  } else {
    failures.push('ICPC 北京总部：' + ((pku.reason as Error).message || String(pku.reason)));
  }
  return {
    fetchedAt: new Date().toISOString(),
    seasonName,
    icpcYear,
    contests,
    notices,
    links: [...OFFICIAL_LINKS],
    failures,
  };
}

/** 进程内缓存：官方数据变化慢（活动按天），30 分钟即可；显式 refresh 直接重拉。 */
const CACHE_TTL_MS = 30 * 60_000;
let boardCache: { at: number; value: OfficialBoardResponse } | null = null;
let boardInflight: Promise<OfficialBoardResponse> | null = null;

export async function loadOfficialBoard(
  fetchFn: typeof fetch = fetch,
  force = false,
): Promise<OfficialBoardResponse> {
  if (!force && boardCache && Date.now() - boardCache.at < CACHE_TTL_MS) return boardCache.value;
  if (boardInflight) return boardInflight;
  boardInflight = fetchOfficialBoard(fetchFn)
    .then((value) => {
      boardCache = { at: Date.now(), value };
      return value;
    })
    .finally(() => { boardInflight = null; });
  return boardInflight;
}

export function clearOfficialBoardCache(): void {
  boardCache = null;
  boardInflight = null;
}
