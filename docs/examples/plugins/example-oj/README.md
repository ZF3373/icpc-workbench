# 示例外置插件（Example OJ）

用于演示并验证 ICPC 工作台的外置插件接口。装上之后：

1. 设置页的「平台」里会多出一个 **Example OJ**（品牌色 #ff8800）；
2. 它出现在同步、手动录入等入口；账号卡片里有一个「登录会话」输入框；
3. 卸载后这些入口消失，但**已有的提交与题目数据全部保留**，重新安装即恢复。

## 安装方式

- **本地安装**：设置页 → 插件 → 「选择插件文件夹/zip」，选中本目录（或把它压成 zip）。
  本地安装需要确认一次（插件能读取本机的 Cookie / API Key / 数据库）。
- **官方安装**：由发布方签名后放入官方索引，终端用户勾选安装（必须验签通过）。

## 目录结构

    example-oj/
      plugin.json    清单（id / 版本 / 接口版本 / 平台元信息 / 站点限速）
      plugin.mjs     代码，导出 createPlatform(ctx)

## 接口要点

- `createPlatform(ctx)` 返回能力对象：`adapter` / `bankFetcher` / `metaFetcher` /
  `calendar` / `participation` / `statement` / `credentialFields`，**没有的能力直接不给**。
- `adapter.fetchUserSubmissions(handle, opts)` 返回统一结构的提交数组（见
  `shared/src/index.ts` 的 `NormalizedSubmission`）。
- 站点限速写在清单里（`platform.hosts`），加载时并入全局节流表；已登记域名不允许覆盖。
- 插件必须是 **ESM**（`.mjs`）：桌面版是 Node 单文件可执行程序，`require` 在打包后不可用，
  只有动态 `import()` 能加载外部代码（实测结论见设计文档 §1）。
