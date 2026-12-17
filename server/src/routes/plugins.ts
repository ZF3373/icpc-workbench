/**
 * 外置插件管理 API。
 *
 * | 方法与路径 | 作用 |
 * |---|---|
 * | GET    /api/plugins                 | 已安装插件（含错误、启用状态、平台 id）+ 随应用附带的插件状态 |
 * | GET    /api/plugins/official        | 官方插件列表（离线可用：失败回退磁盘缓存并标 stale） |
 * | POST   /api/plugins/install         | 安装（官方 id / 本地路径 / 第三方链接；非官方必须带用户确认） |
 * | POST   /api/plugins/bundled/restore | 把随应用附带的插件装回来（只补缺失的；不覆盖在用的版本） |
 * | POST   /api/plugins/:id/enable      | 启用 |
 * | POST   /api/plugins/:id/disable     | 停用（数据保留） |
 * | DELETE /api/plugins/:id             | 卸载（数据保留） |
 * | GET    /api/plugins/diagnostics     | 插件运行期诊断（已加载、失败的、AI 提供商、排期算法、站点限速） |
 *
 * 安全边界（见设计文档 §2）：
 * - 官方安装必须验签通过，失败拒绝；
 * - 本地安装必须由用户显式确认（acknowledgeLocal），响应里回传「已明示的风险」；
 * - 第三方链接安装不限定来源，但必须由用户显式确认风险自负（acknowledgeRisk）；
 * - 卸载/停用**只动插件文件与注册，绝不删数据库里的数据**。
 */
import express, { type Request, type Response } from 'express';
import type { Db } from '../db/index.ts';
import { asyncHandler } from '../asyncHandler.ts';
import {
  listInstalledPlugins,
  listLoadedPlugins,
  listPluginAiProviders,
  listReviewSchedulers,
  listFeatureDescriptors,
  loadPlugin,
  unloadPlugin,
  setPluginActive,
  uninstallPlugin,
  installFromLocalPath,
  installFromUrl,
  RISK_CONFIRM_REQUIRED,
  installFromZipBuffer,
  downloadOfficialPlugin,
  findOfficialPlugin,
  fetchOfficialRegistry,
  listBundledPlugins,
  seedBundledPlugins,
} from '../plugins/index.ts';
import { PLUGIN_API_VERSION } from '../../../shared/src/index.ts';
import { compareVersions } from '../version.ts';
import { listPlatformDescriptors } from '../platform/index.ts';
import { listRuntimeHostIntervals } from '../net/hostThrottle.ts';

export function pluginsRoutes(db: Db, opts: { dataDir: string }): express.Router {
  const r = express.Router();
  const { dataDir } = opts;

  /** 已安装插件的对外视图（不含磁盘路径等本机细节） */
  const view = (p: ReturnType<typeof listInstalledPlugins>[number]) => ({
    id: p.id,
    name: p.name,
    version: p.version,
    kind: p.kind,
    apiVersion: p.apiVersion,
    source: p.source,
    signatureKeyId: p.signatureKeyId,
    /** 是否有有效签名（官方安装必然为 true；本地 / 第三方安装可能为 null） */
    signed: p.signatureKeyId !== null,
    enabled: p.enabled,
    installedAt: p.installedAt,
    lastError: p.lastError,
    /** 清单读不出来 = 插件文件损坏，界面据此提示「重新安装」 */
    manifestOk: p.manifest !== null,
    /** 该插件提供的平台 id（供设置页展示「这个插件带来哪几个平台」） */
    platformIds:
      p.manifest?.kind === 'platform' && p.manifest.platform
        ? [p.manifest.platform.meta.id]
        : [],
    featureIds:
      p.manifest?.kind === 'feature' && p.manifest.feature
        ? [p.manifest.feature.id]
        : [],
  });

  r.get(
    '/',
    asyncHandler(async (_req: Request, res: Response) => {
      const installed = listInstalledPlugins(db, dataDir);
      res.json({
        plugins: installed.map(view),
        /** 运行期状态：加载成功与否是「装上了」之外的独立维度 */
        loaded: listLoadedPlugins().map((p) => p.manifest.id),
        /** 接口版本：前端据此提示「插件需要更高版本」 */
        apiVersion: PLUGIN_API_VERSION,
        /**
         * 随应用附带的官方插件（安装包里带着，首启自动装）。
         * `previouslyInstalled && !installed` = 用户卸载过它 —— 界面提示「需要时点恢复」，
         * 不会在下次启动时被自动装回来（尊重卸载）。
         */
        bundled: listBundledPlugins(db, dataDir),
      });
    }),
  );

  /**
   * 把随应用附带的插件装回来（只补缺失的那些）。
   *
   * 两个场景：用户卸载后反悔；或首次安装时某个包坏了（历史遗留：先启动、后补文件）。
   * 不覆盖已在用的版本 —— 用户从官方仓库装的更新版不能被随包旧版顶掉。
   */
  r.post(
    '/bundled/restore',
    asyncHandler(async (_req: Request, res: Response) => {
      const missing = new Set(
        listBundledPlugins(db, dataDir)
          .filter((p) => !p.installed)
          .map((p) => p.id),
      );
      if (missing.size === 0) return res.json({ ok: true, installed: [], failed: [] });
      const result = await seedBundledPlugins(db, dataDir, { only: missing, force: true });
      for (const id of result.installed) {
        const record = listInstalledPlugins(db, dataDir).find((p) => p.id === id);
        if (record) await loadPlugin(db, dataDir, record);
      }
      return res.json({
        ok: result.failed.length === 0,
        installed: result.installed,
        failed: result.failed,
      });
    }),
  );

  /** 官方插件列表（可能 stale：离线时返回上次缓存） */
  r.get(
    '/official',
    asyncHandler(async (req: Request, res: Response) => {
      const force = req.query.refresh === '1';
      const reg = await fetchOfficialRegistry(dataDir, { force });
      const installed = new Map(listInstalledPlugins(db, dataDir).map((p) => [p.id, p]));
      res.json({
        stale: reg.stale,
        error: reg.error ?? null,
        fetchedAt: reg.fetchedAt ?? null,
        plugins: reg.plugins.map((p) => {
          const installedVersion = installed.get(p.id)?.version ?? null;
          return {
            ...p,
            installed: installed.has(p.id),
            installedVersion,
            /** 已装版本比官方源版本低 = 有新版可更新（界面把「重新安装」按钮显示为「更新插件」） */
            hasUpdate: installedVersion !== null && compareVersions(p.version, installedVersion) > 0,
          };
        }),
      });
    }),
  );

  /**
   * POST /api/plugins/install
   * body: { pluginId }                                  // 官方安装（必须验签通过）
   *     | { localPath, acknowledgeLocal }               // 本地安装（未签名时必须确认）
   *     | { localPath, acknowledgeLocal, overwrite }
   *     | { url, acknowledgeRisk }                      // 第三方链接安装（必须确认风险自负）
   *     | { url, acknowledgeRisk, overwrite }
   */
  r.post(
    '/install',
    asyncHandler(async (req: Request, res: Response) => {
      const body = (req.body ?? {}) as {
        pluginId?: unknown;
        localPath?: unknown;
        acknowledgeLocal?: unknown;
        url?: unknown;
        acknowledgeRisk?: unknown;
        overwrite?: unknown;
      };
      const overwrite = body.overwrite === true;

      // ---- 第三方链接安装：不限定官方来源，但必须由用户确认「风险自负」 ----
      if (body.url !== undefined) {
        if (typeof body.url !== 'string' || body.url.trim() === '') {
          return res.status(400).json({ error: 'url 必须是插件 .zip 的下载链接' });
        }
        const result = await installFromUrl(db, dataDir, body.url.trim(), {
          acknowledgeRisk: body.acknowledgeRisk === true,
          overwrite,
        });
        if (!result.ok) {
          return res.status(result.code === RISK_CONFIRM_REQUIRED ? 409 : 400).json({
            error: result.error,
            code: result.code,
          });
        }
        const record = listInstalledPlugins(db, dataDir).find((p) => p.id === result.plugin!.id);
        if (record) await loadPlugin(db, dataDir, record);
        return res.json({ ok: true, plugin: result.plugin });
      }

      // ---- 本地安装 ----
      if (body.localPath !== undefined) {
        if (typeof body.localPath !== 'string' || body.localPath.trim() === '') {
          return res.status(400).json({ error: 'localPath 必须是插件文件夹或 .zip 的路径' });
        }
        const result = await installFromLocalPath(db, dataDir, body.localPath.trim(), {
          acknowledgeLocal: body.acknowledgeLocal === true,
          overwrite,
        });
        if (!result.ok) {
          return res.status(result.code === 'PLUGIN_LOCAL_CONFIRM_REQUIRED' ? 409 : 400).json({
            error: result.error,
            code: result.code,
          });
        }
        // 装完立即加载（失败不影响「已安装」状态，错误进 last_error 供界面展示）
        const records = listInstalledPlugins(db, dataDir);
        const record = records.find((p) => p.id === result.plugin!.id);
        if (record) await loadPlugin(db, dataDir, record);
        return res.json({ ok: true, plugin: result.plugin });
      }

      // ---- 官方安装 ----
      if (typeof body.pluginId !== 'string' || body.pluginId.trim() === '') {
        return res.status(400).json({ error: '需要 pluginId（官方插件）或 localPath（本地插件）' });
      }
      const entry = await findOfficialPlugin(dataDir, body.pluginId.trim());
      if (!entry) {
        return res.status(404).json({ error: `官方插件列表中没有 ${body.pluginId}（或暂时获取不到官方列表）` });
      }
      const dl = await downloadOfficialPlugin(entry);
      if (!dl.ok || !dl.buffer) {
        return res.status(502).json({ error: dl.error ?? '下载失败' });
      }
      const result = await installFromZipBuffer(db, dataDir, dl.buffer, { overwrite });
      if (!result.ok) {
        return res.status(400).json({ error: result.error, code: result.code });
      }
      const record = listInstalledPlugins(db, dataDir).find((p) => p.id === result.plugin!.id);
      if (record) await loadPlugin(db, dataDir, record);
      return res.json({ ok: true, plugin: result.plugin });
    }),
  );

  /** 启用 / 停用（停用 = 撤注册但保留文件与数据，重新启用即恢复） */
  const toggle = (enabled: boolean) =>
    asyncHandler(async (req: Request, res: Response) => {
      const id = req.params.id;
      const result = await setPluginActive(db, dataDir, id, enabled);
      if (!result.ok) return res.status(400).json({ error: result.error });
      res.json({ ok: true, enabled });
    });

  r.post('/:id/enable', toggle(true));
  r.post('/:id/disable', toggle(false));

  /**
   * 卸载：只删插件文件与注册，**数据库里的题目/提交/参赛记录全部保留**。
   * 重新装回同一个平台 id 的插件后，旧数据立刻又能用（用户要求）。
   */
  r.delete(
    '/:id',
    asyncHandler(async (req: Request, res: Response) => {
      const id = req.params.id;
      unloadPlugin(id);
      const result = uninstallPlugin(db, dataDir, id);
      if (!result.ok) return res.status(400).json({ error: result.error });
      res.json({
        ok: true,
        /** 保留数据的平台 id：界面据此提示「数据仍在，重新安装即可继续使用」 */
        retainedPlatforms: result.retainedPlatforms,
      });
    }),
  );

  /** 运行期诊断（插件页「详情」与排障用） */
  r.get(
    '/diagnostics',
    asyncHandler(async (_req: Request, res: Response) => {
      res.json({
        loaded: listLoadedPlugins().map((p) => ({
          id: p.manifest.id,
          kind: p.manifest.kind,
          platformIds: p.platformIds,
          featureIds: p.featureIds,
          hosts: p.hosts,
        })),
        features: listFeatureDescriptors(),
        aiProviders: listPluginAiProviders().map((p) => ({
          id: p.id,
          label: p.label,
          pluginId: p.pluginId,
          openAiCompatible: p.openAiCompatible,
        })),
        schedulers: listReviewSchedulers().map((s) => ({
          id: s.id,
          label: s.label,
          pluginId: s.pluginId,
        })),
        platforms: listPlatformDescriptors(),
        hostIntervals: listRuntimeHostIntervals(),
      });
    }),
  );

  return r;
}
