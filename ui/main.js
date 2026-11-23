// SmartXterm 前端逻辑：多会话 SSH 终端、首页（历史连接）、侧边栏、SFTP 与拖拽上传
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

// 剪贴板读写统一走后端 arboard 命令：绕过 WebView2 navigator.clipboard 的权限询问弹窗
const clipRead = () => invoke("clipboard_read");
const clipWrite = (t) => invoke("clipboard_write", { text: t });

// ---------------------------------------------------------------- 元素引用
const $ = (id) => document.getElementById(id);
const term = $("term");
// 终端竖线光标（闪烁输入提示）：保持位于终端内容末尾，任何内容写入后都要 mountCaret()
const caretEl = document.createElement("span");
caretEl.className = "term-cursor";
function mountCaret() { term.appendChild(caretEl); }
mountCaret();
const sftpList = $("sftp-list");
const sftpPathInput = $("sftp-path");
const sftpTimeEl = $("sftp-time");

// 目录最后获取时间（时分秒）：打开目录/手动刷新/自动刷新/cd 跟随都算更新
function fmtClock(t) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function renderSftpTime(s) {
  sftpTimeEl.textContent = s && s.sftpTime ? fmtClock(s.sftpTime) : "";
}
const tabbar = $("tabbar");
const stConn = $("st-conn");
const stSftp = $("st-sftp");
const stProgress = $("st-progress");

// ---------------------------------------------------------------- 状态
// sessions: Map<id, {id, desc, termText, dec, curPath, entries:[], selEntry, closed}>
const sessions = new Map();
let activeId = "home";          // "home" 或数字会话 id
let busyUploading = false;

// 终端缓冲上限（内存优化）：每会话纯文本超 512KB 截到 256KB；
// HTML 彩色快照体积约为纯文本 2-3 倍，超 1MB 退化为纯文本快照
const TERM_TXT_MAX = 512_000, TERM_TXT_KEEP = 256_000, TERM_HTML_MAX = 1_000_000;
let termCharCount = 0;          // 终端 DOM 当前字符数（免每次 flush 序列化整个 DOM 的开销）

// ---------------------------------------------------------------- 通用工具

function stripAnsi(s) {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")  // OSC（窗口标题等）
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")          // CSI（颜色/光标等）
    .replace(/\x1b[@-Z\\-_]/g, "");                     // 其余 ESC 序列
    // 注意：\r、\b、\x07 等行编辑控制字符不在这里处理，交给 feedTerm 做真正的终端仿真
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function fmtSize(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + " MB";
  return (n / 1024 / 1024 / 1024).toFixed(2) + " GB";
}

function joinPath(base, name) {
  if (base.endsWith("/")) return base + name;
  return base + "/" + name;
}

function parentPath(p) {
  if (p.length > 1) {
    const idx = p.replace(/\/$/, "").lastIndexOf("/");
    return idx <= 0 ? "/" : p.slice(0, idx);
  }
  return p;
}

function esc(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ---------------------------------------------------------------- 事件监听

listen("ssh-data", (e) => {
  const s = sessions.get(e.payload.id);
  if (!s) return;
  if (!s.ansi) s.ansi = newAnsiState();
  const segs = ansiSplit(s.ansi, s.dec.decode(b64ToBytes(e.payload.data), { stream: true }));
  const { appended, edited } = feedTerm(s, segs);
  let trimmed = false;
  if (s.termText.length > TERM_TXT_MAX) { s.termText = s.termText.slice(-TERM_TXT_KEEP); trimmed = true; s.termHtml = ""; }
  if (activeId === s.id) {
    if (edited || trimmed) {
      // 缓冲被退格/覆盖修改过：丢弃未刷新的增量，整段重渲染（历史颜色退化为纯文本）
      pendingSegs = [];
      s.termHtml = "";
      term.textContent = s.termText;
      termCharCount = s.termText.length;
      mountCaret();
      term.scrollTop = term.scrollHeight;
    } else if (appended.length) {
      appendTermDom(appended);
    }
  } else if (paneMode > 1 && paneSlots.includes(s.id)) {
    // 多窗格模式：非焦点窗格的会话也在实时渲染（只读视图）
    const view = paneViewEl(paneSlots.indexOf(s.id));
    if (edited || trimmed) {
      s.termHtml = "";
      if (view) { view.textContent = s.termText; s.viewChars = s.termText.length; }
    } else if (appended.length && view) {
      const html = renderSegsInto(view, appended);
      for (const seg of appended) s.viewChars = (s.viewChars || 0) + seg.text.length;
      if (s.viewChars > TERM_TXT_MAX) s.viewChars = trimElNodes(view, s.viewChars);   // 后台视图同样封顶
      s.termHtml = (s.termHtml || "") + html;
      if (s.termHtml.length > TERM_HTML_MAX) s.termHtml = "";   // 快照超限：退化纯文本
    }
    if (view) view.scrollTop = view.scrollHeight;
  }
});

// ---------------------------------------------------------------- ANSI 颜色渲染（SGR → 彩色 span）
// 文件夹/可执行文件变色需要两端配合：TERM=xterm-256color 等支持颜色的类型时，
// 服务器 ls --color 才会下发 ANSI 颜色码（dircolors：目录 01;34 蓝、可执行 01;32 绿），
// 客户端再把 SGR 序列渲染成彩色 span。

const ANSI_PALETTE = [
  "#000000", "#cd3131", "#0dbc79", "#e5e510", "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5",
  "#666666", "#f14c4c", "#23d18b", "#f5f543", "#3b8eea", "#d670d6", "#29b8db", "#ffffff",
];
function ansiColor(n) {
  if (n < 16) return ANSI_PALETTE[n];
  if (n < 232) {                     // 6×6×6 色立方
    const c = [0, 95, 135, 175, 215, 255];
    n -= 16;
    return `rgb(${c[Math.floor(n / 36)]},${c[Math.floor((n % 36) / 6)]},${c[n % 6]})`;
  }
  const v = 8 + (n - 232) * 10;      // 24 级灰阶
  return `rgb(${v},${v},${v})`;
}

function newAnsiState() {
  return { pend: "", fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, invert: false };
}

// 当前 SGR 状态 → CSS 片段（null 表示无样式、走主题默认色）
function sgrCss(st) {
  let fg = st.fg, bg = st.bg;
  if (st.invert) {                   // 反显：前景背景互换，缺省侧用主题变量
    const f = bg === null ? "var(--term-bg)" : bg;
    const b = fg === null ? "var(--term-text)" : fg;
    fg = f; bg = b;
  }
  const parts = [];
  if (fg !== null) parts.push("color:" + fg);
  if (bg !== null) parts.push("background:" + bg);
  if (st.bold) parts.push("font-weight:700");
  if (st.dim) parts.push("opacity:0.55");
  if (st.italic) parts.push("font-style:italic");
  if (st.underline) parts.push("text-decoration:underline");
  return parts.length ? parts.join(";") : null;
}

// 应用一段 SGR 参数（ESC[ ... m）
function applySgr(st, params) {
  const a = params.length && params[0] !== "" ? params : ["0"];
  for (let i = 0; i < a.length; i++) {
    const n = a[i] === "" ? 0 : parseInt(a[i], 10) || 0;
    if (n === 0) { st.fg = st.bg = null; st.bold = st.dim = st.italic = st.underline = st.invert = false; }
    else if (n === 1) st.bold = true;
    else if (n === 2) st.dim = true;
    else if (n === 3) st.italic = true;
    else if (n === 4) st.underline = true;
    else if (n === 7) st.invert = true;
    else if (n === 22) { st.bold = false; st.dim = false; }
    else if (n === 23) st.italic = false;
    else if (n === 24) st.underline = false;
    else if (n === 27) st.invert = false;
    else if (n >= 30 && n <= 37) st.fg = ansiColor(n - 30);
    else if (n === 39) st.fg = null;
    else if (n >= 40 && n <= 47) st.bg = ansiColor(n - 40);
    else if (n === 49) st.bg = null;
    else if (n >= 90 && n <= 97) st.fg = ansiColor(n - 90 + 8);
    else if (n >= 100 && n <= 107) st.bg = ansiColor(n - 100 + 8);
    else if (n === 38 || n === 48) {           // 扩展色：38;5;n（256 色）/ 38;2;r;g;b（真彩）
      const isFg = n === 38;
      const mode = parseInt(a[++i], 10) || 0;
      if (mode === 5) {
        const c = ansiColor(parseInt(a[++i], 10) || 0);
        if (isFg) st.fg = c; else st.bg = c;
      } else if (mode === 2) {
        const col = `rgb(${parseInt(a[++i], 10) || 0},${parseInt(a[++i], 10) || 0},${parseInt(a[++i], 10) || 0})`;
        if (isFg) st.fg = col; else st.bg = col;
      }
    }
  }
}

// 原始文本 → [{text, css}] 纯文本段序列（相邻同样式合并；不完整序列残留到 st.pend）
function ansiSplit(st, text) {
  let out = st.pend + text;
  st.pend = "";
  const segs = [];
  let cur = "";
  let curCss = sgrCss(st);
  const flush = () => {
    if (!cur) return;
    const last = segs[segs.length - 1];
    if (last && last.css === curCss) last.text += cur;
    else segs.push({ text: cur, css: curCss });
    cur = "";
  };
  let i = 0;
  while (i < out.length) {
    const ch = out[i];
    if (ch !== "\x1b") { cur += ch; i++; continue; }
    flush();                      // 先落盘当前样式段（cur 是用旧样式攒的），序列可能改变样式
    const c2 = out[i + 1];
    if (c2 === undefined) { flush(); st.pend = "\x1b"; return segs; }
    if (c2 === "[") {                                  // CSI
      let j = i + 2, term = -1;
      while (j < out.length) {
        const cj = out[j];
        if (cj >= "@" && cj <= "~") { term = j; break; }
        if (!((cj >= "0" && cj <= "9") || cj === ";" || cj === "?" || (cj >= " " && cj <= "/"))) { term = j; break; }
        j++;
      }
      if (term === -1) { flush(); st.pend = out.slice(i); return segs; }
      if (out[term] === "m") applySgr(st, out.slice(i + 2, term).split(";"));
      curCss = sgrCss(st);
      i = term + 1;
    } else if (c2 === "]") {                           // OSC（窗口标题等）：吞到 BEL / ST
      const bel = out.indexOf("\x07", i + 2);
      const stc = out.indexOf("\x1b\\", i + 2);
      if (bel === -1 && stc === -1) { flush(); st.pend = out.slice(i); return segs; }
      i = bel !== -1 && (stc === -1 || bel < stc) ? bel + 1 : stc + 2;
    } else if (c2 >= "@" && c2 <= "_") {
      i += 2;                                          // 两字符 ESC 序列
    } else if (c2 >= " " && c2 <= "/") {               // 中间字节序列（如 ESC ( B）
      let j = i + 2;
      while (j < out.length && out[j] >= " " && out[j] <= "/") j++;
      if (j >= out.length || out[j] < "@" || out[j] > "~") { flush(); st.pend = out.slice(i); return segs; }
      i = j + 1;
    } else {
      i++;                                             // 非法：吞 ESC
    }
  }
  flush();
  return segs;
}

// ---------------------------------------------------------------- 行编辑处理（简化终端仿真）
// bash 退格回显的是「\b 空格 \b」三连（净效果=擦除1字符），Tab 补齐/进度条用 \r 回行首重绘。
// feedTerm 把这些控制字符真正作用到缓冲上，而不是原样显示成乱码。
// 输入为 ansiSplit 的分段 [{text, css}]：净新增字符携带各自样式，供彩色增量渲染。

function feedTerm(s, segs) {
  let buf = s.termText;
  const appended = [];                     // [{text, css}] 净新增段
  let edited = false;
  const pushCh = (ch, css) => {
    const last = appended[appended.length - 1];
    if (last && last.css === css) last.text += ch;
    else appended.push({ text: ch, css });
  };

  const cutLine = () => {                  // \r：清除当前行（后续字符覆盖重写）
    const nl = buf.lastIndexOf("\n");
    if (buf.length > nl + 1) { buf = buf.slice(0, nl + 1); return true; }
    return false;
  };
  const backOne = () => {                  // \b：删除当前行最后一个字符
    const nl = buf.lastIndexOf("\n");
    if (buf.length > nl + 1) { buf = buf.slice(0, -1); return true; }
    return false;
  };

  for (const seg of segs) {
    for (const ch of seg.text) {
      if (s.pendingCR) {                   // 上一字符是 \r：\n 则普通换行，否则覆盖清行
        s.pendingCR = false;
        if (ch === "\n") { buf += "\n"; pushCh("\n", seg.css); continue; }
        if (cutLine()) edited = true;
      }
      if (ch === "\b") {
        if (backOne()) edited = true;
      } else if (ch === "\r") {
        s.pendingCR = true;                // 悬置到下一字符（可跨数据块）
      } else if (ch === "\n" || ch === "\t" || (ch >= " " && ch !== "\x7f")) {
        buf += ch;
        pushCh(ch, seg.css);
      }
      // 其余 C0 控制字符（\x07 响铃、\x0b、\x0c、DEL 等）直接丢弃
    }
  }
  s.termText = buf;
  return { appended, edited };
}

listen("ssh-info", (e) => {
  const p = e.payload;
  // 有 id 且属于某会话：写入该会话缓冲；无 id：仅全局状态
  if (p.id != null) {
    const s = sessions.get(p.id);
    if (s) {
      const line = `\n[${p.time}] ${p.text}\n`;
      s.termText += line;
      if (activeId === s.id) appendTerm(line);
    }
  }
  if (p.level === "error" && p.id != null) {
    const s = sessions.get(p.id);
    if (s) s.closed = true;
    renderTabs();
    renderPanes();   // 多窗格模式：更新窗格标题（已断开标记）
  }
  showStatus();
});

listen("ssh-closed", (e) => {
  const s = sessions.get(e.payload.id);
  if (s) s.closed = true;
  invoke("sysmon_stop", { id: e.payload.id }).catch(() => {});
  if (e.payload.id === activeId) $("sysbar").hidden = true;
  renderTabs();
  renderPanes();     // 多窗格模式：更新窗格标题（已断开标记）
  showStatus();
});

listen("sftp-progress", (e) => {
  const p = e.payload;
  if (p.total > 0) {
    const pct = Math.min(100, Math.round((p.transferred / p.total) * 100));
    stProgress.textContent = `${p.file}  ${fmtSize(p.transferred)}/${fmtSize(p.total)} (${pct}%)`;
  }
});

listen("sysmon-data", (e) => {
  const s = sessions.get(e.payload.id);
  if (!s || s.closed) return;
  const text = new TextDecoder().decode(b64ToBytes(e.payload.data));
  s.sysParsed = parseSysmon(s, text);
  if (activeId === s.id) renderSysbar(s);
});

// ---------------------------------------------------------------- 服务器状态条
// 远端脚本每秒输出一行 "S|主机名|CPU计数|内存kB|网卡累计字节|运行秒数|TCP本地端口(hex)|用户|挂载点:使用率"，
// 这里解析并用相邻两次采样差分计算 CPU 占用与网速。

function sysmonPrefOn() { return $("ck-sysmon").checked; }

function parseSysmon(s, text) {
  const f = text.split("|");
  if (f[0] !== "S" || f.length < 9) return null;
  const cpu = f[2].trim().split(/\s+/).map(Number);
  let cpuPct = null;
  if (cpu.length >= 5 && s.sysPrev && s.sysPrev.cpu.length >= 5) {
    const dt = cpu.reduce((a, b) => a + b, 0) - s.sysPrev.cpu.reduce((a, b) => a + b, 0);
    const di = (cpu[3] + cpu[4]) - (s.sysPrev.cpu[3] + s.sysPrev.cpu[4]);
    if (dt > 0) cpuPct = Math.max(0, Math.min(100, Math.round((1 - di / dt) * 100)));
  }
  const mem = f[3].trim().split(/\s+/).map(Number);   // kB：总量 可用
  const net = f[4].trim().split(/\s+/).map(Number);   // 累计字节：收 发
  let downMbps = null, upMbps = null;
  if (net.length === 2 && s.sysPrev && s.sysPrev.net.length === 2) {
    const dtSec = (Date.now() - s.sysPrev.at) / 1000;
    if (dtSec > 0.2) {
      downMbps = Math.max(0, ((net[0] - s.sysPrev.net[0]) * 8) / 1e6 / dtSec);
      upMbps = Math.max(0, ((net[1] - s.sysPrev.net[1]) * 8) / 1e6 / dtSec);
    }
  }
  s.sysPrev = { cpu, net, at: Date.now() };
  // 历史（悬浮折线图用）：每会话保留最近 30 个采样（2s × 30 ≈ 1 分钟）
  const memPct = mem[0] > 0 ? Math.round(((mem[0] - mem[1]) / mem[0]) * 1000) / 10 : null;
  s.sysHist = s.sysHist || { cpu: [], mem: [] };
  s.sysHist.cpu.push(cpuPct);
  s.sysHist.mem.push(memPct);
  if (s.sysHist.cpu.length > 30) s.sysHist.cpu.shift();
  if (s.sysHist.mem.length > 30) s.sysHist.mem.shift();
  // TCP：按本地端口统计 ESTABLISHED 数（服务端口视角，如 22/6000）
  const ports = {};
  for (const p of f[6].trim().split(/\s+/).filter(Boolean)) {
    const dec = parseInt(p, 16);
    if (dec > 0) ports[dec] = (ports[dec] || 0) + 1;
  }
  let connsTotal = 0;
  const connParts = Object.entries(ports)
    .sort((a, b) => b[0] - a[0])
    .map(([p, n]) => { connsTotal += n; return `${n} (port ${p})`; });
  const conns = connParts.join(", ");
  // 用户："root x2 srv x1" -> "root (x2) srv (x1)"
  const uTok = f[7].trim().split(/\s+/).filter(Boolean);
  const users = uTok.length
    ? uTok.reduce((acc, t, i) => (i % 2 === 0 ? acc : (acc.push(`${uTok[i - 1]} (${t})`), acc)), []).join(" ")
    : "";
  return {
    host: f[1],
    cpuPct,
    memUsed: (mem[0] - mem[1]) / 1048576,
    memTotal: mem[0] / 1048576,
    downMbps,
    upMbps,
    conns,
    connsTotal,
    users,
    upSec: Number(f[5]) || 0,
    disks: f[8].trim().split(/\s+/).filter(Boolean),
  };
}

function fmtUp(sec) {
  const d = Math.floor(sec / 86400);
  if (d >= 1) return `${d} days`;
  const h = Math.floor(sec / 3600);
  if (h >= 1) return `${h} h`;
  return `${Math.floor(sec / 60)} min`;
}

// ---------------------------------------------------------------- 状态条悬浮折线图（CPU / 内存，最近 1 分钟）

let sysTipEl = null;      // 浮层元素（惰性创建，挂在 body 上）
let sysHover = null;      // 当前悬浮项 { kind: 'cpu' | 'mem' }；重渲染后据此重新挂接

function ensureSysTip() {
  if (!sysTipEl) {
    sysTipEl = document.createElement("div");
    sysTipEl.id = "sys-tip";
    sysTipEl.hidden = true;
    document.body.appendChild(sysTipEl);
  }
  return sysTipEl;
}

function hideSysTip() {
  sysHover = null;
  if (sysTipEl) sysTipEl.hidden = true;
}

// 采样序列 → 内联 SVG 折线（0–100% 标度；null 采样断开跳过）
function sysSparkSvg(vals, color) {
  const W = 220, H = 64, P = 5;
  const idx = vals.map((v, i) => (v == null ? null : i)).filter((v) => v !== null);
  if (idx.length < 2) return "";
  const x = (i) => P + (i / Math.max(1, vals.length - 1)) * (W - 2 * P);
  const y = (v) => H - P - (Math.max(0, Math.min(100, v)) / 100) * (H - 2 * P);
  const pts = idx.map((i) => `${x(i).toFixed(1)},${y(vals[i]).toFixed(1)}`).join(" ");
  const last = vals[idx[idx.length - 1]];
  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">` +
    `<line x1="${P}" y1="${H - P}" x2="${W - P}" y2="${H - P}" stroke="rgba(128,128,128,.35)" stroke-width="1"/>` +
    `<line x1="${P}" y1="${P}" x2="${W - P}" y2="${P}" stroke="rgba(128,128,128,.2)" stroke-width="1" stroke-dasharray="3,3"/>` +
    `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round"/>` +
    `<text x="${W - P}" y="${P + 10}" text-anchor="end" font-size="11" fill="${color}">${last}%</text>` +
    `</svg>`;
}

function showSysTip(kind, s, anchor) {
  sysHover = { kind };
  const t = ensureSysTip();
  const hist = s.sysHist || { cpu: [], mem: [] };
  const vals = kind === "cpu" ? hist.cpu : hist.mem;
  const label = kind === "cpu" ? "CPU 占用 · 最近 1 分钟" : "内存占用 · 最近 1 分钟";
  const svg = sysSparkSvg(vals, kind === "cpu" ? "#3b8eea" : "#0dbc79");
  t.innerHTML = `<div class="tip-title">${label}（${vals.filter((v) => v != null).length} 个采样）</div>` +
    (svg || `<div class="tip-empty">采样不足，稍等片刻…</div>`);
  t.hidden = false;
  const r = anchor.getBoundingClientRect();
  t.style.left = Math.max(4, Math.round(r.left)) + "px";
  t.style.top = Math.max(4, Math.round(r.top - t.offsetHeight - 6)) + "px";
}

function renderSysbar(s) {
  const bar = $("sysbar");
  // 开关关闭：状态条整体从界面去掉（清空内容并隐藏），重新打开后随下一秒数据再显示
  if (!sysmonPrefOn()) { bar.innerHTML = ""; bar.hidden = true; return; }
  const d = s && !s.closed ? s.sysParsed : null;
  if (!d) { bar.hidden = true; return; }
  // 每秒重渲染；保留用户已滚动的位置
  const oldScroll = bar.children[1] ? bar.children[1].scrollLeft : 0;
  bar.innerHTML = "";
  const mk = (tag, cls, html) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (html) el.innerHTML = html;
    return el;
  };
  const item = (html) => { const el = mk("span", "sys-item", html); scroll.appendChild(el); return el; };
  const left = mk("button", "cb-arrow");
  left.id = "sys-left"; left.textContent = "◀"; left.title = "向左滑动";
  const scroll = mk("div");
  scroll.id = "sysbar-scroll";
  const right = mk("button", "cb-arrow");
  right.id = "sys-right"; right.textContent = "▶"; right.title = "向右滑动";
  item(`🖥️ <span class="sys-host">${esc(d.host)}</span>`);
  // CPU/内存：悬浮弹出最近 1 分钟的历史折线图
  const cpuEl = item(`🧮 ${d.cpuPct === null ? "…" : d.cpuPct + "%"}`);
  cpuEl.title = "CPU 占用（悬浮显示最近 1 分钟折线图）";
  cpuEl.onmouseenter = () => showSysTip("cpu", s, cpuEl);
  cpuEl.onmouseleave = hideSysTip;
  const memEl = item(`📊 ${d.memUsed.toFixed(2)} GB / ${d.memTotal.toFixed(2)} GB`);
  memEl.title = "内存占用（悬浮显示最近 1 分钟折线图）";
  memEl.onmouseenter = () => showSysTip("mem", s, memEl);
  memEl.onmouseleave = hideSysTip;
  item(`⬆ ${d.upMbps === null ? "…" : d.upMbps.toFixed(2)} Mb/s`);
  item(`⬇ ${d.downMbps === null ? "…" : d.downMbps.toFixed(2)} Mb/s`);
  // 连接：只显示总数，按端口的明细悬浮显示
  if (d.conns) {
    const el = item(`🔗 ${d.connsTotal}`);
    el.title = `TCP 连接（按本地端口）\n${d.conns}`;
  }
  if (d.users) item(`👤 ${esc(d.users)}`);
  item(`⏱ ${fmtUp(d.upSec)}`);
  // 磁盘：只显示用量最高的挂载点（≥90% 标红），全部挂载点悬浮显示
  const dparts = d.disks
    .map((m) => { const i = m.lastIndexOf(":"); return i > 0 ? [m.slice(0, i), m.slice(i + 1)] : null; })
    .filter(Boolean);
  if (dparts.length) {
    const worst = dparts.reduce((a, b) => (parseInt(b[1]) > parseInt(a[1]) ? b : a));
    const hot = parseInt(worst[1]) >= 90;
    const el = item(`💾 ${hot ? '<span class="sys-warn">' : ""}${esc(worst[0])}: ${esc(worst[1])}${hot ? "</span>" : ""}`);
    el.title = `磁盘挂载点用量（共 ${dparts.length} 个）\n` + dparts.map(([mp, p]) => `${mp}: ${p}`).join("   ");
  }
  bar.appendChild(left); bar.appendChild(scroll); bar.appendChild(right);
  // 悬浮中的 CPU/内存折线图：重渲染后重新挂到新元素上（保持图表跟随每 2s 采样更新）
  if (sysHover) showSysTip(sysHover.kind, s, sysHover.kind === "cpu" ? cpuEl : memEl);
  // 结构固定为 [◀][滚动区][▶]
  const syncArrows = () => {
    const max = scroll.scrollWidth - scroll.clientWidth;
    const canScroll = max > 2;
    // 箭头始终显示（不超宽或已在端点时变暗提示），避免“看不到箭头”的困惑
    left.style.opacity = canScroll && scroll.scrollLeft > 2 ? "1" : "0.35";
    right.style.opacity = canScroll && scroll.scrollLeft < max - 2 ? "1" : "0.35";
  };
  left.onclick = () => scroll.scrollBy({ left: -160, behavior: "smooth" });
  right.onclick = () => scroll.scrollBy({ left: 160, behavior: "smooth" });
  scroll.addEventListener("scroll", syncArrows);
  // 按住拖动横向滚动（拖动后抑制误触点击）
  let dragging = false, dragX = 0, dragLeft = 0, moved = false;
  scroll.addEventListener("pointerdown", (ev) => {
    dragging = true; moved = false; dragX = ev.clientX; dragLeft = scroll.scrollLeft;
  });
  scroll.addEventListener("pointermove", (ev) => {
    if (!dragging) return;
    const dx = ev.clientX - dragX;
    if (Math.abs(dx) > 4) moved = true;
    scroll.scrollLeft = dragLeft - dx;
  });
  const endDrag = () => { dragging = false; };
  scroll.addEventListener("pointerup", endDrag);
  scroll.addEventListener("pointerleave", endDrag);
  scroll.addEventListener("click", (ev) => {
    if (moved) { ev.stopPropagation(); moved = false; }
  }, true);
  syncArrows();
  scroll.scrollLeft = oldScroll;
  bar.hidden = false;
}

// ---------------------------------------------------------------- 终端 DOM

// ---------------------------------------------------------------- 关键词高亮（网络设备 CLI 风格）
// 其他终端（SecureCRT 等）会把 error/enable/disable/info/debug/IP 地址等词着色。
// 仅对服务器未下发样式的纯文本生效（不覆盖 ls --color 等服务端颜色）。
// 组 1=红(错误/关闭) 组 2=绿(启用/成功) 组 3=黄(调试/警告) 组 4=蓝(信息) 组 5=青(IPv4)
const KW_RE = /\b(error|failed|fail|failure|could|unable|invalid|cannot|denied|reject|disable|disabled|down|shutdown|no)\b|\b(enable|enabled|active|success|ok|up|permit|allow|accept|online|yes)\b|\b(debug|warning|warn)\b|\b(info)\b|(\b\d{1,3}(?:\.\d{1,3}){3}\b)/gi;
const KW_COLORS = ["#cd3131", "#0dbc79", "#e5e510", "#3b8eea", "#29b8db"];
function kwMatchColor(m) {
  for (let g = 1; g <= 5; g++) {
    if (m[g] !== undefined) return KW_COLORS[g - 1];
  }
  return KW_COLORS[4];
}

// 输出缓冲：数据块先攒起来，按帧批量写入 DOM。
// 直接拼 DOM 每次都要整段重排，数据洪流时 O(n²) 会卡死 UI
// pendingSegs: [{text, css}]，css=null 时走纯文本节点
let pendingSegs = [];
let termFlushScheduled = false;

// 把段落渲染进 el（彩色 span / 关键词着色 / 纯文本节点），返回等价 html（供 termHtml 快照累积）
function renderSegsInto(el, segs) {
  let html = "";
  const emitText = (t) => { el.appendChild(document.createTextNode(t)); html += esc(t); };
  const emitKw = (t, color) => {
    const kw = document.createElement("span");
    kw.style.cssText = "color:" + color;
    kw.textContent = t;
    el.appendChild(kw);
    html += `<span style="color:${color}">${esc(t)}</span>`;
  };
  for (const seg of segs) {
    if (seg.css) {
      const sp = document.createElement("span");
      sp.style.cssText = seg.css;
      sp.textContent = seg.text;
      el.appendChild(sp);
      html += `<span style="${seg.css}">${esc(seg.text)}</span>`;
    } else {
      // 纯文本段：按网络 CLI 关键词拆分着色（error/enable/no/IP 地址等）
      KW_RE.lastIndex = 0;
      let last = 0, m;
      while ((m = KW_RE.exec(seg.text)) !== null) {
        if (m.index > last) emitText(seg.text.slice(last, m.index));
        emitKw(m[0], kwMatchColor(m));
        last = m.index + m[0].length;
      }
      if (last < seg.text.length) emitText(seg.text.slice(last));
    }
  }
  return html;
}

function flushTerm() {
  termFlushScheduled = false;
  if (!pendingSegs.length) return;
  const segs = pendingSegs;
  pendingSegs = [];
  const nearBottom = term.scrollTop + term.clientHeight >= term.scrollHeight - 60;
  const html = renderSegsInto(term, segs);
  for (const seg of segs) termCharCount += seg.text.length;
  // 会话彩色历史快照（切换标签 / 恢复显示用；超限/截断时退化为纯文本）
  const s = sessions.get(activeId);
  if (s) {
    s.termHtml = (s.termHtml || "") + html;
    if (s.termHtml.length > TERM_HTML_MAX) s.termHtml = "";
  }
  if (termCharCount > TERM_TXT_MAX) {
    termCharCount = trimElNodes(term, termCharCount);
    if (s) s.termHtml = "";
  }
  mountCaret();   // 光标保持在内容末尾
  if (nearBottom) term.scrollTop = term.scrollHeight;
}

// 逐节点移除 el 最旧内容到 keepChars：避免 textContent 序列化整棵 DOM 的大字符串
// （数据洪水时反复全 DOM 序列化是渲染进程内存暴涨主因之一）；保留较新内容的彩色 span
function trimElNodes(el, count) {
  let removed = 0;
  while (count - removed > TERM_TXT_KEEP) {
    const n = el.firstChild;
    if (!n) break;
    removed += (n.textContent || "").length;
    n.remove();
  }
  return count - removed;
}

function appendTermDom(segs) {
  for (const seg of segs) pendingSegs.push(seg);
  if (!termFlushScheduled) {
    termFlushScheduled = true;
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(flushTerm);
    } else {
      setTimeout(flushTerm, 16);
    }
  }
}

// 纯文本便捷入口（提示行等无颜色内容）
function appendTerm(text) {
  appendTermDom([{ text, css: null }]);
}

// ---------------------------------------------------------------- 多窗格布局（视图菜单：单/双/四窗格）
// paneSlots[i] = 会话 id 或 "home"；焦点窗格持有真实 #term-panel，其余窗格为只读视图。
// 切换模式时按连接打开顺序填入 1/2/3/4 号窗格，多出的窗格显示首页占位（点击进首页，
// 首页新开的连接自动顺序填入空闲窗格）。

const PANE_MENU = [[1, "mi-pane-1", "单窗格"], [2, "mi-pane-2", "双窗格（左右）"], [4, "mi-pane-4", "四窗格（四宫格）"]];
// 终端面板与按钮容器：加载时缓存引用（renderPanes 会把它们移出文档，之后再 getElementById 会得到 null）
const termPanelEl = $("term-panel");
const termHeadBtnsEl = $("term-head-btns");
let paneMode = [1, 2, 4].includes(parseInt(localStorage.getItem("pane_mode"))) ? parseInt(localStorage.getItem("pane_mode")) : 1;
let paneSlots = [];   // 每个窗格显示的会话 id 或 "home"
let paneFocus = 0;    // 焦点窗格下标

// ---------------------------------------------------------------- 同步输入（广播）
// 用户手动开关：开启后，在焦点终端敲入/粘贴的按键与命令同时发送到
// 其他窗格中的所有会话执行（MobaXterm 批量输入风格）；关闭则只在焦点会话执行。
// 仅双/四窗格模式显示开关；状态持久化到 localStorage。

let broadcastOn = localStorage.getItem("pane_broadcast") === "1";
const broadcastBtn = $("btn-broadcast");

function updateBroadcastBtn() {
  if (!broadcastBtn) return;
  broadcastBtn.hidden = paneMode <= 1;
  broadcastBtn.classList.toggle("on", broadcastOn);
  broadcastBtn.textContent = broadcastOn ? "✓ 同步输入" : "同步输入";
  broadcastBtn.title = broadcastOn
    ? "同步输入已开启：在焦点终端敲入的命令会同时发送到其他窗格中的所有会话执行。点击关闭"
    : "开启同步输入：在焦点终端敲入的命令同时发送到其他窗格中的所有会话执行（仅当前窗格布局内的会话）";
}

// 广播目标：当前窗格布局中（除焦点会话外）的已连接会话
function bcastTargets() {
  if (!broadcastOn || paneMode <= 1) return [];
  const ids = [];
  for (const sid of paneSlots) {
    if (typeof sid !== "number" || sid === activeId) continue;
    const s = sessions.get(sid);
    if (s && !s.closed) ids.push(sid);
  }
  return ids;
}

if (broadcastBtn) broadcastBtn.onclick = () => {
  broadcastOn = !broadcastOn;
  localStorage.setItem("pane_broadcast", broadcastOn ? "1" : "0");
  updateBroadcastBtn();
  renderPanes();   // 刷新各窗格标题的 ⟪同步⟫ 徽标
  term.focus();
};

function refillPanes() {
  // 按连接打开顺序重排：已打开的连接依次占 1..N 号窗格，多出的窗格为 home
  const openIds = [...sessions.keys()];
  paneSlots = [];
  for (let i = 0; i < paneMode; i++) paneSlots.push(openIds[i] !== undefined ? openIds[i] : "home");
  if (paneFocus >= paneMode) paneFocus = 0;
}

function syncPaneMenu() {
  for (const [m, id, label] of PANE_MENU) {
    const el = $(id);
    if (el) el.textContent = (m === paneMode ? "● " : "○ ") + label;
  }
}

function setPaneMode(m) {
  if (m === paneMode) { syncPaneMenu(); return; }
  paneMode = m;
  localStorage.setItem("pane_mode", String(m));
  refillPanes();
  syncPaneMenu();
  const first = paneSlots[paneFocus];
  activateTab(typeof first === "number" ? first : "home");
}

// 保证 id 有窗格：已在窗格中则聚焦它，否则占用第一个空闲窗格（无空闲则占用焦点窗格）
function syncPaneSlots(id) {
  let idx = paneSlots.indexOf(id);
  if (idx === -1) {
    idx = paneSlots.indexOf("home");
    if (idx === -1) idx = paneFocus;
    paneSlots[idx] = id;
  }
  paneFocus = idx;
}

function focusPane(i) {
  if (i === paneFocus) return;
  flushTerm();
  paneFocus = i;
  const sid = paneSlots[i];
  activateTab(typeof sid === "number" ? sid : "home");
}

// 找到第 idx 个窗格的只读终端视图元素（children 遍历，避免依赖 querySelector 子树）
function paneViewEl(idx) {
  const pane = $("pane-grid").children[idx];
  if (!pane) return null;
  for (const c of pane.children) {
    if (String(c.className || "").includes("pane-body")) {
      for (const d of c.children) {
        if (String(d.className || "").includes("term-pane-view")) return d;
      }
    }
  }
  return null;
}

function renderPanes() {
  const grid = $("pane-grid");
  // 注意：term-panel 会被移动/摘出文档（detached），getElementById 对 detached 元素返回 null，
  // 必须用模块顶层缓存的引用（元素一旦取得，脱离文档后引用依然有效）
  const tp = termPanelEl;
  const headBtns = termHeadBtnsEl;
  grid.dataset.mode = String(paneMode);
  grid.innerHTML = "";
  // 多窗格模式隐藏终端上方的标签列表；但在全屏首页时保留（否则从首页无法回到窗格视图）
  $("tabbar").classList.toggle("pane-hidden", paneMode > 1 && activeId !== "home");
  while (paneSlots.length < paneMode) paneSlots.push("home");
  paneSlots.length = paneMode;
  if (paneFocus >= paneMode) paneFocus = 0;

  let placedTp = false;
  for (let i = 0; i < paneMode; i++) {
    const pane = document.createElement("div");
    pane.className = "pane" + (i === paneFocus ? " focused" : "");
    pane.dataset.idx = String(i);
    const sid = paneSlots[i];
    const s = typeof sid === "number" ? sessions.get(sid) : null;

    // 窗格头：会话描述 + 关闭按钮（单窗格模式下隐藏，外观与旧版一致）
    const head = document.createElement("div");
    head.className = "pane-head";
    const title = document.createElement("span");
    title.className = "pane-title";
    title.textContent = s ? s.desc + (s.closed ? "（已断开）" : "") : "首页";
    if (broadcastOn && paneMode > 1 && s && !s.closed) {
      title.textContent += " ⟪同步⟫";   // 同步输入开启时标记广播目标窗格
    }
    head.appendChild(title);
    if (s) {
      const x = document.createElement("span");
      x.className = "pane-close";
      x.textContent = "✕";
      x.title = "关闭会话";
      x.onclick = (ev) => { ev.stopPropagation(); closeSession(sid); };
      head.appendChild(x);
    }
    pane.appendChild(head);

    const body = document.createElement("div");
    body.className = "pane-body";
    if (i === paneFocus && s) {
      // 焦点窗格：移入真实终端面板（含输入/选中/右键等全部交互）
      body.appendChild(tp);
      tp.hidden = false;
      placedTp = true;
      if (paneMode > 1) {
        // 多窗格模式：终端面板自己的标题条隐藏，按钮移到窗格头
        if (headBtns && headBtns.parentElement !== head) head.appendChild(headBtns);
      }
    } else if (s) {
      // 非焦点窗格：只读终端视图（后台数据持续写入）
      const view = document.createElement("pre");
      view.className = "term-pane-view";
      if (s.termHtml) view.innerHTML = s.termHtml;
      else view.textContent = s.termText;
      s.viewChars = s.termText.length;   // 视图字符计数（洪水截断用）
      view.scrollTop = view.scrollHeight;
      body.appendChild(view);
    } else {
      // 首页占位窗格：点击进首页；未显示的溢出会话可点选换入
      const ph = document.createElement("div");
      ph.className = "pane-home";
      const logo = document.createElement("div");
      logo.className = "ph-logo";
      logo.textContent = ">_";
      ph.appendChild(logo);
      const t1 = document.createElement("div");
      t1.className = "ph-title";
      t1.textContent = "空闲窗格";
      ph.appendChild(t1);
      const overflow = [...sessions.keys()].filter((sid2) => !paneSlots.includes(sid2));
      for (const sid2 of overflow) {
        const so = sessions.get(sid2);
        const row = document.createElement("div");
        row.className = "ph-session";
        row.textContent = ` Terminal  ${so ? so.desc : sid2}`;
        row.onclick = (ev) => { ev.stopPropagation(); activateTab(sid2); };
        ph.appendChild(row);
      }
      const hint = document.createElement("div");
      hint.className = "ph-hint";
      hint.textContent = "点击打开首页连接，新连接自动显示在此窗格";
      ph.appendChild(hint);
      ph.onclick = () => activateTab("home");
      body.appendChild(ph);
    }
    pane.appendChild(body);
    if (i !== paneFocus) pane.onclick = () => focusPane(i);
    grid.appendChild(pane);
  }
  if (!placedTp) tp.hidden = true;
  // 单窗格模式：按钮容器归位到终端面板自己的标题条
  if (paneMode === 1 && headBtns) {
    const panelHead = tp.children[0];
    if (panelHead && String(panelHead.className || "").includes("panel-head")) {
      panelHead.appendChild(headBtns);
    }
  }
  updateBroadcastBtn();
}

// ---------------------------------------------------------------- 标签栏

// 标签拖动排序：首页固定最左不可拖；会话标签可拖动，按鼠标相对目标标签中点的
// 位置决定插入到目标之前/之后。顺序存于 sessions Map（插入序），
// 同时决定多窗格模式按连接顺序填充窗格的次序。
let dragTabId = null;   // 正在拖动的会话 id（同文档内传递，无需 dataTransfer）

function moveSession(srcId, dstId, before) {
  const entries = [...sessions.entries()];
  if (entries.findIndex(([id]) => id === srcId) === -1) return;
  if (entries.findIndex(([id]) => id === dstId) === -1) return;
  if (srcId === dstId) return;
  const [moved] = entries.splice(entries.findIndex(([id]) => id === srcId), 1);
  let to = entries.findIndex(([id]) => id === dstId);   // 摘出后重算目标下标
  if (!before) to += 1;
  entries.splice(to, 0, moved);
  sessions.clear();
  for (const [k, v] of entries) sessions.set(k, v);
}

function renderTabs() {
  tabbar.innerHTML = "";
  // 首页标签（固定在最左，不参与拖动）
  const homeTab = document.createElement("div");
  homeTab.className = "tab" + (activeId === "home" ? " active" : "");
  homeTab.innerHTML = `<span class="tab-label">🏠 首页</span>`;
  homeTab.onclick = () => activateTab("home");
  tabbar.appendChild(homeTab);

  for (const s of sessions.values()) {
    const t = document.createElement("div");
    t.className = "tab" + (activeId === s.id ? " active" : "") + (s.closed ? " closed" : "");
    t.title = s.desc + (s.closed ? "（已断开）" : "") + "（可拖动排序）";
    t.draggable = true;
    const dot = document.createElement("span");
    dot.className = "tab-dot" + (s.serial ? " serial" : "");   // 串口会话橙色圆点
    const label = document.createElement("span");
    label.className = "tab-label";
    label.textContent = s.desc;
    const x = document.createElement("span");
    x.className = "tab-x";
    x.title = "关闭";
    x.textContent = "×";
    x.onclick = (ev) => { ev.stopPropagation(); closeSession(s.id); };
    t.appendChild(dot);
    t.appendChild(label);
    t.appendChild(x);
    t.onclick = () => activateTab(s.id);
    // 拖动排序：dragstart 记录来源，drop 时按目标标签中点前后插入
    t.addEventListener("dragstart", (ev) => {
      dragTabId = s.id;
      // WebView2 要求 dataTransfer 必须有数据，否则拖动光标显示禁止
      try {
        ev.dataTransfer.setData("text/plain", String(s.id));
        ev.dataTransfer.effectAllowed = "move";
      } catch (_) {}
      t.classList.add("dragging");
    });
    t.addEventListener("dragend", () => {
      dragTabId = null;
      t.classList.remove("dragging");
      for (const c of tabbar.children) c.classList.remove("drag-over");
    });
    t.addEventListener("dragover", (ev) => {
      if (dragTabId === null || dragTabId === s.id) return;
      ev.preventDefault();          // 允许 drop
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
      t.classList.add("drag-over");
    });
    t.addEventListener("dragleave", () => t.classList.remove("drag-over"));
    t.addEventListener("drop", (ev) => {
      ev.preventDefault();
      t.classList.remove("drag-over");
      if (dragTabId !== null && dragTabId !== s.id) {
        const r = t.getBoundingClientRect();
        const before = ev.clientX < r.left + r.width / 2;
        moveSession(dragTabId, s.id, before);
        dragTabId = null;
        renderTabs();
      }
    });
    tabbar.appendChild(t);
  }
}

function activateTab(id) {
  flushTerm(); // 先把未刷新的输出写进旧会话的 DOM，避免切 tab 后串台
  activeId = id;
  const s = typeof id === "number" ? sessions.get(id) : null;
  $("home-page").hidden = id !== "home";
  $("session-page").hidden = id === "home";
  if (paneMode > 1) syncPaneSlots(id);
  else { paneSlots = [typeof id === "number" ? id : "home"]; paneFocus = 0; }
  if (s) {
    // 有彩色历史快照则恢复彩色渲染，否则回退纯文本
    if (s.termHtml) { term.innerHTML = s.termHtml; }
    else { term.textContent = s.termText; }
    termCharCount = s.termText.length;
    mountCaret();   // innerHTML/textContent 赋值会清掉光标，重新挂载
    term.scrollTop = term.scrollHeight;
    sftpPathInput.value = s.curPath;
    renderList(s.entries);
    renderSftpTime(s);   // 切回标签时恢复该会话的目录最后获取时间
    if (s.serial) {
      // 串口会话：无服务器状态可显示，状态条直接移除
      $("sysbar").innerHTML = "";
      $("sysbar").hidden = true;
    } else {
      renderSysbar(s);   // 切回标签时按该会话的最新采样渲染状态条
    }
    setTimeout(() => term.focus(), 50);
  } else {
    $("sysbar").hidden = true;
    renderSftpTime(null);   // 首页无目录时间
  }
  renderTabs();
  renderPanes();
  showStatus();
}

function showStatus() {
  if (activeId === "home") {
    stConn.textContent = sessions.size ? `${sessions.size} 个会话` : "未连接";
    stSftp.textContent = "SFTP 就绪";
    return;
  }
  const s = sessions.get(activeId);
  if (!s) return;
  stConn.textContent = s.closed ? `已断开（${s.desc}）` : `已连接（${s.desc}）`;
  stSftp.textContent = s.local ? "本地会话" : s.serial ? "串口控制台" : `SFTP · ${s.curPath}`;
}

// ---------------------------------------------------------------- 会话生命周期

async function createSession(params) {
  const id = await invoke("ssh_connect", { params });
  // 备注：表单填写的优先，其次沿用历史记录里的
  const hist = loadHistory().find(
    (h) => h.host === params.host && h.port === params.port && h.username === params.username
  );
  const desc = params.remark || hist?.remark || `${params.username}@${params.host}`;
  const s = {
    id,
    desc,
    termText: `=== 已连接 ${desc} (会话 #${id}) ===\n`,
    termHtml: "",
    ansi: newAnsiState(),
    dec: new TextDecoder("utf-8", { fatal: false }),
    curPath: "/",
    entries: [],
    selEntry: null,
    closed: false,
  };
  sessions.set(id, s);
  saveHistory(params);
  renderTabs();
  renderHistory();
  if (activeId === "home") {
    // 用户仍在首页等待连接完成：切到新会话（原行为）
    activateTab(id);
    // 自动打开 SFTP 侧边页（skipAutoLoad：随后由 loadSftpHome 精确加载 home 目录，避免重复请求）
    activateSideTab("sftp", true);
  }
  // 等待连接期间用户已切到其他标签：不打断其操作，SFTP 目录由 loadSftpHome 后台加载，
  // 切回本会话标签时 activateTab 会用已就绪的 s.entries 渲染
  loadSftpHome(s);
  // 状态监视默认随连接自动打开（可在 SFTP 页关闭）
  if (sysmonPrefOn()) invoke("sysmon_start", { id }).catch(() => {});
  return id;
}

// ---------------------------------------------------------------- 本地终端（PowerShell / WSL）

/// 打开本地终端会话（ConPTY），复用 SSH 的事件流与标签体系
async function createLocalSession(kind) {
  const name = kind === "wsl" ? "WSL" : "PowerShell";
  const id = await invoke("local_start", { kind });
  const s = {
    id,
    desc: name,
    local: true, // 本地会话：无 SFTP / 状态监视 / cd 跟随
    termText: `=== 本地 ${name} (会话 #${id}) ===\n`,
    termHtml: "",
    ansi: newAnsiState(),
    dec: new TextDecoder("utf-8", { fatal: false }),
    curPath: "/",
    entries: [],
    selEntry: null,
    closed: false,
  };
  sessions.set(id, s);
  renderTabs();
  activateTab(id);
  return id;
}

$("btn-wsl").onclick = () => createLocalSession("wsl").catch((e) => showConnError("启动 WSL 失败: " + e));
$("btn-psh").onclick = () => createLocalSession("powershell").catch((e) => showConnError("启动 PowerShell 失败: " + e));

// ---------------------------------------------------------------- 串口控制台

// 打开串口会话（serialport），复用 SSH 的事件流与标签体系。
// 串口会话不做 SFTP、不显示设备状态（无服务器可监视），仅终端交互。
async function createSerialSession(p) {
  const id = await invoke("serial_start", {
    params: {
      port: p.com, baud: p.baud,
      dataBits: p.dataBits, parity: p.parity, stopBits: p.stopBits, flow: "none",
    },
  });
  const desc = p.remark || `${p.com}@${p.baud}`;
  const s = {
    id,
    desc,
    serial: true, // 串口会话：无 SFTP / 状态监视 / cd 跟随 / 自动刷新
    termText: `=== 串口 ${p.com}@${p.baud} ${p.dataBits}${p.parity === "odd" ? "O" : p.parity === "even" ? "E" : "N"}${p.stopBits} (会话 #${id}) ===\n`,
    termHtml: "",
    ansi: newAnsiState(),
    dec: new TextDecoder("utf-8", { fatal: false }),
    curPath: "/",
    entries: [],
    selEntry: null,
    closed: false,
  };
  sessions.set(id, s);
  saveHistory({ kind: "serial", host: p.com, port: p.baud, username: "", remark: p.remark || "" });
  renderTabs();
  renderHistory();
  activateTab(id);
  return id;
}

function closeSession(id) {
  const s = sessions.get(id);
  if (s && !s.closed) {
    invoke("ssh_disconnect", { id }).catch(() => {});
  }
  sessions.delete(id);
  // 多窗格模式：剩余连接顺序压实到窗格里（如 4 窗格关掉 2 号，3/4 号前移），腾出的窗格显示首页
  if (paneMode > 1) {
    refillPanes();
    // 压实后焦点窗格跟随当前激活会话前移，避免真实终端面板与窗格标题错位串台
    const curIdx = paneSlots.indexOf(activeId);
    if (curIdx !== -1) paneFocus = curIdx;
  }
  // 所有连接都关闭时，SFTP 页清空回初始状态（不再停留在上一个会话的目录）
  if (sessions.size === 0) {
    sftpPathInput.value = "/";
    renderList([]);
    stSftp.textContent = "SFTP 就绪";
  }
  if (activeId === id) {
    const rest = [...sessions.keys()];
    activateTab(rest.length ? rest[rest.length - 1] : "home");
  } else {
    renderTabs();
    if (paneMode > 1) renderPanes();   // 关的不是焦点窗格也要重绘，否则已关会话仍占着窗格
  }
}

// ---------------------------------------------------------------- 连接表单 / 首页

function readConnParams() {
  return {
    host: $("in-host").value.trim(),
    port: parseInt($("in-port").value) || 22,
    username: $("in-user").value.trim(),
    auth: $("sel-auth").value,
    password: $("in-password").value,
    keyPath: $("in-keypath").value.trim(),
    keyPass: $("in-keypass").value,
    remark: $("in-remark").value.trim(),
    term: termType(),          // 终端类型（TERM），决定服务器颜色等能力
  };
}

// 终端类型（TERM），在「选项 → 终端外观」里配置
const TERM_TYPE_LIST = ["xterm-256color", "xterm", "xterm-color", "vt100", "vt220", "linux", "screen", "screen-256color", "tmux-256color", "ansi"];
function termType() {
  const t = localStorage.getItem("term_type");
  return TERM_TYPE_LIST.includes(t) ? t : "xterm-256color";
}

function syncAuthUI() {
  const isKey = $("sel-auth").value === "key";
  $("in-password").hidden = isKey;
  $("in-keypath").hidden = !isKey;
  $("btn-keypick").hidden = !isKey;
  $("in-keypass").hidden = !isKey;
  $("lbl-cred").textContent = isKey ? "私钥路径" : "密码";
  $("lbl-cred").htmlFor = isKey ? "in-keypath" : "in-password";
  $("lbl-keypass").hidden = !isKey;
}

function showConnError(msg) {
  const el = $("conn-error");
  if (!msg) { el.hidden = true; return; }
  el.textContent = msg;
  el.hidden = false;
}

// ---------------------------------------------------------------- 连接方式（SSH / 串口）

function connType() { return $("sel-ctype").value; }

// 枚举系统串口填充下拉；prefer 为期望选中的端口名（历史回填）
let comLoading = 0;   // 防并发：仅最后一次请求生效
async function loadSerialPorts(prefer) {
  const seq = ++comLoading;
  let ps = [];
  try { ps = await invoke("serial_list") || []; } catch (e) { /* 忽略 */ }
  if (seq !== comLoading) return;
  const sel = $("sel-com");
  const prev = prefer || sel.value;
  sel.innerHTML = "";
  for (const p of ps) {
    const o = document.createElement("option");
    o.value = p.name;
    o.textContent = `${p.name} · ${p.desc}`;
    sel.appendChild(o);
  }
  if (ps.length === 0) {
    const o = document.createElement("option");
    o.value = "";
    o.textContent = "未检测到串口";
    sel.appendChild(o);
  } else if (ps.some((p) => p.name === prev)) {
    sel.value = prev;
  }
}

function syncConnTypeUI() {
  const serial = connType() === "serial";
  // 串口专用控件（端口/波特率/8N1 参数）
  for (const id of ["lbl-com", "com-cell", "lbl-baud", "sel-baud", "lbl-data", "sel-data", "lbl-parity", "sel-parity", "lbl-stop", "sel-stop"]) $(id).hidden = !serial;
  // SSH 专用控件（主机/端口/用户/认证/密码区）
  for (const id of ["lbl-host", "in-host", "lbl-port", "in-port", "lbl-user", "in-user", "lbl-auth", "sel-auth", "lbl-cred", "cred-cell"]) $(id).hidden = serial;
  if (serial) {
    // 串口登录无需密钥：认证相关控件全部隐藏
    for (const id of ["lbl-keypass", "in-keypass", "btn-keypick"]) $(id).hidden = true;
    loadSerialPorts();
  } else {
    syncAuthUI();
  }
}

$("sel-ctype").onchange = syncConnTypeUI;
$("btn-com-refresh").onclick = () => loadSerialPorts();

async function doConnect() {
  showConnError("");
  const btn = $("btn-conn");
  // 串口连接：端口 + 波特率 + 8N1 参数（数据位/校验/停止位），无认证信息
  if (connType() === "serial") {
    const com = $("sel-com").value;
    if (!com) { showConnError("未检测到可用串口，请插入设备后点 ↻ 刷新"); return; }
    const p = {
      com,
      baud: parseInt($("sel-baud").value) || 115200,
      dataBits: parseInt($("sel-data").value) || 8,
      parity: $("sel-parity").value || "none",
      stopBits: parseInt($("sel-stop").value) || 1,
      remark: $("in-remark").value.trim(),
    };
    btn.disabled = true;
    btn.textContent = "连接中…";
    try {
      await createSerialSession(p);
      $("in-remark").value = "";
    } catch (e) {
      showConnError(String(e));
    } finally {
      btn.disabled = false;
      btn.textContent = "连接";
    }
    return;
  }
  const p = readConnParams();
  if (!p.host) { showConnError("请输入主机地址"); return; }
  if (!p.username) { showConnError("请输入用户名"); return; }
  if (p.auth === "password" && !p.password) { showConnError("请输入密码"); return; }
  if (p.auth === "key" && !p.keyPath) { showConnError("请输入私钥路径"); return; }

  btn.disabled = true;
  btn.textContent = "连接中…";
  try {
    await createSession(p);
    $("in-remark").value = ""; // 连接成功后清空备注，避免残留到下一条连接
  } catch (e) {
    showConnError(String(e));
  } finally {
    btn.disabled = false;
    btn.textContent = "连接";
  }
}

$("btn-conn").onclick = doConnect;
$("sel-auth").onchange = syncAuthUI;
$("btn-keypick").onclick = async () => {
  const files = await invoke("pick_files", { title: "选择私钥文件" });
  if (files && files.length > 0) $("in-keypath").value = files[0];
};

// ---------------------------------------------------------------- 历史连接（备注 + 分组）

const HISTORY_KEY = "ssh_history";
const GROUP_KEY = "ssh_groups";

function loadHistory() {
  try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]"); }
  catch (e) { return []; }
}

function saveHistoryList(list) {
  localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, 50)));
}

function saveHistory(p) {
  const list = loadHistory();
  const idx = list.findIndex(
    (h) => h.host === p.host && h.port === p.port && h.username === p.username
  );
  const old = idx >= 0 ? list[idx] : {};
  const entry = {
    kind: p.kind || "ssh",                 // ssh / serial（决定历史图标与表单回填）
    host: p.host, port: p.port, username: p.username,
    auth: p.auth, keyPath: p.keyPath,
    remark: p.remark || old.remark || "",  // 备注优先用本次填写的
    group: old.group || "default",         // 分组沿用旧值
    last: Date.now(),
  };
  if (idx >= 0) list.splice(idx, 1);
  list.unshift(entry);
  saveHistoryList(list);
  renderHistory();
}

function loadGroups() {
  try {
    const g = JSON.parse(localStorage.getItem(GROUP_KEY) || "[]");
    if (!Array.isArray(g) || !g.some((x) => x && x.id === "default")) {
      return [{ id: "default", name: "默认", collapsed: false }].concat(
        Array.isArray(g) ? g.filter((x) => x && x.id !== "default") : []
      );
    }
    return g;
  } catch (e) {
    return [{ id: "default", name: "默认", collapsed: false }];
  }
}

function saveGroups(g) {
  localStorage.setItem(GROUP_KEY, JSON.stringify(g));
}

function fillForm(h) {
  if (h.kind === "serial") {
    $("sel-ctype").value = "serial";
    $("sel-baud").value = String(h.port);
    $("in-remark").value = h.remark || "";
    syncConnTypeUI();          // 先切出串口控件（异步枚举端口）
    loadSerialPorts(h.host);   // 枚举完成后选中历史里的端口
    return;
  }
  $("sel-ctype").value = "ssh";
  $("in-host").value = h.host;
  $("in-port").value = h.port;
  $("in-user").value = h.username;
  $("sel-auth").value = h.auth || "password";
  $("in-keypath").value = h.keyPath || "";
  $("in-remark").value = h.remark || "";
  syncConnTypeUI();
}

// 显示名：优先备注
function historyLabel(h) {
  if (h.kind === "serial") return h.remark || `${h.host}@${h.port}`;
  return h.remark || `${h.username}@${h.host}${h.port !== 22 ? ":" + h.port : ""}`;
}
// 原始地址（tooltip 用）
function fullLabel(h) {
  if (h.kind === "serial") return `${h.host} @ ${h.port}bps`;
  return `${h.username}@${h.host}${h.port !== 22 ? ":" + h.port : ""}`;
}
// 连接类型图标：串口 🔌 / SSH 🖥️
function histIcon(h) { return h.kind === "serial" ? "🔌" : "🖥️"; }

function filteredHistory() {
  const kw = $("home-search").value.trim().toLowerCase();
  const list = loadHistory();
  if (!kw) return list;
  return list.filter(
    (h) => historyLabel(h).toLowerCase().includes(kw) || fullLabel(h).toLowerCase().includes(kw)
  );
}

// ---------------------------------------------------------------- 右键菜单（历史连接管理）

const ctxMenu = document.createElement("div");
ctxMenu.id = "ctx-menu";
ctxMenu.hidden = true;
document.body.appendChild(ctxMenu);

function showCtx(x, y, entries) {
  ctxMenu.innerHTML = "";
  for (const e of entries) {
    const d = document.createElement("div");
    d.className = "ctx-entry" + (e.sep ? " ctx-sep" : "") + (e.cls ? " " + e.cls : "");
    d.textContent = e.label;
    if (e.fn) {
      d.onclick = (ev) => { ev.stopPropagation(); ctxMenu.hidden = true; e.fn(); };
    }
    ctxMenu.appendChild(d);
  }
  // 防止溢出窗口
  const mw = 190, mh = entries.length * 30 + 12;
  ctxMenu.style.left = Math.min(x, document.documentElement.clientWidth - mw) + "px";
  ctxMenu.style.top = Math.min(y, document.documentElement.clientHeight - mh) + "px";
  ctxMenu.hidden = false;
}
document.addEventListener("click", () => { ctxMenu.hidden = true; });
document.addEventListener("contextmenu", (ev) => {
  // 兜底屏蔽浏览器原生右键菜单：会弹出原生菜单的区域（首页表单/标签栏/SFTP 列表/状态条等）
  // 一律禁用；有自定义右键菜单的元素（历史条目/分组/快捷命令/终端）已 stopPropagation，到不了这里
  ev.preventDefault();
  ctxMenu.hidden = true;
});

function histItemMenu(h) {
  const gs = loadGroups();
  const cur = h.group || "default";
  const entries = [
    { label: "✎ 编辑备注", fn: async () => {
        const r = await uiPrompt("编辑备注", h.remark || "", `服务器：${historyLabel(h)}\n留空则清除备注`);
        if (r === null) return;
        const list = loadHistory();
        const t = list.find((x) => x.host === h.host && x.port === h.port && x.username === h.username);
        if (t) { t.remark = r; saveHistoryList(list); renderHistory(); }
      } },
    { label: "移动到分组", sep: true },
  ];
  for (const g of gs) {
    entries.push({
      label: g.name,
      cls: g.id === cur ? "ctx-on" : "ctx-sub",
      fn: g.id === cur ? null : () => {
        const list = loadHistory();
        const t = list.find((x) => x.host === h.host && x.port === h.port && x.username === h.username);
        if (t) { t.group = g.id; saveHistoryList(list); renderHistory(); }
      },
    });
  }
  entries.push({ label: "🗑 删除该记录", sep: true, fn: async () => {
      if (!(await uiConfirm("删除记录", `确认删除「${historyLabel(h)}」？`, "删除"))) return;
      saveHistoryList(loadHistory().filter(
        (x) => !(x.host === h.host && x.port === h.port && x.username === h.username)
      ));
      renderHistory();
    } });
  return entries;
}

function renderHistory() {
  // 首页栅格
  const grid = $("recent-grid");
  grid.innerHTML = "";
  const list = filteredHistory();
  if (list.length === 0) {
    grid.innerHTML = `<div class="side-empty">暂无历史连接</div>`;
  } else {
    for (const h of list) {
      const item = document.createElement("div");
      item.className = "recent-item";
      item.title = `${historyLabel(h)}  (${fullLabel(h)})`;
      item.innerHTML = `<span class="recent-icon">${histIcon(h)}</span><span class="recent-label">${esc(historyLabel(h))}</span>`;
      item.onclick = () => { fillForm(h); $("in-password").focus(); };
      item.ondblclick = () => { fillForm(h); doConnect(); };
      grid.appendChild(item);
    }
  }

  // 侧边栏（按分组渲染，可折叠）
  const box = $("side-history");
  box.innerHTML = "";
  const all = loadHistory();
  const groups = loadGroups();
  if (all.length === 0 && groups.length <= 1) {
    box.innerHTML = `<div class="side-empty">暂无历史连接<br/>连接成功后自动记录</div>`;
  }
  for (const g of groups) {
    const items = all.filter((h) => (h.group || "default") === g.id);
    const head = document.createElement("div");
    head.className = "grp-head";
    head.innerHTML = `<span class="tree-toggle">${g.collapsed ? "[+]" : "[-]"}</span>` +
      `<span class="tree-icon">${g.collapsed ? "📁" : "📂"}</span>` +
      `<span class="grp-name" title="${esc(g.name)}">${esc(g.name)}</span>` +
      `<span class="grp-count">${items.length}</span>` +
      `<span class="grp-ops"><span class="grp-edit" title="重命名分组">✎</span>` +
      (g.id === "default" ? "" : `<span class="grp-del" title="删除分组（记录移入默认）">×</span>`) +
      `</span>`;
    head.onclick = () => {
      g.collapsed = !g.collapsed;
      saveGroups(loadGroups().map((x) => (x.id === g.id ? { ...x, collapsed: g.collapsed } : x)));
      renderHistory();
    };
    head.querySelector(".grp-edit").onclick = async (ev) => {
      ev.stopPropagation();
      const n = await uiPrompt("重命名分组", g.name);
      if (!n) return;
      saveGroups(loadGroups().map((x) => (x.id === g.id ? { ...x, name: n } : x)));
      renderHistory();
    };
    const del = head.querySelector(".grp-del");
    if (del) del.onclick = async (ev) => {
      ev.stopPropagation();
      if (!(await uiConfirm("删除分组", `删除分组「${g.name}」？组内记录将移入「默认」`, "删除"))) return;
      saveGroups(loadGroups().filter((x) => x.id !== g.id));
      const l2 = loadHistory();
      l2.forEach((h) => { if ((h.group || "default") === g.id) h.group = "default"; });
      saveHistoryList(l2);
      renderHistory();
    };
    head.oncontextmenu = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      showCtx(ev.clientX, ev.clientY, [
        { label: "✎ 重命名分组", fn: () => head.querySelector(".grp-edit").onclick(ev) },
        ...(g.id === "default" ? [] : [{ label: "🗑 删除分组", fn: () => del.onclick(ev) }]),
      ]);
    };
    box.appendChild(head);

    if (!g.collapsed && items.length > 0) {
      const wrap = document.createElement("div");
      wrap.className = "grp-items";
      for (const h of items) {
        const item = document.createElement("div");
        item.className = "side-item tree-item";
        item.title = `${historyLabel(h)}  (${fullLabel(h)})`;
        item.innerHTML = `<span class="tree-item-icon">${histIcon(h)}</span><span class="side-label">${esc(historyLabel(h))}</span>`;
        item.onclick = () => { fillForm(h); activateTab("home"); $("in-password").focus(); };
        item.ondblclick = () => { fillForm(h); doConnect(); };
        item.oncontextmenu = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          showCtx(ev.clientX, ev.clientY, histItemMenu(h));
        };
        wrap.appendChild(item);
      }
      box.appendChild(wrap);
    }
  }
}

$("home-search").addEventListener("input", renderHistory);

// ---------------------------------------------------------------- 终端输入

async function sendCmd(text) {
  if (activeId === "home") { uiAlert("提示", "请先在首页连接服务器"); return; }
  const s = sessions.get(activeId);
  if (!s || s.closed) { uiAlert("提示", "当前会话已断开"); return; }
  try {
    await invoke("ssh_send", { id: activeId, data: text });
  } catch (e) {
    appendTerm(`\n[发送失败] ${e}\n`);
  }
}

// 用户输入统一入口：发送到焦点会话；同步输入开启时，同一条内容
// 同时发送到其他窗格中的会话执行（后台窗格为实时只读渲染，输出立即可见）
async function sendInput(text) {
  await sendCmd(text);
  for (const sid of bcastTargets()) {
    try {
      await invoke("ssh_send", { id: sid, data: text });
    } catch (e) { /* 单个目标失败不影响其他目标与焦点会话 */ }
  }
}

// ---------------------------------------------------------------- 终端窗口直接键入
// 真实终端模式：字符直接发往 PTY，由服务器回显；本地不维护行缓冲。

function keyToBytes(ev) {
  // Ctrl 组合键 → 控制字符（Ctrl+C=\x03、Ctrl+D=\x04、Ctrl+L=\x0c、Ctrl+A..Z）
  if (ev.ctrlKey && !ev.altKey && !ev.metaKey) {
    if (ev.key.length === 1) {
      const c = ev.key.toUpperCase().charCodeAt(0);
      if (c >= 64 && c <= 95) return String.fromCharCode(c & 0x1f);
    }
    return null;
  }
  if (ev.altKey || ev.metaKey) return null; // 系统组合键放行
  switch (ev.key) {
    case "Enter":     return "\r";
    case "Backspace": return "\x7f";
    case "Tab":       return "\t";
    case "Escape":    return "\x1b";
    case "ArrowUp":   return "\x1b[A";
    case "ArrowDown": return "\x1b[B";
    case "ArrowRight": return "\x1b[C";
    case "ArrowLeft": return "\x1b[D";
    case "Home":      return "\x1b[H";
    case "End":       return "\x1b[F";
    case "Delete":    return "\x1b[3~";
    case "Insert":    return "\x1b[2~";
    case "PageUp":    return "\x1b[5~";
    case "PageDown":  return "\x1b[6~";
  }
  if (ev.key.length === 1) return ev.key;
  return null;
}

term.addEventListener("keydown", (ev) => {
  if (activeId === "home") return;
  const s = sessions.get(activeId);
  if (!s || s.closed) return;
  if (ev.isComposing || ev.keyCode === 229) return; // 输入法组合中，等 compositionend
  // Ctrl+C：终端有选中内容时优先复制，否则发送 ^C 中断
  if (ev.ctrlKey && ev.key.toLowerCase() === "c" && String(window.getSelection() || "")) {
    ev.preventDefault();
    document.execCommand("copy");
    return;
  }
  // Ctrl+V：粘贴剪贴板（多行文本换行转 \r）；走后端 arboard，避免 WebView2 权限弹窗
  if (ev.ctrlKey && ev.key.toLowerCase() === "v") {
    ev.preventDefault();
    clipRead().then((t) => {
      if (t) sendInput(t.replace(/\r?\n/g, "\r"));
    }).catch(() => {});
    return;
  }
  const data = keyToBytes(ev);
  if (data === null) return;
  ev.preventDefault();
  // 本地镜像输入行（仅用于 cd → SFTP 自动跟随探测）
  if (ev.key === "Enter") {
    const exact = shellExact;   // 取重置前的镜像可信度（Tab 补齐/历史/组合键后为 false）
    const line = shellBuf.trim();
    shellBuf = ""; shellExact = true;
    if (!s.local && !s.serial && sftpFollowOn()) {
      // shellExact=true：本地按键镜像可信；否则从屏幕镜像末行还原真实命令行 ——
      // feedTerm 已处理 \r 覆盖重绘与 \b 退格，Tab 补齐的回显会真实写入屏幕镜像，
      // 末行即用户所见命令行（含补齐结果），剥离提示符后解析（解析不了就放弃，不猜测）
      const probe = exact ? line : stripPrompt(((s.termText || "").split("\n").pop()) || "");
      if (probe && isCdCmd(probe)) {
        // SFTP 自动跟随：前端直接解析 cd 目标（无感跟随），不向 shell 注入任何探测命令
        const cd = resolveCdPath(probe, s.curPath || "/");
        if (cd) {
          sendInput(data);   // 先把回车发出去，再异步跟随
          if (cd.startsWith("~")) {
            const sub = cd === "~" ? "" : cd.slice(1);   // "~" 或 "~/x" 的子路径部分
            invoke("sftp_home", { id: s.id })
              .then((home) => followSftpTo(s, home.replace(/\/+$/, "") + sub, true))
              .catch(() => {});
          } else {
            followSftpTo(s, cd, true);
          }
          return;
        }
      }
    }
    sendInput(data);
    return;
  }
  if (ev.ctrlKey || ev.altKey || ev.metaKey) { shellExact = false; }
  else if (ev.key === "Backspace") { if (shellExact) shellBuf = shellBuf.slice(0, -1); }
  else if (["Tab","ArrowUp","ArrowDown","ArrowLeft","ArrowRight","Home","End","Delete","Insert","PageUp","PageDown"].includes(ev.key)) { shellExact = false; }
  else if (ev.key.length === 1) shellBuf += ev.key;
  sendInput(data);
});

// 右键：有选中内容 → 复制所选；无选中 → 粘贴剪贴板到终端（MobaXterm 风格）。
// 读写都走后端 arboard，绕过 WebView2 navigator.clipboard 的权限询问弹窗
term.addEventListener("contextmenu", (ev) => {
  ev.preventDefault();
  ev.stopPropagation();
  if (activeId === "home") return;
  const selText = String(window.getSelection() || "");
  if (selText) {
    clipWrite(selText).catch(() => {});
  } else {
    clipRead().then((t) => {
      if (t) sendInput(t.replace(/\r?\n/g, "\r"));
    }).catch(() => {});
  }
  term.focus();
});

// ---------------------------------------------------------------- 终端 cd → SFTP 自动跟随
// 「自动切换」勾选后：回车提交命令时前端静态解析 cd 目标 → SFTP 无感跟随，
// 不向 shell 注入任何探测命令。
// 命令行来源两级：
//   1. shellExact=true：本地按键镜像 shellBuf（逐键累计，与真实输入行一致）
//   2. shellExact=false（Tab 补齐/方向键历史/组合键）：镜像脱节 → 从屏幕镜像
//      s.termText 末行剥离提示符还原真实命令行（feedTerm 已处理 \r 覆盖与 \b 退格，
//      Tab 补齐回显会真实写入）；还原不出 cd 命令则放弃本次跟随，不猜测。

let shellBuf = "";
let shellExact = true;        // 镜像是否与真实输入行一致

function sftpFollowOn() { return $("ck-follow").checked; }

function isCdCmd(line) {
  return /^cd(\s|$)/.test(line) && !/[&|;\\]$/.test(line);
}

// 从屏幕镜像的输入行剥离提示符（prompt），还原真实命令行：
// 提示符以 [#$>%] 结尾（bash "user@h:~# "、zsh "host% "、"> " 等），
// 取首个分隔符之后的内容。命令本身含 $/# 时因提示符分隔符出现在更早位置，
// 仍能正确剥离；找不到分隔符返回空串（放弃跟随）。
function stripPrompt(line) {
  const i = line.search(/[#$>%]/);
  return i === -1 ? "" : line.slice(i + 1).trim();
}

// 静态解析 cd 命令的目标目录（SFTP 无感跟随）：
// 返回 "~"（回主目录，可能带子路径）/ 绝对路径字符串 / null（无法解析，放弃跟随）
// curPath 为该会话 SFTP 当前目录（相对路径基于它拼接）
function resolveCdPath(line, curPath) {
  const rest = line.replace(/^cd\b/, "").trim();
  if (!rest || rest === "~") return "~";
  // 变量/命令替换/引号/通配/分号管道/上一次目录：无法静态确定目标
  if (/[$`'"*?{};|&]/.test(rest) || rest === "-") return null;
  if (rest.startsWith("/")) return "/" + rest.slice(1).replace(/\/+$/, "");
  if (rest.startsWith("~/")) return "~/" + rest.slice(2).replace(/\/+$/, "");
  // 相对路径：基于当前目录拼接，逐段消化 . 与 ..
  const segsIn = rest.split("/").filter((x) => x && x !== ".");
  const out = curPath === "/" ? [] : curPath.replace(/^\/+|\/+$/g, "").split("/");
  for (const seg of segsIn) {
    if (seg === "..") {
      if (out.length) out.pop();       // 超出根目录时停在 /（与 shell 行为一致）
    } else {
      out.push(seg);
    }
  }
  return "/" + out.join("/");
}

async function followSftpTo(s, path, quiet) {
  if (!sftpFollowOn() || s.closed) return;
  const norm = path === "/" ? "/" : path.replace(/\/+$/, "");
  if (s.curPath === norm) return;
  await loadDir(norm, s, quiet);   // 后台会话也跟随；DOM 刷新仅限当前激活会话
}

// 中文输入法：组合完成后发送最终文本
term.addEventListener("compositionend", (ev) => {
  if (ev.data && activeId !== "home") {
    shellBuf += ev.data;   // IME 组合输入也计入镜像，保证 cd 跟随解析到完整命令行
    sendInput(ev.data);
  }
});

// 粘贴事件（右键粘贴）：换行转 \r
term.addEventListener("paste", (ev) => {
  ev.preventDefault();
  const t = ev.clipboardData && ev.clipboardData.getData("text");
  if (t && activeId !== "home") sendInput(t.replace(/\r?\n/g, "\r"));
});

// 点击终端聚焦（选中了文字时不抢焦点，便于复制）
term.addEventListener("mouseup", () => {
  if (!String(window.getSelection() || "")) term.focus();
});

$("btn-clear").onclick = () => {
  const s = sessions.get(activeId);
  if (s) { s.termText = ""; s.termHtml = ""; pendingSegs = []; term.textContent = ""; termCharCount = 0; mountCaret(); }
};

$("btn-savelog").onclick = async () => {
  const s = sessions.get(activeId);
  if (!s) return;
  const path = await invoke("pick_save_path", {
    defaultName: `smartxterm_log_${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "")}.txt`,
    title: "保存终端日志",
  });
  if (!path) return;
  try {
    await invoke("save_text_file", { path, content: s.termText });
    appendTerm(`\n[日志已保存] ${path}\n`);
  } catch (e) {
    uiAlert("保存失败", String(e));
  }
};

// ---------------------------------------------------------------- SFTP（作用于当前激活会话）

function curSession() {
  return typeof activeId === "number" ? sessions.get(activeId) : null;
}

function renderList(entries) {
  sftpList.innerHTML = "";
  for (const f of entries) {
    const row = document.createElement("div");
    row.className = "sftp-row";
    row.innerHTML = `
      <span class="f-icon">${f.is_dir ? "📁" : "📄"}</span>
      <span class="f-name">${esc(f.name)}</span>
      <span class="f-size">${f.is_dir ? "<dir>" : fmtSize(f.size)}</span>`;
    row.title = `${f.name}  ${f.perms}`;
    row.onclick = () => {
      sftpList.querySelectorAll(".sftp-row.sel").forEach((r) => r.classList.remove("sel"));
      row.classList.add("sel");
      const s = curSession();
      if (s) s.selEntry = f;
    };
    row.ondblclick = () => {
      const s = curSession();
      if (!s) return;
      if (f.is_dir) {
        loadDir(joinPath(s.curPath, f.name));
      } else {
        downloadEntry(f);
      }
    };
    sftpList.appendChild(row);
  }
}

async function loadDir(path, target, quiet) {
  const s = target || curSession();
  if (!s) { stSftp.textContent = "无活动会话"; return; }
  if (s.local || s.serial) { if (activeId === s.id) stSftp.textContent = s.serial ? "串口会话不支持 SFTP" : "本地会话不支持 SFTP"; return; }
  if (s.closed) { if (activeId === s.id) stSftp.textContent = "会话已断开，无法浏览"; return; }
  if (s.sftpBusy) return;                 // 上一次读取还在路上，避免乱序覆盖
  s.sftpBusy = true;
  if (activeId === s.id) stSftp.textContent = "读取目录中…";
  try {
    const entries = await invoke("sftp_list", { id: s.id, path });
    s.curPath = path === "/" ? "/" : path.replace(/\/$/, "");
    s.entries = entries;
    s.sftpLoaded = true;                  // 标记目录已成功加载过一次（自动刷新的前置条件）
    s.sftpTime = Date.now();              // 记录最后获取时间（打开新目录也算更新）
    s.selEntry = null;
    if (activeId === s.id) {
      sftpPathInput.value = s.curPath;
      renderList(entries);
      renderSftpTime(s);
      stSftp.textContent = `SFTP · ${s.curPath} (${entries.length} 项)`;
    }
  } catch (e) {
    if (!quiet && activeId === s.id) stSftp.textContent = "读取失败: " + e;   // quiet：猜测路径失败（cd 目标不存在）不打扰
  } finally {
    s.sftpBusy = false;
  }
}

async function loadSftpHome(s) {
  try {
    const home = await invoke("sftp_home", { id: s.id });
    await loadDir(home, s);   // 无论会话是否激活都加载：网络慢时用户可能已切到其他标签，
  } catch (e) {               // 若只对激活会话加载，切走会导致 SFTP 永远不加载
    await loadDir("/", s);
  }
}

sftpPathInput.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") loadDir(sftpPathInput.value.trim() || "/");
});
$("btn-up").onclick = () => loadDir(parentPath(curSession()?.curPath || "/"));
$("btn-refresh").onclick = () => loadDir(curSession()?.curPath || "/");

// 右键菜单已由 document 兜底统一屏蔽（原生菜单不再弹出）

// ---------------------------------------------------------------- SFTP 目录自动刷新（每 60s，全部已连接会话）

// 对每个已成功加载过目录的远程会话，后台重取当前目录列表；
// 后台会话只更新数据，当前激活会话且 SFTP 页可见时才重绘界面。
// __sftpRefreshMs 仅供 UI 回归测试覆盖周期（生产恒为 60s）
const SFTP_REFRESH_MS = Number(globalThis.__sftpRefreshMs) || 60_000;
setInterval(() => {
  for (const s of sessions.values()) {
    if (s.local || s.serial || s.closed || !s.sftpLoaded || s.sftpBusy) continue;
    autoRefreshDir(s);
  }
}, SFTP_REFRESH_MS);

async function autoRefreshDir(s) {
  s.sftpBusy = true;
  try {
    // 目录可能刚被终端 cd 跟随切换（loadDir 会改 curPath），发出请求前先取值
    const path = s.curPath;
    const entries = await invoke("sftp_list", { id: s.id, path });
    if (s.closed || s.curPath !== path) return;   // 期间断开或用户手动切走：丢弃这次结果
    s.entries = entries;
    s.sftpTime = Date.now();            // 自动刷新同样刷新时间戳
    // 自动刷新保留用户当前选中的文件（还在列表里才保留）
    if (s.selEntry && !entries.some((en) => en.name === s.selEntry.name)) s.selEntry = null;
    if (activeId === s.id && !$("stab-sftp").hidden) {
      renderList(entries);
      renderSftpTime(s);
      stSftp.textContent = `SFTP · ${s.curPath} (${entries.length} 项)`;
    }
  } catch {
    // 静默失败：会话可能刚好断开，等 ssh-closed 事件处理
  } finally {
    s.sftpBusy = false;
  }
}

// 「自动切换」勾选：终端 cd 时 SFTP 跟随切换（默认勾选，持久化）
$("ck-follow").checked = localStorage.getItem("sftp_follow") === "1";   // 默认不勾选，由用户自己开启
$("ck-follow").onchange = () => localStorage.setItem("sftp_follow", $("ck-follow").checked ? "1" : "0");

// 「状态监视」勾选：连接自动开启状态条（默认勾选，持久化；切换立即对当前会话生效）
$("ck-sysmon").checked = localStorage.getItem("sysmon_pref") !== "0";
$("ck-sysmon").onchange = () => {
  localStorage.setItem("sysmon_pref", $("ck-sysmon").checked ? "1" : "0");
  if (!sysmonPrefOn()) {
    // 取消状态显示：状态条立即从界面上移除，重新勾选后再显示
    $("sysbar").innerHTML = "";
    $("sysbar").hidden = true;
  }
  const s = curSession();
  if (s && !s.closed && !s.local && !s.serial) {   // 本地/串口会话没有服务器状态可监视
    if ($("ck-sysmon").checked) invoke("sysmon_start", { id: s.id }).catch(() => {});
    else invoke("sysmon_stop", { id: s.id }).catch(() => {});
  }
};

$("btn-mkdir").onclick = async () => {
  const s = curSession();
  if (!s) return;
  const name = await uiPrompt("新建目录", "", "输入新目录名称：");
  if (!name) return;
  try {
    await invoke("sftp_mkdir", { id: s.id, path: joinPath(s.curPath, name) });
    await loadDir(s.curPath);
  } catch (e) { uiAlert("创建失败", String(e)); }
};

$("btn-rename").onclick = async () => {
  const s = curSession();
  if (!s || !s.selEntry) { uiAlert("提示", "请先选中一个条目"); return; }
  const newName = await uiPrompt("重命名", s.selEntry.name);
  if (!newName || newName === s.selEntry.name) return;
  try {
    await invoke("sftp_rename", {
      id: s.id,
      oldPath: joinPath(s.curPath, s.selEntry.name),
      newPath: joinPath(s.curPath, newName),
    });
    await loadDir(s.curPath);
  } catch (e) { uiAlert("重命名失败", String(e)); }
};

$("btn-delete").onclick = async () => {
  const s = curSession();
  if (!s || !s.selEntry) { uiAlert("提示", "请先选中一个条目"); return; }
  if (!(await uiConfirm("删除确认", `确认删除远程${s.selEntry.is_dir ? "目录" : "文件"}「${s.selEntry.name}」？`, "删除"))) return;
  try {
    await invoke("sftp_remove", {
      id: s.id,
      path: joinPath(s.curPath, s.selEntry.name),
      isDir: s.selEntry.is_dir,
    });
    await loadDir(s.curPath);
  } catch (e) { uiAlert("删除失败", String(e)); }
};

async function downloadEntry(f) {
  const s = curSession();
  if (!s) return;
  if (f.is_dir) { uiAlert("提示", "目录下载暂未实现，请下载单个文件"); return; }
  const folder = await invoke("pick_folder", { title: "选择保存目录" });
  if (!folder) return;
  const local = folder.replace(/[\\/]+$/, "") + "\\" + f.name;
  stProgress.textContent = `下载 ${f.name} …`;
  try {
    const n = await invoke("sftp_download", {
      id: s.id,
      remotePath: joinPath(s.curPath, f.name),
      localPath: local,
    });
    stProgress.textContent = `已下载 ${f.name} (${fmtSize(n)})`;
  } catch (e) {
    stProgress.textContent = "";
    uiAlert("下载失败", String(e));
  }
}
$("btn-download").onclick = () => {
  const s = curSession();
  if (!s || !s.selEntry) { uiAlert("提示", "请先选中一个文件"); return; }
  downloadEntry(s.selEntry);
};

async function uploadOne(sessionId, localPath, remoteDir) {
  const name = localPath.replace(/^.*[\\/]/, "");
  const remote = joinPath(remoteDir, name);
  stProgress.textContent = `上传 ${name} …`;
  try {
    const n = await invoke("sftp_upload", { id: sessionId, localPath, remotePath: remote });
    stProgress.textContent = `已上传 ${name} (${fmtSize(n)})`;
    return true;
  } catch (e) {
    stProgress.textContent = "";
    uiAlert("上传失败", `上传 ${name} 失败：\n${e}`);
    return false;
  }
}

$("btn-upload").onclick = async () => {
  const s = curSession();
  if (!s || s.closed) { uiAlert("提示", "无可用会话"); return; }
  const files = await invoke("pick_files", { title: "选择要上传的文件" });
  if (!files || files.length === 0) return;
  busyUploading = true;
  for (const f of files) {
    await uploadOne(s.id, f, s.curPath);
  }
  busyUploading = false;
  await loadDir(s.curPath);
};

// ---------------------------------------------------------------- 拖拽上传（Windows -> Linux，上传到当前会话目录）
// 注意：tauri.conf.json 已设 dragDropEnabled:false（否则系统级拖放接管会禁用 HTML5 拖动，
// 标签排序也失效），因此文件拖放改用 HTML5 DnD + webUtils.getPathForFile 取本地路径。

// 从拖入的 File 对象取本地完整路径（Tauri webUtils；不可用时回退 Chromium 的 file.path）
function filePathOf(file) {
  try {
    const p = window.__TAURI__?.webview?.webUtils?.getPathForFile?.(file);
    if (p) return p;
  } catch (_) {}
  return file.path || "";
}

window.addEventListener("dragover", (ev) => {
  if (!ev.dataTransfer || ![...ev.dataTransfer.types].includes("Files")) return;
  ev.preventDefault();               // 否则 WebView 会直接打开文件
  if (typeof activeId === "number") $("drop-mask").hidden = false;
});
window.addEventListener("dragleave", (ev) => {
  if (ev.relatedTarget === null) $("drop-mask").hidden = true;
});
window.addEventListener("drop", async (ev) => {
  $("drop-mask").hidden = true;
  if (!ev.dataTransfer) return;
  const files = [...ev.dataTransfer.files];
  const isTabDrag = dragTabId !== null;
  if (!files.length) {               // 标签排序等内部拖动，不拦截
    if (isTabDrag) ev.preventDefault();
    return;
  }
  ev.preventDefault();
  const s = curSession();
  if (!s || s.closed) return;
  const paths = files.map(filePathOf).filter(Boolean);
  if (!paths.length) return;
  busyUploading = true;
  appendTerm(`\n=== 拖入 ${paths.length} 个文件，开始上传到 ${s.curPath} ===\n`);
  for (const p of paths) {
    await uploadOne(s.id, p, s.curPath);
  }
  busyUploading = false;
  await loadDir(s.curPath);
});

// ---------------------------------------------------------------- 菜单 / 弹窗 / 主题 / 侧边栏

$("btn-sidebar").onclick = () => {
  const hidden = document.body.classList.toggle("side-hidden");
  $("btn-sidebar").textContent = hidden ? "»" : "«";
  localStorage.setItem("sidebar_visible", hidden ? "0" : "1");
};
if (localStorage.getItem("sidebar_visible") === "0") {
  document.body.classList.add("side-hidden");
  $("btn-sidebar").textContent = "»";
}

// ---------------------------------------------------------------- 侧边栏宽度拖动

(() => {
  const panel = $("side-panel");
  const STRIP_W = 48;                        // 图标条宽度，面板从其后开始
  const saved = parseInt(localStorage.getItem("side_panel_width") || "0", 10);
  if (saved >= 180 && saved <= 500) panel.style.width = saved + "px";

  const splitter = $("side-splitter");
  let dragging = false;
  splitter.addEventListener("pointerdown", (ev) => {
    dragging = true;
    splitter.setPointerCapture(ev.pointerId);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  });
  splitter.addEventListener("pointermove", (ev) => {
    if (!dragging) return;
    const w = Math.min(500, Math.max(180, ev.clientX - STRIP_W));
    panel.style.width = w + "px";
  });
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    const w = parseInt(panel.style.width, 10) || 0;
    if (w) localStorage.setItem("side_panel_width", String(w));
  };
  splitter.addEventListener("pointerup", endDrag);
  splitter.addEventListener("pointercancel", endDrag);
})();

// ---------------------------------------------------------------- 侧边栏标签切换（会话 / SFTP / 快捷命令）

const STAB_NAMES = { sessions: "会话", sftp: "SFTP", cmds: "快捷命令" };

// 切换侧边栏标签页；skipAutoLoad=true 时不自动触发 SFTP 目录加载
function activateSideTab(name, skipAutoLoad) {
  document.querySelectorAll(".stab-icon").forEach((t) => {
    if (t.dataset.tab === name) t.classList.add("active");
    else t.classList.remove("active");
  });
  $("stab-sessions").hidden = name !== "sessions";
  $("stab-sftp").hidden = name !== "sftp";
  $("stab-cmds").hidden = name !== "cmds";
  $("strip-label").textContent = STAB_NAMES[name] || name;
  if (name === "sftp" && !skipAutoLoad) {
    const s = curSession();
    if (s && !s.closed && s.entries.length === 0) loadDir(s.curPath);
  }
}

(() => {
  const tabs = document.querySelectorAll(".stab-icon");
  tabs.forEach((t) => { t.onclick = () => activateSideTab(t.dataset.tab); });
})();

// ---------------------------------------------------------------- 快捷命令（localStorage 持久化，分组管理，点击发送到当前终端）

const CMD_KEY = "quick_cmds";
const CMD_GROUP_KEY = "cmd_groups";

function loadCmds() {
  try {
    const list = JSON.parse(localStorage.getItem(CMD_KEY) || "[]");
    // 兼容旧数据：旧 name 字段当作备注；auto 缺省视为自动执行；interval 缺省 1000ms
    return list.map((c) => ({
      remark: c.remark != null ? c.remark : (c.name || ""),
      cmd: c.cmd,
      group: c.group || "default",
      auto: c.auto !== false,
      interval: Number.isFinite(+c.interval) && +c.interval >= 0 ? +c.interval : 1000,
    }));
  } catch (e) { return []; }
}

function saveCmds(l) { localStorage.setItem(CMD_KEY, JSON.stringify(l)); }

function loadCmdGroups() {
  try {
    const g = JSON.parse(localStorage.getItem(CMD_GROUP_KEY) || "[]");
    if (!Array.isArray(g) || !g.some((x) => x && x.id === "default")) {
      return [{ id: "default", name: "默认", collapsed: false }].concat(
        Array.isArray(g) ? g.filter((x) => x && x.id !== "default") : []
      );
    }
    return g;
  } catch (e) {
    return [{ id: "default", name: "默认", collapsed: false }];
  }
}

function saveCmdGroups(g) { localStorage.setItem(CMD_GROUP_KEY, JSON.stringify(g)); }

// 显示文本：有备注显示备注，否则显示命令本身
function cmdLabel(c) { return c.remark || c.cmd; }

// 发送快捷命令：自动执行则附加回车，否则只输入命令字符串（用户可修改后手动回车）
// 走 sendInput：同步输入开启时快捷命令也会广播到其他窗格会话
function runCmd(c) {
  sendInput(c.cmd + (c.auto !== false ? "\n" : ""));
  term.focus();
}

// ---------------------------------------------------------------- 批量执行：按分组顺序执行，每条命令执行后等待其配置的间隔

let batchRunning = false;   // 同一时刻只允许一个批量任务

async function runGroupBatch(gid, gname) {
  if (batchRunning) return;
  const s = curSession();
  if (!s || s.closed) {
    stConn.textContent = "批量执行：请先连接一个会话";
    setTimeout(showStatus, 2000);
    return;
  }
  const cmds = loadCmds().filter((c) => (c.group || "default") === gid);
  if (cmds.length === 0) return;
  batchRunning = true;
  try {
    for (let i = 0; i < cmds.length; i++) {
      const c = cmds[i];
      stConn.textContent = `批量执行「${gname}」 ${i + 1}/${cmds.length}：${cmdLabel(c)}`;
      runCmd(c);
      if (i < cmds.length - 1) {           // 最后一条不用再等
        const it = Number(c.interval);
        await new Promise((r) => setTimeout(r, Number.isFinite(it) && it > 0 ? it : 1000));
      }
      const cs = curSession();
      if (!cs || cs.closed) break;         // 会话中途断开则停止
    }
  } finally {
    batchRunning = false;
    showStatus();
  }
}

// 终端下方快捷命令条：按分组分簇显示，分组名可点击展开/收起（默认展开默认分组），
// 按钮过多时可横向拖动滚动，两端有 ◀▶ 滑动按钮
let barOpenState = null; // 命令条分组展开状态；null = 未初始化（首次渲染时：默认分组展开，其余收起）
let barScrollTo = null;  // 重渲染后的滚动目标：{gid} 滚到该分组起始处；{keep,left} 保持原滚动位置

function renderCmdBar() {
  const bar = $("cmd-bar");
  bar.innerHTML = "";
  const list = loadCmds();
  const groups = loadCmdGroups();
  bar.hidden = list.length === 0;
  if (list.length === 0) return;

  if (barOpenState === null) {
    barOpenState = {};
    for (const g of groups) barOpenState[g.id] = g.id === "default";
  }
  const isOpen = (g) => !!barOpenState[g.id];

  const left = document.createElement("button");
  left.id = "cb-left";
  left.className = "cb-arrow";
  left.textContent = "◀";
  left.title = "向左滚动";
  left.onclick = () => $("cb-scroll").scrollBy({ left: -160, behavior: "smooth" });
  bar.appendChild(left);

  const scroll = document.createElement("div");
  scroll.id = "cb-scroll";
  for (const g of groups) {
    const items = list.filter((c) => (c.group || "default") === g.id);
    if (items.length === 0) continue;
    const seg = document.createElement("div");
    seg.className = "cb-group";
    seg.dataset.gid = g.id;
    const open = isOpen(g);
    const gname = document.createElement("span");
    gname.className = "cb-gname";
    gname.textContent = `${open ? "▾" : "▸"} ${g.name}`;
    gname.title = "点击展开/收起该分组的按钮";
    gname.onclick = () => {
      // 展开其他分组时记住目标，渲染后滚到该分组起始位置（宽分组不会跳回最左）
      barScrollTo = open
        ? { keep: true, left: scroll.scrollLeft }   // 收起：保持原位置
        : { gid: g.id, left: scroll.scrollLeft };
      if (open) {
        barOpenState[g.id] = false;              // 收起当前分组
      } else {
        // 手风琴：展开当前分组的同时折叠其他已展开的分组
        barOpenState = {};
        barOpenState[g.id] = true;
      }
      renderCmdBar();
    };
    seg.appendChild(gname);
    if (open) {
      for (const c of items) {
        const b = document.createElement("button");
        b.className = "cmd-btn" + (c.auto === false ? " manual" : "");
        b.textContent = cmdLabel(c);
        b.title = c.auto === false ? `${c.cmd}\n(手动执行：仅输入不回车)` : c.cmd;
        b.onclick = () => runCmd(c);
        seg.appendChild(b);
      }
    }
    scroll.appendChild(seg);
  }
  bar.appendChild(scroll);

  const right = document.createElement("button");
  right.id = "cb-right";
  right.className = "cb-arrow";
  right.textContent = "▶";
  right.title = "向右滚动";
  right.onclick = () => $("cb-scroll").scrollBy({ left: 160, behavior: "smooth" });
  bar.appendChild(right);

  // 按住拖动横向滚动；拖动过的松手瞬间抑制误触按钮点击
  let down = false, dragX = 0, dragLeft = 0, moved = false;
  scroll.addEventListener("pointerdown", (ev) => { down = true; moved = false; dragX = ev.clientX; dragLeft = scroll.scrollLeft; });
  scroll.addEventListener("pointermove", (ev) => {
    if (!down) return;
    if (Math.abs(ev.clientX - dragX) > 4) moved = true;
    scroll.scrollLeft = dragLeft - (ev.clientX - dragX);
  });
  const endDrag = () => { down = false; setTimeout(() => { moved = false; }, 0); };
  scroll.addEventListener("pointerup", endDrag);
  scroll.addEventListener("pointerleave", endDrag);
  scroll.addEventListener("click", (ev) => {
    if (moved) { ev.stopPropagation(); ev.preventDefault(); }
  }, true);

  // 展开/收起分组重渲染后的滚动定位：优先滚到刚展开分组的起始处，
  // 避免宽分组重渲染后跳回最左侧、还得手动按 ▶ 找回来
  if (barScrollTo) {
    const target = barScrollTo;
    barScrollTo = null;
    if (target.gid) {
      const seg = [...scroll.children].find((c) => c.dataset && c.dataset.gid === target.gid);
      const segX = seg && typeof seg.offsetLeft === "number" && typeof scroll.offsetLeft === "number"
        ? seg.offsetLeft - scroll.offsetLeft : null;
      scroll.scrollLeft = segX !== null ? Math.max(0, segX - 2) : target.left;
    } else {
      scroll.scrollLeft = target.left;
    }
  }
}

// 左侧快捷命令页（分组树形，与历史连接同款交互）
function renderCmds() {
  const box = $("cmd-list");
  box.innerHTML = "";
  const all = loadCmds();
  const groups = loadCmdGroups();
  if (all.length === 0 && groups.length <= 1) {
    box.innerHTML = `<div class="side-empty">暂无快捷命令<br/>点击下方「＋ 添加命令」</div>`;
  }
  for (const g of groups) {
    const items = [];
    all.forEach((c, i) => { if ((c.group || "default") === g.id) items.push({ c, i }); });
    const head = document.createElement("div");
    head.className = "grp-head";
    head.innerHTML = `<span class="tree-toggle">${g.collapsed ? "[+]" : "[-]"}</span>` +
      `<span class="tree-icon">${g.collapsed ? "📁" : "📂"}</span>` +
      `<span class="grp-name" title="${esc(g.name)}">${esc(g.name)}</span>` +
      `<span class="grp-count">${items.length}</span>` +
      `<span class="grp-ops"><span class="grp-run" title="批量执行：按顺序执行本组全部命令，每条执行后等待其配置的间隔">▶</span>` +
      `<span class="grp-edit" title="重命名分组">✎</span>` +
      (g.id === "default" ? "" : `<span class="grp-del" title="删除分组（命令移入默认）">×</span>`) +
      `</span>`;
    head.onclick = () => {
      g.collapsed = !g.collapsed;
      saveCmdGroups(loadCmdGroups().map((x) => (x.id === g.id ? { ...x, collapsed: g.collapsed } : x)));
      renderCmds();
    };
    head.querySelector(".grp-run").onclick = (ev) => {
      ev.stopPropagation();
      runGroupBatch(g.id, g.name);
    };
    head.querySelector(".grp-edit").onclick = async (ev) => {
      ev.stopPropagation();
      const n = await uiPrompt("重命名分组", g.name);
      if (!n) return;
      saveCmdGroups(loadCmdGroups().map((x) => (x.id === g.id ? { ...x, name: n } : x)));
      renderCmds();
    };
    const del = head.querySelector(".grp-del");
    if (del) del.onclick = async (ev) => {
      ev.stopPropagation();
      if (!(await uiConfirm("删除分组", `删除分组「${g.name}」？组内命令将移入「默认」`, "删除"))) return;
      saveCmdGroups(loadCmdGroups().filter((x) => x.id !== g.id));
      const l2 = loadCmds();
      l2.forEach((c) => { if ((c.group || "default") === g.id) c.group = "default"; });
      saveCmds(l2);
      renderCmds();
      renderCmdBar();
    };
    head.oncontextmenu = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      showCtx(ev.clientX, ev.clientY, [
        { label: "✎ 重命名分组", fn: () => head.querySelector(".grp-edit").onclick(ev) },
        ...(g.id === "default" ? [] : [{ label: "🗑 删除分组", fn: () => del.onclick(ev) }]),
      ]);
    };
    box.appendChild(head);

    if (!g.collapsed && items.length > 0) {
      const wrap = document.createElement("div");
      wrap.className = "grp-items";
      for (const { c, i } of items) {
        const item = document.createElement("div");
        item.className = "cmd-item";
        item.title = (c.auto === false ? `${c.cmd}\n(手动执行：仅输入不回车)\n` : `${c.cmd}\n`) + `(批量执行间隔: ${c.interval != null ? c.interval : 1000}ms)`;
        // 紧凑单行：显示名（备注优先）+ 手动标记 + 删除
        item.innerHTML = `
          <div class="cmd-head">
            <span class="cmd-name">${esc(cmdLabel(c))}</span>
            ${c.auto === false ? '<span class="cmd-tag" title="手动执行：仅输入不回车">手动</span>' : ""}
            <span class="side-x" title="删除">×</span>
          </div>`;
        item.onclick = () => runCmd(c);
        item.querySelector(".side-x").onclick = async (ev) => {
          ev.stopPropagation();
          if (!(await uiConfirm("删除命令", `确认删除「${cmdLabel(c)}」？`, "删除"))) return;
          const l = loadCmds();
          l.splice(i, 1);
          saveCmds(l);
          renderCmds();
          renderCmdBar();
        };
        item.oncontextmenu = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          const gs = loadCmdGroups();
          const cur = c.group || "default";
          const entries = [
            { label: "✎ 编辑备注", fn: async () => {
                const r = await uiPrompt("编辑备注", c.remark || "", `命令：${c.cmd}\n终端下方显示备注，留空则显示命令本身`);
                if (r === null) return;
                const l = loadCmds();
                if (l[i]) { l[i].remark = r; saveCmds(l); renderCmds(); renderCmdBar(); }
              } },
            { label: "⏱ 执行间隔(ms)", fn: async () => {
                const r = await uiPrompt("执行间隔(ms)", String(c.interval != null ? c.interval : 1000),
                  `命令：${cmdLabel(c)}\n批量执行时本条执行后等待的时间（毫秒），单条点击执行时忽略`);
                if (r === null) return;
                const n = Number(r.trim());
                if (!Number.isFinite(n) || n < 0) { stConn.textContent = "间隔无效：请输入不小于 0 的数字"; setTimeout(showStatus, 2000); return; }
                const l = loadCmds();
                if (l[i]) { l[i].interval = Math.round(n); saveCmds(l); renderCmds(); renderCmdBar(); }
              } },
            { label: (c.auto !== false ? "✓" : "✗") + " 自动执行（回车）", fn: () => {
                const l = loadCmds();
                if (l[i]) { l[i].auto = c.auto === false; saveCmds(l); renderCmds(); renderCmdBar(); }
              } },
            { label: "移动到分组", sep: true },
          ];
          for (const g2 of gs) {
            entries.push({
              label: g2.name,
              cls: g2.id === cur ? "ctx-on" : "ctx-sub",
              fn: g2.id === cur ? null : () => {
                const l = loadCmds();
                if (l[i]) { l[i].group = g2.id; saveCmds(l); renderCmds(); renderCmdBar(); }
              },
            });
          }
          showCtx(ev.clientX, ev.clientY, entries);
        };
        wrap.appendChild(item);
      }
      box.appendChild(wrap);
    }
  }
}

// 新建历史会话分组（会话页底部按钮）
$("btn-grp-add").onclick = async () => {
  const n = await uiPrompt("新建分组");
  if (!n) return;
  const gs = loadGroups();
  gs.push({ id: "g" + Date.now(), name: n, collapsed: false });
  saveGroups(gs);
  renderHistory();
};

// 新建命令分组（快捷命令页底部按钮）
$("btn-grp-cmd-add").onclick = async () => {
  const n = await uiPrompt("新建命令分组");
  if (!n) return;
  const gs = loadCmdGroups();
  gs.push({ id: "g" + Date.now(), name: n, collapsed: false });
  saveCmdGroups(gs);
  renderCmds();
};

$("btn-cmd-add").onclick = async () => {
  // 单弹窗：命令内容 + 备注（可选） + 添加到分组 + 自动执行勾选（默认勾选）
  const gs = loadCmdGroups();
  const r = await uiDialog({
    title: "添加快捷命令",
    input: true, cancel: true,
    message: "输入命令内容：",
    placeholder: "如: tail -f /var/log/syslog",
    input2: { placeholder: "备注（可选）：终端下方按钮优先显示备注，留空显示命令" },
    number: { label: "执行后间隔(ms)：批量执行时等待该时间再执行下一条", value: 1000, placeholder: "1000" },
    select: {
      label: "添加到分组：",
      options: gs.map((g) => ({ value: g.id, label: g.name })),
      value: "default",
    },
    checkbox: { label: " 自动执行（发送后自动回车）", checked: true },
  });
  if (r === null || !r.text) return;
  const list = loadCmds();
  list.push({ remark: r.text2 || "", cmd: r.text, group: r.group || "default", auto: r.checked, interval: r.num });
  saveCmds(list);
  renderCmds();
  renderCmdBar();
};

$("menu-opt").onclick = (ev) => {
  const drop = $("menu-opt").querySelector(".menu-drop");
  drop.hidden = !drop.hidden;
  $("menu-help").querySelector(".menu-drop").hidden = true;
  $("menu-view").querySelector(".menu-drop").hidden = true;
  ev.stopPropagation();
};
$("menu-help").onclick = (ev) => {
  const drop = $("menu-help").querySelector(".menu-drop");
  drop.hidden = !drop.hidden;
  $("menu-opt").querySelector(".menu-drop").hidden = true;
  $("menu-view").querySelector(".menu-drop").hidden = true;
  ev.stopPropagation();
};
$("menu-view").onclick = (ev) => {
  const drop = $("menu-view").querySelector(".menu-drop");
  drop.hidden = !drop.hidden;
  $("menu-opt").querySelector(".menu-drop").hidden = true;
  $("menu-help").querySelector(".menu-drop").hidden = true;
  ev.stopPropagation();
};
$("mi-pane-1").onclick = () => setPaneMode(1);
$("mi-pane-2").onclick = () => setPaneMode(2);
$("mi-pane-4").onclick = () => setPaneMode(4);
document.addEventListener("click", () => {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
});

// 暗黑模式：菜单栏最右端独立切换（点击在亮/暗之间切换，按钮文案反映当前主题）
function syncThemeMenu() {
  const dark = document.body.classList.contains("dark");
  $("menu-theme").textContent = dark ? "☀️ 亮色模式" : "🌙 暗黑模式";
}
$("menu-theme").onclick = () => {
  const dark = document.body.classList.toggle("dark");
  localStorage.setItem("theme", dark ? "dark" : "light");
  syncThemeMenu();
};
if (localStorage.getItem("theme") === "dark") document.body.classList.add("dark");
syncThemeMenu();

// ---------------------------------------------------------------- 配置保存 / 导入（localStorage 全量导出为 JSON 文件）

$("mi-save-cfg").onclick = async () => {
  try {
    const data = {};
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      data[k] = localStorage.getItem(k);
    }
    const path = await invoke("pick_save_path", {
      defaultName: "smartxterm_config.json",
      title: "保存配置",
    });
    if (!path) return;
    await invoke("save_text_file", { path, content: JSON.stringify(data, null, 2) });
    uiDialog({ title: "保存配置", message: `配置已保存到：\n${path}`, okText: "确定" });
  } catch (e) {
    uiDialog({ title: "保存配置失败", message: String(e), okText: "确定" });
  }
};

$("mi-import-cfg").onclick = async () => {
  try {
    const files = await invoke("pick_files", { title: "选择配置文件（smartxterm_config.json）" });
    if (!files || !files.length) return;
    const raw = await invoke("read_text_file", { path: files[0] });
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      uiDialog({ title: "导入失败", message: "文件不是有效的配置 JSON", okText: "确定" });
      return;
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      uiDialog({ title: "导入失败", message: "配置格式不正确（应为对象）", okText: "确定" });
      return;
    }
    let n = 0;
    for (const [k, v] of Object.entries(data)) {
      if (typeof v !== "string") continue;
      localStorage.setItem(k, v);
      n++;
    }
    await uiDialog({
      title: "导入配置",
      message: `已导入 ${n} 项配置，点击确定后重启界面生效。`,
      okText: "确定",
    });
    location.reload();
  } catch (e) {
    uiDialog({ title: "导入配置失败", message: String(e), okText: "确定" });
  }
};

// ---------------------------------------------------------------- 终端外观设置（背景色/字体颜色/字体/字号，localStorage 持久化）

const TERM_APPEARANCE_KEY = "term_appearance";
// 字体下拉：显示名 → CSS font-family 栈
const TERM_FONT_LIST = [
  ["Consolas", "Consolas, 'Courier New', monospace"],
  ["Cascadia Mono", "'Cascadia Mono', Consolas, monospace"],
  ["Courier New", "'Courier New', monospace"],
  ["Lucida Console", "'Lucida Console', monospace"],
  ["JetBrains Mono", "'JetBrains Mono', Consolas, monospace"],
  ["系统等宽", "monospace"],
];
function loadTermAppearance() {
  try {
    const a = JSON.parse(localStorage.getItem(TERM_APPEARANCE_KEY) || "null");
    return a && typeof a === "object" ? a : null;
  } catch { return null; }
}
// a.on 为假 → 清掉元素级变量，回归亮/暗主题默认色
function applyTermAppearance(a) {
  const term = $("term");
  if (a && a.on) {
    term.style.setProperty("--term-bg", a.bg || "#141414");
    term.style.setProperty("--term-text", a.fg || "#d4d4d4");
    const f = TERM_FONT_LIST.find((x) => x[0] === a.font);
    term.style.setProperty("--term-font", f ? f[1] : "Consolas, 'Courier New', monospace");
    const sz = Math.min(30, Math.max(9, parseInt(a.size, 10) || 13));
    term.style.setProperty("--term-size", sz + "px");
  } else {
    for (const k of ["--term-bg", "--term-text", "--term-font", "--term-size"]) {
      term.style.removeProperty(k);
    }
  }
}
// 颜色输入框合法性兜底
function readTermColor(el, fallback) {
  const v = String(el.value || "").trim();
  return /^#[0-9a-fA-F]{6}$/.test(v) ? v : fallback;
}
// 首次打开时预填当前主题的终端色（仅亮/暗两种默认值）
function themeTermDefaults() {
  let bg = "#141414", fg = "#d4d4d4";
  try {
    if (typeof getComputedStyle === "function") {
      const cs = getComputedStyle($("term"));
      const toHex = (rgb) => {
        const m = String(rgb).match(/rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/);
        return m ? "#" + [1, 2, 3].map((i) => (+m[i]).toString(16).padStart(2, "0")).join("") : null;
      };
      const b = toHex(cs.backgroundColor), t = toHex(cs.color);
      if (b) bg = b;
      if (t) fg = t;
    }
  } catch { /* 桩环境无 getComputedStyle */ }
  return { bg, fg };
}
// 启动时应用已保存的终端外观
applyTermAppearance(loadTermAppearance());

$("mi-term-appearance").onclick = async () => {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
  const th = themeTermDefaults();
  const saved = loadTermAppearance() || { on: false, bg: th.bg, fg: th.fg, font: "Consolas", size: 13 };
  const fontOpts = TERM_FONT_LIST.map(([name]) =>
    `<option value="${name}"${name === saved.font ? " selected" : ""}>${name}</option>`).join("");
  const typeOpts = TERM_TYPE_LIST.map((t) =>
    `<option value="${t}"${t === termType() ? " selected" : ""}>${t}</option>`).join("");
  const html = `
    <div class="dlg-appear">
      <label class="dlg-check"><input type="checkbox" id="dlg-term-on"${saved.on ? " checked" : ""} /> 启用自定义外观（不勾选则跟随亮/暗主题）</label>
      <div class="dlg-appear-grid">
        <label for="dlg-term-bg">背景色</label>
        <input type="color" id="dlg-term-bg" value="${saved.bg}" />
        <label for="dlg-term-fg">字体颜色</label>
        <input type="color" id="dlg-term-fg" value="${saved.fg}" />
        <label for="dlg-term-font">字体</label>
        <select id="dlg-term-font">${fontOpts}</select>
        <label for="dlg-term-size">字体大小</label>
        <span class="term-size-cell"><input type="number" id="dlg-term-size" min="9" max="30" step="1" value="${saved.size}" /> px（9–30）</span>
        <label for="dlg-term-type">终端类型</label>
        <span class="term-size-cell"><select id="dlg-term-type">${typeOpts}</select>（对新连接生效，决定服务器是否下发颜色码）</span>
      </div>
    </div>`;
  const collect = () => {
    let sz = parseInt($("dlg-term-size").value, 10);
    if (!(sz >= 9 && sz <= 30)) sz = 13;
    return {
      on: $("dlg-term-on").checked,
      bg: readTermColor($("dlg-term-bg"), th.bg),
      fg: readTermColor($("dlg-term-fg"), th.fg),
      font: $("dlg-term-font").value || "Consolas",
      size: sz,
    };
  };
  const preview = () => applyTermAppearance(collect());
  const p = uiDialog({ title: "终端外观", html, okText: "保存" });
  // 弹窗打开期间实时预览；取消则恢复已保存值
  for (const id of ["dlg-term-on", "dlg-term-bg", "dlg-term-fg", "dlg-term-font", "dlg-term-size"]) {
    const el = $(id);
    el.onchange = preview;
    el.oninput = preview;
  }
  const ok = await p;
  if (ok) {
    localStorage.setItem(TERM_APPEARANCE_KEY, JSON.stringify(collect()));
    localStorage.setItem("term_type", $("dlg-term-type").value);
  }
  applyTermAppearance(loadTermAppearance());
};

// ---------------------------------------------------------------- 通用弹窗（Promise 化，替代原生 prompt/confirm/alert）

// opts: { title, message?, html?, input?, value?, placeholder?, okText?, danger?, cancel?, width? }
// input=true → resolve(输入串或 null)；否则 resolve(true/false)；width=弹窗宽度 px（默认 400）
function uiDialog(opts) {
  return new Promise((resolve) => {
    const mask = $("modal-mask");
    $("modal-box").style.width = opts.width ? opts.width + "px" : "";
    $("modal-title").textContent = opts.title || "提示";
    const body = $("modal-body");
    body.innerHTML = "";
    if (opts.message) {
      const p = document.createElement("div");
      p.className = "dlg-msg";
      p.textContent = opts.message;
      body.appendChild(p);
    }
    if (opts.html) body.innerHTML += opts.html;
    let input = null;
    let input2 = null;
    let checkbox = null;
    let sel = null;
    if (opts.input) {
      input = document.createElement("input");
      input.id = "dlg-input";
      input.className = "dlg-input";
      input.value = opts.value || "";
      input.placeholder = opts.placeholder || "";
      body.appendChild(input);
    }
    // 可选第二个输入框（如“备注”），随结果一起返回 res.text2
    if (opts.input2) {
      input2 = document.createElement("input");
      input2.className = "dlg-input";
      input2.value = opts.input2.value || "";
      input2.placeholder = opts.input2.placeholder || "";
      body.appendChild(input2);
    }
    // 可选勾选项（如“自动执行”）：勾选状态随结果一起返回 res.checked
    if (opts.checkbox) {
      const lab = document.createElement("label");
      lab.className = "dlg-check";
      checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = opts.checkbox.checked !== false;
      lab.appendChild(checkbox);
      lab.appendChild(document.createTextNode(opts.checkbox.label));
      body.appendChild(lab);
    }
    // 可选数字输入框（如“执行间隔 ms”）：随结果一起返回 res.num（无效输入回退默认值）
    let numBox = null;
    if (opts.number) {
      if (opts.number.label) {
        const lab = document.createElement("div");
        lab.className = "dlg-label";
        lab.textContent = opts.number.label;
        body.appendChild(lab);
      }
      numBox = document.createElement("input");
      numBox.type = "number";
      numBox.className = "dlg-input";
      numBox.value = opts.number.value != null ? String(opts.number.value) : "";
      numBox.placeholder = opts.number.placeholder || "";
      body.appendChild(numBox);
    }
    // 可选下拉选择（如“添加到分组”）：选中值随结果一起返回 res.group
    if (opts.select) {
      if (opts.select.label) {
        const lab = document.createElement("div");
        lab.className = "dlg-label";
        lab.textContent = opts.select.label;
        body.appendChild(lab);
      }
      sel = document.createElement("select");
      sel.className = "dlg-select";
      for (const o of opts.select.options) {
        const op = document.createElement("option");
        op.value = o.value;
        op.textContent = o.label;
        sel.appendChild(op);
      }
      if (opts.select.value) sel.value = opts.select.value;
      body.appendChild(sel);
    }
    const ok = $("dlg-ok"), cancel = $("dlg-cancel");
    ok.textContent = opts.okText || "确定";
    ok.classList.toggle("danger", !!opts.danger);
    cancel.hidden = !opts.cancel;
    mask.hidden = false;

    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      mask.hidden = true;
      mask.onclick = null;
      resolve(val);
    };
    ok.onclick = () => {
      if (!opts.input) { finish(true); return; }
      // 有附加控件时返回对象，否则保持返回纯字符串（兼容 uiPrompt 等旧调用）
      if (opts.input2 || opts.checkbox || opts.select || opts.number) {
        const res = { text: input.value.trim() };
        if (opts.input2) res.text2 = input2.value.trim();
        if (opts.checkbox) res.checked = checkbox.checked;
        if (opts.number) {
          const n = Number(numBox.value);
          res.num = Number.isFinite(n) && n >= 0 ? n : (opts.number.value != null ? opts.number.value : 1000);
        }
        if (opts.select) res.group = sel.value;
        finish(res);
      } else {
        finish(input.value.trim());
      }
    };
    cancel.onclick = () => finish(opts.input ? null : false);
    mask.onclick = (ev) => { if (ev.target === mask) finish(opts.input ? null : false); };
    // 任意输入框回车提交 / Esc 取消
    for (const box of [input, input2, numBox].filter(Boolean)) {
      box.onkeydown = (ev) => {
        if (ev.key === "Enter") { ev.preventDefault(); ok.onclick(); }
        if (ev.key === "Escape") cancel.onclick();
      };
    }
    if (input) setTimeout(() => input.focus(), 30);
  });
}
const uiPrompt = (title, value, message) => uiDialog({ title, input: true, cancel: true, value, message });
const uiConfirm = (title, message, okText) => uiDialog({ title, message, cancel: true, danger: true, okText: okText || "确定" });
const uiAlert = (title, message) => uiDialog({ title, message, okText: "知道了" });

$("mi-about").onclick = async () => {
  const v = await invoke("app_version");
  uiDialog({
    title: "关于",
    okText: "关闭",
    html: `<b>SmartXterm</b> v${v}<br/>SSH 终端与文件传输工具<br/>Rust + Tauri 2 · russh / russh-sftp<br/>作者:心情 xinhaojie@foxmail.com`,
  });
};

// 帮助 → 功能说明：快速上手指南
$("mi-guide").onclick = () => {
  const sec = (t, body) =>
    `<div style="margin-bottom:10px;">` +
    `<div style="font-weight:700; color:var(--accent); margin-bottom:2px;">${t}</div>` +
    `<div style="line-height:1.7;">${body}</div></div>`;
  uiDialog({
    title: "功能使用说明",
    okText: "关闭",
    width: 720,
    html:
      `<div style="text-align:left; font-size:12.5px; line-height:1.7; max-height:62vh; overflow-y:auto;">` +
      sec("① 建立连接（首页）",
        "连接方式可选 <b>SSH</b> 或 <b>串口</b>：SSH 填主机、端口（默认 22）、用户名，选密码或私钥认证后点「连接」；串口选 COM 口、波特率与数据位/校验/停止位（默认 8N1），无需密钥。也可在左侧「会话」列表<b>双击</b>历史连接直接登录，<b>单击</b>填表。") +
      sec("② 会话标签",
        "每个连接一个标签，<b>拖动标签可排序</b>（首页固定最左）；点标签上的 × 关闭会话。") +
      sec("③ 终端操作",
        "选中文字后 <b>Ctrl+C</b> 复制（无选中时 Ctrl+C 发送中断）；<b>Ctrl+V / 右键</b> 粘贴；右键有选中内容时为复制。终端直接键入，字符实时发往服务器。") +
      sec("④ SFTP 文件管理",
        "左侧「SFTP」页浏览远程目录：<b>双击目录进入</b>、双击文件下载、路径栏回车跳转，文件名右侧显示大小；显示当前目录的最后获取时间。把本地文件<b>拖入终端窗口</b>即上传到当前目录。勾选「自动切换」后，终端里 cd（含 Tab 补齐、历史命令）会带动 SFTP 同步切换目录。") +
      sec("⑤ 快捷命令",
        "左侧「快捷命令」页可分组管理常用命令，<b>点击即发送</b>到当前终端执行；可设置自动执行与循环间隔。") +
      sec("⑥ 多窗格（同步输入）",
        "「视图」菜单切换单/双/四窗格：子窗格右上角 ✕ 关闭该会话，其余会话自动前移压实，腾出的窗格显示首页。开启「同步输入」后，焦点终端敲入的命令同时广播到其他窗格的会话执行。") +
      sec("⑦ 侧边栏",
        "左上角 <b>« / »</b> 按钮折叠/展开侧边栏（面板隐藏后图标条保留）；图标条与面板之间的分隔条可拖动调宽。") +
      sec("⑧ 状态条与设备监视",
        "底部状态条显示连接状态与 SFTP 当前目录；SSH 会话自动打开 CPU/内存/磁盘状态监视（可在 SFTP 页关闭）。") +
      `</div>`,
  });
};

// 帮助 → MIT 版权声明：与项目根目录 LICENSE 文件内容一致
$("mi-license").onclick = () => {
  uiDialog({
    title: "MIT 版权声明（MIT License）",
    okText: "关闭",
    width: 720,
    html:
      `<div style="text-align:left; font-size:12px; line-height:1.6; max-height:60vh; overflow-y:auto; white-space:pre-wrap;">` +
      `Copyright (c) 2026 心情 (xinhaojie@foxmail.com)\n\n` +
      `Permission is hereby granted, free of charge, to any person obtaining a copy\n` +
      `of this software and associated documentation files (the "Software"), to deal\n` +
      `in the Software without restriction, including without limitation the rights\n` +
      `to use, copy, modify, merge, publish, distribute, sublicense, and/or sell\n` +
      `copies of the Software, and to permit persons to whom the Software is\n` +
      `furnished to do so, subject to the following conditions:\n\n` +
      `The above copyright notice and this permission notice shall be included in all\n` +
      `copies or substantial portions of the Software.\n\n` +
      `THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR\n` +
      `IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,\n` +
      `FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE\n` +
      `AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER\n` +
      `LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,\n` +
      `OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE\n` +
      `SOFTWARE.</div>`,
  });
};
$("modal-mask").onclick = (ev) => {
  if (ev.target === $("modal-mask")) $("modal-mask").hidden = true;
};

// ---------------------------------------------------------------- 初始化

// 状态栏右侧：版本号 + 署名
invoke("app_version").then((v) => {
  if (v) $("st-right").textContent = `v${v} · PowerBy: xinhaojie@foxmail.com`;
}).catch(() => {});

restoreConnForm();
syncAuthUI();
syncPaneMenu();    // 视图菜单勾选标记
refillPanes();     // 按已保存的窗格模式初始化窗格槽位（activateTab 内会 renderPanes）
renderTabs();
renderHistory();
renderCmds();
renderCmdBar();
activateTab("home");

function restoreConnForm() {
  try {
    const p = JSON.parse(localStorage.getItem("ssh_conn_params") || "{}");
    if (p.host) $("in-host").value = p.host;
    if (p.port) $("in-port").value = p.port;
    if (p.username) $("in-user").value = p.username;
    if (p.auth) $("sel-auth").value = p.auth;
    if (p.keyPath) $("in-keypath").value = p.keyPath;
  } catch (e) { /* 忽略 */ }
}
document.querySelectorAll(".conn-form input, .conn-form select").forEach((el) => {
  el.addEventListener("change", () => {
    localStorage.setItem("ssh_conn_params", JSON.stringify(readConnParams()));
  });
});
