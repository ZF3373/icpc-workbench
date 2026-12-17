/**
 * 打包、签名并自检官方 OJ 插件（发布到官方插件仓库 ZF3373/ICPCWorkbench-plugins 时运行）。
 *
 * 运行（在仓库根目录）：
 *   npx tsx server/scripts/build-official-plugins.ts --key D:\icpc-plugin-signing\private.pem
 *
 * 可选参数：
 *   --out <目录>      产物目录（默认 official-plugins/dist）
 *   --tag <Release 标签>  索引里 downloadUrl 用的标签（默认 `<插件 id>-v<版本>`，与官方仓库惯例一致）
 *   --only <id>       只构建一个插件（可重复）
 *   --bundle          同时把插件包复制到 server/assets/bundled-plugins（随安装包分发、首启自动安装）
 *
 * 产物（每个插件）：
 *   <out>/<插件 id>/plugin.json + plugin.mjs + signature.json   —— 已签名的插件目录
 *   <out>/<插件 id>-<版本>.zip                                   —— 发布用的包（文件在 zip 根）
 *   <out>/index.json                                            —— 官方索引条目（含 sha256 / size）
 *
 * 私钥只存在于发布方机器（--key 指定的 PEM 文件，或环境变量 ICPC_PLUGIN_SIGNING_KEY），
 * **不要**写进仓库。签完会用主程序同一套验签逻辑复核：验不过直接失败，不产出索引。
 *
 * 自检（不联网）：清单校验 → 验签 → 动态加载 plugin.mjs 调对应工厂
 * （createPlatform / createFeature）→ 平台插件逐项断言能力形状与平台特定行为，
 * 功能插件断言 handle 与浏览器端 UI 文件。联网的真实拉取不在这里做。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import JSZip from 'jszip';
import { validatePluginManifest } from '../../shared/src/index.ts';
import {
  MANIFEST_FILE,
  listPluginFiles,
  signPluginDir,
  verifyPluginSignature,
} from '../src/plugins/signature.ts';
import { trustedKeys } from '../src/plugins/trustedKeys.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC_ROOT = path.join(REPO_ROOT, 'official-plugins');
/** 官方插件仓库的 Release 下载前缀（见 server/src/plugins/officialRegistry.ts 的默认索引地址） */
const RELEASE_BASE = 'https://github.com/ZF3373/ICPCWorkbench-plugins/releases/download';

function argValues(flag: string): string[] {
  const out: string[] = [];
  process.argv.forEach((a, i) => {
    if (a === flag && process.argv[i + 1]) out.push(process.argv[i + 1]!);
  });
  return out;
}

function argValue(flag: string): string | undefined {
  return argValues(flag)[0];
}

function fail(message: string): never {
  console.error(`构建失败：${message}`);
  process.exit(1);
}

const outRoot = path.resolve(argValue('--out') ?? path.join(SRC_ROOT, 'dist'));
const keyFile = argValue('--key');
const pem = keyFile ? fs.readFileSync(path.resolve(keyFile), 'utf8') : process.env.ICPC_PLUGIN_SIGNING_KEY;
if (!pem || pem.trim() === '') fail('缺少私钥：用 --key <PEM 文件> 或设置环境变量 ICPC_PLUGIN_SIGNING_KEY');

let privateKey: crypto.KeyObject;
try {
  privateKey = crypto.createPrivateKey({ key: pem, format: 'pem' });
} catch {
  fail('私钥无法解析（需要 PEM 格式的 Ed25519 私钥）');
}
if (privateKey.asymmetricKeyType !== 'ed25519') {
  fail(`私钥必须是 ed25519，实际为 ${privateKey.asymmetricKeyType}`);
}

const only = new Set(argValues('--only'));
const pluginDirs = fs
  .readdirSync(SRC_ROOT, { withFileTypes: true })
  .filter((e) => e.isDirectory() && e.name !== 'common' && e.name !== 'dist')
  .map((e) => path.join(SRC_ROOT, e.name))
  .filter((dir) => fs.existsSync(path.join(dir, MANIFEST_FILE)))
  .filter((dir) => only.size === 0 || only.has(path.basename(dir)));

if (pluginDirs.length === 0) fail('official-plugins 下没有找到任何插件');

/**
 * 打包时把「依赖主程序运行时」的服务端模块换成插件自己的垫片。
 *
 * 三处不能原样打包：
 * - `adapters/qojAgent.ts` —— 进程内队列由主程序持有（壳内 WebView 来主程序领任务），插件只能经
 *   `ctx.shell` 转调（见 official-plugins/common/shims/qojAgent.ts）；
 * - `platform/index.ts` —— 平台注册表在主程序里，插件经 `ctx.listPlatforms()` 拿最小信息；
 * - `knowledge/store.ts` —— 用户数据目录由主程序给出（`ctx.dataDir`）。
 *
 * 只替换 `server/src` 下的导入；垫片自己不会被再替换。垫片缺了源码用到的导出时 esbuild 会直接
 * 报「No matching export」让构建失败 —— 宁可构建时炸，也不要装上后运行期才发现。
 */
const SHIM_DIR = path.join(SRC_ROOT, 'common', 'shims');
const SERVER_SRC = path.join(REPO_ROOT, 'server', 'src');
const shimPlugin: esbuild.Plugin = {
  name: 'official-plugin-shims',
  setup(build) {
    const redirect = (shim: string) => (args: { resolveDir: string }) =>
      args.resolveDir.startsWith(SERVER_SRC) ? { path: path.join(SHIM_DIR, shim) } : null;
    build.onResolve({ filter: /qojAgent\.ts$/ }, redirect('qojAgent.ts'));
    build.onResolve({ filter: /platform[\\/]index\.ts$/ }, redirect('platformRegistry.ts'));
    build.onResolve({ filter: /knowledge[\\/]store\.ts$/ }, redirect('dataDir.ts'));
  },
};

/** 各平台**必须**具备的能力（与内置平台的能力矩阵一致；缺一项就失败） */
const REQUIRED_CAPS: Record<string, string[]> = {
  codeforces: ['adapter', 'bankFetcher', 'metaFetcher', 'calendar', 'participation', 'statement'],
  atcoder: ['adapter', 'bankFetcher', 'metaFetcher', 'calendar', 'participation', 'statement'],
  luogu: ['adapter', 'bankFetcher', 'metaFetcher', 'calendar', 'participation', 'statement'],
  nowcoder: ['adapter', 'bankFetcher', 'metaFetcher', 'calendar', 'participation', 'statement'],
  daimayuan: ['adapter', 'bankFetcher', 'metaFetcher', 'calendar', 'statement'],
  dashoj: ['adapter', 'bankFetcher', 'metaFetcher', 'calendar', 'statement'],
  shumeng: ['adapter', 'bankFetcher', 'metaFetcher', 'calendar', 'statement'],
  jisuanke: ['adapter', 'bankFetcher', 'metaFetcher', 'calendar', 'participation', 'statement'],
  leetcode: ['adapter', 'bankFetcher', 'metaFetcher', 'calendar', 'statement'],
  // PTA：公开题集难度实测恒为 0（教师未标注）→ 没有难度回填来源
  pta: ['adapter', 'bankFetcher', 'calendar', 'statement'],
  // QOJ：无公开题库页；赛事日历来自 /contests 页面；难度来自 ICPC/CCPC 榜单
  qoj: ['adapter', 'metaFetcher', 'calendar', 'participation', 'statement'],
  // VJudge：转发站，本身不提供题库 / 难度；赛事日历来自公开 /contest/data
  vjudge: ['adapter', 'calendar', 'statement'],
};

/** 各平台**不应**出现的能力（声明了就说明移植时把不该带的东西带上了） */
const FORBIDDEN_CAPS: Record<string, string[]> = {
  pta: ['metaFetcher'],
  qoj: ['bankFetcher'],
  vjudge: ['bankFetcher', 'metaFetcher', 'participation'],
};

/** 能力形状断言：缺一项 / 多一项都失败（装上才发现少个函数更难查） */
function assertCaps(id: string, platformKey: string, produced: Record<string, unknown>): void {
  const required = REQUIRED_CAPS[platformKey];
  if (required === undefined) fail(`${id}：REQUIRED_CAPS 没有登记平台 ${platformKey} 的能力矩阵`);
  for (const name of required) {
    const value = produced[name];
    const ok = name === 'adapter' ? value !== undefined && value !== null : typeof value === 'function' || (typeof value === 'object' && value !== null);
    if (!ok) fail(`${id}：createPlatform() 产出的能力不完整 → ${name}`);
  }
  for (const name of FORBIDDEN_CAPS[platformKey] ?? []) {
    if (produced[name] !== undefined) fail(`${id}：不应声明能力 ${name}`);
  }
  const adapter = produced.adapter as
    | { fetchUserSubmissions?: unknown; problemUrl?: unknown }
    | undefined;
  if (typeof adapter?.fetchUserSubmissions !== 'function') fail(`${id}：adapter.fetchUserSubmissions 缺失`);
  if (typeof adapter?.problemUrl !== 'function') fail(`${id}：adapter.problemUrl 缺失`);
}

/** 平台特定行为自检（不联网）：用固定样例验证提取与归因规则 */
const BEHAVIOR_CHECKS: Record<string, (produced: Record<string, unknown>) => void> = {
  codeforces(p) {
    const adapter = p.adapter as { problemUrl: (x: { problemKey: string }) => string };
    const url = adapter.problemUrl({ problemKey: '4A' });
    if (!url.includes('codeforces.com')) fail(`codeforces：problemUrl 返回了意外地址 ${url}`);
    const contestIdOf = p.contestIdOf as (k: string, u: string | null) => string | null;
    if (contestIdOf('4A', null) !== '4') fail('codeforces：contestIdOf("4A") 应为 "4"');
    // 纯数字题号以 URL 里的比赛号为准（92101 = 比赛 921 的 01 题）
    if (contestIdOf('92101', 'https://codeforces.com/contest/921/problem/01') !== '921') {
      fail('codeforces：纯数字题号应优先取 URL 里的比赛号');
    }
  },
  atcoder(p) {
    const extract = (p.statement as { extract?: (h: string) => string }).extract;
    if (typeof extract !== 'function') fail('atcoder：statement.extract 缺失');
    const html =
      '<div id="task-statement"><span class="lang"><span class="lang-ja">日本語の問題文です。これは十分な長さがあります。</span>' +
      '<span class="lang-en">You are given N integers. Find the maximum sum. Constraints: 1 ≤ N ≤ 2e5.</span></span></div>';
    const text = extract(html);
    if (!text.includes('maximum sum')) fail(`atcoder：题面提取没有取到英文正文（得到：${text.slice(0, 60)}）`);
    const contestIdOf = p.contestIdOf as (k: string, u: string | null) => string | null;
    if (contestIdOf('abc300_a', 'https://atcoder.jp/contests/abc300/tasks/abc300_a') !== 'abc300') {
      fail('atcoder：contestIdOf 应从 URL 取比赛号');
    }
  },
  luogu(p) {
    const extract = (p.statement as { extract?: (h: string) => string }).extract;
    if (typeof extract !== 'function') fail('luogu：statement.extract 缺失');
    const html =
      '<script id="lentille-context">{"data":{"problem":{"title":"A+B","description":"给定两个整数，求它们的和。",' +
      '"inputFormat":"一行两个整数。","outputFormat":"一行一个整数。","samples":[["1 2","3"]]}}}</script>';
    const text = extract(html);
    if (!text.includes('题目描述') || !text.includes('样例 1')) fail(`luogu：题面提取缺章节（得到：${text.slice(0, 60)}）`);
    const fields = p.credentialFields as Array<{ cookieName: string }>;
    if (!Array.isArray(fields) || !fields.some((f) => f.cookieName === '__client_id')) {
      fail('luogu：credentialFields 缺少 __client_id');
    }
  },
  nowcoder(p) {
    const statement = p.statement as { support?: string };
    if (statement.support !== 'gated') fail('nowcoder：statement.support 应为 gated');
  },
  daimayuan(p) {
    const url = (p.adapter as { problemUrl: (x: { problemKey: string }) => string }).problemUrl({ problemKey: 'P1001' });
    if (!url.includes('daimayuan.top')) fail(`daimayuan：problemUrl 返回了意外地址 ${url}`);
    const forwarding = p.forwarding as { vjudgeOj?: string } | undefined;
    if (forwarding?.vjudgeOj !== '代码源') fail('daimayuan：forwarding.vjudgeOj 应为「代码源」');
  },
  dashoj(p) {
    const url = (p.adapter as { problemUrl: (x: { problemKey: string }) => string }).problemUrl({ problemKey: 'P1001' });
    if (!url.includes('dashoj.com')) fail(`dashoj：problemUrl 返回了意外地址 ${url}`);
  },
  shumeng(p) {
    const url = (p.adapter as { problemUrl: (x: { problemKey: string }) => string }).problemUrl({ problemKey: 'P1001' });
    if (!url.includes('shumeng.tech')) fail(`shumeng：problemUrl 返回了意外地址 ${url}`);
    const fields = p.credentialFields as Array<{ cookieName: string }>;
    if (!Array.isArray(fields) || !fields.some((f) => f.cookieName === 'sid')) fail('shumeng：credentialFields 缺少 sid');
  },
  jisuanke(p) {
    const contestIdOf = p.contestIdOf as (k: string, u: string | null) => string | null;
    if (contestIdOf('123-456', null) !== '123') fail('jisuanke：contestIdOf("123-456") 应为 "123"');
    if (contestIdOf('T1001', null) !== null) fail('jisuanke：练习题键不应命中比赛号');
    const contestUrl = p.contestUrl as (id: string) => string;
    if (contestUrl('123') !== 'https://www.jisuanke.com/contest/123') fail('jisuanke：contestUrl 地址不对');
    const forwarding = p.forwarding as { vjudgeOj?: string } | undefined;
    if (forwarding?.vjudgeOj !== '计蒜客') fail('jisuanke：forwarding.vjudgeOj 应为「计蒜客」');
  },
  leetcode(p) {
    const url = (p.adapter as { problemUrl: (x: { problemKey: string }) => string }).problemUrl({ problemKey: 'two-sum' });
    if (!url.includes('leetcode.cn')) fail(`leetcode：problemUrl 返回了意外地址 ${url}`);
    const fields = p.credentialFields as Array<{ cookieName: string }>;
    if (!Array.isArray(fields) || !fields.some((f) => f.cookieName === 'LEETCODE_SESSION')) {
      fail('leetcode：credentialFields 缺少 LEETCODE_SESSION');
    }
  },
  pta(p) {
    const fields = p.credentialFields as Array<{ cookieName: string }>;
    if (!Array.isArray(fields) || !fields.some((f) => f.cookieName === 'PTASession')) {
      fail('pta：credentialFields 缺少 PTASession');
    }
    const statement = p.statement as { support?: string };
    if (statement.support !== 'unsupported') fail('pta：statement.support 应为 unsupported');
  },
  qoj(p) {
    const contestIdOf = p.contestIdOf as (k: string, u: string | null) => string | null;
    if (contestIdOf('2513-14301', null) !== '2513') fail('qoj：contestIdOf("2513-14301") 应为 "2513"');
    if (contestIdOf('9242', null) !== null) fail('qoj：普通题键不应命中比赛号');
    const contestUrl = p.contestUrl as (id: string) => string;
    if (contestUrl('2513') !== 'https://qoj.ac/contest/2513') fail('qoj：contestUrl 地址不对');
    if (p.userAgentField !== 'ua') fail('qoj：userAgentField 应为 "ua"（cf_clearance 与签发它的 UA 绑定）');
    const forwarding = p.forwarding as { vjudgeOj?: string } | undefined;
    if (forwarding?.vjudgeOj !== 'QOJ') fail('qoj：forwarding.vjudgeOj 应为「QOJ」');
  },
  vjudge(p) {
    const adapter = p.adapter as { enrichSubmissions?: unknown };
    if (typeof adapter.enrichSubmissions !== 'function') fail('vjudge：adapter.enrichSubmissions 缺失（原站提交号去重会失效）');
    const statement = p.statement as { support?: string };
    if (statement.support !== 'unsupported') fail('vjudge：statement.support 应为 unsupported');
  },
};

interface IndexEntry {
  id: string;
  name: string;
  version: string;
  kind: string;
  description?: string;
  author?: string;
  downloadUrl: string;
  sha256: string;
  size: number;
  apiVersion: number;
}

const entries: IndexEntry[] = [];
fs.mkdirSync(outRoot, { recursive: true });

for (const dir of pluginDirs) {
  const pluginKey = path.basename(dir);
  const manifestRaw: unknown = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_FILE), 'utf8'));
  const check = validatePluginManifest(manifestRaw);
  if (!check.ok) fail(`${pluginKey}：清单未通过校验：\n  ${check.errors.join('\n  ')}`);
  const manifest = manifestRaw as {
    id: string;
    name: string;
    version: string;
    kind: string;
    apiVersion: number;
    description?: string;
    author?: string;
    main: string;
    feature?: { id: string; ui: string };
  };
  if (manifest.kind !== 'platform' && manifest.kind !== 'feature') {
    fail(`${pluginKey}：构建脚本目前只支持 platform 与 feature 两类插件（收到 kind=${manifest.kind}）`);
  }

  const outDir = path.join(outRoot, manifest.id);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  // 1) 打包：单文件 ESM，不留任何对主程序源码目录的引用
  await esbuild.build({
    entryPoints: [path.join(dir, 'entry.ts')],
    outfile: path.join(outDir, manifest.main),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    charset: 'utf8',
    legalComments: 'eof',
    logLevel: 'warning',
    plugins: [shimPlugin],
    banner: {
      js: `// ${manifest.id} v${manifest.version} —— ICPC Workbench 官方插件（由官方插件仓库发布，签名校验后安装）\n`,
    },
  });

  // 1b) 功能插件的浏览器端 UI：独立打包为 ESM（不依赖主程序的构建管线）
  if (manifest.kind === 'feature') {
    const feature = manifest.feature!;
    const uiSource = ['ui.tsx', 'ui.ts', 'ui.mts', 'ui.mjs']
      .map((name) => path.join(dir, name))
      .find((file) => fs.existsSync(file));
    if (!uiSource) fail(`${manifest.id}：feature.ui 声明为 ${feature.ui}，但源码目录缺少 ui.ts/ui.tsx`);
    await esbuild.build({
      entryPoints: [uiSource],
      outfile: path.join(outDir, feature.ui),
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['chrome110', 'firefox110', 'safari16'],
      charset: 'utf8',
      legalComments: 'eof',
      logLevel: 'warning',
      define: { 'process.env.NODE_ENV': '"production"' },
      banner: {
        js: `// ${manifest.id} v${manifest.version} —— ICPC Workbench 官方功能插件界面（签名校验后安装）\n`,
      },
    });
  }

  // 2) 清单原样落地（签名摘要按目录内容算，清单必须逐字一致）
  fs.copyFileSync(path.join(dir, MANIFEST_FILE), path.join(outDir, MANIFEST_FILE));

  // 3) 签名 + 用主程序同一套逻辑复核
  const signature = signPluginDir(outDir, manifestRaw, privateKey);
  fs.writeFileSync(path.join(outDir, 'signature.json'), `${JSON.stringify(signature, null, 2)}\n`);
  const verified = verifyPluginSignature(outDir, manifestRaw);
  if (verified.status !== 'verified') fail(`${manifest.id}：签完后验签未通过 → ${verified.message}`);
  if (!Object.hasOwn(trustedKeys(), signature.keyId)) {
    fail(`${manifest.id}：签名密钥 ${signature.keyId} 不在主程序的信任表里（官方安装会被拒）`);
  }

  // 4) 自检：加载产物 → 调对应工厂 → 断言插件声明的能力确实存在
  const mod = (await import(pathToFileURL(path.join(outDir, manifest.main)).href)) as {
    createPlatform?: (ctx: unknown) => unknown;
    createFeature?: (ctx: unknown) => unknown;
  };
  const smokeCtx = {
    apiVersion: manifest.apiVersion,
    pluginId: manifest.id,
    pluginDir: outDir,
    dataDir: path.join(outRoot, '.smoke-data'),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    // 运行时注入的能力（QOJ / VJudge / 功能插件会用到）：自检里给最小桩，不联网
    listPlatforms: () => [{ id: 'codeforces', vjudgeOj: 'CodeForces' }],
    shell: {
      fetchPage: async () => ({ status: 200, body: '' }),
      agentAlive: () => false,
    },
    services: {
      training: {
        enabledCalendar: async () => [],
        virtualChoices: async () => ({ choices: [], min: 0, max: 0 }),
        startVirtual: async () => ({}),
        enabledAccounts: () => [],
        sessions: () => [],
        session: () => ({}),
        finishSession: () => ({}),
        retrySession: () => ({}),
        setSessionFocus: () => ({}),
      },
    },
  };
  if (manifest.kind === 'feature') {
    if (typeof mod.createFeature !== 'function') fail(`${manifest.id}：plugin.mjs 没有导出 createFeature()`);
    const produced = (await mod.createFeature(smokeCtx)) as Record<string, unknown>;
    if (!produced || typeof produced !== 'object') fail(`${manifest.id}：createFeature() 必须返回对象`);
    if (produced.handle !== undefined && typeof produced.handle !== 'function') {
      fail(`${manifest.id}：createFeature().handle 必须是函数`);
    }
    const uiFile = path.join(outDir, ...manifest.feature!.ui.split('/'));
    if (!fs.existsSync(uiFile) || fs.statSync(uiFile).size === 0) {
      fail(`${manifest.id}：浏览器端 UI 文件 ${manifest.feature!.ui} 缺失或为空`);
    }
  } else {
    if (typeof mod.createPlatform !== 'function') fail(`${manifest.id}：plugin.mjs 没有导出 createPlatform()`);
    const produced = (await mod.createPlatform(smokeCtx)) as Record<string, unknown>;
    assertCaps(manifest.id, pluginKey, produced);
    BEHAVIOR_CHECKS[pluginKey]?.(produced);
  }

  // 5) zip：文件放在包根（安装器两种布局都认，但根布局最省事）
  const zip = new JSZip();
  for (const rel of [...listPluginFiles(outDir), 'signature.json']) {
    zip.file(rel, fs.readFileSync(path.join(outDir, ...rel.split('/'))));
  }
  const zipBuf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } });
  const zipName = `${manifest.id}-${manifest.version}.zip`;
  fs.writeFileSync(path.join(outRoot, zipName), zipBuf);

  // 官方仓库的惯例：每个插件一个 Release，标签为 `<插件 id>-v<版本>`（见仓库 README 的发布步骤）
  const tag = argValue('--tag') ?? `${manifest.id}-v${manifest.version}`;
  entries.push({
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    kind: manifest.kind,
    ...(manifest.description ? { description: manifest.description } : {}),
    ...(manifest.author ? { author: manifest.author } : {}),
    downloadUrl: `${RELEASE_BASE}/${tag}/${zipName}`,
    sha256: crypto.createHash('sha256').update(zipBuf).digest('hex'),
    size: zipBuf.length,
    apiVersion: manifest.apiVersion,
  });

  const mjsSize = fs.statSync(path.join(outDir, manifest.main)).size;
  const kindLabel = manifest.kind === 'feature' ? `功能=${manifest.feature!.id}` : `平台=${pluginKey}`;
  const uiSize = manifest.kind === 'feature' ? fs.statSync(path.join(outDir, ...manifest.feature!.ui.split('/'))).size : 0;
  console.log(
    `✔ ${manifest.id} v${manifest.version}  ${kindLabel}  plugin.mjs=${(mjsSize / 1024).toFixed(1)}KB  ` +
      `${manifest.kind === 'feature' ? `ui.js=${(uiSize / 1024).toFixed(1)}KB  ` : ''}` +
      `zip=${(zipBuf.length / 1024).toFixed(1)}KB  keyId=${signature.keyId}`,
  );
}

const indexPath = path.join(outRoot, 'index.json');
// 只构建部分插件（--only）时，索引里**保留未重建插件的既有条目** —— 官方索引是全量清单，
// 局部重建不能把其它已发布插件从索引里抹掉（它们的 zip 仍在线上，条目丢了用户就装不到了）。
let merged = entries;
if (only.size > 0 && fs.existsSync(indexPath)) {
  try {
    const prev = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as { plugins?: IndexEntry[] };
    const built = new Set(entries.map((e) => e.id));
    merged = [...(prev.plugins ?? []).filter((e) => !built.has(e.id)), ...entries];
  } catch {
    // 旧索引读不出来：只写本次构建的条目
  }
}
fs.writeFileSync(indexPath, `${JSON.stringify({ version: 1, plugins: merged }, null, 2)}\n`);
console.log(`索引已写入：${indexPath}（本次构建 ${entries.length} 个，索引共 ${merged.length} 个插件）`);

/**
 * `--bundle`：把插件包与清单复制到 `server/assets/bundled-plugins/`，随安装包分发。
 *
 * 为什么需要：主程序不再内置任何 OJ —— 升级上来的用户如果没装插件，看到的是一台「没有任何平台」
 * 的软件（很像坏了）。这里附一份官方包，首次启动自动安装（见 server/src/plugins/bundled.ts）。
 * 与官方仓库发布的是**同一份签名产物**，安装时照样验签。
 */
if (process.argv.includes('--bundle')) {
  const bundleDir = path.join(REPO_ROOT, 'server', 'assets', 'bundled-plugins');
  fs.rmSync(bundleDir, { recursive: true, force: true });
  fs.mkdirSync(bundleDir, { recursive: true });
  const bundled: Array<{ id: string; name: string; version: string; kind: string; file: string; sha256: string; size: number }> = [];
  for (const e of merged) {
    const file = path.basename(new URL(e.downloadUrl).pathname);
    const src = path.join(outRoot, file);
    if (!fs.existsSync(src)) fail(`--bundle：缺少插件包 ${src}（先全量构建，或去掉 --only）`);
    fs.copyFileSync(src, path.join(bundleDir, file));
    bundled.push({ id: e.id, name: e.name, version: e.version, kind: e.kind, file, sha256: e.sha256, size: e.size });
  }
  fs.writeFileSync(
    path.join(bundleDir, 'index.json'),
    `${JSON.stringify({ version: 1, plugins: bundled }, null, 2)}\n`,
  );
  console.log(`随应用插件已写入：${bundleDir}（${bundled.length} 个）`);
}
