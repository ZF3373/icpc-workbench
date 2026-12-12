/**
 * 官方 OJ 插件的「题面提取」能力（statement.extract）。
 *
 * 主程序抓到题目页 HTML 后交给插件抽取正文（见 server/src/contests/problemStatements.ts
 * 的 `extractStatement`）。这里的提取函数与内置实现逐字同源 —— 插件不能 import 服务端源码，
 * 因此连同 `htmlToText`（server/src/ai/fetch-url.ts）一起复制一份并注明出处。
 * 改动主程序里的对应实现时这里要同步。
 */

/** HTML 转可读文本：移除脚本/样式等噪声块，保留 pre/code 内容，解码常见实体，折叠空白 */
function htmlToText(html: string): string {
  let s = html;
  s = s.replace(/<script\b[\s\S]*?<\/script>/gi, '');
  s = s.replace(/<style\b[\s\S]*?<\/style>/gi, '');
  s = s.replace(/<head\b[\s\S]*?<\/head>/gi, '');
  s = s.replace(/<nav\b[\s\S]*?<\/nav>/gi, '');
  s = s.replace(/<header\b[\s\S]*?<\/header>/gi, '');
  s = s.replace(/<footer\b[\s\S]*?<\/footer>/gi, '');
  s = s.replace(/<noscript\b[\s\S]*?<\/noscript>/gi, '');
  // 块级标签闭合转换行（保留文档结构，pre/code 内容仅去标签保留文本）
  s = s.replace(/<\/(p|div|li|h[1-6]|tr|section|article|blockquote|ul|ol|table)>/gi, '\n');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = decodeEntities(s);
  s = s.replace(/[ \t\f\v]+/g, ' ');
  s = s.replace(/\n[ \t]+/g, '\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

/** 解码常见 HTML 实体 */
function decodeEntities(s: string): string {
  return s
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (entity, code: string) => {
      const n = code[0]?.toLowerCase() === 'x' ? Number.parseInt(code.slice(1), 16) : Number(code);
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : entity;
    })
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

/** 按同名标签的嵌套深度定界，不把公式中的 span/div 当成正文结束 */
function elementBody(html: string, tag: string, attributes: RegExp): string | null {
  const tokens = new RegExp(`<\\/?${tag}\\b[^>]*>`, 'gi');
  let start = -1;
  let depth = 0;
  for (const m of html.matchAll(tokens)) {
    const closing = m[0].startsWith('</');
    if (start < 0) {
      if (!closing && attributes.test(m[0])) {
        start = m.index + m[0].length;
        depth = 1;
      }
    } else {
      depth += closing ? -1 : 1;
      if (depth === 0) return html.slice(start, m.index);
    }
  }
  return null;
}

function statementHtmlToText(html: string): string {
  return htmlToText(
    html
      .replace(/<img\b[^>]*\balt=["']([^"']*)["'][^>]*>/gi, ' $1 ')
      .replace(/<\/pre\s*>/gi, '</p>'),
  );
}

/**
 * AtCoder 题面：`<div id="task-statement">` 内两种语言各一份。
 * 按「语言 span 自身 + 外层 class="lang" 的两个连续 `</span>`」定界，优先英文，退化日文，
 * 再退化整个 task-statement 区块。
 */
export function extractAtcoderStatement(html: string): string {
  for (const cls of ['lang-en', 'lang-ja']) {
    const block = elementBody(html, 'span', new RegExp(`\\bclass=["'][^"']*\\b${cls}\\b[^"']*["']`, 'i'));
    const text = block ? statementHtmlToText(block).trim() : '';
    if (text.length >= 20) return text;
  }
  return statementHtmlToText(elementBody(html, 'div', /\bid=["']task-statement["']/i) ?? '');
}

/** 只接受题目对象，避免误用推荐卡片或站点 SEO description */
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

/**
 * 洛谷题面：在 INITIAL_STATE / lentille-context 的 problem/content 中，按章节组合正文与样例。
 * SSR 页面只读取明确的 `<article>` 题面区块，拒绝把站点导航当正文。
 */
export function extractLuoguStatement(html: string): string {
  const jsonBlocks = [
    ...html.matchAll(/window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/g),
    ...html.matchAll(/<script\b[^>]*\bid=["']lentille-context["'][^>]*>([\s\S]*?)<\/script>/gi),
  ];
  for (const m of jsonBlocks) {
    try {
      const state = JSON.parse(m[1]!) as unknown;
      const problem = findProblem(state);
      if (!problem) continue;
      const content =
        typeof problem.content === 'object' && problem.content !== null
          ? (problem.content as Record<string, unknown>)
          : problem;
      const parts: string[] = [];
      for (const [key, label] of [
        ['background', '题目背景'],
        ['description', '题目描述'],
        ['inputFormat', '输入格式'],
        ['outputFormat', '输出格式'],
        ['hint', '说明与约束'],
      ] as const) {
        const value =
          content[key] ||
          (key === 'inputFormat' ? content.formatI : key === 'outputFormat' ? content.formatO : undefined);
        if (typeof value === 'string' && value) parts.push(`## ${label}\n${value}`);
      }
      const samples = problem.samples ?? content.samples;
      if (Array.isArray(samples)) {
        for (const [i, sample] of samples.entries()) {
          if (Array.isArray(sample) && sample.every((s) => typeof s === 'string')) {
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
  const article = elementBody(html, 'article', /<article\b/i);
  return article ? `## 网页题面\n${statementHtmlToText(article)}` : '';
}
