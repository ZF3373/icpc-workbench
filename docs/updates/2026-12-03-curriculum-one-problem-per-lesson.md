# 内置大纲「一讲一题」：13 个思想型模板位拆成 31 个具体经典问题

反馈：

> 优化当前内置课程模板分类，每个课程都只对应一个具体的问题，不要出现类似「分治」这种
> 多种算法都用到的思路，而是展开成具体经典问题

## 问题

原大纲里有一批模板位是按**思想**命名的：分治、倍增、双指针、贪心、二分答案、反悔贪心、
根号分治、CDQ 分治与整体二分、记忆化搜索、枚举与剪枝、DP 状态设计、模拟与实现、打表与卡常。
这些位置的问题是「一讲装了三四个不相干的题」：点开「分治」看到的是逆序对 + 最近点对 + 棋盘覆盖，
学完也不清楚自己到底会不会哪一道；作者写模板、写笔记时同样不知道该写哪套代码。

## 改动（181 讲 → 199 讲）

原则：**一讲只锚定一个具体经典问题**，题名进课程名，算法/技巧降为 tags。

| 原课程位 | 拆成 |
| --- | --- |
| 模拟与实现 | 玩具谜题（环形与朝向模拟）、Cantor 表（蛇形编号定位） |
| 枚举与剪枝 | 三连击（全排列枚举）、选数（子集枚举 + 素性判定） |
| 双指针（滑动窗口） | Books（和不超 k 的最长区间）、逛画展（覆盖所有画家的最短窗口）、Vasya and String（至多改 k 次的最长同色段） |
| 贪心（区间调度） | 线段覆盖（最多不相交区间）、排队接水（短作业优先）、混合牛奶（按单价采购）、铺设道路（相邻差分的贪心下界） |
| 二分答案 | 砍树（最大化砍伐高度）、跳石头（最小化最大间隔）、通往奥格瑞玛（二分答案 + 最短路） |
| 倍增 | 跑路（2^k 步可达预处理）、国旗计划（倍增跳跃做区间覆盖）、疫情控制（二分 + 树上倍增 + 贪心） |
| 分治 | 逆序对（归并分治）、平面最近点对（分治 + 跨中线扫描）、地毯填补（棋盘覆盖的分治构造） |
| 记忆化搜索 | 滑雪（二维最长下降路径）、Function（递归定义直接缓存） |
| 根号分治 | 哈希冲突（按模数分块预处理）、Array Queries（按步长分治） |
| DP 状态设计 | 数字三角形（路径最大和）、合唱队形（正反两遍 LIS 拼峰） |
| CDQ 分治与整体二分 | 陌上花开（三维偏序 CDQ）、MET-Meteors（整体二分） |
| 打表与卡常 | 质因子（分段打表）、矩阵乘法（循环顺序与取模卡常） |

配套调整：

- **反悔贪心**只有一道例题，不再硬拆，直接改名「工作安排（反悔贪心选任务）」；
  「高效排序与逆序对」把逆序对让给 basic 的新课，改名「手写归并排序与快速排序」，
  避免同一道题挂在两讲下。
- **id 稳定性**：拆出来的第一讲沿用原 id（`basic-divide-conquer` 等），已写的内容、笔记、
  学习进度都不会因为改名而丢；新增的课用新 id（`basic-closest-pair` 等）。
- **难度按题给**：拆分项不再共用父级的段位（例如「疫情控制」按自身难度标 4 星，
  「国旗计划」4 星、跑路 3 星），块内爬坡更接近真实体感。
- **例题不丢**：原来挂在这 13 个位置上的例题按题型重新归位，Codeforces 侧的
  `279/B`、`676/C`、`797/E`、`1983/C`、`2028/B`、`2245/A`、`2241/A`、`2254/A`、`2256/B`、
  `2259/A` 逐条用 problemset API 核过题名与 tag，没有出现「题名对不上号」的挂载。

### 知识点体系同步（taxonomy）

`templateIds` 与课程一一对应，拆分必须一起改，否则掌握度地图的「看课」入口会断：

- 12 个受影响的知识点新增了对应 code（`intro.cantor-table`、`intro.subset-enum`、
  `basic.window-count`、`basic.window-replace`、`basic.greedy-water`、`basic.greedy-milk`、
  `basic.greedy-road`、`basic.jump-stones`、`basic.orgrimmar`、`basic.flag-plan`、
  `basic.epidemic-control`、`basic.closest-pair`、`basic.carpet-cover`、`search.memo-function`、
  `ds.array-queries`、`dp.choir`、`misc.fast-io`、`misc.overall-binary` 共 18 个），
  全量 code 数 201 → 219。
- **`name` 保持原样，只更新 `fullName`**：`name` 同时是标签词表的规范名
  （`TAG_SYNONYM_GROUPS` 的组名必须与 taxonomy 的 `name` 完全一致），改名会连带打断
  标签归并与弱项分析；课程名信息放进 `fullName` 即可。
- 保持不变量「挂课程的 code 数 = 模板总数」（199），由 `knowledge-rules.test.ts` 守住。

## 已写内容不会因为这次更新丢失

课程 id 就是用户数据的地址：模板内容 / 笔记 / 学习状态存在 `template_progress(user_id, template_id)`，
例题覆盖存在 `template_example_overrides`。改名只要不动 id，内容就一直在。为此加了三道保险：

1. **id 冻结清单**：`server/test/curriculum-id-stability.test.ts` 里冻存了重构前 181 个课程 id，
   断言它们全部仍在 `CURRICULUM` 里、且仍挂在 taxonomy 的知识点上。以后谁要下线一节课，
   必须先写数据迁移，否则测试红。
2. **旧名标注**：14 个改过名的课程带 `legacyName`，卡片标题旁显示「原『双指针（滑动窗口）』」，
   阅读弹窗的标签区也有一个同名标签（hover 说明「旧标题下写的内容都还在这一讲」）。
   老用户翻到以前写过的课，不会以为自己的东西没了。
3. **实盘审计**（只读打开 `D:\icpc-workbench\data\icpc.db`）：11 行进度、9 行有内容，
   `orphanBuiltinIds: []`、`masteredOrphans: []` —— 包括 `basic-two-pointers`（现「Books」）、
   `basic-divide-conquer`（现「逆序对」）这些改过名的，内容都还对得上。
   另外 `template_progress` 没有任何按大纲剪枝的清理逻辑（全库只有「删自建模板 / 删自建标签」
   两处会 DELETE 进度），拆课新增的课只是没有进度行，不会反过来影响旧行。

新增的 `template_hidden_categories` 是纯增量表（`CREATE TABLE IF NOT EXISTS`，启动时自动建），
不改任何既有列；数据目录在安装目录之外（`D:\icpc-workbench\data`），重装/更新只换 exe，不碰库。

## 验证

- `npx tsx` 直读大纲：199 讲、id 无重复、每讲都有例题；
  taxonomy 219 个 code、199 个挂了课程、无坏引用、无缺失课程、name 无重复。
- `npm test -w server`（1760 项）：仅 `qoj-agent` 的 CORS 用例在并发整跑时偶发失败，
  单跑该文件 18 项全过，与本改动无关。
- `npm run typecheck` / `npm run lint` / `npm run check:tokens` / `npm test -w client`（731）全绿。
- `server/test/curriculum-id-stability.test.ts`（新增 4 项）：181 个旧 id 全在、旧 id 仍在 taxonomy、
  改名课必须带 `legacyName` 且旧名唯一、往 `basic-divide-conquer` 写内容后改名课仍能读出同一份内容。
- 页面实测（demo 数据）：模板库头部显示「14 / 199 已掌握」，分类计数 13/21/10/26/25/28/14/30/12/11/9，
  基础算法一屏能按 01–21 连续看到「Books」「跳石头」「国旗计划」「逆序对」「地毯填补」等具体题名；
  改过名的 6 讲在 1440px 与 900px 两档宽度下都正常显示「原『…』」，无溢出、无换行错位。
