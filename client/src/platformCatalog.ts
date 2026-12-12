/**
 * 平台目录（请求 + 订阅）。
 *
 * 主程序与前端都不再内置任何 OJ：平台清单（id / 名称 / 颜色 / 元信息 / 启用状态 / 是否有数据）
 * 全部由服务端在运行时下发（GET /api/settings/platforms）。这里用一份进程内的小目录缓存结果，
 * 各页通过 hook 订阅；设置页改完启用状态 / 装完插件后调用 refreshPlatformCatalog()，其余页面随即更新。
 *
 * 目录不含任何凭据；加载失败保持上一次的结果（首次加载失败就是空目录 —— 没装插件就是没有平台）。
 */
import { useEffect, useSyncExternalStore } from 'react'
import type { PlatformId, PlatformMeta } from '../../shared/src/index.ts'
import { get } from './api'
import {
  parsePlatformCatalog,
  visiblePlatforms,
  type PlatformCatalogEntry,
  type PlatformVisibility,
} from './platformCatalogCore'

interface CatalogState {
  /** 是否成功加载过服务端的目录 */
  ready: boolean
  entries: PlatformCatalogEntry[]
}

let state: CatalogState = { ready: false, entries: [] }
const listeners = new Set<() => void>()
let inflight: Promise<void> | null = null

function setEntries(next: PlatformCatalogEntry[]): void {
  if (next === state.entries) return
  state = { ready: true, entries: next }
  for (const l of listeners) l()
}

/** 向服务端重新拉取目录（设置页保存后、插件装卸后调用；失败保留当前目录） */
export function refreshPlatformCatalog(): Promise<void> {
  if (inflight) return inflight
  inflight = get<{ platforms: unknown }>('/api/settings/platforms')
    .then((r) => {
      const parsed = parsePlatformCatalog(r)
      if (parsed) setEntries(parsed)
      else state = { ...state, ready: true }
    })
    .catch(() => { /* 服务端较旧或网络失败：保持现有目录，不影响页面使用 */ })
    .finally(() => { inflight = null })
  return inflight
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function getSnapshot(): CatalogState {
  return state
}

/**
 * 读取当前可见的平台列表。
 *
 * @param mode 'entry' 新增类入口（只列已启用）；'data' 筛选已有数据（已启用 + 有数据）
 *
 * 首次调用时自动拉取一次目录；失败不自动重试（设置页保存后会显式调用 refreshPlatformCatalog）。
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
export function useEntryPlatformIds(): ReadonlySet<string> {
  return new Set(useVisiblePlatforms('entry').map((p) => p.id as string))
}

/** 目录是否已从服务端加载（测试与设置页提示用） */
export function usePlatformCatalogReady(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot).ready
}

/** 订阅整份目录（组件内直接读名称/颜色用） */
export function usePlatformCatalogEntries(): PlatformCatalogEntry[] {
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  useEffect(() => {
    if (!state.ready) void refreshPlatformCatalog()
  }, [])
  return state.entries
}

/**
 * 平台展示名/颜色的**非 hook** 读取（表格逐行渲染、事件回调里用）。
 *
 * 目录里没有这个平台（未加载 / 插件刚装还没刷新）时回退到 id 与中性灰 ——
 * 任何情况下都不会渲染成空白。
 */
export function platformDisplayOf(id: string): { name: string; color: string } {
  const hit = state.entries.find((e) => e.id === id)
  return hit ? { name: hit.name, color: hit.color } : { name: id, color: '#8c8c8c' }
}

/**
 * 下拉选项里用的平台名。
 *
 * 插件被停用的平台仍会出现在「浏览已有数据」的筛选里，此时名字后面必须带一句说明 ——
 * 否则用户只看到平台在列表里，却怎么也同步不了，会当成软件坏了。
 */
export function platformOptionLabel(p: { id: PlatformId | string; name: string }): string {
  const entry = state.entries.find((e) => e.id === String(p.id))
  return entry?.pluginDisabled === true ? `${p.name}（插件已停用）` : p.name
}

/** 平台在 VJudge 上的 OJ 字面量（题单导出用；平台没声明转发字面量时返回 null） */
export function platformVjudgeOjOf(id: string): string | null {
  return state.entries.find((e) => e.id === id)?.vjudgeOj ?? null
}

/** 目录里是否已有这个平台（账号作用域等处的「平台是否可用」判定） */
export function isCatalogPlatform(id: string): boolean {
  return state.entries.some((e) => e.id === id)
}

/** 取目录里的某个平台条目（纯读取，供非 hook 调用点按元信息判断能力） */
export function catalogEntryOf(id: string): PlatformCatalogEntry | undefined {
  return state.entries.find((e) => e.id === id)
}

/** 目录是否已从服务端加载过（没加载前不能按清单丢弃 URL / 本地存储里的平台 id） */
export function isCatalogReady(): boolean {
  return state.ready
}

/** 测试用：直接写入目录（不发起请求），让纯逻辑单测能覆盖名称 / 颜色 / 转发字面量 */
export function __setCatalogForTest(entries: PlatformCatalogEntry[], ready = true): void {
  state = { ready, entries }
  for (const l of listeners) l()
}
