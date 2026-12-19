fn main() {
    // 嵌入带 PerMonitorV2 DPI 感知的 manifest（cargo tauri CLI 默认会做，直接 cargo build 时需自理）。
    // 无 DPI 感知时窗口按 96-DPI 度量创建，WebView2 按实际缩放渲染 → 视口被裁、坐标错位。
    let manifest = std::path::Path::new("windows-app.manifest");
    println!("cargo:rerun-if-changed={}", manifest.display());
    let _ = embed_resource::compile(manifest, embed_resource::NONE);
    // 应用自定义命令纳入 ACL：远程页面（http://127.0.0.1:port）调用必须在 capability 中显式授权。
    // 漏列会让所有命令在 remote origin 下被 Tauri 的远程来源守卫拒绝。
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "background_visible",
                "run_local_cpp",
                "open_timer_window",
                "open_assistant_window",
                "collapse_assistant_window",
                "hide_assistant_window",
                "assistant_window_drag",
                "assistant_window_resize",
                "navigate_main_window",
            ]),
        ),
    )
    .expect("failed to run tauri-build");
}
