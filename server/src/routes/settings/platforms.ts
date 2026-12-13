/**
 * /api/settings/platforms|adapters|sync|clist|reminder 子路由：
 * 平台启停、同步参数、clist 凭据、打卡/赛事提醒。
 *
 * 从原 settings.ts 拆出，行为不变。readSyncSettings / readReminder /
 * readContestReminder 仍由本模块导出供聚合 GET 与其它路由使用。
 */
import { Router } from 'express';
import type { PlatformId } from '../../../../shared/src/index.ts';
import type { Db } from '../../db/index.ts';
import type { AppConfig } from '../../config.ts';
import type { SettingLookup } from '../../db/settings.ts';
import {
  enabledPlatformIds,
  isPlatformEnabled,
  platformEnabledKey,
  readSettingsSnapshot,
  snapshotLookup,
} from '../../db/settings.ts';
import { sendRouteError } from '../routeError.ts';
import { asyncHandler } from '../../asyncHandler.ts';
import { cancelAutoContinue, getAutoContinueRounds } from '../../adapters/syncScheduler.ts';
import {
  DEFAULT_SYNC_MAX_SUBMISSIONS,
  MIN_SYNC_MAX_SUBMISSIONS,
  MAX_SYNC_MAX_SUBMISSIONS,
} from '../../adapters/sync.ts';
import {
  DEFAULT_HOST_MIN_INTERVAL_MS,
  DEFAULT_REQUEST_INTERVAL_SCALE,
  liveHostIntervalTable,
  MAX_REQUEST_INTERVAL_SCALE,
  MIN_REQUEST_INTERVAL_SCALE,
  hostOf,
  intervalForHost,
  setRequestIntervalScale,
} from '../../net/hostThrottle.ts';
import {
  CLIST_APIKEY_KEY,
  CLIST_USERNAME_KEY,
  clistCredentialsOf,
  normalizeClistCredentials,
  testClistCredentials,
} from '../../analysis/clistDifficulty.ts';
import { listInstalledPlugins } from '../../plugins/store.ts';
import { listPlatformDescriptors } from '../../platform/index.ts';
import { DEFAULT_USER_ID, isPlatform, maskSecret, singleKeyReader } from './shared.ts';

export { maskSecret };

export function readSyncSettings(
  db: Db,
  read?: SettingLookup,
): {
  maxSubmissions: number;
  autoContinueRounds: number;
  jisuankePracticeSync: boolean;
  requestIntervalScale: number;
  requestIntervalBase: Record<string, number>;
} {
  const get = read ?? singleKeyReader(db);
  const n = Number(get('sync.maxSubmissions'));
  const scale = Number(get('sync.requestIntervalScale'));
  return {
    maxSubmissions:
      Number.isInteger(n) && n >= MIN_SYNC_MAX_SUBMISSIONS && n <= MAX_SYNC_MAX_SUBMISSIONS
        ? n
        : DEFAULT_SYNC_MAX_SUBMISSIONS,
    autoContinueRounds: getAutoContinueRounds(db, get),
    jisuankePracticeSync: get('jisuanke.practiceSync') !== 'false',
    requestIntervalScale:
      Number.isFinite(scale) && scale >= MIN_REQUEST_INTERVAL_SCALE && scale <= MAX_REQUEST_INTERVAL_SCALE
        ? scale
        : DEFAULT_REQUEST_INTERVAL_SCALE,
    requestIntervalBase: Object.fromEntries(
      listPlatformDescriptors().map((p) => [
        p.id,
        intervalForHost(hostOf(p.homepage), liveHostIntervalTable(), DEFAULT_HOST_MIN_INTERVAL_MS),
      ]),
    ),
  };
}

function clistSettingsView(read: SettingLookup): {
  username: string;
  configured: boolean;
  keyMasked: string;
} {
  const username = read(CLIST_USERNAME_KEY) ?? '';
  const apiKey = read(CLIST_APIKEY_KEY) ?? '';
  return {
    username: username.trim(),
    configured: apiKey.trim() !== '',
    keyMasked: maskSecret(apiKey),
  };
}

export function platformSettingsRoutes(db: Db, config: AppConfig, fetchFn: typeof fetch): Router {
  const r = Router();

  r.post('/clist', (req, res) => {
    const b = (req.body ?? {}) as { username?: unknown; apiKey?: unknown; clear?: unknown };
    if (b.username !== undefined && (typeof b.username !== 'string' || b.username.length > 100)) {
      return res.status(400).json({ error: 'username 需为不超过 100 字的字符串' });
    }
    if (b.apiKey !== undefined && (typeof b.apiKey !== 'string' || b.apiKey.length > 200)) {
      return res.status(400).json({ error: 'apiKey 需为不超过 200 字的字符串' });
    }
    const upsert = db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    const remove = db.prepare('DELETE FROM settings WHERE key = ?');
    if (b.clear === true) {
      remove.run(CLIST_USERNAME_KEY);
      remove.run(CLIST_APIKEY_KEY);
    } else {
      if (typeof b.username === 'string') {
        const username = b.username.trim();
        if (username === '') remove.run(CLIST_USERNAME_KEY);
        else upsert.run(CLIST_USERNAME_KEY, username);
      }
      if (typeof b.apiKey === 'string' && b.apiKey.trim() !== '') {
        upsert.run(CLIST_APIKEY_KEY, b.apiKey.trim());
      }
    }
    res.json({ ok: true, clist: clistSettingsView(snapshotLookup(readSettingsSnapshot(db))) });
  });

  r.post(
    '/clist/test',
    asyncHandler(async (req, res) => {
      const b = (req.body ?? {}) as { username?: unknown; apiKey?: unknown };
      const read = snapshotLookup(readSettingsSnapshot(db));
      const saved = clistCredentialsOf(read);
      const username =
        typeof b.username === 'string' && b.username.trim() !== ''
          ? b.username.trim()
          : (saved?.username ?? '');
      const apiKey =
        typeof b.apiKey === 'string' && b.apiKey.trim() !== '' ? b.apiKey.trim() : (saved?.apiKey ?? '');
      const creds = normalizeClistCredentials(username, apiKey);
      if (creds === null) {
        return res.status(400).json({ error: '尚未配置 clist.by API Key（clist.by 账户页可复制）' });
      }
      const result = await testClistCredentials(fetchFn, creds);
      res.json(result);
    }),
  );

  r.post('/reminder', (req, res) => {
    const { enabled, time } = req.body ?? {};
    const upsert = db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    if (enabled !== undefined) {
      if (typeof enabled !== 'boolean') {
        return res.status(400).json({ error: 'enabled 需为布尔值' });
      }
      upsert.run('reminder.enabled', String(enabled));
    }
    if (time !== undefined) {
      if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
        return res.status(400).json({ error: 'time 格式需为 HH:MM（24 小时制）' });
      }
      upsert.run('reminder.time', time);
    }
    res.json(readReminderLocal(db));
  });

  r.post('/contest-reminder', (req, res) => {
    const { enabled, minutesBefore } = req.body ?? {};
    const upsert = db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    if (enabled !== undefined) {
      if (typeof enabled !== 'boolean') {
        return res.status(400).json({ error: 'enabled 需为布尔值' });
      }
      upsert.run('contestReminder.enabled', String(enabled));
    }
    if (minutesBefore !== undefined) {
      const n = Number(minutesBefore);
      if (!Number.isInteger(n) || n < 5 || n > 120) {
        return res.status(400).json({ error: 'minutesBefore 需为 5-120 的整数分钟' });
      }
      upsert.run('contestReminder.minutesBefore', String(n));
    }
    res.json(readContestReminderLocal(db));
  });

  r.get('/platforms', (_req, res) => {
    const read = snapshotLookup(readSettingsSnapshot(db));
    const withData = new Set(
      (
        db
          .prepare('SELECT DISTINCT platform FROM submissions WHERE user_id = ?')
          .all(DEFAULT_USER_ID) as Array<{ platform: string }>
      ).map((row) => row.platform),
    );
    const rows = listPlatformDescriptors().map((p) => ({
      ...p,
      enabled: isPlatformEnabled(read, p.id as PlatformId),
      hasData: withData.has(p.id),
      pluginDisabled: false,
    }));
    const known = new Set(rows.map((p) => p.id));
    for (const rec of listInstalledPlugins(db, config.dataDir)) {
      if (rec.enabled) continue;
      const spec = rec.manifest?.kind === 'platform' ? rec.manifest.platform : null;
      if (!spec || known.has(spec.meta.id)) continue;
      rows.push({
        ...spec.meta,
        id: spec.meta.id,
        color: spec.color,
        origin: { kind: 'plugin', pluginId: rec.id },
        hasAdapter: false,
        vjudgeOj: null,
        enabled: false,
        hasData: withData.has(spec.meta.id),
        pluginDisabled: true,
      });
    }
    res.json({ platforms: rows });
  });

  const writePlatformEnabled = (platform: PlatformId, enabled: boolean): void => {
    db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(platformEnabledKey(platform), String(enabled));
    if (!enabled) cancelAutoContinue(platform);
  };

  r.post('/platforms', (req, res) => {
    const enabled = (req.body ?? {}).enabled;
    if (!Array.isArray(enabled) || enabled.some((p) => !isPlatform(p))) {
      return res.status(400).json({ error: 'enabled 需为由平台 id 构成的数组' });
    }
    const keep = new Set(enabled as PlatformId[]);
    db.exec('BEGIN');
    try {
      for (const p of listPlatformDescriptors()) {
        writePlatformEnabled(p.id as PlatformId, keep.has(p.id as PlatformId));
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      return sendRouteError(res, 500, e, '保存失败');
    }
    res.json({ enabled: enabledPlatformIds(db) });
  });

  r.post('/adapters', (req, res) => {
    const { platform, enabled } = req.body ?? {};
    if (!isPlatform(platform)) {
      return res.status(400).json({ error: `platform 非法: ${String(platform)}` });
    }
    writePlatformEnabled(platform, Boolean(enabled));
    res.json({ ok: true });
  });

  r.post('/sync', (req, res) => {
    const { maxSubmissions, autoContinueRounds, jisuankePracticeSync, requestIntervalScale } = req.body ?? {};
    const n = Number(maxSubmissions);
    if (!Number.isInteger(n) || n < MIN_SYNC_MAX_SUBMISSIONS || n > MAX_SYNC_MAX_SUBMISSIONS) {
      return res
        .status(400)
        .json({
          error: `maxSubmissions 需为 ${MIN_SYNC_MAX_SUBMISSIONS}–${MAX_SYNC_MAX_SUBMISSIONS} 的整数`,
        });
    }
    let rounds: number | undefined;
    if (autoContinueRounds !== undefined) {
      if (
        typeof autoContinueRounds !== 'number' ||
        !Number.isInteger(autoContinueRounds) ||
        autoContinueRounds < 0 ||
        autoContinueRounds > 50
      ) {
        return res.status(400).json({
          error: `autoContinueRounds 需为 0–50 的整数（0 = 关闭后台续拉；省略该字段则保留已存值）`,
        });
      }
      rounds = autoContinueRounds;
    }
    if (jisuankePracticeSync !== undefined && typeof jisuankePracticeSync !== 'boolean') {
      return res.status(400).json({ error: 'jisuankePracticeSync 需为布尔值' });
    }
    let scale: number | undefined;
    if (requestIntervalScale !== undefined) {
      if (
        typeof requestIntervalScale !== 'number' ||
        !Number.isFinite(requestIntervalScale) ||
        requestIntervalScale < MIN_REQUEST_INTERVAL_SCALE ||
        requestIntervalScale > MAX_REQUEST_INTERVAL_SCALE
      ) {
        return res.status(400).json({
          error: `requestIntervalScale 需为 ${MIN_REQUEST_INTERVAL_SCALE}–${MAX_REQUEST_INTERVAL_SCALE} 的数值（1 = 安全下限/最快；省略该字段则保留已存值）`,
        });
      }
      scale = requestIntervalScale;
    }
    const upsert = db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    upsert.run('sync.maxSubmissions', String(n));
    if (rounds !== undefined) upsert.run('sync.autoContinueRounds', String(rounds));
    if (typeof jisuankePracticeSync === 'boolean') {
      upsert.run('jisuanke.practiceSync', String(jisuankePracticeSync));
    }
    if (scale !== undefined) {
      upsert.run('sync.requestIntervalScale', String(scale));
      setRequestIntervalScale(scale);
    }
    res.json(readSyncSettings(db));
  });

  return r;
}

// reminder 读写留在本模块（GET / 聚合也要用）
import {
  readReminder as readReminderLocal,
  readContestReminder as readContestReminderLocal,
} from './shared.ts';
export { readReminderLocal as readReminder, readContestReminderLocal as readContestReminder };
