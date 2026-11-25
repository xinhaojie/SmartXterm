//! 工具管理器：局域网文件服务（HTTP/FTP/TFTP）的统一启停与状态
//!
//! 每个工具跑在独立 tokio 任务上，stop 直接 abort（Tauri 退出时任务随 runtime 终止）。
//! 启动后短暂探测：绑定失败（端口占用/无权限）立即把错误返回给前端，不留僵尸条目。

pub mod ftp_server;
pub mod http_server;
pub mod modbus;
pub mod netserial;
pub mod tcpudp;
pub mod tftp_server;

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// 工具启动参数（前端 camelCase 传参）
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolParams {
    pub root: String,             // 服务根目录
    pub bind: String,             // 绑定 IP："0.0.0.0" 或具体网卡 IP
    pub port: u16,
    pub allow_upload: bool,       // HTTP：允许网页上传
    pub username: Option<String>, // 可选认证（HTTP Basic / FTP 账密）
    pub password: Option<String>,
    pub passive_start: Option<u16>, // FTP 被动端口范围
    pub passive_end: Option<u16>,
    #[allow(dead_code)] // 前端据此决定是否请求 tool_qr；后端仅透传保存
    pub qr: bool,                 // HTTP：前端要二维码（后端 tool_qr 命令配合）
    // ---- TCP/UDP 调试助手 ----
    pub mode: Option<String>,   // "tcp-server" / "tcp-client" / "udp"
    pub remote: Option<String>, // 客户端目标地址 host:port / UDP 默认发送目标
    // ---- 串口网络透传 ----
    pub serial_port: Option<String>, // 串口名（COM3 等）
    pub baud: Option<u32>,           // 波特率
    // ---- Modbus 协议调试 ----
    pub slave: Option<u8>,           // 从站地址 / Unit ID
    pub regs: Option<String>,        // 模拟寄存器初值 "r0=100,c1=1,3=7"
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ToolStatus {
    pub kind: String,
    pub running: bool,
    pub addr: String,
    pub started: u64,           // Unix 秒
    pub error: Option<String>,  // 上次异常退出原因（如端口被占用）
}

struct RunningTool {
    task: tokio::task::JoinHandle<()>,
    addr: String,
    started: u64,
    last_error: Arc<Mutex<Option<String>>>,
    /// 网络调试类工具（tcpudp/netserial）：前端 → 网络的数据发送通道
    input_tx: Option<tokio::sync::mpsc::UnboundedSender<Vec<u8>>>,
    /// 依赖阻塞线程的工具（netserial）：停止开关，置 false 后线程 100ms 内退出
    flag: Option<Arc<AtomicBool>>,
}

#[derive(Default)]
pub struct ToolManager {
    running: Mutex<HashMap<String, RunningTool>>,
}

impl ToolManager {
    /// 清理已自然结束（通常是绑定失败）的任务，返回其遗留错误
    fn reap(&self) {
        let mut map = self.running.lock().unwrap();
        map.retain(|_, rt| !rt.task.is_finished());
    }
}

/// 统一启动入口：按 kind 分派到各服务实现
pub async fn start_tool(
    mgr: &ToolManager,
    app: &tauri::AppHandle,
    kind: &str,
    p: ToolParams,
) -> Result<ToolStatus, String> {
    mgr.reap();
    {
        let map = mgr.running.lock().unwrap();
        if let Some(rt) = map.get(kind) {
            return Ok(ToolStatus {
                kind: kind.into(),
                running: true,
                addr: rt.addr.clone(),
                started: rt.started,
                error: None,
            });
        }
    }
    let err_slot: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    // 网络调试类工具在 run 里创建发送通道并回填到此槽位
    let input_slot: Arc<Mutex<Option<tokio::sync::mpsc::UnboundedSender<Vec<u8>>>>> =
        Arc::new(Mutex::new(None));
    // 依赖阻塞线程的工具把停止开关回填到此槽位
    let flag_slot: Arc<Mutex<Option<Arc<AtomicBool>>>> = Arc::new(Mutex::new(None));
    let addr = format!("{}:{}", p.bind, p.port);
    let task = match kind {
        "http" => tokio::spawn(http_server::run(p, err_slot.clone())),
        "ftp" => tokio::spawn(ftp_server::run(p, err_slot.clone())),
        "tftp" => tokio::spawn(tftp_server::run(p, err_slot.clone())),
        "tcpudp" => tokio::spawn(tcpudp::run(app.clone(), p, err_slot.clone(), input_slot.clone())),
        "netserial" => tokio::spawn(netserial::run(
            app.clone(), p, err_slot.clone(), input_slot.clone(), flag_slot.clone(),
        )),
        "modbus-tcp-server" => tokio::spawn(modbus::run_tcp_server(app.clone(), p, err_slot.clone())),
        "modbus-rtu-slave" => tokio::spawn(modbus::run_rtu_slave(
            app.clone(), p, err_slot.clone(), flag_slot.clone(),
        )),
        _ => return Err(format!("未知工具类型: {kind}")),
    };
    // 留出绑定时间：多数启动失败（端口占用/无权限）在此即可发现并反馈
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    if task.is_finished() {
        let msg = err_slot.lock().unwrap().take().unwrap_or_else(|| "启动失败".into());
        return Err(msg);
    }
    let started = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs();
    let input_tx = input_slot.lock().unwrap().take();
    let flag = flag_slot.lock().unwrap().take();
    mgr.running.lock().unwrap().insert(kind.to_string(), RunningTool {
        task,
        addr: addr.clone(),
        started,
        last_error: err_slot,
        input_tx,
        flag,
    });
    Ok(ToolStatus { kind: kind.into(), running: true, addr, started, error: None })
}

/// 停止工具（不存在视为成功）
pub fn stop_tool(mgr: &ToolManager, kind: &str) {
    if let Some(rt) = mgr.running.lock().unwrap().remove(kind) {
        if let Some(f) = &rt.flag {
            f.store(false, Ordering::Relaxed);
        }
        rt.task.abort();
    }
}

/// 全部停止（程序退出前调用；tokio runtime 结束本身也会终止任务）
#[allow(dead_code)]
pub fn stop_all(mgr: &ToolManager) {
    for (_, rt) in mgr.running.lock().unwrap().drain() {
        if let Some(f) = &rt.flag {
            f.store(false, Ordering::Relaxed);
        }
        rt.task.abort();
    }
}

/// 收发数据事件：base64 推给前端（dir = rx 收到 / tx 发出 / info 提示）
pub fn emit_data(app: &tauri::AppHandle, kind: &str, dir: &str, data: &[u8]) {
    use base64::Engine;
    use tauri::Emitter;
    let _ = app.emit(
        "tool-data",
        serde_json::json!({
            "kind": kind,
            "dir": dir,
            "data": base64::engine::general_purpose::STANDARD.encode(data),
        }),
    );
}

#[tauri::command]
pub async fn tool_start(
    state: tauri::State<'_, ToolManager>,
    app: tauri::AppHandle,
    kind: String,
    params: ToolParams,
) -> Result<ToolStatus, String> {
    start_tool(&state, &app, &kind, params).await
}

#[tauri::command]
pub fn tool_stop(state: tauri::State<ToolManager>, kind: String) {
    stop_tool(&state, &kind);
}

/// 前端 → 网络 发送数据（HEX 文本或 UTF-8 文本；newline 时追加 CRLF）
#[tauri::command]
pub async fn tool_send(
    state: tauri::State<'_, ToolManager>,
    kind: String,
    data: String,
    hex: bool,
    newline: bool,
) -> Result<(), String> {
    let tx = {
        let map = state.running.lock().unwrap();
        map.get(&kind).and_then(|rt| rt.input_tx.clone())
    };
    let Some(tx) = tx else { return Err("工具未运行".into()) };
    let mut bytes = if hex {
        let s: String = data.chars().filter(|c| !c.is_whitespace()).collect();
        if s.len() % 2 != 0 {
            return Err("HEX 数据长度必须为偶数".into());
        }
        let mut v = Vec::with_capacity(s.len() / 2);
        for i in (0..s.len()).step_by(2) {
            v.push(u8::from_str_radix(&s[i..i + 2], 16).map_err(|e| format!("HEX 解析失败: {e}"))?);
        }
        v
    } else {
        data.into_bytes()
    };
    if newline {
        bytes.extend_from_slice(b"\r\n");
    }
    tx.send(bytes).map_err(|_| "通道已关闭（工具可能已停止）".to_string())
}

#[tauri::command]
pub fn tool_status(state: tauri::State<ToolManager>) -> Vec<ToolStatus> {
    state.reap();
    let map = state.running.lock().unwrap();
    map.iter().map(|(kind, rt)| ToolStatus {
        kind: kind.clone(),
        running: true,
        addr: rt.addr.clone(),
        started: rt.started,
        error: rt.last_error.lock().unwrap().clone(),
    }).collect()
}

// ---------------------------------------------------------------- 网卡 IP 枚举

#[derive(Serialize)]
pub struct IfInfo {
    pub name: String,
    pub ip: String,
    pub loopback: bool,
}

/// 枚举本机全部网卡 IP（多网卡 / 单网卡多 IP 场景，供工具绑定下拉）
#[tauri::command]
pub fn net_interfaces() -> Vec<IfInfo> {
    match if_addrs::get_if_addrs() {
        Ok(list) => {
            let mut out: Vec<IfInfo> = list.into_iter()
                .filter_map(|i| {
                    let ip = i.ip();
                    match ip {
                        std::net::IpAddr::V4(v4) => Some(IfInfo {
                            name: i.name,
                            ip: v4.to_string(),
                            loopback: v4.is_loopback(),
                        }),
                        _ => None, // IPv6 暂不进下拉
                    }
                })
                .collect();
            out.sort_by(|a, b| (a.loopback, a.ip.clone()).cmp(&(b.loopback, b.ip.clone())));
            out
        }
        Err(_) => Vec::new(),
    }
}

// ---------------------------------------------------------------- 二维码

/// 文本 → 二维码 SVG 字符串（HTTP 服务器地址展示用）
#[tauri::command]
pub fn tool_qr(text: String) -> Result<String, String> {
    use qrcodegen::{QrCode, QrCodeEcc};
    let qr = QrCode::encode_text(&text, QrCodeEcc::Medium)
        .map_err(|e| format!("二维码生成失败: {e:?}"))?;
    let border = 2;
    let size = qr.size() + border * 2;
    let mut path = String::new();
    for y in 0..qr.size() {
        for x in 0..qr.size() {
            if qr.get_module(x, y) {
                path.push_str(&format!("M{} {}h1v1h-1z", x + border, y + border));
            }
        }
    }
    Ok(format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {size} {size}\" width=\"160\" height=\"160\" shape-rendering=\"crispEdges\">\
         <rect width=\"{size}\" height=\"{size}\" fill=\"#ffffff\"/>\
         <path fill=\"#000000\" d=\"{path}\"/></svg>"
    ))
}
