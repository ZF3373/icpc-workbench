/**
 * 力扣官方插件入口（仅力扣中国 leetcode.cn；国际版 GraphQL schema 不同，未接入）。
 *
 * 提交记录需登录 Cookie（LEETCODE_SESSION + csrftoken），题库与赛事日历匿名可访问。
 */
import type { PluginContext, PluginPlatformModule } from '../../shared/src/plugin/sdk.ts';
import { createLeetcodeAdapter } from '../../server/src/adapters/leetcode.ts';
import { createHttpClient, PROD_RETRY, type HttpInit } from '../../server/src/adapters/http.ts';
import { fetchLeetcodeBank, type BankFetchOptions } from '../../server/src/adapters/problemBank.ts';
import { fetchLeetcodeContests } from '../../server/src/contests/leetcodeContests.ts';
import { COOKIE_FIELDS } from '../../shared/src/credentials.ts';
import { createPluginThrottledFetch } from '../common/throttle.ts';
import { createExtraMetaFetcher } from '../common/metaExtra.ts';
import manifest from './plugin.json';

export function createPlatform(_ctx: PluginContext): PluginPlatformModule {
  const hosts = manifest.platform.hosts as Record<string, number>;
  const http = createHttpClient(createPluginThrottledFetch(hosts), PROD_RETRY);

  return {
    adapter: createLeetcodeAdapter(http) as unknown as PluginPlatformModule['adapter'],
    bankFetcher: (fetchFn, opts) => fetchLeetcodeBank(fetchFn as HttpInit, opts as BankFetchOptions | undefined),
    metaFetcher: createExtraMetaFetcher('leetcode', { hosts }),
    calendar: (fetchFn, force) => fetchLeetcodeContests(fetchFn, force),
    statement: { support: 'unsupported', unavailableReason: '该平台没有公开可抓的题面来源' },
    credentialFields: COOKIE_FIELDS.leetcode ?? [],
  };
}
