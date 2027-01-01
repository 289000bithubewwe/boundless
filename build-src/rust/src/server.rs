//! Local loopback HTTP server + filesystem/command bridge + HTTPS proxy.
//! Behaviour mirrors build-src/desktop/Program.cs (C# original) 1:1.

use crate::json::{self, Json};
use crate::proxy::{self, ProxyError, UpstreamRequest};
use crate::win::{self, SYSTEMTIME};
use crate::APP_VERSION;
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use std::os::windows::fs::MetadataExt;
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;

pub const PORT_CANDIDATES: [u16; 8] = [47913, 47914, 47915, 47916, 47917, 47918, 47919, 47920];
const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_HEADER_BYTES: usize = 64 * 1024;
const CREATE_NO_WINDOW: u32 = 0x08000000;

const INDEX_HTML: &[u8] = include_bytes!("../../desktop/web/index.html");
const APP_JS: &[u8] = include_bytes!("../../desktop/web/app.js");
const APP_CSS: &[u8] = include_bytes!("../../desktop/web/app.css");

pub struct LocalServer {
    pub port: u16,
    pub verbose: bool,
    stop: Arc<AtomicBool>,
    accept_thread: Mutex<Option<JoinHandle<()>>>,
}

impl LocalServer {
    pub fn new(port: u16, verbose: bool) -> io::Result<LocalServer> {
        let listener = TcpListener::bind(("127.0.0.1", port))?;
        crate::perf::startup_mark("server:bound");
        let actual_port = listener.local_addr()?.port();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_clone = stop.clone();
        let handle = thread::Builder::new()
            .name("boundlss-accept".to_string())
            .spawn(move || accept_loop(listener, stop_clone, actual_port))
            .map_err(|e| io::Error::new(io::ErrorKind::Other, e.to_string()))?;
        Ok(LocalServer {
            port: actual_port,
            verbose,
            stop,
            accept_thread: Mutex::new(Some(handle)),
        })
    }

    pub fn shutdown(&self) {
        self.stop.store(true, Ordering::SeqCst);
        // Wake a blocking accept() with a throwaway loopback connection.
        let _ = TcpStream::connect(("127.0.0.1", self.port));
        if let Ok(mut guard) = self.accept_thread.lock() {
            if let Some(handle) = guard.take() {
                let _ = handle.join();
            }
        }
    }
}

impl Drop for LocalServer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn accept_loop(listener: TcpListener, stop: Arc<AtomicBool>, port: u16) {
    while !stop.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((stream, _)) => {
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                let _ = thread::Builder::new()
                    .name("boundlss-conn".to_string())
                    .spawn(move || handle_client(stream, port));
            }
            Err(_) => {
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                thread::sleep(Duration::from_millis(5));
            }
        }
    }
}

fn handle_client(mut stream: TcpStream, port: u16) {
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(15)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let _ = process_request(&mut stream, port);
}

struct RequestData {
    method: String,
    #[allow(dead_code)]
    target: String,
    path: String,
    query: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn read_request(stream: &mut TcpStream) -> io::Result<Option<RequestData>> {
    let mut raw: Vec<u8> = Vec::with_capacity(8192);
    let mut chunk = [0u8; 8192];
    let header_end;
    loop {
        let n = stream.read(&mut chunk)?;
        if n == 0 {
            return Ok(None);
        }
        raw.extend_from_slice(&chunk[..n]);
        if raw.len() > MAX_HEADER_BYTES {
            send_plain(stream, 431, "Request Header Fields Too Large", "Request Header Fields Too Large", "GET, POST", false)?;
            return Ok(None);
        }
        if let Some(pos) = find_header_end(&raw) {
            header_end = pos;
            break;
        }
    }

    let head_text = String::from_utf8_lossy(&raw[..header_end]).into_owned();
    let body_start = header_end + 4;
    let mut lines = head_text.split("\r\n");
    let first_line = match lines.next() {
        Some(l) => l,
        None => return Ok(None),
    };
    let first: Vec<&str> = first_line.split(' ').collect();
    if first.len() < 2 {
        return Ok(None);
    }
    let method = first[0].to_ascii_uppercase();
    let target_raw = first[1].to_string();

    let mut headers: HashMap<String, String> = HashMap::new();
    for line in lines {
        if let Some(colon) = line.find(':') {
            if colon == 0 {
                continue;
            }
            let key = line[..colon].trim().to_ascii_lowercase();
            let value = line[colon + 1..].trim().to_string();
            if key == "content-length" {
                headers.insert(key, value);
            } else if let Some(existing) = headers.get_mut(&key) {
                existing.push_str(", ");
                existing.push_str(&value);
            } else {
                headers.insert(key, value);
            }
        }
    }

    let mut target = target_raw.clone();
    if starts_with_ignore_case(&target, "http://") || starts_with_ignore_case(&target, "https://") {
        if let Some(pq) = absolute_uri_path_and_query(&target) {
            target = pq;
        }
    }
    let (path, query) = match target.find('?') {
        Some(q) => (target[..q].to_string(), target[q + 1..].to_string()),
        None => (target.clone(), String::new()),
    };
    let path = if path.starts_with('/') {
        path
    } else {
        format!("/{}", path)
    };

    let mut content_length: i64 = 0;
    if let Some(cl) = headers.get("content-length") {
        content_length = cl.trim().parse::<i64>().unwrap_or(0);
        if content_length < 0 {
            content_length = 0;
        }
    }
    if content_length > MAX_BODY_BYTES as i64 {
        let body = "{\"error\":{\"message\":\"请求体过大（上限 4MB）\",\"type\":\"invalid_request_error\"}}";
        send_json(stream, 413, body)?;
        let mut remaining = content_length - (raw.len().saturating_sub(body_start)) as i64;
        if content_length <= (MAX_BODY_BYTES as i64) * 3 && remaining > 0 {
            let mut sink = [0u8; 16384];
            while remaining > 0 {
                let want = (sink.len() as i64).min(remaining) as usize;
                match stream.read(&mut sink[..want]) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => remaining -= n as i64,
                }
            }
        }
        return Ok(None);
    }

    let mut body = Vec::new();
    if !(method == "GET" || method == "HEAD" || method == "OPTIONS" || content_length == 0) {
        let total = content_length as usize;
        let existing = (raw.len().saturating_sub(body_start)).min(total);
        body.resize(total, 0u8);
        if existing > 0 {
            body[..existing].copy_from_slice(&raw[body_start..body_start + existing]);
        }
        let mut read = existing;
        while read < total {
            match stream.read(&mut body[read..]) {
                Ok(0) => break,
                Ok(n) => read += n,
                Err(_) => break,
            }
        }
    }

    Ok(Some(RequestData {
        method,
        target: target_raw,
        path,
        query,
        headers,
        body,
    }))
}

fn starts_with_ignore_case(s: &str, prefix: &str) -> bool {
    s.len() >= prefix.len() && s.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
}

fn absolute_uri_path_and_query(target: &str) -> Option<String> {
    let scheme_end = target.find("://")?;
    let rest = &target[scheme_end + 3..];
    let path_start = rest.find(|c| c == '/' || c == '?' || c == '#')?;
    let mut pq = rest[path_start..].to_string();
    if let Some(i) = pq.find('#') {
        pq.truncate(i);
    }
    if pq.starts_with('?') {
        pq.insert(0, '/');
    }
    if !pq.starts_with('/') {
        pq.insert(0, '/');
    }
    Some(pq)
}

fn process_request(stream: &mut TcpStream, port: u16) -> io::Result<()> {
    let req = match read_request(stream)? {
        Some(r) => r,
        None => return Ok(()),
    };
    if req.path == "/api/health" {
        let mut st = SYSTEMTIME::default();
        unsafe { win::GetSystemTime(&mut st) };
        let time = win::format_system_time_utc(&st);
        let mut payload = Json::obj(vec![
            ("ok", Json::Bool(true)),
            ("app", Json::Str("boundlss".to_string())),
            ("edition", Json::Str("无界".to_string())),
            ("version", Json::Str(APP_VERSION.to_string())),
            ("proxy", Json::Str("https-only".to_string())),
            ("toolHost", Json::Str("v2".to_string())),
            ("time", Json::Str(time)),
            (
                "capabilities",
                Json::obj(vec![
                    ("toolKernel", Json::Bool(true)),
                    ("checkpoints", Json::Bool(true)),
                    ("mcpClient", Json::Bool(true)),
                    ("mcpServer", Json::Bool(true)),
                    ("openapi", Json::Bool(true)),
                    ("plugins", Json::Str("2.0".to_string())),
                    ("headlessBrowser", Json::Bool(true)),
                    ("computerOperator", Json::Bool(true)),
                    ("codingDiagnoseFix", Json::Bool(true)),
                    ("polyglotRuntime", Json::Bool(true)),
                    ("pluginConverterCore", Json::Bool(true)),
                    ("skillChannel", Json::Bool(true)),
                    ("skillPacks", Json::Bool(true)),
                    ("designTools", Json::Bool(true)),
                    ("doctor", Json::Bool(true)),
                    ("sse", Json::Bool(true)),
                    ("audit", Json::Bool(true)),
                    ("hotCore", Json::Bool(true)),
                    ("microMailbox", Json::Bool(true)),
                    ("startupTrace", Json::Bool(true)),
                ]),
            ),
            (
                "endpoints",
                Json::obj(vec![
                    ("openapi", Json::Str("/api/openapi.json".to_string())),
                    ("mcpRpc", Json::Str("/api/mcp/rpc".to_string())),
                    ("events", Json::Str("/api/events".to_string())),
                    ("checkpoints", Json::Str("/api/checkpoints/list".to_string())),
                    ("framework", Json::Str("/api/framework".to_string())),
                    ("skills", Json::Str("/api/skills/list".to_string())),
                    ("doctor", Json::Str("/api/skills/doctor".to_string())),
                    ("perf", Json::Str("/api/perf/report".to_string())),
                    ("bench", Json::Str("/api/perf/bench".to_string())),
                ]),
            ),
        ]);
        if let Json::Obj(items) = &mut payload {
            items.push(("framework".to_string(), crate::framework::health_summary()));
            items.push(("skillPacks".to_string(), crate::packs::stats()));
            items.push(("perf".to_string(), crate::perf::health_summary()));
            items.push((
                "permissionModes".to_string(),
                Json::Arr(crate::policy::PERMISSION_MODES.iter().map(|m| Json::Str((*m).to_string())).collect()),
            ));
            items.push((
                "toolSources".to_string(),
                Json::Arr(crate::policy::TOOL_SOURCES.iter().map(|m| Json::Str((*m).to_string())).collect()),
            ));
        }
        return send_bytes(
            stream,
            200,
            "OK",
            "application/json; charset=utf-8",
            json::to_string(&payload).as_bytes(),
            "Cache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\n",
            false,
        );
    }
    if req.path == "/api/openapi.json" {
        if req.method != "GET" && req.method != "HEAD" {
            return send_json(stream, 405, "{\"error\":{\"message\":\"仅支持 GET\",\"type\":\"method_not_allowed\"}}");
        }
        return send_json_obj(stream, 200, &crate::openapi::document());
    }
    if req.path == "/api/proxy" {
        return handle_proxy(stream, &req);
    }
    if req.path == "/api/events" {
        return handle_events_sse(stream, &req, port);
    }
    if req.path.starts_with("/api/tools/")
        || req.path.starts_with("/api/jobs")
        || req.path.starts_with("/api/audit/")
        || req.path.starts_with("/api/checkpoints")
        || req.path.starts_with("/api/mcp")
        || req.path == "/api/framework"
        || req.path.starts_with("/api/framework/")
        || req.path.starts_with("/api/skills")
        || req.path.starts_with("/api/memory")
        || req.path.starts_with("/api/plans")
        || req.path.starts_with("/api/cron")
        || req.path.starts_with("/api/capabilities")
        || req.path.starts_with("/api/eval")
        || req.path == "/api/doctor"
        || req.path == "/api/events/poll"
        || req.path.starts_with("/api/perf")
    {
        return handle_tool_kernel(stream, &req, port);
    }
    if req.path.starts_with("/api/fs/") || req.path == "/api/exec" {
        return handle_local_fs(stream, &req, port);
    }
    if req.path.starts_with("/api/plugins/") {
        return handle_plugins(stream, &req, port);
    }
    if req.path.starts_with("/api/") {
        return send_json(stream, 404, "{\"error\":{\"message\":\"接口不存在\",\"type\":\"not_found\"}}");
    }
    handle_static(stream, &req)
}

fn reason_phrase(status: u32) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        204 => "No Content",
        206 => "Partial Content",
        301 => "Moved Permanently",
        302 => "Found",
        304 => "Not Modified",
        307 => "Temporary Redirect",
        308 => "Permanent Redirect",
        400 => "Bad Request",
        401 => "Unauthorized",
        402 => "Payment Required",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        413 => "Payload Too Large",
        422 => "Unprocessable Entity",
        429 => "Too Many Requests",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        s if s >= 400 => "Error",
        _ => "OK",
    }
}

fn send_bytes(
    stream: &mut TcpStream,
    status: u32,
    reason: &str,
    content_type: &str,
    body: &[u8],
    extra_headers: &str,
    omit_body: bool,
) -> io::Result<()> {
    let mut head = String::new();
    head.push_str(&format!("HTTP/1.1 {} {}\r\n", status, reason));
    if !content_type.is_empty() {
        head.push_str(&format!("Content-Type: {}\r\n", content_type));
    }
    if status != 204 && status != 304 {
        head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    if !extra_headers.is_empty() {
        head.push_str(extra_headers);
    }
    head.push_str("Connection: close\r\n\r\n");
    stream.write_all(head.as_bytes())?;
    if !omit_body && status != 204 && status != 304 && !body.is_empty() {
        stream.write_all(body)?;
    }
    Ok(())
}

fn send_json(stream: &mut TcpStream, status: u32, payload: &str) -> io::Result<()> {
    send_bytes(
        stream,
        status,
        reason_phrase(status),
        "application/json; charset=utf-8",
        payload.as_bytes(),
        "Cache-Control: no-store\r\n",
        false,
    )
}

fn send_plain(stream: &mut TcpStream, status: u32, reason: &str, text: &str, allow: &str, head_only: bool) -> io::Result<()> {
    let extra = if allow.is_empty() {
        String::new()
    } else {
        format!("Allow: {}\r\n", allow)
    };
    send_bytes(
        stream,
        status,
        reason,
        "text/plain; charset=utf-8",
        text.as_bytes(),
        &extra,
        head_only,
    )
}

fn send_json_obj(stream: &mut TcpStream, status: u32, obj: &Json) -> io::Result<()> {
    send_json(stream, status, &json::to_string(obj))
}

fn handle_static(stream: &mut TcpStream, req: &RequestData) -> io::Result<()> {
    if req.method != "GET" && req.method != "HEAD" {
        return send_plain(stream, 405, "Method Not Allowed", "Method Not Allowed", "GET, HEAD", false);
    }
    if req.path == "/favicon.ico" {
        return send_bytes(stream, 204, "No Content", "", &[], "Cache-Control: no-store\r\n", true);
    }
    if let Some((body, content_type)) = runtime_asset(req.path.as_str()) {
        let extra = "Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\n";
        return send_bytes(stream, 200, "OK", content_type, body, extra, req.method == "HEAD");
    }
    if req.path.starts_with("/plugins/") {
        if let Some((body, content_type)) = crate::plugins::serve_asset(&req.path) {
            let extra = "Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\n";
            return send_bytes(stream, 200, "OK", content_type, &body, extra, req.method == "HEAD");
        }
        return send_plain(stream, 404, "Not Found", "Not Found", "", false);
    }
    let (body, content_type): (&[u8], &str) = match req.path.as_str() {
        "/" | "/index.html" => (INDEX_HTML, "text/html; charset=utf-8"),
        "/app.js" => (APP_JS, "text/javascript; charset=utf-8"),
        "/app.css" => (APP_CSS, "text/css; charset=utf-8"),
        _ => return send_plain(stream, 404, "Not Found", "Not Found", "", false),
    };
    let extra = "Cache-Control: no-cache\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\n";
    send_bytes(stream, 200, "OK", content_type, body, extra, req.method == "HEAD")
}

const PLUGIN_RT_DSH_TOOLS: &[u8] = include_bytes!("../../plugin-runtime/dsh-tools.js");
const PLUGIN_RT_SCHEMASTERY: &[u8] = include_bytes!("../../plugin-runtime/schemastery.js");
const PLUGIN_RT_NODE_FS: &[u8] = include_bytes!("../../plugin-runtime/node-fs.js");
const PLUGIN_RT_NODE_PATH: &[u8] = include_bytes!("../../plugin-runtime/node-path.js");
const PLUGIN_RT_NODE_OS: &[u8] = include_bytes!("../../plugin-runtime/node-os.js");
const PLUGIN_RT_NODE_CRYPTO: &[u8] = include_bytes!("../../plugin-runtime/node-crypto.js");
const PLUGIN_RT_NODE_URL: &[u8] = include_bytes!("../../plugin-runtime/node-url.js");
const PLUGIN_RT_NODE_PERF: &[u8] = include_bytes!("../../plugin-runtime/node-perf_hooks.js");

fn runtime_asset(path: &str) -> Option<(&'static [u8], &'static str)> {
    let ct = "text/javascript; charset=utf-8";
    match path {
        "/plugin-runtime/dsh-tools.js" => Some((PLUGIN_RT_DSH_TOOLS, ct)),
        "/plugin-runtime/schemastery.js" => Some((PLUGIN_RT_SCHEMASTERY, ct)),
        "/plugin-runtime/node-fs.js" => Some((PLUGIN_RT_NODE_FS, ct)),
        "/plugin-runtime/node-path.js" => Some((PLUGIN_RT_NODE_PATH, ct)),
        "/plugin-runtime/node-os.js" => Some((PLUGIN_RT_NODE_OS, ct)),
        "/plugin-runtime/node-crypto.js" => Some((PLUGIN_RT_NODE_CRYPTO, ct)),
        "/plugin-runtime/node-url.js" => Some((PLUGIN_RT_NODE_URL, ct)),
        "/plugin-runtime/node-perf_hooks.js" => Some((PLUGIN_RT_NODE_PERF, ct)),
        _ => None,
    }
}

fn handle_plugins(stream: &mut TcpStream, req: &RequestData, port: u16) -> io::Result<()> {
    if req.method != "POST" {
        return send_json(stream, 405, "{\"ok\":false,\"error\":\"仅支持 POST\"}");
    }
    let marker_ok = req
        .headers
        .get("x-boundlss-local")
        .map(|v| v.trim() == "1")
        .unwrap_or(false);
    if !marker_ok {
        return send_json(stream, 403, "{\"ok\":false,\"error\":\"缺少本机调用标记\"}");
    }
    if let Some(origin) = req.headers.get("origin") {
        if !origin.is_empty() {
            let allow_a = format!("http://127.0.0.1:{}", port);
            let allow_b = format!("http://localhost:{}", port);
            if !origin.eq_ignore_ascii_case(&allow_a) && !origin.eq_ignore_ascii_case(&allow_b) {
                return send_json(stream, 403, "{\"ok\":false,\"error\":\"来源不被允许\"}");
            }
        }
    }
    let body_text = String::from_utf8_lossy(&req.body);
    let payload = match json::parse(&body_text) {
        Ok(v @ Json::Obj(_)) => v,
        _ => return send_json(stream, 400, &crate::plugins::error_json("请求体不是合法的 JSON 对象")),
    };
    match crate::plugins::handle_api(&req.path, &payload) {
        Ok(v) => send_json_obj(stream, 200, &v),
        Err(msg) => {
            let escaped = json::to_string(&Json::obj(vec![
                ("ok", Json::Bool(false)),
                ("error", Json::Str(msg)),
            ]));
            send_json(stream, 200, &escaped)
        }
    }
}

// ---------------------------------------------------------------------------
// Local bridge helpers
// ---------------------------------------------------------------------------

fn local_error(message: &str) -> Json {
    let msg = if message.is_empty() { "本地操作失败" } else { message };
    Json::obj(vec![("ok", Json::Bool(false)), ("error", Json::Str(msg.to_string()))])
}

fn local_ok() -> Vec<(&'static str, Json)> {
    vec![("ok", Json::Bool(true))]
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn truncate_utf16(s: &str, max_units: usize) -> String {
    let mut out = String::new();
    let mut units = 0usize;
    for c in s.chars() {
        let n = c.len_utf16();
        if units + n > max_units {
            break;
        }
        out.push(c);
        units += n;
    }
    out
}

fn handle_local_fs(stream: &mut TcpStream, req: &RequestData, port: u16) -> io::Result<()> {
    if req.method != "POST" {
        return send_json(stream, 405, "{\"ok\":false,\"error\":\"仅支持 POST\"}");
    }
    let marker_ok = req
        .headers
        .get("x-boundlss-local")
        .map(|v| v.trim() == "1")
        .unwrap_or(false);
    if !marker_ok {
        return send_json(stream, 403, "{\"ok\":false,\"error\":\"缺少本机调用标记\"}");
    }
    if let Some(origin) = req.headers.get("origin") {
        if !origin.is_empty() {
            let allow_a = format!("http://127.0.0.1:{}", port);
            let allow_b = format!("http://localhost:{}", port);
            if !origin.eq_ignore_ascii_case(&allow_a) && !origin.eq_ignore_ascii_case(&allow_b) {
                return send_json(stream, 403, "{\"ok\":false,\"error\":\"来源不被允许\"}");
            }
        }
    }

    let body_text = String::from_utf8_lossy(&req.body);
    let payload = match json::parse(&body_text) {
        Ok(v @ Json::Obj(_)) => v,
        _ => {
            return send_json_obj(stream, 400, &local_error("请求体不是合法的 JSON 对象"));
        }
    };

    let tool = match req.path.as_str() {
        "/api/fs/list" => "fs_list",
        "/api/fs/read" => "fs_read",
        "/api/fs/search" => "fs_search",
        "/api/fs/write" => "fs_write",
        "/api/fs/edit" => "fs_edit",
        "/api/fs/delete" => "fs_delete",
        "/api/exec" => "run_command",
        _ => return send_json_obj(stream, 404, &local_error("本地接口不存在")),
    };
    // Legacy endpoints stay wire-compatible but execute through the unified ToolHost pipeline
    // (validation, policy, audit, job tracking).
    match crate::tools::legacy_execute(tool, &payload) {
        Ok(v) => send_json_obj(stream, 200, &v),
        Err(msg) => send_json_obj(stream, 200, &local_error(&msg)),
    }
}

// ---------------------------------------------------------------------------
// ToolHost kernel HTTP surface: /api/tools/*, /api/jobs/*, /api/events, /api/audit/*
// ---------------------------------------------------------------------------

fn guard_local_request(req: &RequestData, port: u16, require_marker: bool) -> Result<(), (u32, &'static str)> {
    if require_marker {
        let marker_ok = req
            .headers
            .get("x-boundlss-local")
            .map(|v| v.trim() == "1")
            .unwrap_or(false);
        if !marker_ok {
            return Err((403, "缺少本机调用标记"));
        }
    }
    if let Some(origin) = req.headers.get("origin") {
        if !origin.is_empty() {
            let allow_a = format!("http://127.0.0.1:{}", port);
            let allow_b = format!("http://localhost:{}", port);
            if !origin.eq_ignore_ascii_case(&allow_a) && !origin.eq_ignore_ascii_case(&allow_b) {
                return Err((403, "来源不被允许"));
            }
        }
    }
    Ok(())
}

fn kernel_error(message: &str, code: &str) -> Json {
    Json::obj(vec![
        ("ok", Json::Bool(false)),
        ("code", Json::Str(code.to_string())),
        ("error", Json::Str(message.to_string())),
    ])
}

fn handle_tool_kernel(stream: &mut TcpStream, req: &RequestData, port: u16) -> io::Result<()> {
    if let Err((status, msg)) = guard_local_request(req, port, true) {
        return send_json_obj(stream, status, &kernel_error(msg, "FORBIDDEN"));
    }
    let is_get = req.method == "GET";
    let is_post = req.method == "POST";
    let path = req.path.as_str();
    let is_knowledge_path = path.starts_with("/api/memory")
        || path.starts_with("/api/plans")
        || path.starts_with("/api/cron")
        || path.starts_with("/api/capabilities")
        || path.starts_with("/api/eval");

    let needs_post = matches!(
        path,
        "/api/tools/register"
            | "/api/tools/execute"
            | "/api/tools/track"
            | "/api/tools/artifact/open"
            | "/api/jobs/cancel"
            | "/api/jobs/approve"
            | "/api/jobs/clear"
            | "/api/checkpoints/restore"
            | "/api/mcp/add"
            | "/api/mcp/remove"
            | "/api/mcp/refresh"
            | "/api/mcp/call"
            | "/api/mcp/rpc"
            | "/api/framework/convert/analyze"
            | "/api/framework/convert/run"
            | "/api/skills/read"
            | "/api/skills/search"
            | "/api/skills/route"
            | "/api/skills/preflight"
            | "/api/skills/install"
            | "/api/perf/bench"
    );
    if is_knowledge_path {
        if !is_get && !is_post {
            return send_json_obj(stream, 405, &kernel_error("仅支持 GET / POST", "METHOD_NOT_ALLOWED"));
        }
    } else if needs_post && !is_post {
        return send_json_obj(stream, 405, &kernel_error("仅支持 POST", "METHOD_NOT_ALLOWED"));
    } else if !needs_post && path != "/api/tools/catalog" && !is_get {
        return send_json_obj(stream, 405, &kernel_error("仅支持 GET", "METHOD_NOT_ALLOWED"));
    } else if path == "/api/tools/catalog" && !is_get && !is_post {
        return send_json_obj(stream, 405, &kernel_error("仅支持 GET / POST", "METHOD_NOT_ALLOWED"));
    }

    let mut payload = Json::obj(vec![]);
    if is_post && !req.body.is_empty() {
        let body_text = String::from_utf8_lossy(&req.body);
        payload = match json::parse(&body_text) {
            Ok(v @ Json::Obj(_)) => v,
            _ => return send_json_obj(stream, 400, &kernel_error("请求体不是合法的 JSON 对象", "BAD_REQUEST")),
        };
    }

    let q_limit = || -> usize {
        get_query_param(&req.query, "limit")
            .trim()
            .parse::<usize>()
            .unwrap_or(0)
    };
    let q_id = || -> String { get_query_param(&req.query, "id") };

    match path {
        "/api/framework" => send_json_obj(stream, 200, &crate::framework::snapshot()),
        "/api/framework/convert/analyze" => match crate::converter::analyze_api(&payload) {
            Ok(v) => send_json_obj(stream, 200, &v),
            Err(msg) => send_json_obj(stream, 200, &kernel_error(&msg, "CONVERTER_ERROR")),
        },
        "/api/framework/convert/run" => match crate::converter::convert_api(&payload) {
            Ok(v) => send_json_obj(stream, 200, &v),
            Err(msg) => send_json_obj(stream, 200, &kernel_error(&msg, "CONVERTER_ERROR")),
        },
        "/api/doctor" => send_json_obj(stream, 200, &crate::skills::doctor()),
        "/api/perf/report" => send_json_obj(stream, 200, &crate::perf::report()),
        "/api/perf/bench" => send_json_obj(stream, 200, &crate::perf::run_benchmark_json(&payload)),
        p if p.starts_with("/api/skills") => match crate::skills::handle_api(p, &payload) {
            Ok(v) => send_json_obj(stream, 200, &v),
            Err(msg) => send_json_obj(stream, 404, &kernel_error(&msg, "NOT_FOUND")),
        },
        p if p.starts_with("/api/memory")
            || p.starts_with("/api/plans")
            || p.starts_with("/api/cron")
            || p.starts_with("/api/capabilities")
            || p.starts_with("/api/eval") =>
        {
            match crate::knowledge::handle_api(p, &payload) {
                Ok(v) => send_json_obj(stream, 200, &v),
                Err(msg) => send_json_obj(stream, 404, &kernel_error(&msg, "NOT_FOUND")),
            }
        }
        "/api/tools/catalog" => send_json_obj(stream, 200, &crate::tools::catalog()),
        "/api/tools/register" => match crate::tools::register_external(&payload) {
            Ok(v) => send_json_obj(stream, 200, &v),
            Err(msg) => send_json_obj(stream, 200, &kernel_error(&msg, "INVALID_ARGS")),
        },
        "/api/tools/execute" => {
            let (status, body) = crate::tools::execute_http(&payload);
            send_json_obj(stream, status, &body)
        }
        "/api/tools/track" => send_json_obj(stream, 200, &crate::tools::track_http(&payload)),
        "/api/tools/artifact/open" => send_json_obj(stream, 200, &crate::tools::open_artifact(&payload)),
        "/api/jobs/list" => send_json_obj(stream, 200, &crate::tools::jobs_list(q_limit())),
        "/api/jobs/get" => {
            let id = q_id();
            if id.trim().is_empty() {
                return send_json_obj(stream, 200, &kernel_error("缺少任务 id", "INVALID_ARGS"));
            }
            send_json_obj(stream, 200, &crate::tools::job_get(id.trim()))
        }
        "/api/jobs/metrics" => {
            let m = crate::jobs::metrics();
            let body = Json::obj(vec![("ok", Json::Bool(true)), ("metrics", m)]);
            send_json_obj(stream, 200, &body)
        }
        "/api/jobs/cancel" => {
            let mut id = payload.str_field("jobId").trim().to_string();
            if id.is_empty() {
                id = payload.str_field("id").trim().to_string();
            }
            if id.is_empty() {
                return send_json_obj(stream, 200, &kernel_error("缺少 jobId", "INVALID_ARGS"));
            }
            send_json_obj(stream, 200, &crate::jobs::request_cancel(&id))
        }
        "/api/jobs/approve" => send_json_obj(stream, 200, &crate::tools::approve_http(&payload)),
        "/api/jobs/clear" => send_json_obj(stream, 200, &crate::tools::jobs_clear()),
        "/api/checkpoints/list" => send_json_obj(stream, 200, &crate::checkpoints::list(q_limit())),
        "/api/checkpoints/restore" => {
            let run_id = {
                let id = payload.str_field("jobId").trim().to_string();
                if id.is_empty() { payload.str_field("id").trim().to_string() } else { id }
            };
            send_json_obj(stream, 200, &crate::checkpoints::restore(&run_id))
        }
        "/api/mcp/list" => send_json_obj(stream, 200, &crate::mcp::list_http()),
        "/api/mcp/add" => send_json_obj(stream, 200, &crate::mcp::add_http(&payload)),
        "/api/mcp/remove" => send_json_obj(stream, 200, &crate::mcp::remove_http(&payload)),
        "/api/mcp/refresh" => send_json_obj(stream, 200, &crate::mcp::refresh_http(&payload)),
        "/api/mcp/call" => send_json_obj(stream, 200, &crate::mcp::call_http(&payload)),
        "/api/mcp/rpc" => send_json_obj(stream, 200, &crate::mcp::rpc_http(&payload)),
        "/api/events/poll" => {
            let since_raw = get_query_param(&req.query, "since");
            let since = if since_raw.trim().is_empty() {
                crate::events::latest_seq()
            } else {
                since_raw.trim().parse::<u64>().unwrap_or(0)
            };
            let limit = {
                let l = q_limit();
                if l == 0 { 200 } else { l.min(600) }
            };
            let (events, latest) = crate::events::since(since, limit);
            let body = Json::obj(vec![
                ("ok", Json::Bool(true)),
                ("events", Json::Arr(events)),
                ("latestSeq", Json::Num(latest as f64)),
            ]);
            send_json_obj(stream, 200, &body)
        }
        "/api/audit/tail" => {
            let limit = {
                let l = q_limit();
                if l == 0 { 50 } else { l }
            };
            send_json_obj(stream, 200, &crate::tools::audit_tail(limit))
        }
        "/api/audit/export" => {
            let text = crate::audit::export_text();
            send_bytes(
                stream,
                200,
                "OK",
                "application/x-ndjson; charset=utf-8",
                text.as_bytes(),
                "Content-Disposition: attachment; filename=\"boundlss-tool-audit.jsonl\"\r\nCache-Control: no-store\r\n",
                false,
            )
        }
        _ => send_json_obj(stream, 404, &kernel_error("接口不存在", "NOT_FOUND")),
    }
}

/// Server-Sent Events stream (`/api/events`). Connections rotate every 20s; EventSource
/// reconnects with `Last-Event-ID` so no events are lost across reconnects.
fn handle_events_sse(stream: &mut TcpStream, req: &RequestData, port: u16) -> io::Result<()> {
    if req.method != "GET" {
        return send_json_obj(stream, 405, &kernel_error("仅支持 GET", "METHOD_NOT_ALLOWED"));
    }
    if let Err((status, msg)) = guard_local_request(req, port, false) {
        return send_json_obj(stream, status, &kernel_error(msg, "FORBIDDEN"));
    }
    // EventSource reconnects reuse the original URL (which may carry `since=0`), so the
    // browser-supplied Last-Event-ID must win over the query parameter to avoid replaying
    // the whole ring buffer every 20s reconnect.
    let header_since = req
        .headers
        .get("last-event-id")
        .and_then(|v| v.trim().split(',').next())
        .and_then(|v| v.trim().parse::<u64>().ok());
    let param_since = get_query_param(&req.query, "since").trim().parse::<u64>().ok();
    let since = header_since.or(param_since);
    let mut last = since.unwrap_or_else(crate::events::latest_seq);
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-cache, no-transform\r\nX-Accel-Buffering: no\r\nConnection: keep-alive\r\n\r\n: connected\n\n";
    if stream.write_all(head.as_bytes()).is_err() {
        return Ok(());
    }
    if stream.flush().is_err() {
        return Ok(());
    }
    let started = Instant::now();
    let mut last_ping = Instant::now();
    loop {
        let (batch, _latest) = crate::events::since(last, 100);
        for ev in batch {
            let seq = ev.int_field("seq", 0).max(0) as u64;
            if seq > last {
                last = seq;
            }
            let data = json::to_string(&ev);
            let chunk = format!("id: {}\ndata: {}\n\n", last, data);
            if stream.write_all(chunk.as_bytes()).is_err() {
                return Ok(());
            }
        }
        if stream.flush().is_err() {
            return Ok(());
        }
        if started.elapsed() >= Duration::from_secs(20) {
            break;
        }
        if last_ping.elapsed() >= Duration::from_secs(5) {
            if stream.write_all(b": ping\n\n").is_err() {
                return Ok(());
            }
            if stream.flush().is_err() {
                return Ok(());
            }
            last_ping = Instant::now();
        }
        thread::sleep(Duration::from_millis(80));
    }
    Ok(())
}

fn permission_label(mode: &str) -> &str {
    match mode {
        "chat" => "仅对话",
        "readOnly" => "仅可查看",
        "workspaceWrite" => "工作区内修改",
        "fullAccess" => "完全权限",
        "autoReview" => "自动审查",
        other => other,
    }
}

pub(crate) fn check_read_mode(mode: &str) -> Result<(), String> {
    match mode {
        "chat" => Err("当前权限「仅对话」不允许调用工具；请切换到「仅可查看」或更高权限。".to_string()),
        "readOnly" | "workspaceWrite" | "fullAccess" | "autoReview" => Ok(()),
        _ => Err("未知权限模式，已拒绝本地操作。".to_string()),
    }
}

fn is_rooted_path(p: &str) -> bool {
    let b = p.as_bytes();
    if b.is_empty() {
        return false;
    }
    if b[0] == b'\\' || b[0] == b'/' {
        return true;
    }
    if b.len() >= 2 && b[1] == b':' && (b[0] as char).is_ascii_alphabetic() {
        return true;
    }
    false
}

pub(crate) fn resolve_path_for_mode(raw_path: &str, workspace_root: &str) -> String {
    let mut p = raw_path.trim();
    if p.len() >= 2 && p.starts_with('"') && p.ends_with('"') {
        p = p[1..p.len() - 1].trim();
    }
    if p.is_empty() {
        return String::new();
    }
    if is_rooted_path(p) {
        return win::get_full_path(p).unwrap_or_default();
    }
    let root = workspace_root.trim();
    if root.is_empty() {
        return String::new();
    }
    let root_full = match win::get_full_path(root) {
        Some(v) => v,
        None => return String::new(),
    };
    let combined = Path::new(&root_full).join(p);
    win::get_full_path(&combined.to_string_lossy()).unwrap_or_default()
}

fn trim_end_sep(s: &str) -> &str {
    s.trim_end_matches(|c| c == '\\' || c == '/')
}

fn is_same_path(a: &str, b: &str) -> bool {
    let fa = match win::get_full_path(a) {
        Some(v) => v,
        None => return false,
    };
    let fb = match win::get_full_path(b) {
        Some(v) => v,
        None => return false,
    };
    trim_end_sep(&fa).eq_ignore_ascii_case(trim_end_sep(&fb))
}

fn is_path_within(root: &str, target: &str) -> bool {
    let r = match win::get_full_path(root) {
        Some(v) => v,
        None => return false,
    };
    let t = match win::get_full_path(target) {
        Some(v) => v,
        None => return false,
    };
    let r = trim_end_sep(&r).to_ascii_lowercase();
    let t = trim_end_sep(&t).to_ascii_lowercase();
    if r == t {
        return true;
    }
    let prefix = format!("{}\\", r);
    t.starts_with(&prefix)
}

fn is_reparse_point(path: &str) -> Option<bool> {
    match fs::symlink_metadata(path) {
        Ok(md) => {
            const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
            Some((md.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
        }
        Err(_) => None,
    }
}

fn has_reparse_point_below(root: &str, target: &str) -> bool {
    let r_full = match win::get_full_path(root) {
        Some(v) => v,
        None => return true,
    };
    let t_full = match win::get_full_path(target) {
        Some(v) => v,
        None => return true,
    };
    let r = trim_end_sep(&r_full).to_string();
    let mut cur = trim_end_sep(&t_full).to_string();
    let mut guard = 0;
    while !cur.is_empty() && guard < 128 {
        guard += 1;
        if cur.eq_ignore_ascii_case(&r) {
            break;
        }
        if cur.len() <= r.len() {
            break;
        }
        if Path::new(&cur).exists() {
            match is_reparse_point(&cur) {
                Some(true) => return true,
                Some(false) => {}
                None => return true,
            }
        }
        let parent = match Path::new(&cur).parent() {
            Some(p) => p.to_string_lossy().to_string(),
            None => break,
        };
        if parent.is_empty() || parent == cur {
            break;
        }
        cur = parent;
    }
    false
}

pub(crate) fn check_write_mode(mode: &str, workspace_root: &str, raw_path: &str, action: &str) -> Result<(), String> {
    check_read_mode(mode)?;
    if mode == "readOnly" {
        return Err(format!(
            "当前权限「仅可查看」禁止{}；请切换到「工作区内修改」或更高权限。",
            action
        ));
    }
    if mode == "workspaceWrite" {
        if workspace_root.trim().is_empty() {
            return Err(
                "当前权限「工作区内修改」需要先在工作区设置本地文件夹；也可以切换到「完全权限」。".to_string(),
            );
        }
        let root_full = match win::get_full_path(workspace_root.trim()) {
            Some(v) => v,
            None => return Err("工作区文件夹路径无效。".to_string()),
        };
        let target_full = resolve_path_for_mode(raw_path, &root_full);
        if target_full.is_empty() {
            return Err("目标路径为空或无效；请提供绝对路径或相对工作区文件夹的路径。".to_string());
        }
        if !is_path_within(&root_full, &target_full) {
            return Err(format!(
                "当前权限「工作区内修改」只能{}工作区文件夹内的路径：{}",
                action, root_full
            ));
        }
        if is_same_path(&root_full, &target_full) {
            return Err(format!("不能直接{}工作区根目录本身。", action));
        }
        if has_reparse_point_below(&root_full, &target_full) {
            return Err("目标路径经过符号链接或目录联接，已拒绝以保护工作区边界。".to_string());
        }
        return Ok(());
    }
    Ok(())
}

pub(crate) fn check_command_mode(mode: &str) -> Result<(), String> {
    if mode == "fullAccess" || mode == "autoReview" {
        Ok(())
    } else {
        Err(format!(
            "当前权限「{}」不允许执行本机命令；请切换到「完全权限」或「自动审查」。",
            permission_label(mode)
        ))
    }
}

fn path_root_of(full: &str) -> Option<String> {
    let b = full.as_bytes();
    if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/') {
        return Some(format!("{}:\\", (b[0] as char)));
    }
    if b.len() >= 2 && b[0] == b'\\' && b[1] == b'\\' {
        // UNC: \\server\share
        let rest = &full[2..];
        let mut parts = rest.splitn(3, '\\');
        let server = parts.next().unwrap_or("");
        let share = parts.next().unwrap_or("");
        if !server.is_empty() && !share.is_empty() {
            return Some(format!("\\\\{}\\{}", server, share));
        }
    }
    None
}

fn is_protected_deletion_path(target: &str, workspace_root: &str) -> bool {
    let full = match win::get_full_path(target) {
        Some(v) => v,
        None => return true,
    };
    let full = trim_end_sep(&full).to_string();
    if full.is_empty() {
        return true;
    }
    if let Some(root) = path_root_of(&full) {
        if is_same_path(&full, &root) {
            return true;
        }
    }
    if Path::new(&full).file_name().is_none() {
        return true;
    }
    let profile = win::known_folder(win::CSIDL_PROFILE);
    if !profile.is_empty() && is_same_path(&full, &profile) {
        return true;
    }
    let windows = win::known_folder(win::CSIDL_WINDOWS);
    if !windows.is_empty() && is_same_path(&full, &windows) {
        return true;
    }
    let pf = win::known_folder(win::CSIDL_PROGRAM_FILES);
    if !pf.is_empty() && is_same_path(&full, &pf) {
        return true;
    }
    let pfx86 = win::known_folder(win::CSIDL_PROGRAM_FILESX86);
    if !pfx86.is_empty() && is_same_path(&full, &pfx86) {
        return true;
    }
    if !workspace_root.trim().is_empty() && is_same_path(&full, workspace_root.trim()) {
        return true;
    }
    false
}

fn decode_utf16(bytes: &[u8], little_endian: bool) -> String {
    let mut units = Vec::with_capacity(bytes.len() / 2);
    let mut i = 0;
    while i + 1 < bytes.len() {
        let u = if little_endian {
            u16::from_le_bytes([bytes[i], bytes[i + 1]])
        } else {
            u16::from_be_bytes([bytes[i], bytes[i + 1]])
        };
        units.push(u);
        i += 2;
    }
    String::from_utf16_lossy(&units)
}

fn read_utf8_text(path: &str) -> io::Result<String> {
    let bytes = fs::read(path)?;
    if bytes.len() >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF {
        return Ok(String::from_utf8_lossy(&bytes[3..]).into_owned());
    }
    if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE {
        return Ok(decode_utf16(&bytes[2..], true));
    }
    if bytes.len() >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF {
        return Ok(decode_utf16(&bytes[2..], false));
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn looks_binary(path: &str) -> io::Result<bool> {
    let mut f = fs::File::open(path)?;
    let mut buf = [0u8; 8192];
    let n = f.read(&mut buf)?;
    Ok(buf[..n].contains(&0))
}

fn io_error_message(kind: &str, e: &io::Error) -> String {
    format!("{}：{}", kind, e)
}

fn normalize_newlines(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

// ---------------------------------------------------------------------------
// fs/list
// ---------------------------------------------------------------------------

fn fs_list(p: &Json) -> Result<Json, String> {
    let mode = p.str_field("mode").trim().to_string();
    check_read_mode(&mode)?;
    let root = p.str_field("workspaceRoot").trim().to_string();
    let raw_path = p.str_field("path").trim().to_string();
    let full = if raw_path.is_empty() {
        if root.is_empty() {
            return Ok(local_error("未指定目录，且当前工作区没有绑定本地文件夹；请到「工作区 → 本地文件夹」选择文件夹，或传入绝对路径。"));
        }
        match win::get_full_path(&root) {
            Some(v) => v,
            None => return Ok(local_error("目录路径为空或无效；工作区未设置时请提供绝对路径。")),
        }
    } else {
        resolve_path_for_mode(&raw_path, &root)
    };
    if full.is_empty() {
        return Ok(local_error("目录路径为空或无效；工作区未设置时请提供绝对路径。"));
    }
    let pth = Path::new(&full);
    if !pth.exists() {
        return Ok(local_error(&format!("目录不存在：{}", full)));
    }
    if !pth.is_dir() {
        return Ok(local_error("目标是一个文件，不是目录。"));
    }
    let read_dir = match fs::read_dir(pth) {
        Ok(rd) => rd,
        Err(e) => return Err(io_error_message("目录读取失败", &e)),
    };
    let mut entries: Vec<(String, bool)> = Vec::new();
    for ent in read_dir.flatten() {
        let path = ent.path();
        let s = path.to_string_lossy().to_string();
        let is_dir = fs::metadata(&path).map(|m| m.is_dir()).unwrap_or(false);
        entries.push((s, is_dir));
    }
    entries.sort_by(|a, b| {
        if a.1 != b.1 {
            return if a.1 { std::cmp::Ordering::Less } else { std::cmp::Ordering::Greater };
        }
        let na = Path::new(&a.0).file_name().map(|x| x.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
        let nb = Path::new(&b.0).file_name().map(|x| x.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
        na.cmp(&nb)
    });
    let total = entries.len();
    let mut list: Vec<Json> = Vec::new();
    for (e, _) in entries.iter().take(200) {
        let mut is_dir = false;
        let mut size: i64 = 0;
        let mut modified = String::new();
        if let Ok(md) = fs::metadata(e) {
            is_dir = md.is_dir();
            if !is_dir {
                size = md.len() as i64;
            }
            modified = win::local_time_string_from_filetime(md.last_write_time());
        }
        let name = Path::new(e)
            .file_name()
            .map(|x| x.to_string_lossy().to_string())
            .unwrap_or_default();
        list.push(Json::obj(vec![
            ("name", Json::Str(name)),
            ("path", Json::Str(e.clone())),
            ("type", Json::Str(if is_dir { "dir" } else { "file" }.to_string())),
            ("size", Json::Num(size as f64)),
            ("modifiedAt", Json::Str(modified)),
        ]));
    }
    let mut items = local_ok();
    items.push(("path", Json::Str(full)));
    items.push(("entries", Json::Arr(list)));
    items.push(("total", Json::Num(total as f64)));
    items.push(("truncated", Json::Bool(total > 200)));
    Ok(Json::obj(items))
}

// ---------------------------------------------------------------------------
// fs/read
// ---------------------------------------------------------------------------

fn fs_read(p: &Json) -> Result<Json, String> {
    let mode = p.str_field("mode").trim().to_string();
    check_read_mode(&mode)?;
    let root = p.str_field("workspaceRoot").trim().to_string();
    let full = resolve_path_for_mode(&p.str_field("path"), &root);
    if full.is_empty() {
        return Ok(local_error("缺少文件路径（path）；工作区未设置时请提供绝对路径。"));
    }
    let path = Path::new(&full);
    if !path.exists() {
        return Ok(local_error(&format!("文件不存在：{}", full)));
    }
    if path.is_dir() {
        return Ok(local_error("目标是一个目录，不是文件。"));
    }
    let md = fs::metadata(path).map_err(|e| io_error_message("文件读写失败", &e))?;
    if md.len() > 4 * 1024 * 1024 {
        return Ok(local_error("文件超过 4MB，暂不支持直接读取：请缩小文件或使用搜索定位内容。"));
    }
    if looks_binary(&full).map_err(|e| io_error_message("文件读写失败", &e))? {
        return Ok(local_error("目标看起来是二进制文件，fs_read 仅支持读取文本文件。"));
    }
    let text = normalize_newlines(&read_utf8_text(&full).map_err(|e| io_error_message("文件读写失败", &e))?);
    let lines: Vec<&str> = text.split('\n').collect();
    let total_lines = lines.len() as i64;
    let mut start_line = p.int_field("startLine", 0);
    let mut end_line = p.int_field("endLine", 0);
    let mut max_chars = p.int_field("maxChars", 0);
    if start_line <= 0 {
        start_line = 1;
    }
    if end_line <= 0 || end_line > total_lines {
        end_line = total_lines;
    }
    if start_line > total_lines {
        return Ok(local_error(&format!(
            "start_line 超出文件总行数（共 {} 行）。",
            total_lines
        )));
    }
    if end_line < start_line {
        end_line = start_line;
    }
    if max_chars <= 0 {
        max_chars = 12000;
    }
    if max_chars > 60000 {
        max_chars = 60000;
    }
    let count = (end_line - start_line + 1) as usize;
    let slice = &lines[(start_line - 1) as usize..(start_line - 1) as usize + count];
    let selected = slice.join("\n");
    let mut cut = false;
    let selected = if utf16_len(&selected) > max_chars as usize {
        cut = true;
        truncate_utf16(&selected, max_chars as usize)
    } else {
        selected
    };
    let mut items = local_ok();
    items.push(("path", Json::Str(full)));
    items.push(("totalLines", Json::Num(total_lines as f64)));
    items.push(("startLine", Json::Num(start_line as f64)));
    items.push(("endLine", Json::Num(end_line as f64)));
    items.push(("content", Json::Str(selected)));
    items.push(("truncated", Json::Bool(cut || end_line < total_lines)));
    Ok(Json::obj(items))
}

// ---------------------------------------------------------------------------
// fs/write
// ---------------------------------------------------------------------------

fn fs_write(p: &Json) -> Result<Json, String> {
    let mode = p.str_field("mode").trim().to_string();
    let root = p.str_field("workspaceRoot").trim().to_string();
    let raw_path = p.str_field("path");
    check_write_mode(&mode, &root, &raw_path, "写入")?;
    let full = resolve_path_for_mode(&raw_path, &root);
    if full.is_empty() {
        return Ok(local_error("缺少文件路径（path）；工作区未设置时请提供绝对路径。"));
    }
    let overwrite = p.bool_field("overwrite");
    let append = p.bool_field("append");
    if overwrite && append {
        return Ok(local_error("append 与 overwrite 不能同时为 true。"));
    }
    let path = Path::new(&full);
    if path.is_dir() {
        return Ok(local_error("目标是一个已存在的目录，不能作为文件写入。"));
    }
    let content = p.str_field("content");
    if utf16_len(&content) > 500000 {
        return Ok(local_error("单次写入内容超过 50 万字符上限，请拆分写入。"));
    }
    let existed = path.exists();
    if existed && !overwrite && !append {
        return Ok(local_error(&format!(
            "文件已存在：{}。如需覆盖请显式传 overwrite:true；追加请传 append:true。",
            full
        )));
    }
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            fs::create_dir_all(parent).map_err(|e| io_error_message("文件读写失败", &e))?;
        }
    }
    let bytes = content.as_bytes();
    let write_res = if append {
        fs::OpenOptions::new().create(true).append(true).open(path).and_then(|mut f| f.write_all(bytes))
    } else {
        fs::write(path, bytes)
    };
    write_res.map_err(|e| io_error_message("文件读写失败", &e))?;
    let mut items = local_ok();
    items.push(("path", Json::Str(full)));
    items.push(("existed", Json::Bool(existed)));
    items.push(("appended", Json::Bool(append)));
    items.push(("bytes", Json::Num(bytes.len() as f64)));
    Ok(Json::obj(items))
}

// ---------------------------------------------------------------------------
// fs/edit
// ---------------------------------------------------------------------------

fn fs_edit(p: &Json) -> Result<Json, String> {
    let mode = p.str_field("mode").trim().to_string();
    let root = p.str_field("workspaceRoot").trim().to_string();
    let raw_path = p.str_field("path");
    check_write_mode(&mode, &root, &raw_path, "修改")?;
    let full = resolve_path_for_mode(&raw_path, &root);
    if full.is_empty() {
        return Ok(local_error("缺少文件路径（path）；工作区未设置时请提供绝对路径。"));
    }
    let path = Path::new(&full);
    if !path.exists() {
        return Ok(local_error(&format!("文件不存在：{}", full)));
    }
    let md = fs::metadata(path).map_err(|e| io_error_message("文件读写失败", &e))?;
    if md.len() > 4 * 1024 * 1024 {
        return Ok(local_error("文件超过 4MB，暂不支持直接编辑。"));
    }
    if looks_binary(&full).map_err(|e| io_error_message("文件读写失败", &e))? {
        return Ok(local_error("目标看起来是二进制文件，fs_edit 仅支持文本文件。"));
    }
    let old_text = p.str_field("oldText");
    let new_text = p.str_field("newText");
    if old_text.is_empty() {
        return Ok(local_error("old_text 不能为空。"));
    }
    if utf16_len(&old_text) > 100000 || utf16_len(&new_text) > 500000 {
        return Ok(local_error("old_text 或 new_text 过长，请拆分编辑。"));
    }
    let replace_all = p.bool_field("replaceAll");
    let text = read_utf8_text(&full).map_err(|e| io_error_message("文件读写失败", &e))?;
    let mut count = 0i64;
    let mut first: Option<usize> = None;
    let mut pos = 0usize;
    while pos <= text.len() {
        match text[pos..].find(&old_text) {
            Some(rel) => {
                let hit = pos + rel;
                if first.is_none() {
                    first = Some(hit);
                }
                count += 1;
                pos = hit + old_text.len();
                if count > 10000 {
                    break;
                }
            }
            None => break,
        }
    }
    if count == 0 {
        return Ok(local_error("未找到 old_text 匹配内容；请先用 fs_read 确认原文（区分空白与换行）。"));
    }
    if count > 1 && !replace_all {
        return Ok(local_error(&format!(
            "old_text 命中 {} 处，不唯一；请提供更精确的上下文，或传 replace_all:true。",
            count
        )));
    }
    let replaced = if replace_all { count } else { 1 };
    let updated = if replace_all {
        text.replace(&old_text, &new_text)
    } else {
        let f = first.unwrap_or(0);
        format!("{}{}{}", &text[..f], new_text, &text[f + old_text.len()..])
    };
    fs::write(path, updated.as_bytes()).map_err(|e| io_error_message("文件读写失败", &e))?;
    let total_lines = normalize_newlines(&updated).split('\n').count() as i64;
    let mut items = local_ok();
    items.push(("path", Json::Str(full)));
    items.push(("replaced", Json::Num(replaced as f64)));
    items.push(("totalLines", Json::Num(total_lines as f64)));
    Ok(Json::obj(items))
}

// ---------------------------------------------------------------------------
// fs/delete
// ---------------------------------------------------------------------------

fn fs_delete(p: &Json) -> Result<Json, String> {
    let mode = p.str_field("mode").trim().to_string();
    let root = p.str_field("workspaceRoot").trim().to_string();
    let raw_path = p.str_field("path");
    check_write_mode(&mode, &root, &raw_path, "删除")?;
    let full = resolve_path_for_mode(&raw_path, &root);
    if full.is_empty() {
        return Ok(local_error("缺少要删除的路径（path）；工作区未设置时请提供绝对路径。"));
    }
    let path = Path::new(&full);
    if !path.exists() {
        return Ok(local_error(&format!("目标不存在：{}", full)));
    }
    if is_protected_deletion_path(&full, &root) {
        return Ok(local_error(&format!("该路径属于受保护的关键位置，已拒绝删除：{}", full)));
    }
    let is_dir = path.is_dir();
    let recursive = p.bool_field("recursive");
    if is_dir {
        if !recursive {
            return Ok(local_error("目标是目录，删除目录必须显式传 recursive:true。"));
        }
        fs::remove_dir_all(path).map_err(|e| io_error_message("文件读写失败", &e))?;
    } else {
        fs::remove_file(path).map_err(|e| io_error_message("文件读写失败", &e))?;
    }
    let mut items = local_ok();
    items.push(("path", Json::Str(full)));
    items.push(("type", Json::Str(if is_dir { "dir" } else { "file" }.to_string())));
    Ok(Json::obj(items))
}

// ---------------------------------------------------------------------------
// fs/search
// ---------------------------------------------------------------------------

fn fs_search(p: &Json, cancel: Option<&AtomicBool>) -> Result<Json, String> {
    let mode = p.str_field("mode").trim().to_string();
    check_read_mode(&mode)?;
    let query = p.str_field("query").trim().to_string();
    if query.is_empty() {
        return Ok(local_error("query 不能为空。"));
    }
    if utf16_len(&query) > 200 {
        return Ok(local_error("query 过长，请控制在 200 字符以内。"));
    }
    let root_raw = p.str_field("workspaceRoot").trim().to_string();
    let raw_path = p.str_field("path").trim().to_string();
    let start_dir = if raw_path.is_empty() {
        if root_raw.is_empty() {
            return Ok(local_error("未指定搜索目录，且当前工作区没有绑定本地文件夹；请到「工作区 → 本地文件夹」选择文件夹，或传入绝对路径。"));
        }
        match win::get_full_path(&root_raw) {
            Some(v) => v,
            None => raw_path.clone(),
        }
    } else {
        resolve_path_for_mode(&raw_path, &root_raw)
    };
    if start_dir.is_empty() || !Path::new(&start_dir).is_dir() {
        let shown = if start_dir.is_empty() { raw_path } else { start_dir.clone() };
        return Ok(local_error(&format!("搜索目录不存在或无效：{}", shown)));
    }
    let mut max_results = p.int_field("maxResults", 0);
    if max_results <= 0 {
        max_results = 40;
    }
    if max_results > 60 {
        max_results = 60;
    }
    let max_results = max_results as usize;
    let skip_dirs: HashSet<&str> = [
        ".git", "node_modules", "dist", "build", ".next", "__pycache__", "target", "vendor", ".cache",
        "bin", "obj", ".idea", ".vs",
    ]
    .into_iter()
    .collect();
    let mut results: Vec<Json> = Vec::new();
    let mut truncated = false;
    let mut visited_files = 0usize;
    let started = Instant::now();
    let mut stack: Vec<String> = vec![start_dir.clone()];
    let query_lower = query.to_lowercase();

    while !stack.is_empty() && results.len() < max_results {
        if cancel.map(|c| c.load(Ordering::SeqCst)).unwrap_or(false) {
            truncated = true;
            break;
        }
        if started.elapsed().as_millis() > 4500 {
            truncated = true;
            break;
        }
        let dir = stack.pop().unwrap();
        let rd = match fs::read_dir(&dir) {
            Ok(r) => r,
            Err(_) => continue,
        };
        let mut sub_dirs: Vec<String> = Vec::new();
        let mut dir_files: Vec<String> = Vec::new();
        for ent in rd.flatten() {
            let path = ent.path();
            let s = path.to_string_lossy().to_string();
            // Directory check without following symlinks on the entry itself
            match fs::symlink_metadata(&path) {
                Ok(md) if md.is_dir() => sub_dirs.push(s),
                Ok(_) => dir_files.push(s),
                Err(_) => {}
            }
        }
        for sd in sub_dirs.iter().rev() {
            let name = Path::new(sd)
                .file_name()
                .map(|x| x.to_string_lossy().to_ascii_lowercase())
                .unwrap_or_default();
            if skip_dirs.contains(name.as_str()) {
                continue;
            }
            match is_reparse_point(sd) {
                Some(true) | None => continue,
                Some(false) => {}
            }
            stack.push(sd.clone());
        }
        for f in &dir_files {
            if results.len() >= max_results {
                break;
            }
            if cancel.map(|c| c.load(Ordering::SeqCst)).unwrap_or(false) {
                truncated = true;
                break;
            }
            if visited_files >= 4000 || started.elapsed().as_millis() > 4500 {
                truncated = true;
                break;
            }
            visited_files += 1;
            let name = Path::new(f)
                .file_name()
                .map(|x| x.to_string_lossy().to_string())
                .unwrap_or_default();
            if name.to_lowercase().contains(&query_lower) {
                results.push(Json::obj(vec![
                    ("path", Json::Str(f.clone())),
                    ("kind", Json::Str("name".to_string())),
                ]));
                if results.len() >= max_results {
                    truncated = true;
                    break;
                }
            }
            let md = match fs::metadata(f) {
                Ok(m) => m,
                Err(_) => continue,
            };
            if md.len() > 512 * 1024 {
                continue;
            }
            if looks_binary(f).unwrap_or(true) {
                continue;
            }
            let text = match read_utf8_text(f) {
                Ok(t) => t,
                Err(_) => continue,
            };
            if !text.to_lowercase().contains(&query_lower) {
                continue;
            }
            let normalized = normalize_newlines(&text);
            let lines: Vec<&str> = normalized.split('\n').collect();
            for (ln, line) in lines.iter().enumerate() {
                if results.len() >= max_results {
                    break;
                }
                if line.to_lowercase().contains(&query_lower) {
                    let snippet_full = line.trim();
                    let snippet = if utf16_len(snippet_full) > 200 {
                        truncate_utf16(snippet_full, 200)
                    } else {
                        snippet_full.to_string()
                    };
                    results.push(Json::obj(vec![
                        ("path", Json::Str(f.clone())),
                        ("kind", Json::Str("content".to_string())),
                        ("line", Json::Num((ln + 1) as f64)),
                        ("text", Json::Str(snippet)),
                    ]));
                }
            }
        }
    }
    if results.len() >= max_results {
        truncated = true;
    }
    let mut items = local_ok();
    items.push(("root", Json::Str(start_dir)));
    items.push(("query", Json::Str(query)));
    items.push(("results", Json::Arr(results)));
    items.push(("truncated", Json::Bool(truncated)));
    Ok(Json::obj(items))
}

// ---------------------------------------------------------------------------
// exec
// ---------------------------------------------------------------------------

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((input.len() + 2) / 3 * 4);
    let mut i = 0;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | input[i + 2] as u32;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push(TABLE[(n & 63) as usize] as char);
        i += 3;
    }
    let rem = input.len() - i;
    if rem == 1 {
        let n = (input[i] as u32) << 16;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rem == 2 {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push('=');
    }
    out
}

fn stop_child_tree(child: &mut std::process::Child, child_id: u32, job: win::HANDLE) {
    if !job.is_null() {
        let job_ok = win::terminate_job(job);
        let _ = child.kill();
        if !job_ok {
            kill_process_tree(child_id);
        }
        let _ = child.wait();
        return;
    }
    // Fallback when Job Objects are unavailable (nested job restrictions): kill the direct
    // process first, then best-effort remove descendants with taskkill.
    let _ = child.kill();
    kill_process_tree(child_id);
    let _ = child.wait();
}

fn kill_process_tree(pid: u32) {
    let win_dir = win::known_folder(win::CSIDL_WINDOWS);
    let mut tk = PathBuf::from(&win_dir);
    tk.push("System32");
    tk.push("taskkill.exe");
    let exe = if tk.exists() {
        tk.to_string_lossy().to_string()
    } else {
        "taskkill.exe".to_string()
    };
    let mut cmd = Command::new(exe);
    cmd.arg("/PID").arg(pid.to_string()).arg("/T").arg("/F");
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    cmd.creation_flags(CREATE_NO_WINDOW);
    if let Ok(mut child) = cmd.spawn() {
        let start = Instant::now();
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) => {
                    if start.elapsed() > Duration::from_millis(3000) {
                        let _ = child.kill();
                        break;
                    }
                    thread::sleep(Duration::from_millis(10));
                }
                Err(_) => break,
            }
        }
    }
}

/// Direct native executor used by ToolHost after validation + policy + approval.
pub(crate) fn execute_native_direct(tool: &str, p: &Json, cancel: Option<&AtomicBool>) -> Result<Json, String> {
    match tool {
        "fs_list" => fs_list(p),
        "fs_read" => fs_read(p),
        "fs_search" => fs_search(p, cancel),
        "fs_write" => fs_write(p),
        "fs_edit" => fs_edit(p),
        "fs_delete" => fs_delete(p),
        "run_command" => exec_command_cancel(p, cancel),
        "browser" => crate::browser::execute(p, cancel),
        "computer" => crate::computer::execute(p, cancel),
        "diagnose" => crate::diagnose::execute(p, cancel),
        "polyglot" => crate::polyglot::execute(p, cancel),
        "skill" => crate::skills::tool_skill(p),
        "skill_list" => crate::skills::tool_list(p),
        "skill_read" => crate::skills::tool_read(p),
        "skill_search" => crate::skills::tool_search(p),
        "skill_doctor" | "doctor" => crate::skills::doctor_tool(p),
        "ui_hig_search" => crate::skills::tool_hig_search(p),
        "web_guidance_search" => crate::skills::tool_web_search(p),
        "ui_contrast_check" => Ok(crate::design::contrast_check(p)),
        "ui_color_tokens_lint" => Ok(crate::design::color_tokens_lint(p)),
        "ui_a11y_lint" => Ok(crate::design::a11y_lint(p)),
        "memory" => crate::knowledge::tool_memory(p),
        "session_search" => crate::knowledge::tool_session_search(p),
        "plan_canvas" => crate::knowledge::tool_plan_canvas(p),
        "cron" => crate::knowledge::tool_cron(p),
        "document_convert" => crate::capabilities::tool_document_convert(p),
        "solver" => crate::capabilities::tool_solver(p),
        "writing_voice_stats" => crate::capabilities::tool_writing_voice_stats(p),
        "http_fetch" => crate::capabilities::tool_http_fetch(p),
        "transcribe_audio" => crate::capabilities::tool_transcribe_audio(p),
        "daily_brief" => crate::capabilities::tool_daily_brief(p),
        other => Err(format!("未知本地工具：{}", other)),
    }
}

pub(crate) fn exec_command_cancel(p: &Json, cancel: Option<&AtomicBool>) -> Result<Json, String> {
    let mode = p.str_field("mode").trim().to_string();
    check_command_mode(&mode)?;
    let command = p.str_field("command").trim().to_string();
    if command.is_empty() {
        return Ok(local_error("command 不能为空。"));
    }
    if utf16_len(&command) > 20000 {
        return Ok(local_error("命令过长（上限 20000 字符）。"));
    }
    let workspace_root = p.str_field("workspaceRoot").trim().to_string();
    let raw_cwd = p.str_field("cwd").trim().to_string();
    let cwd = if !raw_cwd.is_empty() {
        resolve_path_for_mode(&raw_cwd, &workspace_root)
    } else if !workspace_root.is_empty() {
        resolve_path_for_mode(&workspace_root, "")
    } else {
        win::current_exe_dir()
    };
    if cwd.is_empty() || !Path::new(&cwd).is_dir() {
        let shown = if cwd.is_empty() { raw_cwd } else { cwd.clone() };
        return Ok(local_error(&format!("工作目录不存在或无效：{}", shown)));
    }
    let mut timeout_ms = p.int_field("timeoutMs", 0);
    if timeout_ms <= 0 {
        timeout_ms = 20000;
    }
    if timeout_ms < 1000 {
        timeout_ms = 1000;
    }
    if timeout_ms > 60000 {
        timeout_ms = 60000;
    }

    let script = format!(
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; $ProgressPreference = 'SilentlyContinue'; {}",
        command
    );
    let utf16: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    let encoded = base64_encode(&utf16);
    let win_dir = win::known_folder(win::CSIDL_WINDOWS);
    let mut ps_path = PathBuf::from(&win_dir);
    ps_path.push("System32");
    ps_path.push("WindowsPowerShell");
    ps_path.push("v1.0");
    ps_path.push("powershell.exe");
    let ps_exe = if ps_path.exists() {
        ps_path.to_string_lossy().to_string()
    } else {
        "powershell.exe".to_string()
    };
    let mut cmd = Command::new(ps_exe);
    cmd.arg("-NoLogo")
        .arg("-NoProfile")
        .arg("-NonInteractive")
        .arg("-ExecutionPolicy")
        .arg("Bypass")
        .arg("-EncodedCommand")
        .arg(&encoded);
    cmd.current_dir(&cwd);
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    cmd.creation_flags(CREATE_NO_WINDOW);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return Ok(local_error(&format!("无法启动 PowerShell：{}", e)));
        }
    };
    let child_id = child.id();
    // Put the command process into a kill-on-close Job Object. Cancellation/timeout can then
    // terminate the whole tree in one Win32 call (milliseconds) instead of shelling out to
    // taskkill.exe, which can take ~800ms and delay the cooperative cancel by nearly a second.
    let mut job_handle = win::create_kill_job();
    if !job_handle.is_null() {
        let ok = win::assign_process_to_job(job_handle, child.as_raw_handle() as win::HANDLE);
        if !ok {
            win::close_handle(job_handle);
            job_handle = std::ptr::null_mut();
        }
    }
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let (tx, rx) = mpsc::channel::<(u8, Vec<u8>)>();
    let tx_out = tx.clone();
    let out_thread = thread::spawn(move || {
        if let Some(mut pipe) = stdout_pipe {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            let _ = tx_out.send((0u8, buf));
        }
    });
    let tx_err = tx.clone();
    let err_thread = thread::spawn(move || {
        if let Some(mut pipe) = stderr_pipe {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            let _ = tx_err.send((1u8, buf));
        }
    });
    drop(tx);

    let start = Instant::now();
    let mut timed_out = false;
    let mut cancelled = false;
    let mut exit_code: i64 = -1;
    let mut status_code: Option<i32> = None;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                status_code = status.code();
                break;
            }
            Ok(None) => {
                if cancel.map(|c| c.load(Ordering::SeqCst)).unwrap_or(false) {
                    cancelled = true;
                    stop_child_tree(&mut child, child_id, job_handle);
                    break;
                }
                if start.elapsed() >= Duration::from_millis(timeout_ms as u64) {
                    timed_out = true;
                    stop_child_tree(&mut child, child_id, job_handle);
                    break;
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(_) => {
                break;
            }
        }
    }
    win::close_handle(job_handle);
    if !timed_out && !cancelled {
        exit_code = status_code.unwrap_or(-1) as i64;
    }

    let mut stdout_bytes: Option<Vec<u8>> = None;
    let mut stderr_bytes: Option<Vec<u8>> = None;
    let deadline = Instant::now() + Duration::from_millis(5000);
    while stdout_bytes.is_none() || stderr_bytes.is_none() {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        match rx.recv_timeout(deadline - now) {
            Ok((0, b)) => stdout_bytes = Some(b),
            Ok((1, b)) => stderr_bytes = Some(b),
            Ok(_) => {}
            Err(_) => break,
        }
    }
    let _ = out_thread.join();
    let _ = err_thread.join();
    let mut stdout = String::from_utf8_lossy(stdout_bytes.as_deref().unwrap_or(&[])).into_owned();
    let mut stderr = String::from_utf8_lossy(stderr_bytes.as_deref().unwrap_or(&[])).into_owned();
    if utf16_len(&stdout) > 20000 {
        stdout = format!("{}\n…（输出已截断）", truncate_utf16(&stdout, 20000));
    }
    if utf16_len(&stderr) > 20000 {
        stderr = format!("{}\n…（输出已截断）", truncate_utf16(&stderr, 20000));
    }
    let mut items = local_ok();
    items.push(("cwd", Json::Str(cwd)));
    items.push(("exitCode", Json::Num(exit_code as f64)));
    items.push(("timedOut", Json::Bool(timed_out)));
    items.push(("cancelled", Json::Bool(cancelled)));
    items.push(("stdout", Json::Str(stdout)));
    items.push(("stderr", Json::Str(stderr)));
    Ok(Json::obj(items))
}

// ---------------------------------------------------------------------------
// HTTPS proxy endpoint
// ---------------------------------------------------------------------------

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let h1 = (bytes[i + 1] as char).to_digit(16);
            let h2 = (bytes[i + 2] as char).to_digit(16);
            if let (Some(a), Some(b)) = (h1, h2) {
                out.push((a * 16 + b) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn get_query_param(query: &str, key: &str) -> String {
    if query.is_empty() {
        return String::new();
    }
    for part in query.split('&') {
        if part.is_empty() {
            continue;
        }
        let eq = part.find('=');
        let raw_key = match eq {
            Some(i) => &part[..i],
            None => part,
        };
        let raw_val = match eq {
            Some(i) => &part[i + 1..],
            None => "",
        };
        let k = percent_decode(&raw_key.replace('+', " "));
        if k == key {
            return percent_decode(&raw_val.replace('+', " "));
        }
    }
    String::new()
}

fn handle_proxy(stream: &mut TcpStream, req: &RequestData) -> io::Result<()> {
    if req.method == "OPTIONS" {
        return send_bytes(stream, 204, "No Content", "", &[], "Allow: GET, POST, OPTIONS\r\n", true);
    }
    if req.method != "POST" && req.method != "GET" {
        return send_json(stream, 405, "{\"error\":{\"message\":\"仅支持 POST / GET\",\"type\":\"invalid_request_error\"}}");
    }
    let raw_target = get_query_param(&req.query, "target");
    let trimmed = raw_target.trim();
    let parsed = proxy::parse_https_url(trimmed);
    let url = match parsed {
        Ok(u) => u,
        Err(_) => {
            let lower = trimmed.to_ascii_lowercase();
            let looks_absolute_non_https = lower.contains("://") && !lower.starts_with("https://");
            if looks_absolute_non_https {
                return send_json(
                    stream,
                    400,
                    "{\"error\":{\"message\":\"本机代理仅允许转发到 https:// 接口\",\"type\":\"invalid_request_error\"}}",
                );
            }
            return send_json(
                stream,
                400,
                "{\"error\":{\"message\":\"缺少或无效的 target 参数\",\"type\":\"invalid_request_error\"}}",
            );
        }
    };

    let authorization = req.headers.get("authorization").cloned();
    let accept = req.headers.get("accept").cloned();
    let referer = req.headers.get("http-referer").cloned();
    let x_title = req.headers.get("x-title").cloned();
    let content_type = req.headers.get("content-type").cloned();
    let up = UpstreamRequest {
        method: if req.method == "GET" { "GET" } else { "POST" },
        url: &url,
        body: &req.body,
        authorization: authorization.as_deref(),
        accept: accept.as_deref(),
        referer: referer.as_deref(),
        x_title: x_title.as_deref(),
        content_type: content_type.as_deref(),
    };

    let started = Cell::new(false);
    let stream_cell = RefCell::new(&mut *stream);
    let result = proxy::forward(
        &up,
        |status, ct| {
            started.set(true);
            let head = format!(
                "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nCache-Control: no-cache\r\nX-Accel-Buffering: no\r\nConnection: close\r\n\r\n",
                status,
                reason_phrase(status),
                ct
            );
            let mut s = stream_cell.borrow_mut();
            s.write_all(head.as_bytes())
        },
        |chunk| {
            let mut s = stream_cell.borrow_mut();
            s.write_all(chunk)?;
            s.flush()
        },
    );
    drop(stream_cell);

    if !started.get() {
        match result {
            Err(ProxyError::Timeout) => {
                let payload = "{\"error\":{\"message\":\"连接上游接口超时\",\"type\":\"proxy_error\"}}";
                let _ = send_json(stream, 504, payload);
            }
            Err(ProxyError::Connect(msg)) => {
                let full = if msg.starts_with("无法连接上游接口：") {
                    msg
                } else {
                    format!("无法连接上游接口：{}", msg)
                };
                let payload = format!(
                    "{{\"error\":{{\"message\":{},\"type\":\"proxy_error\"}}}}",
                    json::quote(&full)
                );
                let _ = send_json(stream, 502, &payload);
            }
            Err(ProxyError::Other(msg)) => {
                if req.method == "GET" && msg == "client closed" {
                    // response never started; keep parity with C# IOException handling
                    return Ok(());
                }
                let full = if msg.starts_with("上游接口请求失败：") {
                    msg
                } else {
                    format!("上游接口请求失败：{}", msg)
                };
                let payload = format!(
                    "{{\"error\":{{\"message\":{},\"type\":\"proxy_error\"}}}}",
                    json::quote(&full)
                );
                let _ = send_json(stream, 502, &payload);
            }
            Ok(()) => {}
        }
    }
    Ok(())
}