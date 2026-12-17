/**
 * 外置插件的前端 API 封装（设置页「插件」分区用）。
 *
 * 后端接口见 server/src/routes/plugins.ts。这里不做任何信任判断 —— 签名/版本/冲突
 * 全部由服务端裁决，前端只负责把结果与原因如实展示给人看。
 */
import { get, post, del } from './api'

/** 已安装插件 */
export interface InstalledPlugin {
  id: string
  name: string
  version: string
  kind: string
  apiVersion: number
  /** 安装来源：官方列表 / 本地路径 / 第三方链接 */
  source: 'official' | 'local' | 'third-party'
  signed: boolean
  enabled: boolean
  installedAt: string
  lastError: string | null
  manifestOk: boolean
  platformIds: string[]
  featureIds: string[]
}

export interface InstalledPluginsResponse {
  plugins: InstalledPlugin[]
  loaded: string[]
  apiVersion: number
  /** 随应用附带的官方插件（安装包里就带着；首启自动装，卸载后不会被自动装回） */
  bundled: BundledPluginStatus[]
}

/**
 * 随应用附带的插件状态。
 *
 * `installed = false` 有两种含义，界面要分开说：
 * - `previouslyInstalled = false`：还没装过（首次启动会由后台自动装，装失败才停在这一态）；
 * - `previouslyInstalled = true`：**你卸载过它**，不会自动装回，需要时点「恢复」。
 */
export interface BundledPluginStatus {
  id: string
  name: string
  version: string
  /** 插件类型（OJ 平台 / 功能模块 / AI 提供商 / 复习排期算法） */
  kind?: string
  file: string
  sha256: string
  size: number
  installed: boolean
  installedVersion: string | null
  previouslyInstalled: boolean
}

/** 官方插件列表条目 */
export interface OfficialPlugin {
  id: string
  name: string
  version: string
  kind: string
  description?: string
  author?: string
  downloadUrl: string
  sha256?: string
  size?: number
  apiVersion: number
  installed: boolean
  installedVersion: string | null
  /** 已安装且官方源版本更高（可更新）；旧版服务端可能缺省，前端会自行比较 */
  hasUpdate?: boolean
}

export interface OfficialPluginsResponse {
  plugins: OfficialPlugin[]
  /** true = 没能连上官方源，返回的是上次缓存（界面提示「离线」） */
  stale: boolean
  error: string | null
  fetchedAt: string | null
}

export function fetchInstalledPlugins(): Promise<InstalledPluginsResponse> {
  return get<InstalledPluginsResponse>('/api/plugins')
}

export function fetchOfficialPlugins(refresh = false): Promise<OfficialPluginsResponse> {
  return get<OfficialPluginsResponse>(`/api/plugins/official${refresh ? '?refresh=1' : ''}`)
}

/** 官方安装（按 id 下载并验签） */
export function installOfficialPlugin(pluginId: string, overwrite = false): Promise<{ ok: boolean; plugin?: unknown }> {
  return post('/api/plugins/install', { pluginId, overwrite })
}

/**
 * 本地安装。
 *
 * `acknowledgeLocal` 必须是**用户亲手点过确认**才置 true：插件与主程序同进程，
 * 能读取登录 Cookie、API Key、数据库与文件系统，没有真正的沙箱。
 */
export function installLocalPlugin(
  localPath: string,
  opts: { acknowledgeLocal: boolean; overwrite?: boolean },
): Promise<{ ok: boolean; plugin?: unknown; code?: string; error?: string }> {
  return post('/api/plugins/install', { localPath, ...opts })
}

/**
 * 第三方链接安装（插件 .zip 的下载地址）。
 *
 * 来源不受限制，但 `acknowledgeRisk` 必须是**用户亲手点过「风险自负」确认**才置 true：
 * 第三方插件无法验证发布方，服务端没收到确认会直接拒绝（不会去下载）。
 */
export function installUrlPlugin(
  url: string,
  opts: { acknowledgeRisk: boolean; overwrite?: boolean },
): Promise<{ ok: boolean; plugin?: unknown; code?: string; error?: string }> {
  return post('/api/plugins/install', { url, ...opts })
}

export function enablePlugin(id: string): Promise<{ ok: boolean }> {
  return post(`/api/plugins/${encodeURIComponent(id)}/enable`, {})
}

export function disablePlugin(id: string): Promise<{ ok: boolean }> {
  return post(`/api/plugins/${encodeURIComponent(id)}/disable`, {})
}

export function uninstallPlugin(id: string): Promise<{ ok: boolean; retainedPlatforms: string[] }> {
  return del(`/api/plugins/${encodeURIComponent(id)}`)
}

/** 把随应用附带、但当前缺失的插件装回来（不覆盖已在用的版本） */
export function restoreBundledPlugins(): Promise<{
  ok: boolean
  installed: string[]
  failed: Array<{ id: string; error: string }>
}> {
  return post('/api/plugins/bundled/restore', {})
}
