//! Append-only evaluation records, paired-seed promotion gates, content-addressed
//! fingerprints, checkpoint/audit evidence, and activation rollback.
//!
//! Storage uses local append-only JSONL under `<data>/knowledge/eval/` instead of
//! external SQLite dependencies so the desktop app stays fully offline / zero-dep.

use crate::audit::data_root;
use crate::json::{self, Json};
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static SEQ: AtomicU64 = AtomicU64::new(1);

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn eval_root() -> PathBuf {
    let p = data_root().join("knowledge").join("eval");
    let _ = fs::create_dir_all(&p);
    let _ = fs::create_dir_all(p.join("objects"));
    p
}

fn records_path() -> PathBuf {
    eval_root().join("records.jsonl")
}

fn decisions_path() -> PathBuf {
    eval_root().join("decisions.jsonl")
}

fn evidence_path() -> PathBuf {
    eval_root().join("evidence.jsonl")
}

fn state_path() -> PathBuf {
    eval_root().join("state.json")
}

fn new_id(prefix: &str) -> String {
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{}_{}_{}", prefix, now_ms(), n)
}

fn append_line(path: &Path, value: &Json) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建目录：{}", e))?;
    }
    let mut f = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| format!("无法打开文件：{}", e))?;
    let line = format!("{}\n", json::to_string(value));
    f.write_all(line.as_bytes()).map_err(|e| format!("写入失败：{}", e))
}

fn read_jsonl(path: &Path) -> Vec<Json> {
    let mut out = Vec::new();
    if let Ok(text) = fs::read_to_string(path) {
        for line in text.lines() {
            let t = line.trim();
            if t.is_empty() {
                continue;
            }
            if let Ok(v) = json::parse(t) {
                out.push(v);
            }
        }
    }
    out
}

fn obj(items: Vec<(&str, Json)>) -> Json {
    Json::obj(items)
}

// ---------------------------------------------------------------------------
// SHA-256 (FIPS 180-4), zero dependency
// ---------------------------------------------------------------------------

const K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

pub fn sha256_hex(data: &[u8]) -> String {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = data.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([chunk[i * 4], chunk[i * 4 + 1], chunk[i * 4 + 2], chunk[i * 4 + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh) = (h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]);
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }
    let mut out = String::with_capacity(64);
    for word in h {
        out.push_str(&format!("{:08x}", word));
    }
    out
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

fn fingerprint(payload: &Json) -> Json {
    let mut items: Vec<(String, Json)> = Vec::new();
    let mut combined = String::new();
    for key in ["config", "prompt", "skill", "skillText"] {
        if let Some(v) = payload.get(key) {
            if !matches!(v, Json::Null) {
                let text = match v {
                    Json::Str(s) => s.clone(),
                    other => json::to_string(other),
                };
                if !text.is_empty() {
                    let h = sha256_hex(text.as_bytes());
                    combined.push_str(&h);
                    items.push((key.to_string(), Json::Str(format!("sha256:{}", h))));
                }
            }
        }
    }
    if let Some(Json::Arr(files)) = payload.get("files") {
        let mut arr = Vec::new();
        for f in files {
            let p = if let Json::Str(s) = f { s.clone() } else { f.str_field("path") };
            let p = p.trim().to_string();
            if p.is_empty() {
                continue;
            }
            match fs::read(&p) {
                Ok(bytes) => {
                    let h = sha256_hex(&bytes);
                    combined.push_str(&h);
                    arr.push(obj(vec![
                        ("path", Json::Str(p)),
                        ("sha256", Json::Str(format!("sha256:{}", h))),
                        ("bytes", Json::Num(bytes.len() as f64)),
                    ]));
                }
                Err(e) => {
                    arr.push(obj(vec![
                        ("path", Json::Str(p)),
                        ("error", Json::Str(format!("无法读取：{}", e))),
                    ]));
                }
            }
        }
        items.push(("files".to_string(), Json::Arr(arr)));
    }
    let combined_hash = sha256_hex(combined.as_bytes());
    obj(vec![
        ("ok", Json::Bool(true)),
        ("hashes", Json::Obj(items)),
        ("combined", Json::Str(format!("sha256:{}", combined_hash))),
    ])
}

fn record(payload: &Json) -> Result<Json, String> {
    let experiment_id = payload.str_field("experimentId").trim().to_string();
    let variant_id = payload.str_field("variantId").trim().to_string();
    let case_id = payload.str_field("caseId").trim().to_string();
    if experiment_id.is_empty() || variant_id.is_empty() || case_id.is_empty() {
        return Err("record 需要 experimentId、variantId、caseId".to_string());
    }
    let score = match payload.get("score") {
        Some(Json::Num(n)) if n.is_finite() => *n,
        Some(Json::Str(s)) => s.trim().parse::<f64>().map_err(|_| "score 必须是数字".to_string())?,
        _ => return Err("record 需要数字 score".to_string()),
    };
    let seed = payload.int_field("seed", 0);
    let rec = obj(vec![
        ("id", Json::Str(new_id("ev"))),
        ("at", Json::Num(now_ms() as f64)),
        ("experimentId", Json::Str(experiment_id.clone())),
        ("variantId", Json::Str(variant_id.clone())),
        ("caseId", Json::Str(case_id.clone())),
        ("seed", Json::Num(seed as f64)),
        ("score", Json::Num(score)),
        ("passed", Json::Bool(payload.bool_field("passed"))),
        ("meta", payload.get("meta").cloned().unwrap_or(Json::Null)),
    ]);
    append_line(&records_path(), &rec)?;
    let count = read_jsonl(&records_path()).len();
    Ok(obj(vec![
        ("ok", Json::Bool(true)),
        ("record", rec),
        ("count", Json::Num(count as f64)),
    ]))
}

fn compare(payload: &Json) -> Result<Json, String> {
    let experiment_id = payload.str_field("experimentId").trim().to_string();
    let baseline_id = payload.str_field("baselineId").trim().to_string();
    let variant_id = payload.str_field("variantId").trim().to_string();
    if experiment_id.is_empty() || baseline_id.is_empty() || variant_id.is_empty() {
        return Err("compare 需要 experimentId、baselineId、variantId".to_string());
    }
    let min_samples = payload.int_field("minSamples", 5).max(1);
    let min_avg_diff = match payload.get("minAvgDiff") {
        Some(Json::Num(n)) => *n,
        _ => 0.05,
    };
    let min_win_rate = match payload.get("minWinRate") {
        Some(Json::Num(n)) => *n,
        _ => 0.5,
    };
    let records = read_jsonl(&records_path());
    // Keep latest record per (variant, caseId, seed) for this experiment.
    let mut latest: BTreeMap<(String, String, i64), f64> = BTreeMap::new();
    for r in &records {
        if r.str_field("experimentId") != experiment_id {
            continue;
        }
        let v = r.str_field("variantId");
        if v != baseline_id && v != variant_id {
            continue;
        }
        let key = (v, r.str_field("caseId"), r.int_field("seed", 0));
        let score = match r.get("score") {
            Some(Json::Num(n)) => *n,
            _ => 0.0,
        };
        latest.insert(key, score);
    }
    let mut keys: Vec<(String, String, i64)> = Vec::new();
    for (v, case, seed) in latest.keys() {
        if v == &baseline_id {
            if latest.contains_key(&(variant_id.clone(), case.clone(), *seed)) {
                keys.push((case.clone(), String::new(), *seed));
            }
        }
    }
    keys.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.2.cmp(&b.2)));
    let mut samples = Vec::new();
    let mut sum_base = 0.0;
    let mut sum_var = 0.0;
    let mut wins = 0i64;
    let mut losses = 0i64;
    let mut ties = 0i64;
    for (case, _, seed) in &keys {
        let b = latest.get(&(baseline_id.clone(), case.clone(), *seed)).copied().unwrap_or(0.0);
        let v = latest.get(&(variant_id.clone(), case.clone(), *seed)).copied().unwrap_or(0.0);
        sum_base += b;
        sum_var += v;
        let outcome = if v > b + 1e-9 {
            wins += 1;
            "win"
        } else if v < b - 1e-9 {
            losses += 1;
            "loss"
        } else {
            ties += 1;
            "tie"
        };
        samples.push(obj(vec![
            ("caseId", Json::Str(case.clone())),
            ("seed", Json::Num(*seed as f64)),
            ("baseline", Json::Num(b)),
            ("variant", Json::Num(v)),
            ("outcome", Json::Str(outcome.to_string())),
        ]));
    }
    let n = keys.len() as i64;
    let avg_base = if n > 0 { sum_base / n as f64 } else { 0.0 };
    let avg_var = if n > 0 { sum_var / n as f64 } else { 0.0 };
    let avg_diff = avg_var - avg_base;
    let win_rate = if n > 0 { wins as f64 / n as f64 } else { 0.0 };
    let samples_ok = n >= min_samples;
    let avg_ok = avg_diff + 1e-9 >= min_avg_diff;
    let win_ok = win_rate + 1e-9 >= min_win_rate;
    let promoted = samples_ok && avg_ok && win_ok;
    let mut reasons = Vec::new();
    if !samples_ok {
        reasons.push(format!("配对样本不足：{} < {}", n, min_samples));
    }
    if !avg_ok {
        reasons.push(format!("平均分差不足：{:.4} < {:.4}", avg_diff, min_avg_diff));
    }
    if !win_ok {
        reasons.push(format!("胜率不足：{:.2}% < {:.2}%", win_rate * 100.0, min_win_rate * 100.0));
    }
    let report = obj(vec![
        ("id", Json::Str(new_id("cmp"))),
        ("at", Json::Num(now_ms() as f64)),
        ("experimentId", Json::Str(experiment_id)),
        ("baselineId", Json::Str(baseline_id)),
        ("variantId", Json::Str(variant_id)),
        ("samples", Json::Num(n as f64)),
        ("minSamples", Json::Num(min_samples as f64)),
        ("avgBaseline", Json::Num(avg_base)),
        ("avgVariant", Json::Num(avg_var)),
        ("avgDiff", Json::Num(avg_diff)),
        ("minAvgDiff", Json::Num(min_avg_diff)),
        ("wins", Json::Num(wins as f64)),
        ("losses", Json::Num(losses as f64)),
        ("ties", Json::Num(ties as f64)),
        ("winRate", Json::Num(win_rate)),
        ("minWinRate", Json::Num(min_win_rate)),
        ("promoted", Json::Bool(promoted)),
        ("reasons", Json::Arr(reasons.into_iter().map(Json::Str).collect())),
        ("pairs", Json::Arr(samples)),
    ]);
    append_line(&decisions_path(), &report)?;
    Ok(obj(vec![
        ("ok", Json::Bool(true)),
        ("report", report),
        ("promoted", Json::Bool(promoted)),
    ]))
}

fn read_state() -> Json {
    fs::read_to_string(state_path())
        .ok()
        .and_then(|t| json::parse(&t).ok())
        .unwrap_or_else(|| obj(vec![("activeConfigId", Json::Str(String::new()))]))
}

fn write_state(v: &Json) -> Result<(), String> {
    fs::write(state_path(), json::to_string(v)).map_err(|e| format!("无法写入状态：{}", e))
}

fn activate(payload: &Json) -> Result<Json, String> {
    let config_id = payload.str_field("configId").trim().to_string();
    if config_id.is_empty() {
        return Err("activate 需要 configId".to_string());
    }
    let state = read_state();
    let previous = state.str_field("activeConfigId");
    let previous_eff = if previous.is_empty() {
        payload.str_field("previousConfigId").trim().to_string()
    } else {
        previous
    };
    if let Some(content) = payload.get("content") {
        let text = match content {
            Json::Str(s) => s.clone(),
            other => json::to_string(other),
        };
        let h = sha256_hex(text.as_bytes());
        let obj_path = eval_root().join("objects").join(format!("{}.json", h));
        let _ = fs::write(
            obj_path,
            json::to_string(&obj(vec![
                ("configId", Json::Str(config_id.clone())),
                ("sha256", Json::Str(format!("sha256:{}", h))),
                ("content", content.clone()),
            ])),
        );
    }
    let verify_failed = payload
        .get("verify")
        .map(|v| v.get("ok").map(|x| matches!(x, Json::Bool(false))).unwrap_or(false))
        .unwrap_or(false);
    let force_rollback = payload.bool_field("forceRollback");
    let failed = verify_failed || force_rollback;
    let status;
    let active;
    let error_text = payload
        .get("verify")
        .map(|v| v.str_field("error"))
        .unwrap_or_default();
    if failed {
        status = "rolled-back";
        active = previous_eff.clone();
    } else {
        status = "activated";
        active = config_id.clone();
        write_state(&obj(vec![
            ("activeConfigId", Json::Str(active.clone())),
            ("updatedAt", Json::Num(now_ms() as f64)),
        ]))?;
    }
    let entry = obj(vec![
        ("id", Json::Str(new_id("act"))),
        ("at", Json::Num(now_ms() as f64)),
        ("configId", Json::Str(config_id.clone())),
        ("previousConfigId", Json::Str(previous_eff.clone())),
        ("activeConfigId", Json::Str(active.clone())),
        ("status", Json::Str(status.to_string())),
        ("error", Json::Str(error_text)),
    ]);
    append_line(&decisions_path(), &entry)?;
    Ok(obj(vec![
        ("ok", Json::Bool(true)),
        ("status", Json::Str(status.to_string())),
        ("activeConfigId", Json::Str(active)),
        ("previousConfigId", Json::Str(previous_eff)),
        ("entry", entry),
    ]))
}

fn evidence(payload: &Json) -> Result<Json, String> {
    let kind = payload.str_field("kind").trim().to_string();
    let name = payload.str_field("name").trim().to_string();
    if kind.is_empty() || name.is_empty() {
        return Err("evidence 需要 kind 与 name".to_string());
    }
    let mut content_hash = payload.str_field("contentHash").trim().to_string();
    if content_hash.is_empty() {
        if let Some(v) = payload.get("content") {
            let text = match v {
                Json::Str(s) => s.clone(),
                other => json::to_string(other),
            };
            content_hash = format!("sha256:{}", sha256_hex(text.as_bytes()));
        }
    }
    let entry = obj(vec![
        ("id", Json::Str(new_id("evd"))),
        ("at", Json::Num(now_ms() as f64)),
        ("kind", Json::Str(kind)),
        ("name", Json::Str(name)),
        ("contentHash", Json::Str(content_hash)),
        ("meta", payload.get("meta").cloned().unwrap_or(Json::Null)),
    ]);
    append_line(&evidence_path(), &entry)?;
    let count = read_jsonl(&evidence_path()).len();
    Ok(obj(vec![
        ("ok", Json::Bool(true)),
        ("evidence", entry),
        ("count", Json::Num(count as f64)),
    ]))
}

fn list(payload: &Json) -> Json {
    let limit = payload.int_field("limit", 100).clamp(1, 500) as usize;
    let records = read_jsonl(&records_path());
    let decisions = read_jsonl(&decisions_path());
    let evidence = read_jsonl(&evidence_path());
    let tail = |v: &Vec<Json>| -> Vec<Json> {
        if v.len() > limit { v[v.len() - limit..].to_vec() } else { v.clone() }
    };
    obj(vec![
        ("ok", Json::Bool(true)),
        ("records", Json::Arr(tail(&records))),
        ("decisions", Json::Arr(tail(&decisions))),
        ("evidence", Json::Arr(tail(&evidence))),
        ("counts", obj(vec![
            ("records", Json::Num(records.len() as f64)),
            ("decisions", Json::Num(decisions.len() as f64)),
            ("evidence", Json::Num(evidence.len() as f64)),
        ])),
        ("active", read_state()),
    ])
}

pub fn handle_api(path: &str, payload: &Json) -> Result<Json, String> {
    match path {
        "/api/eval/fingerprint" => Ok(fingerprint(payload)),
        "/api/eval/record" => record(payload),
        "/api/eval/compare" => compare(payload),
        "/api/eval/activate" => activate(payload),
        "/api/eval/evidence" => evidence(payload),
        "/api/eval/list" => Ok(list(payload)),
        _ => Err("评测接口不存在".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_known_vectors() {
        assert_eq!(sha256_hex(b""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }
}
