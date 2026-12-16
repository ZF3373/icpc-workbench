/**
 * 功能插件目录（请求 + 订阅）。
 *
 * 主程序只内置「功能运行框架」；某个功能是否存在由已安装且已加载的插件决定。
 * 页面通过 useFeatures() 订阅目录：插件安装 / 卸载 / 启停后调用 refreshFeatureCatalog()，
 * 所有入口（赛事中心按钮、卡片操作等）即时出现或消失。
 */
import { useEffect, useSyncExternalStore } from 'react'
import { get } from './api'

export interface FeatureDescriptor {
  id: string
  pluginId: string
  label: string
  description?: string
  /** 宿主界面插槽：contests.toolbar / contests.finishedCard */
  surfaces: string[]
  /** 可选：只在指定平台的赛事卡片显示入口（页头入口不受限制） */
  platforms?: string[]
  /** 浏览器端 ESM 模块地址（导出 mount(container, context)） */
  uiUrl: string
}

interface FeatureState {
  ready: boolean
  features: FeatureDescriptor[]
}

let state: FeatureState = { ready: false, features: [] }
const listeners = new Set<() => void>()
let inflight: Promise<void> | null = null

function setFeatures(next: FeatureDescriptor[]): void {
  state = { ready: true, features: next }
  for (const listener of listeners) listener()
}

/** 从服务端重新拉取功能目录（插件安装 / 启停后调用；失败保留当前目录） */
export function refreshFeatureCatalog(): Promise<void> {
  if (inflight) return inflight
  inflight = get<{ features: FeatureDescriptor[] }>('/api/features')
    .then((result) => {
      if (Array.isArray(result.features)) setFeatures(result.features)
      else state = { ...state, ready: true }
    })
    .catch(() => { /* 服务端较旧或网络失败：保持现有目录，不影响页面其他功能 */ })
    .finally(() => { inflight = null })
  return inflight
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function getSnapshot(): FeatureState {
  return state
}

/** 订阅全部功能；首次使用时自动拉取一次 */
export function useFeatures(): FeatureDescriptor[] {
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  useEffect(() => {
    if (!state.ready) void refreshFeatureCatalog()
  }, [])
  return state.features
}

/** 按插槽筛选功能 */
export function featuresForSurface(features: readonly FeatureDescriptor[], surface: string): FeatureDescriptor[] {
  return features.filter((feature) => feature.surfaces.includes(surface))
}
