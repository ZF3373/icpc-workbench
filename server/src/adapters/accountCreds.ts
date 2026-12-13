/**
 * 账号级凭据（多账号）：Cookie 类平台的每个绑定账号使用**自己**的登录凭据。
 *
 * 演进：凭据最早只有平台级一份（settings 键 cookie.<platform>），多账号共用；后来账号可
 * 单独保存并逐字段回退平台级。现行口径（v0.9）：**平台级 Cookie 不再作为同步/检测的回退**，
 * 每个账号只用自己槽位里的 Cookie——谁过期就续谁，互不牵连。没配置的账号同步会明确报
 * 「未配置 Cookie」，而不是静默借用别的账号的登录态。
 *
 * - 账号存储：settings 键 `accountCreds.<platform>` = JSON { [handle]: { cookie: 拼装好的 Cookie 头 } }
 * - `cookie.<platform>` 降级为**影子值**：不再有 UI，仅供题库爬取、赛事参与同步、QOJ 榜单等
 *   非账号功能读取「任一有效登录」；保存账号凭据时自动镜像刷新（见 routes/settings.ts），
 *   启动时由 migratePlatformCookieToAccounts 从旧平台级值播种（每平台一次的台账式迁移）。
 * - `ua.<platform>`（QOJ 浏览器 UA）与 `csrf.<platform>`（遗留）仍为平台级：UA 属浏览器属性，
 *   与账号无关，在 QOJ 卡片的共用输入框维护。
 */

import type { PlatformId } from '../../../shared/src/index.ts';
import type { Db } from '../db/index.ts';
import { runtimePlatformRows, type SettingLookup } from '../db/settings.ts';
import { DEFAULT_USER_ID } from '../constants.ts';
import { decryptSettingValue, encryptSettingUpsert } from '../secretStore.ts';
import type { AppConfig } from '../config.ts';

/**
 * 单 key 即时读取器（预编译复用）：本模块三处共用的口径。调用方已持有请求内快照时
 * 直接传 `read` 覆盖；否则构造一次、多次读取不再重复 prepare（原三处各自内联闭包）。
 */
function dbSettingLookup(db: Db): SettingLookup {
  const getStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
  return (key) => (getStmt.get(key) as { value: string } | undefined)?.value;
}

/** 单个账号的凭据槽位（cookie 为拼装后的 Cookie 头；csrf 等遗留键不在账号级存储） */
export interface AccountCredSlot {
  cookie?: string;
}

function accountCredsKey(platform: PlatformId): string {
  return `accountCreds.${platform}`;
}

/** 读取某平台全部账号凭据槽位（键缺失 / JSON 损坏 / 解密失败一律回退空表，不抛错） */
export function readAccountCreds(
  db: Db,
  platform: PlatformId,
  read?: SettingLookup,
  cfg?: AppConfig,
): Record<string, AccountCredSlot> {
  const key = accountCredsKey(platform);
  const raw = (read ?? dbSettingLookup(db))(key);
  if (!raw) return {};
  try {
    // 值可能是密文（enc:v1.…）。有 cfg 就解密；调用方没传 cfg（历史调用点/测试）
    // 且值是密文时按「未配置」处理——不能把密文当 Cookie 用。
    let json = raw;
    if (raw.startsWith('enc:v1.')) {
      if (!cfg) return {};
      json = decryptSettingValue(raw, cfg) ?? '';
      if (!json) return {};
    }
    const parsed = JSON.parse(json) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, AccountCredSlot> = {};
    for (const [handle, slot] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof slot !== 'object' || slot === null) continue;
      const cookie = (slot as AccountCredSlot).cookie;
      if (typeof cookie === 'string' && cookie.trim()) out[handle] = { cookie };
    }
    return out;
  } catch {
    return {};
  }
}

/** 写回某平台全部账号凭据槽位（空表时删除设置键，避免残留空 JSON）。Cookie 整体加密落库。 */
export function writeAccountCreds(
  db: Db,
  platform: PlatformId,
  slots: Record<string, AccountCredSlot>,
  cfg?: AppConfig,
): void {
  const key = accountCredsKey(platform);
  const entries = Object.entries(slots).filter(
    ([, s]) => typeof s.cookie === 'string' && s.cookie.trim() !== '',
  );
  if (entries.length === 0) {
    db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    return;
  }
  const json = JSON.stringify(Object.fromEntries(entries));
  if (cfg) {
    encryptSettingUpsert(db, key, json, cfg);
    return;
  }
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, json);
}

/** 删除单个账号的凭据槽位（删号时联动调用；槽位不存在为幂等 no-op） */
export function removeAccountCreds(db: Db, platform: PlatformId, handle: string, cfg?: AppConfig): void {
  const slots = readAccountCreds(db, platform, undefined, cfg);
  if (!(handle in slots)) return;
  delete slots[handle];
  writeAccountCreds(db, platform, slots, cfg);
}

export interface EffectiveCredentials {
  cookie?: string;
  csrf?: string;
  ua?: string;
}

/**
 * 某账号同步 / 检测时的生效凭据（全服务端唯一口径）：
 * - cookie：**只用该账号自己槽位里的**（没配置就是没配置，不回退平台级影子值）；
 * - csrf / ua：平台级遗留键（会话类平台 csrftoken 在 Cookie 头内；UA 属浏览器级，与账号无关）。
 */
export function effectiveCredentials(
  db: Db,
  platform: PlatformId,
  handle: string,
  read?: SettingLookup,
  cfg?: AppConfig,
): EffectiveCredentials {
  const readSetting = read ?? dbSettingLookup(db);
  const slot = readAccountCreds(db, platform, readSetting, cfg)[handle];
  const cookie = slot?.cookie ?? '';
  const ua = readSetting(`ua.${platform}`);
  const csrf = readSetting(`csrf.${platform}`);
  return {
    ...(cookie ? { cookie } : {}),
    ...(csrf ? { csrf } : {}),
    ...(ua ? { ua } : {}),
  };
}

/**
 * 标记某平台的「旧平台级 Cookie 已迁移」台账（幂等）。
 *
 * 两处调用：
 * - 启动期迁移（本模块的 migratePlatformCookieToAccounts）：把旧版遗留的平台级 Cookie
 *   播种给已绑定账号后落账；
 * - 保存账号凭据（routes/settings.ts）：把该账号的 Cookie 镜像成平台级影子值时落账——
 *   这时写下的影子值属于「新代码写的」，绝不能被日后的启动迁移当成历史遗留再播种给
 *   其它账号（否则新绑定、还没配 Cookie 的账号重启后会静默继承别人的登录态）。
 */
export function markPlatformCookieMigrated(db: Db, platform: string): void {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(`accountCreds.migrated.${platform}`, '1');
}

/**
 * 启动期一次性迁移（幂等）：旧版只有平台级 Cookie 时，把它复制给该平台每个还没有自己槽位的
 * 绑定账号，保证升级后各账号同步不中断。平台级键不删除——它随即转为影子值供非账号功能读取。
 *
 * 每平台只执行一次（settings 键 `accountCreds.migrated.<platform>` 台账）：没有台账的话，
 * 每次启动都会把影子值播种给「所有尚无槽位」的账号——用户显式清空的账号、新绑定还没配
 * Cookie 的账号，重启后都会被复活成影子值（即最后保存凭据那个账号的登录态），正是本模块
 * 要消灭的「静默借用他人登录态」。升级当刻已绑定、还没自己槽位的账号拿到的就是升级前实际
 * 共用的平台级 Cookie——这才是迁移的本意；此后的新账号与清空动作一律尊重现状。
 *
 * 台账**无条件**落（该平台首启时哪怕还没有影子值也记上）：影子值是运行期才写入的
 * （保存任一账号凭据时由 routes/settings.ts 镜像刷新），若「没有影子值就不落账」，
 * 全新安装/从未配过平台级 Cookie 的用户会在日后某次重启被这条迁移重新武装，
 * 把那时最后保存凭据的账号 Cookie 播种给所有无槽位账号（同一类静默借登录态）。
 * 台账与播种同事务：写槽位失败则台账一并回滚，下次启动重试，不会留下「记了没做」的残局。
 * @returns 是否发生了实际迁移（用于启动日志）
 */
export function migratePlatformCookieToAccounts(db: Db, cfg?: AppConfig): boolean {
  const readSetting = dbSettingLookup(db);
  const setFlag = (key: string): void =>
    markPlatformCookieMigrated(db, key.slice('accountCreds.migrated.'.length));
  let migratedAny = false;
  // 平台清单来自**运行时注册表与库本身**（主程序不再内置任何 OJ）：已装插件的平台 ∪
  // platforms 表里的历史平台 ∪ 绑定过账号的平台 ∪ 存过平台级影子值（cookie.<id>）的平台。
  // 前两项让「全新安装、还没配过任何凭据」的首启也能把台账落全（否则日后会被重新武装）。
  const platforms = new Set<string>();
  for (const row of runtimePlatformRows()) platforms.add(row.id);
  for (const row of db.prepare('SELECT id FROM platforms').all() as Array<{ id: string }>) {
    if (row.id) platforms.add(row.id);
  }
  for (const row of db
    .prepare('SELECT DISTINCT platform FROM platform_accounts WHERE user_id = ?')
    .all(DEFAULT_USER_ID) as Array<{ platform: string }>) {
    if (row.platform) platforms.add(row.platform);
  }
  for (const row of db.prepare("SELECT key FROM settings WHERE key LIKE 'cookie.%'").all() as Array<{
    key: string;
  }>) {
    const id = row.key.slice('cookie.'.length);
    if (id) platforms.add(id);
  }
  for (const platform of platforms) {
    const markerKey = `accountCreds.migrated.${platform}`;
    if (readSetting(markerKey)) continue;
    const legacy =
      (cfg
        ? decryptSettingValue(readSetting(`cookie.${platform}`), cfg)
        : readSetting(`cookie.${platform}`)
      )?.trim() ?? '';
    const accounts = legacy
      ? (db
          .prepare('SELECT handle FROM platform_accounts WHERE user_id = ? AND platform = ?')
          .all(DEFAULT_USER_ID, platform) as Array<{ handle: string }>)
      : [];
    const slots = legacy ? readAccountCreds(db, platform, undefined, cfg) : {};
    let changed = false;
    if (legacy) {
      for (const { handle } of accounts) {
        if (slots[handle]) continue;
        slots[handle] = { cookie: legacy };
        changed = true;
      }
    }
    // 台账无条件落（每平台一次），且与播种同一个事务：台账在前，是为了「本次没有账号可迁」
    // （比如升级时还没绑定过账号）也视为已迁移——否则该平台日后的新账号仍会吃影子值。
    // 但**不能**让台账在播种失败（磁盘满等）时单独留下：那会导致「已记已迁移、实际没播种」
    // 且永不重试，故两者同事务，写槽位失败则台账一并回滚、下次启动重来。
    db.exec('BEGIN');
    try {
      setFlag(markerKey);
      if (changed) writeAccountCreds(db, platform, slots, cfg);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    if (changed) migratedAny = true;
  }
  return migratedAny;
}
