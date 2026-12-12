/**
 * 测试夹具：平台目录（服务端下发的形状）。
 *
 * 主程序与前端都不再内置任何 OJ：名称、颜色、元信息全部来自服务端 `/api/settings/platforms`。
 * 纯逻辑单测需要一份「插件都装好了」的目录才能覆盖名称 / 颜色 / 转发字面量 / 能力开关，
 * 这里按原 12 个官方插件的元信息构造条目，并提供写入目录的钩子。
 */
import type { PlatformCatalogEntry } from '../src/platformCatalogCore'
import { __setCatalogForTest } from '../src/platformCatalog'

/** 原 12 个官方插件的展示名与品牌色（与插件清单一致） */
const OFFICIAL: Array<{ id: string; name: string; color: string; hasCalendar: boolean; vjudgeOj?: string }> = [
  { id: 'codeforces', name: 'Codeforces', color: '#58a3ff', hasCalendar: true, vjudgeOj: 'CodeForces' },
  { id: 'atcoder', name: 'AtCoder', color: '#f2b75b', hasCalendar: true, vjudgeOj: 'AtCoder' },
  { id: 'luogu', name: '洛谷', color: '#45d5e5', hasCalendar: true, vjudgeOj: '洛谷' },
  { id: 'nowcoder', name: '牛客', color: '#69d7a5', hasCalendar: true, vjudgeOj: '牛客' },
  { id: 'daimayuan', name: '代码源', color: '#f2965c', hasCalendar: true, vjudgeOj: '代码源' },
  { id: 'leetcode', name: 'LeetCode', color: '#ffa116', hasCalendar: true },
  { id: 'jisuanke', name: '计蒜客', color: '#7ee0a3', hasCalendar: true, vjudgeOj: '计蒜客' },
  { id: 'qoj', name: 'QOJ', color: '#b18cff', hasCalendar: false, vjudgeOj: 'QOJ' },
  { id: 'dashoj', name: 'DashOJ', color: '#e879a6', hasCalendar: true },
  { id: 'shumeng', name: '曙梦OJ', color: '#8aa8ff', hasCalendar: false },
  { id: 'pta', name: 'PTA', color: '#ff6b5b', hasCalendar: true },
  { id: 'vjudge', name: 'VJudge', color: '#49b9aa', hasCalendar: false },
]

/** 构造一个目录条目（缺省项按最小形状补齐） */
export function catalogEntry(
  id: string,
  over: Partial<PlatformCatalogEntry> = {},
): PlatformCatalogEntry {
  const name = over.name ?? id
  return {
    id,
    name,
    color: '#8c8c8c',
    enabled: true,
    hasData: false,
    origin: 'plugin',
    vjudgeOj: null,
    hasAdapter: true,
    meta: {
      id,
      name,
      nameEn: name,
      hasOfficialApi: false,
      homepage: '',
      sync: 'cookie',
      hasBank: true,
      difficultyScale: 'none',
      syncSources: ['none'],
    },
    ...over,
  }
}

/** 全部 12 个官方插件的目录条目（顺序即展示顺序，VJudge 在末尾） */
export function officialCatalog(): PlatformCatalogEntry[] {
  return OFFICIAL.map((p) =>
    catalogEntry(p.id, {
      name: p.name,
      color: p.color,
      vjudgeOj: p.vjudgeOj ?? null,
      meta: {
        id: p.id,
        name: p.name,
        nameEn: p.name,
        hasOfficialApi: false,
        homepage: '',
        sync: 'cookie',
        hasBank: true,
        difficultyScale: 'none',
        syncSources: ['none'],
        ...(p.hasCalendar ? { hasCalendar: true } : {}),
      },
    }),
  )
}

/** 把目录写入进程内状态（等价于 `/api/settings/platforms` 已加载） */
export function seedCatalog(entries: PlatformCatalogEntry[] = officialCatalog()): void {
  __setCatalogForTest(entries)
}
