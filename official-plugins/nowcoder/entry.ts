/**
 * 牛客官方插件入口。
 *
 * 牛客自 2026-10 起是多来源：主站在线编程（gw-c.nowcoder.com）+ ACM 练习 + 竞赛提交
 * （ac.nowcoder.com），两个域名都要登记限速。题面部分题目页需登录，因此标 `gated`。
 */
import type { PluginContext, PluginPlatformModule } from '../../shared/src/plugin/sdk.ts';
import { createNowcoderAdapter } from '../../server/src/adapters/nowcoder.ts';
import { createHttpClient, PROD_RETRY, type HttpInit } from '../../server/src/adapters/http.ts';
import { fetchNowcoderBank, type BankFetchOptions } from '../../server/src/adapters/problemBank.ts';
import { fetchNowcoderContests } from '../../server/src/contests/nowcoderContests.ts';
import { createPluginThrottledFetch } from '../common/throttle.ts';
import { createMetaFetcher } from '../common/meta.ts';
import manifest from './plugin.json';

export function createPlatform(ctx: PluginContext): PluginPlatformModule {
  const hosts = manifest.platform.hosts as Record<string, number>;
  const http = createHttpClient(createPluginThrottledFetch(hosts), PROD_RETRY);

  return {
    adapter: createNowcoderAdapter(http) as unknown as PluginPlatformModule['adapter'],
    bankFetcher: (fetchFn, opts) => fetchNowcoderBank(fetchFn as HttpInit, opts as BankFetchOptions | undefined),
    metaFetcher: createMetaFetcher('nowcoder', { dataDir: ctx.dataDir, hosts }),
    calendar: (fetchFn, force) => fetchNowcoderContests(fetchFn, force),
    participation: { signal: 'joined-list' },
    statement: {
      support: 'gated',
      unavailableReason: '牛客部分题目页需登录（多数比赛题目页公开可读）',
    },
    forwarding: { vjudgeOj: '牛客' },
    // 牛客题号是纯数字 id，比赛信息不在题号里：与内置一致，不声明 contestIdOf。
  };
}
