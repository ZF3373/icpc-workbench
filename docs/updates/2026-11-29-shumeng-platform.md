# 曙梦 OJ 平台接入

日期：2026-11-29

## 背景

曙梦 OJ（[oj.shumeng.tech](https://oj.shumeng.tech)）面向清华 826《数据结构》辅助练习、
CSP/CCSP 真题复刻、清华/华东师大等高校机试真题，题目按「训练题单」组织。
此前这些提交只能手动导入；本次接入为正式平台（同步 + 题库 + 难度 + 链接识别）。

## 实测结论（2026-11-29，线上真实响应）

| 接口 | 匿名 | 说明 |
| --- | --- | --- |
| `GET /` | ✅ | 页面 `data-app="Hydro"`，确认基于 Hydro OJ 搭建 |
| `GET /p?page=N` + `Accept: application/json` | ✅ | `{ pcount: 450, ppcount: 9, pdocs: [...] }`，每页 50；题目含 `docId` / `pid` / `title` / `tag` / `nSubmit` / `nAccept` / `difficulty` |
| `GET /record?uidOrName={user}&page=N` | ❌ | 返回 `200 {"url":"/login?redirect=..."}`，评测记录仅本人可见 |
| `GET /p/{pid}` | ✅ | 题目页公开可访问（`AAA1000`、`thu1001` 均可） |

与代码源 / DashOJ 同为 Hydro 系，数据通道一致；关键差异只有两步：

1. **记录必须登录**：因此 `sync = cookie`，账号级凭据为会话 `sid`（与代码源同名）；
2. **题号必须用语义 pid**：记录的 `rdocs[].pid` 是数字 `docId`，站点题号在
   `pdict[docId].pid`（Hydro `PROJECTION_LIST` 明确包含 `pid` 字段）。
   落库、题目页、题单导入统一用 `pid`；只有缺失时才回退 `docId`。
   若用 `docId` 落库，同步行会与题库行（`AAA1000`）分裂成两道题。

## 实现

- **适配器** `server/src/adapters/shumeng.ts`：`/record` JSON 分页 → Hydro STATUS 数字枚举映射 →
  合并 `pdict` 取 `pid`/标题 → 时间优先 `judgeAt`、回退 ObjectId 前缀；
  缺 Cookie 给出可读引导，登录失效归 `auth_expired`，非 JSON 归 `schema_changed`；
  `checkAuth` 按账号访问「自己的记录页」验证 `sid`。
- **平台定义** `shared/src/index.ts`：`PlatformId` 新增 `shumeng`，`PLATFORMS` 登记
  `name=曙梦OJ`、`sync=cookie`、`hasBank=true`、`difficultyScale=hydro-1-10`。
- **凭据** `shared/src/credentials.ts`：`sid` 一项（支持整段 Cookie 自动分派）。
- **题库** `fetchShumengBank`（`adapters/problemBank.ts`）：与 DashOJ 共用抽出的
  `fetchHydroBank` 分页/增量逻辑；题号取 `pid`，URL `/p/{pid}`，增量游标仍按 `docId`。
- **难度** `shared/src/difficulty.ts`：与代码源/DashOJ 共用 Hydro 1-10 → CF rating 表；
  回填登记 `PLATFORM_LIMITS` / `TABLE_FETCHERS` / 成本顺序（约 3 秒，450 题 9 页，命中即早停）。
- **调度与限速**：同步间隔 24h、自动续拉 120s、`oj.shumeng.tech` 域名下限 1500ms、
  同步进度按该域名统计请求数。
- **链接与源码**：`oj.shumeng.tech/p/{pid}` 可被题单/复习链接识别；提交详情页
  `/record/{ObjectId}`；源码抽取按 Hydro 内嵌 JSON 的 `code` 字段。
- **桌面登录**：`shell_auth.rs` 增加登录窗规格（抓 `sid` 后自动保存）。
- **MCP**：题库工具的平台枚举加入 `shumeng`（其余平台清单由 `PLATFORMS` 派生）。

## 取舍与未做

- **不做赛事日历接入**：站点有比赛，但本次目标是「刷题记录 + 题库」；赛事源需另测
  `/contest` 的分页与状态字段，未纳入，避免半成品出现在赛事中心。
- **不猜难度**：提交载荷不含难度；题库/回填按 Hydro 算法（站点手工值优先）补齐，
  无提交统计时保持未知。
- **增量仍按 docId**：`pid` 是语义题号、不保证单调；「新题追加在尾部」这一物理顺序
  由 `docId` 表达，因此游标继续用 `docId`，避免把语义题号当排序键。

## 应用内登录与自动识别账号（2026-11-29 补充）

### 为什么能自动识别

Hydro 的每个页面都由服务端按当前会话渲染一段 `window.UserContext`（实测游客首页）：

```js
window.UserContext = '{"_id":0,"mail":"Guest@hydro.local","uname":"Guest","role":"guest","authn":false,...}';
```

登录后同一字段变成真实 `_id` / `uname` / `authn:true`。因此不需要额外的「当前用户」API，
只要带着 Cookie 打开任意页面（这里用首页）解析这段 JSON 即可：

- `_id > 0` 且 `uname` 非空且不为 `Guest` → 已登录，`handle = uname`；
- 否则判为游客会话。**抓到 `sid` 不等于登录成功**（过期/伪造 Cookie 同样会渲染游客上下文），
  完成判据必须是 identify 成功。

`handle` 取 `uname` 而不是 `_id`：`/record?uidOrName=` 两者都接受，用户名对人类可读，
设置页不会显示一串用户不认识的数字；`_id` 只用于「是否登录」的判定。

### 流程

1. 设置页点「在应用内登录曙梦 OJ」→ 壳打开 `https://oj.shumeng.tech/login`（直接到登录页）；
2. 用户在窗口里正常登录；壳每 3 秒读一次 Cookie store，拿到 `sid`；
3. 壳每 10 秒调一次 `POST /api/settings/cookies/identify`（带 `sid=...`）；
4. identify 成功后，壳**先绑定账号再推凭据**（顺序不能反：账号槽位只对已绑定账号开放），
   登录窗提示「已自动绑定账号 xxx」，用户不用填用户名；
5. 网页版没有壳时，账号卡片仍会出现「识别账号」按钮（`PLATFORMS.shumeng.identify = true`
   决定渲染），用已保存/刚填的 Cookie 反查并填入账号名。

### 测试

- `parseHydroUserContext`：游客/登录两种 HTML、结构缺失、JSON 损坏、字符串未闭合；
- `isLoggedInHydroUser`：`_id=0`、`uname=Guest`、空值均判 false；
- `identify`：登录态返回 `handle/nickname`，游客会话明确拒绝，无 Cookie 给引导；
- 平台元数据与适配器能力一致性：`PLATFORMS.shumeng.identify === true` 且适配器实现 `identify`；
- 线上匿名校验（2026-11-29）：伪造 `sid` 返回「当前是游客会话」，不会误绑定。
