/**
 * tsx 开发入口（`npm run dev` / `npm start`）。
 *
 * 应用装配与启动副作用在 app.ts / boot.ts；本文件只负责开发环境的进程行为：
 * 固定端口监听、listen 错误提示、SIGTERM/SIGINT 优雅退出。
 *
 * SEA 打包 / Docker 走 sea.ts（同一套 buildApp + bootData），不要在本文件
 * 添加生产路由或资源注入逻辑——那会让两份入口再次分叉。
 */
import type { Server } from 'node:http';
import { loadConfig } from './config.ts';
import { bootData, loadPluginsBeforeServe, rebuildKnowledgeIndex } from './boot.ts';
import { buildApp } from './app.ts';

const config = loadConfig();
const host = process.env.HOST ?? '127.0.0.1';
// 这是本地单用户应用：默认只绑 127.0.0.1，绝不默认暴露到局域网。若以后需要远程访问，应单独
// 设计认证和 TLS，而不是通过修改此处的默认行为绕过安全边界。
// HOST 环境变量是容器部署的显式出口（Docker 镜像里设 HOST=0.0.0.0，端口映射才对外可达）；
// 本地/桌面运行不设置该变量，行为不变。
const { db, webDavSync, stopTrainingSettlement } = bootData(config);
await loadPluginsBeforeServe(db, config);

const app = buildApp({ db, config, webDavSync, host });
const port = Number(process.env.PORT ?? config.port);

// ⚠ 顺序很重要：**先 listen，再做启动期初始化**（知识点索引重建）。
// 端口绑定是同步的，而初始化的代码是同步阻塞的，所以"先 listen"只会把端口
// 提前打开，不会让请求读到未初始化的状态（请求要等事件循环空出来才会被处理）。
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

rebuildKnowledgeIndex(db, webDavSync, config);
webDavSync.start();

// Graceful shutdown：收到信号时关闭 HTTP 连接与数据库，避免 WAL 写入中途被强制终止
let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  stopTrainingSettlement();
  console.log('[server] shutting down…');
  server.close(() => {
    db.close();
    process.exit(0);
  });
  // 兜底：5 秒后仍未退出则强制退出
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
