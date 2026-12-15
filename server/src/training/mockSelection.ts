import type { PoolProblem } from './problemPool.ts';

export type TopicShare = { tag: string; percent: number };
type Entry = { problem: PoolProblem; topic: string | null };

/** Round configured shares together, then assign each concrete problem to one quota. */
export function topicTargets(shares: TopicShare[], count: number) {
  const raw = shares.map(s => ({ tag: s.tag, value: count * s.percent / 100 }));
  const target = new Map(raw.map(s => [s.tag, Math.floor(s.value)]));
  const remainder = Math.round(raw.reduce((sum, s) => sum + s.value, 0)) - [...target.values()].reduce((a, b) => a + b, 0);
  raw.sort((a, b) => (b.value % 1) - (a.value % 1));
  for (const s of raw.slice(0, remainder)) target.set(s.tag, target.get(s.tag)! + 1);
  return target;
}

export function selectMockProblems(pool: PoolProblem[], size: number, cap: number, shares: TopicShare[],
  isWarm: (p: PoolProblem) => boolean, reserve: number, strictCap = false) {
  const targets = topicTargets(shares, size);
  const actual = new Map<string, number>();
  const allTags = new Map<string, number>();
  const maxTag = Math.max(1, Math.floor(size * cap / 100));
  const picked = new Set<string>();
  const platforms = new Set<string>();
  const problems: Entry[] = [];
  let warmups = 0;
  const allowed = (p: PoolProblem) => !picked.has(p.identity) && (warmups < 2 || !isWarm(p))
    && p.tags.every(t => (allTags.get(t) ?? 0) < (strictCap ? maxTag : Math.max(maxTag, targets.get(t) ?? 0)));

  function add(p: PoolProblem, topic: string | null) {
    picked.add(p.identity);
    platforms.add(p.platform);
    problems.push({ problem: p, topic });
    if (topic) actual.set(topic, (actual.get(topic) ?? 0) + 1);
    for (const tag of p.tags) allTags.set(tag, (allTags.get(tag) ?? 0) + 1);
    if (isWarm(p)) warmups += 1;
  }

  const gap = (tag: string) => (targets.get(tag) ?? 0) - (actual.get(tag) ?? 0);
  const assign = (p: PoolProblem) => p.tags.find(tag => gap(tag) > 0) ?? null;
  while (problems.length < size) {
    const canMix = platforms.size === 1;
    const needsWarm = warmups < reserve && pool.some(p => allowed(p) && isWarm(p));
    const candidates = pool.filter(p => allowed(p) && (!needsWarm || isWarm(p)));
    const deficit = [...targets.keys()].filter(tag => gap(tag) > 0)
      .sort((a, b) => candidates.filter(p => p.tags.includes(a)).length - candidates.filter(p => p.tags.includes(b)).length);
    const matching = deficit.flatMap(tag => {
      const picks = candidates.filter(p => p.tags.includes(tag));
      return picks.length ? [{ tag, picks }] : [];
    })[0];
    const unbiased = matching?.picks ?? (shares.length && [...targets.values()].reduce((a, b) => a + b, 0) === size
      ? candidates.filter(p => p.tags.some(t => targets.has(t))) : candidates);
    const other = (p: PoolProblem) => !platforms.has(p.platform);
    const lastSlot = problems.length === size - 1;
    const item = canMix && (lastSlot || !needsWarm) ? unbiased.find(other) ?? unbiased[0] : unbiased[0];
    if (!item) break;
    add(item, matching?.tag ?? assign(item));
  }
  return { problems, warmups, quotas: [...targets].map(([tag, wanted]) => ({ tag, wanted, actual: actual.get(tag) ?? 0 })) };
}
