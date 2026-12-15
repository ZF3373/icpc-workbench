/**
 * 启动副作用（数据库打开前的恢复点回滚 → 打开 DB → 播种/迁移/调度器/备份）。
 *
 * index.ts（tsx dev）与 sea.ts（SEA / Docker）共用这一份。历史上 sea.ts 曾漏掉
 * 其中 4 项导致打包版静默失效，现抽成单一函数后此类遗漏只可能是「改了清单没进
 * 入口」，由 route-parity.test.ts 继续守卫本文件的调用清单。
 */
import { applyPendingRestore, maybeDailyBackup } from './backup.ts';
import { seedBuiltinBank } from './db/builtinBank.ts';
import { createDb, seedRuntimePlatforms, type Db } from './db/index.ts';
import { loadAllPlugins, seedBundledPlugins } from './plugins/index.ts';
import { migratePlatformCookieToAccounts } from './adapters/accountCreds.ts';
import { configureSyncScheduler } from './adapters/syncScheduler.ts';
import { setRequestIntervalScale } from './net/hostThrottle.ts';
import { initKnowledgeStore, loadAnnotationsIntoDb, purgeAiAnnotations } from './knowledge/store.ts';
import { WebDavSync } from './data-sync/service.ts';
import type { AppConfig } from './config.ts';
import { migratePlaintextSecrets } from './secretStore.ts';
import { startSettlementWorker } from './training/timed.ts';

export interface BootedData {
  db: Db;
  webDavSync: WebDavSync;
  /** 是否应用了恢复点回滚（调用方据此 resetBaseline；applyPendingRestore 返回备份文件名或 null） */
  restored: string | null;
  stopTrainingSettlement: () => void;
}

/**
 * 数据库与运行时副作用的统一装配。
 *
 * 插件加载是异步的且必须在 listen 之前完成（插件平台注册晚了，启动瞬间的请求
 * 看不到），所以插件加载单独走 loadPluginsBeforeServe，本函数只做 DB 期副作用。
 */
export function bootData(config: AppConfig): BootedData {
  // 恢复点回滚：必须在 createDb 之前应用（覆盖数据库文件）
  const restored = applyPendingRestore(config.dbPath, config.dataDir);
  const db = createDb(config.dbPath);
  const stopTrainingSettlement = startSettlementWorker(db);
  const webDavSync = new WebDavSync(db, config.dataDir);
  if (restored) webDavSync.resetBaseline();
  seedBuiltinBank(db); // 内置题库播种：版本变化时 upsert 一次，日常启动零开销
  // 账号级凭据迁移（幂等）：旧版平台级 Cookie 复制给每个尚无自己槽位的绑定账号。
  // v0.9 起各账号同步只用自己卡片里配置的 Cookie，平台级值降级为非账号功能的影子值。
  try {
    if (migratePlatformCookieToAccounts(db, config)) {
      console.log('[accountCreds] 已将平台级 Cookie 迁移到各绑定账号');
    }
  } catch (e) {
    console.error(`[accountCreds] 平台级 Cookie 迁移失败（不影响启动）: ${(e as Error).message}`);
  }
  // 明文秘密 → AES-256-GCM 密文（幂等）：Cookie / WebDAV 密码升级到加密存储。
  // 放在 Cookie 迁移之后：刚播种的账号槽位也在这一轮转密文。
  try {
    const n = migratePlaintextSecrets(db, config);
    if (n > 0) console.log(`[secrets] 已加密迁移 ${n} 个明文秘密（Cookie / WebDAV 密码）`);
  } catch (e) {
    console.error(`[secrets] 明文秘密迁移失败（不影响启动，下次重试）: ${(e as Error).message}`);
  }
  // 后台分批续拉调度器：截断的同步按平台节奏自动续拉下一批（未装配则不排期，不影响手动同步）
  configureSyncScheduler({ db, appConfig: config });
  // 拉取速度全局倍率：从设置恢复（缺失/越界 → setRequestIntervalScale 收敛为默认 1× = 安全下限）。
  // 节流层每次请求实时读取该值，故此处一次下发即对整个进程生效，无需重启或重建节流单例。
  const intervalScaleRow = db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .get('sync.requestIntervalScale') as { value: string } | undefined;
  setRequestIntervalScale(Number(intervalScaleRow?.value));
  // 知识点存储目录（便宜：只记路径）；JSONL → SQLite 的重建在 listen 之后做
  initKnowledgeStore(config.dataDir);
  // 每日首次启动自动备份（settings 键幂等）；失败不阻塞启动
  // 放在 listen 之前：备份期间不接收请求，快照更干净（这一步很快，不含索引重建）
  try {
    const daily = maybeDailyBackup(db);
    if (daily.created) console.log(`[backup] 已创建每日备份 ${daily.file}`);
  } catch (e) {
    console.error(`[backup] 每日备份失败（不影响启动）: ${(e as Error).message}`);
  }

  return { db, webDavSync, restored, stopTrainingSettlement };
}

/**
 * 监听前加载外置插件（幂等：已加载的插件不会重复注册）。
 *
 * **绝不抛出**：插件坏了只记错误（installed_plugins.last_error），不阻断应用启动 ——
 * 这是「官方列表/下载失败、单个插件损坏都不能影响应用可用」这条要求的落地位置。
 */
export async function loadPluginsBeforeServe(db: Db, config: AppConfig): Promise<void> {
  // 随应用附带的官方插件：首次启动自动装好（已装过的不动；用户卸载过的不再装回）。
  // 必须在 loadAllPlugins 之前：升级上来的用户正是在这一步拿到全部 OJ 平台，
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
  try {
    const result = await loadAllPlugins(db, config.dataDir);
    if (result.loaded.length > 0) {
      console.log(`[plugins] 已加载插件: ${result.loaded.join(', ')}`);
    }
    if (result.failed.length > 0) {
      console.warn(`[plugins] 部分插件加载失败: ${result.failed.map((f) => f.id).join(', ')}`);
    }
  } catch (e) {
    console.error(`[plugins] 插件加载失败（不影响启动）: ${(e as Error).message}`);
  }
  // 插件带来的平台登记进 platforms 表（problems / submissions 的 platform 列有外键指向它）
  seedRuntimePlatforms(db);
}

/**
 * 知识点管线：JSONL 源真相 → SQLite 索引幂等重建（无 JSONL 时零开销）。
 * 放在 listen 之后：端口提前打开，这几百毫秒里的请求排队等初始化结束（不会连接失败）。
 */
export function rebuildKnowledgeIndex(db: Db, webDavSync: WebDavSync, config: AppConfig): void {
  if (!webDavSync.recoverAnnotations()) return;
  try {
    const purged = purgeAiAnnotations(db, { dataDir: config.dataDir });
    if (purged.deleted > 0 || purged.tombstones > 0) {
      console.log(
        `[knowledge] 已清理 AI 标注: 删除 ${purged.deleted} 条，写入 ${purged.tombstones} 个 tombstone`,
      );
    }
  } catch (e) {
    console.error(`[knowledge] AI 标注清理失败（不影响启动）: ${(e as Error).message}`);
  }
  try {
    const loaded = loadAnnotationsIntoDb(db, config.dataDir);
    if (loaded.lines > 0) {
      console.log(
        `[knowledge] 已从 JSONL 重建索引: ${loaded.inserted} 条标注 / ${loaded.problems} 题（跳过未知 code ${loaded.skippedUnknownCode}）`,
      );
    }
  } catch (e) {
    console.error(`[knowledge] JSONL 索引重建失败（不影响启动）: ${(e as Error).message}`);
  }
}
