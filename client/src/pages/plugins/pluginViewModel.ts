/**
 * 插件中心的视图模型（纯函数，不含 JSX，可单测）。
 *
 * 后端把「已安装」「官方源」「随应用附带」拆成三个接口返回，同一个插件在三份数据里
 * 各有一条（字段互补：已安装带来源/签名/加载状态，官方源带描述/作者/下载地址）。
 * 卡片要的是「一个插件一行」，所以这里按 id 合并成一份 `PluginCardModel`，
 * 排序、分类计数、搜索匹配也都收在这一处，组件只负责渲染。
 */
import type { BundledPluginStatus, InstalledPlugin, OfficialPlugin } from '../../plugins'
import { hasPluginUpdate } from './pluginUpdate'

export const KIND_ORDER = ['platform', 'feature', 'ai-provider', 'review-scheduler'] as const
export type PluginKindKey = (typeof KIND_ORDER)[number]

export interface PluginKindMeta {
  label: string
  /** 官方源没给描述时的简介兜底（分类自身的说明） */
  description: string
}

export const KIND_META: Record<PluginKindKey, PluginKindMeta> = {
  platform: { label: 'OJ 平台', description: '提交同步、题库与赛事日历' },
  feature: { label: '功能模块', description: '独立功能与页面入口' },
  'ai-provider': { label: 'AI 提供商', description: '模型服务接入' },
  'review-scheduler': { label: '复习排期算法', description: '自定义复习计划算法' },
}

const FALLBACK_KIND_META: PluginKindMeta = { label: '其他插件', description: '未识别的插件类型' }

export function kindMeta(kind?: string): PluginKindMeta {
  const hit = KIND_META[kind as PluginKindKey]
  return hit ?? (kind ? { ...FALLBACK_KIND_META, label: kind } : FALLBACK_KIND_META)
}

export function kindRank(kind?: string): number {
  const index = KIND_ORDER.indexOf((kind ?? '') as PluginKindKey)
  return index === -1 ? KIND_ORDER.length : index
}

/** 卡片状态：已安装（可更新归入此类但另有主按钮）/ 未安装 */
export type PluginCardState = 'installed' | 'update' | 'available'
export type PluginTagTone = 'green' | 'blue' | 'neutral' | 'danger'

export interface PluginTag {
  text: string
  tone: PluginTagTone
}

export interface PluginCardModel {
  id: string
  name: string
  /** 展示版本：已安装取本机版本，否则取官方源 / 随应用附带版本 */
  version: string
  kind: string
  kindLabel: string
  description: string
  author: string | null
  state: PluginCardState
  installed: InstalledPlugin | null
  official: OfficialPlugin | null
  bundled: BundledPluginStatus | null
  /** 已安装且官方源有更高版本 */
  hasUpdate: boolean
  /** 已安装且已被主程序加载 */
  loaded: boolean
  apiVersion: number | null
  tags: PluginTag[]
  platformIds: string[]
  featureIds: string[]
  /** 搜索用的小写全文（名称 / 描述 / 分类 / 平台名 / 标签） */
  searchText: string
}

export interface BuildPluginCardsInput {
  installed: readonly InstalledPlugin[]
  official: readonly OfficialPlugin[]
  bundled?: readonly BundledPluginStatus[]
  loaded?: readonly string[]
  /** 平台 id → 展示名（目录里没有时回退到 id） */
  platformNames?: ReadonlyMap<string, string>
}

function tagsOf(
  installed: InstalledPlugin | null,
  official: OfficialPlugin | null,
  loaded: boolean,
): PluginTag[] {
  const tags: PluginTag[] = []
  if (installed) {
    if (installed.source === 'official') {
      // 官方插件必然经过验签：两个标签合成一个，避免一行里出现三四个同色小胶囊
      tags.push({ text: installed.signed ? '官方 · 已签名' : '官方', tone: 'green' })
    } else {
      tags.push({ text: installed.source === 'local' ? '本地' : '第三方', tone: 'neutral' })
      if (installed.signed) tags.push({ text: '已签名', tone: 'green' })
    }
    if (!installed.manifestOk) tags.push({ text: '文件损坏', tone: 'danger' })
    else if (installed.enabled && !loaded) tags.push({ text: '未加载', tone: 'danger' })
  } else {
    tags.push({ text: '官方', tone: 'green' })
  }
  const api = installed?.apiVersion ?? official?.apiVersion ?? null
  if (api !== null) tags.push({ text: `接口 v${api}`, tone: 'blue' })
  return tags
}

/** 按 id 合并三份数据源，得到卡片模型（顺序不保证，排序见 sortPluginCards） */
export function buildPluginCards(input: BuildPluginCardsInput): PluginCardModel[] {
  const installedById = new Map(input.installed.map((p) => [p.id, p]))
  const officialById = new Map(input.official.map((p) => [p.id, p]))
  const bundledById = new Map((input.bundled ?? []).map((p) => [p.id, p]))
  const loaded = new Set(input.loaded ?? [])
  const platformNames = input.platformNames

  const ids: string[] = []
  const seen = new Set<string>()
  for (const id of [...installedById.keys(), ...officialById.keys(), ...bundledById.keys()]) {
    if (seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }

  return ids.map((id) => {
    const installed = installedById.get(id) ?? null
    const official = officialById.get(id) ?? null
    const bundled = bundledById.get(id) ?? null
    const kind = installed?.kind ?? official?.kind ?? bundled?.kind ?? ''
    const meta = kindMeta(kind)
    const hasUpdate = official !== null && (official.hasUpdate === true || hasPluginUpdate(official))
    const isLoaded = loaded.has(id)
    const version = installed?.version ?? official?.version ?? bundled?.version ?? ''
    const description = official?.description?.trim() || meta.description
    const tags = tagsOf(installed, official, isLoaded)
    const platformIds = installed?.platformIds ?? []
    const featureIds = installed?.featureIds ?? []
    const platformText = platformIds
      .map((pid) => platformNames?.get(pid) ?? pid)
      .join(' ')

    return {
      id,
      name: installed?.name ?? official?.name ?? bundled?.name ?? id,
      version,
      kind,
      kindLabel: meta.label,
      description,
      author: official?.author ?? null,
      state: !installed ? 'available' : hasUpdate ? 'update' : 'installed',
      installed,
      official,
      bundled,
      hasUpdate,
      loaded: isLoaded,
      apiVersion: installed?.apiVersion ?? official?.apiVersion ?? null,
      tags,
      platformIds,
      featureIds,
      searchText: [
        installed?.name,
        official?.name,
        bundled?.name,
        id,
        version,
        description,
        meta.label,
        platformText,
        platformIds.join(' '),
        featureIds.join(' '),
        tags.map((t) => t.text).join(' '),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase(),
    }
  })
}

/** 已安装置顶；同组内按分类顺序、再按名称排（应用商店的默认顺序） */
export function sortPluginCards(cards: readonly PluginCardModel[]): PluginCardModel[] {
  return [...cards].sort((a, b) => {
    const installedDiff = (a.installed ? 0 : 1) - (b.installed ? 0 : 1)
    if (installedDiff !== 0) return installedDiff
    const kindDiff = kindRank(a.kind) - kindRank(b.kind)
    if (kindDiff !== 0) return kindDiff
    return a.name.localeCompare(b.name, 'zh-Hans-CN')
  })
}

/** 分类计数：取已安装 ∪ 官方源 ∪ 随应用附带的并集，离线时也不会把有插件的分类显示成 0 */
export function pluginKindCounts(cards: readonly PluginCardModel[]): Record<'all' | PluginKindKey, number> {
  const counts = { all: cards.length, platform: 0, feature: 0, 'ai-provider': 0, 'review-scheduler': 0 }
  for (const card of cards) {
    if ((KIND_ORDER as readonly string[]).includes(card.kind)) counts[card.kind as PluginKindKey] += 1
  }
  return counts
}

export type PluginStatusFilter = 'all' | 'installed' | 'available'

export interface PluginFilter {
  kind: 'all' | PluginKindKey
  status: PluginStatusFilter
  query: string
}

/** 关键词按空格分词后逐个命中（大小写不敏感） */
export function matchesPluginQuery(card: PluginCardModel, query: string): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  return terms.every((term) => card.searchText.includes(term))
}

export function filterPluginCards(cards: readonly PluginCardModel[], filter: PluginFilter): PluginCardModel[] {
  const query = filter.query.trim()
  return cards.filter((card) => {
    if (filter.kind !== 'all' && card.kind !== filter.kind) return false
    if (filter.status === 'installed' && !card.installed) return false
    if (filter.status === 'available' && card.installed) return false
    if (query !== '' && !matchesPluginQuery(card, query)) return false
    return true
  })
}

/* ---------- 悬浮搜索框的快捷指令（纯函数） ---------- */

export type PluginCommandAction = 'install' | 'enable' | 'disable' | 'uninstall'

export interface PluginCommand {
  action: PluginCommandAction
  keyword: string
}

const COMMAND_WORDS: Array<{ words: string[]; action: PluginCommandAction }> = [
  { words: ['安装', 'install'], action: 'install' },
  { words: ['更新', '升级', 'update'], action: 'install' },
  { words: ['启用', '开启', 'enable'], action: 'enable' },
  { words: ['停用', '禁用', '关闭', 'disable'], action: 'disable' },
  { words: ['卸载', '删除', 'uninstall', 'remove'], action: 'uninstall' },
]

/** 解析「动作 + 名称」形式的指令；不是指令时返回 null（按关键词搜索处理） */
export function parsePluginCommand(text: string): PluginCommand | null {
  const raw = text.trim()
  if (raw === '') return null
  for (const { words, action } of COMMAND_WORDS) {
    for (const word of words) {
      if (raw.toLowerCase().startsWith(word.toLowerCase())) {
        const keyword = raw.slice(word.length).trim()
        if (keyword !== '') return { action, keyword }
      }
    }
  }
  return null
}

/** 按名称 / id 找一张卡片（精确优先，其次前缀，最后包含） */
export function findPluginByKeyword(
  cards: readonly PluginCardModel[],
  keyword: string,
): PluginCardModel | null {
  const q = keyword.trim().toLowerCase()
  if (q === '') return null
  const by = (test: (card: PluginCardModel) => boolean) => cards.find(test) ?? null
  return (
    by((c) => c.name.toLowerCase() === q || c.id.toLowerCase() === q) ??
    by((c) => c.name.toLowerCase().startsWith(q) || c.id.toLowerCase().startsWith(q)) ??
    by((c) => c.name.toLowerCase().includes(q) || c.id.toLowerCase().includes(q))
  )
}
