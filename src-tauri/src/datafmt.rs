// SmartXterm 数据工具：JSON / INI / XML / TOML 校验、格式化、压缩，错误定位到行列。
use serde::Serialize;

#[derive(Serialize)]
pub struct FmtResult {
    pub ok: bool,
    pub output: String,
    pub message: String,
    pub line: usize,
    pub col: usize,
}

fn ok(output: String, message: String) -> FmtResult {
    FmtResult { ok: true, output, message, line: 0, col: 0 }
}
fn err(message: String, line: usize, col: usize) -> FmtResult {
    FmtResult { ok: false, output: String::new(), message, line, col }
}

/// op: check(仅校验) / format(格式化) / minify(压缩)
#[tauri::command]
pub fn data_fmt(kind: String, op: String, text: String) -> FmtResult {
    match kind.as_str() {
        "json" => fmt_json(&op, &text),
        "ini"  => fmt_ini(&op, &text),
        "xml"  => fmt_xml(&op, &text),
        "toml" => fmt_toml(&op, &text),
        _ => err(format!("未知格式: {kind}"), 0, 0),
    }
}

// ---------------- JSON ----------------
fn fmt_json(op: &str, text: &str) -> FmtResult {
    let v: serde_json::Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(e) => return err(format!("JSON 语法错误: {e}"), e.line(), e.column()),
    };
    if op == "check" {
        return ok(String::new(), "JSON 格式正确".into());
    }
    let out = if op == "minify" {
        serde_json::to_string(&v).unwrap_or_default()
    } else {
        serde_json::to_string_pretty(&v).unwrap_or_default()
    };
    ok(out, "JSON 处理成功".into())
}

// ---------------- INI ----------------
fn fmt_ini(op: &str, text: &str) -> FmtResult {
    let mut parser = configparser::ini::Ini::new();
    let map = match parser.read(text.to_string()) {
        Ok(m) => m,
        Err(e) => return err(format!("INI 语法错误: {e}"), 0, 0),
    };
    if op == "check" { return ok(String::new(), "INI 格式正确".into()); }
    let mut sections: Vec<_> = map.iter().collect();
    sections.sort_by(|a, b| a.0.cmp(b.0));
    let mut out = String::new();
    for (sec, props) in sections {
        if sec != "default" { out.push_str(&format!("[{sec}]\n")); }
        let mut keys: Vec<_> = props.iter().collect();
        keys.sort_by(|a, b| a.0.cmp(b.0));
        for (k, v) in keys {
            let val = v.clone().unwrap_or_default();
            if op == "minify" { out.push_str(&format!("{k}={val}\n")); }
            else { out.push_str(&format!("{k} = {val}\n")); }
        }
        out.push('\n');
    }
    ok(out, "INI 处理成功".into())
}

// ---------------- XML ----------------
fn fmt_xml(op: &str, text: &str) -> FmtResult {
    use quick_xml::events::Event;
    use quick_xml::reader::Reader;
    let mut reader = Reader::from_str(text);
    reader.config_mut().trim_text(true);
    let mut stack: Vec<String> = Vec::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let name = e.name();
                stack.push(String::from_utf8_lossy(name.as_ref()).to_string());
            }
            Ok(Event::Empty(_)) | Ok(Event::Text(_)) | Ok(Event::CData(_))
            | Ok(Event::Comment(_)) | Ok(Event::Decl(_)) | Ok(Event::PI(_))
            | Ok(Event::DocType(_)) | Ok(Event::End(_)) => {}
            Ok(Event::Eof) => break,
            Err(e) => {
                let pos = reader.buffer_position();
                let (line, col) = offset_to_line_col(text, pos as usize);
                return err(format!("XML 语法错误: {e}"), line, col);
            }
        }
    }
    if !stack.is_empty() {
        return err(format!("XML 标签未闭合: {}", stack.last().unwrap()), 0, 0);
    }
    if op == "check" { return ok(String::new(), "XML 格式正确(良构)".into()); }
    // 格式化：用 quick-xml 自带缩进 Writer 重建
    let mut src = Reader::from_str(text);
    src.config_mut().trim_text(true);
    let mut out = Vec::new();
    {
        use quick_xml::Writer;
        let mut writer = Writer::new_with_indent(&mut out, b' ', 2);
        loop {
            match src.read_event() {
                Ok(Event::Eof) => break,
                Ok(e) => {
                    if let Err(e) = writer.write_event(e) {
                        return err(format!("XML 写出失败: {e}"), 0, 0);
                    }
                }
                Err(e) => return err(format!("XML 解析失败: {e}"), 0, 0),
            }
        }
    }
    let s = String::from_utf8_lossy(&out).to_string();
    let result = if op == "minify" { s.lines().map(str::trim).collect::<String>() } else { s };
    ok(result, "XML 处理成功".into())
}

fn offset_to_line_col(text: &str, offset: usize) -> (usize, usize) {
    let mut line = 1usize; let mut col = 1usize;
    for (i, ch) in text.char_indices() {
        if i >= offset { break; }
        if ch == '\n' { line += 1; col = 1; } else { col += 1; }
    }
    (line, col)
}

// ---------------- TOML ----------------
fn fmt_toml(op: &str, text: &str) -> FmtResult {
    use toml_edit::DocumentMut;
    let doc = match text.parse::<DocumentMut>() {
        Ok(d) => d,
        Err(e) => {
            let span = e.span().unwrap_or(0..0);
            let (line, col) = offset_to_line_col(text, span.start);
            return err(format!("TOML 语法错误: {e}"), line, col);
        }
    };
    if op == "check" { return ok(String::new(), "TOML 格式正确".into()); }
    let s = doc.to_string();
    let result = if op == "minify" {
        s.lines().map(str::trim).filter(|l| !l.is_empty()).collect::<Vec<_>>().join(" ")
    } else { s };
    ok(result, "TOML 处理成功".into())
}
