import type { PlatformId } from '../../../shared/src/index.ts';
import type { PlatformAdapter } from './types.ts';

const adapters = new Map<PlatformId, PlatformAdapter>();

export function register(adapter: PlatformAdapter): void {
  adapters.set(adapter.platform, adapter);
}

/**
 * 插件运行时用的别名：注册 / 注销一个适配器。
 *
 * 为什么另起名字：`register` 是历史上 `initAdapters` 用的入口，保持它不动；
 * 外置插件加载时用 `registerAdapter`，卸载/停用时用 `unregisterAdapter` 撤销，
 * 语义比「register 覆盖成 undefined」清楚。
 */
export const registerAdapter = register;

/** 注销一个适配器（插件卸载时调用）。内置平台的适配器同样会被注销 —— 调用方负责只对插件调用。 */
export function unregisterAdapter(platform: string): void {
  adapters.delete(platform as PlatformId);
}

export function getAdapter(platform: string): PlatformAdapter | undefined {
  return adapters.get(platform as PlatformId);
}

export function listAdapters(): PlatformAdapter[] {
  return [...adapters.values()];
}
