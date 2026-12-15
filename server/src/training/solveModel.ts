import type { Db } from '../db/index.ts';
import { canonicalTopics } from './profile.ts';

export interface SolveSample {
  contest: string;
  start: number;
  rating: number;
  difficulty: number;
  position: number;
  tags: string[];
  accepted: boolean;
}
interface Features { means: number[]; weights: number[]; topics: string[] }
interface Metrics { auc: number; loss: number; brier: number; calibrationError: number; segmentErrors: number[] }
export interface SolveModel {
  version: 1 | 5;
  runAt: string;
  features: Features;
  metrics: Metrics;
  baseline: Metrics;
  baselineFeatures?: Features;
  samples: number;
  trainContests: number;
  validationContests: number;
  useful: boolean;
}

function values(rating: number, difficulty: number, position: number, tags: string[], topics: string[], baseline = false) {
  const rawGap = (rating - difficulty) / 200;
  const diff = Math.max(-5, Math.min(5, rawGap));
  const strength = (rating - 1600) / 600;
  const slot = Math.min(6, position);
  const positions = [1, 2, 3, 4, 5, 6].map(value => Number(value === slot));
  return baseline ? [diff] : [diff, Math.max(0, diff - 1), Math.max(0, -diff - 1), Math.max(0, diff - 3),
    Math.max(0, -diff - 3), difficulty / 1000, Math.max(0, 3 - position) / 2, position / 5, diff * strength,
    strength * position / 5, Math.max(0, diff) * strength, Math.max(0, Math.abs(rawGap) - 5) * Math.sign(rawGap),
    Math.max(0, (rating - 2100) / 600), Math.max(0, (1300 - rating) / 600),
    ...positions, ...positions.map(value => value * diff), ...topics.map(topic => tags.includes(topic) ? 1 : 0)];
}

function probability(weights: number[], sample: number[]) {
  return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, sample.reduce((sum, x, i) => sum + x * weights[i + 1], weights[0])))));
}

/**
 * Difficulty-only Codeforces model trained on 38 official contests (42,979 samples).
 * Frozen evaluation on 12 later contests (13,464 samples): AUC 0.9660, log loss 0.23107.
 * Ordinal guidance uses the released baseline. Percentages retain the stronger-model gate.
 */
const PUBLIC_CF_BASELINE: Features = {
  means: [-1.6403848391074742],
  weights: [-1.2801819016912797, 1.2047612288045366],
  topics: [],
};

export function cfBaselineSignal(rating: number, difficulty: number, model: SolveModel | null = null): number {
  const features = (model?.useful ? model.baselineFeatures : undefined) ?? PUBLIC_CF_BASELINE;
  return estimate(features, { rating, difficulty, position: 1, tags: [] }, true);
}

function fit(rows: SolveSample[], topics: string[], baseline = false): Features {
  const samples = rows.map(r => ({ x: values(r.rating, r.difficulty, r.position, r.tags, topics, baseline), y: Number(r.accepted) }));
  const means = samples[0].x.map((_, i) => samples.reduce((sum, s) => sum + s.x[i], 0) / samples.length);
  const weights = Array(means.length + 1).fill(0) as number[];
  for (const row of samples) row.x = row.x.map((v, i) => v - means[i]);
  for (let epoch = 0; epoch < 250; epoch += 1) {
    const gradient = weights.map(() => 0);
    for (const row of samples) {
      const difference = probability(weights, row.x) - row.y;
      gradient[0] += difference;
      for (let i = 0; i < row.x.length; i += 1) gradient[i + 1] += difference * row.x[i];
    }
    for (let i = 0; i < weights.length; i += 1) weights[i] -= 0.12 * (gradient[i] / samples.length + (i > 0 ? weights[i] * 0.001 : 0));
  }
  return { means, weights, topics };
}

function estimate(model: Features, row: Pick<SolveSample, 'rating' | 'difficulty' | 'position' | 'tags'>, baseline = false) {
  const sample = values(row.rating, row.difficulty, row.position, row.tags, model.topics, baseline).map((v, i) => v - model.means[i]);
  return probability(model.weights, sample);
}

function measure(model: Features, rows: SolveSample[], baseline = false): Metrics {
  const predictions = rows.map(row => ({ p: estimate(model, row, baseline), y: Number(row.accepted), rating: row.rating }));
  predictions.sort((a, b) => a.p - b.p);
  let positive = 0, negative = 0, wins = 0, loss = 0, brier = 0;
  const bins = Array.from({ length: 10 }, () => ({ predicted: 0, actual: 0, n: 0 }));
  const segments = Array.from({ length: 3 }, () => ({ predicted: 0, actual: 0, n: 0 }));
  for (let i = 0; i < predictions.length;) {
    let pos = 0, neg = 0;
    const p = predictions[i].p;
    for (; i < predictions.length && predictions[i].p === p; i += 1) {
      const { y, rating } = predictions[i];
      pos += y;
      neg += 1 - y;
      loss -= y ? Math.log(p) : Math.log1p(-p);
      brier += (y - p) ** 2;
      for (const bucket of [bins[Math.min(9, Math.floor(p * 10))], segments[rating < 1400 ? 0 : rating < 1900 ? 1 : 2]]) {
        bucket.predicted += p;
        bucket.actual += y;
        bucket.n += 1;
      }
    }
    wins += pos * (negative + neg / 2);
    positive += pos;
    negative += neg;
  }
  return { auc: positive && negative ? wins / (positive * negative) : 0, loss: loss / rows.length, brier: brier / rows.length,
    calibrationError: bins.reduce((sum, b) => sum + Math.abs(b.predicted - b.actual), 0) / rows.length,
    segmentErrors: segments.map(b => b.n < 30 ? 1 : Math.abs(b.predicted - b.actual) / b.n) };
}

function eligibleRows(input: SolveSample[]): SolveSample[] {
  return input.filter(row => row && typeof row.contest === 'string' && Number.isFinite(row.start)
    && row.rating > 0 && Number.isFinite(row.rating) && row.difficulty > 0 && Number.isFinite(row.difficulty)
    && Number.isInteger(row.position) && row.position > 0 && Array.isArray(row.tags)
    && row.tags.every(tag => typeof tag === 'string') && typeof row.accepted === 'boolean')
    .map(row => ({ ...row, tags: canonicalTopics(row.tags) }));
}

export function fitSolveModel(input: SolveSample[], externalHoldout?: SolveSample[]): SolveModel {
  const rows = eligibleRows(input);
  const contests = [...new Map(rows.map(r => [r.contest, r.start]))].sort((a, b) => a[1] - b[1]);
  if (contests.length < 10 || rows.length < 500) throw new Error('至少需要 10 场比赛及 500 条有效样本');
  const cutoff = contests[Math.min(contests.length - 3, Math.floor(contests.length * 0.8))][1];
  const prior = new Set(contests.filter(([, start]) => start < cutoff).map(([id]) => id));
  const train = externalHoldout ? rows : rows.filter(r => prior.has(r.contest));
  const validation = externalHoldout ? eligibleRows(externalHoldout) : rows.filter(r => !prior.has(r.contest));
  if (!train.length || !validation.length) throw new Error('比赛日期不足以做时间留出验证');
  if (externalHoldout) {
    const latest = contests.at(-1)![1];
    const trainingIds = new Set(contests.map(([id]) => id));
    if (new Set(validation.map(r => r.contest)).size < 3 || validation.some(r => r.start <= latest || trainingIds.has(r.contest))) {
      throw new Error('外部验证需要至少 3 场晚于所有训练数据且无重复场次的比赛');
    }
  }
  const counts = new Map<string, number>();
  for (const row of train) for (const tag of row.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  const topics = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 12).map(x => x[0]);
  const features = fit(train, topics);
  const metrics = measure(features, validation);
  const baselineFeatures = fit(train, [], true);
  const baseline = measure(baselineFeatures, validation, true);
  const useful = metrics.auc >= baseline.auc && metrics.loss <= baseline.loss * 0.99
    && metrics.calibrationError <= 0.1 && metrics.segmentErrors.every(error => error <= 0.15);
  return { version: 5, runAt: new Date().toISOString(), features, metrics, baseline, baselineFeatures, samples: train.length + validation.length,
    trainContests: new Set(train.map(row => row.contest)).size, validationContests: new Set(validation.map(row => row.contest)).size, useful };
}

const SETTING = 'training.solveModel';
export function storeSolveModel(db: Db, model: SolveModel) {
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(SETTING, JSON.stringify(model));
}

export function readSolveModel(db: Db): SolveModel | null {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(SETTING) as { value: string } | undefined;
  try {
    const model = JSON.parse(row?.value ?? 'null') as SolveModel | null;
    return model?.version === 5 || model?.version === 1 ? model : null;
  } catch { return null; }
}

export function solveForecast(level: number, problem: { platform: string; difficulty: number; tags: string[]; key: string }, model: SolveModel | null) {
  const gap = problem.difficulty - level;
  const label = gap < -100 ? '较稳' : gap <= 150 ? '同段' : '挑战';
  const p = populationForecast(level, problem, model);
  return { label, likelihood: p === null ? null : Math.round(p * 100) };
}

export function populationForecast(level: number, problem: { platform: string; difficulty: number; tags: string[]; key: string }, model: SolveModel | null) {
  const index = problem.key.match(/^\d+([A-Z])/i)?.[1]?.toUpperCase();
  if (!model?.useful || problem.platform !== 'codeforces' || !index) return null;
  const position = index.charCodeAt(0) - 64;
  const tags = canonicalTopics(problem.tags);
  if (model.version === 1) {
    const diff = Math.max(-5, Math.min(5, (level - problem.difficulty) / 200));
    const row = [diff, Math.min(0, diff), problem.difficulty / 1000, position / 5,
      ...model.features.topics.map(topic => Number(tags.includes(topic)))];
    return probability(model.features.weights, row.map((x, i) => x - model.features.means[i]));
  }
  return estimate(model.features, { rating: level, difficulty: problem.difficulty, position, tags });
}
