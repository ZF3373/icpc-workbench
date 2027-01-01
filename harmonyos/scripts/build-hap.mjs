#!/usr/bin/env node
/**
 * HarmonyOS（鸿蒙）HAP 命令行构建脚本：npm run build:harmony
 *
 * 依赖本机安装的 DevEco Studio（自带 HarmonyOS SDK / hvigor / ohpm / Node），
 * 默认路径可用 DEVECO_HOME 覆盖。hvigor 拒绝包含中文等非 ASCII 字符的工程路径，
 * 因此当仓库位于非 ASCII 路径时，脚本会自动复制到 ASCII 临时目录构建，再把产物带回 harmonyos/dist。
 */
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(projectRoot, '..');
const isWindows = process.platform === 'win32';
const buildMode = process.argv.includes('--release') ? 'release' : 'debug';

function isAscii(value) {
  return /^[\x00-\x7f]*$/.test(value);
}

function findDevEcoHome() {
  const candidates = [process.env.DEVECO_HOME, process.env.DEVECO_STUDIO_HOME].filter(Boolean);
  if (isWindows) {
    candidates.push('D:\\DevEco Studio', 'C:\\Program Files\\Huawei\\DevEco Studio', 'C:\\Program Files\\DevEco Studio');
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/DevEco-Studio.app/Contents');
  } else {
    candidates.push(path.join(os.homedir(), 'DevEcoStudio'), path.join(os.homedir(), 'deveco-studio'));
  }
  for (const candidate of candidates) {
    const wrapper = path.join(candidate, 'tools', 'hvigor', 'bin', isWindows ? 'hvigorw.bat' : 'hvigorw');
    if (fs.existsSync(wrapper)) return candidate;
  }
  return null;
}

const devecoHome = findDevEcoHome();
if (!devecoHome) {
  console.error('[harmony] 未找到 DevEco Studio。请安装 DevEco Studio，或用 DEVECO_HOME 指向安装目录。');
  process.exit(1);
}

const hvigorWrapper = path.join(devecoHome, 'tools', 'hvigor', 'bin', isWindows ? 'hvigorw.bat' : 'hvigorw');
const nodeHome = path.join(devecoHome, 'tools', 'node');
const ohpmHome = path.join(devecoHome, 'tools', 'ohpm');
const sdkHome = path.join(devecoHome, 'sdk');
const env = {
  ...process.env,
  DEVECO_SDK_HOME: sdkHome,
  HOS_SDK_HOME: sdkHome,
  OHPM_HOME: ohpmHome,
  NODE_HOME: nodeHome,
  PATH: [nodeHome, path.join(ohpmHome, 'bin'), process.env.PATH ?? ''].join(path.delimiter),
};

function stagingRoot() {
  const candidates = [
    process.env.ICPC_HARMONY_STAGING,
    path.join(os.tmpdir(), 'icpc-harmony-build'),
    isWindows ? 'C:\\icpc-harmony-build' : '/tmp/icpc-harmony-build',
  ];
  for (const candidate of candidates) {
    if (candidate && isAscii(candidate)) return candidate;
  }
  throw new Error('找不到纯 ASCII 的临时构建目录，请设置 ICPC_HARMONY_STAGING');
}

const excludedNames = new Set([
  'build', '.hvigor', 'oh_modules', 'dist', '.signing', 'local.properties', '.idea', 'node_modules',
]);
const excludedExt = new Set(['.p12', '.p7b', '.cer', '.csr', '.key', '.pem']);
function shouldCopy(src) {
  const name = path.basename(src);
  if (excludedNames.has(name)) return false;
  return !excludedExt.has(path.extname(name).toLowerCase());
}

let workDir = projectRoot;
let staged = false;
if (!isAscii(projectRoot)) {
  const root = stagingRoot();
  const target = path.join(root, 'project');
  console.log('[harmony] 工程路径含非 ASCII 字符，改用 ASCII 临时目录构建：' + target);
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  fs.cpSync(projectRoot, target, { recursive: true, filter: shouldCopy });
  workDir = target;
  staged = true;
}

const args = ['assembleHap', '--mode', 'module', '-p', 'product=default', '-p', 'buildMode=' + buildMode, '--no-daemon'];
console.log('[harmony] 开始构建 ' + buildMode + ' HAP（' + devecoHome + '）...');
try {
  if (isWindows) {
    const command = '"' + hvigorWrapper + '" ' + args.map((a) => '"' + a + '"').join(' ');
    execSync(command, { cwd: workDir, env, stdio: 'inherit' });
  } else {
    execFileSync(hvigorWrapper, args, { cwd: workDir, env, stdio: 'inherit' });
  }
} catch (err) {
  if (staged) {
    console.error('[harmony] 构建失败，临时工程保留在 ' + workDir + ' 便于排查。');
  }
  process.exit(typeof err.status === 'number' ? err.status : 1);
}

const outputsDir = path.join(workDir, 'entry', 'build', 'default', 'outputs', 'default');
if (!fs.existsSync(outputsDir)) {
  console.error('[harmony] 构建成功但未找到输出目录：' + outputsDir);
  process.exit(1);
}
const haps = fs.readdirSync(outputsDir).filter((name) => name.endsWith('.hap')).map((name) => path.join(outputsDir, name));
if (haps.length === 0) {
  console.error('[harmony] 构建成功但未找到 .hap 产物：' + outputsDir);
  process.exit(1);
}

const rootPackage = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const distDir = path.join(projectRoot, 'dist');
fs.mkdirSync(distDir, { recursive: true });
for (const hap of haps) {
  const base = path.basename(hap);
  const signed = base.includes('signed') && !base.includes('unsigned');
  const target = path.join(distDir, 'icpc-workbench-' + rootPackage.version + '-harmonyos-' + (signed ? 'signed' : 'unsigned') + '.hap');
  fs.copyFileSync(hap, target);
  console.log('[harmony] 产物：' + target + '（' + (fs.statSync(target).size / 1024).toFixed(1) + ' KB）');
}
if (staged) {
  fs.rmSync(workDir, { recursive: true, force: true });
}
console.log('[harmony] 完成。未签名 HAP 需在 DevEco Studio 中配置自动签名后再安装到真机。');
