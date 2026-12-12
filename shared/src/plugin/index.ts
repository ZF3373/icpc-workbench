/**
 * 外置插件共享层：清单类型 + 接口版本 + 纯函数校验。
 *
 * 只导出「两端都要判断」的东西；安装、签名、加载在 server/src/plugins（需要 FS 与 crypto）。
 */
export * from './types.ts';
