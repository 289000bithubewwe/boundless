//! Rust 原生多语言运行时与排障内核（`polyglot-runtime`）。
//!
//! 平台不只服务 Rust / JS 插件：它直接探测本机已安装的 Python、Java、C#/.NET、
//! C/C++、Node.js/TypeScript、Go、Ruby、PHP、Rust 等工具链，识别项目语言与构建系统，
//! 生成可执行的 install / build / run / test / lint 命令，并通过同一套受权限控制的
//! PowerShell 执行器运行命令；失败时对常见跨语言报错做规则化定位。
//!
//! 动作：
//!   * `detect`     探测本机运行时/编译器/包管理器及版本（只读）
//!   * `analyze`    分析项目目录：主语言、框架、入口、推荐命令、工具链缺口（只读）
//!   * `run`        运行显式 command，或按 task 自动选择项目推荐命令（需命令权限）
//!   * `troubleshoot` 分析项目 + 可选执行命令 + 对报错做跨语言分类与修复建议

use crate::json::Json;
use crate::server;
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const MAX_SCAN_ENTRIES: usize = 4200;
const MAX_SCAN_FILES: usize = 3200;
const MAX_SCAN_DEPTH: usize = 6;
const PROBE_TIMEOUT_MS: u64 = 4000;

fn jstr(s: impl Into<String>) -> Json {
    Json::Str(s.into())
}

fn jarr_str(items: &[String]) -> Json {
    Json::Arr(items.iter().map(|s| Json::Str(s.clone())).collect())
}

fn ok_obj(items: Vec<(&str, Json)>) -> Json {
    let mut out = vec![("ok", Json::Bool(true))];
    out.extend(items);
    Json::obj(out)
}

fn err_json(code: &str, message: &str) -> Json {
    Json::obj(vec![
        ("ok", Json::Bool(false)),
        ("code", jstr(code)),
        ("error", jstr(message)),
    ])
}

fn cap_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max).collect();
    out.push_str("\n…（输出已截断）");
    out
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

// ---------------------------------------------------------------------------
// 运行时探测
// ---------------------------------------------------------------------------

struct ProbeSpec {
    id: &'static str,
    name: &'static str,
    language: &'static str,
    role: &'static str,
    exes: &'static [&'static str],
    args: &'static [&'static str],
}

const PROBES: &[ProbeSpec] = &[
    ProbeSpec { id: "node", name: "Node.js", language: "javascript", role: "runtime", exes: &["node"], args: &["-v"] },
    ProbeSpec { id: "npm", name: "npm", language: "javascript", role: "package-manager", exes: &["npm"], args: &["-v"] },
    ProbeSpec { id: "pnpm", name: "pnpm", language: "javascript", role: "package-manager", exes: &["pnpm"], args: &["-v"] },
    ProbeSpec { id: "yarn", name: "Yarn", language: "javascript", role: "package-manager", exes: &["yarn"], args: &["-v"] },
    ProbeSpec { id: "bun", name: "Bun", language: "javascript", role: "runtime-package-manager", exes: &["bun"], args: &["--version"] },
    ProbeSpec { id: "python", name: "Python", language: "python", role: "runtime", exes: &["python", "python3"], args: &["--version"] },
    ProbeSpec { id: "pip", name: "pip", language: "python", role: "package-manager", exes: &["pip", "pip3"], args: &["--version"] },
    ProbeSpec { id: "java", name: "Java", language: "java", role: "runtime", exes: &["java"], args: &["-version"] },
    ProbeSpec { id: "javac", name: "javac", language: "java", role: "compiler", exes: &["javac"], args: &["-version"] },
    ProbeSpec { id: "mvn", name: "Maven", language: "java", role: "build-tool", exes: &["mvn"], args: &["-v"] },
    ProbeSpec { id: "gradle", name: "Gradle", language: "java", role: "build-tool", exes: &["gradle"], args: &["-v"] },
    ProbeSpec { id: "dotnet", name: ".NET SDK", language: "csharp", role: "runtime-sdk", exes: &["dotnet"], args: &["--version"] },
    ProbeSpec { id: "gcc", name: "GCC", language: "cpp", role: "compiler", exes: &["gcc"], args: &["--version"] },
    ProbeSpec { id: "g++", name: "G++", language: "cpp", role: "compiler", exes: &["g++"], args: &["--version"] },
    ProbeSpec { id: "clang", name: "Clang", language: "cpp", role: "compiler", exes: &["clang"], args: &["--version"] },
    ProbeSpec { id: "cl", name: "MSVC cl", language: "cpp", role: "compiler", exes: &["cl"], args: &[] },
    ProbeSpec { id: "msbuild", name: "MSBuild", language: "cpp", role: "build-tool", exes: &["msbuild"], args: &["-version"] },
    ProbeSpec { id: "cmake", name: "CMake", language: "cpp", role: "build-tool", exes: &["cmake"], args: &["--version"] },
    ProbeSpec { id: "make", name: "Make", language: "cpp", role: "build-tool", exes: &["make", "mingw32-make"], args: &["--version"] },
    ProbeSpec { id: "go", name: "Go", language: "go", role: "runtime", exes: &["go"], args: &["version"] },
    ProbeSpec { id: "ruby", name: "Ruby", language: "ruby", role: "runtime", exes: &["ruby"], args: &["-v"] },
    ProbeSpec { id: "bundle", name: "Bundler", language: "ruby", role: "package-manager", exes: &["bundle", "bundler"], args: &["-v"] },
    ProbeSpec { id: "php", name: "PHP", language: "php", role: "runtime", exes: &["php"], args: &["-v"] },
    ProbeSpec { id: "composer", name: "Composer", language: "php", role: "package-manager", exes: &["composer"], args: &["--version"] },
    ProbeSpec { id: "rustc", name: "rustc", language: "rust", role: "compiler", exes: &["rustc"], args: &["-V"] },
    ProbeSpec { id: "cargo", name: "Cargo", language: "rust", role: "build-tool", exes: &["cargo"], args: &["-V"] },
];

#[derive(Clone)]
struct RuntimeInfo {
    id: String,
    name: String,
    language: String,
    role: String,
    cmd: String,
    path: String,
    version: String,
    available: bool,
}

fn path_extensions() -> Vec<String> {
    let raw = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string());
    let mut out: Vec<String> = raw
        .split(';')
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    if out.is_empty() {
        out = vec![".exe".to_string(), ".cmd".to_string(), ".bat".to_string()];
    }
    out
}

fn file_exists(path: &Path) -> bool {
    fs::metadata(path).map(|m| m.is_file()).unwrap_or(false)
}

/// 一次性索引 PATH 中所有可执行文件名（小写 → 完整路径）。
/// 以前逐个探针逐目录逐 PATHEXT 做 metadata 检查，在 PATH 很长的 Windows 上会做数千次磁盘查询，
/// 一次 analyze/detect 要 8-10 秒；改为每个 PATH 目录只 read_dir 一次后整体降到毫秒级，
/// 版本子进程再按探针并行执行。
fn build_exec_index() -> HashMap<String, String> {
    let mut map: HashMap<String, String> = HashMap::new();
    let Some(path_var) = std::env::var_os("PATH") else {
        return map;
    };
    for dir in std::env::split_paths(&path_var) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        for ent in rd.flatten() {
            let name = ent.file_name();
            let key = name.to_string_lossy().to_ascii_lowercase();
            if key.is_empty() || map.contains_key(&key) {
                continue;
            }
            if let Ok(meta) = ent.metadata() {
                if meta.is_file() {
                    map.insert(key, ent.path().to_string_lossy().to_string());
                }
            }
        }
    }
    map
}

fn find_in_index(index: &HashMap<String, String>, name: &str) -> Option<String> {
    if name.contains('\\') || name.contains('/') {
        let p = Path::new(name);
        if file_exists(p) {
            return Some(p.to_string_lossy().to_string());
        }
        if cfg!(windows) && p.extension().is_none() {
            for ext in path_extensions() {
                let cand = PathBuf::from(format!("{}{}", name, ext));
                if file_exists(&cand) {
                    return Some(cand.to_string_lossy().to_string());
                }
            }
        }
        return None;
    }
    let low = name.to_ascii_lowercase();
    if let Some(hit) = index.get(&low) {
        return Some(hit.clone());
    }
    if cfg!(windows) && Path::new(name).extension().is_none() {
        for ext in path_extensions() {
            if let Some(hit) = index.get(&format!("{}{}", low, ext)) {
                return Some(hit.clone());
            }
        }
    }
    None
}

fn read_pipe<R: Read>(pipe: Option<R>) -> String {
    let mut text = String::new();
    if let Some(mut p) = pipe {
        let mut buf = [0u8; 4096];
        loop {
            match p.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => text.push_str(&String::from_utf8_lossy(&buf[..n])),
            }
        }
    }
    text
}

fn is_batch_file(exe: &str) -> bool {
    let low = exe.to_ascii_lowercase();
    low.ends_with(".cmd") || low.ends_with(".bat")
}

/// 以有限超时运行版本探测命令，返回首行非空输出。超时或无法启动返回 None。
fn probe_version(exe: &str, args: &[&str]) -> Option<String> {
    let mut cmd = if is_batch_file(exe) {
        let mut c = Command::new("cmd");
        if cfg!(windows) {
            let mut line = format!("\"{}\"", exe);
            for a in args {
                line.push(' ');
                line.push_str(a);
            }
            c.args(["/D", "/S", "/C"]);
            c.raw_arg(format!("\"{}\"", line));
        } else {
            c.arg("/C").arg(exe).args(args);
        }
        c
    } else {
        let mut c = Command::new(exe);
        c.args(args);
        c
    };
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let mut child = cmd.spawn().ok()?;
    let out_pipe = child.stdout.take();
    let err_pipe = child.stderr.take();
    let t_out = thread::spawn(move || read_pipe(out_pipe));
    let t_err = thread::spawn(move || read_pipe(err_pipe));
    let start = Instant::now();
    let mut finished = false;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                finished = true;
                break;
            }
            Ok(None) => {
                if start.elapsed() >= Duration::from_millis(PROBE_TIMEOUT_MS) {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                thread::sleep(Duration::from_millis(25));
            }
            Err(_) => break,
        }
    }
    let out = t_out.join().unwrap_or_default();
    let err = t_err.join().unwrap_or_default();
    if !finished {
        return None;
    }
    let combined = format!("{}\n{}", out, err);
    let line = combined.lines().map(|l| l.trim()).find(|l| !l.is_empty())?;
    Some(flatten_line(line, 140))
}

fn base_cmd(exe: &str) -> String {
    let stem = Path::new(exe)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| exe.to_string());
    let low = stem.to_ascii_lowercase();
    if low == "mingw32-make" {
        "make".to_string()
    } else if low == "bundler" {
        "bundle".to_string()
    } else {
        low
    }
}

fn probe_one_runtime(spec: &'static ProbeSpec, index: &HashMap<String, String>, probe_versions: bool) -> RuntimeInfo {
    let mut found: Option<(String, String)> = None; // (path, cmd)
    for exe_name in spec.exes {
        if let Some(p) = find_in_index(index, exe_name) {
            found = Some((p, base_cmd(exe_name)));
            break;
        }
    }
    // Windows 的 py 启动器：没有 python 命令时回退到 `py -3 --version`。
    if found.is_none() && spec.id == "python" {
        if let Some(p) = find_in_index(index, "py") {
            let cmd = "py -3".to_string();
            let ver = if probe_versions {
                probe_version(&p, &["-3", "--version"])
            } else {
                Some(String::new())
            };
            let available = if probe_versions { ver.is_some() } else { true };
            return RuntimeInfo {
                id: spec.id.to_string(),
                name: spec.name.to_string(),
                language: spec.language.to_string(),
                role: spec.role.to_string(),
                cmd,
                path: p,
                version: ver.unwrap_or_default(),
                available,
            };
        }
    }
    let Some((path, cmd)) = found else {
        return RuntimeInfo {
            id: spec.id.to_string(),
            name: spec.name.to_string(),
            language: spec.language.to_string(),
            role: spec.role.to_string(),
            cmd: spec.exes.first().copied().unwrap_or(spec.id).to_string(),
            path: String::new(),
            version: String::new(),
            available: false,
        };
    };
    let (version, available) = if probe_versions {
        match probe_version(&path, spec.args) {
            Some(v) => (v, true),
            None => (String::new(), false),
        }
    } else {
        (String::new(), true)
    };
    RuntimeInfo {
        id: spec.id.to_string(),
        name: spec.name.to_string(),
        language: spec.language.to_string(),
        role: spec.role.to_string(),
        cmd,
        path,
        version,
        available,
    }
}

fn detect_runtimes(probe_versions: bool) -> Vec<RuntimeInfo> {
    let index = Arc::new(build_exec_index());
    let mut handles: Vec<thread::JoinHandle<RuntimeInfo>> = Vec::new();
    for spec in PROBES {
        let index = Arc::clone(&index);
        handles.push(thread::spawn(move || probe_one_runtime(spec, &index, probe_versions)));
    }
    let mut out: Vec<RuntimeInfo> = Vec::with_capacity(PROBES.len());
    for (i, h) in handles.into_iter().enumerate() {
        match h.join() {
            Ok(rt) => out.push(rt),
            Err(_) => {
                let spec = &PROBES[i];
                out.push(RuntimeInfo {
                    id: spec.id.to_string(),
                    name: spec.name.to_string(),
                    language: spec.language.to_string(),
                    role: spec.role.to_string(),
                    cmd: spec.exes.first().copied().unwrap_or(spec.id).to_string(),
                    path: String::new(),
                    version: String::new(),
                    available: false,
                });
            }
        }
    }
    out
}

fn runtime_available(rts: &[RuntimeInfo], id: &str) -> bool {
    rts.iter().any(|r| r.id == id && r.available)
}

fn runtime_cmd(rts: &[RuntimeInfo], id: &str) -> Option<String> {
    rts.iter().find(|r| r.id == id && r.available).map(|r| r.cmd.clone())
}

fn tool_satisfied(rts: &[RuntimeInfo], tool: &str) -> bool {
    if tool == "c-compiler" {
        return ["gcc", "g++", "clang", "cl"].iter().any(|id| runtime_available(rts, id));
    }
    runtime_available(rts, tool)
}

fn tool_display(tool: &str) -> &'static str {
    match tool {
        "python" => "Python 运行时（python / py）",
        "node" => "Node.js 运行时（node）",
        "npm" => "npm",
        "pnpm" => "pnpm",
        "yarn" => "Yarn",
        "bun" => "Bun",
        "java" => "Java 运行时（java）",
        "javac" => "Java 编译器（javac）",
        "mvn" => "Maven（mvn）",
        "gradle" => "Gradle（gradle）",
        "dotnet" => ".NET SDK（dotnet）",
        "go" => "Go（go）",
        "ruby" => "Ruby（ruby）",
        "bundle" => "Bundler（bundle）",
        "php" => "PHP（php）",
        "composer" => "Composer（composer）",
        "rustc" => "rustc",
        "cargo" => "Cargo（cargo）",
        "cmake" => "CMake（cmake）",
        "make" => "Make（make / mingw32-make）",
        "msbuild" => "MSBuild（msbuild）",
        "c-compiler" => "C/C++ 编译器（gcc / g++ / clang / cl）",
        _ => "所需工具链",
    }
}

fn tool_install_hint(tool: &str) -> &'static str {
    match tool {
        "python" => "安装 Python 3 并加入 PATH（Windows 可勾选 py 启动器）",
        "node" => "安装 Node.js LTS 并加入 PATH",
        "npm" => "随 Node.js 安装 npm，或启用 pnpm / yarn / bun",
        "pnpm" => "执行 npm install -g pnpm，或删除 pnpm-lock.yaml 改用 npm",
        "yarn" => "执行 npm install -g yarn，或删除 yarn.lock 改用 npm",
        "bun" => "安装 Bun 并加入 PATH，或删除 bun 锁文件改用 npm",
        "java" => "安装 JDK 17/21 并配置 JAVA_HOME 与 PATH",
        "javac" => "安装完整 JDK（不是仅 JRE）并配置 JAVA_HOME",
        "mvn" => "安装 Maven 并加入 PATH，或使用项目内 mvnw.cmd",
        "gradle" => "安装 Gradle 并加入 PATH，或使用项目内 gradlew.bat",
        "dotnet" => "安装 .NET SDK 并确认 dotnet --info 可用",
        "go" => "安装 Go 工具链并加入 PATH",
        "ruby" => "安装 Ruby 并加入 PATH",
        "bundle" => "执行 gem install bundler，或检查 Ruby 安装",
        "php" => "安装 PHP 并启用项目所需扩展，加入 PATH",
        "composer" => "安装 Composer 并加入 PATH",
        "rustc" => "使用 rustup 安装 Rust 工具链",
        "cargo" => "使用 rustup 安装 Rust 工具链（含 Cargo）",
        "cmake" => "安装 CMake 并加入 PATH",
        "make" => "安装 make / MinGW-w64 或改用 CMake / MSBuild",
        "msbuild" => "安装 Visual Studio Build Tools 并在开发者命令行使用 MSBuild",
        "c-compiler" => "安装 MinGW-w64（gcc/g++）、LLVM clang 或 Visual Studio Build Tools",
        _ => "安装该工具链并加入 PATH",
    }
}

fn runtime_json(rt: &RuntimeInfo) -> Json {
    Json::obj(vec![
        ("id", jstr(&rt.id)),
        ("name", jstr(&rt.name)),
        ("language", jstr(&rt.language)),
        ("role", jstr(&rt.role)),
        ("available", Json::Bool(rt.available)),
        ("cmd", jstr(&rt.cmd)),
        ("version", jstr(&rt.version)),
        ("path", jstr(&rt.path)),
    ])
}

fn language_display(id: &str) -> &'static str {
    match id {
        "python" => "Python",
        "javascript" => "JavaScript / TypeScript",
        "java" => "Java",
        "kotlin" => "Kotlin / JVM",
        "csharp" => "C# / .NET",
        "cpp" => "C / C++",
        "go" => "Go",
        "ruby" => "Ruby",
        "php" => "PHP",
        "rust" => "Rust",
        _ => "其他",
    }
}

fn detect_json(rts: &[RuntimeInfo]) -> Json {
    let available_count = rts.iter().filter(|r| r.available).count();
    let lang_ids = [
        "python", "javascript", "java", "kotlin", "csharp", "cpp", "go", "ruby", "php", "rust",
    ];
    let mut langs: Vec<Json> = Vec::new();
    let mut lines: Vec<String> = Vec::new();
    lines.push(format!(
        "本机多语言运行时探测：共检查 {} 项，{} 项可用。",
        rts.len(),
        available_count
    ));
    for lid in lang_ids {
        let mut tools: Vec<String> = Vec::new();
        let mut any_available = false;
        if lid == "kotlin" {
            let j = runtime_available(rts, "java");
            let g = runtime_available(rts, "gradle") || runtime_available(rts, "mvn");
            any_available = j && g;
            if runtime_available(rts, "java") {
                tools.push("java".to_string());
            }
            if runtime_available(rts, "gradle") {
                tools.push("gradle".to_string());
            }
            if runtime_available(rts, "mvn") {
                tools.push("mvn".to_string());
            }
        } else {
            for rt in rts {
                if rt.language == lid && rt.available {
                    any_available = true;
                    tools.push(rt.id.clone());
                }
            }
        }
        if any_available {
            langs.push(Json::obj(vec![
                ("id", jstr(lid)),
                ("name", jstr(language_display(lid))),
                ("available", Json::Bool(true)),
                ("tools", jarr_str(&tools)),
            ]));
        }
    }
    for lang in &langs {
        let name = lang.str_field("name");
        let tools = lang
            .get("tools")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| match x {
                        Json::Str(s) => Some(s.clone()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .unwrap_or_default();
        lines.push(format!("- {}：可用（{}）", name, tools));
    }
    let mut missing: Vec<String> = Vec::new();
    for rt in rts {
        if rt.available {
            lines.push(format!(
                "- {}（{} · {}）：{}{}",
                rt.name,
                language_display(&rt.language),
                rt.role,
                if rt.version.is_empty() { "已找到".to_string() } else { rt.version.clone() },
                if rt.path.is_empty() { String::new() } else { format!(" · {}", rt.path) }
            ));
        } else if !missing.contains(&rt.name) {
            missing.push(rt.name.clone());
        }
    }
    if !missing.is_empty() {
        lines.push(format!("未检测到：{}", missing.join("、")));
    }
    lines.push(
        "说明：detect 只读探测本机 PATH；缺失工具链请按提示安装并重新打开终端/应用后复测。"
            .to_string(),
    );
    let runtimes: Vec<Json> = rts.iter().map(runtime_json).collect();
    ok_obj(vec![
        ("action", jstr("detect")),
        ("total", Json::Num(rts.len() as f64)),
        ("availableCount", Json::Num(available_count as f64)),
        ("languages", Json::Arr(langs)),
        ("runtimes", Json::Arr(runtimes)),
        ("text", jstr(lines.join("\n"))),
    ])
}

// ---------------------------------------------------------------------------
// 项目扫描
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct FileEntry {
    rel: String,
    lower: String,
}

struct ProjectScan {
    root: String,
    files: Vec<FileEntry>,
    dirs: BTreeSet<String>,
    ext_counts: BTreeMap<String, usize>,
    truncated: bool,
}

fn skip_dir(name_lower: &str) -> bool {
    matches!(
        name_lower,
        ".git"
            | ".svn"
            | ".hg"
            | "node_modules"
            | "target"
            | "dist"
            | "build"
            | "out"
            | "bin"
            | "obj"
            | "vendor"
            | "__pycache__"
            | ".venv"
            | "venv"
            | "env"
            | ".tox"
            | ".next"
            | ".nuxt"
            | ".svelte-kit"
            | ".gradle"
            | ".idea"
            | ".vs"
            | ".vscode"
            | "coverage"
            | ".pytest_cache"
            | ".mypy_cache"
            | ".ruff_cache"
            | ".cache"
            | "tmp"
            | "temp"
            | "logs"
    ) || name_lower.starts_with('.')
}

fn ext_language(ext: &str) -> Option<&'static str> {
    match ext {
        "js" | "mjs" | "cjs" | "jsx" => Some("javascript"),
        "ts" | "tsx" | "mts" | "cts" => Some("typescript"),
        "py" | "pyw" => Some("python"),
        "java" => Some("java"),
        "kt" | "kts" => Some("kotlin"),
        "cs" | "fs" | "vb" => Some("csharp"),
        "c" | "h" => Some("c"),
        "cpp" | "cc" | "cxx" | "hpp" | "hh" | "hxx" => Some("cpp"),
        "go" => Some("go"),
        "rb" | "erb" => Some("ruby"),
        "php" | "phtml" => Some("php"),
        "rs" => Some("rust"),
        _ => None,
    }
}

fn scan_project(cwd: &str) -> ProjectScan {
    let root_path = PathBuf::from(cwd);
    let mut scan = ProjectScan {
        root: cwd.to_string(),
        files: Vec::new(),
        dirs: BTreeSet::new(),
        ext_counts: BTreeMap::new(),
        truncated: false,
    };
    let mut queue: VecDeque<(PathBuf, String, usize)> = VecDeque::new();
    queue.push_back((root_path, String::new(), 0));
    let mut entries = 0usize;
    while let Some((dir, rel_dir, depth)) = queue.pop_front() {
        if entries >= MAX_SCAN_ENTRIES {
            scan.truncated = true;
            break;
        }
        let rd = match fs::read_dir(&dir) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let mut children: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
        children.sort_by(|a, b| {
            a.file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_ascii_lowercase()
                .cmp(&b.file_name().unwrap_or_default().to_string_lossy().to_ascii_lowercase())
        });
        for path in children {
            if entries >= MAX_SCAN_ENTRIES {
                scan.truncated = true;
                break;
            }
            entries += 1;
            let name_os = path.file_name().unwrap_or_default().to_string_lossy().to_string();
            let name_lower = name_os.to_ascii_lowercase();
            if name_lower.is_empty() {
                continue;
            }
            let meta = match fs::symlink_metadata(&path) {
                Ok(m) => m,
                Err(_) => continue,
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            let rel = if rel_dir.is_empty() { name_os.clone() } else { format!("{}/{}", rel_dir, name_os) };
            let lower = rel.to_ascii_lowercase();
            if meta.is_dir() {
                if skip_dir(&name_lower) || depth + 1 > MAX_SCAN_DEPTH {
                    continue;
                }
                scan.dirs.insert(lower.clone());
                queue.push_back((path, rel, depth + 1));
            } else if meta.is_file() {
                if scan.files.len() >= MAX_SCAN_FILES {
                    scan.truncated = true;
                    continue;
                }
                if let Some(ext) = path.extension().and_then(|s| s.to_str()) {
                    let ext_low = ext.to_ascii_lowercase();
                    if let Some(lang) = ext_language(&ext_low) {
                        *scan.ext_counts.entry(lang.to_string()).or_insert(0) += 1;
                    }
                }
                scan.files.push(FileEntry { rel: rel.clone(), lower });
            }
        }
        if scan.truncated && scan.files.len() >= MAX_SCAN_FILES {
            // Keep scanning root-level marker files even if deep tree was huge: they are
            // collected before children subdirectories because of sorted BFS order.
            if depth >= 1 {
                break;
            }
        }
    }
    scan
}

impl ProjectScan {
    fn count_lang(&self, lang: &str) -> usize {
        *self.ext_counts.get(lang).unwrap_or(&0)
    }

    fn root_has(&self, name: &str) -> bool {
        self.files.iter().any(|f| f.lower == name)
    }

    fn any_has(&self, name: &str) -> bool {
        self.files.iter().any(|f| f.lower == name || f.lower.ends_with(&format!("/{}", name)))
    }

    fn first_rel(&self, name: &str) -> Option<String> {
        self.files
            .iter()
            .find(|f| f.lower == name)
            .or_else(|| self.files.iter().find(|f| f.lower.ends_with(&format!("/{}", name))))
            .map(|f| f.rel.clone())
    }

    fn first_by_ext(&self, ext: &str) -> Option<String> {
        let suffix = format!(".{}", ext.to_ascii_lowercase());
        self.files
            .iter()
            .filter(|f| f.lower.ends_with(&suffix))
            .min_by_key(|f| f.lower.matches('/').count())
            .map(|f| f.rel.clone())
    }

    fn find_entry_candidates(&self, candidates: &[&str]) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for c in candidates {
            let low = c.to_ascii_lowercase();
            if let Some(f) = self.files.iter().find(|f| f.lower == low) {
                if !out.contains(&f.rel) {
                    out.push(f.rel.clone());
                }
            }
        }
        out
    }

    fn files_ending(&self, suffix: &str, max: usize) -> Vec<String> {
        let low_suffix = suffix.to_ascii_lowercase();
        let mut out: Vec<String> = Vec::new();
        for f in &self.files {
            if f.lower.ends_with(&low_suffix) {
                out.push(f.rel.clone());
                if out.len() >= max {
                    break;
                }
            }
        }
        out
    }

    fn has_dir_prefix(&self, prefix: &str) -> bool {
        let p = prefix.to_ascii_lowercase();
        self.dirs.iter().any(|d| d == &p || d.starts_with(&format!("{}/", p)))
    }

    fn read_text(&self, rel: &str, max_bytes: usize) -> String {
        let rel_clean = rel.replace('\\', "/");
        let rel_low = rel_clean.to_ascii_lowercase();
        let entry = self
            .files
            .iter()
            .find(|f| f.lower == rel_low)
            .or_else(|| self.files.iter().find(|f| f.lower.ends_with(&format!("/{}", rel_low))));
        let Some(e) = entry else {
            return String::new();
        };
        let path = Path::new(&self.root).join(e.rel.replace('/', std::path::MAIN_SEPARATOR_STR));
        let data = match fs::read(&path) {
            Ok(v) => v,
            Err(_) => return String::new(),
        };
        let take = data.len().min(max_bytes);
        String::from_utf8_lossy(&data[..take]).to_string()
    }

    fn read_name(&self, name: &str, max_bytes: usize) -> String {
        let Some(rel) = self.first_rel(&name.to_ascii_lowercase()) else {
            return String::new();
        };
        self.read_text(&rel, max_bytes)
    }
}

// ---------------------------------------------------------------------------
// 语言计划
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct LangPlan {
    language: String,
    label: String,
    score: i64,
    source_files: usize,
    markers: Vec<String>,
    entrypoints: Vec<String>,
    commands: Vec<(String, String)>,
    frameworks: Vec<String>,
    notes: Vec<String>,
    required_tools: Vec<String>,
}

fn cmd_set(install: &str, build: &str, run: &str, test: &str, lint: &str) -> Vec<(String, String)> {
    vec![
        ("install".to_string(), install.to_string()),
        ("build".to_string(), build.to_string()),
        ("run".to_string(), run.to_string()),
        ("test".to_string(), test.to_string()),
        ("lint".to_string(), lint.to_string()),
    ]
}

fn commands_json(cmds: &[(String, String)]) -> Json {
    Json::Obj(cmds.iter().map(|(k, v)| (k.clone(), jstr(v))).collect())
}

fn commands_text(cmds: &[(String, String)]) -> Vec<String> {
    cmds.iter()
        .filter(|(_, v)| !v.trim().is_empty())
        .map(|(k, v)| format!("{}: {}", k, v))
        .collect()
}

fn push_unique(list: &mut Vec<String>, value: &str) {
    let v = value.trim();
    if !v.is_empty() && !list.iter().any(|x| x == v) {
        list.push(v.to_string());
    }
}

fn push_marker(markers: &mut Vec<String>, name: &str) {
    push_unique(markers, name);
}

fn dep_keys(pkg: &Json, key: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(Json::Obj(items)) = pkg.get(key) {
        for (k, _) in items {
            out.push(k.to_ascii_lowercase());
        }
    }
    out
}

fn framework_from_deps(deps: &[String], mapping: &[(&str, &str)]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for (needle, label) in mapping {
        if deps.iter().any(|d| d == needle || d.starts_with(&format!("{}/", needle))) {
            push_unique(&mut out, label);
        }
    }
    out
}

fn plan_javascript(scan: &ProjectScan, _rts: &[RuntimeInfo]) -> Option<LangPlan> {
    let js_count = scan.count_lang("javascript");
    let ts_count = scan.count_lang("typescript");
    let source_files = js_count + ts_count;
    let has_pkg = scan.root_has("package.json");
    let has_tsconfig = scan.root_has("tsconfig.json");
    let has_markers = has_pkg || has_tsconfig || scan.root_has("package-lock.json") || scan.root_has("pnpm-lock.yaml") || scan.root_has("yarn.lock");
    if source_files == 0 && !has_markers {
        return None;
    }
    let pkg_text = if has_pkg { scan.read_name("package.json", 262_144) } else { String::new() };
    let pkg = crate::json::parse(&pkg_text).unwrap_or(Json::Null);
    let mut scripts: BTreeMap<String, String> = BTreeMap::new();
    if let Some(Json::Obj(items)) = pkg.get("scripts") {
        for (k, v) in items {
            if let Json::Str(s) = v {
                scripts.insert(k.to_ascii_lowercase(), s.clone());
            }
        }
    }
    let mut deps = dep_keys(&pkg, "dependencies");
    deps.extend(dep_keys(&pkg, "devDependencies"));
    deps.extend(dep_keys(&pkg, "peerDependencies"));
    deps.extend(dep_keys(&pkg, "optionalDependencies"));
    let mut frameworks = framework_from_deps(
        &deps,
        &[
            ("next", "Next.js"),
            ("react", "React"),
            ("vue", "Vue"),
            ("nuxt", "Nuxt"),
            ("svelte", "Svelte"),
            ("@angular/core", "Angular"),
            ("express", "Express"),
            ("fastify", "Fastify"),
            ("koa", "Koa"),
            ("@nestjs/core", "NestJS"),
            ("electron", "Electron"),
            ("vite", "Vite"),
            ("webpack", "Webpack"),
            ("vitest", "Vitest"),
            ("jest", "Jest"),
            ("typescript", "TypeScript"),
            ("tsx", "tsx"),
        ],
    );
    let pm_field = pkg.str_field("packageManager").to_ascii_lowercase();
    let pm = if scan.root_has("pnpm-lock.yaml") || pm_field.starts_with("pnpm") {
        "pnpm"
    } else if scan.root_has("yarn.lock") || pm_field.starts_with("yarn") {
        "yarn"
    } else if scan.root_has("bun.lockb") || scan.root_has("bun.lock") || pm_field.starts_with("bun") {
        "bun"
    } else {
        "npm"
    };
    let pm_run = |script: &str| -> String {
        match pm {
            "pnpm" => format!("pnpm {}", script),
            "yarn" => format!("yarn {}", script),
            "bun" => format!("bun run {}", script),
            _ => {
                if script == "test" || script == "start" {
                    format!("npm {}", script)
                } else {
                    format!("npm run {}", script)
                }
            }
        }
    };
    let install = format!("{} install", pm);
    let build = if scripts.contains_key("build") {
        pm_run("build")
    } else if has_tsconfig {
        "npx tsc --noEmit".to_string()
    } else {
        String::new()
    };
    let mut entrypoints = Vec::new();
    let main_field = pkg.str_field("main");
    if !main_field.is_empty() {
        push_unique(&mut entrypoints, &main_field);
    }
    for ep in scan.find_entry_candidates(&[
        "src/index.ts",
        "src/index.tsx",
        "src/index.js",
        "src/main.ts",
        "src/main.tsx",
        "src/main.js",
        "src/app.ts",
        "src/app.js",
        "index.ts",
        "index.tsx",
        "index.js",
        "main.ts",
        "main.js",
        "app.js",
        "server.js",
    ]) {
        push_unique(&mut entrypoints, &ep);
        if entrypoints.len() >= 5 {
            break;
        }
    }
    let run = if scripts.contains_key("dev") {
        pm_run("dev")
    } else if scripts.contains_key("start") {
        pm_run("start")
    } else if let Some(ep) = entrypoints.first() {
        let low = ep.to_ascii_lowercase();
        if low.ends_with(".ts") || low.ends_with(".tsx") || low.ends_with(".mts") {
            format!("npx tsx {}", ep)
        } else {
            format!("node {}", ep)
        }
    } else {
        String::new()
    };
    let test = if scripts.contains_key("test") {
        pm_run("test")
    } else if deps.iter().any(|d| d == "vitest") {
        "npx vitest run".to_string()
    } else if deps.iter().any(|d| d == "jest") {
        "npx jest".to_string()
    } else {
        String::new()
    };
    let lint = if scripts.contains_key("lint") {
        pm_run("lint")
    } else if deps.iter().any(|d| d == "eslint") {
        "npx eslint .".to_string()
    } else {
        String::new()
    };
    let mut markers = Vec::new();
    for m in ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock", "tsconfig.json", "vite.config.ts", "vite.config.js", "next.config.js", "next.config.mjs"] {
        if scan.root_has(m) {
            push_marker(&mut markers, m);
        }
    }
    let mut notes = Vec::new();
    if has_tsconfig && !scripts.contains_key("build") {
        notes.push("未在 package.json 找到 build 脚本，已给出 TypeScript 类型检查命令（npx tsc --noEmit）。".to_string());
    }
    if run.starts_with("npx tsx") {
        notes.push("TypeScript 入口建议使用 tsx；若未安装请先执行 npm install -D tsx，或改用项目已有 dev/start 脚本。".to_string());
    }
    notes.push(format!(
        "包管理器：{}（依据锁文件/packageManager 字段；若缺失请先安装 {}）。",
        pm,
        tool_display(pm)
    ));
    let mut required = vec!["node".to_string(), pm.to_string()];
    if pm == "bun" {
        push_unique(&mut required, "bun");
    }
    let mut frameworks_final = frameworks.clone();
    if ts_count > 0 || has_tsconfig {
        push_unique(&mut frameworks_final, "TypeScript");
    }
    frameworks = frameworks_final;
    markers.dedup();
    let score = source_files as i64 + if has_pkg { 16 } else { 0 } + if has_tsconfig { 6 } else { 0 };
    Some(LangPlan {
        language: "javascript".to_string(),
        label: "JavaScript / TypeScript".to_string(),
        score,
        source_files,
        markers,
        entrypoints,
        commands: cmd_set(&install, &build, &run, &test, &lint),
        frameworks,
        notes,
        required_tools: required,
    })
}

fn plan_python(scan: &ProjectScan, rts: &[RuntimeInfo]) -> Option<LangPlan> {
    let source_files = scan.count_lang("python");
    let markers_present = scan.root_has("pyproject.toml")
        || scan.root_has("requirements.txt")
        || scan.root_has("setup.py")
        || scan.root_has("setup.cfg")
        || scan.root_has("pipfile")
        || scan.root_has("manage.py");
    if source_files == 0 && !markers_present {
        return None;
    }
    let py = runtime_cmd(rts, "python").unwrap_or_else(|| "python".to_string());
    let req_text = if scan.root_has("requirements.txt") {
        scan.read_name("requirements.txt", 200_000)
    } else {
        String::new()
    };
    let pyproject = if scan.root_has("pyproject.toml") {
        scan.read_name("pyproject.toml", 200_000)
    } else {
        String::new()
    };
    let pipfile = if scan.root_has("pipfile") { scan.read_name("pipfile", 120_000) } else { String::new() };
    let dep_low = format!("{}\n{}\n{}", req_text, pyproject, pipfile).to_ascii_lowercase();
    let mut frameworks = Vec::new();
    for (needle, label) in [
        ("django", "Django"),
        ("flask", "Flask"),
        ("fastapi", "FastAPI"),
        ("pytest", "pytest"),
        ("pandas", "pandas"),
        ("numpy", "NumPy"),
        ("torch", "PyTorch"),
        ("streamlit", "Streamlit"),
        ("sqlalchemy", "SQLAlchemy"),
        ("aiohttp", "aiohttp"),
        ("tornado", "Tornado"),
        ("celery", "Celery"),
        ("pydantic", "Pydantic"),
    ] {
        if dep_low.contains(needle) {
            push_unique(&mut frameworks, label);
        }
    }
    let mut entrypoints = scan.find_entry_candidates(&[
        "manage.py",
        "main.py",
        "app.py",
        "run.py",
        "server.py",
        "src/main.py",
        "src/app.py",
    ]);
    if entrypoints.is_empty() {
        if let Some(rel) = scan.first_by_ext("py") {
            entrypoints.push(rel);
        }
    }
    let mut markers = Vec::new();
    for m in ["pyproject.toml", "requirements.txt", "setup.py", "setup.cfg", "pipfile", "poetry.lock", "uv.lock", "manage.py", "pytest.ini"] {
        if scan.root_has(m) {
            push_marker(&mut markers, m);
        }
    }
    let install = if scan.root_has("requirements.txt") {
        format!("{} -m pip install -r requirements.txt", py)
    } else if scan.root_has("pipfile") {
        "pipenv install".to_string()
    } else if scan.root_has("pyproject.toml") {
        if pyproject.to_ascii_lowercase().contains("[tool.poetry]") {
            "poetry install".to_string()
        } else {
            format!("{} -m pip install -e .", py)
        }
    } else {
        String::new()
    };
    let build = if pyproject.to_ascii_lowercase().contains("[build-system]") {
        format!("{} -m build", py)
    } else {
        String::new()
    };
    let run = if scan.root_has("manage.py") {
        format!("{} manage.py runserver", py)
    } else if scan.root_has("main.py") {
        format!("{} main.py", py)
    } else if scan.root_has("app.py") {
        format!("{} app.py", py)
    } else if let Some(ep) = entrypoints.first() {
        format!("{} {}", py, ep)
    } else {
        String::new()
    };
    let has_tests = scan.has_dir_prefix("tests")
        || scan.has_dir_prefix("test")
        || scan.files.iter().any(|f| {
            let base = f.lower.rsplit('/').next().unwrap_or("");
            base.starts_with("test_") && base.ends_with(".py")
        });
    let test = if has_tests || dep_low.contains("pytest") || scan.root_has("pytest.ini") {
        format!("{} -m pytest", py)
    } else if source_files > 0 {
        format!("{} -m unittest discover", py)
    } else {
        String::new()
    };
    let lint = if dep_low.contains("ruff") || scan.root_has("ruff.toml") || scan.root_has(".ruff.toml") {
        format!("{} -m ruff check .", py)
    } else if dep_low.contains("flake8") {
        format!("{} -m flake8", py)
    } else {
        String::new()
    };
    let mut notes = Vec::new();
    if py == "python" && !runtime_available(rts, "python") {
        notes.push("未检测到 python / py 命令，建议先安装 Python 3 并加入 PATH。".to_string());
    }
    if scan.root_has("pyproject.toml") && pyproject.to_ascii_lowercase().contains("[tool.poetry]") {
        notes.push("项目声明了 Poetry；如未安装 poetry，可改用 pip 安装依赖。".to_string());
    }
    Some(LangPlan {
        language: "python".to_string(),
        label: "Python".to_string(),
        score: source_files as i64 + 16,
        source_files,
        markers,
        entrypoints,
        commands: cmd_set(&install, &build, &run, &test, &lint),
        frameworks,
        notes,
        required_tools: vec!["python".to_string()],
    })
}

fn gradle_command(scan: &ProjectScan) -> (String, bool) {
    if scan.root_has("gradlew.bat") {
        (".\\gradlew.bat".to_string(), true)
    } else if scan.root_has("gradlew") {
        ("./gradlew".to_string(), true)
    } else {
        ("gradle".to_string(), false)
    }
}

fn maven_command(scan: &ProjectScan) -> (String, bool) {
    if scan.root_has("mvnw.cmd") {
        (".\\mvnw.cmd".to_string(), true)
    } else if scan.root_has("mvnw") {
        ("./mvnw".to_string(), true)
    } else {
        ("mvn".to_string(), false)
    }
}

fn java_plan_common(
    scan: &ProjectScan,
    source_files: usize,
    language: &str,
    label: &str,
    source_prefix: &str,
) -> Option<LangPlan> {
    let has_pom = scan.root_has("pom.xml");
    let has_gradle_script = scan.root_has("build.gradle") || scan.root_has("build.gradle.kts");
    let has_gradle = has_gradle_script || scan.root_has("gradlew.bat") || scan.root_has("gradlew");
    if source_files == 0 && !has_pom && !has_gradle_script {
        return None;
    }
    let build_text = format!(
        "{}\n{}\n{}\n{}",
        scan.read_name("pom.xml", 200_000),
        scan.read_name("build.gradle", 200_000),
        scan.read_name("build.gradle.kts", 200_000),
        scan.read_name("settings.gradle", 100_000)
    )
    .to_ascii_lowercase();
    let use_maven = has_pom || (!has_gradle && scan.root_has("mvnw.cmd"));
    let mut frameworks = Vec::new();
    for (needle, label) in [
        ("spring-boot", "Spring Boot"),
        ("springframework", "Spring Framework"),
        ("quarkus", "Quarkus"),
        ("micronaut", "Micronaut"),
        ("hibernate", "Hibernate"),
        ("junit", "JUnit"),
        ("android", "Android"),
        ("kotlin", "Kotlin"),
    ] {
        if build_text.contains(needle) {
            push_unique(&mut frameworks, label);
        }
    }
    let mut markers = Vec::new();
    for m in ["pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "mvnw.cmd", "mvnw", "gradlew.bat", "gradlew"] {
        if scan.root_has(m) {
            push_marker(&mut markers, m);
        }
    }
    let mut entrypoints: Vec<String> = Vec::new();
    for f in &scan.files {
        if f.lower.starts_with(source_prefix) && f.lower.ends_with(".java") {
            let base = f.lower.rsplit('/').next().unwrap_or("");
            if base == "main.java" || base.ends_with("application.java") {
                push_unique(&mut entrypoints, &f.rel);
                if entrypoints.len() >= 4 {
                    break;
                }
            }
        }
    }
    if entrypoints.is_empty() {
        let dir_label = source_prefix.trim_end_matches('/');
        for f in &scan.files {
            if f.lower.starts_with(source_prefix) && f.lower.ends_with(".java") {
                push_unique(&mut entrypoints, dir_label);
                break;
            }
        }
    }
    let mut required: Vec<String> = vec!["java".to_string(), "javac".to_string()];
    let mut notes: Vec<String> = Vec::new();
    let commands = if use_maven {
        let (mvn, wrapper) = maven_command(scan);
        if wrapper {
            notes.push("检测到 Maven Wrapper（mvnw.cmd），优先使用项目自带 Maven。".to_string());
        } else {
            push_unique(&mut required, "mvn");
        }
        let install = format!("{} -q -DskipTests dependency:go-offline", mvn);
        let build = format!("{} -DskipTests package", mvn);
        let run = if build_text.contains("spring-boot") {
            format!("{} spring-boot:run", mvn)
        } else {
            String::new()
        };
        if run.is_empty() {
            notes.push("未检测到 Spring Boot 插件；非 Boot 项目运行请使用 java -cp target/classes <主类> 或 java -jar target/*.jar。".to_string());
        }
        let test = format!("{} test", mvn);
        cmd_set(&install, &build, &run, &test, "")
    } else if has_gradle {
        let (gradle, wrapper) = gradle_command(scan);
        if wrapper {
            notes.push("检测到 Gradle Wrapper（gradlew.bat），优先使用项目自带 Gradle。".to_string());
        } else {
            push_unique(&mut required, "gradle");
        }
        let install = format!("{} --no-daemon dependencies", gradle);
        let build = format!("{} --no-daemon build -x test", gradle);
        let run = if build_text.contains("spring-boot") || build_text.contains("org.springframework.boot") {
            format!("{} --no-daemon bootRun", gradle)
        } else {
            format!("{} --no-daemon run", gradle)
        };
        let test = format!("{} --no-daemon test", gradle);
        cmd_set(&install, &build, &run, &test, "")
    } else {
        cmd_set("", "", "", "", "")
    };
    Some(LangPlan {
        language: language.to_string(),
        label: label.to_string(),
        score: source_files as i64 + 16,
        source_files,
        markers,
        entrypoints,
        commands,
        frameworks,
        notes,
        required_tools: required,
    })
}

fn plan_java(scan: &ProjectScan, _rts: &[RuntimeInfo]) -> Option<LangPlan> {
    let source_files = scan.count_lang("java");
    let explicit = scan.root_has("pom.xml") || scan.root_has("build.gradle") || scan.root_has("mvnw.cmd");
    if source_files == 0 && !explicit {
        return None;
    }
    java_plan_common(scan, source_files, "java", "Java", "src/main/java/")
}

fn plan_kotlin(scan: &ProjectScan, _rts: &[RuntimeInfo]) -> Option<LangPlan> {
    let source_files = scan.count_lang("kotlin");
    if source_files == 0 {
        return None;
    }
    java_plan_common(scan, source_files, "kotlin", "Kotlin / JVM", "src/main/kotlin/")
}

fn cs_targets(scan: &ProjectScan) -> (Option<String>, Option<String>) {
    let sln = scan.first_by_ext("sln");
    let csproj = scan.first_by_ext("csproj").or_else(|| scan.first_by_ext("fsproj")).or_else(|| scan.first_by_ext("vbproj"));
    (sln, csproj)
}

fn plan_csharp(scan: &ProjectScan, _rts: &[RuntimeInfo]) -> Option<LangPlan> {
    let source_files = scan.count_lang("csharp");
    let (sln, csproj) = cs_targets(scan);
    if source_files == 0 && sln.is_none() && csproj.is_none() {
        return None;
    }
    let target = sln.clone().or_else(|| csproj.clone());
    let quoted_target = |t: &str| format!("\"{}\"", t.replace('\\', "/"));
    let install = match &target {
        Some(t) => format!("dotnet restore {}", quoted_target(t)),
        None => "dotnet restore".to_string(),
    };
    let build = match &target {
        Some(t) => format!("dotnet build {}", quoted_target(t)),
        None => "dotnet build".to_string(),
    };
    let run = match &csproj {
        Some(p) => format!("dotnet run --project {}", quoted_target(p)),
        None => "dotnet run".to_string(),
    };
    let test = match &target {
        Some(t) => format!("dotnet test {}", quoted_target(t)),
        None => "dotnet test".to_string(),
    };
    let proj_text = csproj
        .as_ref()
        .map(|p| scan.read_text(p, 160_000))
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mut frameworks = Vec::new();
    if proj_text.contains("microsoft.net.sdk.web") || proj_text.contains("aspnetcore") {
        push_unique(&mut frameworks, "ASP.NET Core");
    }
    if proj_text.contains("usewindowsforms") || proj_text.contains("system.windows.forms") {
        push_unique(&mut frameworks, "WinForms");
    }
    if proj_text.contains("usewpf") || proj_text.contains("presentationframework") {
        push_unique(&mut frameworks, "WPF");
    }
    if proj_text.contains("blazor") {
        push_unique(&mut frameworks, "Blazor");
    }
    if proj_text.contains("xunit") {
        push_unique(&mut frameworks, "xUnit");
    }
    if proj_text.contains("nunit") {
        push_unique(&mut frameworks, "NUnit");
    }
    if proj_text.contains("mstest") {
        push_unique(&mut frameworks, "MSTest");
    }
    let mut markers = Vec::new();
    if let Some(s) = &sln {
        push_marker(&mut markers, &s);
    }
    if let Some(c) = &csproj {
        push_marker(&mut markers, &c);
    }
    if scan.root_has("global.json") {
        push_marker(&mut markers, "global.json");
    }
    let mut entrypoints = scan.find_entry_candidates(&[
        "Program.cs",
        "Startup.cs",
        "src/Program.cs",
        "Properties/launchSettings.json",
    ]);
    if entrypoints.is_empty() {
        for f in scan.files_ending("/program.cs", 3) {
            push_unique(&mut entrypoints, &f);
        }
    }
    let mut notes = Vec::new();
    if sln.is_some() && csproj.is_some() {
        notes.push("同时存在解决方案与项目文件；build/test 以解决方案为准，run 以首个项目文件为准。".to_string());
    }
    Some(LangPlan {
        language: "csharp".to_string(),
        label: "C# / .NET".to_string(),
        score: source_files as i64 + 16,
        source_files,
        markers,
        entrypoints,
        commands: cmd_set(&install, &build, &run, &test, ""),
        frameworks,
        notes,
        required_tools: vec!["dotnet".to_string()],
    })
}

fn plan_cpp(scan: &ProjectScan, _rts: &[RuntimeInfo]) -> Option<LangPlan> {
    let c_count = scan.count_lang("c");
    let cpp_count = scan.count_lang("cpp");
    let source_files = c_count + cpp_count;
    let has_cmake = scan.any_has("cmakelists.txt");
    let makefile = scan.root_has("makefile") || scan.root_has("gnumakefile");
    let vcx = scan.first_by_ext("vcxproj");
    let meson = scan.root_has("meson.build");
    if source_files == 0 && !has_cmake && !makefile && vcx.is_none() && !meson {
        return None;
    }
    let cmake_text = scan.read_name("cmakelists.txt", 200_000).to_ascii_lowercase();
    let make_text = scan.read_name("makefile", 160_000).to_ascii_lowercase();
    let meson_text = scan.read_name("meson.build", 120_000).to_ascii_lowercase();
    let combined = format!("{}\n{}\n{}", cmake_text, make_text, meson_text);
    let mut frameworks = Vec::new();
    for (needle, label) in [
        ("qt", "Qt"),
        ("opencv", "OpenCV"),
        ("sdl2", "SDL2"),
        ("sdl", "SDL"),
        ("boost", "Boost"),
        ("glfw", "GLFW"),
        ("imgui", "Dear ImGui"),
        ("sfml", "SFML"),
        ("gtest", "GoogleTest"),
        ("catch2", "Catch2"),
        ("vulkan", "Vulkan"),
        ("cuda", "CUDA"),
    ] {
        if combined.contains(needle) {
            push_unique(&mut frameworks, label);
        }
    }
    let mut markers = Vec::new();
    for m in ["cmakelists.txt", "makefile", "gnumakefile", "meson.build", "compile_commands.json"] {
        if scan.root_has(m) {
            push_marker(&mut markers, m);
        }
    }
    if let Some(v) = &vcx {
        push_marker(&mut markers, v);
    }
    let mut entrypoints = scan.find_entry_candidates(&[
        "main.c",
        "main.cpp",
        "main.cc",
        "main.cxx",
        "src/main.c",
        "src/main.cpp",
        "src/main.cc",
        "src/main.cxx",
    ]);
    if entrypoints.is_empty() {
        for suffix in [".c", ".cpp", ".cc", ".cxx"] {
            for f in scan.files_ending(suffix, 2) {
                let base = f.to_ascii_lowercase();
                if base.ends_with("/main.c") || base.ends_with("/main.cpp") || base == "main.c" || base == "main.cpp" {
                    push_unique(&mut entrypoints, &f);
                }
            }
        }
    }
    let mut notes: Vec<String> = Vec::new();
    let mut commands = cmd_set("", "", "", "", "");
    let mut required: Vec<String> = vec!["c-compiler".to_string()];
    let mut chosen = false;
    if has_cmake {
        chosen = true;
        push_unique(&mut required, "cmake");
        let install = "cmake -S . -B build".to_string();
        let build = "cmake --build build".to_string();
        let run = if let Some(ep) = entrypoints.first() {
            let stem = Path::new(ep)
                .file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            if !stem.is_empty() {
                format!("build/{}.exe（Windows）或 ./build/{}（Unix）", stem, stem)
            } else {
                String::new()
            }
        } else {
            String::new()
        };
        let test = if cmake_text.contains("enable_testing") || cmake_text.contains("add_test") || cmake_text.contains("include(ctest") {
            "ctest --test-dir build --output-on-failure".to_string()
        } else {
            String::new()
        };
        commands = cmd_set(&install, &build, &run, &test, "");
        notes.push("CMake 项目先执行 install（配置构建目录），再 build；运行命令中的可执行文件名需与 CMakeLists.txt 的 add_executable 目标一致。".to_string());
    } else if vcx.is_some() {
        chosen = true;
        let proj = vcx.clone().unwrap_or_default();
        push_unique(&mut required, "msbuild");
        commands = cmd_set(
            "",
            &format!("msbuild \"{}\" /p:Configuration=Release", proj.replace('\\', "/")),
            "",
            "",
            "",
        );
        notes.push("MSVC 项目建议在 Visual Studio Developer PowerShell 中执行 msbuild；若缺少 msbuild 请安装 Visual Studio Build Tools。".to_string());
    } else if meson {
        chosen = true;
        push_unique(&mut required, "meson");
        commands = cmd_set(
            "meson setup build",
            "meson compile -C build",
            "",
            "meson test -C build",
            "",
        );
        notes.push("Meson 项目先 setup 生成 build 目录，再 compile。".to_string());
    } else if makefile {
        chosen = true;
        push_unique(&mut required, "make");
        let has_test_target = make_text.lines().any(|l| l.trim_start().starts_with("test:") || l.trim_start().starts_with("test :"));
        commands = cmd_set("", "make", "", if has_test_target { "make test" } else { "" }, "");
        notes.push("Makefile 项目按 make 目标构建；Windows 需安装 MinGW make 或在 MSYS2/WSL 中运行。".to_string());
    }
    if !chosen {
        notes.push("检测到 C/C++ 源文件，但未发现 CMakeLists.txt / Makefile / .vcxproj / meson.build；请补充构建脚本，或直接用 gcc/g++ 显式编译源文件。".to_string());
    }
    if entrypoints.is_empty() && source_files > 0 {
        notes.push("未找到明显的 main.c / main.cpp 入口；运行命令需根据项目实际入口补充。".to_string());
    }
    Some(LangPlan {
        language: "cpp".to_string(),
        label: "C / C++".to_string(),
        score: source_files as i64 + 14,
        source_files,
        markers,
        entrypoints,
        commands,
        frameworks,
        notes,
        required_tools: required,
    })
}

fn plan_go(scan: &ProjectScan, _rts: &[RuntimeInfo]) -> Option<LangPlan> {
    let source_files = scan.count_lang("go");
    let has_mod = scan.root_has("go.mod");
    if source_files == 0 && !has_mod {
        return None;
    }
    let mod_text = scan.read_name("go.mod", 120_000).to_ascii_lowercase();
    let mut frameworks = Vec::new();
    for (needle, label) in [
        ("github.com/gin-gonic/gin", "Gin"),
        ("github.com/labstack/echo", "Echo"),
        ("github.com/gofiber/fiber", "Fiber"),
        ("github.com/spf13/cobra", "Cobra"),
        ("google.golang.org/grpc", "gRPC"),
        ("gorm.io/gorm", "GORM"),
        ("github.com/gorilla/mux", "gorilla/mux"),
    ] {
        if mod_text.contains(needle) {
            push_unique(&mut frameworks, label);
        }
    }
    let mut entrypoints = scan.find_entry_candidates(&["main.go", "cmd/main.go", "cmd/app/main.go"]);
    if entrypoints.is_empty() {
        for f in scan.files_ending("/main.go", 4) {
            push_unique(&mut entrypoints, &f);
        }
    }
    // cmd/<name>/main.go 形式：推导为 go run ./cmd/<name>
    let run_target = if let Some(ep) = entrypoints.first() {
        let low = ep.replace('\\', "/").to_ascii_lowercase();
        if low == "main.go" {
            Some(".".to_string())
        } else if let Some(rest) = low.strip_suffix("/main.go") {
            Some(format!("./{}", rest))
        } else {
            None
        }
    } else {
        None
    };
    let mut markers = Vec::new();
    for m in ["go.mod", "go.sum", "go.work"] {
        if scan.root_has(m) {
            push_marker(&mut markers, m);
        }
    }
    let mut notes = Vec::new();
    if !has_mod {
        notes.push("未找到 go.mod：如为 GOPATH 旧项目请先执行 go mod init；新版本 Go 需要模块文件。".to_string());
    }
    if run_target.is_none() && source_files > 0 {
        notes.push("未找到 main.go；如为库项目可执行 go test ./... 验证，不作为独立程序运行。".to_string());
    }
    Some(LangPlan {
        language: "go".to_string(),
        label: "Go".to_string(),
        score: source_files as i64 + 16,
        source_files,
        markers,
        entrypoints,
        commands: cmd_set(
            if has_mod { "go mod download" } else { "" },
            "go build ./...",
            &run_target.map(|t| format!("go run {}", t)).unwrap_or_default(),
            "go test ./...",
            "go vet ./...",
        ),
        frameworks,
        notes,
        required_tools: vec!["go".to_string()],
    })
}

fn plan_ruby(scan: &ProjectScan, _rts: &[RuntimeInfo]) -> Option<LangPlan> {
    let source_files = scan.count_lang("ruby");
    let has_gemfile = scan.root_has("gemfile");
    let has_rake = scan.root_has("rakefile");
    let has_rackup = scan.root_has("config.ru");
    if source_files == 0 && !has_gemfile && !has_rake && !has_rackup {
        return None;
    }
    let gem_text = scan.read_name("gemfile", 120_000).to_ascii_lowercase();
    let mut frameworks = Vec::new();
    for (needle, label) in [
        ("rails", "Ruby on Rails"),
        ("sinatra", "Sinatra"),
        ("rspec", "RSpec"),
        ("rubocop", "RuboCop"),
        ("jekyll", "Jekyll"),
        ("sidekiq", "Sidekiq"),
    ] {
        if gem_text.contains(needle) {
            push_unique(&mut frameworks, label);
        }
    }
    let mut entrypoints = scan.find_entry_candidates(&[
        "config.ru",
        "main.rb",
        "app.rb",
        "bin/rails",
        "config/application.rb",
        "rakefile",
    ]);
    if entrypoints.is_empty() {
        if let Some(rel) = scan.first_by_ext("rb") {
            entrypoints.push(rel);
        }
    }
    let bundle_prefix = if has_gemfile { "bundle exec " } else { "" };
    let install = if has_gemfile { "bundle install".to_string() } else { String::new() };
    let run = if has_rackup {
        format!("{}rackup", bundle_prefix)
    } else if scan.any_has("bin/rails") || scan.any_has("config/application.rb") {
        format!("{}rails server", bundle_prefix)
    } else if scan.root_has("main.rb") {
        format!("{}ruby main.rb", bundle_prefix)
    } else if scan.root_has("app.rb") {
        format!("{}ruby app.rb", bundle_prefix)
    } else if let Some(ep) = entrypoints.first() {
        format!("{}ruby {}", bundle_prefix, ep)
    } else {
        String::new()
    };
    let has_rspec = scan.has_dir_prefix("spec") || gem_text.contains("rspec");
    let test = if has_rspec {
        format!("{}rspec", bundle_prefix)
    } else if has_rake {
        format!("{}rake test", bundle_prefix)
    } else {
        String::new()
    };
    let lint = if gem_text.contains("rubocop") {
        format!("{}rubocop", bundle_prefix)
    } else {
        String::new()
    };
    let mut markers = Vec::new();
    for m in ["gemfile", "gemfile.lock", "rakefile", "config.ru"] {
        if scan.root_has(m) {
            push_marker(&mut markers, m);
        }
    }
    let mut required = vec!["ruby".to_string()];
    if has_gemfile {
        push_unique(&mut required, "bundle");
    }
    Some(LangPlan {
        language: "ruby".to_string(),
        label: "Ruby".to_string(),
        score: source_files as i64 + 16,
        source_files,
        markers,
        entrypoints,
        commands: cmd_set(&install, "", &run, &test, &lint),
        frameworks,
        notes: vec![],
        required_tools: required,
    })
}

fn plan_php(scan: &ProjectScan, _rts: &[RuntimeInfo]) -> Option<LangPlan> {
    let source_files = scan.count_lang("php");
    let has_composer = scan.root_has("composer.json");
    let has_artisan = scan.root_has("artisan");
    if source_files == 0 && !has_composer && !has_artisan {
        return None;
    }
    let composer_text = scan.read_name("composer.json", 200_000);
    let composer = crate::json::parse(&composer_text).unwrap_or(Json::Null);
    let mut deps = dep_keys(&composer, "require");
    deps.extend(dep_keys(&composer, "require-dev"));
    let mut frameworks = framework_from_deps(
        &deps,
        &[
            ("laravel/framework", "Laravel"),
            ("symfony/framework-bundle", "Symfony"),
            ("codeigniter4/framework", "CodeIgniter"),
            ("phpunit/phpunit", "PHPUnit"),
            ("phpstan/phpstan", "PHPStan"),
            ("vimeo/psalm", "Psalm"),
        ],
    );
    let is_laravel = has_artisan || deps.iter().any(|d| d == "laravel/framework");
    if is_laravel {
        push_unique(&mut frameworks, "Laravel");
    }
    let entrypoints = scan.find_entry_candidates(&["artisan", "public/index.php", "index.php"]);
    let mut required = vec!["php".to_string()];
    if has_composer {
        push_unique(&mut required, "composer");
    }
    let install = if has_composer { "composer install".to_string() } else { String::new() };
    let run = if is_laravel {
        "php artisan serve".to_string()
    } else if scan.root_has("public/index.php") {
        "php -S 127.0.0.1:8000 -t public".to_string()
    } else if scan.root_has("index.php") {
        "php -S 127.0.0.1:8000".to_string()
    } else {
        String::new()
    };
    let test = if is_laravel {
        "php artisan test".to_string()
    } else if deps.iter().any(|d| d == "phpunit/phpunit") {
        "php vendor/phpunit/phpunit/phpunit".to_string()
    } else {
        String::new()
    };
    let lint = if deps.iter().any(|d| d == "phpstan/phpstan") {
        "php vendor/phpstan/phpstan/phpstan analyse".to_string()
    } else if deps.iter().any(|d| d == "vimeo/psalm") {
        "php vendor/bin/psalm".to_string()
    } else {
        String::new()
    };
    let mut markers = Vec::new();
    for m in ["composer.json", "composer.lock", "artisan", "index.php"] {
        if scan.root_has(m) {
            push_marker(&mut markers, m);
        }
    }
    let mut notes = Vec::new();
    if has_composer && !deps.iter().any(|d| d.ends_with("/framework") || d == "laravel/framework") && test.is_empty() {
        notes.push("未检测到测试框架；如需测试可先 composer require --dev phpunit/phpunit。".to_string());
    }
    Some(LangPlan {
        language: "php".to_string(),
        label: "PHP".to_string(),
        score: source_files as i64 + 16,
        source_files,
        markers,
        entrypoints: entrypoints.clone(),
        commands: cmd_set(&install, "", &run, &test, &lint),
        frameworks,
        notes,
        required_tools: required,
    })
}

fn plan_rust(scan: &ProjectScan, _rts: &[RuntimeInfo]) -> Option<LangPlan> {
    let source_files = scan.count_lang("rust");
    let has_cargo = scan.root_has("cargo.toml");
    if source_files == 0 && !has_cargo {
        return None;
    }
    let cargo_text = scan.read_name("cargo.toml", 120_000).to_ascii_lowercase();
    let mut frameworks = Vec::new();
    for (needle, label) in [
        ("tauri", "Tauri"),
        ("bevy", "Bevy"),
        ("axum", "Axum"),
        ("actix-web", "Actix Web"),
        ("rocket", "Rocket"),
        ("egui", "egui"),
        ("clap", "clap"),
        ("tokio", "Tokio"),
    ] {
        if cargo_text.contains(needle) {
            push_unique(&mut frameworks, label);
        }
    }
    if cargo_text.contains("[workspace]") {
        push_unique(&mut frameworks, "Cargo Workspace");
    }
    let entrypoints = scan.find_entry_candidates(&["src/main.rs", "src/lib.rs", "src/bin/main.rs"]);
    let mut markers = Vec::new();
    for m in ["cargo.toml", "cargo.lock", "rust-toolchain.toml", "rust-toolchain"] {
        if scan.root_has(m) {
            push_marker(&mut markers, m);
        }
    }
    Some(LangPlan {
        language: "rust".to_string(),
        label: "Rust".to_string(),
        score: source_files as i64 + 16,
        source_files,
        markers,
        entrypoints,
        commands: cmd_set("cargo fetch", "cargo build", "cargo run", "cargo test", "cargo clippy --all-targets"),
        frameworks,
        notes: vec![],
        required_tools: vec!["rustc".to_string(), "cargo".to_string()],
    })
}

// ---------------------------------------------------------------------------
// 分析结果
// ---------------------------------------------------------------------------

struct AnalysisResult {
    cwd: String,
    project_name: String,
    plans: Vec<LangPlan>,
    warnings: Vec<String>,
    runtimes: Vec<RuntimeInfo>,
    toolchain: Vec<Json>,
    scan_files: usize,
    scan_dirs: usize,
    scan_truncated: bool,
}

fn warnings_for_plans(plans: &[LangPlan], rts: &[RuntimeInfo]) -> Vec<String> {
    let mut warnings: Vec<String> = Vec::new();
    let mut seen_tools: BTreeSet<String> = BTreeSet::new();
    for plan in plans {
        for tool in &plan.required_tools {
            if tool_satisfied(rts, tool) {
                continue;
            }
            if !seen_tools.insert(tool.clone()) {
                continue;
            }
            warnings.push(format!(
                "{}：未检测到 {}，{}；请{}，或运行 polyglot action=detect 查看本机工具链。",
                plan.label,
                tool_display(tool),
                format!("无法执行 {} 项目的关键命令", plan.label),
                tool_install_hint(tool)
            ));
        }
    }
    warnings
}

fn toolchain_for_plans(plans: &[LangPlan], rts: &[RuntimeInfo]) -> Vec<Json> {
    let mut out: Vec<Json> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    for plan in plans {
        for tool in &plan.required_tools {
            if !seen.insert(tool.clone()) {
                continue;
            }
            if tool == "c-compiler" {
                let mut any = false;
                for id in ["gcc", "g++", "clang", "cl"] {
                    if let Some(rt) = rts.iter().find(|r| r.id == id && r.available) {
                        any = true;
                        out.push(runtime_json(rt));
                    }
                }
                if !any {
                    out.push(Json::obj(vec![
                        ("id", jstr("c-compiler")),
                        ("name", jstr(tool_display("c-compiler"))),
                        ("available", Json::Bool(false)),
                        ("cmd", jstr("gcc / clang / cl")),
                        ("version", jstr("")),
                        ("path", jstr("")),
                    ]));
                }
                continue;
            }
            match rts.iter().find(|r| r.id == *tool) {
                Some(rt) => out.push(runtime_json(rt)),
                None => out.push(Json::obj(vec![
                    ("id", jstr(tool)),
                    ("name", jstr(tool_display(tool))),
                    ("available", Json::Bool(false)),
                    ("cmd", jstr(tool)),
                    ("version", jstr("")),
                    ("path", jstr("")),
                ])),
            }
        }
    }
    out
}

fn build_analysis(cwd: &str, probe_versions: bool) -> AnalysisResult {
    let scan = scan_project(cwd);
    let rts = detect_runtimes(probe_versions);
    let mut plans: Vec<LangPlan> = Vec::new();
    for plan in [
        plan_javascript(&scan, &rts),
        plan_python(&scan, &rts),
        plan_java(&scan, &rts),
        plan_kotlin(&scan, &rts),
        plan_csharp(&scan, &rts),
        plan_cpp(&scan, &rts),
        plan_go(&scan, &rts),
        plan_ruby(&scan, &rts),
        plan_php(&scan, &rts),
        plan_rust(&scan, &rts),
    ]
    .into_iter()
    .flatten()
    {
        plans.push(plan);
    }
    plans.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.language.cmp(&b.language)));
    let warnings = warnings_for_plans(&plans, &rts);
    let toolchain = toolchain_for_plans(&plans, &rts);
    let project_name = Path::new(cwd)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| cwd.to_string());
    AnalysisResult {
        cwd: cwd.to_string(),
        project_name,
        plans,
        warnings,
        runtimes: rts,
        toolchain,
        scan_files: scan.files.len(),
        scan_dirs: scan.dirs.len(),
        scan_truncated: scan.truncated,
    }
}

impl AnalysisResult {
    fn primary(&self) -> Option<&LangPlan> {
        self.plans.first()
    }

    fn text(&self) -> String {
        let mut lines: Vec<String> = Vec::new();
        lines.push(format!("项目分析：{}（{}）", self.cwd, self.project_name));
        if self.plans.is_empty() {
            lines.push("未识别到受支持的老牌语言项目标记。".to_string());
            lines.push(
                "支持：Python、JavaScript/TypeScript、Java、Kotlin/JVM、C#/.NET、C/C++、Go、Ruby、PHP、Rust。可传入 language 或直接提供 command。"
                    .to_string(),
            );
        } else {
            let total_files: usize = self.plans.iter().map(|p| p.source_files).sum::<usize>().max(1);
            let summary: Vec<String> = self
                .plans
                .iter()
                .map(|p| format!("{}（{} 个源文件）", p.label, p.source_files))
                .collect();
            lines.push(format!("识别到的语言：{}", summary.join("、")));
            for (idx, plan) in self.plans.iter().enumerate() {
                lines.push(String::new());
                lines.push(format!(
                    "{}语言：{} · 源文件 {} 个（占比约 {}%）{}",
                    if idx == 0 { "主" } else { "其他 · " },
                    plan.label,
                    plan.source_files,
                    (plan.source_files * 100 / total_files).max(if plan.source_files > 0 { 1 } else { 0 }),
                    if plan.markers.is_empty() { String::new() } else { format!(" · 标记：{}", plan.markers.join(", ")) }
                ));
                if !plan.frameworks.is_empty() {
                    lines.push(format!("  框架/工具：{}", plan.frameworks.join("、")));
                }
                if !plan.entrypoints.is_empty() {
                    lines.push(format!("  入口候选：{}", plan.entrypoints.join("、")));
                }
                let cmds = commands_text(&plan.commands);
                if cmds.is_empty() {
                    lines.push("  建议命令：暂无（请补充构建脚本或传入 command）".to_string());
                } else {
                    lines.push("  建议命令：".to_string());
                    for c in cmds {
                        lines.push(format!("    {}", c));
                    }
                }
                for note in &plan.notes {
                    lines.push(format!("  说明：{}", note));
                }
            }
        }
        if !self.warnings.is_empty() {
            lines.push(String::new());
            lines.push("工具链缺口：".to_string());
            for w in &self.warnings {
                lines.push(format!("- {}", w));
            }
        }
        let tc_bits: Vec<String> = self
            .toolchain
            .iter()
            .map(|t| {
                let name = t.str_field("name");
                if t.bool_field("available") {
                    let ver = t.str_field("version");
                    format!("{} {}", name, if ver.is_empty() { "可用".to_string() } else { format!("({})", ver) })
                } else {
                    format!("{} 未安装", name)
                }
            })
            .collect();
        if !tc_bits.is_empty() {
            lines.push(format!("相关工具链：{}", tc_bits.join("；")));
        }
        lines.push(format!(
            "扫描：{} 个文件 / {} 个目录{}",
            self.scan_files,
            self.scan_dirs,
            if self.scan_truncated { "（目录较大，已截断扫描）" } else { "" }
        ));
        lines.push(
            "下一步：action=run 可直接传 command，或传 task=install/build/run/test/lint 让平台按主语言自动选命令；失败时用 action=troubleshoot 定位。"
                .to_string(),
        );
        lines.join("\n")
    }

    fn to_json(&self) -> Json {
        let total_files: usize = self.plans.iter().map(|p| p.source_files).sum();
        let languages: Vec<Json> = self
            .plans
            .iter()
            .map(|p| {
                let percent = if total_files > 0 { (p.source_files * 100) as f64 / total_files as f64 } else { 0.0 };
                Json::obj(vec![
                    ("id", jstr(&p.language)),
                    ("label", jstr(&p.label)),
                    ("sourceFiles", Json::Num(p.source_files as f64)),
                    ("percent", Json::Num((percent * 10.0).round() / 10.0)),
                    ("score", Json::Num(p.score as f64)),
                ])
            })
            .collect();
        let plans_json: Vec<Json> = self
            .plans
            .iter()
            .map(|p| {
                Json::obj(vec![
                    ("language", jstr(&p.language)),
                    ("label", jstr(&p.label)),
                    ("score", Json::Num(p.score as f64)),
                    ("sourceFiles", Json::Num(p.source_files as f64)),
                    ("markers", jarr_str(&p.markers)),
                    ("frameworks", jarr_str(&p.frameworks)),
                    ("entrypoints", jarr_str(&p.entrypoints)),
                    ("commands", commands_json(&p.commands)),
                    ("notes", jarr_str(&p.notes)),
                    ("requiredTools", jarr_str(&p.required_tools)),
                ])
            })
            .collect();
        let primary = self.primary();
        let markers = primary.map(|p| jarr_str(&p.markers)).unwrap_or(Json::Arr(vec![]));
        let frameworks = primary.map(|p| jarr_str(&p.frameworks)).unwrap_or(Json::Arr(vec![]));
        let entrypoints = primary.map(|p| jarr_str(&p.entrypoints)).unwrap_or(Json::Arr(vec![]));
        let commands = primary.map(|p| commands_json(&p.commands)).unwrap_or(Json::obj(vec![]));
        let available_tools = self.toolchain.iter().filter(|t| t.bool_field("available")).count();
        ok_obj(vec![
            ("action", jstr("analyze")),
            ("cwd", jstr(&self.cwd)),
            ("projectName", jstr(&self.project_name)),
            (
                "primaryLanguage",
                jstr(primary.map(|p| p.language.clone()).unwrap_or_default()),
            ),
            (
                "primaryLanguageLabel",
                jstr(primary.map(|p| p.label.clone()).unwrap_or_else(|| "未识别".to_string())),
            ),
            ("languages", Json::Arr(languages)),
            ("markers", markers),
            ("frameworks", frameworks),
            ("entrypoints", entrypoints),
            ("commands", commands),
            ("plans", Json::Arr(plans_json)),
            ("warnings", jarr_str(&self.warnings)),
            ("toolchain", Json::Arr(self.toolchain.clone())),
            (
                "toolchainSummary",
                Json::obj(vec![
                    ("required", Json::Num(self.toolchain.len() as f64)),
                    ("available", Json::Num(available_tools as f64)),
                ]),
            ),
            (
                "scan",
                Json::obj(vec![
                    ("files", Json::Num(self.scan_files as f64)),
                    ("dirs", Json::Num(self.scan_dirs as f64)),
                    ("truncated", Json::Bool(self.scan_truncated)),
                ]),
            ),
            ("text", jstr(self.text())),
        ])
    }
}

fn normalize_language_filter(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "js" | "ts" | "node" | "nodejs" | "typescript" | "javascript" => "javascript".to_string(),
        "py" | "python3" => "python".to_string(),
        "jvm" | "kotlin" => "kotlin".to_string(),
        "cs" | "c#" | "dotnet" | ".net" => "csharp".to_string(),
        "c" | "c++" | "cc" | "cxx" | "cpp" => "cpp".to_string(),
        "golang" => "go".to_string(),
        "rb" => "ruby".to_string(),
        "rs" => "rust".to_string(),
        other => other.to_string(),
    }
}

fn resolve_task_command(
    analysis: &AnalysisResult,
    task: &str,
    language_filter: &str,
) -> Result<(String, String), String> {
    let filter = normalize_language_filter(language_filter);
    let mut candidates: Vec<&LangPlan> = analysis
        .plans
        .iter()
        .filter(|p| filter.is_empty() || p.language == filter)
        .collect();
    if !filter.is_empty() && candidates.is_empty() {
        let available: Vec<String> = analysis.plans.iter().map(|p| p.language.clone()).collect();
        return Err(format!(
            "项目未识别到语言 {}；已识别：{}。请检查 language 或直接传入 command。",
            language_filter,
            if available.is_empty() { "无".to_string() } else { available.join(" / ") }
        ));
    }
    for p in candidates.drain(..) {
        if let Some((_, cmd)) = p.commands.iter().find(|(k, _)| k == task) {
            if !cmd.trim().is_empty() {
                return Ok((cmd.clone(), p.language.clone()));
            }
        }
    }
    Err(format!(
        "项目分析没有为 task={} 找到可直接执行的推荐命令；请传入 command 覆盖（可先调用 action=analyze 查看各语言命令）。",
        task
    ))
}

fn run_powershell(
    p: &Json,
    cwd: &str,
    command: &str,
    cancel: Option<&AtomicBool>,
) -> Result<Json, String> {
    let mut req: Vec<(&str, Json)> = Vec::new();
    let mode = p.str_field("mode");
    if !mode.trim().is_empty() {
        req.push(("mode", Json::Str(mode)));
    }
    req.push(("command", Json::Str(command.to_string())));
    req.push(("cwd", Json::Str(cwd.to_string())));
    // ToolHost schema uses snake_case timeout_ms; internal callers may pass camelCase timeoutMs.
    let mut timeout_ms = p.int_field("timeoutMs", 0);
    if timeout_ms <= 0 {
        timeout_ms = p.int_field("timeout_ms", 0);
    }
    if timeout_ms <= 0 {
        timeout_ms = 60000;
    }
    if timeout_ms < 1000 {
        timeout_ms = 1000;
    }
    if timeout_ms > 60000 {
        timeout_ms = 60000;
    }
    req.push(("timeoutMs", Json::Num(timeout_ms as f64)));
    let start = Instant::now();
    match server::exec_command_cancel(&Json::obj(req), cancel) {
        Ok(res) => {
            let mut res = res;
            if let Json::Obj(items) = &mut res {
                items.push(("durationMs".to_string(), Json::Num(start.elapsed().as_millis() as f64)));
            }
            Ok(res)
        }
        Err(e) => Err(e),
    }
}

fn execute_payload(p: &Json, cwd: &str, command: &str, cancel: Option<&AtomicBool>) -> Json {
    match run_powershell(p, cwd, command, cancel) {
        Ok(res) => {
            if !res.bool_field("ok") {
                let err = res.str_field("error");
                return err_json("EXEC_ERROR", if err.is_empty() { "命令执行器返回失败" } else { &err });
            }
            if res.bool_field("cancelled") {
                return err_json("CANCELLED", "命令已取消");
            }
            res
        }
        Err(err) => err_json("EXEC_ERROR", &err),
    }
}

// ---------------------------------------------------------------------------
// 跨语言报错排查规则
// ---------------------------------------------------------------------------

struct HintRule {
    id: &'static str,
    title: &'static str,
    detail: &'static str,
    suggestions: &'static [&'static str],
    groups: &'static [&'static [&'static str]],
}

const HINT_RULES: &[HintRule] = &[
    HintRule {
        id: "python-module-missing",
        title: "Python 模块缺失或虚拟环境不一致",
        detail: "Python 找不到导入的模块，通常是依赖未安装、运行解释器与安装解释器不一致或 PYTHONPATH 问题。",
        suggestions: &[
            "在项目目录安装依赖：python -m pip install -r requirements.txt（或使用项目虚拟环境）",
            "确认运行解释器与安装依赖的是同一个 Python：python -c \"import sys; print(sys.executable)\"",
        ],
        groups: &[&["modulenotfounderror"], &["no module named"], &["importerror", "cannot import name"]],
    },
    HintRule {
        id: "node-module-missing",
        title: "Node.js 依赖或模块解析失败",
        detail: "Node 无法解析包名或相对导入；常见原因是依赖未安装、ESM/CJS 扩展名或路径大小写不一致。",
        suggestions: &[
            "执行对应包管理器安装依赖（npm install / pnpm install / yarn install）",
            "检查 import/require 路径与大小写；ESM 相对导入需要完整扩展名",
        ],
        groups: &[&["cannot find module"], &["err_module_not_found"], &["module not found"]],
    },
    HintRule {
        id: "port-in-use",
        title: "端口被占用",
        detail: "服务启动时监听端口已被其他进程占用。",
        suggestions: &[
            "改用其他端口（如 PORT=3001 或命令行参数 --port）",
            "Windows 可执行 Get-NetTCPConnection -LocalPort <端口> | Select-Object OwningProcess 后结束占用进程",
        ],
        groups: &[&["eaddrinuse"], &["address already in use"], &["端口被占用"]],
    },
    HintRule {
        id: "java-classpath",
        title: "Java 类路径 / 主类问题",
        detail: "JVM 找不到主类或依赖类，常见于未先编译、包名与目录不一致或 classpath 缺少依赖。",
        suggestions: &[
            "先构建项目：mvn package 或 gradle build（或使用 mvnw/gradlew）",
            "检查 Main-Class 全限定名与包声明；运行 jar 用 java -jar target/<artifact>.jar",
        ],
        groups: &[&["classnotfoundexception"], &["could not find or load main class"], &["noclassdeffounderror"], &["class not found"]],
    },
    HintRule {
        id: "java-version-mismatch",
        title: "JDK / 字节码版本不匹配",
        detail: "编译目标版本高于当前 JVM，或 Maven/Gradle 使用了不同的 JDK。",
        suggestions: &[
            "运行 java -version、javac -version、mvn -v 检查 JDK 版本是否一致",
            "调整 JAVA_HOME 指向 JDK 17/21，或修改 pom.xml / build.gradle 的 source/target 版本",
        ],
        groups: &[&["unsupportedclassversionerror"], &["invalid target release"], &["invalid source release"], &["class file version"]],
    },
    HintRule {
        id: "dotnet-sdk-or-package",
        title: ".NET SDK、目标框架或 NuGet 依赖问题",
        detail: "dotnet 找不到 SDK、目标框架或 NuGet 包，可能是 SDK 版本/项目目标框架不匹配或未还原依赖。",
        suggestions: &[
            "执行 dotnet --info 查看已安装 SDK；运行 dotnet restore 还原依赖",
            "检查 .csproj 的 TargetFramework 是否与本机 SDK 匹配；离线/私有源请检查 NuGet.config",
        ],
        groups: &[
            &["msb1009"],
            &["msb4236"],
            &["the sdk 'microsoft.net.sdk"],
            &["framework 'microsoft.netcore.app'"],
            &["nu1101"],
            &["project file does not exist"],
        ],
    },
    HintRule {
        id: "cpp-linker",
        title: "C/C++ 链接失败",
        detail: "链接器找不到符号或库，通常是缺少链接库、源文件未加入目标或架构/ABI 不一致。",
        suggestions: &[
            "检查 CMakeLists.txt 的 target_link_libraries / add_executable 是否包含全部源文件与库",
            "确认编译器架构一致（x64 与 x86 不要混用），并检查库目录与库名",
        ],
        groups: &[&["undefined reference"], &["unresolved external symbol"], &["ld returned"], &["linker command failed"]],
    },
    HintRule {
        id: "cpp-header-missing",
        title: "C/C++ 头文件或依赖缺失",
        detail: "编译器找不到 include 文件，通常是依赖未安装或 include 目录未配置。",
        suggestions: &[
            "在 CMakeLists.txt 中用 target_include_directories 添加头文件目录",
            "确认第三方库已安装（vcpkg / conan / 系统包管理器）且路径正确",
        ],
        groups: &[
            &["fatal error:", "no such file or directory"],
            &["fatal error:", "cannot open include file"],
        ],
    },
    HintRule {
        id: "go-module",
        title: "Go 模块或依赖问题",
        detail: "Go 找不到模块、依赖包或 go.sum 校验条目。",
        suggestions: &[
            "在 go.mod 所在目录执行 go mod tidy 和 go mod download",
            "确认当前目录在模块内（go env GOMOD），Go 1.16+ 默认使用 module 模式",
        ],
        groups: &[&["no required module provides package"], &["cannot find main module"], &["missing go.sum entry"], &["go: updates to go.mod needed"]],
    },
    HintRule {
        id: "ruby-gem",
        title: "Ruby gem / Bundler 依赖问题",
        detail: "Ruby 找不到 gem 或 LoadError，通常是 bundle install 未执行或 Ruby 版本不匹配。",
        suggestions: &[
            "在项目目录执行 bundle install；使用 bundle exec 运行项目命令",
            "检查 .ruby-version / Gemfile 的 Ruby 版本要求与本机 ruby -v 是否一致",
        ],
        groups: &[&["could not find gem"], &["bundler::gemnotfound"], &["loaderror"], &["cannot load such file"]],
    },
    HintRule {
        id: "php-dependency",
        title: "PHP 依赖或自动加载问题",
        detail: "PHP 找不到 vendor 自动加载文件或类，通常是 composer install / dump-autoload 未执行。",
        suggestions: &[
            "执行 composer install；新增类后执行 composer dump-autoload",
            "检查 PHP 扩展（如 pdo_mysql、mbstring）与 composer.json 的 php 版本约束",
        ],
        groups: &[&["failed opening required"], &["fatal error:", "uncaught"], &["fatal error:", "class not found"], &["could not find package"]],
    },
    HintRule {
        id: "command-not-found",
        title: "命令或运行时未安装 / 不在 PATH",
        detail: "系统找不到要执行的命令，通常是工具链未安装、未加入 PATH 或需要在新的终端/应用进程中重试。",
        suggestions: &[
            "调用 polyglot action=detect 查看本机已安装的运行时与编译器",
            "安装对应工具链并加入 PATH 后，重新启动 boundlss 再运行",
        ],
        groups: &[
            &["command not found"],
            &["不是内部或外部命令"],
            &["is not recognized as an internal or external command"],
            &["无法将", "项识别为"],
            &["no such file or directory", "cmd"],
        ],
    },
    HintRule {
        id: "permission-denied",
        title: "文件或进程权限被拒绝",
        detail: "命令没有权限访问目标文件/目录，或文件被其他进程占用。",
        suggestions: &[
            "检查文件/目录权限以及是否被其他程序占用（Windows 可用 handle/资源监视器排查）",
            "避免在受保护目录直接执行；写入工作区目录或使用合适权限重试",
        ],
        groups: &[&["permission denied"], &["eacces"], &["access is denied"], &["拒绝访问"], &["being used by another process"]],
    },
    HintRule {
        id: "path-or-file-missing",
        title: "路径或入口文件不存在",
        detail: "工作目录、脚本入口或引用路径不存在。",
        suggestions: &[
            "用 fs_list 确认工作区目录与入口文件是否存在，传入正确的 cwd",
            "检查命令中的相对路径与文件名大小写",
        ],
        groups: &[
            &["could not find a part of the path"],
            &["cannot find the path specified"],
            &["enoent"],
            &["系统找不到指定的路径"],
            &["系统找不到指定的文件"],
            &["no such file or directory"],
        ],
    },
    HintRule {
        id: "syntax-or-compile-error",
        title: "语法或编译错误",
        detail: "源码存在语法/编译错误；通常应先修复第一个报错，后续报错可能由它级联产生。",
        suggestions: &[
            "从输出中定位第一个 file:line 报错并修复，再重新构建/运行",
            "用 fs_read 查看报错行附近代码，确认括号、类型与导入是否完整",
        ],
        groups: &[&["syntaxerror"], &["compilation error"], &["error cs"], &["compile error"], &["unexpected token"], &["error[e"]],
    },
    HintRule {
        id: "test-failure",
        title: "测试断言失败",
        detail: "测试运行到了断言并失败，说明实现结果与测试契约不一致。",
        suggestions: &[
            "阅读首个失败测试的断言与实际值，确认是契约发生变化还是实现缺陷",
            "修复后用同一测试命令复验；需要保留失败证据时使用 diagnose baseline / verify",
        ],
        groups: &[&["assertionerror"], &["test failed"], &["some tests failed"], &["tests failed"]],
    },
];

fn lower_text(s: &str) -> String {
    s.to_lowercase()
}

fn build_error_hints(output: &str, timed_out: bool, exit_code: i64, static_only: bool) -> Vec<Json> {
    let low = lower_text(output);
    let lines: Vec<&str> = output.lines().collect();
    let mut out: Vec<Json> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();

    let add_hint = |id: &str,
                        title: &str,
                        detail: &str,
                        suggestions: &[&str],
                        evidence: Vec<String>,
                        out: &mut Vec<Json>,
                        seen: &mut BTreeSet<String>| {
        if !seen.insert(id.to_string()) {
            return;
        }
        out.push(Json::obj(vec![
            ("id", jstr(id)),
            ("title", jstr(title)),
            ("detail", jstr(detail)),
            ("suggestions", jarr_str(&suggestions.iter().map(|s| s.to_string()).collect::<Vec<_>>())),
            ("evidence", jarr_str(&evidence)),
        ]));
    };

    if timed_out {
        add_hint(
            "command-timeout",
            "命令执行超时",
            "命令在超时时间内未结束，可能卡在交互输入、网络等待、死循环或长时间构建。",
            &[
                "增大 timeout_ms（上限 60000）或把构建/安装/测试拆成多步执行",
                "检查程序是否等待交互输入/端口占用，或先运行更小的子命令验证",
            ],
            vec![],
            &mut out,
            &mut seen,
        );
    }

    for rule in HINT_RULES {
        let mut matched_group: Option<&[&str]> = None;
        for group in rule.groups {
            if group.iter().all(|needle| low.contains(needle)) {
                matched_group = Some(group);
                break;
            }
        }
        let Some(group) = matched_group else { continue };
        let mut evidence: Vec<String> = Vec::new();
        let probe_needle = group.iter().min_by_key(|n| n.len()).copied().unwrap_or("");
        for ln in &lines {
            if lower_text(ln).contains(probe_needle) && !ln.trim().is_empty() {
                let item = flatten_line(ln, 220);
                if !evidence.contains(&item) {
                    evidence.push(item);
                }
                if evidence.len() >= 3 {
                    break;
                }
            }
        }
        add_hint(
            rule.id,
            rule.title,
            rule.detail,
            rule.suggestions,
            evidence,
            &mut out,
            &mut seen,
        );
    }

    if out.is_empty() && !timed_out && !static_only && exit_code != 0 {
        add_hint(
            "unclassified-nonzero-exit",
            "命令以非零退出码结束，但未匹配已知报错模式",
            "输出中没有命中内置的跨语言错误特征；需要结合源码与完整日志继续定位。",
            &[
                "保留 stdout/stderr，用 fs_search / fs_read 沿失败入口向下追踪",
                "需要失败指纹与修复复验时，调用 diagnose action=baseline 并传入同一 command",
            ],
            vec![],
            &mut out,
            &mut seen,
        );
    }
    if out.is_empty() && static_only && !output.trim().is_empty() {
        add_hint(
            "unclassified-error",
            "报错文本未匹配已知模式",
            "提供的错误文本没有命中内置规则，请结合项目分析与完整日志继续定位。",
            &["检查完整堆栈的首个异常行与 file:line 位置", "必要时传入 command 或 task 让平台实际运行并捕获输出"],
            vec![],
            &mut out,
            &mut seen,
        );
    }
    out
}

fn first_hint_category(hints: &[Json]) -> String {
    hints
        .first()
        .map(|h| h.str_field("id"))
        .filter(|s| !s.is_empty())
        .unwrap_or_default()
}

fn hints_text(hints: &[Json]) -> Vec<String> {
    let mut lines: Vec<String> = Vec::new();
    for h in hints {
        lines.push(format!("- [{}] {}", h.str_field("id"), h.str_field("title")));
        let detail = h.str_field("detail");
        if !detail.is_empty() {
            lines.push(format!("  {}", detail));
        }
        if let Some(Json::Arr(list)) = h.get("suggestions") {
            for s in list {
                if let Json::Str(text) = s {
                    lines.push(format!("  · {}", text));
                }
            }
        }
    }
    lines
}

// ---------------------------------------------------------------------------
// 动作实现
// ---------------------------------------------------------------------------

fn resolve_cwd(p: &Json) -> Result<String, Json> {
    let workspace_root = p.str_field("workspaceRoot").trim().to_string();
    let raw_cwd = p.str_field("cwd").trim().to_string();
    let cwd = if !raw_cwd.is_empty() {
        server::resolve_path_for_mode(&raw_cwd, &workspace_root)
    } else if !workspace_root.is_empty() {
        server::resolve_path_for_mode(&workspace_root, "")
    } else {
        String::new()
    };
    if cwd.is_empty() || !Path::new(&cwd).is_dir() {
        let shown = if cwd.is_empty() { raw_cwd.as_str() } else { cwd.as_str() };
        return Err(err_json(
            "INVALID_ARGS",
            &format!(
                "项目目录不存在或未指定：{}（请传入 cwd，并先在当前工作区设置文件夹）",
                shown
            ),
        ));
    }
    Ok(cwd)
}

const TASKS: [&str; 5] = ["install", "build", "run", "test", "lint"];

pub fn execute(p: &Json, cancel: Option<&AtomicBool>) -> Result<Json, String> {
    let action = p.str_field("action").trim().to_ascii_lowercase();
    let action = if action.is_empty() { "analyze".to_string() } else { action };
    if !matches!(action.as_str(), "detect" | "analyze" | "run" | "troubleshoot") {
        return Ok(err_json(
            "INVALID_ARGS",
            &format!("不支持的多语言动作：{}（可用 detect / analyze / run / troubleshoot）", action),
        ));
    }
    if let Some(flag) = cancel {
        if flag.load(Ordering::SeqCst) {
            return Ok(err_json("CANCELLED", "任务已取消"));
        }
    }
    match action.as_str() {
        "detect" => {
            let rts = detect_runtimes(true);
            Ok(detect_json(&rts))
        }
        "analyze" => {
            let cwd = match resolve_cwd(p) {
                Ok(v) => v,
                Err(e) => return Ok(e),
            };
            let analysis = build_analysis(&cwd, true);
            Ok(analysis.to_json())
        }
        "run" => Ok(run_action(p, cancel)),
        "troubleshoot" => Ok(troubleshoot_action(p, cancel)),
        _ => Ok(err_json("INVALID_ARGS", "不支持的多语言动作")),
    }
}

fn run_action(p: &Json, cancel: Option<&AtomicBool>) -> Json {
    let cwd = match resolve_cwd(p) {
        Ok(v) => v,
        Err(e) => return e,
    };
    let task = p.str_field("task").trim().to_ascii_lowercase();
    if !task.is_empty() && !TASKS.contains(&task.as_str()) {
        return err_json(
            "INVALID_ARGS",
            &format!("task 仅支持 {}；收到：{}", TASKS.join(" / "), task),
        );
    }
    let explicit_command = p.str_field("command").trim().to_string();
    if explicit_command.is_empty() && task.is_empty() {
        return err_json("INVALID_ARGS", "run 需要传入 command，或传入 task（install / build / run / test / lint）由平台自动选择推荐命令");
    }
    // 显式传入 command 时只做轻量探测（不必启动版本子进程）；按 task 自动选命令时需要完整工具链判断。
    let need_full_probe = explicit_command.is_empty();
    let analysis = build_analysis(&cwd, need_full_probe);
    let language_filter = p.str_field("language").trim().to_string();
    let (command, resolved_from_task, lang) = if !explicit_command.is_empty() {
        let lang = if !language_filter.is_empty() {
            normalize_language_filter(&language_filter)
        } else {
            analysis.primary().map(|pl| pl.language.clone()).unwrap_or_default()
        };
        (explicit_command, false, lang)
    } else {
        match resolve_task_command(&analysis, &task, &language_filter) {
            Ok((cmd, lang)) => (cmd, true, lang),
            Err(msg) => return err_json("INVALID_ARGS", &msg),
        }
    };
    if let Some(flag) = cancel {
        if flag.load(Ordering::SeqCst) {
            return err_json("CANCELLED", "任务已取消");
        }
    }
    let exec = execute_payload(p, &cwd, &command, cancel);
    if !exec.bool_field("ok") {
        return exec;
    }
    let exit_code = exec.int_field("exitCode", -1);
    let timed_out = exec.bool_field("timedOut");
    let stdout = exec.str_field("stdout");
    let stderr = exec.str_field("stderr");
    let duration_ms = exec.int_field("durationMs", 0);
    let combined = format!("{}\n{}", stdout, stderr);
    let hints = if exit_code != 0 || timed_out {
        build_error_hints(&combined, timed_out, exit_code, false)
    } else {
        Vec::new()
    };
    let likely = if exit_code == 0 && !timed_out {
        "passed".to_string()
    } else {
        let h = first_hint_category(&hints);
        if h.is_empty() { "nonzero-exit".to_string() } else { h }
    };
    let mut lines: Vec<String> = Vec::new();
    lines.push(format!(
        "多语言运行 · {} · 目录 {}",
        if lang.is_empty() { "未知语言".to_string() } else { language_display(&lang).to_string() },
        cwd
    ));
    lines.push(format!(
        "命令：{}{}",
        command,
        if resolved_from_task { format!("（由 task={} 自动解析）", task) } else { String::new() }
    ));
    lines.push(format!(
        "结果：exit={}{} · 耗时 {} ms",
        exit_code,
        if timed_out { " · 超时终止" } else { "" },
        duration_ms
    ));
    if !stdout.trim().is_empty() {
        lines.push(format!("stdout：\n{}", cap_chars(stdout.trim(), 4000)));
    }
    if !stderr.trim().is_empty() {
        lines.push(format!("stderr：\n{}", cap_chars(stderr.trim(), 4000)));
    }
    if !hints.is_empty() {
        lines.push("排障提示：".to_string());
        lines.extend(hints_text(&hints));
    }
    if exit_code == 0 && !timed_out {
        lines.push("命令已通过。".to_string());
    } else {
        lines.push("下一步：可调用 polyglot action=troubleshoot（传同一 command）获取跨语言排障建议，或用 diagnose baseline 保留失败证据后修复。".to_string());
    }
    let warnings = analysis
        .warnings
        .iter()
        .map(|s| Json::Str(s.clone()))
        .collect::<Vec<_>>();
    let cmd_json = analysis
        .primary()
        .map(|pl| commands_json(&pl.commands))
        .unwrap_or_else(|| Json::obj(vec![]));
    ok_obj(vec![
        ("action", jstr("run")),
        ("cwd", jstr(&cwd)),
        ("task", jstr(&task)),
        ("command", jstr(&command)),
        ("resolvedFromTask", Json::Bool(resolved_from_task)),
        ("language", jstr(&lang)),
        ("primaryLanguage", jstr(analysis.primary().map(|pl| pl.language.clone()).unwrap_or_default())),
        ("commands", cmd_json),
        ("exitCode", Json::Num(exit_code as f64)),
        ("timedOut", Json::Bool(timed_out)),
        ("cancelled", Json::Bool(false)),
        ("durationMs", Json::Num(duration_ms as f64)),
        ("stdout", jstr(cap_chars(&stdout, 12000))),
        ("stderr", jstr(cap_chars(&stderr, 12000))),
        ("likelyCategory", jstr(&likely)),
        ("hints", Json::Arr(hints)),
        ("warnings", Json::Arr(warnings)),
        ("text", jstr(lines.join("\n"))),
    ])
}

fn troubleshoot_action(p: &Json, cancel: Option<&AtomicBool>) -> Json {
    let cwd = match resolve_cwd(p) {
        Ok(v) => v,
        Err(e) => return e,
    };
    let task = p.str_field("task").trim().to_ascii_lowercase();
    if !task.is_empty() && !TASKS.contains(&task.as_str()) {
        return err_json(
            "INVALID_ARGS",
            &format!("task 仅支持 {}；收到：{}", TASKS.join(" / "), task),
        );
    }
    let explicit_command = p.str_field("command").trim().to_string();
    let error_text = cap_chars(p.str_field("error").trim(), 12000);
    let analysis = build_analysis(&cwd, true);
    let static_only = explicit_command.is_empty() && task.is_empty();
    let language_filter = p.str_field("language").trim().to_string();
    let mut executed = false;
    let mut resolved_from_task = false;
    let mut command = explicit_command.clone();
    let mut lang = analysis.primary().map(|pl| pl.language.clone()).unwrap_or_default();
    if !language_filter.is_empty() {
        lang = normalize_language_filter(&language_filter);
    }
    let mut exit_code: i64 = 0;
    let mut timed_out = false;
    let mut duration_ms: i64 = 0;
    let mut stdout = String::new();
    let mut stderr = String::new();
    let mut exec_error: Option<String> = None;

    if !static_only {
        if command.is_empty() {
            match resolve_task_command(&analysis, &task, &language_filter) {
                Ok((cmd, l)) => {
                    command = cmd;
                    resolved_from_task = true;
                    lang = l;
                }
                Err(msg) => return err_json("INVALID_ARGS", &msg),
            }
        }
        if let Some(flag) = cancel {
            if flag.load(Ordering::SeqCst) {
                return err_json("CANCELLED", "任务已取消");
            }
        }
        let exec = execute_payload(p, &cwd, &command, cancel);
        if !exec.bool_field("ok") {
            return exec;
        }
        executed = true;
        exit_code = exec.int_field("exitCode", -1);
        timed_out = exec.bool_field("timedOut");
        duration_ms = exec.int_field("durationMs", 0);
        stdout = exec.str_field("stdout");
        stderr = exec.str_field("stderr");
        exec_error = None;
    }

    let combined = format!(
        "{}\n{}\n{}",
        error_text,
        stdout,
        stderr
    );
    let hints = build_error_hints(
        &combined,
        timed_out,
        exit_code,
        static_only || (exit_code == 0 && error_text.trim().is_empty() && !timed_out),
    );
    let likely = if executed && exit_code == 0 && !timed_out && hints.is_empty() {
        "passed".to_string()
    } else {
        let h = first_hint_category(&hints);
        if !h.is_empty() {
            h
        } else if static_only && combined.trim().is_empty() {
            "static-analysis".to_string()
        } else if executed && exit_code == 0 && !timed_out {
            "passed".to_string()
        } else {
            "unclassified".to_string()
        }
    };
    let mut lines: Vec<String> = Vec::new();
    lines.push(format!(
        "多语言排障 · {} · 目录 {}",
        if lang.is_empty() { "未知语言".to_string() } else { language_display(&lang).to_string() },
        cwd
    ));
    let primary_label = analysis.primary().map(|pl| pl.label.clone()).unwrap_or_else(|| "未识别".to_string());
    lines.push(format!(
        "项目：{} · 主语言 {} · 工具链 {}/{} 可用",
        analysis.project_name,
        primary_label,
        analysis.toolchain.iter().filter(|t| t.bool_field("available")).count(),
        analysis.toolchain.len()
    ));
    if !analysis.warnings.is_empty() {
        lines.push("工具链缺口：".to_string());
        for w in &analysis.warnings {
            lines.push(format!("- {}", w));
        }
    }
    if static_only {
        lines.push("未传入 command / task：已执行项目与工具链静态排查。".to_string());
    } else {
        lines.push(format!(
            "命令：{}{}",
            command,
            if resolved_from_task { format!("（由 task={} 自动解析）", task) } else { String::new() }
        ));
        lines.push(format!(
            "结果：exit={}{} · 耗时 {} ms",
            exit_code,
            if timed_out { " · 超时终止" } else { "" },
            duration_ms
        ));
    }
    if !error_text.is_empty() {
        lines.push(format!("输入报错文本：\n{}", cap_chars(&error_text, 2000)));
    }
    if !stdout.trim().is_empty() {
        lines.push(format!("stdout：\n{}", cap_chars(stdout.trim(), 3500)));
    }
    if !stderr.trim().is_empty() {
        lines.push(format!("stderr：\n{}", cap_chars(stderr.trim(), 3500)));
    }
    if !hints.is_empty() {
        lines.push("排查结论与建议：".to_string());
        lines.extend(hints_text(&hints));
    } else if likely == "passed" {
        lines.push("命令已通过，未从输出中发现问题。".to_string());
    } else if likely == "static-analysis" {
        lines.push("静态分析未发现具体报错；可传入 command、task 或 error 文本继续排查。".to_string());
    } else {
        lines.push("未匹配到内置报错规则；请结合完整日志与项目分析继续定位。".to_string());
    }
    lines.push(
        "下一步：按建议修复后，用同一 action=troubleshoot 复验；需要保留失败证据与指纹时改用 diagnose action=baseline / verify。"
            .to_string(),
    );

    let primary = analysis.primary();
    let commands = primary.map(|pl| commands_json(&pl.commands)).unwrap_or_else(|| Json::obj(vec![]));
    let entrypoints = primary.map(|pl| jarr_str(&pl.entrypoints)).unwrap_or(Json::Arr(vec![]));
    let frameworks = primary.map(|pl| jarr_str(&pl.frameworks)).unwrap_or(Json::Arr(vec![]));
    let mut items: Vec<(&str, Json)> = vec![
        ("action", jstr("troubleshoot")),
        ("cwd", jstr(&cwd)),
        ("executed", Json::Bool(executed)),
        ("staticOnly", Json::Bool(static_only)),
        ("task", jstr(&task)),
        ("command", jstr(&command)),
        ("resolvedFromTask", Json::Bool(resolved_from_task)),
        ("language", jstr(&lang)),
        ("primaryLanguage", jstr(primary.map(|pl| pl.language.clone()).unwrap_or_default())),
        ("primaryLanguageLabel", jstr(primary_label)),
        ("entrypoints", entrypoints),
        ("frameworks", frameworks),
        ("commands", commands),
        ("exitCode", Json::Num(exit_code as f64)),
        ("timedOut", Json::Bool(timed_out)),
        ("durationMs", Json::Num(duration_ms as f64)),
        ("stdout", jstr(cap_chars(&stdout, 12000))),
        ("stderr", jstr(cap_chars(&stderr, 12000))),
        ("likelyCategory", jstr(&likely)),
        ("hints", Json::Arr(hints)),
        ("toolchain", Json::Arr(analysis.toolchain.clone())),
        ("warnings", Json::Arr(analysis.warnings.iter().map(|s| Json::Str(s.clone())).collect())),
        ("text", jstr(lines.join("\n"))),
    ];
    if let Some(err) = &exec_error {
        items.push(("spawnError", jstr(err)));
    } else {
        items.push(("spawnError", Json::Null));
    }
    let _ = &analysis.runtimes;
    let _ = &analysis.scan_files;
    ok_obj(items)
}