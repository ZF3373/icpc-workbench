/**
 * 计蒜客官方插件入口。
 *
 * 无公开 API：提交记录按「参加过的比赛」组织，需登录 Cookie 后逐赛拉取；题库走公开列表接口。
 * 比赛题键形如 `{contestId}-{problemId}`，因此能直接反解出比赛标识（参赛归因走 key-pattern）。
 */
import type { PluginContext, PluginPlatformModule } from '../../shared/src/plugin/sdk.ts';
import { createJisuankeAdapter } from '../../server/src/adapters/jisuanke.ts';
import { createHttpClient, PROD_RETRY, type HttpInit } from '../../server/src/adapters/http.ts';
import { fetchJisuankeBank, type BankFetchOptions } from '../../server/src/adapters/problemBank.ts';
import { fetchJisuankeContests } from '../../server/src/contests/jisuankeContests.ts';
import { COOKIE_FIELDS } from '../../shared/src/credentials.ts';
import { createPluginThrottledFetch } from '../common/throttle.ts';
import { createExtraMetaFetcher } from '../common/metaExtra.ts';
import manifest from './plugin.json';

export function createPlatform(_ctx: PluginContext): PluginPlatformModule {
  const hosts = manifest.platform.hosts as Record<string, number>;
  const http = createHttpClient(createPluginThrottledFetch(hosts), PROD_RETRY);

  return {
    adapter: createJisuankeAdapter(http) as unknown as PluginPlatformModule['adapter'],
    bankFetcher: (fetchFn, opts) => fetchJisuankeBank(fetchFn as HttpInit, opts as BankFetchOptions | undefined),
    metaFetcher: createExtraMetaFetcher('jisuanke', { hosts }),
    calendar: (fetchFn, force) => fetchJisuankeContests(fetchFn, force),
    participation: { signal: 'joined-list', requiresCredential: true },
    statement: { support: 'unsupported', unavailableReason: '该平台没有公开可抓的题面来源' },
    credentialFields: COOKIE_FIELDS.jisuanke ?? [],
    forwarding: { vjudgeOj: '计蒜客' },
    // 比赛题键 {contestId}-{problemId}；练习题键为 T1001 等形态，不命中
    contestIdOf: (problemKey) => /^(\d+)-/.exec(problemKey)?.[1] ?? null,
    contestUrl: (contestId) => `https://www.jisuanke.com/contest/${contestId}`,
  };
}
