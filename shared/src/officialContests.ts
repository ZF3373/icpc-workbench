/**
 * 「官方赛事」板块（ICPC 官方赛历 + ICPC 北京总部公告 + 报名入口）的跨端类型。
 * 数据来源都是公开页面 / 公开 JSON API；本模块不定义抓取逻辑（在 server/src/contests）。
 */

export type OfficialNoticeKind = 'notice' | 'event' | 'news'

/** ICPC 官方赛历的一条（icpc.global/api/contest/public/contests-under） */
export interface OfficialContestItem {
  /** 稳定 id：`icpc-<官方 id>` */
  id: string
  name: string
  /** 比赛日 YYYY-MM-DD（官方只有日期，无具体时刻） */
  date: string | null
  /** 报名开始 / 截止日，YYYY-MM-DD（没有则 null） */
  registrationStart: string | null
  registrationEnd: string | null
  /** 官方 regActive 原值（截至抓取时刻） */
  regActive: boolean
  capacity: number | null
  registered: number | null
  abbreviation: string
  /** ICPC 官网 Regional Finder 的该场链接 */
  url: string
}

/** ICPC 北京总部（icpc.pku.edu.cn）公告列表的一条 */
export interface OfficialNoticeItem {
  id: string
  title: string
  /** 发布日期 YYYY-MM-DD（页面只给到月日 + 年，已归一） */
  date: string | null
  url: string
  kind: OfficialNoticeKind
}

/** 赛事中心「官方赛事」里的固定入口（报名 / 指南） */
export interface OfficialLinkItem {
  id: string
  label: string
  url: string
  description?: string
}

/** GET /api/contests/official 响应 */
export interface OfficialBoardResponse {
  fetchedAt: string
  /** 官方赛区赛季名（如 The 2026-2027 ICPC Asia East Contests） */
  seasonName: string | null
  icpcYear: number | null
  contests: OfficialContestItem[]
  notices: OfficialNoticeItem[]
  links: OfficialLinkItem[]
  /** 子源失败信息；为空表示全成功 */
  failures: string[]
}

/** 固定入口（2026-12-17 实测可访问） */
export const OFFICIAL_LINKS: readonly OfficialLinkItem[] = [
  { id: 'icpc-register', label: 'ICPC Register', url: 'https://icpc.global/register', description: 'ICPC 官方队伍与赛事注册入口' },
  { id: 'ccpc-signup', label: 'CCPC 报名系统', url: 'https://signup.ccpc.io/', description: '中国大学生程序设计竞赛报名系统入口' },
  { id: 'pta-icpc-guide', label: 'PTA 及 ICPC 报名指南', url: 'https://www.kdocs.cn/l/crFG2exv8gki', description: 'PINTIA ICPC 报名系统使用指南' },
]
