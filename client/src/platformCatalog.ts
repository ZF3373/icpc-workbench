/**
 * 平台启用状态目录（请求 + 订阅）。
 *
 * 各页的平台下拉原本直接用共享的 `PLATFORMS` 常量（写死的全量清单）。
 * 平台可以按需停用后，页面需要知道「哪些平台当前该出现」—— 这里用一份进程内的
 * 小目录缓存 GET /api/settings/platforms 的结果，各页通过 hook 订阅；
 * 设置页改完启用状态后调用 `refreshPlatformCatalog()`，其余页面随即更新。
 *
 * 目录只含平台 id / 启用状态 / 是否有数据，不含任何凭据；加载失败保持上一次的结果
 * （首次加载失败则按全部启用处理，见 platformCatalogCore.ts）。
 */
import { useEffect, useSyncExternalStore } from 'react'
import type { PlatformId, PlatformMeta } from '../../shared/src/index.ts'
import { get } from './api'
import { allPlatformsEnabled, parsePlatformCatalog, visiblePlatforms, type PlatformCatalogEntry, type PlatformVisibility } from './platformCatalogCore'

interface CatalogState {
  /** 是否成功加载过服务端的启用状态（false = 回退为全部启用） */
  ready: boolean
  entries: PlatformCatalogEntry[]
}

let state: CatalogState = { ready: false, entries: allPlatformsEnabled() }
const listeners = new Set<() => void>()
let inflight: Promise<void> | null = null

function setEntries(next: PlatformCatalogEntry[]): void {
  if (next === state.entries) return
  state = { ready: true, entries: next }
  for (const l of listeners) l()
}

/** 向服务端重新拉取启用状态（设置页保存后调用；失败保留当前目录） */
export function refreshPlatformCatalog(): Promise<void> {
  if (inflight) return inflight
  inflight = get<{ platforms: unknown }>('/api/settings/platforms')
    .then((r) => {
      const parsed = parsePlatformCatalog(r)
      if (parsed) setEntries(parsed)
    })
    .catch(() => { /* 服务端较旧或网络失败：保持现有目录，不影响页面使用 */ })
    .finally(() => { inflight = null })
  return inflight
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function getSnapshot(): CatalogState {
  return state
}

/**
 * 读取当前可见的平台列表。
 *
 * @param mode `'entry'` 新增类入口（只列已启用）；`'data'` 筛选已有数据（已启用 + 有数据）
 *
 * 首次调用时自动拉取一次目录；在结果返回前列表按全部启用显示（不闪烁成空列表）。
 */
export function useVisiblePlatforms(mode: PlatformVisibility): PlatformMeta[] {
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  // 首次使用时拉取一次目录；失败不自动重试（设置页保存后会显式调用 refreshPlatformCatalog）
  useEffect(() => {
    if (!state.ready) void refreshPlatformCatalog()
  }, [])
  return visiblePlatforms(state.entries, mode)
}

/** 当前可见平台的 id 集合（entry 口径），用于判断某个已选平台是否仍可选 */
export function useEntryPlatformIds(): ReadonlySet<PlatformId> {
  return new Set(useVisiblePlatforms('entry').map((p) => p.id as PlatformId))
}

/** 目录是否已从服务端加载（测试与设置页提示用） */
export function usePlatformCatalogReady(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot).ready
}
