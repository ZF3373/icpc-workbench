import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { renderMarkdownToTypst } from './markdownTypst.ts';
import { typstString } from './typstEscape.ts';
import { templateTierLabel } from '../../../shared/src/index.ts';
import type { ExportBundle } from '../routes/templates.ts';
import { SERVER_ROOT } from '../server-root.ts';

export { typstString };

export const TYPST_VERSION = '0.15.1';

const EXPORT_STATUS_LABEL: Record<string, string> = {
  todo: '未学',
  learning: '学习中',
  mastered: '已掌握',
};

/**
 * 简约版式：除链接外不用彩色，层级只靠字号、字重与灰度区分。
 * 星标同样降为灰阶——满星深灰、空星浅灰，不与正文抢注意力。
 */
const difficultyStars = (difficulty: number): string =>
  `#text(fill: luma(75))[${'★'.repeat(difficulty)}]` +
  (difficulty < 5 ? `#text(fill: luma(205))[${'☆'.repeat(5 - difficulty)}]` : '');

const text = (value: string): string => `#text(${typstString(value)})`;

/** 次要信息（段位 / 状态）统一降为灰字，不做色块。 */
const muted = (value: string): string => `#text(fill: luma(100))[${text(value)}]`;

const tierText = (difficulty: number): string =>
  `${difficultyStars(difficulty)} #h(3pt) ${muted(templateTierLabel(difficulty))}`;

const statusText = (status: string): string => muted(EXPORT_STATUS_LABEL[status] ?? status);

/**
 * 小节标签（思路与备注 / 模板代码等），自产字符串，不涉及用户内容。
 *
 * 走 heading 而非裸文本：Typst 的标题自带「不与后文分页」的行为，标签因此
 * 不会孤零零留在页底；outlined: false 保证它不会混进目录。
 * 样式写死在标题体内（加粗近黑），与笔记里的 ## 小标题（半粗灰）拉开层级。
 */
const sectionHeading = (value: string): string =>
  `#heading(level: 4, outlined: false)[#text(weight: 700, fill: rgb("#1f2328"))[${text(value)}]]`;

const typstBinaryName = process.platform === 'win32' ? 'typst.exe' : 'typst';

let bundledTypst: Buffer | null = null;

/** SEA 启动时注入内嵌的 Typst 二进制；开发模式不需要调用。 */
export function setBundledTypstBinary(data: Buffer): void {
  bundledTypst = Buffer.from(data);
}

function platformKey(): string {
  const key = `${process.platform}-${process.arch}`;
  if (
    key === 'win32-x64' ||
    key === 'win32-arm64' ||
    key === 'darwin-arm64' ||
    key === 'darwin-x64' ||
    key === 'linux-x64' ||
    key === 'linux-arm64'
  ) {
    return key;
  }
  throw new Error(`当前平台暂不支持 Typst 导出：${key}`);
}

function vendoredTypstPath(): string {
  // 锚定 server 根而非模块目录：bundle 后本模块落在 server/dist/sea.cjs，
  // 用 import.meta.dirname 向上两级会指到 /app（镜像里没有 vendor/typst）
  return path.join(SERVER_ROOT, 'vendor', 'typst', platformKey(), `v${TYPST_VERSION}`, typstBinaryName);
}

function extractBundledTypst(dataDir: string): string {
  const targetDir = path.join(dataDir, 'typst-bin', `v${TYPST_VERSION}-${process.platform}-${process.arch}`);
  const target = path.join(targetDir, typstBinaryName);
  if (fs.existsSync(target)) return target;

  fs.mkdirSync(targetDir, { recursive: true });
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, bundledTypst!);
  if (process.platform !== 'win32') fs.chmodSync(temp, 0o755);
  try {
    fs.renameSync(temp, target);
  } catch (error) {
    if (fs.existsSync(target)) {
      fs.rmSync(temp, { force: true });
      return target;
    }
    throw error;
  }
  return target;
}

/** 依次查找显式配置、SEA 内嵌、开发目录中的 Typst 可执行文件。 */
export function resolveTypstBinary(dataDir: string = path.join(os.tmpdir(), 'icpc-typst')): string {
  const explicit = process.env.TYPST_BIN?.trim();
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`TYPST_BIN 指向的文件不存在：${explicit}`);
    return explicit;
  }
  if (bundledTypst) return extractBundledTypst(dataDir);

  const vendored = vendoredTypstPath();
  if (fs.existsSync(vendored)) return vendored;

  throw new Error(
    `未找到 Typst ${TYPST_VERSION} 编译器。开发环境请先运行 npm run prepare:typst。`,
  );
}

function runTypst(binary: string, args: string[], cwd: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      args,
      { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (!error) {
          resolve();
          return;
        }
        const detail = String(stderr ?? '').trim().slice(-2000);
        reject(new Error(detail ? `Typst 编译失败：${detail}` : `Typst 编译失败：${error.message}`));
      },
    );
  });
}

/** 将 Typst 源编译成 PDF 字节；临时目录无论成功失败都会清理。 */
export async function compileTypstToPdf(
  source: string,
  options: { dataDir?: string; typstBin?: string; timeoutMs?: number } = {},
): Promise<Buffer> {
  const binary = options.typstBin ?? resolveTypstBinary(options.dataDir);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icpc-typst-'));
  const input = path.join(dir, 'templates.typ');
  const output = path.join(dir, 'templates.pdf');
  try {
    fs.writeFileSync(input, source, 'utf8');
    await runTypst(
      binary,
      ['compile', '--root', dir, input, output],
      dir,
      options.timeoutMs ?? 60_000,
    );
    return fs.readFileSync(output);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 版式
// ---------------------------------------------------------------------------

type CustomExportItem = ExportBundle['customTemplates'][number];
type BuiltinExportItem = ExportBundle['builtinNotes'][number];

/** 条目之间只靠标题的左侧色条与间距分隔：不画横线，避免横线被挤到页首变成孤线。 */
const ENTRY_SEPARATOR = '\n\n';

/**
 * 页面、字体与全局元素样式。
 *
 * 版式取向：简约 + 易查。除链接外不用彩色，层级只靠字号、字重与灰度；
 * 正文与代码比常见导出略大、行距略宽，条目之间用一条浅灰细线断开。
 * 注意：测试对其中几行有精确断言（`#set text(\n  font:`、`breakable: true,`、
 * `#counter(page).display`），调整时保持这些片段原样。
 */
function pageSetup(): string[] {
  return [
    '#set page(',
    '  paper: "a4",',
    '  margin: (x: 20mm, y: 20mm),',
    '  header: context {',
    '    if counter(page).get().first() > 1 [',
    '      #set align(right)',
    '      #set text(size: 8pt, fill: luma(150))',
    '      ICPC 算法模板库',
    '    ]',
    '  },',
    '  footer: context [',
    '    #set align(center)',
    '    #set text(size: 8pt, fill: luma(140))',
    '    #counter(page).display("第 1 页 / 共 1 页", both: true)',
    '  ],',
    ')',
    '#set text(',
    '  font: ("Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "SimSun", "DejaVu Sans"),',
    '  size: 10.5pt,',
    '  lang: "zh",',
    '  region: "cn",',
    ')',
    '#set par(justify: true, leading: 0.85em, spacing: 0.9em)',
    // 标题层级：条目本身是 level 3，笔记内的小标题落在 4~6 级，逐级收紧。
    '#show heading.where(level: 1): set text(size: 18pt, weight: 700, fill: rgb("#1f2328"))',
    '#show heading.where(level: 2): set text(size: 13.5pt, weight: 700, fill: rgb("#1f2328"))',
    '#show heading.where(level: 2): set block(above: 1.9em, below: 0.7em)',
    '#show heading.where(level: 3): set text(size: 12pt, weight: 700, fill: rgb("#1f2328"))',
    // 条目标题上方一条浅灰细线：细线属于标题块的一部分，会随标题一起换页，
    // 不会像独立分隔线那样被挤到页首变成孤线。
    '#show heading.where(level: 3): set block(',
    '  above: 1.8em,',
    '  below: 0.55em,',
    '  width: 100%,',
    '  inset: (top: 6pt, left: 0pt, right: 0pt, bottom: 0pt),',
    '  stroke: (top: 0.5pt + luma(215)),',
    ')',
    '#show heading.where(level: 4): set text(size: 9.5pt, weight: 600, fill: luma(70))',
    '#show heading.where(level: 4): set block(above: 1.1em, below: 0.45em)',
    '#show heading.where(level: 5): set text(size: 9.5pt, weight: 600, fill: luma(95))',
    '#show heading.where(level: 5): set block(above: 1em, below: 0.4em)',
    '#show heading.where(level: 6): set text(size: 9pt, weight: 600, fill: luma(115))',
    '#show outline: set text(size: 9.5pt, fill: luma(60))',
    // 代码：等宽字体带 CJK 兜底；块级 raw 必须可跨页，否则长模板整块跳页。
    // 只留极浅的底色、不描边，视觉上从正文里"浮"出来即可。
    '#show raw: set text(font: ("Cascadia Code", "Consolas", "Sarasa Mono SC", "Noto Sans Mono CJK SC", "DejaVu Sans Mono", "Microsoft YaHei"), size: 9.5pt)',
    '#show raw.where(block: true): set text(size: 9pt)',
    '#show raw.where(block: true): block.with(',
    '  breakable: true,',
    '  width: 100%,',
    '  inset: 10pt,',
    '  radius: 3pt,',
    '  fill: luma(250),',
    '  above: 8pt,',
    '  below: 8pt,',
    ')',
    '#show raw.where(block: false): box.with(',
    '  fill: luma(244),',
    '  inset: (x: 3pt, y: 1pt),',
    '  outset: (y: 2pt),',
    '  radius: 2pt,',
    ')',
    '#set list(indent: 0.55em, spacing: 0.7em, body-indent: 0.5em)',
    '#set enum(indent: 0.55em, spacing: 0.7em, body-indent: 0.5em)',
    '#show link: set text(fill: rgb("#2563eb"))',
    '#show quote: set block(',
    '  stroke: (left: 2pt + luma(205)),',
    '  inset: (x: 10pt, y: 4pt),',
    '  width: 100%,',
    '  above: 8pt,',
    '  below: 8pt,',
    ')',
    // 表格：细网格 + 上下留白，表头靠加粗与浅底区分（底色由 markdownTypst 给出）。
    '#set table(stroke: 0.4pt + luma(220), inset: 5.5pt)',
    '#show table: it => block(above: 8pt, below: 8pt, it)',
    '',
  ];
}

/** 首页抬头：标题 + 一行灰色统计信息，不加色块与粗线。 */
function titleBlock(bundle: ExportBundle, exportedAt: string, total: number): string[] {
  return [
    `#heading(level: 1)[${text('ICPC 算法模板库 · 导出')}]`,
    '',
    `#text(size: 9pt, fill: luma(120))[${text(
      `自建模板 ${bundle.customCount} 篇 · 内置模板笔记 ${bundle.builtinNoteCount} 篇 · 共 ${total} 篇 · 导出时间 ${exportedAt}`,
    )}]`,
    '',
  ];
}

interface MetaField {
  label: string;
  /** 已渲染好的 Typst 内容：用户文本一律经 text() 或行内 markdown 转义。 */
  value: string;
  /** 跨满整行的字段（出处 / 笔记）：值占 3 列，避免长 URL 被挤成竖排。 */
  wide?: boolean;
}

interface MetaInput {
  category: string;
  difficulty: number;
  tags: string[];
  complexity: string | null;
  url: string | null;
  status: string;
  note: string | null;
  urlLabel: string;
}

const metaLabel = (value: string): string => `#text(fill: luma(130))[${text(value)}]`;

function buildMetaFields(input: MetaInput): MetaField[] {
  const fields: MetaField[] = [
    { label: '分类', value: text(input.category) },
    { label: '难度', value: tierText(input.difficulty) },
  ];
  if (input.tags.length > 0) fields.push({ label: '标签', value: text(input.tags.join('、')) });
  if (input.complexity) fields.push({ label: '复杂度', value: text(input.complexity) });
  if (input.status !== 'todo') fields.push({ label: '状态', value: statusText(input.status) });
  if (input.url) {
    fields.push({
      label: input.urlLabel,
      value: `#link(${typstString(input.url)})[${text(input.url)}]`,
      wide: true,
    });
  }
  if (input.note) fields.push({ label: '笔记', value: renderInlineMarkdownSafe(input.note), wide: true });
  return fields;
}

/**
 * 元信息：把「分类 / 难度 / 标签 / 复杂度 / 状态」压成两列标签对，
 * 出处与笔记各自跨满整行。无底色、无边框，只靠灰标签与栅格对齐——
 * 比原先 7 行竖排项目符号紧凑，也比带底色的卡片安静。
 */
function renderMeta(fields: MetaField[]): string {
  if (fields.length === 0) return '';
  const narrow = fields.filter((field) => !field.wide);
  const wide = fields.filter((field) => field.wide);
  const cells: string[] = [];
  for (let i = 0; i < narrow.length; i += 2) {
    const left = narrow[i]!;
    const right = narrow[i + 1];
    // grid 的实参处于代码模式，单元格一律包成 [...] 内容块，
    // 其内部回到标记模式，#text/#link 等产物因此合法。
    cells.push(`[${metaLabel(left.label)}]`, `[${left.value}]`);
    if (right) cells.push(`[${metaLabel(right.label)}]`, `[${right.value}]`);
    else cells.push('[]', '[]'); // 补空单元格，保持四列栅格对齐
  }
  for (const field of wide) {
    cells.push(`[${metaLabel(field.label)}]`, `grid.cell(colspan: 3)[${field.value}]`);
  }
  return [
    '#block(above: 2pt, below: 10pt, breakable: false)[',
    '#set text(size: 9.5pt)',
    '#grid(',
    '  columns: (auto, 1fr, auto, 1fr),',
    '  column-gutter: 10pt,',
    '  row-gutter: 4pt,',
    `  ${cells.join(',\n  ')},`,
    ')',
    ']',
  ].join('\n');
}

function renderCustomEntry(index: number, item: CustomExportItem): string {
  const blocks: string[] = [
    `#heading(level: 3)[${text(`${index}. ${item.name}`)}]`,
    renderMeta(
      buildMetaFields({
        category: item.category,
        difficulty: item.difficulty,
        tags: item.tags,
        complexity: item.complexity,
        url: item.url,
        status: item.status,
        note: item.note,
        urlLabel: '出处',
      }),
    ),
  ];
  const idea = renderMarkdownToTypst(item.idea.trim());
  if (idea) blocks.push(sectionHeading('思路与备注'), idea);
  if (item.code.trim()) {
    // block: true 必须显式给出 —— #raw(字符串) 默认是行内 raw，
    // 会被 raw.where(block: false) 的 show 规则包成不可跨页的盒子。
    blocks.push(
      sectionHeading('模板代码'),
      `#raw(block: true, lang: "cpp", ${typstString(item.code.trimEnd())})`,
    );
  }
  return blocks.join('\n\n');
}

function renderBuiltinEntry(index: number, item: BuiltinExportItem): string {
  const blocks: string[] = [
    `#heading(level: 3)[${text(`${index}. ${item.name}`)}]`,
    renderMeta(
      buildMetaFields({
        category: item.category,
        difficulty: item.difficulty,
        tags: item.tags,
        complexity: item.complexity,
        url: item.url,
        status: item.status,
        note: item.note,
        urlLabel: '参考链接',
      }),
    ),
  ];
  const outline = renderMarkdownToTypst(item.outline);
  if (outline) blocks.push(sectionHeading('大纲要点'), outline);
  const idea = item.idea?.trim() ? renderMarkdownToTypst(item.idea.trim()) : '';
  if (idea) blocks.push(sectionHeading('我的思路'), idea);
  if (item.code?.trim()) {
    blocks.push(
      sectionHeading('我的模板'),
      `#raw(block: true, lang: "cpp", ${typstString(item.code.trimEnd())})`,
    );
  }
  return blocks.join('\n\n');
}

/**
 * 将模板导出 bundle 直接渲染为 Typst 文档。
 *
 * 代码与标题等确定性字段直接放字符串参数；思路/大纲等 Markdown 笔记
 * 经 markdownTypst 渲染成标题、列表、行内样式。两条路径的共同边界是：
 * 用户内容只以 typstString 字符串参数的形式进入文档，永不参与
 * Typst 标记解析，因此不会被解释成布局指令。
 */
export function renderTemplatesTypst(bundle: ExportBundle): string {
  const exportedAt = new Date(bundle.exportedAt).toLocaleString('zh-CN', { hour12: false });
  const total = bundle.customCount + bundle.builtinNoteCount;
  const out: string[] = [...pageSetup(), ...titleBlock(bundle, exportedAt, total)];

  if (total === 0) {
    out.push(
      `#text(fill: luma(100))[${text('暂无可导出的模板 —— 你还没有自建模板，也没有在内置课程条目里写入模板内容。')}]`,
      '',
    );
    return out.join('\n');
  }

  // 目录：两篇以上才值得（单篇模板的目录只是噪音）。
  // 只收 2/3 级（分节 + 条目），条目内的小节标签是 outlined: false 的 4 级标题。
  if (total >= 2) {
    out.push(
      '#block(above: 0.8em, below: 0.4em)[',
      `#text(size: 11pt, weight: 700, fill: rgb("#1f2328"))[${text('目录')}]`,
      ']',
      '#outline(title: none, target: heading.where(level: 2).or(heading.where(level: 3)))',
      '',
    );
  }

  const sections: string[] = [];
  if (bundle.customCount > 0) {
    const entries: string[] = [];
    let index = 0;
    for (const item of bundle.customTemplates) {
      index += 1;
      entries.push(renderCustomEntry(index, item));
    }
    sections.push(
      [
        `#heading(level: 2)[${text(`一、自建模板（${bundle.customCount} 篇）`)}]`,
        '',
        entries.join(ENTRY_SEPARATOR),
      ].join('\n'),
    );
  }

  if (bundle.builtinNoteCount > 0) {
    const section = bundle.customCount > 0 ? '二' : '一';
    const entries: string[] = [];
    let index = 0;
    for (const item of bundle.builtinNotes) {
      index += 1;
      entries.push(renderBuiltinEntry(index, item));
    }
    sections.push(
      [
        `#heading(level: 2)[${text(`${section}、内置模板笔记（${bundle.builtinNoteCount} 篇）`)}]`,
        '',
        entries.join(ENTRY_SEPARATOR),
      ].join('\n'),
    );
  }
  out.push(sections.join('\n\n'), '');

  return out.join('\n');
}

/**
 * 单行备注字段走行内 markdown（`代码` / **加粗** 会被正常渲染），
 * 多行内容会被压平为空格 —— 备注本就设计为一句话，长内容应写进思路。
 */
function renderInlineMarkdownSafe(value: string): string {
  const rendered = renderMarkdownToTypst(value.trim());
  return rendered === '' ? text('') : rendered.replace(/\n+/g, ' ');
}
