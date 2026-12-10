import { definePlatform } from './def.ts';

export const vjudge = definePlatform({
  meta: {
    id: 'vjudge',
    name: 'VJudge',
    nameEn: 'VJudge',
    hasOfficialApi: false,
    homepage: 'https://vjudge.net',
    sync: 'auto',
    // 转发站：本身不提供题库与难度
    hasBank: false,
    difficultyScale: 'none',
    // 按公开 status 分页拉取提交记录；不按比赛组织记录
    syncSources: ['practice'],
  },
  color: '#49b9aa',
  hosts: {
    'vjudge.net': 2000,
  },
  autoContinueDelayMs: 120_000,
});
