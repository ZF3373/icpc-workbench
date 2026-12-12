/**
 * AtCoder 官方插件入口。
 *
 * 提交同步走社区镜像 kenkoooo（无需登录）；配置 REVEL_SESSION Cookie 后额外直连官网抓
 * 「我的提交」页，补上镜像迟迟未收录的赛后补题/练习提交。
 * 难度回填不接洛谷 AT 镜像标签桥（见 common/meta.ts 文件头），标签恒为 null。
 */
import type { PluginContext, PluginPlatformModule } from '../../shared/src/plugin/sdk.ts';
import { createAtcoderAdapter } from '../../server/src/adapters/atcoder.ts';
import { createHttpClient, PROD_RETRY, type HttpInit } from '../../server/src/adapters/http.ts';
import { fetchAtcoderBank, type BankFetchOptions } from '../../server/src/adapters/problemBank.ts';
import { fetchAtcoderContests } from '../../server/src/contests/atcoderContests.ts';
import { COOKIE_FIELDS } from '../../shared/src/credentials.ts';
import { createPluginThrottledFetch } from '../common/throttle.ts';
import { createMetaFetcher } from '../common/meta.ts';
import { extractAtcoderStatement } from '../common/statement.ts';
import manifest from './plugin.json';

export function createPlatform(ctx: PluginContext): PluginPlatformModule {
  const hosts = manifest.platform.hosts as Record<string, number>;
  const http = createHttpClient(createPluginThrottledFetch(hosts), PROD_RETRY);

  return {
    // 适配器要一个资源缓存目录（kenkoooo 的 problems.json / problem-models.json，24h 缓存）
    adapter: createAtcoderAdapter(ctx.dataDir, http) as unknown as PluginPlatformModule['adapter'],
    bankFetcher: (fetchFn, opts) => fetchAtcoderBank(fetchFn as HttpInit, opts as BankFetchOptions | undefined),
    metaFetcher: createMetaFetcher('atcoder', { dataDir: ctx.dataDir, hosts }),
    calendar: (fetchFn, force) => fetchAtcoderContests(fetchFn, force),
    participation: { signal: 'joined-list' },
    statement: { support: 'ok', extract: extractAtcoderStatement },
    credentialFields: COOKIE_FIELDS.atcoder ?? [],
    forwarding: { vjudgeOj: 'AtCoder' },

    /** 题号里没有比赛信息 → 只能从 URL 取 */
    contestIdOf(_problemKey, url) {
      const m = url ? /atcoder\.jp\/contests\/([^/]+)\//.exec(url) : null;
      return m ? m[1]! : null;
    },
    contestUrl(contestId) {
      return `https://atcoder.jp/contests/${contestId}`;
    },
  };
}
