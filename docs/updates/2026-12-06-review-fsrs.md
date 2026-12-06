# 复习库支持可选的 FSRS 排期算法（issue #76）

## 需求

> 目前复习库采用固定间隔阶梯调度方式。想请问作者是否考虑引入 FSRS 作为**可选的**复习调度算法？
> 相比现有的固定间隔阶梯，FSRS 可以根据历史复习反馈、记忆稳定性和目标记忆保留率动态调整复习间隔。

参考：[FSRS 算法文档](https://github.com/open-spaced-repetition/awesome-fsrs/wiki/The-Algorithm) ·
[ts-fsrs](https://github.com/open-spaced-repetition/ts-fsrs)

## 结论：可选，而不是替换

阶梯与 FSRS 并存，在 **设置 → 复习调度** 二选一，默认仍是阶梯（老用户升级后行为不变）。
理由是两者服务的心态不同：阶梯「可解释」——第几档、下次几天，一眼看懂，适合把复习库当成
每日清单用的场景；FSRS 更「准」，代价是排期天数不再落在熟悉的 3/7/14/30 上。

## 为什么内联实现，而不是直接依赖 ts-fsrs

| 方案 | 问题 |
| --- | --- |
| 服务端依赖 `ts-fsrs` | 服务端要打成 SEA 单文件可执行程序（`server/scripts/build-exe.mjs`），多一个运行时依赖就多一份构建/体积负担；且 v6 起与 `@open-spaced-repetition/srs-kit` 捆绑，体积不小 |
| 只在服务端实现 | 复习库按钮要**预览**「困难/掌握/轻松各排到几天后」，前端得再写一份，两份公式迟早对不上 |
| **内联到 `shared/src/fsrs.ts`（采用）** | ~150 行纯函数，前后端同一份 import；权重与 ts-fsrs v5 的 FSRS-6 `default_w` 逐位一致，日后要换成真正的 ts-fsrs 只替换这个文件，调用方不动 |

刻意不实现的部分：minutes 级 learning/relearning steps（本项目复习粒度是天）、interval fuzz
（到期日必须可解释、可复现，随机抖动会让今日训练/日历/复习库三处口径对不上）。

## 三个按钮怎么映射到 FSRS 的四个评级

FSRS 有 Again/Hard/Good/Easy 四档，复习库只有三个按钮，必须放弃一个：

| 按钮 | FSRS 评级 | 理由 |
| --- | --- | --- |
| 困难 | Again（1） | 语义就是「没记住」，且与既有 `review_events` 的失手（lapse）统计同口径 |
| 掌握 | Good（3） | 正常想起来 |
| 轻松 | Easy（4） | 记得很牢，额外加成 |
| —（不提供） | Hard（2） | 它在 FSRS 里是「勉强想起来的**通过**档」，硬塞一个按钮会让「困难」这个既有统计口径失真 |

## 状态与数据

`review_items` 增加两列（可空）：

| 列 | 含义 |
| --- | --- |
| `stability` | 记忆稳定度（天）：可提取概率掉到 90% 所需时间。NULL = 还没在 FSRS 模式下复习过 |
| `difficulty` | FSRS 记忆难度 1–10。**注意与 `problems.difficulty`（题目平台难度）同名**，投影时必须起别名（`fsrs_difficulty`），否则前者会被后者覆盖，界面上的题目难度会悄悄变成记忆难度 |

`review_events` 增加三列：`scheduler`（当时生效的算法）、`stability_after`、`retrievability`
（复习当时的可提取概率）。没有这三列，「这次为什么排到 37 天后」事后无从解释。

`stage` 列保留并继续维护（FSRS 下用 `stageForIntervalDays` 按实际间隔回查最近档位）：
「第 N 档」仍是界面与汇总里的展示口径，也是切回阶梯算法时的接手点。

## 切换语义：不重排已有到期日

切换算法**只影响之后的反馈**。任何一次「切换即重排」都会让已排好的日历整体抖动——
用户点下开关时想的是「以后按这个排」，不是「把已有复习全部重算」。FSRS 状态在
**下一次反馈**时初始化（首次复习 = 初始稳定度），因此从阶梯切过来不会丢历史：
`review_events` 还在，失手次数照常统计。

## 实现

| 文件 | 作用 |
| --- | --- |
| `shared/src/fsrs.ts` | FSRS-6 纯算法：遗忘曲线、初始/后续稳定度、难度、间隔反解、三档预览、按钮映射 |
| `server/src/reviews/scheduler.ts` | 设置读写（`review.scheduler` / `review.fsrs.retention` / `review.fsrs.maxInterval`）+ `scheduleNextReview` 两条算法分支的唯一出口 |
| `server/src/reviews/schedule.ts` | 新增 `stageForIntervalDays`（天数 → 最近档位，取「不小于」） |
| `server/src/routes/reviews.ts` | `GET/POST /api/reviews/scheduler`；反馈路由改走 `scheduleNextReview`，日志写 `scheduler/stability_after/retrievability` |
| `server/src/reviews/query.ts` | 投影带出 `scheduler / stability / memoryDifficulty / preview`（预览间隔服务端一次算好，前端只查表） |
| `client/src/pages/settings/ReviewSchedulerCard.tsx` | 设置卡：算法切换、目标保留率、最长间隔 |
| `client/src/reviewDue.ts` | `feedbackMeta(scheduler)` 两套按钮文案、`scheduleMeta` 档位/稳定度表述、`feedbackTip` 预览天数 |
| `server/src/mcp/tools.ts` | MCP 新增 `get_review_scheduler` / `set_review_scheduler` |

## 效果（模拟：每次都按到期日复习，连点「掌握」）

| 第几次 | 下次间隔 | 稳定度 |
| --- | --- | --- |
| 1 | 2 天 | 2.3 |
| 2 | 11 天 | 11.0 |
| 3 | 46 天 | 46.3 |
| 4 | 163 天 | 162.7 |
| 5 | 365 天（封顶） | 496.6 |

同一状态下点一次「困难」：稳定度从 4997 天回落到 12 天，下次 12 天后再来——
惩罚力度随记忆强度自然缩放，而不是阶梯那样固定退两档。

目标保留率对复习量的影响（稳定度 30 天、难度 5 的同一记忆状态）：

| 目标保留率 | 下次间隔 |
| --- | --- |
| 0.80 | 282 天 |
| 0.85 | 162 天 |
| 0.90（默认） | 85 天 |
| 0.95 | 34 天 |

## 测试

- `server/test/reviews-fsrs.test.ts`（新增 16 项）：曲线在 t = S 处正好 0.9、初始状态递增、
  答对拉长/忘记缩短、最长间隔与保留率被尊重、三档预览与落库评级一致、设置读写与非法值拒绝、
  路由往返、**阶梯行为一字未改**、切换不重排、日志三列落库、列表带出预览。
- 全量：服务端 1780 项、前端 736 项全部通过；两端 `tsc --noEmit` 与 `oxlint` 干净。
