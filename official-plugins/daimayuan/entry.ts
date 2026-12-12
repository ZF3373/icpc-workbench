/**
 * 代码源官方插件入口（Hydro 系，bs.daimayuan.top）。
 *
 * 评测记录页需登录（会话 Cookie sid），题库与赛事日历公开。
 */
import type { PluginContext, PluginPlatformModule } from '../../shared/src/plugin/sdk.ts';
import { createDaimayuanAdapter } from '../../server/src/adapters/daimayuan.ts';
import { createHttpClient, PROD_RETRY, type HttpInit } from '../../server/src/adapters/http.ts';
import { fetchDaimayuanBank, type BankFetchOptions } from '../../server/src/adapters/problemBank.ts';
import { fetchDaimayuanContests } from '../../server/src/contests/daimayuanContests.ts';
import { COOKIE_FIELDS } from '../../shared/src/credentials.ts';
import { createPluginThrottledFetch } from '../common/throttle.ts';
import { createExtraMetaFetcher } from '../common/metaExtra.ts';
import manifest from './plugin.json';

export function createPlatform(_ctx: PluginContext): PluginPlatformModule {
  const hosts = manifest.platform.hosts as Record<string, number>;
  const http = createHttpClient(createPluginThrottledFetch(hosts), PROD_RETRY);

  return {
    adapter: createDaimayuanAdapter(http) as unknown as PluginPlatformModule['adapter'],
    bankFetcher: (fetchFn, opts) => fetchDaimayuanBank(fetchFn as HttpInit, opts as BankFetchOptions | undefined),
    metaFetcher: createExtraMetaFetcher('daimayuan', { hosts }),
    calendar: (fetchFn, force) => fetchDaimayuanContests(fetchFn, force),
    statement: { support: 'unsupported', unavailableReason: '该平台没有公开可抓的题面来源' },
    credentialFields: COOKIE_FIELDS.daimayuan ?? [],
    forwarding: { vjudgeOj: '代码源' },
  };
}
