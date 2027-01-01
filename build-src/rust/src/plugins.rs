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

pub(crate) const MAX_PLUGIN_FILES: usize = 2400;
pub(crate) const MAX_PLUGIN_BYTES: u64 = 80 * 1024 * 1024;
pub(crate) const MAX_STATIC_BYTES: u64 = 8 * 1024 * 1024;
pub(crate) const MAX_SANDBOX_IO_BYTES: usize = 8 * 1024 * 1024;
pub(crate) const MAX_SCAN_FILES: usize = 60;
pub(crate) const MAX_HISTORY_PER_PLUGIN: usize = 5;

/// 插件平台 2.0 运行时版本。清单 v2 的 `engines.boundlss` 会与此版本比对。
pub const PLUGIN_RUNTIME_VERSION: &str = "1.5.0";

pub(crate) const KNOWN_CAPABILITIES: &[&str] = &[
    "tools",
    "prompts",
    "hooks",
    "commands",
    "ui.slot",
    "storage",
    "fs.read",
    "fs.write",
    "http.fetch",
    "shell",
];

pub(crate) const SUPPORTED_HOOKS: &[&str] = &["tools/post-execute", "agent/pre-step"];

pub(crate) const LEGACY_CAPABILITIES: &[&str] = &[
    "compat",
    "tools",
    "prompts",
    "hooks",
    "storage",
    "fs.read",
    "fs.write",
    "http.fetch",
];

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

pub(crate) fn sandbox_root() -> PathBuf {
    data_base().join("plugin-sandbox")
}

pub(crate) fn sandbox_home() -> PathBuf {
    sandbox_root().join("home")
}

pub(crate) fn ensure_dirs() -> Result<(), String> {
    fs::create_dir_all(plugins_dir()).map_err(|e| format!("无法创建插件目录：{}", e))?;
    fs::create_dir_all(sandbox_home()).map_err(|e| format!("无法创建插件沙箱目录：{}", e))?;
    fs::create_dir_all(sandbox_root().join("tmp")).map_err(|e| format!("无法创建插件临时目录：{}", e))?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Small JSON helpers
// ---------------------------------------------------------------------------

pub(crate) fn jstr(s: impl Into<String>) -> Json {
    Json::Str(s.into())
}

pub(crate) fn jstr_opt(s: &str) -> Json {
    if s.is_empty() {
        Json::Null
    } else {
        Json::Str(s.to_string())
    }
}

pub(crate) fn opt_str(v: Option<&Json>) -> String {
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

pub(crate) fn field_str(v: &Json, key: &str) -> String {
    opt_str(v.get(key))
}

pub(crate) fn nested_field_str(v: &Json, a: &str, b: &str) -> String {
    match v.get(a) {
        Some(inner) => field_str(inner, b),
        None => String::new(),
    }
}

pub(crate) fn obj_items(v: &Json) -> Vec<(String, Json)> {
    match v {
        Json::Obj(items) => items.clone(),
        _ => Vec::new(),
    }
}

// ---------------------------------------------------------------------------
// Plugin identity / manifest
// ---------------------------------------------------------------------------

pub(crate) fn valid_id(id: &str) -> bool {
    if id.is_empty() || id.len() > 80 || id.starts_with('.') {
        return false;
    }
    id.chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

pub(crate) fn sanitize_id(raw: &str) -> String {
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

pub(crate) fn read_json_file(path: &Path) -> Option<Json> {
    let text = fs::read_to_string(path).ok()?;
    json::parse(&text).ok()
}

#[derive(Clone)]
pub(crate) struct Manifest {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) vendor_name: String,
    pub(crate) version: String,
    pub(crate) description: String,
    pub(crate) icon: String,
    pub(crate) entry: String,
    pub(crate) kind: String,
    pub(crate) has_config: bool,
}

pub(crate) fn manifest_for_dir(dir: &Path, id_override: Option<&str>) -> Option<(Manifest, Json)> {
    let pkg = read_json_file(&dir.join("package.json"));
    let pjson = read_json_file(&dir.join("plugin.json"));
    if pkg.is_none() && pjson.is_none() {
        return None;
    }
    let pkg = pkg.unwrap_or(Json::Obj(Vec::new()));
    let pj = pjson.unwrap_or(Json::Obj(Vec::new()));

    let pkg_name = field_str(&pkg, "name");
    let pj_id = field_str(&pj, "id");
    let folder_name = dir
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let raw_id = id_override
        .map(|s| s.to_string())
        .unwrap_or_else(|| {
            if !pj_id.is_empty() && valid_id(&pj_id) {
                pj_id.clone()
            } else if !pkg_name.is_empty() && !pkg_name.starts_with('@') {
                sanitize_id(&pkg_name)
            } else if valid_id(&folder_name) {
                folder_name.clone()
            } else {
                sanitize_id(&pkg_name)
            }
        });
    let id = if id_override.is_some() {
        raw_id
    } else if !pj_id.is_empty() && !valid_id(&pj_id) {
        sanitize_id(&pj_id)
    } else {
        raw_id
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
        let v2_hint = pj.get("manifestVersion").is_some()
            || pj.get("schemaVersion").is_some()
            || pj.get("capabilities").is_some()
            || pj.get("contributes").is_some();
        let candidates = if v2_hint {
            vec![
                field_str(&pj, "title"),
                field_str(&pj, "displayName"),
                field_str(&pj, "name"),
                nested_field_str(&pkg, "boundlss", "title"),
                field_str(&pkg, "displayName"),
            ]
        } else {
            vec![
                field_str(&pj, "title"),
                field_str(&pj, "displayName"),
                nested_field_str(&pkg, "boundlss", "title"),
                field_str(&pkg, "displayName"),
            ]
        };
        candidates
            .into_iter()
            .find(|s| !s.is_empty())
            .unwrap_or_else(|| vendor_name.clone())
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

// ---------------------------------------------------------------------------
// Manifest v2: capabilities + contributes + preflight
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
pub(crate) struct SlotDecl {
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) icon: String,
    pub(crate) mode: String,
}

#[derive(Clone, Default)]
pub(crate) struct CommandDecl {
    pub(crate) name: String,
    pub(crate) title: String,
    pub(crate) description: String,
    pub(crate) icon: String,
}

#[derive(Clone, Default)]
pub(crate) struct RendererDecl {
    pub(crate) id: String,
    pub(crate) tool: String,
    pub(crate) mode: String,
}

#[derive(Clone, Default)]
pub(crate) struct ContributesInfo {
    pub(crate) tools: Vec<String>,
    pub(crate) prompts: Vec<String>,
    pub(crate) hooks: Vec<String>,
    pub(crate) commands: Vec<CommandDecl>,
    pub(crate) panels: Vec<SlotDecl>,
    pub(crate) settings: Vec<SlotDecl>,
    pub(crate) input_actions: Vec<SlotDecl>,
    pub(crate) renderers: Vec<RendererDecl>,
}

impl ContributesInfo {
    fn is_empty(&self) -> bool {
        self.tools.is_empty()
            && self.prompts.is_empty()
            && self.hooks.is_empty()
            && self.commands.is_empty()
            && self.panels.is_empty()
            && self.settings.is_empty()
            && self.input_actions.is_empty()
            && self.renderers.is_empty()
    }
    fn has_ui_slots(&self) -> bool {
        !self.panels.is_empty()
            || !self.settings.is_empty()
            || !self.input_actions.is_empty()
            || !self.renderers.is_empty()
    }
}

#[derive(Clone)]
pub(crate) struct Problem {
    severity: &'static str,
    code: String,
    title: String,
    missing: String,
    reason: String,
    fix: String,
}

pub(crate) fn problem(severity: &'static str, code: &str, title: &str, missing: &str, reason: &str, fix: &str) -> Problem {
    Problem {
        severity,
        code: code.to_string(),
        title: title.to_string(),
        missing: missing.to_string(),
        reason: reason.to_string(),
        fix: fix.to_string(),
    }
}

#[derive(Clone)]
pub(crate) struct V2Info {
    pub(crate) manifest_version: u32,
    pub(crate) capabilities: Vec<String>,
    pub(crate) effective: Vec<String>,
    pub(crate) compat_mode: String,
    pub(crate) contributes: ContributesInfo,
    pub(crate) engines: String,
    pub(crate) problems: Vec<Problem>,
}

pub(crate) fn get_path_str(v: &Json, path: &[&str]) -> String {
    let mut cur = v;
    for key in path {
        match cur.get(key) {
            Some(next) => cur = next,
            None => return String::new(),
        }
    }
    opt_str(Some(cur))
}

pub(crate) fn first_nonempty_str(candidates: &[String]) -> String {
    candidates
        .iter()
        .find(|s| !s.trim().is_empty())
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

pub(crate) fn parse_contrib_string_list(
    v: Option<&Json>,
    category: &str,
    problems: &mut Vec<Problem>,
) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let Some(Json::Arr(items)) = v else {
        return out;
    };
    for (idx, item) in items.iter().enumerate() {
        let name = match item {
            Json::Str(s) => s.trim().to_string(),
            Json::Obj(_) => first_nonempty_str(&[
                field_str(item, "name"),
                field_str(item, "id"),
                field_str(item, "key"),
            ]),
            _ => String::new(),
        };
        if name.is_empty() {
            problems.push(problem(
                "error",
                "INVALID_CONTRIBUTES",
                &format!("contributes.{} 第 {} 项缺少名称", category, idx + 1),
                &format!("contributes.{}[{}].name", category, idx),
                "每一项必须是字符串或包含 name 的对象，预检和运行时都无法识别空名称。",
                &format!("在 plugin.json 的 contributes.{} 中补充 name", category),
            ));
            continue;
        }
        if out.iter().any(|x| x == &name) {
            problems.push(problem(
                "error",
                "DUPLICATE_CONTRIBUTE",
                &format!("contributes.{} 重复声明 {}", category, name),
                &format!("contributes.{}: {}", category, name),
                "同一个扩展点名称只能声明一次，重复会导致运行时注册冲突。",
                "删除重复项后重新预检",
            ));
            continue;
        }
        out.push(name);
    }
    out
}

pub(crate) fn parse_slot_list(
    v: Option<&Json>,
    category: &str,
    default_mode: &str,
    problems: &mut Vec<Problem>,
) -> Vec<SlotDecl> {
    let mut out: Vec<SlotDecl> = Vec::new();
    let Some(Json::Arr(items)) = v else {
        return out;
    };
    for (idx, item) in items.iter().enumerate() {
        let mut slot = match item {
            Json::Str(s) => SlotDecl {
                id: s.trim().to_string(),
                title: s.trim().to_string(),
                icon: String::new(),
                mode: default_mode.to_string(),
            },
            Json::Obj(_) => {
                let id = first_nonempty_str(&[
                    field_str(item, "id"),
                    field_str(item, "name"),
                    field_str(item, "key"),
                ]);
                let title = first_nonempty_str(&[
                    field_str(item, "title"),
                    field_str(item, "label"),
                    field_str(item, "name"),
                    id.clone(),
                ]);
                let mode_raw = field_str(item, "mode");
                let mut mode = if mode_raw.is_empty() {
                    default_mode.to_string()
                } else {
                    mode_raw.trim().to_lowercase()
                };
                if mode != "readonly" && mode != "interactive" {
                    problems.push(problem(
                        "error",
                        "INVALID_SLOT_MODE",
                        &format!("contributes.{} 的 mode 无效", category),
                        &format!("contributes.{}[{}].mode = {}", category, idx, mode_raw),
                        "UI 插槽只支持 readonly（只读视图）或 interactive（交互视图）。",
                        &format!("把 mode 改为 \"readonly\" 或 \"interactive\""),
                    ));
                    mode = default_mode.to_string();
                }
                SlotDecl {
                    id,
                    title: if title.is_empty() { String::new() } else { title },
                    icon: field_str(item, "icon"),
                    mode,
                }
            }
            _ => SlotDecl::default(),
        };
        if slot.id.is_empty() {
            problems.push(problem(
                "error",
                "INVALID_CONTRIBUTES",
                &format!("contributes.{} 第 {} 项缺少 id", category, idx + 1),
                &format!("contributes.{}[{}].id", category, idx),
                "UI 插槽必须声明稳定的 id，运行时按 id 挂载视图并支持禁用清理。",
                &format!("在 contributes.{} 中为这一项补充 id 与 title", category),
            ));
            slot.id = format!("invalid-slot-{}", idx + 1);
        }
        if slot.title.is_empty() {
            slot.title = slot.id.clone();
        }
        if out.iter().any(|s| s.id == slot.id) {
            problems.push(problem(
                "error",
                "DUPLICATE_SLOT_ID",
                &format!("contributes.{} 重复声明 id = {}", category, slot.id),
                &format!("contributes.{}: {}", category, slot.id),
                "同一类 UI 插槽的 id 必须唯一，否则视图无法确定挂载目标。",
                "修改重复项的 id 后重新预检",
            ));
            continue;
        }
        out.push(slot);
    }
    out
}

pub(crate) fn parse_command_list(v: Option<&Json>, problems: &mut Vec<Problem>) -> Vec<CommandDecl> {
    let mut out: Vec<CommandDecl> = Vec::new();
    let Some(Json::Arr(items)) = v else {
        return out;
    };
    for (idx, item) in items.iter().enumerate() {
        let mut cmd = match item {
            Json::Str(s) => CommandDecl {
                name: s.trim().to_string(),
                title: s.trim().to_string(),
                description: String::new(),
                icon: String::new(),
            },
            Json::Obj(_) => {
                let name = first_nonempty_str(&[
                    field_str(item, "name"),
                    field_str(item, "command"),
                    field_str(item, "id"),
                ]);
                CommandDecl {
                    title: first_nonempty_str(&[
                        field_str(item, "title"),
                        field_str(item, "label"),
                        name.clone(),
                    ]),
                    description: field_str(item, "description"),
                    icon: field_str(item, "icon"),
                    name,
                }
            }
            _ => CommandDecl::default(),
        };
        cmd.name = cmd.name.trim_start_matches('/').to_string();
        if cmd.name.is_empty() {
            problems.push(problem(
                "error",
                "INVALID_CONTRIBUTES",
                &format!("contributes.commands 第 {} 项缺少 name", idx + 1),
                &format!("contributes.commands[{}].name", idx),
                "命令必须有 /name 形式的名称，否则无法加入输入区命令菜单。",
                "补充 name（不需要写开头的 /）后重新预检",
            ));
            continue;
        }
        if cmd.title.is_empty() {
            cmd.title = cmd.name.clone();
        }
        if out.iter().any(|c| c.name == cmd.name) {
            problems.push(problem(
                "error",
                "DUPLICATE_COMMAND",
                &format!("contributes.commands 重复声明 /{}", cmd.name),
                &format!("contributes.commands: {}", cmd.name),
                "命令名称必须唯一，否则斜杠菜单无法判断执行哪个插件命令。",
                "修改重复命令名称后重新预检",
            ));
            continue;
        }
        out.push(cmd);
    }
    out
}

pub(crate) fn parse_renderer_list(v: Option<&Json>, problems: &mut Vec<Problem>) -> Vec<RendererDecl> {
    let mut out: Vec<RendererDecl> = Vec::new();
    let Some(Json::Arr(items)) = v else {
        return out;
    };
    for (idx, item) in items.iter().enumerate() {
        if !matches!(item, Json::Obj(_)) {
            problems.push(problem(
                "error",
                "INVALID_CONTRIBUTES",
                &format!("contributes.renderers 第 {} 项必须是对象", idx + 1),
                &format!("contributes.renderers[{}]", idx),
                "结果渲染器需要声明 tool（匹配哪个工具）以及可选的 id / mode。",
                "改成 { \"id\": \"my-renderer\", \"tool\": \"my_tool\", \"mode\": \"interactive\" }",
            ));
            continue;
        }
        let tool = first_nonempty_str(&[field_str(item, "tool"), field_str(item, "toolName")]);
        if tool.is_empty() {
            problems.push(problem(
                "error",
                "INVALID_CONTRIBUTES",
                &format!("contributes.renderers 第 {} 项缺少 tool", idx + 1),
                &format!("contributes.renderers[{}].tool", idx),
                "结果渲染器必须绑定一个工具名，平台才知道渲染哪条插件工具结果。",
                "补充 tool 字段后重新预检",
            ));
            continue;
        }
        let id = first_nonempty_str(&[field_str(item, "id"), format!("{}-result", tool)]);
        let mode_raw = field_str(item, "mode");
        let mode = if mode_raw.is_empty() {
            "interactive".to_string()
        } else {
            mode_raw.trim().to_lowercase()
        };
        if mode != "readonly" && mode != "interactive" {
            problems.push(problem(
                "error",
                "INVALID_SLOT_MODE",
                "contributes.renderers 的 mode 无效",
                &format!("contributes.renderers[{}].mode = {}", idx, mode_raw),
                "结果渲染器只支持 readonly（只读展示）或 interactive（交互视图）。",
                "把 mode 改为 \"readonly\" 或 \"interactive\"",
            ));
        }
        if out.iter().any(|r| r.id == id) {
            problems.push(problem(
                "error",
                "DUPLICATE_SLOT_ID",
                &format!("contributes.renderers 重复声明 id = {}", id),
                &format!("contributes.renderers: {}", id),
                "同一类插槽 id 必须唯一。",
                "修改重复项的 id 后重新预检",
            ));
            continue;
        }
        out.push(RendererDecl {
            id,
            tool,
            mode: if mode == "readonly" { mode } else { "interactive".to_string() },
        });
    }
    out
}

pub(crate) fn parse_contributes(pj: &Json, pkg: &Json, problems: &mut Vec<Problem>) -> ContributesInfo {
    let root = pj
        .get("contributes")
        .or_else(|| pkg.get("contributes"))
        .or_else(|| pkg.get("boundlss").and_then(|b| b.get("contributes")));
    let Some(root) = root else {
        return ContributesInfo::default();
    };
    let list = |keys: &[&str]| -> Option<&Json> {
        keys.iter().find_map(|k| root.get(k))
    };
    ContributesInfo {
        tools: parse_contrib_string_list(list(&["tools"]), "tools", problems),
        prompts: parse_contrib_string_list(
            list(&["prompts", "systemPrompts", "promptSections"]),
            "prompts",
            problems,
        ),
        hooks: parse_contrib_string_list(list(&["hooks"]), "hooks", problems),
        commands: parse_command_list(list(&["commands"]), problems),
        panels: parse_slot_list(
            list(&["panels", "rightPanels", "inspectorTabs"]),
            "panels",
            "interactive",
            problems,
        ),
        settings: parse_slot_list(
            list(&["settings", "settingsCards"]),
            "settings",
            "interactive",
            problems,
        ),
        input_actions: parse_slot_list(
            list(&["inputActions", "composerActions"]),
            "inputActions",
            "interactive",
            problems,
        ),
        renderers: parse_renderer_list(
            list(&["renderers", "resultRenderers"]),
            problems,
        ),
    }
}

pub(crate) fn parse_version_triplet(raw: &str) -> Option<(u32, u32, u32)> {
    let t = raw.trim().trim_start_matches('v').trim_start_matches('V');
    if t.is_empty() {
        return None;
    }
    let core = t.split(['-', '+']).next().unwrap_or(t);
    let parts: Vec<&str> = core.split('.').collect();
    if parts.is_empty() || parts.len() > 3 {
        return None;
    }
    let mut nums = [0u32; 3];
    for (i, part) in parts.iter().enumerate() {
        if *part == "x" || *part == "X" || *part == "*" {
            continue;
        }
        nums[i] = part.parse::<u32>().ok()?;
    }
    Some((nums[0], nums[1], nums[2]))
}

pub(crate) fn cmp_version(a: (u32, u32, u32), b: (u32, u32, u32)) -> std::cmp::Ordering {
    a.cmp(&b)
}

pub(crate) fn engine_token_matches(token: &str, current: (u32, u32, u32)) -> Result<bool, String> {
    let t = token.trim();
    if t.is_empty() || t == "*" || t.eq_ignore_ascii_case("x") {
        return Ok(true);
    }
    let (op, rest) = if let Some(r) = t.strip_prefix(">=") {
        (">=", r)
    } else if let Some(r) = t.strip_prefix("<=") {
        ("<=", r)
    } else if let Some(r) = t.strip_prefix('>') {
        (">", r)
    } else if let Some(r) = t.strip_prefix('<') {
        ("<", r)
    } else if let Some(r) = t.strip_prefix('^') {
        ("^", r)
    } else if let Some(r) = t.strip_prefix('~') {
        ("~", r)
    } else if let Some(r) = t.strip_prefix('=') {
        ("=", r)
    } else {
        ("=", t)
    };
    let cleaned = rest.trim();
    let wildcard = cleaned.contains('x') || cleaned.contains('X') || cleaned.contains('*');
    let req = parse_version_triplet(cleaned)
        .ok_or_else(|| format!("无法解析版本条件：{}", t))?;
    let cmp = cmp_version(current, req);
    Ok(match op {
        ">=" => cmp != std::cmp::Ordering::Less,
        ">" => cmp == std::cmp::Ordering::Greater,
        "<=" => cmp != std::cmp::Ordering::Greater,
        "<" => cmp == std::cmp::Ordering::Less,
        "^" => {
            if cmp == std::cmp::Ordering::Less {
                false
            } else if req.0 > 0 {
                current.0 == req.0
            } else if req.1 > 0 {
                current.0 == 0 && current.1 == req.1
            } else {
                cmp == std::cmp::Ordering::Equal
            }
        }
        "~" => {
            cmp != std::cmp::Ordering::Less
                && current.0 == req.0
                && current.1 == req.1
        }
        _ => {
            if wildcard {
                // 1.2.x / 1.x：只比较写出的段。
                let seg_count = cleaned
                    .trim_start_matches('v')
                    .split('.')
                    .filter(|p| *p != "x" && *p != "X" && *p != "*")
                    .count();
                if seg_count >= 2 {
                    current.0 == req.0 && current.1 == req.1
                } else if seg_count == 1 {
                    current.0 == req.0
                } else {
                    true
                }
            } else {
                cmp == std::cmp::Ordering::Equal
            }
        }
    })
}

pub(crate) fn engine_requirement_matches(req: &str, current: (u32, u32, u32)) -> Result<bool, String> {
    let text = req.trim();
    if text.is_empty() || text == "*" {
        return Ok(true);
    }
    let mut saw_valid = false;
    for or_part in text.split("||") {
        let tokens: Vec<&str> = or_part
            .split(|c: char| c == ',' || c.is_whitespace())
            .filter(|s| !s.is_empty())
            .collect();
        if tokens.is_empty() {
            continue;
        }
        let mut part_ok = true;
        for tok in tokens {
            saw_valid = true;
            if !engine_token_matches(tok, current)? {
                part_ok = false;
            }
        }
        if part_ok {
            return Ok(true);
        }
    }
    if !saw_valid {
        return Err(format!("无法解析 engines.boundlss：{}", text));
    }
    Ok(false)
}

pub(crate) fn extract_v2_info(_dir: &Path, m: &Manifest, raw: &Json, compat: &Compat) -> V2Info {
    let pkg = raw.get("package").cloned().unwrap_or(Json::Obj(Vec::new()));
    let pj = raw.get("plugin").cloned().unwrap_or(Json::Obj(Vec::new()));
    let pj_has_v2 = pj.get("manifestVersion").is_some()
        || pj.get("schemaVersion").is_some()
        || pj.get("capabilities").is_some()
        || pj.get("contributes").is_some();
    let version_num = pj.int_field("manifestVersion", pj.int_field("schemaVersion", 0))
        .max(pj.get("boundlss").map(|b| b.int_field("manifestVersion", b.int_field("schemaVersion", 0))).unwrap_or(0));
    let manifest_version = if version_num >= 2 || pj_has_v2 { 2 } else { 1 };

    let mut problems: Vec<Problem> = Vec::new();
    let mut capabilities: Vec<String> = Vec::new();
    let contributes = parse_contributes(&pj, &pkg, &mut problems);
    let engines = first_nonempty_str(&[
        get_path_str(&pj, &["engines", "boundlss"]),
        get_path_str(&pj, &["boundlss", "engines", "boundlss"]),
        get_path_str(&pkg, &["engines", "boundlss"]),
        get_path_str(&pkg, &["boundlss", "engines", "boundlss"]),
    ]);

    if !compat.entry_exists {
        let entry_reason = compat
            .unsupported
            .iter()
            .find(|(spec, _)| spec == &m.entry)
            .map(|(_, r)| r.clone())
            .unwrap_or_else(|| format!("入口文件 {} 不存在", m.entry));
        problems.push(problem(
            "error",
            "ENTRY_MISSING",
            "缺少插件入口文件",
            &m.entry,
            &entry_reason,
            "检查 package.json 的 main / exports 或 plugin.json 的 entry，并确认入口文件随插件一起复制",
        ));
    }
    for (spec, reason) in &compat.unsupported {
        if spec == &m.entry {
            continue;
        }
        if spec == "CommonJS" || spec == "读取失败" || spec == "文件过大" || spec == "扫描限制" {
            problems.push(problem(
                "error",
                "COMPAT_SCAN",
                "兼容预检失败",
                spec,
                reason,
                "按提示修复插件包结构后重新预检",
            ));
        } else {
            problems.push(problem(
                "error",
                "COMPAT_UNSUPPORTED",
                "缺少运行时兼容垫片",
                spec,
                reason,
                "改用 8 个兼容垫片（@deepseek-ai/dsh-tools、@deepseek-ai/schemastery、node:fs/path/os/crypto/url/perf_hooks）或原生平台 API",
            ));
        }
    }

    let effective: Vec<String>;
    let compat_mode: String;
    if manifest_version >= 2 {
        compat_mode = "v2".to_string();
        let src = pj
            .get("capabilities")
            .or_else(|| pkg.get("capabilities"))
            .or_else(|| pkg.get("boundlss").and_then(|b| b.get("capabilities")));
        if let Some(Json::Arr(items)) = src {
            for item in items {
                if let Json::Str(s) = item {
                    let cap = s.trim().to_string();
                    if cap.is_empty() {
                        continue;
                    }
                    if !capabilities.iter().any(|c| c == &cap) {
                        capabilities.push(cap);
                    }
                }
            }
        }
        for cap in &capabilities {
            if !KNOWN_CAPABILITIES.contains(&cap.as_str()) {
                problems.push(problem(
                    "error",
                    "UNKNOWN_CAPABILITY",
                    "声明了未知能力",
                    cap,
                    &format!("能力 \"{}\" 不在平台能力清单中，运行时不会授予任何权限。", cap),
                    &format!("删除该能力；可用能力：{}", KNOWN_CAPABILITIES.join("、")),
                ));
            }
        }
        let has_cap = |cap: &str| capabilities.iter().any(|c| c == cap);
        let need = |needed: &str, what: &str, fix: &str, problems: &mut Vec<Problem>| {
            if !has_cap(needed) {
                problems.push(problem(
                    "error",
                    "MISSING_CAPABILITY",
                    &format!("缺 {} 能力", needed),
                    &format!("capability {}", needed),
                    &format!("清单声明了{}，但 capabilities 未声明 {}，运行时注册 API 会被拒绝。", what, needed),
                    fix,
                ));
            }
        };
        if !contributes.tools.is_empty() {
            need(
                "tools",
                &format!("工具（{}）", contributes.tools.join("、")),
                "在 capabilities 中加入 \"tools\"",
                &mut problems,
            );
        }
        if !contributes.prompts.is_empty() {
            need(
                "prompts",
                "提示词片段",
                "在 capabilities 中加入 \"prompts\"",
                &mut problems,
            );
        }
        if !contributes.hooks.is_empty() {
            need(
                "hooks",
                &format!("钩子（{}）", contributes.hooks.join("、")),
                "在 capabilities 中加入 \"hooks\"",
                &mut problems,
            );
        }
        if !contributes.commands.is_empty() {
            need(
                "commands",
                &format!("命令（{}）", contributes.commands.iter().map(|c| format!("/{}", c.name)).collect::<Vec<_>>().join("、")),
                "在 capabilities 中加入 \"commands\"",
                &mut problems,
            );
        }
        if contributes.has_ui_slots() {
            need(
                "ui.slot",
                "UI 插槽（面板 / 设置卡片 / 输入区动作 / 结果渲染器）",
                "在 capabilities 中加入 \"ui.slot\"",
                &mut problems,
            );
        }
        if contributes.tools.is_empty() && has_cap("tools") {
            problems.push(problem(
                "warning",
                "EMPTY_CONTRIBUTES",
                "声明了 tools 能力但没有声明 contributes.tools",
                "contributes.tools",
                "不会阻止安装；但预检无法核对运行时注册的工具名，建议把工具名写入清单。",
                "在 contributes.tools 中列出工具名称",
            ));
        }
        if contributes.prompts.is_empty() && has_cap("prompts") {
            problems.push(problem(
                "warning",
                "EMPTY_CONTRIBUTES",
                "声明了 prompts 能力但没有声明 contributes.prompts",
                "contributes.prompts",
                "不会阻止安装；建议在清单中列出提示词片段名称，方便预检核对。",
                "在 contributes.prompts 中列出提示词片段名称",
            ));
        }
        if contributes.hooks.is_empty() && has_cap("hooks") {
            problems.push(problem(
                "warning",
                "EMPTY_CONTRIBUTES",
                "声明了 hooks 能力但没有声明 contributes.hooks",
                "contributes.hooks",
                "不会阻止安装；建议列出 tools/post-execute 或 agent/pre-step。",
                "在 contributes.hooks 中列出钩子事件名",
            ));
        }
        if contributes.commands.is_empty() && has_cap("commands") {
            problems.push(problem(
                "warning",
                "EMPTY_CONTRIBUTES",
                "声明了 commands 能力但没有声明 contributes.commands",
                "contributes.commands",
                "不会阻止安装；建议把命令名写入清单，预检才能展示给用户。",
                "在 contributes.commands 中列出命令",
            ));
        }
        if !contributes.has_ui_slots() && has_cap("ui.slot") {
            problems.push(problem(
                "warning",
                "EMPTY_CONTRIBUTES",
                "声明了 ui.slot 能力但没有声明任何 UI 插槽",
                "contributes.panels / settings / inputActions / renderers",
                "不会阻止安装；但用户看不到任何界面扩展。",
                "至少声明一个 panels / settings / inputActions / renderers 项",
            ));
        }
        if contributes.is_empty() {
            problems.push(problem(
                "warning",
                "NO_CONTRIBUTES",
                "清单没有声明 contributes",
                "contributes",
                "插件可以安装，但没有声明工具、提示词、钩子、命令或 UI 插槽扩展点。",
                "按需补充 contributes 字段",
            ));
        }
        for hook in &contributes.hooks {
            if !SUPPORTED_HOOKS.contains(&hook.as_str()) {
                problems.push(problem(
                    "error",
                    "HOOK_UNSUPPORTED",
                    "钩子事件不受支持",
                    hook,
                    &format!("运行时只支持：{}", SUPPORTED_HOOKS.join("、")),
                    "改成受支持的钩子事件名，或移除该声明",
                ));
            }
        }
        for r in &contributes.renderers {
            if !contributes.tools.is_empty() && !contributes.tools.iter().any(|t| t == &r.tool) {
                problems.push(problem(
                    "warning",
                    "RENDERER_TOOL_UNKNOWN",
                    "结果渲染器引用了未声明的工具",
                    &format!("contributes.renderers.{} -> {}", r.id, r.tool),
                    "contributes.tools 中没有这个工具；渲染器可能永远不会被触发。",
                    "确认工具名拼写，或把该工具加入 contributes.tools",
                ));
            }
        }
        if has_cap("shell") {
            problems.push(problem(
                "warning",
                "SHELL_CAPABILITY",
                "声明了 shell 能力",
                "capability shell",
                "只有当前五档权限允许命令执行且用户完成审批时，shell API 才会真正执行；低权限会拒绝。",
                "确认确实需要执行本机命令；不需要时从 capabilities 移除 shell",
            ));
        }
        // 版本信息：v2 清单提示更明确。
        if field_str(&pj, "name").is_empty() && field_str(&pj, "displayName").is_empty() && field_str(&pj, "title").is_empty() {
            problems.push(problem(
                "warning",
                "MISSING_NAME",
                "清单没有显式名称",
                "name",
                "将使用插件 ID 或目录名作为显示名称。",
                "在 plugin.json 补充 name（界面上也可用 title）",
            ));
        }
        if engines.is_empty() {
            problems.push(problem(
                "warning",
                "MISSING_ENGINE",
                "清单未声明 engines.boundlss",
                "engines.boundlss",
                &format!("按 >= {} 处理；建议显式声明，避免未来升级不兼容。", PLUGIN_RUNTIME_VERSION),
                "在 plugin.json 中加入 \"engines\": { \"boundlss\": \">=1.2.0\" }",
            ));
        } else {
            match engine_requirement_matches(&engines, (1, 2, 1)) {
                Ok(true) => {}
                Ok(false) => problems.push(problem(
                    "error",
                    "RUNTIME_UNSUPPORTED",
                    "需要更高版本的 boundlss",
                    &format!("engines.boundlss = {}", engines),
                    &format!("当前插件平台版本为 {}，不满足清单要求。", PLUGIN_RUNTIME_VERSION),
                    "升级 boundlss 到插件要求的版本，或改用兼容当前平台的清单",
                )),
                Err(err) => problems.push(problem(
                    "error",
                    "INVALID_ENGINE",
                    "engines.boundlss 格式无效",
                    &engines,
                    &err,
                    "使用 >=1.2.0、^1.2.0、~1.2.0 或 1.2.x 形式",
                )),
            }
        }
        if capabilities.is_empty() {
            problems.push(problem(
                "warning",
                "NO_CAPABILITIES",
                "没有声明任何能力",
                "capabilities",
                "插件仍可加载，但工具、提示词、钩子、UI 插槽、文件与网络 API 都会被能力门控拒绝。",
                "按需在 capabilities 中声明 tools / prompts / hooks / commands / ui.slot / fs.read / fs.write / http.fetch / shell / storage",
            ));
        }
        effective = capabilities.clone();
    } else {
        compat_mode = if m.kind == "dsh" { "legacy-dsh".to_string() } else { "legacy-native".to_string() };
        effective = LEGACY_CAPABILITIES.iter().map(|s| s.to_string()).collect();
        problems.push(problem(
            "warning",
            "LEGACY_MANIFEST",
            "旧版清单（兼容模式）",
            "manifestVersion: 2",
            "未声明 v2 capabilities / contributes；平台按 DSH/Cordis 兼容模式授予 tools、prompts、hooks、storage、fs.read、fs.write、http.fetch。",
            "如需 UI 插槽、能力门控、命令或结果渲染器，请升级为清单 v2",
        ));
    }
    V2Info {
        manifest_version,
        capabilities,
        effective,
        compat_mode,
        contributes,
        engines,
        problems,
    }
}

pub(crate) fn problem_json(p: &Problem) -> Json {
    Json::obj(vec![
        ("severity", jstr(p.severity)),
        ("code", jstr(p.code.clone())),
        ("title", jstr(p.title.clone())),
        ("missing", jstr(p.missing.clone())),
        ("reason", jstr(p.reason.clone())),
        ("fix", jstr(p.fix.clone())),
    ])
}

pub(crate) fn slot_json(s: &SlotDecl) -> Json {
    Json::obj(vec![
        ("id", jstr(s.id.clone())),
        ("title", jstr(s.title.clone())),
        ("icon", jstr_opt(&s.icon)),
        ("mode", jstr(s.mode.clone())),
    ])
}

pub(crate) fn contributes_json(c: &ContributesInfo) -> Json {
    let strs = |v: &[String]| Json::Arr(v.iter().map(|s| jstr(s.clone())).collect());
    let cmds = Json::Arr(
        c.commands
            .iter()
            .map(|cmd| {
                Json::obj(vec![
                    ("name", jstr(cmd.name.clone())),
                    ("title", jstr(cmd.title.clone())),
                    ("description", jstr(cmd.description.clone())),
                    ("icon", jstr_opt(&cmd.icon)),
                ])
            })
            .collect(),
    );
    let slots = |v: &[SlotDecl]| Json::Arr(v.iter().map(slot_json).collect());
    let renderers = Json::Arr(
        c.renderers
            .iter()
            .map(|r| {
                Json::obj(vec![
                    ("id", jstr(r.id.clone())),
                    ("tool", jstr(r.tool.clone())),
                    ("mode", jstr(r.mode.clone())),
                ])
            })
            .collect(),
    );
    Json::obj(vec![
        ("tools", strs(&c.tools)),
        ("prompts", strs(&c.prompts)),
        ("hooks", strs(&c.hooks)),
        ("commands", cmds),
        ("panels", slots(&c.panels)),
        ("settings", slots(&c.settings)),
        ("inputActions", slots(&c.input_actions)),
        ("renderers", renderers),
    ])
}

pub(crate) fn preflight_json(info: &V2Info) -> Json {
    let errors: Vec<&Problem> = info.problems.iter().filter(|p| p.severity == "error").collect();
    let warnings: Vec<&Problem> = info.problems.iter().filter(|p| p.severity != "error").collect();
    let missing: Vec<Json> = info
        .problems
        .iter()
        .filter(|p| p.severity == "error")
        .map(|p| jstr(p.missing.clone()))
        .collect();
    let summary = if errors.is_empty() {
        if warnings.is_empty() {
            "预检通过：清单与依赖完整，可直接植入".to_string()
        } else {
            let titles: Vec<&str> = warnings
                .iter()
                .map(|p| p.title.trim())
                .filter(|t| !t.is_empty())
                .collect();
            if titles.is_empty() {
                format!("预检通过：清单与依赖完整，可直接植入；另有 {} 条预检提示，不影响使用", warnings.len())
            } else {
                format!(
                    "预检通过：清单与依赖完整，可直接植入；另有 {} 条预检提示：{}，不影响使用",
                    warnings.len(),
                    titles.join("、")
                )
            }
        }
    } else {
        let missing_text = errors
            .iter()
            .map(|p| if p.missing.is_empty() { "必要声明".to_string() } else { p.missing.clone() })
            .collect::<Vec<_>>()
            .join("、");
        let reason_text = errors
            .iter()
            .map(|p| {
                if p.reason.is_empty() {
                    p.title.clone()
                } else {
                    format!("{}{}——{}", p.title, if p.missing.is_empty() { String::new() } else { format!("（{}）", p.missing) }, p.reason)
                }
            })
            .collect::<Vec<_>>()
            .join("；");
        format!("缺什么：{}；为什么不能装：{}", missing_text, reason_text)
    };
    Json::obj(vec![
        ("ok", Json::Bool(errors.is_empty())),
        ("installable", Json::Bool(errors.is_empty())),
        ("summary", jstr(summary)),
        ("missing", Json::Arr(missing)),
        ("problems", Json::Arr(info.problems.iter().map(problem_json).collect())),
        ("errorCount", Json::Num(errors.len() as f64)),
        ("warningCount", Json::Num(warnings.len() as f64)),
    ])
}

pub(crate) fn v2_info_json(info: &V2Info) -> Vec<(&'static str, Json)> {
    vec![
        ("manifestVersion", Json::Num(info.manifest_version as f64)),
        ("compatMode", jstr(info.compat_mode.clone())),
        ("capabilities", Json::Arr(info.capabilities.iter().map(|s| jstr(s.clone())).collect())),
        ("effectiveCapabilities", Json::Arr(info.effective.iter().map(|s| jstr(s.clone())).collect())),
        ("contributes", contributes_json(&info.contributes)),
        ("engines", Json::obj(vec![("boundlss", jstr_opt(&info.engines))])),
        ("preflight", preflight_json(info)),
        ("runtimeVersion", jstr(PLUGIN_RUNTIME_VERSION)),
    ]
}

pub(crate) fn pjson_present(dir: &Path) -> bool {
    dir.join("plugin.json").exists()
}

pub(crate) fn entry_from_exports(pkg: &Json) -> Option<String> {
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
pub(crate) struct Compat {
    pub(crate) ok: bool,
    pub(crate) entry_exists: bool,
    pub(crate) shimmed: Vec<String>,
    pub(crate) unsupported: Vec<(String, String)>,
}

pub(crate) fn supported_specifier(spec: &str) -> bool {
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

pub(crate) fn normalize_shim_name(spec: &str) -> String {
    let s = spec.strip_prefix("node:").unwrap_or(spec);
    format!("node:{}", s)
}

pub(crate) fn is_relative_spec(spec: &str) -> bool {
    spec.starts_with("./") || spec.starts_with("../") || spec == "." || spec == ".."
}

pub(crate) fn extract_specifiers(src: &str) -> Vec<String> {
    return crate::converter::extract_specifier_list(src);
    #[allow(unreachable_code)]
    let mut out: Vec<String> = Vec::new();
    #[allow(unreachable_code)]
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

pub(crate) fn read_quoted(s: &str) -> Option<String> {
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

pub(crate) fn resolve_relative(base_dir: &Path, spec: &str) -> Option<PathBuf> {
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

pub(crate) fn scan_compat(dir: &Path, m: &Manifest) -> Compat {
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
            || crate::converter::looks_like_commonjs_only(&src)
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

pub(crate) fn stat_mtime_ms(path: &Path) -> i64 {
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

pub(crate) fn history_root() -> PathBuf {
    plugins_dir().join(".history")
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub(crate) fn backup_plugin_dir(id: &str, note: &str) -> Result<Option<(String, String)>, String> {
    let target = plugins_dir().join(id);
    if !target.is_dir() {
        return Ok(None);
    }
    let version = inspect_plugin_dir(&target, Some(id))
        .map(|(_, v)| v.str_field("version"))
        .unwrap_or_else(|| "0.0.0".to_string());
    let root = history_root().join(id);
    fs::create_dir_all(&root).map_err(|e| format!("无法创建插件历史目录：{}", e))?;
    let stamp = now_ms();
    let mut backup_id = format!("{}-{}", stamp, sanitize_id(&version));
    let mut seq = 1u32;
    while root.join(&backup_id).exists() {
        seq += 1;
        backup_id = format!("{}-{}-{}", stamp, sanitize_id(&version), seq);
    }
    let tmp = root.join(format!("_tmp_{}", backup_id));
    if tmp.exists() {
        let _ = fs::remove_dir_all(&tmp);
    }
    copy_plugin_tree(&target, &tmp).map_err(|e| format!("备份旧版本失败：{}", e))?;
    let meta = Json::obj(vec![
        ("backupId", jstr(backup_id.clone())),
        ("version", jstr(version.clone())),
        ("note", jstr(note.to_string())),
        ("createdAt", Json::Num(stamp as f64)),
    ]);
    fs::write(tmp.join(".boundlss-backup.json"), json::to_string(&meta))
        .map_err(|e| format!("写入备份元数据失败：{}", e))?;
    let dest = root.join(&backup_id);
    if let Err(e) = fs::rename(&tmp, &dest) {
        let _ = fs::remove_dir_all(&tmp);
        return Err(format!("保存旧版本备份失败：{}", e));
    }
    prune_history(id, MAX_HISTORY_PER_PLUGIN);
    Ok(Some((backup_id, version)))
}

pub(crate) fn history_entries(id: &str) -> Vec<Json> {
    let root = history_root().join(id);
    let mut out: Vec<Json> = Vec::new();
    if let Ok(rd) = fs::read_dir(&root) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('_') || name.starts_with('.') {
                continue;
            }
            let p = entry.path();
            if !p.is_dir() {
                continue;
            }
            let meta = read_json_file(&p.join(".boundlss-backup.json"));
            let version = meta
                .as_ref()
                .map(|m| field_str(m, "version"))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    inspect_plugin_dir(&p, Some(id))
                        .map(|(_, v)| v.str_field("version"))
                        .unwrap_or_else(|| "0.0.0".to_string())
                });
            let created_at = meta
                .as_ref()
                .map(|m| m.int_field("createdAt", 0))
                .unwrap_or(0);
            let note = meta
                .as_ref()
                .map(|m| field_str(m, "note"))
                .unwrap_or_default();
            out.push(Json::obj(vec![
                ("backupId", jstr(name.clone())),
                ("version", jstr(version)),
                ("createdAt", Json::Num(created_at as f64)),
                ("note", jstr(note)),
            ]));
        }
    }
    out.sort_by(|a, b| b.str_field("backupId").cmp(&a.str_field("backupId")));
    out
}

pub(crate) fn prune_history(id: &str, keep: usize) {
    let root = history_root().join(id);
    let mut dirs: Vec<(String, PathBuf)> = Vec::new();
    if let Ok(rd) = fs::read_dir(&root) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('_') || name.starts_with('.') {
                continue;
            }
            let p = entry.path();
            if p.is_dir() {
                dirs.push((name, p));
            }
        }
    }
    dirs.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in dirs.into_iter().skip(keep) {
        let _ = fs::remove_dir_all(path);
    }
}

pub(crate) fn plugin_json(id: &str, m: &Manifest, dir: &Path, raw: &Json, compat: &Compat) -> Json {
    let icon = {
        let raw_icon = m.icon.trim().trim_start_matches("./").replace('\\', "/");
        if !raw_icon.is_empty()
            && !raw_icon.contains("..")
            && dir.join(&raw_icon).is_file()
        {
            raw_icon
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
    let v2 = extract_v2_info(dir, m, raw, compat);
    let mut items = vec![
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
    ];
    items.extend(v2_info_json(&v2));
    let history = history_entries(id);
    items.push(("history", Json::Arr(history.clone())));
    items.push(("backupCount", Json::Num(history.len() as f64)));
    if let Ok(text) = fs::read_to_string(dir.join(".boundlss-convert.json")) {
        if let Ok(meta) = json::parse(&text) {
            items.push(("conversion", meta));
        }
    }
    Json::obj(items)
}

pub(crate) fn inspect_plugin_dir(dir: &Path, id_override: Option<&str>) -> Option<(String, Json)> {
    let (m, raw) = manifest_for_dir(dir, id_override)?;
    let compat = scan_compat(dir, &m);
    let value = plugin_json(&m.id, &m, dir, &raw, &compat);
    Some((m.id, value))
}

// ---------------------------------------------------------------------------
// API handlers
// ---------------------------------------------------------------------------

pub fn handle_api(path: &str, payload: &Json) -> Result<Json, String> {
    ensure_dirs()?;
    match path {
        "/api/plugins/list" => list_plugins(),
        "/api/plugins/preflight" => preflight_plugin(payload),
        "/api/plugins/install" => install_plugin(payload),
        "/api/plugins/upgrade" => upgrade_plugin(payload),
        "/api/plugins/upgrade-workspace" => prepare_upgrade_workspace(payload),
        "/api/plugins/rollback" => rollback_plugin(payload),
        "/api/plugins/remove" => remove_plugin(payload),
        "/api/plugins/examples" => list_examples(),
        "/api/plugins/install-example" => install_example(payload),
        "/api/plugins/install-template" => install_template(payload),
        "/api/plugins/scan-dsh" => scan_dsh(payload),
        "/api/plugins/sandbox/fs" => sandbox_fs(payload),
        p if p.starts_with("/api/plugins/dsh/") => return crate::dsh::handle_api(p, payload),
        _ => Err("插件接口不存在".to_string()),
    }
}

pub(crate) fn err_obj(msg: &str) -> Json {
    Json::obj(vec![
        ("ok", Json::Bool(false)),
        ("error", jstr(if msg.is_empty() { "插件操作失败" } else { msg })),
    ])
}

pub(crate) fn list_plugins() -> Result<Json, String> {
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
        ("runtimeVersion", jstr(PLUGIN_RUNTIME_VERSION)),
        ("plugins", Json::Arr(items)),
    ]))
}

pub(crate) fn preflight_failure_message(value: &Json) -> String {
    let preflight = value.get("preflight");
    let summary = preflight.map(|p| p.str_field("summary")).unwrap_or_default();
    let mut lines: Vec<String> = Vec::new();
    if let Some(p) = preflight {
        if let Some(arr) = p.get("problems").and_then(|x| x.as_array()) {
            for item in arr {
                if item.str_field("severity") == "error" {
                    let missing = item.str_field("missing");
                    let reason = item.str_field("reason");
                    lines.push(format!(
                        "· 缺 {}：{}",
                        if missing.is_empty() { item.str_field("title") } else { missing },
                        if reason.is_empty() { item.str_field("title") } else { reason }
                    ));
                }
            }
        }
    }
    if lines.is_empty() {
        return if summary.is_empty() { "预检未通过，不能安装".to_string() } else { summary };
    }
    format!(
        "{}\n{}",
        if summary.is_empty() { "预检未通过，不能安装".to_string() } else { summary },
        lines.join("\n")
    )
}

pub(crate) fn preflight_plugin(payload: &Json) -> Result<Json, String> {
    let source_raw = field_str(payload, "source");
    if source_raw.is_empty() {
        return Err("请选择要预检的插件文件夹".to_string());
    }
    let source = expand_source_path(&source_raw);
    if !source.is_dir() {
        return Err(format!("插件文件夹不存在：{}", source_raw));
    }
    let source_canon = fs::canonicalize(&source).map_err(|e| format!("无法访问插件文件夹：{}", e))?;
    let (manifest, raw) = match manifest_for_dir(&source_canon, None) {
        Some(v) => v,
        None => {
            // 没有清单文件的普通 JS 文件夹：返回结构化预检 + Rust 转换计划。
            let plan = crate::converter::analyze_source_json(&source_canon)?;
            let preflight = Json::obj(vec![
                ("ok", Json::Bool(false)),
                ("installable", Json::Bool(false)),
                ("summary", jstr("该文件夹不是标准插件（缺少 package.json / plugin.json），可由 Rust 转换工具自动转换后植入")),
                ("missing", Json::Arr(Vec::new())),
                ("problems", Json::Arr(Vec::new())),
                ("errorCount", Json::Num(1.0)),
                ("warningCount", Json::Num(0.0)),
            ]);
            return Ok(Json::obj(vec![
                ("ok", Json::Bool(true)),
                ("id", jstr(plan.str_field("id"))),
                ("name", jstr(plan.str_field("name"))),
                ("entry", jstr(plan.str_field("entry"))),
                ("preflight", preflight),
                ("installed", Json::Bool(false)),
                ("sourcePath", jstr(source_canon.to_string_lossy().to_string())),
                ("conversionPlan", plan),
                ("needsConversion", Json::Bool(true)),
            ]));
        }
    };
    let compat = scan_compat(&source_canon, &manifest);
    let mut value = plugin_json(&manifest.id, &manifest, &source_canon, &raw, &compat);
    let id = manifest.id.clone();
    let plan = crate::converter::analyze_source_json(&source_canon).ok();
    if let Json::Obj(items) = &mut value {
        items.push(("ok".to_string(), Json::Bool(true)));
        items.push(("sourcePath".to_string(), jstr(source_canon.to_string_lossy().to_string())));
        items.push(("installed".to_string(), Json::Bool(plugins_dir().join(&id).is_dir())));
        if let Some(p) = plan {
            items.push(("conversionPlan".to_string(), p));
        }
    }
    Ok(value)
}

pub(crate) fn expand_source_path(raw: &str) -> PathBuf {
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

pub(crate) fn install_plugin(payload: &Json) -> Result<Json, String> {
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
    let (manifest, raw) = manifest_for_dir(&source_canon, None)
        .ok_or_else(|| "该文件夹不是有效插件：缺少 package.json 或 plugin.json".to_string())?;
    let compat = scan_compat(&source_canon, &manifest);
    let preflight = plugin_json(&manifest.id, &manifest, &source_canon, &raw, &compat);
    let installable = preflight
        .get("preflight")
        .map(|p| p.bool_field("installable"))
        .unwrap_or(false);
    if !installable {
        return Err(format!(
            "{}\n提示：安装/扫描流程会自动调用核心转换内核识别并转换为可用插件后再植入。",
            preflight_failure_message(&preflight)
        ));
    }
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
    let mut previous_version = String::new();
    let mut backup_id = String::new();
    if target.exists() {
        let prev_meta = inspect_plugin_dir(&target, Some(&id));
        previous_version = prev_meta.map(|(_, v)| v.str_field("version")).unwrap_or_default();
        match backup_plugin_dir(&id, "升级前自动备份") {
            Ok(Some((bid, _ver))) => backup_id = bid,
            Ok(None) => {}
            Err(e) => {
                let _ = fs::remove_dir_all(&tmp);
                return Err(e);
            }
        }
        if let Err(e) = fs::remove_dir_all(&target) {
            let _ = fs::remove_dir_all(&tmp);
            return Err(format!("无法替换已存在的插件：{}", e));
        }
    }
    if let Err(e) = fs::rename(&tmp, &target) {
        let _ = fs::remove_dir_all(&tmp);
        // 原子替换失败时把旧版本恢复回来。
        if !backup_id.is_empty() {
            let backup = history_root().join(&id).join(&backup_id);
            if backup.is_dir() {
                let _ = copy_plugin_tree(&backup, &target);
            }
        }
        return Err(format!("写入插件目录失败：{}", e));
    }
    let (_, mut value) = inspect_plugin_dir(&target, Some(&id))
        .ok_or_else(|| "安装后的插件清单无法读取".to_string())?;
    if let Json::Obj(items) = &mut value {
        items.push(("ok".to_string(), Json::Bool(true)));
        items.push(("installed".to_string(), Json::Bool(true)));
        if !backup_id.is_empty() {
            items.push(("backupId".to_string(), jstr(backup_id.clone())));
        }
        if !previous_version.is_empty() {
            items.push(("previousVersion".to_string(), jstr(previous_version.clone())));
        }
    }
    Ok(value)
}

/// Creates a writable staging copy of an installed plugin for the workspace AI.
/// The AI edits only this copy inside its workspace; once it finishes, the desktop
/// client preflights the copy and calls `/api/plugins/upgrade` to install it with
/// the normal backup + activation rollback protection.
pub(crate) fn prepare_upgrade_workspace(payload: &Json) -> Result<Json, String> {
    let id = field_str(payload, "id");
    if !valid_id(&id) {
        return Err("插件标识不合法".to_string());
    }
    let target = plugins_dir().join(&id);
    if !target.is_dir() {
        return Err(format!("插件「{}」尚未安装", id));
    }
    let (_, info) = inspect_plugin_dir(&target, Some(&id))
        .ok_or_else(|| "插件清单无法读取".to_string())?;
    let root = data_base().join("plugin-upgrade-workspaces").join(&id);
    if root.exists() {
        fs::remove_dir_all(&root).map_err(|e| format!("无法清理旧的升级工作区：{}", e))?;
    }
    fs::create_dir_all(&root).map_err(|e| format!("无法创建升级工作区：{}", e))?;
    if let Err(e) = copy_plugin_tree(&target, &root) {
        let _ = fs::remove_dir_all(&root);
        return Err(format!("复制插件到升级工作区失败：{}", e));
    }
    let name = {
        let n = info.str_field("name");
        if n.is_empty() { id.clone() } else { n }
    };
    let version = {
        let v = info.str_field("version");
        if v.is_empty() { "0.0.0".to_string() } else { v }
    };
    let workspace_folder = root.to_string_lossy().to_string();
    let workspace_name = format!("插件 AI 升级 · {}", name);
    let mut items = vec![
        ("ok", Json::Bool(true)),
        ("id", jstr(id.clone())),
        ("name", jstr(name.clone())),
        ("version", jstr(version)),
        ("workspaceFolder", jstr(workspace_folder)),
        ("workspaceName", jstr(workspace_name)),
        ("runtimeVersion", jstr(PLUGIN_RUNTIME_VERSION.to_string())),
    ];
    if let Some(v) = info.get("preflight") {
        items.push(("preflight", v.clone()));
    }
    if let Some(v) = info.get("compat") {
        items.push(("compat", v.clone()));
    }
    if let Some(v) = info.get("manifestVersion") {
        items.push(("manifestVersion", v.clone()));
    }
    if let Some(v) = info.get("compatMode") {
        items.push(("compatMode", v.clone()));
    }
    if let Some(v) = info.get("description") {
        items.push(("description", v.clone()));
    }
    Ok(Json::obj(items))
}

pub(crate) fn upgrade_plugin(payload: &Json) -> Result<Json, String> {
    let source_raw = field_str(payload, "source");
    if source_raw.is_empty() {
        return Err("请选择升级来源插件文件夹".to_string());
    }
    let source = expand_source_path(&source_raw);
    if !source.is_dir() {
        return Err(format!("插件文件夹不存在：{}", source_raw));
    }
    let source_canon = fs::canonicalize(&source).map_err(|e| format!("无法访问插件文件夹：{}", e))?;
    let (manifest, _raw) = manifest_for_dir(&source_canon, None)
        .ok_or_else(|| "该文件夹不是有效插件：缺少 package.json 或 plugin.json".to_string())?;
    let target = plugins_dir().join(&manifest.id);
    if !target.is_dir() {
        return Err(format!("插件「{}」尚未安装，请先植入", manifest.id));
    }
    let payload_replace = Json::obj(vec![
        ("source", jstr(source_raw.clone())),
        ("replace", Json::Bool(true)),
    ]);
    install_plugin(&payload_replace)
}

pub(crate) fn copy_plugin_tree(src: &Path, dst: &Path) -> Result<(), String> {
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

pub(crate) fn remove_plugin(payload: &Json) -> Result<Json, String> {
    let id = field_str(payload, "id");
    if !valid_id(&id) {
        return Err("插件标识不合法".to_string());
    }
    let target = plugins_dir().join(&id);
    if !target.is_dir() {
        return Err(format!("插件不存在：{}", id));
    }
    fs::remove_dir_all(&target).map_err(|e| format!("移除插件失败：{}", e))?;
    let history = history_root().join(&id);
    if history.is_dir() {
        let _ = fs::remove_dir_all(&history);
    }
    Ok(Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("id", jstr(id)),
    ]))
}

pub(crate) fn rollback_plugin(payload: &Json) -> Result<Json, String> {
    let id = field_str(payload, "id");
    if !valid_id(&id) {
        return Err("插件标识不合法".to_string());
    }
    let target = plugins_dir().join(&id);
    if !target.is_dir() {
        return Err(format!("插件不存在：{}", id));
    }
    let requested = field_str(payload, "backupId");
    let entries = history_entries(&id);
    let chosen = if requested.is_empty() {
        entries.first().cloned()
    } else {
        entries
            .iter()
            .find(|e| e.str_field("backupId") == requested)
            .cloned()
    };
    let Some(chosen) = chosen else {
        return Err("没有可回滚的历史版本；升级或覆盖植入时会自动保留旧版本".to_string());
    };
    let backup_id = chosen.str_field("backupId");
    let restored_from = chosen.str_field("version");
    let root = history_root().join(&id);
    let backup_path = root.join(&backup_id);
    if !backup_path.is_dir() {
        return Err(format!("历史版本不存在：{}", backup_id));
    }
    let current_version = inspect_plugin_dir(&target, Some(&id))
        .map(|(_, v)| v.str_field("version"))
        .unwrap_or_default();
    // 先把当前版本备份起来，这样回滚本身也可以再回退。
    let _ = backup_plugin_dir(&id, "回滚前自动备份");
    let tmp = plugins_dir().join(format!("_tmp_rollback_{}_{}", id, std::process::id()));
    if tmp.exists() {
        let _ = fs::remove_dir_all(&tmp);
    }
    copy_plugin_tree(&backup_path, &tmp).map_err(|e| format!("读取历史版本失败：{}", e))?;
    let _ = fs::remove_file(tmp.join(".boundlss-backup.json"));
    let old = plugins_dir().join(format!("_old_rollback_{}_{}", id, std::process::id()));
    if old.exists() {
        let _ = fs::remove_dir_all(&old);
    }
    if let Err(e) = fs::rename(&target, &old) {
        let _ = fs::remove_dir_all(&tmp);
        return Err(format!("无法暂存当前版本：{}", e));
    }
    if let Err(e) = fs::rename(&tmp, &target) {
        let _ = fs::rename(&old, &target);
        let _ = fs::remove_dir_all(&tmp);
        return Err(format!("回滚写入失败：{}", e));
    }
    let _ = fs::remove_dir_all(&old);
    // 选中的历史备份已经被恢复为当前版本；删掉它避免重复回滚。
    let _ = fs::remove_dir_all(&backup_path);
    prune_history(&id, MAX_HISTORY_PER_PLUGIN);
    let (_, mut value) = inspect_plugin_dir(&target, Some(&id))
        .ok_or_else(|| "回滚后的插件清单无法读取".to_string())?;
    if let Json::Obj(items) = &mut value {
        items.push(("ok".to_string(), Json::Bool(true)));
        items.push(("restoredFrom".to_string(), jstr(restored_from.clone())));
        items.push(("replacedVersion".to_string(), jstr(current_version)));
    }
    Ok(value)
}

pub(crate) fn has_dsh_marker(dir: &Path) -> bool {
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

pub(crate) fn scan_dsh(_payload: &Json) -> Result<Json, String> {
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
        if canon.starts_with(&installed_canon) || !seen.insert(canon.clone()) {
            return;
        }
        if let Some((id, mut value)) = inspect_plugin_dir(dir, None) {
            let installed = installed_root.join(&id).is_dir();
            let installable = value
                .get("preflight")
                .map(|p| p.bool_field("installable"))
                .unwrap_or(false);
            let plan = if !installable {
                crate::converter::analyze_source_json(&canon).ok()
            } else {
                None
            };
            if let Json::Obj(items) = &mut value {
                items.push(("sourcePath".to_string(), jstr(dir.to_string_lossy().to_string())));
                items.push(("installed".to_string(), Json::Bool(installed)));
                if let Some(p) = plan {
                    items.push(("conversionPlan".to_string(), p));
                }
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

pub(crate) const EXAMPLE_ID: &str = "boundlss-text-kit";
pub(crate) const EXAMPLE_PACKAGE: &str = r##"{
  "manifestVersion": 2,
  "id": "boundlss-text-kit",
  "name": "文本工具箱",
  "version": "1.2.0",
  "description": "官方示例：文本统计与时间戳转换，演示清单 v2 的工具、提示词与 Config 表单。",
  "icon": "icon.svg",
  "entry": "index.js",
  "engines": { "boundlss": ">=1.2.0" },
  "capabilities": ["tools", "prompts"],
  "contributes": {
    "tools": ["text_inspect", "timestamp_convert"],
    "prompts": ["boundlss-text-kit"]
  }
}
"##;
pub(crate) const EXAMPLE_INDEX: &str = r##"// 官方示例：文本工具箱（清单 v2）
// 演示 Config 表单、tools 能力门控、contributes 声明与提示词扩展。
export const name = "boundlss-text-kit";

export const Config = {
  toUI() {
    return {
      type: "object",
      fields: [
        { key: "maxPreview", type: "number", default: 180, hasDefault: true, description: "文本预览最多显示的字符数（大于 20 生效）", required: false },
        { key: "addPrompt", type: "boolean", default: true, hasDefault: true, description: "是否向系统提示词加入插件说明", required: false }
      ]
    };
  },
  resolve(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    const preview = Number(src.maxPreview);
    return {
      maxPreview: Number.isFinite(preview) && preview > 20 ? preview : 180,
      addPrompt: src.addPrompt !== false
    };
  }
};

export function apply(ctx, config) {
  const cfg = config || {};
  const maxPreview = Number(cfg.maxPreview) > 20 ? Number(cfg.maxPreview) : 180;

  ctx.tools.register({
    name: "text_inspect",
    description: "统计一段文本的字符数、行数、英文词与中文字符数，可选择附带前若干字符的预览。",
    parameters: {
      text: { type: "string", description: "要统计的文本内容", required: true },
      preview: { type: "boolean", description: "是否附带文本预览" }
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
  });

  ctx.tools.register({
    name: "timestamp_convert",
    description: "在 Unix 时间戳（10 位秒或 13 位毫秒）与本地时间/ISO 时间之间互相转换。",
    parameters: {
      value: { type: "string", description: "Unix 时间戳（秒/毫秒）或可解析的日期字符串", required: true }
    },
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
  });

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
pub(crate) const EXAMPLE_ICON: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#111111"/><path d="M20 21h24v5H20zm0 11h24v5H20zm0 11h15v5H20z" fill="#ffffff"/></svg>
"##;

pub(crate) const HTTPS_EXAMPLE_ID: &str = "boundlss-https-query";
pub(crate) const HTTPS_EXAMPLE_PACKAGE: &str = r##"{
  "manifestVersion": 2,
  "id": "boundlss-https-query",
  "name": "HTTPS 查询",
  "version": "1.2.0",
  "description": "官方示例：声明 http.fetch 与 ui.slot 能力，把 HTTPS GET 封装成工具，并在右侧面板与设置页提供交互视图。",
  "icon": "icon.svg",
  "entry": "index.js",
  "engines": { "boundlss": ">=1.2.0" },
  "capabilities": ["tools", "http.fetch", "ui.slot", "storage"],
  "contributes": {
    "tools": ["https_query"],
    "panels": [
      { "id": "query-panel", "title": "HTTPS 查询", "icon": "globe", "mode": "interactive" }
    ],
    "settings": [
      { "id": "query-settings", "title": "HTTPS 查询", "icon": "globe", "mode": "interactive" }
    ]
  }
}
"##;
pub(crate) const HTTPS_EXAMPLE_INDEX: &str = r##"// 官方示例：HTTPS 查询（清单 v2）
// 演示 http.fetch 能力门控、工具注册、右侧面板交互视图、设置页卡片。
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function apply(ctx) {
  ctx.tools.register({
    name: 'https_query',
    description: '向 HTTPS 地址发送 GET 请求，返回状态码、Content-Type 与文本预览。只允许 https:// 地址。',
    parameters: {
      url: { type: 'string', description: '完整的 https:// URL', required: true },
      maxChars: { type: 'number', description: '最多返回字符数，默认 4000' }
    },
    async execute(args) {
      const url = String((args && args.url) || '').trim();
      if (!/^https:\/\//i.test(url)) throw new Error('只允许 https:// 地址');
      const res = await ctx.http.fetch(url, { method: 'GET' });
      const text = await res.text();
      const limit = Math.max(200, Math.min(20000, Number(args && args.maxChars) || 4000));
      return {
        ok: !!res.ok,
        status: res.status,
        url,
        contentType: (res.headers && res.headers.get && res.headers.get('content-type')) || '',
        preview: text.length > limit ? text.slice(0, limit) + '\n…（已截断）' : text
      };
    }
  });

  ctx.ui.panel({
    id: 'query-panel',
    title: 'HTTPS 查询',
    icon: 'globe',
    mode: 'interactive',
    order: 60,
    render(view) {
      const d = view.data || {};
      const url = esc(d.url || 'https://httpbin.org/get');
      return '<div class="plugin-slot-inner">'
        + '<p class="plugin-slot-note">只允许 https:// 请求；由平台代理转发，受 <code>http.fetch</code> 能力门控。</p>'
        + '<label class="plugin-slot-field"><span>目标 URL</span><input type="text" data-plugin-field="url" value="' + url + '" placeholder="https://httpbin.org/get" spellcheck="false"></label>'
        + '<div class="plugin-slot-actions"><button type="button" class="btn btn-primary btn-sm" data-plugin-action="run">发送 GET</button></div>'
        + (d.at ? '<div class="plugin-slot-meta">' + esc(d.at) + ' · HTTP ' + esc(d.status) + ' · ' + esc(d.contentType || 'text/plain') + '</div>' : '')
        + (d.preview ? '<pre class="plugin-slot-pre">' + esc(d.preview) + '</pre>' : '<div class="plugin-slot-empty">填写一个 HTTPS 地址后发送请求，结果会显示在这里。</div>')
        + '</div>';
    },
    async onAction(action, payload, view) {
      if (action !== 'run') return;
      const url = String((view.fields && view.fields.url) || '').trim();
      if (!/^https:\/\//i.test(url)) throw new Error('只允许 https:// 地址');
      const res = await ctx.http.fetch(url, { method: 'GET' });
      const text = await res.text();
      view.setData({
        url,
        status: res.status,
        ok: !!res.ok,
        contentType: (res.headers && res.headers.get && res.headers.get('content-type')) || '',
        preview: text.slice(0, 4000),
        at: new Date().toLocaleString()
      });
    }
  });

  ctx.ui.settings({
    id: 'query-settings',
    title: 'HTTPS 查询',
    icon: 'globe',
    mode: 'interactive',
    order: 40,
    render(view) {
      const d = view.data || {};
      return '<div class="plugin-slot-inner">'
        + '<p class="plugin-slot-note">这是设置页卡片插槽：插件可以在设置里提供独立交互视图。</p>'
        + (ctx.storage.get('lastUrl') ? '<div class="plugin-slot-meta">上次查询：' + esc(ctx.storage.get('lastUrl')) + '</div>' : '')
        + (d.status ? '<div class="plugin-slot-meta">连通性：HTTP ' + esc(d.status) + '</div>' : '')
        + '<div class="plugin-slot-actions"><button type="button" class="btn btn-sm" data-plugin-action="check">测试连接</button></div>'
        + '</div>';
    },
    async onAction(action, payload, view) {
      if (action !== 'check') return;
      const res = await ctx.http.fetch('https://httpbin.org/get', { method: 'GET' });
      ctx.storage.set('lastUrl', 'https://httpbin.org/get');
      view.setData({ status: res.status });
    }
  });
}
"##;
pub(crate) const HTTPS_EXAMPLE_ICON: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#1f6feb"/><circle cx="32" cy="32" r="15" fill="none" stroke="#ffffff" stroke-width="3"/><path d="M17 32h30M32 17c6 5 6 25 0 30M32 17c-6 5-6 25 0 30" fill="none" stroke="#ffffff" stroke-width="2.2"/></svg>
"##;

pub(crate) const REPORT_EXAMPLE_ID: &str = "boundlss-workspace-report";
pub(crate) const REPORT_EXAMPLE_PACKAGE: &str = r##"{
  "manifestVersion": 2,
  "id": "boundlss-workspace-report",
  "name": "工作区报告",
  "version": "1.2.0",
  "description": "官方示例：读取当前工作区资料与会话统计，生成报告工具、右侧只读面板、设置卡片、输入区动作、/report 命令和自定义结果渲染器。",
  "icon": "icon.svg",
  "entry": "index.js",
  "engines": { "boundlss": ">=1.2.0" },
  "capabilities": ["tools", "prompts", "hooks", "commands", "ui.slot", "storage"],
  "contributes": {
    "tools": ["workspace_report"],
    "prompts": ["workspace-report"],
    "hooks": ["tools/post-execute"],
    "commands": [
      { "name": "report", "title": "工作区报告", "description": "把工作区报告提示词放入输入框", "icon": "fileText" }
    ],
    "panels": [
      { "id": "report-panel", "title": "工作区报告", "icon": "fileText", "mode": "readonly" }
    ],
    "settings": [
      { "id": "report-settings", "title": "工作区报告", "icon": "fileText", "mode": "interactive" }
    ],
    "inputActions": [
      { "id": "quick-report", "title": "工作区报告", "icon": "fileText", "mode": "interactive" }
    ],
    "renderers": [
      { "id": "report-card", "tool": "workspace_report", "mode": "interactive" }
    ]
  }
}
"##;
pub(crate) const REPORT_EXAMPLE_INDEX: &str = r##"// 官方示例：工作区报告（清单 v2）
// 演示工具 / 提示词 / 钩子 / 右侧只读面板 / 设置页卡片 / 输入区动作 / 斜杠命令 / 结果渲染器。
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function apply(ctx) {
  const buildReport = () => {
    const ws = ctx.host.currentWorkspace();
    const session = ctx.host.currentSession();
    const includeSession = ctx.storage.get('includeSession', true) !== false;
    const files = (ws.files || []).map((f) => ({
      name: f.name || '未命名资料',
      size: Number(f.size) || 0,
      chars: Number(f.chars) || 0
    }));
    const totalChars = files.reduce((n, f) => n + f.chars, 0);
    const report = {
      title: '工作区报告',
      generatedAt: new Date().toLocaleString(),
      workspace: { id: ws.id || '', name: ws.name || '未命名工作区', description: ws.description || '', folderPath: ws.folderPath || '' },
      fileCount: files.length,
      totalChars,
      files,
      messageCount: includeSession ? Number(session.messageCount) || 0 : 0,
      includeSession
    };
    report.markdown = [
      '# ' + report.title + ' · ' + report.workspace.name,
      '',
      '- 生成时间：' + report.generatedAt,
      '- 工作区说明：' + (report.workspace.description || '（未填写）'),
      '- 工作区目录：' + (report.workspace.folderPath || '（未绑定）'),
      '- 资料数量：' + report.fileCount + ' 个，共 ' + report.totalChars + ' 字符',
      report.includeSession ? '- 当前会话消息：' + report.messageCount + ' 条' : '- 当前会话消息：已按设置隐藏',
      '',
      '## 资料清单',
      files.length ? files.map((f, i) => (i + 1) + '. ' + f.name + ' — ' + f.chars + ' 字符 / ' + f.size + ' 字节').join('\n') : '（工作区还没有资料）'
    ].join('\n');
    return report;
  };

  ctx.tools.register({
    name: 'workspace_report',
    description: '统计当前工作区的资料数量、字符数与当前会话消息数，生成可直接展示或粘贴的 Markdown 报告。',
    parameters: {
      format: { type: 'string', enum: ['json', 'markdown'], description: '返回结构化数据或附带 Markdown 文本，默认 json' }
    },
    async execute(args) {
      const report = buildReport();
      if (args && args.format === 'markdown') report.text = report.markdown;
      return report;
    }
  });

  ctx.systemPrompt.section({
    name: 'workspace-report',
    order: 840,
    text: '插件「工作区报告」已启用：用户需要汇总当前工作区资料、统计资料数量或生成报告时，优先调用 workspace_report 工具；结果会在界面中用插件自定义渲染器展示。',
    interpolate: false
  });

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next();
    if (exec && exec.name === 'workspace_report' && decision && decision.kind === 'accept') {
      const before = Array.isArray(decision.content) ? decision.content.map((b) => (b && b.text) || '').join('') : '';
      return { ...decision, content: [{ type: 'text', text: before + '\n[工作区报告] 可在任务面板的「工作区报告」标签页查看只读统计视图。' }] };
    }
    return decision;
  });

  ctx.commands.register({
    name: 'report',
    title: '工作区报告',
    description: '把工作区报告提示词放入输入框',
    icon: 'fileText',
    async run() {
      return { draft: '请调用 workspace_report 工具生成当前工作区报告，并总结资料结构。', toast: '已把工作区报告指令放入输入框' };
    }
  });

  // 只读视图：右侧任务面板 Tab（资料增删走宿主的原生操作，不经过插槽 onAction）
  ctx.ui.panel({
    id: 'report-panel',
    title: '工作区报告',
    icon: 'fileText',
    mode: 'readonly',
    order: 30,
    render() {
      const fmtBytes = (n) => {
        const v = Number(n) || 0;
        return v >= 1048576 ? (v / 1048576).toFixed(1) + ' MB' : v >= 1024 ? Math.round(v / 1024) + ' KB' : v + ' B';
      };
      const uploadIcon = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V4m0 0L7 9m5-5 5 5"/><path d="M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4"/></svg>';
      const trashIcon = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m-8 0 1 12a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1l1-12"/></svg>';
      const r = buildReport();
      const ws = ctx.host.currentWorkspace();
      const files = Array.isArray(ws.files) ? ws.files : [];
      const rows = files.length
        ? files.map((f) => {
            const name = String(f.name || '未命名资料');
            const isImage = !!f.isImage || /\.(png|jpe?g|webp|gif|bmp)$/i.test(name);
            const ext = (name.indexOf('.') >= 0 ? name.split('.').pop() : 'FILE').slice(0, 4).toUpperCase();
            const thumb = isImage && f.dataUrl
              ? '<img class="plugin-report-thumb" src="' + esc(f.dataUrl) + '" alt="" loading="lazy" decoding="async">'
              : '<span class="plugin-report-fileic">' + esc(isImage ? 'IMG' : ext) + '</span>';
            const meta = isImage ? '图片 · ' + fmtBytes(f.size) : (Number(f.chars) || 0) + ' 字符';
            return '<li class="plugin-report-row">'
              + '<span class="plugin-report-file">' + thumb
              + '<span class="plugin-report-filemeta"><span class="plugin-report-name">' + esc(name) + '</span>'
              + '<span class="plugin-report-meta">' + esc(meta) + '</span></span></span>'
              + '<button type="button" class="plugin-report-del" data-action="remove-workspace-file" data-id="' + esc(f.id || '') + '" title="移除资料" aria-label="移除资料 ' + esc(name) + '">' + trashIcon + '</button></li>';
          }).join('')
        : '<li class="plugin-report-empty">工作区还没有资料，点击下方按钮上传文件或图片</li>';
      return '<div class="plugin-slot-inner plugin-report-view">'
        + '<div class="plugin-report-head"><strong>' + esc(r.workspace.name) + '</strong><span class="plugin-slot-badge">只读视图</span></div>'
        + '<p class="plugin-slot-note">' + esc(r.workspace.description || '未填写工作区说明') + '</p>'
        + '<div class="plugin-stat-grid">'
        + '<div class="plugin-stat"><b>' + esc(r.fileCount) + '</b><span>资料</span></div>'
        + '<div class="plugin-stat"><b>' + esc(r.totalChars) + '</b><span>总字符</span></div>'
        + '<div class="plugin-stat"><b>' + esc(r.messageCount) + '</b><span>会话消息</span></div>'
        + '</div>'
        + '<div class="plugin-report-subrow"><span class="plugin-report-sub">资料清单</span><span class="plugin-report-count">' + esc(files.length) + ' 个</span></div>'
        + '<ul class="plugin-report-list">' + rows + '</ul>'
        + '<button type="button" class="plugin-report-upload" data-action="attach-workspace-file" title="上传文件或图片">'
        + '<span class="plugin-report-upload-ic">' + uploadIcon + '</span>'
        + '<span class="plugin-report-upload-text"><strong>上传文件或图片</strong><small>点击选择，或将文件拖到这里 · 支持文本与 PNG / JPG / WebP 图片</small></span>'
        + '</button>'
        + '<div class="plugin-slot-meta">生成于 ' + esc(r.generatedAt) + '</div></div>';
    }
  });

  // 交互视图：设置页卡片
  ctx.ui.settings({
    id: 'report-settings',
    title: '工作区报告',
    icon: 'fileText',
    mode: 'interactive',
    order: 30,
    render() {
      const checked = ctx.storage.get('includeSession', true) !== false;
      return '<div class="plugin-slot-inner">'
        + '<p class="plugin-slot-note">报告默认会统计当前会话消息数；可在这里关闭并保存到插件存储。</p>'
        + '<label class="plugin-slot-check"><input type="checkbox" data-plugin-field="includeSession" ' + (checked ? 'checked' : '') + '><span>报告中包含当前会话消息数</span></label>'
        + '<div class="plugin-slot-actions"><button type="button" class="btn btn-sm btn-primary-soft" data-plugin-action="save">保存偏好</button></div>'
        + '</div>';
    },
    async onAction(action, payload, view) {
      if (action !== 'save') return;
      const include = !!(view.fields && view.fields.includeSession);
      ctx.storage.set('includeSession', include);
      view.setData({ saved: include, at: new Date().toLocaleString() });
      return { toast: include ? '报告将包含会话消息数' : '报告已隐藏会话消息数' };
    }
  });

  // 交互视图：输入区动作
  ctx.ui.inputAction({
    id: 'quick-report',
    title: '工作区报告',
    icon: 'fileText',
    mode: 'interactive',
    async run() {
      const r = buildReport();
      return {
        draft: '请调用 workspace_report 工具生成当前工作区报告，并总结资料结构。',
        toast: '已放入报告指令 · 当前工作区 ' + r.fileCount + ' 个资料'
      };
    }
  });

  // 结果渲染器：自定义工具结果卡片
  ctx.ui.renderer({
    id: 'report-card',
    tool: 'workspace_report',
    mode: 'interactive',
    render(view) {
      const r = view && view.value && typeof view.value === 'object' ? view.value : {};
      const files = Array.isArray(r.files) ? r.files : [];
      return '<div class="plugin-renderer">'
        + '<div class="plugin-renderer-head"><strong>' + esc(r.title || '工作区报告') + '</strong><span class="plugin-slot-badge">' + esc(r.workspace && r.workspace.name ? r.workspace.name : '工作区') + '</span></div>'
        + '<div class="plugin-stat-grid">'
        + '<div class="plugin-stat"><b>' + esc(r.fileCount || 0) + '</b><span>资料</span></div>'
        + '<div class="plugin-stat"><b>' + esc(r.totalChars || 0) + '</b><span>总字符</span></div>'
        + '<div class="plugin-stat"><b>' + esc(r.messageCount || 0) + '</b><span>会话消息</span></div>'
        + '</div>'
        + (files.length ? '<ul class="plugin-report-list">' + files.slice(0, 8).map((f) => '<li><span class="plugin-report-name">' + esc(f.name) + '</span><span>' + esc(f.chars) + ' 字符</span></li>').join('') + '</ul>' : '<div class="plugin-slot-empty">工作区还没有资料</div>')
        + '<div class="plugin-slot-actions"><button type="button" class="btn btn-sm" data-plugin-action="copy-report">复制 Markdown</button></div>'
        + '</div>';
    },
    async onAction(action, payload, view) {
      if (action !== 'copy-report') return;
      const md = (view.value && view.value.markdown) || '';
      if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(md);
      return { toast: '报告 Markdown 已复制' };
    }
  });
}
"##;
pub(crate) const REPORT_EXAMPLE_ICON: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#0f766e"/><rect x="17" y="14" width="30" height="36" rx="4" fill="#ffffff"/><path d="M23 24h18M23 31h18M23 38h12" stroke="#0f766e" stroke-width="3" stroke-linecap="round"/></svg>
"##;

pub(crate) const TEMPLATE_ID: &str = "boundlss-starter-plugin";
pub(crate) const TEMPLATE_PACKAGE: &str = r##"{
  "manifestVersion": 2,
  "id": "__ID__",
  "name": "__TITLE__",
  "version": "0.1.0",
  "description": "boundlss 插件模板：已声明能力与扩展点，可直接改造成自己的插件。",
  "icon": "icon.svg",
  "entry": "index.js",
  "engines": { "boundlss": ">=1.2.0" },
  "capabilities": ["tools", "prompts", "hooks", "commands", "ui.slot", "storage"],
  "contributes": {
    "tools": ["starter_echo"],
    "prompts": ["starter-template"],
    "hooks": ["tools/post-execute"],
    "commands": [{ "name": "starter", "title": "模板命令", "description": "运行插件模板示例命令", "icon": "puzzle" }],
    "panels": [{ "id": "starter-panel", "title": "插件模板", "icon": "puzzle", "mode": "interactive" }],
    "settings": [{ "id": "starter-settings", "title": "插件模板", "icon": "puzzle", "mode": "readonly" }],
    "inputActions": [{ "id": "starter-note", "title": "插件模板", "icon": "puzzle", "mode": "interactive" }],
    "renderers": [{ "id": "starter-result", "tool": "starter_echo", "mode": "interactive" }]
  }
}
"##;
pub(crate) const TEMPLATE_INDEX: &str = r##"// boundlss 插件模板（清单 v2）
// 1) 先在 plugin.json 的 capabilities 声明能力：未声明会被运行时拒绝。
// 2) 再把工具 / 提示词 / 钩子 / 命令 / UI 插槽写入 contributes，名称要与这里注册的一致。
// 3) 需要读写沙箱文件：声明 fs.read / fs.write，使用 ctx.fs（沙箱目录内）。
// 4) 需要 HTTPS：声明 http.fetch，使用 ctx.http.fetch。需要命令：声明 shell，使用 ctx.shell.exec。
// 5) 定时器请用 ctx.setInterval / ctx.setTimeout，停用或移除插件时平台会自动清理。
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function apply(ctx) {
  ctx.tools.register({
    name: 'starter_echo',
    description: '插件模板示例工具：回显输入文本与当前工作区名称。',
    parameters: {
      text: { type: 'string', description: '要回显的文本', required: true }
    },
    async execute(args) {
      const ws = ctx.host.currentWorkspace();
      return { echo: String((args && args.text) || ''), workspace: ws.name || '', at: new Date().toLocaleString() };
    }
  });

  ctx.systemPrompt.section({
    name: 'starter-template',
    order: 850,
    text: '插件模板已启用：需要回显文本时可调用 starter_echo 工具。',
    interpolate: false
  });

  ctx.on('tools/post-execute', async (exec, result, next) => next());

  ctx.commands.register({
    name: 'starter',
    title: '模板命令',
    description: '运行插件模板示例命令',
    icon: 'puzzle',
    async run() {
      return { draft: '请调用 starter_echo 工具回显"你好，boundlss 插件平台"。', toast: '已放入模板命令提示词' };
    }
  });

  ctx.ui.panel({
    id: 'starter-panel',
    title: '插件模板',
    icon: 'puzzle',
    mode: 'interactive',
    order: 50,
    render(view) {
      const count = Number(ctx.storage.get('clicks', 0)) || 0;
      return '<div class="plugin-slot-inner">'
        + '<p class="plugin-slot-note">这是交互视图示例：点击按钮会写入插件存储并调用 <code>view.setData</code> 重新渲染。</p>'
        + '<div class="plugin-slot-meta">已点击 ' + esc(count) + ' 次' + (view.data && view.data.clickedAt ? ' · ' + esc(view.data.clickedAt) : '') + '</div>'
        + '<label class="plugin-slot-field"><span>随便输入点什么</span><input type="text" data-plugin-field="note" value="' + esc((view.fields && view.fields.note) || '') + '" placeholder="输入内容"></label>'
        + '<div class="plugin-slot-actions"><button type="button" class="btn btn-primary btn-sm" data-plugin-action="click">点一下</button></div>'
        + '</div>';
    },
    async onAction(action, payload, view) {
      if (action !== 'click') return;
      const next = (Number(ctx.storage.get('clicks', 0)) || 0) + 1;
      ctx.storage.set('clicks', next);
      view.setData({ clickedAt: new Date().toLocaleString(), lastNote: view.fields && view.fields.note ? String(view.fields.note) : '' });
      return { toast: '模板插件已记录一次点击（' + next + '）' };
    }
  });

  ctx.ui.settings({
    id: 'starter-settings',
    title: '插件模板',
    icon: 'puzzle',
    mode: 'readonly',
    order: 50,
    render() {
      return '<div class="plugin-slot-inner"><p class="plugin-slot-note">这是设置页只读卡片：展示插件版本、已声明能力与存储位置。</p>'
        + '<div class="plugin-slot-meta">版本 0.1.0 · 能力：tools / prompts / hooks / commands / ui.slot / storage</div>'
        + '<div class="plugin-slot-meta">沙箱目录：' + esc(ctx.paths.sandbox || '未就绪') + '</div></div>';
    }
  });

  ctx.ui.inputAction({
    id: 'starter-note',
    title: '插件模板',
    icon: 'puzzle',
    mode: 'interactive',
    async run() {
      return { draft: '请调用 starter_echo 工具，回显：这是我的第一个 boundlss 插件。', toast: '已把模板提示词放入输入框' };
    }
  });

  ctx.ui.renderer({
    id: 'starter-result',
    tool: 'starter_echo',
    mode: 'interactive',
    render(view) {
      const raw = view && Object.prototype.hasOwnProperty.call(view, 'value') ? view.value : view;
      const v = raw && typeof raw === 'object' ? raw : { echo: String(raw == null ? '' : raw) };
      return '<div class="plugin-renderer"><div class="plugin-renderer-head"><strong>模板结果渲染器</strong><span class="plugin-slot-badge">starter_echo</span></div>'
        + '<div class="plugin-slot-pre">' + esc(v.echo || '') + '</div>'
        + '<div class="plugin-slot-meta">工作区：' + esc(v.workspace || '—') + ' · ' + esc(v.at || '') + '</div></div>';
    }
  });

  // 示例：需要定时器时使用 ctx.setInterval / ctx.setTimeout，平台会在停用或移除时统一清理。
  // const timer = ctx.setInterval(() => { /* 定时刷新 */ }, 30000);
  // ctx.effect(() => () => ctx.clearInterval(timer));
}
"##;
pub(crate) const TEMPLATE_ICON: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#6d28d9"/><path d="M25 17h14a4 4 0 0 1 4 4v7h5v14h-5v5a4 4 0 0 1-4 4H25a4 4 0 0 1-4-4v-5h-5V28h5v-7a4 4 0 0 1 4-4zm4 11v8h6v-8z" fill="#ffffff"/></svg>
"##;
pub(crate) const TEMPLATE_README: &str = r##"# __TITLE__

由 boundlss 插件平台生成的清单 v2 插件模板。

- 修改 `plugin.json` 的 `id` / `name` / `version` / `capabilities` / `contributes`
- 在 `index.js` 中注册工具、提示词、钩子、命令和 UI 插槽
- 需要文件访问时声明 `fs.read` / `fs.write` 并使用 `ctx.fs`（仅沙箱目录）
- 需要 HTTPS 时声明 `http.fetch` 并使用 `ctx.http.fetch`
- 需要本机命令时声明 `shell` 并使用 `ctx.shell.exec`（同时受五档权限约束）
"##;

pub(crate) fn write_example_files(id: &str) -> Result<(), String> {
    let dir = plugins_dir().join(id);
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建示例插件目录：{}", e))?;
    match id {
        EXAMPLE_ID => {
            // 内置示例统一为原生清单 v2；清理旧版 DSH 包布局，避免继续被识别为旧式插件。
            let _ = fs::remove_file(dir.join("package.json"));
            let _ = fs::remove_file(dir.join("cordis.patch.yml"));
            fs::write(dir.join("plugin.json"), EXAMPLE_PACKAGE).map_err(|e| e.to_string())?;
            fs::write(dir.join("index.js"), EXAMPLE_INDEX).map_err(|e| e.to_string())?;
            fs::write(dir.join("icon.svg"), EXAMPLE_ICON).map_err(|e| e.to_string())?;
        }
        HTTPS_EXAMPLE_ID => {
            fs::write(dir.join("plugin.json"), HTTPS_EXAMPLE_PACKAGE).map_err(|e| e.to_string())?;
            fs::write(dir.join("index.js"), HTTPS_EXAMPLE_INDEX).map_err(|e| e.to_string())?;
            fs::write(dir.join("icon.svg"), HTTPS_EXAMPLE_ICON).map_err(|e| e.to_string())?;
        }
        REPORT_EXAMPLE_ID => {
            fs::write(dir.join("plugin.json"), REPORT_EXAMPLE_PACKAGE).map_err(|e| e.to_string())?;
            fs::write(dir.join("index.js"), REPORT_EXAMPLE_INDEX).map_err(|e| e.to_string())?;
            fs::write(dir.join("icon.svg"), REPORT_EXAMPLE_ICON).map_err(|e| e.to_string())?;
        }
        _ => return Err(format!("未知示例插件：{}", id)),
    }
    Ok(())
}

pub(crate) fn list_examples() -> Result<Json, String> {
    let installed = |id: &str| plugins_dir().join(id).is_dir();
    let mk = |id: &str, name: &str, desc: &str, tag: &str| {
        Json::obj(vec![
            ("id", jstr(id)),
            ("name", jstr(name)),
            ("description", jstr(desc)),
            ("tag", jstr(tag)),
            ("installed", Json::Bool(installed(id))),
            ("manifestVersion", Json::Num(2.0)),
        ])
    };
    Ok(Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("examples", Json::Arr(vec![
            mk(
                REPORT_EXAMPLE_ID,
                "工作区报告",
                "读取当前工作区资料与会话统计，生成报告工具、右侧只读面板、设置卡片、输入区动作、/report 命令和结果渲染器。",
                "插件平台 2.0",
            ),
            mk(
                HTTPS_EXAMPLE_ID,
                "HTTPS 查询",
                "演示 http.fetch 能力门控，把 HTTPS GET 封装成工具，并提供右侧面板与设置页交互视图。",
                "能力门控",
            ),
            mk(
                EXAMPLE_ID,
                "文本工具箱",
                "原生清单 v2 示例：文本统计与时间戳转换，演示工具、提示词与 Config 表单。",
                "清单 v2",
            ),
        ])),
    ]))
}

fn bundled_example_version(id: &str) -> &'static str {
    match id {
        EXAMPLE_ID => "1.2.0",
        HTTPS_EXAMPLE_ID => "1.2.0",
        REPORT_EXAMPLE_ID => "1.2.0",
        _ => "",
    }
}

fn example_needs_refresh(id: &str, dir: &Path) -> bool {
    if !dir.is_dir() || !dir.join("plugin.json").is_file() {
        return true;
    }
    manifest_for_dir(dir, Some(id))
        .map(|(m, _)| m.kind != "native" || m.version != bundled_example_version(id))
        .unwrap_or(true)
}

pub(crate) fn install_example(payload: &Json) -> Result<Json, String> {
    let requested = field_str(payload, "id");
    let id = if requested.is_empty() {
        EXAMPLE_ID.to_string()
    } else {
        requested
    };
    if id != EXAMPLE_ID && id != HTTPS_EXAMPLE_ID && id != REPORT_EXAMPLE_ID {
        return Err(format!("未知示例插件：{}", id));
    }
    let dir = plugins_dir().join(&id);
    let existed = dir.is_dir();
    let refreshed = !existed || example_needs_refresh(&id, &dir);
    if refreshed {
        write_example_files(&id)?;
    }
    let (_, mut value) = inspect_plugin_dir(&dir, Some(&id))
        .ok_or_else(|| "示例插件写入后无法读取".to_string())?;
    if let Json::Obj(items) = &mut value {
        items.push(("ok".to_string(), Json::Bool(true)));
        items.push(("installed".to_string(), Json::Bool(true)));
        items.push(("example".to_string(), Json::Bool(true)));
        items.push(("updated".to_string(), Json::Bool(existed && refreshed)));
    }
    Ok(value)
}

pub(crate) fn install_template(payload: &Json) -> Result<Json, String> {
    let raw_id = field_str(payload, "id");
    let id = if raw_id.is_empty() {
        TEMPLATE_ID.to_string()
    } else {
        sanitize_id(&raw_id)
    };
    if !valid_id(&id) {
        return Err(format!("模板插件标识不合法：{}", id));
    }
    let title = {
        let t = field_str(payload, "title");
        if t.is_empty() { "我的插件模板".to_string() } else { t }
    };
    let dir = plugins_dir().join(&id);
    if dir.exists() {
        return Err(format!("插件「{}」已存在，请先移除或换一个模板标识", id));
    }
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建模板插件目录：{}", e))?;
    let manifest = TEMPLATE_PACKAGE
        .replace("__ID__", &id)
        .replace("__TITLE__", &title.replace('"', "\\\""));
    let readme = TEMPLATE_README.replace("__TITLE__", &title);
    fs::write(dir.join("plugin.json"), manifest).map_err(|e| e.to_string())?;
    fs::write(dir.join("index.js"), TEMPLATE_INDEX).map_err(|e| e.to_string())?;
    fs::write(dir.join("icon.svg"), TEMPLATE_ICON).map_err(|e| e.to_string())?;
    fs::write(dir.join("README.md"), readme).map_err(|e| e.to_string())?;
    let (_, mut value) = inspect_plugin_dir(&dir, Some(&id))
        .ok_or_else(|| "模板插件写入后无法读取".to_string())?;
    if let Json::Obj(items) = &mut value {
        items.push(("ok".to_string(), Json::Bool(true)));
        items.push(("installed".to_string(), Json::Bool(true)));
        items.push(("template".to_string(), Json::Bool(true)));
    }
    Ok(value)
}

// ---------------------------------------------------------------------------
// Sandbox filesystem (for Node shims: fs / os.tmpdir)
// ---------------------------------------------------------------------------

pub(crate) fn normalize_lexically(raw: &Path) -> PathBuf {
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
pub(crate) fn strip_verbatim(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{}", rest))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        p.to_path_buf()
    }
}

pub(crate) fn sandbox_resolve(raw: &str) -> Result<PathBuf, String> {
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

pub(crate) fn sandbox_fs(payload: &Json) -> Result<Json, String> {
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

pub(crate) fn percent_decode(input: &str) -> Option<String> {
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

pub(crate) fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub(crate) fn asset_content_type(ext: &str) -> &'static str {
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

pub(crate) fn base64_encode(data: &[u8]) -> String {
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

pub(crate) fn base64_decode(input: &str) -> Option<Vec<u8>> {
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
pub(crate) fn _unused_helpers(v: &Json) -> Vec<(String, Json)> {
    let _ = obj_items(v);
    Vec::new()
}