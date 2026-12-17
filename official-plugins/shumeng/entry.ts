/**
 * 曙梦 OJ 官方插件入口（Hydro 系，oj.shumeng.tech）。
 *
 * 评测记录仅本人可见（需账号级 sid Cookie）；站点页面内嵌 window.UserContext，
 * 登录后可由凭据反查账号（清单 meta.identify = true）。
 */
import type { PluginContext, PluginPlatformModule } from '../../shared/src/plugin/sdk.ts';
import { createShumengAdapter } from '../../server/src/adapters/shumeng.ts';
import { createHttpClient, PROD_RETRY, type HttpInit } from '../../server/src/adapters/http.ts';
import { fetchShumengBank, type BankFetchOptions } from '../../server/src/adapters/problemBank.ts';
import { COOKIE_FIELDS } from '../../shared/src/credentials.ts';
import { createPluginThrottledFetch } from '../common/throttle.ts';
import { createExtraMetaFetcher } from '../common/metaExtra.ts';
import { fetchShumengContests } from '../../server/src/contests/shumengContests.ts';
import manifest from './plugin.json';

export function createPlatform(_ctx: PluginContext): PluginPlatformModule {
  const hosts = manifest.platform.hosts as Record<string, number>;
  const http = createHttpClient(createPluginThrottledFetch(hosts), PROD_RETRY);

  return {
    adapter: createShumengAdapter(http) as unknown as PluginPlatformModule['adapter'],
    bankFetcher: (fetchFn, opts) => fetchShumengBank(fetchFn as HttpInit, opts as BankFetchOptions | undefined),
    metaFetcher: createExtraMetaFetcher('shumeng', { hosts }),
    // 赛事日历：曙梦的 /contest 需登录（Hydro JSON 接口），从上下文读平台级 cookie.shumeng 影子值；
    // 未配置登录凭据时返回空表（不报失败）
    calendar: (fetchFn, force, ctx) =>
      fetchShumengContests(fetchFn, force, ctx?.readCredential?.('shumeng')?.cookie ?? ''),
    statement: { support: 'unsupported', unavailableReason: '该平台没有公开可抓的题面来源' },
    credentialFields: COOKIE_FIELDS.shumeng ?? [],
  };
}
