// mDNS 客户端模块：把 xxx.local 主机名解析为局域网 IP。
//
// 背景：Windows 的 getaddrinfo 默认不解析 .local（需装 Bonjour），导致输入
// debian.local 这类主机名无法连接。这里在应用内跑一个轻量 mDNS 查询（RFC 6762），
// 直接向局域网组播询问该主机的 A/AAAA 记录。
//
// 只处理以 .local 结尾的主机名；其他主机名返回 None，由调用方回退到系统 DNS，
// 因此普通域名/IP 的行为完全不变。连接成功后 known_hosts 指纹、凭据仍按原始
// .local 主机名存档，解析出的 IP 只用于建立 TCP 连接——换 IP 不丢信任。
//
// mdns-sd 自带守护线程，不绑定 tokio；通过其默认的 async feature 用 recv_async 等待。
//
// 解析结果做进程内缓存：本次软件运行期间，同一 .local 主机名第二次连接直接从内存取 IP，
// 无需再等组播查询（首次约 3 秒，之后近乎零延迟）。缓存不落盘——每次打开软件自然清空，
// 避免设备换 IP 后一直用旧地址。

use mdns_sd::{HostnameResolutionEvent, ServiceDaemon};
use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tokio::net::lookup_host;

// 全局单守护线程：mDNS 走 UDP 5353 组播，复用一个 daemon 避免每个连接都建 socket/抢端口。
// 用 Option 包一层：初始化失败（端口被独占等）不 panic，回退系统解析即可。
static DAEMON: OnceLock<Option<ServiceDaemon>> = OnceLock::new();

// 进程内解析缓存：key 为规范化（小写、无尾点）的 .local 主机名，value 为解析出的 IP。
// 纯内存、不持久化：进程退出即清空，符合"每次打开软件清空缓存"。
static CACHE: OnceLock<Mutex<HashMap<String, IpAddr>>> = OnceLock::new();

fn cache() -> &'static Mutex<HashMap<String, IpAddr>> {
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn daemon() -> Option<&'static ServiceDaemon> {
    DAEMON
        .get_or_init(|| match ServiceDaemon::new() {
            Ok(d) => Some(d),
            Err(e) => {
                eprintln!("[mdns] 守护线程初始化失败: {e}");
                None
            }
        })
        .as_ref()
}

/// 仅查进程内缓存、不触发 mDNS 查询：供连接提示区分「缓存命中 / 首次解析」。
pub fn cached_ip(host: &str) -> Option<IpAddr> {
    let trimmed = host.trim().trim_end_matches('.');
    if trimmed.is_empty() || !trimmed.to_ascii_lowercase().ends_with(".local") {
        return None;
    }
    cache().lock().unwrap().get(&trimmed.to_ascii_lowercase()).copied()
}

/// 把 .local 主机名解析为 IP。非 .local 主机名返回 None（调用方走系统 DNS）。
/// timeout_ms：内置 mDNS 查询超时（mdns-sd 内部已按 1s/2s/4s 指数退避重发）。
/// 内置查询失败则回退系统解析——这正是 ping xxx.local 走的路径，也是此前
/// "必须先 ping 一次才能连"的症结：ping 的多轮探测让系统 mDNS 缓存建立，
/// 而软件原来只会用一次系统 DNS、缓存未建立时便失败。
pub async fn resolve_local(host: &str, timeout_ms: u64) -> Option<IpAddr> {
    let trimmed = host.trim().trim_end_matches('.');
    if trimmed.is_empty() || !trimmed.to_ascii_lowercase().ends_with(".local") {
        return None;
    }
    // 规范化缓存 key（小写、无尾点）：Debian.local. / debian.local 命中同一条
    let key = trimmed.to_ascii_lowercase();
    if let Some(cached) = cache().lock().unwrap().get(&key).copied() {
        return Some(cached);   // 本次运行已解析过：零延迟返回
    }

    // resolve_hostname 要求以点结尾的 FQDN：debian.local -> debian.local.
    // 先 trim 尾点再统一补一个，避免 debian.local. 变成 debian.local.local.
    let fqdn = format!("{trimmed}.");

    // 第一轮：内置 mDNS 组播查询（内部自动指数退避重发）。
    if let Some(ip) = mdns_query(&fqdn, timeout_ms).await {
        cache().lock().unwrap().insert(key.clone(), ip);
        return Some(ip);
    }

    // 兜底：系统解析（与 ping xxx.local 同路径，重试 3 次模拟 ping 的多次探测）。
    if let Some(ip) = system_resolve(trimmed).await {
        cache().lock().unwrap().insert(key, ip);
        return Some(ip);
    }
    None
}

/// 单轮内置 mDNS 查询（daemon 全局复用）。命中立即返回，超时/异常返回 None。
async fn mdns_query(fqdn: &str, timeout_ms: u64) -> Option<IpAddr> {
    let d = daemon()?;
    let rx = match d.resolve_hostname(fqdn, Some(timeout_ms)) {
        Ok(rx) => rx,
        Err(e) => {
            eprintln!("[mdns] 发起 {fqdn} 查询失败: {e}");
            return None;
        }
    };

    let wait = async {
        while let Ok(ev) = rx.recv_async().await {
            match ev {
                HostnameResolutionEvent::AddressesFound(_, addrs) => {
                    // 优先 IPv4：SSH 场景最常见，也避开 link-local IPv6 的 scope_id 问题
                    // （to_ip_addr 会丢弃 scope，fe80:: 这类地址可能无法直接连接）。
                    let mut ips: Vec<IpAddr> = addrs.iter().map(|s| s.to_ip_addr()).collect();
                    ips.sort_by_key(|ip| if ip.is_ipv4() { 0 } else { 1 });
                    if let Some(ip) = ips.into_iter().next() {
                        return Some(ip);
                    }
                }
                HostnameResolutionEvent::SearchTimeout(_)
                | HostnameResolutionEvent::SearchStopped(_) => break,
                _ => {}
            }
        }
        None
    };

    let result = tokio::time::timeout(Duration::from_millis(timeout_ms + 300), wait)
        .await
        .ok()
        .flatten();

    let _ = d.stop_resolve_hostname(fqdn);   // 拿到地址即停；到点自然结束也幂等
    result
}

/// 回退到操作系统解析（getaddrinfo）。与 `ping xxx.local` 走同一套系统名称解析，
/// Windows 上若装有 Bonjour/mDNS Responder，系统能解析 .local；port 只是查询占位。
/// 重试 3 次、间隔 1 秒——这正是 ping 默认行为（多次探测给 mDNS 组播响应留出时间），
/// 系统缓存一旦建立即可命中，解决"必须先手动 ping 一次才能连"的问题。
async fn system_resolve(host: &str) -> Option<IpAddr> {
    for _ in 0..3 {
        let result = tokio::time::timeout(Duration::from_secs(2), lookup_host((host, 0))).await;
        if let Ok(Ok(addrs)) = result {
            let mut ips: Vec<IpAddr> = addrs.map(|sa| sa.ip()).collect();
            ips.sort_by_key(|ip| if ip.is_ipv4() { 0 } else { 1 });
            if let Some(ip) = ips.into_iter().next() {
                return Some(ip);
            }
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    None
}
