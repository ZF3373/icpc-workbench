import type { TodayBandKey } from '../../../shared/src/index.ts';
import type { TopicEvidence } from '../../../shared/src/trainingProfile.ts';
import type { BandRange, CandidateProblem } from './select.ts';

const STATUS_PRIORITY = { untouched: 3, limited: 2, insufficient: 1, assessed: 0 } as const;
const BAND_KEYS: TodayBandKey[] = ['consolidation', 'core', 'challenge'];

export function selectBlindSpotSeeds(
  topics: TopicEvidence[],
  candidates: CandidateProblem[],
  ranges: Record<TodayBandKey, BandRange>,
  counts: Record<TodayBandKey, number>,
  level: number,
  scoreById: ReadonlyMap<number, number> = new Map(),
  rotate = 0,
): Record<TodayBandKey, CandidateProblem[]> {
  const available = Object.fromEntries(BAND_KEYS.map(key => [key, Math.min(1, counts[key])])) as Record<TodayBandKey, number>;
  const selected: Record<TodayBandKey, CandidateProblem[]> = { consolidation: [], core: [], challenge: [] };
  const blindTopics = new Map(topics.filter(topic => topic.status !== 'assessed').map(topic => [topic.tag, topic]));
  const pairs = candidates.flatMap(problem => {
    const difficulty = problem.difficulty;
    if (difficulty === null) return [];
    const band = BAND_KEYS.find(key => {
      const range = ranges[key];
      return range.min !== null && range.max !== null && difficulty >= range.min && difficulty <= range.max;
    });
    if (!band || available[band] < 1) return [];
    const score = (scoreById.get(problem.id) ?? 0) - Math.abs(difficulty - level) / 8;
    return problem.tags.flatMap(tag => {
      const topic = blindTopics.get(tag);
      return topic ? [{ topic, problem, band, score }] : [];
    });
  });
  pairs.sort((a, b) => STATUS_PRIORITY[b.topic.status] - STATUS_PRIORITY[a.topic.status]
    || (a.topic.status === 'limited' && b.topic.status === 'limited' ? a.topic.attempted - b.topic.attempted : 0)
    || (a.topic.status === 'insufficient' && b.topic.status === 'insufficient'
      ? a.topic.ratedAccepted - b.topic.ratedAccepted : 0)
    || b.score - a.score || a.topic.tag.localeCompare(b.topic.tag, 'zh-CN'));

  const identities = new Set<number>();
  const selectedTopics = new Set<string>();
  const start = Math.trunc(rotate) % Math.max(1, pairs.length);
  for (const pair of [...pairs.slice(start), ...pairs.slice(0, start)]) {
    if (identities.has(pair.problem.id) || selectedTopics.has(pair.topic.tag) || available[pair.band] < 1) continue;
    selected[pair.band].push({ ...pair.problem, blindTags: [pair.topic.tag] });
    identities.add(pair.problem.id);
    selectedTopics.add(pair.topic.tag);
    available[pair.band] -= 1;
    if (BAND_KEYS.every(key => available[key] === 0)) break;
  }
  return selected;
}
