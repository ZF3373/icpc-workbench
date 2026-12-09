import type { NormalizedSubmission, Verdict } from '../../../shared/src/index.ts';
import { asHttpClient, type HttpInit } from './http.ts';
import { pagedFetch } from './pagination.ts';
import { recordsJson, recordTime } from './remoteRecords.ts';
import { SyncError, type PlatformAdapter } from './types.ts';
import { vjudgeIdentity, vjudgeProblemUrl } from './vjudgeIdentity.ts';
import { agentAlive, fetchPageViaAgent } from './qojAgent.ts';

interface Row {
  runId: number; time: number; oj: string; probNum: string; status: string;
  processing: boolean; userName: string; language?: string; contestId?: number;
}
const VERDICTS: Record<string, Verdict> = {
  Accepted: 'AC', 'Wrong Answer': 'WA', 'Time Limit Exceeded': 'TLE',
  'Memory Limit Exceeded': 'MLE', 'Runtime Error': 'RE', 'Compilation Error': 'CE',
  'Compile Error': 'CE', 'Presentation Error': 'WA', 'Output Limit Exceeded': 'RE',
};

function verdictOf(status: string): Verdict | undefined {
  if (VERDICTS[status]) return VERDICTS[status];
  // Several remote judges append "on test N" and use different capitalization.
  const lower = status?.toLowerCase();
  return Object.entries(VERDICTS).find(([name]) => lower === name.toLowerCase() || lower?.startsWith(`${name.toLowerCase()} on `))?.[1];
}

export function vjudgeHandle(handle: string): string {
  const value = handle.trim();
  if (/^[\w-]+$/.test(value)) return value;
  try {
    const url = new URL(value);
    const match = /^\/user\/([\w-]+)\/?$/.exec(url.pathname);
    if (url.protocol === 'https:' && url.hostname === 'vjudge.net' && match) return match[1];
  } catch { /* Invalid profile. */ }
  throw new SyncError('schema_changed', 'VJudge 需要用户名或个人主页链接');
}

/**
 * 记录接口抓取通道。生产环境注入 WebView 同源代理（qojAgent.ts）：vjudge.net 前置的
 * Cloudflare 按 TLS 指纹拦截非浏览器客户端——Node（OpenSSL）直连即便带浏览器 UA / 完整
 * 头部 / 强制 HTTP/1.1 也恒定 403 挑战（2026-11 实测，curl 的 Schannel 指纹可过），
 * 故记录接口一律经壳内 WebView 同源抓取。缺省（测试 / 无壳环境）走 legacy http 路径。
 */
export interface VjudgePageTransport {
  fetchPage(url: string, timeoutMs: number): Promise<{ status: number; body: string; finalUrl?: string }>;
}

/** Cloudflare 托管挑战页特征（助手窗口内偶发交互式质询时返回） */
function isChallengeBody(body: string): boolean {
  return /just a moment|challenge-platform|cf-chl-|turnstile/i.test(body);
}

/** 取一页记录 JSON：agent 路径与 legacy 路径共用后续解析 */
async function fetchRecords(
  http: ReturnType<typeof asHttpClient>,
  url: string,
  handle: string,
  pageTransport?: VjudgePageTransport,
): Promise<{ data: Row[] }> {
  if (pageTransport) {
    const r = await pageTransport.fetchPage(url, 25000);
    if (isChallengeBody(r.body)) {
      throw new SyncError(
        'auth_expired',
        'VJudge 助手窗口被 Cloudflare 拦截：请在设置页点「刷新 VJudge 助手窗口」完成一次人机验证后重试同步。',
      );
    }
    if (r.status !== 200) {
      const code = r.status === 401 || r.status === 403 ? 'auth_expired'
        : r.status === 429 || r.status === 503 ? 'rate_limited' : 'network';
      throw new SyncError(code, `记录接口 HTTP ${r.status}（经助手窗口），请稍后重试`);
    }
    try { return JSON.parse(r.body) as { data: Row[] }; }
    catch { throw new SyncError('schema_changed', '记录接口未返回 JSON，可能需要完成网站验证'); }
  }
  return recordsJson<{ data: Row[] }>(http, url, { headers: { Referer: `https://vjudge.net/user/${encodeURIComponent(handle)}` } });
}

/**
 * 一条 VJudge 记录在原站的提交号；拿不到（隐藏/OJ 不回传/请求失败）返回 null。
 *
 * VJudge 把转发记录与远端提交的对应关系放在 `/solution/data/{runId}` 的 `remoteRunId` 里。
 * 这是**唯一**能把「同一次提交」在两个平台上认成同一条的凭据：提交时间会因转发排队
 * 差几秒到几分钟（实测 0–30s），题号在两站也可能不同写法，只有提交号是同一份。
 */
export async function fetchVjudgeRemoteRunId(
  runId: number | string,
  fetchPage: (url: string, timeoutMs: number) => Promise<{ status: number; body: string }>,
  timeoutMs = 15000,
): Promise<string | null> {
  const id = String(runId ?? '').trim();
  if (!/^\d+$/.test(id)) return null;
  try {
    const r = await fetchPage(`https://vjudge.net/solution/data/${id}`, timeoutMs);
    if (r.status !== 200 || isChallengeBody(r.body)) return null;
    const json = JSON.parse(r.body) as { remoteRunId?: unknown };
    const remote = json.remoteRunId === undefined || json.remoteRunId === null ? '' : String(json.remoteRunId).trim();
    return remote === '' ? null : remote;
  } catch {
    // 单条查不到不是错误：这是去重的**增强**路径，拿不到时退回原行为（按 VJudge 自己的
    // runId 落一行），绝不能因为一次请求失败就把整次同步判成失败。
    return null;
  }
}

/** 单条远程提交号查询的缓存上限（进程内，按 runId）：重发/补全会让同一行多次出现 */
const REMOTE_ID_CACHE_LIMIT = 20_000;
const remoteIdCache = new Map<string, string | null>();
/** 远程提交号查询的并发度：实测 VJudge 单条 100–200ms，4 路并发下一整页 20 行约 3–5s */
const REMOTE_ID_CONCURRENCY = 4;

/**
 * 给一批尚未入库的 VJudge 记录补上「原站提交号」（原地写 `remoteExternalId`）。
 *
 * 为什么在同步层做、而且只做一次：原站提交号是**唯一**能把「VJudge 转发出去的那次提交」
 * 与「原站自己那次提交」认成同一条的凭据 —— 两站的时间会差几秒到几分钟（实测 0–30s，
 * 偶尔因为转发排队更久），题号写法也可能不同，只有提交号是同一份。
 *
 * 只查**本次新增**的行：`knownExternalIds` 里已有的 runId 说明它早已入库，那次判定在
 * 第一次入库时就做完了，再问一遍纯属浪费（重度用户一次同步几十条，每条一次请求）。
 * 也只有「本应用已接入的原 OJ」要查：本应用没有的 OJ 落 `vjudge/{OJ}-{题号}` 身份，
 * 根本不存在与另一个平台撞行的可能。
 *
 * 查不到（OJ 不回传 / 请求失败）就保持 undefined，写入层退回原行为 —— 去重是增强，
 * 不能因为它失败就判整次同步失败。
 */
export async function enrichVjudgeRemoteIds(
  rows: NormalizedSubmission[],
  fetchPage?: (url: string, timeoutMs: number) => Promise<{ status: number; body: string }>,
): Promise<void> {
  // 缺省走壳内 WebView 同源代理。此时必须确认助手窗口在线才动手：fetchPageViaAgent 在未就绪
  // 时会先等它上线最多 20 秒，逐条等下来一次同步会被拖成几分钟。Docker / 网页版根本没有内嵌
  // 浏览器，桌面壳没就绪时同理 —— 跳过只是少一次「顺手去重」，而记录接口本身也走这条通道，
  // 它要是不在线，同步压根走不到这里。调用方显式传入 transport（测试 / 直连）时不设此限制。
  const viaAgent = fetchPage === undefined;
  if (viaAgent && !agentAlive('vjudge')) return;
  const transport = fetchPage ?? ((url, ms) => fetchPageViaAgent(url, ms, 'vjudge'));
  const targets: Array<{ runId: number; row: NormalizedSubmission }> = [];
  for (const row of rows) {
    const id = String(row.externalId ?? '');
    // 只有「转发到了别的 OJ」的行才需要：题目平台与原站不同，才可能与原站记录撞车
    if (!/^\d+$/.test(id) || row.remoteExternalId !== undefined) continue;
    if (row.problem.platform === 'vjudge') continue;
    const cached = remoteIdCache.get(id);
    if (cached !== undefined) {
      if (cached) row.remoteExternalId = cached;
      continue;
    }
    targets.push({ runId: Number(id), row });
  }
  if (targets.length === 0) return;
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const target = targets[cursor++];
      if (!target) return;
      const remote = await fetchVjudgeRemoteRunId(target.runId, transport);
      if (remoteIdCache.size >= REMOTE_ID_CACHE_LIMIT) remoteIdCache.clear();
      remoteIdCache.set(String(target.runId), remote);
      if (remote) target.row.remoteExternalId = remote;
    }
  };
  await Promise.all(Array.from({ length: Math.min(REMOTE_ID_CONCURRENCY, targets.length) }, worker));
}

export function createVjudgeAdapter(fetchFn: HttpInit = fetch, pageTransport?: VjudgePageTransport): PlatformAdapter {
  const http = asHttpClient(fetchFn);
  return {
    platform: 'vjudge', knownIdsFilter: true,
    async fetchUserSubmissions(rawHandle, opts) {
      const handle = vjudgeHandle(rawHandle);
      const rows = await pagedFetch<Row>({
        pageSize: 20, perSyncMax: 60, since: opts?.windowSince,
        knownExternalIds: opts?.knownExternalIds, maxSubmissions: opts?.maxSubmissions,
        backfill: opts?.backfill, backfillFromPage: opts?.backfillFromPage, opts,
        pageDelayMs: opts?.pageDelayMs ?? 1000,
        async fetchPage(page) {
          const params = new URLSearchParams({ draw: String(page), start: String((page - 1) * 20), length: '20', un: handle, res: '0' });
          const data = await fetchRecords(http, `https://vjudge.net/status/data?${params}`, handle, pageTransport);
          if (!Array.isArray(data.data)) throw new SyncError('schema_changed', 'VJudge 提交记录结构发生变化');
          // VJudge totals are placeholders (9999999); rely on actual rows.
          const rows = data.data.filter(r => r.userName?.toLowerCase() === handle.toLowerCase());
          if (data.data.length && !rows.length) throw new SyncError('schema_changed', 'VJudge 未返回目标账号的记录，请检查用户名或稍后重试');
          return { rows, rawCount: data.data.length };
        },
        externalIdOf: row => String(row.runId),
        normalize(row) {
          const submittedAt = recordTime(row.time);
          const verdict = verdictOf(row.status);
          if (row.processing || !verdict || !submittedAt || !row.runId) return null;
          // 题目身份：本应用**有**的 OJ 映射回原 OJ（保留 vjudge 身份会让同一道题
          // 在库里变成两行：同步落 vjudge/洛谷-P1001、URL 导入落 luogu/P1001，同步来的 AC
          // 在复习条目上永远不显示、统计里各算一次）；本应用**没有**的 OJ（SPOJ / HDU /
          // Toph / CSES …）落 vjudge 身份并用 VJudge 的链接与题号 —— VJudge 是这些 OJ
          // 唯一可用的数据源，丢掉不等于没有，旧实现直接丢弃，用户的 AC 永远进不了库。
          // 只有 oj / 题号本身缺失才跳过（那是真的没有身份，不是没有平台）。
          const identity = vjudgeIdentity(row.oj, row.probNum);
          if (!identity) return null;
          return { externalId: String(row.runId), submittedAt, verdict, language: row.language,
            problem: { platform: identity.platform, problemKey: identity.problemKey,
              title: identity.problemKey, url: identity.url, tags: [] } };
        },
      });
      // 远程提交号（去重凭据）留给写入层按「新增行」去取：同步层的 knownExternalIds 只认得
      // VJudge 自己的 runId，看不到「这一份提交在原站已经入库了」——那正是同一次提交被落成
      // 两行的原因（见 importService 的 remoteExternalId 去重）。这里不做额外请求，保持
      // fetchUserSubmissions 的「只分页、不逐条打详情页」性质。
      return rows;
    },
    // 只在**缺 url** 时兜底（调用方一般直接用行上存的 url）。落到这里的键可能是
    // vjudge 身份（本应用没有该 OJ，题号形如 `SPOJ-INOUTEST`）也可能是原 OJ 题号
    // （历史调用点），统一按 VJudge 转发链接拼——编码口径与 vjudgeIdentity 同一份。
    problemUrl: ({ problemKey }) => vjudgeProblemUrl(String(problemKey)),
  };
}
