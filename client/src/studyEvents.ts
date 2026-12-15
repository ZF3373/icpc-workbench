import type { PlatformId } from '../../shared/src/index.ts';

export const STUDY_CHANGED_EVENT = 'icpc-study-changed';
export const OPEN_STUDY_EVENT = 'icpc-open-problem-study';
export interface StudyIdentity { platform: PlatformId; problemKey: string }
const channel = typeof window !== 'undefined' && typeof BroadcastChannel === 'function' ? new BroadcastChannel(STUDY_CHANGED_EVENT) : null;
channel?.addEventListener('message', () => window.dispatchEvent(new Event(STUDY_CHANGED_EVENT)));
export function notifyStudyChanged(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(STUDY_CHANGED_EVENT));
  channel?.postMessage('changed');
}
export function openProblemStudy(problem: StudyIdentity): void {
  window.dispatchEvent(new CustomEvent(OPEN_STUDY_EVENT, { detail: problem }));
}
