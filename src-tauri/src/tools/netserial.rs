//! 串口 ↔ TCP 网络透传：本机串口数据经 TCP 转发给全部客户端，客户端数据写回串口
//!
//! 用途：远程调试下位机 —— 开发机跑本工具连串口，局域网任意机器 `nc host port`
//! 即可双向收发串口数据（裸 TCP 数据版，不含 RFC2217 Telnet 协商）。
//!
//! 架构：串口是同步 IO（serialport crate），用 std 线程 + 0 超时非阻塞读 + 1ms 轮询；
//! TCP 用 tokio。两界通过无界通道衔接：
//! - 串口读线程 → 广播通道（全部 TCP 客户端写任务）+ tool-data rx 事件
//! - TCP 读任务 → std mpsc → 串口写线程 + tool-data tx 事件
//! 停止：flag 置 false，串口线程一个轮询周期（≤1ms）内退出。

use crate::tools::{emit_data, ToolParams};
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc as std_mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc as tk_mpsc;

/// 广播：发送到全部 TCP 客户端写通道，自动清理已断开的
fn fan_send(fans: &Arc<Mutex<Vec<tk_mpsc::UnboundedSender<Vec<u8>>>>>, data: &[u8]) {
    let mut list = fans.lock().unwrap();
    list.retain(|tx| tx.send(data.to_vec()).is_ok());
}

pub async fn run(
    app: tauri::AppHandle,
    p: ToolParams,
    err_slot: Arc<Mutex<Option<String>>>,
    input_slot: Arc<Mutex<Option<tk_mpsc::UnboundedSender<Vec<u8>>>>>,
    flag_slot: Arc<Mutex<Option<Arc<AtomicBool>>>>,
) {
    if let Err(e) = run_inner(app, &p, &input_slot, &flag_slot).await {
        *err_slot.lock().unwrap() = Some(format!("串口透传: {e}"));
    }
}

async fn run_inner(
    app: tauri::AppHandle,
    p: &ToolParams,
    input_slot: &Arc<Mutex<Option<tk_mpsc::UnboundedSender<Vec<u8>>>>>,
    flag_slot: &Arc<Mutex<Option<Arc<AtomicBool>>>>,
) -> Result<(), String> {
    let Some(com) = p.serial_port.clone().filter(|s| !s.is_empty()) else {
        return Err("请选择串口".into());
    };
    let baud = p.baud.unwrap_or(115200);
    let addr = format!("{}:{}", p.bind, p.port);
    let listener = TcpListener::bind(&addr)
        .await
        .map_err(|e| format!("绑定 {addr} 失败: {e}"))?;

    // 打开串口（主读）+ 克隆（专写），与 serial.rs 同款参数：
    // 0 超时非阻塞读 + 1ms 轮询——阻塞读会把克隆句柄的写压住几百毫秒（见 serial.rs 文件头注释）
    let port = serialport::new(&com, baud)
        .timeout(Duration::from_millis(0))
        .open()
        .map_err(|e| format!("打开 {com} 失败: {e}（检查是否被其他程序占用）"))?;
    let wport = port
        .try_clone()
        .map_err(|e| format!("串口克隆失败: {e}"))?;

    let flag = Arc::new(AtomicBool::new(true));
    *flag_slot.lock().unwrap() = Some(flag.clone());

    // 广播通道：串口读线程与 TCP 客户端写任务共用
    let fans: Arc<Mutex<Vec<tk_mpsc::UnboundedSender<Vec<u8>>>>> = Arc::new(Mutex::new(Vec::new()));

    // 串口写通道：TCP 读任务 / 前端直接发送 → std mpsc → 写线程
    let (stx, srx) = std_mpsc::channel::<Vec<u8>>();
    let (front_tx, mut front_rx) = tk_mpsc::unbounded_channel::<Vec<u8>>();
    *input_slot.lock().unwrap() = Some(front_tx);
    let stx2 = stx.clone();
    tokio::spawn(async move {
        while let Some(data) = front_rx.recv().await {
            let _ = stx2.send(data);
        }
    });

    // 串口写线程：写串口 + 回显 tx 事件
    let app2 = app.clone();
    let wflag = flag.clone();
    std::thread::spawn(move || {
        let mut port = wport;
        while wflag.load(Ordering::Relaxed) {
            match srx.recv_timeout(Duration::from_millis(200)) {
                Ok(data) => {
                    // 非阻塞写需轮询补写；不做 flush（flush 要等 TX 排空，低波特率大包会卡住后续发送）
                    if crate::serial::write_all_retry(&mut *port, &data) {
                        emit_data(&app2, "netserial", "tx", &data);
                    }
                }
                Err(std_mpsc::RecvTimeoutError::Timeout) => continue,
                Err(_) => break, // 发送端全部关闭
            }
        }
    });

    // 串口读线程：广播给全部 TCP 客户端 + rx 事件
    let app3 = app.clone();
    let com3 = com.clone();
    let rflag = flag.clone();
    let fans_r = fans.clone();
    std::thread::spawn(move || {
        let mut port = port;
        let mut buf = vec![0u8; 4096];
        while rflag.load(Ordering::Relaxed) {
            match port.read(&mut buf) {
                Ok(0) => std::thread::sleep(Duration::from_millis(1)),
                Ok(n) => {
                    fan_send(&fans_r, &buf[..n]);
                    emit_data(&app3, "netserial", "rx", &buf[..n]);
                }
                Err(e) if e.kind() == std::io::ErrorKind::TimedOut || e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(1));
                }
                Err(_) => {
                    emit_data(&app3, "netserial", "info",
                        format!("串口 {com3} 读取异常，透传已停止\r\n").as_bytes());
                    break;
                }
            }
        }
    });

    emit_data(&app, "netserial", "info",
        format!("串口 {com} @ {baud} ↔ TCP {addr} 透传已启动\r\n").as_bytes());

    // TCP 接入循环
    loop {
        let (sock, peer) = listener.accept().await.map_err(|e| e.to_string())?;
        emit_data(&app, "netserial", "info", format!("TCP 客户端接入: {peer}\r\n").as_bytes());
        tokio::spawn(handle_conn(sock, app.clone(), fans.clone(), stx.clone()));
    }
}

/// 单个 TCP 连接：读 → 串口写通道；写 → 本连接专属通道（消费广播）
async fn handle_conn(
    sock: TcpStream,
    app: tauri::AppHandle,
    fans: Arc<Mutex<Vec<tk_mpsc::UnboundedSender<Vec<u8>>>>>,
    stx: std_mpsc::Sender<Vec<u8>>,
) {
    let (mut rd, mut wr) = sock.into_split();
    let (ctx, mut crx) = tk_mpsc::unbounded_channel::<Vec<u8>>();
    fans.lock().unwrap().push(ctx);
    tokio::spawn(async move {
        while let Some(data) = crx.recv().await {
            if wr.write_all(&data).await.is_err() {
                break;
            }
        }
    });
    let mut buf = vec![0u8; 8192];
    loop {
        match rd.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let data = &buf[..n];
                if stx.send(data.to_vec()).is_err() {
                    emit_data(&app, "netserial", "info", "串口写线程已停止\r\n".as_bytes());
                    break;
                }
                emit_data(&app, "netserial", "tx", data);
            }
        }
    }
}
