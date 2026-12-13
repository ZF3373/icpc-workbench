# 洛谷适配器踩坑记录

> 2026-08 实测；难度映射 2026-09-15 重测。非官方 API，平台改版可能随时失效
> （历史上已改过两次：C3VK 反爬、Lentille 迁移）。失效时先查请求头与响应结构。

## 题目页：Lentille 管线

- 题目页已迁移 **LentilleDataResponse** 管线：`_contentOnly=1` 参数**已失效**。
- 必须用请求头：
  - `x-lentille-request: content-only`
  - `Accept: application/json`
  - `Referer: /problem/{pid}`
  - 登录 Cookie（GET 无需 `x-csrf-token`）
- 响应取 `currentData.problem`（兼容 `data.problem` / 顶层 `problem`）。
- `problem.tags` 是 **tag id 数组**（如 P3373 → `[42, 108, 523]`）。
- tag id → 名称：`GET /_lfe/tags`（无需登录），进程内缓存 + 失败 5 分钟退避。
- `record/list` 仍用 `_contentOnly=1` 参数（DataResponse 端点不受 Lentille 影响）。

## C3VK 反爬

- 首请求 302 回自身并下发新 C3VK（5 分钟有效），带新值重试即 200。
- 必须 `redirect: 'manual'` 自行处理，否则无限重定向耗尽 fetch 次数抛 `fetch failed`。

## 状态枚举（2019 改版后）

| 值 | 含义 |
|---|---|
| 12 | AC |
| 13 / 14 | Unaccepted → WA |
| 2 | CE |
| 4 | MLE |
| 5 | TLE |
| 6 | WA |
| 7 | RE |
| 11 / 3 | RE |

## 其他

- 难度映射见 [difficulty.md](difficulty.md)（0–8 共 9 档，0 = 暂无评定）。
- 洛谷 `difficulty=0` 作为**查询参数 = 不筛选**（与缺省、越界 `9` 同义），
  **不能**用来筛「暂无评定」。
- UA 不能含 `python-requests`、不能以 `mozilla/` 开头。
- Cookie 会过期（约数周）：报「Cookie 无效或已过期」时到设置页更新；
  `POST /api/settings/cookies/check` 可预检（适配器 `checkAuth` 请求 `/user/info`）。
- 官方难度是「临时定义」（`help.luogu.com.cn/manual/luogu/problem/difficulty`），
  2026-06 已调整过一版（新增青题「提高」，黑题拆分 NOI / NOI+/CTS 在计划中）
  → **不得把 8 写死为档数上限**；官方定稿后需复核映射值
  （表驱动 + `problems.difficulty_scale`，只改 `shared/src/difficulty.ts` 一处）。
