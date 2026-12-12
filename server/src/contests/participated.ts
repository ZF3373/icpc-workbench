import type { ContestInfo, ParticipatedContest, PlatformId } from '../../../shared/src/index.ts';
import { getPlatform, platformIdsWithParticipation } from '../platform/index.ts';
import type { Db } from '../db/index.ts';
import { DEFAULT_USER_ID } from '../constants.ts';
import type { AuthoritativeContest, ContestProblemRef, ParticipationSources } from './participationSources.ts';
import { renderStatementSection } from './problemStatements.ts';
import { isCfGymContestId } from './problemSetShape.ts';
import { readContestProblemSet } from './problemSetCache.ts';
import { splitCodeforcesProblemKey } from '../adapters/problemKey.ts';

/**
 * 赛后复盘：从提交记录推导「参加过的比赛」（只读，不改 schema）。
 *
 * 数据库里没有比赛实体，submissions 也不存 contest 号——比赛归属只能从
 * problemKey / url 的结构反解，各平台可用的信号不同：
 * - Codeforces：problemKey = {contestId}{index}，user.status 下发的 context
 *   （contest/virtual）是「当场参加」的精确信号；gym（contestId ≥ 100000）
 *   平台不下发 context，只有 ≥3 题、跨度 ≤ 6 小时的一次集中作答才算训练赛
 *   （平时散做 gym 题不算）。赛后的补题提交（practice）会合并进同一场，
 *   注入时按 context 区分赛时/补题。
 * - AtCoder：比赛 slug 在题目 url（atcoder.jp/contests/{slug}/…）里，与
 *   赛事日历（kenkoooo 全量历史）按比赛时间窗匹配判定参赛并取赛名——进行中
 *   的比赛题目仅注册者可见可交，窗口内提交即参赛；日历匹配不到时退化为
 *   启发式（≥3 题、提交跨度 ≤ 6 小时的集中作答）。
 * - 计蒜客：比赛题 problemKey 形如 {contestId}-{problemId}，同步本就按
 *   「参加过的比赛」逐场拉取，命中即参赛。
 * - QOJ：同样的比赛题键只表示题目归属，赛后补题也会带比赛号；仅凭题键
 *   或集中提交不能证明参赛。需要平台参赛记录，或官方赛程窗口内的提交；
 *   当前 QOJ 同步源不提供参赛记录，缺少官方赛程时不自动推断。
 * - 洛谷：比赛题在题库转正前题号为 T 前缀（练习题为 P 等），只有窗口内
 *   ≥2 道不同 T 号题有提交才算参赛——纯时间窗匹配会把「比赛进行时的
 *   日常练习」误判成参赛。
 * 牛客以平台参赛记录入列，提交须与官方题单成员匹配；代码源 / LeetCode 暂不推导。
 */

/**
 * 支持推导「参加过的比赛」的平台（牛客凭平台参赛记录入列）。
 *
 * 插件化之后这份清单来自**平台注册表的能力**（内置平台从 `hasParticipation` 开关派生，
 * 外置插件在自己的清单里声明）—— 它现在是**活的**：插件加载/卸载后随之变化。
 * 因此不要把它当模块级快照用（那会让刚装的插件平台永远不参与推导）。
 */
export function participatedPlatforms(): ReadonlySet<PlatformId> {
  return new Set<PlatformId>(platformIdsWithParticipation() as PlatformId[]);
}

/** 兼容旧调用点：等价于 `participatedPlatforms()`（每次取值都重新计算） */
export const PARTICIPATED_PLATFORMS: ReadonlySet<PlatformId> = new Proxy(
  new Set<PlatformId>(),
  {
    get(_t, prop) {
      const live = participatedPlatforms();
      const value = Reflect.get(live, prop);
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(live) : value;
    },
  },
) as ReadonlySet<PlatformId>;

/** 参赛判定依据（写入 ParticipatedContest.evidence，供前端提示与测试断言） */
export type ParticipationSignal =
  | 'contest' // CF 现场参赛（participantType CONTESTED/OUT_OF_COMPETITION）
  | 'virtual' // CF 虚拟赛
  | 'gym' // CF gym 训练赛（一次集中作答）
  | 'key-pattern' // 计蒜客参赛同步来源的比赛题键 {contestId}-{pid}
  | 'calendar-window' // 与赛事日历时间窗匹配（AtCoder / QOJ / 洛谷回退）
  | 'heuristic' // AtCoder 无日历依据时的集中提交启发式
  | 'joined-list'; // 平台侧参赛记录（user.rating / history / joinedContests 等）

/** submissions ⋈ problems 的最小行（推导分组与复盘渲染共用） */
export interface ContestSubmissionRow {
  platform: PlatformId;
  /** 提交归属账号（submissions.account）；同平台多账号时用于分派同一场比赛的成绩 */
  account: string;
  problemKey: string;
  title: string;
  url: string | null;
  difficulty: number | null;
  tags: string[];
  verdict: string;
  submittedAt: string;
  /** 提交语境（仅 CF 下发）：contest / virtual / practice；其余平台为 null */
  context: string | null;
  /** 提交语言（如 C++/Python；来自 submissions.language，用于复盘点评工具链顺手度） */
  language?: string | null;
}

/** 复盘注入用的单场比赛数据：比赛元数据 + 全部相关提交（按提交时间升序） */
export interface ContestReviewData {
  contest: ParticipatedContest;
  submissions: ContestSubmissionRow[];
  /** 平台题目集是否已知（拉到过 problem-list / contest.standings）——false 时未提交题无从列出 */
  problemSetKnown: boolean;
  /** 题目集里本地无任何提交的题（赛时未开题、赛后也未补的）；题目集未知时为空 */
  unsubmittedProblems: ContestProblemRef[];
}

function platformName(platform: PlatformId): string {
  return getPlatform(platform)?.meta.name ?? platform;
}

/** 从 problemKey / url 反解比赛标识；null = 该平台/该题携带不了比赛信息 */
export function contestIdOf(platform: PlatformId, problemKey: string, url: string | null): string | null {
  // 外置插件平台：题号 → 比赛标识的规则只有插件自己知道，由插件在 createPlatform 里声明。
  // 未声明的插件平台返回 null（该平台的提交不参与比赛归因，但其余功能照常）。
  const pluginEntry = getPlatform(platform);
  if (pluginEntry?.origin.kind === 'plugin') {
    return pluginEntry.caps.contestIdOf?.(problemKey, url) ?? null;
  }
  switch (platform) {
    case 'codeforces': {
      // 纯数字题号（如 92101 = 比赛 921 + 题号 01，见 problemKey.ts 的实测记录）：
      // 贪婪 \d+ 会把比赛号错拆成 9210。拆分规则统一走 adapters/problemKey.ts 的
      // splitCodeforcesProblemKey（与适配器 problemUrl 同一真源）；有 url 时优先取 url 里的
      // /contest/N/ 或 /gym/N/，URL 是平台侧的权威归属，能纠正库内任何历史脏键。
      if (/^\d+$/.test(problemKey)) {
        const fromUrl = url ? /codeforces\.com\/(?:contests?|gym)\/(\d+)/.exec(url) : null;
        if (fromUrl) return fromUrl[1]!;
      }
      return splitCodeforcesProblemKey(problemKey)?.contestId ?? null;
    }
    case 'atcoder': {
      const m = url ? /atcoder\.jp\/contests\/([^/]+)\//.exec(url) : null;
      return m ? m[1] : null;
    }
    case 'jisuanke': {
      // 比赛题键 {contestId}-{problemId}；练习题键为 T1001 等形态，不命中
      const m = /^(\d+)-/.exec(problemKey);
      return m ? m[1] : null;
    }
    case 'qoj': {
      // 比赛题键两段均为纯数字；普通题键（如 9242）不命中
      const m = /^(\d+)-\d+$/.exec(problemKey);
      return m ? m[1] : null;
    }
    default:
      return null; // 洛谷等：problemKey 无比赛信息，走日历时间窗匹配
  }
}

/** 比赛链接（平台规则拼接；日历匹配到时优先用日历里的官方链接） */
export function contestUrl(platform: PlatformId, contestId: string): string {
  const pluginEntry = getPlatform(platform);
  if (pluginEntry?.origin.kind === 'plugin') {
    return pluginEntry.caps.contestUrl?.(contestId) ?? '';
  }
  switch (platform) {
    case 'codeforces':
      return isCfGymContestId(contestId)
        ? `https://codeforces.com/gym/${contestId}`
        : `https://codeforces.com/contest/${contestId}`;
    case 'atcoder':
      return `https://atcoder.jp/contests/${contestId}`;
    case 'jisuanke':
      return `https://www.jisuanke.com/contest/${contestId}`;
    case 'qoj':
      return `https://qoj.ac/contest/${contestId}`;
    default:
      return '';
  }
}

/** CF gym 判据见 problemSetShape.ts（与 CF API 的 gym 参数限制共用同一份口径） */

/**
 * 赛事日历 → 匹配索引。ContestInfo.id 形如 cf-2259 / at-abc380 / lg-353129 / jsk-xxx，
 * 剥掉平台前缀后以 `{platform}:{bare}` 为键，与推导出的 contestId 直接对上。
 */
export function calendarIndex(calendar: ContestInfo[] | undefined): Map<string, ContestInfo> {
  const map = new Map<string, ContestInfo>();
  for (const c of calendar ?? []) {
    map.set(`${c.platform}:${c.id.replace(/^[a-z]+[:-]/, '')}`, c);
  }
  return map;
}

interface ContestGroup {
  contestId: string;
  rows: ContestSubmissionRow[];
  signals: Set<ParticipationSignal>;
  /** 匹配到的赛事日历条目（名称/官方时间/官方链接来源） */
  calendar?: ContestInfo;
  /** 平台侧参赛记录（user.rating / joinedContests 等）：名称/时间/成绩的最高优先级来源 */
  authoritative?: AuthoritativeContest;
  /** 同一场比赛的全部平台记录；用于合并 AC 下界，但成绩仍取 authoritative */
  authoritativeRecords?: AuthoritativeContest[];
  /** 官方题单缓存；不要求存在平台成绩（虚拟赛等同样可用）。 */
  problemSet?: ContestProblemRef[];
  /**
   * 该场涉及的所有账号（多账号）：本地提交归属的账号 ∪ 平台参赛记录归属的账号。
   * 只有一条记录时留空（列表不给单账号用户添噪声）。
   */
  accounts?: string[];
}

/** 成绩优先归属正式参赛提交较多的账号；只有缺赛时依据时才按总提交数回退。 */
function pickSrcForContest(
  rows: ContestSubmissionRow[],
  srcs: AuthoritativeContest[],
): AuthoritativeContest {
  if (srcs.length === 1) return srcs[0];
  let best = srcs[0];
  let bestCount = -1;
  let bestContestCount = -1;
  for (const src of srcs) {
    const own = rows.filter((r) => r.account === src.account);
    const n = own.length;
    const contestCount = own.filter(r => r.platform === 'codeforces'
      ? r.context === 'contest'
      : src.startTimeMs !== null && src.endTimeMs !== null && inOfficialWindow(r.submittedAt, src.startTimeMs, src.endTimeMs)).length;
    if (contestCount > bestContestCount || (contestCount === bestContestCount && n > bestCount)) {
      best = src;
      bestCount = n;
      bestContestCount = contestCount;
    }
  }
  return best;
}

/** 该场涉及的账号集合（去重、剔除无归属的手动导入空串） */
function contestAccounts(rows: ContestSubmissionRow[], srcs: AuthoritativeContest[]): string[] | undefined {
  const set = new Set<string>();
  for (const r of rows) if (r.account) set.add(r.account);
  for (const s of srcs) if (s.account) set.add(s.account);
  return set.size > 1 ? [...set].sort() : undefined;
}

function parseTags(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw) as unknown;
    // 放宽到 8：CF 难题常有 4-6 个官方 tags，截断到 5 会丢掉区分性标签
    return Array.isArray(arr) ? arr.filter((t): t is string => typeof t === 'string').slice(0, 8) : [];
  } catch {
    return [];
  }
}

/**
 * 查询全部参赛平台提交 JOIN problems。targetPlatform 给定时按 s.platform = ? 过滤，
 * 避免复盘单场时全量 JOIN（长对话每轮重跑随刷题量线性增长）。
 */
function fetchContestableRows(db: Db, targetPlatform?: PlatformId): ContestSubmissionRow[] {
  const rows = db
    .prepare(
      targetPlatform
        ? `SELECT s.platform AS platform, s.account AS account, p.problem_key AS problemKey, p.title AS title,
                  p.url AS url, p.difficulty AS difficulty, p.tags AS tags,
                  s.verdict AS verdict, s.submitted_at AS submittedAt, s.context AS context,
                  s.language AS language
           FROM submissions s JOIN problems p ON p.id = s.problem_id
           WHERE s.user_id = ? AND s.platform = ?`
        : `SELECT s.platform AS platform, s.account AS account, p.problem_key AS problemKey, p.title AS title,
                  p.url AS url, p.difficulty AS difficulty, p.tags AS tags,
                  s.verdict AS verdict, s.submitted_at AS submittedAt, s.context AS context,
                  s.language AS language
           FROM submissions s JOIN problems p ON p.id = s.problem_id
           WHERE s.user_id = ?
             AND s.platform IN ('codeforces','atcoder','luogu','jisuanke','qoj','nowcoder')`,
    )
    .all(...(targetPlatform ? [DEFAULT_USER_ID, targetPlatform] : [DEFAULT_USER_ID])) as Array<{
    platform: PlatformId;
    account: string;
    problemKey: string;
    title: string;
    url: string | null;
    difficulty: number | null;
    tags: string | null;
    verdict: string;
    submittedAt: string;
    context: string | null;
    language: string | null;
  }>;
  return rows.map((r) => ({ ...r, tags: parseTags(r.tags) }));
}

/** 一次集中作答的判定口径：gym / AtCoder 启发式共用（≥N 题在 6 小时内）。
 * 注意：6h 跨度对 2h ABC 与 5h ICPC 同口径，对短赛偏松；AtCoder 以日历匹配为主路径
 * （风险可控），gym 场景通常 ≥3h。如需更精确可按日历 durationMinutes 联动：
 *   span = min(SITTING_SPAN_MS, durationMinutes * 60_000 * 1.5) */
const SITTING_SPAN_MS = 6 * 3_600_000;
/** gym 训练赛与 AtCoder 启发式要求的最少不同题数（≥2 太易误伤散做练习） */
const SITTING_MIN_PROBLEMS = 3;

/** 洛谷比赛题号：题库转正前为 T 前缀（练习题为 P 等题库前缀） */
function isLuoguContestProblem(problemKey: string): boolean {
  return /^T\d+$/.test(problemKey);
}

function inCalendarWindow(calendar: ContestInfo, submittedAt: string): boolean {
  if (!calendar.startTimeIso) return false;
  const start = Date.parse(calendar.startTimeIso);
  if (!Number.isFinite(start)) return false;
  const end = start + calendar.durationMinutes * 60_000;
  return inOfficialWindow(submittedAt, start, end);
}

/** 上游提交时间与官方赛程同口径，按 [开始, 结束) 判断，不凭本机时钟扩大时间窗。 */
function inOfficialWindow(submittedAt: string, startMs: number, endMs: number): boolean {
  const t = Date.parse(submittedAt);
  return Number.isFinite(t) && Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs && t >= startMs && t < endMs;
}

/** 一次集中作答：≥minProblems 道不同题、首末提交跨度 ≤ 6 小时 */
function isOneSitting(rows: ContestSubmissionRow[], minProblems: number): boolean {
  if (new Set(rows.map((r) => r.problemKey)).size < minProblems) return false;
  const times = rows.map((r) => Date.parse(r.submittedAt)).filter(Number.isFinite);
  if (times.length < 2) return false;
  return Math.max(...times) - Math.min(...times) <= SITTING_SPAN_MS;
}

/** 结构反解分组：CF / AtCoder / 计蒜客 / QOJ 共用，逐提交按 contestId 归组并收集参赛信号 */
function groupByStructuralKey(
  rows: ContestSubmissionRow[],
  platform: PlatformId,
  cal: Map<string, ContestInfo>,
): Map<string, ContestGroup> {
  const groups = new Map<string, ContestGroup>();
  for (const row of rows) {
    const contestId = contestIdOf(platform, row.problemKey, row.url);
    if (contestId === null) continue;
    let g = groups.get(contestId);
    if (!g) {
      g = { contestId, rows: [], signals: new Set(), calendar: cal.get(`${platform}:${contestId}`) };
      groups.set(contestId, g);
    }
    g.rows.push(row);
    if (platform === 'codeforces') {
      if (row.context === 'contest') g.signals.add('contest');
      else if (row.context === 'virtual') g.signals.add('virtual');
    } else if (platform === 'jisuanke') {
      g.signals.add('key-pattern');
    } else if (
      (platform === 'atcoder' || platform === 'qoj') &&
      g.calendar && inCalendarWindow(g.calendar, row.submittedAt)
    ) {
      g.signals.add('calendar-window');
    }
  }
  if (platform === 'codeforces') {
    // gym 训练赛平台不下发 context：只有一次集中作答（≥3 题、跨度 ≤ 6 小时）才算，
    // 平时散做 gym 题（单题、或多题跨越数天）不是一场比赛，不列入
    for (const g of groups.values()) {
      if (g.signals.has('contest') || g.signals.has('virtual')) continue;
      if (isCfGymContestId(g.contestId) && isOneSitting(g.rows, SITTING_MIN_PROBLEMS)) g.signals.add('gym');
    }
  } else if (platform === 'atcoder') {
    // AtCoder 启发式兜底：仅当日历里没有该场时，一次集中作答（≥3 题、跨度 ≤ 6 小时）
    // 才视作参赛。日历里有该场但提交全在窗外 = 赛后补题/虚拟赛，不猜（宁缺毋滥）
    for (const g of groups.values()) {
      if (g.calendar || g.signals.has('calendar-window')) continue;
      if (isOneSitting(g.rows, SITTING_MIN_PROBLEMS)) g.signals.add('heuristic');
    }
  }
  return groups;
}

/**
 * 洛谷专用：比赛题在题库转正前为 T 前缀题号（练习题为 P 等题库前缀），拿赛事日历
 * 逐场开窗后，窗口内 ≥2 道不同 T 号题有提交才认定参赛——纯时间窗匹配无法区分
 * 「比赛提交」与「比赛进行时恰好在线刷题」，会造成没参加过的比赛被列入。
 * 赛后同步的旧记录若题目已转正为 P 号则匹配不到（宁缺毋滥，不猜）。
 */
function groupLuoguByCalendarWindow(
  rows: ContestSubmissionRow[],
  cal: Map<string, ContestInfo>,
): Map<string, ContestGroup> {
  const groups = new Map<string, ContestGroup>();
  for (const calendar of cal.values()) {
    if (calendar.platform !== 'luogu' || !calendar.startTimeIso) continue;
    const start = Date.parse(calendar.startTimeIso);
    if (!Number.isFinite(start)) continue;
    const end = start + calendar.durationMinutes * 60_000;
    const inWindow = rows.filter((r) => {
      if (!isLuoguContestProblem(r.problemKey)) return false;
      return inOfficialWindow(r.submittedAt, start, end);
    });
    if (new Set(inWindow.map((r) => r.problemKey)).size < 2) continue;
    const contestId = calendar.id.replace(/^[a-z]+-/, '');
    groups.set(contestId, { contestId, rows: inWindow, signals: new Set(['calendar-window']), calendar });
  }
  return groups;
}

function contestGroups(
  rows: ContestSubmissionRow[],
  platform: PlatformId,
  cal: Map<string, ContestInfo>,
  /** 洛谷拿得到平台参赛记录时，不再走公开日历时间窗回退（团队赛/重现赛不在日历里，纯窗口匹配误判多） */
  hasLuoguSource: boolean,
): Map<string, ContestGroup> {
  if (platform === 'luogu') {
    return hasLuoguSource ? new Map() : groupLuoguByCalendarWindow(rows, cal);
  }
  return groupByStructuralKey(rows, platform, cal);
}

/** 参赛信号 → 可复盘比赛；无有效信号返回 null（如 CF 普通比赛的纯补题/练习组） */
function qualifyGroup(platform: PlatformId, g: ContestGroup): ParticipatedContest | null {
  const src = g.authoritative;
  const allSrcs = g.authoritativeRecords ?? (src ? [src] : []);
  let evidence: ParticipationSignal | null = null;
  if (platform === 'codeforces') {
    if (g.signals.has('contest')) evidence = 'contest';
    else if (src) evidence = 'joined-list';
    else if (g.signals.has('virtual')) evidence = 'virtual';
    else if (g.signals.has('gym')) evidence = 'gym';
  } else if (platform === 'jisuanke') {
    if (g.signals.has('key-pattern')) evidence = 'key-pattern';
    else if (src) evidence = 'joined-list';
  } else if (platform === 'qoj') {
    if (src) evidence = 'joined-list';
    else if (g.signals.has('calendar-window')) evidence = 'calendar-window';
  } else if (platform === 'atcoder') {
    if (src) evidence = 'joined-list';
    else if (g.signals.has('calendar-window')) evidence = 'calendar-window';
    else if (g.signals.has('heuristic')) evidence = 'heuristic';
  } else if (platform === 'luogu') {
    if (src) evidence = 'joined-list';
    else if (g.signals.has('calendar-window')) evidence = 'calendar-window';
  } else if (src) {
    // 其余平台（牛客等）：本地不同步比赛提交，组只来自平台参赛记录
    evidence = 'joined-list';
  }
  if (evidence === null) return null;

  // 元数据优先级：平台参赛记录 > 赛事日历 > 提交时间近似（链接按平台规则拼接）
  const times = g.rows.map((r) => Date.parse(r.submittedAt)).filter(Number.isFinite);
  const firstIso = times.length > 0 ? new Date(Math.min(...times)).toISOString() : null;
  const lastIso = times.length > 0 ? new Date(Math.max(...times)).toISOString() : null;
  const calendar = g.calendar;
  const startIso =
    (src?.startTimeMs ? new Date(src.startTimeMs).toISOString() : null) ??
    calendar?.startTimeIso ??
    firstIso;
  const endIso =
    (src?.endTimeMs ? new Date(src.endTimeMs).toISOString() : null) ??
    (calendar && calendar.startTimeIso
      ? new Date(Date.parse(calendar.startTimeIso) + calendar.durationMinutes * 60_000).toISOString()
      : null) ??
    lastIso;
  const problemKeys = new Set(g.rows.map((r) => r.problemKey));
  const acProblems = new Set(g.rows.filter((r) => r.verdict === 'AC').map((r) => r.problemKey));
  // 当前进度合并账号，赛时成绩必须与排名/Rating 对齐到同一个账号。
  const scoreRows = src?.account ? g.rows.filter(r => r.account === src.account) : g.rows;
  // 赛时 AC 与当前 AC（含补题）分开口径：补题追踪要看「赛时拿了几题 vs 现在拿了几题」。
  // 三级来源（先者为准）：
  //   ① 平台参赛记录的 acceptedCount（牛客）：平台侧记录的赛时成绩，缺逐条提交也能给；
  //   ② CF context：contest/virtual 即赛时、practice 即补题，平台亲自标注最准；
  //   ③ 官方时间窗（参赛记录/赛事日历给出起止）。首末提交时间近似（firstIso/lastIso）
  //      不算官方窗口——那种「窗口」首尾就是提交本身，赛时/补题无从划分。
  const officialStartMs =
    src?.startTimeMs ??
    (calendar?.startTimeIso ? Date.parse(calendar.startTimeIso) : null);
  const officialEndMs =
    src?.endTimeMs ??
    (calendar?.startTimeIso
      ? Date.parse(calendar.startTimeIso) + calendar.durationMinutes * 60_000
      : null);
  const cfContext = src || scoreRows.some(r => r.context === 'contest') ? 'contest' : 'virtual';
  const hasCfContext = platform === 'codeforces' && scoreRows.some(r => r.context === 'contest' || r.context === 'virtual');
  const scoreAcRows = scoreRows.filter(r => {
    if (r.verdict !== 'AC') return false;
    if (hasCfContext) return r.context === cfContext;
    if (platform === 'codeforces' && r.context === 'practice') return false;
    return officialStartMs !== null && officialEndMs !== null && inOfficialWindow(r.submittedAt, officialStartMs, officialEndMs);
  });
  const localScoreAc = new Set(scoreAcRows.map(r => r.problemKey)).size;
  const missingAcIdentities = allSrcs.some(s => {
    if (s.acceptedCount == null) return false;
    const own = s.account ? g.rows.filter(r => r.account === s.account) : g.rows;
    const from = s.startTimeMs ?? (calendar?.startTimeIso ? Date.parse(calendar.startTimeIso) : null);
    const to = s.endTimeMs ?? (calendar?.startTimeIso ? Date.parse(calendar.startTimeIso) + calendar.durationMinutes * 60_000 : null);
    const known = new Set(own.filter(r => r.verdict === 'AC' && (platform === 'codeforces'
      ? r.context === 'contest'
      : from !== null && to !== null && inOfficialWindow(r.submittedAt, from, to))).map(r => r.problemKey));
    return s.acceptedCount > known.size;
  });
  let inContestAc: number | null = null;
  if (src?.acceptedCount != null) {
    inContestAc = src.acceptedCount;
  } else if (hasCfContext) {
    // 只有虚拟赛明细不能证明正式赛为零 AC，反之亦然。
    inContestAc = scoreRows.some(r => r.context === cfContext) ? localScoreAc : null;
  } else if (officialStartMs !== null && officialEndMs !== null && Number.isFinite(officialStartMs) && Number.isFinite(officialEndMs) && officialEndMs > officialStartMs) {
    inContestAc = scoreRows.some(r => platform !== 'codeforces' || r.context !== 'practice') ? localScoreAc : null;
  }
  // 平台记录的赛时 AC 是当前 AC 的下界：本地同步可能缺提交，
  // 不能让「当前 AC < 赛时 AC」这种自相矛盾出现在展示上
  const authoritativeAc = allSrcs.reduce((max, s) => Math.max(max, s.acceptedCount ?? 0), 0);
  const acProblemCount = Math.max(acProblems.size, authoritativeAc, inContestAc ?? 0);
  // problemCount 的语义是**该场比赛一共几题**（列表「6 题 · AC 4」、复盘请求「AC 4/6 题」的分母），
  // 不是「我提交过几题」。曾经只用 problemKeys.size，于是牛客周赛162（共 6 题、交了 4 题全 AC）
  // 被显示成「4 题 · AC 4」——用户实测反馈的就是这个。
  // 取值优先级（三者取最大 = "至少这么多"，因为不可能提交到不存在的题）：
  //   ① 平台参赛记录里的题数（牛客 joined-list / 洛谷 joinedContests）
  //   ② 已拉取的题目集（CF contest.standings / 牛客 problem-list / AtCoder tasks）
  //   ③ 本地提交去重（兜底）
  const problemCount = Math.max(
    ...allSrcs.map(s => Math.max(s.problemCount ?? 0, s.problems?.length ?? 0)),
    g.problemSet?.length ?? 0,
    problemKeys.size,
  );
  const officialProblemCount = Math.max(g.problemSet?.length ?? 0, ...allSrcs.map(s => Math.max(s.problemCount ?? 0,
    platform === 'atcoder' && !s.problems?.every(p => p.contestId === g.contestId) ? 0 : s.problems?.length ?? 0)));
  return {
    key: `${platform}:${g.contestId}`,
    platform,
    contestId: g.contestId,
    ...(g.accounts ? { accounts: g.accounts } : {}),
    name: src?.name ?? calendar?.name ?? null,
    url: src?.url ?? calendar?.url ?? contestUrl(platform, g.contestId),
    startTimeIso: startIso,
    endTimeIso: endIso,
    ...((officialStartMs === null || officialEndMs === null) && (firstIso || lastIso) ? { timeIsApproximate: true } : {}),
    submissionCount: g.rows.length,
    problemCount,
    totalProblemCount: officialProblemCount || null,
    // 无权威题数来源时（官方题单/平台元数据都拿不到——典型：CF gym 场次
    // problemset 全集不含 gym、standings 匿名 401），problemCount 退化为本地
    // 已提交题数，只能当下界展示，不能冒充「全场共 N 题」（issue #53）
    ...(officialProblemCount === 0 ? { problemCountIsLowerBound: true } : {}),
    acProblemCount,
    ...(missingAcIdentities ? { acCountIsLowerBound: true } : {}),
    inContestAcProblemCount: inContestAc,
    // 无提交的权威场次按官方结束时间排进列表（最近的在前）
    lastSubmittedAt: lastIso ?? endIso ?? '',
    evidence,
    source: src
      ? {
          ...(src.account ? { account: src.account } : {}),
          rank: src.rank,
          rating: src.rating,
          ratingChange: src.ratingChange,
          // CF/AtCoder 参赛历史不带总题数，已获取的官方完整题集同样可信。
          problemCount: officialProblemCount || null,
          acceptedCount: src.acceptedCount,
        }
      : null,
  };
}

/**
 * 构建「平台:比赛id」→ 分组的完整索引：本地提交推导的组 + 平台参赛记录合并。
 * 权威记录对已有组补名称/时间/成绩；本地没有提交的场次（牛客不同步比赛提交、
 * 洛谷重现赛题目已转正等）生成零提交的合成组——列表照常展示，注入时说明缺提交。
 * 洛谷的合成组把权威窗口内的 T 号比赛题提交归因到场（团队赛题目赛前是 T 号）。
 *
 * targetPlatform：仅推导该平台的比赛时传入（复盘单场用），SQL 按 s.platform = ? 过滤，
 * 避免全平台全量提交 JOIN 在长对话中每轮重跑。列表推导（deriveParticipatedContests）
 * 不传，走全量。
 */
function buildContestIndex(
  db: Db,
  opts?: { calendar?: ContestInfo[]; sources?: ParticipationSources['byPlatform']; targetPlatform?: PlatformId },
): Map<string, { platform: PlatformId; group: ContestGroup }> {
  const cal = calendarIndex(opts?.calendar);
  const sources = opts?.sources ?? {};
  const rows = fetchContestableRows(db, opts?.targetPlatform);
  const byPlatform = new Map<PlatformId, ContestSubmissionRow[]>();
  for (const row of rows) {
    const list = byPlatform.get(row.platform);
    if (list) list.push(row);
    else byPlatform.set(row.platform, [row]);
  }
  const index = new Map<string, { platform: PlatformId; group: ContestGroup }>();
  // 单平台模式只处理该平台；全量模式遍历所有参赛平台
  const platforms = opts?.targetPlatform
    ? [opts.targetPlatform]
    : [...PARTICIPATED_PLATFORMS];
  for (const platform of platforms) {
    const platformRows = byPlatform.get(platform) ?? [];
    const platformSources = sources[platform];
    for (const g of contestGroups(platformRows, platform, cal, Array.isArray(platformSources)).values()) {
      g.accounts = contestAccounts(g.rows, []);
      index.set(`${platform}:${g.contestId}`, { platform, group: g });
    }
    // 同一场比赛可能有多个账号的参赛记录（participated_contests 主键含 account）：
    // 列表仍只出一条，成绩优先取正式参赛提交多的账号，其余账号进 accounts 标注。
    const srcsByContest = new Map<string, AuthoritativeContest[]>();
    for (const src of platformSources ?? []) {
      const list = srcsByContest.get(src.contestId) ?? [];
      list.push(src);
      srcsByContest.set(src.contestId, list);
    }
    for (const srcs of srcsByContest.values()) {
      const src = srcs[0];
      const key = `${platform}:${src.contestId}`;
      const existing = index.get(key);
      if (existing) {
        existing.group.authoritative = pickSrcForContest(existing.group.rows, srcs);
        existing.group.authoritativeRecords = srcs;
        existing.group.accounts = contestAccounts(existing.group.rows, srcs);
        continue;
      }
      // 本地无该场结构化提交组的平台：合成组按**权威参赛窗口**归因提交。
      // 洛谷认 T 号比赛题（排除窗口内的日常练习）；牛客须有官方题目归属，
      // 题目集缺失时只保留平台成绩。CF/AtCoder 不做窗口归因——它们的提交按 contestId
      // 结构化分组承载，合成组按窗口捞会误挂窗口内的其他练习。
      let attributed: ContestSubmissionRow[] = [];
      if (platform === 'luogu' || platform === 'nowcoder') {
        // 洛谷：比赛题赛后转正 T→P（数字会变、无映射可反查），转正前同步的旧提交被自愈
        // 重定向到 P 号行、转正后同步的提交直存 P 号——T-only 过滤会把已转正场次的提交
        // 统计清零（2026-10 用户实测：月赛窗口内 2 条 P 号提交被滤成「无逐条提交记录」），
        // 而无脑放开 P 号又会把比赛进行时刷的练习题误归进场。精确口径是「窗口内 + 题目
        // 属于该场」：题目集由 enrichProblems 按需抓取（比赛页 contestProblems，键已是
        // 转正后的 P 号）并落库；缺失时退回 T 号 × 窗口（宁缺毋滥，不猜 P 号）。
        // 题目集成员（牛客数字 id / 洛谷转正后 P 号都是稳定键）**不限时间窗**：赛后补题
        // 提交也归因到场——「当前 AC」含补题才能与「赛时 AC」配对看出补题进度（2026-10
        // 用户需求：一眼看出比赛题补完没有）。题号精确匹配本就比窗口更严，不会误挂练习。
        const problemSetIds = src.problems != null || src.problemSetState === 'empty'
          ? new Set((src.problems ?? []).map(p => p.id)) : null;
        const inWindow = (r: ContestSubmissionRow): boolean => {
          return src.startTimeMs !== null && src.endTimeMs !== null && inOfficialWindow(r.submittedAt, src.startTimeMs, src.endTimeMs);
        };
        attributed = platformRows.filter((r) => {
          // 已知开始时间时，重用的旧题在开赛前的练习不能冒充本场提交。
          if (src.startTimeMs !== null && Date.parse(r.submittedAt) < src.startTimeMs) return false;
          if (problemSetIds?.has(r.problemKey)) return true;
          if (!inWindow(r)) return false;
          if (platform === 'luogu') {
            return !problemSetIds && isLuoguContestProblem(r.problemKey);
          }
          return false; // 牛客没有题号归属证据时仅保留平台成绩，不猜测日常练习属于比赛。
        });
      }
      index.set(key, {
        platform,
        group: {
          contestId: src.contestId,
          rows: attributed,
          signals: new Set<ParticipationSignal>(['joined-list']),
          calendar: cal.get(key),
          authoritative: srcs.length > 1 ? pickSrcForContest(attributed, srcs) : src,
          authoritativeRecords: srcs,
          accounts: contestAccounts(attributed, srcs),
        },
      });
    }
  }
  for (const { platform, group } of index.values()) {
    let problems = readContestProblemSet(db, platform, group.contestId);
    for (const source of group.authoritativeRecords ?? []) {
      if (platform === 'atcoder' && !source.problems?.every(p => p.contestId === group.contestId)) continue;
      if (source.problems != null && (problems === null || source.problems.length > problems.length)) problems = source.problems;
    }
    if (problems !== null) group.problemSet = problems;
  }
  return index;
}

/**
 * 推导「参加过的比赛」全量列表（按**比赛开始时间**倒序 = 最近参赛在前）。
 * 旧口径按 lastSubmittedAt 倒序（「最近复盘优先」），但给旧比赛补一次题就会把它
 * 顶进历史中间——列表是用户的比赛历史，补题活动时间不该重排历史（2026-10 用户实测
 * 反馈：7/14 的 CF 插在 8/20 与 8/21 两场之间、2/14 的 ABC 插在 5/23 与 5/24 之间）。
 * 平级时按最后活动时间裁决（同日多场以近期活跃的靠前）；无开始时间的合成组排最后。
 * calendar 传入赛事日历聚合结果（routes 侧已带 60min 缓存）用于补赛名与时间窗；
 * sources 传入平台侧参赛记录（loadParticipationSources）——名称/时间/成绩的最高
 * 优先级来源，并让本地没有提交的场次也能进入列表。缺省时 CF/计蒜客仍可
 * 推导（不依赖日历），QOJ 无可靠参赛证据则不入列，AtCoder 退化启发式，
 * 洛谷走 T 号 × 日历窗口回退。
 */
export function deriveParticipatedContests(
  db: Db,
  opts?: { calendar?: ContestInfo[]; sources?: ParticipationSources['byPlatform'] },
): ParticipatedContest[] {
  const out: ParticipatedContest[] = [];
  for (const { platform, group } of buildContestIndex(db, opts).values()) {
    const contest = qualifyGroup(platform, group);
    if (contest) out.push(contest);
  }
  out.sort((a, b) => {
    const at = a.startTimeIso ? Date.parse(a.startTimeIso) : NaN;
    const bt = b.startTimeIso ? Date.parse(b.startTimeIso) : NaN;
    const atN = Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY;
    const btN = Number.isFinite(bt) ? bt : Number.NEGATIVE_INFINITY;
    if (atN !== btN) return btN - atN;
    if (a.lastSubmittedAt !== b.lastSubmittedAt) return a.lastSubmittedAt < b.lastSubmittedAt ? 1 : -1;
    return 0;
  });
  // 筛选、活动排序和分页需要完整历史，不能先按参赛时间截掉老比赛。
  return out;
}

/**
 * 按复盘关联键（`{platform}:{contestId}`）解析单场比赛：比赛元数据 + 全部相关提交。
 * 与 deriveParticipatedContests 走同一套索引（分组 + 平台参赛记录合并）——列表里
 * 能选到的场，这里一定能解析回同一组数据。解析不到（数据被清理/换账号等）返回 null。
 */
export function resolveContestGroup(
  db: Db,
  key: string,
  opts?: { calendar?: ContestInfo[]; sources?: ParticipationSources['byPlatform'] },
): ContestReviewData | null {
  const m = /^([a-z]+):([\w.-]+)$/.exec(key);
  if (!m) return null;
  const platform = m[1] as PlatformId;
  if (!PARTICIPATED_PLATFORMS.has(platform)) return null;
  const group = buildContestIndex(db, { ...opts, targetPlatform: platform }).get(key)?.group;
  if (!group) return null;
  return reviewDataForGroup(db, platform, group);
}

/** Resolve every review group from one shared submission index (for aggregate views). */
export function resolveAllContestGroups(
  db: Db,
  opts?: { calendar?: ContestInfo[]; sources?: ParticipationSources['byPlatform']; targetPlatform?: PlatformId },
): ContestReviewData[] {
  const reviews: ContestReviewData[] = [];
  for (const { platform, group } of buildContestIndex(db, opts).values()) {
    const review = reviewDataForGroup(db, platform, group);
    if (review) reviews.push(review);
  }
  return reviews;
}

function reviewDataForGroup(db: Db, platform: PlatformId, group: ContestGroup): ContestReviewData | null {
  const contest = qualifyGroup(platform, group);
  if (!contest) return null;
  const submissions = [...group.rows].sort((a, b) => (a.submittedAt < b.submittedAt ? -1 : 1));
  const problems = group.problemSet ?? group.authoritative?.problems ?? null;
  const problemSetState = group.authoritative?.problemSetState ?? 'unknown';
  // problemSetKnown 三态：state 为 ok/empty 即已知（含确认无题）；unknown 即未拉取
  const problemSetKnown = (problems !== null || problemSetState === 'ok' || problemSetState === 'empty')
    && (platform !== 'atcoder' || problems?.every(p => p.contestId === contest.contestId) === true)
    && (problems?.length ?? 0) >= (contest.totalProblemCount ?? contest.source?.problemCount ?? 0);
  const submittedKeys = new Set(group.rows.map((r) => r.problemKey));
  return {
    contest,
    submissions,
    problemSetKnown,
    // 补题提交（CF practice）也计入「已提交」：有本地明细的题不再列为未提交
    unsubmittedProblems: problems ? problems.filter((p) => !submittedKeys.has(p.id)) : [],
  };
}

// ---------- 复盘上下文渲染（注入 AI system prompt） ----------

/**
 * 渲染上限按**真实比赛规模**定，而不是拍脑袋的整数（docs/ai-review-plan.md 阶段 4）：
 * - 题目数：CF Div1/Div2 6–9 题、AtCoder ABC 7–8 题、ICPC 区域赛/gym 10–13 题，
 *   单场实际上限约 13 → 24 已含近一倍余量（原 40 从未用满）。
 * - 提交数：真正的约束在这里。5 小时 ICPC/gym 反复 WA 时单场提交轻易超过 200，
 *   而预算是**按渲染顺序**消耗的 —— 上限太小会让后段（往往是最该复盘的难题）
 *   连一条时间线都分不到。配合「未通过题保完整时间线、AC 题裁剪」的信息量分配，
 *   把预算花在卡点上。
 * 注：本机真实库仅 4 场可推导比赛（≤8 次提交/场），样本不足以做统计校准，
 * 以上取值依据平台赛事结构而非本地样本。
 */
const MAX_RENDER_PROBLEMS = 24;
const MAX_RENDER_SUBMISSIONS = 400;
/** 给后续尚未渲染的题各预留的最少时间线行数（保证「每题至少一条摘要行」） */
const RESERVED_LINES_PER_PROBLEM = 1;
/** 单题时间线超过 10 条时保留首尾各 5 条（开头暴露思路方向，结尾是最终结果） */
const ATTEMPT_HEAD = 5;
const ATTEMPT_TAIL = 5;

const CONTEXT_LABEL: Record<string, string> = {
  contest: '赛时',
  virtual: '虚拟赛',
  practice: '补题',
};

/** 相对开赛时刻的偏移标签（+mm:ss / +h:mm:ss）；无开赛时刻时回退绝对时间 */
function offsetLabel(submittedAt: string, startMs: number): string {
  if (!Number.isFinite(startMs)) return submittedAt;
  let diff = Math.max(0, Date.parse(submittedAt) - startMs);
  const h = Math.floor(diff / 3_600_000);
  diff -= h * 3_600_000;
  const m = Math.floor(diff / 60_000);
  const s = Math.floor((diff - m * 60_000) / 1000);
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `+${h}:${mm}:${ss}` : `+${mm}:${ss}`;
}

function renderAttempts(
  rows: ContestSubmissionRow[],
  startMs: number,
  isCf: boolean,
  /** 多账号同场时逐条标注归属账号，否则 AI 会把两个号的表现当成一个人的 */
  showAccount = false,
): string {
  const show = (r: ContestSubmissionRow) => {
    const label = isCf && r.context ? `（${CONTEXT_LABEL[r.context] ?? r.context}）` : '';
    const who = showAccount && r.account ? `${r.account} ` : '';
    return `${who}${offsetLabel(r.submittedAt, startMs)} ${r.verdict}${label}`;
  };
  if (rows.length <= ATTEMPT_HEAD + ATTEMPT_TAIL) {
    return rows.map(show).join(' → ');
  }
  const omitted = rows.length - ATTEMPT_HEAD - ATTEMPT_TAIL;
  return [
    ...rows.slice(0, ATTEMPT_HEAD).map(show),
    `（中间省略 ${omitted} 次）`,
    ...rows.slice(-ATTEMPT_TAIL).map(show),
  ].join(' → ');
}

/** 概况里的赛时/补题拆分：赛时数未知或与当前持平（没有补题可看）时不加 */
function contestAcSplitLabel(contest: ParticipatedContest): string {
  if (contest.acCountIsLowerBound || (contest.accounts?.length ?? 0) > 1) return '';
  const inContest = contest.inContestAcProblemCount;
  if (inContest === null || inContest >= contest.acProblemCount) return '';
  return `（赛时 AC ${inContest}、赛后补题 ${contest.acProblemCount - inContest}）`;
}

/**
 * 渲染单场比赛的复盘上下文（Markdown，注入 system prompt 的 {contestSection}）。
 * 结构：比赛元信息 → 逐题明细（按首提交顺序：难度/tags/链接/提交时间线/结果）。
 * 上限 24 题 / 400 条提交（按真实比赛规模定，见上方常量注释），超出截断并列出被截断题号，
 * 防止超长比赛挤占上下文窗口。
 * 题面注入：db 给定时从 problem_statements 读库拼题面（纯读库、零网络），
 * 覆盖所有题（含已 AC 的题），未取到题面的题会被显式列名。
 */
export function renderContestContext(data: ContestReviewData, opts?: { db?: Db }): string {
  const { contest, submissions } = data;
  const isCf = contest.platform === 'codeforces';
  const startMs = contest.startTimeIso ? Date.parse(contest.startTimeIso) : NaN;
  const lines: string[] = [];
  lines.push(
    `- 比赛：${contest.name ?? `${platformName(contest.platform)} · ${contest.contestId}`}（${platformName(contest.platform)}）`,
  );
  // 多账号同场：不写清楚的话，AI 会把小号的练手提交当成主力号的临场发挥
  const multiAccount = (contest.accounts?.length ?? 0) > 1;
  if (multiAccount) {
    lines.push(
      `- 参赛账号：${contest.accounts!.join('、')}（这一场你用了多个账号，下方逐条提交已标注归属账号；「平台记录」里的成绩只属于其中一个账号）`,
    );
  }
  if (contest.source?.account) lines.push(`- 平台成绩与赛时 AC 所属账号：${contest.source.account}；当前 AC 按所有账号合并去重。`);
  if (contest.acCountIsLowerBound) lines.push('- 提交明细不全：当前 AC 仅为已知下限，无法精确计算已补或剩余题数。');
  if (contest.timeIsApproximate) lines.push('- 以下时间含首次/末次提交的活动近似，并非完整官方赛程；不能据此判断赛时表现或做题用时。');
  if (contest.url) lines.push(`- 比赛链接：${contest.url}`);
  if (contest.startTimeIso) lines.push(`- 开始：${contest.startTimeIso}`);
  if (contest.endTimeIso) lines.push(`- 结束：${contest.endTimeIso}`);
  if (contest.source?.rank !== null && contest.source?.rank !== undefined) {
    lines.push(`- 平台记录排名：${contest.source.rank}`);
  }
  if (contest.source?.rating !== null && contest.source?.rating !== undefined) {
    const change = contest.source.ratingChange;
    lines.push(
      `- 平台记录 Rating：${contest.source.rating}${change ? `（${change > 0 ? '+' : ''}${change}）` : ''}`,
    );
  }
  if (
    (contest.source?.acceptedCount !== null && contest.source?.acceptedCount !== undefined) ||
    (contest.source?.problemCount !== null && contest.source?.problemCount !== undefined)
  ) {
    lines.push(
      `- 平台记录 AC：${contest.source?.acceptedCount ?? '?'}/${contest.source?.problemCount ?? '?'}`,
    );
  }
  const evidenceLabel: Record<ParticipationSignal, string> = {
    contest: '现场参赛',
    virtual: '虚拟赛',
    gym: 'gym 训练赛',
    'key-pattern': '比赛提交',
    'calendar-window': '按比赛时间窗匹配',
    heuristic: '按提交聚集推断（未必是正式参赛）',
    'joined-list': '平台参赛记录',
  };
  const submittedCount = new Set(submissions.map((s) => s.problemKey)).size;
  const acLabel = `${contest.acCountIsLowerBound ? '至少 ' : ''}${contest.acProblemCount}`;
  const summary =
    data.problemSetKnown && submissions.length > 0
      ? `全场 ${submittedCount + data.unsubmittedProblems.length} 题中 AC ${acLabel} 题${contestAcSplitLabel(contest)}、本地无提交 ${data.unsubmittedProblems.length} 题，共 ${contest.submissionCount} 次提交`
      : `${contest.problemCount} 题中出现 AC ${acLabel} 题${contestAcSplitLabel(contest)}，共 ${contest.submissionCount} 次提交`;
  lines.push(`- 概况：${summary}（${evidenceLabel[contest.evidence as ParticipationSignal] ?? contest.evidence}）`);

  if (submissions.length === 0) {
    lines.push('');
    const noTimelineMsg =
      '（该场比赛的逐条提交记录尚未同步到本地，无法给出逐题时间线。可结合上方排名/Rating 与比赛链接做整体点评；需要逐题分析时请用户先到「题目管理」同步该平台，或直接粘贴提交记录。）';
    if (!data.problemSetKnown) {
      lines.push(
        '### 未提交的题\n（该场比赛的题目集尚未拉取，且本地无任何提交记录。' +
        '可结合上方排名/Rating 与比赛链接做整体点评；需要逐题分析时请用户先到「题目管理」同步该平台，或直接粘贴提交记录。）',
      );
      lines.push('');
      lines.push(noTimelineMsg);
    } else if (data.unsubmittedProblems.length > 0) {
      // 零提交场次（如「参加了但一题没交」）：题目集就是全部未提交题，先列出让 AI 有话可说
      lines.push(`### 未提交的题（题目集已知但本地无任何提交，共 ${data.unsubmittedProblems.length} 题）`);
      for (const p of data.unsubmittedProblems.slice(0, MAX_RENDER_PROBLEMS)) {
        lines.push(`- ${renderUnsubmittedProblem(p, contest)}`);
      }
      lines.push('');
      lines.push(noTimelineMsg);
    } else {
      lines.push(noTimelineMsg);
    }
    return lines.join('\n');
  }

  // 按题目分组，题目按首提交时间排序（贴近比赛做题顺序）
  const byProblem = new Map<string, ContestSubmissionRow[]>();
  for (const s of submissions) {
    const list = byProblem.get(s.problemKey);
    if (list) list.push(s);
    else byProblem.set(s.problemKey, [s]);
  }
  lines.push('');
  lines.push('### 逐题提交明细（按首提交顺序）');

  const tagLabel = tagSourceLabel(contest.platform);
  let renderedSubmissions = 0;
  let renderedProblems = 0;
  const truncatedProblems: string[] = [];
  const allProblems = [...byProblem.entries()];

  // 渲染预算按信息量分配：优先保证未通过的题完整渲染（含完整时间线），
  // AC 的题在预算紧张时裁剪时间线（仅保留首尾各 1 条）。避免后段难题被整块丢弃。
  const isTightBudget = allProblems.length > MAX_RENDER_PROBLEMS
    || submissions.length > MAX_RENDER_SUBMISSIONS;

  for (const [i, [problemKey, rows]] of allProblems.entries()) {
    if (renderedProblems >= MAX_RENDER_PROBLEMS) {
      truncatedProblems.push(problemKey);
      continue;
    }
    const first = rows[0];
    const acCount = rows.filter((r) => r.verdict === 'AC').length;
    const solved = acCount > 0;
    const difficulty = first.difficulty !== null ? String(first.difficulty) : '未知';
    const tags = first.tags.length > 0
      ? `｜官方 tags: ${first.tags.join(', ')}${tagLabel}`
      : '';
    // AC 语言：该题所有 AC 提交用过的语言去重（用户切换语言的信号）
    const acLangs = [...new Set(
      rows.filter((r) => r.verdict === 'AC' && r.language).map((r) => r.language!),
    )];
    const langLabel = acLangs.length > 0 ? `｜AC 语言: ${acLangs.join(', ')}` : '';
    renderedProblems += 1;
    lines.push('');
    lines.push(`#### ${problemKey} ${first.title}（难度 ${difficulty}${tags}${langLabel}）`);
    if (first.url) lines.push(`- 题目链接：${first.url}`);

    // 预算紧张时：AC 题只保留首尾各 1 条（保留思路方向与最终结果）；
    // 未通过的题保留完整时间线（卡点分析的核心证据）
    let shown = rows;
    if (solved && isTightBudget) {
      shown = rows.length > 2 ? [rows[0], rows[rows.length - 1]] : rows;
    }
    const budget = Math.max(
      1,
      MAX_RENDER_SUBMISSIONS -
        renderedSubmissions -
        Math.min(allProblems.length - i - 1, MAX_RENDER_PROBLEMS - renderedProblems) *
          RESERVED_LINES_PER_PROBLEM,
    );
    if (shown.length > budget) shown = shown.slice(0, budget);
    renderedSubmissions += shown.length;
    const trimmed = shown.length < rows.length;
    const trimNote = solved && isTightBudget && rows.length > 2 && trimmed
      ? `（AC 题预算紧张，仅保留首尾）`
      : '';
    const attempts = shown.length > 0
      ? renderAttempts(shown, startMs, isCf, multiAccount)
      : '（明细因总量截断省略）';
    const suffix = trimNote
      ? ` ${trimNote}`
      : trimmed && shown.length > 0
        ? ' →（其余因总量截断省略）'
        : '';
    lines.push(`- 提交 ${rows.length} 次：${attempts}${suffix}`);
    lines.push(`- 结果：${solved ? `AC${acCount > 1 ? `（${acCount} 次 AC）` : ''}` : '未通过'}`);
  }
  if (truncatedProblems.length > 0) {
    lines.push('');
    lines.push(
      `（明细已截断：仅渲染前 ${renderedProblems} 题 / ${renderedSubmissions} 次提交。` +
      `以下题号因渲染上限被截断：${truncatedProblems.join(', ')}。` +
      `复盘场景里这些往往是后段难题，建议按需追问。）`,
    );
  }
  // 空态区分：题目集未知 vs 已知且全部提交过 vs 已知且有未提交题
  // 避免两种空态混淆导致 AI 顺着「未提交的题」编出不存在的题
  if (!data.problemSetKnown) {
    lines.push('');
    lines.push(
      '### 未提交的题\n（该场比赛的题目集尚未拉取，无法列出赛时未开过的题。' +
      '若需要点评未提交的题，可先调用 `fetch_url` 读取比赛页获取题目列表，或请用户同步该平台提交记录。）',
    );
  } else if (data.unsubmittedProblems.length > 0) {
    lines.push('');
    lines.push(
      `### 未提交的题（题目集已知但本地无任何提交，共 ${data.unsubmittedProblems.length} 题）`,
    );
    for (const p of data.unsubmittedProblems.slice(0, MAX_RENDER_PROBLEMS)) {
      lines.push(`- ${renderUnsubmittedProblem(p, contest)}`);
    }
  } else if (submissions.length > 0) {
    lines.push('');
    lines.push(
      '### 未提交的题\n（题目集已知，且本场所有题均有本地提交记录；赛时是否开题需结合提交时间判断。）',
    );
  }
  // 题面注入（纯读库、零网络）：覆盖**所有题含已 AC 的题**，按优先级与预算裁剪，
  // 并在上下文里显式声明「未取到题面」的题号——题面是把其他证据锚定到现实的桩，
  // 缺了它 AI 会凭题名编造题意（尤其赛时已 AC 的题）。空态声明由 problemStatements 负责。
  if (opts?.db) {
    const statementLines = renderStatementSection(opts.db, data);
    if (statementLines.length > 0) {
      lines.push('');
      lines.push(...statementLines);
    }
  }
  return lines.join('\n');
}

/** 官方 tags 来源标注：让 AI 区分官方标注与本地推断（提示词「以官方 tags 为准」有确切所指） */
function tagSourceLabel(platform: PlatformId): string {
  switch (platform) {
    case 'codeforces':
      return '（Codeforces 官方标注）';
    case 'luogu':
      return '（洛谷官方标注）';
    default:
      return '';
  }
}

/** 未提交题的一行：题号 + 题名 + 官方难度/知识点 + 题目链接 + 题解入口（AI 可用 fetch_url 读题面） */
function renderUnsubmittedProblem(p: ContestProblemRef, contest: ParticipatedContest): string {
  const idx = p.index ? `${p.index} ` : '';
  const title = p.title ?? p.id;
  const tagLabel = tagSourceLabel(contest.platform);
  const meta: string[] = [];
  if (p.rating != null) meta.push(`难度 ${p.rating}`);
  if (p.tags && p.tags.length > 0) meta.push(`官方 tags: ${p.tags.join(', ')}${tagLabel}`);
  const metaLabel = meta.length > 0 ? `（${meta.join('｜')}）` : '';
  let url: string | null = null;
  if (contest.platform === 'codeforces' && p.index) {
    url = `${contest.url}/problem/${p.index}`;
  } else if (contest.platform === 'nowcoder') {
    url = `https://ac.nowcoder.com/acm/problem/${p.id}`;
  }
  // 题解入口（纯字符串，无网络）：把 URL/搜索词直接摆在模型面前，调用成本从"判断+构造"降到"照抄"
  const editorialHint = editorialEntryPoint(contest, p);
  return `${idx}${title}${metaLabel}${url ? `，题目链接：${url}` : ''}${editorialHint ? `，题解入口：${editorialHint}` : ''}`;
}

/**
 * 按平台拼接题解入口（纯字符串，无网络调用）。
 * 有稳定 URL 的平台直接给 URL；无稳定源的给搜索关键词。
 */
function editorialEntryPoint(
  contest: ParticipatedContest,
  p: ContestProblemRef,
): string | null {
  switch (contest.platform) {
    case 'atcoder':
      return `https://atcoder.jp/contests/${contest.contestId}/editorial（官方题解页）`;
    case 'luogu':
      return `https://www.luogu.com.cn/problem/solution/${p.id}（题解区，需洛谷 Cookie）`;
    case 'codeforces':
      return `web_search 搜「Codeforces ${contest.contestId} editorial」或「${contest.name ?? '该场比赛'} 题解」`;
    case 'nowcoder':
      return `web_search 搜「${contest.name ?? '该场比赛'} 题解」，或 fetch_editorial 读比赛页`;
    default:
      return null;
  }
}
