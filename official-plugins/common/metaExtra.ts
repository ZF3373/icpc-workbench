/**
 * 第二批官方 OJ 插件的「难度回填」能力（metaFetcher）。
 *
 * 覆盖：力扣 / 计蒜客 / 代码源 / DashOJ / 曙梦（整表扫描）与 QOJ（ICPC/CCPC 榜单推导）。
 *
 * 为什么不并进 `meta.ts`：已发布的 Codeforces / AtCoder / 洛谷 / 牛客 四个插件共用那个文件，
 * 改它会让线上已签名发布的产物与仓库源码不再一致。这里自带一份最小的公共部分
 * （`ProblemMeta` / 整表缓存 / 题库→表），取数函数与主程序 `analysis/difficultyBackfill.ts`
 * 的内置实现逐字同源，改动主程序对应实现时这里要同步。
 *
 * 与内置实现的有意差异：
 * - QOJ 自建 ICPC 运行时（主程序的 `ctx.icpc` 插件拿不到）：榜单走 `ctx.fetchFn`，
 *   QOJ 比赛页走插件自己的 HTTP/1.1 传输层，凭据取 `ctx.readCredential('qoj')`。
 */
import { difficultyFields, type DifficultyScale } from '../../shared/src/difficulty.ts';
import { asHttpClient, sleep } from '../../server/src/adapters/http.ts';
import {
  fetchDaimayuanBank,
  fetchDashojBank,
  fetchShumengBank,
  LEETCODE_BANK_PAGE,
  LEETCODE_BANK_QUERY,
  type BankFetchResult,
} from '../../server/src/adapters/problemBank.ts';
import { parseJisuankeProblemTags } from '../../server/src/adapters/jisuanke.ts';
import {
  createIcpcRuntime,
  qojProblemIdFromKey,
  resolveIcpcDifficulty,
  type IcpcProblemInfo,
} from '../../server/src/analysis/icpcBoard.ts';
import { qojTransportFetch } from './qojTransport.ts';

/** 单题元数据（与主程序 analysis/difficultyBackfill.ts 的 ProblemMeta 同构） */
export interface ProblemMeta {
  difficulty: number | null;
  nativeDifficulty: string | null;
  difficultyScale: DifficultyScale | null;
  tags: string[] | null;
  title: string | null;
  tagsUnavailable?: boolean;
  denied?: boolean;
}

/** 主程序传给 metaFetcher 的上下文里插件用得到的部分（其余字段插件不读） */
export interface BackfillCtxLike {
  /** 主程序全局节流后的 fetch（插件的整表/逐题请求都走它） */
  fetchFn: typeof fetch;
  /** 整表缓存：平台 id → 表（同一轮内复用；拉取失败则 promise 拒绝，不重复打上游） */
  tables: Map<string, Promise<Map<string, ProblemMeta>>>;
  /** 本轮需要回填的题号（整表平台据此早停） */
  wanted: Map<string, Set<string>>;
  /** 平台级凭据（设置页保存的 `cookie.<id>` / `ua.<id>`）；QOJ 读比赛页需要 */
  readCredential?: (platform: string) => { cookie: string; ua: string } | null;
}

const LEETCODE_GRAPHQL = 'https://leetcode.cn/graphql';
const JISUANKE_BASE = 'https://www.jisuanke.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
/** 计蒜客题库列表每页条数（实测 20；页大小由服务端固定） */
const JISUANKE_BANK_PAGE = 20;

function metaFromFields(
  platform: string,
  raw: unknown,
  extra: { tags: string[] | null; title: string | null },
): ProblemMeta {
  const mapped = difficultyFields(platform as Parameters<typeof difficultyFields>[0], raw);
  return {
    difficulty: mapped.difficulty ?? null,
    nativeDifficulty: mapped.nativeDifficulty ?? null,
    difficultyScale: mapped.difficultyScale,
    tags: extra.tags,
    title: extra.title,
  };
}

/** 题库拉取结果 → 回填用「键 → 元数据」表 */
function bankToTable(bank: BankFetchResult): Map<string, ProblemMeta> {
  const table = new Map<string, ProblemMeta>();
  for (const p of bank.problems) {
    table.set(p.problemKey, {
      difficulty: p.difficulty,
      nativeDifficulty: p.nativeDifficulty,
      difficultyScale: p.difficultyScale,
      tags: p.tags,
      title: p.title,
    });
  }
  return table;
}

/** 整表缓存：同一轮内只拉一次（与内置 platformTable 同一口径） */
function tableFor(
  platform: string,
  ctx: BackfillCtxLike,
  build: () => Promise<Map<string, ProblemMeta>>,
): Promise<Map<string, ProblemMeta>> {
  const existing = ctx.tables.get(platform);
  if (existing) return existing;
  const created = build();
  ctx.tables.set(platform, created);
  return created;
}

// ---------- 力扣（整表） ----------

interface LcQuestion {
  title?: string;
  titleCn?: string;
  titleSlug?: string;
  difficulty?: string;
  paidOnly?: boolean;
  topicTags?: Array<{ name?: string; nameTranslated?: string }>;
}

/**
 * 力扣：`problemsetQuestionList` 分页扫描（全库约 45 次请求，每页 100）。
 * 逐题的 `question(titleSlug)` 不支持 `titleCn` / `topicTags.nameTranslated`，故不采用逐题查询。
 * 本轮目标题全部命中即早停（与内置实现同口径，表键小写归一）。
 */
async function fetchLeetcodeTable(
  ctx: BackfillCtxLike,
  pageDelayMs: number,
): Promise<Map<string, ProblemMeta>> {
  const table = new Map<string, ProblemMeta>();
  const wanted = ctx.wanted.get('leetcode');
  for (let skip = 0; skip < 20000; skip += LEETCODE_BANK_PAGE) {
    const res = await asHttpClient(ctx.fetchFn).fetch(
      LEETCODE_GRAPHQL,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Referer: 'https://leetcode.cn/problemset/',
          'User-Agent': UA,
        },
        body: JSON.stringify({ query: LEETCODE_BANK_QUERY, variables: { limit: LEETCODE_BANK_PAGE, skip } }),
      },
      { timeoutMs: 30000 },
    );
    if (!res.ok) throw new Error(`力扣题库接口 HTTP ${res.status}`);
    const body = (await res.json()) as {
      data?: { problemsetQuestionList?: { total?: number; questions?: LcQuestion[] } };
      errors?: Array<{ message?: string }>;
    };
    const list = body.data?.problemsetQuestionList;
    if (body.errors?.length || !Array.isArray(list?.questions)) {
      throw new Error(`力扣题库接口响应异常${body.errors?.[0]?.message ? `：${body.errors[0].message}` : ''}`);
    }
    if (list.questions.length === 0) break;
    for (const q of list.questions) {
      if (!q.titleSlug) continue;
      const tags = (q.topicTags ?? [])
        .map((t) => (t.nameTranslated || t.name || '').trim().toLowerCase())
        .filter(Boolean);
      table.set(
        q.titleSlug.toLowerCase(),
        metaFromFields('leetcode', q.difficulty, {
          tags: tags.length > 0 ? tags : null,
          title: q.titleCn || q.title || null,
        }),
      );
    }
    if (wanted && wanted.size > 0) {
      let allFound = true;
      for (const k of wanted) {
        if (!table.has(k.toLowerCase())) {
          allFound = false;
          break;
        }
      }
      if (allFound) break;
    }
    if (list.questions.length < LEETCODE_BANK_PAGE) break;
    await sleep(pageDelayMs);
  }
  return table;
}

// ---------- 计蒜客（整表） ----------

interface JisuankeBankRow {
  problemIdentifier?: string;
  title?: string;
  difficultyType?: string | number;
  problemTags?: unknown;
}

/**
 * 计蒜客：题库列表整表扫描（每页 20 条）。行内 `problemTags` 同时给出难度档位类标签与知识点类标签，
 * 一次扫描即可同时补难度与标签；本轮目标题全部命中即早停。
 */
async function fetchJisuankeTable(
  ctx: BackfillCtxLike,
  pageDelayMs: number,
): Promise<Map<string, ProblemMeta>> {
  const table = new Map<string, ProblemMeta>();
  const wanted = ctx.wanted.get('jisuanke');
  for (let page = 1; page <= 300; page += 1) {
    const res = await asHttpClient(ctx.fetchFn).fetch(
      `${JISUANKE_BASE}/api/problems?page=${page}`,
      {
        headers: { 'User-Agent': UA, Accept: 'application/json', Referer: `${JISUANKE_BASE}/problems` },
      },
      { timeoutMs: 20000 },
    );
    if (!res.ok) throw new Error(`计蒜客题库接口 HTTP ${res.status}`);
    const body = (await res.json().catch(() => null)) as
      | { total?: number; problems?: JisuankeBankRow[] }
      | null;
    if (body === null) throw new Error('计蒜客题库接口返回非 JSON（接口变化）');
    const rows = Array.isArray(body.problems) ? body.problems : [];
    if (rows.length === 0) break;
    for (const p of rows) {
      const key = typeof p.problemIdentifier === 'string' ? p.problemIdentifier.trim() : '';
      if (!key) continue;
      const { knowledge } = parseJisuankeProblemTags(p.problemTags);
      table.set(
        key,
        metaFromFields('jisuanke', p.difficultyType, {
          tags: knowledge.length > 0 ? knowledge : null,
          title: typeof p.title === 'string' && p.title.trim() !== '' ? p.title.trim() : null,
        }),
      );
    }
    if (wanted && wanted.size > 0) {
      let allFound = true;
      for (const k of wanted) {
        if (!table.has(k)) {
          allFound = false;
          break;
        }
      }
      if (allFound) break;
    }
    if (typeof body.total === 'number' && page * JISUANKE_BANK_PAGE >= body.total) break;
    await sleep(pageDelayMs);
  }
  return table;
}

// ---------- Hydro 系（代码源 / DashOJ / 曙梦） ----------

type HydroBankFetcher = (
  fetchFn: typeof fetch,
  opts?: { wantKeys?: Set<string>; pageDelayMs?: number; max?: number },
) => Promise<BankFetchResult>;

/** 复用题库拉取器的整表扫描（GET /p?page=N），命中本轮目标即早停 */
async function fetchHydroTable(
  ctx: BackfillCtxLike,
  platform: string,
  fetchBank: HydroBankFetcher,
  pageDelayMs: number,
): Promise<Map<string, ProblemMeta>> {
  const bank = await fetchBank(ctx.fetchFn, {
    wantKeys: ctx.wanted.get(platform),
    pageDelayMs,
    max: 20000,
  });
  return bankToTable(bank);
}

// ---------- QOJ（ICPC/CCPC 榜单） ----------

/** 每轮回填的 ctx 一份：ICPC 运行时与推导结果只算一次（目录/索引只拉一次、榜单按赛场去重） */
const icpcCache = new WeakMap<object, Promise<Map<string, IcpcProblemInfo>>>();

/**
 * QOJ 难度来自 ICPC/CCPC 公开榜单档位推导（平台自身没有难度字段）。
 *
 * 传**库内键**而不是题号：比赛题键（`2513-14301`）里的比赛号是「社区目录没收录时直接读 QOJ
 * 比赛页」的唯一线索。QOJ 比赛页受 Cloudflare 校验（cf_clearance 与签发它的 UA 绑定），
 * 因此用插件自己的 HTTP/1.1 传输层 + `ctx.readCredential('qoj')` 读平台级凭据；
 * 拿不到就如实保持未知，绝不臆造难度。
 */
async function fetchQojMeta(
  ctx: BackfillCtxLike,
  problemKey: string,
  hosts: Record<string, number>,
): Promise<ProblemMeta | null> {
  const problemId = qojProblemIdFromKey(problemKey);
  if (problemId === null) return null;
  let pending = icpcCache.get(ctx);
  if (pending === undefined) {
    const runtime = createIcpcRuntime(ctx.fetchFn, {
      qojCredentials: ctx.readCredential?.('qoj') ?? null,
      qojTransport: qojTransportFetch(hosts),
    });
    pending = resolveIcpcDifficulty(runtime, [...(ctx.wanted.get('qoj') ?? [])]);
    icpcCache.set(ctx, pending);
  }
  const info = (await pending).get(problemId);
  if (!info) return null;
  const mapped =
    info.native === ''
      ? null
      : difficultyFields('qoj' as Parameters<typeof difficultyFields>[0], info.native);
  return {
    difficulty: mapped?.difficulty ?? null,
    nativeDifficulty: mapped?.nativeDifficulty ?? null,
    // 拿不到榜单（只有标签）时标度记 none：与适配器的「平台不提供难度」语义一致
    difficultyScale: mapped?.difficultyScale ?? 'none',
    tags: info.tags,
    title: null,
  };
}

// ---------- 入口 ----------

export type ExtraMetaPlatform =
  | 'leetcode'
  | 'jisuanke'
  | 'daimayuan'
  | 'dashoj'
  | 'shumeng'
  | 'qoj';

/**
 * 构造某个平台的 metaFetcher。
 *
 * @param opts.hosts 插件清单声明的站点间隔（页间兜底间隔取主机安全下限）
 */
export function createExtraMetaFetcher(
  platform: ExtraMetaPlatform,
  opts: { hosts: Record<string, number> },
): (problemKey: string, ctx: unknown) => Promise<ProblemMeta | null> {
  const scanDelay = {
    leetcode: opts.hosts['leetcode.cn'] ?? 1500,
    jisuanke: opts.hosts['www.jisuanke.com'] ?? 1500,
    daimayuan: opts.hosts['bs.daimayuan.top'] ?? 1500,
    dashoj: opts.hosts['dashoj.com'] ?? 1500,
    shumeng: opts.hosts['oj.shumeng.tech'] ?? 1500,
  };

  return async (problemKey: string, rawCtx: unknown): Promise<ProblemMeta | null> => {
    const ctx = rawCtx as BackfillCtxLike;
    switch (platform) {
      case 'leetcode': {
        const table = await tableFor('leetcode', ctx, () => fetchLeetcodeTable(ctx, scanDelay.leetcode));
        return table.get(problemKey.toLowerCase()) ?? null;
      }
      case 'jisuanke': {
        const table = await tableFor('jisuanke', ctx, () => fetchJisuankeTable(ctx, scanDelay.jisuanke));
        return table.get(problemKey) ?? null;
      }
      case 'daimayuan': {
        const table = await tableFor('daimayuan', ctx, () =>
          fetchHydroTable(ctx, 'daimayuan', fetchDaimayuanBank, scanDelay.daimayuan),
        );
        return table.get(problemKey) ?? null;
      }
      case 'dashoj': {
        const table = await tableFor('dashoj', ctx, () =>
          fetchHydroTable(ctx, 'dashoj', fetchDashojBank, scanDelay.dashoj),
        );
        return table.get(problemKey) ?? null;
      }
      case 'shumeng': {
        const table = await tableFor('shumeng', ctx, () =>
          fetchHydroTable(ctx, 'shumeng', fetchShumengBank, scanDelay.shumeng),
        );
        return table.get(problemKey) ?? null;
      }
      case 'qoj':
        return fetchQojMeta(ctx, problemKey, opts.hosts);
    }
  };
}
