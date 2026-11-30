# 曙梦 OJ：题目难度映射与题目标签归一（2026-11-30）

## 背景

2026-11-29 接入曙梦 OJ 时，难度与标签先复用了现有 Hydro 通路：

- 难度沿用代码源/DashOJ 的 `HYDRO_LEVEL_TO_RATING`（1→800 … 10→2400）；
- 标签走 `purifyTags`（噪声过滤 + 同义词归并），但没有针对曙梦题库做词表校准。

本次拉取线上全量 450 题（`GET /p?page=1..9`，`Accept: application/json`）做分布核对后，
发现两处需要单独处理。

## 一、难度：曙梦 1-10 是手工档位，不能共用代码源线性表

### 实测

对 450 题逐题比较站点 `difficulty` 与本地按 `nSubmit/nAccept` 复算的 Hydro
`difficultyAlgorithm`：

- 完全一致：27 / 450（6.0%）；
- 不一致：423 / 450。

说明曙梦的 `difficulty` 不是 Hydro 通过率算法的产出，而是站长按题单手工标注的档位。
站内分布（档位 → 题数）：

| 档位 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 题数 | 130 | 78 | 57 | 68 | 26 | 15 | 22 | 23 | 19 | 12 |

代表题：

- 1 档：`AAA1000 A+B Problem`、CSP T1/T2 模拟；
- 3 档：`CSP201312C 最大的矩形`（单调栈）、`CSP201712D 行车路线`（分层最短路）；
- 4 档：`CSP202403C 化学方程式配平`（高斯消元）、`CSP202403E 文件夹合并`（树链剖分）；
- 5 档：`CSP201403E 任务调度`、`CSP202312E 彩色路径`（状压/折半搜索）；
- 6 档：`CSP201412E 货物调度`（费用流）、`THU20162E 魔法学校`（线段树/莫队）；
- 7 档：`THU20191B 升次方`（FFT/多项式）、`CSP201703E 引水入城`（最大流/对偶图）；
- 8 档：`CSP202309E 狙击`（动态 DP/树链剖分）、`CSP202506E 博物馆`（虚树/圆方树）；
- 9 档：`CCSP2019A CCSP 子图计数`、`CSP202406E 哥德尔机`；
- 10 档：`CCSP2026C2 大模型 KVCache 缓存系统 - 加强版`、`CSP202605E 绝世好串`（Open Problem）。

旧线性表把 9/10 档压到 2200/2400，和这些题的实际层级明显不符。

### 新表

`shared/src/difficulty.ts` 新增 `SHUMENG_LEVEL_TO_RATING`，`parseNativeDifficulty('shumeng', …)`
单独走这张表；`dashoj`/`daimayuan` 继续用 `HYDRO_LEVEL_TO_RATING`。

| 档位 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| CF rating | 800 | 1100 | 1400 | 1600 | 1900 | 2100 | 2300 | 2500 | 2700 | 2900 |

原生标度仍是 `hydro-1-10`（档位域与 Hydro 相同），平台差异只体现在映射表；
`native_difficulty` 继续保存 `1..10` 原文，日后可据此重算。

精度声明：档位是粒度较粗的手工分层，单档误差约 ±200–300，只用于弱项分档、推荐候选池，
不作为逐题精确评级。

## 二、标签：算法词归并 + 题源/章节噪声标记

### 归并到现有知识点

曙梦高频、但此前没有同义组的算法标签，补进 `shared/src/tags.ts`：

| 曙梦标签 | 归并到 | code |
| --- | --- | --- |
| 图结构 | 图论（综合） | graph.general |
| 树结构 | 树上算法（综合） | tree.general |
| 组合数学 | 组合计数 | math.combinatorics |
| 位图/bitset | bitset 压位优化 | misc.bitset |
| Hashing | 字符串哈希 | string.hash |
| Dijkstra | 堆优化 Dijkstra | graph.dijkstra |
| 双指针扫描 | 双指针 | basic.two-pointers |
| 搜索与剪枝 | DFS 与回溯 | search.dfs-backtrack |
| 最小割 / 最大权闭合子图 | Dinic 最大流 | graph.dinic |
| 模拟费用流 | 最小费用最大流 | graph.mcmf |
| Trie树 | Trie | string.trie |
| DFS序列 | DFS 序与子树统计 | tree.dfs-order |
| 快速数论变换 NTT / 多项式组合运算 | FFT / NTT | math.fft |
| 动态DP | 动态 DP | dp.dynamic |
| wqs二分 | WQS 二分 | dp.wqs |
| CDQ 分治 | CDQ 分治与整体二分 | misc.cdq-whole |
| 概率论 | 期望 DP | dp.probability |
| 颜色段均摊/区间推平 | 线段树 | ds.segtree |
| 树的分治 / 点分树 | 点分治 | tree.centroid-decomp |
| 树的合并 | 线段树合并 | ds.segtree-merge |
| 优化建图 | 分层图与拆点建模 | graph.layered |
| 积性函数 / 约数 | 数论 | math.number-theory |
| 全排列 | 枚举 | basic.enumeration |
| 树上倍增 | 倍增 | basic.doubling |
| 欧拉路径/欧拉回路 | 欧拉路 | graph.euler |
| 三分查找 | 三分法 | basic.ternary-search |
| Stirling数 | 卡特兰数、错排、斯特林数与拆分数 | math.sequences |
| 常系数齐次线性递推 | BM 算法与常系数线性递推 | math.berlekamp-massey |
| 快速沃尔什变换 FWT / 快速莫比乌斯变换 FMT | FWT 与 FMT | math.fwt |

### 题源/章节标签不再进入算法画像

以下标签在 `shared/src/index.ts` 的噪声表中登记（整词匹配）：

- 赛事：`CSP`、`CCSP`（`CSP-J`/`CSP-S` 原本已被来源关键词覆盖）；
- 招考来源：`清华推研机试`、`考研`、`考研调剂`、`校内推免`、`校外推免`；
- 题单：`DSA 补充练习`、`机试精选练习`；
- 站点自测/题型：`环境测试`、`系统测试`、`其他`、`算法基础`、`客观题`、`特殊题目`、`工程应用`；
- 课程章节：正则 `^第\s*\d+\s*章`（如「第 05 章 二叉树」「第 11 章 图应用」）。

题号前缀（`CSP…` / `CCSP…` / `THU…` / `DSA…`）仍保留在 `problem_key` 中，
来源筛选不依赖 `tags`；这些词也从弱项/统计口径中移除，避免「CSP」占据弱项 top。

### 覆盖变化

- 至少有一个算法知识点的题：339 / 450（75.3%）→ 349 / 450（77.6%）；
- 净化后无算法标签的题：99 道（多为只有 `CSP` 来源标签的 T1/T2 题），
  不再把来源词当作标签展示；知识点由 L1 标题规则兜底（`bankService` 入库后调用
  `annotateProblemsL1`），不会因为标签为空而失去全部标注。

## 测试

```bash
npm run typecheck -w server
npx tsx --test server/test/tags.test.ts server/test/difficulty.test.ts \
  server/test/shumeng.test.ts server/test/shumeng-bank.test.ts \
  server/test/knowledge-rules.test.ts
npm run test -w server
```

新增/更新的断言覆盖：

- 曙梦 1-10 全档位映射、单调性、越界/0 未知、与代码源/DashOJ 解耦；
- 曙梦题源/章节标签判噪声、算法标签不误杀；
- 20+ 条曙梦标签的 `canonicalTag`/`codeOfTag` 落点；
- `purifyTags` 对一条真实混合标签串的端到端输出。
