import { definePlatform } from './def.ts';

export const codeforces = definePlatform({
  meta: {
    id: 'codeforces',
    name: 'Codeforces',
    nameEn: 'Codeforces',
    hasOfficialApi: true,
    homepage: 'https://codeforces.com',
    sync: 'auto',
    hasBank: true,
    difficultyScale: 'cf-rating',
    syncSources: ['none'],
    hasCalendar: true,
    hasParticipation: true,
  },
  color: '#58a3ff',
  hosts: {
    // CF 建议 ≤2 req/s（≥500ms）→ 取 2s
    'codeforces.com': 2000,
  },
  autoContinueDelayMs: 40_000,
});
