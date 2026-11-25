@echo off
rem SmartXterm 编译脚本
rem 用法:
rem   build.cmd           最终版：opt-level=z + fat LTO + panic=abort，exe 最小，链接较慢
rem   build.cmd release   同上，最终版
rem   build.cmd fast      测试版：关 LTO + 16 codegen units，编译快，exe 较大
cd /d "%~dp0src-tauri"

set PATH=D:\software\develop_tools\w64devkit\bin;D:\software\rust\cargo\bin;%PATH%
set RUSTUP_HOME=D:\software\rust\rustup
set CARGO_HOME=D:\software\rust\cargo

echo [build] 检查工具链（windres 由编译阶段实测，不支持会直接报错）...
where windres >nul 2>&1
if errorlevel 1 (
  echo [build] 错误：PATH 中找不到 windres
  exit /b 1
)

rem GCC16 移除了 libgcc_eh.a，缺失则用 libgcc.a 补一份
if exist "D:\software\develop_tools\w64devkit\lib\gcc\x86_64-w64-mingw32\16.2.0\libgcc.a" (
  if not exist "D:\software\develop_tools\w64devkit\lib\gcc\x86_64-w64-mingw32\16.2.0\libgcc_eh.a" (
    echo [build] 自动补齐 libgcc_eh.a（GCC16 兼容）...
    copy /Y "D:\software\develop_tools\w64devkit\lib\gcc\x86_64-w64-mingw32\16.2.0\libgcc.a" "D:\software\develop_tools\w64devkit\lib\gcc\x86_64-w64-mingw32\16.2.0\libgcc_eh.a" >nul
  )
)

rem 清掉易死锁的增量缓存
if exist target\release\incremental rmdir /s /q target\release\incremental

set "MODE=%~1"
if /I "%MODE%"=="fast" (
  echo [build] 测试版（关 LTO + 16 codegen units，编译快）...
  cargo build --release --config "profile.release.lto=false" --config "profile.release.codegen-units=16" --config "profile.release.incremental=false"
) else if "%MODE%"=="" (
  echo [build] 最终版（opt-level=z + fat LTO + panic=abort，exe 最小，链接较慢）...
  cargo build --release --config "profile.release.incremental=false"
) else if /I "%MODE%"=="release" (
  echo [build] 最终版（thin LTO + 单 codegen unit，exe 最小，链接较慢）...
  cargo build --release --config "profile.release.incremental=false"
) else (
  echo [build] 未知参数: %MODE%（可用: fast / release，默认 release）
  exit /b 1
)
if errorlevel 1 (
  echo [build] 编译失败。
  echo [build] 若报 os error 5：火绒锁了某个 .rcgu.o，删掉报错中的文件后重跑本脚本。
  exit /b 1
)

copy /Y target\release\smartxterm.exe ..\ >nul
echo [build] 完成: smartxterm.exe 已复制到项目根目录
