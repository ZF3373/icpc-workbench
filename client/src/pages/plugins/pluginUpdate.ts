/**
 * 官方插件列表的「有新版可更新」判定。
 *
 * `GET /api/plugins/official` 的每个条目同时带 `version`（官方源最新版）与
 * `installedVersion`（本机已装版本）。两者比较后才能区分：
 * - 未安装 → 「安装」
 * - 已安装同版 / 已装更新版 → 「重新安装」
 * - 已安装旧版 → 「更新插件」
 *
 * 版本号按数字段比较（1.0.10 > 1.0.9），忽略 `v` 前缀与 prerelease 后缀。
 */

/** 提取版本号前三段数字；解析不了返回 null */
export function parsePluginVersion(tag: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(tag.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/** a<b 返回 -1，a>b 返回 1，相等 0；无法解析按 0.0.0 处理（与 server/src/version.ts 同口径） */
export function comparePluginVersions(a: string, b: string): number {
  const va = parsePluginVersion(a) ?? [0, 0, 0]
  const vb = parsePluginVersion(b) ?? [0, 0, 0]
  for (let i = 0; i < 3; i += 1) {
    if (va[i]! < vb[i]!) return -1
    if (va[i]! > vb[i]!) return 1
  }
  return 0
}

/** 已安装的官方插件是否有比本机版本更高的新版本 */
export function hasPluginUpdate(p: {
  installed?: boolean
  installedVersion?: string | null
  version?: string | null
}): boolean {
  if (p.installed !== true) return false
  if (typeof p.version !== 'string' || typeof p.installedVersion !== 'string') return false
  if (p.installedVersion.trim() === '') return false
  return comparePluginVersions(p.version, p.installedVersion) > 0
}
