/**
 * VJudge 官方插件入口（转发站）。
 *
 * 两处依赖主程序运行时：
 * - **记录接口**走桌面壳内嵌 WebView 同源代理（站点 Cloudflare 按 TLS 指纹拦 Node 直连），
 *   经 `ctx.shell` 注入；无壳环境适配器会给出明确引导。
 * - **题目映射**要问「本应用有没有接入这个 OJ」（`vjudgeIdentity.ts` 的 `listPlatforms()`），
 *   经 `ctx.listPlatforms()` 注入；打包时主程序的平台注册表被替换成插件自己的垫片。
 *
 * 转发去重：转发行需要逐条问原站提交号（`enrichSubmissions` 钩子），主程序同步层在入库前调用。
 */
import type { PluginContext, PluginPlatformModule, PluginSubmission } from '../../shared/src/plugin/sdk.ts';
import type { NormalizedSubmission } from '../../shared/src/index.ts';
import { createVjudgeAdapter, enrichVjudgeRemoteIds } from '../../server/src/adapters/vjudge.ts';
import { createHttpClient, PROD_RETRY } from '../../server/src/adapters/http.ts';
import { createPluginThrottledFetch } from '../common/throttle.ts';
import { fetchVjudgeContests } from '../../server/src/contests/vjudgeContests.ts';
import { __setShellBridge, fetchPageViaAgent } from '../common/shims/qojAgent.ts';
import { __setPlatformLister } from '../common/shims/platformRegistry.ts';
import manifest from './plugin.json';

export function createPlatform(ctx: PluginContext): PluginPlatformModule {
  const hosts = manifest.platform.hosts as Record<string, number>;
  __setShellBridge(ctx.shell ?? null);
  __setPlatformLister(ctx.listPlatforms ?? null);

  const http = createHttpClient(createPluginThrottledFetch(hosts), PROD_RETRY);
  const adapter = createVjudgeAdapter(http, {
    fetchPage: (url, timeoutMs) => fetchPageViaAgent(url, timeoutMs, 'vjudge'),
  });

  return {
    adapter: {
      ...adapter,
      // 入库前补原站提交号（只查本次新增的转发行；助手窗口不在线时直接跳过，不拖慢同步）
      enrichSubmissions: (rows: PluginSubmission[]) =>
        enrichVjudgeRemoteIds(rows as unknown as NormalizedSubmission[]),
    } as unknown as PluginPlatformModule['adapter'],
    // 赛事日历：/contest/data 公开 JSON（匿名可访问，无需登录/WebView）
    calendar: (fetchFn, force) => fetchVjudgeContests(fetchFn, force),
    statement: { support: 'unsupported', unavailableReason: '该平台没有公开可抓的题面来源' },
  };
}
