/**
 * 插件安装与卸载。
 *
 * ## 三条安装通道（不限定只能装官方插件；非官方来源一律「风险自负」）
 *
 * 1. **官方列表**：应用内列出可安装的官方插件，用户勾选后下载安装。
 *    必须通过**签名校验**（见 signature.ts / trustedKeys.ts），否则拒绝。
 *    签名无法验证（没有公钥 / 验签失败）一律拒绝 —— 绝不回退成「信任」。
 * 2. **本地手动安装**：用户选择本机的插件文件（.zip）或文件夹。
 *    默认放行，但**必须由用户显式确认**（`acknowledgeLocal: true`），
 *    并在界面上明示「插件可读取登录 Cookie、API Key、题库与文件系统」。
 *    若本地包自带签名且验签失败 → 拒绝（签了却不匹配 = 内容被改过）。
 * 3. **第三方链接安装**：用户粘贴一个插件 zip 的下载地址，主程序下载后安装。
 *    来源于第三方、无法证明发布方身份，因此**无论是否带签名都必须由用户确认风险自负**
 *    （`acknowledgeRisk: true`），确认框里写明可能造成的后果与「风险自负」。
 *    自带签名但验签失败的同样拒绝。
 *
 * 非官方插件没有被验证过来源：主程序能保证的只有「清单合法、体积受限、不越出插件目录」，
 * 保证不了「代码无害」。这一点必须在界面上对用户讲清楚。
 *
 * ## 安装是「先校验再落地」
 *
 * 全程先写到临时目录，全部校验通过才原子地移动到 plugins/<id>；任何一步失败都不动
 * 已经装好的同名插件（除非显式覆盖），也不会留下半个目录。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import JSZip from 'jszip';
import type { Db } from '../db/index.ts';
import {
  validatePluginManifest,
  type PluginManifest,
} from '../../../shared/src/index.ts';
import {
  MANIFEST_FILE,
  listPluginFiles,
  verifyPluginSignature,
} from './signature.ts';
import { clearStaleReviewScheduler, unloadPlugin } from './runtime.ts';
import {
  ensurePlatformRow,
  ensurePluginTable,
  isSafePluginDirName,
  pluginDirName,
  pluginDirOf,
  pluginsRoot,
  upsertPluginRecord,
  deletePluginRecord,
  removePluginDir,
} from './store.ts';

export type InstallSource = 'official' | 'local' | 'third-party';

/** 非官方安装缺少用户确认时返回的分类码（界面据此提示「需要先确认风险」） */
export const LOCAL_CONFIRM_REQUIRED = 'PLUGIN_LOCAL_CONFIRM_REQUIRED';
export const RISK_CONFIRM_REQUIRED = 'PLUGIN_RISK_CONFIRM_REQUIRED';

/** 风险确认文案：本地安装与第三方链接安装共用同一段事实陈述 */
export const PLUGIN_RISK_STATEMENT =
  '插件与主程序在同一进程内运行，没有沙箱，可以读取你的登录 Cookie、AI API Key、刷题数据库，' +
  '以及工作台有权访问的本机文件。非官方插件无法验证来源，可能造成账号泄露或数据损坏，后果由你自行承担。';

export interface InstallRequest {
  source: InstallSource;
  /** 本地安装：文件夹路径 或 .zip 文件路径 */
  localPath?: string;
  /** 官方安装：已下载并解压前的 zip 内容（由 registry.ts 下载后传入） */
  zipBuffer?: Buffer;
  /**
   * 本地安装必须有用户确认：插件与主程序同进程，能读取 Cookie / API Key / 数据库 / 文件系统，
   * 没有真正的沙箱。这个标志只应由「用户点了确认」的前端请求带上来。
   */
  acknowledgeLocal?: boolean;
  /** 覆盖已安装的同 id 插件（升级/重装） */
  overwrite?: boolean;
}

export interface InstallResult {
  ok: boolean;
  /** 失败分类码（供前端显示可读原因） */
  code?: string;
  error?: string;
  plugin?: { id: string; name: string; version: string; kind: string };
}

/**
 * 递归复制目录（逐项 readdir + copyFile）。
 *
 * 不用 `fs.cpSync(..., { recursive: true })`：实测 Node v22.23.2 / Windows 上，**源路径含
 * 非 ASCII 字符**（如中文目录名）时它会直接原生崩溃（0xC0000409，进程不抛任何错误就退出）。
 * 插件放在「D:\下载\xxx」这类目录里时，一次本地安装就会带走整个服务。
 *
 * 符号链接一律拒绝：不跟随（会读到插件目录之外的内容），也不原样保留（它不参与签名摘要）。
 */
function copyDir(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
    else throw new Error(`插件目录含不支持的文件类型（符号链接等）: ${entry.name}`);
  }
}

/**
 * 把 zip 条目解压到内存，**边解压边计体积**：累计超过上限立即中止。
 *
 * 不能先 `entry.async('nodebuffer')` 再比大小 —— 那样单个条目会先被完整解压进内存，
 * 一个几十 GB 的「zip 炸弹」条目在大小检查生效前就把进程撑爆了。
 */
async function inflateEntry(entry: JSZip.JSZipObject, budget: number): Promise<Buffer> {
  // 用事件方式读（不用 for await）：jszip 的 nodeStream 在部分构建下不是异步可迭代对象
  const stream = entry.nodeStream('nodebuffer') as unknown as Readable;
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const abort = (e: Error): void => {
      if (settled) return;
      settled = true;
      // 超限后立刻掐断解压流，否则它会在后台把剩下的内容继续解完
      try {
        stream.destroy();
      } catch {
        // 流已经关闭
      }
      reject(e);
    };
    stream.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > budget) {
        abort(new Error('插件包解压后超过体积上限'));
        return;
      }
      chunks.push(buf);
    });
    stream.on('error', (e: Error) => abort(e));
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });
  });
}

/**
 * 从 zip 缓冲解压到目录。
 *
 * 安全：拒绝绝对路径与 `..` 穿越（zip 条目名是攻击者可控的，直接 path.join 会写出插件目录）；
 * 拒绝解压后总大小超过上限的包（zip 炸弹）。
 */
async function extractZip(buffer: Buffer, targetDir: string): Promise<void> {
  const zip = await JSZip.loadAsync(buffer);
  let total = 0;
  for (const [rawName, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const name = rawName.replace(/\\/g, '/');
    if (name.startsWith('/') || name.split('/').some((seg) => seg === '..')) continue;
    const data = await inflateEntry(entry, MAX_PLUGIN_BYTES - total);
    total += data.length;
    const dest = path.join(targetDir, ...name.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
  }
}

/**
 * 有些 zip 打包工具会给整个目录套一层顶层文件夹（my-plugin/plugin.json）。
 * 找到真正的插件根：优先当前目录有 plugin.json，其次唯一子目录里有。
 */
function resolvePluginRoot(dir: string): string | null {
  if (fs.existsSync(path.join(dir, MANIFEST_FILE))) return dir;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
  if (entries.length === 1) {
    const nested = path.join(dir, entries[0]!.name);
    if (fs.existsSync(path.join(nested, MANIFEST_FILE))) return nested;
  }
  return null;
}

/** 目录内文件大小总和（防止一个人为构造的插件把磁盘塞满；上限 64MB） */
function dirSize(dir: string): number {
  let total = 0;
  for (const rel of listPluginFiles(dir)) {
    total += fs.statSync(path.join(dir, ...rel.split('/'))).size;
  }
  return total;
}

const MAX_PLUGIN_BYTES = 64 * 1024 * 1024;

/**
 * 安装一个已经落到临时目录的插件。
 *
 * @param stagingDir 插件内容所在目录（已解压/已复制；本函数负责校验并原子落地）
 */
export function installFromStaging(
  db: Db,
  dataDir: string,
  stagingDir: string,
  req: InstallRequest,
): InstallResult {
  const root = resolvePluginRoot(stagingDir);
  if (!root) return { ok: false, code: 'PLUGIN_MANIFEST_MISSING', error: '插件缺少 plugin.json' };

  const size = dirSize(root);
  if (size > MAX_PLUGIN_BYTES) {
    return {
      ok: false,
      code: 'PLUGIN_TOO_LARGE',
      error: `插件体积 ${(size / 1024 / 1024).toFixed(1)}MB 超过上限 ${MAX_PLUGIN_BYTES / 1024 / 1024}MB`,
    };
  }

  const manifestText = fs.readFileSync(path.join(root, MANIFEST_FILE), 'utf8');
  let raw: unknown;
  try {
    raw = JSON.parse(manifestText);
  } catch (e) {
    return {
      ok: false,
      code: 'PLUGIN_MANIFEST_INVALID',
      error: `plugin.json 不是合法 JSON: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  const check = validatePluginManifest(raw, { local: req.source === 'local' });
  if (!check.ok) {
    return { ok: false, code: 'PLUGIN_MANIFEST_INVALID', error: check.errors.join('；') };
  }
  const manifest = raw as PluginManifest;

  // ---- 签名策略（见设计文档 §2） ----
  const sig = verifyPluginSignature(root, raw);
  if (req.source === 'official') {
    if (sig.status !== 'verified') {
      return {
        ok: false,
        code: 'PLUGIN_SIGNATURE_INVALID',
        error: `官方插件签名校验未通过：${sig.message}`,
      };
    }
  } else {
    // 非官方来源：签了却验不过 → 拒绝（内容与签名不符）。
    if (sig.status === 'invalid') {
      return { ok: false, code: 'PLUGIN_SIGNATURE_INVALID', error: sig.message };
    }
    // 需要用户确认的情形：第三方链接安装一律确认（无法证明发布方身份）；
    // 本地安装在未签名 / 未知密钥时确认。
    const confirmCode =
      req.source === 'third-party' ? RISK_CONFIRM_REQUIRED : LOCAL_CONFIRM_REQUIRED;
    if ((req.source === 'third-party' || sig.status !== 'verified') && req.acknowledgeLocal !== true) {
      return {
        ok: false,
        code: confirmCode,
        error: `${PLUGIN_RISK_STATEMENT}（${sig.message}）`,
      };
    }
  }

  // ---- 冲突检查 ----
  ensurePluginTable(db);
  const id = manifest.id;
  if (!isSafePluginDirName(pluginDirName(id))) {
    return { ok: false, code: 'PLUGIN_ID_INVALID', error: `插件 id 无法映射为安全目录名: ${id}` };
  }
  const existing = db.prepare('SELECT id FROM installed_plugins WHERE id = ?').get(id);
  if (existing && req.overwrite !== true) {
    return { ok: false, code: 'PLUGIN_ALREADY_INSTALLED', error: `插件 ${id} 已安装（可先卸载或选择覆盖）` };
  }
  if (manifest.kind === 'platform') {
    const pid = manifest.platform!.meta.id;
    // 主程序不再内置任何 OJ：平台 id 只在「已安装插件之间」判冲突
    const owner = db
      .prepare("SELECT id FROM installed_plugins WHERE id != ? AND kind = 'platform'")
      .all(id) as Array<{ id: string }>;
    for (const other of owner) {
      const otherDir = pluginDirOf(dataDir, other.id);
      try {
        const otherRaw = JSON.parse(fs.readFileSync(path.join(otherDir, MANIFEST_FILE), 'utf8')) as PluginManifest;
        if (otherRaw?.platform?.meta?.id === pid) {
          return {
            ok: false,
            code: 'PLUGIN_PLATFORM_CONFLICT',
            error: `平台 id "${pid}" 已被已安装插件 ${other.id} 占用`,
          };
        }
      } catch {
        // 其它插件清单坏了：不影响本次判定
      }
    }
  }

  // ---- 原子落地 ----
  const target = pluginDirOf(dataDir, id);
  fs.mkdirSync(pluginsRoot(dataDir), { recursive: true });
  const tmpTarget = `${target}.installing-${crypto.randomBytes(4).toString('hex')}`;
  try {
    copyDir(root, tmpTarget);
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(tmpTarget, target);
  } catch (e) {
    fs.rmSync(tmpTarget, { recursive: true, force: true });
    return {
      ok: false,
      code: 'PLUGIN_INSTALL_FAILED',
      error: `写入插件目录失败: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  // 覆盖安装（升级/重装）：旧版本如果仍在运行，先撤掉它的运行期注册（平台条目、适配器、
  // 站点限速）。否则随后重新加载时，平台 id 的占用检查命中的是它自己的旧实例，
  // 会被误判成 PLUGIN_PLATFORM_CONFLICT —— 文件已是新版，内存里却继续跑旧代码。
  unloadPlugin(id);

  upsertPluginRecord(db, {
    id,
    name: manifest.name,
    version: manifest.version,
    kind: manifest.kind,
    apiVersion: manifest.apiVersion,
    source: req.source,
    signatureKeyId: sig.status === 'verified' ? sig.keyId : null,
    enabled: true,
  });

  // 平台行必须先登记：submissions.platform 有外键指向 platforms 表
  if (manifest.kind === 'platform') {
    ensurePlatformRow(db, manifest.platform!.meta.id, manifest.platform!.meta.name, manifest.platform!.meta.hasOfficialApi);
  }

  return {
    ok: true,
    plugin: { id, name: manifest.name, version: manifest.version, kind: manifest.kind },
  };
}

/** 从本地路径（文件夹或 .zip）安装 */
export async function installFromLocalPath(
  db: Db,
  dataDir: string,
  localPath: string,
  opts: { acknowledgeLocal?: boolean; overwrite?: boolean } = {},
): Promise<InstallResult> {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(localPath);
  } catch {
    return { ok: false, code: 'PLUGIN_PATH_NOT_FOUND', error: `路径不存在: ${localPath}` };
  }
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'icpc-plugin-'));
  try {
    if (stat.isDirectory()) {
      copyDir(localPath, staging);
    } else if (/\.zip$/i.test(localPath)) {
      const extracted = await extractZipSafely(fs.readFileSync(localPath), staging);
      if (!extracted.ok) return extracted.result;
    } else {
      return {
        ok: false,
        code: 'PLUGIN_PATH_UNSUPPORTED',
        error: '本地安装只支持插件文件夹或 .zip 文件',
      };
    }
    return installFromStaging(db, dataDir, staging, {
      source: 'local',
      acknowledgeLocal: opts.acknowledgeLocal,
      overwrite: opts.overwrite,
    });
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** 解压 zip；包本身有问题（不是 zip / 超过体积上限）时返回失败结果而不是抛出 */
async function extractZipSafely(
  buffer: Buffer,
  staging: string,
): Promise<{ ok: true } | { ok: false; result: InstallResult }> {
  try {
    await extractZip(buffer, staging);
    return { ok: true };
  } catch (e) {
    return {
      ok: false,
      result: {
        ok: false,
        code: 'PLUGIN_PACKAGE_INVALID',
        error: `插件包无法解压: ${e instanceof Error ? e.message : String(e)}`,
      },
    };
  }
}

/** 从官方源下载好的 zip 内容安装 */
export async function installFromZipBuffer(
  db: Db,
  dataDir: string,
  zipBuffer: Buffer,
  opts: { overwrite?: boolean } = {},
): Promise<InstallResult> {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'icpc-plugin-'));
  try {
    const extracted = await extractZipSafely(zipBuffer, staging);
    if (!extracted.ok) return extracted.result;
    return installFromStaging(db, dataDir, staging, {
      source: 'official',
      overwrite: opts.overwrite,
    });
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** 第三方链接下载的时限（含读取响应体） */
const URL_DOWNLOAD_TIMEOUT_MS = 60_000;

/**
 * 第三方链接是否允许由主程序代为下载。
 *
 * 只接受 http/https，并拒绝指向本机或内网的字面量地址：这个接口由本机服务端发起请求，
 * 不能被当成访问 `http://127.0.0.1:端口/...`、路由器管理页等内网资源的跳板。
 * （按域名解析到内网的情况不在此检查之内 —— 接口有 CSRF 防护，只有用户本人能触发。）
 */
export function isDownloadableUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; error: string } {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, error: '链接格式不正确' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: '只支持 http / https 链接' };
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, error: '链接不能包含用户名或密码' };
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return { ok: false, error: '不允许下载本机地址的插件包' };
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    const reserved =
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168);
    if (reserved) return { ok: false, error: '不允许下载本机或内网地址的插件包' };
  } else if (host.includes(':')) {
    // IPv6 字面量：回环 / 链路本地 / 唯一本地地址
    if (host === '::' || host === '::1' || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) {
      return { ok: false, error: '不允许下载本机或内网地址的插件包' };
    }
  }
  return { ok: true, url };
}

/** 下载插件 zip；边读边计体积，超过上限立即中止（不先把整个响应读进内存） */
async function downloadZip(url: URL, fetchFn: typeof fetch): Promise<InstallResult & { buffer?: Buffer }> {
  try {
    const res = await fetchFn(url, {
      signal: AbortSignal.timeout(URL_DOWNLOAD_TIMEOUT_MS),
      redirect: 'follow',
    });
    if (!res.ok) return { ok: false, code: 'PLUGIN_DOWNLOAD_FAILED', error: `下载失败：HTTP ${res.status}` };
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_PLUGIN_BYTES) {
      return { ok: false, code: 'PLUGIN_TOO_LARGE', error: '插件包超过体积上限，已拒绝下载' };
    }
    if (!res.body) return { ok: false, code: 'PLUGIN_DOWNLOAD_FAILED', error: '下载失败：响应没有内容' };
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_PLUGIN_BYTES) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, code: 'PLUGIN_TOO_LARGE', error: '插件包超过体积上限，已拒绝下载' };
      }
      chunks.push(Buffer.from(value));
    }
    return { ok: true, buffer: Buffer.concat(chunks) };
  } catch (e) {
    return {
      ok: false,
      code: 'PLUGIN_DOWNLOAD_FAILED',
      error: `下载失败：${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/**
 * 从第三方链接安装插件（zip 下载地址）。
 *
 * 必须带用户确认（`acknowledgeRisk`）：第三方插件无法验证发布方，风险由用户自行承担。
 * 确认在下载**之前**检查 —— 没确认就不该替用户去连一个未知地址。
 */
export async function installFromUrl(
  db: Db,
  dataDir: string,
  rawUrl: string,
  opts: { acknowledgeRisk?: boolean; overwrite?: boolean; fetchFn?: typeof fetch } = {},
): Promise<InstallResult> {
  const target = isDownloadableUrl(rawUrl);
  if (!target.ok) return { ok: false, code: 'PLUGIN_URL_INVALID', error: target.error };
  if (opts.acknowledgeRisk !== true) {
    return { ok: false, code: RISK_CONFIRM_REQUIRED, error: PLUGIN_RISK_STATEMENT };
  }
  const dl = await downloadZip(target.url, opts.fetchFn ?? fetch);
  if (!dl.ok || !dl.buffer) return dl;
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'icpc-plugin-'));
  try {
    const extracted = await extractZipSafely(dl.buffer, staging);
    if (!extracted.ok) return extracted.result;
    return installFromStaging(db, dataDir, staging, {
      source: 'third-party',
      acknowledgeLocal: true,
      overwrite: opts.overwrite,
    });
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export interface UninstallResult {
  ok: boolean;
  error?: string;
  /** 卸载后仍保留的平台 id（其历史数据继续可查看） */
  retainedPlatforms: string[];
}

/**
 * 卸载插件。
 *
 * **只删插件文件与注册，绝不删数据库里的任何数据**（用户要求：卸载后已有数据保留，
 * 重新安装后恢复可用）。平台行、题目、提交、参赛记录、题库缓存全部原样保留；
 * 重新装上同一平台 id 的插件后，旧数据立刻又能用。
 */
export function uninstallPlugin(db: Db, dataDir: string, pluginId: string): UninstallResult {
  ensurePluginTable(db);
  const row = db.prepare('SELECT id FROM installed_plugins WHERE id = ?').get(pluginId);
  if (!row) return { ok: false, error: '插件未安装', retainedPlatforms: [] };
  // 先撤运行期注册：文件删了但注册还在，会留下一个「平台在列表里、代码已不存在」的僵尸
  // （调用方通常已先 unloadPlugin，这里是幂等的兜底）。
  unloadPlugin(pluginId);
  // 被卸载的如果是正在使用的排期插件，复习调度设置要复位（否则指向一个不存在的算法）
  clearStaleReviewScheduler(db);

  const retained: string[] = [];
  const dir = pluginDirOf(dataDir, pluginId);
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_FILE), 'utf8')) as PluginManifest;
    if (raw?.platform?.meta?.id) retained.push(raw.platform.meta.id);
  } catch {
    // 清单坏了也照样允许卸载（否则用户无法清理一个损坏的插件）
  }

  try {
    removePluginDir(dataDir, pluginId);
  } catch (e) {
    return {
      ok: false,
      error: `删除插件目录失败: ${e instanceof Error ? e.message : String(e)}`,
      retainedPlatforms: retained,
    };
  }
  deletePluginRecord(db, pluginId);
  return { ok: true, retainedPlatforms: retained };
}
