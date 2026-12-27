//! Workspace checkpoints: snapshot files/directories right before mutating native tools
//! (`fs_write`, `fs_edit`, `fs_delete`) and allow one-click rollback to the exact prior state.
//!
//! Storage layout (zero external dependencies):
//!   <LOCALAPPDATA>\\boundlss\\checkpoints\\<jobId>\\manifest.json
//!   <LOCALAPPDATA>\\boundlss\\checkpoints\\<jobId>\\backup\\...
//!
//! `BOUNDLSS_CHECKPOINT_DIR` overrides the root for tests and portable installs.

use crate::json::{self, Json};
use crate::win;
use std::fs;
use std::path::{Path, PathBuf};

const MAX_FILES: usize = 600;
const MAX_BYTES: u64 = 32 * 1024 * 1024;

fn root_dir() -> PathBuf {
    if let Ok(v) = std::env::var("BOUNDLSS_CHECKPOINT_DIR") {
        let t = v.trim();
        if !t.is_empty() {
            return PathBuf::from(t);
        }
    }
    crate::audit::data_root().join("checkpoints")
}

fn safe_job_id(id: &str) -> bool {
    let s = id.trim();
    if s.is_empty() || s.len() > 96 || s == "." || s == ".." {
        return false;
    }
    s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn checkpoint_dir(job_id: &str) -> Option<PathBuf> {
    if !safe_job_id(job_id) {
        return None;
    }
    Some(root_dir().join(job_id.trim()))
}

fn is_root_like(path: &str) -> bool {
    let p = path.trim();
    if p.len() <= 3 {
        return true;
    }
    // Reject bare drive roots like "C:\" and UNC share roots.
    let trimmed = p.trim_end_matches(['\\', '/']);
    trimmed.len() <= 2 || trimmed.matches('\\').count() < 2 && p.starts_with("\\\\")
}

fn copy_file_limited(src: &Path, dst: &Path, budget: &mut u64) -> Result<u64, String> {
    let md = fs::metadata(src).map_err(|e| format!("读取 {} 元数据失败：{}", src.display(), e))?;
    let len = md.len();
    if len > *budget {
        return Err("CHECKPOINT_LIMIT".to_string());
    }
    *budget -= len;
    if let Some(parent) = dst.parent() {
        let _ = fs::create_dir_all(parent);
    }
    fs::copy(src, dst).map_err(|e| format!("复制 {} 失败：{}", src.display(), e))?;
    Ok(len)
}

struct DirCopyStats {
    files: usize,
    bytes: u64,
    dirs: Vec<String>,
    complete: bool,
}

fn copy_dir_tree(src: &Path, dst: &Path, rel_prefix: &str, stats: &mut DirCopyStats, budget: &mut u64) {
    let _ = fs::create_dir_all(dst);
    if !rel_prefix.is_empty() {
        stats.dirs.push(rel_prefix.to_string());
    }
    let rd = match fs::read_dir(src) {
        Ok(r) => r,
        Err(_) => {
            stats.complete = false;
            return;
        }
    };
    for entry in rd.flatten() {
        if !stats.complete {
            return;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let from = entry.path();
        let to = dst.join(&name);
        let rel = if rel_prefix.is_empty() {
            name.clone()
        } else {
            format!("{}\\{}", rel_prefix, name)
        };
        let md = match fs::symlink_metadata(&from) {
            Ok(m) => m,
            Err(_) => {
                stats.complete = false;
                return;
            }
        };
        // Never follow junctions/symlinks inside snapshots.
        if md.file_type().is_symlink() {
            continue;
        }
        if md.is_dir() {
            copy_dir_tree(&from, &to, &rel, stats, budget);
        } else if md.is_file() {
            if stats.files >= MAX_FILES {
                stats.complete = false;
                return;
            }
            match copy_file_limited(&from, &to, budget) {
                Ok(n) => {
                    stats.files += 1;
                    stats.bytes += n;
                }
                Err(_) => {
                    stats.complete = false;
                    return;
                }
            }
        }
    }
}

fn copy_dir_back(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("创建目录 {} 失败：{}", dst.display(), e))?;
    let rd = fs::read_dir(src).map_err(|e| format!("读取备份目录 {} 失败：{}", src.display(), e))?;
    for entry in rd.flatten() {
        let from = entry.path();
        let to = dst.join(entry.file_name());
        let md = fs::symlink_metadata(&from).map_err(|e| e.to_string())?;
        if md.is_dir() {
            copy_dir_back(&from, &to)?;
        } else if md.is_file() {
            if let Some(parent) = to.parent() {
                let _ = fs::create_dir_all(parent);
            }
            fs::copy(&from, &to).map_err(|e| format!("恢复 {} 失败：{}", to.display(), e))?;
        }
    }
    Ok(())
}

/// Snapshot the target of a mutating native tool before it runs.
/// Returns `None` for tools that do not mutate files. Errors are returned as a short string
/// so callers can log a warning without blocking the actual mutation.
pub fn snapshot_before(job_id: &str, tool: &str, args: &Json, workspace_root: &str) -> Result<Option<Json>, String> {
    if !matches!(tool, "fs_write" | "fs_edit" | "fs_delete") {
        return Ok(None);
    }
    let Some(dir) = checkpoint_dir(job_id) else {
        return Err("无效的任务编号，未创建检查点".to_string());
    };
    let raw_path = args.str_field("path");
    let target = crate::server::resolve_path_for_mode(&raw_path, workspace_root);
    if target.trim().is_empty() {
        return Err("目标路径无效，未创建检查点".to_string());
    }
    let target_path = PathBuf::from(&target);
    let backup_root = dir.join("backup");
    let _ = fs::create_dir_all(&backup_root);

    let mut items: Vec<(&str, Json)> = Vec::new();
    let mut summary;
    let mut complete = true;
    let mut file_count = 0i64;
    let mut byte_count = 0i64;

    if target_path.is_dir() {
        let mut stats = DirCopyStats {
            files: 0,
            bytes: 0,
            dirs: Vec::new(),
            complete: true,
        };
        let mut budget = MAX_BYTES;
        copy_dir_tree(&target_path, &backup_root.join("tree"), "", &mut stats, &mut budget);
        complete = stats.complete;
        file_count = stats.files as i64;
        byte_count = stats.bytes as i64;
        items.push(("path", Json::Str(target.clone())));
        items.push(("kind", Json::Str("dir".to_string())));
        items.push(("existed", Json::Bool(true)));
        items.push(("backup", Json::Str("tree".to_string())));
        items.push(("complete", Json::Bool(complete)));
        items.push(("fileCount", Json::Num(stats.files as f64)));
        items.push(("byteCount", Json::Num(stats.bytes as f64)));
        items.push((
            "dirs",
            Json::Arr(stats.dirs.into_iter().map(Json::Str).collect()),
        ));
        summary = format!("已保存目录 {} 的 {} 个文件", crate::tools::file_label_pub(&target), file_count);
        if !complete {
            summary.push_str("（超过快照上限，回滚不可用）");
        }
    } else {
        let existed = target_path.is_file();
        let mut backup_name = String::new();
        let mut bytes = 0u64;
        if existed {
            backup_name = "file.bin".to_string();
            let mut budget = MAX_BYTES;
            match copy_file_limited(&target_path, &backup_root.join("file.bin"), &mut budget) {
                Ok(n) => {
                    bytes = n;
                    file_count = 1;
                    byte_count = n as i64;
                }
                Err(_) => {
                    complete = false;
                }
            }
        }
        items.push(("path", Json::Str(target.clone())));
        items.push(("kind", Json::Str("file".to_string())));
        items.push(("existed", Json::Bool(existed)));
        items.push(("backup", Json::Str(backup_name)));
        items.push(("complete", Json::Bool(complete)));
        items.push(("fileCount", Json::Num(if existed { 1.0 } else { 0.0 })));
        items.push(("byteCount", Json::Num(bytes as f64)));
        summary = if existed {
            format!(
                "已保存 {} 原内容（{} 字节）",
                crate::tools::file_label_pub(&target),
                bytes
            )
        } else {
            format!("目标 {} 原先不存在，回滚时将删除", crate::tools::file_label_pub(&target))
        };
    }

    let now = win::unix_ms_now() as f64;
    let manifest = Json::obj(vec![
        ("version", Json::Num(1.0)),
        ("jobId", Json::Str(job_id.to_string())),
        ("tool", Json::Str(tool.to_string())),
        ("createdAt", Json::Num(now)),
        ("workspaceRoot", Json::Str(workspace_root.to_string())),
        ("summary", Json::Str(summary.clone())),
        ("complete", Json::Bool(complete)),
        ("fileCount", Json::Num(file_count as f64)),
        ("byteCount", Json::Num(byte_count as f64)),
        ("entries", Json::Arr(vec![Json::obj(items)])),
    ]);
    let manifest_text = json::to_string(&manifest);
    fs::write(dir.join("manifest.json"), manifest_text.as_bytes())
        .map_err(|e| format!("写入检查点清单失败：{}", e))?;
    Ok(Some(Json::obj(vec![
        ("available", Json::Bool(complete)),
        ("jobId", Json::Str(job_id.to_string())),
        ("tool", Json::Str(tool.to_string())),
        ("createdAt", Json::Num(now)),
        ("summary", Json::Str(summary)),
        ("fileCount", Json::Num(file_count as f64)),
        ("byteCount", Json::Num(byte_count as f64)),
    ])))
}

fn read_manifest(dir: &Path) -> Option<Json> {
    let text = fs::read_to_string(dir.join("manifest.json")).ok()?;
    json::parse(&text).ok()
}

/// Restore a checkpoint by jobId. Every entry is verified before any write.
pub fn restore(job_id: &str) -> Json {
    let Some(dir) = checkpoint_dir(job_id) else {
        return err("INVALID_ARGS", "无效的检查点编号");
    };
    let Some(manifest) = read_manifest(&dir) else {
        return err("CHECKPOINT_NOT_FOUND", "该任务没有可用的检查点");
    };
    if !manifest.bool_field("complete") {
        return err("CHECKPOINT_INCOMPLETE", "检查点快照不完整（超过大小或文件数上限），无法安全回滚");
    }
    let entries = manifest
        .get("entries")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if entries.is_empty() {
        return err("CHECKPOINT_NOT_FOUND", "检查点中没有可恢复的条目");
    }
    for entry in &entries {
        let p = entry.str_field("path");
        if p.trim().is_empty() || is_root_like(&p) {
            return err("CHECKPOINT_INVALID", "检查点条目路径无效，已拒绝回滚");
        }
        if !entry.bool_field("complete") {
            return err("CHECKPOINT_INCOMPLETE", "检查点条目快照不完整，无法回滚");
        }
        let backup = entry.str_field("backup");
        if entry.bool_field("existed") {
            let b = dir.join("backup").join(&backup);
            if !b.exists() {
                return err("CHECKPOINT_MISSING", "检查点备份文件缺失，无法回滚");
            }
        }
    }
    let mut restored: Vec<Json> = Vec::new();
    for entry in &entries {
        let path = entry.str_field("path");
        let kind = entry.str_field("kind");
        let existed = entry.bool_field("existed");
        let target = PathBuf::from(&path);
        if !existed {
            // The tool created something new: undo by deleting it.
            let res = if target.is_file() {
                fs::remove_file(&target)
            } else if target.is_dir() {
                fs::remove_dir_all(&target)
            } else {
                Ok(())
            };
            if let Err(e) = res {
                return err("RESTORE_FAILED", &format!("删除新建文件失败（{}）：{}", path, e));
            }
            restored.push(Json::obj(vec![
                ("path", Json::Str(path)),
                ("action", Json::Str("removed_created".to_string())),
            ]));
            continue;
        }
        let backup = dir.join("backup").join(entry.str_field("backup"));
        if kind == "dir" {
            if target.exists() {
                if let Err(e) = fs::remove_dir_all(&target) {
                    return err("RESTORE_FAILED", &format!("清理目录失败（{}）：{}", path, e));
                }
            }
            if let Err(e) = copy_dir_back(&backup, &target) {
                return err("RESTORE_FAILED", &e);
            }
            restored.push(Json::obj(vec![
                ("path", Json::Str(path)),
                ("action", Json::Str("restored_dir".to_string())),
            ]));
        } else {
            if let Some(parent) = target.parent() {
                if let Err(e) = fs::create_dir_all(parent) {
                    return err("RESTORE_FAILED", &format!("创建父目录失败（{}）：{}", parent.display(), e));
                }
            }
            if let Err(e) = fs::copy(&backup, &target) {
                return err("RESTORE_FAILED", &format!("恢复文件失败（{}）：{}", path, e));
            }
            restored.push(Json::obj(vec![
                ("path", Json::Str(path)),
                ("action", Json::Str("restored_file".to_string())),
            ]));
        }
    }
    let _ = crate::events::emit(
        "checkpoint.restored",
        "",
        vec![
            ("jobId", Json::Str(job_id.to_string())),
            ("restored", Json::Num(restored.len() as f64)),
        ],
    );
    let _ = crate::audit::append(&Json::obj(vec![
        ("time", Json::Str(crate::audit::now_iso())),
        ("tool", Json::Str("checkpoint.restore".to_string())),
        ("source", Json::Str("native".to_string())),
        ("mode", Json::Str("restore".to_string())),
        ("decision", Json::Str("allowed".to_string())),
        ("ok", Json::Bool(true)),
        ("jobId", Json::Str(job_id.to_string())),
        ("targetTool", Json::Str(manifest.str_field("tool"))),
        ("summary", Json::Str(format!("回滚检查点，恢复 {} 项", restored.len()))),
    ]));
    Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("jobId", Json::Str(job_id.to_string())),
        ("tool", Json::Str(manifest.str_field("tool"))),
        ("restored", Json::Arr(restored)),
        ("summary", Json::Str(manifest.str_field("summary"))),
    ])
}

/// List checkpoints newest-first.
pub fn list(limit: usize) -> Json {
    let root = root_dir();
    let cap = if limit == 0 { 50 } else { limit.min(500) };
    let mut rows: Vec<(f64, Json)> = Vec::new();
    if let Ok(rd) = fs::read_dir(&root) {
        for entry in rd.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let Some(m) = read_manifest(&path) else {
                continue;
            };
            let created = match m.get("createdAt") {
                Some(Json::Num(n)) => *n,
                _ => 0.0,
            };
            rows.push((
                created,
                Json::obj(vec![
                    ("jobId", Json::Str(m.str_field("jobId"))),
                    ("tool", Json::Str(m.str_field("tool"))),
                    ("createdAt", Json::Num(created)),
                    ("summary", Json::Str(m.str_field("summary"))),
                    ("complete", Json::Bool(m.bool_field("complete"))),
                    ("fileCount", Json::Num(m.int_field("fileCount", 0) as f64)),
                    ("byteCount", Json::Num(m.int_field("byteCount", 0) as f64)),
                    (
                        "paths",
                        Json::Arr(
                            m.get("entries")
                                .and_then(|v| v.as_array())
                                .map(|a| a.iter().map(|e| Json::Str(e.str_field("path"))).collect())
                                .unwrap_or_default(),
                        ),
                    ),
                ]),
            ));
        }
    }
    rows.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    let items: Vec<Json> = rows.into_iter().take(cap).map(|(_, v)| v).collect();
    let total = items.len();
    Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("checkpoints", Json::Arr(items)),
        ("total", Json::Num(total as f64)),
    ])
}

fn err(code: &str, message: &str) -> Json {
    Json::obj(vec![
        ("ok", Json::Bool(false)),
        ("code", Json::Str(code.to_string())),
        ("error", Json::Str(message.to_string())),
    ])
}