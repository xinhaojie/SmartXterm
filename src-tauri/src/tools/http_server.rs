//! HTTP 文件服务器：局域网浏览器访问，目录浏览 + 下载（Range 断点续传）+ 网页上传
//!
//! - 列表页内嵌 HTML（无外部资源），目录面包屑导航
//! - /f/* 交给 tower-http ServeDir（自带 Range/If-Modified-Since 支持）
//! - 上传走 multipart 流式写盘（内存占用与文件大小无关）
//! - 可选 Basic 认证；路径统一防穿越

use crate::tools::ToolParams;
use axum::extract::{Multipart, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tower_http::services::ServeDir;

struct AppState {
    root: PathBuf,
    allow_upload: bool,
    auth: Option<(String, String)>,
}

/// 服务主循环：绑定失败或运行出错时把错误写入 err_slot（供 tool_start 立即反馈）
pub async fn run(p: ToolParams, err_slot: Arc<Mutex<Option<String>>>) {
    match run_inner(&p).await {
        Ok(_) => {}
        Err(e) => *err_slot.lock().unwrap() = Some(format!("HTTP 服务器: {e}")),
    }
}

async fn run_inner(p: &ToolParams) -> Result<(), String> {
    let root = PathBuf::from(&p.root);
    if !root.is_dir() {
        return Err(format!("目录不存在: {}", p.root));
    }
    let state = Arc::new(AppState {
        root: root.clone(),
        allow_upload: p.allow_upload,
        auth: match (&p.username, &p.password) {
            (Some(u), Some(pw)) if !u.is_empty() => Some((u.clone(), pw.clone())),
            _ => None,
        },
    });
    let app = Router::new()
        .route("/", get(list_view))
        .route("/upload", post(upload))
        .nest_service("/f", ServeDir::new(&root))
        .with_state(state);
    let addr = format!("{}:{}", p.bind, p.port);
    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .map_err(|e| format!("绑定 {addr} 失败: {e}"))?;
    axum::serve(listener, app).await.map_err(|e| e.to_string())
}

// ---------------------------------------------------------------- 鉴权

fn check_auth(state: &AppState, headers: &HeaderMap) -> bool {
    let Some((user, pass)) = &state.auth else { return true };
    let Some(hv) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) else { return false };
    let Some(b64) = hv.strip_prefix("Basic ") else { return false };
    use base64::Engine;
    let Ok(decoded) = base64::engine::general_purpose::STANDARD.decode(b64) else { return false };
    let Ok(pair) = String::from_utf8(decoded) else { return false };
    pair.split_once(':') == Some((user.as_str(), pass.as_str()))
}

fn unauthorized() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        [(header::WWW_AUTHENTICATE, "Basic realm=\"SmartXterm\"")],
        "需要登录",
    ).into_response()
}

// ---------------------------------------------------------------- 路径安全

/// rel 是 URL 路径形式的相对目录（"" / "a" / "a/b"），防穿越后映射到 root 下
fn safe_dir(root: &Path, rel: &str) -> Option<PathBuf> {
    let rel = rel.trim_matches('/');
    if rel.contains("..") || rel.contains('\\') || rel.is_empty() {
        return if rel.is_empty() { Some(root.to_path_buf()) } else { None };
    }
    let p = root.join(rel);
    if p.starts_with(root) && p.is_dir() { Some(p) } else { None }
}

/// 文件名仅取最后一段（防 multipart filename 带路径）
fn safe_name(name: &str) -> String {
    name.replace('\\', "/").rsplit('/').next().unwrap_or("file").to_string()
}

/// URL 路径编码（保留 '/'，其余非安全字符转 %XX）
fn url_enc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'/' | b'.' | b'_' | b'-' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn fmt_size(n: u64) -> String {
    if n < 1024 { format!("{n} B") }
    else if n < 1024 * 1024 { format!("{:.1} KB", n as f64 / 1024.0) }
    else if n < 1024 * 1024 * 1024 { format!("{:.1} MB", n as f64 / (1024.0 * 1024.0)) }
    else { format!("{:.2} GB", n as f64 / (1024.0 * 1024.0 * 1024.0)) }
}

// ---------------------------------------------------------------- 目录列表页

async fn list_view(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    if !check_auth(&state, &headers) { return unauthorized(); }
    let rel = q.get("dir").cloned().unwrap_or_default();
    let Some(dir) = safe_dir(&state.root, &rel) else {
        return (StatusCode::NOT_FOUND, [(header::CONTENT_TYPE, "text/plain; charset=utf-8")], "目录不存在").into_response();
    };
    let mut entries: Vec<(String, bool, u64)> = Vec::new(); // (name, is_dir, size)
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
            let size = if is_dir { 0 } else { e.metadata().map(|m| m.len()).unwrap_or(0) };
            entries.push((name, is_dir, size));
        }
    }
    entries.sort_by(|a, b| (!b.1, &a.0).cmp(&(!a.1, &b.0)));

    // 面包屑
    let mut crumbs = String::from("<a href=\"/\">[根目录]</a>");
    let mut acc = String::new();
    for (i, seg) in rel.split('/').filter(|s| !s.is_empty()).enumerate() {
        acc = if i == 0 { seg.to_string() } else { format!("{acc}/{seg}") };
        crumbs.push_str(&format!(" / <a href=\"/?dir={}\">{}</a>", url_enc(&acc), html_esc(seg)));
    }

    let mut rows = String::new();
    for (name, is_dir, size) in &entries {
        let child = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        let file_url = format!("/f/{}", url_enc(&child));
        let name_html = if *is_dir {
            format!("<a class=\"d\" href=\"/?dir={}\">[目录] {}</a>", url_enc(&child), html_esc(name))
        } else {
            format!("<a class=\"f\" href=\"{}\" download>{}</a>", file_url, html_esc(name))
        };
        // 独立下载按钮：每个文件单独一个，`download` 属性强制保存而非内联打开
        let act_html = if *is_dir {
            String::new()
        } else {
            format!("<a class=\"dl\" href=\"{}\" download>下载</a>", file_url)
        };
        rows.push_str(&format!(
            "<tr><td>{}</td><td class=\"sz\">{}</td><td class=\"act\">{}</td></tr>",
            name_html,
            if *is_dir { "-".into() } else { fmt_size(*size) },
            act_html,
        ));
    }
    if rows.is_empty() {
        rows = "<tr><td colspan=\"3\" class=\"empty\">（空目录）</td></tr>".into();
    }

    // 上传表单（可选上传 + 深层目录里也允许）
    let upload = if state.allow_upload {
        format!(
            "<form method=\"POST\" action=\"/upload?dir={}\" enctype=\"multipart/form-data\">\
             <input type=\"file\" name=\"file\" multiple required />\
             <button type=\"submit\">上传到当前目录</button></form>",
            url_enc(&rel)
        )
    } else {
        "<p class=\"hint\">本服务器未开放上传（只读模式）</p>".into()
    };

    let html = format!(
        "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"/>\
         <meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"/>\
         <title>SmartXterm 文件服务</title><style>\
         body{{font-family:system-ui,sans-serif;margin:0;padding:24px;background:#f5f5f5;color:#222}}\
         h1{{font-size:18px;margin:0 0 12px}}\
         .crumb{{font-size:13px;margin-bottom:14px;color:#555}}\
         table{{width:100%;max-width:900px;border-collapse:collapse;background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.08)}}\
         td{{padding:9px 14px;border-bottom:1px solid #eee;font-size:14px}}\
         td.sz{{color:#888;white-space:nowrap;width:90px;text-align:right}}\
         td.act{{width:64px;text-align:center;white-space:nowrap}}\
         a{{color:#185fa5;text-decoration:none}}a.d{{color:#0f6e56;font-weight:500}}\
         a.dl{{background:#eef4fb;color:#185fa5;border:1px solid #bcd2ea;border-radius:5px;padding:3px 12px;font-size:12.5px}}\
         a.dl:hover{{background:#185fa5;color:#fff}}\
         .empty{{color:#999;text-align:center}}\
         form{{margin-top:18px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}}\
         button{{background:#185fa5;color:#fff;border:0;border-radius:6px;padding:8px 16px;font-size:14px;cursor:pointer}}\
         .hint{{color:#888;font-size:13px}}\
         </style></head><body>\
         <h1>SmartXterm 文件服务</h1><div class=\"crumb\">{crumbs}</div>\
         <table>{rows}</table>{upload}\
         </body></html>"
    );
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        html,
    ).into_response()
}

fn html_esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

// ---------------------------------------------------------------- 网页上传

async fn upload(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    mut mp: Multipart,
) -> Response {
    if !check_auth(&state, &headers) { return unauthorized(); }
    if !state.allow_upload {
        return (StatusCode::FORBIDDEN, "服务器未开放上传").into_response();
    }
    let rel = q.get("dir").cloned().unwrap_or_default();
    let Some(dir) = safe_dir(&state.root, &rel) else {
        return (StatusCode::NOT_FOUND, "目录不存在").into_response();
    };
    let mut saved = 0usize;
    let mut failed = String::new();
    while let Ok(Some(mut field)) = mp.next_field().await {
        if field.name() != Some("file") { continue; }
        let Some(fname) = field.file_name().map(safe_name) else { continue };
        if fname.is_empty() { continue; }
        let dest = dir.join(&fname);
        match tokio::fs::File::create(&dest).await {
            Ok(mut f) => {
                use tokio::io::AsyncWriteExt;
                let mut ok = true;
                while let Ok(Some(chunk)) = field.chunk().await {
                    if f.write_all(&chunk).await.is_err() { ok = false; break; }
                }
                let _ = f.flush().await;
                if ok { saved += 1; } else { failed.push_str(&format!(" {fname}(写入失败)")); }
            }
            Err(e) => failed.push_str(&format!(" {fname}({e})")),
        }
    }
    if saved == 0 && !failed.is_empty() {
        return (StatusCode::INTERNAL_SERVER_ERROR, format!("上传失败:{failed}")).into_response();
    }
    let msg = if failed.is_empty() {
        format!("已上传 {saved} 个文件")
    } else {
        format!("已上传 {saved} 个，失败:{failed}")
    };
    // 回到来源目录列表页
    (
        StatusCode::SEE_OTHER,
        [(header::LOCATION, format!("/?dir={}", url_enc(&rel)))],
        msg,
    ).into_response()
}
