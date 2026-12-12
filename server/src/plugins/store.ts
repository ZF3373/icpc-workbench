/**
 * 已安装插件的持久化（dataDir/plugins 目录 + DB 里的安装记录）。
 *
 * 目录形态（见设计文档 §10）：
 *   <dataDir>/plugins/<pluginId>/plugin.json   清单
 *   <dataDir>/plugins/<pluginId>/plugin.mjs    代码（ESM）
 *   <dataDir>/plugins/<pluginId>/signature.json 签名（可选）
 *
 * 为什么清单与代码都在磁盘、DB 只存状态：插件文件本身就是安装物（可被用户备份/搬运），
 * DB 只记录「装了什么、启用与否、最近一次错误」这些运行时状态，损坏了也能从目录重建。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db/index.ts';
import type { PluginManifest } from '../../../shared/src/index.ts';

/** 插件安装记录（DB 行 + 磁盘清单的合并视图） */
export interface InstalledPluginRecord {
  id: string;
  name: string;
  version: string;
  kind: string;
  apiVersion: number;
  /** 安装来源：官方 / 本地手动 / 第三方链接 */
  source: 'official' | 'local' | 'third-party';
  /** 官方安装时的签名校验结果；本地安装可能为 null（未提供签名） */
  signatureKeyId: string | null;
  enabled: boolean;
  installedAt: string;
  /** 最近一次加载/运行错误（null = 正常） */
  lastError: string | null;
  /** 清单（磁盘读出的原文；损坏时为 null） */
  manifest: PluginManifest | null;
  /** 插件目录绝对路径 */
  dir: string;
}

const PLUGIN_DIR_RE = /^[a-zA-Z0-9@._-]+$/;

/** 插件在磁盘上的目录（id 里的 / 用 __ 替代，避免 @scope/name 建出子目录） */
export function pluginDirName(pluginId: string): string {
  return pluginId.replace(/\//g, '__');
}

/** 校验目录名安全（防止路径穿越写文件） */
export function isSafePluginDirName(name: string): boolean {
  return PLUGIN_DIR_RE.test(name) && name !== '.' && name !== '..' && !name.includes('..');
}

export function pluginsRoot(dataDir: string): string {
  return path.join(dataDir, 'plugins');
}

export function pluginDirOf(dataDir: string, pluginId: string): string {
  return path.join(pluginsRoot(dataDir), pluginDirName(pluginId));
}

/** 读磁盘上的清单；不存在/损坏返回 null */
export function readManifestFile(dir: string): { raw: unknown; error: string | null } {
  const file = path.join(dir, 'plugin.json');
  try {
    const text = fs.readFileSync(file, 'utf8');
    return { raw: JSON.parse(text), error: null };
  } catch (e) {
    return { raw: null, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 确保 plugins 表存在（插件化第三步新增；老库启动时自动补建，不动既有表） */
export function ensurePluginTable(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS installed_plugins (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      version TEXT NOT NULL,
      kind TEXT NOT NULL,
      api_version INTEGER NOT NULL,
      source TEXT NOT NULL,
      signature_key_id TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      installed_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_error TEXT
    );
  `);
}

/**
 * 登记平台行（平台插件安装时调用）。
 *
 * `submissions.platform` 外键指向 `platforms` 表，新平台必须先登记到这里才能落库提交。
 * 用 INSERT OR IGNORE：重装同一平台不会覆盖既有行的名称（保留用户可见的历史名称）。
 */
export function ensurePlatformRow(db: Db, id: string, name: string, hasOfficialApi: boolean): void {
  db.prepare('INSERT OR IGNORE INTO platforms (id, name, has_official_api) VALUES (?, ?, ?)').run(
    id,
    name,
    hasOfficialApi ? 1 : 0,
  );
}

/** 写安装记录（覆盖式 upsert） */
export function upsertPluginRecord(
  db: Db,
  row: {
    id: string;
    name: string;
    version: string;
    kind: string;
    apiVersion: number;
    source: 'official' | 'local' | 'third-party';
    signatureKeyId: string | null;
    enabled: boolean;
  },
): void {
  db.prepare(
    `INSERT INTO installed_plugins (id, name, version, kind, api_version, source, signature_key_id, enabled, installed_at, last_error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), NULL)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       version = excluded.version,
       kind = excluded.kind,
       api_version = excluded.api_version,
       source = excluded.source,
       signature_key_id = excluded.signature_key_id,
       installed_at = excluded.installed_at,
       last_error = NULL`,
  ).run(
    row.id,
    row.name,
    row.version,
    row.kind,
    row.apiVersion,
    row.source,
    row.signatureKeyId,
    row.enabled ? 1 : 0,
  );
}

export function setPluginEnabled(db: Db, id: string, enabled: boolean): void {
  db.prepare('UPDATE installed_plugins SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
}

export function setPluginError(db: Db, id: string, error: string | null): void {
  db.prepare('UPDATE installed_plugins SET last_error = ? WHERE id = ?').run(error, id);
}

export function deletePluginRecord(db: Db, id: string): void {
  db.prepare('DELETE FROM installed_plugins WHERE id = ?').run(id);
}

interface PluginRow {
  id: string;
  name: string;
  version: string;
  kind: string;
  api_version: number;
  source: string;
  signature_key_id: string | null;
  enabled: number;
  installed_at: string;
  last_error: string | null;
}

/** 列出全部已安装插件（DB 行 + 磁盘清单合并；清单读不到时 manifest=null，界面显示损坏） */
export function listInstalledPlugins(db: Db, dataDir: string): InstalledPluginRecord[] {
  ensurePluginTable(db);
  const rows = db
    .prepare('SELECT * FROM installed_plugins ORDER BY installed_at ASC, id ASC')
    .all() as unknown as PluginRow[];
  return rows.map((row) => {
    const dir = pluginDirOf(dataDir, row.id);
    const { raw } = readManifestFile(dir);
    const manifest =
      raw && typeof raw === 'object' && (raw as { id?: unknown }).id === row.id
        ? (raw as PluginManifest)
        : null;
    return {
      id: row.id,
      name: row.name,
      version: row.version,
      kind: row.kind,
      apiVersion: row.api_version,
      source: row.source === 'official' || row.source === 'third-party' ? row.source : 'local',
      signatureKeyId: row.signature_key_id,
      enabled: row.enabled === 1,
      installedAt: row.installed_at,
      lastError: row.last_error,
      manifest,
      dir,
    };
  });
}

export function getInstalledPlugin(db: Db, dataDir: string, id: string): InstalledPluginRecord | undefined {
  return listInstalledPlugins(db, dataDir).find((p) => p.id === id);
}

/** 删除插件目录（卸载用；失败抛出，交由调用方决定是否继续） */
export function removePluginDir(dataDir: string, pluginId: string): void {
  const dir = pluginDirOf(dataDir, pluginId);
  const root = pluginsRoot(dataDir);
  // 双保险：只删 plugins 根目录下的直接子目录（防 path.join 被 .. 穿透）
  if (path.dirname(path.resolve(dir)) !== path.resolve(root)) {
    throw new Error(`拒绝删除 plugins 目录之外的路径: ${dir}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
}
