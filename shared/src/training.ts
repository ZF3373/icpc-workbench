import type { PlatformId } from './index.ts';

export interface TrainingSession {
  id: number;
  platform: PlatformId;
  mode?: 'virtual' | 'mock';
  contestUrl?: string;
  accounts?: Array<{ platform: PlatformId; handle: string | null }>;
  account: string;
  contestId: string;
  title: string;
  durationMinutes: number;
  startedAt: string;
  deadlineAt: string;
  finishedAt: string | null;
  status: 'running' | 'elapsed' | 'finished';
}

export interface TrainingProblem {
  platform: PlatformId;
  problemKey: string;
  title: string;
  url: string;
  difficulty: number | null;
  attempts: number;
  accepted: boolean;
  solvedBefore: boolean;
  firstAcceptedMinutes: number | null;
  firstToLastMinutes?: number | null;
  wrongAttempts?: number;
  tags?: string[];
  trackedMinutes?: number;
  identity?: string;
}

export interface TrainingSubmission {
  platform: PlatformId;
  account: string;
  problemKey: string;
  title: string;
  verdict: string;
  submittedAt: string;
  language: string | null;
  elapsedMinutes: number | null;
  phase: 'contest' | 'virtual' | 'practice' | 'unknown';
}

export interface TrainingSummary {
  session: TrainingSession;
  observedUntil: string;
  problems: TrainingProblem[];
  problemSetKnown: boolean;
  submissions: TrainingSubmission[];
  submissionCount: number;
  submissionsTruncated: boolean;
  acceptedCount: number;
  attemptedCount: number;
  lastSyncAt: string | null;
  syncedAfterWindow: boolean;
  focusedIdentity?: string;
  sync?: Array<{ platform: PlatformId; status: 'pending' | 'running' | 'complete' | 'partial' | 'manual' | 'failed'; error?: string }>;
}
