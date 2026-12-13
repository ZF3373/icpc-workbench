# 平台难度表示与统一标尺

> 2026-09-15 实测（牛客值域规则 2026-09-27 纠正）。改动难度 / 适配器前必读。

**唯一真源：`shared/src/difficulty.ts`**。适配器只负责给出平台**原生原文**，
统一调用 `difficultyFields()` / `toCfRating()` 得到 CF rating；代码库内**不再有第二份
映射表**，平台改档只需改这一个文件。测试：`server/test/difficulty.test.ts`。

## 各平台映射表

| 平台 | 原生字段 | 实测值域 | 映射到 CF rating（800–3500） | 实测依据 |
|---|---|---|---|---|
| codeforces | `problem.rating` | 800–3500，步长 100 | 原值（参考标尺） | 官方 API `problemset.problems`：11401 题 / 11102 有 rating |
| luogu | `problem.difficulty` | **0–8 共 9 档**（0 = 暂无评定） | **800/1000/1500/1800/2200/2400/2600/3400**（取实证各档中位数），0 → null | **737 对实证**：洛谷 `problem/list?type=CF`（10984 道 CF 镜像题）× CF API 按题号对齐；各档中位数与官方公布区间自洽 |
| atcoder | kenkoooo `problem-models.json` 的 IRT `difficulty`（**无官方难度**） | −10000…4383；p50 1317；565 题 `is_experimental`、286 题无值 | 锚点**分段线性**插值，两端钳位 | **349 对实证桥**：洛谷 `type=AT` 镜像（8098 题）× kenkoooo，各洛谷档的 kenkoooo 中位数 ↔ 该档 CF 中位数 |
| nowcoder | 题库页「难度」列 | 200–3400（实测 300 行样本），**非整百分值普遍存在** | 原值**直接使用**并钳到 [800,3500]；`0`/空 → null | 官方出题规范直接以 CF rating 规定难度；`parseNowcoderScore` 只做值域校验 |
| leetcode | `difficulty` = EASY/MEDIUM/HARD | 3 档（4443 题） | 1000/1500/2100（面试导向，启发式，无官方对照表） | GraphQL `problemsetQuestionList` 结构实测 |
| jisuanke | `difficultyType` = level1…level8 | 8 档，题量 685/675/857/297/306/294/323/124 | 与洛谷**同一张表**（档位名同源一一对应）；非 `levelN` → null | i18n 字典用洛谷档位名（中文）与 CF 称号（英文）；通过率交叉校验一致 |
| daimayuan | 题目难度 = `pdoc.difficulty`，为 0 时用 Hydro 算法 | 1–10 | 800/900/1000/1200/1400/1600/1800/2000/2200/2400 | Hydro `difficultyAlgorithm` 逐字复算：`round(10 − 13·s·acRate)`；实测与站点显示 441/466 一致（25 处差异均为站点手工设定优先） |
| qoj | **无难度字段**（UOJ 系数据模型） | — | **恒 null**，标度 `none`（榜单推导见 [qoj.md](qoj.md)） | 平台确无难度 |

## 关键结论与陷阱

- **AtCoder 与 CF 不是加常数**：低段差约 +550、中段约 +100、高段趋于相等
  → 必须分段线性（代码里超上端是**沿最后一段斜率外推再钳位**，不是直接返回 3400）。
- **洛谷难度是官方「临时定义」**：`help.luogu.com.cn/manual/luogu/problem/difficulty`
  明确标注「临时难度定义」，2026-06 已调整（新增青题「提高」，官方 CF 区间
  青 ≈2000-2400 / 蓝 ≈2300-2700 / 紫 ≈2700-3100，区间互相重叠），黑题拆分
  （NOI / NOI+/CTS）也在计划中 → **不得把 8 写死为档数上限**；官方定稿后映射值需复核
  （表驱动 + `problems.difficulty_scale` 使重算成本可控）。
- 洛谷 `difficulty=0` 作为**查询参数 = 不筛选**（与缺省、越界 `9` 同义），
  **不能**用来筛「暂无评定」。
- 计蒜客档位名与洛谷同源，但 **level9 不存在**（实测 `difficultyType=level9` → total 0）；
  level8 样本仅 124 题（NOI/CTS/IOI 级），不确定性最高。
- **牛客约 20% 题目（多为新题）无难度分** → 显示「未知」；回填管线会重试但仍可能长期为空。
- **QOJ 平台自身无难度字段**，但难度可由公开榜单推导（`icpc-tier`，2026-09-27 起）；
  推导到的题因此**可以进入训练计划候选池**，未推导到的仍是「未知」且不进入。
- **Codeforces gym / 官方 Unrated 无公开难度**：实测题库接口不含 gym、洛谷不镜像 gym 题
  → 这类题保持「未知」。
- 映射为**近似值**（一般 ±100–200；QOJ 档位只有 4 档，约 ±300–400），
  用于训练推荐与弱项分档足够，**不作为精确评级**。
- 原生值一并落库：`problems.native_difficulty`（原文如 `4` / `level6` / `HARD` / `1545`）
  + `problems.difficulty_scale`（标度名），由 `importService` / `bankService` /
  `difficultyBackfill` **三条写库路径**统一写入。
