# official-plugins

ICPC 备赛工作台的**官方插件源码**。这里的每个目录是一个插件，打包、签名后发布到官方插件仓库
[ZF3373/ICPCWorkbench-plugins](https://github.com/ZF3373/ICPCWorkbench-plugins)。

## 目录

```
common/          各插件共用的胶水
  throttle.ts    插件自带的按域名节流 fetch（适配器接口里没有 fetch 参数）
  meta.ts        难度回填 metaFetcher：Codeforces / AtCoder / 洛谷 / 牛客（与 difficultyBackfill.ts 同源）
  metaExtra.ts   难度回填 metaFetcher：力扣 / 计蒜客 / 代码源 / DashOJ / 曙梦（整表）与 QOJ（ICPC/CCPC 榜单）
  statement.ts   题面提取（AtCoder / 洛谷；与 problemStatements.ts 同源）
  qojTransport.ts QOJ 专属传输层：强制 HTTP/1.1 + 按域名节流（单例，同步与回填共用一个节奏桶）
  shims/         打包时替换「依赖主程序运行时」的服务端模块（见下）
codeforces/      entry.ts（入口）+ plugin.json（清单）
atcoder/
luogu/
nowcoder/
daimayuan/  dashoj/  jisuanke/  leetcode/  pta/  qoj/  shumeng/  vjudge/
icpc-feature-virtual-contest/
                 功能插件示例：虚拟参赛（entry.ts + ui.ts + plugin.json）
dist/            构建产物（已签名的插件目录、zip、index.json）—— 不要提交
```

## 插件类型

| kind | 说明 |
| --- | --- |
| `platform` | OJ 平台：同步适配器、题库、难度回填、日历、题面等能力 |
| `feature` | 功能模块：宿主提供入口插槽与浏览器端 UI 运行框架，插件自带 `main`（服务端接口）与 `feature.ui`（浏览器 ESM 界面）。`feature.surfaces` 决定入口出现在哪里（如赛事中心的页头与已结束比赛卡片）。 |

功能插件的浏览器端 UI 由 `ui.ts(x)` 打包成单文件 ESM，必须导出
`mount(container, context)`，可选导出 `unmount(container)`；样式、依赖与状态都由插件自己负责。
服务端接口挂在 `/api/features/<feature.id>/*`，由插件 `createFeature()` 返回的 `handle()` 处理。

### shims：为什么这三个模块要换掉

| 被替换的服务端模块 | 原因 | 垫片 |
| --- | --- | --- |
| `adapters/qojAgent.ts` | 壳内 WebView 的任务队列在主程序里（壳只来主程序领任务），插件只能经 `ctx.shell` 转调；适配器用 `instanceof AgentUnavailableError` 判定「代理不可用 → 回退直连」，跨边界后要按 `name` 重新包成插件自己的类 | `shims/qojAgent.ts` |
| `platform/index.ts` | `vjudgeIdentity.ts` 要问「本应用有没有接入这个 OJ」，插件拿不到平台注册表，由 `ctx.listPlatforms()` 给最小信息（id + VJudge OJ 字面量） | `shims/platformRegistry.ts` |
| `knowledge/store.ts` | `analysis/icpcBoard.ts`（QOJ 难度推导）用它取用户数据目录写缓存，插件用 `ctx.dataDir` | `shims/dataDir.ts` |

垫片缺了源码用到的导出时 esbuild 会直接报「No matching export」让构建失败 —— 宁可构建时炸，
也不要装上后运行期才发现。

## 构建、签名、自检

在仓库根目录：

```bash
npx tsx server/scripts/build-official-plugins.ts --key <私钥.pem>
# 只构建部分插件（索引会保留未重建插件的既有条目）
npx tsx server/scripts/build-official-plugins.ts --key <私钥.pem> --only qoj --only vjudge
```

脚本对每个插件依次做：清单校验 → esbuild 打成单文件 `plugin.mjs`（ESM，不留对主程序源码目录的引用；
功能插件额外把 `ui.ts(x)` 打成一个浏览器 ESM `ui.js`）→ 用私钥签名 → 用主程序同一套验签逻辑复核
（验不过直接失败）→ 动态加载产物调 `createPlatform()` / `createFeature()` 并断言能力 → 打 zip →
写出 `dist/index.json`（含 sha256 / size）。

私钥只放在发布机上（`--key` 或环境变量 `ICPC_PLUGIN_SIGNING_KEY`），不要写进仓库。

## 发布

1. 在官方插件仓库为每个插件建 Release（标签 `<插件 id>-v<版本>`），上传 `dist/<id>-<version>.zip`：
   `gh release create icpc-oj-qoj-v1.0.0 dist/icpc-oj-qoj-1.0.0.zip --repo ZF3373/ICPCWorkbench-plugins --title "QOJ v1.0.0" --notes "..."`
2. 把 `dist/index.json` 的内容提交到官方仓库的 `index.json`（main 分支根目录，GitHub Pages 直接提供）。
3. 核对：从 `https://zf3373.github.io/ICPCWorkbench-plugins/index.json` 取到的条目里，下载链接应能下载到
   sha256 / size 一致的包。

## 能力对照

| 插件 | 平台 id | 同步 | 题库 | 难度回填 | 日历 | 题面 | 凭据 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `icpc-oj-codeforces` | `codeforces` | 官方 API | 全量题库 | 整表 | 有 | 不可抓（Cloudflare） | 无 |
| `icpc-oj-atcoder` | `atcoder` | 镜像 + 可选官网直连 | 全量题库 | 整表 | 有 | 可抓 | `REVEL_SESSION`（可选） |
| `icpc-oj-luogu` | `luogu` | Cookie | 分页题库 | 逐题 | 有 | 可抓 | `_uid` + `__client_id` |
| `icpc-oj-nowcoder` | `nowcoder` | 公开接口 | 分页题库 | 逐题 / 整表 | 有 | 需登录（gated） | 无 |
| `icpc-oj-daimayuan` | `daimayuan` | Cookie | 整表（Hydro） | 整表 | 有 | 不支持 | `sid` |
| `icpc-oj-dashoj` | `dashoj` | 公开接口 | 整表（Hydro） | 整表 | 有 | 不支持 | 无 |
| `icpc-oj-shumeng` | `shumeng` | Cookie（可由凭据反查账号） | 整表（Hydro） | 整表 | 无 | 不支持 | `sid` |
| `icpc-oj-jisuanke` | `jisuanke` | Cookie（按参赛逐赛拉取） | 分页题库 | 整表 | 有 | 不支持 | `s` + `JSKUSS` |
| `icpc-oj-leetcode` | `leetcode` | Cookie | 分页题库 | 整表 | 有 | 不支持 | `LEETCODE_SESSION` + `csrftoken` |
| `icpc-oj-pta` | `pta` | 公开题集免 Cookie（Cookie 扩展「我加入的题集」） | 公开题集 | 无（公开题集难度恒为 0） | 有 | 不支持 | `PTASession`（可由凭据反查账号） |
| `icpc-oj-qoj` | `qoj` | Cookie + UA（提交页经壳内 WebView 同源抓取） | 无 | ICPC/CCPC 榜单 | 无 | 不支持 | 会话 + `cf_clearance` + 浏览器 UA |
| `icpc-oj-vjudge` | `vjudge` | 公开接口（记录经壳内 WebView 同源抓取） | 无（转发站） | 无（难度回原站查） | 无 | 不支持 | 无 |

## 已知限制

- **与内置平台同 id**：插件的平台 id 就是主程序内置平台的 id。按设计，插件不得占用内置平台 id，
  因此要等主程序移除对应内置平台后才能安装（当前版本会以 `PLUGIN_PLATFORM_CONFLICT` 拒绝）；
  站点限速登记同理（域名已被内置平台登记时插件不得覆盖）。
- **AtCoder 标签恒为 null**：内置实现的难度回填会借洛谷 AT 镜像题补算法标签，那条链路要请求
  `www.luogu.com.cn`，而该域名由洛谷插件登记（两个插件不能声明同一域名），因此未接入。
- **参赛记录**：清单里声明了 `participation`，但主程序的参赛推导目前只覆盖内置平台，插件平台暂不会
  生成「参加过的比赛」；`contestIdOf` / `contestUrl`（计蒜客、QOJ 声明了）已由主程序按插件声明生效。
- **题单链接识别**：主程序按「运行时已加载的平台」门控——装了插件才认该平台的链接与题号，卸载后立即失效；
  插件可选实现 `parseProblemUrl(url)` 自定义特殊链接形态，未实现时按清单里的 `hosts` / `homepage`
  域名 + 通用题目路由兜底（现有 13 个官方插件都走兜底，尚未声明该能力）。
- **适配器请求走插件自带的节流层**，与主程序的全局节流表是两套状态（题库 / 日历 / 回填三条链路
  仍用主程序传入的节流 fetch）。QOJ 的直连回退与难度回填共用 `qojTransport.ts` 的单例节奏桶。
- **QOJ / VJudge 依赖桌面壳**：`ctx.shell` 只在桌面版存在。Docker / 网页版拿不到它 —— QOJ 会回退到
  「Cookie + UA 直连」（能否过 Cloudflare 由站点决定），VJudge 的记录接口与原站提交号去重会直接跳过
  并给出引导文案。
- **VJudge 原站提交号由插件自己补**（v1.0.2 起）：详情返回的 `runId` 必须与请求一致、原站号需通过
  占位值过滤，且只有成功结果进进程内缓存（网络失败不会永久记成「没有原站号」）。主程序不再对特定
  插件版本做条件替换。
- **VJudge 只认官方插件登记的 OJ 字面量**：`ctx.listPlatforms()` 提供运行时平台 id 与转发字面量，
  第三方插件声明的自定义 `forwarding.vjudgeOj` 不会被 VJudge 插件看到。
