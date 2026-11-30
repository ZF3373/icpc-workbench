import type { ContestInfo, PlatformId } from '../../../shared/src/index.ts';

/**
 * Hydro 系 OJ（代码源 / DashOJ / 曙梦）的赛事列表解析：**与站点无关**的纯函数部分。
 *
 * Hydro 比赛列表 `GET /contest?page={n}` + `Accept: application/json` 返回
 * `{ page, tpcount, tdocs: [{_id, docId, title, beginAt, endAt, attend, rule, rated, pids, ...}] }`
 * （2026-10-22 DashOJ 实测、2026-11-30 代码源实测：两站字段一致，beginAt/endAt 为 ISO8601 UTC，
 * docId 为比赛 ObjectId，`/contest/{docId}` 可访问）。
 * 各站点的差异（分类规则、URL 前缀、id 前缀、拉取页数）由调用方以参数注入。
 */

export interface HydroTdoc {
  _id?: string;
  docId?: string;
  title?: string;
  beginAt?: string | null;
  endAt?: string | null;
  /** 已报名人数（部分站点不给） */
  attend?: number;
  /** 是否 rated（代码源挑战赛 rated=true） */
  rated?: boolean;
  rule?: string;
}

export interface HydroContestSite {
  platform: PlatformId;
  /** 日历 id 前缀：`dmy-<docId>` / `dashoj-<docId>`（跨平台唯一） */
  idPrefix: string;
  /** 比赛页 URL 前缀 */
  urlBase: string;
  /** 标题 → 展示分类 */
  classify: (name: string) => string;
}

/** tdoc → ContestInfo；beginAt 缺失（时间待定）时 startTimeIso 为 null，不参与日程排序 */
export function toHydroContest(t: HydroTdoc, site: HydroContestSite): ContestInfo | null {
  const id = t.docId ?? t._id;
  if (!id) return null;
  const begin = t.beginAt ? Date.parse(t.beginAt) : NaN;
  const end = t.endAt ? Date.parse(t.endAt) : NaN;
  const durationMinutes =
    Number.isFinite(begin) && Number.isFinite(end) && end > begin ? Math.round((end - begin) / 60_000) : 0;
  return {
    id: `${site.idPrefix}-${id}`,
    platform: site.platform,
    name: (t.title ?? '').trim() || `${site.platform} 比赛 ${id}`,
    category: site.classify(t.title ?? ''),
    startTimeIso: Number.isFinite(begin) ? new Date(begin).toISOString() : null,
    durationMinutes,
    phase: 'UNKNOWN', // 阶段由聚合器按开始时间 + 时长统一推导（见 contestPhase）
    url: `${site.urlBase}/${id}`,
  };
}

/**
 * 解析一页 Hydro 比赛列表响应。返回 null 表示响应**不是**预期结构（接口变化 / 风控页），
 * 调用方据此抛错降级；返回空数组表示结构正常但这一页没比赛（翻到末尾）。
 */
export function parseHydroContestPage(body: unknown, site: HydroContestSite): ContestInfo[] | null {
  if (!body || typeof body !== 'object') return null;
  const tdocs = (body as { tdocs?: unknown }).tdocs;
  if (!Array.isArray(tdocs)) return null;
  const out: ContestInfo[] = [];
  for (const t of tdocs) {
    const c = toHydroContest(t as HydroTdoc, site);
    if (c) out.push(c);
  }
  return out;
}

/** 代码源：按赛事名归类（挑战赛 / 擂台赛 / 周赛 / 训练赛 / 比赛） */
export function classifyDaimayuanContest(name: string): string {
  const n = name.toLowerCase();
  if (n.includes('挑战赛')) return '挑战赛';
  if (n.includes('擂台')) return '擂台赛';
  if (n.includes('周赛')) return '周赛';
  if (n.includes('训练') || n.includes('模拟')) return '训练赛';
  if (n.includes('月赛')) return '月赛';
  if (n.includes('icpc') || n.includes('ccpc')) return 'ICPC';
  return '比赛';
}
