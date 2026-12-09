// 服务器状态监视模块：在 SSH 会话上开一条 exec 通道，运行轻量采集脚本。
// 远端每秒输出一行 "S|字段|..." 统计，本模块按行转发 sysmon-data 事件（base64），
// 前端解析并计算 CPU/网速增量后渲染终端下方状态条。
// 停止方式：置 stop 标志 -> 读循环退出 -> 丢弃通道 -> 远端 sh 下次写 stdout 时
// 收到 SIGPIPE 自动退出，无需杀远端进程。

use crate::ssh::{handle_slot, ClientHandler, SshState};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use russh::client::Handle;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncReadExt;

#[derive(Clone, Serialize)]
pub struct SysmonEvent {
    pub id: u32,
    pub data: String, // base64 单行统计
}

fn registry() -> &'static Mutex<HashMap<u32, Arc<AtomicBool>>> {
    static REG: OnceLock<Mutex<HashMap<u32, Arc<AtomicBool>>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

// POSIX sh 采集脚本：经 base64 -> sh 管道执行，避免用户默认 shell（fish 等）语法不兼容。
// 字段：S|主机名|CPU计数(8项)|内存kB(总量 可用)|网卡累计字节(收 发)|运行秒数|
//       ESTABLISHED 连接的本地端口(hex 空格分隔)|登录用户(名 x次数)|挂载点:使用率
//
// 网卡统计坑：/proc/net/dev 接口名右对齐、长度不一。旧写法 -F'[: ]+' 依赖行首空格
// 把字段顶到固定位置，遇到顶格的长网卡名（如 enp1s0）会整体错位一位——
// $3 从"收字节"变成"收包数"，网速被低估约千倍（表现为一直 0.0x Mb/s）。
// 现改为按冒号切分：接口名去空格，数据段 split 后 a[1]=收字节、a[9]=发字节；
// 并用 /sys/class/net/<iface>/device 过滤掉 docker0/br-/veth 等虚拟网卡，
// 只统计物理网卡（sysfs 不可用时回退为统计所有非 lo 网卡）。
const SCRIPT: &str = r#"
while true; do
  printf 'S|%s|%s|%s|%s|%s|%s|%s|%s\n' \
   "$(hostname 2>/dev/null || uname -n)" \
   "$(awk '/^cpu /{printf "%s %s %s %s %s %s %s %s",$2,$3,$4,$5,$6,$7,$8,$9;exit}' /proc/stat)" \
   "$(awk '/^MemTotal:/{t=$2}/^MemAvailable:/{a=$2}END{printf "%d %d",t,a}' /proc/meminfo)" \
   "$(awk -F: 'BEGIN{h=(system("test -d /sys/class/net")==0)}/:/{i=$1;gsub(/^[ \t]+|[ \t]+$/,"",i);if(i=="lo")next;if(h&&system("test -e /sys/class/net/"i"/device")!=0)next;v=$2;gsub(/^[ \t]+/,"",v);split(v,a,/ +/);rx+=a[1];tx+=a[9]}END{printf "%d %d",rx+0,tx+0}' /proc/net/dev)" \
   "$(awk '{printf "%d",$1;exit}' /proc/uptime)" \
   "$(awk 'FNR>1&&$4=="01"{split($2,a,":");printf "%s ",a[2]}' /proc/net/tcp /proc/net/tcp6 2>/dev/null)" \
   "$(who 2>/dev/null | awk '{print $1}' | sort | uniq -c | awk '{printf "%s x%d ",$2,$1}')" \
   "$(df -P 2>/dev/null | awk 'NR>1&&($1~/^\//||$1~/:/){printf "%s:%s ",$6,$5}')"
  sleep 2
done
"#;

/// 启动指定会话的状态监视（幂等；可能与 SFTP 首次加载竞争 handle 槽位，等待重试）
pub async fn start(app: AppHandle, state: &SshState, id: u32) -> Result<(), String> {
    if let Some(f) = registry().lock().unwrap().get(&id) {
        if !f.load(Ordering::Relaxed) {
            return Ok(()); // 已在运行
        }
    }
    let slot = handle_slot(state, id)?;
    let mut taken = None;
    for _ in 0..20 {
        if let Some(x) = slot.lock().unwrap().take() {
            taken = Some(x);
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let Some(h) = taken else {
        return Err("通道忙，未能启动状态监视".into());
    };
    let r = open_monitor(app, id, h).await;
    *slot.lock().unwrap() = Some(r.1);
    r.0
}

async fn open_monitor(
    app: AppHandle,
    id: u32,
    h: Handle<ClientHandler>,
) -> (Result<(), String>, Handle<ClientHandler>) {
    let channel = match h.channel_open_session().await {
        Ok(c) => c,
        Err(e) => return (Err(format!("打开监视通道失败: {e}")), h),
    };
    let cmd = format!("echo {} | base64 -d | sh", B64.encode(SCRIPT.as_bytes()));
    if let Err(e) = channel.exec(true, cmd).await {
        return (Err(format!("启动监视脚本失败: {e}")), h);
    }
    let stop = Arc::new(AtomicBool::new(false));
    // 同 id 已有旧任务时标记其停止；旧任务退出用指针比对清理，不会误删新条目
    if let Some(old) = registry().lock().unwrap().insert(id, stop.clone()) {
        old.store(true, Ordering::Relaxed);
    }
    tokio::spawn(async move {
        let mut stream = channel.into_stream();
        let mut buf = [0u8; 8192];
        let mut acc: Vec<u8> = Vec::new();
        loop {
            if stop.load(Ordering::Relaxed) {
                break;
            }
            match tokio::time::timeout(Duration::from_millis(400), stream.read(&mut buf)).await {
                Err(_) => continue,      // 读取超时：回到循环检查 stop 标志
                Ok(Ok(0)) => break,      // 通道 EOF
                Ok(Ok(n)) => {
                    acc.extend_from_slice(&buf[..n]);
                    while let Some(pos) = acc.iter().position(|&b| b == b'\n') {
                        let line: Vec<u8> = acc.drain(..=pos).collect();
                        let line = &line[..line.len() - 1];
                        if line.starts_with(b"S|") {
                            let _ = app.emit(
                                "sysmon-data",
                                SysmonEvent { id, data: B64.encode(line) },
                            );
                        }
                    }
                }
                Ok(Err(_)) => break,     // 连接出错/断开
            }
        }
        let mut reg = registry().lock().unwrap();
        if reg.get(&id).map(|f| Arc::ptr_eq(f, &stop)).unwrap_or(false) {
            reg.remove(&id);
        }
    });
    (Ok(()), h)
}

/// 停止指定会话的状态监视（读循环 400ms 内退出，远端脚本随通道关闭消失）
pub fn stop(_state: &SshState, id: u32) {
    if let Some(f) = registry().lock().unwrap().get(&id) {
        f.store(true, Ordering::Relaxed);
    }
}
