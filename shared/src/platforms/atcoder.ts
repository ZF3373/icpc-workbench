import { definePlatform } from './def.ts';

export const atcoder = definePlatform({
  meta: {
    id: 'atcoder',
    name: 'AtCoder',
    nameEn: 'AtCoder',
    hasOfficialApi: false,
    homepage: 'https://atcoder.jp',
    sync: 'auto',
    hasBank: true,
    difficultyScale: 'atcoder-kenkoooo-irt',
    syncSources: ['none'],
    hasCalendar: true,
    hasParticipation: true,
  },
  color: '#f2b75b',
  hosts: {
    // AtCoder 官方要求 ≥1s → 取 2.5s
    'atcoder.jp': 2500,
    // 提交记录、题库、难度模型、赛事日历都走社区镜像 kenkoooo.com（要求 ≥1s）→ 取 2s
    'kenkoooo.com': 2000,
  },
  autoContinueDelayMs: 120_000,
});
