/**
 * 平台定义的**形状**（插件化的单一来源）。
 *
 * 主程序不再内置任何 OJ：这里只留类型，不留任何具体平台的清单。
 * 一个 OJ 的全部声明式信息由它的插件在清单里给出（`PluginManifest.platform.meta` /
 * `color` / `hosts` / `autoContinueDelayMs`），主程序在加载插件时把它们登记进平台注册表。
 *
 * `PlatformId` 是运行时 id（`platforms/index.ts`），不再是字面量联合：
 * 按平台建的映射表（`Record<PlatformId, …>`）不再有穷尽检查，漏写只会静默取到 undefined。
 */
import type { DifficultyScale } from '../difficulty.ts';

/**
 * 平台元信息的**形状**：插件清单里 `platform.meta` 按它声明，服务端加载插件时照此登记。
 *
 * `ID` 默认 `string`（平台 id 是运行时值，没有字面量联合可用来收窄）。
 */
export interface PlatformMeta<ID extends string = string> {
  id: ID;
  name: string;
  nameEn: string;
  hasOfficialApi: boolean;
  homepage: string;
  /** 刷题数据获取方式：auto=公开 API 自动同步；cookie=需配置登录 Cookie 后自动同步；manual=仅手动导入 */
  sync: PlatformSync;
  /** 是否提供公开题库拉取（QOJ 无：/problems 需 cf_clearance 且无难度字段） */
  hasBank: boolean;
  /** 难度所属标度（前端展示与说明用） */
  difficultyScale: DifficultyScale;
  /** 提交来源：contest=比赛内提交；practice=自由练题/题库提交；none=不适用 */
  syncSources: Array<'contest' | 'practice' | 'none'>;
  /**
   * 适配器可由登录凭据**反查账号**（PlatformAdapter.identify）。
   *
   * 用于决定设置页是否渲染「识别账号」按钮：账号名是一串用户抄不对的 id、
   * 而站点又提供「当前登录用户」接口的平台（PTA 的 19 位数字 userId）才需要。
   * 缺省 false —— 不声明的平台不渲染按钮，避免每个平台上都放一个必然失败的按钮。
   */
  identify?: boolean;
  /** 有公开赛事日历来源（赛事中心按该开关决定是否展示、是否向站点拉取赛程） */
  hasCalendar?: boolean;
  /** 能推导「参加过的比赛」（赛后复盘；依据见 server/src/contests/participated.ts） */
  hasParticipation?: boolean;
}

export type PlatformSync = 'auto' | 'cookie' | 'manual';

export interface PlatformDef {
  readonly meta: PlatformMeta<string>;
  /** 界面品牌色（彩色圆点、筛选标签用；取暗色底可读的版本） */
  readonly color: string;
  /** 该平台会请求的站点域名 → 最小请求间隔（毫秒，速度倍率 1× 时的安全下限） */
  readonly hosts: Readonly<Record<string, number>>;
  /** 同步被截断后，后台续拉下一批的间隔（毫秒） */
  readonly autoContinueDelayMs: number;
}

/** 定义一个平台：保留 id 的字面量类型，供 `PlatformId` 推导与各处映射表做穷尽检查 */
export function definePlatform<const T extends PlatformDef>(def: T): T {
  return def;
}
