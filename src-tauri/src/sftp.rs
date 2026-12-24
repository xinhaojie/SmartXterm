// SFTP 模块：基于 russh-sftp，在指定的 SSH 会话上按需打开 sftp 子系统通道。
// 每个操作独立开一条 channel，互不干扰；大文件分块传输并向前端发进度事件。
// 支持目录递归上传/下载：自动识别路径类型，预遍历收集清单后逐文件传输，
// 进度带 [第i个/共n个] 汇总信息；支持通过 sftp_transfer_cancel 取消进行中的传输。
//
// 注意：russh 0.54 的 Handle 不可 Clone，因此连接的 Handle 存放在
// Arc<Mutex<Option<Handle>>> 槽位中 —— SFTP 操作先取出，用完归还。

use russh::client::Handle;
use russh_sftp::client::SftpSession;
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::ssh::{handle_slot, ClientHandler, HandleSlot, SshState};

const CHUNK: usize = 32 * 1024; // SFTP 单包上限通常 32KB

#[derive(Clone, Serialize)]
pub struct FileEntry {
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub perms: String,
    pub mtime: i64,
}

#[derive(Clone, Serialize)]
pub struct ProgressEvent {
    pub id: u32,
    pub file: String,
    pub transferred: u64,
    pub total: u64,
    /// 目录传输时为当前文件序号（1 起）；单文件传输为 0
    pub idx: u32,
    /// 目录传输时为文件总数；单文件传输为 0
    pub files: u32,
}

// ---------------------------------------------------------------- 传输取消登记

fn cancel_reg() -> &'static Mutex<HashSet<u32>> {
    static REG: OnceLock<Mutex<HashSet<u32>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashSet::new()))
}

/// 请求取消该会话进行中的 SFTP 传输（前端"取消"按钮）
pub fn transfer_cancel(id: u32) {
    cancel_reg().lock().unwrap().insert(id);
}

fn canceled(id: u32) -> bool {
    cancel_reg().lock().unwrap().contains(&id)
}

fn clear_cancel(id: u32) {
    cancel_reg().lock().unwrap().remove(&id);
}

fn emit_progress(app: &AppHandle, id: u32, file: &str, transferred: u64, total: u64, idx: u32, files: u32) {
    let _ = app.emit(
        "sftp-progress",
        ProgressEvent { id, file: file.into(), transferred, total, idx, files },
    );
}

/// 权限位 -> rwx 形式字符串（如 drwxr-xr-x）
fn perms_str(mode: u32) -> String {
    const TABLE: [(u32, char); 9] = [
        (0o400, 'r'), (0o200, 'w'), (0o100, 'x'),
        (0o040, 'r'), (0o020, 'w'), (0o010, 'x'),
        (0o004, 'r'), (0o002, 'w'), (0o001, 'x'),
    ];
    let mut s = String::with_capacity(10);
    s.push(if mode & 0o170000 == 0o040000 {
        'd'
    } else if mode & 0o170000 == 0o120000 {
        'l'
    } else {
        '-'
    });
    for (bit, ch) in TABLE {
        s.push(if mode & bit != 0 { ch } else { '-' });
    }
    s
}

// ---------------------------------------------------------------- 内部异步实现

async fn sftp_session(h: &Handle<ClientHandler>) -> Result<SftpSession, String> {
    let channel = h
        .channel_open_session()
        .await
        .map_err(|e| format!("打开 SFTP 通道失败: {e}"))?;
    // 必须先显式请求 sftp 子系统：否则服务器不会启动 sftp-server，
    // SftpSession 的 SSH_FXP_INIT 握手无人应答，最终超时
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|e| format!("请求 SFTP 子系统失败: {e}"))?;
    let sftp = SftpSession::new(channel.into_stream())
        .await
        .map_err(|e| format!("初始化 SFTP 子系统失败: {e}"))?;
    sftp.set_timeout(30);
    Ok(sftp)
}

/// 通用包装：从槽位取出 handle -> 执行操作 -> 归还（无论成败）
async fn with_sftp<T, F, Fut>(slot: HandleSlot, op: F) -> (HandleSlot, Result<T, String>)
where
    F: FnOnce(Handle<ClientHandler>) -> Fut,
    Fut: std::future::Future<Output = (Handle<ClientHandler>, Result<T, String>)>,
{
    let taken = slot.lock().unwrap().take();
    let Some(h) = taken else {
        return (slot, Err("另一个 SFTP 操作进行中，请稍候".into()));
    };
    let r = op(h).await;
    *slot.lock().unwrap() = Some(r.0);
    (slot, r.1)
}

async fn op_list(h: Handle<ClientHandler>, path: String) -> (Handle<ClientHandler>, Result<Vec<FileEntry>, String>) {
    let r = async {
        let sftp = sftp_session(&h).await?;
        let mut out = Vec::new();
        let entries = sftp.read_dir(&path).await.map_err(|e| format!("读取目录 {path} 失败: {e}"))?;
        for e in entries {
            let meta = e.metadata();
            out.push(FileEntry {
                name: e.file_name(),
                is_dir: e.file_type().is_dir(),
                size: meta.size.unwrap_or(0),
                perms: perms_str(meta.permissions.unwrap_or(0)),
                mtime: meta.mtime.unwrap_or(0) as i64,
            });
        }
        out.retain(|f| f.name != "..");
        out.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.to_lowercase().cmp(&b.name.to_lowercase())));
        Ok(out)
    }
    .await;
    (h, r)
}

async fn op_home(h: Handle<ClientHandler>) -> (Handle<ClientHandler>, Result<String, String>) {
    let r = async {
        let sftp = sftp_session(&h).await?;
        sftp.canonicalize(".").await.map_err(|e| format!("获取家目录失败: {e}"))
    }
    .await;
    (h, r)
}

async fn op_mkdir(h: Handle<ClientHandler>, path: String) -> (Handle<ClientHandler>, Result<(), String>) {
    let r = async {
        let sftp = sftp_session(&h).await?;
        sftp.create_dir(&path).await.map_err(|e| format!("创建目录 {path} 失败: {e}"))
    }
    .await;
    (h, r)
}

async fn op_remove(h: Handle<ClientHandler>, path: String, is_dir: bool) -> (Handle<ClientHandler>, Result<(), String>) {
    let r = async {
        let sftp = sftp_session(&h).await?;
        if is_dir {
            sftp.remove_dir(&path).await.map_err(|e| format!("删除目录 {path} 失败: {e}"))
        } else {
            sftp.remove_file(&path).await.map_err(|e| format!("删除文件 {path} 失败: {e}"))
        }
    }
    .await;
    (h, r)
}

async fn op_rename(h: Handle<ClientHandler>, old: String, new: String) -> (Handle<ClientHandler>, Result<(), String>) {
    let r = async {
        let sftp = sftp_session(&h).await?;
        sftp.rename(&old, &new).await.map_err(|e| format!("重命名 {old} 失败: {e}"))
    }
    .await;
    (h, r)
}

// ---------------------------------------------------------------- 目录遍历与单文件传输核心

/// 递归收集远程目录下的所有普通文件：返回 (远程全路径, 相对路径, 文件大小)
/// 符号链接跳过（避免环）；async 递归需 Box::pin
fn remote_walk<'a>(
    sftp: &'a SftpSession,
    dir: String,
    rel: String,
    depth: u32,
    out: &'a mut Vec<(String, String, u64)>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
    Box::pin(async move {
        if depth > 16 {
            return Err(format!("目录层级超过 16 层（{dir}），已中止"));
        }
        let entries = sftp.read_dir(&dir).await.map_err(|e| format!("读取目录 {dir} 失败: {e}"))?;
        for e in entries {
            let name = e.file_name();
            if name == "." || name == ".." {
                continue;
            }
            let meta = e.metadata();
            let mode = meta.permissions.unwrap_or(0) & 0o170000;
            let child_rel = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            match mode {
                0o040000 => {
                    remote_walk(sftp, format!("{dir}/{name}"), child_rel, depth + 1, out).await?;
                }
                0o120000 => {} // 符号链接：跳过，避免环
                _ => out.push((format!("{dir}/{name}"), child_rel, meta.size.unwrap_or(0))),
            }
        }
        Ok(())
    })
}

/// 递归收集本地目录下的所有普通文件：返回 (本地全路径, 相对路径, 文件大小)
fn local_walk<'a>(
    dir: PathBuf,
    rel: String,
    out: &'a mut Vec<(PathBuf, String, u64)>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
    Box::pin(async move {
        if out.len() > 10_000 {
            return Err("目录内文件数超过 10000，已中止".into());
        }
        let mut rd = tokio::fs::read_dir(&dir)
            .await
            .map_err(|e| format!("读取本地目录 {} 失败: {e}", dir.display()))?;
        while let Some(e) = rd.next_entry().await.map_err(|e| format!("遍历本地目录失败: {e}"))? {
            let ft = e.file_type().await.map_err(|e| format!("读取文件类型失败: {e}"))?;
            let name = e.file_name().to_string_lossy().to_string();
            let child_rel = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if ft.is_dir() {
                local_walk(dir.join(&name), child_rel, out).await?;
            } else if ft.is_symlink() {
                continue; // 符号链接跳过，避免环
            } else {
                let size = e.metadata().await.map(|m| m.len()).unwrap_or(0);
                out.push((dir.join(&name), child_rel, size));
            }
        }
        Ok(())
    })
}

/// 逐级创建远程目录（已存在则跳过），path 为绝对或相对远程路径
async fn ensure_remote_dir(sftp: &SftpSession, path: &str) -> Result<(), String> {
    let mut cur = if path.starts_with('/') { "/".to_string() } else { String::new() };
    for seg in path.split('/').filter(|s| !s.is_empty()) {
        if !cur.is_empty() && cur != "/" {
            cur.push('/');
        }
        cur.push_str(seg);
        if sftp.create_dir(&cur).await.is_ok() {
            continue;
        }
        // create_dir 失败：验证是否已存在目录
        match sftp.metadata(&cur).await {
            Ok(m) if m.permissions.unwrap_or(0) & 0o170000 == 0o040000 => {}
            _ => return Err(format!("创建远程目录 {cur} 失败")),
        }
    }
    Ok(())
}

/// 单文件下载核心：远程 remote -> 本地 local。
/// 进度按 (base_done+done)/display_total 汇总上报（目录传输时为整体进度）；
/// label 为进度显示名（单文件=远程全路径，目录传输=相对路径）；
/// fsize 为该文件已知大小（0=未知，仅按块上报）。
async fn xfer_down_file(
    app: &AppHandle,
    id: u32,
    sftp: &SftpSession,
    remote: &str,
    local: &Path,
    label: &str,
    base_done: u64,
    display_total: u64,
    idx: u32,
    files: u32,
    fsize: u64,
) -> Result<u64, String> {
    let mut remote_file = sftp
        .open(remote)
        .await
        .map_err(|e| format!("打开远程文件 {remote} 失败: {e}"))?;
    if let Some(parent) = local.parent() {
        let _ = tokio::fs::create_dir_all(parent).await;
    }
    let mut local_file = tokio::fs::File::create(local)
        .await
        .map_err(|e| format!("创建本地文件 {} 失败: {e}", local.display()))?;

    let mut buf = vec![0u8; CHUNK];
    let mut done: u64 = 0;
    let mut last_emit = 0u64;
    loop {
        if canceled(id) {
            return Err("传输已取消".into());
        }
        let n = remote_file
            .read(&mut buf)
            .await
            .map_err(|e| format!("读取远程文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        local_file
            .write_all(&buf[..n])
            .await
            .map_err(|e| format!("写入本地文件失败: {e}"))?;
        done += n as u64;
        if done - last_emit >= 256 * 1024 || (fsize > 0 && done >= fsize) {
            last_emit = done;
            emit_progress(app, id, label, base_done + done, display_total, idx, files);
        }
    }
    local_file
        .flush()
        .await
        .map_err(|e| format!("保存本地文件失败: {e}"))?;
    emit_progress(app, id, label, base_done + done, display_total, idx, files);
    Ok(done)
}

/// 单文件上传核心：本地 local -> 远程 remote。参数含义同 xfer_down_file。
async fn xfer_up_file(
    app: &AppHandle,
    id: u32,
    sftp: &SftpSession,
    local: &Path,
    remote: &str,
    label: &str,
    base_done: u64,
    display_total: u64,
    idx: u32,
    files: u32,
) -> Result<u64, String> {
    let mut local_file = tokio::fs::File::open(local)
        .await
        .map_err(|e| format!("打开本地文件 {} 失败: {e}", local.display()))?;
    let total = local_file.metadata().await.map(|m| m.len()).unwrap_or(0);

    let mut remote_file = sftp
        .create(remote)
        .await
        .map_err(|e| format!("创建远程文件 {remote} 失败: {e}"))?;

    let mut buf = vec![0u8; CHUNK];
    let mut done: u64 = 0;
    let mut last_emit = 0u64;
    loop {
        if canceled(id) {
            return Err("传输已取消".into());
        }
        let n = local_file
            .read(&mut buf)
            .await
            .map_err(|e| format!("读取本地文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        remote_file
            .write_all(&buf[..n])
            .await
            .map_err(|e| format!("写入远程文件失败: {e}"))?;
        done += n as u64;
        if done - last_emit >= 256 * 1024 || done == total {
            last_emit = done;
            emit_progress(app, id, label, base_done + done, display_total, idx, files);
        }
    }
    remote_file
        .shutdown()
        .await
        .map_err(|e| format!("关闭远程文件失败: {e}"))?;
    emit_progress(app, id, label, base_done + done, display_total, idx, files);
    Ok(done)
}

// ---------------------------------------------------------------- 操作实现（单文件 / 目录递归）

async fn op_upload_file(
    app: AppHandle,
    id: u32,
    h: Handle<ClientHandler>,
    local: String,
    remote: String,
) -> (Handle<ClientHandler>, Result<u64, String>) {
    let r = async {
        let sftp = sftp_session(&h).await?;
        // display_total 用本地文件大小：前端进度条按 total>0 过滤，传 0 会导致
        // 单文件上传没有任何进度显示（目录上传有 total_bytes 所以正常）
        let total = tokio::fs::metadata(&local).await.map(|m| m.len()).unwrap_or(0);
        xfer_up_file(&app, id, &sftp, Path::new(&local), &remote, &remote, 0, total, 0, 0).await
    }
    .await;
    (h, r)
}

/// 递归上传本地目录：在 remote_root 下创建同名目录，镜像整个目录树
async fn op_upload_dir(
    app: AppHandle,
    id: u32,
    h: Handle<ClientHandler>,
    local: String,
    remote_root: String,
) -> (Handle<ClientHandler>, Result<u64, String>) {
    let r = async {
        let sftp = sftp_session(&h).await?;
        let local_path = Path::new(&local);
        // 前端 uploadOne 已把拖入项/所选目录的名字拼进 remote（与单文件上传一致：
        // remote 是完整目标路径，如 /data/mydir）。这里直接把它作为目标目录，
        // 不能再取本地目录名拼一次，否则会多出一层同名目录（/data/mydir/mydir）。
        let base_remote = remote_root.trim_end_matches('/').to_string();

        let mut files = Vec::new();
        local_walk(local_path.to_path_buf(), String::new(), &mut files).await?;
        let total_files = files.len() as u32;
        let total_bytes: u64 = files.iter().map(|f| f.2).sum();

        // 需要创建的远程目录：目标根 + 每个文件的父目录
        let mut dirs: Vec<String> = vec![base_remote.clone()];
        for (_, rel, _) in &files {
            if let Some(pos) = rel.rfind('/') {
                dirs.push(format!("{}/{}", base_remote, &rel[..pos]));
            }
        }
        dirs.sort();
        dirs.dedup();
        for d in &dirs {
            ensure_remote_dir(&sftp, d).await?;
        }

        let mut done_bytes: u64 = 0;
        for (i, (lpath, rel, _)) in files.iter().enumerate() {
            if canceled(id) {
                return Err("传输已取消".into());
            }
            let rpath = format!("{}/{}", base_remote, rel);
            done_bytes += xfer_up_file(&app, id, &sftp, lpath, &rpath, rel, done_bytes, total_bytes, (i + 1) as u32, total_files).await?;
        }
        Ok(done_bytes)
    }
    .await;
    (h, r)
}

/// 下载分发：远程路径是目录则递归下载，否则单文件下载
async fn op_download_dispatch(
    app: AppHandle,
    id: u32,
    h: Handle<ClientHandler>,
    remote: String,
    local: String,
) -> (Handle<ClientHandler>, Result<u64, String>) {
    let r = async {
        let sftp = sftp_session(&h).await?;
        let remote_trim = remote.trim_end_matches('/').to_string();
        let meta = sftp
            .metadata(&remote_trim)
            .await
            .map_err(|e| format!("获取远程路径信息失败: {e}"))?;
        if meta.permissions.unwrap_or(0) & 0o170000 == 0o040000 {
            // 目录：先列出清单再逐文件下载（复用 op_download_dir 的逻辑）
            let mut files = Vec::new();
            remote_walk(&sftp, remote_trim.clone(), String::new(), 0, &mut files).await?;
            let total_files = files.len() as u32;
            let total_bytes: u64 = files.iter().map(|f| f.2).sum();
            let local_path = Path::new(&local);
            tokio::fs::create_dir_all(local_path)
                .await
                .map_err(|e| format!("创建本地目录 {local} 失败: {e}"))?;
            let mut done_bytes: u64 = 0;
            for (i, (rpath, rel, fsize)) in files.iter().enumerate() {
                if canceled(id) {
                    return Err("传输已取消".into());
                }
                let lpath = local_path.join(rel.replace('/', "\\"));
                done_bytes += xfer_down_file(&app, id, &sftp, rpath, &lpath, rel, done_bytes, total_bytes, (i + 1) as u32, total_files, *fsize).await?;
            }
            Ok(done_bytes)
        } else {
            let fsize = meta.size.unwrap_or(0);
            xfer_down_file(&app, id, &sftp, &remote_trim, Path::new(&local), &remote_trim, 0, fsize, 0, 0, fsize).await
        }
    }
    .await;
    (h, r)
}

// ---------------------------------------------------------------- 异步命令包装（供 main.rs 的 async command 调用）

pub async fn list(state: &SshState, id: u32, path: String) -> Result<Vec<FileEntry>, String> {
    let slot = handle_slot(state, id)?;
    with_sftp(slot, |h| op_list(h, path)).await.1
}

pub async fn home(state: &SshState, id: u32) -> Result<String, String> {
    let slot = handle_slot(state, id)?;
    with_sftp(slot, op_home).await.1
}

pub async fn mkdir(state: &SshState, id: u32, path: String) -> Result<(), String> {
    let slot = handle_slot(state, id)?;
    with_sftp(slot, |h| op_mkdir(h, path)).await.1
}

pub async fn remove(state: &SshState, id: u32, path: String, is_dir: bool) -> Result<(), String> {
    let slot = handle_slot(state, id)?;
    with_sftp(slot, |h| op_remove(h, path, is_dir)).await.1
}

pub async fn rename(state: &SshState, id: u32, old: String, new: String) -> Result<(), String> {
    let slot = handle_slot(state, id)?;
    with_sftp(slot, |h| op_rename(h, old, new)).await.1
}

/// 上传：local 为文件则单文件上传；为目录则递归上传整个目录（在 remote 下创建同名目录）
pub async fn upload(app: AppHandle, state: &SshState, id: u32, local: String, remote: String) -> Result<u64, String> {
    clear_cancel(id);
    let slot = handle_slot(state, id)?;
    let is_dir = tokio::fs::metadata(&local).await.map(|m| m.is_dir()).unwrap_or(false);
    if is_dir {
        with_sftp(slot, |h| op_upload_dir(app, id, h, local, remote)).await.1
    } else {
        with_sftp(slot, |h| op_upload_file(app, id, h, local, remote)).await.1
    }
}

/// 下载：remote 为目录则递归下载；为文件则单文件下载
pub async fn download(app: AppHandle, state: &SshState, id: u32, remote: String, local: String) -> Result<u64, String> {
    clear_cancel(id);
    let slot = handle_slot(state, id)?;
    with_sftp(slot, |h| op_download_dispatch(app, id, h, remote, local)).await.1
}
