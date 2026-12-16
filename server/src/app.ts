/**
 * Express 应用装配（唯一来源）。
 *
 * 历史：tsx 开发（index.ts）与 SEA 打包 / Docker（sea.ts）各挂载一遍全部路由，
 * 新增路由要记得改两处，漏一处就是「开发正常、打包版 404」（shell-auth 凭据桥
 * 曾因此中招）。现在两个入口都只调 buildApp，挂载清单只有这一份。
 *
 * 入口差异（数据目录解析、SEA 资源注入、SPA 静态目录、端口漂移）全部留在
 * 各自入口文件里，通过 AppOptions 注入。
 */
import path from 'node:path';
import { isSea } from 'node:sea';
import express, { type Express } from 'express';
import { aiConfigFromDb, type AppConfig } from './config.ts';
import type { Db } from './db/index.ts';
import { createBackup } from './backup.ts';
import type { WebDavSync } from './data-sync/service.ts';
import {
  compressionMiddleware,
  csrfGuard,
  errorHandler,
  hostGuard,
  requestLogger,
  securityHeaders,
} from './middleware.ts';
import { spaStaticRoutes } from './spa-static.ts';
import { backupsRoutes } from './routes/backups.ts';
import { webDavSyncRoutes } from './routes/webdavSync.ts';
import { checkinsRoutes } from './routes/checkins.ts';
import { contestsRoutes } from './routes/contests.ts';
import { aiRoutes } from './routes/ai.ts';
import { exportRoutes } from './routes/export.ts';
import { historyRoutes } from './routes/history.ts';
import { importRoutes } from './routes/import.ts';
import { knowledgeRoutes } from './routes/knowledge.ts';
import { listsRoutes } from './routes/lists.ts';
import { plansRoutes } from './routes/plans.ts';
import { problemsRoutes } from './routes/problems.ts';
import { qojAgentRoutes } from './routes/qojAgent.ts';
import { shellAuthRoutes } from './routes/shellAuth.ts';
import { reviewsRoutes } from './routes/reviews.ts';
import { settingsRoutes } from './routes/settings.ts';
import { statsRoutes } from './routes/stats.ts';
import { syncRoutes } from './routes/sync.ts';
import { templatesRoutes } from './routes/templates.ts';
import { todayRoutes } from './routes/today.ts';
import { updateRoutes, APP_VERSION } from './routes/update.ts';
import { uploadsRoutes } from './routes/uploads.ts';
import { appearanceRoutes } from './routes/appearance.ts';
import { widgetRoutes, setWidgetPublicDir } from './routes/widget.ts';
import { mcpRoutes } from './routes/mcp.ts';
import { notesRoutes } from './routes/notes.ts';
import { submissionRoutes } from './routes/submissions.ts';
import { pluginsRoutes } from './routes/plugins.ts';
import { featureRoutes } from './routes/features.ts';
import { listPlatformIds } from './platform/index.ts';
import { studyRoutes } from './routes/study.ts';
import { learningRoutes } from './routes/learning.ts';
import { trainingRoutes } from './routes/training.ts';

export interface AppOptions {
  db: Db;
  config: AppConfig;
  webDavSync: WebDavSync;
  /**
   * 实际绑定地址。Host 头校验只在绑定回环时启用（见 middleware.hostGuard）：
   * 显式绑 0.0.0.0（Docker 的 HOST）时不校验——那是操作者主动选择的暴露。
   */
  host: string;
  /**
   * widget 静态目录。SEA 把内嵌 widget.html 解到临时目录后传入；
   * 不传则用源码 public 目录（tsx dev / Docker）。
   */
  widgetDir?: string;
  /**
   * 前端 dist 目录（SEA 解包目录或 client/dist）。不传 = 不服务 SPA
   * （tsx dev 由 Vite dev server 提供前端，/api 走代理）。
   */
  clientDistDir?: string | null;
}

/** 装配完整的 Express 应用（中间件 + 全部路由 + SPA + 错误处理）。 */
export function buildApp(opts: AppOptions): Express {
  const { db, config, webDavSync, host } = opts;
  const app = express();
  // 请求日志（默认关，ICPC_REQUEST_LOG=1 开）：挂最外层，被 Host 校验挡掉的请求也留痕
  app.use(requestLogger());
  // Host 头校验（防 DNS rebinding）：必须早于所有路由。本应用全站零鉴权，安全边界
  // 全靠「默认只绑回环」；浏览器里的恶意页面可用 DNS rebinding 绕过它，以「同源」
  // 身份读走全部配置、调用全部写接口（例如把已存提供商的 baseURL 改到攻击者主机，
  // 此后用户自己的 AI 对话就会把真 Key 送出去）。
  app.use(hostGuard(host));
  app.use(csrfGuard());
  // gzip/br 压缩：必须在所有路由与 express.static 之前——compression 在响应头写出时
  // 才决定是否压缩，挂晚了就只对之后注册的中间件生效。SSE（/api/ai/chat）由 filter 显式排除。
  app.use(compressionMiddleware());
  // 12 MiB：/api/ai/chat 允许每条消息带 8 个附件、单个 textContent 上限 1 MiB（见 routes/ai.ts），
  // 加上对话历史整封上行。原来 2mb 会让这种合法请求在进入路由前就被 body-parser 拒掉。
  app.use(express.json({ limit: '12mb' }));
  app.use(securityHeaders);

  app.use('/api/import', importRoutes(db));
  app.use('/api/sync', syncRoutes(db, config));
  app.use('/api/stats', statsRoutes(db));
  app.use(
    '/api/plans',
    plansRoutes(db, () => aiConfigFromDb(db, config)),
  );
  app.use(
    '/api/ai',
    aiRoutes(db, () => aiConfigFromDb(db, config)),
  );
  app.use(
    '/api/lists',
    listsRoutes(db, () => aiConfigFromDb(db, config)),
  );
  app.use('/api/knowledge', knowledgeRoutes(db));
  app.use('/api/export', exportRoutes(db));
  app.use('/api/problems', problemsRoutes(db));
  app.use('/api/history', historyRoutes(db));
  // 题目 / 比赛 独立笔记（issue #71）：与复习队列解耦，移动/删除复习条目不影响笔记
  app.use('/api/notes', notesRoutes(db));
  app.use('/api/study', studyRoutes(db));
  app.use('/api/learning', learningRoutes(db));
  app.use('/api/training', trainingRoutes(db));
  // 单次提交的详情链接与按需源码（issue #69）：链接只读库，源码首次访问才抓提交页
  app.use('/api/submissions', submissionRoutes(db));
  app.use('/api/reviews', reviewsRoutes(db));
  // 笔记图片：上传与静态服务封装在同一 Router（GET 服务 /api/uploads/xxx，POST 上传）
  app.use('/api/uploads', uploadsRoutes({ uploadsDir: path.join(config.dataDir, 'uploads') }));
  app.use('/api/appearance', appearanceRoutes(config.dataDir));
  app.use('/api/today', todayRoutes(db));
  app.use('/api/templates', templatesRoutes(db, { dataDir: config.dataDir }));
  app.use('/api/contests', contestsRoutes(db));
  app.use('/api/checkins', checkinsRoutes(db));
  app.use('/api/settings', settingsRoutes(db, config));
  // 外置插件管理：官方列表 / 本地安装 / 启用停用 / 卸载（见 routes/plugins.ts）
  app.use('/api/plugins', pluginsRoutes(db, { dataDir: config.dataDir }));
  // 功能插件：入口描述 + 浏览器端 UI + 插件自己的接口
  app.use('/api/features', featureRoutes());
  // 桌面壳凭据桥：登录窗口抓取 Cookie / QOJ 保活的中转（挂载在 /api/settings 之前，路径更深不受 settingsRoutes 影响）
  app.use('/api/settings/shell-auth', shellAuthRoutes(db));
  // QOJ WebView 同源代理：壳注入到 qoj.ac 页面的守护脚本经此领任务/回传 HTML（CORS 限定 qoj.ac）
  app.use('/api/qoj-agent', qojAgentRoutes());
  app.use('/api/backups', backupsRoutes(db));
  app.use('/api/webdav-sync', webDavSyncRoutes(webDavSync));
  app.use(
    '/api/update',
    updateRoutes(config, () => createBackup(db, 'pre-upgrade')),
  );
  // MCP 端点：外部 agent（Claude Desktop / Cursor / Claude Code 等）经
  // http://127.0.0.1:<port>/mcp 以 MCP 协议操控本软件；工具层是 /api/* 的回环代理（见 src/mcp/）。
  app.use('/mcp', mcpRoutes());
  // widget 静态目录必须先注入再创建 router（express.static 创建时捕获目录值）
  if (opts.widgetDir) setWidgetPublicDir(opts.widgetDir);
  app.use('/widget', widgetRoutes());

  // 前端 SPA：静态资源 + BrowserRouter 刷新兜底。缓存头按「文件名是否带内容哈希」分流，
  // 见 spa-static.ts——assets/ 下 immutable 一年，index.html 必须 no-cache（升级后要拿到新入口）
  if (opts.clientDistDir) {
    app.use(spaStaticRoutes(opts.clientDistDir));
  }

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      time: new Date().toISOString(),
      // 运行时平台清单（含外置插件带来的平台）：探活与诊断据此判断装了哪些平台
      platforms: listPlatformIds(),
      // 只回数据目录（About 页迁移/备份指引用），不回完整 db 文件路径：本端点无鉴权，
      // 绝对路径里的用户名/安装位置属于不必要的暴露面（优化计划 #78）
      dataDir: path.dirname(config.dbPath),
      version: APP_VERSION,
      sea: isSea(),
    });
  });

  // 全局错误中间件：必须放在所有路由之后
  app.use(errorHandler);
  return app;
}
