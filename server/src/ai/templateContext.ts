import type { Db } from '../db/index.ts';
import { DEFAULT_USER_ID } from '../constants.ts';
import { CURRICULUM } from '../templates/curriculum.ts';
import { listHiddenCategories, listTemplateCategoryOptions } from '../templates/categories.ts';

/**
 * 构建模板库摘要，注入 AI 助手系统提示词，让 AI 知道用户模板库中已有哪些模板。
 *
 * 内置模板来自 CURRICULUM 常量（200 条），用户写入的内容来自 template_progress 表；
 * 自定义模板来自 custom_templates 表。两者合并为紧凑的文本摘要。
 * 摘要只列清单不含代码正文——AI 需要某个模板的完整内容（代码风格参考、完善已有
 * 条目前的旧内容）时，用 read_template 工具按 id 自行查询，避免每轮对话都注入
 * 大段代码撑大上下文。
 */
export function buildTemplateLibrarySummary(db: Db): string {
  // 用户对内置模板的学习进度 + 已写入内容
  const progressRows = db
    .prepare(
      `SELECT template_id, status, code, idea FROM template_progress WHERE user_id = ?`,
    )
    .all(DEFAULT_USER_ID) as Array<{
    template_id: string;
    status: string;
    code: string | null;
    idea: string | null;
  }>;
  const progress = new Map<string, { status: string; hasContent: boolean }>();
  for (const r of progressRows) {
    progress.set(r.template_id, {
      status: r.status,
      hasContent: !!r.code?.trim() || !!r.idea?.trim(),
    });
  }

  // 自定义模板
  const customRows = db
    .prepare(
      `SELECT id, category_key, name, difficulty, tags, code, idea FROM custom_templates WHERE user_id = ? ORDER BY category_key, id`,
    )
    .all(DEFAULT_USER_ID) as Array<{
    id: number;
    category_key: string;
    name: string;
    difficulty: number;
    tags: string;
    code: string;
    idea: string | null;
  }>;

  const lines: string[] = [];

  // 内置课程模板：按分类列出名称、难度、状态、模板 ID（供 AI 在 template-add 中引用以完善已有条目）
  // 已删除（隐藏）的分类不列：模板库里看不见的东西，AI 不该再往里写
  const hiddenKeys = new Set(listHiddenCategories(db).map((c) => c.key));
  for (const cat of CURRICULUM) {
    if (hiddenKeys.has(cat.key)) continue;
    const items: string[] = [];
    for (const t of cat.templates) {
      const p = progress.get(t.id);
      const statusTag = p?.status === 'mastered' ? '✓已掌握' : p?.status === 'learning' ? '学习中' : '';
      const contentTag = p?.hasContent ? '✏已有内容' : '';
      const tags = [statusTag, contentTag].filter(Boolean).join(' ');
      items.push(`  - ${t.name}（难度${t.difficulty}${tags ? `，${tags}` : ''}，id=${t.id}）`);
    }
    lines.push(`### ${cat.name}（${cat.key}）`);
    lines.push(items.join('\n'));
  }

  // 自定义模板
  if (customRows.length > 0) {
    lines.push('### 用户自定义模板（id=c-<数据库id>，可用 read_template 工具读取完整内容）');
    for (const r of customRows) {
      let tags: string[] = [];
      try {
        tags = JSON.parse(r.tags) as string[];
      } catch {
        /* tags 格式异常跳过 */
      }
      const hasContent = !!r.code?.trim() || !!r.idea?.trim();
      const tagStr = tags.length ? `，标签：${tags.join('/')}` : '';
      const contentStr = hasContent ? '，已有内容' : '，空模板';
      lines.push(`  - [${r.category_key}] ${r.name}（难度${r.difficulty}${tagStr}${contentStr}，id=c-${r.id}）`);
    }
  }

  /**
   * 用户自建标签清单（**含一个模板都没有的空标签**）。
   *
   * 旧实现只列出已经存在的自定义模板，空标签对 AI 完全不可见 —— 用户建好标签后说
   * 「把这段记到 XX 标签下」，AI 只能回「没有这个分类」。用户明确指定的标签必须能被
   * 原样写进去，所以这里把 key 与名称都摊开给 AI（key 就是 template-add 的 categoryKey）。
   */
  const categoryOptions = listTemplateCategoryOptions(db);
  const customOptions = categoryOptions.filter((c) => c.custom);
  if (customOptions.length > 0) {
    const countByKey = new Map<string, number>();
    for (const r of customRows) countByKey.set(r.category_key, (countByKey.get(r.category_key) ?? 0) + 1);
    lines.push('### 用户自建标签（用户自己建的分类；template-add 的 categoryKey 可直接用这些 key）');
    for (const c of customOptions) {
      lines.push(`  - ${c.name}（key=${c.key}，已有 ${countByKey.get(c.key) ?? 0} 个模板）`);
    }
  }

  const mastered = [...progress.values()].filter((p) => p.status === 'mastered').length;
  const withContent = [...progress.values()].filter((p) => p.hasContent).length;
  const visibleTotal = CURRICULUM.filter((c) => !hiddenKeys.has(c.key)).reduce((n, c) => n + c.templates.length, 0);

  const parts = [
    `内置模板 ${visibleTotal} 个（已掌握 ${mastered}、已写入内容 ${withContent}），自定义模板 ${customRows.length} 个。`,
    '分类与模板列表：',
    lines.join('\n'),
    '标注「✏已有内容」的条目用户已写过 code/idea；需要了解某个模板的完整内容（对齐代码风格、在旧内容基础上完善）时，用 read_template 工具按 id 查询，不要凭摘要猜测其代码风格。',
  ];

  return parts.join('\n');
}
