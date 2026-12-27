//! MCP (Model Context Protocol) bidirectional bridge — zero external crates.
//!
//! Outbound (client): stdio JSON-RPC 2.0 client that spawns configured MCP servers, performs the
//! `initialize` handshake, discovers `tools/list`, and exposes every tool to boundlss' ToolHost
//! (`source = "mcp"`, ids `mcp.<server>.<tool>`) so permission tiers, auto-review, job center and
//! audit apply uniformly.
//!
//! Inbound (server): `/api/mcp/rpc` speaks JSON-RPC 2.0 (`initialize` / `tools/list` / `tools/call`)
//! for external MCP clients and local automation, executing through the same ToolHost pipeline.

use crate::audit;
use crate::json::{self, Json};
use crate::tools;
use crate::win;
use crate::APP_VERSION;
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{mpsc, Mutex, MutexGuard, OnceLock};
use std::thread;
use std::time::Duration;

const CREATE_NO_WINDOW: u32 = 0x08000000;
const DEFAULT_TIMEOUT_MS: i64 = 20_000;
const PROTOCOL_VERSION: &str = "2024-11-05";

struct Conn {
    child: Child,
    stdin: ChildStdin,
    rx: mpsc::Receiver<String>,
    next_id: u64,
    initialized: bool,
    info: Json,
}

impl Drop for Conn {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

enum ConnFail {
    Transport(String),
    Rpc(String),
}

impl ConnFail {
    fn message(&self) -> String {
        match self {
            ConnFail::Transport(m) | ConnFail::Rpc(m) => m.clone(),
        }
    }
    fn is_transport(&self) -> bool {
        matches!(self, ConnFail::Transport(_))
    }
}

impl Conn {
    fn send_json(&mut self, msg: &Json) -> Result<(), ConnFail> {
        let mut line = json::to_string(msg);
        line.push('\n');
        self.stdin
            .write_all(line.as_bytes())
            .and_then(|_| self.stdin.flush())
            .map_err(|e| ConnFail::Transport(format!("写入 MCP 服务失败：{}", e)))
    }

    fn notify(&mut self, method: &str, params: Json) -> Result<(), ConnFail> {
        self.send_json(&Json::obj(vec![
            ("jsonrpc", Json::Str("2.0".to_string())),
            ("method", Json::Str(method.to_string())),
            ("params", params),
        ]))
    }

    fn request(&mut self, method: &str, params: Json, timeout: Duration) -> Result<Json, ConnFail> {
        let id = self.next_id;
        self.next_id += 1;
        self.send_json(&Json::obj(vec![
            ("jsonrpc", Json::Str("2.0".to_string())),
            ("id", Json::Num(id as f64)),
            ("method", Json::Str(method.to_string())),
            ("params", params),
        ]))?;
        let deadline = std::time::Instant::now() + timeout;
        loop {
            let now = std::time::Instant::now();
            if now >= deadline {
                return Err(ConnFail::Transport(format!("MCP 请求超时（{}）", method)));
            }
            let line = match self.rx.recv_timeout(deadline - now) {
                Ok(l) => l,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    return Err(ConnFail::Transport(format!("MCP 请求超时（{}）", method)));
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(ConnFail::Transport("MCP 服务进程已退出".to_string()));
                }
            };
            let Ok(v) = json::parse(&line) else {
                continue;
            };
            let has_method = !v.str_field("method").is_empty();
            if has_method {
                // Server-to-client request: answer ping, politely reject everything else.
                if let Some(req_id) = v.get("id").cloned() {
                    if matches!(req_id, Json::Null) {
                        continue;
                    }
                    let reply = if v.str_field("method") == "ping" {
                        Json::obj(vec![
                            ("jsonrpc", Json::Str("2.0".to_string())),
                            ("id", req_id),
                            ("result", Json::obj(vec![])),
                        ])
                    } else {
                        Json::obj(vec![
                            ("jsonrpc", Json::Str("2.0".to_string())),
                            ("id", req_id),
                            (
                                "error",
                                Json::obj(vec![
                                    ("code", Json::Num(-32601.0)),
                                    ("message", Json::Str("boundlss MCP 客户端不支持该服务端请求".to_string())),
                                ]),
                            ),
                        ])
                    };
                    let _ = self.send_json(&reply);
                }
                continue;
            }
            if v.int_field("id", -1) != id as i64 {
                continue;
            }
            if let Some(err) = v.get("error") {
                let msg = {
                    let m = err.str_field("message");
                    if m.trim().is_empty() { json::to_string(err) } else { m }
                };
                return Err(ConnFail::Rpc(msg));
            }
            return Ok(v.get("result").cloned().unwrap_or(Json::Null));
        }
    }

    fn initialize(&mut self, timeout: Duration) -> Result<Json, ConnFail> {
        let params = Json::obj(vec![
            ("protocolVersion", Json::Str(PROTOCOL_VERSION.to_string())),
            ("capabilities", Json::obj(vec![])),
            (
                "clientInfo",
                Json::obj(vec![
                    ("name", Json::Str("boundlss".to_string())),
                    ("version", Json::Str(APP_VERSION.to_string())),
                ]),
            ),
        ]);
        let info = self.request("initialize", params, timeout)?;
        self.notify("notifications/initialized", Json::obj(vec![]))?;
        self.info = info.clone();
        self.initialized = true;
        Ok(info)
    }

    fn list_tools(&mut self, timeout: Duration) -> Result<Vec<Json>, ConnFail> {
        let mut all: Vec<Json> = Vec::new();
        let mut cursor = String::new();
        for _ in 0..20 {
            let params = if cursor.is_empty() {
                Json::obj(vec![])
            } else {
                Json::obj(vec![("cursor", Json::Str(cursor.clone()))])
            };
            let res = self.request("tools/list", params, timeout)?;
            if let Some(arr) = res.get("tools").and_then(|v| v.as_array()) {
                all.extend(arr.iter().cloned());
            }
            let next = res.str_field("nextCursor");
            if next.trim().is_empty() || next == cursor {
                break;
            }
            cursor = next;
        }
        Ok(all)
    }
}

#[derive(Clone, Debug)]
struct ToolRoute {
    public_id: String,
    server_id: String,
    server_name: String,
    tool_name: String,
    title: String,
    description: String,
    input_schema: Json,
}

#[derive(Clone)]
struct ServerStatus {
    connected: bool,
    last_error: String,
    last_checked_at: f64,
}

struct McpState {
    loaded: bool,
    servers: Vec<Json>,
    conns: HashMap<String, Conn>,
    routes: HashMap<String, ToolRoute>,
    order: Vec<String>,
    status: HashMap<String, ServerStatus>,
}

static MCP_STATE: OnceLock<Mutex<McpState>> = OnceLock::new();

fn lock_state() -> MutexGuard<'static, McpState> {
    let cell = MCP_STATE.get_or_init(|| {
        Mutex::new(McpState {
            loaded: false,
            servers: Vec::new(),
            conns: HashMap::new(),
            routes: HashMap::new(),
            order: Vec::new(),
            status: HashMap::new(),
        })
    });
    match cell.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    }
}

pub fn config_path() -> PathBuf {
    audit::data_root().join("mcp").join("servers.json")
}

fn load_servers_from_disk() -> Vec<Json> {
    let path = config_path();
    let text = match fs::read_to_string(&path) {
        Ok(t) => t,
        Err(_) => return Vec::new(),
    };
    let parsed = match json::parse(&text) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let arr = match &parsed {
        Json::Arr(a) => a.clone(),
        Json::Obj(_) => parsed
            .get("servers")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default(),
        _ => Vec::new(),
    };
    arr.into_iter()
        .filter(|s| !s.str_field("id").trim().is_empty() && !s.str_field("command").trim().is_empty())
        .map(|s| normalize_config(&s).unwrap_or(s))
        .collect()
}

fn save_servers(state: &McpState) -> Result<(), String> {
    let path = config_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 MCP 配置目录失败：{}", e))?;
    }
    let body = Json::obj(vec![
        ("version", Json::Num(1.0)),
        ("servers", Json::Arr(state.servers.clone())),
    ]);
    fs::write(&path, json::to_string(&body).as_bytes()).map_err(|e| format!("写入 MCP 配置失败：{}", e))
}

fn default_enabled(cfg: &Json) -> bool {
    if cfg.get("enabled").is_some() {
        cfg.bool_field("enabled")
    } else {
        true
    }
}

fn timeout_of(cfg: &Json) -> Duration {
    let ms = cfg.int_field("timeoutMs", DEFAULT_TIMEOUT_MS).clamp(1000, 120_000);
    Duration::from_millis(ms as u64)
}

fn is_enabled(cfg: &Json) -> bool {
    default_enabled(cfg)
}

fn clean_id(raw: &str) -> String {
    let mut out = String::new();
    for c in raw.trim().chars() {
        if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
            out.push(c.to_ascii_lowercase());
        } else if c.is_whitespace() || c == '.' {
            out.push('-');
        }
        if out.len() >= 32 {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() { "server".to_string() } else { trimmed }
}

fn sanitize_part(raw: &str) -> String {
    let mut out = String::new();
    for c in raw.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            out.push(c);
        } else {
            out.push('_');
        }
        if out.len() >= 40 {
            break;
        }
    }
    if out.is_empty() { "tool".to_string() } else { out }
}

fn normalize_config(payload: &Json) -> Result<Json, String> {
    let mut name = payload.str_field("name").trim().to_string();
    let raw_id = payload.str_field("id").trim().to_string();
    if name.is_empty() {
        name = if raw_id.is_empty() { payload.str_field("command").trim().to_string() } else { raw_id.clone() };
    }
    let mut id = clean_id(if raw_id.is_empty() { &name } else { &raw_id });
    if id.is_empty() {
        id = "server".to_string();
    }
    let command = payload.str_field("command").trim().to_string();
    if command.is_empty() {
        return Err("缺少必填字段 command（MCP 服务启动命令，例如 node / python / npx）".to_string());
    }
    if command.chars().count() > 1024 {
        return Err("command 过长（上限 1024 字符）".to_string());
    }
    let mut args: Vec<Json> = Vec::new();
    if let Some(arr) = payload.get("args").and_then(|v| v.as_array()) {
        for a in arr {
            match a {
                Json::Str(s) => args.push(Json::Str(s.clone())),
                Json::Num(n) => args.push(Json::Str(format!("{}", n))),
                Json::Bool(b) => args.push(Json::Str(b.to_string())),
                _ => {}
            }
        }
    } else {
        let raw = payload.str_field("argsText");
        if !raw.trim().is_empty() {
            for part in split_args(&raw) {
                args.push(Json::Str(part));
            }
        }
    }
    if args.len() > 64 {
        return Err("args 最多 64 项".to_string());
    }
    let env = match payload.get("env") {
        Some(v @ Json::Obj(_)) => v.clone(),
        _ => Json::obj(vec![]),
    };
    let cwd = payload.str_field("cwd").trim().to_string();
    let timeout_ms = payload.int_field("timeoutMs", DEFAULT_TIMEOUT_MS).clamp(1000, 120_000);
    let enabled = if payload.get("enabled").is_some() {
        payload.bool_field("enabled")
    } else {
        true
    };
    let cached = payload
        .get("cachedTools")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let _ = &mut id;
    Ok(Json::obj(vec![
        ("id", Json::Str(id)),
        ("name", Json::Str(if name.trim().is_empty() { payload.str_field("command") } else { name })),
        ("command", Json::Str(command)),
        ("args", Json::Arr(args)),
        ("env", env),
        ("cwd", Json::Str(cwd)),
        ("timeoutMs", Json::Num(timeout_ms as f64)),
        ("enabled", Json::Bool(enabled)),
        ("cachedTools", Json::Arr(cached)),
        ("updatedAt", Json::Num(win::unix_ms_now() as f64)),
    ]))
}

fn split_args(raw: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    for c in raw.chars() {
        match quote {
            Some(q) => {
                if c == q {
                    quote = None;
                } else {
                    cur.push(c);
                }
            }
            None => {
                if c == '"' || c == '\'' {
                    quote = Some(c);
                } else if c.is_whitespace() {
                    if !cur.is_empty() {
                        out.push(std::mem::take(&mut cur));
                    }
                } else {
                    cur.push(c);
                }
            }
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn spawn_conn(cfg: &Json) -> Result<Conn, String> {
    let command = cfg.str_field("command").trim().to_string();
    if command.is_empty() {
        return Err("MCP 配置缺少 command".to_string());
    }
    let mut cmd = Command::new(&command);
    if let Some(arr) = cfg.get("args").and_then(|v| v.as_array()) {
        for a in arr {
            let s = match a {
                Json::Str(s) => s.clone(),
                _ => continue,
            };
            if s.chars().count() > 4000 {
                return Err("MCP 参数过长".to_string());
            }
            cmd.arg(s);
        }
    }
    if let Some(Json::Obj(items)) = cfg.get("env") {
        for (k, v) in items {
            if k.is_empty() || k.contains('\0') {
                continue;
            }
            let val = match v {
                Json::Str(s) => s.clone(),
                Json::Num(n) => format!("{}", n),
                Json::Bool(b) => b.to_string(),
                _ => continue,
            };
            cmd.env(k, val);
        }
    }
    let cwd = cfg.str_field("cwd").trim().to_string();
    if !cwd.is_empty() {
        cmd.current_dir(&cwd);
    }
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    cmd.creation_flags(CREATE_NO_WINDOW);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动 `{}`：{}", command, e))?;
    let stdin = child.stdin.take().ok_or_else(|| "无法获取 MCP 标准输入".to_string())?;
    let stdout = child.stdout.take().ok_or_else(|| "无法获取 MCP 标准输出".to_string())?;
    let (tx, rx) = mpsc::channel::<String>();
    let _ = thread::Builder::new()
        .name("boundlss-mcp-read".to_string())
        .spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines() {
                match line {
                    Ok(l) => {
                        if l.trim().is_empty() {
                            continue;
                        }
                        if tx.send(l).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });
    Ok(Conn {
        child,
        stdin,
        rx,
        next_id: 1,
        initialized: false,
        info: Json::Null,
    })
}

fn spawn_initialized(cfg: &Json) -> Result<(Conn, Vec<Json>), String> {
    let timeout = timeout_of(cfg);
    let mut conn = spawn_conn(cfg)?;
    if let Err(e) = conn.initialize(timeout) {
        return Err(e.message());
    }
    let tools = match conn.list_tools(timeout) {
        Ok(t) => t,
        Err(e) => {
            if e.is_transport() {
                return Err(e.message());
            }
            Vec::new()
        }
    };
    Ok((conn, tools))
}

fn rebuild_routes(state: &mut McpState) -> Vec<Json> {
    let mut routes: HashMap<String, ToolRoute> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    let mut descriptors: Vec<Json> = Vec::new();
    for s in &state.servers {
        if !is_enabled(s) {
            continue;
        }
        let sid = s.str_field("id");
        let sname = {
            let n = s.str_field("name");
            if n.trim().is_empty() { sid.clone() } else { n }
        };
        let cached = s
            .get("cachedTools")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        for t in cached {
            let tname = t.str_field("name");
            if tname.trim().is_empty() {
                continue;
            }
            let mut public_id = format!("mcp.{}.{}", sanitize_part(&sid), sanitize_part(&tname));
            if public_id.len() > 78 {
                public_id.truncate(78);
            }
            let mut n = 2;
            while routes.contains_key(&public_id) {
                public_id = format!("mcp.{}.{}_{}", sanitize_part(&sid), sanitize_part(&tname), n);
                n += 1;
            }
            let title = {
                let d = t.str_field("title");
                if d.trim().is_empty() { format!("{} · {}", sname, tname) } else { d }
            };
            let description = t.str_field("description");
            let input_schema = t
                .get("inputSchema")
                .or_else(|| t.get("input_schema"))
                .cloned()
                .unwrap_or_else(|| Json::obj(vec![("type", Json::Str("object".to_string()))]));
            let timeout_ms = s.int_field("timeoutMs", DEFAULT_TIMEOUT_MS).clamp(1000, 120_000);
            let schema_for_route = input_schema.clone();
            descriptors.push(Json::obj(vec![
                ("id", Json::Str(public_id.clone())),
                ("source", Json::Str("mcp".to_string())),
                ("title", Json::Str(title.clone())),
                ("description", Json::Str(description.clone())),
                ("inputSchema", input_schema),
                (
                    "outputSchema",
                    Json::obj(vec![("type", Json::Str("object".to_string()))]),
                ),
                ("sideEffect", Json::Str("external".to_string())),
                ("timeout", Json::Num(timeout_ms as f64)),
                ("cancellable", Json::Bool(true)),
                ("parallelSafe", Json::Bool(false)),
                ("requiredPermission", Json::Str("plugin".to_string())),
                ("renderer", Json::Str("generic".to_string())),
                ("serverId", Json::Str(sid.clone())),
            ]));
            order.push(public_id.clone());
            routes.insert(
                public_id.clone(),
                ToolRoute {
                    public_id,
                    server_id: sid.clone(),
                    server_name: sname.clone(),
                    tool_name: tname,
                    title,
                    description,
                    input_schema: schema_for_route,
                },
            );
        }
    }
    state.routes = routes;
    state.order = order;
    descriptors
}

fn ensure_loaded(state: &mut McpState) {
    if state.loaded {
        return;
    }
    state.servers = load_servers_from_disk();
    state.loaded = true;
    let _ = rebuild_routes(state);
}

fn sync_external_now() {
    // Collect descriptors without holding the state lock while ToolHost emits tools.updated.
    let descriptors = {
        let mut st = lock_state();
        ensure_loaded(&mut st);
        rebuild_routes(&mut st)
    };
    tools::sync_mcp_tools(descriptors);
}

fn server_by_id<'a>(state: &'a McpState, id: &str) -> Option<&'a Json> {
    state.servers.iter().find(|s| s.str_field("id") == id)
}

fn merge_server_status(cfg: &Json, st: Option<&ServerStatus>, route_count: usize) -> Json {
    let cached = cfg
        .get("cachedTools")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let _ = route_count;
    let (connected, last_error, checked) = match st {
        Some(s) => (s.connected, s.last_error.clone(), s.last_checked_at),
        None => (false, String::new(), 0.0),
    };
    Json::obj(vec![
        ("id", Json::Str(cfg.str_field("id"))),
        ("name", Json::Str(cfg.str_field("name"))),
        ("command", Json::Str(cfg.str_field("command"))),
        (
            "args",
            cfg.get("args").cloned().unwrap_or(Json::Arr(vec![])),
        ),
        (
            "env",
            cfg.get("env").cloned().unwrap_or_else(|| Json::obj(vec![])),
        ),
        ("cwd", Json::Str(cfg.str_field("cwd"))),
        (
            "timeoutMs",
            Json::Num(cfg.int_field("timeoutMs", DEFAULT_TIMEOUT_MS) as f64),
        ),
        ("enabled", Json::Bool(is_enabled(cfg))),
        ("cachedToolCount", Json::Num(cached.len() as f64)),
        ("toolCount", Json::Num(cached.len() as f64)),
        ("connected", Json::Bool(connected)),
        ("lastError", Json::Str(last_error)),
        ("lastCheckedAt", Json::Num(checked)),
    ])
}

fn list_payload(state: &mut McpState) -> Json {
    ensure_loaded(state);
    let routes = rebuild_routes(state);
    let mut servers_json: Vec<Json> = Vec::new();
    for s in &state.servers {
        let sid = s.str_field("id");
        let st = state.status.get(&sid);
        servers_json.push(merge_server_status(s, st, 0));
    }
    let tools_json: Vec<Json> = state
        .order
        .iter()
        .filter_map(|id| state.routes.get(id).map(|r| {
            Json::obj(vec![
                ("id", Json::Str(r.public_id.clone())),
                ("name", Json::Str(r.public_id.clone())),
                ("serverId", Json::Str(r.server_id.clone())),
                ("serverName", Json::Str(r.server_name.clone())),
                ("toolName", Json::Str(r.tool_name.clone())),
                ("title", Json::Str(r.title.clone())),
                ("description", Json::Str(r.description.clone())),
                ("inputSchema", r.input_schema.clone()),
            ])
        }))
        .collect();
    let enabled = state.servers.iter().filter(|s| is_enabled(s)).count();
    let _ = routes;
    Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("servers", Json::Arr(servers_json)),
        ("tools", Json::Arr(tools_json)),
        ("total", Json::Num(state.order.len() as f64)),
        ("enabledServers", Json::Num(enabled as f64)),
        ("endpoint", Json::Str("/api/mcp/rpc".to_string())),
        ("protocolVersion", Json::Str(PROTOCOL_VERSION.to_string())),
        ("configFile", Json::Str(config_path().to_string_lossy().to_string())),
    ])
}

/// Hydrate config/routes from disk and push cached descriptors to ToolHost on startup.
pub fn startup_sync() {
    let descriptors = {
        let mut st = lock_state();
        ensure_loaded(&mut st);
        rebuild_routes(&mut st)
    };
    if !descriptors.is_empty() {
        tools::sync_mcp_tools(descriptors);
    }
}

pub fn list_http() -> Json {
    let body = {
        let mut st = lock_state();
        list_payload(&mut st)
    };
    // Hydrate cached MCP descriptors into ToolHost so sessions started before any manual refresh
    // still see previously discovered tools.
    sync_external_now();
    body
}

pub fn lookup_route(public_id: &str) -> Option<(String, String, String)> {
    let mut st = lock_state();
    ensure_loaded(&mut st);
    if st.routes.is_empty() {
        rebuild_routes(&mut st);
    }
    st.routes
        .get(public_id)
        .map(|r| (r.server_id.clone(), r.tool_name.clone(), r.title.clone()))
}

fn set_status(state: &mut McpState, sid: &str, connected: bool, error: String) {
    state.status.insert(
        sid.to_string(),
        ServerStatus {
            connected,
            last_error: error,
            last_checked_at: win::unix_ms_now() as f64,
        },
    );
}

fn refresh_one(state: &mut McpState, sid: &str) -> Result<usize, String> {
    let cfg = server_by_id(state, sid).cloned().ok_or_else(|| "MCP 服务不存在".to_string())?;
    state.conns.remove(sid);
    match spawn_initialized(&cfg) {
        Ok((conn, raw_tools)) => {
            let normalized: Vec<Json> = raw_tools
                .into_iter()
                .filter(|t| !t.str_field("name").trim().is_empty())
                .map(|t| {
                    let schema = t
                        .get("inputSchema")
                        .or_else(|| t.get("input_schema"))
                        .cloned()
                        .unwrap_or_else(|| Json::obj(vec![("type", Json::Str("object".to_string()))]));
                    Json::obj(vec![
                        ("name", Json::Str(t.str_field("name"))),
                        ("title", Json::Str(t.str_field("title"))),
                        ("description", Json::Str(t.str_field("description"))),
                        ("inputSchema", schema),
                    ])
                })
                .collect();
            let count = normalized.len();
            if let Some(server) = state.servers.iter_mut().find(|s| s.str_field("id") == sid) {
                if let Json::Obj(items) = server {
                    items.retain(|(k, _)| k != "cachedTools");
                    items.push(("cachedTools".to_string(), Json::Arr(normalized)));
                }
            }
            state.conns.insert(sid.to_string(), conn);
            set_status(state, sid, true, String::new());
            Ok(count)
        }
        Err(e) => {
            set_status(state, sid, false, e.clone());
            Err(e)
        }
    }
}

pub fn add_http(payload: &Json) -> Json {
    let mut cfg = match normalize_config(payload) {
        Ok(c) => c,
        Err(msg) => {
            return Json::obj(vec![
                ("ok", Json::Bool(false)),
                ("code", Json::Str("INVALID_ARGS".to_string())),
                ("error", Json::Str(msg)),
            ]);
        }
    };
    let result: Result<(String, Option<String>), String> = {
        let mut st = lock_state();
        ensure_loaded(&mut st);
        let id = cfg.str_field("id");
        // Generate a unique id when adding a new server with a colliding name.
        let existing_idx = st.servers.iter().position(|s| s.str_field("id") == id);
        let replace_existing = existing_idx.is_some() && (payload.get("replace").is_some() || payload.str_field("id").trim() == id);
        if existing_idx.is_some() && !replace_existing {
            Err(format!("已存在同名的 MCP 服务：{}", id))
        } else {
            if let Some(idx) = existing_idx {
                // Preserve discovered tools while editing connection fields.
                if payload.get("cachedTools").is_none() {
                    if let Some(old_tools) = st.servers[idx].get("cachedTools").cloned() {
                        if let Json::Obj(items) = &mut cfg {
                            items.retain(|(k, _)| k != "cachedTools");
                            items.push(("cachedTools".to_string(), old_tools));
                        }
                    }
                }
                st.servers[idx] = cfg;
            } else {
                st.servers.push(cfg);
            }
            st.conns.remove(&id);
            st.status.remove(&id);
            let _ = rebuild_routes(&mut st);
            let save_res = save_servers(&st);
            if let Err(e) = save_res {
                Err(e)
            } else {
                let mut warning: Option<String> = None;
                if is_enabled(&st.servers[existing_idx.unwrap_or(st.servers.len() - 1)]) {
                    if let Err(e) = refresh_one(&mut st, &id) {
                        warning = Some(e);
                    }
                    let _ = save_servers(&st);
                }
                let _ = rebuild_routes(&mut st);
                Ok((id, warning))
            }
        }
    };
    sync_external_now();
    match result {
        Ok((id, warning)) => {
            let mut st = lock_state();
            let mut body = list_payload(&mut st);
            if let Json::Obj(items) = &mut body {
                items.push(("serverId".to_string(), Json::Str(id)));
                if let Some(w) = warning {
                    items.push(("warning".to_string(), Json::Str(w)));
                }
            }
            body
        }
        Err(msg) => Json::obj(vec![
            ("ok", Json::Bool(false)),
            ("code", Json::Str("MCP_CONFIG_ERROR".to_string())),
            ("error", Json::Str(msg)),
        ]),
    }
}

pub fn remove_http(payload: &Json) -> Json {
    let id = {
        let a = payload.str_field("id").trim().to_string();
        if a.is_empty() { payload.str_field("serverId").trim().to_string() } else { a }
    };
    if id.is_empty() {
        return Json::obj(vec![
            ("ok", Json::Bool(false)),
            ("code", Json::Str("INVALID_ARGS".to_string())),
            ("error", Json::Str("缺少 MCP 服务 id".to_string())),
        ]);
    }
    let removed = {
        let mut st = lock_state();
        ensure_loaded(&mut st);
        let before = st.servers.len();
        st.servers.retain(|s| s.str_field("id") != id);
        let removed = st.servers.len() < before;
        st.conns.remove(&id);
        st.status.remove(&id);
        let _ = rebuild_routes(&mut st);
        let _ = save_servers(&st);
        removed
    };
    sync_external_now();
    let mut st = lock_state();
    let mut body = list_payload(&mut st);
    if let Json::Obj(items) = &mut body {
        items.push(("removed".to_string(), Json::Bool(removed)));
        items.push(("serverId".to_string(), Json::Str(id)));
    }
    body
}

pub fn refresh_http(payload: &Json) -> Json {
    let id = {
        let a = payload.str_field("id").trim().to_string();
        if a.is_empty() { payload.str_field("serverId").trim().to_string() } else { a }
    };
    let mut results: Vec<Json> = Vec::new();
    let mut first_error: Option<String> = None;
    {
        let mut st = lock_state();
        ensure_loaded(&mut st);
        let targets: Vec<String> = if id.is_empty() {
            st.servers.iter().map(|s| s.str_field("id")).collect()
        } else {
            vec![id.clone()]
        };
        if !id.is_empty() && server_by_id(&st, &id).is_none() {
            return Json::obj(vec![
                ("ok", Json::Bool(false)),
                ("code", Json::Str("MCP_NOT_FOUND".to_string())),
                ("error", Json::Str(format!("MCP 服务不存在：{}", id))),
            ]);
        }
        for sid in targets {
            let enabled = server_by_id(&st, &sid).map(is_enabled).unwrap_or(false);
            if !enabled {
                results.push(Json::obj(vec![
                    ("id", Json::Str(sid)),
                    ("ok", Json::Bool(false)),
                    ("error", Json::Str("服务已停用".to_string())),
                ]));
                continue;
            }
            match refresh_one(&mut st, &sid) {
                Ok(count) => results.push(Json::obj(vec![
                    ("id", Json::Str(sid)),
                    ("ok", Json::Bool(true)),
                    ("toolCount", Json::Num(count as f64)),
                ])),
                Err(e) => {
                    if first_error.is_none() {
                        first_error = Some(e.clone());
                    }
                    results.push(Json::obj(vec![
                        ("id", Json::Str(sid)),
                        ("ok", Json::Bool(false)),
                        ("error", Json::Str(e)),
                    ]));
                }
            }
        }
        let _ = save_servers(&st);
        let _ = rebuild_routes(&mut st);
    }
    sync_external_now();
    let mut st = lock_state();
    let mut body = list_payload(&mut st);
    if let Json::Obj(items) = &mut body {
        items.push(("results".to_string(), Json::Arr(results)));
        if let Some(e) = first_error {
            items.push(("warning".to_string(), Json::Str(e)));
        }
    }
    body
}

/// Execute a discovered MCP tool via JSON-RPC `tools/call`. Returns a ToolHost-style result object.
pub fn call_tool(public_id: &str, args: &Json) -> Result<Json, String> {
    let Some((sid, tool_name, title)) = lookup_route(public_id) else {
        return Err(format!("未找到 MCP 工具：{}", public_id));
    };
    let mut st = lock_state();
    let cfg = server_by_id(&st, &sid)
        .cloned()
        .ok_or_else(|| format!("MCP 服务不存在：{}", sid))?;
    if !is_enabled(&cfg) {
        return Err(format!("MCP 服务已停用：{}", cfg.str_field("name")));
    }
    let timeout = timeout_of(&cfg);
    if !st.conns.contains_key(&sid) {
        match spawn_initialized(&cfg) {
            Ok((conn, _)) => {
                st.conns.insert(sid.clone(), conn);
                set_status(&mut st, &sid, true, String::new());
            }
            Err(e) => {
                set_status(&mut st, &sid, false, e.clone());
                return Err(format!("连接 MCP 服务失败：{}", e));
            }
        }
    }
    let Some(mut conn) = st.conns.remove(&sid) else {
        return Err("无法建立 MCP 连接".to_string());
    };
    let params = Json::obj(vec![
        ("name", Json::Str(tool_name)),
        (
            "arguments",
            match args {
                Json::Obj(_) => args.clone(),
                _ => Json::obj(vec![]),
            },
        ),
    ]);
    let res = conn.request("tools/call", params, timeout);
    match res {
        Ok(value) => {
            st.conns.insert(sid.clone(), conn);
            set_status(&mut st, &sid, true, String::new());
            let is_error = value.bool_field("isError");
            let mut texts: Vec<String> = Vec::new();
            if let Some(arr) = value.get("content").and_then(|v| v.as_array()) {
                for item in arr {
                    let kind = item.str_field("type");
                    if kind == "text" {
                        let t = item.str_field("text");
                        if !t.is_empty() {
                            texts.push(t);
                        }
                    } else if kind == "resource" {
                        let uri = item.str_field("uri");
                        let text = item
                            .get("resource")
                            .map(|r| r.str_field("text"))
                            .unwrap_or_default();
                        texts.push(format!("[资源 {}]\n{}", uri, text));
                    } else if kind == "image" || kind == "audio" {
                        let mime = item.str_field("mimeType");
                        texts.push(format!("[{} 内容：{}，已省略二进制]", kind, mime));
                    } else {
                        texts.push(json::to_string(item));
                    }
                }
            }
            let mut text = texts.join("\n");
            if text.trim().is_empty() {
                if let Some(sc) = value.get("structuredContent") {
                    text = json::to_string(sc);
                }
            }
            let items: Vec<(&str, Json)> = vec![
                ("ok", Json::Bool(!is_error)),
                ("text", Json::Str(text.clone())),
                ("isError", Json::Bool(is_error)),
                (
                    "content",
                    value.get("content").cloned().unwrap_or(Json::Arr(vec![])),
                ),
                ("tool", Json::Str(public_id.to_string())),
                ("title", Json::Str(title.clone())),
            ];
            let mut items = items;
            if let Some(sc) = value.get("structuredContent") {
                items.push(("structuredContent", sc.clone()));
            }
            if is_error {
                items.push((
                    "error",
                    Json::Str(if text.is_empty() { "MCP 工具返回错误".to_string() } else { text }),
                ));
            }
            Ok(Json::obj(items))
        }
        Err(ConnFail::Rpc(msg)) => {
            st.conns.insert(sid.clone(), conn);
            Ok(Json::obj(vec![
                ("ok", Json::Bool(false)),
                ("text", Json::Str(msg.clone())),
                ("error", Json::Str(format!("MCP 工具返回错误：{}", msg))),
                ("isError", Json::Bool(true)),
                ("tool", Json::Str(public_id.to_string())),
                ("title", Json::Str(title)),
            ]))
        }
        Err(ConnFail::Transport(msg)) => {
            // Connection likely dead: drop (kills process) and mark disconnected.
            drop(conn);
            set_status(&mut st, &sid, false, msg.clone());
            Err(format!("MCP 调用失败：{}", msg))
        }
    }
}

pub fn call_http(payload: &Json) -> Json {
    let mut tool = payload.str_field("tool").trim().to_string();
    if tool.is_empty() {
        tool = payload.str_field("name").trim().to_string();
    }
    if tool.is_empty() {
        return Json::obj(vec![
            ("ok", Json::Bool(false)),
            ("code", Json::Str("INVALID_ARGS".to_string())),
            ("error", Json::Str("缺少 tool（mcp.<server>.<tool>）".to_string())),
        ]);
    }
    let args = payload.get("args").cloned().unwrap_or_else(|| Json::obj(vec![]));
    let mode = {
        let m = payload.str_field("mode").trim().to_string();
        if m.is_empty() { "readOnly".to_string() } else { m }
    };
    let req = Json::obj(vec![
        ("tool", Json::Str(tool)),
        ("args", args),
        ("mode", Json::Str(mode)),
        ("workspaceRoot", Json::Str(payload.str_field("workspaceRoot"))),
        ("sessionId", Json::Str(payload.str_field("sessionId"))),
        ("reviewed", Json::Bool(payload.bool_field("reviewed"))),
        ("approvalMode", Json::Str(payload.str_field("approvalMode"))),
    ]);
    let (_, env) = tools::execute_http(&req);
    env
}

/// Local MCP JSON-RPC 2.0 server surface. Request shape matches MCP over HTTP JSON-RPC.
pub fn rpc_http(payload: &Json) -> Json {
    let method = payload.str_field("method").trim().to_string();
    let id = payload.get("id").cloned().unwrap_or(Json::Null);
    let has_id = !matches!(id, Json::Null) && payload.get("id").is_some();
    let params = payload.get("params").cloned().unwrap_or_else(|| Json::obj(vec![]));

    let respond = |result: Json| -> Json {
        if !has_id {
            return Json::obj(vec![("ok", Json::Bool(true))]);
        }
        Json::obj(vec![
            ("jsonrpc", Json::Str("2.0".to_string())),
            ("id", id.clone()),
            ("result", result),
        ])
    };
    let respond_err = |code: i64, message: &str| -> Json {
        if !has_id {
            return Json::obj(vec![("ok", Json::Bool(false)), ("error", Json::Str(message.to_string()))]);
        }
        Json::obj(vec![
            ("jsonrpc", Json::Str("2.0".to_string())),
            ("id", id.clone()),
            (
                "error",
                Json::obj(vec![
                    ("code", Json::Num(code as f64)),
                    ("message", Json::Str(message.to_string())),
                ]),
            ),
        ])
    };

    match method.as_str() {
        "" => Json::obj(vec![
            ("ok", Json::Bool(true)),
            ("server", Json::Str("boundlss".to_string())),
            ("version", Json::Str(APP_VERSION.to_string())),
            ("protocolVersion", Json::Str(PROTOCOL_VERSION.to_string())),
            ("methods", Json::Arr(vec![
                Json::Str("initialize".to_string()),
                Json::Str("notifications/initialized".to_string()),
                Json::Str("ping".to_string()),
                Json::Str("tools/list".to_string()),
                Json::Str("tools/call".to_string()),
            ])),
            ("endpoint", Json::Str("/api/mcp/rpc".to_string())),
        ]),
        "initialize" => {
            let client_version = params.str_field("protocolVersion");
            let version = if client_version.is_empty() { PROTOCOL_VERSION.to_string() } else { client_version };
            respond(Json::obj(vec![
                ("protocolVersion", Json::Str(version)),
                (
                    "capabilities",
                    Json::obj(vec![(
                        "tools",
                        Json::obj(vec![("listChanged", Json::Bool(false))]),
                    )]),
                ),
                (
                    "serverInfo",
                    Json::obj(vec![
                        ("name", Json::Str("boundlss".to_string())),
                        ("version", Json::Str(APP_VERSION.to_string())),
                    ]),
                ),
                (
                    "instructions",
                    Json::Str("boundlss 本地桌面智能工作台工具桥。所有调用都经过权限判定、自动审查与审计；可在 params._meta.mode 指定权限档位。".to_string()),
                ),
            ]))
        }
        "notifications/initialized" | "notifications/cancelled" => {
            Json::obj(vec![("ok", Json::Bool(true))])
        }
        "ping" => respond(Json::obj(vec![])),
        "tools/list" => {
            let catalog = tools::catalog();
            let mut out: Vec<Json> = Vec::new();
            if let Some(arr) = catalog.get("tools").and_then(|v| v.as_array()) {
                for t in arr {
                    let id = t.str_field("id");
                    if id.is_empty() || id.starts_with("mcp.") && false {
                        continue;
                    }
                    let desc = {
                        let d = t.str_field("description");
                        if d.trim().is_empty() { t.str_field("title") } else { d }
                    };
                    out.push(Json::obj(vec![
                        ("name", Json::Str(id)),
                        ("title", Json::Str(t.str_field("title"))),
                        ("description", Json::Str(desc)),
                        (
                            "inputSchema",
                            t.get("inputSchema")
                                .cloned()
                                .unwrap_or_else(|| Json::obj(vec![("type", Json::Str("object".to_string()))])),
                        ),
                    ]));
                }
            }
            if out.len() > 300 {
                out.truncate(300);
            }
            respond(Json::obj(vec![("tools", Json::Arr(out))]))
        }
        "tools/call" => {
            let name = params.str_field("name").trim().to_string();
            if name.is_empty() {
                return respond_err(-32602, "缺少 tools/call.params.name");
            }
            let args = params.get("arguments").cloned().unwrap_or_else(|| Json::obj(vec![]));
            let meta = params.get("_meta").cloned().unwrap_or_else(|| Json::obj(vec![]));
            let mode = {
                let mut m = meta.str_field("mode");
                if m.trim().is_empty() {
                    m = payload.str_field("mode");
                }
                if m.trim().is_empty() { "readOnly".to_string() } else { m }
            };
            let workspace = {
                let mut w = meta.str_field("workspaceRoot");
                if w.trim().is_empty() {
                    w = payload.str_field("workspaceRoot");
                }
                w
            };
            let req = Json::obj(vec![
                ("tool", Json::Str(name.clone())),
                ("args", args),
                ("mode", Json::Str(mode)),
                ("workspaceRoot", Json::Str(workspace)),
                ("sessionId", Json::Str("mcp-rpc".to_string())),
                ("reviewed", Json::Bool(meta.bool_field("reviewed"))),
            ]);
            let (_, env) = tools::execute_http(&req);
            let ok = env.bool_field("ok");
            let text = if ok {
                mcp_result_text(&env)
            } else {
                let e = env.str_field("error");
                if e.is_empty() { "工具执行失败".to_string() } else { e }
            };
            respond(Json::obj(vec![
                (
                    "content",
                    Json::Arr(vec![Json::obj(vec![
                        ("type", Json::Str("text".to_string())),
                        ("text", Json::Str(text)),
                    ])]),
                ),
                ("isError", Json::Bool(!ok)),
                ("structuredContent", env),
            ]))
        }
        other => respond_err(-32601, &format!("不支持的 MCP 方法：{}", other)),
    }
}

fn mcp_result_text(env: &Json) -> String {
    let res = env.get("result").cloned().unwrap_or(Json::Null);
    if let Some(Json::Str(s)) = res.get("text") {
        if !s.trim().is_empty() {
            return s.clone();
        }
    }
    if let Some(Json::Str(t)) = res.get("stdout") {
        if !t.trim().is_empty() {
            return t.clone();
        }
    }
    let summary = env.str_field("error");
    if !summary.is_empty() {
        return summary;
    }
    if matches!(res, Json::Null) {
        return "执行成功".to_string();
    }
    json::to_string(&res)
}