/**
 * 垫片：替换主程序的 `server/src/platform/index.ts`（打包时由构建脚本重定向到这里）。
 *
 * `vjudgeIdentity.ts` 用 `listPlatforms()` 判断「本应用有没有接入这个 OJ」，把 VJudge 上的
 * 题目映射回原 OJ。插件拿不到主程序的平台注册表，主程序通过 `ctx.listPlatforms()` 给出
 * 最小信息（平台 id + 它在 VJudge 上的 OJ 字面量），这里再转成源码期望的形状。
 */

interface RuntimePlatform {
  id: string;
  vjudgeOj?: string;
}

let lister: (() => RuntimePlatform[]) | null = null;

/** 入口在 createPlatform() 里把 `ctx.listPlatforms` 交给这里 */
export function __setPlatformLister(fn: (() => RuntimePlatform[]) | null): void {
  lister = fn;
}

export function listPlatforms(): Array<{ id: string; caps: { forwarding?: { vjudgeOj: string } } }> {
  return (lister?.() ?? []).map((p) => ({
    id: p.id,
    caps: p.vjudgeOj ? { forwarding: { vjudgeOj: p.vjudgeOj } } : {},
  }));
}
