/**
 * 适配器注册入口（保留以兼容既有调用点）。
 *
 * 适配器只是「平台条目的一个能力」：由插件在加载时随平台条目一起注册。
 * 主程序不再内置任何 OJ，因此这里不再有任何初始化动作，只做再导出。
 */
export * from './registry.ts';
export type { PlatformAdapter } from './types.ts';
