/**
 * 外置插件：清单类型、接口版本与**纯函数校验**（跨端共享）。
 *
 * 设计见 docs/superpowers/specs/2026-12-10-external-plugin-design.md。
 *
 * 这里只放「两端都要判断」的东西：清单结构、id 正则、版本兼容规则。
 * 真正的加载/安装/签名校验在服务端（server/src/plugins），因为那里才有 FS 与 crypto。
 */
import type { PlatformMeta } from '../platforms/def.ts';

/**
 * 插件接口版本。
 *
 * 插件清单的 `apiVersion` 必须等于本值才加载。升版本意味着接口有不兼容变化，
 * 旧插件应被明确拒绝并提示「需要更高版本的工作台」，而不是加载后运行期崩。
 *
 * 历史：
 * - 1：初版（platform / ai-provider / review-scheduler / feature 四类）
 */
export const PLUGIN_API_VERSION = 1;

/** 插件种类：四类接口**分开定义**，互不兼容（见 §8） */
export const PLUGIN_KINDS = ['platform', 'ai-provider', 'review-scheduler', 'feature'] as const;
export type PluginKind = (typeof PLUGIN_KINDS)[number];

/** 插件 id：小写字母开头，允许小写字母数字与 - _ . ；也可带 npm 风格的 scope（@acme/xxx） */
export const PLUGIN_ID_RE = /^(@[a-z0-9][a-z0-9-]{0,31}\/)?[a-z][a-z0-9._-]{0,63}$/;

/** 平台 id 的形态约束（外置插件用；内置平台 id 也满足） */
export const PLUGIN_PLATFORM_ID_RE = /^[a-z][a-z0-9-]{1,23}$/;

/** 插件版本：宽松的 semver（允许 1.0 / 1.0.0 / 1.0.0-beta.1） */
export const PLUGIN_VERSION_RE = /^\d+\.\d+(\.\d+)?(-[0-9A-Za-z.-]+)?$/;

/** 站点最小请求间隔的合法下限（毫秒）：低于此值的声明一律拒绝，防止插件绕过风控下限 */
export const PLUGIN_MIN_HOST_INTERVAL_MS = 500;

/** 续拉间隔的合法范围（毫秒） */
export const PLUGIN_MIN_AUTO_CONTINUE_MS = 5_000;
export const PLUGIN_MAX_AUTO_CONTINUE_MS = 24 * 60 * 60 * 1000;

/** 平台插件的平台段：与 shared/src/platforms/def.ts 的 PlatformDef **同构**（内置平台直接复用） */
export interface PluginPlatformSpec {
  /** 平台元信息（名称、同步方式、能力开关…） */
  meta: PlatformMeta<string>;
  /** 界面品牌色（#rrggbb） */
  color: string;
  /** 该平台会请求的站点域名 → 最小请求间隔（毫秒） */
  hosts: Record<string, number>;
  /** 同步被截断后的后台续拉间隔（毫秒） */
  autoContinueDelayMs: number;
}

/** AI 提供商插件段 */
export interface PluginAiProviderSpec {
  /** 提供商 id（与 settings 里 llm.provider 对应） */
  id: string;
  /** 展示名 */
  label: string;
  /** 需要用户填写的默认 baseURL（可被用户覆盖；留空表示必须由用户填） */
  defaultBaseUrl?: string;
  /** 该提供商是否兼容 OpenAI chat/completions 协议（本轮插件只支持这种） */
  openAiCompatible: boolean;
  /** 可选：预置模型 id 列表，供设置页下拉 */
  models?: string[];
}

/** 复习排期算法插件段 */
export interface PluginReviewSchedulerSpec {
  /** 算法 id（写入 settings.review.scheduler） */
  id: string;
  label: string;
  description?: string;
  /**
   * 纯函数性声明：同一输入必须得到同一输出（不得依赖时钟/随机/网络）。
   * 主程序会据此做冒烟校验（同输入跑两次比对结果），不一致则拒绝加载。
   */
  deterministic: true;
}

/**
 * 功能插件段。
 *
 * 功能插件把一块**独立的用户功能**从主程序里拆出来：宿主只保留通用的功能运行框架，
 * 插件负责自己的入口（按钮出现在哪个界面插槽）、自己的浏览器端界面模块，以及自己的
 * 服务端接口。装卸插件就等同于装卸这项功能。
 */
export interface PluginFeatureSpec {
  /** 功能 id（全局唯一，宿主按它挂载 UI 与服务端接口） */
  id: string;
  /** 界面显示名，如「虚拟参赛」 */
  label: string;
  /** 一句话说明（插件页 / 功能入口的提示） */
  description?: string;
  /**
   * 在宿主界面上的入口插槽。页面按插槽渲染按钮，点击后加载 feature.ui。
   * - contests.toolbar：赛事中心页头
   * - contests.finishedCard：赛事中心「最近结束」卡片
   */
  surfaces: Array<'contests.toolbar' | 'contests.finishedCard'>;
  /**
   * 可选：只在指定平台的赛事卡片上显示入口（平台 id 由运行时插件提供）。
   * 不填 = 所有平台都显示；页头工具栏入口不受此限制。
   */
  platforms?: string[];
  /**
   * 浏览器端入口模块（相对插件目录的 .js / .mjs），必须导出
   * `mount(container, context)`；可选导出 `unmount(container)`。
   */
  ui: string;
}

/**
 * 插件清单（plugin.json）。
 *
 * 字段全部为 JSON 可表示类型 —— 清单必须能原样写盘并参与签名摘要的计算。
 */
export interface PluginManifest {
  /** 插件唯一 id，见 PLUGIN_ID_RE */
  id: string;
  /** 展示名 */
  name: string;
  /** 插件自身版本 */
  version: string;
  kind: PluginKind;
  /** 依赖的接口版本，必须等于 PLUGIN_API_VERSION */
  apiVersion: number;
  author?: string;
  description?: string;
  /** 入口文件（相对插件目录，必须是 .mjs 或 .js） */
  main: string;
  /** kind=platform 时必填 */
  platform?: PluginPlatformSpec;
  /** kind=ai-provider 时必填 */
  aiProvider?: PluginAiProviderSpec;
  /** kind=review-scheduler 时必填 */
  reviewScheduler?: PluginReviewSchedulerSpec;
  /** kind=feature 时必填 */
  feature?: PluginFeatureSpec;
}

/** 校验结果：errors 为非空数组即不可安装 */
export interface ManifestValidation {
  ok: boolean;
  errors: string[];
}

const KIND_SPEC_KEY: Record<PluginKind, keyof PluginManifest> = {
  platform: 'platform',
  'ai-provider': 'aiProvider',
  'review-scheduler': 'reviewScheduler',
  feature: 'feature',
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isHexColor(v: unknown): v is string {
  return typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);
}

/** 入口文件必须是相对路径、不得穿越 */
function isSafeRelPath(p: string): boolean {
  if (p === '' || p.startsWith('/') || p.startsWith('\\') || /^[a-zA-Z]:/.test(p)) return false;
  if (p.includes('\\')) return false;
  return !p.split('/').some((seg) => seg === '..' || seg === '' || seg === '.');
}

/**
 * 校验平台段的站点限速表。返回错误信息数组（空 = 通过）。
 *
 * 域名必须是裸主机名（不含协议/端口/路径），间隔必须是 ≥ PLUGIN_MIN_HOST_INTERVAL_MS 的整数。
 * 这一层挡的是「插件把自己的站点设成 0 间隔」这种直接把风控下限清零的做法。
 */
function validateHosts(hosts: unknown): string[] {
  if (!isPlainObject(hosts)) return ['platform.hosts 必须是对象'];
  const keys = Object.keys(hosts);
  if (keys.length === 0) return ['platform.hosts 不能为空（至少要声明它会请求的站点）'];
  const errors: string[] = [];
  for (const key of keys) {
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(key)) {
      errors.push(`platform.hosts["${key}"] 不是合法域名`);
      continue;
    }
    const v = hosts[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v)) {
      errors.push(`platform.hosts["${key}"] 必须是整数毫秒`);
    } else if (v < PLUGIN_MIN_HOST_INTERVAL_MS) {
      errors.push(`platform.hosts["${key}"] 不得小于 ${PLUGIN_MIN_HOST_INTERVAL_MS}ms`);
    } else if (v > 600_000) {
      errors.push(`platform.hosts["${key}"] 不得大于 600000ms`);
    }
  }
  return errors;
}

/**
 * 合法的难度标度（与 shared/src/difficulty.ts 的 DifficultyScale 逐项对应）。
 * 插件清单只能从这些里选：前端按标度决定难度怎么显示，给一个不认识的值会渲染不出来。
 */
const DIFFICULTY_SCALES: readonly string[] = [
  'cf-rating',
  'luogu-2026-06',
  'atcoder-kenkoooo-irt',
  'nowcoder-score',
  'leetcode-tier',
  'jisuanke-level-8',
  'hydro-1-10',
  'icpc-tier',
  'pta-level-5',
  'clist-rating',
  'none',
];
const SYNC_SOURCES: readonly string[] = ['contest', 'practice', 'none'];

/**
 * 校验平台段的 meta。
 *
 * 插件清单的 meta 与内置平台的 PlatformMeta 同构，而内置平台的那份是 TypeScript 编译期
 * 保证完整的；插件的是运行时数据，必须在这里逐项把关 —— 缺字段的插件一旦装上，
 * 设置页（`hostOf(homepage)`）、同步管线、难度显示都会在运行期读到 undefined。
 */
function validatePlatformSpec(spec: unknown): string[] {
  if (!isPlainObject(spec)) return ['缺少 platform 段'];
  const errors: string[] = [];
  const meta = spec.meta;
  if (!isPlainObject(meta)) {
    errors.push('platform.meta 缺失');
  } else {
    if (typeof meta.id !== 'string' || !PLUGIN_PLATFORM_ID_RE.test(meta.id)) {
      errors.push(`platform.meta.id 非法（需匹配 ${PLUGIN_PLATFORM_ID_RE}）`);
    }
    if (typeof meta.name !== 'string' || meta.name.trim() === '') errors.push('platform.meta.name 缺失');
    if (typeof meta.nameEn !== 'string') errors.push('platform.meta.nameEn 缺失');
    if (meta.sync !== 'auto' && meta.sync !== 'cookie' && meta.sync !== 'manual') {
      errors.push('platform.meta.sync 必须是 auto / cookie / manual');
    }
    for (const key of ['hasOfficialApi', 'hasBank'] as const) {
      if (typeof meta[key] !== 'boolean') errors.push(`platform.meta.${key} 必须是布尔值`);
    }
    if (typeof meta.homepage !== 'string' || !/^https?:\/\/\S+$/i.test(meta.homepage)) {
      errors.push('platform.meta.homepage 必须是 http(s) 地址');
    }
    if (typeof meta.difficultyScale !== 'string' || !DIFFICULTY_SCALES.includes(meta.difficultyScale)) {
      errors.push(`platform.meta.difficultyScale 必须是 ${DIFFICULTY_SCALES.join(' / ')} 之一`);
    }
    const sources = meta.syncSources;
    if (
      !Array.isArray(sources) ||
      sources.length === 0 ||
      sources.some((s) => typeof s !== 'string' || !SYNC_SOURCES.includes(s))
    ) {
      errors.push('platform.meta.syncSources 必须是 contest / practice / none 组成的非空数组');
    }
    for (const key of ['identify', 'hasCalendar', 'hasParticipation'] as const) {
      if (meta[key] !== undefined && typeof meta[key] !== 'boolean') {
        errors.push(`platform.meta.${key} 必须是布尔值`);
      }
    }
  }
  if (!isHexColor(spec.color)) errors.push('platform.color 必须是 #rrggbb');
  errors.push(...validateHosts(spec.hosts));
  const delay = spec.autoContinueDelayMs;
  if (typeof delay !== 'number' || !Number.isFinite(delay)) {
    errors.push('platform.autoContinueDelayMs 缺失');
  } else if (delay < PLUGIN_MIN_AUTO_CONTINUE_MS || delay > PLUGIN_MAX_AUTO_CONTINUE_MS) {
    errors.push(
      `platform.autoContinueDelayMs 必须在 ${PLUGIN_MIN_AUTO_CONTINUE_MS}–${PLUGIN_MAX_AUTO_CONTINUE_MS}ms 之间`,
    );
  }
  return errors;
}

/**
 * 校验插件清单。
 *
 * @param raw 已 `JSON.parse` 的任意值（不必可信 —— 这正是校验的目的）
 * @param opts 预留：本地安装与官方安装的差别（目前两者用同一套规则，签名策略在 installer.ts）
 */
export function validatePluginManifest(
  raw: unknown,
  opts: { local?: boolean } = {},
): ManifestValidation {
  void opts;
  const errors: string[] = [];
  if (!isPlainObject(raw)) return { ok: false, errors: ['plugin.json 必须是 JSON 对象'] };

  const id = raw.id;
  if (typeof id !== 'string' || !PLUGIN_ID_RE.test(id)) {
    errors.push('id 非法（小写字母开头，可含小写字母/数字/-/./_，允许 @scope/name）');
  }
  if (typeof raw.name !== 'string' || raw.name.trim() === '') errors.push('name 缺失');
  if (typeof raw.version !== 'string' || !PLUGIN_VERSION_RE.test(raw.version)) {
    errors.push('version 必须是合法版本号（如 1.0.0）');
  }
  const kind = raw.kind;
  if (typeof kind !== 'string' || !(PLUGIN_KINDS as readonly string[]).includes(kind)) {
    errors.push(`kind 必须是 ${PLUGIN_KINDS.join(' / ')}`);
  }

  // 接口版本：缺失 / 非整数 / 高于主程序 / 低于最低兼容版本 → 都给出明确原因
  const api = raw.apiVersion;
  if (api === undefined) {
    errors.push('apiVersion 缺失（必须声明依赖的接口版本）');
  } else if (typeof api !== 'number' || !Number.isInteger(api)) {
    errors.push('apiVersion 必须是整数');
  } else if (api > PLUGIN_API_VERSION) {
    errors.push(`apiVersion ${api} 高于本程序支持的 ${PLUGIN_API_VERSION}（插件需要更高版本的工作台）`);
  } else if (api < PLUGIN_API_VERSION) {
    errors.push(`apiVersion ${api} 低于本程序要求的 ${PLUGIN_API_VERSION}（插件过旧，需升级插件）`);
  }

  const main = raw.main;
  if (typeof main !== 'string' || !isSafeRelPath(main)) {
    errors.push('main 必须是插件目录内的相对路径（不得含 ..）');
  } else if (!/\.(mjs|js)$/i.test(main)) {
    errors.push('main 必须是 .mjs 或 .js');
  }

  if (typeof kind === 'string' && (PLUGIN_KINDS as readonly string[]).includes(kind)) {
    const key = KIND_SPEC_KEY[kind as PluginKind];
    const spec = raw[key as string];
    if (key === 'platform') {
      errors.push(...validatePlatformSpec(spec));
    } else if (key === 'aiProvider') {
      if (!isPlainObject(spec)) {
        errors.push('缺少 aiProvider 段');
      } else {
        if (typeof spec.id !== 'string' || !/^[a-z][a-z0-9-]{1,31}$/.test(spec.id)) {
          errors.push('aiProvider.id 非法（小写字母开头，可含数字与 -）');
        }
        if (typeof spec.label !== 'string' || spec.label.trim() === '') errors.push('aiProvider.label 缺失');
        if (typeof spec.openAiCompatible !== 'boolean') errors.push('aiProvider.openAiCompatible 必须是布尔值');
        if (spec.defaultBaseUrl !== undefined && !/^https?:\/\//.test(String(spec.defaultBaseUrl))) {
          errors.push('aiProvider.defaultBaseUrl 必须是 http(s) 地址');
        }
      }
    } else if (key === 'reviewScheduler') {
      if (!isPlainObject(spec)) {
        errors.push('缺少 reviewScheduler 段');
      } else {
        if (typeof spec.id !== 'string' || !/^[a-z][a-z0-9-]{1,31}$/.test(spec.id)) {
          errors.push('reviewScheduler.id 非法');
        }
        if (typeof spec.label !== 'string' || spec.label.trim() === '') errors.push('reviewScheduler.label 缺失');
        if (spec.deterministic !== true) {
          errors.push('reviewScheduler.deterministic 必须为 true（排期结果必须可复现）');
        }
      }
    } else if (key === 'feature') {
      if (!isPlainObject(spec)) {
        errors.push('缺少 feature 段');
      } else {
        if (typeof spec.id !== 'string' || !/^[a-z][a-z0-9-]{1,31}$/.test(spec.id)) {
          errors.push('feature.id 非法（小写字母开头，可含数字与 -）');
        }
        if (typeof spec.label !== 'string' || spec.label.trim() === '') errors.push('feature.label 缺失');
        if (spec.description !== undefined && typeof spec.description !== 'string') {
          errors.push('feature.description 必须是字符串');
        }
        const surfaces = spec.surfaces;
        const SURFACES = ['contests.toolbar', 'contests.finishedCard'];
        if (!Array.isArray(surfaces) || surfaces.length === 0 || surfaces.some((s) => typeof s !== 'string' || !SURFACES.includes(s))) {
          errors.push(`feature.surfaces 必须是 ${SURFACES.join(' / ')} 组成的非空数组`);
        }
        if (
          spec.platforms !== undefined &&
          (!Array.isArray(spec.platforms) ||
            spec.platforms.length === 0 ||
            spec.platforms.some((p) => typeof p !== 'string' || !PLUGIN_PLATFORM_ID_RE.test(p)))
        ) {
          errors.push('feature.platforms 必须是由合法平台 id 组成的非空数组');
        }
        if (typeof spec.ui !== 'string' || !isSafeRelPath(spec.ui) || !/\.(mjs|js)$/i.test(spec.ui)) {
          errors.push('feature.ui 必须是插件目录内的 .js / .mjs 相对路径（不得含 ..）');
        }
      }
    }
  }

  // 可选字段的形态（给了就得对）
  for (const key of ['author', 'description'] as const) {
    if (raw[key] !== undefined && typeof raw[key] !== 'string') errors.push(`${key} 必须是字符串`);
  }

  return { ok: errors.length === 0, errors };
}

/** 把清单收窄为可用的 PluginManifest（调用前必须已通过 validatePluginManifest） */
export function asPluginManifest(raw: unknown): PluginManifest {
  return raw as PluginManifest;
}

/**
 * 打包成签名摘要输入的**规范化 JSON**：键排序、无多余空白。
 *
 * 签名与校验两端都用它，保证「同样的清单得到同样的字节」——否则一个字段顺序差异
 * 就会让官方插件的签名校验失败。
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}
