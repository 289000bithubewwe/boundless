//! Native Rust self-extracting installer for boundlss (x64, Win32/GDI).
//! 1:1 visual/behaviour port of the former C# SfxProgram.

use crate::win;
use std::ffi::c_void;
use std::fs;
use std::path::Path;
use std::ptr;
use std::sync::{Arc, Mutex};
use std::thread;

const CLASS_NAME: &str = "BoundlssSfxWindow";
const WM_INSTALL_PROGRESS: u32 = win::WM_APP + 1;
const WM_INSTALL_DONE: u32 = win::WM_APP + 2;

static PAYLOAD: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/sfx_payload.bin"));

// GDI COLORREF is 0x00BBGGRR.
const fn rgb(r: u32, g: u32, b: u32) -> u32 {
    r | (g << 8) | (b << 16)
}

const C_CANVAS: u32 = rgb(255, 252, 247);
const C_INK: u32 = rgb(31, 27, 24);
const C_MUTED: u32 = rgb(122, 113, 101);
const C_SUBTLE: u32 = rgb(164, 154, 141);
const C_RED: u32 = rgb(229, 72, 62);
const C_RED_HOVER: u32 = rgb(211, 56, 47);
const C_RED_PRESSED: u32 = rgb(185, 45, 38);
const C_BLUE: u32 = rgb(47, 107, 235);
const C_TRACK: u32 = rgb(241, 234, 223);
const C_BORDER: u32 = rgb(207, 196, 181);
const C_HOVER_SURFACE: u32 = rgb(246, 240, 231);
const C_WHITE: u32 = rgb(255, 255, 255);

const LOGICAL_W: f32 = 600.0;
const LOGICAL_H: f32 = 614.0;

#[derive(Clone)]
struct InstallResult {
    ok: bool,
    error: String,
    warning: String,
    target: String,
}

struct SfxState {
    hwnd: win::HWND,
    hinst: win::HMODULE,
    dpi: f32,
    scale: f32,
    client_w: i32,
    client_h: i32,
    phase: u8, // 0 setup, 1 installing, 2 done
    target_path: String,
    shortcut_checked: bool,
    run_checked: bool,
    progress: i32,
    status_shortcut: bool,
    install_shortcut_requested: bool,
    installed_dir: String,
    shortcut_created: bool,
    shortcut_warning: String,
    hover_title: i32,
    pressed_title: i32,
    hover_link: bool,
    press_link: bool,
    hover_pill: bool,
    press_pill: bool,
    hover_shortcut: bool,
    hover_run: bool,
    dragging: bool,
    drag_offset: (i32, i32),
    tracking: bool,
    cursor_hand: bool,
    pending: Arc<Mutex<Option<InstallResult>>>,
}

impl SfxState {
    fn px(&self, v: f32) -> i32 {
        (v * self.scale).round() as i32
    }

    fn rect(&self, x: f32, y: f32, w: f32, h: f32) -> win::RECT {
        win::RECT {
            left: self.px(x),
            top: self.px(y),
            right: self.px(x + w),
            bottom: self.px(y + h),
        }
    }

    fn title_button_rect(&self, which: i32) -> win::RECT {
        let w = self.px(40.0);
        let h = self.px(32.0);
        let right_pad = self.px(12.0);
        let top = self.px((52.0 - 32.0) / 2.0);
        let close_left = self.client_w - right_pad - w;
        let left = if which == 1 { close_left } else { close_left - w };
        win::RECT {
            left,
            top,
            right: left + w,
            bottom: top + h,
        }
    }

    /// -1 outside title bar, -2 title bar background (drag), 0 minimize, 1 close.
    fn titlebar_hit(&self, x: i32, y: i32) -> Option<i32> {
        if y < self.px(52.0) && y >= 0 {
            if pt_in(self.title_button_rect(0), x, y) {
                return Some(0);
            }
            if pt_in(self.title_button_rect(1), x, y) {
                return Some(1);
            }
            return Some(-2);
        }
        None
    }

    fn logo_rect(&self) -> win::RECT {
        if self.phase == 2 {
            self.rect(234.0, 183.0, 132.0, 132.0)
        } else {
            self.rect(234.0, 100.0, 132.0, 132.0)
        }
    }

    fn link_rect(&self) -> win::RECT {
        self.rect(170.0, 344.0, 260.0, 36.0)
    }

    fn pill_rect(&self, phase: u8) -> win::RECT {
        if phase == 2 {
            self.rect(226.0, 389.0, 148.0, 44.0)
        } else {
            self.rect(226.0, 416.0, 148.0, 44.0)
        }
    }

    /// Returns [(box, item), (box, item)] in physical pixels.
    fn checkbox_layout(&self) -> [(win::RECT, win::RECT); 2] {
        let (w1, w2) = unsafe {
            let dc = win::GetDC(self.hwnd);
            let font = make_font(8.5, win::FW_NORMAL, "Microsoft YaHei UI", self.dpi);
            let w1 = text_width(dc, "创建桌面快捷方式", font);
            let w2 = text_width(dc, "安装完成后运行 boundlss", font);
            win::DeleteObject(font as win::HGDIOBJ);
            win::ReleaseDC(self.hwnd, dc);
            (w1, w2)
        };
        let box_size = self.px(15.0);
        let box_gap = self.px(8.0);
        let item_gap = self.px(18.0);
        let h = self.px(24.0);
        let top = self.px(482.0);
        let item1_w = box_size + box_gap + w1;
        let item2_w = box_size + box_gap + w2;
        let total = item1_w + item2_w + item_gap;
        let left = (self.client_w - total) / 2;
        let item1 = win::RECT {
            left,
            top,
            right: left + item1_w,
            bottom: top + h,
        };
        let box1 = win::RECT {
            left: item1.left,
            top: top + (h - box_size) / 2,
            right: item1.left + box_size,
            bottom: top + (h - box_size) / 2 + box_size,
        };
        let l2 = item1.right + item_gap;
        let item2 = win::RECT {
            left: l2,
            top,
            right: l2 + item2_w,
            bottom: top + h,
        };
        let box2 = win::RECT {
            left: l2,
            top: top + (h - box_size) / 2,
            right: l2 + box_size,
            bottom: top + (h - box_size) / 2 + box_size,
        };
        [(box1, item1), (box2, item2)]
    }

    fn choose_folder(&mut self) {
        let mut init = self.target_path.clone();
        while !init.is_empty() && !Path::new(&init).is_dir() {
            match Path::new(&init).parent() {
                Some(p) if !p.as_os_str().is_empty() => init = p.to_string_lossy().to_string(),
                _ => {
                    init.clear();
                    break;
                }
            }
        }
        if let Some(picked) = crate::desktop::pick_folder(self.hwnd, "选择安装位置", &init) {
            let full = win::get_full_path(&picked).unwrap_or(picked);
            if is_drive_root(&full) {
                self.target_path = format!("{}\\boundlss", full.trim_end_matches('\\'));
            } else {
                self.target_path = full;
            }
            unsafe {
                win::InvalidateRect(self.hwnd, ptr::null(), 0);
            }
        }
    }

    fn start_install(&mut self) {
        if self.phase != 0 {
            return;
        }
        let raw = self
            .target_path
            .trim()
            .trim_matches('"')
            .trim()
            .to_string();
        if raw.is_empty() {
            win::message_box(
                self.hwnd,
                "请选择安装位置。",
                "boundlss 安装",
                win::MB_OK | win::MB_ICONWARNING | win::MB_SETFOREGROUND,
            );
            return;
        }
        let full = win::get_full_path(&raw).unwrap_or(raw);
        if Path::new(&full).is_file() {
            win::message_box(
                self.hwnd,
                "安装位置不能是已有文件，请选择文件夹。",
                "boundlss 安装",
                win::MB_OK | win::MB_ICONWARNING | win::MB_SETFOREGROUND,
            );
            return;
        }
        if is_drive_root(&full) {
            win::message_box(
                self.hwnd,
                "请不要直接安装到磁盘根目录，请选择具体文件夹。",
                "boundlss 安装",
                win::MB_OK | win::MB_ICONWARNING | win::MB_SETFOREGROUND,
            );
            return;
        }
        self.target_path = full.clone();
        self.phase = 1;
        self.progress = 0;
        self.status_shortcut = false;
        self.install_shortcut_requested = self.shortcut_checked;
        self.press_pill = false;
        self.press_link = false;
        self.hover_link = false;
        self.hover_pill = false;
        self.hover_shortcut = false;
        self.hover_run = false;
        self.cursor_hand = false;
        let pending: Arc<Mutex<Option<InstallResult>>> = Arc::new(Mutex::new(None));
        self.pending = pending.clone();
        let hwnd_addr = self.hwnd as usize;
        let shortcut = self.shortcut_checked;
        thread::spawn(move || {
            let hwnd = hwnd_addr as win::HWND;
            let result = run_install_worker(hwnd, &full, shortcut);
            if let Ok(mut slot) = pending.lock() {
                *slot = Some(result);
            }
            unsafe {
                win::PostMessageW(hwnd, WM_INSTALL_DONE, 0, 0);
            }
        });
        unsafe {
            win::InvalidateRect(self.hwnd, ptr::null(), 0);
        }
    }

    fn handle_progress(&mut self, mut percent: i32, shortcut_phase: bool) {
        if self.phase != 1 {
            return;
        }
        if percent < 0 {
            percent = 0;
        }
        if percent > 100 {
            percent = 100;
        }
        let changed = self.progress != percent || self.status_shortcut != shortcut_phase;
        self.progress = percent;
        self.status_shortcut = shortcut_phase;
        if changed {
            unsafe {
                win::InvalidateRect(self.hwnd, ptr::null(), 0);
            }
        }
    }

    fn handle_done(&mut self) {
        let result = {
            let mut slot = match self.pending.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            slot.take()
        };
        let result = match result {
            Some(r) => r,
            None => return,
        };
        if result.ok {
            self.installed_dir = result.target.clone();
            self.target_path = result.target;
            self.shortcut_warning = result.warning;
            self.shortcut_created =
                self.install_shortcut_requested && self.shortcut_warning.is_empty();
            self.phase = 2;
            self.progress = 100;
            self.status_shortcut = false;
            self.hover_pill = false;
            self.press_pill = false;
            self.cursor_hand = false;
            unsafe {
                win::ReleaseCapture();
                win::InvalidateRect(self.hwnd, ptr::null(), 0);
            }
        } else {
            self.phase = 0;
            self.progress = 0;
            self.status_shortcut = false;
            self.hover_pill = false;
            self.press_pill = false;
            unsafe {
                win::InvalidateRect(self.hwnd, ptr::null(), 0);
            }
            win::message_box(
                self.hwnd,
                &result.error,
                "boundlss 安装",
                win::MB_OK | win::MB_ICONERROR | win::MB_SETFOREGROUND,
            );
        }
    }

    fn finish(&mut self) {
        if self.run_checked {
            let dir = self.installed_dir.clone();
            if let Err(e) = launch_app(&dir) {
                win::message_box(
                    self.hwnd,
                    &format!("无法启动 boundlss：{}", e),
                    "boundlss",
                    win::MB_OK | win::MB_ICONWARNING | win::MB_SETFOREGROUND,
                );
            }
        }
        unsafe {
            win::DestroyWindow(self.hwnd);
        }
    }
}

fn pt_in(r: win::RECT, x: i32, y: i32) -> bool {
    x >= r.left && x < r.right && y >= r.top && y < r.bottom
}

fn is_drive_root(p: &str) -> bool {
    let trimmed = p.trim_end_matches(|c| c == '\\' || c == '/');
    let b = trimmed.as_bytes();
    (b.len() == 2 && b[0].is_ascii_alphabetic() && b[1] == b':')
        || trimmed.is_empty()
        || trimmed == "\\\\"
        || Path::new(trimmed).parent().is_none()
}

// ---------------------------------------------------------------------------
// CLI + GUI entry
// ---------------------------------------------------------------------------

pub fn main_entry() -> i32 {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let arg_value = |flag: &str| -> Option<String> {
        args.iter()
            .position(|a| a == flag)
            .and_then(|i| args.get(i + 1).cloned())
    };
    if let Some(dir) = arg_value("--extract-only") {
        let full = win::get_full_path(&dir).unwrap_or(dir);
        return match extract_payload(&full, None) {
            Ok(()) => 0,
            Err(e) => {
                eprintln!("{}", e);
                1
            }
        };
    }
    if let Some(dir) = arg_value("--dir") {
        let full = win::get_full_path(&dir).unwrap_or(dir);
        return match extract_payload(&full, None).and_then(|_| launch_app(&full)) {
            Ok(()) => 0,
            Err(e) => {
                eprintln!("{}", e);
                1
            }
        };
    }
    run_installer_gui()
}

fn run_installer_gui() -> i32 {
    unsafe {
        let hr = win::CoInitializeEx(ptr::null_mut(), 0x2);
        let need_uninit = hr >= 0;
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
            if need_uninit {
                win::CoUninitialize();
            }
            return 1;
        }
        let mut dpi = win::GetDpiForSystem();
        if dpi == 0 {
            dpi = 96;
        }
        let dpi_f = dpi as f32;
        let scale = dpi_f / 96.0;
        let width = (LOGICAL_W * scale).round() as i32;
        let height = (LOGICAL_H * scale).round() as i32;
        let mut work = win::RECT::default();
        win::SystemParametersInfoW(
            0x0030, // SPI_GETWORKAREA
            0,
            &mut work as *mut win::RECT as *mut c_void,
            0,
        );
        let x = work.left + (work.right - work.left - width) / 2;
        let y = work.top + (work.bottom - work.top - height) / 2;

        let local = win::known_folder(win::CSIDL_LOCAL_APPDATA);
        let default_target = format!("{}\\Programs\\boundlss", local.trim_end_matches('\\'));

        let state = Box::new(SfxState {
            hwnd: ptr::null_mut(),
            hinst: hinstance,
            dpi: dpi_f,
            scale,
            client_w: width,
            client_h: height,
            phase: 0,
            target_path: default_target,
            shortcut_checked: true,
            run_checked: true,
            progress: 0,
            status_shortcut: false,
            install_shortcut_requested: false,
            installed_dir: String::new(),
            shortcut_created: false,
            shortcut_warning: String::new(),
            hover_title: -1,
            pressed_title: -1,
            hover_link: false,
            press_link: false,
            hover_pill: false,
            press_pill: false,
            hover_shortcut: false,
            hover_run: false,
            dragging: false,
            drag_offset: (0, 0),
            tracking: false,
            cursor_hand: false,
            pending: Arc::new(Mutex::new(None)),
        });
        let state_ptr = Box::into_raw(state);
        let title = win::wide("boundlss 安装");
        let hwnd = win::CreateWindowExW(
            win::WS_EX_APPWINDOW,
            class_w.as_ptr(),
            title.as_ptr(),
            win::WS_POPUP | win::WS_CLIPSIBLINGS | win::WS_VISIBLE,
            x,
            y,
            width,
            height,
            ptr::null_mut(),
            ptr::null_mut(),
            hinstance,
            state_ptr as *mut c_void,
        );
        if hwnd.is_null() {
            drop(Box::from_raw(state_ptr));
            if need_uninit {
                win::CoUninitialize();
            }
            return 1;
        }
        (*state_ptr).hwnd = hwnd;
        win::ShowWindow(hwnd, win::SW_SHOW);
        win::UpdateWindow(hwnd);
        win::SetFocus(hwnd);

        let mut msg = win::MSG::default();
        loop {
            let r = win::GetMessageW(&mut msg, ptr::null_mut(), 0, 0);
            if r <= 0 {
                break;
            }
            win::TranslateMessage(&msg);
            win::DispatchMessageW(&msg);
        }
        drop(Box::from_raw(state_ptr));
        if need_uninit {
            win::CoUninitialize();
        }
    }
    0
}

fn run_install_worker(hwnd: win::HWND, target: &str, shortcut: bool) -> InstallResult {
    let progress = |p: i32| {
        unsafe {
            win::PostMessageW(hwnd, WM_INSTALL_PROGRESS, p as win::WPARAM, 0);
        }
    };
    if let Err(e) = extract_payload(target, Some(&progress)) {
        return InstallResult {
            ok: false,
            error: e,
            warning: String::new(),
            target: target.to_string(),
        };
    }
    // 覆盖旧文件时清除可能残留的 Mark of the Web，避免下次打开 EXE / 快捷方式触发安全警告。
    let base = target.trim_end_matches('\\');
    for name in ["boundlss.exe", "WebView2Loader.dll", "README.md"] {
        win::clear_zone_identifier(&format!("{}\\{}", base, name));
    }
    let mut warning = String::new();
    if shortcut {
        unsafe {
            win::PostMessageW(hwnd, WM_INSTALL_PROGRESS, 100, 1);
        }
        let desktop = win::known_folder(win::CSIDL_DESKTOPDIRECTORY);
        if desktop.is_empty() {
            warning = "找不到桌面目录".to_string();
        } else {
            let lnk = format!("{}\\boundlss.lnk", desktop.trim_end_matches('\\'));
            let exe = format!("{}\\boundlss.exe", target.trim_end_matches('\\'));
            let r = fs::create_dir_all(&desktop)
                .map_err(|e| e.to_string())
                .and_then(|_| {
                    win::create_shortcut(
                        &lnk,
                        &exe,
                        target,
                        &format!("{},0", exe),
                        "boundlss",
                    )
                });
            if let Err(e) = r {
                warning = e;
            }
        }
    }
    InstallResult {
        ok: true,
        error: String::new(),
        warning,
        target: target.to_string(),
    }
}

fn launch_app(dir: &str) -> Result<(), String> {
    let exe = format!(
        "{}\\{}",
        dir.trim_end_matches(|c| c == '\\' || c == '/'),
        "boundlss.exe"
    );
    if !Path::new(&exe).exists() {
        return Err(format!("找不到 {}", exe));
    }
    let op = win::wide("open");
    let file = win::wide(&exe);
    let d = win::wide(dir);
    let r = unsafe {
        win::ShellExecuteW(
            ptr::null_mut(),
            op.as_ptr(),
            file.as_ptr(),
            ptr::null(),
            d.as_ptr(),
            win::SW_SHOWNORMAL,
        )
    };
    if r > 32 {
        Ok(())
    } else {
        Err(format!("ShellExecute 返回 {}", r))
    }
}

// ---------------------------------------------------------------------------
// Payload archive (BLSF) + extraction
// ---------------------------------------------------------------------------

fn parse_payload(data: &[u8]) -> Result<Vec<(String, &[u8])>, String> {
    if data.len() < 8 || &data[0..4] != b"BLSF" {
        return Err("内置安装包数据无效。".to_string());
    }
    let count = u32::from_le_bytes([data[4], data[5], data[6], data[7]]) as usize;
    let mut pos = 8usize;
    let mut entries: Vec<(String, &[u8])> = Vec::with_capacity(count);
    for _ in 0..count {
        if pos + 2 > data.len() {
            return Err("内置安装包数据不完整。".to_string());
        }
        let name_len = u16::from_le_bytes([data[pos], data[pos + 1]]) as usize;
        pos += 2;
        if pos + name_len + 4 > data.len() {
            return Err("内置安装包数据不完整。".to_string());
        }
        let name = String::from_utf8_lossy(&data[pos..pos + name_len]).replace('\\', "/");
        pos += name_len;
        let size = u32::from_le_bytes([
            data[pos],
            data[pos + 1],
            data[pos + 2],
            data[pos + 3],
        ]) as usize;
        pos += 4;
        if pos + size > data.len() {
            return Err("内置安装包数据不完整。".to_string());
        }
        entries.push((name, &data[pos..pos + size]));
        pos += size;
    }
    Ok(entries)
}

fn safe_rel_path(name: &str) -> bool {
    if name.is_empty() || name.starts_with('/') || name.contains(':') || name.contains('\\') {
        return false;
    }
    for comp in name.split('/') {
        if comp.is_empty() || comp == "." || comp == ".." {
            return false;
        }
    }
    true
}

fn write_error(name: &str) -> String {
    format!(
        "无法写入 {}，请确认 boundlss 未在运行且目录可写。",
        name
    )
}

pub fn extract_payload(
    target: &str,
    progress: Option<&dyn Fn(i32)>,
) -> Result<(), String> {
    let entries = parse_payload(PAYLOAD)?;
    let target_full = win::get_full_path(target).unwrap_or_else(|| target.to_string());
    fs::create_dir_all(&target_full).map_err(|_| {
        format!(
            "无法创建安装目录 {}，请确认目录可写。",
            target_full
        )
    })?;
    let root = format!("{}\\", target_full.trim_end_matches(|c| c == '\\' || c == '/'));
    let root_lower = root.to_lowercase();
    let total = entries.len().max(1) as f64;
    for (i, (name, data)) in entries.iter().enumerate() {
        if !safe_rel_path(name) {
            return Err(format!("安装包内包含不安全路径：{}", name));
        }
        let rel = name.replace('/', "\\");
        let dest = format!("{}{}", root, rel);
        let dest_full = win::get_full_path(&dest).unwrap_or_else(|| dest.clone());
        let dest_lower = dest_full.to_lowercase();
        if !dest_lower.starts_with(&root_lower) {
            return Err(format!("安装包内包含不安全路径：{}", name));
        }
        if let Some(parent) = Path::new(&dest_full).parent() {
            fs::create_dir_all(parent).map_err(|_| write_error(name))?;
        }
        if let Ok(existing) = fs::read(&dest_full) {
            if existing.as_slice() == *data {
                if let Some(cb) = progress {
                    cb((((i + 1) as f64 * 100.0 / total).round()) as i32);
                }
                continue;
            }
        }
        let tmp = format!("{}.sfx-tmp", dest_full);
        let _ = fs::remove_file(&tmp);
        fs::write(&tmp, data).map_err(|_| write_error(name))?;
        if Path::new(&dest_full).exists() {
            if fs::remove_file(&dest_full).is_err() {
                let _ = fs::remove_file(&tmp);
                return Err(write_error(name));
            }
        }
        if fs::rename(&tmp, &dest_full).is_err() {
            let _ = fs::remove_file(&tmp);
            return Err(write_error(name));
        }
        if let Some(cb) = progress {
            cb((((i + 1) as f64 * 100.0 / total).round()) as i32);
        }
    }
    if let Some(cb) = progress {
        cb(100);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// GDI painting helpers
// ---------------------------------------------------------------------------

struct Fonts {
    brand: win::HFONT,
    badge: win::HFONT,
    subtitle: win::HFONT,
    link: win::HFONT,
    path: win::HFONT,
    pill: win::HFONT,
    check: win::HFONT,
    status1: win::HFONT,
    status2: win::HFONT,
}

impl Fonts {
    fn new(dpi: f32) -> Self {
        unsafe {
            Fonts {
                brand: make_font(20.0, win::FW_BOLD, "Segoe UI", dpi),
                badge: make_font(7.2, win::FW_BOLD, "Segoe UI", dpi),
                subtitle: make_font(8.5, win::FW_NORMAL, "Microsoft YaHei UI", dpi),
                link: make_font(12.0, win::FW_NORMAL, "Microsoft YaHei UI", dpi),
                path: make_font(8.0, win::FW_NORMAL, "Microsoft YaHei UI", dpi),
                pill: make_font(11.0, win::FW_NORMAL, "Microsoft YaHei UI", dpi),
                check: make_font(8.5, win::FW_NORMAL, "Microsoft YaHei UI", dpi),
                status1: make_font(10.5, win::FW_NORMAL, "Microsoft YaHei UI", dpi),
                status2: make_font(11.5, win::FW_NORMAL, "Microsoft YaHei UI", dpi),
            }
        }
    }
}

impl Drop for Fonts {
    fn drop(&mut self) {
        unsafe {
            for f in [
                self.brand,
                self.badge,
                self.subtitle,
                self.link,
                self.path,
                self.pill,
                self.check,
                self.status1,
                self.status2,
            ] {
                if !f.is_null() {
                    win::DeleteObject(f as win::HGDIOBJ);
                }
            }
        }
    }
}

unsafe fn make_font(pt: f32, weight: i32, face: &str, dpi: f32) -> win::HFONT {
    let face_w = win::wide(face);
    let height = -(pt * dpi / 72.0).round() as i32;
    win::CreateFontW(
        height,
        0,
        0,
        0,
        weight,
        0,
        0,
        0,
        win::DEFAULT_CHARSET,
        0,
        0,
        win::CLEARTYPE_QUALITY,
        0,
        face_w.as_ptr(),
    )
}

unsafe fn text_width(hdc: win::HDC, text: &str, font: win::HFONT) -> i32 {
    let old = win::SelectObject(hdc, font as win::HGDIOBJ);
    let w = win::wide(text);
    let mut size = win::SIZE::default();
    win::GetTextExtentPoint32W(hdc, w.as_ptr(), w.len() as i32 - 1, &mut size);
    win::SelectObject(hdc, old);
    size.cx
}

unsafe fn draw_text(
    hdc: win::HDC,
    text: &str,
    r: win::RECT,
    font: win::HFONT,
    color: u32,
    flags: u32,
) {
    let old = win::SelectObject(hdc, font as win::HGDIOBJ);
    win::SetTextColor(hdc, color);
    win::SetBkMode(hdc, win::TRANSPARENT);
    let w = win::wide(text);
    let mut rect = r;
    win::DrawTextW(
        hdc,
        w.as_ptr(),
        w.len() as i32 - 1,
        &mut rect,
        flags | win::DT_NOPREFIX,
    );
    win::SelectObject(hdc, old);
}

unsafe fn fill_solid(hdc: win::HDC, r: win::RECT, color: u32) {
    let brush = win::CreateSolidBrush(color);
    win::FillRect(hdc, &r, brush);
    win::DeleteObject(brush as win::HGDIOBJ);
}

unsafe fn fill_round_rect(hdc: win::HDC, r: win::RECT, radius: i32, color: u32) {
    let brush = win::CreateSolidBrush(color);
    let pen = win::CreatePen(win::PS_SOLID, 1, color);
    let old_b = win::SelectObject(hdc, brush as win::HGDIOBJ);
    let old_p = win::SelectObject(hdc, pen as win::HGDIOBJ);
    let d = (radius * 2).max(0);
    win::RoundRect(hdc, r.left, r.top, r.right, r.bottom, d, d);
    win::SelectObject(hdc, old_p);
    win::SelectObject(hdc, old_b);
    win::DeleteObject(pen as win::HGDIOBJ);
    win::DeleteObject(brush as win::HGDIOBJ);
}

unsafe fn fill_ellipse(hdc: win::HDC, r: win::RECT, color: u32) {
    let brush = win::CreateSolidBrush(color);
    let pen = win::CreatePen(win::PS_SOLID, 1, color);
    let old_b = win::SelectObject(hdc, brush as win::HGDIOBJ);
    let old_p = win::SelectObject(hdc, pen as win::HGDIOBJ);
    win::Ellipse(hdc, r.left, r.top, r.right, r.bottom);
    win::SelectObject(hdc, old_p);
    win::SelectObject(hdc, old_b);
    win::DeleteObject(pen as win::HGDIOBJ);
    win::DeleteObject(brush as win::HGDIOBJ);
}

unsafe fn draw_logo(state: &SfxState, hdc: win::HDC) {
    let area = state.logo_rect();
    let pad = state.px(6.0);
    let size = (area.right - area.left).min(area.bottom - area.top) - pad * 2;
    if size <= 0 {
        return;
    }
    let x = area.left + ((area.right - area.left) - size) / 2;
    let y = area.top + ((area.bottom - area.top) - size) / 2 - state.px(1.0);
    let hicon = win::LoadImageW(
        state.hinst,
        101 as win::LPCWSTR,
        win::IMAGE_ICON,
        size,
        size,
        win::LR_DEFAULTCOLOR,
    );
    if !hicon.is_null() {
        win::DrawIconEx(
            hdc,
            x,
            y,
            hicon as win::HICON,
            size,
            size,
            0,
            ptr::null_mut(),
            win::DI_NORMAL,
        );
        win::DestroyIcon(hicon as win::HICON);
    }
}

unsafe fn draw_titlebar(state: &SfxState, hdc: win::HDC) {
    for which in 0..=1i32 {
        let r = state.title_button_rect(which);
        let hovered = state.hover_title == which;
        let pressed = state.pressed_title == which && hovered;
        if hovered {
            let bg = if which == 1 {
                if pressed {
                    C_RED_PRESSED
                } else {
                    C_RED
                }
            } else {
                C_HOVER_SURFACE
            };
            fill_round_rect(hdc, r, state.px(4.0), bg);
        }
        let cx = (r.left + r.right) / 2;
        let cy = (r.top + r.bottom) / 2;
        if which == 0 {
            let half = state.px(5.0);
            // 1px logical thickness, at least 1 physical pixel.
            let pts = [
                win::POINT { x: cx - half, y: cy },
                win::POINT { x: cx + half, y: cy },
            ];
            for w in 1..=state.px(1.0).max(1) {
                let pen = win::CreatePen(win::PS_SOLID, 1, C_INK);
                let old = win::SelectObject(hdc, pen as win::HGDIOBJ);
                let _ = win::MoveToEx(hdc, pts[0].x, pts[0].y + w - 1, ptr::null_mut());
                let _ = win::LineTo(hdc, pts[1].x, pts[1].y + w - 1);
                win::SelectObject(hdc, old);
                win::DeleteObject(pen as win::HGDIOBJ);
            }
        } else {
            let color = if hovered { C_WHITE } else { C_INK };
            let d = state.px(4.5);
            let width = state.px(1.4).max(1);
            let pen = win::CreatePen(win::PS_SOLID, width, color);
            let old = win::SelectObject(hdc, pen as win::HGDIOBJ);
            let _ = win::MoveToEx(hdc, cx - d, cy - d, ptr::null_mut());
            let _ = win::LineTo(hdc, cx + d, cy + d);
            let _ = win::MoveToEx(hdc, cx + d, cy - d, ptr::null_mut());
            let _ = win::LineTo(hdc, cx - d, cy + d);
            win::SelectObject(hdc, old);
            win::DeleteObject(pen as win::HGDIOBJ);
        }
    }
}

unsafe fn draw_brand(state: &SfxState, hdc: win::HDC, fonts: &Fonts) {
    let brand = "boundlss";
    let badge = "WORKBENCH";
    let brand_w = text_width(hdc, brand, fonts.brand) as f32;
    let badge_text_w = text_width(hdc, badge, fonts.badge) as f32;
    let s = state.scale;
    let gap = 7.0 * s;
    let pad_x = 5.0 * s;
    let badge_h = 17.5 * s;
    let badge_w = badge_text_w + pad_x * 2.0;
    let dot_d = 8.5 * s * 0.72;
    let total = brand_w + gap + dot_d + gap + badge_w;
    let start_x = state.client_w as f32 / 2.0 - total / 2.0;
    let center_y = 272.0 * s;

    // Brand text (GDI draws with its top-left at the rect; vertically center it).
    let brand_h = (25.0 * s).round() as i32;
    let brand_rect = win::RECT {
        left: start_x.round() as i32,
        top: (center_y - brand_h as f32 / 2.0).round() as i32,
        right: (start_x + brand_w + 8.0 * s).round() as i32,
        bottom: (center_y + brand_h as f32 / 2.0).round() as i32,
    };
    draw_text(
        hdc,
        brand,
        brand_rect,
        fonts.brand,
        C_INK,
        win::DT_LEFT | win::DT_VCENTER | win::DT_SINGLELINE,
    );

    let dot_x = start_x + brand_w + gap;
    let dot_top = center_y + 1.5 * s;
    fill_ellipse(
        hdc,
        win::RECT {
            left: dot_x.round() as i32,
            top: dot_top.round() as i32,
            right: (dot_x + dot_d).round() as i32,
            bottom: (dot_top + dot_d).round() as i32,
        },
        C_BLUE,
    );

    let badge_x = dot_x + dot_d + gap;
    let badge_rect = win::RECT {
        left: badge_x.round() as i32,
        top: (center_y - badge_h / 2.0).round() as i32,
        right: (badge_x + badge_w).round() as i32,
        bottom: (center_y + badge_h / 2.0).round() as i32,
    };
    fill_round_rect(hdc, badge_rect, (5.0 * s).round() as i32, C_RED);
    draw_text(
        hdc,
        badge,
        badge_rect,
        fonts.badge,
        C_WHITE,
        win::DT_CENTER | win::DT_VCENTER | win::DT_SINGLELINE,
    );
}

unsafe fn draw_checkbox(
    state: &SfxState,
    hdc: win::HDC,
    fonts: &Fonts,
    box_r: win::RECT,
    item: win::RECT,
    label: &str,
    checked: bool,
    hover: bool,
) {
    let s = state.scale;
    if checked {
        let fill = if hover { C_RED_HOVER } else { C_RED };
        fill_round_rect(hdc, box_r, (4.0 * s).round() as i32, fill);
        let bw = box_r.right - box_r.left;
        let bh = box_r.bottom - box_r.top;
        let pen = win::CreatePen(win::PS_SOLID, state.px(1.8).max(1), C_WHITE);
        let old = win::SelectObject(hdc, pen as win::HGDIOBJ);
        let _ = win::MoveToEx(
            hdc,
            box_r.left + (bw as f32 * 0.26) as i32,
            box_r.top + (bh as f32 * 0.52) as i32,
            ptr::null_mut(),
        );
        let _ = win::LineTo(
            hdc,
            box_r.left + (bw as f32 * 0.44) as i32,
            box_r.top + (bh as f32 * 0.69) as i32,
        );
        let _ = win::LineTo(
            hdc,
            box_r.left + (bw as f32 * 0.74) as i32,
            box_r.top + (bh as f32 * 0.32) as i32,
        );
        win::SelectObject(hdc, old);
        win::DeleteObject(pen as win::HGDIOBJ);
    } else {
        let border = if hover { C_RED } else { C_BORDER };
        let brush = win::CreateSolidBrush(C_CANVAS);
        let pen = win::CreatePen(win::PS_SOLID, state.px(1.3).max(1), border);
        let old_b = win::SelectObject(hdc, brush as win::HGDIOBJ);
        let old_p = win::SelectObject(hdc, pen as win::HGDIOBJ);
        let d = (4.0 * s).round() as i32 * 2;
        win::RoundRect(hdc, box_r.left, box_r.top, box_r.right, box_r.bottom, d, d);
        win::SelectObject(hdc, old_p);
        win::SelectObject(hdc, old_b);
        win::DeleteObject(pen as win::HGDIOBJ);
        win::DeleteObject(brush as win::HGDIOBJ);
    }
    let text_rect = win::RECT {
        left: box_r.right + state.px(8.0),
        top: item.top,
        right: item.right + state.px(4.0),
        bottom: item.bottom,
    };
    draw_text(
        hdc,
        label,
        text_rect,
        fonts.check,
        if hover { C_INK } else { C_MUTED },
        win::DT_LEFT | win::DT_VCENTER | win::DT_SINGLELINE,
    );
}

unsafe fn draw_pill(
    state: &SfxState,
    hdc: win::HDC,
    fonts: &Fonts,
    r: win::RECT,
    label: &str,
    hover: bool,
    pressed: bool,
) {
    let bg = if pressed {
        C_RED_PRESSED
    } else if hover {
        C_RED_HOVER
    } else {
        C_RED
    };
    fill_round_rect(hdc, r, state.px(12.0), bg);
    draw_text(
        hdc,
        label,
        r,
        fonts.pill,
        C_WHITE,
        win::DT_CENTER | win::DT_VCENTER | win::DT_SINGLELINE,
    );
}

unsafe fn paint_scene(state: &SfxState, hdc: win::HDC) {
    let full = win::RECT {
        left: 0,
        top: 0,
        right: state.client_w,
        bottom: state.client_h,
    };
    fill_solid(hdc, full, C_CANVAS);
    let fonts = Fonts::new(state.dpi);
    draw_titlebar(state, hdc);

    if state.phase == 0 {
        draw_logo(state, hdc);
        draw_brand(state, hdc, &fonts);

        // Subtitle under the brand wordmark.
        let subtitle_rect = state.rect(60.0, 294.0, 480.0, 20.0);
        draw_text(
            hdc,
            "本地智能工作台 · 安装程序",
            subtitle_rect,
            fonts.subtitle,
            C_MUTED,
            win::DT_CENTER | win::DT_VCENTER | win::DT_SINGLELINE,
        );

        // Choose install location link.
        let link = state.link_rect();
        let hot = state.hover_link || state.press_link;
        let link_color = if state.press_link {
            C_RED_PRESSED
        } else if hot {
            C_RED
        } else {
            C_INK
        };
        draw_text(
            hdc,
            "选择安装位置",
            link,
            fonts.link,
            link_color,
            win::DT_CENTER | win::DT_VCENTER | win::DT_SINGLELINE,
        );
        if hot {
            let tw = text_width(hdc, "选择安装位置", fonts.link);
            let cx = (link.left + link.right) / 2;
            let y = (link.top + link.bottom) / 2 + state.px(11.0);
            let pen = win::CreatePen(win::PS_SOLID, state.px(1.0).max(1), link_color);
            let old = win::SelectObject(hdc, pen as win::HGDIOBJ);
            let _ = win::MoveToEx(hdc, cx - tw / 2, y, ptr::null_mut());
            let _ = win::LineTo(hdc, cx + tw / 2, y);
            win::SelectObject(hdc, old);
            win::DeleteObject(pen as win::HGDIOBJ);
        }

        // Target path.
        let path_rect = state.rect(40.0, 382.0, 520.0, 20.0);
        draw_text(
            hdc,
            &state.target_path,
            path_rect,
            fonts.path,
            C_SUBTLE,
            win::DT_CENTER | win::DT_VCENTER | win::DT_SINGLELINE | win::DT_END_ELLIPSIS,
        );

        // Checkboxes.
        let layout = state.checkbox_layout();
        draw_checkbox(
            state,
            hdc,
            &fonts,
            layout[0].0,
            layout[0].1,
            "创建桌面快捷方式",
            state.shortcut_checked,
            state.hover_shortcut,
        );
        draw_checkbox(
            state,
            hdc,
            &fonts,
            layout[1].0,
            layout[1].1,
            "安装完成后运行 boundlss",
            state.run_checked,
            state.hover_run,
        );

        let pill = state.pill_rect(0);
        draw_pill(
            state,
            hdc,
            &fonts,
            pill,
            "立即安装",
            state.hover_pill,
            state.press_pill && state.hover_pill,
        );
    } else if state.phase == 1 {
        // Thin progress bar: 476x7 at (62,282).
        let track = state.rect(62.0, 282.0, 476.0, 7.0);
        let radius = state.px(3.5);
        fill_round_rect(hdc, track, radius, C_TRACK);
        if state.progress > 0 {
            let mut fill = track;
            let width = ((track.right - track.left) as f32 * state.progress as f32 / 100.0).round()
                as i32;
            let min_w = (track.bottom - track.top).max(1);
            fill.right = fill.left + width.max(min_w).min(track.right - track.left);
            fill_round_rect(hdc, fill, radius, C_RED);
        }
        let status = if state.status_shortcut {
            "正在创建桌面快捷方式...".to_string()
        } else {
            format!("正在解压文件... {}%", state.progress)
        };
        let status_rect = state.rect(20.0, 302.0, 560.0, 30.0);
        draw_text(
            hdc,
            &status,
            status_rect,
            fonts.status1,
            C_INK,
            win::DT_CENTER | win::DT_VCENTER | win::DT_SINGLELINE,
        );
    } else {
        // Done phase.
        draw_logo(state, hdc);
        let message = if state.shortcut_created {
            "安装完成，已创建桌面快捷方式".to_string()
        } else if state.install_shortcut_requested && !state.shortcut_warning.is_empty() {
            format!("安装完成（桌面快捷方式创建失败：{}）", state.shortcut_warning)
        } else {
            "安装完成".to_string()
        };
        let status_rect = state.rect(20.0, 339.0, 560.0, 30.0);
        draw_text(
            hdc,
            &message,
            status_rect,
            fonts.status2,
            C_INK,
            win::DT_CENTER | win::DT_VCENTER | win::DT_SINGLELINE | win::DT_END_ELLIPSIS,
        );
        let pill = state.pill_rect(2);
        draw_pill(
            state,
            hdc,
            &fonts,
            pill,
            "完成",
            state.hover_pill,
            state.press_pill && state.hover_pill,
        );
    }
}

// ---------------------------------------------------------------------------
// Window procedure
// ---------------------------------------------------------------------------

fn mouse_xy(lparam: win::LPARAM) -> (i32, i32) {
    let x = (lparam & 0xFFFF) as i16 as i32;
    let y = ((lparam >> 16) & 0xFFFF) as i16 as i32;
    (x, y)
}

unsafe fn set_hand_cursor(hand: bool) {
    let id = if hand { win::IDC_HAND } else { win::IDC_ARROW } as win::LPCWSTR;
    let c = win::LoadCursorW(ptr::null_mut(), id);
    win::SetCursor(c);
}

unsafe extern "system" fn wndproc(
    hwnd: win::HWND,
    msg: u32,
    wparam: win::WPARAM,
    lparam: win::LPARAM,
) -> win::LRESULT {
    if msg == win::WM_NCCREATE {
        let cs = &*(lparam as *const win::CREATESTRUCTW);
        win::SetWindowLongPtrW(hwnd, win::GWLP_USERDATA, cs.lpCreateParams as isize);
    }
    let state_ptr = win::GetWindowLongPtrW(hwnd, win::GWLP_USERDATA) as *mut SfxState;
    if state_ptr.is_null() {
        return win::DefWindowProcW(hwnd, msg, wparam, lparam);
    }
    let app = &mut *state_ptr;
    match msg {
        win::WM_ERASEBKGND => 1,
        win::WM_PAINT => {
            let mut ps = win::PAINTSTRUCT::default();
            let hdc = win::BeginPaint(hwnd, &mut ps);
            let mut rc = win::RECT::default();
            win::GetClientRect(hwnd, &mut rc);
            let w = (rc.right - rc.left).max(1);
            let h = (rc.bottom - rc.top).max(1);
            let mem = win::CreateCompatibleDC(hdc);
            let bmp = win::CreateCompatibleBitmap(hdc, w, h);
            let old = win::SelectObject(mem, bmp);
            paint_scene(app, mem);
            let _ = win::BitBlt(hdc, 0, 0, w, h, mem, 0, 0, win::SRCCOPY);
            win::SelectObject(mem, old);
            win::DeleteObject(bmp);
            win::DeleteDC(mem);
            win::EndPaint(hwnd, &ps);
            0
        }
        win::WM_LBUTTONDOWN => {
            let (x, y) = mouse_xy(lparam);
            if let Some(tb) = app.titlebar_hit(x, y) {
                if tb >= 0 {
                    app.pressed_title = tb;
                    app.hover_title = tb;
                    win::SetCapture(hwnd);
                    win::InvalidateRect(hwnd, ptr::null(), 0);
                } else {
                    let mut pt = win::POINT::default();
                    win::GetCursorPos(&mut pt);
                    let mut wr = win::RECT::default();
                    win::GetWindowRect(hwnd, &mut wr);
                    app.drag_offset = (pt.x - wr.left, pt.y - wr.top);
                    app.dragging = true;
                    win::SetCapture(hwnd);
                }
                return 0;
            }
            if app.phase == 0 {
                if pt_in(app.link_rect(), x, y) {
                    app.press_link = true;
                    win::SetCapture(hwnd);
                    win::InvalidateRect(hwnd, ptr::null(), 0);
                    return 0;
                }
                if pt_in(app.pill_rect(0), x, y) {
                    app.press_pill = true;
                    win::SetCapture(hwnd);
                    win::InvalidateRect(hwnd, ptr::null(), 0);
                    return 0;
                }
                let layout = app.checkbox_layout();
                if pt_in(layout[0].1, x, y) {
                    app.shortcut_checked = !app.shortcut_checked;
                    win::InvalidateRect(hwnd, ptr::null(), 0);
                    return 0;
                }
                if pt_in(layout[1].1, x, y) {
                    app.run_checked = !app.run_checked;
                    win::InvalidateRect(hwnd, ptr::null(), 0);
                    return 0;
                }
            } else if app.phase == 2 && pt_in(app.pill_rect(2), x, y) {
                app.press_pill = true;
                win::SetCapture(hwnd);
                win::InvalidateRect(hwnd, ptr::null(), 0);
                return 0;
            }
            0
        }
        win::WM_LBUTTONUP => {
            let (x, y) = mouse_xy(lparam);
            if app.pressed_title >= 0 {
                let pressed = app.pressed_title;
                let hit_now = if app.titlebar_hit(x, y) == Some(pressed) {
                    pressed
                } else {
                    -1
                };
                app.pressed_title = -1;
                win::ReleaseCapture();
                match app.titlebar_hit(x, y) {
                    Some(v) if v >= 0 => app.hover_title = v,
                    _ => app.hover_title = -1,
                }
                win::InvalidateRect(hwnd, ptr::null(), 0);
                if hit_now == 0 {
                    win::ShowWindow(hwnd, win::SW_MINIMIZE);
                } else if hit_now == 1 && app.phase != 1 {
                    win::DestroyWindow(hwnd);
                }
                return 0;
            }
            if app.dragging {
                app.dragging = false;
                win::ReleaseCapture();
                return 0;
            }
            if app.press_link {
                app.press_link = false;
                win::ReleaseCapture();
                let inside = app.phase == 0 && pt_in(app.link_rect(), x, y);
                win::InvalidateRect(hwnd, ptr::null(), 0);
                if inside {
                    app.choose_folder();
                }
                return 0;
            }
            if app.press_pill {
                app.press_pill = false;
                win::ReleaseCapture();
                win::InvalidateRect(hwnd, ptr::null(), 0);
                if app.phase == 0 && pt_in(app.pill_rect(0), x, y) {
                    app.start_install();
                } else if app.phase == 2 && pt_in(app.pill_rect(2), x, y) {
                    app.finish();
                }
                return 0;
            }
            0
        }
        win::WM_MOUSEMOVE => {
            let (x, y) = mouse_xy(lparam);
            if app.dragging {
                let mut pt = win::POINT::default();
                win::GetCursorPos(&mut pt);
                win::SetWindowPos(
                    hwnd,
                    ptr::null_mut(),
                    pt.x - app.drag_offset.0,
                    pt.y - app.drag_offset.1,
                    0,
                    0,
                    win::SWP_NOSIZE | win::SWP_NOZORDER | win::SWP_NOACTIVATE,
                );
                return 0;
            }
            if !app.tracking {
                let mut tme = win::TRACKMOUSEEVENT {
                    cbSize: std::mem::size_of::<win::TRACKMOUSEEVENT>() as u32,
                    dwFlags: win::TME_LEAVE,
                    hwndTrack: hwnd,
                    dwHoverTime: 0,
                };
                win::TrackMouseEvent(&mut tme);
                app.tracking = true;
            }
            let hov_title = match app.titlebar_hit(x, y) {
                Some(v) if v >= 0 => v,
                _ => -1,
            };
            let hov_link = app.phase == 0 && pt_in(app.link_rect(), x, y);
            let hov_pill = match app.phase {
                0 => pt_in(app.pill_rect(0), x, y),
                2 => pt_in(app.pill_rect(2), x, y),
                _ => false,
            };
            let (hov_sc, hov_run) = if app.phase == 0 {
                let layout = app.checkbox_layout();
                (
                    pt_in(layout[0].1, x, y),
                    pt_in(layout[1].1, x, y),
                )
            } else {
                (false, false)
            };
            let changed = app.hover_title != hov_title
                || app.hover_link != hov_link
                || app.hover_pill != hov_pill
                || app.hover_shortcut != hov_sc
                || app.hover_run != hov_run;
            if changed {
                app.hover_title = hov_title;
                app.hover_link = hov_link;
                app.hover_pill = hov_pill;
                app.hover_shortcut = hov_sc;
                app.hover_run = hov_run;
                win::InvalidateRect(hwnd, ptr::null(), 0);
            }
            let hand = hov_title >= 0 || hov_link || hov_pill || hov_sc || hov_run;
            app.cursor_hand = hand;
            set_hand_cursor(hand);
            0
        }
        win::WM_MOUSELEAVE => {
            app.tracking = false;
            if !app.dragging {
                let changed = app.hover_title >= 0
                    || app.hover_link
                    || app.hover_pill
                    || app.hover_shortcut
                    || app.hover_run;
                app.hover_title = -1;
                app.hover_link = false;
                app.hover_pill = false;
                app.hover_shortcut = false;
                app.hover_run = false;
                app.cursor_hand = false;
                set_hand_cursor(false);
                if changed {
                    win::InvalidateRect(hwnd, ptr::null(), 0);
                }
            }
            0
        }
        win::WM_SETCURSOR => {
            if (lparam & 0xFFFF) as u32 == 1 {
                set_hand_cursor(app.cursor_hand);
                return 1;
            }
            win::DefWindowProcW(hwnd, msg, wparam, lparam)
        }
        win::WM_KEYDOWN => {
            let vk = wparam as i32;
            if vk == win::VK_RETURN {
                if app.phase == 0 {
                    app.start_install();
                } else if app.phase == 2 {
                    app.finish();
                }
                return 0;
            }
            0
        }
        WM_INSTALL_PROGRESS => {
            app.handle_progress(wparam as i32, lparam != 0);
            0
        }
        WM_INSTALL_DONE => {
            app.handle_done();
            0
        }
        win::WM_CLOSE => {
            if app.phase == 1 {
                return 0;
            }
            win::DestroyWindow(hwnd);
            0
        }
        win::WM_DESTROY => {
            win::PostQuitMessage(0);
            0
        }
        _ => win::DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}