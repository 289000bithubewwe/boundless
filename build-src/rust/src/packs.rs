//! Embedded open-source skill/knowledge archive (`resources/packs.pack`).
//!
//! The archive is compiled into the executable and parsed lazily without
//! copying file contents, so Apple HIG, modern-web-guidance and the bundled
//! open-source skills stay available completely offline.

use crate::json::Json;
use std::sync::OnceLock;

static ARCHIVE: &[u8] = include_bytes!("../resources/packs.pack");
const MAGIC: &[u8] = b"BNDPACK1\n";

#[derive(Clone, Copy)]
pub struct PackFile {
    pub path: &'static str,
    pub bytes: &'static [u8],
}

struct PackIndex {
    files: Vec<PackFile>,
}

static INDEX: OnceLock<PackIndex> = OnceLock::new();

fn build_index() -> PackIndex {
    let mut files = Vec::new();
    if !ARCHIVE.starts_with(MAGIC) {
        return PackIndex { files };
    }
    let mut pos = MAGIC.len();
    while pos < ARCHIVE.len() {
        let Some(rel) = ARCHIVE[pos..].iter().position(|b| *b == b'\n') else {
            break;
        };
        let header = &ARCHIVE[pos..pos + rel];
        pos += rel + 1;
        let Some(tab) = header.iter().position(|b| *b == b'\t') else {
            break;
        };
        let Ok(path) = std::str::from_utf8(&header[..tab]) else {
            break;
        };
        let Ok(size_str) = std::str::from_utf8(&header[tab + 1..]) else {
            break;
        };
        let Ok(size) = size_str.trim().parse::<usize>() else {
            break;
        };
        if pos + size > ARCHIVE.len() {
            break;
        }
        files.push(PackFile {
            path,
            bytes: &ARCHIVE[pos..pos + size],
        });
        pos += size;
        if pos < ARCHIVE.len() && ARCHIVE[pos] == b'\n' {
            pos += 1;
        }
    }
    PackIndex { files }
}

pub fn files() -> &'static [PackFile] {
    &INDEX.get_or_init(build_index).files
}

pub fn normalized_path(raw: &str) -> Option<String> {
    let mut out: Vec<&str> = Vec::new();
    let cleaned = raw.trim().replace('\\', "/");
    if cleaned.is_empty() || cleaned.contains('\0') || cleaned.starts_with('/') {
        return None;
    }
    for part in cleaned.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." || part.contains(':') {
            return None;
        }
        out.push(part);
    }
    if out.is_empty() {
        None
    } else {
        Some(out.join("/"))
    }
}

pub fn find(path: &str) -> Option<PackFile> {
    let key = normalized_path(path)?;
    files().iter().copied().find(|f| f.path == key)
}

pub fn read_text(path: &str) -> Option<&'static str> {
    let file = find(path)?;
    std::str::from_utf8(file.bytes).ok()
}

pub fn list_prefix(prefix: &str) -> Vec<PackFile> {
    let p = prefix.trim().replace('\\', "/");
    files()
        .iter()
        .copied()
        .filter(|f| p.is_empty() || f.path == p || f.path.starts_with(&format!("{}/", p.trim_end_matches('/'))))
        .collect()
}

pub fn stats() -> Json {
    let all = files();
    let mut apple = 0usize;
    let mut hig = 0usize;
    let mut web = 0usize;
    let mut guides = 0usize;
    let mut demolab = 0usize;
    let mut ecc = 0usize;
    for f in all {
        if f.path.starts_with("apple-design/") {
            apple += 1;
        }
        if f.path.starts_with("apple-design/references/hig/") && f.path.ends_with(".md") {
            hig += 1;
        }
        if f.path.starts_with("modern-web-guidance/") {
            web += 1;
        }
        if f.path.starts_with("modern-web-guidance/guides/") && f.path.ends_with(".md") {
            guides += 1;
        }
        if f.path.starts_with("demolab/") {
            demolab += 1;
        }
        if f.path.starts_with("ecc/") {
            ecc += 1;
        }
    }
    Json::obj(vec![
        ("archive", Json::Str("packs.pack".to_string())),
        ("bytes", Json::Num(ARCHIVE.len() as f64)),
        ("fileCount", Json::Num(all.len() as f64)),
        ("appleDesignFiles", Json::Num(apple as f64)),
        ("appleHigPages", Json::Num(hig as f64)),
        ("modernWebFiles", Json::Num(web as f64)),
        ("modernWebGuides", Json::Num(guides as f64)),
        ("demolabFiles", Json::Num(demolab as f64)),
        ("eccFiles", Json::Num(ecc as f64)),
    ])
}

fn first_heading(text: &str) -> String {
    for line in text.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("# ") {
            return rest.trim().to_string();
        }
    }
    String::new()
}

fn query_terms(query: &str) -> Vec<String> {
    query
        .split(|c: char| c.is_whitespace() || matches!(c, ',' | '，' | ';' | '；' | '/' | '|'))
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect()
}

/// Local full-text search over the embedded knowledge packs.
/// `scope`: `hig` / `apple` / `web` / `modern-web` / `demolab` / `ecc` / `all`.
pub fn search(query: &str, scope: &str, limit: usize) -> Vec<Json> {
    let terms = query_terms(query);
    if terms.is_empty() {
        return Vec::new();
    }
    let scope_low = scope.trim().to_ascii_lowercase();
    let prefix = match scope_low.as_str() {
        "hig" | "apple" | "apple-design" => "apple-design/",
        "web" | "modern-web" | "modern-web-guidance" | "guidance" => "modern-web-guidance/",
        "demolab" => "demolab/",
        "ecc" => "ecc/",
        _ => "",
    };
    let mut scored: Vec<(f64, usize, Json)> = Vec::new();
    for f in files() {
        if !prefix.is_empty() && !f.path.starts_with(prefix) {
            continue;
        }
        if !matches!(
            f.path.rsplit('.').next().unwrap_or(""),
            "md" | "markdown" | "txt" | "json" | "mjs" | "js"
        ) {
            continue;
        }
        if f.bytes.len() > 2_000_000 {
            continue;
        }
        let Ok(text) = std::str::from_utf8(f.bytes) else {
            continue;
        };
        let hay = text.to_lowercase();
        let path_low = f.path.to_lowercase();
        let mut score = 0.0f64;
        let mut matched = 0usize;
        for term in &terms {
            let mut term_hit = 0.0f64;
            if path_low.contains(term) {
                term_hit += 8.0;
            }
            if f.path.ends_with(".md") && first_heading(text).to_lowercase().contains(term) {
                term_hit += 6.0;
            }
            let count = hay.matches(term).count();
            if count > 0 {
                term_hit += 3.0 + (count.min(12) as f64) * 0.25;
                matched += 1;
            }
            score += term_hit;
        }
        if matched == 0 {
            continue;
        }
        // Prefer entries that match all terms and keep canonical docs ahead of giant indexes.
        if matched == terms.len() {
            score += 5.0;
        }
        if f.path.ends_with("SKILL.md") {
            score += 2.0;
        }
        let title = if f.path.ends_with(".md") {
            first_heading(text)
        } else {
            f.path.rsplit('/').next().unwrap_or("").to_string()
        };
        let (first_term_hit, line_no, excerpt) = {
            let mut hit = (0usize, 0usize, String::new());
            for (idx, line) in text.lines().enumerate() {
                let low = line.to_lowercase();
                if let Some(term) = terms.iter().find(|t| low.contains(t.as_str())) {
                    let s: String = line.trim().chars().take(260).collect();
                    hit = (idx + 1, idx + 1, format!("{} · {}", term, s));
                    break;
                }
            }
            (hit.0, hit.1, hit.2)
        };
        let _ = first_term_hit;
        let out = Json::obj(vec![
            ("path", Json::Str(f.path.to_string())),
            ("title", Json::Str(title)),
            ("line", Json::Num(line_no as f64)),
            ("excerpt", Json::Str(excerpt)),
            ("score", Json::Num((score * 100.0).round() / 100.0)),
        ]);
        scored.push((score, f.path.len(), out));
    }
    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal).then(a.1.cmp(&b.1)));
    scored.into_iter().take(limit.clamp(1, 50)).map(|x| x.2).collect()
}

/// Metadata for the skills compiled into the application. Every entry points to
/// a real `SKILL.md` inside `packs.pack`; prompts stay tiny so only names and
/// routing hints enter the system prompt, and the full file is read on demand.
pub fn bundled_skill_specs() -> Vec<Json> {
    vec![
        spec(
            "skill_apple_design",
            "apple-design",
            "Apple 设计审查与 HIG",
            "苹果人机界面指南审查、改进、构建与跨平台转译；内置完整 Apple HIG 原文、四级严重度与对比度检查。",
            "palette",
            "apple-design",
            "apple-design/SKILL.md",
            464,
        ),
        spec(
            "skill_modern_web",
            "web",
            "现代 Web 指南",
            "在写 HTML/CSS/客户端 JS 前检索 217 篇现代 Web 最佳实践；离线向量/BM25 检索与原文读取。",
            "code",
            "modern-web-guidance",
            "modern-web-guidance/SKILL.md",
            280,
        ),
        spec(
            "skill_deep_research",
            "deep-research",
            "深度研究",
            "多角度调研、并行子智能体检索与证据综合；适合宽泛综述和对比调研，简单事实查找不适用。",
            "search",
            "demolab",
            "demolab/deep-research/SKILL.md",
            120,
        ),
        spec(
            "skill_frontend_design",
            "frontend-design",
            "前端视觉设计",
            "按需求打造有明确视觉观点的网站或 Web 应用界面，覆盖布局、配色、字体、图像与动效。",
            "sparkles",
            "demolab",
            "demolab/gemini-frontend-design/SKILL.md",
            160,
        ),
        spec(
            "skill_parallax",
            "parallax",
            "2.5D 视差叙事",
            "创作滚动驱动的 4K 多平面 2.5D 视差叙事网站；生成图像前会检查 GEMINI_API_KEY，缺失时给出配置提示。",
            "layers",
            "demolab",
            "demolab/nano-banana-parallax/SKILL.md",
            160,
        ),
        spec(
            "skill_research_visuals",
            "research-visuals",
            "研究图表与视觉",
            "把已验证的证据转成图表、图解、剖视图、地图或编辑插画；表格保持原生，文字已足够时不硬配图。",
            "chart",
            "demolab",
            "demolab/research-visuals/SKILL.md",
            140,
        ),
        spec(
            "skill_ecc_plan_orchestrate",
            "plan-orchestrate",
            "计划编排",
            "读取计划文档，拆解步骤并分类，为每一步给出可直接执行的下一步指令；只生成建议，不擅自执行。",
            "list",
            "ecc",
            "ecc/plan-orchestrate/SKILL.md",
            120,
        ),
        spec(
            "skill_ecc_plan_canvas",
            "plan-canvas",
            "计划画布",
            "在本地浏览器画布中展示计划与 HTML 产物，允许就元素批注、讨论、批准或请求修改；只读审查后应用改动。",
            "layout",
            "ecc",
            "ecc/plan-canvas/SKILL.md",
            150,
        ),
        spec(
            "skill_ecc_council",
            "council",
            "四角色评议",
            "面对含糊决策、取舍或多条可行路线时，召集四个独立视角给出结构化分歧，再形成结论。",
            "users",
            "ecc",
            "ecc/council/SKILL.md",
            120,
        ),
        spec(
            "skill_ecc_santa",
            "santa-method",
            "双盲对抗审查",
            "两名独立审查者用同一评分表验证，双通过才放行；带修复重审循环与人工升级上限，最多 3 轮。",
            "shield",
            "ecc",
            "ecc/santa-method/SKILL.md",
            130,
        ),
        spec(
            "skill_ecc_click_path",
            "click-path-audit",
            "点击路径审计",
            "把每个用户按钮/触点沿完整状态流追踪，找出单函数正常但组合后状态错误、操作相互抵消的缺陷。",
            "cursor",
            "ecc",
            "ecc/click-path-audit/SKILL.md",
            150,
        ),
        spec(
            "skill_ecc_skill_comply",
            "skill-comply",
            "技能遵循度评估",
            "用三档提示强度生成场景，检查智能体是否真的遵循技能、规则与定义，并输出带工具时间线的遵循率报告。",
            "check",
            "ecc",
            "ecc/skill-comply/SKILL.md",
            150,
        ),
        spec(
            "skill_ecc_tdd",
            "tdd",
            "测试驱动开发",
            "先写失败测试并确认失败，再做最小实现转绿，最后重构并补齐单测/集成/E2E；适合新功能和修 bug。",
            "flask",
            "ecc",
            "ecc/tdd-workflow/SKILL.md",
            130,
        ),
        spec(
            "skill_ecc_compact",
            "compact",
            "策略性压缩上下文",
            "在任务阶段切换等逻辑断点建议手动压缩上下文，避免在关键推理中途被自动压缩打断。",
            "minimize",
            "ecc",
            "ecc/strategic-compact/SKILL.md",
            110,
        ),
    ]
}

#[allow(clippy::too_many_arguments)]
fn spec(
    id: &str,
    command: &str,
    name: &str,
    description: &str,
    icon: &str,
    pack: &str,
    path: &str,
    _lines: usize,
) -> Json {
    Json::obj(vec![
        ("id", Json::Str(id.to_string())),
        ("command", Json::Str(command.to_string())),
        ("name", Json::Str(name.to_string())),
        ("description", Json::Str(description.to_string())),
        ("icon", Json::Str(icon.to_string())),
        ("pack", Json::Str(pack.to_string())),
        ("path", Json::Str(path.to_string())),
        ("source", Json::Str("bundled".to_string())),
        ("builtin", Json::Bool(true)),
        ("enabled", Json::Bool(true)),
        ("offline", Json::Bool(true)),
        (
            "prompt",
            Json::Str(format!(
                "使用内置技能「{}」。先调用 skill_read 读取 {} 的完整内容，并严格按其中流程执行；需要引用规范或指南时再用 skill_search 检索原文。",
                name, path
            )),
        ),
    ])
}