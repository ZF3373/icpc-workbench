/**
 * 官方 OJ 插件的「难度回填」能力（metaFetcher）。
 *
 * 主程序把回填运行期的上下文 `ctx` 原样传给插件（见 server/src/analysis/difficultyBackfill.ts
 * 的 `fetchProblemMeta`），插件按与内置实现相同的口径取数：
 * - **Codeforces / AtCoder / 牛客（目标多时）**：整表一次拉全，同一轮内复用（`ctx.tables`）；
 * - **洛谷 / 牛客（目标少时）**：逐题查询。
 *
 * 这里的取数函数与内置实现（difficultyBackfill.ts）逐字同源 —— 插件不能 import 服务端源码
 * （那会把插件绑死在本仓库的目录结构上），因此复制一份并注明出处。改动主程序里的对应实现时
 * 这里要同步。
 *
 * 与内置实现的有意差异：
 * - AtCoder **不接**洛谷 AT 镜像标签桥：那条链路要请求 www.luogu.com.cn，而该域名由洛谷插件
 *   登记（两个插件不能声明同一个域名，见 hostThrottle.registerHostIntervals）。AtCoder 标签
 *   因此恒为 null —— 与 2026-11-30 接入标签桥之前的行为一致。
 * - 整表缓存文件沿用内置的文件名与 24h TTL（`<dataDir>/atcoder-problems.json` 等），两套实现
 *   共用同一份磁盘缓存。
 *
 * 第二批平台（力扣 / 计蒜客 / 代码源 / DashOJ / 曙梦 / QOJ）的回填在 `metaExtra.ts`：
 * 刻意不并进本文件 —— 已发布的四个插件共用本文件，改它会让线上已签名发布的产物与源码不一致。
 */
import fs from 'node:fs';
import path from 'node:path';
import { difficultyFields, type DifficultyScale } from '../../shared/src/difficulty.ts';
import { fetchWithChallenge } from '../../server/src/adapters/luogu.ts';
import { asHttpClient, sleep } from '../../server/src/adapters/http.ts';
import { atcoderProblemIdCandidates } from '../../server/src/adapters/problemKey.ts';
import { fetchNowcoderBank, parseNcRowCells, type BankFetchResult } from '../../server/src/adapters/problemBank.ts';

/** 单题元数据（与主程序 analysis/difficultyBackfill.ts 的 ProblemMeta 同构） */
export interface ProblemMeta {
  difficulty: number | null;
  nativeDifficulty: string | null;
  difficultyScale: DifficultyScale | null;
  tags: string[] | null;
  title: string | null;
  tagsUnavailable?: boolean;
  denied?: boolean;
  /** 本题在该平台结构上没有元数据来源（按题号形态判定；回填器据此记终态、不再重扫） */
  noSource?: boolean;
}

/** 取数层的原始结果（与内置 BackfillInfo 同构） */
interface BackfillInfo {
  problemKey: string;
  difficulty: number | null;
  nativeDifficulty: string | null;
  difficultyScale: DifficultyScale | null;
  title: string | null;
  tags: string[] | null;
  denied?: boolean;
  tagsUnavailable?: boolean;
}

/** 主程序传给 metaFetcher 的上下文里插件用得到的部分（其余字段插件不读） */
export interface BackfillCtxLike {
  /** 主程序全局节流后的 fetch（插件的整表/逐题请求都走它） */
  fetchFn: typeof fetch;
  /** 整表缓存：平台 id → 表（同一轮内复用；拉取失败则 promise 拒绝，不重复打上游） */
  tables: Map<string, Promise<Map<string, ProblemMeta>>>;
  /** 本轮需要回填的题号（整表平台据此早停） */
  wanted: Map<string, Set<string>>;
  /** 牛客本轮是否走逐题 keyword 搜索（目标数少时为 true） */
  ncSearch?: boolean;
  /** 洛谷 tag id → 名称字典（懒加载，一轮内共享） */
  luoguTagDict?: Promise<Map<number, string>>;
}

const NOWCODER_API = 'https://ac.nowcoder.com';
const LUOGU_API = 'https://www.luogu.com.cn';
const CODEFORCES_API = 'https://codeforces.com/api';
const KENKOOOO_API = 'https://kenkoooo.com/atcoder';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
/** kenkoooo 资源缓存 24h（文件名与 TTL 与内置实现一致） */
const RESOURCES_TTL_MS = 24 * 3600 * 1000;

/** 上游明确拒绝（401/403）→ 空元数据 + denied（调用方可直接记负缓存） */
const DENIED_STATUS: ReadonlySet<number> = new Set([401, 403]);

function deniedInfo(problemKey: string): BackfillInfo {
  return {
    problemKey,
    difficulty: null,
    nativeDifficulty: null,
    difficultyScale: null,
    title: null,
    tags: null,
    denied: true,
  };
}

function toMeta(info: BackfillInfo): ProblemMeta {
  return {
    difficulty: info.difficulty,
    nativeDifficulty: info.nativeDifficulty ?? null,
    difficultyScale: info.difficultyScale ?? null,
    tags: info.tags,
    title: info.title,
    tagsUnavailable: info.tagsUnavailable,
    ...(info.denied === true ? { denied: true } : {}),
  };
}

function metaFromFields(
  platform: 'codeforces' | 'atcoder',
  raw: unknown,
  extra: { tags: string[] | null; title: string | null },
): ProblemMeta {
  const mapped = difficultyFields(platform, raw);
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

// ---------- Codeforces ----------

/** `problemset.problems` 单次返回全量题库（约 1 万题，自带 rating 与标签） */
async function fetchCodeforcesTable(ctx: BackfillCtxLike): Promise<Map<string, ProblemMeta>> {
  const res = await asHttpClient(ctx.fetchFn).fetch(
    `${CODEFORCES_API}/problemset.problems`,
    { headers: { 'User-Agent': UA, Accept: 'application/json' } },
    { timeoutMs: 30000 },
  );
  if (!res.ok) throw new Error(`Codeforces 题库接口 HTTP ${res.status}`);
  const data = (await res.json()) as {
    status?: string;
    result?: {
      problems?: Array<{ contestId?: number; index?: string; name?: string; rating?: number; tags?: string[] }>;
    };
  };
  const list = data.result?.problems;
  if (data.status !== 'OK' || !Array.isArray(list)) throw new Error('Codeforces 题库接口响应异常');
  const table = new Map<string, ProblemMeta>();
  for (const p of list) {
    if (typeof p.contestId !== 'number' || typeof p.index !== 'string' || !p.index) continue;
    table.set(
      `${p.contestId}${p.index}`.toUpperCase(),
      metaFromFields('codeforces', typeof p.rating === 'number' ? p.rating : null, {
        tags: Array.isArray(p.tags) && p.tags.length > 0 ? p.tags : null,
        title: p.name ?? null,
      }),
    );
  }
  return table;
}

// ---------- AtCoder ----------

/** kenkoooo 资源缓存读写（文件名与 TTL 与内置实现一致；写入用临时文件 + rename） */
async function loadCachedJson(
  fetchFn: typeof fetch,
  url: string,
  cacheKey: string,
  dataDir: string,
): Promise<unknown> {
  const cachePath = dataDir === '' ? '' : path.join(dataDir, `${cacheKey}.json`);
  if (cachePath !== '' && fs.existsSync(cachePath)) {
    try {
      const age = Date.now() - fs.statSync(cachePath).mtimeMs;
      if (age < RESOURCES_TTL_MS) return JSON.parse(fs.readFileSync(cachePath, 'utf8')) as unknown;
    } catch {
      // 缓存损坏或 stat 竞态：视为未命中重拉
    }
  }
  const res = await asHttpClient(fetchFn).fetch(
    url,
    { headers: { 'User-Agent': UA, Accept: 'application/json' } },
    { timeoutMs: 30000 },
  );
  if (!res.ok) throw new Error(`AtCoder 资源接口 HTTP ${res.status}`);
  const data: unknown = await res.json();
  if (cachePath !== '') {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const tmpPath = `${cachePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data));
    fs.renameSync(tmpPath, cachePath);
  }
  return data;
}

/** AtCoder：kenkoooo 两份资源整表（problems.json / problem-models.json，24h 磁盘缓存） */
async function fetchAtcoderTable(ctx: BackfillCtxLike, dataDir: string, scanDelayMs: number): Promise<Map<string, ProblemMeta>> {
  const probData = await loadCachedJson(ctx.fetchFn, `${KENKOOOO_API}/resources/problems.json`, 'atcoder-problems', dataDir);
  await sleep(scanDelayMs); // kenkoooo 要求请求间隔 >= 1s
  const modelData = await loadCachedJson(ctx.fetchFn, `${KENKOOOO_API}/resources/problem-models.json`, 'atcoder-problem-models', dataDir);
  const problems = probData as Array<{ id?: string; title?: string; name?: string }>;
  const models = modelData as Record<string, { difficulty?: number | null }>;
  if (!Array.isArray(problems)) throw new Error('AtCoder 题库资源结构异常');
  const table = new Map<string, ProblemMeta>();
  for (const p of problems) {
    if (typeof p.id !== 'string' || !p.id) continue;
    const theta = models[p.id]?.difficulty;
    table.set(
      p.id,
      metaFromFields('atcoder', typeof theta === 'number' && Number.isFinite(theta) ? theta : null, {
        // 标签桥未接入（见文件头）：标签恒为 null，不覆盖库内已有标签
        tags: null,
        title: p.title ?? p.name ?? null,
      }),
    );
  }
  return table;
}

// ---------- 洛谷（逐题） ----------

interface LgProblemPayload {
  name?: string;
  title?: string;
  difficulty?: number;
  tags?: Array<{ name?: string } | number>;
}

/** 洛谷单题：GET /problem/{pid}（content-only），难度分级映射 CF rating，tag id 经字典转名称 */
async function fetchLgProblemInfo(
  fetchFn: typeof fetch,
  problemKey: string,
  tagDict?: ReadonlyMap<number, string>,
): Promise<BackfillInfo | null> {
  const res = await fetchWithChallenge(fetchFn, `${LUOGU_API}/problem/${problemKey}`, '', undefined, {
    'x-lentille-request': 'content-only',
    Accept: 'application/json',
    Referer: `${LUOGU_API}/problem/${problemKey}`,
  });
  if (DENIED_STATUS.has(res.status)) return deniedInfo(problemKey);
  if (!res.ok) return null;
  const text = await res.text();
  if (!text.trim().startsWith('{')) return null;
  const data = JSON.parse(text) as {
    currentData?: { problem?: LgProblemPayload };
    data?: { problem?: LgProblemPayload };
    problem?: LgProblemPayload;
  };
  const p = data.currentData?.problem ?? data.data?.problem ?? data.problem;
  if (!p) return null;
  const mapped = difficultyFields('luogu', typeof p.difficulty === 'number' ? p.difficulty : null);
  const title = typeof p.name === 'string' ? p.name : typeof p.title === 'string' ? p.title : null;
  const rawTags = Array.isArray(p.tags) ? p.tags : [];
  const tags = rawTags
    .map((t) => {
      if (typeof t === 'number') return tagDict?.get(t) ?? '';
      if (t && typeof t === 'object' && typeof t.name === 'string') return t.name;
      return '';
    })
    .filter(Boolean);
  // 上游给了 tag id 却一个名字都解析不出 → 本地字典不可信，不能据此写「上游无标签」的负缓存
  const tagsUnavailable = rawTags.length > 0 && tags.length === 0;
  return {
    problemKey,
    difficulty: mapped.difficulty ?? null,
    nativeDifficulty: mapped.nativeDifficulty ?? null,
    difficultyScale: mapped.difficultyScale,
    title,
    tags: tags.length > 0 ? tags : null,
    tagsUnavailable,
  };
}

/** 洛谷 tag id → 名称字典（/_lfe/tags 匿名可访问；失败降级空字典，仅丢失标签） */
async function fetchLuoguTagDict(fetchFn: typeof fetch): Promise<Map<number, string>> {
  const dict = new Map<number, string>();
  try {
    const res = await fetchWithChallenge(fetchFn, `${LUOGU_API}/_lfe/tags`, '', undefined, {
      Accept: 'application/json',
      'User-Agent': UA,
      Referer: `${LUOGU_API}/`,
    });
    if (res.ok) {
      const d = (await res.json()) as { tags?: Array<{ id: number; name: string }> };
      for (const t of d.tags ?? []) dict.set(t.id, t.name);
    }
  } catch {
    // 字典失败不阻断回填（难度照常补全）
  }
  return dict;
}

// ---------- 牛客 ----------

/**
 * 牛客题号归一：历史数据里同一道题存在两种 problem_key（数字 `20000` 与展示形态 `NC20000`），
 * 上游两个入口都只认数字 id → 查询前先剥前缀。写库仍按库内原键。
 */
function ncProblemIdFromKey(key: string): string {
  const m = /^NC(\d+)$/i.exec(key.trim());
  return m?.[1] ?? key;
}

/** 解析牛客搜索结果行（标题锚点 + 后一格 + 共享校验器，与题库路径共用 parseNcRowCells） */
function parseNcSearchRow(html: string, problemKey: string): BackfillInfo | null {
  const trRe = new RegExp(`<tr[^>]*data-problemId="${problemKey}"[^>]*>([\\s\\S]*?)</tr>`);
  const m = trRe.exec(html);
  if (!m) return null;
  const { title, tags, nativeScore } = parseNcRowCells(m[1]);
  const mapped = difficultyFields('nowcoder', nativeScore);
  return {
    problemKey,
    difficulty: mapped.difficulty ?? null,
    nativeDifficulty: mapped.nativeDifficulty ?? null,
    difficultyScale: mapped.difficultyScale,
    title: title === '' ? null : title,
    tags: tags.length > 0 ? tags : null,
  };
}

/** 牛客单题回填：keyword=题号 搜索（匿名可访问），未命中/风控返回 null */
async function fetchNcProblemInfo(fetchFn: typeof fetch, problemKey: string): Promise<BackfillInfo | null> {
  const url = `${NOWCODER_API}/acm/problem/list?keyword=${encodeURIComponent(problemKey)}`;
  const res = await fetchFn(url, {
    headers: {
      'User-Agent': UA,
      Referer: `${NOWCODER_API}/acm/problem/list`,
    },
    signal: AbortSignal.timeout(20000),
  });
  if (DENIED_STATUS.has(res.status)) return deniedInfo(problemKey);
  if (!res.ok) return null;
  const html = await res.text();
  return parseNcSearchRow(html, problemKey);
}

/** 牛客整表：公开题库分页扫描（目标多时用；全部命中或最小题号已低于剩余目标即早停） */
async function fetchNowcoderTable(ctx: BackfillCtxLike, pageDelayMs: number): Promise<Map<string, ProblemMeta>> {
  const ncWanted = ctx.wanted.get('nowcoder');
  const bank = await fetchNowcoderBank(ctx.fetchFn, {
    wantKeys:
      ncWanted === undefined
        ? undefined
        : new Set([...ncWanted].map((k) => ncProblemIdFromKey(k)).filter((k) => /^\d+$/.test(k))),
    pageDelayMs,
    max: 20000,
  });
  return bankToTable(bank);
}

// ---------- 入口 ----------

export type MetaPlatform = 'codeforces' | 'atcoder' | 'luogu' | 'nowcoder';

/**
 * 构造某个平台的 metaFetcher。
 *
 * @param opts.dataDir 用户数据目录（AtCoder 资源缓存写这里）
 * @param opts.hosts 插件清单声明的站点间隔（页间兜底间隔取主机安全下限）
 */
export function createMetaFetcher(
  platform: MetaPlatform,
  opts: { dataDir: string; hosts: Record<string, number> },
): (problemKey: string, ctx: unknown) => Promise<ProblemMeta | null> {
  const scanDelay = {
    atcoder: opts.hosts['kenkoooo.com'] ?? 2000,
    nowcoder: opts.hosts['ac.nowcoder.com'] ?? 2000,
  };

  return async (problemKey: string, rawCtx: unknown): Promise<ProblemMeta | null> => {
    const ctx = rawCtx as BackfillCtxLike;
    switch (platform) {
      case 'codeforces': {
        const table = await tableFor('codeforces', ctx, () => fetchCodeforcesTable(ctx));
        return table.get(problemKey.toUpperCase()) ?? null;
      }
      case 'atcoder': {
        // 库内题号可能是展示形态（abc300a），整表是 abc300_a → 按候选逐个查（原样优先）
        const table = await tableFor('atcoder', ctx, () => fetchAtcoderTable(ctx, opts.dataDir, scanDelay.atcoder));
        for (const candidate of atcoderProblemIdCandidates(problemKey)) {
          const hit = table.get(candidate);
          if (hit) return hit;
        }
        return null;
      }
      case 'luogu': {
        ctx.luoguTagDict ??= fetchLuoguTagDict(ctx.fetchFn);
        const info = await fetchLgProblemInfo(ctx.fetchFn, problemKey, await ctx.luoguTagDict);
        return info === null ? null : toMeta(info);
      }
      case 'nowcoder': {
        const id = ncProblemIdFromKey(problemKey);
        // 社区练习题的 UUID 不是 ACM 题库 id：结构上无来源，直接声明（不发请求、可记终态）
        if (!/^\d+$/.test(id)) {
          return { difficulty: null, nativeDifficulty: null, difficultyScale: null, tags: null, title: null, noSource: true };
        }
        if (ctx.ncSearch === true) {
          const info = await fetchNcProblemInfo(ctx.fetchFn, id);
          return info === null ? null : toMeta(info);
        }
        const table = await tableFor('nowcoder', ctx, () => fetchNowcoderTable(ctx, scanDelay.nowcoder));
        return table.get(id) ?? null;
      }
    }
  };
}
