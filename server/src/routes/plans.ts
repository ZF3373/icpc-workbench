import { Router } from 'express';
import type { AiConfig } from '../config.ts';
import type { Db } from '../db/index.ts';
import { DEFAULT_USER_ID } from '../constants.ts';
import { asyncHandler } from '../asyncHandler.ts';
import { AiProvider } from '../ai/provider.ts';
import { reschedulePlan } from '../plans/reschedule.ts';
import { confirmGoal, goalProgress, previewGoal } from '../plans/goals.ts';
import {
  applyPlanModification,
  generatePlan,
  isCalendarDate,
  parsePlanModifyJson,
  parsePlanJson,
  savePlan,
  TASK_KINDS,
  today,
} from '../plans/planService.ts';

export function plansRoutes(
  db: Db,
  getAiConfig: () => AiConfig,
  opts: { createProvider?: () => Pick<AiProvider, 'chat' | 'enabled'>; fetchStatementFn?: typeof fetch } = {},
): Router {
  const r = Router();

  r.post('/goal/preview', (req, res) => {
    try { res.json(previewGoal(db, DEFAULT_USER_ID, req.body)); }
    catch (error) { res.status(400).json({ error: (error as Error).message }); }
  });
  r.post('/goal/confirm', (req, res) => {
    try { res.json({ planId: confirmGoal(db, DEFAULT_USER_ID, req.body, req.body?.revision) }); }
    catch (error) { res.status(400).json({ error: (error as Error).message }); }
  });
  r.get('/:id/goal', (req, res) => {
    try { res.json(goalProgress(db, DEFAULT_USER_ID, Number(req.params.id))); }
    catch (error) { res.status(404).json({ error: (error as Error).message }); }
  });

  // POST /api/plans/generate  body: { days?, startDate?, dailyTasks?, requirements? }
  r.post('/generate', asyncHandler(async (req, res) => {
    const { days, startDate, dailyTasks, requirements } = req.body ?? {};
    /**
     * 入参范围校验必须在 generatePlan **之前**：days 的 1-90 校验原本只在 savePlan 里，
     * 而 savePlan 执行在 buildPlanPackage/templatePlan 的 O(days) 循环之后 —— 校验发生时
     * 内存已经被吃光。实测 days=15000000 会让进程
     * `FATAL ERROR: heap out of memory`（exit 134，try/catch 拦不住，服务直接下线）。
     * 这里与 /import（:60）、/export/plan-package（export.ts:18）保持同一口径。
     */
    const daysNum = Number(days);
    if (days !== undefined && days !== null && !(Number.isInteger(daysNum) && daysNum > 0 && daysNum <= 90)) {
      return res.status(400).json({ error: 'days 需为 1-90 的整数' });
    }
    // startDate 同样要在进入 planService 前校验：否则 addDays 抛出的 RangeError
    // 会以「Invalid time value」这种引擎原文回给用户（/import 走正则、savePlan 走
    // isCalendarDate，本端点此前是唯一漏网的）
    if (startDate !== undefined && (typeof startDate !== 'string' || !isCalendarDate(startDate))) {
      return res.status(400).json({ error: 'startDate 日期非法（需为真实存在的 YYYY-MM-DD）' });
    }
    const controller = new AbortController();
    const onGone = () => { if (!res.writableEnded) controller.abort(); };
    req.on('aborted', onGone);
    res.on('close', onGone);
    try {
      const result = await generatePlan(db, getAiConfig(), {
        days: Number.isInteger(daysNum) && daysNum > 0 && daysNum <= 90 ? daysNum : 14,
        startDate: typeof startDate === 'string' && startDate ? startDate : undefined,
        // 每天任务数（1-6）；缺省 = 由 AI 自行安排（提示词默认 1-3）
        dailyTasks:
          Number.isInteger(dailyTasks) && (dailyTasks as number) >= 1 && (dailyTasks as number) <= 6
            ? (dailyTasks as number)
            : undefined,
        // 用户手写的训练要求（≤500 字）：注入 AI 提示词，AI 生成时优先满足
        requirements:
          typeof requirements === 'string' && requirements.trim() !== ''
            ? requirements.trim().slice(0, 500)
            : undefined,
        provider: opts.createProvider?.(),
        fetchStatementFn: opts.fetchStatementFn,
        signal: controller.signal,
      });
      res.json(result);
    } catch (e) {
      if (controller.signal.aborted) return;
      res.status(400).json({ error: (e as Error).message });
    } finally {
      req.off('aborted', onGone);
      res.off('close', onGone);
    }
  }));

  // POST /api/plans/import  body: { raw, startDate?, days? }
  // 「导出提示词 → 手动喂给任意 AI」通道的导入入口：raw 为 AI 返回的完整文本
  // （容忍围栏/前后解释文字），解析入库为 source=ai 的计划；任务缺链接自动按题库回退补链。
  r.post('/import', (req, res) => {
    const { raw, startDate, days } = req.body ?? {};
    if (typeof raw !== 'string' || raw.trim() === '') {
      return res.status(400).json({ error: 'raw 必填：粘贴 AI 返回的计划 JSON 文本' });
    }
    const sd = typeof startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(startDate)
      ? startDate
      : today();
    const d = Number.isInteger(days) && days! > 0 && days! <= 90 ? days! : 14;
    try {
      const parsed = parsePlanJson(raw, sd, d);
      const planId = savePlan(db, DEFAULT_USER_ID, parsed, 'ai', raw);
      const plan = db.prepare('SELECT title FROM plans WHERE id = ?').get(planId) as { title: string };
      res.json({ ok: true, planId, title: plan.title, taskCount: parsed.tasks.length });
    } catch (e) {
      res.status(400).json({ error: `导入失败：${(e as Error).message}` });
    }
  });

  // GET /api/plans → 计划列表（含任务数/打卡数）
  r.get('/', (_req, res) => {
    const plans = db
      .prepare(
        `SELECT p.id, p.title, p.goal, p.start_date, p.end_date, p.source, p.created_at,
                (SELECT COUNT(*) FROM plan_tasks t WHERE t.plan_id = p.id) AS task_count,
                (SELECT COUNT(*) FROM checkins c
                   JOIN plan_tasks t ON c.task_id = t.id
                  WHERE t.plan_id = p.id) AS checked_count
           FROM plans p
          WHERE p.user_id = ?
          ORDER BY p.created_at DESC`,
      )
      .all(DEFAULT_USER_ID);
    res.json(plans);
  });

  // GET /api/plans/:id → 计划详情（任务 + 打卡状态 + 题目链接）
  r.get('/:id', (req, res) => {
    const id = Number(req.params.id);
    const plan = db
      .prepare('SELECT * FROM plans WHERE id = ? AND user_id = ?')
      .get(id, DEFAULT_USER_ID) as Record<string, unknown> | undefined;
    if (!plan) return res.status(404).json({ error: '计划不存在' });
    const tasks = db
      .prepare(
        `SELECT t.id, t.task_date, t.title, t.kind, t.url, t.note,
                p.platform, p.problem_key, p.title AS problem_title, p.url AS problem_url, t.pinned,
                (SELECT 1 FROM checkins c WHERE c.task_id = t.id) AS checked
           FROM plan_tasks t
           LEFT JOIN problems p ON t.problem_id = p.id
          WHERE t.plan_id = ?
          ORDER BY t.task_date, t.id`,
      )
      .all(id);
    res.json({ ...plan, tasks });
  });

  // PATCH /api/plans/tasks/:taskId → 编辑单条任务（仅更新提交的字段；url/note 传 null 可清空）
  r.patch('/tasks/:taskId', (req, res) => {
    const taskId = Number(req.params.taskId);
    if (!Number.isInteger(taskId)) {
      return res.status(400).json({ error: 'taskId 非法' });
    }
    const task = db
      .prepare(
        `SELECT t.id FROM plan_tasks t JOIN plans p ON p.id = t.plan_id
          WHERE t.id = ? AND p.user_id = ?`,
      )
      .get(taskId, DEFAULT_USER_ID) as { id: number } | undefined;
    if (!task) return res.status(404).json({ error: '任务不存在' });

    const body = (req.body ?? {}) as Record<string, unknown>;
    const sets: string[] = [];
    const args: (string | number | null)[] = [];
    let newTaskDate: string | null = null;
    if ('taskDate' in body) {
      const d = body.taskDate;
      // 严格日历日校验：'2026-09-31' 过正则但会被 Date.parse 回滚，落库即成"隐身任务"
      if (typeof d !== 'string' || !isCalendarDate(d)) {
        return res.status(400).json({ error: 'taskDate 需为真实存在的日期（YYYY-MM-DD）' });
      }
      sets.push('task_date = ?');
      args.push(d);
      newTaskDate = d;
    }
    if ('title' in body) {
      const t = body.title;
      if (typeof t !== 'string' || !t.trim()) {
        return res.status(400).json({ error: 'title 不能为空' });
      }
      sets.push('title = ?');
      args.push(t.trim());
    }
    if ('kind' in body) {
      const k = body.kind;
      if (typeof k !== 'string' || !(TASK_KINDS as readonly string[]).includes(k)) {
        return res.status(400).json({ error: `kind 非法，需为 ${TASK_KINDS.join(' / ')}` });
      }
      sets.push('kind = ?');
      args.push(k);
    }
    for (const field of ['url', 'note'] as const) {
      if (field in body) {
        const v = body[field];
        if (v !== null && typeof v !== 'string') {
          return res.status(400).json({ error: `${field} 需为字符串或 null` });
        }
        sets.push(`${field} = ?`);
        args.push(v?.trim() ? v.trim() : null);
      }
    }
    if (sets.length === 0) {
      return res.status(400).json({ error: '没有可更新字段（taskDate/title/kind/url/note）' });
    }
    args.push(taskId);
    // taskDate 变更必须在同一事务里迁移 checkins.task_date（冗余副本，UNIQUE(task_id)）：
    // 漏迁移会让连续打卡/挂件永远记在旧日期，且重新打卡也修不好（INSERT OR IGNORE 按 task_id 去重）
    const movedDate = sets.includes('task_date = ?') ? newTaskDate : null;
    try {
      db.exec('BEGIN');
      db.prepare(`UPDATE plan_tasks SET ${sets.join(', ')} WHERE id = ?`).run(...args);
      if (movedDate) {
        db.prepare('UPDATE checkins SET task_date = ? WHERE task_id = ?').run(movedDate, taskId);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      // UNIQUE(plan_id, task_date, title) 冲突时给出友好提示
      if (String((e as Error).message).includes('UNIQUE')) {
        return res.status(400).json({ error: '同一天已存在同名任务' });
      }
      throw e;
    }
    res.json({ ok: true });
  });

  // DELETE /api/plans/tasks/:taskId → 删除单条任务（打卡记录由外键级联删除）
  r.delete('/tasks/:taskId', (req, res) => {
    const taskId = Number(req.params.taskId);
    if (!Number.isInteger(taskId)) {
      return res.status(400).json({ error: 'taskId 非法' });
    }
    const result = db
      .prepare(
        `DELETE FROM plan_tasks WHERE id = ?
          AND plan_id IN (SELECT id FROM plans WHERE user_id = ?)`,
      )
      .run(taskId, DEFAULT_USER_ID);
    if (result.changes === 0) {
      return res.status(404).json({ error: '任务不存在' });
    }
    res.json({ ok: true });
  });

  // POST /api/plans/:id/apply  body: { raw }
  // 应用 AI 的计划修改：raw 为 AI 回复全文（自动提取 plan-modify 块/裸 JSON），
  // 任务按「日期+标题」匹配保留打卡，其余增删；原位更新不另存新计划。
  r.post('/:id/apply', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ error: 'id 非法' });
    }
    const { raw } = req.body ?? {};
    if (typeof raw !== 'string' || raw.trim() === '') {
      return res.status(400).json({ error: 'raw 必填：AI 回复全文（含 plan-modify 块）或计划修改 JSON' });
    }
    const plan = db
      .prepare('SELECT start_date, end_date FROM plans WHERE id = ? AND user_id = ?')
      .get(id, DEFAULT_USER_ID) as { start_date: string; end_date: string } | undefined;
    if (!plan) {
      return res.status(404).json({ error: '计划不存在' });
    }
    const planDays =
      Math.round(
        (Date.parse(`${plan.end_date}T00:00:00Z`) - Date.parse(`${plan.start_date}T00:00:00Z`)) / 86_400_000,
      ) + 1;
    try {
      const mod = parsePlanModifyJson(raw, plan.start_date, planDays);
      const result = applyPlanModification(db, DEFAULT_USER_ID, id, mod);
      res.json({ ok: true, ...result });
    } catch (e) {
      res.status(400).json({ error: `应用修改失败：${(e as Error).message}` });
    }
  });

  r.post('/:id/shift', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'id 非法' });
    const body = req.body ?? {};
    try {
      const result = reschedulePlan(db, DEFAULT_USER_ID, id, {
        days: body.days, skipWeekends: body.skipWeekends, dailyLimit: body.dailyLimit,
      });
      res.json({ ok: true, ...result });
    } catch (e) {
      const message = (e as Error).message;
      res.status(message === '计划不存在' ? 404 : 400).json({ error: message });
    }
  });

  // DELETE /api/plans/:id → 删除计划（plan_tasks 与 checkins 由外键级联删除）
  r.delete('/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ error: 'id 非法' });
    }
    const result = db
      .prepare('DELETE FROM plans WHERE id = ? AND user_id = ?')
      .run(id, DEFAULT_USER_ID);
    if (result.changes === 0) {
      return res.status(404).json({ error: '计划不存在' });
    }
    res.json({ ok: true });
  });

  return r;
}
