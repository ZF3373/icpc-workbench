import { Router } from 'express';
import { canonicalTag, expandTag, filterNoiseTags } from '../../../shared/src/index.ts';
import type { PlatformId } from '../../../shared/src/index.ts';
import { hasPlatform, listPlatformDescriptors } from '../platform/index.ts';
import { nativeDifficultyLabel } from '../../../shared/src/difficulty.ts';
import { CF_RATING_MAX, CF_RATING_MIN } from '../../../shared/src/difficulty.ts';
import {
  DIFFICULTY_BUCKETS as DIFFICULTY_BUCKET_RANGES,
  UNKNOWN_DIFFICULTY_BUCKET,
  difficultyBucketOf,
} from '../../../shared/src/difficulty.ts';
import type { Db } from '../db/index.ts';
import { isPlatformEnabled, readSettingsSnapshot, snapshotLookup } from '../db/settings.ts';
import { DEFAULT_USER_ID } from '../constants.ts';
import { asyncHandler } from '../asyncHandler.ts';
import { sendRouteError } from './routeError.ts';
import { safeTags } from '../analysis/stats.ts';
import { backfillDifficulties, GAP_TTL_MS, parseGapState } from '../analysis/difficultyBackfill.ts';
import { readClistCredentials } from '../analysis/clistDifficulty.ts';
import {
  beginBackfillRun,
  currentBackfillRun,
  finishBackfillRun,
  requestBackfillStop,
  setBackfillProgress,
} from '../analysis/backfillRun.ts';
import { getPlatform } from '../platform/index.ts';
import type { LuoguProblemType } from '../adapters/problemBank.ts';
import { upsertBankProblems } from '../import/bankService.ts';
import {
  problemKeypointsCte,
  knowledgeTagsJoinSql,
  knowledgeTagsCoalesceSql,
  knowledgeTagsExpr,
  appendAnnotations,
  effectiveDataDir,
  tombstoneLine,
} from '../knowledge/store.ts';
import { isValidCode } from '../knowledge/taxonomy.ts';
import { annotateProblemsL1 } from '../knowledge/pipeline.ts';
import { intentFactor } from '../today/ability.ts';
import { throttledFetch } from '../net/hostThrottle.ts';

interface ProblemRow {
  id: number;
  platform: PlatformId;
  /** 题目身份（与笔记 / 复习 / 统计同一口径；前端批量查笔记摘要的键） */
  identity: string;
  problem_key: string;
  title: string;
  difficulty: number | null;
  url: string | null;
  tags: string;
  /** 平台原生难度原文（未知为 null；与 difficulty 双标度并存） */
  native_difficulty: string | null;
  /** 原生难度所属标度（见 shared/src/difficulty.ts） */
  difficulty_scale: string | null;
  /**
   * 难度来源（'manual' = 用户在界面上手动标定；见 PATCH /:platform/:key/difficulty）。
   * 下发给前端只为让「手动值」显示得出来（回填/同步不会覆盖它）。
   */
  difficulty_source: string | null;
  attempts: number;
  ac_count: number;
  last_ac_at: string | null;
  /** 已在复习队列时为 review_items.id，否则 null */
  review_item_id: number | null;
  /**
   * 卡点聚合（列表接口由 attachIntentStats 附加；count 查询不带这两列）。
   * intent_count = 该题被记过的卡点条数；worst_intent = 最差卡点类型
   * （intentFactor 最小者，弱项口径与今日推荐/复习排序一致），没记过为 null。
   */
  intent_count?: number;
  worst_intent?: string | null;
  /**
   * 负缓存两列（上游确认给不出的缺口维度 + 查证时刻，见 analysis/difficultyBackfill.ts）。
   * 只用于派生下面那个 `difficultyGap`，不原样下发。
   */
  gap_state: string | null;
  gap_checked_at: string | null;
}

/** deleted_problems 墓碑行（含删除时刻的题目快照，回收站恢复依据；快照列对旧墓碑可为 null） */
interface ProblemSnapshot {
  platform: string;
  problem_key: string;
  deleted_at: string;
  title: string | null;
  difficulty: number | null;
  url: string | null;
  tags: string | null;
  difficulty_source: string | null;
  native_difficulty: string | null;
  difficulty_scale: string | null;
}

/**
 * 难度分桶（唯一真源：shared/src/difficulty.ts；`未知` 单独一档）。
 * 客户端 DIFF_BUCKETS / analysis/bucketForDifficulty / knowledge/conceptStats 共用同一份定义。
 */
const DIFFICULTY_BUCKETS: Record<string, { min: number | null; max: number | null }> = Object.fromEntries([
  // 顺序 = 展示顺序（升序，未知最后）：facets 的 difficulty 字段按此初始化
  ...DIFFICULTY_BUCKET_RANGES.map((b) => [b.key, { min: b.min, max: b.max }] as const),
  [UNKNOWN_DIFFICULTY_BUCKET, { min: null, max: null }],
]);

const MAX_LIMIT = 500;
const DEFAULT_LIMIT = 50;

/** 未指定排序时的默认顺序（与改动前逐字一致：难度降序、未知难度最后、id 兜底） */
const DEFAULT_ORDER_BY = 'p.difficulty IS NULL, p.difficulty DESC, p.id DESC';

/**
 * /page 的排序白名单（issue #38）：用户传来的 sort= 只用于**查表**，取值全部来自本常量，
 * 任何用户输入都不会进入 SQL 文本；order= 同理只映射成 'ASC' / 'DESC' 两个常量。
 *
 * 每个字段给出「排序键 + 方向」的完整片段，约定：
 * - NULL 一律排最后：`(x IS NULL) ASC` 恒定升序（不随 dir 翻转），再按 x 本身排。
 * - 题号用「先按长度、再按字典序」逼近自然序：字符串长度不同时短的自然更小
 *   （P2 < P10 < P100 < P1001），长度相同时字典序与数值序一致；SQLite 没有自然序 collation，
 *   这是不引入自定义函数的前提下最接近人类预期的写法。
 * - 标题用 COLLATE NOCASE：ASCII 大小写不敏感（中文标题不区分大小写，无影响）。
 * - attempts / ac_count / last_ac_at 是 SELECT 里的聚合别名，SQLite 允许在 ORDER BY 里引用。
 * - 每段末尾由 parseSort 追加 p.id 兜底，保证排序是全序 —— 否则同键行在翻页时可能重复或丢失。
 */
const SORT_KEYS: Record<string, (dir: 'ASC' | 'DESC') => string> = {
  problem_key: (d) => `LENGTH(p.problem_key) ${d}, p.problem_key ${d}`,
  difficulty: (d) => `(p.difficulty IS NULL) ASC, p.difficulty ${d}`,
  title: (d) => `p.title COLLATE NOCASE ${d}`,
  platform: (d) => `p.platform ${d}`,
  attempts: (d) => `attempts ${d}`,
  ac_count: (d) => `ac_count ${d}`,
  last_ac_at: (d) => `(last_ac_at IS NULL) ASC, last_ac_at ${d}`,
};

/** 排序方向的合法取值（小写，前端按此下发） */
const SORT_ORDERS: ReadonlySet<string> = new Set(['asc', 'desc']);

/**
 * 解析 `?sort=<字段>&order=asc|desc`，返回可直接拼进 ORDER BY 的片段。
 *
 * 两者必须**同时**合法，否则整组忽略并回退 DEFAULT_ORDER_BY（宁可不排，也不猜用户意图）：
 * 非法值/缺参不报 400，因为排序只是视图选项，不该让列表整体报错。
 */
function parseSort(query: Record<string, unknown>): string | null {
  const sort = typeof query.sort === 'string' ? query.sort : '';
  const order = typeof query.order === 'string' ? query.order.toLowerCase() : '';
  // 必须用 hasOwn：'constructor' / 'toString' 之类的原型链键不能当成白名单命中
  if (!Object.hasOwn(SORT_KEYS, sort) || !SORT_ORDERS.has(order)) return null;
  const dir = order === 'asc' ? 'ASC' : 'DESC';
  return `${SORT_KEYS[sort](dir)}, p.id ${dir}`;
}

/** 洛谷题库类型白名单（与 adapters/problemBank.ts 的 LuoguProblemType 同源；此处只做入参校验） */
const LUOGU_PROBLEM_TYPES: ReadonlySet<LuoguProblemType> = new Set<LuoguProblemType>([
  'P',
  'B',
  'CF',
  'AT',
  'SP',
  'UVA',
]);

type StatusFilter = 'all' | 'ac' | 'tried' | 'none';

const STATUS_FILTERS: ReadonlySet<string> = new Set<StatusFilter>(['all', 'ac', 'tried', 'none']);

/** 请求里的过滤条件（解析后的强类型形态） */
interface ProblemFilters {
  platform?: string;
  /** 难度区间（闭区间，rating 标尺） */
  diffMin?: number;
  diffMax?: number;
  /** 已展开同义别名的标签集合；空集 = 不限标签 */
  tagAliases: string[];
  q?: string;
  /** 是否包含未做过的题库题 */
  includeBank: boolean;
  status: StatusFilter;
  /** 只保留难度未知的题（difficulty=未知 分桶） */
  unknownOnly: boolean;
  /** 只保留记过「卡在哪」的题（?intent=1） */
  intentOnly: boolean;
}

/**
 * 把过滤条件下推成 SQL 片段（不含状态，状态需在聚合后判定）。
 *
 * 关键性能取舍：difficulty / tag 曾在前端对「全量 1.9 万行」用 JS filter 过滤，
 * 现在全部变成 SQL 条件 —— 难度按分桶区间下推，标签用 json_each 展开成 EXISTS
 * （JSON 数组支持 GIN 式逐元素匹配，无需把行取回内存再嗅探）。
 * 唯一的例外是**标签的来源**：三来源回退链最终落到 problem_keypoints.name，
 * 它是派生值，只能对 COALESCE 后的 tags 做 json_each —— 所以本函数要求调用方
 * 已 WITH problemKeypointsCte 并 LEFT JOIN，否则 COALESCE 里的 pk 无法绑定。
 */
function buildProblemFilterSql(f: ProblemFilters): { where: string; params: Array<string | number> } {
  let where = '';
  const params: Array<string | number> = [];
  if (!f.includeBank) {
    where += ' AND EXISTS (SELECT 1 FROM submissions s2 WHERE s2.problem_id = p.id AND s2.user_id = ?)';
    params.push(DEFAULT_USER_ID);
  }
  if (f.intentOnly) {
    // 记过「卡在哪」的题：声明表按 (user_id, problem_id) 建有索引，EXISTS 走索引；
    // 不用 attachIntentStats 的聚合结果判——那是 JS 后处理，COUNT 查询里拿不到
    where +=
      ' AND EXISTS (SELECT 1 FROM submission_intents si WHERE si.user_id = ? AND si.problem_id = p.id)';
    params.push(DEFAULT_USER_ID);
  }
  if (f.platform !== undefined) {
    where += ' AND p.platform = ?';
    params.push(f.platform);
  }
  if (f.q !== undefined) {
    // 关键词按字面量匹配：不转义的话用户输入 % 或 _ 会变成通配符（'1_2' 能命中 '112'）
    const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where += ` AND (p.title LIKE ? ESCAPE '\\' OR p.problem_key LIKE ? ESCAPE '\\')`;
    params.push(like, like);
  }
  // 难度：JS 分支分支成闭区间；未知难度的题在设置区间后不显示（与原客户端行为一致）
  if (f.diffMin !== undefined || f.diffMax !== undefined) {
    where += ' AND p.difficulty IS NOT NULL';
    if (f.diffMin !== undefined) {
      where += ' AND p.difficulty >= ?';
      params.push(f.diffMin);
    }
    if (f.diffMax !== undefined) {
      where += ' AND p.difficulty <= ?';
      params.push(f.diffMax);
    }
  }
  // 标签：所选标签「逻辑或」——任一别名命中即保留
  if (f.tagAliases.length > 0) {
    where +=
      ' AND EXISTS (SELECT 1 FROM json_each(' +
      knowledgeTagsExpr() +
      ') je WHERE je.value IN (' +
      f.tagAliases.map(() => '?').join(', ') +
      '))';
    params.push(...f.tagAliases);
  }
  return { where, params };
}

/** 状态过滤：需在 COUNT/SUM 聚合之后判定 */
function statusHavingSql(status: StatusFilter): string {
  if (status === 'ac') return ' HAVING ac_count > 0';
  if (status === 'tried') return ' HAVING attempts > 0 AND ac_count = 0';
  if (status === 'none') return ' HAVING attempts = 0';
  return '';
}

/** 解析查询串为强类型过滤条件；非法值直接忽略（与原实现的宽松行为一致） */
function parseFilters(query: Record<string, unknown>): ProblemFilters {
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
  const num = (v: unknown): number | undefined => {
    if (typeof v !== 'string' || v.trim() === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const out: ProblemFilters = {
    tagAliases: [],
    includeBank: query.bank === '1',
    status: 'all',
    unknownOnly: false,
    intentOnly: query.intent === '1',
  };
  const platform = str(query.platform);
  if (platform !== undefined) out.platform = platform;
  const q = str(query.q);
  if (q !== undefined && q.trim() !== '') out.q = q;

  // 难度：优先显式区间 diffMin/diffMax；其次兼容 bucket 名（difficulty=<1200 / 未知 等）
  let diffMin = num(query.diffMin);
  let diffMax = num(query.diffMax);
  let unknownOnly = false;
  const bucket = str(query.difficulty);
  if (bucket !== undefined) {
    if (bucket === '未知') {
      unknownOnly = true;
    } else {
      const range = DIFFICULTY_BUCKETS[bucket];
      if (range !== undefined) {
        // '<1200' 桶的下界取 0（difficulty 恒非负），使区间可下推为闭区间
        if (range.min !== null) diffMin = range.min;
        else diffMin = 0;
        if (range.max !== null) diffMax = range.max;
        else diffMax = undefined;
      }
    }
  }
  out.unknownOnly = unknownOnly;
  if (!unknownOnly) {
    if (diffMin !== undefined) out.diffMin = diffMin;
    if (diffMax !== undefined) out.diffMax = diffMax;
  }

  // 标签：单个 tag 参数或 tag 数组；展开同义别名后 OR 组合
  const raw = query.tag;
  const list: string[] = [];
  if (typeof raw === 'string' && raw !== '') list.push(raw);
  else if (Array.isArray(raw)) for (const t of raw) if (typeof t === 'string' && t !== '') list.push(t);
  const aliases = new Set<string>();
  for (const t of list) for (const name of expandTag(t)) aliases.add(name);
  out.tagAliases = [...aliases];

  const status = query.status;
  if (typeof status === 'string' && STATUS_FILTERS.has(status)) out.status = status as StatusFilter;
  return out;
}

/**
 * 题库拉取（POST /bank）与难度回填（POST /backfill-difficulty）都经此 fetch 打上游。
 * 默认注入全局按域名节流层（net/hostThrottle.ts）：这两条路径请求量最大
 * （逐题回填可上千次），必须与提交同步共享同一份节奏桶，否则会同时打同一站点。
 */
export function problemsRoutes(db: Db, fetchFn: typeof fetch = throttledFetch): Router {
  const r = Router();

  /**
   * 共享的 SELECT/GROUP BY 骨架：标注侧与提交侧都先聚合成派生表再 LEFT JOIN。
   *
   * submissions 刻意**不裸 JOIN**：无 sqlite_stat1 时 planner 会放弃
   * idx_submissions_problem 点查、改走 idx_submissions_user_time —— 每道题扫一遍
   * 该用户全部提交（2.5 万题 × 1509 提交 ≈ 3900 万行访问，实测单条 9s+），
   * 同步 SQLite 阻塞事件循环超过壳看护容差即被 kill_core 重拉（「自动重启」）。
   * 预聚合派生表 MATERIALIZE 一次 + 自动覆盖索引，计划不随数据量/统计翻转。
   * 派生列带 sub_ 前缀：若与外层别名 attempts/ac_count 同名，HAVING 会解析到
   * 派生表原列（无提交题为 NULL）而非 COALESCE 别名，status=none 过滤整组丢失。
   */
  const coreFrom = `
      FROM problems p
      LEFT JOIN (
        SELECT problem_id,
               COUNT(*) AS sub_attempts,
               SUM(CASE WHEN verdict = 'AC' THEN 1 ELSE 0 END) AS sub_ac_count,
               MAX(CASE WHEN verdict = 'AC' THEN submitted_at END) AS sub_last_ac_at
          FROM submissions
         WHERE user_id = ?
         GROUP BY problem_id
      ) s ON s.problem_id = p.id
      ${knowledgeTagsJoinSql()}
      LEFT JOIN review_items ri ON ri.problem_id = p.id AND ri.user_id = ${DEFAULT_USER_ID}
      WHERE 1 = 1
  `;
  const coreSelect = `
      SELECT p.id, p.platform, p.identity, p.problem_key, p.title, p.difficulty, p.url,
             p.native_difficulty, p.difficulty_scale, p.difficulty_source, p.gap_state, p.gap_checked_at,
             ${knowledgeTagsCoalesceSql()},
             COALESCE(s.sub_attempts, 0) AS attempts,
             COALESCE(s.sub_ac_count, 0) AS ac_count,
             s.sub_last_ac_at AS last_ac_at,
             MAX(ri.id) AS review_item_id
  `;
  /** 分页查询与计数查询共用的 FROM/WHERE（含未知难度分支），保证两者口径完全一致 */
  const filteredFrom = (f: ProblemFilters): { from: string; params: Array<string | number> } => {
    const { where, params } = buildProblemFilterSql(f);
    return {
      from: coreFrom + where + (f.unknownOnly ? ' AND p.difficulty IS NULL' : ''),
      params,
    };
  };

  /**
   * 给列表行附加卡点聚合（intent_count / worst_intent，「卡在哪」的行角标与 Popover 记录列表共用）。
   *
   * 刻意**不塞进 coreSelect 的 LEFT JOIN**：最差卡点的权重真相在 intentFactor
   * （今日推荐/复习排序共用同一份），SQL 里再写一份 CASE 权重迟早漂移。
   * 单独一条按**当前页 problem_id** 分组的查询取回（声明表会随使用增长，全表 GROUP BY
   * 会让每次翻页/筛选都线性变慢），在 JS 侧按 intentFactor 定最差。
   * 平局（cant_start / editorial / upsolved 权重同为 0.45）按 outcome 字母序取先到者，稳定即可——
   * 三者对用户本就是同一档「没思路/借助外力」。
   */
  const attachIntentStats = (rows: ProblemRow[]): void => {
    for (const r of rows) {
      r.intent_count = 0;
      r.worst_intent = null;
    }
    if (rows.length === 0) return;
    const ids = rows.map((r) => r.id);
    const placeholders = ids.map(() => '?').join(', ');
    const groups = db
      .prepare(
        `SELECT problem_id, outcome, COUNT(*) AS cnt
           FROM submission_intents
          WHERE user_id = ? AND problem_id IN (${placeholders})
          GROUP BY problem_id, outcome
          ORDER BY problem_id, outcome`,
      )
      .all(DEFAULT_USER_ID, ...ids) as Array<{ problem_id: number; outcome: string; cnt: number }>;
    if (groups.length === 0) return;
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const g of groups) {
      const row = byId.get(g.problem_id);
      if (!row) continue;
      row.intent_count = (row.intent_count ?? 0) + g.cnt;
      const current = row.worst_intent ?? null;
      if (current === null || intentFactor(g.outcome) < intentFactor(current)) {
        row.worst_intent = g.outcome;
      }
    }
  };

  /**
   * GET /api/problems?platform=&difficulty=&tag=&q=&bank=1&intent=1
   * intent=1 = 只看记过「卡在哪」的题
   * 兼容路径：不传 page/pageSize 时返回**数组**（掌握度地图等既有调用方依赖此形态）。
   * 题库页请改用 /api/problems/page（分页 + 总数），否则 1.9 万行会一次性传回。
   */
  r.get('/', (req, res) => {
    const { platform } = req.query;
    if (typeof platform === 'string' && !hasPlatform(platform)) {
      return res.status(400).json({ error: `platform 非法: ${String(platform)}` });
    }
    const filters = parseFilters(req.query as Record<string, unknown>);
    const { from, params } = filteredFrom(filters);
    const sql =
      `WITH ${problemKeypointsCte(db)} ` +
      coreSelect +
      from +
      ' GROUP BY p.id' +
      statusHavingSql(filters.status) +
      ' ORDER BY p.difficulty IS NULL, p.difficulty DESC, p.id DESC';
    const rows = db.prepare(sql).all(DEFAULT_USER_ID, ...params) as unknown as ProblemRow[];
    attachIntentStats(rows);
    res.json(rows.map(toApiProblem));
  });

  /**
   * GET /api/problems/page?page=1&pageSize=50&...同上的过滤参数
   * 另支持 ?sort=<字段>&order=asc|desc（issue #38）：白名单见 SORT_KEYS，
   * 非法或缺参一律回退默认顺序 —— 排序在 SQL 里做，前端只持有当前页，排序必须下推。
   * 响应：{ items, total, page, pageSize, hasMore }
   */
  r.get('/page', (req, res) => {
    const { platform } = req.query;
    if (typeof platform === 'string' && !hasPlatform(platform)) {
      return res.status(400).json({ error: `platform 非法: ${String(platform)}` });
    }
    const filters = parseFilters(req.query as Record<string, unknown>);
    const orderBy = parseSort(req.query as Record<string, unknown>) ?? DEFAULT_ORDER_BY;
    const pageSize = clampInt(req.query.pageSize, DEFAULT_LIMIT, 1, MAX_LIMIT);
    const page = clampInt(req.query.page, 1, 1, Number.MAX_SAFE_INTEGER);
    const offset = (page - 1) * pageSize;
    const { from, params } = filteredFrom(filters);

    const listSql =
      `WITH ${problemKeypointsCte(db)} ` +
      coreSelect +
      from +
      ' GROUP BY p.id' +
      statusHavingSql(filters.status) +
      ' ORDER BY ' +
      orderBy +
      ' LIMIT ? OFFSET ?';
    const items = db
      .prepare(listSql)
      .all(DEFAULT_USER_ID, ...params, pageSize, offset) as unknown as ProblemRow[];

    // COUNT 不取标注 JSON（标签过滤已下推到 WHERE），但必须保留 attempts/ac_count 两个
    // 聚合别名 —— statusHavingSql 的 HAVING 引用的正是它们，内层 SELECT 少了别名即报
    // "no such column: ac_count"
    const countSql =
      `WITH ${problemKeypointsCte(db)} ` +
      `SELECT COUNT(*) AS c FROM (SELECT p.id,` +
      ' COALESCE(s.sub_attempts, 0) AS attempts,' +
      ' COALESCE(s.sub_ac_count, 0) AS ac_count' +
      from +
      ' GROUP BY p.id' +
      statusHavingSql(filters.status) +
      ')';
    const total = (db.prepare(countSql).get(DEFAULT_USER_ID, ...params) as { c: number }).c;

    attachIntentStats(items);
    res.json({
      items: items.map(toApiProblem),
      total,
      page,
      pageSize,
      hasMore: offset + items.length < total,
    });
  });

  /**
   * GET /api/problems/facets?...同上的过滤参数
   * 侧边栏徽标数据：难度分桶 / 平台分布 / 标签计数。
   * 全部由 SQL 聚合得出，不再要求前端持有全量行。
   */
  r.get('/facets', (req, res) => {
    const { platform } = req.query;
    if (typeof platform === 'string' && !hasPlatform(platform)) {
      return res.status(400).json({ error: `platform 非法: ${String(platform)}` });
    }
    const filters = parseFilters(req.query as Record<string, unknown>);
    const { from, params } = filteredFrom(filters);
    // 分面统计不带状态页签（页签是列表视图的局部条件），故不套用 statusHavingSql
    const sql =
      `WITH ${problemKeypointsCte(db)} ` +
      `SELECT p.id, p.platform AS platform, p.difficulty AS difficulty, ${knowledgeTagsCoalesceSql()} ` +
      from +
      ' GROUP BY p.id';
    const rows = db.prepare(sql).all(DEFAULT_USER_ID, ...params) as unknown as Array<{
      id: number;
      platform: PlatformId;
      difficulty: number | null;
      tags: string;
    }>;

    const difficulty: Record<string, number> = {};
    for (const key of Object.keys(DIFFICULTY_BUCKETS)) difficulty[key] = 0;
    const platformCounts: Record<string, number> = {};
    for (const p of listPlatformDescriptors()) platformCounts[p.id] = 0;
    const tagCounts = new Map<string, number>();
    for (const row of rows) {
      difficulty[bucketName(row.difficulty)] += 1;
      platformCounts[row.platform] = (platformCounts[row.platform] ?? 0) + 1;
      // 与客户端侧边栏同口径：先滤噪声标签，再归并到规范名，同题内去重后计数
      const tags = new Set(filterNoiseTags(safeTags(row.tags)).map((t) => canonicalTag(t)));
      for (const t of tags) tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
    }
    res.json({
      total: rows.length,
      difficulty,
      platforms: listPlatformDescriptors().map((p) => ({
        id: p.id,
        name: p.name,
        count: platformCounts[p.id] ?? 0,
      })),
      tags: [...tagCounts.entries()]
        .map(([tag, count]) => ({ tag, count }))
        .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag)),
    });
  });

  // POST /api/problems/bank
  // body: { platform: 'luogu' | 'nowcoder' | 'codeforces' | 'leetcode' | 'atcoder' | 'daimayuan' | 'jisuanke' | 'dashoj' | 'shumeng' | 'pta',
  //         max?, luoguMinDifficulty?, luoguTypes?, atcoderTags? }
  // 拉取公开题库入库（匿名可访问），扩充待选题目池（不产生提交记录）。
  // codeforces / atcoder 为单次 API 调用（全量），通常仅在刷新内置快照后的新题时使用。
  // luoguTypes：洛谷题库类型（'P' 普通题 / 'CF'、'AT' 镜像题 / 'B' 入门与面试 / 'SP'、'UVA'），
  //   默认 ['P']；镜像题用来批量补齐 CF/AtCoder 题面上的中文标签。
  // atcoderTags：用洛谷 AT 镜像题给 AtCoder 题补算法标签（覆盖有限，命中计数随响应回传）。
  r.post(
    '/bank',
    asyncHandler(async (req, res) => {
      const { platform, max, luoguMinDifficulty, luoguTypes, atcoderTags, full } = req.body ?? {};
      // 题库能力从平台注册表取：内置平台与外置插件走同一条判定。
      // 没有 bankFetcher 的平台（如 QOJ：站点在 Cloudflare 挑战之后且无难度字段）明确拒绝，
      // 而不是落到默认分支去拉别的平台 —— 否则前端会以为「题库已入库」。
      const bankEntry = typeof platform === 'string' ? getPlatform(platform) : undefined;
      if (!bankEntry) {
        // 可用平台清单**运行时生成**（含外置插件平台）：写死的清单会在装了插件之后撒谎，
        // 也会在插件卸载后继续推荐一个不存在的平台。
        const available = listPlatformDescriptors()
          .filter((p) => getPlatform(p.id)?.caps.bankFetcher !== undefined)
          .map((p) => p.id);
        return res.status(400).json({
          error: `platform 非法: ${String(platform)}（当前可拉题库的平台：${available.join(' / ')}）`,
        });
      }
      const bankFetcher = bankEntry.caps.bankFetcher;
      if (!bankFetcher) {
        // 报错里同时给出平台 id 与名称：id 便于对日志/接口调用，名称便于用户直接看懂是哪个平台
        return res.status(400).json({
          error: `${platform}（${bankEntry.meta.name}）没有公开题库拉取能力：该平台不支持拉取题库`,
        });
      }
      // 已停用的平台不拉题库（与同步一致：停用 = 不再向该站点发请求）
      if (!isPlatformEnabled(snapshotLookup(readSettingsSnapshot(db)), platform as PlatformId)) {
        return res
          .status(400)
          .json({ error: `平台 ${String(platform)} 已停用，请先在设置的「平台账号与适配器」中启用` });
      }
      // luoguTypes 校验：非法类型直接拒绝，不静默回退默认 ['P']
      // （静默回退会让「我要 CF 镜像题」变成一次普通题拉取，调用方无从察觉）
      let types: LuoguProblemType[] | undefined;
      if (luoguTypes !== undefined) {
        if (
          !Array.isArray(luoguTypes) ||
          luoguTypes.some((t) => !LUOGU_PROBLEM_TYPES.has(t as LuoguProblemType))
        ) {
          return res.status(400).json({
            error: `luoguTypes 需为 'P' | 'B' | 'CF' | 'AT' | 'SP' | 'UVA' 构成的数组`,
          });
        }
        const picked = [...new Set(luoguTypes as LuoguProblemType[])];
        if (picked.length > 0) types = picked; // 空数组 = 未指定类型 → 交由拉取器用默认 ['P']
      }
      if (atcoderTags !== undefined && typeof atcoderTags !== 'boolean') {
        return res.status(400).json({ error: 'atcoderTags 需为布尔值' });
      }
      const maxCap =
        platform === 'codeforces'
          ? 20000
          : platform === 'atcoder'
            ? 10000
            : platform === 'dashoj'
              ? 20000
              : platform === 'shumeng'
                ? 5000
                : platform === 'pta'
                  ? 20000
                  : 5000;
      const maxN =
        typeof max === 'number' && Number.isFinite(max)
          ? Math.min(maxCap, Math.max(50, Math.floor(max)))
          : platform === 'codeforces'
            ? 20000
            : platform === 'atcoder'
              ? 5000
              : platform === 'dashoj'
                ? 20000 // DashOJ 题库约 2034 题且持续新增，缺省即拉全量（蓝桥杯/考研真题排在最高 docId）
                : platform === 'shumeng'
                  ? 5000 // 曙梦 OJ 题库实测 450 题（9 页），缺省拉全量并预留增长空间
                  : platform === 'pta'
                    ? 20000 // PTA 公开题集合计约 4700 题（ZOJ 一套就 3179），缺省即拉全量
                    : 2000;
      const minDiff =
        typeof luoguMinDifficulty === 'number' && Number.isFinite(luoguMinDifficulty)
          ? luoguMinDifficulty
          : undefined;
      try {
        // 题库拉取器来自平台注册表（内置平台与外置插件同一条路径）
        const fetcher = bankFetcher;
        // 增量游标（docId 升序平台专用，目前 DashOJ / 曙梦 OJ 的 Hydro fetcher 会读取/产出）：
        // 从 settings 读上次游标传给 fetcher → 只拉尾部新增题；full=true 时跳过游标强制全量重扫。
        // 其它平台的 fetcher 忽略 incrementalFrom、也不产出 cursor，故此处按平台泛化处理即可。
        const cursorKey = `bank.cursor.${String(platform)}`;
        let incrementalFrom: { maxDocId: number; pcount: number } | undefined;
        if (full !== true) {
          const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(cursorKey) as
            | { value: string }
            | undefined;
          if (row?.value) {
            try {
              const parsed = JSON.parse(row.value) as { maxDocId?: number; pcount?: number };
              if (typeof parsed.maxDocId === 'number' && parsed.maxDocId > 0) {
                incrementalFrom = { maxDocId: parsed.maxDocId, pcount: parsed.pcount ?? 0 };
              }
            } catch {
              // 游标损坏 → 忽略，按全量拉取（并在下面用新游标覆盖）
            }
          }
        }
        const result = await fetcher(fetchFn, {
          max: maxN,
          ...(incrementalFrom ? { incrementalFrom } : {}),
          ...(minDiff !== undefined ? { luoguMinDifficulty: minDiff } : {}),
          ...(types !== undefined ? { luoguTypes: types } : {}),
          ...(atcoderTags === true ? { atcoderTagsFromLuogu: true } : {}),
        });
        const imported = upsertBankProblems(db, result.problems);
        // 持久化本次游标供下次增量（仅产出 cursor 的平台，如 DashOJ / 曙梦 OJ）
        if (result.cursor) {
          db.prepare(
            'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          ).run(cursorKey, JSON.stringify(result.cursor));
        }
        res.json({
          ok: true,
          platform,
          total: result.total,
          fetched: result.problems.length,
          inserted: imported[0]?.inserted ?? 0,
          updated: imported[0]?.updated ?? 0,
          // 标签桥计数只在真的开了桥时下发（未开时不产出这些键，避免前端把 undefined 当 0 展示）
          ...(result.tagScanned === undefined
            ? {}
            : {
                tagScanned: result.tagScanned,
                tagMatched: result.tagMatched,
                tagWithTags: result.tagWithTags,
                tagSkipped: result.tagSkipped,
              }),
        });
      } catch (e) {
        // 引擎/DB 细节只进日志；上游 HTTP 状态码（403/429 等）保留给前端做可操作提示
        sendRouteError(res, 502, e, `题库拉取失败`);
      }
    }),
  );

  // GET /api/problems/duplicates → 「平台 + 标题 + 归一化题号完全相同」的重复题分组预览
  // 供「合并与过滤」确认弹窗展示将要删除的组（与 clean-tags 的去重共用 findDuplicateGroups 的
  // 保留策略：每组保留有提交记录且 id 最老的行）。
  r.get('/duplicates', (_req, res) => {
    res.json(findDuplicateGroups(db));
  });

  // POST /api/problems/clean-tags
  // 物理清洗库内所有题目的标签（历史数据修复操作）：
  // - 归并：英文别名 → 规范名（dp → 动态规划、binary search → 二分查找），并去重
  // - 过滤：噪声标签（年份/赛事/地区/题型事务等非算法维度）
  // - 去重（issue #27 讨论）：「平台 + 标题 + 归一化题号完全相同」的重复题每组保留 1 条
  //   （优先保留有提交记录的行——用户刷题记录锚在上面，再取 id 最老的），
  //   其余删除并把提交/卡点/计划任务并入保留行；复习条目同题同用户唯一，
  //   保留行已有则丢弃重复行的；知识点标注随行删除（JSONL 补墓碑防复活）；
  //   被删题号记入 deleted_problems 墓碑，防题库重拉复活（见 schema.sql 该表注释）。
  //   只按「平台 + 标题」判重会误删跨轮次撞名的不同题（实测 403 组 / 621 道），故加题号归一化。
  // 注：新写入路径已「写入即净化」（见 import/problemWritePolicy.ts purifyTags），
  // 新入库的题再跑本接口结果不变（幂等）；保留它只为修复引入净化前遗留的历史数据。
  r.post(
    '/clean-tags',
    asyncHandler(async (_req, res) => {
      const rows = db.prepare('SELECT id, tags FROM problems').all() as Array<{ id: number; tags: string }>;
      const update = db.prepare('UPDATE problems SET tags = ? WHERE id = ?');
      let problemsCleaned = 0;
      let tagsRemoved = 0;
      db.exec('BEGIN');
      try {
        for (const row of rows) {
          const raw = safeTags(row.tags);
          const next = [...new Set(filterNoiseTags(raw).map((t) => canonicalTag(t)))];
          if (JSON.stringify(next) !== JSON.stringify(raw)) {
            tagsRemoved += raw.length - next.length;
            update.run(JSON.stringify(next), row.id);
            problemsCleaned += 1;
          }
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }

      // 标签清洗后跑去重：每组「平台 + 标题 + 归一化题号完全相同」只留一条，引用并入保留行
      const duplicateGroups = findDuplicateGroups(db);
      let duplicatesRemoved = 0;
      const tombstones: Array<{ platform: string; problemKey: string }> = [];
      const markDeleted = db.prepare(
        `INSERT OR REPLACE INTO deleted_problems
         (platform, problem_key, normalized_key, title, difficulty, url, tags,
          difficulty_source, native_difficulty, difficulty_scale)
       VALUES (?, ?, LOWER(REPLACE(?, ' ', '')), ?, ?, ?, ?, ?, ?, ?)`,
      );
      const problemById = db.prepare(
        `SELECT platform, problem_key, title, difficulty, url, tags,
              difficulty_source, native_difficulty, difficulty_scale
         FROM problems WHERE id = ?`,
      );
      // 去重循环内用到的全部固定语句在循环外预编译（与 mergeSlashedCfKeys / problemMerge 同款），
      // 避免每组重复行都重新 prepare 十余条 SQL。
      const updSubmissions = db.prepare('UPDATE submissions SET problem_id = ? WHERE problem_id = ?');
      const updIntents = db.prepare('UPDATE submission_intents SET problem_id = ? WHERE problem_id = ?');
      const updPlanTasks = db.prepare('UPDATE plan_tasks SET problem_id = ? WHERE problem_id = ?');
      const updRecos = db.prepare(
        `UPDATE today_recommendations SET problem_id = ? WHERE problem_id = ?
         AND NOT EXISTS (SELECT 1 FROM today_recommendations t WHERE t.user_id = today_recommendations.user_id AND t.problem_id = ?)`,
      );
      const delRecos = db.prepare('DELETE FROM today_recommendations WHERE problem_id = ?');
      const updReviews = db.prepare(
        `UPDATE review_items SET problem_id = ? WHERE problem_id = ?
         AND NOT EXISTS (SELECT 1 FROM review_items r WHERE r.user_id = review_items.user_id AND r.problem_id = ?)`,
      );
      const delReviews = db.prepare('DELETE FROM review_items WHERE problem_id = ?');
      // review_events 两个外键都无级联（review_item_id / problem_id）：与 problemMerge 同款——
      // 搬移条目的反馈历史对齐保留行、丢弃条目的反馈历史随之删除。漏了它们，含复习历史的
      // 重复行会让整个去重事务因外键失败 500 回滚
      const updReviewEvents = db.prepare(
        `UPDATE review_events SET problem_id = ?
        WHERE problem_id = ?
          AND review_item_id IN (SELECT id FROM review_items WHERE problem_id = ?)`,
      );
      const delReviewEvents = db.prepare('DELETE FROM review_events WHERE problem_id = ?');
      const delKeypoints = db.prepare('DELETE FROM problem_keypoints WHERE platform = ? AND problem_key = ?');
      const delKnowledgeQueue = db.prepare(
        'DELETE FROM knowledge_queue WHERE platform = ? AND problem_key = ?',
      );
      const updListItems = db.prepare(
        `UPDATE problem_list_items SET problem_key = ?, title = ?, url = ?
        WHERE platform = ? AND problem_key = ?
          AND NOT EXISTS (
            SELECT 1 FROM problem_list_items i
             WHERE i.list_id = problem_list_items.list_id
               AND i.platform = problem_list_items.platform
               AND i.problem_key = ?)`,
      );
      const delListItems = db.prepare(
        'DELETE FROM problem_list_items WHERE platform = ? AND problem_key = ?',
      );
      const delProblem = db.prepare('DELETE FROM problems WHERE id = ?');
      db.exec('BEGIN');
      try {
        for (const g of duplicateGroups) {
          for (const dup of g.remove) {
            updSubmissions.run(g.keep.id, dup.id);
            updIntents.run(g.keep.id, dup.id);
            updPlanTasks.run(g.keep.id, dup.id);
            // today_recommendations (user_id, problem_id) 唯一、外键无级联：与 problemMerge 同款——
            // 保留行已有同一用户的推荐条目时丢弃重复行；漏了它整个去重事务会因外键失败 500
            updRecos.run(g.keep.id, dup.id, g.keep.id);
            delRecos.run(dup.id);
            // 复习条目 (user_id, problem_id) 唯一：保留行已有同一用户的复习条目时丢弃重复行的
            updReviews.run(g.keep.id, dup.id, g.keep.id);
            updReviewEvents.run(g.keep.id, dup.id, g.keep.id);
            delReviewEvents.run(dup.id);
            delReviews.run(dup.id);
            delKeypoints.run(g.platform, dup.problemKey);
            delKnowledgeQueue.run(g.platform, dup.problemKey);
            // 题单条目按 (platform, problem_key) 存**串**而不是行 id：不一起改键，条目就永久指向
            // 已删除的题号 —— 题单页的难度/标签/已 AC 全靠 LEFT JOIN problems ON key 匹配
            //（见 routes/lists.ts），同一道题刚 AC 过也会永远显示「未做/难度未知」，且无自愈路径。
            // 与 problemMerge.ts 同一处理（那里早就做了，这里是漏做）
            const keepRow = problemById.get(g.keep.id) as NonNullable<ReturnType<typeof problemById.get>>;
            updListItems.run(
              keepRow.problem_key,
              keepRow.title,
              keepRow.url,
              g.platform,
              dup.problemKey,
              keepRow.problem_key,
            );
            delListItems.run(g.platform, dup.problemKey);
            const dupRow = problemById.get(dup.id) as NonNullable<ReturnType<typeof problemById.get>>;
            delProblem.run(dup.id);
            // 重复行多来自题库（如带空格的脏题号），不记墓碑则下次拉题库/播种原样复活；
            // 墓碑带快照，回收站可原样找回
            markDeleted.run(
              g.platform,
              dup.problemKey,
              dup.problemKey,
              dupRow.title,
              dupRow.difficulty,
              dupRow.url,
              dupRow.tags,
              dupRow.difficulty_source,
              dupRow.native_difficulty,
              dupRow.difficulty_scale,
            );
            tombstones.push({ platform: g.platform, problemKey: dup.problemKey });
            duplicatesRemoved += 1;
          }
        }
        // JSONL 墓碑在事务 COMMIT 前追加（与 DELETE /:id 同款时序），防止重启重放复活被删行的标注
        const dataDir = effectiveDataDir();
        if (dataDir && tombstones.length > 0) {
          appendAnnotations(
            dataDir,
            tombstones.flatMap((t) => [
              tombstoneLine(t.platform, t.problemKey, 'rule'),
              tombstoneLine(t.platform, t.problemKey, 'tag'),
              tombstoneLine(t.platform, t.problemKey, 'ai'),
              tombstoneLine(t.platform, t.problemKey, 'manual'),
            ]),
          );
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      res.json({ ok: true, total: rows.length, problemsCleaned, tagsRemoved, duplicatesRemoved });
    }),
  );

  // POST /api/problems/backfill-difficulty
  // 对库内未知难度/未知原生难度/无标签的题回填公开接口给出的难度（匿名可访问）：
  // - 全平台覆盖：整表型 CF/AtCoder/力扣/计蒜客/牛客/代码源 一次分页扫描后在内存里查；
  //   仅洛谷逐题查询（GET /problem/{pid}）；QOJ 走 ICPC/CCPC 公开榜单推导档位
  // - 牛客/代码源改走各自题库整表接口（2026-09-27）：一轮即可补齐「难度已有、只缺原生值」的
  //   历史行，并**修正旧映射留下的过时难度值**（repaired 里带「修正难度 X→Y」明细）
  // - CF 未知难度题为 gym/官方 Unrated 比赛，官方无 rating（problemset.problems 实测 0 条 gym、
  //   gym 榜单 API 需登录、题面页被 Cloudflare 403），确实无来源，如实记为无难度
  // 请求节奏走全局按域名限速（安全下限：洛谷 4s/题、牛客 2s/页…，设置页可放慢到 5×），
  // 故每平台单次运行题数有上限（PLATFORM_LIMITS.maxPerRun）：超出的题数用 capped 如实回传，下次点击继续
  // 优先级：真缺难度 > 缺标签 > 仅缺原生值；**仅洛谷**的「仅缺原生值」默认跳过（deferred）。
  // **负缓存**：上游明确给不出的维度记在 problems.gap_state（TTL 30 天）→ 期内不再重复发请求，
  // 题数计入 cached；这些题在列表里显示「平台无公开难度」而不是「难度未知」。
  // body { includeNativeOnly: true } = 运维强查口子：连「仅缺原生值」和负缓存一起无视，重问上游
  // 响应 results 明细：{ platform, scanned, filled, nativeFilled, repaired, missing, failed, capped, deferred, cached, details }
  //   nativeFilled = 该平台 native_difficulty 由 NULL 被补上的题数（与 filled 相互独立：
  //   难度已有值但原生值缺失时只增 nativeFilled —— 双标度要能各自如实上报）
  //   repaired = 标题/标签/过时难度值被修正的题数（details 里给出每题 note）
  //   scanned = 本次实际处理的题数（已扣除 capped/deferred/cached）；capped = 因上限未处理的题数
  //   deferred = 因「仅缺原生值」被跳过的题数（当前仅洛谷；不占额度、不打上游）
  //   cached = 因负缓存（上游已确认给不出）而本轮未查询的题数
  // 整轮耗时取决于最慢的平台（牛客整表最多 200 页、洛谷逐题数百题 → 十几分钟），
  // 写入按批提交，中途关掉页面或服务重启都不丢已落库的部分。
  // **可中止**（2026-09-27 用户要求）：运行中可 POST /backfill-difficulty/stop 立即停止；
  // 停止后已落库的不受影响，再点一次即从库里剩下的缺口继续（可多次回填）。
  // 同时只允许一轮：运行中重复触发返回 409 + 当前状态；运行状态与进度见 GET /run。
  // 响应：{ ok, stopped, results: [...], unknownLeft, clist }
  //   stopped = 本轮被用户停止（results 只覆盖已处理的部分；被中断的平台带 stopped: true）
  //   clist = { configured, queried, filled }：第三方 clist.by 备选源的配置状态与本轮用量
  // body { clistFallback: false } = 本轮**不用**第三方备选（默认开启；issue #57）
  // 备选源只在「主来源确实没给难度」时追问一次（见 difficultyBackfill 的 clistLookup），
  // 且每轮有硬上限（clist.by 免费额度 10 次/分钟）。未配置 Key 时一次请求都不会发。
  r.post(
    '/backfill-difficulty',
    asyncHandler(async (req, res) => {
      const includeNativeOnly = req.body?.includeNativeOnly === true;
      // 默认开启：是否真的会发请求还取决于设置页有没有配 Key（见 readClistCredentials）
      const clistFallback = req.body?.clistFallback !== false;
      const clistConfigured = readClistCredentials(db) !== null;
      // 互斥：并发跑两轮会同时打同一批上游、抢写同一批行，除了更快触发风控没有任何好处
      const signal = beginBackfillRun();
      if (signal === null) {
        res.status(409).json({ error: '难度回填正在进行中，请先停止或等它跑完', run: currentBackfillRun() });
        return;
      }
      try {
        const results = await backfillDifficulties(db, fetchFn, {
          includeNativeOnly,
          clistFallback,
          signal,
          onProgress: setBackfillProgress,
        });
        const unknownLeft = (
          db.prepare('SELECT COUNT(*) AS c FROM problems WHERE difficulty IS NULL').get() as { c: number }
        ).c;
        res.json({
          ok: true,
          stopped: signal.aborted,
          results,
          unknownLeft,
          clist: {
            configured: clistConfigured,
            queried: results.reduce((n, x) => n + x.clistQueried, 0),
            filled: results.reduce((n, x) => n + x.clistFilled, 0),
          },
        });
      } catch (e) {
        // 回填链路含上游抓取与本地批处理：引擎/DB 细节只进日志，上游状态码保留
        sendRouteError(res, 502, e, `难度回填失败`);
      } finally {
        // 必须走到：否则后续点击会一直撞 409
        finishBackfillRun();
      }
    }),
  );

  // POST /api/problems/backfill-difficulty/stop → 停止正在跑的回填（幂等：没在跑返回 stopped: false）
  // 停止是**服务端**动作：在途的上游请求被立即中断，已提交的批次保留在库里。
  // 前端单独 abort 自己的 fetch 做不到这件事（服务端循环会照旧写库）。
  r.post('/backfill-difficulty/stop', (_req, res) => {
    res.json({ ok: true, stopped: requestBackfillStop() });
  });

  // GET /api/problems/backfill-difficulty/run → 当前回填状态与进度
  // 用途：刷新/重开页面后仍能显示「正在处理 洛谷 37/192（本轮共 320 题）」并给出停止入口，
  // 而不是以为没在跑（此时再点回填会被 409 拒绝，界面上却找不到停止按钮）。
  r.get('/backfill-difficulty/run', (_req, res) => {
    const unknownLeft = (
      db.prepare('SELECT COUNT(*) AS c FROM problems WHERE difficulty IS NULL').get() as { c: number }
    ).c;
    // clist.configured：界面据此决定「第三方备选」勾选框是否可用（未配 Key 时置灰并给出设置入口）
    res.json({
      ok: true,
      run: currentBackfillRun(),
      unknownLeft,
      clist: { configured: readClistCredentials(db) !== null },
    });
  });

  /** 合法的卡点性质（与 client 的选项一一对应）。editorial/upsolved = 借助题解才做出（能力值模型据此降权） */
  const INTENT_OUTCOMES = new Set([
    'cant_start',
    'editorial',
    'upsolved',
    'wrong_approach',
    'implementation',
    'slight_bug',
  ]);

  /**
   * PATCH /api/problems/:platform/:key/difficulty
   * body: { difficulty: number | null }
   *
   * 手动标定/清除单题难度（CF 统一标尺数值），用于**上游确实给不出难度**的题：
   * 已删除/私有的题（回填只能记「无公开来源」）、平台永久未评级的题（洛谷「暂无评定」，
   * difficulty=0）、gym 这类官方未评级的题 —— 这些题此前在界面上永远停在「难度未知」，
   * 掌握度地图/弱项分析里也永远缺席。
   *
   * 写入语义（与 import/problemWritePolicy.ts 的来源优先级一致：manual(4) > backfill(3) > sync(2) > bank(1)）：
   * - `difficulty_source` 置 'manual' → 此后回填/同步/题库都不得覆盖它（见 difficultyBackfill 的
   *   `COALESCE(difficulty_source,'sync') = 'manual'` 保护分支）。
   * - `native_difficulty` / `difficulty_scale` **与 difficulty 同源一起写**（原生原文 = 这个数值本身、
   *   标度 cf-rating）。为什么不保留上游原来的档位原文：那会落成「手动 2400 + 原生『提高』(≈2200)」
   *   这种自相矛盾的组合，正是 problemWritePolicy 注释里修掉的历史缺陷；同源写入后
   *   由原生值派生的档位名不会再和难度打架。
   * - 同时清掉 `gap_state` / `gap_checked_at`：难度已由用户给定，负缓存（「平台无公开难度」）
   *   若留着，列表会继续显示「无官方难度」这一假信息。
   * - `difficulty: null` = 清除手动标定，恢复「未知」→ 该题重新成为回填目标（负缓存一并不留）。
   *
   * 非法值一律 400（含越界/小数/非数值）：静默钳到 800–3500 会让落库值与用户输入不一致。
   * 响应：{ ok, difficulty, difficultySource, nativeDifficulty, difficultyScale, difficultyLabel }
   */
  r.patch('/:platform/:key/difficulty', (req, res) => {
    const { platform, key } = req.params;
    if (!hasPlatform(platform)) {
      return res.status(400).json({ error: `platform 非法: ${platform}` });
    }
    const platformId = platform as PlatformId;
    const raw = req.body?.difficulty;
    if (
      raw !== null &&
      (typeof raw !== 'number' || !Number.isInteger(raw) || raw < CF_RATING_MIN || raw > CF_RATING_MAX)
    ) {
      return res.status(400).json({
        error: `difficulty 需为 ${CF_RATING_MIN}–${CF_RATING_MAX} 的整数，或 null（清除手动难度）`,
      });
    }
    const value = raw as number | null;
    const exists = db
      .prepare('SELECT id FROM problems WHERE platform = ? AND problem_key = ?')
      .get(platform, key) as { id: number } | undefined;
    if (!exists) return res.status(404).json({ error: '题目不存在：请先同步或导入该题' });

    db.prepare(
      `UPDATE problems
          SET difficulty = ?, difficulty_source = ?, native_difficulty = ?, difficulty_scale = ?,
              gap_state = NULL, gap_checked_at = NULL
        WHERE platform = ? AND problem_key = ?`,
    ).run(
      value,
      value === null ? null : 'manual',
      value === null ? null : String(value),
      value === null ? null : 'cf-rating',
      platform,
      key,
    );
    res.json({
      ok: true,
      difficulty: value,
      difficultySource: value === null ? null : 'manual',
      nativeDifficulty: value === null ? null : String(value),
      difficultyScale: value === null ? null : 'cf-rating',
      difficultyLabel: value === null ? null : nativeDifficultyLabel(platformId, String(value)),
    });
  });

  // POST /api/problems/:platform/:key/intent
  // body: { outcome: 'cant_start'|'editorial'|'upsolved'|'wrong_approach'|'implementation'|'slight_bug', code?: string }
  // 记录用户自述的卡点。code 可省略（= 非知识点摩擦）。
  r.post('/:platform/:key/intent', (req, res) => {
    const { platform, key } = req.params;
    if (!hasPlatform(platform)) {
      return res.status(400).json({ error: `platform 非法: ${platform}` });
    }
    const outcome = req.body?.outcome;
    if (typeof outcome !== 'string' || !INTENT_OUTCOMES.has(outcome)) {
      return res
        .status(400)
        .json({
          error:
            'outcome 需为 cant_start / editorial / upsolved / wrong_approach / implementation / slight_bug',
        });
    }
    const rawCode = req.body?.code;
    if (rawCode !== undefined && rawCode !== null && rawCode !== '') {
      if (typeof rawCode !== 'string' || !isValidCode(rawCode)) {
        return res.status(400).json({ error: `code 非法: ${String(rawCode)}` });
      }
    }
    const code = typeof rawCode === 'string' && rawCode !== '' ? rawCode : null;

    const problem = db
      .prepare('SELECT id FROM problems WHERE platform = ? AND problem_key = ?')
      .get(platform, key) as { id: number } | undefined;
    if (!problem) return res.status(404).json({ error: '题目不存在：请先同步或导入该题' });

    const info = db
      .prepare('INSERT INTO submission_intents (user_id, problem_id, code, outcome) VALUES (?, ?, ?, ?)')
      .run(DEFAULT_USER_ID, problem.id, code, outcome);
    res.json({ ok: true, id: Number(info.lastInsertRowid) });
  });

  // GET /api/problems/:platform/:key/intents → 该题的卡点记录（时间倒序）。
  // id 供单条撤销（DELETE 同路径前缀 /intents/:intentId）——卡点可见可管：记完看不见 = 白记。
  // createdAt 归一成 ISO（补 T 与 Z）：表默认值是 SQLite datetime('now')（'YYYY-MM-DD HH:MM:SS'、
  // 无时区），前端 Date.parse 会按**本地时区**解析——UTC+8 用户会把「刚刚」看成「8 小时前」。
  r.get('/:platform/:key/intents', (req, res) => {
    const { platform, key } = req.params;
    const rows = db
      .prepare(
        `SELECT i.id, i.code, i.outcome, i.created_at AS createdAt
           FROM submission_intents i JOIN problems p ON p.id = i.problem_id
          WHERE i.user_id = ? AND p.platform = ? AND p.problem_key = ?
          ORDER BY i.created_at DESC, i.id DESC`,
      )
      .all(DEFAULT_USER_ID, platform, key) as Array<{
      id: number;
      code: string | null;
      outcome: string;
      createdAt: string;
    }>;
    res.json({
      items: rows.map((r) => ({
        ...r,
        createdAt:
          r.createdAt.includes('T') || /[zZ]|[+-]\d{2}:?\d{2}$/.test(r.createdAt)
            ? r.createdAt
            : `${r.createdAt.replace(' ', 'T')}Z`,
      })),
    });
  });

  // DELETE /api/problems/:platform/:key/intents/:intentId → 撤销单条卡点记录。
  // WHERE 带题目域与 user_id：id 是全局自增，不带域就成了「猜 id 删任意人记录」的越权口。
  r.delete('/:platform/:key/intents/:intentId', (req, res) => {
    const { platform, key } = req.params;
    if (!hasPlatform(platform)) {
      return res.status(400).json({ error: `platform 非法: ${platform}` });
    }
    const intentId = Number(req.params.intentId);
    if (!Number.isInteger(intentId) || intentId <= 0) {
      return res.status(400).json({ error: `intentId 非法: ${String(req.params.intentId)}` });
    }
    const problem = db
      .prepare('SELECT id FROM problems WHERE platform = ? AND problem_key = ?')
      .get(platform, key) as { id: number } | undefined;
    if (!problem) return res.status(404).json({ error: '题目不存在：请先同步或导入该题' });
    const info = db
      .prepare('DELETE FROM submission_intents WHERE id = ? AND user_id = ? AND problem_id = ?')
      .run(intentId, DEFAULT_USER_ID, problem.id);
    if (info.changes === 0) {
      return res.status(404).json({ error: '记录不存在（可能已被删除）' });
    }
    res.json({ ok: true });
  });

  // DELETE /api/problems/:id → 删除题目（issue #27：题库重复题目没有删除入口）。
  // UNIQUE(platform, problem_key) 挡住同库重复行，但跨平台镜像（洛谷 AT ↔ AtCoder 原题）
  // 与误导入仍会产生用户想清掉的行 —— 行留着会持续污染难度分布、标签分面与待选题池。
  // 题目行是提交/复习/卡点/知识点标注的锚，删除必须连带清理（外键已开启，漏一处即报错）；
  // 训练计划任务保留（标题/链接冗余在任务行上），只解除题目引用。
  // 知识点标注的源真相在 JSONL，删除前必须各来源补一行墓碑，防止下次启动重放时复活。
  // 题目行本身还记一道 deleted_problems 墓碑：题库拉取与提交同步都走 (platform, problem_key)
  // upsert，不记墓碑则下次同步连提交一起重建（清理永远不生效），语义见 schema.sql 该表注释。
  r.delete('/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'id 非法' });
    const problem = db
      .prepare(
        `SELECT id, platform, problem_key, title, difficulty, url, tags,
                difficulty_source, native_difficulty, difficulty_scale
           FROM problems WHERE id = ?`,
      )
      .get(id) as
      | {
          id: number;
          platform: string;
          problem_key: string;
          title: string;
          difficulty: number | null;
          url: string | null;
          tags: string;
          difficulty_source: string | null;
          native_difficulty: string | null;
          difficulty_scale: string | null;
        }
      | undefined;
    if (!problem) return res.status(404).json({ error: '题目不存在（可能已被删除）' });

    const deletedSubmissions = (
      db.prepare('SELECT COUNT(*) AS c FROM submissions WHERE problem_id = ?').get(id) as { c: number }
    ).c;
    const deletedReviewItems = (
      db.prepare('SELECT COUNT(*) AS c FROM review_items WHERE problem_id = ?').get(id) as { c: number }
    ).c;

    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM submission_intents WHERE problem_id = ?').run(id);
      db.prepare('DELETE FROM submissions WHERE problem_id = ?').run(id);
      // 复习日志外键指向 problems 且不级联：漏删会让「删除题目」整笔事务失败（同 today_recommendations）
      db.prepare('DELETE FROM review_events WHERE problem_id = ?').run(id);
      db.prepare('DELETE FROM review_items WHERE problem_id = ?').run(id);
      db.prepare('UPDATE plan_tasks SET problem_id = NULL WHERE problem_id = ?').run(id);
      // today_recommendations 外键无级联（problem_id NOT NULL）：漏删会让删除直接抛
      // FOREIGN KEY constraint failed——凡被「今日训练」推荐过的题永远删不掉（500，重试无效）
      db.prepare('DELETE FROM today_recommendations WHERE problem_id = ?').run(id);
      db.prepare('DELETE FROM problem_keypoints WHERE platform = ? AND problem_key = ?').run(
        problem.platform,
        problem.problem_key,
      );
      // 历史遗留表无读取方，但主键同为 (platform, problem_key)，一并清掉避免残留
      db.prepare('DELETE FROM knowledge_queue WHERE platform = ? AND problem_key = ?').run(
        problem.platform,
        problem.problem_key,
      );
      db.prepare('DELETE FROM problems WHERE id = ?').run(id);
      // 快照随墓碑一起落库：回收站恢复题目行靠它原样重建（提交/复习/卡点仍不可恢复）
      db.prepare(
        `INSERT OR REPLACE INTO deleted_problems
           (platform, problem_key, normalized_key, title, difficulty, url, tags,
            difficulty_source, native_difficulty, difficulty_scale)
         VALUES (?, ?, LOWER(REPLACE(?, ' ', '')), ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        problem.platform,
        problem.problem_key,
        problem.problem_key,
        problem.title,
        problem.difficulty,
        problem.url,
        problem.tags,
        problem.difficulty_source,
        problem.native_difficulty,
        problem.difficulty_scale,
      );
      // JSONL 墓碑在事务 COMMIT 前追加（与 setManualKeypoints 同款时序）：
      // 崩溃时 JSONL 多出的墓碑行在下次启动重放自愈，不会留下半删状态
      const dataDir = effectiveDataDir();
      if (dataDir) {
        appendAnnotations(dataDir, [
          tombstoneLine(problem.platform, problem.problem_key, 'rule'),
          tombstoneLine(problem.platform, problem.problem_key, 'tag'),
          tombstoneLine(problem.platform, problem.problem_key, 'ai'),
          tombstoneLine(problem.platform, problem.problem_key, 'manual'),
        ]);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    res.json({ ok: true, deletedSubmissions, deletedReviewItems });
  });

  // GET /api/problems/deleted → 回收站：被删除题目的墓碑清单（带删除时刻快照）
  r.get('/deleted', (_req, res) => {
    const rows = db
      .prepare(
        `SELECT platform, problem_key, title, difficulty, deleted_at
           FROM deleted_problems ORDER BY deleted_at DESC, ROWID DESC`,
      )
      .all();
    res.json(rows);
  });

  // POST /api/problems/deleted/restore  body: { platform, problemKey } → 误删恢复（issue #27 补充）。
  // 只重建题目行本身（墓碑快照原样落回，含难度/标签；无快照的旧墓碑退化为「题号即标题」），
  // 并清掉墓碑恢复同步/题库对该题号的正常收录。提交、复习、卡点与人工知识点标注
  // 在删除时已不可逆清除（JSONL 墓碑防重放复活），这里如实不找回，只重跑 L1 规则/tag 标注。
  r.post('/deleted/restore', (req, res) => {
    const { platform, problemKey } = req.body ?? {};
    if (typeof platform !== 'string' || typeof problemKey !== 'string' || !problemKey.trim()) {
      return res.status(400).json({ error: 'platform 与 problemKey 必填' });
    }
    const tomb = db
      .prepare('SELECT * FROM deleted_problems WHERE platform = ? AND problem_key = ?')
      .get(platform, problemKey) as ProblemSnapshot | undefined;
    if (!tomb) return res.status(404).json({ error: '回收站中没有该题（可能已恢复）' });

    const existing = db
      .prepare('SELECT id FROM problems WHERE platform = ? AND problem_key = ?')
      .get(platform, problemKey) as { id: number } | undefined;
    if (existing) {
      // 手动导入等路径已重建过题目：只清墓碑，不碰现有行（它携带更近期的数据）
      db.prepare('DELETE FROM deleted_problems WHERE platform = ? AND problem_key = ?').run(
        platform,
        problemKey,
      );
      return res.json({ ok: true, recreated: false });
    }
    // 等价类查重（与 tombstones.ts 同口径：同平台、题号只差空格/大小写）：恢复去重墓碑时
    // 保留行还在，若照墓碑原样重建，会把用户清理过的重复题再造成两行（恢复→重复→再清理死循环）
    const sibling = db
      .prepare(
        `SELECT problem_key FROM problems
          WHERE platform = ? AND LOWER(REPLACE(problem_key, ' ', '')) = LOWER(REPLACE(?, ' ', ''))`,
      )
      .get(platform, problemKey) as { problem_key: string } | undefined;
    if (sibling) {
      db.prepare('DELETE FROM deleted_problems WHERE platform = ? AND problem_key = ?').run(
        platform,
        problemKey,
      );
      return res.json({ ok: true, recreated: false, equivalentOf: sibling.problem_key });
    }
    db.exec('BEGIN');
    try {
      db.prepare(
        `INSERT INTO problems
           (platform, problem_key, title, difficulty, url, tags,
            difficulty_source, native_difficulty, difficulty_scale)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        platform,
        problemKey,
        tomb.title ?? problemKey,
        tomb.difficulty ?? null,
        tomb.url ?? null,
        tomb.tags ?? '[]',
        tomb.difficulty_source ?? null,
        tomb.native_difficulty ?? null,
        tomb.difficulty_scale ?? null,
      );
      db.prepare('DELETE FROM deleted_problems WHERE platform = ? AND problem_key = ?').run(
        platform,
        problemKey,
      );
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    try {
      annotateProblemsL1(db, [
        { platform, problemKey, title: tomb.title ?? problemKey, tags: tomb.tags ?? '[]' },
      ]);
    } catch (e) {
      console.error(`[knowledge] 恢复题目后 L1 标注失败（不影响恢复）: ${(e as Error).message}`);
    }
    res.json({ ok: true, recreated: true });
  });

  return r;
}

/** 难度值 → 分桶名（唯一真源：shared/src/difficulty.ts，与客户端 DIFF_BUCKETS 同口径） */
const bucketName = difficultyBucketOf;

/** 「平台 + 标题 + 归一化题号完全相同」的重复题分组（issue #27：合并与过滤顺带去重）。
 * 归一化题号 = 去空格、忽略大小写：'1234A' / '1234a' / ' 1234A' 视为同一题号。
 * 只有三者都相同才算重复——题库里存在大量跨轮次撞名的**不同题**（CF 11D 与 558E 都叫
 * “A Simple Task”），仅按「平台 + 标题」判重会一次误删几百道真实题目（实测 403 组）。
 * 保留策略：优先保留有提交记录的行（用户刷题记录锚在上面），再取 id 最老的；
 * GET /duplicates 预览与 clean-tags 的去重执行共用本函数，保证口径一致。 */
interface DuplicateGroup {
  platform: string;
  title: string;
  keep: { id: number; problemKey: string; attempts: number };
  remove: Array<{ id: number; problemKey: string; attempts: number }>;
}

const NORMALIZED_KEY_SQL = "LOWER(REPLACE(problem_key, ' ', ''))";

function findDuplicateGroups(db: Db): DuplicateGroup[] {
  const groups = db
    .prepare(
      `SELECT platform, title, ${NORMALIZED_KEY_SQL} AS normalizedKey
       FROM problems
       GROUP BY platform, title, ${NORMALIZED_KEY_SQL}
       HAVING COUNT(*) > 1`,
    )
    .all() as Array<{ platform: string; title: string; normalizedKey: string }>;
  const rowsOf = db.prepare(
    `SELECT p.id, p.problem_key AS problemKey,
            (SELECT COUNT(*) FROM submissions s WHERE s.problem_id = p.id) AS attempts
       FROM problems p
      WHERE p.platform = ? AND p.title = ? AND ${NORMALIZED_KEY_SQL} = ?
      ORDER BY attempts DESC, p.id ASC`,
  );
  const out: DuplicateGroup[] = [];
  for (const g of groups) {
    const rows = rowsOf.all(g.platform, g.title, g.normalizedKey) as Array<{
      id: number;
      problemKey: string;
      attempts: number;
    }>;
    const keep = rows[0];
    if (!keep || rows.length < 2) continue;
    out.push({
      platform: g.platform,
      title: g.title,
      keep: { id: keep.id, problemKey: keep.problemKey, attempts: keep.attempts },
      remove: rows.slice(1).map((r) => ({ id: r.id, problemKey: r.problemKey, attempts: r.attempts })),
    });
  }
  return out;
}

/**
 * 行 → API 形态：tags 反序列化、派生 status，并把原生难度三件套转成 camelCase 下发。
 * `difficultyLabel` 由 `nativeDifficultyLabel(platform, native_difficulty)` 派生（映射表只在
 * shared/src/difficulty.ts 一份，路由层不做任何本地换算）；原生难度未知 → label 也是 null
 * （**未知一律 null，不猜**：绝不退回用 CF rating 反推一个「档位名」）。
 */
function toApiProblem(r: ProblemRow): Omit<
  ProblemRow,
  | 'tags'
  | 'native_difficulty'
  | 'difficulty_scale'
  | 'difficulty_source'
  | 'review_item_id'
  | 'gap_state'
  | 'gap_checked_at'
  | 'intent_count'
  | 'worst_intent'
> & {
  tags: string[];
  nativeDifficulty: string | null;
  difficultyScale: string | null;
  difficultyLabel: string | null;
  /** 难度来源：'manual' = 用户手动标定（界面上标注出来，且回填不会覆盖） */
  difficultySource: string | null;
  /** 上游确实给不出该题难度（负缓存内）→ 前端显示「平台无公开难度」而不是「难度未知」 */
  difficultyGap: boolean;
  status: 'ac' | 'tried' | 'none';
  reviewItemId: number | null;
  /** 卡点聚合（「卡在哪」可见可管：行角标用；见 attachIntentStats） */
  intentCount: number;
  worstIntent: string | null;
} {
  const {
    native_difficulty,
    difficulty_scale,
    difficulty_source,
    review_item_id,
    gap_state,
    gap_checked_at,
    ...rest
  } = r;
  return {
    ...rest,
    reviewItemId: review_item_id ?? null,
    intentCount: r.intent_count ?? 0,
    worstIntent: r.worst_intent ?? null,
    tags: safeTags(r.tags),
    nativeDifficulty: native_difficulty,
    difficultyScale: difficulty_scale,
    difficultySource: difficulty_source,
    difficultyLabel: native_difficulty === null ? null : nativeDifficultyLabel(r.platform, native_difficulty),
    difficultyGap: hasFreshDifficultyGap(gap_state, gap_checked_at, r.difficulty),
    status: r.ac_count > 0 ? 'ac' : r.attempts > 0 ? 'tried' : 'none',
  };
}

/**
 * 「平台确实给不出这道题的难度」= 负缓存记了 difficulty 维度 + 未过期 + 库里难度仍为空。
 * 第三个条件不能省：题目后来被评级（同步/手动填）时缓存记录可能还在，
 * 但那时难度已有值，再显示「平台无公开难度」就是在报假信息。
 */
function hasFreshDifficultyGap(
  state: string | null,
  checkedAt: string | null,
  difficulty: number | null,
): boolean {
  if (difficulty !== null || checkedAt === null) return false;
  const at = Date.parse(checkedAt);
  if (!Number.isFinite(at) || Date.now() - at > GAP_TTL_MS) return false;
  return parseGapState(state).has('difficulty');
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}
