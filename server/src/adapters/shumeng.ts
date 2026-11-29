import type {
  NormalizedSubmission,
  PlatformId,
  Verdict,
} from '../../../shared/src/index.ts';
import { difficultyFields } from '../../../shared/src/difficulty.ts';
import { ManualImportRequiredError, SyncError } from './types.ts';
import type { PlatformAdapter } from './types.ts';
import { pagedFetch } from './pagination.ts';
import { asHttpClient, type HttpInit } from './http.ts';

/**
 * 曙梦 OJ（oj.shumeng.tech，基于 Hydro OJ 搭建）适配器。
 *
 * 站点定位：清华 826《数据结构》辅助练习、CSP/CCSP 真题复刻、清华/华东师大等机试真题，
 * 题库按「训练题单」组织。数据通道与代码源/DashOJ 同为 Hydro，但**评测记录只对本人开放**：
 * 匿名 GET /record 返回 200 + `{"url":"/login?..."}`（2026-11-29 实测），
 * 因此本平台 sync=cookie，需要浏览器登录后的 `sid` 会话。
 *
 * - 评测记录：GET /record?uidOrName={用户名或uid}&page={n} + `Accept: application/json`，
 *   Hydro 原生 JSON 内容协商直接给 rdocs（不解析 HTML 模板）。
 * - rdoc.status 是 Hydro STATUS 数字枚举（@hydrooj/common/status.ts），按数字映射统一 Verdict；
 *   Waiting/Judging/Compiling 等评测中状态与 Hack/Cancelled 落 null 跳过。
 * - 提交时间：优先 rdoc.judgeAt（Hydro 新版会下发 ISO8601），缺失时回退 MongoDB ObjectId
 *   前 4 字节（前 8 位十六进制 = epoch 秒）。
 * - 题目标识：**用站点 pid 字符串（AAA1000 / thu1001 等），不用内部 docId**。
 *   记录接口的 rdocs[].pid 是数字 docId，题目信息在 pdict[docId] 里（含 pid 字符串），
 *   题目页 /p/{pid} 才是站点对外的稳定地址；docId 仅用于关联 pdict。
 * - 题目链接 ?/p/{pid} 公开可访问；难度由题库/回填路径按 Hydro 算法补齐（提交载荷不含难度，
 *   标度记 hydro-1-10）。
 * - 增量：列表按时间倒序，靠同步层注入的 knownExternalIds 整页已知即早停；分页与补全游标
 *   由 pagedFetch 统一处理。
 */

const BASE = 'https://oj.shumeng.tech';
const PAGE_SIZE = 100; // Hydro pagination.record 默认值
const PER_SYNC_MAX_PAGES = 120; // 保守页数上限：120 页 × 400ms ≈ 48 秒
const PAGE_DELAY_MS = 400; // 页间限速

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

/**
 * Hydro STATUS 数字枚举 → 统一 Verdict（与代码源/DashOJ 同表）。
 * 评测中（Waiting/Judging/Compiling/Fetched）与 Cancelled/Hacked/Ignored 等落 null 跳过。
 *   0=Waiting 1=Accepted 2=Wrong Answer 3=Time Exceeded 4=Memory Exceeded
 *   5=Output Exceeded 6=Runtime Error 7=Compile Error 8=System Error 9=Cancelled
 *   10=Unknown 11=Hacked 20=Judging 21=Compiling 22=Fetched 30=Ignored
 *   31=Format Error 32=Hack Successful 33=Hack Unsuccessful
 */
const STATUS_TO_VERDICT: Record<number, Verdict> = {
  1: 'AC',
  2: 'WA',
  3: 'TLE',
  4: 'MLE',
  5: 'RE', // Output Exceeded 与代码源同口径归 RE
  6: 'RE',
  7: 'CE',
  31: 'WA', // Format Error
};

/** Hydro 题目文档（pdict 值） */
interface HydroPdoc {
  docId?: number;
  /** 站点对外题号（AAA1000 / thu1001 …）；新版本 Hydro 必带 */
  pid?: string;
  title?: string;
}

/** Hydro rdoc（PROJECTION_LIST 投影后的字段） */
interface HydroRdoc {
  _id: string; // ObjectId 十六进制字符串
  pid: number; // 题目 docId（数字）
  status: number; // STATUS 枚举
  lang: string;
  score?: number;
  /** 新版 Hydro 直接下发的评测时间（ISO8601） */
  judgeAt?: string;
}

/** Hydro /record JSON 响应体 */
interface HydroRecordResponse {
  page: number;
  rdocs: HydroRdoc[];
  /** docId → 题目信息；键可能是数字或字符串，统一按 String(docId) 取 */
  pdict?: Record<string, HydroPdoc>;
  /** 登录失效时 Hydro 返回跳转地址而非 rdocs */
  url?: string;
}

/** fetchPage 返回的富行：rdoc 关联上题目标题与站点题号（只有 fetchPage 能拿到 pdict） */
interface HydroRow {
  _id: string;
  docId: number;
  pid: string;
  status: number;
  lang: string;
  title: string;
  judgeAt?: string;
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
 * 归一题号：pdict 里的 pid 字符串优先；缺失时退回 docId。
 * 站点历史题可能只有数字 docId（如 /p/1 也能打开），但新题一律有语义 pid，
 * 因此优先 pid 才能让同一道题在「同步」「题库」「题单导入」三处落到同一个键。
 */
export function shumengPidOf(pdoc: HydroPdoc | undefined, docId: number): string {
  const pid = typeof pdoc?.pid === 'string' ? pdoc.pid.trim() : '';
  if (pid !== '') return pid;
  return String(docId);
}

/** 把 Hydro JSON 响应里的 rdocs + pdict 合并为带题号/标题的行列表 */
export function parseShumengJson(body: HydroRecordResponse): HydroRow[] {
  const pdict = body.pdict ?? {};
  return (body.rdocs ?? []).map((rdoc) => {
    const pdoc = pdict[String(rdoc.pid)];
    return {
      _id: rdoc._id,
      docId: rdoc.pid,
      pid: shumengPidOf(pdoc, rdoc.pid),
      status: rdoc.status,
      lang: rdoc.lang,
      title: (pdoc?.title ?? '').trim() || String(rdoc.pid),
      ...(typeof rdoc.judgeAt === 'string' ? { judgeAt: rdoc.judgeAt } : {}),
    };
  });
}

/**
 * 提交时间归一：优先 rdoc.judgeAt，缺失/非法时回退 ObjectId 前缀（epoch 秒）。
 * 返回合法 ISO8601，无法解析返回 null。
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

/** Hydro 页内嵌的当前用户上下文（window.UserContext 的 JSON 解码结果） */
export interface HydroUserContext {
  _id?: number;
  uname?: string;
  role?: string;
  authn?: boolean;
}

/**
 * 从 Hydro 任意页面 HTML 中解析 `window.UserContext = '{...}'`。
 *
 * 实测（2026-11-29）游客首页：`{"_id":0,"uname":"Guest","role":"guest","authn":false,...}`，
 * 登录后 `_id` 为真实 uid、`uname` 为用户名、`authn:true`。
 * 值是一个 JS 单引号字符串包着 JSON；这里按 JS 字符串规则读到闭合引号，再交给 JSON.parse。
 * 解析失败（页面结构变化 / 非 Hydro 页）返回 null，由 identify 给出可读提示。
 */
export function parseHydroUserContext(html: string): HydroUserContext | null {
  // 只认赋值形态 `window.UserContext = '...'`：页面里也可能先有读取该变量的脚本，
  // 用 indexOf 找裸标记会误把 `if (window.UserContext)` 当成数据源。
  const m = /window\.UserContext\s*=\s*'/.exec(html);
  if (!m) return null;

  let raw = '';
  let closed = false;
  for (let i = m.index + m[0].length; i < html.length; i += 1) {
    const ch = html[i]!;
    if (ch === '\\') {
      // 保留转义序列（JSON 自己会解释 \uXXXX / \" / \\）；JS 独有的 \' 在下面还原
      raw += ch;
      if (i + 1 < html.length) {
        raw += html[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      closed = true;
      break;
    }
    raw += ch;
  }
  if (!closed) return null;
  try {
    const parsed: unknown = JSON.parse(raw.replace(/\\'/g, "'"));
    if (typeof parsed !== 'object' || parsed === null) return null;
    return parsed as HydroUserContext;
  } catch {
    return null;
  }
}

/** 该用户上下文是否代表已登录（游客为 _id:0 + uname:"Guest"） */
export function isLoggedInHydroUser(user: HydroUserContext | null): user is HydroUserContext & { _id: number; uname: string } {
  return Boolean(user && typeof user._id === 'number' && user._id > 0 && typeof user.uname === 'string' && user.uname.trim() !== '' && user.uname !== 'Guest');
}

const EXPIRED_MSG =
  '登录态已失效（评测记录页跳转登录），请重新登录 oj.shumeng.tech 并更新 sid Cookie';

export function createShumengAdapter(fetchFn: HttpInit = fetch): PlatformAdapter {
  const http = asHttpClient(fetchFn);
  return {
    platform: 'shumeng',
    knownIdsFilter: true,

    async fetchUserSubmissions(
      handle,
      opts,
    ): Promise<NormalizedSubmission[]> {
      const user = handle.trim();
      if (!user) {
        throw new SyncError('invalid_account', '曙梦 OJ 账号名为空：请在设置页填写 oj.shumeng.tech 的用户名或 uid');
      }
      const cookie = opts?.cookie?.trim();
      if (!cookie) {
        throw new ManualImportRequiredError(
          'shumeng',
          '曙梦 OJ 评测记录页需登录后访问：请在设置页填写 sid 会话 Cookie（浏览器登录 oj.shumeng.tech 后 F12 → Application → Cookies 复制 sid 一项）',
        );
      }
      return pagedFetch<HydroRow>({
        since: opts?.windowSince,
        pageSize: PAGE_SIZE,
        perSyncMax: PER_SYNC_MAX_PAGES,
        fetchPage: async (page) => {
          const url = `${BASE}/record?uidOrName=${encodeURIComponent(user)}&page=${page}`;
          const res = await http.fetch(url, {
            headers: {
              Cookie: cookie,
              'User-Agent': UA,
              Accept: 'application/json',
              Referer: `${BASE}/record`,
            },
            redirect: 'manual',
          }, { timeoutMs: 20000 });
          if (res.status === 302 || res.status === 403) throw new SyncError('auth_expired', EXPIRED_MSG);
          if (!res.ok) throw new SyncError('unknown', `曙梦 OJ 返回 HTTP ${res.status}，请稍后重试`);
          const body = await res.json().catch(() => null);
          if (body === null) {
            throw new SyncError('schema_changed', '曙梦 OJ 返回非 JSON 响应（可能页面结构变化），请反馈或使用手动导入');
          }
          if (isLoginRedirect(body)) throw new SyncError('auth_expired', EXPIRED_MSG);
          return parseShumengJson(body as HydroRecordResponse);
        },
        externalIdOf: (row) => row._id,
        normalize: (row) => {
          const verdict = STATUS_TO_VERDICT[row.status] ?? null;
          if (verdict === null) return null; // 评测中/Hack/取消等不落库
          const submittedAt = submissionTimeIso(row);
          if (submittedAt === null) return null; // 坏时间行跳过，保住其余行
          return {
            problem: {
              platform: 'shumeng' as PlatformId,
              problemKey: row.pid,
              title: row.title || row.pid,
              ...difficultyFields('shumeng', null), // 提交载荷不含难度：由题库/回填路径补齐
              url: `${BASE}/p/${encodeURIComponent(row.pid)}`,
              tags: [],
            },
            verdict,
            ...(row.lang ? { language: row.lang } : {}),
            submittedAt,
            externalId: row._id,
          };
        },
        knownExternalIds: opts?.knownExternalIds,
        maxSubmissions: opts?.maxSubmissions,
        backfill: opts?.backfill,
        backfillFromPage: opts?.backfillFromPage,
        opts,
        pageDelayMs: opts?.pageDelayMs ?? PAGE_DELAY_MS,
      });
    },

    problemUrl({ problemKey }) {
      return `${BASE}/p/${encodeURIComponent(String(problemKey))}`;
    },

    /**
     * 由登录 Cookie 反查账号：GET / 读取 window.UserContext。
     *
     * 为什么可行：Hydro 每个页面都由服务端按当前会话渲染 UserContext，
     * 游客是 `_id:0/uname:"Guest"`，登录后是真实 uid/uname。因此：
     * - 抓到 sid ≠ 登录成功（可能是过期/伪造成游客会话）→ 必须再校验 _id>0；
     * - 账号名直接取 uname（人类可读，`/record?uidOrName=` 同时接受 uname 与 uid），
     *   不把 uid 当 handle，避免设置页显示一串用户不认识的数字。
     */
    async identify({ cookie }) {
      const c = cookie.trim();
      if (!c) return { ok: false, message: '尚未配置登录 Cookie：请先在应用内登录曙梦 OJ' };
      try {
        const res = await http.fetch(`${BASE}/`, {
          headers: { Cookie: c, 'User-Agent': UA, Accept: 'text/html' },
          redirect: 'manual',
        }, { timeoutMs: 15000 });
        if (res.status === 302 || res.status === 403) {
          return { ok: false, message: 'Cookie 无效或已过期：请重新登录曙梦 OJ' };
        }
        if (!res.ok) return { ok: false, message: `曙梦 OJ 返回 HTTP ${res.status}，请稍后重试` };
        const html = await res.text();
        const user = parseHydroUserContext(html);
        if (user === null) {
          return { ok: false, message: '未能从曙梦 OJ 页面读取登录身份（页面结构可能变化），请手动填写用户名' };
        }
        if (!isLoggedInHydroUser(user)) {
          return { ok: false, message: '当前是游客会话：请在登录窗口完成登录后再试' };
        }
        const uname = user.uname.trim();
        return {
          ok: true,
          handle: uname,
          nickname: uname,
          message: `已识别曙梦 OJ 账号 ${uname}`,
        };
      } catch (e) {
        return { ok: false, message: `无法连接曙梦 OJ：${(e as Error).message}` };
      }
    },

    /** 校验登录态：按已绑定账号请求「自己的」评测记录页（与同步同款接口，JSON 模式）。 */
    async checkAuth({ cookie, handle }) {
      if (!handle) {
        return { ok: false, message: '请先在上方填写用户名并保存，再检测 Cookie（检测需按账号访问评测记录页）' };
      }
      try {
        const res = await http.fetch(`${BASE}/record?uidOrName=${encodeURIComponent(handle)}`, {
          headers: {
            Cookie: cookie,
            'User-Agent': UA,
            Accept: 'application/json',
            Referer: `${BASE}/record`,
          },
          redirect: 'manual',
        }, { timeoutMs: 15000 });
        if (res.status === 302 || res.status === 403) {
          return { ok: false, message: 'Cookie 无效或已过期：请重新登录 oj.shumeng.tech 并复制 sid' };
        }
        if (!res.ok) return { ok: false, message: `曙梦 OJ 返回 HTTP ${res.status}，请稍后重试` };
        const body = await res.json().catch(() => null);
        if (body === null) return { ok: false, message: '曙梦 OJ 返回非 JSON 响应，请稍后重试' };
        if (isLoginRedirect(body)) {
          return { ok: false, message: 'Cookie 无效或已过期：请重新登录 oj.shumeng.tech 并复制 sid' };
        }
        return { ok: true, message: 'Cookie 有效，已通过曙梦 OJ 登录校验' };
      } catch (e) {
        return { ok: false, message: `无法连接曙梦 OJ：${(e as Error).message}` };
      }
    },
  };
}
