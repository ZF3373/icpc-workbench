import { definePlatform } from './def.ts';

export const daimayuan = definePlatform({
  meta: {
    id: 'daimayuan',
    name: '代码源',
    nameEn: 'Daimayuan',
    hasOfficialApi: false,
    homepage: 'https://bs.daimayuan.top',
    // 评测记录页需登录（会话 Cookie sid），题库公开
    sync: 'cookie',
    hasBank: true,
    difficultyScale: 'hydro-1-10',
    syncSources: ['none'],
    hasCalendar: true,
  },
  color: '#f2965c',
  hosts: {
    'bs.daimayuan.top': 1500,
  },
  autoContinueDelayMs: 120_000,
});
