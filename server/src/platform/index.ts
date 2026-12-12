/**
 * 平台运行时：注册表 + 便捷查询。
 *
 * 各调用点从这里取「平台能做什么」，而不是自己去 `switch (platform)`。
 * 主程序不再内置任何 OJ：查不到就是「没装这个平台的插件」。
 */
export * from './types.ts';
export * from './registry.ts';
export { installPlatformRuntimeBridge } from './runtimeBridge.ts';

import type { CookieFieldDef } from '../../../shared/src/index.ts';
import { getPlatform, hasPlatform, listPlatforms } from './registry.ts';
import { installPlatformRuntimeBridge } from './runtimeBridge.ts';

// DB 层（enabledPlatformIds）需要知道运行时平台清单：导入本模块即完成注入，
// 因此任何装配了路由的进程都不必额外记得调用它。
installPlatformRuntimeBridge();

/**
 * 平台的账号凭据字段（设置页表单）。
 *
 * 字段由插件在 `createPlatform()` 里声明，主程序不再有任何打包常量。
 * 设置页 / Cookie 保存路由 / 新平台自动同步都用它取字段。
 */
export function credentialFieldsOf(platform: string): CookieFieldDef[] {
  return getPlatform(platform)?.caps.credentialFields ?? [];
}

/** 平台需要复刻的浏览器 UA 字段（configOnly 之外的那一项） */
export function userAgentFieldOf(platform: string): string | undefined {
  return getPlatform(platform)?.caps.userAgentField;
}

/** 该平台在 VJudge 上的 OJ 字面量（无则 null） */
export function vjudgeOjOf(platform: string): string | null {
  return getPlatform(platform)?.caps.forwarding?.vjudgeOj ?? null;
}

/** 运行时平台 id 校验（已加载插件带来的平台） */
export function isKnownPlatform(id: unknown): id is string {
  return typeof id === 'string' && hasPlatform(id);
}

/** 声明了赛事日历能力的平台 id */
export function platformIdsWithCalendar(): string[] {
  return listPlatforms().filter((e) => e.caps.calendar !== undefined).map((e) => e.id);
}

/** 声明了参赛记录能力的平台 id */
export function platformIdsWithParticipation(): string[] {
  return listPlatforms().filter((e) => e.caps.participation !== undefined).map((e) => e.id);
}

/** 声明了题库拉取能力的平台 id */
export function platformIdsWithBank(): string[] {
  return listPlatforms().filter((e) => e.caps.bankFetcher !== undefined).map((e) => e.id);
}
