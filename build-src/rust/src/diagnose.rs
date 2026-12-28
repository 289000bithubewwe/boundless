//! Native Rust diagnosis baseline harness for the `coding-diagnose-fix` core capability.
//!
//! It gives the model deterministic failure evidence instead of relying on memory:
//!   * captures git HEAD / branch / dirty status / diff stat as the change baseline;
//!   * optionally runs a reproduction/test command through the same PowerShell runner
//!     used by `run_command` (same timeout, cancellation and process-tree cleanup);
//!   * computes a stable fingerprint over exit code + stdout + stderr;
//!   * saves a JSON evidence artifact for later verification/audit.
//!
//! `baseline` records before a fix; `verify` records after a fix and compares against
//! the supplied `baseline_fingerprint`.

use crate::json::{self, Json};
use crate::server;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::AtomicBool;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

#[cfg(windows)]
use std::os::windows::process::CommandExt;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn ok_obj(items: Vec<(&str, Json)>) -> Json {
    let mut out = vec![("ok", Json::Bool(true))];
    out.extend(items);
    Json::obj(out)
}

fn err_json(code: &str, message: &str) -> Json {
    Json::obj(vec![
        ("ok", Json::Bool(false)),
        ("code", Json::Str(code.to_string())),
        ("error", Json::Str(message.to_string())),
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

fn run_git(cwd: &str, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().map_err(|e| format!("无法运行 git：{}", e))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!("git {} 失败：{}", args.join(" "), err.trim()));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim_end().to_string())
}

fn git_info(cwd: &str) -> Json {
    let check = run_git(cwd, &["rev-parse", "--is-inside-work-tree"]);
    let available = matches!(&check, Ok(s) if s.trim() == "true");
    if !available {
        return Json::obj(vec![
            ("available", Json::Bool(false)),
            ("note", Json::Str("当前目录不是 git 仓库或未安装 git；仍会保留命令复现结果。".to_string())),
        ]);
    }
    let head = run_git(cwd, &["rev-parse", "--short", "HEAD"]).unwrap_or_default();
    let branch = run_git(cwd, &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap_or_default();
    let status = run_git(cwd, &["status", "--porcelain"]).unwrap_or_default();
    let diff_stat = run_git(cwd, &["diff", "--stat"]).unwrap_or_default();
    let staged_stat = run_git(cwd, &["diff", "--cached", "--stat"]).unwrap_or_default();
    let dirty = !status.trim().is_empty();
    Json::obj(vec![
        ("available", Json::Bool(true)),
        ("head", Json::Str(head)),
        ("branch", Json::Str(branch)),
        ("dirty", Json::Bool(dirty)),
        ("status", Json::Str(cap_chars(&status, 4000))),
        ("diffStat", Json::Str(cap_chars(&diff_stat, 4000))),
        ("stagedStat", Json::Str(cap_chars(&staged_stat, 4000))),
    ])
}

fn fnv1a64(parts: &[&str]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for part in parts {
        for &b in part.as_bytes() {
            hash ^= b as u64;
            hash = hash.wrapping_mul(0x0000_0100_0000_01B3);
        }
        hash ^= 0xff;
        hash = hash.wrapping_mul(0x0000_0100_0000_01B3);
    }
    format!("{:016x}", hash)
}

fn diagnose_dir() -> PathBuf {
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            return PathBuf::from(local).join("boundlss").join("diagnose");
        }
    }
    std::env::temp_dir().join("boundlss").join("diagnose")
}

fn str_of(v: &Json, key: &str) -> String {
    v.str_field(key)
}

pub fn execute(p: &Json, cancel: Option<&AtomicBool>) -> Result<Json, String> {
    let action = {
        let a = p.str_field("action").trim().to_ascii_lowercase();
        if a.is_empty() { "baseline".to_string() } else { a }
    };
    if !matches!(action.as_str(), "baseline" | "verify") {
        return Ok(err_json(
            "INVALID_ARGS",
            &format!("不支持的诊断动作：{}（可用 baseline / verify）", action),
        ));
    }
    if let Some(flag) = cancel {
        if flag.load(std::sync::atomic::Ordering::SeqCst) {
            return Ok(err_json("CANCELLED", "任务已取消"));
        }
    }

    let workspace_root = p.str_field("workspaceRoot").trim().to_string();
    let raw_cwd = p.str_field("cwd").trim().to_string();
    let cwd = if !raw_cwd.is_empty() {
        server::resolve_path_for_mode(&raw_cwd, &workspace_root)
    } else if !workspace_root.is_empty() {
        server::resolve_path_for_mode(&workspace_root, "")
    } else {
        String::new()
    };
    if cwd.is_empty() || !std::path::Path::new(&cwd).is_dir() {
        return Ok(err_json(
            "INVALID_ARGS",
            &format!("诊断工作目录不存在或未指定：{}（请传入 cwd，并先在当前工作区设置文件夹）", if cwd.is_empty() { raw_cwd.as_str() } else { cwd.as_str() }),
        ));
    }

    let command = p.str_field("command").trim().to_string();
    let git = git_info(&cwd);
    let mut execution = Json::obj(vec![("ran", Json::Bool(false))]);
    let mut exit_code: i64 = 0;
    let mut timed_out = false;
    let mut cancelled = false;
    let mut spawn_error: Option<String> = None;
    let mut stdout = String::new();
    let mut stderr = String::new();
    let mut duration_ms: i64 = 0;

    if !command.is_empty() {
        let mut req: Vec<(&str, Json)> = Vec::new();
        let mode = p.str_field("mode");
        if !mode.trim().is_empty() {
            req.push(("mode", Json::Str(mode)));
        }
        req.push(("command", Json::Str(command.clone())));
        req.push(("cwd", Json::Str(cwd.clone())));
        let timeout_ms = p.int_field("timeoutMs", 0);
        if timeout_ms > 0 {
            req.push(("timeoutMs", Json::Num(timeout_ms as f64)));
        }
        let start = Instant::now();
        match server::exec_command_cancel(&Json::obj(req), cancel) {
            Ok(res) => {
                duration_ms = start.elapsed().as_millis() as i64;
                if !res.bool_field("ok") {
                    let err = res.str_field("error");
                    spawn_error = Some(if err.is_empty() { "命令执行器返回失败".to_string() } else { err });
                } else {
                    exit_code = res.int_field("exitCode", -1);
                    timed_out = res.bool_field("timedOut");
                    cancelled = res.bool_field("cancelled");
                    stdout = res.str_field("stdout");
                    stderr = res.str_field("stderr");
                }
            }
            Err(err) => {
                duration_ms = start.elapsed().as_millis() as i64;
                spawn_error = Some(err);
            }
        }
        execution = Json::obj(vec![
            ("ran", Json::Bool(true)),
            ("exitCode", Json::Num(exit_code as f64)),
            ("timedOut", Json::Bool(timed_out)),
            ("cancelled", Json::Bool(cancelled)),
            ("durationMs", Json::Num(duration_ms as f64)),
            ("stdout", Json::Str(cap_chars(&stdout, 12000))),
            ("stderr", Json::Str(cap_chars(&stderr, 12000))),
            (
                "spawnError",
                if let Some(e) = &spawn_error { Json::Str(e.clone()) } else { Json::Null },
            ),
        ]);
    }

    if cancelled {
        return Ok(err_json("CANCELLED", "复现命令已取消"));
    }

    let fingerprint = if command.is_empty() {
        fnv1a64(&[
            "static-only",
            &git.str_field("head"),
            &git.str_field("status"),
            &git.str_field("diffStat"),
        ])
    } else if let Some(err) = &spawn_error {
        fnv1a64(&["spawn-error", &command, err])
    } else {
        let exit_s = exit_code.to_string();
        let timeout_s = if timed_out { "1" } else { "0" };
        fnv1a64(&[&command, &exit_s, timeout_s, &stdout, &stderr])
    };

    let classification = if command.is_empty() {
        "baseline-only"
    } else if spawn_error.is_some() {
        "environment-error"
    } else if timed_out {
        "timeout"
    } else if exit_code == 0 {
        "passed"
    } else {
        "reproduced"
    };
    let failure_observed = matches!(classification, "reproduced" | "timeout" | "environment-error");

    let expected_raw = {
        let a = p.str_field("baseline_fingerprint");
        if a.trim().is_empty() { p.str_field("baselineFingerprint") } else { a }
    };
    let expected = expected_raw.trim().to_string();
    let matches_baseline: Option<bool> = if expected.is_empty() {
        None
    } else {
        Some(expected.eq_ignore_ascii_case(&fingerprint))
    };

    let millis = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let label = p.str_field("label").trim().to_string();
    let dir = diagnose_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建诊断证据目录 {}：{}", dir.display(), e))?;
    let artifact_path = dir.join(format!("diagnose-{}-{}.json", action, millis));
    let mut artifact_pairs: Vec<(&str, Json)> = vec![
        ("action", Json::Str(action.clone())),
        ("label", Json::Str(label.clone())),
        ("cwd", Json::Str(cwd.clone())),
        ("command", Json::Str(command.clone())),
        ("fingerprint", Json::Str(fingerprint.clone())),
        ("classification", Json::Str(classification.to_string())),
        ("failureObserved", Json::Bool(failure_observed)),
        ("git", git.clone()),
        ("execution", execution.clone()),
        ("timestamp", Json::Num(millis as f64)),
    ];
    if let Some(m) = matches_baseline {
        artifact_pairs.push(("baselineFingerprint", Json::Str(expected.clone())));
        artifact_pairs.push(("matchesBaseline", Json::Bool(m)));
    }
    let artifact_json = Json::obj(artifact_pairs);
    std::fs::write(&artifact_path, json::to_string(&artifact_json))
        .map_err(|e| format!("写入诊断证据失败 {}：{}", artifact_path.display(), e))?;
    let artifact_path_s = artifact_path.to_string_lossy().to_string();

    let mut lines: Vec<String> = Vec::new();
    lines.push(format!(
        "诊断{} · 目录 {}",
        if action == "verify" { "复验" } else { "基线" },
        cwd
    ));
    if !label.is_empty() {
        lines.push(format!("标签：{}", label));
    }
    if git.bool_field("available") {
        lines.push(format!(
            "Git：{} @ {} · {}",
            if git.str_field("branch").is_empty() { "HEAD".to_string() } else { git.str_field("branch") },
            git.str_field("head"),
            if git.bool_field("dirty") { "工作区有未提交改动" } else { "工作区干净" }
        ));
        let status = git.str_field("status");
        if !status.trim().is_empty() {
            lines.push(format!("改动：\n{}", status));
        }
    } else {
        lines.push("Git：不可用（非 git 仓库或未安装 git）".to_string());
    }
    if command.is_empty() {
        lines.push("未提供 command：仅记录静态基线（如需失败证据，请传入复现命令或测试命令）。".to_string());
    } else if let Some(err) = &spawn_error {
        lines.push(format!("复现命令无法执行：{}", err));
    } else {
        lines.push(format!(
            "复现命令：{}\n结果：exit={} {}耗时 {} ms",
            command,
            exit_code,
            if timed_out { "超时终止 · " } else { "" },
            duration_ms
        ));
        let out_s = cap_chars(stdout.trim(), 4000);
        if !out_s.is_empty() {
            lines.push(format!("stdout：\n{}", out_s));
        } else {
            lines.push("stdout：（空）".to_string());
        }
        let err_s = cap_chars(stderr.trim(), 4000);
        if !err_s.is_empty() {
            lines.push(format!("stderr：\n{}", err_s));
        } else {
            lines.push("stderr：（空）".to_string());
        }
    }
    lines.push(format!("指纹：{}", fingerprint));
    lines.push(format!(
        "分类：{}（{}）",
        classification,
        match classification {
            "reproduced" => "复现失败，保留该证据作为修复前基线",
            "timeout" => "复现超时，保留超时证据并检查阻塞点",
            "environment-error" => "环境/入口错误，先修复环境或调用方式",
            "passed" => "命令通过",
            _ => "仅静态基线",
        }
    ));
    if let Some(m) = matches_baseline {
        lines.push(format!(
            "与基线比对：{}（{}）",
            if m { "指纹一致，失败特征仍在" } else { "指纹已变化" },
            expected
        ));
    }
    lines.push(format!("证据文件：{}", artifact_path_s));
    lines.push(
        "下一步：沿执行路径定位第一个有证据的分叉；修复后用 action=verify 并传入 baseline_fingerprint 与同一 command 复验。"
            .to_string(),
    );

    let mut out = vec![
        ("ok", Json::Bool(true)),
        ("action", Json::Str(action)),
        ("cwd", Json::Str(cwd)),
        ("command", Json::Str(command)),
        ("fingerprint", Json::Str(fingerprint)),
        ("classification", Json::Str(classification.to_string())),
        ("failureObserved", Json::Bool(failure_observed)),
        ("git", git),
        ("execution", execution),
        ("path", Json::Str(artifact_path_s)),
        ("text", Json::Str(lines.join("\n"))),
    ];
    if let Some(m) = matches_baseline {
        out.push(("baselineFingerprint", Json::Str(expected)));
        out.push(("matchesBaseline", Json::Bool(m)));
    }
    let _ = str_of;
    Ok(ok_obj(out))
}