/**
 * Windows SEA 打包脚本：node scripts/build-exe.mjs
 *
 * 步骤：
 * 1. npm run build（client dist）
 * 2. esbuild bundle server/src/sea.ts → dist/sea-bundle.cjs（CJS，全依赖打入）
 * 3. 生成 SEA 配置 sea-config.json：主脚本 + 内嵌资源
 *    （schema.sql / plan-prompt.md / widget.html / client-dist/**）
 * 4. node --experimental-sea-config 生成 blob → postject 注入 node.exe 副本
 *    （macOS 走同一脚本：必须带 --macho-segment-name NODE_SEA，见 src/sea-postject.ts）
 * 5. release/ 发布目录：exe + 使用说明.txt（整个文件夹直接拷给用户）
 *
 * 运行环境要求 Node 24+：脚本直接静态导入 TS 模块（src/sea-postject.ts），
 * 依赖 Node 24 默认启用的类型擦除；CI 与桌面版打包均使用 Node 24。
 *
 * 产物面向“电脑小白”双击即用：自动打开默认浏览器（127.0.0.1，
 * 不触发防火墙弹窗）、端口被占自动顺延、重复双击复用已运行实例、
 * 启动报错窗口不闪退。数据库落在 exe 同目录 data/icpc.db。
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// TypeScript 源码直接静态导入：本脚本要求 Node 24（CI 与 package.json engines 一致），
// 该版本默认启用类型擦除，可加载 buildPostjectArgs 供打包与测试共用。
import { buildPostjectArgs } from '../src/sea-postject.ts';
import { ensureTypstBinary } from './prepare-typst.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(serverRoot, '..');
const outDir = path.join(serverRoot, 'dist');
const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const exe = (name) => (isWindows ? `${name}.exe` : name);
// --core-only：桌面壳打包用的无窗口核心（Windows: icpc-core.exe / mac: icpc-core），跳过 release 目录组装
const coreOnly = process.argv.includes('--core-only');
const exePath = path.join(outDir, coreOnly ? exe('icpc-core') : exe('icpc-workbench'));
const typstBinary = await ensureTypstBinary({ quiet: true });

console.log('[1/5] 构建前端 client/dist ...');
execSync('npm run build', { cwd: repoRoot, stdio: 'inherit' });

console.log('[2/5] esbuild bundle server/src/sea.ts ...');
fs.mkdirSync(outDir, { recursive: true });
// 版本号：取 HEAD 可达的最近 git tag（如 v0.2.1）注入 APP_VERSION，
// 供「软件更新」与 /api/health 显示与比对；无 tag 时回退 dev。
let appVersion = process.env.APP_VERSION?.trim() || 'dev';
if (process.env.APP_VERSION?.trim()) {
  console.log(`      APP_VERSION = ${appVersion} (explicit local preview override)`);
} else try {
  // 只认 vX.Y.Z 形式的 tag：仓库里还有 CI 移动的 nightly tag，不能让它进版本号
  const described = execSync(`git describe --tags --abbrev=0 --match "v[0-9]*"`).toString().trim();
  if (/^v?\d+\.\d+\.\d+/.test(described)) {
    appVersion = described;
  } else {
    console.log(`      （最近 tag "${described}" 非语义化版本，APP_VERSION=dev）`);
  }
} catch {
  console.log('      （未找到 git tag，APP_VERSION=dev）');
}
console.log(`      APP_VERSION = ${appVersion}`);
// 构建 commit（短 SHA）：供更新检查与 GitHub master 最新提交比对（nightly 双通道）。
let buildCommit = 'dev';
try {
  buildCommit = execSync('git rev-parse --short HEAD').toString().trim();
} catch {
  console.log('      （非 git 环境，BUILD_COMMIT=dev）');
}
console.log(`      BUILD_COMMIT = ${buildCommit}`);
// CJS bundle：SEA 主脚本按 CJS 执行（embedderRunCjs）。
// import.meta 的改写由 scripts/esbuild-import-meta.mjs 提供，与 Docker 的
// build-server-bundle.mjs 共用同一份实现（两份正则会悄悄漂移）。
const { build } = await import('esbuild');
const { serverBundleExternal } = await import('./esbuild-external.mjs');
const { rewriteImportMetaPlugin } = await import('./esbuild-import-meta.mjs');
await build({
  entryPoints: [path.join(serverRoot, 'src', 'sea.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: path.join(outDir, 'sea-bundle.cjs'),
  external: serverBundleExternal,
  minify: true,
  plugins: [rewriteImportMetaPlugin],
  define: {
    'process.env.APP_VERSION': JSON.stringify(appVersion),
    'process.env.BUILD_COMMIT': JSON.stringify(buildCommit),
  },
});

// ---- 收集内嵌资源 ----
console.log('[3/5] 收集 SEA 资源 ...');
// Node 24 SEA 配置：assets 为 name → 文件路径字符串映射（全部按二进制注入，
// 运行时 getAsset 返回 ArrayBuffer，由 sea.ts 统一 Buffer.from() 解码）
const assets = {};
assets['src/db/schema.sql'] = path.join(serverRoot, 'src', 'db', 'schema.sql');
assets['src/data/bank-builtin.json'] = path.join(serverRoot, 'src', 'data', 'bank-builtin.json');
assets['src/ai/plan-prompt.md'] = path.join(serverRoot, 'src', 'ai', 'plan-prompt.md');
assets['src/ai/assistant-prompt.md'] = path.join(serverRoot, 'src', 'ai', 'assistant-prompt.md');
assets['src/ai/title-prompt.md'] = path.join(serverRoot, 'src', 'ai', 'title-prompt.md');
assets['src/ai/lecture-prompt.md'] = path.join(serverRoot, 'src', 'ai', 'lecture-prompt.md');
assets['src/knowledge/taxonomy.json'] = path.join(serverRoot, 'src', 'knowledge', 'taxonomy.json');
assets['src/knowledge/rules.json'] = path.join(serverRoot, 'src', 'knowledge', 'rules.json');
assets['public/widget.html'] = path.join(serverRoot, 'src', 'public', 'widget.html');
assets['vendor/typst'] = typstBinary;

// 随应用附带的官方插件包（server/assets/bundled-plugins）：index.json + 每个 zip 原样内嵌，
// 由 sea.ts 启动时解到临时目录、首启自动安装（见 src/plugins/bundled.ts）。
// 目录不存在时跳过 —— 开发机上没跑 build-official-plugins --bundle 也能打出 exe，只是不自带插件。
const bundledDir = path.join(serverRoot, 'assets', 'bundled-plugins');
if (fs.existsSync(path.join(bundledDir, 'index.json'))) {
  let bundledCount = 0;
  for (const entry of fs.readdirSync(bundledDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    assets[`bundled-plugins/${entry.name}`] = path.join(bundledDir, entry.name);
    bundledCount += 1;
  }
  console.log(`      随应用插件 ${bundledCount} 项资源（bundled-plugins/）`);
} else {
  console.warn('      ! 未找到 server/assets/bundled-plugins/index.json：本 exe 不自带官方插件');
}

// 前端 dist：二进制原样内嵌，附 manifest.txt 清单（运行时按清单提取）
const clientDist = path.join(repoRoot, 'client', 'dist');
const distFiles = [];
function walk(dir, base = '') {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
    else distFiles.push(rel);
  }
}
walk(clientDist);
for (const rel of distFiles) {
  assets[`client-dist/${rel}`] = path.join(clientDist, rel);
}
// manifest 也作为资源内嵌（sea.ts 运行时读取）
const manifestPath = path.join(outDir, 'client-dist-manifest.txt');
fs.writeFileSync(manifestPath, distFiles.join('\n'));
assets['client-dist/manifest.txt'] = manifestPath;
console.log(`      前端文件 ${distFiles.length} 个，共 ${Object.keys(assets).length} 项资源`);

// ---- SEA 配置 ----
const seaConfig = {
  main: path.join(outDir, 'sea-bundle.cjs'),
  output: path.join(outDir, 'sea-prep.blob'),
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  // useCodeCache 在部分 Node 版本与 text 资产/注入组合下会导致 getAsset 行为异常，关闭
  useCodeCache: false,
  assets,
};
const seaConfigPath = path.join(outDir, 'sea-config.json');
fs.writeFileSync(seaConfigPath, JSON.stringify(seaConfig, null, 2));

console.log('[4/5] 生成 SEA blob ...');
execSync(`node --experimental-sea-config "${seaConfigPath}"`, { stdio: 'inherit' });

console.log('[5/5] 注入 node 可执行文件 ...');
// 复制 node 可执行文件 → mac 先去签名 → postject 注入 → mac 重新 ad-hoc 签名
fs.copyFileSync(process.execPath, exePath);
if (isMac) {
  // macOS（尤其 arm64）要求有效签名：先去掉 node 的原始签名，注入后再 ad-hoc 重签
  execSync(`codesign --remove-signature "${exePath}"`, { stdio: 'inherit' });
}
// macOS 必须显式指定 Mach-O 段名，否则 blob 落到 postject 默认的 __POSTJECT 段，
// Node 按官方约定在 NODE_SEA 段里找不到它 → 启动即崩（issue #14）。
// 参数由 src/sea-postject.ts 生成，回归测试覆盖。
const postjectArgs = (overwrite) =>
  buildPostjectArgs(exePath, seaConfig.output, isMac, overwrite).map((a) => `"${a}"`).join(' ');
try {
  execSync(`npx postject ${postjectArgs(false)}`, { stdio: 'inherit' });
} catch {
  // 已签名 exe 注入需先去签名；postject 失败时尝试 --overwrite 重试
  console.log('      postject 首次注入失败，尝试 --overwrite ...');
  execSync(`npx postject ${postjectArgs(true)}`, { stdio: 'inherit' });
}
if (isMac) {
  // ad-hoc 签名：本机可运行；分发给他人仍属未签名（与 Windows 未购证书同状况）
  execSync(`codesign --sign - "${exePath}"`, { stdio: 'inherit' });
}

const sizeMb = (fs.statSync(exePath).size / 1024 / 1024).toFixed(1);

const README_TXT = `
======================================
 ICPC 备赛工作台 · 使用说明
======================================

【怎么打开】
  双击 icpc-workbench.exe 就可以了。
  会出现一个黑色窗口，随后浏览器自动打开软件页面，即可开始使用。

【重要：先解压！】
  如果你拿到的是 zip 压缩包，请先把整个压缩包解压到任意文件夹再双击运行，
  不要直接在压缩包里双击（那样数据会丢失）。

【使用期间】
  1. 黑色窗口代表软件正在运行，请不要关闭它（最小化没有影响）。
     关闭黑色窗口 = 退出软件。
  2. 如果浏览器没有自动打开：手动打开浏览器，在地址栏输入
     http://localhost:3001
  3. 你的全部练习数据都保存在本文件夹的 data 子文件夹里。
     换电脑时，把整个文件夹一起拷过去即可。

【如果 Windows 拦截】
  首次运行可能提示"Windows 已保护你的电脑"：
  点击「更多信息」→「仍要运行」即可。
  （本软件未购买代码签名证书，属于正常提示，软件不联网上传任何数据。）
  部分杀毒软件可能误报，请选择"信任/允许运行"。

【其他情况】
  - 提示端口被占用：软件会自动换一个端口，以黑色窗口里显示的网址为准。
  - 双击后窗口一闪而过：说明启动出错，请把 exe 拖到命令行窗口里运行查看报错。
  - 重复双击：软件只会运行一份，直接为你打开正在运行的页面。
  - 检查更新：设置页底部有「检查更新」按钮，支持一键更新（正式版与
    GitHub 最新提交构建），也可按提示下载后手动替换，data 文件夹不用动。
`;

// ---- 发布目录：只放 exe + 使用说明，直接整个文件夹拷给用户 ----
if (coreOnly) {
  console.log(`
核心构建完成: ${exePath} (${sizeMb} MB)`);
  process.exit(0);
}

console.log('[6/6] 生成发布目录 release/ ...');
const releaseDir = process.env.ICPC_RELEASE_DIR
  ? path.resolve(process.env.ICPC_RELEASE_DIR)
  : path.join(serverRoot, 'release');
const releaseExe = path.join(releaseDir, 'icpc-workbench.exe');
try {
  fs.mkdirSync(releaseDir, { recursive: true });
  // 重建发布目录时保留便携版 data/，避免一次构建误删本机练习数据与恢复点。
  for (const entry of fs.readdirSync(releaseDir, { withFileTypes: true })) {
    if (entry.name === 'data') continue;
    fs.rmSync(path.join(releaseDir, entry.name), { recursive: true, force: true });
  }
  fs.copyFileSync(exePath, releaseExe);
  // 带 BOM 的 UTF-8，保证旧版记事本也不乱码
  fs.writeFileSync(path.join(releaseDir, '使用说明.txt'), `\ufeff${README_TXT}`, 'utf8');
} catch (e) {
  // 常见原因：用户还在运行 release 里的 exe（Windows 锁定运行中的 exe，无法删除/覆盖）
  console.error(`\n[发布目录失败] ${e instanceof Error ? e.message : String(e)}`);
  console.error(`请先关闭正在运行的 ${releaseExe}（黑色窗口）后重新打包。`);
  console.error(`本次构建的 exe 仍可用: ${exePath}`);
  process.exit(1);
}

console.log(`\n完成: ${path.join(releaseDir, 'icpc-workbench.exe')} (${sizeMb} MB)`);
console.log(`发布目录: ${releaseDir}（含 使用说明.txt，整个文件夹拷给用户即可）`);
console.log('双击 exe 即用：自动打开默认浏览器，数据落在 exe 旁 data/ 目录。');
