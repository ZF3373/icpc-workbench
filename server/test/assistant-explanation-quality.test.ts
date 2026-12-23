import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { listenForTest } from './test-listen.ts';
import { createDb } from '../src/db/index.ts';
import { aiRoutes } from '../src/routes/ai.ts';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('AI 助手提示词覆盖讲解质量红线', () => {
  const prompt = fs.readFileSync(path.join(serverRoot, 'src', 'ai', 'assistant-prompt.md'), 'utf8');
  for (const phrase of [
    '讲解质量红线',
    '变量字典表',
    '符号 / 下标范围 / 中文含义 / 取值范围',
    '同一对象全程固定一个叫法',
    '措辞与公式严格对应',
    '当且仅当 / 必然 / 总是 / 一定',
    '条件 → 结论',
    '逐项对照表',
    '原下标 / 新下标 / 对应取值 / 累加结果',
    '每个求和显式写出项数并给出来源',
    '能在数轴上指出位置',
    '先动机，后做法',
    '为什么需要它',
    '关键步骤后用一句话小结',
    '抽象结论后面紧跟一个具体数值算例',
    '这里略',
    '这是等价但更啰嗦的实现',
    '没有真正读到题解正文',
    '未经题解验证',
    '还是不懂',
    '一次只拆一步',
    '卡在哪一句直接指出来',
  ]) {
    assert.ok(prompt.includes(phrase), `AI 助手提示词缺少：${phrase}`);
  }
  assert.ok(
    prompt.indexOf('### 讲解质量红线') < prompt.indexOf('### 完整讲解的推进'),
    '讲解质量红线应位于讲解流程之前，作为前置硬约束',
  );
});

test('普通与交互讲解请求都注入讲解质量红线，交互模式额外追加画板降级指令', async () => {
  const db = createDb(':memory:');
  const systems: string[] = [];
  const app = express();
  app.use(express.json());
  app.use(
    '/api/ai',
    aiRoutes(
      db,
      () => ({ enabled: true, baseURL: 'https://x/v1', apiKey: 'k', model: 'm' }),
      {
        fetchContests: async () => ({ contests: [], failures: {} }),
        createProvider: () => ({
          enabled: true,
          chat: async () => 'ok',
          chatStream: async function* (messages) {
            systems.push(String(messages[0]?.content ?? ''));
            yield 'ok';
          },
        }),
      },
    ),
  );
  const srv = await listenForTest(app);
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/ai`;
  try {
    for (const lectureMode of [false, true]) {
      const res = await fetch(`${base}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          messages: [{ role: 'user', content: '这题我还是不懂' }],
          lectureMode,
        }),
      });
      assert.equal(res.status, 200);
      await res.text();
    }
    assert.match(systems[0]!, /讲解质量红线/);
    assert.match(systems[0]!, /卡在哪一句直接指出来/);
    assert.doesNotMatch(systems[0]!, /交互讲解同样执行主提示词的/);
    assert.match(systems[1]!, /讲解质量红线/);
    assert.match(systems[1]!, /交互讲解同样执行主提示词的/);
    assert.match(systems[1]!, /立刻降到最具体的数值例子/);
  } finally {
    srv.close();
    db.close();
  }
});
