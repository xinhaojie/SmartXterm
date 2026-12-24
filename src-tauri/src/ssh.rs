// SSH 会话模块（多会话版）：支持同时打开多个 SSH 终端。
// 每条连接分配独立 id，事件（ssh-data/ssh-info/ssh-closed）携带 id 供前端路由；
// 负责建立连接、认证、打开交互式 shell（PTY），后台任务双向转发数据。

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use russh::client::{self, Handle};
use russh::keys::{load_secret_key, PrivateKeyWithHashAlg};
use russh::{ChannelMsg, Disconnect};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::mpsc;

// ---------------------------------------------------------------- 事件载荷

#[derive(Clone, Serialize)]
pub struct DataEvent {
    pub id: u32,
    pub time: String,
    pub data: String, // base64（按字节流传输，前端按会话拼流，避免多字节 UTF-8 被切断）
}

#[derive(Clone, Serialize)]
pub struct InfoEvent {
    pub id: Option<u32>, // None = 全局消息
    pub time: String,
    pub level: String, // info / error / ok
    pub text: String,
}

#[derive(Clone, Serialize)]
pub struct ClosedEvent {
    pub id: u32,
}

pub fn now_stamp() -> String {
    chrono::Local::now().format("%H:%M:%S%.3f").to_string()
}

pub fn emit_info(app: &AppHandle, id: Option<u32>, level: &str, text: String) {
    let _ = app.emit("ssh-info", InfoEvent { id, time: now_stamp(), level: level.into(), text });
}

pub fn emit_data(app: &AppHandle, id: u32, bytes: &[u8]) {
    let _ = app.emit("ssh-data", DataEvent { id, time: now_stamp(), data: B64.encode(bytes) });
}

/// 把攒下的输出合并成一次事件发出。
/// 高频日志逐包 emit 会造成每秒上千次 IPC，前端主线程被事件淹没（关会话也缓不过来）。
fn flush_pending(app: &AppHandle, id: u32, pending: &mut Vec<u8>) {
    if !pending.is_empty() {
        emit_data(app, id, pending);
        pending.clear();
    }
}

// ---------------------------------------------------------------- 客户端 Handler

/// SSH 客户端握手 Handler：负责服务器主机指纹校验（防中间人攻击）
/// - expected_fp = Some(fp)：与服务器实际指纹逐一比对，不符即拒绝连接
/// - expected_fp = None：接受任意指纹（首次连接已由前端弹窗向用户确认），但记录实际指纹
pub struct ClientHandler {
    pub expected_fp: Option<String>,
    /// 本次握手服务器实际呈现的指纹（SHA256:xxx，OpenSSH 格式）
    pub actual_fp: Arc<Mutex<Option<String>>>,
    /// 指纹与期望不符（被拒绝时置位，连接失败后据此给出准确告警）
    pub mismatch: Arc<AtomicBool>,
}

impl client::Handler for ClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &russh::keys::PublicKey,
    ) -> Result<bool, Self::Error> {
        // OpenSSH 同款格式：SHA256 + 公钥 blob 的 base64（无填充）
        let fp = server_public_key
            .fingerprint(russh::keys::HashAlg::Sha256)
            .to_string();
        *self.actual_fp.lock().unwrap() = Some(fp.clone());
        match &self.expected_fp {
            Some(exp) if *exp != fp => {
                self.mismatch.store(true, Ordering::Relaxed);
                Ok(false) // 拒绝该主机密钥：client::connect 将返回失败
            }
            _ => Ok(true),
        }
    }
}

/// 探测服务器主机指纹：完成密钥交换后立即断开（不认证）。
/// 首次连接前由前端调用，向用户展示指纹并询问是否信任保存。
pub async fn probe_fingerprint(state: &SshState, host: String, port: u16) -> Result<String, String> {
    state
        .rt
        .spawn(async move {
            let config = Arc::new(client::Config {
                // 探测专用：快速超时，避免不可达主机拖住 UI
                inactivity_timeout: Some(Duration::from_secs(8)),
                // russh 默认 nodelay=false（Nagle 开启）：Nagle+延迟ACK 会把连发的按键攒进
                // 一个包（局域网约 40ms 一批），表现为长按退格三四个字符一起消失、
                // 快速输入的回显和后续输出一起出现。SSH 交互必须禁用 Nagle。
                nodelay: true,
                ..Default::default()
            });
            let handler = ClientHandler {
                expected_fp: None,
                actual_fp: Arc::new(Mutex::new(None)),
                mismatch: Arc::new(AtomicBool::new(false)),
            };
            let actual = handler.actual_fp.clone();
            // 指纹探测也要能连上 .local：同样走内置 mDNS 解析（失败则原样，回退系统 DNS）
            let connect_host = crate::mdns::resolve_local(&host, 3000)
                .await
                .map(|ip| ip.to_string())
                .unwrap_or(host.clone());
            let fut = client::connect(config, (connect_host.as_str(), port), handler);
            let h = tokio::time::timeout(Duration::from_secs(10), fut)
                .await
                .map_err(|_| format!("探测 {}:{} 超时（10 秒）", host, port))?
                .map_err(|e| format!("探测 {}:{} 失败: {e}", host, port))?;
            let fp = actual
                .lock()
                .unwrap()
                .clone()
                .ok_or_else(|| format!("{}:{} 未提供主机密钥", host, port))?;
            let _ = h.disconnect(Disconnect::ByApplication, "", "English").await;
            Ok(fp)
        })
        .await
        .map_err(|e| format!("探测任务失败: {e}"))?
}

// ---------------------------------------------------------------- 连接状态

/// 连接 Handle 槽位：russh 0.54 的 Handle 不可 Clone，
/// SFTP 等操作按「取出 -> 使用 -> 归还」方式共用
pub type HandleSlot = Arc<Mutex<Option<Handle<ClientHandler>>>>;

/// 一条活动连接的句柄集合
pub struct Conn {
    pub handle: HandleSlot,
    pub input_tx: mpsc::Sender<Vec<u8>>,
    /// PTY 尺寸调整通道：前端布局变化 -> io_loop 里 window_change 通知远端
    pub resize_tx: mpsc::Sender<(u16, u16)>,
    pub abort: tokio::task::AbortHandle,
    pub closed: Arc<AtomicBool>,
}

pub struct SshInner {
    pub conns: Mutex<HashMap<u32, Conn>>,
}

pub struct SshState {
    pub rt: tokio::runtime::Runtime,
    pub inner: Arc<SshInner>,
}

static NEXT_ID: AtomicU32 = AtomicU32::new(1);

/// 分配下一个会话 id（SSH 与本地终端共用，前端按 id 统一路由）
pub fn alloc_id() -> u32 {
    NEXT_ID.fetch_add(1, Ordering::Relaxed)
}

impl Default for SshState {
    fn default() -> Self {
        Self {
            // 内存优化：SSH/SFTP 为 IO 型任务，4 个 worker 线程足够
            // （Runtime::new() 默认每 CPU 核一个线程，多核机器白占内存）
            rt: tokio::runtime::Builder::new_multi_thread()
                .worker_threads(4)
                .enable_all()
                .build()
                .expect("创建 tokio runtime 失败"),
            inner: Arc::new(SshInner { conns: Mutex::new(HashMap::new()) }),
        }
    }
}

// ---------------------------------------------------------------- 连接参数

#[derive(Clone)]
pub struct ConnectParams {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth: String, // password / key
    pub password: String,
    pub key_path: String,
    pub key_pass: String,
    pub term: String, // 终端类型（TERM），决定服务器是否下发颜色码等能力
    /// 期望的服务器主机指纹（SHA256:xxx）；None = 首次连接（前端已确认信任），记录但不校验
    pub expected_fp: Option<String>,
}

// ---------------------------------------------------------------- 认证与 shell 建立

async fn authenticate(h: &mut Handle<ClientHandler>, p: &ConnectParams) -> Result<(), String> {
    match p.auth.as_str() {
        "key" => {
            if p.key_path.is_empty() {
                return Err("未指定私钥路径".into());
            }
            let path = std::path::Path::new(&p.key_path);
            if !path.exists() {
                return Err(format!("私钥文件不存在: {}", p.key_path));
            }
            let key = load_secret_key(path, Some(p.key_pass.as_str()).filter(|s| !s.is_empty()))
                .map_err(|e| format!("读取私钥失败 ({}): {e}", p.key_path))?;
            let hash = h
                .best_supported_rsa_hash()
                .await
                .map_err(|e| format!("协商 RSA 哈希失败: {e}"))?
                .flatten();
            let res = h
                .authenticate_publickey(&p.username, PrivateKeyWithHashAlg::new(Arc::new(key), hash))
                .await
                .map_err(|e| format!("密钥认证失败: {e}"))?;
            if !res.success() {
                return Err("密钥认证被服务器拒绝".into());
            }
        }
        _ => {
            let res = h
                .authenticate_password(&p.username, &p.password)
                .await
                .map_err(|e| format!("密码认证失败: {e}"))?;
            if !res.success() {
                return Err("密码认证被服务器拒绝".into());
            }
        }
    }
    Ok(())
}

/// 后台 IO 循环：终端输入 -> 服务器；服务器数据 -> 前端事件
async fn io_loop(
    app: AppHandle,
    inner: Arc<SshInner>,
    id: u32,
    closed: Arc<AtomicBool>,
    mut channel: russh::Channel<russh::client::Msg>,
    mut input_rx: mpsc::Receiver<Vec<u8>>,
    mut resize_rx: mpsc::Receiver<(u16, u16)>,
) {
    // 输出批量合并：交互小数据（<1KB）到达即发不等合并窗口——局域网下
    // 16ms ticker 是输入"不跟手"的主要延迟源之一；数据洪流（tar 解压/编译，
    // 持续数 MB）时事件本身也要节流：满 64KB 才立即冲、ticker 上积压 >=8KB
    // 时至少间隔 48ms 才发 —— 事件数从 ~60/s 降到 ~20/s，每事件带 base64
    // payload 的 IPC 开销显著减小，避免 webview 事件洪流挤压键盘/交互。
    const FLUSH_MS: u64 = 16;
    const FLUSH_BYTES: usize = 64 * 1024;
    const SMALL_FLUSH_BYTES: usize = 1024;
    const BURST_MIN: usize = 8 * 1024;      // 积压超过此值视为洪流进行中
    const BURST_INTERVAL_MS: u128 = 48;     // 洪流时的最小事件间隔
    let mut pending: Vec<u8> = Vec::with_capacity(FLUSH_BYTES);
    let mut ticker = tokio::time::interval(Duration::from_millis(FLUSH_MS));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_flush = std::time::Instant::now();

    loop {
        tokio::select! {
            _ = ticker.tick() => {
                // 洪流中（积压 >=8KB）至少间隔 48ms 才发一个事件；小积压（交互）立即发
                if pending.len() < BURST_MIN || last_flush.elapsed().as_millis() >= BURST_INTERVAL_MS {
                    flush_pending(&app, id, &mut pending);
                    last_flush = std::time::Instant::now();
                }
            }
            r = input_rx.recv() => {
                match r {
                    Some(data) => {
                        if channel.data(&data[..]).await.is_err() {
                            emit_info(&app, Some(id), "error", "发送输入失败，连接已断开".into());
                            break;
                        }
                    }
                    None => break, // Conn 已被丢弃
                }
            }
            sz = resize_rx.recv() => {
                // 终端尺寸自适应：前端 fit 后上报行列数 -> SSH window_change
                if let Some((cols, rows)) = sz {
                    let _ = channel.window_change(cols as u32, rows as u32, 0, 0).await;
                }
            }
            msg = channel.wait() => {
                match msg {
                    Some(ChannelMsg::Data { ref data }) => {
                        if !closed.load(Ordering::Relaxed) {
                            pending.extend_from_slice(data);
                            // 满 64KB 立即冲刷；或当前积压很小（交互回显）立即冲刷不等 ticker
                            if pending.len() >= FLUSH_BYTES || pending.len() < SMALL_FLUSH_BYTES {
                                flush_pending(&app, id, &mut pending);
                                last_flush = std::time::Instant::now();
                            }
                        }
                    }
                    Some(ChannelMsg::ExtendedData { ref data, .. }) => {
                        if !closed.load(Ordering::Relaxed) {
                            pending.extend_from_slice(data);
                            if pending.len() >= FLUSH_BYTES { flush_pending(&app, id, &mut pending); last_flush = std::time::Instant::now(); }
                        }
                    }
                    Some(ChannelMsg::ExitStatus { .. }) => {}
                    Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => {
                        flush_pending(&app, id, &mut pending);
                        emit_info(&app, Some(id), "error", "服务器已断开连接".into());
                        break;
                    }
                    _ => {}
                }
            }
        }
    }
    closed.store(true, Ordering::Relaxed);
    // 只清理仍然属于本连接的条目（若该 id 已被重新连接占用则不动）
    if let Ok(mut map) = inner.conns.lock() {
        let same = map.get(&id).map(|c| Arc::ptr_eq(&c.closed, &closed)).unwrap_or(false);
        if same {
            map.remove(&id);
        }
    }
    let _ = app.emit("ssh-closed", ClosedEvent { id });
}

/// 建立连接并打开交互式 shell；成功返回 (Handle, IO任务句柄)
async fn setup(
    app: AppHandle,
    inner: Arc<SshInner>,
    id: u32,
    p: ConnectParams,
    input_rx: mpsc::Receiver<Vec<u8>>,
    resize_rx: mpsc::Receiver<(u16, u16)>,
    closed: Arc<AtomicBool>,
) -> Result<(Handle<ClientHandler>, tokio::task::AbortHandle), String> {
    emit_info(&app, Some(id), "info", format!("正在连接 {}:{} …", p.host, p.port));

    // .local 主机名走内置 mDNS 解析；普通域名/IP 原样使用（系统 DNS 或直连）
    // 解析前先看进程内缓存，提示区分「缓存命中」（本次运行第二次连接，零延迟）
    let hit_cache = crate::mdns::cached_ip(&p.host).is_some();
    let connect_host = if let Some(ip) = crate::mdns::resolve_local(&p.host, 3000).await {
        let how = if hit_cache { "mDNS 缓存命中" } else { "mDNS 已解析" };
        emit_info(&app, Some(id), "info", format!("{how} {} → {}", p.host, ip));
        ip.to_string()
    } else {
        p.host.clone()
    };

    let config = Arc::new(client::Config {
        keepalive_interval: Some(Duration::from_secs(15)),
        // 禁用 Nagle（同上）：交互终端的按键回显不能被攒包，MobaXterm 等均启用此选项
        nodelay: true,
        ..Default::default()
    });

    let handler = ClientHandler {
        expected_fp: p.expected_fp.clone(),
        actual_fp: Arc::new(Mutex::new(None)),
        mismatch: Arc::new(AtomicBool::new(false)),
    };
    let (actual_fp, mismatch) = (handler.actual_fp.clone(), handler.mismatch.clone());
    let mut h = match client::connect(config, (connect_host.as_str(), p.port), handler).await {
        Ok(h) => h,
        Err(e) => {
            // 指纹被拒：给出明确的安全告警（含期望/实际指纹），而非笼统的连接失败
            if mismatch.load(Ordering::Relaxed) {
                let actual = actual_fp.lock().unwrap().clone().unwrap_or_default();
                let expected = p.expected_fp.unwrap_or_default();
                return Err(format!(
                    "主机指纹校验失败：期望 {}，服务器实际 {}。\n可能存在中间人攻击，或服务器主机密钥已更换（如重装系统）。\n如确认是服务器变更，可更新指纹后重连。",
                    expected, actual
                ));
            }
            return Err(format!("连接 {}:{} 失败: {e}", p.host, p.port));
        }
    };

    authenticate(&mut h, &p).await?;

    let channel = h
        .channel_open_session()
        .await
        .map_err(|e| format!("打开会话通道失败: {e}"))?;
    channel
        .request_pty(false, &p.term, 120, 32, 0, 0, &[])
        .await
        .map_err(|e| format!("申请 PTY 失败: {e}"))?;
    channel
        .request_shell(true)
        .await
        .map_err(|e| format!("请求 shell 失败: {e}"))?;

    let io_app = app.clone();
    let abort = tokio::spawn(io_loop(io_app, inner, id, closed, channel, input_rx, resize_rx)).abort_handle();

    Ok((h, abort))
}

/// 连接入口：由 main.rs 的 ssh_connect 异步命令调用（在 tauri async runtime 上执行，
/// 不阻塞 UI 线程），返回新会话 id
pub async fn connect(app: AppHandle, state: &SshState, p: ConnectParams) -> Result<u32, String> {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);

    let (input_tx, input_rx) = mpsc::channel::<Vec<u8>>(256);
    let (resize_tx, resize_rx) = mpsc::channel::<(u16, u16)>(4);
    let closed = Arc::new(AtomicBool::new(false));
    let inner = state.inner.clone();
    let (h, abort) = setup(app, inner, id, p, input_rx, resize_rx, closed.clone()).await?;

    state.inner.conns.lock().unwrap().insert(
        id,
        Conn {
            handle: Arc::new(Mutex::new(Some(h))),
            input_tx,
            resize_tx,
            abort,
            closed,
        },
    );
    Ok(id)
}

/// 终端尺寸自适应：前端布局/窗口变化时上报新行列数，转发给 io_loop 通知远端 PTY
pub fn resize_pane(state: &SshState, id: u32, cols: u32, rows: u32) {
    let tx = state
        .inner
        .conns
        .lock()
        .unwrap()
        .get(&id)
        .map(|c| c.resize_tx.clone());
    if let Some(tx) = tx {
        let _ = tx.try_send((cols as u16, rows as u16));
    }
}

/// 断开指定会话
pub fn disconnect(state: &SshState, id: u32) {
    let Some(conn) = state.inner.conns.lock().unwrap().remove(&id) else {
        return;
    };
    conn.closed.store(true, Ordering::Relaxed);
    conn.abort.abort();
    let Some(h) = conn.handle.lock().unwrap().take() else {
        return;
    };
    state.rt.spawn(async move {
        let _ = h.disconnect(Disconnect::ByApplication, "", "English").await;
    });
}

/// 连接是否存活
pub fn is_connected(state: &SshState, id: u32) -> bool {
    state
        .inner
        .conns
        .lock()
        .unwrap()
        .get(&id)
        .map(|c| !c.closed.load(Ordering::Relaxed))
        .unwrap_or(false)
}

/// 取指定会话的 Handle 槽位克隆（SFTP 等复用同一连接）
pub fn handle_slot(state: &SshState, id: u32) -> Result<HandleSlot, String> {
    let map = state.inner.conns.lock().unwrap();
    let conn = map.get(&id).ok_or("会话不存在或已断开")?;
    if conn.closed.load(Ordering::Relaxed) {
        return Err("连接已断开".into());
    }
    Ok(conn.handle.clone())
}

/// 向指定会话终端写入输入
pub fn send_input(state: &SshState, id: u32, data: Vec<u8>) -> Result<(), String> {
    let map = state.inner.conns.lock().unwrap();
    let conn = map.get(&id).ok_or("会话不存在或已断开")?;
    conn.input_tx
        .try_send(data)
        .map_err(|_| "终端输入队列已满或连接已关闭".into())
}
