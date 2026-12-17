/**
 * 测试夹具：把 12 个 OJ 注册成**插件来源**的平台条目（等价于「官方插件全部装好」）。
 *
 * 主程序不再内置任何 OJ（`server/src/platform/builtin.ts` 已删除，`shared/src/platforms`
 * 只剩类型），生产进程一个平台都不注册。既有测试需要一个带平台的运行时才能继续覆盖
 * 同步 / 题库 / 回填 / 赛事 / 设置等链路，所以这里按**与插件完全相同的形状**组装条目：
 * 元信息取自 `fixturePlatformDefs.ts`，能力取自 `server/src` 里的实现（这些实现同时是
 * 官方插件的打包源码）。
 *
 * 用法：`node --import ./test/setup.ts --test ...`（见 package.json 的 test 脚本）会在每个
 * 测试进程启动时注册一次；个别测试想显式调用也可以直接 import `registerFixturePlatforms`。
 * 注册是幂等的：同一个插件 id 重复注册会覆盖自己的条目。
 */
import { COOKIE_FIELDS, CREDENTIAL_UA_FIELDS } from '../../../shared/src/credentials.ts';
import { FIXTURE_PLATFORM_DEFS } from './fixturePlatformDefs.ts';
import { createAtcoderAdapter } from '../../src/adapters/atcoder.ts';
import { createCodeforcesAdapter } from '../../src/adapters/codeforces.ts';
import { createDaimayuanAdapter } from '../../src/adapters/daimayuan.ts';
import { createDashojAdapter } from '../../src/adapters/dashoj.ts';
import { createJisuankeAdapter } from '../../src/adapters/jisuanke.ts';
import { createLeetcodeAdapter } from '../../src/adapters/leetcode.ts';
import { createLuoguAdapter } from '../../src/adapters/luogu.ts';
import { createNowcoderAdapter } from '../../src/adapters/nowcoder.ts';
import { createPtaAdapter } from '../../src/adapters/pta.ts';
import { createQojAdapter } from '../../src/adapters/qoj.ts';
import { createShumengAdapter } from '../../src/adapters/shumeng.ts';
import { createVjudgeAdapter } from '../../src/adapters/vjudge.ts';
import { fetchPageViaAgent } from '../../src/adapters/qojAgent.ts';
import { createHttpClient, PROD_RETRY } from '../../src/adapters/http.ts';
import type { PlatformAdapter } from '../../src/adapters/types.ts';
import {
  fetchAtcoderBank,
  fetchCodeforcesBank,
  fetchDaimayuanBank,
  fetchDashojBank,
  fetchJisuankeBank,
  fetchLeetcodeBank,
  fetchLuoguBank,
  fetchNowcoderBank,
  fetchPtaBank,
  fetchShumengBank,
} from '../../src/adapters/problemBank.ts';
import { qojTransportFetch } from '../../src/net/qojTransport.ts';
import { registerHostIntervals, throttledFetch } from '../../src/net/hostThrottle.ts';
import { fetchAtcoderContests } from '../../src/contests/atcoderContests.ts';
import { fetchCfContests } from '../../src/contests/cfContests.ts';
import { fetchDaimayuanContests } from '../../src/contests/daimayuanContests.ts';
import { fetchDashojContests } from '../../src/contests/dashojContests.ts';
import { fetchJisuankeContests } from '../../src/contests/jisuankeContests.ts';
import { fetchLeetcodeContests } from '../../src/contests/leetcodeContests.ts';
import { fetchLuoguContests } from '../../src/contests/luoguContests.ts';
import { fetchNowcoderContests } from '../../src/contests/nowcoderContests.ts';
import { fetchPtaContests } from '../../src/contests/ptaContests.ts';
import { fetchQojContests } from '../../src/contests/qojContests.ts';
import { fetchShumengContests } from '../../src/contests/shumengContests.ts';
import { fetchVjudgeContests } from '../../src/contests/vjudgeContests.ts';
import { registerPlatform } from '../../src/platform/registry.ts';
import '../../src/platform/index.ts'; // 安装「平台运行时 ↔ DB」桥：建测试库时据此登记 platforms 行
import type {
  BankFetcher,
  CalendarSource,
  PlatformCapabilities,
  PlatformEntry,
} from '../../src/platform/types.ts';
import { fetchBuiltinProblemMeta } from '../../src/analysis/difficultyBackfill.ts';
import { splitCodeforcesProblemKey } from '../../src/adapters/problemKey.ts';
import { isCfGymContestId } from '../../src/contests/problemSetShape.ts';

/** 夹具条目的「插件 id」（与官方插件无关，仅用于注册表的同来源覆盖判定） */
export const FIXTURE_PLUGIN_ID = 'test-fixture';

/** 平台 id → VJudge 上的 OJ 字面量（原 shared 的 VJUDGE_OJ_OF_PLATFORM，搬来测试里） */
const VJUDGE_OJ_OF_PLATFORM: Record<string, string> = {
  codeforces: 'CodeForces',
  atcoder: 'AtCoder',
  luogu: '洛谷',
  nowcoder: '牛客',
  jisuanke: '计蒜客',
  daimayuan: '代码源',
  qoj: 'QOJ',
};

/** 不提供难度回填能力的平台（与官方插件一致：VJudge 是转发站、PTA 公开题集难度恒为 0） */
const NO_META_FETCHER = new Set(['vjudge', 'pta']);

function createAdapterFactories(dataDir: string | undefined): Record<string, () => PlatformAdapter> {
  const http = createHttpClient(throttledFetch, PROD_RETRY);
  return {
    codeforces: () => createCodeforcesAdapter(http),
    atcoder: () => createAtcoderAdapter(dataDir, http),
    luogu: () => createLuoguAdapter(http),
    nowcoder: () => createNowcoderAdapter(http),
    pta: () => createPtaAdapter(http),
    vjudge: () =>
      createVjudgeAdapter(http, {
        fetchPage: (url, timeoutMs) => fetchPageViaAgent(url, timeoutMs, 'vjudge'),
      }),
    daimayuan: () => createDaimayuanAdapter(http),
    dashoj: () => createDashojAdapter(http),
    shumeng: () => createShumengAdapter(http),
    leetcode: () => createLeetcodeAdapter(http),
    jisuanke: () => createJisuankeAdapter(http),
    qoj: () =>
      createQojAdapter(createHttpClient(qojTransportFetch(), PROD_RETRY), {
        fetchPage: (url, timeoutMs) => fetchPageViaAgent(url, timeoutMs),
      }),
  };
}

const BANK_FETCHERS: Record<string, BankFetcher> = {
  codeforces: fetchCodeforcesBank,
  atcoder: fetchAtcoderBank,
  luogu: fetchLuoguBank,
  nowcoder: fetchNowcoderBank,
  leetcode: fetchLeetcodeBank,
  jisuanke: fetchJisuankeBank,
  daimayuan: fetchDaimayuanBank,
  dashoj: fetchDashojBank,
  shumeng: fetchShumengBank,
  pta: fetchPtaBank,
};

const CALENDAR_SOURCES: Record<string, CalendarSource> = {
  codeforces: fetchCfContests,
  atcoder: fetchAtcoderContests,
  luogu: fetchLuoguContests,
  nowcoder: fetchNowcoderContests,
  jisuanke: fetchJisuankeContests,
  dashoj: fetchDashojContests,
  pta: fetchPtaContests,
  daimayuan: fetchDaimayuanContests,
  leetcode: fetchLeetcodeContests,
  qoj: fetchQojContests,
  shumeng: (fetchFn, force, ctx) =>
    fetchShumengContests(fetchFn, force, ctx?.readCredential?.('shumeng')?.cookie ?? ''),
  vjudge: fetchVjudgeContests,
};

const PARTICIPATION_SIGNALS: Record<string, { signal: string; requiresCredential?: boolean }> = {
  codeforces: { signal: 'joined-list' },
  atcoder: { signal: 'joined-list' },
  luogu: { signal: 'joined-list', requiresCredential: true },
  nowcoder: { signal: 'joined-list' },
  jisuanke: { signal: 'joined-list', requiresCredential: true },
  qoj: { signal: 'joined-list' },
};

/**
 * 题号 → 比赛标识 / 比赛链接。
 *
 * 主程序里的 `contestIdOf` / `contestUrl` 只认注册表上的插件能力（平台全部来自插件后，
 * 那边按平台 id 写的分支不再可达），所以夹具必须与官方插件一样声明这两个钩子，
 * 否则参赛推导会整体失效。规则与 official-plugins 下各平台的 entry.ts 逐字一致。
 */
const CONTEST_RULES: Record<
  string,
  {
    contestIdOf?: (problemKey: string, url: string | null) => string | null;
    contestUrl?: (contestId: string) => string;
  }
> = {
  codeforces: {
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
  },
  atcoder: {
    contestIdOf(_problemKey, url) {
      const m = url ? /atcoder\.jp\/contests\/([^/]+)\//.exec(url) : null;
      return m ? m[1]! : null;
    },
    contestUrl(contestId) {
      return `https://atcoder.jp/contests/${contestId}`;
    },
  },
  jisuanke: {
    contestIdOf: (problemKey) => /^(\d+)-/.exec(problemKey)?.[1] ?? null,
    contestUrl: (contestId) => `https://www.jisuanke.com/contest/${contestId}`,
  },
  qoj: {
    contestIdOf: (problemKey) => /^(\d+)-\d+$/.exec(problemKey)?.[1] ?? null,
    contestUrl: (contestId) => `https://qoj.ac/contest/${contestId}`,
  },
};

const STATEMENTS: Record<string, { support: 'ok' | 'gated' | 'blocked'; reason?: string }> = {
  atcoder: { support: 'ok' },
  luogu: { support: 'ok' },
  nowcoder: { support: 'gated', reason: '牛客部分题目页需登录（多数比赛题目页公开可读）' },
  codeforces: {
    support: 'blocked',
    reason: 'Codeforces 的 HTML 页被 Cloudflare 拦截（API 不提供题面）',
  },
};

const UNSUPPORTED_STATEMENT_REASON = '该平台没有公开可抓的题面来源';

export interface FixtureRegistration {
  registered: number;
  rejected: Array<{ id: string; error: string }>;
}

let registered: FixtureRegistration | null = null;
let registeredWithDataDir: string | undefined | symbol = Symbol('unset');

/**
 * 注册全部夹具平台（幂等；dataDir 变化时重新注册，让适配器拿到真实资源缓存目录）。
 *
 * 站点限速同样走插件路径：`registerHostIntervals` 把各平台的 `hosts` 并入运行时覆盖表
 * （主程序的 `HOST_MIN_INTERVAL_MS` 里已不再有任何平台域名）。
 */
export function registerFixturePlatforms(opts: { dataDir?: string } = {}): FixtureRegistration {
  if (registered && registeredWithDataDir === opts.dataDir) return registered;
  registeredWithDataDir = opts.dataDir;
  const adapterFactories = createAdapterFactories(opts.dataDir);
  const result: FixtureRegistration = { registered: 0, rejected: [] };
  const allHosts: Record<string, number> = {};
  for (const def of FIXTURE_PLATFORM_DEFS) {
    const id = def.meta.id;
    for (const [host, ms] of Object.entries(def.hosts)) allHosts[host] = ms;
    const caps: PlatformCapabilities = {
      credentialFields: COOKIE_FIELDS[id as keyof typeof COOKIE_FIELDS],
      userAgentField: CREDENTIAL_UA_FIELDS[id as keyof typeof CREDENTIAL_UA_FIELDS],
      forwarding: VJUDGE_OJ_OF_PLATFORM[id] ? { vjudgeOj: VJUDGE_OJ_OF_PLATFORM[id] } : undefined,
      adapter: adapterFactories[id]?.(),
    };
    const bank = BANK_FETCHERS[id];
    if (bank) caps.bankFetcher = bank;
    const cal = CALENDAR_SOURCES[id];
    if (cal) caps.calendar = cal;
    const part = PARTICIPATION_SIGNALS[id];
    if (part) caps.participation = part;
    const contestRules = CONTEST_RULES[id];
    if (contestRules?.contestIdOf) caps.contestIdOf = contestRules.contestIdOf;
    if (contestRules?.contestUrl) caps.contestUrl = contestRules.contestUrl;
    const st = STATEMENTS[id];
    caps.statement = st
      ? { support: st.support, unavailableReason: st.reason }
      : { support: 'unsupported', unavailableReason: UNSUPPORTED_STATEMENT_REASON };
    if (!NO_META_FETCHER.has(id)) {
      caps.metaFetcher = async (problemKey, ctx) =>
        (await fetchBuiltinProblemMeta(id, problemKey, ctx as never)) as never;
    }
    const entry: PlatformEntry = {
      id,
      meta: def.meta,
      color: def.color,
      hosts: def.hosts,
      autoContinueDelayMs: def.autoContinueDelayMs,
      origin: { kind: 'plugin', pluginId: FIXTURE_PLUGIN_ID },
      caps,
    };
    const r = registerPlatform(entry);
    if (r.ok) result.registered += 1;
    else result.rejected.push({ id, error: r.error ?? 'unknown' });
  }
  registerHostIntervals(allHosts);
  registered = result;
  return result;
}

/** 测试用：允许重新注册（清空一次性标记，不动注册表内容） */
export function __resetFixtureRegistration(): void {
  registered = null;
  registeredWithDataDir = Symbol('unset');
}
