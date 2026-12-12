/**
 * 平台运行时注册表。
 *
 * **一个平台 = 一个 PlatformEntry**，能力（同步适配器、题库拉取、难度回填、赛事日历、
 * 参赛记录、题面、凭据字段）都挂在这个条目上。主程序不再内置任何 OJ：条目全部由
 * 插件在加载时组装后走 `registerPlatform()` 登记。
 *
 * 与 `adapters/registry.ts` 的关系：后者是「适配器」这一项能力的旧注册表，保留以兼容
 * 既有调用点（getAdapter 改为查本注册表的 adapter 能力，见 platform/index.ts 的转发导出）。
 *
 * 平台 id 类型：`PlatformId` 现在就是 `string`（平台清单由插件提供，主程序在编译期
 * 一个平台都不认识），因此本注册表对外一律用 `string`。
 */
import type { PlatformId } from '../../../shared/src/index.ts';
import type { PlatformDescriptor, PlatformEntry, PlatformOrigin } from './types.ts';
import { registerAdapter, unregisterAdapter } from '../adapters/registry.ts';

const entries = new Map<string, PlatformEntry>();

/** 注册顺序（= 展示顺序：按插件加载顺序追加） */
const order: string[] = [];

export interface RegisterResult {
  ok: boolean;
  /** 拒绝原因（ok=true 时为空） */
  error?: string;
}

/**
 * 注册（或替换）一个平台条目。
 *
 * 冲突策略：**同一个插件**可以覆盖自己的条目（热重载 / 升级）；
 * 已被**别的插件**占用的 id 一律拒绝 —— 摘掉其中一个插件不能带走另一个插件的平台。
 */
export function registerPlatform(entry: PlatformEntry): RegisterResult {
  const existing = entries.get(entry.id);
  if (existing && existing.origin.pluginId !== entry.origin.pluginId) {
    return { ok: false, error: `平台 id "${entry.id}" 已被插件 ${existing.origin.pluginId} 占用` };
  }
  if (!existing) order.push(entry.id);
  entries.set(entry.id, entry);
  // 适配器视图同步登记：getAdapter() 仍是既有调用点（题目链接、Cookie 检测、同步管道）的入口，
  // 但它的真相已收归到这里 —— 一处注册，两条视图都一致。
  if (entry.caps.adapter) registerAdapter(entry.caps.adapter);
  else unregisterAdapter(entry.id);
  return { ok: true };
}

/** 注销一个平台（卸载插件时调用） */
export function unregisterPlatform(id: string): boolean {
  const existing = entries.get(id);
  if (!existing) return false;
  entries.delete(id);
  unregisterAdapter(id);
  const i = order.indexOf(id);
  if (i >= 0) order.splice(i, 1);
  return true;
}

/** 注销某个插件的全部平台 */
export function unregisterByOrigin(origin: PlatformOrigin): string[] {
  const removed: string[] = [];
  for (const [id, entry] of [...entries.entries()]) {
    if (entry.origin.pluginId === origin.pluginId) {
      if (unregisterPlatform(id)) removed.push(id);
    }
  }
  return removed;
}

export function getPlatform(id: string): PlatformEntry | undefined {
  return entries.get(id);
}

export function hasPlatform(id: string): boolean {
  return entries.has(id);
}

/** 全部平台条目（按展示顺序） */
export function listPlatforms(): PlatformEntry[] {
  return order.map((id) => entries.get(id)!).filter(Boolean);
}

/** 全部平台 id（展示顺序） */
export function listPlatformIds(): string[] {
  return [...order];
}

/** 全部平台描述（可下发前端；不含任何实现与凭据） */
export function listPlatformDescriptors(): PlatformDescriptor[] {
  return listPlatforms().map((e) => ({
    ...e.meta,
    id: e.id,
    color: e.color,
    origin: e.origin,
    hasAdapter: e.caps.adapter !== undefined,
    vjudgeOj: e.caps.forwarding?.vjudgeOj ?? null,
  }));
}

/** 收窄为 `PlatformId`（现在 `PlatformId` 就是 `string`，保留这个入口只为让旧调用点语义不变） */
export function asPlatformId(id: string): PlatformId {
  return id;
}
