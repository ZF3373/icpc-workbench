/**
 * 插件 SDK：给**外置插件作者**的类型入口。
 *
 * 主程序内部的模块不能直接 import 本文件（它们用各自的具体类型）；这里只做两件事：
 * 1. 把插件清单/接口版本导出（shared/src/plugin/types.ts 是真相）；
 * 2. 用纯类型声明描述插件需要实现的能力形状，让插件作者在 `.mjs` 里获得编辑器提示。
 *
 * 为什么能力形状写在这里而不是直接复用 server 的接口：
 * 插件是**外部代码**，它不能（也不该）import 服务端源码 —— 那会把插件的编译/分发
 * 绑死在这个仓库的目录结构上。这里用结构类型描述同样的形状，双向兼容。
 */

import type { CookieFieldDef, PlatformMeta } from '../index.ts';

export {
  PLUGIN_API_VERSION,
  PLUGIN_KINDS,
  PLUGIN_ID_RE,
  PLUGIN_PLATFORM_ID_RE,
  PLUGIN_MIN_HOST_INTERVAL_MS,
  validatePluginManifest,
  canonicalJson,
  type PluginKind,
  type PluginManifest,
  type PluginPlatformSpec,
  type PluginAiProviderSpec,
  type PluginReviewSchedulerSpec,
  type PluginFeatureSpec,
} from '../plugin/types.ts';

/** 桌面壳内置的同源助手窗口（按平台各一个隐藏窗口 + 守护脚本，见 server/src/adapters/qojAgent.ts） */
export type PluginShellAgent = 'qoj' | 'vjudge';

/** 经助手窗口抓到的一页（status 为页面响应码） */
export interface PluginShellPage {
  status: number;
  body: string;
  finalUrl?: string;
}

/**
 * 桌面壳内嵌 WebView 同源代理。
 *
 * 站点把通行凭据绑定到浏览器指纹（TLS + UA），Node 直连恒被 Cloudflare 拦；唯一稳健通道是
 * 让壳里的 WebView 自己发同源请求。助手窗口只在桌面版存在，Docker / 网页版拿不到这个对象。
 */
export interface PluginShellBridge {
  /** 经指定平台的助手窗口抓一页；窗口未就绪会抛错（插件应回退到「凭据直连」或给出引导文案） */
  fetchPage(agent: PluginShellAgent, url: string, timeoutMs?: number): Promise<PluginShellPage>;
  /** 助手窗口是否在线（近期有轮询） */
  agentAlive(agent: PluginShellAgent): boolean;
}

/** 插件拿到的上下文（由主程序注入） */
export interface PluginContext {
  /** 接口版本（插件可据此做运行时兜底） */
  apiVersion: number;
  pluginId: string;
  /** 插件自己的目录（资源放这里） */
  pluginDir: string;
  /** 用户数据目录（只读用途） */
  dataDir: string;
  logger: { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void };
  /**
   * 运行时已注册的平台（内置 + 已加载插件），每次调用现取。
   *
   * 只给判定「本应用有没有接入这个 OJ」所需的最小信息：平台 id 与它在转发站（VJudge）上的
   * OJ 字面量（没声明转发映射的平台该字段缺省）。
   */
  listPlatforms?: () => Array<{ id: string; vjudgeOj?: string }>;
  /** 桌面壳同源代理；无壳环境缺省 */
  shell?: PluginShellBridge;
  /**
   * 宿主提供的通用服务。功能插件用它调用主程序的训练/赛事基础设施，
   * 而不必把主程序源码打进插件包。
   */
  services?: PluginHostServices;
}

/** 宿主通用服务（功能插件用；其它类型插件可忽略） */
export interface PluginHostServices {
  training?: {
    /** 当前已启用平台的赛事日历 */
    enabledCalendar?: () => Promise<unknown[]>;
    /** 虚拟参赛候选（由宿主训练引擎按用户画像筛选） */
    virtualChoices?: () => Promise<unknown>;
    /** 启动一场虚拟参赛 */
    startVirtual?: (input: { id?: unknown; accounts?: unknown }) => Promise<unknown>;
    /** 已启用的平台账号（按平台分组，供功能界面选择提交账号） */
    enabledAccounts?: () => Array<{ platform: string; handle: string }>;
    /** 全部限时训练会话（含虚拟参赛与模拟训练，由插件自行按 mode 过滤） */
    sessions?: () => unknown[];
    /** 单场限时训练摘要 */
    session?: (id: number) => unknown;
    /** 结束一场限时训练 */
    finishSession?: (id: number) => unknown;
    /** 补同步已结束的限时训练 */
    retrySession?: (id: number) => unknown;
    /** 设置当前正在计时的题目（identity=null 停止计时） */
    setSessionFocus?: (id: number, identity: unknown) => unknown;
  };
}

/** 功能插件服务端请求（宿主把相对路径解析好后交给插件） */
export interface PluginFeatureRequest {
  method: string;
  /** 相对 feature 挂载点的路径，如 '/choices' */
  path: string;
  query: Record<string, string | string[] | undefined>;
  body: unknown;
}

/** 功能插件服务端返回值：直接返回对象 = 200 JSON；也可指定状态码 */
export interface PluginFeatureResponse {
  status?: number;
  body?: unknown;
}

/** 功能插件的浏览器端挂载上下文 */
export interface PluginFeatureMountContext {
  featureId: string;
  pluginId: string;
  /** 从赛事卡片进入时带上的比赛 id */
  contestId?: string;
  /** 请求插件服务端接口的基地址，如 /api/features/virtual-contest */
  apiBase: string;
  /** 让宿主关闭功能弹窗 */
  onClose: () => void;
  /** 打开宿主的「本地编译运行」弹窗（桌面版；浏览器版会提示不可执行） */
  openLocalCodeRunner?: () => void;
}

/** 功能插件 createFeature() 的返回值 */
export interface PluginFeatureModule {
  /** 处理插件自己的服务端接口；路径相对 /api/features/<feature.id> */
  handle?: (request: PluginFeatureRequest) => PluginFeatureResponse | unknown | Promise<PluginFeatureResponse | unknown>;
}

export type CreateFeature = (ctx: PluginContext) => PluginFeatureModule | Promise<PluginFeatureModule>;

/** 同步参数（与 server/src/adapters/types.ts 的 FetchOptions 结构一致，只列插件常用的） */
export interface PluginFetchOptions {
  since?: string;
  cookie?: string;
  csrf?: string;
  ua?: string;
  knownExternalIds?: Set<string>;
  knownVerdicts?: Map<string, string>;
  knownProblemKeys?: Map<string, string>;
  maxSubmissions?: number;
  backfill?: boolean;
  backfillFromPage?: number;
  windowSince?: string;
  pageDelayMs?: number;
  /** 回传字段：本次是否因触及上限而截断 */
  truncated?: boolean;
  /** 回传字段：补全拉到的最深页码 */
  backfillReachedPage?: number;
  /** 回传字段：累计等待毫秒 */
  waitedMs?: number;
  [key: string]: unknown;
}

/** 一次提交（与 shared 的 NormalizedSubmission 同构） */
export interface PluginSubmission {
  externalId: string;
  remoteExternalId?: string;
  problem: {
    platform: string;
    problemKey: string;
    title: string;
    difficulty?: number;
    nativeDifficulty?: string;
    tags?: string[];
    url?: string;
  };
  verdict: 'AC' | 'WA' | 'TLE' | 'RE' | 'MLE' | 'CE' | 'SKIPPED';
  submittedAt: string;
  language?: string | null;
  context?: string | null;
}

/** 提交同步适配器 */
export interface PluginAdapter {
  /** 声明支持 knownExternalIds 过滤（整页已知即提前终止） */
  knownIdsFilter?: boolean;
  fetchUserSubmissions(handle: string, opts?: PluginFetchOptions): Promise<PluginSubmission[]>;
  problemUrl(problem: { problemKey: string; [k: string]: unknown }): string;
  checkAuth?(opts: {
    cookie: string;
    csrf?: string;
    handle?: string;
    ua?: string;
  }): Promise<{ ok: boolean; message: string }>;
  identify?(opts: {
    cookie: string;
    csrf?: string;
    ua?: string;
  }): Promise<{ ok: boolean; handle?: string; message: string; nickname?: string }>;
  /**
   * 入库前对本次拉到的新增行做增强（可选）。
   *
   * 典型用途是转发站去重：VJudge 转发的记录需要逐条问原站提交号，才能与原 OJ 自己那次提交
   * 认成同一条。同步层在 `fetchUserSubmissions` 之后、入库之前调用；失败不应让同步失败。
   */
  enrichSubmissions?(rows: PluginSubmission[]): Promise<void>;
}

/** 题库题目（与 server 的 BankProblem 同构） */
export interface PluginBankProblem {
  platform: string;
  problemKey: string;
  title: string;
  difficulty: number | null;
  nativeDifficulty: string | null;
  difficultyScale: string | null;
  url: string;
  tags: string[];
}

/** 题库拉取结果 */
export interface PluginBankResult {
  platform: string;
  problems: PluginBankProblem[];
  total: number | null;
  cursor?: { maxDocId: number; pcount: number };
}

/** 难度回填：单题元数据 */
export interface PluginProblemMeta {
  difficulty: number | null;
  nativeDifficulty: string | null;
  difficultyScale: string | null;
  tags: string[] | null;
  title: string | null;
  tagsUnavailable?: boolean;
  denied?: boolean;
  /**
   * 「**这道题**在本平台结构上没有元数据来源」（按题号形态判定，如牛客社区练习题的 UUID
   * 不是 ACM 题库 id）。回填器据此记终态并计 missing，而不是每轮重扫、每轮计 failed。
   * 与返回 null（未命中 / 请求失败）不同，调用它意味着不发请求也不用重试。
   */
  noSource?: boolean;
}

/** 赛事日历取数上下文（与 server/src/platform/types.ts 的 CalendarSourceContext 同构） */
export interface PluginCalendarContext {
  readCredential?: (platform: string) => { cookie: string; ua: string } | null;
}

/** 平台插件 createPlatform() 的返回值：**没有的能力直接不给** */
export interface PluginPlatformModule {
  adapter?: PluginAdapter;
  /** 拉题库 */
  bankFetcher?: (
    fetchFn: unknown,
    opts?: { max?: number; wantKeys?: ReadonlySet<string>; pageDelayMs?: number; [k: string]: unknown },
  ) => Promise<PluginBankResult>;
  /**
   * 难度回填：给定题号取该题元数据（返回 null = 未命中）。
   *
   * `ctx` 由回填器构造，插件用得到的是：`tables`（整表缓存，同一轮复用）、`wanted`（本轮目标题号）、
   * `fetchFn`（主程序节流后的 fetch）、`readCredential(platform)`（设置里保存的平台级凭据
   * `cookie.<id>` / `ua.<id>`，回填链路里读比赛页等非账号场景用）。
   */
  metaFetcher?: (problemKey: string, ctx: unknown) => Promise<PluginProblemMeta | null>;
  /** 赛事日历（第三参：需要登录态的日历源用它读平台级凭据） */
  calendar?: (fetchFn: typeof fetch, force: boolean, ctx?: PluginCalendarContext) => Promise<unknown[]>;
  /** 参赛记录能力声明（signal 与 participated.ts 的 ParticipationSignal 同义） */
  participation?: { signal: string; requiresCredential?: boolean };
  /** 题面抓取能力 */
  statement?: {
    support: 'ok' | 'gated' | 'blocked' | 'unsupported';
    extract?: (html: string) => string;
    unavailableReason?: string;
  };
  /** 设置页要渲染的账号凭据字段 */
  credentialFields?: CookieFieldDef[];
  /** 转发站映射（VJudge 题单导出用） */
  forwarding?: { vjudgeOj: string };
  /** 题号 → 比赛标识（赛后复盘据此把提交归因到比赛；不给 = 该平台的提交不参与归因） */
  contestIdOf?: (problemKey: string, url: string | null) => string | null;
  /** 比赛链接（与 contestIdOf 配对） */
  contestUrl?: (contestId: string) => string;
  /** 从题目链接解析本平台题号（可选；返回 null 表示不是本平台题目链接） */
  parseProblemUrl?: (url: string) => { problemKey: string; url?: string } | null;
  /** 该平台需要复刻的浏览器 User-Agent 字段键（设置页据此渲染 UA 输入框） */
  userAgentField?: string;
}

/** 平台插件的入口签名 */
export type CreatePlatform = (ctx: PluginContext) => PluginPlatformModule | Promise<PluginPlatformModule>;

/**
 * AI 提供商插件：只提供**设置页的预填模板**（名称 / 默认 baseURL / 模型列表）。
 *
 * 请求由主程序的 OpenAI 兼容客户端发出，API Key 不经过插件 —— 因此这里没有、也不接受
 * 「拿到 Key 再加工」之类的钩子（baseURL 归一化 / 额外请求头）。需要这些能力时应扩展
 * 主程序而不是插件接口。
 */
export type CreateProvider = (ctx: PluginContext) => Record<string, never> | Promise<Record<string, never>>;

/** 复习排期输入（与主程序一致；评分用 FSRS 口径 1–4） */
export interface PluginReviewScheduleInput {
  state: Record<string, unknown> | null;
  rating: 1 | 2 | 3 | 4;
  /** 复习时刻（由主程序提供，插件不得自己读时钟） */
  reviewedAt: string;
  requestRetention?: number;
}

export interface PluginReviewScheduleOutput {
  dueOn: string;
  stability?: number;
  difficulty?: number;
  intervalDays?: number;
}

/** 复习排期算法插件：**必须**是纯函数（同输入同输出，不读时钟/随机/网络） */
export type CreateScheduler = (ctx: PluginContext) => {
  schedule: (input: PluginReviewScheduleInput) => PluginReviewScheduleOutput;
} | Promise<{
  schedule: (input: PluginReviewScheduleInput) => PluginReviewScheduleOutput;
}>;

/** 平台元信息（插件清单里要写的形状） */
export type { PlatformMeta, CookieFieldDef };
