# 助手窗口反复跳出修复（issue #77）

issue #77：「反复跳出 QOJ 和 VJudge 助手窗口，无论我是否配置这两个 OJ 的账号」，附 macOS 录屏。
录屏里能看到一个标题为「QOJ 助手」的窗口在软件启动十几秒后出现在屏幕右下角，用户关掉后很快
又会出现。三处根因都在桌面壳（`desktop/app/src-tauri/src/shell_auth.rs`）。

## 一、macOS 的「隐藏窗」其实一直显示在屏幕上

为了让 WebKit 不把 WKWebView 判为不可见而降频，macOS 分支用了
「`visible(true)` + `position(20_000, 20_000)`」（把窗口挪到屏幕外，见 #63 的修复）。
但 AppKit 会把窗口 frame 约束回屏幕内（`constrainFrameRect:toScreen:`），
所以窗口并不是「屏幕外的隐形窗」，而是**屏幕右下角一个真实的可见窗口**——用户什么都没点，
它自己冒出来，这正是 issue 录屏里的现象。

改法：macOS 与 Windows 统一用 `visible(false)`，删掉 `AGENT_OFFSCREEN` 坐标 hack。
隐藏不会影响这条链路——macOS 的轮询由壳的原生驱动承担（`spawn_agent_driver` 用 reqwest 打
`/next`、`/result`），页面里没有常驻定时器，只在被 `eval` 时执行一次同源 fetch；
`background_throttling(Disabled)` 在 macOS 14+ 会关掉 WKWebView 的 inactive scheduling，
导航触发的 Cloudflare 挑战脚本照常跑。

## 二、macOS 驱动无条件建窗，且「关掉就重建」

`spawn_agent_driver` 是 #63 新增的：窗口不存在就主动拉起。它没有判断平台是否配置过，
于是**没配过 QOJ / VJudge 账号的用户，一开软件就会看到两个助手窗**；用户把窗口关掉，
窗口消失又立刻触发重建（间隔只有一个 `POLL_TICK`），形成「反复跳出」。

改法：只在核心侧该平台**已配置**（有已绑定账号 / 账号凭据槽位 / 平台级凭据，判定沿用
`platform_configured`）时才建窗，未配置就安静跳过；探测节奏从 10 秒逐步退避到 60 秒，
建窗失败按 30 秒冷却重试，避免反复失败时空转。保活（`keepalive_tick`）本来就带同样的判定，
两条路径口径一致。

「刚登录、还没绑定账号」这个窗口期单独处理：QOJ 在应用内登录成功后显式拉一次助手窗
（`provision_agent_window`），所以 `handle_login` 里「等守护脚本上线」照旧能等到，
登录完立刻同步也不会因为「未配置」而拿不到代理。绑定账号后 `platform_configured` 即为真，
重启后照常自建。

## 三、保活失败自动弹窗没有限频

保活连续失败 2 次会弹一个可见的「验证」窗口（挑战需要人工过盾）。Cloudflare 一直不放行时
这个窗口每 40 分钟就会再弹一次，同样属于「反复跳出」。

改法：`KeepaliveState` 记录上次弹窗时刻，同一平台 2 小时内最多自动弹一次；冷却期内只写状态
（设置页「后台保活」一行如实显示失败），并提示用户点「刷新 {平台} 助手窗口」手动完成验证。

## 影响面

- 未配置 QOJ / VJudge 的用户：不再出现任何助手窗口，也不再有周期性的 Cloudflare 请求。
- 已配置的用户：助手窗真正隐藏，启动不再有窗口闪出；同步/续签行为不变。
- 刚在应用内登录 QOJ、尚未绑定账号的用户：本次会话内仍然即时可用；绑定账号后重启也照常自建窗口。
- Windows 侧本来就走「页面脚本轮询 + 保活按需建窗」，可见性上无变化，只是弹窗限频同样生效。

## 验证

- `cargo check`（Windows / `x86_64-pc-windows-msvc`）通过。
- `cargo check --target aarch64-apple-darwin`（macOS 分支源码）通过。
- **真机验证仍需 macOS**：验证点是「软件启动后不再出现『QOJ 助手』/『VJudge 助手』窗口」
  与「配置过的 QOJ 同步仍能经内嵌窗口拉取」。
