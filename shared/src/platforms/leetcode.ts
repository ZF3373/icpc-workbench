import { definePlatform } from './def.ts';

export const leetcode = definePlatform({
  meta: {
    id: 'leetcode',
    name: 'LeetCode',
    nameEn: 'LeetCode',
    hasOfficialApi: false,
    homepage: 'https://leetcode.cn',
    // GraphQL 接口无官方公开 API；提交记录需登录 Cookie，题库匿名可访问。
    // 仅接入了力扣中国（leetcode.cn）——国际版 leetcode.com 的 GraphQL schema 不同，未接入。
    sync: 'cookie',
    hasBank: true,
    difficultyScale: 'leetcode-tier',
    syncSources: ['none'],
    hasCalendar: true,
  },
  color: '#ffa116',
  hosts: {
    'leetcode.cn': 1500,
  },
  autoContinueDelayMs: 120_000,
});
