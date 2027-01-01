//! Rust 核心插件转换内核（boundlss core converter service）。
//!
//! 不属于插件页的可选插件，而是编译进核心的底层服务：插件安装/扫描流程会自动调用，负责把“还不可用 / 预检不通过”的插件文件夹自动分辨并转换成
//! boundlss 可植入的插件包：
//! - 自动识别 boundlss 清单 v2、DSH / Cordis ESM、CommonJS、普通 JS 脚本等格式；
//! - 把 CommonJS（`require` / `module.exports` / `exports.*`）改写成浏览器可加载的 ESM；
//! - 把不支持的相对/裸模块说明符归一化，自动补齐可模拟的 Node 内置模块垫片；
//! - 把 JSON 相对导入转换成 ESM 默认导出模块；
//! - 根据静态分析自动生成 / 升级 `plugin.json`（能完整识别扩展点时升级清单 v2，
//!   否则退到兼容模式 v1，保证植入后能启动）；
//! - 转换完成后先跑与 `/api/plugins/preflight` 同一套 Rust 预检，再写入插件插槽。
//!
//! 整个转换过程不修改用户原始插件目录，产物写入数据目录下的 `converted-plugins/<id>`。

use crate::json::{self, Json};
use crate::plugins::*;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};

pub const CONVERTER_VERSION: &str = "1.0.0";
const MAX_CONVERT_FILE_BYTES: usize = 2 * 1024 * 1024;
const MAX_CONVERT_FILES: usize = 2400;
const MAX_CONVERT_BYTES: u64 = 80 * 1024 * 1024;
const SHIM_DIR: &str = "__boundlss_shims__";

#[derive(Clone, Default)]
struct ContributesOut {
    tools: Vec<String>,
    prompts: Vec<String>,
    hooks: Vec<String>,
    commands: Vec<String>,
    panels: Vec<String>,
    settings: Vec<String>,
    input_actions: Vec<String>,
    renderers: Vec<(String, String)>,
}

impl ContributesOut {
    fn is_empty(&self) -> bool {
        self.tools.is_empty()
            && self.prompts.is_empty()
            && self.hooks.is_empty()
            && self.commands.is_empty()
            && self.panels.is_empty()
            && self.settings.is_empty()
            && self.input_actions.is_empty()
            && self.renderers.is_empty()
    }
    fn has_ui_slots(&self) -> bool {
        !self.panels.is_empty()
            || !self.settings.is_empty()
            || !self.input_actions.is_empty()
            || !self.renderers.is_empty()
    }
}

#[derive(Clone)]
struct FilePlan {
    src_rel: String,
    out_rel: String,
    action: String,
    content: String,
}

#[derive(Clone)]
struct Analysis {
    id: String,
    name: String,
    version: String,
    description: String,
    icon: String,
    entry_src: String,
    entry_out: String,
    original_kind: String,
    original_v2: bool,
    original_manifest: Json,
    original_capabilities: Vec<String>,
    original_contributes: ContributesOut,
    source_format: String,
    source_format_label: String,
    already_usable: bool,
    convertible: bool,
    blockers: Vec<String>,
    warnings: Vec<String>,
    target_manifest: u32,
    target_reason: String,
    capabilities: Vec<String>,
    contributes: ContributesOut,
    files: Vec<FilePlan>,
    shims: BTreeMap<String, String>,
    shim_names: Vec<String>,
    data_modules: Vec<String>,
    features: Vec<String>,
    steps: Vec<(String, String, String)>, // key, title, detail
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

fn jarr_str(items: &[String]) -> Json {
    Json::Arr(items.iter().map(|s| jstr(s.clone())).collect())
}

fn obj_set(items: &mut Vec<(String, Json)>, key: &str, value: Json) {
    if let Some(slot) = items.iter_mut().find(|(k, _)| k == key) {
        slot.1 = value;
    } else {
        items.push((key.to_string(), value));
    }
}

fn obj_remove(items: &mut Vec<(String, Json)>, key: &str) {
    items.retain(|(k, _)| k != key);
}

fn push_unique(list: &mut Vec<String>, value: &str) {
    let v = value.trim();
    if !v.is_empty() && !list.iter().any(|x| x == v) {
        list.push(v.to_string());
    }
}

fn lower_ext(path: &Path) -> String {
    path.extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default()
}

fn rel_slash(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn safe_rel(raw: &str) -> String {
    raw.trim().trim_start_matches("./").replace('\\', "/")
}

fn strip_bom_shebang(src: &str) -> String {
    let mut s = src.trim_start_matches('\u{feff}');
    if s.starts_with("#!") {
        if let Some(nl) = s.find('\n') {
            s = &s[nl + 1..];
        } else {
            s = "";
        }
    }
    s.to_string()
}

/// Blank the BOM / shebang without changing byte offsets so later index-based
/// replacements stay valid and the generated ESM never starts with `#!`.
fn blank_shebang_preserve(src: &str) -> String {
    let mut bytes = src.as_bytes().to_vec();
    let mut i = 0usize;
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        for b in bytes.iter_mut().take(3) {
            *b = b' ';
        }
        i = 3;
    }
    if bytes[i..].starts_with(b"#!") {
        while i < bytes.len() && bytes[i] != b'\n' {
            if bytes[i] != b'\r' {
                bytes[i] = b' ';
            }
            i += 1;
        }
    }
    String::from_utf8_lossy(&bytes).to_string()
}

fn read_text_capped(path: &Path) -> Result<String, String> {
    let meta = fs::metadata(path).map_err(|e| format!("无法读取 {}：{}", path.display(), e))?;
    if meta.len() > MAX_CONVERT_FILE_BYTES as u64 {
        return Err(format!("{} 超过 2MB，无法转换", path.display()));
    }
    let bytes = fs::read(path).map_err(|e| format!("无法读取 {}：{}", path.display(), e))?;
    Ok(String::from_utf8_lossy(&bytes).to_string())
}

// ---------------------------------------------------------------------------
// Lightweight JS lexer: mask comments / strings / regex literals while keeping
// byte offsets stable, so replacements can be spliced against the original.
// ---------------------------------------------------------------------------

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

fn blank_range(out: &mut [u8], start: usize, end: usize) {
    for k in start..end.min(out.len()) {
        if out[k] != b'\n' && out[k] != b'\r' {
            out[k] = b' ';
        }
    }
}

fn regex_can_start(prev_sig: u8, prev_word: &str) -> bool {
    if prev_sig == 0 {
        return true;
    }
    if matches!(
        prev_sig,
        b'=' | b'('
            | b'['
            | b'{'
            | b','
            | b';'
            | b':'
            | b'!'
            | b'?'
            | b'&'
            | b'|'
            | b'+'
            | b'-'
            | b'*'
            | b'%'
            | b'~'
            | b'^'
            | b'<'
            | b'>'
    ) {
        return true;
    }
    matches!(
        prev_word,
        "return"
            | "typeof"
            | "instanceof"
            | "case"
            | "throw"
            | "in"
            | "of"
            | "delete"
            | "void"
            | "else"
            | "do"
            | "yield"
            | "await"
    )
}

fn mask_js(src: &str) -> Vec<u8> {
    let b = src.as_bytes();
    let mut out = b.to_vec();
    let mut i = 0usize;
    let mut prev_sig: u8 = 0;
    let mut prev_word = String::new();
    while i < b.len() {
        let c = b[i];
        // line comment
        if c == b'/' && i + 1 < b.len() && b[i + 1] == b'/' {
            let start = i;
            while i < b.len() && b[i] != b'\n' {
                i += 1;
            }
            blank_range(&mut out, start, i);
            continue;
        }
        // block comment
        if c == b'/' && i + 1 < b.len() && b[i + 1] == b'*' {
            let start = i;
            i += 2;
            while i + 1 < b.len() && !(b[i] == b'*' && b[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(b.len());
            blank_range(&mut out, start, i);
            continue;
        }
        // single / double quoted string
        if c == b'\'' || c == b'"' {
            let q = c;
            let start = i;
            i += 1;
            while i < b.len() {
                if b[i] == b'\\' {
                    i += 2;
                    continue;
                }
                if b[i] == q {
                    i += 1;
                    break;
                }
                if b[i] == b'\n' || b[i] == b'\r' {
                    break;
                }
                i += 1;
            }
            blank_range(&mut out, start, i);
            prev_sig = b'"';
            prev_word.clear();
            continue;
        }
        // template literal (approximation: whole literal masked)
        if c == b'`' {
            let start = i;
            i += 1;
            while i < b.len() {
                if b[i] == b'\\' {
                    i += 2;
                    continue;
                }
                if b[i] == b'`' {
                    i += 1;
                    break;
                }
                i += 1;
            }
            blank_range(&mut out, start, i);
            prev_sig = b'"';
            prev_word.clear();
            continue;
        }
        // regex literal
        if c == b'/' && regex_can_start(prev_sig, &prev_word) {
            let start = i;
            let mut j = i + 1;
            let mut in_class = false;
            let mut closed = false;
            while j < b.len() {
                let d = b[j];
                if d == b'\\' {
                    j += 2;
                    continue;
                }
                if d == b'\n' || d == b'\r' {
                    break;
                }
                if d == b'[' {
                    in_class = true;
                } else if d == b']' {
                    in_class = false;
                } else if d == b'/' && !in_class {
                    j += 1;
                    closed = true;
                    break;
                }
                j += 1;
            }
            if closed {
                while j < b.len() && b[j].is_ascii_alphabetic() {
                    j += 1;
                }
                i = j;
                blank_range(&mut out, start, i);
                prev_sig = b'"';
                prev_word.clear();
                continue;
            }
        }
        if c.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if is_ident_byte(c) {
            let start = i;
            while i < b.len() && is_ident_byte(b[i]) {
                i += 1;
            }
            prev_word = String::from_utf8_lossy(&b[start..i]).to_ascii_lowercase();
            prev_sig = b'a';
            continue;
        }
        prev_sig = c;
        prev_word.clear();
        i += 1;
    }
    out
}

fn find_word_all(mask: &[u8], word: &str) -> Vec<usize> {
    let w = word.as_bytes();
    if w.is_empty() || mask.len() < w.len() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut i = 0usize;
    while i + w.len() <= mask.len() {
        if &mask[i..i + w.len()] == w {
            let before_ok = i == 0 || !is_ident_byte(mask[i - 1]);
            let after_ok = i + w.len() == mask.len() || !is_ident_byte(mask[i + w.len()]);
            if before_ok && after_ok {
                out.push(i);
                i += w.len();
                continue;
            }
        }
        i += 1;
    }
    out
}

fn skip_ws_bytes(mask: &[u8], mut i: usize) -> usize {
    while i < mask.len() && mask[i].is_ascii_whitespace() {
        i += 1;
    }
    i
}

/// Whitespace skip against the original source. Needed before string literals:
/// the mask has blanked string bytes, so skipping on the mask would run past them.
fn skip_ws_src(src: &str, mut i: usize) -> usize {
    let b = src.as_bytes();
    while i < b.len() && b[i].is_ascii_whitespace() {
        i += 1;
    }
    i
}

fn read_quoted_at(src: &str, at: usize) -> Option<(String, usize)> {
    let b = src.as_bytes();
    if at >= b.len() {
        return None;
    }
    let q = b[at];
    if q != b'\'' && q != b'"' {
        return None;
    }
    let mut i = at + 1;
    let mut out = String::new();
    while i < b.len() {
        let c = b[i];
        if c == b'\\' {
            if i + 1 >= b.len() {
                return None;
            }
            let n = b[i + 1];
            match n {
                b'n' => out.push('\n'),
                b'r' => out.push('\r'),
                b't' => out.push('\t'),
                b'\\' => out.push('\\'),
                b'\'' => out.push('\''),
                b'"' => out.push('"'),
                b'/' => out.push('/'),
                _ => {
                    out.push('\\');
                    out.push(n as char);
                }
            }
            i += 2;
            continue;
        }
        if c == q {
            return Some((out, i + 1));
        }
        if c == b'\n' || c == b'\r' {
            return None;
        }
        let ch = src[i..].chars().next()?;
        out.push(ch);
        i += ch.len_utf8();
    }
    None
}

fn find_prop_string(src: &str, mask: &[u8], start: usize, prop: &str, max_len: usize) -> Option<String> {
    let end = (start + max_len).min(mask.len());
    if start >= end {
        return None;
    }
    let window = &mask[start..end];
    for rel in find_word_all(window, prop) {
        let p = start + rel;
        let mut i = skip_ws_src(src, p + prop.len());
        if i >= mask.len() || mask[i] != b':' {
            continue;
        }
        i = skip_ws_src(src, i + 1);
        if i < src.len() && (src.as_bytes()[i] == b'\'' || src.as_bytes()[i] == b'"') {
            if let Some((s, _)) = read_quoted_at(src, i) {
                return Some(s);
            }
        }
    }
    None
}

/// Returns positions right after `(` for member call `obj.method(`.
fn member_calls(mask: &[u8], obj: &str, method: &str) -> Vec<usize> {
    let mut out = Vec::new();
    for pos in find_word_all(mask, obj) {
        let mut i = skip_ws_bytes(mask, pos + obj.len());
        if i >= mask.len() || mask[i] != b'.' {
            continue;
        }
        i = skip_ws_bytes(mask, i + 1);
        if i + method.len() > mask.len() || &mask[i..i + method.len()] != method.as_bytes() {
            continue;
        }
        let after = i + method.len();
        if after < mask.len() && is_ident_byte(mask[after]) {
            continue;
        }
        let j = skip_ws_bytes(mask, after);
        if j < mask.len() && mask[j] == b'(' {
            out.push(j + 1);
        }
    }
    out
}

fn has_member(mask: &[u8], obj: &str, prop: &str) -> bool {
    for pos in find_word_all(mask, obj) {
        let mut i = skip_ws_bytes(mask, pos + obj.len());
        if i >= mask.len() || mask[i] != b'.' {
            continue;
        }
        i = skip_ws_bytes(mask, i + 1);
        if i + prop.len() <= mask.len() && &mask[i..i + prop.len()] == prop.as_bytes() {
            let after = i + prop.len();
            if after == mask.len() || !is_ident_byte(mask[after]) {
                return true;
            }
        }
    }
    false
}

fn has_cjs_markers(mask: &[u8]) -> bool {
    for pos in find_word_all(mask, "module") {
        let mut i = skip_ws_bytes(mask, pos + 6);
        if i < mask.len() && mask[i] == b'.' {
            i = skip_ws_bytes(mask, i + 1);
            if i + 7 <= mask.len() && &mask[i..i + 7] == b"exports" {
                return true;
            }
        }
    }
    for pos in find_word_all(mask, "exports") {
        // `exports.foo =` (not the `exports` inside `module.exports`, which is preceded by '.')
        let mut back = pos;
        while back > 0 && mask[back - 1].is_ascii_whitespace() {
            back -= 1;
        }
        if back > 0 && mask[back - 1] == b'.' {
            continue;
        }
        let i = skip_ws_bytes(mask, pos + 7);
        if i < mask.len() && (mask[i] == b'.' || mask[i] == b'[') {
            return true;
        }
    }
    false
}

fn has_esm_syntax(mask: &[u8], src: &str) -> bool {
    if !find_word_all(mask, "export").is_empty() {
        return true;
    }
    for pos in find_word_all(mask, "import") {
        let j = skip_ws_src(src, pos + 6);
        if j >= src.len() {
            continue;
        }
        let ch = src.as_bytes()[j];
        if ch == b'(' {
            continue; // dynamic import is legal in CJS too
        }
        return true;
    }
    false
}

/// 供父模块 `scan_compat` 使用：忽略注释 / 字符串后，判断文件是否仍是
/// “纯 CommonJS”。Rust 转换器生成的 ESM 文件内部虽然保留了包裹在函数里的
/// `module.exports`，但文件本身已是 ESM，不能再被当成 CommonJS 拒绝。
pub(crate) fn looks_like_commonjs_only(src: &str) -> bool {
    let mask = mask_js(src);
    let has_esm = !find_word_all(&mask, "export").is_empty()
        || find_word_all(&mask, "import").iter().any(|pos| {
            let j = skip_ws_src(src, pos + 6);
            j < src.len() && src.as_bytes()[j] != b'('
        });
    has_cjs_markers(&mask) && !has_esm
}

/// 供父模块 `scan_compat` 使用：用同一套轻量 JS 扫描器提取 import / require /
/// export-from / 动态 import 的模块说明符，避免把字符串或注释里的 `from` 误判。
pub(crate) fn extract_specifier_list(src: &str) -> Vec<String> {
    let mask = mask_js(src);
    let mut out: Vec<String> = Vec::new();
    let mut push = |spec: String| {
        if !spec.is_empty() && !out.iter().any(|x| x == &spec) {
            out.push(spec);
        }
    };
    for pos in find_word_all(&mask, "require") {
        let mut back = pos;
        while back > 0 && mask[back - 1].is_ascii_whitespace() {
            back -= 1;
        }
        if back > 0 && (mask[back - 1] == b'.' || is_ident_byte(mask[back - 1])) {
            continue;
        }
        let after = skip_ws_src(src, pos + 7);
        if after < src.len() && src.as_bytes()[after] == b'(' {
            let arg = skip_ws_src(src, after + 1);
            if arg < src.len() && (src.as_bytes()[arg] == b'\'' || src.as_bytes()[arg] == b'"') {
                if let Some((spec, _)) = read_quoted_at(src, arg) {
                    push(spec);
                }
            }
        }
    }
    for pos in find_word_all(&mask, "from") {
        let j = skip_ws_src(src, pos + 4);
        if j < src.len() && (src.as_bytes()[j] == b'\'' || src.as_bytes()[j] == b'"') {
            if let Some((spec, _)) = read_quoted_at(src, j) {
                push(spec);
            }
        }
    }
    for pos in find_word_all(&mask, "import") {
        let j = skip_ws_src(src, pos + 6);
        if j >= src.len() {
            continue;
        }
        let ch = src.as_bytes()[j];
        if ch == b'\'' || ch == b'"' {
            if let Some((spec, _)) = read_quoted_at(src, j) {
                push(spec);
            }
        } else if ch == b'(' {
            let k = skip_ws_src(src, j + 1);
            if k < src.len() && (src.as_bytes()[k] == b'\'' || src.as_bytes()[k] == b'"') {
                if let Some((spec, _)) = read_quoted_at(src, k) {
                    push(spec);
                }
            }
        }
    }
    out
}

fn apply_replacements(src: &str, mut repls: Vec<(usize, usize, String)>) -> String {
    // Deduplicate identical ranges; sort by start descending so slicing stays stable.
    repls.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)));
    let mut seen: BTreeSet<(usize, usize)> = BTreeSet::new();
    let mut out = src.to_string();
    for (start, end, text) in repls {
        if start > end || end > out.len() {
            continue;
        }
        if !seen.insert((start, end)) {
            continue;
        }
        out.replace_range(start..end, &text);
    }
    out
}

// ---------------------------------------------------------------------------
// Module specifier classification / shims
// ---------------------------------------------------------------------------

fn emulatable_shim(spec: &str) -> Option<&'static str> {
    let base = spec.strip_prefix("node:").unwrap_or(spec);
    match base {
        "events" => Some("events"),
        "buffer" => Some("buffer"),
        "util" => Some("util"),
        "assert" => Some("assert"),
        "timers" => Some("timers"),
        "process" => Some("process"),
        "string_decoder" => Some("string_decoder"),
        "querystring" => Some("querystring"),
        "stream" => Some("stream"),
        _ => None,
    }
}

fn normalize_bare(spec: &str) -> String {
    let s = spec.strip_prefix("node:").unwrap_or(spec);
    match s {
        "fs" | "path" | "os" | "crypto" | "url" | "perf_hooks" => format!("node:{}", s),
        _ => spec.to_string(),
    }
}

fn is_relative_spec_str(spec: &str) -> bool {
    spec.starts_with("./") || spec.starts_with("../") || spec == "." || spec == ".."
}

fn plugin_relative(from_out: &str, to_out: &str) -> String {
    let from_dir: Vec<&str> = from_out.split('/').collect();
    let mut from_parts: Vec<&str> = from_dir;
    from_parts.pop(); // drop file name
    let to_parts: Vec<&str> = to_out.split('/').collect();
    let mut common = 0usize;
    while common < from_parts.len() && common < to_parts.len() && from_parts[common] == to_parts[common] {
        common += 1;
    }
    let mut parts: Vec<String> = Vec::new();
    for _ in common..from_parts.len() {
        parts.push("..".to_string());
    }
    for p in to_parts.iter().skip(common) {
        parts.push((*p).to_string());
    }
    let joined = parts.join("/");
    if joined.starts_with("../") || joined.starts_with("..") {
        joined
    } else if joined.starts_with("./") {
        joined
    } else {
        format!("./{}", joined)
    }
}

fn out_rel_for_src(src_rel: &str) -> String {
    if src_rel.ends_with(".cjs") {
        format!("{}.mjs", &src_rel[..src_rel.len() - 4])
    } else if src_rel.ends_with(".json") {
        format!("{}.mjs", src_rel)
    } else {
        src_rel.to_string()
    }
}

fn resolve_inside(base: &Path, canonical_root: &Path) -> Option<String> {
    let canon = fs::canonicalize(base).ok()?;
    if !canon.starts_with(canonical_root) {
        return None;
    }
    let rel = canon.strip_prefix(canonical_root).ok()?;
    Some(rel_slash(rel))
}

fn resolve_relative_target(
    spec: &str,
    cur_src_rel: &str,
    source_dir: &Path,
    source_canon: &Path,
) -> Result<String, String> {
    let base_dir = Path::new(cur_src_rel).parent().unwrap_or_else(|| Path::new(""));
    let joined = source_dir.join(base_dir).join(spec);
    let candidates = [
        joined.clone(),
        PathBuf::from(format!("{}.js", joined.display())),
        PathBuf::from(format!("{}.mjs", joined.display())),
        PathBuf::from(format!("{}.cjs", joined.display())),
        PathBuf::from(format!("{}.json", joined.display())),
        joined.join("index.js"),
        joined.join("index.mjs"),
        joined.join("index.cjs"),
    ];
    for cand in candidates {
        if cand.is_file() {
            let rel = resolve_inside(&cand, source_canon)
                .ok_or_else(|| format!("相对导入 {} 超出插件目录", spec))?;
            let ext = lower_ext(&cand);
            if !matches!(ext.as_str(), "js" | "mjs" | "cjs" | "json" | "ts" | "tsx" | "jsx" | "mts" | "cts") {
                return Err(format!("相对导入 {} 指向不支持的模块类型 .{}", spec, ext));
            }
            return Ok(rel);
        }
    }
    Err(format!("相对模块不存在：{}", spec))
}

#[derive(Clone)]
enum SpecTarget {
    Keep(String),    // bare specifier kept (normalized), e.g. node:fs
    Rewrite(String), // explicit new specifier (usually relative path)
    Blocked,
}

#[derive(Clone)]
struct ResolvedSpec {
    target: SpecTarget,
    raw_spec: String,
    bare_norm: String,
    queue_src: Option<String>,
    shim: Option<String>,
    blocker: Option<String>,
}

fn resolve_spec(
    spec: &str,
    cur_src_rel: &str,
    cur_out_rel: &str,
    source_dir: &Path,
    source_canon: &Path,
) -> ResolvedSpec {
    let raw = spec.to_string();
    if is_relative_spec_str(spec) {
        match resolve_relative_target(spec, cur_src_rel, source_dir, source_canon) {
            Ok(target_src) => {
                let target_out = out_rel_for_src(&target_src);
                let new_spec = plugin_relative(cur_out_rel, &target_out);
                ResolvedSpec {
                    target: SpecTarget::Rewrite(new_spec),
                    raw_spec: raw,
                    bare_norm: String::new(),
                    queue_src: Some(target_src),
                    shim: None,
                    blocker: None,
                }
            }
            Err(msg) => ResolvedSpec {
                target: SpecTarget::Blocked,
                raw_spec: raw,
                bare_norm: String::new(),
                queue_src: None,
                shim: None,
                blocker: Some(msg),
            },
        }
    } else if supported_specifier(spec) {
        ResolvedSpec {
            target: SpecTarget::Keep(normalize_bare(spec)),
            raw_spec: raw,
            bare_norm: normalize_bare(spec),
            queue_src: None,
            shim: None,
            blocker: None,
        }
    } else if spec == "fs/promises" || spec == "node:fs/promises" {
        let shim = "fs-promises";
        let out_rel = format!("{}/{}.mjs", SHIM_DIR, shim);
        ResolvedSpec {
            target: SpecTarget::Rewrite(plugin_relative(cur_out_rel, &out_rel)),
            raw_spec: raw,
            bare_norm: "node:fs/promises".to_string(),
            queue_src: None,
            shim: Some(shim.to_string()),
            blocker: None,
        }
    } else if let Some(shim) = emulatable_shim(spec) {
        let out_rel = format!("{}/{}.mjs", SHIM_DIR, shim);
        ResolvedSpec {
            target: SpecTarget::Rewrite(plugin_relative(cur_out_rel, &out_rel)),
            raw_spec: raw,
            bare_norm: format!("node:{}", shim),
            queue_src: None,
            shim: Some(shim.to_string()),
            blocker: None,
        }
    } else {
        let base = spec.strip_prefix("node:").unwrap_or(spec);
        let reason = if spec.starts_with("node:") || matches!(
            base,
            "child_process" | "http" | "https" | "net" | "tls" | "dgram" | "dns" | "zlib"
                | "worker_threads" | "cluster" | "vm" | "readline" | "repl" | "inspector"
                | "async_hooks" | "diagnostics_channel" | "module" | "test" | "sqlite"
                | "wasi" | "v8" | "trace_events" | "tty" | "constants"
        ) {
            format!("Node 专属模块 {} 无法在浏览器沙箱中安全模拟", spec)
        } else {
            format!("外部 npm 依赖 {} 未随插件提供，无法离线转换", spec)
        };
        ResolvedSpec {
            target: SpecTarget::Blocked,
            raw_spec: raw,
            bare_norm: String::new(),
            queue_src: None,
            shim: None,
            blocker: Some(reason),
        }
    }
}

fn target_spec_text(res: &ResolvedSpec) -> String {
    match &res.target {
        SpecTarget::Keep(s) => s.clone(),
        SpecTarget::Rewrite(s) => s.clone(),
        SpecTarget::Blocked => res.raw_spec.clone(),
    }
}

fn js_quote(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

// ---------------------------------------------------------------------------
// Built-in generated shims
// ---------------------------------------------------------------------------

fn shim_source(name: &str) -> Option<&'static str> {
    match name {
        "events" => Some(
            r#"/* boundlss rust converter shim: node:events */
const __boundlss_listeners = new WeakMap();
function __listeners(emitter) {
  let map = __boundlss_listeners.get(emitter);
  if (!map) { map = new Map(); __boundlss_listeners.set(emitter, map); }
  return map;
}
export class EventEmitter {
  constructor() { __listeners(this); }
  on(event, fn) { if (typeof fn === 'function') { const m = __listeners(this); const arr = m.get(event) || []; arr.push(fn); m.set(event, arr); } return this; }
  addListener(event, fn) { return this.on(event, fn); }
  once(event, fn) { const wrap = (...args) => { this.removeListener(event, wrap); fn.apply(this, args); }; wrap.listener = fn; return this.on(event, wrap); }
  off(event, fn) { return this.removeListener(event, fn); }
  removeListener(event, fn) { const m = __listeners(this); const arr = m.get(event) || []; const i = arr.findIndex((x) => x === fn || x.listener === fn); if (i >= 0) arr.splice(i, 1); return this; }
  removeAllListeners(event) { const m = __listeners(this); if (event === undefined) m.clear(); else m.delete(event); return this; }
  emit(event, ...args) { const m = __listeners(this); const arr = (m.get(event) || []).slice(); if (!arr.length) return false; for (const fn of arr) fn.apply(this, args); return true; }
  listenerCount(event) { const m = __listeners(this); return (m.get(event) || []).length; }
  listeners(event) { const m = __listeners(this); return (m.get(event) || []).slice(); }
  eventNames() { return Array.from(__listeners(this).keys()); }
  setMaxListeners() { return this; }
  getMaxListeners() { return 10; }
  prependListener(event, fn) { if (typeof fn === 'function') { const m = __listeners(this); const arr = m.get(event) || []; arr.unshift(fn); m.set(event, arr); } return this; }
  prependOnceListener(event, fn) { const wrap = (...args) => { this.removeListener(event, wrap); fn.apply(this, args); }; wrap.listener = fn; return this.prependListener(event, wrap); }
}
export default { EventEmitter };
"#,
        ),
        "buffer" => Some(
            r#"/* boundlss rust converter shim: node:buffer */
export const Buffer = globalThis.Buffer;
export const SlowBuffer = globalThis.Buffer;
export function isBuffer(v) { return !!(globalThis.Buffer && globalThis.Buffer.isBuffer ? globalThis.Buffer.isBuffer(v) : v instanceof Uint8Array); }
export function byteLength(v, enc) { return globalThis.Buffer ? globalThis.Buffer.byteLength(v, enc) : new TextEncoder().encode(String(v)).byteLength; }
export default { Buffer, SlowBuffer, isBuffer, byteLength };
"#,
        ),
        "util" => Some(
            r#"/* boundlss rust converter shim: node:util */
export function inherits(ctor, superCtor) { ctor.prototype = Object.create(superCtor.prototype, { constructor: { value: ctor, enumerable: false, writable: true, configurable: true } }); }
export function format(first, ...rest) {
  let out = String(first === undefined ? '' : first);
  for (const arg of rest) out += ' ' + (typeof arg === 'string' ? arg : (() => { try { return JSON.stringify(arg); } catch { return String(arg); } })());
  return out;
}
export function deprecate(fn) { return fn; }
export function promisify(fn) {
  return function (...args) { return new Promise((resolve, reject) => fn.call(this, ...args, (err, ...vals) => err ? reject(err) : resolve(vals.length > 1 ? vals : vals[0]))); };
}
export function callbackify(fn) { return function (...args) { const cb = typeof args[args.length - 1] === 'function' ? args.pop() : () => {}; Promise.resolve(fn.apply(this, args)).then((v) => cb(null, v), (e) => cb(e)); }; }
export function inspect(v) { try { return typeof v === 'string' ? v : JSON.stringify(v); } catch { return String(v); } }
export const types = { isDate: (v) => v instanceof Date, isRegExp: (v) => v instanceof RegExp, isPromise: (v) => !!(v && typeof v.then === 'function') };
export default { inherits, format, deprecate, promisify, callbackify, inspect, types };
"#,
        ),
        "assert" => Some(
            r#"/* boundlss rust converter shim: node:assert */
function assert(value, message) { if (!value) throw new Error(message || 'AssertionError'); }
assert.ok = assert;
assert.equal = (a, b, m) => { if (a != b) throw new Error(m || ('Expected ' + a + ' == ' + b)); }; // eslint-disable-line eqeqeq
assert.strictEqual = (a, b, m) => { if (a !== b) throw new Error(m || ('Expected ' + a + ' === ' + b)); };
assert.notStrictEqual = (a, b, m) => { if (a === b) throw new Error(m || ('Expected ' + a + ' !== ' + b)); };
assert.deepStrictEqual = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(m || 'Expected deepStrictEqual'); };
assert.deepEqual = assert.deepStrictEqual;
assert.fail = (m) => { throw new Error(m || 'Assertion failed'); };
assert.throws = (fn) => { let threw = false; try { fn(); } catch { threw = true; } if (!threw) throw new Error('Missing expected exception'); };
assert.rejects = async (p) => { let rejected = false; try { await (typeof p === 'function' ? p() : p); } catch { rejected = true; } if (!rejected) throw new Error('Missing expected rejection'); };
export const ok = assert.ok;
export const equal = assert.equal;
export const strictEqual = assert.strictEqual;
export const notStrictEqual = assert.notStrictEqual;
export const deepStrictEqual = assert.deepStrictEqual;
export const deepEqual = assert.deepEqual;
export const fail = assert.fail;
export const throws = assert.throws;
export const rejects = assert.rejects;
export default assert;
"#,
        ),
        "timers" => Some(
            r#"/* boundlss rust converter shim: node:timers */
const setTimeoutFn = (...args) => setTimeout(...args);
const clearTimeoutFn = (h) => clearTimeout(h);
const setIntervalFn = (...args) => setInterval(...args);
const clearIntervalFn = (h) => clearInterval(h);
const setImmediateFn = (fn, ...args) => setTimeout(fn, 0, ...args);
const clearImmediateFn = (h) => clearTimeout(h);
export { setTimeoutFn as setTimeout, clearTimeoutFn as clearTimeout, setIntervalFn as setInterval, clearIntervalFn as clearInterval, setImmediateFn as setImmediate, clearImmediateFn as clearImmediate };
export const promises = {
  setTimeout: (...args) => Promise.resolve(setTimeout(...args)),
  setImmediate: (fn, ...args) => new Promise((resolve) => setTimeout(() => resolve(fn(...args)), 0)),
};
export default { setTimeout: setTimeoutFn, clearTimeout: clearTimeoutFn, setInterval: setIntervalFn, clearInterval: clearIntervalFn, setImmediate: setImmediateFn, clearImmediate: clearImmediateFn, promises };
"#,
        ),
        "process" => Some(
            r#"/* boundlss rust converter shim: node:process */
const __p = globalThis.process || { env: {}, platform: 'win32', arch: 'x64', versions: {}, argv: [], cwd: () => 'C:\\', nextTick: (fn, ...a) => queueMicrotask(() => fn(...a)), on() { return this; }, once() { return this; }, off() { return this; }, removeListener() { return this; }, emit() { return false; }, hrtime: () => [0, 0] };
export const env = __p.env || {};
export const platform = __p.platform || 'win32';
export const arch = __p.arch || 'x64';
export const versions = __p.versions || {};
export const argv = __p.argv || [];
export const cwd = (...args) => __p.cwd ? __p.cwd(...args) : 'C:\\';
export const nextTick = (fn, ...args) => __p.nextTick ? __p.nextTick(fn, ...args) : queueMicrotask(() => fn(...args));
export const on = (...args) => __p.on ? __p.on(...args) : __p;
export const once = (...args) => __p.once ? __p.once(...args) : __p;
export const off = (...args) => __p.off ? __p.off(...args) : __p;
export const hrtime = (...args) => __p.hrtime ? __p.hrtime(...args) : [0, 0];
export default __p;
"#,
        ),
        "string_decoder" => Some(
            r#"/* boundlss rust converter shim: node:string_decoder */
export class StringDecoder {
  constructor(encoding = 'utf8') { this.encoding = encoding; this.decoder = new TextDecoder(encoding === 'utf8' ? 'utf-8' : encoding); }
  write(chunk) { const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk || []); return this.decoder.decode(bytes, { stream: true }); }
  end(chunk) { let out = ''; if (chunk) out += this.write(chunk); try { out += this.decoder.decode(); } catch { /* ignore */ } return out; }
}
export default { StringDecoder };
"#,
        ),
        "querystring" => Some(
            r#"/* boundlss rust converter shim: node:querystring */
export function parse(str, sep = '&', eq = '=') {
  const out = {};
  for (const part of String(str || '').split(sep)) {
    if (!part) continue;
    const i = part.indexOf(eq);
    const k = decodeURIComponent((i >= 0 ? part.slice(0, i) : part).replace(/\+/g, ' '));
    const v = i >= 0 ? decodeURIComponent(part.slice(i + 1).replace(/\+/g, ' ')) : '';
    if (Object.prototype.hasOwnProperty.call(out, k)) out[k] = [].concat(out[k], v); else out[k] = v;
  }
  return out;
}
export function stringify(obj, sep = '&', eq = '=') {
  const parts = [];
  for (const [k, v] of Object.entries(obj || {})) {
    const vals = Array.isArray(v) ? v : [v];
    for (const x of vals) parts.push(encodeURIComponent(k) + eq + encodeURIComponent(x == null ? '' : String(x)));
  }
  return parts.join(sep);
}
export default { parse, stringify };
"#,
        ),
        "stream" => Some(
            r#"/* boundlss rust converter shim: node:stream (minimal) */
import __events from './events.mjs';
const EventEmitter = __events.EventEmitter;
export class Readable extends EventEmitter {
  constructor() { super(); this._chunks = []; this._ended = false; }
  push(chunk) { if (chunk === null) { this._ended = true; this.emit('end'); return false; } this._chunks.push(chunk); this.emit('data', chunk); return true; }
  on(event, fn) { return super.on(event, fn); }
  async *[Symbol.asyncIterator]() { for (const c of this._chunks) yield c; }
  pipe(dest) { this.on('data', (c) => dest.write && dest.write(c)); return dest; }
}
export class Writable extends EventEmitter {
  write(chunk) { this.emit('data', chunk); this.emit('finish'); return true; }
  end(chunk) { if (chunk !== undefined) this.write(chunk); this.emit('end'); return this; }
}
export class PassThrough extends Readable {
  write(chunk) { return this.push(chunk); }
  end(chunk) { if (chunk !== undefined) this.push(chunk); this.push(null); return this; }
}
export const pipeline = (...streams) => streams[streams.length - 1];
export const finished = (stream, cb) => { if (cb) cb(null); return () => {}; };
export default { Readable, Writable, PassThrough, pipeline, finished };
"#,
        ),
        "fs-promises" => Some(
            r#"/* boundlss rust converter shim: node:fs/promises */
import __fs from 'node:fs';
const __p = (__fs && __fs.promises) || {};
const bind = (name) => (...args) => { const fn = __p[name]; if (typeof fn !== 'function') throw new Error('fs.promises.' + name + ' 不可用'); return fn.apply(__p, args); };
export const readFile = bind('readFile');
export const writeFile = bind('writeFile');
export const appendFile = bind('appendFile');
export const mkdir = bind('mkdir');
export const readdir = bind('readdir');
export const stat = bind('stat');
export const unlink = bind('unlink');
export const rm = bind('rm');
export const rename = bind('rename');
export const realpath = bind('realpath');
export default __p;
"#,
        ),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Static feature inference
// ---------------------------------------------------------------------------

#[derive(Default)]
struct Inference {
    uses_tools: bool,
    uses_prompts: bool,
    uses_hooks: bool,
    uses_commands: bool,
    uses_ui: bool,
    uses_storage: bool,
    uses_shell: bool,
    uses_http: bool,
    uses_fs: bool,
    fs_read: bool,
    fs_write: bool,
    caps: Vec<String>,
    contributes: ContributesOut,
    auto_v2: bool,
    fallback_reason: String,
    blockers: Vec<String>,
    warnings: Vec<String>,
}

fn infer_from_sources(sources: &BTreeMap<String, String>, specs_seen: &BTreeSet<String>) -> Inference {
    let mut inf = Inference::default();
    let mut used_ui_methods: BTreeMap<String, bool> = BTreeMap::new();
    let mut missing_ui = false;
    let mut fs_spec = false;

    for spec in specs_seen {
        let base = spec.strip_prefix("node:").unwrap_or(spec);
        if spec.starts_with("node:fs") || spec == "fs" || spec.starts_with("fs/") {
            fs_spec = true;
            if base.contains("promises") {
                // fs/promises usually used for both read/write; decide by method names below.
            }
        }
    }

    for src in sources.values() {
        let mask = mask_js(src);
        // tools: defineTool({ name }) / *.tools.register({ name })
        let defines = find_word_all(&mask, "defineTool");
        if !defines.is_empty() {
            inf.uses_tools = true;
            for p in defines {
                if let Some(n) = find_prop_string(src, &mask, p, "name", 600) {
                    push_unique(&mut inf.contributes.tools, &n);
                }
            }
        }
        for p in member_calls(&mask, "tools", "register") {
            inf.uses_tools = true;
            if let Some(n) = find_prop_string(src, &mask, p, "name", 450) {
                push_unique(&mut inf.contributes.tools, &n);
            }
        }
        // prompts: ctx.systemPrompt.section({ name })
        if has_member(&mask, "ctx", "systemPrompt") || find_word_all(&mask, "systemPrompt").len() > 0 {
            inf.uses_prompts = true;
        }
        for p in member_calls(&mask, "systemPrompt", "section") {
            inf.uses_prompts = true;
            if let Some(n) = find_prop_string(src, &mask, p, "name", 450) {
                push_unique(&mut inf.contributes.prompts, &n);
            }
        }
        // hooks: ctx.on('event', ...) / hooks.on('event', ...)
        let mut hook_calls: Vec<usize> = member_calls(&mask, "ctx", "on");
        hook_calls.extend(member_calls(&mask, "hooks", "on"));
        for p in hook_calls {
            inf.uses_hooks = true;
            let i = skip_ws_src(src, p);
            if i < src.len() && (src.as_bytes()[i] == b'\'' || src.as_bytes()[i] == b'"') {
                if let Some((ev, _)) = read_quoted_at(src, i) {
                    if SUPPORTED_HOOKS.contains(&ev.as_str()) {
                        push_unique(&mut inf.contributes.hooks, &ev);
                    } else {
                        inf.blockers.push(format!(
                            "钩子事件「{}」不受 boundlss 运行时支持（仅支持 {}）",
                            ev,
                            SUPPORTED_HOOKS.join("、")
                        ));
                    }
                } else {
                    inf.blockers.push("钩子事件不是字符串字面量，无法静态转换".to_string());
                }
            } else {
                inf.blockers.push("ctx.on(...) 的钩子事件不是字符串字面量，无法静态转换".to_string());
            }
        }
        // commands: ctx.commands.register({ name }) / ctx.command({ name })
        let mut cmd_calls = member_calls(&mask, "commands", "register");
        cmd_calls.extend(member_calls(&mask, "ctx", "command"));
        for p in cmd_calls {
            inf.uses_commands = true;
            if let Some(n) = find_prop_string(src, &mask, p, "name", 450) {
                push_unique(&mut inf.contributes.commands, &n);
            }
        }
        if has_member(&mask, "ctx", "commands") {
            inf.uses_commands = true;
        }
        // ui slots
        for method in ["panel", "settings", "inputAction", "renderer"] {
            let calls = member_calls(&mask, "ui", method);
            if !calls.is_empty() {
                inf.uses_ui = true;
                used_ui_methods.insert(method.to_string(), true);
            }
            for p in calls {
                let id = find_prop_string(src, &mask, p, "id", 450);
                match (method, id) {
                    ("panel", Some(id)) => push_unique(&mut inf.contributes.panels, &id),
                    ("settings", Some(id)) => push_unique(&mut inf.contributes.settings, &id),
                    ("inputAction", Some(id)) => push_unique(&mut inf.contributes.input_actions, &id),
                    ("renderer", Some(id)) => {
                        let tool = find_prop_string(src, &mask, p, "tool", 600).unwrap_or_default();
                        if !inf.contributes.renderers.iter().any(|(x, t)| x == &id && t == &tool) {
                            inf.contributes.renderers.push((id, tool));
                        }
                    }
                    _ => missing_ui = true,
                }
            }
        }
        if has_member(&mask, "ctx", "ui") {
            inf.uses_ui = true;
        }
        // storage / shell / http / fs
        if has_member(&mask, "ctx", "storage") {
            inf.uses_storage = true;
        }
        if has_member(&mask, "ctx", "shell") {
            inf.uses_shell = true;
        }
        if has_member(&mask, "ctx", "http") || has_member(&mask, "ctx", "fetch") {
            inf.uses_http = true;
        }
        if !find_word_all(&mask, "fetch").is_empty() {
            inf.uses_http = true;
        }
        if has_member(&mask, "ctx", "fs") {
            inf.uses_fs = true;
        }
        // ctx.get('tools' | 'storage' | ...) Cordis compatibility
        for p in member_calls(&mask, "ctx", "get") {
            let i = skip_ws_src(src, p);
            if i < src.len() && (src.as_bytes()[i] == b'\'' || src.as_bytes()[i] == b'"') {
                if let Some((name, _)) = read_quoted_at(src, i) {
                    match name.as_str() {
                        "tools" => inf.uses_tools = true,
                        "systemPrompt" => inf.uses_prompts = true,
                        "commands" => inf.uses_commands = true,
                        "storage" => inf.uses_storage = true,
                        "fs" => inf.uses_fs = true,
                        "ui" => inf.uses_ui = true,
                        _ => {}
                    }
                }
            }
        }
        let lower = src.to_ascii_lowercase();
        for m in ["writefile", "writefilesync", "appendfile", "appendfilesync", "mkdir", "mkdirsync", "unlink", "unlinksync", "rm(", "rmsync", "rename", "renamesync", "copyfile", "copyfilesync", "mkdtemp"] {
            if lower.contains(m) {
                inf.fs_write = true;
                break;
            }
        }
        for m in ["readfile", "readfilesync", "readdir", "readdirsync", "stat(", "statsync", "lstat", "exists", "realpath"] {
            if lower.contains(m) {
                inf.fs_read = true;
                break;
            }
        }
    }

    inf.uses_fs = inf.uses_fs || fs_spec;
    if inf.uses_fs {
        inf.fs_read = true;
    }

    // completeness for auto v2
    let mut why: Vec<String> = Vec::new();
    if inf.uses_tools && inf.contributes.tools.is_empty() {
        why.push("检测到工具注册 API，但未能静态识别全部工具名".to_string());
    }
    if inf.uses_prompts && inf.contributes.prompts.is_empty() {
        why.push("检测到系统提示词注册，但未能静态识别提示词段名称".to_string());
    }
    if inf.uses_hooks && inf.contributes.hooks.is_empty() && inf.blockers.is_empty() {
        why.push("检测到钩子注册，但未能静态识别钩子事件名".to_string());
    }
    if inf.uses_commands && inf.contributes.commands.is_empty() {
        why.push("检测到斜杠命令注册，但未能静态识别命令名".to_string());
    }
    if inf.uses_ui {
        if missing_ui || (used_ui_methods.contains_key("renderer") && inf.contributes.renderers.iter().any(|(_, t)| t.is_empty())) {
            why.push("检测到 UI 插槽注册，但未能静态识别全部插槽 id / 绑定工具".to_string());
        } else if used_ui_methods.contains_key("panel") && inf.contributes.panels.is_empty() {
            why.push("检测到右侧面板注册，但未能静态识别 panel id".to_string());
        } else if used_ui_methods.contains_key("settings") && inf.contributes.settings.is_empty() {
            why.push("检测到设置卡注册，但未能静态识别 settings id".to_string());
        } else if used_ui_methods.contains_key("inputAction") && inf.contributes.input_actions.is_empty() {
            why.push("检测到输入区动作注册，但未能静态识别 inputAction id".to_string());
        } else if used_ui_methods.contains_key("renderer") && inf.contributes.renderers.is_empty() {
            why.push("检测到结果渲染器注册，但未能静态识别 renderer id".to_string());
        }
    }
    inf.auto_v2 = why.is_empty();
    inf.fallback_reason = why.join("；");

    // commands / ui / shell 在旧版兼容模式里没有授权，不能降级
    if !inf.auto_v2 {
        let legacy_cannot_cover = inf.uses_commands || inf.uses_ui || inf.uses_shell;
        if legacy_cannot_cover {
            let mut extra = Vec::new();
            if inf.uses_commands {
                extra.push("斜杠命令");
            }
            if inf.uses_ui {
                extra.push("UI 插槽");
            }
            if inf.uses_shell {
                extra.push("shell 能力");
            }
            inf.blockers.push(format!(
                "{}需要清单 v2 才能启用，但自动转换无法完整识别其声明：{}",
                extra.join(" / "),
                inf.fallback_reason
            ));
        }
    }

    // assemble capabilities in stable order
    let mut caps = Vec::new();
    if inf.uses_tools {
        caps.push("tools".to_string());
    }
    if inf.uses_prompts {
        caps.push("prompts".to_string());
    }
    if inf.uses_hooks {
        caps.push("hooks".to_string());
    }
    if inf.uses_commands {
        caps.push("commands".to_string());
    }
    if inf.uses_ui {
        caps.push("ui.slot".to_string());
    }
    if inf.uses_storage {
        caps.push("storage".to_string());
    }
    if inf.uses_fs {
        if inf.fs_read {
            caps.push("fs.read".to_string());
        }
        if inf.fs_write {
            caps.push("fs.write".to_string());
        }
    }
    if inf.uses_http {
        caps.push("http.fetch".to_string());
    }
    if inf.uses_shell {
        caps.push("shell".to_string());
    }
    inf.caps = caps;
    inf
}

fn split_prefixed_blocker<'a>(b: &'a str, marker: &str) -> Option<(&'a str, &'a str)> {
    let idx = b.find(marker)?;
    Some((&b[..idx], &b[idx + marker.len()..]))
}

fn push_grouped_blocker(list: &mut Vec<(String, Vec<String>)>, key: &str, file: &str) {
    if let Some((_, files)) = list.iter_mut().find(|(k, _)| k == key) {
        if !files.iter().any(|f| f == file) {
            files.push(file.to_string());
        }
    } else {
        list.push((key.to_string(), vec![file.to_string()]));
    }
}

/// Merge repeated per-file / per-hook blockers into readable categories. Large DSH host
/// plugins otherwise produce 20+ near-identical lines and hide the real reason.
fn group_blockers(raw: Vec<String>) -> Vec<String> {
    let mut node_mods: Vec<(String, Vec<String>)> = Vec::new();
    let mut ext_deps: Vec<(String, Vec<String>)> = Vec::new();
    let mut unsupported_hooks: Vec<(String, usize)> = Vec::new();
    let mut dynamic_hooks = 0usize;
    let mut others: Vec<String> = Vec::new();

    for b in raw {
        if let Some((file, rest)) = split_prefixed_blocker(&b, ": Node 专属模块 ") {
            if let Some(spec) = rest.split(" 无法在浏览器沙箱").next() {
                push_grouped_blocker(&mut node_mods, spec.trim(), file);
                continue;
            }
        }
        if let Some((file, rest)) = split_prefixed_blocker(&b, ": 外部 npm 依赖 ") {
            if let Some(dep) = rest.split(" 未随插件提供").next() {
                push_grouped_blocker(&mut ext_deps, dep.trim(), file);
                continue;
            }
        }
        if b.contains("钩子事件「") && b.contains("不受 boundlss 运行时支持") {
            if let Some(ev) = b.split('「').nth(1).and_then(|s| s.split('」').next()) {
                if let Some((_, n)) = unsupported_hooks.iter_mut().find(|(e, _)| e == ev) {
                    *n += 1;
                } else {
                    unsupported_hooks.push((ev.to_string(), 1));
                }
                continue;
            }
        }
        if b.contains("的钩子事件不是字符串字面量") {
            dynamic_hooks += 1;
            continue;
        }
        others.push(b);
    }

    let mut host_files: BTreeSet<String> = BTreeSet::new();
    for (_, files) in node_mods.iter().chain(ext_deps.iter()) {
        for f in files {
            host_files.insert(f.clone());
        }
    }
    let has_child_process = node_mods
        .iter()
        .any(|(m, _)| m == "node:child_process" || m == "child_process");
    let mut out: Vec<String> = Vec::new();
    if has_child_process && (!unsupported_hooks.is_empty() || !ext_deps.is_empty() || node_mods.len() >= 2) {
        out.push(format!(
            "该插件与 DSH / Node 宿主强绑定：{} 个文件依赖 Node 进程/系统模块，{} 类宿主钩子事件，{} 个外部宿主包；无法直接转换为浏览器沙箱插件，需改写为 boundlss 原生插件",
            host_files.len(),
            unsupported_hooks.len(),
            ext_deps.len()
        ));
    }
    for (spec, files) in node_mods {
        out.push(format!(
            "Node 专属模块 {} 无法在浏览器沙箱中安全模拟（涉及 {} 个文件：{}）",
            spec,
            files.len(),
            files.join("、")
        ));
    }
    for (dep, files) in ext_deps {
        out.push(format!(
            "外部 npm 依赖 {} 未随插件提供，无法离线转换（涉及 {} 个文件：{}）",
            dep,
            files.len(),
            files.join("、")
        ));
    }
    if !unsupported_hooks.is_empty() {
        let list = unsupported_hooks
            .iter()
            .map(|(ev, n)| if *n > 1 { format!("{} ×{}", ev, n) } else { ev.clone() })
            .collect::<Vec<_>>()
            .join("、");
        out.push(format!(
            "钩子事件不受 boundlss 运行时支持：{}（仅支持 {}）",
            list,
            SUPPORTED_HOOKS.join("、")
        ));
    }
    if dynamic_hooks > 0 {
        out.push(format!(
            "ctx.on(...) 的钩子事件不是字符串字面量（{} 处），无法静态转换",
            dynamic_hooks
        ));
    }
    out.extend(others);
    out
}

fn contributes_out_from_info(info: &ContributesInfo) -> ContributesOut {
    ContributesOut {
        tools: info.tools.clone(),
        prompts: info.prompts.clone(),
        hooks: info.hooks.clone(),
        commands: info.commands.iter().map(|c| c.name.clone()).collect(),
        panels: info.panels.iter().map(|s| s.id.clone()).collect(),
        settings: info.settings.iter().map(|s| s.id.clone()).collect(),
        input_actions: info.input_actions.iter().map(|s| s.id.clone()).collect(),
        renderers: info.renderers.iter().map(|r| (r.id.clone(), r.tool.clone())).collect(),
    }
}

fn contributes_out_json(c: &ContributesOut) -> Json {
    let renderers = Json::Arr(
        c.renderers
            .iter()
            .map(|(id, tool)| {
                Json::obj(vec![
                    ("id", jstr(id.clone())),
                    ("tool", jstr(tool.clone())),
                    ("mode", jstr("interactive")),
                ])
            })
            .collect(),
    );
    Json::obj(vec![
        ("tools", jarr_str(&c.tools)),
        ("prompts", jarr_str(&c.prompts)),
        ("hooks", jarr_str(&c.hooks)),
        ("commands", jarr_str(&c.commands)),
        ("panels", jarr_str(&c.panels)),
        ("settings", jarr_str(&c.settings)),
        ("inputActions", jarr_str(&c.input_actions)),
        ("renderers", renderers),
    ])
}

// ---------------------------------------------------------------------------
// Source inspection / analysis
// ---------------------------------------------------------------------------

fn fallback_entry_candidates(original_entry: &str) -> Vec<String> {
    let mut out = Vec::new();
    if original_entry.ends_with(".js") {
        out.push(format!("{}.cjs", &original_entry[..original_entry.len() - 3]));
        out.push(format!("{}.mjs", &original_entry[..original_entry.len() - 3]));
    }
    if original_entry.ends_with(".mjs") {
        out.push(format!("{}.js", &original_entry[..original_entry.len() - 4]));
    }
    for c in [
        "index.js", "index.mjs", "index.cjs", "main.js", "plugin.js", "plugin.cjs",
        "src/index.js", "lib/index.js", "dist/index.js",
    ] {
        out.push(c.to_string());
    }
    for c in ["index.ts", "src/index.ts", "index.tsx", "src/index.tsx"] {
        out.push(c.to_string());
    }
    out
}

fn synthesize_manifest(dir: &Path) -> Option<(Manifest, Json)> {
    let folder = dir
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "plugin".to_string());
    let mut entry = String::new();
    for cand in ["index.js", "index.mjs", "index.cjs", "plugin.js", "plugin.cjs", "main.js", "src/index.js", "src/index.mjs", "lib/index.js", "dist/index.js"] {
        if dir.join(cand).is_file() {
            entry = cand.to_string();
            break;
        }
    }
    if entry.is_empty() {
        let mut found: Vec<String> = Vec::new();
        if let Ok(rd) = fs::read_dir(dir) {
            for e in rd.flatten() {
                let p = e.path();
                if p.is_file() {
                    let ext = lower_ext(&p);
                    if matches!(ext.as_str(), "js" | "mjs" | "cjs") {
                        found.push(e.file_name().to_string_lossy().to_string());
                    }
                }
            }
        }
        if found.len() == 1 {
            entry = found.remove(0);
        }
    }
    if entry.is_empty() {
        return None;
    }
    let id = sanitize_id(&folder);
    let m = Manifest {
        id,
        name: folder.clone(),
        vendor_name: folder.clone(),
        version: "0.0.0".to_string(),
        description: String::new(),
        icon: String::new(),
        entry,
        kind: "native".to_string(),
        has_config: false,
    };
    let raw = Json::obj(vec![
        ("package", Json::Obj(Vec::new())),
        ("plugin", Json::Obj(Vec::new())),
    ]);
    Some((m, raw))
}

fn detect_format_label(fmt: &str) -> &'static str {
    match fmt {
        "boundlss-v2" => "boundlss 清单 v2 插件",
        "dsh-commonjs" => "DSH / Cordis 插件（CommonJS）",
        "dsh-esm" => "DSH / Cordis 插件（ESM）",
        "dsh-legacy" => "DSH / Cordis 兼容插件",
        "commonjs" => "CommonJS 插件",
        "esm" => "ESM 插件",
        "script" => "普通 JS 脚本（自动生成清单）",
        _ => "未知格式插件",
    }
}

fn pick_source_format(kind: &str, has_manifest: bool, entry_is_cjs: bool, any_cjs: bool) -> String {
    if !has_manifest {
        return "script".to_string();
    }
    if kind == "dsh" {
        if entry_is_cjs || any_cjs {
            "dsh-commonjs".to_string()
        } else {
            "dsh-esm".to_string()
        }
    } else if entry_is_cjs || any_cjs {
        "commonjs".to_string()
    } else {
        "esm".to_string()
    }
}

fn analyze_dir(source: &Path) -> Result<Analysis, String> {
    let source_canon = fs::canonicalize(source).map_err(|e| format!("无法访问插件文件夹：{}", e))?;
    let detected = manifest_for_dir(&source_canon, None);
    let has_manifest = detected.is_some();
    let (mut manifest, raw) = match detected {
        Some(v) => v,
        None => synthesize_manifest(&source_canon)
            .ok_or_else(|| "该文件夹不是有效插件：缺少 package.json / plugin.json，且未发现可识别的 JS 入口".to_string())?,
    };
    let raw_plugin = raw.get("plugin").cloned().unwrap_or(Json::Obj(Vec::new()));

    let mut warnings: Vec<String> = Vec::new();
    let mut blockers: Vec<String> = Vec::new();
    let mut entry_rel = safe_rel(&manifest.entry);
    let mut entry_path = source_canon.join(&entry_rel);
    if !entry_path.is_file() {
        let mut fixed = String::new();
        for cand in fallback_entry_candidates(&entry_rel) {
            if source_canon.join(&cand).is_file() {
                fixed = cand;
                break;
            }
        }
        if fixed.is_empty() {
            blockers.push(format!("入口文件不存在：{}", entry_rel));
        } else {
            let ext = lower_ext(Path::new(&fixed));
            entry_rel = fixed.clone();
            entry_path = source_canon.join(&entry_rel);
            manifest.entry = entry_rel.clone();
            if matches!(ext.as_str(), "ts" | "tsx" | "mts" | "cts" | "jsx") {
                blockers.push(format!(
                    "入口 {} 不存在，检测到 TypeScript/JSX 源码 {}；请先构建出 JS 产物再转换",
                    manifest.entry, entry_rel
                ));
            } else {
                warnings.push(format!("原入口不存在，已自动改用 {} 作为入口", entry_rel));
            }
        }
    }

    // Source manifest v2 detection from the existing extractor.
    let src_compat = scan_compat(&source_canon, &manifest);
    let v2_info = extract_v2_info(&source_canon, &manifest, &raw, &src_compat);

    let original_v2 = v2_info.manifest_version >= 2;
    let original_kind = manifest.kind.clone();
    let original_capabilities = v2_info.capabilities.clone();
    let original_contributes = contributes_out_from_info(&v2_info.contributes);

    // Check whether the source is already usable as-is.
    let source_preflight = plugin_json(&manifest.id, &manifest, &source_canon, &raw, &src_compat);
    let source_installable = source_preflight
        .get("preflight")
        .map(|p| p.bool_field("installable"))
        .unwrap_or(false);

    let entry_ext = lower_ext(&entry_path);
    let mut source_format = if original_v2 {
        "boundlss-v2".to_string()
    } else if !has_manifest {
        "script".to_string()
    } else if manifest.kind == "dsh" {
        if entry_ext == "cjs" { "dsh-commonjs".to_string() } else { "dsh-esm".to_string() }
    } else if entry_ext == "cjs" {
        "commonjs".to_string()
    } else {
        "esm".to_string()
    };

    // If already usable, still quickly detect CommonJS markers in the entry for format label only.
    if src_compat.ok && source_installable && entry_path.is_file() && blockers.is_empty() {
        if let Ok(text) = read_text_capped(&entry_path) {
            let mask = mask_js(&text);
            if has_cjs_markers(&mask) && source_format.ends_with("-esm") || has_cjs_markers(&mask) && source_format == "esm" {
                source_format = source_format.replace("-esm", "-commonjs");
                if source_format == "commonjs" {
                    source_format = "commonjs".to_string();
                }
            }
        }
        let label = detect_format_label(&source_format).to_string();
        return Ok(Analysis {
            id: manifest.id.clone(),
            name: manifest.name.clone(),
            version: manifest.version.clone(),
            description: manifest.description.clone(),
            icon: manifest.icon.clone(),
            entry_src: entry_rel.clone(),
            entry_out: entry_rel.clone(),
            original_kind,
            original_v2,
            original_manifest: raw_plugin,
            original_capabilities,
            original_contributes,
            source_format: source_format.clone(),
            source_format_label: label,
            already_usable: true,
            convertible: false,
            blockers,
            warnings,
            target_manifest: if original_v2 { 2 } else { 1 },
            target_reason: "已是可用插件，无需转换".to_string(),
            capabilities: Vec::new(),
            contributes: ContributesOut::default(),
            files: Vec::new(),
            shims: BTreeMap::new(),
            shim_names: Vec::new(),
            data_modules: Vec::new(),
            features: Vec::new(),
            steps: vec![("detect".to_string(), "自动识别".to_string(), format!("{}，入口 {}", detect_format_label(&source_format), entry_rel))],
        });
    }

    if entry_path.is_file() {
        let ext = lower_ext(&entry_path);
        if matches!(ext.as_str(), "ts" | "tsx" | "mts" | "cts" | "jsx") {
            blockers.push(format!("入口 {} 是 TypeScript/JSX 源码，需先构建为 JS 后再转换", entry_rel));
        }
    }

    let mut file_plans: BTreeMap<String, FilePlan> = BTreeMap::new();
    let mut source_texts: BTreeMap<String, String> = BTreeMap::new();
    let mut queue: VecDeque<String> = VecDeque::new();
    let mut visited: BTreeSet<String> = BTreeSet::new();
    let mut shim_names: BTreeSet<String> = BTreeSet::new();
    let mut specs_seen: BTreeSet<String> = BTreeSet::new();
    let mut any_cjs = false;
    let mut any_data = false;
    let mut any_esm_rewrite = false;
    let mut entry_is_cjs = false;

    if entry_path.is_file() {
        queue.push_back(entry_rel.clone());
    }

    while let Some(src_rel) = queue.pop_front() {
        if !visited.insert(src_rel.clone()) {
            continue;
        }
        if visited.len() > MAX_CONVERT_FILES {
            blockers.push(format!("转换的文件数量超过上限（{}）", MAX_CONVERT_FILES));
            break;
        }
        let path = source_canon.join(&src_rel);
        let ext = lower_ext(&path);
        if ext == "json" {
            let text = match read_text_capped(&path) {
                Ok(t) => t,
                Err(e) => {
                    blockers.push(e);
                    continue;
                }
            };
            match json::parse(&text) {
                Ok(v) => {
                    let out_rel = out_rel_for_src(&src_rel);
                    let content = format!(
                        "/* boundlss rust converter: JSON -> ESM default export */\nexport default {};\n",
                        json::to_string(&v)
                    );
                    file_plans.insert(
                        out_rel.clone(),
                        FilePlan {
                            src_rel: src_rel.clone(),
                            out_rel,
                            action: "JSON → ESM 默认导出".to_string(),
                            content,
                        },
                    );
                    any_data = true;
                }
                Err(e) => blockers.push(format!("JSON 文件 {} 解析失败：{}", src_rel, e)),
            }
            continue;
        }
        if matches!(ext.as_str(), "ts" | "tsx" | "mts" | "cts" | "jsx") {
            blockers.push(format!("{} 是 TypeScript/JSX 源码，需先构建为 JS 后再转换", src_rel));
            continue;
        }
        if !matches!(ext.as_str(), "js" | "mjs" | "cjs") {
            blockers.push(format!("{} 是不支持的模块类型（.{}）", src_rel, ext));
            continue;
        }
        let src = match read_text_capped(&path) {
            Ok(t) => blank_shebang_preserve(&t),
            Err(e) => {
                blockers.push(e);
                continue;
            }
        };
        source_texts.insert(src_rel.clone(), src.clone());
        let mask = mask_js(&src);
        let cjs_marker = has_cjs_markers(&mask);
        let esm_marker = has_esm_syntax(&mask, &src);
        if ext == "mjs" && cjs_marker {
            blockers.push(format!("{} 扩展名是 .mjs，但包含 CommonJS 的 module.exports / exports，无法自动判定模块类型", src_rel));
            continue;
        }
        if ext == "js" && cjs_marker && esm_marker {
            blockers.push(format!("{} 同时混用 CommonJS 与 ESM 语法，需人工拆分后再转换", src_rel));
            continue;
        }
        let is_cjs = ext == "cjs" || (ext == "js" && cjs_marker && !esm_marker);
        if is_cjs {
            any_cjs = true;
            if src_rel == entry_rel {
                entry_is_cjs = true;
            }
        }
        let cur_out_rel = out_rel_for_src(&src_rel);

        // collect require() calls
        let mut req_spans: Vec<(usize, usize, String)> = Vec::new();
        let mut req_order: Vec<String> = Vec::new();
        for pos in find_word_all(&mask, "require") {
            // skip property access like foo.require or declaration identification
            let mut back = pos;
            while back > 0 && mask[back - 1].is_ascii_whitespace() {
                back -= 1;
            }
            if back > 0 && (mask[back - 1] == b'.' || is_ident_byte(mask[back - 1])) {
                continue;
            }
            let after_word = skip_ws_bytes(&mask, pos + 7);
            if after_word < mask.len() && mask[after_word] == b'.' {
                blockers.push(format!("{} 使用了 require.xxx 动态解析，暂不支持自动转换", src_rel));
                continue;
            }
            if after_word >= mask.len() || mask[after_word] != b'(' {
                continue;
            }
            let arg_start = skip_ws_src(&src, after_word + 1);
            if arg_start >= src.len() || (src.as_bytes()[arg_start] != b'\'' && src.as_bytes()[arg_start] != b'"') {
                blockers.push(format!("{} 存在动态 require(...) 参数，无法静态转换", src_rel));
                continue;
            }
            let Some((spec, str_end)) = read_quoted_at(&src, arg_start) else {
                blockers.push(format!("{} 的 require(...) 字符串无法解析", src_rel));
                continue;
            };
            let after_str = skip_ws_src(&src, str_end);
            if after_str >= src.len() || src.as_bytes()[after_str] != b')' {
                blockers.push(format!("{} 的 require(\"{}\", ...) 形式不受支持", src_rel, spec));
                continue;
            }
            let call_end = after_str + 1;
            req_spans.push((pos, call_end, spec.clone()));
            if !req_order.iter().any(|s| s == &spec) {
                req_order.push(spec);
            }
        }

        // collect ESM static import / export-from / dynamic import("literal") specifier spans
        let mut esm_spans: Vec<(usize, usize, String)> = Vec::new();
        let mut esm_order: Vec<String> = Vec::new();
        let mut seen_spans: BTreeSet<(usize, usize)> = BTreeSet::new();
        for pos in find_word_all(&mask, "from") {
            let i = skip_ws_src(&src, pos + 4);
            if i < src.len() && (src.as_bytes()[i] == b'\'' || src.as_bytes()[i] == b'"') {
                if let Some((spec, end)) = read_quoted_at(&src, i) {
                    if seen_spans.insert((i, end)) {
                        esm_spans.push((i, end, spec.clone()));
                        if !esm_order.iter().any(|s| s == &spec) {
                            esm_order.push(spec);
                        }
                    }
                }
            }
        }
        for pos in find_word_all(&mask, "import") {
            let j = skip_ws_src(&src, pos + 6);
            if j >= src.len() {
                continue;
            }
            let ch = src.as_bytes()[j];
            if ch == b'\'' || ch == b'"' {
                if let Some((spec, end)) = read_quoted_at(&src, j) {
                    if seen_spans.insert((j, end)) {
                        esm_spans.push((j, end, spec.clone()));
                        if !esm_order.iter().any(|s| s == &spec) {
                            esm_order.push(spec);
                        }
                    }
                }
            } else if ch == b'(' {
                let k = skip_ws_src(&src, j + 1);
                if k < src.len() && (src.as_bytes()[k] == b'\'' || src.as_bytes()[k] == b'"') {
                    if let Some((spec, end)) = read_quoted_at(&src, k) {
                        if seen_spans.insert((k, end)) {
                            esm_spans.push((k, end, spec.clone()));
                            if !esm_order.iter().any(|s| s == &spec) {
                                esm_order.push(spec);
                            }
                        }
                    }
                }
            }
        }

        // resolve every distinct spec used in this file
        let mut resolved: BTreeMap<String, ResolvedSpec> = BTreeMap::new();
        let mut all_file_specs: Vec<String> = Vec::new();
        for s in req_order.iter().chain(esm_order.iter()) {
            if !all_file_specs.iter().any(|x| x == s) {
                all_file_specs.push(s.clone());
            }
        }
        for spec in &all_file_specs {
            let res = resolve_spec(spec, &src_rel, &cur_out_rel, &source_canon, &source_canon);
            if let Some(b) = &res.blocker {
                blockers.push(format!("{}: {}", src_rel, b));
            }
            if let Some(shim) = &res.shim {
                shim_names.insert(shim.clone());
            }
            if let Some(q) = &res.queue_src {
                queue.push_back(q.clone());
            }
            if !res.bare_norm.is_empty() {
                specs_seen.insert(res.bare_norm.clone());
            }
            specs_seen.insert(spec.clone());
            resolved.insert(spec.clone(), res);
        }

        // Build require identifier bindings (shared by CJS & ESM files that call require)
        let mut repls: Vec<(usize, usize, String)> = Vec::new();
        let mut req_header = String::new();
        let mut req_ids: BTreeMap<String, usize> = BTreeMap::new();
        for (idx, spec) in req_order.iter().enumerate() {
            req_ids.insert(spec.clone(), idx);
            if let Some(res) = resolved.get(spec) {
                let import_path = target_spec_text(res);
                req_header.push_str(&format!("import * as __bls_imp_{} from {};\n", idx, js_quote(&import_path)));
                req_header.push_str(&format!(
                    "const __bls_req_{} = Object.prototype.hasOwnProperty.call(__bls_imp_{}, \"default\") ? __bls_imp_{}.default : __bls_imp_{};\n",
                    idx, idx, idx, idx
                ));
            }
        }
        for (start, end, spec) in &req_spans {
            let id = req_ids.get(spec).copied().unwrap_or(0);
            repls.push((*start, *end, format!("__bls_req_{}", id)));
        }
        let mut esm_changed = false;
        for (start, end, spec) in &esm_spans {
            if let Some(res) = resolved.get(spec) {
                let new_spec = target_spec_text(res);
                let replacement = js_quote(&new_spec);
                let original = &src[*start..*end];
                if replacement != original {
                    esm_changed = true;
                }
                repls.push((*start, *end, replacement));
            }
        }
        if !esm_spans.is_empty() && esm_changed {
            any_esm_rewrite = true;
        }
        let transformed_body = apply_replacements(&src, repls);
        let content = if is_cjs {
            let header = format!(
                "/* boundlss rust converter {}: CommonJS -> ESM */\n{}const __boundlss_self_url = new URL(import.meta.url);\nconst __filename = decodeURIComponent(__boundlss_self_url.pathname);\nconst __dirname = __filename.replace(/\\/[^/]*$/, \"\");\n",
                CONVERTER_VERSION, req_header
            );
            format!(
                "{}const __bls_module = {{ exports: {{}} }};\n(function (module, exports) {{\n{}\n}}).call(__bls_module.exports, __bls_module, __bls_module.exports);\nexport default __bls_module.exports;\n",
                header, transformed_body
            )
        } else if !req_header.is_empty() || esm_changed {
            format!("{}\n{}", req_header, transformed_body)
        } else {
            transformed_body
        };
        let content = strip_bom_shebang(&content);
        let action = if is_cjs {
            "CommonJS → ESM".to_string()
        } else if !req_order.is_empty() {
            "require → import".to_string()
        } else if esm_changed {
            "ESM 导入路径 / 垫片修正".to_string()
        } else {
            "ESM 原样".to_string()
        };
        if is_cjs || !req_order.is_empty() || esm_changed {
            file_plans.insert(
                cur_out_rel.clone(),
                FilePlan {
                    src_rel: src_rel.clone(),
                    out_rel: cur_out_rel.clone(),
                    action,
                    content,
                },
            );
        }
    }

    let mut inference = infer_from_sources(&source_texts, &specs_seen);
    blockers.extend(inference.blockers.clone());
    for w in inference.warnings.drain(..) {
        warnings.push(w);
    }

    // detect virtual __dirname / __filename usage in CJS sources
    if any_cjs {
        for (rel, text) in &source_texts {
            if text.contains("__dirname") || text.contains("__filename") {
                warnings.push(format!(
                    "{} 使用了 __dirname / __filename，已注入基于插件 URL 的虚拟路径（不等同本机磁盘路径）",
                    rel
                ));
                break;
            }
        }
    }

    // Determine target manifest.
    let (target_manifest, target_reason, capabilities, contributes) = if original_v2 {
        (
            2u32,
            "保留原清单 v2 的 capabilities / contributes，仅修复入口与模块兼容".to_string(),
            original_capabilities.clone(),
            original_contributes.clone(),
        )
    } else if inference.auto_v2 {
        (
            2u32,
            "自动识别到完整扩展点，升级为清单 v2（能力门控 + 精确 contributes）".to_string(),
            inference.caps.clone(),
            inference.contributes.clone(),
        )
    } else {
        let reason = if inference.fallback_reason.is_empty() {
            "保留旧版兼容模式清单 v1".to_string()
        } else {
            format!("{}；为兼容运行时，采用旧版兼容模式清单 v1（无需逐项声明扩展点）", inference.fallback_reason)
        };
        warnings.push(reason.clone());
        (1u32, reason, Vec::new(), ContributesOut::default())
    };

    // Finalize format label
    if original_v2 {
        source_format = "boundlss-v2".to_string();
    } else {
        source_format = pick_source_format(&manifest.kind, has_manifest, entry_is_cjs, any_cjs);
    }
    let source_format_label = detect_format_label(&source_format).to_string();

    let entry_out = out_rel_for_src(&entry_rel);

    // Build feature list
    let mut features: Vec<String> = Vec::new();
    if any_cjs {
        features.push("CommonJS → ESM".to_string());
    }
    if any_esm_rewrite && !any_cjs {
        features.push("ESM 导入路径自动修正".to_string());
    }
    if any_data {
        features.push("JSON 相对导入 → ESM".to_string());
    }
    for s in &shim_names {
        features.push(format!("垫片 {}", s));
    }
    if !has_manifest {
        features.push("自动生成插件清单".to_string());
    }
    if target_manifest == 2 && !original_v2 {
        features.push("自动升级清单 v2".to_string());
    } else if target_manifest == 1 && !original_v2 {
        features.push("兼容模式清单 v1".to_string());
    }
    if !file_plans.is_empty() {
        features.push(format!("改写 {} 个文件", file_plans.len()));
    }

    let shims_map: BTreeMap<String, String> = shim_names
        .iter()
        .filter_map(|n| shim_source(n).map(|src| (n.clone(), src.to_string())))
        .collect();
    for (k, _) in &shims_map {
        let _ = k;
    }

    let files_vec: Vec<FilePlan> = file_plans.values().cloned().collect();
    let blockers = group_blockers(blockers);

    // Plan steps for the UI
    let steps = vec![
        (
            "detect".to_string(),
            "自动识别".to_string(),
            format!(
                "{}；入口 {}",
                detect_format_label(&source_format),
                entry_rel
            ),
        ),
        (
            "rewrite".to_string(),
            "模块改写".to_string(),
            if files_vec.is_empty() {
                "无需改写模块".to_string()
            } else {
                format!(
                    "{} 个文件：{}",
                    files_vec.len(),
                    files_vec
                        .iter()
                        .take(4)
                        .map(|f| format!("{}（{}）", f.src_rel, f.action))
                        .collect::<Vec<_>>()
                        .join("、")
                )
            },
        ),
        (
            "shims".to_string(),
            "依赖垫片".to_string(),
            if shim_names.is_empty() {
                "无需额外垫片（仅使用内置 8 个兼容垫片或相对模块）".to_string()
            } else {
                format!("自动生成 {} 个垫片：{}", shim_names.len(), shim_names.iter().cloned().collect::<Vec<_>>().join("、"))
            },
        ),
        (
            "manifest".to_string(),
            "清单生成 / 升级".to_string(),
            if target_manifest == 2 {
                format!("生成清单 v2；{}", target_reason)
            } else {
                format!("生成兼容模式清单 v1；{}", target_reason)
            },
        ),
        (
            "preflight".to_string(),
            "预检植入".to_string(),
            if blockers.is_empty() {
                "转换后自动复检，通过后写入插件插槽".to_string()
            } else {
                format!("存在 {} 个阻断项，暂不能转换", blockers.len())
            },
        ),
    ];

    let convertible = blockers.is_empty();

    Ok(Analysis {
        id: manifest.id.clone(),
        name: manifest.name.clone(),
        version: manifest.version.clone(),
        description: manifest.description.clone(),
        icon: manifest.icon.clone(),
        entry_src: entry_rel,
        entry_out,
        original_kind,
        original_v2,
        original_manifest: raw_plugin,
        original_capabilities,
        original_contributes,
        source_format,
        source_format_label,
        already_usable: false,
        convertible,
        blockers,
        warnings,
        target_manifest,
        target_reason,
        capabilities,
        contributes,
        files: files_vec,
        shims: shims_map,
        shim_names: shim_names.into_iter().collect(),
        data_modules: Vec::new(),
        features,
        steps,
    })
}

fn analysis_json(a: &Analysis) -> Json {
    let summary = if a.already_usable {
        format!("{} 已是可用插件，无需转换，可直接植入", a.source_format_label)
    } else if a.convertible {
        format!(
            "可转换为{}：{} 个文件改写、{} 个垫片，目标{}",
            a.source_format_label,
            a.files.len(),
            a.shims.len(),
            if a.target_manifest == 2 { "清单 v2" } else { "兼容模式清单 v1" }
        )
    } else {
        format!("暂不能自动转换：{}", a.blockers.first().cloned().unwrap_or_default())
    };
    let steps = Json::Arr(
        a.steps
            .iter()
            .map(|(key, title, detail)| {
                Json::obj(vec![
                    ("key", jstr(key.clone())),
                    ("title", jstr(title.clone())),
                    ("detail", jstr(detail.clone())),
                    (
                        "status",
                        jstr(if a.already_usable && key == "preflight" {
                            "ok".to_string()
                        } else if a.blockers.is_empty() {
                            "ok".to_string()
                        } else if key == "preflight" {
                            "blocked".to_string()
                        } else {
                            "ok".to_string()
                        }),
                    ),
                ])
            })
            .collect(),
    );
    let rewrites = Json::Arr(
        a.files
            .iter()
            .map(|f| {
                Json::obj(vec![
                    ("file", jstr(f.src_rel.clone())),
                    ("out", jstr(f.out_rel.clone())),
                    ("action", jstr(f.action.clone())),
                ])
            })
            .collect(),
    );
    Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("id", jstr(a.id.clone())),
        ("name", jstr(a.name.clone())),
        ("version", jstr(a.version.clone())),
        ("kind", jstr(a.original_kind.clone())),
        ("sourceFormat", jstr(a.source_format.clone())),
        ("sourceFormatLabel", jstr(a.source_format_label.clone())),
        ("alreadyUsable", Json::Bool(a.already_usable)),
        ("convertible", Json::Bool(a.convertible)),
        ("needsConversion", Json::Bool(!a.already_usable && a.convertible)),
        ("targetManifest", Json::Num(a.target_manifest as f64)),
        ("targetManifestLabel", jstr(if a.target_manifest == 2 { "清单 v2" } else { "兼容模式清单 v1" })),
        ("targetReason", jstr(a.target_reason.clone())),
        ("capabilities", jarr_str(&a.capabilities)),
        ("contributes", contributes_out_json(&a.contributes)),
        ("entry", jstr(a.entry_out.clone())),
        ("steps", steps),
        ("rewrites", rewrites),
        ("features", jarr_str(&a.features)),
        ("shims", jarr_str(&a.shim_names)),
        ("warnings", jarr_str(&a.warnings)),
        ("blockers", jarr_str(&a.blockers)),
        ("summary", jstr(summary)),
        ("converter", Json::obj(vec![
            ("engine", jstr("rust")),
            ("version", jstr(CONVERTER_VERSION)),
        ])),
    ])
}

// ---------------------------------------------------------------------------
// Manifest building / output writing
// ---------------------------------------------------------------------------

fn build_manifest(a: &Analysis, target_manifest: u32) -> Json {
    let mut items: Vec<(String, Json)> = match &a.original_manifest {
        Json::Obj(list) => list.clone(),
        _ => Vec::new(),
    };
    obj_set(&mut items, "id", jstr(a.id.clone()));
    obj_set(&mut items, "name", jstr(a.name.clone()));
    obj_set(&mut items, "title", jstr(a.name.clone()));
    obj_set(&mut items, "version", jstr(a.version.clone()));
    if !a.description.is_empty() {
        obj_set(&mut items, "description", jstr(a.description.clone()));
    }
    if !a.icon.is_empty() {
        obj_set(&mut items, "icon", jstr(a.icon.clone()));
    }
    obj_set(&mut items, "entry", jstr(a.entry_out.clone()));
    obj_set(&mut items, "manifestVersion", Json::Num(target_manifest as f64));
    if target_manifest == 2 {
        if a.original_v2 {
            if !items.iter().any(|(k, _)| k == "capabilities") && !a.original_capabilities.is_empty() {
                obj_set(&mut items, "capabilities", jarr_str(&a.original_capabilities));
            }
            if !items.iter().any(|(k, _)| k == "contributes") && !a.original_contributes.is_empty() {
                obj_set(&mut items, "contributes", contributes_out_json(&a.original_contributes));
            }
        } else {
            obj_set(&mut items, "capabilities", jarr_str(&a.capabilities));
            obj_set(&mut items, "contributes", contributes_out_json(&a.contributes));
        }
        if !items.iter().any(|(k, _)| k == "engines") {
            obj_set(
                &mut items,
                "engines",
                Json::obj(vec![("boundlss", jstr(">=1.2.0"))]),
            );
        }
    } else {
        obj_set(&mut items, "manifestVersion", Json::Num(1.0));
        obj_remove(&mut items, "capabilities");
        obj_remove(&mut items, "contributes");
        obj_remove(&mut items, "schemaVersion");
    }
    obj_set(
        &mut items,
        "x-boundlss-converter",
        Json::obj(vec![
            ("engine", jstr("rust")),
            ("version", jstr(CONVERTER_VERSION)),
            ("sourceFormat", jstr(a.source_format.clone())),
        ]),
    );
    Json::Obj(items)
}

fn conversion_meta_json(a: &Analysis, target_manifest: u32) -> Json {
    Json::obj(vec![
        ("converted", Json::Bool(true)),
        ("engine", jstr("rust")),
        ("engineVersion", jstr(CONVERTER_VERSION)),
        ("convertedAt", Json::Num(now_ms() as f64)),
        ("sourceFormat", jstr(a.source_format.clone())),
        ("sourceFormatLabel", jstr(a.source_format_label.clone())),
        ("targetManifest", Json::Num(target_manifest as f64)),
        ("targetReason", jstr(a.target_reason.clone())),
        ("features", jarr_str(&a.features)),
        ("shims", jarr_str(&a.shim_names)),
        ("warnings", jarr_str(&a.warnings)),
        (
            "rewrites",
            Json::Arr(
                a.files
                    .iter()
                    .map(|f| {
                        Json::obj(vec![
                            ("file", jstr(f.src_rel.clone())),
                            ("out", jstr(f.out_rel.clone())),
                            ("action", jstr(f.action.clone())),
                        ])
                    })
                    .collect(),
            ),
        ),
    ])
}

fn copy_source_tree(src: &Path, dst: &Path) -> Result<(), String> {
    struct Ctx {
        files: usize,
        bytes: u64,
    }
    fn copy_dir(src: &Path, dst: &Path, depth: usize, ctx: &mut Ctx) -> Result<(), String> {
        if depth > 16 {
            return Err("目录层级过深".to_string());
        }
        fs::create_dir_all(dst).map_err(|e| e.to_string())?;
        let rd = fs::read_dir(src).map_err(|e| e.to_string())?;
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if matches!(
                name.as_str(),
                ".git" | ".github" | "node_modules" | ".DS_Store" | "__pycache__" | ".idea" | ".vscode"
            ) {
                continue;
            }
            let meta = match fs::symlink_metadata(entry.path()) {
                Ok(m) => m,
                Err(_) => continue,
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                copy_dir(&entry.path(), &dst.join(&name), depth + 1, ctx)?;
            } else if meta.is_file() {
                ctx.files += 1;
                ctx.bytes += meta.len();
                if ctx.files > MAX_CONVERT_FILES {
                    return Err(format!("插件文件数量超过上限（{} 个）", MAX_CONVERT_FILES));
                }
                if ctx.bytes > MAX_CONVERT_BYTES {
                    return Err("插件体积超过上限（80MB）".to_string());
                }
                fs::copy(entry.path(), dst.join(&name)).map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }
    let mut ctx = Ctx { files: 0, bytes: 0 };
    copy_dir(src, dst, 0, &mut ctx)
}

fn write_string(path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建目录 {}：{}", parent.display(), e))?;
    }
    fs::write(path, content).map_err(|e| format!("写入 {} 失败：{}", path.display(), e))
}

fn converted_root() -> PathBuf {
    data_base().join("converted-plugins")
}

fn preflight_installable(dir: &Path, id: &str) -> (bool, Json) {
    match inspect_plugin_dir(dir, Some(id)) {
        Some((_, value)) => {
            let ok = value
                .get("preflight")
                .map(|p| p.bool_field("installable"))
                .unwrap_or(false);
            (ok, value)
        }
        None => (false, Json::Obj(Vec::new())),
    }
}

fn write_conversion(a: &Analysis, source: &Path, staging: &Path) -> Result<(u32, Vec<String>), String> {
    if staging.exists() {
        fs::remove_dir_all(staging).map_err(|e| format!("清理转换临时目录失败：{}", e))?;
    }
    copy_source_tree(source, staging)?;
    for f in &a.files {
        write_string(&staging.join(f.out_rel.replace('/', "\\")), &f.content)?;
    }
    for (name, content) in &a.shims {
        let path = staging.join(SHIM_DIR).join(format!("{}.mjs", name));
        write_string(&path, content)?;
    }

    let mut target = a.target_manifest;
    let mut extra_warnings: Vec<String> = Vec::new();
    let mut manifest = build_manifest(a, target);
    write_string(&staging.join("plugin.json"), &json::to_string(&manifest))?;
    write_string(&staging.join(".boundlss-convert.json"), &json::to_string(&conversion_meta_json(a, target)))?;

    let (ok, val) = preflight_installable(staging, &a.id);
    if !ok && !a.original_v2 && target == 2 {
        // Auto fallback: a conservative legacy manifest always starts because
        // legacy mode grants the compat capability set without strict declarations.
        target = 1;
        manifest = build_manifest(a, target);
        write_string(&staging.join("plugin.json"), &json::to_string(&manifest))?;
        write_string(&staging.join(".boundlss-convert.json"), &json::to_string(&conversion_meta_json(a, target)))?;
        extra_warnings.push("清单 v2 复检未通过，已自动回退为兼容模式清单 v1".to_string());
        let (ok2, val2) = preflight_installable(staging, &a.id);
        if !ok2 {
            return Err(format!("转换后预检仍未通过：{}", preflight_failure_message(&val2)));
        }
    } else if !ok {
        return Err(format!("转换后预检未通过：{}", preflight_failure_message(&val)));
    }
    Ok((target, extra_warnings))
}

// ---------------------------------------------------------------------------
// Public API handlers
// ---------------------------------------------------------------------------

fn source_from_payload(payload: &Json) -> Result<PathBuf, String> {
    let source_raw = field_str(payload, "source");
    if source_raw.is_empty() {
        return Err("请选择要识别 / 转换的插件文件夹".to_string());
    }
    let source = expand_source_path(&source_raw);
    if !source.is_dir() {
        return Err(format!("插件文件夹不存在：{}", source_raw));
    }
    let source_canon = fs::canonicalize(&source).map_err(|e| format!("无法访问插件文件夹：{}", e))?;
    let root = plugins_dir();
    let root_canon = fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
    if source_canon == root_canon || source_canon.starts_with(&root_canon) {
        return Err("不能从插件插槽目录内部转换插件，请选择原始插件文件夹".to_string());
    }
    Ok(source_canon)
}

pub(crate) fn analyze_source_json(source: &Path) -> Result<Json, String> {
    let a = analyze_dir(source)?;
    let mut value = analysis_json(&a);
    if let Json::Obj(items) = &mut value {
        items.push(("sourcePath".to_string(), jstr(source.to_string_lossy().to_string())));
    }
    Ok(value)
}

pub(crate) fn analyze_api(payload: &Json) -> Result<Json, String> {
    let source = source_from_payload(payload)?;
    if is_skill_only_package(&source) {
        return Ok(skill_package_json(&source, false));
    }
    analyze_source_json(&source)
}

/// A pure skill package has a root `SKILL.md` but no code-plugin manifest
/// (`package.json` / `plugin.json`). It installs into the skills library and is
/// never transformed into executable plugin code.
fn is_skill_only_package(source: &Path) -> bool {
    source.join("SKILL.md").is_file()
        && !source.join("package.json").is_file()
        && !source.join("plugin.json").is_file()
}

fn skill_package_json(source: &Path, install: bool) -> Json {
    let pf = crate::skills::preflight_dir(source);
    let id = {
        let s = pf.str_field("skillId");
        if s.is_empty() { "skill".to_string() } else { s }
    };
    let name = {
        let n = pf.str_field("name");
        if n.is_empty() { id.clone() } else { n }
    };
    let installable = pf.bool_field("installable");
    let warning_msgs: Vec<String> = match pf.get("problems") {
        Some(Json::Arr(list)) => list
            .iter()
            .filter(|p| p.str_field("severity") == "warning")
            .map(|p| p.str_field("message"))
            .collect(),
        _ => Vec::new(),
    };
    let error_msgs: Vec<String> = match pf.get("problems") {
        Some(Json::Arr(list)) => list
            .iter()
            .filter(|p| p.str_field("severity") == "error")
            .map(|p| p.str_field("message"))
            .collect(),
        _ => Vec::new(),
    };
    let summary = if installable {
        format!(
            "识别为 SKILL.md 技能包：{}，将安装到技能库（不转换为代码插件，不自动执行脚本）",
            pf.str_field("summary")
        )
    } else {
        format!("识别为 SKILL.md 技能包，但预检未通过：{}", error_msgs.join("；"))
    };
    let steps = Json::Arr(vec![
        Json::obj(vec![
            ("key", jstr("classify")),
            ("title", jstr("识别来源")),
            ("detail", jstr("纯 SKILL.md 技能包（无 package.json / plugin.json）")),
            ("status", jstr("ok")),
        ]),
        Json::obj(vec![
            ("key", jstr("preflight")),
            ("title", jstr("静态预检")),
            ("detail", jstr(pf.str_field("summary"))),
            ("status", jstr(if installable { "ok" } else { "blocked" })),
        ]),
        Json::obj(vec![
            ("key", jstr("install")),
            ("title", jstr("安装到技能库")),
            ("detail", jstr("复制到 %LOCALAPPDATA%/boundlss/skills/<name>/；外部技能默认不可信，脚本不自动执行")),
            ("status", jstr("ok")),
        ]),
    ]);
    let mut files_vec: Vec<String> = Vec::new();
    fn walk_skill(root: &Path, dir: &Path, out: &mut Vec<String>, depth: usize) {
        if depth > 8 || out.len() >= 200 {
            return;
        }
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            if out.len() >= 200 {
                break;
            }
            let p = entry.path();
            let Ok(meta) = entry.metadata() else { continue };
            if meta.file_type().is_symlink() || meta.is_dir() {
                if meta.is_dir() {
                    let name = entry.file_name().to_string_lossy().to_string();
                    if !matches!(name.as_str(), ".git" | "node_modules" | "__pycache__") {
                        walk_skill(root, &p, out, depth + 1);
                    }
                }
                continue;
            }
            if let Ok(rel) = p.strip_prefix(root) {
                out.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }
    walk_skill(source, source, &mut files_vec, 0);
    let files = Json::Arr(files_vec.into_iter().map(jstr).collect());
    Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("id", jstr(id)),
        ("name", jstr(name)),
        ("version", jstr("")),
        ("description", jstr(pf.str_field("description"))),
        ("icon", jstr("sparkles")),
        ("format", jstr("skill-md")),
        ("formatLabel", jstr("纯 SKILL.md 技能包")),
        ("sourceKind", jstr("skill")),
        ("target", jstr("skills")),
        ("supported", Json::Bool(true)),
        ("convertible", Json::Bool(installable)),
        ("alreadyUsable", Json::Bool(false)),
        ("changed", Json::Bool(false)),
        ("blockers", jarr_str(&error_msgs)),
        ("warnings", jarr_str(&warning_msgs)),
        ("summary", jstr(summary)),
        ("preflight", pf),
        ("files", files),
        ("shims", Json::Arr(vec![])),
        ("steps", steps),
        ("installed", Json::Bool(install)),
        ("converted", Json::Bool(false)),
    ])
}

pub(crate) fn convert_api(payload: &Json) -> Result<Json, String> {
    let source = source_from_payload(payload)?;
    let install = match payload.get("install") {
        Some(Json::Bool(b)) => *b,
        _ => true,
    };
    let replace = payload.bool_field("replace");
    if is_skill_only_package(&source) {
        let mut base = skill_package_json(&source, false);
        if !install {
            return Ok(base);
        }
        let res = crate::skills::install_skill(&source.to_string_lossy(), replace);
        let ok = res.bool_field("ok");
        if let Json::Obj(items) = &mut base {
            items.retain(|(k, _)| k != "installed");
            items.push(("installed".to_string(), Json::Bool(ok)));
            items.push(("converted".to_string(), Json::Bool(false)));
            items.push(("convertedKind".to_string(), jstr("skill")));
            items.push(("alreadyUsable".to_string(), Json::Bool(false)));
            items.push(("target".to_string(), jstr("skills")));
            items.push(("installResult".to_string(), res.clone()));
            if ok {
                items.push(("skill".to_string(), res.get("skill").cloned().unwrap_or(Json::Null)));
                items.push(("summary".to_string(), jstr("SKILL.md 技能包已安装到技能库，可在插件页「技能中枢」查看并按需启用")));
            } else {
                items.push(("ok".to_string(), Json::Bool(false)));
                items.push(("error".to_string(), jstr(res.str_field("error"))));
                items.push(("blockers".to_string(), Json::Arr(vec![jstr(res.str_field("error"))])));
            }
        }
        return Ok(base);
    }
    let a = analyze_dir(&source)?;

    if a.already_usable {
        if install {
            let install_payload = Json::obj(vec![
                ("source", jstr(source.to_string_lossy().to_string())),
                ("replace", Json::Bool(replace)),
            ]);
            let mut val = install_plugin(&install_payload)?;
            if let Json::Obj(items) = &mut val {
                items.push(("alreadyUsable".to_string(), Json::Bool(true)));
                items.push(("converted".to_string(), Json::Bool(false)));
                items.push(("conversionPlan".to_string(), analysis_json(&a)));
            }
            return Ok(val);
        }
        let mut val = analysis_json(&a);
        if let Json::Obj(items) = &mut val {
            items.push(("installed".to_string(), Json::Bool(false)));
            items.push(("changed".to_string(), Json::Bool(false)));
        }
        return Ok(val);
    }

    if !a.convertible {
        return Err(format!(
            "无法自动转换为可用插件：{}",
            if a.blockers.is_empty() {
                "存在未识别的阻塞项".to_string()
            } else {
                a.blockers.join("；")
            }
        ));
    }

    let root = converted_root();
    fs::create_dir_all(&root).map_err(|e| format!("无法创建转换输出目录：{}", e))?;
    let staging = root.join(format!(".tmp_{}_{}", sanitize_id(&a.id), std::process::id()));
    let final_dir = root.join(sanitize_id(&a.id));
    if final_dir.exists() {
        let _ = fs::remove_dir_all(&final_dir);
    }
    let (actual_target, extra_warnings) = match write_conversion(&a, &source, &staging) {
        Ok(v) => v,
        Err(e) => {
            let _ = fs::remove_dir_all(&staging);
            return Err(e);
        }
    };
    let mut actual = a.clone();
    actual.warnings.extend(extra_warnings.iter().cloned());
    actual.target_manifest = actual_target;
    if actual_target != a.target_manifest {
        actual.target_reason = "自动回退为兼容模式清单 v1".to_string();
    }
    if let Err(e) = fs::rename(&staging, &final_dir) {
        let _ = fs::remove_dir_all(&staging);
        return Err(format!("无法写入转换输出目录：{}", e));
    }

    if install {
        let install_payload = Json::obj(vec![
            ("source", jstr(final_dir.to_string_lossy().to_string())),
            ("replace", Json::Bool(replace)),
        ]);
        let mut val = install_plugin(&install_payload).map_err(|e| {
            format!("转换已完成（输出在 {}），但植入失败：{}", final_dir.display(), e)
        })?;
        if let Json::Obj(items) = &mut val {
            items.push(("converted".to_string(), Json::Bool(true)));
            items.push(("alreadyUsable".to_string(), Json::Bool(false)));
            items.push(("conversionPath".to_string(), jstr(final_dir.to_string_lossy().to_string())));
            items.push(("conversionPlan".to_string(), analysis_json(&actual)));
        }
        Ok(val)
    } else {
        let mut val = analysis_json(&actual);
        if let Json::Obj(items) = &mut val {
            items.push(("converted".to_string(), Json::Bool(true)));
            items.push(("installed".to_string(), Json::Bool(false)));
            items.push(("changed".to_string(), Json::Bool(true)));
            items.push(("outputPath".to_string(), jstr(final_dir.to_string_lossy().to_string())));
            items.push(("targetManifest".to_string(), Json::Num(actual.target_manifest as f64)));
            items.push(("warnings".to_string(), jarr_str(&actual.warnings)));
        }
        Ok(val)
    }
}