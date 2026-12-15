import type { Db } from '../db/index.ts';
import { localToday } from '../dates.ts';
import { trainingPreferences } from './profile.ts';

export interface DifficultyRange { min: number; max: number }

export function stageRange(target: number): DifficultyRange {
  return { min: Math.max(800, target - 250), max: Math.min(4000, target + 150) };
}

export function activeGoalRange(db: Db, userId: number, date = localToday()) {
  const row = db.prepare(`SELECT id, title, raw_prompt AS raw FROM plans WHERE user_id=? AND end_date>=? AND start_date<=?
    AND source='manual' AND json_valid(raw_prompt) AND json_type(raw_prompt,'$.trainingGoal')='object'
    ORDER BY start_date DESC,id DESC LIMIT 1`).get(userId, date, date) as { id: number; title: string; raw: string } | undefined;
  if (!row) return null;
  const stage = JSON.parse(row.raw).trainingGoal as DifficultyRange & { stages?: number[]; index: number };
  const target = stage.stages?.[stage.index];
  if (!Number.isInteger(stage.min) || !Number.isInteger(stage.max) || stage.min < 0 || stage.max > 4000 || stage.max < stage.min || target === undefined) return null;
  return { min: stage.min, max: stage.max, target, planId: row.id, title: row.title };
}

export function recommendationRange(db: Db, userId: number, level: number, date = localToday()) {
  const active = activeGoalRange(db, userId, date);
  if (active) return { ...active, source: 'plan' as const };
  const manual = trainingPreferences(db).recommendationRange;
  if (manual) return { ...manual, target: Math.min(manual.max, Math.max(manual.min, level)), source: 'settings' as const };
  return { min: level - 200, max: level + 400, target: level, source: 'ability' as const };
}
