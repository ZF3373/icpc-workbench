/**
 * DashOJ 官方插件入口（Hydro 系，dashoj.com）。
 *
 * 评测记录页对游客开放（可按用户名过滤），因此同步无需 Cookie。
 */
import type { PluginContext, PluginPlatformModule } from '../../shared/src/plugin/sdk.ts';
import { createDashojAdapter } from '../../server/src/adapters/dashoj.ts';
import { createHttpClient, PROD_RETRY, type HttpInit } from '../../server/src/adapters/http.ts';
import { fetchDashojBank, type BankFetchOptions } from '../../server/src/adapters/problemBank.ts';
import { fetchDashojContests } from '../../server/src/contests/dashojContests.ts';
import { createPluginThrottledFetch } from '../common/throttle.ts';
import { createExtraMetaFetcher } from '../common/metaExtra.ts';
import manifest from './plugin.json';

export function createPlatform(_ctx: PluginContext): PluginPlatformModule {
  const hosts = manifest.platform.hosts as Record<string, number>;
  const http = createHttpClient(createPluginThrottledFetch(hosts), PROD_RETRY);

  return {
    adapter: createDashojAdapter(http) as unknown as PluginPlatformModule['adapter'],
    bankFetcher: (fetchFn, opts) => fetchDashojBank(fetchFn as HttpInit, opts as BankFetchOptions | undefined),
    metaFetcher: createExtraMetaFetcher('dashoj', { hosts }),
    calendar: (fetchFn, force) => fetchDashojContests(fetchFn, force),
    statement: { support: 'unsupported', unavailableReason: '该平台没有公开可抓的题面来源' },
  };
}
