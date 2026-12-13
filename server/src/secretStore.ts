/**
 * settings 表中秘密值（Cookie / WebDAV 密码）的加密读写与明文迁移。
 *
 * 背景：OJ Cookie 与 WebDAV 密码此前明文落库（settings 表随每日备份一起被
 * VACUUM INTO 复制）。ChatGPT token 已用 AES-256-GCM + dataDir 独立密钥文件
 * 加密（ai/chatgptAuth.ts）；本模块把同一待遇推广到其余秘密：
 * - `accountCreds.<platform>`（多账号 Cookie 槽位 JSON）
 * - `cookie.<platform>`（平台级影子 Cookie，题库爬取/赛事参与/QOJ 榜单用）
 * - `webdavSync.password`（WebDAV 同步密码；URL/用户名不敏感，留在 json 文件）
 *
 * 密文格式 `enc:v1.<iv>.<tag>.<data>`。读到明文（升级库）时按原值返回并异步
 * 不落库——真正转密文由启动迁移 migratePlaintextSecrets 一次性完成。
 */
import type { Db } from './db/index.ts';
import type { AppConfig } from './config.ts';
import type { SettingLookup } from './db/settings.ts';
import { decryptSecret, encryptSecret, isEncrypted, loadOrCreateSecretsKey } from './secrets.ts';

let cachedKey: Buffer | null = null;
let cachedDataDir: string | null = null;

function key(cfg: AppConfig): Buffer {
  if (cachedKey && cachedDataDir === cfg.dataDir) return cachedKey;
  cachedKey = loadOrCreateSecretsKey(cfg);
  cachedDataDir = cfg.dataDir;
  return cachedKey;
}

/** 解密 settings 值；明文（历史遗留）原样返回，损坏密文返回 null。 */
export function decryptSettingValue(value: string | undefined, cfg: AppConfig): string | null {
  if (!value) return null;
  if (!isEncrypted(value)) return value;
  return decryptSecret(value, key(cfg));
}

/** 加密并写 settings（调用方已拼好 key）。 */
export function encryptSettingUpsert(db: Db, keyName: string, plain: string, cfg: AppConfig): void {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(keyName, encryptSecret(plain, key(cfg)));
}

/**
 * 启动期一次性迁移：把仍是明文的 accountCreds.* / cookie.* / webdavSync.password
 * 转成密文。幂等：已是密文的行跳过。失败不阻断启动（下次启动重试）。
 * @returns 实际迁移的键数（用于启动日志）
 */
export function migratePlaintextSecrets(db: Db, cfg: AppConfig): number {
  const k = key(cfg);
  const rows = db
    .prepare(
      "SELECT key, value FROM settings WHERE key LIKE 'accountCreds.%' OR key LIKE 'cookie.%' OR key = 'webdavSync.password'",
    )
    .all() as Array<{ key: string; value: string }>;
  let migrated = 0;
  for (const row of rows) {
    if (isEncrypted(row.value)) continue;
    // 台账键（accountCreds.migrated.<platform>）不是秘密，跳过
    if (row.key.startsWith('accountCreds.migrated.')) continue;
    try {
      db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(encryptSecret(row.value, k), row.key);
      migrated += 1;
    } catch (e) {
      console.error(`[secrets] ${row.key} 加密迁移失败（下次启动重试）: ${(e as Error).message}`);
    }
  }
  return migrated;
}

/**
 * 便捷读取：从 SettingLookup 快照解密一个键（GET /settings 用）。
 * 快照里的值可能是密文；解不开按「未配置」处理。
 */
export function decryptFromLookup(
  lookup: SettingLookup,
  keyName: string,
  cfg: AppConfig,
): string | undefined {
  return decryptSettingValue(lookup(keyName), cfg) ?? undefined;
}
