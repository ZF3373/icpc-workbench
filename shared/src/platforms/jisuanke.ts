import { definePlatform } from './def.ts';

export const jisuanke = definePlatform({
  meta: {
    id: 'jisuanke',
    name: '计蒜客',
    nameEn: 'Jisuanke',
    hasOfficialApi: false,
    homepage: 'https://www.jisuanke.com',
    // 无公开 API；提交记录按「参加过的比赛」组织，需登录 Cookie 后逐赛拉取，题库非独立公开页
    sync: 'cookie',
    hasBank: true,
    difficultyScale: 'jisuanke-level-8',
    syncSources: ['contest', 'practice'],
    hasCalendar: true,
    hasParticipation: true,
  },
  color: '#7ee0a3', // 计蒜客品牌绿（暗色底可读版）
  hosts: {
    'www.jisuanke.com': 1500,
  },
  autoContinueDelayMs: 180_000,
});
