import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const SRC_DIR = path.join(ROOT, 'build-src', 'src');
const RUNTIME_DIR = path.join(ROOT, 'build-src', 'plugin-runtime');
const LOCAL_DIR = path.join(ROOT, 'build-src', 'desktop', 'web');
const EXE = path.join(ROOT, 'boundlss-desktop', 'boundlss.exe');
const INDEX_HTML = fs.readFileSync(path.join(LOCAL_DIR, 'index.html'), 'utf8');
const APP_JS = fs.readFileSync(path.join(LOCAL_DIR, 'app.js'), 'utf8');
const NodeResponse = globalThis.Response;
const isWin = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, label = 'condition', timeout = 5000) {
  const start = Date.now();
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* retry */
    }
    if (Date.now() - start > timeout) throw new Error(`waitFor timeout: ${label}`);
    await sleep(20);
  }
}

function jsonRes(obj, status = 200) {
  return new NodeResponse(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

// ---------------------------------------------------------------------------
// 1) Rust server API + sandbox + static plugin runtime serving
// ---------------------------------------------------------------------------

test('plugins server: install/install-example/remove/scan/sandbox fs/static assets', { skip: !isWin }, async (t) => {
  assert.ok(fs.existsSync(EXE), 'boundlss.exe exists');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'boundlss-plugin-api-'));
  const dataDir = path.join(tmp, 'data');
  const dshHome = path.join(tmp, 'dshhome');
  const portFile = path.join(tmp, 'port.txt');
  // Fake DSH home: two personal plugins + one DSH profile plugin + one unrelated library.
  const goodDir = path.join(dshHome, 'plugins', 'dsh-good');
  const badDir = path.join(dshHome, 'plugins', 'dsh-bad');
  const profDir = path.join(dshHome, 'profiles', 'desktop', 'node_modules', 'dsh-prof');
  const randomDir = path.join(dshHome, 'profiles', 'desktop', 'node_modules', 'random-lib');
  for (const [dir, pkg, index] of [
    [goodDir, { name: 'dsh-good', version: '1.2.3', description: 'good plugin', type: 'module', main: './index.js', dsh: { bundle: { patch: 'cordis.patch.yml' } } }, "import { defineTool } from '@deepseek-ai/dsh-tools'\nimport fs from 'node:fs'\nexport default { apply() {} }\n"],
    [badDir, { name: 'dsh-bad', version: '0.1.0', description: 'bad plugin', type: 'module', main: 'index.js', dsh: {} }, "import { spawn } from 'node:child_process'\nexport function apply(){}\n"],
    [profDir, { name: 'dsh-prof', version: '2.0.0', description: 'profile plugin', type: 'module', main: 'index.js', dsh: {} }, 'export function apply(){}\n'],
    [randomDir, { name: 'random-lib', version: '1.0.0', main: 'index.js' }, 'module.exports = {}\n'],
  ]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
    fs.writeFileSync(path.join(dir, 'index.js'), index);
  }
  const child = spawn(EXE, ['--server-only', portFile], {
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, BOUNDLSS_PLUGIN_DATA_DIR: dataDir, BOUNDLSS_DSH_HOME: dshHome },
  });
  t.after(() => {
    try {
      spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      try { child.kill(); } catch { /* ignore */ }
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const port = await waitFor(() => {
    if (child.exitCode !== null) throw new Error(`server-only exited ${child.exitCode}`);
    if (!fs.existsSync(portFile)) return 0;
    const n = Number(fs.readFileSync(portFile, 'utf8').trim());
    return Number.isInteger(n) && n > 0 ? n : 0;
  }, 'plugin test server port');
  const base = `http://127.0.0.1:${port}`;
  const post = async (endpoint, body = {}, local = true) => {
    const res = await fetch(`${base}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(local ? { 'x-boundlss-local': '1' } : {}) },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    return { status: res.status, data };
  };

  // Local header is required for plugin API calls.
  const noHeader = await post('/api/plugins/list', {}, false);
  assert.equal(noHeader.status, 403, 'plugin API requires the local header');

  let r = await post('/api/plugins/list');
  assert.equal(r.data.ok, true);
  assert.equal(r.data.plugins.length, 0);
  assert.ok(r.data.dir.startsWith(dataDir), 'plugin dir honors BOUNDLSS_PLUGIN_DATA_DIR');
  assert.ok(r.data.sandboxHome.startsWith(dataDir), 'sandbox home inside data dir');
  const sandboxHome = r.data.sandboxHome;

  // Install built-in example.
  r = await post('/api/plugins/install-example');
  assert.equal(r.data.ok, true);
  assert.equal(r.data.id, 'boundlss-text-kit');
  assert.equal(r.data.name, '文本工具箱');
  r = await post('/api/plugins/list');
  let item = r.data.plugins.find((p) => p.id === 'boundlss-text-kit');
  assert.ok(item, 'example plugin listed');
  assert.equal(item.kind, 'dsh');
  assert.equal(item.compat.ok, true);
  assert.equal(item.icon, 'icon.svg');

  // Static plugin files + runtime shims are served as JS with no-store.
  const jsRes = await fetch(`${base}/plugins/boundlss-text-kit/index.js`);
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get('content-type') || '', /javascript/);
  assert.equal(jsRes.headers.get('cache-control'), 'no-store');
  const jsText = await jsRes.text();
  assert.match(jsText, /defineTool/);
  const svgRes = await fetch(`${base}/plugins/boundlss-text-kit/icon.svg`);
  assert.equal(svgRes.status, 200);
  assert.match(svgRes.headers.get('content-type') || '', /image\/svg\+xml/);
  for (const shim of ['dsh-tools.js', 'schemastery.js', 'node-fs.js', 'node-path.js', 'node-os.js', 'node-crypto.js', 'node-url.js', 'node-perf_hooks.js']) {
    const res = await fetch(`${base}/plugin-runtime/${shim}`);
    assert.equal(res.status, 200, `${shim} served`);
    assert.match(res.headers.get('content-type') || '', /javascript/);
  }
  const traversal = await fetch(`${base}/plugins/boundlss-text-kit/..%2F..%2Fpackage.json`);
  assert.ok(traversal.status === 404 || traversal.status === 400, 'path traversal blocked');

  // Install a DSH folder; duplicate install needs replace.
  r = await post('/api/plugins/install', { source: goodDir, replace: false });
  assert.equal(r.data.ok, true);
  assert.equal(r.data.id, 'dsh-good');
  r = await post('/api/plugins/install', { source: goodDir, replace: false });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /已存在/);
  r = await post('/api/plugins/install', { source: goodDir, replace: true });
  assert.equal(r.data.ok, true);
  r = await post('/api/plugins/list');
  item = r.data.plugins.find((p) => p.id === 'dsh-good');
  assert.ok(item);
  assert.equal(item.compat.ok, true);
  assert.ok(item.compat.shimmed.includes('node:fs'), 'node:fs recorded as shimmed');
  assert.equal(item.entry, 'index.js');
  r = await post('/api/plugins/remove', { id: 'dsh-good' });
  assert.equal(r.data.ok, true);
  r = await post('/api/plugins/remove', { id: 'does-not-exist' });
  assert.equal(r.data.ok, false);

  // Scan DSH home: personal plugins + marked profile plugin; unrelated library filtered.
  r = await post('/api/plugins/scan-dsh');
  assert.equal(r.data.ok, true);
  assert.equal(r.data.exists, true);
  const ids = r.data.candidates.map((c) => c.id).sort();
  assert.deepEqual(ids, ['dsh-bad', 'dsh-good', 'dsh-prof'], 'scan lists DSH plugins only');
  const scannedBad = r.data.candidates.find((c) => c.id === 'dsh-bad');
  assert.equal(scannedBad.compat.ok, false);
  assert.ok(scannedBad.compat.unsupported.some((u) => u.specifier === 'node:child_process'));
  const scannedExample = r.data.candidates.find((c) => c.id === 'boundlss-text-kit');
  assert.equal(scannedExample, undefined, 'installed plugins are not returned as external candidates');

  // Sandbox fs: confined read/write/list/rename; escapes rejected.
  const note = path.join(sandboxHome, 'notes', 'a.txt');
  r = await post('/api/plugins/sandbox/fs', { op: 'writeFile', path: note, data: '你好 sandbox', encoding: 'utf8' });
  assert.equal(r.data.ok, true);
  r = await post('/api/plugins/sandbox/fs', { op: 'readFile', path: note, encoding: 'utf8' });
  assert.equal(r.data.data, '你好 sandbox');
  r = await post('/api/plugins/sandbox/fs', { op: 'stat', path: note });
  assert.equal(r.data.exists, true);
  assert.equal(r.data.isFile, true);
  r = await post('/api/plugins/sandbox/fs', { op: 'readdir', path: path.join(sandboxHome, 'notes') });
  assert.deepEqual(r.data.entries, ['a.txt']);
  const renamed = path.join(sandboxHome, 'notes', 'b.txt');
  r = await post('/api/plugins/sandbox/fs', { op: 'rename', from: note, to: renamed });
  assert.equal(r.data.ok, true);
  r = await post('/api/plugins/sandbox/fs', { op: 'readFile', path: renamed, encoding: 'utf8' });
  assert.equal(r.data.data, '你好 sandbox');
  r = await post('/api/plugins/sandbox/fs', { op: 'mkdtemp', prefix: path.join(sandboxHome, 'tmp', 'x-') });
  assert.equal(r.data.ok, true);
  assert.ok(fs.realpathSync.native(r.data.path).toLowerCase().startsWith(fs.realpathSync.native(sandboxHome).toLowerCase()), 'mkdtemp stays inside sandbox');
  const escape = await post('/api/plugins/sandbox/fs', { op: 'writeFile', path: path.join(sandboxHome, '..', '..', 'escape.txt'), data: 'x', encoding: 'utf8' });
  assert.equal(escape.data.ok, false, 'sandbox escape rejected');
  const escapeAbs = await post('/api/plugins/sandbox/fs', { op: 'readFile', path: 'C:\\Windows\\win.ini', encoding: 'utf8' });
  assert.equal(escapeAbs.data.ok, false, 'absolute out-of-sandbox path rejected');
  assert.equal(fs.existsSync(path.join(sandboxHome, '..', '..', 'escape.txt')), false, 'escape file not written');
});

// ---------------------------------------------------------------------------
// 2) Plugin runtime shims (dsh-tools / schemastery / path / crypto)
// ---------------------------------------------------------------------------

test('plugin shims: defineTool schema, schemastery config, path and crypto helpers', async () => {
  // Serve-like ESM import from source text (package has no "type":"module", so .js files are treated as CJS by Node).
  const importShim = async (name) => {
    const text = fs.readFileSync(path.join(RUNTIME_DIR, name), 'utf8');
    return import(`data:text/javascript;base64,${Buffer.from(text).toString('base64')}`);
  };
  const tools = await importShim('dsh-tools.js');
  const def = tools.defineTool({
    name: 'demo_tool',
    description: 'demo',
    parameters: {
      text: { type: 'string', description: 'text', required: true },
      nested: { type: 'object', properties: { a: { type: 'number' } } },
    },
    execute: async () => 'ok',
  });
  assert.equal(def.parameters.type, 'object');
  assert.deepEqual(def.parameters.required, ['text']);
  assert.equal(def.parameters.properties.text.required, undefined);
  assert.equal(def.parameters.properties.nested.additionalProperties, false);
  assert.equal(def.parameters.additionalProperties, false);
  assert.throws(() => tools.defineTool({ name: 'bad', parameters: {} }), /execute/);

  const { default: z, resolveConfig } = await importShim('schemastery.js');
  const schema = z.object({
    limit: z.number().default(180).description('限制'),
    on: z.boolean().default(true),
    mode: z.union(['fast', 'full']).default('fast'),
    secret: z.string().hidden(true),
  });
  const ui = schema.toUI();
  assert.deepEqual(ui.fields.map((f) => f.key), ['limit', 'on', 'mode', 'secret']);
  assert.equal(ui.fields[0].default, 180);
  assert.equal(ui.fields[3].hidden, true);
  const resolved = resolveConfig(schema, { on: false });
  assert.equal(resolved.on, false);
  assert.equal(resolved.limit, 180);
  assert.equal(resolved.mode, 'fast');

  const p = await importShim('node-path.js');
  assert.equal(p.join('C:\\sandbox\\home', '.dsh', 'token-saver', 'spill'), 'C:\\sandbox\\home\\.dsh\\token-saver\\spill');
  assert.equal(p.dirname('C:\\sandbox\\home\\a.txt'), 'C:\\sandbox\\home');
  assert.equal(p.basename('C:\\sandbox\\home\\a.txt'), 'a.txt');
  assert.equal(p.extname('C:\\sandbox\\home\\a.txt'), '.txt');
  assert.equal(p.resolve('C:\\sandbox', 'a', '..', 'b'), 'C:\\sandbox\\b');
  assert.equal(p.relative('C:\\a\\b', 'C:\\a\\c\\d.txt'), '..\\c\\d.txt');

  const c = await importShim('node-crypto.js');
  const sample = 'boundlss-插件-crypto';
  assert.equal(c.createHash('sha1').update(sample).digest('hex'), crypto.createHash('sha1').update(sample).digest('hex'));
  assert.equal(c.createHash('sha256').update(sample).digest('hex'), crypto.createHash('sha256').update(sample).digest('hex'));
  assert.match(c.randomUUID(), /^[0-9a-f-]{36}$/);
});

// ---------------------------------------------------------------------------
// 3) Plugin runtime logic: activate, tools, prompts, hooks, config, permissions
// ---------------------------------------------------------------------------

test('plugin runtime: activation, tools, prompt sections, hooks, config, enable/disable, permissions', async () => {
  const built = await build({
    entryPoints: [path.join(SRC_DIR, 'plugins.js')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
    define: { __BOUNDLSS_PLUGIN_DESKTOP__: 'true' },
  });
  const permBuilt = await build({
    entryPoints: [path.join(SRC_DIR, 'permissions.js')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
  });
  const store = new Map();
  const prevStorage = globalThis.localStorage;
  const prevFetch = globalThis.fetch;
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  let plugins = [
    { id: 'dsh-good', name: 'dsh-good', version: '1.0.0', description: 'good', kind: 'dsh', entry: 'index.js', icon: '', compat: { ok: true, shimmed: ['node:fs'], unsupported: [] }, hasConfig: false },
    { id: 'dsh-bad', name: 'dsh-bad', version: '0.1.0', description: 'bad', kind: 'dsh', entry: 'index.js', icon: '', compat: { ok: false, shimmed: [], unsupported: [{ specifier: 'node:child_process', reason: 'Node 专属模块暂不支持' }] }, hasConfig: false },
  ];
  globalThis.fetch = async (url, init = {}) => {
    const s = String(url);
    if (s === '/api/plugins/list') return jsonRes({ ok: true, dir: 'C:\\Temp\\boundlss\\plugins', sandboxHome: 'C:\\Temp\\sandbox\\home', sandboxRoot: 'C:\\Temp\\sandbox', plugins });
    if (s === '/api/plugins/remove') {
      const body = JSON.parse(init.body || '{}');
      plugins = plugins.filter((p) => p.id !== body.id);
      return jsonRes({ ok: true, id: body.id });
    }
    throw new Error(`unexpected fetch ${s}`);
  };
  const mod = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
  const perm = await import(`data:text/javascript;base64,${Buffer.from(permBuilt.outputFiles[0].text).toString('base64')}`);
  const prevLocal = globalThis.localStorage;
  try {
    mod._runtime.runtime.local = true;
    mod.setPluginImporterForTest(async (url) => {
      const id = decodeURIComponent(url.split('/')[2]);
      return {
        name: id,
        Config: {
          toUI: () => ({
            fields: [
              { key: 'limit', type: 'number', default: 120, description: '限制' },
              { key: 'notify', type: 'boolean', default: true },
            ],
          }),
          resolve: (raw) => ({ limit: Number.isFinite(Number(raw.limit)) ? Number(raw.limit) : 120, notify: raw.notify !== false }),
        },
        apply(ctx, config) {
          ctx.tools.register({
            name: 'good_echo',
            description: '回声',
            parameters: { text: { type: 'string', required: true } },
            execute: async (args) => ({ content: [{ type: 'text', text: `${id}:${args.text}:${config.limit}` }] }),
          });
          ctx.systemPrompt.section({ name: 'good-section', order: 401, text: `来自插件 ${id} 的提示词` });
          ctx.on('tools/post-execute', async (exec, result, next) => {
            const decision = await next();
            if (exec.name === 'good_echo' && decision?.kind === 'accept') {
              const original = (result.content || []).map((b) => b.text || '').join('');
              return { ...decision, content: [{ type: 'text', text: `[hook]${original}` }] };
            }
            return decision;
          });
          ctx.on('agent/pre-step', async (_payload, next) => {
            const base = await next();
            return { messages: [...(base.messages || []), { role: 'system', content: 'pre-step-added' }] };
          });
        },
      };
    });

    const list = await mod.syncPlugins();
    assert.equal(list.length, 2);
    const good = list.find((p) => p.id === 'dsh-good');
    const bad = list.find((p) => p.id === 'dsh-bad');
    assert.equal(good.status, 'active');
    assert.equal(good.toolCount, 1);
    assert.equal(good.sectionCount, 1);
    assert.equal(good.hookCount, 2);
    assert.equal(good.config.limit, 120);
    assert.deepEqual(good.configFields.map((f) => f.key), ['limit', 'notify']);
    assert.equal(bad.status, 'blocked');
    assert.match(bad.error, /node:child_process/);
    assert.equal(mod.activePluginCount(), 1);
    const stats = mod.pluginRuntimeStats();
    assert.deepEqual({ installed: stats.installed, active: stats.active, tools: stats.tools, sections: stats.sections, hooks: stats.hooks }, { installed: 2, active: 1, tools: 1, sections: 1, hooks: 2 });

    assert.ok(mod.isPluginTool('good_echo'));
    assert.equal(mod.pluginToolDefs().length, 1);
    assert.equal(mod.pluginToolDefs()[0].function.parameters.required[0], 'text');
    assert.match(mod.pluginSystemSections()[0].text, /来自插件 dsh-good/);

    const exec = await mod.executePluginTool('good_echo', { text: 'hi' });
    assert.equal(exec.ok, true);
    assert.equal(exec.modelText, 'dsh-good:hi:120');
    assert.equal(exec.ui.kind, 'plugin');
    assert.equal(exec.ui.pluginId, 'dsh-good');

    // post-execute hook replaces what the model sees.
    const out = await mod.runPluginPostExecute({ name: 'good_echo', arguments: { text: 'hi' } }, { ok: true, modelText: 'dsh-good:hi:120', ui: exec.ui });
    assert.equal(out.modelText, '[hook]dsh-good:hi:120');
    // pre-step hook appends messages.
    const messages = await mod.runPluginPreStep({ session: { id: 's1' }, step: 1, phase: 'main', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(messages.length, 2);
    assert.equal(messages[1].content, 'pre-step-added');

    // Config save hot-reloads and persists in plugin prefs.
    const rec = await mod.savePluginConfig('dsh-good', { limit: 256, notify: false });
    assert.equal(rec.status, 'active');
    assert.equal(rec.config.limit, 256);
    assert.equal(rec.config.notify, false);
    const exec2 = await mod.executePluginTool('good_echo', { text: 'again' });
    assert.equal(exec2.modelText, 'dsh-good:again:256');

    // Permission gate: plugin tools require at least readOnly (chat-only denies).
    perm.setPluginToolPredicate((n) => n === 'good_echo');
    assert.equal(perm.checkToolPermission('chat', 'good_echo').allowed, false);
    assert.equal(perm.checkToolPermission('readOnly', 'good_echo').allowed, true);
    assert.equal(perm.checkToolPermission('readOnly', 'good_echo').plugin, true);
    assert.equal(perm.checkToolPermission('workspaceWrite', 'good_echo').allowed, true);

    // Enable / disable removes and restores the tool.
    await mod.setPluginEnabled('dsh-good', false);
    assert.equal(mod.isPluginTool('good_echo'), false);
    await mod.setPluginEnabled('dsh-good', true);
    assert.equal(mod.isPluginTool('good_echo'), true);

    // Reload keeps single registration (no duplicate tools, no duplicate sections).
    await mod.reloadPluginById('dsh-good');
    assert.equal(mod.pluginSystemSections().length, 1);
    assert.equal(mod.pluginToolDefs().length, 1);

    // Remove cleans up.
    await mod.removePluginById('dsh-good');
    assert.equal(mod.isPluginTool('good_echo'), false);
    assert.equal((await mod.syncPlugins()).length, 1);
  } finally {
    globalThis.localStorage = prevLocal;
    globalThis.fetch = prevFetch;
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

// ---------------------------------------------------------------------------
// 4) Local UI: plugins page, config modal, toggles, install/scan/remove
// ---------------------------------------------------------------------------

test('local UI: plugins slot page renders cards, config modal, toggle, install, scan and remove', async () => {
  const errors = [];
  const logs = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push(`jsdomError: ${e.message || e}`));
  vc.on('error', (...a) => logs.push(a.join(' ')));
  vc.on('warn', (...a) => logs.push(a.join(' ')));
  const dom = new JSDOM(INDEX_HTML.replace(/<script[^>]*src=["'][^"']+["'][^>]*><\/script>/i, ''), {
    url: 'http://127.0.0.1:47913/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole: vc,
  });
  const win = dom.window;
  const doc = win.document;
  win.AbortController = globalThis.AbortController;
  win.TextDecoder = globalThis.TextDecoder;
  win.TextEncoder = globalThis.TextEncoder;
  win.Response = NodeResponse;
  let serverPlugins = [
    { id: 'dsh-good', name: 'dsh-good', version: '1.0.0', description: '演示插件：注册工具、提示词和钩子', kind: 'dsh', entry: 'index.js', icon: '', compat: { ok: true, shimmed: ['node:fs'], unsupported: [] }, hasConfig: false },
    { id: 'dsh-bad', name: 'dsh-bad', version: '0.2.0', description: '依赖命令执行', kind: 'dsh', entry: 'index.js', icon: '', compat: { ok: false, shimmed: [], unsupported: [{ specifier: 'node:child_process', reason: 'Node 专属模块暂不支持' }] }, hasConfig: false },
    { id: 'native-off', name: '原生小工具', version: '0.1.0', description: 'boundlss 原生插件', kind: 'native', entry: 'index.js', icon: '', compat: { ok: true, shimmed: [], unsupported: [] }, hasConfig: false },
  ];
  const fetchLog = [];
  const importerCalls = [];
  win.fetch = async (url, init = {}) => {
    const s = String(url);
    const body = init.body ? String(init.body) : '';
    fetchLog.push({ url: s, method: init.method || 'GET', body });
    if (s === '/api/plugins/list') {
      return jsonRes({ ok: true, dir: 'C:\\Users\\Demo\\AppData\\Local\\boundlss\\plugins', sandboxHome: 'C:\\Temp\\sandbox\\home', sandboxRoot: 'C:\\Temp\\sandbox', plugins: serverPlugins });
    }
    if (s === '/api/plugins/install') {
      const { source, replace } = JSON.parse(body || '{}');
      const src = String(source);
      if (src.includes('dsh-scan')) {
        if (!serverPlugins.some((p) => p.id === 'dsh-scan')) serverPlugins.push({ id: 'dsh-scan', name: 'dsh-scan', version: '0.9.0', description: '从 DSH 扫描并植入的插件', kind: 'dsh', entry: 'index.js', icon: '', compat: { ok: true, shimmed: [], unsupported: [] }, hasConfig: false });
        return jsonRes({ ok: true, id: 'dsh-scan', name: 'dsh-scan' });
      }
      if (!src.includes('installed')) return jsonRes({ ok: false, error: '插件文件夹缺少 package.json' }, 400);
      const exists = serverPlugins.some((p) => p.id === 'demo-install');
      if (exists && !replace) return jsonRes({ ok: false, error: '插件「demo-install」已存在，请先移除或选择覆盖' }, 400);
      if (!exists) serverPlugins.push({ id: 'demo-install', name: 'demo-install', version: '1.0.0', description: '刚刚植入的插件', kind: 'dsh', entry: 'index.js', icon: '', compat: { ok: true, shimmed: [], unsupported: [] }, hasConfig: false });
      return jsonRes({ ok: true, id: 'demo-install', name: 'demo-install' });
    }
    if (s === '/api/plugins/install-example') {
      if (!serverPlugins.some((p) => p.id === 'boundlss-text-kit')) serverPlugins.push({ id: 'boundlss-text-kit', name: '文本工具箱', version: '1.0.0', description: '示例', kind: 'dsh', entry: 'index.js', icon: '', compat: { ok: true, shimmed: [], unsupported: [] }, hasConfig: false });
      return jsonRes({ ok: true, id: 'boundlss-text-kit', name: '文本工具箱' });
    }
    if (s === '/api/plugins/remove') {
      const { id } = JSON.parse(body || '{}');
      serverPlugins = serverPlugins.filter((p) => p.id !== id);
      return jsonRes({ ok: true, id });
    }
    if (s === '/api/plugins/scan-dsh') {
      return jsonRes({
        ok: true,
        root: 'C:\\Users\\test\\.dsh',
        exists: true,
        candidates: [
          { id: 'dsh-scan', name: 'dsh-scan', version: '0.9.0', description: '从 DSH 扫描到的插件', kind: 'dsh', entry: 'index.js', sourcePath: 'C:\\Users\\test\\.dsh\\plugins\\dsh-scan', installed: serverPlugins.some((p) => p.id === 'dsh-scan'), compat: { ok: true, shimmed: ['node:fs'], unsupported: [] } },
          { id: 'dsh-bad', name: 'dsh-bad', version: '0.1.0', description: '不兼容插件', kind: 'dsh', entry: 'index.js', sourcePath: 'C:\\Users\\test\\.dsh\\plugins\\dsh-bad', installed: false, compat: { ok: false, shimmed: [], unsupported: [{ specifier: 'node:child_process', reason: 'Node 专属模块暂不支持' }] } },
        ],
      });
    }
    if (s.startsWith('/api/proxy?')) return jsonRes({ data: [] });
    throw new Error(`unexpected fetch: ${s}`);
  };
  win.__BOUNDLSS_PLUGIN_IMPORTER__ = async (url) => {
    const id = decodeURIComponent(String(url).split('/')[2]);
    importerCalls.push({ id, url });
    return {
      name: id,
      Config: {
        toUI: () => ({
          fields: [
            { key: 'limit', type: 'number', default: 120, description: '最大字数' },
            { key: 'notify', type: 'boolean', default: true, description: '完成后提醒' },
            { key: 'mode', type: 'string', enumOptions: ['fast', 'full'], default: 'fast', description: '模式' },
          ],
        }),
        resolve: (raw) => ({ limit: Number.isFinite(Number(raw.limit)) ? Number(raw.limit) : 120, notify: raw.notify !== false, mode: raw.mode || 'fast' }),
      },
      apply(ctx) {
        ctx.tools.register({
          name: id === 'dsh-good' ? 'good_echo' : id === 'native-off' ? 'native_ping' : `tool_${id.replace(/[^a-zA-Z0-9_]/g, '_')}`,
          description: '演示工具',
          parameters: { text: { type: 'string', required: true } },
          execute: async (args) => `echo:${args.text || ''}`,
        });
        ctx.systemPrompt.section({ name: `section-${id}`, order: 500, text: `来自 ${id} 的提示词` });
        ctx.on('tools/post-execute', async (_exec, _result, next) => next());
      },
    };
  };
  win.eval(APP_JS);
  const app = {
    win,
    doc,
    errors,
    logs,
    fetchLog,
    q: (sel) => doc.querySelector(sel),
    qa: (sel) => Array.from(doc.querySelectorAll(sel)),
    click(sel) {
      const el = typeof sel === 'string' ? doc.querySelector(sel) : sel;
      if (!el) throw new Error(`click target not found: ${sel}`);
      el.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
      return el;
    },
    input(sel, value) {
      const el = doc.querySelector(sel);
      if (!el) throw new Error(`input target not found: ${sel}`);
      el.value = value;
      el.dispatchEvent(new win.Event('input', { bubbles: true }));
      return el;
    },
    change(sel, value) {
      const el = doc.querySelector(sel);
      if (!el) throw new Error(`change target not found: ${sel}`);
      if (el.type === 'checkbox' || el.type === 'radio') el.checked = !!value;
      else el.value = value;
      el.dispatchEvent(new win.Event('change', { bubbles: true }));
      return el;
    },
    snapshot() {
      const raw = win.localStorage.getItem('boundlss.state.v1');
      return raw ? JSON.parse(raw) : null;
    },
    async wait(fn, label, timeout) {
      return waitFor(fn, label, timeout);
    },
  };
  await waitFor(() => doc.querySelector('#app-shell') || doc.querySelector('.boot-fatal'), 'app mount');
  assert.equal(doc.querySelector('.boot-fatal'), null, 'app boots without fatal error');
  // Sidebar entry shows active plugin count after boot sync.
  await app.wait(() => (app.q('[data-action="go-view"][data-view="plugins"]')?.textContent || '').includes('2'), 'plugin nav count');
  app.click('[data-action="go-view"][data-view="plugins"]');
  await app.wait(() => app.q('.plugins-view') && app.qa('.plugin-card').length === 3, 'plugins view cards');

  assert.equal(app.qa('.plugin-card.status-active').length, 2, 'two active plugins');
  assert.equal(app.qa('.plugin-card.status-blocked').length, 1, 'one blocked plugin');
  const goodCard = app.q('.plugin-card[data-plugin-id="dsh-good"]');
  assert.ok(goodCard.classList.contains('status-active'));
  assert.match(goodCard.textContent, /DSH 兼容/);
  assert.match(goodCard.textContent, /good_echo/);
  assert.match(goodCard.textContent, /运行中/);
  assert.match(goodCard.textContent, /兼容垫片 1/);
  assert.equal(goodCard.querySelector('.switch input').disabled, false);
  const badCard = app.q('.plugin-card[data-plugin-id="dsh-bad"]');
  assert.ok(badCard.classList.contains('status-blocked'));
  assert.match(badCard.textContent, /不兼容/);
  assert.match(badCard.querySelector('.plugin-error').textContent, /node:child_process/);
  assert.equal(badCard.querySelector('.switch input').disabled, true, 'blocked plugin switch disabled');
  const nativeCard = app.q('.plugin-card[data-plugin-id="native-off"]');
  assert.ok(nativeCard.querySelector('[data-action="plugin-config-open"]'), 'config button appears for plugin with config schema');
  assert.match(app.q('.plugin-deck-stats').textContent.replace(/\s+/g, ' '), /已植入 3|3 已植入|已植入/);
  assert.match(app.q('.plugin-deck').textContent, /插件插槽/);
  assert.match(app.q('.plugin-deck').textContent, /boundlss\\plugins/);

  // Config modal: form fields from Config.toUI, save persists and hot reloads.
  app.click('.plugin-card[data-plugin-id="native-off"] [data-action="plugin-config-open"]');
  await app.wait(() => app.q('[data-overlay="plugin-config"]'), 'config modal');
  assert.ok(app.q('input[data-input="plugin-config"][data-field="limit"]'), 'number field rendered');
  assert.ok(app.q('input[data-change="plugin-config-bool"][data-field="notify"]'), 'boolean field rendered');
  assert.ok(app.q('select[data-change="plugin-config-field"][data-field="mode"]'), 'enum select rendered');
  app.input('input[data-input="plugin-config"][data-field="limit"]', '256');
  app.change('input[data-change="plugin-config-bool"][data-field="notify"]', false);
  app.change('select[data-change="plugin-config-field"][data-field="mode"]', 'full');
  app.click('[data-action="plugin-config-save"]');
  await app.wait(() => !app.q('[data-overlay="plugin-config"]'), 'config modal closed');
  const snapCfg = await app.wait(() => {
    const s = app.snapshot();
    return s?.pluginPrefs?.['native-off']?.config?.limit === 256 ? s : null;
  }, 'plugin config persisted');
  assert.equal(snapCfg.pluginPrefs['native-off'].config.notify, false);
  assert.equal(snapCfg.pluginPrefs['native-off'].config.mode, 'full');
  assert.ok(Array.isArray(snapCfg.pluginPrefs['native-off'].configFields), 'config schema cached for next boot');
  assert.ok(importerCalls.filter((c) => c.id === 'native-off').length >= 2, 'plugin hot-reloaded after config save');

  // Toggle off / on.
  app.change('.plugin-card[data-plugin-id="native-off"] input[data-change="plugin-toggle"]', false);
  await app.wait(() => app.q('.plugin-card[data-plugin-id="native-off"]')?.classList.contains('is-off'), 'plugin disabled card');
  assert.match(app.q('.plugin-card[data-plugin-id="native-off"] .plugin-status').textContent, /已停用/);
  assert.ok(!app.q('.plugin-card[data-plugin-id="native-off"]')?.textContent.includes('native_ping'));
  await app.wait(() => app.snapshot()?.pluginPrefs?.['native-off']?.enabled === false, 'disabled pref persisted');
  // Cached config schema keeps the config button available while the plugin is off.
  assert.ok(app.q('.plugin-card[data-plugin-id="native-off"] [data-action="plugin-config-open"]'), 'config button survives disable');
  app.change('.plugin-card[data-plugin-id="native-off"] input[data-change="plugin-toggle"]', true);
  await app.wait(() => app.q('.plugin-card[data-plugin-id="native-off"]')?.classList.contains('status-active'), 'plugin re-enabled');
  assert.ok(app.q('.plugin-card[data-plugin-id="native-off"]')?.textContent.includes('native_ping'));

  // Install modal: empty path validation then install a folder.
  app.click('.page-head [data-action="plugin-install-open"]');
  await app.wait(() => app.q('[data-overlay="plugin-install"]'), 'install modal');
  app.click('[data-action="plugin-install-submit"]');
  await app.wait(() => /请填写或选择插件文件夹路径/.test(app.q('[data-overlay="plugin-install"]')?.textContent || ''), 'empty path error');
  app.input('#plugin-install-path', 'C:\\demo\\installed');
  app.click('[data-action="plugin-install-submit"]');
  await app.wait(() => !app.q('[data-overlay="plugin-install"]') && app.q('.plugin-card[data-plugin-id="demo-install"]'), 'installed plugin card');
  const installCall = fetchLog.find((f) => f.url === '/api/plugins/install');
  assert.equal(JSON.parse(installCall.body).source, 'C:\\demo\\installed');
  await app.wait(() => app.q('.plugin-card[data-plugin-id="demo-install"]')?.classList.contains('status-active'), 'installed plugin active');

  // Scan modal: lists DSH candidates and installs one.
  app.click('.page-head [data-action="plugin-scan-dsh"]');
  await app.wait(() => app.q('[data-overlay="plugin-scan"]') && app.qa('.plugin-scan-row').length === 2, 'scan modal rows');
  assert.equal(app.qa('.plugin-scan-row').length, 2);
  assert.match(app.q('.plugin-scan-row[data-scan-id="dsh-scan"]').textContent, /从 DSH 扫描到的插件/);
  const badRow = app.q('.plugin-scan-row[data-scan-id="dsh-bad"]');
  assert.match(badRow.textContent, /不兼容/);
  app.click('.plugin-scan-row[data-scan-id="dsh-scan"] [data-action="plugin-scan-install"]');
  await app.wait(() => /已植入/.test(app.q('.plugin-scan-row[data-scan-id="dsh-scan"]')?.textContent || ''), 'scan candidate installed');
  app.click('[data-overlay="plugin-scan"] [data-action="modal-close"]');
  await app.wait(() => !app.q('[data-overlay="plugin-scan"]') && app.q('.plugin-card[data-plugin-id="dsh-scan"].status-active'), 'scanned plugin active');

  // Remove with confirm dialog.
  app.click('.plugin-card[data-plugin-id="dsh-good"] [data-action="plugin-remove-confirm"]');
  await app.wait(() => app.q('[data-overlay="confirm"]') || app.q('.confirm-modal'), 'remove confirm');
  app.click('[data-action="confirm-ok"]');
  await app.wait(() => !app.q('.plugin-card[data-plugin-id="dsh-good"]') && !app.q('[data-overlay="confirm"]'), 'plugin removed');
  assert.ok(fetchLog.some((f) => f.url === '/api/plugins/remove' && f.body.includes('dsh-good')));

  // Separate test page (empty state) is covered by the fresh boot helpers in ui-local.
  assert.deepEqual(errors, [], `no jsdom errors: ${errors.join('; ')} ${logs.join('; ')}`);
});