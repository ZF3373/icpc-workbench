import { definePlatform } from './def.ts';

export const qoj = definePlatform({
  meta: {
    id: 'qoj',
    name: 'QOJ',
    nameEn: 'QOJ',
    hasOfficialApi: false,
    homepage: 'https://qoj.ac',
    // 无公开提交 API（/api/* 恒返回 401），提交记录只有服务端渲染的 /submissions 分页 HTML 可用；
    // 站点前置 Cloudflare 托管挑战，除登录会话（2026-10 起站点名为 __Host-UOJSESSID，旧名 UOJSESSID，
    // 发送前由 withHardenedSessionCookie 统一改名）外通常还需浏览器签发的 cf_clearance。
    sync: 'cookie',
    // 无公开题库页（站点在 Cloudflare 挑战之后，且数据模型没有难度字段）
    hasBank: false,
    // 平台自身**没有难度字段**（none = 同步路径不下发难度）；库内难度由回填路径用 ICPC/CCPC
    // 公开榜单档位推导，落库标度为 icpc-tier（见 server 的 analysis/icpcBoard.ts）
    difficultyScale: 'none',
    syncSources: ['none'],
    hasParticipation: true,
  },
  // QOJ / Universal Cup：暗色底可读的紫罗兰
  color: '#b18cff',
  hosts: {
    'qoj.ac': 2500,
  },
  autoContinueDelayMs: 180_000,
});
