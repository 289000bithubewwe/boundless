//! Deterministic, zero-dependency UI quality tools:
//! - `ui_contrast_check`   WCAG 2.x contrast ratio + AA/AAA decisions
//! - `ui_color_tokens_lint` CSS custom property inventory + raw color / duplicate checks
//! - `ui_a11y_lint`        static accessibility lint for HTML / JSX / CSS snippets
//!
//! These tools are read-only and deterministic: they never call a model and
//! never edit files. Agents use them as evidence for design review gates.

use crate::json::Json;
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

fn bad(message: &str) -> Json {
    Json::obj(vec![
        ("ok", Json::Bool(false)),
        ("code", Json::Str("BAD_INPUT".to_string())),
        ("error", Json::Str(message.to_string())),
    ])
}

#[derive(Clone, Copy, Debug)]
struct Rgba {
    r: f64,
    g: f64,
    b: f64,
    a: f64,
}

fn named_color(name: &str) -> Option<(f64, f64, f64, f64)> {
    let n = name.trim().to_ascii_lowercase();
    Some(match n.as_str() {
        "white" => (255.0, 255.0, 255.0, 1.0),
        "black" => (0.0, 0.0, 0.0, 1.0),
        "red" => (255.0, 0.0, 0.0, 1.0),
        "green" => (0.0, 128.0, 0.0, 1.0),
        "blue" => (0.0, 0.0, 255.0, 1.0),
        "gray" | "grey" => (128.0, 128.0, 128.0, 1.0),
        "orange" => (255.0, 165.0, 0.0, 1.0),
        "purple" => (128.0, 0.0, 128.0, 1.0),
        "yellow" => (255.0, 255.0, 0.0, 1.0),
        "transparent" => (0.0, 0.0, 0.0, 0.0),
        _ => return None,
    })
}

fn parse_color(raw: &str) -> Option<Rgba> {
    let s = raw.trim().to_ascii_lowercase();
    if s.is_empty() {
        return None;
    }
    if let Some((r, g, b, a)) = named_color(&s) {
        return Some(Rgba { r, g, b, a });
    }
    if let Some(hex) = s.strip_prefix('#') {
        let chars: Vec<char> = hex.chars().collect();
        let h = |i: usize| -> Option<u8> { chars.get(i).and_then(|c| c.to_digit(16)).map(|v| v as u8) };
        return match chars.len() {
            3 => {
                let (r, g, b) = (h(0)?, h(1)?, h(2)?);
                Some(Rgba { r: (r * 17) as f64, g: (g * 17) as f64, b: (b * 17) as f64, a: 1.0 })
            }
            4 => {
                let (r, g, b, a) = (h(0)?, h(1)?, h(2)?, h(3)?);
                Some(Rgba { r: (r * 17) as f64, g: (g * 17) as f64, b: (b * 17) as f64, a: (a * 17) as f64 / 255.0 })
            }
            6 => {
                let rgb = u32::from_str_radix(hex, 16).ok()?;
                Some(Rgba { r: ((rgb >> 16) & 255) as f64, g: ((rgb >> 8) & 255) as f64, b: (rgb & 255) as f64, a: 1.0 })
            }
            8 => {
                let v = u32::from_str_radix(hex, 16).ok()?;
                Some(Rgba {
                    r: ((v >> 24) & 255) as f64,
                    g: ((v >> 16) & 255) as f64,
                    b: ((v >> 8) & 255) as f64,
                    a: (v & 255) as f64 / 255.0,
                })
            }
            _ => None,
        };
    }
    if let Some(inner) = s.strip_prefix("rgba(").or_else(|| s.strip_prefix("rgb(")) {
        let body = inner.trim_end_matches(')').trim();
        let parts: Vec<&str> = body.split(|c: char| c == ',' || c == '/' || c.is_whitespace()).filter(|x| !x.is_empty()).collect();
        if parts.len() < 3 {
            return None;
        }
        let comp = |p: &str| -> Option<f64> {
            if let Some(percent) = p.strip_suffix('%') {
                percent.parse::<f64>().ok().map(|v| v * 2.55)
            } else {
                p.parse::<f64>().ok()
            }
        };
        let r = comp(parts[0])?;
        let g = comp(parts[1])?;
        let b = comp(parts[2])?;
        let a = if parts.len() >= 4 {
            if let Some(percent) = parts[3].strip_suffix('%') {
                percent.parse::<f64>().ok()? / 100.0
            } else {
                parts[3].parse::<f64>().ok()?
            }
        } else {
            1.0
        };
        return Some(Rgba { r: r.clamp(0.0, 255.0), g: g.clamp(0.0, 255.0), b: b.clamp(0.0, 255.0), a: a.clamp(0.0, 1.0) });
    }
    None
}

fn composite(fg: Rgba, bg: Rgba) -> (f64, f64, f64) {
    let a = fg.a.clamp(0.0, 1.0);
    (
        fg.r * a + bg.r * (1.0 - a),
        fg.g * a + bg.g * (1.0 - a),
        fg.b * a + bg.b * (1.0 - a),
    )
}

fn channel(c: f64) -> f64 {
    let s = (c / 255.0).clamp(0.0, 1.0);
    if s <= 0.04045 {
        s / 12.92
    } else {
        ((s + 0.055) / 1.055).powf(2.4)
    }
}

fn luminance(rgb: (f64, f64, f64)) -> f64 {
    0.2126 * channel(rgb.0) + 0.7152 * channel(rgb.1) + 0.0722 * channel(rgb.2)
}

fn contrast_ratio(fg: Rgba, bg: Rgba) -> Option<f64> {
    if bg.a < 0.999 {
        return None;
    }
    let c = composite(fg, bg);
    let l1 = luminance(c);
    let l2 = luminance((bg.r, bg.g, bg.b));
    let (hi, lo) = if l1 >= l2 { (l1, l2) } else { (l2, l1) };
    Some((hi + 0.05) / (lo + 0.05))
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn check_one(fg_raw: &str, bg_raw: &str, large: bool, level: &str, name: &str) -> Result<Json, String> {
    let fg = parse_color(fg_raw).ok_or_else(|| format!("无法解析前景色：{}", fg_raw))?;
    let bg = parse_color(bg_raw).ok_or_else(|| format!("无法解析背景色：{}", bg_raw))?;
    let ratio = contrast_ratio(fg, bg).ok_or_else(|| "背景色必须是不透明颜色（alpha = 1）".to_string())?;
    let r = round2(ratio);
    let aa = if large { 3.0 } else { 4.5 };
    let aaa = if large { 4.5 } else { 7.0 };
    let want = if level.eq_ignore_ascii_case("AAA") { aaa } else { aa };
    let pass = ratio >= want;
    let grade = if ratio >= aaa {
        "AAA"
    } else if ratio >= aa {
        "AA"
    } else if ratio >= 3.0 {
        "AA-large-only"
    } else {
        "fail"
    };
    Ok(Json::obj(vec![
        ("name", Json::Str(name.to_string())),
        ("foreground", Json::Str(fg_raw.trim().to_string())),
        ("background", Json::Str(bg_raw.trim().to_string())),
        ("ratio", Json::Num(r)),
        ("required", Json::Num(if level.eq_ignore_ascii_case("AAA") { aaa } else { aa })),
        ("aa", Json::Bool(ratio >= aa)),
        ("aaa", Json::Bool(ratio >= aaa)),
        ("pass", Json::Bool(pass)),
        ("grade", Json::Str(grade.to_string())),
        ("level", Json::Str(if level.eq_ignore_ascii_case("AAA") { "AAA" } else { "AA" }.to_string())),
    ]))
}

/// Native tool / HTTP entry for `ui_contrast_check`.
pub fn contrast_check(args: &Json) -> Json {
    let large = args.bool_field("large");
    let level = {
        let l = args.str_field("level");
        if l.trim().is_empty() { "AA".to_string() } else { l.trim().to_ascii_uppercase() }
    };
    let mut pairs: Vec<Json> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    if let Some(Json::Arr(list)) = args.get("pairs") {
        for (idx, p) in list.iter().enumerate() {
            let fg = p.str_field("foreground");
            let bg = p.str_field("background");
            if fg.trim().is_empty() || bg.trim().is_empty() {
                errors.push(format!("pairs[{}] 缺少 foreground 或 background", idx));
                continue;
            }
            let is_large = p.bool_field("large") || (p.get("large").is_none() && large);
            let name = {
                let n = p.str_field("name");
                if n.trim().is_empty() { format!("pair-{}", idx + 1) } else { n }
            };
            match check_one(&fg, &bg, is_large, &level, &name) {
                Ok(v) => pairs.push(v),
                Err(e) => errors.push(format!("pairs[{}]: {}", idx, e)),
            }
        }
    } else {
        let fg = args.str_field("foreground");
        let bg = args.str_field("background");
        if fg.trim().is_empty() || bg.trim().is_empty() {
            return bad("ui_contrast_check 需要 foreground/background，或 pairs 数组");
        }
        let name = {
            let n = args.str_field("name");
            if n.trim().is_empty() { "pair".to_string() } else { n }
        };
        match check_one(&fg, &bg, large, &level, &name) {
            Ok(v) => pairs.push(v),
            Err(e) => return bad(&e),
        }
    }
    if pairs.is_empty() {
        return bad(&format!("没有可检查的颜色对：{}", errors.join("；")));
    }
    let failed: Vec<&Json> = pairs.iter().filter(|p| !p.bool_field("pass")).collect();
    let mut lines = vec![format!(
        "WCAG 对比度检查（level={}，共 {} 对，{} 对未通过）：",
        level,
        pairs.len(),
        failed.len()
    )];
    for p in &pairs {
        lines.push(format!(
            "- {}：{} on {} → {}:1（{}，{}）{}",
            p.str_field("name"),
            p.str_field("foreground"),
            p.str_field("background"),
            p.str_field("ratio"),
            p.str_field("grade"),
            if p.bool_field("pass") { "通过" } else { "未通过" },
            if p.bool_field("pass") { String::new() } else { format!(" · 需要 ≥ {}", p.int_field("required", 4)) }
        ));
    }
    if !errors.is_empty() {
        lines.push(format!("输入问题：{}", errors.join("；")));
    }
    Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("level", Json::Str(level)),
        ("count", Json::Num(pairs.len() as f64)),
        ("failed", Json::Num(failed.len() as f64)),
        ("allPass", Json::Bool(failed.is_empty())),
        ("pairs", Json::Arr(pairs)),
        ("text", Json::Str(lines.join("\n"))),
    ])
}

fn read_text_arg(args: &Json, max_bytes: u64) -> Result<(String, String), String> {
    let content = args.str_field("content");
    if !content.is_empty() {
        return Ok((content, "inline".to_string()));
    }
    let path = args.str_field("path");
    if path.trim().is_empty() {
        return Err("需要 content（文本）或 path（文件路径）".to_string());
    }
    let p = Path::new(path.trim());
    let meta = fs::metadata(p).map_err(|e| format!("无法读取文件 {}：{}", path, e))?;
    if !meta.is_file() {
        return Err(format!("不是普通文件：{}", path));
    }
    if meta.len() > max_bytes {
        return Err(format!("文件过大（{} 字节，上限 {} 字节）", meta.len(), max_bytes));
    }
    let text = fs::read_to_string(p).map_err(|e| format!("无法按 UTF-8 读取 {}：{}", path, e))?;
    Ok((text, path.trim().to_string()))
}

/// `ui_color_tokens_lint` — inventory CSS custom properties and flag raw colors.
pub fn color_tokens_lint(args: &Json) -> Json {
    let (text, source) = match read_text_arg(args, 1_500_000) {
        Ok(v) => v,
        Err(e) => return bad(&e),
    };
    let mut tokens: Vec<(String, String, usize)> = Vec::new();
    let mut issues: Vec<Json> = Vec::new();
    let mut seen: BTreeMap<String, usize> = BTreeMap::new();
    let mut raw_color_lines: Vec<(usize, String)> = Vec::new();
    let mut token_lines: BTreeMap<usize, bool> = BTreeMap::new();
    // Scan every `--name: value` declaration in the whole stylesheet (several may share a line).
    let mut cursor = 0usize;
    while let Some(rel) = text[cursor..].find("--") {
        let start = cursor + rel;
        cursor = start + 2;
        let line_no = line_of(&text, start);
        let line_start = text[..start].rfind('\n').map(|i| i + 1).unwrap_or(0);
        let line_prefix = text[line_start..start].trim_start();
        if line_prefix.starts_with("/*") || line_prefix.starts_with('*') || line_prefix.starts_with("//") {
            continue;
        }
        let rest = &text[start + 2..];
        let Some(colon) = rest.find(':') else { continue };
        let between = &rest[..colon];
        if between.contains('\n') || between.contains('{') || between.contains('}') || between.contains(';') {
            continue;
        }
        let name = between.trim();
        if name.is_empty()
            || name.len() > 80
            || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            continue;
        }
        let after = &rest[colon + 1..];
        let end_rel = after
            .find(|c| c == ';' || c == '}' || c == '\n')
            .unwrap_or(after.len());
        let value = after[..end_rel]
            .trim()
            .trim_end_matches("!important")
            .trim()
            .to_string();
        if value.is_empty() || value.starts_with(':') {
            continue;
        }
        token_lines.insert(line_no, true);
        if let Some(prev) = seen.get(name).copied() {
            issues.push(Json::obj(vec![
                ("severity", Json::Str("warning".to_string())),
                ("rule", Json::Str("token-duplicate".to_string())),
                ("line", Json::Num(line_no as f64)),
                ("message", Json::Str(format!("自定义属性 --{} 重复定义（首次出现在第 {} 行）", name, prev))),
            ]));
        } else {
            seen.insert(name.to_string(), line_no);
            tokens.push((name.to_string(), value, line_no));
        }
    }
    for (idx, line) in text.lines().enumerate() {
        let line_no = idx + 1;
        let trimmed = line.trim();
        if trimmed.starts_with("/*") || trimmed.starts_with('*') || trimmed.starts_with("//") {
            continue;
        }
        if !token_lines.contains_key(&line_no) {
            let low = line.to_ascii_lowercase();
            if low.contains("#") || low.contains("rgb(") || low.contains("hsl(") || low.contains("oklch(") {
                raw_color_lines.push((line_no, trimmed.chars().take(140).collect::<String>()));
            }
        }
    }
    if !raw_color_lines.is_empty() {
        let sample = raw_color_lines
            .iter()
            .take(5)
            .map(|(n, l)| format!("L{}: {}", n, l))
            .collect::<Vec<_>>()
            .join(" | ");
        issues.push(Json::obj(vec![
            ("severity", Json::Str("warning".to_string())),
            ("rule", Json::Str("raw-color-outside-tokens".to_string())),
            ("line", Json::Num(raw_color_lines[0].0 as f64)),
            ("message", Json::Str(format!("发现 {} 处未走自定义属性的原始颜色（{}）", raw_color_lines.len(), sample))),
        ]));
    }
    let token_value = |wanted: &[&str]| -> Option<(String, String)> {
        for (name, value, _) in &tokens {
            let low = name.to_ascii_lowercase();
            if wanted.iter().any(|w| low == *w || low.ends_with(&format!("-{}", w))) {
                if parse_color(value).is_some() {
                    return Some((name.clone(), value.clone()));
                }
            }
        }
        None
    };
    let bg = token_value(&["bg", "background", "surface", "canvas"]);
    let fg = token_value(&["fg", "foreground", "text", "ink"]);
    let mut pair: Option<Json> = None;
    if let (Some((bg_name, bg_val)), Some((fg_name, fg_val))) = (bg.clone(), fg.clone()) {
        let res = check_one(&fg_val, &bg_val, false, "AA", &format!("--{} on --{}", fg_name, bg_name));
        if let Ok(v) = res {
            let passed = v.bool_field("pass");
            let ratio = match v.get("ratio") {
                Some(Json::Num(n)) => *n,
                _ => 0.0,
            };
            pair = Some(Json::obj(vec![
                ("foreground", Json::Str(fg_name)),
                ("background", Json::Str(bg_name)),
                ("ratio", Json::Num(ratio)),
                ("pass", Json::Bool(passed)),
                ("grade", Json::Str(v.str_field("grade"))),
            ]));
            if !passed {
                issues.push(Json::obj(vec![
                    ("severity", Json::Str("warning".to_string())),
                    ("rule", Json::Str("token-contrast-aa".to_string())),
                    ("line", Json::Num(0.0)),
                    ("message", Json::Str(format!("文本/背景 token 组合未达 AA：{}", v.str_field("text")))),
                ]));
            }
        }
    }
    let errors = issues.iter().filter(|i| i.str_field("severity") == "error").count();
    let warnings = issues.len().saturating_sub(errors);
    let mut lines = vec![format!(
        "颜色 Token 检查（{}）：{} 个自定义属性，{} 处原始颜色，{} 个错误，{} 条提醒",
        source,
        tokens.len(),
        raw_color_lines.len(),
        errors,
        warnings
    )];
    for (name, value, line) in tokens.iter().take(40) {
        lines.push(format!("- --{}: {}（L{}）", name, value, line));
    }
    if tokens.len() > 40 {
        lines.push(format!("- … 其余 {} 个 token 已省略", tokens.len() - 40));
    }
    for i in &issues {
        lines.push(format!("- [{}] L{} {}：{}", i.str_field("severity"), i.int_field("line", 0), i.str_field("rule"), i.str_field("message")));
    }
    if let Some(p) = &pair {
        lines.push(format!("- 主题对比：{} on {} = {}:1（{}，{}）", p.str_field("foreground"), p.str_field("background"), p.str_field("ratio"), p.str_field("grade"), if p.bool_field("pass") { "通过" } else { "未通过" }));
    }
    Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("source", Json::Str(source)),
        ("tokenCount", Json::Num(tokens.len() as f64)),
        ("rawColorCount", Json::Num(raw_color_lines.len() as f64)),
        ("errorCount", Json::Num(errors as f64)),
        ("warningCount", Json::Num(warnings as f64)),
        ("pass", Json::Bool(errors == 0)),
        (
            "tokens",
            Json::Arr(
                tokens
                    .iter()
                    .map(|(n, v, l)| Json::obj(vec![("name", Json::Str(n.clone())), ("value", Json::Str(v.clone())), ("line", Json::Num(*l as f64))]))
                    .collect(),
            ),
        ),
        ("themePair", pair.unwrap_or(Json::Null)),
        ("issues", Json::Arr(issues)),
        ("text", Json::Str(lines.join("\n"))),
    ])
}

fn line_of(text: &str, byte_pos: usize) -> usize {
    1 + text[..byte_pos.min(text.len())].bytes().filter(|b| *b == b'\n').count()
}

fn lint_issue(severity: &str, rule: &str, line: usize, message: String) -> Json {
    Json::obj(vec![
        ("severity", Json::Str(severity.to_string())),
        ("rule", Json::Str(rule.to_string())),
        ("line", Json::Num(line as f64)),
        ("message", Json::Str(message)),
    ])
}

/// `ui_a11y_lint` — static checks for common accessibility regressions.
pub fn a11y_lint(args: &Json) -> Json {
    let (text, source) = match read_text_arg(args, 1_500_000) {
        Ok(v) => v,
        Err(e) => return bad(&e),
    };
    let low = text.to_lowercase();
    let mut issues: Vec<Json> = Vec::new();
    // <img> alt
    let mut pos = 0usize;
    while let Some(rel) = low[pos..].find("<img") {
        let start = pos + rel;
        let end = low[start..].find('>').map(|x| start + x).unwrap_or(low.len().min(start + 400));
        let tag = &low[start..end];
        if !tag.contains("alt=") && !tag.contains("alt =") && !tag.contains("aria-hidden=\"true\"") && !tag.contains("aria-hidden='true'") {
            issues.push(lint_issue("error", "img-alt", line_of(&text, start), "图片缺少 alt 属性（装饰图可加 alt=\"\" 或 aria-hidden=\"true\"）".to_string()));
        }
        pos = end.max(start + 4);
    }
    // <html lang>
    let mut pos = 0usize;
    while let Some(rel) = low[pos..].find("<html") {
        let start = pos + rel;
        let end = low[start..].find('>').map(|x| start + x).unwrap_or(low.len().min(start + 300));
        let tag = &low[start..end];
        if !tag.contains("lang=") && !tag.contains("lang =") {
            issues.push(lint_issue("warning", "html-lang", line_of(&text, start), "HTML 根元素缺少 lang 属性".to_string()));
        }
        pos = end.max(start + 5);
    }
    // inputs
    let mut pos = 0usize;
    while let Some(rel) = low[pos..].find("<input") {
        let start = pos + rel;
        let end = low[start..].find('>').map(|x| start + x).unwrap_or(low.len().min(start + 400));
        let tag = &low[start..end];
        let hidden = tag.contains("type=\"hidden\"") || tag.contains("type='hidden'");
        let labelled = tag.contains("aria-label") || tag.contains("aria-labelledby") || tag.contains("id=") || tag.contains("title=");
        if !hidden && !labelled {
            issues.push(lint_issue("warning", "input-label", line_of(&text, start), "输入框没有 aria-label / aria-labelledby / id / title，可能缺少可访问名称".to_string()));
        }
        pos = end.max(start + 6);
    }
    // buttons: flag empty or icon-only buttons without accessible name
    let mut pos = 0usize;
    while let Some(rel) = low[pos..].find("<button") {
        let start = pos + rel;
        let tag_end = low[start..].find('>').map(|x| start + x).unwrap_or(low.len().min(start + 300));
        let tag = &low[start..tag_end];
        let close = low[tag_end..].find("</button>").map(|x| tag_end + x).unwrap_or(low.len().min(tag_end + 240));
        let inner = low[tag_end.saturating_add(1)..close.max(tag_end + 1)].trim();
        let has_label = tag.contains("aria-label") || tag.contains("aria-labelledby") || tag.contains("title=");
        let text_inside: String = inner
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect();
        let plain_text = !text_inside.is_empty() && !text_inside.starts_with('<') && text_inside != "&nbsp;";
        if !has_label && !plain_text {
            issues.push(lint_issue("warning", "button-name", line_of(&text, start), "按钮没有可访问名称（空按钮或仅图标，请加 aria-label）".to_string()));
        }
        pos = tag_end.max(start + 7);
    }
    // positive tabindex
    let mut pos = 0usize;
    while let Some(rel) = low[pos..].find("tabindex=") {
        let start = pos + rel;
        let rest = &low[start + 9..];
        let rest = rest.trim_start_matches(['"', '\'']);
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if let Ok(v) = digits.parse::<i64>() {
            if v > 0 {
                issues.push(lint_issue("warning", "tabindex-positive", line_of(&text, start), format!("tabindex=\"{}\" 为正数，会打乱键盘焦点顺序", v)));
            }
        }
        pos = start + 9;
    }
    // viewport zoom restrictions
    if low.contains("user-scalable=no") || low.contains("user-scalable=0") || low.contains("maximum-scale=1") {
        let at = low.find("user-scalable").or_else(|| low.find("maximum-scale")).unwrap_or(0);
        issues.push(lint_issue("warning", "viewport-zoom", line_of(&text, at), "禁止或限制页面缩放会影响低视力用户".to_string()));
    }
    // target=_blank without rel noopener
    let mut pos = 0usize;
    while let Some(rel) = low[pos..].find("<a") {
        let start = pos + rel;
        if low[start..].starts_with("<abbr") || low[start..].starts_with("<area") || low[start..].starts_with("<article") || low[start..].starts_with("<aside") {
            pos = start + 2;
            continue;
        }
        let end = low[start..].find('>').map(|x| start + x).unwrap_or(low.len().min(start + 400));
        let tag = &low[start..end];
        if tag.contains("target=\"_blank\"") || tag.contains("target='_blank'") {
            if !tag.contains("rel=") || !(tag.contains("noopener") || tag.contains("noreferrer")) {
                issues.push(lint_issue("warning", "target-blank-rel", line_of(&text, start), "target=\"_blank\" 链接缺少 rel=\"noopener\" 或 noreferrer".to_string()));
            }
        }
        pos = end.max(start + 2);
    }
    // outline removed without focus-visible/focus replacement
    let compact: String = low.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.contains("outline:none") || compact.contains("outline:0") {
        if !compact.contains("focus-visible") && !compact.contains(":focus") {
            let at = low.find("outline").unwrap_or(0);
            issues.push(lint_issue("warning", "focus-outline", line_of(&text, at), "移除了 outline 却没有提供 :focus-visible / :focus 替代焦点样式".to_string()));
        }
    }
    // click handler on non-interactive div/span
    for tag in ["<div", "<span"] {
        let mut pos = 0usize;
        while let Some(rel) = low[pos..].find(tag) {
            let start = pos + rel;
            let end = low[start..].find('>').map(|x| start + x).unwrap_or(low.len().min(start + 400));
            let seg = &low[start..end];
            if (seg.contains("onclick") || seg.contains("onpointerdown")) && !seg.contains("role=") && !seg.contains("tabindex=") {
                issues.push(lint_issue("warning", "clickable-noninteractive", line_of(&text, start), format!("{} 绑定了点击事件但没有 role 和 tabindex，键盘用户无法操作", tag)));
            }
            pos = end.max(start + tag.len());
        }
    }
    // image-only modal/dialog without aria-modal (light heuristic)
    let errors = issues.iter().filter(|i| i.str_field("severity") == "error").count();
    let warnings = issues.len().saturating_sub(errors);
    let mut lines = vec![format!(
        "无障碍静态检查（{}）：{} 个错误，{} 条提醒",
        source,
        errors,
        warnings
    )];
    for i in &issues {
        lines.push(format!("- [{}] L{} {}：{}", i.str_field("severity"), i.int_field("line", 0), i.str_field("rule"), i.str_field("message")));
    }
    if issues.is_empty() {
        lines.push("- 未发现常见静态无障碍问题；仍需结合键盘与读屏实测。".to_string());
    }
    Json::obj(vec![
        ("ok", Json::Bool(true)),
        ("source", Json::Str(source)),
        ("errorCount", Json::Num(errors as f64)),
        ("warningCount", Json::Num(warnings as f64)),
        ("pass", Json::Bool(errors == 0)),
        ("issues", Json::Arr(issues)),
        ("text", Json::Str(lines.join("\n"))),
    ])
}