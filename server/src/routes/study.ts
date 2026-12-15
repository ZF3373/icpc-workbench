import { Router } from 'express';
import type { Db } from '../db/index.ts';
import { listPlatformIds } from '../platform/registry.ts';
import { DEFAULT_USER_ID } from '../constants.ts';
import { problemIdentity } from '../problems/identity.ts';
import { studyProblem } from '../study/store.ts';
import { writeProblemNote, StudyConflict } from '../notes/store.ts';

const validIdentity = (value: Record<string, unknown>) => typeof value.platform === 'string'
  && listPlatformIds().includes(value.platform) && typeof value.problemKey === 'string'
  && value.problemKey.trim().length > 0 && value.problemKey.length <= 200;

export function studyRoutes(db: Db): Router {
  const r = Router();
  r.get('/problem', (req, res) => {
    if (!validIdentity(req.query)) return res.status(400).json({ error: '请选择有效的平台和题号' });
    const result = studyProblem(db, String(req.query.platform), String(req.query.problemKey));
    if (!result) return res.status(404).json({ error: '该题尚未入库，请先同步或导入题目' });
    res.json(result);
  });
  r.put('/problem', (req, res) => {
    const body = req.body ?? {};
    if (!validIdentity(body) || !['note', 'favorite', 'queued'].some(k => Object.hasOwn(body, k))
      || (Object.hasOwn(body, 'favorite') && typeof body.favorite !== 'boolean')
      || (Object.hasOwn(body, 'queued') && typeof body.queued !== 'boolean')
      || (Object.hasOwn(body, 'note') && (typeof body.note !== 'string' || body.note.length > 20000
        || !Number.isSafeInteger(body.noteRevision) || body.noteRevision < 0))) {
      return res.status(400).json({ error: '笔记最多 20000 字，并需提供当前版本；收藏和目标状态需为布尔值' });
    }
    const { platform, problemKey } = body;
    if (!studyProblem(db, platform, problemKey)) return res.status(404).json({ error: '题目不存在，请先同步或导入' });
    const identity = problemIdentity({ platform, problemKey });
    db.exec('BEGIN');
    try {
      if (Object.hasOwn(body, 'note')) writeProblemNote(db, DEFAULT_USER_ID, identity, body.note, body.noteRevision);
      db.prepare(`INSERT OR IGNORE INTO problem_study(user_id,identity,updated_at) VALUES (?,?,?)`)
        .run(DEFAULT_USER_ID, identity, new Date().toISOString());
      if (Object.hasOwn(body, 'favorite')) db.prepare(`UPDATE problem_study SET favorite=? WHERE user_id=? AND identity=?`)
        .run(body.favorite ? 1 : 0, DEFAULT_USER_ID, identity);
      if (Object.hasOwn(body, 'queued')) db.prepare(`UPDATE problem_study SET queued_at=
        CASE WHEN ?=1 THEN COALESCE(queued_at,?) ELSE NULL END WHERE user_id=? AND identity=?`)
        .run(body.queued ? 1 : 0, new Date().toISOString(), DEFAULT_USER_ID, identity);
      db.prepare('UPDATE problem_study SET updated_at=? WHERE user_id=? AND identity=?')
        .run(new Date().toISOString(), DEFAULT_USER_ID, identity);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      if (error instanceof StudyConflict) return res.status(409).json({ error: error.message });
      throw error;
    }
    res.json(studyProblem(db, platform, problemKey));
  });
  r.get('/queue', (req, res) => {
    const page = Number(req.query.page ?? 1);
    const pageSize = Number(req.query.pageSize ?? 20);
    if (!Number.isSafeInteger(page) || page < 1 || page > 1000000 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      return res.status(400).json({ error: '分页参数非法' });
    }
    const favorite = req.query.view === 'favorite';
    const condition = favorite ? 'ps.favorite=1' : 'ps.queued_at IS NOT NULL';
    const order = favorite ? 'ps.updated_at DESC' : 'ps.queued_at DESC';
    const where = `ps.user_id=? AND ${condition} AND EXISTS (SELECT 1 FROM problems p WHERE p.identity=ps.identity)`;
    const total = (db.prepare(`SELECT COUNT(*) AS n FROM problem_study ps WHERE ${where}`).get(DEFAULT_USER_ID) as { n: number }).n;
    const rows = db.prepare(`SELECT ps.identity,ps.queued_at AS queuedAt,
      (SELECT id FROM problems p WHERE p.identity=ps.identity ORDER BY CASE WHEN platform='luogu' THEN 1 ELSE 0 END,id LIMIT 1) AS problemId,
      EXISTS(SELECT 1 FROM submissions s JOIN problems p ON p.id=s.problem_id
        WHERE s.user_id=ps.user_id AND p.identity=ps.identity AND s.verdict='AC' AND s.submitted_at>=ps.queued_at) AS completed
      FROM problem_study ps WHERE ${where} ORDER BY ${order},ps.identity LIMIT ? OFFSET ?`)
      .all(DEFAULT_USER_ID, pageSize, (page - 1) * pageSize) as Array<{ identity: string; queuedAt: string; problemId: number; completed: number }>;
    res.json({ total, page, pageSize, items: rows.map(row => ({ ...row, completed: !!row.completed,
      problem: db.prepare('SELECT platform,problem_key AS problemKey,title,url,difficulty FROM problems WHERE id=?').get(row.problemId) })) });
  });
  return r;
}
