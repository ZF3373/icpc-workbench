/**
 * 随应用附带的官方插件包（first-run 播种）。
 *
 * 背景：主程序不再内置任何 OJ —— 一个插件都不装时，软件里就真的没有 Codeforces / 洛谷……
 * 这对「从旧版本升级上来」的用户等于「更新之后平台全没了」，很容易被当成软件坏了。
 * 所以安装包里附一份已签名的官方插件（与官方仓库同一份产物），**首次启动自动装好**；
 * 平台代码仍然是插件，能停用、能卸载，只是默认就有。
 *
 * 三条约束（都体现在下面的实现里）：
 * 1. **尊重卸载**：装过就落台账（settings `plugins.bundled.<id>` = 当时的版本）。
 *    用户卸载后不会再被自动装回 —— 只有他在插件页点「恢复」才会。
 * 2. **不覆盖用户在用的版本**：已经装了同 id 的插件（哪怕是官方仓库下载的更新版）时只落台账、不动它。
 * 3. **离线可用**：包随安装包分发，安装走与官方仓库同一套验签（信任表在 `trustedKeys.ts`），
 *    不需要联网，也没有「下载失败 → 平台消失」这条路径。
 *
 * 资源形态：
 * - tsx 开发 / Docker：`server/assets/bundled-plugins/`（构建脚本 `--bundle` 生成，随仓库分发）；
 * - 桌面 SEA：这些 zip 被内嵌进 exe，启动时解到临时目录，再经 `setBundledPluginsDir()` 注入。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db/index.ts';
import { SERVER_ROOT } from '../server-root.ts';
import { compareVersions } from '../version.ts';
import { installFromZipBuffer } from './installer.ts';
import { listInstalledPlugins } from './store.ts';

/** 随应用附带的插件清单条目（`index.json` 里的一项） */
export interface BundledPluginEntry {
  id: string;
  name: string;
  version: string;
  /** 插件类型（旧版 index.json 可能没有；有则用于插件页分类展示） */
  kind?: string;
  /** zip 文件名（相对 bundled-plugins 目录） */
  file: string;
  sha256: string;
  size: number;
}

/** 目录清单（`bundled-plugins/index.json`） */
interface BundledIndex {
  version: number;
  plugins: BundledPluginEntry[];
}

/** 默认目录：仓库 / Docker 镜像里的 server/assets/bundled-plugins */
const DEFAULT_DIR = path.join(SERVER_ROOT, 'assets', 'bundled-plugins');

let injectedDir: string | null = null;

/** SEA 启动时把内嵌的插件包解到临时目录后注入（非 SEA 用默认目录） */
export function setBundledPluginsDir(dir: string | null): void {
  injectedDir = dir;
}

/** 当前生效的随应用插件目录（可能不存在：开发仓库未跑 `--bundle` 时就是这样） */
export function bundledPluginsDir(): string {
  return injectedDir ?? DEFAULT_DIR;
}

/** 读目录清单；目录 / 清单缺失或损坏 → 空表（不影响启动，插件页仍可从官方仓库装） */
export function readBundledIndex(dir: string = bundledPluginsDir()): BundledPluginEntry[] {
  const indexPath = path.join(dir, 'index.json');
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  } catch {
    return [];
  }
  const list = (raw as BundledIndex | null)?.plugins;
  if (!Array.isArray(list)) return [];
  const out: BundledPluginEntry[] = [];
  for (const p of list) {
    if (!p || typeof p.id !== 'string' || p.id === '') continue;
    if (typeof p.file !== 'string' || p.file === '') continue;
    if (typeof p.version !== 'string' || p.version === '') continue;
    // zip 文件名只允许同目录内的普通文件名：清单是随包资源，但不给路径穿越留口子
    if (p.file !== path.basename(p.file)) continue;
    out.push({
      id: p.id,
      name: typeof p.name === 'string' && p.name !== '' ? p.name : p.id,
      version: p.version,
      ...(typeof p.kind === 'string' && p.kind !== '' ? { kind: p.kind } : {}),
      file: p.file,
      sha256: typeof p.sha256 === 'string' ? p.sha256 : '',
      size: typeof p.size === 'number' ? p.size : 0,
    });
  }
  return out;
}

/** 台账键：这个插件曾经由「随应用附带」装过（卸载后不再自动装回） */
function ledgerKey(id: string): string {
  return `plugins.bundled.${id}`;
}

function readLedger(db: Db, id: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(ledgerKey(id)) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

function writeLedger(db: Db, id: string, version: string): void {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(ledgerKey(id), version);
}

/** 插件页展示用：随应用附带的插件 + 当前安装状态 */
export interface BundledPluginStatus extends BundledPluginEntry {
  installed: boolean;
  installedVersion: string | null;
  /** 装过又被卸载：界面提示「你卸载过它，需要时点恢复」 */
  previouslyInstalled: boolean;
}

export function listBundledPlugins(
  db: Db,
  dataDir: string,
  dir: string = bundledPluginsDir(),
): BundledPluginStatus[] {
  const installed = new Map(listInstalledPlugins(db, dataDir).map((p) => [p.id, p]));
  return readBundledIndex(dir).map((p) => ({
    ...p,
    installed: installed.has(p.id),
    installedVersion: installed.get(p.id)?.version ?? null,
    previouslyInstalled: readLedger(db, p.id) !== null,
  }));
}

/** 播种结果（启动日志与插件页「恢复」都照这个口径回话） */
export interface BundledSeedResult {
  /** 本次新装上的插件 id */
  installed: string[];
  /** 本次从更旧的版本升上来的插件 id（`旧版 → 新版`） */
  upgraded: Array<{ id: string; from: string; to: string }>;
  /** 已存在 / 已装过（尊重卸载）/ 文件损坏等原因跳过 */
  skipped: Array<{ id: string; reason: string }>;
  /** 安装失败（验签不过、包损坏等）：只记错误，不阻断启动 */
  failed: Array<{ id: string; error: string }>;
}

/**
 * 首次启动安装随应用附带的插件（幂等）。
 *
 * 版本策略：随包版本**更高**时升级（插件数据全在数据库，覆盖安装不动数据），
 * 用户在用的版本**不降级也不打平**覆盖 —— 从官方仓库装的更新版不会被随包旧版顶掉。
 *
 * @param only  只处理这些 id（插件页「恢复」用；缺省 = 清单里的全部）
 * @param force true = 即使用户卸载过也装回（只有用户显式点「恢复」才会这样）
 */
export async function seedBundledPlugins(
  db: Db,
  dataDir: string,
  opts: { only?: ReadonlySet<string>; force?: boolean; dir?: string } = {},
): Promise<BundledSeedResult> {
  const dir = opts.dir ?? bundledPluginsDir();
  const entries = readBundledIndex(dir).filter((p) => opts.only === undefined || opts.only.has(p.id));
  const result: BundledSeedResult = { installed: [], upgraded: [], skipped: [], failed: [] };
  if (entries.length === 0) return result;

  const installed = new Map(listInstalledPlugins(db, dataDir).map((p) => [p.id, p]));
  for (const entry of entries) {
    const existing = installed.get(entry.id);
    /** 随包版本比手上的新才覆盖（数据不动）；null = 需要装/升级 */
    let upgradeFrom: string | null = null;
    if (existing) {
      if (readLedger(db, entry.id) === null) writeLedger(db, entry.id, existing.version);
      if (compareVersions(entry.version, existing.version) <= 0) {
        // 用户在用的版本优先：不覆盖（官方仓库下载的更新版不能被随包旧版顶掉）
        result.skipped.push({ id: entry.id, reason: `已安装 ${existing.version}` });
        continue;
      }
      upgradeFrom = existing.version;
    } else {
      const seeded = readLedger(db, entry.id);
      if (seeded !== null && opts.force !== true) {
        result.skipped.push({ id: entry.id, reason: '曾随应用安装，已被用户卸载' });
        continue;
      }
    }

    const zipPath = path.join(dir, entry.file);
    let buf: Buffer;
    try {
      buf = fs.readFileSync(zipPath);
    } catch (e) {
      result.failed.push({ id: entry.id, error: `插件包读取失败: ${(e as Error).message}` });
      continue;
    }
    // 清单里的 sha256 是随包资源的完整性校验：包被替换/截断时不要装进去
    if (entry.sha256 !== '') {
      const actual = crypto.createHash('sha256').update(buf).digest('hex');
      if (actual !== entry.sha256) {
        result.failed.push({ id: entry.id, error: '插件包校验失败（与清单记录的 sha256 不一致）' });
        continue;
      }
    }
    const inst = await installFromZipBuffer(db, dataDir, buf, { overwrite: upgradeFrom !== null });
    if (!inst.ok) {
      result.failed.push({ id: entry.id, error: inst.error ?? String(inst.code) });
      continue;
    }
    writeLedger(db, entry.id, entry.version);
    if (upgradeFrom === null) result.installed.push(entry.id);
    else result.upgraded.push({ id: entry.id, from: upgradeFrom, to: entry.version });
  }
  return result;
}
