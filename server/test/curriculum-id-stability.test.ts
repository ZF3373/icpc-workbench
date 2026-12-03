import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { listenForTest } from './test-listen.ts';
import { createDb } from '../src/db/index.ts';
import { CURRICULUM } from '../src/templates/curriculum.ts';
import { templatesRoutes } from '../src/routes/templates.ts';
import { allPoints } from '../src/knowledge/taxonomy.ts';

/**
 * 课程 id 是用户数据的地址：模板内容、笔记、学习状态全都按 template_id 存在
 * `template_progress` 里，例题覆盖按 template id 存在 `template_example_overrides` 里。
 * 所以「改大纲」可以改名、可以拆课，但**不能悄悄删掉/换掉一个旧 id** ——
 * 一旦这么做，用户之前写的东西就变成谁也不认识的孤儿行。
 *
 * 这份清单是 2026-12「一讲一题」重构（181 → 199 讲）之前那一版大纲的全部 id，
 * 冻结在这里当作护栏：真要下线某节课，必须先写数据迁移（把内容搬到新 id），
 * 然后再来改这份清单。
 */
const LEGACY_TEMPLATE_IDS = `
intro-array-loop intro-complexity intro-sort-basic intro-sort-advanced intro-simulation
intro-string-basic intro-recurrence intro-stack-queue intro-linked-list intro-brute-force intro-duipai
basic-binary-search basic-two-pointers basic-prefix-sum basic-discretization basic-greedy
basic-regret-greedy basic-binary-answer basic-ternary-search basic-doubling basic-divide-conquer
search-floodfill search-dfs-backtrack search-bfs-grid search-memo search-bidirectional-bfs
search-annealing search-astar search-meet-in-middle search-dlx
ds-dsu ds-heap ds-mono-stack ds-mono-deque ds-bit ds-bit-2d ds-sparse-table ds-segtree ds-li-chao
ds-weighted-dsu ds-chairman-tree ds-segtree-merge ds-persistent-dsu ds-fhq-treap ds-persistent-balanced
ds-sqrt-decomposition ds-sqrt-split ds-mo-algorithm ds-cartesian-tree ds-majority-vote ds-segtree-divide
ds-kd-tree ds-tree-in-tree ds-xihe-tree ds-partition-tree
dp-state-design dp-knapsack dp-knapsack-variants dp-lis dp-interval dp-counting dp-tree dp-tree-reroot
dp-on-graph dp-bitmask dp-sos dp-digit dp-probability dp-mono-queue-opt dp-mono-stack-opt dp-slope-opt
dp-decision-mono dp-ds-opt dp-wqs dp-dynamic dp-nested dp-steiner dp-fill-board dp-plug
graph-topo graph-floyd graph-dijkstra graph-shortest-path-tree graph-spfa graph-kruskal graph-euler
graph-tournament graph-diff-constraint graph-layered graph-boruvka graph-second-mst graph-hungarian
graph-km graph-blossom graph-tarjan-scc graph-cut graph-dominator graph-2sat graph-dinic
graph-flow-bounds graph-mcmf graph-global-mincut graph-kth-path graph-matrix-tree graph-chu-liu
graph-planar graph-chordal
tree-diameter tree-centroid tree-lca tree-dfs-order tree-hash tree-hld tree-long-chain
tree-dsu-on-tree tree-centroid-decomp tree-edge-divide tree-pseudo tree-virtual tree-lct tree-cactus
math-quick-pow math-sieve math-miller-rabin math-exgcd math-comb math-inc-exc math-sequences math-prufer
math-euler-theorem math-primitive-root math-lucas math-game-theory math-crt math-matrix-pow math-gauss
math-berlekamp-massey math-binomial-inversion math-linear-basis math-lagrange math-ogf math-bsgs math-lgv
math-mobius math-floor-sum math-sieve-advanced math-fft math-fwt math-polya math-simpson math-simplex
str-hash str-trie str-kmp str-z-function str-minimal-rotation str-lyndon str-01trie str-manacher
str-ac-automaton str-suffix-array str-sam str-pam
geo-cross geo-manhattan-chebyshev geo-pick geo-convex-hull geo-rotating-calipers geo-point-in-polygon
geo-circle geo-min-circle geo-scanline geo-point-location geo-half-plane
misc-stl misc-bitwise misc-bignum misc-table-cast misc-permutation misc-bitset misc-cdq-whole
`.trim().split(/\s+/);

const currentIds = new Set(CURRICULUM.flatMap((c) => c.templates.map((t) => t.id)));

test('课程 id 稳定性：重构前的 181 个 id 全部还在（用户内容按 id 存，不能悄悄消失）', () => {
  const missing = LEGACY_TEMPLATE_IDS.filter((id) => !currentIds.has(id));
  assert.deepEqual(missing, [], `这些 id 被删掉了，用户写在该课下的内容会变成孤儿：${missing.join(', ')}`);
  assert.equal(new Set(LEGACY_TEMPLATE_IDS).size, 181);
});

test('课程 id 稳定性：旧 id 仍挂在 taxonomy 上（掌握度地图的「看课」入口不断）', () => {
  const linked = new Set(allPoints().flatMap((p) => p.templateIds ?? []));
  const unlinked = LEGACY_TEMPLATE_IDS.filter((id) => !linked.has(id));
  assert.deepEqual(unlinked, []);
});

test('改名的课程必须带 legacyName，且旧名唯一、不与新课名重复', () => {
  const renamed = CURRICULUM.flatMap((c) => c.templates).filter((t) => t.legacyName);
  assert.ok(renamed.length > 0, '「一讲一题」重命名后应保留旧名');
  const seen = new Set<string>();
  for (const t of renamed) {
    assert.ok(currentIds.has(t.id), `${t.id} 不存在`);
    assert.ok(LEGACY_TEMPLATE_IDS.includes(t.id), `${t.id} 不是重构前的课程，不该挂 legacyName`);
    assert.notEqual(t.legacyName, t.name, `${t.id} 的旧名与新课名相同`);
    assert.ok(!seen.has(t.legacyName!), `旧名「${t.legacyName}」被两讲同时认领`);
    seen.add(t.legacyName!);
  }
});

async function withServer(fn: (base: string) => Promise<void>): Promise<void> {
  const db = createDb(':memory:');
  const app = express();
  app.use(express.json());
  app.use('/api/templates', templatesRoutes(db));
  const srv = await listenForTest(app);
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/templates`;
  try {
    await fn(base);
  } finally {
    srv.close();
    db.close();
  }
}

test('改名不丢内容：写在「分治」下的代码/笔记，重命名后仍挂在同一张卡片上', async () => {
  await withServer(async (base) => {
    const saved = await fetch(`${base}/basic-divide-conquer/content`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'void cdq(int l,int r){/* ... */}',
        idea: '合并两半时统计跨中线的贡献',
        complexity: 'O(n log n)',
        url: 'https://oi-wiki.org/basic/divide-and-conquer/',
      }),
    });
    assert.equal(saved.status, 200);

    const list = (await (await fetch(base)).json()) as {
      categories: Array<{
        templates: Array<{
          id: string;
          name: string;
          legacyName?: string;
          content: { code?: string; idea?: string } | null;
        }>;
      }>;
    };
    const lesson = list.categories.flatMap((c) => c.templates).find((t) => t.id === 'basic-divide-conquer');
    assert.ok(lesson, 'basic-divide-conquer 这节课必须还在');
    assert.equal(lesson!.name, '逆序对（归并计数）');
    assert.equal(lesson!.legacyName, '分治', '旧名要跟着下发，用户才认得出自己写的东西在哪');
    assert.equal(lesson!.content?.code, 'void cdq(int l,int r){/* ... */}');
    assert.equal(lesson!.content?.idea, '合并两半时统计跨中线的贡献');
  });
});
