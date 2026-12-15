import { Router } from 'express';
import type { Db } from '../db/index.ts';
import { DEFAULT_USER_ID } from '../constants.ts';
import { localToday } from '../dates.ts';
import { listTodayTasks } from '../plans/todayTasks.ts';
import { calendarExceptions, previewDayOff, saveDayOff, setTaskPinned } from '../plans/availability.ts';

export interface StreakInfo {
  current: number;
  longest: number;
  totalDays: number;
}

function toDate(str: string): number {
  return Number(new Date(`${str}T00:00:00Z`).getTime() / 86_400_000) | 0;
}

/** 由已打卡日期集合（YYYY-MM-DD 升序去重）计算连续打卡：current 从今天（或昨天）往前数，longest 为历史最长。 */
export function computeStreak(dates: string[], todayStr: string): StreakInfo {
  const days = [...new Set(dates)].map(toDate).sort((a, b) => a - b);
  if (days.length === 0) return { current: 0, longest: 0, totalDays: 0 };

  let longest = 1;
  let run = 1;
  for (let i = 1; i < days.length; i += 1) {
    run = days[i] - days[i - 1] === 1 ? run + 1 : 1;
    if (run > longest) longest = run;
  }

  const today = toDate(todayStr);
  const set = new Set(days);
  let cursor = set.has(today) ? today : today - 1; // 今天尚未打卡不打断连续（以昨天为终点）
  let current = 0;
  while (set.has(cursor)) {
    current += 1;
    cursor -= 1;
  }
  return { current, longest, totalDays: days.length };
}

export function checkinsRoutes(db: Db): Router {
  const r = Router();
  r.put('/tasks/:taskId/pinned', (req, res) => {
    try { res.json(setTaskPinned(db, DEFAULT_USER_ID, Number(req.params.taskId), req.body?.pinned)); }
    catch (error) { res.status(400).json({ error: (error as Error).message }); }
  });
  r.get('/availability', (_req, res) => res.json({ daysOff: calendarExceptions(db, DEFAULT_USER_ID) }));
  r.post('/availability/:date/preview', (req, res) => {
    try { res.json(previewDayOff(db, DEFAULT_USER_ID, req.params.date, req.body)); }
    catch (error) { res.status(400).json({ error: (error as Error).message }); }
  });
  r.put('/availability/:date', (req, res) => {
    try { res.json(saveDayOff(db, DEFAULT_USER_ID, req.params.date, req.body)); }
    catch (error) {
      const message = (error as Error).message;
      res.status(message.includes('重新预览') ? 409 : 400).json({ error: message });
    }
  });

  // GET /api/checkins/streak → 连续打卡统计（桌面挂件亦可用）
  r.get('/streak', (_req, res) => {
    const rows = db
      .prepare('SELECT DISTINCT task_date FROM checkins WHERE user_id = ? ORDER BY task_date')
      .all(DEFAULT_USER_ID) as Array<{ task_date: string }>;
    const todayStr = localToday();
    res.json(computeStreak(rows.map((r2) => r2.task_date), todayStr));
  });

  // GET /api/checkins?month=YYYY-MM → 月视图 [{ date, total, checked }]
  r.get('/', (req, res) => {
    const month = String(req.query.month ?? '');
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      return res.status(400).json({ error: 'month 格式需为 YYYY-MM' });
    }
    const rows = db
      .prepare(
        `SELECT task_date AS date, COUNT(*) AS total,
                COALESCE(SUM((SELECT 1 FROM checkins c WHERE c.task_id = t.id)), 0) AS checked
           FROM plan_tasks t
          WHERE t.task_date LIKE ?
          GROUP BY t.task_date`,
      )
      .all(`${month}%`) as unknown as Array<{ date: string; total: number; checked: number }>;
    res.json(rows);
  });

  // GET /api/checkins/date/:date → 当天任务（含打卡状态与跳转链接）
  r.get('/date/:date', (req, res) => {
    const date = req.params.date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'date 格式需为 YYYY-MM-DD' });
    }
    const tasks = db
      .prepare(
        `SELECT t.id, t.task_date, t.title, t.kind, t.url, t.note,
                p.platform, p.problem_key, p.title AS problem_title, p.url AS problem_url,
                (SELECT 1 FROM checkins c WHERE c.task_id = t.id) AS checked
           FROM plan_tasks t
           LEFT JOIN problems p ON t.problem_id = p.id
          WHERE t.task_date = ?
          ORDER BY t.id`,
      )
      .all(date);
    res.json(tasks);
  });

  // POST /api/checkins  body: { taskId } → 打卡
  // 预览不写入；确认时重新核对当日 AC、任务类型和归属。旧 AC 不代替本次训练。
  r.post('/auto-today', (req, res) => {
    const ids = req.body?.taskIds;
    if (ids !== undefined && (!Array.isArray(ids) || ids.length > 1000 || ids.some((id) => !Number.isInteger(id) || id <= 0))) {
      return res.status(400).json({ error: 'taskIds 需为任务 ID 数组（最多 1000 项）' });
    }
    const tasks = listTodayTasks(db, DEFAULT_USER_ID, localToday())
      .filter((t) => t.kind === 'practice' && !t.checked && t.solvedToday);
    if (ids === undefined) return res.json({ taskIds: tasks.map((t) => t.id), tasks });
    const selected = new Set<number>(ids);
    const write = db.prepare('INSERT OR IGNORE INTO checkins (user_id, task_id, task_date) VALUES (?, ?, ?)');
    let checked = 0;
    db.exec('BEGIN');
    try {
      for (const t of tasks) if (selected.has(t.id)) checked += Number(write.run(DEFAULT_USER_ID, t.id, t.task_date).changes);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    res.json({ checked });
  });

  r.post('/', (req, res) => {
    const taskId = Number(req.body?.taskId);
    if (!Number.isInteger(taskId)) {
      return res.status(400).json({ error: 'taskId 必填' });
    }
    const task = db.prepare('SELECT id, task_date FROM plan_tasks WHERE id = ?').get(taskId) as
      | { id: number; task_date: string }
      | undefined;
    if (!task) return res.status(404).json({ error: '任务不存在' });
    db.prepare(
      'INSERT OR IGNORE INTO checkins (user_id, task_id, task_date) VALUES (?, ?, ?)',
    ).run(DEFAULT_USER_ID, taskId, task.task_date);
    res.json({ ok: true });
  });

  // DELETE /api/checkins/:taskId → 取消打卡
  r.delete('/:taskId', (req, res) => {
    const taskId = Number(req.params.taskId);
    // 非法 id 400（与 POST 的校验一致）：避免 Number('abc') = NaN 静默匹配不到任何行
    if (!Number.isInteger(taskId)) return res.status(400).json({ error: 'taskId 非法' });
    db.prepare('DELETE FROM checkins WHERE task_id = ? AND user_id = ?').run(
      taskId,
      DEFAULT_USER_ID,
    );
    // 取消打卡是**幂等**操作：目标状态（未打卡）已达成即视为成功，故不回 404。
    // 任务本身不存在时才报 404 —— 让前端能区分「任务没了」与「本来就没打卡」。
    const exists = db.prepare('SELECT 1 AS hit FROM plan_tasks WHERE id = ?').get(taskId);
    if (!exists) return res.status(404).json({ error: '任务不存在' });
    res.json({ ok: true });
  });

  return r;
}
