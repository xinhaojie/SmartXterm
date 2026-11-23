# SmartXterm

连接 Linux 服务器的 SSH 终端 + SFTP 文件传输工具，使用 **Rust + Tauri 2** 开发，前端为原生 HTML/JS，后端 Rust 通过 Tauri command 与事件通信。

![license](https://img.shields.io/badge/license-MIT-green)

## 功能特性（v1.0.0 · SmartXterm）

### 首页（MobaXterm 风格）
- SmartXterm 品牌首页，连接表单 + **历史连接列表**（localStorage 持久化，不存密码）
- 历史连接支持搜索过滤；单击填表、双击直接连接
- 连接方式切换：**SSH / 串口**（串口可选端口、波特率、8N1 等数据位/校验/停止位参数，无需密钥）
- 历史条目按连接类型显示不同图标（🖥️ SSH / 🔌 串口）

### 多会话终端
- **同时打开多个会话**（标签页切换，每个会话独立终端缓冲与 SFTP 目录状态）
- **标签可拖动排序**（首页标签固定最左）
- 左侧边栏（图标条可折叠）：会话列表（绿点=连接中/灰点=已断开）、SFTP、快捷命令三个页签
- 认证方式：密码 / 私钥（OpenSSH 格式，可带口令，支持文件浏览选择）
- 交互式 shell（PTY），**完整 ANSI 终端渲染**（[xterm.js](https://xtermjs.org/)）：颜色、光标控制、全屏程序（vim / htop / top）正常使用
- 竖线闪烁输入光标（xterm 原生渲染）；回滚缓冲上限控制内存
- 命令输入行、一键 Ctrl+C、清屏、终端日志保存到文件
- 15s 心跳保活；断线自动检测，tab 划线标记

### 多窗格（分屏）
- 视图菜单切换：单窗格 / 双窗格（左右）/ 四窗格（四宫格）
- **同步输入**：开关打开后，焦点终端的输入广播到其他窗格的所有会话（批量执行命令）
- 关闭某个子窗格后，剩余会话自动前移压实，空窗格显示首页占位

### SFTP 文件管理
- 远程目录浏览：路径栏跳转、上级目录、刷新（每个会话独立目录状态）
- 目录面板显示**最后获取时间**（HH:MM:SS，进入新目录也算更新）
- 文件列表：图标/名称/大小/权限位
- 上传：按钮多选上传 + **从 Windows 拖拽文件直接上传到当前会话目录**
- 下载：选单文件保存到本机
- 操作：新建目录、重命名、删除（文件/空目录）
- 上传/下载实时进度（状态栏百分比显示）
- **cd 自动跟随**：勾选「自动切换」后（默认关闭，用户自行开启），终端里执行 `cd` 时 SFTP 面板自动切换到对应目录 —— 支持 Tab 补齐、方向键历史命令等场景（从 xterm 屏幕缓冲解析，不向 shell 注入任何命令）；含变量/通配等无法静态解析的命令自动放弃

### 快捷命令
- 侧栏分组管理常用命令，点击即发送到当前会话
- 终端下方命令条：分组切换、循环发送（可设间隔）、自动执行

### 设备状态监视
- 状态条实时显示连接状态、SFTP 当前目录、传输进度
- 可开启 CPU / 内存 / 磁盘使用率监视（`uptime`/`free`/`df` 定时采样）

### 界面
- 暗黑/白色主题（菜单栏最右端一键切换，localStorage 持久化）
- 菜单栏：文件 / 选项 / 视图 / 帮助
- 选项：终端外观（字体/字号/配色）、**保存配置 / 导入配置**（localStorage 全量 JSON 导出与恢复）
- 帮助：功能说明（内置使用指南）、关于、MIT 版权声明
- 终端区与 SFTP 面板宽度可拖拽调整；侧栏分隔条拖宽
- 全页面屏蔽浏览器原生右键菜单（终端/历史/快捷命令使用自定义右键菜单）

## 技术栈

- **后端**：Rust + Tauri 2 + tokio（worker 线程池）
  - SSH 协议：[russh 0.54](https://crates.io/crates/russh)（ring 加密后端，windows-gnu 免 NASM 可编译）
  - SFTP：[russh-sftp 3](https://crates.io/crates/russh-sftp)
  - 串口：[serialport 4](https://crates.io/crates/serialport)
- **前端**：原生 HTML/JS/CSS + [xterm.js](https://xtermjs.org/)（本地化引入，无打包器），编译期嵌入 exe
- **通信**：Tauri command（耗时操作全部 async command）+ 事件推送（`ssh-data`/`ssh-info`/`ssh-closed`/`sftp-progress`，数据 base64 传输）
- **终端尺寸自适应**：窗口/窗格布局变化 → FitAddon 适配行列数 → SSH window_change / ConPTY resize 同步远端
- **体积优化**：thin LTO + 单 codegen unit，前端 brotli 压缩嵌入，exe 约 8.8MB

## 编译

```bash
# 一键编译并复制 exe 到项目根目录（Windows, Git Bash）
./build.sh          # release 正式版：thin LTO 优化，exe 约 8.8MB（全量重编约 5-8 分钟）
./build.sh fast     # 测试快速模式：release 关闭 LTO，链接快（首次仍需全量编译）
# 或 CMD
build.cmd
```

> 注意：不要直接 `cargo build`（debug 模式）—— windows-gnu 的链接器链接 debug 版 Tauri 依赖树极慢（可达 40 分钟以上）。

产物：项目根目录 `smartxterm.exe`（约 8.8MB，windows-gnu 工具链，免安装直接运行）

## 已知限制 / TODO

- [ ] 服务器主机指纹校验（known_hosts 管理，当前自动放行）
- [ ] 目录递归上传/下载
- [ ] 密码/连接配置安全存储

## License

MIT
