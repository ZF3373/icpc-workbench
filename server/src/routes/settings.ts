import { Router } from 'express';
import type { PlatformId } from '../../../shared/src/index.ts';
import {
  cookieFieldValue,
  AI_PROVIDER_MODELS_MAX,
  guessModelCaps,
  mergeCookieFields,
  isCodexProtocol,
  isChatgptProtocol,
  isSearchEngineId,
  normalizeEngineKeys,
  SEARCH_ENGINE_IDS,
  type SearchProvidersConfig,
} from '../../../shared/src/index.ts';
import {
  aiConfigFromDb,
  saveAiConfig,
  readAiProviders,
  activeProviderIdOf,
  saveAiProviders,
  readSearchProvidersConfig,
  saveSearchProvidersConfig,
  globalAiTuning,
  type AiConfig,
  type AppConfig,
} from '../config.ts';
import type { AiProviderConfig, AiProviderView } from '../../../shared/src/index.ts';
import type { Db } from '../db/index.ts';
import { sendRouteError } from './routeError.ts';
import { cancelAutoContinue } from '../adapters/syncScheduler.ts';
import {
  enabledPlatformIds,
  isPlatformEnabled,
  platformEnabledKey,
  readSettingsSnapshot,
  snapshotLookup,
  type SettingLookup,
} from '../db/settings.ts';
import { DEFAULT_USER_ID } from '../constants.ts';
import { asyncHandler } from '../asyncHandler.ts';
import { getAdapter } from '../adapters/registry.ts';
import {
  credentialFieldsOf,
  isKnownPlatform,
  listPlatformDescriptors,
  userAgentFieldOf,
} from '../platform/index.ts';
import { listPluginAiProviders, listReviewSchedulers } from '../plugins/runtime.ts';
import { listInstalledPlugins } from '../plugins/store.ts';
import { numericUid } from '../adapters/remoteRecords.ts';
import { vjudgeHandle } from '../adapters/vjudge.ts';

function normalizedAccount(platform: PlatformId, value: string): string {
  return platform === 'nowcoder' ? numericUid(value, platform) : platform === 'vjudge' ? vjudgeHandle(value) : value.trim();
}
import { createBackup } from '../backup.ts';
import { effectiveCredentials, markPlatformCookieMigrated, readAccountCreds, removeAccountCreds, writeAccountCreds } from '../adapters/accountCreds.ts';
import {
  DEFAULT_SYNC_MAX_SUBMISSIONS,
  MIN_SYNC_MAX_SUBMISSIONS,
  MAX_SYNC_MAX_SUBMISSIONS,
} from '../adapters/sync.ts';
import { getAutoContinueRounds } from '../adapters/syncScheduler.ts';
import {
  DEFAULT_HOST_MIN_INTERVAL_MS,
  DEFAULT_REQUEST_INTERVAL_SCALE,
  HOST_MIN_INTERVAL_MS,
  liveHostIntervalTable,
  MAX_REQUEST_INTERVAL_SCALE,
  MIN_REQUEST_INTERVAL_SCALE,
  hostOf,
  intervalForHost,
  setRequestIntervalScale,
} from '../net/hostThrottle.ts';
import { chatUrl } from '../ai/provider.ts';

/** 该平台参与 Cookie 头的字段（排除 configOnly 项；字段表由插件声明，经注册表读取） */
function cookieOnlyFields(platform: string) {
  return credentialFieldsOf(platform).filter((f) => !f.configOnly);
}
import { codexProviderTest } from '../ai/codexProvider.ts';
import {
  clearChatgptCredential,
  ensureChatgptHostId,
  listChatgptPlanModels,
  pollChatgptLogin,
  readChatgptCredential,
  revokeChatgptCredential,
  saveChatgptCredential,
  startChatgptLogin,
} from '../ai/chatgptAuth.ts';
import { chatgptChat } from '../ai/chatgptProvider.ts';
import { CUSTOM_PROMPTS_KEY, readCustomPrompts } from '../ai/customPrompts.ts';
import { throttledFetch } from '../net/hostThrottle.ts';
import {
  CLIST_APIKEY_KEY,
  CLIST_USERNAME_KEY,
  clistCredentialsOf,
  normalizeClistCredentials,
  testClistCredentials,
} from '../analysis/clistDifficulty.ts';

const DEFAULT_REMINDER_TIME = '20:00';

/**
 * 秘密打码用于回显：让用户能确认「已填的是哪个密钥」，但不把原文回传给渲染层。
 * <12 字符全遮（短值露头尾即泄露大半）；长值露前 4 后 4，中间固定 6 个点不泄露长度。
 */
export function maskSecret(s: unknown): string {
  const v = typeof s === 'string' ? s.trim() : '';
  if (!v) return '';
  if (v.length < 12) return '••••••••';
  return `${v.slice(0, 4)}••••••${v.slice(-4)}`;
}

/** Cookie 头逐对打码（name=value; ...），保留 name 便于前端按名回填各输入框；无 = 的裸值整体打码 */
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

/** 未传请求内快照时的兜底读取器：预编译一条语句，多次读取不重复编译（与快照同签名）。 */
function singleKeyReader(db: Db): SettingLookup {
  const getStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
  return (key) => (getStmt.get(key) as { value: string } | undefined)?.value;
}

function readReminder(db: Db, read?: SettingLookup): { enabled: boolean; time: string } {
  const get = read ?? singleKeyReader(db);
  const time = get('reminder.time');
  return {
    enabled: get('reminder.enabled') === 'true',
    time: time && /^([01]\d|2[0-3]):[0-5]\d$/.test(time) ? time : DEFAULT_REMINDER_TIME,
  };
}

const DEFAULT_CONTEST_REMINDER_MINUTES = 30;

export function readContestReminder(db: Db, read?: SettingLookup): { enabled: boolean; minutesBefore: number } {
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

/** 续拉轮数上限取值域（0 = 关闭后台续拉）；读侧校验与写入校验共用这两个边界 */
const MIN_SYNC_AUTO_CONTINUE_ROUNDS = 0;
const MAX_SYNC_AUTO_CONTINUE_ROUNDS = 50;

/**
 * 读取分批同步设置：单次同步新增上限（防封号）+ 后台续拉轮数上限 + 计蒜客自由练题开关。
 * - maxSubmissions 越界回退默认值（**复用同步层的 `DEFAULT_SYNC_MAX_SUBMISSIONS`**：
 *   读侧曾自带一份 500 的副本，同步层调整默认值后这里会给出与真正执行同步不同的答案）；
 * - autoContinueRounds 直接复用调度器的 `getAutoContinueRounds`（同一个 key、同一套
 *   0–50 校验、同一个默认值）—— 读侧与真正执行续拉的调度器不可能给出不同答案；
 * - jisuankePracticeSync：`settings['jisuanke.practiceSync']` 非 'false' 即开启（键缺失 = 默认开启，
 *   口径与适配器 `readSetting('jisuanke.practiceSync') !== 'false'` 完全一致）。
 */
export function readSyncSettings(db: Db, read?: SettingLookup): {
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
    // 拉取速度全局倍率：越界/缺失回退默认 1×（= 安全下限）。与节流层实际生效值同源同口径。
    requestIntervalScale:
      Number.isFinite(scale) &&
      scale >= MIN_REQUEST_INTERVAL_SCALE &&
      scale <= MAX_REQUEST_INTERVAL_SCALE
        ? scale
        : DEFAULT_REQUEST_INTERVAL_SCALE,
    // 各平台 1× 基准间隔（毫秒）：前端据此实时换算「当前倍率下每次请求间隔 = 基准 × 倍率」，
    // 拖动滑块即可看到每个平台的秒数，无需往返服务端。域名取自平台 homepage（与节流表键一致）。
    requestIntervalBase: Object.fromEntries(
      listPlatformDescriptors().map((p) => [
        p.id,
        intervalForHost(hostOf(p.homepage), liveHostIntervalTable(), DEFAULT_HOST_MIN_INTERVAL_MS),
      ]),
    ),
  };
}

/**
 * clist.by 第三方难度备选源的凭据视图（issue #57）。
 * 与 Cookie/AI Key 同口径：原文只写不回显，回显打码后的 Key，`configured` 供界面判断是否可用。
 */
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

/**
 * @param fetchFn clist.by 连通性自检用的 fetch（单测注入 mock；生产默认走全局节流单例）
 */
export function settingsRoutes(
  db: Db,
  config: AppConfig,
  fetchFn: typeof fetch = throttledFetch,
): Router {
  const r = Router();

  r.get('/ai/custom-prompts', (_req, res) => res.json(readCustomPrompts(db)));
  r.post('/ai/custom-prompts', (req, res) => {
    const prompts: unknown = req.body?.prompts;
    if (!Array.isArray(prompts) || prompts.length > 50 || prompts.some((p) =>
      !p || typeof p.title !== 'string' || !p.title.trim() || p.title.length > 100 ||
      typeof p.content !== 'string' || !p.content.trim() || p.content.length > 20000
    )) {
      return res.status(400).json({ error: '最多 50 条提示词，每条标题需为 1–100 字，内容需为 1–20000 字' });
    }
    const value = prompts.map((p) => ({ title: p.title.trim(), content: p.content.trim() }));
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(CUSTOM_PROMPTS_KEY, JSON.stringify(value));
    res.json(value);
  });

  // GET /api/settings → AI 配置 + 平台账号 + 适配器开关 + Cookie 配置 + 打卡提醒
  r.get('/', (_req, res) => {
    // settings 是小表：一次整表查询建快照，供本请求内所有读取点共用。
    // 原先逐 key 查询（AI 配置 + 每个平台的 enabled/cookie/csrf/ua + 提醒 + 同步）要 15+ 次，
    // 且每次都是重新 prepare 的同一条语句。快照只在本请求内有效，写操作后另行重建（见各 POST）。
    const read = snapshotLookup(readSettingsSnapshot(db));
    const { ai } = aiSettingsView(db, config, read);
    const accounts = db
      .prepare(
        'SELECT platform, handle, last_sync_at, enabled FROM platform_accounts WHERE user_id = ?',
      )
      .all(DEFAULT_USER_ID);
    const adapterEnabled: Record<string, boolean> = {};
    const cookies: Record<string, { configured: boolean; masked?: string; hasUa?: boolean }> = {};
    for (const p of listPlatformDescriptors()) {
      adapterEnabled[p.id] = isPlatformEnabled(read, p.id as PlatformId);
      const c = read(`cookie.${p.id}`);
      const csrf = read(`csrf.${p.id}`);
      // 「浏览器 UA」类配置项（QOJ）：即使只有 UA 也要让前端知道已配置，否则表单会误判为未配置
      const uaField = userAgentFieldOf(p.id);
      const hasUa = uaField ? Boolean(read(`ua.${p.id}`)) : false;
      if (c || csrf || hasUa) {
        cookies[p.id] = {
          configured: true,
          ...(c ? { masked: maskCookieHeader(c) } : {}),
          ...(uaField ? { hasUa } : {}),
        };
      }
    }
    // 账号级凭据（多账号）：每个绑定账号可单独保存 Cookie；只回传逐对打码版（键 = handle），
    // 原文与平台级口径一致不回传前端。仅返回有槽位的账号，缺失即「未单独配置（回退平台级）」。
    const accountCreds: Record<string, Record<string, { configured: boolean; masked: string }>> = {};
    for (const p of listPlatformDescriptors()) {
      if (credentialFieldsOf(p.id).length === 0) continue;
      for (const [handle, slot] of Object.entries(readAccountCreds(db, p.id as PlatformId, read))) {
        if (!slot.cookie) continue;
        (accountCreds[p.id] ??= {})[handle] = { configured: true, masked: maskCookieHeader(slot.cookie) };
      }
    }
    res.json({
      ai,
      accounts,
      adapterEnabled,
      // 平台元信息来自**运行时清单**（插件带来的平台）；主程序不再内置任何 OJ。
      // credentialFields：账号凭据字段由插件声明，必须由服务端下发，
      // 否则设置页对该平台渲染不出任何输入框。
      platforms: listPlatformDescriptors().map((p) => ({ ...p, credentialFields: credentialFieldsOf(p.id) })),
      cookies,
      accountCreds,
      reminder: readReminder(db, read),
      contestReminder: readContestReminder(db, read),
      sync: readSyncSettings(db, read),
      // 第三方难度备选源（issue #57）：只回显 Key 的打码值，原文不回传前端
      clist: clistSettingsView(read),
    });
  });

  /**
   * POST /api/settings/clist  body: { username?, apiKey?, clear? }
   *
   * 保存 clist.by 的 API 凭据（难度回填的第三方备选源，见 analysis/clistDifficulty.ts）：
   * - `apiKey` 空白 = **保持已存值**（与 AI Key / Cookie 输入框同款语义：留空代表「不改」，
   *   而不是清除；要清除用 `clear: true`）。
   * - `username` 空白 = 清除用户名（此时把 apiKey 当作 clist 账户页复制的 `user:key` 整串）。
   * - 这两个键只由回填链路读取，不参与同步/导入。
   */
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
    // 保存即需要让用户看到是否「真的能用」：回传最新视图（Key 打码）+ 是否已配置
    res.json({ ok: true, clist: clistSettingsView(snapshotLookup(readSettingsSnapshot(db))) });
  });

  /**
   * POST /api/settings/clist/test  body: { username?, apiKey? }
   *
   * 连通性自检：请求体里的非空值优先（用于「保存前先试一下」），否则用已存凭据。
   * 成功判据是「拿到 200 + objects 数组」—— 不要求查到任何题（题库里可能确实没有目标题）。
   */
  r.post('/clist/test', asyncHandler(async (req, res) => {
    const b = (req.body ?? {}) as { username?: unknown; apiKey?: unknown };
    const read = snapshotLookup(readSettingsSnapshot(db));
    const saved = clistCredentialsOf(read);
    const username =
      typeof b.username === 'string' && b.username.trim() !== '' ? b.username.trim() : saved?.username ?? '';
    const apiKey =
      typeof b.apiKey === 'string' && b.apiKey.trim() !== '' ? b.apiKey.trim() : saved?.apiKey ?? '';
    const creds = normalizeClistCredentials(username, apiKey);
    if (creds === null) {
      return res.status(400).json({ error: '尚未配置 clist.by API Key（clist.by 账户页可复制）' });
    }
    const result = await testClistCredentials(fetchFn, creds);
    res.json(result);
  }));

  // POST /api/settings/reminder  body: { enabled?, time? }  time 格式 HH:MM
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
    res.json(readReminder(db));
  });

  // POST /api/settings/contest-reminder  body: { enabled?, minutesBefore? }（5-120 分钟）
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
    res.json(readContestReminder(db));
  });

  // POST /api/settings/cookies  body: { platform, handle?, cookie?, csrf?, cookieFields? }
  // 带 handle：**账号级**保存（多账号）——写入该账号的凭据槽位（accountCreds.<platform> JSON），
  //   cookieFields 为单字段合并语义（只动显式填写的字段，空串 = 显式清空该项；
  //   合并后全空则删除槽位，同步时回退平台级）。cookie/csrf 整条替换语义不支持账号级。
  // 不带 handle：平台级保存（旧行为）——cookie 整条替换；cookieFields 单字段合并。
  //   用来消除「只补填一项、另一项留空」时把另一项清空的缺陷（见 shared/src/index.ts COOKIE_FIELDS）。
  r.post('/cookies', (req, res) => {
    const { platform, cookie, csrf, cookieFields, handle } = req.body ?? {};
    if (!isPlatform(platform)) {
      return res.status(400).json({ error: `platform 非法: ${String(platform)}` });
    }
    const rawHandle = typeof handle === 'string' ? handle.trim() : '';
    if (rawHandle && (typeof cookie === 'string' || typeof csrf === 'string')) {
      return res.status(400).json({ error: '账号级凭据请用 cookieFields 逐字段提交（cookie/csrf 整条替换仅限平台级）' });
    }
    // 账号槽位只对已绑定账号开放，避免手滑拼错的 handle 生成孤儿凭据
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
    // 本路由会边读边写（ua 可能在本次请求里刚被改），必须读**实时值**，不能用请求前的快照；
    // 同一请求内多次读取复用一条预编译语句，避免重复 prepare。
    const readSetting = singleKeyReader(db);
    const readCookie = (): string => readSetting(`cookie.${platform}`) ?? '';

    // 单字段合并：只动用户显式填写的字段（空串 = 显式清空该项，未列出的字段保留已保存值）
    if (cookieFields !== undefined) {
      if (typeof cookieFields !== 'object' || cookieFields === null || Array.isArray(cookieFields)) {
        return res.status(400).json({ error: 'cookieFields 需为对象 { 字段key: 新值 }' });
      }
      const defs = credentialFieldsOf(platform);
      if (defs.length === 0) {
        return res.status(400).json({ error: `${platform} 未定义字段化 Cookie 表单，请改用 cookie 整条提交` });
      }
      const patches: Record<string, string> = {};
      for (const [key, value] of Object.entries(cookieFields as Record<string, unknown>)) {
        const def = defs.find((d) => d.key === key);
        if (!def) return res.status(400).json({ error: `未知 Cookie 字段: ${key}` });
        if (typeof value !== 'string') return res.status(400).json({ error: `Cookie 字段 ${key} 需为字符串` });
        // configOnly 字段（如 QOJ 的浏览器 UA）不进 Cookie 头，单独存 ua.<platform>。
        // 浏览器 UA 属浏览器级凭据（cf_clearance 与签发浏览器绑定），账号级保存同样写平台级，
        // 供该平台所有账号（含未单独配置的）继承。
        if (def.configOnly) {
          if (value.trim() === '') remove.run(`ua.${platform}`);
          else upsert.run(`ua.${platform}`, value.trim());
          continue;
        }
        patches[key] = value;
      }
      if (rawHandle) {
        const slots = readAccountCreds(db, platform);
        const stored = slots[rawHandle]?.cookie ?? '';
        const merged = mergeCookieFields(stored, cookieOnlyFields(platform), patches);
        if (merged === '') delete slots[rawHandle];
        else slots[rawHandle] = { cookie: merged };
        writeAccountCreds(db, platform, slots);
        // 影子值镜像：题库爬取 / 洛谷·计蒜客赛事参与 / QOJ 榜单等非账号功能仍读
        // cookie.<platform>，保存任一账号凭据时顺手刷新，让它们始终有「任一有效登录」可用。
        // 同时落「已迁移」台账：这是新代码写的影子值，日后启动迁移不得再把它播种给
        // 其它还没配 Cookie 的账号（否则 B 重启后会静默继承 A 的登录态）。
        if (merged !== '') {
          upsert.run(`cookie.${platform}`, merged);
          markPlatformCookieMigrated(db, platform);
        }
      } else {
        const merged = mergeCookieFields(readCookie(), cookieOnlyFields(platform), patches);
        if (merged === '') remove.run(`cookie.${platform}`);
        else {
          upsert.run(`cookie.${platform}`, merged);
          markPlatformCookieMigrated(db, platform);
        }
      }
    }

    if (typeof cookie === 'string') {
      if (cookie === '') remove.run(`cookie.${platform}`);
      else {
        upsert.run(`cookie.${platform}`, cookie);
        markPlatformCookieMigrated(db, platform);
      }
    }
    if (typeof csrf === 'string') {
      if (csrf === '') remove.run(`csrf.${platform}`);
      else upsert.run(`csrf.${platform}`, csrf);
    }
    // 回传合并后的字段构成（只含 Cookie 名与 UA 是否已配，不回传值），便于前端/用户确认。
    // 注意：必须从**实际保存的头**里提取名字，而不是只看字段定义——QOJ 的 raw「完整 Cookie」
    // 一项就携带 cf_clearance 与 UOJSESSID 等多个名字，只看定义会漏报（表现为界面提示缺项）。
    const saved = rawHandle ? readAccountCreds(db, platform)[rawHandle]?.cookie ?? '' : readCookie();
    const fields = [...saved.matchAll(/(?:^|;)\s*([A-Za-z0-9_.-]+)=/g)].map((m) => m[1]);
    const uaKey = userAgentFieldOf(platform);
    res.json({
      ok: true,
      fields,
      configured: saved !== '',
      ...(rawHandle ? { handle: rawHandle } : {}),
      ...(uaKey && !rawHandle ? { hasUa: Boolean(readSetting(`ua.${platform}`)) } : {}),
    });
  });

  // POST /api/settings/cookies/reveal  body: { platform, handle?, fieldKey }
  // 点眼睛按需取回**单个字段**的原文：平时原文不下发前端（GET 只回逐对打码版），
  // 仅当用户显式要求显示某字段时才返回它的裸值，缩小原文暴露面。
  // handle 缺省 = 平台级（cookie.<platform> / ua.<platform>）；带 handle = 该账号自己槽位里的
  // 字段——槽位没存过的字段返回空串（回退平台级的值不属于这个账号，不借此下发）。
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
      // configOnly（QOJ 浏览器 UA）属浏览器属性、全部账号共用：账号卡片里点眼睛同样返回共享值
      const value = def.configOnly
        ? readSetting(`ua.${platform}`) ?? ''
        : cookieFieldValue(readAccountCreds(db, platform, readSetting)[rawHandle]?.cookie ?? '', def.cookieName);
      return res.json({ value });
    }
    const value = def.configOnly ? readSetting(`ua.${platform}`) ?? '' : cookieFieldValue(readSetting(`cookie.${platform}`) ?? '', def.cookieName);
    res.json({ value });
  });

  // POST /api/settings/cookies/check  body: { platform, handle?, cookie?, csrf? }
  // 检测 Cookie 登录态；cookie 缺省时检测已保存的（适配器需实现 checkAuth，否则提示不支持）。
  // 带 handle：检测「该账号的生效凭据」（账号自己的 Cookie 逐字段回退平台级，与同步同一口径），
  // 并把该 handle 传给 checkAuth（如 QOJ 需按目标账号的记录页验证登录态）。
  r.post('/cookies/check', asyncHandler(async (req, res) => {
    const { platform, cookie, csrf, handle } = req.body ?? {};
    if (!isPlatform(platform)) {
      return res.status(400).json({ error: `platform 非法: ${String(platform)}` });
    }
    const adapter = getAdapter(platform);
    if (!adapter?.checkAuth) {
      return res.json({ ok: false, message: '该平台无需登录或暂不支持检测' });
    }
    // 账号级检测优先用账号名；请求体显式带的 cookie（先填后测）仍最优先
    const checkHandle = typeof handle === 'string' ? handle.trim() : '';
    // 本路由只读不写：一次快照供下面 cookie/csrf/ua 与账号凭据共用
    const read = snapshotLookup(readSettingsSnapshot(db));
    const cookieVal =
      typeof cookie === 'string' && cookie.trim()
        ? cookie.trim()
        : checkHandle
          ? effectiveCredentials(db, platform, checkHandle, read).cookie
          : read(`cookie.${platform}`);
    if (!cookieVal) {
      return res.json({
        ok: false,
        message: checkHandle
          ? `账号 ${checkHandle} 尚未保存自己的 Cookie（平台级也未配置），请在该账号的「凭据」里填写并保存`
          : '尚未填写 Cookie，请先填写并保存',
      });
    }
    const csrfVal =
      typeof csrf === 'string' && csrf.trim() ? csrf.trim() : read(`csrf.${platform}`);
    // 检测应与同步走同一数据页：带上目标账号的 handle（缺省取首个已绑定账号）
    const account = checkHandle
      ? { handle: checkHandle }
      : (
          db
            .prepare('SELECT handle FROM platform_accounts WHERE user_id = ? AND platform = ?')
            .get(DEFAULT_USER_ID, platform) as { handle: string } | undefined
        );
    // 复刻浏览器 UA（QOJ 等 cf_clearance 绑定 UA 的平台需要）：与同步层同一来源
    const uaVal = read(`ua.${platform}`);
    const result = await adapter.checkAuth({
      cookie: cookieVal,
      ...(csrfVal ? { csrf: csrfVal } : {}),
      ...(account ? { handle: account.handle } : {}),
      ...(uaVal ? { ua: uaVal } : {}),
    });
    res.json(result);
  }));

  // POST /api/settings/cookies/identify  body: { platform, cookie?, csrf? }
  //
  // 「我刚才登录的是哪个账号？」——由登录凭据反查 handle（适配器 identify 能力）。
  // 与 /cookies/check 的分工：check 回答「这份凭据还能用吗」，identify 回答「它属于谁」。
  // 存在理由：部分平台的账号名是一串用户抄不对的 id（PTA 是 19 位数字 userId，
  // 填昵称站点直接 400）。用户完成登录后本可以不查文档就绑定账号：登录 → 识别 → 落库。
  //
  // cookie 缺省时读**平台级影子值**（cookie.<platform>）：桌面壳在没有已绑定账号时
  // 抓到的凭据正是写进这里（账号槽位只对已绑定账号开放）。
  // 本路由**只读**：识别结果交给调用方决定是「绑定新账号」还是「回填输入框」，
  // 不在服务端隐式建账号——静默建账号会让用户不清楚自己多了一个要同步的账号。
  r.post('/cookies/identify', asyncHandler(async (req, res) => {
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
      typeof cookie === 'string' && cookie.trim() ? cookie.trim() : read(`cookie.${platform}`) ?? '';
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
    // 顺手告诉调用方这个账号是否已绑定：前端据此决定「直接保存」还是「提示已存在」，
    // 桌面壳据此决定登录后要不要再调 /accounts（幂等，但省一次请求也省一次日志噪音）
    const bound =
      result.ok && result.handle
        ? Boolean(
            db
              .prepare('SELECT 1 AS ok FROM platform_accounts WHERE user_id = ? AND platform = ? AND handle = ?')
              .get(DEFAULT_USER_ID, platform, result.handle),
          )
        : false;
    res.json({ ...result, ...(result.ok ? { bound } : {}) });
  }));

  // POST /api/settings/ai
  // body: { enabled?, timeoutMs?, maxTokens?, contextWindow?, searchEngine?, searchApiKey?,
  //         providers?: [{ id, name, baseURL, model, apiKey? }], activeProviderId?,
  //         searchProviders?: { order: SearchEngineId[], keys?: Record<SearchEngineId, string | string[]> } }
  // searchProviders：order 是启用顺序；keys 按引擎合并，缺省保留、显式空清除，移出 order 不删 Key。
  // providers 传了就整表覆盖保存（多提供商，空数组 = 400 而非半保存）；其中 apiKey 字段
  // **缺省 = 保持该 id 已存密钥**、空串/非空 = 清空/覆盖（与旧版单密钥「留空保持不变」同款
  // 语义——前端不回传密钥原文，未改动的密钥必须靠缺省语义保住，否则每次保存都会抹掉已有密钥）。
  // activeProviderId 缺省 = 保持已存活跃项（不重置为首项）。
  // searchApiKey 与密钥框同款语义：**空串/空白 = 保持已存值**。设置页的搜索密钥框是
  // 「密码框留空 = 不修改」，每次保存都会原样带上空串，服务端若当成显式清空就会把用户
  // 已配置的联网搜索密钥静默抹掉（界面还写着「留空保持不变」）。要清空请传非空白值后的
  // 显式覆盖，或直接改库——当前没有任何 UI 需要「清空」这个动作。
  // 旧版单提供商的顶层 baseURL/apiKey/model 字段不再接受：读取侧只认 ai.providers
  // （无则自动从遗留键迁移，见 readAiProviders），写入侧沿用只会造成两套存储口径漂移。
  r.post('/ai', (req, res) => {
    const b = req.body ?? {};
    let providerDrafts: AiProviderConfig[] | undefined;
    if (Array.isArray(b.providers)) {
      if (b.providers.length === 0) {
        // 显式 400：saveAiProviders 会抛错（→ 500 且同请求的全局项一并丢失），
        // 也避免调用方以为「清空列表」被接受了
        return res.status(400).json({ error: '至少需要保留一个提供商（不想用 AI 可关掉「启用 AI 生成」开关）' });
      }
      const stored = readAiProviders(db, config);
      const drafts: AiProviderConfig[] = [];
      for (const item of b.providers) {
        if (typeof item !== 'object' || item === null) continue;
        const o = item as Record<string, unknown>;
        const id = typeof o.id === 'string' ? o.id.trim() : '';
        const name = typeof o.name === 'string' ? o.name.trim() : '';
        const baseURL = typeof o.baseURL === 'string' ? o.baseURL.trim() : '';
        const model = typeof o.model === 'string' ? o.model.trim() : '';
        // 接入口径：'codex' = 本地 Codex CLI；'chatgpt' = Sign in with ChatGPT（OAuth，
        // 无 apiKey 概念，凭据由服务端持有）；缺省/其余值一律按 chat HTTP。
        // codex 无 baseURL 概念（地址允许为空），地址校验随之放宽
        const codex = o.protocol === 'codex';
        const chatgpt = o.protocol === 'chatgpt';
        if (!id) return res.status(400).json({ error: 'providers[].id 必填' });
        if (!name) return res.status(400).json({ error: `提供商 ${id} 缺少名称` });
        if (!codex && !/^https?:\/\//.test(baseURL)) {
          return res.status(400).json({ error: `提供商「${name}」的 Base URL 需为 http(s) 地址，当前：${baseURL || '（空）'}` });
        }
        const prev = stored.find((p) => p.id === id);
        const apiKey = codex || chatgpt ? '' : typeof o.apiKey === 'string' ? o.apiKey.trim() : (prev?.apiKey ?? '');
        // 网络代理（keyless 类使用，OpenAI 按出口 IP 封锁）：显式传值（含空串）= 覆盖/清除，
        // 缺省 = 保持已存（与 apiKey 同款「留空保持不变」语义，前端只对 keyless 类回传该字段）
        const proxyInput = typeof o.proxy === 'string' ? o.proxy.trim() : undefined;
        if (proxyInput && !/^https?:\/\//.test(proxyInput)) {
          return res.status(400).json({
            error: `提供商「${name}」的网络代理需为 http(s) 地址（如 http://127.0.0.1:7890），当前：${proxyInput}`,
          });
        }
        const proxy = proxyInput !== undefined ? proxyInput : (prev?.proxy ?? '');
        // 输出/上下文档位透传（正数才收，见 sanitizeProviders）；字段缺省 = 保持已存值，
        // 显式 null/0 = 清除该覆盖（回退全局默认）
        const mt = o.maxTokens === undefined ? prev?.maxTokens : Number(o.maxTokens);
        const cw = o.contextWindow === undefined ? prev?.contextWindow : Number(o.contextWindow);
        // 模型目录：客户端整表覆盖语义（目录无秘密，总是全量发送）；非数组 = 保持已存目录
        const models = Array.isArray(o.models) ? o.models : prev?.models;
        drafts.push({
          id,
          name,
          baseURL: codex ? '' : baseURL,
          model,
          apiKey,
          ...(proxy ? { proxy } : {}),
          ...(mt !== undefined && Number.isFinite(mt) && mt > 0 ? { maxTokens: mt } : {}),
          ...(cw !== undefined && Number.isFinite(cw) && cw > 0 ? { contextWindow: cw } : {}),
          ...(models !== undefined ? { models } : {}),
          ...(codex ? { protocol: 'codex' as const } : chatgpt ? { protocol: 'chatgpt' as const } : {}),
        });
      }
      /**
       * 守卫必须复查**净化后**的 drafts：上面的循环会把非对象条目（`[null]`、`[5,"x"]`）
       * continue 掉，只检查原始 b.providers.length 会让这类输入绕过空数组守卫、直达
       * saveAiProviders 抛错 → 500，而且同一请求里的全局 AI 设置（下面的 saveAiConfig）
       * 根本不会执行，用户的「启用/超时」等修改一并丢失。与 :464 同一口径回 400。
       */
      if (drafts.length === 0) {
        return res.status(400).json({ error: '至少需要保留一个有效的提供商（每条需含 id/name；HTTP 提供商还需 http(s) Base URL）' });
      }
      providerDrafts = drafts;
    }
    let searchDraft: SearchProvidersConfig | undefined;
    if (b.searchProviders !== undefined) {
      const payload = b.searchProviders;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
        !Array.isArray(payload.order) || !payload.order.every(isSearchEngineId)) {
        return res.status(400).json({ error: 'searchProviders.order 需为已知搜索引擎 id 数组' });
      }
      const keysPatch: SearchProvidersConfig['keys'] = {};
      if (payload.keys !== undefined) {
        if (!payload.keys || typeof payload.keys !== 'object' || Array.isArray(payload.keys)) {
          return res.status(400).json({ error: 'searchProviders.keys 需为按引擎存放密钥的对象' });
        }
        for (const [engine, input] of Object.entries(payload.keys)) {
          if (!isSearchEngineId(engine)) {
            return res.status(400).json({ error: `未知搜索引擎: ${engine}` });
          }
          if (typeof input !== 'string' && !(Array.isArray(input) && input.every((k) => typeof k === 'string'))) {
            return res.status(400).json({ error: `搜索引擎 ${engine} 的 Key 需为字符串或字符串数组` });
          }
          keysPatch[engine] = normalizeEngineKeys(input);
        }
      }
      searchDraft = {
        order: [...new Set<SearchProvidersConfig['order'][number]>(payload.order)],
        keys: { ...readSearchProvidersConfig(db, config)?.keys, ...keysPatch },
      };
    }
    // 所有输入先校验，避免非法搜索配置导致同请求的模型提供商被半保存。
    if (providerDrafts) {
      saveAiProviders(db, providerDrafts, typeof b.activeProviderId === 'string' ? b.activeProviderId.trim() : undefined);
    }
    if (searchDraft) saveSearchProvidersConfig(db, searchDraft);
    saveAiConfig(db, config, {
      enabled: typeof b.enabled === 'boolean' ? b.enabled : undefined,
      ...(typeof b.timeoutMs === 'number' && b.timeoutMs > 0 ? { timeoutMs: b.timeoutMs } : {}),
      ...(typeof b.maxTokens === 'number' && b.maxTokens > 0 ? { maxTokens: b.maxTokens } : {}),
      ...(typeof b.contextWindow === 'number' && b.contextWindow > 0 ? { contextWindow: b.contextWindow } : {}),
      ...(b.searchEngine === 'tavily' || b.searchEngine === 'brave' ? { searchEngine: b.searchEngine } : {}),
      // 空串/空白 = 保持已存搜索密钥（密码框「留空保持不变」语义，见路由头注）
      ...(typeof b.searchApiKey === 'string' && b.searchApiKey.trim() !== '' ? { searchApiKey: b.searchApiKey } : {}),
    });
    // 与 GET 一致：保存后的响应同样不回传秘密原文，只回传打码版。
    res.json(aiSettingsView(db, config).ai);
  });

  // POST /api/settings/ai/providers/active  body: { id, model? }
  // 一键切换当前使用的提供商，可顺带指定该提供商下要用的模型（model 缺省/空白 = 模型不动）。
  // 只写活跃项与 model 字段：AI 请求按活跃提供商实时解析（见 aiConfigFromDb），所以设置页
  // 「当前使用」下拉靠它做到选完即生效，不必整表保存、也不会碰到任何密钥。
  r.post('/ai/providers/active', (req, res) => {
    const body = (req.body ?? {}) as { id?: unknown; model?: unknown };
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    const providers = readAiProviders(db, config);
    const target = providers.find((p) => p.id === id);
    if (!target) {
      return res.status(404).json({ error: `提供商不存在: ${id || '（空）'}` });
    }
    const nextModel = (typeof body.model === 'string' ? body.model.trim() : '') || target.model;
    if (nextModel === target.model) {
      db.prepare(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ).run('ai.activeProvider', id);
    } else {
      // 走 saveAiProviders 改写整表：活跃 id 一并显式传入，避免依赖「保持已存」的缺省分支
      saveAiProviders(db, providers.map((p) => (p.id === id ? { ...p, model: nextModel } : p)), id);
    }
    res.json({ ok: true, activeProviderId: id, model: nextModel });
  });

  // POST /api/settings/ai/reveal  body: { providerId } | { target: 'searchApiKey' } | { target: 'searchProviderKeys', engine }
  // 点眼睛按需取回**单个**密钥原文（与 /cookies/reveal 同款口径：GET 只回打码版，只有用户
  // 显式要求看某一项时才下发裸值，缩小原文暴露面）。
  // 提供商密钥取该提供商已存的原文——环境变量 AI_API_KEY 从不落库，取不到就回空串，
  // 前端据此提示，避免把 env 密钥填进输入框、随下一次保存写进 settings。
  // 搜索密钥取运行时生效值（env / config.json / DB 任一来源），与界面「已配置 xxx」同一口径。
  r.post('/ai/reveal', (req, res) => {
    const body = (req.body ?? {}) as { providerId?: unknown; target?: unknown; engine?: unknown };
    if (body.target === 'searchProviderKeys') {
      if (!isSearchEngineId(body.engine)) {
        return res.status(400).json({ error: 'engine 需为已知搜索引擎 id' });
      }
      return res.json({ value: (readSearchProvidersConfig(db, config)?.keys[body.engine] ?? []).join('\n') });
    }
    if (body.target === 'searchApiKey') {
      return res.json({ value: aiConfigFromDb(db, config).searchApiKey ?? '' });
    }
    const id = typeof body.providerId === 'string' ? body.providerId.trim() : '';
    const provider = readAiProviders(db, config).find((p) => p.id === id);
    if (!provider) {
      return res.status(404).json({ error: `提供商不存在: ${id || '（空）'}` });
    }
    res.json({ value: provider.apiKey });
  });

  // POST /api/settings/ai/test  body: { providerId?, baseURL?, apiKey?, model? }
  // 连接测试：body 值优先（支持先测后存），缺省回退已保存配置（providerId 指向已存提供商时
  // 以该提供商为基底，见 effectiveAiConfig）。首选免费快速的 GET /models；
  // 部分兼容网关不实现该端点 → 退化用 1 token 的 chat/completions 真实验证。
  r.post('/ai/test', asyncHandler(async (req, res) => {
    const { cfg, blockedSavedKeyReuse } = effectiveAiConfig(db, config, req.body ?? {});
    if (blockedSavedKeyReuse) {
      return res.json({
        ok: false,
        message:
          '安全限制：测试地址与已保存的地址不同源，不会复用已保存的 API Key。请填入该地址对应的 Key，或先保存配置再测试。',
      });
    }
    // 本地 Codex：不走 HTTP，测试 = codex --version → login status → 最小 codex exec 实测
    if (cfg.protocol === 'codex') {
      return res.json(await codexProviderTest());
    }
    // ChatGPT 登录：凭据在 settings（全局单例），测试 = 用当前凭据真实调一次最小 Responses 请求
    if (cfg.protocol === 'chatgpt') {
      if (!cfg.chatgpt?.accessToken) {
        return res.json({ ok: false, message: '尚未登录 ChatGPT：请先在设置页完成登录' });
      }
      const started = Date.now();
      try {
        await chatgptChat(
          cfg,
          [
            { role: 'system', content: '这是一次连通性测试。只输出两个字：正常' },
            { role: 'user', content: 'ping' },
          ],
          { signal: AbortSignal.timeout(60_000) },
          { proxyUrl: cfg.proxy },
        );
        return res.json({ ok: true, message: `连接成功（${Date.now() - started}ms，经 Responses API 实测）` });
      } catch (e) {
        return res.json({ ok: false, message: `连接失败：${(e as Error).message}` });
      }
    }
    if (!/^https?:\/\//.test(cfg.baseURL)) {
      return res.json({ ok: false, message: `Base URL 需为 http(s) 地址，当前：${cfg.baseURL || '（空）'}` });
    }
    const started = Date.now();
    let models: string[] = [];
    try {
      models = (await fetchModelCatalog(cfg.baseURL, cfg.apiKey)).ids;
    } catch {
      // /models 失败不代表连不上（部分网关不提供该列表）：退回 chat/completions 实测
      try {
        await probeChat(cfg);
        const ms = Date.now() - started;
        return res.json({
          ok: true,
          message: `连接成功（${ms}ms，经 chat/completions 验证；该服务未提供 /models 列表）`,
          models: [],
        });
      } catch (chatErr) {
        return res.json({ ok: false, message: `连接失败：${(chatErr as Error).message}` });
      }
    }
    const ms = Date.now() - started;
    const modelNote = cfg.model
      ? models.includes(cfg.model)
        ? `；模型 ${cfg.model} 在可用列表中 ✓`
        : `；⚠ 模型 ${cfg.model} 不在列表中（部分网关列表不全，以实际调用为准）`
      : '';
    return res.json({
      ok: true,
      message: `连接成功（${ms}ms，/models 返回 ${models.length} 个模型）${modelNote}`,
      models,
    });
  }));

  // POST /api/settings/ai/models  body: { providerId?, baseURL?, apiKey? }
  // 一键获取可用模型列表（OpenAI GET /models，兼容 data[].id / models[].name 等变体）
  r.post('/ai/models', asyncHandler(async (req, res) => {
    const { cfg, blockedSavedKeyReuse } = effectiveAiConfig(db, config, req.body ?? {});
    if (blockedSavedKeyReuse) {
      return res.status(403).json({
        error: '安全限制：目标地址与已保存的地址不同源，不会复用已保存的 API Key。请一并传入该地址对应的 apiKey。',
      });
    }
    // 本地 Codex：没有 HTTP /models 目录，模型跟随 codex 自身配置（界面也隐藏该按钮）
    if (cfg.protocol === 'codex') {
      return res.json({ models: [] });
    }
    // ChatGPT 登录：套餐模型目录来自官方 /v1/models（Bearer access_token）
    if (cfg.protocol === 'chatgpt') {
      if (!cfg.chatgpt?.accessToken) {
        return res.status(400).json({ error: '尚未登录 ChatGPT：请先在设置页完成登录' });
      }
      try {
        const models = await listChatgptPlanModels(cfg.chatgpt.accessToken, undefined, cfg.proxy);
        res.json({ models });
      } catch (e) {
        sendRouteError(res, 502, e, '获取 ChatGPT 套餐模型失败');
      }
      return;
    }
    if (!/^https?:\/\//.test(cfg.baseURL)) {
      return res.status(400).json({ error: `Base URL 需为 http(s) 地址，当前：${cfg.baseURL || '（空）'}` });
    }
    try {
      const { ids, caps } = await fetchModelCatalog(cfg.baseURL, cfg.apiKey);
      // caps 仅在网关确实返回了参数档位时下发（旧断言/旧客户端按 { models } 口径兼容）
      res.json({ models: ids, ...(Object.keys(caps).length > 0 ? { caps } : {}) });
    } catch (e) {
      // 上游网关的错误文案（401 / 404）用户可操作；引擎细节只进日志
      sendRouteError(res, 502, e, '获取模型列表失败');
    }
  }));

  // POST /api/settings/ai/chatgpt/login  body: { providerId?, proxy? }
  // 发起 Sign in with ChatGPT（官方开源接入流程）：服务端起 127.0.0.1 回环回调服务器 +
  // PKCE，返回授权 URL 由前端用系统浏览器打开；凭据在回调完成 code 交换后加密落库。
  // providerId 指向已存的 ChatGPT 提供商时，登录成功后把套餐模型写入其模型目录并选首个模型。
  // proxy = 未保存的草稿代理（先填代理后登录，不必先保存）；缺省用已存 ChatGPT 提供商的代理。
  r.post('/ai/chatgpt/login', asyncHandler(async (req, res) => {
    const b = req.body ?? {};
    const providerId = typeof b.providerId === 'string' ? b.providerId.trim() : '';
    const providers = readAiProviders(db, config);
    const target = providerId ? providers.find((p) => p.id === providerId) : undefined;
    if (providerId && !target) {
      return res.status(404).json({ error: `提供商不存在: ${providerId}` });
    }
    // 代理优先级：请求体草稿值 → ChatGPT 提供商已存值（providerId 指向的优先，否则取首个）
    const proxyBody = typeof b.proxy === 'string' ? b.proxy.trim() : '';
    if (proxyBody && !/^https?:\/\//.test(proxyBody)) {
      return res.status(400).json({
        error: `网络代理需为 http(s) 地址（如 http://127.0.0.1:7890），当前：${proxyBody}`,
      });
    }
    const proxyUrl = proxyBody || target?.proxy || providers.find((p) => isChatgptProtocol(p.protocol))?.proxy;
    let started: { loginId: string; authorizeUrl: string };
    try {
      started = await startChatgptLogin({
        appName: 'ICPC Workbench',
        hostId: ensureChatgptHostId(db),
        proxyUrl,
        onSuccess: async (cred, models) => {
          saveChatgptCredential(db, config, cred);
          if (!providerId) return;
          const current = readAiProviders(db, config);
          const stored = current.find((p) => p.id === providerId);
          if (!stored) return;
          // 套餐模型写入目录（带参数档位智能填写），当前模型留空时选首个
          const catalog = models.slice(0, AI_PROVIDER_MODELS_MAX).map((slug) => ({
            id: slug,
            ...(guessModelCaps(slug) ?? {}),
          }));
          // 以登录完成时刻的最新列表为基底（请求开始时读的 providers 可能已被用户改过）
          const next = current.map((p) =>
            p.id === providerId
              ? { ...p, model: p.model.trim() || models[0] || p.model, models: catalog }
              : p,
          );
          saveAiProviders(db, next, activeProviderIdOf(db, next));
        },
      });
    } catch (e) {
      // 发起失败（地区封锁预检/端口分配等）：把可读原因直接给前端，避免 500 掩盖指引文案
      return res.status(502).json({ error: (e as Error).message });
    }
    res.json(started);
  }));

  // GET /api/settings/ai/chatgpt/login/poll?loginId=…
  // 轮询一次登录会话状态（前端 1.5s 间隔；ok 时带 email，failed 时带可读原因）。
  r.get('/ai/chatgpt/login/poll', (req, res) => {
    const loginId = String(req.query.loginId ?? '').trim();
    if (!loginId) {
      return res.status(400).json({ error: 'loginId 必填' });
    }
    res.json(pollChatgptLogin(loginId));
  });

  // POST /api/settings/ai/chatgpt/logout
  // 退出登录：向官方撤销端点注销 refresh_token（best-effort），并清除本地凭据。
  r.post('/ai/chatgpt/logout', asyncHandler(async (req, res) => {
    const cred = readChatgptCredential(db, config);
    if (cred) {
      try {
        // 撤销请求同样走代理（撤销端点在 auth.openai.com）；拿不到已存代理就直连，失败不阻断本地清理
        await revokeChatgptCredential(
          cred,
          readAiProviders(db, config).find((p) => isChatgptProtocol(p.protocol))?.proxy,
        );
      } catch {
        // 撤销失败（网络/已失效）不阻断本地清理：凭据已不可信
      }
      clearChatgptCredential(db, config);
    }
    res.json({ ok: true });
  }));

  // GET /api/settings/ai/chatgpt/status
  // 登录状态（前端卡片标签用）：只回传邮箱与过期时间，不回传任何 token。
  r.get('/ai/chatgpt/status', (req, res) => {
    const cred = readChatgptCredential(db, config);
    res.json({
      loggedIn: Boolean(cred?.accessToken),
      ...(cred?.email ? { email: cred.email } : {}),
      ...(cred ? { expiresAt: cred.expiresAt } : {}),
    });
  });

  // POST /api/settings/accounts  body: { platform, handle }
  // 多账号（v0.8）：同一平台可绑定多个账号，各账号提交按 submissions.account 隔离共存。
  // 新绑定不重置 last_sync_at、不清空任何数据（重复绑定同 handle 仅重新启用，保留增量起点）。
  r.post('/accounts', (req, res) => {
    const { platform, handle } = req.body ?? {};
    if (!isPlatform(platform)) {
      return res.status(400).json({ error: `platform 非法: ${String(platform)}` });
    }
    if (typeof handle !== 'string' || handle.trim() === '') {
      return res.status(400).json({ error: 'handle 必填' });
    }
    let normalized: string;
    try { normalized = normalizedAccount(platform, handle); } catch (e) { return res.status(400).json({ error: (e as Error).message }); }
    const r = db
      .prepare(
        `INSERT INTO platform_accounts (user_id, platform, handle, enabled)
         VALUES (?, ?, ?, 1)
         ON CONFLICT(user_id, platform, handle) DO UPDATE SET enabled = 1`,
      )
      .run(DEFAULT_USER_ID, platform, normalized);
    res.json({ ok: true, id: Number(r.lastInsertRowid) });
  });

  // POST /api/settings/accounts/rename  body: { platform, handle, newHandle }
  // 修改已绑定账号的名称（设置页账号小卡片「保存」路径）：填错 handle 的补救办法，
  // 避免删号重绑连带删提交记录。账号行、该账号全部提交记录的归属在同一事务内迁移，
  // 账号级凭据槽位（accountCreds）随之改名；last_sync_at 保留（增量起点不变）。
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
    try { to = normalizedAccount(platform, newHandle); } catch (e) { return res.status(400).json({ error: (e as Error).message }); }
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
      db.prepare('UPDATE platform_accounts SET handle = ? WHERE user_id = ? AND platform = ? AND handle = ?')
        .run(to, DEFAULT_USER_ID, platform, from);
      db.prepare('UPDATE submissions SET account = ? WHERE user_id = ? AND platform = ? AND account = ?')
        .run(to, DEFAULT_USER_ID, platform, from);
      /**
       * 参赛记录两表也按 account 归属（主键含 account），必须一起迁移：
       * 漏掉会让新 handle 在 participation_sync 里没有行 → 被判为「从未同步」→ 触发该账号
       * 参赛记录的全量重拉，同时旧 handle 的行永久残留成幽灵数据。
       *
       * 先删目标 handle 的既有行再 UPDATE：改名不要求目标 handle 在绑定表里不存在（上面已查过），
       * 但 participated_contests 可能残留过同名旧账号的行，直接 UPDATE 会撞主键
       * (user_id, platform, account, contest_id) 让整个改名事务失败。
       */
      db.prepare('DELETE FROM participated_contests WHERE user_id = ? AND platform = ? AND account = ?')
        .run(DEFAULT_USER_ID, platform, to);
      db.prepare('DELETE FROM participation_sync WHERE user_id = ? AND platform = ? AND account = ?')
        .run(DEFAULT_USER_ID, platform, to);
      db.prepare('UPDATE participated_contests SET account = ? WHERE user_id = ? AND platform = ? AND account = ?')
        .run(to, DEFAULT_USER_ID, platform, from);
      db.prepare('UPDATE participation_sync SET account = ? WHERE user_id = ? AND platform = ? AND account = ?')
        .run(to, DEFAULT_USER_ID, platform, from);
      /**
       * 同步历史（sync_runs.handle）也以「平台 + handle」归属，改名必须一起搬：
       * 漏掉时新 handle 在同步中心「上次同步结果」里一条记录都没有（看起来从未同步过），
       * 而旧 handle 的每一条历史都会残留成幽灵行——在历史抽屉里点「重试」会去同步一个
       * 已不存在的账号。历史行是审计数据：只换归属，imported/skipped/truncated 等原样保留。
       */
      db.prepare('UPDATE sync_runs SET handle = ? WHERE user_id = ? AND platform = ? AND handle = ?')
        .run(to, DEFAULT_USER_ID, platform, from);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      return sendRouteError(res, 500, e, '改名失败');
    }
    // 账号级凭据槽位随账号改名迁移（放在事务外：迁移失败不回滚改名，读侧有回退兜底）
    const slots = readAccountCreds(db, platform);
    if (slots[from]) {
      slots[to] = slots[from]!;
      delete slots[from];
      writeAccountCreds(db, platform, slots);
    }
    res.json({ ok: true, handle: to });
  });

  // POST /api/settings/accounts/enabled  body: { platform, handle, enabled }
  // 单账号启停：停用后不参与「一键同步」与该平台的手动同步，历史数据保留。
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

  // POST /api/settings/accounts/remove  body: { platform, handle }
  // 删除账号：移除绑定关系并**连带删除该账号的全部提交记录**（其他账号与手动导入不受影响）。
  // 删除前自动创建「pre-account-delete」恢复点——误删可通过 设置 → 数据管理 → 备份与恢复 找回；
  // 恢复点创建失败则中止删除（避免在安全网缺失时执行不可逆操作）。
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
      // 备份落盘失败多与磁盘/权限相关（消息带绝对路径），客户端只看固定指引
      return sendRouteError(res, 500, e, '删除前创建恢复点失败（已取消删除，请检查磁盘空间后重试）');
    }

    const count = db
      .prepare('SELECT COUNT(*) AS c FROM submissions WHERE user_id = ? AND platform = ? AND account = ?')
      .get(DEFAULT_USER_ID, platform, trimmed) as { c: number };
    try {
      db.exec('BEGIN');
      db.prepare('DELETE FROM platform_accounts WHERE user_id = ? AND platform = ? AND handle = ?')
        .run(DEFAULT_USER_ID, platform, trimmed);
      db.prepare('DELETE FROM submissions WHERE user_id = ? AND platform = ? AND account = ?')
        .run(DEFAULT_USER_ID, platform, trimmed);
      /**
       * 参赛记录两表同样按 account 归属，删号必须一并清掉：否则已删除账号的参赛历史
       * （participated_contests）与增量游标（participation_sync）会永久残留成孤儿行。
       * 这些行不会显示在界面上（读取由绑定表 + submissions 驱动），属数据卫生问题，
       * 但既然「删除账号」承诺清掉该账号数据，就不该留下无主的参赛记录。
       */
      db.prepare('DELETE FROM participated_contests WHERE user_id = ? AND platform = ? AND account = ?')
        .run(DEFAULT_USER_ID, platform, trimmed);
      db.prepare('DELETE FROM participation_sync WHERE user_id = ? AND platform = ? AND account = ?')
        .run(DEFAULT_USER_ID, platform, trimmed);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      return sendRouteError(res, 500, e, '删除失败');
    }
    // 联动清理该账号的凭据槽位（放在事务外：槽位清理失败不影响已成功的删除，读侧有回退兜底）
    removeAccountCreds(db, platform, trimmed);
    res.json({ ok: true, deletedSubmissions: count.c, backupFile: backup.file });
  });

  /**
   * GET /api/settings/platforms → 各平台的启用状态（轻量，供各页决定「哪些平台出现在入口里」）。
   *
   * 与 GET / 的区别：这里只回启用状态与「是否已有数据」，不读 AI 配置 / Cookie / 账号凭据，
   * 题目、题库、赛事等页面挂载时各拉一次即可，代价很小。
   * `hasData`：库里已有该平台的提交记录。停用平台的数据**保留**，
   * 前端据此在筛选类入口里继续保留「有数据的平台」（否则停用后旧数据无从查看）。
   */
  r.get('/platforms', (_req, res) => {
    const read = snapshotLookup(readSettingsSnapshot(db));
    const withData = new Set(
      (db
        .prepare('SELECT DISTINCT platform FROM submissions WHERE user_id = ?')
        .all(DEFAULT_USER_ID) as Array<{ platform: string }>).map((row) => row.platform),
    );
    // 平台描述整体下发（名称 / 颜色 / 元信息 / 转发字面量 / 是否有适配器）：
    // 主程序与前端都不再有任何打包常量，平台清单只来自已加载的插件。
    const rows = listPlatformDescriptors().map((p) => ({
      ...p,
      enabled: isPlatformEnabled(read, p.id as PlatformId),
      hasData: withData.has(p.id),
      pluginDisabled: false,
    }));
    // 插件被停用：平台条目不在注册表里，但它**还在已安装列表**、数据也还在。
    // 完全从下拉里消失会让人以为「平台没了/数据丢了」，所以按「插件已停用」照实列出：
    // 前端据此只在浏览类入口保留它（新增类入口不出现），并提示去插件页重新启用。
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
        // 转发字面量由插件代码声明（清单里没有）：插件停用时读不到，按 null 下发
        vjudgeOj: null,
        enabled: false,
        hasData: withData.has(spec.meta.id),
        pluginDisabled: true,
      });
    }
    res.json({ platforms: rows });
  });

  /** 写入一个平台的启用状态；停用时同时取消它待执行的后台续拉（否则停用后仍在后台打站点） */
  const writePlatformEnabled = (platform: PlatformId, enabled: boolean): void => {
    db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(platformEnabledKey(platform), String(enabled));
    if (!enabled) cancelAutoContinue(platform);
  };

  /**
   * POST /api/settings/platforms  body: { enabled: PlatformId[] }
   * 一次性设置「启用哪些平台」（不在列表里的全部停用）。设置页的平台多选框用它提交，
   * 避免「改一次勾选发一串请求、中途失败停在半更新状态」。
   */
  r.post('/platforms', (req, res) => {
    const enabled = (req.body ?? {}).enabled;
    if (!Array.isArray(enabled) || enabled.some((p) => !isPlatform(p))) {
      return res.status(400).json({ error: 'enabled 需为由平台 id 构成的数组' });
    }
    const keep = new Set(enabled as PlatformId[]);
    db.exec('BEGIN');
    try {
      // 以运行时清单为准（含插件平台）：停用状态对插件平台同样生效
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

  // POST /api/settings/adapters  body: { platform, enabled }
  r.post('/adapters', (req, res) => {
    const { platform, enabled } = req.body ?? {};
    if (!isPlatform(platform)) {
      return res.status(400).json({ error: `platform 非法: ${String(platform)}` });
    }
    writePlatformEnabled(platform, Boolean(enabled));
    res.json({ ok: true });
  });

  // POST /api/settings/sync  body: { maxSubmissions, autoContinueRounds?, jisuankePracticeSync?, requestIntervalScale? }
  // maxSubmissions：100–1500（MIN/MAX_SYNC_MAX_SUBMISSIONS），单次同步新增上限，防封号。
  // autoContinueRounds：0–50 的**数字**，后台续拉轮数上限（0 = 关闭）；**省略即保留已存值**（前端只改
  // 一项时不会把另一项重置成默认）。jisuankePracticeSync：布尔，计蒜客「同步自由练题提交」开关
  // （落库为 settings['jisuanke.practiceSync'] 的 'true'/'false'；同样省略即保留已存值）。
  // requestIntervalScale：1–5 的**数值**（可带小数，如 1.5），拉取速度全局倍率（1 = 安全下限/最快）；
  // 同样省略即保留已存值。写入后实时下发到节流层（setRequestIntervalScale），无需重启。
  // 各项都先校验后写入：任一非法则整次请求不落库。
  r.post('/sync', (req, res) => {
    const { maxSubmissions, autoContinueRounds, jisuankePracticeSync, requestIntervalScale } =
      req.body ?? {};
    const n = Number(maxSubmissions);
    if (!Number.isInteger(n) || n < MIN_SYNC_MAX_SUBMISSIONS || n > MAX_SYNC_MAX_SUBMISSIONS) {
      return res
        .status(400)
        .json({ error: `maxSubmissions 需为 ${MIN_SYNC_MAX_SUBMISSIONS}–${MAX_SYNC_MAX_SUBMISSIONS} 的整数` });
    }
    let rounds: number | undefined;
    if (autoContinueRounds !== undefined) {
      // 必须严格要求 number 类型，不能用 Number(...) 强转：JSON null（「保持已存值」的自然写法）、
      // ''、false、[] 强转后都是 0，而 0 恰是本字段的合法值（关闭后台续拉）——于是「不传具体值」
      // 会被静默写成 '0' 把续拉关掉。类型不符即 400，已存值原样保留。
      if (
        typeof autoContinueRounds !== 'number' ||
        !Number.isInteger(autoContinueRounds) ||
        autoContinueRounds < MIN_SYNC_AUTO_CONTINUE_ROUNDS ||
        autoContinueRounds > MAX_SYNC_AUTO_CONTINUE_ROUNDS
      ) {
        return res.status(400).json({
          error: `autoContinueRounds 需为 ${MIN_SYNC_AUTO_CONTINUE_ROUNDS}–${MAX_SYNC_AUTO_CONTINUE_ROUNDS} 的整数（0 = 关闭后台续拉；省略该字段则保留已存值）`,
        });
      }
      rounds = autoContinueRounds;
    }
    if (jisuankePracticeSync !== undefined && typeof jisuankePracticeSync !== 'boolean') {
      return res.status(400).json({ error: 'jisuankePracticeSync 需为布尔值' });
    }
    // 倍率同样严格要求 number 类型：null/''/false 强转后是 0，而 0 低于安全下限 1×，
    // 不能让它被静默写成「比安全下限还快」。类型/范围不符即 400，已存值原样保留。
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
      setRequestIntervalScale(scale); // 实时下发到全局节流层，下一次平台请求即按新间隔
    }
    res.json(readSyncSettings(db));
  });

  return r;
}

function isPlatform(p: unknown): p is PlatformId {
  // 运行时注册表（含外置插件平台）：插件装出来的平台在凭据/同步接口上必须同样被接受
  return isKnownPlatform(p);
}

// ---------- AI 配置回传视图（GET / 与 POST /ai 共用） ----------

/** 单个提供商的前端视图：剥离密钥原文，只带打码版供「已配置 xxx」回显。 */
function providerView(p: AiProviderConfig): AiProviderView {
  return {
    id: p.id,
    name: p.name,
    baseURL: p.baseURL,
    model: p.model,
    hasApiKey: Boolean(p.apiKey),
    apiKeyMasked: maskSecret(p.apiKey),
    ...(p.maxTokens !== undefined ? { maxTokens: p.maxTokens } : {}),
    ...(p.contextWindow !== undefined ? { contextWindow: p.contextWindow } : {}),
    // 模型目录无秘密，原样下发（净化口径在 sanitizeProviders 已保证）
    ...(p.models !== undefined ? { models: p.models } : {}),
    ...(p.protocol !== undefined ? { protocol: p.protocol } : {}),
    ...(p.proxy !== undefined ? { proxy: p.proxy } : {}),
  };
}

/**
 * 组装回传给前端的 `ai` 配置块：全局项 + 活跃提供商聚合值 + 打码后的提供商列表。
 * 秘密原文只用于服务端请求上游，绝不回传给 WebView/浏览器。
 * globalMaxTokens/globalContextWindow 是**不含提供商覆盖**的全局兜底档位，供前端
 * 在提供商参数留空时显示「留空 = 跟随全局默认 xxx」。
 * apiKeyFromEnv：环境变量 AI_API_KEY 生效中（它是**全局运行时覆盖**，任何提供商的请求都会
 * 用它）。它不落库，所以提供商卡片自己的 hasApiKey 可能仍是 false —— 前端据此显示
 * 「密钥来自环境变量」而不是红标「未配密钥」，避免把「其实能用」误报成没配。
 */
function aiSettingsView(db: Db, config: AppConfig, read?: SettingLookup): { ai: Record<string, unknown> } {
  const savedAi = aiConfigFromDb(db, config, read);
  const providers = readAiProviders(db, config, read);
  const global = globalAiTuning(db, config, read);
  const search = readSearchProvidersConfig(db, config, read);
  // ChatGPT 登录凭据（含 access/refresh token 原文）绝不随视图下发；只给登录态与脱敏信息
  const chatgptStatus = readChatgptCredential(db, config, read);
  return {
    ai: {
      ...savedAi,
      apiKey: '',
      searchApiKey: '',
      // 运行时渠道含原文密钥，禁止随 savedAi 展开下发；界面仅使用打码视图。
      searchProviders: undefined,
      chatgpt: undefined,
      chatgptLoggedIn: Boolean(chatgptStatus?.accessToken),
      ...(chatgptStatus?.email ? { chatgptEmail: chatgptStatus.email } : {}),
      ...(chatgptStatus ? { chatgptExpiresAt: chatgptStatus.expiresAt } : {}),
      searchOrder: search?.order ?? [],
      searchKeyStats: SEARCH_ENGINE_IDS.flatMap((engine) => {
        const keys = search?.keys[engine] ?? [];
        return keys.length ? [{ engine, keysMasked: keys.map(maskSecret) }] : [];
      }),
      apiKeyMasked: maskSecret(savedAi.apiKey),
      searchApiKeyMasked: maskSecret(savedAi.searchApiKey),
      hasApiKey: Boolean(savedAi.apiKey),
      hasSearchApiKey: Boolean(savedAi.searchApiKey),
      apiKeyFromEnv: Boolean((process.env.AI_API_KEY ?? '').trim()),
      activeProviderId: activeProviderIdOf(db, providers, read),
      providers: providers.map(providerView),
      // 外置 AI 提供商插件（kind=ai-provider）：设置页据此在「添加提供商」里给出预填模板
      // （baseURL / 模型列表）。插件只提供模板，密钥仍存在本应用的 providers 里 ——
      // 插件拿不到用户 Key（见设计文档 §8：接口分开定义，不接管密钥存储）。
      pluginProviders: listPluginAiProviders().map((p) => ({
        id: p.id,
        label: p.label,
        defaultBaseUrl: p.defaultBaseUrl ?? '',
        openAiCompatible: p.openAiCompatible,
        models: p.models ?? [],
      })),
      // 可选的复习排期算法（内置两套 + 插件注册的），设置页的下拉据此渲染
      reviewSchedulers: [
        { id: 'ladder', label: '固定阶梯' },
        { id: 'fsrs', label: 'FSRS' },
        ...listReviewSchedulers().map((s) => ({ id: s.id, label: s.label })),
      ],
      ...(global.maxTokens !== undefined ? { globalMaxTokens: global.maxTokens } : {}),
      ...(global.contextWindow !== undefined ? { globalContextWindow: global.contextWindow } : {}),
    },
  };
}

// ---------- AI 连接测试 / 模型列表 ----------

/** baseURL 的「源」（协议 + 主机 + 端口）；非法 URL 返回 null（一律按「不同源」处理，从严）。 */
function baseUrlOrigin(url: string): string | null {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

/**
 * 组装待测配置：body 值优先（先测后存），缺省回退已保存配置。
 * `providerId` 指向已保存的某个提供商时以该提供商为基底（测试未保存的编辑仍走
 * baseURL/apiKey 覆盖路径）；两者可叠加——提供商提供已存密钥，body 覆盖未保存的
 * Base URL/模型编辑。
 *
 * ⚠ 安全约束：**已保存的 apiKey 只在「测试目标与其来源配置同源」时复用。**
 * 本接口同时接受请求体里的 baseURL 与 providerId；若还无条件回退已保存的 Key，它
 * 就成了「把 Key 送到任意主机」的开关——本机服务零鉴权，恶意网页可借 DNS rebinding
 * 以同源身份打到 /ai/test，用一个不含 apiKey 的请求体换走真实 Key（修复前已实测复现；
 * 多提供商形态下攻击者只要读一次提供商列表就能拿到 providerId，同样成立）。
 * 换源测试请把该地址对应的 Key 一并填入，或先保存配置再测。
 * 返回值里的 blockedSavedKeyReuse 供路由给出可操作提示。
 */
function effectiveAiConfig(
  db: Db,
  config: AppConfig,
  b: { providerId?: unknown; baseURL?: unknown; apiKey?: unknown; model?: unknown; protocol?: unknown; proxy?: unknown },
): { cfg: AiConfig; blockedSavedKeyReuse: boolean } {
  const saved = aiConfigFromDb(db, config);
  let baseURL = saved.baseURL;
  let apiKey = saved.apiKey;
  let model = saved.model;
  let protocol: AiConfig['protocol'] = saved.protocol;
  let proxy: string | undefined;
  let pidMatched = false;
  const pid = typeof b.providerId === 'string' ? b.providerId.trim() : '';
  if (pid) {
    const p = readAiProviders(db, config).find((x) => x.id === pid);
    if (p) {
      pidMatched = true;
      baseURL = p.baseURL;
      apiKey = (process.env.AI_API_KEY ?? p.apiKey).trim();
      model = p.model;
      protocol = isCodexProtocol(p.protocol) ? 'codex' : isChatgptProtocol(p.protocol) ? 'chatgpt' : undefined;
      proxy = p.proxy;
    }
  }
  // 未保存的草稿没有 providerId 可查：前端显式带 protocol 提示（codex/chatgpt 探测不涉及
  // HTTP 密钥复用，无「换源送 Key」风险面，故可信任请求体的口径声明）
  if (!pidMatched && (b.protocol === 'codex' || b.protocol === 'chatgpt')) {
    protocol = b.protocol;
  }
  const pick = (v: unknown, fallback: string): string =>
    typeof v === 'string' && v.trim() !== '' ? v.trim() : fallback;
  const effectiveBaseURL = pick(b.baseURL, baseURL);
  // 代理（keyless 类使用）：请求体草稿值（先测后存）优先，回退已存提供商
  const effectiveProxy = pick(b.proxy, proxy ?? '');
  // 安全：已保存的密钥只在「测试目标与其来源配置同源」时复用；换源只能用请求体显式带来的 Key
  const origin = baseUrlOrigin(effectiveBaseURL);
  const sameOrigin = origin !== null && origin === baseUrlOrigin(baseURL);
  const providedKey = pick(b.apiKey, '');
  // ChatGPT 登录：凭据是全局单例（settings 解密），与 providerId 无关，测试时直接带上
  const chatgpt = protocol === 'chatgpt' ? readChatgptCredential(db, config) ?? undefined : undefined;
  return {
    cfg: {
      enabled: saved.enabled,
      baseURL: effectiveBaseURL,
      apiKey: providedKey !== '' ? providedKey : sameOrigin ? apiKey : '',
      model: pick(b.model, model),
      ...(protocol ? { protocol } : {}),
      ...(effectiveProxy ? { proxy: effectiveProxy } : {}),
      ...(chatgpt ? { chatgpt } : {}),
    },
    blockedSavedKeyReuse: providedKey === '' && !sameOrigin && apiKey !== '',
  };
}

/** baseURL → /models 地址：容忍用户把完整 chat/completions 端点粘进 baseURL（同 provider.chatUrl 惯例） */
function modelsUrl(base: string): string {
  const trimmed = base.replace(/\/+$/, '');
  const root = trimmed.endsWith('/chat/completions')
    ? trimmed.slice(0, -'/chat/completions'.length)
    : trimmed;
  return `${root}/models`;
}

/** /models 目录：模型 id 列表 + 能从响应里读出的真实参数档位（OpenRouter 等网关会带） */
interface ModelCatalog {
  ids: string[];
  /** modelId → { maxTokens?, contextWindow? }；只收录至少带一个数字的条目 */
  caps: Record<string, { maxTokens?: number; contextWindow?: number }>;
}

/** 从 /models 单个条目读参数档位：各网关字段口径不一，逐个兼容（都是可选） */
function capsOfModelEntry(m: Record<string, unknown>): { maxTokens?: number; contextWindow?: number } {
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
  const asRecord = (v: unknown): Record<string, unknown> | undefined =>
    v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;
  // OpenRouter = top_provider.*；DeepSeek 官方 = 条目顶层 context_window/max_output_tokens；
  // 百炼（DashScope）= 嵌在 model_info 里
  const nested = [
    asRecord(m.top_provider) ?? asRecord(m.topProvider),
    asRecord(m.model_info) ?? asRecord(m.modelInfo),
    m,
  ].filter((x): x is Record<string, unknown> => x !== undefined);
  const read = (keys: string[]): number | undefined => {
    for (const o of nested) {
      for (const k of keys) {
        const v = num(o[k]);
        if (v !== undefined) return v;
      }
    }
    return undefined;
  };
  const contextWindow = read(['context_length', 'context_window', 'context']);
  const maxTokens = read(['max_completion_tokens', 'completion_output_tokens', 'max_output_tokens']);
  return {
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
}

/** 拉取并解析模型目录：OpenAI { data: [{ id }] }，兼容 { models: [{ name|id }] } 与纯数组，去重排序 */
async function fetchModelCatalog(baseURL: string, apiKey: string): Promise<ModelCatalog> {
  const res = await fetch(modelsUrl(baseURL), {
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
  }
  const payload: unknown = await res.json().catch(() => {
    throw new Error('响应不是合法 JSON');
  });
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { data?: unknown })?.data)
      ? ((payload as { data: unknown[] }).data)
      : Array.isArray((payload as { models?: unknown })?.models)
        ? ((payload as { models: unknown[] }).models)
        : [];
  const caps: ModelCatalog['caps'] = {};
  const ids = list
    .map((m) => {
      if (typeof m === 'string') return m;
      if (typeof m !== 'object' || m === null) return undefined;
      const entry = m as Record<string, unknown>;
      const id = entry.id ?? entry.name;
      if (typeof id !== 'string' || id.trim() === '') return undefined;
      const modelCaps = capsOfModelEntry(entry);
      if (modelCaps.maxTokens !== undefined || modelCaps.contextWindow !== undefined) {
        caps[id.trim()] = modelCaps;
      }
      return id;
    })
    .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
    .map((id) => id.trim());
  return { ids: [...new Set(ids)].sort((a, b) => a.localeCompare(b)), caps };
}

/** 兜底连通性探测：1 token 的 chat/completions（/models 不可用但对话可用的网关，如部分 one-api 部署） */
async function probeChat(cfg: AiConfig): Promise<void> {
  const res = await fetch(chatUrl(cfg.baseURL), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
    },
    body: JSON.stringify({
      ...(cfg.model ? { model: cfg.model } : {}),
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
  }
}
