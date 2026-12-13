# 题库拉取能力与 AtCoder 标签桥

## 各平台能拿到什么就拿什么

| 平台 | 能力 |
|---|---|
| 牛客 | 解析页面算法标签（`a.tag-label[data-id]`，按 `data-problemId` 定位行——页面有 `colspan`，列索引不可靠） |
| 力扣 | 查询补 `nameTranslated`（**中文标签**）+ `acRate` |
| 代码源 | 改走 `GET /p?page=N` + `Accept: application/json`（`pdocs` 含 title/tag/nSubmit/nAccept/difficulty，难度按 Hydro 算法**本地复算**，不再依赖 HTML） |
| 计蒜客 | 解析行内 `problemTags`（`type=difficulty|knowledge` 双类型，难度标签与算法标签分开） |
| 洛谷 | 新增 `luoguTypes` 以支持拉 CF/AT 镜像 |
| QOJ | **不支持拉取题库**（`POST /api/problems/bank` 直接 400：题目列表在 Cloudflare 挑战之后且平台无难度字段） |

## AtCoder 标签桥（`enrichTagsFromLuogu`，默认**关**）

拉洛谷 `type=AT` 镜像（pid `AT_abc300_a` → `abc300_a`）建 `atcoder id → 洛谷标签`。

**覆盖有限**：实测 250 行样本中 139 行命中 kenkoooo 题号，其中仅 **68 行**真的带标签
（自定义比赛号 `AT1202Contest_a` 之类无法映射）→ 不得宣称「全覆盖」。

## 元数据回填（`POST /api/problems/backfill-difficulty`）

- 已扩展到全平台（每平台一个 meta fetcher），目标选择从「difficulty IS NULL」扩展为
  「difficulty / native_difficulty 为空**或** tags 为空」；**QOJ 已纳入**
  （难度由 ICPC/CCPC 公开榜单推导，见 [qoj.md](qoj.md)）。
- **2026-09-27 起按缺口优先级排序**（真缺难度 → 缺标签 → 仅缺原生值），并做两件收敛/省流的事：
  1. **零请求本地推导**（`deriveIdentityNative`）：牛客「难度已有、只缺原生原文」且难度落在
     开区间 (800,3500) 的行，直接由难度回填原生值（同源、无歧义；边界值 800/3500 可能是
     钳位产生的，故不推导）。实测真实库 19,166 个目标里 692 行由此补齐。
     CF 虽然也是 identity 标度，但**故意不本地推导** —— 它走整表拉取，留着这些行才能用
     上游权威值修正历史遗留的过时难度。
  2. **逐题平台的「仅缺原生值」默认跳过**（`deferred`，body `includeNativeOnly: true`
     可强制）：这类题 CF 难度已经有了，逐题平台每行一次请求毫无收益。
     实测洛谷 2,129 行、代码源 249 行、牛客 220 行被跳过，本轮请求量与「真缺口数」成正比
     （洛谷 41 个请求 = 20 题详情 + tag 字典 + C3VK 跳转）。
  3. 整表平台（CF/AtCoder/力扣/计蒜客）单次上限从 2000 放宽到 20000，历史行一轮收敛。
