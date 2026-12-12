/**
 * 插件签名：摘要计算与验签。
 *
 * 摘要口径（**签名脚本与主程序必须逐字一致**，否则一个字段顺序差异就让验签失败）：
 *
 *   digest = sha256( "icpc-plugin/v1\n" + canonicalManifestJson + "\n" + 文件清单 )
 *   文件清单 = 按**相对路径（posix 分隔符）升序**逐行拼接：`<path>\0<sha256hex>\n`
 *   参与文件 = 插件目录下的全部普通文件（递归），排除 signature.json 本身
 *
 * 为什么不用 zip/打包签名：插件在磁盘上就是目录，用户可能手工改文件；
 * 「目录 → 摘要」这种口径能对任何形态的安装物（官方下载解压 / 本地选目录）算出一致的值。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson } from '../../../shared/src/index.ts';
import { keyIdOf, loadPublicKey, trustedKeys } from './trustedKeys.ts';

/** 签名文件名（不参与摘要） */
export const SIGNATURE_FILE = 'signature.json';
export const MANIFEST_FILE = 'plugin.json';

export interface PluginSignature {
  keyId: string;
  alg: 'ed25519';
  /** base64 签名 */
  value: string;
}

/** 递归列出插件目录内的文件（相对 posix 路径，已排序，排除签名文件） */
export function listPluginFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string, prefix: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(path.join(current, entry.name), rel);
      } else if (entry.isFile()) {
        if (rel === SIGNATURE_FILE) continue;
        out.push(rel);
      }
    }
  };
  walk(dir, '');
  return out.sort();
}

/** 计算插件目录的内容摘要（hex） */
export function computePluginDigest(dir: string, manifestRaw: unknown): string {
  const files = listPluginFiles(dir);
  const lines: string[] = [];
  for (const rel of files) {
    const buf = fs.readFileSync(path.join(dir, ...rel.split('/')));
    lines.push(`${rel}\0${crypto.createHash('sha256').update(buf).digest('hex')}\n`);
  }
  const material = `icpc-plugin/v1\n${canonicalJson(manifestRaw)}\n${lines.join('')}`;
  return crypto.createHash('sha256').update(material, 'utf8').digest('hex');
}

/**
 * 读签名文件。
 *
 * `present` 区分「没有签名文件」与「有但读不出来」：后者必须按**验签失败**处理，
 * 否则一个签名被截断/改坏的包会被当成「未签名」，走本地安装的用户确认放行。
 */
export function readSignature(dir: string): { present: boolean; signature: PluginSignature | null } {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, SIGNATURE_FILE), 'utf8');
  } catch {
    return { present: false, signature: null };
  }
  try {
    const raw: unknown = JSON.parse(text);
    if (!raw || typeof raw !== 'object') return { present: true, signature: null };
    const o = raw as Record<string, unknown>;
    if (typeof o.keyId !== 'string' || o.keyId === '') return { present: true, signature: null };
    if (typeof o.value !== 'string' || o.value === '') return { present: true, signature: null };
    return { present: true, signature: { keyId: o.keyId, alg: 'ed25519', value: o.value } };
  } catch {
    return { present: true, signature: null };
  }
}

export interface VerifyResult {
  /** verified = 签名有效；unsigned = 没有签名文件；untrusted = 有签名但用的是未知密钥；invalid = 验签失败 */
  status: 'verified' | 'unsigned' | 'untrusted' | 'invalid';
  keyId: string | null;
  message: string;
}

/**
 * 校验插件目录的签名。
 *
 * 只做「这段内容是否由某个信任键签发」的判定，不决定能不能装（那是安装策略的事，见 installer.ts）：
 * - 官方来源：必须 verified；
 * - 本地安装：unsigned / untrusted 需要用户显式确认，invalid 一律拒绝。
 */
export function verifyPluginSignature(dir: string, manifestRaw: unknown): VerifyResult {
  const { present, signature: sig } = readSignature(dir);
  if (!present) return { status: 'unsigned', keyId: null, message: '插件未签名' };
  if (!sig) {
    return {
      status: 'invalid',
      keyId: null,
      message: '签名文件存在但无法解析（签名可能被截断或改动），按验签失败处理',
    };
  }
  const pem = trustedKeys()[sig.keyId];
  if (!pem) {
    return { status: 'untrusted', keyId: sig.keyId, message: `签名密钥 ${sig.keyId} 不在信任清单内` };
  }
  const key = loadPublicKey(pem);
  if (!key) {
    return { status: 'untrusted', keyId: sig.keyId, message: `信任清单里的密钥 ${sig.keyId} 无法解析` };
  }
  const digest = computePluginDigest(dir, manifestRaw);
  let ok = false;
  try {
    ok = crypto.verify(null, Buffer.from(digest, 'utf8'), key, Buffer.from(sig.value, 'base64'));
  } catch {
    ok = false;
  }
  return ok
    ? { status: 'verified', keyId: sig.keyId, message: '签名有效' }
    : { status: 'invalid', keyId: sig.keyId, message: '签名校验失败（插件内容与签名不匹配，文件可能被改动）' };
}

/** 用给定私钥为插件目录签名（供 scripts/sign-plugin.mjs 与测试使用） */
export function signPluginDir(dir: string, manifestRaw: unknown, privateKey: crypto.KeyObject): PluginSignature {
  const digest = computePluginDigest(dir, manifestRaw);
  const value = crypto.sign(null, Buffer.from(digest, 'utf8'), privateKey).toString('base64');
  const publicKey = crypto.createPublicKey(privateKey);
  return { keyId: keyIdOf(publicKey), alg: 'ed25519', value };
}
