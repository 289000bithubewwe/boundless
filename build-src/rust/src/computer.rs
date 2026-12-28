//! Native Windows desktop-computer operator compiled into the boundlss Rust core.
//!
//! Capabilities mirror the `computer-operator` workflow without any external runtime:
//! enumerate applications/windows, inspect Win32 control trees, capture a window to a
//! PNG artifact, activate windows, and drive mouse/keyboard input through `SendInput`.
//! Coordinates accepted from the model are always normalized to 0..1000 relative to the
//! target window rectangle; refs come from the most recent `state` snapshot.

#![allow(non_snake_case, non_camel_case_types)]

use crate::json::Json;
use crate::win::{self, BOOL, DWORD, HANDLE, HWND, LPARAM, LRESULT, RECT, UINT, WPARAM, WNDENUMPROC};
use std::collections::HashMap;
use std::ffi::c_void;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const SW_RESTORE: i32 = 9;
const GWL_STYLE: i32 = -16;
const WS_VISIBLE: isize = 0x1000_0000;
const WM_GETTEXT: UINT = 0x000D;
const WM_SETTEXT: UINT = 0x000C;
const SMTO_ABORTIFHUNG: UINT = 0x0002;
const PROCESS_QUERY_LIMITED_INFORMATION: DWORD = 0x1000;
const PW_RENDERFULLCONTENT: UINT = 0x0000_0002;
const SRCCOPY: DWORD = 0x00CC_0020;
const HALFTONE: i32 = 4;
const DIB_RGB_COLORS: UINT = 0;
const BI_RGB: DWORD = 0;
const INPUT_MOUSE: u32 = 0;
const INPUT_KEYBOARD: u32 = 1;
const KEYEVENTF_KEYUP: u32 = 0x0002;
const KEYEVENTF_UNICODE: u32 = 0x0004;
const MOUSEEVENTF_LEFTDOWN: u32 = 0x0002;
const MOUSEEVENTF_LEFTUP: u32 = 0x0004;
const MOUSEEVENTF_RIGHTDOWN: u32 = 0x0008;
const MOUSEEVENTF_RIGHTUP: u32 = 0x0010;
const MOUSEEVENTF_MIDDLEDOWN: u32 = 0x0020;
const MOUSEEVENTF_MIDDLEUP: u32 = 0x0040;
const MOUSEEVENTF_WHEEL: u32 = 0x0800;
const WHEEL_DELTA: i32 = 120;
const MAX_ELEMENTS: usize = 120;
const MAX_SHOT_EDGE: i32 = 1600;

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct BITMAPINFOHEADER {
    biSize: u32,
    biWidth: i32,
    biHeight: i32,
    biPlanes: u16,
    biBitCount: u16,
    biCompression: u32,
    biSizeImage: u32,
    biXPelsPerMeter: i32,
    biYPelsPerMeter: i32,
    biClrUsed: u32,
    biClrImportant: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct BITMAPINFO {
    bmiHeader: BITMAPINFOHEADER,
    bmiColors: [u32; 3],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct MOUSEINPUT {
    dx: i32,
    dy: i32,
    mouseData: u32,
    dwFlags: u32,
    time: u32,
    dwExtraInfo: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct KEYBDINPUT {
    wVk: u16,
    wScan: u16,
    dwFlags: u32,
    time: u32,
    dwExtraInfo: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct HARDWAREINPUT {
    uMsg: u32,
    wParamL: u16,
    wParamH: u16,
}

#[repr(C)]
#[derive(Clone, Copy)]
union INPUT_U {
    mi: MOUSEINPUT,
    ki: KEYBDINPUT,
    hi: HARDWAREINPUT,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct INPUT {
    r#type: u32,
    u: INPUT_U,
}

#[link(name = "user32")]
extern "system" {
    fn EnumChildWindows(hwndParent: HWND, lpEnumFunc: Option<WNDENUMPROC>, lParam: LPARAM) -> BOOL;
    fn IsWindow(hwnd: HWND) -> BOOL;
    fn IsWindowEnabled(hwnd: HWND) -> BOOL;
    fn IsIconic(hwnd: HWND) -> BOOL;
    fn BringWindowToTop(hwnd: HWND) -> BOOL;
    fn GetForegroundWindow() -> HWND;
    fn SendMessageTimeoutW(
        hwnd: HWND,
        Msg: UINT,
        wParam: WPARAM,
        lParam: LPARAM,
        fuFlags: UINT,
        uTimeout: UINT,
        lpdwResult: *mut usize,
    ) -> LRESULT;
    fn SendInput(cInputs: UINT, pInputs: *const INPUT, cbSize: i32) -> UINT;
    fn MapVirtualKeyW(uCode: UINT, uMapType: UINT) -> UINT;
    fn SetCursorPos(X: i32, Y: i32) -> BOOL;
    fn PrintWindow(hwnd: HWND, hdcBlt: win::HDC, nFlags: UINT) -> BOOL;
}

#[link(name = "gdi32")]
extern "system" {
    fn GetDIBits(
        hdc: win::HDC,
        hbm: win::HBITMAP,
        start: UINT,
        cLines: UINT,
        lpvBits: *mut c_void,
        lpbmi: *mut BITMAPINFO,
        usage: UINT,
    ) -> i32;
    fn SetStretchBltMode(hdc: win::HDC, mode: i32) -> i32;
}

#[link(name = "kernel32")]
extern "system" {
    fn OpenProcess(dwDesiredAccess: DWORD, bInheritHandle: BOOL, dwProcessId: DWORD) -> HANDLE;
    fn QueryFullProcessImageNameW(
        hProcess: HANDLE,
        dwFlags: DWORD,
        lpExeName: win::LPWSTR,
        lpdwSize: *mut DWORD,
    ) -> BOOL;
}

#[derive(Clone)]
struct ElementRef {
    hwnd: usize,
    rect: RECT,
}

struct ScreenState {
    last_window: Option<usize>,
    elements: HashMap<String, ElementRef>,
}

static STATE: OnceLock<Mutex<Option<ScreenState>>> = OnceLock::new();

fn state_mutex() -> &'static Mutex<Option<ScreenState>> {
    STATE.get_or_init(|| Mutex::new(Some(ScreenState { last_window: None, elements: HashMap::new() })))
}

fn lock_state() -> MutexGuard<'static, Option<ScreenState>> {
    state_mutex().lock().unwrap_or_else(|e| e.into_inner())
}

fn ok_obj(pairs: Vec<(&str, Json)>) -> Json {
    let mut items = vec![("ok", Json::Bool(true))];
    items.extend(pairs);
    Json::obj(items)
}

fn err_json(code: &str, message: &str) -> Json {
    Json::obj(vec![
        ("ok", Json::Bool(false)),
        ("code", Json::Str(code.to_string())),
        ("error", Json::Str(message.to_string())),
    ])
}

fn num_arg(p: &Json, keys: &[&str]) -> Option<f64> {
    for k in keys {
        match p.get(k) {
            Some(Json::Num(n)) if n.is_finite() => return Some(*n),
            Some(Json::Str(s)) => {
                if let Ok(n) = s.trim().parse::<f64>() {
                    if n.is_finite() {
                        return Some(n);
                    }
                }
            }
            _ => {}
        }
    }
    None
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn class_name_of(hwnd: HWND) -> String {
    let mut buf = [0u16; 256];
    let n = unsafe { win::GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
    if n <= 0 {
        String::new()
    } else {
        String::from_utf16_lossy(&buf[..n as usize])
    }
}

fn caption_of(hwnd: HWND) -> String {
    let mut buf = [0u16; 512];
    let n = unsafe { win::GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
    if n > 0 && (n as usize) < buf.len() {
        return String::from_utf16_lossy(&buf[..n as usize]);
    }
    String::new()
}

fn control_text(hwnd: HWND) -> String {
    let mut buf = [0u16; 1024];
    let mut result: usize = 0;
    let ok = unsafe {
        SendMessageTimeoutW(
            hwnd,
            WM_GETTEXT,
            buf.len() as WPARAM,
            buf.as_mut_ptr() as LPARAM,
            SMTO_ABORTIFHUNG,
            40,
            &mut result,
        )
    };
    if ok != 0 && result > 0 {
        let n = result.min(buf.len() - 1);
        return String::from_utf16_lossy(&buf[..n]);
    }
    caption_of(hwnd)
}

fn window_rect(hwnd: HWND) -> Option<RECT> {
    let mut r = RECT::default();
    let ok = unsafe { win::GetWindowRect(hwnd, &mut r) };
    if ok == 0 {
        return None;
    }
    if r.width() <= 0 || r.height() <= 0 {
        return None;
    }
    Some(r)
}

fn process_path(pid: DWORD) -> String {
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return String::new();
        }
        let mut buf = [0u16; 1024];
        let mut size = buf.len() as DWORD;
        let ok = QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut size);
        win::CloseHandle(h);
        if ok != 0 && size > 0 {
            String::from_utf16_lossy(&buf[..size as usize])
        } else {
            String::new()
        }
    }
}

fn exe_name(path: &str) -> String {
    path.rsplit(['\\', '/']).next().unwrap_or(path).to_string()
}

struct WindowInfo {
    hwnd: HWND,
    title: String,
    class: String,
    pid: DWORD,
    exe: String,
    exe_path: String,
    rect: RECT,
    minimized: bool,
    visible: bool,
    foreground: bool,
}

fn hwnd_id(hwnd: HWND) -> String {
    format!("0x{:X}", hwnd as usize)
}

fn top_windows(visible_only: bool) -> Vec<WindowInfo> {
    struct Ctx {
        items: Vec<WindowInfo>,
        fg: HWND,
        visible_only: bool,
    }
    unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam as *mut Ctx);
        let visible = win::IsWindowVisible(hwnd) != 0;
        if ctx.visible_only && !visible {
            return 1;
        }
        let title = caption_of(hwnd);
        let class = class_name_of(hwnd);
        if ctx.visible_only && title.trim().is_empty() {
            return 1;
        }
        let mut pid: DWORD = 0;
        win::GetWindowThreadProcessId(hwnd, &mut pid);
        let exe_path = process_path(pid);
        let rect = window_rect(hwnd).unwrap_or_default();
        ctx.items.push(WindowInfo {
            hwnd,
            title,
            class,
            pid,
            exe: exe_name(&exe_path),
            exe_path,
            rect,
            minimized: unsafe { IsIconic(hwnd) != 0 },
            visible,
            foreground: hwnd == ctx.fg,
        });
        1
    }
    let mut ctx = Ctx { items: Vec::new(), fg: unsafe { GetForegroundWindow() }, visible_only };
    unsafe {
        win::EnumWindows(Some(cb), &mut ctx as *mut Ctx as LPARAM);
    }
    ctx.items
}

fn parse_window_id(raw: &str) -> Option<HWND> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let parsed = if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        usize::from_str_radix(hex, 16).ok()
    } else {
        s.parse::<usize>().ok()
    }?;
    if parsed == 0 {
        return None;
    }
    let hwnd = parsed as HWND;
    if unsafe { IsWindow(hwnd) } == 0 {
        return None;
    }
    Some(hwnd)
}

fn app_matches(sel: &str, w: &WindowInfo) -> bool {
    let s = sel.trim().to_ascii_lowercase();
    if s.is_empty() {
        return true;
    }
    if let Some(pid) = s.strip_prefix("pid:") {
        if let Ok(p) = pid.trim().parse::<u32>() {
            return w.pid == p;
        }
    }
    w.pid.to_string() == s
        || w.exe.to_ascii_lowercase().contains(&s)
        || w.exe_path.to_ascii_lowercase().contains(&s)
        || w.title.to_ascii_lowercase().contains(&s)
        || w.class.to_ascii_lowercase().contains(&s)
}

fn find_window_by_app(sel: &str) -> Option<HWND> {
    let wins = top_windows(true);
    let mut matches: Vec<&WindowInfo> = wins.iter().filter(|w| app_matches(sel, w)).collect();
    if matches.is_empty() {
        return None;
    }
    // Prefer a normal, non-minimized window with a title.
    matches.sort_by_key(|w| {
        let score = (if w.foreground { 0 } else { 2 }) + (if w.minimized { 1 } else { 0 });
        score
    });
    Some(matches[0].hwnd)
}

fn resolve_window(p: &Json, use_last: bool) -> Result<HWND, String> {
    let raw_window = p.str_field("window");
    if !raw_window.trim().is_empty() {
        return parse_window_id(&raw_window)
            .ok_or_else(|| format!("找不到窗口 {}；请先调用 list_windows 获取当前 id。", raw_window.trim()));
    }
    let app = p.str_field("app");
    if !app.trim().is_empty() {
        return find_window_by_app(&app).ok_or_else(|| format!("找不到匹配「{}」的可见窗口；请先调用 list_windows。", app.trim()));
    }
    if use_last {
        let last = {
            let guard = lock_state();
            guard.as_ref().and_then(|s| s.last_window)
        };
        if let Some(raw) = last {
            let st = raw as HWND;
            if unsafe { IsWindow(st) } != 0 {
                return Ok(st);
            }
        }
    }
    Err("尚未绑定目标窗口：请传入 window（来自 list_windows 的 id）或 app，或先调用 state/list_windows。".to_string())
}

fn window_info(hwnd: HWND) -> WindowInfo {
    let mut pid: DWORD = 0;
    unsafe { win::GetWindowThreadProcessId(hwnd, &mut pid) };
    let exe_path = process_path(pid);
    WindowInfo {
        hwnd,
        title: caption_of(hwnd),
        class: class_name_of(hwnd),
        pid,
        exe: exe_name(&exe_path),
        exe_path,
        rect: window_rect(hwnd).unwrap_or_default(),
        minimized: unsafe { IsIconic(hwnd) != 0 },
        visible: unsafe { win::IsWindowVisible(hwnd) != 0 },
        foreground: unsafe { GetForegroundWindow() } == hwnd,
    }
}

fn rect_json(r: &RECT) -> Json {
    Json::obj(vec![
        ("left", Json::Num(r.left as f64)),
        ("top", Json::Num(r.top as f64)),
        ("right", Json::Num(r.right as f64)),
        ("bottom", Json::Num(r.bottom as f64)),
        ("width", Json::Num(r.width() as f64)),
        ("height", Json::Num(r.height() as f64)),
    ])
}

fn win_json(w: &WindowInfo) -> Json {
    Json::obj(vec![
        ("id", Json::Str(hwnd_id(w.hwnd))),
        ("title", Json::Str(w.title.clone())),
        ("class", Json::Str(w.class.clone())),
        ("pid", Json::Num(w.pid as f64)),
        ("exe", Json::Str(w.exe.clone())),
        ("exePath", Json::Str(w.exe_path.clone())),
        ("rect", rect_json(&w.rect)),
        ("minimized", Json::Bool(w.minimized)),
        ("visible", Json::Bool(w.visible)),
        ("foreground", Json::Bool(w.foreground)),
    ])
}

// ---------------------------------------------------------------------------
// Actions: discovery
// ---------------------------------------------------------------------------

fn action_list_apps(_p: &Json) -> Json {
    let wins = top_windows(true);
    let mut map: HashMap<u32, Vec<&WindowInfo>> = HashMap::new();
    for w in &wins {
        map.entry(w.pid).or_default().push(w);
    }
    let mut entries: Vec<(String, u32, String, usize, String)> = map
        .iter()
        .map(|(pid, ws)| {
            let first = ws.iter().max_by_key(|w| w.rect.width() * w.rect.height()).unwrap_or(&ws[0]);
            let name = if !first.exe.is_empty() { first.exe.clone() } else { first.title.clone() };
            let path = if !first.exe_path.is_empty() { first.exe_path.clone() } else { first.class.clone() };
            (name, *pid, path, ws.len(), first.title.clone())
        })
        .collect();
    entries.sort_by(|a, b| a.0.to_ascii_lowercase().cmp(&b.0.to_ascii_lowercase()).then(a.1.cmp(&b.1)));

    let mut lines = Vec::new();
    let mut arr = Vec::new();
    for (name, pid, path, count, first_title) in &entries {
        lines.push(format!("- {} | pid={} | 窗口 {} 个 | {} | {}", name, pid, count, path, first_title));
        arr.push(Json::obj(vec![
            ("id", Json::Str(format!("pid:{}", pid))),
            ("name", Json::Str(name.clone())),
            ("pid", Json::Num(*pid as f64)),
            ("path", Json::Str(path.clone())),
            ("windowCount", Json::Num(*count as f64)),
            ("title", Json::Str(first_title.clone())),
        ]));
    }
    let text = if lines.is_empty() {
        "当前没有可见的桌面应用窗口。".to_string()
    } else {
        format!("当前可见应用（{} 个）：\n{}", entries.len(), lines.join("\n"))
    };
    ok_obj(vec![
        ("action", Json::Str("list_apps".to_string())),
        ("apps", Json::Arr(arr)),
        ("count", Json::Num(entries.len() as f64)),
        ("text", Json::Str(text)),
    ])
}

fn action_list_windows(p: &Json) -> Json {
    let app = p.str_field("app");
    let mut wins: Vec<WindowInfo> = top_windows(true).into_iter().filter(|w| app_matches(&app, w)).collect();
    wins.sort_by_key(|w| {
        let score = (if w.foreground { 0 } else { 1 }) + (if w.minimized { 1 } else { 0 });
        score
    });
    let mut lines = Vec::new();
    let mut arr = Vec::new();
    for w in &wins {
        let flags = [
            if w.foreground { "前台" } else { "" },
            if w.minimized { "最小化" } else { "" },
            if w.title.trim().is_empty() { "无标题" } else { "" },
        ]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("/");
        lines.push(format!(
            "- {} | {} | {} | pid={} | {}x{} @({}, {}){}",
            hwnd_id(w.hwnd),
            if w.title.trim().is_empty() { w.class.as_str() } else { w.title.as_str() },
            w.exe,
            w.pid,
            w.rect.width(),
            w.rect.height(),
            w.rect.left,
            w.rect.top,
            if flags.is_empty() { String::new() } else { format!(" | {}", flags) }
        ));
        arr.push(win_json(w));
    }
    let label = if app.trim().is_empty() { "全部可见窗口" } else { app.trim() };
    let text = if lines.is_empty() {
        format!("没有匹配「{}」的可见窗口。", label)
    } else {
        format!("可见窗口（{}，{} 个）：\n{}", label, wins.len(), lines.join("\n"))
    };
    ok_obj(vec![
        ("action", Json::Str("list_windows".to_string())),
        ("windows", Json::Arr(arr)),
        ("count", Json::Num(wins.len() as f64)),
        ("text", Json::Str(text)),
    ])
}

// ---------------------------------------------------------------------------
// Actions: state (Win32 control tree + refs)
// ---------------------------------------------------------------------------

struct ChildCtx {
    items: Vec<(HWND, String, String, RECT, bool)>,
    max: usize,
}

unsafe extern "system" fn enum_child_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam as *mut ChildCtx);
    if ctx.items.len() >= ctx.max {
        return 1;
    }
    let style = win::GetWindowLongPtrW(hwnd, GWL_STYLE) as isize;
    if style & WS_VISIBLE == 0 {
        return 1;
    }
    let Some(rect) = window_rect(hwnd) else { return 1 };
    let class = class_name_of(hwnd);
    let low = class.to_ascii_lowercase();
    let text = control_text(hwnd);
    let interactive = low.starts_with("button")
        || low.starts_with("edit")
        || low.starts_with("combobox")
        || low.starts_with("listbox")
        || low.starts_with("syslistview")
        || low.starts_with("systreeview")
        || low.starts_with("richedit")
        || low.starts_with("scrollbar")
        || low.starts_with("toolbar")
        || low.starts_with("tabcontrol")
        || low.starts_with("afx")
        || low.contains("chrome_renderwidgethost")
        || low.contains("internet explorer_server");
    let clean = text.replace(['\r', '\n', '\t'], " ");
    let clean = clean.trim();
    if clean.is_empty() && !interactive {
        return 1;
    }
    let enabled = IsWindowEnabled(hwnd) != 0;
    ctx.items.push((hwnd, class, clean.chars().take(160).collect(), rect, enabled));
    1
}

fn truncate_bytes_boundary(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

fn action_state(p: &Json) -> Result<Json, String> {
    let hwnd = resolve_window(p, true)?;
    let info = window_info(hwnd);
    let include_elements = !matches!(p.get("include_elements"), Some(Json::Bool(false)))
        && !matches!(p.get("includeElements"), Some(Json::Bool(false)));
    let max_from_arg = num_arg(p, &["max_elements", "maxElements"]).unwrap_or(MAX_ELEMENTS as f64);
    let max = if include_elements {
        (max_from_arg.round() as isize).clamp(1, 400) as usize
    } else {
        0
    };
    let mut refs: HashMap<String, ElementRef> = HashMap::new();
    let mut lines = Vec::new();
    if max > 0 {
        let mut ctx = ChildCtx { items: Vec::new(), max };
        unsafe {
            EnumChildWindows(hwnd, Some(enum_child_cb), &mut ctx as *mut ChildCtx as LPARAM);
        }
        for (i, (child, class, text, rect, enabled)) in ctx.items.iter().enumerate() {
            let r = format!("e{}", i + 1);
            refs.insert(r.clone(), ElementRef { hwnd: *child as usize, rect: *rect });
            let value = if class.to_ascii_lowercase().starts_with("edit") && !text.is_empty() {
                format!(" value=\"{}\"", text)
            } else {
                String::new()
            };
            let label = if text.is_empty() { "(无文本)".to_string() } else { format!("\"{}\"", text) };
            lines.push(format!(
                "[{}] {} {} {} rect=({},{} {}x{}) center=({},{}){}",
                r,
                class,
                label,
                if *enabled { "" } else { "disabled" },
                rect.left,
                rect.top,
                rect.width(),
                rect.height(),
                rect.left + rect.width() / 2,
                rect.top + rect.height() / 2,
                value
            ));
        }
    }
    {
        let mut guard = lock_state();
        *guard = Some(ScreenState { last_window: Some(hwnd as usize), elements: refs });
    }
    let flags = [
        if info.foreground { "前台" } else { "" },
        if info.minimized { "最小化" } else { "" },
        if info.visible { "" } else { "不可见" },
    ]
    .into_iter()
    .filter(|s| !s.is_empty())
    .collect::<Vec<_>>()
    .join("/");
    let header = format!(
        "窗口：{} | {} ({}) | id={} | pid={}\n位置：({}, {}) 大小：{}x{} | {}{}",
        if info.title.trim().is_empty() { info.class.as_str() } else { info.title.as_str() },
        info.exe,
        info.class,
        hwnd_id(hwnd),
        info.pid,
        info.rect.left,
        info.rect.top,
        info.rect.width(),
        info.rect.height(),
        flags,
        if max == 0 { "" } else { "\n" }
    );
    let children_text = if lines.is_empty() {
        "未发现可访问的 Win32 子控件（Chromium/Electron/游戏自绘界面请结合 screenshot 用归一化坐标点击）。".to_string()
    } else {
        format!("控件（{} 个，坐标相对屏幕）：\n{}", lines.len(), lines.join("\n"))
    };
    let text = format!("{}{}", header, children_text);
    Ok(ok_obj(vec![
        ("action", Json::Str("state".to_string())),
        ("window", win_json(&info)),
        ("elements", Json::Num(lines.len() as f64)),
        ("text", Json::Str(text)),
    ]))
}

// ---------------------------------------------------------------------------
// Actions: screenshot (PrintWindow + PNG encoder)
// ---------------------------------------------------------------------------

struct GdiGuard {
    hdc_win: win::HDC,
    hdc_mem: Option<win::HDC>,
    bmp: Option<win::HBITMAP>,
    old: Option<win::HGDIOBJ>,
}

impl Drop for GdiGuard {
    fn drop(&mut self) {
        unsafe {
            if let Some(bmp) = self.bmp.take() {
                win::DeleteObject(bmp as win::HGDIOBJ);
            }
            if let Some(hdc) = self.hdc_mem.take() {
                if let Some(old) = self.old.take() {
                    win::SelectObject(hdc, old);
                }
                win::DeleteDC(hdc);
            }
            if !self.hdc_win.is_null() {
                win::ReleaseDC(std::ptr::null_mut(), self.hdc_win);
            }
        }
    }
}

fn decode_bitmap(hdc: win::HDC, bmp: win::HBITMAP, w: i32, h: i32) -> Result<Vec<u8>, String> {
    let mut bmi = BITMAPINFO::default();
    bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
    bmi.bmiHeader.biWidth = w;
    bmi.bmiHeader.biHeight = -h;
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;
    let mut pixels = vec![0u8; (w as usize) * (h as usize) * 4];
    let lines = unsafe {
        GetDIBits(hdc, bmp, 0, h as UINT, pixels.as_mut_ptr() as *mut c_void, &mut bmi, DIB_RGB_COLORS)
    };
    if lines == 0 {
        return Err("读取截图像素失败（GetDIBits 返回 0）。".to_string());
    }
    Ok(pixels)
}

fn capture_window_bgra(hwnd: HWND, rect: &RECT) -> Result<(i32, i32, Vec<u8>), String> {
    let w = rect.width();
    let h = rect.height();
    if w <= 0 || h <= 0 || w > 12000 || h > 12000 {
        return Err(format!("窗口尺寸无效：{}x{}", w, h));
    }
    let scaled = w > MAX_SHOT_EDGE || h > MAX_SHOT_EDGE;
    let (sw, sh) = if scaled {
        let scale = (MAX_SHOT_EDGE as f64 / w.max(h) as f64).min(1.0);
        (((w as f64) * scale).round().max(1.0) as i32, ((h as f64) * scale).round().max(1.0) as i32)
    } else {
        (w, h)
    };
    unsafe {
        let hdc_win = win::GetDC(std::ptr::null_mut());
        if hdc_win.is_null() {
            return Err("无法获取屏幕设备上下文（GetDC 失败）。".to_string());
        }
        let mut guard = GdiGuard { hdc_win, hdc_mem: None, bmp: None, old: None };
        let hdc_mem = win::CreateCompatibleDC(hdc_win);
        if hdc_mem.is_null() {
            return Err("无法创建截图画布（CreateCompatibleDC 失败）。".to_string());
        }
        guard.hdc_mem = Some(hdc_mem);
        // Capture at native resolution first so PrintWindow renders the real window pixels.
        let bmp = win::CreateCompatibleBitmap(hdc_win, w, h);
        if bmp.is_null() {
            return Err("无法创建截图位图（CreateCompatibleBitmap 失败）。".to_string());
        }
        guard.bmp = Some(bmp);
        guard.old = Some(win::SelectObject(hdc_mem, bmp as win::HGDIOBJ));
        let mut printed = PrintWindow(hwnd, hdc_mem, PW_RENDERFULLCONTENT);
        if printed == 0 {
            printed = PrintWindow(hwnd, hdc_mem, 0);
        }
        if printed == 0 {
            // Last-resort fallback: copy from the window's own DC.
            let win_dc = win::GetDC(hwnd);
            if !win_dc.is_null() {
                let bit = win::BitBlt(hdc_mem, 0, 0, w, h, win_dc, 0, 0, SRCCOPY);
                win::ReleaseDC(hwnd, win_dc);
                if bit == 0 {
                    return Err("窗口截图失败：PrintWindow 与 BitBlt 均失败（窗口可能处于受保护或特殊合成状态）。".to_string());
                }
            } else {
                return Err("窗口截图失败：PrintWindow 返回 0。".to_string());
            }
        }

        if scaled {
            let hdc_scaled = win::CreateCompatibleDC(hdc_win);
            if hdc_scaled.is_null() {
                return Err("无法创建缩略截图画布。".to_string());
            }
            let bmp_scaled = win::CreateCompatibleBitmap(hdc_win, sw, sh);
            if bmp_scaled.is_null() {
                win::DeleteDC(hdc_scaled);
                return Err("无法创建缩略截图位图。".to_string());
            }
            let old_scaled = win::SelectObject(hdc_scaled, bmp_scaled as win::HGDIOBJ);
            SetStretchBltMode(hdc_scaled, HALFTONE);
            let copied = win::StretchBlt(hdc_scaled, 0, 0, sw, sh, hdc_mem, 0, 0, w, h, SRCCOPY);
            win::SelectObject(hdc_scaled, old_scaled);
            if copied == 0 {
                win::DeleteObject(bmp_scaled as win::HGDIOBJ);
                win::DeleteDC(hdc_scaled);
                return Err("缩略窗口截图失败（StretchBlt 返回 0）。".to_string());
            }
            let decoded = decode_bitmap(hdc_scaled, bmp_scaled, sw, sh);
            win::DeleteObject(bmp_scaled as win::HGDIOBJ);
            win::DeleteDC(hdc_scaled);
            let pixels = decoded?;
            return Ok((sw, sh, pixels));
        }

        // GetDIBits requires the bitmap not to be selected into a DC.
        if let Some(old) = guard.old.take() {
            win::SelectObject(hdc_mem, old);
        }
        let pixels = decode_bitmap(hdc_mem, bmp, w, h)?;
        Ok((w, h, pixels))
    }
}

fn crc32(data: &[u8]) -> u32 {
    let mut c = 0xFFFF_FFFFu32;
    for &b in data {
        c ^= b as u32;
        for _ in 0..8 {
            c = if c & 1 != 0 { (c >> 1) ^ 0xEDB8_8320 } else { c >> 1 };
        }
    }
    !c
}

fn adler32(data: &[u8]) -> u32 {
    let mut a = 1u32;
    let mut b = 0u32;
    for &byte in data {
        a = (a + byte as u32) % 65521;
        b = (b + a) % 65521;
    }
    (b << 16) | a
}

fn png_chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    let start = out.len();
    out.extend_from_slice(kind);
    out.extend_from_slice(data);
    let crc = crc32(&out[start..]);
    out.extend_from_slice(&crc.to_be_bytes());
}

fn encode_png(width: i32, height: i32, bgra: &[u8]) -> Vec<u8> {
    let w = width as usize;
    let h = height as usize;
    let mut raw = Vec::with_capacity((w * 3 + 1) * h);
    for y in 0..h {
        raw.push(0u8);
        let row = &bgra[y * w * 4..(y + 1) * w * 4];
        for x in 0..w {
            let p = &row[x * 4..x * 4 + 4];
            raw.push(p[2]);
            raw.push(p[1]);
            raw.push(p[0]);
        }
    }
    // zlib stream with stored (uncompressed) DEFLATE blocks: fast and dependency-free.
    let mut z = Vec::with_capacity(raw.len() + raw.len() / 65535 * 5 + 16);
    z.push(0x78);
    z.push(0x01);
    let mut pos = 0usize;
    if raw.is_empty() {
        z.extend_from_slice(&[0x01, 0x00, 0x00, 0xFF, 0xFF]);
    } else {
        while pos < raw.len() {
            let end = (pos + 65535).min(raw.len());
            let chunk = &raw[pos..end];
            let last = end == raw.len();
            z.push(if last { 0x01 } else { 0x00 });
            let len = chunk.len() as u16;
            z.extend_from_slice(&len.to_le_bytes());
            z.extend_from_slice(&(!len).to_le_bytes());
            z.extend_from_slice(chunk);
            pos = end;
        }
    }
    z.extend_from_slice(&adler32(&raw).to_be_bytes());

    let mut out = Vec::with_capacity(z.len() + 128);
    out.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&(width as u32).to_be_bytes());
    ihdr.extend_from_slice(&(height as u32).to_be_bytes());
    ihdr.extend_from_slice(&[8, 2, 0, 0, 0]);
    png_chunk(&mut out, b"IHDR", &ihdr);
    png_chunk(&mut out, b"IDAT", &z);
    png_chunk(&mut out, b"IEND", &[]);
    out
}

fn shots_dir() -> PathBuf {
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            return PathBuf::from(local).join("boundlss").join("computer").join("shots");
        }
    }
    std::env::temp_dir().join("boundlss").join("computer").join("shots")
}

fn action_screenshot(p: &Json) -> Result<Json, String> {
    let hwnd = resolve_window(p, true)?;
    let info = window_info(hwnd);
    let (sw, sh, bgra) = capture_window_bgra(hwnd, &info.rect)?;
    let png = encode_png(sw, sh, &bgra);
    let dir = shots_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建截图目录 {}：{}", dir.display(), e))?;
    let millis = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let path = dir.join(format!("shot-{}.png", millis));
    std::fs::write(&path, &png).map_err(|e| format!("写入截图文件失败 {}：{}", path.display(), e))?;
    let path_s = path.to_string_lossy().to_string();
    {
        let mut guard = lock_state();
        if let Some(st) = guard.as_mut() {
            st.last_window = Some(hwnd as usize);
        } else {
            *guard = Some(ScreenState { last_window: Some(hwnd as usize), elements: HashMap::new() });
        }
    }
    let text = format!(
        "已截取窗口「{}」：{}（{}x{}，窗口原始 {}x{}，{} 字节）。\n坐标输入仍按窗口归一化 0-1000（x=0 最左、y=0 最上、500 居中）。",
        if info.title.trim().is_empty() { info.class.as_str() } else { info.title.as_str() },
        path_s,
        sw,
        sh,
        info.rect.width(),
        info.rect.height(),
        png.len()
    );
    Ok(ok_obj(vec![
        ("action", Json::Str("screenshot".to_string())),
        ("path", Json::Str(path_s)),
        ("width", Json::Num(sw as f64)),
        ("height", Json::Num(sh as f64)),
        ("windowWidth", Json::Num(info.rect.width() as f64)),
        ("windowHeight", Json::Num(info.rect.height() as f64)),
        ("bytes", Json::Num(png.len() as f64)),
        ("window", win_json(&info)),
        ("text", Json::Str(text)),
    ]))
}

// ---------------------------------------------------------------------------
// Actions: input
// ---------------------------------------------------------------------------

fn activate_window(hwnd: HWND) -> bool {
    unsafe {
        if IsIconic(hwnd) != 0 {
            win::ShowWindow(hwnd, SW_RESTORE);
            std::thread::sleep(Duration::from_millis(120));
        }
        win::ShowWindow(hwnd, 5); // SW_SHOW
        BringWindowToTop(hwnd);
        win::SetForegroundWindow(hwnd);
        std::thread::sleep(Duration::from_millis(60));
        GetForegroundWindow() == hwnd
    }
}

fn norm_to_screen(rect: &RECT, nx: f64, ny: f64) -> (i32, i32) {
    let cx = nx.clamp(0.0, 1000.0) / 1000.0;
    let cy = ny.clamp(0.0, 1000.0) / 1000.0;
    (
        rect.left + (cx * rect.width() as f64).round() as i32,
        rect.top + (cy * rect.height() as f64).round() as i32,
    )
}

fn resolve_point(p: &Json, info: &WindowInfo) -> Result<(i32, i32, String), String> {
    let rf = p.str_field("ref");
    if !rf.trim().is_empty() {
        let key = rf.trim().trim_start_matches('[').trim_end_matches(']').to_string();
        let guard = lock_state();
        if let Some(st) = guard.as_ref() {
            if let Some(el) = st.elements.get(&key) {
                let child = el.hwnd as HWND;
                if unsafe { IsWindow(child) } != 0 {
                    let r = window_rect(child).unwrap_or(el.rect);
                    return Ok((r.left + r.width() / 2, r.top + r.height() / 2, key));
                }
            }
        }
        return Err(format!("找不到控件引用 {}；请先重新调用 state 获取最新引用。", key));
    }
    let nx = num_arg(p, &["x"]).ok_or_else(|| "需要 x/y（0-1000 归一化坐标）或 ref（来自 state 控件快照）。".to_string())?;
    let ny = num_arg(p, &["y"]).ok_or_else(|| "需要 y（0-1000 归一化坐标）。".to_string())?;
    let (x, y) = norm_to_screen(&info.rect, nx, ny);
    Ok((x, y, format!("({:.0},{:.0})", nx, ny)))
}

fn mouse_input(flags: u32, data: u32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        u: INPUT_U { mi: MOUSEINPUT { dx: 0, dy: 0, mouseData: data, dwFlags: flags, time: 0, dwExtraInfo: 0 } },
    }
}

fn key_input(vk: u16, scan: u16, flags: u32) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        u: INPUT_U { ki: KEYBDINPUT { wVk: vk, wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: 0 } },
    }
}

fn send_inputs(inputs: &[INPUT]) {
    unsafe {
        SendInput(inputs.len() as UINT, inputs.as_ptr(), std::mem::size_of::<INPUT>() as i32);
    }
}

fn click_at(x: i32, y: i32, button: &str, count: i32) -> Result<(), String> {
    let (down, up) = match button {
        "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
    };
    unsafe {
        if SetCursorPos(x, y) == 0 {
            return Err(format!("移动鼠标到 ({}, {}) 失败（可能桌面未激活或输入被系统拦截）。", x, y));
        }
    }
    std::thread::sleep(Duration::from_millis(35));
    for i in 0..count.max(1) {
        let seq = [mouse_input(down, 0), mouse_input(up, 0)];
        send_inputs(&seq);
        if i + 1 < count.max(1) {
            std::thread::sleep(Duration::from_millis(70));
        }
    }
    Ok(())
}

fn action_activate(p: &Json) -> Result<Json, String> {
    let hwnd = resolve_window(p, false)?;
    let focused = activate_window(hwnd);
    let info = window_info(hwnd);
    {
        let mut guard = lock_state();
        if let Some(st) = guard.as_mut() {
            st.last_window = Some(hwnd as usize);
        } else {
            *guard = Some(ScreenState { last_window: Some(hwnd as usize), elements: HashMap::new() });
        }
    }
    let text = format!(
        "已激活窗口「{}」{}{}",
        if info.title.trim().is_empty() { info.class.as_str() } else { info.title.as_str() },
        hwnd_id(hwnd),
        if focused { "（当前前台）" } else { "（SetForegroundWindow 被系统前台锁拦截，可能未真正置前；可重试或先最小化/恢复）" }
    );
    Ok(ok_obj(vec![
        ("action", Json::Str("activate".to_string())),
        ("window", win_json(&info)),
        ("focused", Json::Bool(focused)),
        ("text", Json::Str(text)),
    ]))
}

fn action_click(p: &Json) -> Result<Json, String> {
    let hwnd = resolve_window(p, true)?;
    let info = window_info(hwnd);
    let (x, y, label) = resolve_point(p, &info)?;
    let button = {
        let b = p.str_field("button").trim().to_ascii_lowercase();
        if b.is_empty() { "left".to_string() } else { b }
    };
    if !matches!(button.as_str(), "left" | "right" | "middle") {
        return Err(format!("不支持的鼠标按键：{}（可用 left / right / middle）", button));
    }
    let count = num_arg(p, &["count", "click_count", "clickCount"]).unwrap_or(1.0).round() as i32;
    let count = count.clamp(1, 4);
    let focused = activate_window(hwnd);
    click_at(x, y, &button, count)?;
    std::thread::sleep(Duration::from_millis(90));
    let text = format!(
        "已{}点击窗口「{}」的 {}（屏幕坐标 {},{}，按钮 {}，次数 {}）。{}",
        if focused { "" } else { "尝试" },
        if info.title.trim().is_empty() { info.class.as_str() } else { info.title.as_str() },
        if label.starts_with('(') { format!("归一化坐标 {}", label) } else { format!("控件 [{}]", label) },
        x,
        y,
        button,
        count,
        if focused { "请根据需要调用 state 或 screenshot 观察结果。" } else { "窗口未能确认置前，输入可能未命中目标。" }
    );
    Ok(ok_obj(vec![
        ("action", Json::Str("click".to_string())),
        ("x", Json::Num(x as f64)),
        ("y", Json::Num(y as f64)),
        ("button", Json::Str(button)),
        ("count", Json::Num(count as f64)),
        ("focused", Json::Bool(focused)),
        ("text", Json::Str(text)),
    ]))
}

fn parse_key_token(tok: &str) -> Result<u16, String> {
    let t = tok.trim();
    if t.is_empty() {
        return Err("按键名不能为空".to_string());
    }
    if t.chars().count() == 1 {
        let c = t.chars().next().unwrap().to_ascii_uppercase();
        if c.is_ascii_alphanumeric() {
            return Ok(c as u16);
        }
    }
    let low = t.to_ascii_lowercase().replace(['-', '_', ' '], "");
    let vk = match low.as_str() {
        "enter" | "return" => 0x0D,
        "tab" => 0x09,
        "esc" | "escape" => 0x1B,
        "backspace" | "back" => 0x08,
        "delete" | "del" => 0x2E,
        "insert" | "ins" => 0x2D,
        "space" => 0x20,
        "up" | "arrowup" => 0x26,
        "down" | "arrowdown" => 0x28,
        "left" | "arrowleft" => 0x25,
        "right" | "arrowright" => 0x27,
        "home" => 0x24,
        "end" => 0x23,
        "pageup" | "pgup" => 0x21,
        "pagedown" | "pgdn" => 0x22,
        "shift" => 0x10,
        "ctrl" | "control" => 0x11,
        "alt" | "option" => 0x12,
        "win" | "meta" | "super" | "cmd" => 0x5B,
        "capslock" => 0x14,
        "numlock" => 0x90,
        "scrolllock" => 0x91,
        "printscreen" | "prtsc" => 0x2C,
        "pause" => 0x13,
        "plus" => 0xBB,
        "minus" => 0xBD,
        "comma" => 0xBC,
        "period" | "dot" => 0xBE,
        "slash" => 0xBF,
        "backslash" => 0xDC,
        "semicolon" => 0xBA,
        "quote" => 0xDE,
        "bracketleft" => 0xDB,
        "bracketright" => 0xDD,
        "backquote" => 0xC0,
        other => {
            if let Some(n) = other.strip_prefix('f').and_then(|n| n.parse::<u16>().ok()) {
                if (1..=24).contains(&n) {
                    0x6F + n
                } else {
                    return Err(format!("不支持的按键：{}", t));
                }
            } else {
                return Err(format!("不支持的按键：{}（可用字母/数字/F1-F24/Enter/Tab/Esc/方向键/空格/组合键如 ctrl+a）", t));
            }
        }
    };
    Ok(vk)
}

fn press_chord(chord: &str) -> Result<String, String> {
    let parts: Vec<&str> = chord.split('+').map(|s| s.trim()).filter(|s| !s.is_empty()).collect();
    if parts.is_empty() {
        return Err("按键不能为空".to_string());
    }
    let (mods, main) = parts.split_at(parts.len() - 1);
    let mut mod_vks = Vec::new();
    for m in mods {
        let low = m.to_ascii_lowercase();
        let vk = match low.as_str() {
            "ctrl" | "control" => 0x11,
            "alt" | "option" => 0x12,
            "shift" => 0x10,
            "win" | "meta" | "super" | "cmd" => 0x5B,
            other => return Err(format!("不支持的修饰键：{}（可用 ctrl / alt / shift / win）", other)),
        };
        mod_vks.push(vk);
    }
    let main_vk = parse_key_token(main[0])?;
    let mut seq: Vec<INPUT> = Vec::new();
    for &vk in &mod_vks {
        let scan = unsafe { MapVirtualKeyW(vk as UINT, 0) } as u16;
        seq.push(key_input(vk, scan, 0));
    }
    let scan = unsafe { MapVirtualKeyW(main_vk as UINT, 0) } as u16;
    seq.push(key_input(main_vk, scan, 0));
    seq.push(key_input(main_vk, scan, KEYEVENTF_KEYUP));
    for &vk in mod_vks.iter().rev() {
        let scan = unsafe { MapVirtualKeyW(vk as UINT, 0) } as u16;
        seq.push(key_input(vk, scan, KEYEVENTF_KEYUP));
    }
    send_inputs(&seq);
    Ok(chord.to_string())
}

fn action_press(p: &Json) -> Result<Json, String> {
    let hwnd = resolve_window(p, true)?;
    let key = p.str_field("key");
    if key.trim().is_empty() {
        return Err("press 需要 key（如 Enter、Tab、ctrl+a、alt+F4）。".to_string());
    }
    let info = window_info(hwnd);
    let focused = activate_window(hwnd);
    // Send one chord per call; allow "ctrl+a, ctrl+c" comma-separated sequences.
    let mut sent = Vec::new();
    for chord in key.split(',').map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let ok = press_chord(chord)?;
        sent.push(ok);
        std::thread::sleep(Duration::from_millis(55));
    }
    std::thread::sleep(Duration::from_millis(80));
    let text = format!(
        "已向窗口「{}」发送按键：{}。{}",
        if info.title.trim().is_empty() { info.class.as_str() } else { info.title.as_str() },
        sent.join("，"),
        if focused { "请调用 state/screenshot 验证效果。" } else { "窗口未能确认置前，按键可能未命中目标。" }
    );
    Ok(ok_obj(vec![
        ("action", Json::Str("press".to_string())),
        ("key", Json::Str(sent.join(","))),
        ("focused", Json::Bool(focused)),
        ("text", Json::Str(text)),
    ]))
}

fn action_type(p: &Json) -> Result<Json, String> {
    let hwnd = resolve_window(p, true)?;
    let text = p.str_field("text");
    if text.is_empty() {
        return Err("type 需要非空 text（要输入的文本）。".to_string());
    }
    let info = window_info(hwnd);
    let focused = activate_window(hwnd);
    // Optional ref: click the field first.
    let rf = p.str_field("ref");
    if !rf.trim().is_empty() {
        let (x, y, _) = resolve_point(p, &info)?;
        click_at(x, y, "left", 1)?;
        std::thread::sleep(Duration::from_millis(80));
    }
    let mut inputs: Vec<INPUT> = Vec::new();
    for u in text.encode_utf16() {
        inputs.push(key_input(0, u, KEYEVENTF_UNICODE));
        inputs.push(key_input(0, u, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
    }
    // Chunk input batches to stay under SendInput's practical batch size.
    for chunk in inputs.chunks(64) {
        send_inputs(chunk);
        std::thread::sleep(Duration::from_millis(8));
    }
    std::thread::sleep(Duration::from_millis(80));
    let preview: String = text.chars().take(80).collect();
    let text_out = format!(
        "已向窗口「{}」输入 {} 个字符：{}{}。{}",
        if info.title.trim().is_empty() { info.class.as_str() } else { info.title.as_str() },
        text.chars().count(),
        preview,
        if text.chars().count() > 80 { "…" } else { "" },
        if focused { "请调用 state/screenshot 验证结果。" } else { "窗口未能确认置前，输入可能未命中目标。" }
    );
    Ok(ok_obj(vec![
        ("action", Json::Str("type".to_string())),
        ("chars", Json::Num(text.chars().count() as f64)),
        ("focused", Json::Bool(focused)),
        ("text", Json::Str(text_out)),
    ]))
}

fn action_set_value(p: &Json) -> Result<Json, String> {
    let rf = p.str_field("ref");
    if rf.trim().is_empty() {
        return Err("set_value 需要 ref（来自 state 的控件引用，例如 e3）。".to_string());
    }
    let key = rf.trim().trim_start_matches('[').trim_end_matches(']').to_string();
    let target = {
        let guard = lock_state();
        guard
            .as_ref()
            .and_then(|st| st.elements.get(&key))
            .map(|el| el.hwnd as HWND)
    };
    let Some(hwnd_child) = target else {
        return Err(format!("找不到控件引用 {}；请先重新调用 state。", key));
    };
    if unsafe { IsWindow(hwnd_child) } == 0 {
        return Err(format!("控件 {} 已失效；请重新调用 state。", key));
    }
    let value = p.str_field("value");
    let w = wide(&value);
    let mut result: usize = 0;
    let r = unsafe {
        SendMessageTimeoutW(
            hwnd_child,
            WM_SETTEXT,
            0,
            w.as_ptr() as LPARAM,
            0,
            200,
            &mut result,
        )
    };
    if r == 0 {
        return Err(format!("设置控件 {} 文本失败（控件可能不是 Edit/ComboBox 等标准窗口）。", key));
    }
    let class = class_name_of(hwnd_child);
    let text = format!("已设置控件 [{}]（{}）的值为「{}」。", key, class, truncate_bytes_boundary(&value, 80));
    Ok(ok_obj(vec![
        ("action", Json::Str("set_value".to_string())),
        ("ref", Json::Str(key)),
        ("text", Json::Str(text)),
    ]))
}

fn action_scroll(p: &Json) -> Result<Json, String> {
    let hwnd = resolve_window(p, true)?;
    let info = window_info(hwnd);
    let (x, y) = if p.get("x").is_some() && p.get("y").is_some() {
        let (a, b, _) = resolve_point(p, &info)?;
        (a, b)
    } else {
        (info.rect.left + info.rect.width() / 2, info.rect.top + info.rect.height() / 2)
    };
    let direction = p.str_field("direction").trim().to_ascii_lowercase();
    let direction = if direction.is_empty() { "down".to_string() } else { direction };
    let amount = num_arg(p, &["amount", "clicks"]).unwrap_or(3.0).round() as i32;
    let amount = amount.clamp(1, 30);
    let delta = match direction.as_str() {
        "down" => -WHEEL_DELTA * amount,
        "up" => WHEEL_DELTA * amount,
        _ => return Err(format!("scroll direction 仅支持 up / down，收到 {}", direction)),
    };
    let focused = activate_window(hwnd);
    unsafe {
        SetCursorPos(x, y);
    }
    std::thread::sleep(Duration::from_millis(30));
    let seq = [mouse_input(MOUSEEVENTF_WHEEL, delta as u32)];
    send_inputs(&seq);
    std::thread::sleep(Duration::from_millis(100));
    let text = format!(
        "已向窗口「{}」在屏幕 ({},{}) 向{}滚动 {} 格。{}",
        if info.title.trim().is_empty() { info.class.as_str() } else { info.title.as_str() },
        x,
        y,
        if direction == "down" { "下" } else { "上" },
        amount,
        if focused { "请调用 state/screenshot 观察结果。" } else { "窗口未能确认置前。" }
    );
    Ok(ok_obj(vec![
        ("action", Json::Str("scroll".to_string())),
        ("direction", Json::Str(direction)),
        ("amount", Json::Num(amount as f64)),
        ("text", Json::Str(text)),
    ]))
}

fn action_drag(p: &Json) -> Result<Json, String> {
    let hwnd = resolve_window(p, true)?;
    let info = window_info(hwnd);
    let nx1 = num_arg(p, &["from_x", "fromX", "x1"]);
    let ny1 = num_arg(p, &["from_y", "fromY", "y1"]);
    let nx2 = num_arg(p, &["to_x", "toX", "x2"]);
    let ny2 = num_arg(p, &["to_y", "toY", "y2"]);
    let (Some(nx1), Some(ny1), Some(nx2), Some(ny2)) = (nx1, ny1, nx2, ny2) else {
        return Err("drag 需要 from_x/from_y 与 to_x/to_y（均为 0-1000 归一化坐标）。".to_string());
    };
    let (x1, y1) = norm_to_screen(&info.rect, nx1, ny1);
    let (x2, y2) = norm_to_screen(&info.rect, nx2, ny2);
    let focused = activate_window(hwnd);
    unsafe {
        SetCursorPos(x1, y1);
    }
    std::thread::sleep(Duration::from_millis(40));
    send_inputs(&[mouse_input(MOUSEEVENTF_LEFTDOWN, 0)]);
    let steps = 12;
    for i in 1..=steps {
        let t = i as f64 / steps as f64;
        let x = x1 + ((x2 - x1) as f64 * t).round() as i32;
        let y = y1 + ((y2 - y1) as f64 * t).round() as i32;
        unsafe {
            SetCursorPos(x, y);
        }
        std::thread::sleep(Duration::from_millis(12));
    }
    send_inputs(&[mouse_input(MOUSEEVENTF_LEFTUP, 0)]);
    std::thread::sleep(Duration::from_millis(90));
    let text = format!(
        "已在窗口「{}」从归一化 ({:.0},{:.0}) 拖动到 ({:.0},{:.0})（屏幕 {},{} → {},{}）。{}",
        if info.title.trim().is_empty() { info.class.as_str() } else { info.title.as_str() },
        nx1, ny1, nx2, ny2, x1, y1, x2, y2,
        if focused { "请调用 state/screenshot 验证。" } else { "窗口未能确认置前。" }
    );
    Ok(ok_obj(vec![
        ("action", Json::Str("drag".to_string())),
        ("text", Json::Str(text)),
    ]))
}

fn action_close(_p: &Json) -> Json {
    {
        let mut guard = lock_state();
        if let Some(st) = guard.as_mut() {
            st.elements.clear();
            st.last_window = None;
        }
    }
    ok_obj(vec![
        ("action", Json::Str("close".to_string())),
        ("text", Json::Str("已清除电脑操作会话的窗口绑定与控件引用（不会关闭任何真实窗口）。".to_string())),
    ])
}

/// ToolHost entry point for native tool `computer`.
pub fn execute(p: &Json, cancel: Option<&std::sync::atomic::AtomicBool>) -> Result<Json, String> {
    let action = p.str_field("action").trim().to_ascii_lowercase();
    if let Some(flag) = cancel {
        if flag.load(std::sync::atomic::Ordering::SeqCst) {
            return Ok(Json::obj(vec![
                ("ok", Json::Bool(false)),
                ("code", Json::Str("CANCELLED".to_string())),
                ("error", Json::Str("任务已取消".to_string())),
            ]));
        }
    }
    let res = match action.as_str() {
        "list_apps" => Ok(action_list_apps(p)),
        "list_windows" => Ok(action_list_windows(p)),
        "state" => action_state(p),
        "screenshot" => action_screenshot(p),
        "activate" => action_activate(p),
        "click" => action_click(p),
        "type" => action_type(p),
        "press" => action_press(p),
        "set_value" => action_set_value(p),
        "scroll" => action_scroll(p),
        "drag" => action_drag(p),
        "close" => Ok(action_close(p)),
        other => Err(format!(
            "不支持的电脑操作动作：{}（可用：list_apps / list_windows / state / screenshot / activate / click / type / press / set_value / scroll / drag / close）",
            other
        )),
    };
    match res {
        Ok(v) => Ok(v),
        Err(msg) => Ok(err_json("COMPUTER_ERROR", &msg)),
    }
}