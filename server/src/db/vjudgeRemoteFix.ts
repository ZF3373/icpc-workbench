import type { SQLInputValue } from 'node:sqlite';
import type { Db } from './index.ts';
import { validRemoteId } from '../adapters/vjudgeRemoteId.ts';

/** 新的原站号已和同题原站行核实后，更新 run 的去向，避免缺号重放沿用旧关联。 */
export function prepareVjudgeLink(db: Db) {
  // 两条不同的原站提交都已核实时，独立转发行会被清除。先保留冲突证据，避免后续缺号误并整题。
  const rememberConflict = db.prepare(
    `INSERT OR IGNORE INTO vjudge_problem_conflicts (problem_id, user_id, account, run_id)
     SELECT dest.problem_id, l.user_id, l.account, l.run_id
       FROM vjudge_submission_links l JOIN submissions src ON src.id = l.submission_id
       JOIN submissions dest ON dest.id = ? AND dest.user_id = l.user_id
      WHERE l.user_id = ? AND l.account = ? AND l.run_id = ?
        AND (src.platform <> dest.platform OR src.external_id <> dest.external_id)`,
  );
  const upsert = db.prepare(
    `INSERT INTO vjudge_submission_links (user_id, account, run_id, submission_id)
     VALUES (?, ?, ?, ?) ON CONFLICT(user_id, account, run_id) DO UPDATE
       SET submission_id = excluded.submission_id
       WHERE vjudge_submission_links.submission_id <> excluded.submission_id`,
  );
  return (userId: SQLInputValue, account: SQLInputValue, runId: SQLInputValue, originId: SQLInputValue) => {
    rememberConflict.run(originId, userId, account, runId);
    upsert.run(userId, account, runId, originId);
  };
}

export interface VjudgeRemoteFixResult {
  groups: number;
  removed: number;
  skipped: number;
}

/**
 * 启动时只合并能从本地原站号或已核实的 run 关联确认的转发。保留原站行及其账号、判定、时间和链接。
 * 没有凭据的旧记录不参与配对。短时间内同题同判定的独立提交很常见。
 */
export function fixVjudgeRemoteDuplicates(db: Db): VjudgeRemoteFixResult {
  db.exec('BEGIN');
  try {
    const result = reconcileVjudgeForwards(db);
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** 在调用方的事务内核对转发。赛后题号变更只需核对合并后的题目。 */
export function reconcileVjudgeForwards(db: Db, problemId?: number): VjudgeRemoteFixResult {
  const result: VjudgeRemoteFixResult = { groups: 0, removed: 0, skipped: 0 };
  const link = prepareVjudgeLink(db);
  const dropRow = db.prepare('DELETE FROM submissions WHERE id = ?');
  const clearInvalidId = db.prepare('UPDATE submissions SET remote_external_id = NULL WHERE id = ?');
  const rows = db.prepare(
    `SELECT f.id, f.user_id, f.account, f.external_id, f.remote_external_id,
            linked.id AS linked_id, linked.external_id AS linked_external_id,
            (SELECT o.id FROM submissions o
              WHERE o.user_id = f.user_id AND o.platform = p.platform
                AND o.problem_id = f.problem_id AND o.external_id = f.remote_external_id
              ORDER BY o.id LIMIT 1) AS origin_id
       FROM submissions f JOIN problems p ON p.id = f.problem_id
       LEFT JOIN vjudge_submission_links l
         ON l.user_id = f.user_id AND l.account = f.account AND l.run_id = f.external_id
       LEFT JOIN submissions linked
         ON linked.id = l.submission_id AND linked.user_id = f.user_id
        AND linked.platform = p.platform AND linked.problem_id = f.problem_id
      WHERE f.platform = 'vjudge' AND p.platform <> 'vjudge'
        AND (f.remote_external_id IS NOT NULL OR linked.id IS NOT NULL)
        ${problemId === undefined ? '' : 'AND f.problem_id = ?'}`,
  ).all(...(problemId === undefined ? [] : [problemId]));
  for (const row of rows) {
    // 旧版在两站先后改号时可能留下缺号重放行。仅在原站行仍有效且同题时复用已核实的关联。
    const remoteId = validRemoteId(row.remote_external_id);
    if (!remoteId && !validRemoteId(row.linked_external_id)) {
      // 旧版曾将 0 等占位值按字符串存储。恢复成缺号状态，增量同步才能再次补抓。
      clearInvalidId.run(row.id);
      result.skipped += 1;
      continue;
    }
    const originId = remoteId ? row.origin_id : row.linked_id;
    if (originId == null || !validRemoteId(row.external_id)) {
      result.skipped += 1;
      continue;
    }
    link(row.user_id, row.account, row.external_id, originId);
    result.groups += 1;
    result.removed += Number(dropRow.run(row.id).changes);
  }
  return result;
}
