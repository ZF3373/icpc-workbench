/**
 * 外置插件子系统入口。
 *
 * 职责划分：
 * - store.ts            已安装插件的磁盘/DB 持久化
 * - loader.ts           SEA 安全的外部代码加载（动态 import + file://）
 * - signature.ts        插件签名与内容摘要
 * - installer.ts        安装（官方/本地）与卸载
 * - officialRegistry.ts 官方插件列表（离线可用）
 * - runtime.ts          加载/卸载/启用停用与能力注册
 */
export * from './store.ts';
export * from './loader.ts';
export * from './signature.ts';
export * from './installer.ts';
export * from './officialRegistry.ts';
export * from './runtime.ts';
export * from './bundled.ts';
