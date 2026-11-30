# 四项优化：AtCoder 标签桥 / 能力值修正 / 赛事九平台 / 关注比赛（2026-11-30）

## 背景

对真实库做只读统计后确定四个方向：

1. AtCoder 10 题**全部有难度、0 道有标签**——回填链路 `fetchAtcoderTable` 里 `tags` 写死为 null；
   洛谷 AT 镜像标签桥只在「拉题库」链路存在，回填链路从未用过。
2. 估算能力值的几处设定经推演不合理（见下）。
3. 赛事中心只聚合 CF / AtCoder / 洛谷 / 牛客 / 计蒜客五家。
4. 赛前提醒对所有邻近比赛都弹。

## 一、AtCoder 算法标签经洛谷 AT 镜像补齐

镜像题 `AT_abc300_a` ↔ kenkoooo `abc300_a`。按目标数选路径：

- 目标 ≤ 40 道：**逐题**查 `GET /problem/AT_xxx`（复用 `fetchLgProblemInfo`，自带挑战页处理与 401/403 语义）；
- 目标更多：`/problem/list?type=AT` 列表扫描，全部命中或空页即停（上限 60 页）。

**实测**（真实库 10 道，全是 abc445–abc459 新题）：

| 方案 | 耗时 | 补上标签 |
| --- | --- | --- |
| 列表扫描 | 343.6s（翻满 60 页，新题在列表末尾，早停触发不了） | 9 / 10 |
| 逐题查询 | **43.4s** | 9 / 10 |

镜像题存在但洛谷没打标签 / 无该镜像题 → 标签保持空并记 `tags` 负缓存；洛谷风控或不可用 → 静默跳过，
难度回填照常。顺带修正了 9 道题的旧难度映射值（`repaired: 9`）。

牛客 405 题 / 代码源 210 题「有难度无标签」属于从未跑过回填（`gap_state` 全空），链路本就支持
（牛客 `parseNcSearchRow` 解析 `.tag-label`、代码源 Hydro 整表），点一次「一键回填」即可。

## 二、估算能力值：四处设定修正（`today/ability.ts`）

| 设定 | 原值 | 问题 | 现值 |
| --- | --- | --- | --- |
| 老 AC 权重下限 `WEIGHT_FLOOR` | 0.25 | 两年前的 AC 仍占 1/4 权重，新证据拉不动 | **0.08** |
| 升向校准步长 | 全额 | 与锚点差 600 时一步走太多 | 超过 `STEP_REFERENCE_GAP=300` 的差距按 300/gap 打折（降向不变） |
| `context` 为 null 的 AC | 一律按 practice 降权 | 库内 984 条 context 全 null，比赛 AC 被当成练习 | 按 `participated_contests` 的 `official_window=1` 时间窗推断；平台无窗口 → null 不降权 |
| 60 天窗口无样本 | `samples: 0` | 明细显示 0 样本但仍有数值，无法解释 | 回退全时段样本，`estimateBreakdown` 新增 `fallback / samplesAllTime / contestSolves / practiceSolves / unknownContextSolves` 并在文案透出 |

曾尝试对校准步长双向归一，测试发现「20 次失败 gap −180 只走 −108」削弱了降向，改为只作用于升向。

## 三、赛事中心：五平台 → 九平台

新增代码源与 LeetCode；DashOJ 改为复用共享的 Hydro 解析（导出签名不变）。

- **代码源** `https://bs.daimayuan.top/contest?page=N` + `Accept: application/json`：Hydro 结构（`tpcount:5`），
  新建 `contests/hydroContest.ts`（`parseHydroContestPage / toHydroContest / classifyDaimayuanContest`）与
  `daimayuanContests.ts`（取 2 页，id `dmy-<docId>`）。
- **LeetCode** `https://leetcode.cn/graphql` 的 `contestHistory(pageNum: N)`：倒序含未来场次，不接受
  page/limit 参数（`contestSchedule` / `upcomingContests` 不存在）。新建 `leetcodeContests.ts`
  （取 2 页，id `lc-<slug>`，`originStartTime` 优先于 `startTime`，秒→毫秒；双周赛先判——「双周赛」
  标题含「周赛」子串）。
- `contests/index.ts` 改为 `SOURCES` 数组（9 平台，顺序与 failures 回填一致）；客户端下拉加代码源 / LeetCode。
- 曙梦 `oj.shumeng.tech/contest` 需登录，不接。

E2E 实测聚合 22 场无 failures，daimayuan 1 场 upcoming。

## 四、关注比赛：只对已关注的比赛提醒

- 新表 `contest_follows(user_id, contest_key PK, platform, name, start_time_ms, duration_min, url, created_at)`
  + `idx_contest_follows_start`；新建 `contests/follows.ts`。
- API：`GET /api/contests/follows`、`GET/PUT/DELETE /api/contests/follows/:key`；`PUT` 校验 key 格式
  `^[a-z]+-[\w.-]{1,120}$`、body.id 一致、platform 合法、时间格式。聚合 `GET /api/contests` 响应附带
  `followed: string[]`，并在日历到手后 `syncFromCalendar + pruneFollows`。
- 客户端：`ContestReminder.tsx` 改为每分钟只读 `/api/contests/follows`，用 `reminderDue` 判定窗口；
  `contestsView.ts` 新增 `ContestTab 'followed'`、`FollowedContestView`、`visibleFollows`（30 天内结束保留、
  时间待定排最后）；`Contests.tsx` 加「我关注的」页签与日历 ★/☆ 关注按钮（乐观更新 + 失败回滚）；
  设置页提醒说明改为「只对已关注比赛提醒」。

## 验证

- server：typecheck 通过、1759 测试全过、lint 0 错误
- client：typecheck 通过、731 测试全过、lint 0 错误
- 新增测试：`contest-follows`（5）、`contest-sources-new`（4）、client `contestFollows`（5）；
  `ability` +5（共 33）、`difficulty-backfill` 标签桥 3 个（共 58）

## 已知边界

- AtCoder 标签覆盖率受洛谷镜像收录范围限制，洛谷自定义比赛号（`AT1202Contest_x`）无法映射。
- `ability.state` 为旧版格式（无 `totalRatedContests`），`getAbilityState` 已按 0 兼容；override 1400 仍生效。
- 库内 984 条提交 `context` 全 null：CF 适配器已修复并有 `backfillContext` 自愈，需重新同步 CF 才回填。
