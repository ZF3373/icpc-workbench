import express from 'express';
import path from 'node:path';
import type { Server } from 'node:http';
import { aiConfigFromDb, loadConfig } from './config.ts';
import { createDb, seedRuntimePlatforms } from './db/index.ts';
import { applyPendingRestore, createBackup, maybeDailyBackup } from './backup.ts';
import { seedBuiltinBank } from './db/builtinBank.ts';
import { loadAllPlugins, seedBundledPlugins } from './plugins/index.ts';
import { pluginsRoutes } from './routes/plugins.ts';
import { migratePlatformCookieToAccounts } from './adapters/accountCreds.ts';
import { configureSyncScheduler } from './adapters/syncScheduler.ts';
import { setRequestIntervalScale } from './net/hostThrottle.ts';
import { compressionMiddleware, csrfGuard, errorHandler, hostGuard, securityHeaders } from './middleware.ts';
import { backupsRoutes } from './routes/backups.ts';
import { webDavSyncRoutes } from './routes/webdavSync.ts';
import { WebDavSync } from './data-sync/service.ts';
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
import { widgetRoutes } from './routes/widget.ts';
import { mcpRoutes } from './routes/mcp.ts';
import { notesRoutes } from './routes/notes.ts';
import { submissionRoutes } from './routes/submissions.ts';
import { listPlatformIds } from './platform/index.ts';
import { initKnowledgeStore, loadAnnotationsIntoDb, purgeAiAnnotations } from './knowledge/store.ts';

const config = loadConfig();
// 恢复点回滚：必须在 createDb 之前应用（覆盖数据库文件）
const restored = applyPendingRestore(config.dbPath, config.dataDir);
const db = createDb(config.dbPath);
const webDavSync = new WebDavSync(db, config.dataDir);
if (restored) webDavSync.resetBaseline();
seedBuiltinBank(db); // 内置题库播种：版本变化时 upsert 一次，日常启动零开销
// 账号级凭据迁移（幂等）：旧版平台级 Cookie 复制给每个尚无自己槽位的绑定账号。
// v0.9 起各账号同步只用自己卡片里配置的 Cookie，平台级值降级为非账号功能的影子值。
try {
  if (migratePlatformCookieToAccounts(db)) {
    console.log('[accountCreds] 已将平台级 Cookie 迁移到各绑定账号');
  }
} catch (e) {
  console.error(`[accountCreds] 平台级 Cookie 迁移失败（不影响启动）: ${(e as Error).message}`);
}
// 随应用附带的官方插件：首次启动自动装好（已装过的不动；用户卸载过的不再装回）。
// 这一步必须在 loadAllPlugins 之前 —— 升级上来的用户正是在这里拿到全部 OJ 平台的，
// 否则「更新之后平台全没了」会被当成软件坏了。
try {
  const seeded = await seedBundledPlugins(db, config.dataDir);
  if (seeded.installed.length > 0) {
    console.log(`[plugins] 已安装随应用附带的插件: ${seeded.installed.join(', ')}`);
  }
  for (const f of seeded.failed) {
    console.warn(`[plugins] 随应用插件 ${f.id} 安装失败（可稍后在插件页重装）: ${f.error}`);
  }
} catch (e) {
  console.error(`[plugins] 随应用插件安装失败（不影响启动）: ${(e as Error).message}`);
}
// 外置插件：加载已安装且启用的插件（同步地登记平台能力，异步的错误不影响启动）。
// 主程序不再内置任何 OJ：平台条目全部来自插件，插件没装 = 没有这个平台。
try {
  await loadAllPlugins(db, config.dataDir);
} catch (e) {
  console.error(`[plugins] 插件加载失败（不影响启动）: ${(e as Error).message}`);
}
// 插件带来的平台登记进 platforms 表（problems / submissions 的 platform 列有外键指向它）
seedRuntimePlatforms(db);
// 后台分批续拉调度器：截断的同步按平台节奏自动续拉下一批（未装配则不排期，不影响手动同步）
configureSyncScheduler({ db });
// 拉取速度全局倍率：从设置恢复（缺失/越界 → setRequestIntervalScale 收敛为默认 1× = 安全下限）。
// 节流层每次请求实时读取该值，故此处一次下发即对整个进程生效，无需重启或重建节流单例。
const intervalScaleRow = db
  .prepare('SELECT value FROM settings WHERE key = ?')
  .get('sync.requestIntervalScale') as { value: string } | undefined;
setRequestIntervalScale(Number(intervalScaleRow?.value));
// 知识点存储目录（便宜：只记路径）；JSONL → SQLite 的重建在 listen 之后做，见文件末尾
initKnowledgeStore(config.dataDir);
// 每日首次启动自动备份（settings 键幂等）；失败不阻塞启动
// 放在 listen 之前：备份期间不接收请求，快照更干净（这一步很快，不含索引重建）
try {
  const daily = maybeDailyBackup(db);
  if (daily.created) console.log(`[backup] 已创建每日备份 ${daily.file}`);
} catch (e) {
  console.error(`[backup] 每日备份失败（不影响启动）: ${(e as Error).message}`);
}

const app = express();
// 监听地址在装配中间件前就要定下来：Host 头校验只在绑定回环时启用（见 middleware.hostGuard）
const host = process.env.HOST ?? '127.0.0.1';
app.use(hostGuard(host));
app.use(csrfGuard());
// gzip/br 压缩：与 sea.ts 同口径（Docker/桌面版共用该入口），SSE 由 filter 显式排除
app.use(compressionMiddleware());
// 12 MiB：/api/ai/chat 允许每条消息带 8 个附件、单个 textContent 上限 1 MiB（见 routes/ai.ts），
// 加上对话历史整封上行。原来 2mb 会让这种合法请求在进入路由前就被 body-parser 拒掉
app.use(express.json({ limit: '12mb' }));
app.use(securityHeaders);

app.use('/api/import', importRoutes(db));
app.use('/api/sync', syncRoutes(db));
app.use('/api/stats', statsRoutes(db));
app.use('/api/plans', plansRoutes(db, () => aiConfigFromDb(db, config)));
app.use('/api/ai', aiRoutes(db, () => aiConfigFromDb(db, config)));
app.use('/api/lists', listsRoutes(db, () => aiConfigFromDb(db, config)));
app.use('/api/knowledge', knowledgeRoutes(db));
app.use('/api/export', exportRoutes(db));
app.use('/api/problems', problemsRoutes(db));
app.use('/api/history', historyRoutes(db));
// 题目 / 比赛 独立笔记（issue #71）：与复习队列解耦，移动/删除复习条目不影响笔记
app.use('/api/notes', notesRoutes(db));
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
// 桌面壳凭据桥：登录窗口抓取 Cookie / QOJ 保活的中转（挂载在 /api/settings 之前，路径更深不受 settingsRoutes 影响）
app.use('/api/settings/shell-auth', shellAuthRoutes(db));
// QOJ WebView 同源代理：壳注入到 qoj.ac 页面的守护脚本经此领任务/回传 HTML（CORS 限定 qoj.ac）
app.use('/api/qoj-agent', qojAgentRoutes());
app.use('/api/backups', backupsRoutes(db));
app.use('/api/webdav-sync', webDavSyncRoutes(webDavSync));
app.use('/api/update', updateRoutes(config, () => createBackup(db, 'pre-upgrade')));
// MCP 端点：外部 agent（Claude Desktop / Cursor / Claude Code 等）经
// http://127.0.0.1:<port>/mcp 以 MCP 协议操控本软件；工具层是 /api/* 的回环代理（见 src/mcp/）。
// ⚠ 双入口同步：sea.ts 也挂载了同一行（守卫见 test/dual-entry-api-parity.test.ts）
app.use('/mcp', mcpRoutes());
app.use('/widget', widgetRoutes());

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    time: new Date().toISOString(),
    // 运行时平台清单（含外置插件带来的平台）：探活与诊断据此判断装了哪些平台
    platforms: listPlatformIds(),
    // 与 sea.ts 同口径：只回数据目录，不回完整 db 文件路径（优化计划 #78）
    dataDir: path.dirname(config.dbPath),
    version: APP_VERSION,
  });
});

// 全局错误中间件：必须放在所有路由之后
app.use(errorHandler);

const port = Number(process.env.PORT ?? config.port);
// 这是本地单用户应用：默认只绑 127.0.0.1，绝不默认暴露到局域网。若以后需要远程访问，应单独
// 设计认证和 TLS，而不是通过修改此处的默认行为绕过安全边界。
// HOST 环境变量是容器部署的显式出口（Docker 镜像里设 HOST=0.0.0.0，端口映射才对外可达）；
// 本地/桌面运行不设置该变量，行为不变。
//
// ⚠ 顺序很重要：**先 listen，再做启动期初始化**（见文件末尾的知识点索引重建）。
// 端口绑定是同步的，而初始化的代码是同步阻塞的，所以"先 listen"只会把端口
// 提前打开，不会让请求读到未初始化的状态（请求要等事件循环空出来才会被处理）。
//
// 实测（node 直接跑本文件，PORT=4102）：端口可连接 1.57s / 首个 200 返回 1.67s，
// 其中索引重建只占约 0.1s —— 启动开销主要在进程引导（import + 打开 DB + 适配器），
// 不在重建。所以这里改的是"把失败窗口压到最小"，而不是消除那 1.5s 引导时间。
const server: Server = app.listen(port, host, () => {
  const displayHost = host === '0.0.0.0' ? 'localhost' : host;
  console.log(`[server] listening on http://${displayHost}:${port}`);
  console.log(`[server] widget page: http://localhost:${port}/widget`);
});
server.on('error', (e: NodeJS.ErrnoException) => {
  // Windows 上 3000-3xxx 段可能被 Hyper-V/winnat 动态保留（重启后区间变化），
  // 绑定报 EACCES——给出可操作的解法，而不是一句 "listen EACCES" 让人无从下手。
  if (e.code === 'EACCES') {
    console.error(
      `[server] 端口 ${port} 被系统保留，无法监听（Windows Hyper-V/winnat 动态保留区间，重启后可能变化）。\n` +
        `[server] 解法（任选其一）：\n` +
        `[server]   1. 管理员 PowerShell 执行: net stop winnat; net start winnat  （释放动态保留）\n` +
        `[server]   2. 换端口启动: PORT=4100 npm run dev  （前端代理需同步改 client/vite.config.ts）`,
    );
  } else {
    console.error(`[server] 监听端口 ${port} 失败: ${e.message}`);
  }
  process.exit(1);
});

// 知识点管线：JSONL 源真相 → SQLite 索引幂等重建（无 JSONL 时零开销）。
// 放在 listen 之后：端口提前打开，这几百毫秒里的请求排队等初始化结束（不会连接失败）。
if (webDavSync.recoverAnnotations()) {
  try {
    const purged = purgeAiAnnotations(db, { dataDir: config.dataDir });
    if (purged.deleted > 0 || purged.tombstones > 0) {
      console.log(`[knowledge] 已清理 AI 标注: 删除 ${purged.deleted} 条，写入 ${purged.tombstones} 个 tombstone`);
    }
  } catch (e) {
    console.error(`[knowledge] AI 标注清理失败（不影响启动）: ${(e as Error).message}`);
  }
  try {
    const loaded = loadAnnotationsIntoDb(db, config.dataDir);
    if (loaded.lines > 0) {
      console.log(`[knowledge] 已从 JSONL 重建索引: ${loaded.inserted} 条标注 / ${loaded.problems} 题（跳过未知 code ${loaded.skippedUnknownCode}）`);
    }
  } catch (e) {
    console.error(`[knowledge] JSONL 索引重建失败（不影响启动）: ${(e as Error).message}`);
  }
}

// Graceful shutdown：收到信号时关闭 HTTP 连接与数据库，避免 WAL 写入中途被强制终止
let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[server] shutting down…');
  server.close(() => {
    db.close();
    process.exit(0);
  });
  // 兜底：5 秒后仍未退出则强制退出
  setTimeout(() => process.exit(1), 5000).unref();
}
webDavSync.start();
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
