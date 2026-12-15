import type { MasteryPoint, MasteryTemplateLink } from './index.ts';

export type LearningStage = 'foundation' | 'core' | 'advanced';
export type LearningState = 'mastered' | 'practicing' | 'learning' | 'ready' | 'prerequisite';

export interface LearningNode {
  code: string;
  name: string;
  categoryKey: string;
  categoryName: string;
  stage: LearningStage;
  difficulty: number;
  outline: string;
  state: LearningState;
  /** Ready means the suggested prerequisites have evidence, not that this topic is mastered. */
  ready: boolean;
  prerequisiteCodes: string[];
  missingPrerequisiteCodes: string[];
  nextCodes: string[];
  mastery: MasteryPoint;
  templates: MasteryTemplateLink[];
  sample: 'none' | 'limited' | 'observed';
}

export interface LearningRecommendation {
  code: string;
  reason: string;
  action: 'course' | 'practice';
}

export interface LearningRoadmap {
  generatedAt: string;
  rulesVersion: string;
  nodes: LearningNode[];
  recommendations: LearningRecommendation[];
  summary: { total: number; mastered: number; ready: number; practicing: number };
  explanation: string;
}

export const LEARNING_STAGE_LABELS: Record<LearningStage, string> = {
  foundation: '基础', core: '核心', advanced: '进阶',
};

export const LEARNING_STATE_LABELS: Record<LearningState, string> = {
  mastered: '已掌握', practicing: '练习巩固', learning: '课程学习中',
  ready: '可开始', prerequisite: '建议先补基础',
};
