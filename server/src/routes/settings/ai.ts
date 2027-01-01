/**
 * /api/settings/ai/* 子路由：提供商列表、连接测试、模型目录、ChatGPT 登录、自定义提示词。
 *
 * 从原 settings.ts 拆出（原文件 1600+ 行，AI 一块占一半）。行为不变；
 * 模型目录查询和最小对话探测共用提供商的鉴权方式。
 */
import { Router } from 'express';
import { AI_CUSTOM_PROMPTS_MAX_TOTAL_CHARS, presetHeaders } from '../../../../shared/src/index.ts';
import {
  AI_PROVIDER_MODELS_MAX,
  guessModelCaps,
  isChatgptProtocol,
  isKeylessProtocol,
  normalizeAiProtocol,
  isSearchEngineId,
  normalizeEngineKeys,
  SEARCH_ENGINE_IDS,
  type SearchProvidersConfig,
} from '../../../../shared/src/index.ts';
import type { AiProviderConfig, AiProviderView } from '../../../../shared/src/index.ts';
import type { Db } from '../../db/index.ts';
import type { SettingLookup } from '../../db/settings.ts';
import { sendRouteError } from '../routeError.ts';
import { asyncHandler } from '../../asyncHandler.ts';
import {
  aiConfigFromDb,
  saveAiConfig,
  readAiProviders,
  activeProviderIdOf,
  saveAiProviders,
  readSearchProvidersConfig,
  saveSearchProvidersConfig,
  globalAiTuning,
  type AiConfig,
  type AppConfig,
} from '../../config.ts';
import { listPluginAiProviders, listReviewSchedulers } from '../../plugins/runtime.ts';
import { CUSTOM_PROMPTS_KEY, readCustomPrompts } from '../../ai/customPrompts.ts';
import { chatUrl } from '../../ai/provider.ts';
import { anthropicRequest } from '../../ai/anthropicProvider.ts';
import { codexProviderTest } from '../../ai/codexProvider.ts';
import {
  clearChatgptCredential,
  ensureChatgptHostId,
  listChatgptPlanModels,
  pollChatgptLogin,
  readChatgptCredential,
  revokeChatgptCredential,
  saveChatgptCredential,
  startChatgptLogin,
} from '../../ai/chatgptAuth.ts';
import { chatgptChat } from '../../ai/chatgptProvider.ts';
import { maskSecret } from './shared.ts';

/** 单个提供商的前端视图：剥离密钥原文，只带打码版供「已配置 xxx」回显。 */
function providerView(p: AiProviderConfig): AiProviderView {
  return {
    id: p.id,
    name: p.name,
    baseURL: p.baseURL,
    model: p.model,
    hasApiKey: Boolean(p.apiKey),
    apiKeyMasked: maskSecret(p.apiKey),
    ...(p.maxTokens !== undefined ? { maxTokens: p.maxTokens } : {}),
    ...(p.contextWindow !== undefined ? { contextWindow: p.contextWindow } : {}),
    ...(p.models !== undefined ? { models: p.models } : {}),
    ...(p.protocol !== undefined ? { protocol: p.protocol } : {}),
    ...(p.proxy !== undefined ? { proxy: p.proxy } : {}),
  };
}

/**
 * 组装回传给前端的 `ai` 配置块（GET / 与 POST /ai 共用）。秘密原文绝不回传。
 */
export function aiSettingsView(
  db: Db,
  config: AppConfig,
  read?: SettingLookup,
): { ai: Record<string, unknown> } {
  const savedAi = aiConfigFromDb(db, config, read);
  const providers = readAiProviders(db, config, read);
  const global = globalAiTuning(db, config, read);
  const search = readSearchProvidersConfig(db, config, read);
  const chatgptStatus = readChatgptCredential(db, config, read);
  return {
    ai: {
      ...savedAi,
      apiKey: '',
      searchApiKey: '',
      searchProviders: undefined,
      chatgpt: undefined,
      chatgptLoggedIn: Boolean(chatgptStatus?.accessToken),
      ...(chatgptStatus?.email ? { chatgptEmail: chatgptStatus.email } : {}),
      ...(chatgptStatus ? { chatgptExpiresAt: chatgptStatus.expiresAt } : {}),
      searchOrder: search?.order ?? [],
      searchKeyStats: SEARCH_ENGINE_IDS.flatMap((engine) => {
        const keys = search?.keys[engine] ?? [];
        return keys.length ? [{ engine, keysMasked: keys.map(maskSecret) }] : [];
      }),
      apiKeyMasked: maskSecret(savedAi.apiKey),
      searchApiKeyMasked: maskSecret(savedAi.searchApiKey),
      hasApiKey: Boolean(savedAi.apiKey),
      hasSearchApiKey: Boolean(savedAi.searchApiKey),
      apiKeyFromEnv: Boolean((process.env.AI_API_KEY ?? '').trim()),
      activeProviderId: activeProviderIdOf(db, providers, read),
      providers: providers.map(providerView),
      pluginProviders: listPluginAiProviders().map((p) => ({
        id: p.id,
        label: p.label,
        defaultBaseUrl: p.defaultBaseUrl ?? '',
        openAiCompatible: p.openAiCompatible,
        models: p.models ?? [],
      })),
      reviewSchedulers: [
        { id: 'ladder', label: '固定阶梯' },
        { id: 'fsrs', label: 'FSRS' },
        ...listReviewSchedulers().map((s) => ({ id: s.id, label: s.label })),
      ],
      ...(global.maxTokens !== undefined ? { globalMaxTokens: global.maxTokens } : {}),
      ...(global.contextWindow !== undefined ? { globalContextWindow: global.contextWindow } : {}),
    },
  };
}

/** baseURL 的「源」（协议 + 主机 + 端口）；非法 URL 返回 null（一律按「不同源」处理）。 */
function baseUrlOrigin(url: string): string | null {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

/**
 * 组装待测配置：body 值优先，缺省回退已保存配置。
 * ⚠ 已保存的 apiKey 只在「测试目标与其来源配置同源」时复用（防 DNS rebinding 送 Key）。
 */
function effectiveAiConfig(
  db: Db,
  config: AppConfig,
  b: {
    providerId?: unknown;
    baseURL?: unknown;
    apiKey?: unknown;
    model?: unknown;
    protocol?: unknown;
    proxy?: unknown;
  },
): { cfg: AiConfig; blockedSavedKeyReuse: boolean } {
  const saved = aiConfigFromDb(db, config);
  let baseURL = saved.baseURL;
  let apiKey = saved.apiKey;
  let model = saved.model;
  let protocol: AiConfig['protocol'] = saved.protocol;
  let proxy: string | undefined;
  let pidMatched = false;
  const pid = typeof b.providerId === 'string' ? b.providerId.trim() : '';
  if (pid) {
    const p = readAiProviders(db, config).find((x) => x.id === pid);
    if (p) {
      pidMatched = true;
      baseURL = p.baseURL;
      apiKey = (process.env.AI_API_KEY ?? p.apiKey).trim();
      model = p.model;
      protocol = p.protocol;
      proxy = p.proxy;
    }
  }
  // HTTP 草稿允许在保存前切换协议。已存的免密钥登录方式由 providerId 决定。
  if (b.protocol !== undefined) {
    const draftProtocol = normalizeAiProtocol(b.protocol);
    if (draftProtocol === b.protocol && (!pidMatched || !isKeylessProtocol(draftProtocol))) {
      protocol = draftProtocol;
    }
  }
  const pick = (v: unknown, fallback: string): string =>
    typeof v === 'string' && v.trim() !== '' ? v.trim() : fallback;
  const effectiveBaseURL = pick(b.baseURL, baseURL);
  const effectiveProxy = pick(b.proxy, proxy ?? '');
  const origin = baseUrlOrigin(effectiveBaseURL);
  const sameOrigin = origin !== null && origin === baseUrlOrigin(baseURL);
  const providedKey = pick(b.apiKey, '');
  const chatgpt = protocol === 'chatgpt' ? (readChatgptCredential(db, config) ?? undefined) : undefined;
  return {
    cfg: {
      enabled: saved.enabled,
      baseURL: effectiveBaseURL,
      apiKey: providedKey !== '' ? providedKey : sameOrigin ? apiKey : '',
      model: pick(b.model, model),
      ...(protocol ? { protocol } : {}),
      ...(effectiveProxy ? { proxy: effectiveProxy } : {}),
      ...(chatgpt ? { chatgpt } : {}),
    },
    blockedSavedKeyReuse: providedKey === '' && !sameOrigin && apiKey !== '',
  };
}

function requestProvider(
  cfg: AiConfig,
  resource: 'models' | 'messages',
  init: RequestInit,
  query?: Record<string, string>,
) {
  if (cfg.protocol === 'anthropic') return anthropicRequest(cfg, resource, init, fetch, query);
  const url = resource === 'models' ? modelsUrl(cfg.baseURL) : chatUrl(cfg.baseURL);
  return fetch(url, {
    ...init,
    headers: {
      ...presetHeaders(cfg.baseURL),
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

async function fetchModelCatalog(cfg: AiConfig): Promise<ModelCatalog> {
  const items: unknown[] = [];
  let after: string | undefined;
  // Anthropic List Models 默认 20 条/页，需按 has_more + last_id（after 游标）翻页取全；
  // 其它协议保持单次查询。最多 20 页（limit=1000 时足以覆盖一切正常目录），防异常网关死循环。
  for (let page = 0; page < 20; page++) {
    const query = cfg.protocol === 'anthropic' ? { limit: '1000', ...(after ? { after } : {}) } : undefined;
    const res = await requestProvider(cfg, 'models', { signal: AbortSignal.timeout(15_000) }, query);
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
    items.push(...list);
    const meta = payload as { has_more?: unknown; last_id?: unknown } | null;
    if (
      cfg.protocol !== 'anthropic' ||
      meta?.has_more !== true ||
      typeof meta.last_id !== 'string' ||
      !meta.last_id ||
      meta.last_id === after
    ) {
      break;
    }
    after = meta.last_id;
  }
  const caps: ModelCatalog['caps'] = {};
  const ids = items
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

async function probeChat(cfg: AiConfig): Promise<string> {
  const res = await requestProvider(cfg, 'messages', {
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

export function aiSettingsRoutes(db: Db, config: AppConfig): Router {
  const r = Router();

  r.get('/ai/custom-prompts', (_req, res) => res.json(readCustomPrompts(db)));
  r.post('/ai/custom-prompts', (req, res) => {
    const prompts: unknown = req.body?.prompts;
    if (
      !Array.isArray(prompts) ||
      prompts.length > 50 ||
      prompts.some(
        (p) =>
          !p ||
          typeof p.title !== 'string' ||
          !p.title.trim() ||
          p.title.length > 100 ||
          typeof p.content !== 'string' ||
          !p.content.trim() ||
          p.content.length > 20000 ||
          (p.enabled !== undefined && typeof p.enabled !== 'boolean'),
      )
    ) {
      return res.status(400).json({ error: '最多 50 条提示词，每条标题需为 1–100 字，内容需为 1–20000 字' });
    }
    const activeChars = prompts.reduce(
      (total, prompt) => total + (prompt.enabled === false ? 0 : prompt.content.trim().length),
      0,
    );
    if (activeChars > AI_CUSTOM_PROMPTS_MAX_TOTAL_CHARS) {
      return res.status(400).json({ error: `已启用提示词总量不能超过 ${AI_CUSTOM_PROMPTS_MAX_TOTAL_CHARS.toLocaleString()} 字，请关闭部分条目` });
    }
    const value = prompts.map((p) => ({
      title: p.title.trim(),
      content: p.content.trim(),
      ...(p.enabled === false ? { enabled: false } : {}),
    }));
    db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(CUSTOM_PROMPTS_KEY, JSON.stringify(value));
    res.json(value);
  });

  // POST /api/settings/ai —— 见原 settings.ts 同名端点注释（语义未变）
  r.post('/ai', (req, res) => {
    const b = req.body ?? {};
    let providerDrafts: AiProviderConfig[] | undefined;
    if (Array.isArray(b.providers)) {
      if (b.providers.length === 0) {
        return res
          .status(400)
          .json({ error: '至少需要保留一个提供商（不想用 AI 可关掉「启用 AI 生成」开关）' });
      }
      const stored = readAiProviders(db, config);
      const drafts: AiProviderConfig[] = [];
      for (const item of b.providers) {
        if (typeof item !== 'object' || item === null) continue;
        const o = item as Record<string, unknown>;
        const id = typeof o.id === 'string' ? o.id.trim() : '';
        const name = typeof o.name === 'string' ? o.name.trim() : '';
        const baseURL = typeof o.baseURL === 'string' ? o.baseURL.trim() : '';
        const model = typeof o.model === 'string' ? o.model.trim() : '';
        const protocol = normalizeAiProtocol(o.protocol);
        const codex = protocol === 'codex';
        if (!id) return res.status(400).json({ error: 'providers[].id 必填' });
        if (!name) return res.status(400).json({ error: `提供商 ${id} 缺少名称` });
        if (!codex && !/^https?:\/\//.test(baseURL)) {
          return res
            .status(400)
            .json({ error: `提供商「${name}」的 Base URL 需为 http(s) 地址，当前：${baseURL || '（空）'}` });
        }
        const prev = stored.find((p) => p.id === id);
        const apiKey =
          isKeylessProtocol(protocol) ? '' : typeof o.apiKey === 'string' ? o.apiKey.trim() : (prev?.apiKey ?? '');
        const proxyInput = typeof o.proxy === 'string' ? o.proxy.trim() : undefined;
        if (proxyInput && !/^https?:\/\//.test(proxyInput)) {
          return res.status(400).json({
            error: `提供商「${name}」的网络代理需为 http(s) 地址（如 http://127.0.0.1:7890），当前：${proxyInput}`,
          });
        }
        const proxy = proxyInput !== undefined ? proxyInput : (prev?.proxy ?? '');
        const mt = o.maxTokens === undefined ? prev?.maxTokens : Number(o.maxTokens);
        const cw = o.contextWindow === undefined ? prev?.contextWindow : Number(o.contextWindow);
        const models = Array.isArray(o.models) ? o.models : prev?.models;
        drafts.push({
          id,
          name,
          baseURL: codex ? '' : baseURL,
          model,
          apiKey,
          ...(proxy ? { proxy } : {}),
          ...(mt !== undefined && Number.isFinite(mt) && mt > 0 ? { maxTokens: mt } : {}),
          ...(cw !== undefined && Number.isFinite(cw) && cw > 0 ? { contextWindow: cw } : {}),
          ...(models !== undefined ? { models } : {}),
          ...(protocol !== 'chat' ? { protocol } : {}),
        });
      }
      if (drafts.length === 0) {
        return res
          .status(400)
          .json({
            error: '至少需要保留一个有效的提供商（每条需含 id/name；HTTP 提供商还需 http(s) Base URL）',
          });
      }
      providerDrafts = drafts;
    }
    let searchDraft: SearchProvidersConfig | undefined;
    if (b.searchProviders !== undefined) {
      const payload = b.searchProviders;
      if (
        !payload ||
        typeof payload !== 'object' ||
        Array.isArray(payload) ||
        !Array.isArray(payload.order) ||
        !payload.order.every(isSearchEngineId)
      ) {
        return res.status(400).json({ error: 'searchProviders.order 需为已知搜索引擎 id 数组' });
      }
      const keysPatch: SearchProvidersConfig['keys'] = {};
      if (payload.keys !== undefined) {
        if (!payload.keys || typeof payload.keys !== 'object' || Array.isArray(payload.keys)) {
          return res.status(400).json({ error: 'searchProviders.keys 需为按引擎存放密钥的对象' });
        }
        for (const [engine, input] of Object.entries(payload.keys)) {
          if (!isSearchEngineId(engine)) {
            return res.status(400).json({ error: `未知搜索引擎: ${engine}` });
          }
          if (
            typeof input !== 'string' &&
            !(Array.isArray(input) && input.every((k) => typeof k === 'string'))
          ) {
            return res.status(400).json({ error: `搜索引擎 ${engine} 的 Key 需为字符串或字符串数组` });
          }
          keysPatch[engine] = normalizeEngineKeys(input);
        }
      }
      searchDraft = {
        order: [...new Set<SearchProvidersConfig['order'][number]>(payload.order)],
        keys: { ...readSearchProvidersConfig(db, config)?.keys, ...keysPatch },
      };
    }
    if (providerDrafts) {
      saveAiProviders(
        db,
        providerDrafts,
        typeof b.activeProviderId === 'string' ? b.activeProviderId.trim() : undefined,
      );
    }
    if (searchDraft) saveSearchProvidersConfig(db, searchDraft);
    saveAiConfig(db, config, {
      enabled: typeof b.enabled === 'boolean' ? b.enabled : undefined,
      ...(typeof b.timeoutMs === 'number' && b.timeoutMs > 0 ? { timeoutMs: b.timeoutMs } : {}),
      ...(typeof b.maxTokens === 'number' && b.maxTokens > 0 ? { maxTokens: b.maxTokens } : {}),
      ...(typeof b.contextWindow === 'number' && b.contextWindow > 0
        ? { contextWindow: b.contextWindow }
        : {}),
      ...(b.searchEngine === 'tavily' || b.searchEngine === 'brave' ? { searchEngine: b.searchEngine } : {}),
      ...(typeof b.searchApiKey === 'string' && b.searchApiKey.trim() !== ''
        ? { searchApiKey: b.searchApiKey }
        : {}),
    });
    res.json(aiSettingsView(db, config).ai);
  });

  r.post('/ai/providers/active', (req, res) => {
    const body = (req.body ?? {}) as { id?: unknown; model?: unknown };
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    const providers = readAiProviders(db, config);
    const target = providers.find((p) => p.id === id);
    if (!target) {
      return res.status(404).json({ error: `提供商不存在: ${id || '（空）'}` });
    }
    const nextModel = (typeof body.model === 'string' ? body.model.trim() : '') || target.model;
    if (nextModel === target.model) {
      db.prepare(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ).run('ai.activeProvider', id);
    } else {
      saveAiProviders(
        db,
        providers.map((p) => (p.id === id ? { ...p, model: nextModel } : p)),
        id,
      );
    }
    res.json({ ok: true, activeProviderId: id, model: nextModel });
  });

  r.post('/ai/reveal', (req, res) => {
    const body = (req.body ?? {}) as { providerId?: unknown; target?: unknown; engine?: unknown };
    if (body.target === 'searchProviderKeys') {
      if (!isSearchEngineId(body.engine)) {
        return res.status(400).json({ error: 'engine 需为已知搜索引擎 id' });
      }
      return res.json({ value: (readSearchProvidersConfig(db, config)?.keys[body.engine] ?? []).join('\n') });
    }
    if (body.target === 'searchApiKey') {
      return res.json({ value: aiConfigFromDb(db, config).searchApiKey ?? '' });
    }
    const id = typeof body.providerId === 'string' ? body.providerId.trim() : '';
    const provider = readAiProviders(db, config).find((p) => p.id === id);
    if (!provider) {
      return res.status(404).json({ error: `提供商不存在: ${id || '（空）'}` });
    }
    res.json({ value: provider.apiKey });
  });

  r.post(
    '/ai/test',
    asyncHandler(async (req, res) => {
      const { cfg, blockedSavedKeyReuse } = effectiveAiConfig(db, config, req.body ?? {});
      if (blockedSavedKeyReuse) {
        return res.json({
          ok: false,
          message:
            '安全限制：测试地址与已保存的地址不同源，不会复用已保存的 API Key。请填入该地址对应的 Key，或先保存配置再测试。',
        });
      }
      if (cfg.protocol === 'codex') {
        return res.json(await codexProviderTest());
      }
      if (cfg.protocol === 'chatgpt') {
        if (!cfg.chatgpt?.accessToken) {
          return res.json({ ok: false, message: '尚未登录 ChatGPT：请先在设置页完成登录' });
        }
        const started = Date.now();
        try {
          await chatgptChat(
            cfg,
            [
              { role: 'system', content: '这是一次连通性测试。只输出两个字：正常' },
              { role: 'user', content: 'ping' },
            ],
            { signal: AbortSignal.timeout(60_000) },
            { proxyUrl: cfg.proxy },
          );
          return res.json({
            ok: true,
            message: `连接成功（${Date.now() - started}ms，经 Responses API 实测）`,
          });
        } catch (e) {
          return res.json({ ok: false, message: `连接失败：${(e as Error).message}` });
        }
      }
      if (!/^https?:\/\//.test(cfg.baseURL)) {
        return res.json({
          ok: false,
          message: `Base URL 需为 http(s) 地址，当前：${cfg.baseURL || '（空）'}`,
        });
      }
      const started = Date.now();
      let models: string[] = [];
      try {
        models = (await fetchModelCatalog(cfg)).ids;
      } catch {
        try {
          const endpoint = await probeChat(cfg);
          const ms = Date.now() - started;
          return res.json({
            ok: true,
            message: `连接成功（${ms}ms，经 ${endpoint} 验证；该服务未提供 /models 列表）`,
            models: [],
          });
        } catch (chatErr) {
          return res.json({ ok: false, message: `连接失败：${(chatErr as Error).message}` });
        }
      }
      const ms = Date.now() - started;
      const modelNote = cfg.model
        ? models.includes(cfg.model)
          ? `；模型 ${cfg.model} 在可用列表中 ✓`
          : `；⚠ 模型 ${cfg.model} 不在列表中（部分网关列表不全，以实际调用为准）`
        : '';
      return res.json({
        ok: true,
        message: `连接成功（${ms}ms，/models 返回 ${models.length} 个模型）${modelNote}`,
        models,
      });
    }),
  );

  r.post(
    '/ai/models',
    asyncHandler(async (req, res) => {
      const { cfg, blockedSavedKeyReuse } = effectiveAiConfig(db, config, req.body ?? {});
      if (blockedSavedKeyReuse) {
        return res.status(403).json({
          error:
            '安全限制：目标地址与已保存的地址不同源，不会复用已保存的 API Key。请一并传入该地址对应的 apiKey。',
        });
      }
      if (cfg.protocol === 'codex') {
        return res.json({ models: [] });
      }
      if (cfg.protocol === 'chatgpt') {
        if (!cfg.chatgpt?.accessToken) {
          return res.status(400).json({ error: '尚未登录 ChatGPT：请先在设置页完成登录' });
        }
        try {
          const models = await listChatgptPlanModels(cfg.chatgpt.accessToken, undefined, cfg.proxy);
          res.json({ models });
        } catch (e) {
          sendRouteError(res, 502, e, '获取 ChatGPT 套餐模型失败');
        }
        return;
      }
      if (!/^https?:\/\//.test(cfg.baseURL)) {
        return res
          .status(400)
          .json({ error: `Base URL 需为 http(s) 地址，当前：${cfg.baseURL || '（空）'}` });
      }
      try {
        const { ids, caps } = await fetchModelCatalog(cfg);
        res.json({ models: ids, ...(Object.keys(caps).length > 0 ? { caps } : {}) });
      } catch (e) {
        sendRouteError(res, 502, e, '获取模型列表失败');
      }
    }),
  );

  r.post(
    '/ai/chatgpt/login',
    asyncHandler(async (req, res) => {
      const b = req.body ?? {};
      const providerId = typeof b.providerId === 'string' ? b.providerId.trim() : '';
      const providers = readAiProviders(db, config);
      const target = providerId ? providers.find((p) => p.id === providerId) : undefined;
      if (providerId && !target) {
        return res.status(404).json({ error: `提供商不存在: ${providerId}` });
      }
      const proxyBody = typeof b.proxy === 'string' ? b.proxy.trim() : '';
      if (proxyBody && !/^https?:\/\//.test(proxyBody)) {
        return res.status(400).json({
          error: `网络代理需为 http(s) 地址（如 http://127.0.0.1:7890），当前：${proxyBody}`,
        });
      }
      const proxyUrl =
        proxyBody || target?.proxy || providers.find((p) => isChatgptProtocol(p.protocol))?.proxy;
      let started: { loginId: string; authorizeUrl: string };
      try {
        started = await startChatgptLogin({
          appName: 'ICPC Workbench',
          hostId: ensureChatgptHostId(db),
          proxyUrl,
          onSuccess: async (cred, models) => {
            saveChatgptCredential(db, config, cred);
            if (!providerId) return;
            const current = readAiProviders(db, config);
            const stored = current.find((p) => p.id === providerId);
            if (!stored) return;
            const catalog = models.slice(0, AI_PROVIDER_MODELS_MAX).map((slug) => ({
              id: slug,
              ...(guessModelCaps(slug) ?? {}),
            }));
            const next = current.map((p) =>
              p.id === providerId
                ? { ...p, model: p.model.trim() || models[0] || p.model, models: catalog }
                : p,
            );
            saveAiProviders(db, next, activeProviderIdOf(db, next));
          },
        });
      } catch (e) {
        return res.status(502).json({ error: (e as Error).message });
      }
      res.json(started);
    }),
  );

  r.get('/ai/chatgpt/login/poll', (req, res) => {
    const loginId = String(req.query.loginId ?? '').trim();
    if (!loginId) {
      return res.status(400).json({ error: 'loginId 必填' });
    }
    res.json(pollChatgptLogin(loginId));
  });

  r.post(
    '/ai/chatgpt/logout',
    asyncHandler(async (req, res) => {
      const cred = readChatgptCredential(db, config);
      if (cred) {
        try {
          await revokeChatgptCredential(
            cred,
            readAiProviders(db, config).find((p) => isChatgptProtocol(p.protocol))?.proxy,
          );
        } catch {
          // 撤销失败不阻断本地清理
        }
        clearChatgptCredential(db, config);
      }
      res.json({ ok: true });
    }),
  );

  r.get('/ai/chatgpt/status', (req, res) => {
    const cred = readChatgptCredential(db, config);
    res.json({
      loggedIn: Boolean(cred?.accessToken),
      ...(cred?.email ? { email: cred.email } : {}),
      ...(cred ? { expiresAt: cred.expiresAt } : {}),
    });
  });

  return r;
}
