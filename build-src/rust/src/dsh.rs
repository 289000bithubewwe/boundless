//! DSH 0.4 legacy plugin compatibility bridge.
//!
//! Exposes the five `pluginManager` RPC methods used by DSH 0.4 era plugins:
//! - pluginManager.listBundles({})
//! - pluginManager.listVersionExemptions()
//! - pluginManager.setVersionExemption(key, runtime, granted, ?)
//! - pluginManager.listVersions(name, {})
//! - pluginManager.updateBundle(name, version, { registry })
//!
//! All responses use the unified envelope `{ok:true,value}` / `{ok:false,error}`.
//! Writes (exemption / update / config) require a high-risk permission mode and an
//! explicit `confirm:true`; updates are staged, verified and rolled back on failure.

use crate::audit::data_root;
use crate::json::{self, Json};
use std::cmp::Ordering;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const DSH_HOST_VERSION: &str = "0.4.0";
pub const DSH_RUNTIME_LABEL: &str = "dsh-0.4";
pub const EXEMPTION_WARNING: &str =
    "精确版本豁免只绕过 DSH 0.4 的版本号检查，不保证插件运行时行为兼容；请仅对可信插件、单个精确版本启用，并保留本风险提示，可随时撤销。";

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn compat_root() -> PathBuf {
    let root = data_root().join("dsh-compat");
    let _ = fs::create_dir_all(&root);
    root
}

fn registry_path() -> PathBuf {
    compat_root().join("registry.json")
}

fn exemptions_path() -> PathBuf {
    compat_root().join("exemptions.json")
}

fn history_path() -> PathBuf {
    compat_root().join("history.jsonl")
}

fn backups_root() -> PathBuf {
    compat_root().join("backups")
}

fn read_json_file(path: &Path) -> Option<Json> {
    let text = fs::read_to_string(path).ok()?;
    json::parse(&text).ok()
}

fn write_json_file(path: &Path, value: &Json) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建目录：{}", e))?;
    }
    fs::write(path, json::to_string(value)).map_err(|e| format!("无法写入文件：{}", e))
}

fn append_history(entry: &Json) {
    let line = format!("{}\n", json::to_string(entry));
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(history_path()) {
        use std::io::Write;
        let _ = f.write_all(line.as_bytes());
    }
}

fn err_obj(code: &str, message: &str) -> Json {
    Json::obj(vec![
        ("ok", Json::Bool(false)),
        (
            "error",
            Json::obj(vec![
                ("code", Json::Str(code.to_string())),
                ("message", Json::Str(message.to_string())),
            ]),
        ),
    ])
}

fn ok_obj(value: Json) -> Json {
    Json::obj(vec![("ok", Json::Bool(true)), ("value", value)])
}

struct ApiError {
    code: &'static str,
    message: String,
}

impl ApiError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

fn fail(code: &'static str, message: impl Into<String>) -> Json {
    err_obj(code, &message.into())
}

fn envelope(result: Result<Json, ApiError>) -> Json {
    match result {
        Ok(v) => ok_obj(v),
        Err(e) => err_obj(e.code, &e.message),
    }
}

// ---------------------------------------------------------------------------
// Semver (zero dependency)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SemVer {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub pre: Vec<String>,
    pub raw: String,
}

impl SemVer {
    pub fn is_prerelease(&self) -> bool {
        !self.pre.is_empty()
    }
}

pub fn parse_semver(raw: &str) -> Option<SemVer> {
    let s = raw.trim().trim_start_matches('v').trim_start_matches('V');
    if s.is_empty() {
        return None;
    }
    let (core, rest) = match s.find(['-', '+']) {
        Some(i) => (&s[..i], &s[i..]),
        None => (s, ""),
    };
    let core = core.split('+').next().unwrap_or(core);
    let mut nums = core.split('.');
    let major = nums.next()?.parse::<u64>().ok()?;
    let minor = nums.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = nums.next().unwrap_or("0").parse::<u64>().ok()?;
    if nums.next().is_some() {
        return None;
    }
    let mut pre = Vec::new();
    let without_build = rest.split('+').next().unwrap_or(rest);
    if let Some(pre_str) = without_build.strip_prefix('-') {
        for part in pre_str.split('.') {
            if part.is_empty() {
                return None;
            }
            pre.push(part.to_string());
        }
    }
    Some(SemVer { major, minor, patch, pre, raw: s.to_string() })
}

fn cmp_pre(a: &[String], b: &[String]) -> Ordering {
    match (a.is_empty(), b.is_empty()) {
        (true, true) => Ordering::Equal,
        (true, false) => Ordering::Greater,
        (false, true) => Ordering::Less,
        (false, false) => {
            for (x, y) in a.iter().zip(b.iter()) {
                let xn = x.parse::<u64>().ok();
                let yn = y.parse::<u64>().ok();
                let ord = match (xn, yn) {
                    (Some(i), Some(j)) => i.cmp(&j),
                    (Some(_), None) => Ordering::Less,
                    (None, Some(_)) => Ordering::Greater,
                    (None, None) => x.cmp(y),
                };
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            a.len().cmp(&b.len())
        }
    }
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(|| cmp_pre(&self.pre, &other.pre))
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

fn wildcard(part: &str) -> bool {
    matches!(part, "*" | "x" | "X")
}

fn satisfies_one(token: &str, v: &SemVer) -> bool {
    let t = token.trim();
    if t.is_empty() || t == "*" || t == "x" || t == "X" || t == "latest" {
        return true;
    }
    let ops = [">=", "<=", ">", "<", "=", "^", "~"];
    let (op, rest) = ops
        .iter()
        .find(|o| t.starts_with(**o))
        .map(|o| (*o, t[o.len()..].trim()))
        .unwrap_or(("", t));
    if rest == "*" || rest == "x" || rest == "X" {
        return true;
    }
    let parts: Vec<&str> = rest.split('.').collect();
    if parts.iter().any(|p| wildcard(p)) {
        let major = parts.first().and_then(|p| p.parse::<u64>().ok());
        let minor = parts.get(1).and_then(|p| p.parse::<u64>().ok());
        return match (major, minor) {
            (Some(mj), Some(mi)) => v.major == mj && v.minor == mi,
            (Some(mj), None) => v.major == mj,
            _ => true,
        };
    }
    let base = match parse_semver(rest) {
        Some(b) => b,
        None => return false,
    };
    match op {
        "" | "=" => {
            if base.is_prerelease() {
                v == &base
            } else {
                v.major == base.major && v.minor == base.minor && v.patch == base.patch && !v.is_prerelease()
            }
        }
        ">=" => v >= &base,
        ">" => v > &base,
        "<=" => v <= &base,
        "<" => v < &base,
        "^" => {
            if v < &base {
                return false;
            }
            let upper = if base.major > 0 {
                SemVer { major: base.major + 1, minor: 0, patch: 0, pre: vec![], raw: String::new() }
            } else if base.minor > 0 {
                SemVer { major: 0, minor: base.minor + 1, patch: 0, pre: vec![], raw: String::new() }
            } else {
                SemVer { major: 0, minor: 0, patch: base.patch + 1, pre: vec![], raw: String::new() }
            };
            v < &upper
        }
        "~" => {
            if v < &base {
                return false;
            }
            let upper = SemVer { major: base.major, minor: base.minor + 1, patch: 0, pre: vec![], raw: String::new() };
            v < &upper
        }
        _ => false,
    }
}

pub fn satisfies_range(range: &str, version: &SemVer) -> bool {
    let r = range.trim();
    if r.is_empty() || r == "*" || r == "x" {
        return true;
    }
    // OR groups separated by ||
    let groups = r.split("||").collect::<Vec<_>>();
    groups.iter().any(|group| {
        let g = group.trim();
        if g.is_empty() {
            return true;
        }
        let hyphen = g.split_once(" - ");
        if let Some((lo, hi)) = hyphen {
            let ok_lo = parse_semver(lo).map(|s| version >= &s).unwrap_or(true);
            let ok_hi = parse_semver(hi).map(|s| version <= &s).unwrap_or(true);
            return ok_lo && ok_hi;
        }
        let tokens: Vec<String> = g
            .split(|c: char| c.is_whitespace() || c == ',')
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.trim().to_string())
            .collect();
        if tokens.is_empty() {
            return true;
        }
        let mut i = 0;
        while i < tokens.len() {
            let tok = tokens[i].clone();
            // Handle forms like ">= 1.2.3" split into two tokens.
            if matches!(tok.as_str(), ">=" | "<=" | ">" | "<" | "=" | "^" | "~") && i + 1 < tokens.len() {
                if !satisfies_one(&format!("{}{}", tok, tokens[i + 1]), version) {
                    return false;
                }
                i += 2;
                continue;
            }
            if !satisfies_one(&tok, version) {
                return false;
            }
            i += 1;
        }
        true
    })
}

// ---------------------------------------------------------------------------
// Bundle / registry inspection
// ---------------------------------------------------------------------------

fn safe_plugin_name(name: &str) -> bool {
    if name.is_empty() || name.len() > 96 {
        return false;
    }
    let ok_chars = |s: &str| {
        s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
    };
    if let Some(rest) = name.strip_prefix("@deepseek-ai/") {
        return !rest.is_empty() && ok_chars(rest);
    }
    if name.starts_with('@') {
        // Other scoped packages are allowed only if each segment follows safe charset.
        let mut parts = name.split('/');
        let scope = parts.next().unwrap_or("");
        let pkg = parts.next().unwrap_or("");
        return parts.next().is_none()
            && scope.len() > 1
            && scope[1..].chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
            && !pkg.is_empty()
            && ok_chars(pkg);
    }
    ok_chars(name)
}

pub fn is_official_bundle(name: &str, manifest: Option<&Json>) -> bool {
    if let Some(m) = manifest {
        if m.bool_field("official") {
            return true;
        }
        let publisher = m.str_field("publisher");
        let author = m.str_field("author");
        if publisher.eq_ignore_ascii_case("deepseek-ai") || author.to_ascii_lowercase().contains("deepseek") {
            return true;
        }
    }
    name.starts_with("@deepseek-ai/")
}

fn manifest_in_dir(dir: &Path) -> Option<(Json, PathBuf)> {
    for name in ["package.json", "plugin.json", "manifest.json"] {
        let p = dir.join(name);
        if p.is_file() {
            if let Some(v) = read_json_file(&p) {
                if matches!(v, Json::Obj(_)) {
                    return Some((v, p));
                }
            }
        }
    }
    None
}

fn manifest_name_version(manifest: &Json) -> (String, String) {
    let name = {
        let n = manifest.str_field("name");
        if !n.trim().is_empty() {
            n.trim().to_string()
        } else {
            manifest.str_field("id").trim().to_string()
        }
    };
    let version = manifest.str_field("version").trim().to_string();
    (name, version)
}

fn manifest_requirement(manifest: &Json) -> String {
    let candidates = [
        ["engines", "dsh"],
        ["engines", "dsh-runtime"],
        ["engines", "dshVersion"],
        ["dsh", "requires"],
        ["dsh", "engines"],
        ["compat", "dsh"],
    ];
    for path in candidates {
        let mut cur = Some(manifest);
        for key in path {
            cur = cur.and_then(|c| c.get(key));
        }
        if let Some(Json::Str(s)) = cur {
            if !s.trim().is_empty() {
                return s.trim().to_string();
            }
        }
    }
    // package.json style `peerDependencies: { "dsh": "..." }`
    if let Some(pd) = manifest.get("peerDependencies") {
        let s = pd.str_field("dsh");
        if !s.trim().is_empty() {
            return s.trim().to_string();
        }
    }
    format!("^{}", DSH_HOST_VERSION)
}

fn manifest_restart_required(manifest: &Json) -> bool {
    manifest.bool_field("requiresRestart")
        || manifest.bool_field("restartRequired")
        || manifest.get("boundlss").map(|b| b.bool_field("requiresRestart")).unwrap_or(false)
        || manifest.get("dsh").map(|b| b.bool_field("requiresRestart")).unwrap_or(false)
}

fn manifest_is_dsh_legacy(dir: &Path, manifest: &Json) -> bool {
    if manifest.get("engines").and_then(|e| e.get("dsh")).is_some() {
        return true;
    }
    if manifest.get("dsh").is_some() {
        return true;
    }
    if manifest.bool_field("dshLegacy") {
        return true;
    }
    let has_patch = dir.join("cordis.patch.yml").is_file() || dir.join("dsh.yml").is_file();
    if has_patch {
        return true;
    }
    let deps = manifest.get("dependencies");
    if let Some(d) = deps {
        if d.get("cordis").is_some() || d.get("@deepseek-ai/dsh-tools").is_some() {
            return true;
        }
    }
    false
}

fn load_exemptions() -> Vec<Json> {
    match read_json_file(&exemptions_path()) {
        Some(v) => match v.get("exemptions") {
            Some(Json::Arr(a)) => a.clone(),
            _ => Vec::new(),
        },
        None => Vec::new(),
    }
}

fn save_exemptions(items: &[Json]) -> Result<(), String> {
    write_json_file(
        &exemptions_path(),
        &Json::obj(vec![
            ("version", Json::Num(1.0)),
            ("warning", Json::Str(EXEMPTION_WARNING.to_string())),
            ("exemptions", Json::Arr(items.to_vec())),
        ]),
    )
}

fn exemption_active(items: &[Json], name: &str, version: &str) -> Option<Json> {
    for e in items {
        if !e.bool_field("granted") {
            continue;
        }
        let key = e.str_field("key");
        let entry_name = e.str_field("name");
        let entry_ver = e.str_field("version");
        let key_match = key == format!("{}@{}", name, version)
            || (entry_name == name && entry_ver == version)
            || key == name && entry_ver == version;
        if key_match {
            return Some(e.clone());
        }
    }
    None
}

fn parse_name_version_from_key(key: &str) -> (String, String) {
    let k = key.trim();
    if let Some(idx) = k.rfind('@') {
        if idx > 0 {
            let name = &k[..idx];
            let ver = &k[idx + 1..];
            if parse_semver(ver).is_some() {
                return (name.to_string(), ver.to_string());
            }
        }
    }
    (k.to_string(), String::new())
}

struct RegistryBundle {
    name: String,
    versions: Vec<RegistryVersion>,
    official: bool,
}

struct RegistryVersion {
    version: String,
    requires: String,
    source: Option<String>,
    prerelease: bool,
    deprecated: Option<String>,
    official: Option<bool>,
}

fn parse_registry_value(value: &Json, base_dir: Option<&Path>) -> Vec<RegistryBundle> {
    let mut out = Vec::new();
    let arr = match value {
        Json::Arr(a) => a.clone(),
        Json::Obj(_) => value.get("bundles").and_then(|b| b.as_array()).cloned().unwrap_or_default(),
        _ => Vec::new(),
    };
    for b in arr {
        let name = b.str_field("name").trim().to_string();
        if name.is_empty() {
            continue;
        }
        let official = b.bool_field("official") || name.starts_with("@deepseek-ai/");
        let mut versions = Vec::new();
        if let Some(Json::Arr(vs)) = b.get("versions") {
            for v in vs {
                let ver = if let Json::Str(s) = v {
                    s.trim().to_string()
                } else {
                    v.str_field("version").trim().to_string()
                };
                if ver.is_empty() {
                    continue;
                }
                let requires = if let Json::Str(s) = v {
                    String::new()
                } else {
                    let r = v.str_field("requires");
                    if r.trim().is_empty() {
                        let e = v.get("engines").and_then(|x| x.get("dsh")).and_then(|x| match x {
                            Json::Str(s) => Some(s.clone()),
                            _ => None,
                        });
                        e.unwrap_or_else(|| format!("^{}", DSH_HOST_VERSION))
                    } else {
                        r
                    }
                };
                let source = if let Json::Str(s) = v {
                    None
                } else {
                    let s = v.str_field("source");
                    if s.trim().is_empty() {
                        v.str_field("path").trim().to_string().into_if_nonempty()
                    } else {
                        let s = s.trim().to_string();
                        if let Some(base) = base_dir {
                            let p = Path::new(&s);
                            if p.is_absolute() {
                                Some(s)
                            } else {
                                Some(base.join(p).to_string_lossy().to_string())
                            }
                        } else {
                            Some(s)
                        }
                    }
                };
                let prerelease = if let Json::Str(_) = v {
                    parse_semver(&ver).map(|s| s.is_prerelease()).unwrap_or(false)
                } else {
                    v.bool_field("prerelease") || parse_semver(&ver).map(|s| s.is_prerelease()).unwrap_or(false)
                };
                let deprecated = if let Json::Str(_) = v {
                    None
                } else {
                    let d = v.str_field("deprecated");
                    d.trim().to_string().into_if_nonempty()
                };
                let off = if let Json::Str(_) = v { None } else { v.get("official").map(|x| x.bool_field("official")) };
                versions.push(RegistryVersion {
                    version: ver,
                    requires,
                    source,
                    prerelease,
                    deprecated,
                    official: off,
                });
            }
        }
        if let Some(ver) = b.get("latest").map(|x| x.str_field("latest")).filter(|s| !s.trim().is_empty()) {
            if !versions.iter().any(|x| x.version == ver) {
                versions.push(RegistryVersion {
                    version: ver,
                    requires: b.str_field("requires"),
                    source: b.str_field("source").trim().to_string().into_if_nonempty(),
                    prerelease: false,
                    deprecated: None,
                    official: None,
                });
            }
        }
        out.push(RegistryBundle { name, versions, official });
    }
    out
}

trait IntoIfNonEmpty {
    fn into_if_nonempty(self) -> Option<String>;
}

impl IntoIfNonEmpty for String {
    fn into_if_nonempty(self) -> Option<String> {
        if self.trim().is_empty() {
            None
        } else {
            Some(self)
        }
    }
}

fn registry_from_arg(value: Option<&Json>) -> Option<(Vec<RegistryBundle>, Option<PathBuf>)> {
    let v = value?;
    match v {
        Json::Str(s) => {
            let p = PathBuf::from(s.trim());
            if p.is_dir() {
                // Directory containing a package: synthesize a single-version bundle.
                let (m, _) = manifest_in_dir(&p)?;
                let (name, version) = manifest_name_version(&m);
                if name.is_empty() || version.is_empty() {
                    return None;
                }
                return Some((
                    vec![RegistryBundle {
                        name,
                        versions: vec![RegistryVersion {
                            version,
                            requires: manifest_requirement(&m),
                            source: Some(p.to_string_lossy().to_string()),
                            prerelease: parse_semver(&m.str_field("version")).map(|s| s.is_prerelease()).unwrap_or(false),
                            deprecated: None,
                            official: Some(is_official_bundle(&m.str_field("name"), Some(&m))),
                        }],
                        official: false,
                    }],
                    Some(p.parent().map(|x| x.to_path_buf()).unwrap_or_else(|| PathBuf::from("."))),
                ));
            }
            if p.is_file() {
                let parsed = read_json_file(&p)?;
                let base = p.parent().map(|x| x.to_path_buf());
                return Some((parse_registry_value(&parsed, base.as_deref()), base));
            }
            None
        }
        Json::Obj(_) => {
            let bundles = parse_registry_value(v, None);
            if bundles.is_empty() {
                None
            } else {
                Some((bundles, None))
            }
        }
        _ => None,
    }
}

fn stored_registry() -> Vec<RegistryBundle> {
    match read_json_file(&registry_path()) {
        Some(v) => parse_registry_value(&v, None),
        None => Vec::new(),
    }
}

fn installed_manifests() -> Vec<(String, PathBuf, Json)> {
    let mut out = Vec::new();
    let dir = crate::plugins::plugins_dir();
    if let Ok(rd) = fs::read_dir(&dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if !p.is_dir() {
                continue;
            }
            let fname = entry.file_name().to_string_lossy().to_string();
            if fname.starts_with('.') || fname.starts_with('_') {
                continue;
            }
            if let Some((m, _)) = manifest_in_dir(&p) {
                let (name, _) = manifest_name_version(&m);
                let name = if name.is_empty() { fname } else { name };
                out.push((name, p, m));
            }
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

fn compatibility_for(name: &str, version: &str, requires: &str, exemptions: &[Json]) -> (bool, String, Vec<String>) {
    let mut reasons = Vec::new();
    let parsed = match parse_semver(version) {
        Some(v) => v,
        None => {
            return (false, "invalid".to_string(), vec![format!("无法解析版本号：{}", version)]);
        }
    };
    if parsed.is_prerelease() {
        reasons.push("预发布版本默认跳过，不参与兼容更新".to_string());
        return (false, "prerelease".to_string(), reasons);
    }
    let req = if requires.trim().is_empty() { format!("^{}", DSH_HOST_VERSION) } else { requires.to_string() };
    let host = parse_semver(DSH_HOST_VERSION).unwrap();
    let satisfies = satisfies_range(&req, &host);
    if satisfies {
        return (true, "range".to_string(), reasons);
    }
    reasons.push(format!("要求 dsh {}，当前兼容宿主 {} 不满足", req, DSH_HOST_VERSION));
    if exemption_active(exemptions, name, version).is_some() {
        return (true, "exemption".to_string(), reasons);
    }
    (false, "incompatible".to_string(), reasons)
}

fn installed_bundle_map() -> Vec<(String, PathBuf, String, String, bool)> {
    installed_manifests()
        .into_iter()
        .map(|(name, dir, m)| {
            let (_, version) = manifest_name_version(&m);
            let req = manifest_requirement(&m);
            let dsh = manifest_is_dsh_legacy(&dir, &m);
            (name, dir, version, req, dsh)
        })
        .collect()
}

fn build_versions_for(
    name: &str,
    registry: &[RegistryBundle],
    installed: &[(String, PathBuf, String, String, bool)],
    exemptions: &[Json],
    version_arg: Option<&str>,
) -> Vec<Json> {
    let mut rows: Vec<Json> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    let installed_ver = installed.iter().find(|(n, _, _, _, _)| n == name).map(|(_, _, v, _, _)| v.clone());
    if let Some(reg) = registry.iter().find(|b| b.name == name) {
        for v in &reg.versions {
            let effective_prerelease = v.prerelease || parse_semver(&v.version).map(|s| s.is_prerelease()).unwrap_or(false);
            let mut requires = v.requires.clone();
            if requires.trim().is_empty() {
                requires = format!("^{}", DSH_HOST_VERSION);
            }
            let mut compatible = false;
            let mut via = String::from("none");
            let mut reasons = Vec::new();
            if effective_prerelease {
                reasons.push("预发布版本默认跳过，不参与兼容更新".to_string());
            } else {
                let (ok, via_s, rs) = compatibility_for(name, &v.version, &requires, exemptions);
                compatible = ok;
                via = via_s;
                reasons = rs;
            }
            let source_available = v.source.as_ref().map(|s| Path::new(s).exists() || Path::new(s).is_dir()).unwrap_or(false);
            rows.push(Json::obj(vec![
                ("version", Json::Str(v.version.clone())),
                ("prerelease", Json::Bool(effective_prerelease)),
                ("compatible", Json::Bool(compatible)),
                ("via", Json::Str(via)),
                ("requirements", Json::Str(requires)),
                ("deprecated", Json::Str(v.deprecated.clone().unwrap_or_default())),
                ("official", Json::Bool(v.official.unwrap_or(reg.official))),
                ("installed", Json::Bool(installed_ver.as_deref() == Some(v.version.as_str()))),
                ("sourceAvailable", Json::Bool(source_available)),
                ("source", Json::Str(v.source.clone().unwrap_or_default())),
                ("reasons", Json::Arr(reasons.into_iter().map(Json::Str).collect())),
            ]));
            seen.push(v.version.clone());
        }
    }
    // Include installed version even if no registry entry exists.
    if let Some((_, _, ver, req, _)) = installed.iter().find(|(n, _, _, _, _)| n == name) {
        if !ver.is_empty() && !seen.iter().any(|v| v == ver) {
            let prerelease = parse_semver(ver).map(|s| s.is_prerelease()).unwrap_or(false);
            let (ok, via, reasons) = if prerelease {
                (false, "prerelease".to_string(), vec!["预发布版本默认跳过".to_string()])
            } else {
                compatibility_for(name, ver, req, exemptions)
            };
            rows.push(Json::obj(vec![
                ("version", Json::Str(ver.clone())),
                ("prerelease", Json::Bool(prerelease)),
                ("compatible", Json::Bool(ok)),
                ("via", Json::Str(via)),
                ("requirements", Json::Str(req.clone())),
                ("deprecated", Json::Str(String::new())),
                ("official", Json::Bool(name.starts_with("@deepseek-ai/"))),
                ("installed", Json::Bool(true)),
                ("sourceAvailable", Json::Bool(false)),
                ("source", Json::Str(String::new())),
                ("reasons", Json::Arr(reasons.into_iter().map(Json::Str).collect())),
            ]));
        }
    }
    if let Some(target) = version_arg {
        rows.retain(|r| r.str_field("version") == target);
    }
    rows.sort_by(|a, b| {
        let av = parse_semver(&a.str_field("version"));
        let bv = parse_semver(&b.str_field("version"));
        match (av, bv) {
            (Some(x), Some(y)) => y.cmp(&x),
            _ => b.str_field("version").cmp(&a.str_field("version")),
        }
    });
    rows
}

fn high_risk_write_allowed(payload: &Json, params: &Json) -> Result<(), ApiError> {
    let mode = {
        let m = payload.str_field("mode").trim().to_string();
        if m.is_empty() { payload.str_field("permissionMode").trim().to_string() } else { m }
    };
    let mode_eff = if mode.is_empty() {
        let m2 = params.str_field("mode").trim().to_string();
        if m2.is_empty() { params.str_field("permissionMode").trim().to_string() } else { m2 }
    } else {
        mode
    };
    if !matches!(mode_eff.as_str(), "fullAccess" | "autoReview") {
        return Err(ApiError::new(
            "PERMISSION_DENIED",
            "更新插件与设置版本豁免需要「完全权限」或「自动审查」权限模式，且必须由用户明确确认。",
        ));
    }
    let confirm = payload.bool_field("confirm") || params.bool_field("confirm");
    if !confirm {
        return Err(ApiError::new(
            "CONFIRM_REQUIRED",
            "这是高危写操作：需要显式传入 confirm:true 表示用户已确认（不要代替用户自动确认）。",
        ));
    }
    Ok(())
}

fn params_values(payload: &Json) -> Vec<Json> {
    match payload.get("params") {
        Some(Json::Arr(a)) => a.clone(),
        Some(Json::Obj(_)) => vec![payload.get("params").cloned().unwrap_or(Json::Null)],
        _ => Vec::new(),
    }
}

fn arg_str(args: &[Json], idx: usize, key: &str) -> String {
    if let Some(v) = args.first() {
        if matches!(v, Json::Obj(_)) {
            let s = v.str_field(key);
            if !s.trim().is_empty() {
                return s;
            }
        }
    }
    if let Some(Json::Str(s)) = args.get(idx) {
        return s.clone();
    }
    if let Some(v) = args.get(idx) {
        if matches!(v, Json::Obj(_)) {
            return v.str_field(key);
        }
    }
    String::new()
}

fn arg_json(args: &[Json], idx: usize, key: &str) -> Option<Json> {
    if let Some(v) = args.first() {
        if matches!(v, Json::Obj(_)) {
            if let Some(x) = v.get(key) {
                if !matches!(x, Json::Null) {
                    return Some(x.clone());
                }
            }
        }
    }
    args.get(idx).cloned()
}

// ---------------------------------------------------------------------------
// RPC methods
// ---------------------------------------------------------------------------

fn rpc_list_bundles() -> Result<Json, ApiError> {
    let exemptions = load_exemptions();
    let registry = stored_registry();
    let installed = installed_bundle_map();
    let mut names: Vec<String> = Vec::new();
    for (n, _, _, _, _) in &installed {
        if !names.contains(n) {
            names.push(n.clone());
        }
    }
    for b in &registry {
        if !names.contains(&b.name) {
            names.push(b.name.clone());
        }
    }
    let mut bundles = Vec::new();
    for name in names {
        let inst = installed.iter().find(|(n, _, _, _, _)| n == &name);
        let manifest = installed_manifests()
            .into_iter()
            .find(|(n, _, _)| n == &name)
            .map(|(_, _, m)| m);
        let installed_version = inst.map(|(_, _, v, _, _)| v.clone()).unwrap_or_default();
        let requires = inst.map(|(_, _, _, r, _)| r.clone()).unwrap_or_else(|| format!("^{}", DSH_HOST_VERSION));
        let dsh_legacy = inst.map(|(_, _, _, _, d)| *d).unwrap_or(true);
        let (compatible, via, reasons) = if installed_version.is_empty() {
            (false, "unavailable".to_string(), vec!["尚未安装".to_string()])
        } else if !dsh_legacy {
            (false, "none".to_string(), vec!["不是 DSH 0.4 旧插件格式（未发现 engines.dsh / cordis.patch.yml 等线索）".to_string()])
        } else {
            compatibility_for(&name, &installed_version, &requires, &exemptions)
        };
        let versions = build_versions_for(&name, &registry, &installed, &exemptions, None);
        let official = is_official_bundle(&name, manifest.as_ref())
            || registry.iter().find(|b| b.name == name).map(|b| b.official).unwrap_or(false);
        let available = inst.is_some();
        let mut incompatible_reasons = reasons.clone();
        if !dsh_legacy && inst.is_some() {
            incompatible_reasons.push("missing-dsh-legacy-marker".to_string());
        }
        bundles.push(Json::obj(vec![
            ("name", Json::Str(name.clone())),
            ("version", Json::Str(installed_version)),
            ("runtime", Json::Str(DSH_RUNTIME_LABEL.to_string())),
            ("requirements", Json::Str(requires)),
            ("installed", Json::Bool(inst.is_some())),
            ("available", Json::Bool(available)),
            ("official", Json::Bool(official)),
            ("dshLegacy", Json::Bool(dsh_legacy)),
            ("compatible", Json::Bool(compatible)),
            ("via", Json::Str(via)),
            ("incompatibleReasons", Json::Arr(incompatible_reasons.into_iter().map(Json::Str).collect())),
            ("versions", Json::Arr(versions)),
        ]));
    }
    Ok(Json::obj(vec![
        ("runtimeVersion", Json::Str(DSH_HOST_VERSION.to_string())),
        ("runtimeLabel", Json::Str(DSH_RUNTIME_LABEL.to_string())),
        ("bundles", Json::Arr(bundles)),
        ("warnings", Json::Arr(vec![Json::Str(EXEMPTION_WARNING.to_string())])),
    ]))
}

fn rpc_list_exemptions() -> Result<Json, ApiError> {
    let items = load_exemptions();
    Ok(Json::obj(vec![
        ("exemptions", Json::Arr(items)),
        ("warning", Json::Str(EXEMPTION_WARNING.to_string())),
    ]))
}

fn rpc_set_exemption(payload: &Json, args: &[Json]) -> Result<Json, ApiError> {
    let params = args.first().cloned().unwrap_or(Json::Null);
    high_risk_write_allowed(payload, &params)?;
    let key = arg_str(args, 0, "key").trim().to_string();
    if key.is_empty() {
        return Err(ApiError::new("INVALID_ARGS", "setVersionExemption 需要 key（如 @deepseek-ai/dsh-foo@1.2.3）"));
    }
    let runtime = {
        let r = arg_str(args, 1, "runtime").trim().to_string();
        if r.is_empty() { DSH_RUNTIME_LABEL.to_string() } else { r }
    };
    let granted = match args.get(2) {
        Some(Json::Bool(b)) => *b,
        Some(other) => other.bool_field("granted"),
        _ => false,
    };
    let (name, version) = parse_name_version_from_key(&key);
    if version.is_empty() {
        return Err(ApiError::new("INVALID_ARGS", "豁免只能绑定单个精确版本，key 必须是 name@x.y.z"));
    }
    if !safe_plugin_name(&name) {
        return Err(ApiError::new("INVALID_ARGS", format!("插件名不符合安全名称规则：{}", name)));
    }
    let parsed = parse_semver(&version)
        .ok_or_else(|| ApiError::new("INVALID_ARGS", format!("无法解析精确版本号：{}", version)))?;
    if parsed.is_prerelease() {
        return Err(ApiError::new("PRERELEASE_NOT_EXEMPTABLE", "预发布版本不参与兼容更新，也不能设置版本豁免"));
    }
    let mut items = load_exemptions();
    items.retain(|e| e.str_field("key") != key || e.str_field("runtime") != runtime);
    items.push(Json::obj(vec![
        ("key", Json::Str(key.clone())),
        ("name", Json::Str(name.clone())),
        ("version", Json::Str(version.clone())),
        ("runtime", Json::Str(runtime.clone())),
        ("granted", Json::Bool(granted)),
        ("warning", Json::Str(EXEMPTION_WARNING.to_string())),
        ("updatedAt", Json::Num(now_ms() as f64)),
    ]));
    save_exemptions(&items).map_err(|e| ApiError::new("IO_ERROR", e))?;
    append_history(&Json::obj(vec![
        ("at", Json::Num(now_ms() as f64)),
        ("action", Json::Str("setVersionExemption".to_string())),
        ("key", Json::Str(key.clone())),
        ("runtime", Json::Str(runtime.clone())),
        ("granted", Json::Bool(granted)),
    ]));
    let active = exemption_active(&items, &name, &version).is_some();
    Ok(Json::obj(vec![
        ("key", Json::Str(key)),
        ("runtime", Json::Str(runtime)),
        ("granted", Json::Bool(granted)),
        ("active", Json::Bool(active)),
        ("warning", Json::Str(EXEMPTION_WARNING.to_string())),
        ("exemptions", Json::Arr(items)),
    ]))
}

fn rpc_list_versions(args: &[Json]) -> Result<Json, ApiError> {
    // Signature: listVersions(name, { registry? })
    let name = arg_str(args, 0, "name").trim().to_string();
    if name.is_empty() {
        return Err(ApiError::new("INVALID_ARGS", "listVersions 需要插件 name"));
    }
    if !safe_plugin_name(&name) {
        return Err(ApiError::new("INVALID_ARGS", format!("插件名不符合安全名称规则：{}", name)));
    }
    let opts = args.get(1).cloned().unwrap_or(Json::Null);
    let custom = registry_from_arg(opts.get("registry"));
    let registry = match custom {
        Some((r, _)) => r,
        None => stored_registry(),
    };
    let exemptions = load_exemptions();
    let installed = installed_bundle_map();
    let versions = build_versions_for(&name, &registry, &installed, &exemptions, None);
    let latest_compatible = versions
        .iter()
        .find(|v| v.bool_field("compatible") && !v.bool_field("prerelease"))
        .map(|v| v.str_field("version"))
        .unwrap_or_default();
    let installed_version = installed
        .iter()
        .find(|(n, _, _, _, _)| n == &name)
        .map(|(_, _, v, _, _)| v.clone())
        .unwrap_or_default();
    Ok(Json::obj(vec![
        ("name", Json::Str(name)),
        ("runtimeVersion", Json::Str(DSH_HOST_VERSION.to_string())),
        ("installedVersion", Json::Str(installed_version)),
        ("latestCompatible", Json::Str(latest_compatible)),
        ("versions", Json::Arr(versions)),
    ]))
}

fn copy_dir_all(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let to = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_all(&entry.path(), &to)?;
        } else if ty.is_file() {
            fs::copy(entry.path(), &to)?;
        }
    }
    Ok(())
}

fn remove_dir_quiet(p: &Path) {
    if p.exists() {
        let _ = fs::remove_dir_all(p);
    }
}

fn resolve_update_source(name: &str, version: &str, registry_arg: Option<&Json>) -> Result<PathBuf, ApiError> {
    let regs = match registry_from_arg(registry_arg) {
        Some((r, _)) => r,
        None => stored_registry(),
    };
    let bundle = regs
        .iter()
        .find(|b| b.name == name)
        .ok_or_else(|| ApiError::new("BUNDLE_NOT_FOUND", format!("registry 中找不到插件 {} 的版本信息", name)))?;
    let entry = bundle
        .versions
        .iter()
        .find(|v| v.version == version)
        .ok_or_else(|| ApiError::new("VERSION_NOT_FOUND", format!("registry 中没有 {}@{}", name, version)))?;
    let src = entry
        .source
        .clone()
        .ok_or_else(|| ApiError::new("SOURCE_UNAVAILABLE", format!("{}@{} 没有可用的本地包来源（source）", name, version)))?;
    let p = PathBuf::from(&src);
    if !p.is_dir() {
        return Err(ApiError::new(
            "SOURCE_UNAVAILABLE",
            format!("{}@{} 的本地包目录不存在或暂不可用：{}（离线模式下不会自动下载）", name, version, src),
        ));
    }
    Ok(p)
}

fn rpc_update_bundle(payload: &Json, args: &[Json]) -> Result<Json, ApiError> {
    let params = args.first().cloned().unwrap_or(Json::Null);
    high_risk_write_allowed(payload, &params)?;
    let name = arg_str(args, 0, "name").trim().to_string();
    let version = arg_str(args, 1, "version").trim().to_string();
    if name.is_empty() || version.is_empty() {
        return Err(ApiError::new("INVALID_ARGS", "updateBundle 需要 name 与 version"));
    }
    if !safe_plugin_name(&name) {
        return Err(ApiError::new("INVALID_ARGS", format!("插件名不符合安全名称规则：{}", name)));
    }
    let target_sem = parse_semver(&version)
        .ok_or_else(|| ApiError::new("INVALID_ARGS", format!("无法解析目标版本号：{}", version)))?;
    if target_sem.is_prerelease() {
        return Err(ApiError::new("PRERELEASE_SKIPPED", "预发布版本默认跳过，不执行更新"));
    }
    let opts = args.get(2).cloned().unwrap_or(Json::Null);
    let registry_arg = opts.get("registry").cloned();

    // Check compatibility against registry requirement first.
    let registry_before = match registry_from_arg(registry_arg.as_ref()) {
        Some((r, _)) => r,
        None => stored_registry(),
    };
    let registry_requires = registry_before
        .iter()
        .find(|b| b.name == name)
        .and_then(|b| b.versions.iter().find(|v| v.version == version))
        .map(|v| v.requires.clone())
        .unwrap_or_else(|| format!("^{}", DSH_HOST_VERSION));
    let exemptions = load_exemptions();
    let (compatible, via, reasons) = compatibility_for(&name, &version, &registry_requires, &exemptions);
    if !compatible {
        return Err(ApiError::new(
            "INCOMPATIBLE_VERSION",
            format!("{}@{} 与 DSH {} 不兼容：{}；如确需精确版本豁免，请先由用户确认并调用 setVersionExemption。", name, version, DSH_HOST_VERSION, reasons.join("；")),
        ));
    }

    let src = resolve_update_source(&name, &version, registry_arg.as_ref())?;
    let (src_manifest, _) = manifest_in_dir(&src)
        .ok_or_else(|| ApiError::new("INVALID_PACKAGE", "目标包目录缺少 package.json / plugin.json"))?;
    let (src_name, src_version) = manifest_name_version(&src_manifest);
    if !src_name.is_empty() && src_name != name {
        return Err(ApiError::new("PACKAGE_MISMATCH", format!("目标包 name={} 与请求 {} 不一致", src_name, name)));
    }
    if src_version != version {
        return Err(ApiError::new("PACKAGE_MISMATCH", format!("目标包 version={} 与请求 {} 不一致", src_version, version)));
    }

    let plugins_dir = crate::plugins::plugins_dir();
    let final_dir = plugins_dir.join(&name);
    let installed = installed_manifests();
    let installed_info = installed.iter().find(|(n, _, _)| n == &name);
    let from_version = installed_info
        .map(|(_, _, m)| manifest_name_version(m).1)
        .unwrap_or_default();
    let existing_dir = installed_info.map(|(_, p, _)| p.clone()).unwrap_or_else(|| final_dir.clone());

    if from_version == version && existing_dir.is_dir() {
        return Ok(Json::obj(vec![
            ("name", Json::Str(name)),
            ("from", Json::Str(from_version)),
            ("to", Json::Str(version)),
            ("status", Json::Str("applied".to_string())),
            ("changed", Json::Bool(false)),
            ("rolledBack", Json::Bool(false)),
            ("backupPath", Json::Str(String::new())),
            ("via", Json::Str(via)),
            ("warning", Json::Str(EXEMPTION_WARNING.to_string())),
        ]));
    }

    let ts = now_ms();
    let safe_name = name.replace(['@', '/', '\\'], "_");
    let backup_dir = backups_root().join(format!("{}-{}-{}", safe_name, from_version.replace('.', "_"), ts));
    fs::create_dir_all(backups_root()).map_err(|e| ApiError::new("IO_ERROR", format!("无法创建备份目录：{}", e)))?;
    let had_existing = existing_dir.is_dir();
    if had_existing {
        if let Err(e) = copy_dir_all(&existing_dir, &backup_dir) {
            return Err(ApiError::new("BACKUP_FAILED", format!("更新前备份失败，已取消更新：{}", e)));
        }
    }

    // Stage next to the plugins dir, then swap.
    let stage_dir = plugins_dir.join(format!(".dsh_stage_{}_{}", ts, safe_name));
    let old_dir = plugins_dir.join(format!(".dsh_old_{}_{}", ts, safe_name));
    if let Err(e) = copy_dir_all(&src, &stage_dir) {
        remove_dir_quiet(&stage_dir);
        return Ok(Json::obj(vec![
            ("name", Json::Str(name)),
            ("from", Json::Str(from_version.clone())),
            ("to", Json::Str(version)),
            ("status", Json::Str("failed".to_string())),
            ("rolledBack", Json::Bool(!had_existing || existing_dir.exists())),
            ("backupPath", Json::Str(if had_existing { backup_dir.to_string_lossy().to_string() } else { String::new() })),
            ("error", Json::Str(format!("写入暂存目录失败：{}", e))),
            ("via", Json::Str(via)),
        ]));
    }
    let mut wrote = false;
    let mut moved_old = false;
    let mut failure: Option<String> = None;
    if let Some((m, _)) = manifest_in_dir(&stage_dir) {
        let (_, sv) = manifest_name_version(&m);
        if sv != version {
            failure = Some(format!("暂存目录复验失败：manifest version={}，期望 {}", sv, version));
        }
    } else {
        failure = Some("暂存目录缺少可解析的插件清单".to_string());
    }
    let restart_required = manifest_in_dir(&stage_dir).map(|(m, _)| manifest_restart_required(&m)).unwrap_or(false);

    if failure.is_none() {
        if had_existing {
            if let Err(e) = fs::rename(&existing_dir, &old_dir) {
                failure = Some(format!("无法移开旧版本目录：{}", e));
            } else {
                moved_old = true;
            }
        }
        if failure.is_none() {
            if let Err(e) = fs::rename(&stage_dir, &final_dir) {
                failure = Some(format!("无法切换到新版本目录：{}", e));
            } else {
                wrote = true;
            }
        }
    }

    if failure.is_none() {
        // Post-write verification (TOCTOU recheck after swap).
        match manifest_in_dir(&final_dir) {
            Some((m, _)) => {
                let (n2, v2) = manifest_name_version(&m);
                if v2 != version || (!n2.is_empty() && n2 != name) {
                    failure = Some(format!("更新后复验失败：清单为 {}@{}，期望 {}@{}", n2, v2, name, version));
                }
            }
            None => failure = Some("更新后复验失败：无法读取新版本清单".to_string()),
        }
    }

    if let Some(err) = failure {
        // Roll back on any failure.
        remove_dir_quiet(&stage_dir);
        if wrote {
            remove_dir_quiet(&final_dir);
        }
        let mut restored = !had_existing;
        if had_existing {
            if moved_old && old_dir.is_dir() {
                restored = fs::rename(&old_dir, &existing_dir).is_ok();
            } else if backup_dir.is_dir() {
                restored = copy_dir_all(&backup_dir, &existing_dir).is_ok();
            }
        }
        if had_existing && !restored {
            if backup_dir.is_dir() {
                restored = fs::rename(&backup_dir, &existing_dir).is_ok() || copy_dir_all(&backup_dir, &existing_dir).is_ok();
            }
        }
        if !had_existing && !wrote {
            restored = true;
        }
        let report = Json::obj(vec![
            ("name", Json::Str(name.clone())),
            ("from", Json::Str(from_version.clone())),
            ("to", Json::Str(version.clone())),
            ("status", Json::Str("failed".to_string())),
            ("rolledBack", Json::Bool(restored)),
            ("backupPath", Json::Str(if had_existing { backup_dir.to_string_lossy().to_string() } else { String::new() })),
            ("error", Json::Str(err.clone())),
            ("via", Json::Str(via)),
        ]);
        let mut hist = report.clone();
        if let Json::Obj(items) = &mut hist {
            items.insert(0, ("at".to_string(), Json::Num(ts as f64)));
            items.insert(0, ("action".to_string(), Json::Str("updateBundle".to_string())));
        }
        append_history(&hist);
        return Ok(report);
    }

    remove_dir_quiet(&old_dir);
    let status = if restart_required { "restart-required" } else { "applied" };
    let report = Json::obj(vec![
        ("name", Json::Str(name.clone())),
        ("from", Json::Str(from_version.clone())),
        ("to", Json::Str(version.clone())),
        ("status", Json::Str(status.to_string())),
        ("changed", Json::Bool(true)),
        ("rolledBack", Json::Bool(false)),
        ("backupPath", Json::Str(if had_existing { backup_dir.to_string_lossy().to_string() } else { String::new() })),
        ("backupNote", Json::Str("更新前已完整备份旧版本；若新版本运行异常，可用备份目录手工回滚。".to_string())),
        ("via", Json::Str(via)),
        ("warning", Json::Str(EXEMPTION_WARNING.to_string())),
    ]);
    let mut hist = report.clone();
    if let Json::Obj(items) = &mut hist {
        items.insert(0, ("at".to_string(), Json::Num(ts as f64)));
        items.insert(0, ("action".to_string(), Json::Str("updateBundle".to_string())));
    }
    append_history(&hist);
    Ok(report)
}

pub fn rpc(payload: &Json) -> Json {
    let method = payload.str_field("method").trim().to_string();
    let args = params_values(payload);
    let result = match method.as_str() {
        "pluginManager.listBundles" | "listBundles" => rpc_list_bundles(),
        "pluginManager.listVersionExemptions" | "listVersionExemptions" => rpc_list_exemptions(),
        "pluginManager.setVersionExemption" | "setVersionExemption" => rpc_set_exemption(payload, &args),
        "pluginManager.listVersions" | "listVersions" => rpc_list_versions(&args),
        "pluginManager.updateBundle" | "updateBundle" => rpc_update_bundle(payload, &args),
        _ => Err(ApiError::new(
            "METHOD_NOT_FOUND",
            format!("未知 pluginManager 方法：{}（可用 listBundles / listVersionExemptions / setVersionExemption / listVersions / updateBundle）", method),
        )),
    };
    envelope(result)
}

pub fn handle_api(path: &str, payload: &Json) -> Result<Json, String> {
    match path {
        "/api/plugins/dsh/rpc" => Ok(rpc(payload)),
        "/api/plugins/dsh/list" => Ok(rpc(&Json::obj(vec![
            ("method", Json::Str("pluginManager.listBundles".to_string())),
            ("params", Json::Arr(vec![])),
        ]))),
        _ => Err("DSH 兼容接口不存在".to_string()),
    }
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_ranges_and_prerelease() {
        let host = parse_semver("0.4.0").unwrap();
        assert!(satisfies_range("^0.4.0", &host));
        assert!(satisfies_range(">=0.4.0 <0.5.0", &host));
        assert!(satisfies_range("0.4.x", &host));
        assert!(!satisfies_range(">=0.5.0", &host));
        assert!(!satisfies_range("^0.5.0", &host));
        let pre = parse_semver("0.4.1-beta.1").unwrap();
        assert!(pre.is_prerelease());
        assert!(pre < parse_semver("0.4.1").unwrap());
        assert!(pre > parse_semver("0.4.0").unwrap());
    }

    #[test]
    fn official_name_rules() {
        assert!(safe_plugin_name("@deepseek-ai/dsh-tools"));
        assert!(safe_plugin_name("dsh-hello"));
        assert!(!safe_plugin_name("../evil"));
        assert!(!safe_plugin_name("@deepseek-ai/"));
        assert!(is_official_bundle("@deepseek-ai/foo", None));
        assert!(!is_official_bundle("random-plugin", None));
    }
}
