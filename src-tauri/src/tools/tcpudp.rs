//! TCP/UDP 调试助手：经典网络调试工具
//!
//! 三种模式：
//! - tcp-server：监听 bind:port，支持多客户端接入，前端发送的数据广播给全部客户端
//! - tcp-client：主动连接 remote（host:port）
//! - udp：绑定 bind:port 收包；发送默认发往 remote，未配置则回复最后一个对端
//!
//! 收发数据统一经 `tool-data` 事件（base64）推给前端；前端经 `tool_send` 命令
//! 写入发送通道。tx = 前端发出，rx = 从网络收到。

use crate::tools::{emit_data, ToolParams};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio::sync::mpsc;

pub async fn run(
    app: tauri::AppHandle,
    p: ToolParams,
    err_slot: Arc<Mutex<Option<String>>>,
    input_slot: Arc<Mutex<Option<mpsc::UnboundedSender<Vec<u8>>>>>,
) {
    if let Err(e) = run_inner(app, &p, &input_slot).await {
        *err_slot.lock().unwrap() = Some(format!("TCP/UDP 调试助手: {e}"));
    }
}

async fn run_inner(
    app: tauri::AppHandle,
    p: &ToolParams,
    input_slot: &Arc<Mutex<Option<mpsc::UnboundedSender<Vec<u8>>>>>,
) -> Result<(), String> {
    let mode = p.mode.as_deref().unwrap_or("tcp-server");
    match mode {
        "tcp-server" => tcp_server(app, p, input_slot).await,
        "tcp-client" => tcp_client(app, p, input_slot).await,
        "udp" => udp(app, p, input_slot).await,
        _ => Err(format!("未知模式: {mode}")),
    }
}

// ---------------------------------------------------------------- 公共

/// 对端写通道集合：fan_send 广播时自动清理已断开的通道
type Fans = Arc<Mutex<Vec<mpsc::UnboundedSender<Vec<u8>>>>>;

fn fan_send(fans: &Fans, data: &[u8]) {
    let mut list = fans.lock().unwrap();
    list.retain(|tx| tx.send(data.to_vec()).is_ok());
}

/// 前端数据消费循环：广播到所有对端 + 回显 tx 事件
async fn input_loop(mut rx: mpsc::UnboundedReceiver<Vec<u8>>, fans: Fans, app: tauri::AppHandle) {
    while let Some(data) = rx.recv().await {
        fan_send(&fans, &data);
        emit_data(&app, "tcpudp", "tx", &data);
    }
}

fn info(app: &tauri::AppHandle, msg: &str) {
    emit_data(app, "tcpudp", "info", format!("{msg}\r\n").as_bytes());
}

// ---------------------------------------------------------------- TCP 服务端

async fn tcp_server(
    app: tauri::AppHandle,
    p: &ToolParams,
    input_slot: &Arc<Mutex<Option<mpsc::UnboundedSender<Vec<u8>>>>>,
) -> Result<(), String> {
    let addr = format!("{}:{}", p.bind, p.port);
    let listener = TcpListener::bind(&addr)
        .await
        .map_err(|e| format!("绑定 {addr} 失败: {e}"))?;
    let fans: Fans = Arc::new(Mutex::new(Vec::new()));
    let (input_tx, input_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    *input_slot.lock().unwrap() = Some(input_tx);
    tokio::spawn(input_loop(input_rx, fans.clone(), app.clone()));
    info(&app, &format!("TCP 服务端已监听 {addr}，等待客户端接入…"));
    loop {
        let (sock, peer) = listener.accept().await.map_err(|e| e.to_string())?;
        info(&app, &format!("客户端接入: {peer}"));
        tokio::spawn(handle_tcp_conn(sock, peer.to_string(), app.clone(), fans.clone()));
    }
}

/// 单个 TCP 连接：读循环 → rx 事件；写循环消费本连接专属通道
async fn handle_tcp_conn(sock: TcpStream, peer: String, app: tauri::AppHandle, fans: Fans) {
    let (mut rd, mut wr) = sock.into_split();
    let (ctx, mut crx) = mpsc::unbounded_channel::<Vec<u8>>();
    fans.lock().unwrap().push(ctx);
    // 写任务：通道关闭（连接断开/fan_send 清理）后自然退出
    tokio::spawn(async move {
        while let Some(data) = crx.recv().await {
            if wr.write_all(&data).await.is_err() {
                break;
            }
            let _ = wr.flush().await;
        }
    });
    // 读任务
    let mut buf = vec![0u8; 8192];
    loop {
        match rd.read(&mut buf).await {
            Ok(0) | Err(_) => {
                info(&app, &format!("客户端断开: {peer}"));
                break;
            }
            Ok(n) => emit_data(&app, "tcpudp", "rx", &buf[..n]),
        }
    }
}

// ---------------------------------------------------------------- TCP 客户端

async fn tcp_client(
    app: tauri::AppHandle,
    p: &ToolParams,
    input_slot: &Arc<Mutex<Option<mpsc::UnboundedSender<Vec<u8>>>>>,
) -> Result<(), String> {
    let remote = p.remote.clone().unwrap_or_default();
    if remote.is_empty() {
        return Err("客户端模式需要填写目标地址（host:port）".into());
    }
    let sock = TcpStream::connect(&remote)
        .await
        .map_err(|e| format!("连接 {remote} 失败: {e}"))?;
    let peer = sock.peer_addr().map(|a| a.to_string()).unwrap_or_else(|_| remote.clone());
    let fans: Fans = Arc::new(Mutex::new(Vec::new()));
    let (input_tx, input_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    *input_slot.lock().unwrap() = Some(input_tx);
    tokio::spawn(input_loop(input_rx, fans.clone(), app.clone()));
    info(&app, &format!("已连接 {peer}"));
    handle_tcp_conn(sock, peer, app, fans).await;
    Ok(())
}

// ---------------------------------------------------------------- UDP

async fn udp(
    app: tauri::AppHandle,
    p: &ToolParams,
    input_slot: &Arc<Mutex<Option<mpsc::UnboundedSender<Vec<u8>>>>>,
) -> Result<(), String> {
    let addr = format!("{}:{}", p.bind, p.port);
    let sock = Arc::new(
        UdpSocket::bind(&addr)
            .await
            .map_err(|e| format!("绑定 {addr} 失败: {e}"))?,
    );
    let default_target = p.remote.clone().unwrap_or_default();
    let (input_tx, mut input_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    *input_slot.lock().unwrap() = Some(input_tx);
    info(&app, &format!("UDP 已绑定 {addr}"));

    // 共享"最后对端"槽：收包循环更新，发送任务兜底使用
    let last_peer: Arc<Mutex<Option<std::net::SocketAddr>>> = Arc::new(Mutex::new(None));

    // 发送任务：优先 default_target，否则最后对端
    let sock2 = sock.clone();
    let app2 = app.clone();
    let lp2 = last_peer.clone();
    let dt2 = default_target.clone();
    tokio::spawn(async move {
        while let Some(data) = input_rx.recv().await {
            let target: Option<std::net::SocketAddr> = if !dt2.is_empty() {
                // 先按 SocketAddr 解析，失败再按 host:port 走 DNS
                dt2.parse().ok().or_else(|| {
                    dt2.rsplit_once(':').and_then(|(h, pt)| {
                        let port: u16 = pt.parse().ok()?;
                        std::net::ToSocketAddrs::to_socket_addrs(&(h, port))
                            .ok()?
                            .next()
                    })
                })
            } else {
                *lp2.lock().unwrap()
            };
            let Some(t) = target else {
                info(&app2, "无发送目标（未配置目标地址且尚未收到对端数据）");
                continue;
            };
            match sock2.send_to(&data, t).await {
                Ok(_) => emit_data(&app2, "tcpudp", "tx", &data),
                Err(e) => info(&app2, &format!("发送失败: {e}")),
            }
        }
    });

    // 收包循环
    let mut buf = vec![0u8; 65535];
    loop {
        match sock.recv_from(&mut buf).await {
            Ok((n, peer)) => {
                if default_target.is_empty() {
                    *last_peer.lock().unwrap() = Some(peer);
                }
                emit_data(&app, "tcpudp", "rx", &buf[..n]);
            }
            Err(e) => info(&app, &format!("接收失败: {e}")),
        }
    }
}
