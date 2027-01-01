import { icon } from './icons.js';
import { highlightCode, normalizeCodeLang } from './syntax.js';

const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ESC_MAP[c]);
}

export function escapeAttr(value) {
  return escapeHtml(value).replace(/`/g, '&#96;');
}

function safeHref(url) {
  const u = String(url || '').trim();
  return /^https?:\/\//i.test(u) ? u : '';
}

function anchorHtml(url, label) {
  const href = safeHref(url);
  if (!href) return escapeHtml(label || url);
  return `<a class="md-link" href="${escapeAttr(href)}" data-external-link="1" rel="noopener noreferrer">${escapeHtml(label || href)}</a>`;
}

function imageHtml(url, alt) {
  const src = safeHref(url);
  const label = String(alt || '').trim();
  if (!src) return escapeHtml(label || url);
  const altAttr = escapeAttr(label || '图片');
  return `<span class="md-image-wrap"><img class="md-image" src="${escapeAttr(src)}" alt="${altAttr}" loading="lazy" decoding="async" referrerpolicy="no-referrer">${label ? `<span class="md-image-cap">${escapeHtml(label)}</span>` : ''}</span>`;
}

function renderInlineText(raw) {
  const tokens = [];
  const token = (html) => {
    const key = `\u0001T${tokens.length}\u0001`;
    tokens.push(html);
    return key;
  };
  let text = String(raw ?? '');
  // Markdown images before links: ![alt](https://...)
  text = text.replace(/!\[([^\]\n]*)\]\((https?:\/\/[^\s)]+)(?:\s+"[^"\n]*")?\)/g, (_, alt, url) => token(imageHtml(url, alt)));
  // markdown links [label](https://...)
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)(?:\s+"[^"\n]*")?\)/g, (_, label, url) => token(anchorHtml(url, label)));
  // bare urls
  text = text.replace(/(^|[\s(（【])(https?:\/\/[^\s<>"'）】]+)/g, (m, pre, url) => {
    let clean = url;
    let tail = '';
    while (/[.,;:!?。，；：！？、]$/.test(clean)) {
      tail = clean.slice(-1) + tail;
      clean = clean.slice(0, -1);
    }
    while (clean.endsWith(')') && (clean.match(/\(/g) || []).length < (clean.match(/\)/g) || []).length) {
      tail = ')' + tail;
      clean = clean.slice(0, -1);
    }
    return pre + token(anchorHtml(clean, clean)) + tail;
  });
  let out = escapeHtml(text);
  // emphasis (operates on escaped text; tokens remain intact)
  out = out.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/__([^_\n]+?)__/g, '<strong>$1</strong>');
  out = out.replace(/~~([^~\n]+?)~~/g, '<del>$1</del>');
  out = out.replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>');
  out = out.replace(/(^|[\s(（])\_([^_\n]+?)\_(?=[\s).,，。；;!?！？]|$)/g, '$1<em>$2</em>');
  out = out.replace(/\u0001T(\d+)\u0001/g, (_, idx) => tokens[Number(idx)] || '');
  return out;
}

export function renderInline(raw) {
  const text = String(raw ?? '');
  let out = '';
  let buf = '';
  let i = 0;
  const flush = () => {
    if (buf) {
      out += renderInlineText(buf);
      buf = '';
    }
  };
  while (i < text.length) {
    if (text[i] !== '`') {
      buf += text[i];
      i++;
      continue;
    }
    let run = 1;
    while (text[i + run] === '`') run++;
    const marker = '`'.repeat(run);
    let close = text.indexOf(marker, i + run);
    // A closing run must match exactly (not part of a longer backtick run).
    while (close >= 0 && (text[close + run] === '`' || text[close - 1] === '`')) {
      close = text.indexOf(marker, close + run);
    }
    if (close < 0) {
      buf += marker;
      i += run;
      continue;
    }
    flush();
    let code = text.slice(i + run, close).replace(/\n/g, ' ');
    if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim()) code = code.slice(1, -1);
    out += `<code class="md-code-inline">${escapeHtml(code)}</code>`;
    i = close + run;
  }
  flush();
  return out;
}

function parseFenceInfo(info) {
  const raw = String(info || '').trim();
  let lang = '';
  let title = '';
  if (!raw) return { lang: 'text', title: '' };
  // Support ```js title="app.js" / filename="app.js" / file=app.js
  const titleMatch = raw.match(/(?:^|\s)(?:title|filename|file)=(?:"([^"]+)"|'([^']+)'|(\S+))/i);
  if (titleMatch) title = titleMatch[1] || titleMatch[2] || titleMatch[3] || '';
  const withoutTitle = raw.replace(/(?:^|\s)(?:title|filename|file)=(?:"[^"]+"|'[^']+'|\S+)/gi, '').trim();
  const first = withoutTitle.split(/\s+/)[0] || '';
  lang = normalizeCodeLang(first.replace(/^\{\.?|\}$/g, ''));
  return { lang: lang || 'text', title: title.trim().slice(0, 120) };
}

function renderCodeBlock(code, lang, title = '') {
  const language = normalizeCodeLang(lang || 'text');
  const highlighted = language === 'text' ? escapeHtml(code) : highlightCode(code, language);
  const titleHtml = title ? `<span class="md-code-title">${escapeHtml(title)}</span>` : '';
  return `<div class="md-code"><div class="md-code-head"><span class="md-code-lang">${escapeHtml(language)}</span>${titleHtml}<span class="md-code-spacer"></span><button type="button" class="md-copy-btn" data-action="copy-code" title="复制代码">${icon('copy', 13)}<span>复制</span></button></div><pre class="md-pre"><code class="language-${escapeAttr(language)}">${highlighted}</code></pre></div>`;
}

function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

const RE_FENCE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const RE_HEADING = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const RE_HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const RE_QUOTE = /^\s{0,3}>\s?/;
const RE_LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const RE_CALLOUT = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i;

function isTableSep(line) {
  if (!line || !line.includes('|')) return false;
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

const CALLOUTS = {
  NOTE: { cls: 'note', title: '说明', icon: 'info' },
  TIP: { cls: 'tip', title: '提示', icon: 'sparkles' },
  IMPORTANT: { cls: 'important', title: '重要', icon: 'sparkles' },
  WARNING: { cls: 'warning', title: '注意', icon: 'alert' },
  CAUTION: { cls: 'caution', title: '警告', icon: 'alert' },
};

function matchListItem(line) {
  const m = String(line || '').match(RE_LIST);
  if (!m) return null;
  const marker = m[2];
  const ordered = /\d/.test(marker);
  const text = m[3];
  const taskMatch = text.match(/^\[([ xX])\]\s+(.*)$/);
  return {
    indent: m[1].replace(/\t/g, '    ').length,
    marker,
    ordered,
    text: taskMatch ? taskMatch[2] : text,
    task: taskMatch ? taskMatch[1].toLowerCase() === 'x' : null,
  };
}

function isBlockStart(line, nextLine) {
  if (!line.trim()) return true;
  if (RE_FENCE.test(line) || RE_HEADING.test(line) || RE_HR.test(line) || RE_QUOTE.test(line) || RE_LIST.test(line)) return true;
  if (line.includes('|') && nextLine !== undefined && isTableSep(nextLine)) return true;
  return false;
}

function renderListBlock(lines, start) {
  const first = matchListItem(lines[start]);
  if (!first) return { html: '', next: start };
  const baseIndent = first.indent;
  const ordered = first.ordered;
  const startNumber = ordered ? parseInt(first.marker, 10) || 1 : 1;
  const items = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      // Loose lists: allow a single blank line between items of the same list.
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      const nextItem = j < lines.length ? matchListItem(lines[j]) : null;
      if (nextItem && nextItem.indent === baseIndent && nextItem.ordered === ordered) {
        i = j;
        continue;
      }
      break;
    }
    const m = matchListItem(line);
    if (m && m.indent === baseIndent && m.ordered === ordered) {
      items.push({ text: m.text, task: m.task, children: [] });
      i++;
      continue;
    }
    if (m && m.indent > baseIndent && items.length) {
      const sub = renderListBlock(lines, i);
      if (sub.next > i) {
        items[items.length - 1].children.push(sub.html);
        i = sub.next;
        continue;
      }
    }
    const indent = line.match(/^\s*/)[0].replace(/\t/g, '    ').length;
    if (indent > baseIndent && items.length) {
      items[items.length - 1].text += '\n' + line.trim();
      i++;
      continue;
    }
    break;
  }
  const tag = ordered ? 'ol' : 'ul';
  const startAttr = ordered && startNumber !== 1 ? ` start="${startNumber}"` : '';
  const itemsHtml = items
    .map((it) => {
      const body = it.text.split('\n').map(renderInline).join('<br>');
      const taskHtml =
        it.task === null
          ? body
          : `<input type="checkbox" class="md-task-check" disabled${it.task ? ' checked' : ''} aria-label="${it.task ? '已完成' : '未完成'}"><span class="md-task-text">${body}</span>`;
      return `<li${it.task === null ? '' : ' class="md-task-item"'}>${taskHtml}${it.children.join('')}</li>`;
    })
    .join('');
  return { html: `<${tag} class="md-list"${startAttr}>${itemsHtml}</${tag}>`, next: i };
}

function renderTable(lines, start) {
  const head = splitTableRow(lines[start]);
  const aligns = splitTableRow(lines[start + 1]).map((c) => {
    const l = c.startsWith(':');
    const r = c.endsWith(':');
    if (l && r) return 'center';
    if (r) return 'right';
    if (l) return 'left';
    return '';
  });
  let i = start + 2;
  const rows = [];
  while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !RE_FENCE.test(lines[i]) && !RE_HEADING.test(lines[i]) && !RE_QUOTE.test(lines[i]) && !RE_LIST.test(lines[i])) {
    rows.push(splitTableRow(lines[i]));
    i++;
  }
  const th = head
    .map((c, idx) => `<th${aligns[idx] ? ` style="text-align:${aligns[idx]}"` : ''}>${renderInline(c)}</th>`)
    .join('');
  const tb = rows
    .map((r) => `<tr>${head.map((_, idx) => `<td${aligns[idx] ? ` style="text-align:${aligns[idx]}"` : ''}>${renderInline(r[idx] || '')}</td>`).join('')}</tr>`)
    .join('');
  return {
    html: `<div class="md-table-wrap" tabindex="0" role="region" aria-label="可横向滚动的表格"><table class="md-table"><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table></div>`,
    next: i,
  };
}

function renderBlockquote(lines, start) {
  const buf = [];
  let i = start;
  while (i < lines.length && RE_QUOTE.test(lines[i])) {
    buf.push(lines[i].replace(RE_QUOTE, ''));
    i++;
  }
  const calloutMatch = buf.length ? buf[0].trim().match(RE_CALLOUT) : null;
  if (calloutMatch) {
    const kind = CALLOUTS[calloutMatch[1].toUpperCase()] || CALLOUTS.NOTE;
    const rest = [calloutMatch[2], ...buf.slice(1)].join('\n').trim();
    const body = rest ? renderMarkdown(rest) : '';
    return {
      html: `<div class="md-callout md-callout-${kind.cls}"><div class="md-callout-head">${icon(kind.icon, 14)}<span>${kind.title}</span></div>${body ? `<div class="md-callout-body">${body}</div>` : ''}</div>`,
      next: i,
    };
  }
  const inner = buf.join('\n').trim();
  return { html: `<blockquote class="md-quote">${inner ? renderMarkdown(inner) : ''}</blockquote>`, next: i };
}

export function renderMarkdown(markdown) {
  const src = String(markdown ?? '').replace(/\r\n?/g, '\n');
  if (!src.trim()) return '';
  const lines = src.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // fenced code block (supports unclosed fence during streaming)
    const fence = line.match(RE_FENCE);
    if (fence) {
      const fenceChar = fence[1][0];
      const fenceLen = fence[1].length;
      const { lang, title } = parseFenceInfo(fence[2]);
      const buf = [];
      i++;
      const closeRe = new RegExp(`^\\s{0,3}${fenceChar === '`' ? '`' : '~'}{${fenceLen},}\\s*$`);
      while (i < lines.length && !closeRe.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      out.push(renderCodeBlock(buf.join('\n'), lang, title));
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const h = line.match(RE_HEADING);
    if (h) {
      const level = h[1].length;
      out.push(`<h${level} class="md-h md-h${level}">${renderInline(h[2])}</h${level}>`);
      i++;
      continue;
    }
    if (RE_HR.test(line)) {
      out.push('<hr class="md-hr">');
      i++;
      continue;
    }
    if (RE_QUOTE.test(line)) {
      const res = renderBlockquote(lines, i);
      out.push(res.html);
      i = res.next;
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const res = renderTable(lines, i);
      out.push(res.html);
      i = res.next;
      continue;
    }
    if (matchListItem(line)) {
      const res = renderListBlock(lines, i);
      if (res.next > i) {
        out.push(res.html);
        i = res.next;
        continue;
      }
    }
    // paragraph
    const buf = [line];
    i++;
    while (i < lines.length && !isBlockStart(lines[i], lines[i + 1])) {
      buf.push(lines[i]);
      i++;
    }
    out.push(`<p class="md-p">${buf.map(renderInline).join('<br>')}</p>`);
  }
  return out.join('\n');
}

export function stripMarkdown(md) {
  return String(md ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1')
    .replace(/^\[[ xX]\]\s+/gm, '')
    .replace(/[#>*_~|-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}