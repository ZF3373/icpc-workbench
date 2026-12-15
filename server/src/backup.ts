import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Db } from './db/index.ts';
import { localToday } from './dates.ts';
import { createCompanionSnapshot, snapshotDirFor, importBackupZip } from './backupSnapshot.ts';
import { recoverInterruptedRestore, restoreWithRollback } from './backupRestore.ts';

/**
 * SQLite 备份与恢复点：
 * - createBackup 用 VACUUM INTO 生成一致快照（WAL 模式下安全，无需停服）。
 * - 备份目录默认为数据库同级的 backups/；可通过 dir 参数覆盖（测试用）。
 * - 恢复采用「标记 + 重启生效」：进程内热恢复会与打开中的连接/WAL 冲突，
 *   因此只写 restore-pending.json，两个启动入口在 createDb 前调用
 *   applyPendingRestore 完成覆盖。
 *
 * 知识点源真相同步快照（关键）：
 *   知识点标注的源真相是 data/knowledge/annotations.jsonl，启动时 loadAnnotationsIntoDb
 *   会用它重建 problem_keypoints 表。因此「只回滚 .db 不回滚 JSONL」等于没回滚——
 *   更晚的 JSONL 会在下次启动时把标注整表覆盖回来。所以 createBackup 同时把
 *   annotations.jsonl 与 uploads 图片放进同名 .snapshot 目录，并用 SHA-256 清单校验。
 *   同名 .knowledge.json 继续保留兼容信息，applyPendingRestore 一起回滚数据库和附件。
 *   audit.jsonl 有意不纳入：它是追加型审计日志而非状态，回滚它只会白丢排查线索。
 */

export type BackupReason = 'manual' | 'daily' | 'pre-upgrade' | 'pre-import' | 'pre-reset' | 'pre-account-delete' | 'pre-webdav-sync';

/** 各 reason 的保留份数：超出后从最旧开始清理 */
const KEEP_PER_REASON: Record<BackupReason, number> = {
  manual: 10,
  daily: 7,
  'pre-upgrade': 3,
  'pre-import': 3,
  'pre-reset': 3,
  'pre-account-delete': 3,
  'pre-webdav-sync': 3,
};
/** 所有备份的总上限（兜底，防止磁盘无限膨胀） */
const KEEP_TOTAL = 30;

/**
 * 备份文件名：icpc-<UTC 时间戳>-<reason>.db
 * 尾部 `-<毫秒>` 是同一秒内连续备份时的退避后缀（见 createBackup）。
 * 必须把它纳入匹配，否则这些文件对 listBackupFiles 不可见 →
 * 永远进不了保留策略的清理集合（用户连点几下「立即备份」就留下永不回收的垃圾）。
 *
 * 退避后缀收两种形态：纯数字（正常退避）与 8 位十六进制（1000 个候选名全被占满时的
 * 兜底随机后缀）。两者都必须匹配，否则兜底产生的那份会变成永不回收的孤儿。
 */
const FILE_RE = /^icpc-(\d{8}-\d{6})-([a-z-]+?)(?:-\d{1,3}|-[0-9a-f]{8})?\.db$/;

interface BackupMeta {
  file: string;
  reason: BackupReason;
  createdAtMs: number;
  size: number;
  /** 是否带有配套的知识点 JSONL 快照（无此快照的旧备份只能回滚数据库） */
  knowledge: boolean;
  complete: boolean;
  totalSize: number;
  snapshotAtMs: number;
}

// ---------- 知识点 JSONL 伴生快照 ----------

const KNOWLEDGE_SNAPSHOT_SUFFIX = '.knowledge.json';
/** 标注源真相相对 dataDir 的路径（与 knowledge/store.ts 的 annotationsPath 一致） */
const ANNOTATIONS_REL = path.join('knowledge', 'annotations.jsonl');

/** 从数据库句柄推导备份目录（数据库同级的 backups/）；内存库无文件路径 → 必须传 dir */
export function backupDirFor(db: Db, dir?: string): string {
  if (dir) return dir;
  const rows = db.prepare('PRAGMA database_list').all() as Array<{ name: string; file: string }>;
  const main = rows.find((r) => r.name === 'main');
  if (!main?.file) throw new Error('无法确定数据库文件路径（内存库需显式传入备份目录）');
  return path.join(path.dirname(main.file), 'backups');
}

/** 备份 `xxx.db` 的伴生快照路径：`xxx.knowledge.json` */
function knowledgeSnapshotPath(backupDir: string, dbFile: string): string {
  return path.join(backupDir, dbFile.replace(/\.db$/, KNOWLEDGE_SNAPSHOT_SUFFIX));
}

/** 写出标注 JSONL 的伴生快照；源文件不存在时返回 false（新库尚无标注） */
function writeKnowledgeSnapshot(backupDir: string, dbFile: string, dataDir: string, includeEmpty: boolean): boolean {
  const source = path.join(dataDir, ANNOTATIONS_REL);
  const exists = fs.existsSync(source);
  if (!exists && !includeEmpty) return false;
  const payload = {
    version: 2,
    completeSnapshot: true,
    present: exists,
    createdAt: new Date().toISOString(),
    file: 'annotations.jsonl',
    content: exists ? fs.readFileSync(source, 'utf8') : null,
  };
  fs.writeFileSync(knowledgeSnapshotPath(backupDir, dbFile), JSON.stringify(payload), 'utf8');
  return true;
}

function listBackupFiles(dir: string): BackupMeta[] {
  if (!fs.existsSync(dir)) return [];
  const out: BackupMeta[] = [];
  for (const f of fs.readdirSync(dir)) {
    const m = f.match(FILE_RE);
    if (!m) continue;
    const stat = fs.statSync(path.join(dir, f));
    if (!stat.isFile()) continue;
    const snapshotDir = snapshotDirFor(path.join(dir, f));
    let totalSize = stat.size;
    let complete = false;
    let snapshotAtMs = stat.mtimeMs;
    const legacySnapshot = knowledgeSnapshotPath(dir, f);
    if (fs.existsSync(legacySnapshot) && fs.lstatSync(legacySnapshot).isFile()) totalSize += fs.statSync(legacySnapshot).size;
    if (fs.existsSync(snapshotDir)) {
      const root = fs.lstatSync(snapshotDir);
      if (root.isDirectory() && !root.isSymbolicLink()) {
        const addSize = (folder: string): void => {
          for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
            const target = path.join(folder, entry.name);
            if (entry.isDirectory()) addSize(target);
            else if (entry.isFile()) totalSize += fs.statSync(target).size;
          }
        };
        try {
          addSize(snapshotDir);
          const manifestFile = path.join(snapshotDir, 'manifest.json');
          if (fs.existsSync(manifestFile) && fs.statSync(manifestFile).size <= 2 * 1024 * 1024) {
            const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as { createdAt?: string };
            const createdAt = Date.parse(manifest.createdAt ?? '');
            if (Number.isFinite(createdAt)) snapshotAtMs = createdAt;
            complete = true;
          }
        } catch { /* Keep an invalid companion visible as an incomplete recovery point. */ }
      }
    }
    out.push({
      file: f,
      reason: m[2] as BackupReason,
      createdAtMs: stat.mtimeMs,
      size: stat.size,
      knowledge: complete || fs.existsSync(legacySnapshot),
      complete,
      totalSize,
      snapshotAtMs,
    });
  }
  return out.sort((a, b) => b.createdAtMs - a.createdAtMs);
}

function timestampFor(d = new Date()): string {
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

/** 创建备份（VACUUM INTO 一致快照），随后按保留策略清理旧备份。失败时抛错由调用方决定如何呈现。 */
export function createBackup(db: Db, reason: BackupReason, dir?: string, dataDir?: string): { file: string; size: number } {
  const backupDir = backupDirFor(db, dir);
  fs.mkdirSync(backupDir, { recursive: true });
  // 同一秒内可能创建多个备份（如连续手动点击）：文件已存在时退避到带毫秒后缀。
  // 退避名**必须复查存在性**：VACUUM INTO 要求目标不存在，而 `Date.now() % 1000` 只有 1000
  // 种取值、可能与既有文件撞名（实测撞上时抛 "file is not a database"）。
  //
  // 循环必须**有界**：候选名只有 1000 个，全被占满时无界 do/while 会永久空转
  //（实测 20 万次迭代仍在转），把一次「立即备份」变成卡死。占满后退到随机后缀 ——
  // 此时文件名不再可读，但「能备份成功」优先于「文件名好看」，且绝不空转。
  let file = `icpc-${timestampFor()}-${reason}.db`;
  if (fs.existsSync(path.join(backupDir, file))) {
    const CANDIDATES = 1000;
    let seq = Date.now() % CANDIDATES;
    let found = false;
    for (let i = 0; i < CANDIDATES; i += 1) {
      const candidate = `icpc-${timestampFor()}-${reason}-${seq}.db`;
      if (!fs.existsSync(path.join(backupDir, candidate))) {
        file = candidate;
        found = true;
        break;
      }
      seq = (seq + 1) % CANDIDATES;
    }
    if (!found) {
      // 极端情况：同一秒内已有 1001 份备份。用随机后缀兜底（32 位十六进制，
      // 碰撞概率可忽略；即便碰撞也由 VACUUM INTO 报错，不会静默写坏文件）。
      file = `icpc-${timestampFor()}-${reason}-${crypto.randomBytes(4).toString('hex')}.db`;
    }
  }
  const target = path.join(backupDir, file);
  // VACUUM INTO 要求目标不存在；路径中的单引号需要转义（SQL 字面量）
  db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  try {
    const sourceDir = dataDir ?? (dir ? backupDir : path.dirname(backupDir));
    createCompanionSnapshot(target, sourceDir);
    writeKnowledgeSnapshot(backupDir, file, sourceDir, true);
  } catch (error) {
    fs.rmSync(target, { force: true });
    fs.rmSync(snapshotDirFor(target), { recursive: true, force: true });
    fs.rmSync(knowledgeSnapshotPath(backupDir, file), { force: true });
    throw error;
  }
  pruneBackups(db, reason, dir);
  return { file, size: fs.statSync(target).size };
}

/** 按保留策略清理：同 reason 保留最近 KEEP_PER_REASON 份，总量兜底 KEEP_TOTAL */
export function pruneBackups(db: Db, reason: BackupReason, dir?: string): void {
  const backupDir = backupDirFor(db, dir);
  const all = listBackupFiles(backupDir);
  const sameReason = all.filter((b) => b.reason === reason);
  const doomed = new Set(sameReason.slice(KEEP_PER_REASON[reason]).map((b) => b.file));
  if (all.length > KEEP_TOTAL) {
    for (const b of all.slice(KEEP_TOTAL)) doomed.add(b.file);
  }
  // 待恢复目标永不清理（见 deleteBackup 的同款守卫）：它可能正被用户「点了恢复、等待重启」，
  // 删掉后 applyPendingRestore 会因备份缺失而静默清标记——用户看不到任何恢复失败提示。
  // 因此无论它是否超出同 reason 窗口或总量上限，都从待删清单剔除。
  const pending = readPendingRestore(db, dir)?.file;
  if (pending && doomed.delete(pending)) {
    console.log(`[backup] 保留待恢复目标 ${pending}（超出保留窗口也不清理，待重启应用恢复后再回收）`);
  }
  for (const f of doomed) {
    try {
      fs.unlinkSync(path.join(backupDir, f));
      // 伴生快照必须同生共死，否则备份目录里会堆无主的 .knowledge.json
      fs.rmSync(knowledgeSnapshotPath(backupDir, f), { force: true });
      fs.rmSync(snapshotDirFor(path.join(backupDir, f)), { recursive: true, force: true });
    } catch {
      // 清理失败不阻塞备份主流程
    }
  }
}

/** 列出全部备份（新→旧） */
export function listBackups(db: Db, dir?: string): BackupMeta[] {
  return listBackupFiles(backupDirFor(db, dir));
}

const RESTORE_MARKER = 'restore-pending.json';

/** 待恢复标记（restore-pending.json）的内容 */
export interface PendingRestore {
  file: string;
  requestedAt: string;
}

/**
 * 读取待恢复标记：无标记、标记损坏、file 字段非法时返回 null。
 * 与 applyPendingRestore 的容错口径一致——损坏的标记不会被当成待恢复目标。
 */
export function readPendingRestore(db: Db, dir?: string): PendingRestore | null {
  const backupDir = backupDirFor(db, dir);
  const markerPath = path.join(path.dirname(backupDir), RESTORE_MARKER);
  if (!fs.existsSync(markerPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { file?: unknown; requestedAt?: unknown };
    if (typeof raw.file !== 'string' || !FILE_RE.test(raw.file)) return null;
    return { file: raw.file, requestedAt: typeof raw.requestedAt === 'string' ? raw.requestedAt : '' };
  } catch {
    return null;
  }
}

/**
 * 解析备份文件的绝对路径（下载接口用）。
 * FILE_RE 白名单已禁止路径分隔符，天然防目录穿越；名称非法 / 文件不存在都抛错由调用方分流。
 */
export function backupFilePath(db: Db, file: string, dir?: string): string {
  const backupDir = backupDirFor(db, dir);
  if (!FILE_RE.test(file)) throw new Error(`备份名称非法: ${file}`);
  const target = path.join(backupDir, file);
  if (!fs.existsSync(target)) throw new Error(`备份不存在: ${file}`);
  return target;
}

/**
 * 删除单个恢复点：删除备份文件本身并连带其知识点伴生快照（.knowledge.json）。
 * FILE_RE 校验文件名（无路径分隔符，天然防目录穿越）；
 * 已登记为待恢复目标的备份拒绝删除——否则重启后的恢复会静默落空。
 */
export function deleteBackup(db: Db, file: string, dir?: string): void {
  const backupDir = backupDirFor(db, dir);
  const target = backupFilePath(db, file, dir);
  if (readPendingRestore(db, dir)?.file === file) {
    throw new Error('该备份已登记为待恢复目标（重启后生效），不能删除；请先重启应用完成或取消恢复');
  }
  fs.rmSync(target, { force: true });
  const snapshot = knowledgeSnapshotPath(backupDir, file);
  if (fs.existsSync(snapshot)) fs.rmSync(snapshot, { force: true });
  fs.rmSync(snapshotDirFor(target), { recursive: true, force: true });
}

/** Import validates an archive and registers a recovery point without changing live application data. */
export async function importBackupPackage(db: Db, bytes: Buffer, dir?: string): Promise<{ file: string; size: number }> {
  const imported = await importBackupZip(bytes, backupDirFor(db, dir));
  pruneBackups(db, 'manual', dir);
  return imported;
}

/**
 * 请求恢复：校验目标备份存在后写 restore-pending.json，重启时由
 * applyPendingRestore 覆盖数据库文件。返回实际写入的标记内容。
 */
export function requestRestore(db: Db, file: string, dir?: string): { file: string; requestedAt: string } {
  const backupDir = backupDirFor(db, dir);
  if (!FILE_RE.test(file) || !fs.existsSync(path.join(backupDir, file))) {
    throw new Error(`备份不存在或名称非法: ${file}`);
  }
  const dataDir = path.dirname(backupDir);
  const marker = { file, requestedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(dataDir, RESTORE_MARKER), JSON.stringify(marker), 'utf8');
  return marker;
}

/**
 * 启动时应用待恢复标记（必须在 createDb 之前调用）：
 * 先原子地用备份覆盖数据库文件（连同删除 WAL/SHM 残留），成功后再清除标记。
 * 永久性失败（标记非法 / 备份缺失）与恢复成功都清除标记；复制中途失败则保留标记，下次启动重试。
 * 返回已恢复的备份文件名；无标记或恢复未执行时返回 null。
 */
export function applyPendingRestore(dbPath: string, dataDir?: string): string | null {
  const markerPath = path.join(path.dirname(dbPath), RESTORE_MARKER);
  const markerExisted = fs.existsSync(markerPath);
  let interruptedFile: string | null = null;
  if (markerExisted) {
    try {
      const pending = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { file?: unknown };
      if (typeof pending.file === 'string' && FILE_RE.test(pending.file)) interruptedFile = pending.file;
    } catch { /* The ordinary invalid-marker path below clears malformed JSON. */ }
  }
  recoverInterruptedRestore(dbPath, markerPath, dataDir);
  if (markerExisted && interruptedFile && !fs.existsSync(markerPath)) return interruptedFile;
  if (!fs.existsSync(markerPath)) return null;
  let file: string | null = null;
  try {
    const raw = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { file?: string };
    file = typeof raw.file === 'string' ? raw.file : null;
  } catch {
    fs.rmSync(markerPath, { force: true });
    return null;
  }
  if (!file || !FILE_RE.test(file)) {
    // 非法文件名是永久性错误，重试无意义：清标记。
    fs.rmSync(markerPath, { force: true });
    return null;
  }
  const backupDir = path.join(path.dirname(dbPath), 'backups');
  const source = path.join(backupDir, file);
  if (!fs.existsSync(source)) {
    // 备份文件已不存在，重试无意义：清标记。
    fs.rmSync(markerPath, { force: true });
    return null;
  }
  try {
    restoreWithRollback(dbPath, source, markerPath, dataDir);
    console.log(`[backup] 已恢复备份 ${file}，数据库回滚到该时间点`);
    return file;
  } catch (e) {
    recoverInterruptedRestore(dbPath, markerPath, dataDir);
    if (!fs.existsSync(markerPath)) {
      console.warn(`[backup] 恢复数据已完整提交，已补完清理: ${file}`);
      return file;
    }
    console.error(
      `[backup] 恢复备份失败（保留恢复标记，下次启动重试；本次继续使用现有数据库）: ${(e as Error).message}`,
    );
    return null;
  }
}

/** 每日首次启动备份：settings 键 backup.lastDailyAt 记录最近备份日期（本地日），幂等 */
export function maybeDailyBackup(db: Db, dir?: string): { created: boolean; file?: string } {
  const today = localToday();
  const row = db
    .prepare("SELECT value FROM settings WHERE key = 'backup.lastDailyAt'")
    .get() as { value: string } | undefined;
  if (row?.value === today) return { created: false };
  const { file } = createBackup(db, 'daily', dir);
  db.prepare(
    "INSERT INTO settings (key, value) VALUES ('backup.lastDailyAt', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(today);
  return { created: true, file };
}
