/**
 * 为插件目录生成 signature.json（发布官方插件时由**发布方**运行）。
 *
 * 运行（在 server 目录下）：
 *   npx tsx scripts/sign-plugin.ts <插件目录> [--key <私钥 PEM 文件>]
 *
 * 私钥来源（二选一，缺一不可）：`--key` 指定的 PEM 文件，或环境变量 ICPC_PLUGIN_SIGNING_KEY
 * （PEM 文本）。私钥只存在于发布方机器，**不要**写进仓库。
 *
 * 签完后脚本会打印公钥与 keyId：把它们登记到 src/plugins/trustedKeys.ts 的
 * BUILTIN_PUBLIC_KEYS，主程序才会把用这把私钥签的插件认作「官方」。
 *
 * 摘要口径见 src/plugins/signature.ts（签名与主程序验签必须逐字一致，改动请两边同步）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validatePluginManifest } from '../../shared/src/index.ts';
import { computePluginDigest, MANIFEST_FILE, signPluginDir } from '../src/plugins/signature.ts';

function argValue(flag: string): string | undefined {
  const at = process.argv.indexOf(flag);
  return at > 0 ? process.argv[at + 1] : undefined;
}

function fail(message: string): never {
  console.error(`签名失败：${message}`);
  process.exit(1);
}

const dir = process.argv[2];
if (!dir || dir.startsWith('--')) fail('用法：npx tsx scripts/sign-plugin.ts <插件目录> [--key <私钥 PEM 文件>]');
const pluginDir = path.resolve(dir);
const manifestPath = path.join(pluginDir, MANIFEST_FILE);
if (!fs.existsSync(manifestPath)) fail(`目录里没有 ${MANIFEST_FILE}: ${pluginDir}`);

let manifestRaw: unknown;
try {
  manifestRaw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
} catch (e) {
  fail(`${MANIFEST_FILE} 不是合法 JSON: ${(e as Error).message}`);
}
const check = validatePluginManifest(manifestRaw);
if (!check.ok) fail(`清单未通过校验，不签名：\n  ${check.errors.join('\n  ')}`);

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

const signature = signPluginDir(pluginDir, manifestRaw, privateKey);
fs.writeFileSync(path.join(pluginDir, 'signature.json'), `${JSON.stringify(signature, null, 2)}\n`);

// 用与主程序验签相同的内容摘要 + 刚生成的公钥复核一遍，避免「签完才发现口径对不上」
// （不直接调 verifyPluginSignature：那要求公钥已经登记进信任表，而登记正是签完之后的下一步）
const digest = computePluginDigest(pluginDir, manifestRaw);
const publicKey = crypto.createPublicKey(privateKey);
const selfCheck = crypto.verify(null, Buffer.from(digest, 'utf8'), publicKey, Buffer.from(signature.value, 'base64'));
if (!selfCheck) fail('签名已写入，但用公钥复核失败（请检查 signature.ts 的摘要口径）');

console.log(`已签名：${path.join(pluginDir, 'signature.json')}`);
console.log(`keyId：${signature.keyId}`);
console.log('把下面这把公钥登记到 src/plugins/trustedKeys.ts 的 BUILTIN_PUBLIC_KEYS：');
console.log(publicKey.export({ format: 'pem', type: 'spki' }).toString().trim());
