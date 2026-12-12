/**
 * 平台 id 类型（主程序不再内置任何 OJ）。
 *
 * 平台清单（名称 / 颜色 / 同步方式 / 难度标度 / 站点限速 / 续拉间隔）不再随主程序发布：
 * 每个 OJ 由插件提供，主程序只在运行时从平台注册表（`server/src/platform/registry.ts`）
 * 读到它们。因此这里只保留一个运行时 id 类型 —— 任何非空字符串都可能是平台 id。
 *
 * 类型形状（`PlatformDef` / `PlatformMeta`）仍在 `def.ts`：插件清单与注册表条目沿用它。
 */
export type PlatformId = string;
