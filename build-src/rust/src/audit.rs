//! Append-only JSONL audit trail for every tool execution attempt.

use crate::events::iso_from_ms;
use crate::json::{self, Json};
use crate::win;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

static AUDIT_LOCK: Mutex<()> = Mutex::new(());

fn lock_audit() -> std::sync::MutexGuard<'static, ()> {
    match AUDIT_LOCK.lock() {
        Ok(g) => g,
        Err(poison) => poison.into_inner(),
    }
}

/// Writable data root. `BOUNDLSS_DATA_DIR` overrides `%LOCALAPPDATA%\boundlss`.
pub fn data_root() -> PathBuf {
    if let Ok(dir) = std::env::var("BOUNDLSS_DATA_DIR") {
        let trimmed = dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let base = win::known_folder(win::CSIDL_LOCAL_APPDATA);
    let root = if base.trim().is_empty() {
        std::env::temp_dir().to_string_lossy().to_string()
    } else {
        base
    };
    PathBuf::from(root).join("boundlss")
}

pub fn audit_dir() -> PathBuf {
    data_root().join("audit")
}

pub fn audit_path() -> PathBuf {
    audit_dir().join("tool-audit.jsonl")
}

pub fn now_iso() -> String {
    iso_from_ms(win::unix_ms_now())
}

/// Append one JSON object as a JSONL line. Failures never abort tool execution.
pub fn append(entry: &Json) {
    let path = audit_path();
    let _guard = lock_audit();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let mut line = json::to_string(entry);
    line.push('\n');
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = file.write_all(line.as_bytes());
    }
}

pub fn export_text() -> String {
    let path = audit_path();
    let _guard = lock_audit();
    fs::read_to_string(path).unwrap_or_default()
}

pub fn count() -> usize {
    export_text().lines().filter(|l| !l.trim().is_empty()).count()
}

/// Read the last `limit` JSONL records as parsed objects (unparseable lines are wrapped).
pub fn tail(limit: usize) -> Vec<Json> {
    let text = export_text();
    let max = if limit == 0 { 50 } else { limit.min(500) };
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    let start = lines.len().saturating_sub(max);
    lines[start..]
        .iter()
        .map(|line| match json::parse(line) {
            Ok(v) => v,
            Err(_) => Json::obj(vec![("raw", Json::Str((*line).to_string()))]),
        })
        .collect()
}