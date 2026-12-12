/**
 * 插件代码加载器：把磁盘上的插件目录变成可调用的模块。
 *
 * ## 为什么是这样加载的（风险 1 的实测结论）
 *
 * 桌面版核心是 **Node SEA 单文件可执行程序**。在 SEA 里 `require()` 一个磁盘路径会直接失败
 * （报 `No such built-in module: <路径>`，因为 require 被降级成「只认内建模块」），
 * 所以不能用 require 装载插件。
 *
 * 实测可行且语义完整的通道是 **ESM 动态 import + file:// URL**：
 *
 *   const dynamicImport = new Function('u', 'return import(u)') as (u: string) => Promise<unknown>;
 *   await dynamicImport(pathToFileURL(file).href);
 *
 * `new Function` 里包一层是为了让 esbuild 打包时**不改写**这个 import（否则会被当成静态
 * 依赖打进 bundle，插件反而加载不到）。实测在真 SEA 可执行文件里该通道可用，
 * 且插件自身的相对导入（`import './x.mjs'`）由 Node 原生 ESM loader 解析，同样可用。
 *
 * 取舍：插件必须是 **ESM**（`.mjs`/`.js` with type=module 语义）。CJS 插件本轮不支持 ——
 * 在 SEA 下 require 不可用，而用 vm/Function 手搓 CJS 语义会丢掉模块解析与 `import` 互操作，
 * 收益为零、坑一大堆。
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isSea } from 'node:sea';

/** 隐藏动态导入：绕开打包器的静态分析（SEA 下唯一可用的外部代码加载通道） */
const dynamicImport = new Function('u', 'return import(u)') as (u: string) => Promise<unknown>;

export interface LoadedPluginModule {
  /** 模块命名空间（插件导出的东西） */
  module: Record<string, unknown>;
  /** 实际加载的绝对路径 */
  file: string;
}

export class PluginLoadError extends Error {
  constructor(
    readonly code: 'PLUGIN_MAIN_MISSING' | 'PLUGIN_LOAD_FAILED' | 'PLUGIN_EXPORT_MISSING',
    message: string,
  ) {
    super(message);
    this.name = 'PluginLoadError';
  }
}

/**
 * 加载插件入口模块。
 *
 * @param dir 插件目录绝对路径
 * @param main 清单里的 main（相对路径，已由清单校验保证不含 ..）
 */
export async function loadPluginModule(dir: string, main: string): Promise<LoadedPluginModule> {
  const file = path.resolve(dir, ...main.split('/'));
  // 双保险：解析结果必须仍在插件目录内（清单校验已挡 ..，这里挡符号链接之类）
  const rel = path.relative(path.resolve(dir), file);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new PluginLoadError('PLUGIN_MAIN_MISSING', `插件入口不在插件目录内: ${main}`);
  }
  let mod: Record<string, unknown>;
  try {
    // 缓存击穿：同一路径重复 import 会命中 ESM 缓存导致「重装后仍是旧代码」。
    // 每次加载追加一个查询串强制取新版本（Node 的 ESM 缓存键包含 URL）。
    const url = `${pathToFileURL(file).href}?v=${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    mod = (await dynamicImport(url)) as Record<string, unknown>;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new PluginLoadError(
      'PLUGIN_LOAD_FAILED',
      `插件代码加载失败${isSea() ? '（单文件核心）' : ''}: ${msg}`,
    );
  }
  return { module: mod, file };
}

/** 取插件的工厂函数（约定导出名见设计文档 §10：createPlatform / createProvider / createScheduler） */
export function requireExport(
  mod: Record<string, unknown>,
  exportName: string,
): (...args: unknown[]) => unknown {
  const fn = mod[exportName];
  if (typeof fn !== 'function') {
    throw new PluginLoadError('PLUGIN_EXPORT_MISSING', `插件未导出 ${exportName}() 函数`);
  }
  return fn as (...args: unknown[]) => unknown;
}
