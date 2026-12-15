import { createHash } from 'node:crypto';
import type { Db } from '../db/index.ts';
import { localToday } from '../dates.ts';
import { trainingPreferences } from '../training/profile.ts';
import { dateAfterDays } from '../reviews/schedule.ts';
import { isCalendarDate } from './planService.ts';

type Task = { id: number; planId: number; title: string; date: string; checked: number; pinned: number; kind: string; endDate: string; source: string; raw: string | null };
type DayOff = { date: string; reason: string };
type Move = { id: number; planId: number; title: string; from: string; to: string };

export function calendarExceptions(db: Db, userId: number): DayOff[] {
  return db.prepare('SELECT day AS date, reason FROM training_days_off WHERE user_id = ? ORDER BY day')
    .all(userId) as unknown as DayOff[];
}

export function weekday(date: string): number {
  return new Date(date + 'T00:00:00Z').getUTCDay();
}

export function weekOf(date: string): string {
  return dateAfterDays(date, -((weekday(date) + 6) % 7));
}

function planWeekly(raw: string | null): number | null {
  if (!raw || !raw.startsWith('{')) return null;
  try {
    const value = JSON.parse(raw) as { trainingGoal?: { weekly: number } };
    const weekly = value.trainingGoal?.weekly;
    return typeof weekly === 'number' && Number.isInteger(weekly) && weekly > 0 ? weekly : null;
  } catch { return null; }
}

export function taskCapacity(db: Db, userId: number, start: string) {
  const preferences = trainingPreferences(db);
  const limits = preferences.weekdayLimits;
  const blocked = new Set(calendarExceptions(db, userId).map(x => x.date));
  const rows = db.prepare(`SELECT t.task_date AS day, COUNT(*) AS load FROM plan_tasks t JOIN plans l ON l.id=t.plan_id
    WHERE l.user_id=? AND t.task_date>=? AND t.kind IN ('practice','topic') GROUP BY t.task_date`)
    .all(userId, weekOf(start)) as unknown as Array<{ day: string; load: number }>;
  const loads = new Map(rows.map(r => [r.day, r.load]));
  const weeklyLoads = new Map<string, number>();
  for (const row of rows) {
    const key = weekOf(row.day);
    weeklyLoads.set(key, (weeklyLoads.get(key) ?? 0) + row.load);
  }
  return (date: string) => blocked.has(date)
    || (preferences.weeklyTarget !== undefined && (weeklyLoads.get(weekOf(date)) ?? 0) >= preferences.weeklyTarget)
    ? 0 : Math.max(0, limits[weekday(date)] - (loads.get(date) ?? 0));
}

export function taskCapacityByDate(db: Db, userId: number, date: string, requested: number): number {
  if (!isCalendarDate(date) || !Number.isInteger(requested) || requested < 1) return 0;
  return Math.min(requested, taskCapacity(db, userId, date)(date));
}

/** Apply the user's training calendar to new plans from every generator. */
export function scheduleIncomingTasks<T extends { date: string; kind: string; title: string }>(db: Db, userId: number, tasks: T[]): T[] {
  const today = localToday();
  const configured = db.prepare("SELECT 1 FROM settings WHERE key='training.preferences'").get();
  if (!configured && !calendarExceptions(db, userId).some(day => day.date >= today)) return tasks;
  const available = taskCapacity(db, userId, today);
  const preferences = trainingPreferences(db);
  const weeklyLoads = new Map<string, number>();
  const scheduled = db.prepare(`SELECT t.task_date AS day, COUNT(*) AS load FROM plan_tasks t JOIN plans l ON l.id=t.plan_id
    WHERE l.user_id=? AND t.task_date>=? AND t.kind IN ('practice','topic') GROUP BY t.task_date`)
    .all(userId, weekOf(today)) as unknown as Array<{ day: string; load: number }>;
  for (const row of scheduled) weeklyLoads.set(weekOf(row.day), (weeklyLoads.get(weekOf(row.day)) ?? 0) + row.load);
  const booked = new Map<string, number>();
  const titles = new Set(tasks.filter(t => t.kind !== 'practice' && t.kind !== 'topic').map(t => JSON.stringify([t.date, t.title])));
  const ordered = [...tasks].sort((a, b) => a.date.localeCompare(b.date));
  let next = today;
  return ordered.map(task => {
    if (task.date < today || (task.kind !== 'practice' && task.kind !== 'topic')) return task;
    let date = task.date > next ? task.date : next;
    for (let attempt = 0; attempt < 3660; attempt += 1, date = dateAfterDays(date, 1)) {
      const key = JSON.stringify([date, task.title]);
      if ((booked.get(date) ?? 0) >= available(date) || titles.has(key)) continue;
      const week = weekOf(date);
      if (preferences.weeklyTarget !== undefined && (weeklyLoads.get(week) ?? 0) >= preferences.weeklyTarget) continue;
      next = date;
      booked.set(date, (booked.get(date) ?? 0) + 1);
      weeklyLoads.set(week, (weeklyLoads.get(week) ?? 0) + 1);
      titles.add(key);
      return { ...task, date };
    }
    throw new Error('未来日期没有足够训练容量');
  });
}

export function previewDayOff(db: Db, userId: number, day: string, input: { blocked?: boolean; reason?: string }, today = localToday()) {
  if (!isCalendarDate(day) || day < today) throw new Error('只可修改今天及以后的训练安排');
  if (typeof input?.blocked !== 'boolean' || (input.reason !== undefined && typeof input.reason !== 'string')) throw new Error('不可用日期参数无效');
  const reason = input.reason?.trim().slice(0, 300) ?? '';
  const existing = calendarExceptions(db, userId);
  const blocked = new Set(existing.map(x => x.date));
  if (input.blocked) blocked.add(day); else blocked.delete(day);
  const limits = trainingPreferences(db).weekdayLimits;
  const preferences = trainingPreferences(db);
  const rows = db.prepare(`SELECT t.id, t.plan_id AS planId, t.title, t.task_date AS date, t.kind,
    EXISTS (SELECT 1 FROM checkins c WHERE c.task_id=t.id) AS checked, t.pinned,
    l.end_date AS endDate, l.source, l.raw_prompt AS raw FROM plan_tasks t JOIN plans l ON l.id=t.plan_id
    WHERE l.user_id=? AND t.task_date>=? AND t.kind IN ('practice','topic') ORDER BY t.task_date, t.id`)
    .all(userId, weekOf(day)) as unknown as Task[];
  const moving = input.blocked ? rows.filter(t => t.date === day && !t.checked) : [];
  const pinnedConflicts = moving.filter(t => t.pinned === 1).map(t => t.title);
  if (pinnedConflicts.length) throw new Error('该日有锁定任务，请先解锁后再设为不可训练日：' + pinnedConflicts.join('、'));
  if (moving.length && !limits.some(Boolean)) throw new Error('后续日期均无容量，请先设置至少一个训练日');
  const movingIds = new Set(moving.map(t => t.id));
  const reserved = new Set((db.prepare(`SELECT t.plan_id AS planId,t.task_date AS date,t.title FROM plan_tasks t
    JOIN plans l ON l.id=t.plan_id WHERE l.user_id=? AND t.task_date>=? AND t.kind NOT IN ('practice','topic')`)
    .all(userId, day) as unknown as Task[]).map(t => JSON.stringify([t.planId, t.date, t.title])));
  const daily = new Map<string, number>();
  const weekly = new Map<string, number>();
  const allWeekly = new Map<string, number>();
  const count = (t: Task, date: string) => {
    reserved.add(JSON.stringify([t.planId, date, t.title]));
    daily.set(date, (daily.get(date) ?? 0) + 1);
    const key = t.planId + ':' + weekOf(date);
    weekly.set(key, (weekly.get(key) ?? 0) + 1);
    allWeekly.set(weekOf(date), (allWeekly.get(weekOf(date)) ?? 0) + 1);
  };
  for (const t of rows) if (!movingIds.has(t.id)) count(t, t.date);
  const moves: Move[] = [];
  const endDates = new Map<number, string>();
  let cursor = dateAfterDays(day, 1);
  for (const t of moving) {
    const weeklyLimit = t.source === 'manual' ? planWeekly(t.raw) : null;
    for (let i = 0; ; i += 1, cursor = dateAfterDays(cursor, 1)) {
      if (i >= 3660) throw new Error('未来日期没有足够容量，未修改任务');
      const key = t.planId + ':' + weekOf(cursor);
      if (blocked.has(cursor) || (daily.get(cursor) ?? 0) >= limits[weekday(cursor)]
          || (weeklyLimit !== null && (weekly.get(key) ?? 0) >= weeklyLimit)
          || (preferences.weeklyTarget !== undefined && (allWeekly.get(weekOf(cursor)) ?? 0) >= preferences.weeklyTarget)
          || reserved.has(JSON.stringify([t.planId, cursor, t.title]))) continue;
      count(t, cursor);
      moves.push({ id: t.id, planId: t.planId, title: t.title, from: t.date, to: cursor });
      const end = endDates.get(t.planId) ?? t.endDate;
      if (cursor > end) endDates.set(t.planId, cursor);
      break;
    }
  }
  const extensions = [...endDates].map(([planId, endDate]) => ({ planId, endDate }));
  const revision = createHash('sha256').update(JSON.stringify([today, day, input.blocked, reason, existing, limits, preferences.weeklyTarget, moves, extensions])).digest('hex');
  return { date: day, blocked: input.blocked, reason, moves, extensions, revision };
}

export function saveDayOff(db: Db, userId: number, day: string, input: { blocked: boolean; reason?: string; revision?: string }) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const preview = previewDayOff(db, userId, day, input);
    if (preview.revision !== input.revision) throw new Error('排期已变化，请重新预览');
    if (preview.blocked) db.prepare('INSERT INTO training_days_off(user_id, day, reason) VALUES(?,?,?) ON CONFLICT(user_id, day) DO UPDATE SET reason=excluded.reason')
      .run(userId, day, preview.reason);
    else db.prepare('DELETE FROM training_days_off WHERE user_id=? AND day=?').run(userId, day);
    const move = db.prepare('UPDATE plan_tasks SET task_date=? WHERE id=?');
    for (const t of preview.moves) move.run(t.to, t.id);
    const extend = db.prepare('UPDATE plans SET end_date=? WHERE id=? AND user_id=?');
    for (const t of preview.extensions) extend.run(t.endDate, t.planId, userId);
    db.exec('COMMIT');
    return preview;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function setTaskPinned(db: Db, userId: number, taskId: number, pinned: boolean) {
  if (!Number.isSafeInteger(taskId) || taskId < 1 || typeof pinned !== 'boolean') throw new Error('锁定任务参数无效');
  const result = db.prepare(`UPDATE plan_tasks SET pinned=? WHERE id=? AND plan_id IN
    (SELECT id FROM plans WHERE user_id=?)`).run(pinned ? 1 : 0, taskId, userId);
  if (result.changes !== 1) throw new Error('任务不存在');
  return { id: taskId, pinned };
}
