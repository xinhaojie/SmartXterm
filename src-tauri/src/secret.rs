//! 系统凭据管理器封装：密码 / 私钥口令的安全存储（对用户无感）
//!
//! Windows 用凭据管理器（Credential Manager），macOS 用钥匙串，Linux 用 Secret Service。
//! 密钥条目 id 形如 `ssh|host|port|user|pw`，按「主机+端口+用户+用途」隔离。
//! 前端 localStorage 永远不落密码，只存非敏感的连接配置。

use keyring::Entry;

const SERVICE: &str = "SmartXterm";

/// 拼凭据条目 id（同一目标的不同用途用 slot 区分：pw=密码，kp=私钥口令）
pub fn cred_id(kind: &str, host: &str, port: u16, user: &str, slot: &str) -> String {
    format!("{kind}|{host}|{port}|{user}|{slot}")
}

fn entry(id: &str) -> Result<Entry, String> {
    Entry::new(SERVICE, id).map_err(|e| format!("凭据管理器不可用: {e}"))
}

/// 保存（存在即覆盖），失败只记日志不中断连接流程
pub fn save(id: &str, secret: &str) -> Result<(), String> {
    match entry(id) {
        Ok(e) => e.set_password(secret).map_err(|e| format!("凭据保存失败: {e}")),
        Err(e) => Err(e),
    }
}

/// 读取；不存在或失败一律返回 None（回填表单属静默增强，不应报错打扰用户）
pub fn load(id: &str) -> Option<String> {
    let e = entry(id).ok()?;
    e.get_password().ok()
}

/// 删除；不存在视为已删除返回 true
pub fn delete(id: &str) -> bool {
    match entry(id) {
        Ok(e) => matches!(e.delete_credential(), Ok(()) | Err(keyring::Error::NoEntry)),
        Err(_) => false,
    }
}
