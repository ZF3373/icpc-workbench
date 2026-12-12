# 外置插件（External Plugins）设计 · 2026-12-10

> 目标：功能模块不必都打包进安装包。用户只安装需要的插件，装好即用，卸载后已有数据保留。
> 本轮重点：OJ 平台插件；同时把 AI 模型提供商、复习排期算法两类接口单独定义并接上插件路径。
> 现有 12 个内置 OJ **本轮不改为下载安装**，但实现改为与外置插件**同一套接口**，
> 内置平台与外置插件走同一条注册与加载路径。

---

## 0. 已核实的关键事实（改动前的现状核查）

| 结论 | 证据位置 |
|---|---|
| 平台元信息已收拢为单一来源 | `shared/src/platforms/<id>.ts` + `index.ts` 推导 `PLATFORMS` / `PlatformId` / `PLATFORM_COLOR` / `AUTO_CONTINUE_DELAY_MS` / `PLATFORM_HOST_MIN_INTERVAL_MS` |
| 平台已可按需启用（settings 表 `adapter.<id>.enabled`） | `routes/settings.ts` 的 `/platforms`；`db/settings.ts` 的 `isPlatformEnabled` |
| 适配器注册表已存在 | `adapters/registry.ts`（`register/getAdapter/listAdapters`）+ `adapters/index.ts` 的 `initAdapters` |
| 难度映射真源唯一 | `shared/src/difficulty.ts` 的 `difficultyFields/parseNativeDifficulty/toCfRating`，`PlatformId` 为入参 |
| 难度回填按平台 `switch` | `analysis/difficultyBackfill.ts:1321` 起 `fetchProblemMeta` |
| 题库拉取按平台分散 | `adapters/problemBank.ts` 12 个 `fetch*Bank` |
| 赛事日历源清单在聚合器里 | `contests/index.ts` 的 `SOURCES` / `CALENDAR_SOURCE_PLATFORMS` |
| 参赛记录按平台分支 | `contests/participated.ts`、`contests/participationSources.ts` |
| 题面抓取按平台分支 | `contests/problemStatements.ts` 的 `extractStatement` |
| 凭据字段表在 shared | `shared/src/credentials.ts` 的 `COOKIE_FIELDS` / `cookieFieldsOf` |
| VJudge OJ 名称表在 shared | `shared/src/index.ts` 的 `VJUDGE_OJ_OF_PLATFORM` |
| 平台必须先登记到 `platforms` 表 | `db/index.ts` 的 `seed()`；`submissions.platform` 外键 |
| 前端颜色/名称来自打包常量 | `client/src/uiPlatform.ts`、`components/PlatformTag.tsx`、`pages/Problems.tsx` |
| 桌面端是 Tauri 壳 + Node SEA 单文件核心 | `server/src/sea.ts`、`server/scripts/build-exe.mjs` |

---

## 1. 风险 1（最高风险）验证：单文件核心能否加载外部代码

**实验**（`data/plugin-lab/`，真机 Node v24.16.0 / win32，用 `node --experimental-sea-config` +
`postject` 造出真 SEA 可执行文件后实测）：

| 加载方式 | 普通 Node | SEA 核心 | 结论 |
|---|---|---|---|
| `require(绝对路径.cjs)` | ✅ | ❌ `No such built-in module: D:\...\plugin.cjs` | 打包后 `require` 只认内建模块 |
| `import('D:\...\plugin.mjs')`（裸路径） | ❌ 需 file:// URL | ❌ 同 | Windows 上必须转 URL |
| **`import(fileURL)`（隐藏动态导入）** | ✅ | **✅** | **可行**：`new Function('p','return import(p)')` 绕开打包器改写 |
| `createRequire(__filename)(path)` | ✅ | ✅ | 可行，但插件需为 CJS |
| `new Function(源码)` 手动自建 module | ✅ | ✅ | 可行，需自备 `require` |

**结论与取舍**：采用 **ESM 插件 + 隐藏动态导入**。

- 插件描述符固定为 `plugin.mjs`（ESM），加载用
  `new Function('u', 'return import(u)')(pathToFileURL(dir/plugin.mjs).href)`；
  这个写法在 esbuild 打包后不会被改写，SEA 里与普通 Node 行为一致（已实测）。
- 插件自己的相对导入（`./x.mjs`）由 Node 原生 ESM loader 处理，实测可用
  （同一目录内的 `require('./dep.cjs')` 亦可用，因为可通过 `createRequire` 暴露）。
- 不采用 `vm.Script` 沙箱作为主路径：它无法提供真正的安全边界（插件仍可拿到宿主对象与
  `process`），却会破坏 ESM 语义与 `import` 解析；沙箱的收益是零，成本是全套兼容性。
- 不采用 `require()`：SEA 下直接不可用；CJS 插件如需支持，后续用 `createRequire` 补一条
  兼容通道（本轮不做，接口留白）。

---

## 2. 风险 2：插件代码安全

插件与主程序同进程，无真沙箱。因此：

1. **签名**：插件包内附 `signature.json` = `{ keyId, alg: 'ed25519', value }`，
   对**规范化清单 + 全部文件内容的 SHA-256 摘要**签名。主程序内置官方**公钥**（`PLUGIN_TRUSTED_KEYS`）。
   - 官方来源安装：必须验签通过，否则拒绝安装（`PLUGIN_SIGNATURE_INVALID`）。
   - 本地安装：默认放行，但必须由用户在前端**显式确认**（二次确认弹窗，明示「插件可读取登录
     Cookie、API Key、题库与文件系统」）；若本地包带签名且验签失败 → 拒绝。
   - 未签名/签名不可用（openssl 缺失等）时，**官方来源安装一律拒绝**，不回退成「信任」。
2. **下载完整性**：官方源下载时校验 `sha256`（清单给出）+ 签名；两者都过才落盘。
3. **权限可见性**：清单声明 `hosts`（会请求哪些站点），安装确认框原样展示。
4. 不做「插件市场」式的第三方源（用户要求），也不支持任意 URL 安装。

---

## 3. 风险 3：接口版本兼容

- SDK 暴露 `PLUGIN_API_VERSION = 1`（常量，随主程序发布）。
- 插件清单 `apiVersion: 1`；加载时：
  - 缺失/非整数 → `PLUGIN_API_VERSION_MISSING`
  - 大于主程序 → `PLUGIN_API_TOO_NEW`（提示「需要更高版本的工作台」）
  - 小于主程序最低兼容版本 → `PLUGIN_API_TOO_OLD`
- 失败**不安装、不加载**，并把原因写进插件记录 `lastError`，设置页可见。

---

## 4. 风险 4：平台 id 冲突

- 插件 `platform.id` 必须满足 `/^[a-z][a-z0-9-]{1,23}$/`。
- 加载顺序：先注册内置平台，再按安装顺序注册外置插件。
- 冲突（与内置或与已装插件重复）→ 该插件**拒绝加载**，标记 `conflict`，
  不影响其它插件；已装数据不动。

---

## 5. 风险 5：旧数据兼容

- 内置 12 个平台的 id **一个都不改**（`codeforces`…`vjudge`），`platforms` 表与
  `submissions.platform` 的既有行继续有效。
- 卸载/停用插件：**只删插件文件与注册**，不删数据库任何行；`platforms` 表里的行保留，
  重新安装后自动恢复可用（同步、筛选、题库都能重新读到旧数据）。
- 插件安装时以 `INSERT OR IGNORE` 登记平台行；卸载时不动该行。
- 前端「数据类入口」（题目/提交历史筛选）对停用或有数据无插件的平台仍显示名称 ——
  名称来自服务端运行时目录，读不到时回退 `id`。

---

## 6. 风险 6：限速与续拉间隔

插件清单必须声明：

```ts
hosts: { 'example-oj.com': 2000 }   // 域名 → 最小请求间隔（毫秒）
autoContinueDelayMs: 60000          // 同步截断后的续拉间隔
```

加载时调用 `registerPluginHosts(hosts, autoContinueDelayMs)`：
- 域名间隔并入 `hostThrottle` 的**运行时可写表**（原有 `HOST_MIN_INTERVAL_MS` 仍是内置默认值）；
  已登记域名不允许插件覆盖（`PLUGIN_HOST_CONFLICT` → 拒绝加载），防止插件把自己的站点设成 0。
- 上限校验：间隔 < 500ms 视为非法（与全表最严一档一致的下限），直接拒绝加载。
- 续拉间隔并入 `AUTO_CONTINUE_DELAY_MS` 的运行时视图；内置平台仍读打包常量。
- 卸载插件即撤销其条目。

---

## 7. 风险 7：静态依赖平台清单的地方

所有 `PLATFORMS` 的**运行时**读点改为读「平台注册表」，打包常量只保留为「内置默认值」：

| 位置 | 改法 |
|---|---|
| `/api/health` | 注册表 list() |
| `routes/settings.ts` `/platforms`、`/adapters`、`isPlatform` | 注册表 has() |
| `routes/contests|history|import|knowledge|notes|problems|stats|submissions|sync` 的平台校验 | `runtimePlatform`/注册表 |
| `routes/sync.ts` 状态表 | 注册表 list() |
| `mcp/tools.ts` 平台 id 清单 | 注册表 |
| `analysis/difficultyBackfill.ts` 的 `switch` | 平台的 `metaFetcher` |
| `adapters/problemBank.ts` 的 `fetch*Bank` | 平台的 `bankFetcher` |
| `contests/index.ts` `SOURCES` | 平台 `calendar` 能力 |
| `contests/participated.ts|participationSources.ts` | 平台 `participation` 能力 |
| `contests/problemStatements.ts` | 平台 `statement` 能力 |
| `shared/credentials.ts` `COOKIE_FIELDS` | 平台 `credentialFields` |
| `shared/index.ts` `VJUDGE_OJ_OF_PLATFORM` | 平台 `forwarding?.vjudgeOj` |
| 客户端 `uiPlatform.ts` / `PlatformTag` / `Problems` | 运行时平台目录（服务端下发 id/名称/颜色） |

`PlatformId` 类型保持「内置 12 个」的联合类型不变（大量 `Record<PlatformId, T>` 依赖它做穷尽检查），
运行时再引入 `string` 宽化：注册表对外暴露 `PlatformDescriptor[]`，外置插件平台的 id 是 `string`。
数据库列本来就是 TEXT，无需迁移。

---

## 8. 风险 8：AI 提供商插件与排期算法插件

两类接口与 OJ 插件**分开定义**，各自独立的 `kind`：

- `kind: 'ai-provider'`：`createProvider(ctx) -> { id, label, chat(...), models? }`。
  接触 API Key，因此**必须验签或用户显式确认**；调用入口沿用现有 `ai/provider.ts` 的 OpenAI 兼容客户端，
  插件只提供 `baseURL` 归一化与请求/响应适配（不接管密钥存储）。
- `kind: 'review-scheduler'`：`schedule(input) -> { dueOn, stability, ... }`。
  纯函数要求：同一输入必须同一输出（不得读时钟/随机/网络）；主程序以 `Math.random` 缺省实现兜底，
  选择器写在 `settings.review.scheduler`，缺省 `'fsrs'`。

---

## 9. 风险 9：官方插件列表可用性

- 列表来自内置的**官方索引 URL**（可配置），但**全部失败都不影响启动**：
  - 启动时不同步等它；`GET /api/plugins/registry` 才去拉，带 10s 超时与磁盘缓存
    （`data/plugin-index-cache.json`，24h 有效）。
  - 拉取失败 → 返回上一次缓存 + `stale: true`，前端提示「离线，显示上次的列表」。
  - 已安装插件的加载、启用、使用**完全不依赖**索引。
- 下载失败（断网/校验不过）→ 安装失败但保留原状，可重试。

---

## 10. 插件形态与目录

```
<dataDir>/plugins/
  <pluginId>/
    plugin.json        # 清单（唯一入口）
    plugin.mjs         # 代码（ESM）
    signature.json     # 可选：{ keyId, alg, value }
    (任意其它文件)
```

`plugin.json`：

```jsonc
{
  "id": "example-oj",              // scoped 也可：@acme/oj-x
  "name": "Example OJ 插件",
  "version": "1.0.0",
  "kind": "platform",              // platform | ai-provider | review-scheduler
  "apiVersion": 1,
  "author": "...",
  "description": "...",
  "main": "plugin.mjs",
  "platform": {                    // kind=platform 时必填
    "meta": { "id": "exampleoj", "name": "Example OJ", "nameEn": "...", ... },
    "color": "#ff8800",
    "hosts": { "example-oj.com": 2000 },
    "autoContinueDelayMs": 60000
  }
}
```

清单的 `platform.meta` 与 `shared/src/platforms/def.ts` 的 `PlatformMeta` **同构**（同一份类型），
所以内置平台的定义可以直接作为插件清单的平台段（内置平台就是这样走同一条注册路径）。

---

## 11. 内置平台怎么走同一条路

新增 `server/src/platform/runtime.ts`：

```ts
export interface PlatformRuntime {
  descriptor: PlatformDescriptor;   // meta + color + hosts + autoContinueDelayMs + origin
  adapter?: PlatformAdapter;        // 提交同步
  bankFetcher?: BankFetcher;        // 题库拉取
  metaFetcher?: MetaFetcher;        // 难度回填
  calendar?: CalendarSource;        // 赛事日历
  participation?: ParticipationSource; // 参赛记录
  statement?: StatementSource;      // 题面抓取
  credentialFields?: CookieFieldDef[];
}
```

- 内置平台：`shared/src/platforms/<id>.ts` 的 `meta/color/hosts/autoContinueDelayMs` 作为描述符，
  服务端 `server/src/platform/builtin.ts` 提供各能力实现（从现有模块搬迁/包装），
  由 `registerBuiltinPlugins()` 一次性注册 —— **与外置插件同一个 `registry.register()`**。
- 外置插件：`plugin.mjs` 导出 `createPlatform(ctx) -> PlatformRuntime` 的等价物，
  注册时补齐 `origin: 'plugin:<id>'`。

本轮的选择：**能力实现按「各平台一个模块」组织，注册中心统一**，而不是把 10 个巨型文件拆散重写。
逐平台的 `switch` 改为查注册表；未能搬迁的能力保留 registry 里的默认回退（与旧行为逐字一致）。

---

## 12. 交付物清单

1. `shared/src/plugin`：插件清单类型 + `PLUGIN_API_VERSION` + 校验（纯函数，可单测）。
2. `server/src/plugins/`：清单校验、签名、安装/卸载/启用、加载器、注册表、官方源、运行时。
3. `server/src/platform/`：平台运行时注册表、内置平台注册、能力接口。
4. `routes/plugins.ts`：`GET /api/plugins`、`GET /api/plugins/official`、`POST /api/plugins/install`
   （本地/官方）、`POST /api/plugins/:id/enable|disable`、`DELETE /api/plugins/:id`。
5. 设置页新增「插件」分区：已安装列表、官方列表勾选安装、本地文件/文件夹安装、卸载、启用停用、
   错误原因展示、敏感信息确认。
6. 客户端运行时平台目录：`/api/settings/platforms` 增补 `name/color`，前端不再依赖打包常量取色。
7. 测试：清单校验、签名、版本、冲突、限速并入、安装/卸载保留数据、内置平台覆盖不变。

---

## 13. 实现落地记录（本轮完成后回填）

### 13.1 新增模块

| 路径 | 作用 |
|---|---|
| `shared/src/plugin/types.ts` | 清单类型、`PLUGIN_API_VERSION`、`validatePluginManifest`、`canonicalJson`（纯函数，跨端共用） |
| `shared/src/plugin/sdk.ts` | 给**插件作者**的结构类型（PluginPlatformModule / PluginAdapter / CreateScheduler…），主程序不引用 |
| `server/src/platform/types.ts` | 平台条目与能力接口（adapter / bankFetcher / metaFetcher / calendar / participation / statement / credentialFields / forwarding / contestIdOf） |
| `server/src/platform/registry.ts` | **唯一的平台注册表**；注册/注销/按 id 查/描述下发；同步适配器视图 |
| `server/src/platform/builtin.ts` | 12 个内置平台的条目组装（与外置插件同构），模块加载即注册 |
| `server/src/platform/runtimeBridge.ts` | 把运行时平台清单注入 DB 层（断循环；未注入时回退打包常量） |
| `server/src/plugins/store.ts` | 插件目录 + `installed_plugins` 表（建表幂等，老库自动补建） |
| `server/src/plugins/loader.ts` | SEA 安全的外部代码加载（`new Function('import')` + file:// URL） |
| `server/src/plugins/signature.ts` | 内容摘要 + Ed25519 验签 |
| `server/src/plugins/trustedKeys.ts` | 内置公钥锚（可用 `ICPC_PLUGIN_TRUSTED_KEYS` 追加） |
| `server/src/plugins/installer.ts` | 官方/本地安装（先校验再原子落地）、卸载（保数据） |
| `server/src/plugins/officialRegistry.ts` | 官方列表（10s 超时 + 24h 磁盘缓存 + 离线 stale） |
| `server/src/plugins/runtime.ts` | 加载/卸载/启停、三类插件注册、确定性冒烟校验、失败隔离 |
| `server/src/routes/plugins.ts` | 插件管理 API |
| `client/src/plugins.ts` | 前端 API 封装 |
| `client/src/pages/plugins/PluginsPanel.tsx` | 「插件」页内容（2026-12 从设置页独立成页） |
| `client/src/platformCredentialFields.ts` | 凭据字段的运行时视图（插件平台由服务端下发） |
| `docs/examples/plugins/example-oj/` | 可运行的示例插件（清单 + 代码 + 说明） |

### 13.2 改造的既有模块（全部改为读注册表）

- `adapters/index.ts`：`initAdapters` 改为调用 `registerBuiltinPlatforms`；适配器注册的唯一入口变成平台注册表。
- `adapters/registry.ts`：平台 id 放宽为 `string`，新增 `registerAdapter/unregisterAdapter`。
- `adapters/syncScheduler.ts`：续拉间隔改由 `autoContinueDelayOf()` 从平台条目取。
- `adapters/vjudgeIdentity.ts`：VJudge 字面量表并入插件声明的 `forwarding`。
- `analysis/difficultyBackfill.ts`：`fetchProblemMeta` 先查平台 `metaFetcher`（插件优先），内置实现保留为 `fetchBuiltinProblemMeta`，通过回调注入断开循环依赖。
- `contests/index.ts`：赛事聚合源改为 `calendarSources()`（注册表现算）。
- `contests/participated.ts`：参赛平台清单 `participatedPlatforms()`（活值）；比赛 id / 链接支持插件钩子。
- `contests/problemStatements.ts`：题面能力（support / extract / 原因）先查平台条目。
- `reviews/scheduler.ts`：排期算法支持插件注册的算法（设置校验同步放宽）。
- `db/settings.ts`：`enabledPlatformIds` 读运行时清单。
- `routes/*`：12 个路由文件的平台校验/清单改为注册表。
- `routes/settings.ts`：`/platforms` 下发 name/color/origin，插件平台附带 credentialFields；`GET /` 下发 pluginProviders 与 reviewSchedulers。
- `index.ts` / `sea.ts`：启动时加载插件（失败不影响启动）、挂载 `/api/plugins`、`/api/health` 回报运行时平台。
- 前端：`platformCatalog(Core)`、`uiPlatform`、`PlatformTag`、`Problems`、`Contests`、`accountScope`、`Settings` 全部改为运行时平台目录。

### 13.3 关于「打包后的核心能否加载外部代码」的最终结论

实验（`data/plugin-lab`，真 SEA 可执行文件）结论不变：**只有动态 `import(fileURL)` 通道可用**。
实现采用 `new Function('u','return import(u)')`，并在加载时附加 `?v=<时间戳>` 查询串
强制刷新 ESM 缓存（否则「重装后仍是旧代码」）。已在真 SEA 产物上验证过该写法可用。

### 13.4 已知边界（本轮不做）

- 插件仅支持 ESM；CJS 插件需要后续用 `createRequire` 补兼容通道。
- 插件市场（第三方源）明确不做（用户要求）。
- 内置 12 个平台仍是「随包内置」，但已走与插件完全相同的注册路径；
  下一轮把它们改成可下载插件，只需把 `builtin.ts` 的组装换成插件清单，调用点一行不用改。

