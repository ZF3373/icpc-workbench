import { listenForTest } from './test-listen.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { createDb, type Db } from '../src/db/index.ts';
import { insertNormalized } from '../src/import/importService.ts';
import { aiRoutes } from '../src/routes/ai.ts';
import { todayRoutes } from '../src/routes/today.ts';
import { DEFAULT_USER_ID } from '../src/constants.ts';
import { __resetCfProblemsetForTest } from '../src/contests/cfProblemset.ts';
import type { AiConfig } from '../src/config.ts';

const AI_DISABLED: AiConfig = { enabled: false, baseURL: 'https://x/v1', apiKey: '', model: 'm' };

/** 从 SSE 响应中读取全部 delta 并拼成完整回复 */
async function readSseReply(res: Response): Promise<string> {
  const text = await res.text();
  let reply = '';
  for (const frame of text.split('\n\n')) {
    const line = frame.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') break;
    try {
      const obj = JSON.parse(payload) as { delta?: string; error?: string };
      if (obj.delta) reply += obj.delta;
      if (obj.error) throw new Error(obj.error);
    } catch (e) {
      if (e instanceof SyntaxError) continue; // 跳过非 JSON 行
      throw e;
    }
  }
  return reply;
}

/** 从 SSE 响应中提取全部事件（含 delta/reasoning/usage/summarized 等） */
async function readSseEvents(res: Response): Promise<Array<Record<string, unknown>>> {
  const text = await res.text();
  const events: Array<Record<string, unknown>> = [];
  for (const frame of text.split('\n\n')) {
    const line = frame.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') break;
    try {
      events.push(JSON.parse(payload) as Record<string, unknown>);
    } catch {
      // 跳过非 JSON 行
    }
  }
  return events;
}

interface TestServer {
  db: Db
  aiBase: string
  todayBase: string
  providerChats: Array<{ system: string; messages: Array<{ role: string; content: string }> }>
  /** 赛事日历桩被调用的次数（用于断言 /chat 走的是桩，不是外网） */
  contestCalls: number[]
}

interface ProviderStub {
  enabled: boolean;
  reply: string | ((prompt: string) => string);
  statementHtml?: string;
  /** 按调用次数给出回复（优先于 reply）：用于验证「截断 → 自动续写」 */
  replies?: string[];
  /** 按调用次数给出 finish_reason（缺省不回调 onFinish）：'length' 触发续写 */
  finishReasons?: Array<string | null>;
  /** 这些调用序号（从 0 起）的 chatStream 直接抛错：模拟续写请求被上游拒绝 */
  throwCalls?: number[];
}

async function withServer(
  fn: (s: TestServer) => Promise<void>,
  provider?: ProviderStub,
): Promise<void> {
  const db = createDb(':memory:');
  const providerChats: Array<{ system: string; messages: Array<{ role: string; content: string }> }> = [];
  /** 赛事日历桩：/chat 会取近 14 天赛事拼 prompt，绝不能让它去访问 5 个外部站点 */
  const contestCalls: number[] = [];
  const app = express();
  app.use(express.json());
  const cfg = provider ? { enabled: true, baseURL: 'https://x/v1', apiKey: 'k', model: 'm' } : AI_DISABLED;
  app.use(
    '/api/ai',
    aiRoutes(db, () => cfg, {
      fetchStatementFn: async () => new Response(provider?.statementHtml ?? '', { status: provider?.statementHtml ? 200 : 404 }),
      fetchContests: async () => {
        contestCalls.push(Date.now());
        return { contests: [], failures: {} };
      },
      createProvider: provider
        ? () => {
            let calls = 0;
            const nextReply = (prompt: string): string => {
              const byIndex = provider.replies?.[calls];
              if (byIndex !== undefined) return byIndex;
              return typeof provider.reply === 'function' ? provider.reply(prompt) : provider.reply;
            };
            return {
              enabled: provider.enabled,
              chat: async (messages) => {
                providerChats.push({ system: (messages[0]?.content ?? '') as string, messages: messages.slice(1) as Array<{ role: string; content: string }> });
                const prompt = (messages[messages.length - 1]?.content ?? '') as string;
                calls++;
                return nextReply(prompt);
              },
              chatStream: async function* (messages, opts) {
                providerChats.push({ system: (messages[0]?.content ?? '') as string, messages: messages.slice(1) as Array<{ role: string; content: string }> });
                const prompt = (messages[messages.length - 1]?.content ?? '') as string;
                const reply = nextReply(prompt);
                const finishReason = provider.finishReasons?.[calls] ?? null;
                const fail = provider.throwCalls?.includes(calls) ?? false;
                calls++;
                if (fail) throw new Error('HTTP 400: max_tokens exceeds model limit');
                yield reply;
                if (finishReason !== null) opts?.onFinish?.(finishReason);
              },
            };
          }
        : undefined,
    }),
  );
  app.use('/api/today', todayRoutes(db));
  const srv = await listenForTest(app);
  const root = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  try {
    await fn({ db, aiBase: `${root}/api/ai`, todayBase: `${root}/api/today`, providerChats, contestCalls });
  } finally {
    srv.close();
    db.close();
  }
}

function seedAc(db: Db, difficulty: number): void {
  insertNormalized(db, DEFAULT_USER_ID, [
    {
      problem: { platform: 'codeforces', problemKey: `${difficulty}`, title: `P${difficulty}`, tags: [], difficulty },
      verdict: 'AC',
      submittedAt: '2026-08-01T00:00:00.000Z',
      externalId: `ac-${difficulty}`,
    },
  ]);
}

// ---------- 能力值 ----------

test('ability: computed fallback 1200, override apply/reset, invalid level rejected', async () => {
  await withServer(async ({ aiBase }) => {
    const empty = (await (await fetch(`${aiBase}/ability`)).json()) as { computed: number; effective: number; override: unknown };
    assert.equal(empty.computed, 1200);
    assert.equal(empty.effective, 1200);
    assert.equal(empty.override, null);

    const bad = await fetch(`${aiBase}/ability`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ level: 1850 }), // 非 100 整数倍
    });
    assert.equal(bad.status, 400);

    const applied = (await (
      await fetch(`${aiBase}/ability`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ level: 1900, reason: '近期稳定 AC 1900' }),
      })
    ).json()) as { effective: number; override: { level: number; reason: string } | null };
    assert.equal(applied.effective, 1900);
    assert.equal(applied.override?.level, 1900);
    assert.match(applied.override?.reason ?? '', /1900/);

    const reset = (await (
      await fetch(`${aiBase}/ability`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reset: true }),
      })
    ).json()) as { effective: number; override: unknown };
    assert.equal(reset.effective, 1200);
    assert.equal(reset.override, null);
  });
});

test('ability: today route uses override over computed', async () => {
  await withServer(async ({ db, aiBase, todayBase }) => {
    // 5 道 1500 AC → 计算值 1500
    for (let i = 0; i < 5; i += 1) seedAc(db, 1500);
    const before = (await (await fetch(todayBase)).json()) as { level: number; levelComputed: number; levelOverride: unknown };
    assert.equal(before.levelComputed, 1500);
    assert.equal(before.level, 1500);
    assert.equal(before.levelOverride, null);

    await fetch(`${aiBase}/ability`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ level: 2000, reason: 'AI 调整' }),
    });
    const after = (await (await fetch(todayBase)).json()) as { level: number; levelComputed: number; levelOverride: { level: number } | null };
    assert.equal(after.levelComputed, 1500);
    assert.equal(after.level, 2000); // 生效值 = AI 调整
    assert.equal(after.levelOverride?.level, 2000);
  });
});

test('ability evidence: rendered into assistant prompt with percentiles/detail/guidance', async () => {
  await withServer(
    async ({ db, aiBase, providerChats }) => {
      // 近 60 天内 10 道已知难度 AC（其中一道 2300 拉高证据）
      for (let i = 0; i < 10; i += 1) {
        insertNormalized(db, DEFAULT_USER_ID, [
          {
            problem: { platform: 'codeforces', problemKey: `k${i}`, title: `P${i}`, tags: [], difficulty: 1500 + i * 80 },
            verdict: 'AC',
            submittedAt: new Date(Date.now() - (i + 1) * 86_400_000).toISOString(),
            externalId: `e-${i}`,
          },
        ]);
      }
      const res = await fetch(`${aiBase}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: '帮我评估能力值' }] }),
      });
      assert.equal(res.status, 200);
      const system = providerChats[0]!.system;
      assert.match(system, /能力评估数据/); // 证据段
      assert.match(system, /近 60 天 AC 10 题/); // 分位/计数
      assert.match(system, /难度分布（200 分一档）/); // 直方图
      assert.match(system, /最近 AC（新→旧）/); // 明细
      assert.match(system, /独立判断/); // 主动评估指引
      assert.doesNotMatch(system, /证据不足：不要建议调整/); // 空样本专属文案不应出现
      void db;
    },
    { enabled: true, reply: 'ok' },
  );
});

test('ability evidence: empty recent AC renders guidance instead of evidence', async () => {
  await withServer(
    async ({ aiBase, providerChats }) => {
      const res = await fetch(`${aiBase}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: '评估能力值' }] }),
      });
      assert.equal(res.status, 200);
      const system = providerChats[0]!.system;
      assert.match(system, /证据不足/); // 明确引导不调整
      assert.doesNotMatch(system, /难度分布（200 分一档）/);
    },
    { enabled: true, reply: 'ok' },
  );
});

// ---------- 通用 AI 助手 ----------

test('assistant: /chat 的赛事日历走注入的桩（单测不再依赖外网）', async () => {
  await withServer(
    async ({ aiBase, contestCalls }) => {
      const res = await fetch(`${aiBase}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(res.status, 200);
      assert.equal(contestCalls.length, 1, '应调用注入的赛事桩一次，而不是访问 5 个外部站点');
    },
    { enabled: true, reply: 'ok' },
  );
});

test('assistant: chat returns needConfig when AI disabled', async () => {
  await withServer(async ({ aiBase }) => {
    const res = await fetch(`${aiBase}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { needConfig: boolean };
    assert.equal(body.needConfig, true);
  });
});

test('assistant: chat injects summary/weakness/ability and optional plan context', async () => {
  await withServer(
    async ({ db, aiBase, providerChats }) => {
      // 种子：能力值数据 + 一份计划
      for (let i = 0; i < 6; i += 1) seedAc(db, 1600 + i * 100);
      db.prepare(
        "INSERT INTO plans (user_id, title, goal, start_date, end_date, source) VALUES (1, '冲刺计划', '练图论', '2026-09-01', '2026-09-07', 'ai')",
      ).run();
      const planId = (db.prepare('SELECT id FROM plans').get() as { id: number }).id;

      const res = await fetch(`${aiBase}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: '我该练什么？' }], planId }),
      });
      assert.equal(res.status, 200);
      const reply = await readSseReply(res);
      assert.equal(reply, 'ok');

      assert.equal(providerChats.length, 1);
      const system = providerChats[0]!.system;
      assert.match(system, /练习数据汇总/); // 问题分布统计来源
      assert.match(system, /弱项画像/);
      assert.match(system, /当前估算能力值/);
      assert.match(system, /冲刺计划/); // 关联计划上下文
      assert.deepEqual(providerChats[0]!.messages, [{ role: 'user', content: '我该练什么？' }]);
    },
    { enabled: true, reply: 'ok' },
  );
});

test('assistant: chat rejects invalid messages and nonexistent plan falls back to note', async () => {
  await withServer(
    async ({ aiBase, providerChats }) => {
      const bad = await fetch(`${aiBase}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [] }),
      });
      assert.equal(bad.status, 400);

      const res = await fetch(`${aiBase}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], planId: 999 }),
      });
      assert.equal(res.status, 200);
      assert.match(providerChats[0]!.system, /不存在/);
    },
    { enabled: true, reply: 'ok' },
  );
});

test('assistant: prompt includes template-add capability with curriculum categories', async () => {
  await withServer(
    async ({ aiBase, providerChats }) => {
      const res = await fetch(`${aiBase}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: '把这段思路记到模板库' }] }),
      });
      assert.equal(res.status, 200);
      const system = providerChats[0]!.system;
      assert.match(system, /template-add/); // 模板库写入块说明
      assert.match(system, /categoryKey 必须从这些分类中选/); // 分类约束段
      assert.match(system, /dp（动态规划）/); // 分类清单已注入（与内置课程大纲同步）
      assert.match(system, /可输出多个 template-add 块/); // 允许一次回复写入多个模板
      assert.doesNotMatch(system, /\{templateCategories\}/); // 占位符均已替换
    },
    { enabled: true, reply: 'ok' },
  );
});

// ---------- 标题生成 ----------

test('title: generates title from conversation messages', async () => {
  await withServer(
    async ({ aiBase }) => {
      const res = await fetch(`${aiBase}/title`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: '如何优化 Dijkstra 算法？' }] }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { title: string };
      assert.ok(body.title.length > 0);
      assert.ok(body.title.length <= 20);
    },
    { enabled: true, reply: 'Dijkstra算法优化' },
  );
});

test('title: strips quotes and punctuation from generated title', async () => {
  await withServer(
    async ({ aiBase }) => {
      const res = await fetch(`${aiBase}/title`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: '动态规划练习' }] }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { title: string };
      // 回复带引号和标点，应被清理
      assert.doesNotMatch(body.title, /["""''。，！？]/);
    },
    { enabled: true, reply: '"动态规划练习。"' },
  );
});

test('title: rejects empty or invalid messages', async () => {
  await withServer(async ({ aiBase }) => {
    const empty = await fetch(`${aiBase}/title`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    });
    assert.equal(empty.status, 400);

    const bad = await fetch(`${aiBase}/title`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'system', content: 'hi' }] }),
    });
    assert.equal(bad.status, 400);
  });
});

test('title: returns needConfig when AI disabled', async () => {
  await withServer(async ({ aiBase }) => {
    const res = await fetch(`${aiBase}/title`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { needConfig: boolean };
    assert.equal(body.needConfig, true);
  });
});

// ---------- reasoning_content SSE ----------

// 注意：reasoning_content 的 SSE 事件测试在下方用自定义 mock provider 进行，
// 因为 withServer 的 mock provider 不支持 onReasoning 回调。

// ---------- usage SSE ----------

test('chat: SSE includes usage event when provider reports token usage', async () => {
  // 使用自定义 mock provider 支持 onUsage 回调
  const db = createDb(':memory:');
  const app = express();
  app.use(express.json());
  const cfg: AiConfig = { enabled: true, baseURL: 'https://x/v1', apiKey: 'k', model: 'm' };
  app.use(
    '/api/ai',
    aiRoutes(db, () => cfg, {
      createProvider: () => ({
        enabled: true,
        chat: async () => 'ok',
        chatStream: async function* (messages, opts) {
          yield 'ok';
          // 模拟 provider 捕获到 usage 并回调
          opts?.onUsage?.({ prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 });
        },
      }),
    }),
  );
  const srv = await listenForTest(app);
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/ai`;
  try {
    const res = await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    const events = await readSseEvents(res);
    const usageEvents = events.filter((e) => 'usage' in e);
    assert.ok(usageEvents.length > 0, '应包含 usage 事件');
    const usage = usageEvents[0]!.usage as { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    assert.equal(usage.prompt_tokens, 50);
    assert.equal(usage.completion_tokens, 10);
    assert.equal(usage.total_tokens, 60);
  } finally {
    srv.close();
    db.close();
  }
});

// ---------- reasoning_content SSE (with mock provider) ----------

test('chat: SSE includes reasoning event when provider reports reasoning', async () => {
  const db = createDb(':memory:');
  const app = express();
  app.use(express.json());
  const cfg: AiConfig = { enabled: true, baseURL: 'https://x/v1', apiKey: 'k', model: 'm' };
  app.use(
    '/api/ai',
    aiRoutes(db, () => cfg, {
      createProvider: () => ({
        enabled: true,
        chat: async () => 'ok',
        chatStream: async function* (messages, opts) {
          // 先发 reasoning，再发 content
          opts?.onReasoning?.('让我思考...');
          yield '答案是';
          opts?.onReasoning?.('经过分析...');
          yield '42';
        },
      }),
    }),
  );
  const srv = await listenForTest(app);
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/ai`;
  try {
    const res = await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    const events = await readSseEvents(res);
    const reasoningEvents = events.filter((e) => 'reasoning' in e);
    assert.equal(reasoningEvents.length, 2, '应有两个 reasoning 事件');
    const reasoningText = reasoningEvents.map((e) => e.reasoning as string).join('');
    assert.equal(reasoningText, '让我思考...经过分析...');
    // delta 也应正常
    const deltaText = events.filter((e) => 'delta' in e).map((e) => e.delta as string).join('');
    assert.equal(deltaText, '答案是42');
  } finally {
    srv.close();
    db.close();
  }
});

test('assistant: chat injects optional list context, nonexistent list falls back to note', async () => {
  await withServer(
    async ({ db, aiBase, providerChats }) => {
      db.prepare(
        "INSERT INTO problem_lists (user_id, title, source_url) VALUES (1, '二分专题题单', 'https://example.com/list')",
      ).run();
      const listId = (db.prepare('SELECT id FROM problem_lists').get() as { id: number }).id;
      const insItem = db.prepare(
        "INSERT INTO problem_list_items (list_id, platform, problem_key, title, category, position) VALUES (?, 'codeforces', ?, ?, ?, ?)",
      );
      insItem.run(listId, '1900C', 'C. 排序+二分', '二分', 0);
      insItem.run(listId, '1900D', 'D. 二分答案', '二分答案', 1);

      const res = await fetch(`${aiBase}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: '题单里先刷哪道？' }], listId }),
      });
      assert.equal(res.status, 200);
      await readSseReply(res);
      const system = providerChats[0]!.system;
      assert.match(system, /关联的题单/);
      assert.match(system, /二分专题题单/);
      assert.match(system, /1900C/);
      assert.match(system, /共 2 题/);

      // 不存在的题单 → 回退为未关联提示，不阻断对话
      const bad = await fetch(`${aiBase}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], listId: 999 }),
      });
      assert.equal(bad.status, 200);
      await readSseReply(bad);
      assert.match(providerChats[1]!.system, /关联的题单不存在/);
    },
    { enabled: true, reply: 'ok' },
  );
});

test('assistant: chat injects contest review context via contestKey, invalid key rejected', async () => {
  await withServer(
    async ({ db, aiBase, providerChats }) => {
      // CF 题目集全集缓存预热：题目集/标签走零请求路径。
      // （单测绝不能打真实网络；不打桩的话这里会去拉 problemset.problems 全量）
      __resetCfProblemsetForTest();
      db.prepare('INSERT INTO cf_problemset_cache (id, fetched_at, payload) VALUES (1, ?, ?)').run(
        new Date().toISOString(),
        JSON.stringify({
          '1877A': { tags: [], rating: 800, solvedCount: 100, name: 'Rabbits', contestId: 1877, index: 'A' },
          '1877C': {
            tags: ['math', 'number theory'],
            rating: 1200,
            solvedCount: 50,
            name: 'Joyboard',
            contestId: 1877,
            index: 'C',
          },
        }),
      );
      // 一场 CF 比赛的提交（context=contest 触发参赛判定）
      insertNormalized(db, DEFAULT_USER_ID, [
        {
          problem: { platform: 'codeforces', problemKey: '1877A', title: 'Rabbits', tags: [], difficulty: 800 },
          verdict: 'WA',
          submittedAt: '2026-09-20T14:10:00.000Z',
          externalId: 'cf-1',
          context: 'contest',
        },
        {
          problem: { platform: 'codeforces', problemKey: '1877A', title: 'Rabbits', tags: [], difficulty: 800 },
          verdict: 'AC',
          submittedAt: '2026-09-20T14:20:00.000Z',
          externalId: 'cf-2',
          context: 'contest',
        },
      ]);

      const res = await fetch(`${aiBase}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          messages: [{ role: 'user', content: '请复盘这场比赛' }],
          contestKey: 'codeforces:1877',
        }),
      });
      assert.equal(res.status, 200);
      await readSseReply(res);
      const system = providerChats[0]!.system;
      assert.match(system, /关联的比赛（赛后复盘）/);
      assert.match(system, /codeforces:1877|1877A/);
      assert.match(system, /全场 2 题中 AC 1 题、本地无提交 1 题/, '题目集与本地提交明细口径注入');
      assert.match(system, /赛后复盘（仅当上下文包含/, '提示词需带复盘职责说明');
      // 首次复盘先准备正文，包括已 AC 与未提交题，无需等下一轮对话。
      assert.match(system, /## 题面证据/);
      assert.match(system, /首次复盘读取的真实题目/);
      assert.match(system, /"problemKey":"1877A","status":"available"/);
      assert.match(system, /"problemKey":"1877C","status":"available"/);

      // 推导不到的比赛 → 回退为提示文案，不阻断对话
      const missing = await fetch(`${aiBase}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          messages: [{ role: 'user', content: 'hi' }],
          contestKey: 'codeforces:9999',
        }),
      });
      assert.equal(missing.status, 200);
      await readSseReply(missing);
      assert.match(providerChats[1]!.system, /关联的比赛不存在或暂无提交记录/);

      // 非法 key 格式 → 400
      const bad = await fetch(`${aiBase}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          messages: [{ role: 'user', content: 'hi' }],
          contestKey: 'not-a-valid-key!!',
        }),
      });
      assert.equal(bad.status, 400);
    },
    { enabled: true, reply: 'ok', statementHtml: `<script>window.__INITIAL_STATE__ = ${JSON.stringify({ problem: { description: '首次复盘读取的真实题目：给定整数序列求操作次数。'.repeat(10), inputFormat: '输入 n 个整数', outputFormat: '输出操作数' } })};</script>` },
  );
});

// ---------- 截断自动续写（放宽输出长度） ----------

test('chat: finish_reason=length 时自动续写，拼成完整回复且不再报截断', async () => {
  await withServer(
    async ({ aiBase, providerChats }) => {
      const res = await fetch(`${aiBase}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: '给我一个完整模板' }] }),
      });
      assert.equal(res.status, 200);
      const events = await readSseEvents(res);
      const text = events
        .map((e) => (typeof e.delta === 'string' ? e.delta : ''))
        .join('');
      assert.equal(text, '前半段后半段', '续写内容要接在同一条回复后面');
      assert.equal(events.some((e) => e.truncated === true), false, '续写成功后不应再提示截断');

      // 第二次调用必须带着「已输出正文 + 续写指令」，且不再开放工具
      assert.equal(providerChats.length, 2);
      const contMsgs = providerChats[1]!.messages;
      const assistantMsg = contMsgs[contMsgs.length - 2];
      assert.equal(assistantMsg?.role, 'assistant');
      assert.equal(assistantMsg?.content, '前半段');
      assert.match(contMsgs[contMsgs.length - 1]?.content ?? '', /紧接着断点继续往下写|不要重复/);
    },
    { enabled: true, reply: 'x', replies: ['前半段', '后半段'], finishReasons: ['length', 'stop'] },
  );
});

test('chat: 连续截断用尽续写次数后仍标记 truncated（保留已输出内容）', async () => {
  await withServer(
    async ({ aiBase }) => {
      const res = await fetch(`${aiBase}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: '长文' }] }),
      });
      assert.equal(res.status, 200);
      const events = await readSseEvents(res);
      const text = events
        .map((e) => (typeof e.delta === 'string' ? e.delta : ''))
        .join('');
      assert.equal(text, 'abcd'); // 首轮 + 3 次续写
      assert.equal(events.some((e) => e.truncated === true), true);
    },
    { enabled: true, reply: 'x', replies: ['a', 'b', 'c', 'd'], finishReasons: ['length', 'length', 'length', 'length'] },
  );
});

test('chat: 续写失败时保留已输出内容并仍标记 truncated（不再伪装正常结束）', async () => {
  await withServer(
    async ({ aiBase }) => {
      const res = await fetch(`${aiBase}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: '长文' }] }),
      });
      assert.equal(res.status, 200);
      const events = await readSseEvents(res);
      const text = events
        .map((e) => (typeof e.delta === 'string' ? e.delta : ''))
        .join('');
      assert.equal(text, '前半段');
      assert.equal(events.some((e) => e.truncated === true), true, '续写失败必须告知前端回复仍被截断');
    },
    { enabled: true, reply: 'x', replies: ['前半段'], finishReasons: ['length'], throwCalls: [1] },
  );
});
