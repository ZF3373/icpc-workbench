import type { PlatformId } from '../../../shared/src/index.ts';
import {
  canonicalVjudgeOj,
  splitVjudgeProblemSlug,
  vjudgeIdentity,
  vjudgeProblemUrl,
} from '../adapters/vjudgeIdentity.ts';
import { listPlatforms, type PlatformEntry } from '../platform/index.ts';

/**
 * 题单文本解析（issue #4 题单整理）：用户从平台题单页复制的题目列表粘贴进来，
 * 逐行识别平台与题号。识别规则：
 * 1. 平台范围由运行时已加载（已安装且启用）的 OJ 插件决定：只识别这些平台的链接与题号；
 *    链接优先交给插件可选的 parseProblemUrl，未声明时按插件清单声明的域名 + 通用题目路由解析，
 *    再回退到内置 URL 规则（同样受已安装平台门控）；VJudge 转发链接仅在 VJudge 插件已加载时识别
 * 2. 常见题号写法：P1001（洛谷）、CF1234A / 1234A（Codeforces）、abc300_a（AtCoder）、
 *    #7 / 纯数字（代码源 Hydro 题库为纯数字 id，行内无其他平台线索时归属代码源）
 * 3. 标题 = 行内去掉题号/URL 后的剩余文本
 * 无法识别的行跳过（调用方按行号给出未识别提示）。
 */

export interface ParsedProblemLine {
  platform: PlatformId;
  problemKey: string;
  title?: string;
  url?: string;
  /** 原始行号（1 起），供导入结果反馈 */
  line: number;
}

interface UrlPattern {
  re: RegExp;
  platform: PlatformId;
  /** 从捕获组取题号；可选归一化 */
  key: (m: RegExpMatchArray) => string;
}

const URL_PATTERNS: UrlPattern[] = [
  { re: /(?:www\.)?nowcoder\.com\/practice\/([a-f0-9]{32})/i, platform: 'nowcoder', key: m => 'practice:' + m[1].toLowerCase() },
  {
    re: /luogu\.com\.cn\/problem\/([A-Za-z0-9_]+)/,
    platform: 'luogu',
    key: (m) => (/^AT_/i.test(m[1]) ? m[1].toLowerCase() : m[1].toUpperCase()), // 洛谷 AT_ 远程题号保持小写
  },
  {
    // contest 链接：codeforces.com/contest/1234/problem/A → 1234A
    re: /codeforces\.com\/contest\/(\d+)\/problem\/([A-Za-z0-9]+)/,
    platform: 'codeforces',
    key: (m) => `${m[1]}${m[2]}`.toUpperCase(),
  },
  {
    // problemset 链接两种写法：/problemset/problem/1234/A 与适配器退化分支生成的 /problemset/problem/4A
    re: /codeforces\.com\/problemset\/problem\/(?:(\d+)\/([A-Za-z0-9]+)|([A-Za-z0-9]+))/,
    platform: 'codeforces',
    key: (m) => (m[2] ? `${m[1]}${m[2]}` : m[3]!).toUpperCase(),
  },
  {
    // Codeforces Gym 题目链接：codeforces.com/gym/104821/problem/A → key 104821A
    re: /codeforces\.com\/gym\/(\d+)\/problem\/([A-Za-z0-9]+)/,
    platform: 'codeforces',
    key: (m) => `${m[1]}${m[2]}`.toUpperCase(),
  },
  // 比赛内题目链接，以及适配器 problemUrl 生成的 /tasks/{key} 短链接
  { re: /atcoder\.jp\/(?:contests\/[a-z0-9-]+\/)?tasks\/([a-z0-9_-]+)/i, platform: 'atcoder', key: (m) => m[1].toLowerCase() },
  { re: /bs\.daimayuan\.top\/p\/(\d+)/, platform: 'daimayuan', key: (m) => m[1] },
  { re: /oj\.daimayuan\.top\/(?:problem|course\/\d+)\/(\d+)/, platform: 'daimayuan', key: (m) => m[1] },
  // 曙梦 OJ（Hydro）：题目页 /p/{pid}，pid 是语义题号（AAA1000 / thu1001），与同步、题库同键
  { re: /oj\.shumeng\.tech\/p\/([A-Za-z0-9_]+)/i, platform: 'shumeng', key: (m) => m[1] },
  // DashOJ（Hydro）：适配器生成的 /p/{pid} 与旧站 /problem/{pid} 两种形态
  { re: /(?:www\.)?dashoj\.com\/p\/([A-Za-z0-9_-]+)/i, platform: 'dashoj', key: (m) => m[1] },
  { re: /(?:www\.)?oj\.dashoj\.com\/problem\/([A-Za-z0-9_-]+)/i, platform: 'dashoj', key: (m) => m[1] },
  { re: /(?:ac|www)\.nowcoder\.com\/acm\/problem\/(\d+)/, platform: 'nowcoder', key: (m) => m[1] },
  // 计蒜客比赛题：www.jisuanke.com/contest/37176/problem/12345 → key 37176-12345（与同步适配器同键）
  { re: /jisuanke\.com\/contest\/(\d+)\/problem\/([A-Za-z0-9_-]+)/, platform: 'jisuanke', key: (m) => `${m[1]}-${m[2]}` },
  // 计蒜客题库题：www.jisuanke.com/problem/T1001 → key T1001（与题库拉取同键）
  { re: /jisuanke\.com\/problem\/([A-Za-z0-9_-]+)/, platform: 'jisuanke', key: (m) => (/^T\d+$/i.test(m[1]) ? m[1].toUpperCase() : m[1]) },
  // 力扣题单：slug 即 problemKey（同步/题库同键）。cn 为接入平台，com 链接同 slug 一并识别
  { re: /leetcode\.cn\/problems\/([a-z0-9_-]+)/i, platform: 'leetcode', key: (m) => m[1].toLowerCase() },
  { re: /leetcode\.com\/problems\/([a-z0-9_-]+)/i, platform: 'leetcode', key: (m) => m[1].toLowerCase() },
  // QOJ 比赛内题目：qoj.ac/contest/3588/problem/17753 → key 3588-17753（与同步适配器同键）
  { re: /qoj\.ac\/contest\/(\d+)\/problem\/([A-Za-z0-9_]+)/i, platform: 'qoj', key: (m) => `${m[1]}-${m[2]}` },
  // QOJ 题库题目：qoj.ac/problem/9242 → key 9242（与同步适配器同键）
  { re: /qoj\.ac\/problem\/([A-Za-z0-9_]+)/i, platform: 'qoj', key: (m) => m[1] },
  // PTA（拼题A）**现行**的题目页路由（本应用生成的就是这种，也是站点自己列表里的链接）：
  //   pintia.cn/problem-sets/{ps}/exam/problems/type/{type}?problemSetProblemId={psp}
  // 题目 id 在**查询参数**里，不在路径段 —— 因此正则必须把 `?...problemSetProblemId=` 一起吃进来，
  // 否则 m[0] 不含查询串、url 还原也会断在路径上。type 取任意序数（编程题 7）。
  {
    re: /pintia\.cn\/problem-sets\/(\d+)\/exam\/problems\/type\/\d+\?[^\s]*\bproblemSetProblemId=(\d+)/i,
    platform: 'pta',
    key: (m) => `${m[1]}-${m[2]}`,
  },
  // PTA 老式链接：pintia.cn/problem-sets/{ps}/problems/{psp} 与 /exam-problems/{psp} 两种写法并存
  //（这类路径现在点开会被 SPA 渲染成 404，但历史题单/别人文档里仍可能贴，仍需能认出来）
  { re: /pintia\.cn\/problem-sets\/(\d+)\/problems\/(\d+)/i, platform: 'pta', key: (m) => `${m[1]}-${m[2]}` },
  { re: /pintia\.cn\/problem-sets\/(\d+)\/exam-problems?\/(\d+)/i, platform: 'pta', key: (m) => `${m[1]}-${m[2]}` },
];

/**
 * VJudge 转发链接：vjudge.net/problem/{OJ}-{ID}
 *
 * 身份口径唯一真源是 adapters/vjudgeIdentity.ts 的 vjudgeIdentity（与 VJudge 同步适配器共用，
 * 避免「同步落一种身份、URL 导入落另一种身份」）：
 * - 本应用**有**的 OJ 映射回原平台：CodeForces-1234A → codeforces/1234A、
 *   Gym-104821A → codeforces/104821A、洛谷-P1001 → luogu/P1001、
 *   AtCoder-abc300_a → atcoder/abc300_a、QOJ-9242 → qoj/9242
 * - 本应用**没有**的 OJ（SPOJ / HDU / Toph / CSES …）→ vjudge/{规范 OJ}-{题号}，
 *   用 VJudge 的链接。旧实现在这里返回 null 把行丢掉，于是「用户从 VJudge 复制的题单里
 *   一半的题直接消失」，而这些题恰恰只有 VJudge 有数据。
 */
function parseVJudgeUrl(line: string, ctx: ParseContext): { platform: PlatformId; problemKey: string; url?: string; rest: string } | null {
  // VJudge 链接只在 VJudge 插件已安装并加载时支持
  if (!ctx.installed.has('vjudge')) return null;
  // 先解码再匹配：vjudgeProblemUrl 用 encodeURIComponent 生成链接，
  // 洛谷键会写成 problem/%E6%B4%9B%E8%B0%B7-P1001，正则若只认原字符，
  // 「应用自己生成的链接粘回『通过链接添加』」就会识别失败（往返断裂）。
  let decoded = line;
  try { decoded = decodeURIComponent(line); } catch { /* 非法编码按原样匹配 */ }
  // OJ 标识与题号都可能带连字符（Z-Trening-1000 / Toph-make-it-big /
  // OpenJ_NOI-CH0106-02），故整体取路径段交给 splitVjudgeProblemSlug 按登记表最长前缀拆解
  const m = decoded.match(/vjudge\.net\/problem\/([^\s/?#"'<>]+)/);
  if (!m) return null;
  const parts = splitVjudgeProblemSlug(m[1]);
  if (!parts) return null;
  const identity = vjudgeIdentity(parts.oj, parts.id);
  if (!identity) return null;
  // 目标 OJ 插件未安装/已卸载：若 VJudge 插件可用，则回退到 VJudge 自己的题目身份
  const targetInstalled = identity.platform === 'vjudge' || ctx.installed.has(identity.platform);
  const resolved = targetInstalled
    ? identity
    : (() => {
        const canonical = canonicalVjudgeOj(parts.oj) ?? parts.oj;
        const problemKey = canonical + '-' + parts.id;
        return { platform: 'vjudge' as PlatformId, problemKey, url: vjudgeProblemUrl(problemKey) };
      })();
  // 地址一律取**身份自带的规范地址**，不用用户贴进来的原串：
  // - 已接入的 OJ → 原站地址（同步落原站链接，导入若留 VJudge 转发链接，同一道题就有
  //   两个地址，且转发链接在部分 OJ 上还要登录 VJudge 才跳得过去）；
  // - 本应用没有的 OJ → 规范字面量的 VJudge 链接（用户贴的可能是简写
  //   `LOJ-102`，落库键却是 `LibreOJ-102`，链接跟着键走才不会自相矛盾）。
  // 同步侧（adapters/vjudge.ts）走的是同一个 identity，两侧地址因此天然一致。
  const url = resolved.url;
  // rest 同样移除完整 URL，避免 scheme/www. 残留成假标题
  if (!ctx.installed.has(resolved.platform)) return null;
  return { platform: resolved.platform, problemKey: resolved.problemKey, url, rest: line.replace(url, ' ').replace(m[0], ' ') };
}

export interface ParseProblemListOptions {
  /** 可识别平台 id 集合；缺省使用运行时已加载（已安装且启用）的 OJ 插件平台 */
  installedPlatforms?: Iterable<string>;
}

interface ParseContext {
  installed: Set<string>;
  entries: PlatformEntry[];
  pluginParsers: Array<{
    platform: string;
    parse: NonNullable<PlatformEntry['caps']['parseProblemUrl']>;
  }>;
  genericTargets: Array<{ platform: string; hosts: string[] }>;
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^www\./, '');
}

function platformHosts(entry: PlatformEntry): string[] {
  const hosts = new Set<string>();
  for (const host of Object.keys(entry.hosts)) {
    const normalized = normalizeHost(host);
    if (normalized) hosts.add(normalized);
  }
  try {
    const homepage = new URL(entry.meta.homepage);
    const normalized = normalizeHost(homepage.hostname);
    if (normalized) hosts.add(normalized);
  } catch {
    // 清单校验已保证 homepage 是合法 http(s) 地址，这里只做防御
  }
  return [...hosts];
}

function hostMatches(hostname: string, hosts: string[]): boolean {
  const normalized = normalizeHost(hostname);
  if (!normalized) return false;
  return hosts.some((host) => normalized === host || normalized.endsWith('.' + host));
}

/** 从一行中提取候选 URL（带 scheme 的完整链接，以及无 scheme 的域名/路径写法） */
function urlCandidates(line: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    const clean = raw.replace(/[）)\]}>，,。；;]+$/u, '');
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  };
  for (const match of line.matchAll(/https?:\/\/[^\s，,；;]+/gi)) push(match[0]);
  for (const token of line.split(/\s+/)) {
    if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+\//i.test(token)) push('https://' + token);
  }
  return out;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** 通用题目链接题号提取：覆盖常见 OJ 题目路由，供未单独声明解析规则的已安装插件使用 */
function genericProblemKey(url: URL): string | null {
  const segments = url.pathname.split('/').filter(Boolean).map(decodeSegment);
  const psp = url.searchParams.get('problemSetProblemId')?.trim();
  if (psp && segments[0] === 'problem-sets' && segments[1]) return segments[1] + '-' + psp;
  if (segments[0] === 'problem-sets' && segments[1]) {
    const idx = segments.findIndex(
      (segment, i) => i > 1 && (segment === 'problems' || segment === 'exam-problems' || segment === 'exam-problem'),
    );
    if (idx > 0 && segments[idx + 1]) return segments[1] + '-' + segments[idx + 1];
  }
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!.toLowerCase();
    if (
      (segment === 'contest' || segment === 'contests') &&
      segments[i + 1] &&
      (segments[i + 2]?.toLowerCase() === 'problem' || segments[i + 2]?.toLowerCase() === 'problems') &&
      segments[i + 3]
    ) {
      return segments[i + 1] + '-' + segments[i + 3];
    }
    if (
      (segment === 'p' || segment === 'problem' || segment === 'problems' || segment === 'task' || segment === 'tasks' ||
        segment === 'question' || segment === 'challenge' || segment === 'practice') &&
      segments[i + 1]
    ) {
      return segments[i + 1]!;
    }
  }
  for (const key of ['problemId', 'problem_id', 'pid']) {
    const value = url.searchParams.get(key)?.trim();
    if (value) return value;
  }
  const last = segments[segments.length - 1];
  if (
    last &&
    segments.some((segment) => /^(problem|problems|task|tasks|challenge|question|exercise|practice|p)$/i.test(segment)) &&
    /^[A-Za-z0-9_.:-]{1,80}$/.test(last)
  ) {
    return last;
  }
  return null;
}

function buildParseContext(opts: ParseProblemListOptions): ParseContext {
  const entries = listPlatforms();
  const installed = opts.installedPlatforms === undefined
    ? new Set(entries.map((entry) => entry.id))
    : new Set(opts.installedPlatforms);
  const active = entries.filter((entry) => installed.has(entry.id));
  const pluginParsers = active.flatMap((entry) => {
    const parse = entry.caps.parseProblemUrl;
    return typeof parse === 'function' ? [{ platform: entry.id, parse }] : [];
  });
  const genericTargets = active
    .filter((entry) => entry.id !== 'vjudge')
    .map((entry) => ({ platform: entry.id, hosts: platformHosts(entry) }));
  return { installed, entries: active, pluginParsers, genericTargets };
}

function parseByPlugin(
  line: string,
  ctx: ParseContext,
): { platform: PlatformId; problemKey: string; url?: string; rest: string } | null {
  if (ctx.pluginParsers.length === 0) return null;
  const candidates = urlCandidates(line);
  const inputs = candidates.length > 0 ? candidates : [line.trim()];
  for (const target of ctx.pluginParsers) {
    for (const input of inputs) {
      let result: { problemKey: string; url?: string } | null = null;
      try {
        result = target.parse(input);
      } catch {
        continue; // 单个插件解析失败不影响其余平台
      }
      const problemKey = result?.problemKey?.trim();
      if (!problemKey) continue;
      const url = result?.url ?? (input.startsWith('http') ? input : undefined);
      return { platform: target.platform, problemKey, ...(url ? { url } : {}), rest: line.replace(input, ' ') };
    }
  }
  return null;
}

function parseGenericUrl(
  line: string,
  ctx: ParseContext,
): { platform: PlatformId; problemKey: string; url?: string; rest: string } | null {
  const candidates = urlCandidates(line);
  if (candidates.length === 0) return null;
  for (const candidate of candidates) {
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      continue;
    }
    for (const target of ctx.genericTargets) {
      if (!ctx.installed.has(target.platform)) continue;
      if (!hostMatches(parsed.hostname, target.hosts)) continue;
      const problemKey = genericProblemKey(parsed)?.trim();
      if (!problemKey || problemKey.length > 120) continue;
      return { platform: target.platform, problemKey, url: parsed.href, rest: line.replace(candidate, ' ') };
    }
  }
  return null;
}

const CF_KEY_RE = /^(?:CF)?(\d{1,6}[A-Z][0-9]?)$/i;
const LUOGU_KEY_RE = /^(?:P|B|CF|AT|SP|U)\d{1,7}[A-Za-z]?$/;
/** 洛谷远程题号（AT_abc300_a / CF_1000A 等，带下划线前缀） */
const LUOGU_REMOTE_KEY_RE = /^(AT|CF|P|B|SP|U)_[A-Za-z0-9_]+$/;
const ATCODER_KEY_RE = /^(abc|arc|agc|apan[a-z]*)\d{3,4}_[a-z]\d?$/i;

/** 从一行文本识别平台题号（无 URL 时） */
function matchKeyToken(token: string): { platform: PlatformId; problemKey: string } | null {
  const cf = token.match(CF_KEY_RE);
  if (cf) return { platform: 'codeforces', problemKey: `${cf[1]}`.toUpperCase() };
  if (LUOGU_KEY_RE.test(token)) return { platform: 'luogu', problemKey: token.toUpperCase() };
  const remote = token.match(LUOGU_REMOTE_KEY_RE);
  if (remote) {
    // AT_ 前缀为洛谷对 AtCoder 远程题的写法（AT_ 保持大写，后半段小写）；其余前缀大写
    return {
      platform: 'luogu',
      problemKey: remote[1] === 'AT' ? `AT_${token.slice(3).toLowerCase()}` : token.toUpperCase(),
    };
  }
  if (ATCODER_KEY_RE.test(token)) return { platform: 'atcoder', problemKey: token.toLowerCase() };
  // 计蒜客题库题裸题号（T1001）；不含 URL 时不与其它平台规则冲突（T+纯数字仅计蒜客使用）
  if (/^T\d+$/.test(token)) return { platform: 'jisuanke', problemKey: token.toUpperCase() };
  return null;
}

const NOISE_RE = /[|·•\-–—[\](){}]+|\d+[.:、)]?$/g;

/** 清洗标题：去掉编号回显、行首序号、多余分隔符与空白 */
function cleanTitle(raw: string): string | undefined {
  const t = raw
    // URL 识别只吃掉域名路径段，scheme（"https://"）会残留在 rest 里——纯 URL 行会把它
    // 当成题名入库，前端整列显示为 https://。这里统一剥掉。
    .replace(/https?:\/\//gi, ' ')
    .replace(NOISE_RE, ' ')
    .replace(/^\s*\d+[.、)]\s*/, '') // 行首序号（"1. 两遍"）
    .replace(/\s+/g, ' ')
    .trim();
  return t.length >= 2 ? t : undefined;
}

export function parseProblemListText(raw: string, opts: ParseProblemListOptions = {}): ParsedProblemLine[] {
  const ctx = buildParseContext(opts);
  const out: ParsedProblemLine[] = [];
  const seen = new Set<string>();
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let hit: { platform: PlatformId; problemKey: string; url?: string; rest: string } | null = null;

    hit = parseByPlugin(line, ctx);
    if (!hit) {
    for (const p of URL_PATTERNS) {
      if (!ctx.installed.has(p.platform)) continue;
      const m = line.match(p.re);
      if (m) {
        // 还原带 scheme 的完整链接（题单粘贴时常带 https:// 前缀）
        const urlsInLine = [...line.matchAll(/https?:\/\/[^\s，,；;]+/g)].map((x) => x[0]);
        const url = urlsInLine.find((u) => u.includes(m[0])) ?? (m[0].startsWith('http') ? m[0] : `https://${m[0]}`);
        // rest 从行中移除**完整 URL**：只移除匹配段会把 scheme/www. 残留成假标题
          hit = { platform: p.platform, problemKey: p.key(m), url, rest: line.replace(url, ' ').replace(m[0], ' ') };
          break;
        }
      }
    }
    // VJudge 转发链接：vjudge.net/problem/Gym-104821A 等，映射回原始平台
    if (!hit) {
      const vj = parseVJudgeUrl(line, ctx);
      if (vj) hit = vj;
    }
    if (!hit) hit = parseGenericUrl(line, ctx);
    if (!hit) {
      // 逐 token 找题号（行首编号如 "1. P1001 两遍" 先剥掉序号）
      const tokens = line.replace(/^\d+[.、)]\s*/, '').split(/[\s,，;；\t|]+/).filter(Boolean);
      for (const token of tokens) {
        const m = matchKeyToken(token);
        if (m && ctx.installed.has(m.platform)) {
          hit = { ...m, rest: line.replace(token, ' ') };
          break;
        }
      }
      // 行内只有一个纯数字（代码源题号习惯写法）且行较短 → 代码源
      if (!hit && ctx.installed.has('daimayuan') && tokens.length <= 3 && /^\d{1,6}$/.test(tokens[0] ?? '')) {
        hit = { platform: 'daimayuan', problemKey: tokens[0], rest: line.replace(tokens[0], ' ') };
      }
    }
    if (!hit) continue; // 未识别行跳过

    const key = `${hit.platform}:${hit.problemKey}`;
    if (seen.has(key)) continue; // 题单内去重
    seen.add(key);
    const title = cleanTitle(hit.rest);
    out.push({
      platform: hit.platform,
      problemKey: hit.problemKey,
      ...(title ? { title } : {}),
      ...(hit.url ? { url: hit.url } : {}),
      line: i + 1,
    });
  }
  return out;
}
