#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! ICPC 备赛工作台桌面壳：
//! - 启动时拉起同目录的 icpc-core.exe（无窗口核心，ICPC_EMBEDDED=1 不抢浏览器）
//! - 探测核心服务端口（3001-3020），把原生窗口导航到应用页面
//! - 看护循环：探活连续失败才认定掉线，先静默原地恢复（不重载页面），
//!   超过静默预算才切加载页；恢复失败且核心无响应时强制结束并重拉
//! - 单实例：重复启动只聚焦已有窗口
//! - 壳与核心的运行日志都落盘（data/logs/core.log），「莫名重启」有迹可循

mod discovery;
mod shell_auth;

use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::Child;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

// WebviewUrl 仅在建窗（setup）使用，run 回调路径不需要
#[allow(unused_imports)]
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

fn show_main(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[tauri::command]
fn background_visible(app: tauri::AppHandle) -> bool {
    app.get_webview_window("main")
        .map(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false))
        .unwrap_or(false)
}

// ---------- 全局 AI 助手悬浮窗（独立置顶原生窗口 `assistant`） ----------
//
// 由原生窗口承载 Assistant 页面（?assistantWindow=1），始终置顶、无边框、不占任务栏：
// - 气泡态 60×60 圆形悬浮球（默认启动态）：点开即展开，可拖动；
// - 展开态可自由缩放/拖动（几何持久化到 data/assistant-window.json）；
// - 托盘「AI 助手」与全局快捷键 Ctrl/⌘+Alt+I 随时呼出/隐藏；
// - 主窗口与助手窗口同源，深链与会话同步经 localStorage/页面状态完成，
//   Rust 侧只负责窗口生命周期与几何。

const ASSISTANT_LABEL: &str = "assistant";
const ASSISTANT_SHORTCUT: &str = "CommandOrControl+Alt+I";
#[cfg(target_os = "macos")]
const ASSISTANT_SHORTCUT_LABEL: &str = "⌘⌥I";
#[cfg(not(target_os = "macos"))]
const ASSISTANT_SHORTCUT_LABEL: &str = "Ctrl+Alt+I";
const ASSISTANT_PREFS_FILE: &str = "assistant-window.json";
/// 气泡态窗口边长（逻辑像素）
const ASSISTANT_BUBBLE_SIZE: f64 = 60.0;
const ASSISTANT_DEFAULT_WIDTH: f64 = 420.0;
const ASSISTANT_DEFAULT_HEIGHT: f64 = 700.0;
const ASSISTANT_MIN_WIDTH: f64 = 360.0;
const ASSISTANT_MIN_HEIGHT: f64 = 480.0;
const ASSISTANT_MARGIN: f64 = 24.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum AssistantMode {
    Bubble,
    Expanded,
}

impl Default for AssistantMode {
    fn default() -> Self {
        Self::Bubble
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
struct AssistantRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
struct AssistantPoint {
    x: f64,
    y: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
struct AssistantPrefs {
    /// 用户是否保留窗口显示（点 X 隐藏后下次启动不再自动出现；默认显示气泡）
    visible: bool,
    mode: AssistantMode,
    /// 展开态几何（逻辑像素）
    expanded: Option<AssistantRect>,
    /// 气泡态左上角（逻辑像素）
    bubble: Option<AssistantPoint>,
}

impl Default for AssistantPrefs {
    fn default() -> Self {
        Self {
            visible: true,
            mode: AssistantMode::Bubble,
            expanded: None,
            bubble: None,
        }
    }
}

type AssistantPrefsState = Mutex<AssistantPrefs>;

static ASSISTANT_SAVE_GENERATION: AtomicU64 = AtomicU64::new(0);

type MonitorArea = (f64, f64, f64, f64);

fn assistant_data_dir() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        macos_data_dir().unwrap_or_else(|| exe_dir().join("data"))
    }
    #[cfg(not(target_os = "macos"))]
    {
        exe_dir().join("data")
    }
}

fn assistant_prefs_path() -> PathBuf {
    assistant_data_dir().join(ASSISTANT_PREFS_FILE)
}

fn load_assistant_prefs() -> AssistantPrefs {
    std::fs::read_to_string(assistant_prefs_path())
        .ok()
        .and_then(|text| serde_json::from_str::<AssistantPrefs>(&text).ok())
        .unwrap_or_default()
}

fn save_assistant_prefs(prefs: &AssistantPrefs) {
    let path = assistant_prefs_path();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(text) = serde_json::to_string_pretty(prefs) {
        let _ = std::fs::write(path, text);
    }
}

fn snapshot_assistant_prefs(app: &tauri::AppHandle) -> AssistantPrefs {
    app.state::<AssistantPrefsState>()
        .inner()
        .lock()
        .map(|prefs| prefs.clone())
        .unwrap_or_default()
}

fn schedule_assistant_prefs_save(app: &tauri::AppHandle) {
    let generation = ASSISTANT_SAVE_GENERATION.fetch_add(1, Ordering::Relaxed) + 1;
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        if ASSISTANT_SAVE_GENERATION.load(Ordering::Relaxed) == generation {
            let prefs = snapshot_assistant_prefs(&handle);
            save_assistant_prefs(&prefs);
        }
    });
}

fn assistant_abs_url(port: u16) -> tauri::Url {
    format!("http://127.0.0.1:{port}/?assistantWindow=1")
        .parse()
        .expect("合法的 AI 助手 URL")
}

fn monitor_logical_area(monitor: &tauri::Monitor) -> MonitorArea {
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    (
        area.position.x as f64 / scale,
        area.position.y as f64 / scale,
        area.size.width as f64 / scale,
        area.size.height as f64 / scale,
    )
}

fn assistant_monitor_areas(window: &tauri::WebviewWindow) -> (Vec<MonitorArea>, MonitorArea) {
    let primary = window
        .primary_monitor()
        .ok()
        .flatten()
        .map(|monitor| monitor_logical_area(&monitor));
    let mut areas: Vec<MonitorArea> = window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(monitor_logical_area)
        .collect();
    if areas.is_empty() {
        if let Some(area) = primary {
            areas.push(area);
        }
    }
    let primary_area = primary
        .or_else(|| areas.first().copied())
        .unwrap_or((0.0, 0.0, 1280.0, 800.0));
    if areas.is_empty() {
        areas.push(primary_area);
    }
    (areas, primary_area)
}

fn default_expanded_rect(area: MonitorArea) -> AssistantRect {
    let (ax, ay, aw, ah) = area;
    let max_width = (aw - ASSISTANT_MARGIN * 2.0).max(ASSISTANT_MIN_WIDTH);
    let max_height = (ah - ASSISTANT_MARGIN * 2.0).max(ASSISTANT_MIN_HEIGHT);
    let width = ASSISTANT_DEFAULT_WIDTH.clamp(ASSISTANT_MIN_WIDTH, max_width);
    let height = ASSISTANT_DEFAULT_HEIGHT.clamp(ASSISTANT_MIN_HEIGHT, max_height);
    AssistantRect {
        x: ax + aw - width - ASSISTANT_MARGIN,
        y: ay + ah - height - ASSISTANT_MARGIN,
        width,
        height,
    }
}

fn default_bubble_point(area: MonitorArea) -> AssistantPoint {
    let (ax, ay, aw, ah) = area;
    AssistantPoint {
        x: ax + aw - ASSISTANT_BUBBLE_SIZE - ASSISTANT_MARGIN,
        y: ay + ah - ASSISTANT_BUBBLE_SIZE - ASSISTANT_MARGIN,
    }
}

fn clamp_rect_to_area(rect: AssistantRect, area: MonitorArea) -> AssistantRect {
    let (ax, ay, aw, ah) = area;
    let width = rect
        .width
        .clamp(ASSISTANT_MIN_WIDTH, aw.max(ASSISTANT_MIN_WIDTH));
    let height = rect
        .height
        .clamp(ASSISTANT_MIN_HEIGHT, ah.max(ASSISTANT_MIN_HEIGHT));
    let max_x = (ax + aw - width).max(ax);
    let max_y = (ay + ah - height).max(ay);
    AssistantRect {
        x: rect.x.clamp(ax, max_x),
        y: rect.y.clamp(ay, max_y),
        width,
        height,
    }
}

fn clamp_rect_to_areas(rect: AssistantRect, areas: &[MonitorArea]) -> AssistantRect {
    for area in areas {
        let (ax, ay, aw, ah) = *area;
        let overlaps = rect.x + rect.width > ax
            && rect.x < ax + aw
            && rect.y + rect.height > ay
            && rect.y < ay + ah;
        if overlaps {
            return clamp_rect_to_area(rect, *area);
        }
    }
    clamp_rect_to_area(rect, areas.first().copied().unwrap_or((0.0, 0.0, 1280.0, 800.0)))
}

fn clamp_point_to_area(point: AssistantPoint, area: MonitorArea) -> AssistantPoint {
    let (ax, ay, aw, ah) = area;
    AssistantPoint {
        x: point.x.clamp(ax, (ax + aw - ASSISTANT_BUBBLE_SIZE).max(ax)),
        y: point.y.clamp(ay, (ay + ah - ASSISTANT_BUBBLE_SIZE).max(ay)),
    }
}

fn clamp_point_to_areas(point: AssistantPoint, areas: &[MonitorArea]) -> AssistantPoint {
    for area in areas {
        let (ax, ay, aw, ah) = *area;
        if point.x >= ax && point.x < ax + aw && point.y >= ay && point.y < ay + ah {
            return clamp_point_to_area(point, *area);
        }
    }
    clamp_point_to_area(point, areas.first().copied().unwrap_or((0.0, 0.0, 1280.0, 800.0)))
}

fn window_geometry_logical(window: &tauri::WebviewWindow) -> Option<(f64, f64, f64, f64)> {
    let position = window.outer_position().ok()?;
    let size = window.outer_size().ok()?;
    let scale = window.scale_factor().ok()?;
    if scale <= 0.0 {
        return None;
    }
    Some((
        position.x as f64 / scale,
        position.y as f64 / scale,
        size.width as f64 / scale,
        size.height as f64 / scale,
    ))
}

fn record_assistant_geometry(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window(ASSISTANT_LABEL) else {
        return;
    };
    // 创建初期（.visible(false)）也会发 Resized/Moved；此时记录的是临时初始几何，
    // 会把首次启动的默认气泡位置带偏。只认用户可见状态下的几何变化。
    if !window.is_visible().unwrap_or(false) {
        return;
    }
    let Some((x, y, width, height)) = window_geometry_logical(&window) else {
        return;
    };
    let changed = {
        let state = app.state::<AssistantPrefsState>();
        let Ok(mut prefs) = state.inner().lock() else {
            return;
        };
        match prefs.mode {
            AssistantMode::Expanded => {
                if width < ASSISTANT_MIN_WIDTH - 4.0 || height < ASSISTANT_MIN_HEIGHT - 4.0 {
                    false
                } else {
                    let next = AssistantRect { x, y, width, height };
                    let same = prefs
                        .expanded
                        .map(|r| {
                            (r.x - next.x).abs() < 0.5
                                && (r.y - next.y).abs() < 0.5
                                && (r.width - next.width).abs() < 0.5
                                && (r.height - next.height).abs() < 0.5
                        })
                        .unwrap_or(false);
                    if same {
                        false
                    } else {
                        prefs.expanded = Some(next);
                        true
                    }
                }
            }
            AssistantMode::Bubble => {
                let next = AssistantPoint { x, y };
                let same = prefs
                    .bubble
                    .map(|p| (p.x - next.x).abs() < 0.5 && (p.y - next.y).abs() < 0.5)
                    .unwrap_or(false);
                if same {
                    false
                } else {
                    prefs.bubble = Some(next);
                    true
                }
            }
        }
    };
    if changed {
        schedule_assistant_prefs_save(app);
    }
}

fn ensure_assistant_window(app: &tauri::AppHandle) -> Result<tauri::WebviewWindow, String> {
    if let Some(window) = app.get_webview_window(ASSISTANT_LABEL) {
        return Ok(window);
    }
    let port = {
        let guard = app
            .state::<PortState>()
            .inner()
            .lock()
            .map_err(|_| "本地服务状态不可用".to_string())?;
        (*guard).ok_or_else(|| "本地服务尚未就绪".to_string())?
    };
    WebviewWindowBuilder::new(
        app,
        ASSISTANT_LABEL,
        WebviewUrl::External(assistant_abs_url(port)),
    )
    .title("ICPC AI 助手")
    .inner_size(ASSISTANT_DEFAULT_WIDTH, ASSISTANT_DEFAULT_HEIGHT)
    .min_inner_size(ASSISTANT_BUBBLE_SIZE, ASSISTANT_BUBBLE_SIZE)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .shadow(false)
    .resizable(true)
    .visible(false)
    .build()
    .map_err(|err| format!("无法创建 AI 助手窗口: {err}"))
}

fn expand_assistant_inner(app: &tauri::AppHandle, window: &tauri::WebviewWindow, focus: bool) {
    let (areas, primary) = assistant_monitor_areas(window);
    let saved = snapshot_assistant_prefs(app).expanded;
    let rect = saved
        .map(|rect| clamp_rect_to_areas(rect, &areas))
        .unwrap_or_else(|| default_expanded_rect(primary));
    {
        let state = app.state::<AssistantPrefsState>();
        if let Ok(mut prefs) = state.inner().lock() {
            prefs.mode = AssistantMode::Expanded;
            prefs.visible = true;
            prefs.expanded = Some(rect);
        }
    }
    let _ = window.set_resizable(true);
    let _ = window.set_min_size(Some(tauri::LogicalSize::new(
        ASSISTANT_MIN_WIDTH,
        ASSISTANT_MIN_HEIGHT,
    )));
    let _ = window.set_size(tauri::LogicalSize::new(rect.width, rect.height));
    let _ = window.set_position(tauri::LogicalPosition::new(rect.x, rect.y));
    let _ = window.set_always_on_top(true);
    let _ = window.show();
    if focus {
        let _ = window.set_focus();
    }
    save_assistant_prefs(&snapshot_assistant_prefs(app));
}

fn collapse_assistant_inner(app: &tauri::AppHandle, window: &tauri::WebviewWindow) {
    let (areas, primary) = assistant_monitor_areas(window);
    let prefs = snapshot_assistant_prefs(app);
    let expanded_now = if prefs.mode == AssistantMode::Expanded {
        window_geometry_logical(window)
            .filter(|(_, _, width, height)| {
                *width >= ASSISTANT_MIN_WIDTH - 4.0 && *height >= ASSISTANT_MIN_HEIGHT - 4.0
            })
            .map(|(x, y, width, height)| AssistantRect { x, y, width, height })
            .or(prefs.expanded)
    } else {
        prefs.expanded
    };
    let point = prefs
        .bubble
        .map(|point| clamp_point_to_areas(point, &areas))
        .unwrap_or_else(|| default_bubble_point(primary));
    {
        let state = app.state::<AssistantPrefsState>();
        if let Ok(mut guard) = state.inner().lock() {
            guard.mode = AssistantMode::Bubble;
            guard.visible = true;
            guard.expanded = expanded_now;
            guard.bubble = Some(point);
        }
    }
    let _ = window.set_resizable(false);
    let _ = window.set_min_size(Some(tauri::LogicalSize::new(
        ASSISTANT_BUBBLE_SIZE,
        ASSISTANT_BUBBLE_SIZE,
    )));
    let _ = window.set_size(tauri::LogicalSize::new(
        ASSISTANT_BUBBLE_SIZE,
        ASSISTANT_BUBBLE_SIZE,
    ));
    let _ = window.set_position(tauri::LogicalPosition::new(point.x, point.y));
    let _ = window.set_always_on_top(true);
    let _ = window.show();
    save_assistant_prefs(&snapshot_assistant_prefs(app));
}

fn hide_assistant_inner(app: &tauri::AppHandle) {
    {
        let state = app.state::<AssistantPrefsState>();
        if let Ok(mut prefs) = state.inner().lock() {
            prefs.visible = false;
        }
    }
    if let Some(window) = app.get_webview_window(ASSISTANT_LABEL) {
        let _ = window.hide();
    }
    save_assistant_prefs(&snapshot_assistant_prefs(app));
}

fn open_assistant_inner(app: &tauri::AppHandle) -> Result<(), String> {
    let window = ensure_assistant_window(app)?;
    expand_assistant_inner(app, &window, true);
    Ok(())
}

fn toggle_assistant_window(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window(ASSISTANT_LABEL) else {
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(err) = open_assistant_inner(&handle) {
                logln(&format!("[shell] 无法打开 AI 助手窗口: {err}"));
            }
        });
        return;
    };
    let prefs = snapshot_assistant_prefs(app);
    let visible = window.is_visible().unwrap_or(false);
    let focused = window.is_focused().unwrap_or(false);
    if visible && focused {
        hide_assistant_inner(app);
    } else if prefs.mode == AssistantMode::Bubble {
        expand_assistant_inner(app, &window, true);
    } else {
        {
            let state = app.state::<AssistantPrefsState>();
            if let Ok(mut guard) = state.inner().lock() {
                guard.visible = true;
            }
        }
        let _ = window.show();
        let _ = window.set_focus();
        save_assistant_prefs(&snapshot_assistant_prefs(app));
    }
}

fn restore_assistant_window(app: &tauri::AppHandle) {
    let prefs = snapshot_assistant_prefs(app);
    if !prefs.visible || app.get_webview_window(ASSISTANT_LABEL).is_some() {
        return;
    }
    match ensure_assistant_window(app) {
        Ok(window) => {
            if prefs.mode == AssistantMode::Bubble {
                collapse_assistant_inner(app, &window);
            } else {
                expand_assistant_inner(app, &window, false);
            }
        }
        Err(err) => logln(&format!("[shell] 恢复 AI 助手窗口失败: {err}")),
    }
}

fn sync_assistant_window(app: &tauri::AppHandle, port: u16) {
    if let Some(window) = app.get_webview_window(ASSISTANT_LABEL) {
        let _ = window.navigate(assistant_abs_url(port));
    } else {
        restore_assistant_window(app);
    }
}

#[tauri::command]
async fn open_assistant_window(app: tauri::AppHandle) -> Result<(), String> {
    open_assistant_inner(&app)
}

#[tauri::command]
fn collapse_assistant_window(app: tauri::AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window(ASSISTANT_LABEL)
        .ok_or_else(|| "AI 助手窗口尚未打开".to_string())?;
    collapse_assistant_inner(&app, &window);
    Ok(())
}

#[tauri::command]
fn hide_assistant_window(app: tauri::AppHandle) {
    hide_assistant_inner(&app);
}

#[tauri::command]
fn assistant_window_drag(app: tauri::AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window(ASSISTANT_LABEL)
        .ok_or_else(|| "AI 助手窗口尚未打开".to_string())?;
    window.start_dragging().map_err(|err| err.to_string())
}

#[tauri::command]
fn assistant_window_resize(app: tauri::AppHandle, edge: String) -> Result<(), String> {
    use tauri_runtime::ResizeDirection;
    let direction = match edge.as_str() {
        "n" => ResizeDirection::North,
        "s" => ResizeDirection::South,
        "e" => ResizeDirection::East,
        "w" => ResizeDirection::West,
        "ne" => ResizeDirection::NorthEast,
        "nw" => ResizeDirection::NorthWest,
        "se" => ResizeDirection::SouthEast,
        "sw" => ResizeDirection::SouthWest,
        _ => return Err("未知的缩放方向".into()),
    };
    let window = app
        .get_webview_window(ASSISTANT_LABEL)
        .ok_or_else(|| "AI 助手窗口尚未打开".to_string())?;
    let webview: &tauri::Webview = window.as_ref();
    webview
        .window()
        .start_resize_dragging(direction)
        .map_err(|err| err.to_string())
}

#[tauri::command]
fn navigate_main_window(app: tauri::AppHandle, route: String) -> Result<(), String> {
    if !route.starts_with('/') || route.starts_with("//") {
        return Err("无效的站内路径".into());
    }
    show_main(&app);
    Ok(())
}

/// 桌面端本地 C++ 工作流。只接受用户明确选择的目录，命令与参数通过
/// `Command` 分开传递，不经过 shell。浏览器版不会暴露这个 command。
#[tauri::command]
fn run_local_cpp(request: serde_json::Value) -> Result<serde_json::Value, String> {
    let cwd = request.get("cwd").and_then(|v| v.as_str()).ok_or("请选择工作目录")?;
    let root = std::path::PathBuf::from(cwd);
    if !root.is_dir() { return Err("工作目录不存在或不是目录".into()); }
    let source = request.get("source").and_then(|v| v.as_str()).unwrap_or("");
    if source.trim().is_empty() { return Err("源码不能为空".into()); }
    let input = request.get("input").and_then(|v| v.as_str()).unwrap_or("");
    let expected = request.get("expected").and_then(|v| v.as_str());
    let generator = request.get("generator").and_then(|v| v.as_str());
    let reference_source = request.get("referenceSource").and_then(|v| v.as_str());
    let timeout_ms = request.get("timeoutMs").and_then(|v| v.as_u64()).unwrap_or(3000).clamp(100, 30_000);
    let iterations = request.get("iterations").and_then(|v| v.as_u64()).unwrap_or(1).clamp(1, 1000);
    let run_dir = root.join(".icpc-workbench-run");
    std::fs::create_dir_all(&run_dir).map_err(|e| format!("无法创建运行目录: {e}"))?;
    let nonce = format!("{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis());
    let source_path = run_dir.join(format!("main-{nonce}.cpp"));
    let binary_path = run_dir.join(format!("main-{nonce}.exe"));
    std::fs::write(&source_path, source).map_err(|e| format!("写入源码失败: {e}"))?;
    let compiler = if cfg!(windows) { "g++" } else { "g++" };
    let compile = Command::new(compiler).current_dir(&root)
        .args([source_path.to_string_lossy().as_ref(), "-std=c++17", "-O2", "-pipe", "-o"])
        .arg(&binary_path).output().map_err(|e| format!("无法启动 g++: {e}"))?;
    if !compile.status.success() {
        let _ = std::fs::remove_file(&source_path); let _ = std::fs::remove_file(&binary_path);
        return Ok(serde_json::json!({"ok": false, "stage": "compile", "stdout": String::from_utf8_lossy(&compile.stdout), "stderr": String::from_utf8_lossy(&compile.stderr)}));
    }
    let run_once = |program: &std::path::Path, data: &str| -> Result<serde_json::Value, String> {
        let mut child = Command::new(program).current_dir(&root).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| format!("启动程序失败: {e}"))?;
        if let Some(mut stdin) = child.stdin.take() { stdin.write_all(data.as_bytes()).map_err(|e| format!("写入输入失败: {e}"))?; }
        let stdout = child.stdout.take().ok_or("无法读取程序输出")?;
        let stderr = child.stderr.take().ok_or("无法读取程序错误输出")?;
        let read_capped = |mut stream: Box<dyn Read + Send>| -> std::thread::JoinHandle<String> {
            std::thread::spawn(move || {
                let mut kept = Vec::new();
                let mut chunk = [0u8; 8192];
                loop {
                    match stream.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => { let remaining = 1_048_576usize.saturating_sub(kept.len()); kept.extend_from_slice(&chunk[..n.min(remaining)]); }
                    }
                }
                String::from_utf8_lossy(&kept).into_owned()
            })
        };
        let stdout_reader = read_capped(Box::new(stdout));
        let stderr_reader = read_capped(Box::new(stderr));
        let deadline = std::time::Instant::now() + Duration::from_millis(timeout_ms);
        loop {
            if let Some(status) = child.try_wait().map_err(|e| format!("等待程序失败: {e}"))? {
                let out = stdout_reader.join().unwrap_or_default();
                let err = stderr_reader.join().unwrap_or_default();
                return Ok(serde_json::json!({"ok": status.success(), "timedOut": false, "code": status.code(), "stdout": out, "stderr": err}));
            }
            if std::time::Instant::now() >= deadline {
                #[cfg(windows)]
                { let pid = child.id().to_string(); let mut kill = Command::new("taskkill"); kill.args(["/PID", pid.as_str(), "/T", "/F"]); kill.creation_flags(CREATE_NO_WINDOW); let _ = kill.output(); }
                #[cfg(not(windows))]
                { let _ = child.kill(); }
                let _ = child.wait();
                let _ = stdout_reader.join(); let _ = stderr_reader.join();
                return Ok(serde_json::json!({"ok": false, "timedOut": true, "stdout": "", "stderr": "超过时间限制"}));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    };
    let mut result = run_once(&binary_path, input)?;
    let mut comparisons = Vec::new();
    if let (Some(generator), Some(reference)) = (generator, reference_source) {
        let generator_path = run_dir.join(format!("generator-{nonce}.cpp"));
        let reference_path = run_dir.join(format!("reference-{nonce}.cpp"));
        let generator_bin = run_dir.join(format!("generator-{nonce}.exe"));
        let reference_bin = run_dir.join(format!("reference-{nonce}.exe"));
        std::fs::write(&generator_path, generator).map_err(|e| format!("写入生成器失败: {e}"))?;
        std::fs::write(&reference_path, reference).map_err(|e| format!("写入对照程序失败: {e}"))?;
        let compile_aux = |src: &std::path::Path, bin: &std::path::Path| -> Result<bool, String> {
            let output = Command::new(compiler).current_dir(&root).arg(src).args(["-std=c++17", "-O2", "-pipe", "-o"]).arg(bin).output().map_err(|e| format!("启动 g++ 失败: {e}"))?;
            Ok(output.status.success())
        };
        if !compile_aux(&generator_path, &generator_bin)? || !compile_aux(&reference_path, &reference_bin)? {
            result = serde_json::json!({"ok": false, "stage": "stress-compile", "stderr": "生成器或暴力对照程序编译失败"});
        } else {
            for round in 0..iterations {
                let generated = run_once(&generator_bin, &round.to_string())?;
                if generated.get("ok") != Some(&serde_json::Value::Bool(true)) { comparisons.push(serde_json::json!({"round": round + 1, "stage": "generator", "result": generated})); break; }
                let data = generated.get("stdout").and_then(|v| v.as_str()).unwrap_or("");
                let actual = run_once(&binary_path, data)?;
                let oracle = run_once(&reference_bin, data)?;
                let actual_out = actual.get("stdout").and_then(|v| v.as_str()).unwrap_or("").trim();
                let oracle_out = oracle.get("stdout").and_then(|v| v.as_str()).unwrap_or("").trim();
                if actual_out != oracle_out || actual.get("ok") != oracle.get("ok") {
                    comparisons.push(serde_json::json!({"round": round + 1, "input": data, "actual": actual, "reference": oracle})); break;
                }
            }
            result = serde_json::json!({"ok": comparisons.is_empty(), "stress": true, "completed": if comparisons.is_empty() { iterations } else { comparisons[0]["round"].as_u64().unwrap_or(1) }, "mismatch": comparisons.first()});
        }
        for path in [&generator_path, &reference_path, &generator_bin, &reference_bin] { let _ = std::fs::remove_file(path); }
    } else if let Some(expected) = expected {
        let output = result.get("stdout").and_then(|v| v.as_str()).unwrap_or("").trim();
        let matches = output == expected.trim();
        result = serde_json::json!({"ok": matches, "mode": "sample", "result": result, "expected": expected, "matches": matches});
    }
    let _ = std::fs::remove_file(&source_path); let _ = std::fs::remove_file(&binary_path);
    Ok(serde_json::json!({"mode": if generator.is_some() {"stress"} else if expected.is_some() {"sample"} else {"run"}, "iterations": iterations, "result": result}))
}

#[tauri::command]
fn open_timer_window(app: tauri::AppHandle, deadline: u64) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("timer") {
        let _ = window.show(); let _ = window.set_focus();
        let url = timer_url(&app, deadline)?; window.navigate(url).map_err(|e| e.to_string())?;
        return Ok(());
    }
    let url = timer_url(&app, deadline)?;
    WebviewWindowBuilder::new(&app, "timer", WebviewUrl::External(url))
        .title("训练计时器").inner_size(300.0, 132.0).min_inner_size(300.0, 132.0)
        .max_inner_size(300.0, 132.0).resizable(false).always_on_top(true).build()
        .map(|_| ()).map_err(|e| format!("无法打开置顶计时器: {e}"))
}

fn timer_url(app: &tauri::AppHandle, deadline: u64) -> Result<tauri::Url, String> {
    if deadline > 4_102_444_800_000 { return Err("计时截止时间无效".into()); }
    let port = *app.state::<PortState>().inner().lock().map_err(|_| "服务状态不可用")?;
    let port = port.ok_or("本地服务尚未就绪")?;
    format!("http://127.0.0.1:{port}/?miniTimer=1&deadline={deadline}").parse::<tauri::Url>().map_err(|e| format!("计时器地址无效: {e}"))
}

const PORT_MIN: u16 = 3001;
const PORT_MAX: u16 = 3020;
/// 首次启动等待核心就绪的预算（SEA 核心冷启 1-2s，留足慢盘/杀软扫描余量）
const START_BUDGET: Duration = Duration::from_secs(60);
/// 看护循环间隔
const WATCH_INTERVAL: Duration = Duration::from_secs(10);
/// 首拍探活失败后的补拍次数：全败才认定掉线，过滤单次抖动（issue #39）
const CONFIRM_PROBES: u32 = 3;
/// 补拍间隔
const CONFIRM_GAP: Duration = Duration::from_millis(400);
/// 静默恢复预算：掉线后的第一阶段不惊动页面，原地等服务回来。
/// 核心重启后多半仍落回原端口，静默期内恢复成功则页面完全不需要重载。
const SILENT_RECOVER: Duration = Duration::from_secs(6);
/// 可见恢复（已切加载页）的单轮预算
const RECOVER_BUDGET: Duration = Duration::from_secs(30);
/// 恢复期探活/补拉节奏
const RECOVER_GAP: Duration = Duration::from_millis(700);

/// 核心子进程句柄（退出时 kill）
type CoreHandle = Mutex<Option<Child>>;
/// 当前服务端口（None = 掉线/未就绪）
type PortState = Mutex<Option<u16>>;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn exe_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."))
}

#[cfg(windows)]
const CORE_FILE: &str = "icpc-core.exe";
#[cfg(not(windows))]
const CORE_FILE: &str = "icpc-core";

fn core_path() -> PathBuf {
    exe_dir().join(CORE_FILE)
}

/// 日志目录：与核心数据目录同源（Windows 便携版 exe 旁 data/；
/// macOS 数据目录经 ICPC_DATA_DIR 挪出应用包，见 macos_data_dir 说明）。
#[cfg(target_os = "macos")]
fn log_dir() -> PathBuf {
    macos_data_dir().unwrap_or_else(exe_dir).join("logs")
}

#[cfg(not(target_os = "macos"))]
fn log_dir() -> PathBuf {
    exe_dir().join("data").join("logs")
}

fn log_path() -> PathBuf {
    log_dir().join("core.log")
}

/// Unix 秒 → (年, 月, 日)。Howard Hinnant 的 civil_from_days 算法；
/// 标准库无时区 API，日志统一按 UTC 记（带 Z 后缀）。
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// 写一行壳日志：控制台照常输出（dev 跑壳时可见），同时追加到日志文件。
/// GUI 进程没有控制台，stdout 一丢，用户反馈「莫名重启」时就无迹可查。
/// 打不开日志文件不影响运行。
fn logln(line: &str) {
    println!("{line}");
    let path = log_path();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) else {
        return;
    };
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let (y, mo, d) = civil_from_days(secs.div_euclid(86_400));
    let sod = secs.rem_euclid(86_400);
    let _ = writeln!(
        f,
        "[{:04}-{:02}-{:02} {:02}:{:02}:{:02}Z] {line}",
        y,
        mo,
        d,
        sod / 3600,
        (sod % 3600) / 60,
        sod % 60
    );
}

/// 打开核心会话日志（append）；**每次壳运行只轮转一次**（issue #66 的取证缺陷）。
///
/// 原实现是「每次真正拉起新核心就轮转一次」，看似合理，实际把故障现场吃掉了：
/// 壳自己的 logln 也写同一个 core.log，于是排查一个「反复掉线重拉」的故障时，
/// 「工作台壳启动 / 服务就绪 / 服务掉线 / 核心启动超时」这些**最关键的因果行**
/// 会随着恢复期的每次 respawn 被推进 core.old.log，再被下一次 rename 覆盖掉
/// （core.old.log 只留一份）。用户贴回来的日志因此只剩「拉起 → 被杀」的尾巴，
/// 看不到它是怎么走到那一步的。
///
/// 现在只在一个壳进程的**第一次**拉起时轮转，之后的重拉全部追加到同一个文件：
/// 一次运行 = 一条完整时间线，从「壳启动」到「本轮恢复失败」都在。
/// 旧子进程此时已退出、句柄已释放，Windows 上才能改名成功。
fn open_rotated_core_log() -> Option<std::fs::File> {
    use std::sync::atomic::{AtomicBool, Ordering};
    static ROTATED_THIS_RUN: AtomicBool = AtomicBool::new(false);

    let path = log_path();
    let dir = path.parent()?;
    let _ = std::fs::create_dir_all(dir);
    // 仅本次壳运行的首个核心做轮转；后续重拉复用同一个 core.log
    if !ROTATED_THIS_RUN.swap(true, Ordering::Relaxed) {
        let old = dir.join("core.old.log");
        let _ = std::fs::remove_file(&old);
        let _ = std::fs::rename(&path, &old);
    }
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .ok()
}

/// 用户主目录：$HOME 优先，缺失时查 getpwuid。
/// GUI 进程的环境变量不一定齐全，而数据目录必须落在应用包外，所以留一层兜底。
#[cfg(target_os = "macos")]
fn home_dir() -> Option<PathBuf> {
    if let Some(home) = std::env::var_os("HOME") {
        if !home.is_empty() {
            return Some(PathBuf::from(home));
        }
    }
    // /etc/passwd 查询免依赖；仅在 $HOME 缺失时走到
    let passwd = std::fs::read_to_string("/etc/passwd").ok()?;
    let uid = std::env::var("UID").ok()?;
    passwd
        .lines()
        .find(|line| line.split(':').nth(2) == Some(uid.as_str()))
        .and_then(|line| line.split(':').nth(5))
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)
}

/// macOS 用户数据目录：
/// `~/Library/Application Support/icpc-workbench/data`。
///
/// 核心作为 sidecar 位于 `icpc-workbench.app/Contents/MacOS/`，若沿用 Windows 那种
/// 「exe 旁 data/」，用户数据会写进应用包内部——既让 .app 代码签名失效
/// （下次打开报「已损坏」，即 issue #14 的现象之一），又会在覆盖安装新版时丢数据。
/// 所以显式经 ICPC_DATA_DIR 把数据目录挪到应用包外。
#[cfg(target_os = "macos")]
fn macos_data_dir() -> Option<PathBuf> {
    Some(
        home_dir()?
            .join("Library")
            .join("Application Support")
            .join("icpc-workbench")
            .join("data"),
    )
}

/// 给核心子进程指定数据目录（macOS：挪出应用包，见 macos_data_dir 说明）。
/// 主目录彻底取不到时告警而不是静默退回包内目录——那正是要避免的故障。
#[cfg(target_os = "macos")]
fn apply_data_dir(cmd: &mut std::process::Command) {
    match macos_data_dir() {
        Some(dir) => {
            cmd.env("ICPC_DATA_DIR", dir);
        }
        None => logln("[shell] 无法确定用户主目录，核心将退回应用包内数据目录（不推荐）"),
    }
}

/// 给核心子进程指定数据目录（非 macOS 无需指定：Windows 便携版就用 exe 旁 data/）。
#[cfg(not(target_os = "macos"))]
fn apply_data_dir(_cmd: &mut std::process::Command) {}

/// 核心子进程是否仍在运行（无句柄或已退出都算不在运行）
fn core_running(app: &tauri::AppHandle) -> bool {
    let core: &CoreHandle = app.state::<CoreHandle>().inner();
    match core.lock() {
        Ok(mut guard) => matches!(guard.as_mut().map(|c| c.try_wait()), Some(Ok(None))),
        Err(_) => false,
    }
}

/// 该 pid 是否仍存在。
///
/// 为什么不用 std::process 按 pid 查：那需要一个句柄；这里只有任务管理器/兄弟壳留下的数字。
/// Windows 上用 tasklist 过滤（一次调用，无新依赖）；查不到时**保守返回 true** ——
/// 宁可不清理，也不要误伤别人正在用的核心。
#[cfg(windows)]
fn process_alive(pid: u32) -> bool {
    let filter = format!("PID eq {pid}");
    let Ok(out) = std::process::Command::new("tasklist")
        .args(["/FI", filter.as_str(), "/NH"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    else {
        return true;
    };
    String::from_utf8_lossy(&out.stdout).contains(&pid.to_string())
}

#[cfg(not(windows))]
fn process_alive(_pid: u32) -> bool {
    true
}

/// 按镜像名清理**不是自己拉起**的残留核心进程（issue #66）。
///
/// 为什么必须做：kill_core 只杀自己 Child 句柄里的进程；壳被任务管理器结束、崩溃、
/// 或升级替换 exe 时，核心会活下来。下一次启动时新核心抢不到端口 → 漂移到下一个，
/// 同一份 data/ 上于是有两个写者（SQLite 争锁，用户看到同步失败/掉线）；
/// 而且孤儿占着默认端口 3001，Claude Desktop 等外部 agent 的 MCP 配置里写死的
/// http://127.0.0.1:3001/mcp 会一直打到**旧的那份数据**上。
///
/// 只清「同名镜像、且父进程已经不在」的进程：父进程还活着的（别的窗口/别的安装）不动。
#[cfg(windows)]
fn kill_stale_cores(app: &tauri::AppHandle) {
    let own_pid = {
        let core: &CoreHandle = app.state::<CoreHandle>().inner();
        let guard = match core.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        // Child::id() 直接返回 u32（不像 try_wait 那样返回 Result）：这里要的是 Option<u32>
        guard.as_ref().map(|c| c.id())
    };
    // own_pid 为 None 时仍然继续：那正是「刚启动、句柄还没拿到」的场景，
    // 也正是最需要清理孤儿的时候（下面用 process_alive(ppid) 排除别人的核心）。
    let script = "Get-CimInstance Win32_Process -Filter \"Name='icpc-core.exe'\" | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress".to_string();
    let mut cmd = std::process::Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", script.as_str()]);
    cmd.creation_flags(CREATE_NO_WINDOW);
    let Ok(out) = cmd.output() else { return };
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return;
    }
    let Ok(json) = serde_json::from_str::<serde_json::Value>(trimmed) else { return };
    let rows: Vec<serde_json::Value> = match json {
        serde_json::Value::Array(a) => a,
        serde_json::Value::Object(o) => vec![serde_json::Value::Object(o)],
        _ => return,
    };
    for row in rows {
        let pid = row.get("ProcessId").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        let ppid = row.get("ParentProcessId").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        if pid == 0 || Some(pid) == own_pid {
            continue;
        }
        // 父进程仍是活着的进程 → 可能是另一个窗口/另一份安装拉起的核心，不动它
        if ppid != 0 && process_alive(ppid) {
            continue;
        }
        let pid_text = pid.to_string();
        let mut kill = std::process::Command::new("taskkill");
        kill.args(["/PID", pid_text.as_str(), "/T", "/F"]);
        kill.creation_flags(CREATE_NO_WINDOW);
        let result = kill.output();
        let code = result.as_ref().ok().and_then(|o| o.status.code()).unwrap_or(-1);
        logln(&format!("[shell] 清理残留核心 pid={pid}（父进程 {ppid} 已退出），taskkill 退出码 {code}"));
    }
}

#[cfg(not(windows))]
fn kill_stale_cores(_app: &tauri::AppHandle) {}

/// 拉起核心（无窗口、嵌入模式，stdout/stderr 落会话日志）。若核心进程仍在运行则跳过。
fn spawn_core(app: &tauri::AppHandle) {
    let core: &CoreHandle = app.state::<CoreHandle>().inner();
    let mut guard = match core.lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    if let Some(child) = guard.as_mut() {
        // 仍在运行 → 无需重启
        if matches!(child.try_wait(), Ok(None)) {
            return;
        }
    }
    // 自己手上没有活着的核心，但可能有上一代壳留下的孤儿占着端口与数据目录。
    // 先清掉再拉起，否则新核心只能漂到下一个端口，而 MCP 地址（写死默认端口）
    // 与「重复双击复用实例」的判断都会指向旧的孤儿（issue #66）。
    drop(guard);
    kill_stale_cores(app);
    let mut guard = match core.lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    let path = core_path();
    if !path.exists() {
        logln(&format!("[shell] 未找到核心程序: {}", path.display()));
        return;
    }
    let mut cmd = std::process::Command::new(&path);
    cmd.env("ICPC_EMBEDDED", "1");
    // 企业网 TLS 拦截下 Node 内置 CA 校验会失败（更新检查/下载），改走 Windows 系统证书库
    cmd.env("NODE_USE_SYSTEM_CA", "1");
    cmd.current_dir(exe_dir()); // data/ 与壳 exe 同目录，升级替换 exe 数据不丢
    apply_data_dir(&mut cmd);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    match open_rotated_core_log() {
        Some(f) => {
            if let Ok(f2) = f.try_clone() {
                cmd.stdout(std::process::Stdio::from(f2));
            }
            cmd.stderr(std::process::Stdio::from(f));
        }
        None => {
            cmd.stdout(std::process::Stdio::null());
            cmd.stderr(std::process::Stdio::null());
        }
    }
    match cmd.spawn() {
        Ok(child) => {
            *guard = Some(child);
            logln(&format!("[shell] 核心已启动: {}", path.display()));
        }
        Err(e) => logln(&format!("[shell] 核心启动失败: {e}")),
    }
}

fn kill_core(app: &tauri::AppHandle) {
    let core: &CoreHandle = app.state::<CoreHandle>().inner();
    if let Ok(mut guard) = core.lock() {
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
            logln("[shell] 核心进程已回收");
        }
    }
}

fn app_abs_url(port: u16) -> tauri::Url {
    format!("http://127.0.0.1:{port}/")
        .parse()
        .expect("合法的应用 URL")
}

fn navigate(app: &tauri::AppHandle, url: tauri::Url) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.navigate(url);
    }
}

fn navigate_loading(app: &tauri::AppHandle) {
    navigate(app, "http://tauri.localhost/loading.html".parse().unwrap());
}

fn navigate_offline(app: &tauri::AppHandle) {
    navigate(app, "http://tauri.localhost/offline.html".parse().unwrap());
}

/// 看护循环：首次启动等待就绪 → 之后每 10s 探活；
/// 首拍失败先补拍确认（过滤抖动）→ 认定掉线后先静默原地恢复（不重载页面），
/// 超过静默预算才切加载页全端口扫描；恢复失败且核心无响应时强制结束、下轮重拉。
async fn supervise(app: tauri::AppHandle) {
    // —— 首次启动：拉起核心并等待就绪 ——
    logln("[shell] 工作台壳启动");
    spawn_core(&app);
    let deadline = tokio::time::Instant::now() + START_BUDGET;
    let mut found: Option<u16> = None;
    while tokio::time::Instant::now() < deadline {
        if let Some(p) = discovery::find_server(None).await {
            found = Some(p);
            break;
        }
        // 核心可能启动即失败：补拉
        spawn_core(&app);
        tokio::time::sleep(Duration::from_millis(700)).await;
    }
    // 窗口当前是否停在 loading/offline 恢复页（决定恢复后要不要重新导航）
    let mut on_recovery_page = false;
    match found {
        Some(p) => {
            *app.state::<PortState>().inner().lock().unwrap() = Some(p);
            logln(&format!("[shell] 服务就绪: http://127.0.0.1:{p}/"));
            navigate(&app, app_abs_url(p));
            restore_assistant_window(&app);
        }
        None => {
            on_recovery_page = true;
            navigate_offline(&app);
            logln("[shell] 核心启动超时，进入离线页（持续重试）");
        }
    }

    // —— 看护：掉线自动恢复 ——
    loop {
        tokio::time::sleep(WATCH_INTERVAL).await;
        let last = *app.state::<PortState>().inner().lock().unwrap();
        if let Some(p) = last {
            if discovery::check(p).await {
                continue; // 正常
            }
            // 首拍失败先快速补拍：全败才认定掉线。核心事件循环的短暂卡顿（同步 SQLite、
            // VACUUM 备份、GC、杀软拦截）只该无感挺过去，不该触发整页重载（issue #39）
            let mut down = true;
            for _ in 0..CONFIRM_PROBES {
                tokio::time::sleep(CONFIRM_GAP).await;
                if discovery::check(p).await {
                    down = false;
                    break;
                }
            }
            if !down {
                logln(&format!("[shell] 探测抖动，服务已自行恢复（端口 {p}），页面保持不动"));
                continue;
            }
            *app.state::<PortState>().inner().lock().unwrap() = None;
        }
        logln("[shell] 服务掉线，尝试自动恢复…");

        // 阶段一（静默）：原地等待服务回来，不惊动页面。核心重启后大概率仍监听原端口，
        // 静默期内恢复成功则页面从未离开应用——用户对整个故障无感（issue #39 的关键）。
        let mut recovered: Option<u16> = None;
        if let Some(p) = last {
            let silent_deadline = tokio::time::Instant::now() + SILENT_RECOVER;
            while tokio::time::Instant::now() < silent_deadline {
                spawn_core(&app); // 核心进程已退出才会真正拉起
                if discovery::check(p).await {
                    recovered = Some(p);
                    break;
                }
                tokio::time::sleep(RECOVER_GAP).await;
            }
        }

        // 阶段二（可见）：静默期没等到，才切加载页，全端口扫描
        if recovered.is_none() {
            if !on_recovery_page {
                on_recovery_page = true;
                navigate_loading(&app);
            }
            spawn_core(&app);
            let deadline = tokio::time::Instant::now() + RECOVER_BUDGET;
            while tokio::time::Instant::now() < deadline {
                if let Some(p) = discovery::find_server(last).await {
                    recovered = Some(p);
                    break;
                }
                spawn_core(&app);
                tokio::time::sleep(RECOVER_GAP).await;
            }
        }

        match recovered {
            Some(p) => {
                *app.state::<PortState>().inner().lock().unwrap() = Some(p);
                logln(&format!("[shell] 服务已恢复: http://127.0.0.1:{p}/"));
                // 静默期恢复且端口未变 → 页面从未离开应用，保持不动即是最好的恢复；
                // 只有已经切到恢复页（或端口变了，旧页面的 origin 已死）才重新导航
                if on_recovery_page || last != Some(p) {
                    on_recovery_page = false;
                    navigate(&app, app_abs_url(p));
                    sync_assistant_window(&app, p);
                }
            }
            None => {
                // 整轮恢复失败：若核心进程还活着，说明它已无响应 ≥ 恢复预算，
                // 结束它下一轮才能拉起全新进程（SQLite WAL 模式下强杀不损数据）
                if core_running(&app) {
                    logln("[shell] 核心进程无响应超过恢复预算，强制结束后将于下轮重新拉起");
                    kill_core(&app);
                }
                navigate_offline(&app);
                logln("[shell] 本轮恢复失败，下轮继续重试");
            }
        }
    }
}

fn main() {
    // GPU 节能：通过 WebView2 附加启动参数减少后台渲染与合成器开销
    // --disable-background-timer-throttling: 禁后台定时器节流（配合节能）
    // --disable-renderer-backgrounding: 禁后台渲染器降优先级（保持交互响应）
    // --enable-gpu-rasterization: 启用 GPU 光栅化（减少 CPU 绘制，降低整体负载）
    // --disable-features=msWebOOUI: 禁用部分 Web UI 特性减少渲染分支
    std::env::set_var(
        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        "--disable-background-timer-throttling --disable-renderer-backgrounding --enable-gpu-rasterization --disable-features=msWebOOUI",
    );

    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            background_visible,
            run_local_cpp,
            open_timer_window,
            open_assistant_window,
            collapse_assistant_window,
            hide_assistant_window,
            assistant_window_drag,
            assistant_window_resize,
            navigate_main_window
        ])
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        toggle_assistant_window(app);
                    }
                })
                .build(),
        )
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // 二次启动 → 还原并聚焦已有窗口。窗口可能处于最小化/隐藏态：只 set_focus 的
            // 话用户看到的仍是「双击图标没反应」（实测：更新后关窗留下的无窗口进程 +
            // 单实例拦截，表现为软件打不开）。
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .setup(|app| {
            app.manage::<CoreHandle>(Mutex::new(None));
            app.manage::<PortState>(Mutex::new(None));
            app.manage::<AssistantPrefsState>(Mutex::new(load_assistant_prefs()));

            let open = MenuItem::with_id(app, "open", "打开算法工作台", true, None::<&str>)?;
            let assistant = MenuItem::with_id(
                app,
                "assistant",
                format!("AI 助手（{}）", ASSISTANT_SHORTCUT_LABEL),
                true,
                None::<&str>,
            )?;
            let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &assistant, &quit])?;
            TrayIconBuilder::with_id("workbench-tray")
                .icon(app.default_window_icon().expect("application icon").clone())
                .tooltip("ICPC 备赛工作台")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show_main(app),
                    "assistant" => toggle_assistant_window(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        show_main(tray.app_handle());
                    }
                })
                .build(app)?;

            // 先建窗显示启动页，再异步拉核心/探活（避免阻塞 setup）
            let win = tauri::WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::App("loading.html".into()),
            )
            .title("ICPC 备赛工作台")
            .inner_size(1360.0, 860.0)
            .min_inner_size(960.0, 640.0)
            .build()?;

            let _ = win.set_focus();
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                supervise(handle).await;
            });
            let shortcut_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                match shortcut_handle.global_shortcut().register(ASSISTANT_SHORTCUT) {
                    Ok(()) => logln(&format!(
                        "[shell] 全局快捷键已注册: {ASSISTANT_SHORTCUT_LABEL}"
                    )),
                    Err(err) => logln(&format!(
                        "[shell] 全局快捷键 {ASSISTANT_SHORTCUT_LABEL} 注册失败（可能被其他程序占用）: {err}"
                    )),
                }
            });
            // 桌面壳凭据自动化：内嵌 WebView 登录抓取各平台 Cookie + QOJ 凭据保活（详见 shell_auth.rs）
            shell_auth::spawn(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == ASSISTANT_LABEL {
                match event {
                    // 助手窗口关闭 = 隐藏；下次托盘/快捷键/深链再唤起
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        hide_assistant_inner(window.app_handle());
                    }
                    tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                        record_assistant_geometry(window.app_handle());
                    }
                    _ => {}
                }
                return;
            }
            match event {
                // 主窗口关闭时驻留托盘，登录等辅助窗口仍正常关闭。
                tauri::WindowEvent::CloseRequested { api, .. } if window.label() == "main" => {
                    if window.hide().is_ok() { api.prevent_close(); }
                }
                // 主窗口已销毁而进程仍存活（实测：更新后关窗可能留下无窗口的僵尸进程）：
                // 强制退出。否则进程占着单实例锁，之后每次手动启动都被拦截——表现为「软件打不开」
                tauri::WindowEvent::Destroyed => {
                    if window.label() == "main" {
                        kill_core(window.app_handle());
                        window.app_handle().exit(0);
                    }
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                kill_core(app);
            }
        });
}
