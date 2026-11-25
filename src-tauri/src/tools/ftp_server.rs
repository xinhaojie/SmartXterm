//! FTP 服务器：libunftp + 文件系统后端，读写完整（上传/下载/改名/删除/建目录）
//!
//! 匿名或账密认证（自定义 Authenticator）；绑定 IP 可选；被动端口范围可配。
//! 停止：由工具管理器 abort 任务（FTP 连接随之断开）。

use crate::tools::ToolParams;
use async_trait::async_trait;
use unftp_core::auth::{AuthenticationError, Authenticator, Credentials, Principal};
use libunftp::ServerBuilder;
use std::sync::{Arc, Mutex};
use unftp_sbe_fs::Filesystem;

/// 认证器：匿名模式（任意用户名放行）或固定账密
#[derive(Debug)]
struct ToolAuth {
    user: Option<String>,
    pass: Option<String>,
}

#[async_trait]
impl Authenticator for ToolAuth {
    async fn authenticate(&self, username: &str, creds: &Credentials) -> Result<Principal, AuthenticationError> {
        // 匿名模式（未配置账密）：ftp/anonymous 常规匿名名放行
        let Some(user) = &self.user else {
            let lower = username.to_ascii_lowercase();
            return if matches!(lower.as_str(), "anonymous" | "ftp" | "") {
                Ok(Principal { username: username.to_string() })
            } else {
                Err(AuthenticationError::BadUser)
            };
        };
        // 账密模式
        if username != user {
            return Err(AuthenticationError::BadUser);
        }
        match &creds.password {
            Some(pw) if pw == self.pass.as_deref().unwrap_or("") => {
                Ok(Principal { username: username.to_string() })
            }
            _ => Err(AuthenticationError::BadPassword),
        }
    }
}

pub async fn run(p: ToolParams, err_slot: Arc<Mutex<Option<String>>>) {
    match run_inner(&p).await {
        Ok(_) => {}
        Err(e) => *err_slot.lock().unwrap() = Some(format!("FTP 服务器: {e}")),
    }
}

async fn run_inner(p: &ToolParams) -> Result<(), String> {
    let root = std::path::PathBuf::from(&p.root);
    if !root.is_dir() {
        return Err(format!("目录不存在: {}", p.root));
    }
    let root_clone = root.clone();
    // 存储后端工厂：直接返回 Filesystem（根目录已验证存在，初始化失败视为程序性错误）
    let factory = move || Filesystem::new(root_clone.clone()).expect("FTP 存储后端初始化失败");
    let mut builder = if let (Some(u), Some(pw)) = (&p.username, &p.password) {
        if !u.is_empty() {
            ServerBuilder::with_authenticator(
                Box::new(factory),
                Arc::new(ToolAuth { user: Some(u.clone()), pass: Some(pw.clone()) }),
            )
        } else {
            ServerBuilder::new(Box::new(factory))
        }
    } else {
        ServerBuilder::new(Box::new(factory))
    };
    builder = builder
        .greeting("Welcome to SmartXterm FTP")
        .passive_ports(p.passive_start.unwrap_or(50000)..=p.passive_end.unwrap_or(50100));
    let server = builder
        .build()
        .map_err(|e| format!("FTP 服务器构建失败: {e}"))?;
    let addr = format!("{}:{}", p.bind, p.port);
    server
        .listen(&addr)
        .await
        .map_err(|e| format!("绑定 {addr} 失败: {e}"))
}
