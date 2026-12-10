/**
 * 平台启用状态的前端目录（纯函数部分，可单测；请求与订阅见 platformCatalog.ts）。
 *
 * 「停用一个平台」只隐藏入口、不删数据，因此界面分两类入口：
 * - `entry`（新增类入口：同步、题库拉取、手动录入、赛事日历）：只列**已启用**的平台；
 * - `data`（浏览已有数据的筛选：题目、提交历史、复习队列）：已启用 + 已有提交记录的平台，
 *   否则停用某平台后，它的旧数据就无从筛选查看了。
 *
 * 服务端未返回或版本较旧（没有该接口）时，按「全部启用」处理 —— 与旧行为一致，
 * 页面不会因为这一份可选数据而变空。
 */
import { PLATFORMS, type PlatformId, type PlatformMeta } from '../../shared/src/index.ts';

export interface PlatformCatalogEntry {
  id: PlatformId;
  enabled: boolean;
  /** 库里已有该平台的提交记录（停用平台的旧数据仍需可查看） */
  hasData: boolean;
}

export type PlatformVisibility = 'entry' | 'data';

/** 全部平台视为启用（目录尚未加载 / 加载失败 / 服务端版本较旧时的回退） */
export function allPlatformsEnabled(): PlatformCatalogEntry[] {
  return PLATFORMS.map((p) => ({ id: p.id as PlatformId, enabled: true, hasData: false }));
}

function normalize(raw: unknown): PlatformCatalogEntry[] {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { platforms?: unknown }).platforms)) return [];
  const byId = new Map<string, { enabled?: unknown; hasData?: unknown }>();
  for (const row of (raw as { platforms: unknown[] }).platforms) {
    if (row && typeof row === 'object' && typeof (row as { id?: unknown }).id === 'string') {
      byId.set((row as { id: string }).id, row as { enabled?: unknown; hasData?: unknown });
    }
  }
  return PLATFORMS.map((p) => {
    const row = byId.get(p.id);
    // 单个平台缺项：视为启用（宁可多显示，也不让一个平台凭空消失）
    return {
      id: p.id as PlatformId,
      enabled: row ? row.enabled !== false : true,
      hasData: row ? row.hasData === true : false,
    };
  });
}

/** 把接口返回整理成目录；结构不合法时返回 null（调用方保持原状，不把界面清空） */
export function parsePlatformCatalog(raw: unknown): PlatformCatalogEntry[] | null {
  const entries = normalize(raw);
  return entries.length === PLATFORMS.length ? entries : null;
}

/** 按入口类型筛选可见平台，顺序沿用共享平台清单（即展示顺序） */
export function visiblePlatforms(entries: readonly PlatformCatalogEntry[], mode: PlatformVisibility): PlatformMeta[] {
  const keep = new Set<PlatformId>();
  for (const e of entries) {
    if (e.enabled || (mode === 'data' && e.hasData)) keep.add(e.id);
  }
  return PLATFORMS.filter((p) => keep.has(p.id as PlatformId));
}
