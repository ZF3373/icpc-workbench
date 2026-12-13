/**
 * 本机秘密加密（AES-256-GCM）。
 *
 * 密钥文件在 dataDir 下、不进 DB 备份（与 ai-chatgpt-auth.key 同一套思路）。
 * 加密对象：OJ 账号 Cookie（accountCreds.*）、平台级影子 Cookie（cookie.*）、
 * WebDAV 密码。API Key 暂维持明文（历史上如此，另行排期）。
 *
 * 格式：`enc:v1.<iv>.<tag>.<data>`（全部 base64）。读到不带该前缀的值视为
 * 历史明文，调用方负责迁移（secrets.ts 只做加解密原语）。
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from './config.ts';

const KEY_FILE_NAME = 'secrets.key';
const PREFIX = 'enc:v1.';

function keyFile(cfg: AppConfig): string {
  return path.join(cfg.dataDir, KEY_FILE_NAME);
}

/** 读取（首次自动创建）本机加密密钥：独立于 DB 的 32 字节文件，权限 0600。 */
export function loadOrCreateSecretsKey(cfg: AppConfig): Buffer {
  const file = keyFile(cfg);
  try {
    const raw = fs.readFileSync(file);
    if (raw.length >= 32) return raw.subarray(0, 32);
  } catch {
    // 首次使用：生成新密钥
  }
  const key = randomBytes(32);
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  fs.writeFileSync(file, key, { mode: 0o600 });
  return key;
}

export function encryptSecret(plain: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(Buffer.from(plain, 'utf8')), cipher.final()]);
  return `${PREFIX}${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${data.toString('base64')}`;
}

/** 解密失败（密钥丢失 / 数据损坏 / 不是密文）返回 null，调用方按未配置处理。 */
export function decryptSecret(payload: string, key: Buffer): string | null {
  if (!payload.startsWith(PREFIX)) return null;
  const [ivB64, tagB64, dataB64] = payload.slice(PREFIX.length).split('.');
  if (!ivB64 || !tagB64 || !dataB64) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]);
    return plain.toString('utf8');
  } catch {
    return null;
  }
}

export function isEncrypted(payload: string): boolean {
  return payload.startsWith(PREFIX);
}
