/**
 * 测试夹具：12 个 OJ 的声明式定义。
 *
 * 主程序不再内置任何 OJ（`shared/src/platforms` 只剩类型），平台清单与元信息由插件提供。
 * 既有测试需要一个「官方插件都装好了」的运行时才能继续覆盖同步 / 题库 / 回填 / 赛事等链路，
 * 所以把原先的 12 份定义搬到这里：**只存在于测试里**，生产进程一个平台都不注册。
 *
 * 数值与原 `shared/src/platforms/*.ts` 逐字一致（搬自 git 历史），保证回归口径不变。
 */
import { definePlatform, type PlatformDef } from '../../../shared/src/platforms/def.ts';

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


export const qoj = definePlatform({
  meta: {
    id: 'qoj',
    name: 'QOJ',
    nameEn: 'QOJ',
    hasOfficialApi: false,
    homepage: 'https://qoj.ac',
    // 无公开提交 API（/api/* 恒返回 401），提交记录只有服务端渲染的 /submissions 分页 HTML 可用；
    // 站点前置 Cloudflare 托管挑战，除登录会话（2026-10 起站点名为 __Host-UOJSESSID，旧名 UOJSESSID，
    // 发送前由 withHardenedSessionCookie 统一改名）外通常还需浏览器签发的 cf_clearance。
    sync: 'cookie',
    // 无公开题库页（站点在 Cloudflare 挑战之后，且数据模型没有难度字段）
    hasBank: false,
    // 平台自身**没有难度字段**（none = 同步路径不下发难度）；库内难度由回填路径用 ICPC/CCPC
    // 公开榜单档位推导，落库标度为 icpc-tier（见 server 的 analysis/icpcBoard.ts）
    difficultyScale: 'none',
    syncSources: ['none'],
    hasParticipation: true,
    hasCalendar: true,
  },
  // QOJ / Universal Cup：暗色底可读的紫罗兰
  color: '#b18cff',
  hosts: {
    'qoj.ac': 2500,
  },
  autoContinueDelayMs: 180_000,
});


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


export const shumeng = definePlatform({
  meta: {
    id: 'shumeng',
    name: '曙梦OJ',
    nameEn: 'Shumeng OJ',
    hasOfficialApi: false,
    homepage: 'https://oj.shumeng.tech',
    // Hydro 口径：游客访问 /record 一律跳登录，需要会话 sid
    sync: 'cookie',
    hasBank: true,
    difficultyScale: 'hydro-1-10',
    syncSources: ['none'],
    // Hydro 任意页面都内嵌 window.UserContext（游客 _id=0/uname=Guest，登录后为真实 uid/uname），
    // 因此应用内登录后能直接反查账号并自动绑定，用户不必手填用户名。
    identify: true,
    hasCalendar: true,
  },
  // 曙梦 OJ：品牌深蓝的亮化版（与 Codeforces 天蓝区分）
  color: '#8aa8ff',
  hosts: {
    'oj.shumeng.tech': 1500,
  },
  autoContinueDelayMs: 120_000,
});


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
    hasCalendar: true,
  },
  color: '#49b9aa',
  hosts: {
    'vjudge.net': 2000,
  },
  autoContinueDelayMs: 120_000,
});

/** 全部夹具平台定义；顺序即展示顺序（VJudge 是转发站，必须排末尾） */
export const FIXTURE_PLATFORM_DEFS: readonly PlatformDef[] = [
  codeforces, atcoder, luogu, nowcoder, daimayuan, leetcode, jisuanke, qoj, dashoj, shumeng, pta, vjudge,
];
