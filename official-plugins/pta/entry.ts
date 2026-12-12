/**
 * PTA（拼题A / pintia.cn）官方插件入口。
 *
 * 账号名是 19 位数字 userId，站点提供「当前登录用户」接口 → 可由凭据反查账号（清单 meta.identify）。
 * 公开题集的难度字段实测恒为 0（教师未标注），因此**不提供难度回填**（与内置口径一致）。
 */
import type { PluginContext, PluginPlatformModule } from '../../shared/src/plugin/sdk.ts';
import { createPtaAdapter } from '../../server/src/adapters/pta.ts';
import { createHttpClient, PROD_RETRY, type HttpInit } from '../../server/src/adapters/http.ts';
import { fetchPtaBank, type BankFetchOptions } from '../../server/src/adapters/problemBank.ts';
import { fetchPtaContests } from '../../server/src/contests/ptaContests.ts';
import { COOKIE_FIELDS } from '../../shared/src/credentials.ts';
import { createPluginThrottledFetch } from '../common/throttle.ts';
import manifest from './plugin.json';

export function createPlatform(_ctx: PluginContext): PluginPlatformModule {
  const hosts = manifest.platform.hosts as Record<string, number>;
  const http = createHttpClient(createPluginThrottledFetch(hosts), PROD_RETRY);

  return {
    adapter: createPtaAdapter(http) as unknown as PluginPlatformModule['adapter'],
    bankFetcher: (fetchFn, opts) => fetchPtaBank(fetchFn as HttpInit, opts as BankFetchOptions | undefined),
    calendar: (fetchFn, force) => fetchPtaContests(fetchFn, force),
    statement: { support: 'unsupported', unavailableReason: '该平台没有公开可抓的题面来源' },
    credentialFields: COOKIE_FIELDS.pta ?? [],
  };
}
