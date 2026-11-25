//! TFTP 服务器：手写 UDP 实现（零新依赖），兼容 U-Boot / 交换机固件备份
//!
//! 协议：RFC 1350 基础版（RRQ/WRQ/DATA/ACK/ERROR，octet 模式，512 字节块）。
//! 每次传输使用独立临时 socket（标准端口随机化做法），1s 超时重传，最多 5 次。
//! 路径防穿越；拒绝非 octet 模式。

use crate::tools::ToolParams;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::io::AsyncReadExt;
use tokio::net::UdpSocket;
use tokio::time::{timeout, Duration};

const BLOCK: usize = 512;
const TIMEOUT_MS: u64 = 1000;
const MAX_RETRY: usize = 5;

// opcode
const RRQ: u16 = 1;
const WRQ: u16 = 2;
const DATA: u16 = 3;
const ACK: u16 = 4;
const ERR: u16 = 5;

fn pkt_u16(op: u16, n: u16) -> Vec<u8> {
    vec![(op >> 8) as u8, op as u8, (n >> 8) as u8, n as u8]
}

async fn err_slot_set(err_slot: &Arc<Mutex<Option<String>>>, msg: String) {
    *err_slot.lock().unwrap() = Some(msg);
}

pub async fn run(p: ToolParams, err_slot: Arc<Mutex<Option<String>>>) {
    match run_inner(&p).await {
        Ok(_) => {}
        Err(e) => err_slot_set(&err_slot, format!("TFTP 服务器: {e}")).await,
    }
}

async fn run_inner(p: &ToolParams) -> Result<(), String> {
    let root = PathBuf::from(&p.root);
    if !root.is_dir() {
        return Err(format!("目录不存在: {}", p.root));
    }
    let addr = format!("{}:{}", p.bind, p.port);
    let sock = UdpSocket::bind(&addr)
        .await
        .map_err(|e| format!("绑定 {addr} 失败: {e}"))?;
    let root = Arc::new(root);
    let mut buf = vec![0u8; 1500];
    loop {
        let (n, peer) = sock.recv_from(&mut buf).await.map_err(|e| e.to_string())?;
        if n < 4 { continue; }
        let op = u16::from_be_bytes([buf[0], buf[1]]);
        if op != RRQ && op != WRQ { continue; }
        // 解析 filename 与 mode（NUL 分隔）
        let req = &buf[2..n];
        let Some(fpos) = req.iter().position(|&b| b == 0) else { continue };
        let filename = String::from_utf8_lossy(&req[..fpos]).into_owned();
        let rest = &req[fpos + 1..];
        let Some(mpos) = rest.iter().position(|&b| b == 0) else { continue };
        let mode = String::from_utf8_lossy(&rest[..mpos]).to_ascii_lowercase();
        let root = root.clone();
        let (op, filename, peer) = (op, filename, peer);
        tokio::spawn(async move {
            let _ = session(op, filename, mode, root, peer).await;
        });
    }
}

/// 路径防穿越：解析后必须仍在 root 内
fn safe_path(root: &Path, name: &str) -> Option<PathBuf> {
    if name.contains("..") || name.contains('\\') || name.starts_with('/') {
        return None;
    }
    let p = root.join(name);
    if p.starts_with(root) { Some(p) } else { None }
}

/// 单次传输会话（独立临时 socket，标准 TFTP 做法）
async fn session(op: u16, filename: String, mode: String, root: Arc<PathBuf>, peer: std::net::SocketAddr) -> Result<(), String> {
    if mode != "octet" {
        return send_error(peer, 0, "only octet mode supported").await;
    }
    let Some(path) = safe_path(&root, &filename) else {
        return send_error(peer, 2, "access violation").await;
    };
    // 会话 socket：临时端口
    let sock = UdpSocket::bind("0.0.0.0:0").await.map_err(|e| e.to_string())?;
    sock.connect(peer).await.map_err(|e| e.to_string())?;
    let mut rbuf = vec![0u8; 1500];
    if op == RRQ {
        send_file(&sock, &path, &mut rbuf).await
    } else {
        recv_file(&sock, &path, &mut rbuf).await
    }
}

/// RRQ：读文件分块发送，等待 ACK，超时重传
async fn send_file(sock: &UdpSocket, path: &Path, rbuf: &mut [u8]) -> Result<(), String> {
    let mut f = match tokio::fs::File::open(path).await {
        Ok(f) => f,
        Err(_) => return send_error_sock(sock, 1, "file not found").await,
    };
    let mut block: u16 = 1;
    loop {
        let mut data = vec![0u8; BLOCK];
        let n = match f.read(&mut data).await {
            Ok(n) => n,
            Err(e) => return send_error_sock(sock, 0, &format!("read: {e}")).await,
        };
        data.truncate(n);
        // DATA 包
        let mut pkt = pkt_u16(DATA, block);
        pkt.extend_from_slice(&data);
        // 重传循环
        for _ in 0..MAX_RETRY {
            sock.send(&pkt).await.map_err(|e| e.to_string())?;
            match timeout(Duration::from_millis(TIMEOUT_MS), sock.recv(rbuf)).await {
                Err(_) => continue,               // 超时 → 重发
                Ok(Err(e)) => return Err(e.to_string()),
                Ok(Ok(n)) => {
                    if n >= 4 && u16::from_be_bytes([rbuf[0], rbuf[1]]) == ACK
                        && u16::from_be_bytes([rbuf[2], rbuf[3]]) == block {
                        break;
                    }
                }
            }
        }
        if n < BLOCK { return Ok(()); }   // 末块：完成
        block = block.wrapping_add(1);     // 块号回绕（>32MB 文件）
    }
}

/// WRQ：先 ACK(0)，循环收 DATA 写盘，逐块 ACK
async fn recv_file(sock: &UdpSocket, path: &Path, rbuf: &mut [u8]) -> Result<(), String> {
    let mut f = match tokio::fs::File::create(path).await {
        Ok(f) => f,
        Err(_) => return send_error_sock(sock, 2, "cannot create file").await,
    };
    let mut expect: u16 = 0;
    let mut first = true;
    loop {
        if first {
            // WRQ → ACK(0) 通知客户端开始发数据
            sock.send(&pkt_u16(ACK, 0)).await.map_err(|e| e.to_string())?;
            first = false;
        }
        let n = loop {
            match timeout(Duration::from_millis(TIMEOUT_MS * MAX_RETRY as u64), sock.recv(rbuf)).await {
                Err(_) => return Err("客户端超时".into()),
                Ok(Err(e)) => return Err(e.to_string()),
                Ok(Ok(n)) => break n,
            }
        };
        if n < 4 { continue; }
        let op = u16::from_be_bytes([rbuf[0], rbuf[1]]);
        if op == ERR { return Err(format!("客户端错误: {}", String::from_utf8_lossy(&rbuf[4..n.min(rbuf.len())]))); }
        if op != DATA { continue; }
        let blk = u16::from_be_bytes([rbuf[2], rbuf[3]]);
        if blk == expect.wrapping_add(1) {
            use tokio::io::AsyncWriteExt as _;
            f.write_all(&rbuf[4..n]).await.map_err(|e| e.to_string())?;
            expect = blk;
        }
        // 无论新旧块（重复 DATA 是重传），都 ACK 当前 expect
        sock.send(&pkt_u16(ACK, expect)).await.map_err(|e| e.to_string())?;
        if (n - 4) < BLOCK { return Ok(()); }
    }
}

/// 发 ERROR 包（握手前，从监听 socket 发——RFC 允许）
async fn send_error(peer: std::net::SocketAddr, code: u16, msg: &str) -> Result<(), String> {
    let sock = UdpSocket::bind("0.0.0.0:0").await.map_err(|e| e.to_string())?;
    sock.connect(peer).await.map_err(|e| e.to_string())?;
    send_error_sock(&sock, code, msg).await
}

async fn send_error_sock(sock: &UdpSocket, code: u16, msg: &str) -> Result<(), String> {
    let mut pkt = pkt_u16(ERR, code);
    pkt.extend_from_slice(msg.as_bytes());
    pkt.push(0);
    sock.send(&pkt).await.map(|_| ()).map_err(|e| e.to_string())
}
