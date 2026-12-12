/**
 * settings 小表的整表读取快照。
 *
 * `GET /api/settings` 一次要读十几个键（AI 配置、平台开关、Cookie、提醒、同步设置），
 * 原先每处都 `db.prepare('SELECT value FROM settings WHERE key = ?')` 再逐 key 查询：
 * 一次请求 15+ 次同名查询，且每次调用都重新编译同一条语句。settings 只有几十行，
 * 一条 `SELECT key, value` 建 Map 复用，语义完全等价。
 *
 * **刻意不做模块级缓存**：settings 会被同步调度、凭据保存、导入、备份恢复等多条路径随时
 * 改写，进程级缓存一旦失效不及时，就会出现「刚保存的设置读不回来」。这里只做**请求内快照**：
 * 调用方在读取开始时取一次、整段复用；任何写操作之后都必须重新取快照（或走即时查询）。
 */
import type { PlatformId } from '../../../shared/src/index.ts';
import type { Db } from './index.ts';

/** 单个 key 的读取函数：快照与即时查询同签名，调用方可互换。 */
export type SettingLookup = (key: string) => string | undefined;

/** 一次 `SELECT key, value FROM settings` 的整表快照（值均为 TEXT，与表结构一致）。 */
export function readSettingsSnapshot(db: Db): Map<string, string> {
  const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>;
  return new Map(rows.map((r) => [r.key, r.value]));
}

/** 把快照包装成读取函数（缺省返回 undefined，与 `row?.value` 同口径）。 */
export function snapshotLookup(snapshot: ReadonlyMap<string, string>): SettingLookup {
  return (key) => snapshot.get(key);
}

/**
 * 平台启用状态（settings 表的 `adapter.<平台>.enabled`，只有字面量 'false' 表示停用）。
 *
 * 一个开关管两件事：停用后该平台**不再同步**（同步层拒绝执行、待执行的后台续拉取消），
 * 并且**不再出现在各页的入口里**（题目筛选、题库拉取、赛事日历、计划候选…）。
 * 已有的提交、题目、笔记一律保留——停用只是「不用了」，不是删数据；
 * 设置页始终列出全部平台，随时可以重新启用。
 */
export function platformEnabledKey(platform: string): string {
  return `adapter.${platform}.enabled`;
}

/** 该平台是否启用；键缺失 = 默认启用（与旧版「适配器开关」同口径，老用户的设置原样生效） */
export function isPlatformEnabled(read: SettingLookup, platform: PlatformId): boolean {
  return read(platformEnabledKey(platform)) !== 'false';
}

/**
 * 当前已启用的平台（按**运行时**平台清单的展示顺序）。
 *
 * 平台清单只来自平台注册表（已加载的插件）；DB 模块不该依赖平台运行时
 * （会被路由/middleware 交叉引用），故由 `platform/runtimeBridge.ts` 注入提供者。
 * 没装任何平台插件时返回空数组 —— 主程序不再内置任何 OJ。
 */
export function enabledPlatformIds(db: Db): PlatformId[] {
  const snapshot = readSettingsSnapshot(db);
  return runtimePlatformRows()
    .map((p) => p.id)
    .filter((id) => isPlatformEnabled((key) => snapshot.get(key), id as PlatformId))
    .map((id) => id as PlatformId);
}

/** 运行时平台的一行描述（登记 platforms 表用） */
export interface RuntimePlatformRow {
  id: string;
  name: string;
  hasOfficialApi: boolean;
}

/**
 * 运行时平台清单（已加载插件带来的平台）。由 server 启动时注入
 * （见 platform/runtimeBridge.ts）；未注入时返回空数组。
 */
let runtimePlatformProvider: (() => RuntimePlatformRow[]) | null = null;

export function __setRuntimePlatforms(fn: (() => RuntimePlatformRow[]) | null): void {
  runtimePlatformProvider = fn;
}

/** 当前运行时平台清单（展示顺序）；注册表异常时按「没有平台」处理，不能拖垮 DB 层 */
export function runtimePlatformRows(): RuntimePlatformRow[] {
  if (!runtimePlatformProvider) return [];
  try {
    return runtimePlatformProvider();
  } catch {
    return [];
  }
}
