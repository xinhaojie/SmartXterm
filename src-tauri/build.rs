fn main() {
    // 监视前端目录：ui 下任何文件变化都会触发重新编译，确保新 UI 嵌入 exe
    println!("cargo:rerun-if-changed=../ui");
    // 嵌入自定义 manifest：asInvoker 普通权限启动；提权只在需要时由 elevate.rs 按需触发
    println!("cargo:rerun-if-changed=app.manifest");
    let windows = tauri_build::WindowsAttributes::new()
        .app_manifest(include_str!("app.manifest"));
    let attrs = tauri_build::Attributes::new().windows_attributes(windows);
    tauri_build::try_build(attrs).expect("failed to run tauri build script");
}
