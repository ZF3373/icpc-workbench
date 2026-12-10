//! 桌面壳凭据自动化：内嵌 WebView 登录抓取 + QOJ 凭据保活。
//!
//! 两条能力：
//! 1. **登录抓取（全 Cookie 平台）**：前端请求后弹出该平台的可见 WebView 窗口，
//!    用户像在普通浏览器里一样输账号密码登录；壳轮询 Cookie store，取齐该平台的
//!    凭据字段后推回核心（写账号槽位或平台级），用户从此不必 F12 手工复制。
//! 2. **QOJ 保活**：cf_clearance 有效期 = 站点 Cloudflare「Challenge Passage」
//!    （默认 30 分钟，客户端无法延长）。普通浏览器无感是因为过期后下一次导航会
//!    静默重过盾；Node 同步请求没有 JS 环境，只会收到 403 挑战页。故额外维护一个
//!    隐藏 WebView 每 20 分钟访问 qoj.ac 静默续签，再把新凭据推回核心。
//!    其余平台的会话 Cookie 均为长效，登录一次即可，无续签语义。
//!
//! 通道：**不走 Tauri IPC**——远程页面（http://127.0.0.1:port）的 IPC 在 WebView2
//! 上被 ACL 判为不可匹配 origin，remote capability 放行不了（见 widget 壳
//! capabilities/remote-drag.json 的实测结论）。因此以核心为中介：
//!
//! ```text
//! 前端设置页 --POST /api/settings/shell-auth/request--> 核心（action+platform+handle）
//! 本壳(3s轮询) --POST /api/settings/shell-auth/pending--> 核心   （pop 语义）
//! 本壳 --开窗/读 Cookie --POST /api/settings/cookies--> 核心    （推送新凭据）
//! 本壳 --POST /api/settings/shell-auth/status----------> 核心    （结果/心跳）
//! 前端 --GET  /api/settings/shell-auth/status----------> 核心    （按 id 轮询结果）
//! ```
//!
//! 线程模型：窗口创建走 run_on_main_thread（跨线程建窗的平台兼容做法）；
//! `cookies_for_url` 文档明确警告在主线程同步上下文会死锁（WebView2 issue），
//! 所以读 Cookie 一律在本任务的 tokio 工作线程直接调用。

use std::sync::mpsc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::PortState;

/// 登录窗口统一 UA（显式指定而非读运行时真实值）：QOJ 的 cf_clearance 与签发它的
/// UA 逐字节绑定，请求端（Node 适配器）复刻同一串，两端必然一致。
///
/// ⚠ 必须**按平台**给（issue #63）：macOS 壳是 WKWebView（Safari/WebKit 引擎），
/// 给它塞一个「Windows NT 10.0 … Chrome/131」的 UA 就是自相矛盾——WebKit 发不出
/// Chrome 的 Client Hints（Sec-CH-UA 系列），Cloudflare 拿 UA 与 CH 对不上号，于是
/// 无论怎么等，托管挑战都不会放行（用户看到的就是「一直卡在 CF 验证循环」）。
/// Windows/WebView2 才是 Chromium，那条分支才该说自己是 Chrome。
#[cfg(windows)]
const WEBVIEW_UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/// macOS：说真话（Safari 引擎 + Mac 平台），Cloudflare 才会按真实浏览器放行；
/// 适配器侧回退 UA 仍留在 qoj.ts 里给 Node 直连路径用，两者互不影响（macOS 上提交页
/// 由壳内 WebView 抓取，不再依赖 UA 与 Node 请求的一致性）。
#[cfg(target_os = "macos")]
const WEBVIEW_UA: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15";

/// 其它 Unix（Linux 桌面构建）：Chromium 系但非 Windows，别冒充 Windows。
#[cfg(all(not(windows), not(target_os = "macos")))]
const WEBVIEW_UA: &str =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/// 单平台的登录抓取规格。字段表与 shared/src/credentials.ts COOKIE_FIELDS 同口径：
/// （cookie 名 → cookieFields 的字段 key），同 key 多个 cookie 名 = 新旧名兼容（取先到）。
struct LoginSpec {
    platform: &'static str,
    url: &'static str,
    title: &'static str,
    fields: &'static [(&'static str, &'static str)],
    /// 凭据与浏览器 UA 绑定（QOJ）
    ua: bool,
    /// WebView 同源代理平台（QOJ）：站点 Cloudflare 把 cf_clearance 绑定到签发客户端的
    /// TLS 指纹，抓到的 Cookie 在 Node 侧重放必被拦（2026-10-11 实测）。这类平台不再
    /// 「抓 Cookie 推回」，而是注入守护脚本让 WebView 自己同源抓取提交页（qojAgent）。
    agent: bool,
    /// 登录后**由凭据反查账号**并自动绑定（PTA）。
    ///
    /// 两个理由使它不能只用「Cookie 到了就算登录完成」：
    /// 1. PTA 的 handle 是 19 位数字 userId，用户抄写／粘贴几乎必错，站点对昵称直接 400；
    /// 2. passport.pintia.cn **未登录也会下发匿名 PTASession**（实测：200 + 空身份 +
    ///    Set-Cookie），所以「抓到了 PTASession」根本不能证明用户登录成功。
    /// 因此这类平台的完成判据是 identify 成功，且顺手把账号绑好——用户登完连账号都不用填。
    identify: bool,
}

const LOGIN_SPECS: &[LoginSpec] = &[
    LoginSpec {
        platform: "qoj",
        url: "https://qoj.ac/",
        title: "QOJ 登录 · 登录后同步自动经本窗口完成（可随手关闭）",
        fields: &[("__Host-UOJSESSID", "uojsessid"), ("UOJSESSID", "uojsessid"), ("cf_clearance", "clearance")],
        ua: true,
        agent: true,
        identify: false,
    },
    LoginSpec {
        platform: "luogu",
        url: "https://www.luogu.com.cn/",
        title: "洛谷登录 · 登录后 Cookie 自动保存（可随手关闭）",
        fields: &[("_uid", "uid"), ("__client_id", "clientId")],
        ua: false,
        agent: false,
        identify: false,
    },
    LoginSpec {
        platform: "daimayuan",
        url: "https://bs.daimayuan.top/",
        title: "代码源登录 · 登录后 Cookie 自动保存（可随手关闭）",
        fields: &[("sid", "sid")],
        ua: false,
        agent: false,
        identify: false,
    },
    // 曙梦 OJ（Hydro）：评测记录仅本人可见，登录会话只有 sid 一项。
    // identify=true：Hydro 页面内嵌 window.UserContext，登录后能直接读出 uid/uname；
    // 且游客也存在 Cookie 存储（只是没有 sid），抓到 sid 后仍要确认不是游客会话。
    // 窗口直接开登录页，省掉「在首页再点一次登录」这一步。
    LoginSpec {
        platform: "shumeng",
        url: "https://oj.shumeng.tech/login",
        title: "曙梦 OJ 登录 · 登录后自动识别并绑定账号（可随手关闭）",
        fields: &[("sid", "sid")],
        ua: false,
        agent: false,
        identify: true,
    },
    LoginSpec {
        platform: "leetcode",
        url: "https://leetcode.cn/",
        title: "LeetCode 登录 · 登录后 Cookie 自动保存（可随手关闭）",
        fields: &[("LEETCODE_SESSION", "session"), ("csrftoken", "csrftoken")],
        ua: false,
        agent: false,
        identify: false,
    },
    LoginSpec {
        platform: "jisuanke",
        url: "https://www.jisuanke.com/",
        title: "计蒜客登录 · 登录后 Cookie 自动保存（可随手关闭）",
        fields: &[("s", "s"), ("JSKUSS", "jskuss")],
        ua: false,
        agent: false,
        identify: false,
    },
    LoginSpec {
        platform: "atcoder",
        url: "https://atcoder.jp/",
        title: "AtCoder 登录 · 登录后 Cookie 自动保存（可随手关闭）",
        fields: &[("REVEL_SESSION", "revelSession")],
        ua: false,
        agent: false,
        identify: false,
    },
    // PTA（拼题A）：会话只有 PTASession 一项，由 pintia.cn 与 passport.pintia.cn 共用。
    // 公开题集与公开用户的提交匿名可读，因此这是**可选**凭据：登录后才覆盖「我加入的题集」。
    //
    // 直接开登录页而不是首页：首页要用户自己再点一次「登录」，多一步且容易点错。
    // identify=true 的两个原因见 LoginSpec.identify 注释——尤其第 2 条：
    // pintia.cn 对游客也发 PTASession，所以「抓到 Cookie」在这里**不是**成功判据。
    LoginSpec {
        platform: "pta",
        url: "https://pintia.cn/auth/login",
        title: "PTA 登录 · 登录后自动识别并绑定账号（可随手关闭）",
        fields: &[("PTASession", "ptasession")],
        ua: false,
        agent: false,
        identify: true,
    },
];

fn spec_of(platform: &str) -> Option<&'static LoginSpec> {
    LOGIN_SPECS.iter().find(|s| s.platform == platform)
}

/// 代理平台的隐藏助手窗 label（查 AGENT_PLATFORMS 表）
#[cfg(not(windows))]
fn agent_worker(platform: &str) -> Option<&'static str> {
    AGENT_PLATFORMS.iter().find(|(p, _, _)| *p == platform).map(|(_, w, _)| *w)
}

/// WebView 同源代理平台表：(platform, 隐藏助手窗 label, 站点首页 URL)。
/// 这些站点前置 Cloudflare 且按客户端 TLS 指纹放行——Node 直连必被拦，唯一稳健通道
/// 是壳内 WebView 同源抓取（QOJ 2026-10 / VJudge 2026-11 实测）。每个平台一个隐藏助手窗
/// + 注入守护脚本，周期导航续签 Cloudflare 凭据。
const AGENT_PLATFORMS: &[(&str, &str, &str)] = &[
    ("qoj", "qoj-worker", "https://qoj.ac/"),
    ("vjudge", "vjudge-worker", "https://vjudge.net/"),
];

/// 平台展示名（保活 / 登录结果等**面向用户**的提示文案用）。
/// 未列出的平台回退平台 ID 本身，好过显示成别的平台名。
fn platform_label(platform: &str) -> &str {
    match platform {
        "qoj" => "QOJ",
        "vjudge" => "VJudge",
        "luogu" => "洛谷",
        "daimayuan" => "代码源",
        "shumeng" => "曙梦 OJ",
        "leetcode" => "LeetCode",
        "jisuanke" => "计蒜客",
        "atcoder" => "AtCoder",
        "pta" => "PTA",
        other => other,
    }
}

/// Windows/WebView2 的守护脚本：注入到目标站页面上下文（与页面同源 → 同源 fetch 自动携带
/// 完美客户端指纹与真实登录态，Cloudflare 无法区分）。自轮询领任务 → 同源抓取 → 回传。
/// 幂等（window 标记）；导航换文档后由壳的下一次注入重建。
/// __PORT__ / __PLATFORM__ 由注入时替换为核心端口与平台 ID。
///
/// macOS（WKWebView）用不了这个脚本：WebKit 不把 127.0.0.1 当本地回环豁免，页面里对
/// http://127.0.0.1 的 fetch 会被混合内容策略直接拦死（WebKit bug 171934，2017 年提出、
/// 至今仍是 NEW）。那条路径下改由壳原生驱动页面抓取，见 MAC_AGENT_GRAB_FN。
const AGENT_DAEMON_SCRIPT: &str = r#"(function () {
  if (window.__icpcAgent) return;
  window.__icpcAgent = true;
  // GPU 节能：隐藏窗里对 body 挂 content-visibility + contain，降低不可见区域的绘制压力
  try {
    var s = document.createElement('style');
    s.textContent = 'body { contain: layout paint; content-visibility: auto; }';
    document.head.appendChild(s);
  } catch (e0) { /* 旧版 WebView2 不支持 content-visibility，忽略 */ }
  (async function () {
    var PORT = "__PORT__";
    for (;;) {
      try {
        var r = await fetch('http://127.0.0.1:' + PORT + '/api/qoj-agent/next?platform=__PLATFORM__', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}'
        });
        var j = await r.json();
        if (j && j.job) {
          var res = await fetch(j.job.url, { credentials: 'include' });
          var body = await res.text();
          await fetch('http://127.0.0.1:' + PORT + '/api/qoj-agent/result', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: j.job.id, status: res.status, finalUrl: res.url, body: body })
          });
        } else {
          await new Promise(function (r2) { setTimeout(r2, 4000); });
        }
      } catch (e) {
        await new Promise(function (r2) { setTimeout(r2, 5000); });
      }
    }
  })();
})();
"#;

/// macOS 的抓取函数（**由壳原生 eval 注入并调用**，页面里不跑轮询循环）。
///
/// 为什么这么绕：WKWebView 里页面自己 fetch http://127.0.0.1 会被混合内容策略拦下，
/// 所以「领任务 / 回传结果」这两跳改由壳用 reqwest 走（它不过 WebKit），只有「抓目标页」
/// 这一跳必须留在页面里 —— 那是唯一能带上真实 TLS 指纹与登录态的上下文。
///
/// ⚠ 刻意用「回调写全局变量」而不是返回 Promise：WebKit 的 evaluateJavaScript 不会等
/// Promise，拿到 Promise 对象去 JSON 序列化会直接报错，回调永远拿不到结果。
/// 因此抓取把结果写进 window.__icpcGrabResult（带 seq 防串），壳轮询这个变量取回。
#[cfg(not(windows))]
const MAC_AGENT_GRAB_FN: &str = r#"
window.__icpcGrabResult = null;
window.__icpcGrabRun = function (seq, url) {
  window.__icpcGrabResult = null;
  fetch(url, { credentials: 'include' })
    .then(function (res) {
      return res.text().then(function (body) {
        window.__icpcGrabResult = { seq: seq, status: res.status, finalUrl: res.url, body: body };
      });
    })
    .catch(function (e) {
      window.__icpcGrabResult = { seq: seq, error: String((e && e.message) || e) };
    });
  return 'started';
};
"#;

/// 主循环轮询间隔（pending 请求的响应延迟上界）
const POLL_TICK: Duration = Duration::from_secs(3);
/// 在线心跳间隔（核心侧 3 分钟没心跳即判壳离线，见 routes/shellAuth.ts）
const HEARTBEAT_EVERY: Duration = Duration::from_secs(60);
/// QOJ 保活间隔：cf_clearance 30 分钟过期，20 分钟一续保证永远比有效期新
const KEEPALIVE_EVERY: Duration = Duration::from_secs(20 * 60);
/// 首次保活延迟：核心 2-5 秒就绪，15 秒即拉起 QOJ 助手窗口——首屏自动凭据检测
/// 依赖代理在线（fetchPageViaAgent 会等它最多 20 秒），起得太晚首屏检测就会撞空窗
const FIRST_KEEPALIVE_DELAY: Duration = Duration::from_secs(15);
/// 静默续签的等待窗口：非交互挑战通常几秒内完成，30s 已足够宽松
const PULL_WAIT: Duration = Duration::from_secs(30);
/// 登录窗观察窗口：等用户完成（可能的）人机验证 + 登录
const LOGIN_WATCH: Duration = Duration::from_secs(10 * 60);
/// identify 平台的轮询节流：登录窗开着时每 10 秒才向核心问一次「这份凭据是谁的」
const IDENTIFY_EVERY: Duration = Duration::from_secs(10);
/// QOJ 保活连续失败 N 次后弹出可见登录窗请人工过盾（挑战可能是交互式的）
const KEEPALIVE_FAIL_SHOW: u32 = 2;
/// 保活失败自动弹窗的冷却：挑战一直过不去时别每 40 分钟就弹一次（issue #77 的「反复跳出」）
const KEEPALIVE_POPUP_COOLDOWN: Duration = Duration::from_secs(2 * 60 * 60);

/// 抓到的凭据：字段 key → 裸值（key 按 LoginSpec.fields 归并，取先到的非空值）
type Creds = Vec<(String, String)>;

/// 单个代理平台的保活状态（上次续签时刻 + 连续失败计数）
struct KeepaliveState {
    last: tokio::time::Instant,
    fails: u32,
    /// 上次因保活失败自动弹出可见验证窗的时刻（冷却用）
    last_popup: Option<tokio::time::Instant>,
}

/// 启动保活任务（setup 里调用一次）
pub fn spawn(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        run(app).await;
    });
}

async fn run(app: AppHandle) {
    crate::logln("[shell-auth] 凭据任务启动");
    // macOS：页面里跑不了守护脚本的轮询（WebKit 拦页面→127.0.0.1 的混合内容），
    // 改由壳的原生任务驱动抓取。每个平台一条独立任务，互不阻塞，也不拖慢主循环里的
    // 心跳与前端动作（一次抓取最长 25 秒，塞进主循环会让「一键登录」等动作被卡住）。
    #[cfg(not(windows))]
    for (platform, worker, _) in AGENT_PLATFORMS {
        spawn_agent_driver(app.clone(), platform, worker);
    }
    let mut last_heartbeat = tokio::time::Instant::now() - HEARTBEAT_EVERY; // 启动即发一跳
    // 每个代理平台独立保活节奏；首次延迟 FIRST_KEEPALIVE_DELAY 拉起助手窗（首屏检测依赖代理在线）
    let mut keepalive: Vec<KeepaliveState> = AGENT_PLATFORMS
        .iter()
        .map(|_| KeepaliveState {
            last: tokio::time::Instant::now() - KEEPALIVE_EVERY + FIRST_KEEPALIVE_DELAY,
            fails: 0,
            last_popup: None,
        })
        .collect();
    loop {
        tokio::time::sleep(POLL_TICK).await;
        let Some(port) = current_port(&app) else { continue };

        // 心跳：前端设置页用它判定「桌面壳在线」，决定展示一键登录还是手动粘贴引导
        if last_heartbeat.elapsed() >= HEARTBEAT_EVERY {
            last_heartbeat = tokio::time::Instant::now();
            post_status(port, &json!({ "kind": "heartbeat", "ok": true, "at": now_secs() })).await;
        }

        // 前端动作：login = 打开该平台可见登录窗并盯到取齐凭据；pull = 代理平台隐藏窗静默续签
        if let Some(req) = pop_pending(port).await {
            match req.action.as_str() {
                "login" => handle_login(&app, port, &req).await,
                "pull" if AGENT_PLATFORMS.iter().any(|(p, _, _)| *p == req.platform) => {
                    handle_pull(&app, port, &req).await
                }
                _ => post_failure(port, "login", Some(req.id), &format!("不支持的平台: {}", req.platform)).await,
            }
            continue;
        }

        // 周期保活（各代理平台独立）
        for (i, (platform, worker, url)) in AGENT_PLATFORMS.iter().enumerate() {
            if keepalive[i].last.elapsed() >= KEEPALIVE_EVERY {
                keepalive[i].last = tokio::time::Instant::now();
                keepalive_tick(&app, port, platform, worker, url, &mut keepalive[i]).await;
            }
        }
    }
}

// ---------- 两个入口 ----------

/// 可见登录窗：开窗（已开则聚焦，不重载用户正在看的页面）→ 盯到凭据取齐 → 推送。
/// 带 handle = 结果只写该账号槽位；不带 = 写该平台全部已绑定账号槽位（无槽位则平台级）。
async fn handle_login(app: &AppHandle, port: u16, req: &PendingRequest) {
    let Some(spec) = spec_of(&req.platform) else {
        post_failure(port, "login", Some(req.id), &format!("不支持的平台: {}", req.platform)).await;
        return;
    };
    let label = format!("login-{}", spec.platform);
    if !ensure_window(app, &label, spec.url, spec.title, true).await {
        post_failure(port, "login", Some(req.id), "无法打开登录窗口").await;
        return;
    }
    // WebView 同源代理平台（QOJ）：登录态留在壳内浏览器，抓取由守护脚本完成——
    // 这里只等登录会话出现，**不推送 Cookie**（重放已被站点 Cloudflare 指纹绑定拦死）
    if spec.agent {
        crate::logln(&format!("[shell-auth] {} 登录窗口已打开（同源代理模式），等待登录会话…", spec.platform));
        let deadline = tokio::time::Instant::now() + LOGIN_WATCH;
        let mut logged_in = false;
        loop {
            tokio::time::sleep(POLL_TICK).await;
            if app.get_webview_window(&label).is_none() {
                break; // 用户关窗
            }
            if let Some(c) = read_cookies(app, &label, spec) {
                if c.iter().any(|(k, _)| k == "uojsessid") {
                    logged_in = true;
                    break;
                }
            }
            // 幂等注入：登录过程会多次跳转换文档，守护脚本随文档重建
            inject_agent(app, &label, port, spec.platform);
            if tokio::time::Instant::now() >= deadline {
                break;
            }
        }
        if logged_in {
            // macOS：首次登录的用户还没绑定账号，核心侧不算「已配置」，驱动不会自建助手窗；
            // 这里显式拉一次，否则下面「等守护脚本上线」必然空等（Windows 由登录窗内脚本自己轮询）。
            #[cfg(not(windows))]
            if let Some(worker) = agent_worker(spec.platform) {
                provision_agent_window(app, port, spec.platform, worker).await;
            }
            // 回报成功前先等守护脚本上线：客户端收到成功后会立刻自动重检凭据，
            // 若此刻代理还没就绪，那次检测会超时变红，用户就会以为「登录了还是失败」
            let wait_start = tokio::time::Instant::now();
            while tokio::time::Instant::now() < wait_start + Duration::from_secs(15) {
                if get_json(port, "/api/qoj-agent/alive?platform=qoj")
                    .await
                    .and_then(|v| v.get("alive").and_then(|a| a.as_bool()))
                    .unwrap_or(false)
                {
                    break;
                }
                inject_agent(app, &label, port, spec.platform);
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
            crate::logln("[shell-auth] qoj 登录态已就绪（同源代理模式）");
            post_result(
                port,
                "login",
                Some(req.id),
                true,
                "QOJ 登录态已就绪：同步将自动经内嵌窗口完成，本窗口可随手关闭",
            )
            .await;
        } else {
            post_failure(
                port,
                "login",
                Some(req.id),
                "未检测到 qoj.ac 登录：请在窗口里完成登录后再点一次「在应用内登录 QOJ」",
            )
            .await;
        }
        return;
    }
    crate::logln(&format!("[shell-auth] {} 登录窗口已打开，等待凭据…", spec.platform));
    let deadline = tokio::time::Instant::now() + LOGIN_WATCH;
    let mut creds: Option<Creds> = None;
    // 识别到的账号（identify 平台）
    let mut who: Option<Identity> = None;
    // 上次询问核心「这份凭据是谁的」的时刻（节流：见循环内注释）
    let mut last_identify = tokio::time::Instant::now() - IDENTIFY_EVERY;
    loop {
        tokio::time::sleep(POLL_TICK).await;
        if app.get_webview_window(&label).is_none() {
            break; // 用户关窗：用最后一次读到的凭据收尾
        }
        if let Some(c) = read_cookies(app, &label, spec) {
            // ⚠ 不用 continue 提前跳出：循环尾部的 LOGIN_WATCH 超时判定必须每拍都跑到，
            // 否则「Cookie 一直不齐」的窗口会永远观察下去
            if !creds_complete(spec, &c) {
                creds = Some(c); // 还没取齐：记下来（用户可能随时关窗，用最后一次读到的收尾）
            } else if !spec.identify {
                creds = Some(c);
                break;
            } else {
                // identify 平台：Cookie 齐了还得能认出是谁。PTA 对游客也发 PTASession
                // （实测 200 + 空身份），此时 identify 失败、继续等用户真正登录——
                // 这正是「抓到 Cookie ≠ 登录成功」的那一类站点。
                // 节流：每 10 秒才问一次核心，别把凭据登记接口打成刷屏。
                if last_identify.elapsed() >= IDENTIFY_EVERY {
                    last_identify = tokio::time::Instant::now();
                    if let Some(id) = identify(port, spec.platform, &cookie_header(spec, &c)).await {
                        crate::logln(&format!("[shell-auth] {} 已识别登录账号：{}", spec.platform, id.handle));
                        who = Some(id);
                        // 匿名会话换成真会话时 Cookie 值会变：必须存最新那份
                        creds = Some(c);
                        break;
                    }
                }
                creds = Some(c);
            }
        }
        if tokio::time::Instant::now() >= deadline {
            break;
        }
    }
    let c = match creds {
        Some(c) if creds_complete(spec, &c) => c,
        other => {
            let message = match other {
                None => "登录窗口已关闭且未取得登录 Cookie".to_string(),
                Some(c) => format_missing(spec, &c),
            };
            crate::logln(&format!("[shell-auth] {} 登录抓取未取齐凭据（{message}）", spec.platform));
            post_failure(port, "login", Some(req.id), &message).await;
            return;
        }
    };
    // identify 平台若走到这里还没认出账号（用户关窗/超时），别把匿名 Cookie 当登录结果推回：
    // PTA 游客会话无害但会让界面显示「已登录」，用户以为成功了、同步却仍只覆盖公开题集
    if spec.identify && who.is_none() {
        let message = format!(
            "未检测到 {} 登录：请在窗口里完成登录后再点一次「在应用内登录 {}」",
            spec.platform, spec.platform
        );
        crate::logln(&format!("[shell-auth] {} 未识别到登录身份，放弃推送（{message}）", spec.platform));
        post_failure(port, "login", Some(req.id), &message).await;
        return;
    }
    // identify 平台：先把账号绑好再推凭据——账号槽位只对已绑定账号开放，
    // 顺序反了会退化成「平台级暂存」，用户还得再抓一次才轮到账号同步
    //
    // ⚠ 以识别结果为准，不用前端传的 handle：用户在账号 A 的卡片里登录成了账号 B 时，
    // 把 B 的 Cookie 写进 A 的槽位会让 A 的同步去拉 B 的提交记录（静默串号）。
    // 识别结果才是事实，两者不一致时在消息里说明，让用户自己决定要不要删掉多余账号。
    let mismatch: Option<String> = match (&who, &req.handle) {
        // 只在「卡片上写了别的账号」时提示；没写（新增账号/平台级登录）不算不一致
        (Some(id), Some(want)) if *want != id.handle => Some(format!(
            "（注意：窗口里登录的是账号 {}，与卡片上的 {} 不同，已按实际登录账号保存）",
            id.handle, want
        )),
        _ => None,
    };
    let handle = match &who {
        Some(id) => {
            bind_account(port, spec.platform, &id.handle).await;
            Some(id.handle.clone())
        }
        None => req.handle.clone(),
    };
    let (pushed, message) = push_cookies(port, spec, handle.as_deref(), &c).await;
    crate::logln(&format!("[shell-auth] {} 登录抓取推送{}（{message}）", spec.platform, if pushed { "成功" } else { "失败" }));
    let mut message = message;
    if let (Some(id), true) = (&who, pushed) {
        let nick = id.nickname.as_deref().map(|n| format!("（{n}）")).unwrap_or_default();
        message = format!("{message}；已自动绑定账号 {}{nick}，可随手关闭本窗口", id.handle);
    }
    if let Some(extra) = mismatch {
        message.push_str(&extra);
    }
    post_result(port, "login", Some(req.id), pushed, &message).await;
}

/// 代理平台「立即续签」：刷新助手窗口（重导航续签 Cloudflare 凭据 + 重建守护脚本）
async fn handle_pull(app: &AppHandle, port: u16, req: &PendingRequest) {
    let Some(&(platform, worker, url)) = AGENT_PLATFORMS.iter().find(|(p, _, _)| *p == req.platform) else {
        post_failure(port, "pull", Some(req.id), &format!("不支持的平台: {}", req.platform)).await;
        return;
    };
    let label = platform_label(platform);
    match renew_agent(app, port, platform, worker, url).await {
        Some(message) => {
            crate::logln(&format!("[shell-auth] {label} 助手窗口已刷新（{message}）"));
            post_result(port, "pull", Some(req.id), true, &message).await;
        }
        None => {
            post_failure(port, "pull", Some(req.id), &format!("{label} 助手窗口未就绪：请稍候重试，或在设置页点「刷新 {label} 助手窗口」")).await;
        }
    }
}

/// 代理平台周期保活：刷新助手窗口（重导航续签 Cloudflare 凭据 + 重建守护脚本）；
/// 连续失败多半是挑战需要人工交互，弹窗请人工过盾（同一平台 2 小时内最多弹一次）
async fn keepalive_tick(app: &AppHandle, port: u16, platform: &str, worker: &str, url: &str, state: &mut KeepaliveState) {
    if !platform_configured(port, platform).await {
        state.fails = 0;
        return;
    }
    let label = platform_label(platform);
    crate::logln(&format!("[shell-auth] 保活：刷新 {label} 助手窗口（续签 Cloudflare 凭据 + 重建守护脚本）"));
    match renew_agent(app, port, platform, worker, url).await {
        Some(message) => {
            state.fails = 0;
            crate::logln(&format!("[shell-auth] {label} 保活完成（{message}）"));
            post_result(port, "keepalive", None, true, &message).await;
            return;
        }
        None => {
            state.fails += 1;
        }
    }
    if state.fails >= KEEPALIVE_FAIL_SHOW {
        state.fails = 0;
        // 冷却中（挑战一直过不去）不再弹窗：状态栏已如实报失败，反复弹窗只会打扰用户
        let cooling = state
            .last_popup
            .map(|t| t.elapsed() < KEEPALIVE_POPUP_COOLDOWN)
            .unwrap_or(false);
        if cooling {
            let message = format!("自动续签仍未成功：请到设置页点「刷新 {label} 助手窗口」手动完成验证");
            crate::logln(&format!("[shell-auth] {label} 保活连续失败（弹窗冷却中，不重复弹出）"));
            post_status(
                port,
                &json!({ "kind": "keepalive", "ok": false, "pushed": false, "message": message, "at": now_secs() }),
            )
            .await;
            return;
        }
        // 连续失败多半是挑战需要人工交互：弹出可见窗口，用户点一下即恢复
        state.last_popup = Some(tokio::time::Instant::now());
        crate::logln(&format!("[shell-auth] {label} 保活连续失败，弹出登录窗口请人工完成验证"));
        let _ = ensure_window(
            app,
            &format!("login-{platform}"),
            url,
            &format!("{label} 验证 · 请完成人机验证（完成后同步自动恢复）"),
            true,
        )
        .await;
        post_status(
            port,
            &json!({ "kind": "keepalive", "ok": false, "pushed": false,
                     "message": format!("自动续签未成功：已打开 {label} 窗口，请完成人机验证（完成后同步自动恢复）"), "at": now_secs() }),
        )
        .await;
    } else {
        let message = "助手窗口刷新失败（窗口可能被系统关闭），下轮自动重试";
        crate::logln(&format!("[shell-auth] {label} 保活未完成（{message}）"));
        post_status(
            port,
            &json!({ "kind": "keepalive", "ok": false, "pushed": false, "message": message, "at": now_secs() }),
        )
        .await;
    }
}

/// 刷新代理平台助手窗口：复用/创建隐藏窗 → 重新导航（触发 Cloudflare 重评估续签凭据）→
/// 注入守护脚本并轮询核心的 /alive 端点，脚本一上线就提前返回（把代理不可用窗口压到几秒，
/// 否则导航重建的 30 秒里用户触发的凭据检测会撞上超时变红）。成功返回展示消息。
async fn renew_agent(app: &AppHandle, port: u16, platform: &str, worker: &str, url: &str) -> Option<String> {
    let label = platform_label(platform);
    if !ensure_window(app, worker, url, &format!("{label} 助手"), false).await {
        return None;
    }
    if !navigate_window(app, worker, url) {
        return None;
    }
    let alive_path = format!("/api/qoj-agent/alive?platform={platform}");
    let deadline = tokio::time::Instant::now() + PULL_WAIT;
    loop {
        tokio::time::sleep(Duration::from_secs(2)).await;
        if app.get_webview_window(worker).is_none() {
            return None;
        }
        inject_agent(app, worker, port, platform);
        // 守护脚本一旦开始轮询核心（alive=true）即视为就绪，提前收工
        if get_json(port, &alive_path)
            .await
            .and_then(|v| v.get("alive").and_then(|a| a.as_bool()))
            .unwrap_or(false)
        {
            break;
        }
        if tokio::time::Instant::now() >= deadline {
            break;
        }
    }
    Some(format!("{label} 助手窗口已就绪（Cloudflare 验证已随导航续签，守护脚本已重建）"))
}

/// 生成 Windows 用的守护脚本（替换端口/平台占位符）。
#[cfg(windows)]
fn agent_script(port: u16, platform: &str) -> String {
    AGENT_DAEMON_SCRIPT
        .replace("__PORT__", &port.to_string())
        .replace("__PLATFORM__", platform)
}

/// 幂等注入守护脚本（Windows）：脚本在目标站页面上下文里自轮询领任务、抓页面、回传。
/// 重复注入由 window 标记挡掉；导航换文档后由壳的下一次注入重建。
#[cfg(windows)]
fn inject_agent(app: &AppHandle, label: &str, port: u16, platform: &str) {
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.eval(agent_script(port, platform));
    }
}

// macOS 助手窗为什么可以真正隐藏（issue #77 的结论）：
//
// 早期版本担心 `visible(false)` 会让 WebKit 把 WKWebView 判为不可见而降频/挂起定时器，
// 于是改成「可见但挪到屏幕外」（`position(20_000, 20_000)`）。但 AppKit 会把窗口 frame
// 约束回屏幕内（`constrainFrameRect:toScreen:`），「屏幕外的隐藏窗」实际落在屏幕右下角，
// 表现为一个**真·可见的「QOJ 助手」窗口**，用户什么都没点它就冒出来。
//
// 隐藏窗其实不影响这条链路：macOS 的轮询由壳的原生驱动（`spawn_agent_driver`）承担，
// 页面里没有常驻定时器（见 `MAC_AGENT_GRAB_FN`），只在被 `eval` 时执行一次同源 fetch；
// 而 `background_throttling(Disabled)` 在 macOS 14+ 会关掉 WKWebView 的 inactive
// scheduling，导航触发的 Cloudflare 挑战脚本照常跑。所以两个平台统一用 `visible(false)`，
// 不再依赖「窗口坐标」这种会被系统改写的副作用（见 ensure_window 的 macOS 分支）。
//
// ⚠ `visible(false)` 只是「建窗那一刻」的状态，不是终态：窗口一旦被 show 过（旧版本残留、
// 用户从任务栏/程序坞恢复、或以后有人给 ensure_window 传 visible=true），它就会一直停在
// 屏幕上——助手窗没有关闭按钮，用户只能看着它。所以隐藏窗还有第二条约束：**任何一次复用
// 都把它压回隐藏**（见 `keep_window_hidden`），驱动每一拍再复核一次（见 `enforce_hidden`）。
// 判断依据只认系统真值 `is_visible()`，不认我们自己的布尔量——那正是 issue #77 第一次
// 修复漏掉的东西：参数是对的，窗口却真的在屏幕上。

/// macOS 驱动一轮：从核心领一个任务 → 在助手窗页面里同源抓取 → 把结果回传核心。
///
/// 三跳的分工（与 Windows 脚本等价，只是驱动方从页面脚本换成了壳）：
/// 1. 领任务 / 回传结果：壳用 reqwest 打 127.0.0.1（不受 WebKit 混合内容限制）；
/// 2. 抓目标页：必须留在页面里做（eval 调 __icpcGrabRun），那才有真实 TLS 指纹与登录态。
///
/// 返回 Some(true) = 领到并处理了一个任务；Some(false) = 队列空；None = 页面上还没有抓取
/// 函数（文档没加载完 / 注入丢失），调用方下轮补注入后重试。
#[cfg(not(windows))]
async fn mac_agent_tick(app: &AppHandle, port: u16, platform: &str, worker: &str) -> Option<bool> {
    let job = post_json(port, &format!("/api/qoj-agent/next?platform={platform}"), &json!({})).await?;
    let job = job.get("job")?.clone();
    if job.is_null() {
        return Some(false);
    }
    let id = job.get("id")?.as_u64()?;
    let url = job.get("url")?.as_str()?.to_string();
    let url_js = serde_json::to_string(&url).ok()?;
    // 序号：页面结果写在全局变量里，用序号挡掉上一单的残值（导航后的旧结果也会被识别）
    let seq = MAC_GRAB_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let start_script = format!(
        "(function () {{ if (!window.__icpcGrabRun) return 'missing'; return window.__icpcGrabRun({seq}, {url_js}); }})()"
    );
    match eval_json(app, worker, &start_script, MAC_EVAL_TIMEOUT).await {
        Some(Value::String(s)) if s == "missing" => return None, // 脚本还没注入，调用方补注入
        Some(_) => {}
        None => return None,
    }
    // 轮询页面结果（WebKit 的 evaluateJavaScript 不等 Promise，只能这样取回）
    let deadline = tokio::time::Instant::now() + MAC_GRAB_BUDGET;
    let mut result: Option<Value> = None;
    while tokio::time::Instant::now() < deadline {
        tokio::time::sleep(MAC_GRAB_POLL).await;
        let probe = format!(
            "(function () {{ var r = window.__icpcGrabResult; return JSON.stringify(r && r.seq === {seq} ? r : null); }})()"
        );
        match eval_json(app, worker, &probe, MAC_EVAL_TIMEOUT).await {
            Some(Value::String(s)) => {
                let parsed: Value = serde_json::from_str(&s).unwrap_or(Value::Null);
                if !parsed.is_null() {
                    result = Some(parsed);
                    break;
                }
            }
            // 页面正在导航（WKWebView 换文档时 eval 会失败）：继续等，下一拍再试
            _ => continue,
        }
    }
    let (status, body, final_url) = match result {
        Some(r) => {
            let st = r.get("status").and_then(|v| v.as_i64()).map(|v| v as i32);
            match (st, r.get("body").and_then(|v| v.as_str())) {
                (Some(st), Some(bd)) => (
                    st,
                    bd.to_string(),
                    r.get("finalUrl").and_then(|v| v.as_str()).map(|v| v.to_string()),
                ),
                _ => {
                    let err = r
                        .get("error")
                        .and_then(|v| v.as_str())
                        .unwrap_or("助手窗口内抓取超时（页面未返回结果）");
                    crate::logln(&format!("[shell-auth] {platform} 助手窗口抓取失败：{err}"));
                    (0, String::new(), None)
                }
            }
        }
        None => {
            crate::logln(&format!("[shell-auth] {platform} 助手窗口抓取超时（页面 {url} 未在预算内返回）"));
            (0, String::new(), None)
        }
    };
    let mut payload = json!({ "id": id, "status": status, "body": body });
    if let Some(f) = final_url {
        payload["finalUrl"] = json!(f);
    }
    post_json(port, "/api/qoj-agent/result", &payload).await;
    Some(true)
}

/// eval 一次页面 JS 并取回结果（JSON 值）。WebKit / WebView2 都会把返回值序列化成 JSON 文本，
/// 字符串返回值因此是「JSON 里的字符串」，这里统一解包；超时或窗口消失返回 None。
#[cfg(not(windows))]
async fn eval_json(app: &AppHandle, worker: &str, script: &str, timeout: Duration) -> Option<Value> {
    let w = app.get_webview_window(worker)?;
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let tx = std::sync::Mutex::new(Some(tx));
    w.eval_with_callback(script.to_string(), move |v| {
        if let Ok(mut g) = tx.lock() {
            if let Some(s) = g.take() {
                let _ = s.send(v);
            }
        }
    })
    .ok()?;
    let raw = tokio::time::timeout(timeout, rx).await.ok()?.ok()?;
    let mut parsed: Value = serde_json::from_str(&raw).ok()?;
    if let Value::String(inner) = &parsed {
        if let Ok(v) = serde_json::from_str::<Value>(inner) {
            parsed = v;
        }
    }
    Some(parsed)
}

/// macOS 的常驻抓取任务：领任务 → 页面里抓 → 回传，循环到进程退出。
///
/// 与 Windows 守护脚本的差别只是「谁在循环」：Windows 是页面脚本自己轮询，macOS 是壳的
/// 任务轮询。两种情况下 /next、/result 的语义都一样，适配器与解析层零改动。
///
/// 没有助手窗时不能空转打核心：窗口未就绪就睡一会儿，等保活任务把它建出来。
///
/// ⚠ 只有「核心侧该平台已配置」才建窗（issue #77）：原先这里无条件拉起窗口，于是没配过
/// QOJ / VJudge 账号的用户一开软件就看到两个助手窗弹出来；用户把它关掉，下一拍又被拉起来
/// （关窗 = 窗口消失 = 触发重建），形成「反复跳出」。未配置就该完全不建窗——有了账号/
/// 凭据之后下一轮探测会自己补上。
#[cfg(not(windows))]
fn spawn_agent_driver(app: AppHandle, platform: &'static str, worker: &'static str) {
    tauri::async_runtime::spawn(async move {
        // 未配置时的探测节奏：起步 10 秒（用户刚绑定账号就点同步，窗口要尽快就绪），
        // 一直没配置就逐步退避到 60 秒——GET /api/settings 不算小，别长期每 10 秒问一次
        const PROBE_MIN: Duration = Duration::from_secs(10);
        const PROBE_MAX: Duration = Duration::from_secs(60);
        // 建窗失败后的重试间隔（别把「窗口建不出来」变成忙等）
        const PROVISION_RETRY: Duration = Duration::from_secs(30);
        let mut configured = false;
        let mut probe_every = PROBE_MIN;
        let mut last_probe = tokio::time::Instant::now() - PROBE_MIN;
        let mut last_provision: Option<tokio::time::Instant> = None;
        // 上次复核「助手窗是否被 show 出来」的时刻（见 enforce_hidden）
        let mut last_hidden_check = tokio::time::Instant::now() - HIDDEN_CHECK_EVERY;
        loop {
            let Some(port) = current_port(&app) else {
                tokio::time::sleep(POLL_TICK).await;
                continue;
            };
            if app.get_webview_window(worker).is_none() {
                // 窗口不在：只在「已配置」且过了重试冷却时才建，未配置就安静跳过
                if last_probe.elapsed() >= probe_every {
                    last_probe = tokio::time::Instant::now();
                    configured = platform_configured(port, platform).await;
                    probe_every = if configured {
                        PROBE_MIN
                    } else {
                        (probe_every * 2).min(PROBE_MAX)
                    };
                }
                let cooling = last_provision
                    .map(|t| t.elapsed() >= PROVISION_RETRY)
                    .unwrap_or(true);
                if configured && cooling {
                    last_provision = Some(tokio::time::Instant::now());
                    // 窗口没建（保活 20 分钟才首建）或被系统关掉了：主动拉起，
                    // 否则「一开软件就同步」会白等 20 分钟，关窗后更是永远不再工作。
                    // 幂等：renew_agent 先 ensure_window 再导航，窗口已在时只是刷新。
                    provision_agent_window(&app, port, platform, worker).await;
                }
                tokio::time::sleep(POLL_TICK).await;
                continue;
            }
            // 助手窗必须始终隐藏（issue #77）：建窗时的 visible(false) 只是初值，
            // 窗口一旦被 show 过就会一直留在屏幕上，这里每 5 秒拿系统真值复核一次并压回去
            enforce_hidden(&app, worker, &mut last_hidden_check);
            // 抓取函数可能因导航而丢失（WKWebView 的 eval 不跨文档存活）：补注入只在需要时做，
            // mac_agent_tick 返回 None 就说明页面上下文里还没有它
            match mac_agent_tick(&app, port, platform, worker).await {
                Some(true) => {} // 刚处理完一单：立刻再领（队列里常有连续多页）
                Some(false) => tokio::time::sleep(AGENT_IDLE_TICK).await,
                None => {
                    inject_agent(&app, worker, port, platform);
                    tokio::time::sleep(AGENT_RETRY_TICK).await;
                }
            }
        }
    });
}

/// 把助手窗拉起来（与保活同一条路径：建窗 + 导航 + 注入 + 等就绪）
#[cfg(not(windows))]
async fn provision_agent_window(app: &AppHandle, port: u16, platform: &str, worker: &str) {
    let Some(&(_, _, url)) = AGENT_PLATFORMS.iter().find(|(p, _, _)| *p == platform) else {
        return;
    };
    let _ = renew_agent(app, port, platform, worker, url).await;
}

/// macOS 空闲轮询间隔：队列空时的节奏（与 Windows 守护脚本的 4s 对齐，够快又不吵核心）
#[cfg(not(windows))]
const AGENT_IDLE_TICK: Duration = Duration::from_millis(1500);
/// 脚本缺失时的重试间隔（页面还在加载时别狂刷 eval）
#[cfg(not(windows))]
const AGENT_RETRY_TICK: Duration = Duration::from_millis(800);
/// 助手窗「必须隐藏」的复核间隔（issue #77）：窗口被 show 过就压回去，但不必每拍都问系统。
/// 5 秒足够——用户能看见弹窗的时长远大于这个值，而跨线程查询本身有成本。
#[cfg(not(windows))]
const HIDDEN_CHECK_EVERY: Duration = Duration::from_secs(5);

/// 抓取序号（macOS）：区分「这一单的结果」与上一单残留 / 导航前的旧结果
#[cfg(not(windows))]
static MAC_GRAB_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
/// 单页抓取预算：与适配器侧 fetchPage 的 25s 超时对齐，绝不把任务无限期挂住
#[cfg(not(windows))]
const MAC_GRAB_BUDGET: Duration = Duration::from_secs(25);
/// 页面结果轮询间隔（抓一页通常 200ms~2s）
#[cfg(not(windows))]
const MAC_GRAB_POLL: Duration = Duration::from_millis(300);
/// 单次 eval 的回调预算（页面在导航时 eval 会失败，给足但要短于抓取预算）
#[cfg(not(windows))]
const MAC_EVAL_TIMEOUT: Duration = Duration::from_secs(5);

/// 幂等注入抓取函数（macOS）：把 __icpcGrab 定义到页面上下文。
///
/// WKWebView 的 eval 不跨文档存活（每次导航就丢），所以窗口创建时用
/// initialization_script 每个文档都注入一次，这里再周期性补一遍兜底。
#[cfg(not(windows))]
fn inject_agent(app: &AppHandle, label: &str, _port: u16, _platform: &str) {
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.eval(MAC_AGENT_GRAB_FN);
    }
}

/// 把助手窗压回隐藏（幂等，可任意频次调用）。
///
/// `visible(false)` 只在建窗时生效一次，而窗口一旦被 show 过就会一直留在屏幕上
/// （助手窗没有标题栏关闭按钮，用户无从下手）。所以复用路径与驱动每一拍都来这里过一道：
/// 以系统真值 `is_visible()` 为准，**已经是隐藏的直接返回**，不重复发消息、不碰焦点。
/// 失败只记日志：隐藏不成功不该拖垮抓取链路，下一拍还会再试。
#[cfg(not(windows))]
fn keep_window_hidden(app: &AppHandle, label: &str) {
    let Some(w) = app.get_webview_window(label) else { return };
    if w.is_visible().unwrap_or(false) {
        if w.hide().is_ok() {
            crate::logln(&format!("[shell-auth] {label} 曾处于可见状态，已重新隐藏"));
        } else {
            crate::logln(&format!("[shell-auth] {label} 隐藏失败（下一拍重试）"));
        }
    }
}

/// 驱动周期复核：助手窗必须处于隐藏态（issue #77 的「真正隐藏而不是挪到窗口外」）。
///
/// 与 `keep_window_hidden` 的区别只是**节流**：驱动空闲时 1.5 秒一拍，每次都跨线程问一次
/// `is_visible()` 没必要，所以每 `HIDDEN_CHECK_EVERY` 才真去问一次系统。
#[cfg(not(windows))]
fn enforce_hidden(app: &AppHandle, label: &str, last_check: &mut tokio::time::Instant) {
    if last_check.elapsed() < HIDDEN_CHECK_EVERY {
        return;
    }
    *last_check = tokio::time::Instant::now();
    keep_window_hidden(app, label);
}

/// 建/取窗口。已存在时：可见窗 show+聚焦（不重载，保留用户浏览上下文），
/// **隐藏窗压回隐藏**（见 keep_window_hidden：只建窗时设一次 visible(false) 不够）。
async fn ensure_window(app: &AppHandle, label: &str, url: &str, title: &str, visible: bool) -> bool {
    // 助手窗永远不能可见（issue #77 的硬约束）：qoj-worker / vjudge-worker 只服务同源抓取，
    // 一旦被 show 出来就是用户看到的「助手窗口」。调用方传错也不放行——需要人工过盾时
    // 走的是 login-{platform} 这个**另一个**标签，那才是唯一允许可见的窗口。
    let visible = visible && !AGENT_PLATFORMS.iter().any(|(_, w, _)| *w == label);
    if let Some(w) = app.get_webview_window(label) {
        if visible {
            let _ = w.show();
            let _ = w.set_focus();
        } else {
            // 隐藏窗复用：窗口可能被 show 过（旧版本残留 / 用户从程序坞恢复），压回去
            #[cfg(not(windows))]
            keep_window_hidden(app, label);
        }
        return true;
    }
    let (tx, rx) = mpsc::sync_channel(1);
    let app2 = app.clone();
    let label = label.to_string();
    let url = url.to_string();
    let title = title.to_string();
    // 隐藏助手窗要能立刻工作：创建时就带上脚本（可见登录窗由 handle_login 自己补注入）
    #[cfg(windows)]
    let port = current_port(app).unwrap_or(0);
    let platform = if visible {
        None
    } else {
        AGENT_PLATFORMS.iter().find(|(_, w, _)| *w == label).map(|(p, _, _)| *p)
    };
    let queued = app.run_on_main_thread(move || {
        // WebView2 同一用户数据目录 → 各窗共享 Cookie 存储；UA 显式统一（见 WEBVIEW_UA）
        let mut builder = WebviewWindowBuilder::new(
            &app2,
            label,
            WebviewUrl::External(url.parse().expect("合法平台 URL")),
        )
        .title(title)
        .inner_size(1080.0, 800.0)
        .user_agent(WEBVIEW_UA);
        if !visible {
            // 隐藏窗建窗三件套：不可见 + 不抢焦点 + 不进任务栏。
            // 只写 visible(false) 时窗口仍是「已创建」的活跃窗口：tao 的 focused 默认是 true，
            // 而 WebView2 的隐藏窗会在任务栏留一个条目（用户能点回来 → 就变成可见窗口了）。
            // 三者一起给，窗口从创建那一刻起就不具备「被用户叫出来」的入口。
            // （skip_taskbar 在 macOS 上是 no-op——Tauri 文档明确 Unsupported，macOS 靠
            //   visible(false) + 下面的 keep_window_hidden 兜住。）
            builder = builder
                .visible(false)
                .focused(false)
                .skip_taskbar(true);
            #[cfg(windows)]
            {
                // WebView2 会把 initialization_script 在每个新文档里重放：这里带端口，
                // 脚本一就位就能自己领任务（WKWebView 分支不需要端口，见下方注释）
                if let Some(p) = platform {
                    builder = builder.initialization_script(agent_script(port, p));
                }
            }
            #[cfg(not(windows))]
            {
                // macOS：可见性已在上面统一设成 false，理由见文件头「macOS 助手窗为什么
                // 可以真正隐藏」（旧写法「挪到屏幕外」会被 AppKit 拉回屏幕内 → 用户看到弹窗）。
                // background_throttling 只在 macOS 14+ 生效，老系统靠驱动按需 eval，不依赖页面定时器。
                builder = builder
                    .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled);
                if platform.is_some() {
                    // WKWebView 的 eval 不跨文档存活：每个新文档一开始就注入抓取函数
                    builder = builder.initialization_script(MAC_AGENT_GRAB_FN);
                }
            }
        }
        let _ = tx.send(builder.build().is_ok());
    });
    queued.is_ok() && rx.recv_timeout(Duration::from_secs(15)).unwrap_or(false)
}

/// 重新导航到平台首页。navigate 与 supervise 同款跨线程调用（见 main.rs::navigate）。
fn navigate_window(app: &AppHandle, label: &str, url: &str) -> bool {
    match app.get_webview_window(label) {
        Some(w) => matches!(w.navigate(url.parse().expect("合法平台 URL")), Ok(())),
        None => false,
    }
}

/// 读平台域下的凭据 Cookie（按 LoginSpec 归并字段 key）。
/// ⚠ 必须在非主线程调用：tauri 文档明确 Windows 上于同步命令/事件处理（主线程）
/// 中读取会死锁（WebView2 issue）；本函数只从凭据任务的 tokio 线程调用。
/// 返回 None = 窗口不存在或未读到任何目标 Cookie；值缺失 = 该项 Cookie 不存在。
fn read_cookies(app: &AppHandle, label: &str, spec: &LoginSpec) -> Option<Creds> {
    let w = app.get_webview_window(label)?;
    let url: tauri::Url = spec.url.parse().expect("合法平台 URL");
    let cookies = w.cookies_for_url(url).ok()?;
    let mut out: Creds = Vec::new();
    for (name, key) in spec.fields {
        if out.iter().any(|(k, _)| k == key) {
            continue; // 同 key 的旧名兜底项：已有值（新名先到）即跳过
        }
        if let Some(c) = cookies.iter().find(|c| c.name() == *name) {
            let v = c.value().to_string();
            if !v.is_empty() {
                out.push((key.to_string(), v));
            }
        }
    }
    if out.is_empty() {
        return None;
    }
    Some(out)
}

/// identify 平台识别出的登录账号（handle 可直接用于同步；nickname 仅用于展示）
struct Identity {
    handle: String,
    nickname: Option<String>,
}

/// 询问核心「这份 Cookie 属于哪个账号」（核心走适配器的 identify，如 PTA 查 passport）。
/// 未登录 / 未实现 / 网络失败一律 None：调用方继续等，不据此判定失败。
async fn identify(port: u16, platform: &str, cookie: &str) -> Option<Identity> {
    let body = json!({ "platform": platform, "cookie": cookie });
    let v = post_json(port, "/api/settings/cookies/identify", &body).await?;
    if v.get("ok").and_then(|o| o.as_bool()) != Some(true) {
        return None;
    }
    let handle = v.get("handle").and_then(|h| h.as_str())?.trim().to_string();
    if handle.is_empty() {
        return None;
    }
    let nickname = v
        .get("nickname")
        .and_then(|n| n.as_str())
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty());
    Some(Identity { handle, nickname })
}

/// 把识别出的账号登记为已绑定账号（幂等：核心对同 handle 只重新启用，不清数据）。
/// 失败只记日志：凭据仍会推送，退化成「平台级暂存」，用户可手动绑定后再抓一次。
async fn bind_account(port: u16, platform: &str, handle: &str) {
    let body = json!({ "platform": platform, "handle": handle });
    match post_json(port, "/api/settings/accounts", &body).await {
        Some(_) => crate::logln(&format!("[shell-auth] {platform} 账号 {handle} 已绑定（自动识别）")),
        None => crate::logln(&format!("[shell-auth] {platform} 账号 {handle} 自动绑定失败，凭据将暂存到平台级")),
    }
}

/// Creds → Cookie 请求头文本（identify 的输入）。
///
/// Creds 存的是**字段 key → 值**（read_cookies 已把「同 key 多名字」归并成一个），
/// 而核心那边要的是真实 Cookie 名，所以靠 LoginSpec.fields 反查：
/// 按字段表顺序走一遍，同 key 的多个候选名取第一个有值的（与 read_cookies 同一口径）。
fn cookie_header(spec: &LoginSpec, creds: &Creds) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut done: Vec<&str> = Vec::new();
    for (name, key) in spec.fields {
        if done.contains(key) {
            continue;
        }
        if let Some((_, value)) = creds.iter().find(|(k, _)| k == key) {
            done.push(key);
            parts.push(format!("{name}={value}"));
        }
    }
    parts.join("; ")
}

/// 是否取齐了该平台的全部凭据字段（字段表中每个 key 都有值）
fn creds_complete(spec: &LoginSpec, creds: &Creds) -> bool {
    spec.fields.iter().all(|(_, key)| creds.iter().any(|(k, _)| k == key))
}

/// 部分 Cookie 缺失时的提示（列出缺哪些，便于用户对照站点登录状态）
fn format_missing(spec: &LoginSpec, creds: &Creds) -> String {
    let missing: Vec<&str> = spec
        .fields
        .iter()
        .filter(|(_, key)| !creds.iter().any(|(k, _)| k == key))
        .map(|(name, _)| *name)
        .collect();
    format!("已抓到部分 Cookie，还缺：{}。请在窗口里完成登录（含人机验证）后重试", missing.join("、"))
}

// ---------- 凭据推送 ----------

/// 推送凭据到核心：
/// - 带 handle：只写该账号的凭槽位（多账号按账号分别抓取的定向通道）；
/// - 不带 handle：写该平台全部已绑定账号槽位（同步按账号槽位取凭据，漏推等于没保存）；
///   无任何已绑定账号则写平台级（影子值，供题库爬取/榜单等非账号功能；账号同步不走影子值，
///   消息里提示用户绑定后再抓一次）。
/// - UA（QOJ）：configOnly 语义，写平台级 ua.qoj（首个请求顺带即可，全部账号共用）。
/// 返回 (是否全部成功, 展示消息)。
async fn push_cookies(port: u16, spec: &LoginSpec, handle: Option<&str>, creds: &Creds) -> (bool, String) {
    let settings = get_json(port, "/api/settings").await;
    let mut targets: Vec<String> = Vec::new();
    if let Some(h) = handle {
        targets.push(h.to_string());
    } else if let Some(s) = &settings {
        if let Some(slots) = s.pointer(&format!("/accountCreds/{}", spec.platform)).and_then(|v| v.as_object()) {
            targets.extend(slots.keys().cloned());
        }
    }
    if targets.is_empty() {
        let ok = post_cookies(port, spec, None, creds).await.is_some();
        return (
            ok,
            if ok {
                format!("已保存 {} 平台级凭据（暂存：绑定账号后请在账号卡片重新抓取，账号同步只认账号槽位）", spec.platform)
            } else {
                "Cookie 写入设置失败".into()
            },
        );
    }
    let mut all_ok = true;
    let mut saved = 0usize;
    for target in &targets {
        let ok = post_cookies(port, spec, Some(target), creds).await.is_some();
        if ok {
            saved += 1;
        } else {
            all_ok = false;
        }
    }
    let scope = if handle.is_some() {
        format!("账号 {handle} 的凭据槽位", handle = targets[0])
    } else {
        format!("{}/{} 个账号槽位", saved, targets.len())
    };
    (all_ok, format!("已保存 {} 凭据（{scope}）", spec.platform))
}

/// 单次 POST /api/settings/cookies：账号级（带 handle）或平台级（不带）
async fn post_cookies(port: u16, spec: &LoginSpec, handle: Option<&str>, creds: &Creds) -> Option<Value> {
    let mut fields = Map::new();
    for (k, v) in creds {
        fields.insert(k.clone(), json!(v));
    }
    if spec.ua {
        fields.insert("ua".into(), json!(WEBVIEW_UA));
    }
    let mut body = json!({ "platform": spec.platform, "cookieFields": fields });
    if let Some(h) = handle {
        body["handle"] = json!(h);
    }
    post_json(port, "/api/settings/cookies", &body).await
}

/// 核心侧某代理平台是否已配置（有已绑定账号、账号槽位或平台级影子值）——未配置则保活静默跳过。
/// VJudge 无需 Cookie，只看是否有已绑定账号；QOJ 另看凭据槽位/平台级影子值。
async fn platform_configured(port: u16, platform: &str) -> bool {
    let Some(s) = get_json(port, "/api/settings").await else {
        return false;
    };
    let has_account = s
        .get("accounts")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter().any(|a| {
                a.get("platform").and_then(|p| p.as_str()) == Some(platform)
                    && a.get("enabled").and_then(|e| e.as_i64()).unwrap_or(1) != 0
            })
        })
        .unwrap_or(false);
    let acct = s
        .pointer(&format!("/accountCreds/{platform}"))
        .and_then(|v| v.as_object())
        .map(|o| !o.is_empty())
        .unwrap_or(false);
    let shadow = s
        .pointer(&format!("/cookies/{platform}/configured"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    has_account || acct || shadow
}

// ---------- 基础设施 ----------

/// pending 请求（POST /pending 的 request 字段）
struct PendingRequest {
    id: u64,
    action: String,
    platform: String,
    handle: Option<String>,
}

async fn pop_pending(port: u16) -> Option<PendingRequest> {
    let v = post_json(port, "/api/settings/shell-auth/pending", &json!({})).await?;
    let req = v.get("request")?;
    let id = req.get("id")?.as_u64()?;
    let action = req.get("action")?.as_str()?.to_string();
    let platform = req.get("platform")?.as_str()?.to_string();
    let handle = req.get("handle").and_then(|h| h.as_str()).map(|h| h.to_string());
    Some(PendingRequest { id, action, platform, handle })
}

fn current_port(app: &AppHandle) -> Option<u16> {
    let state: &PortState = app.state::<PortState>().inner();
    *state.lock().ok()?
}

/// 壳 → 核心的回环 HTTP 客户端。
///
/// 与 discovery::client 同理必须 `.no_proxy()`（issue #66）：这是一条纯回环调用，
/// 一旦被 reqwest 的 system-proxy 塞进用户系统代理，凭据桥与后续接口全部失效——
/// 而用户在浏览器里打开同一地址却是正常的（浏览器自己会旁路 localhost），
/// 表现得像「只有桌面版坏」。回环地址不经过代理是这里的硬约束。
fn http() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(8))
            .build()
            .expect("构建壳凭据桥 HTTP 客户端失败")
    })
}

async fn get_json(port: u16, path: &str) -> Option<Value> {
    http()
        .get(format!("http://127.0.0.1:{port}{path}"))
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?
        .json()
        .await
        .ok()
}

async fn post_json(port: u16, path: &str, body: &Value) -> Option<Value> {
    http()
        .post(format!("http://127.0.0.1:{port}{path}"))
        .json(body)
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?
        .json()
        .await
        .ok()
}

/// 回报动作成功/失败（kind=login/pull/keepalive；id 缺省 = 保活）
async fn post_result(port: u16, kind: &str, id: Option<u64>, pushed: bool, message: &str) {
    let mut payload = json!({ "kind": kind, "ok": pushed, "pushed": pushed, "message": message, "at": now_secs() });
    if let Some(i) = id {
        payload["id"] = json!(i);
    }
    post_status(port, &payload).await;
}

/// 回报动作失败（ok=false）
async fn post_failure(port: u16, kind: &str, id: Option<u64>, message: &str) {
    post_result(port, kind, id, false, message).await;
}

/// 回报状态到核心（best-effort：失败只记日志，不影响主流程）
async fn post_status(port: u16, body: &Value) {
    if post_json(port, "/api/settings/shell-auth/status", body).await.is_none() {
        crate::logln("[shell-auth] 状态回报失败（核心可能正在重启）");
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}
