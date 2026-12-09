# VJudge 转发提交去重：一次提交不再算两次

在 VJudge 上用**已绑定的原 OJ 账号**提交时，VJudge 只是把请求转发给原站 —— 原站也会留下
一条记录。两边都绑了账号、各同步一次，同一次提交就在库里变成了两条：

```
原站    luogu   313691726  AC  2026-12-04T15:05:40Z   （洛谷账号同步来的）
VJudge  vjudge   74612051  AC  2026-12-04T15:05:12Z   （VJudge 账号同步来的）
```

这**不是**题目身份的问题（那道题早就映射回原 OJ 了），而是提交身份的问题：唯一键
`(user_id, platform, account, external_id)` 在两行之间毫无交集 —— platform 不同、提交号
也不同，于是 INSERT OR IGNORE 一次都没拦到。后果直接落在统计上：提交数翻倍、AC 率被腰斩、
热力图同一天两个点、能力值把同一次失败算两遍。

## 判定凭据：原站提交号

时间不能用：两站的时刻会差几秒到几分钟（实测 0–30s，比赛高峰期因为排队转发更久）。
题号也不能用：两站的写法可能不同。唯一能把两边认成同一条的是**原站提交号**。

VJudge 的列表接口 `/status/data` **不下发**它（字段只有 runId / oj / probNum / status / …），
要按提交逐条问 `/solution/data/{runId}`：那里的 `remoteRunId` 就是这次提交在原站的提交号。

```json
{ "runId": 74612051, "oj": "洛谷", "probNum": "P1908",
  "remoteRunId": "313691726", "status": "Accepted", "submitTime": 1796415912000 }
```

这个接口公开可读（不需要登录），走的是与记录接口同一条 WebView 同源代理 —— Node 直连会
被 Cloudflare 按 TLS 指纹拦掉。

## 实现

**适配器**（`adapters/vjudge.ts`）：`enrichVjudgeRemoteIds` 给本次同步的**新增**行补上
`remoteExternalId`。

- 只查「转发到本应用已接入原 OJ」的行：本应用没有的 OJ（SPOJ / HDU…）落
  `vjudge/{OJ}-{题号}` 身份，根本不存在与另一平台撞行的可能，多打一次请求纯属浪费。
- 只查**本次新增**的行（`knownExternalIds` 里已有的跳过）：那次判定在第一次入库时就做完了。
- 单条查不到（OJ 不回传 / 请求失败）就保持为空，行为退回原样 —— 去重是增强，不能因为它
  失败就判整次同步失败。
- 并发 4、超时 15s：实测一整页 20 行约 3–5 秒；进程内按 runId 缓存，重发不重复请求。

**存储**（`submissions.remote_external_id`）：转发记录记下它在原站的提交号，并建
`idx_submissions_remote(user_id, remote_external_id)` 供反查。普通平台恒为 NULL。

**写入**（`import/importService.ts`）两个方向都要挡：

| 同步顺序 | 处理 |
| --- | --- |
| 原站先入库 | VJudge 转发行看到「原站已有这条提交号」→ 跳过，不新增 |
| VJudge 先入库 | 原站行同步到时，把库里那条转发记录**升级**成原站身份（换平台、换成原站提交号），而不是再插一行 |

升级方向有意「原站优先」：原站记录带 language、context、真实提交页地址与完整提交号，
VJudge 的转发记录只有判定和时刻。

## 存量数据修复

新数据不会再重复，但**已经落库的旧行不会自己变**。`db/vjudgeRemoteFix.ts` 在启动迁移里
补一次（幂等）：

- 扫描仍带 `remote_external_id IS NULL` 的 VJudge 行，按「同一题目行 + 同一定判 +
  提交时刻相差 ≤ 15 分钟」配对原站行；
- 配对成功 → 删掉 VJudge 那行，保留原站行（原站缺详情页链接时把转发链接借过去）；
- 配不上 → 原样保留。迁移期**不联网**（启动路径上没有壳代理，也不该让启动依赖网络），
  这些行会在下一次同步时被插入期去重接住，并顺带回填 `remote_external_id`。

在真实库（1539 条提交、158 条 VJudge）上实测：并掉 72 条，VJudge 侧剩 86 条，总提交数
落在 1467。

## 为什么不在写入层查远程提交号

第一版把抓取放在 `insertNormalized` 里，代价是整个写入层变成 async（十几个调用点 + 全套
单测要跟着改），而且在事务里挂网络请求会让整库处于写锁中。放到同步层还有一个正确性上的
好处：只有同步层知道「这一行是不是本次新增」，已入库的行不会为去重再问一遍。

## 改动文件

- `server/src/adapters/vjudge.ts`：`fetchVjudgeRemoteRunId`、`enrichVjudgeRemoteIds`。
- `server/src/adapters/sync.ts`：`platform === 'vjudge'` 时补远程提交号。
- `shared/src/index.ts`：`NormalizedSubmission.remoteExternalId`。
- `server/src/import/importService.ts`：双向去重（跳过 / 升级既有行）。
- `server/src/db/schema.sql` + `server/src/db/index.ts`：新列与迁移、重建路径带列。
- `server/src/db/vjudgeRemoteFix.ts`（新增）：存量归并迁移。
- `server/test/vjudge-forward-dedup.test.ts`（新增 9 项）。

## 验证

- `npm run typecheck`（server 0 error）
- `npm test -w server`：全量通过（含新增 9 项）
- 新增单测覆盖：原站先/后同步两个方向、老数据（未回填）也能接上、拿不到凭据时不猜测性
  合并、本应用没有的 OJ 不受影响、补抓的请求范围与失败降级、存量迁移的归并与幂等性、
  判定不同 / 时间过远不配对。
