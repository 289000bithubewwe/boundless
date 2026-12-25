import { icon } from './icons.js';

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

function renderInlineText(raw) {
  const tokens = [];
  const token = (html) => {
    const key = `\u0001T${tokens.length}\u0001`;
    tokens.push(html);
    return key;
  };
  let text = String(raw ?? '');
  // markdown links [label](https://...)
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => token(anchorHtml(url, label)));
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

function renderInline(raw) {
  const parts = String(raw ?? '').split(/(`[^`\n]+`)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1 && part.startsWith('`') && part.endsWith('`')) {
        return `<code class="md-code-inline">${escapeHtml(part.slice(1, -1))}</code>`;
      }
      return renderInlineText(part);
    })
    .join('');
}

function renderCodeBlock(code, lang) {
  const language = (lang || 'text').replace(/[^\w+#.-]/g, '').slice(0, 20) || 'text';
  return `<div class="md-code"><div class="md-code-head"><span class="md-code-lang">${escapeHtml(language)}</span><button type="button" class="md-copy-btn" data-action="copy-code">${icon('copy', 13)}<span>复制</span></button></div><pre class="md-pre"><code>${escapeHtml(code)}</code></pre></div>`;
}

function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

const RE_FENCE = /^\s*```/;
const RE_HEADING = /^(#{1,4})\s+(.+?)\s*#*\s*$/;
const RE_HR = /^\s*([-*_])(\s*\1){2,}\s*$/;
const RE_QUOTE = /^\s*>\s?/;
const RE_UL = /^\s*[-*+]\s+/;
const RE_OL = /^\s*\d+[.)]\s+/;
const RE_TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/;

function isBlockStart(line, nextLine) {
  if (!line.trim()) return true;
  if (RE_FENCE.test(line) || RE_HEADING.test(line) || RE_HR.test(line) || RE_QUOTE.test(line) || RE_UL.test(line) || RE_OL.test(line)) return true;
  if (line.includes('|') && nextLine !== undefined && RE_TABLE_SEP.test(nextLine)) return true;
  return false;
}

export function renderMarkdown(markdown) {
  const src = String(markdown ?? '').replace(/\r\n?/g, '\n');
  if (!src.trim()) return '';
  const lines = src.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // fenced code
    if (RE_FENCE.test(line)) {
      const lang = line.trim().replace(/^```/, '').trim().split(/\s+/)[0] || '';
      const buf = [];
      i++;
      while (i < lines.length && !RE_FENCE.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      out.push(renderCodeBlock(buf.join('\n'), lang));
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    // heading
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
    // blockquote (consecutive > lines)
    if (RE_QUOTE.test(line)) {
      const buf = [];
      while (i < lines.length && RE_QUOTE.test(lines[i])) {
        buf.push(lines[i].replace(RE_QUOTE, ''));
        i++;
      }
      out.push(`<blockquote class="md-quote">${buf.map((l) => `<p>${renderInline(l)}</p>`).join('')}</blockquote>`);
      continue;
    }
    // table
    if (line.includes('|') && i + 1 < lines.length && RE_TABLE_SEP.test(lines[i + 1])) {
      const head = splitTableRow(line);
      const aligns = splitTableRow(lines[i + 1]).map((c) => {
        const l = c.startsWith(':');
        const r = c.endsWith(':');
        if (l && r) return 'center';
        if (r) return 'right';
        if (l) return 'left';
        return '';
      });
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !isBlockStart(lines[i], lines[i + 1])) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      const th = head.map((c, idx) => `<th${aligns[idx] ? ` style="text-align:${aligns[idx]}"` : ''}>${renderInline(c)}</th>`).join('');
      const tb = rows
        .map((r) => `<tr>${head.map((_, idx) => `<td${aligns[idx] ? ` style="text-align:${aligns[idx]}"` : ''}>${renderInline(r[idx] || '')}</td>`).join('')}</tr>`)
        .join('');
      out.push(`<div class="md-table-wrap"><table class="md-table"><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table></div>`);
      continue;
    }
    // list
    if (RE_UL.test(line) || RE_OL.test(line)) {
      const ordered = RE_OL.test(line);
      const re = ordered ? RE_OL : RE_UL;
      const items = [];
      while (i < lines.length && re.test(lines[i])) {
        items.push(lines[i].replace(re, ''));
        i++;
        // continuation lines indented
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !re.test(lines[i])) {
          items[items.length - 1] += '\n' + lines[i].trim();
          i++;
        }
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag} class="md-list">${items.map((it) => `<li>${it.split('\n').map(renderInline).join('<br>')}</li>`).join('')}</${tag}>`);
      continue;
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
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1')
    .replace(/[#>*_~|-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}