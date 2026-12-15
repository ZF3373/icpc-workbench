import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import JSZip from 'jszip';

export const BACKUP_ZIP_MAX_BYTES = 128 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 512 * 1024 * 1024;
const MAX_FILES = 10_000;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const IMAGE_PATH = /^uploads\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}\.(?:png|jpe?g|gif|webp)$/;

export interface SnapshotFile { path: string; bytes: number; sha256: string }
export interface SnapshotManifest {
  format: 'icpc-workbench-backup';
  version: 1;
  createdAt: string;
  knowledgePresent: boolean;
  uploadsPresent: boolean;
  files: SnapshotFile[];
}

export function snapshotDirFor(dbBackup: string): string {
  return dbBackup.replace(/\.db$/, '.snapshot');
}

function limitFor(name: string): number {
  if (name === 'database.db') return 256 * 1024 * 1024;
  if (name === 'knowledge/annotations.jsonl') return 32 * 1024 * 1024;
  if (IMAGE_PATH.test(name)) return 5 * 1024 * 1024;
  throw new Error('恢复包含有不支持的文件路径');
}

function digest(bytes: Buffer): string { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function plainFile(target: string): fs.Stats {
  const stat = fs.lstatSync(target);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('备份只支持普通文件，请先移除目录或符号链接');
  return stat;
}

function plainDirectory(target: string): void {
  const stat = fs.lstatSync(target);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('恢复点目录不能是符号链接');
}

function fileInfo(filePath: string, name: string): SnapshotFile {
  const stat = plainFile(filePath);
  if (stat.size > limitFor(name)) throw new Error(`恢复点文件超过上限：${name}`);
  return { path: name, bytes: stat.size, sha256: digest(fs.readFileSync(filePath)) };
}

export function createCompanionSnapshot(dbBackup: string, dataDir: string): SnapshotManifest {
  const snapshotDir = snapshotDirFor(dbBackup);
  fs.mkdirSync(snapshotDir, { recursive: false });
  const annotations = path.join(dataDir, 'knowledge', 'annotations.jsonl');
  const uploads = path.join(dataDir, 'uploads');
  const manifest: SnapshotManifest = {
    format: 'icpc-workbench-backup', version: 1, createdAt: new Date().toISOString(),
    knowledgePresent: fs.existsSync(annotations), uploadsPresent: fs.existsSync(uploads),
    files: [fileInfo(dbBackup, 'database.db')],
  };
  let totalBytes = manifest.files[0].bytes;
  const add = (source: string, name: string) => {
    const info = fileInfo(source, name);
    manifest.files.push(info);
    totalBytes += info.bytes;
    if (manifest.files.length > MAX_FILES || totalBytes > MAX_EXPANDED_BYTES) {
      throw new Error('恢复点超过 512 MiB 或文件数量上限，请清理不需要的图片后重试');
    }
    const target = path.join(snapshotDir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  };
  if (manifest.knowledgePresent) {
    plainDirectory(path.dirname(annotations));
    add(annotations, 'knowledge/annotations.jsonl');
  }
  if (manifest.uploadsPresent) {
    const stat = fs.lstatSync(uploads);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('图片目录不能是符号链接');
    fs.mkdirSync(path.join(snapshotDir, 'uploads'));
    for (const entry of fs.readdirSync(uploads)) {
      const name = `uploads/${entry}`;
      if (!IMAGE_PATH.test(name)) throw new Error('图片目录含有不支持的文件，请检查后重试');
      add(path.join(uploads, entry), name);
    }
  }
  const manifestText = JSON.stringify(manifest);
  if (Buffer.byteLength(manifestText) > MAX_MANIFEST_BYTES) throw new Error('恢复点清单超过上限，请减少图片文件数量后重试');
  fs.writeFileSync(path.join(snapshotDir, 'manifest.json'), manifestText, 'utf8');
  return manifest;
}

function parseManifest(text: string): SnapshotManifest {
  if (Buffer.byteLength(text) > MAX_MANIFEST_BYTES) throw new Error('恢复包清单过大');
  let raw: Partial<SnapshotManifest>;
  try { raw = JSON.parse(text) as Partial<SnapshotManifest>; } catch { throw new Error('恢复包清单不是有效 JSON'); }
  if (!raw || raw.format !== 'icpc-workbench-backup' || raw.version !== 1
    || typeof raw.createdAt !== 'string' || !Number.isFinite(Date.parse(raw.createdAt))
    || typeof raw.knowledgePresent !== 'boolean' || typeof raw.uploadsPresent !== 'boolean'
    || !Array.isArray(raw.files) || raw.files.length < 1 || raw.files.length > MAX_FILES) {
    throw new Error('恢复包清单格式或版本不受支持');
  }
  let total = 0;
  const names = new Set<string>();
  for (const file of raw.files) {
    if (!file || typeof file.path !== 'string' || typeof file.bytes !== 'number'
      || !Number.isSafeInteger(file.bytes) || file.bytes < 0 || file.bytes > limitFor(file.path)
      || typeof file.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(file.sha256)
      || names.has(file.path)) throw new Error('恢复包文件清单无效或含有重复路径');
    names.add(file.path);
    total += file.bytes;
  }
  if (total > MAX_EXPANDED_BYTES) throw new Error('恢复包解压后超过 512 MiB 上限');
  if (!names.has('database.db') || names.has('knowledge/annotations.jsonl') !== raw.knowledgePresent
    || (!raw.uploadsPresent && [...names].some(name => name.startsWith('uploads/')))) {
    throw new Error('恢复包清单与知识点或图片状态不一致');
  }
  return raw as SnapshotManifest;
}

export function validateSqlite(file: string): void {
  const stat = plainFile(file);
  if (stat.size < 100 || stat.size > limitFor('database.db')) throw new Error('恢复包数据库大小无效');
  const handle = fs.openSync(file, 'r');
  const header = Buffer.alloc(16);
  try { fs.readSync(handle, header, 0, 16, 0); } finally { fs.closeSync(handle); }
  if (header.toString('latin1') !== 'SQLite format 3\0') throw new Error('恢复包数据库不是有效 SQLite 文件');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema = OFF');
    const check = db.prepare('PRAGMA quick_check').all() as Array<{ quick_check: string }>;
    if (check.length !== 1 || check[0].quick_check !== 'ok') throw new Error('恢复包数据库完整性校验失败');
    const required: Record<string, string[]> = {
      users: ['id', 'username'], platforms: ['id'], settings: ['key', 'value'],
      problems: ['id', 'platform', 'problem_key'], submissions: ['user_id', 'problem_id', 'verdict'],
      template_progress: ['user_id', 'template_id', 'status'],
    };
    for (const [table, columns] of Object.entries(required)) {
      const type = db.prepare('SELECT type FROM sqlite_master WHERE name = ?').get(table) as { type: string } | undefined;
      if (type?.type !== 'table') throw new Error('恢复包缺少工作台必需的数据表');
      const actual = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(row => row.name));
      if (!columns.every(column => actual.has(column))) throw new Error('恢复包数据库结构不兼容');
    }
  } finally { db.close(); }
}

export function validateCompanionSnapshot(dbBackup: string): SnapshotManifest | null {
  const snapshotDir = snapshotDirFor(dbBackup);
  if (!fs.existsSync(snapshotDir)) return null;
  const root = fs.lstatSync(snapshotDir);
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('恢复点配套快照目录无效');
  const manifestFile = path.join(snapshotDir, 'manifest.json');
  if (plainFile(manifestFile).size > MAX_MANIFEST_BYTES) throw new Error('恢复点清单过大');
  const manifest = parseManifest(fs.readFileSync(manifestFile, 'utf8'));
  const expectedFiles = new Set(['manifest.json', ...manifest.files.filter(file => file.path !== 'database.db').map(file => file.path)]);
  const inspectDirectory = (folder: string, relative: string): void => {
    for (const name of fs.readdirSync(folder)) {
      const target = path.join(folder, name);
      const key = relative ? `${relative}/${name}` : name;
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink()) throw new Error('恢复点配套文件不允许符号链接');
      if (stat.isDirectory()) {
        if (!['knowledge', 'uploads'].includes(key)) throw new Error('恢复点配套目录含有不支持的目录');
        inspectDirectory(target, key);
      } else if (!stat.isFile() || !expectedFiles.has(key)) {
        throw new Error('恢复点配套目录含有清单以外的文件');
      }
    }
  };
  inspectDirectory(snapshotDir, '');
  for (const folder of ['knowledge', 'uploads']) {
    const target = path.join(snapshotDir, folder);
    if (fs.existsSync(target)) plainDirectory(target);
  }
  for (const expected of manifest.files) {
    const source = expected.path === 'database.db' ? dbBackup : path.join(snapshotDir, expected.path);
    const actual = fileInfo(source, expected.path);
    if (actual.bytes !== expected.bytes || actual.sha256 !== expected.sha256) throw new Error('恢复点文件校验失败，请使用另一份备份');
  }
  return manifest;
}

export async function exportBackupZip(dbBackup: string): Promise<Buffer> {
  const manifest = validateCompanionSnapshot(dbBackup);
  if (!manifest) throw new Error('该旧恢复点不含完整配套快照，仅支持下载数据库');
  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify(manifest));
  for (const file of manifest.files) {
    zip.file(file.path, fs.readFileSync(file.path === 'database.db' ? dbBackup : path.join(snapshotDirFor(dbBackup), file.path)));
  }
  if (manifest.uploadsPresent) zip.folder('uploads');
  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 3 } });
  if (buffer.length > BACKUP_ZIP_MAX_BYTES) throw new Error('导出包超过 128 MiB 上限，请分开留存本地数据目录');
  return buffer;
}

/** Bound central-directory work before JSZip allocates an object for every entry. ZIP64 is unnecessary at these limits. */
function preflightZip(buffer: Buffer): void {
  let end = -1;
  for (let at = buffer.length - 22; at >= Math.max(0, buffer.length - 65_557); at--) {
    if (buffer.readUInt32LE(at) === 0x06054b50 && at + 22 + buffer.readUInt16LE(at + 20) === buffer.length) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new Error('恢复包 ZIP 目录无效');
  const count = buffer.readUInt16LE(end + 10);
  const centralSize = buffer.readUInt32LE(end + 12);
  const centralStart = buffer.readUInt32LE(end + 16);
  if (buffer.readUInt16LE(end + 4) !== 0 || buffer.readUInt16LE(end + 6) !== 0
    || buffer.readUInt16LE(end + 8) !== count || count > MAX_FILES + 3
    || centralStart + centralSize !== end) throw new Error('恢复包文件数量、分卷或目录格式不受支持');
  let position = centralStart;
  let actual = 0;
  const names = new Set<string>();
  while (position < end) {
    if (position + 46 > end || buffer.readUInt32LE(position) !== 0x02014b50) throw new Error('恢复包 ZIP 文件目录损坏');
    const nameBytes = buffer.readUInt16LE(position + 28);
    const extraBytes = buffer.readUInt16LE(position + 30);
    const commentBytes = buffer.readUInt16LE(position + 32);
    const next = position + 46 + nameBytes + extraBytes + commentBytes;
    if (next > end || ++actual > MAX_FILES + 3) throw new Error('恢复包文件目录超过上限');
    const name = buffer.subarray(position + 46, position + 46 + nameBytes).toString('hex');
    if (names.has(name)) throw new Error('恢复包包含重复文件名');
    names.add(name);
    if (buffer.readUInt16LE(position + 8) & 1) throw new Error('不支持加密恢复包');
    position = next;
  }
  if (actual !== count) throw new Error('恢复包文件数量与目录不一致');
}

/** Pause the inflater as soon as actual output exceeds its bound; never trust ZIP metadata alone. */
async function boundedEntry(entry: JSZip.JSZipObject, maximum: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let stopped = false;
    const chunks: Buffer[] = [];
    const stream = entry.nodeStream('nodebuffer');
    stream.on('data', (chunk: Buffer) => {
      if (stopped) return;
      size += chunk.length;
      if (size > maximum) { stopped = true; stream.pause(); reject(new Error('恢复包文件解压后超过上限')); return; }
      chunks.push(chunk);
    });
    stream.on('error', () => { if (!stopped) { stopped = true; reject(new Error('恢复包无法解压')); } });
    stream.on('end', () => { if (!stopped) resolve(Buffer.concat(chunks)); });
    stream.resume();
  });
}

export async function importBackupZip(buffer: Buffer, backupDir: string): Promise<{ file: string; size: number }> {
  if (!buffer.length || buffer.length > BACKUP_ZIP_MAX_BYTES) throw new Error('恢复包为空或超过 128 MiB 上限');
  preflightZip(buffer);
  const zip = await JSZip.loadAsync(buffer, { createFolders: false });
  const entries = Object.values(zip.files);
  if (entries.length > MAX_FILES + 3) throw new Error('恢复包文件数量过多');
  for (const entry of entries) {
    const info = entry as JSZip.JSZipObject & { unsafeOriginalName?: string; _data?: { uncompressedSize?: number } };
    if (info.unsafeOriginalName && info.unsafeOriginalName !== entry.name) throw new Error('恢复包含有目录穿越路径');
    const permissions = typeof entry.unixPermissions === 'string' ? parseInt(entry.unixPermissions, 8) : entry.unixPermissions;
    if (permissions && ((permissions >>> 12) & 0xf) === 0xa) throw new Error('恢复包不允许符号链接');
    if (entry.dir) {
      if (!['uploads/', 'knowledge/'].includes(entry.name)) throw new Error('恢复包含有不支持的目录');
      continue;
    }
    const maximum = entry.name === 'manifest.json' ? MAX_MANIFEST_BYTES : limitFor(entry.name);
    if (typeof info._data?.uncompressedSize === 'number' && info._data.uncompressedSize > maximum) {
      throw new Error('恢复包文件解压后超过上限');
    }
  }
  const manifestEntry = zip.file('manifest.json');
  if (!manifestEntry) throw new Error('恢复包缺少 manifest.json 清单');
  const manifest = parseManifest((await boundedEntry(manifestEntry, MAX_MANIFEST_BYTES)).toString('utf8'));
  const expectedNames = new Set(['manifest.json', ...manifest.files.map(file => file.path)]);
  if (entries.some(entry => !entry.dir && !expectedNames.has(entry.name))) throw new Error('恢复包含有清单以外的文件');
  fs.mkdirSync(backupDir, { recursive: true });
  const token = crypto.randomBytes(8).toString('hex');
  const stage = path.join(backupDir, `.import-${token}`);
  fs.mkdirSync(stage);
  let dbTarget: string | null = null;
  let sidecarTarget: string | null = null;
  try {
    for (const expected of manifest.files) {
      const entry = zip.file(expected.path);
      if (!entry) throw new Error('恢复包清单中的文件缺失');
      const content = await boundedEntry(entry, expected.bytes);
      if (content.length !== expected.bytes || digest(content) !== expected.sha256) throw new Error('恢复包文件大小或校验值不一致');
      const target = path.join(stage, expected.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, { flag: 'wx' });
    }
    validateSqlite(path.join(stage, 'database.db'));
    const now = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
    const file = `icpc-${now.slice(0, 8)}-${now.slice(8)}-manual-${token.slice(0, 8)}.db`;
    dbTarget = path.join(backupDir, file);
    sidecarTarget = snapshotDirFor(dbTarget);
    if (fs.existsSync(dbTarget) || fs.existsSync(sidecarTarget)) throw new Error('恢复点名称冲突，请重试');
    fs.mkdirSync(sidecarTarget);
    for (const folder of ['knowledge', 'uploads']) {
      const source = path.join(stage, folder);
      if (fs.existsSync(source)) fs.renameSync(source, path.join(sidecarTarget, folder));
    }
    if (manifest.uploadsPresent && !fs.existsSync(path.join(sidecarTarget, 'uploads'))) fs.mkdirSync(path.join(sidecarTarget, 'uploads'));
    fs.writeFileSync(path.join(sidecarTarget, 'manifest.json'), JSON.stringify(manifest));
    fs.writeFileSync(dbTarget.replace(/\.db$/, '.knowledge.json'), JSON.stringify({
      version: 2, completeSnapshot: true, present: manifest.knowledgePresent,
      createdAt: manifest.createdAt, file: 'annotations.jsonl',
      content: manifest.knowledgePresent ? fs.readFileSync(path.join(sidecarTarget, 'knowledge', 'annotations.jsonl'), 'utf8') : null,
    }));
    fs.renameSync(path.join(stage, 'database.db'), dbTarget);
    return { file, size: fs.statSync(dbTarget).size };
  } catch (error) {
    if (dbTarget) {
      fs.rmSync(dbTarget, { force: true });
      fs.rmSync(dbTarget.replace(/\.db$/, '.knowledge.json'), { force: true });
    }
    if (sidecarTarget) fs.rmSync(sidecarTarget, { recursive: true, force: true });
    throw error;
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}
