/**
 * 平台运行时的能力接口（插件化第三步）。
 *
 * 目标：一个 OJ 的全部能力由**同一个平台条目**提供，内置平台与外置插件走同一条注册路径。
 * 这样「同步 / 题库 / 难度回填 / 赛事日历 / 参赛记录 / 题面 / 凭据字段」不再散落在
 * 各处的 `switch (platform)`，而是从注册表按 id 取到实现。
 *
 * 约定：能力都是**可选**的。缺省表示该平台没有这项能力（与旧行为一致：没登记就跳过）。
 */
import type { PlatformId, PlatformMeta, CookieFieldDef } from '../../../shared/src/index.ts';
import type { ContestInfo } from '../../../shared/src/index.ts';
import type { PlatformAdapter } from '../adapters/types.ts';
import type { BankFetchOptions, BankFetchResult } from '../adapters/problemBank.ts';
import type { HttpInit } from '../adapters/http.ts';

/** 平台条目来源：主程序不再内置任何 OJ，条目一律来自某个插件 */
export type PlatformOrigin = { kind: 'plugin'; pluginId: string };

/** 平台条目的不可变描述（可直接下发前端） */
export interface PlatformDescriptor extends PlatformMeta<string> {
  /** 界面品牌色 */
  color: string;
  /** 来源（插件） */
  origin: PlatformOrigin;
  /** 是否已注册提交同步适配器 */
  hasAdapter: boolean;
  /** 该平台在 VJudge 上的 OJ 字面量（题单导出为 Virtual Judge Markdown 用；无则 null） */
  vjudgeOj: string | null;
}

/**
 * 题库拉取能力：拉该平台的公开题库（供训练计划候选池与难度回填使用）。
 *
 * 签名与 `adapters/problemBank.ts` 的 `fetch*Bank` 完全一致，因此内置实现可直接挂上来，
 * 外置插件按同一形状实现即可。
 */
export type BankFetcher = (fetchFn: HttpInit, opts?: BankFetchOptions) => Promise<BankFetchResult>;

/**
 * 单题元数据获取结果（难度回填用）。
 * 与 `analysis/difficultyBackfill.ts` 的 `ProblemMeta` 同构 —— 那边从本模块再导出。
 */
export interface PlatformProblemMeta {
  difficulty: number | null;
  nativeDifficulty: string | null;
  difficultyScale: string | null;
  tags: string[] | null;
  title: string | null;
  tagsUnavailable?: boolean;
  denied?: boolean;
  /**
   * 「**这道题**在本平台结构上没有元数据来源」（按题号形态判定）。回填器据此记终态、
   * 计 missing 而不是每轮重扫计 failed（见 difficultyBackfill 的 recordNoSource）。
   */
  noSource?: boolean;
}

/**
 * 难度回填能力：给定题号，取该平台这道题的元数据。
 *
 * `ctx` 是回填运行期的上下文（整表缓存、限速、clist 备选…），由回填器构造并传给平台实现；
 * 返回 null = 未命中（是否算定论由回填器判，见 absenceIsDefinitive）。
 */
export type MetaFetcher = (
  problemKey: string,
  ctx: unknown,
) => Promise<PlatformProblemMeta | null>;

/** 赛事日历取数上下文：需要登录态的日历源（如曙梦）用 readCredential 读平台级凭据（cookie.<id> / ua.<id>） */
export interface CalendarSourceContext {
  readCredential?: (platform: string) => { cookie: string; ua: string } | null;
}

/** 赛事日历来源：拉该平台的赛程（force = 忽略上游缓存） */
export type CalendarSource = (fetchFn: typeof fetch, force: boolean, ctx?: CalendarSourceContext) => Promise<ContestInfo[]>;

/** 参赛记录推导能力（数据来源侧：平台侧参赛列表 / 已加入比赛等） */
export interface ParticipationSource {
  /** 支持的信号类型（与 participated.ts 的 ParticipationSignal 同义，写进 evidence 供前端提示） */
  signal: string;
  /** 是否凭登录 Cookie 才能拉 */
  requiresCredential?: boolean;
}

/** 题面抓取能力 */
export type StatementSupport = 'ok' | 'gated' | 'blocked' | 'unsupported';

export interface StatementSource {
  support: StatementSupport;
  /** 抓取单题题面 HTML 并抽取为纯文本（support !== 'ok'/'gated' 时可省略） */
  extract?: (html: string) => string;
  /** 不可抓时的原因（写进复盘上下文，让 AI 知道该请用户粘贴） */
  unavailableReason?: string;
}

/** 一个平台条目的全部能力（全部可选） */
export interface PlatformCapabilities {
  adapter?: PlatformAdapter;
  bankFetcher?: BankFetcher;
  metaFetcher?: MetaFetcher;
  calendar?: CalendarSource;
  participation?: ParticipationSource;
  statement?: StatementSource;
  /** 设置页渲染的账号凭据字段（Cookie 等） */
  credentialFields?: CookieFieldDef[];
  /** 该平台需要复刻的浏览器 User-Agent 字段（见 shared/credentials.ts 的 CREDENTIAL_UA_FIELDS） */
  userAgentField?: string;
  /** 转发站：本应用平台 → 转发站上的 OJ 字面量（VJudge 题单导出用；无则 null） */
  forwarding?: { vjudgeOj: string };
  /** 从题目链接解析本平台题号（插件可选；不提供时主程序按已声明域名做通用解析） */
  parseProblemUrl?: (url: string) => { problemKey: string; url?: string } | null;
  /**
   * 题号 → 比赛标识（参赛记录推导用）。
   *
   * 各平台的比赛题号形态五花八门（CF 纯数字题号里藏着比赛号、AtCoder 从 URL 取、
   * 计蒜客 {contestId}-{pid}…）。内置平台在 participated.ts 里按平台分支实现；
   * 外置插件平台没法预知形态，因此由插件在 createPlatform 里提供这两个可选钩子。
   * 不提供 = 该平台的提交不参与比赛归因（其余功能不受影响）。
   */
  contestIdOf?: (problemKey: string, url: string | null) => string | null;
  /** 比赛链接（与 contestIdOf 配对） */
  contestUrl?: (contestId: string) => string;
}

/** 注册表内的一个平台条目 */
export interface PlatformEntry {
  /** 平台 id（内置由 shared/src/platforms 定义；插件由清单声明） */
  readonly id: string;
  readonly meta: PlatformMeta<string>;
  readonly color: string;
  /** 站点域名 → 最小请求间隔（毫秒），加载时并入全局节流表 */
  readonly hosts: Readonly<Record<string, number>>;
  /** 同步被截断后的续拉间隔（毫秒） */
  readonly autoContinueDelayMs: number;
  readonly origin: PlatformOrigin;
  readonly caps: PlatformCapabilities;
}

/** 把条目转成可下发前端的描述 */
export function toDescriptor(entry: PlatformEntry): PlatformDescriptor {
  return {
    ...entry.meta,
    id: entry.id,
    color: entry.color,
    origin: entry.origin,
    hasAdapter: entry.caps.adapter !== undefined,
    vjudgeOj: entry.caps.forwarding?.vjudgeOj ?? null,
  };
}

/** 平台 id 收窄（运行时注册表里可能含外置平台的字符串 id） */
export type RuntimePlatformId = PlatformId | (string & {});
