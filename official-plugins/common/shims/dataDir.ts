/**
 * 垫片：替换主程序的 `server/src/knowledge/store.ts`（打包时由构建脚本重定向到这里）。
 *
 * `analysis/icpcBoard.ts`（QOJ 难度推导）用它取用户数据目录写榜单 / 比赛页缓存。
 * 插件拿不到主程序的数据层，入口把 `ctx.dataDir` 交给这里。
 */

let dir = '';

/** 入口在 createPlatform() 里把 `ctx.dataDir` 交给这里 */
export function __setDataDir(value: string): void {
  dir = value;
}

/** 与主程序同名同签名：空串 = 不写磁盘缓存 */
export function effectiveDataDir(): string {
  return dir;
}
