import fs from 'node:fs';
import path from 'node:path';
import type { PlatformId } from '../../../shared/src/index.ts';
import { canonicalTag } from '../../../shared/src/index.ts';
import type { AiConfig } from '../config.ts';
import type { Db } from '../db/index.ts';
import { DEFAULT_USER_ID } from '../constants.ts';
import { localToday } from '../dates.ts';
import { AiProvider } from '../ai/provider.ts';
import { chatWithProblemReading } from '../ai/problem-reading-chat.ts';
import { prepareStatementEvidence, renderStatementEvidence, savedStatementCookies } from '../problems/statements.ts';
import { computeTrend } from '../analysis/trend.ts';
import { computeWeakness, type WeaknessProfile } from '../analysis/weakness.ts';
import { buildPracticeSummary, renderSummaryForPrompt, type PracticeSummary } from '../analysis/summary.ts';
import { filterNoiseTags } from '../analysis/tags.ts';
import { getAdapter } from '../adapters/registry.ts';
import { listUpcomingReviewItems } from '../reviews/query.ts';
import { problemStatuses } from '../problems/trainingCatalog.ts';
import { parseProblemListText } from '../problems/parseProblemList.ts';
import { SERVER_ROOT } from '../server-root.ts';
import { scheduleIncomingTasks } from './availability.ts';

/** 提示词模板：懒加载（SEA bundle 中磁盘路径不存在，注入值优先；dev 首次调用读文件） */
let promptOverride: string | null = null;
let promptFromDisk: string | null = null;

export function setPromptTemplate(tpl: string): void {
  promptOverride = tpl;
}

export function PROMPT_TEMPLATE(): string {
  if (promptOverride !== null) return promptOverride;
  if (promptFromDisk === null) {
    promptFromDisk = fs.readFileSync(path.join(SERVER_ROOT, 'src', 'ai', 'plan-prompt.md'), 'utf8');
  }
  return promptFromDisk;
}

export const TASK_KINDS = ['practice', 'review', 'topic', 'contest'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export interface PlanTaskInput {
  date: string;
  title: string;
  kind?: string;
  platform?: PlatformId;
  problemKey?: string;
  url?: string;
  note?: string;
}

export interface PlanInput {
  title: string;
  goal: string;
  startDate: string;
  days: number;
  tasks: PlanTaskInput[];
}

export interface RecommendProblem {
  platform: PlatformId;
  problemKey: string;
  title: string;
  difficulty: number | null;
  tags: string[];
  url: string | null;
  /** 分组选题时标注：weak=未 AC 弱项新题，review=已 AC 复习用 */
  role?: 'weak' | 'review';
}

/** 弱项 tag 分组（导出提示词用） */
export interface WeakTagGroup {
  tag: string;
  /** 弱项程度（画像 gap，越大越弱；无画像时为 0） */
  gap: number;
  problems: RecommendProblem[];
}

export interface PlanPackage {
  profile: WeaknessProfile;
  trend: ReturnType<typeof computeTrend>;
  /** 分组后的推荐题（扁平导出，供 API 消费方使用） */
  problems: RecommendProblem[];
  /** 弱项 tag 分组结构（problems 的分组视图） */
  problemGroups: WeakTagGroup[];
  level: UserLevel;
  /** 完整个人练习数据汇总（结构化，含趋势/近期 AC/卡壳题/复习库/课程进度/打卡） */
  summary: PracticeSummary;
  /** 注入提示词的数据汇总精简版（Markdown 行） */
  summaryPrompt: string;
  prompt: string;
  meta: { startDate: string; days: number; requirements?: string; generatedAt: string };
}

export function addDays(dateStr: string, n: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function today(): string {
  return localToday();
}

/**
 * 严格日历日期校验：正则 + 回环比对。
 * 只有正则不够——Date.parse 会把 '2026-09-31T00:00:00Z' 回滚成 10-01（合法毫秒数），
 * '2026-02-30' 同理；落库后该任务匹配不到任何日历格、/api/checkins/date/:date 查不到，
 * 成为日历上的"隐身任务"。回环比对保证字符串本身就是真实存在的日历日。
 */
export function isCalendarDate(d: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const ms = Date.parse(`${d}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === d;
}

export function renderTemplate(tpl: string, vars: Record<string, string>): string {
  return tpl.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? `{${k}}`);
}

/**
 * 任务选题补链：platform/problemKey 精确匹配题库 → 题名模糊匹配 → 适配器按 key 构造链接。
 * savePlan 与 applyPlanModification 共用，保证任务可点击跳转的兜底行为一致。
 */
function resolveTaskLink(
  db: Db,
  t: { title: string; platform?: PlatformId; problemKey?: string; url?: string },
): { problemId: number | null; url: string | null } {
  let problemId: number | null = null;
  let finalUrl = t.url ?? null;
  if (t.platform && t.problemKey) {
    const p = db
      .prepare('SELECT id, url FROM problems WHERE platform = ? AND problem_key = ?')
      .get(t.platform, t.problemKey) as { id: number; url: string | null } | undefined;
    problemId = p?.id ?? null;
    // url 兜底 1：任务未带链接但题目有链接 → 用题目链接，保证可点击跳转
    if (!finalUrl && p?.url) finalUrl = p.url;
  }
  // url 兜底 2：platform/problemKey 没匹配上（AI 编造 key 或只给标题）→
  // 反向模糊匹配：题名出现在任务标题里（instr(taskTitle, title)）即视为同一题；
  // 仍找不到再用平台适配器按 key 构造链接（用户要求任务可点击跳转）
  if (!finalUrl && t.platform) {
    const p = db
      .prepare(
        `SELECT id, url FROM problems
          WHERE platform = ?
            AND url IS NOT NULL
            AND (problem_key = ? COLLATE NOCASE
                 OR (length(title) >= 3 AND instr(?, title) > 0))
          LIMIT 1`,
      )
      .get(t.platform, t.problemKey ?? '', t.title) as
      | { id: number; url: string }
      | undefined;
    if (p) {
      problemId = p.id;
      finalUrl = p.url;
    }
  }
  if (!finalUrl && t.platform) {
    finalUrl = getAdapter(t.platform)?.problemUrl({ problemKey: t.problemKey ?? '' }) ?? null;
  }
  return { problemId, url: finalUrl };
}

/** 校验并持久化一份计划（plans + plan_tasks 事务），返回 planId。 */
export function savePlan(
  db: Db,
  userId: number,
  input: PlanInput,
  source: 'ai' | 'template' | 'manual',
  rawPrompt?: string,
): number {
  if (!input.title.trim()) throw new Error('计划标题不能为空');
  if (!isCalendarDate(input.startDate)) throw new Error('startDate 日期非法（需为真实存在的 YYYY-MM-DD）');
  if (!Number.isInteger(input.days) || input.days <= 0 || input.days > 90) {
    throw new Error('days 非法（1-90）');
  }
  if (!Array.isArray(input.tasks) || input.tasks.length === 0) {
    throw new Error('计划至少需要 1 个任务');
  }
  const validated = input.tasks.map((t, i) => {
    if (!isCalendarDate(t.date)) throw new Error(`任务 ${i + 1} 日期非法（需为真实存在的 YYYY-MM-DD）`);
    const kind = t.kind ?? 'practice';
    if (!(TASK_KINDS as readonly string[]).includes(kind)) {
      throw new Error(`任务 ${i + 1} kind 非法: ${kind}`);
    }
    if (!t.title.trim()) throw new Error(`任务 ${i + 1} 缺少标题`);
    return {
      date: t.date,
      title: t.title.trim(),
      kind,
      platform: t.platform,
      problemKey: t.problemKey?.trim(),
      url: t.url?.trim() || undefined,
      note: t.note,
    };
  });

  const tasks = scheduleIncomingTasks(db, userId, validated);
  const endDate = tasks.reduce((end, task) => task.date > end ? task.date : end, addDays(input.startDate, input.days - 1));
  db.exec('BEGIN');
  try {
    const r = db
      .prepare(
        `INSERT INTO plans (user_id, title, goal, start_date, end_date, source, raw_prompt)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        userId,
        input.title.trim(),
        input.goal ?? '',
        input.startDate,
        endDate,
        source,
        rawPrompt ?? null,
      );
    const planId = Number(r.lastInsertRowid);
    const insTask = db.prepare(
      `INSERT INTO plan_tasks (plan_id, task_date, title, kind, problem_id, url, note)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const t of tasks) {
      const { problemId, url } = resolveTaskLink(db, { title: t.title, platform: t.platform, problemKey: t.problemKey, url: t.url });
      insTask.run(planId, t.date, t.title, t.kind, problemId, url, t.note ?? null);
    }
    db.exec('COMMIT');
    return planId;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/**
 * 生成训练计划：优先调用 AI（OpenAI 兼容），失败或未配置时降级为模板计划。
 * requirements：用户手写的训练要求，注入 AI 提示词（模板路径无 AI 参与，仅记录到目标）。
 */
export async function generatePlan(
  db: Db,
  aiConfig: AiConfig,
  opts: { days?: number; startDate?: string; dailyTasks?: number; requirements?: string; provider?: Pick<AiProvider, 'chat' | 'enabled'>; fetchStatementFn?: typeof fetch; signal?: AbortSignal } = {},
): Promise<{ planId: number; source: 'ai' | 'template'; title: string; fallbackReason?: string }> {
  const userId = DEFAULT_USER_ID;
  const days = opts.days ?? 14;
  const startDate = opts.startDate ?? today();
  const pkg = buildPlanPackage(db, userId, {
    days,
    startDate,
    dailyTasks: opts.dailyTasks,
    requirements: opts.requirements,
  });
  const provider = opts.provider ?? new AiProvider(aiConfig);

  let fallbackReason = '未配置或未启用 AI，已使用模板计划。';
  if (provider.enabled) {
    try {
      const cookies = savedStatementCookies(db);
      await prepareStatementEvidence(db, pkg.problems, { fetchFn: opts.fetchStatementFn, cookies, signal: opts.signal });
      const freshPrompt = buildPlanPackage(db, userId, { days, startDate, dailyTasks: opts.dailyTasks, requirements: opts.requirements }).prompt;
      const raw = await chatWithProblemReading(provider, [
        { role: 'system', content: '你是 ICPC 备赛教练，只输出严格 JSON，不加任何解释。' },
        { role: 'user', content: freshPrompt },
      ], { db, userId, cfg: aiConfig, cookies, fetchFn: opts.fetchStatementFn, signal: opts.signal });
      const parsed = parsePlanJson(raw, startDate, days);
      const planId = savePlan(db, userId, parsed, 'ai', raw);
      return { planId, source: 'ai', title: parsed.title };
    } catch (e) {
      opts.signal?.throwIfAborted();
      const message = e instanceof Error ? e.message : '';
      fallbackReason = /401|403|api.?key|unauthorized/i.test(message)
        ? 'AI 凭据无效或权限不足，请检查 AI 配置。'
        : /429|rate.?limit/i.test(message)
          ? 'AI 服务请求过于频繁，请稍后重试。'
          : /timeout|timed.?out|abort/i.test(message)
            ? 'AI 服务响应超时，请稍后重试。'
            : /network|fetch|connect|HTTP 5\d\d/i.test(message)
              ? '无法连接 AI 服务或服务暂不可用，请检查网络后重试。'
              : 'AI 未返回有效计划，请重试或更换模型。';
      console.warn(`[plans] AI 生成失败，降级为模板计划: ${fallbackReason}`);
    }
  }
  const tpl = templatePlan(db, pkg.profile, startDate, days, opts.dailyTasks);
  const planId = savePlan(db, userId, tpl, 'template');
  return { planId, source: 'template', title: tpl.title, fallbackReason };
}

/** 构建供 AI 使用的数据包（含渲染后的提示词）。 */
export function buildPlanPackage(
  db: Db,
  userId: number,
  opts: { days?: number; startDate?: string; dailyTasks?: number; requirements?: string } = {},
): PlanPackage {
  const days = opts.days ?? 14;
  const startDate = opts.startDate ?? today();
  const dailyTasks = typeof opts.dailyTasks === 'number' ? opts.dailyTasks : undefined;
  const requirements =
    typeof opts.requirements === 'string' && opts.requirements.trim() !== ''
      ? opts.requirements.trim()
      : undefined;
  // minAttempts=5：过小的样本（如 3 次提交 0AC）不足以支撑"弱项"结论
  const profile = computeWeakness(db, userId, { minAttempts: 5, topN: 8 });
  const trend = computeTrend(db, userId, 12);
  const level = computeUserLevel(db, userId);
  const summary = buildPracticeSummary(db, userId);
  const summaryPrompt = renderSummaryForPrompt(summary);
  const problems = recommendProblemsByWeakTag(db, profile, {
    level,
    // 新题冗余：按每天任务密度 ×2 备选（未指定密度按 2 题/天 估算），
    // 保证 AI 选漏/剔除某题后仍有充足余量
    minNewProblems: days * (dailyTasks ?? 2) * 2,
  });

  const prompt = renderTemplate(PROMPT_TEMPLATE(), {
    days: String(days),
    startDate,
    dailyTasks: dailyTasks !== undefined ? String(dailyTasks) : '1-3',
    level: JSON.stringify(level),
    weakness: JSON.stringify(profile.items),
    trend: JSON.stringify(trend),
    summary: summaryPrompt,
    problems: renderProblemGroups(problems),
    statements: renderStatementEvidence(db, problems.flatMap(g => g.problems)),
    // 用户手写的训练要求：未填写时给出"无"占位，避免模板占位符残留
    requirements: requirements ?? '（无额外要求）',
  });

  return {
    profile,
    trend,
    problems: problems.flatMap((g) => g.problems),
    problemGroups: problems,
    level,
    summary,
    summaryPrompt,
    prompt,
    meta: { startDate, days, requirements, generatedAt: new Date().toISOString() },
  };
}

/** 用户当前水平画像（供 AI 锚定训练难度）：已 AC 题难度分位。 */
export interface UserLevel {
  /** 已 AC 且有难度的题数 */
  solvedCount: number;
  /** AC 难度中位数（P50） */
  medianDifficulty: number | null;
  /** AC 难度 P75 */
  p75Difficulty: number | null;
  /** 建议训练区间 [下限, 上限]（中位数 ~ P75+200，向上适度挑战） */
  suggestedRange: [number, number] | null;
}

/** 计算用户 AC 难度分位（CF rating 统一标尺）；样本不足时返回 null。 */
export function computeUserLevel(db: Db, userId: number, minSample = 10): UserLevel {
  // 注意按"题"去重而非难度值去重：同一难度下多道 AC 题各计一次
  // JOIN 聚合派生表而非逐行 EXISTS：原写法对每道题各跑一次 submissions 子查询，
  // 题库 2 万题时即 2 万次子查询（P1-1）
  const diffs = (
    db
      .prepare(
        `SELECT p.difficulty AS difficulty
           FROM problems p
           JOIN (SELECT DISTINCT problem_id FROM submissions
                  WHERE user_id = ? AND verdict = 'AC') ac ON ac.problem_id = p.id
          WHERE p.difficulty IS NOT NULL`,
      )
      .all(userId) as Array<{ difficulty: number }>
  )
    .map((r) => r.difficulty)
    .sort((a, b) => a - b);
  if (diffs.length < minSample) {
    return { solvedCount: diffs.length, medianDifficulty: null, p75Difficulty: null, suggestedRange: null };
  }
  const q = (p: number): number => {
    const idx = Math.min(diffs.length - 1, Math.floor(p * (diffs.length - 1)));
    return diffs[idx];
  };
  const median = q(0.5);
  const p75 = q(0.75);
  return {
    solvedCount: diffs.length,
    medianDifficulty: median,
    p75Difficulty: p75,
    suggestedRange: [Math.max(800, median - 100), p75 + 200],
  };
}

/**
 * 口径说明（有意保留的差异）：本函数读 p.tags（题源原始标签）而非知识点标注。
 * 原因是它做的是「候选池筛选」（需要尽量宽地捞出可练的题），
 * 而弱项判断读知识点标注——与 analysis/weakness.ts 的口径不同是刻意的，
 * 见 docs/superpowers/specs/2026-09-13-knowledge-cleaning-redesign.md §2.5。
 */
export function recommendProblems(
  db: Db,
  profile: WeaknessProfile,
  opts: { limit?: number; level?: UserLevel | null } = {},
): RecommendProblem[] {
  const limit = opts.limit ?? 80;
  const level = opts.level === undefined ? computeUserLevel(db, DEFAULT_USER_ID) : opts.level;
  const [lo, hi] = level?.suggestedRange ?? [null, null];

  // 难度区间与「未 AC」全部下推 SQL：候选集从全表 2 万题缩到实际可用范围，
  // 避免把整库取回内存后再 filter（P1-1）。
  // AC 集合先预聚合成派生表再反连接：裸 LEFT JOIN / NOT EXISTS 在无统计信息时
  // 会被 planner 翻转为逐题扫全用户提交（实测 9s+），派生表计划恒定。
  const all = db
    .prepare(
      `SELECT p.platform, p.problem_key, p.title, p.difficulty, p.url, p.tags
         FROM problems p
         LEFT JOIN (
           SELECT DISTINCT problem_id FROM submissions WHERE user_id = ? AND verdict = 'AC'
         ) s ON s.problem_id = p.id
        WHERE s.problem_id IS NULL
          AND p.url IS NOT NULL
          AND (? IS NULL OR p.difficulty >= ?)
          AND (? IS NULL OR p.difficulty <= ?)`,
    )
    .all(DEFAULT_USER_ID, lo, lo, hi, hi) as Array<{
    platform: PlatformId;
    problem_key: string;
    title: string;
    difficulty: number | null;
    url: string | null;
    tags: string;
  }>;

  const weakTags = new Set(profile.items.map((i) => i.tag));
  return all
    .map((p) => {
      let tags: string[] = [];
      try {
        tags = JSON.parse(p.tags) as string[];
      } catch {
        tags = [];
      }
      return {
        platform: p.platform,
        problemKey: p.problem_key,
        title: p.title,
        difficulty: p.difficulty,
        tags: filterNoiseTags(tags).map((t) => canonicalTag(t)),
        url: p.url,
        score: tags.filter((t) => weakTags.has(canonicalTag(t))).length,
      };
    })
    .sort((a, b) => b.score - a.score || (a.difficulty ?? 9999) - (b.difficulty ?? 9999))
    .slice(0, limit)
    .map(({ score: _score, ...p }) => p);
}

/**
 * 口径说明（有意保留的差异）：本函数读 p.tags（题源原始标签）而非知识点标注。
 * 原因是它做的是「候选池筛选」（需要尽量宽地捞出可练的题），
 * 而弱项判断读知识点标注——与 analysis/weakness.ts 的口径不同是刻意的，
 * 见 docs/superpowers/specs/2026-09-13-knowledge-cleaning-redesign.md §2.5。
 *
 * 按弱项 tag 分组选题（导出提示词 / AI 生成用）：
 * - 每个弱项 tag 一组，组内未 AC 优先（role=weak）、难度锚定用户水平区间
 * - 已 AC 的题默认不选，仅每组保留少量作复习参考（role=review，取 AC 时间最久的）
 * - 弱项 tag 覆盖不到的候选（无标签/标签不在弱项内）归入「综合练习」组兜底
 * - 每组基础 perTag 题（默认 5），新题总量不足 minNewProblems 时按弱项优先轮转补齐
 *   （优先补难度区间内的题，仍不足则放宽难度限制），确保计划天数 × 2 的选题冗余
 */
export function recommendProblemsByWeakTag(
  db: Db,
  profile: WeaknessProfile,
  opts: {
    perTag?: number;
    reviewPerTag?: number;
    /** 未 AC 新题总量下限（如计划 14 天 → 28 题）；不传则仅按 perTag 基础量选取 */
    minNewProblems?: number;
    level?: UserLevel | null;
  } = {},
): WeakTagGroup[] {
  const perTag = opts.perTag ?? 5;
  const reviewPerTag = opts.reviewPerTag ?? 1;
  const minNew = opts.minNewProblems ?? 0;
  const level = opts.level === undefined ? computeUserLevel(db, DEFAULT_USER_ID) : opts.level;

  // 单次 JOIN 取回 AC 状态与最近 AC 时间：原实现对每道题各跑 2 次子查询
  // （EXISTS + MAX），题库 2 万题即 4 万次子查询（P1-1）。这里把 AC 提交预聚合成
  // 派生表（每用户一次）再 1:1 JOIN —— 裸 LEFT JOIN 在无统计信息时会被 planner
  // 翻转为逐题扫全用户提交（实测 9s+），派生表计划恒定。
  // 注意 last_ac_at 对应 is_ac，与 EXISTS/MAX 的判定集合一致（同一 user_id + verdict='AC'）。
  const all = db
    .prepare(
      `SELECT p.platform, p.problem_key, p.title, p.difficulty, p.url, p.tags,
              CASE WHEN s.problem_id IS NOT NULL THEN 1 ELSE 0 END AS aced,
              s.last_ac_at
         FROM problems p
         LEFT JOIN (
           SELECT problem_id, MAX(submitted_at) AS last_ac_at
             FROM submissions
            WHERE user_id = ? AND verdict = 'AC'
            GROUP BY problem_id
         ) s ON s.problem_id = p.id
        WHERE p.url IS NOT NULL`,
    )
    .all(DEFAULT_USER_ID) as Array<{
    platform: PlatformId;
    problem_key: string;
    title: string;
    difficulty: number | null;
    url: string | null;
    tags: string;
    aced: number;
    last_ac_at: string | null;
  }>;

  const weakTags = profile.items.map((i) => i.tag);
  const gapByTag = new Map(profile.items.map((i) => [i.tag, i.evidenceGap ?? i.gap]));
  const [lo, hi] = level?.suggestedRange ?? [null, null];
  const inRange = (d: number | null): boolean => {
    if (lo === null || hi === null) return true; // 样本不足：不过滤难度
    return d !== null && d >= lo && d <= hi;
  };

  interface Candidate extends RecommendProblem {
    lastAcAt: string | null;
  }
  const toCandidate = (p: (typeof all)[number]): Candidate => {
    let tags: string[] = [];
    try {
      tags = JSON.parse(p.tags) as string[];
    } catch {
      tags = [];
    }
    return {
      platform: p.platform,
      problemKey: p.problem_key,
      title: p.title,
      difficulty: p.difficulty,
      tags: filterNoiseTags(tags).map((t) => canonicalTag(t)),
      url: p.url,
      ...(p.aced ? { role: 'review' as const } : { role: 'weak' as const }),
      lastAcAt: p.last_ac_at,
    };
  };

  // 分组：弱项 tag 命中入对应组；无弱项标签命中的未 AC 题入「综合练习」兜底组
  const groups = new Map<string, Candidate[]>();
  for (const tag of weakTags) groups.set(tag, []);
  const misc: Candidate[] = [];
  const used = new Set<string>(); // 跨组去重：同一题只进一个组
  for (const row of all) {
    if (!row.url) continue;
    const c = toCandidate(row);
    const key = `${c.platform}:${c.problemKey}`;
    if (used.has(key)) continue;
    const hit = c.tags.find((t) => groups.has(t));
    if (hit) {
      groups.get(hit)!.push(c);
      used.add(key);
    } else if (!c.tags.some((t) => weakTags.includes(t)) && !row.aced) {
      // 未 AC 且不命中任何弱项 tag → 综合练习候选（AC 题不进兜底组，复习位在弱项组内）
      misc.push(c);
      used.add(key);
    }
  }

  /** 组内新题候选排序：难度区间内按难度升序在前，区间外（扩充兜底用）靠后 */
  const orderedWeak = (list: Candidate[]): Candidate[] =>
    [...list]
      .filter((c) => c.role === 'weak')
      .sort((a, b) => {
        const aIn = inRange(a.difficulty) ? 0 : 1;
        const bIn = inRange(b.difficulty) ? 0 : 1;
        return aIn - bIn || (a.difficulty ?? 9999) - (b.difficulty ?? 9999);
      });

  const pickReview = (list: Candidate[]): Candidate[] =>
    // 复习位：该组内已 AC、且 AC 时间较久的题（久未重做优先）
    [...list]
      .filter((c) => c.role === 'review')
      .sort((a, b) => (a.lastAcAt ?? '').localeCompare(b.lastAcAt ?? ''))
      .slice(0, reviewPerTag);

  // 第 1 轮：每组按基础量选取（仅区间内新题）
  interface Picked {
    tag: string;
    gap: number;
    weak: Candidate[];
    review: Candidate[];
    rest: Candidate[]; // 组内剩余新题候选（扩充轮转用）
  }
  const pickedList: Picked[] = [];
  const consider = (tag: string, gap: number, list: Candidate[]): Picked | undefined => {
    const ordered = orderedWeak(list);
    const weak = ordered.filter((c) => inRange(c.difficulty)).slice(0, perTag);
    const rest = ordered.filter((c) => !weak.includes(c));
    const review = pickReview(list);
    if (weak.length + review.length === 0) return undefined;
    const picked: Picked = { tag, gap, weak, review, rest };
    pickedList.push(picked);
    return picked;
  };
  for (const [tag, list] of groups) consider(tag, gapByTag.get(tag) ?? 0, list);
  const miscPicked = consider('综合练习', 0, misc);

  // 第 2 轮：新题总量不足 minNew 时补齐——先跨组轮转补难度区间内的剩余候选
  // （弱项组优先，按 gap 降序），区间内补尽后才放宽到区间外题（仍按组轮转）。
  // rest 中区间内候选已排在区间外之前，inRange 分桶后两轮各取各的。
  const weakGroups = [...pickedList].sort((a, b) => b.gap - a.gap);
  const refill = [...weakGroups, ...(miscPicked ? [miscPicked] : [])];
  const totalWeak = (): number => pickedList.reduce((n, p) => n + p.weak.length, 0);
  const takeRound = (inRangeOnly: boolean): void => {
    for (let i = 0; totalWeak() < minNew; i += 1) {
      const g = refill[i % refill.length];
      if (!g || refill.every((x) => !x.rest.some((c) => inRangeOnly === inRange(c.difficulty)))) break;
      const idx = g.rest.findIndex((c) => inRangeOnly === inRange(c.difficulty));
      if (idx === -1) continue;
      const [next] = g.rest.splice(idx, 1);
      g.weak.push(next);
    }
  };
  takeRound(true); // 区间内优先
  takeRound(false); // 仍不足 → 放宽难度限制

  return pickedList.map((p) => ({
    tag: p.tag,
    gap: p.gap,
    problems: [...p.weak, ...p.review],
  }));
}

/** 分组候选渲染为提示词用 Markdown 列表（AI 对结构化分组的遵循度高于大 JSON 数组）。 */
export function renderProblemGroups(groups: WeakTagGroup[]): string {
  if (groups.length === 0) {
    return '（暂无候选：题库为空或所有候选均已 AC，可自行安排平台选题）';
  }
  const weakCount = groups.reduce((n, g) => n + g.problems.filter((p) => p.role !== 'review').length, 0);
  const reviewCount = groups.reduce((n, g) => n + g.problems.filter((p) => p.role === 'review').length, 0);
  const lines: string[] = [`（新题 ${weakCount} 道、已 AC 复习题 ${reviewCount} 道）`];
  for (const g of groups) {
    lines.push(`### ${g.tag}${g.gap > 0 ? `（弱项 gap=${g.gap}）` : ''}`);
    for (const p of g.problems) {
      const parts = [
        `- ${p.platform}/${p.problemKey}《${p.title}》`,
        p.difficulty !== null ? `难度${p.difficulty}` : '难度未知',
        p.role === 'review' ? '已AC-可作复习' : '未AC',
      ];
      if (p.url) parts.push(p.url);
      lines.push(parts.join(' | '));
    }
  }
  return lines.join('\n');
}

/** 解析 AI 输出的 JSON，校验基本结构。容错：围栏、前后解释性文字、尾逗号、畸形任务条目。 */
export function parsePlanJson(raw: string, _startDate: string, _days: number): PlanInput {
  let text = raw.trim();
  // 去掉任意位置的 ``` / ```json 围栏（模型偶尔在围栏外补一句说明）
  if (text.includes('```')) {
    text = text.replace(/```[a-zA-Z]*\s*/g, '').trim();
  }
  // 截取首个 { 到最后一个 }（容忍 JSON 前后的自然语言包装）
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start !== -1 && end > start) text = text.slice(start, end + 1);
  let obj: { title?: unknown; goal?: unknown; tasks?: unknown };
  try {
    obj = JSON.parse(text) as typeof obj;
  } catch (e) {
    // 二次容错：模型常见错误——对象/数组末尾多余逗号
    try {
      obj = JSON.parse(text.replace(/,\s*([}\]])/g, '$1')) as typeof obj;
    } catch {
      throw new Error(`AI 输出不是合法 JSON: ${(e as Error).message}`);
    }
  }
  if (typeof obj.title !== 'string' || !obj.title.trim()) throw new Error('AI 输出缺少 title');
  if (!Array.isArray(obj.tasks) || obj.tasks.length === 0) throw new Error('AI 输出缺少 tasks');
  // 计划期边界（闭区间）：AI 输出的日期必须落在期内，否则丢弃该条目
  const startMs = Date.parse(`${_startDate}T00:00:00Z`);
  const endMs = startMs + (_days - 1) * 86_400_000;
  const inRange = (d: string): boolean => {
    const ms = Date.parse(`${d}T00:00:00Z`);
    return Number.isFinite(ms) && ms >= startMs && ms <= endMs;
  };
  // 逐条清洗：丢弃缺 title/date 或日期在计划期外的条目，未知 kind 回退为 practice
  const tasks = (obj.tasks as unknown[])
    .filter((t): t is Record<string, unknown> => typeof t === 'object' && t !== null)
    .filter((t) => typeof t.title === 'string' && t.title.trim() && typeof t.date === 'string')
    .filter((t) => inRange(t.date as string))
    .map((t) => ({
      date: t.date as string,
      title: t.title as string,
      kind: TASK_KINDS.includes(t.kind as TaskKind) ? (t.kind as string) : 'practice',
      platform: t.platform as PlatformId | undefined,
      problemKey: t.problemKey as string | undefined,
      url: t.url as string | undefined,
      note: t.note as string | undefined,
    }));
  if (tasks.length === 0) throw new Error('AI 输出 tasks 中没有有效任务');
  return {
    title: obj.title,
    goal: typeof obj.goal === 'string' ? obj.goal : '',
    startDate: _startDate,
    days: _days,
    tasks,
  };
}

// ---------- 计划 AI 助手（聊天上下文 + 计划修改应用） ----------

/** 计划上下文 Markdown（标题/目标/周期/进度/任务表），供计划聊天与通用助手提示词注入。 */
export function renderPlanContext(db: Db, planId: number, userId: number = DEFAULT_USER_ID): string {
  const plan = db
    .prepare('SELECT id, title, goal, start_date, end_date FROM plans WHERE id = ? AND user_id = ?')
    .get(planId, userId) as
    | { id: number; title: string; goal: string; start_date: string; end_date: string }
    | undefined;
  if (!plan) throw new Error('计划不存在');
  const tasks = db
    .prepare(
      `SELECT t.task_date, t.title, t.kind, t.url, t.note, p.platform, p.problem_key,
              (SELECT 1 FROM checkins c WHERE c.task_id = t.id) AS checked
         FROM plan_tasks t
         LEFT JOIN problems p ON p.id = t.problem_id
        WHERE t.plan_id = ?
        ORDER BY t.task_date, t.id`,
    )
    .all(planId) as Array<{
    task_date: string;
    title: string;
    kind: string;
    url: string | null;
    note: string | null;
    checked: number;
    platform: string | null;
    problem_key: string | null;
  }>;
  const identities = tasks.map(t => {
    if (t.platform && t.problem_key) return { platform: t.platform, problemKey: t.problem_key };
    // 旧任务可能只保存了 URL，没有 problem_id，仍要核验完整历史 AC 状态。
    const parsed = t.url ? parseProblemListText(t.url)[0] : undefined;
    return { platform: parsed?.platform ?? '', problemKey: parsed?.problemKey ?? '' };
  });
  const statuses = problemStatuses(db, userId, identities);
  const checkedCount = tasks.filter((t) => t.checked).length;
  const days = Math.round((Date.parse(`${plan.end_date}T00:00:00Z`) - Date.parse(`${plan.start_date}T00:00:00Z`)) / 86_400_000) + 1;
  return [
    `- 标题：${plan.title}`,
    `- 目标：${plan.goal || '（未填写）'}`,
    `- 周期：${plan.start_date} ~ ${plan.end_date}（${days} 天）`,
    `- 进度：${checkedCount}/${tasks.length} 个任务已打卡`,
    '',
    '| 日期 | 任务 | 类型 | 已打卡 | 题号 | AC 状态 | 链接 | 说明 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...tasks.map(
      (t, i) =>
        `| ${t.task_date} | ${t.title} | ${t.kind} | ${t.checked ? '✓' : ''} | ${identities[i].platform}/${identities[i].problemKey} | ${identities[i].problemKey ? statuses[i] : '未关联题库题目'} | ${t.url ?? ''} | ${t.note ?? ''} |`,
    ),
  ].join('\n');
}

/**
 * 从 AI 回复里取出 plan-modify 围栏块的正文；没有块时退回「首个 { 到最后一个 }」。
 *
 * 闭合围栏按 Markdown 语义判定：必须是**独占一行**的三反引号（长度不短于开启围栏）。
 * 旧实现用懒匹配正则在第一个 ``` 处收尾 —— AI 在任务 note 里再写一段 ``` 说明时，
 * JSON 会被截成半截，应用计划直接报「不是合法 JSON」。
 */
function extractJsonText(raw: string): string {
  const fence = fenceBodyOf(raw, 'plan-modify');
  if (fence !== null) return fence;

  let text = raw.trim();
  if (text.includes('```')) {
    text = text.replace(/```[a-zA-Z-]*\s*/g, '').trim();
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start !== -1 && end > start) text = text.slice(start, end + 1);
  return text;
}

/** 按 Markdown 语义取围栏块正文（闭合围栏必须独占一行）；无此块返回 null */
function fenceBodyOf(raw: string, name: string): string | null {
  const lines = raw.split(/\r?\n/);
  const open = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\n]*)$/;
  const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
  for (let i = 0; i < lines.length; i++) {
    const m = open.exec(lines[i] ?? '');
    if (!m) continue;
    const mentioned = (m[2] ?? '')
      .split(/[\s,]+/)
      .map((t) => t.toLowerCase().replace(/[:：]+$/, ''))
      .includes(name);
    if (!mentioned) continue;
    const opener = m[1] ?? '';
    for (let j = i + 1; j < lines.length; j++) {
      const c = close.exec(lines[j] ?? '');
      if (c && c[1]![0] === opener[0] && c[1]!.length >= opener.length) {
        return lines.slice(i + 1, j).join('\n').trim();
      }
    }
    // 没闭合：把剩下的都当正文（上层 JSON 解析会失败并给出明确报错）
    return lines.slice(i + 1).join('\n').trim();
  }
  return null;
}

function parseJsonLoose(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch (e) {
    // 二次容错：模型常见错误——对象/数组末尾多余逗号
    try {
      return JSON.parse(text.replace(/,\s*([}\]])/g, '$1')) as Record<string, unknown>;
    } catch {
      throw new Error(`AI 输出不是合法 JSON: ${(e as Error).message}`);
    }
  }
}

/** 计划修改指令（AI plan-modify 块解析结果）：字段均可缺省 = 保持原值，tasks 全量替换 */
export interface PlanModification {
  title?: string;
  goal?: string;
  startDate: string;
  days: number;
  tasks: PlanTaskInput[];
  /** 因非真实日历日期（如 2026-09-31）或越界被丢弃的任务数（透出给用户） */
  droppedInvalid?: number;
}

/**
 * 解析 AI 回复中的计划修改 JSON（plan-modify 块或裸 JSON）。
 * 修改语义：title/goal 缺省保持原值；startDate/days 缺省沿用原计划周期；
 * tasks 必填且为全量替换（打卡按「日期+标题」匹配保留）。
 */
export function parsePlanModifyJson(raw: string, planStartDate: string, planDays: number): PlanModification {
  const obj = parseJsonLoose(extractJsonText(raw));
  const startDate =
    typeof obj.startDate === 'string' && isCalendarDate(obj.startDate) ? obj.startDate : planStartDate;
  const rawDays = obj.days;
  const days =
    Number.isInteger(rawDays) && (rawDays as number) > 0 && (rawDays as number) <= 90 ? (rawDays as number) : planDays;
  if (!Array.isArray(obj.tasks) || obj.tasks.length === 0) {
    throw new Error('修改指令缺少 tasks（需为完整的新任务列表）');
  }
  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  const endMs = startMs + (days - 1) * 86_400_000;
  const inRange = (d: string): boolean => {
    // isCalendarDate 先行：'2026-09-31' 会被 Date.parse 回滚成 10-01 而误过范围检查
    if (!isCalendarDate(d)) return false;
    const ms = Date.parse(`${d}T00:00:00Z`);
    return Number.isFinite(ms) && ms >= startMs && ms <= endMs;
  };
  const shaped = (obj.tasks as unknown[])
    .filter((t): t is Record<string, unknown> => typeof t === 'object' && t !== null)
    .filter((t) => typeof t.title === 'string' && t.title.trim() && typeof t.date === 'string');
  const ranged = shaped.filter((t) => inRange(t.date as string));
  const droppedInvalid = shaped.length - ranged.length;
  const tasks = ranged.map((t) => ({
      date: t.date as string,
      title: t.title as string,
      kind: TASK_KINDS.includes(t.kind as TaskKind) ? (t.kind as string) : 'practice',
      platform: t.platform as PlatformId | undefined,
      problemKey: t.problemKey as string | undefined,
      url: t.url as string | undefined,
      note: t.note as string | undefined,
    }));
  if (tasks.length === 0) throw new Error('修改指令 tasks 中没有有效任务（需在计划期内且带标题）');
  return {
    ...(typeof obj.title === 'string' && obj.title.trim() ? { title: obj.title.trim() } : {}),
    ...(typeof obj.goal === 'string' ? { goal: obj.goal } : {}),
    startDate,
    days,
    tasks,
    ...(droppedInvalid > 0 ? { droppedInvalid } : {}),
  };
}

export interface PlanModifyResult {
  added: number;
  removed: number;
  kept: number;
  checkinsKept: number;
  /** 解析阶段因非真实日历日期或越界被丢弃的任务数 */
  droppedInvalid: number;
}

/**
 * 将 AI 的修改指令应用到现有计划（原位更新，非另存新计划）：
 * - 计划元信息（title/goal/start_date/end_date）按指令更新
 * - 任务全量替换：新任务按 (task_date, title) 与旧任务匹配，命中者保留原 id
 *   （checkins 外键挂在 task_id 上，保留 id 即保留打卡记录），并刷新 kind/url/note/题目关联；
 *   未命中的新任务插入，未匹配的旧任务删除（打卡级联删除）
 * - 整体事务包裹，任一步失败回滚
 */
export function applyPlanModification(
  db: Db,
  userId: number,
  planId: number,
  mod: PlanModification,
): PlanModifyResult {
  const plan = db
    .prepare('SELECT id, title, goal, start_date FROM plans WHERE id = ? AND user_id = ?')
    .get(planId, userId) as { id: number; title: string; goal: string; start_date: string } | undefined;
  if (!plan) throw new Error('计划不存在');
  const endDate = addDays(mod.startDate, mod.days - 1);

  db.exec('BEGIN');
  try {
    db.prepare('UPDATE plans SET title = ?, goal = ?, start_date = ?, end_date = ? WHERE id = ?').run(
      mod.title ?? plan.title,
      mod.goal ?? plan.goal,
      mod.startDate,
      endDate,
      planId,
    );

    const existing = db
      .prepare(
        `SELECT t.id, t.task_date, t.title,
                (SELECT 1 FROM checkins c WHERE c.task_id = t.id) AS checked
           FROM plan_tasks t
          WHERE t.plan_id = ?
          ORDER BY t.task_date, t.id`,
      )
      .all(planId) as Array<{ id: number; task_date: string; title: string; checked: number }>;
    // 同 key 多条旧任务（理论上有 UNIQUE 约束不该发生）时保留最新一条可匹配
    const pending = new Map<
      string,
      Array<{ id: number; task_date: string; title: string; checked: number }>
    >();
    for (const t of existing) {
      const key = `${t.task_date}|${t.title}`;
      pending.set(key, [...(pending.get(key) ?? []), t]);
    }

    const updTask = db.prepare(
      'UPDATE plan_tasks SET kind = ?, problem_id = ?, url = ?, note = ? WHERE id = ?',
    );
    const insTask = db.prepare(
      `INSERT INTO plan_tasks (plan_id, task_date, title, kind, problem_id, url, note)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    let kept = 0;
    let checkinsKept = 0;
    for (const t of mod.tasks) {
      const key = `${t.date}|${t.title.trim()}`;
      const candidates = pending.get(key);
      const match = candidates?.pop();
      if (candidates && candidates.length === 0) pending.delete(key);
      const { problemId, url } = resolveTaskLink(db, {
        title: t.title,
        platform: t.platform,
        problemKey: t.problemKey,
        url: t.url,
      });
      if (match) {
        updTask.run(t.kind ?? 'practice', problemId, url, t.note ?? null, match.id);
        kept += 1;
        checkinsKept += match.checked ? 1 : 0;
      } else {
        insTask.run(planId, t.date, t.title.trim(), t.kind ?? 'practice', problemId, url, t.note ?? null);
      }
    }
    let removed = 0;
    for (const list of pending.values()) {
      for (const t of list) {
        db.prepare('DELETE FROM plan_tasks WHERE id = ?').run(t.id);
        removed += 1;
      }
    }
    db.exec('COMMIT');
    return {
      added: mod.tasks.length - kept,
      removed,
      kept,
      checkinsKept,
      droppedInvalid: mod.droppedInvalid ?? 0,
    };
  } catch (e) {
    db.exec('ROLLBACK');
    if (String((e as Error).message).includes('UNIQUE')) {
      throw new Error('同一天已存在同名任务，修改无法应用');
    }
    throw e;
  }
}

/** 无 AI 时的降级模板：每日练习任务均挑选具体题目（可点击跳转），定期回顾/模拟。
 *  dailyTasks：每天练习题数（1-6，缺省 1）；候选池耗尽时多余空位不再生成重复的抽象任务
 *  （同一天同名任务会触发 UNIQUE 约束，故抽象兜底任务每天至多 1 个）。 */
export function templatePlan(
  db: Db,
  profile: WeaknessProfile,
  startDate: string,
  days: number,
  dailyTasks?: number,
): PlanInput {
  const weakTags = profile.items.map((i) => i.tag);
  const tags = weakTags.length > 0 ? weakTags : ['综合练习'];
  const pool = practicePool(db, weakTags);
  // 每个 tag 一个候选队列：优先含弱项标签、未 AC、有链接的题目。
  // 同一道题只会被选中一次（跨 tag 全局去重，避免计划内重复刷同一题）；
  // tag 队列耗尽后回退到全库剩余候选（fallbackPool）——每日练习尽量落到具体题目，
  // 只有全库候选都用尽时才生成抽象任务（此时库里确实无题可选，链接无从谈起）。
  const queue = new Map<string, RecommendProblem[]>();
  for (const t of tags) {
    queue.set(t, t === '综合练习' ? [...pool] : pool.filter((p) => p.tags.includes(t)));
  }
  const fallbackPool = [...pool];
  const used = new Set<string>();
  const takeNext = (q: RecommendProblem[]): RecommendProblem | undefined => {
    while (q.length > 0) {
      const pb = q.shift();
      if (!pb) return undefined;
      const key = `${pb.platform}:${pb.problemKey}`;
      if (used.has(key)) continue;
      used.add(key);
      return pb;
    }
    return undefined;
  };
  const takeAny = (): RecommendProblem | undefined => takeNext(fallbackPool);
  // 模拟赛链接：CF 主题题库页（难度分级），挑战性接近实战
  const CONTEST_URL = 'https://codeforces.com/problemset?order=BY_SOLVED_DESC';
  const REVIEW_URL = 'https://codeforces.com/submissions/me';
  const tasks: PlanTaskInput[] = [];
  const practicePerDay = Math.max(1, Math.min(6, Math.round(dailyTasks ?? 1)));
  for (let d = 0; d < days; d += 1) {
    const date = addDays(startDate, d);
    if (d % 7 === 6) {
      tasks.push({
        date,
        title: '模拟比赛（虚拟参赛）',
        kind: 'contest',
        url: CONTEST_URL,
        note: '完整 2 小时虚拟参赛，赛后补题',
      });
    } else {
      const tag = tags[d % tags.length];
      for (let k = 0; k < practicePerDay; k += 1) {
        const pb = takeNext(queue.get(tag) ?? []) ?? takeAny();
        if (pb) {
          tasks.push({
            date,
            title: pb.title,
            kind: 'practice',
            platform: pb.platform,
            problemKey: pb.problemKey,
            url: pb.url ?? undefined,
            note: `重点突破弱项：${tag}`,
          });
        } else if (k === 0) {
          // 候选池耗尽：每天至多一个抽象任务（同天同名会触发 UNIQUE 约束）
          tasks.push({
            date,
            title: `练习：${tag}`,
            kind: 'practice',
            note: `重点突破弱项：${tag}`,
          });
        }
      }
    }
    if ((d + 1) % 4 === 0) {
      tasks.push({
        date,
        title: `回顾与错题重做（前 ${Math.min(d + 1, 7)} 天）`,
        kind: 'review',
        url: REVIEW_URL,
      });
    }
  }
  const goal =
    weakTags.length > 0
      ? `针对性突破弱项：${weakTags.slice(0, 3).join('、')}，保持每日练习节奏。`
      : '保持每日练习节奏，稳步提升。';
  // 复习库排期：按真实到期日排成具体题目的 review 任务（与 AI 路径同口径——
  // 同一份数据包喂给 AI 时它也必须这么排，两条路径的行为不该有差别）。
  // 同一天同名任务会撞 UNIQUE(plan_id, task_date, title)：主循环已生成的任务先占位，
  // 复习题重名时补题号后缀区分，而不是把这条复习丢掉（不同平台存在大量同名题）。
  const taken = new Set(tasks.map((t) => `${t.date}|${t.title}`));
  for (const rt of reviewTasksForPlan(db, startDate, days)) {
    const key0 = `${rt.date}|${rt.title}`;
    const title = taken.has(key0) ? `${rt.title}（${rt.problemKey}）` : rt.title;
    const key = `${rt.date}|${title}`;
    if (taken.has(key)) continue; // 同名题 + 同题号：极端情况，跳过而非让整份计划保存失败
    taken.add(key);
    tasks.push({ ...rt, title });
  }
  return { title: `模板训练计划（${days} 天）`, goal, startDate, days, tasks };
}

/** 模板计划里复习任务的总量上限：复习库可以堆到几百条，全排进计划会把日历砸穿 */
const TEMPLATE_REVIEW_LIMIT = 60;

/**
 * 按真实到期日把复习库条目排成计划任务（无 AI 降级路径用）。
 *
 * 与提示词里给 AI 的约束保持一致：逾期项排在计划首日（已经欠着了，越早补越好）、
 * 到期日落在计划期外的条目直接不排（不为凑数提前）。返回的任务已带题目链接与题号，
 * 落库后即可点击跳转。
 */
function reviewTasksForPlan(db: Db, startDate: string, days: number): PlanTaskInput[] {
  const endDate = addDays(startDate, days - 1);
  // 视野 = 计划期：from=startDate 起 days-1 天，正好覆盖到 endDate（含逾期项）
  const items = listUpcomingReviewItems(db, DEFAULT_USER_ID, {
    from: startDate,
    days: days - 1,
    limit: TEMPLATE_REVIEW_LIMIT,
  });
  return items.map((i) => ({
    // 逾期（到期日早于计划首日）一律落到首日；期内的按原到期日
    date: i.nextDueOn < startDate ? startDate : i.nextDueOn,
    title: i.title,
    kind: 'review',
    platform: i.platform,
    problemKey: i.problemKey,
    url: i.url ?? undefined,
    note: `复习库到期（${i.scheduler === 'fsrs' ? 'FSRS' : `第 ${i.stage + 1} 档`} / 间隔 ${i.intervalDays} 天${
      i.lapseCount > 0 ? `，失手 ${i.lapseCount} 次` : ''
    }）${i.nextDueOn < startDate ? `；原定 ${i.nextDueOn} 已逾期` : ''}`,
  })).filter((t) => t.date <= endDate);
}

/**
 * 口径说明（有意保留的差异）：本函数读 p.tags（题源原始标签）而非知识点标注。
 * 原因是它做的是「候选池筛选」（需要尽量宽地捞出可练的题），
 * 而弱项判断读知识点标注——与 analysis/weakness.ts 的口径不同是刻意的，
 * 见 docs/superpowers/specs/2026-09-13-knowledge-cleaning-redesign.md §2.5。
 *
 * 训练候选池：未 AC 且带链接的题目，按弱项标签命中数排序（同分按难度升序）。
 * 用户水平样本充足时仅保留建议区间内的题（题库拉取入库后候选量大，
 * 不过滤会全是远低于水平的入门题）。 */
export function practicePool(db: Db, weakTags: string[]): RecommendProblem[] {
  const level = computeUserLevel(db, DEFAULT_USER_ID);
  const [lo, hi] = level.suggestedRange ?? [null, null];
  const rows = db
    .prepare(
      `SELECT p.platform, p.problem_key, p.title, p.difficulty, p.url, p.tags
       FROM problems p
       LEFT JOIN (
         SELECT DISTINCT problem_id FROM submissions WHERE user_id = ? AND verdict = 'AC'
       ) s ON s.problem_id = p.id
       WHERE s.problem_id IS NULL AND p.url IS NOT NULL
         AND (? IS NULL OR p.difficulty >= ?)
         AND (? IS NULL OR p.difficulty <= ?)
       ORDER BY p.difficulty IS NULL, p.difficulty
       LIMIT 500`,
    )
    .all(DEFAULT_USER_ID, lo, lo, hi, hi) as Array<{
    platform: PlatformId;
    problem_key: string;
    title: string;
    difficulty: number | null;
    url: string | null;
    tags: string;
  }>;
  const weak = new Set(weakTags);
  return rows
    .map((p) => {
      let tags: string[] = [];
      try {
        tags = JSON.parse(p.tags) as string[];
      } catch {
        tags = [];
      }
      return {
        platform: p.platform,
        problemKey: p.problem_key,
        title: p.title,
        difficulty: p.difficulty,
        tags: filterNoiseTags(tags).map((t) => canonicalTag(t)),
        url: p.url,
        score: tags.filter((t) => weak.has(canonicalTag(t))).length,
      };
    })
    .sort((a, b) => b.score - a.score || (a.difficulty ?? 0) - (b.difficulty ?? 0));
}
