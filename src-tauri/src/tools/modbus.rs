//! Modbus 协议调试（RTU / TCP 主站 + 从站/服务器模拟器）与 CRC 计算工具
//!
//! 协议编解码为手写实现（帧结构 + CRC16 很简单，不引第三方 modbus 库）：
//! - RTU：ADU = 从站地址(1) + PDU + CRC16（低字节在前）
//! - TCP：MBAP 头(7) + PDU，MBAP = 事务号(2) + 协议号0(2) + 长度(2) + UnitID(1)
//! - 功能码：01/02 读位、03/04 读寄存器、05/06 写单个、0F/10 写多个
//!
//! 模拟器：Modbus TCP 服务器 / Modbus RTU 从站，共享 RegTable（线圈 + 保持寄存器各
//! 65536 点），初值可由前端配置（"r0=100,c1=1" 格式），运行中可用命令在线改写。
//! 从站对任意 UnitID / 从站地址都应答（调试用途）。

use crate::tools::{emit_data, ToolParams};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

// ---------------------------------------------------------------- CRC

/// Modbus CRC16（poly 0xA001 反射，初值 FFFF）
pub fn crc16(data: &[u8]) -> u16 {
    let mut crc: u16 = 0xFFFF;
    for &b in data {
        crc ^= b as u16;
        for _ in 0..8 {
            crc = if crc & 1 != 0 { (crc >> 1) ^ 0xA001 } else { crc >> 1 };
        }
    }
    crc
}

/// CRC16 正向移位（CCITT 系：poly 移位前先异或到高位）
fn crc16_normal(data: &[u8], poly: u16, init: u16) -> u16 {
    let mut crc = init;
    for &b in data {
        crc ^= (b as u16) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 { (crc << 1) ^ poly } else { crc << 1 };
        }
    }
    crc
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 { (crc >> 1) ^ 0xEDB8_8320 } else { crc >> 1 };
        }
    }
    !crc
}

fn hex_str(data: &[u8]) -> String {
    data.iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(" ")
}

// ---------------------------------------------------------------- PDU 编解码

/// 构造请求 PDU（功能码 + 数据；RTU 加地址与 CRC，TCP 加 MBAP）
/// 写多线圈/多寄存器时数量取 values.len()，func 5/6 忽略 qty
fn build_pdu(func: u8, addr: u16, qty: u16, values: &[u16]) -> Result<Vec<u8>, String> {
    let mut pdu = vec![func, (addr >> 8) as u8, addr as u8];
    match func {
        1..=4 => {
            let max = if func <= 2 { 2000 } else { 125 };
            if qty == 0 || qty > max {
                return Err(format!("读数量应为 1..={max}"));
            }
            pdu.extend_from_slice(&qty.to_be_bytes());
        }
        5 => {
            // 线圈：0 = OFF，非 0 = ON（帧上为 0xFF00）
            let raw: u16 = if values.first().copied().unwrap_or(0) == 0 { 0x0000 } else { 0xFF00 };
            pdu.extend_from_slice(&raw.to_be_bytes());
        }
        6 => {
            let v = values.first().ok_or("写单寄存器需要 1 个值")?;
            pdu.extend_from_slice(&v.to_be_bytes());
        }
        15 | 16 => {
            let n = values.len();
            let max = if func == 15 { 1968 } else { 123 };
            if n == 0 || n > max {
                return Err(format!("写入数量应为 1..={max}"));
            }
            pdu.extend_from_slice(&(n as u16).to_be_bytes());
            if func == 15 {
                let bc = (n + 7) / 8;
                pdu.push(bc as u8);
                let mut bytes = vec![0u8; bc];
                for (i, v) in values.iter().enumerate() {
                    if *v != 0 {
                        bytes[i / 8] |= 1 << (i % 8);
                    }
                }
                pdu.extend_from_slice(&bytes);
            } else {
                pdu.push((n * 2) as u8);
                for v in values {
                    pdu.extend_from_slice(&v.to_be_bytes());
                }
            }
        }
        _ => return Err(format!("不支持的功能码: {func}（支持 01/02/03/04/05/06/0F/10）")),
    }
    Ok(pdu)
}

/// 解析响应 PDU → (数据值, 异常码)。expect_qty：读线圈/离散输入时截掉末字节填充位
fn parse_pdu(pdu: &[u8], expect_qty: Option<usize>) -> Result<(Vec<u16>, Option<u8>), String> {
    let Some(&func) = pdu.first() else {
        return Err("响应 PDU 为空".into());
    };
    if func & 0x80 != 0 {
        return Ok((Vec::new(), Some(pdu.get(1).copied().unwrap_or(0))));
    }
    match func {
        1..=4 => {
            if pdu.len() < 2 {
                return Err("响应数据长度不符".into());
            }
            let bc = pdu[1] as usize;
            if pdu.len() < 2 + bc {
                return Err("响应数据长度不符".into());
            }
            let data = &pdu[2..2 + bc];
            let mut vals: Vec<u16> = if func <= 2 {
                // 位数据：低位在前
                (0..data.len() * 8)
                    .map(|i| ((data[i / 8] >> (i % 8)) & 1) as u16)
                    .collect()
            } else {
                data.chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect()
            };
            if let Some(q) = expect_qty {
                vals.truncate(q);
            }
            Ok((vals, None))
        }
        5 | 6 => {
            // 写单个：应答回显 地址(2) + 值(2)
            if pdu.len() < 5 {
                return Err("响应数据长度不符".into());
            }
            Ok((vec![
                u16::from_be_bytes([pdu[1], pdu[2]]),
                u16::from_be_bytes([pdu[3], pdu[4]]),
            ], None))
        }
        15 | 16 => {
            // 写多个：应答回显 地址(2) + 数量(2)
            if pdu.len() < 5 {
                return Err("响应数据长度不符".into());
            }
            Ok((vec![
                u16::from_be_bytes([pdu[1], pdu[2]]),
                u16::from_be_bytes([pdu[3], pdu[4]]),
            ], None))
        }
        _ => Err(format!("未知功能码: {func:#04x}")),
    }
}

#[derive(Serialize)]
pub struct ModbusResp {
    pub raw: String,            // 完整 ADU（含 MBAP 或地址+CRC）hex
    pub ok: bool,
    pub error: Option<String>,  // 传输/解析错误（超时等）
    pub exception: Option<u8>,  // 从站异常码
    pub values: Vec<u16>,
}

impl ModbusResp {
    fn fail(raw: String, err: &str) -> Self {
        ModbusResp { raw, ok: false, error: Some(err.into()), exception: None, values: Vec::new() }
    }
    fn good(raw: String, values: Vec<u16>, exception: Option<u8>) -> Self {
        ModbusResp { raw, ok: exception.is_none(), error: None, exception, values }
    }
}

// ---------------------------------------------------------------- RTU 主站（一次性请求）

/// RTU 响应帧长度：[地址, 功能码, 字节数, ...]；写操作应答固定 8 字节；异常 5 字节
fn resp_len(buf: &[u8]) -> Option<usize> {
    if buf.len() < 2 {
        return None;
    }
    if buf[1] & 0x80 != 0 {
        return Some(5);
    }
    match buf[1] {
        1..=4 => buf.get(2).map(|bc| *bc as usize + 5),
        5 | 6 | 15 | 16 => Some(8),
        _ => None,
    }
}

fn parse_rtu_resp(frame: &[u8], slave: u8, expect_qty: Option<usize>) -> ModbusResp {
    let raw = hex_str(frame);
    if frame.len() < 4 {
        return ModbusResp::fail(raw, "响应帧过短");
    }
    let expect = crc16(&frame[..frame.len() - 2]);
    let got = u16::from_le_bytes([frame[frame.len() - 2], frame[frame.len() - 1]]);
    if expect != got {
        return ModbusResp::fail(raw, "CRC 校验失败");
    }
    if frame[0] != slave {
        return ModbusResp::fail(raw, &format!("从站地址不匹配（期望 {slave}，收到 {}）", frame[0]));
    }
    match parse_pdu(&frame[1..frame.len() - 2], expect_qty) {
        Ok((values, ex)) => ModbusResp::good(raw, values, ex),
        Err(e) => ModbusResp::fail(raw, &e),
    }
}

fn rtu_master_once(
    port: String, baud: u32, slave: u8, func: u8, addr: u16, qty: u16,
    values: Vec<u16>, timeout_ms: u64,
) -> Result<ModbusResp, String> {
    let pdu = build_pdu(func, addr, qty, &values)?;
    let mut adu = vec![slave];
    adu.extend_from_slice(&pdu);
    let crc = crc16(&adu);
    adu.push(crc as u8);
    adu.push((crc >> 8) as u8);

    let mut sp = serialport::new(&port, baud)
        .timeout(Duration::from_millis(50))
        .open()
        .map_err(|e| format!("打开 {port} 失败: {e}（检查是否被占用）"))?;
    sp.write_all(&adu).map_err(|e| format!("发送失败: {e}"))?;
    let _ = sp.flush();

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut buf = Vec::new();
    let mut tmp = [0u8; 512];
    loop {
        if Instant::now() >= deadline {
            return Ok(ModbusResp::fail(hex_str(&adu), "响应超时（从站无应答）"));
        }
        if let Ok(n) = sp.read(&mut tmp) {
            if n > 0 {
                buf.extend_from_slice(&tmp[..n]);
            }
        }
        if let Some(l) = resp_len(&buf) {
            if buf.len() >= l {
                let expect = if func <= 2 { Some(qty as usize) } else { None };
                return Ok(parse_rtu_resp(&buf[..l], slave, expect));
            }
        }
        if buf.len() > 512 {
            return Ok(ModbusResp::fail(hex_str(&adu), "响应帧异常过长"));
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[tauri::command]
pub async fn modbus_rtu_request(
    port: String, baud: u32, slave: u8, func: u8, addr: u16, qty: u16,
    values: Vec<u16>, timeout_ms: Option<u64>,
) -> Result<ModbusResp, String> {
    // 阻塞串口 IO 放 blocking 线程，不占用 async runtime 工作线程
    tokio::task::spawn_blocking(move || {
        rtu_master_once(port, baud, slave, func, addr, qty, values, timeout_ms.unwrap_or(1000))
    })
    .await
    .map_err(|e| format!("任务执行失败: {e}"))?
}

// ---------------------------------------------------------------- TCP 主站（一次性请求）

static TXID: AtomicU16 = AtomicU16::new(0x1234);

#[tauri::command]
pub async fn modbus_tcp_request(
    host: String, port: u16, unit: u8, func: u8, addr: u16, qty: u16,
    values: Vec<u16>, timeout_ms: Option<u64>,
) -> Result<ModbusResp, String> {
    let pdu = build_pdu(func, addr, qty, &values)?;
    let txid = TXID.fetch_add(1, Ordering::Relaxed);
    let mut adu = Vec::with_capacity(7 + pdu.len());
    adu.extend_from_slice(&txid.to_be_bytes());   // 事务号
    adu.extend_from_slice(&0u16.to_be_bytes());   // 协议号
    adu.extend_from_slice(&((pdu.len() + 1) as u16).to_be_bytes()); // 长度
    adu.push(unit);
    adu.extend_from_slice(&pdu);

    let addr_str = format!("{host}:{port}");
    let wait = Duration::from_millis(timeout_ms.unwrap_or(2000));
    let mut sock = tokio::time::timeout(Duration::from_secs(3), tokio::net::TcpStream::connect(&addr_str))
        .await
        .map_err(|_| format!("连接 {addr_str} 超时"))?
        .map_err(|e| format!("连接 {addr_str} 失败: {e}"))?;

    let (mut rd, mut wr) = sock.split();
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    tokio::time::timeout(wait, wr.write_all(&adu))
        .await
        .map_err(|_| "发送超时".to_string())?
        .map_err(|e| format!("发送失败: {e}"))?;

    let mut hdr = [0u8; 7];
    tokio::time::timeout(wait, rd.read_exact(&mut hdr))
        .await
        .map_err(|_| "响应超时（服务器无应答）".to_string())?
        .map_err(|e| format!("读取响应失败: {e}"))?;
    let rx_txid = u16::from_be_bytes([hdr[0], hdr[1]]);
    let proto = u16::from_be_bytes([hdr[2], hdr[3]]);
    let len = u16::from_be_bytes([hdr[4], hdr[5]]) as usize;
    if proto != 0 || len < 1 || len > 260 {
        return Ok(ModbusResp::fail(hex_str(&adu), "MBAP 头异常（非 Modbus TCP 服务？）"));
    }
    let mut rspdu = vec![0u8; len - 1];
    tokio::time::timeout(wait, rd.read_exact(&mut rspdu))
        .await
        .map_err(|_| "响应超时".to_string())?
        .map_err(|e| format!("读取响应失败: {e}"))?;

    let mut full = hdr.to_vec();
    full.extend_from_slice(&rspdu);
    let raw = hex_str(&full);
    if rx_txid != txid {
        return Ok(ModbusResp::fail(raw, "事务号不匹配"));
    }
    let expect = if func <= 2 { Some(qty as usize) } else { None };
    match parse_pdu(&rspdu, expect) {
        Ok((values, ex)) => Ok(ModbusResp::good(raw, values, ex)),
        Err(e) => Ok(ModbusResp::fail(raw, &e)),
    }
}

// ---------------------------------------------------------------- 模拟器：寄存器表

pub struct RegTable {
    coils: Vec<bool>,
    regs: Vec<u16>,
}

impl RegTable {
    fn new() -> Self {
        RegTable { coils: vec![false; 65536], regs: vec![0; 65536] }
    }
    /// 初值 "r0=100,c1=1,3=7"：r/c 前缀选区（缺省 r），= 或 : 分隔
    fn from_init(s: &str) -> Self {
        let mut t = RegTable::new();
        for part in s.split([',', ';', ' ', '\n', '\r']) {
            let part = part.trim();
            if part.is_empty() {
                continue;
            }
            let Some((k, v)) = part.split_once(['=', ':']) else { continue };
            let k = k.trim();
            let (is_coil, idx) = match k.chars().next() {
                Some(c) if c == 'c' || c == 'C' => (true, &k[1..]),
                Some(c) if c == 'r' || c == 'R' => (false, &k[1..]),
                _ => (false, k),
            };
            let v = v.trim();
            let val = if let Some(h) = v.strip_prefix("0x").or_else(|| v.strip_prefix("0X")) {
                u16::from_str_radix(h, 16)
            } else {
                v.parse::<u16>()
            };
            if let (Ok(i), Ok(val)) = (idx.trim().parse::<u16>(), val) {
                if is_coil {
                    t.coils[i as usize] = val != 0;
                } else {
                    t.regs[i as usize] = val;
                }
            }
        }
        t
    }
}

static TABLES: OnceLock<Mutex<HashMap<String, Arc<Mutex<RegTable>>>>> = OnceLock::new();

fn tables() -> &'static Mutex<HashMap<String, Arc<Mutex<RegTable>>>> {
    TABLES.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 取出（或按初值重建）kind 对应的模拟寄存器表
fn take_table(kind: &str, init: Option<&str>) -> Arc<Mutex<RegTable>> {
    let t = Arc::new(Mutex::new(init.map(RegTable::from_init).unwrap_or_else(RegTable::new)));
    tables().lock().unwrap().insert(kind.to_string(), t.clone());
    t
}

fn find_table(kind: &str) -> Option<Arc<Mutex<RegTable>>> {
    tables().lock().unwrap().get(kind).cloned()
}

/// 从站/服务器核心：请求 PDU → 响应 PDU（异常时 功能码|0x80 + 异常码）
fn serve_request(table: &Arc<Mutex<RegTable>>, pdu: &[u8]) -> Vec<u8> {
    let Some(&func) = pdu.first() else { return vec![0x80, 0x01] };
    let ex = |code: u8| vec![func | 0x80, code];
    let be = |p: &[u8], off: usize| u16::from_be_bytes([p[off], p[off + 1]]);

    match func {
        1..=4 => {
            if pdu.len() < 5 {
                return ex(0x03);
            }
            let addr = be(pdu, 1) as usize;
            let qty = be(pdu, 3) as usize;
            let max = if func <= 2 { 2000 } else { 125 };
            if qty == 0 || qty > max {
                return ex(0x03);
            }
            if addr + qty > 65536 {
                return ex(0x02);
            }
            let t = table.lock().unwrap();
            if func <= 2 {
                let bc = (qty + 7) / 8;
                let mut out = vec![func, bc as u8];
                let mut bytes = vec![0u8; bc];
                for i in 0..qty {
                    if t.coils[addr + i] {
                        bytes[i / 8] |= 1 << (i % 8);
                    }
                }
                out.extend_from_slice(&bytes);
                out
            } else {
                let mut out = vec![func, (qty * 2) as u8];
                for i in 0..qty {
                    out.extend_from_slice(&t.regs[addr + i].to_be_bytes());
                }
                out
            }
        }
        5 => {
            if pdu.len() < 5 {
                return ex(0x03);
            }
            let addr = be(pdu, 1) as usize;
            if addr >= 65536 {
                return ex(0x02);
            }
            table.lock().unwrap().coils[addr] = be(pdu, 3) != 0;
            pdu[..5].to_vec()
        }
        6 => {
            if pdu.len() < 5 {
                return ex(0x03);
            }
            let addr = be(pdu, 1) as usize;
            if addr >= 65536 {
                return ex(0x02);
            }
            table.lock().unwrap().regs[addr] = be(pdu, 3);
            pdu[..5].to_vec()
        }
        15 | 16 => {
            if pdu.len() < 6 {
                return ex(0x03);
            }
            let addr = be(pdu, 1) as usize;
            let qty = be(pdu, 3) as usize;
            let bc = pdu[5] as usize;
            if addr + qty > 65536 || pdu.len() < 6 + bc {
                return ex(0x02);
            }
            let want_bc = if func == 15 { (qty + 7) / 8 } else { qty * 2 };
            if bc != want_bc || qty == 0 {
                return ex(0x03);
            }
            let data = &pdu[6..6 + bc];
            let mut t = table.lock().unwrap();
            if func == 15 {
                for i in 0..qty {
                    t.coils[addr + i] = (data[i / 8] >> (i % 8)) & 1 != 0;
                }
            } else {
                for i in 0..qty {
                    t.regs[addr + i] = u16::from_be_bytes([data[i * 2], data[i * 2 + 1]]);
                }
            }
            pdu[..5].to_vec()
        }
        _ => ex(0x01),
    }
}

// ---------------------------------------------------------------- Modbus TCP 服务器

pub async fn run_tcp_server(app: tauri::AppHandle, p: ToolParams, err_slot: Arc<Mutex<Option<String>>>) {
    if let Err(e) = tcp_server_inner(app, &p).await {
        *err_slot.lock().unwrap() = Some(format!("Modbus TCP 服务器: {e}"));
    }
}

async fn tcp_server_inner(app: tauri::AppHandle, p: &ToolParams) -> Result<(), String> {
    let addr = format!("{}:{}", p.bind, p.port);
    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .map_err(|e| format!("绑定 {addr} 失败: {e}"))?;
    let table = take_table("modbus-tcp-server", p.regs.as_deref());
    let unit = p.slave.unwrap_or(1);
    emit_data(&app, "modbus-tcp-server", "info",
        format!("Modbus TCP 服务器已启动 {addr}，UnitID={unit}（任意 Unit 均应答）\r\n").as_bytes());

    loop {
        let (sock, peer) = listener.accept().await.map_err(|e| e.to_string())?;
        emit_data(&app, "modbus-tcp-server", "info",
            format!("客户端接入: {peer}\r\n").as_bytes());
        tokio::spawn(handle_tcp_client(sock, app.clone(), table.clone()));
    }
}

async fn handle_tcp_client(
    sock: tokio::net::TcpStream,
    app: tauri::AppHandle,
    table: Arc<Mutex<RegTable>>,
) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let (mut rd, mut wr) = sock.into_split();
    let mut hdr = [0u8; 7];
    loop {
        if rd.read_exact(&mut hdr).await.is_err() {
            break;
        }
        let proto = u16::from_be_bytes([hdr[2], hdr[3]]);
        let len = u16::from_be_bytes([hdr[4], hdr[5]]) as usize;
        if proto != 0 || len < 2 || len > 260 {
            emit_data(&app, "modbus-tcp-server", "info", "MBAP 头异常，断开连接\r\n".as_bytes());
            break;
        }
        let mut pdu = vec![0u8; len - 1];
        if rd.read_exact(&mut pdu).await.is_err() {
            break;
        }
        let mut req = hdr.to_vec();
        req.extend_from_slice(&pdu);
        emit_data(&app, "modbus-tcp-server", "rx", &req); // 收到主站请求

        let resp_pdu = serve_request(&table, &pdu);
        let mut out = Vec::with_capacity(7 + resp_pdu.len());
        out.extend_from_slice(&hdr[..6]); // 原样回事务号 + 协议号 + 长度
        out[4] = ((resp_pdu.len() + 1) >> 8) as u8;
        out[5] = (resp_pdu.len() + 1) as u8;
        out.push(hdr[6]); // UnitID 原样回
        out.extend_from_slice(&resp_pdu);
        if wr.write_all(&out).await.is_err() {
            break;
        }
        emit_data(&app, "modbus-tcp-server", "tx", &out); // 发出响应
    }
}

// ---------------------------------------------------------------- Modbus RTU 从站

pub async fn run_rtu_slave(
    app: tauri::AppHandle,
    p: ToolParams,
    err_slot: Arc<Mutex<Option<String>>>,
    flag_slot: Arc<Mutex<Option<Arc<AtomicBool>>>>,
) {
    if let Err(e) = rtu_slave_inner(app, &p, &flag_slot).await {
        *err_slot.lock().unwrap() = Some(format!("Modbus RTU 从站: {e}"));
    }
}

/// RTU 请求帧长度：读/写单 8 字节；写多帧 = 9 + 字节数
fn req_len(buf: &[u8]) -> Option<usize> {
    if buf.len() < 2 {
        return None;
    }
    match buf[1] {
        1..=6 => Some(8),
        15 | 16 => buf.get(6).map(|bc| 9 + *bc as usize),
        _ => None,
    }
}

async fn rtu_slave_inner(
    app: tauri::AppHandle,
    p: &ToolParams,
    flag_slot: &Arc<Mutex<Option<Arc<AtomicBool>>>>,
) -> Result<(), String> {
    let Some(com) = p.serial_port.clone().filter(|s| !s.is_empty()) else {
        return Err("请选择串口".into());
    };
    let baud = p.baud.unwrap_or(9600);
    let port = serialport::new(&com, baud)
        .timeout(Duration::from_millis(50))
        .open()
        .map_err(|e| format!("打开 {com} 失败: {e}（检查是否被占用）"))?;

    let flag = Arc::new(AtomicBool::new(true));
    *flag_slot.lock().unwrap() = Some(flag.clone());
    let table = take_table("modbus-rtu-slave", p.regs.as_deref());
    let unit = p.slave.unwrap_or(1);
    emit_data(&app, "modbus-rtu-slave", "info",
        format!("Modbus RTU 从站已启动 {com} @ {baud} 8N1，从站地址={unit}（任意地址均应答）\r\n").as_bytes());

    let app2 = app.clone();
    let tflag = flag.clone(); // 线程内自用，外层 while 保活用原 flag
    std::thread::spawn(move || {
        let mut port = port;
        let flag = tflag;
        let mut buf: Vec<u8> = Vec::new();
        let mut tmp = [0u8; 512];
        while flag.load(Ordering::Relaxed) {
            match port.read(&mut tmp) {
                Ok(0) => continue,
                Ok(n) => buf.extend_from_slice(&tmp[..n]),
                Err(e) if e.kind() == std::io::ErrorKind::TimedOut => continue,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => continue,
                Err(_) => {
                    emit_data(&app2, "modbus-rtu-slave", "info",
                        format!("串口 {com} 读取异常，从站已停止\r\n").as_bytes());
                    break;
                }
            }
            // 逐帧提取并应答
            while let Some(l) = req_len(&buf) {
                if buf.len() < l {
                    break;
                }
                let frame: Vec<u8> = buf.drain(..l).collect();
                let expect = crc16(&frame[..l - 2]);
                let got = u16::from_le_bytes([frame[l - 2], frame[l - 1]]);
                if expect != got {
                    emit_data(&app2, "modbus-rtu-slave", "info",
                        format!("CRC 校验失败，丢弃帧: {}\r\n", hex_str(&frame)).as_bytes());
                    continue;
                }
                emit_data(&app2, "modbus-rtu-slave", "rx", &frame); // 主站请求
                let resp_pdu = serve_request(&table, &frame[1..l - 2]);
                let mut adu = vec![frame[0]];
                adu.extend_from_slice(&resp_pdu);
                let crc = crc16(&adu);
                adu.push(crc as u8);
                adu.push((crc >> 8) as u8);
                if port.write_all(&adu).is_ok() {
                    let _ = port.flush();
                    emit_data(&app2, "modbus-rtu-slave", "tx", &adu); // 从站响应
                }
            }
            if buf.len() > 512 {
                buf.clear(); // 垃圾数据防堆积
            }
        }
    });

    // 任务保活（ToolManager 探测 200ms 后任务若已结束会被清理）
    while flag.load(Ordering::Relaxed) {
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    Ok(())
}

// ---------------------------------------------------------------- 模拟器寄存器在线读写命令

#[tauri::command]
pub fn modbus_reg_get(kind: String, area: String, index: u16, count: u16) -> Result<Vec<u16>, String> {
    let Some(t) = find_table(&kind) else { return Err("模拟器未运行".into()) };
    if count == 0 || index as u32 + count as u32 > 65536 {
        return Err("地址范围超界".into());
    }
    let t = t.lock().unwrap();
    Ok(if area == "coil" {
        (0..count).map(|i| t.coils[(index + i) as usize] as u16).collect()
    } else {
        (0..count).map(|i| t.regs[(index + i) as usize]).collect()
    })
}

#[tauri::command]
pub fn modbus_reg_set(kind: String, area: String, index: u16, value: u16) -> Result<(), String> {
    let Some(t) = find_table(&kind) else { return Err("模拟器未运行".into()) };
    let mut t = t.lock().unwrap();
    if area == "coil" {
        t.coils[index as usize] = value != 0;
    } else {
        t.regs[index as usize] = value;
    }
    Ok(())
}

// ---------------------------------------------------------------- CRC / 校验计算工具

#[derive(Serialize)]
pub struct CrcItem {
    pub name: String,
    pub value: String,
}

#[tauri::command]
pub fn crc_calc(hex_text: String) -> Result<Vec<CrcItem>, String> {
    let s: String = hex_text.chars().filter(|c| !c.is_whitespace() && *c != ',').collect();
    if s.is_empty() {
        return Err("请输入十六进制数据".into());
    }
    if s.len() % 2 != 0 {
        return Err("HEX 长度必须为偶数".into());
    }
    let mut bytes = Vec::with_capacity(s.len() / 2);
    for i in (0..s.len()).step_by(2) {
        bytes.push(u8::from_str_radix(&s[i..i + 2], 16).map_err(|e| format!("HEX 解析失败: {e}"))?);
    }
    let sum8: u32 = bytes.iter().map(|b| *b as u32).sum::<u32>() & 0xFF;
    let xor8: u32 = bytes.iter().fold(0u32, |a, b| a ^ *b as u32);
    let items = vec![
        CrcItem { name: "CRC16/Modbus（RTU 帧 CRC）".into(), value: format!("{:04X}", crc16(&bytes)) },
        CrcItem { name: "CRC16/CCITT-FALSE".into(), value: format!("{:04X}", crc16_normal(&bytes, 0x1021, 0xFFFF)) },
        CrcItem { name: "CRC16/XMODEM".into(), value: format!("{:04X}", crc16_normal(&bytes, 0x1021, 0x0000)) },
        CrcItem { name: "CRC32".into(), value: format!("{:08X}", crc32(&bytes)) },
        CrcItem { name: "SUM8（字节累加）".into(), value: format!("{:02X}", sum8) },
        CrcItem { name: "XOR8（字节异或）".into(), value: format!("{:02X}", xor8) },
    ];
    Ok(items)
}
