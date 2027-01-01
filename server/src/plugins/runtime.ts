/**
 * 插件运行时：加载 / 卸载 / 启用停用，把插件的能力注册到系统各处。
 *
 * 四类插件共用一套生命周期（安装 → 校验 → 加载 → 注册 → 卸载），但**接口分开定义**：
 *
 * - `kind: 'platform'`    → 注册 PlatformEntry（适配器/题库/难度回填/日历/参赛/题面/凭据字段）
 * - `kind: 'ai-provider'` → 注册 LLM 提供商（会接触 API Key，安装前必须有签名或用户确认）
 * - `kind: 'review-scheduler'` → 注册复习排期算法（必须是纯函数：同输入同输出）
 * - `kind: 'feature'`     → 注册一块独立功能（入口插槽 + 浏览器端 UI + 插件自己的接口）
 *
 * ## 失败隔离
 *
 * 任何一个插件加载失败都只影响它自己：错误写进 installed_plugins.last_error，
 * 其余插件与内置平台照常工作，应用启动不受影响（见设计文档 §9）。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db/index.ts';
import {
  PLUGIN_API_VERSION,
  validatePluginManifest,
  type PluginAiProviderSpec,
  type PluginFeatureSpec,
  type PluginManifest,
  type PluginReviewSchedulerSpec,
} from '../../../shared/src/index.ts';
import {
  listInstalledPlugins,
  readManifestFile,
  setPluginEnabled,
  setPluginError,
  type InstalledPluginRecord,
} from './store.ts';
import { loadPluginModule, PluginLoadError, requireExport } from './loader.ts';
import {
  registerHostIntervals,
  unregisterHostIntervals,
} from '../net/hostThrottle.ts';
import {
  hasPlatform,
  listPlatforms,
  registerPlatform,
  unregisterByOrigin,
  type PlatformEntry,
} from '../platform/index.ts';
import type { PlatformCapabilities } from '../platform/types.ts';
import { unregisterAdapter } from '../adapters/registry.ts';
import { agentAlive, fetchPageViaAgent } from '../adapters/qojAgent.ts';
import { enabledPlatformIds } from '../db/settings.ts';
import { calendarCache } from '../contests/calendarCache.ts';
import { loadVirtualChoices } from '../training/virtualChoices.ts';
import { finishTraining, listTraining } from '../training/sessions.ts';
import { retryTimedSession, setTimedFocus, startVirtual, timedSummary } from '../training/timed.ts';
import { DEFAULT_USER_ID } from '../constants.ts';

/**
 * 插件工厂拿到的上下文。
 *
 * 刻意收窄：只给必要能力。**不含账号级凭据读取接口** —— 同步用的 Cookie 由同步层通过
 * `fetchUserSubmissions` 的 opts 传入；平台级影子值（`cookie.<id>` / `ua.<id>`）只在回填链路
 * 按需通过 `ctx.readCredential` 读一次。
 */
export interface PluginContext {
  /** 接口版本（插件据此做运行时兜底） */
  apiVersion: number;
  pluginId: string;
  /** 插件目录（插件自己的资源放在这里） */
  pluginDir: string;
  /** 用户数据目录（只读用途：缓存等请写进插件目录） */
  dataDir: string;
  logger: { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void };
  /** 运行时已注册的平台（内置 + 已加载插件），每次调用现取：id 与转发站 OJ 字面量 */
  listPlatforms: () => Array<{ id: string; vjudgeOj?: string }>;
  /** 桌面壳同源代理（QOJ / VJudge 的助手窗口）；无壳环境为 undefined */
  shell?: {
    fetchPage: (
      agent: 'qoj' | 'vjudge',
      url: string,
      timeoutMs?: number,
    ) => Promise<{ status: number; body: string; finalUrl?: string }>;
    agentAlive: (agent: 'qoj' | 'vjudge') => boolean;
  };
  /** 宿主通用服务：功能插件用它调用训练/赛事基础设施 */
  services: PluginHostServices;
}

/** 宿主通用服务（与 shared/src/plugin/sdk.ts 的声明保持结构一致） */
export interface PluginHostServices {
  training: {
    enabledCalendar: () => Promise<import('../../../shared/src/index.ts').ContestInfo[]>;
    virtualChoices: () => Promise<unknown>;
    startVirtual: (input: { id?: unknown; accounts?: unknown }) => Promise<unknown>;
    enabledAccounts: () => Array<{ platform: string; handle: string }>;
    sessions: () => unknown[];
    session: (id: number) => unknown;
    finishSession: (id: number) => unknown;
    retrySession: (id: number) => unknown;
    setSessionFocus: (id: number, identity: unknown) => unknown;
  };
}

/** 平台插件工厂返回的东西（全部能力可选） */
export interface PluginPlatformModule {
  adapter?: unknown;
  bankFetcher?: unknown;
  metaFetcher?: unknown;
  calendar?: unknown;
  participation?: unknown;
  statement?: unknown;
  credentialFields?: unknown;
  forwarding?: unknown;
  /** 题号 → 比赛标识（参赛记录推导用；不给 = 该平台的提交不参与比赛归因） */
  contestIdOf?: unknown;
  /** 比赛链接（与 contestIdOf 配对） */
  contestUrl?: unknown;
  /** 从题目链接解析本平台题号（可选） */
  parseProblemUrl?: unknown;
  /** 该平台需要复刻的浏览器 User-Agent 字段（见 shared/credentials.ts 的 CREDENTIAL_UA_FIELDS） */
  userAgentField?: unknown;
}

/** 功能插件处理请求时的入参 */
export interface PluginFeatureRequest {
  method: string;
  path: string;
  query: Record<string, string | string[] | undefined>;
  body: unknown;
}

/** 功能插件工厂返回的东西 */
export interface PluginFeatureModule {
  handle?: (request: PluginFeatureRequest) => unknown;
}

/** 运行期已登记的功能 */
export interface RegisteredFeature {
  pluginId: string;
  pluginDir: string;
  spec: PluginFeatureSpec;
  handle?: (request: PluginFeatureRequest) => unknown;
}

/** 已加载的插件（运行期状态） */
export interface LoadedPlugin {
  record: InstalledPluginRecord;
  manifest: PluginManifest;
  /** 平台插件注册的平台 id */
  platformIds: string[];
  /** 功能插件注册的功能 id */
  featureIds: string[];
  /** 该插件登记的站点限速（卸载时撤销） */
  hosts: Record<string, number>;
}

const loaded = new Map<string, LoadedPlugin>();
const features = new Map<string, RegisteredFeature>();

/**
 * AI 提供商（插件注册的）。
 *
 * 本轮插件**只提供设置页的预填模板**（名称 / 默认 baseURL / 模型列表）；请求仍由主程序的
 * OpenAI 兼容客户端发出，API Key 不经过插件。因此这里不提供任何「拿到 Key 再加工」的钩子。
 */
export interface RegisteredAiProvider extends PluginAiProviderSpec {
  pluginId: string;
}

/** 复习排期算法（插件注册的） */
export interface RegisteredScheduler extends PluginReviewSchedulerSpec {
  pluginId: string;
  /** 排期函数：**必须**是纯函数（同输入同输出，不读时钟/随机/网络） */
  schedule: (input: ReviewScheduleInput) => ReviewScheduleOutput;
}

/** 排期输入（与 shared/src/fsrs.ts 的 FSRS 输入对齐；插件可忽略不用的字段） */
export interface ReviewScheduleInput {
  /** 复习条目当前状态（null = 新条目） */
  state: Record<string, unknown> | null;
  /**
   * 本次评分（FSRS 口径 1–4：1=完全忘记 2=困难 3=一般 4=容易）。
   * 与 shared/src/fsrs.ts 的 FsrsGrade 同域 —— 插件拿到的是主程序已经换算好的评分。
   */
  rating: 1 | 2 | 3 | 4;
  /** 复习时刻（ISO8601；由主程序提供，插件不得自己读时钟） */
  reviewedAt: string;
  /** 目标记忆率 */
  requestRetention?: number;
}

export interface ReviewScheduleOutput {
  /** 下次到期日（YYYY-MM-DD） */
  dueOn: string;
  /** 稳定性（天） */
  stability?: number;
  /** 难度 */
  difficulty?: number;
  /** 下次间隔（天） */
  intervalDays?: number;
}

const aiProviders = new Map<string, RegisteredAiProvider>();
const schedulers = new Map<string, RegisteredScheduler>();

export function listPluginAiProviders(): RegisteredAiProvider[] {
  return [...aiProviders.values()];
}

export function getPluginAiProvider(id: string): RegisteredAiProvider | undefined {
  return aiProviders.get(id);
}

export function listReviewSchedulers(): RegisteredScheduler[] {
  return [...schedulers.values()];
}

export function getReviewScheduler(id: string): RegisteredScheduler | undefined {
  return schedulers.get(id);
}

export function listLoadedPlugins(): LoadedPlugin[] {
  return [...loaded.values()];
}

export function getLoadedPlugin(id: string): LoadedPlugin | undefined {
  return loaded.get(id);
}

/** 全部已加载的功能（按加载顺序） */
export function listFeatures(): RegisteredFeature[] {
  return [...features.values()];
}

/** 按功能 id 取运行期条目 */
export function getFeature(id: string): RegisteredFeature | undefined {
  return features.get(id);
}

/** 下发给前端的精简描述（不含插件目录等本机细节） */
export function listFeatureDescriptors(): Array<{
  id: string;
  pluginId: string;
  label: string;
  description?: string;
  surfaces: string[];
  platforms?: string[];
  uiUrl: string;
}> {
  return [...loaded.values()].flatMap((plugin) =>
    plugin.featureIds.flatMap((featureId) => {
      const feature = features.get(featureId);
      if (!feature) return [];
      return [{
        id: feature.spec.id,
        pluginId: feature.pluginId,
        label: feature.spec.label,
        ...(feature.spec.description ? { description: feature.spec.description } : {}),
        surfaces: [...feature.spec.surfaces],
        ...(feature.spec.platforms ? { platforms: [...feature.spec.platforms] } : {}),
        // 版本查询串让升级插件后浏览器不会命中旧的 UI 模块缓存
        uiUrl: `/api/features/${encodeURIComponent(feature.spec.id)}/ui.js?v=${encodeURIComponent(plugin.record.version)}`,
      }];
    }),
  );
}

function logInfo(msg: string): void {
  console.log(`[plugins] ${msg}`);
}
function logWarn(msg: string): void {
  console.warn(`[plugins] ${msg}`);
}

/** 组装插件上下文 */
function contextFor(record: InstalledPluginRecord, dataDir: string, db: Db): PluginContext {
  const enabledCalendar = async () => {
    const enabled = new Set(enabledPlatformIds(db));
    return (await calendarCache.load(db) ?? []).filter((contest) => enabled.has(contest.platform));
  };
  return {
    apiVersion: PLUGIN_API_VERSION,
    pluginId: record.id,
    pluginDir: record.dir,
    dataDir,
    logger: {
      info: (m) => logInfo(`${record.id}: ${m}`),
      warn: (m) => logWarn(`${record.id}: ${m}`),
      error: (m) => console.error(`[plugins] ${record.id}: ${m}`),
    },
    listPlatforms: () =>
      listPlatforms().map((p) => ({ id: p.id, vjudgeOj: p.caps.forwarding?.vjudgeOj })),
    // 壳内 WebView 同源代理：QOJ / VJudge 的记录接口只能走这条通道（见 adapters/qojAgent.ts）
    shell: {
      fetchPage: (agent, url, timeoutMs) => fetchPageViaAgent(url, timeoutMs, agent),
      agentAlive: (agent) => agentAlive(agent),
    },
    services: {
      training: {
        enabledCalendar,
        virtualChoices: async () => loadVirtualChoices(db, await enabledCalendar()),
        startVirtual: async (input) => startVirtual(db, await enabledCalendar(), input),
        enabledAccounts: () =>
          db.prepare('SELECT platform, handle FROM platform_accounts WHERE user_id=? AND enabled=1 ORDER BY platform, id')
            .all(DEFAULT_USER_ID) as Array<{ platform: string; handle: string }>,
        sessions: () => listTraining(db),
        session: (id) => timedSummary(db, id),
        finishSession: (id) => {
          finishTraining(db, id);
          return timedSummary(db, id);
        },
        retrySession: (id) => retryTimedSession(db, id),
        setSessionFocus: (id, identity) => setTimedFocus(db, id, identity),
      },
    },
  };
}

/**
 * 加载单个插件。
 *
 * 返回 null 表示加载失败（错误已经写进 DB 与 loaded 之外），调用方（loadAllPlugins）
 * 继续加载下一个插件 —— 一个坏插件不能拖垮整次启动。
 */
export async function loadPlugin(
  db: Db,
  dataDir: string,
  record: InstalledPluginRecord,
): Promise<LoadedPlugin | null> {
  const fail = (code: string, message: string): null => {
    setPluginError(db, record.id, `${code}: ${message}`);
    // 选中的排期插件如果加载失败，设置里就不能继续指着它
    clearStaleReviewScheduler(db);
    logWarn(`${record.id} 加载失败 [${code}] ${message}`);
    return null;
  };

  // 磁盘清单可能存在但损坏（用户手工改过 / 拷贝不完整）
  const { raw, error } = readManifestFile(record.dir);
  if (raw === null) return fail('PLUGIN_MANIFEST_UNREADABLE', error ?? 'plugin.json 读取失败');
  const check = validatePluginManifest(raw, { local: record.source === 'local' });
  if (!check.ok) return fail('PLUGIN_MANIFEST_INVALID', check.errors.join('；'));
  const manifest = raw as PluginManifest;

  // 平台 id 冲突：与内置平台或其它已加载插件重复 → 拒绝（见风险 4）
  if (manifest.kind === 'platform') {
    const pid = manifest.platform!.meta.id;
    const existing = hasPlatform(pid) ? pid : null;
    if (existing) {
      return fail('PLUGIN_PLATFORM_CONFLICT', `平台 id "${pid}" 已被内置平台或其它插件占用`);
    }
  }

  let mod: Record<string, unknown>;
  try {
    mod = (await loadPluginModule(record.dir, manifest.main)).module;
  } catch (e) {
    const err = e as PluginLoadError;
    return fail('PLUGIN_LOAD_FAILED', err.message);
  }

  const ctx = contextFor(record, dataDir, db);
  const result: LoadedPlugin = {
    record,
    manifest,
    platformIds: [],
    featureIds: [],
    hosts: manifest.platform?.hosts ?? {},
  };

  try {
    if (manifest.kind === 'platform') {
      const factory = requireExport(mod, 'createPlatform');
      const produced = (await factory(ctx)) as PluginPlatformModule | undefined;
      if (!produced || typeof produced !== 'object') {
        throw new Error('createPlatform() 必须返回能力对象');
      }
      // 站点限速必须并入全局节流表（见风险 6）；冲突则整个插件拒绝加载
      const hostResult = registerHostIntervals(manifest.platform!.hosts);
      if (!hostResult.ok) {
        throw new Error(`站点限速登记失败：${hostResult.errors.join('；')}`);
      }
      try {
        registerPluginPlatformEntry(manifest, produced, result);
      } catch (e) {
        unregisterHostIntervals(manifest.platform!.hosts);
        throw e;
      }
      logInfo(`已注册平台插件 ${record.id} → 平台 ${manifest.platform!.meta.id}`);
    } else if (manifest.kind === 'ai-provider') {
      const factory = requireExport(mod, 'createProvider');
      const produced = (await factory(ctx)) as Record<string, unknown> | undefined;
      if (!produced || typeof produced !== 'object') throw new Error('createProvider() 必须返回对象');
      const spec = manifest.aiProvider!;
      if (aiProviders.has(spec.id)) throw new Error(`提供商 id "${spec.id}" 已被占用`);
      aiProviders.set(spec.id, { ...spec, pluginId: record.id });
      logInfo(`已注册 AI 提供商插件 ${record.id} → ${spec.id}`);
    } else if (manifest.kind === 'review-scheduler') {
      const factory = requireExport(mod, 'createScheduler');
      const produced = (await factory(ctx)) as Record<string, unknown> | undefined;
      if (!produced || typeof produced !== 'object') throw new Error('createScheduler() 必须返回对象');
      const spec = manifest.reviewScheduler!;
      const schedule = produced.schedule;
      if (typeof schedule !== 'function') throw new Error('排期插件必须导出 schedule() 函数');
      if (schedulers.has(spec.id)) throw new Error(`排期算法 id "${spec.id}" 已被占用`);
      const fn = schedule as (input: ReviewScheduleInput) => ReviewScheduleOutput;
      // 确定性冒烟校验：同一输入跑两次，结果必须一致（见风险 8）
      assertDeterministic(fn, spec.id);
      schedulers.set(spec.id, { ...spec, pluginId: record.id, schedule: fn });
      logInfo(`已注册复习排期插件 ${record.id} → ${spec.id}`);
    } else {
      const factory = requireExport(mod, 'createFeature');
      const produced = (await factory(ctx)) as PluginFeatureModule | undefined;
      if (!produced || typeof produced !== 'object') throw new Error('createFeature() 必须返回对象');
      const spec = manifest.feature!;
      if (features.has(spec.id)) throw new Error(`功能 id "${spec.id}" 已被占用`);
      if (produced.handle !== undefined && typeof produced.handle !== 'function') {
        throw new Error('功能插件的 handle 必须是函数（不提供接口时省略即可）');
      }
      const uiPath = path.resolve(record.dir, ...spec.ui.split('/'));
      const rel = path.relative(path.resolve(record.dir), uiPath);
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`功能 UI 不在插件目录内: ${spec.ui}`);
      if (!fs.existsSync(uiPath)) throw new Error(`功能 UI 文件不存在: ${spec.ui}`);
      features.set(spec.id, {
        pluginId: record.id,
        pluginDir: record.dir,
        spec,
        ...(typeof produced.handle === 'function' ? { handle: produced.handle } : {}),
      });
      result.featureIds.push(spec.id);
      logInfo(`已注册功能插件 ${record.id} → ${spec.id}`);
    }
  } catch (e) {
    // 回滚可能已经注册的东西
    rollbackPlugin(result);
    return fail('PLUGIN_INIT_FAILED', e instanceof Error ? e.message : String(e));
  }

  loaded.set(record.id, result);
  setPluginError(db, record.id, null);
  return result;
}

/** 排期插件确定性校验：同输入两次结果不一致 → 拒绝加载 */
function assertDeterministic(fn: (i: ReviewScheduleInput) => ReviewScheduleOutput, id: string): void {
  const input: ReviewScheduleInput = {
    state: { stage: 1, stability: 3.2, difficulty: 5.1 },
    rating: 3,
    reviewedAt: '2026-01-01T00:00:00.000Z',
    requestRetention: 0.9,
  };
  const a = JSON.stringify(fn(input));
  const b = JSON.stringify(fn(input));
  if (a !== b) {
    throw new Error(`排期算法 ${id} 不是纯函数：同一输入的两次结果不一致（同输入必须同输出）`);
  }
  const problem = scheduleOutputProblem(fn(input));
  if (problem) throw new Error(`排期算法 ${id} 的返回值不合法：${problem}`);
}

/**
 * 排期插件返回值是否可用：`dueOn` 必须是真实存在的 YYYY-MM-DD 日期（它会被原样写进
 * review_items.next_due_on），其余数值字段给了就必须是有限数。返回 null = 合法，否则为原因。
 *
 * 不校验的后果：`intervalDays` 缺失或不是数字时 `Math.round` 得到 NaN，档位与到期日对不上，
 * 脏值直接落库。主程序在加载冒烟与每次调用两处都用它把关。
 */
export function scheduleOutputProblem(out: unknown): string | null {
  if (!out || typeof out !== 'object' || Array.isArray(out)) return 'schedule() 必须返回对象';
  const o = out as Record<string, unknown>;
  if (typeof o.dueOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.dueOn)) {
    return 'dueOn 必须是 YYYY-MM-DD 格式的日期字符串';
  }
  const parsed = new Date(`${o.dueOn}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== o.dueOn) {
    return `dueOn 不是真实存在的日期: ${o.dueOn}`;
  }
  for (const key of ['intervalDays', 'stability', 'difficulty'] as const) {
    const v = o[key];
    if (v !== undefined && v !== null && (typeof v !== 'number' || !Number.isFinite(v))) {
      return `${key} 必须是有限数值`;
    }
  }
  return null;
}

/** 把一次运行期错误写进 installed_plugins.last_error（设置页可见）；写不进去也不影响调用方 */
export function notePluginRuntimeError(db: Db, pluginId: string, code: string, message: string): void {
  try {
    setPluginError(db, pluginId, `${code}: ${message}`);
  } catch {
    // 插件记录可能已被删除：错误无处可记，调用方自行回退
  }
}

/**
 * 复习调度设置指向一个**已不在**的排期插件时（停用 / 卸载 / 加载失败），把设置复位为内置阶梯。
 *
 * 不复位的后果：`review.scheduler` 里留着一个不存在的算法 id，排期静默回退成阶梯，
 * 而设置页下拉显示不出任何选中项 —— 用户以为还在用插件算法。
 */
export function clearStaleReviewScheduler(db: Db): void {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('review.scheduler') as
      | { value: string }
      | undefined;
    const current = row?.value;
    if (current === undefined || current === 'ladder' || current === 'fsrs') return;
    if (schedulers.has(current)) return;
    db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run('review.scheduler', 'ladder');
  } catch {
    // 设置表不可用不应阻断卸载 / 停用本身
  }
}

/** 把一个平台插件的产出挂进平台注册表 */
function registerPluginPlatformEntry(
  manifest: PluginManifest,
  produced: PluginPlatformModule,
  result: LoadedPlugin,
): void {
  const spec = manifest.platform!;
  const caps: PlatformCapabilities = {};
  const adapter = produced.adapter as PlatformCapabilities['adapter'] | undefined;
  if (adapter) {
    if (typeof (adapter as { fetchUserSubmissions?: unknown }).fetchUserSubmissions !== 'function') {
      throw new Error('adapter 缺少 fetchUserSubmissions()');
    }
    if (typeof (adapter as { problemUrl?: unknown }).problemUrl !== 'function') {
      throw new Error('adapter 缺少 problemUrl()');
    }
    // 适配器接口里的 platform 字段以插件清单为准（插件不必自己重复写一遍 id）；
    // 登记到适配器视图由 registerPlatform 统一完成（见 platform/registry.ts）
    caps.adapter = { ...(adapter as object), platform: spec.meta.id } as PlatformCapabilities['adapter'];
  }
  if (typeof produced.bankFetcher === 'function') {
    caps.bankFetcher = produced.bankFetcher as PlatformCapabilities['bankFetcher'];
  }
  if (typeof produced.metaFetcher === 'function') {
    caps.metaFetcher = produced.metaFetcher as PlatformCapabilities['metaFetcher'];
  }
  if (typeof produced.calendar === 'function') {
    caps.calendar = produced.calendar as PlatformCapabilities['calendar'];
  }
  if (produced.participation && typeof produced.participation === 'object') {
    caps.participation = produced.participation as PlatformCapabilities['participation'];
  }
  if (produced.statement && typeof produced.statement === 'object') {
    caps.statement = produced.statement as PlatformCapabilities['statement'];
  }
  if (Array.isArray(produced.credentialFields)) {
    caps.credentialFields = produced.credentialFields as PlatformCapabilities['credentialFields'];
  }
  if (produced.forwarding && typeof produced.forwarding === 'object') {
    caps.forwarding = produced.forwarding as PlatformCapabilities['forwarding'];
  }
  if (typeof produced.contestIdOf === 'function') {
    caps.contestIdOf = produced.contestIdOf as PlatformCapabilities['contestIdOf'];
  }
  if (typeof produced.contestUrl === 'function') {
    caps.contestUrl = produced.contestUrl as PlatformCapabilities['contestUrl'];
  }
  if (typeof produced.parseProblemUrl === 'function') {
    caps.parseProblemUrl = produced.parseProblemUrl as PlatformCapabilities['parseProblemUrl'];
  }
  if (typeof produced.userAgentField === 'string' && produced.userAgentField !== '') {
    caps.userAgentField = produced.userAgentField;
  }

  const entry: PlatformEntry = {
    id: spec.meta.id,
    meta: spec.meta,
    color: spec.color,
    hosts: spec.hosts,
    autoContinueDelayMs: spec.autoContinueDelayMs,
    origin: { kind: 'plugin', pluginId: manifest.id },
    caps,
  };
  const reg = registerPlatform(entry);
  if (!reg.ok) throw new Error(reg.error ?? '平台注册失败');
  result.platformIds.push(spec.meta.id);
}

/** 撤销一个插件带来的全部注册（卸载 / 停用 / 加载中途失败） */
function rollbackPlugin(p: LoadedPlugin): void {
  // 先摘适配器（平台条目被摘掉后就没有其它途径拿到它了）
  for (const pid of p.platformIds) unregisterAdapter(pid);
  unregisterByOrigin({ kind: 'plugin', pluginId: p.manifest.id });
  unregisterHostIntervals(p.hosts);
  for (const [id, prov] of [...aiProviders.entries()]) {
    if (prov.pluginId === p.manifest.id) aiProviders.delete(id);
  }
  for (const [id, sch] of [...schedulers.entries()]) {
    if (sch.pluginId === p.manifest.id) schedulers.delete(id);
  }
  for (const [id, feature] of [...features.entries()]) {
    if (feature.pluginId === p.manifest.id) features.delete(id);
  }
  loaded.delete(p.manifest.id);
}

/** 卸载（从内存注册表移除）一个插件 */
export function unloadPlugin(pluginId: string): void {
  const p = loaded.get(pluginId);
  if (!p) return;
  rollbackPlugin(p);
  logInfo(`已卸载插件 ${pluginId}`);
}

/** 重新加载一个插件（启用 / 重装后） */
export async function reloadPlugin(
  db: Db,
  dataDir: string,
  record: InstalledPluginRecord,
): Promise<LoadedPlugin | null> {
  unloadPlugin(record.id);
  return loadPlugin(db, dataDir, record);
}

export interface LoadAllResult {
  loaded: string[];
  failed: Array<{ id: string; error: string }>;
}

/**
 * 启动时加载全部已启用插件。
 *
 * **绝不抛出**：任何一个插件坏了都只记错误（installed_plugins.last_error），
 * 不阻断应用启动（见风险 9：列表/下载失败都不能影响已安装插件的正常使用）。
 */
export async function loadAllPlugins(db: Db, dataDir: string): Promise<LoadAllResult> {
  const result: LoadAllResult = { loaded: [], failed: [] };
  let records: InstalledPluginRecord[];
  try {
    records = listInstalledPlugins(db, dataDir);
  } catch (e) {
    logWarn(`读取已安装插件失败（跳过插件加载）: ${e instanceof Error ? e.message : String(e)}`);
    return result;
  }
  for (const record of records) {
    if (!record.enabled) continue;
    if (!fs.existsSync(record.dir)) {
      setPluginError(db, record.id, 'PLUGIN_DIR_MISSING: 插件目录不存在（可能被手工删除）');
      result.failed.push({ id: record.id, error: '插件目录不存在' });
      continue;
    }
    try {
      const p = await loadPlugin(db, dataDir, record);
      if (p) result.loaded.push(record.id);
      else result.failed.push({ id: record.id, error: '加载失败（详见 last_error）' });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setPluginError(db, record.id, `PLUGIN_LOAD_FAILED: ${msg}`);
      result.failed.push({ id: record.id, error: msg });
    }
  }
  return result;
}

/** 启用 / 停用插件（停用 = 从注册表移除但保留文件与数据；重新启用即恢复） */
export async function setPluginActive(
  db: Db,
  dataDir: string,
  pluginId: string,
  enabled: boolean,
): Promise<{ ok: boolean; error?: string }> {
  const records = listInstalledPlugins(db, dataDir);
  const record = records.find((r) => r.id === pluginId);
  if (!record) return { ok: false, error: '插件未安装' };
  setPluginEnabled(db, pluginId, enabled);
  if (!enabled) {
    unloadPlugin(pluginId);
    clearStaleReviewScheduler(db);
    return { ok: true };
  }
  const p = await loadPlugin(db, dataDir, { ...record, enabled: true });
  if (!p) {
    setPluginEnabled(db, pluginId, false);
    clearStaleReviewScheduler(db);
    return { ok: false, error: '插件加载失败，已保持停用状态（详见插件错误信息）' };
  }
  return { ok: true };
}

/** 测试用：清空全部运行期插件状态 */
export function __resetPluginRuntime(): void {
  for (const id of [...loaded.keys()]) unloadPlugin(id);
  aiProviders.clear();
  schedulers.clear();
  features.clear();
}
