import { definePlatform } from './def.ts';

export const dashoj = definePlatform({
  meta: {
    id: 'dashoj',
    name: 'DashOJ',
    nameEn: 'DashOJ',
    hasOfficialApi: false,
    homepage: 'https://dashoj.com',
    // 评测记录页对游客开放（GET /record?uidOrName={handle} 匿名可按用户名过滤），故无需 Cookie
    sync: 'auto',
    hasBank: true,
    // Hydro 1-10 难度字段，复用 hydro-1-10 标度（与代码源同源映射表）
    difficultyScale: 'hydro-1-10',
    syncSources: ['none'],
    hasCalendar: true,
  },
  // DashOJ：暗色底可读的玫红（与代码源橙区分）
  color: '#e879a6',
  hosts: {
    'dashoj.com': 1500,
  },
  autoContinueDelayMs: 120_000,
});
