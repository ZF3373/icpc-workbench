/**
 * Hydro OJ 系公共协议层（代码源 / DashOJ / 曙梦 OJ 共用）。
 *
 * 三个站点都由 Hydro OJ 搭建，评测记录走同一条通道：
 *   GET /record?uidOrName={用户名或 uid}&page={n} + `Accept: application/json`
 * 返回 `{ page, rdocs[], pdict{} }`（登录失效时是 200 + `{url:"/login?..."}`，
 * 只有非 JSON 的兜底路径才会出现 302/403）。
 *
 * 这里只放**三个站点完全一致**的协议知识与纯函数；站点各自的登录策略、
 * 题号归一与错误文案仍留在各自适配器里。
 */
import type { Verdict } from '../../../shared/src/index.ts';

/**
 * Hydro rdoc（PROJECTION_LIST 投影后的字段）。
 *
 * `judgeAt` 只有新版 Hydro 下发（DashOJ / 曙梦有，代码源没有），缺失时回退 ObjectId 前缀。
 */
export interface HydroRdoc {
  /** ObjectId 十六进制字符串 */
  _id: string;
  /** 题目 docId（数字）；站点对外题号在 pdict 里 */
  pid: number;
  /** Hydro STATUS 数字枚举 */
  status: number;
  lang: string;
  score?: number;
  /** 新版 Hydro 直接下发的评测时间（ISO8601 UTC） */
  judgeAt?: string;
}

/**
 * pdict 条目的公共形状：三个站点都可能带标题，曙梦另有对外 `pid` 字符串。
 * 具体形状由各适配器用 `HydroRecordBody<P>` 收窄。
 */
export interface HydroPdictEntry {
  docId?: number;
  pid?: number | string;
  title?: string;
}

/** /record JSON 响应体（pdict 的条目形状由 P 指定） */
export interface HydroRecordBody<P = HydroPdictEntry> {
  page: number;
  rdocs: HydroRdoc[];
  /** pid/docId → 题目信息；键可能是数字或字符串，统一按 String(pid) 取 */
  pdict?: Record<string, P>;
  /** 登录失效时 Hydro 返回跳转地址而非 rdocs */
  url?: string;
}

/**
 * Hydro STATUS 数字枚举 → 统一 Verdict（@hydrooj/common/status.ts）。
 * 评测中（Waiting/Judging/Compiling/Fetched）与 Cancelled/Hacked/Ignored 等落 null 跳过。
 *   0=Waiting 1=Accepted 2=Wrong Answer 3=Time Exceeded 4=Memory Exceeded
 *   5=Output Exceeded 6=Runtime Error 7=Compile Error 8=System Error 9=Cancelled
 *   10=Unknown 11=Hacked 20=Judging 21=Compiling 22=Fetched 30=Ignored
 *   31=Format Error 32=Hack Successful 33=Hack Unsuccessful
 */
const STATUS_TO_VERDICT: Record<number, Verdict> = {
  1: 'AC', // STATUS_ACCEPTED
  2: 'WA', // STATUS_WRONG_ANSWER
  3: 'TLE', // STATUS_TIME_LIMIT_EXCEEDED
  4: 'MLE', // STATUS_MEMORY_LIMIT_EXCEEDED
  5: 'RE', // STATUS_OUTPUT_LIMIT_EXCEEDED：与运行时错误同归 RE
  6: 'RE', // STATUS_RUNTIME_ERROR
  7: 'CE', // STATUS_COMPILE_ERROR
  31: 'WA', // STATUS_FORMAT_ERROR
  // 其余状态（0/8/9/10/11/20/21/22/30/32/33）不在表中 → null，评测中/取消/Hack 等不落库
};

/** rdoc.status → 统一 Verdict；评测中 / 取消 / Hack 等返回 null（调用方跳过该行） */
export function hydroVerdictOf(status: number): Verdict | null {
  return STATUS_TO_VERDICT[status] ?? null;
}

/** MongoDB ObjectId 前 4 字节（前 8 位十六进制）= 提交时间戳（epoch 秒） */
export function objectIdToTimestamp(objectId: string): number {
  return Number.parseInt(objectId.slice(0, 8), 16);
}

/** 判断 JSON 响应是否为登录失效（Hydro 以 200 + {url:"/login?..."} 而非 302 表示） */
export function isLoginRedirect(body: unknown): body is { url: string } {
  return (
    typeof body === 'object' && body !== null &&
    typeof (body as { url?: unknown }).url === 'string' &&
    (body as { url: string }).url.includes('/login')
  );
}

/**
 * 提交时间归一：优先 rdoc.judgeAt（新版 Hydro 下发的 ISO8601），缺失/非法时回退
 * ObjectId 前缀（epoch 秒）。返回合法 ISO8601，无法解析返回 null（调用方跳过该行）。
 */
export function submissionTimeIso(row: { _id: string; judgeAt?: string }): string | null {
  if (row.judgeAt) {
    const t = Date.parse(row.judgeAt);
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  if (!/^[0-9a-fA-F]{8}/.test(row._id)) return null;
  const ts = objectIdToTimestamp(row._id);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  return new Date(ts * 1000).toISOString();
}
