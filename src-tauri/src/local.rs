// 本地终端模块：通过 Windows ConPTY 启动本地 shell（PowerShell / WSL）。
// 复用 SSH 的事件流（ssh-data / ssh-info / ssh-closed）与 id 体系，
// ssh_send / ssh_disconnect 在 main.rs 按 id 自动分派到本模块。

use std::collections::HashMap;
use std::sync::mpsc::Sender;
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter};

use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT, HANDLE_FLAGS};
use windows_sys::Win32::Storage::FileSystem::{ReadFile, WriteFile};
use windows_sys::Win32::System::Console::{ClosePseudoConsole, CreatePseudoConsole, ResizePseudoConsole, COORD, HPCON};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, InitializeProcThreadAttributeList,
    TerminateProcess, UpdateProcThreadAttribute, CREATE_UNICODE_ENVIRONMENT,
    EXTENDED_STARTUPINFO_PRESENT, PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
    STARTUPINFOEXW,
};

// 与 SSH PTY 相同的初始尺寸（前端终端按行渲染，无需 resize 联动）
const COLS: i16 = 120;
const ROWS: i16 = 32;

// ---------------------------------------------------------------- 会话注册表

struct LocalSession {
    /// 终端输入通道； Sender 被丢弃后写线程自然退出
    tx: Sender<Vec<u8>>,
    /// ConPTY 句柄（尺寸调整用；windows-sys 0.52 中为 isize，可放 Mutex 内）
    hpc: HPCON,
    /// 关闭动作（ClosePseudoConsole + 结束进程）
    closer: Option<Box<dyn FnOnce() + Send>>,
}

static LOCALS: OnceLock<Mutex<HashMap<u32, LocalSession>>> = OnceLock::new();

fn registry() -> &'static Mutex<HashMap<u32, LocalSession>> {
    LOCALS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn is_local(id: u32) -> bool {
    registry().lock().unwrap().contains_key(&id)
}

/// 终端尺寸自适应：调整 ConPTY 行列数（本地 shell 随前端布局变化重排）
pub fn resize(id: u32, cols: u32, rows: u32) {
    let map = registry().lock().unwrap();
    if let Some(l) = map.get(&id) {
        let size = COORD { X: cols as i16, Y: rows as i16 };
        unsafe {
            ResizePseudoConsole(l.hpc, size);
        }
    }
}

/// 向本地终端写入输入
pub fn write(id: u32, data: Vec<u8>) -> Result<(), String> {
    let map = registry().lock().unwrap();
    let l = map.get(&id).ok_or("本地会话不存在或已退出")?;
    l.tx.send(data).map_err(|_| "本地会话已退出".into())
}

/// 关闭本地终端（关闭 ConPTY 会终止其上运行的 shell）
pub fn close(id: u32) {
    let closer = registry().lock().unwrap().remove(&id).and_then(|l| l.closer);
    if let Some(c) = closer {
        c();
    }
}

// ---------------------------------------------------------------- 启动

/// 会话 id 与 SSH 共用同一计数器（挂到 ssh::NEXT_ID 上）
pub fn start(app: AppHandle, kind: &str) -> Result<u32, String> {
    let id = super::ssh::alloc_id();
    let cmdline = match kind {
        "wsl" => "wsl.exe".to_string(),
        // 优先 pwsh（PowerShell 7+），没有则回退系统自带 powershell
        "powershell" => {
            if which_exists("pwsh.exe") {
                "pwsh.exe -NoLogo".into()
            } else {
                "powershell.exe -NoLogo".into()
            }
        }
        _ => return Err(format!("未知的本地终端类型: {kind}")),
    };

    super::ssh::emit_info(&app, Some(id), "info", format!("正在启动本地 {cmdline} …"));

    let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
    let (hpc, hproc, out_read, in_write) = spawn_pty(&cmdline)?;

    // 写线程：终端输入 -> ConPTY；tx 丢弃（会话移除）后 recv 失败线程退出
    let w = in_write;
    std::thread::spawn(move || {
        for data in rx {
            unsafe {
                let mut n = 0u32;
                WriteFile(w, data.as_ptr().cast(), data.len() as u32, &mut n, std::ptr::null_mut());
            }
        }
        unsafe { CloseHandle(w); }
    });

    // 读线程：ConPTY 输出 -> ssh-data 事件；EOF（进程退出/ConPTY 关闭）-> ssh-closed
    let app_read = app.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            let mut n = 0u32;
            let ok = unsafe { ReadFile(out_read, buf.as_mut_ptr().cast(), buf.len() as u32, &mut n, std::ptr::null_mut()) };
            if ok == 0 || n == 0 {
                break;
            }
            super::ssh::emit_data(&app_read, id, &buf[..n as usize]);
        }
        unsafe { CloseHandle(out_read); }
        registry().lock().unwrap().remove(&id); // 丢弃 tx → 写线程退出
        let _ = app_read.emit("ssh-closed", super::ssh::ClosedEvent { id });
    });

    // 关闭动作存入注册表：ClosePseudoConsole 终止其上的 shell，再兜底 TerminateProcess
    // （windows-sys 0.52 中 HANDLE/HPCON 均为 isize，天然 Send）
    struct ProcHandles {
        hpc: HPCON,
        hproc: HANDLE,
    }
    let handles = ProcHandles { hpc, hproc };
    let closer = Box::new(move || {
        unsafe {
            ClosePseudoConsole(handles.hpc);
            TerminateProcess(handles.hproc, 0);
            CloseHandle(handles.hproc);
        }
    });

    registry().lock().unwrap().insert(
        id,
        LocalSession {
            tx,
            hpc,
            closer: Some(closer),
        },
    );
    Ok(id)
}

// ---------------------------------------------------------------- ConPTY 进程创建

/// 创建伪控制台并在其上启动 cmd（如 "powershell.exe -NoLogo"）。
/// 返回 (HPCON, 进程句柄, 输出读端, 输入写端)
fn spawn_pty(cmd: &str) -> Result<(HPCON, HANDLE, HANDLE, HANDLE), String> {
    unsafe {
        // 两对匿名管道：输入（我们写 -> ConPTY 读）、输出（ConPTY 写 -> 我们读）。
        // 安全属性传 NULL → 句柄不可继承，ConPTY 管道即满足非继承要求。
        let mut in_read = 0isize;
        let mut in_write = 0isize;
        let mut out_read = 0isize;
        let mut out_write = 0isize;
        if CreatePipe(&mut in_read, &mut in_write, std::ptr::null(), 0) == 0 {
            return Err("创建输入管道失败".into());
        }
        if CreatePipe(&mut out_read, &mut out_write, std::ptr::null(), 0) == 0 {
            return Err("创建输出管道失败".into());
        }
        for h in [in_read, in_write, out_read, out_write] {
            SetHandleInformation(h, HANDLE_FLAG_INHERIT, 0 as HANDLE_FLAGS);
        }

        let mut hpc: HPCON = 0;
        let size = COORD { X: COLS, Y: ROWS };
        let hr = CreatePseudoConsole(size, in_read, out_write, 0, &mut hpc);
        CloseHandle(in_read);
        CloseHandle(out_write);
        if hr != 0 {
            return Err(format!("创建伪控制台失败 (HRESULT 0x{hr:08x})，需 Windows 10 1809+"));
        }

        // 进程属性列表：把 ConPTY 挂到新进程上
        let mut attr_size = 0usize;
        InitializeProcThreadAttributeList(std::ptr::null_mut(), 1, 0, &mut attr_size);
        let mut attr_buf = vec![0u8; attr_size];
        let list = attr_buf.as_mut_ptr().cast();
        if InitializeProcThreadAttributeList(list, 1, 0, &mut attr_size) == 0 {
            ClosePseudoConsole(hpc);
            return Err("初始化进程属性列表失败".into());
        }
        if UpdateProcThreadAttribute(
            list,
            0,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
            hpc as usize as *mut core::ffi::c_void,
            std::mem::size_of::<HPCON>(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        ) == 0
        {
            DeleteProcThreadAttributeList(list);
            ClosePseudoConsole(hpc);
            return Err("绑定伪控制台到进程属性失败".into());
        }

        let mut si: STARTUPINFOEXW = std::mem::zeroed();
        si.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
        si.lpAttributeList = list;

        let cmdline_utf16: Vec<u16> = cmd.encode_utf16().chain(std::iter::once(0)).collect();
        let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
        let ok = CreateProcessW(
            std::ptr::null(),
            cmdline_utf16.as_ptr() as *mut u16,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            0,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
            std::ptr::null_mut(),
            std::ptr::null(),
            &si.StartupInfo,
            &mut pi,
        );
        DeleteProcThreadAttributeList(list);
        if ok == 0 {
            ClosePseudoConsole(hpc);
            let err = GetLastError();
            return Err(match err {
                2 => format!("未找到程序: {cmd}（WSL 未安装或 PowerShell 不在 PATH）"),
                _ => format!("启动 {cmd} 失败 (Win32 错误码 {err})"),
            });
        }
        CloseHandle(pi.hThread);

        Ok((hpc, pi.hProcess, out_read, in_write))
    }
}

/// 检查 PATH 中是否存在某程序（用于 pwsh 探测）
fn which_exists(name: &str) -> bool {
    let path = std::env::var("PATH").unwrap_or_default();
    for dir in path.split(';') {
        if dir.is_empty() {
            continue;
        }
        if std::path::Path::new(dir).join(name).is_file() {
            return true;
        }
    }
    false
}
