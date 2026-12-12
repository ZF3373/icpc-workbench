/**
 * 官方插件列表（应用内可安装的官方插件）。
 *
 * ## 可用性要求（风险 9）
 *
 * 列表与下载失败**绝不能**影响应用启动和已安装插件的使用：
 * - 本模块不在启动路径上调用；只有前端打开「插件」页时才拉一次；
 * - 拉取失败 → 回退到磁盘缓存（`<dataDir>/plugin-index-cache.json`），并标 `stale`；
 * - 没有缓存 → 返回空列表 + 错误原因，界面显示「离线，无法获取官方插件列表」，
 *   已安装插件的列表/启停/使用完全不受影响（它们读的是本地 DB）。
 *
 * ## 来源
 *
 * 官方源地址来自环境变量 `ICPC_PLUGIN_REGISTRY`（默认指向项目方的静态索引），
 * 不支持用户配置第三方源（用户明确要求）。索引是一个 JSON：
 *
 *   { "version": 1, "plugins": [ { "id", "name", "version", "kind", "description",
 *       "author", "downloadUrl", "sha256", "size", "apiVersion" } ] }
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 官方索引条目 */
export interface OfficialPluginEntry {
  id: string;
  name: string;
  version: string;
  kind: string;
  description?: string;
  author?: string;
  /** 插件包（zip）下载地址 */
  downloadUrl: string;
  /** 期望的 zip sha256（下载后校验；不匹配即拒绝） */
  sha256?: string;
  /** 期望大小（字节，可选） */
  size?: number;
  apiVersion: number;
  /** 是否已在本机安装（服务端填充） */
  installed?: boolean;
  installedVersion?: string | null;
}

export interface OfficialRegistry {
  plugins: OfficialPluginEntry[];
  /** true = 本次没能取到在线索引，返回的是磁盘缓存 */
  stale: boolean;
  /** 取索引失败的原因（stale=true 时有值） */
  error?: string;
  /** 索引的拉取时间（ISO） */
  fetchedAt?: string;
}

/** 默认官方索引地址（由插件仓库 ZF3373/ICPCWorkbench-plugins 的 GitHub Pages 提供；可用环境变量覆盖，供自建发行版使用） */
const DEFAULT_REGISTRY_URL = 'https://zf3373.github.io/ICPCWorkbench-plugins/index.json';

export function registryUrl(): string {
  const custom = process.env.ICPC_PLUGIN_REGISTRY?.trim();
  return custom && custom !== '' ? custom : DEFAULT_REGISTRY_URL;
}

const CACHE_FILE = 'plugin-index-cache.json';
/** 缓存有效期：24h 内直接用缓存，避免每次打开插件页都打网络 */
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

interface CacheShape {
  fetchedAt: string;
  plugins: OfficialPluginEntry[];
}

function cachePath(dataDir: string): string {
  return path.join(dataDir, CACHE_FILE);
}

function readCache(dataDir: string): CacheShape | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(cachePath(dataDir), 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const o = raw as Partial<CacheShape>;
    if (!Array.isArray(o.plugins) || typeof o.fetchedAt !== 'string') return null;
    return { fetchedAt: o.fetchedAt, plugins: o.plugins.filter(isValidEntry) };
  } catch {
    return null;
  }
}

function writeCache(dataDir: string, plugins: OfficialPluginEntry[]): void {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      cachePath(dataDir),
      JSON.stringify({ fetchedAt: new Date().toISOString(), plugins }, null, 2),
    );
  } catch {
    // 缓存写不了不影响功能（下次还是在线拉）
  }
}

function isValidEntry(v: unknown): v is OfficialPluginEntry {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.id === 'string' &&
    o.id !== '' &&
    typeof o.name === 'string' &&
    typeof o.version === 'string' &&
    typeof o.kind === 'string' &&
    typeof o.downloadUrl === 'string' &&
    /^https?:\/\//.test(o.downloadUrl) &&
    typeof o.apiVersion === 'number'
  );
}

/** 拉在线索引（失败抛出，由调用方回退缓存） */
async function fetchOnline(fetchFn: typeof fetch): Promise<OfficialPluginEntry[]> {
  const res = await fetchFn(registryUrl(), {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { plugins?: unknown };
  if (!Array.isArray(body.plugins)) throw new Error('索引格式非法（缺少 plugins 数组）');
  return body.plugins.filter(isValidEntry);
}

/**
 * 取官方插件列表。
 *
 * @param opts.force 忽略 24h 缓存重新拉取（用户点「刷新」时）
 *
 * **永不抛出**：任何失败都降级成「缓存 + stale」或「空列表 + 错误原因」。
 */
export async function fetchOfficialRegistry(
  dataDir: string,
  opts: { force?: boolean; fetchFn?: typeof fetch } = {},
): Promise<OfficialRegistry> {
  const fetchFn = opts.fetchFn ?? fetch;
  const cache = readCache(dataDir);
  const fresh =
    cache !== null && Date.now() - new Date(cache.fetchedAt).getTime() < CACHE_TTL_MS;
  if (!opts.force && fresh) {
    return { plugins: cache!.plugins, stale: false, fetchedAt: cache!.fetchedAt };
  }
  try {
    const plugins = await fetchOnline(fetchFn);
    writeCache(dataDir, plugins);
    return { plugins, stale: false, fetchedAt: new Date().toISOString() };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (cache) return { plugins: cache.plugins, stale: true, error: msg, fetchedAt: cache.fetchedAt };
    return { plugins: [], stale: true, error: msg };
  }
}

/** 从索引里取一个插件条目（下载时用） */
export async function findOfficialPlugin(
  dataDir: string,
  pluginId: string,
  opts: { fetchFn?: typeof fetch } = {},
): Promise<OfficialPluginEntry | null> {
  const reg = await fetchOfficialRegistry(dataDir, { fetchFn: opts.fetchFn });
  return reg.plugins.find((p) => p.id === pluginId) ?? null;
}

export interface DownloadResult {
  ok: boolean;
  buffer?: Buffer;
  error?: string;
}

/** 下载并校验官方插件包（sha256 不匹配即拒绝） */
export async function downloadOfficialPlugin(
  entry: OfficialPluginEntry,
  opts: { fetchFn?: typeof fetch } = {},
): Promise<DownloadResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  try {
    const res = await fetchFn(entry.downloadUrl, {
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) return { ok: false, error: `下载失败：HTTP ${res.status}` };
    const buf = Buffer.from(await res.arrayBuffer());
    if (entry.size !== undefined && buf.length !== entry.size) {
      return { ok: false, error: `下载内容大小不符（期望 ${entry.size}，实际 ${buf.length}）` };
    }
    if (entry.sha256) {
      const got = crypto.createHash('sha256').update(buf).digest('hex');
      if (got.toLowerCase() !== entry.sha256.toLowerCase()) {
        return { ok: false, error: '下载内容校验失败（sha256 不匹配），已拒绝安装' };
      }
    }
    return { ok: true, buffer: buf };
  } catch (e) {
    return { ok: false, error: `下载失败：${e instanceof Error ? e.message : String(e)}` };
  }
}
