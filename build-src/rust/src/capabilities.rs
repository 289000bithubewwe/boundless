//! Batch 5: optional local capability packs.
//!
//! Design rules:
//! - core stays a narrow Rust kernel; heavy tools are optional and offline by default;
//! - `document_convert` uses MinerU only when installed (4.x), never auto-downloads models;
//! - `solver` provides a built-in deterministic assignment solver + greedy scheduler;
//! - `writing_voice_stats` is a pure local Chinese writing-style analyzer;
//! - all external commands receive argument arrays (no shell string concatenation).

use crate::audit::data_root;
use crate::json::{self, Json};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn clip_chars(s: &str, n: usize) -> String {
    if s.chars().count() <= n { s.to_string() } else { format!("{}…", s.chars().take(n).collect::<String>()) }
}

fn err_json(code: &str, message: &str, hint: &str) -> Json {
    Json::obj(vec![
        ("ok", Json::Bool(false)),
        ("code", Json::Str(code.to_string())),
        ("error", Json::Str(message.to_string())),
        ("hint", Json::Str(hint.to_string())),
        ("retryable", Json::Bool(false)),
    ])
}

#[cfg(windows)]
fn hidden(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x08000000);
}

#[cfg(not(windows))]
fn hidden(_cmd: &mut Command) {}

fn find_in_path(exe: &str) -> Option<PathBuf> {
    if exe.contains(['/', '\\']) {
        let p = PathBuf::from(exe);
        return if p.is_file() { Some(p) } else { None };
    }
    let tool = if cfg!(windows) { "where" } else { "which" };
    let mut c = Command::new(tool);
    c.arg(exe).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null());
    hidden(&mut c);
    let out = c.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    text.lines().map(|l| l.trim()).find(|l| !l.is_empty()).map(PathBuf::from)
}

fn probe_version(exe: &Path) -> String {
    for flag in ["--version", "-V", "version"] {
        let mut c = Command::new(exe);
        c.arg(flag).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
        hidden(&mut c);
        if let Ok(out) = c.output() {
            if out.status.success() {
                let text = format!("{} {}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
                let t = text.trim();
                if !t.is_empty() {
                    return clip_chars(t, 160);
                }
            }
        }
    }
    String::new()
}

fn version_starts_with_4(ver: &str) -> bool {
    let mut chars = ver.chars().peekable();
    while let Some(c) = chars.next() {
        if c.is_ascii_digit() {
            let mut num = String::new();
            num.push(c);
            while let Some(&n) = chars.peek() {
                if n.is_ascii_digit() || n == '.' {
                    num.push(n);
                    chars.next();
                } else {
                    break;
                }
            }
            let first = num.split('.').next().unwrap_or("");
            if !first.is_empty() {
                return first == "4";
            }
        }
    }
    false
}

fn mineru_bin() -> Option<PathBuf> {
    if let Ok(env_bin) = std::env::var("BOUNDLSS_MINERU_BIN") {
        let p = PathBuf::from(env_bin.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    find_in_path("mineru-kit").or_else(|| find_in_path("mineru"))
}

fn whisper_bin() -> Option<PathBuf> {
    if let Ok(env_bin) = std::env::var("BOUNDLSS_WHISPER_BIN") {
        let p = PathBuf::from(env_bin.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    find_in_path("whisper-cli").or_else(|| find_in_path("whisper"))
}

fn whisper_models() -> Vec<PathBuf> {
    let dir = data_root().join("models").join("whisper");
    let mut out: Vec<PathBuf> = fs::read_dir(&dir)
        .map(|rd| {
            rd.flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.is_file()
                        && p.extension().map(|x| x == "bin").unwrap_or(false)
                        && p.file_name().map(|n| n.to_string_lossy().to_ascii_lowercase().starts_with("ggml-")).unwrap_or(false)
                })
                .collect()
        })
        .unwrap_or_default();
    out.sort();
    out
}

fn pick_whisper_model(preferred_order: &[&str]) -> Option<PathBuf> {
    let models = whisper_models();
    for name in preferred_order {
        if let Some(p) = models.iter().find(|p| p.file_name().map(|n| n.to_string_lossy().eq_ignore_ascii_case(name)).unwrap_or(false)) {
            return Some(p.clone());
        }
    }
    models.into_iter().next()
}

fn curl_bin() -> Option<PathBuf> {
    if let Ok(env_bin) = std::env::var("BOUNDLSS_CURL_BIN") {
        let p = PathBuf::from(env_bin.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    find_in_path("curl").or_else(|| {
        let sys = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
        let p = PathBuf::from(sys).join("System32").join("curl.exe");
        if p.is_file() { Some(p) } else { None }
    })
}

pub fn status_json() -> Json {
    let mineru = mineru_bin();
    let (doc_version, doc_ready) = match &mineru {
        Some(p) => {
            let v = probe_version(p);
            let ok = v.is_empty() || version_starts_with_4(&v);
            (v, ok)
        }
        None => (String::new(), false),
    };
    let whisper = whisper_bin();
    let whisper_model = pick_whisper_model(&["ggml-base.bin", "ggml-small.bin", "ggml-tiny.bin", "ggml-medium.bin"]);
    let sherpa = find_in_path("sherpa-onnx");
    let curl = curl_bin();
    let brief_dir = data_root().join("daily-brief");
    let brief_count = fs::read_dir(&brief_dir).map(|rd| rd.flatten().filter(|e| e.path().extension().map(|x| x == "md").unwrap_or(false)).count()).unwrap_or(0);
    let modules = vec![
        Json::obj(vec![
            ("id", Json::Str("document".to_string())),
            ("name", Json::Str("文档转换（MinerU）".to_string())),
            ("ready", Json::Bool(mineru.is_some() && doc_ready)),
            ("optional", Json::Bool(true)),
            ("builtin", Json::Bool(true)),
            ("installed", Json::Bool(mineru.is_some())),
            ("version", Json::Str(doc_version)),
            ("detail", Json::Str(if mineru.is_none() {
                "未检测到 mineru-kit / mineru：Office/OFD/PDF 转换返回 NEED_SETUP；纯文本/Markdown 使用内置轻量读取。".to_string()
            } else if !doc_ready {
                "检测到 MinerU，但版本不是 4.x，拒绝调用；请安装 mineru-kit 4.x 后重试。".to_string()
            } else {
                "已检测到 MinerU 4.x；强制 MINERU_TELEMETRY_DISABLED=1，不自动下载模型，--remote 默认禁用。".to_string()
            })),
            ("installHint", Json::Str("可选安装：pip install -U \"mineru-kit>=4,<5\"；模型由用户在本地手动下载，boundlss 不会自动下载模型或上传文档。".to_string())),
            ("offline", Json::Bool(true)),
        ]),
        Json::obj(vec![
            ("id", Json::Str("speech".to_string())),
            ("name", Json::Str("本地语音（whisper.cpp）".to_string())),
            ("ready", Json::Bool(whisper.is_some() && whisper_model.is_some())),
            ("optional", Json::Bool(true)),
            ("builtin", Json::Bool(false)),
            ("installed", Json::Bool(whisper.is_some() || sherpa.is_some())),
            ("detail", Json::Str(if whisper.is_none() && sherpa.is_some() {
                "仅检测到 sherpa-onnx：当前内置语音适配使用 whisper.cpp 的 whisper-cli / whisper，尚未接入 sherpa 参数格式；请安装 whisper.cpp 或设置 BOUNDLSS_WHISPER_BIN。".to_string()
            } else if whisper.is_none() {
                "未检测到 whisper-cli / whisper：transcribe_audio 会返回 NEED_SETUP；默认不上传任何音频。".to_string()
            } else if whisper_model.is_none() {
                format!("已检测到 whisper.cpp，但 {} 下没有 ggml-*.bin 模型；请手动把模型放入该目录，boundlss 不会自动下载。", data_root().join("models").join("whisper").to_string_lossy())
            } else {
                format!("已就绪：whisper.cpp + 模型 {}；运行时离线，仅处理用户明确选择的音频，不默认上传，不占用麦克风。", whisper_model.as_ref().map(|p| p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()).unwrap_or_default())
            })),
            ("installHint", Json::Str("可选：安装 whisper.cpp 并把 whisper-cli（或 whisper）加入 PATH / 设置 BOUNDLSS_WHISPER_BIN；从国内镜像手动下载 ggml-base.bin 放到 %LOCALAPPDATA%\\boundlss\\models\\whisper\\，无需 Python，不自动下载模型。".to_string())),
            ("offline", Json::Bool(true)),
        ]),
        Json::obj(vec![
            ("id", Json::Str("solver".to_string())),
            ("name", Json::Str("确定性求解器".to_string())),
            ("ready", Json::Bool(true)),
            ("optional", Json::Bool(true)),
            ("builtin", Json::Bool(true)),
            ("installed", Json::Bool(true)),
            ("detail", Json::Str("内置 assignment（匈牙利算法，精确最优）与 schedule（确定性贪心调度，附带假设与约束）；无需 or-tools 即可用，or-tools 作为可选增强不自动安装。".to_string())),
            ("installHint", Json::Str("无需安装；如需更大规模或复杂约束，可另行安装 or-tools sidecar。".to_string())),
            ("offline", Json::Bool(true)),
        ]),
        Json::obj(vec![
            ("id", Json::Str("writing_voice".to_string())),
            ("name", Json::Str("中文文风体检".to_string())),
            ("ready", Json::Bool(true)),
            ("optional", Json::Bool(true)),
            ("builtin", Json::Bool(true)),
            ("installed", Json::Bool(true)),
            ("detail", Json::Str("纯本地统计：句长分布、套话密度、四字排比密度、顿号密度，附证据片段与改写建议。".to_string())),
            ("installHint", Json::Str("无需安装，完全离线。".to_string())),
            ("offline", Json::Bool(true)),
        ]),
        Json::obj(vec![
            ("id", Json::Str("daily_brief".to_string())),
            ("name", Json::Str("每日简报（Horizon 风格）".to_string())),
            ("ready", Json::Bool(curl.is_some())),
            ("optional", Json::Bool(true)),
            ("builtin", Json::Bool(true)),
            ("installed", Json::Bool(true)),
            ("detail", Json::Str(format!("http_fetch（本机 curl，受控只读拉取）+ daily_brief（批量打分 JSON 入库、跨日 URL 去重、配额截断）配合 cron 生成 daily-brief/YYYY-MM-DD.md；当前已有 {} 份简报。{}", brief_count, if curl.is_some() { "本机 curl 可用。" } else { "未检测到 curl，http_fetch 将返回 NEED_SETUP。" }))),
            ("installHint", Json::Str("使用「记忆与计划 → 定时任务」创建每日任务，提示词要求用 http_fetch 抓 RSS / GitHub Releases，一次性批量打分 JSON 后调用 daily_brief(action=\"save\", items=[...])；可选 webhook 由用户自行配置，不内置任何云端抓取。".to_string())),
            ("offline", Json::Bool(false)),
        ]),
    ];
    Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("modules", Json::Arr(modules)),
        ("dataDir", Json::Str(data_root().to_string_lossy().to_string())),
        ("defaultOffline", Json::Bool(true)),
        ("autoDownloadModels", Json::Bool(false)),
        ("uninstallable", Json::Bool(true)),
    ])
}

// ---------------------------------------------------------------------------
// document_convert
// ---------------------------------------------------------------------------

fn stem_of(path: &Path) -> String {
    path.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "document".to_string())
}

fn ext_of(path: &Path) -> String {
    path.extension().map(|s| s.to_string_lossy().to_ascii_lowercase()).unwrap_or_default()
}

fn write_output(workspace_root: &str, category: &str, stem: &str, content: &str) -> Result<PathBuf, String> {
    let root = workspace_root.trim();
    if root.is_empty() {
        return Err("需要工作区文件夹才能保存转换结果；请先绑定工作区文件夹（仅可查看权限不能写入）。".to_string());
    }
    let dir = Path::new(root).join("document-convert").join(category);
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建输出目录：{}", e))?;
    let safe_stem: String = stem.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else if c as u32 >= 0x4e00 { c } else { '_' }).collect();
    let out = dir.join(format!("{}.md", if safe_stem.trim().is_empty() { "document" } else { safe_stem.trim() }));
    fs::write(&out, content).map_err(|e| format!("写入 Markdown 失败：{}", e))?;
    Ok(out)
}

fn run_mineru(bin: &Path, input: &Path, out_dir: &Path, tier: &str) -> Result<(), String> {
    fs::create_dir_all(out_dir).map_err(|e| format!("无法创建 MinerU 输出目录：{}", e))?;
    let mut c = Command::new(bin);
    c.arg("--tier").arg(tier).arg("--output").arg(out_dir).arg(input);
    c.env("MINERU_TELEMETRY_DISABLED", "1");
    c.env("DO_NOT_TRACK", "1");
    c.stdin(std::process::Stdio::null());
    hidden(&mut c);
    let out = c.output().map_err(|e| format!("无法启动 MinerU：{}", e))?;
    if out.status.success() {
        Ok(())
    } else {
        let err = format!("{} {}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        Err(clip_chars(err.trim(), 600))
    }
}

fn collect_markdown(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    fn walk(dir: &Path, out: &mut Vec<PathBuf>, depth: usize) {
        if depth > 4 {
            return;
        }
        let Ok(rd) = fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                walk(&p, out, depth + 1);
            } else if p.extension().map(|x| x == "md").unwrap_or(false) {
                out.push(p);
            }
        }
    }
    walk(dir, &mut out, 0);
    out
}

pub fn tool_document_convert(args: &Json) -> Result<Json, String> {
    let action = {
        let a = args.str_field("action").trim().to_ascii_lowercase();
        if a.is_empty() { "status".to_string() } else { a }
    };
    if action == "status" {
        let status = status_json();
        let doc = status.get("modules").and_then(|m| m.as_array()).and_then(|a| a.first()).cloned().unwrap_or(Json::Null);
        let text = format!(
            "文档转换能力：{}\n{}",
            if doc.bool_field("ready") { "已就绪（MinerU 4.x）" } else { "未安装/未就绪（NEED_SETUP）" },
            doc.str_field("detail")
        );
        return Ok(Json::obj(vec![
            ("ok", Json::Bool(true)),
            ("action", Json::Str("status".to_string())),
            ("module", doc),
            ("text", Json::Str(text)),
        ]));
    }
    if action != "convert" {
        return Ok(err_json("INVALID_ARGS", "document_convert action 仅支持 status / convert", ""));
    }
    if args.bool_field("remote") {
        return Ok(err_json(
            "REMOTE_DISABLED",
            "--remote 默认隐藏/禁用：文档转换只允许本地离线处理，不允许把文档上传到远程服务。",
            "请改用本地 MinerU，或明确由用户自行处理远程转换。",
        ));
    }
    let path_str = args.str_field("path").trim().to_string();
    if path_str.is_empty() {
        return Ok(err_json("INVALID_ARGS", "缺少 path（必须由用户明确选择本地文件）", "请让用户提供一个具体的本地文件路径。"));
    }
    let input = PathBuf::from(&path_str);
    if !input.is_file() {
        return Ok(err_json("NOT_FOUND", &format!("文件不存在或不是文件：{}", path_str), "请确认用户选择的本地文件路径。"));
    }
    let ext = ext_of(&input);
    let stem = stem_of(&input);
    let workspace_root = args.str_field("workspaceRoot");
    let text_like = matches!(
        ext.as_str(),
        "txt" | "md" | "markdown" | "json" | "csv" | "log" | "html" | "htm" | "xml" | "yaml" | "yml"
    );
    if text_like {
        let raw = fs::read(&input).map_err(|e| format!("读取文件失败：{}", e))?;
        let content = String::from_utf8_lossy(&raw);
        let clipped: String = content.chars().take(400_000).collect();
        let out_path = match write_output(&workspace_root, "builtin", &stem, &clipped) {
            Ok(p) => p,
            Err(e) => return Ok(err_json("WORKSPACE_REQUIRED", &e, "请绑定工作区文件夹或切换权限后重试。")),
        };
        return Ok(Json::obj(vec![
            ("ok", Json::Bool(true)),
            ("action", Json::Str("convert".to_string())),
            ("engine", Json::Str("builtin-text".to_string())),
            ("input", Json::Str(path_str)),
            ("outputPath", Json::Str(out_path.to_string_lossy().to_string())),
            ("chars", Json::Num(clipped.chars().count() as f64)),
            ("text", Json::Str(format!("已用内置文本读取转换 {} → {}（{} 字符，未调用外部服务）。\n\n{}", input.file_name().map(|x| x.to_string_lossy().to_string()).unwrap_or_default(), out_path.to_string_lossy(), clipped.chars().count(), clip_chars(&clipped, 1600)))),
        ]));
    }
    let office_or_ofd = matches!(ext.as_str(), "doc" | "docx" | "ppt" | "pptx" | "xls" | "xlsx" | "ofd");
    let is_pdf = ext == "pdf";
    if !office_or_ofd && !is_pdf {
        return Ok(err_json("UNSUPPORTED_FORMAT", &format!("不支持的文档格式：.{}（支持 txt/md/json/csv/html/xml/yaml 与 MinerU 支持的 pdf/Office/OFD）", ext), "请让用户确认文件格式，或先转换为 PDF/DOCX。"));
    }
    let Some(bin) = mineru_bin() else {
        return Ok(Json::obj(vec![
            ("ok", Json::Bool(false)),
            ("code", Json::Str("NEED_SETUP".to_string())),
            ("error", Json::Str("未检测到本地 MinerU（mineru-kit 4.x）；boundlss 不会自动下载模型或上传文档。".to_string())),
            ("hint", Json::Str("可选安装：pip install -U \"mineru-kit>=4,<5\"，并按 MinerU 文档手动下载本地模型；安装后重试。纯文本/Markdown 文件可直接转换。".to_string())),
            ("retryable", Json::Bool(false)),
            ("nextAction", Json::Str("安装本地 MinerU 4.x 或改用纯文本文件".to_string())),
        ]));
    };
    let ver = probe_version(&bin);
    if !ver.is_empty() && !version_starts_with_4(&ver) {
        return Ok(err_json("NEED_SETUP", &format!("检测到 MinerU 版本不是 4.x：{}", ver), "请安装 mineru-kit 4.x。"));
    }
    if workspace_root.trim().is_empty() {
        return Ok(err_json("WORKSPACE_REQUIRED", "需要工作区文件夹才能保存转换输出。", "请在当前工作区绑定本地文件夹，或切换到完全权限并传 workspaceRoot。"));
    }
    let requested_tier = args.str_field("tier").trim().to_ascii_lowercase();
    let tiers: Vec<&str> = if office_or_ofd {
        vec!["flash"]
    } else if matches!(requested_tier.as_str(), "basic" | "standard") {
        vec![requested_tier.as_str()]
    } else {
        vec!["flash", "basic"]
    };
    let ts = now_ms();
    let out_dir = Path::new(workspace_root.trim()).join("document-convert").join("mineru").join(format!("{}-{}", stem, ts));
    let mut last_err = String::new();
    let mut used_tier = String::new();
    let mut success = false;
    for tier in &tiers {
        match run_mineru(&bin, &input, &out_dir, tier) {
            Ok(()) => {
                success = true;
                used_tier = (*tier).to_string();
                break;
            }
            Err(e) => {
                last_err = e;
            }
        }
    }
    if !success {
        return Ok(err_json("CONVERT_FAILED", &format!("MinerU 转换失败：{}", last_err), "确认本地模型已手动下载且文件未损坏；不会自动上传或重试远程服务。"));
    }
    let mds = collect_markdown(&out_dir);
    let Some(md_path) = mds.first() else {
        return Ok(err_json("CONVERT_FAILED", "MinerU 未生成 Markdown 输出。", "请检查 MinerU 的输出目录与本地模型配置。"));
    };
    let md = fs::read_to_string(md_path).unwrap_or_default();
    Ok(Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("action", Json::Str("convert".to_string())),
        ("engine", Json::Str("mineru".to_string())),
        ("version", Json::Str(ver)),
        ("tier", Json::Str(used_tier.clone())),
        ("input", Json::Str(path_str)),
        ("outputPath", Json::Str(md_path.to_string_lossy().to_string())),
        ("telemetryDisabled", Json::Bool(true)),
        ("remote", Json::Bool(false)),
        ("chars", Json::Num(md.chars().count() as f64)),
        ("text", Json::Str(format!("已本地转换 {} → {}（MinerU tier={}，遥测已禁用）。\n\n{}", input.file_name().map(|x| x.to_string_lossy().to_string()).unwrap_or_default(), md_path.to_string_lossy(), used_tier, clip_chars(&md, 2000)))),
    ]))
}

// ---------------------------------------------------------------------------
// solver
// ---------------------------------------------------------------------------

fn hungarian(costs: &[Vec<i64>]) -> Option<(i64, Vec<usize>)> {
    let n = costs.len();
    if n == 0 {
        return Some((0, vec![]));
    }
    let m = costs[0].len();
    if m == 0 || costs.iter().any(|r| r.len() != m) || n > m {
        return None;
    }
    let inf = i64::MAX / 4;
    let mut u = vec![0i64; n + 1];
    let mut v = vec![0i64; m + 1];
    let mut p = vec![0usize; m + 1];
    let mut way = vec![0usize; m + 1];
    for i in 1..=n {
        p[0] = i;
        let mut j0 = 0usize;
        let mut minv = vec![inf; m + 1];
        let mut used = vec![false; m + 1];
        loop {
            used[j0] = true;
            let i0 = p[j0];
            let mut delta = inf;
            let mut j1 = 0usize;
            for j in 1..=m {
                if !used[j] {
                    let cur = costs[i0 - 1][j - 1] - u[i0] - v[j];
                    if cur < minv[j] {
                        minv[j] = cur;
                        way[j] = j0;
                    }
                    if minv[j] < delta {
                        delta = minv[j];
                        j1 = j;
                    }
                }
            }
            if delta >= inf {
                return None;
            }
            for j in 0..=m {
                if used[j] {
                    u[p[j]] += delta;
                    v[j] -= delta;
                } else {
                    minv[j] -= delta;
                }
            }
            j0 = j1;
            if p[j0] == 0 {
                break;
            }
        }
        loop {
            let j1 = way[j0];
            p[j0] = p[j1];
            j0 = j1;
            if j0 == 0 {
                break;
            }
        }
    }
    let mut assignment = vec![usize::MAX; n];
    for j in 1..=m {
        if p[j] > 0 {
            assignment[p[j] - 1] = j - 1;
        }
    }
    if assignment.iter().any(|x| *x == usize::MAX) {
        return None;
    }
    let mut total = 0i64;
    for (i, j) in assignment.iter().enumerate() {
        total += costs[i][*j];
    }
    Some((total, assignment))
}

fn json_number(v: &Json) -> Option<f64> {
    match v {
        Json::Num(n) if n.is_finite() => Some(*n),
        Json::Str(s) => s.trim().parse::<f64>().ok().filter(|n| n.is_finite()),
        _ => None,
    }
}

fn solver_assignment(args: &Json) -> Json {
    let raw = match args.get("costs") {
        Some(Json::Arr(a)) => a.clone(),
        _ => return err_json("INVALID_ARGS", "assignment 需要二维数组 costs（行=任务，列=执行者/机器）", ""),
    };
    let mut costs: Vec<Vec<i64>> = Vec::new();
    for row in &raw {
        let Some(arr) = row.as_array() else {
            return err_json("INVALID_ARGS", "costs 每行必须是数组", "");
        };
        let mut r = Vec::new();
        for v in arr {
            let Some(n) = json_number(v) else {
                return err_json("INVALID_ARGS", "costs 中每项必须是数字", "");
            };
            r.push(n.round() as i64);
        }
        costs.push(r);
    }
    let Some((total, assignment)) = hungarian(&costs) else {
        return err_json("INVALID_ARGS", "costs 必须是非空矩阵，且行数 ≤ 列数、各行列数一致", "");
    };
    let mut lines = vec![format!("指派问题精确最优解（匈牙利算法）：总成本 {}", total)];
    for (i, j) in assignment.iter().enumerate() {
        lines.push(format!("- 行 {} → 列 {}，成本 {}", i, j, costs[i][*j]));
    }
    Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("action", Json::Str("assignment".to_string())),
        ("solver", Json::Str("builtin-hungarian".to_string())),
        ("optimal", Json::Bool(true)),
        ("totalCost", Json::Num(total as f64)),
        ("assignment", Json::Arr(assignment.iter().map(|j| Json::Num(*j as f64)).collect())),
        ("assumptions", Json::Arr(vec![
            Json::Str("成本为确定性整数（输入小数按四舍五入取整）".to_string()),
            Json::Str("每个任务恰好分配给一个执行者，每个执行者最多一个任务".to_string()),
            Json::Str("无额外约束；行数超过列数时请转置矩阵".to_string()),
        ])),
        ("constraints", args.get("constraints").cloned().unwrap_or(Json::Null)),
        ("text", Json::Str(lines.join("\n"))),
    ])
}

fn solver_schedule(args: &Json) -> Json {
    let tasks_raw = match args.get("tasks") {
        Some(Json::Arr(a)) if !a.is_empty() => a.clone(),
        _ => return err_json("INVALID_ARGS", "schedule 需要非空 tasks 数组（每项含 id、duration，可选 deps）", ""),
    };
    let machines = args.int_field("machines", 1).clamp(1, 64) as usize;
    struct Task {
        id: String,
        duration: i64,
        deps: Vec<String>,
    }
    let mut tasks: Vec<Task> = Vec::new();
    for t in &tasks_raw {
        let id = {
            let s = t.str_field("id").trim().to_string();
            if s.is_empty() { format!("task{}", tasks.len() + 1) } else { s }
        };
        let duration = match t.get("duration").or_else(|| t.get("durationMs")) {
            Some(Json::Num(n)) if n.is_finite() && *n > 0.0 => n.round() as i64,
            Some(Json::Str(s)) => match s.trim().parse::<f64>() {
                Ok(n) if n > 0.0 => n.round() as i64,
                _ => return err_json("INVALID_ARGS", "task.duration 必须是正数", ""),
            },
            _ => return err_json("INVALID_ARGS", "task.duration 必须是正数", ""),
        };
        let deps = t
            .get("deps")
            .or_else(|| t.get("dependencies"))
            .and_then(|d| d.as_array())
            .map(|a| {
                a.iter()
                    .map(|x| match x {
                        Json::Str(s) => s.trim().to_string(),
                        other => other.str_field("id").trim().to_string(),
                    })
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        if tasks.iter().any(|x| x.id == id) {
            return err_json("INVALID_ARGS", &format!("task id 重复：{}", id), "");
        }
        tasks.push(Task { id, duration, deps });
    }
    let ids: Vec<String> = tasks.iter().map(|t| t.id.clone()).collect();
    for t in &tasks {
        for d in &t.deps {
            if !ids.contains(d) {
                return err_json("INVALID_ARGS", &format!("任务 {} 依赖不存在的任务 {}", t.id, d), "");
            }
            if d == &t.id {
                return err_json("INVALID_ARGS", &format!("任务 {} 不能依赖自己", t.id), "");
            }
        }
    }
    // Kahn topological sort (stable by input order).
    let mut indeg: Vec<usize> = tasks.iter().map(|t| t.deps.len()).collect();
    let mut topo: Vec<usize> = Vec::new();
    let mut done = vec![false; tasks.len()];
    loop {
        let mut prog = false;
        for i in 0..tasks.len() {
            if done[i] || indeg[i] != 0 {
                continue;
            }
            // Ensure all deps already emitted.
            let deps_ok = tasks[i].deps.iter().all(|d| {
                let di = ids.iter().position(|x| x == d).unwrap_or(usize::MAX);
                di != usize::MAX && done[di]
            });
            if deps_ok {
                done[i] = true;
                topo.push(i);
                for j in 0..tasks.len() {
                    if !done[j] && tasks[j].deps.iter().any(|d| d == &tasks[i].id) {
                        indeg[j] = indeg[j].saturating_sub(1);
                    }
                }
                prog = true;
            }
        }
        if topo.len() == tasks.len() {
            break;
        }
        if !prog {
            return err_json("INVALID_ARGS", "任务依赖存在环，无法调度", "");
        }
    }
    let mut machine_free = vec![0i64; machines];
    let mut finish: Vec<i64> = vec![0; tasks.len()];
    let mut rows = Vec::new();
    for idx in topo {
        let t = &tasks[idx];
        let release = t
            .deps
            .iter()
            .map(|d| {
                let di = ids.iter().position(|x| x == d).unwrap_or(0);
                finish[di]
            })
            .max()
            .unwrap_or(0);
        let mut best_m = 0usize;
        let mut best_start = i64::MAX;
        for m in 0..machines {
            let s = machine_free[m].max(release);
            if s < best_start {
                best_start = s;
                best_m = m;
            }
        }
        let end = best_start + t.duration;
        machine_free[best_m] = end;
        finish[idx] = end;
        rows.push(Json::obj(vec![
            ("id", Json::Str(t.id.clone())),
            ("machine", Json::Num(best_m as f64)),
            ("start", Json::Num(best_start as f64)),
            ("end", Json::Num(end as f64)),
            ("duration", Json::Num(t.duration as f64)),
            ("deps", Json::Arr(t.deps.iter().cloned().map(Json::Str).collect())),
        ]));
    }
    let makespan = machine_free.iter().copied().max().unwrap_or(0);
    let mut lines = vec![format!("调度完成（确定性贪心列表调度）：{} 个任务，{} 台机器，makespan={}", tasks.len(), machines, makespan)];
    for r in &rows {
        lines.push(format!("- {}：机器 {}，{} → {}（时长 {}）", r.str_field("id"), r.int_field("machine", 0), r.int_field("start", 0), r.int_field("end", 0), r.int_field("duration", 0)));
    }
    Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("action", Json::Str("schedule".to_string())),
        ("solver", Json::Str("builtin-greedy-list".to_string())),
        ("optimal", Json::Bool(tasks.is_empty())),
        ("makespan", Json::Num(makespan as f64)),
        ("machines", Json::Num(machines as f64)),
        ("schedule", Json::Arr(rows)),
        ("assumptions", Json::Arr(vec![
            Json::Str("时长确定、不可抢占、无机器停机".to_string()),
            Json::Str("依赖为 finish-to-start，无通信延迟".to_string()),
            Json::Str("内置贪心调度不保证全局最优；大规模精确调度可另行安装 or-tools sidecar".to_string()),
        ])),
        ("constraints", args.get("constraints").cloned().unwrap_or(Json::Null)),
        ("text", Json::Str(lines.join("\n"))),
    ])
}

pub fn tool_solver(args: &Json) -> Result<Json, String> {
    let action = {
        let a = args.str_field("action").trim().to_ascii_lowercase();
        if a.is_empty() { "status".to_string() } else { a }
    };
    let out = match action.as_str() {
        "status" => Json::obj(vec![
            ("ok", Json::Bool(true)),
            ("action", Json::Str("status".to_string())),
            ("builtin", Json::Arr(vec![Json::Str("assignment".to_string()), Json::Str("schedule".to_string())])),
            ("ortools", Json::Bool(false)),
            ("text", Json::Str("确定性求解器就绪：assignment（匈牙利算法，最优）与 schedule（贪心列表调度，附假设与约束）；无需 or-tools。".to_string())),
        ]),
        "assignment" | "assign" => solver_assignment(args),
        "schedule" | "scheduling" => solver_schedule(args),
        _ => err_json("INVALID_ARGS", "solver action 仅支持 status / assignment / schedule", ""),
    };
    Ok(out)
}

// ---------------------------------------------------------------------------
// writing_voice_stats
// ---------------------------------------------------------------------------

fn is_cjk(c: char) -> bool {
    let u = c as u32;
    (0x4E00..=0x9FFF).contains(&u) || (0x3400..=0x4DBF).contains(&u)
}

fn split_sentences(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    for c in text.chars() {
        if matches!(c, '。' | '！' | '？' | '!' | '?' | '\n' | '；' | ';') {
            let t = cur.trim().to_string();
            if !t.is_empty() {
                out.push(t);
            }
            cur.clear();
        } else {
            cur.push(c);
        }
    }
    let t = cur.trim().to_string();
    if !t.is_empty() {
        out.push(t);
    }
    out
}

fn count_filler(text: &str) -> (usize, Vec<(String, usize)>, Vec<String>) {
    const FILLERS: &[&str] = &[
        "值得注意的是", "总而言之", "综上所述", "不言而喻", "显而易见", "毋庸置疑", "不难发现", "由此可见",
        "众所周知", "换言之", "换句话说", "值得一提的是", "正因如此", "在这个", "在当今", "随着时代的发展",
        "随着科技的发展", "随着社会的发展", "赋能", "抓手", "闭环", "深度融合", "全面提升", "有效促进",
        "至关重要", "不可或缺", "让我们一起", "首先", "其次", "最后",
    ];
    let mut total = 0usize;
    let mut hits: Vec<(String, usize)> = Vec::new();
    let mut evidence: Vec<String> = Vec::new();
    for f in FILLERS {
        let n = text.matches(f).count();
        if n > 0 {
            total += n;
            hits.push(((*f).to_string(), n));
            if evidence.len() < 6 {
                if let Some(pos) = text.find(f) {
                    let start = pos.saturating_sub(24);
                    let mut s = start;
                    while s > 0 && !text.is_char_boundary(s) {
                        s -= 1;
                    }
                    let mut e = (pos + f.len() + 24).min(text.len());
                    while e > s && !text.is_char_boundary(e) {
                        e -= 1;
                    }
                    evidence.push(text[s..e].replace('\n', " "));
                }
            }
        }
    }
    hits.sort_by(|a, b| b.1.cmp(&a.1));
    (total, hits, evidence)
}

fn count_four_char_parallel(text: &str) -> usize {
    // Count runs of CJK blocks of 4 chars separated by "、" (at least 2 blocks).
    let chars: Vec<char> = text.chars().collect();
    let mut n = 0usize;
    let mut i = 0usize;
    while i + 4 <= chars.len() {
        let four = chars[i..i + 4].iter().all(|c| is_cjk(*c));
        if !four {
            i += 1;
            continue;
        }
        let mut j = i + 4;
        let mut blocks = 1usize;
        while j < chars.len() && chars[j] == '、' && j + 5 <= chars.len() && chars[j + 1..j + 5].iter().all(|c| is_cjk(*c)) {
            blocks += 1;
            j += 5;
        }
        if blocks >= 2 {
            n += 1;
            i = j;
        } else {
            i += 1;
        }
    }
    n
}

fn parse_text_arg(args: &Json) -> Result<(String, String), String> {
    let text = args.str_field("text");
    if !text.trim().is_empty() {
        return Ok((text, String::new()));
    }
    let path = args.str_field("path").trim().to_string();
    if path.is_empty() {
        return Err("writing_voice_stats 需要 text 或 path".to_string());
    }
    let content = fs::read_to_string(&path).map_err(|e| format!("读取文件失败：{}", e))?;
    Ok((content, path))
}

pub fn tool_writing_voice_stats(args: &Json) -> Result<Json, String> {
    let (text, path) = match parse_text_arg(args) {
        Ok(v) => v,
        Err(msg) => return Ok(err_json("INVALID_ARGS", &msg, "")),
    };
    let chars: Vec<char> = text.chars().collect();
    let total_chars = chars.len();
    if total_chars == 0 {
        return Ok(err_json("INVALID_ARGS", "文本为空", ""));
    }
    let non_ws = chars.iter().filter(|c| !c.is_whitespace()).count().max(1);
    let sentences = split_sentences(&text);
    let lens: Vec<usize> = sentences.iter().map(|s| s.chars().filter(|c| !c.is_whitespace()).count()).collect();
    let sent_count = lens.len().max(1);
    let avg = lens.iter().sum::<usize>() as f64 / sent_count as f64;
    let variance = lens.iter().map(|l| (*l as f64 - avg).powi(2)).sum::<f64>() / sent_count as f64;
    let std = variance.sqrt();
    let short_sent = lens.iter().filter(|l| **l <= 12).count();
    let long_sent = lens.iter().filter(|l| **l >= 45).count();
    let (filler_total, filler_hits, evidence) = count_filler(&text);
    let filler_per_1000 = filler_total as f64 * 1000.0 / non_ws as f64;
    let dunchao = text.matches('、').count();
    let dunchao_per_1000 = dunchao as f64 * 1000.0 / non_ws as f64;
    let parallel = count_four_char_parallel(&text);
    let parallel_per_1000 = parallel as f64 * 1000.0 / non_ws as f64;
    let commas = text.matches('，').count() + text.matches(',').count();
    let commas_per_sentence = commas as f64 / sent_count as f64;

    let mut issues: Vec<Json> = Vec::new();
    let mut score = 100i32;
    if avg > 34.0 {
        score -= ((avg - 34.0) * 1.5).min(20.0) as i32;
        issues.push(Json::obj(vec![
            ("code", Json::Str("LONG_SENTENCES".to_string())),
            ("severity", Json::Str("warn".to_string())),
            ("message", Json::Str(format!("平均句长偏长：{:.1} 字（建议 ≤ 34 字）；长句 {} 句", avg, long_sent))),
            ("suggestion", Json::Str("把平均 45 字以上的长句拆成 2–3 个短句，一句只说一件事。".to_string())),
        ]));
    }
    if filler_per_1000 > 6.0 {
        score -= ((filler_per_1000 - 6.0) * 1.6).min(25.0) as i32;
        issues.push(Json::obj(vec![
            ("code", Json::Str("FILLER_DENSE".to_string())),
            ("severity", Json::Str("warn".to_string())),
            ("message", Json::Str(format!("套话密度偏高：{:.1} 次/千字（共 {} 次）", filler_per_1000, filler_total))),
            ("suggestion", Json::Str("删除“值得注意的是/综上所述/赋能/抓手”等空转连接词，直接给事实与动作。".to_string())),
        ]));
    }
    if parallel_per_1000 > 1.5 {
        score -= ((parallel_per_1000 - 1.5) * 4.0).min(15.0) as i32;
        issues.push(Json::obj(vec![
            ("code", Json::Str("FOUR_CHAR_PARALLEL".to_string())),
            ("severity", Json::Str("warn".to_string())),
            ("message", Json::Str(format!("四字排比密度偏高：{:.1} 次/千字（共 {} 处）", parallel_per_1000, parallel))),
            ("suggestion", Json::Str("减少连续四字并列，换成具体动词与数据。".to_string())),
        ]));
    }
    if dunchao_per_1000 > 25.0 {
        score -= ((dunchao_per_1000 - 25.0) * 0.4).min(10.0) as i32;
        issues.push(Json::obj(vec![
            ("code", Json::Str("DUNCHAO_DENSE".to_string())),
            ("severity", Json::Str("info".to_string())),
            ("message", Json::Str(format!("顿号密度偏高：{:.1} 个/千字（共 {} 个）", dunchao_per_1000, dunchao))),
            ("suggestion", Json::Str("多项并列超过 3 项时改为列表或分组，减少顿号链。".to_string())),
        ]));
    }
    if std < 6.0 && sent_count >= 8 {
        score -= 5;
        issues.push(Json::obj(vec![
            ("code", Json::Str("UNIFORM_RHYTHM".to_string())),
            ("severity", Json::Str("info".to_string())),
            ("message", Json::Str(format!("句长波动较小（标准差 {:.1} 字），节奏偏单一。", std))),
            ("suggestion", Json::Str("穿插少量短句强调结论，形成长短节奏变化。".to_string())),
        ]));
    }
    score = score.clamp(0, 100);
    let mut metrics_items = vec![
        ("chars", Json::Num(total_chars as f64)),
        ("nonWhitespaceChars", Json::Num(non_ws as f64)),
        ("sentences", Json::Num(sent_count as f64)),
        ("avgSentenceLength", Json::Num((avg * 100.0).round() / 100.0)),
        ("sentenceLengthStd", Json::Num((std * 100.0).round() / 100.0)),
        ("shortSentences", Json::Num(short_sent as f64)),
        ("longSentences", Json::Num(long_sent as f64)),
        ("fillerCount", Json::Num(filler_total as f64)),
        ("fillerPer1000", Json::Num((filler_per_1000 * 100.0).round() / 100.0)),
        ("fourCharParallelCount", Json::Num(parallel as f64)),
        ("fourCharParallelPer1000", Json::Num((parallel_per_1000 * 100.0).round() / 100.0)),
        ("dunchaoCount", Json::Num(dunchao as f64)),
        ("dunchaoPer1000", Json::Num((dunchao_per_1000 * 100.0).round() / 100.0)),
        ("commasPerSentence", Json::Num((commas_per_sentence * 100.0).round() / 100.0)),
        ("score", Json::Num(score as f64)),
    ];
    if !path.is_empty() {
        metrics_items.push(("path", Json::Str(path)));
    }
    let mut lines = vec![format!(
        "中文文风体检：健康分 {} / 100（{} 字，{} 句，平均句长 {:.1} 字，标准差 {:.1}）",
        score, total_chars, sent_count, avg, std
    )];
    lines.push(format!(
        "套话 {} 次（{:.1}/千字）｜四字排比 {} 处（{:.1}/千字）｜顿号 {} 个（{:.1}/千字）｜逗号/句 {:.1}",
        filler_total, filler_per_1000, parallel, parallel_per_1000, dunchao, dunchao_per_1000, commas_per_sentence
    ));
    if !filler_hits.is_empty() {
        lines.push(format!(
            "高频套话：{}",
            filler_hits.iter().take(8).map(|(w, n)| format!("{}×{}", w, n)).collect::<Vec<_>>().join("、")
        ));
    }
    for i in &issues {
        lines.push(format!("- {}", i.str_field("message")));
    }
    if !evidence.is_empty() {
        lines.push("证据片段：".to_string());
        for e in &evidence {
            lines.push(format!("· {}", e));
        }
    }
    let mut metrics = Json::obj(metrics_items);
    if let Json::Obj(items) = &mut metrics {
        items.push(("fillerHits".to_string(), Json::Arr(filler_hits.iter().map(|(w, n)| Json::obj(vec![("word", Json::Str(w.clone())), ("count", Json::Num(*n as f64))])).collect())));
    }
    Ok(Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("action", Json::Str("analyze".to_string())),
        ("solver", Json::Str("builtin-voice-stats".to_string())),
        ("score", Json::Num(score as f64)),
        ("metrics", metrics),
        ("issues", Json::Arr(issues)),
        ("evidence", Json::Arr(evidence.into_iter().map(Json::Str).collect())),
        ("text", Json::Str(lines.join("\n"))),
    ]))
}

// ---------------------------------------------------------------------------
// http_fetch (explicit, read-only network fetch via local curl; no custom headers)
// ---------------------------------------------------------------------------

fn valid_http_url(url: &str) -> bool {
    if url.is_empty() || url.len() > 4096 || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return false;
    }
    let lower = url.to_ascii_lowercase();
    let rest = if let Some(r) = lower.strip_prefix("https://") {
        r
    } else if let Some(r) = lower.strip_prefix("http://") {
        r
    } else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    let host = if authority.starts_with('[') {
        authority.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    !host.trim_matches('[').is_empty()
}

pub fn tool_http_fetch(args: &Json) -> Result<Json, String> {
    let url = args.str_field("url").trim().to_string();
    if url.is_empty() {
        return Ok(err_json("BAD_INPUT", "http_fetch 需要 url", "传入 http:// 或 https:// 开头的公开地址。"));
    }
    if !valid_http_url(&url) {
        return Ok(err_json("BAD_INPUT", "只支持公开的 http:// 或 https:// 地址，且 URL 中不能包含账号密码。", "检查 URL 格式；不支持 file://、ftp:// 或内嵌凭据。"));
    }
    let Some(curl) = curl_bin() else {
        return Ok(err_json("NEED_SETUP", "未找到本机 curl，可选用网络抓取能力不可用。", "安装 curl 并加入 PATH，或设置 BOUNDLSS_CURL_BIN 指向 curl 可执行文件。"));
    };
    let max_chars = args.int_field("maxChars", 20000).clamp(500, 200_000) as usize;
    let timeout_sec = args.int_field("timeoutSec", 15).clamp(3, 30);
    let mut c = Command::new(&curl);
    c.arg("-sS")
        .arg("-f")
        .arg("-L")
        .arg("--proto").arg("=http,https")
        .arg("--proto-redir").arg("=http,https")
        .arg("--max-redirs").arg("3")
        .arg("--max-time").arg(timeout_sec.to_string())
        .arg("--max-filesize").arg("2621440")
        .arg("-A").arg("boundlss/1.5 (local explicit fetch)")
        .arg("-H").arg("Accept: application/json, application/xml, application/rss+xml, application/atom+xml, text/xml, text/plain, */*")
        .arg(&url)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    hidden(&mut c);
    let out = match c.output() {
        Ok(o) => o,
        Err(e) => return Ok(err_json("FETCH_FAILED", &format!("无法启动本机 curl：{}", e), "检查 curl 是否可执行，或稍后重试。")),
    };
    if !out.status.success() {
        let code = out.status.code().unwrap_or(-1);
        let stderr = clip_chars(String::from_utf8_lossy(&out.stderr).trim(), 400);
        let hint = match code {
            22 => "服务器返回 4xx/5xx 或响应体超过 2.5 MB；若是 GitHub API 触发限流，可稍后再试或换用 RSS/Releases 页面。",
            28 => "请求超时；缩短来源或稍后重试，不要连续重试同一地址。",
            _ => "检查网址、网络连通性或代理设置；不要用相同参数盲目重试。",
        };
        return Ok(err_json(
            if code == 28 { "TIMEOUT" } else { "FETCH_FAILED" },
            &format!("抓取失败（curl 退出码 {}）：{}", code, if stderr.is_empty() { "无错误输出".to_string() } else { stderr }),
            hint,
        ));
    }
    let raw = out.stdout;
    let bytes = raw.len();
    let full = String::from_utf8_lossy(&raw).to_string();
    let total_chars = full.chars().count();
    let truncated = total_chars > max_chars;
    let text = if truncated { full.chars().take(max_chars).collect::<String>() } else { full };
    Ok(Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("url", Json::Str(url)),
        ("bytes", Json::Num(bytes as f64)),
        ("chars", Json::Num(total_chars as f64)),
        ("truncated", Json::Bool(truncated)),
        ("maxChars", Json::Num(max_chars as f64)),
        ("text", Json::Str(text)),
    ]))
}

// ---------------------------------------------------------------------------
// transcribe_audio (optional local whisper.cpp sidecar; offline, never uploads)
// ---------------------------------------------------------------------------

fn one_line(s: &str, max: usize) -> String {
    let joined = s.split_whitespace().collect::<Vec<_>>().join(" ");
    clip_chars(&joined, max)
}

fn safe_file_stem(s: &str) -> String {
    let cleaned: String = s
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' || (c as u32) >= 0x4e00 { c } else { '_' })
        .collect();
    let t = cleaned.trim_matches('_');
    if t.is_empty() { "audio".to_string() } else { clip_chars(t, 60) }
}

pub fn tool_transcribe_audio(args: &Json) -> Result<Json, String> {
    let action = args.str_field("action").trim().to_ascii_lowercase();
    let action = if action.is_empty() { "status".to_string() } else { action };
    if action == "status" {
        let st = status_json();
        let speech = st.get("modules").and_then(|m| m.as_array()).and_then(|arr| {
            arr.iter().find(|m| m.str_field("id") == "speech").cloned()
        });
        let mut items = vec![("ok", Json::Bool(true)), ("action", Json::Str("status".to_string()))];
        if let Some(s) = speech {
            items.push(("speech", s));
        }
        items.push(("modelDir", Json::Str(data_root().join("models").join("whisper").to_string_lossy().to_string())));
        return Ok(Json::obj(items));
    }
    if action != "transcribe" {
        return Ok(err_json("BAD_INPUT", "transcribe_audio 仅支持 action=status / transcribe", "使用 status 探测环境，transcribe 并传 path。"));
    }
    let raw_path = args.str_field("path").trim().to_string();
    if raw_path.is_empty() {
        return Ok(err_json("BAD_INPUT", "transcribe 需要 path（用户明确选中的本地音频）", "让用户提供 wav/mp3/m4a/flac/ogg 音频的本地路径。"));
    }
    let input = PathBuf::from(&raw_path);
    if !input.is_file() {
        return Ok(err_json("NOT_FOUND", &format!("音频文件不存在：{}", raw_path), "确认路径是本地文件；不要猜测文件位置。"));
    }
    let ext = ext_of(&input);
    if !matches!(ext.as_str(), "wav" | "mp3" | "m4a" | "flac" | "ogg" | "mp4" | "webm" | "aac") {
        return Ok(err_json("BAD_INPUT", &format!("不支持的音频类型：.{}", ext), "支持 wav / mp3 / m4a / flac / ogg / mp4 / webm / aac。"));
    }
    let Some(bin) = whisper_bin() else {
        return Ok(err_json(
            "NEED_SETUP",
            "未检测到 whisper.cpp 的 whisper-cli / whisper。",
            "可选安装：从 github.com/ggml-org/whisper.cpp 获取 whisper-cli 并加入 PATH 或设置 BOUNDLSS_WHISPER_BIN；再从国内镜像 hf-mirror.com/ggerganov/whisper.cpp 手动下载 ggml-base.bin 放入数据目录 models\\whisper\\。boundlss 不会自动下载模型。",
        ));
    };
    let model_arg = args.str_field("model").trim().to_string();
    let model = if !model_arg.is_empty() {
        let p = PathBuf::from(&model_arg);
        if !p.is_file() {
            return Ok(err_json("NOT_FOUND", &format!("指定的语音模型不存在：{}", model_arg), "省略 model 以自动使用数据目录 models\\whisper\\ 下的 ggml-*.bin，或传入真实存在的模型路径。"));
        }
        p
    } else {
        match pick_whisper_model(&["ggml-base.bin", "ggml-small.bin", "ggml-tiny.bin", "ggml-medium.bin"]) {
            Some(p) => p,
            None => {
                let dir = data_root().join("models").join("whisper");
                return Ok(err_json(
                    "NEED_SETUP",
                    &format!("未找到 whisper 模型（需要 ggml-*.bin，目录：{}）。", dir.to_string_lossy()),
                    "手动从国内镜像下载模型，例如 hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-base.bin，保存到上述目录后重试；不自动下载，不上传音频。",
                ));
            }
        }
    };
    let language = {
        let l = args.str_field("language").trim().to_ascii_lowercase();
        if l == "auto" {
            "auto".to_string()
        } else if l.len() >= 2 && l.len() <= 5 && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            l
        } else {
            "auto".to_string()
        }
    };
    let transcripts = data_root().join("transcripts");
    let tmp = transcripts.join(".tmp");
    if let Err(e) = fs::create_dir_all(&tmp) {
        return Ok(err_json("IO_ERROR", &format!("无法创建转写临时目录：{}", e), "检查数据目录写入权限。"));
    }
    let stem = safe_file_stem(&stem_of(&input));
    let prefix = tmp.join(format!("{}-{}", std::process::id(), stem));
    let txt_tmp = tmp.join(format!("{}-{}.txt", std::process::id(), stem));
    let _ = fs::remove_file(&txt_tmp);
    let started = std::time::Instant::now();
    let mut c = Command::new(&bin);
    c.arg("-m").arg(&model)
        .arg("-f").arg(&input)
        .arg("-l").arg(&language)
        .arg("-t").arg("2")
        .arg("-otxt")
        .arg("-of").arg(&prefix)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    hidden(&mut c);
    let out = match c.output() {
        Ok(o) => o,
        Err(e) => {
            let _ = fs::remove_file(&txt_tmp);
            return Ok(err_json("TRANSCRIBE_FAILED", &format!("无法启动 whisper：{}", e), "确认 BOUNDLSS_WHISPER_BIN 或 PATH 中的 whisper-cli 可执行。"));
        }
    };
    if !out.status.success() {
        let _ = fs::remove_dir_all(&tmp);
        let detail = format!("{} {}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        return Ok(err_json(
            "TRANSCRIBE_FAILED",
            &format!("whisper 转写失败（退出码 {}）：{}", out.status.code().unwrap_or(-1), clip_chars(detail.trim(), 500)),
            "确认音频未损坏且模型是 whisper.cpp 的 ggml 格式；非 wav 格式需要 whisper-cli 带 ffmpeg 支持，可先转为 16kHz wav 再试。",
        ));
    }
    let text = fs::read_to_string(&txt_tmp)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| String::from_utf8_lossy(&out.stdout).trim().to_string());
    let _ = fs::remove_file(&txt_tmp);
    let _ = fs::remove_dir_all(&tmp);
    let elapsed = started.elapsed().as_millis() as i64;
    let model_name = model.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let stamp = {
        let secs = (now_ms() / 1000 + 8 * 3600).max(0);
        let days = secs / 86400;
        let rem = secs % 86400;
        let (y, m, d) = civil_from_days(days);
        format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02} UTC+8", y, m, d, rem / 3600, (rem % 3600) / 60, rem % 60)
    };
    let md = format!(
        "# 语音转写：{}\n\n- 源文件：{}\n- 模型：{}\n- 语言：{}\n- 时间：{}\n- 耗时：{:.1} 秒\n\n## 转写正文\n\n{}\n",
        input.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| raw_path.clone()),
        input.to_string_lossy(),
        model_name,
        language,
        stamp,
        elapsed as f64 / 1000.0,
        if text.is_empty() { "（未识别到语音内容）" } else { text.as_str() }
    );
    let out_path = transcripts.join(format!("{}.md", stem));
    if let Err(e) = fs::write(&out_path, &md) {
        return Ok(err_json("IO_ERROR", &format!("转写完成但写入结果失败：{}", e), "检查数据目录写入权限。"));
    }
    let summary = if text.is_empty() { "转写完成，但未识别到语音内容。".to_string() } else { clip_chars(&text, 6000) };
    Ok(Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("action", Json::Str("transcribe".to_string())),
        ("text", Json::Str(summary)),
        ("chars", Json::Num(text.chars().count() as f64)),
        ("outputPath", Json::Str(out_path.to_string_lossy().to_string())),
        ("model", Json::Str(model.to_string_lossy().to_string())),
        ("modelName", Json::Str(model_name)),
        ("language", Json::Str(language)),
        ("elapsedMs", Json::Num(elapsed as f64)),
        ("offline", Json::Bool(true)),
    ]))
}

// ---------------------------------------------------------------------------
// daily_brief (Horizon-style local brief: deterministic merge, dedupe and quota)
// ---------------------------------------------------------------------------

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    (y + if m <= 2 { 1 } else { 0 }, m, d)
}

fn today_utc8() -> String {
    let days = (now_ms() / 1000 + 8 * 3600).div_euclid(86400);
    let (y, m, d) = civil_from_days(days);
    format!("{:04}-{:02}-{:02}", y, m, d)
}

fn valid_date_str(s: &str) -> bool {
    s.len() == 10
        && s.as_bytes().iter().enumerate().all(|(i, b)| if i == 4 || i == 7 { *b == b'-' } else { b.is_ascii_digit() })
}

pub fn tool_daily_brief(args: &Json) -> Result<Json, String> {
    let action = args.str_field("action").trim().to_ascii_lowercase();
    let action = if action.is_empty() { "status".to_string() } else { action };
    let brief_dir = data_root().join("daily-brief");
    if action == "status" {
        let mut files: Vec<String> = fs::read_dir(&brief_dir)
            .map(|rd| {
                rd.flatten()
                    .map(|e| e.file_name().to_string_lossy().to_string())
                    .filter(|n| n.ends_with(".md"))
                    .collect()
            })
            .unwrap_or_default();
        files.sort();
        let latest = files.last().cloned().unwrap_or_default();
        let latest_preview = if latest.is_empty() {
            String::new()
        } else {
            fs::read_to_string(brief_dir.join(&latest)).map(|s| clip_chars(&s, 4000)).unwrap_or_default()
        };
        return Ok(Json::obj(vec![
            ("ok", Json::Bool(true)),
            ("action", Json::Str("status".to_string())),
            ("date", Json::Str(today_utc8())),
            ("count", Json::Num(files.len() as f64)),
            ("latest", Json::Str(latest.clone())),
            ("latestPreview", Json::Str(latest_preview)),
            ("dir", Json::Str(brief_dir.to_string_lossy().to_string())),
            ("text", Json::Str(format!("daily-brief 目录共有 {} 份简报{}", files.len(), if latest.is_empty() { String::new() } else { format!("，最新：{}", latest) }))),
        ]));
    }
    if action != "save" {
        return Ok(err_json("BAD_INPUT", "daily_brief 仅支持 action=status / save", "status 查看已有简报；save 传入已打分的 items 数组。"));
    }
    let date_arg = args.str_field("date").trim().to_string();
    let date = if date_arg.is_empty() { today_utc8() } else if valid_date_str(&date_arg) { date_arg } else {
        return Ok(err_json("BAD_INPUT", "date 必须是 YYYY-MM-DD 格式", "省略 date 使用今天（UTC+8）。"));
    };
    let max_items = args.int_field("maxItems", 8).clamp(1, 30) as usize;
    let Some(items) = args.get("items").and_then(|v| v.as_array()) else {
        return Ok(err_json("BAD_INPUT", "daily_brief save 需要 items 数组", "先抓取真实来源并批量打分，再传 [{title,url,summary,score,source}]；不要编造未抓取的条目。"));
    };
    let seen_path = brief_dir.join("seen.json");
    let mut seen: Vec<(String, String)> = match fs::read_to_string(&seen_path).ok().and_then(|s| json::parse(&s).ok()) {
        Some(Json::Obj(pairs)) => pairs
            .into_iter()
            .filter_map(|(k, v)| if let Json::Str(d) = v { Some((k, d)) } else { None })
            .collect(),
        _ => Vec::new(),
    };
    let seen_date = |key: &str| seen.iter().find(|(k, _)| k == key).map(|(_, d)| d.clone());
    let mut skipped_duplicates = 0usize;
    let mut skipped_invalid = 0usize;
    struct Ranked {
        idx: usize,
        title: String,
        url: String,
        summary: String,
        source: String,
        score: f64,
        key: String,
    }
    let mut ranked: Vec<Ranked> = Vec::new();
    for (idx, it) in items.iter().enumerate().take(300) {
        let title = one_line(&it.str_field("title"), 200);
        if title.is_empty() {
            skipped_invalid += 1;
            continue;
        }
        let url = it.str_field("url").trim().to_string();
        if !url.is_empty() && !valid_http_url(&url) {
            skipped_invalid += 1;
            continue;
        }
        let key = if url.is_empty() {
            format!("title:{}", crate::eval::sha256_hex(title.to_lowercase().as_bytes()))
        } else {
            crate::eval::sha256_hex(url.trim_end_matches('/').to_ascii_lowercase().as_bytes())
        };
        if let Some(prev) = seen_date(&key) {
            if prev != date {
                skipped_duplicates += 1;
                continue;
            }
        }
        // 同一次提交里重复 URL 只保留最高分的一条
        if let Some(pos) = ranked.iter().position(|r| r.key == key) {
            let score = it.get("score").and_then(|v| if let Json::Num(n) = v { Some(*n) } else { None }).unwrap_or(0.0);
            if score > ranked[pos].score {
                ranked[pos].title = title;
                ranked[pos].url = url;
                ranked[pos].summary = one_line(&it.str_field("summary"), 800);
                ranked[pos].source = one_line(&it.str_field("source"), 80);
                ranked[pos].score = score;
            }
            continue;
        }
        ranked.push(Ranked {
            idx,
            title,
            url,
            summary: one_line(&it.str_field("summary"), 800),
            source: one_line(&it.str_field("source"), 80),
            score: it.get("score").and_then(|v| if let Json::Num(n) = v { Some(*n) } else { None }).unwrap_or(0.0),
            key,
        });
    }
    ranked.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal).then(a.idx.cmp(&b.idx)));
    let total_candidates = ranked.len();
    ranked.truncate(max_items);
    if ranked.is_empty() {
        return Ok(Json::obj(vec![
            ("ok", Json::Bool(true)),
            ("action", Json::Str("save".to_string())),
            ("date", Json::Str(date)),
            ("written", Json::Bool(false)),
            ("reason", Json::Str("no_new_items".to_string())),
            ("skippedDuplicates", Json::Num(skipped_duplicates as f64)),
            ("skippedInvalid", Json::Num(skipped_invalid as f64)),
            ("text", Json::Str("没有可写入的新条目（全部为空、无效或跨日重复）；未修改今日简报。".to_string())),
        ]));
    }
    if let Err(e) = fs::create_dir_all(&brief_dir) {
        return Ok(err_json("IO_ERROR", &format!("无法创建 daily-brief 目录：{}", e), "检查数据目录写入权限。"));
    }
    let stamp = {
        let secs = (now_ms() / 1000 + 8 * 3600).max(0);
        let rem = secs % 86400;
        format!("{:02}:{:02}", rem / 3600, (rem % 3600) / 60)
    };
    let mut md = format!("# 每日简报 {}\n\n> 生成于 {} (UTC+8)，共 {} 条；按分数从高到低截断，跨日 URL 自动去重。\n\n", date, stamp, ranked.len());
    let mut kept_titles: Vec<String> = Vec::new();
    for (i, r) in ranked.iter().enumerate() {
        md.push_str(&format!("## {}. {}\n\n", i + 1, r.title));
        let mut meta: Vec<String> = Vec::new();
        meta.push(format!("评分 {:.1}", r.score));
        if !r.source.is_empty() {
            meta.push(format!("来源 {}", r.source));
        }
        if !r.url.is_empty() {
            meta.push(format!("链接 {}", r.url));
        }
        md.push_str(&format!("{}\n\n", meta.join(" · ")));
        if !r.summary.is_empty() {
            md.push_str(&format!("{}\n\n", r.summary));
        }
        kept_titles.push(r.title.clone());
        seen.retain(|(k, _)| k != &r.key);
        seen.push((r.key.clone(), date.clone()));
    }
    let out_path = brief_dir.join(format!("{}.md", date));
    if let Err(e) = fs::write(&out_path, &md) {
        return Ok(err_json("IO_ERROR", &format!("写入每日简报失败：{}", e), "检查数据目录写入权限。"));
    }
    if seen.len() > 4000 {
        let drain = seen.len() - 4000;
        seen.drain(0..drain);
    }
    let seen_json = Json::Obj(seen.into_iter().map(|(k, v)| (k, Json::Str(v))).collect());
    let _ = fs::write(&seen_path, json::to_string(&seen_json));
    Ok(Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("action", Json::Str("save".to_string())),
        ("date", Json::Str(date.clone())),
        ("written", Json::Bool(true)),
        ("outputPath", Json::Str(out_path.to_string_lossy().to_string())),
        ("count", Json::Num(ranked.len() as f64)),
        ("candidates", Json::Num(total_candidates as f64)),
        ("maxItems", Json::Num(max_items as f64)),
        ("skippedDuplicates", Json::Num(skipped_duplicates as f64)),
        ("skippedInvalid", Json::Num(skipped_invalid as f64)),
        ("titles", Json::Arr(kept_titles.iter().map(|t| Json::Str(t.clone())).collect())),
        ("text", Json::Str(format!("已写入每日简报 {}：{} 条（候选 {} 条，跨日去重跳过 {} 条，无效跳过 {} 条）。\n{}", date, ranked.len(), total_candidates, skipped_duplicates, skipped_invalid, out_path.to_string_lossy()))),
    ]))
}

// Keep json import used even if future changes drop one use.
#[allow(dead_code)]
fn _json_parse_guard(s: &str) -> Option<Json> {
    json::parse(s).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hungarian_optimal() {
        let costs = vec![vec![4, 1, 3], vec![2, 0, 5], vec![3, 2, 2]];
        let (total, assign) = hungarian(&costs).unwrap();
        assert_eq!(total, 5);
        assert_eq!(assign, vec![1, 0, 2]);
        let (single, a1) = hungarian(&[vec![7]]).unwrap();
        assert_eq!(single, 7);
        assert_eq!(a1, vec![0]);
        assert!(hungarian(&[vec![1, 2], vec![3, 4], vec![5, 6]]).is_none());
    }

    #[test]
    fn voice_stats_basic() {
        let args = Json::obj(vec![
            ("text", Json::Str("综上所述，这个方案至关重要、不可或缺、全面提升、有效促进。值得注意的是，我们需要赋能团队。".to_string())),
        ]);
        let res = tool_writing_voice_stats(&args).unwrap();
        assert!(res.bool_field("ok"));
        let filler = match res.get("metrics").and_then(|m| m.get("fillerCount")) {
            Some(Json::Num(n)) => *n,
            _ => 0.0,
        };
        assert!(filler > 0.0);
        assert!(res.int_field("score", 0) < 100);
    }
}
