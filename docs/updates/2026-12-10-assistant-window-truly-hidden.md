# 助手窗口「真正隐藏」而不是挪到屏幕外（issue #77 续）

issue #77 的第一轮修复（d592343）把 macOS 助手窗从「`visible(true)` + `position(20_000, 20_000)`」
改成了 `visible(false)`，并把「无脑建窗」改成「已配置才建窗」。方向是对的，但只解决了
**建窗那一刻**的可见性，没解决「窗口被 show 过之后」的状态——这正是「参数看着对，屏幕上
还是有个『QOJ 助手』」的来源。这一轮把可见性做成**不变量**，而不是一次性的建窗参数。

## 一、`visible(false)` 是初值，不是终态

`visible(false)` 只在 `WebviewWindowBuilder::build()` 那一次生效。此后只要窗口被 show 过一次，
它就一直是可见窗口，而助手窗**没有标题栏关闭按钮**（macOS 上尤其明显），用户既关不掉也
拖不走，只能看着它待在屏幕上。会让它变可见的路径不止一条：

- 旧版本（`position(20_000, …)`）留下的窗口状态；
- 用户从程序坞 / 任务栏切换器把窗口调出来（macOS 上 `skip_taskbar` 是 no-op，
  窗口仍出现在「窗口」菜单与 Mission Control 里）；
- 以后有人给 `ensure_window` 传 `visible=true`（`renew_agent` 与保活共用这条路径）。

改法：判断依据从「我们传了什么参数」换成**系统真值 `is_visible()`**，并在两个时机压回去：

1. `ensure_window` 的隐藏窗复用分支 → `keep_window_hidden`（每次续签/保活都会走到）；
2. `spawn_agent_driver` 每 `HIDDEN_CHECK_EVERY`（5 秒）复核一次 → `enforce_hidden`。

两者都是幂等的：已经是隐藏状态就直接返回，不重复发消息、不碰焦点。隐藏失败只记日志，
不拖垮抓取链路（下一拍还会再试）。

## 二、建窗参数补齐：不可见 + 不抢焦点 + 不进任务栏

原来只写了 `visible(false)`。但 tao 的 `focused` **默认是 true**，WebView2 的隐藏窗还会在
任务栏留一个条目——这两者都是「用户把窗口叫出来」的入口。现在隐藏窗统一：

```rust
builder = builder
    .visible(false)
    .focused(false)
    .skip_taskbar(true);
```

（`skip_taskbar` 在 macOS 上是 no-op，Tauri 文档明确 Unsupported；macOS 侧靠
`visible(false)` + `keep_window_hidden` 兜住。注释里写清楚了，免得下一个人以为是 bug。）

## 三、硬门禁：助手窗永远不能可见

`ensure_window` 入口处加了一条不依赖调用方自觉的约束：

```rust
let visible = visible && !AGENT_PLATFORMS.iter().any(|(_, w, _)| *w == label);
```

`qoj-worker` / `vjudge-worker` 只服务同源抓取，**任何调用方**传 `visible=true` 都不放行。
需要用户人工过盾时走的是 `login-{platform}` 这个另一个标签——那才是唯一允许可见的窗口，
两个标签从此不会互相污染。

## 影响面

- macOS：助手窗从创建到整个生命周期都不可见；即使被外部手段 show 出来，5 秒内自动压回。
- Windows：行为同样收紧（隐藏窗不再抢焦点、不再占任务栏条目），抓取链路不变。
- 登录窗（`login-{platform}`）：完全不受影响，仍然是可见、可聚焦、可关闭的正常窗口。
- 首轮修复的其余结论（未配置不建窗、探测退避、保活弹窗 2 小时冷却）保持不变。

## 验证

- `cargo check`（Windows 分支，`x86_64-pc-windows-gnu`）通过。
- macOS 分支用「把 `#[cfg(not(windows))]` 翻成 `#[cfg(all())]`」的方式在 Windows 上做了
  类型检查，通过（只有 `AGENT_DAEMON_SCRIPT` 未使用这一条符合预期的 dead_code 警告——
  Windows 专用脚本在 macOS 分支上本来就用不到）。
- **真机验证仍需 macOS**：确认点与首轮相同——启动后不再出现「QOJ 助手」/「VJudge 助手」，
  已配置 QOJ 的同步仍能经内嵌窗口正常拉取。若仍有残留窗口，壳日志里 `[shell-auth]` 开头
  的 `曾处于可见状态，已重新隐藏` 会如实记下是哪一步把它 show 出来的。
