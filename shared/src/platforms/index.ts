/**
 * 平台定义汇总：各端用到的平台清单、颜色表、站点限速表、续拉间隔都由这里推导。
 *
 * **列表顺序即展示顺序**（平台下拉、账号卡片等）。VJudge 是转发站，必须排在末尾，
 * 否则约 7 处列表的首项会被它顶掉。
 */
import type { PlatformDef, PlatformMeta } from './def.ts';
import { atcoder } from './atcoder.ts';
import { codeforces } from './codeforces.ts';
import { daimayuan } from './daimayuan.ts';
import { dashoj } from './dashoj.ts';
import { jisuanke } from './jisuanke.ts';
import { leetcode } from './leetcode.ts';
import { luogu } from './luogu.ts';
import { nowcoder } from './nowcoder.ts';
import { pta } from './pta.ts';
import { qoj } from './qoj.ts';
import { shumeng } from './shumeng.ts';
import { vjudge } from './vjudge.ts';

/** 全部已接入的平台定义；新增平台在此登记一行 */
export const PLATFORM_DEFS = [
  codeforces,
  atcoder,
  luogu,
  nowcoder,
  daimayuan,
  leetcode,
  jisuanke,
  qoj,
  dashoj,
  shumeng,
  pta,
  vjudge,
] as const satisfies readonly PlatformDef[];

export type PlatformId = (typeof PLATFORM_DEFS)[number]['meta']['id'];

/** 各平台的元信息（不含颜色/限速等实现细节，可直接下发前端） */
export const PLATFORMS: readonly PlatformMeta<PlatformId>[] = PLATFORM_DEFS.map((def) => def.meta) as readonly PlatformMeta<PlatformId>[];

/**
 * 按平台取值，得到一张**穷尽**的映射表。
 * `PlatformId` 由定义列表推导，所以每个平台都会被覆盖到，无需再补默认值。
 */
function byPlatform<T>(pick: (def: PlatformDef) => T): Readonly<Record<PlatformId, T>> {
  const table = {} as Record<PlatformId, T>;
  for (const def of PLATFORM_DEFS) {
    table[def.meta.id] = pick(def);
  }
  return table;
}

export type PlatformMap<T> = Readonly<Record<PlatformId, T>>;

/** 各平台的界面品牌色 */
export const PLATFORM_COLOR: PlatformMap<string> = byPlatform((def) => def.color);

/** 各平台同步被截断后的后台续拉间隔（毫秒） */
export const AUTO_CONTINUE_DELAY_MS: PlatformMap<number> = byPlatform(
  (def) => def.autoContinueDelayMs,
);

/** 各平台站点的最小请求间隔（域名 → 毫秒，不含与平台无关的第三方站点） */
export const PLATFORM_HOST_MIN_INTERVAL_MS: Readonly<Record<string, number>> = Object.assign(
  {},
  ...PLATFORM_DEFS.map((def) => def.hosts),
);
