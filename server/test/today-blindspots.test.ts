import assert from 'node:assert/strict';
import test from 'node:test';
import type { TopicEvidence } from '../../shared/src/trainingProfile.ts';
import { pickBand, type BandRange, type CandidateProblem } from '../src/today/select.ts';
import { selectBlindSpotSeeds } from '../src/today/blindspots.ts';

const ranges: Record<'consolidation' | 'core' | 'challenge', BandRange> = {
  consolidation: { key: 'consolidation', label: '巩固区', description: '', min: 800, max: 999, center: 900 },
  core: { key: 'core', label: '同段区', description: '', min: 1000, max: 1199, center: 1100 },
  challenge: { key: 'challenge', label: '挑战区', description: '', min: 1200, max: 1400, center: 1300 },
};

function topic(tag: string, status: TopicEvidence['status'], attempted: number): TopicEvidence {
  return { tag, status, attempted, accepted: 0, ratedAccepted: 0, p75: null, gap: null };
}

function candidate(id: number, tag: string, difficulty: number): CandidateProblem {
  return { id, platform: 'codeforces', problem_key: String(id), title: String(id), difficulty, url: 'https://codeforces.com/problemset/problem/1/A',
    tags: [tag], recommendedOn: null, inReview: false };
}

test('今日训练把未接触和低样本专题作为补盲题置顶，且不把成熟专题标成盲区', () => {
  const topics = [topic('图论', 'assessed', 20), topic('二分', 'limited', 4), topic('动态规划', 'untouched', 0)];
  const pool = [candidate(1, '图论', 1100), candidate(2, '二分', 1050), candidate(3, '动态规划', 1300)];
  const result = selectBlindSpotSeeds(topics, pool, ranges, { consolidation: 0, core: 1, challenge: 1 }, 1100);
  assert.deepEqual(result.core.map(item => item.blindTags), [['二分']]);
  assert.deepEqual(result.challenge.map(item => item.blindTags), [['动态规划']]);
  assert.equal(Object.values(result).flat().length, 2);
  assert.equal(Object.values(result).flat().some(item => item.tags.includes('图论')), false);
});

test('盲区补题最多三道，按各难度带容量保留正常题位', () => {
  const topics = [topic('二分', 'untouched', 0), topic('图论', 'limited', 2), topic('贪心', 'insufficient', 12), topic('数论', 'limited', 1)];
  const pool = [candidate(1, '二分', 950), candidate(2, '图论', 1050), candidate(3, '贪心', 1250), candidate(4, '数论', 1300)];
  const result = selectBlindSpotSeeds(topics, pool, ranges, { consolidation: 1, core: 1, challenge: 1 }, 1100);
  assert.equal(Object.values(result).flat().length, 3);
  assert.equal(result.challenge.length, 1);
  assert.equal(new Set(Object.values(result).flat().map(item => item.id)).size, 3);
});

test('盲区推荐优先于普通候选，且接口题目结构保留补盲专题', () => {
  const topics = [topic('二分', 'untouched', 0)];
  const blind = candidate(1, '二分', 1050);
  const ordinary = candidate(2, '贪心', 1100);
  const seeds = selectBlindSpotSeeds(topics, [blind, ordinary], ranges,
    { consolidation: 0, core: 1, challenge: 0 }, 1100);
  const picked = pickBand([blind, ordinary], ranges.core, 1, [], new Set(), 0, undefined, seeds.core);
  assert.deepEqual(picked.problems.map(item => [item.id, item.blindTags]), [[1, ['二分']]]);
});
