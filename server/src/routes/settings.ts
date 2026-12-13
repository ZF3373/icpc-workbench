/**
 * /api/settings 聚合入口。
 *
 * 原 1600+ 行已按域拆分：
 * - settings/ai.ts        AI 提供商 / 连接测试 / ChatGPT 登录 / 自定义提示词
 * - settings/accounts.ts  Cookie 保存检测反查 / 多账号绑定改名启停删除
 * - settings/platforms.ts 平台启停 / 同步参数 / clist / 打卡与赛事提醒
 * - settings/shared.ts    打码、reminder 读取、handle 归一等公共辅助
 *
 * 本文件只负责挂载子路由与聚合 GET /（设置页首屏一次拉全量视图）。
 * 对外导出（maskSecret / readSyncSettings / readReminder / readContestReminder /
 * readContestReminder）保持原签名，既有测试与其它路由不受影响。
 */
import { Router } from 'express';
import type { PlatformId } from '../../../shared/src/index.ts';
import type { Db } from '../db/index.ts';
import type { AppConfig } from '../config.ts';
import { readSettingsSnapshot, snapshotLookup } from '../db/settings.ts';
import { isPlatformEnabled } from '../db/settings.ts';
import { listPlatformDescriptors, credentialFieldsOf } from '../platform/index.ts';
import { decryptFromLookup } from '../secretStore.ts';
import { readAccountCreds } from '../adapters/accountCreds.ts';
import { throttledFetch } from '../net/hostThrottle.ts';
import { aiSettingsRoutes, aiSettingsView } from './settings/ai.ts';
import { accountSettingsRoutes } from './settings/accounts.ts';
import {
  platformSettingsRoutes,
  readSyncSettings,
  readReminder,
  readContestReminder,
} from './settings/platforms.ts';
import { maskSecret, DEFAULT_USER_ID } from './settings/shared.ts';

// 对外导出保持原签名（测试 / 其它路由引用）
export { maskSecret, readSyncSettings, readReminder, readContestReminder };

/**
 * @param fetchFn clist.by 连通性自检用的 fetch（单测注入 mock；生产默认走全局节流单例）
 */
export function settingsRoutes(db: Db, config: AppConfig, fetchFn: typeof fetch = throttledFetch): Router {
  const r = Router();

  r.use(aiSettingsRoutes(db, config));
  r.use(accountSettingsRoutes(db, config));
  r.use(platformSettingsRoutes(db, config, fetchFn));

  // GET /api/settings → AI 配置 + 平台账号 + 适配器开关 + Cookie 配置 + 打卡提醒
  r.get('/', (_req, res) => {
    // settings 是小表：一次整表查询建快照，供本请求内所有读取点共用。
    const read = snapshotLookup(readSettingsSnapshot(db));
    const { ai } = aiSettingsView(db, config, read);
    const accounts = db
      .prepare('SELECT platform, handle, last_sync_at, enabled FROM platform_accounts WHERE user_id = ?')
      .all(DEFAULT_USER_ID);
    const adapterEnabled: Record<string, boolean> = {};
    const cookies: Record<string, { configured: boolean; masked?: string; hasUa?: boolean }> = {};
    for (const p of listPlatformDescriptors()) {
      adapterEnabled[p.id] = isPlatformEnabled(read, p.id as PlatformId);
      const c = decryptFromLookup(read, `cookie.${p.id}`, config);
      const csrf = read(`csrf.${p.id}`);
      const uaField = credentialFieldsOf(p.id).find((f) => f.configOnly);
      const hasUa = uaField ? Boolean(read(`ua.${p.id}`)) : false;
      if (c || csrf || hasUa) {
        cookies[p.id] = {
          configured: true,
          ...(c ? { masked: maskCookieHeader(c) } : {}),
          ...(uaField ? { hasUa } : {}),
        };
      }
    }
    // 账号级凭据：只回传逐对打码版（键 = handle），原文不回传前端
    const accountCreds: Record<string, Record<string, { configured: boolean; masked: string }>> = {};
    for (const p of listPlatformDescriptors()) {
      if (credentialFieldsOf(p.id).length === 0) continue;
      for (const [handle, slot] of Object.entries(readAccountCreds(db, p.id as PlatformId, read, config))) {
        if (!slot.cookie) continue;
        (accountCreds[p.id] ??= {})[handle] = { configured: true, masked: maskCookieHeader(slot.cookie) };
      }
    }
    res.json({
      ai,
      accounts,
      adapterEnabled,
      platforms: listPlatformDescriptors().map((p) => ({ ...p, credentialFields: credentialFieldsOf(p.id) })),
      cookies,
      accountCreds,
      reminder: readReminder(db, read),
      contestReminder: readContestReminder(db, read),
      sync: readSyncSettings(db, read),
      clist: clistView(read),
    });
  });

  return r;
}

function clistView(read: (key: string) => string | undefined): {
  username: string;
  configured: boolean;
  keyMasked: string;
} {
  const username = read('clist.username') ?? '';
  const apiKey = read('clist.apiKey') ?? '';
  return {
    username: username.trim(),
    configured: apiKey.trim() !== '',
    keyMasked: maskSecret(apiKey),
  };
}

/** Cookie 头逐对打码（name=value; ...） */
function maskCookieHeader(raw: string): string {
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
