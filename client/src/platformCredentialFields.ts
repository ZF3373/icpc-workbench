/**
 * 平台凭据字段的**运行时**视图。
 *
 * 主程序与前端都不再内置任何 OJ：账号凭据字段（Cookie 等）由插件在清单里声明，
 * 经服务端 `/api/settings` 的 `platforms[].credentialFields` 下发。本模块缓存这张表，
 * 让设置页各处（渲染输入框、拼 Cookie、逐字段保存）走同一条路径。
 */
import type { CookieFieldDef } from '../../shared/src/index.ts'

let runtimeFields: Record<string, CookieFieldDef[]> = {}

/** 用服务端下发的字段表覆盖缓存（每次拉 /api/settings 后调用） */
export function setPluginCredentialFields(fields: Record<string, CookieFieldDef[]> | undefined): void {
  runtimeFields = fields ?? {}
}

/** 取某平台的凭据字段表；该平台没声明（或插件没装）→ 空数组 */
export function credentialFieldsFor(platform: string): CookieFieldDef[] {
  return runtimeFields[platform] ?? []
}
