# 计蒜客练习提交：端点与实测结论

> 2026-09-15 实测。旧适配器只同步比赛内提交；练习提交由
> `settings['jisuanke.practiceSync']` 控制，**默认开启**（只有字面量 `'false'` 才算关闭）。
> 「仅同步最近 N 天」窗口模式**不跑练习段**。

| 用途 | 端点 | 实测结论 |
|---|---|---|
| 登录态 / uid | `GET /api/user/info` | `{uuid, name, ...}` → `studentUuid` 来源 |
| 练习预筛 | `GET /api/problems?page=N&status=` + `passed` 或 `attempted` | **status 过滤生效**：`passed` total=1、`attempted` total=0、`no-attempt` total=3594；**`statuses[]` / `statuses` 参数无效**（返回全量 3595） |
| 单题练习提交 | `GET /api/problem/submissions?problemId=34486&page=1` | `{submissions:[{hashId, language, status:"AC", time:"2026-09-13 12:37:47", usedTime, usedMemory, passedCases, totalCases}], total}`；`studentUuid` **可省**（用登录身份）；时间是**北京时间字符串**，不是 unix 时间戳（复用 `parseJisuankeTime`） |
| 参赛列表 | `GET /api/contests?page=N&hasParticipated=true` | `{contests:[{contestId,title,startTime,...}], totalContests}`（比赛段沿用） |
| 课程/课节提交 | `/api/challenge/submissions?chapterLessonId=&studentUuid=` | 存在于 SPA，**需课程上下文，本期不做**（路径已记录） |

- `problemKey` 用 **`problemIdentifier`**（如 `T1001`），与题库入库键一致
  → 提交与题库行自动合并且难度/标签直接复用；题目 URL `/problem/{identifier}`。
- `externalId` = `hashId`；增量判据：某题第 1 页提交**全部已知且 `total` ≤ 已返回条数**
  → 1 个请求即跳过该题。
- 分批：单次处理题目数上限（默认 40 题）+ 页数上限；**续拉游标编码**：
  负数 = 练习题目序号，正数 = 比赛序号。
- 鉴权仍是 Cookie（`s` + `JSKUSS`），`checkAuth` 未变。
- 难度档位名与洛谷同源（见 [difficulty.md](difficulty.md)）；**level9 不存在**
  （实测 `difficultyType=level9` → total 0）；level8 样本仅 124 题（NOI/CTS/IOI 级），
  不确定性最高。
