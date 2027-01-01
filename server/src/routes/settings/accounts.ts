/**
 * /api/settings/cookies|accounts 子路由：Cookie 保存/检测/反查、多账号绑定/改名/启停/删除。
 *
 * 从原 settings.ts 拆出，行为不变。
 */
import { Router } from 'express';
import type { PlatformId } from '../../../../shared/src/index.ts';
import type { Db } from '../../db/index.ts';
import type { AppConfig } from '../../config.ts';
import { sendRouteError } from '../routeError.ts';
import { asyncHandler } from '../../asyncHandler.ts';
import { getAdapter } from '../../adapters/registry.ts';
import { createBackup } from '../../backup.ts';
import {
  effectiveCredentials,
  markPlatformCookieMigrated,
  readAccountCreds,
  removeAccountCreds,
  writeAccountCreds,
} from '../../adapters/accountCreds.ts';
import { readSettingsSnapshot, snapshotLookup, type SettingLookup } from '../../db/settings.ts';
import { credentialFieldsOf } from '../../platform/index.ts';
import { cookieFieldValue, mergeCookieFields } from '../../../../shared/src/index.ts';
import { decryptFromLookup, encryptSettingUpsert } from '../../secretStore.ts';
import { DEFAULT_USER_ID, isPlatform, maskSecret, normalizedAccount, singleKeyReader } from './shared.ts';

export function accountSettingsRoutes(db: Db, config: AppConfig): Router {
  const r = Router();

  // POST /api/settings/cookies —— 语义见原 settings.ts 同名端点注释
  r.post('/cookies', (req, res) => {
    const { platform, cookie, csrf, cookieFields, handle } = req.body ?? {};
    if (!isPlatform(platform)) {
      return res.status(400).json({ error: `platform 非法: ${String(platform)}` });
    }
    const rawHandle = typeof handle === 'string' ? handle.trim() : '';
    if (rawHandle && (typeof cookie === 'string' || typeof csrf === 'string')) {
      return res
        .status(400)
        .json({ error: '账号级凭据请用 cookieFields 逐字段提交（cookie/csrf 整条替换仅限平台级）' });
    }
    if (rawHandle) {
      const bound = db
        .prepare('SELECT 1 AS ok FROM platform_accounts WHERE user_id = ? AND platform = ? AND handle = ?')
        .get(DEFAULT_USER_ID, platform, rawHandle);
      if (!bound) return res.status(404).json({ error: `账号 ${rawHandle} 未绑定，无法保存其凭据` });
    }
    const upsert = db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    const remove = db.prepare('DELETE FROM settings WHERE key = ?');
    const readSetting = singleKeyReader(db);
    const readCookie = (): string => decryptFromLookup(readSetting, `cookie.${platform}`, config) ?? '';

    if (cookieFields !== undefined) {
      if (typeof cookieFields !== 'object' || cookieFields === null || Array.isArray(cookieFields)) {
        return res.status(400).json({ error: 'cookieFields 需为对象 { 字段key: 新值 }' });
      }
      const defs = credentialFieldsOf(platform);
      if (defs.length === 0) {
        return res
          .status(400)
          .json({ error: `${platform} 未定义字段化 Cookie 表单，请改用 cookie 整条提交` });
      }
      const patches: Record<string, string> = {};
      for (const [key, value] of Object.entries(cookieFields as Record<string, unknown>)) {
        const def = defs.find((d) => d.key === key);
        if (!def) return res.status(400).json({ error: `未知 Cookie 字段: ${key}` });
        if (typeof value !== 'string')
          return res.status(400).json({ error: `Cookie 字段 ${key} 需为字符串` });
        if (def.configOnly) {
          if (value.trim() === '') remove.run(`ua.${platform}`);
          else upsert.run(`ua.${platform}`, value.trim());
          continue;
        }
        patches[key] = value;
      }
      if (rawHandle) {
        const slots = readAccountCreds(db, platform, undefined, config);
        const stored = slots[rawHandle]?.cookie ?? '';
        const merged = mergeCookieFields(
          stored,
          credentialFieldsOf(platform).filter((f) => !f.configOnly),
          patches,
        );
        if (merged === '') delete slots[rawHandle];
        else slots[rawHandle] = { cookie: merged };
        writeAccountCreds(db, platform, slots, config);
        if (merged !== '') {
          encryptSettingUpsert(db, `cookie.${platform}`, merged, config);
          markPlatformCookieMigrated(db, platform);
        }
      } else {
        const merged = mergeCookieFields(
          readCookie(),
          credentialFieldsOf(platform).filter((f) => !f.configOnly),
          patches,
        );
        if (merged === '') remove.run(`cookie.${platform}`);
        else {
          encryptSettingUpsert(db, `cookie.${platform}`, merged, config);
          markPlatformCookieMigrated(db, platform);
        }
      }
    }

    if (typeof cookie === 'string') {
      if (cookie === '') remove.run(`cookie.${platform}`);
      else {
        encryptSettingUpsert(db, `cookie.${platform}`, cookie, config);
        markPlatformCookieMigrated(db, platform);
      }
    }
    if (typeof csrf === 'string') {
      if (csrf === '') remove.run(`csrf.${platform}`);
      else upsert.run(`csrf.${platform}`, csrf);
    }
    const saved = rawHandle
      ? (readAccountCreds(db, platform, undefined, config)[rawHandle]?.cookie ?? '')
      : readCookie();
    const fields = [...saved.matchAll(/(?:^|;)\s*([A-Za-z0-9_.-]+)=/g)].map((m) => m[1]);
    const uaKey = credentialFieldsOf(platform).find((f) => f.configOnly)?.key;
    res.json({
      ok: true,
      fields,
      configured: saved !== '',
      ...(rawHandle ? { handle: rawHandle } : {}),
      ...(uaKey && !rawHandle ? { hasUa: Boolean(readSetting(`ua.${platform}`)) } : {}),
    });
  });

  r.post('/cookies/reveal', (req, res) => {
    const { platform, handle, fieldKey } = req.body ?? {};
    if (!isPlatform(platform)) {
      return res.status(400).json({ error: `platform 非法: ${String(platform)}` });
    }
    const def = credentialFieldsOf(platform).find((d) => d.key === fieldKey);
    if (!def) {
      return res.status(400).json({ error: `未知 Cookie 字段: ${String(fieldKey)}` });
    }
    const rawHandle = typeof handle === 'string' ? handle.trim() : '';
    const readSetting = singleKeyReader(db);
    if (rawHandle) {
      const bound = db
        .prepare('SELECT 1 AS ok FROM platform_accounts WHERE user_id = ? AND platform = ? AND handle = ?')
        .get(DEFAULT_USER_ID, platform, rawHandle);
      if (!bound) return res.status(404).json({ error: `账号 ${rawHandle} 未绑定` });
      const value = def.configOnly
        ? (readSetting(`ua.${platform}`) ?? '')
        : cookieFieldValue(
            readAccountCreds(db, platform, readSetting, config)[rawHandle]?.cookie ?? '',
            def.cookieName,
          );
      return res.json({ value });
    }
    const value = def.configOnly
      ? (readSetting(`ua.${platform}`) ?? '')
      : cookieFieldValue(decryptFromLookup(readSetting, `cookie.${platform}`, config) ?? '', def.cookieName);
    res.json({ value });
  });

  r.post(
    '/cookies/check',
    asyncHandler(async (req, res) => {
      const { platform, cookie, csrf, handle } = req.body ?? {};
      if (!isPlatform(platform)) {
        return res.status(400).json({ error: `platform 非法: ${String(platform)}` });
      }
      const adapter = getAdapter(platform);
      if (!adapter?.checkAuth) {
        return res.json({ ok: false, message: '该平台无需登录或暂不支持检测' });
      }
      const checkHandle = typeof handle === 'string' ? handle.trim() : '';
      const read = snapshotLookup(readSettingsSnapshot(db));
      const cookieVal =
        typeof cookie === 'string' && cookie.trim()
          ? cookie.trim()
          : checkHandle
            ? effectiveCredentials(db, platform, checkHandle, read, config).cookie
            : decryptFromLookup(read, `cookie.${platform}`, config);
      if (!cookieVal) {
        return res.json({
          ok: false,
          message: checkHandle
            ? `账号 ${checkHandle} 尚未保存自己的 Cookie（平台级也未配置），请在该账号的「凭据」里填写并保存`
            : '尚未填写 Cookie，请先填写并保存',
        });
      }
      const csrfVal = typeof csrf === 'string' && csrf.trim() ? csrf.trim() : read(`csrf.${platform}`);
      const account = checkHandle
        ? { handle: checkHandle }
        : (db
            .prepare('SELECT handle FROM platform_accounts WHERE user_id = ? AND platform = ?')
            .get(DEFAULT_USER_ID, platform) as { handle: string } | undefined);
      const uaVal = read(`ua.${platform}`);
      const result = await adapter.checkAuth({
        cookie: cookieVal,
        ...(csrfVal ? { csrf: csrfVal } : {}),
        ...(account ? { handle: account.handle } : {}),
        ...(uaVal ? { ua: uaVal } : {}),
      });
      res.json(result);
    }),
  );

  r.post(
    '/cookies/identify',
    asyncHandler(async (req, res) => {
      const { platform, cookie, csrf } = req.body ?? {};
      if (!isPlatform(platform)) {
        return res.status(400).json({ error: `platform 非法: ${String(platform)}` });
      }
      const adapter = getAdapter(platform);
      if (!adapter?.identify) {
        return res.json({ ok: false, message: '该平台无法由 Cookie 反查账号，请手动填写' });
      }
      const read = snapshotLookup(readSettingsSnapshot(db));
      const cookieVal =
        typeof cookie === 'string' && cookie.trim()
          ? cookie.trim()
          : (decryptFromLookup(read, `cookie.${platform}`, config) ?? '');
      if (!cookieVal) {
        return res.json({ ok: false, message: '尚未保存该平台的 Cookie，请先登录或粘贴' });
      }
      const csrfVal = typeof csrf === 'string' && csrf.trim() ? csrf.trim() : read(`csrf.${platform}`);
      const uaVal = read(`ua.${platform}`);
      const result = await adapter.identify({
        cookie: cookieVal,
        ...(csrfVal ? { csrf: csrfVal } : {}),
        ...(uaVal ? { ua: uaVal } : {}),
      });
      const bound =
        result.ok && result.handle
          ? Boolean(
              db
                .prepare(
                  'SELECT 1 AS ok FROM platform_accounts WHERE user_id = ? AND platform = ? AND handle = ?',
                )
                .get(DEFAULT_USER_ID, platform, result.handle),
            )
          : false;
      res.json({ ...result, ...(result.ok ? { bound } : {}) });
    }),
  );

  r.post('/accounts', (req, res) => {
    const { platform, handle } = req.body ?? {};
    if (!isPlatform(platform)) {
      return res.status(400).json({ error: `platform 非法: ${String(platform)}` });
    }
    if (typeof handle !== 'string' || handle.trim() === '') {
      return res.status(400).json({ error: 'handle 必填' });
    }
    let normalized: string;
    try {
      normalized = normalizedAccount(platform, handle);
    } catch (e) {
      return res.status(400).json({ error: (e as Error).message });
    }
    const inserted = db
      .prepare(
        `INSERT INTO platform_accounts (user_id, platform, handle, enabled)
         VALUES (?, ?, ?, 1)
         ON CONFLICT(user_id, platform, handle) DO UPDATE SET enabled = 1`,
      )
      .run(DEFAULT_USER_ID, platform, normalized);
    res.json({ ok: true, id: Number(inserted.lastInsertRowid) });
  });

  r.post('/accounts/rename', (req, res) => {
    const { platform, handle, newHandle } = req.body ?? {};
    if (!isPlatform(platform)) {
      return res.status(400).json({ error: `platform 非法: ${String(platform)}` });
    }
    if (
      typeof handle !== 'string' ||
      handle.trim() === '' ||
      typeof newHandle !== 'string' ||
      newHandle.trim() === ''
    ) {
      return res.status(400).json({ error: 'handle 与 newHandle 必填' });
    }
    const from = handle.trim();
    let to: string;
    try {
      to = normalizedAccount(platform, newHandle);
    } catch (e) {
      return res.status(400).json({ error: (e as Error).message });
    }
    if (from === to) return res.json({ ok: true, unchanged: true });
    const binding = db
      .prepare('SELECT id FROM platform_accounts WHERE user_id = ? AND platform = ? AND handle = ?')
      .get(DEFAULT_USER_ID, platform, from);
    if (!binding) return res.status(404).json({ error: `账号 ${from} 未绑定` });
    const clash = db
      .prepare('SELECT id FROM platform_accounts WHERE user_id = ? AND platform = ? AND handle = ?')
      .get(DEFAULT_USER_ID, platform, to);
    if (clash) return res.status(409).json({ error: `该平台已存在账号 ${to}，不能重名` });
    try {
      db.exec('BEGIN');
      db.prepare(
        'UPDATE platform_accounts SET handle = ? WHERE user_id = ? AND platform = ? AND handle = ?',
      ).run(to, DEFAULT_USER_ID, platform, from);
      db.prepare('UPDATE submissions SET account = ? WHERE user_id = ? AND platform = ? AND account = ?').run(
        to,
        DEFAULT_USER_ID,
        platform,
        from,
      );
      if (platform === 'vjudge') {
        db.prepare('UPDATE vjudge_submission_links SET account = ? WHERE user_id = ? AND account = ?')
          .run(to, DEFAULT_USER_ID, from);
        db.prepare('UPDATE vjudge_problem_conflicts SET account = ? WHERE user_id = ? AND account = ?')
          .run(to, DEFAULT_USER_ID, from);
      }
      db.prepare('DELETE FROM participated_contests WHERE user_id = ? AND platform = ? AND account = ?').run(
        DEFAULT_USER_ID,
        platform,
        to,
      );
      db.prepare('DELETE FROM participation_sync WHERE user_id = ? AND platform = ? AND account = ?').run(
        DEFAULT_USER_ID,
        platform,
        to,
      );
      db.prepare(
        'UPDATE participated_contests SET account = ? WHERE user_id = ? AND platform = ? AND account = ?',
      ).run(to, DEFAULT_USER_ID, platform, from);
      db.prepare(
        'UPDATE participation_sync SET account = ? WHERE user_id = ? AND platform = ? AND account = ?',
      ).run(to, DEFAULT_USER_ID, platform, from);
      db.prepare('UPDATE sync_runs SET handle = ? WHERE user_id = ? AND platform = ? AND handle = ?').run(
        to,
        DEFAULT_USER_ID,
        platform,
        from,
      );
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      return sendRouteError(res, 500, e, '改名失败');
    }
    const slots = readAccountCreds(db, platform, undefined, config);
    if (slots[from]) {
      slots[to] = slots[from]!;
      delete slots[from];
      writeAccountCreds(db, platform, slots, config);
    }
    res.json({ ok: true, handle: to });
  });

  r.post('/accounts/enabled', (req, res) => {
    const { platform, handle, enabled } = req.body ?? {};
    if (!isPlatform(platform)) {
      return res.status(400).json({ error: `platform 非法: ${String(platform)}` });
    }
    if (typeof handle !== 'string' || handle.trim() === '') {
      return res.status(400).json({ error: 'handle 必填' });
    }
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'enabled 需为布尔值' });
    }
    const result = db
      .prepare('UPDATE platform_accounts SET enabled = ? WHERE user_id = ? AND platform = ? AND handle = ?')
      .run(enabled ? 1 : 0, DEFAULT_USER_ID, platform, handle.trim());
    if (result.changes === 0) return res.status(404).json({ error: '账号绑定不存在' });
    res.json({ ok: true });
  });

  r.post('/accounts/remove', (req, res) => {
    const { platform, handle } = req.body ?? {};
    if (!isPlatform(platform)) {
      return res.status(400).json({ error: `platform 非法: ${String(platform)}` });
    }
    if (typeof handle !== 'string' || handle.trim() === '') {
      return res.status(400).json({ error: 'handle 必填' });
    }
    const trimmed = handle.trim();
    const binding = db
      .prepare('SELECT id FROM platform_accounts WHERE user_id = ? AND platform = ? AND handle = ?')
      .get(DEFAULT_USER_ID, platform, trimmed);
    if (!binding) return res.status(404).json({ error: '账号绑定不存在' });

    let backup: { file: string; size: number };
    try {
      backup = createBackup(db, 'pre-account-delete');
    } catch (e) {
      return sendRouteError(res, 500, e, '删除前创建恢复点失败（已取消删除，请检查磁盘空间后重试）');
    }

    const count = db
      .prepare('SELECT COUNT(*) AS c FROM submissions WHERE user_id = ? AND platform = ? AND account = ?')
      .get(DEFAULT_USER_ID, platform, trimmed) as { c: number };
    try {
      db.exec('BEGIN');
      db.prepare('DELETE FROM platform_accounts WHERE user_id = ? AND platform = ? AND handle = ?').run(
        DEFAULT_USER_ID,
        platform,
        trimmed,
      );
      db.prepare('DELETE FROM submissions WHERE user_id = ? AND platform = ? AND account = ?').run(
        DEFAULT_USER_ID,
        platform,
        trimmed,
      );
      if (platform === 'vjudge') {
        db.prepare('DELETE FROM vjudge_submission_links WHERE user_id = ? AND account = ?')
          .run(DEFAULT_USER_ID, trimmed);
        db.prepare('DELETE FROM vjudge_problem_conflicts WHERE user_id = ? AND account = ?')
          .run(DEFAULT_USER_ID, trimmed);
      }
      db.prepare('DELETE FROM participated_contests WHERE user_id = ? AND platform = ? AND account = ?').run(
        DEFAULT_USER_ID,
        platform,
        trimmed,
      );
      db.prepare('DELETE FROM participation_sync WHERE user_id = ? AND platform = ? AND account = ?').run(
        DEFAULT_USER_ID,
        platform,
        trimmed,
      );
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      return sendRouteError(res, 500, e, '删除失败');
    }
    removeAccountCreds(db, platform, trimmed, config);
    res.json({ ok: true, deletedSubmissions: count.c, backupFile: backup.file });
  });

  return r;
}

// 保留 maskSecret 导出（原 settings.ts 公共 API，测试与其它路由在用）
export { maskSecret };
export type { SettingLookup };
export type { PlatformId };
