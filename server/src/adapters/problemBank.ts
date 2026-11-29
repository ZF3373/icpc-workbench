import type { PlatformId } from '../../../shared/src/index.ts';
import { difficultyFields, parseNowcoderScore, toCfRating, type DifficultyScale } from '../../../shared/src/difficulty.ts';
import { fetchWithChallenge } from './luogu.ts';
import { ptaProblemUrl } from './pta.ts';
import { parseJisuankeProblemTags } from './jisuanke.ts';
import { asHttpClient, sleep, type HttpInit } from './http.ts';

export { parseJisuankeProblemTags };

/** 洛谷题库类型：P 常规题 / B 入门与面试 / CF、AT 为镜像题 / SP、UVA 为外站题 */
export type LuoguProblemType = 'P' | 'B' | 'CF' | 'AT' | 'SP' | 'UVA';

/** 题库题目（无提交记录，仅供扩充待选池） */
export interface BankProblem {
  platform: PlatformId;
  problemKey: string;
  title: string;
  /** CF rating 统一标尺（未知一律 null，不产出猜测值） */
  difficulty: number | null;
  /** 平台原生难度原文（未知为 null；平台改档后可据此按新标度重算） */
  nativeDifficulty: string | null;
  /** 原生难度所属标度（见 shared/src/difficulty.ts 的 DifficultyScale） */
  difficultyScale: DifficultyScale | null;
  url: string;
  tags: string[];
}

/**
 * `difficultyFields` 的题库包装：题库行的三个难度字段都是必填（未知 = null）。
 * 映射表只此一份（shared/src/difficulty.ts），这里不做任何本地换算。
 */
function bankDifficulty(
  platform: PlatformId,
  raw: unknown,
): { difficulty: number | null; nativeDifficulty: string | null; difficultyScale: DifficultyScale } {
  const f = difficultyFields(platform, raw);
  return {
    difficulty: f.difficulty ?? null,
    nativeDifficulty: f.nativeDifficulty ?? null,
    difficultyScale: f.difficultyScale,
  };
}

export interface BankFetchOptions {
  /** 洛谷难度下限（1-8 官方分级；默认 3=普及/提高-，过滤纯水题） */
  luoguMinDifficulty?: number;
  /** 洛谷题库类型（默认 `['P']`；镜像题用 'CF' / 'AT'） */
  luoguTypes?: LuoguProblemType[];
  /** 每平台最大拉取题数（默认 2000；洛谷约 40 页、牛客约 40 页） */
  max?: number;
  /**
   * 用洛谷 AT 镜像题补 AtCoder 算法标签（默认 false）。
   * 洛谷 AT 镜像题号只有一部分能对应 kenkoooo 题号（`AT_abc300_a` → `abc300_a`；
   * `AT1202Contest_a` 这类洛谷自定义比赛号无对应），故默认关闭并在结果里如实上报命中计数。
   */
  atcoderTagsFromLuogu?: boolean;
  /**
   * 目标题号集合：**全部命中后立即停止翻页**（回填场景用 —— 只为库里几百道缺难度的题扫完整表
   * 是纯浪费；实测牛客全表 200 页/2 分钟，而目标往往在前几页就齐了）。
   * 不传 = 保持原有行为（按 `max` / 页数上限拉完）。
   */
  wantKeys?: ReadonlySet<string>;
  /**
   * 覆盖该平台的**页间**间隔（毫秒）。缺省用各平台自带的保守值。
   *
   * 存在意义：页间 sleep 是「不走全局按域名节流层时的最后一道防线」。
   * 回填链路会把这里抬到 `HOST_MIN_INTERVAL_MS` 的安全下限（见 difficultyBackfill），
   * 保证即使某条路径没挂节流层（脚本 / 单测 / 未来重构遗漏）也不会打出风控级频率；
   * 线上因为「节流间隔是下限而非叠加」（取较大者），抬到同值**不会额外变慢**。
   */
  pageDelayMs?: number;
  /** 进度回调（每完成一页触发） */
  onProgress?: (fetched: { platform: PlatformId; count: number; total: number | null }) => void;
  /**
   * 增量拉取游标（仅 docId 升序、新题追加在尾部的平台支持，如 DashOJ/Hydro）。
   * 传入则只抓「docId 大于 cursor.maxDocId」的尾部新题，已有题不重复下载/重写；
   * 不传 = 全量扫描。拉取结果里的 `cursor` 为本次后的最新游标，供调用方持久化用于下次增量。
   */
  incrementalFrom?: BankCursor;
}

/** 增量游标：docId 升序追加的平台记录「上次已入库的最高 docId」与「当时的题库总数」 */
export interface BankCursor {
  maxDocId: number;
  pcount: number;
}

/**
 * `wantKeys` 早停判定器：每命中一个目标题号即从待命中移除，全部命中后 `hit` 返回 true。
 * 不传 `wantKeys`（或为空集）时 `hit` 恒 false、`minRemainingId` 恒 null
 * —— 不改变「按 max/页数上限拉完」的既有语义。
 *
 * `minRemainingId`（2026-09-28 加）是给**按 id 排序**的平台（牛客）用的精确收尾判据：
 * 只靠「全部命中」不够 —— 目标里只要有一个题号根本不在表里，扫描就会次次翻满上限
 * （本库实测：牛客整表是**降序**，200 页只覆盖到题号 ≥51006，而目标里有 16593 这类小题号
 * → 每轮白扫 200 页 ≈ 10 分钟）。既然顺序已知，「本页最小 id 已低于剩余目标最小 id」就是
 * 「后面不可能再有目标」的定论，可以立即收工。
 */
function makeWantedTracker(wantKeys?: ReadonlySet<string>): {
  hit: (key: string) => boolean;
  minRemainingId: () => number | null;
} {
  const remaining = new Set(wantKeys ?? []);
  return {
    hit: (key: string) => remaining.delete(key) && remaining.size === 0,
    minRemainingId: () => {
      let min: number | null = null;
      for (const k of remaining) {
        const n = Number(k);
        if (Number.isFinite(n) && (min === null || n < min)) min = n;
      }
      return min;
    },
  };
}

export interface BankFetchResult {
  platform: PlatformId;
  problems: BankProblem[];
  /** 服务端报告的题目总数（洛谷 count / 牛客「共 N 条」；解析失败为 null） */
  total: number | null;
  /** AtCoder 标签桥统计（仅在 atcoderTagsFromLuogu 开启时给出） */
  tagScanned?: number;
  tagMatched?: number;
  tagWithTags?: number;
  tagSkipped?: number;
  /** 本次拉取后的最新增量游标（docId 升序平台产出；调用方持久化后下次传回 incrementalFrom） */
  cursor?: BankCursor;
}

const LUOGU_API = 'https://www.luogu.com.cn';
const NOWCODER_API = 'https://ac.nowcoder.com';
const CODEFORCES_API = 'https://codeforces.com/api';
const KENKOOOO_API = 'https://kenkoooo.com/atcoder';
const DAIMAYUAN_BASE = 'https://bs.daimayuan.top';
const DASHOJ_BASE = 'https://dashoj.com';
const SHUMENG_BASE = 'https://oj.shumeng.tech';
const LUOGU_PER_PAGE = 50;
const NOWCODER_PER_PAGE = 50;
const DAIMAYUAN_PER_PAGE = 100;
const DASHOJ_PER_PAGE = 50; // DashOJ /p 实测每页 50 条（ppcount=41 / pcount=2034，2026-10-22）
const SHUMENG_PER_PAGE = 50; // 曙梦 OJ /p 实测每页 50 条（ppcount=9 / pcount=450，2026-11-29）

// ---------- 洛谷 ----------

interface LuoguListProblem {
  pid?: string;
  name?: string;
  difficulty?: number;
  /** Lentille 接口返回 tag id 数组，需经 /_lfe/tags 字典转名称 */
  tags?: number[];
}

/**
 * 洛谷公开题库（无需登录）：
 * GET /problem/list?page={n}&type=P&difficulty={d}
 * 请求头 x-lentille-request: content-only；C3VK 挑战由 fetchWithChallenge 自动处理。
 * difficulty 参数支持「最小难度」语义（如 difficulty=4 → 普及+/提高 及以上），
 * 服务端按难度升序返回，翻页至难度超限或页空终止。
 */
export async function fetchLuoguBank(
  fetchFn: HttpInit,
  opts: BankFetchOptions = {},
): Promise<BankFetchResult> {
  const max = opts.max ?? 2000;
  const minDiff = clamp(opts.luoguMinDifficulty ?? 3, 1, 8);
  const types = opts.luoguTypes && opts.luoguTypes.length > 0 ? opts.luoguTypes : (['P'] as LuoguProblemType[]);
  const problems: BankProblem[] = [];
  const tagDict = await fetchLuoguTagDict(fetchFn);
  let total: number | null = null;

  // 多类型：逐类型翻到空页/难度越界为止（每类型各自按难度升序返回）
  outer: for (const type of types) {
    for (let page = 1; page <= 200; page += 1) {
      const url = `${LUOGU_API}/problem/list?page=${page}&type=${type}&difficulty=${minDiff}`;
      const res = await fetchWithChallenge(asHttpClient(fetchFn), url, '', undefined, {
        'x-lentille-request': 'content-only',
        Accept: 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        Referer: `${LUOGU_API}/problem/list`,
      });
      if (!res.ok) {
        throw new Error(`洛谷题库接口 HTTP ${res.status}，请稍后重试`);
      }
      const text = await res.text();
      if (!text.trim().startsWith('{')) {
        throw new Error('洛谷题库接口返回非 JSON（触发风控或接口变化），请稍后重试');
      }
      const data = JSON.parse(text) as {
        status?: number;
        data?: {
          problems?: {
            count?: number;
            perPage?: number;
            result?: LuoguListProblem[];
          };
        };
      };
      const list = data.data?.problems;
      if (!list || !Array.isArray(list.result)) {
        throw new Error('洛谷题库接口响应结构异常，请稍后重试');
      }
      // 多类型时 total 为各类型服务端总数之和（单类型即该类型的 count）
      if (typeof list.count === 'number' && page === 1) total = (total ?? 0) + list.count;
      if (list.result.length === 0) break;

      for (const p of list.result) {
        if (typeof p.pid !== 'string' || !p.pid) continue;
        problems.push({
          platform: 'luogu',
          problemKey: p.pid,
          title: p.name ?? p.pid,
          // difficulty=0 = 洛谷「暂无评定」（注意与列表接口 difficulty 参数的「最小难度」语义不同，
          // 后者由 luoguMinDifficulty 表达）→ 未知难度一律 null，不产出 difficulty 键
          ...bankDifficulty('luogu', p.difficulty),
          url: `https://www.luogu.com.cn/problem/${p.pid}`,
          tags: (p.tags ?? [])
            .map((id) => tagDict.get(id))
            .filter((t): t is string => typeof t === 'string'),
        });
      }
      opts.onProgress?.({ platform: 'luogu', count: problems.length, total });
      if (problems.length >= max) break outer;
      if (list.result.length < (list.perPage ?? LUOGU_PER_PAGE)) break;
      await sleep(400); // 洛谷限速：页间间隔
    }
  }
  return { platform: 'luogu', problems: problems.slice(0, max), total };
}

/** 洛谷 tag id → 名称字典（/_lfe/tags，匿名可访问；失败降级为空字典，仅丢失标签） */
async function fetchLuoguTagDict(fetchFn: HttpInit): Promise<Map<number, string>> {
  const dict = new Map<number, string>();
  try {
    const res = await fetchWithChallenge(asHttpClient(fetchFn), `${LUOGU_API}/_lfe/tags`, '', undefined, {
      Accept: 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      Referer: `${LUOGU_API}/`,
    });
    if (res.ok) {
      const d = (await res.json()) as { tags?: Array<{ id: number; name: string }> };
      for (const t of d.tags ?? []) dict.set(t.id, t.name);
    }
  } catch {
    // 字典拉取失败不阻断题库同步（题目照常入库，仅无标签）
  }
  return dict;
}

// ---------- 牛客 ----------

interface NcBankRow {
  problemId: string;
  title: string;
  /** CF rating 统一标尺（由原生难度分映射而来；未知为 null） */
  difficulty: number | null;
  /** 站点难度分原文（映射前；未知为 null） */
  nativeScore: number | null;
  tags: string[];
}

/**
 * 牛客公开题库页（无需登录）：GET /acm/problem/list?page={n}
 * 表格行 <tr data-problemId="...">：列依次为 NC 题号 / 标题（+算法标签）/ 难度分 / 通过数 / 收藏。
 * 难度分为 CF 风格分值（如 700 / 1100 / 1500），经统一标尺映射（[800,3500] 钳位）。
 * 页面无服务端难度筛选（前端 JS 过滤）。
 *
 * **`orderById=true` 是按题号降序**（2026-09-28 实测：第 1 页 324421→321126、
 * 第 200 页 51069→51006，站点报告共 14767 条）—— 这一点被用于精确早停，见下方注释。
 */
export async function fetchNowcoderBank(
  fetchFn: HttpInit,
  opts: BankFetchOptions = {},
): Promise<BankFetchResult> {
  const max = opts.max ?? 2000;
  const problems: BankProblem[] = [];
  const seen = new Set<string>();
  const wanted = makeWantedTracker(opts.wantKeys);
  let total: number | null = null;
  let wantedDone = false;

  // 上限每轮重算：`共 N 条` 要到第 1 页才拿得到
  for (let page = 1; page <= nowcoderPageCap(total); page += 1) {
    const url = `${NOWCODER_API}/acm/problem/list?queryType=all&orderById=true&page=${page}`;
    const res = await asHttpClient(fetchFn).fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        Referer: `${NOWCODER_API}/acm/problem/list`,
      },
    });
    if (!res.ok) {
      throw new Error(`牛客题库页 HTTP ${res.status}，请稍后重试`);
    }
    const html = await res.text();
    if (total === null) {
      const m = html.match(/共\s*(\d+)\s*条/);
      if (m) total = Number(m[1]);
    }
    const rows = parseNcBankRows(html);
    if (rows.length === 0) break;
    /** 本页最小（= 最后一行，降序）题号：与「剩余目标的最小题号」比大小即精确早停判据 */
    const rowIds = rows.map((r) => Number(r.problemId)).filter((n) => Number.isFinite(n));

    for (const row of rows) {
      const key = row.problemId;
      if (seen.has(key)) continue;
      seen.add(key);
      problems.push({
        platform: 'nowcoder',
        problemKey: key,
        title: row.title || `NC${key}`,
        difficulty: row.difficulty,
        // 原生分落原文（而不是映射后的 CF 值）：分数低于 CF 下限时钳位会丢掉站点原值
        nativeDifficulty: row.nativeScore === null ? null : String(row.nativeScore),
        difficultyScale: 'nowcoder-score',
        url: `https://ac.nowcoder.com/acm/problem/${key}`,
        tags: row.tags,
      });
      if (wanted.hit(key)) {
        wantedDone = true;
        break;
      }
    }
    opts.onProgress?.({ platform: 'nowcoder', count: problems.length, total });
    if (wantedDone) break;
    // 精确早停（降序整表）：本页已经走过「剩余目标里最小的题号」→ 后面的页只会更小，
    // 那些目标根本不在可达范围内，再翻下去只是白耗请求（见 makeWantedTracker 注释）
    const minRemaining = wanted.minRemainingId();
    if (minRemaining !== null && rowIds.length > 0 && Math.min(...rowIds) < minRemaining) break;
    if (problems.length >= max) break;
    if (rows.length < NOWCODER_PER_PAGE) break;
    await sleep(opts.pageDelayMs ?? 500); // 牛客反爬较强：页间限速
  }
  return { platform: 'nowcoder', problems: problems.slice(0, max), total };
}

/** 牛客整表的翻页硬护栏：实测 1.47 万题 = 296 页，留出站点增长余量 */
const NOWCODER_MAX_PAGES = 400;
/** 没解析到「共 N 条」时的兜底上限（沿用改造前的固定值） */
const NOWCODER_DEFAULT_PAGES = 200;

/**
 * 翻页上限 ＝ 覆盖全表所需页数（按服务端报告的总条数算），带硬护栏。
 *
 * 为什么不能像原先那样固定 200 页：整表是**降序**，第 200 页只翻到题号 51006，
 * 更早的题（本库实测有 16593 / 19877 / 21984 这类小题号）永远扫不到 —— 回填每轮
 * 都白扫满 200 页（≈10 分钟），把它们记成「上游未命中」，而分页扫描没翻到**不算**定论、
 * 连负缓存都不能写（见 analysis/difficultyBackfill.ts 的 ABSENCE_IS_DEFINITIVE）。
 * 有了上面那条精确早停，放开上限并不会让常见场景变慢：目标集中在近两年的题时，
 * 一过最小目标题号就收工。
 */
function nowcoderPageCap(total: number | null): number {
  if (total === null) return NOWCODER_DEFAULT_PAGES;
  return Math.min(NOWCODER_MAX_PAGES, Math.max(1, Math.ceil(total / NOWCODER_PER_PAGE)));
}

/**
 * 牛客行内单元格文本净化：去标签、`&nbsp;` 归一、空白压缩。
 */
export function stripNcCell(raw: string): string {
  return raw.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}

/** 牛客表格行的单元格解析结果（标题 / 算法标签 / 难度分） */
export interface NcRowCells {
  /** 标题单元格文本（行内无 `class="title"` 锚点时为 ''） */
  title: string;
  tags: string[];
  /** 难度分（由共享校验器 parseNowcoderScore 裁决；未知为 null） */
  nativeScore: number | null;
}

/**
 * **唯一的**牛客行解析（题库列表页与标题搜索页两处读取方共用这一份，不得各写一套）。
 *
 * 四个必须遵守的坑：
 * 1. **先收标签、再取标题**：标签是 `class="tag-label"` 的 `<a>`，标题是 `class="title"` 的 `<a>`；
 *    若把整行文本抠一遍再 trim，标签文本会并进标题（本项目已踩过一次）。
 * 2. **难度只认「标题单元格的下一个单元格」**：标题单元格带 `colspan="2"`，行内单元格数量不固定，
 *    但难度列恒紧跟在标题单元格之后。没有标题单元格 → 难度未知（不得从 `tds[0]` 之类的位置顺延）；
 *    绝**不**向后继续扫描找数字——否则难度为空的行会取到通过数（伪造成难度）。
 *    历史缺陷：回填路径曾直接取 `tds[2]`，与题库路径的「标题锚点 + 后一格」规则不一致，
 *    行内列数一变就会把通过数当难度写库，而 backfill(3) 的优先级高于 bank(1)/sync(2)。
 * 3. **取值规则由 `parseNowcoderScore` 统一裁决**（200..4000 的纯数字整数；详见 shared/src/difficulty.ts）。
 * 4. **结构校验代替数值校验**（2026-09-27 起）：牛客真实难度分**不保证是 100 的倍数**
 *    （老题实测 1049 / 623 / 726 / 876 / 972），所以不能再靠「整百」当防串列的护栏。
 *    改为校验**列结构**：难度单元格之外必须同时存在通过人数单元格与操作锚点
 *    （`class="js-collect-question"`，恒为最后一格），且难度文本 ≠ 通过人数文本。
 *    列结构一旦变化（例如难度列被移除、整行错位）→ 难度记 unknown，宁可未知、不可臆造。
 *    注入样式与真实行的取证见 shared/src/difficulty.ts 的 `parseNowcoderScore` 注释。
 */
export function parseNcRowCells(cell: string): NcRowCells {
  const tds = [...cell.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((x) => x[1]);
  const tags = [...cell.matchAll(/class="tag-label[^"]*"[^>]*>([\s\S]*?)<\/a>/g)]
    .map((t) => stripNcCell(t[1]))
    .filter(Boolean);
  const title = stripNcCell(/class="title"[^>]*>([\s\S]*?)<\/a>/.exec(cell)?.[1] ?? '');
  const titleIdx = tds.findIndex((t) => /class="title"/.test(t));
  // 结构校验（见 doc 第 4 条）：五列行 = 题号 / 标题+知识点 / 难度 / 通过人数 / 操作。
  // 操作锚点恒在最后一格；标题之后至少还要有难度、通过人数、操作三格。
  const opIdx = tds.findIndex((t) => /class="js-collect-question/.test(t));
  const structureOk =
    titleIdx >= 0 && opIdx === tds.length - 1 && tds.length >= 5 && titleIdx + 3 < tds.length;
  const diffText = structureOk ? stripNcCell(tds[titleIdx + 1] ?? '') : '';
  const passText = structureOk ? stripNcCell(tds[titleIdx + 2] ?? '') : '';
  const nativeScore =
    structureOk && diffText !== '' && diffText !== passText ? parseNowcoderScore(diffText) : null;
  return { title, tags, nativeScore };
}

/**
 * 解析牛客题库页表格行（`parseNcRowCells` 的行级包装）。
 * 题号行里标题与标签都为空时跳过（分页尾部可能夹带空行/模板行）。
 */
export function parseNcBankRows(html: string): NcBankRow[] {
  const rows: NcBankRow[] = [];
  const trRe = /<tr[^>]*data-problemId="(\d+)"[^>]*>([\s\S]*?)<\/tr>/g;
  let m: RegExpExecArray | null;
  while ((m = trRe.exec(html)) !== null) {
    const problemId = m[1];
    const { title, tags, nativeScore } = parseNcRowCells(m[2]);
    if (title === '' && tags.length === 0) continue;
    rows.push({
      problemId,
      title,
      difficulty: nativeScore === null ? null : toCfRating('nowcoder', nativeScore),
      nativeScore,
      tags,
    });
  }
  return rows;
}

// ---------- Codeforces ----------

interface CfProblemsetProblem {
  contestId?: number;
  index?: string;
  name?: string;
  rating?: number;
  tags?: string[];
}

/**
 * Codeforces 官方公开接口 problemset.problems（匿名）：单次调用返回全量题库
 * （约 1 万题，自带 CF rating 与算法标签），无翻页、无限速压力。
 * 无 contestId 的条目（acmsguru 等）不在 /contest/{id}/problem/ 链接体系内，跳过。
 */
export async function fetchCodeforcesBank(
  fetchFn: HttpInit,
  opts: BankFetchOptions = {},
): Promise<BankFetchResult> {
  const max = opts.max ?? 20000;
  const res = await asHttpClient(fetchFn).fetch(`${CODEFORCES_API}/problemset.problems`, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      Accept: 'application/json',
    },
  }, { timeoutMs: 30000 }); // 单次返回约 1 万题的全量题库，放宽超时
  if (!res.ok) {
    throw new Error(`Codeforces 题库接口 HTTP ${res.status}，请稍后重试`);
  }
  const data = JSON.parse(await res.text()) as {
    status?: string;
    comment?: string;
    result?: { problems?: CfProblemsetProblem[] };
  };
  const list = data.result?.problems;
  if (data.status !== 'OK' || !Array.isArray(list)) {
    throw new Error(`Codeforces 题库接口响应异常${data.comment ? `：${data.comment}` : ''}`);
  }
  const problems: BankProblem[] = [];
  for (const p of list) {
    if (typeof p.contestId !== 'number' || typeof p.index !== 'string' || !p.index) continue;
    problems.push({
      platform: 'codeforces',
      problemKey: `${p.contestId}${p.index}`.toUpperCase(),
      title: p.name ?? `${p.contestId}${p.index}`,
      // CF rating 本身就是统一标尺：原生原文 = rating 原文，标度 cf-rating（钳位由 shared 负责）
      ...bankDifficulty('codeforces', p.rating ?? null),
      url: `https://codeforces.com/contest/${p.contestId}/problem/${p.index}`,
      tags: Array.isArray(p.tags) ? p.tags : [],
    });
    if (problems.length >= max) break;
  }
  return { platform: 'codeforces', problems, total: list.length };
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Math.floor(n)));
}

// ---------- 力扣（leetcode.cn） ----------

interface LcBankQuestion {
  frontendQuestionId?: string;
  title?: string;
  titleCn?: string;
  titleSlug?: string;
  difficulty?: string;
  paidOnly?: boolean;
  topicTags?: Array<{ name?: string; nameTranslated?: string }>;
}

const LEETCODE_GRAPHQL = 'https://leetcode.cn/graphql';
export const LEETCODE_BANK_PAGE = 100;

/**
 * 力扣题库列表查询（`problemsetQuestionList`）。
 * 该节点支持 `titleCn` 与 `topicTags.nameTranslated`（中文标签）；
 * 逐题的 `question(titleSlug)` 节点**不支持**这两个字段（实测 GraphQL 400 Cannot query field），
 * 因此题库拉取与元数据回填都走本查询分页扫描（全库约 45 次请求）。
 */
export const LEETCODE_BANK_QUERY = `query problemsetQuestionList($limit: Int, $skip: Int) {
  problemsetQuestionList(limit: $limit, skip: $skip) {
    total
    questions { frontendQuestionId title titleCn titleSlug difficulty paidOnly topicTags { name nameTranslated } }
  }
}`;

/**
 * 力扣公开题库（匿名可访问）：POST /graphql problemsetQuestionList 分页翻取
 * （约 3300+ 题，每页 100）。题目标识用 slug（与提交同步的 problemKey 一致），
 * 中文标题优先，三级难度映射为 CF rating 标尺，算法标签英文转小写
 * （TAG_ALIAS_TO_CANONICAL 负责归并到中文知识点）。付费题（paidOnly）跳过。
 */
export async function fetchLeetcodeBank(
  fetchFn: HttpInit,
  opts: BankFetchOptions = {},
): Promise<BankFetchResult> {
  const max = opts.max ?? 2000;
  const problems: BankProblem[] = [];
  let total: number | null = null;

  for (let skip = 0; skip < 10000; skip += LEETCODE_BANK_PAGE) {
    const res = await asHttpClient(fetchFn).fetch(LEETCODE_GRAPHQL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Referer: 'https://leetcode.cn/problemset/',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
      body: JSON.stringify({
        query: LEETCODE_BANK_QUERY,
        variables: { limit: LEETCODE_BANK_PAGE, skip },
      }),
    }, { timeoutMs: 30000 });
    if (!res.ok) {
      throw new Error(`力扣题库接口 HTTP ${res.status}，请稍后重试`);
    }
    const body = (await res.json()) as {
      data?: { problemsetQuestionList?: { total?: number; questions?: LcBankQuestion[] } };
      errors?: Array<{ message?: string }>;
    };
    const list = body.data?.problemsetQuestionList;
    if (body.errors?.length || !Array.isArray(list?.questions)) {
      throw new Error(`力扣题库接口响应异常${body.errors?.[0]?.message ? `：${body.errors[0].message}` : ''}，请稍后重试`);
    }
    if (typeof list?.total === 'number') total = list.total;
    if (list.questions.length === 0) break;

    for (const q of list.questions) {
      if (!q.titleSlug || q.paidOnly) continue;
      problems.push({
        platform: 'leetcode',
        problemKey: q.titleSlug.toLowerCase(),
        title: q.titleCn || q.title || q.titleSlug,
        ...bankDifficulty('leetcode', q.difficulty),
        url: `https://leetcode.cn/problems/${q.titleSlug.toLowerCase()}/`,
        // 中文标签优先（直接命中知识体系）；英文名转小写以便同义词归并（binary search → 二分查找）
        tags: (q.topicTags ?? [])
          .map((t) => (t.nameTranslated || t.name || '').trim().toLowerCase())
          .filter(Boolean),
      });
    }
    opts.onProgress?.({ platform: 'leetcode', count: problems.length, total });
    if (problems.length >= max) break;
    if (list.questions.length < LEETCODE_BANK_PAGE) break;
    await sleep(400); // 页间限速
  }
  return { platform: 'leetcode', problems: problems.slice(0, max), total };
}

// ---------- AtCoder（kenkoooo 社区 API） ----------

interface KenkoooProblem {
  id: string;
  contest_id: string;
  problem_index?: string;
  name?: string;
  title?: string;
}

interface KenkoooModel {
  difficulty?: number | null;
  is_experimental?: boolean;
}

/**
 * AtCoder 公开题库：使用社区维护的 kenkoooo/AtCoderProblems 资源接口（匿名可访问）。
 * - GET /resources/problems.json：全量题目列表（约 4000+ 题，含 id / contest_id / title）
 * - GET /resources/problem-models.json：题目难度模型（difficulty 为 AtCoder 预估难度 θ，约 -1000~4000+）
 * 两次单次调用即可拿全量，无翻页；kenkoooo 要求请求间隔 >= 1s，两次调用间 sleep。
 * difficulty 走 shared 的 θ→CF 分段锚点映射（与同步路径同源：此前题库路径自行把 θ<800 钳到 800，
 * 同一道 abc-A 在题库得到 800、在同步得到 922，两处不一致）。
 */
export async function fetchAtcoderBank(
  fetchFn: HttpInit,
  opts: BankFetchOptions = {},
): Promise<BankFetchResult> {
  const max = opts.max ?? 5000;
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    Accept: 'application/json',
  };

  // kenkoooo 要求请求间隔 >= 1s：顺序请求 + sleep，不并发（原 Promise.all 违反间隔要求）
  // 两份资源都是全量快照（problems 数千条 / models 上万条），放宽超时到 30s
  const probRes = await asHttpClient(fetchFn).fetch(`${KENKOOOO_API}/resources/problems.json`, {
    headers,
  }, { timeoutMs: 30000 });
  await sleep(1000);
  const modelRes = await asHttpClient(fetchFn).fetch(`${KENKOOOO_API}/resources/problem-models.json`, {
    headers,
  }, { timeoutMs: 30000 });
  if (!probRes.ok) {
    throw new Error(`AtCoder 题库接口 HTTP ${probRes.status}，请稍后重试`);
  }
  if (!modelRes.ok) {
    throw new Error(`AtCoder 难度模型接口 HTTP ${modelRes.status}，请稍后重试`);
  }
  const probList = (await probRes.json()) as KenkoooProblem[];
  const modelMap = (await modelRes.json()) as Record<string, KenkoooModel>;
  if (!Array.isArray(probList)) {
    throw new Error('AtCoder 题库接口响应结构异常，请稍后重试');
  }

  // 标签桥（可选）：先按 kenkoooo 题号集合建洛谷 AT 镜像标签映射，再逐题取标签
  let tagMap = new Map<string, string[]>();
  let tagStats: { scanned: number; matched: number; withTags: number; skipped: number } | null = null;
  if (opts.atcoderTagsFromLuogu === true) {
    const knownIds = new Set(
      probList
        .filter((p) => typeof p.id === 'string' && p.id !== '')
        .map((p) => p.id),
    );
    const bridge = await luoguAtcoderTagMap(fetchFn, { knownIds, onProgress: opts.onProgress });
    tagMap = bridge.map;
    tagStats = {
      scanned: bridge.scanned,
      matched: bridge.matched,
      withTags: bridge.withTags,
      skipped: bridge.skipped,
    };
  }

  const problems: BankProblem[] = [];
  for (const p of probList) {
    if (typeof p.id !== 'string' || !p.id || typeof p.contest_id !== 'string' || !p.contest_id) continue;
    const model = modelMap[p.id];
    // θ 原文透传给 shared（nativeDifficulty 保留原文，平台改档后可按标度重算）
    const rawTheta =
      model && typeof model.difficulty === 'number' && Number.isFinite(model.difficulty)
        ? model.difficulty
        : null;
    problems.push({
      platform: 'atcoder',
      problemKey: p.id,
      title: p.title || p.name || p.id,
      ...bankDifficulty('atcoder', rawTheta),
      url: `https://atcoder.jp/contests/${p.contest_id}/tasks/${p.id}`,
      tags: tagMap.get(p.id) ?? [],
    });
    if (problems.length >= max) break;
  }
  return {
    platform: 'atcoder',
    problems,
    total: probList.length,
    ...(tagStats
      ? {
          tagScanned: tagStats.scanned,
          tagMatched: tagStats.matched,
          tagWithTags: tagStats.withTags,
          tagSkipped: tagStats.skipped,
        }
      : {}),
  };
}

/**
 * 用洛谷 AT 镜像题补 AtCoder 算法标签（默认关闭，见 BankFetchOptions.atcoderTagsFromLuogu）。
 * 洛谷 pid `AT_abc300_a` → kenkoooo 题号 `abc300_a`；洛谷自定义比赛号（如 `AT1202Contest_a`）
 * 无对应题号 → 计入 skipped。**覆盖率有限**：实测 250 行样本中 139 行命中 kenkoooo，
 * 其中仅 68 行真的带洛谷标签 —— 调用方据此如实展示，不得宣称「全覆盖」。
 */
async function luoguAtcoderTagMap(
  fetchFn: HttpInit,
  opts: {
    /** kenkoooo 题号集合（判定镜像题号是否真的有对应题） */
    knownIds: ReadonlySet<string>;
    maxPages?: number;
    onProgress?: BankFetchOptions['onProgress'];
  },
): Promise<{
  map: Map<string, string[]>;
  scanned: number;
  matched: number;
  withTags: number;
  skipped: number;
}> {
  const map = new Map<string, string[]>();
  const tagDict = await fetchLuoguTagDict(fetchFn);
  const maxPages = opts.maxPages ?? 60;
  let scanned = 0;
  let matched = 0;
  let withTags = 0;
  let skipped = 0;
  for (let page = 1; page <= maxPages; page += 1) {
    const res = await fetchWithChallenge(asHttpClient(fetchFn), `${LUOGU_API}/problem/list?page=${page}&type=AT`, '', undefined, {
      'x-lentille-request': 'content-only',
      Accept: 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      Referer: `${LUOGU_API}/problem/list`,
    });
    if (!res.ok) break;
    const text = await res.text();
    if (!text.trim().startsWith('{')) break;
    const list =
      (JSON.parse(text) as { data?: { problems?: { result?: LuoguListProblem[] } } }).data?.problems?.result ?? [];
    if (list.length === 0) break;
    for (const p of list) {
      scanned += 1;
      const pid = typeof p.pid === 'string' ? p.pid : '';
      if (!pid.startsWith('AT_')) {
        skipped += 1; // 洛谷自定义比赛号：无法映射为 AtCoder 题号
        continue;
      }
      const atcoderId = pid.slice(3).toLowerCase();
      if (!opts.knownIds.has(atcoderId)) {
        skipped += 1; // 有题号但 kenkoooo 里没有该题
        continue;
      }
      matched += 1;
      const tags = (p.tags ?? []).map((id) => tagDict.get(id)).filter((t): t is string => typeof t === 'string');
      if (tags.length > 0) {
        withTags += 1;
        map.set(atcoderId, tags);
      }
    }
    opts.onProgress?.({ platform: 'atcoder', count: map.size, total: null });
    await sleep(700);
  }
  return { map, scanned, matched, withTags, skipped };
}

// ---------- 代码源（bs.daimayuan.top，Hydro OJ） ----------

/** 代码源（Hydro）1-10 难度 → CF rating：映射表位于 shared/src/difficulty.ts。
 *  兼容别名：内部题库解析与既有测试依赖此名 */
export const daimayuanDifficultyToRating = (d: number): number | null => toCfRating('daimayuan', d);

// Hydro `packages/hydrooj/src/lib/difficulty.ts` 的 difficultyAlgorithm 逐字实现：
//   s = ∫_0^{nSubmit} 2·exp(−2·ln²x)/(x·√π) dx（步长 0.1，采样密度 2）
//   difficulty = max(1, round(10 − 13·s·acRate))
// 缓存在模块级：积分是单调累加的，一次进程内只需向前推进（与上游同构）。
const HYDRO_CACHE = { s: 0, y: 0, values: [0] as number[] };

function hydroLogp(x: number): number {
  return (2 * Math.exp(-2 * (Math.log(x) ** 2))) / x / 2.506628274631;
}

function hydroIntegrate(y: number): number {
  let lastY = HYDRO_CACHE.y;
  if (y <= lastY) return HYDRO_CACHE.values[y] ?? 0;
  let s = HYDRO_CACHE.s;
  let x0 = (lastY / 2) * 0.1;
  while (y > lastY) {
    x0 += 0.1;
    s += hydroLogp(x0) * 0.1;
    for (let i = 1; i <= 2; i += 1) HYDRO_CACHE.values.push(s);
    lastY += 2;
  }
  HYDRO_CACHE.y = lastY;
  HYDRO_CACHE.s = s;
  return HYDRO_CACHE.values[y] ?? s;
}

/**
 * 代码源题库难度（Hydro 1-10 档）：站点手工设定值优先，否则按 Hydro 算法本地复算；
 * 无提交统计（nSubmit ≤ 0）→ null（**未知就是未知**，不猜档位）。
 * 实测 7 条站点样本（nSubmit/nAccept/JSON 原值 → 页面显示值）见 test/problem-bank.test.ts。
 */
export function hydroDifficulty(nSubmit: number, nAccept: number, stored?: number | null): number | null {
  if (typeof stored === 'number' && Number.isFinite(stored) && stored > 0) return Math.round(stored);
  if (!Number.isFinite(nSubmit) || nSubmit <= 0) return null;
  const acRate = Math.max(0, Math.min(1, nAccept / nSubmit));
  return Math.max(1, Math.round(10 - 13 * hydroIntegrate(Math.floor(nSubmit)) * acRate));
}

interface DmyPdoc {
  docId?: number;
  /** 站点对外题号（Hydro 新版本的语义 pid：AAA1000 / thu1001）；老数据可能只有 docId */
  pid?: string;
  title?: string;
  tag?: string[];
  nSubmit?: number;
  nAccept?: number;
  difficulty?: number;
}

/**
 * 代码源公开题库（Hydro，无需登录）：GET /p?page={n} + `Accept: application/json`。
 * 响应 `{ pcount, ppcount, pdocs }`：pcount = 题目总数、ppcount = 总页数、pdocs = 本页题（实测每页 100）。
 * 难度取 `pdoc.difficulty`（站点手工值，0 = 未设定）优先，否则用 nSubmit/nAccept 按 Hydro
 * difficultyAlgorithm 本地复算（见 hydroDifficulty）；标签取 `pdoc.tag`（中文知识点）。
 * 不再解析 HTML：页面表格就是同一份 pdoc 的模板渲染，JSON 少一次抠标签的误伤风险。
 */
export async function fetchDaimayuanBank(
  fetchFn: HttpInit,
  opts: BankFetchOptions = {},
): Promise<BankFetchResult> {
  const max = opts.max ?? 2000;
  const problems: BankProblem[] = [];
  const seen = new Set<string>();
  const wanted = makeWantedTracker(opts.wantKeys);
  let total: number | null = null;
  let wantedDone = false;

  for (let page = 1; page <= 50; page += 1) {
    const url = `${DAIMAYUAN_BASE}/p?page=${page}`;
    const res = await asHttpClient(fetchFn).fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        Accept: 'application/json',
        Referer: `${DAIMAYUAN_BASE}/p`,
      },
    });
    if (!res.ok) {
      throw new Error(`代码源题库接口 HTTP ${res.status}，请稍后重试`);
    }
    const body = (await res.json().catch(() => null)) as
      | { pcount?: number; ppcount?: number; pdocs?: DmyPdoc[] }
      | null;
    if (body === null) throw new Error('代码源题库接口返回非 JSON（接口变化），请稍后重试');
    const list = Array.isArray(body.pdocs) ? body.pdocs : [];
    if (total === null && typeof body.pcount === 'number') total = body.pcount;
    if (list.length === 0) break;

    for (const p of list) {
      const key = typeof p.docId === 'number' ? String(p.docId) : '';
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const level = hydroDifficulty(p.nSubmit ?? 0, p.nAccept ?? 0, p.difficulty ?? null);
      problems.push({
        platform: 'daimayuan',
        problemKey: key,
        title: (p.title ?? '').trim() || key,
        // 1-10 档经 shared 表映射为 CF rating（未知 = null）
        ...bankDifficulty('daimayuan', level),
        url: `${DAIMAYUAN_BASE}/p/${key}`,
        tags: Array.isArray(p.tag) ? p.tag.map((t) => String(t).trim()).filter(Boolean) : [],
      });
      if (wanted.hit(key)) {
        wantedDone = true;
        break;
      }
      if (problems.length >= max) break;
    }
    opts.onProgress?.({ platform: 'daimayuan', count: problems.length, total });
    if (wantedDone) break;
    if (problems.length >= max) break;
    if (typeof body.ppcount === 'number' && page >= body.ppcount) break;
    if (list.length < DAIMAYUAN_PER_PAGE) break;
    await sleep(opts.pageDelayMs ?? 400); // 页间限速
  }
  return { platform: 'daimayuan', problems: problems.slice(0, max), total };
}

/**
 * Hydro 系（DashOJ / 曙梦 OJ / 代码源）公开题库的通用分页拉取器。
 *
 * 站点结构一致：GET /p?page={n} + `Accept: application/json` → `{ pcount, ppcount, pdocs }`。
 * 难度取 `pdoc.difficulty`（站点手工值，0 = 未设定）优先，否则用 nSubmit/nAccept 按 Hydro
 * difficultyAlgorithm 本地复算（见 hydroDifficulty）；标签取 `pdoc.tag`。
 * 各站差异只有基址、每页条数与**题号口径**，用 HydroBankConfig 注入。
 *
 * **增量拉取**（opts.incrementalFrom）：Hydro 题目按 docId 升序、新题只追加在尾部，故
 * 传入上次游标后只需扫尾部若干页即可拿到新增题，已有题不重复下载/重写：
 * - 先取第 1 页（拿 pcount/ppcount）+ 最后一页（拿当前最高 docId），共 2 次请求即可判定有无新增；
 * - 尾部最高 docId 与总数都没涨 → 直接返回空（无新增）；
 * - 有新增 → 按「总数差值」估算尾部页数（ceil(delta/50)+1，含边界冗余）只扫那几页，且只收集
 *   docId 严格大于游标的题；
 * - 总数下降（站点删题，结构变化）或缺 ppcount（无法定位尾页）→ 全量重扫兜底。
 * 返回的 `cursor` 为本次后的最新 (maxDocId, pcount)，供调用方持久化。不传 incrementalFrom = 全量扫描。
 */
interface HydroBankConfig {
  base: string;
  platform: PlatformId;
  perPage: number;
  /** 全量模式缺省上限（站点题量差异大，由调用方按实测给） */
  defaultMax: number;
  /** 面向用户的站点名（错误提示用） */
  label: string;
  /** docId → 落库题号：DashOJ 直接用 docId，曙梦 OJ 用站点语义 pid */
  keyOf: (p: DmyPdoc, docId: number) => string;
}

async function fetchHydroBank(
  fetchFn: HttpInit,
  cfg: HydroBankConfig,
  opts: BankFetchOptions = {},
): Promise<BankFetchResult> {
  const PAGE = cfg.perPage;
  const max = opts.max ?? cfg.defaultMax;
  const problems: BankProblem[] = [];
  const seen = new Set<string>();
  const wanted = makeWantedTracker(opts.wantKeys);

  const http = asHttpClient(fetchFn);
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    Accept: 'application/json',
    Referer: `${cfg.base}/p`,
  };
  type PageBody = { pcount?: number; ppcount?: number; pdocs?: DmyPdoc[] };
  const getPage = async (page: number): Promise<PageBody> => {
    const res = await http.fetch(`${cfg.base}/p?page=${page}`, { headers });
    if (!res.ok) throw new Error(`${cfg.label}题库接口 HTTP ${res.status}，请稍后重试`);
    const body = (await res.json().catch(() => null)) as PageBody | null;
    if (body === null) throw new Error(`${cfg.label}题库接口返回非 JSON（接口变化），请稍后重试`);
    return body;
  };
  const docsOf = (b: PageBody): DmyPdoc[] => (Array.isArray(b.pdocs) ? b.pdocs : []);
  const maxDocIdOf = (docs: DmyPdoc[]): number =>
    docs.reduce((m, p) => (typeof p.docId === 'number' && p.docId > m ? p.docId : m), 0);

  // 第 1 页：拿 pcount / ppcount（增量与全量都需要）
  const first = await getPage(1);
  const pcount = typeof first.pcount === 'number' ? first.pcount : null;
  const ppcount = typeof first.ppcount === 'number' && first.ppcount > 0 ? first.ppcount : null;
  const lastPageNo = ppcount ?? 400; // 无 ppcount 时用硬上限兜底（空页/短页会提前终止）

  const cursorIn = opts.incrementalFrom;
  let startPage = 1;
  let onlyAbove = 0; // >0 时只收集 docId 严格大于它的题（增量尾部去重叠）
  let curMaxDocId = maxDocIdOf(docsOf(first));

  // 增量判定：需要游标 + 能定位尾页（ppcount）；否则退回全量扫描
  if (cursorIn && cursorIn.maxDocId > 0 && ppcount !== null) {
    const lastBody = lastPageNo > 1 ? await getPage(lastPageNo) : first;
    const siteMaxDocId = maxDocIdOf(docsOf(lastBody));
    const sitePcount = pcount ?? cursorIn.pcount;
    curMaxDocId = Math.max(curMaxDocId, siteMaxDocId);
    if (sitePcount < cursorIn.pcount) {
      // 总数下降 = 站点删题、页码可能位移：全量重扫兜底
      startPage = 1;
      onlyAbove = 0;
    } else if (siteMaxDocId <= cursorIn.maxDocId && sitePcount <= cursorIn.pcount) {
      // 尾部最高 docId 与总数都没涨 → 无新增（只花了 2 次请求）
      return {
        platform: cfg.platform,
        problems: [],
        total: sitePcount,
        cursor: { maxDocId: cursorIn.maxDocId, pcount: sitePcount },
      };
    } else {
      // 尾部有新增：按总数差值估算需扫的尾部页数（+1 页覆盖边界重叠），只收 docId > 游标的题
      const delta = Math.max(sitePcount - cursorIn.pcount, 1);
      const tailPages = Math.min(lastPageNo, Math.ceil(delta / PAGE) + 1);
      startPage = Math.max(1, lastPageNo - tailPages + 1);
      onlyAbove = cursorIn.maxDocId;
    }
  }

  let wantedDone = false;
  for (let page = startPage; page <= lastPageNo; page += 1) {
    const body = page === 1 ? first : await getPage(page);
    const list = docsOf(body);
    if (list.length === 0) break;
    curMaxDocId = Math.max(curMaxDocId, maxDocIdOf(list));

    for (const p of list) {
      const docId = typeof p.docId === 'number' ? p.docId : Number.NaN;
      if (!Number.isFinite(docId)) continue;
      const key = cfg.keyOf(p, docId);
      if (!key || seen.has(key)) continue;
      // 增量：边界页与已入库区间重叠，只收比游标更新的题（跳过已知，不重复下载处理）
      if (onlyAbove > 0 && docId <= onlyAbove) continue;
      seen.add(key);
      const level = hydroDifficulty(p.nSubmit ?? 0, p.nAccept ?? 0, p.difficulty ?? null);
      problems.push({
        platform: cfg.platform,
        problemKey: key,
        title: (p.title ?? '').trim() || key,
        // 1-10 档经 shared 表映射为 CF rating（未知 = null）
        ...bankDifficulty(cfg.platform, level),
        url: `${cfg.base}/p/${encodeURIComponent(key)}`,
        tags: Array.isArray(p.tag) ? p.tag.map((t) => String(t).trim()).filter(Boolean) : [],
      });
      if (wanted.hit(key)) {
        wantedDone = true;
        break;
      }
      if (problems.length >= max) break;
    }
    opts.onProgress?.({ platform: cfg.platform, count: problems.length, total: pcount });
    if (wantedDone) break;
    if (problems.length >= max) break;
    if (ppcount !== null && page >= ppcount) break;
    if (list.length < PAGE) break;
    await sleep(opts.pageDelayMs ?? 400); // 页间限速
  }

  const cursor: BankCursor = {
    // curMaxDocId 已含「最后一页」的最高 docId（增量分支取了尾页、全量分支扫到尾页），
    // 即站点当前真实最高 docId。删题全量重扫后它会**下降**到新真值——这是正确的：
    // 若强行 max 旧游标，删掉最新题后游标会永远停在旧高位，导致此后 docId 未超过它的新题全被漏掉。
    maxDocId: curMaxDocId,
    pcount: pcount ?? cursorIn?.pcount ?? 0,
  };
  return { platform: cfg.platform, problems: problems.slice(0, max), total: pcount, cursor };
}

/** DashOJ 公开题库（Hydro）：题号口径 = docId 字符串（历史键，与既有同步/题库数据一致）。 */
export async function fetchDashojBank(
  fetchFn: HttpInit,
  opts: BankFetchOptions = {},
): Promise<BankFetchResult> {
  return fetchHydroBank(fetchFn, {
    base: DASHOJ_BASE,
    platform: 'dashoj',
    perPage: DASHOJ_PER_PAGE,
    defaultMax: 20000,
    label: 'DashOJ',
    keyOf: (_p, docId) => String(docId),
  }, opts);
}

/**
 * 曙梦 OJ 公开题库（Hydro）：题号口径 = 站点语义 pid（AAA1000 / thu1001），
 * 与同步侧从 pdict.pid 取到的键、题目页 /p/{pid} 完全一致；缺失时回退 docId。
 */
export async function fetchShumengBank(
  fetchFn: HttpInit,
  opts: BankFetchOptions = {},
): Promise<BankFetchResult> {
  return fetchHydroBank(fetchFn, {
    base: SHUMENG_BASE,
    platform: 'shumeng',
    perPage: SHUMENG_PER_PAGE,
    defaultMax: 20000,
    label: '曙梦 OJ',
    keyOf: (p, docId) => (typeof p.pid === 'string' && p.pid.trim() !== '' ? p.pid.trim() : String(docId)),
  }, opts);
}

// ---------- 计蒜客 ----------

const JISUANKE_BASE = 'https://www.jisuanke.com';

interface JisuankeListProblem {
  problemIdentifier?: string;
  title?: string;
  accept?: number;
  submit?: number;
  difficultyType?: string | number;
  passingRate?: number;
  /** 实测为标签数组（`[{ tagName, type }]`，type 为 difficulty / knowledge） */
  problemTags?: unknown;
}

/** /api/problems 单页响应体：数组或 { data / problems / result } 包裹，防御性解包 */
function unpackJisuankeProblemPage(body: unknown): JisuankeListProblem[] {
  if (Array.isArray(body)) return body as JisuankeListProblem[];
  const o = body as { data?: unknown; problems?: unknown; result?: unknown };
  for (const cand of [o.data, o.problems, o.result]) {
    if (Array.isArray(cand)) return cand as JisuankeListProblem[];
  }
  return [];
}

/**
 * 计蒜客公开题库（匿名可访问，无需 Cookie）：
 * GET /api/problems?page={n}（约 3600 题，每页 20 条；total 随首页返回）。
 * difficultyType（level1…levelN）→ 统一难度标尺；原生档位原文落 native_difficulty。
 * 题号 problemIdentifier（如 T1001）即 problemKey，题目页 /problem/{identifier}。
 * 算法标签取 `problemTags` 里的 knowledge 类（difficulty 类已由 difficultyType 表达）。
 */
export async function fetchJisuankeBank(
  fetchFn: HttpInit,
  opts: BankFetchOptions = {},
): Promise<BankFetchResult> {
  const max = opts.max ?? 2000;
  const problems: BankProblem[] = [];
  let total: number | null = null;

  for (let page = 1; page <= 200; page += 1) {
    const res = await asHttpClient(fetchFn).fetch(`${JISUANKE_BASE}/api/problems?page=${page}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        Accept: 'application/json',
        Referer: `${JISUANKE_BASE}/problems`,
      },
    });
    if (!res.ok) {
      throw new Error(`计蒜客题库接口 HTTP ${res.status}，请稍后重试`);
    }
    const body = (await res.json().catch(() => null)) as unknown;
    if (body === null) throw new Error('计蒜客题库接口返回非 JSON（接口变化），请稍后重试');
    const rows = unpackJisuankeProblemPage(body);
    // 总数：常见形态 { total } / { data: { total } }（首页即可拿到）
    if (total === null) {
      const o = body as { total?: unknown; data?: { total?: unknown } };
      const t = o.total ?? o.data?.total;
      if (typeof t === 'number') total = t;
    }
    if (rows.length === 0) break;

    for (const p of rows) {
      const key = typeof p.problemIdentifier === 'string' ? p.problemIdentifier.trim() : '';
      if (!key) continue;
      const { knowledge } = parseJisuankeProblemTags(p.problemTags);
      problems.push({
        platform: 'jisuanke',
        problemKey: key,
        title: p.title?.trim() || key,
        ...bankDifficulty('jisuanke', p.difficultyType),
        url: `${JISUANKE_BASE}/problem/${encodeURIComponent(key)}`,
        tags: knowledge,
      });
    }
    if (problems.length >= max) break;
    await sleep(300); // 页间限速
  }
  return { platform: 'jisuanke', problems: problems.slice(0, max), total };
}

// ---------- PTA（拼题A / pintia.cn） ----------

const PTA_BASE = 'https://pintia.cn';
/** 题集题目表实测单页上限 200（limit=200 返回满页；再大按 200 处理） */
const PTA_BANK_PAGE_SIZE = 200;
/** 单次拉取最多扫几套题集（站点公开题集约 23 套，留余量防空转） */
const PTA_BANK_MAX_SETS = 40;
/**
 * 单次题库拉取的**总页数上限**。
 *
 * 内层翻页原先是无界 `for (;;)`：只要站点一直返回满页就继续翻。实测公开题集共 1906 题
 * ≈ 10 页，但题集会持续新增（ZOJ 一套就 3179 题 = 16 页），且「满页判定」依赖站点
 * 如实返回 pagesize —— 一旦它开始忽略 limit 恒返回满页，循环就永不结束。
 * 60 页 ≈ 12000 题（远高于当前 4700 题的全量），同时给全局节流层一个确定的上界。
 */
const PTA_BANK_MAX_PAGES = 60;

/**
 * PTA 公开题库（匿名可读，无需 Cookie）。
 *
 * 站点没有「全站题目表」这种接口：题目永远挂在某个题集（problem set）下，因此题库拉取 =
 * 「先枚举公开题集 → 逐个题集翻 exam-problem-list」。公开题集来自
 * `GET /api/problem-sets/always-available`（2026-11 实测 23 套：PAT 甲/乙/顶级练习集、
 * 团体程序设计天梯赛练习集、浙大版 C/C++/Python/数据结构教材题目集、ZOJ 题库…，
 * 合计约 4700 题，其中 ZOJ 一套就占 3179 题）。
 *
 * 两个只有实测才知道的边界：
 * - **难度字段是 0-5 枚举，但公开题集实测恒为 0**：站点前端包体的序数表是
 *   `{0:UNLIMITED,1:BEGINNER,2:EASY,3:MEDIUM,4:DIFFICULT,5:HARD}`（不限/入门/简单/中等/较难/困难），
 *   0 = 教师未标注。2026-11 把 23 套公开题集 1906 道题全扫一遍，1906/1906 都是 0。
 *   因此照常把原值交给 `bankDifficulty('pta', ...)`（标度 `pta-level-5`）：
 *   教师自己的题集若标了 1-5 就能换算成 CF rating，0/缺失仍按未知（null），绝不把 0 当最简档。
 *   回填路径仍把 pta 登记为 NO_DIFFICULTY_SOURCE（公开题集拿不到 1-5），不会每轮重扫。
 * - **没有算法标签**：接口不下发 tag/knowledge-point（那是题集级的另一个接口，且需登录）。
 *
 * 题号口径：`{problemSetId}-{problemSetProblemId}`，与同步适配器（adapters/pta.ts）同键，
 * 因此题库行与提交行天然合并到同一道题上。
 */
export async function fetchPtaBank(
  fetchFn: HttpInit,
  opts: BankFetchOptions = {},
): Promise<BankFetchResult> {
  const max = opts.max ?? 5000;
  const http = asHttpClient(fetchFn);
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    Accept: 'application/json;charset=UTF-8',
    Referer: `${PTA_BASE}/`,
  };
  const problems: BankProblem[] = [];
  const seen = new Set<string>();
  const wanted = makeWantedTracker(opts.wantKeys);
  let wantedDone = false;

  const setsRes = await http.fetch(`${PTA_BASE}/api/problem-sets/always-available`, { headers });
  if (!setsRes.ok) throw new Error(`PTA 题集清单接口 HTTP ${setsRes.status}，请稍后重试`);
  const setsBody = (await setsRes.json().catch(() => null)) as { problemSets?: unknown } | null;
  if (setsBody === null) throw new Error('PTA 题集清单接口返回非 JSON（接口变化），请稍后重试');
  const rawSets = Array.isArray(setsBody.problemSets) ? setsBody.problemSets : [];
  const sets: Array<{ id: string; name: string }> = [];
  for (const s of rawSets) {
    if (typeof s !== 'object' || s === null) continue;
    const id = String((s as { id?: unknown }).id ?? '').trim();
    if (!/^\d+$/.test(id)) continue;
    const name = String((s as { name?: unknown }).name ?? '').trim();
    sets.push({ id, name: name || id });
  }
  if (sets.length === 0) throw new Error('PTA 未返回任何公开题集（接口变化），请稍后重试');

  let total = 0;
  /** 本次已发出的页请求数（跨题集累计，受 PTA_BANK_MAX_PAGES 封顶） */
  let pagesFetched = 0;
  for (const set of sets.slice(0, PTA_BANK_MAX_SETS)) {
    // 页预算用尽即整批收工（不只是内层 break）：否则外层会为余下每套空转一次 sleep
    if (problems.length >= max || wantedDone || pagesFetched >= PTA_BANK_MAX_PAGES) break;
    let setTotal: number | null = null;
    for (let page = 0; ; page += 1) {
      if (pagesFetched >= PTA_BANK_MAX_PAGES) break;
      pagesFetched += 1;
      const url =
        `${PTA_BASE}/api/problem-sets/${set.id}/exam-problem-list` +
        `?problem_type=PROGRAMMING&page=${page}&limit=${PTA_BANK_PAGE_SIZE}`;
      const res = await http.fetch(url, { headers });
      // 单个题集失败（如某套题集改为仅成员可见）不该让整批题库失败：跳过该集，继续下一套
      if (!res.ok) break;
      const body = (await res.json().catch(() => null)) as
        | { total?: unknown; problemSetProblems?: unknown }
        | null;
      if (body === null) break;
      const rows = Array.isArray(body.problemSetProblems) ? body.problemSetProblems : [];
      if (rows.length === 0) break;
      if (setTotal === null && typeof body.total === 'number') {
        setTotal = body.total;
        total += body.total;
      }
      for (const p of rows) {
        if (typeof p !== 'object' || p === null) continue;
        const pid = String((p as { id?: unknown }).id ?? '').trim();
        if (!/^\d+$/.test(pid)) continue;
        const key = `${set.id}-${pid}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const label = String((p as { label?: unknown }).label ?? '').trim();
        const title = String((p as { title?: unknown }).title ?? '').trim();
        // 难度原样搬运（0-5 枚举，0 = 未标注）：校验/换算只在 shared/src/difficulty.ts 一处
        const rawDifficulty = (p as { difficulty?: unknown }).difficulty;
        problems.push({
          platform: 'pta',
          problemKey: key,
          // 标题缺失时退到题号（如 1001 / L1-001）；写入层有「title != problem_key 才覆盖」的守卫
          title: title || label || key,
          ...bankDifficulty('pta', rawDifficulty), // 0/缺失 → 未知；1-5 → pta-level-5 表（见上）
          // 题目页地址只在 ptaProblemUrl 一处拼（从前端路由表实测得来），不要在这里另写一份：
          // 之前这里手写 /problem-sets/{ps}/problems/{pid}，是站点**不存在**的路径 → 打开即 404
          url: ptaProblemUrl(key),
          tags: [],
        });
        if (wanted.hit(key)) {
          wantedDone = true;
          break;
        }
        if (problems.length >= max) break;
      }
      opts.onProgress?.({ platform: 'pta', count: problems.length, total });
      if (wantedDone || problems.length >= max) break;
      if (setTotal !== null && page * PTA_BANK_PAGE_SIZE + rows.length >= setTotal) break;
      if (rows.length < PTA_BANK_PAGE_SIZE) break;
      // 页间限速：显式等待 + 全局按域名节流（pintia.cn 1500ms）取较大者生效，
      // 这里 1200ms 是「没挂节流层时」的兜底（与其余适配器同一口径）
      await sleep(opts.pageDelayMs ?? 1200);
    }
    if (!wantedDone && problems.length < max) await sleep(opts.pageDelayMs ?? 1200);
  }
  return { platform: 'pta', problems: problems.slice(0, max), total: total > 0 ? total : null };
}

