@echo off
rem SmartXterm 编译脚本：release 编译并把 exe 复制到项目根目录
cd /d src-tauri
set PATH=D:\software\develop_tools\w64devkit\bin;D:\software\rust\cargo\bin;%PATH%
set RUSTUP_HOME=D:\software\rust\rustup
set CARGO_HOME=D:\software\rust\cargo
cargo build --release
if errorlevel 1 (
  echo.
  echo [build] 编译失败
  exit /b 1
)
copy /Y target\release\smartxterm.exe ..\ >nul
echo.
echo [build] 完成: smartxterm.exe 已复制到项目根目录
