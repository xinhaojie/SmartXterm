// SmartXterm 工具面板：加密 / 数据 / 其他工具弹窗（依赖 main.js 的 uiDialog / invoke / esc / $）
// 说明：本文件在 main.js 之后加载，所有函数挂到 window 供菜单 onclick 调用。

// ---------- 通用小工具 ----------
function tpErr(el, msg) {
  if (!el) return;
  el.hidden = !msg;
  el.textContent = msg || "";
}
function tpFileInput(id, label, btnText) {
  return `<div class="tp-row"><label>${label}</label><div class="tp-cell">
    <input type="text" id="${id}" placeholder="选择文件后自动填入路径" />
    <button type="button" class="tp-pick" data-target="${id}">${btnText || "选择文件…"}</button>
  </div></div>`;
}
function tpBindPicks(root) {
  root.querySelectorAll(".tp-pick").forEach((b) => {
    b.onclick = async () => {
      const p = await invoke("pick_files", { multiple: false }).catch(() => []);
      const path = Array.isArray(p) ? (p[0] || "") : (p || "");
      if (path) { const t = $(b.dataset.target); if (t) t.value = path; }
    };
  });
}
function tpBindSaves(root) {
  root.querySelectorAll(".tp-save").forEach((b) => {
    b.onclick = async () => {
      const src = $(b.dataset.target);
      const path = await invoke("pick_save_path", { defaultName: b.dataset.name || "output.txt", title: "保存结果" }).catch(() => "");
      if (!path) return null;
      if (src) { await invoke("save_text_file", { path, content: src.value }); }
      return path;
    };
  });
}

// ---------- Base64 ----------
window.openBase64Tool = function () {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
  if (!reopenTool("base64", "Base64 加解密")) return;
  const html = `
    <div class="tp-tabs" data-tabs="enc,dec">
      <button type="button" class="tp-tab active" data-tab="enc">编码</button>
      <button type="button" class="tp-tab" data-tab="dec">解码</button>
    </div>
    <div class="tp-pane" data-pane="enc">
      ${tpFileInput("b64-enc-file", "文件（可选，优先于文本）")}
      <div class="tp-row"><label>文本内容</label><textarea id="b64-enc-text" class="tp-area" placeholder="输入要编码的文本"></textarea></div>
      <div class="tp-row"><label>选项</label><div class="tp-cell">
        <label class="tp-opt"><input type="checkbox" id="b64-enc-url" /> URL-safe</label>
      </div></div>
      <div class="tp-row"><label>Base64 结果</label><textarea id="b64-enc-out" class="tp-area" readonly></textarea></div>
      <div class="tp-actions"><button type="button" id="b64-enc-run" class="btn primary">编码</button>
        <button type="button" class="tp-save btn" data-target="b64-enc-out" data-name="encoded.b64">保存结果…</button></div>
    </div>
    <div class="tp-pane" data-pane="dec" hidden>
      <div class="tp-row"><label>Base64 文本</label><textarea id="b64-dec-text" class="tp-area" placeholder="粘贴 Base64 内容"></textarea></div>
      <div class="tp-row"><label>选项</label><div class="tp-cell">
        <label class="tp-opt"><input type="checkbox" id="b64-dec-url" /> URL-safe</label>
        <label class="tp-opt"><input type="checkbox" id="b64-dec-tofile" /> 解码为文件（二进制安全）</label>
      </div></div>
      <div class="tp-row"><label>解码结果</label><textarea id="b64-dec-out" class="tp-area" readonly></textarea></div>
      <div class="tp-actions"><button type="button" id="b64-dec-run" class="btn primary">解码</button>
        <button type="button" class="tp-save btn" data-target="b64-dec-out" data-name="decoded.txt">保存结果…</button></div>
    </div>
    <div class="tp-err" hidden></div>`;
  uiDialog({ title: "Base64 加解密", html, okText: "关闭", fluid: true, sticky: "base64" });
  tpBindPicks($("modal-body")); tpBindSaves($("modal-body"));
  bindTpTabs($("modal-body"));

  $("b64-enc-run").onclick = async () => {
    const err = $("modal-body").querySelector(".tp-err");
    const file = $("b64-enc-file").value.trim();
    const url = $("b64-enc-url").checked;
    if (file) {
      const r = await invoke("crypto_b64_encode_file", { path: file, urlSafe: url }).catch((e) => { tpErr(err, String(e)); return null; });
      if (r != null) { $("b64-enc-out").value = r; tpErr(err, ""); }
    } else {
      const text = $("b64-enc-text").value;
      if (!text) return tpErr(err, "请输入文本或选择文件");
      const r = await invoke("crypto_b64_encode", { text, urlSafe: url }).catch((e) => { tpErr(err, String(e)); return null; });
      if (r != null) { $("b64-enc-out").value = r; tpErr(err, ""); }
    }
  };
  $("b64-dec-run").onclick = async () => {
    const err = $("modal-body").querySelector(".tp-err");
    const text = $("b64-dec-text").value.trim();
    if (!text) return tpErr(err, "请输入 Base64 内容");
    if ($("b64-dec-tofile").checked) {
      const path = await invoke("pick_save_path", { defaultName: "decoded.bin", title: "保存解码文件" }).catch(() => "");
      if (!path) return;
      const n = await invoke("crypto_b64_decode_file", { b64: text, urlSafe: $("b64-dec-url").checked, outPath: path }).catch((e) => { tpErr(err, String(e)); return null; });
      if (n != null) { $("b64-dec-out").value = `已写入 ${path}（${n} 字节）`; tpErr(err, ""); }
    } else {
      const r = await invoke("crypto_b64_decode", { text, urlSafe: $("b64-dec-url").checked }).catch((e) => { tpErr(err, String(e)); return null; });
      if (r != null) { $("b64-dec-out").value = r; tpErr(err, ""); }
    }
  };
};

// ---------- 摘要：MD5 / SHA256 / SHA512（字符串 + 文件） ----------
window.openHashTool = function (algo) {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
  if (!reopenTool("hash-" + algo, "摘要")) return;
  const upper = algo.toUpperCase();
  const html = `
    <div class="tp-row"><label>输入方式</label><div class="tp-cell">
      <label class="tp-opt"><input type="radio" name="hash-src" value="text" checked /> 字符串</label>
      <label class="tp-opt"><input type="radio" name="hash-src" value="file" /> 文件</label>
    </div></div>
    <div class="tp-row" data-hash="text"><label>文本内容</label><textarea id="hash-text" class="tp-area" placeholder="输入要计算摘要的文本"></textarea></div>
    <div class="tp-row" data-hash="file" hidden>${tpFileInput("hash-file", "文件", "选择文件…")}</div>
    <div class="tp-actions"><button type="button" id="hash-run" class="btn primary">计算 ${upper}</button></div>
    <div id="hash-result" class="tp-hash-result" hidden>
      <div class="tp-row"><label>MD5</label><input type="text" id="hash-md5" readonly /></div>
      <div class="tp-row"><label>SHA256</label><input type="text" id="hash-sha256" readonly /></div>
      <div class="tp-row"><label>SHA512</label><input type="text" id="hash-sha512" readonly /></div>
      <div class="tp-row"><label>数据大小</label><input type="text" id="hash-size" readonly /></div>
      <div class="tp-actions"><button type="button" class="tp-copy btn" data-target="hash-md5">复制 MD5</button>
        <button type="button" class="tp-copy btn" data-target="hash-sha256">复制 SHA256</button>
        <button type="button" class="tp-copy btn" data-target="hash-sha512">复制 SHA512</button></div>
    </div>
    <div class="tp-err" hidden></div>`;
  uiDialog({ title: `${upper} 摘要`, html, okText: "关闭", fluid: true, sticky: "hash-" + algo });
  tpBindPicks($("modal-body"));
  $("modal-body").querySelectorAll('input[name="hash-src"]').forEach((r) => {
    r.onchange = () => {
      const file = $("modal-body").querySelector('input[name="hash-src"]:checked').value === "file";
      $("modal-body").querySelector('[data-hash="text"]').hidden = file;
      $("modal-body").querySelector('[data-hash="file"]').hidden = !file;
    };
  });
  $("modal-body").querySelectorAll(".tp-copy").forEach((b) => {
    b.onclick = async () => { await invoke("clipboard_write", { text: $(b.dataset.target).value }).catch(() => {}); };
  });
  $("hash-run").onclick = async () => {
    const err = $("modal-body").querySelector(".tp-err");
    const fileMode = $("modal-body").querySelector('input[name="hash-src"]:checked').value === "file";
    let r;
    if (fileMode) {
      const path = $("hash-file").value.trim();
      if (!path) return tpErr(err, "请选择文件");
      r = await invoke("crypto_hash_file", { path }).catch((e) => { tpErr(err, String(e)); return null; });
    } else {
      const text = $("hash-text").value;
      r = await invoke("crypto_hash_text", { text }).catch((e) => { tpErr(err, String(e)); return null; });
    }
    if (!r) return;
    $("hash-md5").value = r.md5; $("hash-sha256").value = r.sha256;
    $("hash-sha512").value = r.sha512; $("hash-size").value = r.size + " 字节";
    $("hash-result").hidden = false; tpErr(err, "");
  };
};// ---------- AES 加解密 ----------
window.openAesTool = function () {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
  if (!reopenTool("aes", "AES 加解密")) return;
  const html = `
    <div class="tp-tabs" data-tabs="enc,dec">
      <button type="button" class="tp-tab active" data-tab="enc">加密</button>
      <button type="button" class="tp-tab" data-tab="dec">解密</button>
    </div>
    <div class="tp-row"><label>算法</label><div class="tp-cell">
      <select id="aes-mode" class="tp-sel">
        <option value="0">AES-256-GCM（推荐，带认证）</option>
        <option value="1">AES-256-CBC（兼容模式）</option>
      </select>
    </div></div>
    <div class="tp-row"><label>密钥方式</label><div class="tp-cell">
      <select id="aes-keymode" class="tp-sel">
        <option value="pw">密码 + PBKDF2 派生（易用）</option>
        <option value="hex">原始 hex 密钥（64 位十六进制字符）</option>
      </select>
    </div></div>
    <div class="tp-row"><label>密码 / 密钥</label><input type="password" id="aes-pass" placeholder="输入密码" /></div>
    <div class="tp-row" data-keymode="hex" hidden><label>hex 密钥</label><input type="text" id="aes-hex" placeholder="64 个十六进制字符（AES-256）" /></div>
    <div class="tp-pane" data-pane="enc">
      <div class="tp-row"><label>输入</label><div class="tp-cell">
        <label class="tp-opt"><input type="radio" name="aes-enc-src" value="text" checked /> 文本</label>
        <label class="tp-opt"><input type="radio" name="aes-enc-src" value="file" /> 文件</label>
      </div></div>
      <div class="tp-row" data-aes-enc="text"><label>明文</label><textarea id="aes-enc-text" class="tp-area" placeholder="输入要加密的文本"></textarea></div>
      <div class="tp-row" data-aes-enc="file" hidden>${tpFileInput("aes-enc-file", "输入文件")}</div>
      <div class="tp-row"><label>输出文件</label><div class="tp-cell"><input type="text" id="aes-enc-out" placeholder="留空则只输出 base64" /><button type="button" class="tp-save" data-target="aes-enc-out" data-name="encrypted.bin">保存为文件…</button></div></div>
      <div class="tp-actions"><button type="button" id="aes-enc-run" class="btn primary">加密</button></div>
      <div class="tp-row"><label>密文（Base64）</label><textarea id="aes-enc-result" class="tp-area" readonly></textarea></div>
    </div>
    <div class="tp-pane" data-pane="dec" hidden>
      <div class="tp-row"><label>输入</label><div class="tp-cell">
        <label class="tp-opt"><input type="radio" name="aes-dec-src" value="text" checked /> Base64 密文</label>
        <label class="tp-opt"><input type="radio" name="aes-dec-src" value="file" /> 密文文件</label>
      </div></div>
      <div class="tp-row" data-aes-dec="text"><label>密文</label><textarea id="aes-dec-text" class="tp-area" placeholder="粘贴 Base64 密文"></textarea></div>
      <div class="tp-row" data-aes-dec="file" hidden>${tpFileInput("aes-dec-file", "密文文件")}</div>
      <div class="tp-row"><label>输出文件（可选）</label><div class="tp-cell"><input type="text" id="aes-dec-out" placeholder="解密为二进制时指定输出路径" /><button type="button" class="tp-save" data-target="aes-dec-out" data-name="decoded.bin">选择…</button></div></div>
      <div class="tp-actions"><button type="button" id="aes-dec-run" class="btn primary">解密</button></div>
      <div class="tp-row"><label>明文结果</label><textarea id="aes-dec-result" class="tp-area" readonly></textarea></div>
    </div>
    <div class="tp-err" hidden></div>`;
  uiDialog({ title: "AES 加解密", html, okText: "关闭", fluid: true, sticky: "aes" });
  const body = $("modal-body");
  tpBindPicks(body); tpBindSaves(body); bindTpTabs(body);
  const km = $("aes-keymode");
  km.onchange = () => { body.querySelector('[data-keymode="hex"]').hidden = km.value !== "hex"; };
  body.querySelectorAll('input[name="aes-enc-src"]').forEach((r) => r.onchange = () => {
    const f = body.querySelector('input[name="aes-enc-src"]:checked').value === "file";
    body.querySelector('[data-aes-enc="text"]').hidden = f;
    body.querySelector('[data-aes-enc="file"]').hidden = !f;
  });
  body.querySelectorAll('input[name="aes-dec-src"]').forEach((r) => r.onchange = () => {
    const f = body.querySelector('input[name="aes-dec-src"]:checked').value === "file";
    body.querySelector('[data-aes-dec="text"]').hidden = f;
    body.querySelector('[data-aes-dec="file"]').hidden = !f;
  });
  const params = () => {
    const keymode = km.value;
    return {
      mode: Number($("aes-mode").value),
      password: keymode === "pw" ? $("aes-pass").value : "",
      keyHex: keymode === "hex" ? $("aes-hex").value : "",
    };
  };
  $("aes-enc-run").onclick = async () => {
    const err = body.querySelector(".tp-err");
    const p = params();
    if (!p.password && !p.keyHex) return tpErr(err, "请输入密码或 hex 密钥");
    const fileMode = body.querySelector('input[name="aes-enc-src"]:checked').value === "file";
    if (fileMode) {
      const path = $("aes-enc-file").value.trim();
      if (!path) return tpErr(err, "请选择输入文件");
      const out = $("aes-enc-out").value.trim();
      if (!out) return tpErr(err, "文件加密请指定输出文件路径");
      const n = await invoke("crypto_aes_encrypt_file", { path, outPath: out, ...p }).catch((e) => { tpErr(err, String(e)); return null; });
      if (n != null) { $("aes-enc-result").value = `已写入 ${out}（${n} 字节）`; tpErr(err, ""); }
    } else {
      const r = await invoke("crypto_aes_encrypt", { text: $("aes-enc-text").value, ...p }).catch((e) => { tpErr(err, String(e)); return null; });
      if (r != null) { $("aes-enc-result").value = r; tpErr(err, ""); }
    }
  };
  $("aes-dec-run").onclick = async () => {
    const err = body.querySelector(".tp-err");
    const p = params();
    if (!p.password && !p.keyHex) return tpErr(err, "请输入密码或 hex 密钥");
    const fileMode = body.querySelector('input[name="aes-dec-src"]:checked').value === "file";
    if (fileMode) {
      const path = $("aes-dec-file").value.trim();
      if (!path) return tpErr(err, "请选择密文文件");
      const out = $("aes-dec-out").value.trim();
      if (!out) return tpErr(err, "文件解密请指定输出文件路径");
      const n = await invoke("crypto_aes_decrypt_file", { path, outPath: out, ...p }).catch((e) => { tpErr(err, String(e)); return null; });
      if (n != null) { $("aes-dec-result").value = `已写入 ${out}（${n} 字节）`; tpErr(err, ""); }
    } else {
      const b64 = $("aes-dec-text").value.trim();
      if (!b64) return tpErr(err, "请输入 Base64 密文");
      const r = await invoke("crypto_aes_decrypt", { b64, ...p }).catch((e) => { tpErr(err, String(e)); return null; });
      if (r != null) { $("aes-dec-result").value = r; tpErr(err, ""); }
    }
  };
};
// ---------- RSA：密钥管理 + 加解密 + 签名验签 ----------
let tpRsaKeys = { private_pem: "", public_pem: "" };
window.openRsaTool = function () {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
  if (!reopenTool("rsa", "RSA 加解密 / 签名验签")) return;
  const html = `
    <div class="tp-tabs" data-tabs="key,enc,sig">
      <button type="button" class="tp-tab active" data-tab="key">密钥管理</button>
      <button type="button" class="tp-tab" data-tab="enc">加解密</button>
      <button type="button" class="tp-tab" data-tab="sig">签名 / 验签</button>
    </div>
    <div class="tp-pane" data-pane="key">
      <div class="tp-row"><label>密钥长度</label><div class="tp-cell">
        <select id="rsa-bits" class="tp-sel"><option value="1024">1024</option><option value="2048" selected>2048</option><option value="3072">3072</option><option value="4096">4096</option></select>
        <button type="button" id="rsa-gen" class="btn primary">生成密钥对</button>
      </div></div>
      <div class="tp-row"><label>公钥（PKCS#1 PEM）</label><textarea id="rsa-pub" class="tp-area tp-mono" placeholder="生成或粘贴公钥"></textarea></div>
      <div class="tp-row"><label>私钥（PKCS#1 PEM）</label><textarea id="rsa-priv" class="tp-area tp-mono" placeholder="生成或粘贴私钥"></textarea></div>
      <div class="tp-actions">
        <button type="button" class="tp-picktext btn" data-target="rsa-pub" data-name="public.pem">导入公钥…</button>
        <button type="button" class="tp-picktext btn" data-target="rsa-priv" data-name="private.pem">导入私钥…</button>
        <button type="button" class="tp-savetext btn" data-target="rsa-pub" data-name="public.pem">保存公钥…</button>
        <button type="button" class="tp-savetext btn" data-target="rsa-priv" data-name="private.pem">保存私钥…</button>
      </div>
    </div>
    <div class="tp-pane" data-pane="enc" hidden>
      <div class="tp-row"><label>模式</label><div class="tp-cell">
        <label class="tp-opt"><input type="radio" name="rsa-enc-mode" value="hybrid" checked /> 混合加密（RSA+AES，支持任意大小文件）</label>
        <label class="tp-opt"><input type="radio" name="rsa-enc-mode" value="raw" /> 纯 RSA（仅短文本，受密钥长度限制）</label>
      </div></div>
      <div class="tp-tabs tp-subtabs" data-tabs="rsa-e-text,rsa-e-file">
        <button type="button" class="tp-tab active" data-tab="rsa-e-text">文本</button>
        <button type="button" class="tp-tab" data-tab="rsa-e-file">文件</button>
      </div>
      <div class="tp-pane" data-pane="rsa-e-text">
        <div class="tp-row"><label>明文</label><textarea id="rsa-e-text" class="tp-area" placeholder="输入要加密的文本（加密用公钥，解密用私钥）"></textarea></div>
        <div class="tp-actions"><button type="button" id="rsa-e-enc" class="btn primary">加密（公钥）</button><button type="button" id="rsa-e-dec" class="btn">解密（私钥）</button></div>
        <div class="tp-row"><label>密文（Base64）</label><textarea id="rsa-e-result" class="tp-area tp-mono" readonly></textarea></div>
      </div>
      <div class="tp-pane" data-pane="rsa-e-file" hidden>
        <div class="tp-row"><label>加密</label><div class="tp-cell"><input type="text" id="rsa-ef-in" placeholder="输入文件路径" /><button type="button" class="tp-pick" data-target="rsa-ef-in">选择文件…</button></div></div>
        <div class="tp-row"><label>输出文件</label><div class="tp-cell"><input type="text" id="rsa-ef-out" placeholder="密文输出路径" /><button type="button" class="tp-save" data-target="rsa-ef-out" data-name="encrypted.bin">选择…</button></div></div>
        <div class="tp-actions"><button type="button" id="rsa-ef-enc" class="btn primary">加密文件（公钥）</button></div>
        <div class="tp-row"><label>解密</label><div class="tp-cell"><input type="text" id="rsa-df-in" placeholder="密文文件路径" /><button type="button" class="tp-pick" data-target="rsa-df-in">选择文件…</button></div></div>
        <div class="tp-row"><label>解密输出</label><div class="tp-cell"><input type="text" id="rsa-df-out" placeholder="明文输出路径" /><button type="button" class="tp-save" data-target="rsa-df-out" data-name="decoded.bin">选择…</button></div></div>
        <div class="tp-actions"><button type="button" id="rsa-df-dec" class="btn primary">解密文件（私钥）</button></div>
      </div>
    </div>
    <div class="tp-pane" data-pane="sig" hidden>
      <div class="tp-row"><label>摘要算法</label><div class="tp-cell">
        <select id="rsa-sig-algo" class="tp-sel"><option value="sha256">SHA256</option><option value="sha512">SHA512</option></select>
      </div></div>
      <div class="tp-row"><label>输入方式</label><div class="tp-cell">
        <label class="tp-opt"><input type="radio" name="rsa-sig-src" value="text" checked /> 文本</label>
        <label class="tp-opt"><input type="radio" name="rsa-sig-src" value="file" /> 文件</label>
      </div></div>
      <div class="tp-row" data-rsa-sig="text"><label>内容</label><textarea id="rsa-sig-text" class="tp-area" placeholder="输入要签名/验签的文本"></textarea></div>
      <div class="tp-row" data-rsa-sig="file" hidden>${tpFileInput("rsa-sig-file", "文件")}</div>
      <div class="tp-row"><label>签名（Base64）</label><textarea id="rsa-sig-value" class="tp-area tp-mono" placeholder="签名结果，验签时粘贴此处"></textarea></div>
      <div class="tp-actions">
        <button type="button" id="rsa-sign" class="btn primary">签名（私钥）</button>
        <button type="button" id="rsa-verify" class="btn">验签（公钥）</button>
        <button type="button" class="tp-copy btn" data-target="rsa-sig-value">复制签名</button>
      </div>
      <div id="rsa-sig-status" class="tp-status" hidden></div>
    </div>
    <div class="tp-err" hidden></div>`;
  uiDialog({ title: "RSA 加解密 / 签名验签", html, okText: "关闭", fluid: true, sticky: "rsa" });
  const body = $("modal-body");
  tpBindPicks(body); tpBindSaves(body); bindTpTabs(body);
  // 文本导入/保存 PEM
  body.querySelectorAll(".tp-picktext").forEach((b) => {
    b.onclick = async () => {
      const p = await invoke("pick_files", { multiple: false }).catch(() => []);
      const path = Array.isArray(p) ? (p[0] || "") : (p || "");
      if (!path) return;
      const txt = await invoke("read_text_file", { path }).catch(() => "");
      if (txt) $(b.dataset.target).value = txt;
    };
  });
  body.querySelectorAll(".tp-savetext").forEach((b) => {
    b.onclick = async () => {
      const path = await invoke("pick_save_path", { defaultName: b.dataset.name, title: "保存密钥" }).catch(() => "");
      if (path) await invoke("save_text_file", { path, content: $(b.dataset.target).value }).catch(() => {});
    };
  });
  body.querySelectorAll(".tp-copy").forEach((b) => {
    b.onclick = async () => { await invoke("clipboard_write", { text: $(b.dataset.target).value }).catch(() => {}); };
  });
  $("rsa-gen").onclick = async () => {
    const err = body.querySelector(".tp-err");
    const r = await invoke("crypto_rsa_keygen", { bits: Number($("rsa-bits").value) }).catch((e) => { tpErr(err, String(e)); return null; });
    if (r) {
      $("rsa-pub").value = r.public_pem; $("rsa-priv").value = r.private_pem;
      tpRsaKeys = r; tpErr(err, "");
    }
  };
  const keys = () => ({ pubPem: $("rsa-pub").value.trim(), privPem: $("rsa-priv").value.trim() });
  const hybrid = () => body.querySelector('input[name="rsa-enc-mode"]:checked').value === "hybrid";
  $("rsa-e-enc").onclick = async () => {
    const err = body.querySelector(".tp-err");
    const k = keys();
    if (!k.pubPem) return tpErr(err, "请输入或生成公钥");
    const r = await invoke("crypto_rsa_encrypt", { text: $("rsa-e-text").value, pubPem: k.pubPem, hybrid: hybrid() }).catch((e) => { tpErr(err, String(e)); return null; });
    if (r != null) { $("rsa-e-result").value = r; tpErr(err, ""); }
  };
  $("rsa-e-dec").onclick = async () => {
    const err = body.querySelector(".tp-err");
    const k = keys();
    if (!k.privPem) return tpErr(err, "请输入或生成私钥");
    const b64 = $("rsa-e-result").value.trim();
    if (!b64) return tpErr(err, "请先输入密文");
    const r = await invoke("crypto_rsa_decrypt", { b64, privPem: k.privPem, hybrid: hybrid() }).catch((e) => { tpErr(err, String(e)); return null; });
    if (r != null) { $("rsa-e-text").value = r; tpErr(err, ""); }
  };
  $("rsa-ef-enc").onclick = async () => {
    const err = body.querySelector(".tp-err");
    const k = keys();
    if (!k.pubPem) return tpErr(err, "请输入或生成公钥");
    const path = $("rsa-ef-in").value.trim(), out = $("rsa-ef-out").value.trim();
    if (!path || !out) return tpErr(err, "请选择输入文件和输出路径");
    const n = await invoke("crypto_rsa_encrypt_file", { path, outPath: out, pubPem: k.pubPem }).catch((e) => { tpErr(err, String(e)); return null; });
    if (n != null) tpErr(err, "加密完成，已写入 " + out + "（" + n + " 字节）");
  };
  $("rsa-df-dec").onclick = async () => {
    const err = body.querySelector(".tp-err");
    const k = keys();
    if (!k.privPem) return tpErr(err, "请输入或生成私钥");
    const path = $("rsa-df-in").value.trim(), out = $("rsa-df-out").value.trim();
    if (!path || !out) return tpErr(err, "请选择密文文件和输出路径");
    const n = await invoke("crypto_rsa_decrypt_file", { path, outPath: out, privPem: k.privPem }).catch((e) => { tpErr(err, String(e)); return null; });
    if (n != null) tpErr(err, "解密完成，已写入 " + out + "（" + n + " 字节）");
  };
  body.querySelectorAll('input[name="rsa-sig-src"]').forEach((r) => r.onchange = () => {
    const f = body.querySelector('input[name="rsa-sig-src"]:checked').value === "file";
    body.querySelector('[data-rsa-sig="text"]').hidden = f;
    body.querySelector('[data-rsa-sig="file"]').hidden = !f;
  });
  const sigParams = async () => {
    const fileMode = body.querySelector('input[name="rsa-sig-src"]:checked').value === "file";
    const algo = $("rsa-sig-algo").value;
    if (fileMode) {
      const path = $("rsa-sig-file").value.trim();
      if (!path) { tpErr(body.querySelector(".tp-err"), "请选择文件"); return null; }
      return { file: true, path, algo };
    }
    return { file: false, text: $("rsa-sig-text").value, algo };
  };
  $("rsa-sign").onclick = async () => {
    const err = body.querySelector(".tp-err"), st = $("rsa-sig-status");
    st.hidden = true;
    const k = keys();
    if (!k.privPem) return tpErr(err, "请输入或生成私钥");
    const p = await sigParams(); if (!p) return;
    const r = await invoke(p.file ? "crypto_rsa_sign_file" : "crypto_rsa_sign",
      { path: p.path, text: p.text, privPem: k.privPem, algo: p.algo }).catch((e) => { tpErr(err, String(e)); return null; });
    if (r != null) { $("rsa-sig-value").value = r; tpErr(err, ""); }
  };
  $("rsa-verify").onclick = async () => {
    const err = body.querySelector(".tp-err"), st = $("rsa-sig-status");
    st.hidden = true;
    const k = keys();
    if (!k.pubPem) return tpErr(err, "请输入或生成公钥");
    const sig = $("rsa-sig-value").value.trim();
    if (!sig) return tpErr(err, "请输入签名 Base64");
    const p = await sigParams(); if (!p) return;
    const r = await invoke(p.file ? "crypto_rsa_verify_file" : "crypto_rsa_verify",
      { path: p.path, text: p.text, pubPem: k.pubPem, sigB64: sig, algo: p.algo }).catch((e) => { tpErr(err, String(e)); return null; });
    if (r != null) {
      st.hidden = false;
      st.textContent = r ? "验证通过：签名有效" : "验证失败：签名不匹配";
      st.className = "tp-status " + (r ? "ok" : "bad");
    }
  };
};
// ---------- 数据格式校验 / 格式化（JSON / INI / XML / TOML） ----------
window.openFmtTool = function (kind) {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
  if (!reopenTool("fmt-" + kind, "校验 / 格式化")) return;
  const NAMES = { json: "JSON", ini: "INI", xml: "XML", toml: "TOML" };
  const name = NAMES[kind] || kind;
  const html = `
    <div class="tp-row"><label>操作</label><div class="tp-cell">
      <label class="tp-opt"><input type="radio" name="fmt-op" value="check" checked /> 仅校验</label>
      <label class="tp-opt"><input type="radio" name="fmt-op" value="format" /> 格式化</label>
      <label class="tp-opt"><input type="radio" name="fmt-op" value="minify" /> 压缩</label>
    </div></div>
    <div class="tp-row"><label>${name} 内容</label><textarea id="fmt-input" class="tp-area tp-code" placeholder="粘贴 ${name} 内容"></textarea></div>
    <div class="tp-row"><label>文件（可选）</label><div class="tp-cell"><input type="text" id="fmt-file" placeholder="从文件读取" /><button type="button" class="tp-pick" data-target="fmt-file">选择文件…</button></div></div>
    <div class="tp-actions"><button type="button" id="fmt-run" class="btn primary">处理</button><button type="button" class="tp-save btn" data-target="fmt-output" data-name="output.${kind}">保存结果…</button></div>
    <div id="fmt-status" class="tp-status" hidden></div>
    <div class="tp-row"><label>结果</label><textarea id="fmt-output" class="tp-area tp-code" readonly></textarea></div>
    <div class="tp-err" hidden></div>`;
  uiDialog({ title: name + " 校验 / 格式化", html, okText: "关闭", fluid: true, sticky: "fmt-" + kind });
  const body = $("modal-body");
  tpBindPicks(body); tpBindSaves(body);
  $("fmt-run").onclick = async () => {
    const err = body.querySelector(".tp-err"), st = $("fmt-status");
    st.hidden = true;
    const file = $("fmt-file").value.trim();
    let text = $("fmt-input").value;
    if (file) {
      text = await invoke("read_text_file", { path: file }).catch((e) => { tpErr(err, String(e)); return null; });
      if (text == null) return;
    }
    if (!text.trim()) return tpErr(err, "请输入内容或选择文件");
    const op = body.querySelector('input[name="fmt-op"]:checked').value;
    const r = await invoke("data_fmt", { kind, op, text }).catch((e) => { tpErr(err, String(e)); return null; });
    if (!r) return;
    st.hidden = false;
    st.className = "tp-status " + (r.ok ? "ok" : "bad");
    st.textContent = r.message + (r.line ? '（第 ' + r.line + ' 行，第 ' + r.col + ' 列）' : '');
    $("fmt-output").value = r.output;
    tpErr(err, "");
  };
};
// ---------- HEX 十六进制编辑器（分页加载，支持修改与追加） ----------
const tpHex = { path: "", offset: 0, bytes: new Uint8Array(0), total: 0, dirty: {} };
window.openHexTool = function () {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
  if (!reopenTool("hex", "HEX 十六进制编辑器")) return;
  const html = `
    <div class="tp-row"><label>文件</label><div class="tp-cell"><input type="text" id="hex-path" placeholder="选择要编辑的文件" /><button type="button" id="hex-pick" class="btn">选择文件…</button><button type="button" id="hex-load" class="btn primary">加载</button></div></div>
    <div class="tp-row"><label>定位</label><div class="tp-cell"><input type="number" id="hex-offset" value="0" min="0" step="16" /><button type="button" id="hex-goto" class="btn">跳转</button><span id="hex-info" class="tp-hint"></span></div></div>
    <div class="tp-hex-head"><span>偏移</span><span>00 01 02 03 04 05 06 07 08 09 0A 0B 0C 0D 0E 0F</span><span>ASCII</span></div>
    <div id="hex-view" class="tp-hex-view" tabindex="0"></div>
    <div class="tp-actions">
      <button type="button" id="hex-prev" class="btn">◀ 上一页</button>
      <button type="button" id="hex-next" class="btn">下一页 ▶</button>
      <button type="button" id="hex-editline" class="btn">编辑一行…</button>
      <button type="button" id="hex-save" class="btn primary">保存修改</button>
      <button type="button" id="hex-append" class="btn">追加字节…</button>
    </div>
    <div class="tp-hint">提示：单击某个字节可修改（输入两位十六进制）；点击行首偏移选中整行后可“编辑一行…”整行修改；修改标红，点“保存修改”写回文件。</div>
    <div class="tp-err" hidden></div>`;
  uiDialog({ title: "HEX 十六进制编辑器", html, okText: "关闭", fluid: true, sticky: "hex" });
  const body = $("modal-body");
  const err = () => body.querySelector(".tp-err");
  $("hex-pick").onclick = async () => {
    const p = await invoke("pick_files", { multiple: false }).catch(() => []);
    const path = Array.isArray(p) ? (p[0] || "") : (p || "");
    if (path) $("hex-path").value = path;
  };
  const load = async (off) => {
    const path = $("hex-path").value.trim();
    if (!path) return tpErr(err(), "请选择文件");
    const r = await invoke("hex_read_page", { path, offset: off, maxBytes: 4096 }).catch((e) => { tpErr(err(), String(e)); return null; });
    if (!r) return;
    tpHex.path = path; tpHex.offset = r.offset; tpHex.bytes = new Uint8Array(r.bytes);
    tpHex.total = r.total; tpHex.dirty = {}; tpHex.selIdx = 0;
    $("hex-offset").value = String(r.offset);
    $("hex-info").textContent = "共 " + r.total + " 字节";
    renderHex(); tpErr(err(), "");
  };
  $("hex-load").onclick = () => load(0);
  $("hex-goto").onclick = () => load(Math.max(0, Number($("hex-offset").value) || 0));
  $("hex-prev").onclick = () => load(Math.max(0, tpHex.offset - 4096));
  $("hex-next").onclick = () => { if (tpHex.offset + 4096 < tpHex.total) load(tpHex.offset + 4096); };
  renderHex();
  $("hex-save").onclick = async () => {
    const keys = Object.keys(tpHex.dirty);
    if (!keys.length) return tpErr(err(), "没有未保存的修改");
    const items = keys.map((k) => [tpHex.offset + Number(k), [tpHex.dirty[k]]]);
    const n = await invoke("hex_write_batch", { path: tpHex.path, items }).catch((e) => { tpErr(err(), String(e)); return null; });
    if (n != null) { await load(tpHex.offset); tpErr(err(), "已写回 " + n + " 字节"); }
  };
  $("hex-append").onclick = async () => {
    const s = await uiDialog({ title: "追加字节", message: "输入十六进制字节（如 00 FF 1A）", input: true, width: 420, cancel: true });
    if (!s) return;
    const bytes = [];
    for (const t of s.split(/[\s,]+/).filter(Boolean)) {
      const v = parseInt(t, 16);
      if (isNaN(v) || v < 0 || v > 255) return tpErr(err(), "非法字节: " + t);
      bytes.push(v);
    }
    const n = await invoke("hex_append_bytes", { path: tpHex.path, bytes }).catch((e) => { tpErr(err(), String(e)); return null; });
    if (n != null) { await load(tpHex.offset); tpErr(err(), "已追加 " + n + " 字节"); }
  };
  // 一次编辑一行：选中行（默认第一行）整行 16 字节一起改
  $("hex-editline").onclick = async () => {
    if (!tpHex.path) return tpErr(err(), "请先加载文件");
    const row = tpHex.selIdx || 0;
    if (row >= tpHex.bytes.length) return tpErr(err(), "当前页没有可编辑的行");
    const rowLen = Math.min(16, tpHex.bytes.length - row);
    const rowOff = tpHex.offset + row;
    const cur = [], ascii = [];
    for (let i = 0; i < rowLen; i++) {
      const b = tpHex.dirty[row + i] !== undefined ? tpHex.dirty[row + i] : tpHex.bytes[row + i];
      cur.push(b.toString(16).padStart(2, "0").toUpperCase());
      const rb = tpHex.bytes[row + i];
      ascii.push(rb >= 32 && rb < 127 ? String.fromCharCode(rb) : ".");
    }
    const s = await uiDialog({
      title: "编辑一行",
      message: "行偏移 0x" + rowOff.toString(16).padStart(8, "0").toUpperCase() + "，共 " + rowLen + " 字节；原 ASCII：" + ascii.join("") + "。输入两位十六进制（空格分隔，可只改前几字节）：",
      input: true, value: cur.join(" "), width: 560, cancel: true,
    });
    if (!s) return;
    const toks = s.trim().split(/[\s,]+/).filter(Boolean);
    if (!toks.length) return tpErr(err(), "未输入任何字节");
    if (toks.length > rowLen) return tpErr(err(), "本行只有 " + rowLen + " 字节，最多输入 " + rowLen + " 组");
    for (const t of toks) {
      const v = parseInt(t, 16);
      if (isNaN(v) || v < 0 || v > 255) return tpErr(err(), "非法字节: " + t + "（请输入两位十六进制，如 4F）");
    }
    toks.forEach((t, i) => { tpHex.dirty[row + i] = parseInt(t, 16); });
    renderHex();
    tpErr(err(), "已标记行 0x" + rowOff.toString(16).padStart(8, "0").toUpperCase() + " 的 " + toks.length + " 字节待保存，点“保存修改”写回");
  };
};
function renderHex() {
  const view = $("hex-view");
  if (!view) return;
  const bytes = tpHex.bytes;
  let rows = "";
  for (let row = 0; row < bytes.length; row += 16) {
    const off = (tpHex.offset + row).toString(16).padStart(8, "0");
    let hex = "", ascii = "";
    for (let i = 0; i < 16; i++) {
      const idx = row + i;
      if (idx < bytes.length) {
        const b = bytes[idx];
        hex += '<span class="tp-hex-b' + (tpHex.dirty[idx] !== undefined ? ' dirty' : '') + '" data-i="' + idx + '">' + b.toString(16).padStart(2, "0").toUpperCase() + '</span>';
        ascii += '<span class="tp-hex-a' + (tpHex.dirty[idx] !== undefined ? ' dirty' : '') + '" data-i="' + idx + '">' + (b >= 32 && b < 127 ? String.fromCharCode(b) : '.') + '</span>';
      } else { hex += '<span class="tp-hex-b">  </span>'; ascii += '<span class="tp-hex-a"> </span>'; }
      if (i === 7) { hex += '  '; }
    }
    rows += '<div class="tp-hex-row' + (tpHex.selIdx === row ? ' selected' : '') + '"><span class="tp-hex-off" data-row="' + row + '">' + off + '</span><span class="tp-hex-bytes">' + hex + '</span><span class="tp-hex-ascii">' + ascii + '</span></div>';
  }
  view.innerHTML = rows || '<div class="tp-hint">加载文件后显示十六进制内容</div>';
  view.querySelectorAll(".tp-hex-b, .tp-hex-a").forEach((el) => {
    el.onclick = () => {
      const i = Number(el.dataset.i);
      const cur = tpHex.dirty[i] !== undefined ? tpHex.dirty[i] : tpHex.bytes[i];
      const v = window.prompt("修改字节 (两位十六进制)", cur.toString(16).padStart(2, "0").toUpperCase());
      if (v == null) return;
      const n = parseInt(v.trim(), 16);
      if (isNaN(n) || n < 0 || n > 255) { alert("请输入 00-FF 之间的十六进制值"); return; }
      tpHex.dirty[i] = n;
      renderHex();
    };
  });
  // 点击行首偏移：选中整行（配合“编辑一行…”）
  view.querySelectorAll(".tp-hex-off").forEach((el) => {
    el.onclick = () => { tpHex.selIdx = Number(el.dataset.row); renderHex(); };
  });
}

// 标签切换：data-tabs 容器内 button[data-tab] ↔ 同容器或 body 下 [data-pane]
function bindTpTabs(root) {
  root.querySelectorAll(".tp-tabs").forEach((tabs) => {
    const buttons = tabs.querySelectorAll(":scope > .tp-tab");
    buttons.forEach((b) => {
      b.onclick = () => {
        buttons.forEach((x) => x.classList.toggle("active", x === b));
        const scope = tabs.parentElement;
        scope.querySelectorAll(":scope > .tp-pane").forEach((pane) => {
          pane.hidden = pane.dataset.pane !== b.dataset.tab;
        });
      };
    });
  });
}
// ---------- 二维码 / 条形码生成 ----------
window.openQrTool = function () {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
  if (!reopenTool("qr", "二维码 / 条形码生成")) return;
  const html = `
    <div class="tp-row"><label>类型</label><div class="tp-cell">
      <select id="qr-kind" class="tp-sel">
        <option value="qr">二维码 QR Code</option>
        <option value="code128">条码 Code128</option>
        <option value="code39">条码 Code39</option>
        <option value="code93">条码 Code93</option>
        <option value="ean13">条码 EAN-13</option>
        <option value="ean8">条码 EAN-8</option>
        <option value="upca">条码 UPC-A</option>
        <option value="code11">条码 Code11</option>
        <option value="codabar">条码 Codabar</option>
        <option value="itf">条码 ITF (交叉25)</option>
      </select>
    </div></div>
    <div class="tp-row"><label>内容</label><textarea id="qr-text" class="tp-area" rows="4" placeholder="输入要编码的内容（支持长文本）"></textarea></div>
    <div class="tp-row" data-qr="qr"><label>纠错级别 / 尺寸</label><div class="tp-cell">
      <select id="qr-ecc" class="tp-sel"><option value="1">中等 M（默认）</option><option value="0">低 L</option><option value="3">较高 Q</option><option value="2">最高 H</option></select>
      <input type="number" id="qr-scale" value="6" min="1" max="20" title="模块像素" />
    </div></div>
    <div class="tp-row" data-qr="bar" hidden><label>条码尺寸</label><div class="tp-cell">
      <input type="number" id="bar-scale" value="2" min="1" max="10" title="模块宽度" />
      <input type="number" id="bar-height" value="80" min="20" max="500" title="高度" />
    </div></div>
    <div class="tp-actions"><button type="button" id="qr-gen" class="btn primary">生成</button>
      <button type="button" id="qr-save" class="btn">保存 SVG…</button>
      <button type="button" id="qr-png" class="btn">保存 PNG（仅二维码）…</button></div>
    <div id="qr-preview" class="tp-qr-preview"></div>
    <div class="tp-err" hidden></div>`;
  uiDialog({ title: "二维码 / 条形码生成", html, okText: "关闭", fluid: true, sticky: "qr" });
  const body = $("modal-body"), err = () => body.querySelector(".tp-err");
  const isQr = () => $("qr-kind").value === "qr";
  $("qr-kind").onchange = () => {
    body.querySelector('[data-qr="qr"]').hidden = !isQr();
    body.querySelector('[data-qr="bar"]').hidden = isQr();
  };
  let currentSvg = "";
  $("qr-gen").onclick = async () => {
    const text = $("qr-text").value.trim();
    if (!text) return tpErr(err(), "请输入要编码的内容");
    let svg;
    if (isQr()) {
      svg = await invoke("net_qrcode_svg", { text, ecc: Number($("qr-ecc").value), scale: Number($("qr-scale").value), margin: 4 }).catch((e) => { tpErr(err(), String(e)); return null; });
    } else {
      svg = await invoke("net_barcode_svg", { kind: $("qr-kind").value, text, scale: Number($("bar-scale").value), height: Number($("bar-height").value) }).catch((e) => { tpErr(err(), String(e)); return null; });
    }
    if (svg) { currentSvg = svg; $("qr-preview").innerHTML = svg; tpErr(err(), ""); }
  };
  $("qr-save").onclick = async () => {
    if (!currentSvg) return tpErr(err(), "请先生成");
    const path = await invoke("pick_save_path", { defaultName: isQr() ? "qrcode.svg" : "barcode.svg", title: "保存 SVG" }).catch(() => "");
    if (path) await invoke("save_text_file", { path, content: currentSvg }).catch((e) => tpErr(err(), String(e)));
  };
  $("qr-png").onclick = async () => {
    if (!currentSvg || !isQr()) return tpErr(err(), "请先生成二维码");
    const path = await invoke("pick_save_path", { defaultName: "qrcode.png", title: "保存 PNG" }).catch(() => "");
    if (!path) return;
    const bytes = await invoke("net_qrcode_png", { text: $("qr-text").value.trim(), ecc: Number($("qr-ecc").value), scale: Number($("qr-scale").value) }).catch((e) => { tpErr(err(), String(e)); return null; });
    if (bytes) {
      const arr = new Uint8Array(bytes);
      const blob = new Blob([arr], { type: "image/png" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a"); a.href = url; a.download = path.split(/[\\/]/).pop(); a.click();
      URL.revokeObjectURL(url);
    }
  };
};
// ---------- IP 地址查询 ----------
window.openIpTool = function () {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
  if (!reopenTool("ip", "IP 地址查询")) return;
  const html = `
    <div class="tp-row"><label>IP 地址</label><div class="tp-cell"><input type="text" id="ip-input" placeholder="如 58.30.0.0（留空则查询本机公网 IP）" /><button type="button" id="ip-run" class="btn primary">查询</button></div></div>
    <div class="tp-hint">数据来源：第三方服务 ip9.com.cn（后端直接请求，需联网）</div>
    <div id="ip-result" class="tp-status" hidden></div>
    <div class="tp-row"><label>原始响应</label><textarea id="ip-raw" class="tp-area tp-mono" readonly></textarea></div>
    <div class="tp-err" hidden></div>`;
  uiDialog({ title: "IP 地址查询", html, okText: "关闭", fluid: true, sticky: "ip" });
  const body = $("modal-body"), err = () => body.querySelector(".tp-err");
  $("ip-run").onclick = async () => {
    const st = $("ip-result"); st.hidden = true;
    const r = await invoke("net_ip_query", { ip: $("ip-input").value.trim() }).catch((e) => { tpErr(err(), String(e)); return null; });
    if (!r) return;
    $("ip-raw").value = r.raw || r.message;
    st.hidden = false; st.className = "tp-status " + (r.ok ? "ok" : "bad");
    st.textContent = r.ok ? "查询成功" : r.message;
    tpErr(err(), "");
  };
};

// ---------- 域名解析 ----------
window.openDnsTool = function () {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
  if (!reopenTool("dns", "域名解析")) return;
  const html = `
    <div class="tp-row"><label>域名</label><div class="tp-cell"><input type="text" id="dns-input" placeholder="如 www.baidu.com" /><button type="button" id="dns-run" class="btn primary">解析</button></div></div>
    <div class="tp-row"><label>类型</label><div class="tp-cell">
      <label class="tp-opt"><input type="radio" name="dns-family" value="all" checked /> 全部</label>
      <label class="tp-opt"><input type="radio" name="dns-family" value="v4" /> IPv4 (A)</label>
      <label class="tp-opt"><input type="radio" name="dns-family" value="v6" /> IPv6 (AAAA)</label>
    </div></div>
    <div id="dns-result" class="tp-status" hidden></div>
    <div id="dns-list" class="tp-dns-list"></div>
    <div class="tp-err" hidden></div>`;
  uiDialog({ title: "域名解析", html, okText: "关闭", fluid: true, sticky: "dns" });
  const body = $("modal-body"), err = () => body.querySelector(".tp-err");
  $("dns-run").onclick = async () => {
    const domain = $("dns-input").value.trim();
    if (!domain) return tpErr(err(), "请输入域名");
    const family = body.querySelector('input[name="dns-family"]:checked').value;
    const r = await invoke("net_dns_resolve", { domain, family }).catch((e) => { tpErr(err(), String(e)); return null; });
    if (!r) return;
    const st = $("dns-result"); st.hidden = false;
    st.className = "tp-status " + (r.length ? "ok" : "bad");
    st.textContent = r.length ? "解析到 " + r.length + " 条记录" : "未解析到记录";
    $("dns-list").innerHTML = r.map((x) => '<div class="tp-dns-row"><span class="tp-tag">' + x.kind + '</span><code>' + esc(x.ip) + '</code></div>').join("");
    tpErr(err(), "");
  };
};

// ================================================================ 协议调试（Modbus / CRC）
// Modbus 协议栈在后端手写实现（tools/modbus.rs），本文件只做表单与展示。

const tpMbState = { rtu: "master", tcp: "master" };   // 各弹窗当前所在页签（重开弹窗时恢复日志订阅）
const MB_EXC = { 1: "非法功能", 2: "非法数据地址", 3: "非法数据值", 4: "从站设备故障", 5: "确认(处理中)", 6: "从站设备忙", 8: "存储奇偶校验错", 10: "网关不可用", 11: "网关目标无响应" };

function tpMbParseVals(text) {
  const toks = text.trim().split(/[\s,;]+/).filter(Boolean);
  if (!toks.length) return null;
  const vals = [];
  for (const t of toks) {
    const v = /^0x/i.test(t) ? parseInt(t.slice(2), 16) : parseInt(t, 10);
    if (isNaN(v) || v < 0 || v > 0xFFFF) return null;
    vals.push(v);
  }
  return vals;
}

// 主站请求表单公共行（从站地址 / 功能码 / 地址 / 数量 / 写入值）
function tpMbReqRows(pfx) {
  return `
    <div class="tp-row"><label>从站地址</label><input type="number" id="${pfx}-slave" min="0" max="255" value="1" /></div>
    <div class="tp-row"><label>功能码</label><div class="tp-cell"><select id="${pfx}-func" class="tp-sel">
      <option value="1">01 读线圈</option>
      <option value="2">02 读离散输入</option>
      <option value="3" selected>03 读保持寄存器</option>
      <option value="4">04 读输入寄存器</option>
      <option value="5">05 写单线圈</option>
      <option value="6">06 写单寄存器</option>
      <option value="15">0F 写多线圈</option>
      <option value="16">10 写多寄存器</option>
    </select></div></div>
    <div class="tp-row"><label>起始地址</label><input type="number" id="${pfx}-addr" min="0" max="65535" value="0" /></div>
    <div class="tp-row"><label>数量</label><input type="number" id="${pfx}-qty" min="1" max="125" value="10" /></div>
    <div class="tp-row" data-vw="${pfx}" hidden><label>写入值</label><input type="text" id="${pfx}-vals" placeholder="逗号/空格分隔，如 1,0,1 或 100 0x10" /></div>`;
}

// 写操作时显示"写入值"行并禁用数量（写多帧的数量 = 值个数，后端自动推导）
function tpMbBindReqRows(pfx) {
  const f = $(pfx + "-func");
  const sync = () => {
    const w = [5, 6, 15, 16].includes(Number(f.value));
    const row = $("modal-body").querySelector('[data-vw="' + pfx + '"]');
    if (row) row.hidden = !w;
    const q = $(pfx + "-qty");
    if (q) { q.disabled = w; if (w) q.value = 1; }
  };
  f.onchange = sync;
  sync();
}

function tpMbRespText(r) {
  let s = "帧: " + r.raw;
  if (r.error) s += "\r\n失败: " + r.error;
  else if (r.exception != null) s += "\r\n异常响应: 0x" + r.exception.toString(16).padStart(2, "0").toUpperCase() + (MB_EXC[r.exception] ? "（" + MB_EXC[r.exception] + "）" : "");
  else s += "\r\n成功" + (r.values.length ? "，数据 " + r.values.join(", ") : "（写确认）");
  return s;
}

// 弹窗页签切换：切到模拟器页签时订阅该工具的 tool-data 日志
function tpMbBindTabs(key, slaveKind) {
  const body = $("modal-body");
  const tabs = body.querySelector(".tp-tabs");
  const buttons = tabs.querySelectorAll(":scope > .tp-tab");
  buttons.forEach((b) => {
    b.onclick = () => {
      buttons.forEach((x) => x.classList.toggle("active", x === b));
      body.querySelectorAll(":scope > .tp-pane").forEach((p) => { p.hidden = p.dataset.pane !== b.dataset.tab; });
      tpMbState[key] = b.dataset.tab;
      curToolKind = b.dataset.tab === "master" ? null : slaveKind;
    };
  });
}

// 模拟器寄存器在线编辑区（读取范围 / 改写单点）
function tpMbRegEditor(pfx) {
  return `
    <div class="tp-row"><label>模拟数据</label><div class="tp-cell">
      <select id="${pfx}-area" class="tp-sel"><option value="reg">保持寄存器 (03/04/06/10)</option><option value="coil">线圈 (01/05/0F)</option></select>
      <input type="number" id="${pfx}-addr" min="0" max="65535" value="0" title="起始地址" />
      <input type="number" id="${pfx}-count" min="1" max="100" value="10" title="数量" />
      <button type="button" id="${pfx}-rbtn" class="btn">读取</button>
    </div></div>
    <div class="tp-row"><label>改写</label><div class="tp-cell">
      <input type="number" id="${pfx}-waddr" min="0" max="65535" value="0" title="地址" />
      <input type="number" id="${pfx}-wval" min="0" max="65535" value="0" title="值（线圈 0/1）" />
      <button type="button" id="${pfx}-wbtn" class="btn">写入</button>
    </div></div>
    <div class="tp-row"><label>当前值</label><textarea id="${pfx}-out" class="tp-area tp-mono" readonly></textarea></div>`;
}

function tpMbBindRegEditor(pfx, kind, err) {
  $(pfx + "-rbtn").onclick = async () => {
    const r = await invoke("modbus_reg_get", {
      kind, area: $(pfx + "-area").value,
      index: Number($(pfx + "-addr").value) || 0,
      count: Math.min(100, Number($(pfx + "-count").value) || 10),
    }).catch((e) => { tpErr(err, String(e)); return null; });
    if (r) {
      const base = Number($(pfx + "-addr").value) || 0;
      $(pfx + "-out").value = r.map((v, i) => (base + i) + " = " + v).join("\r\n");
    }
  };
  $(pfx + "-wbtn").onclick = async () => {
    await invoke("modbus_reg_set", {
      kind, area: $(pfx + "-area").value,
      index: Number($(pfx + "-waddr").value) || 0,
      value: Number($(pfx + "-wval").value) || 0,
    }).then(() => { $(pfx + "-rbtn").click(); })
      .catch((e) => tpErr(err, String(e)));
  };
}

// ---------- Modbus RTU 调试（主站请求 / 从站模拟） ----------
window.openModbusRtuTool = function () {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
  const kind = "modbus-rtu-slave";
  if (!reopenTool("modbus-rtu", "Modbus RTU 调试", () => {
    curToolKind = tpMbState.rtu === "master" ? null : kind;
    refreshToolStatus().then(() => renderToolStatus(kind)).catch(() => {});
    toolLogRender(kind);
  })) return;
  tpMbState.rtu = "master";
  const cfg = loadToolCfg(kind);
  const html = `
    <div class="tp-tabs">
      <button type="button" class="tp-tab active" data-tab="master">主站（发起请求）</button>
      <button type="button" class="tp-tab" data-tab="slave">从站模拟</button>
    </div>
    <div class="tp-pane" data-pane="master">
      <div class="tp-row"><label>串口 / 波特率</label><div class="tp-cell"><select id="mr-com" class="tp-sel"></select><input type="number" id="mr-baud" min="1200" max="12000000" value="9600" /></div></div>
      ${tpMbReqRows("mr")}
      <div class="tp-actions"><button type="button" id="mr-send" class="btn primary">发送请求</button></div>
      <div class="tp-row"><label>响应</label><textarea id="mr-out" class="tp-area tp-mono" readonly placeholder="发送后显示应答帧与解析结果"></textarea></div>
      <div class="tp-hint">读操作填数量；写操作填写入值（05 填 0 或 1，06/10 填数值，0F 填 0/1 序列）。8N1 数据位/校验/停止位按 RTU 标准。</div>
    </div>
    <div class="tp-pane" data-pane="slave" hidden>
      <div id="tool-status"></div>
      <div class="tp-row"><label>串口 / 波特率</label><div class="tp-cell"><select id="tool-com" class="tp-sel"></select><input type="number" id="tool-baud" min="1200" max="12000000" value="${cfg.baud || 9600}" /></div></div>
      <div class="tp-row"><label>从站地址</label><div class="tp-cell"><input type="number" id="tool-slave" min="0" max="247" value="${cfg.slave || 1}" /><span class="tp-hint">对任意地址均应答（调试用）</span></div></div>
      <div class="tp-row"><label>寄存器初值</label><input type="text" id="tool-regs" value="${esc(cfg.regs || "")}" placeholder="r0=100,c1=1,3=7（可留空全 0）" /></div>
      <div class="tp-actions"><button type="button" id="tool-act" class="tool-act">启动从站</button></div>
      <div class="tool-log" id="tool-log"></div>
      ${tpMbRegEditor("mrs")}
      <div class="tool-err" id="tool-err" hidden></div>
    </div>
    <div class="tp-err" hidden></div>`;
  uiDialog({ title: "Modbus RTU 调试", html, okText: "关闭", fluid: true, sticky: "modbus-rtu" }).then(() => { curToolKind = null; });
  const body = $("modal-body"), err = () => body.querySelector(".tp-err");
  fillToolCom($("mr-com"), "");
  fillToolCom($("tool-com"), cfg.serialPort);
  tpMbBindReqRows("mr");
  tpMbBindTabs("rtu", kind);
  tpMbBindRegEditor("mrs", kind, err());
  $("mr-send").onclick = async () => {
    const func = Number($("mr-func").value);
    let vals = [];
    if ([5, 6, 15, 16].includes(func)) {
      vals = tpMbParseVals($("mr-vals").value);
      if (!vals) return tpErr(err(), "请输入有效的写入值");
    }
    const r = await invoke("modbus_rtu_request", {
      port: $("mr-com").value, baud: Number($("mr-baud").value) || 9600,
      slave: Number($("mr-slave").value) || 1, func,
      addr: Number($("mr-addr").value) || 0,
      qty: Number($("mr-qty").value) || 1, values: vals,
    }).catch((e) => { tpErr(err(), String(e)); return null; });
    if (r) { $("mr-out").value = tpMbRespText(r); tpErr(err(), ""); }
  };
  $("tool-act").onclick = () => toolToggle(kind);
  refreshToolStatus().then(() => renderToolStatus(kind)).catch(() => {});
};

// ---------- Modbus TCP 调试（客户端请求 / 服务器模拟） ----------
window.openModbusTcpTool = function () {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
  const kind = "modbus-tcp-server";
  if (!reopenTool("modbus-tcp", "Modbus TCP 调试", () => {
    curToolKind = tpMbState.tcp === "master" ? null : kind;
    refreshToolStatus().then(() => renderToolStatus(kind)).catch(() => {});
    toolLogRender(kind);
  })) return;
  tpMbState.tcp = "master";
  const cfg = loadToolCfg(kind);
  const html = `
    <div class="tp-tabs">
      <button type="button" class="tp-tab active" data-tab="master">客户端（发起请求）</button>
      <button type="button" class="tp-tab" data-tab="slave">服务器模拟</button>
    </div>
    <div class="tp-pane" data-pane="master">
      <div class="tp-row"><label>服务器地址</label><div class="tp-cell"><input type="text" id="mt-host" value="127.0.0.1" placeholder="IP 或域名" /><input type="number" id="mt-port" min="1" max="65535" value="502" /></div></div>
      ${tpMbReqRows("mt")}
      <div class="tp-actions"><button type="button" id="mt-send" class="btn primary">发送请求</button></div>
      <div class="tp-row"><label>响应</label><textarea id="mt-out" class="tp-area tp-mono" readonly placeholder="发送后显示应答帧与解析结果"></textarea></div>
      <div class="tp-hint">每次请求独立建连（事务号自动生成）；从站地址栏在此为 MBAP 的 Unit ID。</div>
    </div>
    <div class="tp-pane" data-pane="slave" hidden>
      <div id="tool-status"></div>
      <div class="dlg-tool-grid">
        <label for="tool-bind">监听地址</label>
        <select id="tool-bind"></select>
        <label for="tool-port">端口</label>
        <input type="number" id="tool-port" min="1" max="65535" value="${cfg.port || 502}" />
        <label for="tool-slave">Unit ID</label>
        <input type="number" id="tool-slave" min="0" max="255" value="${cfg.slave || 1}" />
        <label for="tool-regs">寄存器初值</label>
        <input type="text" id="tool-regs" value="${esc(cfg.regs || "")}" placeholder="r0=100,c1=1,3=7（可留空全 0）" />
      </div>
      <div class="tp-actions"><button type="button" id="tool-act" class="tool-act">启动服务器</button></div>
      <div class="tool-log" id="tool-log"></div>
      ${tpMbRegEditor("mts")}
      <div class="tool-err" id="tool-err" hidden></div>
    </div>
    <div class="tp-err" hidden></div>`;
  uiDialog({ title: "Modbus TCP 调试", html, okText: "关闭", fluid: true, sticky: "modbus-tcp" }).then(() => { curToolKind = null; });
  const body = $("modal-body"), err = () => body.querySelector(".tp-err");
  fillToolBind($("tool-bind"), cfg.bind);
  tpMbBindReqRows("mt");
  tpMbBindTabs("tcp", kind);
  tpMbBindRegEditor("mts", kind, err());
  $("mt-send").onclick = async () => {
    const func = Number($("mt-func").value);
    let vals = [];
    if ([5, 6, 15, 16].includes(func)) {
      vals = tpMbParseVals($("mt-vals").value);
      if (!vals) return tpErr(err(), "请输入有效的写入值");
    }
    const host = $("mt-host").value.trim();
    if (!host) return tpErr(err(), "请输入服务器地址");
    const r = await invoke("modbus_tcp_request", {
      host, port: Number($("mt-port").value) || 502,
      unit: Number($("mt-slave").value) || 1, func,
      addr: Number($("mt-addr").value) || 0,
      qty: Number($("mt-qty").value) || 1, values: vals,
    }).catch((e) => { tpErr(err(), String(e)); return null; });
    if (r) { $("mt-out").value = tpMbRespText(r); tpErr(err(), ""); }
  };
  $("tool-act").onclick = () => toolToggle(kind);
  refreshToolStatus().then(() => renderToolStatus(kind)).catch(() => {});
};

// ---------- CRC / 校验计算 ----------
window.openCrcTool = function () {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
  if (!reopenTool("crc", "CRC / 校验计算")) return;
  const html = `
    <div class="tp-row"><label>HEX 数据</label><textarea id="crc-text" class="tp-area tp-mono" placeholder="如 01 03 00 00 00 0A（自动忽略空格与逗号）"></textarea></div>
    <div class="tp-actions"><button type="button" id="crc-run" class="btn primary">计算</button>
      <button type="button" class="tp-copy btn" data-target="crc-modbus">复制 Modbus CRC</button></div>
    <div class="tp-row"><label>CRC16/Modbus</label><input type="text" id="crc-modbus" readonly /></div>
    <div class="tp-row"><label>CRC16/CCITT-FALSE</label><input type="text" id="crc-ccitt" readonly /></div>
    <div class="tp-row"><label>CRC16/XMODEM</label><input type="text" id="crc-xmodem" readonly /></div>
    <div class="tp-row"><label>CRC32</label><input type="text" id="crc-c32" readonly /></div>
    <div class="tp-row"><label>SUM8（累加）</label><input type="text" id="crc-sum" readonly /></div>
    <div class="tp-row"><label>XOR8（异或）</label><input type="text" id="crc-xor" readonly /></div>
    <div class="tp-hint">CRC16/Modbus 为 RTU 帧 CRC（低字节在前发送）；用于手工拼帧校验或解析设备报文。</div>
    <div class="tp-err" hidden></div>`;
  uiDialog({ title: "CRC / 校验计算", html, okText: "关闭", fluid: true, sticky: "crc" });
  const body = $("modal-body"), err = () => body.querySelector(".tp-err");
  body.querySelectorAll(".tp-copy").forEach((b) => {
    b.onclick = async () => { await invoke("clipboard_write", { text: $(b.dataset.target).value }).catch(() => {}); };
  });
  $("crc-run").onclick = async () => {
    const r = await invoke("crc_calc", { hexText: $("crc-text").value }).catch((e) => { tpErr(err, String(e)); return null; });
    if (r) {
      $("crc-modbus").value = r[0].value; $("crc-ccitt").value = r[1].value;
      $("crc-xmodem").value = r[2].value; $("crc-c32").value = r[3].value;
      $("crc-sum").value = r[4].value; $("crc-xor").value = r[5].value;
      tpErr(err, "");
    }
  };
};


// ---------- 浮点数 ↔ 十六进制（IEEE 754，纯前端 DataView 实现） ----------
function tpFmtFloat(v, bits) {
  if (Number.isNaN(v)) return "NaN";
  if (v === Infinity) return "+Infinity";
  if (v === -Infinity) return "-Infinity";
  if (Object.is(v, -0)) return "-0";
  if (Number.isInteger(v) && Math.abs(v) < 1e21) return String(v);
  // float32 用 9 位有效数字还原最短十进制，避免 0.1 显示成 0.10000000149
  return bits === 32 ? String(Number(v.toPrecision(9))) : String(v);
}
function tpParseHexBits(text, maxDigits) {
  const t = String(text || "").trim().replace(/^0x/i, "").replace(/[\s_]/g, "");
  if (!t || !/^[0-9a-f]+$/i.test(t) || t.length > maxDigits) return null;
  return t.padStart(maxDigits, "0");
}
function tpBytesHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
function tpBitsOf(bytes) {
  return Array.from(bytes, (b) => b.toString(2).padStart(8, "0")).join("");
}
function tpRenderBits(bits, expLen) {
  return '<span class="tp-bit-sign">' + bits.slice(0, 1) + '</span>' +
         '<span class="tp-bit-exp">' + bits.slice(1, 1 + expLen) + '</span>' +
         '<span class="tp-bit-mant">' + bits.slice(1 + expLen) + '</span>';
}
function tpFloatSection(pfx, title, totalBits, expLen) {
  const hexLen = totalBits / 4;
  const isF32 = totalBits === 32;
  return `
    <div class="tp-float-sec">
      <h3>${title}</h3>
      <div class="tp-row"><label>${title}十进制输入:</label><div class="tp-cell">
        <input type="text" id="${pfx}-dec" value="0.0" placeholder="如 3.1415926 / 1e-5 / -0 / Infinity" />
      </div></div>
      <div class="tp-row"><label>或,十六进制输入:</label><div class="tp-cell">
        <input type="text" id="${pfx}-hex" value="${"0".repeat(hexLen)}" maxlength="${hexLen}" class="tp-mono" placeholder="IEEE 754 大端 ${hexLen} 位十六进制" />
        <button type="button" class="btn tp-copy" data-target="${pfx}-hex">复制 HEX</button>
      </div></div>
      <div class="tp-float-box"><span>浮点表示法:</span><b id="${pfx}-val">0</b></div>
      <div class="tp-row"><label>二进制表示形式:</label><div class="tp-cell">
        <div class="tp-bits" id="${pfx}-bits"></div>
      </div></div>
      <div class="tp-float-meta" id="${pfx}-meta"></div>
      <div class="tp-hint">
        <span class="tp-bit-sign hint-swatch"></span>符号 1 位 ·
        <span class="tp-bit-exp hint-swatch"></span>指数 ${expLen} 位 ·
        <span class="tp-bit-mant hint-swatch"></span>尾数 ${isF32 ? 23 : 52} 位（共 ${totalBits} 位，大端序）
      </div>
    </div>`;
}

window.openFloatHexTool = function () {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
  if (!reopenTool("floathex", "浮点数 ↔ 十六进制")) return;
  const html = tpFloatSection("f32", "Float 单精度 (float32)", 32, 8) +
               tpFloatSection("f64", "Double 双精度 (float64)", 64, 11) +
               '<div class="tp-err" hidden></div>';
  uiDialog({ title: "浮点数 ↔ 十六进制", html, okText: "关闭", fluid: true, sticky: "floathex" });
  const body = $("modal-body"), err = () => body.querySelector(".tp-err");

  body.querySelectorAll(".tp-copy").forEach((b) => {
    b.onclick = async () => { await clipWrite($(b.dataset.target).value).catch(() => {}); };
  });

  function setup(pfx, totalBits, expLen) {
    const byteCount = totalBits / 8;
    const isF32 = totalBits === 32;
    const write = isF32 ? (dv, v) => dv.setFloat32(0, v, false) : (dv, v) => dv.setFloat64(0, v, false);
    const read = isF32 ? (dv) => dv.getFloat32(0, false) : (dv) => dv.getFloat64(0, false);
    const bias = (1 << (expLen - 1)) - 1;
    const expMax = (1 << expLen) - 1;
    const manLen = totalBits - 1 - expLen;

    function show(v, bytes) {
      const text = tpFmtFloat(v, totalBits);
      const bits = tpBitsOf(bytes);
      $(pfx + "-hex").value = tpBytesHex(bytes);
      $(pfx + "-val").textContent = text;
      $(pfx + "-bits").innerHTML = tpRenderBits(bits, expLen);
      const s = bits[0];
      const er = parseInt(bits.slice(1, 1 + expLen), 2);
      const mant = bits.slice(1 + expLen);
      const mHex = BigInt("0b" + mant).toString(16).toUpperCase().padStart(Math.ceil(manLen / 4), "0");
      const eDesc = er === 0 ? "非规格化" : er === expMax ? "特殊值(Inf/NaN)" : String(er - bias);
      $(pfx + "-meta").textContent = `符号 ${s}（${s === "1" ? "负" : "正"}） · 指数原值 ${er}（实际 ${eDesc}） · 尾数 0x${mHex}`;
      tpErr(err(), "");
    }

    $(pfx + "-dec").addEventListener("input", (ev) => {
      const raw = ev.target.value.trim();
      if (!raw) { tpErr(err(), ""); return; }
      let v;
      if (/^nan$/i.test(raw)) v = NaN;
      else if (/^[+-]?inf(inity)?$/i.test(raw)) v = raw[0] === "-" ? -Infinity : Infinity;
      else {
        v = Number(raw);
        if (!Number.isFinite(v)) { tpErr(err(), `${titleOf(pfx)}十进制输入无效`); return; }
      }
      const buf = new ArrayBuffer(byteCount);
      write(new DataView(buf), v);
      show(v, new Uint8Array(buf));
    });

    $(pfx + "-hex").addEventListener("input", (ev) => {
      const h = tpParseHexBits(ev.target.value, totalBits / 4);
      if (!h) { tpErr(err(), `${titleOf(pfx)}十六进制输入无效（最多 ${totalBits / 4} 位 0-9A-F）`); return; }
      const bytes = new Uint8Array(byteCount);
      for (let i = 0; i < byteCount; i++) bytes[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
      const dv = new DataView(bytes.buffer);
      show(read(dv), bytes);
    });

    // 初始化为 0.0
    $(pfx + "-dec").dispatchEvent(new Event("input"));
  }
  function titleOf(pfx) { return pfx === "f32" ? "Float32" : "Float64"; }

  setup("f32", 32, 8);
  setup("f64", 64, 11);
};

// ---------- 时间戳转换（纯前端，Intl 时区，含夏令时） ----------
// 时区偏移计算：把"某 UTC 时刻在该时区的本地字段"当作 UTC 反推偏移；日期→时间戳用
// 两次迭代修正（guess → 偏移 → 再修正），覆盖夏令时切换时刻。
function tsZoneOffsetMin(ms, tz) {
  try {
    const dtf = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    const p = {};
    for (const x of dtf.formatToParts(new Date(ms))) p[x.type] = +x.value;
    const localAsUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
    return (localAsUTC - Math.floor(ms / 1000) * 1000) / 60000;
  } catch { return 0; }
}
function tsFormatInZone(ms, tz) {
  try {
    const dtf = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    const p = {};
    for (const x of dtf.formatToParts(new Date(ms))) p[x.type] = x.value;
    const hh = String(+p.hour % 24).padStart(2, "0");
    return `${p.year}-${p.month}-${p.day} ${hh}:${p.minute}:${p.second}`;
  } catch { return null; }
}
function tsStampToDate(text, unit, tz) {
  const n = Number(String(text || "").trim());
  if (!Number.isFinite(n)) return null;
  const ms = unit === "s" ? n * 1000 : n;
  if (Math.abs(ms) > 8.64e15) return null;
  return tsFormatInZone(ms, tz);
}
function tsDateToStamp(text, unit, tz) {
  const m = String(text || "").trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3], h = +(m[4] || 0), mi = +(m[5] || 0), se = +(m[6] || 0);
  const guess = Date.UTC(y, mo - 1, d, h, mi, se);
  const t1 = guess - tsZoneOffsetMin(guess, tz) * 60000;
  const t2 = guess - tsZoneOffsetMin(t1, tz) * 60000;   // 二次修正夏令时
  return unit === "s" ? Math.floor(t2 / 1000) : t2;
}
const TS_ZONES = [
  ["Asia/Shanghai", "Asia/Shanghai (UTC+8)"],
  ["UTC", "UTC"],
  ["Asia/Tokyo", "Asia/Tokyo (UTC+9)"],
  ["Asia/Seoul", "Asia/Seoul (UTC+9)"],
  ["Asia/Singapore", "Asia/Singapore (UTC+8)"],
  ["Asia/Dubai", "Asia/Dubai (UTC+4)"],
  ["Europe/London", "Europe/London"],
  ["Europe/Berlin", "Europe/Berlin"],
  ["America/New_York", "America/New_York"],
  ["America/Los_Angeles", "America/Los_Angeles"],
  ["Australia/Sydney", "Australia/Sydney"],
];
function tsZoneOptions(sel) {
  return TS_ZONES.map(([v, l]) => `<option value="${v}"${v === sel ? " selected" : ""}>${l}</option>`).join("");
}

let tsClockTimer = null, tsClockPaused = false, tsClockUnit = "s";
window.openTimestampTool = function () {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
  if (!reopenTool("timestamp", "时间戳转换", refreshTsClock)) return;
  const html = `
    <div class="ts-clock">
      <div>
        <div class="ts-clock-label">当前时间戳</div>
        <div class="ts-clock-val"><span id="tsc-num">—</span><span class="ts-tag" id="tsc-unit">秒</span></div>
      </div>
      <div class="ts-clock-btns">
        <button type="button" class="btn" id="tsc-switch">🔄 切换单位</button>
        <button type="button" class="btn" id="tsc-copy">📋 复制</button>
        <button type="button" class="btn ts-danger" id="tsc-pause">⏸ 暂停</button>
      </div>
    </div>
    <div class="tp-tabs">
      <button type="button" class="tp-tab active" data-tab="single">单个转换</button>
      <button type="button" class="tp-tab" data-tab="batch">批量转换</button>
    </div>
    <div class="tp-pane" data-pane="single">
      <div class="ts-sec">
        <h3>🕐 时间戳转日期时间</h3>
        <div class="tp-row">
          <label>时间戳</label>
          <div class="tp-cell">
            <input type="text" id="tsa-in" placeholder="如 1797399216" />
            <select id="tsa-unit" class="tp-sel"><option value="s">秒 (s)</option><option value="ms">毫秒 (ms)</option></select>
            <select id="tsa-tz" class="tp-sel">${tsZoneOptions("Asia/Shanghai")}</select>
            <button type="button" class="btn" id="tsa-fill">⚡ 填入当前</button>
            <button type="button" class="btn primary" id="tsa-run">转换</button>
          </div>
        </div>
        <div class="tp-row">
          <label>转换结果</label>
          <div class="tp-cell">
            <input type="text" id="tsa-out" readonly />
            <button type="button" class="btn tp-copy" data-target="tsa-out">📋 复制</button>
          </div>
        </div>
      </div>
      <div class="ts-sec">
        <h3>📅 日期时间转时间戳</h3>
        <div class="tp-row">
          <label>日期时间</label>
          <div class="tp-cell">
            <input type="text" id="tsb-in" placeholder="2026-12-16 13:33:36（也支持仅日期）" />
            <select id="tsb-tz" class="tp-sel">${tsZoneOptions("Asia/Shanghai")}</select>
            <button type="button" class="btn primary" id="tsb-run">转换</button>
          </div>
        </div>
        <div class="tp-row">
          <label>转换结果</label>
          <div class="tp-cell">
            <input type="text" id="tsb-out" readonly />
            <select id="tsb-unit" class="tp-sel"><option value="s">秒 (s)</option><option value="ms">毫秒 (ms)</option></select>
            <button type="button" class="btn tp-copy" data-target="tsb-out">📋 复制</button>
          </div>
        </div>
      </div>
    </div>
    <div class="tp-pane" data-pane="batch" hidden>
      <div class="ts-sec">
        <h3>📋 批量转换（每行一条）</h3>
        <div class="tp-row">
          <label>方向 / 单位 / 时区</label>
          <div class="tp-cell">
            <select id="tsm-dir" class="tp-sel">
              <option value="s2d">时间戳 → 日期时间</option>
              <option value="d2s">日期时间 → 时间戳</option>
            </select>
            <select id="tsm-unit" class="tp-sel"><option value="s">秒 (s)</option><option value="ms">毫秒 (ms)</option></select>
            <select id="tsm-tz" class="tp-sel">${tsZoneOptions("Asia/Shanghai")}</select>
          </div>
        </div>
        <div class="tp-row"><label>输入</label><div class="tp-cell"><textarea id="tsm-in" class="tp-area tp-mono" placeholder="每行一个时间戳或日期时间，空行忽略"></textarea></div></div>
        <div class="tp-row"><label>输出</label><div class="tp-cell"><textarea id="tsm-out" class="tp-area tp-mono" readonly></textarea></div></div>
        <div class="tp-actions">
          <button type="button" class="btn primary" id="tsm-run">批量转换</button>
          <button type="button" class="btn tp-copy" data-target="tsm-out">📋 复制结果</button>
        </div>
      </div>
    </div>
    <div class="tp-hint ts-hint">时区遵循 IANA 规则，自动处理夏令时；「时间戳→日期」与「日期→时间戳」在同一时区下可精确互转。</div>
    <div class="tp-err" hidden></div>`;
  uiDialog({ title: "时间戳转换", html, okText: "关闭", fluid: true, sticky: "timestamp" }).then(() => {
    if (tsClockTimer) { clearInterval(tsClockTimer); tsClockTimer = null; }
  });
  const body = $("modal-body"), err = () => body.querySelector(".tp-err");
  bindTpTabs(body);
  body.querySelectorAll(".tp-copy").forEach((b) => {
    b.onclick = async () => { await invoke("clipboard_write", { text: $(b.dataset.target).value }).catch(() => {}); };
  });
  // 当前时间戳时钟
  function refreshTsClock() {
    if (tsClockPaused) return;
    const el = $("tsc-num");
    if (!el) return;
    const now = Date.now();
    el.textContent = tsClockUnit === "s" ? String(Math.floor(now / 1000)) : String(now);
  }
  $("tsc-switch").onclick = () => {
    tsClockUnit = tsClockUnit === "s" ? "ms" : "s";
    $("tsc-unit").textContent = tsClockUnit === "s" ? "秒" : "毫秒";
    refreshTsClock();
  };
  $("tsc-copy").onclick = async () => { await invoke("clipboard_write", { text: $("tsc-num").textContent }).catch(() => {}); };
  $("tsc-pause").onclick = () => {
    tsClockPaused = !tsClockPaused;
    $("tsc-pause").textContent = tsClockPaused ? "▶ 继续" : "⏸ 暂停";
    $("tsc-pause").classList.toggle("ts-danger", !tsClockPaused);
    refreshTsClock();
  };
  if (tsClockTimer) clearInterval(tsClockTimer);
  tsClockTimer = setInterval(refreshTsClock, 250);
  refreshTsClock();
  // 单个：时间戳 → 日期
  $("tsa-fill").onclick = () => {
    const now = Date.now();
    $("tsa-in").value = tsClockUnit === "s" ? String(Math.floor(now / 1000)) : String(now);
    $("tsa-unit").value = tsClockUnit;
  };
  $("tsa-run").onclick = () => {
    const r = tsStampToDate($("tsa-in").value, $("tsa-unit").value, $("tsa-tz").value);
    if (r === null) { tpErr(err, "时间戳无效（请输入纯数字）"); return; }
    $("tsa-out").value = r; tpErr(err, "");
  };
  // 单个：日期 → 时间戳
  $("tsb-run").onclick = () => {
    const r = tsDateToStamp($("tsb-in").value, $("tsb-unit").value, $("tsb-tz").value);
    if (r === null) { tpErr(err, "日期格式无效（如 2026-12-16 13:33:36）"); return; }
    $("tsb-out").value = String(r); tpErr(err, "");
  };
  // 批量
  $("tsm-run").onclick = () => {
    const dir = $("tsm-dir").value, unit = $("tsm-unit").value, tz = $("tsm-tz").value;
    const lines = $("tsm-in").value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    const out = lines.map((line) => {
      const r = dir === "s2d" ? tsStampToDate(line, unit, tz) : tsDateToStamp(line, unit, tz);
      return r === null ? `${line}  ← 无效` : String(r);
    });
    $("tsm-out").value = out.join("\n");
    tpErr(err, "");
  };
};

// ---------- 程序员计算器（BigInt，支持 64 位） ----------
function pcMask(bits) { return (1n << BigInt(bits)) - 1n; }
function pcSigned(v, bits) {
  const half = 1n << BigInt(bits - 1);
  return v >= half ? v - (1n << BigInt(bits)) : v;
}
// 任意 2~36 进制字符串 → BigInt（手写解析，避免 Number 丢 64 位精度）
function pcParseRadix(s, radix) {
  let t = String(s || "").trim().replace(/[\s_]/g, "").replace(/^0[xob]/i, "");
  if (!t) return null;
  let neg = false;
  if (t[0] === "-") { neg = true; t = t.slice(1); }
  if (!t) return null;
  const chars = "0123456789abcdefghijklmnopqrstuvwxyz";
  let v = 0n;
  const base = BigInt(radix);
  for (const ch of t.toLowerCase()) {
    const d = chars.indexOf(ch);
    if (d < 0 || d >= radix) return null;
    v = v * base + BigInt(d);
  }
  return neg ? -v : v;
}
function pcGroupBin(s) {
  const g = [];
  for (let i = s.length; i > 0; i -= 4) g.unshift(s.slice(Math.max(0, i - 4), i));
  return g.join(" ");
}
function pcApply(a, op, b) {
  switch (op) {
    case "+": return a + b;
    case "-": return a - b;
    case "*": return a * b;
    case "/": return b === 0n ? a : a / b;
    case "&": return a & b;
    case "|": return a | b;
    case "^": return a ^ b;
    case "NAND": return ~(a & b);
    case "NOR": return ~(a | b);
    case "%": return b === 0n ? a : a % b;
    case "<<": return a << (b & 63n);
    case ">>": return a >> (b & 63n);
    default: return b;
  }
}

const PC = { val: 0n, bits: 32, base: 16, acc: null, op: null, fresh: true, input: "", keyBound: false };
const PC_KEY_ROWS = [
  ["AND", "OR", "XOR", "NOT", "LSH", "RSH"],
  ["NAND", "NOR", "MOD", "CE", "C", "⌫"],
  ["A", "B", "7", "8", "9", "÷"],
  ["C", "D", "4", "5", "6", "×"],
  ["E", "F", "1", "2", "3", "−"],
];
const PC_CONV = [
  ["16", "HEX", "十六进制"], ["10", "DEC", "十进制（有符号）"], ["100", "UDEC", "无符号十进制"],
  ["8", "OCT", "八进制"], ["2", "BIN", "二进制"], ["3", "B3", "三进制"],
  ["32", "B32", "三十二进制"], ["36", "B36", "三十六进制"],
];

window.openProgrammerCalcTool = function () {
  document.querySelectorAll(".menu-drop").forEach((d) => (d.hidden = true));
  if (!reopenTool("pcalc", "程序员计算器", pcRenderAll)) return;

  const convHtml = PC_CONV.map(([k, name, sub]) =>
    `<div class="pc-conv-row"><div class="pc-conv-label"><b>${name}</b><span>${sub}</span></div>` +
    `<input type="text" id="pc-f-${k}" class="tp-mono" spellcheck="false" />` +
    `<button type="button" class="btn tp-copy" data-target="pc-f-${k}">复制</button></div>`).join("");
  const keyHtml = PC_KEY_ROWS.map((row) =>
    `<div class="pc-keyrow">` + row.map((k) => {
      const cls = /^[0-9A-F]$/.test(k) ? "pc-num" : "pc-op";
      return `<button type="button" class="btn pc-key ${cls}" data-key="${k}">${k}</button>`;
    }).join("") + `</div>`).join("");

  const html = `
    <div class="pc-wrap">
      <div class="pc-left">
        <div class="pc-display"><div class="pc-val" id="pc-val">0</div><div class="pc-meta" id="pc-meta">HEX · 32 位有符号</div></div>
        <div class="pc-tabs" id="pc-base-tabs">
          <button type="button" class="pc-tab active" data-base="16">HEX</button>
          <button type="button" class="pc-tab" data-base="10">DEC</button>
          <button type="button" class="pc-tab" data-base="8">OCT</button>
          <button type="button" class="pc-tab" data-base="2">BIN</button>
        </div>
        <div class="pc-tabs pc-wtabs" id="pc-width-tabs">
          <button type="button" class="pc-tab" data-bits="8">BYTE</button>
          <button type="button" class="pc-tab" data-bits="16">WORD</button>
          <button type="button" class="pc-tab active" data-bits="32">DWORD</button>
          <button type="button" class="pc-tab" data-bits="64">QWORD</button>
        </div>
        <div class="pc-keys">${keyHtml}
          <div class="pc-keyrow">
            <button type="button" class="btn pc-key pc-op" data-key="±">±</button>
            <button type="button" class="btn pc-key pc-num" data-key="0">0</button>
            <button type="button" class="btn pc-key pc-eq" data-key="=" style="flex:2">=</button>
            <button type="button" class="btn pc-key pc-op" data-key="+">+</button>
          </div>
        </div>
        <div class="pc-hint">支持键盘：数字和 A–F、+ − × ÷ 运算、&amp; | ^ 位运算、&lt; &gt; 移位、~ 取反、Enter 计算、Esc 清除。按位宽截断，有符号数用补码。</div>
      </div>
      <div class="pc-right">
        <div class="pc-stitle">进制转换 <span>在任意一栏输入或粘贴，其余各栏同步换算</span></div>
        ${convHtml}
        <div class="pc-note">十进制按有符号数显示，负数在其他进制中以补码表示。B32 / B36 与 JavaScript 的 toString(32) / toString(36) 一致（数字 + 字母的位权计数，不是 Base32 编码）。</div>
        <div class="pc-stitle pc-bits-title">位显示 <span id="pc-bits-desc">32 位 · 点击任意位可翻转</span></div>
        <div class="pc-bits" id="pc-bits"></div>
        <div class="pc-note">橙色下划线标出的是最高位（符号位）。</div>
      </div>
    </div>
    <div class="tp-err" hidden></div>`;
  uiDialog({ title: "程序员计算器", html, okText: "关闭", fluid: true, sticky: "pcalc", width: 1040 });
  const body = $("modal-body"), err = () => body.querySelector(".tp-err");

  body.querySelectorAll(".tp-copy").forEach((b) => {
    b.onclick = async () => { await invoke("clipboard_write", { text: $(b.dataset.target).value }).catch(() => {}); };
  });

  function pcRenderAll() {
    const mask = pcMask(PC.bits);
    PC.val &= mask;
    const bn = { 16: "HEX", 10: "DEC", 8: "OCT", 2: "BIN" }[PC.base];
    let disp = PC.base === 16 ? PC.val.toString(16).toUpperCase().padStart(PC.bits / 4, "0")
      : PC.base === 10 ? pcSigned(PC.val, PC.bits).toString()
      : PC.base === 8 ? PC.val.toString(8).padStart(Math.ceil(PC.bits / 3), "0")
      : PC.val.toString(2).padStart(PC.bits, "0");
    $("pc-val").textContent = disp;
    $("pc-meta").textContent = `${bn} · ${PC.bits} 位有符号`;
    const conv = {
      16: PC.val.toString(16).toUpperCase(),
      10: pcSigned(PC.val, PC.bits).toString(),
      100: PC.val.toString(),
      8: PC.val.toString(8),
      2: pcGroupBin(PC.val.toString(2)),
      3: PC.val.toString(3),
      32: PC.val.toString(32).toUpperCase(),
      36: PC.val.toString(36).toUpperCase(),
    };
    for (const k of Object.keys(conv)) {
      const el = $(`pc-f-${k}`);
      if (el && document.activeElement !== el) el.value = conv[k];
    }
    document.querySelectorAll("#pc-base-tabs .pc-tab").forEach((b) => b.classList.toggle("active", +b.dataset.base === PC.base));
    document.querySelectorAll("#pc-width-tabs .pc-tab").forEach((b) => b.classList.toggle("active", +b.dataset.bits === PC.bits));
    $("pc-bits-desc").textContent = `${PC.bits} 位 · 点击任意位可翻转`;
    const bitsBox = $("pc-bits");
    let bh = "";
    for (let r = 0; r < Math.ceil(PC.bits / 16); r++) {
      const start = PC.bits - 1 - r * 16;
      bh += `<div class="pc-bit-row"><span class="pc-bit-idx">${start}</span>`;
      for (let j = 0; j < 16 && start - j >= 0; j++) {
        const bit = start - j;
        const on = (PC.val >> BigInt(bit)) & 1n;
        bh += `<button type="button" class="pc-bit${on ? " on" : ""}${bit === PC.bits - 1 ? " sign" : ""}" data-bit="${bit}">${on}</button>`;
      }
      bh += `<span class="pc-bit-idx">${Math.max(0, start - 15)}</span></div>`;
    }
    bitsBox.innerHTML = bh;
    bitsBox.querySelectorAll(".pc-bit").forEach((btn) => {
      btn.onclick = () => {
        PC.val ^= (1n << BigInt(btn.dataset.bit));
        PC.val &= pcMask(PC.bits);
        PC.fresh = true; PC.input = ""; PC.acc = null; PC.op = null;
        pcRenderAll();
      };
    });
  }

  function pcPushDigit(d) {
    d = d.toUpperCase();
    const ok = PC.base === 16 ? /^[0-9A-F]$/ : PC.base === 10 ? /^[0-9]$/ : PC.base === 8 ? /^[0-7]$/ : /^[01]$/;
    if (!ok.test(d)) return;
    if (PC.fresh) { PC.input = d; PC.fresh = false; }
    else { PC.input += d; if (PC.input.length > 24) PC.input = PC.input.slice(1); }
    const v = pcParseRadix(PC.input, PC.base);
    if (v !== null) { PC.val = v & pcMask(PC.bits); pcRenderAll(); }
  }
  function pcOp(op) {
    if (PC.acc !== null && !PC.fresh) PC.val = pcApply(PC.acc, PC.op, PC.val) & pcMask(PC.bits);
    PC.acc = PC.val; PC.op = op; PC.fresh = true; PC.input = "";
    pcRenderAll();
  }
  function pcEquals() {
    if (PC.acc !== null && PC.op) {
      PC.val = pcApply(PC.acc, PC.op, PC.val) & pcMask(PC.bits);
      PC.acc = null; PC.op = null; PC.fresh = true; PC.input = "";
      pcRenderAll();
    }
  }
  function pcUnary(kind) {
    PC.val = (kind === "NOT" ? ~PC.val : -PC.val) & pcMask(PC.bits);
    PC.fresh = true; PC.input = "";
    pcRenderAll();
  }
  function pcBackspace() {
    if (PC.fresh || !PC.input) PC.val = 0n;
    else {
      PC.input = PC.input.slice(0, -1);
      if (!PC.input) { PC.val = 0n; PC.fresh = true; }
      else { const v = pcParseRadix(PC.input, PC.base); if (v !== null) PC.val = v & pcMask(PC.bits); }
    }
    pcRenderAll();
  }
  function pcClear(all) {
    PC.input = ""; PC.fresh = true; PC.val = 0n;
    if (all) { PC.acc = null; PC.op = null; }
    pcRenderAll();
  }
  // 键位分派
  const KEYMAP = {
    AND: "&", OR: "|", XOR: "^", NAND: "NAND", NOR: "NOR", MOD: "%", LSH: "<<", RSH: ">>",
    "÷": "/", "×": "*", "−": "-", "+": "+",
  };
  function pcPress(k) {
    if (/^[0-9A-F]$/.test(k)) return pcPushDigit(k);
    if (k === "=") return pcEquals();
    if (k === "NOT") return pcUnary("NOT");
    if (k === "±") return pcUnary("NEG");
    if (k === "CE") return pcClear(false);
    if (k === "C") return pcClear(true);
    if (k === "⌫") return pcBackspace();
    if (KEYMAP[k]) return pcOp(KEYMAP[k]);
    if (k === "~") return pcUnary("NOT");
  }
  body.querySelectorAll(".pc-key").forEach((b) => { b.onclick = () => pcPress(b.dataset.key); });
  body.querySelectorAll("#pc-base-tabs .pc-tab").forEach((b) => {
    b.onclick = () => { PC.base = +b.dataset.base; PC.fresh = true; PC.input = ""; pcRenderAll(); };
  });
  body.querySelectorAll("#pc-width-tabs .pc-tab").forEach((b) => {
    b.onclick = () => { PC.bits = +b.dataset.bits; PC.val &= pcMask(PC.bits); PC.fresh = true; PC.input = ""; pcRenderAll(); };
  });
  // 进制栏输入 → 反向同步（跳过当前正在输入的栏）
  for (const [k] of PC_CONV) {
    const el = $(`pc-f-${k}`);
    el.oninput = () => {
      const radix = k === "100" ? 10 : +k;
      let v = pcParseRadix(el.value, radix);
      if (v === null) return;
      PC.val = v & pcMask(PC.bits);
      PC.fresh = true; PC.input = ""; PC.acc = null; PC.op = null;
      pcRenderAll();
      el.value = k === "10" ? pcSigned(PC.val, PC.bits).toString()
        : k === "100" ? PC.val.toString() : el.value;
    };
  }

  // 键盘监听：只绑定一次，handler 内依据 sticky 标记判断是否生效（关闭自动失效、重开自动恢复）
  if (!PC.keyBound) {
    PC.keyBound = true;
    document.addEventListener("keydown", (e) => {
      const mb = $("modal-body");
      if (!mb || mb.dataset.sticky !== "pcalc") return;
      const ae = document.activeElement;
      if (ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA")) return;
      const k = e.key;
      const map = { "/": "÷", "*": "×", "-": "−", "&": "AND", "|": "OR", "^": "XOR", "<": "LSH", ">": "RSH", "~": "NOT", "%": "MOD" };
      if (/^[0-9a-fA-F]$/.test(k) || map[k] || ["+", "Enter", "Escape", "Backspace", "="].includes(k)) {
        e.preventDefault();
        if (k === "Enter") pcEquals();
        else if (k === "Escape") pcClear(true);
        else if (k === "Backspace") pcBackspace();
        else pcPress(map[k] || k);
      }
    });
  }
  pcRenderAll();
};
