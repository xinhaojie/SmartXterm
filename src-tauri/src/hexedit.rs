// SmartXterm HEX 十六进制编辑器后端：分页读取（大文件友好）+ 按偏移写回字节。
use serde::Serialize;
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};

#[derive(Serialize)]
pub struct HexPage {
    pub offset: u64,
    pub bytes: Vec<u8>,
    pub total: u64,
    pub eof: bool,
}

/// 从 offset 读取 max_bytes 字节（默认 4096），分页渲染用
#[tauri::command]
pub fn hex_read_page(path: String, offset: u64, max_bytes: usize) -> Result<HexPage, String> {
    let mut f = File::open(&path).map_err(|e| format!("打开文件失败: {e}"))?;
    let total = f.metadata().map_err(|e| e.to_string())?.len();
    if offset >= total {
        return Ok(HexPage { offset, bytes: vec![], total, eof: true });
    }
    f.seek(SeekFrom::Start(offset)).map_err(|e| format!("定位失败: {e}"))?;
    let cap = max_bytes.clamp(256, 1024 * 1024);
    let mut buf = vec![0u8; cap];
    let n = f.read(&mut buf).map_err(|e| format!("读取失败: {e}"))?;
    buf.truncate(n);
    Ok(HexPage { offset, bytes: buf, total, eof: offset + n as u64 >= total })
}

/// 在指定偏移写入字节（覆盖写，不改文件长度）
#[tauri::command]
pub fn hex_write_bytes(path: String, offset: u64, bytes: Vec<u8>) -> Result<u64, String> {
    let mut f = OpenOptions::new().write(true).open(&path)
        .map_err(|e| format!("打开文件失败(需可写): {e}"))?;
    let total = f.metadata().map_err(|e| e.to_string())?.len();
    if offset.saturating_add(bytes.len() as u64) > total {
        return Err(format!("写入越界：偏移 {offset} + {} 字节 > 文件 {total} 字节", bytes.len()));
    }
    f.seek(SeekFrom::Start(offset)).map_err(|e| format!("定位失败: {e}"))?;
    f.write_all(&bytes).map_err(|e| format!("写入失败: {e}"))?;
    f.flush().map_err(|e| e.to_string())?;
    Ok(bytes.len() as u64)
}

/// 批量写回：items = [[offset, [bytes...]], ...]（前端一次保存多处修改）
#[tauri::command]
pub fn hex_write_batch(path: String, items: Vec<(u64, Vec<u8>)>) -> Result<u64, String> {
    let mut count = 0u64;
    for (off, bytes) in items {
        count += hex_write_bytes(path.clone(), off, bytes)?;
    }
    Ok(count)
}

/// 追加字节到文件末尾（扩展文件）
#[tauri::command]
pub fn hex_append_bytes(path: String, bytes: Vec<u8>) -> Result<u64, String> {
    let mut f = OpenOptions::new().append(true).open(&path)
        .map_err(|e| format!("打开文件失败(需可写): {e}"))?;
    f.write_all(&bytes).map_err(|e| format!("写入失败: {e}"))?;
    f.flush().map_err(|e| e.to_string())?;
    Ok(bytes.len() as u64)
}