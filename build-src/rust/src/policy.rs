//! PermissionBroker: maps the five permission tiers onto every tool class.
//! Frontend checks are UX-level; this module is the authoritative native-side check.

use crate::json::Json;
use crate::server;

pub const PERMISSION_MODES: [&str; 5] = ["chat", "readOnly", "workspaceWrite", "fullAccess", "autoReview"];
pub const TOOL_SOURCES: [&str; 6] = ["native", "github", "plugin", "subagent", "builtin", "mcp"];

#[derive(Clone, Debug)]
pub struct PolicyDecision {
    pub allowed: bool,
    pub code: String,
    pub message: String,
    pub mode: String,
}

impl PolicyDecision {
    fn allow(mode: &str) -> PolicyDecision {
        PolicyDecision {
            allowed: true,
            code: String::new(),
            message: String::new(),
            mode: mode.to_string(),
        }
    }

    fn deny(mode: &str, code: &str, message: &str) -> PolicyDecision {
        PolicyDecision {
            allowed: false,
            code: code.to_string(),
            message: message.to_string(),
            mode: mode.to_string(),
        }
    }

    pub fn to_json(&self) -> Json {
        Json::obj(vec![
            ("allowed", Json::Bool(self.allowed)),
            ("code", Json::Str(self.code.clone())),
            ("message", Json::Str(self.message.clone())),
            ("mode", Json::Str(self.mode.clone())),
        ])
    }
}

pub fn is_permission_mode(mode: &str) -> bool {
    PERMISSION_MODES.contains(&mode)
}

pub fn permission_label(mode: &str) -> &'static str {
    match mode {
        "chat" => "仅对话",
        "readOnly" => "仅可查看",
        "workspaceWrite" => "工作区内修改",
        "fullAccess" => "完全权限",
        "autoReview" => "自动审查",
        _ => "未知权限",
    }
}

pub fn is_read_tool(tool: &str) -> bool {
    matches!(tool, "fs_list" | "fs_read" | "fs_search")
}

pub fn is_write_tool(tool: &str) -> bool {
    matches!(tool, "fs_write" | "fs_edit" | "fs_delete")
}

pub fn is_command_tool(tool: &str) -> bool {
    tool == "run_command"
}

pub fn is_browser_tool(tool: &str) -> bool {
    tool == "browser"
}

pub fn is_computer_tool(tool: &str) -> bool {
    tool == "computer"
}

/// Desktop-computer actions that only observe windows (allowed under readOnly).
pub fn is_computer_read_action(action: &str) -> bool {
    matches!(
        action,
        "list_apps" | "list_windows" | "state" | "screenshot" | "close"
    )
}

pub fn is_diagnose_tool(tool: &str) -> bool {
    tool == "diagnose"
}

pub fn is_polyglot_tool(tool: &str) -> bool {
    tool == "polyglot"
}

/// Offline skill/knowledge channel and deterministic design lint tools (all read-only).
pub fn is_knowledge_tool(tool: &str) -> bool {
    matches!(
        tool,
        "skill"
            | "skill_list"
            | "skill_read"
            | "skill_search"
            | "skill_doctor"
            | "doctor"
            | "ui_hig_search"
            | "web_guidance_search"
            | "ui_contrast_check"
            | "ui_color_tokens_lint"
            | "ui_a11y_lint"
            | "session_search"
            | "solver"
            | "writing_voice_stats"
            | "http_fetch"
    )
}

/// Browser actions that only observe pages (allowed under readOnly).
pub fn is_browser_read_action(action: &str) -> bool {
    matches!(
        action,
        "open" | "read" | "screenshot" | "wait" | "scroll" | "back" | "forward" | "reload" | "close"
    )
}

fn error_code(msg: &str, fallback: &str) -> String {
    if msg.contains("未知权限模式") {
        "UNKNOWN_MODE".to_string()
    } else if msg.contains("需要先在工作区设置本地文件夹") {
        "WORKSPACE_REQUIRED".to_string()
    } else if msg.contains("符号链接") || msg.contains("目录联接") {
        "REPARSE_POINT_DENIED".to_string()
    } else if msg.contains("工作区文件夹内")
        || msg.contains("工作区根目录")
        || msg.contains("不在工作区")
        || msg.contains("超出工作区")
        || msg.contains("工作区范围")
    {
        "WORKSPACE_SCOPE_DENIED".to_string()
    } else if msg.contains("目标路径为空") || msg.contains("路径无效") {
        // Checked after the scope phrases: "只能写入工作区文件夹内的路径" is a scope denial,
        // whereas an empty/invalid path is an argument error.
        "INVALID_ARGS".to_string()
    } else {
        // Permission-tier refusals mention "请切换到「工作区内修改」" or the label
        // 「工作区内修改」; those are tier denials, not workspace-scope violations.
        fallback.to_string()
    }
}

fn deny_from_error(mode: &str, msg: String, fallback_code: &str) -> PolicyDecision {
    let code = error_code(&msg, fallback_code);
    PolicyDecision::deny(mode, &code, &msg)
}

fn check_known_mode(mode: &str) -> Option<PolicyDecision> {
    if is_permission_mode(mode) {
        None
    } else {
        Some(PolicyDecision::deny(
            mode,
            "UNKNOWN_MODE",
            "未知权限模式，已拒绝本地操作。",
        ))
    }
}

fn write_action(tool: &str) -> &'static str {
    match tool {
        "fs_edit" => "修改",
        "fs_delete" => "删除",
        _ => "写入",
    }
}

/// Authoritative check for native tools (fs_* and run_command).
pub fn check_native(mode: &str, tool: &str, args: &Json, workspace_root: &str) -> PolicyDecision {
    if let Some(denied) = check_known_mode(mode) {
        return denied;
    }
    let root = workspace_root.trim();
    if is_read_tool(tool) {
        return match server::check_read_mode(mode) {
            Ok(()) => PolicyDecision::allow(mode),
            Err(msg) => deny_from_error(mode, msg, "PERMISSION_DENIED"),
        };
    }
    if is_write_tool(tool) {
        let raw_path = args.str_field("path");
        return match server::check_write_mode(mode, root, &raw_path, write_action(tool)) {
            Ok(()) => PolicyDecision::allow(mode),
            Err(msg) => deny_from_error(mode, msg, "PERMISSION_DENIED"),
        };
    }
    if is_command_tool(tool) {
        if mode == "chat" {
            return PolicyDecision::deny(
                mode,
                "PERMISSION_DENIED",
                "当前权限「仅对话」不允许执行本机命令；请切换到「完全权限」或「自动审查」。",
            );
        }
        return match server::check_command_mode(mode) {
            Ok(()) => PolicyDecision::allow(mode),
            Err(msg) => deny_from_error(mode, msg, "PERMISSION_DENIED"),
        };
    }
    if is_browser_tool(tool) {
        if let Err(msg) = server::check_read_mode(mode) {
            return deny_from_error(mode, msg, "PERMISSION_DENIED");
        }
        let action = args.str_field("action").trim().to_ascii_lowercase();
        if is_browser_read_action(&action) {
            return PolicyDecision::allow(mode);
        }
        if !matches!(mode, "workspaceWrite" | "fullAccess" | "autoReview") {
            return PolicyDecision::deny(
                mode,
                "PERMISSION_DENIED",
                &format!(
                    "当前权限「{}」只允许无头浏览器的只读操作（open / read / screenshot / wait 等）；点击、输入、按键、选择和执行脚本需要「工作区内修改」或更高权限。",
                    permission_label(mode)
                ),
            );
        }
        return PolicyDecision::allow(mode);
    }
    if is_computer_tool(tool) {
        if let Err(msg) = server::check_read_mode(mode) {
            return deny_from_error(mode, msg, "PERMISSION_DENIED");
        }
        let action = args.str_field("action").trim().to_ascii_lowercase();
        if is_computer_read_action(&action) {
            return PolicyDecision::allow(mode);
        }
        if !matches!(mode, "workspaceWrite" | "fullAccess" | "autoReview") {
            return PolicyDecision::deny(
                mode,
                "PERMISSION_DENIED",
                &format!(
                    "当前权限「{}」只允许电脑操作的只读动作（list_apps / list_windows / state / screenshot）；激活窗口、点击、输入、按键、设置值、滚动和拖动需要「工作区内修改」或更高权限。",
                    permission_label(mode)
                ),
            );
        }
        return PolicyDecision::allow(mode);
    }
    if matches!(tool, "memory" | "plan_canvas" | "cron" | "document_convert") {
        if let Err(msg) = server::check_read_mode(mode) {
            return deny_from_error(mode, msg, "PERMISSION_DENIED");
        }
        let action = {
            let a = args.str_field("action").trim().to_ascii_lowercase();
            if a.is_empty() {
                if tool == "document_convert" { "status".to_string() } else { "list".to_string() }
            } else {
                a
            }
        };
        let read_only = match tool {
            "memory" => matches!(action.as_str(), "list" | "snapshot"),
            "plan_canvas" => matches!(action.as_str(), "list" | "get" | "pending"),
            "cron" => matches!(action.as_str(), "list" | "preflight"),
            "document_convert" => action == "status",
            _ => false,
        };
        if read_only {
            return PolicyDecision::allow(mode);
        }
        let (what, rel_target) = match tool {
            "document_convert" => ("运行文档转换并写入工作区", "document-convert"),
            "memory" => ("写入长期记忆库", "knowledge-write"),
            "plan_canvas" => ("写入 Plan Canvas", "plan-canvas-write"),
            "cron" => ("修改定时任务", "cron-write"),
            _ => ("写入知识库", "knowledge-write"),
        };
        if mode == "chat" {
            return PolicyDecision::deny(mode, "PERMISSION_DENIED", &format!("当前权限「{}」禁止{}。", permission_label(mode), what));
        }
        return match server::check_write_mode(mode, root, rel_target, what) {
            Ok(()) => PolicyDecision::allow(mode),
            Err(msg) => deny_from_error(mode, msg, "PERMISSION_DENIED"),
        };
    }
    if matches!(tool, "transcribe_audio" | "daily_brief") {
        if let Err(msg) = server::check_read_mode(mode) {
            return deny_from_error(mode, msg, "PERMISSION_DENIED");
        }
        let action = args.str_field("action").trim().to_ascii_lowercase();
        let read_only = action.is_empty() || action == "status";
        if read_only {
            return PolicyDecision::allow(mode);
        }
        if !matches!(mode, "workspaceWrite" | "fullAccess" | "autoReview") {
            let what = if tool == "transcribe_audio" { "运行本地语音转写并写入数据目录" } else { "写入每日简报到数据目录" };
            return PolicyDecision::deny(
                mode,
                "PERMISSION_DENIED",
                &format!(
                    "当前权限「{}」只允许{}查看状态；{}需要「工作区内修改」或更高权限。",
                    permission_label(mode),
                    if tool == "transcribe_audio" { "语音" } else { "简报" },
                    what
                ),
            );
        }
        return PolicyDecision::allow(mode);
    }
    if is_knowledge_tool(tool) {
        return match server::check_read_mode(mode) {
            Ok(()) => PolicyDecision::allow(mode),
            Err(msg) => deny_from_error(mode, msg, "PERMISSION_DENIED"),
        };
    }
    if is_diagnose_tool(tool) {
        if let Err(msg) = server::check_read_mode(mode) {
            return deny_from_error(mode, msg, "PERMISSION_DENIED");
        }
        let command = args.str_field("command").trim().to_string();
        let action = args.str_field("action").trim().to_ascii_lowercase();
        // A static baseline only reads git state. Running a reproduction/test command uses the
        // same command capability as run_command, so workspaceWrite/readOnly cannot execute code.
        if !command.is_empty() || (!action.is_empty() && action != "baseline" && action != "verify") {
            return match server::check_command_mode(mode) {
                Ok(()) => PolicyDecision::allow(mode),
                Err(msg) => deny_from_error(
                    mode,
                    format!("{}（diagnose 运行复现/测试命令需要命令执行权限）", msg),
                    "PERMISSION_DENIED",
                ),
            };
        }
        return PolicyDecision::allow(mode);
    }
    if is_polyglot_tool(tool) {
        if let Err(msg) = server::check_read_mode(mode) {
            return deny_from_error(mode, msg, "PERMISSION_DENIED");
        }
        let action_raw = args.str_field("action");
        let action = action_raw.trim().to_ascii_lowercase();
        let action = if action.is_empty() { "analyze".to_string() } else { action };
        if !matches!(action.as_str(), "detect" | "analyze" | "run" | "troubleshoot") {
            return PolicyDecision::deny(
                mode,
                "INVALID_ARGS",
                &format!("不支持的多语言动作：{}（可用 detect / analyze / run / troubleshoot）", action),
            );
        }
        let command = args.str_field("command");
        let task = args.str_field("task");
        let task_trim = task.trim();
        if !task_trim.is_empty() && !matches!(task_trim, "install" | "build" | "run" | "test" | "lint") {
            return PolicyDecision::deny(
                mode,
                "INVALID_ARGS",
                &format!("task 仅支持 install / build / run / test / lint；收到：{}", task_trim),
            );
        }
        // analyze / detect 只读目录与 PATH；troubleshoot 不带 command/task 时只做静态分析。
        // run 与带 command/task 的 troubleshoot 会执行代码，沿用 run_command 的命令权限。
        let needs_command = action == "run"
            || (action == "troubleshoot" && (!command.trim().is_empty() || !task_trim.is_empty()));
        if needs_command {
            return match server::check_command_mode(mode) {
                Ok(()) => PolicyDecision::allow(mode),
                Err(msg) => deny_from_error(
                    mode,
                    format!("{}（polyglot 运行命令/自动任务需要命令执行权限）", msg),
                    "PERMISSION_DENIED",
                ),
            };
        }
        return PolicyDecision::allow(mode);
    }
    PolicyDecision::deny(mode, "UNKNOWN_TOOL", &format!("未注册的原生工具：{}", tool))
}

/// Authoritative check for tools executed by the frontend / plugins / subagents / builtins.
pub fn check_external(mode: &str, source: &str, tool: &str) -> PolicyDecision {
    if let Some(denied) = check_known_mode(mode) {
        return denied;
    }
    if mode != "chat" {
        return PolicyDecision::allow(mode);
    }
    let label = permission_label(mode);
    match source {
        "github" => PolicyDecision::deny(mode, "PERMISSION_DENIED", &format!("当前权限「{}」不允许调用外部工具。", label)),
        "subagent" => PolicyDecision::deny(mode, "PERMISSION_DENIED", &format!("当前权限「{}」不允许派发子智能体。", label)),
        "plugin" | "mcp" => PolicyDecision::deny(
            mode,
            "PERMISSION_DENIED",
            &format!("当前权限「{}」不允许调用扩展工具（插件 / MCP）；请切换到「仅可查看」或更高权限。", label),
        ),
        _ => PolicyDecision::deny(
            mode,
            "PERMISSION_DENIED",
            &format!("当前权限「{}」不允许调用工具（{}）；请切换到「仅可查看」或更高权限。", label, tool),
        ),
    }
}

/// Capability summary for `/api/tools/catalog` (mirrors frontend `permissionCapabilities`).
pub fn capabilities(mode: &str) -> Json {
    let (read, write, scope, command, external) = match mode {
        "chat" => (false, false, "none", false, false),
        "readOnly" => (true, false, "none", false, true),
        "workspaceWrite" => (true, true, "workspace", false, true),
        "fullAccess" => (true, true, "any", true, true),
        "autoReview" => (true, true, "any", true, true),
        _ => (false, false, "none", false, false),
    };
    Json::obj(vec![
        ("mode", Json::Str(mode.to_string())),
        ("label", Json::Str(permission_label(mode).to_string())),
        ("fsRead", Json::Bool(read)),
        ("fsWrite", Json::Bool(write)),
        ("fsWriteScope", Json::Str(scope.to_string())),
        ("command", Json::Bool(command)),
        ("external", Json::Bool(external)),
    ])
}