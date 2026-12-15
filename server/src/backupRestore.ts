import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { snapshotDirFor, validateCompanionSnapshot, validateSqlite } from './backupSnapshot.ts';

const JOURNAL_NAME = 'restore-transaction.json';
type RestoreTarget = 'database' | 'wal' | 'shm' | 'annotations' | 'uploads';
interface RestoreEntry { target: RestoreTarget; hadOriginal: boolean; replacement: boolean }
interface RestoreJournal { version: 1; id: string; phase: 'applying' | 'committed' | 'rolled-back'; entries: RestoreEntry[] }

function targetPath(dbPath: string, target: RestoreTarget, dataDir: string): string {
  if (target === 'database') return dbPath;
  if (target === 'wal') return dbPath + '-wal';
  if (target === 'shm') return dbPath + '-shm';
  if (target === 'annotations') return path.join(dataDir, 'knowledge', 'annotations.jsonl');
  return path.join(dataDir, 'uploads');
}

function writeJournal(dbPath: string, journal: RestoreJournal): void {
  const file = path.join(path.dirname(dbPath), JOURNAL_NAME);
  fs.writeFileSync(file + '.tmp', JSON.stringify(journal), 'utf8');
  fs.renameSync(file + '.tmp', file);
}

function remove(target: string): void { fs.rmSync(target, { force: true, recursive: true }); }

/**
 * A restart during replacement rolls every path back before the database opens.
 * If rollback itself cannot complete, throw: booting a mixed snapshot is unsafe.
 */
export function recoverInterruptedRestore(dbPath: string, markerPath: string, dataDir = path.dirname(dbPath)): void {
  const journalPath = path.join(path.dirname(dbPath), JOURNAL_NAME);
  if (!fs.existsSync(journalPath)) return;
  let journal: RestoreJournal;
  try { journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as RestoreJournal; }
  catch { throw new Error('恢复事务记录损坏，已停止打开数据库；请保留数据目录并检查日志'); }
  const targets: RestoreTarget[] = ['database', 'wal', 'shm', 'annotations', 'uploads'];
  if (journal.version !== 1 || !/^[0-9a-f]{16}$/.test(journal.id)
    || !['applying', 'committed', 'rolled-back'].includes(journal.phase) || !Array.isArray(journal.entries)
    || journal.entries.length < 3 || journal.entries.length > targets.length
    || journal.entries.slice(0, 3).some((entry, index) => entry.target !== targets[index])
    || new Set(journal.entries.map(entry => entry.target)).size !== journal.entries.length
    || journal.entries.some(entry => !targets.includes(entry.target)
      || typeof entry.hadOriginal !== 'boolean' || typeof entry.replacement !== 'boolean')) {
    throw new Error('恢复事务记录无效，已停止打开数据库；请保留数据目录并检查日志');
  }
  const transactionDir = path.join(path.dirname(dbPath), `.restore-${journal.id}`);
  for (const directory of [transactionDir, path.join(transactionDir, 'before')]) {
    if (fs.existsSync(directory)) {
      const stat = fs.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('恢复事务目录无效，已停止打开数据库');
    }
  }
  if (journal.phase === 'applying' && !fs.existsSync(path.join(transactionDir, 'before'))) {
    throw new Error('恢复事务的回滚文件缺失，已停止打开数据库；请保留目录并检查日志');
  }
  if (journal.phase === 'committed') {
    // Data and attachments are a fully committed snapshot; only cleanup was interrupted.
    fs.rmSync(markerPath, { force: true });
  } else if (journal.phase === 'applying') {
    for (let i = journal.entries.length - 1; i >= 0; i--) {
      const entry = journal.entries[i];
      const target = targetPath(dbPath, entry.target, dataDir);
      const original = path.join(transactionDir, 'before', String(i));
      if (fs.existsSync(original)) {
        remove(target);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.renameSync(original, target);
      } else if (!entry.hadOriginal) {
        remove(target);
      }
    }
    writeJournal(dbPath, { ...journal, phase: 'rolled-back' });
  }
  remove(transactionDir);
  fs.rmSync(journalPath, { force: true });
}

/** Replace DB and selected attachments with a journal and reversible renames. */
export function restoreWithRollback(dbPath: string, dbBackup: string, markerPath: string, dataDir = path.dirname(dbPath)): void {
  validateSqlite(dbBackup);
  const snapshot = validateCompanionSnapshot(dbBackup);
  const knowledgeDir = path.join(dataDir, 'knowledge');
  if (fs.existsSync(knowledgeDir)) {
    const stat = fs.lstatSync(knowledgeDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('知识点目录无效，恢复前请检查目录类型');
  }
  const id = crypto.randomBytes(8).toString('hex');
  const transactionDir = path.join(path.dirname(dbPath), `.restore-${id}`);
  const staged = path.join(transactionDir, 'next');
  fs.mkdirSync(staged, { recursive: true });
  fs.mkdirSync(path.join(transactionDir, 'before'));
  const targets: Array<{ target: RestoreTarget; source?: string }> = [
    { target: 'database', source: dbBackup }, { target: 'wal' }, { target: 'shm' },
  ];
  try {
    if (snapshot) {
      targets.push({ target: 'annotations', ...(snapshot.knowledgePresent
        ? { source: path.join(snapshotDirFor(dbBackup), 'knowledge', 'annotations.jsonl') } : {}) });
      targets.push({ target: 'uploads', ...(snapshot.uploadsPresent
        ? { source: path.join(snapshotDirFor(dbBackup), 'uploads') } : {}) });
    } else {
      // Compatibility: old DB-only backups never remove current attachments.
      const legacy = dbBackup.replace(/\.db$/, '.knowledge.json');
      if (fs.existsSync(legacy)) {
        const payload = JSON.parse(fs.readFileSync(legacy, 'utf8')) as { file?: unknown; content?: unknown; completeSnapshot?: unknown };
        if (payload.completeSnapshot === true) throw new Error('完整恢复点配套目录缺失，请使用另一份完整备份');
        if (payload.file !== 'annotations.jsonl' || (typeof payload.content !== 'string' && payload.content !== null)) throw new Error('旧知识点快照格式无效');
        const legacyFile = path.join(staged, 'legacy-annotations.jsonl');
        if (typeof payload.content === 'string') fs.writeFileSync(legacyFile, payload.content);
        targets.push({ target: 'annotations', ...(payload.content === null ? {} : { source: legacyFile }) });
      }
    }
    const entries: RestoreEntry[] = [];
    for (let i = 0; i < targets.length; i++) {
      const entry = targets[i];
      const target = targetPath(dbPath, entry.target, dataDir);
      if (entry.source) {
        const sourceStat = fs.lstatSync(entry.source);
        if (sourceStat.isSymbolicLink()) throw new Error('恢复源不能是符号链接');
        fs.cpSync(entry.source, path.join(staged, String(i)), { recursive: sourceStat.isDirectory(), errorOnExist: true, force: false });
      }
      entries.push({ target: entry.target, hadOriginal: fs.existsSync(target), replacement: !!entry.source });
    }
    const journal: RestoreJournal = { version: 1, id, phase: 'applying', entries };
    writeJournal(dbPath, journal);
    try {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const target = targetPath(dbPath, entry.target, dataDir);
        if (entry.hadOriginal) fs.renameSync(target, path.join(transactionDir, 'before', String(i)));
        if (entry.replacement) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.renameSync(path.join(staged, String(i)), target);
        }
      }
      writeJournal(dbPath, { ...journal, phase: 'committed' });
    } catch (error) {
      recoverInterruptedRestore(dbPath, markerPath, dataDir);
      throw error;
    }
    recoverInterruptedRestore(dbPath, markerPath, dataDir);
  } catch (error) {
    // A live journal owns its rollback files until recovery succeeds.
    if (!fs.existsSync(path.join(dataDir, JOURNAL_NAME))) remove(transactionDir);
    throw error;
  }
}
