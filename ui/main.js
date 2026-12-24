// SmartXterm 前端逻辑：多会话 SSH 终端、首页（历史连接）、侧边栏、SFTP 与拖拽上传
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

// 剪贴板读写统一走后端 arboard 命令：绕过 WebView2 navigator.clipboard 的权限询问弹窗
const clipRead = () => invoke("clipboard_read");
const clipWrite = (t) => invoke("clipboard_write", { text: t });
// 右键 contextmenu 触发前，xterm 自身处理会改写隐藏 textarea 并抢焦点；
// 在捕获阶段先抢存选区，避免 getSelection() 在 WebView2 下取空导致复制失效。
let termRightSel = "";

// ---------------------------------------------------------------- 横向滚动（拖拽 + 本次运行期间保持）
// sessionStorage 仅在本次应用运行期间有效：刷新/重渲染保留拖动位置，重启软件后归零
const SS_SCROLL = { cmds: "smartxterm.scroll.cmds", sys: "smartxterm.scroll.sys", open: "smartxterm.barOpen.cmds" };
function ssGet(key, fallback) {
  try { const v = sessionStorage.getItem(key); return v === null ? fallback : JSON.parse(v); }
  catch { return fallback; }
}
function ssSet(key, value) {
  try { sessionStorage.setItem(key, JSON.stringify(value)); } catch { /* 隐私模式忽略 */ }
}
function bindBarDrag(scroll, onScrolled) {
  let down = false, dragX = 0, dragLeft = 0, moved = false;
  scroll.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    down = true; moved = false; dragX = ev.clientX; dragLeft = scroll.scrollLeft;
  });
  scroll.addEventListener("pointermove", (ev) => {
    if (!down) return;
    const dx = ev.clientX - dragX;
    if (Math.abs(dx) > 4) moved = true;
    scroll.scrollLeft = dragLeft - dx;
  });
  const endDrag = () => { if (down) { down = false; setTimeout(() => { moved = false; }, 0); } };
  scroll.addEventListener("pointerup", endDrag);
  scroll.addEventListener("pointerleave", endDrag);
  scroll.addEventListener("pointercancel", endDrag);
  // 拖动过的松手瞬间抑制误触：命令按钮不执行，状态项不响应
  scroll.addEventListener("click", (ev) => {
    if (moved) { ev.stopPropagation(); ev.preventDefault(); }
  }, true);
  scroll.addEventListener("scroll", () => { if (onScrolled) onScrolled(scroll.scrollLeft); });
}

// ---------------------------------------------------------------- 元素引用
const $ = (id) => document.getElementById(id);
const termContainer = $("term-container");   // xterm 实例的挂载容器（随焦点窗格移动）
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
// 状态栏分区：
//   左侧 = 持久状态（连接状态 #st-conn、SFTP 目录 #st-sftp）
//   右侧 = 统一结果区 #st-msg-area（传输进度/结果、复制粘贴、导入导出等所有临时消息）
// 两类互不混用：结果不再挤进目录文本，也不再占用连接状态。
function setSftpBase(text) { stSftp.textContent = text; }

const stProgress = $("st-progress");
let stNotifyTimer = 0;
// sticky=true 常驻不消失（用于持续更新的传输进度）；否则超时自动清除、错误停留更久
function stNotify(text, isErr, sticky) {
  clearTimeout(stNotifyTimer);
  stProgress.textContent = text || "";
  stProgress.classList.toggle("err", !!isErr);
  stProgress.classList.toggle("sticky", !!sticky);
  if (text && !sticky) stNotifyTimer = setTimeout(() => {
    stProgress.textContent = "";
    stProgress.classList.remove("err");
  }, isErr ? 6000 : 3500);
}
// 传输进度/结果也走统一结果区（进度常驻，完成/失败由调用方传 sticky=false 超时消失）
function stStatus(text, isErr, sticky) { stNotify(text, isErr, sticky); }

// ---------------------------------------------------------------- 状态
// sessions: Map<id, {id, desc, term, termBox, fit, welcome, logText, dec, curPath, entries, selEntry, closed}>
// term: 该会话的 xterm Terminal（完整 ANSI 渲染）；termBox: 其挂载容器（随窗格移动）
const sessions = new Map();
let activeId = "home";          // "home" 或数字会话 id
let busyUploading = false;

// 保存日志用的原始输出缓冲：分块数组存，避免 logText += 的 O(n²) 字符串复制。
// 超 2MB 从头部丢块到 1MB 左右（渲染内存由 xterm scrollback 上限控制）。
const LOG_TXT_MAX = 2_000_000, LOG_TXT_KEEP = 1_000_000;
function logAppend(s, text) {
  if (!s.logChunks) s.logChunks = [];
  s.logChunks.push(text);
  const len = (s.logLen || 0) + text.length;
  s.logLen = len;
  if (len > LOG_TXT_MAX) {
    while (s.logChunks.length > 1 && s.logLen > LOG_TXT_KEEP) {
      s.logLen -= s.logChunks.shift().length;
    }
  }
}
function logTextOf(s) { return s.logChunks ? s.logChunks.join("") : ""; }

// ---------------------------------------------------------------- 通用工具

function stripAnsi(s) {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")  // OSC（窗口标题等）
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")          // CSI（颜色/光标等）
    .replace(/\x1b[@-Z\\-_]/g, "");                     // 其余 ESC 序列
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

// ---------------------------------------------------------------- 关键词高亮（xterm 写入前 ANSI 感知染色，默认开启）
// 纯文本段中的日志关键词 / IP 地址染色：错误（not found / timed out / refused 等）粗红、
// 警告（warning / deprecated / retry）粗黄、debug 灰、info 青、成功状态（done / running 等）绿、IP 紫。
// 服务器自己输出 ANSI 颜色的段不动（只染无显式前景色的文本）；检测到备用屏缓冲
// （vim/htop 等全屏程序 \x1b[?1049h 切换）时整体旁路；chunk 边界截断的转义序列 /
// 关键词前缀暂存尾缓冲，40ms 定时兜底冲刷，避免半截词永久滞留。

const KW_PREF_KEY = "kw_highlight_pref";
let kwPrefOn = localStorage.getItem(KW_PREF_KEY) !== "0";

// 词表按"开发常用"设计：
// 组1 错误粗红：fatal/error/failed 系 + not found/no such/timed out/unreachable 等经典报错短语
// 组2 警告粗黄：warning/deprecated/retry/skipped/pending/inactive/stale
// 组3 debug 灰、组4 info 青：verbose/trace 归入 debug，notice 归入 info
// 组5 成功绿：success/done/ok/passed/running/listening/established 等状态词
// 组6 IP 紫：IPv4 地址
// 全部 \b 词边界匹配（ok 不会命中 token、active 不会命中 inactive），大小写不敏感
const KW_RE = /\b(fatal|error|failed|fail|failure|unable|invalid|cannot|denied|refused|forbidden|unauthorized|reject(?:ed)?|critical|panic|not found|no such|unreachable|timeout|timed out|illegal|abort(?:ed)?|corrupt(?:ed)?|unexpected|missing|unknown|unrecognized|exception|traceback|segmentation fault|segfault|killed|out of memory|broken pipe|dead)\b|\b(warning|warn|deprecated|obsolete|retry(?:ing)?|skip(?:ping|ped)?|pending|inactive|stale)\b|\b(debug|verbose|trace)\b|\b(info|notice)\b|\b(success(?:ful|fully)?|completed?|done|ok|passed|ready|online|connected|established|listening|started|running|active|enabled|available|healthy)\b|\b(\d{1,3}(?:\.\d{1,3}){3})\b/gi;
const KW_SGR = ["1;31", "1;33", "90", "36", "32", "35"];   // 组1错误粗红 / 2警告粗黄 / 3debug灰 / 4info青 / 5成功绿 / 6IP紫
// KW_WORDS 仅用于帧尾"半个关键词"暂存判定（跨帧截断时等下一帧拼全再染，避免半截词漏染）。
// 短语拆成单词收录（not found → not/not…found），不参与染色本身。
const KW_WORDS = ["fatal", "error", "failed", "fail", "failure", "unable", "invalid", "cannot", "denied",
  "refused", "forbidden", "unauthorized", "rejected", "reject", "critical", "panic", "unreachable",
  "timeout", "timed", "illegal", "aborted", "abort", "corrupted", "corrupt", "unexpected", "missing",
  "unknown", "unrecognized", "exception", "traceback", "segmentation", "segfault", "killed", "dead",
  "memory", "out", "broken", "pipe", "found", "such", "not",
  "warning", "warn", "deprecated", "obsolete", "retrying", "retry", "skipped", "skipping", "skip", "pending", "inactive", "stale",
  "debug", "verbose", "trace", "info", "notice",
  "success", "successful", "successfully", "completed", "complete", "done", "ok", "passed", "ready",
  "online", "connected", "established", "listening", "started", "running", "active", "enabled", "available", "healthy"];

// 纯文本段染色（SGR 注入后用 39 恢复默认前景色；该段本来无自定义前景色，故 39 即还原）
function kwColorize(seg) {
  return seg.replace(KW_RE, (m, p1, p2, p3, p4, p5) => {
    const g = p1 !== undefined ? 1 : p2 !== undefined ? 2 : p3 !== undefined ? 3
      : p4 !== undefined ? 4 : p5 !== undefined ? 5 : 6;
    return `\x1b[${KW_SGR[g - 1]}m${m}\x1b[39m`;
  });
}

// SGR 参数流 → 是否处于显式前景色状态（38/30-37/90-97 置位，0/39 复位）
function kwSgrFg(ps, prev) {
  let fg = prev;
  for (let i = 0; i < ps.length; i++) {
    const p = ps[i];
    if (Number.isNaN(p)) continue;
    if (p === 0 || p === 39) fg = false;
    else if (p === 38) { fg = true; i += ps[i + 1] === 5 ? 2 : 4; }
    else if ((p >= 30 && p <= 37) || (p >= 90 && p <= 97)) fg = true;
  }
  return fg;
}

// 状态机处理一块输出：拆转义序列（CSI/OSC/双字符）、跟踪前景色与备用屏状态，
// 文本段按当前状态决定是否染色；返回 { out, tail }。
// noHold：跳过尾部关键词片段暂存——交互回显（小帧）必须全量即时显示，
// 否则快打字时每帧末尾的字母/数字都被暂存 40ms，表现为"输入不跟手"。
function kwProcess(s, text, force, noHold) {
  const st = s.kw || (s.kw = { fg: false, alt: false });
  let out = "", i = 0, runStart = 0, escIncomplete = false;
  const n = text.length;
  const flush = (end) => {
    if (end > runStart) {
      const seg = text.slice(runStart, end);
      out += (!kwPrefOn || st.alt || st.fg) ? seg : kwColorize(seg);
    }
  };
  while (i < n) {
    if (text[i] !== "\x1b") { i++; continue; }
    const c1 = text[i + 1];
    if (c1 === undefined) { escIncomplete = true; break; }
    if (c1 === "[") {                       // CSI：ESC [ 参数 final(0x40-0x7E)
      let j = i + 2;
      while (j < n && !(text[j] >= "@" && text[j] <= "~")) j++;
      if (j >= n) { escIncomplete = true; break; }
      flush(i);
      const body = text.slice(i + 2, j), fin = text[j];
      if (fin === "m") {
        const ps = body === "" ? [0] : body.split(";").map((v) => parseInt(v === "" ? "0" : v, 10));
        st.fg = kwSgrFg(ps, st.fg);
      } else if (fin === "h" || fin === "l") {
        if (/\?10(?:49|47)|\?47/.test(body)) st.alt = fin === "h";   // 备用屏切换
      }
      out += text.slice(i, j + 1);
      i = j + 1;
      runStart = i;
    } else if (c1 === "]") {                // OSC：ESC ] ... (BEL | ESC \)
      let j = i + 2;
      while (j < n && text[j] !== "\x07" && !(text[j] === "\x1b" && text[j + 1] === "\\")) j++;
      if (j >= n) { escIncomplete = true; break; }
      flush(i);
      const end = text[j] === "\x07" ? j + 1 : j + 2;
      out += text.slice(i, end);
      i = end;
      runStart = i;
    } else {                                // 双字符转义（ESC 7 / ESC 8 / ESC = 等）
      flush(i);
      out += text.slice(i, Math.min(n, i + 2));
      i += 2;
      runStart = Math.min(n, i);
    }
  }
  // 尾部滞留：先决定暂存片段，再冲刷（片段不能先进 out，否则既显示又滞留会重复输出）
  let tail = "";
  if (escIncomplete) {
    flush(i);
    tail = text.slice(i);
    if (force) { out += tail; tail = ""; }  // 兜底冲刷：40ms 无后续，不完整转义原样输出
  } else {
    let frag = "";
    if (!force && !noHold && kwPrefOn) {   // 可能是"被截断的关键词/IP 前缀"的尾部片段
      const m = text.slice(runStart).match(/[A-Za-z]+$|\d{1,3}(?:\.\d{0,3}){0,3}\.?$/);
      if (m) {
        const f = m[0];
        const hold = /[.\d]/.test(f) ? true
          : KW_WORDS.some((k) => k.startsWith(f.toLowerCase()) && k.length > f.length);
        if (hold) frag = f;
      }
    }
    flush(n - frag.length);
    tail = frag;
  }
  return { out, tail };
}

// ssh-data 写入前过滤入口：合并上一帧尾缓冲，处理，尾缓冲挂 40ms 兜底定时器。
// 小帧（<256 字符，交互回显/tab 补全特征）跳过关键词尾部暂存，全量即时显示；
// 大帧（日志洪流）保留暂存——帧间隔通常 <16ms，下一帧会立即拼全，无感。
// 洪流旁路：write 队列已有积压且本帧较大（>8KB）时跳过 KW_RE 染色——
// 解压/编译类洪流里关键词命中价值极低，正则开销却是每帧几 ms，先保交互流畅。
function kwFilter(s, text) {
  if ((s.writeBusy || 0) >= 1 && text.length > 8192) {
    const pend = s.kwTail || "";
    if (pend) { s.kwTail = ""; clearTimeout(s.kwTimer); s.kwTimer = null; }
    // 旁路 kwProcess 时仍需跟踪备用屏切换（\x1b[?1049/?47 h/l），否则染色层的
    // alt 状态失步：洪流中/后进 vim、htop 时纯文本段会被误染色
    const st = s.kw || (s.kw = { fg: false, alt: false });
    const re = /\x1b\[\?(?:1049|47)([hl])/g;
    let m;
    while ((m = re.exec(text))) st.alt = m[1] === "h";
    return pend + text;   // 原样透传（不染色）
  }
  const pend = s.kwTail || "";
  if (pend) { s.kwTail = ""; clearTimeout(s.kwTimer); s.kwTimer = null; }
  const { out, tail } = kwProcess(s, pend + text, false, text.length < 256);
  if (tail) {
    s.kwTail = tail;
    s.kwTimer = setTimeout(() => {
      s.kwTimer = null;
      if (s.closed || !s.term) { s.kwTail = ""; return; }
      const t = s.kwTail || "";
      s.kwTail = "";
      if (t) writeRaw(s, kwProcess(s, t, true).out, () => { calibrateCdFromScreen(s); scheduleScrollBtn(); });
    }, 40);
  }
  return out;
}

// ssh-data 写入终端：带背压控制 + 仅在 cd 跟随校准窗口活跃时才挂写入回调。
// 背压：xterm.write 是异步队列（内部 12ms 让出），若到达速度持续高于解析速度
// （如 tar 解压内核数 MB 输出），队列无限积压，且用户按键会触发 xterm 的
// 输入同步冲刷路径，表现为"所有终端按键都没反应"。这里用写完回调驱动：
//   积压 >=2 帧不再 write，数据进 stash 暂存；每写完一块冲刷一块，始终最多
//   2 块在队列 —— xterm 队列永远很短，主线程保持可响应（实验验证 5MB 洪流
//   全程 2.8s、按键延迟 <20ms）。stash 超 4MB 放弃渲染（日志完整保留）。
const WRITE_STASH_MAX = 4 * 1024 * 1024;

function writeRaw(s, data, onDone) {
  if (s.closed) { s.stash = null; s.stashBytes = 0; s.writeBusy = 0; return; }
  const t = ensureTerm(s);
  if ((s.writeBusy || 0) >= 2) {
    if (!s.stash) { s.stash = []; s.stashBytes = 0; }
    if (s.stashBytes + data.length <= WRITE_STASH_MAX) {
      s.stash.push(data);
      s.stashBytes += data.length;
    } else if (!s.stashDropped) {
      s.stashDropped = true;   // 只提示一次
      writeRaw(s, kwPlain(s, "\r\n\x1b[33m[SmartXterm] 输出洪流过大，部分内容已跳过渲染（日志记录完整保留，可用 Ctrl+C 暂停输出源）\x1b[0m\r\n"));
    }
    if (onDone) onDone();   // 洪流暂存时不阻塞调用方逻辑
    return;
  }
  s.writeBusy = (s.writeBusy || 0) + 1;
  t.write(data, () => {
    s.writeBusy--;
    if (s.stash && s.stash.length) flushStash(s);
    if (onDone) onDone();
  });
}

function flushStash(s) {
  if (!s.stash || !s.stash.length || (s.writeBusy || 0) >= 2) return;
  const chunk = s.stash.length === 1 ? s.stash[0] : s.stash.join("");
  s.stash = [];
  s.stashBytes = 0;
  s.stashDropped = false;
  writeRaw(s, chunk);
}

function writeTerm(s, data) {
  const t = ensureTerm(s);
  // 快速路径（绝大多数）：用户在底部、且无 cd 校准 → 直接写，不挂回调。
  const needCal = s.cdWatch && s.cdWatch.active && !s.closed && !s.local && !s.serial;
  const b = t.buffer && t.buffer.active;
  let keepView = 0;
  if (b && b.viewportY !== undefined && b.baseY !== undefined && b.viewportY < b.baseY) {
    keepView = b.baseY - b.viewportY;   // 正在向上翻历史：距底部的行数
  }
  if (keepView === 0 && !needCal) { writeRaw(s, data); scheduleScrollBtn(); return; }

  // 翻历史 / cd 校准窗口：write 后需要还原视口或读屏幕（洪流时 stash 可能
  // 暂存这部分数据 —— 视口保护丢一帧可接受，cd 校准有第 3 层 pwd 兜底）
  if ((s.writeBusy || 0) >= 2) { writeRaw(s, data); scheduleScrollBtn(); return; }
  s.writeBusy = (s.writeBusy || 0) + 1;
  t.write(data, () => {
    s.writeBusy--;
    scheduleScrollBtn();
    if (s.stash && s.stash.length) flushStash(s);
    // 视口保护：scrollback 溢出 trim 旧行会让视口突变（"卡一下跳到顶"），
    // 写入后按原来的"距底部行数"还原，保持用户正在看的位置不动。
    if (keepView > 0 && t.buffer && t.buffer.active) {
      const nb = t.buffer.active;
      const target = Math.max(0, nb.baseY - keepView);
      if (nb.viewportY !== target) { try { t.scrollToLine(target); } catch (_) {} }
    }
    if (needCal) calibrateCdFromScreen(s);
  });
}

// ---------------------------------------------------------------- 终端「滚动到底部」悬浮按钮
// 终端视口不在底部时显示（右下角悬浮），点击直接跳到底部；rAF 节流避免每帧读缓冲
let scrollBtnPending = false;
function scheduleScrollBtn() {
  if (scrollBtnPending) return;
  scrollBtnPending = true;
  requestAnimationFrame(() => { scrollBtnPending = false; updateScrollBtn(); });
}
function updateScrollBtn() {
  const btn = $("btn-scroll-bottom");
  if (!btn) return;
  const s = curSession();
  const b = s && s.term && s.term.buffer && s.term.buffer.active;
  const show = !!(s && !s.closed && b && b.type !== "alternate" &&
    b.baseY != null && b.viewportY != null && b.viewportY < b.baseY);
  btn.hidden = !show;
}
// 兜底轮询：xterm 异步写盘/滚动事件偶发不触发时也能及时显隐（读两个数字，开销可忽略）
setInterval(updateScrollBtn, 400);

// 无转义序列的纯文本写入（信息行等）：跟随关键词高亮偏好与备用屏状态。
// 统一把 \n 归一化为 \r\n：终端 convertEol=false 时 LF 只下移不回列，
// 光标停在提示符列时纯 \n 会让文本从上一行末尾列接着写（看起来像"居中"错位）
function kwPlain(s, text) {
  const out = (!kwPrefOn || (s.kw && s.kw.alt)) ? text : kwColorize(text);
  return out.replace(/\r?\n/g, "\r\n");
}

// ---------------------------------------------------------------- ZMODEM（sz/rz）防护
// sz/rz 走 ZMODEM 协议：服务器送出 CAN+'B'/'0' 开头的二进制帧流，xterm.js 不认识，
// 全部按转义序列渲染成满屏乱码并卡住终端（此前只能断开重连）。
// 检测到帧头即进入过滤模式：发送 ZMODEM 标准中止序列（6 连 CAN）让 sz/rz 立即退出，
// 后续帧丢弃不渲染（服务器端不受影响），短窗口静默后恢复渲染，终端无需重连；
// 文件上传/下载请走左侧 SFTP 面板。
const ZM_HEAD = /\x18[B0]/;   // 二进制帧头 CAN+'B' / hex 帧头 CAN+'0'

function zmHint(s, msg) {
  ensureTerm(s).write(kwPlain(s, `\r\n\x1b[33m[SmartXterm] ${msg}\x1b[0m\r\n`));
}

function zmFinish(s) {
  if (!s.zm) return;
  clearTimeout(s.zmTimer);
  s.zmTimer = null;
  s.zm = null;
  zmHint(s, "ZMODEM 传输已取消并忽略，终端已恢复；如有残留乱码可输入 clear 清屏。文件上传/下载请使用 SFTP 面板。");
}

// 返回 true：本帧属于 ZMODEM 流，已吞掉不渲染
function zmFilter(s, text) {
  if (s.zm) {
    // 只留尾部 64 字符用于结束判定，大文件传输不会撑内存
    s.zm.buf = (s.zm.buf + text).slice(-64);
    // sz 正常收尾：ZFIN 帧后紧跟 "OO"，此时立即恢复
    if (s.zm.buf.endsWith("OO") && s.zm.buf.slice(0, -2).includes("\x18B")) { zmFinish(s); return true; }
    clearTimeout(s.zmTimer);
    s.zmTimer = setTimeout(() => zmFinish(s), 2500);
    return true;
  }
  const m = ZM_HEAD.exec(text);
  if (!m) return false;
  // 帧头之前的普通文本（sz 命令回显、文件名等）照常渲染
  if (m.index > 0) {
    const head = text.slice(0, m.index);
    writeRaw(s, kwFilter(s, head));
    scheduleScrollBtn();
    logAppend(s, stripAnsi(head));
  }
  s.zm = { buf: text.slice(m.index) };
  s.zmTimer = setTimeout(() => zmFinish(s), 2500);
  invoke("ssh_send", { id: s.id, data: "\x18\x18\x18\x18\x18\x18" }).catch(() => {});
  zmHint(s, "检测到 ZMODEM 传输（sz/rz），已发送中止请求：终端不支持自动收发文件，二进制数据流已忽略（不影响服务器）。文件上传/下载请使用左侧 SFTP 面板。");
  return true;
}

listen("ssh-data", (e) => {
  const s = sessions.get(e.payload.id);
  if (!s) return;
  const text = s.dec.decode(b64ToBytes(e.payload.data), { stream: true });

  // 注入命令回显吞噬：手动注入是前端发出的命令，其 tty 回显与发送内容逐字符相同；
  // 匹配到完整命令后整段吞掉（静默执行），只渲染其后的正常输出。
  // 匹配前去掉 \r/\n：长命令回显会被终端按宽度折行，逐字匹配会失败（表现为
  // 注入"源码"整段显示在屏幕上）；3 秒未匹配则放弃吞噬、照常显示，兜底不丢数据
  if (s.injectEcho) {
    const ie = s.injectEcho;
    if (Date.now() - ie.since > 3000) {
      s.injectEcho = null;
      ensureTerm(s).write(kwFilter(s, ie.buf), () => calibrateCdFromScreen(s));
      logAppend(s, stripAnsi(ie.buf));
    } else {
      ie.buf += text;
      const flat = ie.buf.replace(/[\r\n]/g, "");
      const i = flat.indexOf(ie.cmd);
      if (i !== -1) {
        let fi = 0, raw = 0;
        while (raw < ie.buf.length && fi < i + ie.cmd.length) {
          const ch = ie.buf[raw];
          if (ch === "\r" || ch === "\n") { raw++; continue; }
          fi++; raw++;
        }
        const rest = ie.buf.slice(raw);
        s.injectEcho = null;
        if (rest) {
          const plain = stripAnsi(rest);
          if (s.cdProbe) collectPwdProbe(s, plain);
          ensureTerm(s).write(kwFilter(s, rest), () => calibrateCdFromScreen(s));
          logAppend(s, plain);
        }
      }
      return;   // 等待/吞噬期间不渲染
    }
  }

  if (zmFilter(s, text)) return;   // ZMODEM 帧流：吞掉不渲染，防乱码卡死
  const plain = stripAnsi(text);
  // 第 3 层 pwd 兜底：cd 后若提示符提不到路径，会发一条带标记的命令，从回显里抓绝对路径
  if (s.cdProbe) collectPwdProbe(s, plain);
  writeTerm(s, kwFilter(s, text));   // cd 校准窗口内才挂写入回调
  logAppend(s, plain);
  markSessionUnread(s);
});

listen("ssh-info", (e) => {
  const p = e.payload;
  // 有 id 且属于某会话：写入该会话缓冲；无 id：仅全局状态
  if (p.id != null) {
    const s = sessions.get(p.id);
    if (s && s.term) s.term.write(kwPlain(s, `\n[${p.time}] ${p.text}\n`));   // 信息行写入终端（跟随关键词高亮）
  }
  if (p.level === "error" && p.id != null) {
    const s = sessions.get(p.id);
    if (s) { s.closed = true; showReconnectHint(s); }
    renderTabs();
    renderPanes();   // 多窗格模式：更新窗格标题（已断开标记）
  }
  showStatus();
});

listen("ssh-closed", (e) => {
  const s = sessions.get(e.payload.id);
  if (s) {
    s.closed = true;
    if (s.zm) { clearTimeout(s.zmTimer); s.zmTimer = null; s.zm = null; }   // 清理 ZMODEM 过滤态
    s.injectEcho = null;   // 清理注入回显吞噬态
    showReconnectHint(s);
  }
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
    const tag = p.files > 0 ? ` [${p.idx}/${p.files}]` : "";   // 目录传输：第 i / 共 n 个文件
    stStatus(`${p.file}${tag}  ${fmtSize(p.transferred)}/${fmtSize(p.total)} (${pct}%)`, false, true);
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
  s.sysHist = s.sysHist || { cpu: [], mem: [], net: { up: [], down: [] } };
  if (!s.sysHist.net) s.sysHist.net = { up: [], down: [] };
  s.sysHist.cpu.push(cpuPct);
  s.sysHist.mem.push(memPct);
  s.sysHist.net.up.push(upMbps);
  s.sysHist.net.down.push(downMbps);
  for (const arr of [s.sysHist.cpu, s.sysHist.mem, s.sysHist.net.up, s.sysHist.net.down]) {
    if (arr.length > 30) arr.shift();
  }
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
    connParts,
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

// 网速值格式化（折线图右上角标签用）
function fmtMbpsLabel(v) {
  if (v == null) return "…";
  if (v >= 1000) return (v / 1000).toFixed(2) + " Gb/s";
  if (v >= 100) return v.toFixed(1) + " Mb/s";
  return v.toFixed(2) + " Mb/s";
}

// 采样序列 → 内联 SVG 折线；null 采样断开跳过
// pct=true 时按 0–100% 固定标度；否则按序列最大值动态标度（网速）
function sysSparkSvg(vals, color, pct = true) {
  const W = 220, H = 64, P = 5;
  const idx = vals.map((v, i) => (v == null ? null : i)).filter((v) => v !== null);
  if (idx.length < 2) return "";
  const maxV = pct ? 100 : Math.max(0.5, Math.max(...vals.filter((v) => v != null)) * 1.15);
  const x = (i) => P + (i / Math.max(1, vals.length - 1)) * (W - 2 * P);
  const y = (v) => H - P - (Math.max(0, Math.min(maxV, v)) / maxV) * (H - 2 * P);
  const pts = idx.map((i) => `${x(i).toFixed(1)},${y(vals[i]).toFixed(1)}`).join(" ");
  const last = vals[idx[idx.length - 1]];
  const tag = pct ? `${last}%` : fmtMbpsLabel(last);
  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">` +
    `<line x1="${P}" y1="${H - P}" x2="${W - P}" y2="${H - P}" stroke="rgba(128,128,128,.35)" stroke-width="1"/>` +
    `<line x1="${P}" y1="${P}" x2="${W - P}" y2="${P}" stroke="rgba(128,128,128,.2)" stroke-width="1" stroke-dasharray="3,3"/>` +
    `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round"/>` +
    `<text x="${W - P}" y="${P + 10}" text-anchor="end" font-size="11" fill="${color}">${tag}</text>` +
    `</svg>`;
}

const SYS_KINDS = {
  cpu:     { hist: (h) => h.cpu,            color: "#3b8eea", pct: true,  label: "CPU 占用" },
  mem:     { hist: (h) => h.mem,            color: "#0dbc79", pct: true,  label: "内存占用" },
  "net-up":   { hist: (h) => (h.net || {}).up || [],   color: "#e8a33d", pct: false, label: "上行速度" },
  "net-down": { hist: (h) => (h.net || {}).down || [], color: "#42b8d4", pct: false, label: "下行速度" },
  // 列表型悬浮：与折线卡同款弹层，内容为竖向逐条展示
  conns: { label: "TCP 连接（按本地端口）", list: (s) => (s.sysParsed && s.sysParsed.connParts) || [] },
  disk: {
    label: "磁盘挂载点用量",
    list: (s) =>
      ((s.sysParsed && s.sysParsed.disks) || [])
        .map((m) => { const i = m.lastIndexOf(":"); return i > 0 ? [m.slice(0, i), m.slice(i + 1)] : null; })
        .filter(Boolean),
  },
};

function showSysTip(kind, s, anchor) {
  sysHover = { kind };
  const t = ensureSysTip();
  const cfg = SYS_KINDS[kind] || SYS_KINDS.cpu;
  if (cfg.list) {
    // 列表型：每个条目竖向一行（TCP 按端口 / 磁盘按挂载点）
    const rows = cfg.list(s) || [];
    const body = rows.length
      ? rows.map((r) => {
          if (Array.isArray(r)) {
            // 磁盘：[挂载点, 使用率]；≥90% 标红
            const hot = parseInt(r[1], 10) >= 90;
            return `<div class="tip-row"><span>${esc(r[0])}</span><span class="${hot ? "tip-hot" : "tip-val"}">${esc(r[1])}</span></div>`;
          }
          // TCP："3 (port 22)" → port 22 | 3 条
          const m = String(r).match(/^(\d+) \(port (\d+)\)$/);
          return m
            ? `<div class="tip-row"><span>port ${esc(m[2])}</span><span class="tip-val">${esc(m[1])} 条</span></div>`
            : `<div class="tip-row"><span>${esc(String(r))}</span></div>`;
        }).join("")
      : `<div class="tip-empty">暂无数据</div>`;
    t.innerHTML = `<div class="tip-title">${cfg.label}（共 ${rows.length} 项）</div>` + body;
  } else {
    const hist = s.sysHist || { cpu: [], mem: [], net: { up: [], down: [] } };
    const vals = cfg.hist(hist);
    const label = `${cfg.label} · 最近 1 分钟`;
    const svg = sysSparkSvg(vals, cfg.color, cfg.pct);
    t.innerHTML = `<div class="tip-title">${label}（${vals.filter((v) => v != null).length} 个采样）</div>` +
      (svg || `<div class="tip-empty">采样不足，稍等片刻…</div>`);
  }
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
  // 每秒重渲染：保留本次运行期间的横向滚动位置（拖拽后由 sessionStorage 记录）
  const oldScroll = ssGet(SS_SCROLL.sys, 0);
  bar.innerHTML = "";
  const mk = (tag, cls, html) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (html) el.innerHTML = html;
    return el;
  };
  const item = (html) => { const el = mk("span", "sys-item", html); scroll.appendChild(el); return el; };
  const scroll = mk("div");
  scroll.id = "sysbar-scroll";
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
  const upEl = item(`⬆ ${d.upMbps === null ? "…" : d.upMbps.toFixed(2)} Mb/s`);
  upEl.title = "上行速度（悬浮显示最近 1 分钟折线图）";
  upEl.onmouseenter = () => showSysTip("net-up", s, upEl);
  upEl.onmouseleave = hideSysTip;
  const downEl = item(`⬇ ${d.downMbps === null ? "…" : d.downMbps.toFixed(2)} Mb/s`);
  downEl.title = "下行速度（悬浮显示最近 1 分钟折线图）";
  downEl.onmouseenter = () => showSysTip("net-down", s, downEl);
  downEl.onmouseleave = hideSysTip;
  // 连接：只显示总数，悬浮弹出按本地端口的竖排明细（与 CPU 折线卡同款样式）
  let connEl = null;
  if (d.conns) {
    connEl = item(`🔗 ${d.connsTotal}`);
    connEl.title = "TCP 连接（悬浮查看按本地端口明细）";
    connEl.onmouseenter = () => showSysTip("conns", s, connEl);
    connEl.onmouseleave = hideSysTip;
  }
  if (d.users) item(`👤 ${esc(d.users)}`);
  item(`⏱ ${fmtUp(d.upSec)}`);
  // 磁盘：只显示用量最高的挂载点（≥90% 标红），悬浮弹出全部挂载点竖排列表
  const dparts = d.disks
    .map((m) => { const i = m.lastIndexOf(":"); return i > 0 ? [m.slice(0, i), m.slice(i + 1)] : null; })
    .filter(Boolean);
  let diskEl = null;
  if (dparts.length) {
    const worst = dparts.reduce((a, b) => (parseInt(b[1]) > parseInt(a[1]) ? b : a));
    const hot = parseInt(worst[1]) >= 90;
    diskEl = item(`💾 ${hot ? '<span class="sys-warn">' : ""}${esc(worst[0])}: ${esc(worst[1])}${hot ? "</span>" : ""}`);
    diskEl.title = "磁盘挂载点用量（悬浮查看全部挂载点）";
    diskEl.onmouseenter = () => showSysTip("disk", s, diskEl);
    diskEl.onmouseleave = hideSysTip;
  }
  bar.appendChild(scroll);
  bindBarDrag(scroll, (left) => ssSet(SS_SCROLL.sys, left));
  // 悬浮中的项目：重渲染后重新挂到新元素上（保持卡片跟随每 2s 采样更新）
  const hoverAnchor = sysHover ? { cpu: cpuEl, mem: memEl, "net-up": upEl, "net-down": downEl, conns: connEl, disk: diskEl }[sysHover.kind] : null;
  if (hoverAnchor) showSysTip(sysHover.kind, s, hoverAnchor);
  scroll.scrollLeft = oldScroll;
  bar.hidden = false;
}

// ---------------------------------------------------------------- xterm.js 终端（完整 ANSI 渲染）
// 每个会话一个 Terminal 实例：颜色/光标控制/全屏程序（vim/htop）完整支持。
// 实例 DOM（s.termBox）可随窗格布局移动挂载；数据写入由 xterm 内部缓冲调度渲染。

const XTermCtor = window.Terminal;
const FitAddonCtor = window.FitAddon && window.FitAddon.FitAddon;
const WebglAddonCtor = window.WebglAddon;   // WebGL 渲染器（GPU 加速，DOM 渲染器在大量输出/滚动时卡顿）
const XTERM_SCROLLBACK = 2000;   // 回滚行数上限（终端内存主要开销项）

// WebGL 渲染器可用性：只在首次加载时探测一次。WebView2 若禁用 GPU/软件渲染会失败，
// 则全程使用默认 DOM 渲染器（功能不变，只是性能差一些）。
let webglAvailable = null;
function canUseWebgl() {
  if (webglAvailable !== null) return webglAvailable;
  webglAvailable = false;
  if (!WebglAddonCtor) return false;
  try {
    const cv = document.createElement("canvas");
    webglAvailable = !!(cv.getContext("webgl2") || cv.getContext("webgl"));
  } catch { webglAvailable = false; }
  return webglAvailable;
}

// 给会话挂载 WebGL 渲染器：t.open 之后调用；失败静默回退 DOM。
function attachWebgl(s) {
  const t = s.term;
  if (!t || s.webgl || !canUseWebgl()) return;
  try {
    const addon = new WebglAddonCtor();
    // 上下文丢失（GPU 重置/驱动切换）：卸载回退 DOM，避免终端黑屏
    if (addon.onContextLoss) addon.onContextLoss(() => { try { addon.dispose(); } catch (_) {} s.webgl = null; });
    t.loadAddon(addon);
    s.webgl = addon;
  } catch (_) { s.webgl = null; }
}

// 外观状态：由「终端外观」设置驱动；null = 跟随亮/暗主题默认值
let termThemeOverride = null;    // { background, foreground }
let termFontOverride = null;     // { fontFamily, fontSize }

// 从 CSS 变量取当前亮/暗主题的终端默认色（外观弹窗预填 + xterm 主题兜底）
function themeTermDefaults() {
  let bg = "#141414", fg = "#d4d4d4";
  try {
    if (typeof getComputedStyle === "function") {
      const cs = getComputedStyle(termContainer);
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

function xtermTheme() {
  const def = themeTermDefaults();
  const bg = (termThemeOverride && termThemeOverride.background) || def.bg;
  const fg = (termThemeOverride && termThemeOverride.foreground) || def.fg;
  return { background: bg, foreground: fg, cursor: fg, selectionBackground: "rgba(128,128,128,0.35)" };
}
// 终端画布边距同步：容器（#term-container/.xterm-box）背景始终与 xterm 画布同色，
// 消除自定义配色/换主题时四周露出主题底色的"白边"
function syncTermCanvasBg() {
  document.documentElement.style.setProperty("--term-canvas-bg", xtermTheme().background);
}

// 容器尺寸变化 → 重新适配行列数并同步远端 PTY
const termRO = typeof ResizeObserver === "function"
  ? new ResizeObserver((ents) => { for (const en of ents) { const s = en.target.__sess; if (s) fitTerm(s); } })
  : null;

// 终端显示宽度：ANSI 序列不算列，CJK/全角算 2 列，其余算 1 列（与 xterm.js 网格一致）。
// 画方框必须按"显示宽度"补齐，不能按字符数——否则含中文的行右边框会错位。
function termWidth(str) {
  const plain = String(str).replace(/\x1b\[[0-9;]*m/g, "");
  let w = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0);
    const full =
      cp === 0x2329 || cp === 0x232a ||
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x20000 && cp <= 0x3fffd);
    w += full ? 2 : 1;
  }
  return w;
}

// 软件版本号：初始化时由后端 app_version 覆盖为准确值；默认值仅用于后端尚未返回的极早时刻
let APP_VERSION = "3.4.2";

// SmartXterm 欢迎框（MobaXterm 风格）：ASCII 方框 + 居中标题 + 缩进条目 + 绿色标记 + 蓝色链接。
// 尺寸：框总宽 72 列，终端里左右各留 4 列（4 + 72 + 4 = 80，与终端最小 80 列一一对应）。
// 两个坑：① 中文是全角 2 列，右边框必须按 termWidth 补齐；② \n 不回列，统一用 \r\n。
// 刻意只用 ASCII 符号与标准中文标点，避开 □ ✓ · ═ 这类宽度有歧义的字符。
function welcomeBanner(head) {
  const C = { g: "\x1b[32m", c: "\x1b[36m", y: "\x1b[33m", m: "\x1b[35m", b: "\x1b[34m", d: "\x1b[90m", z: "\x1b[0m" };
  const OUTER = 4;   // 框在终端里左右各留 4 列
  const W = 70;      // 框内内容宽度（框总宽 72 = 70 + 2 条边框）
  const PAD = 2;     // 框内文字离边框 2 列
  const pre = " ".repeat(OUTER);
  const bar = pre + C.d + "+" + "-".repeat(W) + "+" + C.z;
  const row = (text) => pre + C.d + "|" + C.z + " ".repeat(PAD) + text +
    " ".repeat(Math.max(0, W - PAD * 2 - termWidth(text))) + " ".repeat(PAD) + C.d + "|" + C.z;
  const center = (text) => row(" ".repeat(Math.max(0, Math.floor((W - PAD * 2 - termWidth(text)) / 2))) + text);
  // 会话名过长时按显示宽度截断，保证右边框仍对齐
  const ellipsize = (s, max) => {
    if (termWidth(s) <= max) return s;
    let out = "", w = 0;
    for (const ch of s) { const cw = termWidth(ch); if (w + cw > max - 1) break; out += ch; w += cw; }
    return out + "…";
  };
  return ["", bar,
    center(C.c + "SmartXterm - SSH / SFTP 终端连接工具" + C.z),
    center(C.y + "(免费开源，让远程连接更简单)" + C.z),
    row(""),
    row(C.m + "  > " + C.z + "当前会话：" + ellipsize(head, 44)),
    row(C.g + "      * " + C.z + "SSH 连接已建立"),
    row(C.g + "      * " + C.z + "SFTP 文件传输就绪"),
    row(""),
    row(C.m + "  > " + C.z + "关于 SmartXterm"),
    row("      版本：v" + (APP_VERSION || "?")),
    row("      作者：心情"),
    row("      许可：免费开源，欢迎大家使用"),
    row(""),
    row(C.m + "  > " + C.z + "问题反馈 / 获取帮助"),
    row("      " + C.b + "https://github.com/xinhaojie/SmartXterm" + C.z),
    bar, "",
  ].join("\r\n");
}

// 为会话创建 xterm Terminal 并打开到其挂载容器（首次显示/首条数据前调用）
function ensureTerm(s) {
  if (s.term) return s.term;
  const box = document.createElement("div");
  box.className = "xterm-box";
  box.__sess = s;
  if (!XTermCtor) {
    // xterm 资源加载失败时的保底占位（正常嵌入构建不会走到）
    box.textContent = "[终端组件未加载]";
    s.term = { write() {}, getSelection() { return ""; }, paste() {}, focus() {}, clear() {}, options: {}, cols: 80, rows: 24 };
    s.termBox = box;
    return s.term;
  }
  const t = new XTermCtor({
    theme: xtermTheme(),
    fontFamily: (termFontOverride && termFontOverride.fontFamily) || "Consolas, 'Courier New', monospace",
    fontSize: (termFontOverride && termFontOverride.fontSize) || 13,
    cursorBlink: true,
    cursorStyle: "bar",              // 竖线光标（xterm 原生渲染，替代旧的 caret span）
    scrollback: XTERM_SCROLLBACK,
    convertEol: false,               // PTY 输出本就是 \r\n，不做转换
  });
  if (FitAddonCtor) {
    s.fit = new FitAddonCtor();
    t.loadAddon(s.fit);
  }
  t.open(box);
  attachWebgl(s);   // GPU 渲染（失败自动回退 DOM）
  t.onScroll(() => scheduleScrollBtn());   // 滚动时同步悬浮按钮显隐
  if (s.welcome) t.write(s.welcome);
  // 键盘拦截：Ctrl+C 复制所选（无选中则放行发 ^C）、Ctrl+V 走后端剪贴板粘贴；其余交给 xterm
  t.attachCustomKeyEventHandler((ev) => {
    if (ev.type !== "keydown") return true;
    if (hotkeyDispatch(ev)) return false;   // 快捷命令热键：拦截执行，不发给终端
    const k = ev.key.toLowerCase();
    if (ev.ctrlKey && !ev.altKey && !ev.metaKey && k === "c") {
      const sel = t.getSelection();
      if (sel) { clipWrite(sel).then(() => t.clearSelection()).catch(() => {}); return false; }
      return true;
    }
    if (ev.ctrlKey && !ev.altKey && !ev.metaKey && k === "v") {
      ev.preventDefault();
      clipRead().then((txt) => { if (txt) t.paste(txt.replace(/\r?\n/g, "\r")); }).catch(() => {});
      return false;
    }
    return true;
  });
  // 用户输入统一入口：xterm 把按键/粘贴/IME 文本转成标准终端序列后回调
  t.onData((data) => {
    if (s.closed && s.connParams) { closedKeyHandler(s, data); return; }   // 已断开的 SSH 会话：R 重连 / 其他键关闭
    if (data === "\r") detectCdFollow(s);   // 回车：先解析 cd 跟随（不向 shell 注入命令）
    sendInput(data);
  });
  // 右键（捕获阶段接管，拦掉 xterm 内建的 textarea 处理，避免它抢焦点/清空选区）：
  //   有选中 → 复制；无选中 → 粘贴（MobaXterm 风格，不弹菜单）
  box.addEventListener("mousedown", (ev) => {
    if (ev.button === 2) termRightSel = t.getSelection() || "";
  }, true);
  box.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const sel = termRightSel || t.getSelection() || "";
    termRightSel = "";
    if (sel) {
      t.focus();
      clipWrite(sel)
        .then(() => {
          t.clearSelection();                       // 复制成功后立即取消高亮，避免后续输入/粘贴难看
          const ds = window.getSelection();
          if (ds && ds.removeAllRanges) ds.removeAllRanges();
          stNotify(`复制成功（${sel.length} 个字符）`);
        })
        .catch((e) => stNotify(`复制失败：${e}`, true));
    } else {
      clipRead().then((txt) => {
        if (txt) t.paste(txt.replace(/\r?\n/g, "\r"));
        t.focus();
      }).then(() => stNotify("粘贴成功")).catch((e) => stNotify(`粘贴失败：${e}`, true));
    }
  }, true);
  if (termRO) termRO.observe(box);
  s.term = t;
  s.termBox = box;
  return t;
}

// 把会话终端挂载到指定容器（移动 = reparent；xterm 的 DOM 渲染器支持搬移）
// 共享容器（焦点窗格的 #term-container）同一时刻只保留一个会话的终端，
// 挂载前清掉其他会话残留的终端盒，避免切标签时画面叠加
function mountTerm(s, container) {
  if (!s || !container) return;
  ensureTerm(s);
  // DOM 移动（appendChild 到新容器）会让浏览器重置脱离文档节点的 scrollTop：
  // xterm 的 .xterm-viewport 滚动条归零，而内部 ydisp 不变 → "切标签后滚动条
  // 跑顶端、滚轮一动内容跳顶"。xterm 的 _handleScroll 在元素 detached 期间
  // （offsetParent 为空）直接忽略 scroll 事件，所以 ydisp 从未丢失；丢失的只是
  // DOM scrollTop，且只有渲染活动（输入/新数据触发 refresh→syncScrollArea）才会
  // 把它拉回 ydisp 对应位置——静止时没人管。这里挂载后主动按 ydisp 恢复。
  // 注意：必须先强制布局 flush（读 offsetHeight），否则刚插入的元素布局未算、
  // scrollTop 赋值会被 clamp 到 0（rAF 也在下一轮布局前，同样被 clamp）——
  // 此前两轮修复无效正是这个原因。scrollToLine/scrollLines 只改 ydisp，
  // ydisp 未变时是 no-op，修不了 DOM 滚动条。
  let vp = null;
  try { vp = s.termBox.querySelector(".xterm-viewport"); } catch (_) {}
  for (const c of [...container.children]) {
    if (c !== s.termBox && String(c.className || "").includes("xterm-box")) {
      container.removeChild(c);
    }
  }
  const moved = s.termBox.parentElement !== container;
  if (moved) container.appendChild(s.termBox);
  fitTerm(s);
  if (moved && vp) {
    const restore = () => {
      try {
        void vp.offsetHeight;   // 强制同步布局，scrollTop 赋值不再被 clamp
        const b = s.term.buffer.active;
        if (!b || b.viewportY <= 0) return;
        const rowH = vp.scrollHeight / Math.max(1, b.length);
        const target = b.viewportY * rowH;
        if (Math.abs(vp.scrollTop - target) >= 1) vp.scrollTop = target;
      } catch (_) {}
    };
    restore();
    requestAnimationFrame(() => requestAnimationFrame(restore));   // 双帧兜底
  }
  scheduleScrollBtn();   // 切换会话后同步悬浮按钮显隐
}

// 终端最小列数：欢迎框占 80 列（4 留白 + 72 框 + 4 留白），再窄就折行错位。
const MIN_TERM_COLS = 80;

// 按容器尺寸适配行列数，变化时通知远端（SSH window_change / ConPTY resize；串口无 PTY 忽略）
function fitTerm(s) {
  if (!s || !s.term || !s.termBox || !s.termBox.isConnected) return;
  if (s.fit) { try { s.fit.fit(); } catch (_) {} }
  let c = s.term.cols, r = s.term.rows;
  // 列数下限：容器再窄也不缩到 80 以下（宁可局部横向裁剪，也不让欢迎框折行）。
  // 窗口 minWidth 已在 tauri.conf.json 调到能容纳 80 列，这里是双保险。
  if (c < MIN_TERM_COLS && typeof s.term.resize === "function") {
    try { s.term.resize(MIN_TERM_COLS, r); c = MIN_TERM_COLS; } catch (_) {}
  }
  if (c > 0 && r > 0 && (c !== s.sentCols || r !== s.sentRows)) {
    s.sentCols = c;
    s.sentRows = r;
    invoke("ssh_resize", { id: s.id, cols: c, rows: r }).catch(() => {});
  }
}

// 纯文本提示写入（信息行/错误提示等，作用于当前激活会话）
function appendTerm(text) {
  const s = curSession();
  if (s && s.term) s.term.write(kwPlain(s, text));
}

// ---------------------------------------------------------------- 多窗格布局（视图菜单：单/双/四窗格）
// paneSlots[i] = 会话 id 或 "home"；焦点窗格持有真实 #term-panel，其余窗格为只读视图。
// 切换模式时按连接打开顺序填入 1/2/3/4 号窗格，多出的窗格显示首页占位（点击进首页，
// 首页新开的连接自动顺序填入空闲窗格）。

const PANE_MENU = [[1, "mi-pane-1", "单窗格"], [2, "mi-pane-2", "双窗格（左右）"], [4, "mi-pane-4", "四窗格（四宫格）"]];
// 终端面板与按钮容器：加载时缓存引用（renderPanes 会把它们移出文档，之后再 getElementById 会得到 null）
const termPanelEl = $("term-panel");
const termHeadBtnsEl = $("term-head-btns");
const termTitleEl = $("term-title");   // 终端框左上角当前会话名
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
  const sa = curSession();
  if (sa && sa.term) sa.term.focus();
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
  paneFocus = i;
  const sid = paneSlots[i];
  activateTab(typeof sid === "number" ? sid : "home");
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
  // 终端框左上角显示当前焦点会话名（单窗格模式下 pane-head 隐藏，这里是唯一标题）
  const focusSid = paneSlots[paneFocus];
  const focusS = typeof focusSid === "number" ? sessions.get(focusSid) : null;
  if (termTitleEl) termTitleEl.textContent = focusS
    ? focusS.desc + (focusS.closed ? "（已断开）" : "") : "终端";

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
      // 焦点窗格：移入真实终端面板，并把该会话的 xterm 终端挂进共享容器
      body.appendChild(tp);
      tp.hidden = false;
      placedTp = true;
      mountTerm(s, termContainer);
      if (paneMode > 1) {
        // 多窗格模式：终端面板自己的标题条隐藏，按钮移到窗格头
        if (headBtns && headBtns.parentElement !== head) head.appendChild(headBtns);
      }
    } else if (s) {
      // 非焦点窗格：直接挂载该会话自己的 xterm 终端（数据持续写入其内部缓冲）
      mountTerm(s, body);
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

// 后台会话收到新数据：标签名后绿灯闪烁。只更新状态而不重绘整个标签栏（数据洪流下避免开销）。
// 用户选中该会话（activateTab）时熄灭；没收到新数据始终熄灭。
function markSessionUnread(s) {
  if (!s || s.id === activeId || s.closed) return;
  if (s.unread) return;                       // 已在闪烁，无需重复改 DOM
  s.unread = true;
  const flash = document.querySelector(`#tabbar .tab[data-sid="${s.id}"] .tab-flash`);
  if (flash) flash.classList.add("on");
}
function clearSessionUnread(s) {
  if (!s || !s.unread) return;
  s.unread = false;
  const flash = document.querySelector(`#tabbar .tab[data-sid="${s.id}"] .tab-flash`);
  if (flash) flash.classList.remove("on");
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
    t.dataset.sid = String(s.id);
    t.title = s.desc + (s.closed ? "（已断开）" : "") + "（可拖动排序）";
    t.draggable = true;
    const dot = document.createElement("span");
    dot.className = "tab-dot" + (s.serial ? " serial" : "");   // 串口会话橙色圆点
    const label = document.createElement("span");
    label.className = "tab-label";
    label.textContent = s.desc;
    // 后台收到新数据：标签名后绿色闪烁圆点，选中该标签后熄灭（由 s.unread 控制显隐）
    const flash = document.createElement("span");
    flash.className = "tab-flash" + (s.unread ? " on" : "");
    flash.title = "后台有新输出";
    const x = document.createElement("span");
    x.className = "tab-x";
    x.title = "关闭";
    x.textContent = "×";
    x.onclick = (ev) => { ev.stopPropagation(); closeSession(s.id); };
    t.appendChild(dot);
    t.appendChild(label);
    t.appendChild(flash);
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
  activeId = id;
  const s = typeof id === "number" ? sessions.get(id) : null;
  $("home-page").hidden = id !== "home";
  $("session-page").hidden = id === "home";
  if (paneMode > 1) syncPaneSlots(id);
  else { paneSlots = [typeof id === "number" ? id : "home"]; paneFocus = 0; }
  if (s) {
    clearSessionUnread(s);   // 选中该会话：后台新数据绿灯熄灭
    ensureTerm(s);   // 首次激活时创建 xterm 实例（挂载由 renderPanes 完成）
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
  } else {
    $("sysbar").hidden = true;
    renderSftpTime(null);   // 首页无目录时间
  }
  renderTabs();
  renderPanes();
  // 挂载完成后适配尺寸并聚焦（等一帧让布局生效）
  if (s && s.term) setTimeout(() => { fitTerm(s); s.term.focus(); }, 50);
  showStatus();
}

function showStatus() {
  if (activeId === "home") {
    stConn.textContent = sessions.size ? `${sessions.size} 个会话` : "未连接";
    setSftpBase("SFTP 就绪");
    return;
  }
  const s = sessions.get(activeId);
  if (!s) return;
  stConn.textContent = s.closed ? `已断开（${s.desc}）` : `已连接（${s.desc}）`;
  setSftpBase(s.local ? "本地会话" : s.serial ? "串口控制台" : `SFTP · ${s.curPath}`);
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
    welcome: welcomeBanner(`已连接 ${desc} (会话 #${id})`),
    connParams: { ...params },   // 断开后按 R 重连时复用的连接参数
    logChunks: [],
    logLen: 0,
    dec: new TextDecoder("utf-8", { fatal: false }),
    curPath: "/",
    entries: [],
    selEntry: null,
    closed: false,
  };
  sessions.set(id, s);
  ensureTerm(s);   // 立即创建终端实例：输出可能先于用户查看到达
  saveHistory(params);
  renderTabs();
  renderHistory();
  // SSH 连接成功：自动展开侧边栏并打开 SFTP 页（skipAutoLoad：随后 loadSftpHome 精确加载 home 目录）
  setSidebarVisible(true);
  activateSideTab("sftp", true);
  if (activeId === "home") {
    // 用户仍在首页等待连接完成：切到新会话（原行为）
    activateTab(id);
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
    welcome: welcomeBanner(`本地 ${name} 终端 (会话 #${id})`),
    logChunks: [],
    logLen: 0,
    dec: new TextDecoder("utf-8", { fatal: false }),
    curPath: "/",
    entries: [],
    selEntry: null,
    closed: false,
  };
  sessions.set(id, s);
  ensureTerm(s);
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
    connParams: { kind: "serial", com: p.com, baud: p.baud, dataBits: p.dataBits, parity: p.parity, stopBits: p.stopBits, remark: p.remark || "" },  // 断开后按 R 重连用
    welcome: welcomeBanner(`串口 ${p.com}@${p.baud} ${p.dataBits}${p.parity === "odd" ? "O" : p.parity === "even" ? "E" : "N"}${p.stopBits} (会话 #${id})`),
    logChunks: [],
    logLen: 0,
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
  if (s) {
    // 释放 xterm 实例与其 DOM（否则已关会话的终端容器滞留在共享容器里，且占内存）
    if (s.kwTimer) { clearTimeout(s.kwTimer); s.kwTimer = null; }
    if (s.term && s.term.dispose) { try { s.term.dispose(); } catch (_) {} }
    if (s.termBox && s.termBox.parentElement) s.termBox.parentElement.removeChild(s.termBox);
  }
  sessions.delete(id);
  // 多窗格模式：剩余连接顺序压实到窗格里（如 4 窗格关掉 2 号，3/4 号前移），腾出的窗格显示首页
  if (paneMode > 1) {
    refillPanes();
    // 压实后焦点窗格跟随当前激活会话前移，避免真实终端面板与窗格标题错位串台
    const curIdx = paneSlots.indexOf(activeId);
    if (curIdx !== -1) paneFocus = curIdx;
  }
  // 所有连接都关闭时：自动展开侧边栏显示会话页，SFTP 页清空回初始状态（不再停留在上一个会话的目录）
  if (sessions.size === 0) {
    setSidebarVisible(true);
    activateSideTab("sessions");
    sftpPathInput.value = "/";
    renderList([]);
    setSftpBase("SFTP 就绪");
  }
  if (activeId === id) {
    const rest = [...sessions.keys()];
    activateTab(rest.length ? rest[rest.length - 1] : "home");
  } else {
    renderTabs();
    if (paneMode > 1) renderPanes();   // 关的不是焦点窗格也要重绘，否则已关会话仍占着窗格
  }
}

// ---------------------------------------------------------------- 断开重连
// SSH 会话断开后在终端内提示：按 R 重连（保留历史输出），按其他键关闭当前终端。
// 重连复用原连接参数新建后端连接，前端会话对象（xterm 历史、日志、关键词状态）
// 原样保留，仅替换会话 id，并维持标签/窗格顺序不变。

// 断开提示只写一次（后端 error 信息与 closed 事件可能先后到达）
// 注意：不要用 ═ ─ 等制表线做视觉对齐——等宽字体里全角中文与制表符宽度不一致，
// 终端稍窄就换行错位；纯文本短行任何宽度下都正常
function showReconnectHint(s) {
  if (!s || s.local || !s.connParams || s.reconnHinted) return;
  s.reconnHinted = true;
  const what = s.serial ? "串口" : "会话";
  ensureTerm(s).write(kwPlain(s, `\n[${what}已断开]\n按 R 重新连接（保留历史输出），按其他键关闭当前终端\n\n`));
}

function closedKeyHandler(s, data) {
  if (s.reconnecting) return;                                  // 重连进行中：忽略输入
  if (data === "r" || data === "R") reconnectSession(s).catch(() => {});
  else closeSession(s.id);                                     // 其他任意键：关闭当前终端
}

async function reconnectSession(s) {
  if (!s || !s.connParams || s.reconnecting) return;
  s.reconnecting = true;
  const t = ensureTerm(s);
  const p = { ...s.connParams };
  if (s.serial) {
    // 串口重连：重新打开同一 COM 口（参数不变），复用原会话对象、保留历史输出
    t.write(kwPlain(s, `[正在重连串口 ${p.com} @ ${p.baud} …]\n`));
    let newId;
    try {
      newId = await invoke("serial_start", {
        params: {
          port: p.com, baud: p.baud, dataBits: p.dataBits,
          parity: p.parity, stopBits: p.stopBits, flow: "none",
        },
      });
    } catch (e) {
      s.reconnecting = false;
      t.write(kwPlain(s, `[重连失败] ${e}\n按 R 重试，按其他键关闭终端\n`));
      return;
    }
    const oldId = s.id;
    const ordered = [...sessions.entries()].map(([k, v]) => [k === oldId ? newId : k, v]);
    sessions.clear();
    for (const [k, v] of ordered) sessions.set(k, v);
    s.id = newId;
    s.closed = false;
    s.reconnecting = false;
    s.reconnHinted = false;
    if (activeId === oldId) activeId = newId;
    for (let i = 0; i < paneSlots.length; i++) if (paneSlots[i] === oldId) paneSlots[i] = newId;
    t.write(kwPlain(s, `[已重连串口 ${p.com} (会话 #${newId})]\n`));
    renderTabs();
    renderPanes();
    if (activeId === newId) setTimeout(() => { fitTerm(s); if (s.term.focus) s.term.focus(); }, 50);
    showStatus();
    return;
  }
  t.write(kwPlain(s, `[正在重连 ${p.username}@${p.host}:${p.port} …]\n`));
  // 指纹已信任时 ensureHostTrust 直接返回，不弹窗；失败返回 { err } 供后续处理
  const tryConnect = async () => {
    const fp = await ensureHostTrust(p.host, p.port);
    if (!fp) return { cancel: true };
    p.expectedFp = fp;
    try { return { id: await invoke("ssh_connect", { params: p }) }; }
    catch (e) { return { err: String(e) }; }
  };
  let r = await tryConnect();
  if (r.err && r.err.includes("主机指纹校验失败")) {
    // 指纹不一致：确认是否为新机器（同一 IP 换机器/服务器重装都会触发），同意则覆盖重试
    const fps = r.err.match(/SHA256:[A-Za-z0-9+/=]{20,}/g) || [];
    const newFp = fps[fps.length - 1];
    const upd = await uiConfirm("检测到新的主机指纹",
      `同一地址 ${p.host}:${p.port} 呈现了与上次不同的主机指纹。\n\n已保存：${fps[0] || "?"}\n当前：${newFp || "?"}\n\n如果这是你新接入的机器（或服务器重装），更新后继续连接；如果不确定，请取消。`, "是新机器，更新并连接");
    if (upd && newFp) {
      const kh = knownHosts();
      kh[`${p.host}:${p.port}`] = newFp;
      saveKnownHosts(kh);
      r = await tryConnect();
    }
  }
  if (!r.id) {
    s.reconnecting = false;
    t.write(kwPlain(s, r.cancel ? "[已取消重连] 按 R 重试，按其他键关闭终端\n"
                                : `[重连失败] ${r.err}\n按 R 重试，按其他键关闭终端\n`));
    return;
  }
  // 成功：替换 id 并重建 Map 保持插入顺序（标签顺序不变）
  const oldId = s.id;
  const ordered = [...sessions.entries()].map(([k, v]) => [k === oldId ? r.id : k, v]);
  sessions.clear();
  for (const [k, v] of ordered) sessions.set(k, v);
  s.id = r.id;
  s.closed = false;
  s.reconnecting = false;
  s.reconnHinted = false;
  if (activeId === oldId) activeId = r.id;
  for (let i = 0; i < paneSlots.length; i++) if (paneSlots[i] === oldId) paneSlots[i] = r.id;
  // SFTP / 状态监视复位（旧连接的状态已失效）
  s.curPath = "/";
  s.entries = [];
  s.selEntry = null;
  s.sftpLoaded = false;
  s.sysParsed = null;
  s.sysPrev = null;
  s.sentCols = null;   // 后端新连接 PTY 从 120x32 起：清空已上报尺寸，强制重新同步实际行列数
  s.sentRows = null;
  t.write(kwPlain(s, `[已重连 ${s.desc} (会话 #${r.id})]\n`));
  saveHistory(p);
  renderTabs();
  renderHistory();
  loadSftpHome(s);
  if (sysmonPrefOn()) invoke("sysmon_start", { id: r.id }).catch(() => {});
  renderPanes();
  if (activeId === r.id) renderSysbar(s);   // 立即恢复状态条（不等下一秒监视数据）
  if (activeId === r.id) setTimeout(() => { fitTerm(s); if (s.term.focus) s.term.focus(); }, 50);
  showStatus();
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
  for (const id of ["lbl-com", "com-cell", "lbl-baud", "baud-cell", "lbl-data", "sel-data", "lbl-parity", "sel-parity", "lbl-stop", "sel-stop"]) $(id).hidden = !serial;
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
// 波特率选择「自定义…」时显示输入框
$("sel-baud").onchange = () => { $("in-baud-custom").hidden = $("sel-baud").value !== "custom"; };

// ---------------------------------------------------------------- 服务器主机指纹校验（防中间人攻击）
const KNOWN_HOSTS_KEY = "ssh_known_hosts";
function knownHosts() {
  try { return JSON.parse(localStorage.getItem(KNOWN_HOSTS_KEY) || "{}") || {}; } catch { return {}; }
}
function saveKnownHosts(m) { localStorage.setItem(KNOWN_HOSTS_KEY, JSON.stringify(m)); }

// 已保存指纹 → 直接返回用于本次校验；首次连接 → 探测指纹并请用户确认（取消则中止连接）
async function ensureHostTrust(host, port) {
  const key = `${host}:${port}`;
  const kh = knownHosts();
  if (kh[key]) return kh[key];
  const fp = await invoke("ssh_probe_fingerprint", { host, port });
  const ok = await uiConfirm("首次连接确认",
    `首次连接 ${host}:${port}\n\n服务器主机指纹 (SHA256)：\n${fp}\n\n请通过可信渠道核对无误后再信任。\n信任并保存后，每次连接将自动校验该指纹，防止中间人攻击。`, "信任并保存");
  if (!ok) return null;
  kh[key] = fp;
  saveKnownHosts(kh);
  return fp;
}

async function doConnect() {
  showConnError("");
  const btn = $("btn-conn");
  // 串口连接：端口 + 波特率 + 8N1 参数（数据位/校验/停止位），无认证信息
  if (connType() === "serial") {
    const com = $("sel-com").value;
    if (!com) { showConnError("未检测到可用串口，请插入设备后点 ↻ 刷新"); return; }
    // 波特率：预设直接取数字；「自定义」取输入框，校验正整数范围
    let baud = 0;
    if ($("sel-baud").value === "custom") {
      baud = parseInt($("in-baud-custom").value.trim(), 10);
      if (!(baud > 0 && baud <= 10000000)) { showConnError("请输入有效的自定义波特率（1 ~ 10000000）"); return; }
    } else {
      baud = parseInt($("sel-baud").value, 10) || 115200;
    }
    const p = {
      com,
      baud,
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
    const fp = await ensureHostTrust(p.host, p.port);   // 首次连接：探测指纹并请用户确认
    if (!fp) return;                                     // 用户取消信任 → 中止
    p.expectedFp = fp;
    await createSession(p);
    $("in-remark").value = ""; // 连接成功后清空备注，避免残留到下一条连接
  } catch (e) {
    const msg = String(e);
    if (msg.includes("主机指纹校验失败")) {
      // 指纹与已保存不一致：同一 IP 换了机器或服务器重装都会触发，交由用户确认是否新机器
      const fps = msg.match(/SHA256:[A-Za-z0-9+/=]{20,}/g) || [];
      const newFp = fps[fps.length - 1];
      const upd = await uiConfirm("检测到新的主机指纹",
        `同一地址 ${p.host}:${p.port} 呈现了与上次不同的主机指纹。\n\n已保存：${fps[0] || "?"}\n当前：${newFp || "?"}\n\n如果这是你新接入的机器（或服务器重装），更新后继续连接；如果不确定，请取消。`, "是新机器，更新并连接");
      if (upd && newFp) {
        const kh = knownHosts();
        kh[`${p.host}:${p.port}`] = newFp;
        saveKnownHosts(kh);
        try {
          p.expectedFp = newFp;
          await createSession(p);
          $("in-remark").value = "";
        } catch (e2) {
          showConnError(String(e2));
        }
      } else {
        showConnError("已取消连接：主机指纹校验失败（可能存在中间人攻击）");
      }
    } else {
      showConnError(msg);
    }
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

async function fillForm(h) {
  if (h.kind === "serial") {
    $("sel-ctype").value = "serial";
    // 历史波特率不在预设列表（自定义值）→ 切到「自定义」并回填输入框
    const baud = String(h.port || "");
    const preset = [...$("sel-baud").options].some((o) => o.value === baud);
    if (preset) { $("sel-baud").value = baud; $("in-baud-custom").value = ""; }
    else { $("sel-baud").value = "custom"; $("in-baud-custom").value = baud; }
    $("in-baud-custom").hidden = !preset ? false : true;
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
  $("in-password").value = "";   // 先清残留，避免串到另一条无保存凭据的记录
  $("in-keypass").value = "";
  syncConnTypeUI();
  // 凭据无感回填：从系统凭据管理器静默取回密码/私钥口令（不存在则保持为空）。
  // 必须 await：双击历史连接时紧接着就 doConnect 读密码框，不等待会读到空值，
  // 表现为"密码没保存"。单击场景不 await 也无妨，但统一等待更安全。
  const auth = h.auth || "password";
  const slot = auth === "key" ? "kp" : "pw";
  try {
    const v = await invoke("secret_load", { kind: "ssh", host: h.host, port: h.port, username: h.username, slot });
    if (v) $(auth === "key" ? "in-keypass" : "in-password").value = v;
  } catch (_) {}   // 静默增强：取不到不影响手动输入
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

// ---------------------------------------------------------------- 侧边栏拖拽排序（分组 / 组内条目）
// 同类之间拖动：分组拖分组、条目拖同组条目；顺序即时写入 localStorage，刷新后保持。
// 两种列表共用一套逻辑，由 opts 提供对应数据的读取、保存和重渲染函数。
let sideDrag = null;

function histKey(h) {
  return `${h.kind || "ssh"}\u0000${h.host}\u0000${h.port}\u0000${h.username}`;
}

// 按 keyFn 生成的键把 src 移到 dst 前/后；keyFn 可接收元素下标（命令项用下标做键）
function moveSideItem(arr, srcKey, dstKey, before, keyFn) {
  const find = (key) => { let at = -1; arr.forEach((x, i) => { if (keyFn(x, i) === key) at = i; }); return at; };
  const from = find(srcKey), dst = find(dstKey);
  if (from < 0 || dst < 0 || from === dst) return false;
  const [moved] = arr.splice(from, 1);
  let to = find(dstKey);
  if (!before) to++;
  arr.splice(to, 0, moved);
  return true;
}

function bindSideDrag(el, type, gid, key, opts) {
  el.draggable = true;
  el.addEventListener("dragstart", (ev) => {
    sideDrag = { type, gid, key };
    try { ev.dataTransfer.setData("text/plain", key || gid); ev.dataTransfer.effectAllowed = "move"; } catch (_) {}
    el.classList.add("dragging");
  });
  el.addEventListener("dragend", () => {
    sideDrag = null;
    el.classList.remove("dragging");
    document.querySelectorAll(".drag-over-top,.drag-over-bottom")
      .forEach((x) => x.classList.remove("drag-over-top", "drag-over-bottom"));
  });
  el.addEventListener("dragover", (ev) => {
    if (!sideDrag || sideDrag.type !== type) return;
    if (type === "item" && sideDrag.gid !== gid) return;   // 条目只在同组内排序
    ev.preventDefault();
    ev.stopPropagation();
    const r = el.getBoundingClientRect();
    const before = ev.clientY < r.top + r.height / 2;
    el.classList.toggle("drag-over-top", before);
    el.classList.toggle("drag-over-bottom", !before);
  });
  el.addEventListener("dragleave", () => el.classList.remove("drag-over-top", "drag-over-bottom"));
  el.addEventListener("drop", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    el.classList.remove("drag-over-top", "drag-over-bottom");
    const d = sideDrag;
    sideDrag = null;
    if (!d || d.type !== type || d.key === key) return;
    if (type === "item" && d.gid !== gid) return;
    const r = el.getBoundingClientRect();
    const before = ev.clientY < r.top + r.height / 2;
    const arr = opts.load();
    if (moveSideItem(arr, d.key, key, before, opts.keyFn)) opts.save(arr);
    opts.after();
  });
  // 行内图标按钮不参与拖动
  el.querySelectorAll(".grp-run,.grp-edit,.grp-del,.cmd-edit,.side-x").forEach((x) => {
    x.draggable = false;
    x.addEventListener("dragstart", (ev) => ev.preventDefault());
  });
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
      if (!(await uiConfirm("删除记录", `确认删除「${historyLabel(h)}」？\n已保存的密码/私钥口令将一并从系统凭据管理器清除。`, "删除"))) return;
      saveHistoryList(loadHistory().filter(
        (x) => !(x.host === h.host && x.port === h.port && x.username === h.username)
      ));
      // 同步清除凭据管理器里的密码与私钥口令（不存在时后端静默返回）
      for (const slot of ["pw", "kp"]) {
        invoke("secret_delete", { kind: "ssh", host: h.host, port: h.port, username: h.username, slot }).catch(() => {});
      }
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
      item.ondblclick = async () => { await fillForm(h); doConnect(); };  // 等凭据回填完再连接（否则密码读到空值）
      grid.appendChild(item);
    }
  }

  // 侧边栏（按分组渲染，可折叠）
  const box = $("side-history");
  box.innerHTML = "";
  const all = loadHistory();
  const groups = loadGroups();
  for (const g of groups) {
    const items = all.filter((h) => (h.group || "default") === g.id);
    const head = document.createElement("div");
    head.className = "grp-head";
    head.innerHTML = `<span class="tree-toggle">${g.collapsed ? "[+]" : "[-]"}</span>` +
      `<span class="tree-icon">${g.collapsed ? "📁" : "📂"}</span>` +
      `<span class="grp-name" title="${esc(g.name)}">${esc(g.name)}</span>` +
      `<span class="grp-ops"><span class="grp-edit" title="重命名分组">✎</span>` +
      (g.id === "default" ? "" : `<span class="grp-del" title="删除分组（记录移入默认）">×</span>`) +
      `<span class="grp-count">${items.length}</span>` + `</span>`;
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
    bindSideDrag(head, "group", g.id, g.id, {
      load: loadGroups, save: saveGroups, keyFn: (x) => x.id, after: renderHistory,
    });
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
        item.ondblclick = async () => { await fillForm(h); doConnect(); };  // 等凭据回填完再连接（否则密码读到空值）
        item.oncontextmenu = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          showCtx(ev.clientX, ev.clientY, histItemMenu(h));
        };
        bindSideDrag(item, "item", g.id, histKey(h), {
          load: loadHistory, save: saveHistoryList, keyFn: (x) => histKey(x), after: renderHistory,
        });
        wrap.appendChild(item);
      }
      box.appendChild(wrap);
    }
  }
  // 空状态提示放在分组下方（目录之后），而不是挤在分组上方
  if (all.length === 0 && groups.length <= 1) {
    box.insertAdjacentHTML("beforeend", `<div class="side-empty">暂无历史连接<br/>连接成功后自动记录</div>`);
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
    const msg = String(e);
    if (msg.includes("队列已满")) {
      // 输入通道积满通常意味着输出流被暂停（Ctrl+S 流控）：shell 卡在 write 上不读键盘
      appendTerm(kwPlain(s, "\n\x1b[33m[SmartXterm] 终端输入队列已满：终端输出可能被流控暂停（之前是否按过 Ctrl+S？）。按 Ctrl+Q 恢复输出流。\x1b[0m\n"));
    } else {
      appendTerm(`\n[发送失败] ${e}\n`);
    }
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

// ---------------------------------------------------------------- 终端 cd → SFTP 自动跟随
// 「自动切换」勾选后：回车提交命令时前端静态解析 cd 目标 → SFTP 无感跟随，
// 不向 shell 注入任何探测命令。
// 命令行来源：xterm 屏幕缓冲光标所在行（Tab 补齐/方向键历史/IME 输入的回显
// 都已完整写入缓冲，即用户所见真实命令行），剥离提示符后解析；
// 解析不出 cd 目标则放弃本次跟随，不猜测。

function sftpFollowOn() { return $("ck-follow").checked; }

// ---- cd 跟随三层校准（静态即时 → 提示符校准 → pwd 兜底）----
// 会话状态：s.cdWatch={active,since} 第1/2层窗口；s.cdProbe={active,buf,since} 第3层 pwd 探测。
// 三层逐级降级、任一层成功即止：准确度只升不降；提不到路径时退回第1层静态结果，不会更差。
const CD_CALIBRATE_MS = 1200;      // 第2层：等 shell 打印新提示符的窗口
const CD_PWD_TIMEOUT_MS = 2500;    // 第3层：pwd 命令回显的等待上限（shell 忙时可能排队）
const CD_PROBE_MARK = "__SFTP_CWD_DONE__";

// 从提示符行提取真实 cwd（绝对路径 / ~ / ~/sub）。只认以提示符符号结尾的行
// ——即 shell 执行完命令后打印的新提示符；命令回显行不以符号结尾，天然被排除。
// 覆盖 root@h:/etc# / [root@h /var/log]# / host:~$ / host ~ % / root@h:/# 等形态。
// PS1 只显示末级目录名（\W）或自定义无路径（>>> / oh-my-zsh）时提不到 → 返回 null，降级 pwd。
function cwdFromPrompt(line) {
  const t = line.replace(/\s+$/, "");
  if (!/[#$>%]$/.test(t)) return null;
  const head = t.slice(0, -1);
  const hits = head.match(/(^|[\s:@=])([/~][^\s]*)/g);
  if (!hits || !hits.length) return null;
  let p = hits[hits.length - 1].replace(/^[\s:@=]/, "").replace(/[\]}),]+$/, "");
  // 类 Unix 绝对路径才可信；// 开头多为误判（如 Windows 盘符 C:\...），交第3层 pwd 定夺
  if (p.startsWith("//")) return null;
  return p || null;
}

// 统一的目录应用入口：~ 结合 sftp_home 展开成绝对路径，其余直接跟随
function applyCdCwd(s, cwd) {
  if (!cwd) return;
  if (cwd === "~" || cwd.startsWith("~/")) {
    const sub = cwd === "~" ? "" : cwd.slice(1);
    invoke("sftp_home", { id: s.id })
      .then((home) => followSftpTo(s, home.replace(/\/+$/, "") + sub, true))
      .catch(() => {});
  } else {
    followSftpTo(s, cwd, true);
  }
}

// 第2层：ssh-data 真正写入屏幕缓冲后调用。窗口内读到新提示符就用它覆盖静态结果
// （可纠正 cd 失败误跳、cd $DIR / cd - 等静态无解的情况）。
function calibrateCdFromScreen(s) {
  const w = s.cdWatch;
  if (!w || !w.active || s.closed || s.local || s.serial || !sftpFollowOn()) return;
  if (Date.now() - w.since > CD_CALIBRATE_MS) return;   // 窗口已过：交给第3层/超时清理
  const line = termCursorLine(s);
  const cwd = cwdFromPrompt(line);
  if (cwd) {                                            // 提示符已到且含路径：用它覆盖静态结果
    w.active = false;                                   // 校准成功，结束第2层
    applyCdCwd(s, cwd);
    return;
  }
  // 提示符已刷新但不含路径（\W / 自定义 PS1）：不必再等窗口，静态有解即采信，无解走第3层
  if (w.static && /[#$>%]\s*$/.test(line)) w.active = false;
}

// 第3层：第2层窗口内提不到提示符路径时，单独发一条带标记的 pwd（不改写用户敲的 cd 命令）。
// 标记用 printf 拼接，命令回显里不会出现完整标记，只有 pwd 的真实回显行才会命中。
function startPwdProbe(s) {
  if (!s.cdWatch || !s.cdWatch.active || s.cdProbe || s.closed) return;
  s.cdWatch.active = false;
  s.cdProbe = { active: true, buf: "", since: Date.now() };
  invoke("ssh_send", { id: s.id, data: `pwd; printf '__SFTP_CWD_%s__\\n' DONE\r` })
    .catch(() => { s.cdProbe = null; });
  setTimeout(() => { if (s.cdProbe && s.cdProbe.active && Date.now() - s.cdProbe.since >= CD_PWD_TIMEOUT_MS) s.cdProbe = null; }, CD_PWD_TIMEOUT_MS + 50);
}

// 第3层采集：原始输出里找标记，取标记前最近的一行绝对路径（pwd 的结果）
function collectPwdProbe(s, plain) {
  const p = s.cdProbe;
  if (!p || !p.active || s.closed) return;
  p.buf += plain;
  if (p.buf.length > 8192) p.buf = p.buf.slice(-4096);
  const i = p.buf.lastIndexOf(CD_PROBE_MARK);
  if (i === -1) return;
  const lines = p.buf.slice(0, i).split(/\r?\n/);
  let cwd = null;
  for (let k = lines.length - 1; k >= 0; k--) {
    const ln = lines[k].replace(/\s+$/, "");
    if (/^\//.test(ln)) { cwd = ln; break; }
  }
  p.active = false;
  s.cdProbe = null;
  if (cwd) applyCdCwd(s, cwd);
}

function isCdCmd(line) {
  return /^cd(\s|$)/.test(line) && !/[&|;\\]$/.test(line);
}

// 从 xterm 屏幕缓冲读取光标所在行的完整文本（translateToString 去掉行尾空白）
function termCursorLine(s) {
  const b = s.term && s.term.buffer && s.term.buffer.active;
  if (!b || !b.getLine) return "";
  const ln = b.getLine(b.baseY + b.cursorY);
  return ln ? ln.translateToString(true) : "";
}

// 从屏幕行剥离提示符（prompt），还原真实命令行：
// 提示符以 [#$>%] 结尾（bash "user@h:~# "、zsh "host% "、"> " 等），
// 取首个分隔符之后的内容。找不到分隔符返回空串（放弃跟随）。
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

// 回车时探测 cd（xterm onData "\r" 时调用）：三层协作跟随 SFTP 目录。
// 第1层静态解析即时跟随（简单 cd 零延迟）；同时打开校准窗口，用执行后的真实提示符/结果纠正。
function detectCdFollow(s) {
  if (s.local || s.serial || !sftpFollowOn()) return;
  const probe = stripPrompt(termCursorLine(s));
  if (!probe || !isCdCmd(probe)) return;
  // 每次 cd 都重置校准状态：取消上一轮可能挂着的 pwd 探测，避免命令交错串台
  if (s.cdProbe) s.cdProbe.active = false;
  // 第1层：静态解析，成功则立即跟随（复杂 cd 解析不出，交给第2/3层）
  const cd = resolveCdPath(probe, s.curPath || "/");
  const w = s.cdWatch = { active: true, since: Date.now(), static: !!cd };
  if (cd) applyCdCwd(s, cd);
  // 第2层在 ssh-data 写入回调里逐帧尝试；超时仍未校准则由第3层 pwd 兜底
  // 用引用比对（s.cdWatch === w）：连续两次 cd 时，第一次的定时器不得误触发第二次
  setTimeout(() => {
    if (s.cdWatch === w && w.active && Date.now() - w.since >= CD_CALIBRATE_MS) startPwdProbe(s);
  }, CD_CALIBRATE_MS + 30);
}

async function followSftpTo(s, path, quiet) {
  if (!sftpFollowOn() || s.closed) return;
  const norm = path === "/" ? "/" : path.replace(/\/+$/, "");
  if (s.curPath === norm) return;
  await loadDir(norm, s, quiet);   // 后台会话也跟随；DOM 刷新仅限当前激活会话
}

$("btn-clear").onclick = () => {
  const s = sessions.get(activeId);
  if (s && s.term) s.term.clear();   // xterm 清屏（保留当前提示符行）
};

// 终端右下角「滚动到底部」悬浮按钮：跳到底部并焦点回终端
$("btn-scroll-bottom").onclick = () => {
  const s = curSession();
  if (s && s.term) { s.term.scrollToBottom(); s.term.focus(); }
  scheduleScrollBtn();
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
    await invoke("save_text_file", { path, content: logTextOf(s) });
    appendTerm(`\n[日志已保存] ${path}\n`);
  } catch (e) {
    uiAlert("保存失败", String(e));
  }
};

// ---------------------------------------------------------------- SFTP（作用于当前激活会话）

function curSession() {
  return typeof activeId === "number" ? sessions.get(activeId) : null;
}

// SFTP 列表排序：点击表头在名称/大小之间切换，再点切换顺向/逆向；目录始终排在前面。
// 排序偏好存 localStorage，对所有会话、所有目录生效，不影响原始数据。
const SFTP_SORT_KEY = "sftp_sort";
function loadSftpSort() {
  try {
    const v = JSON.parse(localStorage.getItem(SFTP_SORT_KEY) || "{}");
    return { key: ["size", "mtime"].includes(v.key) ? v.key : "name", dir: v.dir === "desc" ? "desc" : "asc" };
  } catch (e) { return { key: "name", dir: "asc" }; }
}
function saveSftpSort(v) { localStorage.setItem(SFTP_SORT_KEY, JSON.stringify(v)); }

function sortedSftpEntries(entries) {
  const srt = loadSftpSort();
  const sign = srt.dir === "asc" ? 1 : -1;
  const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
  return [...(entries || [])].sort((a, b) => {
    if (!!a.is_dir !== !!b.is_dir) return a.is_dir ? -1 : 1;   // 目录恒在文件之前
    let r = 0;
    if (srt.key === "size") {
      r = (Number(a.size) || 0) - (Number(b.size) || 0);
      if (r === 0) r = collator.compare(a.name, b.name);
    } else if (srt.key === "mtime") {
      r = (Number(a.mtime) || 0) - (Number(b.mtime) || 0);
      if (r === 0) r = collator.compare(a.name, b.name);
    } else {
      r = collator.compare(a.name, b.name);
    }
    return r * sign;
  });
}

// 文件修改时间：Unix 秒 → 本地 "MM-DD HH:MM"；无有效时间显示 "-"，完整时间放悬浮提示
function fmtSftpMtime(ts) {
  const n = Number(ts) || 0;
  if (n <= 0) return "-";
  const d = new Date(n * 1000);
  if (isNaN(d.getTime())) return "-";
  const p = (v) => String(v).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function fmtSftpMtimeFull(ts) {
  const n = Number(ts) || 0;
  if (n <= 0) return "未知";
  const d = new Date(n * 1000);
  if (isNaN(d.getTime())) return "未知";
  const p = (v) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function updateSftpHead() {
  const head = $("sftp-head");
  if (!head) return;
  const srt = loadSftpSort();
  head.querySelectorAll(".sh-col").forEach((el) => {
    const on = el.dataset.key === srt.key;
    el.classList.toggle("active", on);
    const arrow = el.querySelector(".sh-arrow");
    if (arrow) arrow.textContent = on ? (srt.dir === "asc" ? "▲" : "▼") : "";
    const keyName = el.dataset.key === "name" ? "名称" : el.dataset.key === "size" ? "大小" : "修改时间";
    el.title = `按${keyName}${srt.dir === "asc" ? "升序" : "降序"}，点击切换`;
  });
}

function bindSftpHead() {
  const head = $("sftp-head");
  if (!head) return;
  head.querySelectorAll(".sh-col").forEach((el) => {
    el.onclick = () => {
      const cur = loadSftpSort();
      const key = el.dataset.key;
      const dir = cur.key === key && cur.dir === "asc" ? "desc" : "asc";
      saveSftpSort({ key, dir });
      updateSftpHead();
      const s = curSession();
      if (s) renderList(s.entries);
    };
  });
  updateSftpHead();
}

function renderList(entries) {
  sftpList.innerHTML = "";
  for (const f of sortedSftpEntries(entries)) {
    const row = document.createElement("div");
    row.className = "sftp-row";
    row.innerHTML = `
      <span class="f-icon">${f.is_dir ? "📁" : "📄"}</span>
      <span class="f-name">${esc(f.name)}</span>
      <span class="f-size">${f.is_dir ? "<dir>" : fmtSize(f.size)}</span>
      <span class="f-time">${fmtSftpMtime(f.mtime)}</span>`;
    row.title = `${f.name}  ${f.perms}  修改时间: ${fmtSftpMtimeFull(f.mtime)}`;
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
    row.oncontextmenu = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      row.onclick();                     // 右键即选中该行，菜单操作作用于它
      showCtx(ev.clientX, ev.clientY, sftpCtxMenu(true));
    };
    sftpList.appendChild(row);
  }
}

// SFTP 列表右键菜单：条目上带下载/重命名/删除；全部含新建目录/刷新/上传文件/上传目录
// （操作按钮已移除，右键菜单是唯一入口；空白处右键同样可用）
function sftpCtxMenu(hasSel) {
  const items = [];
  if (hasSel) {
    items.push(
      { label: "⬇ 下载", fn: () => sftpDownloadSel() },
      { label: "✎ 重命名", fn: () => sftpRename() },
      { label: "🗑 删除", fn: () => sftpDelete() },
    );
  }
  items.push(
    { label: "📁 新建目录", fn: () => sftpMkdir() },
    { label: "⟳ 刷新", fn: () => $("btn-refresh").onclick() },
    { label: "⬆ 上传文件", fn: () => sftpUploadFiles() },
    { label: "📂 上传目录", fn: () => sftpUploadDir() },
  );
  return items;
}
sftpList.oncontextmenu = (ev) => {
  if (ev.target.closest && ev.target.closest(".sftp-row")) return;   // 行上有自己的菜单
  ev.preventDefault();
  ev.stopPropagation();
  showCtx(ev.clientX, ev.clientY, sftpCtxMenu(false));
};

async function loadDir(path, target, quiet) {
  const s = target || curSession();
  if (!s) { setSftpBase("无活动会话"); return; }
  if (s.local || s.serial) { if (activeId === s.id) setSftpBase(s.serial ? "串口会话不支持 SFTP" : "本地会话不支持 SFTP"); return; }
  if (s.closed) { if (activeId === s.id) setSftpBase("会话已断开，无法浏览"); return; }
  if (s.sftpBusy) return;                 // 上一次读取还在路上，避免乱序覆盖
  s.sftpBusy = true;
  if (activeId === s.id) setSftpBase("读取目录中…");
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
      setSftpBase(`SFTP · ${s.curPath} (${entries.length} 项)`);
    }
  } catch (e) {
    if (!quiet && activeId === s.id) setSftpBase("读取失败: " + e);   // quiet：猜测路径失败（cd 目标不存在）不打扰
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
      setSftpBase(`SFTP · ${s.curPath} (${entries.length} 项)`);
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

async function sftpMkdir() {
  const s = curSession();
  if (!s) return;
  const name = await uiPrompt("新建目录", "", "输入新目录名称：");
  if (!name) return;
  try {
    await invoke("sftp_mkdir", { id: s.id, path: joinPath(s.curPath, name) });
    await loadDir(s.curPath);
  } catch (e) { uiAlert("创建失败", String(e)); }
}

async function sftpRename() {
  const s = curSession();
  if (!s || !s.selEntry) { uiAlert("提示", "请先右键选中一个条目"); return; }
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
}

async function sftpDelete() {
  const s = curSession();
  if (!s || !s.selEntry) { uiAlert("提示", "请先右键选中一个条目"); return; }
  if (!(await uiConfirm("删除确认", `确认删除远程${s.selEntry.is_dir ? "目录" : "文件"}「${s.selEntry.name}」？`, "删除"))) return;
  try {
    await invoke("sftp_remove", {
      id: s.id,
      path: joinPath(s.curPath, s.selEntry.name),
      isDir: s.selEntry.is_dir,
    });
    await loadDir(s.curPath);
  } catch (e) { uiAlert("删除失败", String(e)); }
}

async function downloadEntry(f) {
  const s = curSession();
  if (!s) return;
  // 先强制归位桥接窗口：系统文件夹对话框弹出/关闭时，若透明桥接窗口卡在覆盖态
  // 会重新浮到最前，在软件外右键就会弹出 WebView2 默认菜单
  invoke("drop_bridge_park").catch(() => {});
  // 目录递归下载：后端自动识别，镜像整个目录树到本地同名子目录
  const folder = await invoke("pick_folder", {
    title: f.is_dir ? `选择保存目录（将在其下创建 ${f.name}/ 并递归下载）` : "选择保存目录",
  });
  if (!folder) return;
  const local = folder.replace(/[\\/]+$/, "") + "\\" + f.name;
  stStatus(`下载 ${f.name} …`, false, true);
  xferBegin();
  try {
    const n = await invoke("sftp_download", {
      id: s.id,
      remotePath: joinPath(s.curPath, f.name),
      localPath: local,
    });
    stStatus(`已下载 ${f.name}${f.is_dir ? "（目录）" : ""} (${fmtSize(n)})`);
  } catch (e) {
    stStatus(`下载 ${f.name} 失败：${e}`, true);
  }
  xferEnd();
}
function sftpDownloadSel() {
  const s = curSession();
  if (!s || !s.selEntry) { uiAlert("提示", "请先右键选中一个条目"); return; }
  downloadEntry(s.selEntry);
}

async function uploadOne(sessionId, localPath, remoteDir) {
  const name = localPath.replace(/^.*[\\/]/, "");
  const remote = joinPath(remoteDir, name);
  stStatus(`上传 ${name} …`, false, true);
  xferBegin();   // 文件或目录均支持（后端自动识别，目录递归上传）
  let ok = false;
  try {
    const n = await invoke("sftp_upload", { id: sessionId, localPath, remotePath: remote });
    stStatus(`已上传 ${name} (${fmtSize(n)})`);
    ok = true;
  } catch (e) {
    stStatus(`上传 ${name} 失败：${e}`, true);
  }
  xferEnd();
  return ok;
}

async function sftpUploadFiles() {
  const s = curSession();
  if (!s || s.closed) { uiAlert("提示", "无可用会话"); return; }
  const files = await invoke("pick_files", { title: "选择要上传的文件（文件夹请用「上传目录」或直接拖入）" });
  if (!files || files.length === 0) return;
  busyUploading = true;
  for (const f of files) {
    await uploadOne(s.id, f, s.curPath);
  }
  busyUploading = false;
  await loadDir(s.curPath);
}

// 上传目录：选一个本地文件夹，递归上传整个目录树（后端在当前远程目录下创建同名目录）
async function sftpUploadDir() {
  const s = curSession();
  if (!s || s.closed) { uiAlert("提示", "无可用会话"); return; }
  const folder = await invoke("pick_folder", { title: "选择要上传的文件夹（递归上传）" });
  if (!folder) return;
  busyUploading = true;
  await uploadOne(s.id, folder, s.curPath);
  busyUploading = false;
  await loadDir(s.curPath);
}

// ---------------------------------------------------------------- 传输取消（上传/下载、单文件/目录通用）

let xferBusy = 0;
function xferBegin() { xferBusy++; $("btn-xfer-cancel").hidden = false; }
function xferEnd() { xferBusy = Math.max(0, xferBusy - 1); if (xferBusy === 0) $("btn-xfer-cancel").hidden = true; }
$("btn-xfer-cancel").onclick = () => {
  const s = curSession();
  stStatus("正在取消传输…", false, true);
  if (s) invoke("sftp_transfer_cancel", { id: s.id }).catch(() => {});
};

// ---------------------------------------------------------------- 拖拽上传（Windows -> Linux，上传到当前会话目录）
// 方案：主窗口保持 dragDropEnabled:false（HTML5 拖动/标签排序不受影响），但 WebView2 在该
// 模式下拿不到拖入文件的真实路径（Tauri 2 已知限制）。因此配一个常驻屏幕外的透明桥接窗口
// drop-bridge（dragDropEnabled:true）：检测到文件拖入 → 把它移到主窗口上方接管系统 drop，
// 拿到真实路径后转发回来上传，随后桥接窗口归位屏幕外。文件与目录均支持（后端递归）。

let dropArmed = false;      // 文件正在拖入（mask 显示中）
let bridgeCovered = false;  // 桥接窗口已接管（此后主窗口收不到拖动事件，等桥接回报结果）
let dropWatchdog = 0;       // 兜底定时器：桥接窗口一旦卡在覆盖态，必须自动归位

function dropArm() {
  if (dropArmed) return;
  const s = curSession();
  if (!s || s.closed) return;   // 无可用会话：不接管，drop 落回主窗口无动作
  dropArmed = true;
  $("drop-mask").hidden = false;
  clearTimeout(dropWatchdog);
  // 10s 内没收到桥接回报（例如在软件外释放、drag-leave 丢失）：强制归位，避免透明窗口一直盖在主窗口上
  dropWatchdog = setTimeout(() => { if (dropArmed) dropDisarm(); }, 10000);
  invoke("drop_bridge_cover").then(() => { bridgeCovered = true; }).catch(() => {
    bridgeCovered = false;
    dropDisarm();               // 接管失败：收起提示，回落到 HTML5 drop 兜底
  });
}

function dropDisarm() {
  clearTimeout(dropWatchdog);
  dropArmed = false;
  bridgeCovered = false;
  $("drop-mask").hidden = true;
  invoke("drop_bridge_park").catch(() => {});
}

window.addEventListener("dragenter", (ev) => {
  if (!ev.dataTransfer || ![...ev.dataTransfer.types].includes("Files")) return;
  ev.preventDefault();
  dropArm();
});
window.addEventListener("dragover", (ev) => {
  if (!ev.dataTransfer || ![...ev.dataTransfer.types].includes("Files")) return;
  ev.preventDefault();
  dropArm();
});
// 桥接未接管时拖出窗口：直接复位（已接管则等桥接回报，不能在此复位否则会来回抖动）
window.addEventListener("dragleave", (ev) => {
  if (ev.relatedTarget === null && dropArmed && !bridgeCovered) dropDisarm();
});
// 主窗口失焦/拖动结束时兜底归位（含拖到软件外释放的情况）
window.addEventListener("blur", () => { if (dropArmed) dropDisarm(); });
window.addEventListener("dragend", () => { if (dropArmed) dropDisarm(); });

// 桥接窗口回报：拿到真实路径 → 上传；拖出/取消 → 复位
listen("drop-paths", async (e) => {
  const paths = e.payload || [];
  dropDisarm();
  const s = curSession();
  if (!s || s.closed || !paths.length) return;
  busyUploading = true;
  appendTerm(`\n=== 拖入 ${paths.length} 个条目，开始上传到 ${s.curPath} ===\n`);
  for (const p of paths) {
    await uploadOne(s.id, p, s.curPath);
  }
  busyUploading = false;
  await loadDir(s.curPath);
});
listen("drop-cancel", () => dropDisarm());

// 兜底：桥接未就位时 drop 落回主窗口。HTML5 DnD 大概率拿不到路径，尽力而为并给出提示
window.addEventListener("drop", async (ev) => {
  if (!ev.dataTransfer) return;
  const files = [...ev.dataTransfer.files];
  if (!files.length) {               // 标签排序等内部拖动，不拦截
    if (dragTabId !== null) ev.preventDefault();
    return;
  }
  ev.preventDefault();               // 否则 WebView 会直接打开文件
  if (dropArmed) dropDisarm();
  const s = curSession();
  if (!s || s.closed) return;
  const paths = files.map(filePathOf).filter(Boolean);
  if (!paths.length) {
    stStatus("未能获取拖入文件的本地路径，请改用工具栏「上传」按钮", true);
    return;
  }
  busyUploading = true;
  appendTerm(`\n=== 拖入 ${paths.length} 个条目，开始上传到 ${s.curPath} ===\n`);
  for (const p of paths) {
    await uploadOne(s.id, p, s.curPath);
  }
  busyUploading = false;
  await loadDir(s.curPath);
});

// ---------------------------------------------------------------- 菜单 / 弹窗 / 主题 / 侧边栏

// 统一侧边栏显隐：同步按钮箭头与 localStorage（三个标签按钮和自动场景共用）
function setSidebarVisible(visible) {
  document.body.classList.toggle("side-hidden", !visible);
  $("btn-sidebar").textContent = visible ? "«" : "»";
  localStorage.setItem("sidebar_visible", visible ? "1" : "0");
}

$("btn-sidebar").onclick = () => setSidebarVisible(document.body.classList.contains("side-hidden"));
if (localStorage.getItem("sidebar_visible") === "0") setSidebarVisible(false);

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
let activeSideTab = "sessions";

// 切换侧边栏标签页；skipAutoLoad=true 时不自动触发 SFTP 目录加载
function activateSideTab(name, skipAutoLoad) {
  activeSideTab = name;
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

// 三个竖排按钮：点击显示对应菜单并展开侧边栏；若该菜单已显示则折叠侧边栏
(() => {
  const tabs = document.querySelectorAll(".stab-icon");
  tabs.forEach((t) => {
    t.onclick = () => {
      const name = t.dataset.tab;
      if (!document.body.classList.contains("side-hidden") && activeSideTab === name) {
        setSidebarVisible(false);
      } else {
        activateSideTab(name);
        setSidebarVisible(true);
      }
    };
  });
})();

// ---------------------------------------------------------------- 快捷命令（localStorage 持久化，分组管理，点击发送到当前终端）

const CMD_KEY = "quick_cmds";
const CMD_GROUP_KEY = "cmd_groups";

// 命令图标候选（添加/编辑命令时点选）
const CMD_ICONS = ["⚡", "🔍", "📂", "📋", "💾", "🔄", "🌐", "📊", "🐧", "🐳", "🛠", "🧪", "📝", "🔑", "🚀", "🔥", "📡", "⏱", "✅", "❌", "⭐", "💡", "🧰", "🖥", "💻", "🔌", "☕", "🎯", "🧹", "📦"];

// 根据命令内容推断图标（无自定义图标时用），让每条命令都有直观标识
function inferCmdIcon(cmd) {
  const s = String(cmd || "").toLowerCase();
  if (/^\s*(tail\s+-f|tailf|less|more|cat)\b/.test(s)) return "📋";
  if (/^\s*(grep|rg|ack|awk|sed|find|locate)\b/.test(s)) return "🔍";
  if (/^\s*(cd|ls|ll|la|pwd|tree|mkdir|rmdir)\b/.test(s)) return "📂";
  if (/^\s*(git)\b/.test(s)) return "🔄";
  if (/^\s*(docker|kubectl|podman|helm)\b/.test(s)) return "🐳";
  if (/^\s*(top|htop|ps|free|df|du|vmstat|iostat|netstat|ss)\b/.test(s)) return "📊";
  if (/^\s*(ping|curl|wget|ssh|scp|rsync|nc|telnet|nslookup)\b/.test(s)) return "🌐";
  if (/^\s*(systemctl|service|reboot|shutdown)\b/.test(s)) return "⚙️";
  if (/^\s*(vim|vi|nano|emacs)\b/.test(s)) return "📝";
  if (/\b(rm|mv|cp|chmod|chown|chgrp)\b/.test(s)) return "🛠";
  if (/\b(python|pip|node|npm|yarn|pnpm|cargo|make|gcc|cmake)\b/.test(s)) return "🧪";
  if (/^\s*(sudo|su|passwd|useradd)\b/.test(s)) return "🔑";
  if (/^\s*(tar|zip|unzip|gzip|7z)\b/.test(s)) return "📦";
  if (/^\s*(clear|cls)\b/.test(s)) return "🧹";
  return "⚡";
}

// 显示用图标：自定义优先，否则按命令内容推断
function cmdIcon(c) { return c.icon || inferCmdIcon(c.cmd); }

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
      icon: c.icon || "",
      hotkey: typeof c.hotkey === "string" ? c.hotkey : "",   // 可选快捷键（如 "Ctrl+Alt+K" / "F3"），终端聚焦时触发
    }));
  } catch (e) { return []; }
}

function saveCmds(l) { localStorage.setItem(CMD_KEY, JSON.stringify(l)); }

// ---------------------------------------------------------------- 快捷键（绑定到快捷命令条目，终端聚焦时按下立即执行）
// 规则：F1~F12 可单独使用；字母/数字必须带 Ctrl 或 Alt（仅 Shift 不行，否则干扰正常输入）；
// Ctrl+C / Ctrl+V 被复制粘贴占用不允许绑定。录制在命令编辑弹窗完成；保存时若与其他命令
// 重复则自动改绑（旧命令解除）。执行复用 runCmd：自动执行命令附回车，手动命令仅输入。

const HK_RESERVED = new Set(["Ctrl+C", "Ctrl+V"]);
let pickedHotkey = "";     // 弹窗正在编辑的快捷键（保存时写入条目 / 工具映射）
let hkRecording = false;   // 录制中：全局捕获下一个按键
let hkEditIdx = -1;        // 正在编辑的命令下标（-1 = 新增），用于重复绑定提示
let hkRefreshFn = null;    // 录制结果刷新回调（由命令编辑弹窗 / 工具快捷键设置弹窗设置）

// 从 keydown 生成规范快捷键字符串；不符合规则返回 ""
function hkFromEvent(ev) {
  const code = ev.code || "";
  let key = "";
  const fk = code.match(/^F([1-9]|1[0-2])$/);
  const lk = code.match(/^Key([A-Z])$/);
  const dk = code.match(/^Digit([0-9])$/);
  if (fk) key = "F" + fk[1];
  else if (lk) key = lk[1];
  else if (dk) key = dk[1];
  else return "";                                   // 仅支持字母 / 数字 / F1~F12
  const mods = [];
  if (ev.ctrlKey) mods.push("Ctrl");
  if (ev.altKey) mods.push("Alt");
  if (ev.shiftKey) mods.push("Shift");
  if (!fk && mods.length === 0) return "";          // 裸字母/数字不允许
  if (!fk && !mods.includes("Ctrl") && !mods.includes("Alt")) return "";   // 仅 Shift 不允许
  return mods.join("+") + (mods.length ? "+" : "") + key;
}

// 该快捷键当前被哪条命令占用（excludeIdx 之外）
function hotkeyOwner(hk, excludeIdx) {
  if (!hk) return null;
  return loadCmds().find((c, i) => c.hotkey === hk && i !== excludeIdx) || null;
}

// 保存互斥：把 hk 从其他命令上解除（excludeIdx 保留）
function applyHotkeyExclusive(list, excludeIdx, hk) {
  if (!hk) return;
  list.forEach((c, i) => { if (i !== excludeIdx && c.hotkey === hk) c.hotkey = ""; });
}

// 修饰键按下（还没按主键）：保持录制，提示已按住的键
const HK_MOD_RE = /^(Control|Alt|Shift|Meta)(Left|Right)?$/;
let hkHadModDown = false;   // 本次录制是否捕获到过修饰键 keydown（被其他软件吞键时 keyup 不误取消）
let hkRecTimer = null;      // 录制超时保险：录制态绝不能卡住全局键盘

// 结束录制并复位所有录制按钮；msg 一次性提示交给当前弹窗刷新回调
function hkCancelRecording(msg) {
  clearTimeout(hkRecTimer);
  hkRecTimer = null;
  hkRecording = false;
  hkHadModDown = false;
  document.querySelectorAll("button.rec").forEach((b) => { b.textContent = "⌨ 录制"; b.classList.remove("rec"); });
  if (hkRefreshFn) hkRefreshFn(msg);
}
// 进入录制：6 秒无完整按键自动取消，防止 hkRecording 滞留导致全局键盘被吞
function hkStartRec() {
  hkRecording = true;
  hkHadModDown = false;
  pickedHotkey = "";
  clearTimeout(hkRecTimer);
  hkRecTimer = setTimeout(() => hkCancelRecording("录制超时已取消"), 6000);
}

// 录制：capture 阶段全局监听，优先于弹窗输入框与终端；hkRecording 由「录制」按钮置位
document.addEventListener("keydown", (ev) => {
  if (!hkRecording) return;
  if (HK_MOD_RE.test(ev.code || "")) {
    // 单独按 Ctrl/Alt/Shift：不吞事件（避免干扰其他软件的热键钩子/输入法），
    // 只记录状态等主键补全组合
    hkHadModDown = true;
    const mods = [];
    if (ev.ctrlKey) mods.push("Ctrl");
    if (ev.altKey) mods.push("Alt");
    if (ev.shiftKey) mods.push("Shift");
    const btn = document.querySelector("button.rec");
    if (btn) btn.textContent = mods.length ? `已按 ${mods.join("+")}，再按字母/数字/F1~F12` : "按下快捷键…（Esc 取消）";
    return;
  }
  ev.preventDefault();
  ev.stopPropagation();
  if (ev.key === "Escape") { hkCancelRecording("已取消录制"); return; }
  const hk = hkFromEvent(ev);
  if (!hk) { pickedHotkey = ""; hkCancelRecording("不支持的按键：请用 Ctrl/Alt(+Shift)+字母/数字 或 F1~F12"); return; }
  if (HK_RESERVED.has(hk)) { pickedHotkey = ""; hkCancelRecording(`${hk} 被复制/粘贴占用，不能作为快捷键`); return; }
  pickedHotkey = hk;
  hkCancelRecording();
}, true);

// 修饰键全部松开仍未按主键：取消本次录制（避免录制态滞留）。
// 注意：Ctrl 等 keydown 可能被其他注册了全局热键的软件吞掉（收不到 keydown 只收到 keyup），
// 此时 hkHadModDown=false，忽略 keyup 继续等待；即便彻底收不到事件，也有超时/点击双保险。
document.addEventListener("keyup", (ev) => {
  if (!hkRecording || !HK_MOD_RE.test(ev.code || "")) return;
  if (ev.ctrlKey || ev.altKey || ev.shiftKey) return;
  if (!hkHadModDown) return;
  hkCancelRecording("已取消录制（未按主键）");
}, true);

// 录制中点击任意处 = 取消录制（第二重保险）
document.addEventListener("mousedown", (ev) => {
  if (!hkRecording) return;
  hkCancelRecording("已取消录制");
}, true);

// 刷新录制行显示（命令弹窗打开时 DOM 存在；msg 优先显示一次性提示）
function hkDialogRefresh(msg) {
  const show = document.getElementById("dlg-hk-show");
  const warn = document.getElementById("dlg-hk-warn");
  if (!show) return;
  show.textContent = pickedHotkey || "未设置";
  if (!warn) return;
  if (msg) { warn.textContent = msg; return; }
  const owner = hotkeyOwner(pickedHotkey, hkEditIdx);
  warn.textContent = owner ? `⚠ 已绑定「${cmdLabel(owner)}」，保存后改绑到本命令` : "";
}

// 终端 keydown 拦截入口：命中命令快捷键则执行、命中工具快捷键则开/关工具弹窗
// （true = 事件已消费，不再发给终端）
function hotkeyDispatch(ev) {
  if (ev.repeat) return false;
  const hk = hkFromEvent(ev);
  if (!hk) return false;
  const hit = loadCmds().find((c) => c.hotkey === hk);
  if (hit) {
    ev.preventDefault();
    const sa = curSession();
    if (!sa || sa.closed) { stNotify(`快捷键 ${hk}：当前没有已连接的会话`, true); return true; }
    runCmd(hit);
    stNotify(`快捷键 ${hk} → ${cmdLabel(hit)}`);
    return true;
  }
  const kind = toolHotkeyHit(hk);
  if (kind) {
    ev.preventDefault();
    toggleToolByKind(kind);
    return true;
  }
  return false;
}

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

// ---------------------------------------------------------------- 内置快捷命令（开发 / 运维常用）
// 首次启动或内置版本升级时合并进 localStorage；之后与普通命令没有任何区别：
// 可点击发送、改备注/图标/间隔、切换自动执行、移动分组、删除、随分组导出。
// 界面不显示"内置"标记；内部仅用固定分组 id 做去重和「恢复内置命令」。
const BUILTIN_CMD_VERSION = 1;
const BUILTIN_CMD_GROUPS = [
  { id: "b_sys",   name: "系统信息",   collapsed: true },
  { id: "b_proc",  name: "进程管理",   collapsed: true },
  { id: "b_log",   name: "日志排查",   collapsed: true },
  { id: "b_net",   name: "网络诊断",   collapsed: true },
  { id: "b_file",  name: "文件与磁盘", collapsed: true },
  { id: "b_svc",   name: "服务与计划", collapsed: true },
  { id: "b_dev",   name: "开发构建",   collapsed: true },
  { id: "b_docker", name: "容器编排",  collapsed: true },
  { id: "b_db",    name: "数据库",     collapsed: true },
  { id: "b_auth",  name: "权限与用户", collapsed: true },
];

// [备注, 命令, 分组, 自动执行(回车), 图标]
// 含 <占位符> 的命令默认只输入不回车，改完再手动执行，避免误操作。
const BUILTIN_CMDS = [
  // 系统信息
  ["内核与架构", "uname -a", "b_sys", true, "🖥"],
  ["系统发行版", "cat /etc/os-release", "b_sys", true, "🐧"],
  ["主机概览", "hostnamectl", "b_sys", true, "🖥"],
  ["CPU 信息", "lscpu", "b_sys", true, "🧠"],
  ["内存使用", "free -h", "b_sys", true, "📊"],
  ["磁盘空间", "df -hT", "b_sys", true, "💾"],
  ["负载与运行时长", "uptime", "b_sys", true, "⏱"],
  ["当前时间", "date '+%F %T %Z'", "b_sys", true, "🕐"],
  // 进程管理
  ["进程列表", "ps -ef | head -50", "b_proc", true, "🐧"],
  ["CPU 占用 Top20", "ps aux --sort=-%cpu | head -20", "b_proc", true, "📊"],
  ["进程树", "pstree -p", "b_proc", true, "🌳"],
  ["按名称查进程", "pgrep -a <关键字>", "b_proc", false, "🔍"],
  ["强制结束进程", "kill -9 <PID>", "b_proc", false, "❌"],
  ["端口对应进程", "lsof -i :<端口>", "b_proc", false, "🔌"],
  ["线程级监控", "top -H", "b_proc", true, "📊"],
  // 日志排查
  ["系统日志", "tail -f /var/log/messages", "b_log", true, "📋"],
  ["最近错误日志", "journalctl -xe --no-pager | tail -100", "b_log", true, "📋"],
  ["跟踪服务日志", "journalctl -u <服务名> -f --no-pager", "b_log", false, "📡"],
  ["内核日志", "dmesg -T | tail -100", "b_log", true, "🧪"],
  ["检索错误关键字", "grep -inE 'error|fail|warn' /var/log/messages | tail -50", "b_log", true, "🔍"],
  ["跟踪指定日志", "tail -f <日志文件>", "b_log", false, "📋"],
  // 网络诊断
  ["网卡与地址", "ip addr", "b_net", true, "🌐"],
  ["路由表", "ip route", "b_net", true, "🌐"],
  ["监听端口", "ss -tulnp", "b_net", true, "🔌"],
  ["外网连通", "ping -c 4 8.8.8.8", "b_net", true, "📡"],
  ["HTTP 响应头", "curl -I https://www.baidu.com", "b_net", true, "🌐"],
  ["DNS 解析", "nslookup www.baidu.com", "b_net", true, "🔍"],
  ["端口连通测试", "nc -zv <主机> <端口>", "b_net", false, "🔌"],
  ["抓包 100 条", "tcpdump -i any -nn -c 100 port 80", "b_net", true, "📡"],
  // 文件与磁盘
  ["目录详情", "ls -lah", "b_file", true, "📂"],
  ["目录大小排序", "du -sh * | sort -h", "b_file", true, "📊"],
  ["近期修改文件", "find . -type f -mtime -7", "b_file", true, "🔍"],
  ["全盘查找文件", "find / -name '<文件名>' 2>/dev/null", "b_file", false, "🔍"],
  ["文件属性", "stat <文件>", "b_file", false, "📋"],
  ["压缩打包", "tar -czf backup.tar.gz <目录>", "b_file", false, "📦"],
  ["远程同步", "rsync -avz <源目录>/ <用户>@<主机>:<目标目录>/", "b_file", false, "🔄"],
  // 服务与计划
  ["服务列表", "systemctl list-units --type=service", "b_svc", true, "⚙️"],
  ["服务状态", "systemctl status <服务名>", "b_svc", false, "⚙️"],
  ["重启服务", "systemctl restart <服务名>", "b_svc", false, "🔄"],
  ["设置开机自启", "systemctl enable --now <服务名>", "b_svc", false, "✅"],
  ["定时任务", "crontab -l", "b_svc", true, "⏱"],
  ["传统服务列表", "service --status-all", "b_svc", true, "⚙️"],
  // 开发构建
  ["工作区状态", "git status", "b_dev", true, "🔄"],
  ["最近提交", "git log --oneline -20", "b_dev", true, "📜"],
  ["全部分支", "git branch -a", "b_dev", true, "🌿"],
  ["拉取更新", "git pull --ff-only", "b_dev", true, "⬇"],
  ["Rust 发布构建", "cargo build --release", "b_dev", true, "🦀"],
  ["CMake 构建", "cmake --build build -j$(nproc)", "b_dev", true, "🔨"],
  ["Make 构建", "make -j$(nproc)", "b_dev", true, "🔨"],
  ["Python 包列表", "python3 -m pip list", "b_dev", true, "🐍"],
  // 容器编排
  ["容器列表", "docker ps -a", "b_docker", true, "🐳"],
  ["镜像列表", "docker images", "b_docker", true, "📦"],
  ["容器资源", "docker stats --no-stream", "b_docker", true, "📊"],
  ["跟踪容器日志", "docker logs -f <容器名>", "b_docker", false, "📋"],
  ["进入容器", "docker exec -it <容器名> sh", "b_docker", false, "🔌"],
  ["磁盘占用", "docker system df", "b_docker", true, "💾"],
  ["K8s Pod 列表", "kubectl get pods -A", "b_docker", true, "☸️"],
  ["K8s 节点资源", "kubectl top nodes", "b_docker", true, "📊"],
  // 数据库
  ["MySQL 登录", "mysql -u root -p", "b_db", true, "💾"],
  ["PostgreSQL 登录", "psql -U postgres", "b_db", true, "🐘"],
  ["Redis 连通", "redis-cli ping", "b_db", true, "🔥"],
  ["MongoDB Shell", "mongosh --quiet", "b_db", true, "🍃"],
  ["SQLite 表列表", "sqlite3 <数据库文件> '.tables'", "b_db", false, "📋"],
  // 权限与用户
  ["当前用户", "whoami && id", "b_auth", true, "🔑"],
  ["添加执行权限", "chmod +x <文件>", "b_auth", false, "🔑"],
  ["修改属主", "chown -R <用户>:<组> <目录>", "b_auth", false, "🔑"],
  ["切换 root", "sudo -i", "b_auth", true, "🔑"],
  ["最近登录", "last -20", "b_auth", true, "📜"],
  ["密码状态", "passwd -S <用户>", "b_auth", false, "🔑"],
];

// 合并内置数据：分组按 id 去重、命令按 分组+命令 去重，只补缺失项，不动用户已有数据
function mergeBuiltinCmds() {
  let gAdded = 0, cAdded = 0;
  const gs = loadCmdGroups();
  const gids = new Set(gs.map((g) => g.id));
  for (const bg of BUILTIN_CMD_GROUPS) {
    if (gids.has(bg.id)) continue;
    gs.push({ id: bg.id, name: bg.name, collapsed: bg.collapsed !== false });
    gids.add(bg.id); gAdded++;
  }
  if (gAdded) saveCmdGroups(gs);

  const list = loadCmds();
  const seen = new Set(list.map((c) => `${c.group}\u0000${c.cmd}`));
  for (const [remark, cmd, group, auto, icon] of BUILTIN_CMDS) {
    const key = `${group}\u0000${cmd}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ remark, cmd, group, auto, interval: 1000, icon });
    cAdded++;
  }
  if (cAdded) saveCmds(list);
  return { gAdded, cAdded };
}

// 首次运行 / 内置版本升级时补齐；版本号保证用户删掉的内置命令不会在下次启动复活
function ensureBuiltinCmds() {
  const KEY = "quick_cmds_builtin_ver";
  let ver = 0;
  try { ver = Number(localStorage.getItem(KEY) || 0) || 0; } catch (e) { /* 忽略 */ }
  if (ver >= BUILTIN_CMD_VERSION) return;
  mergeBuiltinCmds();
  try { localStorage.setItem(KEY, String(BUILTIN_CMD_VERSION)); } catch (e) { /* 忽略 */ }
}

// 手动恢复：只补回缺失的分组/命令，用户现有的编辑、备注、图标、顺序全部保留
function restoreBuiltinCmds() {
  const { gAdded, cAdded } = mergeBuiltinCmds();
  renderCmds();
  renderCmdBar();
  stNotify(gAdded || cAdded
    ? `已恢复内置命令：新增 ${gAdded} 个分组 / ${cAdded} 条命令（现有命令未改动）`
    : "内置命令已齐全，无需恢复");
}

// 导出单个命令组：把组内命令（含图标/备注/间隔/自动执行）打包为 JSON 文件
async function exportCmdGroup(g) {
  try {
    const cmds = loadCmds().filter((c) => (c.group || "default") === g.id);
    if (!cmds.length) { stNotify("该分组暂无命令可导出", true); return; }
    const payload = {
      type: "smartxterm-cmd-group",
      version: 1,
      group: g.name,
      exportedAt: new Date().toISOString(),
      commands: cmds,
    };
    const safe = (g.name || "group").replace(/[\\/:*?"<>|]/g, "_");
    const path = await invoke("pick_save_path", {
      defaultName: `cmd-group-${safe}.json`,
      title: `导出命令分组「${g.name}」`,
    });
    if (!path) return;
    await invoke("save_text_file", { path, content: JSON.stringify(payload, null, 2) });
    stNotify(`已导出 ${cmds.length} 条命令 → ${path}`, false)
  } catch (e) {
    stNotify(`导出失败：${e}`, true);
  }
}

// 导入命令到指定分组：读取 JSON，校验后合并（按 group+cmd 去重），保留组内原有命令
async function importCmdGroup(g) {
  try {
    const files = await invoke("pick_files", { title: `选择要导入「${g.name}」的命令 JSON` });
    if (!files || !files.length) return;
    const raw = await invoke("read_text_file", { path: files[0] });
    let data;
    try { data = JSON.parse(raw); } catch {
      stNotify("导入失败：文件不是有效的 JSON", true); return;
    }
    // 支持三种格式：导出的完整对象 / 命令数组 / {commands:[...]}
    let arr = null;
    if (Array.isArray(data)) arr = data;
    else if (data && Array.isArray(data.commands)) arr = data.commands;
    if (!arr) {
      stNotify("导入失败：JSON 格式不正确（应为命令数组或含 commands 字段）", true);
      return;
    }
    const norm = arr.filter((c) => c && typeof c.cmd === "string" && c.cmd.trim()).map((c) => ({
      remark: c.remark != null ? c.remark : (c.name || ""),
      cmd: c.cmd,
      group: g.id,
      auto: c.auto !== false,
      interval: Number.isFinite(+c.interval) && +c.interval >= 0 ? +c.interval : 1000,
      icon: c.icon || "",
    }));
    if (!norm.length) { stNotify("导入失败：未找到有效命令（需含 cmd 字段）", true); return; }
    const list = loadCmds();
    const seen = new Set(list.map((c) => `${c.group}\u0000${c.cmd}`));
    let added = 0, dup = 0;
    for (const c of norm) {
      const key = `${c.group}\u0000${c.cmd}`;
      if (seen.has(key)) { dup++; continue; }
      seen.add(key); list.push(c); added++;
    }
    saveCmds(list);
    renderCmds();
    renderCmdBar();
    stNotify(`导入到「${g.name}」：新增 ${added} 条，跳过重复 ${dup} 条`, false)
  } catch (e) {
    stNotify(`导入失败：${e}`, true);
  }
}

// 显示文本：有备注显示备注，否则显示命令本身
function cmdLabel(c) { return c.remark || c.cmd; }

// 发送快捷命令：自动执行则附加回车，否则只输入命令字符串（用户可修改后手动回车）
// 走 sendInput：同步输入开启时快捷命令也会广播到其他窗格会话
function runCmd(c) {
  sendInput(c.cmd + (c.auto !== false ? "\n" : ""));
  const sa = curSession();
  if (sa && sa.term) sa.term.focus();
}

// ---------------------------------------------------------------- 批量执行：按分组顺序执行，每条命令执行后等待其配置的间隔

let batchRunning = false;   // 同一时刻只允许一个批量任务

async function runGroupBatch(gid, gname) {
  if (batchRunning) return;
  const s = curSession();
  if (!s || s.closed) {
    stNotify("批量执行：请先连接一个会话", true)
    return;
  }
  const cmds = loadCmds().filter((c) => (c.group || "default") === gid);
  if (cmds.length === 0) return;
  batchRunning = true;
  try {
    for (let i = 0; i < cmds.length; i++) {
      const c = cmds[i];
      stNotify(`批量执行「${gname}」 ${i + 1}/${cmds.length}：${cmdLabel(c)}`, false, true)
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
    stNotify(`批量执行完成：${gname}（${cmds.length} 条）`);
  }
}

// 导出全部快捷命令：分组 + 全部命令（含图标等字段）打包为 JSON 备份文件
async function exportAllCmds() {
  try {
    const groups = loadCmdGroups();
    const cmds = loadCmds();
    if (!cmds.length && groups.length <= 1) { stNotify("暂无快捷命令可导出", true); return; }
    const payload = {
      type: "smartxterm-quickcmds-backup",
      version: 1,
      exportedAt: new Date().toISOString(),
      groups,
      commands: cmds,
    };
    const path = await invoke("pick_save_path", {
      defaultName: "smartxterm_quickcmds.json",
      title: "导出全部快捷命令",
    });
    if (!path) return;
    await invoke("save_text_file", { path, content: JSON.stringify(payload, null, 2) });
    stNotify(`已导出 ${groups.length} 个分组 / ${cmds.length} 条命令 → ${path}`, false)
  } catch (e) {
    stNotify(`导出失败：${e}`, true);
  }
}

// 导入全部快捷命令：读取备份，弹窗让用户选"合并"或"覆盖"，支持完整备份/单组/纯数组三种格式
async function importAllCmds() {
  try {
    const files = await invoke("pick_files", { title: "选择快捷命令备份 JSON" });
    if (!files || !files.length) return;
    const raw = await invoke("read_text_file", { path: files[0] });
    let data;
    try { data = JSON.parse(raw); } catch {
      stNotify("导入失败：文件不是有效的 JSON", true); return;
    }
    // 解析：完整备份 {groups,commands} / 单组 {commands} / 纯数组
    let groups = null, cmds = null;
    if (Array.isArray(data)) {
      cmds = data;
    } else if (data && Array.isArray(data.commands)) {
      cmds = data.commands;
      groups = Array.isArray(data.groups) ? data.groups : null;
    } else {
      stNotify("导入失败：JSON 格式不正确（应为命令数组或含 commands 字段）", true);
      return;
    }
    const normCmds = cmds.filter((c) => c && typeof c.cmd === "string" && c.cmd.trim()).map((c) => ({
      remark: c.remark != null ? c.remark : (c.name || ""),
      cmd: c.cmd,
      group: c.group || "default",
      auto: c.auto !== false,
      interval: Number.isFinite(+c.interval) && +c.interval >= 0 ? +c.interval : 1000,
      icon: c.icon || "",
    }));
    if (!normCmds.length) { stNotify("导入失败：未找到有效命令", true); return; }

    // 选择导入模式：合并（保留现有，去重追加）/ 覆盖（清空后导入）
    const mode = await uiDialog({
      title: "导入全部快捷命令",
      message: `备份含 ${normCmds.length} 条命令${groups ? `、${groups.length} 个分组` : ""}。\n请选择导入方式：`,
      okText: "确定", cancel: true,
      select: {
        label: "导入方式：",
        options: [
          { value: "merge", label: "合并（保留现有，自动去重）" },
          { value: "replace", label: "覆盖（清空现有，仅保留备份）" },
        ],
        value: "merge",
      },
    });
    if (mode === false || mode === null) return;
    const replace = mode.group === "replace";

    if (replace) {
      // 覆盖：分组用备份的（无备份分组则用默认），命令全量替换
      let gs = groups ? groups.filter((g) => g && g.id).map((g) => ({
        id: g.id, name: g.name || g.id, collapsed: !!g.collapsed,
      })) : [];
      if (!gs.some((g) => g.id === "default")) gs.unshift({ id: "default", name: "默认", collapsed: false });
      // 命令里引用了但备份分组里没有的 group，补一个占位分组
      const gids = new Set(gs.map((g) => g.id));
      for (const c of normCmds) {
        if (!gids.has(c.group)) { gs.push({ id: c.group, name: c.group, collapsed: false }); gids.add(c.group); }
      }
      saveCmdGroups(gs);
      saveCmds(normCmds);
      stNotify(`已覆盖导入：${gs.length} 个分组 / ${normCmds.length} 条命令`, false)
    } else {
      // 合并：分组按 id 去重追加（default 始终保留）；命令按 group+cmd 去重追加
      const gs = loadCmdGroups();
      const gids = new Set(gs.map((g) => g.id));
      let gAdded = 0;
      if (groups) {
        for (const g of groups) {
          if (!g || !g.id || gids.has(g.id)) continue;
          gs.push({ id: g.id, name: g.name || g.id, collapsed: !!g.collapsed });
          gids.add(g.id); gAdded++;
        }
      }
      for (const c of normCmds) {
        if (!gids.has(c.group)) { gs.push({ id: c.group, name: c.group, collapsed: false }); gids.add(c.group); gAdded++; }
      }
      if (gAdded) saveCmdGroups(gs);
      const list = loadCmds();
      const seen = new Set(list.map((c) => `${c.group}\u0000${c.cmd}`));
      let added = 0, dup = 0;
      for (const c of normCmds) {
        const key = `${c.group}\u0000${c.cmd}`;
        if (seen.has(key)) { dup++; continue; }
        seen.add(key); list.push(c); added++;
      }
      saveCmds(list);
      stNotify(`合并导入：新增 ${added} 条（跳过重复 ${dup} 条）/ 新增 ${gAdded} 个分组`, false)
    }
    renderCmds();
    renderCmdBar();
  } catch (e) {
    stNotify(`导入失败：${e}`, true);
  }
}

$("btn-cmd-export-all").onclick = () => exportAllCmds();
$("btn-cmd-import-all").onclick = () => importAllCmds();

// 终端下方快捷命令条：按分组分簇显示，分组名可点击展开/收起（默认展开默认分组），
// 按钮过多时可横向拖动滚动，两端有 ◀▶ 滑动按钮
let barOpenState = null; // 命令条分组展开状态；null = 未初始化（首次渲染时：默认分组展开，其余收起）
let barScrollTo = null;  // 重渲染后的滚动目标：{gid} 滚到该分组起始处；{keep,left} 保持原滚动位置

// 快捷命令自定义提示：系统原生 title 固定出现在鼠标下方，会被指针挡住；
// 这里改成跟随鼠标、优先显示在鼠标正上方的浮层（pointer-events:none，不影响点击/拖动）
let cmdTipEl = null;
function ensureCmdTip() {
  if (!cmdTipEl) {
    cmdTipEl = document.createElement("div");
    cmdTipEl.id = "cmd-tip";
    cmdTipEl.hidden = true;
    document.body.appendChild(cmdTipEl);
  }
  return cmdTipEl;
}
function hideCmdTip() { if (cmdTipEl) cmdTipEl.hidden = true; }
function positionCmdTip(ev) {
  const tip = cmdTipEl;
  if (!tip || tip.hidden) return;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  let x = ev.clientX - w / 2;                        // 水平居中于鼠标
  let y = ev.clientY - h - 12;                       // 默认在鼠标上方
  if (y < 4) y = ev.clientY + 22;                    // 顶部空间不足时才落到下方
  x = Math.max(4, Math.min(x, window.innerWidth - w - 4));
  y = Math.max(4, Math.min(y, window.innerHeight - h - 4));
  tip.style.left = `${x}px`;
  tip.style.top = `${y}px`;
}
function showCmdTip(el, ev) {
  const tip = ensureCmdTip();
  const text = el.dataset.tip || "";
  if (!text) { tip.hidden = true; return; }
  tip.textContent = text;
  tip.hidden = false;
  positionCmdTip(ev);
}

function renderCmdBar() {
  hideCmdTip();
  const bar = $("cmd-bar");
  bar.innerHTML = "";
  const list = loadCmds();
  const groups = loadCmdGroups();
  bar.hidden = list.length === 0;
  if (list.length === 0) return;

  if (barOpenState === null) {
    const saved = ssGet(SS_SCROLL.open, null);
    barOpenState = {};
    for (const g of groups) barOpenState[g.id] = saved && typeof saved === "object"
      ? !!saved[g.id] : g.id === "default";
  }
  const isOpen = (g) => !!barOpenState[g.id];

  const scroll = document.createElement("div");
  scroll.id = "cb-scroll";
  for (const g of groups) {
    const items = list.filter((c) => (c.group || "default") === g.id);
    if (items.length === 0) continue;
    const open = isOpen(g);
    const seg = document.createElement("div");
    seg.className = "cb-group" + (open ? " open" : "");   // 展开态加 class，CSS 高亮区别于收起的分组
    seg.dataset.gid = g.id;
    const gname = document.createElement("span");
    gname.className = "cb-gname" + (open ? " open" : "");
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
      ssSet(SS_SCROLL.open, barOpenState);
      renderCmdBar();
    };
    seg.appendChild(gname);
    if (open) {
      for (const c of items) {
        const b = document.createElement("button");
        b.className = "cmd-btn" + (c.auto === false ? " manual" : "");
        const ico = document.createElement("span");
        ico.className = "cmd-btn-icon";
        ico.textContent = cmdIcon(c);
        b.appendChild(ico);
        b.appendChild(document.createTextNode(cmdLabel(c)));
        if (c.hotkey) {
          const hk = document.createElement("span");
          hk.className = "cmd-hk";
          hk.textContent = c.hotkey;
          b.appendChild(hk);
        }
        b.dataset.tip = (c.hotkey ? `快捷键 ${c.hotkey}\n` : "") + (c.auto === false ? `${c.cmd}\n(手动执行：仅输入不回车)` : c.cmd);
        b.addEventListener("mouseenter", (ev) => showCmdTip(b, ev));
        b.addEventListener("mousemove", positionCmdTip);
        b.addEventListener("mouseleave", hideCmdTip);
        b.onclick = () => { hideCmdTip(); runCmd(c); };
        seg.appendChild(b);
      }
    }
    scroll.appendChild(seg);
  }
  bar.appendChild(scroll);
  scroll.addEventListener("pointerdown", hideCmdTip);
  bindBarDrag(scroll, (left) => ssSet(SS_SCROLL.cmds, left));

  // 展开/收起分组重渲染后的滚动定位：优先滚到刚展开分组的起始处，
  // 否则恢复本次运行期间记住的拖动位置（刷新/重渲染不丢失）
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
  } else {
    const savedLeft = ssGet(SS_SCROLL.cmds, 0);
    if (typeof savedLeft === "number" && savedLeft > 0) scroll.scrollLeft = savedLeft;
  }
}

// 编辑单条快捷命令：备注 / 图标 / 间隔 / 自动执行 / 分组统一在一个弹窗里修改
// 复用添加命令的 uiPickCmdDialog，字段含义与添加时完全一致
async function editCmd(i) {
  const c = loadCmds()[i];
  if (!c) return;
  const r = await uiPickCmdDialog({
    title: "编辑快捷命令",
    message: "修改命令内容与选项：",
    value: c.cmd || "",
    input2value: c.remark || "",
    numValue: c.interval != null ? c.interval : 1000,
    checked: c.auto !== false,
    icon: c.icon || "",
    hotkey: c.hotkey || "",
    hotkeyIdx: i,
    groups: loadCmdGroups(),
    groupValue: c.group || "default",
  });
  if (r === null || !r.text) return;
  const l = loadCmds();
  if (!l[i]) return;
  l[i] = {
    ...l[i],
    cmd: r.text,
    remark: r.text2 || "",
    interval: Number.isFinite(r.num) && r.num >= 0 ? Math.round(r.num) : 1000,
    auto: r.checked !== false,
    icon: r.icon || "",
    hotkey: r.hotkey || "",
    group: r.group || "default",
  };
  applyHotkeyExclusive(l, i, l[i].hotkey);
  saveCmds(l);
  renderCmds();
  renderCmdBar();
  stNotify(l[i].hotkey ? `已更新「${cmdLabel(l[i])}」并绑定快捷键 ${l[i].hotkey}` : `已更新「${cmdLabel(l[i])}」`);
}

// 删除单条快捷命令：行内 × 与右键菜单共用
async function deleteCmd(i) {
  const c = loadCmds()[i];
  if (!c) return;
  if (!(await uiConfirm("删除命令", `确认删除「${cmdLabel(c)}」？`, "删除"))) return;
  const l = loadCmds();
  if (!l[i]) return;
  l.splice(i, 1);
  saveCmds(l);
  renderCmds();
  renderCmdBar();
}

// 左侧快捷命令页（分组树形，与历史连接同款交互）
function renderCmds() {
  const box = $("cmd-list");
  box.innerHTML = "";
  const all = loadCmds();
  const groups = loadCmdGroups();
  for (const g of groups) {
    const items = [];
    all.forEach((c, i) => { if ((c.group || "default") === g.id) items.push({ c, i }); });
    const head = document.createElement("div");
    head.className = "grp-head";
    head.innerHTML = `<span class="tree-toggle">${g.collapsed ? "[+]" : "[-]"}</span>` +
      `<span class="tree-icon">${g.collapsed ? "📁" : "📂"}</span>` +
      `<span class="grp-name" title="${esc(g.name)}">${esc(g.name)}</span>` +
      `<span class="grp-ops"><span class="grp-run" title="批量执行：按顺序执行本组全部命令，每条执行后等待其配置的间隔">▶</span>` +
      `<span class="grp-edit" title="重命名分组">✎</span>` +
      (g.id === "default" ? "" : `<span class="grp-del" title="删除分组（命令移入默认）">×</span>`) +
      `<span class="grp-count">${items.length}</span>` + `</span>`;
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
        { label: "📤 导出此组命令", fn: () => exportCmdGroup(g) },
        { label: "📥 导入到此组", fn: () => importCmdGroup(g) },
        { label: "✎ 重命名分组", sep: true, fn: () => head.querySelector(".grp-edit").onclick(ev) },
        ...(g.id === "default" ? [] : [{ label: "🗑 删除分组", fn: () => del.onclick(ev) }]),
      ]);
    };
    bindSideDrag(head, "group", g.id, g.id, {
      load: loadCmdGroups, save: saveCmdGroups, keyFn: (x) => x.id,
      after: () => { renderCmds(); renderCmdBar(); },
    });
    box.appendChild(head);

    if (!g.collapsed && items.length > 0) {
      const wrap = document.createElement("div");
      wrap.className = "grp-items";
      for (const { c, i } of items) {
        const item = document.createElement("div");
        item.className = "cmd-item";
        item.title = (c.hotkey ? `快捷键 ${c.hotkey}\n` : "") +
          (c.auto === false ? `${c.cmd}\n(手动执行：仅输入不回车)\n` : `${c.cmd}\n`) +
          `(批量执行间隔: ${c.interval != null ? c.interval : 1000}ms)`;
        // 紧凑单行：显示名（备注优先）+ 快捷键徽标 + 手动标记 + 删除
        item.innerHTML = `
          <div class="cmd-head">
            <span class="cmd-icon" title="命令图标（右键可更换）">${esc(cmdIcon(c))}</span>
            <span class="cmd-name">${esc(cmdLabel(c))}</span>
            ${c.hotkey ? `<span class="cmd-hk" title="终端聚焦时按此键立即执行">${esc(c.hotkey)}</span>` : ""}
            ${c.auto === false ? '<span class="cmd-tag" title="手动执行：仅输入不回车">手动</span>' : ""}
            <span class="cmd-edit" title="编辑命令">✎</span>
            <span class="side-x" title="删除">×</span>
          </div>`;
        item.onclick = () => runCmd(c);
        item.querySelector(".cmd-edit").onclick = (ev) => {
          ev.stopPropagation();
          editCmd(i);
        };
        item.querySelector(".side-x").onclick = (ev) => {
          ev.stopPropagation();
          deleteCmd(i);
        };
        item.oncontextmenu = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          showCtx(ev.clientX, ev.clientY, [
            { label: "✎ 编辑命令", fn: () => editCmd(i) },
            { label: "✕ 删除命令", sep: true, fn: () => deleteCmd(i) },
          ]);
        };
        bindSideDrag(item, "item", g.id, `cmd#${i}`, {
          load: loadCmds, save: saveCmds, keyFn: (x, idx) => `cmd#${idx}`,
          after: () => { renderCmds(); renderCmdBar(); },
        });
        wrap.appendChild(item);
      }
      box.appendChild(wrap);
    }
  }
  // 空状态提示放在分组下方（目录之后），而不是挤在分组上方
  if (all.length === 0 && groups.length <= 1) {
    box.insertAdjacentHTML("beforeend", `<div class="side-empty">暂无快捷命令<br/>点击下方「＋ 添加命令」</div>`);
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
  const r = await uiPickCmdDialog({
    title: "添加快捷命令",
    input2ph: "备注（可选）：终端下方按钮优先显示备注，留空显示命令",
    numValue: 1000,
    groups: gs,
    checked: true,
  });
  if (r === null || !r.text) return;
  const list = loadCmds();
  list.push({ remark: r.text2 || "", cmd: r.text, group: r.group || "default", auto: r.checked, interval: r.num, icon: r.icon || "", hotkey: r.hotkey || "" });
  applyHotkeyExclusive(list, list.length - 1, r.hotkey || "");
  saveCmds(list);
  renderCmds();
  renderCmdBar();
};

$("menu-opt").onclick = (ev) => {
  const drop = $("menu-opt").querySelector(".menu-drop");
  drop.hidden = !drop.hidden;
  $("menu-tools").querySelector(".menu-drop").hidden = true;
  $("menu-help").querySelector(".menu-drop").hidden = true;
  $("menu-view").querySelector(".menu-drop").hidden = true;
  ev.stopPropagation();
};
$("menu-help").onclick = (ev) => {
  const drop = $("menu-help").querySelector(".menu-drop");
  drop.hidden = !drop.hidden;
  $("menu-tools").querySelector(".menu-drop").hidden = true;
  $("menu-opt").querySelector(".menu-drop").hidden = true;
  $("menu-view").querySelector(".menu-drop").hidden = true;
  ev.stopPropagation();
};
$("menu-view").onclick = (ev) => {
  const drop = $("menu-view").querySelector(".menu-drop");
  drop.hidden = !drop.hidden;
  $("menu-tools").querySelector(".menu-drop").hidden = true;
  $("menu-opt").querySelector(".menu-drop").hidden = true;
  $("menu-help").querySelector(".menu-drop").hidden = true;
  ev.stopPropagation();
};
// 关键词高亮开关：入口在「选项 → 终端外观」弹窗里（dlg-kw 勾选框）
function setKwHighlight(on) {
  kwPrefOn = !!on;
  localStorage.setItem(KW_PREF_KEY, kwPrefOn ? "1" : "0");
}
$("mi-pane-1").onclick = () => setPaneMode(1);
$("mi-pane-2").onclick = () => setPaneMode(2);
$("mi-pane-4").onclick = () => setPaneMode(4);

// ---------------------------------------------------------------- 工具菜单（局域网文件服务：HTTP/FTP/TFTP）

$("menu-tools").onclick = (ev) => {
  const drop = $("menu-tools").querySelector(".menu-drop");
  drop.hidden = !drop.hidden;
  for (const id of ["menu-opt", "menu-view", "menu-help"]) {
    $(id).querySelector(".menu-drop").hidden = true;
  }
  refreshToolBadges();
  ev.stopPropagation();
};

// 工具元信息：默认端口 / 访问地址模板（debug 类无地址模板，弹窗自带日志区）
const TOOL_META = {
  http: { title: "HTTP 文件服务器", port: 8080, url: (ip, port) => `http://${ip}:${port}/` },
  ftp:  { title: "FTP 服务器",      port: 2121, url: (ip, port) => `ftp://${ip}:${port}` },
  tftp: { title: "TFTP 服务器",     port: 69,   url: (ip, port) => `${ip}:${port}（UDP）` },
  tcpudp:    { title: "TCP/UDP 调试助手", port: 9000, debug: true },
  netserial: { title: "串口网络透传",     port: 9001, debug: true },
  "modbus-tcp-server": { title: "Modbus TCP 服务器", port: 502,  debug: true },
  "modbus-rtu-slave":  { title: "Modbus RTU 从站",   port: 0,    debug: true },
};
const FILE_TOOLS = ["http", "ftp", "tftp"];

let toolStatusCache = {};   // kind → { kind, running, addr, started, error }

async function refreshToolStatus() {
  const list = await invoke("tool_status").catch(() => []);
  toolStatusCache = {};
  for (const st of list || []) toolStatusCache[st.kind] = st;
  return toolStatusCache;
}

// 菜单运行标记：三级条目逐项绿点，分组绿点 = 组内任一服务运行中
function refreshToolBadges() {
  refreshToolStatus().then(() => {
    const grp = (kinds, dotId) => {
      const on = (k) => toolStatusCache[k] && toolStatusCache[k].running;
      const g = $(dotId);
      if (g) g.hidden = !kinds.some(on);
      for (const k of kinds) {
        const d = $("tool-dot-" + k);
        if (d) d.hidden = !on(k);
      }
    };
    grp(FILE_TOOLS, "mg-fs-dot");
    grp(["tcpudp", "netserial"], "mg-net-dot");
    grp(["modbus-tcp-server", "modbus-rtu-slave"], "mg-proto-dot");
    // 快捷按钮的运行绿点（无分组点，逐服务同步）
    for (const kind of [...FILE_TOOLS, "tcpudp", "netserial", "modbus-tcp-server", "modbus-rtu-slave"]) {
      const qd = $("qt-dot-" + kind);
      if (qd) qd.hidden = !toolStatusCache[kind] || !toolStatusCache[kind].running;
    }
  }).catch(() => {});
}

function toolCfgKey(kind) { return "tool_cfg_" + kind; }

function loadToolCfg(kind) {
  try {
    const c = JSON.parse(localStorage.getItem(toolCfgKey(kind)) || "null");
    if (c) return c;
  } catch { /* 落默认 */ }
  if (kind === "tcpudp") {
    return { bind: "0.0.0.0", port: 9000, mode: "tcp-server", remote: "" };
  }
  if (kind === "netserial") {
    return { bind: "0.0.0.0", port: 9001, serialPort: "", baud: 115200 };
  }
  if (kind === "modbus-tcp-server") {
    return { bind: "0.0.0.0", port: 502, slave: 1, regs: "" };
  }
  if (kind === "modbus-rtu-slave") {
    return { serialPort: "", baud: 9600, slave: 1, regs: "" };
  }
  return {
    root: "", bind: "0.0.0.0", port: TOOL_META[kind].port,
    allowUpload: kind === "http", qr: true,
    username: "", password: "", passiveStart: 50000, passiveEnd: 50100,
  };
}

// IP 下拉：0.0.0.0（全部网卡）→ 各真实网卡 IP → 127.0.0.1（仅本机）
async function fillToolBind(sel, cur) {
  let ifs = [];
  try { ifs = await invoke("net_interfaces") || []; } catch { /* 静默 */ }
  const opts = ['<option value="0.0.0.0">0.0.0.0（全部网卡）</option>'];
  const nicIps = ifs.filter((i) => !i.loopback).map((i) => i.ip);
  for (const i of ifs) {
    if (!i.loopback) opts.push(`<option value="${esc(i.ip)}">${esc(i.name)} · ${esc(i.ip)}</option>`);
  }
  if (!nicIps.includes("127.0.0.1")) {
    opts.push('<option value="127.0.0.1">127.0.0.1（仅本机）</option>');
  }
  sel.innerHTML = opts.join("");
  sel.value = cur || "0.0.0.0";
  if (sel.value !== cur) sel.value = "0.0.0.0";   // 历史选择的 IP 已不在本机 → 回退
}

function showToolErr(msg) {
  const el = $("tool-err");
  if (!el) return;
  el.textContent = msg;
  el.hidden = !msg;
}

function collectToolCfg(kind) {
  if (kind === "tcpudp") {
    return {
      bind: $("tool-bind").value || "0.0.0.0",
      port: parseInt($("tool-port").value) || 9000,
      mode: $("tool-mode").value || "tcp-server",
      remote: $("tool-remote").value.trim(),
    };
  }
  if (kind === "netserial") {
    return {
      bind: $("tool-bind").value || "0.0.0.0",
      port: parseInt($("tool-port").value) || 9001,
      serialPort: $("tool-com").value || "",
      baud: parseInt($("tool-baud").value) || 115200,
    };
  }
  if (kind === "modbus-tcp-server") {
    return {
      bind: $("tool-bind").value || "0.0.0.0",
      port: parseInt($("tool-port").value) || 502,
      slave: parseInt($("tool-slave").value) || 1,
      regs: $("tool-regs").value.trim(),
    };
  }
  if (kind === "modbus-rtu-slave") {
    return {
      serialPort: $("tool-com").value || "",
      baud: parseInt($("tool-baud").value) || 9600,
      slave: parseInt($("tool-slave").value) || 1,
      regs: $("tool-regs").value.trim(),
    };
  }
  const meta = TOOL_META[kind];
  return {
    root: $("tool-root").value.trim(),
    bind: $("tool-bind").value || "0.0.0.0",
    port: parseInt($("tool-port").value) || meta.port,
    allowUpload: kind === "http" ? $("tool-up").checked : false,
    qr: kind === "http" ? $("tool-qr").checked : false,
    username: kind !== "tftp" ? $("tool-user").value.trim() : "",
    password: kind !== "tftp" ? $("tool-pass").value : "",
    passiveStart: kind === "ftp" ? (parseInt($("tool-pstart").value) || 50000) : 50000,
    passiveEnd: kind === "ftp" ? (parseInt($("tool-pend").value) || 50100) : 50100,
  };
}

// 启动参数：文件服务与网络调试两类字段不同
function toolStartParams(kind, cfg) {
  const base = {
    root: cfg.root || "", bind: cfg.bind || "0.0.0.0", port: cfg.port,
    allowUpload: !!cfg.allowUpload, qr: !!cfg.qr,
    username: cfg.username || null, password: cfg.password || null,
    passiveStart: cfg.passiveStart || 50000, passiveEnd: cfg.passiveEnd || 50100,
  };
  if (kind === "tcpudp") {
    return { ...base, mode: cfg.mode || "tcp-server", remote: cfg.remote || null };
  }
  if (kind === "netserial") {
    return { ...base, serialPort: cfg.serialPort || null, baud: cfg.baud || 115200 };
  }
  if (kind === "modbus-tcp-server") {
    return { ...base, slave: cfg.slave || 1, regs: cfg.regs || null };
  }
  if (kind === "modbus-rtu-slave") {
    return { ...base, serialPort: cfg.serialPort || null, baud: cfg.baud || 9600, slave: cfg.slave || 1, regs: cfg.regs || null };
  }
  return base;
}

// 启动 / 停止（按钮文案与状态卡随运行状态切换）
async function toolToggle(kind) {
  const running = toolStatusCache[kind] && toolStatusCache[kind].running;
  showToolErr("");
  const btn = $("tool-act");
  if (running) {
    btn.disabled = true;
    await invoke("tool_stop", { kind }).catch(() => {});
    await refreshToolStatus();
    btn.disabled = false;
    renderToolStatus(kind);
    refreshToolBadges();
    return;
  }
  const cfg = collectToolCfg(kind);
  if (FILE_TOOLS.includes(kind) && !cfg.root) { showToolErr("请先选择服务目录"); return; }
  if (kind === "netserial" && !cfg.serialPort) { showToolErr("请先选择串口"); return; }
  if (kind === "modbus-rtu-slave" && !cfg.serialPort) { showToolErr("请先选择串口"); return; }
  if (kind === "tcpudp" && cfg.mode === "tcp-client" && !cfg.remote) {
    showToolErr("TCP 客户端模式需要填写目标地址（host:port）"); return;
  }
  localStorage.setItem(toolCfgKey(kind), JSON.stringify(cfg));
  btn.disabled = true;
  btn.textContent = "启动中…";
  try {
    await invoke("tool_start", { kind, params: toolStartParams(kind, cfg) });
    await refreshToolStatus();
  } catch (e) {
    showToolErr(String(e));
  } finally {
    btn.disabled = false;
    renderToolStatus(kind);
    refreshToolBadges();
  }
}

// 状态卡：🟢 运行中（地址列表 + 可选二维码）；未运行时清空
async function renderToolStatus(kind) {
  const meta = TOOL_META[kind];
  const box = $("tool-status");
  const btn = $("tool-act");
  if (!box || !btn) return;
  const st = toolStatusCache[kind];
  if (!st || !st.running) {
    btn.textContent = "启动服务";
    btn.classList.remove("stop");
    box.innerHTML = "";
    return;
  }
  btn.textContent = "停止服务";
  btn.classList.add("stop");
  const time = new Date(st.started * 1000).toLocaleTimeString("zh-CN", { hour12: false });
  // 网络调试类：简单状态卡（弹窗日志区已实时展示数据）
  if (meta.debug) {
    box.innerHTML = `<div class="tool-run">🟢 运行中（自 ${time} 起）<div class="addr">${esc(st.addr)}</div></div>`;
    return;
  }
  const cfg = loadToolCfg(kind);
  const port = parseInt(st.addr.split(":")[1]) || cfg.port;
  let ips;
  if (!st.addr.startsWith("0.0.0.0")) {
    ips = [st.addr.split(":")[0]];
  } else {
    const ifs = await invoke("net_interfaces").catch(() => []);
    ips = (ifs || []).filter((i) => !i.loopback).map((i) => i.ip);
    if (ips.length === 0) ips = ["127.0.0.1"];
  }
  const urls = ips.map((ip) => `<div class="addr">${esc(meta.url(ip, port))}</div>`).join("");
  let qrHtml = "";
  if (kind === "http" && cfg.qr && ips.length) {
    const svg = await invoke("tool_qr", { text: meta.url(ips[0], port) }).catch(() => null);
    if (svg) qrHtml = `<div class="qr">${svg}</div>`;
  }
  box.innerHTML = `<div class="tool-run">🟢 运行中（自 ${time} 起）${urls}${qrHtml}</div>`;
}

function openToolDialog(kind) {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
  const meta = TOOL_META[kind];
  if (!reopenTool("svc-" + kind, meta.title, () => { refreshToolStatus().then(() => renderToolStatus(kind)).catch(() => {}); })) return;
  const cfg = loadToolCfg(kind);
  const accountRows = kind === "tftp" ? "" : `
      <label for="tool-user">认证账号</label>
      <input type="text" id="tool-user" placeholder="留空则匿名 / 无认证" value="${esc(cfg.username || "")}" />
      <label for="tool-pass">认证密码</label>
      <input type="password" id="tool-pass" value="${esc(cfg.password || "")}" />`;
  const passRows = kind === "ftp" ? `
      <label for="tool-pstart">被动端口</label>
      <span class="tool-range"><input type="number" id="tool-pstart" min="1024" max="65535" value="${cfg.passiveStart || 50000}" /> – <input type="number" id="tool-pend" min="1024" max="65535" value="${cfg.passiveEnd || 50100}" /></span>` : "";
  const upRows = kind === "http" ? `
      <label for="tool-up">允许上传</label>
      <span><input type="checkbox" id="tool-up" ${cfg.allowUpload !== false ? " checked" : ""} /> 浏览器可上传文件到服务目录</span>
      <label for="tool-qr">显示二维码</label>
      <span><input type="checkbox" id="tool-qr" ${cfg.qr !== false ? " checked" : ""} /> 启动后展示手机扫码直达</span>` : "";
  const html = `
    <div id="tool-status"></div>
    <div class="dlg-tool-grid">
      <label for="tool-root">服务目录</label>
      <span class="tool-root-cell"><input type="text" id="tool-root" placeholder="选择要共享的目录" value="${esc(cfg.root || "")}" /><button type="button" id="tool-pick">选择…</button></span>
      <label for="tool-bind">监听地址</label>
      <select id="tool-bind"></select>
      <label for="tool-port">端口</label>
      <input type="number" id="tool-port" min="1" max="65535" value="${cfg.port || meta.port}" />
      ${accountRows}${passRows}${upRows}
    </div>
    <button type="button" id="tool-act" class="tool-act">启动服务</button>
    <div class="tool-err" id="tool-err" hidden></div>`;
  uiDialog({ title: meta.title, html, okText: "关闭", fluid: true, sticky: "svc-" + kind });
  fillToolBind($("tool-bind"), cfg.bind);
  $("tool-pick").onclick = async () => {
    const dir = await invoke("pick_folder", { title: "选择服务目录" }).catch(() => "");
    if (dir) $("tool-root").value = dir;
  };
  $("tool-act").onclick = () => toolToggle(kind);
  refreshToolStatus().then(() => renderToolStatus(kind)).catch(() => {});
}

$("tool-http").onclick = () => openToolDialog("http");
$("tool-ftp").onclick = () => openToolDialog("ftp");
$("tool-tftp").onclick = () => openToolDialog("tftp");

// ---------------------------------------------------------------- 网络调试工具（数据日志 / 发送行 / 事件）

const toolLogBuf = { tcpudp: [], netserial: [] };   // 各工具保留最近日志（弹窗重开可见）
const TOOL_LOG_MAX = 500;
let curToolKind = null;      // 当前打开的网络调试弹窗 kind（过滤 tool-data 事件）
let toolHexView = false;     // HEX 显示模式（影响新数据）

function bytesToToolText(bytes, hexMode) {
  if (hexMode) {
    return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join(" ");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join(" ");
  }
}

function toolLogPush(kind, dir, bytes) {
  if (!toolLogBuf[kind]) toolLogBuf[kind] = [];   // 懒创建：任意调试类工具均可复用日志区
  const buf = toolLogBuf[kind];
  buf.push({
    t: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
    dir, text: bytesToToolText(bytes, toolHexView),
  });
  if (buf.length > TOOL_LOG_MAX) buf.splice(0, buf.length - TOOL_LOG_MAX);
  toolLogRender(kind);
}

function toolLogRender(kind) {
  if (curToolKind !== kind || !toolLogBuf[kind]) return;
  const el = $("tool-log");
  if (!el) return;
  el.innerHTML = toolLogBuf[kind].map((it) =>
    `<div class="tl-row tl-${esc(it.dir)}"><span class="tl-t">${it.t}</span>` +
    `<span class="tl-tag">${esc(it.dir.toUpperCase())}</span>` +
    `${esc(it.text) || "&nbsp;"}</div>`
  ).join("");
  el.scrollTop = el.scrollHeight;
}

listen("tool-data", (e) => {
  const { kind, dir, data } = e.payload || {};
  if (!kind || !data) return;
  try { toolLogPush(kind, dir, b64ToBytes(data)); } catch { /* 忽略坏包 */ }
});

// TCP/UDP 调试助手弹窗
function openTcpUdpDialog() {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
  const kind = "tcpudp";
  if (!reopenTool("tcpudp", "TCP/UDP 调试助手", () => { curToolKind = kind; refreshToolStatus().then(() => renderToolStatus(kind)).catch(() => {}); toolLogRender(kind); })) return;
  curToolKind = kind;
  const cfg = loadToolCfg(kind);
  const html = `
    <div id="tool-status"></div>
    <div class="dlg-tool-grid">
      <label for="tool-mode">模式</label>
      <select id="tool-mode">
        <option value="tcp-server">TCP 服务端（监听，多客户端广播）</option>
        <option value="tcp-client">TCP 客户端（连接目标）</option>
        <option value="udp">UDP</option>
      </select>
      <label for="tool-bind">监听地址</label>
      <select id="tool-bind"></select>
      <label for="tool-port">端口</label>
      <input type="number" id="tool-port" min="1" max="65535" value="${cfg.port || 9000}" />
      <label for="tool-remote">目标地址</label>
      <input type="text" id="tool-remote" placeholder="host:port（客户端必填；UDP 可选）" value="${esc(cfg.remote || "")}" />
    </div>
    <div class="tool-log" id="tool-log"></div>
    <div class="tool-send-row">
      <input type="text" id="tool-input" placeholder="要发送的数据" />
      <label class="tool-opt"><input type="checkbox" id="tool-nl" checked /> 换行</label>
      <label class="tool-opt"><input type="checkbox" id="tool-hex" /> HEX</label>
      <button type="button" id="tool-send">发送</button>
      <button type="button" id="tool-clear">清空</button>
    </div>
    <button type="button" id="tool-act" class="tool-act">启动</button>
    <div class="tool-err" id="tool-err" hidden></div>`;
  uiDialog({ title: "TCP/UDP 调试助手", html, okText: "关闭", fluid: true, sticky: "tcpudp" }).then(() => { curToolKind = null; });
  fillToolBind($("tool-bind"), cfg.bind);
  $("tool-mode").value = cfg.mode || "tcp-server";
  $("tool-hex").onchange = () => { toolHexView = $("tool-hex").checked; };
  $("tool-send").onclick = async () => {
    showToolErr("");
    try {
      await invoke("tool_send", {
        kind, data: $("tool-input").value,
        hex: $("tool-hex").checked, newline: $("tool-nl").checked,
      });
      $("tool-input").value = "";
    } catch (e) {
      showToolErr(String(e));
    }
  };
  $("tool-clear").onclick = () => { toolLogBuf[kind] = []; toolLogRender(kind); };
  $("tool-act").onclick = () => toolToggle(kind);
  refreshToolStatus().then(() => renderToolStatus(kind)).catch(() => {});
  toolLogRender(kind);
}

// 串口网络透传弹窗（复用日志/发送行；串口列表走 serial_list）
async function fillToolCom(sel, cur) {
  let list = [];
  try { list = await invoke("serial_list") || []; } catch { /* 静默 */ }
  if (!list.length) {
    sel.innerHTML = '<option value="">（未检测到串口）</option>';
    return;
  }
  sel.innerHTML = list.map((p) =>
    `<option value="${esc(p.name)}">${esc(p.name)} · ${esc(p.desc)}</option>`
  ).join("");
  if (cur && list.some((p) => p.name === cur)) sel.value = cur;
}

function openNetSerialDialog() {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
  const kind = "netserial";
  if (!reopenTool("netserial", "串口网络透传", () => { curToolKind = kind; refreshToolStatus().then(() => renderToolStatus(kind)).catch(() => {}); toolLogRender(kind); })) return;
  curToolKind = kind;
  const cfg = loadToolCfg(kind);
  const html = `
    <div id="tool-status"></div>
    <div class="dlg-tool-grid">
      <label for="tool-com">串口</label>
      <select id="tool-com"></select>
      <label for="tool-baud">波特率</label>
      <input type="number" id="tool-baud" min="1200" max="12000000" value="${cfg.baud || 115200}" />
      <label for="tool-bind">监听地址</label>
      <select id="tool-bind"></select>
      <label for="tool-port">TCP 端口</label>
      <input type="number" id="tool-port" min="1" max="65535" value="${cfg.port || 9001}" />
    </div>
    <p class="tool-hint">启动后局域网机器 <b>nc 地址:端口</b> 即可双向收发串口数据（远程调试下位机）</p>
    <div class="tool-log" id="tool-log"></div>
    <div class="tool-send-row">
      <input type="text" id="tool-input" placeholder="发送到串口的数据" />
      <label class="tool-opt"><input type="checkbox" id="tool-nl" checked /> 换行</label>
      <label class="tool-opt"><input type="checkbox" id="tool-hex" /> HEX</label>
      <button type="button" id="tool-send">发送</button>
      <button type="button" id="tool-clear">清空</button>
    </div>
    <button type="button" id="tool-act" class="tool-act">启动透传</button>
    <div class="tool-err" id="tool-err" hidden></div>`;
  uiDialog({ title: "串口网络透传", html, okText: "关闭", fluid: true, sticky: "netserial" }).then(() => { curToolKind = null; });
  fillToolBind($("tool-bind"), cfg.bind);
  fillToolCom($("tool-com"), cfg.serialPort);
  $("tool-hex").onchange = () => { toolHexView = $("tool-hex").checked; };
  $("tool-send").onclick = async () => {
    showToolErr("");
    try {
      await invoke("tool_send", {
        kind, data: $("tool-input").value,
        hex: $("tool-hex").checked, newline: $("tool-nl").checked,
      });
      $("tool-input").value = "";
    } catch (e) {
      showToolErr(String(e));
    }
  };
  $("tool-clear").onclick = () => { toolLogBuf[kind] = []; toolLogRender(kind); };
  $("tool-act").onclick = () => toolToggle(kind);
  refreshToolStatus().then(() => renderToolStatus(kind)).catch(() => {});
  toolLogRender(kind);
}

$("tool-tcpudp").onclick = () => openTcpUdpDialog();
$("tool-netserial").onclick = () => openNetSerialDialog();

document.addEventListener("click", () => {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
});

// 菜单栏时钟：本地系统时间，每秒刷新（年月日 时分秒）
function updateClock() {
  // 弹窗遮住了界面，期间跳过 DOM 写入，避免打字时每秒一次无谓重绘
  const mask = document.getElementById("modal-mask");
  if (mask && !mask.hidden) return;
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  // 侧边栏翻页时钟：逐块更新，仅当数字变化时才触发翻页动画
  const vals = { mm: p(d.getMonth() + 1), dd: p(d.getDate()), hh: p(d.getHours()), mi: p(d.getMinutes()), ss: p(d.getSeconds()) };
  document.querySelectorAll("#side-clock .flip-unit").forEach((u) => {
    const v = vals[u.dataset.unit];
    if (!v || u.dataset.val === v) return;
    u.dataset.val = v;
    u.querySelector(".flip-half.up b").textContent = v;
    u.querySelector(".flip-half.down b").textContent = v;
    u.classList.remove("flip");
    void u.offsetWidth;   // 强制重排：确保连续变化时动画能重新播放
    u.classList.add("flip");
  });
  const wk = document.getElementById("clock-week");
  if (wk) wk.textContent = "日一二三四五六"[d.getDay()];
}
updateClock();
setInterval(updateClock, 1000);

// 暗黑模式：菜单栏最右端独立切换（点击在亮/暗之间切换，按钮文案反映当前主题）
function syncThemeMenu() {
  const dark = document.body.classList.contains("dark");
  $("menu-theme").textContent = dark ? "☀️ 亮色模式" : "🌙 暗黑模式";
}
$("menu-theme").onclick = () => {
  const dark = document.body.classList.toggle("dark");
  localStorage.setItem("theme", dark ? "dark" : "light");
  syncThemeMenu();
  applyTermAppearance(loadTermAppearance());   // 重算默认色：既有终端主题 + 容器边距一并刷新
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
    stNotify(`配置已保存：${path}`);
  } catch (e) {
    stNotify(`保存配置失败：${e}`, true);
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
      stNotify("导入失败：文件不是有效的配置 JSON", true);
      return;
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      stNotify("导入失败：配置格式不正确（应为对象）", true);
      return;
    }
    let n = 0;
    for (const [k, v] of Object.entries(data)) {
      if (typeof v !== "string") continue;
      localStorage.setItem(k, v);
      n++;
    }
    sessionStorage.setItem("smartxterm_notify", `已导入 ${n} 项配置并生效`);
    location.reload();
  } catch (e) {
    stNotify(`导入配置失败：${e}`, true);
  }
};

// ---------------------------------------------------------------- 数据目录（整个 com.xhj.smartxterm 搬家，含 WebView2 localStorage）
async function openDataDirDialog() {
  let cur = "";
  try { cur = await invoke("data_dir_get"); } catch { /* 忽略 */ }
  const state = cur
    ? `<span class="dd-on">已自定义：${esc(cur)}\\com.xhj.smartxterm</span>`
    : `<span class="dd-off">系统默认目录（未修改，行为与原来完全相同）</span>`;
  const html = `
    <div class="dlg-msg">把软件的数据目录放到其他位置（例如 D 盘）。重装系统后只要该目录保留，历史连接、快捷命令、主题、收藏、主机指纹等全部数据都不受影响。</div>
    <div class="dd-state">当前状态：${state}</div>
    <div class="dd-actions">
      <button type="button" class="btn" id="dd-pick">选择新目录…</button>
      <button type="button" class="btn" id="dd-copy">仅复制旧数据到新目录</button>
      <button type="button" class="btn danger" id="dd-reset">恢复默认目录</button>
    </div>
    <div class="dd-note">切换目录需重启软件后生效；新目录下会自动建立 com.xhj.smartxterm 子目录。密码仍存系统凭据管理器，不写入该目录。服务商用软件请放在有写权限的位置。</div>`;
  uiDialog({ title: "数据目录", html, okText: "关闭", width: 560 });
  const askRestart = async (msg) => {
    if (await uiConfirm("需要重启", msg, "立即重启")) invoke("app_restart").catch(() => {});
  };
  $("dd-pick").onclick = async () => {
    try {
      const dir = await invoke("pick_folder", { title: "选择数据存放根目录" });
      if (!dir) return;
      const mig = await uiDialog({
        title: "迁移旧数据",
        message: "是否把当前数据复制到新目录？选择复制后，下次启动软件会自动删除旧默认目录中的数据（密码等凭据仍留在系统凭据管理器，不受影响）。不复制则新目录初始为空，旧数据保留。",
        okText: "复制并清理旧数据", cancel: true,
      });
      if (mig) {
        const n = await invoke("data_dir_migrate", { toRoot: dir });
        stNotify(`已复制 ${n} 个文件到新目录，旧数据将在重启后清理`);
      }
      const res = await invoke("data_dir_set", { path: dir });
      stNotify(`数据目录已设为：${res}`);
      await askRestart("数据目录已切换，重启后生效。现在重启？");
    } catch (e) { stNotify(`设置数据目录失败：${e}`, true); }
  };
  $("dd-copy").onclick = async () => {
    try {
      const dir = await invoke("pick_folder", { title: "选择要复制到的根目录" });
      if (!dir) return;
      const n = await invoke("data_dir_migrate", { toRoot: dir });
      stNotify(`已复制 ${n} 个文件到 ${dir}\\com.xhj.smartxterm`);
    } catch (e) { stNotify(`复制数据失败：${e}`, true); }
  };
  $("dd-reset").onclick = async () => {
    try {
      if (!await uiConfirm("恢复默认", "停止使用自定义数据目录，下次启动回到系统默认位置；已有数据文件不会被删除。", "恢复默认")) return;
      await invoke("data_dir_clear");
      stNotify("已恢复默认数据目录");
      await askRestart("下次启动生效，现在重启？");
    } catch (e) { stNotify(`恢复默认失败：${e}`, true); }
  };
}
$("mi-data-dir").onclick = () => openDataDirDialog();

$("mi-restore-cmds").onclick = async () => {
  if (!(await uiConfirm("恢复内置快捷命令",
    "只补回缺失的内置分组和命令；你现有的编辑、备注、图标、分组调整都会保留。\n继续？", "恢复"))) return;
  restoreBuiltinCmds();
};

// ---------------------------------------------------------------- 手动注入彩色终端（按钮触发，SSH / 串口通用）
// 用户点击「注入彩色终端」时向当前会话发送一组颜色别名 + 彩色提示符：
// 只改当前 shell 的运行时环境（alias / PS1），不写任何服务器配置文件，断开即失效。
// 核心安全集（GNU ls/grep 全版本支持 --color=auto），egrep/fgrep 映射到 grep -E/-F；
// diff/ip/dmesg/lsblk 的 --color 仅较新版本支持，先试运行探测（失败返回非零），支持才定义别名。
// PS1 仅在 bash 下覆盖（条件保护，zsh/ash 不受影响），只加颜色不改结构
// （仍为 \u@\h:\w\$，SFTP cd 提示符校准的路径解析不受影响）。
function buildColorInjectCmd() {
  return "alias ls='ls --color=auto';alias ll='ls -l --color=auto';alias la='ls -A --color=auto';" +
    "alias grep='grep --color=auto';alias egrep='grep -E --color=auto';alias fgrep='grep -F --color=auto';" +
    "diff --color=auto /dev/null /dev/null >/dev/null 2>&1 && alias diff='diff --color=auto';" +
    "ip -color=auto link >/dev/null 2>&1 && alias ip='ip -color=auto';" +
    "dmesg --color=auto >/dev/null 2>&1 && alias dmesg='dmesg --color=auto';" +
    "lsblk --color=auto >/dev/null 2>&1 && alias lsblk='lsblk --color=auto';" +
    "[ -n \"$BASH_VERSION\" ] && PS1='\\[\\e[01;32m\\]\\u@\\h\\[\\e[0m\\]:\\[\\e[01;34m\\]\\w\\[\\e[0m\\]\\$ ';";
}

// 每次点击都真正发送一次（无"已注入"缓存），重复点击可重新注入。
// 本地 PowerShell / WSL 会话跳过（本地终端本身有颜色，无需也不应注入）。
function injectColorNow() {
  const s = curSession();
  if (!s || s.closed) { stNotify("请先连接一个 SSH 或串口会话", true); return; }
  if (s.local) { stNotify("本地终端无需注入颜色", true); return; }
  const cmd = buildColorInjectCmd();
  s.injectEcho = { cmd, buf: "", since: Date.now() };   // 回显吞噬：即使设备不回显，3 秒后自动放弃
  invoke("ssh_send", { id: s.id, data: cmd + "\r" }).catch((e) => {
    s.injectEcho = null;
    stNotify(`注入失败：${e}`, true);
  });
  stNotify(`已向${s.serial ? "串口" : "SSH"}会话注入彩色终端（仅当前会话有效）`);
  if (s.term) s.term.focus();
}
$("btn-inject-color").onclick = injectColorNow;

// ---------------------------------------------------------------- 终端外观设置（背景色/字体颜色/字体/字号，localStorage 持久化）
// 注：配色注入已改为终端标题栏的「注入彩色终端」按钮，点击手动触发，不再自动注入。

const TERM_APPEARANCE_KEY = "term_appearance";
// 字体下拉：显示名 → CSS font-family 栈
const TERM_FONT_LIST = [
  ["Consolas", "Consolas, 'Courier New', monospace"],
  ["Cascadia Mono", "'Cascadia Mono', Consolas, monospace"],
  ["Courier New", "'Courier New', monospace"],
  ["Lucida Console", "'Lucida Console', monospace"],
  ["JetBrains Mono", "'JetBrains Mono', Consolas, monospace"],
  ["Ubuntu Mono", "'Ubuntu Mono', Consolas, monospace"],
  ["DejaVu Sans Mono", "'DejaVu Sans Mono', Consolas, monospace"],
  ["系统等宽", "monospace"],
];
// 终端外观预设：一键填充各系统默认终端配色（未安装对应字体时浏览器自动回退等宽）
const TERM_PRESETS = [
  ["Ubuntu", "#300a24", "#eeeeee", "Ubuntu Mono"],
  ["Debian", "#1e1e1e", "#d0cfcc", "DejaVu Sans Mono"],
  ["CentOS", "#000000", "#d0d0d0", "DejaVu Sans Mono"],
  ["Windows 命令行", "#0c0c0c", "#cccccc", "Cascadia Mono"],
  ["经典 CRT 绿", "#000000", "#33ff33", ""],
];
function loadTermAppearance() {
  try {
    const a = JSON.parse(localStorage.getItem(TERM_APPEARANCE_KEY) || "null");
    return a && typeof a === "object" ? a : null;
  } catch { return null; }
}
// a.on 为假 → 清空覆盖，回归亮/暗主题默认色；已存在的终端实时应用
function applyTermAppearance(a) {
  if (a && a.on) {
    const f = TERM_FONT_LIST.find((x) => x[0] === a.font);
    termFontOverride = {
      fontFamily: f ? f[1] : "Consolas, 'Courier New', monospace",
      fontSize: Math.min(30, Math.max(9, parseInt(a.size, 10) || 13)),
    };
    termThemeOverride = { background: a.bg || "#141414", foreground: a.fg || "#d4d4d4" };
  } else {
    termFontOverride = null;
    termThemeOverride = null;
  }
  syncTermCanvasBg();
  for (const s of sessions.values()) {
    if (!s.term) continue;
    s.term.options.theme = xtermTheme();
    if (termFontOverride) {
      s.term.options.fontFamily = termFontOverride.fontFamily;
      s.term.options.fontSize = termFontOverride.fontSize;
    }
    fitTerm(s);
  }
}
// 颜色输入框合法性兜底
function readTermColor(el, fallback) {
  const v = String(el.value || "").trim();
  return /^#[0-9a-fA-F]{6}$/.test(v) ? v : fallback;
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
      <label class="dlg-check"><input type="checkbox" id="dlg-kw"${kwPrefOn ? " checked" : ""} /> 关键词高亮（error / not found / warning / done / IP 等开发常用词自动着色）</label>
      <div class="dlg-presets">
        <span class="dlg-presets-label">快速预设</span>
        ${TERM_PRESETS.map((p, i) => `<button type="button" class="dlg-preset" id="dlg-preset-${i}" data-i="${i}">${p[0]}</button>`).join("")}
      </div>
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
  const p = uiDialog({ title: "终端外观", html, okText: "保存", width: 600 });
  // 快速预设：一键填充发行版默认配色（启用自定义外观 + 背景字色 + 字体），实时预览
  for (let i = 0; i < TERM_PRESETS.length; i++) {
    const b = $("dlg-preset-" + i);
    if (b) b.onclick = () => {
      const pr = TERM_PRESETS[i];
      $("dlg-term-on").checked = true;
      $("dlg-term-bg").value = pr[1];
      $("dlg-term-fg").value = pr[2];
      if (pr[3]) $("dlg-term-font").value = pr[3];
      preview();
    };
  }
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
    setKwHighlight($("dlg-kw").checked);   // 关键词高亮随弹窗保存
  }
  applyTermAppearance(loadTermAppearance());
};

// 工具/服务弹窗状态保留：首次返回 true（调用方继续构建）；重开仅显示已有内容（不重建 DOM，
// 已填内容与运行状态保留），可选执行 onReopen 回调（如刷新服务状态），返回 false
const toolBuilt = {};
function reopenTool(key, title, onReopen) {
  // 只有当前 body 仍属于本工具时才能安全复用（否则中间开过别的弹窗，内容已被覆盖，
  // 直接复用会显示错工具的内容）——此时回退到完整重建，保证页面和事件绑定正确
  if (toolBuilt[key] && $("modal-body").dataset.sticky === key) {
    uiDialog({ title: title || "工具", okText: "关闭", fluid: true, sticky: key });
    if (onReopen) { try { onReopen(); } catch (e) { /* 忽略 */ } }
    return false;
  }
  toolBuilt[key] = true;
  return true;  // 调用方首次构建时会传 sticky:key，由 uiDialog 打标记
}

// ---------------------------------------------------------------- 工具弹窗尺寸持久化（localStorage，跨重启）
// 每个工具按 sticky key 独立记住长宽：拖动后关闭保存，下次打开直接恢复
const LS_TOOL_SIZE = "tool_size_";
function saveToolSize(key, mbox) {
  if (!key) return;
  try { localStorage.setItem(LS_TOOL_SIZE + key, JSON.stringify({ w: mbox.style.width, h: mbox.style.height })); }
  catch { /* 隐私模式忽略 */ }
}
function loadToolSize(key) {
  try { const s = localStorage.getItem(LS_TOOL_SIZE + key); return s ? JSON.parse(s) : null; }
  catch { return null; }
}
// 直接关闭软件时兜底保存当前工具尺寸
window.addEventListener("beforeunload", () => {
  const body = $("modal-body");
  if (body) saveToolSize(body.dataset.sticky, $("modal-box"));
});

// ---------------------------------------------------------------- 通用弹窗（Promise 化，替代原生 prompt/confirm/alert）

// opts: { title, message?, html?, input?, value?, placeholder?, okText?, danger?, cancel?, width? }
// input=true → resolve(输入串或 null)；否则 resolve(true/false)；width=弹窗宽度 px（默认 400）
function uiDialog(opts) {
  return new Promise((resolve) => {
    const mask = $("modal-mask");
    const mbox = $("modal-box");
    const fluid = !!opts.fluid;
    const body = $("modal-body");
    const stickyKey = opts.sticky || null;
    // 覆盖前保存上一个 sticky 工具的尺寸（切换到别的工具或普通弹窗时）
    const oldSticky = body.dataset.sticky;
    if (oldSticky && oldSticky !== stickyKey) saveToolSize(oldSticky, mbox);
    const reopenSame = !!stickyKey && oldSticky === stickyKey;
    mbox.classList.toggle("modal-fluid", fluid);
    // 工具弹窗（fluid）左下角提示可拖动缩放；普通弹窗不显示
    const tip = $("modal-tip");
    if (tip) tip.hidden = !fluid;
    // 先给默认值（普通弹窗每次重置），再用持久化的上次尺寸覆盖工具弹窗
    if (!reopenSame) {
      mbox.style.height = "";
      if (fluid) {
        mbox.style.width = Math.max(400, Math.min(opts.width || 720, window.innerWidth - 40)) + "px";
      } else {
        mbox.style.width = opts.width ? opts.width + "px" : "";
      }
    }
    if (fluid && stickyKey) {
      const saved = loadToolSize(stickyKey);
      if (saved) {
        if (saved.w) mbox.style.width = saved.w;
        if (saved.h) mbox.style.height = saved.h;
      }
    }
    let input = null, input2 = null, checkbox = null, sel = null, numBox = null; // 声明在重建块外，供按钮闭包访问
    // 本次调用是否携带新内容：sticky 重开不带内容时不能清空 body，否则只剩标题和按钮
    const hasBodyContent = !!(opts.message || opts.html || opts.input || opts.input2 || opts.checkbox || opts.number || opts.select);
    const rebuilt = !stickyKey || body.dataset.sticky !== stickyKey;
    // 普通弹窗会覆盖 body，清掉旧标记，避免之后误判为“同一工具重开”而复用错内容
    if (stickyKey) body.dataset.sticky = stickyKey;
    else if (rebuilt) delete body.dataset.sticky;
    if (rebuilt && (!stickyKey || hasBodyContent)) {
    $("modal-title-text").textContent = opts.title || "提示";
    body.innerHTML = "";
    if (opts.message) {
      const p = document.createElement("div");
      p.className = "dlg-msg";
      p.textContent = opts.message;
      body.appendChild(p);
    }
    if (opts.html) { body.innerHTML += opts.html; if (typeof bindIconOpts === "function") bindIconOpts(); }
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
      saveToolSize(body.dataset.sticky, mbox);
      mask.hidden = true;
      mask.onclick = null;
      if (typeof updateClock === "function") updateClock();
      resolve(val);
    };
    ok.onclick = () => {
      // 无文本输入框但有 select/checkbox 等控件时，仍需返回用户的选择（如导入方式）
      if (!opts.input) {
        if (opts.select || opts.checkbox) {
          const r = {};
          if (opts.checkbox) r.checked = checkbox.checked;
          if (opts.select) r.group = sel.value;
          finish(r);
        } else {
          finish(true);
        }
        return;
      }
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
    $("modal-close").onclick = () => finish(opts.input ? null : false);
    // 点击遮罩不关闭弹窗（关闭只走"确定/取消/右上角✕"）
    mask.onclick = null;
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
// 图标网格 HTML：点选后写入全局 pickedIcon 并高亮（供 uiPickIcon / uiPickCmdDialog 复用）
let pickedIcon = "";
function iconGridHtml(selected) {
  pickedIcon = selected || "";
  return `<div class="dlg-label">图标（点选；"自动"按命令内容推断）</div><div class="icon-grid">` +
    `<span class="icon-opt${!selected ? " on" : ""}" data-icon="" title="自动推断">🔤</span>` +
    CMD_ICONS.map((ic) =>
      `<span class="icon-opt${ic === selected ? " on" : ""}" data-icon="${esc(ic)}">${esc(ic)}</span>`
    ).join("") + `</div>`;
}
// uiDialog 显示后给图标选项绑定点击事件（事件委托到 modal-body）
function bindIconOpts() {
  const box = $("modal-body");
  box.querySelectorAll(".icon-opt").forEach((el) => {
    el.onclick = () => {
      pickedIcon = el.dataset.icon;
      box.querySelectorAll(".icon-opt").forEach((x) => x.classList.toggle("on", x === el));
    };
  });
}

// 单独选择图标：返回图标字符串，取消返回 null
async function uiPickIcon(current) {
  const ok = await uiDialog({ title: "更换图标", okText: "确定", cancel: true,
    message: "点选一个图标：", html: iconGridHtml(current) });
  if (ok === false) return null;   // 取消/关闭，不改图标
  return pickedIcon || "";         // "" 表示恢复自动推断
}

// 带图标选择的添加/编辑命令弹窗：复用 uiDialog 的控件，追加图标网格与快捷键录制
async function uiPickCmdDialog(opts) {
  pickedHotkey = opts.hotkey || "";
  hkEditIdx = opts.hotkeyIdx != null ? opts.hotkeyIdx : -1;
  const hkRow =
    `<div class="dlg-label" style="margin-top:8px;">快捷键（可选）：终端聚焦时按下立即执行本命令</div>` +
    `<div class="hk-row">` +
      `<button type="button" class="btn small" id="dlg-hk-btn">⌨ 录制</button>` +
      `<span class="hk-show" id="dlg-hk-show">${esc(pickedHotkey || "未设置")}</span>` +
      `<button type="button" class="btn small" id="dlg-hk-clear">清除</button>` +
      `<span class="hk-warn" id="dlg-hk-warn"></span>` +
    `</div>` +
    `<div class="dlg-hint">支持 Ctrl/Alt(+Shift)+字母/数字 与 F1~F12；Ctrl+C、Ctrl+V 被复制粘贴占用。重复绑定保存时自动改绑到本命令。</div>`;
  const p = uiDialog({
    title: opts.title || "快捷命令",
    input: true, cancel: true,
    message: opts.message || "输入命令内容：",
    placeholder: opts.placeholder || "如: tail -f /var/log/syslog",
    value: opts.value || "",
    input2: { placeholder: opts.input2ph || "备注（可选）", value: opts.input2value || "" },
    number: { label: "执行后间隔(ms)：批量执行时等待该时间再执行下一条", value: opts.numValue != null ? opts.numValue : 1000, placeholder: "1000" },
    select: { label: "添加到分组：", options: opts.groups.map((g) => ({ value: g.id, label: g.name })), value: opts.groupValue || "default" },
    checkbox: { label: " 自动执行（发送后自动回车）", checked: opts.checked !== false },
    html: iconGridHtml(opts.icon || "") + hkRow,
    width: 560,
  });
  // uiDialog 同步构建 DOM，这里立即接线录制控件（await 之前，用户还没机会点）
  hkRefreshFn = (msg) => hkDialogRefresh(msg);
  const hkBtn = document.getElementById("dlg-hk-btn");
  const hkClear = document.getElementById("dlg-hk-clear");
  if (hkBtn) hkBtn.onclick = () => {
    hkStartRec();
    hkBtn.textContent = "按下快捷键…（Esc 取消）";
    hkBtn.classList.add("rec");
  };
  if (hkClear) hkClear.onclick = () => {
    hkRecording = false;
    pickedHotkey = "";
    if (hkBtn) { hkBtn.textContent = "⌨ 录制"; hkBtn.classList.remove("rec"); }
    hkDialogRefresh();
  };
  hkDialogRefresh();
  const r = await p;
  hkRecording = false;
  hkRefreshFn = null;
  if (r === null) return null;
  r.icon = pickedIcon || "";
  r.hotkey = pickedHotkey;
  return r;
}

const uiPrompt = (title, value, message) => uiDialog({ title, input: true, cancel: true, value, message });
const uiConfirm = (title, message, okText) => uiDialog({ title, message, cancel: true, danger: true, okText: okText || "确定" });
// 纯告知类提示不再弹窗，直接写状态栏（减少用户点击，提示不丢失）
const uiAlert = (title, message) => stNotify((title && title !== "提示" ? title + "：" : "") + message, false);

const GITHUB_URL = "https://github.com/xinhaojie/SmartXterm";
$("mi-about").onclick = async () => {
  const v = await invoke("app_version");
  uiDialog({
    title: "关于",
    okText: "关闭",
    html: `<b>SmartXterm</b> v${v}<br/>SSH 终端与文件传输工具<br/>Rust + Tauri 2 · russh / russh-sftp<br/>作者:心情 xinhaojie@foxmail.com` +
      `<br/>项目地址：<a href="#" class="about-link" id="about-github">${GITHUB_URL}</a>` +
      `<div class="about-hint">点击链接用系统浏览器打开 · 欢迎 Star 与反馈问题</div>`,
  });
  const link = $("about-github");
  if (link) link.onclick = (ev) => {
    ev.preventDefault();
    invoke("open_external_url", { url: GITHUB_URL }).catch((e) => stNotify(`打开链接失败：${e}`, true));
  };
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
        "连接方式可选 <b>SSH</b> 或 <b>串口</b>：SSH 填主机、端口（默认 22）、用户名，选密码或私钥认证后点「连接」；串口选 COM 口、波特率与数据位/校验/停止位（默认 8N1），无需密钥。也可在左侧「会话」列表<b>双击</b>历史连接直接登录，<b>单击</b>填表；支持一键开本地命令行会话。") +
      sec("② 会话标签",
        "每个连接一个标签，<b>拖动标签可排序</b>（首页固定最左）；点标签上的 × 关闭会话。历史连接密码存系统凭据管理器，不写 localStorage。") +
      sec("③ 终端操作",
        "选中文字后 <b>Ctrl+C</b> 或<b>右键</b>复制（成功后自动取消选中高亮），<b>右键无选中时粘贴</b>（无选中时 Ctrl+C 发送中断）；<b>Ctrl+V</b> 也可粘贴。终端直接键入，字符实时发往服务器；「选项 → 终端外观」可开关关键词高亮。") +
      sec("④ SFTP 文件管理",
        "左侧「SFTP」页浏览远程目录：<b>双击目录进入</b>、双击文件下载、路径栏回车跳转。把本地文件或文件夹<b>拖入终端窗口</b>即上传到当前目录（用屏幕外桥接窗口接收系统拖放，标签拖动不受影响）；暂不支持从 SFTP 反向拖出。<b>传目录</b>可递归上下传，传输中可点状态栏「取消」。进度与结果显示在<b>状态栏右侧独立结果区</b>，失败时红色、超时自动消失。勾选「自动切换」后终端里 cd 会带动 SFTP 同步切目录。") +
      sec("⑤ 快捷命令",
        "左侧「快捷命令」页可分组管理常用命令，<b>点击即发送</b>到当前终端执行；可设置自动执行与循环间隔。终端下方命令条悬停可在指针上方看完整命令，按住鼠标左右拖动滚动，位置在本次运行期间保持。每条命令右侧有 ✎ 编辑和 × 删除图标，右键菜单也同样是「编辑命令 / 删除命令」；编辑弹窗统一修改备注、图标、执行间隔、自动执行与所属分组，并可<b>录制快捷键</b>：终端聚焦时按下（如 Ctrl+Alt+K、F3）立即执行该命令，支持 Ctrl/Alt(+Shift)+字母/数字与 F1~F12，重复绑定自动改绑。支持整组或全部命令导入/导出 JSON。") +
      sec("⑥ 多窗格（同步输入）",
        "「视图」菜单切换单/双/四窗格：子窗格右上角 ✕ 关闭该会话，其余会话自动前移压实，腾出的窗格显示首页。开启「同步输入」后，焦点终端敲入的命令同时广播到其他窗格的会话执行。") +
      sec("⑦ 侧边栏与弹窗",
        "左侧竖排三个按钮（会话 / SFTP / 快捷命令）点击展开对应菜单，再点同一按钮折叠侧边栏；也可用左上角 <b>« / »</b> 折叠/展开，分隔条可拖宽。关闭全部终端标签会自动展开会话页，SSH 连接成功会自动展开 SFTP 页。工具弹窗默认 720px、可拖拽改大小，每个工具分别记住上次的尺寸（重启后仍生效），关闭按钮在右下角；点遮罩不会关闭，已填内容与已启动的服务在关闭弹窗后仍保留（程序退出才清理）。") +
      sec("⑧ 工具菜单",
        "<b>网络/文件服务</b>：HTTP / FTP / TFTP 文件服务、TCP/UDP 调试助手、串口网络透传，可一键启停并显示运行状态。<b>协议调试</b>：Modbus RTU / TCP 主站请求与从站/服务器模拟（支持 01/02/03/04/05/06/0F/10 功能码、寄存器在线读写）、CRC 校验计算。<b>数据工具</b>：JSON/INI/XML/TOML 格式化、HEX 编辑器（支持整行编辑）、<b>浮点数 ↔ 十六进制</b>（float32/float64 双向转换，符号/指数/尾数分色）。<b>其他</b>：二维码/条码、IP 查询（留空查本机）、域名解析。工具可在「选项 → 快捷键设置」里配置快捷键，软件内任意位置按键即可打开/关闭工具弹窗。") +
      sec("⑨ 数据目录（重装不丢）",
        "「选项 → 数据目录」可把整个数据目录（含 WebView2 的 localStorage）放到其他盘符/目录，新目录下建立 com.xhj.smartxterm 子目录。切换时建议先「复制旧数据」，再选新目录并重启生效；复制后下次启动会自动清理旧默认目录（没选复制则旧数据保留）。重装系统后只要该目录保留，历史连接/快捷命令/主题/指纹等全部还在。<b>不设置时行为与原来完全相同</b>，仍用系统默认目录。「恢复默认目录」只取消设置，不删除已复制的数据。") +
      sec("⑩ 状态条与安全",
        "底部状态条显示连接状态、SFTP 当前目录与传输结果，复制/粘贴及导入导出等轻量提示也在右侧显示、无需点确认；SSH 会话可看 CPU/内存/磁盘悬浮趋势图；状态项过多可按住鼠标左右拖动，位置在本次运行期间保持。首次连接会弹出<b>主机指纹确认</b>（SHA256），信任保存后每次连接自动校验，防止中间人攻击；指纹变更时明确告警。") +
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

// 状态栏右侧：版本号 + 署名；同时更新全局版本号供欢迎框打印
invoke("app_version").then((v) => {
  if (v) {
    APP_VERSION = v;
    $("st-right").textContent = `v${v} · PowerBy: xinhaojie@foxmail.com`;
  }
}).catch(() => {});

restoreConnForm();
syncAuthUI();
syncPaneMenu();    // 视图菜单勾选标记
refillPanes();     // 按已保存的窗格模式初始化窗格槽位（activateTab 内会 renderPanes）
renderTabs();
renderHistory();
bindSftpHead();
ensureBuiltinCmds();   // 首次启动/版本升级时补齐内置分组与命令
renderCmds();
renderCmdBar();
activateTab("home");
// 重启后显示上一轮暂存的通知（如配置导入结果），避免弹窗打断用户
try {
  const pending = sessionStorage.getItem("smartxterm_notify");
  if (pending) { sessionStorage.removeItem("smartxterm_notify"); stNotify(pending); }
} catch (e) { /* 忽略 */ }
// 启动时清理旧默认目录：仅当配置了新目录且上次确实复制过旧数据才执行
invoke("data_dir_cleanup_default").then((n) => {
  if (n > 0) stNotify(`已清理旧数据目录（${n} 项），配置已全部迁移到新目录`);
}).catch(() => {});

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

// ---------------------------------------------------------------- 新工具菜单绑定（toolpanel.js）
const TP_BIND = {
  "tool-b64": "openBase64Tool",
  "tool-aes": "openAesTool",
  "tool-rsa": "openRsaTool",
  "tool-md5": "openHashTool",
  "tool-sha256": "openHashTool",
  "tool-sha512": "openHashTool",
  "tool-json": "openFmtTool",
  "tool-ini": "openFmtTool",
  "tool-xml": "openFmtTool",
  "tool-toml": "openFmtTool",
  "tool-hexedit": "openHexTool",
  "tool-barcode": "openQrTool",
  "tool-pcalc": "openProgrammerCalcTool",
  "tool-timestamp": "openTimestampTool",
  "tool-ipquery": "openIpTool",
  "tool-dns": "openDnsTool",
  "tool-modbus-rtu": "openModbusRtuTool",
  "tool-modbus-tcp": "openModbusTcpTool",
  "tool-crc": "openCrcTool",
  "tool-floathex": "openFloatHexTool",
};
for (const [id, fn] of Object.entries(TP_BIND)) {
  const el = $(id);
  if (!el) continue;
  el.onclick = () => {
    if (typeof window[fn] !== "function") return;
    if (id === "tool-md5" || id === "tool-sha256" || id === "tool-sha512") window[fn](id.slice(5));
    else if (["tool-json", "tool-ini", "tool-xml", "tool-toml"].includes(id)) window[fn](id.slice(5));
    else window[fn]();
  };
}

// ---------------------------------------------------------------- 菜单栏快捷工具按钮
// 时钟左侧一排图标按钮，按一级分类分组、组间竖线；悬浮显示名称；点击复用原菜单项 onclick。
// [菜单项 id, 图标, 悬浮名, 服务 kind（仅服务类有，用于运行绿点）]
const QT_GROUPS = [
  ["文件服务", [["tool-http", "🌐", "HTTP 文件服务器", "http"], ["tool-ftp", "📁", "FTP 服务器", "ftp"], ["tool-tftp", "📦", "TFTP 服务器", "tftp"]]],
  ["网络调试", [["tool-tcpudp", "🔌", "TCP/UDP 调试助手", "tcpudp"], ["tool-netserial", "🔗", "串口网络透传", "netserial"]]],
  ["协议调试", [["tool-modbus-rtu", "⚙️", "Modbus RTU 调试", "modbus-rtu-slave"], ["tool-modbus-tcp", "🛠️", "Modbus TCP 调试", "modbus-tcp-server"], ["tool-crc", "✅", "CRC / 校验计算", null]]],
  ["加密工具", [["tool-b64", "🔤", "Base64 加解密", null], ["tool-aes", "🔒", "AES 加解密", null], ["tool-rsa", "🔑", "RSA 加解密 / 签名验签", null], ["tool-md5", "#️⃣", "MD5 摘要", null], ["tool-sha256", "2️⃣", "SHA256 摘要", null], ["tool-sha512", "5️⃣", "SHA512 摘要", null]]],
  ["数据", [["tool-json", "{}", "JSON 校验 / 格式化", null], ["tool-ini", "📝", "INI 校验 / 格式化", null], ["tool-xml", "<>", "XML 校验 / 格式化", null], ["tool-toml", "📄", "TOML 校验 / 格式化", null], ["tool-floathex", "0️⃣", "浮点数 ↔ 十六进制", null], ["tool-hexedit", "💾", "HEX 十六进制编辑", null]]],
  ["其他工具", [["tool-barcode", "▦", "二维码 / 条码生成", null], ["tool-pcalc", "🧮", "程序员计算器", null], ["tool-timestamp", "🕐", "时间戳转换", null], ["tool-ipquery", "📍", "IP 地址查询", null], ["tool-dns", "🌍", "域名解析", null]]],
];
function initQuickTools() {
  const box = $("quick-tools");
  if (!box) return;
  let html = "";
  QT_GROUPS.forEach(([gname, items], gi) => {
    if (gi > 0) html += '<span class="qt-sep" title="' + gname + '"></span>';
    for (const [menuId, icon, title, kind] of items) {
      html += `<button type="button" class="qt-btn" data-open="${menuId}" data-title="${title}" title="${title}" aria-label="${title}">` +
        `<span class="qt-ico">${icon}</span>` +
        (kind ? `<i class="qt-dot" id="qt-dot-${kind}" hidden></i>` : "") + `</button>`;
    }
  });
  box.innerHTML = html;
  box.querySelectorAll(".qt-btn").forEach((b) => {
    b.onclick = () => { const orig = $(b.dataset.open); if (orig && orig.onclick) orig.onclick(); };
  });
}
initQuickTools();

// ---------------------------------------------------------------- 工具快捷键（快速打开/关闭小工具弹窗）
// 存储：tool_hotkeys = { 菜单项 id: 快捷键 }；生效范围 = 软件窗口内任意位置
// （输入框/弹窗打开时忽略；终端内由 hotkeyDispatch 统一处理）。
// 行为：该工具弹窗已打开 → 关闭；未打开 → 打开（复用菜单项 onclick）。
const TOOL_HK_KEY = "tool_hotkeys";
// 菜单项 id → 弹窗 sticky key（uiDialog 打在 modal-body 上，用于判断弹窗是否当前工具）
const TOOL_STICKY = {
  "tool-b64": "base64", "tool-aes": "aes", "tool-rsa": "rsa",
  "tool-md5": "hash-md5", "tool-sha256": "hash-sha256", "tool-sha512": "hash-sha512",
  "tool-json": "fmt-json", "tool-ini": "fmt-ini", "tool-xml": "fmt-xml", "tool-toml": "fmt-toml",
  "tool-hexedit": "hex", "tool-barcode": "qr", "tool-pcalc": "pcalc", "tool-timestamp": "timestamp",
  "tool-ipquery": "ip", "tool-dns": "dns", "tool-modbus-rtu": "modbus-rtu", "tool-modbus-tcp": "modbus-tcp",
  "tool-crc": "crc", "tool-floathex": "floathex", "tool-tcpudp": "tcpudp", "tool-netserial": "netserial",
  "tool-http": "svc-http", "tool-ftp": "svc-ftp", "tool-tftp": "svc-tftp",
};
function loadToolHotkeys() {
  try {
    const m = JSON.parse(localStorage.getItem(TOOL_HK_KEY) || "{}");
    return m && typeof m === "object" ? m : {};
  } catch (e) { return {}; }
}
function saveToolHotkeys(m) { localStorage.setItem(TOOL_HK_KEY, JSON.stringify(m)); }
function toolHotkeyHit(hk) {
  const m = loadToolHotkeys();
  for (const k of Object.keys(m)) if (m[k] === hk) return k;
  return null;
}
function toggleToolByKind(kind) {
  const mi = $(kind);
  if (!mi || typeof mi.onclick !== "function") return;
  const sticky = TOOL_STICKY[kind];
  const body = $("modal-body");
  if (sticky && !$("modal-mask").hidden && body && body.dataset.sticky === sticky) {
    $("modal-close").click();   // 已打开同一工具：关闭
    return;
  }
  mi.onclick();                 // 未打开：打开
}
// 软件级监听：非终端区域（SFTP/首页/侧栏）也能触发工具快捷键；输入框与弹窗打开时忽略
document.addEventListener("keydown", (ev) => {
  if (ev.repeat) return;
  const mask = $("modal-mask");
  if (mask && !mask.hidden) return;
  const t = ev.target;
  if (t && t.closest && t.closest(".xterm")) return;        // 终端内已由 hotkeyDispatch 处理
  if (t && (t.isContentEditable || (t.closest && t.closest("input, textarea, select")))) return;
  const hk = hkFromEvent(ev);
  if (!hk) return;
  const kind = toolHotkeyHit(hk);
  if (!kind) return;
  ev.preventDefault();
  toggleToolByKind(kind);
});
// 快捷工具栏按钮悬浮名附带键位提示
function renderQuickToolTitles() {
  const m = loadToolHotkeys();
  document.querySelectorAll("#quick-tools .qt-btn").forEach((b) => {
    const base = b.dataset.title || b.title || "";
    const hk = m[b.dataset.open];
    b.title = hk ? `${base}（快捷键 ${hk}）` : base;
  });
}
renderQuickToolTitles();

// ---------------------------------------------------------------- 快捷键设置（选项 → 快捷键设置）
// 左列：工具快捷键（打开/关闭工具弹窗，软件内生效）；右列：命令快捷键（终端聚焦时执行）。
// 录制交互共用一套全局捕获（hkRefreshFn 回调按 hkRecTarget 刷新对应行）。
let toolHkDraft = {};      // 工具绑定草稿（确定时写入 localStorage）
let cmdHkList = [];        // 命令绑定草稿（确定时写回 quick_cmds）
let hkRecTarget = null;    // 正在录制的行：{type:"tool",kind} / {type:"cmd",idx}
$("mi-hotkeys").onclick = () => openHotkeySettingsDialog();

async function openHotkeySettingsDialog() {
  toolHkDraft = { ...loadToolHotkeys() };
  cmdHkList = loadCmds();
  const cmdGroups = loadCmdGroups();

  const toolRowHtml = (menuId, icon, title) =>
    `<div class="thk-row" data-tkind="${menuId}">` +
      `<span class="thk-ico">${icon}</span>` +
      `<span class="thk-name" title="${esc(title)}">${esc(title)}</span>` +
      `<span class="hk-show">${esc(toolHkDraft[menuId] || "未设置")}</span>` +
      `<button type="button" class="btn small thk-rec" data-ttype="tool" data-tkind="${menuId}">⌨ 录制</button>` +
      `<button type="button" class="btn small thk-clr" data-ttype="tool" data-tkind="${menuId}">清除</button>` +
      `<span class="hk-warn"></span>` +
    `</div>`;
  const cmdRowHtml = (c, idx) =>
    `<div class="thk-row" data-cidx="${idx}">` +
      `<span class="thk-ico">${esc(cmdIcon(c))}</span>` +
      `<span class="thk-name" title="${esc(c.cmd)}">${esc(cmdLabel(c))}</span>` +
      `<span class="hk-show">${esc(c.hotkey || "未设置")}</span>` +
      `<button type="button" class="btn small thk-rec" data-ttype="cmd" data-cidx="${idx}">⌨ 录制</button>` +
      `<button type="button" class="btn small thk-clr" data-ttype="cmd" data-cidx="${idx}">清除</button>` +
      `<span class="hk-warn"></span>` +
    `</div>`;
  let toolHtml = "";
  QT_GROUPS.forEach(([gname, items]) => {
    toolHtml += `<div class="thk-group">${esc(gname)}</div>`;
    for (const [menuId, icon, title] of items) toolHtml += toolRowHtml(menuId, icon, title);
  });
  let cmdHtml = "";
  for (const g of cmdGroups) {
    const items = cmdHkList.map((c, i) => ({ c, i })).filter((x) => (x.c.group || "default") === g.id);
    if (!items.length) continue;
    cmdHtml += `<div class="thk-group">${esc(g.name)}</div>`;
    for (const { c, i } of items) cmdHtml += cmdRowHtml(c, i);
  }
  const html =
    `<div class="dlg-msg" style="text-align:left;">命令快捷键：终端聚焦时按下执行该命令；工具快捷键：软件内任意位置（输入框除外）按下打开/关闭该工具弹窗。` +
    `支持 Ctrl/Alt(+Shift)+字母/数字 与 F1~F12；Ctrl+C、Ctrl+V 被复制粘贴占用。同类重复绑定保存时自动改绑。</div>` +
    `<div class="hk-cols">` +
      `<div class="hk-col"><div class="hk-col-title">🖥 工具（打开 / 关闭弹窗）</div><div class="thk-list">${toolHtml}</div></div>` +
      `<div class="hk-col"><div class="hk-col-title">⚡ 快捷命令（终端聚焦时执行）</div><div class="thk-list">${cmdHtml}</div></div>` +
    `</div>`;

  const p = uiDialog({ title: "快捷键设置", okText: "保存", cancel: true, html, width: 1040 });
  const rowEl = (target) => target.type === "tool"
    ? document.querySelector(`.thk-row[data-tkind="${target.kind}"]`)
    : document.querySelector(`.thk-row[data-cidx="${target.idx}"]`);
  const titleOfTool = (kind) => {
    const el = document.querySelector(`.thk-row[data-tkind="${kind}"] .thk-name`);
    return el ? el.textContent : kind;
  };
  const hkOf = (target) => target.type === "tool"
    ? (toolHkDraft[target.kind] || "")
    : (cmdHkList[target.idx] ? cmdHkList[target.idx].hotkey : "");
  const refreshRow = (target, msg) => {
    const row = rowEl(target);
    if (!row) return;
    const hk = hkOf(target);
    row.querySelector(".hk-show").textContent = hk || "未设置";
    const warn = row.querySelector(".hk-warn");
    if (msg) { warn.textContent = msg; return; }
    if (!hk) { warn.textContent = ""; return; }
    if (target.type === "tool") {
      const owner = Object.keys(toolHkDraft).find((k) => k !== target.kind && toolHkDraft[k] === hk);
      if (owner) { warn.textContent = `⚠ 与「${titleOfTool(owner)}」重复，保存后改绑到本工具`; return; }
      const cmd = cmdHkList.find((x) => x.hotkey === hk);
      warn.textContent = cmd ? `⚠ 命令「${cmdLabel(cmd)}」同键：终端内执行命令，终端外开关本工具` : "";
    } else {
      const owner = cmdHkList.find((x, i) => i !== target.idx && x.hotkey === hk);
      if (owner) { warn.textContent = `⚠ 与「${cmdLabel(owner)}」重复，保存后改绑到本命令`; return; }
      const tk = toolHotkeyHit(hk);
      warn.textContent = tk ? `⚠ 工具「${titleOfTool(tk)}」同键：终端内执行命令，终端外开关工具` : "";
    }
  };

  document.querySelectorAll(".thk-rec").forEach((btn) => {
    btn.onclick = () => {
      hkStartRec();
      btn.textContent = "按下快捷键…（Esc 取消）";
      btn.classList.add("rec");
      hkRecTarget = btn.dataset.ttype === "cmd"
        ? { type: "cmd", idx: Number(btn.dataset.cidx) }
        : { type: "tool", kind: btn.dataset.tkind };
      btn.textContent = "按下快捷键…（Esc 取消）";
      btn.classList.add("rec");
      hkRefreshFn = (msg) => {
        if (!msg && pickedHotkey && hkRecTarget) {
          if (hkRecTarget.type === "tool") {
            for (const k of Object.keys(toolHkDraft)) {           // 同类互斥：解除其他工具的同键
              if (k !== hkRecTarget.kind && toolHkDraft[k] === pickedHotkey) {
                delete toolHkDraft[k];
                refreshRow({ type: "tool", kind: k }, "");
              }
            }
            toolHkDraft[hkRecTarget.kind] = pickedHotkey;
          } else {
            cmdHkList.forEach((c, i) => {                          // 同类互斥：解除其他命令的同键
              if (i !== hkRecTarget.idx && c.hotkey === pickedHotkey) {
                c.hotkey = "";
                refreshRow({ type: "cmd", idx: i }, "");
              }
            });
            if (cmdHkList[hkRecTarget.idx]) cmdHkList[hkRecTarget.idx].hotkey = pickedHotkey;
          }
        }
        refreshRow(hkRecTarget, msg);
      };
    };
  });
  document.querySelectorAll(".thk-clr").forEach((btn) => {
    btn.onclick = () => {
      const target = btn.dataset.ttype === "cmd"
        ? { type: "cmd", idx: Number(btn.dataset.cidx) }
        : { type: "tool", kind: btn.dataset.tkind };
      if (target.type === "tool") delete toolHkDraft[target.kind];
      else if (cmdHkList[target.idx]) cmdHkList[target.idx].hotkey = "";
      refreshRow(target, "");
    };
  });

  const r = await p;
  hkRecording = false;
  hkRefreshFn = null;
  hkRecTarget = null;
  if (!r) return;
  saveToolHotkeys(toolHkDraft);
  saveCmds(cmdHkList);
  renderCmds();
  renderCmdBar();
  renderQuickToolTitles();
  const nTool = Object.keys(toolHkDraft).length;
  const nCmd = cmdHkList.filter((c) => c.hotkey).length;
  stNotify(`快捷键已保存：工具 ${nTool} 个、命令 ${nCmd} 个`);
}
