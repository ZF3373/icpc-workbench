# 模板库：写过的模板排在前面

一条反馈：

> 优化模板库，写了模板的排在前面

200 讲内置课程按学习依赖链排，分类一拉开就是几十张卡片；用户自己写过的那几条被埋在中间，
每次都要滚着找 —— 而这恰恰是最该先看到的内容。

## 改动

### 1. 分类内默认「已写优先」

`client/src/templateOrder.ts`（新增，纯逻辑模块，Node 测试直跑）：

- `hasWrittenTemplate()`：自建模板天然算写过；内置条目看 `content.code / content.idea` 是否非空。
  判据与卡片上的「待写入」标签、导出 bundle 的收录条件**同一套** —— 两处各判一套就会出现
  「标着待写入却排在写过的堆里」。
- `orderCategoryTemplates(templates, mode)`：分成「写过 / 没写过」两组，组内都保持下发顺序
  （内置课按大纲、自建按创建序），返回 `{ rows, pinnedCount }`。
- 排序只换位置，**不换编号**：`rows[i].ordinal` 永远是下发顺序里的 1 起序号。
  若按新位置重编，写一条模板就让后面几十讲全部换号，「第 07 讲」当场找不着。

页面（`Templates.tsx`）这边：

- 列表从 `cat.templates.map(...)` 换成 `listing.rows.map(...)`，卡片序号改用 `ordinal`。
- 两段之间画一条分界线「其余 N 讲还没写」（`.template-group-divider`，细线夹一行说明），
  只在前段和后段都存在时出现；全写过 / 全没写过不画。

### 2. 想按课程顺序学的人可以切回来

分类标题右侧加 `Segmented`：`已写优先`（默认）/ `课程顺序`。选择存 localStorage
（`icpc-template-order-v1`，非法值一律回落到已写优先）。切换时回到页面顶部 —— 换了顺序
等于重排这一屏，停在上一份列表的中段没有意义。

排序是显示偏好，不落到服务端：分类里的条目顺序就是课程大纲本身，AI 写入目标、导出、
下一课推荐都依赖它，不该被前端的一次排序传染。

## 验证

- `client/test/templateOrder.test.ts`：写过判据（代码/思路/纯空白/无 content/自建）、
  两组内部顺序、`pinnedCount` 边界（全写 / 全没写 / 空分类）、序号不随排序改变、模式归一化，共 11 例。
- 起 dev server 实测（临时库 = `videos/edit/demo-data/data` 的副本 + 两条写入记录 + 一个自建模板，
  `server/config.json` 改动后已原样还原，哈希一致）：
  「入门基础」15 讲里写过的 03 简单排序、05 快速排序、15 树状数组区间加区间和顶到最前，
  分界线显示「其余 12 讲还没写」，其后 01 / 02 / 04 / 06… 按课程顺序，序号保持原值。
- `npm run typecheck` / `npm run lint`（0 error，仅 2 条既有 warning）/ `npm test`
  （server 1836、client 759）全绿。
