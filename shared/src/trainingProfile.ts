import type { PlatformId } from './index.ts';

export type DifficultyExclusion = { mode: 'off' } | { mode: 'range'; min: number; max: number } | { mode: 'below'; gap: number };

export interface TrainingPreferences {
  exclusion: DifficultyExclusion;
  weekdayLimits: number[];
  weeklyTarget?: number;
  tagShare: number;
  recommendationRange?: { min: number; max: number };
}

export interface TopicEvidence {
  tag: string;
  attempted: number;
  accepted: number;
  ratedAccepted: number;
  p75: number | null;
  gap: number | null;
  status: 'untouched' | 'limited' | 'insufficient' | 'assessed';
}

export interface TrainingProfile {
  level: number;
  asOf: string;
  topics: TopicEvidence[];
  excluded: number;
  ratings: Array<{ platform: PlatformId; account: string; current: number; peak: number; asOf: string; complete: boolean | null }>;
  preferences: TrainingPreferences;
}
