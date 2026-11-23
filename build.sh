#!/usr/bin/env bash
# SmartXterm 编译脚本
# 用法: bash build.sh [fast]
#   无参数         → release 正式版：thin LTO 全量优化，exe 约 8.8MB（全量重编约 5-8 分钟）
#   fast           → 测试快速模式：release + 关闭 LTO，链接快（改 Rust 代码后约 1-2 分钟；首次仍需全量）
# 注意：不要用 cargo build（debug）——windows-gnu 的 ld 链接 debug 版 tauri 依赖树极慢（可达 40 分钟+）
cd "$(dirname "$0")/src-tauri" || exit 1
export RUSTUP_HOME="D:\\software\\rust\\rustup"
export CARGO_HOME="D:\\software\\rust\\cargo"
export PATH="/d/software/develop_tools/w64devkit/bin:/d/software/rust/cargo/bin:$PATH"

if [ "$1" = "fast" ]; then
  echo "[build] 测试快速编译（release 无 LTO，链接快）..."
  cargo build --release \
    --config 'profile.release.lto=false' \
    --config 'profile.release.codegen-units=16' \
    --config 'profile.release.incremental=true' || { echo "[build] 编译失败"; exit 1; }
  cp -f target/release/smartxterm.exe ../
else
  echo "[build] release 优化编译..."
  cargo build --release || { echo "[build] 编译失败"; exit 1; }
  cp -f target/release/smartxterm.exe ../
fi
echo "[build] 完成: smartxterm.exe 已复制到项目根目录"
