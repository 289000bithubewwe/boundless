//! ToolHost: single registry + fixed execution pipeline for every tool.
//! Pipeline: validate args -> policy check -> approval -> execute -> standard envelope -> audit.

use crate::audit;
use crate::events;
use crate::jobs::{self, ApprovalDecision, JobFinish, JobSpec};
use crate::json::{self, Json};
use crate::policy;
use crate::server;
use crate::win;
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::thread;
use std::os::windows::process::CommandExt;

const CREATE_NO_WINDOW: u32 = 0x08000000;
const EXTERNAL_DEFAULT_TIMEOUT: i64 = 120_000;
const MAX_EXTERNAL_TOOLS: usize = 300;

static EXTERNAL_TOOLS: OnceLock<Mutex<Vec<Json>>> = OnceLock::new();

fn external_registry() -> &'static Mutex<Vec<Json>> {
    EXTERNAL_TOOLS.get_or_init(|| Mutex::new(Vec::new()))
}

fn lock_external() -> MutexGuard<'static, Vec<Json>> {
    match external_registry().lock() {
        Ok(g) => g,
        Err(poison) => poison.into_inner(),
    }
}

fn j(raw: &str) -> Json {
    json::parse(raw).unwrap_or(Json::Null)
}

fn err_json(code: &str, message: &str) -> Json {
    let (hint, retryable, next_action) = crate::skills::error_entry(code);
    Json::obj(vec![
        ("ok", Json::Bool(false)),
        ("code", Json::Str(code.to_string())),
        ("error", Json::Str(message.to_string())),
        ("retryable", Json::Bool(retryable)),
        ("hint", Json::Str(hint.to_string())),
        ("nextAction", Json::Str(next_action.to_string())),
    ])
}

#[allow(clippy::too_many_arguments)]
fn descriptor(
    id: &str,
    label: &str,
    description: &str,
    class: &str,
    required_permission: &str,
    side_effect: &str,
    timeout_ms: i64,
    cancellable: bool,
    parallel_safe: bool,
    renderer: &str,
    input_schema: &str,
    output_schema: &str,
) -> Json {
    Json::obj(vec![
        ("id", Json::Str(id.to_string())),
        ("source", Json::Str("native".to_string())),
        ("title", Json::Str(label.to_string())),
        ("description", Json::Str(description.to_string())),
        ("class", Json::Str(class.to_string())),
        ("inputSchema", j(input_schema)),
        ("outputSchema", j(output_schema)),
        ("sideEffect", Json::Str(side_effect.to_string())),
        ("timeout", Json::Num(timeout_ms as f64)),
        ("cancellable", Json::Bool(cancellable)),
        ("parallelSafe", Json::Bool(parallel_safe)),
        ("requiredPermission", Json::Str(required_permission.to_string())),
        ("renderer", Json::Str(renderer.to_string())),
    ])
}

pub fn native_descriptors() -> Vec<Json> {
    let mut all = native_descriptors_all();
    // v1.4: the nine skill/design tools are consolidated into one `skill` hub tool.
    // Legacy names stay executable as compatibility aliases but are no longer catalogued.
    all.retain(|d| {
        !matches!(
            d.str_field("id").as_str(),
            "skill_list"
                | "skill_read"
                | "skill_search"
                | "skill_doctor"
                | "ui_hig_search"
                | "web_guidance_search"
                | "ui_contrast_check"
                | "ui_color_tokens_lint"
                | "ui_a11y_lint"
        )
    });
    all
}

fn native_descriptors_all() -> Vec<Json> {
    let read_out = r#"{"type":"object","properties":{"ok":{"type":"boolean"},"path":{"type":"string"}},"required":["ok"]}"#;
    vec![
        descriptor(
            "fs_list",
            "列出目录",
            "列出本地目录中的文件与子目录（仅一层，最多 200 项）。",
            "read",
            "read",
            "read",
            15_000,
            false,
            true,
            "file-list",
            r#"{"type":"object","properties":{"path":{"type":"string","description":"目录路径；省略时使用工作区文件夹"}}}"#,
            read_out,
        ),
        descriptor(
            "fs_read",
            "读取文件",
            "读取本地 UTF-8 文本文件，可按行范围与字符上限读取。",
            "read",
            "read",
            "read",
            15_000,
            false,
            true,
            "file-read",
            r#"{"type":"object","properties":{"path":{"type":"string"},"start_line":{"type":"integer"},"end_line":{"type":"integer"},"max_chars":{"type":"integer"}},"required":["path"]}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"path":{"type":"string"},"content":{"type":"string"},"totalLines":{"type":"integer"}},"required":["ok"]}"#,
        ),
        descriptor(
            "fs_search",
            "搜索目录",
            "在目录中递归搜索文件名与文本内容（最多 60 条，4.5 秒内返回）。",
            "read",
            "read",
            "read",
            10_000,
            true,
            true,
            "search-results",
            r#"{"type":"object","properties":{"query":{"type":"string"},"path":{"type":"string"},"max_results":{"type":"integer"}},"required":["query"]}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"root":{"type":"string"},"results":{"type":"array"}},"required":["ok"]}"#,
        ),
        descriptor(
            "fs_write",
            "写入文件",
            "创建或写入文本文件；覆盖已存在文件必须显式 overwrite:true，追加使用 append:true。",
            "write",
            "write",
            "write",
            15_000,
            false,
            false,
            "file-write",
            r#"{"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"},"overwrite":{"type":"boolean"},"append":{"type":"boolean"}},"required":["path","content"]}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"path":{"type":"string"},"bytes":{"type":"integer"}},"required":["ok"]}"#,
        ),
        descriptor(
            "fs_edit",
            "编辑文件",
            "对现有文本文件做精确替换；多命中时需 replace_all:true。",
            "write",
            "write",
            "write",
            15_000,
            false,
            false,
            "file-edit",
            r#"{"type":"object","properties":{"path":{"type":"string"},"old_text":{"type":"string"},"new_text":{"type":"string"},"replace_all":{"type":"boolean"}},"required":["path","old_text","new_text"]}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"path":{"type":"string"},"replaced":{"type":"integer"}},"required":["ok"]}"#,
        ),
        descriptor(
            "fs_delete",
            "删除文件",
            "删除文件；删除目录需显式 recursive:true，受保护路径始终拒绝。",
            "write",
            "write",
            "delete",
            15_000,
            false,
            false,
            "file-delete",
            r#"{"type":"object","properties":{"path":{"type":"string"},"recursive":{"type":"boolean"}},"required":["path"]}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"path":{"type":"string"},"type":{"type":"string"}},"required":["ok"]}"#,
        ),
        descriptor(
            "run_command",
            "运行 PowerShell",
            "在本机执行一条 PowerShell 命令，支持超时与取消/进程树终止。",
            "command",
            "command",
            "execute",
            60_000,
            true,
            false,
            "terminal",
            r#"{"type":"object","properties":{"command":{"type":"string"},"cwd":{"type":"string"},"timeout_ms":{"type":"integer","description":"1000-60000"}},"required":["command"]}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"cwd":{"type":"string"},"exitCode":{"type":"integer"},"timedOut":{"type":"boolean"},"cancelled":{"type":"boolean"},"stdout":{"type":"string"},"stderr":{"type":"string"}},"required":["ok"]}"#,
        ),
        descriptor(
            "browser",
            "无头浏览器",
            "Rust 原生内置无头浏览器（复用系统 Edge/Chrome，零额外运行时）：打开网页、读取紧凑页面快照、点击/输入/按键/选择/滚动/等待/前进后退/刷新/执行脚本/截图/关闭；后台保活并自动回收。",
            "browser",
            "browser",
            "network",
            45_000,
            true,
            false,
            "browser",
            r#"{"type":"object","properties":{"action":{"type":"string","enum":["open","read","click","type","press","select","scroll","wait","back","forward","reload","eval","screenshot","close"],"description":"浏览器动作"},"url":{"type":"string","description":"open：网址（http/https/file/about:blank）"},"ref":{"type":"string","description":"元素引用（快照中的 e1/e2…）"},"selector":{"type":"string","description":"CSS 选择器（无 ref 时使用）"},"text":{"type":"string","description":"type：输入文本"},"key":{"type":"string","description":"press：按键，如 Enter/Escape/Tab/ArrowDown"},"value":{"type":"string","description":"select：选项值或显示文本"},"direction":{"type":"string","enum":["down","up","top","bottom"],"description":"scroll：方向"},"amount":{"type":"integer","description":"scroll：像素，默认 700"},"ms":{"type":"integer","description":"wait：等待毫秒，50-10000"},"expression":{"type":"string","description":"eval：JavaScript 表达式"},"full_page":{"type":"boolean","description":"screenshot：是否截整页"},"wait_ms":{"type":"integer","description":"动作后等待毫秒，默认 150-350，最大 10000"},"max_chars":{"type":"integer","description":"快照正文最多字符，默认 4000，范围 200-20000"}},"required":["action"]}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"url":{"type":"string"},"title":{"type":"string"},"text":{"type":"string"},"textLength":{"type":"integer"},"truncated":{"type":"boolean"},"interactive":{"type":"array"},"path":{"type":"string"}},"required":["ok","action"]}"#,
        ),
        descriptor(
            "computer",
            "电脑操作",
            "Rust 原生桌面电脑操作（Win32 API，零外部运行时）：枚举应用与窗口、读取窗口/控件树快照与控件引用、窗口 PNG 截图、激活窗口、鼠标点击/拖拽/滚动、键盘输入/组合键与控件赋值；坐标按目标窗口归一化 0-1000，操作前先观察、操作后复验。",
            "computer",
            "computer",
            "system",
            30_000,
            true,
            false,
            "computer",
            r#"{"type":"object","properties":{"action":{"type":"string","enum":["list_apps","list_windows","state","screenshot","activate","click","type","press","set_value","scroll","drag","close"],"description":"电脑操作动作"},"app":{"type":"string","description":"应用选择器：进程名/路径/标题/pid:1234 的片段"},"window":{"type":"string","description":"目标窗口 id（来自 list_windows，如 0x1A2B）；省略时用当前绑定窗口"},"ref":{"type":"string","description":"控件引用 e1/e2…（来自 state）"},"x":{"type":"number","description":"窗口内归一化 X 坐标 0-1000"},"y":{"type":"number","description":"窗口内归一化 Y 坐标 0-1000"},"button":{"type":"string","enum":["left","right","middle"],"description":"click：鼠标按键，默认 left"},"count":{"type":"integer","description":"click：点击次数，1-4，默认 1"},"text":{"type":"string","description":"type：要输入的文本"},"key":{"type":"string","description":"press：按键或组合键，如 Enter / Tab / ctrl+a / alt+F4；可用逗号分隔多个"},"value":{"type":"string","description":"set_value：要设置的控件文本"},"direction":{"type":"string","enum":["up","down"],"description":"scroll：滚动方向，默认 down"},"amount":{"type":"integer","description":"scroll：滚动格数，1-30，默认 3"},"from_x":{"type":"number","description":"drag：起点归一化 X"},"from_y":{"type":"number","description":"drag：起点归一化 Y"},"to_x":{"type":"number","description":"drag：终点归一化 X"},"to_y":{"type":"number","description":"drag：终点归一化 Y"},"include_elements":{"type":"boolean","description":"state：是否枚举子控件，默认 true"},"max_elements":{"type":"integer","description":"state：最多返回控件数，默认 120"}},"required":["action"]}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"text":{"type":"string"},"window":{"type":"object"},"windows":{"type":"array"},"apps":{"type":"array"},"path":{"type":"string"},"focused":{"type":"boolean"}},"required":["ok","action"]}"#,
        ),
        descriptor(
            "diagnose",
            "诊断与修复基线",
            "Rust 原生代码故障诊断基线：采集 git HEAD/分支/改动状态，运行复现或测试命令并保留 stdout/stderr、退出码与稳定指纹，生成 JSON 证据文件；修复后用 verify + baseline_fingerprint 复验，配合文件与检查点工具完成根因级修复。",
            "diagnose",
            "diagnose",
            "execute",
            60_000,
            true,
            false,
            "diagnose",
            r#"{"type":"object","properties":{"action":{"type":"string","enum":["baseline","verify"],"description":"baseline：修复前基线；verify：修复后复验并可与基线指纹比对"},"cwd":{"type":"string","description":"项目/工作目录；省略时使用当前工作区文件夹"},"command":{"type":"string","description":"复现命令或测试命令（通过 PowerShell 运行，可省略做静态基线）"},"timeout_ms":{"type":"integer","description":"复现命令超时毫秒，1000-60000，默认 20000"},"label":{"type":"string","description":"可选标签，用于标记本次基线"},"baseline_fingerprint":{"type":"string","description":"verify：baseline 返回的 fingerprint，用于判断失败指纹是否仍在"}},"required":["action"]}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"cwd":{"type":"string"},"fingerprint":{"type":"string"},"classification":{"type":"string"},"failureObserved":{"type":"boolean"},"matchesBaseline":{"type":"boolean"},"path":{"type":"string"},"text":{"type":"string"},"git":{"type":"object"},"execution":{"type":"object"}},"required":["ok","action"]}"#,
        ),
        descriptor(
            "polyglot",
            "多语言运行时与排障",
            "Rust 原生多语言运行时内核（支持 Python、Java、C#/.NET、C/C++、Node.js/TypeScript、Go、Ruby、PHP、Rust 等老牌语言）：detect 探测本机工具链与版本；analyze 识别项目语言、框架、入口、推荐命令与工具链缺口；run 运行显式 command，或按 task=install/build/run/test/lint 自动选择推荐命令；troubleshoot 实际运行/分析报错并给出跨语言错误分类、证据与修复建议。",
            "diagnose",
            "diagnose",
            "execute",
            90_000,
            true,
            false,
            "polyglot",
            r#"{"type":"object","properties":{"action":{"type":"string","enum":["detect","analyze","run","troubleshoot"],"description":"detect：探测运行时；analyze：分析项目；run：运行命令或 task；troubleshoot：排障"},"cwd":{"type":"string","description":"项目/工作目录；省略时使用当前工作区文件夹"},"task":{"type":"string","enum":["install","build","run","test","lint"],"description":"run/troubleshoot：按项目分析自动选择推荐命令"},"command":{"type":"string","description":"run/troubleshoot：要执行的命令（PowerShell），传入时优先于 task"},"language":{"type":"string","description":"可选：限定语言，如 python/java/csharp/cpp/javascript/go/ruby/php/rust/kotlin"},"error":{"type":"string","description":"troubleshoot：可选的外部报错文本（离线分析）"},"timeout_ms":{"type":"integer","description":"命令超时毫秒，1000-60000，默认 60000"}},"required":["action"]}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"cwd":{"type":"string"},"primaryLanguage":{"type":"string"},"commands":{"type":"object"},"likelyCategory":{"type":"string"},"hints":{"type":"array"},"exitCode":{"type":"integer"},"text":{"type":"string"}},"required":["ok","action"]}"#,
        ),
        descriptor(
            "skill",
            "技能中枢",
            "单个省 Token 技能插件：一个 schema 自动应对所有技能/知识/设计任务。首选 action=auto 并传 task（用户任务的自然语言描述），系统确定性选出最匹配的技能，只返回该技能元数据并自动加载其 SKILL.md（默认 8000 字符，避免整库提示词与 9 份工具定义常驻上下文）；未命中则不加载任何技能。也可用 skill 强制指定命令名。其余动作按需：list 列出索引；read 读原文；search 全文检索（Apple HIG 原文 / modern-web-guidance 217 篇 / demolab / ecc / 已安装技能）；hig 检索 Apple HIG；web 检索现代 Web 指南；contrast 检查 WCAG 对比度；tokens 静态检查 CSS 变量；a11y 静态无障碍检查；doctor 体检与错误码目录。",
            "skills",
            "read",
            "read",
            30_000,
            true,
            true,
            "skill",
            r#"{"type":"object","properties":{"action":{"type":"string","enum":["auto","list","read","search","doctor","hig","web","contrast","tokens","a11y"],"description":"auto 自动选技能并加载正文（首选）；list 技能索引；read 读原文；search 全文检索；hig/web 检索规范；contrast/tokens/a11y 设计检查；doctor 体检"},"task":{"type":"string","description":"auto：用自然语言描述用户任务，系统自动匹配技能"},"skill":{"type":"string","description":"auto：可选，强制指定技能命令名（如 apple-design / web / tdd）"},"path":{"type":"string","description":"read/tokens/a11y：技能或知识文件相对路径，或 CSS/HTML 文件路径"},"name":{"type":"string","description":"read：可选技能命令名"},"query":{"type":"string","description":"search/hig/web：检索关键词（中英文均可）"},"scope":{"type":"string","description":"search：all/hig/web/demolab/ecc/installed，默认 all"},"limit":{"type":"integer","description":"search/hig/web：返回条数上限"},"max_chars":{"type":"integer","description":"auto/read：正文最多返回字符数"},"include_content":{"type":"boolean","description":"list：是否内联全文，默认 false"},"foreground":{"type":"string","description":"contrast：前景色"},"background":{"type":"string","description":"contrast：背景色（必须不透明）"},"large":{"type":"boolean","description":"contrast：是否大字号"},"level":{"type":"string","enum":["AA","AAA"],"description":"contrast：目标等级，默认 AA"},"pairs":{"type":"array","description":"contrast：批量检查项 [{name,foreground,background,large?}]","items":{"type":"object"}},"content":{"type":"string","description":"tokens/a11y：直接传 CSS/HTML 文本"}},"required":["action"]}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"matched":{"type":"boolean"},"skill":{"type":"object"},"selected":{"type":"array"},"related":{"type":"array"},"path":{"type":"string"},"content":{"type":"string"},"truncated":{"type":"boolean"},"text":{"type":"string"}},"required":["ok","action"]}"#,
        ),
        descriptor(
            "skill_list",
            "列出技能",
            "列出内置与已安装的真实 SKILL.md 技能（名称、命令、描述、来源、路径）。include_content=true 时才内联正文，平时只返回索引以节省 Token。",
            "skills",
            "read",
            "read",
            15_000,
            true,
            true,
            "skill",
            r#"{"type":"object","properties":{"include_content":{"type":"boolean","description":"是否内联每个技能的 SKILL.md 全文，默认 false"}}}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"count":{"type":"integer"},"skills":{"type":"array"}},"required":["ok"]}"#,
        ),
        descriptor(
            "skill_read",
            "读取技能原文",
            "按需读取内置知识包或已安装技能的完整文本。支持 apple-design/SKILL.md、apple-design/references/hig/...md、modern-web-guidance/guides/...md、demolab/.../SKILL.md、ecc/.../SKILL.md、installed/<name>/SKILL.md，也可直接传技能命令名。",
            "skills",
            "read",
            "read",
            20_000,
            true,
            true,
            "skill",
            r#"{"type":"object","properties":{"path":{"type":"string","description":"知识/技能文件相对路径，如 apple-design/SKILL.md"},"name":{"type":"string","description":"也可传技能命令名，如 apple-design / web / tdd"},"max_chars":{"type":"integer","description":"最多返回字符数，默认 40000，最大 120000"}}}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"path":{"type":"string"},"source":{"type":"string"},"content":{"type":"string"},"truncated":{"type":"boolean"}},"required":["ok"]}"#,
        ),
        descriptor(
            "skill_search",
            "检索技能与知识库",
            "在完整的本地内置知识包（Apple HIG 原文、modern-web-guidance 217 篇指南、demolab、ECC 技能）和已安装技能中全文检索，返回 path、标题、行号与短摘录，再用 skill_read 读全文。scope 可选 all/hig/web/demolab/ecc/installed。",
            "skills",
            "read",
            "read",
            20_000,
            true,
            true,
            "skill",
            r#"{"type":"object","properties":{"query":{"type":"string","description":"检索关键词（中英文均可）"},"scope":{"type":"string","description":"hig / web / demolab / ecc / installed / all，默认 all"},"limit":{"type":"integer","description":"返回条数 1-30，默认 8"}},"required":["query"]}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"count":{"type":"integer"},"results":{"type":"array"},"text":{"type":"string"}},"required":["ok"]}"#,
        ),
        descriptor(
            "skill_doctor",
            "技能与配置体检",
            "检查内置技能/离线知识包是否完整、本地技能目录与已安装技能状态、GEMINI_API_KEY 等可选配置是否就绪，并返回统一错误码目录（BAD_INPUT/NEED_SETUP/NOT_FOUND/RATE_LIMITED/UPSTREAM_BROKEN 等）与修复建议。",
            "skills",
            "read",
            "read",
            15_000,
            true,
            true,
            "skill",
            r#"{"type":"object","properties":{}}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"checks":{"type":"array"},"errors":{"type":"object"},"text":{"type":"string"}},"required":["ok"]}"#,
        ),
        descriptor(
            "ui_hig_search",
            "检索 Apple HIG 原文",
            "在完整内置的 Apple HIG 原文中全文检索，返回「文件.md › 行号」与摘录；用于设计审查时引用带出处的规范，而不是凭记忆。",
            "skills",
            "read",
            "read",
            20_000,
            true,
            true,
            "skill",
            r#"{"type":"object","properties":{"query":{"type":"string","description":"关键词，如 contrast / tab bar / Liquid Glass"},"limit":{"type":"integer","description":"返回条数 1-20，默认 6"}},"required":["query"]}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"count":{"type":"integer"},"results":{"type":"array"},"text":{"type":"string"}},"required":["ok"]}"#,
        ),
        descriptor(
            "web_guidance_search",
            "检索现代 Web 指南",
            "在完整内置的 217 篇 modern-web-guidance 指南中检索现代 HTML/CSS/JS 最佳实践，返回路径与摘录，再用 skill_read 读取全文。",
            "skills",
            "read",
            "read",
            20_000,
            true,
            true,
            "skill",
            r#"{"type":"object","properties":{"query":{"type":"string","description":"关键词，如 dialog / container query / view transition"},"limit":{"type":"integer","description":"返回条数 1-20，默认 6"}},"required":["query"]}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"count":{"type":"integer"},"results":{"type":"array"},"text":{"type":"string"}},"required":["ok"]}"#,
        ),
        descriptor(
            "ui_contrast_check",
            "检查颜色对比度",
            "确定性 WCAG 2.x 对比度计算：传 foreground/background，或 pairs 数组批量检查；返回 ratio、AA/AAA 通过情况与等级。支持 #rgb/#rrggbb/rgb()/rgba()/常见命名色。",
            "skills",
            "read",
            "read",
            15_000,
            true,
            true,
            "design",
            r#"{"type":"object","properties":{"foreground":{"type":"string","description":"前景色（文字色）"},"background":{"type":"string","description":"背景色（必须不透明）"},"large":{"type":"boolean","description":"是否大字号（≥24px 或 ≥18.66px bold）"},"level":{"type":"string","enum":["AA","AAA"],"description":"目标等级，默认 AA"},"pairs":{"type":"array","description":"批量检查：每项 {name, foreground, background, large?}","items":{"type":"object"}}}}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"pairs":{"type":"array"},"failed":{"type":"integer"},"allPass":{"type":"boolean"},"text":{"type":"string"}},"required":["ok"]}"#,
        ),
        descriptor(
            "ui_color_tokens_lint",
            "检查颜色 Token",
            "静态检查 CSS 自定义属性：统计 token、发现重复定义、找出未走 token 的原始颜色，并在存在 --bg/--text 类 token 时自动检查 AA 对比度。只读，不修改文件。",
            "skills",
            "read",
            "read",
            15_000,
            true,
            true,
            "design",
            r#"{"type":"object","properties":{"path":{"type":"string","description":"CSS 文件路径"},"content":{"type":"string","description":"或直接传 CSS 文本"}}}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"tokenCount":{"type":"integer"},"issues":{"type":"array"},"text":{"type":"string"}},"required":["ok"]}"#,
        ),
        descriptor(
            "ui_a11y_lint",
            "静态无障碍检查",
            "对 HTML/JSX/CSS 片段做只读静态无障碍检查：图片 alt、按钮可访问名称、输入框标签、html lang、正数 tabindex、禁止缩放、target=_blank rel、移除 outline 无替代焦点、非交互元素绑定点击等。",
            "skills",
            "read",
            "read",
            15_000,
            true,
            true,
            "design",
            r#"{"type":"object","properties":{"path":{"type":"string","description":"HTML/JSX/CSS 文件路径"},"content":{"type":"string","description":"或直接传文本内容"}}}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"errorCount":{"type":"integer"},"warningCount":{"type":"integer"},"issues":{"type":"array"},"text":{"type":"string"}},"required":["ok"]}"#,
        ),
        descriptor(
            "memory",
            "长期记忆",
            "有限长期记忆：list / write / promote / archive / snapshot。写入默认 unreviewed 仅作上下文参考；用户级全局记忆（level=user）必须 explicitUserRequest=true 才能写入；snapshot 返回会话开始时冻结的快照文本与会话中变更注记。",
            "knowledge",
            "read",
            "read",
            15_000,
            true,
            true,
            "generic",
            r#"{"type":"object","properties":{"action":{"type":"string","enum":["list","write","promote","archive","snapshot"]},"id":{"type":"string"},"level":{"type":"string","enum":["memory","user","rules"]},"title":{"type":"string"},"content":{"type":"string"},"workspaceId":{"type":"string"},"explicitUserRequest":{"type":"boolean"},"sessionId":{"type":"string"},"refresh":{"type":"boolean"}}}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"text":{"type":"string"},"entries":{"type":"array"},"entry":{"type":"object"}},"required":["ok"]}"#,
        ),
        descriptor(
            "session_search",
            "本地会话检索",
            "纯本地关键词/中文二元组检索已同步的历史会话消息，不调用模型（零 Token），返回带会话 id、角色和片段的命中列表。",
            "knowledge",
            "read",
            "read",
            15_000,
            true,
            true,
            "generic",
            r#"{"type":"object","properties":{"query":{"type":"string","description":"检索关键词"},"limit":{"type":"number"},"sessionId":{"type":"string"}},"required":["query"]}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"text":{"type":"string"},"count":{"type":"number"},"results":{"type":"array"}},"required":["ok"]}"#,
        ),
        descriptor(
            "plan_canvas",
            "Plan Canvas 计划画布",
            "可批注的计划：list / get / create / update / annotate / resolve / verdict / pending。批注包含 selector+snippet+comment；verdict 为 approve 或 request-changes；正文修改后 version 递增且原 verdict 失效；pending 返回 shouldBlock 与 feedbackText。",
            "knowledge",
            "read",
            "read",
            15_000,
            true,
            true,
            "generic",
            r#"{"type":"object","properties":{"action":{"type":"string"},"id":{"type":"string"},"title":{"type":"string"},"content":{"type":"string"},"note":{"type":"string"},"selector":{"type":"string"},"snippet":{"type":"string"},"comment":{"type":"string"},"author":{"type":"string"},"annotationId":{"type":"string"},"decision":{"type":"string"},"version":{"type":"number"},"expectedVersion":{"type":"number"},"sessionId":{"type":"string"}}}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"text":{"type":"string"},"plan":{"type":"object"},"pending":{"type":"object"}},"required":["ok"]}"#,
        ),
        descriptor(
            "cron",
            "定时任务",
            "分层触发器：list / preflight / create / update / delete / run-now / claim / result。支持 every:N、每N分钟、*/N * * * *、0 * * * *、M H * * *；先做零 Token 预检（模型未配置、技能缺失、工具缺失、危险命令均阻断）；不会自动执行危险 shell 命令。",
            "knowledge",
            "read",
            "read",
            15_000,
            true,
            true,
            "generic",
            r#"{"type":"object","properties":{"action":{"type":"string"},"id":{"type":"string"},"name":{"type":"string"},"schedule":{"type":"string"},"prompt":{"type":"string"},"workspaceId":{"type":"string"},"sessionId":{"type":"string"},"modelConfigured":{"type":"boolean"},"enabled":{"type":"boolean"},"requiresSkills":{"type":"array"},"requiresCommands":{"type":"array"},"command":{"type":"string"},"now":{"type":"number"},"status":{"type":"string"},"summary":{"type":"string"}}}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"text":{"type":"string"},"jobs":{"type":"array"},"blockedNotices":{"type":"array"},"job":{"type":"object"}},"required":["ok"]}"#,
        ),
        descriptor(
            "document_convert",
            "文档转换（可选 MinerU）",
            "action=status 或 convert。txt/md/json/csv/html/xml/yaml 用内置零依赖文本读取输出 Markdown 到工作区 document-convert/；pdf/Office/OFD 使用可选的本地 MinerU 4.x（缺失则 NEED_SETUP 返回安装说明和 nextAction，不自动下载模型）；禁用遥测，--remote 默认拒绝。",
            "knowledge",
            "read",
            "read",
            600_000,
            false,
            false,
            "generic",
            r#"{"type":"object","properties":{"action":{"type":"string","enum":["status","convert"]},"path":{"type":"string"},"workspaceRoot":{"type":"string"},"tier":{"type":"string"},"remote":{"type":"boolean"}}}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"code":{"type":"string"},"error":{"type":"string"},"hint":{"type":"string"},"nextAction":{"type":"string"},"outputPath":{"type":"string"},"text":{"type":"string"}},"required":["ok"]}"#,
        ),
        descriptor(
            "solver",
            "确定性求解器",
            "action=status / assignment / schedule。assignment 用内置匈牙利算法求精确最优指派（costs 二维矩阵）；schedule 用内置确定性贪心列表调度（tasks: id/duration/deps，machines），返回机器、起止时间、makespan 及 assumptions/constraints；无需 or-tools。",
            "knowledge",
            "read",
            "read",
            30_000,
            true,
            true,
            "generic",
            r#"{"type":"object","properties":{"action":{"type":"string","enum":["status","assignment","schedule"]},"costs":{"type":"array"},"tasks":{"type":"array"},"machines":{"type":"number"},"constraints":{"type":"string"}}}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"text":{"type":"string"},"assignment":{"type":"array"},"schedule":{"type":"array"},"assumptions":{"type":"array"}},"required":["ok"]}"#,
        ),
        descriptor(
            "writing_voice_stats",
            "中文文风体检",
            "纯本地统计中文句长分布、套话密度、四字排比密度、顿号密度、逗号/句，返回 metrics、issues、evidence 与 text（零网络、零模型）。",
            "knowledge",
            "read",
            "read",
            15_000,
            true,
            true,
            "generic",
            r#"{"type":"object","properties":{"text":{"type":"string"},"path":{"type":"string"}}}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"text":{"type":"string"},"score":{"type":"number"},"metrics":{"type":"object"},"issues":{"type":"array"}},"required":["ok"]}"#,
        ),
        descriptor(
            "http_fetch",
            "受控网络抓取",
            "显式只读抓取公开 http/https 页面（本机 curl，无自定义请求头/无账号密码，最多重定向 3 次、2.5MB、30 秒），返回文本（可截断）。用于 RSS / GitHub Releases 等每日简报来源；不自动在后台联网，不携带用户密钥。",
            "knowledge",
            "read",
            "read",
            40_000,
            false,
            true,
            "generic",
            r#"{"type":"object","properties":{"url":{"type":"string","description":"http:// 或 https:// 公开地址"},"maxChars":{"type":"integer","description":"返回文本最大字符数，默认 20000，范围 500-200000"},"timeoutSec":{"type":"integer","description":"超时秒数，默认 15，范围 3-30"}},"required":["url"]}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"code":{"type":"string"},"error":{"type":"string"},"url":{"type":"string"},"bytes":{"type":"number"},"chars":{"type":"number"},"truncated":{"type":"boolean"},"text":{"type":"string"}},"required":["ok"]}"#,
        ),
        descriptor(
            "transcribe_audio",
            "本地语音转写",
            "可选本地 whisper.cpp sidecar：action=status 探测环境/模型；action=transcribe 传用户明确选择的本地音频 path（wav/mp3/m4a/flac/ogg/mp4/webm/aac），模型自动取数据目录 models/whisper/ggml-*.bin 或显式 model；使用 2 线程，完全离线、不上传音频、不自动下载模型，未安装返回 NEED_SETUP。转写写入数据目录 transcripts/<文件名>.md。",
            "knowledge",
            "read",
            "read",
            600_000,
            false,
            false,
            "generic",
            r#"{"type":"object","properties":{"action":{"type":"string","enum":["status","transcribe"]},"path":{"type":"string"},"model":{"type":"string"},"language":{"type":"string","description":"auto 或 zh/en/ja 等语言码"}}}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"code":{"type":"string"},"error":{"type":"string"},"hint":{"type":"string"},"text":{"type":"string"},"outputPath":{"type":"string"},"modelName":{"type":"string"},"elapsedMs":{"type":"number"}},"required":["ok"]}"#,
        ),
        descriptor(
            "daily_brief",
            "每日简报（Horizon 风格）",
            "action=status 查看已有简报表；action=save 传 date（YYYY-MM-DD 可省略）与 items=[{title,url,summary,score,source}]，按 score 降序、maxItems（默认 8）截断、跨日 URL 去重后写入数据目录 daily-brief/YYYY-MM-DD.md；同一天可覆盖重写但不会跨日重复收录同一 URL。只整理传入的真实条目，不编造内容。",
            "knowledge",
            "read",
            "read",
            20_000,
            true,
            false,
            "generic",
            r#"{"type":"object","properties":{"action":{"type":"string","enum":["status","save"]},"date":{"type":"string"},"maxItems":{"type":"integer"},"items":{"type":"array","items":{"type":"object","properties":{"title":{"type":"string"},"url":{"type":"string"},"summary":{"type":"string"},"score":{"type":"number"},"source":{"type":"string"}}}}}}"#,
            r#"{"type":"object","properties":{"ok":{"type":"boolean"},"written":{"type":"boolean"},"outputPath":{"type":"string"},"count":{"type":"number"},"skippedDuplicates":{"type":"number"},"titles":{"type":"array"},"text":{"type":"string"}},"required":["ok"]}"#,
        ),
    ]
}

pub fn native_descriptor(id: &str) -> Option<Json> {
    // Legacy skill tool names are hidden from the catalog but remain executable aliases.
    native_descriptors_all().into_iter().find(|d| d.str_field("id") == id)
}

pub fn native_label(id: &str) -> String {
    match id {
        "fs_list" => "列出目录",
        "fs_read" => "读取文件",
        "fs_search" => "搜索目录",
        "fs_write" => "写入文件",
        "fs_edit" => "编辑文件",
        "fs_delete" => "删除文件",
        "run_command" => "运行 PowerShell",
        "browser" => "无头浏览器",
        "computer" => "电脑操作",
        "diagnose" => "诊断与修复基线",
        "polyglot" => "多语言运行时与排障",
        "skill" => "技能中枢",
        "skill_list" => "列出技能",
        "skill_read" => "读取技能原文",
        "skill_search" => "检索技能与知识库",
        "skill_doctor" | "doctor" => "系统自检",
        "ui_hig_search" => "检索 Apple HIG 原文",
        "web_guidance_search" => "检索现代 Web 指南",
        "ui_contrast_check" => "检查颜色对比度",
        "ui_color_tokens_lint" => "检查颜色 Token",
        "ui_a11y_lint" => "静态无障碍检查",
        "memory" => "长期记忆",
        "session_search" => "本地会话检索",
        "plan_canvas" => "Plan Canvas 计划画布",
        "cron" => "定时任务",
        "document_convert" => "文档转换",
        "solver" => "确定性求解器",
        "writing_voice_stats" => "中文文风体检",
        "http_fetch" => "受控网络抓取",
        "transcribe_audio" => "本地语音转写",
        "daily_brief" => "每日简报",
        _ => id,
    }
    .to_string()
}

// ---------------------------------------------------------------------------
// External tool registration
// ---------------------------------------------------------------------------

fn source_default_permission(source: &str) -> &'static str {
    match source {
        "github" => "network",
        "subagent" => "subagent",
        "plugin" => "plugin",
        "mcp" => "plugin",
        _ => "read",
    }
}

fn source_default_effect(source: &str) -> &'static str {
    match source {
        "github" => "network",
        "plugin" => "external",
        "subagent" => "external",
        "mcp" => "external",
        _ => "read",
    }
}

fn normalize_external_descriptor(source: &str, tool: &str, raw: Option<&Json>) -> Json {
    let label_raw = raw
        .map(|r| {
            let t = r.str_field("title");
            if !t.trim().is_empty() {
                return t;
            }
            let l = r.str_field("label");
            if !l.trim().is_empty() {
                return l;
            }
            let d = r.str_field("description");
            d.chars().take(48).collect::<String>()
        })
        .unwrap_or_default();
    let label = if label_raw.trim().is_empty() {
        tool.to_string()
    } else {
        label_raw
    };
    let description = raw.map(|r| r.str_field("description")).unwrap_or_default();
    let input_schema = raw
        .and_then(|r| r.get("inputSchema").or_else(|| r.get("input_schema")))
        .cloned()
        .unwrap_or_else(|| j(r#"{"type":"object","properties":{}}"#));
    let output_schema = raw
        .and_then(|r| r.get("outputSchema").or_else(|| r.get("output_schema")))
        .cloned()
        .unwrap_or_else(|| j(r#"{"type":"object"}"#));
    let pick = |key: &str, def: &str| -> String {
        raw.map(|r| r.str_field(key))
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| def.to_string())
    };
    let side_effect = pick("sideEffect", source_default_effect(source));
    let required_permission = pick("requiredPermission", source_default_permission(source));
    let renderer = pick("renderer", "generic");
    let timeout_raw = raw.map(|r| r.int_field("timeout", 0)).unwrap_or(0);
    let timeout = if timeout_raw > 0 {
        timeout_raw.clamp(1000, 600_000)
    } else {
        EXTERNAL_DEFAULT_TIMEOUT
    };
    let cancellable = raw.map(|r| r.bool_field("cancellable")).unwrap_or(true);
    let parallel_safe = raw
        .map(|r| r.bool_field("parallelSafe"))
        .unwrap_or(source == "github");
    Json::obj(vec![
        ("id", Json::Str(tool.to_string())),
        ("source", Json::Str(source.to_string())),
        ("title", Json::Str(label)),
        ("description", Json::Str(description)),
        ("inputSchema", input_schema),
        ("outputSchema", output_schema),
        ("sideEffect", Json::Str(side_effect)),
        ("timeout", Json::Num(timeout as f64)),
        ("cancellable", Json::Bool(cancellable)),
        ("parallelSafe", Json::Bool(parallel_safe)),
        ("requiredPermission", Json::Str(required_permission)),
        ("renderer", Json::Str(renderer)),
    ])
}

fn valid_tool_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
}

fn upsert_external(desc: Json) -> bool {
    let id = desc.str_field("id");
    let source = desc.str_field("source");
    let mut tools = lock_external();
    if let Some(existing) = tools
        .iter_mut()
        .find(|t| t.str_field("id") == id && t.str_field("source") == source)
    {
        *existing = desc;
        return true;
    }
    if tools.len() >= MAX_EXTERNAL_TOOLS {
        tools.remove(0);
    }
    tools.push(desc);
    true
}

/// Replace every ToolHost entry whose source is `mcp` with the current discovered MCP tools.
/// Called by the MCP manager after connect / refresh / remove.
pub fn sync_mcp_tools(raw_tools: Vec<Json>) {
    let mut ids: Vec<String> = Vec::new();
    {
        let mut tools = lock_external();
        tools.retain(|t| t.str_field("source") != "mcp");
        for raw in raw_tools {
            let id = raw.str_field("id");
            if !valid_tool_id(&id) || id.starts_with("__") {
                continue;
            }
            if tools.len() >= MAX_EXTERNAL_TOOLS {
                break;
            }
            ids.push(id.clone());
            tools.push(normalize_external_descriptor("mcp", &id, Some(&raw)));
        }
    }
    events::emit(
        "tools.updated",
        "",
        vec![
            ("source", Json::Str("mcp".to_string())),
            (
                "registered",
                Json::Arr(ids.iter().cloned().map(Json::Str).collect()),
            ),
            ("externalCount", Json::Num(lock_external().len() as f64)),
        ],
    );
}

pub fn register_external(payload: &Json) -> Result<Json, String> {
    let source = {
        let s = payload.str_field("source");
        if s.is_empty() {
            "plugin".to_string()
        } else {
            s
        }
    };
    if source == "native" || !policy::TOOL_SOURCES.contains(&source.as_str()) {
        return Err(format!("不支持的工具来源：{}", source));
    }
    let mut raw_list: Vec<Json> = Vec::new();
    if let Some(arr) = payload.get("tools").and_then(|v| v.as_array()) {
        raw_list.extend(arr.iter().cloned());
    } else if payload.get("id").is_some() || payload.get("name").is_some() || payload.get("descriptor").is_some() {
        raw_list.push(payload.get("descriptor").cloned().unwrap_or_else(|| payload.clone()));
    }
    if raw_list.is_empty() {
        return Err("缺少要注册的工具描述（tools 数组或单个描述对象）".to_string());
    }
    let native_ids: Vec<String> = native_descriptors_all().iter().map(|d| d.str_field("id")).collect();
    let mut registered: Vec<String> = Vec::new();
    let mut skipped: Vec<String> = Vec::new();
    for raw in raw_list {
        let mut tool = raw.str_field("id");
        if tool.is_empty() {
            tool = raw.str_field("name");
        }
        if !valid_tool_id(&tool) || tool.starts_with("__") {
            skipped.push(tool);
            continue;
        }
        if native_ids.iter().any(|n| n == &tool) {
            skipped.push(tool);
            continue;
        }
        let item_source = {
            let s = raw.str_field("source");
            if s.is_empty() {
                source.clone()
            } else if policy::TOOL_SOURCES.contains(&s.as_str()) && s != "native" {
                s
            } else {
                source.clone()
            }
        };
        let desc = normalize_external_descriptor(&item_source, &tool, Some(&raw));
        upsert_external(desc);
        if !registered.contains(&tool) {
            registered.push(tool);
        }
    }
    let total_external = lock_external().len();
    events::emit(
        "tools.updated",
        "",
        vec![
            ("source", Json::Str(source.clone())),
            ("registered", Json::Arr(registered.iter().cloned().map(Json::Str).collect())),
            ("externalCount", Json::Num(total_external as f64)),
        ],
    );
    Ok(Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("source", Json::Str(source)),
        ("registered", Json::Arr(registered.iter().cloned().map(Json::Str).collect())),
        ("skipped", Json::Arr(skipped.into_iter().map(Json::Str).collect())),
        ("counts", tools_counts()),
    ]))
}

fn tools_counts() -> Json {
    let native = native_descriptors().len();
    let external = lock_external().len();
    Json::obj(vec![
        ("native", Json::Num(native as f64)),
        ("external", Json::Num(external as f64)),
        ("total", Json::Num((native + external) as f64)),
    ])
}

pub fn catalog() -> Json {
    let mut tools = native_descriptors();
    tools.extend(lock_external().iter().cloned());
    let permissions: Vec<Json> = policy::PERMISSION_MODES
        .iter()
        .map(|m| policy::capabilities(m))
        .collect();
    let sources: Vec<Json> = policy::TOOL_SOURCES.iter().map(|s| Json::Str((*s).to_string())).collect();
    Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("version", Json::Str(crate::APP_VERSION.to_string())),
        ("toolHost", Json::Str("ToolHost".to_string())),
        (
            "pipeline",
            Json::Arr(
                ["validate", "policy", "approval", "execute", "envelope", "audit"]
                    .iter()
                    .map(|s| Json::Str((*s).to_string()))
                    .collect(),
            ),
        ),
        ("counts", tools_counts()),
        ("tools", Json::Arr(tools)),
        ("permissions", Json::Arr(permissions)),
        ("framework", crate::framework::snapshot()),
        ("sources", Json::Arr(sources)),
    ])
}

// ---------------------------------------------------------------------------
// Argument extraction / validation
// ---------------------------------------------------------------------------

fn extract_args(payload: &Json) -> Json {
    if let Some(v) = payload.get("args") {
        return v.clone();
    }
    let mut items: Vec<(String, Json)> = Vec::new();
    for key in [
        "path",
        "content",
        "overwrite",
        "append",
        "old_text",
        "new_text",
        "replace_all",
        "query",
        "max_results",
        "start_line",
        "end_line",
        "max_chars",
        "command",
        "cwd",
        "timeout_ms",
        "recursive",
        "startLine",
        "endLine",
        "maxChars",
        "oldText",
        "newText",
        "replaceAll",
        "maxResults",
        "timeoutMs",
        "action",
        "url",
        "ref",
        "selector",
        "text",
        "key",
        "value",
        "direction",
        "amount",
        "ms",
        "expression",
        "full_page",
        "fullPage",
        "wait_ms",
        "waitMs",
        "window",
        "app",
        "x",
        "y",
        "button",
        "count",
        "click_count",
        "clickCount",
        "from_x",
        "from_y",
        "to_x",
        "to_y",
        "fromX",
        "fromY",
        "toX",
        "toY",
        "x1",
        "y1",
        "x2",
        "y2",
        "include_elements",
        "max_elements",
        "label",
        "baseline_fingerprint",
        "baselineFingerprint",
    ] {
        if let Some(v) = payload.get(key) {
            items.push((key.to_string(), v.clone()));
        }
    }
    Json::Obj(items)
}

fn get_any<'a>(args: &'a Json, keys: &[&str]) -> Option<&'a Json> {
    for k in keys {
        if let Some(v) = args.get(k) {
            if !matches!(v, Json::Null) {
                return Some(v);
            }
        }
    }
    None
}

fn v_err(message: impl Into<String>) -> (String, String) {
    ("INVALID_ARGS".to_string(), message.into())
}

fn val_required_str(args: &Json, keys: &[&str], label: &str, max_chars: usize) -> Result<String, (String, String)> {
    let v = get_any(args, keys).ok_or_else(|| v_err(format!("缺少必填参数 {}（{}）", keys[0], label)))?;
    let s = match v {
        Json::Str(s) => s.clone(),
        _ => return Err(v_err(format!("参数 {} 必须是字符串", keys[0]))),
    };
    if s.trim().is_empty() {
        return Err(v_err(format!("参数 {} 不能为空", keys[0])));
    }
    if s.chars().count() > max_chars {
        return Err(v_err(format!("参数 {} 过长（上限 {} 字符）", keys[0], max_chars)));
    }
    Ok(s)
}

fn val_optional_str(args: &Json, keys: &[&str], max_chars: usize) -> Result<(), (String, String)> {
    if let Some(v) = get_any(args, keys) {
        match v {
            Json::Str(s) => {
                if s.chars().count() > max_chars {
                    return Err(v_err(format!("参数 {} 过长（上限 {} 字符）", keys[0], max_chars)));
                }
            }
            _ => return Err(v_err(format!("参数 {} 必须是字符串", keys[0]))),
        }
    }
    Ok(())
}

fn val_optional_number(args: &Json, keys: &[&str]) -> Result<(), (String, String)> {
    if let Some(v) = get_any(args, keys) {
        match v {
            Json::Num(n) if n.is_finite() => {}
            Json::Str(s) if s.trim().parse::<f64>().map(|n| n.is_finite()).unwrap_or(false) => {}
            _ => return Err(v_err(format!("参数 {} 必须是数字", keys[0]))),
        }
    }
    Ok(())
}

fn val_optional_bool(args: &Json, keys: &[&str]) -> Result<(), (String, String)> {
    if let Some(v) = get_any(args, keys) {
        match v {
            Json::Bool(_) => {}
            Json::Str(s) if s.eq_ignore_ascii_case("true") || s.eq_ignore_ascii_case("false") => {}
            _ => return Err(v_err(format!("参数 {} 必须是布尔值", keys[0]))),
        }
    }
    Ok(())
}

fn validate_native_args(tool: &str, args: &Json) -> Result<(), (String, String)> {
    if !matches!(args, Json::Obj(_)) {
        return Err(v_err("参数 args 必须是 JSON 对象"));
    }
    match tool {
        "fs_list" => {
            val_optional_str(args, &["path"], 1000)?;
        }
        "fs_read" => {
            val_required_str(args, &["path"], "文件路径", 1000)?;
            val_optional_number(args, &["start_line", "startLine"])?;
            val_optional_number(args, &["end_line", "endLine"])?;
            val_optional_number(args, &["max_chars", "maxChars"])?;
        }
        "fs_search" => {
            val_required_str(args, &["query"], "搜索关键词", 200)?;
            val_optional_str(args, &["path"], 1000)?;
            val_optional_number(args, &["max_results", "maxResults"])?;
        }
        "fs_write" => {
            val_required_str(args, &["path"], "文件路径", 1000)?;
            let v = get_any(args, &["content"]).ok_or_else(|| v_err("缺少必填参数 content（写入内容）"))?;
            let content = match v {
                Json::Str(s) => s,
                _ => return Err(v_err("参数 content 必须是字符串")),
            };
            if content.encode_utf16().count() > 500_000 {
                return Err(v_err("单次写入内容超过 50 万字符上限，请拆分写入"));
            }
            val_optional_bool(args, &["overwrite"])?;
            val_optional_bool(args, &["append"])?;
        }
        "fs_edit" => {
            val_required_str(args, &["path"], "文件路径", 1000)?;
            val_required_str(args, &["old_text", "oldText"], "原文本", 100_000)?;
            let v = get_any(args, &["new_text", "newText"]).ok_or_else(|| v_err("缺少必填参数 new_text（替换文本）"))?;
            let new_text = match v {
                Json::Str(s) => s,
                _ => return Err(v_err("参数 new_text 必须是字符串")),
            };
            if new_text.encode_utf16().count() > 500_000 {
                return Err(v_err("参数 new_text 过长（上限 500000 字符）"));
            }
            val_optional_bool(args, &["replace_all", "replaceAll"])?;
        }
        "fs_delete" => {
            val_required_str(args, &["path"], "路径", 1000)?;
            val_optional_bool(args, &["recursive"])?;
        }
        "run_command" => {
            let command = val_required_str(args, &["command"], "命令文本", 20_000)?;
            if command.encode_utf16().count() > 20_000 {
                return Err(v_err("命令过长（上限 20000 字符）"));
            }
            val_optional_str(args, &["cwd"], 1000)?;
            val_optional_number(args, &["timeout_ms", "timeoutMs"])?;
        }
        "browser" => {
            let action = val_required_str(args, &["action"], "浏览器动作", 32)?.trim().to_ascii_lowercase();
            const ACTIONS: [&str; 14] = [
                "open", "read", "click", "type", "press", "select", "scroll", "wait", "back", "forward",
                "reload", "eval", "screenshot", "close",
            ];
            if !ACTIONS.contains(&action.as_str()) {
                return Err(v_err(format!(
                    "不支持的浏览器动作：{}（可用：{}）",
                    action,
                    ACTIONS.join(" / ")
                )));
            }
            val_optional_str(args, &["url"], 4096)?;
            val_optional_str(args, &["ref"], 64)?;
            val_optional_str(args, &["selector"], 512)?;
            val_optional_str(args, &["text"], 10_000)?;
            val_optional_str(args, &["key"], 32)?;
            val_optional_str(args, &["value"], 500)?;
            val_optional_str(args, &["direction"], 16)?;
            val_optional_str(args, &["expression"], 20_000)?;
            val_optional_number(args, &["amount", "ms", "wait_ms", "waitMs", "max_chars", "maxChars"])?;
            val_optional_bool(args, &["full_page", "fullPage"])?;
            match action.as_str() {
                "open" => {
                    val_required_str(args, &["url"], "网址", 4096)?;
                }
                "click" => {
                    let has_ref = get_any(args, &["ref"]).and_then(|v| match v { Json::Str(s) => Some(!s.trim().is_empty()), _ => None }).unwrap_or(false);
                    let has_sel = get_any(args, &["selector"]).and_then(|v| match v { Json::Str(s) => Some(!s.trim().is_empty()), _ => None }).unwrap_or(false);
                    if !has_ref && !has_sel {
                        return Err(v_err("click 需要 ref（来自页面快照）或 selector（CSS 选择器）"));
                    }
                }
                "type" => {
                    let has_ref = get_any(args, &["ref"]).and_then(|v| match v { Json::Str(s) => Some(!s.trim().is_empty()), _ => None }).unwrap_or(false);
                    let has_sel = get_any(args, &["selector"]).and_then(|v| match v { Json::Str(s) => Some(!s.trim().is_empty()), _ => None }).unwrap_or(false);
                    if !has_ref && !has_sel {
                        return Err(v_err("type 需要 ref（来自页面快照）或 selector（CSS 选择器）"));
                    }
                    match get_any(args, &["text"]) {
                        Some(Json::Str(s)) => {
                            if s.chars().count() > 10_000 {
                                return Err(v_err("参数 text 过长（上限 10000 字符）"));
                            }
                        }
                        _ => return Err(v_err("type 需要字符串参数 text（要输入的内容）")),
                    }
                }
                "press" => {
                    val_required_str(args, &["key"], "按键", 32)?;
                }
                "select" => {
                    let has_ref = get_any(args, &["ref"]).and_then(|v| match v { Json::Str(s) => Some(!s.trim().is_empty()), _ => None }).unwrap_or(false);
                    let has_sel = get_any(args, &["selector"]).and_then(|v| match v { Json::Str(s) => Some(!s.trim().is_empty()), _ => None }).unwrap_or(false);
                    if !has_ref && !has_sel {
                        return Err(v_err("select 需要 ref（来自页面快照）或 selector（CSS 选择器）"));
                    }
                    val_required_str(args, &["value"], "选项值", 500)?;
                }
                "scroll" => {
                    if let Some(d) = get_any(args, &["direction"]) {
                        if let Json::Str(s) = d {
                            let low = s.trim().to_ascii_lowercase();
                            if !low.is_empty() && !matches!(low.as_str(), "down" | "up" | "top" | "bottom") {
                                return Err(v_err("direction 仅支持 down / up / top / bottom"));
                            }
                        }
                    }
                }
                "eval" => {
                    val_required_str(args, &["expression"], "JavaScript 表达式", 20_000)?;
                }
                _ => {}
            }
        }
        "computer" => {
            let action = val_required_str(args, &["action"], "电脑操作动作", 32)?.trim().to_ascii_lowercase();
            const ACTIONS: [&str; 12] = [
                "list_apps", "list_windows", "state", "screenshot", "activate", "click", "type", "press",
                "set_value", "scroll", "drag", "close",
            ];
            if !ACTIONS.contains(&action.as_str()) {
                return Err(v_err(format!(
                    "不支持的电脑操作动作：{}（可用：{}）",
                    action,
                    ACTIONS.join(" / ")
                )));
            }
            val_optional_str(args, &["app"], 260)?;
            val_optional_str(args, &["window"], 64)?;
            val_optional_str(args, &["ref"], 64)?;
            val_optional_str(args, &["text"], 20_000)?;
            val_optional_str(args, &["key"], 128)?;
            val_optional_str(args, &["value"], 20_000)?;
            val_optional_str(args, &["button"], 16)?;
            val_optional_str(args, &["direction"], 16)?;
            val_optional_number(
                args,
                &[
                    "x", "y", "count", "click_count", "clickCount", "amount", "from_x", "from_y", "to_x", "to_y",
                    "fromX", "fromY", "toX", "toY", "x1", "y1", "x2", "y2", "max_elements", "maxElements",
                ],
            )?;
            val_optional_bool(args, &["include_elements", "includeElements"])?;
            if let Some(b) = get_any(args, &["button"]) {
                if let Json::Str(s) = b {
                    let low = s.trim().to_ascii_lowercase();
                    if !low.is_empty() && !matches!(low.as_str(), "left" | "right" | "middle") {
                        return Err(v_err("button 仅支持 left / right / middle"));
                    }
                }
            }
            let has_ref = get_any(args, &["ref"])
                .and_then(|v| match v { Json::Str(s) => Some(!s.trim().is_empty()), _ => None })
                .unwrap_or(false);
            let has_xy = get_any(args, &["x"]).is_some() && get_any(args, &["y"]).is_some();
            match action.as_str() {
                "click" => {
                    if !has_ref && !has_xy {
                        return Err(v_err("click 需要 ref（来自 state 的控件引用）或 x/y（窗口内归一化坐标 0-1000）"));
                    }
                }
                "type" => {
                    let has_text = get_any(args, &["text"]).and_then(|v| match v { Json::Str(s) => Some(!s.is_empty()), _ => None }).unwrap_or(false);
                    if !has_text {
                        return Err(v_err("type 需要非空字符串参数 text（要输入的文本）"));
                    }
                }
                "press" => {
                    val_required_str(args, &["key"], "按键", 128)?;
                }
                "set_value" => {
                    if !has_ref {
                        return Err(v_err("set_value 需要 ref（来自 state 的控件引用，例如 e3）"));
                    }
                    if get_any(args, &["value"]).is_none() {
                        return Err(v_err("set_value 需要字符串参数 value（要设置的文本，可为空字符串）"));
                    }
                }
                "drag" => {
                    let has_from = get_any(args, &["from_x", "fromX", "x1"]).is_some() && get_any(args, &["from_y", "fromY", "y1"]).is_some();
                    let has_to = get_any(args, &["to_x", "toX", "x2"]).is_some() && get_any(args, &["to_y", "toY", "y2"]).is_some();
                    if !has_from || !has_to {
                        return Err(v_err("drag 需要 from_x/from_y 与 to_x/to_y（均为窗口内归一化坐标 0-1000）"));
                    }
                }
                "scroll" => {
                    if let Some(d) = get_any(args, &["direction"]) {
                        if let Json::Str(s) = d {
                            let low = s.trim().to_ascii_lowercase();
                            if !low.is_empty() && !matches!(low.as_str(), "up" | "down") {
                                return Err(v_err("direction 仅支持 up / down"));
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        "diagnose" => {
            if let Some(a) = get_any(args, &["action"]) {
                let low = match a {
                    Json::Str(s) => s.trim().to_ascii_lowercase(),
                    _ => return Err(v_err("参数 action 必须是字符串")),
                };
                if !low.is_empty() && !matches!(low.as_str(), "baseline" | "verify") {
                    return Err(v_err("diagnose action 仅支持 baseline / verify"));
                }
            }
            val_optional_str(args, &["cwd"], 1000)?;
            val_optional_str(args, &["command"], 20_000)?;
            val_optional_str(args, &["label"], 120)?;
            val_optional_str(args, &["baseline_fingerprint", "baselineFingerprint"], 64)?;
            val_optional_number(args, &["timeout_ms", "timeoutMs"])?;
        }
        "polyglot" => {
            let action = val_required_str(args, &["action"], "多语言动作", 32)?
                .trim()
                .to_ascii_lowercase();
            const ACTIONS: [&str; 4] = ["detect", "analyze", "run", "troubleshoot"];
            if !ACTIONS.contains(&action.as_str()) {
                return Err(v_err(format!(
                    "不支持的多语言动作：{}（可用：{}）",
                    action,
                    ACTIONS.join(" / ")
                )));
            }
            val_optional_str(args, &["cwd"], 1000)?;
            val_optional_str(args, &["task"], 32)?;
            val_optional_str(args, &["command"], 20_000)?;
            val_optional_str(args, &["language"], 32)?;
            val_optional_str(args, &["error"], 12_000)?;
            val_optional_number(args, &["timeout_ms", "timeoutMs"])?;
            let task = get_any(args, &["task"])
                .and_then(|v| match v {
                    Json::Str(s) => Some(s.trim().to_ascii_lowercase()),
                    _ => None,
                })
                .unwrap_or_default();
            if !task.is_empty() && !matches!(task.as_str(), "install" | "build" | "run" | "test" | "lint") {
                return Err(v_err("task 仅支持 install / build / run / test / lint"));
            }
            let has_command = get_any(args, &["command"])
                .and_then(|v| match v {
                    Json::Str(s) => Some(!s.trim().is_empty()),
                    _ => None,
                })
                .unwrap_or(false);
            if action == "run" && !has_command && task.is_empty() {
                return Err(v_err("polyglot run 需要传入 command，或传入 task（install / build / run / test / lint）"));
            }
        }
        "skill" => {
            let action = get_any(args, &["action"])
                .and_then(|v| match v {
                    Json::Str(s) => Some(s.trim().to_lowercase()),
                    _ => None,
                })
                .unwrap_or_default();
            match action.as_str() {
                "auto" | "route" => {
                    let has_text = ["task", "query", "skill"]
                        .iter()
                        .any(|k| matches!(get_any(args, &[k]), Some(Json::Str(s)) if !s.trim().is_empty()));
                    if !has_text {
                        return Err(v_err("skill action=auto 需要 task（任务描述）或 skill（技能命令名）"));
                    }
                    val_optional_str(args, &["task", "skill", "query"], 2000)?;
                    val_optional_number(args, &["max_chars", "maxChars"])?;
                }
                "list" => {
                    val_optional_bool(args, &["include_content", "includeContent"])?;
                }
                "read" => {
                    let has_path = get_any(args, &["path", "name"])
                        .and_then(|v| match v {
                            Json::Str(s) => Some(!s.trim().is_empty()),
                            _ => None,
                        })
                        .unwrap_or(false);
                    if !has_path {
                        return Err(v_err("skill action=read 需要 path（如 apple-design/SKILL.md）或 name（如 apple-design）"));
                    }
                    val_optional_str(args, &["path", "name"], 300)?;
                    val_optional_number(args, &["max_chars", "maxChars"])?;
                }
                "search" => {
                    val_required_str(args, &["query"], "检索关键词", 500)?;
                    val_optional_str(args, &["scope"], 40)?;
                    val_optional_number(args, &["limit"])?;
                }
                "doctor" => {}
                "hig" | "web" => {
                    val_required_str(args, &["query"], "检索关键词", 500)?;
                    val_optional_number(args, &["limit"])?;
                }
                "contrast" => {
                    if get_any(args, &["foreground"]).is_none() && get_any(args, &["pairs"]).is_none() {
                        return Err(v_err("skill action=contrast 需要 foreground + background，或 pairs 数组"));
                    }
                    val_optional_str(args, &["foreground", "background", "name"], 120)?;
                    val_optional_str(args, &["level"], 8)?;
                    val_optional_bool(args, &["large"])?;
                }
                "tokens" | "a11y" => {
                    if get_any(args, &["path"]).is_none() && get_any(args, &["content"]).is_none() {
                        return Err(v_err("skill action=tokens/a11y 需要 path（文件路径）或 content（文本内容）"));
                    }
                    val_optional_str(args, &["path"], 300)?;
                }
                _ => return Err(v_err("skill action 仅支持 auto / list / read / search / doctor / hig / web / contrast / tokens / a11y")),
            }
        }
        "skill_list" => {
            val_optional_bool(args, &["include_content", "includeContent"])?;
        }
        "skill_read" => {
            let has_path = get_any(args, &["path", "name"])
                .and_then(|v| match v { Json::Str(s) => Some(!s.trim().is_empty()), _ => None })
                .unwrap_or(false);
            if !has_path {
                return Err(v_err("skill_read 需要 path（如 apple-design/SKILL.md）或 name（如 apple-design）"));
            }
            val_optional_str(args, &["path", "name"], 300)?;
            val_optional_number(args, &["max_chars", "maxChars"])?;
        }
        "skill_search" => {
            val_required_str(args, &["query"], "检索关键词", 500)?;
            val_optional_str(args, &["scope"], 40)?;
            val_optional_number(args, &["limit"])?;
        }
        "skill_doctor" | "doctor" => {}
        "ui_hig_search" | "web_guidance_search" => {
            val_required_str(args, &["query"], "检索关键词", 500)?;
            val_optional_number(args, &["limit"])?;
        }
        "ui_contrast_check" => {
            if get_any(args, &["foreground"]).is_none() && get_any(args, &["pairs"]).is_none() {
                return Err(v_err("ui_contrast_check 需要 foreground + background，或 pairs 数组"));
            }
            val_optional_str(args, &["foreground", "background", "name"], 120)?;
            val_optional_str(args, &["level"], 8)?;
            val_optional_bool(args, &["large"])?;
        }
        "ui_color_tokens_lint" | "ui_a11y_lint" => {
            if get_any(args, &["path"]).is_none() && get_any(args, &["content"]).is_none() {
                return Err(v_err("需要 path（文件路径）或 content（文本内容）"));
            }
            val_optional_str(args, &["path"], 1000)?;
            val_optional_str(args, &["content"], 1_000_000)?;
        }
        "memory" => {
            let action = args.str_field("action").trim().to_ascii_lowercase();
            if !action.is_empty() && !matches!(action.as_str(), "list" | "write" | "promote" | "archive" | "snapshot") {
                return Err(v_err("memory action 仅支持 list / write / promote / archive / snapshot"));
            }
            if matches!(action.as_str(), "write" | "promote" | "archive") {
                if action == "write" && args.str_field("content").trim().is_empty() {
                    return Err(v_err("memory write 需要 content"));
                }
                if action != "write" && args.str_field("id").trim().is_empty() {
                    return Err(v_err("memory promote/archive 需要 id"));
                }
            }
            if action == "snapshot" && args.str_field("sessionId").trim().is_empty() {
                return Err(v_err("memory snapshot 需要 sessionId"));
            }
            val_optional_str(args, &["action", "id", "level", "title", "workspaceId", "sessionId", "source"], 4000)?;
            val_optional_str(args, &["content"], 40_000)?;
            val_optional_bool(args, &["explicitUserRequest", "refresh"])?;
        }
        "session_search" => {
            if args.str_field("query").trim().is_empty() && args.str_field("q").trim().is_empty() {
                return Err(v_err("session_search 需要 query（检索关键词）"));
            }
            val_optional_str(args, &["query", "q", "sessionId"], 1000)?;
            val_optional_number(args, &["limit"])?;
        }
        "plan_canvas" => {
            let action = args.str_field("action").trim().to_ascii_lowercase();
            if !action.is_empty()
                && !matches!(action.as_str(), "list" | "get" | "create" | "update" | "annotate" | "resolve" | "verdict" | "pending")
            {
                return Err(v_err("plan_canvas action 仅支持 list / get / create / update / annotate / resolve / verdict / pending"));
            }
            if matches!(action.as_str(), "get" | "update" | "annotate" | "resolve" | "verdict") && args.str_field("id").trim().is_empty() {
                return Err(v_err("plan_canvas 该动作需要计划 id"));
            }
            if action == "create" && args.str_field("content").trim().is_empty() {
                return Err(v_err("plan_canvas create 需要 content"));
            }
            if action == "annotate" && args.str_field("comment").trim().is_empty() {
                return Err(v_err("plan_canvas annotate 需要 comment"));
            }
            val_optional_str(args, &["action", "id", "title", "selector", "author", "annotationId", "decision", "sessionId", "sourcePath"], 4000)?;
            val_optional_str(args, &["content", "comment", "note", "snippet"], 200_000)?;
            val_optional_number(args, &["version", "expectedVersion"])?;
        }
        "cron" => {
            let action = args.str_field("action").trim().to_ascii_lowercase();
            if !action.is_empty()
                && !matches!(action.as_str(), "list" | "preflight" | "create" | "update" | "delete" | "run-now" | "run_now" | "claim" | "result")
            {
                return Err(v_err("cron action 仅支持 list / preflight / create / update / delete / run-now / claim / result"));
            }
            if matches!(action.as_str(), "update" | "delete" | "run-now" | "run_now" | "result") && args.str_field("id").trim().is_empty() {
                return Err(v_err("cron 该动作需要 id"));
            }
            val_optional_str(args, &["action", "id", "name", "schedule", "workspaceId", "sessionId", "command", "status"], 4000)?;
            val_optional_str(args, &["prompt", "summary"], 40_000)?;
            val_optional_bool(args, &["modelConfigured", "enabled"])?;
            val_optional_number(args, &["now"])?;
        }
        "document_convert" => {
            let action = args.str_field("action").trim().to_ascii_lowercase();
            if !action.is_empty() && !matches!(action.as_str(), "status" | "convert") {
                return Err(v_err("document_convert action 仅支持 status / convert"));
            }
            if action == "convert" && args.str_field("path").trim().is_empty() {
                return Err(v_err("document_convert convert 需要 path"));
            }
            val_optional_str(args, &["action", "tier"], 40)?;
            val_optional_str(args, &["path", "workspaceRoot"], 2000)?;
            val_optional_bool(args, &["remote"])?;
        }
        "solver" => {
            let action = args.str_field("action").trim().to_ascii_lowercase();
            if !action.is_empty() && !matches!(action.as_str(), "status" | "assignment" | "assign" | "schedule" | "scheduling") {
                return Err(v_err("solver action 仅支持 status / assignment / schedule"));
            }
            if action == "assignment" && args.get("costs").is_none() {
                return Err(v_err("solver assignment 需要 costs 二维数组"));
            }
            if action.starts_with("sched") && args.get("tasks").is_none() {
                return Err(v_err("solver schedule 需要 tasks 数组"));
            }
            val_optional_str(args, &["action", "constraints"], 4000)?;
            val_optional_number(args, &["machines"])?;
        }
        "writing_voice_stats" => {
            if args.str_field("text").trim().is_empty() && args.str_field("path").trim().is_empty() {
                return Err(v_err("writing_voice_stats 需要 text（文本）或 path（文本文件路径）"));
            }
            val_optional_str(args, &["text"], 500_000)?;
            val_optional_str(args, &["path"], 2000)?;
        }
        "http_fetch" => {
            if args.str_field("url").trim().is_empty() {
                return Err(v_err("http_fetch 需要 url"));
            }
            val_optional_str(args, &["url"], 4096)?;
            val_optional_number(args, &["maxChars", "timeoutSec"])?;
        }
        "transcribe_audio" => {
            let action = args.str_field("action").trim().to_ascii_lowercase();
            if !action.is_empty() && !matches!(action.as_str(), "status" | "transcribe") {
                return Err(v_err("transcribe_audio action 仅支持 status / transcribe"));
            }
            if action == "transcribe" && args.str_field("path").trim().is_empty() {
                return Err(v_err("transcribe_audio transcribe 需要 path（本地音频路径）"));
            }
            val_optional_str(args, &["action"], 40)?;
            val_optional_str(args, &["path", "model"], 2000)?;
            val_optional_str(args, &["language"], 16)?;
        }
        "daily_brief" => {
            let action = args.str_field("action").trim().to_ascii_lowercase();
            if !action.is_empty() && !matches!(action.as_str(), "status" | "save") {
                return Err(v_err("daily_brief action 仅支持 status / save"));
            }
            if action == "save" {
                match args.get("items").and_then(|v| v.as_array()) {
                    Some(items) => {
                        if items.len() > 300 {
                            return Err(v_err("daily_brief items 一次最多 300 条"));
                        }
                    }
                    None => return Err(v_err("daily_brief save 需要 items 数组")),
                }
            }
            val_optional_str(args, &["action", "date"], 40)?;
            val_optional_number(args, &["maxItems"])?;
        }
        _ => return Err(v_err(format!("未注册的原生工具：{}", tool))),
    }
    Ok(())
}

fn arg_to_native(args: &Json, mode: &str, workspace_root: &str) -> Json {
    let mut out: Vec<(String, Json)> = Vec::new();
    let set = |out: &mut Vec<(String, Json)>, key: &str, val: Json| {
        out.retain(|(k, _)| k != key);
        out.push((key.to_string(), val));
    };
    if let Json::Obj(items) = args {
        for (k, v) in items {
            let nk = match k.as_str() {
                "start_line" => "startLine",
                "end_line" => "endLine",
                "max_chars" => "maxChars",
                "max_results" => "maxResults",
                "old_text" => "oldText",
                "new_text" => "newText",
                "replace_all" => "replaceAll",
                "timeout_ms" => "timeoutMs",
                "wait_ms" => "waitMs",
                "full_page" => "fullPage",
                "mode" | "workspaceRoot" => continue,
                other => other,
            };
            set(&mut out, nk, v.clone());
        }
    }
    set(&mut out, "mode", Json::Str(mode.to_string()));
    set(&mut out, "workspaceRoot", Json::Str(workspace_root.to_string()));
    Json::Obj(out)
}

// ---------------------------------------------------------------------------
// Execution + envelope
// ---------------------------------------------------------------------------

fn file_label(path: &str) -> String {
    let trimmed = path.trim_end_matches(['\\', '/']);
    trimmed
        .rsplit(['\\', '/'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(path)
        .to_string()
}

/// Public label helper used by checkpoints for human-readable summaries.
pub fn file_label_pub(path: &str) -> String {
    file_label(path)
}

fn flatten_line(s: &str, max: usize) -> String {
    let flat = s.replace(['\r', '\n', '\t'], " ");
    let joined = flat.split_whitespace().collect::<Vec<_>>().join(" ");
    if joined.chars().count() > max {
        let mut out: String = joined.chars().take(max).collect();
        out.push('…');
        out
    } else {
        joined
    }
}

fn build_artifacts(tool: &str, res: &Json) -> Vec<Json> {
    let path = res.str_field("path");
    let mut out: Vec<Json> = Vec::new();
    match tool {
        "fs_write" => {
            if !path.is_empty() {
                let action = if res.bool_field("appended") {
                    "appended"
                } else if res.bool_field("existed") {
                    "overwritten"
                } else {
                    "created"
                };
                out.push(Json::obj(vec![
                    ("kind", Json::Str("file".to_string())),
                    ("label", Json::Str(file_label(&path))),
                    ("path", Json::Str(path)),
                    ("action", Json::Str(action.to_string())),
                ]));
            }
        }
        "fs_edit" => {
            if !path.is_empty() {
                out.push(Json::obj(vec![
                    ("kind", Json::Str("file".to_string())),
                    ("label", Json::Str(file_label(&path))),
                    ("path", Json::Str(path)),
                    ("action", Json::Str("edited".to_string())),
                ]));
            }
        }
        "fs_delete" => {
            if !path.is_empty() {
                out.push(Json::obj(vec![
                    ("kind", Json::Str("deleted".to_string())),
                    ("label", Json::Str(file_label(&path))),
                    ("path", Json::Str(path)),
                    ("action", Json::Str("deleted".to_string())),
                ]));
            }
        }
        "fs_read" => {
            if !path.is_empty() {
                out.push(Json::obj(vec![
                    ("kind", Json::Str("file".to_string())),
                    ("label", Json::Str(file_label(&path))),
                    ("path", Json::Str(path)),
                    ("action", Json::Str("read".to_string())),
                ]));
            }
        }
        "fs_list" => {
            if !path.is_empty() {
                out.push(Json::obj(vec![
                    ("kind", Json::Str("folder".to_string())),
                    ("label", Json::Str(file_label(&path))),
                    ("path", Json::Str(path)),
                    ("action", Json::Str("listed".to_string())),
                ]));
            }
        }
        "fs_search" => {
            let root = res.str_field("root");
            if !root.is_empty() {
                out.push(Json::obj(vec![
                    ("kind", Json::Str("folder".to_string())),
                    ("label", Json::Str(format!("搜索：{}", file_label(&root)))),
                    ("path", Json::Str(root)),
                    ("action", Json::Str("searched".to_string())),
                ]));
            }
        }
        "run_command" => {
            let stdout = res.str_field("stdout");
            let stderr = res.str_field("stderr");
            if !stdout.trim().is_empty() || !stderr.trim().is_empty() {
                let mut text = String::new();
                if !stdout.trim().is_empty() {
                    text.push_str("stdout:\n");
                    text.push_str(&stdout);
                }
                if !stderr.trim().is_empty() {
                    if !text.is_empty() {
                        text.push_str("\n\n");
                    }
                    text.push_str("stderr:\n");
                    text.push_str(&stderr);
                }
                out.push(Json::obj(vec![
                    ("kind", Json::Str("text".to_string())),
                    ("label", Json::Str("命令输出".to_string())),
                    ("text", Json::Str(text)),
                ]));
            }
        }
        "browser" => {
            if res.str_field("action") == "screenshot" && !path.is_empty() {
                out.push(Json::obj(vec![
                    ("kind", Json::Str("image".to_string())),
                    ("label", Json::Str("网页截图".to_string())),
                    ("path", Json::Str(path)),
                    ("action", Json::Str("screenshot".to_string())),
                ]));
            }
        }
        "computer" => {
            if res.str_field("action") == "screenshot" && !path.is_empty() {
                out.push(Json::obj(vec![
                    ("kind", Json::Str("image".to_string())),
                    ("label", Json::Str("窗口截图".to_string())),
                    ("path", Json::Str(path)),
                    ("action", Json::Str("screenshot".to_string())),
                ]));
            }
        }
        "diagnose" => {
            if !path.is_empty() {
                let action = res.str_field("action");
                out.push(Json::obj(vec![
                    ("kind", Json::Str("file".to_string())),
                    ("label", Json::Str(if action == "verify" { "诊断复验证据".to_string() } else { "诊断基线证据".to_string() })),
                    ("path", Json::Str(path)),
                    ("action", Json::Str(if action.is_empty() { "baseline".to_string() } else { action })),
                ]));
            }
        }
        _ => {}
    }
    out
}

fn envelope_from_snapshot(snapshot: &Json, fallback_tool: &str, fallback_source: &str) -> Json {
    let state = snapshot.str_field("state");
    let ok = state == "succeeded";
    let tool = {
        let t = snapshot.str_field("tool");
        if t.is_empty() { fallback_tool.to_string() } else { t }
    };
    let source = {
        let s = snapshot.str_field("source");
        if s.is_empty() { fallback_source.to_string() } else { s }
    };
    let approval = snapshot.get("approval").cloned().unwrap_or(Json::Null);
    let error_code = snapshot.str_field("code");
    let (hint, retryable, next_action) = if error_code.is_empty() {
        (String::new(), false, String::new())
    } else {
        let (h, r, n) = crate::skills::error_entry(&error_code);
        (h.to_string(), r, n.to_string())
    };
    Json::obj(vec![
        ("ok", Json::Bool(ok)),
        ("jobId", Json::Str(snapshot.str_field("id"))),
        ("tool", Json::Str(tool)),
        ("source", Json::Str(source)),
        ("state", Json::Str(state)),
        ("code", Json::Str(error_code)),
        ("error", Json::Str(snapshot.str_field("error"))),
        ("hint", Json::Str(hint)),
        ("retryable", Json::Bool(retryable)),
        ("nextAction", Json::Str(next_action)),
        ("durationMs", snapshot.get("durationMs").cloned().unwrap_or(Json::Num(0.0))),
        ("startedAt", snapshot.get("startedAt").cloned().unwrap_or(Json::Num(0.0))),
        ("endedAt", snapshot.get("endedAt").cloned().unwrap_or(Json::Num(0.0))),
        ("approval", approval),
        ("artifacts", snapshot.get("artifacts").cloned().unwrap_or(Json::Arr(vec![]))),
        ("logs", snapshot.get("logs").cloned().unwrap_or(Json::Arr(vec![]))),
        ("result", snapshot.get("result").cloned().unwrap_or(Json::Null)),
    ])
}

fn finish_to_envelope(
    job_id: &str,
    tool: &str,
    source: &str,
    fin: JobFinish,
) -> Json {
    match jobs::finish(job_id, fin) {
        Some(snap) => envelope_from_snapshot(&snap, tool, source),
        None => err_json("JOB_NOT_FOUND", "任务不存在或已清理"),
    }
}

/// Execute a job that is already in `running` state.
fn execute_resolved(
    job_id: &str,
    cancel: &Arc<AtomicBool>,
    tool: &str,
    args: &Json,
    mode: &str,
    workspace_root: &str,
) -> Json {
    let mcp_route = crate::mcp::lookup_route(tool);
    let source = if mcp_route.is_some() { "mcp" } else { "native" };
    if cancel.load(Ordering::SeqCst) {
        return finish_to_envelope(
            job_id,
            tool,
            source,
            JobFinish::cancelled("CANCELLED", "用户取消了任务", "任务已取消"),
        );
    }
    let native_payload = arg_to_native(args, mode, workspace_root);
    // Snapshot file mutations before execution so the user can roll back from 运行中心.
    let mut checkpoint: Option<Json> = None;
    if mcp_route.is_none() && matches!(tool, "fs_write" | "fs_edit" | "fs_delete") {
        match crate::checkpoints::snapshot_before(job_id, tool, args, workspace_root) {
            Ok(v) => {
                if let Some(cp) = &v {
                    let s = cp.str_field("summary");
                    if !s.is_empty() {
                        jobs::add_log(job_id, "info", &format!("检查点：{}", s));
                    }
                }
                checkpoint = v;
            }
            Err(msg) => {
                jobs::add_log(job_id, "warn", &format!("检查点未创建：{}", msg));
            }
        }
    }
    let outcome = if mcp_route.is_some() {
        crate::mcp::call_tool(tool, args)
    } else {
        server::execute_native_direct(tool, &native_payload, Some(cancel.as_ref()))
    };
    match outcome {
        Err(msg) => finish_to_envelope(
            job_id,
            tool,
            source,
            JobFinish::failed("TOOL_ERROR", &msg, &msg),
        ),
        Ok(res) => {
            let mut res = res;
            if res.bool_field("ok") {
                if let Some(cp) = checkpoint.clone() {
                    if let Json::Obj(items) = &mut res {
                        items.retain(|(k, _)| k != "checkpoint");
                        items.push(("checkpoint".to_string(), cp));
                    }
                }
            }
            if res.bool_field("cancelled") {
                jobs::add_log(job_id, "warn", "执行器已响应取消请求并终止进程树");
                return finish_to_envelope(
                    job_id,
                    tool,
                    source,
                    JobFinish {
                        state: "cancelled".to_string(),
                        code: "CANCELLED".to_string(),
                        error: "用户取消了任务".to_string(),
                        result: Some(res),
                        summary: "命令已取消".to_string(),
                    },
                );
            }
            if !res.bool_field("ok") {
                let error = {
                    let e = res.str_field("error");
                    if e.is_empty() { "工具执行失败".to_string() } else { e }
                };
                let code = {
                    let c = res.str_field("code");
                    if c.is_empty() { "TOOL_ERROR".to_string() } else { c }
                };
                jobs::add_log(job_id, "error", &error);
                return finish_to_envelope(
                    job_id,
                    tool,
                    source,
                    JobFinish {
                        state: "failed".to_string(),
                        code,
                        error: error.clone(),
                        result: Some(res),
                        summary: error,
                    },
                );
            }
            if tool == "run_command" && mcp_route.is_none() {
                let exit = res.int_field("exitCode", -1);
                let timed_out = res.bool_field("timedOut");
                let stdout = flatten_line(&res.str_field("stdout"), 240);
                let stderr = flatten_line(&res.str_field("stderr"), 160);
                let mut line = format!("退出码 {}{}", exit, if timed_out { "（超时终止）" } else { "" });
                if !stdout.is_empty() {
                    line.push_str(" · ");
                    line.push_str(&stdout);
                }
                if !stderr.is_empty() {
                    line.push_str(" · stderr: ");
                    line.push_str(&stderr);
                }
                jobs::add_log(job_id, if exit == 0 { "info" } else { "warn" }, &line);
            }
            if tool == "browser" && mcp_route.is_none() {
                let action = res.str_field("action");
                let url = res.str_field("url");
                let title = res.str_field("title");
                let mut line = format!("浏览器动作 {}", if action.is_empty() { "browser" } else { &action });
                if !title.is_empty() {
                    line.push_str(" · ");
                    line.push_str(&title);
                }
                if !url.is_empty() {
                    line.push_str(" · ");
                    line.push_str(&url);
                }
                jobs::add_log(job_id, "info", &line);
            }
            if tool == "computer" && mcp_route.is_none() {
                let action = res.str_field("action");
                let first = res.str_field("text").lines().next().unwrap_or("").to_string();
                let line = format!(
                    "电脑操作 {} · {}",
                    if action.is_empty() { "computer" } else { &action },
                    flatten_line(&first, 160)
                );
                jobs::add_log(job_id, "info", &line);
            }
            if tool == "diagnose" && mcp_route.is_none() {
                let action = res.str_field("action");
                let cls = res.str_field("classification");
                let fp = res.str_field("fingerprint");
                let line = format!(
                    "诊断{} · {} · 指纹 {}",
                    if action == "verify" { "复验" } else { "基线" },
                    if cls.is_empty() { "unknown" } else { &cls },
                    fp
                );
                jobs::add_log(job_id, "info", &line);
            }
            if tool == "polyglot" && mcp_route.is_none() {
                let action = res.str_field("action");
                let lang = res.str_field("primaryLanguageLabel");
                let cat = res.str_field("likelyCategory");
                let cmd = res.str_field("command");
                let mut line = format!("多语言 {}", if action.is_empty() { "polyglot" } else { &action });
                if !lang.is_empty() {
                    line.push_str(" · ");
                    line.push_str(&lang);
                }
                if !cmd.is_empty() {
                    line.push_str(" · ");
                    line.push_str(&flatten_line(&cmd, 120));
                }
                if !cat.is_empty() {
                    line.push_str(" · ");
                    line.push_str(&cat);
                }
                jobs::add_log(job_id, "info", &line);
            }
            let artifacts = if mcp_route.is_some() {
                Vec::new()
            } else {
                build_artifacts(tool, &res)
            };
            for art in &artifacts {
                jobs::add_artifact(job_id, art.clone());
            }
            let summary = if let Some((_, _, title)) = &mcp_route {
                let text = res.str_field("text");
                let flat = flatten_line(&text, 160);
                if flat.is_empty() {
                    format!("MCP {} 完成", title)
                } else {
                    format!("MCP {} · {}", title, flat)
                }
            } else if tool == "run_command" {
                format!(
                    "退出码 {}{}",
                    res.int_field("exitCode", -1),
                    if res.bool_field("timedOut") { "（超时）" } else { "" }
                )
            } else if tool == "browser" {
                let action = res.str_field("action");
                let url = res.str_field("url");
                let title = res.str_field("title");
                let mut s = format!("浏览器 {}", if action.is_empty() { "browser" } else { &action });
                if !title.is_empty() {
                    s.push_str(" · ");
                    s.push_str(&title);
                }
                if !url.is_empty() {
                    s.push_str(" · ");
                    s.push_str(&url);
                }
                s
            } else if tool == "computer" {
                let action = res.str_field("action");
                let first = res.str_field("text").lines().next().unwrap_or("").to_string();
                let mut s = format!("电脑操作 {}", if action.is_empty() { "computer" } else { &action });
                if !first.is_empty() {
                    s.push_str(" · ");
                    s.push_str(&flatten_line(&first, 120));
                }
                s
            } else if tool == "diagnose" {
                let action = res.str_field("action");
                let cls = res.str_field("classification");
                let fp = res.str_field("fingerprint");
                format!(
                    "诊断{} · {} · {}",
                    if action == "verify" { "复验" } else { "基线" },
                    if cls.is_empty() { "unknown" } else { &cls },
                    fp
                )
            } else if tool == "polyglot" {
                let action = res.str_field("action");
                let lang = res.str_field("primaryLanguageLabel");
                let cat = res.str_field("likelyCategory");
                let mut s = format!("多语言 {}", if action.is_empty() { "polyglot" } else { &action });
                if !lang.is_empty() {
                    s.push_str(" · ");
                    s.push_str(&lang);
                }
                if !cat.is_empty() {
                    s.push_str(" · ");
                    s.push_str(&cat);
                }
                s
            } else {
                let p = res.str_field("path");
                if p.is_empty() { String::new() } else { p }
            };
            finish_to_envelope(
                job_id,
                tool,
                source,
                JobFinish {
                    state: "succeeded".to_string(),
                    code: String::new(),
                    error: String::new(),
                    result: Some(res),
                    summary,
                },
            )
        }
    }
}

fn pending_envelope(job_id: &str, tool: &str, source: &str, note: &str) -> Json {
    Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("jobId", Json::Str(job_id.to_string())),
        ("tool", Json::Str(tool.to_string())),
        ("source", Json::Str(source.to_string())),
        ("state", Json::Str("waiting_approval".to_string())),
        ("code", Json::Str(String::new())),
        ("error", Json::Str(String::new())),
        (
            "approval",
            Json::obj(vec![
                ("mode", Json::Str("required".to_string())),
                ("state", Json::Str("pending".to_string())),
                ("note", Json::Str(note.to_string())),
            ]),
        ),
        ("message", Json::Str(note.to_string())),
    ])
}

/// Fixed pipeline entry for native + MCP tools: validate -> policy -> approval -> execute -> envelope -> audit.
/// Returns `(http_status, body)`.
pub fn execute_http(payload: &Json) -> (u32, Json) {
    let mut tool = payload.str_field("tool").trim().to_string();
    if tool.is_empty() {
        tool = payload.str_field("name").trim().to_string();
    }
    let native_desc = if tool.is_empty() { None } else { native_descriptor(&tool) };
    let mcp_route = if native_desc.is_none() {
        if tool.is_empty() { None } else { crate::mcp::lookup_route(&tool) }
    } else {
        None
    };
    if native_desc.is_none() && mcp_route.is_none() {
        return (
            200,
            err_json(
                "UNKNOWN_TOOL",
                &format!("未注册的工具：{}", if tool.is_empty() { "（缺少 tool）" } else { &tool }),
            ),
        );
    }
    let is_mcp = mcp_route.is_some();
    let source = if is_mcp { "mcp" } else { "native" };
    let title = if let Some((_, _, t)) = &mcp_route {
        t.clone()
    } else {
        native_label(&tool)
    };
    let args = extract_args(payload);
    let mode = payload.str_field("mode").trim().to_string();
    let workspace_root = payload.str_field("workspaceRoot").trim().to_string();
    let session_id = payload.str_field("sessionId").trim().to_string();
    // Only autoReview actually uses the reviewed flag; other tiers are exempt from review.
    let reviewed = mode == "autoReview" && payload.bool_field("reviewed");
    let needs_review = mode == "autoReview" && !reviewed;
    let approval_mode = {
        if payload.bool_field("requireApproval") || payload.str_field("approvalMode").trim() == "required" {
            "required".to_string()
        } else {
            "auto".to_string()
        }
    };
    let mut spec = JobSpec::new(&tool, source, &title, &mode, &session_id, args.clone());
    spec.id = payload.str_field("jobId");
    spec.descriptor = native_desc.or_else(|| {
        Some(Json::obj(vec![
            ("id", Json::Str(tool.clone())),
            ("source", Json::Str("mcp".to_string())),
            ("title", Json::Str(title.clone())),
        ]))
    });
    spec.reviewed = reviewed;
    spec.approval_mode = approval_mode.clone();
    if needs_review && approval_mode != "required" {
        spec.approval_state = "review_required".to_string();
        spec.approval_note = "自动审查尚未通过，未执行".to_string();
    }
    let handle = jobs::create(spec, "queued", None);

    // 1) argument validation
    if is_mcp {
        if !matches!(args, Json::Obj(_)) {
            jobs::add_log(&handle.id, "error", "参数校验失败：参数 args 必须是 JSON 对象");
            return (
                200,
                finish_to_envelope(
                    &handle.id,
                    &tool,
                    source,
                    JobFinish::failed("INVALID_ARGS", "参数 args 必须是 JSON 对象", "参数校验失败"),
                ),
            );
        }
    } else if let Err((code, msg)) = validate_native_args(&tool, &args) {
        jobs::add_log(&handle.id, "error", &format!("参数校验失败：{}", msg));
        return (
            200,
            finish_to_envelope(&handle.id, &tool, source, JobFinish::failed(&code, &msg, "参数校验失败")),
        );
    }

    // 2) policy check
    let decision = if is_mcp {
        policy::check_external(&mode, "mcp", &tool)
    } else {
        policy::check_native(&mode, &tool, &args, &workspace_root)
    };
    if !decision.allowed {
        jobs::add_log(&handle.id, "error", &format!("权限判定拒绝：{}", decision.message));
        return (
            200,
            finish_to_envelope(
                &handle.id,
                &tool,
                source,
                JobFinish::failed(&decision.code, &decision.message, "权限判定拒绝"),
            ),
        );
    }

    // 3) auto-review gate (autoReview 权限必须携带 reviewed=true，不能绕过自动审查器)
    if needs_review {
        jobs::add_log(
            &handle.id,
            "error",
            "自动审查未通过：autoReview 模式必须先由自动审查器复核（reviewed=true）",
        );
        return (
            200,
            finish_to_envelope(
                &handle.id,
                &tool,
                source,
                JobFinish::failed(
                    "AUTO_REVIEW_REQUIRED",
                    "自动审查尚未通过：自动审查权限下必须先由自动审查器复核（reviewed=true）后才会执行。",
                    "未复核，拒绝执行",
                ),
            ),
        );
    }

    // 4) approval gate
    if approval_mode == "required" {
        let pending = Json::obj(vec![
            ("tool", Json::Str(tool.clone())),
            ("args", args.clone()),
            ("mode", Json::Str(mode.clone())),
            ("workspaceRoot", Json::Str(workspace_root.clone())),
            ("sessionId", Json::Str(session_id.clone())),
            ("reviewed", Json::Bool(reviewed)),
        ]);
        let note = "该工具调用要求人工审批（approvalMode=required）";
        jobs::mark_waiting_approval(&handle.id, pending, note);
        return (202, pending_envelope(&handle.id, &tool, source, note));
    }

    // 5) execute
    jobs::mark_running(
        &handle.id,
        if is_mcp { "开始执行 MCP 工具" } else { "开始执行原生工具" },
    );
    let envelope = execute_resolved(&handle.id, &handle.cancel, &tool, &args, &mode, &workspace_root);
    (200, envelope)
}

/// Compatibility layer for legacy `/api/fs/*` and `/api/exec`: runs through ToolHost, then returns
/// the native-shaped result object so old clients and tests keep working.
pub fn legacy_execute(tool: &str, payload: &Json) -> Result<Json, String> {
    let args = extract_args(payload);
    let mode = payload.str_field("mode").trim().to_string();
    let workspace_root = payload.str_field("workspaceRoot").trim().to_string();
    let req = Json::obj(vec![
        ("tool", Json::Str(tool.to_string())),
        ("args", args),
        ("mode", Json::Str(mode)),
        ("workspaceRoot", Json::Str(workspace_root)),
        ("sessionId", Json::Str("legacy".to_string())),
        ("approvalMode", Json::Str("auto".to_string())),
        ("reviewed", Json::Bool(payload.bool_field("reviewed"))),
    ]);
    let (_, env) = execute_http(&req);
    if env.bool_field("ok") {
        match env.get("result") {
            Some(Json::Null) | None => Ok(Json::obj(vec![("ok", Json::Bool(true))])),
            Some(r) => Ok(r.clone()),
        }
    } else {
        match env.get("result") {
            Some(r @ Json::Obj(_)) if r.get("ok").is_some() => Ok(r.clone()),
            _ => {
                let err = env.str_field("error");
                Ok(Json::obj(vec![
                    ("ok", Json::Bool(false)),
                    ("error", Json::Str(if err.is_empty() { "工具执行失败".to_string() } else { err })),
                ]))
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Approval + tracked external tools
// ---------------------------------------------------------------------------

pub fn approve_job(id: &str, approved: bool) -> Json {
    let job_id = id.trim();
    if job_id.is_empty() {
        return err_json("INVALID_ARGS", "缺少 jobId");
    }
    match jobs::decide_approval(job_id, approved) {
        ApprovalDecision::NotFound(msg) => err_json("JOB_NOT_FOUND", &msg),
        ApprovalDecision::Handled(v) => v,
        ApprovalDecision::Resume { job_id, pending } => {
            let tool = pending.str_field("tool");
            let args = pending.get("args").cloned().unwrap_or_else(|| Json::obj(vec![]));
            let mode = pending.str_field("mode");
            let root = pending.str_field("workspaceRoot");
            jobs::mark_running(&job_id, "审批通过，开始执行原生工具");
            let Some(cancel) = jobs::cancel_flag(&job_id) else {
                return err_json("JOB_NOT_FOUND", "任务不存在或已清理");
            };
            let thread_job_id = job_id.clone();
            let spawn_res = thread::Builder::new()
                .name("boundlss-tool".to_string())
                .spawn(move || {
                    let _ = execute_resolved(&thread_job_id, &cancel, &tool, &args, &mode, &root);
                });
            if spawn_res.is_err() {
                let _ = jobs::finish(
                    &job_id,
                    JobFinish::failed("EXECUTOR_UNAVAILABLE", "无法启动执行线程", "执行线程启动失败"),
                );
                return err_json("EXECUTOR_UNAVAILABLE", "无法启动执行线程");
            }
            Json::obj(vec![
                ("ok", Json::Bool(true)),
                ("jobId", Json::Str(job_id)),
                ("state", Json::Str("running".to_string())),
                (
                    "approval",
                    Json::obj(vec![
                        ("mode", Json::Str("required".to_string())),
                        ("state", Json::Str("approved".to_string())),
                        ("note", Json::Str("用户已批准执行".to_string())),
                    ]),
                ),
            ])
        }
    }
}

pub fn approve_http(payload: &Json) -> Json {
    let mut id = payload.str_field("jobId").trim().to_string();
    if id.is_empty() {
        id = payload.str_field("id").trim().to_string();
    }
    let approved = if payload.get("approved").is_some() || payload.get("approve").is_some() {
        payload.bool_field("approved") || payload.bool_field("approve")
    } else {
        let d = payload.str_field("decision").to_ascii_lowercase();
        d == "approve" || d == "approved" || d == "allow" || d == "yes"
    };
    approve_job(&id, approved)
}

fn track_begin(payload: &Json) -> Json {
    let tool = {
        let t = payload.str_field("tool").trim().to_string();
        if t.is_empty() { payload.str_field("name").trim().to_string() } else { t }
    };
    let source = payload.str_field("source").trim().to_string();
    let mode = payload.str_field("mode").trim().to_string();
    let session_id = payload.str_field("sessionId").trim().to_string();
    let args = payload.get("args").cloned().unwrap_or_else(|| Json::obj(vec![]));
    let reviewed = mode == "autoReview" && payload.bool_field("reviewed");
    let needs_review = mode == "autoReview" && !reviewed;
    if !valid_tool_id(&tool) || tool.starts_with("__") {
        return err_json("INVALID_ARGS", "工具名称无效（仅允许字母、数字、_ - .，且不能以 __ 开头）");
    }
    if source == "native" || !policy::TOOL_SOURCES.contains(&source.as_str()) {
        return err_json("INVALID_ARGS", &format!("不支持的外部工具来源：{}", source));
    }
    if !matches!(args, Json::Obj(_)) {
        return err_json("INVALID_ARGS", "参数 args 必须是 JSON 对象");
    }
    let raw_desc = payload.get("descriptor").filter(|v| matches!(v, Json::Obj(_)));
    let desc = normalize_external_descriptor(&source, &tool, raw_desc);
    let title = {
        let t = desc.str_field("title");
        if t.trim().is_empty() { tool.clone() } else { t }
    };
    let descriptor_changed = {
        let existing = lock_external()
            .iter()
            .find(|t| t.str_field("id") == tool && t.str_field("source") == source)
            .cloned();
        if raw_desc.is_some() || existing.is_none() {
            upsert_external(desc.clone());
            true
        } else {
            false
        }
    };
    if descriptor_changed {
        events::emit(
            "tools.updated",
            "",
            vec![
                ("source", Json::Str(source.clone())),
                ("registered", Json::Arr(vec![Json::Str(tool.clone())])),
                ("externalCount", Json::Num(lock_external().len() as f64)),
            ],
        );
    }
    let mut spec = JobSpec::new(&tool, &source, &title, &mode, &session_id, args);
    spec.id = payload.str_field("jobId");
    spec.descriptor = Some(desc);
    spec.reviewed = reviewed;
    if needs_review {
        spec.approval_state = "review_required".to_string();
        spec.approval_note = "自动审查尚未通过，未执行".to_string();
    }
    let handle = jobs::create(spec, "queued", None);

    let decision = policy::check_external(&mode, &source, &tool);
    if !decision.allowed {
        jobs::add_log(&handle.id, "error", &format!("权限判定拒绝：{}", decision.message));
        let env = finish_to_envelope(
            &handle.id,
            &tool,
            &source,
            JobFinish::failed(&decision.code, &decision.message, "权限判定拒绝"),
        );
        return env;
    }
    if needs_review {
        jobs::add_log(
            &handle.id,
            "error",
            "自动审查未通过：autoReview 模式必须先由自动审查器复核（reviewed=true）",
        );
        return finish_to_envelope(
            &handle.id,
            &tool,
            &source,
            JobFinish::failed(
                "AUTO_REVIEW_REQUIRED",
                "自动审查尚未通过：自动审查权限下必须先由自动审查器复核（reviewed=true）后才会执行。",
                "未复核，拒绝执行",
            ),
        );
    }
    jobs::mark_running(&handle.id, "开始执行外部工具");
    Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("jobId", Json::Str(handle.id.clone())),
        ("tool", Json::Str(tool)),
        ("source", Json::Str(source)),
        ("state", Json::Str("running".to_string())),
        ("startedAt", Json::Num(win::unix_ms_now() as f64)),
    ])
}

/// Record an auto-review rejection/failure for a tool call that was NOT executed.
/// `phase: "review"` on `/api/tools/track`; works for native and external sources alike.
fn track_review(payload: &Json) -> Json {
    let tool = {
        let t = payload.str_field("tool").trim().to_string();
        if t.is_empty() { payload.str_field("name").trim().to_string() } else { t }
    };
    let source = {
        let s = payload.str_field("source").trim().to_string();
        if s.is_empty() { "native".to_string() } else { s }
    };
    let mode = {
        let m = payload.str_field("mode").trim().to_string();
        if m.is_empty() { "autoReview".to_string() } else { m }
    };
    let session_id = payload.str_field("sessionId").trim().to_string();
    let args = payload.get("args").cloned().unwrap_or_else(|| Json::obj(vec![]));
    if !valid_tool_id(&tool) || tool.starts_with("__") {
        return err_json("INVALID_ARGS", "工具名称无效（仅允许字母、数字、_ - .，且不能以 __ 开头）");
    }
    if !policy::TOOL_SOURCES.contains(&source.as_str()) {
        return err_json("INVALID_ARGS", &format!("不支持的工具来源：{}", source));
    }
    if !policy::is_permission_mode(&mode) {
        return err_json("UNKNOWN_MODE", "未知权限模式");
    }
    if !matches!(args, Json::Obj(_)) {
        return err_json("INVALID_ARGS", "参数 args 必须是 JSON 对象");
    }
    let decision = payload.str_field("decision").trim().to_ascii_lowercase();
    let failed = matches!(decision.as_str(), "failed" | "fail" | "error" | "blocked_error");
    let risk = payload.str_field("risk").trim().to_string();
    let reason = payload.str_field("reason").trim().to_string();
    let review_error = payload.str_field("error").trim().to_string();

    let (approval_state, code, error_text, summary, note, log_line) = if failed {
        let detail = if review_error.is_empty() { "未知错误".to_string() } else { review_error.clone() };
        let err = format!("自动审查失败（{}），该工具未执行。", detail);
        (
            "review_failed".to_string(),
            "AUTO_REVIEW_FAILED".to_string(),
            err,
            "自动审查失败，未执行".to_string(),
            format!("审查器错误：{}", detail),
            format!("自动审查失败：{}，工具未执行", detail),
        )
    } else {
        let why = if reason.is_empty() { "审查器未说明原因".to_string() } else { reason.clone() };
        let err = format!("自动审查拒绝 {}：{}", tool, why);
        let note = if risk.is_empty() {
            why.clone()
        } else {
            format!("风险 {} · {}", risk, why)
        };
        let risk_label = if risk.is_empty() { "未标注风险".to_string() } else { risk.clone() };
        (
            "denied".to_string(),
            "AUTO_REVIEW_DENIED".to_string(),
            err,
            "自动审查拒绝，未执行".to_string(),
            note.clone(),
            format!("自动审查拒绝：{}（{}）", why, risk_label),
        )
    };

    let title = {
        let t = payload.str_field("title").trim().to_string();
        if !t.is_empty() {
            t
        } else if source == "native" {
            native_label(&tool)
        } else {
            tool.clone()
        }
    };
    let mut spec = JobSpec::new(&tool, &source, &title, &mode, &session_id, args);
    spec.id = payload.str_field("jobId");
    spec.descriptor = if source == "native" { native_descriptor(&tool) } else { None };
    spec.reviewed = false;
    spec.approval_mode = "auto".to_string();
    spec.approval_state = approval_state.clone();
    spec.approval_note = note.clone();
    let handle = jobs::create(spec, "queued", None);
    jobs::add_log(&handle.id, "error", &log_line);
    let _env = finish_to_envelope(
        &handle.id,
        &tool,
        &source,
        JobFinish::failed(&code, &error_text, &summary),
    );
    Json::obj(vec![
        ("ok", Json::Bool(false)),
        ("recorded", Json::Bool(true)),
        ("jobId", Json::Str(handle.id)),
        ("tool", Json::Str(tool)),
        ("source", Json::Str(source)),
        ("state", Json::Str("failed".to_string())),
        ("code", Json::Str(code)),
        ("error", Json::Str(error_text)),
        (
            "approval",
            Json::obj(vec![
                ("mode", Json::Str("auto".to_string())),
                ("state", Json::Str(approval_state)),
                ("note", Json::Str(note)),
            ]),
        ),
    ])
}

fn track_finish(payload: &Json) -> Json {
    let job_id = payload.str_field("jobId").trim().to_string();
    if job_id.is_empty() {
        return err_json("INVALID_ARGS", "缺少 jobId");
    }
    let Some(existing) = jobs::get(&job_id) else {
        return err_json("JOB_NOT_FOUND", "任务不存在");
    };
    if jobs::is_terminal(&existing.str_field("state")) {
        return Json::obj(vec![
            ("ok", Json::Bool(existing.str_field("state") == "succeeded")),
            ("jobId", Json::Str(job_id)),
            ("state", Json::Str(existing.str_field("state"))),
            ("code", Json::Str(existing.str_field("code"))),
            ("error", Json::Str(existing.str_field("error"))),
        ]);
    }
    let mut state = payload.str_field("state").trim().to_string();
    if state.is_empty() {
        state = if payload.bool_field("ok") { "succeeded".to_string() } else { "failed".to_string() };
    }
    if !matches!(state.as_str(), "succeeded" | "failed" | "cancelled") {
        state = "failed".to_string();
    }
    let mut code = payload.str_field("code").trim().to_string();
    let mut error = payload.str_field("error").trim().to_string();
    if state == "failed" && code.is_empty() {
        code = "TOOL_ERROR".to_string();
    }
    if state == "failed" && error.is_empty() {
        error = "工具执行失败".to_string();
    }
    if state == "cancelled" && code.is_empty() {
        code = "CANCELLED".to_string();
    }
    if state == "cancelled" && error.is_empty() {
        error = "用户取消了任务".to_string();
    }
    let result = payload.get("result").filter(|v| !matches!(v, Json::Null)).cloned();
    let summary = {
        let s = payload.str_field("summary");
        if s.is_empty() { payload.str_field("resultSummary") } else { s }
    };
    let fin = JobFinish {
        state: state.clone(),
        code,
        error,
        result,
        summary,
    };
    match jobs::finish(&job_id, fin) {
        Some(snap) => Json::obj(vec![
            ("ok", Json::Bool(snap.str_field("state") == "succeeded")),
            ("jobId", Json::Str(job_id)),
            ("state", Json::Str(snap.str_field("state"))),
            ("code", Json::Str(snap.str_field("code"))),
            ("error", Json::Str(snap.str_field("error"))),
        ]),
        None => err_json("JOB_NOT_FOUND", "任务不存在"),
    }
}

pub fn track_http(payload: &Json) -> Json {
    let phase = {
        let p = payload.str_field("phase").trim().to_string();
        if p.is_empty() { "begin".to_string() } else { p }
    };
    match phase.as_str() {
        "begin" => track_begin(payload),
        "finish" => track_finish(payload),
        "review" => track_review(payload),
        "log" => {
            let job_id = payload.str_field("jobId").trim().to_string();
            let message = payload.str_field("message");
            if job_id.is_empty() || message.trim().is_empty() {
                return err_json("INVALID_ARGS", "log 需要 jobId 与 message");
            }
            let level = {
                let l = payload.str_field("level").trim().to_ascii_lowercase();
                if l.is_empty() { "info".to_string() } else { l }
            };
            let ok = jobs::add_log(&job_id, &level, &message);
            Json::obj(vec![
                ("ok", Json::Bool(ok)),
                ("jobId", Json::Str(job_id)),
                ("error", Json::Str(if ok { String::new() } else { "任务不存在".to_string() })),
            ])
        }
        "progress" => {
            let job_id = payload.str_field("jobId").trim().to_string();
            if job_id.is_empty() {
                return err_json("INVALID_ARGS", "progress 需要 jobId");
            }
            let progress = match payload.get("progress") {
                Some(Json::Num(n)) if n.is_finite() => *n,
                _ => -1.0,
            };
            let note = payload.str_field("note");
            let ok = jobs::set_progress(&job_id, progress, &note);
            Json::obj(vec![
                ("ok", Json::Bool(ok)),
                ("jobId", Json::Str(job_id)),
                ("error", Json::Str(if ok { String::new() } else { "任务不存在或已结束".to_string() })),
            ])
        }
        "artifact" => {
            let job_id = payload.str_field("jobId").trim().to_string();
            if job_id.is_empty() {
                return err_json("INVALID_ARGS", "artifact 需要 jobId");
            }
            let artifact = match payload.get("artifact") {
                Some(v @ Json::Obj(_)) => v.clone(),
                _ => {
                    let mut items: Vec<(String, Json)> = Vec::new();
                    for key in ["kind", "label", "path", "action", "url", "text"] {
                        if let Some(v) = payload.get(key) {
                            items.push((key.to_string(), v.clone()));
                        }
                    }
                    Json::Obj(items)
                }
            };
            let ok = jobs::add_artifact(&job_id, artifact);
            Json::obj(vec![
                ("ok", Json::Bool(ok)),
                ("jobId", Json::Str(job_id)),
                ("error", Json::Str(if ok { String::new() } else { "任务不存在".to_string() })),
            ])
        }
        "cancel" => {
            let job_id = payload.str_field("jobId").trim().to_string();
            jobs::request_cancel(&job_id)
        }
        other => err_json("INVALID_PHASE", &format!("未知 phase：{}", other)),
    }
}

// ---------------------------------------------------------------------------
// Jobs / audit / artifact helpers
// ---------------------------------------------------------------------------

pub fn jobs_list(limit: usize) -> Json {
    Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("jobs", Json::Arr(jobs::list(limit))),
        ("metrics", jobs::metrics()),
        ("latestSeq", Json::Num(events::latest_seq() as f64)),
        ("nowMs", Json::Num(win::unix_ms_now() as f64)),
    ])
}

pub fn job_get(id: &str) -> Json {
    match jobs::get(id) {
        Some(job) => Json::obj(vec![("ok", Json::Bool(true)), ("job", job)]),
        None => err_json("JOB_NOT_FOUND", "任务不存在"),
    }
}

pub fn jobs_clear() -> Json {
    let removed = jobs::clear_finished();
    Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("removed", Json::Num(removed as f64)),
        ("jobs", Json::Arr(jobs::list(0))),
        ("metrics", jobs::metrics()),
    ])
}

pub fn audit_tail(limit: usize) -> Json {
    let entries = audit::tail(limit);
    Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("entries", Json::Arr(entries)),
        ("total", Json::Num(audit::count() as f64)),
        ("file", Json::Str(audit::audit_path().to_string_lossy().to_string())),
    ])
}

pub fn open_artifact(payload: &Json) -> Json {
    let job_id = payload.str_field("jobId").trim().to_string();
    let path = payload.str_field("path").trim().to_string();
    if job_id.is_empty() || path.is_empty() {
        return err_json("INVALID_ARGS", "缺少 jobId 或 path");
    }
    let Some(job) = jobs::get(&job_id) else {
        return err_json("JOB_NOT_FOUND", "任务不存在");
    };
    let found = job
        .get("artifacts")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter().any(|a| {
                let p = a.str_field("path");
                !p.is_empty() && p.replace('/', "\\").eq_ignore_ascii_case(&path.replace('/', "\\"))
            })
        })
        .unwrap_or(false);
    if !found {
        return err_json("ARTIFACT_NOT_FOUND", "该路径不在任务产物记录中，已拒绝打开");
    }
    let target = PathBuf::from(&path);
    let target = if target.exists() {
        target
    } else {
        match target.parent() {
            Some(p) if p.exists() => p.to_path_buf(),
            _ => return err_json("ARTIFACT_MISSING", "产物已不存在"),
        }
    };
    let mut cmd = Command::new("explorer.exe");
    cmd.arg(format!("/select,{}", target.to_string_lossy()));
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    cmd.creation_flags(CREATE_NO_WINDOW);
    match cmd.spawn() {
        Ok(_) => Json::obj(vec![
            ("ok", Json::Bool(true)),
            ("jobId", Json::Str(job_id)),
            ("path", Json::Str(path)),
        ]),
        Err(e) => err_json("OPEN_FAILED", &format!("无法打开资源管理器：{}", e)),
    }
}

/// Optional helper used by tests / diagnostics.
#[allow(dead_code)]
pub fn audit_file_exists() -> bool {
    fs::metadata(audit::audit_path()).is_ok()
}