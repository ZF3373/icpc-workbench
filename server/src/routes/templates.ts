import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import type { Db } from '../db/index.ts';
import { DEFAULT_USER_ID } from '../constants.ts';
import { asyncHandler } from '../asyncHandler.ts';
import { CURRICULUM } from '../templates/curriculum.ts';
import type { TemplateExample } from '../templates/curriculum.ts';
import { parseProblemListText } from '../problems/parseProblemList.ts';
import { listHiddenCategories, listTemplateCategoryOptions } from '../templates/categories.ts';
import {
  isTemplateId,
  nextTemplate,
  TEMPLATE_STATUSES,
  type ProgressEntry,
  type TemplateStatus,
} from '../templates/progress.ts';
import { upsertBankProblems } from '../import/bankService.ts';
import { syncPlatform } from '../adapters/sync.ts';
import type { PlatformId, SyncResult } from '../../../shared/src/index.ts';
import { templateTierBadge } from '../../../shared/src/index.ts';
import { getPlatform } from '../platform/index.ts';
import { readingRefsOf } from '../../../shared/src/readingRefs.ts';
import { oiWikiRefsOf } from '../../../shared/src/resourceLinks.ts';
import { compileTypstToPdf, renderTemplatesTypst } from '../templates/typst.ts';
import { chineseOrdinal } from '../templates/sectionNumber.ts';

interface ProgressRow {
  template_id: string;
  status: string;
  note: string | null;
  code: string | null;
  idea: string | null;
  complexity: string | null;
  url: string | null;
}

interface ContentRow {
  code: string | null;
  idea: string | null;
  complexity: string | null;
  url: string | null;
}

const CONTENT_FIELDS = 'code, idea, complexity, url';

const readContent = (row: ProgressRow): ContentRow => ({
  code: row.code,
  idea: row.idea,
  complexity: row.complexity,
  url: row.url,
});

interface CustomRow {
  id: number;
  category_key: string;
  name: string;
  difficulty: number;
  tags: string;
  code: string;
  idea: string | null;
  complexity: string | null;
  url: string | null;
}

interface CategoryRow {
  key: string;
  name: string;
  description: string;
}

const loadProgress = (db: Db): Map<string, ProgressEntry> => {
  const rows = db
    .prepare(
      `SELECT template_id, status, note, ${CONTENT_FIELDS} FROM template_progress WHERE user_id = ?`,
    )
    .all(DEFAULT_USER_ID) as unknown as ProgressRow[];
  const map = new Map<string, ProgressEntry>();
  for (const row of rows) {
    map.set(row.template_id, {
      status: (TEMPLATE_STATUSES as string[]).includes(row.status)
        ? (row.status as TemplateStatus)
        : 'todo',
      note: row.note,
    });
  }
  return map;
};

const loadContent = (db: Db): Map<string, ContentRow> => {
  // 「这条有内容」的判据必须是四列**任一**非 NULL，而不是 code IS NOT NULL：
  // 写入端把空串落成 NULL（`code || null`），用户只填「思路」或只填「复杂度/链接」时
  // code 就是 NULL —— 旧判据会整行滤掉，于是保存成功（PUT 返回 hasContent:true）却读不回内容，
  // 界面显示「暂无内容」、导出也不含它；用户重开编辑框（草稿由 API 的 null 播种）再保存，
  // 就把思路一起写成 NULL，**永久丢失**
  const rows = db
    .prepare(
      `SELECT template_id, ${CONTENT_FIELDS} FROM template_progress
        WHERE user_id = ?
          AND (code IS NOT NULL OR idea IS NOT NULL OR complexity IS NOT NULL OR url IS NOT NULL)`,
    )
    .all(DEFAULT_USER_ID) as unknown as Array<{ template_id: string } & ContentRow>;
  const map = new Map<string, ContentRow>();
  for (const row of rows) {
    map.set(row.template_id, readContent(row as ProgressRow));
  }
  return map;
};

/** 自建模板 id 命名空间：c-<dbId>，与内置课程 id 天然不冲突 */
const customId = (dbId: number): string => `c-${dbId}`;

/** 内置或本人自建模板均允许写进度 */
function assertTemplateExists(db: Db, id: string): boolean {
  if (isTemplateId(id)) return true;
  if (id.startsWith('c-')) {
    const dbId = Number(id.slice(2));
    if (Number.isInteger(dbId)) {
      const row = db
        .prepare('SELECT id FROM custom_templates WHERE id = ? AND user_id = ?')
        .get(dbId, DEFAULT_USER_ID);
      return !!row;
    }
  }
  return false;
}

/** 例题练习状态：是否已入库 problems、是否已 AC */
function loadExampleStatus(
  db: Db,
  pairs: Array<{ platform: PlatformId; key: string }>,
): Map<string, { inBank: boolean; ac: boolean }> {
  const byPlatform = new Map<PlatformId, string[]>();
  for (const { platform, key } of pairs) {
    const keys = byPlatform.get(platform) ?? [];
    keys.push(key);
    byPlatform.set(platform, keys);
  }
  const map = new Map<string, { inBank: boolean; ac: boolean }>();
  const sql = (placeholders: string) => `
    SELECT p.problem_key AS key,
           COUNT(s.id) AS attempts,
           COALESCE(SUM(CASE WHEN s.verdict = 'AC' THEN 1 ELSE 0 END), 0) AS ac
      FROM problems p
      LEFT JOIN submissions s ON s.problem_id = p.id AND s.user_id = ?
     WHERE p.platform = ? AND p.problem_key IN (${placeholders})
     GROUP BY p.problem_key`;
  for (const [platform, keys] of byPlatform) {
    const placeholders = keys.map(() => '?').join(',');
    const rows = db
      .prepare(sql(placeholders))
      .all(DEFAULT_USER_ID, platform, ...keys) as unknown as Array<{
      key: string;
      attempts: number;
      ac: number;
    }>;
    for (const row of rows) {
      map.set(`${platform}:${row.key}`, { inBank: true, ac: row.ac > 0 });
    }
  }
  return map;
}

const safeTags = (raw: string): string[] => {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String).slice(0, 12) : [];
  } catch {
    return [];
  }
};

const loadCustomCategories = (db: Db): CategoryRow[] =>
  db
    .prepare('SELECT key, name, description FROM template_categories WHERE user_id = ? ORDER BY id')
    .all(DEFAULT_USER_ID) as unknown as CategoryRow[];

const categoryExists = (db: Db, key: string): boolean =>
  // 被用户删除（隐藏）的内置分类也算无效目标：往一个模板库里看不见的分类写模板，等于写完就消失
  !db
    .prepare('SELECT 1 FROM template_hidden_categories WHERE user_id = ? AND category_key = ?')
    .get(DEFAULT_USER_ID, key) &&
  (CURRICULUM.some((category) => category.key === key) ||
    !!db
      .prepare('SELECT 1 FROM template_categories WHERE user_id = ? AND key = ?')
      .get(DEFAULT_USER_ID, key));

const mapCustomTemplate = (
  row: CustomRow,
  progress: Map<string, ProgressEntry>,
  examples: Array<TemplateExample & { inBank?: boolean; ac?: boolean }>,
) => ({
  custom: true,
  id: customId(row.id),
  name: row.name,
  difficulty: Math.min(5, Math.max(1, row.difficulty)),
  tags: safeTags(row.tags),
  code: row.code,
  idea: row.idea ?? '',
  complexity: row.complexity ?? '',
  useCases: '',
  pitfalls: '',
  url: row.url,
  examples,
  status: progress.get(customId(row.id))?.status ?? 'todo',
  note: progress.get(customId(row.id))?.note ?? null,
  content: null,
});

/** 导出用：学习状态中文标签 */
const EXPORT_STATUS_LABEL: Record<string, string> = {
  todo: '未学',
  learning: '学习中',
  mastered: '已掌握',
};

/** 生成能容纳 code 中任意反引号串的代码围栏，避免用户代码里的 ``` 破坏 Markdown 结构 */
const codeFence = (lang: string, code: string): string => {
  const longest = Math.max(0, ...(code.match(/`+/g)?.map((s) => s.length) ?? [0]));
  const ticks = '`'.repeat(Math.max(3, longest + 1));
  return `${ticks}${lang}\n${code}\n${ticks}`;
};

/**
 * 导出一条模板（自建 / 内置同一形状）。
 *
 * 合并成一种结构是这次改动的核心：导出的组织方式从「按来源」改成「按课程分类」，
 * 同一个分类下的条目不该因为来源不同被拆到两章去。两者只有侧重差异——内置条目
 * 多一份大纲要点，自建模板的链接算「出处」而不是「参考链接」——缺省一律用空串 / null。
 */
export interface ExportEntry {
  id: string;
  /** 自建模板：标题后标「自建」，不再单独成章 */
  custom: boolean;
  name: string;
  difficulty: number;
  tags: string[];
  /** 内置条目的大纲要点；自建模板为空串 */
  outline: string;
  status: string;
  note: string | null;
  code: string;
  idea: string;
  complexity: string;
  url: string | null;
}

/** 导出的一个分类块（内置分类或用户自建标签） */
export interface ExportGroup {
  key: string;
  name: string;
  /** 用户自建标签：分块标题上标一下，免得和自己的课程大纲混在一起 */
  custom: boolean;
  entries: ExportEntry[];
}

export interface ExportBundle {
  version: number;
  exportedAt: string;
  customCount: number;
  builtinNoteCount: number;
  /** 按课程分类分块：内置分类按大纲顺序，自建标签接在其后；只收写过内容的条目 */
  groups: ExportGroup[];
}

export interface TemplatesRouteOptions {
  dataDir?: string;
  /** 测试注入点；缺省时调用真实 Typst 编译器。 */
  compilePdf?: (bundle: ExportBundle) => Promise<Buffer>;
}

/**
 * 汇总可导出的「自己写过的模板」：内置课程条目中写入过内容的条目 + 全部自建模板，
 * **按课程分类分块**（内置分类按大纲顺序，自建标签接在其后，分类内自建模板排在内置之后）。
 * 数据结构与渲染解耦——Markdown 与 PDF 共用同一份 bundle。
 */
function buildExportBundle(db: Db): ExportBundle {
  const progress = loadProgress(db);
  const contentMap = loadContent(db);
  const customRows = db
    .prepare('SELECT * FROM custom_templates WHERE user_id = ? ORDER BY category_key, id')
    .all(DEFAULT_USER_ID) as unknown as CustomRow[];
  const customCategories = loadCustomCategories(db);
  const categoryNames = new Map([
    ...CURRICULUM.map((category) => [category.key, category.name] as const),
    ...customCategories.map((category) => [category.key, category.name] as const),
  ]);

  /** 分类 key → 条目：内置按大纲顺序先进，自建模板接在所属分类的末尾 */
  const byCategory = new Map<string, ExportEntry[]>();
  const push = (key: string, entry: ExportEntry): void => {
    const list = byCategory.get(key) ?? [];
    list.push(entry);
    byCategory.set(key, list);
  };

  for (const cat of CURRICULUM) {
    for (const t of cat.templates) {
      const content = contentMap.get(t.id);
      // 只导出用户真正写过内容的内置条目（代码或思路非空），避免把整本空课程大纲倒出来
      if (!content?.code?.trim() && !content?.idea?.trim()) continue;
      const p = progress.get(t.id);
      push(cat.key, {
        id: t.id,
        custom: false,
        name: t.name,
        difficulty: t.difficulty,
        tags: t.tags,
        outline: t.outline,
        status: p?.status ?? 'todo',
        note: p?.note ?? null,
        code: content.code ?? '',
        idea: content.idea ?? '',
        complexity: content.complexity ?? '',
        url: content.url,
      });
    }
  }

  for (const row of customRows) {
    const id = customId(row.id);
    const p = progress.get(id);
    push(row.category_key, {
      id,
      custom: true,
      name: row.name,
      difficulty: Math.min(5, Math.max(1, row.difficulty)),
      tags: safeTags(row.tags),
      outline: '',
      status: p?.status ?? 'todo',
      note: p?.note ?? null,
      code: row.code,
      idea: row.idea ?? '',
      complexity: row.complexity ?? '',
      url: row.url,
    });
  }

  const groups: ExportGroup[] = [];
  const addGroup = (key: string, name: string, custom: boolean): void => {
    const entries = byCategory.get(key);
    if (!entries?.length) return;
    groups.push({ key, name, custom, entries });
    byCategory.delete(key);
  };
  for (const cat of CURRICULUM) addGroup(cat.key, cat.name, false);
  for (const cat of customCategories) addGroup(cat.key, cat.name, true);
  // 分类被删（隐藏）后，挂在下面的自建模板仍要导出：删分类只是让自己看不见它，
  // 模板内容本身没消失，导出时不能连内容一起丢。
  for (const [key, entries] of byCategory) {
    groups.push({ key, name: categoryNames.get(key) ?? key, custom: true, entries });
  }

  let customCount = 0;
  let builtinNoteCount = 0;
  for (const group of groups) {
    for (const entry of group.entries) {
      if (entry.custom) customCount += 1;
      else builtinNoteCount += 1;
    }
  }

  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    customCount,
    builtinNoteCount,
    groups,
  };
}

/** 分块标题：「基础算法（3 篇）」 / 自建标签再多标一句 */
const groupTitle = (group: ExportGroup): string =>
  group.custom
    ? `${group.name}（自建标签 · ${group.entries.length} 篇）`
    : `${group.name}（${group.entries.length} 篇）`;

/** 把导出 bundle 渲染成人读 Markdown（按课程分类分块、代码围栏、难度星标、状态/笔记） */
function renderTemplatesMarkdown(db: Db): string {
  const bundle = buildExportBundle(db);
  const ts = new Date().toLocaleString('zh-CN', { hour12: false });
  const out: string[] = [];
  out.push('# ICPC 算法模板库 · 导出', '');
  out.push(`> 导出时间：${ts}  `);
  out.push(
    `> 自建模板：${bundle.customCount} 篇 · 内置模板笔记：${bundle.builtinNoteCount} 篇` +
      (bundle.groups.length > 0 ? ` · ${bundle.groups.length} 个分类` : ''),
    '',
  );
  out.push('---', '');

  if (bundle.groups.length === 0) {
    out.push('暂无可导出的模板 —— 你还没有自建模板，也没有在内置课程条目里写入模板内容。', '');
    return out.join('\n');
  }

  bundle.groups.forEach((group, groupIndex) => {
    out.push(`## ${chineseOrdinal(groupIndex + 1)}、${groupTitle(group)}`, '');
    group.entries.forEach((t, index) => {
      out.push(`### ${index + 1}. ${t.name}${t.custom ? ' · 自建' : ''}`, '');
      out.push(`- **难度：** ${templateTierBadge(t.difficulty)}`);
      if (t.tags.length) out.push(`- **标签：** ${t.tags.join('、')}`);
      if (t.complexity.trim()) out.push(`- **复杂度：** ${t.complexity}`);
      if (t.url) out.push(`- **${t.custom ? '出处' : '参考链接'}：** ${t.url}`);
      if (t.status !== 'todo') out.push(`- **状态：** ${EXPORT_STATUS_LABEL[t.status] ?? t.status}`);
      if (t.note) out.push(`- **笔记：** ${t.note}`);
      out.push('');
      if (t.outline.trim()) out.push('**大纲要点**', '', t.outline.trim(), '');
      if (t.idea.trim()) out.push(t.custom ? '**思路与备注**' : '**我的思路**', '', t.idea.trim(), '');
      if (t.code.trim()) {
        out.push(t.custom ? '**模板代码**' : '**我的模板**', '', codeFence('cpp', t.code.trimEnd()), '');
      }
      out.push('---', '');
    });
    out.push('');
  });

  return out.join('\n');
}

/** 内置模板课程 + 自建模板 + 个人学习进度 + 例题练习状态 */
export function templatesRoutes(db: Db, options: TemplatesRouteOptions = {}): Router {
  const r = Router();

  const baseExamples = (id: string): TemplateExample[] => {
    const builtin = CURRICULUM.flatMap((cat) => cat.templates).find((t) => t.id === id);
    return builtin?.examples.map((example) => ({ ...example })) ?? [];
  };
  const readExamples = (id: string, overrideCache?: Map<string, string>): TemplateExample[] => {
    const overrideJson = overrideCache?.get(id) ?? (db
      .prepare('SELECT examples FROM template_example_overrides WHERE user_id = ? AND template_id = ?')
      .get(DEFAULT_USER_ID, id) as { examples: string } | undefined)?.examples;
    if (overrideJson === undefined) return baseExamples(id);
    try {
      const parsed = JSON.parse(overrideJson) as unknown;
      if (!Array.isArray(parsed)) return baseExamples(id);
      return parsed.filter((ex): ex is TemplateExample =>
        ex !== null && typeof ex === 'object' &&
        typeof (ex as TemplateExample).platform === 'string' &&
        typeof (ex as TemplateExample).key === 'string',
      ).map((ex) => ({
        platform: ex.platform,
        key: ex.key,
        title: typeof ex.title === 'string' && ex.title ? ex.title : ex.key,
        url: typeof ex.url === 'string' ? ex.url : '',
      }));
    } catch {
      return baseExamples(id);
    }
  };
  const saveExamples = (id: string, examples: TemplateExample[]) => {
    db.prepare(
      `INSERT INTO template_example_overrides (user_id, template_id, examples, updated_at)
       VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT (user_id, template_id) DO UPDATE SET examples = excluded.examples, updated_at = datetime('now')`,
    ).run(DEFAULT_USER_ID, id, JSON.stringify(examples));
  };

  // GET /api/templates → 课程大纲全量（合并自建模板，含个人进度、用户写入内容、例题状态）+ 统计 + 下一课
  r.get('/', (_req, res) => {
    const progress = loadProgress(db);
    const contentMap = loadContent(db);
    const custom = db
      .prepare('SELECT * FROM custom_templates WHERE user_id = ? ORDER BY id')
      .all(DEFAULT_USER_ID) as unknown as CustomRow[];
    const overrideCache = new Map(
      (db.prepare('SELECT template_id, examples FROM template_example_overrides WHERE user_id = ?')
        .all(DEFAULT_USER_ID) as Array<{ template_id: string; examples: string }>)
        .map((row) => [row.template_id, row.examples]),
    );

    // 收集用户当前看到的全部例题 (platform, key) 做一次性状态查询
    const examplePairs: Array<{ platform: PlatformId; key: string }> = [];
    for (const cat of CURRICULUM)
      for (const t of cat.templates)
        for (const ex of readExamples(t.id, overrideCache)) examplePairs.push({ platform: ex.platform, key: ex.key });
    for (const row of custom) for (const ex of readExamples(customId(row.id), overrideCache)) examplePairs.push({ platform: ex.platform, key: ex.key });
    const exampleStatus = loadExampleStatus(db, examplePairs);
    const exampleInfos = (id: string) => readExamples(id, overrideCache).map((ex) => ({
      ...ex,
      ...(exampleStatus.get(`${ex.platform}:${ex.key}`) ?? { inBank: false, ac: false }),
    }));

    const customByCategory = new Map<string, CustomRow[]>();
    for (const row of custom) {
      const list = customByCategory.get(row.category_key) ?? [];
      list.push(row);
      customByCategory.set(row.category_key, list);
    }

    const hidden = listHiddenCategories(db);
    const hiddenKeys = new Set(hidden.map((c) => c.key));
    // 被用户删除的内置分类：连同其内置课程一起从模板库消失（进度仍留在库里，恢复后原样回来）
    const visibleCurriculum = CURRICULUM.filter((cat) => !hiddenKeys.has(cat.key));
    const visibleTemplateIds = new Set(visibleCurriculum.flatMap((cat) => cat.templates.map((t) => t.id)));

    const categories = [
      ...visibleCurriculum.map((cat) => ({
        key: cat.key,
        name: cat.name,
        description: cat.description,
        custom: false,
        // 延伸阅读（cp-algorithms + OI Wiki）挂在**分类**上：课程 199 讲与站点文章并非一一对应
        // （cp-algorithms 数据结构只有 10 篇却覆盖 26 讲），逐讲机械配对必然错配。
        // 自建分类不注入——用户建的标签与外部大纲没有对应关系。
        // 逐讲只给明确匹配的 OI Wiki 词条（shared/src/resourceLinks.ts，前端弹窗直接读）。
        refs: [...readingRefsOf(cat.key), ...oiWikiRefsOf(cat.key)],
        templates: [
          ...cat.templates.map((t) => ({
            custom: false,
            ...t,
            examples: readExamples(t.id, overrideCache).map((ex) => ({
              ...ex,
              ...(exampleStatus.get(`${ex.platform}:${ex.key}`) ?? { inBank: false, ac: false }),
            })),
            status: progress.get(t.id)?.status ?? 'todo',
            note: progress.get(t.id)?.note ?? null,
            content: contentMap.get(t.id) ?? null,
          })),
          ...(customByCategory.get(cat.key) ?? []).map((row) => mapCustomTemplate(row, progress, exampleInfos(customId(row.id)))),
        ],
      })),
      ...loadCustomCategories(db).map((category) => ({
        key: category.key,
        name: category.name,
        description: category.description,
        custom: true,
        refs: [],
        templates: (customByCategory.get(category.key) ?? []).map((row) =>
          mapCustomTemplate(row, progress, exampleInfos(customId(row.id))),
        ),
      })),
    ];

    let mastered = 0;
    let learning = 0;
    // 分子与分母同口径，只数**可见的**内置课程：progress 里也有自建模板的进度行（c-<id>），
    // 混进来会让「课程模板 X/Y 已掌握」的分子超过分母；已删除分类里的进度也不该再计数，
    // 否则删掉一个分类后分母变小、分子不变，会出现 12/9 这种读不通的数字
    for (const [templateId, entry] of progress) {
      if (!visibleTemplateIds.has(templateId)) continue;
      if (entry.status === 'mastered') mastered++;
      else if (entry.status === 'learning') learning++;
    }
    const next = nextTemplate(progress, (key) => !hiddenKeys.has(key));
    res.json({
      total: visibleTemplateIds.size,
      mastered,
      learning,
      customCount: custom.length,
      next: next ? { id: next.id, name: next.name, difficulty: next.difficulty } : null,
      categories,
      /** 已删除的内置分类：模板库给「恢复」入口用，避免删了就再也回不来 */
      hiddenCategories: hidden,
    });
  });

  // GET /api/templates/next → 下一课推荐
  r.get('/next', (_req, res) => {
    const hiddenKeys = new Set(listHiddenCategories(db).map((c) => c.key));
    const next = nextTemplate(loadProgress(db), (key) => !hiddenKeys.has(key));
    if (!next) return res.json({ next: null });
    const cat = CURRICULUM.find((c) => c.templates.some((t) => t.id === next.id));
    res.json({
      next: {
        id: next.id,
        name: next.name,
        category: cat?.name ?? '',
        categoryKey: cat?.key ?? '',
        difficulty: next.difficulty,
      },
    });
  });

  // ---------- 自建模板 CRUD ----------

  // POST /api/templates/categories  body: { name, description? } → 新建模板分类
  r.post('/categories', (req, res) => {
    const body = req.body ?? {};
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 30) {
      return res.status(400).json({ error: 'name 必填且不超过 30 字' });
    }
    const description =
      typeof body.description === 'string' ? body.description.trim().slice(0, 200) : '';
    const duplicateBuiltin = CURRICULUM.some(
      (category) => category.name.toLowerCase() === name.toLowerCase(),
    );
    const duplicateCustom = db
      .prepare(
        'SELECT 1 FROM template_categories WHERE user_id = ? AND name = ? COLLATE NOCASE',
      )
      .get(DEFAULT_USER_ID, name);
    if (duplicateBuiltin || duplicateCustom) {
      return res.status(409).json({ error: '分类名称已存在' });
    }
    const key = `custom-${randomUUID()}`;
    db.prepare(
      'INSERT INTO template_categories (user_id, key, name, description) VALUES (?, ?, ?, ?)',
    ).run(DEFAULT_USER_ID, key, name, description);
    res.json({ ok: true, key, name, description, custom: true });
  });

  // GET /api/templates/categories → 可选分类清单（内置 + 自建，含成员数）
  // 供「AI 助手 → 写入模板库」选择目标标签用：只回分类，不带模板正文，比拉全量课程大纲轻得多。
  r.get('/categories', (_req, res) => {
    const counts = db
      .prepare('SELECT category_key, COUNT(*) AS n FROM custom_templates WHERE user_id = ? GROUP BY category_key')
      .all(DEFAULT_USER_ID) as unknown as Array<{ category_key: string; n: number }>;
    const countMap = new Map(counts.map((c) => [c.category_key, c.n]));
    res.json({
      categories: listTemplateCategoryOptions(db).map((c) => ({
        ...c,
        // 自建标签的模板数（内置分类的模板数由课程大纲决定，这里不查）
        ...(c.custom ? { templateCount: countMap.get(c.key) ?? 0 } : {}),
      })),
    });
  });

  /**
   * DELETE /api/templates/categories/:key?force=1 → 删除分类。
   *
   * 语义（用户反馈：新建标签后无法删除 / 系统自带的分类也要能删）：
   * - **内置课程分类**：大纲写在代码里，真删要改代码，所以落地成一行按用户的隐藏记录
   *   （template_hidden_categories），模板库不再下发该分类，学习进度原样留在库里，可恢复。
   *   但分类下若还有用户自建模板，**一律拒绝**（409 + count）—— 那些模板是用户自己的东西，
   *   不能因为删一个分类就一起消失，也不能静默挪到别的分类；让他先移走再删。
   * - 自建标签：不存在的分类 404；标签下还有自建模板时**默认拒绝**（409 + count），
   *   由前端明确确认后再带 force=1 连带删除这些模板及其学习进度 —— 删除用户积累必须是显式动作。
   */
  r.delete('/categories/:key', (req, res) => {
    const key = String(req.params.key ?? '');
    const builtin = CURRICULUM.find((category) => category.key === key);
    if (builtin) {
      const rows = db
        .prepare('SELECT id FROM custom_templates WHERE user_id = ? AND category_key = ?')
        .all(DEFAULT_USER_ID, key) as unknown as Array<{ id: number }>;
      if (rows.length > 0) {
        return res.status(409).json({
          error: `分类「${builtin.name}」下还有 ${rows.length} 个自建模板，请先把它们移到其他分类再删除`,
          count: rows.length,
        });
      }
      db.prepare(
        `INSERT INTO template_hidden_categories (user_id, category_key) VALUES (?, ?)
         ON CONFLICT (user_id, category_key) DO NOTHING`,
      ).run(DEFAULT_USER_ID, key);
      return res.json({ ok: true, deletedTemplates: 0, hidden: true });
    }

    const category = db
      .prepare('SELECT key, name FROM template_categories WHERE user_id = ? AND key = ?')
      .get(DEFAULT_USER_ID, key) as { key: string; name: string } | undefined;
    if (!category) return res.status(404).json({ error: '标签不存在' });

    const rows = db
      .prepare('SELECT id FROM custom_templates WHERE user_id = ? AND category_key = ?')
      .all(DEFAULT_USER_ID, key) as unknown as Array<{ id: number }>;
    const force = req.query.force === '1' || req.query.force === 'true';
    if (rows.length > 0 && !force) {
      return res.status(409).json({
        error: `标签「${category.name}」下还有 ${rows.length} 个模板，删除标签会一并删除这些模板`,
        count: rows.length,
      });
    }

    db.exec('BEGIN');
    try {
      const delTemplate = db.prepare('DELETE FROM custom_templates WHERE id = ? AND user_id = ?');
      const delProgress = db.prepare('DELETE FROM template_progress WHERE template_id = ? AND user_id = ?');
      const delExamples = db.prepare('DELETE FROM template_example_overrides WHERE user_id = ? AND template_id = ?');
      for (const row of rows) {
        delTemplate.run(row.id, DEFAULT_USER_ID);
        delProgress.run(customId(row.id), DEFAULT_USER_ID);
        delExamples.run(DEFAULT_USER_ID, customId(row.id));
      }
      db.prepare('DELETE FROM template_categories WHERE user_id = ? AND key = ?').run(DEFAULT_USER_ID, key);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    res.json({ ok: true, deletedTemplates: rows.length });
  });

  /**
   * POST /api/templates/categories/:key/restore → 恢复被删除的内置分类。
   * 只对隐藏记录生效；自建标签删了就是删了（模板也一起删了，恢复没有意义）。
   */
  r.post('/categories/:key/restore', (req, res) => {
    const key = String(req.params.key ?? '');
    if (!CURRICULUM.some((category) => category.key === key)) {
      return res.status(400).json({ error: '只有内置课程分类支持恢复' });
    }
    const removed = db
      .prepare('DELETE FROM template_hidden_categories WHERE user_id = ? AND category_key = ?')
      .run(DEFAULT_USER_ID, key);
    if (Number(removed.changes) === 0) return res.status(404).json({ error: '该分类未被删除' });
    res.json({ ok: true });
  });

  const validateCustomBody = (body: Record<string, unknown>) => {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 100) return { error: 'name 必填且不超过 100 字' };
    const categoryKey = body.categoryKey;
    if (typeof categoryKey !== 'string' || !categoryExists(db, categoryKey)) {
      return { error: 'categoryKey 需为有效分类' };
    }
    const difficulty = Number(body.difficulty);
    if (!Number.isInteger(difficulty) || difficulty < 1 || difficulty > 5) {
      return { error: 'difficulty 需为 1-5 整数' };
    }
    const tags = Array.isArray(body.tags) ? body.tags.map(String).filter(Boolean).slice(0, 12) : [];
    const code = typeof body.code === 'string' ? body.code : '';
    if (code.length > 20000) return { error: 'code 过长（> 20000 字符）' };
    const idea = typeof body.idea === 'string' ? body.idea.slice(0, 5000) : '';
    const complexity = typeof body.complexity === 'string' ? body.complexity.slice(0, 200) : '';
    const url = typeof body.url === 'string' && body.url.trim() !== '' ? body.url.trim() : null;
    return { name, categoryKey, difficulty, tags, code, idea, complexity, url };
  };

  // POST /api/templates/custom  body: { categoryKey, name, difficulty, tags[], code, idea?, complexity?, url? }
  r.post('/custom', (req, res) => {
    const v = validateCustomBody(req.body ?? {});
    if ('error' in v) return res.status(400).json({ error: v.error });
    const result = db
      .prepare(
        `INSERT INTO custom_templates (user_id, category_key, name, difficulty, tags, code, idea, complexity, url, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
      )
      .run(
        DEFAULT_USER_ID,
        v.categoryKey,
        v.name,
        v.difficulty,
        JSON.stringify(v.tags),
        v.code,
        v.idea || null,
        v.complexity || null,
        v.url,
      );
    res.json({ ok: true, id: customId(Number(result.lastInsertRowid)) });
  });

  // PATCH /api/templates/custom/:id → 编辑自建模板（字段部分更新）
  r.patch('/custom/:id', (req, res) => {
    const dbId = Number(req.params.id);
    if (!Number.isInteger(dbId)) return res.status(400).json({ error: 'id 非法' });
    const existing = db
      .prepare('SELECT id FROM custom_templates WHERE id = ? AND user_id = ?')
      .get(dbId, DEFAULT_USER_ID);
    if (!existing) return res.status(404).json({ error: '自建模板不存在' });
    const body = req.body ?? {};
    // 真正的部分更新：只校验并覆盖本次**显式传入**的字段，未传的保留库内原值。
    // 此前复用 validateCustomBody（为 POST 全量新建计）再全列 UPDATE，带了 name/
    // categoryKey/difficulty 但省略 idea/tags 等的 PATCH 会把已有可选内容清成默认值。
    const sets: string[] = [];
    const params: SQLInputValue[] = [];
    if ('name' in body) {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > 100) return res.status(400).json({ error: 'name 必填且不超过 100 字' });
      sets.push('name = ?');
      params.push(name);
    }
    if ('categoryKey' in body) {
      const categoryKey = body.categoryKey;
      if (typeof categoryKey !== 'string' || !categoryExists(db, categoryKey)) {
        return res.status(400).json({ error: 'categoryKey 需为有效分类' });
      }
      sets.push('category_key = ?');
      params.push(categoryKey);
    }
    if ('difficulty' in body) {
      const difficulty = Number(body.difficulty);
      if (!Number.isInteger(difficulty) || difficulty < 1 || difficulty > 5) {
        return res.status(400).json({ error: 'difficulty 需为 1-5 整数' });
      }
      sets.push('difficulty = ?');
      params.push(difficulty);
    }
    if ('tags' in body) {
      const tags = Array.isArray(body.tags) ? body.tags.map(String).filter(Boolean).slice(0, 12) : [];
      sets.push('tags = ?');
      params.push(JSON.stringify(tags));
    }
    if ('code' in body) {
      const code = typeof body.code === 'string' ? body.code : '';
      if (code.length > 20000) return res.status(400).json({ error: 'code 过长（> 20000 字符）' });
      sets.push('code = ?');
      params.push(code);
    }
    if ('idea' in body) {
      sets.push('idea = ?');
      params.push(typeof body.idea === 'string' ? body.idea.slice(0, 5000) || null : null);
    }
    if ('complexity' in body) {
      sets.push('complexity = ?');
      params.push(typeof body.complexity === 'string' ? body.complexity.slice(0, 200) || null : null);
    }
    if ('url' in body) {
      sets.push('url = ?');
      params.push(typeof body.url === 'string' && body.url.trim() !== '' ? body.url.trim() : null);
    }
    if (sets.length === 0) return res.json({ ok: true });
    sets.push("updated_at = datetime('now')");
    db.prepare(
      `UPDATE custom_templates SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`,
    ).run(...params, dbId, DEFAULT_USER_ID);
    res.json({ ok: true });
  });

  // DELETE /api/templates/custom/:id → 删除自建模板（学习进度一并清理）
  r.delete('/custom/:id', (req, res) => {
    const dbId = Number(req.params.id);
    if (!Number.isInteger(dbId)) return res.status(400).json({ error: 'id 非法' });
    // 两步写包进事务（与「删除标签连带删模板+进度」同款）：第二步失败会留下
    // c-<id> 的孤儿进度行指向已删除的模板
    db.exec('BEGIN');
    try {
      const result = db
        .prepare('DELETE FROM custom_templates WHERE id = ? AND user_id = ?')
        .run(dbId, DEFAULT_USER_ID);
      if (result.changes === 0) {
        db.exec('ROLLBACK');
        return res.status(404).json({ error: '自建模板不存在' });
      }
      db.prepare('DELETE FROM template_progress WHERE template_id = ? AND user_id = ?').run(
        customId(dbId),
        DEFAULT_USER_ID,
      );
      db.prepare('DELETE FROM template_example_overrides WHERE user_id = ? AND template_id = ?').run(
        DEFAULT_USER_ID,
        customId(dbId),
      );
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    res.json({ ok: true });
  });

  // ---------- 例题练习 ----------

  // POST /api/templates/:id/examples  body: { raw } → 给任意模板追加一题（格式同题单导入）
  r.post('/:id/examples', (req, res) => {
    const id = String(req.params.id ?? '');
    if (!assertTemplateExists(db, id)) return res.status(404).json({ error: '模板不存在' });
    const raw: string = typeof req.body?.raw === 'string' ? req.body.raw.trim() : '';
    const parsed = parseProblemListText(raw);
    const lineCount = raw.split(/\r?\n/).filter((line) => line.trim()).length;
    if (!raw || lineCount !== 1 || parsed.length !== 1) return res.status(400).json({ error: '请提供一行可识别的题号或链接' });
    const item = parsed[0];
    const examples = readExamples(id);
    if (examples.some((ex) => ex.platform === item.platform && ex.key === item.problemKey)) {
      return res.status(409).json({ error: '这道题已在例题列表中' });
    }
    examples.push({
      platform: item.platform,
      key: item.problemKey,
      title: item.title || item.problemKey,
      url: item.url || '',
    });
    saveExamples(id, examples);
    res.json({ ok: true });
  });

  // DELETE /api/templates/:id/examples/:index → 删除当前例题列表中的一题
  r.delete('/:id/examples/:index', (req, res) => {
    const id = String(req.params.id ?? '');
    if (!assertTemplateExists(db, id)) return res.status(404).json({ error: '模板不存在' });
    const index = Number(req.params.index);
    const examples = readExamples(id);
    if (!Number.isInteger(index) || index < 0 || index >= examples.length) {
      return res.status(404).json({ error: '例题不存在' });
    }
    examples.splice(index, 1);
    saveExamples(id, examples);
    res.json({ ok: true });
  });

  // POST /api/templates/examples/collect
  // body: { platform, key, title, url?, tags? } → 例题一键入库题目管理（不产生提交，不污染统计）
  r.post('/examples/collect', (req, res) => {
    const { platform, key, title, url, tags } = req.body ?? {};
    if (typeof platform !== 'string' || !['codeforces', 'atcoder', 'luogu', 'nowcoder'].includes(platform)) {
      return res.status(400).json({ error: 'platform 非法' });
    }
    if (typeof key !== 'string' || !key.trim()) {
      return res.status(400).json({ error: 'key 必填' });
    }
    const result = upsertBankProblems(db, [
      {
        platform: platform as PlatformId,
        problemKey: key.trim(),
        title: typeof title === 'string' && title ? title : key.trim(),
        difficulty: null, // 例题难度由回填/同步补全，模板侧不臆测
        nativeDifficulty: null,
        difficultyScale: null,
        url: typeof url === 'string' && url ? url : null,
        tags: Array.isArray(tags) ? tags.map(String).filter(Boolean) : [],
      },
    ]);
    res.json({ ok: true, ...(result[0] ?? { inserted: 0, updated: 0 }) });
  });

  // POST /api/templates/examples/sync
  // body: { templateId } → 按该模板例题涉及的平台，用已绑定账号增量拉取最新提交，
  // 刷新例题 AC 状态（写完例题后一键同步，无需去题目管理页手动同步）。
  // 未绑定账号的平台返回引导提示而非失败，单平台失败不影响其余平台。
  r.post('/examples/sync', asyncHandler(async (req, res) => {
    const templateId = req.body?.templateId;
    if (typeof templateId !== 'string' || !templateId) {
      return res.status(400).json({ error: 'templateId 必填' });
    }
    if (!assertTemplateExists(db, templateId)) return res.status(404).json({ error: `模板 ${templateId} 不存在` });
    const examples = readExamples(templateId);
    if (examples.length === 0) return res.status(404).json({ error: '该模板还没有例题' });
    const results: Array<Omit<SyncResult, 'handle'> & { handle: string | null }> = [];
    for (const platform of new Set(examples.map((ex) => ex.platform))) {
      const account = db
        .prepare(
          'SELECT handle FROM platform_accounts WHERE user_id = ? AND platform = ? AND enabled = 1 ORDER BY id LIMIT 1',
        )
        .get(DEFAULT_USER_ID, platform) as { handle: string } | undefined;
      if (!account) {
        results.push({
          platform,
          handle: null,
          imported: 0,
          skipped: 0,
          errors: [`未绑定 ${getPlatform(platform)?.meta.name ?? platform} 账号，请到「设置」绑定账号后重试`],
        });
        continue;
      }
      results.push(await syncPlatform(db, platform, account.handle));
    }
    res.json({ results });
  }));

  // ---------- 学习进度 ----------

  // PUT /api/templates/:id/content  body: { code?, idea?, complexity?, url? }
  // 用户为自己写的大纲条目填充模板内容（自建模板走 PATCH /custom/:id）
  r.put('/:id/content', (req, res) => {
    const id = req.params.id;
    if (!isTemplateId(id)) return res.status(404).json({ error: `课程中不存在模板 ${id}` });
    const body = req.body ?? {};
    const code = typeof body.code === 'string' ? body.code : '';
    if (code.length > 20000) return res.status(400).json({ error: 'code 过长（> 20000 字符）' });
    const idea = typeof body.idea === 'string' ? body.idea.slice(0, 5000) : '';
    const complexity = typeof body.complexity === 'string' ? body.complexity.slice(0, 200) : '';
    const url = typeof body.url === 'string' && body.url.trim() !== '' ? body.url.trim().slice(0, 500) : null;
    const hasContent = code.trim() !== '' || idea.trim() !== '';
    // 部分更新：只覆盖本次**显式传入**的字段，未传的保留库内原值。此前全列覆盖会把未传
    // 字段一律落 NULL —— AI「完善已有模板」只发 code 时，用户先手写的 idea/complexity/url
    // 被一并清掉（数据丢失）。显式传空串仍清空对应字段（typeof 为 string），与「缺省保留」区分。
    const sets: string[] = [];
    if (typeof body.code === 'string') sets.push('code = excluded.code');
    if (typeof body.idea === 'string') sets.push('idea = excluded.idea');
    if (typeof body.complexity === 'string') sets.push('complexity = excluded.complexity');
    if (typeof body.url === 'string') sets.push('url = excluded.url');
    sets.push("updated_at = datetime('now')");
    db.prepare(
      `INSERT INTO template_progress (template_id, user_id, status, code, idea, complexity, url, updated_at)
       VALUES (?, ?, 'todo', ?, ?, ?, ?, datetime('now'))
       ON CONFLICT (user_id, template_id)
       DO UPDATE SET ${sets.join(', ')}`,
    ).run(id, DEFAULT_USER_ID, code || null, idea || null, complexity || null, url);
    res.json({ ok: true, hasContent });
  });

  // POST /api/templates/:id/status  body: { status: 'todo'|'learning'|'mastered' }
  r.post('/:id/status', (req, res) => {
    const { status } = req.body ?? {};
    if (!TEMPLATE_STATUSES.includes(status)) {
      return res.status(400).json({ error: "status 需为 'todo' | 'learning' | 'mastered'" });
    }
    const id = req.params.id;
    if (!assertTemplateExists(db, id)) return res.status(404).json({ error: `课程中不存在模板 ${id}` });
    db.prepare(
      `INSERT INTO template_progress (template_id, user_id, status, mastered_at, updated_at)
       VALUES (?, ?, ?, ?, datetime('now'))
       ON CONFLICT (user_id, template_id)
       DO UPDATE SET status = excluded.status,
                     mastered_at = excluded.mastered_at,
                     updated_at = datetime('now')`,
    ).run(id, DEFAULT_USER_ID, status, status === 'mastered' ? new Date().toISOString() : null);
    res.json({ ok: true });
  });

  // PATCH /api/templates/:id/note  body: { note }
  r.patch('/:id/note', (req, res) => {
    const note = req.body?.note;
    if (typeof note !== 'string') return res.status(400).json({ error: 'note 需为字符串' });
    const id = req.params.id;
    if (!assertTemplateExists(db, id)) return res.status(404).json({ error: `课程中不存在模板 ${id}` });
    db.prepare(
      `INSERT INTO template_progress (template_id, user_id, status, note) VALUES (?, ?, 'todo', ?)
       ON CONFLICT (user_id, template_id)
       DO UPDATE SET note = excluded.note, updated_at = datetime('now')`,
    ).run(id, DEFAULT_USER_ID, note.trim() === '' ? null : note);
    res.json({ ok: true });
  });

  // ---------- 导出 ----------
  // GET /api/templates/export.md → 一键导出「自己写过的模板」（全部自建模板 + 内置条目中写过内容的笔记）为 Markdown。
  // 先落地简单文件；后续 Word / PDF 在此基础上扩展（复用 buildExportBundle 的结构化数据）。
  r.get('/export.md', (_req, res) => {
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="icpc-templates.md"');
    res.send(renderTemplatesMarkdown(db));
  });

  // GET /api/templates/export.pdf → 直接由结构化 bundle 生成 Typst，再编译为 PDF。
  r.get(
    '/export.pdf',
    asyncHandler(async (_req, res) => {
      const bundle = buildExportBundle(db);
      const compile =
        options.compilePdf ??
        ((value: ExportBundle) =>
          compileTypstToPdf(renderTemplatesTypst(value), { dataDir: options.dataDir }));
      const pdf = await compile(bundle);
      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="icpc-templates-${stamp}.pdf"`);
      res.send(pdf);
    }),
  );

  // 未知子路径统一提示
  r.use((_req, res) => res.status(404).json({ error: '未知模板接口' }));
  return r;
}
