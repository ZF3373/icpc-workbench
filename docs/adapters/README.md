# 适配器踩坑情报（改动平台适配器前必读）

> 来源：原 `icpc-workbench-项目总结与后续完善指南.md` §5（本地内部文档，不入库）。
> 本目录只收录与代码库同生命周期的事实与陷阱；真实账号 uid 一律不写。

## 目录

- [洛谷](luogu.md)
- [牛客](nowcoder.md)
- [计蒜客练习提交](jisuanke.md)
- [QOJ](qoj.md)
- [平台难度与统一标尺](difficulty.md)
- [题库拉取能力](bank.md)
- [同步语义与后台续拉](sync.md)

## 总原则

- 各平台**能拿到什么就拿什么**，缺失字段如实落 `NULL`，不猜、不发明（QOJ 难度即如此）。
- 平台原生值一并落库：`problems.native_difficulty` + `problems.difficulty_scale`，
  由 `importService` / `bankService` / `difficultyBackfill` 三条写库路径统一写入。
- 难度统一标尺的唯一真源是 `shared/src/difficulty.ts`，代码库内不得出现第二份映射表。
