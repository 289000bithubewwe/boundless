import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const DESKTOP_DIR = path.join(ROOT, 'boundlss-desktop');
const EXE = path.join(DESKTOP_DIR, 'boundlss.exe');
const RUST_SRC = path.join(ROOT, 'build-src', 'rust', 'src');
const DESKTOP_RS = path.join(RUST_SRC, 'desktop.rs');
const SFX_RS = path.join(RUST_SRC, 'sfx.rs');
const BUILD_PS1 = path.join(ROOT, 'build-src', 'build-desktop.ps1');
const SFX_BUILD_PS1 = path.join(ROOT, 'build-src', 'build-self-extract.ps1');
const BATCH_LAUNCHER = path.join(ROOT, 'boundlss-local', 'start-boundlss.cmd');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isWin = process.platform === 'win32';
const PS_EXE = (() => {
  const full = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(full) ? full : 'powershell.exe';
})();
const TASKKILL_EXE = (() => {
  const full = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  return fs.existsSync(full) ? full : 'taskkill';
})();

async function waitFor(fn, label, tries = 120, interval = 100) {
  for (let i = 0; i < tries; i++) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* retry */
    }
    await sleep(interval);
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function startServerOnly(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'boundlss-test-'));
  const portFile = path.join(tmp, 'port.txt');
  const child = spawn(EXE, ['--server-only', portFile], { stdio: 'ignore', windowsHide: true });
  t.after(() => {
    try {
      spawnSync(TASKKILL_EXE, ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      try { child.kill(); } catch { /* ignore */ }
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const port = await waitFor(() => {
    if (child.exitCode !== null) throw new Error(`server-only exited with ${child.exitCode}`);
    if (!fs.existsSync(portFile)) return 0;
    const n = Number(fs.readFileSync(portFile, 'utf8').trim());
    return Number.isInteger(n) && n > 0 ? n : 0;
  }, 'desktop server port file');
  return { child, port, base: `http://127.0.0.1:${port}` };
}

test('desktop sfx: single-file Rust x64 GUI self-extractor restores identical desktop payload', { skip: !isWin }, (t) => {
  const sfx = path.join(ROOT, 'boundlss-self-extract.exe');
  assert.ok(fs.existsSync(sfx), 'boundlss-self-extract.exe exists');
  const exe = fs.readFileSync(sfx);
  const pe = exe.readUInt32LE(0x3c);
  assert.equal(exe.toString('ascii', pe, pe + 4), 'PE\0\0');
  assert.equal(exe.readUInt16LE(pe + 4), 0x8664, 'x64 PE machine');
  assert.equal(exe.readUInt16LE(pe + 24), 0x20b, 'PE32+ optional header');
  assert.equal(exe.readUInt16LE(pe + 24 + 68), 2, 'Windows GUI subsystem (no console window)');
  assert.ok(exe.length < 30 * 1024 * 1024, `single-file sfx stays compact including offline packs: ${exe.length}`);
  assert.ok(exe.includes(Buffer.from('BLSF')), 'embedded BLSF payload');
  assert.ok(exe.includes(Buffer.from('boundlss.exe')), 'payload contains boundlss.exe');
  assert.ok(exe.includes(Buffer.from('WebView2Loader.dll')), 'payload contains WebView2Loader.dll');
  // The Rust sfx is the latest image; C# self-extractor sources are gone.
  assert.ok(!fs.existsSync(path.join(ROOT, 'build-src', 'desktop', 'SfxProgram.cs')), 'legacy C# SFX source removed');
  const sfxSrc = fs.readFileSync(SFX_RS, 'utf8');
  assert.match(sfxSrc, /pick_folder/, 'installer uses a folder picker');
  assert.match(sfxSrc, /创建桌面快捷方式/, 'installer offers desktop shortcut checkbox');
  assert.match(sfxSrc, /create_shortcut/, 'installer can create a desktop shortcut');
  assert.match(sfxSrc, /安装完成后运行 boundlss/, 'installer offers run-after-install checkbox');
  assert.match(sfxSrc, /无法写入 [\s\S]{0,120}boundlss 未在运行且目录可写/, 'installer reports write failures clearly');
  assert.match(sfxSrc, /正在解压文件\.\.\./, 'installer shows extraction progress stage');
  assert.match(sfxSrc, /WM_CLOSE[\s\S]{0,160}app\.phase == 1/, 'installer blocks closing while installing');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'boundlss-sfx-test-'));
  t.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });
  const run = spawnSync(sfx, ['--extract-only', tmp], { encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(run.status, 0, `sfx extract-only exits 0: ${run.stderr || run.stdout || ''}`);
  const payloadFiles = fs.readdirSync(DESKTOP_DIR).filter((name) => name !== '.DS_Store');
  assert.deepEqual(payloadFiles.sort(), ['README.md', 'WebView2Loader.dll', 'boundlss.exe'], 'desktop folder only ships Rust bundle files');
  for (const name of payloadFiles) {
    const expected = fs.readFileSync(path.join(DESKTOP_DIR, name));
    const actual = fs.readFileSync(path.join(tmp, name));
    assert.ok(expected.equals(actual), `sfx extracts byte-identical ${name}`);
  }
  assert.ok(!fs.readdirSync(tmp).some((name) => name.endsWith('.sfx-tmp')), 'no leftover temp files');

  // Same-content extraction is idempotent (skip identical files).
  const again = spawnSync(sfx, ['--extract-only', tmp], { encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(again.status, 0, 'second extract-only exits 0');
  // Different content is replaced atomically.
  fs.writeFileSync(path.join(tmp, 'README.md'), 'stale readme');
  const third = spawnSync(sfx, ['--extract-only', tmp], { encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(third.status, 0, 'overwrite extract-only exits 0');
  assert.ok(fs.readFileSync(path.join(tmp, 'README.md')).equals(fs.readFileSync(path.join(DESKTOP_DIR, 'README.md'))), 'stale file replaced with payload content');
  // Target path that is an existing file must fail cleanly.
  const badTarget = path.join(tmp, 'not-a-dir.txt');
  fs.writeFileSync(badTarget, 'x');
  const bad = spawnSync(sfx, ['--extract-only', badTarget], { encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.notEqual(bad.status, 0, 'extract-only fails when target is a file');
});

test('desktop sfx: GUI installer window opens with GDI layout and closes cleanly', { skip: !isWin }, async (t) => {
  const sfx = path.join(ROOT, 'boundlss-self-extract.exe');
  const child = spawn(sfx, [], { stdio: 'ignore', windowsHide: false });
  t.after(() => {
    try { spawnSync(TASKKILL_EXE, ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
  });
  const title = await waitFor(() => {
    if (child.exitCode !== null) throw new Error(`sfx exited early: ${child.exitCode}`);
    const r = spawnSync(PS_EXE, ['-NoProfile', '-Command', `$p=Get-Process -Id ${child.pid}; if($p){$p.MainWindowTitle}else{''}`], { encoding: 'utf8' });
    return r.stdout.trim();
  }, 'sfx installer window title', 100, 100);
  assert.match(title, /boundlss/, 'installer window title matches');
  // Ask the window to close via WM_CLOSE (phase 0 allows closing).
  spawnSync(PS_EXE, ['-NoProfile', '-Command', `$p=Get-Process -Id ${child.pid}; if($p){$null=$p.CloseMainWindow()}`], { encoding: 'utf8' });
  const exitCode = await new Promise((resolve) => {
    if (child.exitCode !== null) { resolve(child.exitCode); return; }
    const timer = setTimeout(() => resolve('timeout'), 6000);
    child.once('exit', (code) => { clearTimeout(timer); resolve(code); });
  });
  assert.equal(exitCode, 0, 'installer closes cleanly with exit code 0');
});

test('desktop bundle: Rust x64 GUI subsystem exe, embedded assets, WebView2 loader, no legacy .NET files', { skip: !isWin }, () => {
  assert.ok(fs.existsSync(EXE), 'boundlss.exe exists');
  const exe = fs.readFileSync(EXE);
  const pe = exe.readUInt32LE(0x3c);
  assert.equal(exe.toString('ascii', pe, pe + 4), 'PE\0\0');
  assert.equal(exe.readUInt16LE(pe + 4), 0x8664, 'x64 PE machine');
  assert.equal(exe.readUInt16LE(pe + 24), 0x20b, 'PE32+ optional header');
  assert.equal(exe.readUInt16LE(pe + 24 + 68), 2, 'Windows GUI subsystem (no console window)');
  assert.ok(exe.length < 32 * 1024 * 1024, `Rust exe stays lightweight including offline skill packs (v1.3 skill channel + evidence gate + Apple HIG/modern-web/demolab/ECC): ${exe.length}`);
  assert.ok(exe.includes(Buffer.from('boundlss \u00b7 \u672c\u5730\u667a\u80fd\u5de5\u4f5c\u53f0')), 'embedded UI title present in exe');
  assert.ok(exe.includes(Buffer.from('window.__BOUNDLSS_DESKTOP__')), 'embedded WebView2 bootstrap script present');
  assert.ok(exe.includes(Buffer.from('BOUNDLSS_RUST_DEBUG')) || exe.includes(Buffer.from('desktop-webview2')), 'Rust desktop marker present');

  const files = fs.readdirSync(DESKTOP_DIR);
  assert.deepEqual(files.sort(), ['README.md', 'WebView2Loader.dll', 'boundlss.exe'], 'desktop folder only contains the Rust bundle');
  for (const legacy of ['Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'boundlss.exe.config']) {
    assert.ok(!fs.existsSync(path.join(DESKTOP_DIR, legacy)), `legacy .NET dependency removed: ${legacy}`);
  }
  const total = files.reduce((sum, name) => sum + fs.statSync(path.join(DESKTOP_DIR, name)).size, 0);
  assert.ok(total < 34 * 1024 * 1024, `desktop folder stays lightweight including offline packs: ${total} bytes`);

  const src = fs.readFileSync(DESKTOP_RS, 'utf8');
  const binSrc = fs.readFileSync(path.join(RUST_SRC, 'bin', 'boundlss.rs'), 'utf8');
  const webviewSrc = fs.readFileSync(path.join(RUST_SRC, 'webview.rs'), 'utf8');
  const serverSrc = fs.readFileSync(path.join(RUST_SRC, 'server.rs'), 'utf8');
  const build = fs.readFileSync(BUILD_PS1, 'utf8');
  assert.match(build, /cargo build --release --offline --bin boundlss/, 'cargo release build is the desktop build path');
  assert.match(build, /rc\.exe/i, 'native rc resources compiled into exe');
  assert.ok(!/csc\.exe/i.test(build), 'no C# csc compiler dependency');
  assert.match(binSrc, /windows_subsystem\s*=\s*"windows"/, 'bin uses windows subsystem');
  assert.match(src, /BoundlssDesktopWindow/, 'native Win32 window class');
  assert.match(webviewSrc, /WebView2Loader\.dll/, 'loads WebView2Loader.dll dynamically');
  assert.match(src, /DWMWA_BORDER_COLOR/, 'uses DWM border color attribute');
  assert.match(src, /DWMWA_COLOR_NONE/, 'removes system accent border');
  assert.match(src, /DWMWA_WINDOW_CORNER_PREFERENCE/, 'keeps rounded corners on borderless window');
  assert.match(src, /WM_NCCALCSIZE/, 'borderless client area covers the full window');
  assert.match(src, /window-control[\s\S]{0,400}window-resize[\s\S]{0,400}window-drag/, 'custom title bar handles min/max/close, resize and drag');
  assert.match(src, /window-ready/, 'replies to window-ready with window-state');
  assert.match(src, /Local\\\\boundlss\.desktop\.v1/, 'single instance mutex');
  assert.match(src, /127\.0\.0\.1/, 'loopback-only embedded server');
  assert.match(serverSrc, /47913/, 'stable default port for persistent localStorage origin');
  assert.match(src, /core_set_memory_low/, 'lowers WebView2 memory target when minimized');
  assert.match(src, /core_try_suspend/, 'suspends WebView2 while minimized');
  assert.match(src, /core_resume/, 'resumes WebView2 when restored');
  assert.match(src, /Shell_NotifyIconW/, 'tray icon registered via Shell_NotifyIconW');
  assert.match(src, /打开 boundlss[\s\S]{0,300}退出 boundlss/, 'tray menu offers open and exit');
  assert.match(src, /WM_CLOSE[\s\S]{0,420}hide_to_tray\(\)/, 'closing the window hides it to the tray');
  assert.match(src, /TaskbarCreated/, 'tray icon is restored after Explorer restarts');
  assert.match(src, /WM_SHOW_FROM_TRAY/, 'second launch wakes a hidden tray window');
  assert.match(src, /core_add_context_menu/, 'filters native context menu');
  assert.ok(!/cmd\.exe/i.test(src), 'no cmd.exe console launcher');
  assert.ok(!/start-boundlss/i.test(src), 'no batch launcher dependency');
  assert.ok(!fs.existsSync(BATCH_LAUNCHER), 'old browser/cmd launcher removed');
  assert.match(webviewSrc, /fn filter_context_menu/, 'native context menu trimmer present');
  assert.ok(webviewSrc.includes('剪切') && webviewSrc.includes('复制') && webviewSrc.includes('粘贴'), 'menu keeps only cut/copy/paste labels');
  assert.match(webviewSrc, /fn core_set_memory_low/, 'memory target helper present');
  // The C# sources are retired from active build inputs.
  assert.ok(!fs.existsSync(path.join(ROOT, 'build-src', 'desktop', 'Program.cs')), 'legacy C# desktop source removed');
});

test('desktop server: embedded static assets, health, guards, 4MB cap, HTTPS proxy', { skip: !isWin }, async (t) => {
  const { base } = await startServerOnly(t);

  const healthRes = await fetch(`${base}/api/health`);
  assert.equal(healthRes.status, 200);
  assert.match(healthRes.headers.get('content-type'), /application\/json/);
  assert.equal(healthRes.headers.get('cache-control'), 'no-store');
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.app, 'boundlss');
  assert.equal(health.version, '1.5.0');
  assert.equal(health.proxy, 'https-only');
  assert.ok(!Number.isNaN(Date.parse(health.time)));

  const indexRes = await fetch(`${base}/`);
  assert.equal(indexRes.status, 200);
  assert.match(indexRes.headers.get('content-type'), /text\/html/);
  assert.equal(indexRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(indexRes.headers.get('referrer-policy'), 'no-referrer');
  const html = await indexRes.text();
  assert.ok(html.includes('boundlss'));
  assert.ok(html.includes('./app.js') && html.includes('./app.css'));
  assert.ok(!/https?:\/\//i.test(html), 'local page has no external URLs');

  const headRes = await fetch(`${base}/index.html`, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  assert.equal((await headRes.text()).length, 0);

  const jsRes = await fetch(`${base}/app.js`);
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get('content-type'), /javascript/);
  assert.ok((await jsRes.text()).length > 100000);
  const cssRes = await fetch(`${base}/app.css`);
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get('content-type'), /text\/css/);
  assert.ok((await cssRes.text()).includes('.app'));

  const favRes = await fetch(`${base}/favicon.ico`);
  assert.equal(favRes.status, 204);

  assert.equal((await fetch(`${base}/server.mjs`)).status, 404);
  assert.equal((await fetch(`${base}/nope.txt`)).status, 404);
  assert.equal((await fetch(`${base}/api/nope`)).status, 404);
  assert.equal((await fetch(`${base}/..%2Fserver.mjs`)).status, 404);
  const postRoot = await fetch(`${base}/`, { method: 'POST', body: 'x' });
  assert.equal(postRoot.status, 405);
  assert.equal(postRoot.headers.get('allow'), 'GET, HEAD');

  const optRes = await fetch(`${base}/api/proxy`, { method: 'OPTIONS' });
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('allow'), 'GET, POST, OPTIONS');

  const httpTarget = await fetch(`${base}/api/proxy?target=${encodeURIComponent('http://example.com/')}`);
  assert.equal(httpTarget.status, 400);
  assert.match((await httpTarget.json()).error.message, /仅允许转发到 https:\/\//);
  assert.equal((await fetch(`${base}/api/proxy`)).status, 400);
  assert.equal((await fetch(`${base}/api/proxy?target=${encodeURIComponent('https://example.com/')}`, { method: 'DELETE' })).status, 405);

  const big = Buffer.alloc(4 * 1024 * 1024 + 1024, 0x61);
  const tooBig = await fetch(`${base}/api/proxy?target=${encodeURIComponent('https://example.com/')}`, { method: 'POST', body: big });
  assert.equal(tooBig.status, 413);
  assert.match((await tooBig.json()).error.message, /请求体过大/);

  // Real HTTPS proxy (GitHub public API); tolerate offline network with 502 JSON.
  const ghTarget = encodeURIComponent('https://api.github.com/rate_limit');
  const proxyRes = await fetch(`${base}/api/proxy?target=${ghTarget}`, { headers: { accept: 'application/vnd.github+json' } });
  if (proxyRes.status === 200) {
    assert.match(proxyRes.headers.get('content-type'), /application\/json/);
    assert.equal(proxyRes.headers.get('cache-control'), 'no-cache');
    assert.equal(proxyRes.headers.get('x-accel-buffering'), 'no');
    const data = await proxyRes.json();
    assert.ok(data.resources && data.resources.core, 'GitHub rate_limit payload proxied');
  } else {
    assert.equal(proxyRes.status, 502, `unexpected proxy status ${proxyRes.status}`);
    assert.equal((await proxyRes.json()).error.type, 'proxy_error');
  }

  const failRes = await fetch(`${base}/api/proxy?target=${encodeURIComponent('https://nonexistent.invalid/')}`);
  assert.ok([502, 504].includes(failRes.status), `expected 502/504 got ${failRes.status}`);
  assert.equal((await failRes.json()).error.type, 'proxy_error');
});

test('desktop local bridge: five-tier permissions, workspace sandbox, fs tools and PowerShell exec', { skip: !isWin }, async (t) => {
  const { base } = await startServerOnly(t);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'boundlss-fs-test-'));
  const ws = path.join(tmpRoot, 'ws');
  const outside = path.join(tmpRoot, 'outside');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  t.after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
  const post = (route, body, headers = {}) =>
    fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Boundlss-Local': '1', ...headers },
      body: JSON.stringify(body),
    });
  const postJson = async (route, body, headers = {}) => {
    const r = await post(route, body, headers);
    return { status: r.status, data: await r.json() };
  };

  // Guard: POST + local marker + same-origin only.
  const noMarker = await fetch(`${base}/api/fs/list`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(noMarker.status, 403);
  const badOrigin = await post('/api/fs/list', {}, { origin: 'https://evil.example' });
  assert.equal(badOrigin.status, 403);
  const sameOrigin = await post('/api/fs/list', { mode: 'readOnly', path: ws }, { origin: base });
  assert.equal(sameOrigin.status, 200);
  assert.equal((await sameOrigin.json()).ok, true);
  assert.equal((await fetch(`${base}/api/fs/list`, { headers: { 'X-Boundlss-Local': '1' } })).status, 405);

  // chat: no tool at all, including reads.
  let r = await postJson('/api/fs/list', { mode: 'chat', path: ws });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /仅对话/);
  r = await postJson('/api/fs/read', { mode: 'chat', workspaceRoot: ws, path: 'note.txt' });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /仅对话/);

  // workspaceWrite: relative create, parent folders, overwrite protection.
  r = await postJson('/api/fs/write', { mode: 'workspaceWrite', workspaceRoot: ws, path: 'note.txt', content: 'alpha\nbeta\nalpha\n' });
  assert.equal(r.data.ok, true, JSON.stringify(r.data));
  assert.equal(fs.readFileSync(path.join(ws, 'note.txt'), 'utf8'), 'alpha\nbeta\nalpha\n');
  r = await postJson('/api/fs/write', { mode: 'workspaceWrite', workspaceRoot: ws, path: 'note.txt', content: 'nope' });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /已存在/);
  r = await postJson('/api/fs/write', { mode: 'workspaceWrite', workspaceRoot: ws, path: 'note.txt', content: 'tail\n', append: true });
  assert.equal(r.data.ok, true, JSON.stringify(r.data));
  assert.equal(fs.readFileSync(path.join(ws, 'note.txt'), 'utf8'), 'alpha\nbeta\nalpha\ntail\n');
  r = await postJson('/api/fs/write', { mode: 'workspaceWrite', workspaceRoot: ws, path: 'sub/created.txt', content: '子目录文件' });
  assert.equal(r.data.ok, true, JSON.stringify(r.data));
  assert.ok(fs.existsSync(path.join(ws, 'sub', 'created.txt')));

  // readOnly: can list/read/search, cannot write/edit/delete.
  r = await postJson('/api/fs/list', { mode: 'readOnly', workspaceRoot: ws });
  assert.equal(r.data.ok, true, JSON.stringify(r.data));
  assert.ok(r.data.entries.some((e) => e.name === 'note.txt' && e.type === 'file'));
  assert.ok(r.data.entries.some((e) => e.name === 'sub' && e.type === 'dir'));
  r = await postJson('/api/fs/read', { mode: 'readOnly', path: path.join(ws, 'note.txt'), startLine: 2, endLine: 2 });
  assert.equal(r.data.ok, true, JSON.stringify(r.data));
  assert.equal(r.data.content, 'beta');
  assert.equal(r.data.totalLines, 5);
  r = await postJson('/api/fs/search', { mode: 'readOnly', workspaceRoot: ws, query: 'beta' });
  assert.equal(r.data.ok, true, JSON.stringify(r.data));
  assert.ok(r.data.results.some((x) => x.kind === 'content' && x.line === 2 && /note\.txt$/.test(x.path)));
  r = await postJson('/api/fs/write', { mode: 'readOnly', workspaceRoot: ws, path: 'note.txt', content: 'x', overwrite: true });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /仅可查看/);
  r = await postJson('/api/fs/delete', { mode: 'readOnly', workspaceRoot: ws, path: 'note.txt' });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /仅可查看/);
  r = await postJson('/api/exec', { mode: 'readOnly', command: 'Write-Output hi' });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /不允许执行本机命令/);

  // workspaceWrite boundaries: outside, parent traversal, workspace root, missing root.
  r = await postJson('/api/fs/write', { mode: 'workspaceWrite', workspaceRoot: ws, path: '..\\outside\\escape.txt', content: 'x' });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /工作区/);
  assert.equal(fs.existsSync(path.join(outside, 'escape.txt')), false);
  r = await postJson('/api/fs/write', { mode: 'workspaceWrite', workspaceRoot: ws, path: path.join(outside, 'abs.txt'), content: 'x' });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /工作区/);
  assert.equal(fs.existsSync(path.join(outside, 'abs.txt')), false);
  r = await postJson('/api/fs/delete', { mode: 'workspaceWrite', workspaceRoot: ws, path: ws, recursive: true });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /工作区根目录/);
  assert.ok(fs.existsSync(ws));
  r = await postJson('/api/fs/write', { mode: 'workspaceWrite', path: 'note.txt', content: 'x', overwrite: true });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /工作区/);
  // Junction escape must be rejected even though the lexical path is inside the workspace.
  const junction = path.join(ws, 'link-out');
  let junctionOk = false;
  try { fs.symlinkSync(outside, junction, 'junction'); junctionOk = true; } catch { /* environment may disallow junctions */ }
  if (junctionOk) {
    r = await postJson('/api/fs/write', { mode: 'workspaceWrite', workspaceRoot: ws, path: 'link-out\\pwn.txt', content: 'x' });
    assert.equal(r.data.ok, false, JSON.stringify(r.data));
    assert.match(r.data.error, /符号链接|目录联接/);
    assert.equal(fs.existsSync(path.join(outside, 'pwn.txt')), false);
    try { fs.unlinkSync(junction); } catch { /* ignore */ }
  }

  // edit: unique match required unless replaceAll; delete requires recursive for directories.
  r = await postJson('/api/fs/edit', { mode: 'workspaceWrite', workspaceRoot: ws, path: 'note.txt', oldText: 'alpha', newText: 'ALPHA' });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /不唯一/);
  r = await postJson('/api/fs/edit', { mode: 'workspaceWrite', workspaceRoot: ws, path: 'note.txt', oldText: 'missing', newText: 'x' });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /未找到/);
  r = await postJson('/api/fs/edit', { mode: 'workspaceWrite', workspaceRoot: ws, path: 'note.txt', oldText: 'alpha', newText: 'ALPHA', replaceAll: true });
  assert.equal(r.data.ok, true, JSON.stringify(r.data));
  assert.equal(r.data.replaced, 2);
  assert.equal(fs.readFileSync(path.join(ws, 'note.txt'), 'utf8'), 'ALPHA\nbeta\nALPHA\ntail\n');
  r = await postJson('/api/fs/delete', { mode: 'workspaceWrite', workspaceRoot: ws, path: 'sub' });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /recursive/);
  r = await postJson('/api/fs/delete', { mode: 'workspaceWrite', workspaceRoot: ws, path: 'sub', recursive: true });
  assert.equal(r.data.ok, true, JSON.stringify(r.data));
  assert.equal(fs.existsSync(path.join(ws, 'sub')), false);

  // fullAccess: unrestricted write/delete outside workspace, protected paths still refused, PowerShell exec works.
  r = await postJson('/api/fs/write', { mode: 'fullAccess', path: path.join(outside, 'full.txt'), content: '任意路径' });
  assert.equal(r.data.ok, true, JSON.stringify(r.data));
  assert.equal(fs.readFileSync(path.join(outside, 'full.txt'), 'utf8'), '任意路径');
  r = await postJson('/api/fs/delete', { mode: 'fullAccess', path: path.join(outside, 'full.txt') });
  assert.equal(r.data.ok, true, JSON.stringify(r.data));
  assert.equal(fs.existsSync(path.join(outside, 'full.txt')), false);
  r = await postJson('/api/fs/delete', { mode: 'fullAccess', path: 'C:\\Windows', recursive: true });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /受保护|不能直接|拒绝/);
  r = await postJson('/api/exec', { mode: 'workspaceWrite', command: 'Write-Output hi', cwd: ws });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /不允许执行本机命令/);
  r = await postJson('/api/exec', { mode: 'chat', command: 'Write-Output hi' });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /仅对话/);
  r = await postJson('/api/exec', { mode: 'fullAccess', command: "Write-Output 'bridge-ok'; [Console]::Error.WriteLine('oops')", cwd: ws, timeoutMs: 15000 });
  assert.equal(r.data.ok, true, JSON.stringify(r.data));
  assert.equal(r.data.exitCode, 0);
  assert.match(r.data.stdout, /bridge-ok/);
  assert.match(r.data.stderr, /oops/);
  assert.equal(path.resolve(r.data.cwd), path.resolve(ws));
  r = await postJson('/api/exec', { mode: 'autoReview', reviewed: true, command: 'Write-Output review-path', cwd: ws, timeoutMs: 15000 });
  assert.equal(r.data.ok, true, JSON.stringify(r.data));
  assert.match(r.data.stdout, /review-path/);
  // autoReview without reviewed=true is blocked even through the legacy compatibility endpoint.
  r = await postJson('/api/exec', { mode: 'autoReview', command: 'Write-Output review-bypass', cwd: ws, timeoutMs: 15000 });
  assert.equal(r.data.ok, false, JSON.stringify(r.data));
  assert.match(r.data.error, /自动审查尚未通过/);
  r = await postJson('/api/fs/read', { mode: 'unknown-mode', path: path.join(ws, 'note.txt') });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /未知权限模式/);
});

test('desktop shell: real WebView2 window loads embedded white UI (no system browser automation)', { skip: !isWin }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'boundlss-smoke-'));
  const reportPath = path.join(tmp, 'report.json');
  try {
    const r = spawnSync(EXE, ['--smoke-test', reportPath], { encoding: 'utf8', timeout: 45000 });
    assert.equal(r.status, 0, `smoke exit status ${r.status} stderr=${r.stderr}`);
    assert.ok(fs.existsSync(reportPath), 'smoke report written');
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.equal(report.app, 'boundlss');
    assert.equal(report.mode, 'desktop-webview2');
    assert.match(report.webview2, /^\d+\.\d+\.\d+/);
    assert.match(report.title, /boundlss/);
    assert.match(report.source, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    assert.ok(report.script.includes('hasApp\\":true') || report.script.includes('"hasApp":true'), 'UI mounted inside WebView2');
    assert.ok(report.script.includes('无界工作，无限可能') || report.script.includes('本地智能工作台'), 'home UI rendered');
    assert.ok(report.durationMs > 0 && report.durationMs < 30000, 'render timing recorded');
    const profile = path.join(os.homedir(), 'AppData', 'Local', 'boundlss', 'WebView2-smoke');
    assert.ok(fs.existsSync(profile), 'isolated WebView2 profile created for smoke test');
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('desktop shortcut: boundlss.lnk points to exe with app icon and working directory', { skip: !isWin }, () => {
  const lnk = path.join(os.homedir(), 'Desktop', 'boundlss.lnk');
  assert.ok(fs.existsSync(lnk), 'desktop shortcut exists');
  const script = `$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${lnk.replace(/'/g, "''")}'); Write-Output ($s.TargetPath + '|' + $s.WorkingDirectory + '|' + $s.IconLocation + '|' + $s.Description)`;
  const r = spawnSync(PS_EXE, ['-NoProfile', '-Command', script], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const [target, cwd, icon, desc] = r.stdout.trim().split('|');
  assert.equal(path.resolve(target), EXE, 'shortcut targets boundlss.exe');
  assert.equal(path.resolve(cwd), DESKTOP_DIR, 'shortcut working directory');
  assert.match(icon, /boundlss\.exe,0$|app\.ico,0$/, 'shortcut icon set');
  assert.match(desc, /boundlss/);
});

test('desktop app: default launch binds 47913, shows boundlss window, no cmd/browser parent', { skip: !isWin }, async (t) => {
  const lnk = path.join(os.homedir(), 'Desktop', 'boundlss.lnk');
  assert.ok(fs.existsSync(lnk));
  // If the user already has boundlss open, avoid spawning a second instance.
  let already = false;
  try {
    const h = await fetch('http://127.0.0.1:47913/api/health');
    if (h.ok) {
      const j = await h.json();
      already = j.app === 'boundlss';
    }
  } catch { /* not running */ }

  if (already) {
    t.diagnostic('boundlss already running on 47913; skipping launch check');
    return;
  }

  const child = spawn(EXE, [], { stdio: 'ignore', windowsHide: false });
  t.after(() => {
    try { spawnSync(TASKKILL_EXE, ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
  });
  const health = await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`boundlss exited early: ${child.exitCode}`);
    const r = await fetch('http://127.0.0.1:47913/api/health');
    return r.ok ? await r.json() : null;
  }, 'default desktop port 47913');
  assert.equal(health.app, 'boundlss');
  assert.equal(health.proxy, 'https-only');

  const title = await waitFor(() => {
    const r = spawnSync(PS_EXE, ['-NoProfile', '-Command', `$p=Get-Process -Id ${child.pid}; if($p){$p.MainWindowTitle}else{''}`], { encoding: 'utf8' });
    const s = r.stdout.trim();
    return s || '';
  }, 'boundlss window title');
  assert.match(title, /boundlss/);

  // Background-running optimization: minimize suspends/lowers WebView2 memory; restore must not crash the shell.
  const minmaxScript = [
    "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class W { [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr h, int n); }';",
    `$p=Get-Process -Id ${child.pid};`,
    '[W]::ShowWindow($p.MainWindowHandle,6)|Out-Null;',
    'Start-Sleep -Milliseconds 1300;',
    `$a=Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue; if(-not $a){Write-Output 'dead-after-min';exit};`,
    '[W]::ShowWindow($p.MainWindowHandle,9)|Out-Null;',
    'Start-Sleep -Milliseconds 900;',
    `$b=Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue; if($b){Write-Output ('alive:' + $b.MainWindowTitle)}else{Write-Output 'dead-after-restore'}`
  ].join(' ');
  const minmax = spawnSync(PS_EXE, ['-NoProfile', '-Command', minmaxScript], { encoding: 'utf8', timeout: 20000 });
  assert.match(minmax.stdout.trim(), /^alive:boundlss/, `minimize/restore keeps shell alive: ${minmax.stdout} ${minmax.stderr}`);
  const afterRestore = await fetch('http://127.0.0.1:47913/api/health');
  assert.equal(afterRestore.status, 200, 'embedded server healthy after minimize/restore');

  // Background running (DeepSeek Harness style): closing hides to tray, server and WebView stay alive.
  const hideScript = [
    "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class TrayBg { [DllImport(\"user32.dll\")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l); }';",
    `$p=Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue; if(-not $p){Write-Output 'dead-before';exit};`,
    '[TrayBg]::PostMessage($p.MainWindowHandle,0x0010,[IntPtr]::Zero,[IntPtr]::Zero)|Out-Null;',
    'Start-Sleep -Milliseconds 1100;',
    `$q=Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue; if(-not $q){Write-Output 'dead-after-close';exit};`,
    'Write-Output ("hidden:" + $q.MainWindowHandle + ":" + $q.Responding)',
  ].join(' ');
  const hidden = spawnSync(PS_EXE, ['-NoProfile', '-Command', hideScript], { encoding: 'utf8', timeout: 20000 });
  assert.match(hidden.stdout.trim(), /^hidden:0:True$/, `close hides window to tray and keeps process alive: ${hidden.stdout} ${hidden.stderr}`);
  const hiddenHealth = await fetch('http://127.0.0.1:47913/api/health');
  assert.equal(hiddenHealth.status, 200, 'embedded server stays healthy while running in background');
  assert.equal(child.exitCode, null, 'process is still running after window close');

  // Launching the shortcut again wakes the hidden tray window instead of starting a second app.
  const second = spawnSync(EXE, [], { encoding: 'utf8', timeout: 15000 });
  assert.equal(second.status, 0, `second launch hands off to running instance: ${second.stderr}`);
  const wokenTitle = await waitFor(() => {
    const r = spawnSync(PS_EXE, ['-NoProfile', '-Command', `$p=Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue; if($p){$p.MainWindowTitle}else{''}`], { encoding: 'utf8' });
    return r.stdout.trim() || '';
  }, 'boundlss window woken from tray');
  assert.match(wokenTitle, /boundlss/, 'second launch restores the hidden window');
  assert.equal((await fetch('http://127.0.0.1:47913/api/health')).status, 200, 'server alive after wake');

  const ps = spawnSync(PS_EXE, ['-NoProfile', '-Command',
    `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${child.pid}"; $kids=Get-CimInstance Win32_Process -Filter "ParentProcessId=${child.pid}"; Write-Output ($p.Name + '|' + (($kids | ForEach-Object { $_.Name }) -join ','))`], { encoding: 'utf8' });
  const [name, kids] = ps.stdout.trim().split('|');
  assert.equal(name, 'boundlss.exe');
  assert.ok(!(kids || '').includes('cmd.exe'), 'no cmd.exe child');
  assert.ok((kids || '').includes('msedgewebview2.exe'), 'embedded WebView2 runtime child is used');
  assert.ok(!/(^|,)msedge\.exe/.test(kids || ''), 'no external Edge browser launched');

  // Tray menu "退出 boundlss" (WM_COMMAND id 2) must shut the background process down cleanly.
  const exitScript = [
    "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class TrayExit { [DllImport(\"user32.dll\")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l); }';",
    `$p=Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue; if(-not $p){Write-Output 'dead-before-exit';exit};`,
    '[TrayExit]::PostMessage($p.MainWindowHandle,0x0111,[IntPtr]2,[IntPtr]::Zero)|Out-Null;',
    "Write-Output 'quit-sent'",
  ].join(' ');
  const exitRes = spawnSync(PS_EXE, ['-NoProfile', '-Command', exitScript], { encoding: 'utf8', timeout: 20000 });
  assert.match(exitRes.stdout.trim(), /^quit-sent$/, `tray exit command sent: ${exitRes.stdout} ${exitRes.stderr}`);
  await waitFor(() => child.exitCode !== null, 'tray exit closes the background process', 100);
  assert.equal(child.exitCode, 0, 'process exits cleanly from the tray menu');
});