/** 题目身份的客户端镜像（与 server/src/problems/identity.ts 同一口径）。
 * 仅在旧服务端未下发 identity 时兜底；用于把笔记摘要按题目归并。 */
export function problemIdentityOf(platform: string, problemKey: string): string {
  let targetPlatform = platform
  let key = problemKey.trim().toLowerCase()
  if (targetPlatform === 'luogu' && /^cf\d/.test(key)) {
    targetPlatform = 'codeforces'
    key = key.slice(2)
  }
  if (targetPlatform === 'luogu' && key.startsWith('at_')) {
    targetPlatform = 'atcoder'
    key = key.slice(3)
  }
  if (targetPlatform === 'atcoder') key = key.replaceAll('_', '')
  return `${targetPlatform}:${key}`
}
