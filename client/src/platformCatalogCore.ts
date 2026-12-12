/**
 * 平台目录（纯函数部分，可单测；请求与订阅见 platformCatalog.ts）。
 *
 * 主程序与前端都**不再内置任何 OJ**：平台的名称、颜色、元信息全部由插件提供，
 * 经服务端 `GET /api/settings/platforms` 在运行时下发。前端没有任何打包常量可回退 ——
 * 没装插件就是没有这个平台。
 *
 * 两类入口：
 * - `entry`（新增类入口：同步、题库拉取、手动录入、赛事日历）：只列**已启用**的平台；
 * - `data`（浏览已有数据的筛选：题目、提交历史、复习队列）：已启用 + 已有提交记录的平台，
 *   否则停用某平台后，它的旧数据就无从筛选查看了。
 */
import type { PlatformMeta } from '../../shared/src/index.ts';

export interface PlatformCatalogEntry {
  id: string;
  /** 平台展示名（来自插件清单） */
  name: string;
  /** 界面品牌色 */
  color: string;
  enabled: boolean;
  /** 库里已有该平台的提交记录（停用平台的旧数据仍需可查看） */
  hasData: boolean;
  /** 来源：外置插件（主程序不再有内置平台） */
  origin?: 'plugin';
  /** 完整平台元信息（服务端下发的描述；旧版本服务端只给名称/颜色时按最小形状补齐） */
  meta: PlatformMeta;
  /** 该平台在 VJudge 上的 OJ 字面量（题单导出为 Virtual Judge Markdown 用；无则 null） */
  vjudgeOj?: string | null;
  /** 是否已注册提交同步适配器 */
  hasAdapter?: boolean;
  /**
   * 插件的开关被停用（不是「平台被停用」）。
   *
   * 平台条目本身来自已加载的插件，插件停用后它就不再注册；但数据还在、插件也还在已安装列表里。
   * 这类平台只在**浏览已有数据**的筛选里保留（否则用户会以为平台和数据一起没了），
   * 新增类入口（同步、题库、录入）一律不出现。
   */
  pluginDisabled?: boolean;
}

export type PlatformVisibility = 'entry' | 'data';

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

const SYNC_MODES = new Set(['auto', 'cookie', 'manual']);

/** 用服务端下发的字段拼出平台元信息；缺失项按最小形状兜底（宁可少显示，不可渲染成空白） */
function metaOf(id: string, name: string, row: Record<string, unknown>): PlatformMeta {
  const sync = str(row.sync);
  const scale = str(row.difficultyScale);
  const sources = Array.isArray(row.syncSources)
    ? (row.syncSources as unknown[]).filter((s): s is 'contest' | 'practice' | 'none' =>
        s === 'contest' || s === 'practice' || s === 'none')
    : [];
  return {
    id,
    name,
    nameEn: str(row.nameEn) ?? name,
    hasOfficialApi: row.hasOfficialApi === true,
    homepage: str(row.homepage) ?? '',
    sync: sync !== null && SYNC_MODES.has(sync) ? (sync as PlatformMeta['sync']) : 'cookie',
    hasBank: row.hasBank === true,
    difficultyScale: (scale ?? 'none') as PlatformMeta['difficultyScale'],
    syncSources: sources.length > 0 ? sources : ['none'],
    ...(row.identify === true ? { identify: true } : {}),
    ...(row.hasCalendar === true ? { hasCalendar: true } : {}),
    ...(row.hasParticipation === true ? { hasParticipation: true } : {}),
  };
}

function normalize(raw: unknown): PlatformCatalogEntry[] | null {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { platforms?: unknown }).platforms)) {
    return null;
  }
  const out: PlatformCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const row of (raw as { platforms: unknown[] }).platforms) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const id = str(r.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = str(r.name) ?? id;
    out.push({
      id,
      name,
      color: str(r.color) ?? '#8c8c8c',
      // 单个平台缺 enabled：视为启用（宁可多显示，也不让一个平台凭空消失）
      enabled: r.enabled !== false,
      hasData: r.hasData === true,
      origin: 'plugin',
      meta: metaOf(id, name, r),
      vjudgeOj: str(r.vjudgeOj),
      hasAdapter: r.hasAdapter === true,
      ...(r.pluginDisabled === true ? { pluginDisabled: true } : {}),
    });
  }
  return out;
}

/**
 * 把接口返回整理成目录；结构不合法时返回 null（调用方保持原状，不把界面清空）。
 *
 * 清单为空是**合法**结果（一个插件都没装）→ 返回空数组，调用方据此清空界面；
 * 否则卸载掉全部插件后，目录会一直停在旧内容上。
 */
export function parsePlatformCatalog(raw: unknown): PlatformCatalogEntry[] | null {
  return normalize(raw);
}

/** 按入口类型筛选可见平台，顺序沿用服务端下发的顺序（即注册顺序 = 展示顺序） */
export function visiblePlatforms(
  entries: readonly PlatformCatalogEntry[],
  mode: PlatformVisibility,
): PlatformMeta[] {
  const keep = new Set<string>();
  for (const e of entries) {
    // 插件被停用：只有「浏览已有数据」的筛选保留它（数据还在，只是不能再拉）
    if (e.pluginDisabled === true && !(mode === 'data' && e.hasData)) continue;
    if (e.enabled || (mode === 'data' && e.hasData)) keep.add(e.id);
  }
  return entries.filter((e) => keep.has(e.id)).map((e) => e.meta);
}

/** 从目录里取某个平台的展示信息（id 不在目录里时返回 undefined） */
export function platformEntryOf(
  entries: readonly PlatformCatalogEntry[],
  id: string,
): PlatformCatalogEntry | undefined {
  return entries.find((e) => e.id === id);
}
