import type { PlatformId } from '../../../shared/src/index.ts';
import type { Db } from '../db/index.ts';
import { executeFetchUrl, htmlToText, validatePublicFetchUrl } from '../ai/fetch-url.ts';
import { hasSearchChannel, type SearchConfig } from '../ai/search.ts';
import { throttledFetch } from '../net/hostThrottle.ts';
import type { ContestReviewData } from './participated.ts';
import { getPlatform } from '../platform/index.ts';

/**
 * 平台题面提取与共享持久缓存。新入口使用 problems/statements.ts：
 * 生成前有界准备、跨平台同题镜像、分页和证据状态统一在该服务处理。
 * 此处保留旧复盘渲染与后台预取 API，兼容现有调用。
 * 缓存正文最多 120K 字符，渲染预算与存储预算分离；截断必须保留标记。
 */

const FETCH_TIMEOUT_MS = 15_000;
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/** 单题题面预算（字符）：保留题意+约束+关键样例，去掉冗长解释 */
const PER_PROBLEM_BUDGET = 4000;
/** 已 AC 题的题面预算（更小）：复盘这类题只需要题意与约束，不需要完整样例解释 */
const ACCEPTED_PROBLEM_BUDGET = 1600;
/**
 * 每场题面总量上限（字符）：system 膨胀会挤压对话历史预算。
 * 覆盖已 AC 的题后单场可达 10+ 题，故从 20K 提到 30K（13 题全 AC 约 20.8K，
 * 混合场次约 28K，仍在界内）；超出时按优先级丢弃并在上下文里列名。
 */
const PER_CONTEST_BUDGET = 30000;
/** 单轮后台预取的题目数上限（一场比赛实际 ≤13 题，留余量；其余下轮补） */
const MAX_FETCH_PER_RUN = 26;
/** 题面抓取首次失败后的退避（指数增长，见 statementRetryDelayMs）：与 fetchContestProblemSet 同口径起步 */
const FETCH_BACKOFF_MS = 5 * 60_000;
/** 退避上限：持续失败（登录墙/平台改版）时降到每小时最多试一次，避免长期"每 5 分钟重试一遍" */
const FETCH_BACKOFF_MAX_MS = 60 * 60_000;

const fetchBackoff = new Map<string, { attempts: number; nextAt: number }>();

/**
 * 失败重试间隔：5min → 10min → 20min → 40min → 60min（上限），并按题目 key 做 **±20% 确定性抖动**。
 *
 * 为什么不是固定 5 分钟：一场比赛最多十几道题，若这批题因结构性原因（登录墙、平台改版、
 * Cloudflare 类拦截）**全部失败**，固定退避会在用户持续对话时以「每 5 分钟重试全部十几题」
 * 的节奏长期打同一站点 —— 这正是会被风控盯上的形态。指数退避 + 抖动让稳态请求量降到
 * 约 1/12，并避免同一批题在同一秒齐发。
 * 抖动用 key 哈希而非随机数：同一题的间隔可复现，便于测试与排查。
 */
export function statementRetryDelayMs(attempts: number, key: string): number {
  const base = Math.min(FETCH_BACKOFF_MAX_MS, FETCH_BACKOFF_MS * 2 ** Math.max(0, attempts - 1));
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) % 997;
  return Math.round(base * (0.8 + (h / 997) * 0.4)); // ±20%
}
/** 题面正文的最小体量：站点导航/权限提示通常在 100-500 字符区间，低于此一律当噪声 */
const MIN_STATEMENT_CHARS = 120;

/**
 * 「明显不是题面」的标记：权限墙 / 登录墙 / Cloudflare 挑战页。
 * 实测牛客未登录题库页会吐出 457 字符的站点导航（含「没有查看题目的权限哦」），
 * 若不拦截就会被当成题面落库并喂给 AI —— 比没有题面更糟（AI 会对着站点导航"分析题意"）。
 */
const NOISE_MARKERS = [
  '没有查看题目的权限',
  '仅作者可见',
  'Just a moment', // Cloudflare 挑战页标题
  'browser is being checked', // CF 镜像返回的 JS 机器人校验页（实测 m1.codeforces.com 200）
  'Enable JavaScript and cookies to continue',
];

/** 站点导航特征词：一段文本里命中 ≥3 个，基本可以判定是导航而不是题面 */
const NAV_WORDS = ['竞赛讨论区', '登录', '注册', '关于我们', '意见反馈', '下载APP', '去牛客', '扫码'];

/** 题面抓取支持情况（2026-09-26 本机实测，见下方各平台说明） */
export type StatementSupport = 'ok' | 'gated' | 'blocked' | 'unsupported';

/**
 * 各平台题面可抓性（实测结论，改动前请先复测）：
 * - `atcoder` ✅ 公开 SSR：题面在 `#task-statement` 内的 `lang-en` / `lang-ja` 两个 span；
 *   比赛题目列表可从 `/contests/{slug}/tasks` 抓出（实测 abc454 → 7 题）。
 * - `luogu` ✅ 公开但**有 C3VK 反爬**：首请求 302 回自身并下发 C3VK，带新值重试即 200；
 *   题面在 `window.__INITIAL_STATE__`（见 extractLuoguStatement）。
 * - `nowcoder` ⚠️ **尽力抓**（best-effort）：比赛题目页多数公开（用户库里 6/6 成功，
 *   700-900 字符真实题面），但部分页面会返回「没有查看题目的权限哦」导航页 ——
 *   照抓，交给 statementLooksValid 拦噪声。
 * - `codeforces` ❌ 所有 HTML 页被 **Cloudflare** 拦截（实测 `/contest/1877/problem/A`、
 *   `/problemset/problem/1877/A` 均 403 "Just a moment..."，官方镜像 m1 返回 JS 机器人校验页、
 *   m2 403、mirror 连不上；补 Accept-Language/Referer 无效）；`codeforces.com/api/*` 可用但
 *   **不含题面** → 无搜索密钥时只能依赖 cf_clearance Cookie；配置 Tavily 时改走 Extract。
 * - 其余（jisuanke/qoj/daimayuan/leetcode）❌ 无公开可抓来源（QOJ 403 challenge；计蒜客为 SPA）。
 */
export function statementSupport(platform: PlatformId): StatementSupport {
  // 平台注册表优先：外置插件可以在清单里声明自己能不能抓题面（没有声明 = 不支持）。
  // 内置平台的 statement 能力由 platform/builtin.ts 注册，取值与下面这张内置表一致。
  const entry = getPlatform(platform);
  if (entry?.origin.kind === 'plugin') {
    return entry.caps.statement?.support ?? 'unsupported';
  }
  switch (platform) {
    case 'atcoder':
    case 'luogu':
      return 'ok';
    case 'nowcoder':
      return 'gated'; // 尽力抓：能抓就抓，抓不到让 statementLooksValid 拦
    case 'codeforces':
      return 'blocked';
    default:
      return 'unsupported';
  }
}

/** 不可抓题面的原因（写进复盘上下文，让 AI 知道该请用户粘贴而不是凭题名硬讲） */
export function statementUnavailableReason(platform: PlatformId): string {
  // 插件平台可自带原因文案（写进复盘上下文，让 AI 知道该请用户粘贴）
  const pluginReason = getPlatform(platform)?.caps.statement?.unavailableReason;
  if (pluginReason !== undefined && pluginReason !== '') return pluginReason;
  switch (statementSupport(platform)) {
    case 'ok':
      return '';
    case 'gated':
      return '牛客部分题目页需登录（多数比赛题目页公开可读）';
    case 'blocked':
      return 'Codeforces 的 HTML 页被 Cloudflare 拦截（API 不提供题面）';
    default:
      return '该平台没有公开可抓的题面来源';
  }
}

/**
 * 「像题面吗」判定：题面必须像一段可读的题面正文——登录墙 / 权限墙 / 挑战页 / 站点导航一律拒收。
 * 判定的不是"是不是完整题面"，而是"像不像题面"：宁可报「未取到题面」让 AI 去问用户，
 * 也不能把导航文字当题面喂进去。
 */
export function statementLooksValid(text: string): boolean {
  const t = text.trim();
  if (t.length < MIN_STATEMENT_CHARS) return false;
  if (NOISE_MARKERS.some((m) => t.includes(m))) return false;
  const navHits = NAV_WORDS.filter((w) => t.includes(w)).length;
  return navHits < 3;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface StatementEntry {
  platform: PlatformId;
  problemKey: string;
  text: string;
  sourceUrl: string | null;
  fetchedAt: string;
}

// ---------- 平台特定的题面提取 ----------

/**
 * 从 HTML 中提取 CF 题面正文。
 * CF 题目页的题面在 `<div class="problem-statement">` 内，含题意/输入输出格式/样例。
 */
function extractCfStatement(html: string): string {
  return statementHtmlToText(elementBody(html, 'div', /\bclass=["'][^"']*\bproblem-statement\b[^"']*["']/i) ?? '');
}

/** 按同名标签的嵌套深度定界，不把公式中的 span/div 当成正文结束。 */
function elementBody(html: string, tag: string, attributes: RegExp): string | null {
  const tokens = new RegExp(`<\\/?${tag}\\b[^>]*>`, 'gi');
  let start = -1;
  let depth = 0;
  for (const m of html.matchAll(tokens)) {
    const closing = m[0].startsWith('</');
    if (start < 0) {
      if (!closing && attributes.test(m[0])) { start = m.index + m[0].length; depth = 1; }
    } else {
      depth += closing ? -1 : 1;
      if (depth === 0) return html.slice(start, m.index);
    }
  }
  return null;
}

function statementHtmlToText(html: string): string {
  return htmlToText(html
    .replace(/<img\b[^>]*\balt=["']([^"']*)["'][^>]*>/gi, ' $1 ')
    .replace(/<\/pre\s*>/gi, '</p>'), { truncate: false });
}

/**
 * 从 HTML 中提取 AtCoder 题面正文。
 *
 * 实测结构（abc454_a，2026-09-26）：
 *   `<div id="task-statement"><span class="lang"><span class="lang-ja">…</span><span class="lang-en">…</span></span></div>`
 * 两种语言各一份。**旧实现用懒匹配到第一个 `</span>` 就收工，实测只抽到 68 字符**
 * （问题文一句，丢掉约束/输入输出/全部样例）→ AI 拿半截题面分析，照样出错。
 * 现在按「语言 span 自身 + 外层 class="lang" 的两个连续 `</span>`」定界，能取到完整正文；
 * 优先英文（模型读英文最稳），退化日文，再退化整个 task-statement 区块。
 */
function extractAtcoderStatement(html: string): string {
  for (const cls of ['lang-en', 'lang-ja']) {
    const block = elementBody(html, 'span', new RegExp(`\\bclass=["'][^"']*\\b${cls}\\b[^"']*["']`, 'i'));
    const text = block ? statementHtmlToText(block).trim() : '';
    if (text.length >= 20) return text;
  }
  // 退化：整个 task-statement 区块（截到分享组件/页脚之前，避免带进站点噪声）
  return statementHtmlToText(elementBody(html, 'div', /\bid=["']task-statement["']/i) ?? '');
}

/**
 * 从 HTML 中提取洛谷题面。
 * 洛谷题面在 INITIAL_STATE / lentille-context 的 problem/content 中，按章节组合正文与样例。
 * htmlToText 会剥掉 script，必须单独提取——同 extractLuoguSolutions 的模式。
 */
function extractLuoguStatement(html: string): string {
  const jsonBlocks = [
    ...html.matchAll(/window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/g),
    ...html.matchAll(/<script\b[^>]*\bid=["']lentille-context["'][^>]*>([\s\S]*?)<\/script>/gi),
  ];
  for (const m of jsonBlocks) {
    try {
      const state = JSON.parse(m[1]!) as unknown;
      const problem = findProblem(state);
      if (!problem) continue;
      const content = typeof problem.content === 'object' && problem.content !== null
        ? problem.content as Record<string, unknown> : problem;
      const parts: string[] = [];
      for (const [key, label] of [['background', '题目背景'], ['description', '题目描述'], ['inputFormat', '输入格式'], ['outputFormat', '输出格式'], ['hint', '说明与约束']] as const) {
        const value = content[key] || (key === 'inputFormat' ? content.formatI : key === 'outputFormat' ? content.formatO : undefined);
        if (typeof value === 'string' && value) parts.push(`## ${label}\n${value}`);
      }
      const samples = problem.samples ?? content.samples;
      if (Array.isArray(samples)) {
        for (const [i, sample] of samples.entries()) {
          if (Array.isArray(sample) && sample.every(s => typeof s === 'string')) {
            parts.push(`## 样例 ${i + 1}\n输入：\n${sample[0]}\n输出：\n${sample[1]}`);
          }
        }
      }
      if (problem.limits) parts.push(`## 资源限制\n${JSON.stringify(problem.limits)}`);
      if (parts.length) return parts.join('\n\n');
    } catch {
      // JSON 截断/编码不兼容：换下一处
    }
  }
  // SSR 页面只读取明确的题面区块，拒绝把站点导航当正文。
  const article = elementBody(html, 'article', /<article\b/i);
  return article ? `## 网页题面\n${statementHtmlToText(article)}` : '';
}

/** 只接受题目对象，避免误用推荐卡片或站点 SEO description。 */
function findProblem(node: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > 10 || node == null) return null;
  if (typeof node === 'string') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const v = findProblem(child, depth + 1);
      if (v) return v;
    }
    return null;
  }
  if (typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    if (obj.problem && typeof obj.problem === 'object') return obj.problem as Record<string, unknown>;
    if (typeof obj.description === 'string' && ('inputFormat' in obj || 'outputFormat' in obj)) return obj;
    for (const v of Object.values(obj)) {
      const r = findProblem(v, depth + 1);
      if (r) return r;
    }
  }
  return null;
}

/** 按平台派发题面提取 */
function extractStatement(html: string, platform: PlatformId): string {
  // 插件自己解析题面（它最清楚自己站点的 DOM）；没给 extract 就用通用 HTML→文本
  const pluginExtract = getPlatform(platform)?.caps.statement?.extract;
  if (pluginExtract) return pluginExtract(html);
  switch (platform) {
    case 'codeforces':
      return extractCfStatement(html);
    case 'atcoder':
      return extractAtcoderStatement(html);
    case 'luogu':
      return extractLuoguStatement(html);
    default:
      return statementHtmlToText(html);
  }
}

/** 截断题面到预算内，保留开头（题意+约束+样例通常在前半段） */
function truncateStatement(text: string, budget: number): string {
  if (text.length <= budget) return text;
  return `${text.slice(0, budget)}\n（题面过长已截断：仅保留前 ${budget} 字符）`;
}

// ---------- 抓取 + 落库 ----------

async function fetchPage(url: string, fetchFn: typeof fetch, cookie?: string, signal?: AbortSignal): Promise<string> {
  const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]) : AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const origin = new URL(url).origin;
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    requestSignal.throwIfAborted();
    const res = await fetchFn(current, {
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'text/html,application/json',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      redirect: 'manual',
      signal: requestSignal,
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get('location');
      if (!location) throw new Error('重定向缺失目标');
      const next = new URL(location, current);
      if (next.origin !== origin || next.username || next.password) throw new Error('拒绝跨源题面重定向');
      current = next.href;
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  }
  throw new Error('题面重定向次数过多');
}

/**
 * 洛谷页面抓取：必须自行处理 C3VK 反爬挑战（协议同 adapters/luogu.ts 的 fetchWithChallenge，
 * 此处独立实现以免把适配器依赖引到复盘渲染链上）。
 * 首请求 302 回自身并 Set-Cookie 下发新 C3VK（5 分钟有效），带新值重试即 200；
 * `redirect: 'manual'` 是硬要求 —— 跟随的话 302 循环会耗尽 fetch 重定向次数直接抛 fetch failed
 * （实测匿名直连 `https://www.luogu.com.cn/problem/P1001` 就是 fetch failed）。
 * 导出复用：参赛记录的洛谷比赛题目集抓取（participationSources）走同一套反爬协议。
 */
export async function fetchLuoguPage(url: string, fetchFn: typeof fetch, cookie: string, signal?: AbortSignal): Promise<string> {
  let current = cookie;
  for (let attempt = 0; attempt <= 2; attempt += 1) {
    signal?.throwIfAborted();
    if (attempt > 0) await sleep(300); // 重试间限速，避免毫秒级连发触发风控
    const res = await fetchFn(url, {
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'text/html,application/json',
        Referer: 'https://www.luogu.com.cn/',
        ...(current ? { Cookie: current } : {}),
      },
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]) : AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (![301, 302, 303].includes(res.status)) {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.text();
    }
    const fresh = (res.headers.getSetCookie?.() ?? [])
      .map((c) => c.split(';')[0])
      .find((kv) => kv.startsWith('C3VK='));
    if (!fresh) throw new Error('HTTP 302（未下发新 C3VK：可能需要登录）');
    current = current.includes('C3VK=')
      ? current.replace(/C3VK=[^;]*/, fresh)
      : `${current}; ${fresh}`.replace(/^;\s*/, '');
  }
  throw new Error('洛谷反爬挑战重试超限');
}

/**
 * 抓取单题题面并落库。成功返回正文，失败返回 null（退避期内也返回 null）。
 * 缓存永久有效（题面几乎不变），仅 404/改版时失效重取——不主动过期。
 *
 * 两道门槛：
 * 1. **平台支持矩阵**：CF（Cloudflare 拦截）/ 牛客（需登录）/ 计蒜客·QOJ（无公开源）
 *    没有可用 Cookie 或搜索密钥时直接不抓 —— 反复试只会白打网络，且失败原因会写进上下文让 AI 去问用户；
 * 2. **「像题面吗」校验**：命中权限墙/挑战页/导航噪声一律不落库（宁缺毋滥，
 *    导航文字被当成题面喂给模型比没有题面更糟）。
 */
export async function fetchProblemStatement(
  db: Db,
  platform: PlatformId,
  problemKey: string,
  url: string,
  fetchFn: typeof fetch = throttledFetch,
  cookie?: string,
  signal?: AbortSignal,
  searchConfig?: SearchConfig,
): Promise<string | null> {
  // 默认抓「公开可抓」与「尽力抓」的平台；blocked 平台在**用户配置了该平台 Cookie
  // 或 Tavily 搜索密钥**时值得一试（CF 分别走 cf_clearance 或 Extract）。
  // 抓回来一律过 statementLooksValid —— 权限墙/挑战页/导航噪声不落库，
  // 所以"尽力试一次"没有副作用（最坏就是又一条「未取到题面」）。
  const support = statementSupport(platform);
  const hasSearchKey = hasSearchChannel(searchConfig);
  if (support !== 'ok' && support !== 'gated' && !cookie?.trim() && !hasSearchKey) return null;

  const cacheKey = `${platform}:${problemKey}`;
  const backoff = fetchBackoff.get(cacheKey);
  if (backoff && Date.now() < backoff.nextAt) return null;
  // 先占位再请求：同一题在退避窗口内不会被重复请求（复用/并发都挡住）。
  // 失败次数累加 → 指数退避；成功则落库并清掉退避记录（此后由缓存命中挡住，不再发请求）。
  const attempts = (backoff?.attempts ?? 0) + 1;
  fetchBackoff.set(cacheKey, {
    attempts,
    nextAt: Date.now() + statementRetryDelayMs(attempts, cacheKey),
  });

  const invalid = validatePublicFetchUrl(url);
  if (invalid) return null;

  try {
    let text = '';
    if (platform === 'codeforces' && hasSearchKey) {
      const extracted = await executeFetchUrl(url, searchConfig!, undefined, fetchFn);
      signal?.throwIfAborted();
      text = extracted.content.trim();
    }
    if (!statementLooksValid(text)) {
      const html = platform === 'luogu'
        ? await fetchLuoguPage(url, fetchFn, cookie ?? '', signal)
        : await fetchPage(url, fetchFn, cookie, signal);
      signal?.throwIfAborted();
      text = extractStatement(html, platform).trim();
    }
    if (!statementLooksValid(text)) return null; // 登录墙/挑战页/导航噪声：不落库
    // 持久层保存长正文，只有注入模型时才按上下文预算分页/截断。
    const truncated = truncateStatement(text, 120_000);
    db.prepare(
      `INSERT INTO problem_statements (platform, problem_key, text, source_url, fetched_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (platform, problem_key) DO UPDATE SET
         text = excluded.text, source_url = excluded.source_url, fetched_at = excluded.fetched_at`,
    ).run(platform, problemKey, truncated, url, new Date().toISOString());
    fetchBackoff.delete(cacheKey); // 成功即清退避记录：此后由缓存命中挡住，不会再发请求
    return truncated;
  } catch {
    if (signal?.aborted) { fetchBackoff.delete(cacheKey); signal.throwIfAborted(); }
    return null; // 失败静默：退避控制重试频率，不阻断对话
  }
}

// ---------- 读库（纯读，零网络） ----------

/** 读一批题的已缓存题面（Map: problemKey → text） */
export function readProblemStatements(
  db: Db,
  keys: Array<{ platform: PlatformId; problemKey: string }>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const { platform, problemKey } of keys) {
    const row = db
      .prepare('SELECT text FROM problem_statements WHERE platform = ? AND problem_key = ?')
      .get(platform, problemKey) as { text: string } | undefined;
    if (row?.text) out.set(problemKey, row.text);
  }
  return out;
}

// ---------- 题面目标收集（预取与注入共用同一口径） ----------

/** 题面优先级：未通过（最需要复盘）→ 未提交 → 已 AC（也需要，否则只能凭题名编造） */
export type StatementPriority = 'unpassed' | 'unsubmitted' | 'accepted';

export interface StatementTarget {
  problemKey: string;
  /** 题名（有则带上，便于与「逐题提交明细」对齐） */
  title: string | null;
  priority: StatementPriority;
  /** 题目页 URL；null = 该平台/该题没有可抓取的题面来源 */
  url: string | null;
}

/**
 * 收集一场比赛里**所有**需要题面的题（**含赛时已 AC 的题**），按优先级排序。
 *
 * 这是修「已 AC 题被编造题面」的关键：预取与注入共用本函数，保证口径一致——
 * 曾经两处各自只挑「未通过 + 未提交」，已 AC 的题既没抓也没注入，模型却仍被要求
 * 逐题点评，于是顺着题名编出题意。
 */
export function collectStatementTargets(review: ContestReviewData): StatementTarget[] {
  const { contest, submissions, unsubmittedProblems } = review;
  const rowsByKey = new Map<string, typeof submissions>();
  const titleByKey = new Map<string, string | null>();
  const urlByKey = new Map<string, string>();
  for (const s of submissions) {
    const list = rowsByKey.get(s.problemKey);
    if (list) list.push(s);
    else rowsByKey.set(s.problemKey, [s]);
    if (!titleByKey.get(s.problemKey)) titleByKey.set(s.problemKey, s.title ?? null);
    if (s.url && !urlByKey.has(s.problemKey)) urlByKey.set(s.problemKey, s.url);
  }

  const unpassed: StatementTarget[] = [];
  const accepted: StatementTarget[] = [];
  for (const [problemKey, rows] of rowsByKey) {
    const target: StatementTarget = {
      problemKey,
      title: titleByKey.get(problemKey) ?? null,
      priority: rows.some((r) => r.verdict === 'AC') ? 'accepted' : 'unpassed',
      url: urlByKey.get(problemKey) ?? null,
    };
    if (target.priority === 'accepted') accepted.push(target);
    else unpassed.push(target);
  }

  const unsubmitted: StatementTarget[] = [];
  for (const p of unsubmittedProblems) {
    if (rowsByKey.has(p.id)) continue; // 有本地提交的题按提交判定，不重复
    unsubmitted.push({
      problemKey: p.id,
      title: p.title ?? null,
      priority: 'unsubmitted',
      url: problemPageUrl(contest.platform, contest.contestId, contest.url, p),
    });
  }

  return [...unpassed, ...unsubmitted, ...accepted];
}

// ---------- 后台批量预取 ----------

/** 串行链：多场复盘排队抓取，而不是"有在跑就丢弃后一场"（丢的那场题面永远补不上） */
let prefetchChain: Promise<void> = Promise.resolve();
const inFlightContests = new Set<string>();

/**
 * 后台批量预取题面（非阻塞）。覆盖**该场所有能拿到 URL 的题**（未通过 → 未提交 → 已 AC），
 * 已有缓存的跳过；单轮上限 MAX_FETCH_PER_RUN，其余留待下轮。
 * 同一场比赛在飞行中时不重复排队；不同比赛串行排队。
 * 返回排队后的 Promise 供测试等待；调用方（chat 路由）无需等待。
 */
export function prefetchProblemStatementsBackground(
  db: Db,
  review: ContestReviewData,
  fetchFn: typeof fetch = throttledFetch,
  cookies?: Record<string, { cookie?: string }>,
): Promise<void> {
  const contestKey = `${review.contest.platform}:${review.contest.contestId}`;
  if (inFlightContests.has(contestKey)) return prefetchChain;
  inFlightContests.add(contestKey);
  prefetchChain = prefetchChain
    .then(() => prefetchContestStatements(db, review, fetchFn, cookies))
    .catch(() => undefined) // 后台预取失败静默
    .finally(() => {
      inFlightContests.delete(contestKey);
    });
  return prefetchChain;
}

async function prefetchContestStatements(
  db: Db,
  review: ContestReviewData,
  fetchFn: typeof fetch,
  cookies?: Record<string, { cookie?: string }>,
): Promise<void> {
  const { contest } = review;
  const targets = collectStatementTargets(review).filter((t) => t.url);
  let fetched = 0;
  for (const { problemKey, url } of targets) {
    if (fetched >= MAX_FETCH_PER_RUN) break;
    // 已有缓存的题不重抓（题面几乎不变，缓存永久有效）
    const existing = db
      .prepare('SELECT 1 FROM problem_statements WHERE platform = ? AND problem_key = ?')
      .get(contest.platform, problemKey);
    if (existing) continue;
    fetched += 1;
    const cookie = cookies?.[contest.platform]?.cookie;
    await fetchProblemStatement(db, contest.platform, problemKey, url!, fetchFn, cookie);
  }
}

/** 构造未提交题的题目页 URL */
function problemPageUrl(
  platform: PlatformId,
  contestId: string,
  contestUrl: string,
  p: { id: string; index?: string },
): string | null {
  if (platform === 'codeforces' && p.index) {
    return `${contestUrl}/problem/${p.index}`;
  }
  if (platform === 'nowcoder') {
    return `https://ac.nowcoder.com/acm/problem/${p.id}`;
  }
  if (platform === 'atcoder' && p.index) {
    // abc300_a 形式
    const slug = contestId;
    return `https://atcoder.jp/contests/${slug}/tasks/${slug}_${p.index.toLowerCase()}`;
  }
  if (platform === 'luogu') {
    return `https://www.luogu.com.cn/problem/${p.id}`;
  }
  return null;
}

// ---------- 注入到复盘上下文（预算控制 + 空态声明） ----------

/**
 * 将已缓存的题面注入复盘上下文（纯读库，零网络），并**显式声明未取到题面的题**。
 *
 * 两条硬要求：
 * 1. **已 AC 的题也要注入**（预算更小）——复盘要逐题点评，没有题意就只能编造；
 * 2. 任何未注入题面的题都必须在「未取到题面」清单里列名。空态被说清，模型才不会
 *    把"上下文没给"当成"可以顺着题名编"（对齐 renderContestContext 的题目集空态区分）。
 *
 * 每场总量 ≤PER_CONTEST_BUDGET；题多时按优先级丢弃，并说明哪些是被预算丢掉的。
 * 返回内容自带 `### 题面` 标题；无任何目标题时返回空数组。
 */
export function renderStatementSection(
  db: Db,
  review: ContestReviewData,
): string[] {
  const { contest } = review;
  const targets = collectStatementTargets(review);
  if (targets.length === 0) return [];

  const statements = readProblemStatements(
    db,
    targets.map((t) => ({ platform: contest.platform, problemKey: t.problemKey })),
  );

  const lines: string[] = ['### 题面（已落库缓存；用来锚定题意，不要凭题名推测）'];
  const injected = new Set<string>();
  const skippedByBudget: string[] = [];
  let usedBudget = 0;

  // targets 已按优先级排序：未通过 → 未提交 → 已 AC
  for (const target of targets) {
    const text = statements.get(target.problemKey);
    if (!text) continue;
    const perProblem =
      target.priority === 'accepted' ? ACCEPTED_PROBLEM_BUDGET : PER_PROBLEM_BUDGET;
    const body = truncateStatement(text, perProblem);
    if (usedBudget + body.length > PER_CONTEST_BUDGET) {
      skippedByBudget.push(target.problemKey);
      continue;
    }
    usedBudget += body.length;
    injected.add(target.problemKey);
    const label = target.title ? `${target.problemKey} ${target.title}` : target.problemKey;
    lines.push('');
    lines.push(`**${label} 题面：**`);
    lines.push(body);
  }

  const missing = targets.filter((t) => !injected.has(t.problemKey));
  if (missing.length > 0) {
    lines.push('');
    lines.push(
      `**未取到题面（禁止凭题名概括题意、禁止推断考点与卡点）**：${missing.map((t) => t.problemKey).join('、')}`,
    );
    lines.push(
      '（这些题只允许陈述客观事实：提交次数、时间线、结果、AC 语言。要点评思路或卡点，' +
        '先调用 `fetch_url` 读题目链接；读不到就明确写"未取到题面"，不得虚构题意。）',
    );
    const support = statementSupport(contest.platform);
    // 平台压根抓不到（CF 被 Cloudflare 拦 / 计蒜客·QOJ 无源）：明说原因并给出可执行的替代路径，
    // 别写成"正在预取"骗人
    if (support === 'blocked' || support === 'unsupported') {
      lines.push(
        `（本平台题面**无法自动抓取**：${statementUnavailableReason(contest.platform)}。` +
          '这些题的题意与卡点分析必须先拿到题面——请让用户把题面正文粘贴到对话里（或上传截图/文本附件），' +
          '也可以让用户把题目链接的正文复制过来；**不得凭题名硬讲**。）',
      );
    }
    // 尽力抓的平台（牛客部分题目页需登录）：会一直试，抓不到的仍需用户粘贴
    if (support === 'gated') {
      lines.push(
        `（本平台题面为**尽力抓取**：${statementUnavailableReason(contest.platform)}。` +
          '仍取不到的题请让用户把题面粘贴/上传过来，在此之前不得凭题名推断题意。）',
      );
    }
    const attemptable = support === 'ok' || support === 'gated';
    const noUrl = attemptable ? missing.filter((t) => !t.url).map((t) => t.problemKey) : [];
    if (noUrl.length > 0) {
      lines.push(`（${noUrl.join('、')} 缺少题目链接，无法自动抓取题面。）`);
    }
    const pending = attemptable ? missing.filter((t) => t.url).map((t) => t.problemKey) : [];
    if (pending.length > 0) {
      lines.push(
        `（${pending.join('、')} 的题面正在后台按场次预取；落库后下一条消息即会注入，无需重开会话。）`,
      );
    }
    if (skippedByBudget.length > 0) {
      lines.push(
        `（其中 ${skippedByBudget.join('、')} 因题面预算已满（${PER_CONTEST_BUDGET} 字符）未注入，可在追问时单独读取。）`,
      );
    }
  }
  return lines;
}

/** 仅供测试：清空进程内预取状态 */
export function __resetProblemStatementsForTest(): void {
  prefetchChain = Promise.resolve();
  inFlightContests.clear();
  fetchBackoff.clear();
}
