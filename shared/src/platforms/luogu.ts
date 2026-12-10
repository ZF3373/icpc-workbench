import { definePlatform } from './def.ts';

export const luogu = definePlatform({
  meta: {
    id: 'luogu',
    name: '洛谷',
    nameEn: 'Luogu',
    hasOfficialApi: false,
    homepage: 'https://www.luogu.com.cn',
    sync: 'cookie',
    hasBank: true,
    difficultyScale: 'luogu-2026-06',
    syncSources: ['none'],
    hasCalendar: true,
    hasParticipation: true,
  },
  color: '#45d5e5',
  hosts: {
    // 全表最严一档：请求稍密即下发人机校验（C3VK）挑战
    'www.luogu.com.cn': 4000,
  },
  autoContinueDelayMs: 90_000,
});
