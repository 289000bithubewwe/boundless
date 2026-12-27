// Node `node:fs` shim backed by boundlss' sandbox filesystem API.
// 清单 v2 插件必须声明 fs.read / fs.write 才能通过能力门控；旧版兼容插件保持原行为。
const WRITE_OPS = new Set(['writeFile', 'appendFile', 'mkdir', 'unlink', 'rm', 'rename', 'mkdtemp']);
function checkCapability(op) {
  const check = globalThis.__BOUNDLSS_CHECK_CAPABILITY__;
  if (typeof check !== 'function') return;
  check(WRITE_OPS.has(op) ? 'fs.write' : 'fs.read');
}

function call(op, payload) {
  checkCapability(op);
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/plugins/sandbox/fs', false);
  xhr.setRequestHeader('Content-Type', 'application/json');
  xhr.setRequestHeader('x-boundlss-local', '1');
  xhr.send(JSON.stringify({ op, ...(payload || {}) }));
  if (xhr.status !== 200) throw new Error('插件沙箱请求失败：HTTP ' + xhr.status);
  let data = null;
  try {
    data = JSON.parse(xhr.responseText || '{}');
  } catch {
    throw new Error('插件沙箱返回无效数据');
  }
  if (!data || data.ok !== true) throw new Error((data && data.error) || '插件沙箱操作失败');
  return data;
}

async function callAsync(op, payload) {
  checkCapability(op);
  const res = await fetch('/api/plugins/sandbox/fs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-boundlss-local': '1' },
    body: JSON.stringify({ op, ...(payload || {}) }),
  });
  const data = await res.json();
  if (!data || data.ok !== true) throw new Error((data && data.error) || '插件沙箱操作失败');
  return data;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function bytesToBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    out += i + 1 < bytes.length ? B64[(n >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? B64[n & 63] : '=';
  }
  return out;
}
function base64ToBytes(str) {
  const clean = String(str || '').replace(/[^A-Za-z0-9+/=]/g, '');
  const bytes = [];
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = B64.indexOf(clean[i]);
    const c1 = B64.indexOf(clean[i + 1]);
    const c2 = clean[i + 2] === '=' ? 0 : B64.indexOf(clean[i + 2]);
    const c3 = clean[i + 3] === '=' ? 0 : B64.indexOf(clean[i + 3]);
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    bytes.push((n >> 16) & 255);
    if (clean[i + 2] !== '=') bytes.push((n >> 8) & 255);
    if (clean[i + 3] !== '=') bytes.push(n & 255);
  }
  return bytes;
}
function textToBytes(s) {
  if (typeof TextEncoder !== 'undefined') return Array.from(new TextEncoder().encode(String(s)));
  const out = [];
  const str = unescape(encodeURIComponent(String(s)));
  for (let i = 0; i < str.length; i += 1) out.push(str.charCodeAt(i));
  return out;
}
function bytesToText(bytes) {
  if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes));
  return decodeURIComponent(escape(String.fromCharCode(...bytes)));
}
function encodingOf(opts) {
  if (typeof opts === 'string') return opts;
  if (opts && typeof opts === 'object' && opts.encoding) return String(opts.encoding);
  return '';
}
function makeBuffer(bytes) {
  const u8 = Uint8Array.from(bytes);
  if (globalThis.Buffer && typeof globalThis.Buffer.from === 'function') {
    try {
      return globalThis.Buffer.from(u8);
    } catch {
      /* fall through */
    }
  }
  return u8;
}
function encodeWrite(data, enc) {
  if (typeof data === 'string') {
    if (enc === 'base64') return { data, encoding: 'base64' };
    return { data, encoding: 'utf8' };
  }
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data && data.buffer ? data.buffer : data || []);
  return { data: bytesToBase64(bytes), encoding: 'base64' };
}

function existsSync(p) {
  checkCapability('stat');
  try {
    return !!call('stat', { path: String(p) }).exists;
  } catch {
    return false;
  }
}
function readFileSync(p, opts) {
  const enc = encodingOf(opts);
  if (!enc || enc === 'buffer') {
    const data = call('readFile', { path: String(p), encoding: 'base64' });
    return makeBuffer(base64ToBytes(data.data));
  }
  const data = call('readFile', { path: String(p), encoding: enc === 'base64' ? 'base64' : 'utf8' });
  return data.data;
}
function writeFileSync(p, data, opts) {
  const enc = encodingOf(opts);
  const payload = encodeWrite(data, enc);
  call('writeFile', { path: String(p), ...payload });
}
function appendFileSync(p, data, opts) {
  const enc = encodingOf(opts);
  const payload = encodeWrite(data, enc);
  call('appendFile', { path: String(p), ...payload });
}
function mkdirSync(p, opts) {
  const recursive = !!(opts && typeof opts === 'object' && opts.recursive);
  try {
    call('mkdir', { path: String(p), recursive });
  } catch (err) {
    if (err && /CAPABILITY_DENIED/.test(String(err.message || ''))) throw err;
    if (recursive && existsSync(p)) return;
    throw err;
  }
}
function readdirSync(p, opts) {
  const data = call('readdir', { path: String(p) });
  const names = data.entries || [];
  const withTypes = !!(opts && typeof opts === 'object' && opts.withFileTypes);
  if (!withTypes) return names;
  return names.map((name) => {
    const full = String(p).replace(/[\\/]+$/, '') + '\\' + name;
    return {
      name,
      isFile: () => {
        try { return !!call('stat', { path: full }).isFile; } catch { return false; }
      },
      isDirectory: () => {
        try { return !!call('stat', { path: full }).isDir; } catch { return false; }
      },
      isSymbolicLink: () => false,
    };
  });
}
function statSync(p) {
  const data = call('stat', { path: String(p) });
  if (!data.exists) {
    const err = new Error(`ENOENT: no such file or directory, stat '${p}'`);
    err.code = 'ENOENT';
    throw err;
  }
  return {
    size: data.size || 0,
    mtimeMs: data.mtimeMs || 0,
    mtime: new Date(data.mtimeMs || 0),
    isFile: () => !!data.isFile,
    isDirectory: () => !!data.isDir,
    isSymbolicLink: () => false,
  };
}
function lstatSync(p) {
  return statSync(p);
}
function mkdtempSync(prefix) {
  const data = call('mkdtemp', { prefix: String(prefix) });
  return data.path;
}
function unlinkSync(p) {
  call('unlink', { path: String(p) });
}
function rmSync(p, opts) {
  const recursive = !!(opts && typeof opts === 'object' && opts.recursive);
  const force = !!(opts && typeof opts === 'object' && opts.force);
  try {
    call('rm', { path: String(p), recursive });
  } catch (err) {
    if (err && /CAPABILITY_DENIED/.test(String(err.message || ''))) throw err;
    if (force) return;
    throw err;
  }
}
function renameSync(from, to) {
  call('rename', { from: String(from), to: String(to) });
}
function copyFileSync(from, to) {
  const bytes = call('readFile', { path: String(from), encoding: 'base64' });
  call('writeFile', { path: String(to), data: bytes.data, encoding: 'base64' });
}
function realpathSync(p) {
  return call('realpath', { path: String(p) }).path;
}
function mkdirSyncCallback(p, opts, cb) {
  const fn = typeof opts === 'function' ? opts : cb;
  const o = typeof opts === 'function' ? {} : opts;
  queueMicrotask(() => {
    try { mkdirSync(p, o); fn && fn(null); } catch (e) { fn && fn(e); }
  });
}
function readFileCallback(p, opts, cb) {
  const fn = typeof opts === 'function' ? opts : cb;
  const o = typeof opts === 'function' ? undefined : opts;
  queueMicrotask(() => {
    try { const v = readFileSync(p, o); fn && fn(null, v); } catch (e) { fn && fn(e); }
  });
}
function writeFileCallback(p, data, opts, cb) {
  const fn = typeof opts === 'function' ? opts : cb;
  const o = typeof opts === 'function' ? undefined : opts;
  queueMicrotask(() => {
    try { writeFileSync(p, data, o); fn && fn(null); } catch (e) { fn && fn(e); }
  });
}
function readdirCallback(p, opts, cb) {
  const fn = typeof opts === 'function' ? opts : cb;
  const o = typeof opts === 'function' ? undefined : opts;
  queueMicrotask(() => {
    try { fn && fn(null, readdirSync(p, o)); } catch (e) { fn && fn(e); }
  });
}

const promises = {
  async readFile(p, opts) {
    const enc = encodingOf(opts);
    if (!enc || enc === 'buffer') {
      const data = await callAsync('readFile', { path: String(p), encoding: 'base64' });
      return makeBuffer(base64ToBytes(data.data));
    }
    return (await callAsync('readFile', { path: String(p), encoding: enc === 'base64' ? 'base64' : 'utf8' })).data;
  },
  async writeFile(p, data, opts) {
    await callAsync('writeFile', { path: String(p), ...encodeWrite(data, encodingOf(opts)) });
  },
  async appendFile(p, data, opts) {
    await callAsync('appendFile', { path: String(p), ...encodeWrite(data, encodingOf(opts)) });
  },
  async mkdir(p, opts) {
    await callAsync('mkdir', { path: String(p), recursive: !!(opts && opts.recursive) });
  },
  async readdir(p, opts) {
    const data = await callAsync('readdir', { path: String(p) });
    if (opts && opts.withFileTypes) return readdirSync(p, opts);
    return data.entries || [];
  },
  async stat(p) {
    return statSync(p);
  },
  async unlink(p) {
    await callAsync('unlink', { path: String(p) });
  },
  async rm(p, opts) {
    await callAsync('rm', { path: String(p), recursive: !!(opts && opts.recursive) });
  },
  async rename(from, to) {
    await callAsync('rename', { from: String(from), to: String(to) });
  },
  async realpath(p) {
    return (await callAsync('realpath', { path: String(p) })).path;
  },
};

const api = {
  existsSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  mkdirSync,
  readdirSync,
  statSync,
  lstatSync,
  mkdtempSync,
  unlinkSync,
  rmSync,
  renameSync,
  copyFileSync,
  realpathSync,
  mkdir: mkdirSyncCallback,
  readFile: readFileCallback,
  writeFile: writeFileCallback,
  readdir: readdirCallback,
  promises,
  constants: { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 },
};
export {
  existsSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  mkdirSync,
  readdirSync,
  statSync,
  lstatSync,
  mkdtempSync,
  unlinkSync,
  rmSync,
  renameSync,
  copyFileSync,
  realpathSync,
  promises,
};
export default api;