// 串口控制台模块：serialport 打开 COM 口（调试 Linux 系统控制台）。
// 复用 SSH 的事件流（ssh-data / ssh-info / ssh-closed）与 id 体系，
// ssh_send / ssh_disconnect / ssh_connected 在 main.rs 按 id 自动分派到本模块。
//
// 线程模型：
//   读线程 —— 独占串口本体，非阻塞读（0 超时）+ 1ms 轮询 → emit_data；停止标志或错误 → 收尾
//   写线程 —— 持有串口 clone，tx（终端输入）→ write_all_retry；tx 丢弃后退出并释放 clone
//   close —— 置停止标志：读线程下一轮轮询（≤1ms）即退出并释放本体句柄；写线程随注册表
//           移除（tx 丢弃）退出释放 clone → Windows 下两处句柄都释放，COM 口才真正关闭
//
// 为什么不用阻塞读（曾经 .timeout(100ms)）：
//   Windows 串口驱动下，读线程以阻塞超时挂在 ReadFile 时，另一线程对克隆句柄的 WriteFile
//   会被压在 pending 读后面，实测（CH340 @115200）单次 8~12 字节写入阻塞 150~1000ms，
//   按键/命令输入肉眼可见地卡。改为 0 超时非阻塞读 + 1ms 轮询后写入+回显仅 1~10ms，
//   CPU 开销可忽略（空闲每秒约 1000 次空读）。

use std::collections::HashMap;
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

// ---------------------------------------------------------------- 参数与注册表

#[derive(Clone)]
pub struct SerialParams {
    pub port: String,      // 如 "COM3"
    pub baud: u32,         // 如 115200
    pub data_bits: u8,     // 7 / 8
    pub parity: String,    // none / odd / even
    pub stop_bits: u8,     // 1 / 2
    pub flow: String,      // none / rtscts / xonxoff
}

struct SerialSession {
    /// 终端输入通道；Sender 被丢弃（会话移除）后写线程自然退出
    tx: Sender<Vec<u8>>,
    /// 停止标志：读线程每轮检查，置位后退出并释放串口
    stop: Arc<AtomicBool>,
}

static SERIALS: OnceLock<Mutex<HashMap<u32, SerialSession>>> = OnceLock::new();

fn registry() -> &'static Mutex<HashMap<u32, SerialSession>> {
    SERIALS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn is_serial(id: u32) -> bool {
    registry().lock().unwrap().contains_key(&id)
}

/// 向串口写入终端输入
pub fn write(id: u32, data: Vec<u8>) -> Result<(), String> {
    let map = registry().lock().unwrap();
    let s = map.get(&id).ok_or("串口会话不存在或已关闭")?;
    s.tx.send(data).map_err(|_| "串口会话已关闭".into())
}

/// 关闭串口会话：置停止标志 + 移除注册表（tx 丢弃 → 写线程退出）
pub fn close(id: u32) {
    if let Some(s) = registry().lock().unwrap().remove(&id) {
        s.stop.store(true, Ordering::Relaxed);
    }
}

// ---------------------------------------------------------------- 端口列表

#[derive(Clone, serde::Serialize)]
pub struct SerialPortInfo {
    pub name: String, // "COM3"
    pub desc: String, // "USB 串行端口" 等
}

/// 枚举系统可用串口
pub fn list() -> Vec<SerialPortInfo> {
    match serialport::available_ports() {
        Ok(ps) => ps
            .into_iter()
            .filter_map(|p| {
                let name = p.port_name;   // serialport 4.10 为 String（无名的虚拟端口跳过）
                if name.is_empty() {
                    return None;
                }
                let desc = match p.port_type {
                    serialport::SerialPortType::UsbPort(info) => {
                        let mfr = info.manufacturer.clone().unwrap_or_default();
                        let prod = info.product.clone().unwrap_or_default();
                        if !prod.is_empty() { prod } else if !mfr.is_empty() { mfr } else { "USB 串口".into() }
                    }
                    serialport::SerialPortType::BluetoothPort => "蓝牙串口".into(),
                    serialport::SerialPortType::PciPort => "PCI 串口".into(),
                    _ => "串口".into(),
                };
                Some(SerialPortInfo { name, desc })
            })
            .collect(),
        Err(_) => Vec::new(),
    }
}

// ---------------------------------------------------------------- 打开

pub fn start(app: AppHandle, p: SerialParams) -> Result<u32, String> {
    super::ssh::emit_info(&app, None, "info", format!("正在打开串口 {} @ {} …", p.port, p.baud));

    let id = super::ssh::alloc_id();
    let data_bits = match p.data_bits {
        7 => serialport::DataBits::Seven,
        _ => serialport::DataBits::Eight,
    };
    let parity = match p.parity.as_str() {
        "odd" => serialport::Parity::Odd,
        "even" => serialport::Parity::Even,
        _ => serialport::Parity::None,
    };
    let stop_bits = match p.stop_bits {
        2 => serialport::StopBits::Two,
        _ => serialport::StopBits::One,
    };
    let flow = match p.flow.as_str() {
        "rtscts" => serialport::FlowControl::Hardware,
        "xonxoff" => serialport::FlowControl::Software,
        _ => serialport::FlowControl::None,
    };

    let mut port = serialport::new(&p.port, p.baud)
        .data_bits(data_bits)
        .parity(parity)
        .stop_bits(stop_bits)
        .flow_control(flow)
        .timeout(Duration::from_millis(0))   // 0 超时 = 非阻塞读/写，避免阻塞读把写死锁在后（见文件头注释）
        .open()
        .map_err(|e| format!("打开 {} 失败: {}（检查是否被其他程序占用）", p.port, e))?;

    super::ssh::emit_info(&app, Some(id), "ok", format!("串口 {} @ {} {}{}{} 已连接", p.port, p.baud, p.data_bits, parity_short(&p.parity), p.stop_bits));

    let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
    let stop = Arc::new(AtomicBool::new(false));

    // 写线程：串口 clone；tx 丢弃后 recv 失败线程退出并释放 clone
    let mut wport = port
        .try_clone()
        .map_err(|e| format!("串口克隆失败: {e}"))?;
    std::thread::spawn(move || {
        for data in rx {
            if !write_all_retry(&mut *wport, &data) {
                break;
            }
        }
        // wport 在此 drop → 释放写端句柄
    });

    // 注册表先入（is_serial/write/close 立即可用）
    registry().lock().unwrap().insert(
        id,
        SerialSession {
            tx,
            stop: stop.clone(),
        },
    );

    // 读线程：独占串口本体；停止标志或读错误 → 收尾并广播 ssh-closed
    let app_read = app.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            if stop.load(Ordering::Relaxed) {
                break;
            }
            match port.read(&mut buf) {
                Ok(0) => std::thread::sleep(Duration::from_millis(1)),   // 非阻塞无数据：让出 CPU 1ms
                Ok(n) => super::ssh::emit_data(&app_read, id, &buf[..n]), // 连续有数据不 sleep，直接再读
                Err(e) => {
                    // 0 超时下无数据表现为 TimedOut/WouldBlock，轮询等待；其他错误（拔线/被抢占）退出
                    let k = e.kind();
                    if k == std::io::ErrorKind::TimedOut || k == std::io::ErrorKind::WouldBlock {
                        std::thread::sleep(Duration::from_millis(1));
                    } else {
                        break;
                    }
                }
            }
        }
        // port 在此 drop → 释放读端句柄（配合写端 clone 释放，COM 口真正关闭）
        registry().lock().unwrap().remove(&id);
        let _ = app_read.emit("ssh-closed", super::ssh::ClosedEvent { id });
    });

    Ok(id)
}

fn parity_short(p: &str) -> &'static str {
    match p {
        "odd" => "O",
        "even" => "E",
        _ => "N",
    }
}

/// 把一段数据完整写入串口。0 超时（非阻塞写）下 TX 缓冲满时 WriteFile 可能只写一部分
/// 甚至返回 0 字节，这里 1ms 轮询重试直到写完；约 5 秒毫无进展视为端口异常返回 false。
/// 供串口控制台写线程与「串口网络透传」共用。
pub fn write_all_retry(port: &mut dyn serialport::SerialPort, data: &[u8]) -> bool {
    let mut off = 0usize;
    let mut stall = 0u32;
    while off < data.len() {
        match port.write(&data[off..]) {
            Ok(0) => {
                stall += 1;
                if stall > 5000 { return false; }
                std::thread::sleep(Duration::from_millis(1));
            }
            Ok(n) => {
                off += n;
                stall = 0;
            }
            Err(e)
                if e.kind() == std::io::ErrorKind::TimedOut
                    || e.kind() == std::io::ErrorKind::WouldBlock =>
            {
                stall += 1;
                if stall > 5000 { return false; }
                std::thread::sleep(Duration::from_millis(1));
            }
            Err(_) => return false,
        }
    }
    true
}
