/**
 * 版本号解析与比较（`0.2.1` / `v0.2.1` / `v1.0.0-beta.1`）。
 *
 * 两处用途：应用自身的更新检查（`routes/update.ts`）与「随应用插件」的新旧判定
 * （`plugins/bundled.ts` 用随包版本决定要不要覆盖已装插件）。抽成独立模块是为了让插件层
 * 不反向依赖路由层。
 */

/** "v0.2.1" → [0,2,1]；无法解析返回 null。前缀 v 可省，prerelease 后缀忽略。 */
export function parseVersion(tag: string): number[] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(tag.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** a<b 返回 -1，a>b 返回 1，相等返回 0；无法解析按 [0,0,0] 处理。 */
export function compareVersions(a: string, b: string): number {
  const va = parseVersion(a) ?? [0, 0, 0];
  const vb = parseVersion(b) ?? [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const x = va[i] ?? 0;
    const y = vb[i] ?? 0;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}
