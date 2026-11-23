// SmartXterm —— SSH 终端与文件传输工具（Tauri 2 后端）
// 架构：src/ssh.rs 管多会话连接与交互式 shell；src/sftp.rs 管文件传输与文件操作；
// 本文件只做命令注册与通用工具命令。前端 ui/ 纯 HTML/JS。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod local;
mod mon;
mod sftp;
mod serial;
mod ssh;

use serde::Deserialize;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, State};

// ---------------------------------------------------------------- 通用命令

/// 应用版本号（单一来源：Cargo.toml 的 package.version）
#[tauri::command]
fn app_version() -> String {
    env!("CARGO_PKG_VERSION").into()
}

/// 读取系统剪贴板文本（走后端 arboard，绕过 WebView2 权限弹窗）
#[tauri::command]
fn clipboard_read() -> Result<String, String> {
    arboard::Clipboard::new()
        .and_then(|mut c| c.get_text())
        .map_err(|e| e.to_string())
}

/// 写入文本到系统剪贴板
#[tauri::command]
fn clipboard_write(text: String) -> Result<(), String> {
    arboard::Clipboard::new()
        .and_then(|mut c| c.set_text(text))
        .map_err(|e| e.to_string())
}

/// 弹出系统"另存为"对话框，返回所选路径；用户取消返回空字符串
#[tauri::command]
fn pick_save_path(default_name: Option<String>, title: Option<String>) -> Result<String, String> {
    let mut dlg = rfd::FileDialog::new()
        .set_title(&title.unwrap_or_else(|| "选择保存位置".into()))
        .add_filter("所有文件", &["*"]);
    if let Some(n) = default_name {
        dlg = dlg.set_file_name(&n);
    }
    Ok(dlg
        .save_file()
        .map(|p| p.display().to_string())
        .unwrap_or_default())
}

/// 把文本写入指定文件（配合 pick_save_path 使用）
#[tauri::command]
fn save_text_file(path: String, content: String) -> Result<(), String> {
    std::fs::write(&path, content.as_bytes()).map_err(|e| format!("写入文件失败: {e}"))
}

/// 读取文本文件内容（配合 pick_files 使用，导入配置等）
#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| format!("读取文件失败: {e}"))
}

/// 弹出系统文件夹选择对话框（下载目录等），用户取消返回空字符串
#[tauri::command]
fn pick_folder(title: Option<String>) -> Result<String, String> {
    Ok(rfd::FileDialog::new()
        .set_title(&title.unwrap_or_else(|| "选择文件夹".into()))
        .pick_folder()
        .map(|p| p.display().to_string())
        .unwrap_or_default())
}

/// 弹出系统文件选择对话框（可多选，用于上传），用户取消返回空数组
#[tauri::command]
fn pick_files(title: Option<String>) -> Result<Vec<String>, String> {
    Ok(rfd::FileDialog::new()
        .set_title(&title.unwrap_or_else(|| "选择文件".into()))
        .pick_files()
        .map(|ps| ps.iter().map(|p| p.display().to_string()).collect())
        .unwrap_or_default())
}

// ---------------------------------------------------------------- SSH 命令

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConnectParams {
    host: String,
    port: u16,
    username: String,
    auth: String, // password / key
    password: Option<String>,
    key_path: Option<String>,
    key_pass: Option<String>,
    term: Option<String>, // 终端类型（TERM），缺省 xterm-256color
}

/// 建立新连接，返回会话 id（多会话并存）。
/// async 命令跑在 tauri async runtime 上，不阻塞 UI 线程
#[tauri::command]
async fn ssh_connect(
    app: AppHandle,
    state: State<'_, ssh::SshState>,
    params: SshConnectParams,
) -> Result<u32, String> {
    let p = ssh::ConnectParams {
        host: params.host,
        port: params.port,
        username: params.username,
        auth: params.auth,
        password: params.password.unwrap_or_default(),
        key_path: params.key_path.unwrap_or_default(),
        key_pass: params.key_pass.unwrap_or_default(),
        term: {
            let t = params.term.unwrap_or_default();
            if t.is_empty() { "xterm-256color".to_string() } else { t }
        },
    };
    ssh::connect(app, &state, p).await
}

#[tauri::command]
fn ssh_disconnect(state: State<ssh::SshState>, id: u32) {
    if serial::is_serial(id) {
        return serial::close(id);
    }
    if local::is_local(id) {
        return local::close(id);
    }
    ssh::disconnect(&state, id);
}

#[tauri::command]
fn ssh_connected(state: State<ssh::SshState>, id: u32) -> bool {
    if serial::is_serial(id) {
        return true;
    }
    if local::is_local(id) {
        return true;
    }
    ssh::is_connected(&state, id)
}

/// 终端尺寸自适应：前端终端容器变化时上报新行列数（SSH window_change / ConPTY resize）。
/// 串口无 PTY 概念，忽略
#[tauri::command]
fn ssh_resize(state: State<ssh::SshState>, id: u32, cols: u32, rows: u32) {
    if serial::is_serial(id) {
        return;
    }
    if local::is_local(id) {
        return local::resize(id, cols, rows);
    }
    ssh::resize_pane(&state, id, cols, rows);
}

/// 终端输入：字符串按 UTF-8 原样发送（控制字符如 \x03 也走这里）。
/// 串口 / 本地终端（PowerShell/WSL）与 SSH 会话共用此入口，按 id 分派。
#[tauri::command]
fn ssh_send(state: State<ssh::SshState>, id: u32, data: String) -> Result<(), String> {
    if serial::is_serial(id) {
        return serial::write(id, data.into_bytes());
    }
    if local::is_local(id) {
        return local::write(id, data.into_bytes());
    }
    ssh::send_input(&state, id, data.into_bytes())
}

// ---------------------------------------------------------------- 本地终端命令（PowerShell / WSL）

/// 启动本地终端会话，返回会话 id。kind: "powershell" | "wsl"
#[tauri::command]
fn local_start(app: AppHandle, kind: String) -> Result<u32, String> {
    local::start(app, &kind)
}

// ---------------------------------------------------------------- 串口控制台命令

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SerialConnectParams {
    port: String,      // "COM3"
    baud: u32,         // 115200
    data_bits: Option<u8>,    // 缺省 8
    parity: Option<String>,   // 缺省 none
    stop_bits: Option<u8>,    // 缺省 1
    flow: Option<String>,     // 缺省 none
}

/// 枚举系统可用串口（连接表单下拉）
#[tauri::command]
fn serial_list() -> Vec<serial::SerialPortInfo> {
    serial::list()
}

/// 打开串口控制台会话，返回会话 id（复用 SSH 事件流与 id 体系）
#[tauri::command]
fn serial_start(app: AppHandle, params: SerialConnectParams) -> Result<u32, String> {
    serial::start(
        app,
        serial::SerialParams {
            port: params.port,
            baud: params.baud,
            data_bits: params.data_bits.unwrap_or(8),
            parity: params.parity.unwrap_or_else(|| "none".into()),
            stop_bits: params.stop_bits.unwrap_or(1),
            flow: params.flow.unwrap_or_else(|| "none".into()),
        },
    )
}

// ---------------------------------------------------------------- SFTP 命令（均为 async，不阻塞 UI 线程）

#[tauri::command]
async fn sftp_home(state: State<'_, ssh::SshState>, id: u32) -> Result<String, String> {
    sftp::home(&state, id).await
}

#[tauri::command]
async fn sftp_list(state: State<'_, ssh::SshState>, id: u32, path: String) -> Result<Vec<sftp::FileEntry>, String> {
    sftp::list(&state, id, path).await
}

#[tauri::command]
async fn sftp_mkdir(state: State<'_, ssh::SshState>, id: u32, path: String) -> Result<(), String> {
    sftp::mkdir(&state, id, path).await
}

#[tauri::command]
async fn sftp_remove(state: State<'_, ssh::SshState>, id: u32, path: String, is_dir: bool) -> Result<(), String> {
    sftp::remove(&state, id, path, is_dir).await
}

#[tauri::command]
async fn sftp_rename(state: State<'_, ssh::SshState>, id: u32, old_path: String, new_path: String) -> Result<(), String> {
    sftp::rename(&state, id, old_path, new_path).await
}

#[tauri::command]
async fn sftp_upload(
    app: AppHandle,
    state: State<'_, ssh::SshState>,
    id: u32,
    local_path: String,
    remote_path: String,
) -> Result<u64, String> {
    sftp::upload(app, &state, id, local_path, remote_path).await
}

#[tauri::command]
async fn sftp_download(
    app: AppHandle,
    state: State<'_, ssh::SshState>,
    id: u32,
    remote_path: String,
    local_path: String,
) -> Result<u64, String> {
    sftp::download(app, &state, id, remote_path, local_path).await
}

// ---------------------------------------------------------------- WebView2Loader.dll 自动迁移
// （沿用串口工具版本：exe 同目录的 dll 迁移到 System32 后单文件化运行）

/// 若 exe 同目录存在 WebView2Loader.dll，将其复制到 C:\Windows\System32，
/// 成功后清理本地文件：被本进程占用（内存映射中）无法直接删除时，改名 .old
/// 并启动一个隐藏进程，等本进程退出后自动删除——一次启动完成全部迁移。
/// 无管理员权限时复制失败，本地 dll 保留、程序照常运行。
fn relocate_webview2_loader() {
    let sys = Path::new(r"C:\Windows\System32\WebView2Loader.dll");
    let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(std::path::Path::to_path_buf)) else {
        return;
    };
    let local: PathBuf = dir.join("WebView2Loader.dll");
    let bak: PathBuf = dir.join("WebView2Loader.dll.old");
    let local_meta = std::fs::metadata(&local).ok();
    let sys_meta = std::fs::metadata(sys).ok();

    match (local_meta, sys_meta) {
        (None, Some(_)) => {
            let _ = std::fs::remove_file(&bak);
        }
        (Some(lm), Some(sm)) if lm.len() == sm.len() => {
            cleanup_local_dll(&local, &bak);
        }
        (Some(lm), sm) if sm.is_none() || sm.as_ref().unwrap().len() != lm.len() => {
            if std::fs::copy(&local, sys).is_ok() {
                cleanup_local_dll(&local, &bak);
            }
        }
        _ => {}
    }
}

fn cleanup_local_dll(local: &Path, bak: &Path) {
    if std::fs::remove_file(local).is_ok() {
        return;
    }
    let _ = std::fs::remove_file(bak);
    if std::fs::rename(local, bak).is_ok() {
        spawn_delayed_delete(bak);
    }
}

fn spawn_delayed_delete(target: &Path) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let pid = std::process::id();
    let script = format!(
        "$p=Get-Process -Id {pid} -ErrorAction SilentlyContinue; \
         while($p){{ Start-Sleep -Milliseconds 500; \
           $p=Get-Process -Id {pid} -ErrorAction SilentlyContinue }}; \
         Remove-Item -Force -LiteralPath '{}' -ErrorAction SilentlyContinue",
        target.display()
    );
    let _ = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &script])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();
}

// ---------------------------------------------------------------- 状态监视命令

/// 启动会话状态监视（终端下方状态条，每秒刷新）
#[tauri::command]
async fn sysmon_start(app: AppHandle, state: State<'_, ssh::SshState>, id: u32) -> Result<(), String> {
    mon::start(app, &state, id).await
}

/// 停止会话状态监视
#[tauri::command]
fn sysmon_stop(state: State<ssh::SshState>, id: u32) {
    mon::stop(&state, id);
}

// ---------------------------------------------------------------- 入口

fn main() {
    relocate_webview2_loader();
    tauri::Builder::default()
        .manage(ssh::SshState::default())
        .invoke_handler(tauri::generate_handler![
            app_version,
            clipboard_read,
            clipboard_write,
            pick_save_path,
            save_text_file,
            read_text_file,
            pick_folder,
            pick_files,
            ssh_connect,
            ssh_disconnect,
            ssh_connected,
            ssh_send,
            ssh_resize,
            local_start,
            serial_list,
            serial_start,
            sftp_home,
            sftp_list,
            sftp_mkdir,
            sftp_remove,
            sftp_rename,
            sftp_upload,
            sftp_download,
            sysmon_start,
            sysmon_stop,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
