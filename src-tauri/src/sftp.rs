// SFTP 模块：基于 russh-sftp，在指定的 SSH 会话上按需打开 sftp 子系统通道。
// 每个操作独立开一条 channel，互不干扰；大文件分块传输并向前端发进度事件。
//
// 注意：russh 0.54 的 Handle 不可 Clone，因此连接的 Handle 存放在
// Arc<Mutex<Option<Handle>>> 槽位中 —— SFTP 操作先取出，用完归还。

use russh::client::Handle;
use russh_sftp::client::SftpSession;
use serde::Serialize;
use tauri::{AppHandle, Emitter};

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
}

fn emit_progress(app: &AppHandle, id: u32, file: &str, transferred: u64, total: u64) {
    let _ = app.emit("sftp-progress", ProgressEvent {
        id,
        file: file.into(),
        transferred,
        total,
    });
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

async fn op_upload(
    app: AppHandle,
    id: u32,
    h: Handle<ClientHandler>,
    local: String,
    remote: String,
) -> (Handle<ClientHandler>, Result<u64, String>) {
    let r = async {
        let mut local_file = tokio::fs::File::open(&local)
            .await
            .map_err(|e| format!("打开本地文件 {local} 失败: {e}"))?;
        let total = local_file.metadata().await.map(|m| m.len()).unwrap_or(0);

        let sftp = sftp_session(&h).await?;
        let mut remote_file = sftp
            .create(&remote)
            .await
            .map_err(|e| format!("创建远程文件 {remote} 失败: {e}"))?;

        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut buf = vec![0u8; CHUNK];
        let mut done: u64 = 0;
        let mut last_emit = 0u64;
        loop {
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
                emit_progress(&app, id, &remote, done, total);
            }
        }
        remote_file
            .shutdown()
            .await
            .map_err(|e| format!("关闭远程文件失败: {e}"))?;
        emit_progress(&app, id, &remote, done, total);
        Ok(done)
    }
    .await;
    (h, r)
}

async fn op_download(
    app: AppHandle,
    id: u32,
    h: Handle<ClientHandler>,
    remote: String,
    local: String,
) -> (Handle<ClientHandler>, Result<u64, String>) {
    let r = async {
        let sftp = sftp_session(&h).await?;
        let meta = sftp.metadata(&remote).await.map_err(|e| format!("获取远程文件信息失败: {e}"))?;
        let total = meta.size.unwrap_or(0);
        let mut remote_file = sftp
            .open(&remote)
            .await
            .map_err(|e| format!("打开远程文件 {remote} 失败: {e}"))?;

        if let Some(parent) = std::path::Path::new(&local).parent() {
            let _ = tokio::fs::create_dir_all(parent).await;
        }
        let mut local_file = tokio::fs::File::create(&local)
            .await
            .map_err(|e| format!("创建本地文件 {local} 失败: {e}"))?;

        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut buf = vec![0u8; CHUNK];
        let mut done: u64 = 0;
        let mut last_emit = 0u64;
        loop {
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
            if done - last_emit >= 256 * 1024 || (total > 0 && done == total) {
                last_emit = done;
                emit_progress(&app, id, &remote, done, total);
            }
        }
        local_file
            .flush()
            .await
            .map_err(|e| format!("保存本地文件失败: {e}"))?;
        emit_progress(&app, id, &remote, done, total);
        Ok(done)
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

pub async fn upload(app: AppHandle, state: &SshState, id: u32, local: String, remote: String) -> Result<u64, String> {
    let slot = handle_slot(state, id)?;
    with_sftp(slot, |h| op_upload(app, id, h, local, remote)).await.1
}

pub async fn download(app: AppHandle, state: &SshState, id: u32, remote: String, local: String) -> Result<u64, String> {
    let slot = handle_slot(state, id)?;
    with_sftp(slot, |h| op_download(app, id, h, remote, local)).await.1
}
