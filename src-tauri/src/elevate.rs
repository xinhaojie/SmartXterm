// 按需提权：exe 默认以普通权限运行（asInvoker manifest），启动时不弹 UAC。
// 只有真正要写系统级目录时才弹一次 UAC：
//   1) 首次运行把 exe 同目录的 WebView2Loader.dll 迁移到 System32
//   2) 程序装在受限目录（如 Program Files）时，改缓存目录要写 exe 同目录的指针文件
//
// 提权方式：PowerShell Start-Process -Verb RunAs 启动本程序的「提权子进程」，
// 子进程带 --elevated-op=<base64(op)> 参数，执行单个操作后立即退出，不走正常启动流程。
// op 用 base64 编码，避免路径中的空格、引号、& 等被 PowerShell / 命令行拆解。

use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::Command;

use base64::Engine as _;

const OP_PREFIX: &str = "--elevated-op=";
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const SYS_DLL: &str = r"C:\Windows\System32\WebView2Loader.dll";

fn b64_encode(s: &str) -> String {
    base64::engine::general_purpose::STANDARD.encode(s.as_bytes())
}

fn b64_decode(s: &str) -> Option<String> {
    let bytes = base64::engine::general_purpose::STANDARD.decode(s).ok()?;
    String::from_utf8(bytes).ok()
}

/// 本次启动是否为提权子进程；是则返回待执行的操作串
pub fn elevated_op_arg() -> Option<String> {
    let raw = std::env::args().find_map(|a| a.strip_prefix(OP_PREFIX).map(|s| s.to_string()))?;
    b64_decode(&raw)
}

/// 以管理员权限启动本程序执行 op，等待结束。
/// Ok(true)  = 提权操作完成
/// Ok(false) = 用户拒绝 UAC 或子进程失败（调用方应降级处理，不阻断主流程）
/// Err(e)    = 连提权进程都起不来
pub fn run_elevated(op: &str) -> Result<bool, String> {
    let exe = std::env::current_exe().map_err(|e| format!("获取程序路径失败: {e}"))?;
    let exe_s = exe.to_string_lossy().replace('\'', "''");
    let arg = format!("{OP_PREFIX}{}", b64_encode(op));
    let script = format!(
        "$p = Start-Process -FilePath '{exe_s}' -ArgumentList @('{arg}') \
         -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ErrorAction Stop; \
         if ($p) {{ exit $p.ExitCode }} else {{ exit 1 }}"
    );
    let status = Command::new("powershell")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            &script,
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map_err(|e| format!("启动提权进程失败: {e}"))?;
    Ok(status.code() == Some(0))
}

/// 提权子进程入口：执行单个操作，返回进程退出码
pub fn handle_elevated_op(op: &str) -> i32 {
    let result = if op == "migrate-dll" {
        migrate_dll()
    } else if let Some(rest) = op.strip_prefix("write-ptr|") {
        let mut parts = rest.splitn(2, '|');
        match (parts.next(), parts.next()) {
            (Some(p), Some(c)) => write_ptr(Path::new(p), c.as_bytes()),
            _ => Err("提权参数格式错误".to_string()),
        }
    } else if let Some(p) = op.strip_prefix("clear-ptr|") {
        clear_ptr(Path::new(p))
    } else {
        Err("未知的提权操作".to_string())
    };
    match result {
        Ok(()) => 0,
        Err(e) => {
            // 子进程是 windows 子系统，没有控制台；写日志供排查，主进程靠退出码判定
            let _ = std::fs::write(
                std::env::temp_dir().join("smartxterm-elevate-error.log"),
                format!("op={op}\n{e}\n"),
            );
            1
        }
    }
}

/// 是否需要迁移 dll：本地存在，且系统里没有或大小不同
pub fn needs_dll_migrate() -> bool {
    let Some(dir) = std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(std::path::Path::to_path_buf))
    else {
        return false;
    };
    let local = std::fs::metadata(dir.join("WebView2Loader.dll")).ok();
    let sys = std::fs::metadata(SYS_DLL).ok();
    match (local, sys) {
        (Some(l), Some(s)) => l.len() != s.len(),
        (Some(_), None) => true,
        _ => false,
    }
}

/// 提权子进程执行：复制 dll 到 System32 并清理本地副本
fn migrate_dll() -> Result<(), String> {
    let sys = Path::new(SYS_DLL);
    let dir = std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(std::path::Path::to_path_buf))
        .ok_or_else(|| "无法定位程序目录".to_string())?;
    let local = dir.join("WebView2Loader.dll");
    let bak = dir.join("WebView2Loader.dll.old");
    let local_meta = std::fs::metadata(&local).ok();
    let sys_meta = std::fs::metadata(sys).ok();

    match (local_meta, sys_meta) {
        (None, Some(_)) => {
            let _ = std::fs::remove_file(&bak);
        }
        (Some(lm), Some(sm)) if lm.len() == sm.len() => {
            cleanup_local_dll(&local, &bak);
        }
        (Some(lm), sm) if sm.is_none() || sm.as_ref().map(|m| m.len()) != Some(lm.len()) => {
            std::fs::copy(&local, sys).map_err(|e| format!("复制 WebView2Loader.dll 失败: {e}"))?;
            cleanup_local_dll(&local, &bak);
        }
        _ => {}
    }
    Ok(())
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
    let pid = std::process::id();
    let script = format!(
        "$p=Get-Process -Id {pid} -ErrorAction SilentlyContinue; \
         while($p){{ Start-Sleep -Milliseconds 500; \
           $p=Get-Process -Id {pid} -ErrorAction SilentlyContinue }}; \
         Remove-Item -Force -LiteralPath '{}' -ErrorAction SilentlyContinue",
        target.display()
    );
    let _ = Command::new("powershell")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            &script,
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();
}

/// 普通权限写指针文件（原子写）；失败时由调用方决定是否请求提权
pub fn write_ptr(ptr: &Path, content: &[u8]) -> Result<(), String> {
    let tmp = ptr.with_extension("tmp");
    std::fs::write(&tmp, content).map_err(|e| format!("写入临时指针失败: {e}"))?;
    std::fs::rename(&tmp, ptr).map_err(|e| format!("写入指针文件失败: {e}"))
}

/// 普通权限删指针文件；失败时由调用方决定是否请求提权
pub fn clear_ptr(ptr: &Path) -> Result<(), String> {
    if !ptr.exists() {
        return Ok(());
    }
    std::fs::remove_file(ptr).map_err(|e| format!("删除指针文件失败: {e}"))
}
