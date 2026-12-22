import type { AiConfig } from '../config.ts';
import { anthropicRequest } from './anthropicProvider.ts';
import { chatUrl } from './provider.ts';

/** 设置页只负责校验配置。这里统一处理 HTTP 提供商的模型目录和最小对话探测。 */
function request(cfg: AiConfig, resource: 'models' | 'messages', init: RequestInit) {
  if (cfg.protocol === 'anthropic') return anthropicRequest(cfg, resource, init);
  const url = resource === 'models' ? modelsUrl(cfg.baseURL) : chatUrl(cfg.baseURL);
  return fetch(url, {
    ...init,
    headers: {
      ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
      ...(resource === 'messages' ? { 'Content-Type': 'application/json' } : {}),
    },
  });
}

/** baseURL → /models 地址：容忍用户把完整 chat/completions 端点粘进 baseURL。 */
function modelsUrl(base: string): string {
  const trimmed = base.replace(/\/+$/, '');
  const root = trimmed.endsWith('/chat/completions')
    ? trimmed.slice(0, -'/chat/completions'.length)
    : trimmed;
  return `${root}/models`;
}

interface ModelCatalog {
  ids: string[];
  caps: Record<string, { maxTokens?: number; contextWindow?: number }>;
}

function capsOfModelEntry(m: Record<string, unknown>): { maxTokens?: number; contextWindow?: number } {
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
  const asRecord = (v: unknown): Record<string, unknown> | undefined =>
    v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;
  const nested = [
    asRecord(m.top_provider) ?? asRecord(m.topProvider),
    asRecord(m.model_info) ?? asRecord(m.modelInfo),
    m,
  ].filter((x): x is Record<string, unknown> => x !== undefined);
  const read = (keys: string[]): number | undefined => {
    for (const o of nested) {
      for (const k of keys) {
        const v = num(o[k]);
        if (v !== undefined) return v;
      }
    }
    return undefined;
  };
  const contextWindow = read(['context_length', 'context_window', 'context']);
  const maxTokens = read(['max_completion_tokens', 'completion_output_tokens', 'max_output_tokens']);
  return {
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
}

export async function fetchModelCatalog(cfg: AiConfig): Promise<ModelCatalog> {
  const res = await request(cfg, 'models', {
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
  }
  const payload: unknown = await res.json().catch(() => {
    throw new Error('响应不是合法 JSON');
  });
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { data?: unknown })?.data)
      ? (payload as { data: unknown[] }).data
      : Array.isArray((payload as { models?: unknown })?.models)
        ? (payload as { models: unknown[] }).models
        : [];
  const caps: ModelCatalog['caps'] = {};
  const ids = list
    .map((m) => {
      if (typeof m === 'string') return m;
      if (typeof m !== 'object' || m === null) return undefined;
      const entry = m as Record<string, unknown>;
      const id = entry.id ?? entry.name;
      if (typeof id !== 'string' || id.trim() === '') return undefined;
      const modelCaps = capsOfModelEntry(entry);
      if (modelCaps.maxTokens !== undefined || modelCaps.contextWindow !== undefined) {
        caps[id.trim()] = modelCaps;
      }
      return id;
    })
    .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
    .map((id) => id.trim());
  return { ids: [...new Set(ids)].sort((a, b) => a.localeCompare(b)), caps };
}

export async function probeChat(cfg: AiConfig): Promise<string> {
  const res = await request(cfg, 'messages', {
    method: 'POST',
    body: JSON.stringify({
      ...(cfg.model ? { model: cfg.model } : {}),
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
  }
  return cfg.protocol === 'anthropic' ? 'messages' : 'chat/completions';
}
