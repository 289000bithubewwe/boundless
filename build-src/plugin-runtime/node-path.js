// Node `node:path` shim (Windows semantics).
const sep = '\\';
const delimiter = ';';

function isAbsolute(p) {
  const s = String(p || '');
  return /^[a-zA-Z]:[\\/]/.test(s) || /^[\\/]{2}[^\\/]/.test(s);
}

function normalize(p) {
  let s = String(p || '').replace(/\//g, '\\');
  if (!s) return '.';
  const driveMatch = s.match(/^([a-zA-Z]:)(.*)$/);
  let drive = '';
  if (driveMatch) {
    drive = driveMatch[1];
    s = driveMatch[2];
  } else if (s.startsWith('\\\\')) {
    // UNC path: keep leading \\
    const rest = s.slice(2).replace(/\\+/g, '\\');
    const parts = [];
    for (const seg of rest.split('\\')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (parts.length > 1) parts.pop();
      } else parts.push(seg);
    }
    return '\\\\' + parts.join('\\');
  }
  const absolute = s.startsWith('\\');
  const parts = [];
  for (const seg of s.split('\\')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length && parts[parts.length - 1] !== '..') parts.pop();
      else if (!absolute) parts.push('..');
    } else parts.push(seg);
  }
  const joined = parts.join('\\');
  if (drive) return drive + '\\' + joined;
  if (absolute) return '\\' + joined;
  return joined || '.';
}

function join(...parts) {
  const filtered = parts.filter((p) => p !== undefined && p !== null && String(p).length > 0).map(String);
  if (!filtered.length) return '.';
  return normalize(filtered.join('\\'));
}

function resolve(...parts) {
  let resolved = '';
  for (let i = parts.length - 1; i >= -1; i -= 1) {
    let seg;
    if (i >= 0) seg = String(parts[i] || '');
    else {
      const env = globalThis.__BOUNDLSS_PLUGIN_ENV__ || {};
      seg = env.cwd || env.sandboxHome || 'C:\\';
    }
    if (!seg) continue;
    resolved = resolved ? seg + '\\' + resolved : seg;
    if (isAbsolute(seg)) break;
  }
  return normalize(resolved);
}

function dirname(p) {
  const s = normalize(p);
  if (/^[a-zA-Z]:\\[^\\]*$/.test(s)) return s.slice(0, 3);
  const idx = s.lastIndexOf('\\');
  if (idx < 0) return '.';
  if (idx === 0) return '\\';
  if (/^[a-zA-Z]:$/.test(s.slice(0, idx))) return s.slice(0, 3);
  return s.slice(0, idx);
}

function basename(p, ext) {
  const s = normalize(p).replace(/\\+$/, '');
  const idx = s.lastIndexOf('\\');
  let base = idx >= 0 ? s.slice(idx + 1) : s;
  if (!base && /^[a-zA-Z]:$/.test(s)) base = '';
  if (ext && base.endsWith(ext) && base !== ext) base = base.slice(0, -ext.length);
  return base;
}

function extname(p) {
  const base = basename(p);
  const idx = base.lastIndexOf('.');
  if (idx <= 0) return '';
  return base.slice(idx);
}

function relative(from, to) {
  const a = normalize(from).toLowerCase();
  const b = normalize(to);
  const ap = a.split('\\').filter(Boolean);
  const bp = b.split('\\').filter(Boolean);
  if (ap.length && bp.length && /^[a-z]:$/.test(ap[0]) && ap[0] !== bp[0].toLowerCase()) return normalize(to);
  let i = 0;
  while (i < ap.length && i < bp.length && ap[i] === bp[i].toLowerCase()) i += 1;
  const up = Array(ap.length - i).fill('..');
  const rest = bp.slice(i);
  return [...up, ...rest].join('\\') || '';
}

function parse(p) {
  const s = normalize(p);
  const base = basename(s);
  const dir = dirname(s);
  const ext = extname(s);
  const name = ext ? base.slice(0, -ext.length) : base;
  const root = isAbsolute(s) ? (/^[a-zA-Z]:/.test(s) ? s.slice(0, 3) : '\\') : '';
  return { root, dir: dir === '.' ? '' : dir, base, ext, name };
}

function format(obj) {
  const dir = obj.dir || obj.root || '';
  const base = obj.base || `${obj.name || ''}${obj.ext || ''}`;
  return dir ? join(dir, base) : base;
}

const api = {
  sep,
  delimiter,
  win32: null,
  posix: null,
  isAbsolute,
  normalize,
  join,
  resolve,
  dirname,
  basename,
  extname,
  relative,
  parse,
  format,
  toNamespacedPath: (p) => String(p || ''),
};
api.win32 = api;
api.posix = {
  ...api,
  sep: '/',
  delimiter: ':',
  join: (...p) => p.filter(Boolean).join('/').replace(/\/+/g, '/'),
  normalize: (p) => String(p || '').replace(/\/+/g, '/'),
};

export { sep, delimiter, isAbsolute, normalize, join, resolve, dirname, basename, extname, relative, parse, format };
export default api;