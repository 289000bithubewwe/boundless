//! Native built-in headless browser plugin for boundlss (zero extra dependencies).
//!
//! Strategy: reuse the system Microsoft Edge / Google Chrome in headless mode with a
//! throw-away profile, then drive it through the Chrome DevTools Protocol over a tiny
//! hand-written WebSocket client. No Node, no Playwright, no bundled Chromium.
//!
//! The browser process stays alive (hidden) between tool calls so the AI can open a page,
//! read a compact snapshot, click/type/press, and take a screenshot in follow-up calls.
//! Idle instances are reaped after 5 minutes; the process is also bound to a kill-on-close
//! Job Object so it can never outlive boundlss.

use crate::json::{self, Json};
use crate::win;
use std::fs;
use std::io::{Read, Write};
use std::net::{Shutdown, TcpStream};
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const CREATE_NO_WINDOW: u32 = 0x08000000;
const IDLE_TIMEOUT: Duration = Duration::from_secs(300);
const NAV_TIMEOUT_MS: u64 = 10_000;
const SNAPSHOT_MAX_ELS: usize = 60;
const MAX_WS_PAYLOAD: usize = 48 * 1024 * 1024;

static BROWSER: OnceLock<Mutex<Option<BrowserState>>> = OnceLock::new();
static REAPER: OnceLock<()> = OnceLock::new();
static CDP_SEQ: AtomicU64 = AtomicU64::new(1);
static LAUNCH_SEQ: AtomicU64 = AtomicU64::new(1);
static MASK_SEQ: AtomicU64 = AtomicU64::new(1);

fn browser_mutex() -> &'static Mutex<Option<BrowserState>> {
    BROWSER.get_or_init(|| Mutex::new(None))
}

fn lock_browser() -> MutexGuard<'static, Option<BrowserState>> {
    match browser_mutex().lock() {
        Ok(g) => g,
        Err(poison) => poison.into_inner(),
    }
}

fn next_cdp_id() -> u64 {
    CDP_SEQ.fetch_add(1, Ordering::SeqCst)
}

fn obj(items: Vec<(&str, Json)>) -> Json {
    Json::obj(items)
}

fn fail(code: &str, message: &str) -> Json {
    obj(vec![
        ("ok", Json::Bool(false)),
        ("code", Json::Str(code.to_string())),
        ("error", Json::Str(message.to_string())),
    ])
}

fn cancelled_json() -> Json {
    obj(vec![
        ("ok", Json::Bool(false)),
        ("cancelled", Json::Bool(true)),
        ("code", Json::Str("CANCELLED".to_string())),
        ("error", Json::Str("用户取消了任务".to_string())),
    ])
}

fn is_cancelled(cancel: Option<&AtomicBool>) -> bool {
    cancel.map(|c| c.load(Ordering::SeqCst)).unwrap_or(false)
}

/// Sleep in short slices so cancellation reaches the executor within ~50 ms.
fn sleep_cancel(ms: u64, cancel: Option<&AtomicBool>) -> bool {
    let deadline = Instant::now() + Duration::from_millis(ms);
    loop {
        if is_cancelled(cancel) {
            return false;
        }
        let now = Instant::now();
        if now >= deadline {
            return true;
        }
        let left = deadline.saturating_duration_since(now);
        thread::sleep(left.min(Duration::from_millis(40)));
    }
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn push_field(v: &mut Json, key: &str, val: Json) {
    if let Json::Obj(items) = v {
        items.retain(|(k, _)| k != key);
        items.push((key.to_string(), val));
    }
}

fn js_literal(s: &str) -> String {
    json::to_string(&Json::Str(s.to_string()))
}

fn clip_chars(s: &str, max: usize) -> (String, bool) {
    let total = s.chars().count();
    if total <= max {
        (s.to_string(), false)
    } else {
        let out: String = s.chars().take(max).collect();
        (out, true)
    }
}

fn json_to_text(v: &Json) -> String {
    match v {
        Json::Null => "undefined".to_string(),
        Json::Bool(b) => b.to_string(),
        Json::Num(n) => {
            if n.fract() == 0.0 && n.abs() < 9.0e15 {
                format!("{}", *n as i64)
            } else {
                format!("{}", n)
            }
        }
        Json::Str(s) => s.clone(),
        other => json::to_string(other),
    }
}

// ---------------------------------------------------------------------------
// Minimal Base64 decoder (for screenshots)
// ---------------------------------------------------------------------------

fn b64_val(c: u8) -> Option<u8> {
    match c {
        b'A'..=b'Z' => Some(c - b'A'),
        b'a'..=b'z' => Some(c - b'a' + 26),
        b'0'..=b'9' => Some(c - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    let mut out: Vec<u8> = Vec::with_capacity(input.len() * 3 / 4 + 3);
    let mut buf: u32 = 0;
    let mut bits: u32 = 0;
    for b in input.bytes() {
        if b == b'=' {
            break;
        }
        if b == b'\r' || b == b'\n' || b == b' ' || b == b'\t' {
            continue;
        }
        let v = b64_val(b).ok_or_else(|| "截图数据 Base64 解码失败".to_string())? as u32;
        buf = (buf << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// WebSocket client (RFC 6455, text frames only, masked client frames)
// ---------------------------------------------------------------------------

struct WsConn {
    stream: TcpStream,
    pending: Vec<u8>,
}

fn mask_key() -> [u8; 4] {
    let mut x = MASK_SEQ.fetch_add(1, Ordering::Relaxed)
        ^ ((now_ms() as u64) << 17)
        ^ ((std::process::id() as u64) << 7);
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    let v = x.wrapping_mul(0x2545F4914F6CDD1D);
    [(v >> 24) as u8, (v >> 16) as u8, (v >> 8) as u8, v as u8]
}

impl WsConn {
    fn connect(ws_url: &str) -> Result<WsConn, String> {
        let rest = ws_url.strip_prefix("ws://").ok_or_else(|| format!("不支持的 WebSocket 地址：{}", ws_url))?;
        let (host_port, path) = match rest.find('/') {
            Some(i) => (&rest[..i], &rest[i..]),
            None => (rest, "/"),
        };
        let (host, port) = match host_port.rfind(':') {
            Some(i) => (&host_port[..i], host_port[i + 1..].parse::<u16>().unwrap_or(80)),
            None => (host_port, 80),
        };
        let addr = format!("{}:{}", host, port);
        let mut stream = TcpStream::connect(&addr).map_err(|e| format!("无法连接浏览器调试端口：{}", e))?;
        let _ = stream.set_nodelay(true);
        let _ = stream.set_read_timeout(Some(Duration::from_millis(20_000)));
        let _ = stream.set_write_timeout(Some(Duration::from_millis(10_000)));
        let key = "Ym91bmRsc3MtYnJvd3Nlcg==";
        let req = format!(
            "GET {} HTTP/1.1\r\nHost: {}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {}\r\nSec-WebSocket-Version: 13\r\n\r\n",
            path, host_port, key
        );
        stream.write_all(req.as_bytes()).map_err(|e| format!("浏览器调试握手发送失败：{}", e))?;
        let mut raw: Vec<u8> = Vec::new();
        let mut tmp = [0u8; 2048];
        let header_end;
        loop {
            let n = stream.read(&mut tmp).map_err(|e| format!("浏览器调试握手读取失败：{}", e))?;
            if n == 0 {
                return Err("浏览器调试连接已关闭".to_string());
            }
            raw.extend_from_slice(&tmp[..n]);
            if let Some(pos) = find_bytes(&raw, b"\r\n\r\n") {
                header_end = pos + 4;
                break;
            }
            if raw.len() > 16 * 1024 {
                return Err("浏览器调试握手响应异常".to_string());
            }
        }
        let head = String::from_utf8_lossy(&raw[..header_end]).to_string();
        let first = head.lines().next().unwrap_or("");
        if !first.contains(" 101") {
            return Err(format!("浏览器调试握手被拒绝：{}", first.trim()));
        }
        let pending = raw[header_end..].to_vec();
        Ok(WsConn { stream, pending })
    }

    fn close(&mut self) {
        let _ = self.stream.shutdown(Shutdown::Both);
    }

    fn read_exact(&mut self, n: usize) -> Result<Vec<u8>, String> {
        let mut out: Vec<u8> = Vec::with_capacity(n);
        if !self.pending.is_empty() {
            let take = self.pending.len().min(n);
            out.extend_from_slice(&self.pending[..take]);
            self.pending.drain(..take);
        }
        while out.len() < n {
            let mut tmp = vec![0u8; (n - out.len()).min(65536)];
            let got = self.stream.read(&mut tmp).map_err(|e| format!("读取浏览器响应失败：{}", e))?;
            if got == 0 {
                return Err("浏览器调试连接已断开".to_string());
            }
            out.extend_from_slice(&tmp[..got]);
        }
        Ok(out)
    }

    fn send_frame(&mut self, opcode: u8, payload: &[u8]) -> Result<(), String> {
        let mut frame: Vec<u8> = Vec::with_capacity(payload.len() + 14);
        frame.push(0x80 | (opcode & 0x0F));
        let len = payload.len();
        if len <= 125 {
            frame.push(0x80 | (len as u8));
        } else if len <= 65_535 {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(len as u16).to_be_bytes());
        } else {
            frame.push(0x80 | 127);
            frame.extend_from_slice(&(len as u64).to_be_bytes());
        }
        let mask = mask_key();
        frame.extend_from_slice(&mask);
        let start = frame.len();
        frame.extend_from_slice(payload);
        for i in 0..len {
            frame[start + i] ^= mask[i % 4];
        }
        self.stream.write_all(&frame).map_err(|e| format!("发送浏览器命令失败：{}", e))?;
        Ok(())
    }

    fn send_text(&mut self, text: &str) -> Result<(), String> {
        self.send_frame(0x1, text.as_bytes())
    }

    fn recv_text(&mut self) -> Result<String, String> {
        let mut assembled: Vec<u8> = Vec::new();
        loop {
            let head = self.read_exact(2)?;
            let fin = (head[0] & 0x80) != 0;
            let opcode = head[0] & 0x0F;
            let masked = (head[1] & 0x80) != 0;
            let mut len = (head[1] & 0x7F) as u64;
            if len == 126 {
                let b = self.read_exact(2)?;
                len = u16::from_be_bytes([b[0], b[1]]) as u64;
            } else if len == 127 {
                let b = self.read_exact(8)?;
                len = u64::from_be_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]);
            }
            if len as usize > MAX_WS_PAYLOAD {
                return Err("浏览器响应过大，已拒绝".to_string());
            }
            let mask = if masked { Some(self.read_exact(4)?) } else { None };
            let mut payload = self.read_exact(len as usize)?;
            if let Some(m) = mask {
                for i in 0..payload.len() {
                    payload[i] ^= m[i % 4];
                }
            }
            match opcode {
                0x9 => {
                    // Ping -> Pong with same payload.
                    let _ = self.send_frame(0xA, &payload);
                }
                0xA => {
                    // Pong -> ignore.
                }
                0x8 => return Err("浏览器调试连接已关闭".to_string()),
                0x1 | 0x2 | 0x0 => {
                    assembled.extend_from_slice(&payload);
                    if fin {
                        return String::from_utf8(assembled).map_err(|_| "浏览器响应不是有效的 UTF-8".to_string());
                    }
                }
                _ => {
                    // Ignore unknown opcodes.
                }
            }
        }
    }
}

fn find_bytes(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

// ---------------------------------------------------------------------------
// Browser process + state
// ---------------------------------------------------------------------------

struct BrowserState {
    child: Child,
    port: u16,
    target_id: String,
    ws_url: String,
    ws: WsConn,
    profile_dir: PathBuf,
    job: usize,
    last_used: Instant,
    url: String,
    title: String,
}

impl BrowserState {
    fn shutdown(&mut self) {
        self.ws.close();
        // Kill the browser process tree through the Job Object first: waiting on
        // only the parent process can stall for seconds while child processes exit.
        if self.job != 0 {
            let job = self.job as win::HANDLE;
            win::terminate_job(job);
            win::close_handle(job);
            self.job = 0;
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
        // Removing an Edge profile touches hundreds of cache files and can take
        // seconds on Windows; clean it in the background so `close` stays instant.
        let profile = self.profile_dir.clone();
        let _ = thread::Builder::new()
            .name("boundlss-browser-cleanup".to_string())
            .spawn(move || {
                for _ in 0..20 {
                    if fs::remove_dir_all(&profile).is_ok() || !profile.exists() {
                        break;
                    }
                    thread::sleep(Duration::from_millis(100));
                }
            });
    }

    fn cdp(&mut self, method: &str, params: Json) -> Result<Json, String> {
        let id = next_cdp_id();
        let req = obj(vec![
            ("id", Json::Num(id as f64)),
            ("method", Json::Str(method.to_string())),
            ("params", params),
        ]);
        self.ws.send_text(&json::to_string(&req))?;
        loop {
            let raw = self.ws.recv_text()?;
            let msg = json::parse(&raw).map_err(|e| format!("浏览器响应解析失败：{}", e))?;
            if let Some(Json::Num(n)) = msg.get("id") {
                if *n as u64 == id {
                    if let Some(err) = msg.get("error") {
                        let m = err.str_field("message");
                        return Err(format!(
                            "浏览器命令 {} 失败：{}",
                            method,
                            if m.is_empty() { "未知错误".to_string() } else { m }
                        ));
                    }
                    return Ok(msg.get("result").cloned().unwrap_or_else(|| obj(vec![])));
                }
                continue;
            }
            // Auto-dismiss JS dialogs (alert/confirm/prompt) so they never freeze automation.
            if msg.str_field("method") == "Page.javascriptDialogOpening" {
                let did = next_cdp_id();
                let dismiss = obj(vec![
                    ("id", Json::Num(did as f64)),
                    ("method", Json::Str("Page.handleJavaScriptDialog".to_string())),
                    ("params", obj(vec![("accept", Json::Bool(false))])),
                ]);
                let _ = self.ws.send_text(&json::to_string(&dismiss));
            }
        }
    }

    fn eval_js(&mut self, expression: &str, await_promise: bool) -> Result<Json, String> {
        let params = obj(vec![
            ("expression", Json::Str(expression.to_string())),
            ("returnByValue", Json::Bool(true)),
            ("awaitPromise", Json::Bool(await_promise)),
            ("userGesture", Json::Bool(true)),
        ]);
        let res = self.cdp("Runtime.evaluate", params)?;
        if let Some(details) = res.get("exceptionDetails") {
            let desc = details
                .get("exception")
                .map(|e| e.str_field("description"))
                .unwrap_or_default();
            let text = details.str_field("text");
            let msg = if !desc.trim().is_empty() {
                desc
            } else if !text.trim().is_empty() {
                text
            } else {
                "页面脚本执行异常".to_string()
            };
            return Err(msg);
        }
        Ok(res
            .get("result")
            .and_then(|r| r.get("value"))
            .cloned()
            .unwrap_or(Json::Null))
    }

    fn read_meta(&mut self) -> (String, String) {
        if let Ok(v) = self.eval_js("({url: String(location.href), title: String(document.title || '')})", false) {
            let u = v.str_field("url");
            let t = v.str_field("title");
            if !u.is_empty() {
                self.url = u;
            }
            self.title = t;
        }
        (self.url.clone(), self.title.clone())
    }
}

fn find_browser_exe() -> Option<String> {
    if let Ok(explicit) = std::env::var("BOUNDLSS_BROWSER_EXE") {
        let p = explicit.trim();
        if !p.is_empty() && Path::new(p).is_file() {
            return Some(p.to_string());
        }
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    for csidl in [win::CSIDL_PROGRAM_FILESX86, win::CSIDL_PROGRAM_FILES, win::CSIDL_LOCAL_APPDATA] {
        let base = win::known_folder(csidl);
        if base.is_empty() {
            continue;
        }
        let b = PathBuf::from(&base);
        candidates.push(b.join("Microsoft").join("Edge").join("Application").join("msedge.exe"));
        candidates.push(b.join("Google").join("Chrome").join("Application").join("chrome.exe"));
    }
    for c in candidates {
        if c.is_file() {
            return Some(c.to_string_lossy().to_string());
        }
    }
    None
}

fn cleanup_stale_profiles(base: &Path, current: &Path) {
    if let Ok(rd) = fs::read_dir(base) {
        for e in rd.flatten() {
            let p = e.path();
            if p == current {
                continue;
            }
            let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if !name.starts_with("run-") {
                continue;
            }
            let md = match e.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            let old = md
                .modified()
                .ok()
                .and_then(|m| m.elapsed().ok())
                .map(|d| d > Duration::from_secs(3600))
                .unwrap_or(false);
            if old {
                let _ = fs::remove_dir_all(&p);
            }
        }
    }
}

fn decode_chunked(mut data: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let line_end = data.windows(2).position(|w| w == b"\r\n")?;
        let size_text = String::from_utf8_lossy(&data[..line_end]);
        let size = usize::from_str_radix(size_text.split(';').next().unwrap_or("").trim(), 16).ok()?;
        data = &data[line_end + 2..];
        if size == 0 {
            return Some(out);
        }
        if data.len() < size + 2 {
            return None;
        }
        out.extend_from_slice(&data[..size]);
        data = &data[size + 2..];
    }
}

fn http_get(port: u16, path: &str) -> Result<String, String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).map_err(|e| format!("连接浏览器调试端口失败：{}", e))?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(3000)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(3000)));
    let req = format!(
        "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
        path, port
    );
    stream.write_all(req.as_bytes()).map_err(|e| format!("请求浏览器调试接口失败：{}", e))?;
    let mut raw: Vec<u8> = Vec::new();
    let mut tmp = [0u8; 4096];
    let mut header_end: Option<usize> = None;
    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    loop {
        if header_end.is_none() {
            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&raw[..pos]).to_ascii_lowercase();
                for line in head.lines() {
                    if let Some(v) = line.strip_prefix("content-length:") {
                        content_length = v.trim().parse::<usize>().ok();
                    } else if let Some(v) = line.strip_prefix("transfer-encoding:") {
                        chunked = v.contains("chunked");
                    }
                }
                header_end = Some(pos + 4);
                if let Some(len) = content_length {
                    if raw.len() >= pos + 4 + len {
                        break;
                    }
                }
            }
        } else {
            let start = header_end.unwrap();
            let body = &raw[start..];
            if let Some(len) = content_length {
                if body.len() >= len {
                    return Ok(String::from_utf8_lossy(&body[..len]).to_string());
                }
            } else if chunked {
                if let Some(decoded) = decode_chunked(body) {
                    return Ok(String::from_utf8_lossy(&decoded).to_string());
                }
            }
        }
        match stream.read(&mut tmp) {
            Ok(0) => break,
            Ok(n) => raw.extend_from_slice(&tmp[..n]),
            // Chrome's /json endpoints answer with Content-Length but may keep the
            // socket open despite `Connection: close`; stop once we have the payload.
            Err(_) => break,
        }
    }
    let raw = if let Some(start) = header_end { &raw[start..] } else { &raw[..] };
    if let Some(len) = content_length {
        return Ok(String::from_utf8_lossy(&raw[..raw.len().min(len)]).to_string());
    }
    if chunked {
        if let Some(decoded) = decode_chunked(raw) {
            return Ok(String::from_utf8_lossy(&decoded).to_string());
        }
    }
    Ok(String::from_utf8_lossy(raw).to_string())
}

fn fetch_targets(port: u16) -> Result<Vec<Json>, String> {
    let raw = http_get(port, "/json/list")?;
    let v = json::parse(raw.trim()).map_err(|e| format!("浏览器标签列表解析失败：{}", e))?;
    Ok(v.as_array().cloned().unwrap_or_default())
}

fn page_ws_target(targets: &[Json], skip_id: &str) -> Option<(String, String, String)> {
    for t in targets {
        if t.str_field("type") != "page" {
            continue;
        }
        let id = t.str_field("id");
        let ws = t.str_field("webSocketDebuggerUrl");
        if id.is_empty() || ws.is_empty() || id == skip_id {
            continue;
        }
        return Some((id, ws, t.str_field("url")));
    }
    None
}

fn wait_for_initial_page(port: u16, child: &mut Child) -> Result<(String, String, String), String> {
    let start = Instant::now();
    while start.elapsed() < Duration::from_millis(5000) {
        if let Ok(Some(_)) = child.try_wait() {
            return Err("无头浏览器提前退出".to_string());
        }
        if let Ok(targets) = fetch_targets(port) {
            if let Some(found) = page_ws_target(&targets, "") {
                return Ok(found);
            }
        }
        thread::sleep(Duration::from_millis(40));
    }
    Err("等待无头浏览器标签页超时".to_string())
}

fn launch_browser() -> Result<BrowserState, String> {
    let exe = find_browser_exe().ok_or_else(|| {
        "未找到系统 Microsoft Edge 或 Google Chrome，无法启动内置无头浏览器。请安装 Edge/Chrome，或设置环境变量 BOUNDLSS_BROWSER_EXE 指向浏览器可执行文件。".to_string()
    })?;
    let local = win::known_folder(win::CSIDL_LOCAL_APPDATA);
    if local.is_empty() {
        return Err("无法定位本地应用数据目录（LOCALAPPDATA）".to_string());
    }
    let base = PathBuf::from(&local).join("boundlss").join("browser");
    fs::create_dir_all(&base).map_err(|e| format!("无法创建浏览器数据目录：{}", e))?;
    let seq = LAUNCH_SEQ.fetch_add(1, Ordering::Relaxed);
    let profile_dir = base.join(format!("run-{}-{}", std::process::id(), seq));
    let _ = fs::remove_dir_all(&profile_dir);
    fs::create_dir_all(&profile_dir).map_err(|e| format!("无法创建浏览器临时配置目录：{}", e))?;
    cleanup_stale_profiles(&base, &profile_dir);

    let mut last_err = String::from("无头浏览器启动失败");
    for headless_flag in ["--headless=new", "--headless"] {
        let _ = fs::remove_file(profile_dir.join("DevToolsActivePort"));
        let mut cmd = Command::new(&exe);
        cmd.arg(headless_flag)
            .arg("--remote-debugging-port=0")
            .arg(format!("--user-data-dir={}", profile_dir.to_string_lossy()))
            .arg("--no-first-run")
            .arg("--no-default-browser-check")
            .arg("--disable-extensions")
            .arg("--disable-component-update")
            .arg("--disable-background-networking")
            .arg("--disable-sync")
            .arg("--disable-default-apps")
            .arg("--disable-popup-blocking")
            .arg("--disable-features=Translate,msEdgeIdentityFeature,msEdgeSidebarV2,EdgeCollections")
            .arg("--mute-audio")
            .arg("--hide-scrollbars")
            .arg("--window-size=1280,900")
            .arg("about:blank");
        cmd.current_dir(&profile_dir);
        cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                last_err = format!("无法启动无头浏览器（{}）：{}", exe, e);
                continue;
            }
        };
        let job_handle = win::create_kill_job();
        let job = if !job_handle.is_null()
            && win::assign_process_to_job(job_handle, child.as_raw_handle() as win::HANDLE)
        {
            job_handle as usize
        } else {
            if !job_handle.is_null() {
                win::close_handle(job_handle);
            }
            0
        };

        let port_file = profile_dir.join("DevToolsActivePort");
        let start = Instant::now();
        let mut port: u16 = 0;
        while start.elapsed() < Duration::from_millis(8000) {
            if let Ok(Some(_)) = child.try_wait() {
                break;
            }
            if let Ok(txt) = fs::read_to_string(&port_file) {
                if let Some(first) = txt.lines().next() {
                    if let Ok(p) = first.trim().parse::<u16>() {
                        if p > 0 {
                            port = p;
                            break;
                        }
                    }
                }
            }
            thread::sleep(Duration::from_millis(40));
        }
        if port == 0 {
            let _ = child.kill();
            let _ = child.wait();
            if job != 0 {
                let h = job as win::HANDLE;
                win::terminate_job(h);
                win::close_handle(h);
            }
            last_err = "无头浏览器启动超时或提前退出（已尝试 --headless=new / --headless）".to_string();
            continue;
        }

        let (target_id, ws_url, url) = match wait_for_initial_page(port, &mut child) {
            Ok(v) => v,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                if job != 0 {
                    let h = job as win::HANDLE;
                    win::terminate_job(h);
                    win::close_handle(h);
                }
                last_err = e;
                continue;
            }
        };
        let ws = match WsConn::connect(&ws_url) {
            Ok(w) => w,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                if job != 0 {
                    let h = job as win::HANDLE;
                    win::terminate_job(h);
                    win::close_handle(h);
                }
                last_err = e;
                continue;
            }
        };
        // Enable Page domain so JS dialogs can be auto-dismissed, and block downloads.
        let mut st = BrowserState {
            child,
            port,
            target_id,
            ws_url,
            ws,
            profile_dir: profile_dir.clone(),
            job,
            last_used: Instant::now(),
            url,
            title: String::new(),
        };
        let _ = st.cdp("Page.enable", obj(vec![]));
        let _ = st.cdp("Page.setDownloadBehavior", obj(vec![("behavior", Json::Str("deny".to_string()))]));
        st.read_meta();
        return Ok(st);
    }
    Err(last_err)
}

fn ensure_reaper() {
    REAPER.get_or_init(|| {
        let _ = thread::Builder::new()
            .name("boundlss-browser-reaper".to_string())
            .spawn(|| loop {
                thread::sleep(Duration::from_secs(15));
                let mut guard = lock_browser();
                let stale = guard
                    .as_ref()
                    .map(|s| s.last_used.elapsed() > IDLE_TIMEOUT)
                    .unwrap_or(false);
                if stale {
                    if let Some(mut st) = guard.take() {
                        st.shutdown();
                    }
                }
            });
    });
}

// ---------------------------------------------------------------------------
// Page helpers
// ---------------------------------------------------------------------------

fn clip_text_max(p: &Json) -> usize {
    let n = p.int_field("maxChars", 0);
    if n <= 0 {
        4000usize
    } else {
        (n as usize).clamp(200, 20_000)
    }
}

fn wait_ms_of(p: &Json, default_ms: u64) -> u64 {
    let n = p.int_field("waitMs", -1);
    if n < 0 {
        default_ms
    } else {
        (n as u64).min(10_000)
    }
}

fn normalize_url(raw: &str) -> Result<String, String> {
    let s = raw.trim().to_string();
    if s.is_empty() {
        return Err("缺少必填参数 url（要打开的网址）".to_string());
    }
    if s.chars().count() > 4096 {
        return Err("url 过长（上限 4096 字符）".to_string());
    }
    if s.chars().any(|c| c.is_control()) {
        return Err("url 包含非法控制字符".to_string());
    }
    let lower = s.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("file://") {
        return Ok(s);
    }
    if lower == "about:blank" || lower.starts_with("about:blank#") {
        return Ok(s);
    }
    if lower.contains("://") {
        let scheme = lower.split("://").next().unwrap_or("");
        return Err(format!("不支持的 URL 协议：{}（仅支持 http / https / file / about:blank）", scheme));
    }
    if let Some(idx) = lower.find(':') {
        let scheme = &lower[..idx];
        if idx > 0
            && scheme
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '-' || c == '.')
            && !lower.starts_with("localhost:")
            && !lower.starts_with("127.0.0.1:")
            && scheme != "http"
            && scheme != "https"
            && scheme != "file"
            && scheme != "about"
        {
            return Err(format!("不支持的 URL 协议：{}（仅支持 http / https / file / about:blank）", scheme));
        }
    }
    if !s.contains(' ') && (lower.starts_with("localhost") || lower.starts_with("127.0.0.1")) {
        return Ok(format!("http://{}", s));
    }
    if !s.contains(' ') && s.contains('.') {
        return Ok(format!("https://{}", s));
    }
    Err("URL 格式无效：请填写完整网址（例如 https://example.com）".to_string())
}

fn wait_ready(st: &mut BrowserState, cancel: Option<&AtomicBool>, timeout_ms: u64) -> Result<bool, Json> {
    let start = Instant::now();
    loop {
        if is_cancelled(cancel) {
            return Err(cancelled_json());
        }
        if let Ok(v) = st.eval_js("({state: String(document.readyState || ''), url: String(location.href || '')})", false) {
            let state = v.str_field("state");
            let url = v.str_field("url");
            if state == "complete" && url != "about:blank" {
                return Ok(true);
            }
            if state == "complete" && url == "about:blank" && start.elapsed() > Duration::from_millis(200) {
                return Ok(true);
            }
        }
        if start.elapsed() >= Duration::from_millis(timeout_ms) {
            return Ok(false);
        }
        if !sleep_cancel(80, cancel) {
            return Err(cancelled_json());
        }
    }
}

/// If a click opened a new tab (target=_blank), attach to it and close the old tab.
fn maybe_switch_new_page(st: &mut BrowserState, old_target: &str) -> bool {
    let targets = match fetch_targets(st.port) {
        Ok(t) => t,
        Err(_) => return false,
    };
    let Some((id, ws_url, _)) = page_ws_target(&targets, old_target) else {
        return false;
    };
    let new_ws = match WsConn::connect(&ws_url) {
        Ok(w) => w,
        Err(_) => return false,
    };
    let _ = http_get(st.port, &format!("/json/close/{}", old_target));
    st.target_id = id;
    st.ws_url = ws_url;
    st.ws = new_ws;
    st.url.clear();
    st.title.clear();
    let _ = st.cdp("Page.enable", obj(vec![]));
    let _ = st.cdp("Page.setDownloadBehavior", obj(vec![("behavior", Json::Str("deny".to_string()))]));
    true
}

fn snapshot_js(max_chars: usize) -> String {
    let template = r#"(() => {
  const MAX_TEXT = __MAXTEXT__;
  const MAX_ELS = __MAXELS__;
  const state = window.__blssBrowse || (window.__blssBrowse = { seq: 1, map: new Map() });
  if (!(state.map instanceof Map)) { state.map = new Map(); state.seq = 1; }
  for (const [k, el] of Array.from(state.map)) { if (!el || !el.isConnected) state.map.delete(k); }
  const refFor = (el) => {
    if (el.__blssRef && state.map.get(el.__blssRef) === el) return el.__blssRef;
    const ref = 'e' + (state.seq++);
    el.__blssRef = ref;
    state.map.set(ref, el);
    return ref;
  };
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const isVisible = (el) => {
    if (!el || !el.isConnected) return false;
    const tag = el.tagName;
    if (tag === 'OPTION' || tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    let cs = null;
    try { cs = getComputedStyle(el); } catch (e) { return false; }
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    return true;
  };
  const visibleText = (el) => {
    let t = clean(el.getAttribute('aria-label') || el.getAttribute('title') || '');
    if (!t) { try { t = clean(el.innerText || el.textContent || ''); } catch (e) { t = ''; } }
    return t.slice(0, 120);
  };
  const describe = (el) => {
    const tag = el.tagName.toLowerCase();
    let role = el.getAttribute('role') || '';
    if (!role) {
      if (tag === 'a') role = 'link';
      else if (tag === 'button') role = 'button';
      else if (tag === 'input') {
        const ty = String(el.type || 'text').toLowerCase();
        role = ['button','submit','reset','checkbox','radio'].includes(ty) ? ty : 'textbox';
      } else if (tag === 'textarea') role = 'textbox';
      else if (tag === 'select') role = 'combobox';
      else if (tag === 'summary') role = 'button';
      else if (el.isContentEditable) role = 'textbox';
      else role = tag;
    }
    let name = clean(el.getAttribute('aria-label') || '');
    if (!name && el.id) {
      try { const lab = document.querySelector('label[for="' + CSS.escape(el.id) + '"]'); if (lab) name = clean(lab.innerText); } catch (e) {}
    }
    if (!name && el.labels && el.labels.length) name = clean(el.labels[0].innerText || '');
    if (!name) {
      if (tag === 'input' || tag === 'textarea') name = clean(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '');
      else name = visibleText(el);
    }
    const out = { ref: refFor(el), tag, role, name: name.slice(0, 100) };
    if (tag === 'a') { const h = el.getAttribute('href') || ''; if (h) out.href = h.slice(0, 300); }
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const ty = String(el.type || '').toLowerCase();
      if (ty) out.type = ty.slice(0, 24);
      if (el.value && String(el.value).length <= 160 && ty !== 'password') out.value = String(el.value);
      if (el.placeholder) out.placeholder = String(el.placeholder).slice(0, 60);
    }
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') out.disabled = true;
    return out;
  };
  const sel = 'a[href],button,input:not([type="hidden"]),textarea,select,[role="button"],[role="link"],[role="textbox"],[role="checkbox"],[role="radio"],[role="combobox"],[role="tab"],[role="menuitem"],[contenteditable="true"],[onclick],[tabindex]:not([tabindex="-1"]),summary';
  let nodes = [];
  try { nodes = Array.from(document.querySelectorAll(sel)); } catch (e) { nodes = []; }
  const seen = new Set();
  const items = [];
  for (const el of nodes) {
    if (items.length >= MAX_ELS) break;
    if (seen.has(el) || !isVisible(el)) continue;
    let d = null;
    try { d = describe(el); } catch (e) { continue; }
    if (!d.name && d.tag === 'a' && d.href) d.name = d.href;
    if (!d.name && d.tag === 'input') d.name = d.type || 'input';
    if (!d.name && d.tag === 'button') continue;
    seen.add(el);
    items.push(d);
  }
  let text = '';
  try { text = clean(document.body ? (document.body.innerText || document.body.textContent) : ''); } catch (e) { text = ''; }
  const totalText = text.length;
  const truncated = totalText > MAX_TEXT;
  if (truncated) text = text.slice(0, MAX_TEXT);
  return {
    url: String(location.href || ''),
    title: String(document.title || ''),
    readyState: String(document.readyState || ''),
    text,
    textLength: totalText,
    truncated,
    interactive: items,
    refCount: state.map.size
  };
})()"#;
    template
        .replace("__MAXTEXT__", &max_chars.to_string())
        .replace("__MAXELS__", &SNAPSHOT_MAX_ELS.to_string())
}

fn snapshot_result(
    st: &mut BrowserState,
    action: &str,
    max_chars: usize,
    cancel: Option<&AtomicBool>,
) -> Json {
    if is_cancelled(cancel) {
        return cancelled_json();
    }
    let js = snapshot_js(max_chars);
    match st.eval_js(&js, false) {
        Ok(mut snap) => {
            if !matches!(snap, Json::Obj(_)) {
                return fail("SNAPSHOT_FAILED", "页面快照结果格式异常");
            }
            let u = snap.str_field("url");
            let t = snap.str_field("title");
            if !u.is_empty() {
                st.url = u;
            }
            st.title = t;
            push_field(&mut snap, "ok", Json::Bool(true));
            push_field(&mut snap, "action", Json::Str(action.to_string()));
            snap
        }
        Err(msg) => fail("SNAPSHOT_FAILED", &format!("读取页面快照失败：{}", msg)),
    }
}

fn target_resolver_js(ref_name: &str, selector_name: &str) -> String {
    format!(
        "const ref = {}, selector = {};\n  let el = null;\n  if (ref) {{ const r = String(ref).replace(/^@/, ''); el = state && state.map ? state.map.get(r) : null; }}\n  if (!el && selector) {{ try {{ el = document.querySelector(selector); }} catch (e) {{ return {{ok:false, error:'CSS 选择器无效'}}; }} }}\n  if (!el) return {{ok:false, error: ref ? '元素引用已失效，请先调用 read 重新读取页面' : '未找到目标元素（请提供 ref 或 selector）'}};",
        js_literal(ref_name),
        js_literal(selector_name)
    )
}

fn click_js(ref_name: &str, selector_name: &str) -> String {
    let resolve = target_resolver_js(ref_name, selector_name);
    format!(
        r#"(() => {{
  const state = window.__blssBrowse;
  {}
  el.scrollIntoView({{block:'center', inline:'center'}});
  if (el.disabled) return {{ok:false, error:'目标元素处于禁用状态'}};
  const label = String(el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  try {{ el.focus({{preventScroll:true}}); }} catch (e) {{}}
  el.click();
  return {{ok:true, tag: el.tagName.toLowerCase(), label}};
}})()"#,
        resolve
    )
}

fn type_js(ref_name: &str, selector_name: &str, text: &str) -> String {
    let resolve = target_resolver_js(ref_name, selector_name);
    format!(
        r#"(() => {{
  const state = window.__blssBrowse;
  {}
  const text = {};
  if (el.tagName === 'SELECT') return {{ok:false, error:'目标是下拉框，请使用 select 动作'}};
  const inputLike = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable;
  if (!inputLike) return {{ok:false, error:'目标元素不是可输入控件（input / textarea / contenteditable）'}};
  el.scrollIntoView({{block:'center', inline:'center'}});
  const label = String(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || el.id || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  try {{ el.focus({{preventScroll:true}}); }} catch (e) {{}}
  if (el.isContentEditable) {{
    el.textContent = text;
  }} else {{
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, text); else el.value = text;
  }}
  try {{
    el.dispatchEvent(new Event('input', {{bubbles:true}}));
    el.dispatchEvent(new Event('change', {{bubbles:true}}));
  }} catch (e) {{}}
  return {{ok:true, tag: el.tagName.toLowerCase(), label, length: text.length}};
}})()"#,
        resolve,
        js_literal(text)
    )
}

fn select_js(ref_name: &str, selector_name: &str, value: &str) -> String {
    let resolve = target_resolver_js(ref_name, selector_name);
    format!(
        r#"(() => {{
  const state = window.__blssBrowse;
  {}
  const wanted = {};
  if (el.tagName !== 'SELECT') return {{ok:false, error:'目标元素不是 select 下拉框'}};
  if (el.disabled) return {{ok:false, error:'下拉框处于禁用状态'}};
  const opts = Array.from(el.options || []);
  const hit = opts.find(o => o.value === wanted || String(o.label || '').trim() === wanted || String(o.textContent || '').trim() === wanted);
  if (!hit) return {{ok:false, error:'未找到选项：' + wanted + '（可选：' + opts.slice(0, 12).map(o => String(o.textContent || '').trim()).join(' / ') + '）'}};
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  if (setter && setter.set) setter.set.call(el, hit.value); else el.value = hit.value;
  try {{
    el.dispatchEvent(new Event('input', {{bubbles:true}}));
    el.dispatchEvent(new Event('change', {{bubbles:true}}));
  }} catch (e) {{}}
  return {{ok:true, tag: 'select', value: String(hit.value), label: String(hit.textContent || hit.label || '').trim().slice(0, 80)}};
}})()"#,
        resolve,
        js_literal(value)
    )
}

fn scroll_js(ref_name: &str, selector_name: &str, direction: &str, amount: i64) -> String {
    let resolve = target_resolver_js(ref_name, selector_name);
    format!(
        r#"(() => {{
  const state = window.__blssBrowse;
  {}
  if (el) {{
    el.scrollIntoView({{block:'center', inline:'center'}});
    return {{ok:true, target:'element', y: Math.round(window.scrollY || 0)}};
  }}
  const dir = {}, amt = {};
  if (dir === 'top') window.scrollTo(0, 0);
  else if (dir === 'bottom') window.scrollTo(0, Math.max(0, document.documentElement.scrollHeight - window.innerHeight));
  else window.scrollBy(0, dir === 'up' ? -amt : amt);
  return {{ok:true, target:'window', y: Math.round(window.scrollY || 0), max: Math.round(Math.max(0, document.documentElement.scrollHeight - window.innerHeight))}};
}})()"#,
        resolve,
        js_literal(direction),
        amount
    )
}

fn key_info(key: &str) -> Result<(String, String, i64, String), String> {
    let k = key.trim();
    if k.is_empty() {
        return Err("缺少必填参数 key（要按下的按键）".to_string());
    }
    let named = match k {
        "Enter" | "Return" | "\n" => Some(("Enter", "Enter", 13i64, "\r")),
        "Tab" => Some(("Tab", "Tab", 9, "")),
        "Escape" | "Esc" => Some(("Escape", "Escape", 27, "")),
        "Backspace" => Some(("Backspace", "Backspace", 8, "")),
        "Delete" => Some(("Delete", "Delete", 46, "")),
        "ArrowDown" | "Down" => Some(("ArrowDown", "ArrowDown", 40, "")),
        "ArrowUp" | "Up" => Some(("ArrowUp", "ArrowUp", 38, "")),
        "ArrowLeft" | "Left" => Some(("ArrowLeft", "ArrowLeft", 37, "")),
        "ArrowRight" | "Right" => Some(("ArrowRight", "ArrowRight", 39, "")),
        "Home" => Some(("Home", "Home", 36, "")),
        "End" => Some(("End", "End", 35, "")),
        "PageDown" => Some(("PageDown", "PageDown", 34, "")),
        "PageUp" => Some(("PageUp", "PageUp", 33, "")),
        "Space" | " " => Some((" ", "Space", 32, " ")),
        _ => None,
    };
    if let Some((nk, code, vk, text)) = named {
        return Ok((nk.to_string(), code.to_string(), vk, text.to_string()));
    }
    let chars: Vec<char> = k.chars().collect();
    if chars.len() == 1 {
        let ch = chars[0];
        let code = if ch.is_ascii_alphabetic() {
            format!("Key{}", ch.to_ascii_uppercase())
        } else if ch.is_ascii_digit() {
            format!("Digit{}", ch)
        } else {
            String::new()
        };
        let vk = if ch.is_ascii_uppercase() {
            ch as i64
        } else if ch.is_ascii_lowercase() {
            (ch.to_ascii_uppercase() as i64).max(0)
        } else if ch.is_ascii_digit() {
            ch as i64
        } else {
            0
        };
        let text = if vk > 0 || ch == ' ' { ch.to_string() } else { ch.to_string() };
        return Ok((ch.to_string(), code, vk, text));
    }
    Err(format!(
        "不支持的按键：{}（可用：Enter / Escape / Tab / Backspace / Delete / 方向键 / Home / End / PageUp / PageDown / Space / 单个字符）",
        k
    ))
}

fn press_key(st: &mut BrowserState, key: &str) -> Result<Json, String> {
    let (k, code, vk, text) = key_info(key)?;
    let mut down = vec![
        ("type", Json::Str("keyDown".to_string())),
        ("key", Json::Str(k.clone())),
        ("code", Json::Str(code.clone())),
        ("windowsVirtualKeyCode", Json::Num(vk as f64)),
        ("nativeVirtualKeyCode", Json::Num(vk as f64)),
    ];
    if !text.is_empty() {
        down.push(("text", Json::Str(text.clone())));
        down.push(("unmodifiedText", Json::Str(text)));
    }
    st.cdp("Input.dispatchKeyEvent", Json::obj(down))?;
    let up = obj(vec![
        ("type", Json::Str("keyUp".to_string())),
        ("key", Json::Str(k.clone())),
        ("code", Json::Str(code)),
        ("windowsVirtualKeyCode", Json::Num(vk as f64)),
        ("nativeVirtualKeyCode", Json::Num(vk as f64)),
    ]);
    st.cdp("Input.dispatchKeyEvent", up)?;
    Ok(obj(vec![("key", Json::Str(k))]))
}

fn screenshot_file_path() -> Result<PathBuf, String> {
    let local = win::known_folder(win::CSIDL_LOCAL_APPDATA);
    if local.is_empty() {
        return Err("无法定位本地应用数据目录（LOCALAPPDATA）".to_string());
    }
    let dir = PathBuf::from(&local)
        .join("boundlss")
        .join("browser")
        .join("shots");
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建截图目录：{}", e))?;
    Ok(dir.join(format!("shot-{}.png", now_ms())))
}

fn take_screenshot(st: &mut BrowserState, full_page: bool) -> Json {
    let (url, title) = st.read_meta();
    let mut params_items: Vec<(&str, Json)> = vec![
        ("format", Json::Str("png".to_string())),
        ("fromSurface", Json::Bool(true)),
    ];
    let mut shot_w = 0i64;
    let mut shot_h = 0i64;
    if full_page {
        match st.cdp("Page.getLayoutMetrics", obj(vec![])) {
            Ok(metrics) => {
                let size = metrics
                    .get("cssContentSize")
                    .or_else(|| metrics.get("contentSize"))
                    .cloned()
                    .unwrap_or(Json::Null);
                let w = size.int_field("width", 1280).clamp(320, 2000);
                let h = size.int_field("height", 900).clamp(200, 6000);
                shot_w = w;
                shot_h = h;
                params_items.push((
                    "clip",
                    obj(vec![
                        ("x", Json::Num(0.0)),
                        ("y", Json::Num(0.0)),
                        ("width", Json::Num(w as f64)),
                        ("height", Json::Num(h as f64)),
                        ("scale", Json::Num(1.0)),
                    ]),
                ));
                params_items.push(("captureBeyondViewport", Json::Bool(true)));
            }
            Err(e) => return fail("SCREENSHOT_FAILED", &format!("获取页面尺寸失败：{}", e)),
        }
    }
    let res = match st.cdp("Page.captureScreenshot", Json::obj(params_items)) {
        Ok(r) => r,
        Err(e) => return fail("SCREENSHOT_FAILED", &format!("网页截图失败：{}", e)),
    };
    let b64 = res.str_field("data");
    if b64.is_empty() {
        return fail("SCREENSHOT_FAILED", "网页截图为空");
    }
    let bytes = match base64_decode(&b64) {
        Ok(b) => b,
        Err(e) => return fail("SCREENSHOT_FAILED", &e),
    };
    let path = match screenshot_file_path() {
        Ok(p) => p,
        Err(e) => return fail("SCREENSHOT_FAILED", &e),
    };
    if let Err(e) = fs::write(&path, &bytes) {
        return fail("SCREENSHOT_FAILED", &format!("保存截图失败：{}", e));
    }
    obj(vec![
        ("ok", Json::Bool(true)),
        ("action", Json::Str("screenshot".to_string())),
        ("url", Json::Str(url)),
        ("title", Json::Str(title)),
        ("path", Json::Str(path.to_string_lossy().to_string())),
        ("bytes", Json::Num(bytes.len() as f64)),
        ("width", Json::Num(shot_w as f64)),
        ("height", Json::Num(shot_h as f64)),
        ("fullPage", Json::Bool(full_page)),
    ])
}

fn do_eval(st: &mut BrowserState, p: &Json) -> Json {
    let expr = p.str_field("expression");
    if expr.trim().is_empty() {
        return fail("INVALID_ARGS", "缺少必填参数 expression（JavaScript 表达式）");
    }
    if expr.chars().count() > 20_000 {
        return fail("INVALID_ARGS", "expression 过长（上限 20000 字符）");
    }
    let (url, title) = st.read_meta();
    match st.eval_js(&expr, true) {
        Ok(v) => {
            let text = json_to_text(&v);
            let (clipped, truncated) = clip_chars(&text, 8000);
            obj(vec![
                ("ok", Json::Bool(true)),
                ("action", Json::Str("eval".to_string())),
                ("url", Json::Str(url)),
                ("title", Json::Str(title)),
                ("text", Json::Str(clipped)),
                ("truncated", Json::Bool(truncated)),
            ])
        }
        Err(msg) => fail("EVAL_FAILED", &format!("页面脚本执行失败：{}", msg)),
    }
}

fn do_wait(st: &mut BrowserState, p: &Json, cancel: Option<&AtomicBool>, max_chars: usize) -> Json {
    let selector = p.str_field("selector").trim().to_string();
    let wanted_text = p.str_field("text").to_string();
    let raw_ms = p.int_field("ms", -1);
    let has_cond = !selector.is_empty() || !wanted_text.is_empty();
    let timeout_ms = if raw_ms >= 0 {
        (raw_ms as u64).clamp(50, 10_000)
    } else if has_cond {
        8000
    } else {
        500
    };
    let start = Instant::now();
    let mut matched = !has_cond;
    while has_cond {
        if is_cancelled(cancel) {
            return cancelled_json();
        }
        let mut cond = true;
        if !selector.is_empty() {
            let js = format!(
                "(() => {{ try {{ const el = document.querySelector({}); if (!el) return false; const r = el.getBoundingClientRect(); return (r.width > 0 || r.height > 0) || el.getClientRects().length > 0; }} catch (e) {{ return false; }} }})()",
                js_literal(&selector)
            );
            match st.eval_js(&js, false) {
                Ok(Json::Bool(true)) => {}
                Ok(_) => cond = false,
                Err(_) => cond = false,
            }
        }
        if cond && !wanted_text.is_empty() {
            let js = format!(
                "(() => {{ try {{ return String((document.body && document.body.innerText) || '').includes({}); }} catch (e) {{ return false; }} }})()",
                js_literal(&wanted_text)
            );
            match st.eval_js(&js, false) {
                Ok(v) => {
                    if !matches!(v, Json::Bool(true)) {
                        cond = false;
                    }
                }
                Err(_) => cond = false,
            }
        }
        if cond {
            matched = true;
            break;
        }
        if start.elapsed() >= Duration::from_millis(timeout_ms) {
            break;
        }
        if !sleep_cancel(60, cancel) {
            return cancelled_json();
        }
    }
    if !sleep_cancel(100, cancel) {
        return cancelled_json();
    }
    let mut snap = snapshot_result(st, "wait", max_chars, cancel);
    let waited = start.elapsed().as_millis() as f64;
    push_field(&mut snap, "matched", Json::Bool(matched));
    push_field(&mut snap, "waitedMs", Json::Num(waited));
    if has_cond && !matched {
        push_field(&mut snap, "note", Json::Str("等待条件超时，已返回当前页面快照".to_string()));
    }
    snap
}

fn do_scroll(st: &mut BrowserState, p: &Json, cancel: Option<&AtomicBool>, max_chars: usize, wait_ms: u64) -> Json {
    let ref_name = p.str_field("ref");
    let selector = p.str_field("selector");
    let mut direction = p.str_field("direction").trim().to_ascii_lowercase();
    if direction.is_empty() {
        direction = "down".to_string();
    }
    if !matches!(direction.as_str(), "down" | "up" | "top" | "bottom") {
        return fail("INVALID_ARGS", "direction 仅支持 down / up / top / bottom");
    }
    let amount = {
        let n = p.int_field("amount", 700);
        n.clamp(50, 20_000)
    };
    let js = scroll_js(&ref_name, &selector, &direction, amount);
    let scroll_info = match st.eval_js(&js, false) {
        Ok(v) => {
            if matches!(v, Json::Obj(_)) && v.bool_field("ok") == false && v.get("error").is_some() {
                return fail("TARGET_NOT_FOUND", &v.str_field("error"));
            }
            v
        }
        Err(e) => return fail("SCROLL_FAILED", &format!("滚动页面失败：{}", e)),
    };
    if !sleep_cancel(wait_ms.max(150), cancel) {
        return cancelled_json();
    }
    let mut snap = snapshot_result(st, "scroll", max_chars, cancel);
    push_field(&mut snap, "scroll", scroll_info);
    snap
}

fn do_action(
    st: &mut BrowserState,
    action: &str,
    p: &Json,
    cancel: Option<&AtomicBool>,
) -> Result<Json, String> {
    let max_chars = clip_text_max(p);
    if action == "read" {
        return Ok(snapshot_result(st, "read", max_chars, cancel));
    }
    if action == "open" {
        let raw = p.str_field("url");
        let url = match normalize_url(&raw) {
            Ok(u) => u,
            Err(e) => return Ok(fail("INVALID_ARGS", &e)),
        };
        let nav = match st.cdp("Page.navigate", obj(vec![("url", Json::Str(url.clone()))])) {
            Ok(v) => v,
            Err(e) => return Ok(fail("NAVIGATION_FAILED", &e)),
        };
        let err_text = nav.str_field("errorText");
        if !err_text.is_empty() {
            return Ok(fail(
                "NAVIGATION_FAILED",
                &format!("无法打开网页（{}）：{}", url, err_text),
            ));
        }
        match wait_ready(st, cancel, NAV_TIMEOUT_MS) {
            Ok(_) => {}
            Err(c) => return Ok(c),
        }
        if !sleep_cancel(wait_ms_of(p, 180), cancel) {
            return Ok(cancelled_json());
        }
        let old_target = st.target_id.clone();
        let _ = maybe_switch_new_page(st, &old_target);
        match wait_ready(st, cancel, 4000) {
            Ok(_) => {}
            Err(c) => return Ok(c),
        }
        return Ok(snapshot_result(st, "open", max_chars, cancel));
    }
    if action == "click" {
        let ref_name = p.str_field("ref");
        let selector = p.str_field("selector");
        if ref_name.trim().is_empty() && selector.trim().is_empty() {
            return Ok(fail("INVALID_ARGS", "click 需要 ref（来自页面快照）或 selector（CSS 选择器）"));
        }
        let old_target = st.target_id.clone();
        let js = click_js(&ref_name, &selector);
        match st.eval_js(&js, false) {
            Ok(v) => {
                if matches!(v, Json::Obj(_)) && v.bool_field("ok") == false {
                    let msg = v.str_field("error");
                    return Ok(fail(
                        "TARGET_NOT_FOUND",
                        if msg.is_empty() { "点击失败：未找到目标元素" } else { &msg },
                    ));
                }
                if !sleep_cancel(wait_ms_of(p, 280), cancel) {
                    return Ok(cancelled_json());
                }
                let switched = maybe_switch_new_page(st, &old_target);
                if switched {
                    if !sleep_cancel(120, cancel) {
                        return Ok(cancelled_json());
                    }
                    let _ = wait_ready(st, cancel, 5000);
                } else {
                    let _ = wait_ready(st, cancel, 5000);
                }
                let mut snap = snapshot_result(st, "click", max_chars, cancel);
                push_field(&mut snap, "target", v);
                if switched {
                    push_field(&mut snap, "newTab", Json::Bool(true));
                }
                return Ok(snap);
            }
            Err(e) => return Ok(fail("CLICK_FAILED", &format!("点击失败：{}", e))),
        }
    }
    if action == "type" {
        let ref_name = p.str_field("ref");
        let selector = p.str_field("selector");
        if ref_name.trim().is_empty() && selector.trim().is_empty() {
            return Ok(fail("INVALID_ARGS", "type 需要 ref（来自页面快照）或 selector（CSS 选择器）"));
        }
        let text = p.str_field("text");
        if text.chars().count() > 10_000 {
            return Ok(fail("INVALID_ARGS", "text 过长（上限 10000 字符）"));
        }
        let js = type_js(&ref_name, &selector, &text);
        match st.eval_js(&js, false) {
            Ok(v) => {
                if matches!(v, Json::Obj(_)) && v.bool_field("ok") == false {
                    let msg = v.str_field("error");
                    return Ok(fail(
                        "TARGET_NOT_FOUND",
                        if msg.is_empty() { "填写失败：未找到目标输入控件" } else { &msg },
                    ));
                }
                let target = if ref_name.trim().is_empty() {
                    format!("selector={}", selector)
                } else {
                    ref_name.clone()
                };
                return Ok(obj(vec![
                    ("ok", Json::Bool(true)),
                    ("action", Json::Str("type".to_string())),
                    ("url", Json::Str(st.url.clone())),
                    ("title", Json::Str(st.title.clone())),
                    ("target", v),
                    ("summary", Json::Str(format!("已填写 {}（{} 字符）", target, text.chars().count()))),
                ]));
            }
            Err(e) => return Ok(fail("TYPE_FAILED", &format!("填写失败：{}", e))),
        }
    }
    if action == "select" {
        let ref_name = p.str_field("ref");
        let selector = p.str_field("selector");
        if ref_name.trim().is_empty() && selector.trim().is_empty() {
            return Ok(fail("INVALID_ARGS", "select 需要 ref（来自页面快照）或 selector（CSS 选择器）"));
        }
        let value = p.str_field("value");
        let js = select_js(&ref_name, &selector, &value);
        match st.eval_js(&js, false) {
            Ok(v) => {
                if matches!(v, Json::Obj(_)) && v.bool_field("ok") == false {
                    let msg = v.str_field("error");
                    return Ok(fail(
                        "SELECT_FAILED",
                        if msg.is_empty() { "选择选项失败" } else { &msg },
                    ));
                }
                if !sleep_cancel(wait_ms_of(p, 150), cancel) {
                    return Ok(cancelled_json());
                }
                let mut snap = snapshot_result(st, "select", max_chars, cancel);
                push_field(&mut snap, "target", v);
                return Ok(snap);
            }
            Err(e) => return Ok(fail("SELECT_FAILED", &format!("选择选项失败：{}", e))),
        }
    }
    if action == "press" {
        let key = p.str_field("key");
        let old_target = st.target_id.clone();
        if let Err(e) = press_key(st, &key) {
            return Ok(fail("INVALID_ARGS", &e));
        }
        if !sleep_cancel(wait_ms_of(p, 260), cancel) {
            return Ok(cancelled_json());
        }
        let switched = maybe_switch_new_page(st, &old_target);
        let _ = wait_ready(st, cancel, 5000);
        let mut snap = snapshot_result(st, "press", max_chars, cancel);
        push_field(&mut snap, "key", Json::Str(key));
        if switched {
            push_field(&mut snap, "newTab", Json::Bool(true));
        }
        return Ok(snap);
    }
    if action == "scroll" {
        return Ok(do_scroll(st, p, cancel, max_chars, wait_ms_of(p, 180)));
    }
    if action == "wait" {
        return Ok(do_wait(st, p, cancel, max_chars));
    }
    if action == "back" || action == "forward" {
        let js = if action == "back" {
            "(() => { history.back(); return true; })()"
        } else {
            "(() => { history.forward(); return true; })()"
        };
        if let Err(e) = st.eval_js(js, false) {
            return Ok(fail("NAVIGATION_FAILED", &format!("页面历史导航失败：{}", e)));
        }
        if !sleep_cancel(wait_ms_of(p, 350), cancel) {
            return Ok(cancelled_json());
        }
        let _ = wait_ready(st, cancel, NAV_TIMEOUT_MS);
        return Ok(snapshot_result(st, action, max_chars, cancel));
    }
    if action == "reload" {
        if let Err(e) = st.cdp("Page.reload", obj(vec![("ignoreCache", Json::Bool(false))])) {
            return Ok(fail("NAVIGATION_FAILED", &format!("刷新页面失败：{}", e)));
        }
        if !sleep_cancel(wait_ms_of(p, 200), cancel) {
            return Ok(cancelled_json());
        }
        let _ = wait_ready(st, cancel, NAV_TIMEOUT_MS);
        return Ok(snapshot_result(st, "reload", max_chars, cancel));
    }
    if action == "eval" {
        return Ok(do_eval(st, p));
    }
    if action == "screenshot" {
        let full = p.bool_field("fullPage");
        return Ok(take_screenshot(st, full));
    }
    Ok(fail("UNSUPPORTED_ACTION", &format!("不支持的浏览器动作：{}", action)))
}

// ---------------------------------------------------------------------------
// Public entry (called by ToolHost -> server::execute_native_direct)
// ---------------------------------------------------------------------------

pub fn execute(p: &Json, cancel: Option<&AtomicBool>) -> Result<Json, String> {
    let action = p.str_field("action").trim().to_ascii_lowercase();
    if action.is_empty() {
        return Ok(fail("INVALID_ARGS", "缺少必填参数 action（浏览器动作）"));
    }
    if is_cancelled(cancel) {
        return Ok(cancelled_json());
    }
    if action == "close" {
        let mut guard = lock_browser();
        let closed = if let Some(mut st) = guard.take() {
            st.shutdown();
            true
        } else {
            false
        };
        return Ok(obj(vec![
            ("ok", Json::Bool(true)),
            ("action", Json::Str("close".to_string())),
            ("closed", Json::Bool(closed)),
            ("summary", Json::Str(if closed { "无头浏览器已关闭并释放资源".to_string() } else { "无头浏览器未启动，无需关闭".to_string() })),
        ]));
    }

    let mut guard = lock_browser();
    // Drop a dead/crashed instance before executing.
    let dead = guard
        .as_mut()
        .map(|st| matches!(st.child.try_wait(), Ok(Some(_))))
        .unwrap_or(false);
    if dead {
        if let Some(mut old) = guard.take() {
            old.shutdown();
        }
    }
    if guard.is_none() {
        match launch_browser() {
            Ok(st) => {
                *guard = Some(st);
                ensure_reaper();
            }
            Err(e) => return Ok(fail("BROWSER_UNAVAILABLE", &e)),
        }
    }
    let outcome = {
        let st = match guard.as_mut() {
            Some(s) => s,
            None => return Ok(fail("BROWSER_UNAVAILABLE", "无头浏览器未能启动")),
        };
        st.last_used = Instant::now();
        let result = do_action(st, &action, p, cancel);
        st.last_used = Instant::now();
        result
    };
    // If the browser crashed mid-command, clean up so the next call relaunches cleanly.
    let crashed = guard
        .as_mut()
        .map(|st| matches!(st.child.try_wait(), Ok(Some(_))))
        .unwrap_or(false);
    if crashed {
        if let Some(mut old) = guard.take() {
            old.shutdown();
        }
    }
    match outcome {
        Ok(v) => Ok(v),
        Err(e) => Ok(fail("BROWSER_ERROR", &e)),
    }
}

/// Close the browser (used on app shutdown). Best effort, never blocks long.
pub fn shutdown_browser() {
    let mut guard = lock_browser();
    if let Some(mut st) = guard.take() {
        st.shutdown();
    }
}