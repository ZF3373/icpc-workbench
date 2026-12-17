/**
 * 赛事日历的凭据上下文：把平台级凭据（settings 的 cookie.<id> / ua.<id> 影子值）
 * 读给需要登录态的日历源（目前只有曙梦。）
 *
 * 口径与 difficultyBackfill 的 readPlatformCredential 相同（解密 enc:v1.* 密文，坏密文按未配置）。
 */
import type { Db } from '../db/index.ts';
import type { CalendarSourceContext } from '../platform/types.ts';
import { decryptSettingValue } from '../secretStore.ts';
import { loadConfig } from '../config.ts';

export function readPlatformCredential(
  db: Db,
  platform: string,
): { cookie: string; ua: string } | null {
  const read = (key: string): string => {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value?: string }
      | undefined;
    if (typeof row?.value !== 'string') return '';
    if (row.value.startsWith('enc:v1.')) {
      try {
        return (decryptSettingValue(row.value, { dataDir: loadConfig().dataDir } as never) ?? '').trim();
      } catch {
        return '';
      }
    }
    return row.value.trim();
  };
  const cookie = read(`cookie.${platform}`);
  const ua = read(`ua.${platform}`);
  return cookie === '' && ua === '' ? null : { cookie, ua };
}

export function calendarSourceContext(db: Db): CalendarSourceContext {
  return { readCredential: (platform) => readPlatformCredential(db, platform) };
}
