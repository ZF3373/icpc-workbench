import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, type Db } from '../src/db/index.ts';
import {
  parseNcSearchRow,
  cleanNcTitle,
  backfillDifficulties,
  pickBackfillTargets,
  nextGapState,
  fetchLgProblemInfo,
  parseGapState,
  GAP_TTL_MS,
} from '../src/analysis/difficultyBackfill.ts';
import { atcoderThetaToRating } from '../../shared/src/difficulty.ts';
import { parseNcBankRows } from '../src/adapters/problemBank.ts';
import { liveHostIntervalTable } from '../src/net/hostThrottle.ts';

let db: Db;
beforeEach(() => {
  db = createDb(':memory:');
});
afterEach(() => {
  db.close();
});

/** mock fetch 路由器（与 problem-bank.test.ts 相同模式） */
function router(
  handlers: Record<string, (url: string) => unknown>,
): typeof fetch {
  return async (input: string | URL | Request) => {
    const u = String(input);
    for (const [prefix, handler] of Object.entries(handlers)) {
      if (u.includes(prefix)) {
        const v = handler(u);
        if (typeof v === 'string') return new Response(v, { status: 200 });
        // 仅数字 status 视为 {status, body} Response 约定（CF 响应自带 status:'OK' 字符串字段）
        if (v && typeof v === 'object' && 'status' in v && typeof (v as { status: unknown }).status === 'number') {
          const r = v as { status: number; body: string; headers?: Record<string, string> };
          return new Response(r.body, { status: r.status, headers: r.headers ?? {} });
        }
        return new Response(JSON.stringify(v), { status: 200 });
      }
    }
    return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
  };
}

// ---------- 回填目标选择（Task 5：全平台） ----------

test('回填目标选择：未知难度/无原生值/无标签，QOJ 也纳入，且按缺口优先级排序', () => {
  const db = createDb(':memory:');
  const ins = db.prepare(`INSERT INTO problems (platform, problem_key, title, difficulty, url, tags, difficulty_source, native_difficulty, difficulty_scale)
    VALUES (?, ?, ?, ?, NULL, ?, 'sync', ?, ?)`);
  ins.run('luogu', 'P1', 'A', 1800, '["dp"]', '4', 'luogu-2026-06'); // 完整 → 不入选
  ins.run('luogu', 'P2', 'B', null, '["dp"]', null, null); // 无难度 → 入选
  ins.run('nowcoder', 'NC1', 'C', 1500, '[]', '1500', 'nowcoder-score'); // 无标签 → 入选
  ins.run('qoj', 'Q1', 'D', null, '[]', null, null); // QOJ：由公开榜单推导难度 → 也入选
  const targets = pickBackfillTargets(db);
  assert.deepEqual(
    targets.map((t) => `${t.platform}:${t.problemKey}`).sort(),
    ['luogu:P2', 'nowcoder:NC1', 'qoj:Q1'],
  );
  // 缺口分类：QOJ/P2 真缺难度；NC1 缺标签
  assert.equal(targets.find((t) => t.problemKey === 'Q1')!.gap, 'difficulty');
  assert.equal(targets.find((t) => t.problemKey === 'P2')!.gap, 'difficulty');
  assert.equal(targets.find((t) => t.problemKey === 'NC1')!.gap, 'tags');
  assert.deepEqual(targets.find((t) => t.problemKey === 'P2'), {
    platform: 'luogu',
    problemKey: 'P2',
    title: 'B',
    // 题目链接随目标一起带出：clist.by 备选源用它确认「返回的是不是这一道题」（issue #57）
    url: null,
    difficulty: null,
    nativeDifficulty: null,
    tags: ['dp'],
    gap: 'difficulty',
  });
  db.close();
});

test('回填目标排序：真缺难度的题排在「只缺原生值」的历史行之前（每轮上限先打真缺口）', () => {
  const db = createDb(':memory:');
  const ins = db.prepare(`INSERT INTO problems (platform, problem_key, title, difficulty, url, tags, difficulty_source, native_difficulty, difficulty_scale)
    VALUES (?, ?, ?, ?, NULL, ?, 'sync', NULL, NULL)`);
  // 字母序上 'P01' < 'P99'：不排序时每轮上限会被「只缺原生值」的行吃满，真缺口永远排不到
  ins.run('luogu', 'P01', '仅缺原生值', 1800, '["dp"]');
  ins.run('luogu', 'P02', '仅缺原生值二', 1900, '["dp"]');
  ins.run('luogu', 'P99', '真缺难度', null, '["dp"]');
  const targets = pickBackfillTargets(db).filter((t) => t.platform === 'luogu');
  assert.deepEqual(targets.map((t) => t.problemKey), ['P99', 'P01', 'P02']);
  assert.equal(targets[0].gap, 'difficulty');
  assert.equal(targets[1].gap, 'native');
  db.close();
});

test('回填：逐题平台的「仅缺原生值」默认跳过并计入 deferred，includeNativeOnly 才逐题重查', async () => {
  // 老库动辄上千行「难度已有、只缺原生原文」：逐题平台每行一次请求，默认跳过
  insertProblem('luogu', 'P01', '仅缺原生值', 1800, ['dp'], { source: 'sync' });
  insertProblem('luogu', 'P99', '真缺难度', null, ['dp'], { source: 'sync' });
  let requests = 0;
  const fetchFn = router({
    '_lfe/tags': () => ({ tags: [] }),
    'problem/': (url) => {
      requests += 1;
      const pid = /problem\/(P\d+)/.exec(url)?.[1] ?? 'P99';
      return { data: { problem: { pid, name: 'X', difficulty: 4, tags: [] } } };
    },
  });

  const first = await backfillDifficulties(db, fetchFn);
  const lg1 = first.find((r) => r.platform === 'luogu')!;
  assert.equal(lg1.scanned, 1, '本轮只处理真缺难度的那道');
  assert.equal(lg1.filled, 1);
  assert.equal(lg1.deferred, 1, '仅缺原生值的题计入 deferred');
  assert.equal(requests, 1, '不得为「仅缺原生值」的行发请求');
  const kept = db.prepare("SELECT native_difficulty FROM problems WHERE problem_key='P01'").get() as any;
  assert.equal(kept.native_difficulty, null, 'deferred 的行本轮不动');

  // 显式开启后才逐题重查（运维口子）
  const second = await backfillDifficulties(db, fetchFn, { includeNativeOnly: true });
  const lg2 = second.find((r) => r.platform === 'luogu')!;
  assert.equal(lg2.scanned, 1);
  assert.equal(lg2.deferred, 0);
  assert.equal(requests, 2);
  const filledNative = db.prepare("SELECT native_difficulty, difficulty_scale FROM problems WHERE problem_key='P01'").get() as any;
  assert.equal(filledNative.native_difficulty, '4');
  assert.equal(filledNative.difficulty_scale, 'luogu-2026-06');
});

test('回填：牛客「难度已有、原生值缺失」—— 可推导的零请求本地推导，其余走上游查证', async () => {
  // 牛客原生分与 CF 分值同量纲且未触发钳位 → 与原始映射严格同源，可本地推导（零请求）
  insertProblem('nowcoder', '100', '题一', 1800, ['dp'], { source: 'sync' });
  // 钳位边界（800）：无法区分原值本身与被钳上来的值 → 不本地推导，交给上游查证
  insertProblem('nowcoder', '200', '题二', 800, ['dp'], { source: 'sync' });
  const urls: string[] = [];
  const fetchFn = router({
    'acm/problem/list': (url) => {
      urls.push(url);
      // 目标只有 2 道 → 逐题 keyword 搜索（见 NOWCODER_PROBLEM_SEARCH_MAX）；
      // 页面行结构两种读取方共用，故同一份行数据既能服务整表也能服务搜索
      return ncBankPage([{ id: '200', title: '题二', diff: '700' }]);
    },
  });
  const results = await backfillDifficulties(db, fetchFn);
  const nc = results.find((r) => r.platform === 'nowcoder')!;
  const derived = db.prepare("SELECT native_difficulty, difficulty_scale FROM problems WHERE problem_key='100'").get() as any;
  assert.equal(derived.native_difficulty, '1800', '同量纲同值 → 零请求推导');
  assert.equal(derived.difficulty_scale, 'nowcoder-score');
  const swept = db.prepare("SELECT difficulty, native_difficulty FROM problems WHERE problem_key='200'").get() as any;
  assert.equal(swept.native_difficulty, '700', '边界值由上游给出真实的原生分原文');
  assert.equal(swept.difficulty, 800);
  assert.equal(nc.deferred, 0, '牛客不再有 deferred 的「仅缺原生值」行（本地推导 + 上游查证覆盖）');
  assert.equal(nc.nativeFilled, 1, '上游补上的那一道');
  assert.ok(
    urls.some((u) => u.includes('keyword=200')),
    `小规模目标走逐题 keyword 搜索而不是白扫整表：${urls.join(' ')}`,
  );
  assert.ok(
    !urls.some((u) => u.includes('queryType=all')),
    '逐题模式下不得再翻整表（整表是几百页的固定代价，且降序上限内到不了老题号）',
  );
});

test('回填：牛客修正旧钳位留下的过时难度值（700 → 800），并计入 repaired', async () => {
  // 老库常见：旧版本把低于 CF 下限的原生分直接当难度写库（700），当前标尺应钳到 800
  insertProblem('nowcoder', '249983', '小红的权值', 700, ['dp'], { source: 'sync' });
  const seen: string[] = [];
  const fetchFn = router({
    'acm/problem/list': (url) => {
      seen.push(new URL(url).searchParams.get('keyword') ?? new URL(url).searchParams.get('page') ?? '');
      return ncBankPage([{ id: '249983', title: '小红的权值', diff: '700' }]);
    },
  });
  const results = await backfillDifficulties(db, fetchFn);
  const nc = results.find((r) => r.platform === 'nowcoder')!;
  const row = db.prepare("SELECT difficulty, native_difficulty FROM problems WHERE problem_key='249983'").get() as any;
  assert.equal(row.difficulty, 800, '过时难度值被上游值修正');
  assert.equal(row.native_difficulty, '700', '原生分原文照落库（钳位前的站点值）');
  assert.equal(nc.repaired, 1, '难度值被修正计入 repaired');
  assert.equal(nc.filled, 0, '难度并非从无到有 → 不计入 filled');
  assert.match(
    nc.details.find((d) => d.problemKey === '249983')!.note ?? '',
    /修正难度 700→800/,
    'details 明确给出难度值修正',
  );
  // 1 道题只需 1 次请求：逐题搜索不会为一道题翻整表
  assert.deepEqual(seen, ['249983']);
});

test('回填：牛客目标数超过整表页数上限时才走整表扫描（逐题此时反而更贵）', async () => {
  // 阈值见 NOWCODER_PROBLEM_SEARCH_MAX：目标数 ≤ 整表页数上限时逐题（1 请求 1 题）更便宜，
  // 上千时整表一次扫描覆盖全部（本机实测旧库 1082 行「仅缺原生值」）。
  for (let i = 0; i < 201; i += 1) insertProblem('nowcoder', String(400000 - i), `T${i}`, null, []);
  const urls: string[] = [];
  const fetchFn = router({
    'acm/problem/list': (url) => {
      urls.push(url);
      // 整表：第 1 页就把 201 道目标全给出 → wantKeys 早停应当一页收工
      return ncBankPage(
        Array.from({ length: 201 }, (_, i) => ({
          id: String(400000 - i),
          title: `T${i}`,
          diff: '1500',
          tags: ['贪心'],
        })),
      );
    },
  });
  const results = await backfillDifficulties(db, fetchFn);
  const nc = results.find((r) => r.platform === 'nowcoder')!;
  assert.equal(nc.filled, 201);
  assert.ok(urls.every((u) => u.includes('queryType=all')), '大批量目标走整表扫描，不逐题打上游');
  assert.equal(urls.length, 1, '目标一页就齐 → 早停，不继续翻页');
});

test('回填：牛客历史键 NC20000 归一成站点 id 再查，写库仍按库内原键', async () => {
  // 同步链路曾把题号落成展示形态（NC20000，url 仍是 /acm/problem/20000）；上游两个入口
  // 都只认数字 id → 不归一这批行每轮都记「上游未命中」，永远补不上
  insertProblem('nowcoder', 'NC20000', '旧键题', null, []);
  const urls: string[] = [];
  const fetchFn = router({
    'acm/problem/list': (url) => {
      urls.push(url);
      return ncBankPage([{ id: '20000', title: '旧键题', diff: '1200', tags: ['模拟'] }]);
    },
  });
  const results = await backfillDifficulties(db, fetchFn);
  const nc = results.find((r) => r.platform === 'nowcoder')!;
  assert.equal(nc.filled, 1);
  assert.equal(nc.failed, 0, '归一后必须命中，不得再记上游未命中');
  assert.ok(urls.some((u) => u.includes('keyword=20000')), `应按数字 id 查询：${urls.join(' ')}`);
  const row = db.prepare("SELECT difficulty, tags FROM problems WHERE problem_key='NC20000'").get() as any;
  assert.equal(row.difficulty, 1200);
  assert.deepEqual(JSON.parse(row.tags), ['模拟']);
});

// ---------- 全平台元数据回填 ----------

test('回填：codeforces 整表一次补齐难度/原生/标签，并计入 nativeFilled', async () => {
  const calls: string[] = [];
  // 无难度的题 + 有难度无原生的题（两条都要走 CF 整表）
  insertProblem('codeforces', '1001A', 'Theatre Square', null, []);
  insertProblem('codeforces', '1001B', 'B', 1200, [], { scale: null });
  // 过时难度（旧映射留下的 900，来源 sync）→ 回填按上游值修正
  insertProblem('codeforces', '1001C', 'C', 900, ['dp'], { scale: null });
  // 用户手动标定的难度（manual）→ 回填绝不覆盖
  insertProblem('codeforces', '1001D', 'D', 2500, ['dp'], { source: 'manual' });
  const fetchFn = router({
    'problemset.problems': (url) => {
      calls.push(url);
      return {
        status: 'OK',
        result: {
          problems: [
            { contestId: 1001, index: 'A', name: 'Theatre Square', rating: 1000, tags: ['math'] },
            { contestId: 1001, index: 'B', name: 'B', rating: 1200, tags: ['dp'] },
            { contestId: 1001, index: 'C', name: 'C', rating: 1500, tags: ['greedy'] },
            { contestId: 1001, index: 'D', name: 'D', rating: 800, tags: ['greedy'] },
          ],
        },
      };
    },
  });
  const results = await backfillDifficulties(db, fetchFn);
  const cf = results.find((r) => r.platform === 'codeforces')!;
  assert.equal(cf.scanned, 4);
  assert.equal(cf.filled, 1); // 只有 1001A 原本难度为空
  assert.equal(cf.nativeFilled, 3); // A/B/C 的原生难度由 NULL 补上（D 为 manual → 三元组整体不动）
  assert.equal(calls.length, 1); // 整表只拉一次（不是逐题）
  const a = db.prepare("SELECT difficulty, native_difficulty, difficulty_scale, difficulty_source, tags FROM problems WHERE problem_key='1001A'").get() as any;
  assert.equal(a.difficulty, 1000);
  assert.equal(a.native_difficulty, '1000');
  assert.equal(a.difficulty_scale, 'cf-rating');
  assert.equal(a.difficulty_source, 'backfill');
  assert.deepEqual(JSON.parse(a.tags), ['数学（综合）']); // math → 数学（综合）（写入即净化）
  const b = db.prepare("SELECT difficulty, native_difficulty, tags FROM problems WHERE problem_key='1001B'").get() as any;
  assert.equal(b.difficulty, 1200); // 已有难度与上游一致 → 值不变
  assert.equal(b.native_difficulty, '1200');
  assert.deepEqual(JSON.parse(b.tags), ['动态规划']);
  const c = db.prepare("SELECT difficulty, difficulty_source FROM problems WHERE problem_key='1001C'").get() as any;
  assert.equal(c.difficulty, 1500); // sync 来源的过时值被回填修正
  assert.equal(c.difficulty_source, 'backfill');
  const d = db.prepare("SELECT difficulty, difficulty_source FROM problems WHERE problem_key='1001D'").get() as any;
  assert.equal(d.difficulty, 2500); // manual(4) 高于 backfill(3) → 不被覆盖
  assert.equal(d.difficulty_source, 'manual');
});

test('回填：leetcode 走 problemsetQuestionList 分页扫描（一次扫描覆盖全库）', async () => {
  insertProblem('leetcode', 'two-sum', '两数之和', null, []);
  insertProblem('leetcode', 'n-queens', 'N 皇后', null, []);
  const bodies: string[] = [];
  const fetchFn: typeof fetch = async (_input, init) => {
    bodies.push(String(init?.body ?? ''));
    return new Response(
      JSON.stringify({
        data: {
          problemsetQuestionList: {
            total: 2,
            questions: [
              { frontendQuestionId: '1', title: 'Two Sum', titleCn: '两数之和', titleSlug: 'two-sum', difficulty: 'Easy', paidOnly: false, topicTags: [{ name: 'Array', nameTranslated: '数组' }] },
              { frontendQuestionId: '51', title: 'N-Queens', titleCn: 'N 皇后', titleSlug: 'n-queens', difficulty: 'Hard', paidOnly: false, topicTags: [{ name: 'Backtracking', nameTranslated: '回溯' }] },
            ],
          },
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const results = await backfillDifficulties(db, fetchFn);
  const lc = results.find((r) => r.platform === 'leetcode')!;
  assert.equal(lc.scanned, 2);
  assert.equal(lc.filled, 2);
  assert.equal(lc.nativeFilled, 2);
  assert.ok(bodies[0].includes('problemsetQuestionList'), '力扣回填必须走 problemsetQuestionList 分页扫描');
  assert.ok(!bodies.some((b) => b.includes('question(')), '不得逐题 question(titleSlug) 查询');
  const row = db.prepare("SELECT difficulty, native_difficulty, difficulty_scale, tags FROM problems WHERE problem_key='n-queens'").get() as any;
  assert.equal(row.difficulty, 2100); // Hard → 2100
  assert.equal(row.native_difficulty, 'Hard'); // 原生原文（首字母大写形态）
  assert.equal(row.difficulty_scale, 'leetcode-tier');
  assert.deepEqual(JSON.parse(row.tags), ['DFS 与回溯']); // 中文标签优先（回溯 → 规范名 DFS 与回溯）
});

test('回填：代码源走题库整表分页扫描（/p?page=N），难度按 Hydro 算法复算', async () => {
  insertProblem('daimayuan', '1', '[R1A]最大奇数', null, []);
  const seenPages: string[] = [];
  const fetchFn = router({
    'bs.daimayuan.top/p?page': (url) => {
      const page = new URL(url).searchParams.get('page');
      seenPages.push(page ?? '');
      if (page !== '1') return { pcount: 1, ppcount: 1, pdocs: [] };
      return {
        pcount: 1,
        ppcount: 1,
        pdocs: [{ docId: 1, title: '[R1A]最大奇数', tag: ['模拟'], nSubmit: 2136, nAccept: 947, difficulty: 0 }],
      };
    },
  });
  const results = await backfillDifficulties(db, fetchFn);
  const dmy = results.find((r) => r.platform === 'daimayuan')!;
  assert.equal(dmy.scanned, 1);
  assert.equal(dmy.filled, 1);
  assert.equal(dmy.nativeFilled, 1);
  const row = db.prepare("SELECT difficulty, native_difficulty, difficulty_scale, tags FROM problems WHERE problem_key='1'").get() as any;
  assert.equal(row.difficulty, 1200); // 算法复算 4 档 → CF 1200
  assert.equal(row.native_difficulty, '4');
  assert.equal(row.difficulty_scale, 'hydro-1-10');
  assert.deepEqual(JSON.parse(row.tags), ['模拟']);
  assert.deepEqual(seenPages, ['1'], '目标题已齐 → wantKeys 早停，不继续翻页');
});

test('回填：代码源整表扫描修正旧映射留下的过时难度值（2500 → 2200），并计入 repaired', async () => {
  // 本机实测 459 行里 411 行的难度与上游不一致（旧版复算/映射留下的值）
  const seenPages: string[] = [];
  const fetchFn = router({
    'bs.daimayuan.top/p?page': (url) => {
      seenPages.push(new URL(url).searchParams.get('page') ?? '');
      if (seenPages.length > 1) return { pcount: 1, ppcount: 1, pdocs: [] };
      return {
        pcount: 1,
        ppcount: 1,
        // 站点手工档位 9 档 → CF 2200；库内过时值 2500
        pdocs: [{ docId: 101, title: '旧值题', tag: [], nSubmit: 10, nAccept: 10, difficulty: 9 }],
      };
    },
  });
  insertProblem('daimayuan', '101', '旧值题', 2500, ['dp'], { source: 'sync' });
  const results = await backfillDifficulties(db, fetchFn);
  const dmy = results.find((r) => r.platform === 'daimayuan')!;
  const row = db.prepare("SELECT difficulty, native_difficulty FROM problems WHERE problem_key='101'").get() as any;
  assert.equal(row.difficulty, 2200, '过时难度值被上游值修正');
  assert.equal(row.native_difficulty, '9');
  assert.equal(dmy.filled, 0);
  assert.equal(dmy.repaired, 1);
  assert.deepEqual(seenPages, ['1']);
});

test('回填：计蒜客题库批量一次扫描（problemTags 提供难度与知识点）', async () => {
  insertProblem('jisuanke', 'T1001', '计算A+B', null, []);
  const seenPages: string[] = [];
  const fetchFn = router({
    'jisuanke.com/api/problems': (url) => {
      const page = new URL(url).searchParams.get('page');
      seenPages.push(page ?? '');
      if (page !== '1') return { total: 2, problems: [] };
      return {
        total: 2,
        problems: [
          {
            problemId: 34486,
            problemIdentifier: 'T1001',
            title: '计算A+B',
            difficultyType: 'level1',
            problemTags: [
              { tagName: '入门', type: 'difficulty' },
              { tagName: '输入和输出', type: 'knowledge' },
            ],
          },
        ],
      };
    },
  });
  const results = await backfillDifficulties(db, fetchFn);
  const jsk = results.find((r) => r.platform === 'jisuanke')!;
  assert.equal(jsk.scanned, 1);
  assert.equal(jsk.filled, 1);
  assert.equal(jsk.nativeFilled, 1);
  const row = db.prepare("SELECT difficulty, native_difficulty, difficulty_scale, tags FROM problems WHERE problem_key='T1001'").get() as any;
  assert.equal(row.difficulty, 800);
  assert.equal(row.native_difficulty, 'level1');
  assert.equal(row.difficulty_scale, 'jisuanke-level-8');
  assert.deepEqual(JSON.parse(row.tags), ['输入和输出']); // 只取 knowledge 类标签
  assert.deepEqual(seenPages, ['1']); // 目标题已找到 → 批量扫描提前结束
});

test('回填：atcoder 用 kenkoooo 整表，θ 走统一分段映射', async () => {
  insertProblem('atcoder', 'abc321_a', 'A - 321-like Checker', null, []);
  const fetchFn = router({
    'resources/problems.json': () => [{ id: 'abc321_a', contest_id: 'abc321', title: 'A - 321-like Checker' }],
    'resources/problem-models.json': () => ({ abc321_a: { difficulty: 125 } }),
  });
  const results = await backfillDifficulties(db, fetchFn);
  const at = results.find((r) => r.platform === 'atcoder')!;
  assert.equal(at.scanned, 1);
  assert.equal(at.filled, 1);
  const row = db.prepare("SELECT difficulty, native_difficulty, difficulty_scale FROM problems WHERE problem_key='abc321_a'").get() as any;
  assert.equal(row.difficulty, 922); // θ=125 由低段斜率映射（不再硬钳 800）
  assert.equal(row.native_difficulty, '125');
  assert.equal(row.difficulty_scale, 'atcoder-kenkoooo-irt');
});

test('回填：上游无难度的题记 missing，且不写 difficulty_source', async () => {
  insertProblem('luogu', 'P9998', '无评定题', null, [], { source: 'sync' });
  const fetchFn = router({
    'problem/P9998': () => ({ data: { problem: { pid: 'P9998', name: '无评定题', difficulty: 0, tags: [] } } }),
  });
  const results = await backfillDifficulties(db, fetchFn);
  const lg = results.find((r) => r.platform === 'luogu')!;
  assert.equal(lg.filled, 0);
  assert.equal(lg.missing, 1);
  const row = db.prepare("SELECT difficulty, native_difficulty, difficulty_source FROM problems WHERE problem_key='P9998'").get() as any;
  assert.equal(row.difficulty, null);
  assert.equal(row.native_difficulty, '0'); // 洛谷 0 = 暂无评定：原生原文照落库（如实记录上游状态）
  // 注意：落了原生原文并不会让该题退出回填目标 —— 目标选择还看 difficulty IS NULL，
  // 所以永久未评级的题每次回填仍会被重新查询（本次运行上限 capped 之前，这是已知代价）
  assert.equal(row.difficulty_source, 'sync'); // 难度未变 → 来源不被改写
});

// ---------- 牛客搜索行解析 ----------

const NC_ROW_HTML = `
<tr data-problemId="16640">
  <td><a href="/acm/problem/16640">NC16640</a></td>
  <td class="fn-right" colspan="2">
    <a href="/acm/problem/16640" target="_blank" class="title">[NOIP2007]纪念品分组</a>
    <a href="javascript:void(0);" class="tag-label js-tag" data-id="1">构造</a>
    <a href="javascript:void(0);" class="tag-label js-tag" data-id="2">贪心</a>
  </td>
  <td> 1500 </td><td>100</td>
  <td><a href="javascript:void(0);" data-id="16640" class="js-collect-question"></a></td>
</tr>`;

test('parseNcSearchRow: separates title/tags/difficulty', () => {
  const info = parseNcSearchRow(NC_ROW_HTML, '16640');
  assert.ok(info);
  assert.equal(info!.difficulty, 1500); // 站点难度列的真实值（紧随标题单元格）
  assert.equal(info!.nativeDifficulty, '1500');
  assert.equal(info!.title, '[NOIP2007]纪念品分组');
  assert.deepEqual(info!.tags, ['构造', '贪心']);
});

test('parseNcSearchRow: no hit returns null; no-difficulty row returns null difficulty', () => {
  assert.equal(parseNcSearchRow('<html></html>', '99999'), null);
  const noDiff = NC_ROW_HTML.replace('<td> 1500 </td>', '<td> </td>');
  const info = parseNcSearchRow(noDiff, '16640');
  assert.ok(info);
  assert.equal(info!.difficulty, null);
});

test('parseNcSearchRow: 非整百分值的真实难度被采纳，越界/非数字仍未知（两个读取方共用同一校验器）', () => {
  // 2026-09-27 逐题实测：老题真实难度存在非整百分值（NC16640=1049、NC22014=623、NC24739=972）。
  // 旧校验器要求「100 的倍数」把这些真值判成未知；现改为值域校验 + 结构化防串列。
  const accepted = parseNcSearchRow(NC_ROW_HTML.replace('<td> 1500 </td>', '<td> 1049 </td>'), '16640');
  assert.ok(accepted);
  assert.equal(accepted!.difficulty, 1049);
  assert.equal(accepted!.nativeDifficulty, '1049');
  for (const diff of ['100', '5000', 'abc']) {
    const info = parseNcSearchRow(NC_ROW_HTML.replace('<td> 1500 </td>', `<td> ${diff} </td>`), '16640');
    assert.ok(info);
    assert.equal(info!.difficulty, null, `难度分 ${diff} 应为未知`);
    assert.equal(info!.nativeDifficulty, null);
  }
});

test('parseNcSearchRow: 与题库路径共用同一套「标题锚点 + 后一格」定位规则（列数变动不改变结论）', () => {
  // 真实页面形态：标题单元格带 colspan="2"，行内 td 数与列数并不对应；
  // 某些行还会多出一列（勾选框/序号），此时任何按列下标硬取（旧实现取 tds[2]）的读取方
  // 都会取到标题单元格 → 同一行对回填路径「未知」、对题库路径 1500，而 backfill(3) 优先级更高。
  const shifted = `<tr data-problemId="16640">
    <td class="text-center"><input type="checkbox"/></td>
    <td><a href="/acm/problem/16640">NC16640</a></td>
    <td class="fn-right" colspan="2"><a class="title" href="/acm/problem/16640">纪念品分组</a></td>
    <td> 1500 </td><td>1049</td>
    <td><a href="javascript:void(0);" data-id="16640" class="js-collect-question"></a></td>
  </tr>`;
  const info = parseNcSearchRow(shifted, '16640');
  assert.ok(info);
  assert.equal(info!.difficulty, 1500); // 难度恒紧随标题单元格
  assert.equal(info!.nativeDifficulty, '1500');
  assert.equal(info!.title, '纪念品分组');
  const rows = parseNcBankRows(shifted);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].difficulty, 1500); // 题库路径对同一行给出同一结论
  assert.equal(rows[0].nativeScore, 1500);
});

test('parseNcSearchRow: 难度单元格为空时取未知，不得顺延到相邻的通过数（不得臆造难度）', () => {
  // 通过数恰为难度域内的整数（1500）：若向后扫描找数字，就会把通过数当成难度，
  // 并以 backfill(3) 覆盖 bank(1)/sync(2) 已落定的正确难度。
  const html = `<tr data-problemId="50039">
    <td><a href="/acm/problem/50039">NC50039</a></td>
    <td class="fn-right" colspan="2"><a class="title" href="/acm/problem/50039">kotori和气球</a></td>
    <td> </td><td>1500</td>
    <td><a href="javascript:void(0);" data-id="50039" class="js-collect-question"></a></td>
  </tr>`;
  const info = parseNcSearchRow(html, '50039');
  assert.ok(info);
  assert.equal(info!.difficulty, null);
  assert.equal(info!.nativeDifficulty, null);
  assert.equal(parseNcBankRows(html)[0].difficulty, null); // 两个读取方一致为「未知」
  assert.equal(parseNcBankRows(html)[0].nativeScore, null);
});

// ---------- 标题清洗 ----------

test('cleanNcTitle: strips tag residue from polluted title', () => {
  assert.equal(cleanNcTitle('小红的好数组\n              暴力'), '小红的好数组');
  assert.equal(cleanNcTitle('正常标题'), '正常标题');
});

// ---------- 回填服务（牛客） ----------

function insertProblem(
  platform: string,
  key: string,
  title: string,
  difficulty: number | null,
  tags: string[],
  extra: { native?: string | null; scale?: string | null; source?: string | null } = {},
): void {
  db.prepare(
    'INSERT INTO problems (platform, problem_key, title, difficulty, url, tags, native_difficulty, difficulty_scale, difficulty_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    platform,
    key,
    title,
    difficulty,
    `https://x/${key}`,
    JSON.stringify(tags),
    extra.native ?? null,
    extra.scale ?? null,
    extra.source ?? null,
  );
}

/**
 * 牛客**题库列表页**（整表扫描路径）单页 fixture：多行拼在一个 <table> 里。
 * 行结构就是真实页面形态：标题与算法标签同处一个 `colspan="2"` 单元格，难度是**紧随其后**的那一格，
 * 末格恒为操作列（收藏/加入题单，类名 js-collect-question）—— 解析层据此做列结构校验。
 * fixture 必须带上 colspan 与操作列，否则「按列下标硬取」与「标题锚点 + 后一格」两种规则在测试里看不出差别。
 */
function ncBankPage(rows: Array<{ id: string; title: string; diff: string; tags?: string[] }>): string {
  const trs = rows
    .map((r) => {
      const tagLinks = (r.tags ?? [])
        .map((t) => `<a href="javascript:void(0);" class="tag-label js-tag">${t}</a>`)
        .join('');
      return `<tr data-problemId="${r.id}">
      <td><a href="/acm/problem/${r.id}">NC${r.id}</a></td>
      <td class="fn-right" colspan="2"><a href="/acm/problem/${r.id}" class="title">${r.title}</a>${tagLinks}</td>
      <td>${r.diff}</td><td>100</td>
      <td><a href="javascript:void(0);" data-id="${r.id}" class="js-collect-question"></a></td>
    </tr>`;
    })
    .join('');
  return `<table>${trs}</table>`;
}

test('backfill: fills nowcoder difficulty + repairs polluted title/empty tags', async () => {
  insertProblem('nowcoder', '16640', '[NOIP2007]纪念品分组\n     构造', null, []);
  insertProblem('nowcoder', '50039', 'kotori和气球', null, []);
  // 已有难度但标题污染 → 参与修复
  insertProblem('nowcoder', '280771', '小红的好数组\n     暴力', 700, []);
  // 健康题：难度 + 原生值 + 标签齐备 → 不参与
  insertProblem('nowcoder', '321126', '小红的权值', 700, ['dp'], { native: '700', scale: 'nowcoder-score' });
  // CF：全平台回填后同为候选（本用例未 mock CF 接口 → 拉取失败，不得写坏已有数据）
  insertProblem('codeforces', '1662A', 'A', null, []);

  const fetchFn = router({
    // 整表扫描：一页里同时给出三道题（题库页与搜索结果页共用同一套行结构）
    'acm/problem/list': () =>
      ncBankPage([
        { id: '16640', title: '纪念品分组', diff: '1500', tags: ['构造', '排序', '贪心'] },
        { id: '50039', title: 'kotori和气球', diff: '800', tags: ['数学'] },
        { id: '280771', title: '小红的好数组', diff: '700', tags: ['暴力'] },
      ]),
  });
  const results = await backfillDifficulties(db, fetchFn);
  const nc = results.find((r) => r.platform === 'nowcoder')!;
  assert.equal(nc.scanned, 3);
  assert.equal(nc.filled, 2); // 16640 / 50039
  assert.equal(nc.repaired, 1); // 280771：难度已有 700、上游同为 700 → 只修标题/补标签
  assert.equal(nc.missing, 0);
  assert.equal(nc.failed, 0);
  assert.equal(nc.deferred, 0); // 牛客已不再 defer「仅缺原生值」的行（本地推导 + 上游查证覆盖）

  const row = db.prepare("SELECT difficulty, title, tags FROM problems WHERE platform='nowcoder' AND problem_key='16640'").get() as any;
  assert.equal(row.difficulty, 1500);
  assert.equal(row.title, '纪念品分组');
  assert.deepEqual(JSON.parse(row.tags), ['构造', '排序', '贪心']);
  // CF 不动
  const cf = db.prepare("SELECT difficulty FROM problems WHERE platform='codeforces' AND problem_key='1662A'").get() as any;
  assert.equal(cf.difficulty, null);
});

test('backfill: keeps existing difficulty on repair, records official-missing', async () => {
  // 已有难度 700（manual 手动标定）、标题污染；上游返回 700（回填不得覆盖 manual 值）
  insertProblem('nowcoder', '280771', '小红的好数组\n     暴力', 700, [], { source: 'manual' });
  // 未知难度；上游无难度分
  insertProblem('nowcoder', '20319', '红黑树', null, []);
  const fetchFn = router({
    'acm/problem/list': () =>
      ncBankPage([
        { id: '280771', title: '小红的好数组', diff: '700', tags: ['暴力'] },
        { id: '20319', title: '红黑树', diff: '', tags: ['树形dp'] },
      ]),
  });
  const results = await backfillDifficulties(db, fetchFn);
  const nc = results.find((r) => r.platform === 'nowcoder')!;
  assert.equal(nc.filled, 0);
  assert.equal(nc.repaired, 1);
  assert.equal(nc.missing, 1);
  assert.equal(nc.nativeFilled, 0); // 280771 是 manual：难度三元组整体不动（原生值也不写）
  const row = db.prepare("SELECT difficulty, difficulty_source FROM problems WHERE problem_key='280771'").get() as any;
  assert.equal(row.difficulty, 700); // manual(4) > backfill(3)：难度与来源都不动
  assert.equal(row.difficulty_source, 'manual');
  // 官方无分但标签可用：元信息仍更新
  const m = db.prepare("SELECT difficulty, tags FROM problems WHERE problem_key='20319'").get() as any;
  assert.equal(m.difficulty, null);
  assert.deepEqual(JSON.parse(m.tags), ['树形dp']);
});

test('backfill: 牛客上游返回空页/结构变化时，目标如实记为 failed 且不写坏数据', async () => {
  // 牛客两条链路都可能整体拿不到数据（逐题：搜不到行；整表：页结构变化 → 表为空）。
  // 无论哪条，目标都统一记 failed（逾期重试即可）：不得凭空写难度，也不得写「上游没有」的负缓存
  // —— 分页没翻到 ≠ 上游没有（见 ABSENCE_IS_DEFINITIVE）。
  for (let i = 0; i < 3; i += 1) insertProblem('nowcoder', String(90000 + i), `T${i}`, null, []);
  const fetchFn = router({
    'acm/problem/list': () => '<html>empty</html>',
  });
  const results = await backfillDifficulties(db, fetchFn);
  const nc = results.find((r) => r.platform === 'nowcoder')!;
  assert.equal(nc.failed, 3);
  assert.equal(nc.filled, 0);
  const untouched = db.prepare("SELECT COUNT(*) AS c FROM problems WHERE platform='nowcoder' AND difficulty IS NOT NULL").get() as any;
  assert.equal(untouched.c, 0, '不得凭空写入难度');
  assert.deepEqual(
    pickBackfillTargets(db).filter((t) => t.platform === 'nowcoder').map((t) => t.problemKey).sort(),
    ['90000', '90001', '90002'],
    '失败不是定论 → 下一轮仍是目标',
  );
});

// ---------- 回填服务（洛谷） ----------

function luoguProblemJson(pid: string, difficulty: number, title: string, tags: number[] | string[]): unknown {
  // 新版 Lentille 结构：{ data: { problem: { name, tags: id[] } } }；tags 需经字典转换
  return { data: { problem: { pid, name: title, difficulty, tags } } };
}

test('backfill: fills luogu difficulty via single-problem API', async () => {
  insertProblem('luogu', 'P1001', 'A+B', null, ['入门', '模拟']);
  const fetchFn = router({
    '_lfe/tags': () => ({ tags: [{ id: 1, name: '入门' }, { id: 108, name: '模拟' }] }),
    'problem/P1001': () => luoguProblemJson('P1001', 1, 'A+B Problem', [1, 108]),
  });
  const results = await backfillDifficulties(db, fetchFn);
  const lg = results.find((r) => r.platform === 'luogu')!;
  assert.equal(lg.scanned, 1);
  assert.equal(lg.filled, 1);
  const row = db.prepare("SELECT difficulty FROM problems WHERE problem_key='P1001'").get() as any;
  assert.equal(row.difficulty, 800); // 洛谷难度 1（入门）→ CF 800（统一实测表：1 → 800）
});

test('backfill: luogu tag dict failure degrades (difficulty still filled)', async () => {
  insertProblem('luogu', 'P1002', 'X', null, []);
  const fetchFn = router({
    '_lfe/tags': () => ({ status: 403, body: '' }),
    'problem/P1002': () => luoguProblemJson('P1002', 3, 'X', [5, 9]),
  });
  const results = await backfillDifficulties(db, fetchFn);
  const lg = results.find((r) => r.platform === 'luogu')!;
  assert.equal(lg.filled, 1);
  const row = db.prepare("SELECT difficulty FROM problems WHERE problem_key='P1002'").get() as any;
  assert.equal(row.difficulty, 1500);
});

test('backfill: 洛谷连续失败达阈值即熔断（与牛客同一套风控中止语义）', async () => {
  for (let i = 0; i < 10; i += 1) insertProblem('luogu', `P90${i}`, `T${i}`, null, []);
  let requests = 0;
  const fetchFn = router({
    // 逐题详情全部失败（HTTP 500 = 风控/上游异常）：洛谷是逐题型平台，一次点击可能上千请求，必须熔断
    'luogu.com.cn/problem': () => {
      requests += 1;
      return { status: 500, body: '' };
    },
    '_lfe/tags': () => ({ tags: [] }),
  });
  const results = await backfillDifficulties(db, fetchFn);
  const lg = results.find((r) => r.platform === 'luogu')!;
  assert.equal(lg.failed, 10); // 全部计入失败（含熔断后跳过的题）
  assert.equal(requests, 8); // 只发出 8 个请求（= failLimit）：第 9 题起判定风控并中止
  assert.ok(lg.details.some((d) => d.note?.includes('风控')), '中止的题需带风控说明');
});

test('backfill: luogu unrated difficulty (0) recorded as missing', async () => {
  insertProblem('luogu', 'P9999', 'X', null, []);
  const fetchFn = router({
    'problem/P9999': () => luoguProblemJson('P9999', 0, 'X', []),
  });
  const results = await backfillDifficulties(db, fetchFn);
  const lg = results.find((r) => r.platform === 'luogu')!;
  assert.equal(lg.filled, 0);
  assert.equal(lg.missing, 1);
});

test('回填：一次运行写入超过一个批次（分批提交，行数与结果不得因批次边界丢失）', async () => {
  // 整表类平台一轮要写上万行；逐行自动提交会把一次回填拖到近十分钟，故按批提交（WRITE_BATCH=100）。
  // 本用例写 250 行（3 批：100 / 100 / 50）覆盖「批次满即提交」与「收尾提交」两个分支。
  const COUNT = 250;
  const rows: Array<{ id: string; title: string; diff: string }> = [];
  for (let i = 0; i < COUNT; i += 1) {
    const id = String(700000 + i);
    insertProblem('nowcoder', id, `批量题${i}`, null, []);
    rows.push({ id, title: `批量题${i}`, diff: '1200' });
  }
  const fetchFn = router({
    'acm/problem/list': (url) =>
      new URL(url).searchParams.get('page') === '1' ? ncBankPage(rows) : ncBankPage([]),
  });
  const results = await backfillDifficulties(db, fetchFn);
  const nc = results.find((r) => r.platform === 'nowcoder')!;
  assert.equal(nc.scanned, COUNT);
  assert.equal(nc.filled, COUNT);
  assert.equal(nc.failed, 0);
  const written = db
    .prepare("SELECT COUNT(*) AS c FROM problems WHERE platform='nowcoder' AND difficulty=1200 AND native_difficulty='1200'")
    .get() as any;
  assert.equal(written.c, COUNT, '跨批次提交后所有行都必须落库');
});

test('回填：单平台单次运行题数上限（capped 如实回传，未处理的题留作下次目标）', async () => {
  // 上限存在的意义：一次点击的耗时必须有上界（逐题平台＝上限 × delayMs）。
  // 这里用整表平台 + 显式调低上限来验证截断语义（整表平台 delayMs=0，测试无需真实等待）。
  insertProblem('codeforces', '1001A', 'A', null, []);
  insertProblem('codeforces', '1001B', 'B', null, []);
  insertProblem('codeforces', '1001C', 'C', null, []);
  const fetchFn = router({
    'problemset.problems': () => ({
      status: 'OK',
      result: {
        problems: [
          { contestId: 1001, index: 'A', name: 'A', rating: 1000, tags: [] },
          { contestId: 1001, index: 'B', name: 'B', rating: 1200, tags: [] },
          { contestId: 1001, index: 'C', name: 'C', rating: 1400, tags: [] },
        ],
      },
    }),
  });
  const results = await backfillDifficulties(db, fetchFn, { maxTargetsPerPlatform: 2 });
  const cf = results.find((r) => r.platform === 'codeforces')!;
  assert.equal(cf.scanned, 2); // 目标按题号升序，只处理前 2 题
  assert.equal(cf.filled, 2);
  assert.equal(cf.capped, 1); // 剩余题数如实回传（前端据此提示「再点一次继续」）
  const done = db.prepare("SELECT difficulty FROM problems WHERE problem_key='1001A'").get() as any;
  assert.equal(done.difficulty, 1000);
  const left = db.prepare("SELECT difficulty FROM problems WHERE problem_key='1001C'").get() as any;
  assert.equal(left.difficulty, null); // 未处理的题保持原样 → 仍是下次运行的目标

  // 未设上限（默认 PLATFORM_LIMITS）时整表平台一次把剩余目标补完
  const again = await backfillDifficulties(db, fetchFn);
  const cf2 = again.find((r) => r.platform === 'codeforces')!;
  assert.equal(cf2.capped, 0);
  const filled = db.prepare("SELECT difficulty FROM problems WHERE problem_key='1001C'").get() as any;
  assert.equal(filled.difficulty, 1400);
});

test('回填：未登记的平台串不会让整轮回填抛错（限额回落默认值，其他平台照常出结果）', async () => {
  // platforms 表可被未来版本/迁移写入本代码未登记的平台（PLATFORM_LIMITS 查不到）：
  // 旧实现直接读 PLATFORM_LIMITS[platform].failLimit → 抛 TypeError → 整轮 502，
  // 所有平台的回填结果一起丢掉。
  db.prepare("INSERT INTO platforms (id, name) VALUES ('weird-oj', 'Weird OJ')").run();
  db.prepare(
    `INSERT INTO problems (platform, problem_key, title, difficulty, url, tags)
     VALUES ('weird-oj', 'X1', '未知平台题', NULL, NULL, '[]')`,
  ).run();
  insertProblem('codeforces', '1001A', 'A', null, []);
  const fetchFn = router({
    'problemset.problems': () => ({
      status: 'OK',
      result: { problems: [{ contestId: 1001, index: 'A', name: 'A', rating: 1000, tags: [] }] },
    }),
  });
  const results = await backfillDifficulties(db, fetchFn);
  const weird = results.find((r) => r.platform === 'weird-oj')!;
  assert.equal(weird.scanned, 1);
  assert.equal(weird.failed, 1); // 无元数据来源 → 记单题失败（不抛错、不中断）
  assert.equal(weird.capped, 0);
  const cf = results.find((r) => r.platform === 'codeforces')!;
  assert.equal(cf.filled, 1); // 其他平台照常补完
  const row = db.prepare("SELECT difficulty FROM problems WHERE problem_key='1001A'").get() as any;
  assert.equal(row.difficulty, 1000);
});

test('backfill: no targets returns empty results without any fetch', async () => {
  let fetched = 0;
  const fetchFn = router({
    'acm/problem/list': () => { fetched += 1; return ''; },
    'luogu.com.cn/problem': () => { fetched += 1; return ''; },
  });
  // 完整题（难度 + 原生值 + 标签齐备）→ 不属于回填目标
  insertProblem('nowcoder', '1', 'ok', 800, ['dp'], { native: '800', scale: 'nowcoder-score' });
  insertProblem('luogu', 'P1000', 'ok', 1200, ['dp'], { native: '4', scale: 'luogu-2026-06' });
  const results = await backfillDifficulties(db, fetchFn);
  assert.equal(results.length, 0);
  assert.equal(fetched, 0);
});

test('回填：题目在回填途中被删除 → 记为跳过而非整轮 502', async () => {
  // before 快照按 problem_key 实时 .get()：详情请求返回后行已不存在（用户并发删除）时，
  // row.title 直接 TypeError，整个 backfillDifficulties reject → 其余平台结果全丢
  insertProblem('luogu', 'P7777', '将被删除', null, [], { source: 'sync' });
  const fetchFn = router({
    'problem/P7777': () => {
      db.prepare("DELETE FROM problems WHERE platform = 'luogu' AND problem_key = 'P7777'").run();
      return { data: { problem: { pid: 'P7777', name: '将被删除', difficulty: 3, tags: [] } } };
    },
  });
  const results = await backfillDifficulties(db, fetchFn); // 不得抛错
  const lg = results.find((r) => r.platform === 'luogu')!;
  assert.equal(lg.filled, 0);
  assert.equal(lg.failed, 0, '删除不是上游失败');
  assert.ok(
    lg.details.some((d) => d.problemKey === 'P7777' && d.action === 'skipped'),
    '应有一条 skipped（题目已被删除）明细',
  );
});

// ---------- 处理顺序与节奏（2026-09-27 用户反馈：跑完回填 QOJ 仍无难度标签） ----------

test('回填顺序：按实测成本升序 —— qoj/atcoder 先完成，牛客垫底', async () => {
  // 起因：默认按 platform 字母序处理 → qoj 排最后（第 8），而牛客整表扫描要 ~400s、洛谷逐题十几分钟。
  // 用户等到最后仍看不到 qoj 标签；中途放弃 / 开发期 `tsx watch` 因文件变更重启时，
  // 排在后面的平台一行都不会写（实测被打断的一轮只写完 atcoder + CF）。
  insertProblem('nowcoder', '90001', 'NC', null, []);
  insertProblem('luogu', 'P1001', 'LG', null, []);
  insertProblem('codeforces', '1001A', 'CF', null, []);
  insertProblem('atcoder', 'abc321_a', 'AT', null, []);
  insertProblem('qoj', '4071-20016', 'QOJ', null, []);
  // 全部上游 404 → 每平台都记 failed，但**处理顺序**仍如实反映在 results 里。
  // QOJ 比赛页走独立的 HTTP/1.1 传输层（生产用共享单例），单测必须注入 mock 以免真打 qoj.ac。
  const fetchFn = router({});
  const results = await backfillDifficulties(db, fetchFn, { qojTransport: fetchFn });
  assert.deepEqual(
    results.map((r) => r.platform),
    ['qoj', 'atcoder', 'codeforces', 'luogu', 'nowcoder'],
    '便宜的先做、长扫描垫底（见 difficultyBackfill.ts 的 PLATFORM_ORDER）',
  );
});

test('回填节奏：洛谷逐题间隔不得快于主机安全下限（防退回 0.3 秒/题连发）', async () => {
  // 适配器自带的 300ms/题 远快于 www.luogu.com.cn 的安全下限；一旦某条路径没挂全局节流层
  // （脚本 / 单测 / 未来重构遗漏），它就变成实际节奏 → 招风控。这里把下限钉成可断言的不变量。
  insertProblem('luogu', 'P1001', 'A+B', null, ['dp']);
  const fetchFn = router({
    '_lfe/tags': () => ({ tags: [] }),
    'problem/P1001': () => luoguProblemJson('P1001', 1, 'A+B', []),
  });
  const floor = liveHostIntervalTable()['www.luogu.com.cn'];
  const t0 = Date.now();
  await backfillDifficulties(db, fetchFn);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= floor, `逐题间隔 ${elapsed}ms 必须 ≥ 主机安全下限 ${floor}ms`);
});

test('回填节奏：牛客逐题搜索模式同样按 ac.nowcoder.com 的安全下限限速', async () => {
  // 整表模式下牛客不逐题发请求（页间限速在 fetchNowcoderBank），但**小规模目标**改走逐题搜索后
  // 每题是一个真实请求 → 兜底间隔必须跟着换到该主机的下限，否则退回 0.5s/题 的旧节奏（招风控）。
  insertProblem('nowcoder', '200001', 'A', null, []);
  insertProblem('nowcoder', '200002', 'B', null, []);
  const fetchFn = router({
    'acm/problem/list': () => ncBankPage([{ id: '200001', title: 'A', diff: '1200', tags: ['贪心'] }]),
  });
  const floor = liveHostIntervalTable()['ac.nowcoder.com'];
  const t0 = Date.now();
  await backfillDifficulties(db, fetchFn);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= floor, `逐题间隔 ${elapsed}ms 必须 ≥ 主机安全下限 ${floor}ms`);
});

// ---------- 负缓存：上游确认「给不出」的维度不再每轮重查 ----------

/** 读某行的负缓存两列 */
function gapOf(key: string): { gap_state: string | null; gap_checked_at: string | null } {
  return db
    .prepare('SELECT gap_state, gap_checked_at FROM problems WHERE problem_key = ?')
    .get(key) as { gap_state: string | null; gap_checked_at: string | null };
}

/** CF 整表 mock：problems 由用例给定，同时统计被调用次数 */
function cfRouter(problems: Array<Record<string, unknown>>): { fetchFn: typeof fetch; calls: () => number } {
  let n = 0;
  const fetchFn = router({
    'problemset.problems': () => {
      n += 1;
      return { status: 'OK', result: { problems } };
    },
  });
  return { fetchFn, calls: () => n };
}

test('负缓存：上游收录该题但无评级 → 记 difficulty 维度，下一轮不再拉表', async () => {
  insertProblem('codeforces', '1116Q', 'Q# 量子题', null, ['dp']);
  const { fetchFn, calls } = cfRouter([{ contestId: 1116, index: 'Q', name: 'Q#', tags: ['math'] }]); // 无 rating

  const first = await backfillDifficulties(db, fetchFn);
  assert.equal(first.find((r) => r.platform === 'codeforces')!.missing, 1);
  assert.equal(calls(), 1);
  const g = gapOf('1116Q');
  assert.equal(g.gap_state, 'difficulty');
  assert.ok(g.gap_checked_at, '写入查证时刻');

  // 第二轮：该行既不进目标、也不产生任何上游请求
  assert.deepEqual(pickBackfillTargets(db).filter((t) => t.platform === 'codeforces'), []);
  const second = await backfillDifficulties(db, fetchFn);
  const cf = second.find((r) => r.platform === 'codeforces')!;
  assert.equal(cf.scanned, 0, 'cached 行不计入 scanned');
  assert.equal(cf.cached, 1, '如实上报「因已确认上游无难度而跳过」的题数');
  assert.equal(calls(), 1, '命中负缓存后不应再拉整表');
});

test('负缓存：只记「上游给不出」的维度 —— 补齐难度后留 tags，上游有标签的行不留', async () => {
  insertProblem('codeforces', '1001A', 'A', 1000, [], { native: '1000', scale: 'cf-rating' }); // 缺标签
  insertProblem('codeforces', '1001B', 'B', null, ['dp'], { scale: 'cf-rating' }); // 缺难度+原生
  const { fetchFn } = cfRouter([
    { contestId: 1001, index: 'A', name: 'A', rating: 1000 }, // 上游也没有标签 → tags 维度成立
    { contestId: 1001, index: 'B', name: 'B', rating: 1200, tags: ['dp'] }, // 两项都有 → 不留缓存
  ]);
  await backfillDifficulties(db, fetchFn);
  assert.equal(gapOf('1001A').gap_state, 'tags');
  assert.equal(gapOf('1001B').gap_state, null);
  assert.notEqual(
    (db.prepare("SELECT tags FROM problems WHERE problem_key='1001B'").get() as any).tags,
    '[]',
    '上游给了标签 → 已补齐，不留缓存记录',
  );
});

test('负缓存：整表未命中只在「单次响应即完整题库」的平台作定论；逐题 404 不作定论', async () => {
  insertProblem('codeforces', '100001A', 'gym 题', null, ['dp']); // problemset.problems 完全不含 gym
  const { fetchFn, calls } = cfRouter([{ contestId: 1001, index: 'A', name: 'A', rating: 1000, tags: ['math'] }]);
  await backfillDifficulties(db, fetchFn);
  assert.equal(gapOf('100001A').gap_state, 'difficulty');
  assert.equal(calls(), 1);

  // 洛谷的单题 404 可能就是风控页/挑战页 → 不下定论，下一轮照常重查
  insertProblem('luogu', 'P1002', '洛谷题', null, ['dp']);
  const lg = await backfillDifficulties(db, router({ 'problemset.problems': () => ({ status: 'OK', result: { problems: [] } }) }));
  assert.equal(lg.find((r) => r.platform === 'luogu')!.failed, 1);
  assert.equal(gapOf('P1002').gap_state, null, '未命中 ≠ 上游确认没有');
});

test('负缓存：TTL 过期后重新查证；includeNativeOnly 立即绕过', async () => {
  insertProblem('codeforces', '1116Q', 'Q#', null, ['dp']);
  const { fetchFn, calls } = cfRouter([{ contestId: 1116, index: 'Q', name: 'Q#', tags: ['math'] }]);
  await backfillDifficulties(db, fetchFn);
  assert.equal(calls(), 1);

  await backfillDifficulties(db, fetchFn); // 全命中缓存 → 不打上游
  assert.equal(calls(), 1);

  // 显式强查（运维口子）→ 无视缓存
  await backfillDifficulties(db, fetchFn, { includeNativeOnly: true });
  assert.equal(calls(), 2);

  // 过期 → 自动重新查证
  db.prepare('UPDATE problems SET gap_checked_at = ?').run(new Date(Date.now() - GAP_TTL_MS - 1000).toISOString());
  await backfillDifficulties(db, fetchFn);
  assert.equal(calls(), 3);
});

test('负缓存：上游后来给出难度 → 立即退出缓存（不等 TTL）', async () => {
  insertProblem('codeforces', '1116Q', 'Q#', null, ['dp']);
  let rated = false;
  const fetchFn = router({
    'problemset.problems': () => ({
      status: 'OK',
      result: { problems: [{ contestId: 1116, index: 'Q', name: 'Q#', rating: rated ? 1400 : undefined, tags: ['math'] }] },
    }),
  });
  await backfillDifficulties(db, fetchFn);
  assert.equal(gapOf('1116Q').gap_state, 'difficulty');
  assert.equal(pickBackfillTargets(db).filter((t) => t.platform === 'codeforces').length, 0);

  rated = true;
  db.prepare('UPDATE problems SET gap_checked_at = ?').run(new Date(Date.now() - GAP_TTL_MS - 1000).toISOString());
  const results = await backfillDifficulties(db, fetchFn);
  assert.equal(results.find((r) => r.platform === 'codeforces')!.filled, 1);
  const row = db.prepare('SELECT difficulty, gap_state, gap_checked_at FROM problems WHERE problem_key=?').get('1116Q') as any;
  assert.equal(row.difficulty, 1400);
  assert.equal(row.gap_state, null, '补齐后不留缓存记录');
  assert.equal(row.gap_checked_at, null);
});

test('负缓存：洛谷「解析不出标签」不得记成「上游没有标签」（字典失败是静默的）', async () => {
  // `fetchLuoguTagDict` 失败时静默返回空字典 → 逐题返回的 tag id 全被丢成空数组；
  // 若照常记负缓存，这些题（难度可能刚补上）会被误锁 30 天。
  // 判据：**上游给了 id 却一个名字都没解析出来**才算「解析不出」。
  // 注意与另一类区分：上游只给赛事/来源/年份标签（净化后为空）是真结论，仍要记（见下对照）。
  insertProblem('luogu', 'P2001', '字典不可信', null, []); // 难度与标签都缺 → 两个维度都开着
  const brokenDict = router({
    '_lfe/tags': () => ({ status: 403, body: '' }), // 字典拉取失败 → 空字典
    'problem/P2001': () => luoguProblemJson('P2001', 3, '字典不可信', [5, 9]), // 上游给了 tag id
  });
  const first = await backfillDifficulties(db, brokenDict);
  assert.equal(first.find((r) => r.platform === 'luogu')!.filled, 1, '难度照常补上');
  assert.equal(gapOf('P2001').gap_state, null, '字典不可信 → 不写任何结论（这道题仍是下次的目标）');
  assert.deepEqual(
    pickBackfillTargets(db).filter((t) => t.platform === 'luogu').map((t) => t.problemKey),
    ['P2001'],
    '标签这一维仍是缺口 → 下次点击还会重查（而不会被误锁 30 天）',
  );

  // 对照：字典正常、上游这道题确实没有标签 → 该结论要记（否则每轮都白问一次）
  insertProblem('luogu', 'P2002', '确实没标签', 1800, [], { native: '3', scale: 'luogu-2026-06' });
  const goodDict = router({
    '_lfe/tags': () => ({ tags: [{ id: 1, name: '入门' }] }),
    'problem/P2002': () => luoguProblemJson('P2002', 3, '确实没标签', []),
  });
  await backfillDifficulties(db, goodDict);
  assert.equal(gapOf('P2002').gap_state, 'tags', '上游确实没有标签时才记，且只记 tags 维度');
});

test('nextGapState：TTL 只随新增判定顺延，QOJ 一律不缓存', () => {
  const meta = (difficulty: number | null, tags: string[] | null) => ({
    difficulty,
    nativeDifficulty: difficulty === null ? null : String(difficulty),
    difficultyScale: 'cf-rating' as const,
    tags,
    title: null,
  });
  const base = {
    platform: 'codeforces' as const,
    oldState: null,
    oldCheckedAt: null,
    definitiveAbsence: false,
    checkedAt: '2026-09-27T00:00:00.000Z',
    after: { difficulty: null as number | null, native_difficulty: null as string | null, tags: '[]' },
  };
  // 上游有题、无评级、无标签 → 两个维度一起记
  const both = nextGapState({ ...base, meta: meta(null, null), tagsFromUpstream: null });
  assert.equal(both.state, 'difficulty,tags');
  assert.equal(both.checkedAt, base.checkedAt);

  // 「tags」判定本轮被重新确认、但难度已补齐 → 集合与时刻都不变：
  // TTL 只随**新增判定**顺延，否则一个维度会靠另一个维度的活动无限续命，「过期重查」永不发生
  const kept = nextGapState({
    ...base,
    oldState: 'tags',
    oldCheckedAt: '2026-09-01T00:00:00.000Z',
    meta: meta(1500, null),
    tagsFromUpstream: null,
    after: { difficulty: 1500, native_difficulty: '1500', tags: '[]' },
  });
  assert.equal(kept.changed, false, '无新判定、无维度退出 → 不写库');
  assert.equal(kept.checkedAt, '2026-09-01T00:00:00.000Z');

  // QOJ：null 既可能是「目录没有」也可能是「榜单源不可用」→ 完全不写缓存
  const qoj = nextGapState({ ...base, platform: 'qoj', meta: null, tagsFromUpstream: null, definitiveAbsence: true });
  assert.deepEqual({ state: qoj.state, checkedAt: qoj.checkedAt, changed: qoj.changed }, {
    state: null,
    checkedAt: null,
    changed: false,
  });

  // tagsUnavailable：上游给了标签 id 但一个都没解析出名字（字典不可信）→ 不得记 tags
  const dictBroken = nextGapState({
    ...base,
    meta: meta(1500, null),
    tagsFromUpstream: null,
    tagsUnavailable: true,
    after: { difficulty: 1500, native_difficulty: '1500', tags: '[]' },
  });
  assert.equal(dictBroken.state, null, '字典不可信时一个结论都不该留');
  assert.equal(dictBroken.changed, false);
});
// ---------- 可中止回填（用户要求：能停、停了已回填的不受影响、可分多次回填）----------

const waitMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * 挂起直到被 abort 的假上游：模拟「洛谷逐题请求正卡在网络上」。
 * 真实 fetch 在 signal 中止时以 abort 原因 reject —— 这里照抄该语义。
 */
function hangUntilAborted(init: RequestInit | undefined, onHang: () => void): Promise<never> {
  onHang();
  return new Promise((_resolve, reject) => {
    const signal = init?.signal;
    const fail = (): void => reject(signal?.reason ?? new Error('aborted'));
    if (signal?.aborted) return fail();
    signal?.addEventListener('abort', fail, { once: true });
  });
}

test('回填可中止：已写批次提交留库、未处理目标不动、中断不写负缓存', async () => {
  insertProblem('luogu', 'P1', '已处理的题', null, ['dp']);
  insertProblem('luogu', 'P2', '未处理的题', null, ['dp']);
  const ac = new AbortController();
  let p2Hanging = false;
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('_lfe/tags')) return new Response(JSON.stringify({ tags: [] }), { status: 200 });
    if (url.includes('problem/P1')) {
      return new Response(JSON.stringify(luoguProblemJson('P1', 3, '已处理的题', [])), { status: 200 });
    }
    await hangUntilAborted(init, () => {
      p2Hanging = true;
    });
    throw new Error('unreachable');
  }) as typeof fetch;

  const pending = backfillDifficulties(db, fetchFn, { signal: ac.signal });
  while (!p2Hanging) await waitMs(10); // P1 已写完、P2 的请求正挂在网络上
  ac.abort(new Error('回填已被用户停止'));
  const results = await pending;

  const lg = results.find((r) => r.platform === 'luogu')!;
  assert.equal(lg.stopped, true, '被中断的平台要如实标记 stopped');
  // 关键：P1/P2 同处一个未满 WRITE_BATCH 的批次，中断时必须**提交**而不是回滚
  const done = db.prepare("SELECT difficulty, native_difficulty FROM problems WHERE problem_key='P1'").get() as {
    difficulty: number | null;
    native_difficulty: string | null;
  };
  assert.equal(done.difficulty, 1500, '停止前已查到并写库的题必须保留');
  assert.equal(done.native_difficulty, '3');
  const left = db.prepare("SELECT difficulty FROM problems WHERE problem_key='P2'").get() as { difficulty: number | null };
  assert.equal(left.difficulty, null, '未处理的题保持原样 → 仍是下次运行的目标');
  assert.deepEqual(
    pickBackfillTargets(db).map((t) => t.problemKey),
    ['P2'],
    '下次点击只补剩下的题（可多次回填）',
  );
  // 中断 ≠ 上游给不出：绝不能写负缓存（那会把题锁 30 天）
  assert.equal(gapOf('P2').gap_state, null, '被中断的题不得记入负缓存');
  assert.equal(lg.failed, 0, '中断不计失败（否则用户会以为上游坏了）');
});

test('回填中止：在途请求被立即打断（不必等上游 20s 超时）', async () => {
  insertProblem('luogu', 'P9', '挂起的题', null, ['dp']);
  const ac = new AbortController();
  let abortSeen = false;
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('_lfe/tags')) return new Response(JSON.stringify({ tags: [] }), { status: 200 });
    abortSeen = true; // 进入挂起状态后立刻被打断
    await hangUntilAborted(init, () => {});
    throw new Error('unreachable');
  }) as typeof fetch;

  const t0 = Date.now();
  const pending = backfillDifficulties(db, fetchFn, { signal: ac.signal });
  while (!abortSeen) await waitMs(5);
  ac.abort(new Error('用户停止'));
  const results = await pending;
  const elapsed = Date.now() - t0;

  assert.ok(elapsed < 2000, `中止后应立即返回（实测 ${elapsed}ms；若无 signal 会一直挂到 20s 超时）`);
  assert.equal(results.find((r) => r.platform === 'luogu')!.stopped, true);
});

test('回填中止：停止瞬间「上游未命中」的题不计 failed（那只是没查完）', async () => {
  // 真机实测暴露的边界：洛谷的 302「未登录」分支会让逐题接口返回 null（= 未命中），
  // 若正好在此时点停止，这道理应算「被打断」而不是「上游失败」——否则结果里出现
  // 「失败 1 题」，用户会以为上游坏了；它也不该写负缓存（仍是下次的目标）。
  insertProblem('luogu', 'P1', 'A', null, ['dp']);
  const ac = new AbortController();
  const fetchFn = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('_lfe/tags')) return new Response(JSON.stringify({ tags: [] }), { status: 200 });
    ac.abort(new Error('用户停止')); // 恰在响应回来的同一刻点了停止
    return new Response(null, { status: 302 });
  }) as typeof fetch;

  const results = await backfillDifficulties(db, fetchFn, { signal: ac.signal });
  const lg = results.find((r) => r.platform === 'luogu')!;
  assert.equal(lg.stopped, true);
  assert.equal(lg.failed, 0, '停止瞬间的未命中不是上游失败');
  assert.equal(gapOf('P1').gap_state, null, '也不得写负缓存');
  assert.deepEqual(
    pickBackfillTargets(db).map((t) => t.problemKey),
    ['P1'],
  );
});

test('回填中止：信号在运行时已中止 → 一行都不写、目标全部留待下次', async () => {  insertProblem('luogu', 'P1', 'A', null, ['dp']);
  let requests = 0;
  const fetchFn = router({
    '_lfe/tags': () => {
      requests += 1;
      return { tags: [] };
    },
    'problem/': () => {
      requests += 1;
      return luoguProblemJson('P1', 3, 'A', []);
    },
  });
  const ac = new AbortController();
  ac.abort(new Error('用户停止'));
  const results = await backfillDifficulties(db, fetchFn, { signal: ac.signal });
  assert.equal(requests, 0, '已中止的运行不得再打上游');
  assert.deepEqual(results, [], '没有平台被处理 → 结果为空（路由层据此显示「已停止」）');
  assert.deepEqual(
    pickBackfillTargets(db).map((t) => t.problemKey),
    ['P1'],
  );
});

test('回填进度：按平台上报「已完成/平台总数」与本轮累计', async () => {
  insertProblem('nowcoder', '100', '一', null, ['dp']);
  insertProblem('nowcoder', '200', '二', null, ['dp']);
  insertProblem('nowcoder', '300', '三', null, ['dp']);
  const fetchFn = router({
    'acm/problem/list': (url) =>
      new URL(url).searchParams.get('page') === '1'
        ? ncBankPage([
            { id: '100', title: '一', diff: '1200' },
            { id: '200', title: '二', diff: '1300' },
            { id: '300', title: '三', diff: '1400' },
          ])
        : ncBankPage([]),
  });
  const progress: Array<{ platform: string; platformDone: number; platformTotal: number; done: number; total: number }> = [];
  await backfillDifficulties(db, fetchFn, { onProgress: (p) => progress.push(p) });

  assert.equal(progress.length, 4, '3 题各报一次 + 平台收尾一次');
  assert.deepEqual(progress[0], { platform: 'nowcoder', platformDone: 0, platformTotal: 3, done: 0, total: 3 });
  assert.deepEqual(progress[3], { platform: 'nowcoder', platformDone: 3, platformTotal: 3, done: 3, total: 3 });
});

// ---------- AtCoder 题号归一 + 整表形态校验（2026-09-28 取证的真 bug） ----------
//
// 现场：库内题号是展示形态 `abc300a`，kenkoooo 整表是 `abc300_a` → 整表查不到；atcoder 又属于
// 「单次响应即完整题库」（ABSENCE_IS_DEFINITIVE）→ 这个 miss 被当成定论写下 30 天负缓存，
// 90 行永久「无官方难度」。本组用例钉死两件事：① 查询前按候选归一；② 写定论前过形态校验。

/** kenkoooo 两份资源的 handler（不包 router，便于与洛谷 handler 合并进同一个路由器） */
function atcoderHandlers(entries: Array<{ id: string; theta?: number | null; title?: string }>): Record<string, (url: string) => unknown> {
  return {
    'resources/problems.json': () =>
      entries.map((e) => ({ id: e.id, contest_id: e.id.split('_')[0] ?? e.id, title: e.title ?? e.id })),
    'resources/problem-models.json': () =>
      Object.fromEntries(entries.map((e) => [e.id, e.theta == null ? {} : { difficulty: e.theta }])),
  };
}

/** kenkoooo 两份资源 mock：problems.json 给题号，problem-models.json 给 θ（难度模型） */
function atcoderRouter(entries: Array<{ id: string; theta?: number | null; title?: string }>): typeof fetch {
  return router(atcoderHandlers(entries));
}

test('回填：AtCoder 展示形态题号 abc300a 归一成 abc300_a 后命中整表（并清掉误写的负缓存）', async () => {
  insertProblem('atcoder', 'abc300a', 'A - N-choice question', null, []);
  // 复现现场：上一轮把「整表查不到」当定论，写了 30 天负缓存
  db.prepare("UPDATE problems SET gap_state = 'difficulty', gap_checked_at = ?").run(new Date().toISOString());
  const fetchFn = atcoderRouter([{ id: 'abc300_a', theta: 125, title: 'A - N-choice question' }]);

  // 负缓存未过期 → 普通回填会跳过它；用运维强查口子（includeNativeOnly）触发本轮重查，
  // 也正是「受影响的旧库需要点一次强查才能解套」的真实路径（客户端回填卡片里有勾选项）
  const results = await backfillDifficulties(db, fetchFn, { includeNativeOnly: true });
  const at = results.find((r) => r.platform === 'atcoder')!;
  assert.equal(at.scanned, 1);
  assert.equal(at.filled, 1, '归一后必须命中（此前每轮都记「上游未命中」）');
  assert.equal(at.failed, 0, '归一命中 → 不得再记上游未命中');
  const row = db
    .prepare("SELECT difficulty, native_difficulty, difficulty_scale, gap_state, gap_checked_at FROM problems WHERE problem_key='abc300a'")
    .get() as { difficulty: number | null; native_difficulty: string | null; difficulty_scale: string | null; gap_state: string | null; gap_checked_at: string | null };
  assert.equal(row.difficulty, atcoderThetaToRating(125));
  assert.equal(row.native_difficulty, '125');
  assert.equal(row.difficulty_scale, 'atcoder-kenkoooo-irt');
  assert.equal(row.gap_state, 'tags', 'difficulty 维度必须随补齐退出；AtCoder 无标签来源 → 只留 tags');
  assert.ok(row.gap_checked_at, '新写入的 tags 判定顺延查证时刻');
  // 列表按 gap_state 是否含 difficulty 决定显示「无官方难度」还是横杠（见 routes/problems.ts）：
  // 这一位必须清掉，否则这道已补上难度的题仍会显示「平台无公开难度」
  assert.equal(parseGapState(row.gap_state).has('difficulty'), false);
});

test('回填：AtCoder 原生无下划线题号（joi2011ho1）必须原样命中 —— 归一不得反噬', async () => {
  // 实测 kenkoooo problems.json 9597 条里有 20 条**原生**无下划线的题号（全是 joi20NNhoN）：
  // 若「没有下划线就补一个」，这批题反而会查不到。故候选表必须保序且以库内原键打头。
  insertProblem('atcoder', 'joi2011ho1', 'JOI 2011 本選 1', null, []);
  insertProblem('atcoder', 'joi2012ho2', 'JOI 2012 本選 2', null, []);
  const fetchFn = atcoderRouter([
    { id: 'joi2011ho1', theta: 900 },
    { id: 'joi2012ho2', theta: 1200 },
  ]);
  const results = await backfillDifficulties(db, fetchFn);
  const at = results.find((r) => r.platform === 'atcoder')!;
  assert.equal(at.scanned, 2);
  assert.equal(at.filled, 2, '原样形态必须先命中，不得被补下划线带偏');
  assert.equal(at.failed, 0);
  const a = db.prepare("SELECT difficulty FROM problems WHERE problem_key='joi2011ho1'").get() as { difficulty: number };
  assert.equal(a.difficulty, atcoderThetaToRating(900));
});

test('回填：AtCoder 题号形态不可信（比赛前缀不在整表）→ 不写定论负缓存，留作下次目标', async () => {
  // 拼错一个字母：`abcc300a`。整表里没有 abcc300 这个比赛 —— 此时「查不到」什么也证明不了，
  // 若照旧写 30 天负缓存，拼写错误会被固化成「平台无公开难度」（正是真 bug 的成因）。
  insertProblem('atcoder', 'abcc300a', '拼错的题号', null, []);
  const fetchFn = atcoderRouter([{ id: 'abc300_a', theta: 125 }]);
  const results = await backfillDifficulties(db, fetchFn);
  const at = results.find((r) => r.platform === 'atcoder')!;
  assert.equal(at.failed, 1, '未命中仍如实记失败（不是定论、也不是成功）');
  assert.equal(gapOf('abcc300a').gap_state, null, '形态可疑 → 不得写「无官方难度」');
  assert.equal(gapOf('abcc300a').gap_checked_at, null);
  assert.match(
    at.details.find((d) => d.problemKey === 'abcc300a')!.note ?? '',
    /形态可疑/,
    '明细里要能看出「我们不敢下结论」，而不是「上游没有」',
  );
  assert.deepEqual(
    pickBackfillTargets(db).filter((t) => t.platform === 'atcoder').map((t) => t.problemKey),
    ['abcc300a'],
    '形态可疑的行仍是下次运行的目标（不会被锁 30 天）',
  );
});

test('回填：AtCoder 比赛前缀在整表、该题确实未收录（Ex 题）→ 仍可下定论', async () => {
  // `abc308i` 这类 Ex 题 kenkoooo 未收录，但比赛 abc308 在表里 → 形态可信，
  // 「查不到 = 上游没有」成立（否则这些题每轮都会被重扫一次）
  insertProblem('atcoder', 'abc308i', 'Ex - 未收录', null, []);
  const fetchFn = atcoderRouter([
    { id: 'abc308_a', theta: 100 },
    { id: 'abc308_h', theta: 2000 },
  ]);
  const results = await backfillDifficulties(db, fetchFn);
  assert.equal(results.find((r) => r.platform === 'atcoder')!.failed, 1);
  assert.equal(gapOf('abc308i').gap_state, 'difficulty', '比赛前缀存在 → 定论成立');
  assert.ok(gapOf('abc308i').gap_checked_at);
});

// ---------- 401/403：上游明确拒绝 ≠ 没翻到 ----------

/** 洛谷 AT 镜像 mock：/_lfe/tags 给字典；单题 /problem/AT_xxx 与列表 /problem/list 两条路径都记录调用 */
function luoguAtRouter(
  opts: {
    single: Record<string, { tags: number[] } | 'denied' | 'missing'>;
    list?: Array<Array<{ pid: string; tags: number[] }>>;
  },
  calls: string[] = [],
): Record<string, (url: string) => unknown> {
  return {
    '_lfe/tags': () => ({ tags: [{ id: 1, name: '动态规划' }, { id: 2, name: 'dp' }, { id: 3, name: '洛谷核心' }] }),
    'problem/AT_': (url) => {
      const pid = /problem\/(AT_[\w]+)/.exec(url)?.[1] ?? '';
      calls.push(`single:${pid}`);
      const hit = opts.single[pid];
      if (hit === 'denied') return { status: 403, body: '' };
      if (hit === undefined || hit === 'missing') return { status: 404, body: '' };
      return { currentData: { problem: { pid, name: pid, tags: hit.tags, difficulty: 1 } } };
    },
    'problem/list': (url) => {
      const page = Number(new URL(url).searchParams.get('page') ?? '1');
      calls.push(`list:p${page}`);
      const rows = opts.list?.[page - 1] ?? [];
      return { data: { problems: { result: rows.map((r) => ({ pid: r.pid, tags: r.tags, title: r.pid })) } } };
    },
  };
}

test('回填：AtCoder 难度已有只缺标签 → 经洛谷 AT 镜像逐题补上标签并清掉 tags 缺口（展示形态题号归一）', async () => {
  insertProblem('atcoder', 'abc300a', 'A - N-choice question', 1100, [], { native: '215', scale: 'atcoder-kenkoooo-irt', source: 'backfill' });
  insertProblem('atcoder', 'abc301b', 'B - 手払い', 1300, [], { native: '400', scale: 'atcoder-kenkoooo-irt', source: 'backfill' });
  insertProblem('atcoder', 'abc302c', 'C - 镜像里没有', 1200, [], { native: '300', scale: 'atcoder-kenkoooo-irt', source: 'backfill' });
  const calls: string[] = [];
  const fetchFn = router({
    ...atcoderHandlers([{ id: 'abc300_a', theta: 215 }, { id: 'abc301_b', theta: 400 }, { id: 'abc302_c', theta: 300 }]),
    ...luoguAtRouter({
      single: {
        AT_abc300_a: { tags: [1, 2, 3] }, // 两个同义标签 + 一个噪声标签 → 净化后归并为一个
        AT_abc301_b: { tags: [] },        // 镜像题存在但洛谷没打标签 → 保持 null
        AT_abc302_c: 'missing',          // 洛谷没有这道镜像题 → 保持 null
      },
    }, calls),
  });
  const results = await backfillDifficulties(db, fetchFn);
  const at = results.find((r) => r.platform === 'atcoder')!;
  assert.equal(at.scanned, 3);
  assert.equal(at.failed, 0);
  const a = db.prepare("SELECT tags, gap_state FROM problems WHERE problem_key='abc300a'").get() as { tags: string; gap_state: string | null };
  // 同义词归并去重：「动态规划」「dp」→ 一个；「洛谷核心」是噪声标签被滤掉
  const tagsA = JSON.parse(a.tags) as string[];
  assert.equal(tagsA.length, 1);
  assert.match(tagsA[0]!, /dp|动态规划/i);
  assert.equal(a.gap_state, null, '难度与标签都齐了 → 无缺口、不记负缓存');
  for (const key of ['abc301b', 'abc302c']) {
    const row = db.prepare("SELECT tags, gap_state FROM problems WHERE problem_key=?").get(key) as { tags: string; gap_state: string | null };
    assert.equal(row.tags, '[]', `${key}：镜像无标签/不存在 → 仍为空`);
    assert.equal(row.gap_state, 'tags', `${key}：拿不到标签 → 记 tags 负缓存，TTL 内不再每轮扫`);
  }
  // 目标数 ≤ 40 → 走单题路径，每题恰好 1 次；不走列表
  assert.deepEqual(calls.filter((c) => c.startsWith('single:')).sort(), ['single:AT_abc300_a', 'single:AT_abc301_b', 'single:AT_abc302_c']);
  assert.ok(!calls.some((c) => c.startsWith('list:')), `小目标集不该走列表扫描，实际 ${calls.join(',')}`);
});

test('回填：AtCoder 标签桥目标多时走洛谷列表扫描，命中即停、空页即停', async () => {
  // 45 道目标（> 40）→ 列表路径。第 1 页命中前 20 道，第 2 页命中剩余 25 道 → 第 3 页不该再请求
  const ids = Array.from({ length: 45 }, (_, i) => `abc4${String(45 + i).padStart(2, '0')}_a`);
  for (const id of ids) {
    insertProblem('atcoder', id.replace('_', ''), `T ${id}`, 800, [], { native: '40', scale: 'atcoder-kenkoooo-irt', source: 'backfill' });
  }
  const pages = [ids.slice(0, 20).map((id) => ({ pid: `AT_${id}`, tags: [2] })), ids.slice(20).map((id) => ({ pid: `AT_${id}`, tags: [2] }))];
  const calls: string[] = [];
  const fetchFn = router({
    ...atcoderHandlers(ids.map((id) => ({ id, theta: 40 }))),
    ...luoguAtRouter({ single: {}, list: pages }, calls),
  });
  const results = await backfillDifficulties(db, fetchFn);
  const at = results.find((r) => r.platform === 'atcoder')!;
  assert.equal(at.failed, 0);
  assert.deepEqual(calls.filter((c) => c.startsWith('list:')), ['list:p1', 'list:p2'], `全部命中后必须停，实际 ${calls.join(',')}`);
  assert.ok(!calls.some((c) => c.startsWith('single:')), '列表路径不该再逐题查询');
  const tagged = db.prepare("SELECT COUNT(*) AS c FROM problems WHERE tags != '[]'").get() as { c: number };
  assert.equal(tagged.c, 45);
});

test('回填：AtCoder 镜像桥上游不可用（洛谷 404 / 风控）→ 标签保持 null，难度回填照常成功', async () => {
  insertProblem('atcoder', 'abc300a', 'A - N-choice question', null, []);
  const fetchFn = router({
    ...atcoderHandlers([{ id: 'abc300_a', theta: 215 }]),
    '_lfe/tags': () => ({ status: 404, body: '' }),
    'problem/AT_': () => ({ status: 403, body: '' }),
  });
  const results = await backfillDifficulties(db, fetchFn);
  const at = results.find((r) => r.platform === 'atcoder')!;
  assert.equal(at.filled, 1, '难度来自 kenkoooo 缓存，不受洛谷侧失败影响');
  assert.equal(at.failed, 0);
  const row = db.prepare("SELECT difficulty, tags, gap_state FROM problems WHERE problem_key='abc300a'").get() as { difficulty: number; tags: string; gap_state: string | null };
  assert.equal(row.difficulty, atcoderThetaToRating(215));
  assert.equal(row.tags, '[]');
  assert.equal(row.gap_state, 'tags');
});

test('fetchLgProblemInfo：401/403 是「上游明确拒绝」，500/302 仍只是「没拿到」', async () => {
  // 现场：洛谷 T822401 等 3 道已删/私有题匿名 401、带已配置 Cookie 仍 403。
  // 这两类必须区分开 —— 前者是确定性答复（可进负缓存、界面说「无公开来源」），
  // 后者（风控页/挑战页/500）下次还得重问。
  for (const status of [401, 403]) {
    const info = await fetchLgProblemInfo(router({ 'problem/T822401': () => ({ status, body: '' }) }), 'T822401');
    assert.ok(info, `HTTP ${status} 应返回元数据对象（带 denied），而不是 null`);
    assert.equal(info!.denied, true);
    assert.equal(info!.difficulty, null);
    assert.equal(info!.tags, null);
  }
  for (const status of [500, 302, 504]) {
    assert.equal(
      await fetchLgProblemInfo(router({ 'problem/T822401': () => ({ status, body: '' }) }), 'T822401'),
      null,
      `HTTP ${status} 不是上游的确定性答复 → 保持「没拿到」（不写负缓存）`,
    );
  }
});

test('回填：上游明确拒绝的题记 denied 并进负缓存（下轮不再打上游）；500 仍记 failed 且不写缓存', async () => {
  insertProblem('nowcoder', '90001', '已下架/私有题', null, []);
  insertProblem('nowcoder', '90002', '上游 500 的题', null, []);
  const calls: string[] = [];
  const fetchFn = (async (input: string | URL | Request) => {
    const kw = new URL(String(input)).searchParams.get('keyword') ?? '';
    calls.push(kw);
    return new Response('', { status: kw === '90001' ? 403 : 500 });
  }) as typeof fetch;

  const first = await backfillDifficulties(db, fetchFn);
  const nc = first.find((r) => r.platform === 'nowcoder')!;
  assert.equal(nc.denied, 1, '403 的一题计入 denied');
  assert.equal(nc.failed, 1, '500 的一题仍计入 failed');
  assert.equal(nc.missing, 0, 'denied 与 missing（题还在、只是没评级）分开计数');
  assert.match(
    nc.details.find((d) => d.problemKey === '90001')!.note ?? '',
    /无公开来源/,
    '"已下架/私有"要说得出来，不能和「上游未命中」混为一谈',
  );
  assert.equal(gapOf('90001').gap_state, 'difficulty,tags', '明确拒绝 → 两个维度都记「无公开来源」');
  assert.equal(gapOf('90002').gap_state, null, 'HTTP 500 ≠ 定论：不写缓存');

  // 第二轮：403 的题命中负缓存（不发请求）；500 的题照旧重试
  calls.length = 0;
  const second = await backfillDifficulties(db, fetchFn);
  const nc2 = second.find((r) => r.platform === 'nowcoder')!;
  assert.equal(nc2.cached, 1, '明确拒绝的题计入 cached（不再重复查询）');
  assert.equal(nc2.denied, 0);
  assert.equal(nc2.scanned, 1);
  assert.deepEqual(calls, ['90002'], '只有「没拿到」的那道题被重试');
  assert.deepEqual(
    pickBackfillTargets(db).filter((t) => t.platform === 'nowcoder').map((t) => t.problemKey),
    ['90002'],
  );
});

/**
 * 回归（P1-5）：VJudge / 牛客社区题会让「一键回填」永久报失败。
 *
 * 旧行为：PLATFORM_LIMITS.vjudge.maxPerRun = 0 在 `limit > 0` 判定里是「不设上限」而非「跳过」，
 * fetchProblemMeta 的 default 分支对 vjudge 返回 null、practice:<uuid> 键也返回 null，
 * 两者都不在 ABSENCE_IS_DEFINITIVE 里 → 不写负缓存 → 每轮重扫、每轮计 failed。
 * 按更新说明自述的规模（牛客 171 + VJudge 200），用户每次点「一键回填」都看到
 * 「牛客：失败 171 题；VJudge：失败 200 题」。
 */
test('回填：平台本身不提供难度的题记终态，不计 failed，且下一轮不再重扫', async () => {
  const ins = db.prepare(`INSERT INTO problems (platform, problem_key, title, difficulty, url, tags, difficulty_source, native_difficulty, difficulty_scale)
    VALUES (?, ?, ?, NULL, NULL, '[]', 'sync', NULL, NULL)`);
  ins.run('vjudge', 'vjudge-洛谷-P1001', '转发站记录');
  ins.run('nowcoder', 'practice:40bf74658879460bbf5f1bfe772e8580', '牛客社区题');
  ins.run('luogu', 'P1001', '正常题'); // 有来源的对照行

  let requests = 0;
  const fetchFn = router({
    'luogu.com.cn/problem/P1001': () => ({ code: 200, data: { problem: { pid: 'P1001', title: 'A+B', difficulty: 1, tags: [] } } }),
  });
  const counted: typeof fetch = async (input, init) => { requests += 1; return fetchFn(input, init); };

  const first = await backfillDifficulties(db, counted);
  const vj = first.find((r) => r.platform === 'vjudge')!;
  const nc = first.find((r) => r.platform === 'nowcoder')!;
  assert.equal(vj.failed, 0, 'VJudge 不得计 failed（平台结构上不提供难度）');
  assert.equal(nc.failed, 0, '牛客社区题不得计 failed（题号不在 ACM 难度体系内）');
  assert.ok(vj.missing >= 1, '应计入 missing（平台不提供）而不是 failed');
  assert.ok(nc.missing >= 1);

  // 终态已写入 gap_state：下一轮不再进目标
  const vjRow = db.prepare("SELECT gap_state, gap_checked_at FROM problems WHERE platform='vjudge'").get() as any;
  assert.match(vjRow.gap_state ?? '', /difficulty/, '应写入 difficulty 终态');
  assert.match(vjRow.gap_state ?? '', /tags/, '应同时写入 tags 终态（否则因 tags=[] 继续留在目标里）');
  assert.ok(vjRow.gap_checked_at, '终态必须带查证时刻（TTL 判据）');

  const targets = pickBackfillTargets(db);
  assert.ok(
    !targets.some((t) => t.platform === 'vjudge'),
    'VJudge 行已有终态，下一轮不得再成为目标',
  );
  assert.ok(
    !targets.some((t) => t.platform === 'nowcoder' && t.problemKey.startsWith('practice:')),
    '牛客社区题同样不得再成为目标',
  );
});

test('回填：VJudge 走不到主链路（不发任何上游请求）', async () => {
  db.prepare(`INSERT INTO problems (platform, problem_key, title, difficulty, url, tags, difficulty_source, native_difficulty, difficulty_scale)
    VALUES ('vjudge', 'vjudge-CodeForces-1234A', 'T', NULL, NULL, '[]', 'sync', NULL, NULL)`).run();
  let requests = 0;
  const fetchFn: typeof fetch = async () => { requests += 1; return new Response('{}', { status: 404 }); };
  const results = await backfillDifficulties(db, fetchFn);
  const vj = results.find((r) => r.platform === 'vjudge')!;
  assert.equal(requests, 0, 'VJudge 没有任何难度来源，不应发请求');
  assert.equal(vj.failed, 0);
  assert.equal(vj.filled, 0);
});
