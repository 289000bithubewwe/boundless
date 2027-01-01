//! Native Win32 + WebView2 desktop shell for boundlss (Rust port).

use crate::json::{self, Json};
use crate::server::{LocalServer, PORT_CANDIDATES};
use crate::webview;
use crate::win;
use crate::APP_VERSION;
use std::cell::{Cell, RefCell};
use std::ffi::c_void;
use std::fs;
use std::path::PathBuf;
use std::ptr;
use std::rc::Rc;
use std::thread;
use std::time::{Duration, Instant};

const CLASS_NAME: &str = "BoundlssDesktopWindow";
const TRAY_ICON_ID: u32 = 1;
const WM_TRAY_CALLBACK: u32 = win::WM_APP + 30;
const WM_SHOW_FROM_TRAY: u32 = win::WM_APP + 31;
const TRAY_CMD_OPEN: i32 = 1;
const TRAY_CMD_EXIT: i32 = 2;

pub fn dlog(msg: &str) {
    if std::env::var_os("BOUNDLSS_RUST_DEBUG").is_none() {
        return;
    }
    use std::io::Write;
    let path = std::env::temp_dir().join("boundlss-rust-debug.log");
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(path) {
        static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
        let ms = START.get_or_init(Instant::now).elapsed().as_millis();
        let _ = writeln!(f, "[{}ms] {}", ms, msg);
    }
}

pub struct AppState {
    pub server: std::sync::Arc<LocalServer>,
    pub hwnd: Cell<win::HWND>,
    pub controller: RefCell<Option<*mut c_void>>,
    pub core: RefCell<Option<*mut c_void>>,
    pub env: RefCell<Option<*mut c_void>>,
    pub env_version: RefCell<String>,
    pub smoke_path: Option<PathBuf>,
    pub smoke_start: Instant,
    pub smoke_finished: Cell<bool>,
    pub smoke_ok: Cell<bool>,
    pub suspended: Cell<bool>,
    pub suspend_handler: RefCell<Option<*mut c_void>>,
    pub quitting: Cell<bool>,
    pub tray_added: Cell<bool>,
    pub tray_icon: Cell<win::HICON>,
    pub taskbar_created_msg: Cell<u32>,
    pub tray_tip: RefCell<String>,
    pub last_finished_counter: Cell<u64>,
}

impl AppState {
    fn update_bounds(&self) {
        let hwnd = self.hwnd.get();
        if hwnd.is_null() {
            return;
        }
        let controller = match *self.controller.borrow() {
            Some(c) => c,
            None => return,
        };
        let mut rect = win::RECT::default();
        unsafe {
            win::GetClientRect(hwnd, &mut rect);
            webview::controller_put_bounds(controller, rect);
        }
    }

    fn send_window_state(&self) {
        let hwnd = self.hwnd.get();
        if hwnd.is_null() {
            return;
        }
        let core = match *self.core.borrow() {
            Some(c) => c,
            None => return,
        };
        let maximized = unsafe { win::IsZoomed(hwnd) != 0 };
        let payload = format!(
            "{{\"type\":\"window-state\",\"maximized\":{}}}",
            if maximized { "true" } else { "false" }
        );
        unsafe {
            webview::core_post_web_message_json(core, &payload);
        }
    }

    fn tray_data(&self, hwnd: win::HWND) -> win::NOTIFYICONDATAW {
        let mut data: win::NOTIFYICONDATAW = unsafe { std::mem::zeroed() };
        data.cbSize = std::mem::size_of::<win::NOTIFYICONDATAW>() as u32;
        data.hWnd = hwnd;
        data.uID = TRAY_ICON_ID;
        data.uCallbackMessage = WM_TRAY_CALLBACK;
        let tip_text = {
            let cur = self.tray_tip.borrow();
            if cur.is_empty() { "boundlss · 后台运行中".to_string() } else { cur.clone() }
        };
        let tip = win::wide(&tip_text);
        let n = tip.len().saturating_sub(1).min(data.szTip.len() - 1);
        data.szTip[..n].copy_from_slice(&tip[..n]);
        data
    }

    /// 同步托盘：任务提示文字（运行中任务数）与完成气泡通知。
    fn sync_tray_jobs(&self) {
        if !self.tray_added.get() {
            return;
        }
        let hwnd = self.hwnd.get();
        if hwnd.is_null() {
            return;
        }
        let m = crate::jobs::metrics();
        let active = m.int_field("activeCount", 0).max(0);
        let tip = if active > 0 {
            format!("boundlss · 后台运行中 · {} 个任务运行中", active)
        } else {
            "boundlss · 后台运行中".to_string()
        };
        let tip_changed = {
            let mut cur = self.tray_tip.borrow_mut();
            if *cur != tip {
                *cur = tip.clone();
                true
            } else {
                false
            }
        };
        if tip_changed {
            unsafe {
                let mut data = self.tray_data(hwnd);
                data.uFlags = win::NIF_TIP;
                win::Shell_NotifyIconW(win::NIM_MODIFY, &data);
            }
        }
        let finished = m.int_field("lastFinishedCounter", 0).max(0) as u64;
        let last = self.last_finished_counter.get();
        if finished > last {
            self.last_finished_counter.set(finished);
            if let Some(job) = m.get("lastFinished").filter(|v| matches!(v, Json::Obj(_))) {
                let title = {
                    let t = job.str_field("title");
                    if t.is_empty() { job.str_field("tool") } else { t }
                };
                let state = job.str_field("state");
                let error = job.str_field("error");
                let (state_cn, flags) = match state.as_str() {
                    "succeeded" => ("成功", win::NIIF_INFO),
                    "failed" => ("失败", win::NIIF_ERROR),
                    "cancelled" => ("已取消", win::NIIF_WARNING),
                    _ => ("已结束", win::NIIF_INFO),
                };
                let title_line = format!("任务{}：{}", state_cn, title);
                let body = if error.is_empty() {
                    format!("{} · {}", state_cn, job.str_field("tool"))
                } else {
                    let short: String = error.chars().take(120).collect();
                    format!("{} · {}", state_cn, short)
                };
                unsafe {
                    let mut data = self.tray_data(hwnd);
                    data.uFlags = win::NIF_INFO;
                    data.dwInfoFlags = flags;
                    let wt = win::wide(&title_line);
                    let nt = wt.len().saturating_sub(1).min(data.szInfoTitle.len() - 1);
                    data.szInfoTitle[..nt].copy_from_slice(&wt[..nt]);
                    let wb = win::wide(&body);
                    let nb = wb.len().saturating_sub(1).min(data.szInfo.len() - 1);
                    data.szInfo[..nb].copy_from_slice(&wb[..nb]);
                    win::Shell_NotifyIconW(win::NIM_MODIFY, &data);
                }
                dlog(&format!("tray balloon state={} job={}", state, job.str_field("id")));
            }
        }
    }

    fn install_tray(&self, hwnd: win::HWND) -> bool {
        if self.smoke_path.is_some() || hwnd.is_null() {
            return false;
        }
        unsafe {
            let hinst = win::GetModuleHandleW(ptr::null());
            let cx = win::GetSystemMetrics(win::SM_CXSMICON).max(16);
            let cy = win::GetSystemMetrics(win::SM_CYSMICON).max(16);
            let loaded = win::LoadImageW(
                hinst,
                101 as win::LPCWSTR,
                win::IMAGE_ICON,
                cx,
                cy,
                win::LR_DEFAULTCOLOR,
            );
            let icon = if loaded.is_null() {
                win::LoadIconW(hinst, 101 as win::LPCWSTR)
            } else {
                loaded as win::HICON
            };
            if icon.is_null() {
                dlog("tray icon load failed");
                return false;
            }
            let mut data = self.tray_data(hwnd);
            data.uFlags = win::NIF_MESSAGE | win::NIF_ICON | win::NIF_TIP;
            data.hIcon = icon;
            let ok = win::Shell_NotifyIconW(win::NIM_ADD, &data) != 0;
            dlog(&format!("tray add ok={}", ok));
            if ok {
                self.tray_added.set(true);
                self.tray_icon.set(icon);
                let m = crate::jobs::metrics();
                self.last_finished_counter
                    .set(m.int_field("lastFinishedCounter", 0).max(0) as u64);
                win::SetTimer(hwnd, 2, 1000, ptr::null_mut());
                self.sync_tray_jobs();
            } else if !loaded.is_null() {
                win::DestroyIcon(icon);
            }
            ok
        }
    }

    fn remove_tray(&self) {
        if !self.tray_added.get() {
            return;
        }
        let hwnd = self.hwnd.get();
        unsafe {
            if !hwnd.is_null() {
                win::KillTimer(hwnd, 2);
                let data = self.tray_data(hwnd);
                win::Shell_NotifyIconW(win::NIM_DELETE, &data);
            }
            let icon = self.tray_icon.get();
            if !icon.is_null() {
                win::DestroyIcon(icon);
                self.tray_icon.set(ptr::null_mut());
            }
        }
        self.tray_added.set(false);
        dlog("tray removed");
    }

    fn hide_to_tray(&self) {
        let hwnd = self.hwnd.get();
        if hwnd.is_null() {
            return;
        }
        unsafe {
            // Keep the WebView (and any running agent task) alive, only hide its output.
            if let Some(c) = *self.controller.borrow() {
                webview::controller_put_visible(c, false);
            }
            win::ShowWindow(hwnd, win::SW_HIDE);
        }
        dlog("hidden to tray");
    }

    fn show_from_tray(&self) {
        let hwnd = self.hwnd.get();
        if hwnd.is_null() {
            return;
        }
        unsafe {
            if win::IsIconic(hwnd) != 0 {
                win::ShowWindow(hwnd, win::SW_RESTORE);
            } else {
                win::ShowWindow(hwnd, win::SW_SHOW);
            }
            if let Some(c) = *self.controller.borrow() {
                webview::controller_put_visible(c, true);
            }
            self.update_bounds();
            win::SetForegroundWindow(hwnd);
        }
        self.send_window_state();
        dlog("shown from tray");
    }

    fn quit_from_tray(&self) {
        let hwnd = self.hwnd.get();
        if hwnd.is_null() {
            return;
        }
        self.quitting.set(true);
        self.remove_tray();
        unsafe {
            win::PostMessageW(hwnd, win::WM_CLOSE, 0, 0);
        }
    }

    fn show_tray_menu(&self, hwnd: win::HWND) {
        unsafe {
            let menu = win::CreatePopupMenu();
            if menu.is_null() {
                return;
            }
            let open = win::wide("打开 boundlss");
            let quit = win::wide("退出 boundlss");
            win::AppendMenuW(menu, win::MF_STRING, TRAY_CMD_OPEN as usize, open.as_ptr());
            win::AppendMenuW(menu, win::MF_SEPARATOR, 0, ptr::null());
            win::AppendMenuW(menu, win::MF_STRING, TRAY_CMD_EXIT as usize, quit.as_ptr());
            let mut pt = win::POINT::default();
            win::GetCursorPos(&mut pt);
            win::SetForegroundWindow(hwnd);
            let cmd = win::TrackPopupMenu(
                menu,
                win::TPM_RIGHTBUTTON | win::TPM_RETURNCMD | win::TPM_NONOTIFY,
                pt.x,
                pt.y,
                0,
                hwnd,
                ptr::null(),
            );
            win::DestroyMenu(menu);
            win::PostMessageW(hwnd, win::WM_NULL, 0, 0);
            if cmd == TRAY_CMD_OPEN || cmd == TRAY_CMD_EXIT {
                win::PostMessageW(hwnd, win::WM_COMMAND, cmd as usize & 0xFFFF, 0);
            }
        }
    }

    fn handle_window_control(&self, action: &str) {
        let hwnd = self.hwnd.get();
        if hwnd.is_null() {
            return;
        }
        match action {
            "minimize" => unsafe {
                win::ShowWindow(hwnd, win::SW_MINIMIZE);
            },
            "maximize" => unsafe {
                if win::IsZoomed(hwnd) != 0 {
                    win::ShowWindow(hwnd, win::SW_RESTORE);
                } else {
                    win::ShowWindow(hwnd, win::SW_MAXIMIZE);
                }
            },
            "close" => {
                unsafe {
                    win::PostMessageW(hwnd, win::WM_CLOSE, 0, 0);
                }
                return;
            }
            _ => {}
        }
        self.send_window_state();
    }

    fn begin_window_resize(&self, edge: &str) {
        let hwnd = self.hwnd.get();
        if hwnd.is_null() || unsafe { win::IsZoomed(hwnd) != 0 } {
            return;
        }
        let hit = match edge {
            "top" => win::HTTOP,
            "bottom" => win::HTBOTTOM,
            "left" => win::HTLEFT,
            "right" => win::HTRIGHT,
            "topLeft" => win::HTTOPLEFT,
            "topRight" => win::HTTOPRIGHT,
            "bottomLeft" => win::HTBOTTOMLEFT,
            "bottomRight" => win::HTBOTTOMRIGHT,
            _ => return,
        };
        unsafe {
            win::ReleaseCapture();
            win::SendMessageW(hwnd, win::WM_NCLBUTTONDOWN, hit as win::WPARAM, 0);
        }
    }

    fn begin_window_drag(&self) {
        let hwnd = self.hwnd.get();
        if hwnd.is_null() || unsafe { win::IsZoomed(hwnd) != 0 } {
            return;
        }
        unsafe {
            win::ReleaseCapture();
            win::SendMessageW(hwnd, win::WM_NCLBUTTONDOWN, win::HTCAPTION as win::WPARAM, 0);
        }
    }

    fn shutdown_webview(&self) {
        dlog("shutdown_webview enter");
        let controller = self.controller.borrow_mut().take();
        let core = self.core.borrow_mut().take();
        let env = self.env.borrow_mut().take();
        unsafe {
            if let Some(c) = controller {
                dlog("controller_close begin");
                webview::controller_close(c);
                dlog("controller_close end");
                win::com_release(c);
            }
            if let Some(c) = core {
                win::com_release(c);
            }
            if let Some(e) = env {
                win::com_release(e);
            }
            if let Some(h) = self.suspend_handler.borrow_mut().take() {
                win::com_release(h);
            }
        }
        dlog("shutdown_webview exit");
    }

    fn fail(&self, message: &str) {
        dlog(&format!("FAIL: {}", message));
        if self.smoke_path.is_some() {
            if !self.smoke_finished.get() {
                self.smoke_finished.set(true);
                self.smoke_ok.set(false);
                let report = format!(
                    "{{\"ok\":false,\"app\":\"boundlss\",\"version\":\"{}\",\"mode\":\"desktop-webview2\",\"error\":{}}}",
                    APP_VERSION,
                    json::quote(message)
                );
                if let Some(p) = &self.smoke_path {
                    let _ = fs::write(p, report.as_bytes());
                }
                let hwnd = self.hwnd.get();
                if !hwnd.is_null() {
                    unsafe {
                        win::PostMessageW(hwnd, win::WM_CLOSE, 0, 0);
                    }
                }
            }
            return;
        }
        let text = format!(
            "boundlss 无法打开内置界面：\n{}\n\n请确认系统已安装 Microsoft Edge WebView2 Runtime。",
            message
        );
        win::message_box(
            self.hwnd.get(),
            &text,
            "boundlss",
            win::MB_OK | win::MB_ICONERROR | win::MB_SETFOREGROUND,
        );
        let hwnd = self.hwnd.get();
        self.quitting.set(true);
        self.remove_tray();
        if !hwnd.is_null() {
            unsafe {
                win::PostMessageW(hwnd, win::WM_CLOSE, 0, 0);
            }
        }
    }

    fn on_nav_starting(self: &Rc<Self>, args: *mut c_void) {
        let uri = unsafe { webview::nav_starting_uri(args) };
        dlog(&format!("nav-starting {}", uri));
        if uri == "about:blank" {
            return;
        }
        let local = parse_http_url(&uri)
            .map(|(scheme, host, port)| {
                scheme == "http" && host == "127.0.0.1" && port == self.server.port
            })
            .unwrap_or(false);
        if !local {
            unsafe {
                webview::nav_starting_cancel(args, true);
            }
            open_external(&uri);
        }
    }

    fn on_nav_completed(self: &Rc<Self>, args: *mut c_void) {
        let success = unsafe { webview::nav_completed_success(args) };
        dlog(&format!("nav-completed success={}", success));
        if !success {
            let status = unsafe { webview::nav_completed_error(args) };
            self.fail(&format!("界面加载失败：{}", status));
            return;
        }
        crate::perf::startup_mark("webview:navigated");
        if self.smoke_path.is_none() {
            crate::perf::startup_persist();
        }
        if self.smoke_path.is_some() {
            let hwnd = self.hwnd.get();
            if !hwnd.is_null() {
                unsafe {
                    win::KillTimer(hwnd, 1);
                    win::SetTimer(hwnd, 1, 900, ptr::null_mut());
                }
            }
        }
    }

    fn on_new_window(self: &Rc<Self>, args: *mut c_void) {
        let uri = unsafe { webview::new_window_uri(args) };
        unsafe {
            webview::new_window_handled(args);
        }
        open_external(&uri);
    }

    fn on_web_message(self: &Rc<Self>, args: *mut c_void) {
        let message = unsafe {
            match webview::web_message_try_string(args) {
                Some(s) => s,
                None => {
                    let json_text = webview::web_message_as_json(args);
                    if json_text.is_empty() {
                        return;
                    }
                    // If an object was posted, wrap it as-is for field lookup.
                    json_text
                }
            }
        };
        if message.is_empty() {
            return;
        }
        let parsed = json::parse(&message).ok();
        let field = |name: &str| -> String {
            if let Some(Json::Obj(_)) = &parsed {
                parsed.as_ref().unwrap().str_field(name)
            } else {
                read_json_string_field(&message, name)
            }
        };
        let msg_type = field("type");
        match msg_type.as_str() {
            "window-control" => {
                self.handle_window_control(&field("action"));
            }
            "window-resize" => {
                self.begin_window_resize(&field("edge"));
            }
            "window-drag" => {
                self.begin_window_drag();
            }
            "window-ready" => {
                crate::perf::startup_mark("ui:ready");
                if self.smoke_path.is_none() {
                    crate::perf::startup_persist();
                }
                self.send_window_state();
            }
            "pick-folder" => {
                let request_id = field("requestId");
                let initial_path = field("initialPath");
                let hwnd = self.hwnd.get();
                let picked = pick_folder(hwnd, "选择工作区文件夹", &initial_path);
                let (canceled, path) = match picked {
                    Some(p) if !p.is_empty() => (false, p),
                    _ => (true, String::new()),
                };
                let payload = format!(
                    "{{\"type\":\"pick-folder-result\",\"requestId\":{},\"canceled\":{},\"path\":{}}}",
                    json::quote(&request_id),
                    if canceled { "true" } else { "false" },
                    json::quote(&path)
                );
                let core = *self.core.borrow();
                if let Some(core) = core {
                    unsafe {
                        webview::core_post_web_message_json(core, &payload);
                    }
                }
            }
            _ => {}
        }
    }

    fn on_context_menu(&self, args: *mut c_void) {
        unsafe {
            webview::filter_context_menu(args);
        }
    }

    fn on_timer(&self, timer_id: usize) {
        if timer_id == 2 {
            self.sync_tray_jobs();
            return;
        }
        if timer_id != 1 {
            return;
        }
        let hwnd = self.hwnd.get();
        if hwnd.is_null() {
            return;
        }
        unsafe {
            win::KillTimer(hwnd, 1);
        }
        if self.smoke_path.is_none() || self.smoke_finished.get() {
            return;
        }
        let core = match *self.core.borrow() {
            Some(c) => c,
            None => return,
        };
        dlog("timer fired, execute smoke script");
        let script = r#"(function(){try{var a=document.getElementById('app');var t=document.body?document.body.innerText.replace(/\s+/g,' ').trim():'';return JSON.stringify({title:document.title,ready:document.readyState,hasApp:!!a,children:a?a.children.length:0,text:t.slice(0,300),origin:location.origin});}catch(e){return JSON.stringify({error:String(e)});}})()"#;
        let ptr = self as *const AppState as usize;
        let handler = webview::make_completed_handler(webview::IID_EXECUTE_SCRIPT_COMPLETED, move |hr, result_ptr| {
            let app = unsafe { &*(ptr as *const AppState) };
            app.on_smoke_script_done(hr, result_ptr);
        });
        unsafe {
            webview::core_execute_script(core, script, handler);
        }
    }

    fn on_smoke_script_done(&self, hr: i32, result_ptr: *mut c_void) {
        dlog(&format!("smoke script done hr=0x{:08X} ptr={:?}", hr as u32, result_ptr));
        if hr < 0 {
            self.fail(&format!("执行界面检查脚本失败（HRESULT 0x{:08X}）", hr as u32));
            return;
        }
        let raw = unsafe { win::wide_ptr_str(result_ptr as win::LPCWSTR) };
        let core = match *self.core.borrow() {
            Some(c) => c,
            None => {
                self.fail("WebView2 尚未就绪");
                return;
            }
        };
        let title = unsafe { webview::core_document_title(core) };
        let source = unsafe { webview::core_source(core) };
        let version = self.env_version.borrow().clone();
        let has_app = raw.contains("\\\"hasApp\\\":true") || raw.contains("\"hasApp\":true");
        let has_error = raw.contains("\\\"error\\\":") || raw.contains("\"error\":");
        let passed = raw.contains("本地智能工作台") && has_app && !has_error;
        let duration_ms = self.smoke_start.elapsed().as_millis();
        let report = format!(
            "{{\"ok\":{},\"app\":\"boundlss\",\"version\":\"{}\",\"mode\":\"desktop-webview2\",\"webview2\":{},\"title\":{},\"source\":{},\"durationMs\":{},\"script\":{}}}",
            if passed { "true" } else { "false" },
            APP_VERSION,
            json::quote(&version),
            json::quote(&title),
            json::quote(&source),
            duration_ms,
            json::quote(&raw)
        );
        if let Some(p) = &self.smoke_path {
            let _ = fs::write(p, report.as_bytes());
        }
        self.smoke_ok.set(passed);
        self.smoke_finished.set(true);
        let hwnd = self.hwnd.get();
        if !hwnd.is_null() {
            unsafe {
                win::PostMessageW(hwnd, win::WM_CLOSE, 0, 0);
            }
        }
    }

    fn on_controller_created(self: &Rc<Self>, hr: i32, controller_ptr: *mut c_void) {
        crate::perf::startup_mark("webview:controller");
        dlog(&format!("controller created hr=0x{:08X} ptr={:?}", hr as u32, controller_ptr));
        if hr < 0 || controller_ptr.is_null() {
            self.fail(&format!(
                "创建 WebView2 控制器失败（HRESULT 0x{:08X}）",
                hr as u32
            ));
            return;
        }
        *self.controller.borrow_mut() = Some(controller_ptr);
        unsafe {
            win::com_addref(controller_ptr);
        }
        let hwnd = self.hwnd.get();
        let core = unsafe {
            let hr_vis = webview::controller_put_visible(controller_ptr, true);
            let hr_b = webview::controller_put_bounds(controller_ptr, win::RECT { left: 0, top: 0, right: 1360, bottom: 880 });
            let vis = webview::controller_get_visible(controller_ptr);
            let parent = webview::controller_parent_window(controller_ptr);
            let bounds = webview::controller_get_bounds(controller_ptr);
            dlog(&format!("controller init hr_vis=0x{:08X} hr_bounds=0x{:08X} visible={} parent={:?} bounds={:?} our_hwnd={:?}", hr_vis as u32, hr_b as u32, vis, parent, bounds, self.hwnd.get()));
            self.update_bounds();
            let core = webview::controller_core(controller_ptr);
            dlog(&format!("core ptr={:?} browser_pid={}", core, if core.is_null() { 0 } else { webview::core_browser_process_id(core) }));
            if !core.is_null() {
                *self.core.borrow_mut() = Some(core);
                webview::apply_settings(core);
                dlog("settings applied");
                let noop = webview::make_completed_handler(webview::IID_ADD_SCRIPT_COMPLETED, |_, _| {});
                let hr_script = webview::core_add_script_on_created(core, "window.__BOUNDLSS_DESKTOP__ = true;", noop);
                dlog(&format!("script added hr=0x{:08X}", hr_script as u32));

                let app = self.clone();
                let h = webview::make_event_handler(webview::IID_PROCESS_FAILED, move |_s, args| {
                    let kind = webview::process_failed_kind(args);
                    dlog(&format!("process-failed kind={}", kind));
                    let _ = &app;
                });
                let hr_ev = webview::core_add_process_failed(core, h);
                dlog(&format!("process-failed registered hr=0x{:08X}", hr_ev as u32));

                let app = self.clone();
                let h = webview::make_event_handler(webview::IID_NAV_STARTING, move |_s, args| {
                    app.on_nav_starting(args);
                });
                let hr_ev = webview::core_add_nav_starting(core, h);
                dlog(&format!("nav-starting registered hr=0x{:08X}", hr_ev as u32));

                let app = self.clone();
                let h = webview::make_event_handler(webview::IID_NAV_COMPLETED, move |_s, args| {
                    app.on_nav_completed(args);
                });
                let hr_ev = webview::core_add_nav_completed(core, h);
                dlog(&format!("nav-completed registered hr=0x{:08X}", hr_ev as u32));

                let app = self.clone();
                let h = webview::make_event_handler(webview::IID_WEB_MESSAGE, move |_s, args| {
                    app.on_web_message(args);
                });
                let hr_ev = webview::core_add_web_message(core, h);
                dlog(&format!("web-message registered hr=0x{:08X}", hr_ev as u32));

                let app = self.clone();
                let h = webview::make_event_handler(webview::IID_NEW_WINDOW, move |_s, args| {
                    app.on_new_window(args);
                });
                let hr_ev = webview::core_add_new_window(core, h);
                dlog(&format!("new-window registered hr=0x{:08X}", hr_ev as u32));

                let app = self.clone();
                let h = webview::make_event_handler(webview::IID_CONTEXT_MENU, move |_s, args| {
                    app.on_context_menu(args);
                });
                let hr_ev = webview::core_add_context_menu(core, h);
                dlog(&format!("context-menu registered hr=0x{:08X}", hr_ev as u32));
            }
            core
        };
        if core.is_null() {
            self.fail("无法获取 WebView2 核心对象");
            return;
        }
        let url = format!("http://127.0.0.1:{}/", self.server.port);
        dlog(&format!("navigating {}", url));
        let hr_nav = unsafe { webview::core_navigate(core, &url) };
        dlog(&format!("navigate called hr=0x{:08X}", hr_nav as u32));
        if !hwnd.is_null() {
            unsafe {
                webview::controller_move_focus(controller_ptr, 0);
            }
        }
    }
}

fn read_json_string_field(json_text: &str, field: &str) -> String {
    let key = format!("\"{}\":", field);
    let mut rest = match json_text.find(&key) {
        Some(i) => &json_text[i + key.len()..],
        None => return String::new(),
    };
    rest = rest.trim_start();
    if !rest.starts_with('"') {
        return String::new();
    }
    rest = &rest[1..];
    let mut out = String::new();
    let mut chars = rest.chars();
    while let Some(c) = chars.next() {
        if c == '"' {
            break;
        }
        if c != '\\' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('"') => out.push('"'),
            Some('\\') => out.push('\\'),
            Some('/') => out.push('/'),
            Some('b') => out.push('\u{0008}'),
            Some('f') => out.push('\u{000c}'),
            Some('n') => out.push('\n'),
            Some('r') => out.push('\r'),
            Some('t') => out.push('\t'),
            Some('u') => {
                let hex: String = chars.by_ref().take(4).collect();
                if let Ok(code) = u32::from_str_radix(&hex, 16) {
                    if let Some(ch) = char::from_u32(code) {
                        out.push(ch);
                    }
                }
            }
            Some(other) => out.push(other),
            None => break,
        }
    }
    out
}

fn parse_http_url(url: &str) -> Option<(String, String, u16)> {
    let scheme_end = url.find("://")?;
    let scheme = url[..scheme_end].to_ascii_lowercase();
    if scheme.is_empty() || !scheme.chars().all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '-' || c == '.') {
        return None;
    }
    let rest = &url[scheme_end + 3..];
    let authority_end = rest.find(|c| c == '/' || c == '?' || c == '#').unwrap_or(rest.len());
    let mut authority = &rest[..authority_end];
    if let Some(at) = authority.rfind('@') {
        authority = &authority[at + 1..];
    }
    if authority.is_empty() {
        return None;
    }
    let (host, port) = if authority.starts_with('[') {
        let end = authority.find(']')?;
        let host = authority[1..end].to_ascii_lowercase();
        let after = &authority[end + 1..];
        let port = if let Some(p) = after.strip_prefix(':') {
            p.parse::<u16>().ok()?
        } else if after.is_empty() {
            if scheme == "https" { 443 } else { 80 }
        } else {
            return None;
        };
        (host, port)
    } else if let Some(colon) = authority.rfind(':') {
        let host = authority[..colon].to_ascii_lowercase();
        let port = authority[colon + 1..].parse::<u16>().ok()?;
        (host, port)
    } else {
        let host = authority.to_ascii_lowercase();
        let port = if scheme == "https" { 443 } else { 80 };
        (host, port)
    };
    if host.is_empty() {
        return None;
    }
    Some((scheme, host, port))
}

fn open_external(url: &str) {
    let lower = url.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return;
    }
    let op = win::wide("open");
    let u = win::wide(url);
    unsafe {
        win::ShellExecuteW(ptr::null_mut(), op.as_ptr(), u.as_ptr(), ptr::null(), ptr::null(), win::SW_SHOWNORMAL);
    }
}

unsafe extern "system" fn browse_callback(hwnd: win::HWND, msg: u32, _lparam: isize, lpdata: isize) -> i32 {
    if msg == win::BFFM_INITIALIZED && lpdata != 0 {
        let ptr = lpdata as win::LPCWSTR;
        if !ptr.is_null() && *ptr != 0 {
            win::SendMessageW(hwnd, win::BFFM_SETSELECTIONW as u32, 1, lpdata);
        }
    }
    0
}

pub(crate) fn pick_folder(owner: win::HWND, title: &str, initial: &str) -> Option<String> {
    let title_w = win::wide(title);
    let initial_w = if initial.is_empty() { Vec::new() } else { win::wide(initial) };
    let mut display = [0u16; 260];
    let initial_ptr = if initial_w.is_empty() {
        0isize
    } else {
        initial_w.as_ptr() as isize
    };
    let mut bi = win::BROWSEINFOW {
        hwndOwner: owner,
        pidlRoot: ptr::null_mut(),
        pszDisplayName: display.as_mut_ptr(),
        lpszTitle: title_w.as_ptr(),
        ulFlags: win::BIF_RETURNONLYFSDIRS | win::BIF_NEWDIALOGSTYLE | win::BIF_EDITBOX,
        lpfn: Some(browse_callback),
        lParam: initial_ptr,
        iImage: 0,
    };
    unsafe {
        let pidl = win::SHBrowseForFolderW(&mut bi);
        if pidl.is_null() {
            return None;
        }
        let mut path_buf = [0u16; 1024];
        let ok = win::SHGetPathFromIDListW(pidl, path_buf.as_mut_ptr());
        win::CoTaskMemFree(pidl);
        if ok == 0 {
            return None;
        }
        let path = win::from_wide_buf(&path_buf);
        if path.is_empty() {
            None
        } else {
            Some(path)
        }
    }
}

fn apply_white_chrome(hwnd: win::HWND) {
    unsafe {
        let light: i32 = 0;
        win::DwmSetWindowAttribute(hwnd, win::DWMWA_USE_IMMERSIVE_DARK_MODE, &light as *const i32 as *const c_void, 4);
        let corner: i32 = win::DWMWCP_ROUND;
        win::DwmSetWindowAttribute(hwnd, win::DWMWA_WINDOW_CORNER_PREFERENCE, &corner as *const i32 as *const c_void, 4);
        let border: i32 = win::DWMWA_COLOR_NONE;
        win::DwmSetWindowAttribute(hwnd, win::DWMWA_BORDER_COLOR, &border as *const i32 as *const c_void, 4);
        let white: i32 = 0x00FFFFFF;
        win::DwmSetWindowAttribute(hwnd, win::DWMWA_CAPTION_COLOR, &white as *const i32 as *const c_void, 4);
        win::DwmSetWindowAttribute(hwnd, win::DWMWA_TEXT_COLOR, &white as *const i32 as *const c_void, 4);
    }
}

fn fill_white(hwnd: win::HWND, hdc: win::HDC) {
    unsafe {
        let mut rect = win::RECT::default();
        win::GetClientRect(hwnd, &mut rect);
        let brush = win::CreateSolidBrush(0x00FFFFFF);
        if !brush.is_null() {
            win::FillRect(hdc, &rect, brush);
            win::DeleteObject(brush);
        }
    }
}

fn start_webview(app: Rc<AppState>) {
    dlog("start_webview enter");
    let user_data = {
        let base = win::known_folder(win::CSIDL_LOCAL_APPDATA);
        let mut p = PathBuf::from(base);
        p.push("boundlss");
        p.push(if app.smoke_path.is_some() { "WebView2-smoke" } else { "WebView2" });
        p
    };
    if let Err(e) = fs::create_dir_all(&user_data) {
        app.fail(&format!("无法创建 WebView2 用户目录：{}", e));
        return;
    }
    let loader = match webview::load_loader() {
        Ok(l) => l,
        Err(e) => {
            app.fail(&e);
            return;
        }
    };
    let app_cb = app.clone();
    let handler = webview::make_completed_handler(webview::IID_ENV_COMPLETED, move |hr, env_ptr| {
        crate::perf::startup_mark("webview:env");
        dlog(&format!("env completed hr=0x{:08X} ptr={:?}", hr as u32, env_ptr));
        if hr < 0 || env_ptr.is_null() {
            app_cb.fail(&format!(
                "创建 WebView2 环境失败（HRESULT 0x{:08X}）",
                hr as u32
            ));
            return;
        }
        *app_cb.env.borrow_mut() = Some(env_ptr);
        unsafe {
            win::com_addref(env_ptr);
        }
        dlog("before browser version");
        let version = unsafe { webview::environment_browser_version(env_ptr) };
        dlog(&format!("browser version={}", version));
        *app_cb.env_version.borrow_mut() = version;
        let app_ctrl = app_cb.clone();
        let ch = webview::make_completed_handler(webview::IID_CONTROLLER_COMPLETED, move |hr2, controller_ptr| {
            app_ctrl.on_controller_created(hr2, controller_ptr);
        });
        let hwnd = app_cb.hwnd.get();
        let hr2 = unsafe { webview::environment_create_controller(env_ptr, hwnd, ch) };
        if hr2 < 0 {
            app_cb.fail(&format!(
                "创建 WebView2 控制器失败（HRESULT 0x{:08X}）",
                hr2 as u32
            ));
        }
    });
    dlog("calling create_environment");
    if let Err(e) = webview::create_environment(&loader, &user_data.to_string_lossy(), handler) {
        app.fail(&e);
    }
    dlog("start_webview exit");
}

unsafe extern "system" fn wndproc(hwnd: win::HWND, msg: u32, wparam: win::WPARAM, lparam: win::LPARAM) -> win::LRESULT {
    if msg == win::WM_NCCREATE {
        let cs = &*(lparam as *const win::CREATESTRUCTW);
        win::SetWindowLongPtrW(hwnd, win::GWLP_USERDATA, cs.lpCreateParams as isize);
    }
    let state_ptr = win::GetWindowLongPtrW(hwnd, win::GWLP_USERDATA) as *const AppState;
    if state_ptr.is_null() {
        return win::DefWindowProcW(hwnd, msg, wparam, lparam);
    }
    let app = &*state_ptr;
    let taskbar_msg = app.taskbar_created_msg.get();
    if taskbar_msg != 0 && msg == taskbar_msg {
        dlog("taskbar recreated, re-add tray icon");
        app.remove_tray();
        app.install_tray(hwnd);
        return 0;
    }
    match msg {
        win::WM_CREATE => {
            dlog("WM_CREATE");
            app.hwnd.set(hwnd);
            apply_white_chrome(hwnd);
            let hinst = win::GetModuleHandleW(ptr::null());
            let icon = win::LoadIconW(hinst, 101 as win::LPCWSTR);
            if !icon.is_null() {
                win::SendMessageW(hwnd, win::WM_SETICON, 1, icon as isize);
                win::SendMessageW(hwnd, win::WM_SETICON, 0, icon as isize);
            }
            app.install_tray(hwnd);
            0
        }
        win::WM_ERASEBKGND => {
            fill_white(hwnd, wparam as win::HDC);
            1
        }
        win::WM_PAINT => {
            dlog("WM_PAINT");
            let mut ps = win::PAINTSTRUCT::default();
            let _hdc = win::BeginPaint(hwnd, &mut ps);
            fill_white(hwnd, ps.hdc);
            win::EndPaint(hwnd, &ps);
            0
        }
        win::WM_SIZE => {
            dlog("WM_SIZE");
            let controller = *app.controller.borrow();
            if let Some(c) = controller {
                if wparam as usize == win::SIZE_MINIMIZED {
                    unsafe {
                        webview::controller_put_visible(c, false);
                        if !app.suspended.get() {
                            if let Some(core) = *app.core.borrow() {
                                // Lower memory target before suspending the WebView2 browser process.
                                webview::core_set_memory_low(core, true);
                                let mut slot = app.suspend_handler.borrow_mut();
                                if slot.is_none() {
                                    *slot = Some(webview::make_completed_handler(
                                        webview::IID_TRY_SUSPEND_COMPLETED,
                                        |_, _| {},
                                    ));
                                }
                                let noop = slot.unwrap();
                                if webview::core_try_suspend(core, noop) {
                                    app.suspended.set(true);
                                }
                            }
                        }
                    }
                } else {
                    unsafe {
                        if app.suspended.get() {
                            if let Some(core) = *app.core.borrow() {
                                webview::core_resume(core);
                                webview::core_set_memory_low(core, false);
                            }
                            app.suspended.set(false);
                        }
                        webview::controller_put_visible(c, true);
                    }
                    app.update_bounds();
                }
            }
            app.send_window_state();
            0
        }
        win::WM_TIMER => {
            app.on_timer(wparam);
            0
        }
        win::WM_ACTIVATE => {
            apply_white_chrome(hwnd);
            win::DefWindowProcW(hwnd, msg, wparam, lparam)
        }
        win::WM_DPICHANGED => {
            if lparam != 0 {
                let suggested = &*(lparam as *const win::RECT);
                win::SetWindowPos(
                    hwnd,
                    ptr::null_mut(),
                    suggested.left,
                    suggested.top,
                    suggested.width(),
                    suggested.height(),
                    win::SWP_NOZORDER | win::SWP_NOACTIVATE,
                );
                apply_white_chrome(hwnd);
            }
            0
        }
        win::WM_GETMINMAXINFO => {
            let mmi = &mut *(lparam as *mut win::MINMAXINFO);
            let dpi = win::GetDpiForWindow(hwnd);
            let scale = if dpi >= 96 { dpi as f64 / 96.0 } else { 1.0 };
            mmi.ptMinTrackSize.x = (980.0 * scale).round() as i32;
            mmi.ptMinTrackSize.y = (640.0 * scale).round() as i32;
            let monitor = win::MonitorFromWindow(hwnd, win::MONITOR_DEFAULTTONEAREST);
            let mut mi = win::MONITORINFO {
                cbSize: std::mem::size_of::<win::MONITORINFO>() as u32,
                ..Default::default()
            };
            if win::GetMonitorInfoW(monitor, &mut mi) != 0 {
                mmi.ptMaxPosition.x = mi.rcWork.left - mi.rcMonitor.left;
                mmi.ptMaxPosition.y = mi.rcWork.top - mi.rcMonitor.top;
                mmi.ptMaxSize.x = mi.rcWork.width();
                mmi.ptMaxSize.y = mi.rcWork.height();
                mmi.ptMaxTrackSize.x = mi.rcWork.width();
                mmi.ptMaxTrackSize.y = mi.rcWork.height();
            }
            0
        }
        win::WM_NCCALCSIZE => {
            if wparam != 0 {
                0
            } else {
                win::DefWindowProcW(hwnd, msg, wparam, lparam)
            }
        }
        win::WM_NCHITTEST => {
            if win::IsZoomed(hwnd) != 0 {
                return win::HTCLIENT;
            }
            let mut pt = win::POINT::default();
            let mut rect = win::RECT::default();
            win::GetCursorPos(&mut pt);
            win::GetWindowRect(hwnd, &mut rect);
            let border = 6;
            let left = pt.x < rect.left + border;
            let right = pt.x >= rect.right - border;
            let top = pt.y < rect.top + border;
            let bottom = pt.y >= rect.bottom - border;
            if top && left {
                win::HTTOPLEFT
            } else if top && right {
                win::HTTOPRIGHT
            } else if bottom && left {
                win::HTBOTTOMLEFT
            } else if bottom && right {
                win::HTBOTTOMRIGHT
            } else if left {
                win::HTLEFT
            } else if right {
                win::HTRIGHT
            } else if top {
                win::HTTOP
            } else if bottom {
                win::HTBOTTOM
            } else {
                win::HTCLIENT
            }
        }
        win::WM_CLOSE => {
            dlog("WM_CLOSE");
            if app.smoke_path.is_some() || app.quitting.get() {
                app.remove_tray();
                app.shutdown_webview();
                dlog("webview shutdown done");
                win::DestroyWindow(hwnd);
            } else {
                // 类似 DeepSeek Harness：点关闭只收起窗口，后台继续运行，托盘菜单可退出。
                app.hide_to_tray();
            }
            0
        }
        WM_TRAY_CALLBACK => {
            let ev = (lparam as u32) & 0xFFFF;
            if ev == win::WM_RBUTTONUP || ev == win::WM_CONTEXTMENU {
                app.show_tray_menu(hwnd);
            } else if ev == win::WM_LBUTTONUP || ev == win::WM_LBUTTONDBLCLK {
                app.show_from_tray();
            }
            0
        }
        WM_SHOW_FROM_TRAY => {
            app.show_from_tray();
            0
        }
        win::WM_COMMAND => {
            let id = (wparam & 0xFFFF) as i32;
            if id == TRAY_CMD_OPEN {
                app.show_from_tray();
                0
            } else if id == TRAY_CMD_EXIT {
                app.quit_from_tray();
                0
            } else {
                win::DefWindowProcW(hwnd, msg, wparam, lparam)
            }
        }
        win::WM_DESTROY => {
            dlog("WM_DESTROY");
            app.remove_tray();
            win::PostQuitMessage(0);
            0
        }
        _ => win::DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

fn run_main_window(server: LocalServer, smoke_path: Option<String>, start_hidden: bool) -> Result<bool, String> {
    let is_smoke = smoke_path.is_some();
    let server = std::sync::Arc::new(server);
    let app = Rc::new(AppState {
        server: server.clone(),
        hwnd: Cell::new(ptr::null_mut()),
        controller: RefCell::new(None),
        core: RefCell::new(None),
        env: RefCell::new(None),
        env_version: RefCell::new(String::new()),
        smoke_path: smoke_path.map(PathBuf::from),
        smoke_start: Instant::now(),
        smoke_finished: Cell::new(false),
        smoke_ok: Cell::new(false),
        suspended: Cell::new(false),
        suspend_handler: RefCell::new(None),
        quitting: Cell::new(false),
        tray_added: Cell::new(false),
        tray_icon: Cell::new(ptr::null_mut()),
        taskbar_created_msg: Cell::new(0),
        tray_tip: RefCell::new(String::new()),
        last_finished_counter: Cell::new(0),
    });

    unsafe {
        let hr = win::CoInitializeEx(ptr::null_mut(), 0x2);
        let _ = hr;
        let hinstance = win::GetModuleHandleW(ptr::null());
        let class_w = win::wide(CLASS_NAME);
        let cursor = win::LoadCursorW(ptr::null_mut(), win::IDC_ARROW as win::LPCWSTR);
        let icon = win::LoadIconW(hinstance, 101 as win::LPCWSTR);
        let wc = win::WNDCLASSEXW {
            cbSize: std::mem::size_of::<win::WNDCLASSEXW>() as u32,
            style: 0x0002 | 0x0001, // CS_HREDRAW | CS_VREDRAW
            lpfnWndProc: Some(wndproc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: hinstance,
            hIcon: icon,
            hCursor: cursor,
            hbrBackground: ptr::null_mut(),
            lpszMenuName: ptr::null(),
            lpszClassName: class_w.as_ptr(),
            hIconSm: icon,
        };
        let atom = win::RegisterClassExW(&wc);
        if atom == 0 {
            let err = win::GetLastError();
            let _ = win::CoUninitialize();
            return Err(format!("注册窗口类失败（Win32 错误 {}）", err));
        }

        let mut work = win::RECT::default();
        win::SystemParametersInfoW(0x0030 /* SPI_GETWORKAREA */, 0, &mut work as *mut win::RECT as *mut c_void, 0);
        let width = 1360i32;
        let height = 880i32;
        let x = work.left + (work.width() - width) / 2;
        let y = work.top + (work.height() - height) / 2;
        let title = win::wide("boundlss");
        let taskbar_created = win::wide("TaskbarCreated");
        app.taskbar_created_msg
            .set(win::RegisterWindowMessageW(taskbar_created.as_ptr()));
        let hwnd = win::CreateWindowExW(
            win::WS_EX_APPWINDOW,
            class_w.as_ptr(),
            title.as_ptr(),
            win::WS_POPUP | win::WS_THICKFRAME | win::WS_MINIMIZEBOX | win::WS_MAXIMIZEBOX | win::WS_CLIPSIBLINGS,
            x,
            y,
            width,
            height,
            ptr::null_mut(),
            ptr::null_mut(),
            hinstance,
            Rc::as_ptr(&app) as *mut c_void,
        );
        if hwnd.is_null() {
            let err = win::GetLastError();
            let _ = win::CoUninitialize();
            return Err(format!("创建窗口失败（Win32 错误 {}）", err));
        }
        app.hwnd.set(hwnd);
        crate::perf::startup_mark("window:created");
        if crate::perf::shared_mailbox_ready() {
            let hwnd_addr = hwnd as usize;
            let _ = thread::Builder::new()
                .name("boundlss-hot-wake".to_string())
                .spawn(move || {
                    crate::perf::watch_wake_mailbox(move |_opcode, _seq, _req_id| {
                        win::PostMessageW(hwnd_addr as win::HWND, WM_SHOW_FROM_TRAY, 0, 0);
                    });
                });
        }
        // Kick off WebView2 environment/controller creation before ShowWindow/UpdateWindow.
        // The native ShowWindow call was measured to block for hundreds of milliseconds on this
        // Win11 shell; starting WebView2 first lets environment startup overlap that wait and
        // cuts time-to-ready by roughly 0.7-1.0s compared with showing the window first.
        start_webview(app.clone());
        crate::perf::startup_mark("webview:started");
        apply_white_chrome(hwnd);
        crate::perf::startup_mark("window:chrome");
        if start_hidden && !is_smoke {
            // Resident prewarmed mode: window stays hidden in tray while WebView loads;
            // a later launch wakes it through the 64-byte shared mailbox instead of CreateProcess.
            crate::perf::startup_mark("window:hidden_prewarmed");
            dlog("started hidden to tray with prewarmed WebView2");
        } else {
            win::ShowWindow(hwnd, win::SW_SHOW);
            crate::perf::startup_mark("window:shown");
            win::UpdateWindow(hwnd);
            crate::perf::startup_mark("window:visible");
        }
        crate::perf::startup_mark("message_loop");

        let mut msg = win::MSG::default();
        dlog("message loop start");
        loop {
            let r = win::GetMessageW(&mut msg, ptr::null_mut(), 0, 0);
            if r <= 0 {
                dlog(&format!("message loop exit r={}", r));
                break;
            }
            win::TranslateMessage(&msg);
            win::DispatchMessageW(&msg);
        }
        dlog("message loop ended");
        app.remove_tray();
        app.shutdown_webview();
        server.shutdown();
        win::CoUninitialize();
        dlog("run_main_window end");
    }
    Ok(app.smoke_ok.get() || app.smoke_path.is_none())
}

fn focus_existing_instance() {
    unsafe {
        let class_w = win::wide(CLASS_NAME);
        let mut hwnd = win::FindWindowW(class_w.as_ptr(), ptr::null());
        if hwnd.is_null() {
            let title = win::wide("boundlss");
            hwnd = win::FindWindowW(ptr::null(), title.as_ptr());
        }
        if !hwnd.is_null() {
            // Hidden-to-tray window: ask the running instance to show itself, and
            // grant foreground activation since this second launch was user-initiated.
            win::AllowSetForegroundWindow(0xFFFFFFFF);
            win::PostMessageW(hwnd, WM_SHOW_FROM_TRAY, 0, 0);
            win::ShowWindow(hwnd, win::SW_RESTORE);
            win::SetForegroundWindow(hwnd);
        }
    }
}

fn write_error_report(path: &str, message: &str) {
    let report = format!(
        "{{\"ok\":false,\"error\":{}}}",
        json::quote(message)
    );
    let _ = fs::write(path, report.as_bytes());
}

pub fn main_entry() -> i32 {
    crate::perf::startup_mark("entry");
    crate::perf::prewarm();
    let args: Vec<String> = std::env::args().collect();
    let mut mode = "app";
    let mut arg_path = String::new();
    let mut requested_port: Option<i32> = None;
    let mut start_hidden = false;
    let mut i = 1usize;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "--background" || a == "--tray" {
            start_hidden = true;
            i += 1;
        } else if a == "--smoke-test" && i + 1 < args.len() {
            mode = "smoke";
            arg_path = args[i + 1].clone();
            i += 2;
        } else if a == "--server-only" && i + 1 < args.len() {
            mode = "server";
            arg_path = args[i + 1].clone();
            i += 2;
            if i < args.len() {
                if let Ok(parsed) = args[i].parse::<i32>() {
                    requested_port = Some(parsed);
                    i += 1;
                }
            }
        } else if a == "--port" && i + 1 < args.len() {
            if let Ok(parsed) = args[i + 1].parse::<i32>() {
                requested_port = Some(parsed);
            }
            i += 2;
        } else {
            i += 1;
        }
    }

    if mode == "server" {
        // Isolate tool audit/job data in the caller-provided temp folder unless explicitly overridden.
        if std::env::var_os("BOUNDLSS_DATA_DIR").is_none() {
            let base = std::path::Path::new(&arg_path)
                .parent()
                .map(|p| p.join("boundlss-data"))
                .unwrap_or_else(|| PathBuf::from("boundlss-data"));
            let _ = fs::create_dir_all(&base);
            std::env::set_var("BOUNDLSS_DATA_DIR", &base);
        }
        crate::mcp::startup_sync();
        let port = requested_port.filter(|p| *p >= 0).unwrap_or(0) as u16;
        match LocalServer::new(port, true) {
            Ok(server) => {
                if let Err(e) = fs::write(&arg_path, server.port.to_string()) {
                    let _ = fs::write(format!("{}.error", arg_path), e.to_string());
                    return 1;
                }
                loop {
                    thread::sleep(Duration::from_secs(3600));
                }
            }
            Err(e) => {
                let _ = fs::write(format!("{}.error", arg_path), e.to_string());
                return 1;
            }
        }
    }

    if mode == "smoke" {
        let server = match LocalServer::new(0, true) {
            Ok(s) => s,
            Err(e) => {
                write_error_report(&arg_path, &e.to_string());
                return 1;
            }
        };
        match run_main_window(server, Some(arg_path.clone()), false) {
            Ok(true) => return 0,
            Ok(false) => return 1,
            Err(e) => {
                write_error_report(&arg_path, &e);
                return 1;
            }
        }
    }

    // Single-instance guard (same mutex name as the C# app).
    let mutex_name = win::wide("Local\\boundlss.desktop.v1");
    let mutex = unsafe { win::CreateMutexW(ptr::null_mut(), 1, mutex_name.as_ptr()) };
    let last_err = unsafe { win::GetLastError() };
    if last_err == win::ERROR_ALREADY_EXISTS {
        // Prefer the shared-memory mailbox: the resident process wakes via WaitOnAddress and
        // shows the already-warm window (no window enumeration or WebView creation).
        let woke = crate::perf::wake_existing_instance();
        if !woke {
            focus_existing_instance();
        }
        if !mutex.is_null() {
            unsafe {
                win::CloseHandle(mutex);
            }
        }
        return 0;
    }
    crate::perf::startup_mark("single_instance");

    if let Err(e) = crate::perf::init_shared_mailbox() {
        dlog(&format!("shared mailbox init failed: {}", e));
    }
    crate::perf::startup_mark("hot_mailbox");

    crate::mcp::startup_sync();
    crate::perf::startup_mark("mcp_sync");
    let server = match requested_port.filter(|p| *p >= 0) {
        Some(port) => match LocalServer::new(port as u16, false) {
            Ok(s) => s,
            Err(e) => {
                win::message_box(
                    ptr::null_mut(),
                    &format!("boundlss 启动失败：{}", e),
                    "boundlss",
                    win::MB_OK | win::MB_ICONERROR | win::MB_SETFOREGROUND,
                );
                return 1;
            }
        },
        None => {
            let mut last_error: Option<std::io::Error> = None;
            let mut bound: Option<LocalServer> = None;
            for candidate in PORT_CANDIDATES {
                match LocalServer::new(candidate, false) {
                    Ok(s) => {
                        bound = Some(s);
                        last_error = None;
                        break;
                    }
                    Err(e) => last_error = Some(e),
                }
            }
            match bound {
                Some(s) => s,
                None => {
                    let detail = last_error
                        .map(|e| format!("（{}）", e))
                        .unwrap_or_default();
                    win::message_box(
                        ptr::null_mut(),
                        &format!("本地界面端口均被占用，无法启动 boundlss。{}", detail),
                        "boundlss",
                        win::MB_OK | win::MB_ICONERROR | win::MB_SETFOREGROUND,
                    );
                    return 1;
                }
            }
        }
    };

    crate::perf::startup_mark("server_ready");
    let result = run_main_window(server, None, start_hidden);
    if !mutex.is_null() {
        unsafe {
            win::CloseHandle(mutex);
        }
    }
    match result {
        Ok(_) => 0,
        Err(e) => {
            win::message_box(
                ptr::null_mut(),
                &format!("boundlss 启动失败：{}", e),
                "boundlss",
                win::MB_OK | win::MB_ICONERROR | win::MB_SETFOREGROUND,
            );
            1
        }
    }
}