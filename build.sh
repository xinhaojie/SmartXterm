#!/usr/bin/env bash
# SmartXterm 编译脚本
# 用法:
#   bash build.sh             → 最终版：opt-level=z + fat LTO + panic=abort，exe 最小，链接较慢
#   bash build.sh release     → 同上，最终版
#   bash build.sh fast        → 测试版：关 LTO + 16 codegen units，编译快，exe 较大(~29MB)
#   bash build.sh check       → 只检查工具链（windres/libgcc_eh），不编译
#
# 工具链检查用"实测"方式：真跑一次 windres --target pe-x86-64，能生成 .o 才算通过。

cd "$(dirname "$0")/src-tauri" || exit 1

# 关代理，否则依赖解析极慢
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy

# 工具链环境
export RUSTUP_HOME="D:\software\rust\rustup"
export CARGO_HOME="D:\software\rust\cargo"
export PATH="/d/software/develop_tools/w64devkit/bin:/d/software/rust/cargo/bin:$PATH"

echo "[build] 检查工具链..."

# 1) windres 必须能生成 64 位资源文件（实测，比解析 --help 文本可靠）
# 用绝对路径定位，避免某些 shell 下 command -v / PATH 判定不一致
WR=""
for c in \
  /d/software/develop_tools/w64devkit/bin/windres.exe \
  /mnt/d/software/develop_tools/w64devkit/bin/windres.exe \
  D:/software/develop_tools/w64devkit/bin/windres.exe \
  "$(command -v windres 2>/dev/null)" \
  "$(command -v windres.exe 2>/dev/null)"; do
  if [ -n "$c" ] && [ -x "$c" ]; then WR="$c"; break; fi
done
if [ -z "$WR" ]; then
  echo "[build] 错误：找不到 windres.exe（已尝试 /d/ /mnt/d/ D:/ 及 PATH）"
  echo "[build] 当前 SHELL: $SHELL ; PATH 前200字符: ${PATH:0:200}"
  echo "[build] 请用 bash build.sh check 重试；若仍失败请把上面两行发我"
  exit 1
fi
CHK=$(mktemp -d 2>/dev/null || echo "/tmp/smartxterm_wrchk_$$")
printf '1 VERSIONINFO\nFILEVERSION 1,0,0,0\nBEGIN\nEND\n' > "$CHK/t.rc"
if ! "$WR" --input "$CHK/t.rc" --output "$CHK/t.o" --output-format=coff --target pe-x86-64 -c 65001 >/dev/null 2>&1 || [ ! -s "$CHK/t.o" ]; then
  echo "[build] 错误：windres 无法生成 64 位资源文件（--target pe-x86-64 实测失败）"
  echo "[build] 当前 windres: $WR"
  "$WR" --version 2>&1 | head -1
  echo "[build] 说明 w64devkit 的 windres 不支持 64 位，请换回支持 64 位的版本后重试"
  rm -rf "$CHK"
  exit 1
fi
rm -rf "$CHK"

# 2) GCC16 移除了 libgcc_eh.a，Rust windows-gnu 链接仍需 -lgcc_eh，自动补齐
LIBGCC_A=$(find /d/software/develop_tools/w64devkit/lib/gcc -name 'libgcc.a' 2>/dev/null | head -1)
if [ -n "$LIBGCC_A" ] && [ ! -f "$(dirname "$LIBGCC_A")/libgcc_eh.a" ]; then
  echo "[build] 自动补齐 libgcc_eh.a（GCC16 兼容）..."
  cp -f "$LIBGCC_A" "$(dirname "$LIBGCC_A")/libgcc_eh.a"
fi
echo "[build] 工具链检查通过"

# check 模式到此为止
MODE="${1:-release}"
if [ "$MODE" = "check" ]; then
  echo "[build] check 模式：仅检查工具链，未编译"
  exit 0
fi

# 3) 清掉易死锁的增量缓存
rm -rf target/release/incremental

# 选择编译模式
case "$MODE" in
  fast)
    echo "[build] 测试版（关 LTO + 16 codegen units，编译快）..."
    CARGO_ARGS=(--config 'profile.release.lto=false' --config 'profile.release.codegen-units=16' --config 'profile.release.incremental=false')
    ;;
  release)
    echo "[build] 最终版（opt-level=z + fat LTO + panic=abort，exe 最小，链接较慢）..."
    CARGO_ARGS=(--config 'profile.release.incremental=false')
    ;;
  *)
    echo "[build] 未知参数: $MODE（可用: fast / release / check，默认 release）"
    exit 1
    ;;
esac

cargo build --release "${CARGO_ARGS[@]}"
if [ $? -ne 0 ]; then
  echo "[build] 编译失败。"
  echo "[build] 若报 'os error 5'：火绒锁了某个 .rcgu.o，删掉报错中的文件后重跑本脚本。"
  exit 1
fi

# 复制 exe 到根目录：cp 可能被火绒拦截（Permission denied），失败则用 PS 兜底
ROOT_DIR="$(cd .. && pwd)"
echo "[build] 复制 exe 到项目根目录..."
if cp -f target/release/smartxterm.exe ../smartxterm.exe 2>/dev/null; then
  echo "[build] 复制完成（cp）"
else
  SRC_WIN=$(cygpath -w "$(pwd)/target/release/smartxterm.exe")
  DST_WIN=$(cygpath -w "$ROOT_DIR/smartxterm.exe")
  powershell.exe -NoProfile -Command "Copy-Item -LiteralPath '$SRC_WIN' -Destination '$DST_WIN' -Force"
  echo "[build] 复制完成（PS 兜底）"
fi

echo "[build] 完成: $ROOT_DIR/smartxterm.exe"
