import { definePlatform } from './def.ts';

export const nowcoder = definePlatform({
  meta: {
    id: 'nowcoder',
    name: '牛客',
    nameEn: 'Nowcoder',
    hasOfficialApi: false,
    homepage: 'https://ac.nowcoder.com',
    sync: 'auto',
    hasBank: true,
    difficultyScale: 'nowcoder-score',
    // 牛客自 2026-10 起是多来源：主站在线编程 + ACM 练习 + 竞赛提交（见 server 的 adapters/nowcoder.ts）
    syncSources: ['practice', 'contest'],
    hasCalendar: true,
    hasParticipation: true,
  },
  color: '#69d7a5',
  hosts: {
    'gw-c.nowcoder.com': 2000,
    'ac.nowcoder.com': 2000,
  },
  autoContinueDelayMs: 180_000,
});
