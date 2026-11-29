// 自定义数据目录：把 Tauri/WebView2 的整个应用数据目录（com.xhj.smartxterm）
// 重定向到用户指定的位置，重装系统后只要该目录保留，历史连接 / 快捷命令 / 主题等全部数据不丢。
// 指针文件放在 exe 同目录（绿色软件通常位于非系统盘），仅记录目标路径，不含任何业务数据。

use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

/// 指针文件名（exe 同目录），内容为数据目录的绝对路径
const PTR_FILE: &str = "smartxterm-datadir.txt";
/// 数据目录名：用户选的根目录下仍用这个 subdirectory，便于识别
const DATA_SUBDIR: &str = "com.xhj.smartxterm";
/// 迁移完成标志（位于新数据目录内）：内容为旧默认目录路径，供启动时清理
const MIGRATED_FLAG: &str = ".smartxterm-migrated";

fn exe_dir() -> Result<PathBuf, String> {
    std::env::current_exe()
        .map_err(|e| format!("获取程序路径失败: {e}"))?
        .parent()
        .map(|p| p.to_path_buf())
        .ok_or_else(|| "无法定位程序目录".to_string())
}

fn ptr_path() -> Result<PathBuf, String> {
    Ok(exe_dir()?.join(PTR_FILE))
}

/// 启动时读取指针（main.rs 在 generate_context 之前调用）；未配置返回 None
pub fn configured_data_root() -> Option<PathBuf> {
    let p = ptr_path().ok()?;
    if !p.exists() {
        return None;
    }
    let s = fs::read_to_string(&p).ok()?;
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    let dir = PathBuf::from(s);
    if dir.is_dir() {
        Some(dir)
    } else {
        None
    }
}

/// 得到实际生效的数据目录 = 根目录下的 com.xhj.smartxterm
pub fn effective_data_dir(root: &Path) -> PathBuf {
    root.join(DATA_SUBDIR)
}

/// 读取当前设置的数据根目录；未设置返回空串
#[tauri::command]
pub fn data_dir_get(_app: AppHandle) -> Result<String, String> {
    Ok(configured_data_root()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default())
}

/// 设置数据根目录：校验可写、创建 com.xhj.smartxterm 子目录、写指针（原子写）。
/// 普通权限写不了 exe 同目录的指针文件时（如装在 Program Files），才请求提权写一次。
/// 注意：目录重定向在进程启动时生效，设置后需重启软件；旧目录数据不会被自动搬走。
#[tauri::command]
pub async fn data_dir_set(_app: AppHandle, path: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let root = PathBuf::from(&path);
        if !root.is_dir() {
            return Err("所选路径不是有效目录".to_string());
        }
        let data = effective_data_dir(&root);
        fs::create_dir_all(&data).map_err(|e| format!("创建数据目录失败: {e}"))?;
        // 写测试：确认目标目录可写
        let probe = data.join(".smartxterm-write-test");
        fs::write(&probe, b"").map_err(|e| format!("目录不可写: {e}"))?;
        let _ = fs::remove_file(&probe);

        let ptr = ptr_path()?;
        let content = root.to_string_lossy().to_string();
        if let Err(e) = crate::elevate::write_ptr(&ptr, content.as_bytes()) {
            // 程序目录无写权限时才弹 UAC，让提权子进程写这个指针文件
            let op = format!("write-ptr|{}|{}", ptr.display(), content);
            match crate::elevate::run_elevated(&op) {
                Ok(true) => {}
                Ok(false) => return Err(format!("保存数据目录配置失败（程序目录无写权限，且未完成提权）: {e}")),
                Err(e2) => return Err(format!("请求管理员权限失败: {e2}")),
            }
        }
        Ok(data.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("后台任务失败: {e}"))?
}

/// 清除数据目录设置（下次启动回到系统默认的 com.xhj.smartxterm）
/// 程序目录无写权限时才请求提权删除指针文件。
#[tauri::command]
pub async fn data_dir_clear(_app: AppHandle) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let p = ptr_path()?;
        if let Err(e) = crate::elevate::clear_ptr(&p) {
            let op = format!("clear-ptr|{}", p.display());
            match crate::elevate::run_elevated(&op) {
                Ok(true) => {}
                Ok(false) => return Err(format!("清除数据目录配置失败（程序目录无写权限，且未完成提权）: {e}")),
                Err(e2) => return Err(format!("请求管理员权限失败: {e2}")),
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("后台任务失败: {e}"))?
}

/// 把旧数据目录（系统默认的 com.xhj.smartxterm）复制到新的数据目录，
/// 供用户切换目录前保留历史数据。返回复制的文件数。
#[tauri::command]
pub fn data_dir_migrate(app: AppHandle, to_root: String) -> Result<usize, String> {
    let to = effective_data_dir(&PathBuf::from(&to_root));
    fs::create_dir_all(&to).map_err(|e| format!("创建目标目录失败: {e}"))?;
    // 旧目录 = Tauri 默认 app_data_dir / app_local_data_dir（当前进程尚未重定向）
    let from = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("获取原数据目录失败: {e}"))?;
    if !from.exists() || from == to {
        return Ok(0);
    }
    let mut count = 0usize;
    copy_tree(&from, &to, &mut count)?;
    // WebView2 的 localStorage 在 app_local_data_dir（可能与 app_data_dir 不同）
    let from_local = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("获取原本地数据目录失败: {e}"))?;
    if from_local.exists() && from_local != from {
        copy_tree(&from_local, &to, &mut count)?;
    }
    // 写迁移标志：记录旧默认目录路径。下次启动时 WebView2 已指向新目录，
    // 旧目录无占用可干净删除；只有走过复制流程才会写这个标志，避免未复制就切换导致数据丢失。
    let mut old_dirs = vec![from.to_string_lossy().to_string()];
    if from_local.exists() && from_local != from {
        old_dirs.push(from_local.to_string_lossy().to_string());
    }
    fs::write(to.join(MIGRATED_FLAG), old_dirs.join("\n").as_bytes())
        .map_err(|e| format!("写入迁移标志失败: {e}"))?;
    Ok(count)
}

fn copy_tree(from: &Path, to: &Path, count: &mut usize) -> Result<(), String> {
    for entry in fs::read_dir(from).map_err(|e| format!("读取目录失败 {}: {e}", from.display()))? {
        let entry = entry.map_err(|e| format!("读取目录项失败: {e}"))?;
        let src = entry.path();
        let dst = to.join(entry.file_name());
        let meta = entry
            .metadata()
            .map_err(|e| format!("读取文件信息失败: {e}"))?;
        if meta.is_dir() {
            fs::create_dir_all(&dst).map_err(|e| format!("创建目录失败: {e}"))?;
            copy_tree(&src, &dst, count)?;
        } else if meta.is_file() {
            // EBWebView 的 leveldb 可能被 WebView2 占用，忽略单个文件复制失败
            if fs::copy(&src, &dst).is_ok() {
                *count += 1;
            }
        }
    }
    Ok(())
}


// ---------------------------------------------------------------- 启动时清理旧默认目录

/// 判断两路径是否重叠（相同或互为父子），避免误删新目录
fn paths_overlap(a: &Path, b: &Path) -> bool {
    a == b || a.starts_with(b) || b.starts_with(a)
}

/// 尽力删除目录内所有内容，返回成功删除的条目数
fn remove_tree_content(dir: &Path) -> usize {
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return 0,
    };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let p = entry.path();
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        let ok = if is_dir { fs::remove_dir_all(&p) } else { fs::remove_file(&p) };
        if ok.is_ok() {
            removed += 1;
        }
    }
    removed
}

/// 启动时检查：配置了新目录 + 已复制旧数据（标志存在）+ 旧默认目录仍存在 → 删除旧数据。
/// 此时 WebView2 已指向新目录，旧目录无文件占用；三个条件缺一不可，绝不误删未迁移的数据。
#[tauri::command]
pub fn data_dir_cleanup_default() -> Result<usize, String> {
    let root = match configured_data_root() {
        Some(r) => r,
        None => return Ok(0), // 未配置：行为与原来完全相同
    };
    let new_data = effective_data_dir(&root);
    let flag = new_data.join(MIGRATED_FLAG);
    let text = match fs::read_to_string(&flag) {
        Ok(t) => t,
        Err(_) => return Ok(0), // 没复制过：旧数据保留
    };
    let mut removed = 0usize;
    for line in text.lines() {
        let raw = line.trim();
        if raw.is_empty() {
            continue;
        }
        let old = PathBuf::from(raw);
        if !old.exists() || paths_overlap(&old, &new_data) {
            continue;
        }
        removed += remove_tree_content(&old);
    }
    let _ = fs::remove_file(&flag);
    Ok(removed)
}
