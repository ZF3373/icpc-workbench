# 官方赛事与模板外链：xcpc.link 第二轮落地

这一版把「xcpc.link 推荐资源」里实测确认可落地的 9 条接进工作台，其余 3 条（ACMer.info、AlgoWiki、Algo Bootstrap）按第二轮结论不融合。目标是补现有功能缺口，不另做导航页。

## 1. 赛事中心新增「官方赛事」

- **ICPC 官方赛历**：数据来自 icpc.global Regional Finder 使用的公开 JSON API（`/api/contest/public/AEC` → `contests-under/<id>`），不是 xcpc.link 上已失效的 `/regionals/upcoming`（该 URL 现在只渲染 Help Center 空壳）。新增 `server/src/contests/officialContests.ts`，解析为 `OfficialContestItem`，赛事中心「即将开始」页签顶部显示后续官方赛站、比赛日与报名起止。
- **ICPC 北京总部公告**：解析 icpc.pku.edu.cn 的 `tzgg` / `ssxx` / `xwdt` 三个服务端 HTML 列表页，只收标题、日期、原文链接；单页失败只记 failures，不拖垮另一源。
- **报名入口**：ICPC Register、CCPC 报名系统、PTA 及 ICPC 报名指南三条固定外链随官方赛事一起下发；只做外链，不碰登录/账号。
- **API**：`GET /api/contests/official`（可选 `?refresh=1`）返回 `{ fetchedAt, seasonName, icpcYear, contests, notices, links, failures }`；进程内缓存 30 分钟，失败按源分别降级。
- 官方赛事与 OJ 平台日历分开：它没有平台语义，不参与启用平台过滤，也不会进入关注/复盘的数据模型。

## 2. 模板库 / 知识点地图外链

- **OI Wiki**：11 个内置课程分类的延伸阅读并入原 cp-algorithms 面板（中文标题 + 来源标注 + 双源授权说明）；模板阅读弹窗内新增逐讲「参考资料」区，覆盖 199 讲中的 180 讲（≥75%），无映射不渲染。`shared/src/resourceLinks.ts` 的 `OI_WIKI_REFS` / `OI_WIKI_TEMPLATE_LINKS` 是唯一数据源。
- **Library Checker**：按课程挂「在线验证题」链接（`https://judge.yosupo.jp/problem/<name>`），只使用公开 API 的题名/分类，不复制题目内容或判题系统。
- **VisuAlgo**：只在少数有直接对应可视化的课程挂官方链接；按其使用条款只引用、不 fork、不下载托管客户端文件。
- 所有外链都 `target="_blank" rel="noreferrer"`，不内嵌 iframe、不抓正文；OI Wiki 内容为 CC BY-SA 4.0，只做外链引用。

## 3. 虚拟参赛插件：历史赛回放入口

- `official-plugins/icpc-feature-virtual-contest` 升到 **1.0.2**，在「虚拟参赛」弹窗顶部加 `平台虚拟赛 | 历史赛回放 · RankLand VP` 页签；历史赛页只给一句说明 + 「打开 RankLand VP 选赛 ↗」外链（新标签页）。
- 不新建独立插件：现有 `contests.toolbar` 插槽已经承载「虚拟参赛」按钮，另建插件会多一个近似按钮抢位；未安装/卸载插件时赛事中心布局完全不变。
- 只外链不复制 `coolarec/xcpc-vp` 源码：该仓库公开可读但没有 license（README 明确说上游授权边界以作者许可为准）。
- 已用发布私钥重新签名并更新随包 zip / `server/assets/bundled-plugins`，随包版本 1.0.2；旧安装仍可正常升级。

## 测试

- `npm run typecheck`（server + client）
- `npm run lint`
- `npm run build`
- `npm --workspace server test`：1946 通过（含新增 `official-contests.test.ts` / `resource-links.test.ts`）
- `npm --workspace client test`：875 通过（含 `officialContestView.test.ts`）

外部来源的接口稳定性和长期授权仍需跟进（icpc.global API 条款、OI Wiki 词条映射维护、RankLand VP 上游授权）。
