//! Hand-written WebView2 COM bindings (zero external crates).
#![allow(non_snake_case, dead_code)]

use crate::win::{self, GUID, HWND, LPWSTR, RECT};
use std::ffi::c_void;
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};

pub type HRESULT = i32;
const S_OK: HRESULT = 0;
const E_NOINTERFACE: HRESULT = 0x80004002u32 as i32;
const E_POINTER: HRESULT = 0x80004003u32 as i32;

pub const IID_ICORE_WEBVIEW2: GUID = GUID::new(0x76eceacb, 0x0462, 0x4d94, [0xac, 0x83, 0x42, 0x3a, 0x67, 0x93, 0x77, 0x5e]);
pub const IID_ICORE_WEBVIEW2_3: GUID = GUID::new(0xA0D6DF20, 0x3B92, 0x416D, [0xAA, 0x0C, 0x43, 0x7A, 0x9C, 0x72, 0x78, 0x57]);
pub const IID_ICORE_WEBVIEW2_11: GUID = GUID::new(0x0be78e56, 0xc193, 0x4051, [0xb9, 0x43, 0x23, 0xb4, 0x60, 0xc0, 0x8b, 0xdb]);
pub const IID_ENV: GUID = GUID::new(0xb96d755e, 0x0319, 0x4e92, [0xa2, 0x96, 0x23, 0x43, 0x6f, 0x46, 0xa1, 0xfc]);
pub const IID_CONTROLLER: GUID = GUID::new(0x4d00c0d1, 0x9434, 0x4eb6, [0x80, 0x78, 0x86, 0x97, 0xa5, 0x60, 0x33, 0x4f]);
pub const IID_SETTINGS: GUID = GUID::new(0xe562e4f0, 0xd7fa, 0x43ac, [0x8d, 0x71, 0xc0, 0x51, 0x50, 0x49, 0x9f, 0x00]);
pub const IID_SETTINGS3: GUID = GUID::new(0xfdb5ab74, 0xaf33, 0x4854, [0x84, 0xf0, 0x0a, 0x63, 0x1d, 0xeb, 0x5e, 0xba]);
pub const IID_SETTINGS9: GUID = GUID::new(0x0528a73b, 0xe92d, 0x49f4, [0x92, 0x7a, 0xe5, 0x47, 0xdd, 0xda, 0xa3, 0x7d]);

pub const IID_ENV_COMPLETED: GUID = GUID::new(0x4e8a3389, 0xc9d8, 0x4bd2, [0xb6, 0xb5, 0x12, 0x4f, 0xee, 0x6c, 0xc1, 0x4d]);
pub const IID_CONTROLLER_COMPLETED: GUID = GUID::new(0x6c4819f3, 0xc9b7, 0x4260, [0x81, 0x27, 0xc9, 0xf5, 0xbd, 0xe7, 0xf6, 0x8c]);
pub const IID_EXECUTE_SCRIPT_COMPLETED: GUID = GUID::new(0x49511172, 0xcc67, 0x4bca, [0x99, 0x23, 0x13, 0x71, 0x12, 0xf4, 0xc4, 0xcc]);
pub const IID_ADD_SCRIPT_COMPLETED: GUID = GUID::new(0xb99369f3, 0x9b11, 0x47b5, [0xbc, 0x6f, 0x8e, 0x78, 0x95, 0xfc, 0xea, 0x17]);
pub const IID_TRY_SUSPEND_COMPLETED: GUID = GUID::new(0x00f206a7, 0x9d17, 0x4605, [0x91, 0xf6, 0x4e, 0x8e, 0x4d, 0xe1, 0x92, 0xe3]);
pub const IID_NAV_STARTING: GUID = GUID::new(0x9adbe429, 0xf36d, 0x432b, [0x9d, 0xdc, 0xf8, 0x88, 0x1f, 0xbd, 0x76, 0xe3]);
pub const IID_NAV_COMPLETED: GUID = GUID::new(0xd33a35bf, 0x1c49, 0x4f98, [0x93, 0xab, 0x00, 0x6e, 0x05, 0x33, 0xfe, 0x1c]);
pub const IID_NEW_WINDOW: GUID = GUID::new(0xd4c185fe, 0xc81c, 0x4989, [0x97, 0xaf, 0x2d, 0x3f, 0xa7, 0xab, 0x56, 0x51]);
pub const IID_WEB_MESSAGE: GUID = GUID::new(0x57213f19, 0x00e6, 0x49fa, [0x8e, 0x07, 0x89, 0x8e, 0xa0, 0x1e, 0xcb, 0xd2]);
pub const IID_CONTEXT_MENU: GUID = GUID::new(0x04d3fe1d, 0xab87, 0x42fb, [0xa8, 0x98, 0xda, 0x24, 0x1d, 0x35, 0xb6, 0x3c]);
pub const IID_PROCESS_FAILED: GUID = GUID::new(0x79e0aea4, 0x990b, 0x42d9, [0xaa, 0x1d, 0x0f, 0xcc, 0x2e, 0x5b, 0xc7, 0xf1]);

type EventFn = Box<dyn Fn(*mut c_void, *mut c_void)>;
type CompletedFn = Box<dyn Fn(HRESULT, *mut c_void)>;

enum HandlerFn {
    Event(EventFn),
    Completed(CompletedFn),
}

#[repr(C)]
struct ComHandler {
    vtbl: *const c_void,
    refcount: AtomicU32,
    iid: GUID,
    func: HandlerFn,
}

type QiFn = unsafe extern "system" fn(*mut ComHandler, *const GUID, *mut *mut c_void) -> HRESULT;
type RefFn = unsafe extern "system" fn(*mut ComHandler) -> u32;
type EventInvokeFn = unsafe extern "system" fn(*mut ComHandler, *mut c_void, *mut c_void) -> HRESULT;
type CompletedInvokeFn = unsafe extern "system" fn(*mut ComHandler, HRESULT, *mut c_void) -> HRESULT;

#[repr(C)]
struct EventVtbl {
    qi: QiFn,
    addref: RefFn,
    release: RefFn,
    invoke: EventInvokeFn,
}

#[repr(C)]
struct CompletedVtbl {
    qi: QiFn,
    addref: RefFn,
    release: RefFn,
    invoke: CompletedInvokeFn,
}

unsafe extern "system" fn handler_qi(this: *mut ComHandler, riid: *const GUID, ppv: *mut *mut c_void) -> HRESULT {
    if this.is_null() || riid.is_null() || ppv.is_null() {
        return E_POINTER;
    }
    let h = &*this;
    let iid = *riid;
    if iid == h.iid || iid == win::IID_IUNKNOWN {
        handler_addref(this);
        *ppv = this as *mut c_void;
        S_OK
    } else {
        crate::desktop::dlog(&format!("handler_qi mismatch {:?}", iid));
        *ppv = std::ptr::null_mut();
        E_NOINTERFACE
    }
}

unsafe extern "system" fn handler_addref(this: *mut ComHandler) -> u32 {
    if this.is_null() {
        return 0;
    }
    let h = &*this;
    h.refcount.fetch_add(1, Ordering::SeqCst) + 1
}

unsafe extern "system" fn handler_release(this: *mut ComHandler) -> u32 {
    if this.is_null() {
        return 0;
    }
    let h = &*this;
    let prev = h.refcount.fetch_sub(1, Ordering::SeqCst);
    if prev == 1 {
        drop(Box::from_raw(this));
        0
    } else {
        prev - 1
    }
}

unsafe extern "system" fn event_invoke(this: *mut ComHandler, sender: *mut c_void, args: *mut c_void) -> HRESULT {
    if this.is_null() {
        return S_OK;
    }
    crate::desktop::dlog("event_invoke");
    let h = &*this;
    if let HandlerFn::Event(f) = &h.func {
        f(sender, args);
    }
    S_OK
}

unsafe extern "system" fn completed_invoke(this: *mut ComHandler, error_code: HRESULT, result: *mut c_void) -> HRESULT {
    if this.is_null() {
        return S_OK;
    }
    crate::desktop::dlog(&format!("completed_invoke hr=0x{:08X}", error_code as u32));
    let h = &*this;
    if let HandlerFn::Completed(f) = &h.func {
        f(error_code, result);
    }
    S_OK
}

static EVENT_VTBL: EventVtbl = EventVtbl {
    qi: handler_qi,
    addref: handler_addref,
    release: handler_release,
    invoke: event_invoke,
};

static COMPLETED_VTBL: CompletedVtbl = CompletedVtbl {
    qi: handler_qi,
    addref: handler_addref,
    release: handler_release,
    invoke: completed_invoke,
};

/// Creates an event handler COM object. The returned pointer owns one reference
/// that is intentionally kept for the lifetime of the process (single window).
pub fn make_event_handler<F>(iid: GUID, f: F) -> *mut c_void
where
    F: Fn(*mut c_void, *mut c_void) + 'static,
{
    let boxed = Box::new(ComHandler {
        vtbl: &EVENT_VTBL as *const EventVtbl as *const c_void,
        refcount: AtomicU32::new(1),
        iid,
        func: HandlerFn::Event(Box::new(f)),
    });
    Box::into_raw(boxed) as *mut c_void
}

/// Creates an async-completed handler COM object (keeps one reference for process lifetime).
pub fn make_completed_handler<F>(iid: GUID, f: F) -> *mut c_void
where
    F: Fn(HRESULT, *mut c_void) + 'static,
{
    let boxed = Box::new(ComHandler {
        vtbl: &COMPLETED_VTBL as *const CompletedVtbl as *const c_void,
        refcount: AtomicU32::new(1),
        iid,
        func: HandlerFn::Completed(Box::new(f)),
    });
    Box::into_raw(boxed) as *mut c_void
}

// ---------------------------------------------------------------------------
// WebView2Loader
// ---------------------------------------------------------------------------

type CreateEnvFn = unsafe extern "system" fn(*const u16, *const u16, *mut c_void, *mut c_void) -> HRESULT;

pub struct Loader {
    #[allow(dead_code)]
    module: win::HMODULE,
    create_env: CreateEnvFn,
}

pub fn load_loader() -> Result<Loader, String> {
    unsafe {
        let exe_dir = win::current_exe_dir();
        let mut module: win::HMODULE = std::ptr::null_mut();
        if !exe_dir.is_empty() {
            let local = Path::new(&exe_dir).join("WebView2Loader.dll");
            if local.exists() {
                module = win::LoadLibraryW(win::wide_os(&local).as_ptr());
            }
        }
        if module.is_null() {
            let fallback = win::wide("WebView2Loader.dll");
            module = win::LoadLibraryW(fallback.as_ptr());
        }
        if module.is_null() {
            return Err("无法加载 WebView2Loader.dll".to_string());
        }
        let proc = win::GetProcAddress(module, b"CreateCoreWebView2EnvironmentWithOptions\0".as_ptr());
        if proc.is_null() {
            return Err("WebView2Loader.dll 缺少 CreateCoreWebView2EnvironmentWithOptions".to_string());
        }
        let create_env: CreateEnvFn = std::mem::transmute(proc);
        Ok(Loader { module, create_env })
    }
}

pub fn create_environment(loader: &Loader, user_data_dir: &str, handler: *mut c_void) -> Result<(), String> {
    let far: *const u16 = std::ptr::null();
    let wide_ud = win::wide(user_data_dir);
    let hr = unsafe { (loader.create_env)(far, wide_ud.as_ptr(), std::ptr::null_mut(), handler) };
    if hr < 0 {
        return Err(format!("创建 WebView2 环境失败（HRESULT 0x{:08X}）", hr as u32));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Raw COM wrappers
// ---------------------------------------------------------------------------

pub unsafe fn environment_create_controller(env: *mut c_void, parent: HWND, handler: *mut c_void) -> HRESULT {
    type F = unsafe extern "system" fn(*mut c_void, HWND, *mut c_void) -> HRESULT;
    let f: F = win::vtable_fn(env, 3);
    f(env, parent, handler)
}

pub unsafe fn environment_browser_version(env: *mut c_void) -> String {
    type F = unsafe extern "system" fn(*mut c_void, *mut LPWSTR) -> HRESULT;
    let f: F = win::vtable_fn(env, 5);
    let mut out: LPWSTR = std::ptr::null_mut();
    if f(env, &mut out) >= 0 {
        win::take_wide_string(out)
    } else {
        String::new()
    }
}

pub unsafe fn controller_get_visible(controller: *mut c_void) -> i32 {
    type F = unsafe extern "system" fn(*mut c_void, *mut i32) -> HRESULT;
    let f: F = win::vtable_fn(controller, 3);
    let mut v: i32 = -1;
    let _ = f(controller, &mut v);
    v
}

pub unsafe fn controller_put_visible(controller: *mut c_void, visible: bool) -> HRESULT {
    type F = unsafe extern "system" fn(*mut c_void, i32) -> HRESULT;
    let f: F = win::vtable_fn(controller, 4);
    f(controller, if visible { 1 } else { 0 })
}

pub unsafe fn controller_parent_window(controller: *mut c_void) -> HWND {
    type F = unsafe extern "system" fn(*mut c_void, *mut HWND) -> HRESULT;
    let f: F = win::vtable_fn(controller, 21);
    let mut v: HWND = std::ptr::null_mut();
    let _ = f(controller, &mut v);
    v
}

pub unsafe fn controller_get_bounds(controller: *mut c_void) -> RECT {
    type F = unsafe extern "system" fn(*mut c_void, *mut RECT) -> HRESULT;
    let f: F = win::vtable_fn(controller, 5);
    let mut r = RECT::default();
    let _ = f(controller, &mut r);
    r
}

pub unsafe fn core_browser_process_id(core: *mut c_void) -> u32 {
    type F = unsafe extern "system" fn(*mut c_void, *mut u32) -> HRESULT;
    let f: F = win::vtable_fn(core, 37);
    let mut v: u32 = 0;
    let _ = f(core, &mut v);
    v
}

pub unsafe fn controller_put_bounds(controller: *mut c_void, rect: RECT) -> HRESULT {
    type F = unsafe extern "system" fn(*mut c_void, RECT) -> HRESULT;
    let f: F = win::vtable_fn(controller, 6);
    f(controller, rect)
}

pub unsafe fn controller_move_focus(controller: *mut c_void, reason: i32) {
    type F = unsafe extern "system" fn(*mut c_void, i32) -> HRESULT;
    let f: F = win::vtable_fn(controller, 12);
    f(controller, reason);
}

pub unsafe fn controller_close(controller: *mut c_void) {
    type F = unsafe extern "system" fn(*mut c_void) -> HRESULT;
    let f: F = win::vtable_fn(controller, 24);
    f(controller);
}

pub unsafe fn controller_core(controller: *mut c_void) -> *mut c_void {
    type F = unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> HRESULT;
    let f: F = win::vtable_fn(controller, 25);
    let mut out: *mut c_void = std::ptr::null_mut();
    if f(controller, &mut out) >= 0 {
        out
    } else {
        std::ptr::null_mut()
    }
}

pub unsafe fn core_get_settings(core: *mut c_void) -> *mut c_void {
    type F = unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> HRESULT;
    let f: F = win::vtable_fn(core, 3);
    let mut out: *mut c_void = std::ptr::null_mut();
    if f(core, &mut out) >= 0 {
        out
    } else {
        std::ptr::null_mut()
    }
}

pub unsafe fn core_source(core: *mut c_void) -> String {
    type F = unsafe extern "system" fn(*mut c_void, *mut LPWSTR) -> HRESULT;
    let f: F = win::vtable_fn(core, 4);
    let mut out: LPWSTR = std::ptr::null_mut();
    if f(core, &mut out) >= 0 {
        win::take_wide_string(out)
    } else {
        String::new()
    }
}

pub unsafe fn core_navigate(core: *mut c_void, uri: &str) -> HRESULT {
    type F = unsafe extern "system" fn(*mut c_void, *const u16) -> HRESULT;
    let f: F = win::vtable_fn(core, 5);
    let u = win::wide(uri);
    f(core, u.as_ptr())
}

pub unsafe fn core_add_nav_starting(core: *mut c_void, handler: *mut c_void) -> HRESULT {
    type F = unsafe extern "system" fn(*mut c_void, *mut c_void, *mut i64) -> HRESULT;
    let f: F = win::vtable_fn(core, 7);
    let mut token: i64 = 0;
    f(core, handler, &mut token)
}

pub unsafe fn core_add_nav_completed(core: *mut c_void, handler: *mut c_void) -> HRESULT {
    type F = unsafe extern "system" fn(*mut c_void, *mut c_void, *mut i64) -> HRESULT;
    let f: F = win::vtable_fn(core, 15);
    let mut token: i64 = 0;
    f(core, handler, &mut token)
}

pub unsafe fn core_add_script_on_created(core: *mut c_void, script: &str, handler: *mut c_void) -> HRESULT {
    type F = unsafe extern "system" fn(*mut c_void, *const u16, *mut c_void) -> HRESULT;
    let f: F = win::vtable_fn(core, 27);
    let s = win::wide(script);
    f(core, s.as_ptr(), handler)
}

pub unsafe fn core_execute_script(core: *mut c_void, script: &str, handler: *mut c_void) -> HRESULT {
    type F = unsafe extern "system" fn(*mut c_void, *const u16, *mut c_void) -> HRESULT;
    let f: F = win::vtable_fn(core, 29);
    let s = win::wide(script);
    f(core, s.as_ptr(), handler)
}

pub unsafe fn core_post_web_message_json(core: *mut c_void, payload: &str) -> HRESULT {
    type F = unsafe extern "system" fn(*mut c_void, *const u16) -> HRESULT;
    let f: F = win::vtable_fn(core, 32);
    let s = win::wide(payload);
    f(core, s.as_ptr())
}

pub unsafe fn core_add_web_message(core: *mut c_void, handler: *mut c_void) -> HRESULT {
    type F = unsafe extern "system" fn(*mut c_void, *mut c_void, *mut i64) -> HRESULT;
    let f: F = win::vtable_fn(core, 34);
    let mut token: i64 = 0;
    f(core, handler, &mut token)
}

pub unsafe fn core_add_new_window(core: *mut c_void, handler: *mut c_void) -> HRESULT {
    type F = unsafe extern "system" fn(*mut c_void, *mut c_void, *mut i64) -> HRESULT;
    let f: F = win::vtable_fn(core, 44);
    let mut token: i64 = 0;
    f(core, handler, &mut token)
}

pub unsafe fn core_add_process_failed(core: *mut c_void, handler: *mut c_void) -> HRESULT {
    type F = unsafe extern "system" fn(*mut c_void, *mut c_void, *mut i64) -> HRESULT;
    let f: F = win::vtable_fn(core, 25);
    let mut token: i64 = 0;
    f(core, handler, &mut token)
}

pub unsafe fn process_failed_kind(args: *mut c_void) -> i32 {
    type F = unsafe extern "system" fn(*mut c_void, *mut i32) -> HRESULT;
    let f: F = win::vtable_fn(args, 3);
    let mut v: i32 = 0;
    let _ = f(args, &mut v);
    v
}

pub unsafe fn core_document_title(core: *mut c_void) -> String {
    type F = unsafe extern "system" fn(*mut c_void, *mut LPWSTR) -> HRESULT;
    let f: F = win::vtable_fn(core, 48);
    let mut out: LPWSTR = std::ptr::null_mut();
    if f(core, &mut out) >= 0 {
        win::take_wide_string(out)
    } else {
        String::new()
    }
}

pub unsafe fn settings_put_bool(settings: *mut c_void, index: usize, value: bool) -> HRESULT {
    type F = unsafe extern "system" fn(*mut c_void, i32) -> HRESULT;
    let f: F = win::vtable_fn(settings, index);
    f(settings, if value { 1 } else { 0 })
}

pub unsafe fn core_add_context_menu(core: *mut c_void, handler: *mut c_void) -> HRESULT {
    let wide11 = win::query_interface::<c_void>(core, &IID_ICORE_WEBVIEW2_11);
    if let Some(w11) = wide11 {
        type F = unsafe extern "system" fn(*mut c_void, *mut c_void, *mut i64) -> HRESULT;
        let f: F = win::vtable_fn(w11, 100);
        let mut token: i64 = 0;
        let hr = f(w11, handler, &mut token);
        win::com_release(w11);
        hr
    } else {
        E_NOINTERFACE
    }
}

pub unsafe fn core_try_suspend(core: *mut c_void, handler: *mut c_void) -> bool {
    if let Some(w3) = win::query_interface::<c_void>(core, &IID_ICORE_WEBVIEW2_3) {
        type F = unsafe extern "system" fn(*mut c_void, *mut c_void) -> HRESULT;
        let f: F = win::vtable_fn(w3, 68);
        let hr = f(w3, handler);
        win::com_release(w3);
        hr >= 0
    } else {
        false
    }
}

pub unsafe fn core_resume(core: *mut c_void) {
    if let Some(w3) = win::query_interface::<c_void>(core, &IID_ICORE_WEBVIEW2_3) {
        type F = unsafe extern "system" fn(*mut c_void) -> HRESULT;
        let f: F = win::vtable_fn(w3, 69);
        f(w3);
        win::com_release(w3);
    }
}

/// ICoreWebView2_19::put_MemoryUsageTargetLevel (0 = Normal, 1 = Low).
/// Best-effort background memory reduction when minimized / restored.
pub unsafe fn core_set_memory_low(core: *mut c_void, low: bool) {
    const IID_ICORE_WEBVIEW2_19: GUID = GUID::new(
        0x6921f954,
        0x79b0,
        0x437f,
        [0xa9, 0x97, 0xc8, 0x58, 0x11, 0x89, 0x7c, 0x68],
    );
    if let Some(w19) = win::query_interface::<c_void>(core, &IID_ICORE_WEBVIEW2_19) {
        type F = unsafe extern "system" fn(*mut c_void, i32) -> HRESULT;
        let f: F = win::vtable_fn(w19, 120);
        let _ = f(w19, if low { 1 } else { 0 });
        win::com_release(w19);
    }
}

/// Applies the same WebView2 settings as the C# version.
pub unsafe fn apply_settings(core: *mut c_void) {
    let settings = core_get_settings(core);
    if settings.is_null() {
        return;
    }
    // Base ICoreWebView2Settings (propget index = put index - 1)
    settings_put_bool(settings, 10, false); // put_IsStatusBarEnabled = false
    settings_put_bool(settings, 12, false); // put_AreDevToolsEnabled = false
    settings_put_bool(settings, 14, true); // put_AreDefaultContextMenusEnabled = true
    settings_put_bool(settings, 18, false); // put_IsZoomControlEnabled = false
    settings_put_bool(settings, 20, false); // put_IsBuiltInErrorPageEnabled = false
    // Settings3: AreBrowserAcceleratorKeysEnabled = false
    if let Some(s3) = win::query_interface::<c_void>(settings, &IID_SETTINGS3) {
        let _ = settings_put_bool(s3, 24, false);
        win::com_release(s3);
    }
    // Settings9: IsNonClientRegionSupportEnabled = true
    if let Some(s9) = win::query_interface::<c_void>(settings, &IID_SETTINGS9) {
        let _ = settings_put_bool(s9, 38, true);
        win::com_release(s9);
    }
    win::com_release(settings);
}

pub unsafe fn core_is_editable(target: *mut c_void) -> bool {
    if target.is_null() {
        return false;
    }
    type F = unsafe extern "system" fn(*mut c_void, *mut i32) -> HRESULT;
    let f: F = win::vtable_fn(target, 4);
    let mut v: i32 = 0;
    if f(target, &mut v) >= 0 {
        v != 0
    } else {
        false
    }
}

struct MenuPointers(*mut c_void, *mut c_void);

/// Implements the trimmed native context menu (cut/copy/paste for editable fields, copy for messages).
pub unsafe fn filter_context_menu(args: *mut c_void) {
    let mut collection: *mut c_void = std::ptr::null_mut();
    type GetItems = unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> HRESULT;
    let get_items: GetItems = win::vtable_fn(args, 3);
    if get_items(args, &mut collection) < 0 || collection.is_null() {
        return;
    }
    let mut target: *mut c_void = std::ptr::null_mut();
    type GetTarget = unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> HRESULT;
    let get_target: GetTarget = win::vtable_fn(args, 4);
    let _ = get_target(args, &mut target);
    let editable = core_is_editable(target);
    if !target.is_null() {
        win::com_release(target);
    }

    type GetCount = unsafe extern "system" fn(*mut c_void, *mut u32) -> HRESULT;
    type GetAt = unsafe extern "system" fn(*mut c_void, u32, *mut *mut c_void) -> HRESULT;
    type RemoveAt = unsafe extern "system" fn(*mut c_void, u32) -> HRESULT;
    let get_count: GetCount = win::vtable_fn(collection, 3);
    let get_at: GetAt = win::vtable_fn(collection, 4);
    let remove_at: RemoveAt = win::vtable_fn(collection, 5);

    let mut count: u32 = 0;
    if get_count(collection, &mut count) >= 0 {
        let mut i = count as i32 - 1;
        while i >= 0 {
            let mut item: *mut c_void = std::ptr::null_mut();
            if get_at(collection, i as u32, &mut item) >= 0 && !item.is_null() {
                type GetKind = unsafe extern "system" fn(*mut c_void, *mut i32) -> HRESULT;
                let get_kind: GetKind = win::vtable_fn(item, 8);
                let mut kind: i32 = 0;
                get_kind(item, &mut kind);
                if kind == 3 {
                    remove_at(collection, i as u32);
                    win::com_release(item);
                    i -= 1;
                    continue;
                }
                type GetStr = unsafe extern "system" fn(*mut c_void, *mut LPWSTR) -> HRESULT;
                let get_name: GetStr = win::vtable_fn(item, 3);
                let get_label: GetStr = win::vtable_fn(item, 4);
                let mut name_ptr: LPWSTR = std::ptr::null_mut();
                let mut label_ptr: LPWSTR = std::ptr::null_mut();
                let _ = get_name(item, &mut name_ptr);
                let _ = get_label(item, &mut label_ptr);
                let name = win::take_wide_string(name_ptr).to_lowercase();
                let label = win::take_wide_string(label_ptr);
                let is_cut = name == "cut" || label == "剪切" || label == "Cut";
                let is_copy = name == "copy" || label == "复制" || label == "Copy";
                let is_paste = name == "paste" || label == "粘贴" || label == "Paste";
                let keep = if editable {
                    is_cut || is_copy || is_paste
                } else {
                    is_copy
                };
                if !keep {
                    remove_at(collection, i as u32);
                }
                win::com_release(item);
            }
            i -= 1;
        }
        if get_count(collection, &mut count) >= 0 && count == 0 {
            type PutHandled = unsafe extern "system" fn(*mut c_void, i32) -> HRESULT;
            let put_handled: PutHandled = win::vtable_fn(args, 9);
            put_handled(args, 1);
        }
    }
    win::com_release(collection);
}

pub unsafe fn nav_starting_uri(args: *mut c_void) -> String {
    type F = unsafe extern "system" fn(*mut c_void, *mut LPWSTR) -> HRESULT;
    let f: F = win::vtable_fn(args, 3);
    let mut out: LPWSTR = std::ptr::null_mut();
    if f(args, &mut out) >= 0 {
        win::take_wide_string(out)
    } else {
        String::new()
    }
}

pub unsafe fn nav_starting_cancel(args: *mut c_void, cancel: bool) {
    type F = unsafe extern "system" fn(*mut c_void, i32) -> HRESULT;
    let f: F = win::vtable_fn(args, 8);
    f(args, if cancel { 1 } else { 0 });
}

pub unsafe fn nav_completed_success(args: *mut c_void) -> bool {
    type F = unsafe extern "system" fn(*mut c_void, *mut i32) -> HRESULT;
    let f: F = win::vtable_fn(args, 3);
    let mut v: i32 = 0;
    if f(args, &mut v) >= 0 {
        v != 0
    } else {
        false
    }
}

pub unsafe fn nav_completed_error(args: *mut c_void) -> i32 {
    type F = unsafe extern "system" fn(*mut c_void, *mut i32) -> HRESULT;
    let f: F = win::vtable_fn(args, 4);
    let mut v: i32 = 0;
    if f(args, &mut v) >= 0 {
        v
    } else {
        0
    }
}

pub unsafe fn new_window_uri(args: *mut c_void) -> String {
    type F = unsafe extern "system" fn(*mut c_void, *mut LPWSTR) -> HRESULT;
    let f: F = win::vtable_fn(args, 3);
    let mut out: LPWSTR = std::ptr::null_mut();
    if f(args, &mut out) >= 0 {
        win::take_wide_string(out)
    } else {
        String::new()
    }
}

pub unsafe fn new_window_handled(args: *mut c_void) {
    type F = unsafe extern "system" fn(*mut c_void, i32) -> HRESULT;
    let f: F = win::vtable_fn(args, 7);
    f(args, 1);
}

pub unsafe fn web_message_try_string(args: *mut c_void) -> Option<String> {
    type F = unsafe extern "system" fn(*mut c_void, *mut LPWSTR) -> HRESULT;
    let f: F = win::vtable_fn(args, 5);
    let mut out: LPWSTR = std::ptr::null_mut();
    if f(args, &mut out) >= 0 && !out.is_null() {
        Some(win::take_wide_string(out))
    } else {
        None
    }
}

pub unsafe fn web_message_as_json(args: *mut c_void) -> String {
    type F = unsafe extern "system" fn(*mut c_void, *mut LPWSTR) -> HRESULT;
    let f: F = win::vtable_fn(args, 4);
    let mut out: LPWSTR = std::ptr::null_mut();
    if f(args, &mut out) >= 0 && !out.is_null() {
        win::take_wide_string(out)
    } else {
        String::new()
    }
}