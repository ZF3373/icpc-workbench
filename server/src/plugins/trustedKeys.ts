/**
 * 官方插件的信任锚：内置公钥表。
 *
 * **为什么公钥写死在包内**：插件与主程序同进程运行，能读走用户的登录 Cookie、API Key、
 * 数据库与文件系统（见设计文档 §2）。因此「官方来源安装」必须能证明「这段代码确实由
 * 项目方签发」——签名私钥只在发布方手里，公钥随包发布，任何拿到包的人都能验、都不能伪。
 *
 * 允许通过环境变量 `ICPC_PLUGIN_TRUSTED_KEYS` 追加信任键（供自建发行版/企业内网部署）：
 * 格式为 JSON 对象 `{ "<keyId>": "<PEM 或 base64 SPKI>" }`。这是**部署者**的显式选择，
 * 与「用户点一下确认就装」的本地安装不同级 —— 所以只走环境变量，不做界面开关。
 *
 * 注意：不要为方便开发把私钥写进仓库。签名脚本见 server/scripts/sign-plugin.ts，
 * 私钥由发布流程注入（环境变量 ICPC_PLUGIN_SIGNING_KEY 或 --key 指定的文件）。
 */
import crypto from 'node:crypto';

/**
 * 内置官方公钥。发布新版插件前把发布方公钥登记在这里（keyId 由发布方定义，建议为
 * 密钥指纹前 16 位）。空表 = 不接受任何「官方」安装（本地安装仍可用，需用户确认）。
 */
const BUILTIN_PUBLIC_KEYS: Record<string, string> = {
  // 发布方 ZF3373，2026-12-10 生成（Ed25519）。私钥不在仓库内，见 server/scripts/sign-plugin.ts
  '348329fb3a565905': `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA7QUxVp7vQuxIX9wIUQuKZ3DMwxMIR0cPNUDaHt3OGNA=
-----END PUBLIC KEY-----`,
};

function parseEnvKeys(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim() !== '') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

let overrideKeys: Record<string, string> | null = null;

/** 测试用：注入信任键（null = 恢复默认） */
export function __setTrustedKeys(keys: Record<string, string> | null): void {
  overrideKeys = keys;
}

/** 当前生效的信任键表（内置 + 环境变量） */
export function trustedKeys(): Record<string, string> {
  if (overrideKeys) return overrideKeys;
  return { ...BUILTIN_PUBLIC_KEYS, ...parseEnvKeys(process.env.ICPC_PLUGIN_TRUSTED_KEYS) };
}

/**
 * 把 PEM 或 base64 DER（SPKI）公钥统一成 KeyObject。
 * 解析失败返回 null（调用方据此判「签名不可验」而不是抛异常）。
 */
export function loadPublicKey(text: string): crypto.KeyObject | null {
  const trimmed = text.trim();
  try {
    if (trimmed.includes('BEGIN PUBLIC KEY')) {
      return crypto.createPublicKey({ key: trimmed, format: 'pem' });
    }
    const der = Buffer.from(trimmed, 'base64');
    return crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch {
    return null;
  }
}

/** 取公钥的 keyId（sha256 指纹前 16 位 hex），供签名文件与信任表对齐 */
export function keyIdOf(publicKey: crypto.KeyObject): string {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return crypto.createHash('sha256').update(der).digest('hex').slice(0, 16);
}
