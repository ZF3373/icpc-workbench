# QOJ（qoj.ac）事实

## 提交同步

- UOJ 系接口，需完整 Cookie + 浏览器 UA，且**必须走 HTTP/1.1**：
  Cloudflare 对 h2 请求恒定下发托管挑战。

## 难度

- **平台自身不提供难度**：UOJ 系数据模型没有难度字段 → 同步路径 `difficulty = NULL`，
  标度 `none`，UI 显示「平台不提供难度」。不猜、不发明。
- **难度改由公开榜单推导**（2026-09-27 新增，`analysis/icpcBoard.ts`，参考 OJ_Insight）：
  - `xcpcrating` 数据集（`problem-catalog.json`）把 `canonicalId: qoj:<id>` 映射到
    赛场键与题号字母（如 `icpc/icpc2026/icpc2026preliminary-1:A`）；
  - RankLand 公开 API（`/api/v2/public/contests` + `/api/v2/public/files/{id}` →
    `cdn.algoux.cn` 的 `*.srk.json`）给出各题过题队伍数与总队伍数；
  - 按 ≤10% / ≤30% / ≤60% 判金/银/铜/铁（与 OJ_Insight `xcpc/rating.rs` 同口径），
    再映射为 CF 1000/1500/2000/2600（标度 `icpc-tier`，粗粒度 ±300–400）；
  - 原生档位与占比一并落库（如 `bronze:1019/2535`），口径变化可重算；
  - 数据源走 **jsDelivr CDN 镜像**（本机 hosts 把 `raw.githubusercontent.com` 指向
    127.0.0.1，直连不可用），ghproxy 兜底；任一环失败即整体降级为「未知」，不阻塞回填；
  - 实测：7 道 QOJ 题里 4 道（icpc2026preliminary-1 的 A/D/F/M）成功推导出档位并补齐标签，
    3 道不在审核目录内保持未知。
- 难度推导出来后这些 QOJ 题**可进入训练计划候选池**（候选池排除 `difficulty IS NULL`，
  未推导到的仍不进入）。
- 覆盖可再扩：`xcpcrating` 目录只覆盖 2021 年起的审核子集，另有 xcpcio `board-data`
  仓库（data 路径需另探）可作补充源。

## 题库拉取

- **不支持**：`/problems` 恒返回 `403 cf-mitigated: challenge`（需 `cf_clearance`），
  即便可访问也无难度 → `POST /api/problems/bank` 对 qoj 明确拒绝（400），前端隐藏该项。
