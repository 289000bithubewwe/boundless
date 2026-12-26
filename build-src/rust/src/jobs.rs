//! JobCenter: durable-in-process task registry for every tool execution.
//! States: queued / running / waiting_approval / succeeded / failed / cancelled.

use crate::audit;
use crate::events::{self, iso_from_ms};
use crate::json::{self, Json};
use crate::win;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

pub const MAX_JOBS: usize = 160;
pub const MAX_LOGS: usize = 140;
pub const MAX_LOG_CHARS: usize = 1800;

static ID_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug)]
pub struct JobSpec {
    pub id: String,
    pub tool: String,
    pub source: String,
    pub title: String,
    pub mode: String,
    pub session_id: String,
    pub args: Json,
    pub descriptor: Option<Json>,
    pub reviewed: bool,
    pub approval_mode: String,
    pub approval_state: String,
    pub approval_note: String,
}

impl JobSpec {
    pub fn new(tool: &str, source: &str, title: &str, mode: &str, session_id: &str, args: Json) -> JobSpec {
        JobSpec {
            id: String::new(),
            tool: tool.to_string(),
            source: source.to_string(),
            title: title.to_string(),
            mode: mode.to_string(),
            session_id: session_id.to_string(),
            args,
            descriptor: None,
            reviewed: false,
            approval_mode: "auto".to_string(),
            approval_state: String::new(),
            approval_note: String::new(),
        }
    }
}

#[derive(Clone)]
pub struct JobHandle {
    pub id: String,
    pub cancel: Arc<AtomicBool>,
}

pub struct JobFinish {
    pub state: String,
    pub code: String,
    pub error: String,
    pub result: Option<Json>,
    pub summary: String,
}

impl JobFinish {
    pub fn failed(code: &str, error: &str, summary: &str) -> JobFinish {
        JobFinish {
            state: "failed".to_string(),
            code: code.to_string(),
            error: error.to_string(),
            result: None,
            summary: summary.to_string(),
        }
    }

    pub fn cancelled(code: &str, error: &str, summary: &str) -> JobFinish {
        JobFinish {
            state: "cancelled".to_string(),
            code: code.to_string(),
            error: error.to_string(),
            result: None,
            summary: summary.to_string(),
        }
    }
}

pub enum ApprovalDecision {
    Resume { job_id: String, pending: Json },
    Handled(Json),
    NotFound(String),
}

#[derive(Clone)]
struct LogEntry {
    at: u128,
    level: String,
    message: String,
}

struct Job {
    id: String,
    tool: String,
    source: String,
    title: String,
    state: String,
    mode: String,
    session_id: String,
    args_summary: String,
    summary: String,
    descriptor: Option<Json>,
    created_at: u128,
    started_at: Option<u128>,
    ended_at: Option<u128>,
    updated_at: u128,
    progress: f64,
    logs: Vec<LogEntry>,
    artifacts: Vec<Json>,
    result: Option<Json>,
    result_summary: String,
    error: String,
    code: String,
    cancel_requested: bool,
    reviewed: bool,
    approval_mode: String,
    approval_state: String,
    approval_note: String,
    pending: Option<Json>,
    cancel: Arc<AtomicBool>,
}

struct JobCenter {
    jobs: VecDeque<Job>,
    finished_seq: u64,
    last_finished: Option<Json>,
}

fn center() -> &'static Mutex<JobCenter> {
    static CENTER: OnceLock<Mutex<JobCenter>> = OnceLock::new();
    CENTER.get_or_init(|| {
        Mutex::new(JobCenter {
            jobs: VecDeque::new(),
            finished_seq: 0,
            last_finished: None,
        })
    })
}

fn lock_center() -> MutexGuard<'static, JobCenter> {
    match center().lock() {
        Ok(g) => g,
        Err(poison) => poison.into_inner(),
    }
}

pub fn is_terminal(state: &str) -> bool {
    matches!(state, "succeeded" | "failed" | "cancelled")
}

fn clip_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max).collect();
        out.push('…');
        out
    }
}

fn one_line(s: &str, max: usize) -> String {
    let flat = s.replace(['\r', '\n', '\t'], " ");
    let trimmed = flat.split_whitespace().collect::<Vec<_>>().join(" ");
    clip_chars(&trimmed, max)
}

pub fn summarize_args(args: &Json) -> String {
    for key in ["path", "command", "query", "cwd", "url", "repo", "name", "id", "prompt", "tool"] {
        let v = args.str_field(key);
        if !v.trim().is_empty() {
            return one_line(&v, 160);
        }
    }
    "（无参数）".to_string()
}

fn summarize_result(result: &Option<Json>, error: &str) -> String {
    if !error.trim().is_empty() {
        return one_line(error, 240);
    }
    if let Some(r) = result {
        for key in ["path", "summary", "message", "stdout", "stderr", "query"] {
            let v = r.str_field(key);
            if !v.trim().is_empty() {
                return one_line(&v, 240);
            }
        }
        if r.get("exitCode").is_some() {
            let code = r.int_field("exitCode", -1);
            let timed_out = r.bool_field("timedOut");
            return format!("退出码 {}{}", code, if timed_out { "（超时终止）" } else { "" });
        }
    }
    String::new()
}

fn choose_id(requested: &str, c: &JobCenter) -> String {
    let trimmed = requested.trim();
    let valid = !trimmed.is_empty()
        && trimmed.len() <= 80
        && trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-');
    if valid && !c.jobs.iter().any(|j| j.id == trimmed) {
        return trimmed.to_string();
    }
    loop {
        let n = ID_SEQ.fetch_add(1, Ordering::SeqCst);
        let ms = win::unix_ms_now() % 1_000_000_000;
        let id = format!("job_{:x}_{:x}_{:x}", std::process::id(), ms, n);
        if !c.jobs.iter().any(|j| j.id == id) {
            return id;
        }
    }
}

fn push_log(job: &mut Job, level: &str, message: &str, now: u128) {
    job.logs.push(LogEntry {
        at: now,
        level: level.to_string(),
        message: clip_chars(message, MAX_LOG_CHARS),
    });
    if job.logs.len() > MAX_LOGS {
        let drop_n = job.logs.len() - MAX_LOGS;
        job.logs.drain(0..drop_n);
    }
}

fn prune_jobs(c: &mut JobCenter) {
    while c.jobs.len() > MAX_JOBS {
        let pos = c.jobs.iter().position(|j| is_terminal(&j.state));
        match pos {
            Some(i) => {
                c.jobs.remove(i);
            }
            None => break,
        }
    }
}

fn job_json(job: &Job, include_result: bool, now: u128) -> Json {
    let logs: Vec<Json> = job
        .logs
        .iter()
        .map(|l| {
            Json::obj(vec![
                ("at", Json::Num(l.at as f64)),
                ("atIso", Json::Str(iso_from_ms(l.at))),
                ("level", Json::Str(l.level.clone())),
                ("message", Json::Str(l.message.clone())),
            ])
        })
        .collect();
    let started = job.started_at.unwrap_or(0);
    let ended = job.ended_at.unwrap_or(0);
    let duration = if started > 0 {
        if ended > 0 {
            ended.saturating_sub(started)
        } else {
            now.saturating_sub(started)
        }
    } else {
        0
    };
    let mut items: Vec<(&str, Json)> = vec![
        ("id", Json::Str(job.id.clone())),
        ("tool", Json::Str(job.tool.clone())),
        ("source", Json::Str(job.source.clone())),
        ("title", Json::Str(job.title.clone())),
        ("state", Json::Str(job.state.clone())),
        ("mode", Json::Str(job.mode.clone())),
        ("sessionId", Json::Str(job.session_id.clone())),
        ("argsSummary", Json::Str(job.args_summary.clone())),
        ("summary", Json::Str(job.summary.clone())),
        ("createdAt", Json::Num(job.created_at as f64)),
        ("startedAt", Json::Num(started as f64)),
        ("endedAt", Json::Num(ended as f64)),
        ("updatedAt", Json::Num(job.updated_at as f64)),
        ("durationMs", Json::Num(duration as f64)),
        ("progress", Json::Num(if job.progress.is_finite() { job.progress } else { -1.0 })),
        ("logs", Json::Arr(logs)),
        ("artifacts", Json::Arr(job.artifacts.clone())),
        ("error", Json::Str(job.error.clone())),
        ("code", Json::Str(job.code.clone())),
        ("resultSummary", Json::Str(job.result_summary.clone())),
        ("cancelRequested", Json::Bool(job.cancel_requested)),
        ("reviewed", Json::Bool(job.reviewed)),
        (
            "approval",
            Json::obj(vec![
                ("mode", Json::Str(job.approval_mode.clone())),
                ("state", Json::Str(job.approval_state.clone())),
                ("note", Json::Str(job.approval_note.clone())),
            ]),
        ),
        ("hasResult", Json::Bool(job.result.is_some())),
    ];
    if include_result {
        items.push(("result", job.result.clone().unwrap_or(Json::Null)));
        if let Some(desc) = &job.descriptor {
            items.push(("descriptor", desc.clone()));
        }
    }
    Json::obj(items)
}

fn audit_entry(job: &Job, now: u128) -> Json {
    let allowed = !matches!(
        job.code.as_str(),
        "INVALID_ARGS"
            | "PERMISSION_DENIED"
            | "UNKNOWN_MODE"
            | "UNKNOWN_TOOL"
            | "WORKSPACE_SCOPE_DENIED"
            | "WORKSPACE_REQUIRED"
            | "REPARSE_POINT_DENIED"
            | "TASK_NOT_FOUND"
            | "AUTO_REVIEW_DENIED"
            | "AUTO_REVIEW_FAILED"
            | "AUTO_REVIEW_REQUIRED"
    );
    let started = job.started_at.unwrap_or(0);
    let duration = job
        .ended_at
        .unwrap_or(now)
        .saturating_sub(job.started_at.unwrap_or(now));
    Json::obj(vec![
        ("at", Json::Str(iso_from_ms(now))),
        ("atMs", Json::Num(now as f64)),
        ("jobId", Json::Str(job.id.clone())),
        ("tool", Json::Str(job.tool.clone())),
        ("source", Json::Str(job.source.clone())),
        ("title", Json::Str(job.title.clone())),
        ("mode", Json::Str(job.mode.clone())),
        ("sessionId", Json::Str(job.session_id.clone())),
        ("argsSummary", Json::Str(job.args_summary.clone())),
        ("summary", Json::Str(job.summary.clone())),
        ("approval", Json::Str(job.approval_state.clone())),
        ("allowed", Json::Bool(allowed)),
        ("ok", Json::Bool(job.state == "succeeded")),
        ("state", Json::Str(job.state.clone())),
        ("code", Json::Str(job.code.clone())),
        ("error", Json::Str(job.error.clone())),
        ("resultSummary", Json::Str(job.result_summary.clone())),
        ("durationMs", Json::Num(duration as f64)),
        ("startedAt", Json::Num(started as f64)),
        ("endedAt", Json::Num(job.ended_at.unwrap_or(now) as f64)),
        ("reviewed", Json::Bool(job.reviewed)),
    ])
}

fn emit_job(kind: &str, id: &str, light: Json) {
    events::emit(kind, id, vec![("job", light)]);
}

/// Register a new job and emit `job.created`.
pub fn create(spec: JobSpec, initial_state: &str, pending: Option<Json>) -> JobHandle {
    let now = win::unix_ms_now();
    let cancel = Arc::new(AtomicBool::new(false));
    let (id, light) = {
        let mut c = lock_center();
        let id = choose_id(&spec.id, &c);
        let state = match initial_state {
            "running" | "waiting_approval" | "queued" => initial_state.to_string(),
            _ => "queued".to_string(),
        };
        let approval_mode = if spec.approval_mode == "required" {
            "required".to_string()
        } else {
            "auto".to_string()
        };
        let approval_state = if approval_mode == "required" {
            "pending".to_string()
        } else if !spec.approval_state.trim().is_empty() {
            spec.approval_state.trim().to_string()
        } else if spec.reviewed {
            "reviewed".to_string()
        } else {
            "auto".to_string()
        };
        let approval_note = if !spec.approval_note.trim().is_empty() {
            spec.approval_note.trim().to_string()
        } else if approval_state == "reviewed" {
            "自动审查通过，已复核".to_string()
        } else if approval_state == "auto" && spec.mode == "fullAccess" {
            "完全权限，无需审核".to_string()
        } else if approval_state == "auto" {
            "当前权限无需审核".to_string()
        } else {
            String::new()
        };
        let mut job = Job {
            id: id.clone(),
            tool: spec.tool.clone(),
            source: spec.source.clone(),
            title: spec.title.clone(),
            state: state.clone(),
            mode: spec.mode.clone(),
            session_id: spec.session_id.clone(),
            args_summary: clip_chars(&json::to_string(&spec.args), 600),
            summary: summarize_args(&spec.args),
            descriptor: spec.descriptor.clone(),
            created_at: now,
            started_at: if state == "running" { Some(now) } else { None },
            ended_at: None,
            updated_at: now,
            progress: if state == "running" { 0.0 } else { -1.0 },
            logs: Vec::new(),
            artifacts: Vec::new(),
            result: None,
            result_summary: String::new(),
            error: String::new(),
            code: String::new(),
            cancel_requested: false,
            reviewed: spec.reviewed,
            approval_mode,
            approval_state: approval_state.clone(),
            approval_note,
            pending: if state == "waiting_approval" { pending } else { None },
            cancel: cancel.clone(),
        };
        let first_log = match state.as_str() {
            "waiting_approval" => "任务已创建，等待用户审批",
            "running" => "任务已创建并开始执行",
            _ => "任务已创建，排队中",
        };
        push_log(&mut job, "info", first_log, now);
        let light = job_json(&job, false, now);
        c.jobs.push_back(job);
        prune_jobs(&mut c);
        (id, light)
    };
    emit_job("job.created", &id, light);
    JobHandle { id, cancel }
}

pub fn mark_running(id: &str, note: &str) -> bool {
    let now = win::unix_ms_now();
    let light = {
        let mut c = lock_center();
        let Some(idx) = c.jobs.iter().position(|j| j.id == id) else {
            return false;
        };
        let job = &mut c.jobs[idx];
        if is_terminal(&job.state) {
            return false;
        }
        job.state = "running".to_string();
        if job.started_at.is_none() {
            job.started_at = Some(now);
        }
        job.updated_at = now;
        if job.progress < 0.0 {
            job.progress = 0.0;
        }
        if !note.is_empty() {
            push_log(job, "info", note, now);
        }
        job_json(job, false, now)
    };
    emit_job("job.updated", id, light);
    true
}

pub fn add_log(id: &str, level: &str, message: &str) -> bool {
    let now = win::unix_ms_now();
    let light = {
        let mut c = lock_center();
        let Some(idx) = c.jobs.iter().position(|j| j.id == id) else {
            return false;
        };
        let job = &mut c.jobs[idx];
        job.updated_at = now;
        push_log(job, level, message, now);
        job_json(job, false, now)
    };
    emit_job("job.updated", id, light);
    true
}

pub fn set_progress(id: &str, progress: f64, note: &str) -> bool {
    let now = win::unix_ms_now();
    let light = {
        let mut c = lock_center();
        let Some(idx) = c.jobs.iter().position(|j| j.id == id) else {
            return false;
        };
        let job = &mut c.jobs[idx];
        if is_terminal(&job.state) {
            return false;
        }
        job.progress = if progress.is_finite() {
            progress.clamp(0.0, 100.0)
        } else {
            -1.0
        };
        job.updated_at = now;
        if !note.is_empty() {
            push_log(job, "info", note, now);
        }
        job_json(job, false, now)
    };
    emit_job("job.progress", id, light);
    true
}

pub fn add_artifact(id: &str, artifact: Json) -> bool {
    let now = win::unix_ms_now();
    let label = {
        let l = artifact.str_field("label");
        if l.trim().is_empty() {
            let p = artifact.str_field("path");
            if p.trim().is_empty() {
                "产物".to_string()
            } else {
                p
            }
        } else {
            l
        }
    };
    let light = {
        let mut c = lock_center();
        let Some(idx) = c.jobs.iter().position(|j| j.id == id) else {
            return false;
        };
        let job = &mut c.jobs[idx];
        job.artifacts.push(artifact);
        if job.artifacts.len() > 40 {
            let drop_n = job.artifacts.len() - 40;
            job.artifacts.drain(0..drop_n);
        }
        job.updated_at = now;
        push_log(job, "info", &format!("记录产物：{}", one_line(&label, 160)), now);
        job_json(job, false, now)
    };
    emit_job("job.updated", id, light);
    true
}

pub fn mark_waiting_approval(id: &str, pending: Json, note: &str) -> bool {
    let now = win::unix_ms_now();
    let light = {
        let mut c = lock_center();
        let Some(idx) = c.jobs.iter().position(|j| j.id == id) else {
            return false;
        };
        let job = &mut c.jobs[idx];
        if is_terminal(&job.state) {
            return false;
        }
        job.state = "waiting_approval".to_string();
        job.pending = Some(pending);
        job.approval_state = "pending".to_string();
        job.approval_note = note.to_string();
        job.updated_at = now;
        push_log(job, "warn", note, now);
        job_json(job, false, now)
    };
    emit_job("job.updated", id, light);
    true
}

/// Approve or reject a job parked in `waiting_approval`.
pub fn decide_approval(id: &str, approved: bool) -> ApprovalDecision {
    let now = win::unix_ms_now();
    let mut resume_pending: Option<Json> = None;
    let mut light: Option<Json> = None;
    {
        let mut c = lock_center();
        let Some(idx) = c.jobs.iter().position(|j| j.id == id) else {
            return ApprovalDecision::NotFound("任务不存在".to_string());
        };
        let job = &mut c.jobs[idx];
        if job.state != "waiting_approval" {
            return ApprovalDecision::Handled(Json::obj(vec![
                ("ok", Json::Bool(false)),
                ("error", Json::Str("任务不在等待审批状态".to_string())),
                ("code", Json::Str("NOT_WAITING_APPROVAL".to_string())),
                ("jobId", Json::Str(id.to_string())),
            ]));
        }
        if approved {
            job.approval_state = "approved".to_string();
            job.approval_note = "用户已批准执行".to_string();
            job.state = "queued".to_string();
            job.updated_at = now;
            push_log(job, "info", "用户已批准，任务重新排队", now);
            resume_pending = job.pending.clone();
            light = Some(job_json(job, false, now));
        } else {
            job.approval_state = "denied".to_string();
            job.approval_note = "用户拒绝了本次操作".to_string();
            job.cancel.store(true, Ordering::SeqCst);
            job.cancel_requested = true;
            job.updated_at = now;
            push_log(job, "warn", "用户拒绝了本次操作", now);
        }
    }
    if approved {
        if let Some(l) = light {
            emit_job("job.updated", id, l);
        }
        match resume_pending {
            Some(pending) => ApprovalDecision::Resume {
                job_id: id.to_string(),
                pending,
            },
            None => ApprovalDecision::Handled(Json::obj(vec![
                ("ok", Json::Bool(false)),
                ("error", Json::Str("缺少待审批请求，无法恢复任务".to_string())),
                ("code", Json::Str("APPROVAL_PAYLOAD_MISSING".to_string())),
                ("jobId", Json::Str(id.to_string())),
            ])),
        }
    } else {
        let snap = finish(
            id,
            JobFinish::cancelled("APPROVAL_DENIED", "用户拒绝了本次操作", "审批被拒绝，未执行"),
        );
        ApprovalDecision::Handled(Json::obj(vec![
            ("ok", Json::Bool(true)),
            ("jobId", Json::Str(id.to_string())),
            ("state", Json::Str("cancelled".to_string())),
            ("code", Json::Str("APPROVAL_DENIED".to_string())),
            ("job", snap.unwrap_or(Json::Null)),
        ]))
    }
}

/// Request cooperative cancellation; the executor polls the shared atomic flag.
pub fn request_cancel(id: &str) -> Json {
    let now = win::unix_ms_now();
    let light: Option<Json>;
    let initial_state: String;
    {
        let mut c = lock_center();
        let Some(idx) = c.jobs.iter().position(|j| j.id == id) else {
            return Json::obj(vec![
                ("ok", Json::Bool(false)),
                ("error", Json::Str("任务不存在".to_string())),
                ("code", Json::Str("JOB_NOT_FOUND".to_string())),
                ("jobId", Json::Str(id.to_string())),
            ]);
        };
        let job = &mut c.jobs[idx];
        if is_terminal(&job.state) {
            return Json::obj(vec![
                ("ok", Json::Bool(false)),
                ("error", Json::Str("任务已结束，无法取消".to_string())),
                ("code", Json::Str("JOB_ALREADY_FINISHED".to_string())),
                ("jobId", Json::Str(id.to_string())),
                ("state", Json::Str(job.state.clone())),
            ]);
        }
        job.cancel.store(true, Ordering::SeqCst);
        job.cancel_requested = true;
        job.updated_at = now;
        initial_state = job.state.clone();
        if job.state == "waiting_approval" {
            job.approval_state = "denied".to_string();
            job.approval_note = "任务在等待审批时被取消".to_string();
        }
        push_log(job, "warn", "收到取消请求，正在通知执行器停止…", now);
        let light_snapshot = job_json(job, false, now);
        // Finalize immediately so the Run Center reflects cancellation without waiting for a
        // wedged executor; the underlying process is still killed cooperatively via `job.cancel`.
        let code = if initial_state == "waiting_approval" {
            "CANCELLED_WAITING_APPROVAL"
        } else {
            "CANCELLED"
        };
        let _ = code;
        light = Some(light_snapshot);
    }
    if let Some(l) = light {
        emit_job("job.cancel_requested", id, l);
    }
    let snap = finish(
        id,
        JobFinish::cancelled(
            "CANCELLED",
            "用户取消了任务",
            &format!("已取消（原状态 {}）", initial_state),
        ),
    );
    Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("jobId", Json::Str(id.to_string())),
        ("state", Json::Str("cancelled".to_string())),
        ("cancelRequested", Json::Bool(true)),
        ("job", snap.unwrap_or(Json::Null)),
    ])
}

/// Finalize a job exactly once; writes audit log and emits `job.finished`.
/// Returns the detailed snapshot (including result), or `None` when the job does not exist.
pub fn finish(id: &str, fin: JobFinish) -> Option<Json> {
    let now = win::unix_ms_now();
    let (full, light, audit_record) = {
        let mut c = lock_center();
        let idx = c.jobs.iter().position(|j| j.id == id)?;
        if is_terminal(&c.jobs[idx].state) {
            return Some(job_json(&c.jobs[idx], true, now));
        }
        let state = match fin.state.as_str() {
            "succeeded" | "failed" | "cancelled" => fin.state.clone(),
            _ => "failed".to_string(),
        };
        let finish_error = clip_chars(&fin.error, 4000);
        let finish_code = fin.code.clone();
        let finish_result = fin.result.clone();
        let finish_summary = fin.summary.clone();
        {
            let job = &mut c.jobs[idx];
            job.state = state.clone();
            job.ended_at = Some(now);
            job.updated_at = now;
            if job.started_at.is_none() {
                job.started_at = Some(now);
            }
            job.pending = None;
            job.code = finish_code.clone();
            job.error = finish_error.clone();
            if finish_result.is_some() {
                job.result = finish_result;
            }
            let resolved_summary = if !finish_summary.trim().is_empty() {
                clip_chars(&one_line(&finish_summary, 400), 400)
            } else {
                clip_chars(&summarize_result(&job.result, &job.error), 400)
            };
            job.result_summary = resolved_summary.clone();
            if !resolved_summary.is_empty() {
                job.summary = resolved_summary;
            }
            if job.approval_mode == "auto"
                && !matches!(job.approval_state.as_str(), "denied" | "review_failed" | "review_required")
            {
                job.approval_state = if job.reviewed {
                    "reviewed".to_string()
                } else {
                    "auto".to_string()
                };
            }
            if state == "succeeded" {
                job.progress = 100.0;
            }
            if job.approval_state == "pending" && state == "cancelled" {
                job.approval_state = "denied".to_string();
                job.approval_note = "任务已取消".to_string();
            }
            let duration = now.saturating_sub(job.started_at.unwrap_or(now));
            let msg = if state == "succeeded" {
                format!("任务完成 · 用时 {} ms", duration)
            } else if state == "cancelled" {
                format!(
                    "任务已取消 · 用时 {} ms · {}",
                    duration,
                    if job.error.is_empty() { "用户取消" } else { &job.error }
                )
            } else {
                format!(
                    "任务失败 · 用时 {} ms · {}",
                    duration,
                    if job.error.is_empty() { "未知错误" } else { &job.error }
                )
            };
            let level = if state == "succeeded" { "info" } else { "error" };
            push_log(job, level, &msg, now);
        }
        let full = job_json(&c.jobs[idx], true, now);
        let light = job_json(&c.jobs[idx], false, now);
        let audit_record = audit_entry(&c.jobs[idx], now);
        let job_ref = &c.jobs[idx];
        let info = Json::obj(vec![
            ("id", Json::Str(job_ref.id.clone())),
            ("tool", Json::Str(job_ref.tool.clone())),
            ("title", Json::Str(job_ref.title.clone())),
            ("source", Json::Str(job_ref.source.clone())),
            ("state", Json::Str(job_ref.state.clone())),
            ("code", Json::Str(job_ref.code.clone())),
            ("error", Json::Str(clip_chars(&job_ref.error, 160))),
            ("endedAt", Json::Num(now as f64)),
            (
                "durationMs",
                Json::Num(now.saturating_sub(job_ref.started_at.unwrap_or(now)) as f64),
            ),
        ]);
        c.finished_seq += 1;
        c.last_finished = Some(info);
        (full, light, audit_record)
    };
    emit_job("job.finished", id, light);
    audit::append(&audit_record);
    Some(full)
}

pub fn cancel_flag(id: &str) -> Option<Arc<AtomicBool>> {
    let c = lock_center();
    c.jobs.iter().find(|j| j.id == id).map(|j| j.cancel.clone())
}

pub fn get(id: &str) -> Option<Json> {
    let now = win::unix_ms_now();
    let c = lock_center();
    c.jobs
        .iter()
        .find(|j| j.id == id)
        .map(|j| job_json(j, true, now))
}

/// Detailed snapshot for internal callers (e.g. ToolHost envelope) without touching events.
pub fn snapshot(id: &str) -> Option<Json> {
    get(id)
}

/// Newest-first job summaries (results are fetched on demand via `get`).
pub fn list(limit: usize) -> Vec<Json> {
    let now = win::unix_ms_now();
    let max = if limit == 0 { 50 } else { limit.min(200) };
    let c = lock_center();
    c.jobs
        .iter()
        .rev()
        .take(max)
        .map(|j| job_json(j, false, now))
        .collect()
}

pub fn clear_finished() -> usize {
    let mut c = lock_center();
    let before = c.jobs.len();
    c.jobs.retain(|j| !is_terminal(&j.state));
    before.saturating_sub(c.jobs.len())
}

pub fn metrics() -> Json {
    let c = lock_center();
    let mut queued = 0u64;
    let mut running = 0u64;
    let mut waiting = 0u64;
    let mut succeeded = 0u64;
    let mut failed = 0u64;
    let mut cancelled = 0u64;
    for j in &c.jobs {
        match j.state.as_str() {
            "queued" => queued += 1,
            "running" => running += 1,
            "waiting_approval" => waiting += 1,
            "succeeded" => succeeded += 1,
            "failed" => failed += 1,
            "cancelled" => cancelled += 1,
            _ => {}
        }
    }
    Json::obj(vec![
        ("activeCount", Json::Num((queued + running + waiting) as f64)),
        ("runningCount", Json::Num(running as f64)),
        ("queuedCount", Json::Num(queued as f64)),
        ("waitingApprovalCount", Json::Num(waiting as f64)),
        ("succeededCount", Json::Num(succeeded as f64)),
        ("failedCount", Json::Num(failed as f64)),
        ("cancelledCount", Json::Num(cancelled as f64)),
        ("totalCount", Json::Num(c.jobs.len() as f64)),
        ("lastFinishedCounter", Json::Num(c.finished_seq as f64)),
        (
            "lastFinished",
            c.last_finished.clone().unwrap_or(Json::Null),
        ),
    ])
}