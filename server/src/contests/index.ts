import { PLATFORMS, type ContestInfo, type PlatformId } from '../../../shared/src/index.ts';
import { fetchAtcoderContests } from './atcoderContests.ts';
import { fetchCfContests } from './cfContests.ts';
import { fetchDaimayuanContests } from './daimayuanContests.ts';
import { fetchDashojContests } from './dashojContests.ts';
import { fetchJisuankeContests } from './jisuankeContests.ts';
import { fetchLeetcodeContests } from './leetcodeContests.ts';
import { fetchLuoguContests } from './luoguContests.ts';
import { fetchNowcoderContests } from './nowcoderContests.ts';
import { fetchPtaContests } from './ptaContests.ts';
import { throttledFetch } from '../net/hostThrottle.ts';

/**
 * 多平台赛事聚合：Codeforces / AtCoder / 洛谷 / 牛客 / 计蒜客 / DashOJ / PTA / 代码源 / LeetCode。
 * 单一数据源失败只降级跳过（记入 failures），全部失败才报错。
 */

export type ContestPhase = 'upcoming' | 'running' | 'finished';

/** 按开始时间 + 时长推导阶段（AtCoder / 洛谷数据源无 phase 字段，统一用时间推导） */
export function contestPhase(c: ContestInfo, now = Date.now()): ContestPhase | null {
  if (!c.startTimeIso) return null;
  const start = new Date(c.startTimeIso).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(c.durationMinutes) || c.durationMinutes < 0) return null;
  const end = start + c.durationMinutes * 60_000;
  if (now < start) return 'upcoming';
  if (now < end) return 'running';
  return 'finished';
}

export interface AllContests {
  contests: ContestInfo[];
  /** 拉取失败的平台 → 错误信息（其余平台正常返回时仅降级提示） */
  failures: Partial<Record<PlatformId, string>>;
}

/** 聚合器覆盖的平台与对应 fetcher，**顺序必须一致**（allSettled 的结果按索引回填 failures） */
const SOURCES: ReadonlyArray<{ platform: PlatformId; fetch: (f: typeof fetch, force: boolean) => Promise<ContestInfo[]> }> = [
  { platform: 'codeforces', fetch: fetchCfContests },
  { platform: 'atcoder', fetch: fetchAtcoderContests },
  { platform: 'luogu', fetch: fetchLuoguContests },
  { platform: 'nowcoder', fetch: fetchNowcoderContests },
  { platform: 'jisuanke', fetch: fetchJisuankeContests },
  { platform: 'dashoj', fetch: fetchDashojContests },
  { platform: 'pta', fetch: fetchPtaContests },
  { platform: 'daimayuan', fetch: fetchDaimayuanContests },
  { platform: 'leetcode', fetch: fetchLeetcodeContests },
];

/**
 * 本聚合器覆盖赛事日历的平台。与平台定义的 `hasCalendar` 能力开关必须一致
 * （测试断言两边相等）：定义决定界面是否展示该平台的赛程，这里决定实际拉取哪个源，
 * 两边漂移会出现「界面能筛、列表却永远是空」或反之。
 */
export const CALENDAR_SOURCE_PLATFORMS: ReadonlySet<PlatformId> = new Set(SOURCES.map((s) => s.platform));

export async function fetchAllContests(
  fetchFn: typeof fetch = throttledFetch,
  force = false,
): Promise<AllContests> {
  // 始终拉全部来源（不按「已启用的平台」裁剪）：结果会整份写入日历缓存，
  // 而缓存还被赛后复盘（按时间窗归因历史比赛）与关注赛事改期使用；
  // 「未启用的平台不出现在赛事中心」在路由层按浏览结果过滤。
  const results = await Promise.allSettled(SOURCES.map((s) => s.fetch(fetchFn, force)));
  const contests: ContestInfo[] = [];
  const failures: AllContests['failures'] = {};
  results.forEach((r, i) => {
    const platform = SOURCES[i]!.platform;
    if (r.status === 'fulfilled') contests.push(...r.value);
    else failures[platform] = (r.reason as Error)?.message ?? String(r.reason);
  });
  if (contests.length === 0) {
    throw new Error(
      Object.entries(failures)
        .map(([p, m]) => `${p}: ${m}`)
        .join('；') || '全部赛事数据源拉取失败',
    );
  }
  return { contests, failures };
}

export interface ContestFilter {
  type: ContestPhase;
  platform?: PlatformId;
  limit?: number;
  offset?: number;
  query?: string;
  category?: string;
}

/** 先筛选排序再分页，搜索不能只在默认首屏的几十场中查找。 */
export function browseContests(all: ContestInfo[], filter: ContestFilter): { contests: ContestInfo[]; total: number; categories: string[] } {
  const now = Date.now();
  const limit = Number.isFinite(filter.limit) ? Math.min(100, Math.max(1, Math.floor(filter.limit!))) : 20;
  const offset = Number.isFinite(filter.offset) ? Math.max(0, Math.floor(filter.offset!)) : 0;
  const normalize = (text: string) => text.normalize('NFKC').toLocaleLowerCase();
  const terms = normalize(filter.query ?? '').trim().split(/\s+/).filter(Boolean);
  const base = all
    .filter((c) => contestPhase(c, now) === filter.type)
    .filter((c) => !filter.platform || c.platform === filter.platform);
  const categories = [...new Set(base.map(c => c.category))].sort((a, b) => a.localeCompare(b));
  const matching = base
    .filter(c => !filter.category || c.category === filter.category)
    .filter(c => {
      const text = normalize([c.name, c.id, c.platform, PLATFORMS.find(p => p.id === c.platform)?.name, c.category].join(' '));
      return terms.every(term => text.includes(term));
    })
    .sort((a, b) => {
      if (filter.type === 'upcoming') {
        return new Date(a.startTimeIso!).getTime() - new Date(b.startTimeIso!).getTime();
      }
      const endA = new Date(a.startTimeIso!).getTime() + a.durationMinutes * 60_000;
      const endB = new Date(b.startTimeIso!).getTime() + b.durationMinutes * 60_000;
      return filter.type === 'running' ? endA - endB : endB - endA;
    });
  return { contests: matching.slice(offset, offset + limit), total: matching.length, categories };
}

export function selectContests(all: ContestInfo[], filter: ContestFilter): ContestInfo[] {
  return browseContests(all, filter).contests;
}
