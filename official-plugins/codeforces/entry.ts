/**
 * Codeforces 官方插件入口。
 *
 * 能力实现全部来自主程序仓库里已经在用的同一份源码（打包成单文件 plugin.mjs）：
 * 适配器、题库拉取、赛事日历直接引用；难度回填与题面提取在 common/ 下各有一份同源实现。
 * 站点限速由插件自己带（见 common/throttle.ts），间隔与内置一致（CF 建议 ≤2 req/s → 取 2s）。
 */
import type { PluginContext, PluginPlatformModule } from '../../shared/src/plugin/sdk.ts';
import { createCodeforcesAdapter } from '../../server/src/adapters/codeforces.ts';
import { createHttpClient, PROD_RETRY, type HttpInit } from '../../server/src/adapters/http.ts';
import { fetchCodeforcesBank, type BankFetchOptions } from '../../server/src/adapters/problemBank.ts';
import { fetchCfContests } from '../../server/src/contests/cfContests.ts';
import { splitCodeforcesProblemKey } from '../../server/src/adapters/problemKey.ts';
import { isCfGymContestId } from '../../server/src/contests/problemSetShape.ts';
import { createPluginThrottledFetch } from '../common/throttle.ts';
import { createMetaFetcher } from '../common/meta.ts';
import manifest from './plugin.json';

export function createPlatform(ctx: PluginContext): PluginPlatformModule {
  const hosts = manifest.platform.hosts as Record<string, number>;
  // 适配器接口里没有 fetch 参数 → 插件必须自带节流层（与主程序同一个 HttpClient 封装）
  const http = createHttpClient(createPluginThrottledFetch(hosts), PROD_RETRY);

  return {
    // 适配器 / 题库 / 日历的返回结构与插件 SDK 的结构类型同构（同一份源码），
    // 这里只做类型收窄，不改行为。
    adapter: createCodeforcesAdapter(http) as unknown as PluginPlatformModule['adapter'],
    bankFetcher: (fetchFn, opts) => fetchCodeforcesBank(fetchFn as HttpInit, opts as BankFetchOptions | undefined),
    metaFetcher: createMetaFetcher('codeforces', { dataDir: ctx.dataDir, hosts }),
    calendar: (fetchFn, force) => fetchCfContests(fetchFn, force),
    participation: { signal: 'joined-list' },
    statement: {
      support: 'blocked',
      unavailableReason: 'Codeforces 的 HTML 页被 Cloudflare 拦截（API 不提供题面）',
    },
    forwarding: { vjudgeOj: 'CodeForces' },

    /** 题号 → 比赛号：纯数字题号优先信 URL（平台侧权威归属），否则走统一的拆分规则 */
    contestIdOf(problemKey, url) {
      if (/^\d+$/.test(problemKey)) {
        const fromUrl = url ? /codeforces\.com\/(?:contests?|gym)\/(\d+)/.exec(url) : null;
        if (fromUrl) return fromUrl[1]!;
      }
      return splitCodeforcesProblemKey(problemKey)?.contestId ?? null;
    },
    contestUrl(contestId) {
      return isCfGymContestId(contestId)
        ? `https://codeforces.com/gym/${contestId}`
        : `https://codeforces.com/contest/${contestId}`;
    },
  };
}
