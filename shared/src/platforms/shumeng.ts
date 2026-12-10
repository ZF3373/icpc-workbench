import { definePlatform } from './def.ts';

export const shumeng = definePlatform({
  meta: {
    id: 'shumeng',
    name: '曙梦OJ',
    nameEn: 'Shumeng OJ',
    hasOfficialApi: false,
    homepage: 'https://oj.shumeng.tech',
    // Hydro 口径：游客访问 /record 一律跳登录，需要会话 sid
    sync: 'cookie',
    hasBank: true,
    difficultyScale: 'hydro-1-10',
    syncSources: ['none'],
    // Hydro 任意页面都内嵌 window.UserContext（游客 _id=0/uname=Guest，登录后为真实 uid/uname），
    // 因此应用内登录后能直接反查账号并自动绑定，用户不必手填用户名。
    identify: true,
  },
  // 曙梦 OJ：品牌深蓝的亮化版（与 Codeforces 天蓝区分）
  color: '#8aa8ff',
  hosts: {
    'oj.shumeng.tech': 1500,
  },
  autoContinueDelayMs: 120_000,
});
