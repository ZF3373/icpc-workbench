/**
 * 平台定义（插件化的单一来源）。
 *
 * 一个 OJ 的全部**声明式**信息只写在本目录的同名文件里（如 `luogu.ts`），
 * 各端不再各记一份：
 * - `meta`：平台元信息（名称、同步方式、能力开关）→ 汇总为 `PLATFORMS`；
 * - `color`：界面品牌色 → 汇总为 `PLATFORM_COLOR`；
 * - `hosts`：该平台会请求的站点域名及其**最小请求间隔** → 汇总进全局节流表；
 * - `autoContinueDelayMs`：同步被截断后的后台续拉间隔。
 *
 * 新增平台：加一个定义文件并在 `index.ts` 的列表里登记，再实现适配器
 * （`server/src/adapters/`）。`PlatformId` 由定义列表推导，任何按平台的
 * 映射表（`Record<PlatformId, …>`）漏写新平台都会在类型检查时报错。
 *
 * 注意：这里的字段是**两端都要用**的声明式配置。只在服务端运行的逻辑
 * （适配器、题库拉取器、元数据回填）仍在各自的模块里，不放进 shared。
 */
import type { DifficultyScale } from '../difficulty.ts';

/**
 * ID 是平台 id 的字面量类型。平台定义里按 string 声明（各定义文件保留自己的字面量），
 * 汇总后的 PLATFORMS 再收窄为由定义推导出的 PlatformId。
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
