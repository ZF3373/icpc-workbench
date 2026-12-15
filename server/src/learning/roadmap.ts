/**
 * Learning-route guidance on ICPC's existing taxonomy and curriculum.
 * Inspired by ICPC Prep Hub's subject/phase/progress interaction; no external
 * topic list, progress store, source implementation or numerical priority score is copied.
 */
import type { Db } from '../db/index.ts';
import { computeMastery, type MasteryOptions } from '../analysis/mastery.ts';
import { loadTaxonomy } from '../knowledge/taxonomy.ts';
import { CURRICULUM } from '../templates/curriculum.ts';
import type { LearningNode, LearningRoadmap, LearningStage } from '../../../shared/src/learning.ts';
import type { MasteryReport } from '../../../shared/src/index.ts';

export const LEARNING_RULES_VERSION = 'icpc-route-1';

/** Suggested prerequisites, not prerequisites for enabling UI or recording progress. */
export const PREREQUISITES: Readonly<Record<string, readonly string[]>> = {
  'intro.sort-advanced': ['intro.sort-basic', 'intro.recurrence'],
  'intro.duipai': ['intro.brute-force'],
  'basic.binary-search': ['intro.sort-basic', 'intro.complexity'],
  'basic.two-pointers': ['intro.array-loop'],
  'basic.prefix-sum': ['intro.array-loop'],
  'basic.discretization': ['intro.sort-basic'],
  'basic.regret-greedy': ['basic.greedy', 'ds.heap'],
  'basic.binary-answer': ['basic.binary-search'],
  'basic.ternary-search': ['basic.binary-search'],
  'basic.doubling': ['intro.recurrence'],
  'basic.divide-conquer': ['intro.recurrence', 'intro.complexity'],
  'search.dfs-backtrack': ['intro.recurrence'],
  'search.bfs-grid': ['intro.stack-queue'],
  'search.floodfill': ['intro.array-loop', 'intro.stack-queue'],
  'search.memo': ['search.dfs-backtrack'],
  'search.bidirectional-bfs': ['search.bfs-grid'],
  'search.astar': ['search.bfs-grid', 'ds.heap'],
  'search.meet-in-middle': ['search.dfs-backtrack', 'basic.binary-search'],
  'search.dlx': ['search.dfs-backtrack', 'intro.linked-list'],
  'ds.dsu': ['intro.recurrence'],
  'ds.heap': ['intro.array-loop', 'intro.complexity'],
  'ds.mono-stack': ['intro.stack-queue'],
  'ds.mono-deque': ['intro.stack-queue', 'basic.two-pointers'],
  'ds.bit': ['basic.prefix-sum', 'misc.bitwise'],
  'ds.bit-2d': ['ds.bit'],
  'ds.sparse-table': ['basic.doubling'],
  'ds.segtree': ['basic.divide-conquer', 'basic.prefix-sum'],
  'ds.li-chao': ['ds.segtree'],
  'ds.weighted-dsu': ['ds.dsu'],
  'ds.chairman-tree': ['ds.segtree', 'basic.discretization'],
  'ds.segtree-merge': ['ds.segtree'],
  'ds.persistent-dsu': ['ds.dsu', 'ds.chairman-tree'],
  'ds.fhq-treap': ['intro.recurrence', 'intro.complexity'],
  'ds.persistent-balanced': ['ds.fhq-treap', 'ds.chairman-tree'],
  'ds.sqrt-decomposition': ['basic.prefix-sum', 'intro.complexity'],
  'ds.sqrt-split': ['ds.sqrt-decomposition'],
  'ds.mo-algorithm': ['ds.sqrt-decomposition'],
  'ds.cartesian-tree': ['ds.mono-stack'],
  'ds.segtree-divide': ['ds.segtree', 'ds.dsu'],
  'ds.tree-in-tree': ['ds.segtree', 'ds.fhq-treap'],
  'ds.kd-tree': ['basic.divide-conquer'],
  'ds.xihe-tree': ['ds.cartesian-tree', 'ds.segtree'],
  'ds.partition-tree': ['basic.divide-conquer'],
  'dp.state-design': ['intro.recurrence', 'intro.complexity'],
  'dp.knapsack': ['dp.state-design'],
  'dp.knapsack-variants': ['dp.knapsack'],
  'dp.lis': ['dp.state-design', 'basic.binary-search'],
  'dp.interval': ['dp.state-design'],
  'dp.counting': ['dp.state-design', 'math.comb'],
  'dp.tree': ['dp.state-design', 'search.dfs-backtrack'],
  'dp.tree-reroot': ['dp.tree'],
  'dp.on-graph': ['dp.state-design', 'graph.topo'],
  'dp.bitmask': ['dp.state-design', 'misc.bitwise'],
  'dp.sos': ['dp.bitmask', 'basic.prefix-sum'],
  'dp.digit': ['dp.state-design', 'search.memo'],
  'dp.probability': ['dp.state-design'],
  'dp.mono-queue-opt': ['dp.state-design', 'ds.mono-deque'],
  'dp.mono-stack-opt': ['dp.state-design', 'ds.mono-stack'],
  'dp.slope-opt': ['dp.state-design', 'ds.mono-deque'],
  'dp.decision-mono': ['dp.state-design', 'basic.divide-conquer'],
  'dp.ds-opt': ['dp.state-design', 'ds.segtree'],
  'dp.wqs': ['dp.state-design', 'basic.binary-answer'],
  'dp.dynamic': ['dp.tree', 'tree.hld', 'math.matrix-pow'],
  'dp.nested': ['dp.state-design', 'dp.bitmask'],
  'dp.steiner': ['dp.bitmask', 'graph.dijkstra'],
  'dp.fill-board': ['dp.bitmask'],
  'dp.plug': ['dp.fill-board'],
  'graph.topo': ['intro.stack-queue'],
  'graph.floyd': ['dp.state-design'],
  'graph.dijkstra': ['ds.heap', 'search.bfs-grid'],
  'graph.shortest-path-tree': ['graph.dijkstra', 'dp.counting'],
  'graph.spfa': ['search.bfs-grid'],
  'graph.kruskal': ['ds.dsu', 'intro.sort-basic'],
  'graph.euler': ['search.dfs-backtrack'],
  'graph.tournament': ['basic.greedy'],
  'graph.diff-constraint': ['graph.spfa'],
  'graph.layered': ['graph.dijkstra'],
  'graph.boruvka': ['graph.kruskal'],
  'graph.second-mst': ['graph.kruskal', 'tree.lca'],
  'graph.hungarian': ['search.dfs-backtrack'],
  'graph.km': ['graph.hungarian'],
  'graph.blossom': ['graph.hungarian'],
  'graph.tarjan-scc': ['search.dfs-backtrack'],
  'graph.cut': ['search.dfs-backtrack'],
  'graph.dominator': ['graph.tarjan-scc', 'ds.dsu'],
  'graph.2sat': ['graph.tarjan-scc'],
  'graph.dinic': ['search.bfs-grid', 'search.dfs-backtrack'],
  'graph.flow-bounds': ['graph.dinic'],
  'graph.mcmf': ['graph.dinic', 'graph.dijkstra'],
  'graph.global-mincut': ['graph.dinic'],
  'graph.kth-path': ['graph.dijkstra', 'ds.heap'],
  'graph.matrix-tree': ['math.gauss'],
  'graph.chu-liu': ['graph.kruskal'],
  'graph.planar': ['geo.cross', 'graph.dinic'],
  'tree.diameter': ['search.dfs-backtrack'],
  'tree.centroid': ['search.dfs-backtrack'],
  'tree.lca': ['search.dfs-backtrack', 'basic.doubling'],
  'tree.dfs-order': ['search.dfs-backtrack'],
  'tree.hash': ['search.dfs-backtrack', 'string.hash'],
  'tree.hld': ['tree.dfs-order', 'ds.segtree'],
  'tree.long-chain': ['dp.tree', 'tree.dfs-order'],
  'tree.dsu-on-tree': ['tree.dfs-order'],
  'tree.centroid-decomp': ['tree.centroid', 'basic.divide-conquer'],
  'tree.edge-divide': ['tree.centroid-decomp'],
  'tree.pseudo': ['graph.topo', 'dp.tree'],
  'tree.virtual': ['tree.lca', 'tree.dfs-order'],
  'tree.lct': ['ds.fhq-treap', 'tree.hld'],
  'tree.cactus': ['graph.cut', 'dp.tree'],
  'math.quick-pow': ['misc.bitwise'],
  'math.sieve': ['intro.array-loop'],
  'math.miller-rabin': ['math.quick-pow', 'math.sieve'],
  'math.exgcd': ['intro.recurrence'],
  'math.comb': ['math.quick-pow', 'math.exgcd'],
  'math.inc-exc': ['math.comb'],
  'math.sequences': ['math.comb', 'dp.state-design'],
  'math.prufer': ['math.comb', 'tree.diameter'],
  'math.euler-theorem': ['math.quick-pow', 'math.sieve'],
  'math.primitive-root': ['math.euler-theorem'],
  'math.lucas': ['math.comb'],
  'math.game-theory': ['dp.state-design'],
  'math.crt': ['math.exgcd'],
  'math.matrix-pow': ['math.quick-pow'],
  'math.gauss': ['intro.array-loop'],
  'math.berlekamp-massey': ['math.matrix-pow'],
  'math.binomial-inversion': ['math.comb', 'math.inc-exc'],
  'math.linear-basis': ['misc.bitwise', 'math.gauss'],
  'math.lagrange': ['math.comb', 'math.exgcd'],
  'math.ogf': ['math.comb', 'math.fft'],
  'math.bsgs': ['math.quick-pow', 'math.exgcd'],
  'math.lgv': ['math.gauss', 'dp.counting'],
  'math.mobius': ['math.sieve', 'math.inc-exc'],
  'math.floor-sum': ['math.exgcd'],
  'math.sieve-advanced': ['math.sieve', 'math.mobius'],
  'math.fft': ['basic.divide-conquer', 'math.quick-pow'],
  'math.fwt': ['dp.sos', 'math.fft'],
  'math.polya': ['math.comb', 'misc.permutation'],
  'string.hash': ['intro.string-basic', 'math.quick-pow'],
  'string.trie': ['intro.string-basic', 'intro.array-loop'],
  'string.kmp': ['intro.string-basic'],
  'string.z-function': ['intro.string-basic'],
  'string.minimal-rotation': ['intro.string-basic', 'basic.two-pointers'],
  'string.lyndon': ['string.minimal-rotation'],
  'string.01trie': ['string.trie', 'misc.bitwise'],
  'string.manacher': ['intro.string-basic'],
  'string.ac-automaton': ['string.trie', 'string.kmp', 'search.bfs-grid'],
  'string.suffix-array': ['intro.sort-basic', 'basic.doubling'],
  'string.sam': ['string.trie'],
  'string.pam': ['string.manacher', 'string.trie'],
  'geo.cross': ['intro.array-loop'],
  'geo.convex-hull': ['geo.cross', 'intro.sort-basic'],
  'geo.rotating-calipers': ['geo.convex-hull', 'basic.two-pointers'],
  'geo.point-in-polygon': ['geo.cross'],
  'geo.circle': ['geo.cross'],
  'geo.min-circle': ['geo.circle'],
  'geo.scanline': ['ds.segtree', 'basic.discretization'],
  'geo.point-location': ['geo.convex-hull'],
  'geo.half-plane': ['geo.cross', 'geo.convex-hull'],
  'misc.stl': ['intro.array-loop'],
  'misc.bitwise': ['intro.array-loop'],
  'misc.bignum': ['intro.array-loop'],
  'misc.table-cast': ['intro.complexity', 'intro.brute-force'],
  'misc.permutation': ['intro.array-loop'],
  'misc.bitset': ['misc.bitwise'],
  'misc.cdq-whole': ['basic.divide-conquer', 'ds.bit'],
};

export function stageFor(difficulty: number): LearningStage {
  return difficulty <= 2 ? 'foundation' : difficulty === 3 ? 'core' : 'advanced';
}

/** A prerequisite can have course evidence without claiming practice mastery. */
function hasFoundation(node: LearningNode): boolean {
  return node.mastery.level >= 2 || (node.templates.length > 0 && node.templates.every(t => t.status === 'mastered'));
}

export function buildLearningRoadmap(report: MasteryReport): LearningRoadmap {
  const masteryByCode = new Map(report.points.filter(p => p.code).map(p => [p.code!, p]));
  const curriculumById = new Map(CURRICULUM.flatMap(c => c.templates.map(t => [t.id, t] as const)));
  const nodes: LearningNode[] = [];
  for (const category of loadTaxonomy().categories) {
    for (const point of category.points) {
      const mastery = masteryByCode.get(point.code);
      if (!mastery) continue;
      const courses = (point.templateIds ?? []).flatMap(id => {
        const template = curriculumById.get(id);
        return template ? [template] : [];
      });
      // Broad fallback tags remain on the mastery map; only actual courses form the route.
      if (!courses.length) continue;
      const difficulty = Math.min(...courses.map(c => c.difficulty));
      nodes.push({
        code: point.code, name: point.name, categoryKey: category.key, categoryName: category.name,
        stage: stageFor(difficulty), difficulty, outline: courses[0].outline,
        state: 'ready', ready: true, prerequisiteCodes: [], missingPrerequisiteCodes: [], nextCodes: [],
        mastery, templates: mastery.templates,
        sample: (mastery.evidence?.sampleSize ?? mastery.solved) === 0 ? 'none'
          : (mastery.evidence?.sampleSize ?? mastery.solved) < 5 ? 'limited' : 'observed',
      });
    }
  }
  const byCode = new Map(nodes.map(n => [n.code, n]));
  for (const node of nodes) {
    node.prerequisiteCodes = [...(PREREQUISITES[node.code] ?? [])].filter(c => byCode.has(c));
    for (const code of node.prerequisiteCodes) byCode.get(code)!.nextCodes.push(node.code);
    node.missingPrerequisiteCodes = node.prerequisiteCodes.filter(c => !hasFoundation(byCode.get(c)!));
    node.ready = node.missingPrerequisiteCodes.length === 0;
    node.state = node.mastery.level >= 3 ? 'mastered'
      : node.mastery.attempts > 0 ? 'practicing'
      : node.templates.some(t => t.status === 'learning') ? 'learning'
      : node.ready ? 'ready' : 'prerequisite';
  }

  const score = (n: LearningNode): number => {
    const activeSuccessors = n.nextCodes.filter(code => {
      const next = byCode.get(code)!;
      return next.mastery.attempts > 0 || next.templates.some(t => t.status === 'learning');
    }).length;
    const weakness = n.mastery.attempts >= 5 && (n.mastery.evidenceGap ?? n.mastery.gap) >= 2;
    return activeSuccessors * 60 + (n.templates.some(t => t.status === 'learning') ? 40 : 0)
      + (weakness ? 35 : 0) + (n.mastery.attempts > 0 ? 20 : 0)
      + (n.stage === 'foundation' ? 30 : n.stage === 'core' ? 15 : 0) + Math.min(15, n.nextCodes.length * 3);
  };
  const recommendations = nodes.filter(n => n.state !== 'mastered' && n.ready)
    .sort((a, b) => score(b) - score(a) || nodes.indexOf(a) - nodes.indexOf(b)).slice(0, 3)
    .map(node => {
      const weakness = node.mastery.attempts >= 5 && (node.mastery.evidenceGap ?? node.mastery.gap) >= 2;
      const courseLearned = node.templates.length > 0 && node.templates.every(t => t.status === 'mastered');
      const reason = courseLearned ? '关联课程已标为掌握，建议用练习补充实战证据。'
        : node.templates.some(t => t.status === 'learning') ? '继续正在学习的课程，随后用对应练习验证。'
        : weakness ? '已有提交显示这里仍需补强；先修建议已具备，可优先巩固。'
        : node.mastery.attempts > 0 ? '已有练习记录，继续积累有效题量，再判断是否稳定掌握。'
        : node.nextCodes.length ? `可作为 ${node.nextCodes.length} 个后续知识点的基础，先从关联课程开始。`
        : '先修建议已具备，可从课程和由易到难的练习开始。';
      return { code: node.code, reason, action: node.mastery.attempts > 0 || courseLearned ? 'practice' as const : 'course' as const };
    });

  return {
    generatedAt: report.generatedAt, rulesVersion: LEARNING_RULES_VERSION, nodes, recommendations,
    summary: { total: nodes.length, mastered: nodes.filter(n => n.state === 'mastered').length,
      ready: nodes.filter(n => n.ready && n.state !== 'mastered').length,
      practicing: nodes.filter(n => n.state === 'practicing' || n.state === 'learning').length },
    explanation: '路线按既有课程难度分为基础、核心和进阶；先修是学习建议，不限制选课。先修具备指对应练习达到入门，或关联课程均标为已掌握；这不等于实战掌握。练习证据按当前账号视角计算，课程状态为本人的共用学习记录。',
  };
}

export function computeLearningRoadmap(db: Db, userId: number, opts: MasteryOptions = {}): LearningRoadmap {
  return buildLearningRoadmap(computeMastery(db, userId, opts));
}
