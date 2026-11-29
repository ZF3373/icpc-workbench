import type { PlatformId } from '../../../shared/src/index.ts';
import { splitVjudgeProblemSlug, vjudgeIdentity } from '../adapters/vjudgeIdentity.ts';

/**
 * 题单文本解析（issue #4 题单整理）：用户从平台题单页复制的题目列表粘贴进来，
 * 逐行识别平台与题号。识别规则：
 * 1. URL 优先：洛谷 / CF / CF Gym / AtCoder / 代码源(Hydro) / 牛客 / 力扣 / VJudge 转发链接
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
    // contest 与 problemset 两种链接都要拼出规范键 1234A
    re: /codeforces\.com\/(?:contest\/(\d+)\/problem|problemset\/problem\/(\d+))\/([A-Za-z0-9]+)/,
    platform: 'codeforces',
    key: (m) => `${m[1] ?? m[2]}${m[3]}`.toUpperCase(),
  },
  {
    // Codeforces Gym 题目链接：codeforces.com/gym/104821/problem/A → key 104821A
    re: /codeforces\.com\/gym\/(\d+)\/problem\/([A-Za-z0-9]+)/,
    platform: 'codeforces',
    key: (m) => `${m[1]}${m[2]}`.toUpperCase(),
  },
  { re: /atcoder\.jp\/contests\/[a-z0-9-]+\/tasks\/([a-z0-9_-]+)/, platform: 'atcoder', key: (m) => m[1].toLowerCase() },
  { re: /bs\.daimayuan\.top\/p\/(\d+)/, platform: 'daimayuan', key: (m) => m[1] },
  { re: /oj\.daimayuan\.top\/(?:problem|course\/\d+)\/(\d+)/, platform: 'daimayuan', key: (m) => m[1] },
  // 曙梦 OJ（Hydro）：题目页 /p/{pid}，pid 是语义题号（AAA1000 / thu1001），与同步、题库同键
  { re: /oj\.shumeng\.tech\/p\/([A-Za-z0-9_]+)/i, platform: 'shumeng', key: (m) => m[1] },
  { re: /ac\.nowcoder\.com\/acm\/problem\/(\d+)/, platform: 'nowcoder', key: (m) => m[1] },
  // 计蒜客比赛题：www.jisuanke.com/contest/37176/problem/12345 → key 37176-12345（与同步适配器同键）
  { re: /jisuanke\.com\/contest\/(\d+)\/problem\/([A-Za-z0-9_-]+)/, platform: 'jisuanke', key: (m) => `${m[1]}-${m[2]}` },
  // 计蒜客题库题：www.jisuanke.com/problem/T1001 → key T1001（与题库拉取同键）
  { re: /jisuanke\.com\/problem\/(T\d+)/, platform: 'jisuanke', key: (m) => m[1] },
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
function parseVJudgeUrl(line: string): { platform: PlatformId; problemKey: string; url?: string; rest: string } | null {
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
  // 地址一律取**身份自带的规范地址**，不用用户贴进来的原串：
  // - 已接入的 OJ → 原站地址（同步落原站链接，导入若留 VJudge 转发链接，同一道题就有
  //   两个地址，且转发链接在部分 OJ 上还要登录 VJudge 才跳得过去）；
  // - 本应用没有的 OJ → 规范字面量的 VJudge 链接（用户贴的可能是简写
  //   `LOJ-102`，落库键却是 `LibreOJ-102`，链接跟着键走才不会自相矛盾）。
  // 同步侧（adapters/vjudge.ts）走的是同一个 identity，两侧地址因此天然一致。
  const url = identity.url;
  // rest 同样移除完整 URL，避免 scheme/www. 残留成假标题
  return { platform: identity.platform, problemKey: identity.problemKey, url, rest: line.replace(url, ' ').replace(m[0], ' ') };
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

export function parseProblemListText(raw: string): ParsedProblemLine[] {
  const out: ParsedProblemLine[] = [];
  const seen = new Set<string>();
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let hit: { platform: PlatformId; problemKey: string; url?: string; rest: string } | null = null;

    for (const p of URL_PATTERNS) {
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
    // VJudge 转发链接：vjudge.net/problem/Gym-104821A 等，映射回原始平台
    if (!hit) {
      const vj = parseVJudgeUrl(line);
      if (vj) hit = vj;
    }
    if (!hit) {
      // 逐 token 找题号（行首编号如 "1. P1001 两遍" 先剥掉序号）
      const tokens = line.replace(/^\d+[.、)]\s*/, '').split(/[\s,，;；\t|]+/).filter(Boolean);
      for (const token of tokens) {
        const m = matchKeyToken(token);
        if (m) {
          hit = { ...m, rest: line.replace(token, ' ') };
          break;
        }
      }
      // 行内只有一个纯数字（代码源题号习惯写法）且行较短 → 代码源
      if (!hit && tokens.length <= 3 && /^\d{1,6}$/.test(tokens[0] ?? '')) {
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
