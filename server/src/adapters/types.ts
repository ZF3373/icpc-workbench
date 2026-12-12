import type { NormalizedSubmission, PlatformId, Verdict } from '../../../shared/src/index.ts';

/**
 * 平台无公开提交 API 或反爬拦截时抛出。
 * 同步层识别该错误后，在结果中给出"引导手动导入"提示，而非视为同步失败。
 */
export class ManualImportRequiredError extends Error {
  readonly code = 'MANUAL_REQUIRED' as const;
  constructor(platform: string, reason: string) {
    super(`[${platform}] ${reason}`);
    this.name = 'ManualImportRequiredError';
  }
}

/** 同步失败的可解释分类码（同步中心状态与诊断导出用） */
export type SyncErrorCode =
  | 'auth_expired' // Cookie 过期 / 401/403（鉴权失效）
  | 'rate_limited' // HTTP 429/503 限流或风控
  | 'schema_changed' // 页面或接口结构变化导致解析失败
  | 'manual_required' // 平台无公开提交 API，需手动导入
  | 'invalid_account' // 账号输入格式不对（昵称当 UID 等）——用户可自行修复，与「页面结构变化」不同
  | 'network' // DNS/连接/超时等网络层错误
  | 'unknown';

/** 平台交互失败且可分类时抛出；同步层写入 sync_runs.error_code 供状态推导。 */
export class SyncError extends Error {
  constructor(readonly code: SyncErrorCode, message: string) {
    super(message);
    this.name = 'SyncError';
  }
}

export interface FetchOptions {
  /** 增量同步起点（ISO8601 UTC，平台支持时使用；不支持则忽略） */
  since?: string;
  /** 平台登录 Cookie（洛谷/牛客等需登录平台使用） */
  cookie?: string;
  /** 平台 CSRF token（历史遗留；同步请求均为 GET，无需用户提供） */
  csrf?: string;
  /**
   * 复刻浏览器 User-Agent（同步层按 settings 的 `ua.<platform>` 注入，缺省用适配器内置 UA）。
   *
   * 存在的理由：Cloudflare 的 cf_clearance 与「UA + IP + 浏览器指纹」绑定，
   * 服务端用与签发时不同的 UA 请求会被直接判为无效（实测 QOJ 必现 403 挑战）。
   * 因此这类平台需要用户把浏览器 UA 一并填入，适配器原样发送。
   * 注：仅浏览器标识可复刻，TLS/HTTP2 指纹无法在 Node 侧复刻。
   */
  ua?: string;
  /**
   * 库中已有的平台提交号集合（同步层注入）。
   * 拉取结果按新到旧排序的适配器可用它提前终止分页（整页已知 → 更旧的都在库中），
   * 并跳过已知条目，实现真实增量拉取。
   */
  knownExternalIds?: Set<string>;
  /**
   * 库中已有提交号 → 当前存储的 verdict（同步层注入，与 knownExternalIds 同源同键）。
   * 平台侧改判（评测中→终态、重判等）后，适配器可比对出「verdict 变了的已知行」并重发，
   * 由写入层刷新既有行——否则该行被 INSERT OR IGNORE 永久冻结在旧判定上。
   * 未注入时适配器应视已知行为无改判（维持跳过语义，兼容旧调用方）。
   */
  knownVerdicts?: Map<string, Verdict>;
  /**
   * 库中已有提交号 → 当前存储的题目键（同步层注入，与 knownExternalIds 同源同键）。
   * 平台侧改题号（洛谷比赛题赛后 T 号转正式 P 号等）后，适配器比对出「题号变了的已知行」
   * 并重发，由写入层重定向既有行——否则该提交被 INSERT OR IGNORE 永久指向失效的旧题行
   * （旧题号 URL 打不开、标题退化为题号），再次同步也修不回来。
   * 未注入或该行无题目键时适配器维持跳过语义（兼容旧调用方）。
   */
  knownProblemKeys?: Map<string, string>;
  /**
   * 库中「存储的 context 为空」的提交号集合（同步层注入，与 knownExternalIds 同源）。
   * 历史 bug（CF 适配器读错 participantType 位置）造成的老行 context 全空：上游能给出
   * 语境而库内缺失的已知行需要重发一次，由写入层 backfillContext 补上（与改判/改题号
   * 重发同一机制）。未注入时维持跳过语义（兼容旧调用方）。
   */
  knownMissingContext?: Set<string>;
  /** 分页间隔（毫秒），仅测试用：传 0 跳过限速 sleep，缺省由适配器自定（洛谷 300ms） */
  pageDelayMs?: number;
  /**
   * 单次同步最多拉取的「新增」提交数（同步层注入，默认 300）。
   * 适配器在新增条目达到该值时停止翻页，并通过 truncated 回传信号，
   * 同步层据此将本次标记为分批截断——下次同步自动进入补全模式继续拉取更早的历史，
   * 从而把原本一次性的全量拉取拆成多次小批量，避免触发平台风控封号。
   */
  maxSubmissions?: number;
  /**
   * 补全模式（同步层注入：上次同步被 truncated 时为 true）。
   * 为 true 时，适配器不应在「整页已知」处提前终止，而应跳过已知页继续向更旧翻页，
   * 以补全上次未拉完的早期历史；为 false/缺省时维持原增量早停行为。
   */
  backfill?: boolean;
  /**
   * 【适配器 → 同步层 回传】本次是否因触及 maxSubmissions 上限而提前停止。
   * 适配器在停止时置 true；同步层读取后决定是否推进 last_sync_at / 置 sync_truncated。
   * 作为 FetchOptions 上的可变 out 字段实现，避免改动 fetchUserSubmissions 的返回类型。
   */
  truncated?: boolean;
  /**
   * 【适配器 → 同步层 回传】本批**实际扫描到**的最后一行时刻（ISO8601 UTC，升序平台专用）。
   * 页预算耗尽却一行都没取到（扫描区间内全是已入库行）时回传：同步层据此把 last_sync_at
   * 停在扫描点，而不是推进到「当前时刻」——否则 (扫描点, now) 之间还没扫到的提交会被
   * 下一次的 12h 回看窗口漏掉，成为永久空洞（只置 truncated 而不回传本字段时同步层只能丢弃
   * 这个位置信息）。
   */
  scannedUntil?: string;
  /**
   * 补全续拉游标（同步层注入：platform_accounts.backfill_page）。
   * 页码型平台（洛谷/牛客/力扣/代码源）补全时从该页续拉更早历史，避免从头重扫已知页；
   * 缺省/1 表示从最新页开始。CF 用 from 偏移、AtCoder 用 since（升序续拉），不读此字段。
   */
  backfillFromPage?: number;
  /**
   * 【适配器 → 同步层 回传】本次补全拉到的最深页码，同步层存入 backfill_page 供下次续拉。
   * 仅页码型平台在补全模式下回写；自然结束时同步层会清空 backfill_page。
   */
  backfillReachedPage?: number;
  /**
   * 【适配器 → 同步层 回传】本次同步的限速等待总耗时（毫秒）。
   * 分页 sleep 与限流 Retry-After 等待均应累计到该字段，同步层写入 sync_runs.waited_ms。
   */
  waitedMs?: number;
  /**
   * 【适配器 → 同步层 回传】直连补充扫描（AtCoder Cookie 抓 own-submissions，见
   * atcoderDirect.ts）的补充条数。同步层把它合入 result.note 展示（「直连通道补充 N 条」）。
   */
  directScanAdded?: number;
  /**
   * 【适配器 → 同步层 回传】直连补充扫描**失败原因**（Cookie 失效/风控/网络）。
   * 直连是镜像路径的补充，失败不能让整次同步失败——同步层把它作为 note（而非 error）展示。
   */
  directScanNote?: string;
  /**
   * 直连补充扫描的整轮时间预算（毫秒，测试与调参用；缺省 25000）。
   * 直连是补充通道：连接整体不可用时宁可放弃剩余比赛，也不要把整次同步拖成几分钟。
   */
  directScanBudgetMs?: number;
  /**
   * 【适配器 → 同步层 回传】主通道降级说明：镜像（kenkoooo）不可达、已改走直连补充扫描。
   * 属 note 而非 error —— 本次同步仍算成功，但必须让用户知道「数据不全的原因」。
   */
  mirrorNote?: string;
  /**
   * 【适配器 → 同步层 回传】元信息（题目标题 / 难度字典）拉取失败，本次按题号入库。
   * 同上：降级说明，不能因为它让整次同步失败。
   */
  metaNote?: string;
  /**
   * 「仅同步最近 N 天」窗口起点（ISO8601 UTC，同步层仅在窗口模式下注入）。
   * 降序平台分页遇到早于该时间的提交时提前终止。与增量 since 严格区分：
   * 牛客等平台存在「提交早于上次同步时刻、却晚出现在列表」的真实场景，
   * 常规增量必须依赖 knownExternalIds 判重，绝不能做时间截断（会漏提交）。
   */
  windowSince?: string;
  /**
   * 计蒜客练习（题库）提交同步开关（同步层按 settings['jisuanke.practiceSync'] 注入）。
   * 缺省 = 开启（只有字面量 'false' 关闭）；关闭后仅同步比赛内提交（旧行为）。
   */
  practiceSync?: boolean;
}

/**
 * 平台适配器统一接口。
 * 新增平台只需实现本接口并在 adapters/index.ts 注册。
 */
export interface PlatformAdapter {
  readonly platform: PlatformId;

  /**
   * 声明支持 knownExternalIds 过滤（同步层才会注入该参数）。
   * 降序平台（CF/洛谷/牛客）用于「整页已知即提前终止」的真实增量；
   * AtCoder（升序）只用于跳过已入库行、不占单次上限预算（回看窗口重扫的旧行计入预算
   * 会让游标停滞），不做整页提前终止——升序扫描必须走到头才能发现新行。
   */
  readonly knownIdsFilter?: boolean;

  /**
   * 拉取用户在平台上的提交记录（含题目信息），输出统一结构。
   * @param handle 平台用户名 / uid
   * @param opts.since / opts.cookie / opts.csrf 同步参数（同步层从 settings 注入）
   * @param opts.maxSubmissions 单次拉取新增上限（分批防封号）；触及上限时置 opts.truncated=true
   * @param opts.backfill 补全模式：跳过已知页继续向更旧翻页，不因整页已知而提前终止
   */
  fetchUserSubmissions(
    handle: string,
    opts?: FetchOptions,
  ): Promise<NormalizedSubmission[]>;

  /** 构造题目跳转链接（桌面挂件 / 计划任务跳转使用）。 */
  problemUrl(problem: {
    problemKey: string;
    [k: string]: unknown;
  }): string;

  /**
   * 校验登录凭据（需登录平台实现；公开 API 平台无需实现）。
   * 设置页「检测 Cookie」按钮调用，用于在同步前发现 Cookie 过期。
   * @param opts.handle 已绑定账号的用户名/uid（设置页注入）：检测需访问"自己的"数据页时使用
   * @param opts.ua     复刻浏览器 User-Agent（设置页/同步层注入，见 FetchOptions.ua）
   */
  checkAuth?(opts: {
    cookie: string;
    csrf?: string;
    handle?: string;
    ua?: string;
  }): Promise<{ ok: boolean; message: string }>;

  /**
   * 由登录凭据**反查该凭据属于哪个账号**（返回可绑定/可同步的 handle）。
   *
   * 与 checkAuth 的区别：checkAuth 只回答「这份凭据还能用吗」，identify 回答
   * 「这份凭据是谁的」——用于把「登录了但不知道账号名」的场景接成一条顺路流程。
   * PTA 是典型：handle 是 19 位数字 userId，让用户自己抄一遍几乎必出错，
   * 而站点本来就提供了「当前登录用户」接口，登录成功即可直接拿到 id。
   *
   * 未实现 = 该平台无法自动识别，调用方应回退到用户手填。
   * 返回的 handle 应可直接交给 fetchUserSubmissions（PTA 这里是数字 userId）。
   */
  identify?(opts: {
    cookie: string;
    csrf?: string;
    ua?: string;
  }): Promise<{ ok: boolean; handle?: string; nickname?: string; message: string }>;

  /**
   * 入库前对本次拉到的新增行做增强（可选，同步层在 fetchUserSubmissions 之后调用）。
   *
   * 典型用途是转发站去重：VJudge 转发的记录要逐条问原站提交号，才能与原 OJ 自己那次提交
   * 认成同一条（见 vjudge.ts 的 enrichVjudgeRemoteIds）。失败不应让同步失败。
   */
  enrichSubmissions?(rows: NormalizedSubmission[]): Promise<void>;
}
