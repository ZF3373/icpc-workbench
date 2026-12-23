import type { AiConfig } from '../config.ts';
import type { ChatMessage, ChatOptions, ToolCall } from './provider.ts';

interface AnthropicDeps {
  fetchFn?: typeof fetch;
}

type Resource = 'messages' | 'models';
type Block =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'thinking'; thinking: string };

interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

interface Message {
  content: Block[];
  usage?: Usage;
  stop_reason?: string;
}

type Delta =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; thinking: string }
  | { type: 'input_json_delta'; partial_json: string };

type MessageEvent =
  | { type: 'message_start'; message: Message }
  | { type: 'content_block_start'; index: number; content_block: Block }
  | { type: 'content_block_delta'; index: number; delta: Delta }
  | { type: 'message_delta'; delta: { stop_reason?: string }; usage?: Usage }
  | { type: 'message_stop' }
  | { type: 'error'; error?: { message?: string } };

export function anthropicUrl(baseURL: string, resource: Resource = 'messages'): string {
  const root = baseURL
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/(messages|models)$/, '');
  return root + (root.endsWith('/v1') ? '/' : '/v1/') + resource;
}

/** 探测、模型目录和对话共用鉴权。禁止重定向，避免自定义密钥头被转发。 */
export function anthropicRequest(
  cfg: AiConfig,
  resource: Resource,
  init: RequestInit,
  fetchFn = fetch,
  query?: Record<string, string>,
) {
  const base = anthropicUrl(cfg.baseURL, resource);
  return fetchFn(query && Object.keys(query).length > 0 ? `${base}?${new URLSearchParams(query)}` : base, {
    ...init,
    redirect: 'error',
    headers: {
      'x-api-key': cfg.apiKey,
      'anthropic-version': '2023-06-01',
      ...(resource === 'messages' ? { 'Content-Type': 'application/json' } : {}),
    },
  });
}

// 路由已拒绝非法参数并生成工具错误结果。回放历史时仍需提供合法的 tool_use.input。
function historyToolInput(raw: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // 仅在回传历史时修复格式，原始参数保留给执行层校验。
  }
}

function conversation(messages: ChatMessage[]) {
  const system: string[] = [];
  const invalidCalls = new Set<string>();
  const turns: { role: string; content: object[] }[] = [];
  for (const m of messages) {
    const parts = typeof m.content === 'string' ? [{ type: 'text' as const, text: m.content }] : m.content;
    if (m.role === 'system') {
      for (const part of parts) if (part.type === 'text') system.push(part.text);
      continue;
    }
    const content: object[] = [];
    for (const part of parts) {
      if (part.type === 'text') {
        if (part.text.trim()) content.push(part);
      } else if (part.type === 'image_url') {
        const url = part.image_url.url;
        const data = /^data:(image\/[^;]+);base64,(.+)$/.exec(url);
        content.push({
          type: 'image',
          source: data ? { type: 'base64', media_type: data[1], data: data[2] } : { type: 'url', url },
        });
      } else throw new Error('Anthropic 兼容模式暂不支持文件引用');
    }
    for (const call of m.tool_calls ?? []) {
      const input = historyToolInput(call.function.arguments);
      if (!input) invalidCalls.add(call.id);
      content.push({
        type: 'tool_use',
        id: call.id,
        name: call.function.name,
        input: input ?? {},
      });
    }
    if (m.role === 'tool') {
      const result = {
        type: 'tool_result',
        tool_use_id: m.tool_call_id,
        content,
        ...(m.tool_call_id && invalidCalls.has(m.tool_call_id) ? { is_error: true } : {}),
      };
      const last = turns.at(-1);
      if (last?.role === 'user') last.content.push(result);
      else turns.push({ role: 'user', content: [result] });
    } else if (content.length) turns.push({ role: m.role, content });
  }
  return { system: system.join('\n\n') || undefined, messages: turns };
}

function buildPayload(cfg: AiConfig, messages: ChatMessage[], opts: ChatOptions, stream: boolean) {
  return {
    model: cfg.model,
    ...conversation(messages),
    stream,
    max_tokens: opts.maxTokens ?? cfg.maxTokens ?? 8192,
    // Anthropic 默认 temperature=1.0；与 OpenAI 兼容路径保持同一口径，并透传调用方要求。
    temperature: opts.temperature ?? 0.2,
    tools: opts.tools?.length
      ? opts.tools.map(({ function: f }) => ({
          name: f.name,
          description: f.description,
          input_schema: f.parameters,
        }))
      : undefined,
  };
}

async function send(
  cfg: AiConfig,
  payload: ReturnType<typeof buildPayload>,
  signal: AbortSignal,
  deps: AnthropicDeps,
) {
  const res = await anthropicRequest(
    cfg,
    'messages',
    {
      method: 'POST',
      signal,
      body: JSON.stringify(payload),
    },
    deps.fetchFn,
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);
  return res;
}

function toolCall(block: Extract<Block, { type: 'tool_use' }>): ToolCall {
  return {
    id: block.id,
    type: 'function',
    function: { name: block.name, arguments: JSON.stringify(block.input === undefined ? {} : block.input) },
  };
}

function finish(opts: ChatOptions, reason: string | undefined, calls: ToolCall[], usage?: Usage) {
  if (usage) {
    const cached = usage.cache_read_input_tokens ?? 0;
    const prompt = (usage.input_tokens ?? 0) + cached + (usage.cache_creation_input_tokens ?? 0);
    const output = usage.output_tokens ?? 0;
    opts.onUsage?.({
      prompt_tokens: prompt,
      completion_tokens: output,
      total_tokens: prompt + output,
      prompt_tokens_details: { cached_tokens: cached },
    });
  }
  const stop = reason === 'tool_use' ? 'tool_calls' : reason === 'max_tokens' ? 'length' : 'stop';
  opts.onFinish?.(stop, calls.length ? calls : undefined);
}

export async function anthropicChat(
  cfg: AiConfig,
  messages: ChatMessage[],
  opts: ChatOptions,
  deps: AnthropicDeps = {},
): Promise<string> {
  const timeout = AbortSignal.timeout(cfg.timeoutMs ?? 120_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const res = await send(cfg, buildPayload(cfg, messages, opts, false), signal, deps);
  const data = (await res.json()) as Message & { type?: string; error?: { message?: string } };
  // 部分网关以 HTTP 200 + error 体返回失败：必须显式抛错，不能静默当空回复。
  if (data?.type === 'error' || data?.error) {
    throw new Error(`Anthropic 返回错误：${data.error?.message ?? JSON.stringify(data.error ?? data).slice(0, 200)}`);
  }
  if (!Array.isArray(data?.content)) throw new Error('Anthropic 响应缺少 content 数组');
  const calls: ToolCall[] = [];
  let text = '';
  for (const block of data.content) {
    if (block.type === 'text') text += block.text;
    if (block.type === 'tool_use') calls.push(toolCall(block));
    if (block.type === 'thinking') opts.onReasoning?.(block.thinking);
  }
  if (calls.length === 0 && !text.trim()) throw new Error('Anthropic 返回空内容');
  finish(opts, data.stop_reason, calls, data.usage);
  return text;
}

/** 解码跨网络分片的 SSE 数据行。空闲计时只覆盖读取，不包含下游处理时间。 */
async function* readEvents(body: ReadableStream<Uint8Array>, stallMs: number): AsyncGenerator<MessageEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let stalled = false;
  try {
    while (true) {
      const timer = setTimeout(() => {
        stalled = true;
        void reader.cancel().catch(() => {});
      }, stallMs);
      const { done, value } = await reader.read().finally(() => clearTimeout(timer));
      if (stalled) throw new Error('Anthropic 响应流读取超时');
      const lines = (pending + decoder.decode(value, { stream: !done })).split('\n');
      pending = done ? '' : lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        // 单条无法解析的数据行（网关噪音/畸形帧）直接跳过；若因此缺少 message_stop，
        // 上层仍会按「流提前中断」报错，不会把半截输出当正常完成。
        let event: MessageEvent;
        try {
          event = JSON.parse(data) as MessageEvent;
        } catch {
          continue;
        }
        yield event;
      }
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function* anthropicChatStream(
  cfg: AiConfig,
  messages: ChatMessage[],
  opts: ChatOptions,
  deps: AnthropicDeps = {},
): AsyncGenerator<string, void, void> {
  const controller = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs ?? 120_000);
  const res = await send(cfg, buildPayload(cfg, messages, opts, true), signal, deps).finally(() =>
    clearTimeout(timer),
  );
  if (!res.body) throw new Error('Anthropic 返回了空响应');
  const calls = new Map<number, ToolCall>();
  const fragments = new Map<number, string>();
  let usage: Usage | undefined;
  let reason: string | undefined;
  for await (const event of readEvents(res.body, opts.stallTimeoutMs ?? 120_000)) {
    switch (event.type) {
      case 'error':
        throw new Error(event.error?.message || 'Anthropic 请求失败');
      case 'message_start':
        usage = event.message.usage;
        break;
      case 'content_block_start': {
        const block = event.content_block;
        if (block.type === 'tool_use') calls.set(event.index, toolCall(block));
        if (block.type === 'text' && block.text) yield block.text;
        break;
      }
      case 'content_block_delta': {
        const { index, delta } = event;
        if (delta.type === 'text_delta') yield delta.text;
        if (delta.type === 'thinking_delta') opts.onReasoning?.(delta.thinking);
        if (delta.type === 'input_json_delta')
          fragments.set(index, (fragments.get(index) ?? '') + delta.partial_json);
        break;
      }
      case 'message_delta':
        reason = event.delta.stop_reason ?? reason;
        usage = { ...usage, ...event.usage };
        break;
      case 'message_stop':
        for (const [index, call] of calls)
          call.function.arguments = fragments.get(index) || call.function.arguments;
        finish(opts, reason, [...calls.values()], usage);
        return;
    }
  }
  throw new Error('Anthropic 响应流提前中断');
}
