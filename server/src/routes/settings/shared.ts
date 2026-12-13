/**
 * settings 子路由共用的读取器 / 打码 / 校验辅助。
 *
 * 从原 1600 行 settings.ts 拆出：AI、Cookie/账号、平台开关三块各自成文件后，
 * 这些函数是它们与聚合 GET / 之间的公共契约。
 */
import type { Db } from '../../db/index.ts';
import type { SettingLookup } from '../../db/settings.ts';
import { DEFAULT_USER_ID } from '../../constants.ts';
import { numericUid } from '../../adapters/remoteRecords.ts';
import { vjudgeHandle } from '../../adapters/vjudge.ts';
import type { PlatformId } from '../../../../shared/src/index.ts';
import { isKnownPlatform } from '../../platform/index.ts';

export const DEFAULT_REMINDER_TIME = '20:00';
export const DEFAULT_CONTEST_REMINDER_MINUTES = 30;
export const MIN_SYNC_AUTO_CONTINUE_ROUNDS = 0;
export const MAX_SYNC_AUTO_CONTINUE_ROUNDS = 50;

/** 秘密打码用于回显：<12 字符全遮；长值露前 4 后 4，中间固定 6 个点不泄露长度。 */
export function maskSecret(s: unknown): string {
  const v = typeof s === 'string' ? s.trim() : '';
  if (!v) return '';
  if (v.length < 12) return '••••••••';
  return `${v.slice(0, 4)}••••••${v.slice(-4)}`;
}

/** Cookie 头逐对打码（name=value; ...），保留 name 便于前端按名回填各输入框。 */
export function maskCookieHeader(raw: string): string {
  return raw
    .split(';')
    .map((pair) => {
      const p = pair.trim();
      if (!p) return '';
      const i = p.indexOf('=');
      if (i < 0) return maskSecret(p);
      return `${p.slice(0, i)}=${maskSecret(p.slice(i + 1))}`;
    })
    .filter(Boolean)
    .join('; ');
}

/** 未传请求内快照时的兜底读取器：预编译一条语句，多次读取不重复编译。 */
export function singleKeyReader(db: Db): SettingLookup {
  const getStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
  return (key) => (getStmt.get(key) as { value: string } | undefined)?.value;
}

export function readReminder(db: Db, read?: SettingLookup): { enabled: boolean; time: string } {
  const get = read ?? singleKeyReader(db);
  const time = get('reminder.time');
  return {
    enabled: get('reminder.enabled') === 'true',
    time: time && /^([01]\d|2[0-3]):[0-5]\d$/.test(time) ? time : DEFAULT_REMINDER_TIME,
  };
}

export function readContestReminder(
  db: Db,
  read?: SettingLookup,
): { enabled: boolean; minutesBefore: number } {
  const get = read ?? singleKeyReader(db);
  const minutes = Number(get('contestReminder.minutesBefore'));
  return {
    enabled: get('contestReminder.enabled') === 'true',
    minutesBefore:
      Number.isInteger(minutes) && minutes >= 5 && minutes <= 120
        ? minutes
        : DEFAULT_CONTEST_REMINDER_MINUTES,
  };
}

/** 平台 id 合法性（运行时注册表，含插件平台）。 */
export function isPlatform(p: unknown): p is PlatformId {
  return isKnownPlatform(p);
}

/** 账号名归一：牛客按数字 uid、vjudge 按 handle 规则，其余 trim。 */
export function normalizedAccount(platform: PlatformId, value: string): string {
  return platform === 'nowcoder'
    ? numericUid(value, platform)
    : platform === 'vjudge'
      ? vjudgeHandle(value)
      : value.trim();
}

export { DEFAULT_USER_ID };
