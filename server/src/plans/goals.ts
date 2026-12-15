import { createHash } from 'node:crypto';
import type { Db } from '../db/index.ts';
import { localToday } from '../dates.ts';
import { dateAfterDays } from '../reviews/schedule.ts';
import { canonicalTopics, profileTraining } from '../training/profile.ts';
import { candidatePool, focusTopics, rankPool, takeWithTagLimit } from '../training/problemPool.ts';
import { isCalendarDate, savePlan, type PlanInput } from './planService.ts';
import { taskCapacity, weekOf } from './availability.ts';
import { stageRange } from '../training/range.ts';
import type { PlatformId } from '../../../shared/src/index.ts';
import { listPlatformIds } from '../platform/registry.ts';

type Goal = { target: number; weekly: number; startDate: string; min?: number; max?: number; platform?: PlatformId; account?: string; previousId?: number };
type Roadmap = { initial: number; stages: number[]; index: number; target: number; weekly: number; platform?: PlatformId; account?: string; min: number; max: number; previousId?: number;
  requestKey?: string; snapshotPlan?: PlanInput; focus?: string[] };
type StoredGoal = { trainingGoal?: Roadmap };

function previousStage(db: Db, userId: number, id: number) {
  const row = db.prepare("SELECT raw_prompt AS raw,start_date AS startDate,end_date AS endDate FROM plans WHERE user_id=? AND id=? AND source='manual'")
    .get(userId, id) as { raw: string | null; startDate: string; endDate: string } | undefined;
  let stored: StoredGoal | null = null;
  try { stored = JSON.parse(row?.raw ?? 'null') as StoredGoal | null; } catch { /* Ordinary manually created plans have no metadata. */ }
  const stage = stored?.trainingGoal;
  if (!row || !stage || !Array.isArray(stage.stages)) throw new Error('找不到上一个目标阶段');
  return { stage, startDate: row.startDate, endDate: row.endDate };
}

export function goalProgress(db: Db, userId: number, id: number) {
  const { stage, startDate, endDate } = previousStage(db, userId, id);
  const row = db.prepare(`SELECT COUNT(DISTINCT p.identity) AS total,
    COUNT(DISTINCT CASE WHEN EXISTS (SELECT 1 FROM submissions s JOIN problems sp ON sp.id=s.problem_id
      WHERE s.user_id=? AND s.verdict='AC' AND sp.identity=p.identity AND s.submitted_at>=?
        AND s.submitted_at<? AND (? IS NULL OR s.platform=?) AND (? IS NULL OR s.account=?)
    ) THEN p.identity END) AS accepted
    FROM plan_tasks t JOIN problems p ON p.id=t.problem_id JOIN plans l ON l.id=t.plan_id
    WHERE l.id=? AND l.user_id=? AND t.kind='practice'`).get(userId, new Date(startDate + 'T00:00:00').toISOString(),
      new Date(dateAfterDays(endDate, 1) + 'T00:00:00').toISOString(), stage.platform ?? null, stage.platform ?? null,
      stage.account ?? null, stage.account ?? null, id, userId) as { total: number; accepted: number };
  const percentage = row.total ? Math.round(100 * row.accepted / row.total) : 0;
  const ready = row.total >= 10 && row.accepted * 10 >= row.total * 7;
  return { ...stage, endDate, ...row, percentage, ready, hasNext: stage.index + 1 < stage.stages.length };
}

export function previewGoal(db: Db, userId: number, input: Goal) {
  if (!input || !Number.isInteger(input.target) || input.target < 800 || input.target > 3500
    || !Number.isInteger(input.weekly) || input.weekly < 1 || input.weekly > 50
    || typeof input.startDate !== 'string' || !isCalendarDate(input.startDate) || input.startDate < localToday()) {
    throw new Error('请填写 800–3500 的目标分、每周 1–50 道新题及有效的开始日期');
  }
  if (input.previousId !== undefined && (!Number.isSafeInteger(input.previousId) || input.previousId < 1)) throw new Error('上一个阶段编号无效');
  if ((input.platform || input.account) && (!listPlatformIds().includes(input.platform ?? '') || !input.account
    || !db.prepare('SELECT 1 FROM platform_accounts WHERE user_id=? AND platform=? AND handle=?').get(userId, input.platform!, input.account))) {
    throw new Error('请选择已绑定的账号');
  }
  const previous = input.previousId ? previousStage(db, userId, input.previousId) : null;
  if (previous && (previous.stage.target !== input.target || previous.stage.platform !== input.platform || previous.stage.account !== input.account)) {
    throw new Error('目标或账号已变更，请生成新计划');
  }
  const requestKey = createHash('sha256').update(JSON.stringify({ target: input.target, weekly: input.weekly, startDate: input.startDate,
    min: input.min ?? null, max: input.max ?? null, platform: input.platform ?? null, account: input.account ?? null, previousId: input.previousId ?? null })).digest('hex');
  const savedRows = db.prepare(`SELECT id,raw_prompt AS raw FROM plans WHERE user_id=? AND source='manual' AND raw_prompt IS NOT NULL ORDER BY id DESC`).all(userId) as Array<{ id: number; raw: string }>;
  for (const saved of savedRows) {
    try {
      const goal = (JSON.parse(saved.raw) as StoredGoal).trainingGoal;
      if (goal?.requestKey !== requestKey || !goal.snapshotPlan) continue;
      const plan = goal.snapshotPlan;
      const revision = createHash('sha256').update(JSON.stringify([{ ...goal, snapshotPlan: undefined }, plan])).digest('hex');
      return { ...goal, stageTarget: goal.stages[goal.index], wanted: input.weekly * 2, missing: Math.max(0, input.weekly * 2 - plan.tasks.length),
        focus: goal.focus ?? [], plan, revision, reused: true, existingPlanId: saved.id };
    } catch { /* Ignore plans created by older versions or unrelated metadata. */ }
  }
  if (previous && db.prepare(`SELECT 1 FROM plans WHERE user_id=? AND source='manual'
    AND json_valid(raw_prompt) AND json_extract(raw_prompt,'$.trainingGoal.previousId')=?`).get(userId, input.previousId!)) {
    throw new Error('下一阶段已加入训练计划');
  }
  const scope = { platform: input.platform, account: input.account };
  const profile = profileTraining(db, userId, scope, input.target);
  const initial = previous?.stage.initial ?? profile.level;
  const stageCount = Math.max(1, Math.ceil((input.target - initial) / 200));
  const stages = previous?.stage.stages ?? Array.from({ length: stageCount }, (_, i) =>
    input.target <= initial ? initial : Math.ceil(initial + (input.target - initial) * (i + 1) / stageCount));
  const index = previous ? previous.stage.index + 1 : 0;
  const target = stages[index];
  if (target === undefined) throw new Error('已完成最后一个目标阶段');
  const defaults = profile.preferences.recommendationRange ?? stageRange(target);
  const min = input.min ?? defaults.min;
  const max = input.max ?? defaults.max;
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max > 4000 || min > max) throw new Error('练习难度区间无效');
  const start = previous && input.startDate <= previous.endDate ? dateAfterDays(previous.endDate, 1) : input.startDate;
  const { ranked, lessObserved } = focusTopics(profile.topics.map(topic => ({
    ...topic, gap: topic.p75 === null ? null : target - topic.p75,
  })));
  const pool = rankPool(candidatePool(db, userId, { min, max }), target, ranked);
  const wanted = input.weekly * 2;
  const blind = pool.filter(p => p.tags.some(t => lessObserved.has(t)) && !p.tags.some(t => ranked.includes(t)));
  const seed = takeWithTagLimit(blind, Math.max(1, Math.round(wanted * 0.2)), 100);
  const selected = takeWithTagLimit(pool, wanted, profile.preferences.tagShare, seed);
  const capacity = taskCapacity(db, userId, start);
  const weeklyTarget = profile.preferences.weeklyTarget;
  const globalWeekLoads = new Map<string, number>();
  if (weeklyTarget !== undefined) {
    const rows = db.prepare(`SELECT task_date AS day,COUNT(*) AS load FROM plan_tasks t JOIN plans l ON l.id=t.plan_id
      WHERE l.user_id=? AND t.task_date>=? AND t.kind IN ('practice','topic') GROUP BY t.task_date`)
      .all(userId, weekOf(start)) as unknown as Array<{ day: string; load: number }>;
    for (const row of rows) globalWeekLoads.set(weekOf(row.day), (globalWeekLoads.get(weekOf(row.day)) ?? 0) + row.load);
  }
  const tasks: PlanInput['tasks'] = [];
  let week = '';
  let weekLoad = 0;
  for (let i = 0; i < 90 && tasks.length < selected.length; i += 1) {
    const date = dateAfterDays(start, i);
    const weekKey = weekOf(date);
    if (week !== weekKey) { week = weekKey; weekLoad = 0; }
    const weeklyRemaining = weeklyTarget === undefined ? Number.MAX_SAFE_INTEGER
      : Math.max(0, weeklyTarget - (globalWeekLoads.get(weekKey) ?? 0));
    const spots = Math.min(capacity(date), input.weekly - weekLoad, weeklyRemaining);
    for (let j = 0; j < spots && tasks.length < selected.length; j += 1) {
      const p = selected[tasks.length];
      tasks.push({ date, title: p.title + ' · ' + p.problemKey, kind: 'practice', platform: p.platform, problemKey: p.problemKey, url: p.url,
        note: canonicalTopics(p.tags).join('、') });
      weekLoad += 1;
      if (weeklyTarget !== undefined) globalWeekLoads.set(weekKey, (globalWeekLoads.get(weekKey) ?? 0) + 1);
    }
  }
  const duration = tasks.length ? Math.round((Date.parse(tasks.at(-1)!.date) - Date.parse(start)) / 86_400_000) + 1 : 14;
  const meta: Roadmap = { initial, stages, index, target: input.target, weekly: input.weekly, ...scope, min, max, previousId: input.previousId, requestKey, focus: ranked };
  const plan: PlanInput = {
    title: '目标训练 · 第 ' + (index + 1) + ' 阶段 · ' + target,
    goal: initial + ' → ' + input.target + ' · 建议 ' + min + '–' + max + (ranked.length ? ' · ' + ranked.join('、') : ''),
    startDate: start, days: duration, tasks,
  };
  const revision = createHash('sha256').update(JSON.stringify([meta, plan])).digest('hex');
  return { ...meta, stageTarget: target, wanted, missing: wanted - tasks.length, focus: ranked, plan, revision, reused: false, existingPlanId: null };
}

export function confirmGoal(db: Db, userId: number, input: Goal, revision: unknown) {
  const result = previewGoal(db, userId, input);
  if (result.revision !== revision) throw new Error('候选题或日历已更新，请重新预览');
  if (result.existingPlanId) throw new Error('该阶段已确认，无需重复确认；如要创建新计划，请重新预览');
  if (!result.plan.tasks.length) throw new Error('没有可排入计划的题目');
  const { initial, stages, index, target, weekly, platform, account, min, max, previousId } = result;
  const trainingGoal: Roadmap = { initial, stages, index, target, weekly, platform, account, min, max, previousId,
    requestKey: result.requestKey, snapshotPlan: result.plan, focus: result.focus };
  return savePlan(db, userId, result.plan, 'manual', JSON.stringify({ trainingGoal }));
}
