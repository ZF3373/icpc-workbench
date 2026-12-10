import { definePlatform } from './def.ts';

export const pta = definePlatform({
  meta: {
    id: 'pta',
    name: 'PTA',
    nameEn: 'PTA',
    hasOfficialApi: false,
    homepage: 'https://pintia.cn',
    // Web 端 API（/api/problem-sets/...）对游客开放：公开题集与其中的提交不配 Cookie 也能同步；
    // 「我加入的题集」（课程作业、内部赛）只能登录后枚举 → Cookie 是**覆盖度增强**而不是必需品
    sync: 'cookie',
    hasBank: true,
    // 难度字段是 0-5 枚举（0=教师未标注 → 未知；1-5=入门/简单/中等/较难/困难）
    difficultyScale: 'pta-level-5',
    syncSources: ['practice'],
    hasCalendar: true,
    // 账号名是 19 位数字 userId，站点提供「当前登录用户」接口 → 可由凭据反查账号
    identify: true,
  },
  // PTA / 拼题A：暗色底可读的朱红（与 DashOJ 玫红、代码源橙区分）
  color: '#ff6b5b',
  hosts: {
    // 请求特征是「多而小」（一次同步至少 1 + 题集数次），按最坏情况的短时密度定档
    'pintia.cn': 2000,
    // 同一适配器的 checkAuth / identify 走该子域
    'passport.pintia.cn': 2000,
  },
  // 单次同步天然要打「题集数」次请求，续拉间隔给足
  autoContinueDelayMs: 180_000,
});
