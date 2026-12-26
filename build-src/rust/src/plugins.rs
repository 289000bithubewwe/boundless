//! Plugin subsystem: plugin storage, DSH package scanning/importing, compatibility
//! checks, sandboxed plugin filesystem, and static module serving.
//!
//! Plugins live under `%LOCALAPPDATA%\boundlss\plugins\<id>\` (override with
//! `BOUNDLSS_PLUGIN_DATA_DIR` for tests). Plugin browser APIs are shimmed in the
//! WebView runtime; Node file access from plugins is confined to a per-user
//! sandbox directory under `%LOCALAPPDATA%\boundlss\plugin-sandbox\home`.

use crate::json::{self, Json};
use crate::win;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_PLUGIN_FILES: usize = 2400;
const MAX_PLUGIN_BYTES: u64 = 80 * 1024 * 1024;
const MAX_STATIC_BYTES: u64 = 8 * 1024 * 1024;
const MAX_SANDBOX_IO_BYTES: usize = 8 * 1024 * 1024;
const MAX_SCAN_FILES: usize = 60;

pub fn data_base() -> PathBuf {
    if let Ok(v) = std::env::var("BOUNDLSS_PLUGIN_DATA_DIR") {
        let t = v.trim();
        if !t.is_empty() {
            return PathBuf::from(t);
        }
    }
    let local = win::known_folder(win::CSIDL_LOCAL_APPDATA);
    if !local.is_empty() {
        PathBuf::from(local).join("boundlss")
    } else {
        std::env::temp_dir().join("boundlss")
    }
}

pub fn plugins_dir() -> PathBuf {
    data_base().join("plugins")
}

fn sandbox_root() -> PathBuf {
    data_base().join("plugin-sandbox")
}

fn sandbox_home() -> PathBuf {
    sandbox_root().join("home")
}

fn ensure_dirs() -> Result<(), String> {
    fs::create_dir_all(plugins_dir()).map_err(|e| format!("无法创建插件目录：{}", e))?;
    fs::create_dir_all(sandbox_home()).map_err(|e| format!("无法创建插件沙箱目录：{}", e))?;
    fs::create_dir_all(sandbox_root().join("tmp")).map_err(|e| format!("无法创建插件临时目录：{}", e))?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Small JSON helpers
// ---------------------------------------------------------------------------

fn jstr(s: impl Into<String>) -> Json {
    Json::Str(s.into())
}

fn jstr_opt(s: &str) -> Json {
    if s.is_empty() {
        Json::Null
    } else {
        Json::Str(s.to_string())
    }
}

fn opt_str(v: Option<&Json>) -> String {
    match v {
        Some(Json::Str(s)) => s.trim().to_string(),
        Some(Json::Num(n)) if n.is_finite() => {
            if n.fract() == 0.0 && n.abs() < 9.0e15 {
                format!("{}", *n as i64)
            } else {
                format!("{}", n)
            }
        }
        _ => String::new(),
    }
}

fn field_str(v: &Json, key: &str) -> String {
    opt_str(v.get(key))
}

fn nested_field_str(v: &Json, a: &str, b: &str) -> String {
    match v.get(a) {
        Some(inner) => field_str(inner, b),
        None => String::new(),
    }
}

fn obj_items(v: &Json) -> Vec<(String, Json)> {
    match v {
        Json::Obj(items) => items.clone(),
        _ => Vec::new(),
    }
}

// ---------------------------------------------------------------------------
// Plugin identity / manifest
// ---------------------------------------------------------------------------

fn valid_id(id: &str) -> bool {
    if id.is_empty() || id.len() > 80 || id.starts_with('.') {
        return false;
    }
    id.chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

fn sanitize_id(raw: &str) -> String {
    let mut out = String::new();
    for c in raw.trim().chars() {
        if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
            out.push(c);
        } else if c == '/' || c == '@' || c == ' ' || c == '\\' {
            if !out.ends_with('-') {
                out.push('-');
            }
        }
    }
    let trimmed = out.trim_matches(|c| c == '-' || c == '.').to_string();
    if trimmed.is_empty() {
        "plugin".to_string()
    } else if trimmed.len() > 72 {
        trimmed[..72].to_string()
    } else {
        trimmed
    }
}

fn read_json_file(path: &Path) -> Option<Json> {
    let text = fs::read_to_string(path).ok()?;
    json::parse(&text).ok()
}

#[derive(Clone)]
struct Manifest {
    id: String,
    name: String,
    vendor_name: String,
    version: String,
    description: String,
    icon: String,
    entry: String,
    kind: String,
    has_config: bool,
}

fn manifest_for_dir(dir: &Path, id_override: Option<&str>) -> Option<(Manifest, Json)> {
    let pkg = read_json_file(&dir.join("package.json"));
    let pjson = read_json_file(&dir.join("plugin.json"));
    if pkg.is_none() && pjson.is_none() {
        return None;
    }
    let pkg = pkg.unwrap_or(Json::Obj(Vec::new()));
    let pj = pjson.unwrap_or(Json::Obj(Vec::new()));

    let pkg_name = field_str(&pkg, "name");
    let folder_name = dir
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let raw_id = id_override
        .map(|s| s.to_string())
        .unwrap_or_else(|| sanitize_id(&pkg_name));
    let id = if id_override.is_some() {
        raw_id
    } else if valid_id(&folder_name) && !dir.join("plugin.json").exists() && pkg_name.is_empty() {
        folder_name
    } else if !pkg_name.is_empty() && !pkg_name.starts_with('@') {
        sanitize_id(&pkg_name)
    } else if valid_id(&folder_name) {
        folder_name
    } else {
        sanitize_id(&pkg_name)
    };
    let id = if valid_id(&id) { id } else { sanitize_id(&id) };

    let vendor_name = {
        let a = field_str(&pj, "name");
        if !a.is_empty() {
            a
        } else if !pkg_name.is_empty() {
            pkg_name.clone()
        } else {
            id.clone()
        }
    };
    let name = {
        let a = field_str(&pj, "title");
        if !a.is_empty() {
            a
        } else {
            let b = nested_field_str(&pkg, "boundlss", "title");
            if !b.is_empty() {
                b
            } else {
                let c = field_str(&pkg, "displayName");
                if !c.is_empty() {
                    c
                } else {
                    vendor_name.clone()
                }
            }
        }
    };
    let version = {
        let a = field_str(&pj, "version");
        if !a.is_empty() {
            a
        } else {
            let b = field_str(&pkg, "version");
            if !b.is_empty() {
                b
            } else {
                "0.0.0".to_string()
            }
        }
    };
    let description = {
        let a = field_str(&pj, "description");
        if !a.is_empty() {
            a
        } else {
            field_str(&pkg, "description")
        }
    };
    let icon = {
        let a = field_str(&pj, "icon");
        if !a.is_empty() {
            a
        } else {
            field_str(&pkg, "icon")
        }
    };
    let mut entry = {
        let a = field_str(&pj, "entry");
        if !a.is_empty() {
            a
        } else {
            let b = nested_field_str(&pkg, "boundlss", "entry");
            if !b.is_empty() {
                b
            } else {
                let c = field_str(&pkg, "main");
                if !c.is_empty() {
                    c
                } else {
                    entry_from_exports(&pkg).unwrap_or_else(|| "index.js".to_string())
                }
            }
        }
    };
    entry = entry.trim().trim_start_matches("./").replace('\\', "/");
    if entry.is_empty() || entry.contains("..") {
        entry = "index.js".to_string();
    }
    let is_dsh = pkg.get("dsh").is_some()
        || vendor_name.starts_with("dsh-")
        || pkg
            .get("peerDependencies")
            .and_then(|v| v.get("@deepseek-ai/dsh-tools"))
            .is_some()
        || pkg
            .get("dependencies")
            .and_then(|v| v.get("@deepseek-ai/dsh-tools"))
            .is_some()
        || pkg.get("cordis").is_some();
    let kind = if pj.get("boundlss").is_some() || (pjson_present(&dir) && !is_dsh) {
        "native".to_string()
    } else if is_dsh {
        "dsh".to_string()
    } else {
        "native".to_string()
    };
    let has_config = pj.get("config").is_some() || pkg.get("boundlss").and_then(|b| b.get("config")).is_some();
    let m = Manifest {
        id,
        name,
        vendor_name,
        version,
        description,
        icon,
        entry,
        kind,
        has_config,
    };
    let raw = Json::Obj(vec![
        ("package".to_string(), pkg),
        ("plugin".to_string(), pj),
    ]);
    Some((m, raw))
}

fn pjson_present(dir: &Path) -> bool {
    dir.join("plugin.json").exists()
}

fn entry_from_exports(pkg: &Json) -> Option<String> {
    let exports = pkg.get("exports")?;
    match exports {
        Json::Str(s) => Some(s.clone()),
        Json::Obj(_) => {
            let root = exports.get(".").unwrap_or(exports);
            match root {
                Json::Str(s) => Some(s.clone()),
                _ => {
                    for key in ["import", "default", "node", "browser"] {
                        let v = opt_str(root.get(key));
                        if !v.is_empty() {
                            return Some(v);
                        }
                    }
                    None
                }
            }
        }
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Compatibility scanning
// ---------------------------------------------------------------------------

#[derive(Default)]
struct Compat {
    ok: bool,
    entry_exists: bool,
    shimmed: Vec<String>,
    unsupported: Vec<(String, String)>,
}

fn supported_specifier(spec: &str) -> bool {
    matches!(
        spec,
        "@deepseek-ai/dsh-tools"
            | "@deepseek-ai/schemastery"
            | "node:fs"
            | "node:path"
            | "node:os"
            | "node:crypto"
            | "node:url"
            | "node:perf_hooks"
            | "fs"
            | "path"
            | "os"
            | "crypto"
            | "url"
            | "perf_hooks"
    )
}

fn normalize_shim_name(spec: &str) -> String {
    let s = spec.strip_prefix("node:").unwrap_or(spec);
    format!("node:{}", s)
}

fn is_relative_spec(spec: &str) -> bool {
    spec.starts_with("./") || spec.starts_with("../") || spec == "." || spec == ".."
}

fn extract_specifiers(src: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw_line in src.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with("//") || line.starts_with('*') || line.starts_with("/*") {
            continue;
        }
        // `... from 'spec'` / `... from "spec"`
        if let Some(pos) = line.find("from") {
            let after = line[pos + 4..].trim_start();
            if after.starts_with('\'') || after.starts_with('"') {
                if let Some(s) = read_quoted(after) {
                    out.push(s);
                    continue;
                }
            }
        }
        // side-effect import 'spec'
        if line.starts_with("import ") && !line.contains(" from") {
            let after = line[6..].trim_start();
            if after.starts_with('\'') || after.starts_with('"') {
                if let Some(s) = read_quoted(after) {
                    out.push(s);
                }
            }
        }
        // dynamic import("spec") / require("spec")
        for marker in ["import(", "require("] {
            let mut search = line;
            while let Some(idx) = search.find(marker) {
                let after = search[idx + marker.len()..].trim_start();
                if after.starts_with('\'') || after.starts_with('"') {
                    if let Some(s) = read_quoted(after) {
                        out.push(s);
                    }
                }
                search = &search[idx + marker.len()..];
            }
        }
    }
    out
}

fn read_quoted(s: &str) -> Option<String> {
    let mut chars = s.chars();
    let quote = chars.next()?;
    if quote != '\'' && quote != '"' {
        return None;
    }
    let mut out = String::new();
    for c in chars {
        if c == quote {
            return Some(out);
        }
        if c == '\n' || c == '\r' {
            return None;
        }
        out.push(c);
    }
    None
}

fn resolve_relative(base_dir: &Path, spec: &str) -> Option<PathBuf> {
    let joined = base_dir.join(spec);
    let candidates = [
        joined.clone(),
        PathBuf::from(format!("{}.js", joined.display())),
        PathBuf::from(format!("{}.mjs", joined.display())),
        joined.join("index.js"),
        joined.join("index.mjs"),
    ];
    for c in candidates {
        if c.is_file() {
            return Some(c);
        }
    }
    None
}

fn scan_compat(dir: &Path, m: &Manifest) -> Compat {
    let mut compat = Compat {
        ok: true,
        entry_exists: false,
        shimmed: Vec::new(),
        unsupported: Vec::new(),
    };
    let entry_path = dir.join(&m.entry);
    if !entry_path.is_file() {
        compat.ok = false;
        compat.unsupported.push((
            m.entry.clone(),
            "入口文件不存在（请检查 package.json 的 main / exports 或 plugin.json 的 entry）".to_string(),
        ));
        return compat;
    }
    compat.entry_exists = true;
    let canonical_dir = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let mut queue: VecDeque<PathBuf> = VecDeque::new();
    let mut seen: BTreeSet<PathBuf> = BTreeSet::new();
    queue.push_back(fs::canonicalize(&entry_path).unwrap_or(entry_path));
    let mut shimmed: BTreeSet<String> = BTreeSet::new();
    let mut unsupported: BTreeMap<String, String> = BTreeMap::new();
    let mut scanned = 0usize;
    while let Some(file) = queue.pop_front() {
        if scanned >= MAX_SCAN_FILES {
            unsupported
                .entry("扫描限制".to_string())
                .or_insert_with(|| format!("依赖文件超过 {} 个，已停止扫描", MAX_SCAN_FILES));
            break;
        }
        if !seen.insert(file.clone()) {
            continue;
        }
        scanned += 1;
        let src = match fs::read_to_string(&file) {
            Ok(s) => s,
            Err(_) => {
                unsupported
                    .entry("读取失败".to_string())
                    .or_insert_with(|| format!("无法读取 {}", file.display()));
                continue;
            }
        };
        if src.len() > 2 * 1024 * 1024 {
            unsupported
                .entry("文件过大".to_string())
                .or_insert_with(|| format!("{} 超过 2MB", file.display()));
            continue;
        }
        if file.extension().map(|e| e.eq_ignore_ascii_case("cjs")).unwrap_or(false)
            || src.contains("module.exports")
            || src.contains("exports.default")
            || src.contains("exports.")
        {
            unsupported
                .entry("CommonJS".to_string())
                .or_insert_with(|| "CommonJS 模块（require / module.exports）暂不支持，请使用 ESM".to_string());
        }
        let base_dir = file.parent().unwrap_or(dir);
        for spec in extract_specifiers(&src) {
            if is_relative_spec(&spec) {
                match resolve_relative(base_dir, &spec) {
                    Some(target) => {
                        if target.starts_with(&canonical_dir) {
                            queue.push_back(fs::canonicalize(&target).unwrap_or(target));
                        } else {
                            unsupported
                                .entry(spec.clone())
                                .or_insert_with(|| "相对导入超出插件目录".to_string());
                        }
                    }
                    None => {
                        unsupported
                            .entry(spec.clone())
                            .or_insert_with(|| "相对模块不存在".to_string());
                    }
                }
            } else if supported_specifier(&spec) {
                shimmed.insert(normalize_shim_name(&spec));
            } else {
                unsupported.entry(spec.clone()).or_insert_with(|| {
                    format!("运行时未提供模块 {}（Node 专属模块暂不支持）", spec)
                });
            }
        }
    }
    compat.shimmed = shimmed.into_iter().collect();
    compat.unsupported = unsupported.into_iter().collect();
    compat.ok = compat.unsupported.is_empty();
    compat
}

fn stat_mtime_ms(path: &Path) -> i64 {
    fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or_else(|| {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0)
        })
}

fn plugin_json(id: &str, m: &Manifest, dir: &Path, compat: &Compat) -> Json {
    let icon = {
        let raw = m.icon.trim().trim_start_matches("./").replace('\\', "/");
        if !raw.is_empty()
            && !raw.contains("..")
            && dir.join(&raw).is_file()
        {
            raw
        } else {
            String::new()
        }
    };
    let unsupported_json: Vec<Json> = compat
        .unsupported
        .iter()
        .map(|(spec, reason)| {
            Json::obj(vec![
                ("specifier", jstr(spec.clone())),
                ("reason", jstr(reason.clone())),
            ])
        })
        .collect();
    let shimmed_json: Vec<Json> = compat.shimmed.iter().map(|s| jstr(s.clone())).collect();
    Json::obj(vec![
        ("id", jstr(id.to_string())),
        ("name", jstr(m.name.clone())),
        ("packageName", jstr(m.vendor_name.clone())),
        ("version", jstr(m.version.clone())),
        ("description", jstr(m.description.clone())),
        ("icon", jstr_opt(&icon)),
        ("entry", jstr(m.entry.clone())),
        ("kind", jstr(m.kind.clone())),
        ("updatedAt", Json::Num(stat_mtime_ms(dir) as f64)),
        ("hasConfig", Json::Bool(m.has_config)),
        (
            "compat",
            Json::obj(vec![
                ("ok", Json::Bool(compat.ok)),
                ("shimmed", Json::Arr(shimmed_json)),
                ("unsupported", Json::Arr(unsupported_json)),
            ]),
        ),
    ])
}

fn inspect_plugin_dir(dir: &Path, id_override: Option<&str>) -> Option<(String, Json)> {
    let (m, _raw) = manifest_for_dir(dir, id_override)?;
    let compat = scan_compat(dir, &m);
    let value = plugin_json(&m.id, &m, dir, &compat);
    Some((m.id, value))
}

// ---------------------------------------------------------------------------
// API handlers
// ---------------------------------------------------------------------------

pub fn handle_api(path: &str, payload: &Json) -> Result<Json, String> {
    ensure_dirs()?;
    match path {
        "/api/plugins/list" => list_plugins(),
        "/api/plugins/install" => install_plugin(payload),
        "/api/plugins/install-example" => install_example(),
        "/api/plugins/remove" => remove_plugin(payload),
        "/api/plugins/scan-dsh" => scan_dsh(payload),
        "/api/plugins/sandbox/fs" => sandbox_fs(payload),
        _ => Err("插件接口不存在".to_string()),
    }
}

fn err_obj(msg: &str) -> Json {
    Json::obj(vec![
        ("ok", Json::Bool(false)),
        ("error", jstr(if msg.is_empty() { "插件操作失败" } else { msg })),
    ])
}

fn list_plugins() -> Result<Json, String> {
    let dir = plugins_dir();
    let mut items: Vec<Json> = Vec::new();
    if let Ok(rd) = fs::read_dir(&dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if !p.is_dir() {
                continue;
            }
            let fname = entry.file_name().to_string_lossy().to_string();
            if fname.starts_with('.') || fname.starts_with("_tmp_") {
                continue;
            }
            if !valid_id(&fname) {
                continue;
            }
            if let Some((_id, value)) = inspect_plugin_dir(&p, Some(&fname)) {
                items.push(value);
            }
        }
    }
    items.sort_by(|a, b| {
        let an = a.str_field("name").to_lowercase();
        let bn = b.str_field("name").to_lowercase();
        an.cmp(&bn)
    });
    Ok(Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("dir", jstr(dir.to_string_lossy().to_string())),
        ("sandboxHome", jstr(sandbox_home().to_string_lossy().to_string())),
        ("sandboxRoot", jstr(sandbox_root().to_string_lossy().to_string())),
        ("plugins", Json::Arr(items)),
    ]))
}

fn expand_source_path(raw: &str) -> PathBuf {
    let t = raw.trim().trim_matches('"').to_string();
    if t.is_empty() {
        return PathBuf::new();
    }
    if let Some(rest) = t.strip_prefix("~/").or_else(|| t.strip_prefix("~\\")) {
        let home = win::known_folder(win::CSIDL_PROFILE);
        if !home.is_empty() {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(t.replace('/', "\\"))
}

fn install_plugin(payload: &Json) -> Result<Json, String> {
    let source_raw = field_str(payload, "source");
    if source_raw.is_empty() {
        return Err("请选择要植入的插件文件夹".to_string());
    }
    let source = expand_source_path(&source_raw);
    if !source.is_dir() {
        return Err(format!("插件文件夹不存在：{}", source_raw));
    }
    let source_canon = fs::canonicalize(&source).map_err(|e| format!("无法访问插件文件夹：{}", e))?;
    let root = plugins_dir();
    let root_canon = fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
    if source_canon == root_canon || source_canon.starts_with(&root_canon) {
        return Err("不能从插件目录内部导入插件".to_string());
    }
    let (manifest, _raw) = manifest_for_dir(&source_canon, None)
        .ok_or_else(|| "该文件夹不是有效插件：缺少 package.json 或 plugin.json".to_string())?;
    let id = manifest.id.clone();
    if !valid_id(&id) {
        return Err(format!("插件标识不合法：{}", id));
    }
    let target = root.join(&id);
    let replace = payload.bool_field("replace");
    if target.exists() && !replace {
        return Err(format!("插件「{}」已存在，请先移除或选择覆盖", id));
    }
    let tmp_name = format!("_tmp_{}_{}", id, std::process::id());
    let tmp = root.join(&tmp_name);
    if tmp.exists() {
        let _ = fs::remove_dir_all(&tmp);
    }
    if let Err(e) = copy_plugin_tree(&source_canon, &tmp) {
        let _ = fs::remove_dir_all(&tmp);
        return Err(format!("复制插件失败：{}", e));
    }
    if target.exists() {
        fs::remove_dir_all(&target).map_err(|e| {
            let _ = fs::remove_dir_all(&tmp);
            format!("无法替换已存在的插件：{}", e)
        })?;
    }
    if let Err(e) = fs::rename(&tmp, &target) {
        let _ = fs::remove_dir_all(&tmp);
        return Err(format!("写入插件目录失败：{}", e));
    }
    let (_, mut value) = inspect_plugin_dir(&target, Some(&id))
        .ok_or_else(|| "安装后的插件清单无法读取".to_string())?;
    if let Json::Obj(items) = &mut value {
        items.push(("ok".to_string(), Json::Bool(true)));
        items.push(("installed".to_string(), Json::Bool(true)));
    }
    Ok(value)
}

fn copy_plugin_tree(src: &Path, dst: &Path) -> Result<(), String> {
    struct Ctx {
        files: usize,
        bytes: u64,
    }
    fn copy_dir(src: &Path, dst: &Path, depth: usize, ctx: &mut Ctx) -> Result<(), String> {
        if depth > 16 {
            return Err("目录层级过深".to_string());
        }
        fs::create_dir_all(dst).map_err(|e| e.to_string())?;
        let rd = fs::read_dir(src).map_err(|e| e.to_string())?;
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if matches!(
                name.as_str(),
                ".git" | ".github" | "node_modules" | ".DS_Store" | "__pycache__" | ".idea" | ".vscode"
            ) {
                continue;
            }
            let meta = match fs::symlink_metadata(entry.path()) {
                Ok(m) => m,
                Err(_) => continue,
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                copy_dir(&entry.path(), &dst.join(&name), depth + 1, ctx)?;
            } else if meta.is_file() {
                ctx.files += 1;
                ctx.bytes += meta.len();
                if ctx.files > MAX_PLUGIN_FILES {
                    return Err(format!("插件文件数量超过上限（{} 个）", MAX_PLUGIN_FILES));
                }
                if ctx.bytes > MAX_PLUGIN_BYTES {
                    return Err("插件体积超过上限（80MB）".to_string());
                }
                fs::copy(entry.path(), dst.join(&name)).map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }
    let mut ctx = Ctx { files: 0, bytes: 0 };
    copy_dir(src, dst, 0, &mut ctx)
}

fn remove_plugin(payload: &Json) -> Result<Json, String> {
    let id = field_str(payload, "id");
    if !valid_id(&id) {
        return Err("插件标识不合法".to_string());
    }
    let target = plugins_dir().join(&id);
    if !target.is_dir() {
        return Err(format!("插件不存在：{}", id));
    }
    fs::remove_dir_all(&target).map_err(|e| format!("移除插件失败：{}", e))?;
    Ok(Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("id", jstr(id)),
    ]))
}

fn has_dsh_marker(dir: &Path) -> bool {
    if dir.join("cordis.patch.yml").is_file() || dir.join("dsh.yml").is_file() {
        return true;
    }
    let Some(pkg) = read_json_file(&dir.join("package.json")) else {
        return false;
    };
    let marker = |key: &str| match pkg.get(key) {
        Some(Json::Null) | None => false,
        Some(Json::Bool(b)) => *b,
        Some(Json::Str(s)) => !s.trim().is_empty(),
        _ => true,
    };
    if marker("dsh") || marker("cordis") {
        return true;
    }
    pkg.get("engines")
        .map(|e| e.get("dsh").is_some())
        .unwrap_or(false)
}

fn scan_dsh(_payload: &Json) -> Result<Json, String> {
    let home = win::known_folder(win::CSIDL_PROFILE);
    let dsh_root = if let Ok(v) = std::env::var("BOUNDLSS_DSH_HOME") {
        if !v.trim().is_empty() {
            PathBuf::from(v.trim())
        } else {
            PathBuf::from(&home).join(".dsh")
        }
    } else {
        PathBuf::from(&home).join(".dsh")
    };
    let installed_root = plugins_dir();
    let installed_canon = fs::canonicalize(&installed_root).unwrap_or(installed_root.clone());
    let mut candidates: Vec<Json> = Vec::new();
    let mut seen: BTreeSet<PathBuf> = BTreeSet::new();

    let add_candidate = |dir: &Path, require_dsh: bool, candidates: &mut Vec<Json>, seen: &mut BTreeSet<PathBuf>| {
        if !dir.is_dir() {
            return;
        }
        if !(dir.join("package.json").is_file() || dir.join("plugin.json").is_file()) {
            return;
        }
        if require_dsh && !has_dsh_marker(dir) {
            return;
        }
        let canon = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
        if canon.starts_with(&installed_canon) || !seen.insert(canon) {
            return;
        }
        if let Some((id, mut value)) = inspect_plugin_dir(dir, None) {
            let installed = installed_root.join(&id).is_dir();
            if let Json::Obj(items) = &mut value {
                items.push(("sourcePath".to_string(), jstr(dir.to_string_lossy().to_string())));
                items.push(("installed".to_string(), Json::Bool(installed)));
            }
            candidates.push(value);
        }
    };

    let dsh_exists = dsh_root.is_dir();
    if dsh_exists {
        // 1) personal plugins directory: ~/.dsh/plugins/<name>
        let plugins = dsh_root.join("plugins");
        if let Ok(rd) = fs::read_dir(&plugins) {
            for entry in rd.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with('.') {
                    continue;
                }
                add_candidate(&entry.path(), false, &mut candidates, &mut seen);
            }
        }
        // 2) profile node_modules: ~/.dsh/profiles/*/node_modules/<name> (+ @scope/name)
        let profiles = dsh_root.join("profiles");
        if let Ok(rd) = fs::read_dir(&profiles) {
            for prof in rd.flatten() {
                let nm = prof.path().join("node_modules");
                if !nm.is_dir() {
                    continue;
                }
                if let Ok(rd2) = fs::read_dir(&nm) {
                    for entry in rd2.flatten() {
                        let name = entry.file_name().to_string_lossy().to_string();
                        if name.starts_with('.') || name == "@deepseek-ai" {
                            continue;
                        }
                        if name.starts_with('@') {
                            if let Ok(rd3) = fs::read_dir(entry.path()) {
                                for sub in rd3.flatten() {
                                    add_candidate(&sub.path(), true, &mut candidates, &mut seen);
                                }
                            }
                        } else if !name.starts_with("boundlss") {
                            add_candidate(&entry.path(), true, &mut candidates, &mut seen);
                        }
                    }
                }
            }
        }
    }
    candidates.sort_by(|a, b| a.str_field("id").cmp(&b.str_field("id")));
    if candidates.len() > 60 {
        candidates.truncate(60);
    }
    Ok(Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("root", jstr(dsh_root.to_string_lossy().to_string())),
        ("exists", Json::Bool(dsh_exists)),
        ("candidates", Json::Arr(candidates)),
    ]))
}

const EXAMPLE_ID: &str = "boundlss-text-kit";
const EXAMPLE_PACKAGE: &str = r##"{
  "name": "boundlss-text-kit",
  "version": "1.1.0",
  "description": "boundlss 示例插件：文本统计与时间戳转换，演示 DSH 兼容工具、配置与提示词扩展。",
  "private": true,
  "type": "module",
  "main": "./index.js",
  "icon": "icon.svg",
  "exports": {
    ".": "./index.js",
    "./package.json": "./package.json"
  },
  "dsh": {
    "bundle": {
      "patch": "cordis.patch.yml"
    }
  },
  "boundlss": {
    "example": true,
    "title": "文本工具箱"
  }
}
"##;
const EXAMPLE_INDEX: &str = r##"import { defineTool } from "@deepseek-ai/dsh-tools";
import z from "@deepseek-ai/schemastery";

export const name = "boundlss-text-kit";

export const Config = z.object({
  maxPreview: z.number().default(180).description("文本预览最多显示的字符数"),
  addPrompt: z.boolean().default(true).description("是否向系统提示词加入插件说明"),
});

export function apply(ctx, config) {
  const cfg = config || {};
  const maxPreview = Number(cfg.maxPreview) > 20 ? Number(cfg.maxPreview) : 180;

  ctx.tools.register(defineTool({
    name: "text_inspect",
    description: "统计一段文本的字符数、行数、英文词与中文字符数，可选择附带前若干字符的预览。",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "要统计的文本内容" },
        preview: { type: "boolean", description: "是否附带文本预览" }
      },
      required: ["text"],
      additionalProperties: false
    },
    output: {
      schema: { type: "string" },
      render(_args, value) {
        return [{ type: "text", text: String(value) }];
      }
    },
    async execute(args) {
      const text = String((args && args.text) || "");
      const chars = Array.from(text).length;
      const lines = text ? text.split(/\r?\n/).length : 0;
      const words = (text.match(/[A-Za-z0-9_]+/g) || []).length;
      const cjk = (text.match(/[\u3400-\u9fff]/g) || []).length;
      const out = ["字符 " + chars + " · 行 " + lines + " · 英文词 " + words + " · 中文 " + cjk];
      if (args && args.preview) {
        out.push("");
        out.push(chars > maxPreview ? text.slice(0, maxPreview) + "…" : text);
      }
      return out.join("\n");
    }
  }));

  ctx.tools.register(defineTool({
    name: "timestamp_convert",
    description: "在 Unix 时间戳（10 位秒或 13 位毫秒）与本地时间/ISO 时间之间互相转换。",
    parameters: {
      type: "object",
      properties: {
        value: { type: "string", description: "Unix 时间戳（秒/毫秒）或可解析的日期字符串" }
      },
      required: ["value"],
      additionalProperties: false
    },
    output: { schema: { type: "string" } },
    async execute(args) {
      const raw = String((args && args.value) || "").trim();
      if (!raw) throw new Error("value 不能为空");
      let ms;
      if (/^\d{10}$/.test(raw)) ms = Number(raw) * 1000;
      else if (/^\d{13}$/.test(raw)) ms = Number(raw);
      else ms = Date.parse(raw);
      if (!Number.isFinite(ms)) throw new Error("无法识别的日期或时间戳：" + raw);
      const d = new Date(ms);
      return [
        "本地时间：" + d.toLocaleString(),
        "ISO：" + d.toISOString(),
        "Unix 秒：" + Math.floor(ms / 1000),
        "Unix 毫秒：" + ms
      ].join("\n");
    }
  }));

  if (cfg.addPrompt !== false) {
    ctx.systemPrompt.section({
      name: "boundlss-text-kit",
      order: 860,
      text: "插件 boundlss-text-kit 已启用：需要精确统计文本或换算时间戳时，优先调用 text_inspect / timestamp_convert 工具。",
      interpolate: false
    });
  }

  if (ctx.logger && ctx.logger.info) {
    ctx.logger.info("[boundlss-text-kit] 已加载，预览上限 " + maxPreview);
  }
}
"##;
const EXAMPLE_ICON: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#111111"/><path d="M20 21h24v5H20zm0 11h24v5H20zm0 11h15v5H20z" fill="#ffffff"/></svg>
"##;
const EXAMPLE_PATCH: &str = r##"- id: boundlss-text-kit
  name: boundlss-text-kit
  config:
    maxPreview: 180
    addPrompt: true
"##;

fn install_example() -> Result<Json, String> {
    let dir = plugins_dir().join(EXAMPLE_ID);
    if !dir.exists() {
        fs::create_dir_all(&dir).map_err(|e| format!("无法创建示例插件目录：{}", e))?;
        fs::write(dir.join("package.json"), EXAMPLE_PACKAGE).map_err(|e| e.to_string())?;
        fs::write(dir.join("index.js"), EXAMPLE_INDEX).map_err(|e| e.to_string())?;
        fs::write(dir.join("icon.svg"), EXAMPLE_ICON).map_err(|e| e.to_string())?;
        fs::write(dir.join("cordis.patch.yml"), EXAMPLE_PATCH).map_err(|e| e.to_string())?;
    }
    let (_, mut value) = inspect_plugin_dir(&dir, Some(EXAMPLE_ID))
        .ok_or_else(|| "示例插件写入后无法读取".to_string())?;
    if let Json::Obj(items) = &mut value {
        items.push(("ok".to_string(), Json::Bool(true)));
        items.push(("installed".to_string(), Json::Bool(true)));
    }
    Ok(value)
}

// ---------------------------------------------------------------------------
// Sandbox filesystem (for Node shims: fs / os.tmpdir)
// ---------------------------------------------------------------------------

fn normalize_lexically(raw: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in raw.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

// Windows `fs::canonicalize` returns verbatim paths (`\\?\C:\...`). Keep the
// canonical location but hand plugins ordinary drive/UNC paths they can join
// and display naturally.
fn strip_verbatim(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{}", rest))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        p.to_path_buf()
    }
}

fn sandbox_resolve(raw: &str) -> Result<PathBuf, String> {
    let t = raw.trim();
    if t.is_empty() {
        return Err("路径为空".to_string());
    }
    let p = PathBuf::from(t);
    if !p.is_absolute() {
        return Err("插件沙箱只接受绝对路径".to_string());
    }
    for c in p.components() {
        if matches!(c, Component::ParentDir) {
            return Err("路径不允许包含 ..".to_string());
        }
    }
    let root = sandbox_root();
    fs::create_dir_all(&root).map_err(|e| format!("无法创建插件沙箱：{}", e))?;
    let root_canon = fs::canonicalize(&root).map_err(|e| format!("无法定位插件沙箱：{}", e))?;
    // Walk up to the deepest existing ancestor and canonicalize it to defeat
    // junction/symlink escapes.
    let full = normalize_lexically(&p);
    let mut probe = full.clone();
    let mut tail: Vec<String> = Vec::new();
    loop {
        if probe.exists() {
            let canon = fs::canonicalize(&probe).map_err(|e| format!("无法解析路径：{}", e))?;
            if !canon.starts_with(&root_canon) {
                return Err("插件只能访问自己的沙箱目录".to_string());
            }
            let mut out = canon;
            for seg in tail.iter().rev() {
                if seg == ".." || seg.contains('/') || seg.contains('\\') {
                    return Err("路径不合法".to_string());
                }
                out.push(seg);
            }
            return Ok(strip_verbatim(&out));
        }
        match probe.file_name() {
            Some(n) => {
                tail.push(n.to_string_lossy().to_string());
                if !probe.pop() {
                    break;
                }
            }
            None => break,
        }
        if tail.len() > 64 {
            return Err("路径层级过深".to_string());
        }
    }
    Err("路径超出插件沙箱".to_string())
}

fn sandbox_fs(payload: &Json) -> Result<Json, String> {
    let op = field_str(payload, "op");
    match op.as_str() {
        "stat" => {
            let path = sandbox_resolve(&field_str(payload, "path"))?;
            match fs::metadata(&path) {
                Ok(m) => Ok(Json::obj(vec![
                    ("ok", Json::Bool(true)),
                    ("exists", Json::Bool(true)),
                    ("isDir", Json::Bool(m.is_dir())),
                    ("isFile", Json::Bool(m.is_file())),
                    ("size", Json::Num(m.len() as f64)),
                    ("mtimeMs", Json::Num(stat_mtime_ms(&path) as f64)),
                ])),
                Err(_) => Ok(Json::obj(vec![
                    ("ok", Json::Bool(true)),
                    ("exists", Json::Bool(false)),
                    ("isDir", Json::Bool(false)),
                    ("isFile", Json::Bool(false)),
                    ("size", Json::Num(0.0)),
                    ("mtimeMs", Json::Num(0.0)),
                ])),
            }
        }
        "readFile" => {
            let path = sandbox_resolve(&field_str(payload, "path"))?;
            let meta = fs::metadata(&path).map_err(|e| format!("读取失败：{}", e))?;
            if meta.is_dir() {
                return Err("EISDIR: 目标是目录".to_string());
            }
            if meta.len() as usize > MAX_SANDBOX_IO_BYTES {
                return Err("文件过大（上限 8MB）".to_string());
            }
            let bytes = fs::read(&path).map_err(|e| format!("读取失败：{}", e))?;
            let encoding = field_str(payload, "encoding");
            if encoding == "base64" {
                Ok(Json::obj(vec![
                    ("ok", Json::Bool(true)),
                    ("data", jstr(base64_encode(&bytes))),
                ]))
            } else {
                Ok(Json::obj(vec![
                    ("ok", Json::Bool(true)),
                    ("data", jstr(String::from_utf8_lossy(&bytes).to_string())),
                ]))
            }
        }
        "writeFile" | "appendFile" => {
            let path = sandbox_resolve(&field_str(payload, "path"))?;
            let data = field_str(payload, "data");
            if data.len() > MAX_SANDBOX_IO_BYTES {
                return Err("写入内容过大（上限 8MB）".to_string());
            }
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("无法创建目录：{}", e))?;
            }
            let encoding = field_str(payload, "encoding");
            let bytes = if encoding == "base64" {
                base64_decode(&data).ok_or_else(|| "base64 数据无效".to_string())?
            } else {
                data.into_bytes()
            };
            if op == "appendFile" {
                use std::io::Write;
                let mut f = fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&path)
                    .map_err(|e| format!("追加写入失败：{}", e))?;
                f.write_all(&bytes).map_err(|e| format!("追加写入失败：{}", e))?;
            } else {
                fs::write(&path, &bytes).map_err(|e| format!("写入失败：{}", e))?;
            }
            Ok(Json::obj(vec![("ok", Json::Bool(true))]))
        }
        "mkdir" => {
            let path = sandbox_resolve(&field_str(payload, "path"))?;
            let recursive = payload.bool_field("recursive");
            let res = if recursive {
                fs::create_dir_all(&path)
            } else {
                fs::create_dir(&path)
            };
            match res {
                Ok(_) => Ok(Json::obj(vec![("ok", Json::Bool(true))])),
                Err(e) => Err(format!("创建目录失败：{}", e)),
            }
        }
        "readdir" => {
            let path = sandbox_resolve(&field_str(payload, "path"))?;
            let rd = fs::read_dir(&path).map_err(|e| format!("读取目录失败：{}", e))?;
            let mut names: Vec<String> = rd
                .flatten()
                .map(|e| e.file_name().to_string_lossy().to_string())
                .collect();
            names.sort();
            Ok(Json::obj(vec![
                ("ok", Json::Bool(true)),
                ("entries", Json::Arr(names.into_iter().map(jstr).collect())),
            ]))
        }
        "unlink" => {
            let path = sandbox_resolve(&field_str(payload, "path"))?;
            fs::remove_file(&path).map_err(|e| format!("删除文件失败：{}", e))?;
            Ok(Json::obj(vec![("ok", Json::Bool(true))]))
        }
        "rm" => {
            let path = sandbox_resolve(&field_str(payload, "path"))?;
            let recursive = payload.bool_field("recursive");
            let meta = fs::symlink_metadata(&path).map_err(|e| format!("删除失败：{}", e))?;
            if meta.is_dir() {
                if recursive {
                    fs::remove_dir_all(&path).map_err(|e| format!("删除目录失败：{}", e))?;
                } else {
                    fs::remove_dir(&path).map_err(|e| format!("删除目录失败：{}", e))?;
                }
            } else {
                fs::remove_file(&path).map_err(|e| format!("删除失败：{}", e))?;
            }
            Ok(Json::obj(vec![("ok", Json::Bool(true))]))
        }
        "rename" => {
            let from = sandbox_resolve(&field_str(payload, "from"))?;
            let to = sandbox_resolve(&field_str(payload, "to"))?;
            if let Some(parent) = to.parent() {
                let _ = fs::create_dir_all(parent);
            }
            fs::rename(&from, &to).map_err(|e| format!("重命名失败：{}", e))?;
            Ok(Json::obj(vec![("ok", Json::Bool(true))]))
        }
        "mkdtemp" => {
            let prefix = field_str(payload, "prefix");
            let base = sandbox_resolve(&prefix)?;
            let mut last_err = String::new();
            for i in 0..64u32 {
                let stamp = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                let cand = PathBuf::from(format!("{}-{:x}{:x}", base.display(), stamp as u64, i));
                match fs::create_dir_all(&cand) {
                    Ok(_) => {
                        return Ok(Json::obj(vec![
                            ("ok", Json::Bool(true)),
                            ("path", jstr(cand.to_string_lossy().to_string())),
                        ]));
                    }
                    Err(e) => last_err = e.to_string(),
                }
            }
            Err(format!("创建临时目录失败：{}", last_err))
        }
        "realpath" => {
            let path = sandbox_resolve(&field_str(payload, "path"))?;
            let canon = fs::canonicalize(&path).map_err(|e| format!("解析路径失败：{}", e))?;
            Ok(Json::obj(vec![
                ("ok", Json::Bool(true)),
                ("path", jstr(canon.to_string_lossy().to_string())),
            ]))
        }
        _ => Err(format!("不支持的沙箱操作：{}", op)),
    }
}

pub fn error_json(msg: &str) -> String {
    json::to_string(&err_obj(msg))
}

// ---------------------------------------------------------------------------
// Static plugin assets: /plugins/<id>/<relative path>
// ---------------------------------------------------------------------------

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_val(bytes[i + 1])?;
            let lo = hex_val(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn asset_content_type(ext: &str) -> &'static str {
    match ext.to_ascii_lowercase().as_str() {
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "txt" | "md" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Serve a file from the plugin directory. Returns `(bytes, content_type)`.
pub fn serve_asset(req_path: &str) -> Option<(Vec<u8>, &'static str)> {
    let rest = req_path.strip_prefix("/plugins/")?;
    if rest.is_empty() {
        return None;
    }
    let decoded = percent_decode(rest)?;
    let mut parts = decoded.splitn(2, '/');
    let id = parts.next()?;
    let rel = parts.next()?;
    if !valid_id(id) || rel.is_empty() {
        return None;
    }
    if rel.contains('\\') {
        return None;
    }
    let rel_path = Path::new(rel);
    for c in rel_path.components() {
        if !matches!(c, Component::Normal(_)) {
            return None;
        }
    }
    let dir = plugins_dir().join(id);
    let dir_canon = fs::canonicalize(&dir).ok()?;
    let target = dir.join(rel_path);
    let meta = fs::metadata(&target).ok()?;
    if !meta.is_file() || meta.len() > MAX_STATIC_BYTES {
        return None;
    }
    let target_canon = fs::canonicalize(&target).ok()?;
    if !target_canon.starts_with(&dir_canon) {
        return None;
    }
    let bytes = fs::read(&target_canon).ok()?;
    let ext = target_canon
        .extension()
        .map(|e| e.to_string_lossy().to_string())
        .unwrap_or_default();
    Some((bytes, asset_content_type(&ext)))
}

// ---------------------------------------------------------------------------
// Tiny base64 codec (no external crates)
// ---------------------------------------------------------------------------

fn base64_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    let mut i = 0usize;
    while i < data.len() {
        let b0 = data[i] as u32;
        let b1 = if i + 1 < data.len() { data[i + 1] as u32 } else { 0 };
        let b2 = if i + 2 < data.len() { data[i + 2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if i + 1 < data.len() {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        } else {
            out.push('=');
        }
        if i + 2 < data.len() {
            out.push(TABLE[(n & 63) as usize] as char);
        } else {
            out.push('=');
        }
        i += 3;
    }
    out
}

fn base64_decode(input: &str) -> Option<Vec<u8>> {
    let clean: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if clean.len() % 4 != 0 {
        return None;
    }
    let val = |c: u8| -> Option<u8> {
        match c {
            b'A'..=b'Z' => Some(c - b'A'),
            b'a'..=b'z' => Some(c - b'a' + 26),
            b'0'..=b'9' => Some(c - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let mut out = Vec::with_capacity(clean.len() / 4 * 3);
    for chunk in clean.chunks(4) {
        let c0 = val(chunk[0])? as u32;
        let c1 = val(chunk[1])? as u32;
        let c2 = if chunk[2] == b'=' { 0 } else { val(chunk[2])? as u32 };
        let c3 = if chunk[3] == b'=' { 0 } else { val(chunk[3])? as u32 };
        let n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
        out.push(((n >> 16) & 0xff) as u8);
        if chunk[2] != b'=' {
            out.push(((n >> 8) & 0xff) as u8);
        }
        if chunk[3] != b'=' {
            out.push((n & 0xff) as u8);
        }
    }
    Some(out)
}

// Avoid unused warnings for helpers kept for future debug output.
#[allow(dead_code)]
fn _unused_helpers(v: &Json) -> Vec<(String, Json)> {
    let _ = obj_items(v);
    Vec::new()
}