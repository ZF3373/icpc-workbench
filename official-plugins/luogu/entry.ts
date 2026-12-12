/**
 * 洛谷官方插件入口。
 *
 * 洛谷风控在各平台中最严（请求稍密即下发人机校验挑战），因此站点间隔取全表最严一档
 * （4s），适配器层另有 fetchWithChallenge 兜底。提交同步需要 `_uid` + `__client_id` Cookie。
 */
import type { PluginContext, PluginPlatformModule } from '../../shared/src/plugin/sdk.ts';
import { createLuoguAdapter } from '../../server/src/adapters/luogu.ts';
import { createHttpClient, PROD_RETRY, type HttpInit } from '../../server/src/adapters/http.ts';
import { fetchLuoguBank, type BankFetchOptions } from '../../server/src/adapters/problemBank.ts';
import { fetchLuoguContests } from '../../server/src/contests/luoguContests.ts';
import { COOKIE_FIELDS } from '../../shared/src/credentials.ts';
import { createPluginThrottledFetch } from '../common/throttle.ts';
import { createMetaFetcher } from '../common/meta.ts';
import { extractLuoguStatement } from '../common/statement.ts';
import manifest from './plugin.json';

export function createPlatform(ctx: PluginContext): PluginPlatformModule {
  const hosts = manifest.platform.hosts as Record<string, number>;
  const http = createHttpClient(createPluginThrottledFetch(hosts), PROD_RETRY);

  return {
    adapter: createLuoguAdapter(http) as unknown as PluginPlatformModule['adapter'],
    bankFetcher: (fetchFn, opts) => fetchLuoguBank(fetchFn as HttpInit, opts as BankFetchOptions | undefined),
    metaFetcher: createMetaFetcher('luogu', { dataDir: ctx.dataDir, hosts }),
    calendar: (fetchFn, force) => fetchLuoguContests(fetchFn, force),
    participation: { signal: 'joined-list', requiresCredential: true },
    statement: { support: 'ok', extract: extractLuoguStatement },
    credentialFields: COOKIE_FIELDS.luogu ?? [],
    forwarding: { vjudgeOj: '洛谷' },
    // 洛谷题号（P1001 / T123456）里没有可靠的比赛标识：与内置一致，不声明 contestIdOf，
    // 参赛归因走赛事日历时间窗（主程序侧逻辑）。
  };
}
