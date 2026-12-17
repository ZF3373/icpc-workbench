/**
 * QOJ 官方插件入口。
 *
 * 两条链路都要绕开 Cloudflare：
 * - **提交页**：`cf_clearance` 绑定签发客户端的 TLS 指纹，Node 侧重放必被拦 → 一律经桌面壳内嵌
 *   WebView 同源抓取（主程序通过 `ctx.shell` 注入；无壳时回退到「Cookie + UA 直连」并给出引导）。
 * - **难度回填**：读 ICPC/CCPC 公开榜单，必要时读 QOJ 比赛页 → 走强制 HTTP/1.1 的传输层
 *   （HTTP/2 恒被挑战）+ 平台级凭据 `ctx.readCredential('qoj')`。
 *
 * 适配器用 `instanceof AgentUnavailableError` 判定「代理不可用 → 回退直连」，所以打包时
 * `server/src/adapters/qojAgent.ts` 被替换成插件自己的垫片（见 common/shims/qojAgent.ts）。
 */
import type { PluginContext, PluginPlatformModule } from '../../shared/src/plugin/sdk.ts';
import { createQojAdapter } from '../../server/src/adapters/qoj.ts';
import { createHttpClient, PROD_RETRY } from '../../server/src/adapters/http.ts';
import { COOKIE_FIELDS, CREDENTIAL_UA_FIELDS } from '../../shared/src/credentials.ts';
import { qojTransportFetch } from '../common/qojTransport.ts';
import { createExtraMetaFetcher } from '../common/metaExtra.ts';
import { fetchQojContests, parseQojContestsPage } from '../../server/src/contests/qojContests.ts';
import { __setShellBridge, fetchPageViaAgent } from '../common/shims/qojAgent.ts';
import { __setDataDir } from '../common/shims/dataDir.ts';
import manifest from './plugin.json';

export function createPlatform(ctx: PluginContext): PluginPlatformModule {
  const hosts = manifest.platform.hosts as Record<string, number>;
  __setShellBridge(ctx.shell ?? null);
  __setDataDir(ctx.dataDir);

  // 直连回退与难度回填共用同一个 HTTP/1.1 + 节流传输层（同一个节奏桶，避免频率翻倍）
  const http = createHttpClient(qojTransportFetch(hosts), PROD_RETRY);

  return {
    adapter: createQojAdapter(http, {
      fetchPage: (url, timeoutMs) => fetchPageViaAgent(url, timeoutMs, 'qoj'),
    }) as unknown as PluginPlatformModule['adapter'],
    metaFetcher: createExtraMetaFetcher('qoj', { hosts }),
    // 赛事日历：优先走桌面壳同源代理（Cloudflare 把 cf_clearance 绑到签发客户端的 TLS 指纹，
    // Node 直连常被拦）；无壳 / 代理不可用时回退 HTTP/1.1 传输层（与提交同步共用同一节流桶）
    calendar: async (_fetchFn, force) => {
      if (ctx.shell?.agentAlive('qoj')) {
        try {
          const page = await ctx.shell.fetchPage('qoj', 'https://qoj.ac/contests', 30_000);
          if (page.status === 200) {
            const contests = parseQojContestsPage(page.body);
            if (contests.length > 0) return contests;
          }
        } catch {
          /* 代理异常 → 回退直连 */
        }
      }
      return fetchQojContests(qojTransportFetch(hosts), force);
    },
    participation: { signal: 'joined-list', requiresCredential: true },
    statement: { support: 'unsupported', unavailableReason: '该平台没有公开可抓的题面来源' },
    credentialFields: COOKIE_FIELDS.qoj ?? [],
    userAgentField: CREDENTIAL_UA_FIELDS.qoj,
    forwarding: { vjudgeOj: 'QOJ' },
    // 比赛题键两段均为纯数字（`2513-14301`）；普通题键（如 9242）不命中
    contestIdOf: (problemKey) => /^(\d+)-\d+$/.exec(problemKey)?.[1] ?? null,
    contestUrl: (contestId) => `https://qoj.ac/contest/${contestId}`,
  };
}
