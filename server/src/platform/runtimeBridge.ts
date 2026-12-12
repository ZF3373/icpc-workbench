/**
 * 平台运行时 ↔ DB 层的桥（断循环用）。
 *
 * db/settings.ts 与 db/index.ts 需要「当前有哪些平台」（已加载插件）来登记 platforms 行、
 * 判断启用状态，但 DB 层被路由、中间件大量引用，不适合直接 import 平台注册表（会扩大模块循环面）。
 * 这里把注册表的读取函数注入给 DB 层：导入本模块即完成注入。
 *
 * 未注入时的行为：DB 层按「没有平台」处理 —— 主程序不再内置任何 OJ。
 */
import { listPlatforms } from './registry.ts';
import { __setRuntimePlatforms } from '../db/settings.ts';

/** 注入运行时平台清单提供者（幂等） */
export function installPlatformRuntimeBridge(): void {
  __setRuntimePlatforms(() =>
    listPlatforms().map((e) => ({
      id: e.id,
      name: e.meta.name,
      hasOfficialApi: e.meta.hasOfficialApi,
    })),
  );
}
