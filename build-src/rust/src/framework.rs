//! Rust core framework capabilities compiled directly into boundlss.
//!
//! Four operator methodologies ship as first-class framework capabilities rather
//! than loose prompt files or JS plugins:
//!   1. `browser-operator`  -> native tool `browser`    (browser.rs)
//!   2. `computer-operator` -> native tool `computer`   (computer.rs)
//!   3. `coding-diagnose-fix` -> native tool `diagnose` (diagnose.rs) + fs/checkpoint tools
//!   4. `polyglot-runtime`  -> native tool `polyglot`   (polyglot.rs)
//!
//! The plugin converter is also a core service (`converter.rs`), not a plugin card:
//! plugin install/scan flows call it internally through `/api/framework/convert/*`.

use crate::json::Json;

pub const FRAMEWORK_ENGINE: &str = "boundlss-core-rust";
pub const FRAMEWORK_VERSION: &str = "3.1";

const BROWSER_PROMPT: &str = "内置浏览器工具 browser 由 Rust 核心驱动（复用系统 Edge/Chrome 无头实例）。使用规范：\n1. 先用 action=open 打开网址，action=read 读取紧凑页面快照；快照中的 e1/e2… 是元素引用，点击/输入/选择优先用 ref。\n2. 页面变化后必须重新 read 再操作；不要猜测元素引用。\n3. action=eval 仅在 schema 约束下执行 JavaScript 表达式；不能用它绕过权限。\n4. action=screenshot 会把 PNG 保存为任务产物；全页截图用 full_page=true。\n5. 失败时先重新 read 或 screenshot 观察现场，再决定下一步；任务结束用 action=close 释放浏览器。";

const COMPUTER_PROMPT: &str = "电脑操作工具 computer 由 Rust 核心直接调用 Win32 API 实现。使用规范：\n1. 先用 action=list_apps / list_windows 发现目标窗口，记录窗口 id；再用 action=state 绑定窗口并读取控件引用 e1/e2…。\n2. 坐标统一归一化 0-1000（x=0 最左、y=0 最上、500 居中），相对目标窗口；有控件 ref 时优先使用 ref 的 center。\n3. 输入（click / type / press / set_value / scroll / drag）前先确认目标窗口；actions 会自动尝试激活窗口。\n4. 每次关键操作后只调用一次 state 或 screenshot 观察，不要盲目连续点击；Chromium/Electron/游戏自绘界面子控件不完整时，结合 screenshot 用坐标操作。\n5. 不要在用户未要求时操作无关窗口或关闭任何真实窗口；close 只清除会话绑定。";

const DIAGNOSE_PROMPT: &str = "代码故障诊断与修复由 Rust 核心工具 diagnose 配合文件/命令/检查点工具完成。使用规范：\n1. 先建立故障基线：用 diagnose（action=baseline，command 填失败测试或复现命令）采集 git 状态、退出码、stdout/stderr 与指纹；失败证据必须保留，不得忽略或放宽断言。\n2. 从明确契约出发，沿执行路径追踪到第一个有证据的分叉，确定根因链；区分明确缺陷、契约冲突、环境问题与证据不足。\n3. 修复前用 fs_read / fs_search 确认影响面；修改用 fs_edit / fs_write（自动生成检查点），不要吞错或只改表象。\n4. 若同时存在多个失败，分类并逐个处理；不要用一次全局替换掩盖多个根因。\n5. 修复后用原入口复验：diagnose（action=verify，baseline_fingerprint 填基线指纹，command 填同一复现命令）确认失败消失；回归测试覆盖明确契约。\n6. 交付说明必须包含：决定性证据、根因、实际改动、复验命令与结果。";

const POLYGLOT_PROMPT: &str = "多语言运行时与排障由 Rust 核心工具 polyglot 驱动（覆盖 Python、Java、C#/.NET、C/C++、Node.js/TypeScript、Go、Ruby、PHP、Rust 等老牌语言）。使用规范：\n1. 接手非 Rust/JS 项目先 action=analyze 识别语言、框架、入口、推荐命令与工具链缺口；需要确认本机环境时 action=detect。\n2. 运行：action=run 传 command 执行显式命令，或传 task=install/build/run/test/lint 让平台按项目分析自动选择推荐命令；可用 language 限定分析语言。运行命令需要「完全权限」或「自动审查」。\n3. 排查：失败时用 action=troubleshoot（传同一 command/task，或传 error 文本做离线分析）获取跨语言错误分类、证据与修复建议；需要保留失败指纹与修复复验时配合 diagnose baseline/verify。\n4. 不要凭记忆猜测其他语言的构建命令；以 analyze 返回的 commands 为起点，必要时用 fs_read/fs_search 核对配置文件。\n5. 工具链缺失时给出明确安装建议（见 detect 输出），不得伪造运行结果。";

const CONVERTER_SUMMARY: &str = "编译进 Rust 核心的插件转换服务：自动分辨 CommonJS、ESM、DSH / Cordis、清单 v2、无清单脚本等来源，自动改写模块与依赖、补齐 Node 垫片、生成或升级清单，并复用同一套预检后再写入插件插槽。转换只在本地完成，不修改原插件目录。";

pub fn skill_prompt(id: &str) -> &'static str {
    match id {
        "browser-operator" => BROWSER_PROMPT,
        "computer-operator" => COMPUTER_PROMPT,
        "coding-diagnose-fix" => DIAGNOSE_PROMPT,
        "polyglot-runtime" => POLYGLOT_PROMPT,
        _ => "",
    }
}

pub fn capabilities() -> Vec<Json> {
    vec![
        Json::obj(vec![
            ("id", Json::Str("browser-operator".to_string())),
            ("name", Json::Str("浏览器操作".to_string())),
            ("tool", Json::Str("browser".to_string())),
            ("setting", Json::Str("enableBrowser".to_string())),
            ("engine", Json::Str("rust".to_string())),
            ("native", Json::Bool(true)),
            ("module", Json::Str("browser.rs".to_string())),
            (
                "actions",
                Json::Arr(
                    ["open", "read", "click", "type", "press", "select", "scroll", "wait", "back", "forward", "reload", "eval", "screenshot", "close"]
                        .iter()
                        .map(|s| Json::Str((*s).to_string()))
                        .collect(),
                ),
            ),
            (
                "readOnlyActions",
                Json::Arr(
                    ["open", "read", "screenshot", "wait", "scroll", "back", "forward", "reload", "close"]
                        .iter()
                        .map(|s| Json::Str((*s).to_string()))
                        .collect(),
                ),
            ),
            ("summary", Json::Str("Rust 原生无头浏览器：页面快照、元素引用、点击/输入/按键/选择/滚动、脚本执行与 PNG 截图产物。".to_string())),
            ("prompt", Json::Str(BROWSER_PROMPT.to_string())),
        ]),
        Json::obj(vec![
            ("id", Json::Str("computer-operator".to_string())),
            ("name", Json::Str("电脑操作".to_string())),
            ("tool", Json::Str("computer".to_string())),
            ("setting", Json::Str("enableComputer".to_string())),
            ("engine", Json::Str("rust".to_string())),
            ("native", Json::Bool(true)),
            ("module", Json::Str("computer.rs".to_string())),
            (
                "actions",
                Json::Arr(
                    ["list_apps", "list_windows", "state", "screenshot", "activate", "click", "type", "press", "set_value", "scroll", "drag", "close"]
                        .iter()
                        .map(|s| Json::Str((*s).to_string()))
                        .collect(),
                ),
            ),
            (
                "readOnlyActions",
                Json::Arr(
                    ["list_apps", "list_windows", "state", "screenshot", "close"]
                        .iter()
                        .map(|s| Json::Str((*s).to_string()))
                        .collect(),
                ),
            ),
            ("summary", Json::Str("Rust 原生桌面控制：枚举应用/窗口、Win32 控件树快照、窗口 PNG 截图、激活窗口与鼠标键盘输入（归一化坐标 0-1000）。".to_string())),
            ("prompt", Json::Str(COMPUTER_PROMPT.to_string())),
        ]),
        Json::obj(vec![
            ("id", Json::Str("coding-diagnose-fix".to_string())),
            ("name", Json::Str("代码故障诊断修复".to_string())),
            ("tool", Json::Str("diagnose".to_string())),
            ("setting", Json::Str("enableDiagnoseFix".to_string())),
            ("engine", Json::Str("rust".to_string())),
            ("native", Json::Bool(true)),
            ("module", Json::Str("diagnose.rs".to_string())),
            (
                "actions",
                Json::Arr(["baseline", "verify"].iter().map(|s| Json::Str((*s).to_string())).collect()),
            ),
            (
                "readOnlyActions",
                Json::Arr(["baseline", "verify"].iter().map(|s| Json::Str((*s).to_string())).collect()),
            ),
            ("summary", Json::Str("Rust 原生诊断基线：采集 git 状态、运行复现命令、生成失败指纹与基线 JSON 证据文件，并与修复前基线比对复验；配合 fs_* / run_command / 检查点完成根因级修复。".to_string())),
            ("prompt", Json::Str(DIAGNOSE_PROMPT.to_string())),
        ]),
        Json::obj(vec![
            ("id", Json::Str("polyglot-runtime".to_string())),
            ("name", Json::Str("多语言运行时与排障".to_string())),
            ("tool", Json::Str("polyglot".to_string())),
            ("setting", Json::Str("".to_string())),
            ("engine", Json::Str("rust".to_string())),
            ("native", Json::Bool(true)),
            ("module", Json::Str("polyglot.rs".to_string())),
            (
                "languages",
                Json::Arr(
                    ["python", "javascript", "java", "kotlin", "csharp", "cpp", "go", "ruby", "php", "rust"]
                        .iter()
                        .map(|s| Json::Str((*s).to_string()))
                        .collect(),
                ),
            ),
            (
                "actions",
                Json::Arr(
                    ["detect", "analyze", "run", "troubleshoot"]
                        .iter()
                        .map(|s| Json::Str((*s).to_string()))
                        .collect(),
                ),
            ),
            (
                "readOnlyActions",
                Json::Arr(
                    ["detect", "analyze", "troubleshoot"]
                        .iter()
                        .map(|s| Json::Str((*s).to_string()))
                        .collect(),
                ),
            ),
            ("summary", Json::Str("Rust 原生多语言运行时内核：探测本机 Python / Java / C# / C/C++ / Node / Go / Ruby / PHP / Rust 工具链，识别项目语言、框架与入口，生成 install/build/run/test/lint 推荐命令，受控运行并给出跨语言报错排查建议。".to_string())),
            ("prompt", Json::Str(POLYGLOT_PROMPT.to_string())),
        ]),
    ]
}

fn core_services() -> Vec<Json> {
    vec![Json::obj(vec![
        ("id", Json::Str("plugin-converter".to_string())),
        ("name", Json::Str("插件转换内核".to_string())),
        ("role", Json::Str("core-service".to_string())),
        ("alwaysOn", Json::Bool(true)),
        ("engine", Json::Str("rust".to_string())),
        ("native", Json::Bool(true)),
        ("module", Json::Str("converter.rs".to_string())),
        ("version", Json::Str(crate::converter::CONVERTER_VERSION.to_string())),
        (
            "formats",
            Json::Arr(
                ["boundlss-manifest-v2", "dsh-cordis-esm", "commonjs", "plain-js"]
                    .iter()
                    .map(|s| Json::Str((*s).to_string()))
                    .collect(),
            ),
        ),
        (
            "endpoints",
            Json::Arr(vec![
                Json::Str("/api/framework/convert/analyze".to_string()),
                Json::Str("/api/framework/convert/run".to_string()),
            ]),
        ),
        (
            "usedBy",
            Json::Arr(
                ["plugin-install", "plugin-scan", "plugin-preflight-preview"]
                    .iter()
                    .map(|s| Json::Str((*s).to_string()))
                    .collect(),
            ),
        ),
        ("summary", Json::Str(CONVERTER_SUMMARY.to_string())),
    ])]
}

pub fn snapshot() -> Json {
    Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("engine", Json::Str(FRAMEWORK_ENGINE.to_string())),
        ("version", Json::Str(FRAMEWORK_VERSION.to_string())),
        ("native", Json::Bool(true)),
        ("capabilityCount", Json::Num(4.0)),
        ("capabilities", Json::Arr(capabilities())),
        ("coreServices", Json::Arr(core_services())),
    ])
}

/// Compact framework information embedded in /api/health.
pub fn health_summary() -> Json {
    Json::obj(vec![
        ("engine", Json::Str(FRAMEWORK_ENGINE.to_string())),
        ("version", Json::Str(FRAMEWORK_VERSION.to_string())),
        ("native", Json::Bool(true)),
        (
            "capabilities",
            Json::Arr(
                ["browser-operator", "computer-operator", "coding-diagnose-fix", "polyglot-runtime"]
                    .iter()
                    .map(|s| Json::Str((*s).to_string()))
                    .collect(),
            ),
        ),
        (
            "coreServices",
            Json::Arr(vec![Json::Str("plugin-converter".to_string())]),
        ),
        (
            "tools",
            Json::Arr(
                ["browser", "computer", "diagnose", "polyglot"]
                    .iter()
                    .map(|s| Json::Str((*s).to_string()))
                    .collect(),
            ),
        ),
    ])
}