# 同步语义与后台分批续拉

## 同步语义

- 换账号（handle 变化或 `last_sync_at` 为 NULL）→ 强制全量重拉 + 同事务清空旧数据；
  拉取失败**绝不丢旧数据**。
- 同 handle 首次成功同步会覆盖该平台手动导入数据（以平台数据为准）。
- 后台续拉：截断（`sync_truncated=1`）后按平台节奏自动续拉，默认 6 轮，可取消。

## 后台分批续拉（`adapters/syncScheduler.ts`）

- **触发**：`syncPlatform` 结束时 `truncated === true` 且触发来源为 `manual | all | retry`
  （**不含** `days` 窗口，也不含 `auto`——续拉自身再截断不注册，避免无限续拉），
  且平台未禁用、账号未变更。
- **平台节奏**（间隔）：`codeforces 20s / atcoder 60s / luogu 45s / nowcoder 90s /
  jisuanke 90s / daimayuan 60s / leetcode 60s / qoj 90s`。
- **轮数上限**：`settings['sync.autoContinueRounds']`，默认 **6**（0 = 关闭，
  合法范围 0–50，脏值回退默认 6）。
- **互斥/抢占**：同平台同时只允许一个同步在跑；用户手动点同步会**取消该平台待执行的续拉**
  （抢占）。
- **每轮复查账号绑定**：`handle` 与当前绑定不一致 → 直接丢弃该任务
  （否则旧 handle 的一轮会把用户刚做的改绑静默回滚并清空新账号数据）。
- 任一轮失败（尤其 `auth_expired` / `rate_limited`）→ 立即停止该平台续拉；
  **进程内实现：服务重启后续拉计划丢失**，补全游标 `backfill_page` 已持久化，
  用户再点一次同步即续上。
- **可取消**：`POST /api/sync/auto-continue/cancel`（body `{platform}`）；
  **可见性**：`GET /api/sync/status` 每平台给出
  `autoContinue: { platform, round, maxRounds, nextAt, running }`（无排期为 `null`），
  `sync_runs.triggered_by` 记为 `auto`。
