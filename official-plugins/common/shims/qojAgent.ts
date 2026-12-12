/**
 * 垫片：替换主程序的 `server/src/adapters/qojAgent.ts`（打包时由构建脚本重定向到这里）。
 *
 * 主程序里的同源代理是一套**进程内队列**（壳内 WebView 轮询 `/next` 领任务、`/result` 回传）。
 * 插件不能自带一份 —— 那会是另一个队列，壳根本不会来领。因此这里把调用转给主程序通过
 * `ctx.shell` 注入的桥。
 *
 * 错误类型要留意：主程序抛的是它自己的 `AgentUnavailableError` 实例，而适配器源码用
 * `instanceof` 判定「代理通道不可用 → 回退到凭据直连」。跨边界后 `instanceof` 会失效，
 * 所以这里按 `name` 识别并重新包成插件自己这个类。
 */

export type AgentPlatform = 'qoj' | 'vjudge';

export interface AgentPageResult {
  status: number;
  body: string;
  finalUrl?: string;
}

export class AgentUnavailableError extends Error {
  readonly platform: AgentPlatform;
  readonly reason: 'not-ready' | 'timeout';
  constructor(platform: AgentPlatform, reason: 'not-ready' | 'timeout', message: string) {
    super(message);
    this.name = 'AgentUnavailableError';
    this.platform = platform;
    this.reason = reason;
  }
}

interface ShellBridge {
  fetchPage(agent: AgentPlatform, url: string, timeoutMs?: number): Promise<AgentPageResult>;
  agentAlive(agent: AgentPlatform): boolean;
}

let bridge: ShellBridge | null = null;

/** 入口在 createPlatform() 里把 `ctx.shell` 交给这里（无壳环境传 null） */
export function __setShellBridge(b: ShellBridge | null): void {
  bridge = b;
}

const NO_SHELL: Record<AgentPlatform, string> = {
  qoj:
    'QOJ 助手窗口不可用（当前环境没有内嵌浏览器）：请在账号卡片里填 QOJ 用户名、整段 Cookie' +
    '（含 __Host-UOJSESSID 与 cf_clearance）和浏览器 User-Agent 后重试。',
  vjudge: 'VJudge 助手窗口不可用（当前环境没有内嵌浏览器）：请使用桌面版并保持软件打开后重试。',
};

/** 经助手窗口同源抓取一页（与主程序 fetchPageViaAgent 同签名） */
export async function fetchPageViaAgent(
  url: string,
  timeoutMs = 30_000,
  platform: AgentPlatform = 'qoj',
): Promise<AgentPageResult> {
  if (!bridge) throw new AgentUnavailableError(platform, 'not-ready', NO_SHELL[platform]);
  try {
    return await bridge.fetchPage(platform, url, timeoutMs);
  } catch (e) {
    if (e instanceof Error && e.name === 'AgentUnavailableError') {
      const reason = (e as { reason?: unknown }).reason === 'timeout' ? 'timeout' : 'not-ready';
      throw new AgentUnavailableError(platform, reason, e.message);
    }
    throw e;
  }
}

/** 助手窗口是否在线（与主程序 agentAlive 同签名） */
export function agentAlive(platform: AgentPlatform = 'qoj'): boolean {
  return bridge?.agentAlive(platform) ?? false;
}
