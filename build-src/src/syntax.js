// Lightweight, dependency-free syntax highlighter used by the chat Markdown renderer.
// It is intentionally conservative: unknown languages fall back to escaped plain text,
// and every emitted segment is HTML-escaped so code can never inject markup.

const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ESC_MAP[c]);

const KW = {
  js: 'as async await break case catch class const continue debugger default delete do else export extends finally for from function get if implements import in instanceof interface let new null of private protected public readonly return set static super switch this throw true false try type typeof undefined var void while with yield enum namespace declare abstract keyof infer satisfies',
  json: 'true false null',
  py: 'and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return True False None try while with yield match case',
  rs: 'as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type union unsafe use where while',
  sh: 'if then else elif fi for in do done while until case esac function return export local readonly declare unset source alias echo cd pwd exit set test true false',
  ps: 'param function filter process begin end if elseif else foreach for while do switch return break continue throw try catch finally trap class enum true false null',
  go: 'package import func var const type struct interface map chan go defer if else for range return switch case break continue fallthrough select default nil true false make new len cap append copy close delete panic recover',
  jvm: 'package import public private protected class interface extends implements static final void new return if else for while switch case break continue try catch finally throw throws this super null true false abstract synchronized volatile transient native enum record var val fun object data sealed override open companion when is as internal lateinit suspend',
  sql: 'select from where insert into update delete create table drop alter join left right inner outer full cross on group by order having limit offset distinct union all as and or not null is in like between case when then else end primary key index view values set exists asc desc',
  c: 'auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while class public private protected virtual override namespace template typename using new delete try catch throw nullptr true false string var bool byte decimal dynamic foreach in out ref lock async await',
  rb: 'def end class module if elsif else unless while until for in do return yield begin rescue ensure raise nil true false self super require include attr_accessor attr_reader attr_writer puts',
  php: 'function class interface trait extends implements public private protected static final const return if else elseif foreach for while switch case break continue try catch finally throw new echo print require include isset unset array null true false fn match use namespace',
};

const FAMILIES = [
  { id: 'js', exts: ['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'javascript', 'typescript'], keywords: KW.js, line: ['//'], block: [['/*', '*/']], strings: ['"', "'", '`'] },
  { id: 'json', exts: ['json', 'jsonc', 'json5'], keywords: KW.json, line: ['//'], block: [['/*', '*/']], strings: ['"'] },
  { id: 'py', exts: ['py', 'python', 'pyw'], keywords: KW.py, line: ['#'], block: [], strings: ['"""', "'''", '"', "'"] },
  { id: 'rs', exts: ['rs', 'rust'], keywords: KW.rs, line: ['//'], block: [['/*', '*/']], strings: ['"', "'"] },
  { id: 'sh', exts: ['sh', 'bash', 'zsh', 'shell', 'env'], keywords: KW.sh, line: ['#'], block: [], strings: ['"', "'"] },
  { id: 'ps', exts: ['ps1', 'psm1', 'powershell', 'pwsh'], keywords: KW.ps, line: ['#'], block: [['<#', '#>']], strings: ['"', "'"], extra: [/^\$[A-Za-z_][\w:]*/] },
  { id: 'go', exts: ['go', 'golang'], keywords: KW.go, line: ['//'], block: [['/*', '*/']], strings: ['"', '`', "'"] },
  { id: 'jvm', exts: ['java', 'kt', 'kts', 'kotlin', 'groovy', 'scala'], keywords: KW.jvm, line: ['//'], block: [['/*', '*/']], strings: ['"', "'"] },
  { id: 'sql', exts: ['sql', 'mysql', 'postgres', 'postgresql', 'sqlite'], keywords: KW.sql, line: ['--', '#'], block: [['/*', '*/']], strings: ["'", '"', '`'], caseInsensitive: true },
  { id: 'c', exts: ['c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'cs', 'csharp', 'c++', 'objc'], keywords: KW.c, line: ['//'], block: [['/*', '*/']], strings: ['"', "'"] },
  { id: 'rb', exts: ['rb', 'ruby'], keywords: KW.rb, line: ['#'], block: [], strings: ['"', "'"] },
  { id: 'php', exts: ['php'], keywords: KW.php, line: ['//', '#'], block: [['/*', '*/']], strings: ['"', "'"] },
  { id: 'markup', exts: ['html', 'htm', 'xml', 'svg', 'vue', 'svelte'], keywords: '', line: [], block: [['<!--', '-->']], strings: ['"', "'"], markup: true },
  { id: 'css', exts: ['css', 'scss', 'less'], keywords: 'important media import charset supports keyframes font-face from to and not only', line: ['//'], block: [['/*', '*/']], strings: ['"', "'"], css: true },
  { id: 'md', exts: ['md', 'markdown', 'mdx'], keywords: '', line: [], block: [], strings: [], markdown: true },
  { id: 'yaml', exts: ['yml', 'yaml', 'toml', 'ini', 'conf', 'properties'], keywords: 'true false null yes no on off', line: ['#', ';'], block: [], strings: ['"', "'"] },
];

const FAMILY_BY_EXT = new Map();
for (const family of FAMILIES) {
  for (const ext of family.exts) FAMILY_BY_EXT.set(ext, family);
}

export function normalizeCodeLang(lang) {
  const raw = String(lang || '').trim().toLowerCase().replace(/^language-/, '');
  if (!raw) return 'text';
  const key = raw.split(/[\s:/]+/)[0];
  const family = FAMILY_BY_EXT.get(key);
  return family ? family.id : key.replace(/[^\w+#.-]/g, '').slice(0, 18) || 'text';
}

function familyFor(lang) {
  const normalized = normalizeCodeLang(lang);
  return FAMILIES.find((f) => f.id === normalized) || null;
}

function readQuoted(code, start, quote) {
  let i = start + quote.length;
  while (i < code.length) {
    if (code.startsWith(quote, i)) return i + quote.length;
    if (quote.length === 1 && code[i] === '\\') {
      i += 2;
      continue;
    }
    if (quote.length === 1 && code[i] === '\n') return i;
    i++;
  }
  return code.length;
}

function highlightGeneric(code, family) {
  const out = [];
  let plain = '';
  let i = 0;
  const flush = () => {
    if (plain) {
      out.push(esc(plain));
      plain = '';
    }
  };
  const push = (cls, text) => {
    flush();
    out.push(`<span class="tok-${cls}">${esc(text)}</span>`);
  };
  const keywords = new Set(String(family.keywords || '').split(/\s+/).filter(Boolean));
  const lowerKeywords = family.caseInsensitive ? new Set(Array.from(keywords, (x) => x.toLowerCase())) : null;
  const lineComments = family.line || [];
  const blockComments = family.block || [];
  const strings = [...(family.strings || [])].sort((a, b) => b.length - a.length);
  const extra = family.extra || [];

  while (i < code.length) {
    const ch = code[i];
    const rest = code.slice(i);
    let matched = false;

    if (family.markup) {
      const tag = rest.match(/^<\/?[!?]?[A-Za-z][\w:-]*|^\/?>/);
      if (tag) {
        push('tag', tag[0]);
        i += tag[0].length;
        continue;
      }
    }

    for (const [open, close] of blockComments) {
      if (rest.startsWith(open)) {
        const end = code.indexOf(close, i + open.length);
        const stop = end < 0 ? code.length : end + close.length;
        push('com', code.slice(i, stop));
        i = stop;
        matched = true;
        break;
      }
    }
    if (matched) continue;

    for (const marker of lineComments) {
      if (rest.startsWith(marker)) {
        const end = code.indexOf('\n', i);
        const stop = end < 0 ? code.length : end;
        push('com', code.slice(i, stop));
        i = stop;
        matched = true;
        break;
      }
    }
    if (matched) continue;

    for (const quote of strings) {
      if (rest.startsWith(quote)) {
        const end = readQuoted(code, i, quote);
        push('str', code.slice(i, end));
        i = end;
        matched = true;
        break;
      }
    }
    if (matched) continue;

    for (const re of extra) {
      const m = rest.match(re);
      if (m) {
        push('attr', m[0]);
        i += m[0].length;
        matched = true;
        break;
      }
    }
    if (matched) continue;

    if (family.css && /[A-Za-z-]/.test(ch)) {
      const prop = rest.match(/^[-A-Za-z]+(?=\s*:)/);
      if (prop) {
        push('attr', prop[0]);
        i += prop[0].length;
        continue;
      }
    }

    if (ch === '$' && family.id === 'sh') {
      const variable = rest.match(/^\$(?:\{[^}]*\}|[A-Za-z_][\w]*|[0-9@#?$!*-])/);
      if (variable) {
        push('attr', variable[0]);
        i += variable[0].length;
        continue;
      }
    }

    if (/[0-9]/.test(ch)) {
      const num = rest.match(/^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?n?)(?:px|em|rem|%|s|ms|vh|vw|deg|fr)?/);
      if (num) {
        push('num', num[0]);
        i += num[0].length;
        continue;
      }
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const ident = rest.match(/^[A-Za-z_$][\w$-]*/);
      if (ident) {
        const word = ident[0];
        const lookup = lowerKeywords ? word.toLowerCase() : word;
        if (keywords.has(lookup)) push('kw', word);
        else if (/^[A-Z]/.test(word) && word.length > 1) push('type', word);
        else if (/^\s*\(/.test(rest.slice(word.length))) push('fn', word);
        else plain += word;
        i += word.length;
        continue;
      }
    }

    plain += ch;
    i++;
  }
  flush();
  return out.join('');
}

function highlightMarkdownLike(code) {
  return code
    .split('\n')
    .map((line) => {
      if (/^\s{0,3}#{1,6}\s/.test(line)) return `<span class="tok-kw">${esc(line)}</span>`;
      if (/^\s{0,3}(?:[-*+]|\d+[.)])\s/.test(line)) return `<span class="tok-attr">${esc(line)}</span>`;
      return esc(line);
    })
    .join('\n');
}

/**
 * Highlight source code into safe HTML. Unknown languages return escaped plain text.
 */
export function highlightCode(code, lang) {
  const src = String(code ?? '');
  const family = familyFor(lang);
  if (!family) return esc(src);
  if (family.markdown) return highlightMarkdownLike(src);
  return highlightGeneric(src, family);
}