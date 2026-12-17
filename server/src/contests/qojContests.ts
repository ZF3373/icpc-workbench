/**
 * QOJ 赛事数据源（qoj.ac）。
 *
 * 2026-12-17 实测：`GET https://qoj.ac/contests` 是服务端渲染的完整赛事页，分
 * 「Current or upcoming contests」与「Ended contests」两段。每行形如：
 *
 *   <tr class=table-default>
 *     <td><a href="/contest/5607">比赛名</a>…</td>
 *     <td><a href="…"><time class="uoj-time" datetime="2026-12-24T12:00:00+08:00">…</time></a></td>
 *     <td>360 hours</td><td>?</td>
 *   </tr>
 *
 * - 只有带 `<time datetime>` 的行有排期（久远的 Ended 行时间为 `-`，不参与日程，跳过）；
 * - 时长文本是英文 `4 hours` / `2 hours 30 minutes`；
 * - 页面体积约 740KB、约 4500 行，但带时间的只有几十场；
 * - qoj.ac 前置 Cloudflare：HTTP/2 请求恒被挑战，必须走 HTTP/1.1 传输层
 *   （官方插件入口用 common/qojTransport.ts 的 qojTransportFetch）——本模块只做解析与取数，
 *   所以 fetchFn 由调用方传入。
 */
import type { ContestInfo } from '../../../shared/src/index.ts';

const QOJ_BASE = 'https://qoj.ac';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CACHE_MS = 60 * 60 * 1000;

function decodeEntities(text: string): string {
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

function plainText(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/** 比赛名 → 展示分类（按 QOJ 常见来源归类，认不出的落「比赛」） */
export function classifyQojContest(name: string): string {
  const n = name.toLowerCase();
  if (n.includes('universal cup')) return 'Universal Cup';
  if (n.includes('ccpc')) return 'CCPC';
  if (n.includes('icpc')) return 'ICPC';
  if (n.includes('noi')) return 'NOI';
  if (n.includes('ioi')) return 'IOI';
  if (n.includes('qoj beta')) return 'QOJ Round';
  return '比赛';
}

/** `4 hours` / `2 hours 30 minutes` 这类英文时长文本 → 分钟（解析不了返回 0） */
export function parseQojDurationMinutes(text: string): number {
  const s = text.trim();
  if (s === '') return 0;
  const hours = /(\d+)\s*(?:hours?|hrs?)/i.exec(s);
  const minutes = /(\d+)\s*(?:minutes?|mins?)/i.exec(s);
  return Number(hours?.[1] ?? 0) * 60 + Number(minutes?.[1] ?? 0);
}

/**
 * QOJ `/contests` 页面 → ContestInfo[]。
 *
 * 只认带 `<time datetime>` 的赛事行（无排期的历史行无法按时间分档）；
 * 同一 contest id 的重复行（页面偶有别名/多版本）只取第一条。
 * 返回空数组 = 页面里没有可排期赛事（由调用方决定是否视为异常）。
 */
export function parseQojContestsPage(html: string): ContestInfo[] {
  const contests: ContestInfo[] = [];
  const seen = new Set<string>();
  const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let m: RegExpExecArray | null;
  while ((m = rowRe.exec(html)) !== null) {
    const row = m[1]!;
    const link = /<a[^>]*href="\/contest\/(\d+)(?:\?[^"]*)?"[^>]*>([\s\S]*?)<\/a>/i.exec(row);
    if (!link) continue;
    const datetime = /<time[^>]*\bdatetime="([^"]+)"/i.exec(row)?.[1];
    if (!datetime) continue;
    const startMs = Date.parse(datetime);
    if (!Number.isFinite(startMs)) continue;
    const id = link[1]!;
    if (seen.has(id)) continue;
    const name = plainText(link[2]!);
    if (name === '') continue;
    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => plainText(c[1]!));
    seen.add(id);
    contests.push({
      id: `qoj-${id}`,
      platform: 'qoj',
      name,
      category: classifyQojContest(name),
      startTimeIso: new Date(startMs).toISOString(),
      durationMinutes: parseQojDurationMinutes(cells[2] ?? ''),
      phase: 'UNKNOWN', // 阶段由聚合器按开始时间 + 时长统一推导（见 contestPhase）
      url: `${QOJ_BASE}/contest/${id}`,
    });
  }
  return contests;
}

let cache: { at: number; contests: ContestInfo[] } | null = null;

export async function fetchQojContests(fetchFn: typeof fetch = fetch, force = false): Promise<ContestInfo[]> {
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache.contests;
  const res = await fetchFn(`${QOJ_BASE}/contests`, {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml',
      Referer: `${QOJ_BASE}/contests`,
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`QOJ 赛事页 HTTP ${res.status}`);
  const html = await res.text();
  const contests = parseQojContestsPage(html);
  if (contests.length === 0) throw new Error('QOJ 赛事页未解析到赛事（页面结构变化或被挑战页拦截）');
  cache = { at: Date.now(), contests };
  return contests;
}
