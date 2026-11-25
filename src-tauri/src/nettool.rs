// SmartXterm 其他工具：二维码/条形码生成、IP 归属查询、DNS 域名解析。
use serde::Serialize;
use std::net::ToSocketAddrs;

#[derive(Serialize)]
pub struct DnsRecord { pub ip: String, pub kind: String }

// ---------------- 二维码 ----------------
#[tauri::command]
pub fn net_qrcode_svg(text: String, ecc: u8, scale: i32, margin: i32) -> Result<String, String> {
    use qrcodegen::{QrCode, QrCodeEcc};
    let level = match ecc {
        0 => QrCodeEcc::Low, 1 => QrCodeEcc::Medium,
        2 => QrCodeEcc::High, _ => QrCodeEcc::Quartile,
    };
    let qr = QrCode::encode_text(&text, level)
        .map_err(|_| "二维码内容过长，无法编码".to_string())?;
    Ok(qr_svg_from_modules(&qr, scale.clamp(1, 20), margin.clamp(0, 20)))
}

/// qrcodegen 1.8 只提供点位矩阵，SVG 需自行生成
fn qr_svg_from_modules(qr: &qrcodegen::QrCode, scale: i32, margin: i32) -> String {
    let size = qr.size();
    let dim = (size + margin * 2) * scale;
    let mut svg = format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {d} {d}\" width=\"{d}\" height=\"{d}\" shape-rendering=\"crispEdges\">",
        d = dim
    );
    svg.push_str("<rect width=\"100%\" height=\"100%\" fill=\"white\"/>");
    svg.push_str("<path d=\"");
    for y in 0..size {
        for x in 0..size {
            if qr.get_module(x, y) {
                let px = (x + margin) * scale;
                let py = (y + margin) * scale;
                svg.push_str(&format!("M{px} {py}h{scale}v{scale}h-{scale}z"));
            }
        }
    }
    svg.push_str("\" fill=\"black\"/></svg>");
    svg
}

#[tauri::command]
pub fn net_qrcode_png(text: String, ecc: u8, scale: i32) -> Result<Vec<u8>, String> {
    use qrcodegen::{QrCode, QrCodeEcc};
    let level = match ecc {
        0 => QrCodeEcc::Low, 1 => QrCodeEcc::Medium,
        2 => QrCodeEcc::High, _ => QrCodeEcc::Quartile,
    };
    let qr = QrCode::encode_text(&text, level)
        .map_err(|_| "二维码内容过长，无法编码".to_string())?;
    let size = qr.size() as usize;
    let scale = scale.clamp(1, 20) as usize;
    let pad = 4usize;
    let dim = (size + pad * 2) * scale;
    let mut pixels = vec![255u8; dim * dim]; // 灰度
    for y in 0..dim {
        for x in 0..dim {
            let qx = x / scale;
            let qy = y / scale;
            if qx >= pad && qy >= pad && qx < pad + size && qy < pad + size
                && qr.get_module((qx - pad) as i32, (qy - pad) as i32) {
                pixels[y * dim + x] = 0;
            }
        }
    }
    // 手写 PNG 编码（无需 image crate）：灰度 + zlib stored block
    png_gray(&pixels, dim, dim)
}

fn png_gray(pixels: &[u8], width: usize, height: usize) -> Result<Vec<u8>, String> {
    use std::io::Write;
    // 每行前缀 0 过滤器
    let mut raw = Vec::with_capacity((width + 1) * height);
    for row in pixels.chunks(width) {
        raw.push(0u8);
        raw.extend_from_slice(row);
    }
    let compressed = zlib_stored(&raw);
    let mut png = Vec::new();
    png.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);
    fn chunk(out: &mut Vec<u8>, typ: &[u8; 4], data: &[u8]) {
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(typ);
        out.extend_from_slice(data);
        let mut crc = crc32::Crc32::new();
        crc.update(typ); crc.update(data);
        out.extend_from_slice(&crc.finalize().to_be_bytes());
    }
    let mut ihdr = Vec::new();
    ihdr.extend_from_slice(&(width as u32).to_be_bytes());
    ihdr.extend_from_slice(&(height as u32).to_be_bytes());
    ihdr.extend_from_slice(&[8, 0, 0, 0, 0]); // 8bit 灰度
    chunk(&mut png, b"IHDR", &ihdr);
    chunk(&mut png, b"IDAT", &compressed);
    chunk(&mut png, b"IEND", &[]);
    let _ = std::io::sink().write(&[]);
    Ok(png)
}

mod crc32 {
    pub struct Crc32(u32);
    impl Crc32 {
        pub fn new() -> Self { Self(0xFFFF_FFFF) }
        pub fn update(&mut self, data: &[u8]) {
            for &b in data {
                self.0 ^= b as u32;
                for _ in 0..8 {
                    self.0 = if self.0 & 1 != 0 { (self.0 >> 1) ^ 0xEDB8_8320 } else { self.0 >> 1 };
                }
            }
        }
        pub fn finalize(self) -> u32 { !self.0 }
    }
}

fn zlib_stored(data: &[u8]) -> Vec<u8> {
    let mut out = vec![0x78u8, 0x01];
    let mut pos = 0;
    while pos < data.len() {
        let n = (data.len() - pos).min(65535);
        let last = if pos + n == data.len() { 1 } else { 0 };
        out.push(last);
        out.extend_from_slice(&(n as u16).to_le_bytes());
        out.extend_from_slice(&(!(n as u16)).to_le_bytes());
        out.extend_from_slice(&data[pos..pos+n]);
        pos += n;
    }
    let adler = adler32(data);
    out.extend_from_slice(&adler.to_be_bytes());
    out
}
fn adler32(data: &[u8]) -> u32 {
    let mut a = 1u32; let mut b = 0u32;
    for &x in data { a = (a + x as u32) % 65521; b = (b + a) % 65521; }
    (b << 16) | a
}
// ---------------- 条形码 ----------------
// kind: code128 / code39 / code93 / ean13 / ean8 / upca / itf / codabar / code11
#[tauri::command]
pub fn net_barcode_svg(kind: String, text: String, scale: u32, height: u32) -> Result<String, String> {
    use barcoders::generators::svg::SVG;
    use barcoders::sym::codabar::Codabar;
    use barcoders::sym::code11::Code11;
    use barcoders::sym::code39::Code39;
    use barcoders::sym::code93::Code93;
    use barcoders::sym::code128::Code128;
    use barcoders::sym::ean13::{EAN13, UPCA};
    use barcoders::sym::ean8::EAN8;
    use barcoders::sym::tf::TF;
    
    let bytes: Vec<u8> = match kind.as_str() {
        "code128" => Code128::new(&text).map_err(|e| e.to_string())?.encode(),
        "code39"  => Code39::new(&text).map_err(|e| e.to_string())?.encode(),
        "code93"  => Code93::new(&text).map_err(|e| e.to_string())?.encode(),
        "ean13"   => EAN13::new(&text).map_err(|e| e.to_string())?.encode(),
        "ean8"    => EAN8::new(&text).map_err(|e| e.to_string())?.encode(),
        "upca"    => UPCA::new(&text).map_err(|e| e.to_string())?.encode(),
        "itf"     => TF::interleaved(&text).map_err(|e| e.to_string())?.encode(),
        "codabar" => Codabar::new(&text).map_err(|e| e.to_string())?.encode(),
        "code11"  => Code11::new(&text).map_err(|e| e.to_string())?.encode(),
        _ => return Err(format!("未知条码类型: {kind}")),
    };
    let svg = SVG::new(height)
        .xdim(scale.max(1))
        .xmlns("http://www.w3.org/2000/svg".to_string())
        .generate(&bytes[..])
        .map_err(|e| format!("生成 SVG 失败: {e}"))?;
    Ok(svg)
}

// ---------------- IP 归属查询（ip9.com.cn 第三方服务，带超时兜底） ----------------
#[derive(Serialize)]
pub struct IpInfo { pub ok: bool, pub raw: String, pub message: String }

#[tauri::command]
pub fn net_ip_query(ip: String) -> IpInfo {
    let ip = ip.trim();
    // 留空 → 查询本机公网出口 IP（url 不带 ip 参数，由服务端识别）
    let url = if ip.is_empty() {
        "https://ip9.com.cn/get".to_string()
    } else {
        format!("https://ip9.com.cn/get?ip={ip}")
    };
    match ureq::get(&url)
        .set("User-Agent", "SmartXterm/2.0")
        .timeout(std::time::Duration::from_secs(8))
        .call() {
        Ok(resp) => match resp.into_string() {
            Ok(body) => IpInfo { ok: true, raw: body, message: String::new() },
            Err(e) => IpInfo { ok: false, raw: String::new(), message: format!("读取响应失败: {e}") },
        },
        Err(ureq::Error::Status(code, resp)) => {
            let body = resp.into_string().unwrap_or_default();
            IpInfo { ok: false, raw: body.clone(), message: format!("服务返回 HTTP {code}") }
        }
        Err(e) => IpInfo { ok: false, raw: String::new(), message: format!("查询失败: {e}（检查网络或代理）") },
    }
}

// ---------------- DNS 域名解析 ----------------
#[tauri::command]
pub fn net_dns_resolve(domain: String, family: String) -> Result<Vec<DnsRecord>, String> {
    let domain = domain.trim().trim_end_matches('.');
    if domain.is_empty() { return Err("请输入域名".into()); }
    let addrs = format!("{domain}:0")
        .to_socket_addrs()
        .map_err(|e| format!("解析失败: {e}（检查域名或本机 DNS）"))?;
    let mut out: Vec<DnsRecord> = Vec::new();
    for a in addrs {
        let ip = a.ip();
        let kind = if ip.is_ipv4() { "A" } else { "AAAA" };
        if (family == "v4" && ip.is_ipv6()) || (family == "v6" && ip.is_ipv4()) { continue; }
        let rec = DnsRecord { ip: ip.to_string(), kind: kind.into() };
        if !out.iter().any(|r| r.ip == rec.ip) { out.push(rec); }
    }
    Ok(out)
}
