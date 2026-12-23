import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AiProvider, nextContinuationMaxTokens, type ToolCall } from '../src/ai/provider.ts';
import { anthropicUrl } from '../src/ai/anthropicProvider.ts';

const cfg = {
  enabled: true,
  protocol: 'anthropic' as const,
  apiKey: 'key',
  model: 'claude-test',
  baseURL: 'https://example.org/proxy/v1/messages',
};

test('Anthropic 兼容：端点、认证、系统提示和工具结果', async () => {
  assert.equal(anthropicUrl(cfg.baseURL, 'models'), 'https://example.org/proxy/v1/models');
  assert.equal(anthropicUrl('https://example.org'), 'https://example.org/v1/messages');
  const ai = new AiProvider(cfg, async (url, init) => {
    assert.equal(url, cfg.baseURL);
    assert.equal(new Headers(init?.headers).get('x-api-key'), 'key');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.system, 'rules');
    assert.equal(body.messages[1].content[0].type, 'tool_use');
    assert.equal(body.messages[2].content[0].tool_use_id, 't');
    return Response.json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
  });
  assert.equal(
    await ai.chat([
      { role: 'system', content: 'rules' },
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 't', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
      },
      { role: 'tool', content: 'done', tool_call_id: 't' },
    ]),
    'ok',
  );
});

test('工具参数异常时保留原始参数供路由校验，回传错误不影响同轮其他工具', async () => {
  const calls: ToolCall[] = [];
  const ai = new AiProvider(cfg, async (_url, init) => {
    const { messages } = JSON.parse(String(init?.body));
    if (messages.length === 1) {
      return Response.json({
        stop_reason: 'tool_use',
        content: [
          { type: 'tool_use', id: 'bad', name: 'lookup', input: null },
          { type: 'tool_use', id: 'ok', name: 'lookup', input: { id: 7 } },
        ],
      });
    }
    const [bad, good] = messages[1].content;
    assert.deepEqual(bad.input, {});
    assert.deepEqual(good.input, { id: 7 });
    const [error, result] = messages[2].content;
    assert.equal(error.tool_use_id, 'bad');
    assert.equal(error.is_error, true);
    assert.equal(error.content[0].text, '参数格式错误');
    assert.equal(result.tool_use_id, 'ok');
    assert.equal(result.is_error, undefined);
    return Response.json({ content: [{ type: 'text', text: '继续' }], stop_reason: 'end_turn' });
  });
  const user = { role: 'user' as const, content: '查询' };
  await ai.chat([user], { onFinish: (_, tools) => calls.push(...(tools ?? [])) });
  assert.equal(calls[0].function.arguments, 'null');
  for (const raw of ['null', '[]', '{"id":']) {
    calls[0].function.arguments = raw;
    const reply = await ai.chat([
      user,
      { role: 'assistant', content: '', tool_calls: calls },
      { role: 'tool', tool_call_id: 'bad', content: '参数格式错误' },
      { role: 'tool', tool_call_id: 'ok', content: '完成' },
    ]);
    assert.equal(reply, '继续');
    assert.equal(calls[0].function.arguments, raw);
  }
});

test('Anthropic 兼容：流式文本、工具参数与用量', async () => {
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 10 } } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', name: 'lookup', id: 't' } },
    ...['{"id":', '1}'].map((partial_json) => ({
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'input_json_delta', partial_json },
    })),
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } },
    { type: 'message_stop' },
  ];
  const ai = new AiProvider(
    cfg,
    async () => new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('')),
  );
  let calls: ToolCall[] = [];
  let total = 0;
  let text = '';
  for await (const chunk of ai.chatStream([{ role: 'user', content: 'hello' }], {
    onUsage: (usage) => {
      total = usage.total_tokens;
    },
    onFinish: (reason, tools) => {
      assert.equal(reason, 'tool_calls');
      calls = tools ?? [];
    },
  }))
    text += chunk;
  assert.equal(text, '你好');
  assert.equal(total, 13);
  assert.equal(calls[0].function.arguments, '{"id":1}');
});

test('流式响应跨 UTF-8 分片，保留缓存计费与截断状态', async () => {
  const bytes = new TextEncoder().encode(
    [
      { type: 'message_start', message: { usage: { input_tokens: 2, cache_read_input_tokens: 5 } } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '算法' } },
      { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]
      .map((event) => 'data: ' + JSON.stringify(event))
      .join('\r\n\r\n'),
  );
  const ai = new AiProvider(
    cfg,
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
            controller.close();
          },
        }),
      ),
  );
  let reason: string | null = null;
  let tokens = 0;
  let text = '';
  for await (const part of ai.chatStream([], {
    onFinish(value) {
      reason = value;
    },
    onUsage(usage) {
      tokens = usage.total_tokens;
    },
  }))
    text += part;
  assert.equal(text, '算法');
  assert.equal(reason, 'length');
  assert.equal(tokens, 8);
});

test('异常断流不能当作正常完成', async () => {
  const ai = new AiProvider(cfg, async () => new Response('data: {"type":"ping"}\n\n'));
  await assert.rejects(ai.chatStream([]).next(), /提前中断/);
});

test('流式服务返回错误时透传消息', async () => {
  const ai = new AiProvider(
    cfg,
    async () => new Response('data: {"type":"error","error":{"message":"overloaded"}}\n\n'),
  );
  await assert.rejects(ai.chatStream([]).next(), /overloaded/);
});

test('Anthropic 兼容：temperature 默认与 OpenAI 路径同口径，并透传调用方低温度', async () => {
  const temps: number[] = [];
  const chatAi = new AiProvider(cfg, async (_url, init) => {
    temps.push(JSON.parse(String(init?.body)).temperature);
    return Response.json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
  });
  await chatAi.chat([{ role: 'user', content: 'a' }]);
  await chatAi.chat([{ role: 'user', content: 'a' }], { temperature: 0.1 });
  assert.deepEqual(temps, [0.2, 0.1]);
  const streamAi = new AiProvider(cfg, async (_url, init) => {
    temps.push(JSON.parse(String(init?.body)).temperature);
    return new Response('data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\ndata: {"type":"message_stop"}\n\n');
  });
  for await (const chunk of streamAi.chatStream([{ role: 'user', content: 'a' }], { temperature: 0.3 })) void chunk;
  assert.deepEqual(temps, [0.2, 0.1, 0.3]);
});

test('Anthropic 兼容：200 + error 体与空回复显式报错', async () => {
  const errorAi = new AiProvider(cfg, async () =>
    Response.json({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }),
  );
  await assert.rejects(errorAi.chat([{ role: 'user', content: 'hi' }]), /Anthropic 返回错误：Overloaded/);
  const emptyAi = new AiProvider(cfg, async () =>
    Response.json({ content: [{ type: 'text', text: '   ' }], stop_reason: 'end_turn' }),
  );
  await assert.rejects(emptyAi.chat([{ role: 'user', content: 'hi' }]), /Anthropic 返回空内容/);
});

test('流式响应跳过无法解析的数据行，仍按 message_stop 正常完成', async () => {
  const body =
    [
      'data: {broken',
      'data: ' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '正常' } }),
      'data: ' + JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }),
      'data: ' + JSON.stringify({ type: 'message_stop' }),
    ].join('\n\n') + '\n\n';
  const ai = new AiProvider(cfg, async () => new Response(body));
  let text = '';
  for await (const chunk of ai.chatStream([{ role: 'user', content: 'hi' }])) text += chunk;
  assert.equal(text, '正常');
});

test('截断续写上限：Anthropic 以模型输出上限封顶，其它协议沿用 384K 硬顶', () => {
  const claude45 = { protocol: 'anthropic' as const, model: 'claude-sonnet-4-5', maxTokens: 64000 };
  assert.equal(nextContinuationMaxTokens(8192, claude45), 16384);
  assert.equal(nextContinuationMaxTokens(64000, claude45), 64000, '到达模型上限后不再翻倍');
  const claude46 = { protocol: 'anthropic' as const, model: 'claude-sonnet-4-6', maxTokens: 128000 };
  assert.equal(nextContinuationMaxTokens(32768, claude46), 65536);
  assert.equal(nextContinuationMaxTokens(128000, claude46), 128000);
  // 认不出的模型：不超过当前解析档位（契约：首轮能发出去的值，续写不能突然超限）
  assert.equal(
    nextContinuationMaxTokens(8192, { protocol: 'anthropic', model: 'custom-alias', maxTokens: 8192 }),
    8192,
  );
  assert.equal(
    nextContinuationMaxTokens(65536, { protocol: 'anthropic', model: 'custom-alias', maxTokens: 131072 }),
    131072,
  );
  // 其它协议（OpenAI 兼容）维持既有行为
  assert.equal(nextContinuationMaxTokens(65536, { protocol: undefined, model: 'deepseek-flash' }), 131072);
  assert.equal(nextContinuationMaxTokens(384000, { protocol: 'chat', model: 'deepseek-flash' }), 393216);
});
