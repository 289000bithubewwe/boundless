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
  assert.equal(item.kind, 'native');
  assert.equal(item.manifestVersion, 2, 'text kit is upgraded to native manifest v2');
  assert.equal(item.compat.ok, true);
  assert.equal(item.icon, 'icon.svg');
  assert.equal(item.preflight.ok, true);
  assert.equal(item.preflight.warningCount, 0);
  assert.equal(
    item.preflight.summary,
    '预检通过：清单与依赖完整，可直接植入',
    'upgraded official example passes preflight cleanly',
  );
  assert.ok(fs.existsSync(path.join(dataDir, 'plugins', 'boundlss-text-kit', 'plugin.json')), 'native plugin.json written');
  assert.ok(!fs.existsSync(path.join(dataDir, 'plugins', 'boundlss-text-kit', 'package.json')), 'legacy package.json removed');
  assert.ok(!fs.existsSync(path.join(dataDir, 'plugins', 'boundlss-text-kit', 'cordis.patch.yml')), 'legacy cordis patch removed');

  // Static plugin files + runtime shims are served as JS with no-store.
  const jsRes = await fetch(`${base}/plugins/boundlss-text-kit/index.js`);
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get('content-type') || '', /javascript/);
  assert.equal(jsRes.headers.get('cache-control'), 'no-store');
  const jsText = await jsRes.text();
  assert.match(jsText, /export function apply/);
  assert.match(jsText, /text_inspect/);
  assert.doesNotMatch(jsText, /@deepseek-ai\//, 'official text kit no longer depends on DSH shims');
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

  // Rust plugin converter: auto-detect / rewrite CJS / shims / manifest generation / preflight + install.
  const convSrc = path.join(tmp, 'converter-src');
  const cjsDir = path.join(convSrc, 'cjs-plugin');
  fs.mkdirSync(cjsDir, { recursive: true });
  fs.writeFileSync(path.join(cjsDir, 'package.json'), JSON.stringify({ name: 'cjs-plugin', version: '0.3.0', main: 'index.js' }));
  fs.writeFileSync(path.join(cjsDir, 'data.json'), JSON.stringify({ label: 'from-json' }));
  fs.writeFileSync(
    path.join(cjsDir, 'index.js'),
    "const path = require('node:path');\nconst { EventEmitter } = require('events');\nconst data = require('./data.json');\nmodule.exports = { apply(ctx) { ctx.tools.register({ name: 'cjs_echo', description: 'echo', execute(args) { return path.basename(String(args.text || '')) + data.label + typeof EventEmitter; } }); } };\n",
  );
  r = await post('/api/framework/convert/analyze', { source: cjsDir });
  assert.equal(r.data.ok, true);
  assert.equal(r.data.convertible, true, 'CJS plugin is convertible');
  assert.equal(r.data.sourceFormat, 'commonjs');
  assert.equal(r.data.targetManifest, 2);
  assert.ok(r.data.capabilities.includes('tools'), 'tools capability inferred');
  assert.ok(r.data.features.some((f) => /CommonJS → ESM/.test(f)), 'CJS rewrite listed');
  assert.ok(r.data.features.some((f) => /垫片 events/.test(f)), 'events shim listed');
  assert.match(JSON.stringify(r.data.contributes || {}), /cjs_echo/);
  assert.deepEqual(r.data.blockers, []);

  const plainDir = path.join(convSrc, 'plain-tool');
  fs.mkdirSync(plainDir, { recursive: true });
  fs.writeFileSync(path.join(plainDir, 'hello.js'), 'module.exports = { apply() {} };\n');
  r = await post('/api/plugins/preflight', { source: plainDir });
  assert.equal(r.data.ok, true);
  assert.equal(r.data.preflight.installable, false);
  assert.equal(r.data.conversionPlan.convertible, true, 'manifest-less script gets a conversion plan');
  assert.equal(r.data.conversionPlan.sourceFormat, 'script');

  const badConvDir = path.join(convSrc, 'bad-convert');
  fs.mkdirSync(badConvDir, { recursive: true });
  fs.writeFileSync(path.join(badConvDir, 'package.json'), JSON.stringify({ name: 'bad-convert', version: '0.1.0', main: 'index.js', dsh: {} }));
  fs.writeFileSync(path.join(badConvDir, 'index.js'), "import { spawn } from 'node:child_process';\nexport function apply() {}\n");
  r = await post('/api/framework/convert/analyze', { source: badConvDir });
  assert.equal(r.data.ok, true);
  assert.equal(r.data.convertible, false);
  assert.ok(r.data.blockers.some((b) => /node:child_process/.test(b)), 'unsafe Node module blocks conversion');

  r = await post('/api/framework/convert/run', { source: cjsDir, install: true });
  assert.equal(r.data.ok, true);
  assert.equal(r.data.converted, true);
  assert.equal(r.data.installed, true);
  assert.equal(r.data.id, 'cjs-plugin');
  assert.equal(r.data.preflight.installable, true, 'converted plugin passes preflight');
  assert.equal(r.data.conversion?.engine, 'rust');
  const convertedEntry = await fetch(`${base}/plugins/cjs-plugin/index.js`);
  assert.equal(convertedEntry.status, 200);
  const convertedText = await convertedEntry.text();
  assert.match(convertedText, /import \* as __bls_imp_0 from "node:path"/);
  assert.match(convertedText, /export default __bls_module.exports/);
  assert.ok(fs.existsSync(path.join(dataDir, 'plugins', 'cjs-plugin', '__boundlss_shims__', 'events.mjs')), 'events shim materialized');
  assert.ok(fs.existsSync(path.join(dataDir, 'plugins', 'cjs-plugin', 'data.json.mjs')), 'JSON module converted');
  const listedConv = (await post('/api/plugins/list')).data.plugins.find((p) => p.id === 'cjs-plugin');
  assert.ok(listedConv, 'converted plugin listed');
  assert.equal(listedConv.conversion.engine, 'rust', 'conversion metadata exposed to UI');
  assert.ok(listedConv.capabilities.includes('tools'));
  assert.equal(listedConv.preflight.installable, true);

  r = await post('/api/framework/convert/run', { source: plainDir, install: true });
  assert.equal(r.data.ok, true);
  assert.equal(r.data.converted, true);
  assert.equal(r.data.installed, true);
  assert.equal(r.data.id, 'plain-tool');

  r = await post('/api/framework/convert/run', { source: badConvDir, install: true });
  assert.equal(r.data.ok, false, 'unconvertible plugin is rejected');
  assert.match(r.data.error || '', /node:child_process/);
  // The old plugin-subsystem endpoint is gone: converter is now a core framework service.
  r = await post('/api/plugins/convert/analyze', { source: cjsDir });
  assert.equal(r.data.ok, false, 'legacy plugin converter route removed');
});

// ---------------------------------------------------------------------------
// 1b) Plugin platform 2.0 server API: manifest v2 preflight, examples,
//     template, upgrade backup + rollback
// ---------------------------------------------------------------------------

test('plugins platform v2 server: preflight, examples, template, lifecycle backup/rollback', { skip: !isWin }, async (t) => {
  assert.ok(fs.existsSync(EXE), 'boundlss.exe exists');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'boundlss-plugin-v2-'));
  const dataDir = path.join(tmp, 'data');
  const portFile = path.join(tmp, 'port.txt');
  const writePlugin = (dir, manifest, index = 'export function apply() {}\n') => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2));
    if (index !== null) fs.writeFileSync(path.join(dir, 'index.js'), index);
    else fs.rmSync(path.join(dir, 'index.js'), { force: true });
  };
  const child = spawn(EXE, ['--server-only', portFile], {
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, BOUNDLSS_PLUGIN_DATA_DIR: dataDir },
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
  }, 'plugin v2 test server port');
  const base = `http://127.0.0.1:${port}`;
  const post = async (endpoint, body = {}) => {
    const res = await fetch(`${base}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-boundlss-local': '1' },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };
  const listItem = async (id) => (await post('/api/plugins/list')).data.plugins.find((p) => p.id === id);

  // --- Preflight: a v2 manifest with missing/unknown capabilities must be rejected with 缺什么 / 为什么不能装.
  const badDir = path.join(tmp, 'fixture-bad');
  writePlugin(badDir, {
    manifestVersion: 2,
    id: 'fixture-bad',
    name: '缺能力示例',
    version: '1.0.0',
    description: 'preflight negative fixture',
    entry: 'index.js',
    engines: { boundlss: '>=1.2.0' },
    capabilities: ['tools', 'teleport'],
    contributes: {
      tools: ['bad_tool'],
      prompts: ['bad-prompt'],
      panels: [{ id: 'bad-panel', title: '缺 ui.slot 能力' }],
    },
  });
  let r = await post('/api/plugins/preflight', { source: badDir });
  assert.equal(r.data.ok, true, 'preflight endpoint returns info even when not installable');
  assert.equal(r.data.id, 'fixture-bad');
  assert.equal(r.data.installed, false);
  assert.ok(r.data.sourcePath.endsWith('fixture-bad'), 'sourcePath returned');
  assert.ok(r.data.preflight && typeof r.data.preflight === 'object', 'preflight result is nested under .preflight');
  const badPf = r.data.preflight;
  assert.equal(badPf.installable, false);
  assert.ok(badPf.errorCount >= 3, `missing capability errors reported (${badPf.errorCount})`);
  assert.match(badPf.summary, /^缺什么：/, 'summary explicitly says what is missing');
  assert.match(badPf.summary, /为什么不能装：/, 'summary explicitly says why it cannot install');
  const badCodes = badPf.problems.map((p) => p.code);
  assert.ok(badCodes.includes('UNKNOWN_CAPABILITY'), 'unknown capability detected');
  assert.ok(badCodes.includes('MISSING_CAPABILITY'), 'missing capability detected');
  const promptProblem = badPf.problems.find((p) => p.code === 'MISSING_CAPABILITY' && /prompts/.test(p.missing));
  assert.ok(promptProblem, 'missing prompts capability listed');
  assert.ok(promptProblem.title && promptProblem.reason && promptProblem.fix, 'each problem explains missing / why / fix');
  assert.ok(badPf.problems.some((p) => p.code === 'MISSING_CAPABILITY' && /ui\.slot/.test(p.missing)), 'missing ui.slot capability listed');
  assert.ok(badPf.problems.some((p) => p.code === 'UNKNOWN_CAPABILITY' && p.missing === 'teleport'));

  // Install must be blocked by the same preflight, and report the reason.
  r = await post('/api/plugins/install', { source: badDir, replace: false });
  assert.equal(r.data.ok, false, 'preflight errors block installation');
  assert.match(r.data.error, /缺什么：/, 'install error states what is missing');
  assert.match(r.data.error, /为什么不能装：/, 'install error states why it cannot install');
  assert.match(r.data.error, /teleport|prompts|ui\.slot/);
  assert.equal(await listItem('fixture-bad'), undefined, 'blocked plugin was not copied into plugins dir');

  // Missing entry file is also an explicit preflight error.
  const noEntryDir = path.join(tmp, 'fixture-noentry');
  writePlugin(noEntryDir, {
    manifestVersion: 2,
    id: 'fixture-noentry',
    name: '缺入口示例',
    version: '1.0.0',
    entry: 'missing.js',
    engines: { boundlss: '>=1.2.0' },
    capabilities: ['tools'],
    contributes: { tools: ['never_tool'] },
  }, null);
  r = await post('/api/plugins/preflight', { source: noEntryDir });
  assert.equal(r.data.preflight.installable, false);
  const entryProblem = r.data.preflight.problems.find((p) => p.code === 'ENTRY_MISSING');
  assert.ok(entryProblem, 'missing entry reported');
  assert.match(entryProblem.missing, /missing\.js/);
  assert.match(entryProblem.reason, /入口文件 missing\.js 不存在|不存在/);

  // Runtime version mismatch is rejected.
  const futureDir = path.join(tmp, 'fixture-future');
  writePlugin(futureDir, {
    manifestVersion: 2,
    id: 'fixture-future',
    name: '未来版本示例',
    version: '1.0.0',
    entry: 'index.js',
    engines: { boundlss: '>=9.0.0' },
    capabilities: ['tools'],
    contributes: { tools: ['future_tool'] },
  });
  r = await post('/api/plugins/preflight', { source: futureDir });
  assert.equal(r.data.preflight.installable, false);
  assert.ok(r.data.preflight.problems.some((p) => p.code === 'RUNTIME_UNSUPPORTED'), 'runtime version mismatch reported');

  // --- Warnings do not block install; list exposes v2 metadata.
  const warnDir = path.join(tmp, 'fixture-warn');
  writePlugin(warnDir, {
    manifestVersion: 2,
    id: 'fixture-warn',
    name: '带提醒的插件',
    version: '1.0.0',
    description: 'warning fixture',
    entry: 'index.js',
    engines: { boundlss: '>=1.2.0' },
    capabilities: ['tools', 'prompts'],
    contributes: { tools: ['warn_tool'] },
  });
  r = await post('/api/plugins/preflight', { source: warnDir });
  assert.equal(r.data.preflight.installable, true);
  assert.equal(r.data.preflight.errorCount, 0);
  assert.ok(r.data.preflight.warningCount >= 1, 'empty prompts contributes warns');
  assert.ok(r.data.preflight.problems.some((p) => p.code === 'EMPTY_CONTRIBUTES' && p.severity === 'warning'));
  r = await post('/api/plugins/install', { source: warnDir, replace: false });
  assert.equal(r.data.ok, true, 'warning-only manifest installs');
  assert.equal(r.data.manifestVersion, 2);
  const warnItem = await listItem('fixture-warn');
  assert.equal(warnItem.compatMode, 'v2');
  assert.equal(warnItem.manifestVersion, 2);
  assert.deepEqual(warnItem.capabilities, ['tools', 'prompts']);
  assert.deepEqual(warnItem.contributes.tools, ['warn_tool']);
  assert.equal(warnItem.preflight.installable, true);

  // --- Lifecycle: install v1 -> upgrade v2 (auto backup) -> failed upgrade keeps v2 -> rollback to v1 -> rollback back to v2.
  const lifeDir = path.join(tmp, 'fixture-life');
  const lifeManifest = (version) => ({
    manifestVersion: 2,
    id: 'fixture-life',
    name: '生命周期示例',
    version,
    description: `lifecycle ${version}`,
    entry: 'index.js',
    engines: { boundlss: '>=1.2.0' },
    capabilities: ['tools'],
    contributes: { tools: ['life_tool'] },
  });
  writePlugin(lifeDir, lifeManifest('1.0.0'), 'export const version = "1.0.0";\nexport function apply() {}\n');
  r = await post('/api/plugins/install', { source: lifeDir, replace: false });
  assert.equal(r.data.ok, true);
  assert.equal(r.data.version, '1.0.0');
  assert.equal(r.data.backupCount, 0, 'fresh install has no history');

  writePlugin(lifeDir, lifeManifest('2.0.0'), 'export const version = "2.0.0";\nexport function apply() {}\n');
  r = await post('/api/plugins/upgrade', { source: lifeDir });
  assert.equal(r.data.ok, true, 'upgrade succeeds');
  assert.equal(r.data.version, '2.0.0');
  assert.ok(r.data.backupId, 'upgrade keeps a backup id');
  assert.equal(r.data.backupCount, 1);
  assert.equal(r.data.history[0].version, '1.0.0', 'backup holds the previous version');
  assert.match(fs.readFileSync(path.join(dataDir, 'plugins', 'fixture-life', 'index.js'), 'utf8'), /2\.0\.0/);

  // Failed upgrade (new version missing its entry) must not replace the installed copy.
  writePlugin(lifeDir, lifeManifest('3.0.0'), null);
  r = await post('/api/plugins/upgrade', { source: lifeDir });
  assert.equal(r.data.ok, false, 'broken upgrade rejected');
  assert.match(r.data.error, /预检未通过|入口文件/);
  assert.equal((await listItem('fixture-life')).version, '2.0.0', 'failed upgrade left v2.0.0 intact');

  // Manual rollback restores the oldest backup (v1.0.0) and backs up the replaced v2.0.0.
  r = await post('/api/plugins/rollback', { id: 'fixture-life' });
  assert.equal(r.data.ok, true, 'rollback succeeds');
  assert.equal(r.data.restoredFrom, '1.0.0');
  assert.equal(r.data.replacedVersion, '2.0.0');
  assert.equal(r.data.version, '1.0.0');
  assert.equal(r.data.backupCount, 1);
  assert.equal(r.data.history[0].version, '2.0.0', 'rollback backed up the replaced version');
  assert.match(fs.readFileSync(path.join(dataDir, 'plugins', 'fixture-life', 'index.js'), 'utf8'), /1\.0\.0/);

  // Rollback again returns to v2.0.0.
  r = await post('/api/plugins/rollback', { id: 'fixture-life' });
  assert.equal(r.data.ok, true);
  assert.equal(r.data.version, '2.0.0');
  assert.equal(r.data.restoredFrom, '2.0.0');
  assert.equal(r.data.replacedVersion, '1.0.0');
  // Rollback itself is reversible: the replaced version is backed up first, so rollback can bounce back.
  r = await post('/api/plugins/rollback', { id: 'fixture-life' });
  assert.equal(r.data.ok, true);
  assert.equal(r.data.version, '1.0.0');
  assert.equal(r.data.restoredFrom, '1.0.0');
  assert.equal(r.data.replacedVersion, '2.0.0');
  // A plugin that was never upgraded has no backup -> explicit error.
  r = await post('/api/plugins/rollback', { id: 'fixture-warn' });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /没有可回滚的历史版本/);

  // --- AI upgrade workspace: staging copy of an incompatible plugin, then normal preflight + upgrade.
  r = await post('/api/plugins/upgrade-workspace', { id: 'no-such-plugin' });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /尚未安装/);
  r = await post('/api/plugins/upgrade-workspace', { id: 'fixture-life' });
  assert.equal(r.data.ok, true, 'upgrade workspace prepared');
  assert.equal(r.data.id, 'fixture-life');
  const stageDir = path.join(dataDir, 'plugin-upgrade-workspaces', 'fixture-life');
  assert.equal(r.data.workspaceFolder, stageDir, 'workspace folder points at staging copy');
  assert.match(r.data.workspaceName, /插件 AI 升级 · 生命周期示例/);
  assert.ok(fs.existsSync(path.join(stageDir, 'plugin.json')), 'staging copy has plugin.json');
  assert.ok(fs.existsSync(path.join(stageDir, 'index.js')), 'staging copy has entry file');
  assert.match(fs.readFileSync(path.join(stageDir, 'plugin.json'), 'utf8'), /1\.0\.0/);
  assert.ok(r.data.preflight && typeof r.data.preflight === 'object', 'staging response includes preflight details');
  // Simulate workspace AI rewriting the staging copy into a compatible new version.
  writePlugin(stageDir, lifeManifest('2.5.0'), 'export const version = "2.5.0";\nexport function apply() {}\n');
  r = await post('/api/plugins/preflight', { source: stageDir });
  assert.equal(r.data.id, 'fixture-life', 'staging keeps plugin id');
  assert.equal(r.data.preflight.installable, true, 'AI-updated staging passes preflight');
  r = await post('/api/plugins/upgrade', { source: stageDir });
  assert.equal(r.data.ok, true, 'AI-updated staging installs through normal upgrade');
  assert.equal(r.data.version, '2.5.0');
  assert.equal((await listItem('fixture-life')).version, '2.5.0');

  // --- Official examples: three ids, report/https are manifest v2 with full contributes.
  r = await post('/api/plugins/examples');
  assert.equal(r.data.ok, true);
  assert.deepEqual(r.data.examples.map((e) => e.id), ['boundlss-workspace-report', 'boundlss-https-query', 'boundlss-text-kit']);
  assert.ok(r.data.examples.every((e) => e.installed === false));
  assert.equal(r.data.examples.find((e) => e.id === 'boundlss-text-kit').manifestVersion, 2, 'all official examples are manifest v2');
  assert.equal(r.data.examples.find((e) => e.id === 'boundlss-workspace-report').manifestVersion, 2);

  r = await post('/api/plugins/install-example', { id: 'boundlss-workspace-report' });
  assert.equal(r.data.ok, true);
  assert.equal(r.data.id, 'boundlss-workspace-report');
  assert.equal(r.data.manifestVersion, 2);
  assert.equal(r.data.preflight.installable, true);
  assert.ok(r.data.capabilities.includes('ui.slot'));
  assert.ok(r.data.capabilities.includes('commands'));
  assert.deepEqual(r.data.contributes.tools, ['workspace_report']);
  assert.equal(r.data.contributes.panels[0].id, 'report-panel');
  assert.equal(r.data.contributes.panels[0].mode, 'readonly');
  assert.equal(r.data.contributes.renderers[0].tool, 'workspace_report');
  assert.equal(r.data.contributes.commands[0].name, 'report');

  // Installed official example panel: visual material cards with delete + upload host actions.
  const reportEntry = path.join(dataDir, 'plugins', 'boundlss-workspace-report', 'index.js');
  const reportMod = await import(`${pathToFileURL(reportEntry).href}?t=${Date.now()}`);
  let reportPanel = null;
  reportMod.apply({
    host: {
      currentWorkspace: () => ({
        id: 'ws-demo',
        name: '默认工作区',
        description: '通用任务与日常问答',
        folderPath: '',
        files: [
          { id: 'f-note', name: 'notes.md', size: 120, chars: 120, isImage: false, dataUrl: '' },
          { id: 'f-pic', name: '截图.png', size: 2048, chars: 0, isImage: true, dataUrl: 'data:image/png;base64,AAAA' },
        ],
      }),
      currentSession: () => ({ id: 's1', title: '测试会话', messageCount: 1 }),
    },
    storage: { get: (_key, fallback) => fallback, set() {} },
    tools: { register() {} },
    systemPrompt: { section() {} },
    on() {},
    commands: { register() {} },
    ui: { panel: (def) => { reportPanel = def; }, settings() {}, inputAction() {}, renderer() {} },
  });
  assert.ok(reportPanel, 'report panel registered');
  assert.equal(reportPanel.mode, 'readonly', 'report panel keeps readonly slot; file actions use host data-action');
  const reportHtml = reportPanel.render();
  assert.match(reportHtml, /data-action="remove-workspace-file" data-id="f-note"/);
  assert.match(reportHtml, /data-action="remove-workspace-file" data-id="f-pic"/);
  assert.match(reportHtml, /data-action="attach-workspace-file"/);
  assert.match(reportHtml, /plugin-report-thumb"[^>]*src="data:image\/png;base64,AAAA"/);
  assert.match(reportHtml, /上传文件或图片/);

  r = await post('/api/plugins/install-example', { id: 'boundlss-https-query' });
  assert.equal(r.data.ok, true);
  assert.equal(r.data.manifestVersion, 2);
  assert.ok(r.data.capabilities.includes('http.fetch'));
  assert.equal(r.data.contributes.panels[0].mode, 'interactive');
  assert.equal((await listItem('boundlss-https-query')).preflight.installable, true);
  const rp = await post('/api/plugins/examples');
  assert.equal(rp.data.examples.find((e) => e.id === 'boundlss-workspace-report').installed, true);

  // Other examples remain installable individually, and unknown ids are rejected.
  r = await post('/api/plugins/install-example', { id: 'boundlss-text-kit' });
  assert.equal(r.data.ok, true);
  assert.equal(r.data.id, 'boundlss-text-kit');
  assert.equal(r.data.manifestVersion, 2);
  assert.equal(r.data.preflight.warningCount, 0);
  // Existing legacy official example is upgraded in place when install-example is invoked.
  const legacyTkDir = path.join(dataDir, 'plugins', 'boundlss-text-kit');
  fs.rmSync(legacyTkDir, { recursive: true, force: true });
  fs.mkdirSync(legacyTkDir, { recursive: true });
  fs.writeFileSync(path.join(legacyTkDir, 'package.json'), JSON.stringify({ name: 'boundlss-text-kit', version: '1.1.0', main: './index.js', dsh: { bundle: { patch: 'cordis.patch.yml' } } }));
  fs.writeFileSync(path.join(legacyTkDir, 'index.js'), 'export function apply() {}\n');
  fs.writeFileSync(path.join(legacyTkDir, 'cordis.patch.yml'), '- id: boundlss-text-kit\n');
  r = await post('/api/plugins/install-example', { id: 'boundlss-text-kit' });
  assert.equal(r.data.ok, true);
  assert.equal(r.data.updated, true, 'legacy installed example reported as upgraded');
  assert.equal(r.data.manifestVersion, 2);
  assert.equal((await listItem('boundlss-text-kit')).kind, 'native');
  assert.ok(fs.existsSync(path.join(legacyTkDir, 'plugin.json')));
  assert.ok(!fs.existsSync(path.join(legacyTkDir, 'package.json')), 'upgrade removes legacy package.json');
  assert.ok(!fs.existsSync(path.join(legacyTkDir, 'cordis.patch.yml')), 'upgrade removes legacy patch file');

  r = await post('/api/plugins/install-example', { id: 'nope-plugin' });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /未知示例插件/);

  // --- Template generator: creates editable v2 plugin folder with all declared extension points.
  r = await post('/api/plugins/install-template', { id: 'fixture-template', title: '我的测试模板' });
  assert.equal(r.data.ok, true, `template installed (${r.data.error || ''})`);
  assert.equal(r.data.id, 'fixture-template');
  assert.equal(r.data.template, true);
  assert.equal(r.data.manifestVersion, 2);
  assert.equal(r.data.name, '我的测试模板');
  for (const f of ['plugin.json', 'index.js', 'icon.svg', 'README.md']) {
    assert.ok(fs.existsSync(path.join(dataDir, 'plugins', 'fixture-template', f)), `template file ${f} created`);
  }
  const tplManifest = JSON.parse(fs.readFileSync(path.join(dataDir, 'plugins', 'fixture-template', 'plugin.json'), 'utf8'));
  assert.equal(tplManifest.manifestVersion, 2);
  assert.equal(tplManifest.id, 'fixture-template');
  assert.equal(tplManifest.name, '我的测试模板');
  assert.ok(tplManifest.contributes.inputActions.length >= 1, 'template declares input action slot');
  assert.ok(tplManifest.contributes.settings.length >= 1, 'template declares settings slot');
  assert.ok(tplManifest.contributes.renderers.length >= 1, 'template declares result renderer');
  assert.equal(r.data.preflight.installable, true);
  r = await post('/api/plugins/install-template', { id: 'fixture-template', title: '重复模板' });
  assert.equal(r.data.ok, false);
  assert.match(r.data.error, /已存在/);

  // Generated example/template sources must be valid ESM JavaScript: raw Rust string literals
  // must never leak a `pub(crate)` prefix into plugin code (surfaced as "Unexpected token 'const'").
  for (const id of ['boundlss-workspace-report', 'boundlss-https-query', 'boundlss-text-kit', 'fixture-template']) {
    const indexFile = path.join(dataDir, 'plugins', id, 'index.js');
    const code = fs.readFileSync(indexFile, 'utf8');
    assert.ok(!/\bpub\(crate\)\b/.test(code), `${id} index.js contains no Rust visibility marker`);
    const checkFile = path.join(tmp, `${id}.check.mjs`);
    fs.writeFileSync(checkFile, code);
    const checked = spawnSync(process.execPath, ['--check', checkFile], { encoding: 'utf8' });
    assert.equal(checked.status, 0, `${id} index.js parses as ESM: ${checked.stderr || checked.stdout || ''}`);
  }

  // Upgraded text kit is a pure native v2 plugin: Config form + tools execute without DSH shims.
  const tkMod = await import(pathToFileURL(path.join(dataDir, 'plugins', 'boundlss-text-kit', 'index.js')).href);
  const tkFields = tkMod.Config.toUI().fields.map((f) => f.key);
  assert.deepEqual(tkFields, ['maxPreview', 'addPrompt']);
  assert.deepEqual(tkMod.Config.resolve({ maxPreview: 10 }), { maxPreview: 180, addPrompt: true });
  const tkTools = {};
  const tkPrompts = [];
  await tkMod.apply({
    tools: { register(def) { tkTools[def.name] = def; } },
    systemPrompt: { section(sec) { tkPrompts.push(sec.name); } },
    logger: { info() {} },
  }, tkMod.Config.resolve({ maxPreview: 32, addPrompt: true }));
  assert.deepEqual(Object.keys(tkTools).sort(), ['text_inspect', 'timestamp_convert']);
  assert.deepEqual(tkPrompts, ['boundlss-text-kit']);
  const inspected = await tkTools.text_inspect.execute({ text: 'hello 世界\n第二行', preview: true });
  assert.match(inspected, /字符 12 .*中文 5/);
  assert.match(inspected, /hello 世界/);
  const converted = await tkTools.timestamp_convert.execute({ value: '1700000000' });
  assert.match(converted, /Unix 秒：1700000000/);

  // Template + examples can all live together in the same plugin slot.
  const all = await post('/api/plugins/list');
  const allIds = all.data.plugins.map((p) => p.id).sort();
  for (const id of ['boundlss-workspace-report', 'boundlss-https-query', 'boundlss-text-kit', 'fixture-life', 'fixture-warn', 'fixture-template']) {
    assert.ok(allIds.includes(id), `plugin listed: ${id}`);
  }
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
    assert.equal(mod.activePluginCount(), 5); // 1 active external plugin + 4 built-in Rust core capabilities
    const stats = mod.pluginRuntimeStats();
    assert.deepEqual({ installed: stats.installed, active: stats.active, tools: stats.tools, sections: stats.sections, hooks: stats.hooks }, { installed: 6, active: 5, tools: 5, sections: 5, hooks: 2 });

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
// 3b) Plugin platform 2.0 runtime: capability gate, contributes, UI slots
//     (readonly + interactive), commands, renderers, timers cleanup and
//     upgrade auto-rollback.
// ---------------------------------------------------------------------------

test('plugin runtime v2: capabilities gate, contributes, UI slots, commands, renderers, timers cleanup, upgrade auto-rollback', async (t) => {
  const built = await build({
    entryPoints: [path.join(SRC_DIR, 'plugins.js')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
    define: { __BOUNDLSS_PLUGIN_DESKTOP__: 'true' },
  });
  const store = new Map();
  const prevStorage = globalThis.localStorage;
  const prevFetch = globalThis.fetch;
  const prevCapScope = globalThis.__BOUNDLSS_CAP_SCOPE__;
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const baseMeta = (over) => ({
    kind: 'native',
    entry: 'index.js',
    icon: '',
    compat: { ok: true, shimmed: [], unsupported: [] },
    hasConfig: false,
    preflight: { ok: true, installable: true, summary: '', missing: [], problems: [], errorCount: 0, warningCount: 0 },
    ...over,
  });
  const plugins = [
    baseMeta({
      id: 'v2-good',
      name: 'V2 全能插件',
      version: '1.2.0',
      description: 'full v2 manifest',
      manifestVersion: 2,
      compatMode: 'v2',
      capabilities: ['tools', 'prompts', 'hooks', 'commands', 'ui.slot', 'storage', 'fs.read', 'fs.write'],
      effectiveCapabilities: ['tools', 'prompts', 'hooks', 'commands', 'ui.slot', 'storage', 'fs.read', 'fs.write'],
      contributes: {
        tools: ['v2_echo'],
        prompts: ['v2-section'],
        hooks: ['tools/post-execute'],
        commands: [{ name: 'v2cmd', title: 'V2 命令', description: 'runtime test command' }],
        panels: [
          { id: 'main', title: '主面板', icon: 'puzzle', mode: 'readonly' },
          { id: 'console', title: '控制台', icon: 'terminal', mode: 'interactive' },
          { id: 'broken', title: '坏插槽', icon: 'alert', mode: 'interactive' },
        ],
        settings: [{ id: 'card', title: '设置卡', icon: 'sliders', mode: 'interactive' }],
        inputActions: [{ id: 'insert', title: '插入文本', icon: 'plus', mode: 'interactive' }],
        renderers: [{ id: 'v2-echo', tool: 'v2_echo', mode: 'interactive' }],
      },
    }),
    baseMeta({
      id: 'v2-limited',
      name: 'V2 受限插件',
      version: '1.0.0',
      manifestVersion: 2,
      compatMode: 'v2',
      capabilities: ['tools'],
      effectiveCapabilities: ['tools'],
      contributes: { tools: ['limited_probe'] },
    }),
    baseMeta({
      id: 'v2-badslot',
      name: 'V2 只读冲突插件',
      version: '1.0.0',
      manifestVersion: 2,
      compatMode: 'v2',
      capabilities: ['ui.slot'],
      effectiveCapabilities: ['ui.slot'],
      contributes: { panels: [{ id: 'ro', title: '只读', mode: 'readonly' }] },
    }),
    baseMeta({
      id: 'v2-throw',
      name: 'V2 启动崩溃插件',
      version: '1.0.0',
      manifestVersion: 2,
      compatMode: 'v2',
      capabilities: ['tools'],
      effectiveCapabilities: ['tools'],
      contributes: { tools: ['boom_tool'] },
    }),
    baseMeta({
      id: 'v2-upgradable',
      name: 'V2 可升级插件',
      version: '1.0.0',
      manifestVersion: 2,
      compatMode: 'v2',
      capabilities: ['tools'],
      effectiveCapabilities: ['tools'],
      contributes: { tools: ['up_tool'] },
    }),
  ];
  const sandboxFiles = new Map();
  const rollbackCalls = [];
  const upgradeCalls = [];
  const exampleCalls = [];
  const templateCalls = [];
  let upgradeShouldFail = false;
  let targetVersion = '2.0.0';
  const findPlugin = (id) => plugins.find((p) => p.id === id);
  globalThis.fetch = async (url, init = {}) => {
    const s = String(url);
    const body = init.body ? JSON.parse(init.body) : {};
    if (s === '/api/plugins/list') {
      return jsonRes({ ok: true, dir: 'C:\\Temp\\boundlss\\plugins', sandboxHome: 'C:\\Temp\\sandbox\\home', sandboxRoot: 'C:\\Temp\\sandbox', plugins });
    }
    if (s === '/api/plugins/sandbox/fs') {
      const key = String(body.path || '');
      if (body.op === 'writeFile' || body.op === 'appendFile') {
        sandboxFiles.set(key, (body.op === 'appendFile' ? sandboxFiles.get(key) || '' : '') + String(body.data || ''));
        return jsonRes({ ok: true });
      }
      if (body.op === 'readFile') return jsonRes({ ok: true, data: sandboxFiles.get(key) || '' });
      if (body.op === 'stat') return jsonRes({ ok: true, exists: sandboxFiles.has(key), isFile: sandboxFiles.has(key), isDir: false, size: 0, mtimeMs: 0 });
      return jsonRes({ ok: true, entries: [] });
    }
    if (s === '/api/plugins/upgrade') {
      upgradeCalls.push(body);
      const item = findPlugin('v2-upgradable');
      item._prevVersion = item.version;
      item.version = targetVersion;
      item.backupId = `backup-${targetVersion}`;
      item.backupCount = (item.backupCount || 0) + 1;
      return jsonRes({ ...item, ok: true, backupId: item.backupId });
    }
    if (s === '/api/plugins/rollback') {
      rollbackCalls.push(body);
      const item = findPlugin(body.id);
      if (!item) return jsonRes({ ok: false, error: '插件不存在' }, 400);
      const prev = item._prevVersion || item.version;
      item.version = prev;
      delete item._prevVersion;
      return jsonRes({ ...item, ok: true, restoredFrom: prev });
    }
    if (s === '/api/plugins/preflight') {
      // Mirror the real backend envelope: full plugin info + nested preflight.
      return jsonRes({
        ok: true,
        id: 'preflight-demo',
        sourcePath: body.source,
        installed: false,
        preflight: {
          ok: false,
          installable: false,
          summary: '缺什么：capability prompts；为什么不能装：清单声明了提示词片段，但 capabilities 未声明 prompts',
          missing: ['capability prompts'],
          errorCount: 1,
          warningCount: 0,
          problems: [{ severity: 'error', code: 'MISSING_CAPABILITY', title: '缺 prompts 能力', missing: 'capability prompts', reason: '清单声明了提示词片段，但 capabilities 未声明 prompts', fix: '在 capabilities 中加入 "prompts"' }],
        },
      });
    }
    if (s === '/api/plugins/install-example') {
      exampleCalls.push(body.id || '');
      return jsonRes({ ok: true, id: body.id || 'boundlss-text-kit' });
    }
    if (s === '/api/plugins/install-template') {
      templateCalls.push(body);
      return jsonRes({ ok: true, id: body.id || 'boundlss-starter-plugin', name: body.title || '插件模板' });
    }
    if (s === '/api/plugins/remove') {
      const idx = plugins.findIndex((p) => p.id === body.id);
      if (idx >= 0) plugins.splice(idx, 1);
      return jsonRes({ ok: true, id: body.id });
    }
    throw new Error(`unexpected fetch ${s}`);
  };

  const mod = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
  const importerModules = new Map();
  const registerImporter = (id, factory) => importerModules.set(id, factory);
  mod.setPluginImporterForTest(async (url) => {
    const id = decodeURIComponent(url.split('/')[2]);
    const factory = importerModules.get(id);
    if (!factory) throw new Error(`未注册测试插件：${id}`);
    return factory();
  });

  const makeV2Good = () => ({
    name: 'v2-good',
    apply(ctx) {
      ctx.tools.register({
        name: 'v2_echo',
        description: 'V2 回声',
        parameters: { text: { type: 'string' }, fs: { type: 'string' } },
        execute: async (args) => {
          let fsBack = '';
          if (args.fs === 'write') {
            await ctx.fs.writeFile('plugin-note.txt', 'hello');
            fsBack = await ctx.fs.readFile('plugin-note.txt');
          }
          ctx.storage.set('boot-count', 7);
          return { echoed: String(args.text || ''), fsBack, stored: ctx.storage.get('boot-count'), caps: ctx.capabilities() };
        },
      });
      ctx.systemPrompt.section({ name: 'v2-section', order: 420, text: '来自 v2-good 的提示词' });
      ctx.on('tools/post-execute', async (_exec, _result, next) => next());
      ctx.commands.register({
        name: 'v2cmd',
        title: 'V2 命令',
        run(args, runCtx) {
          runCtx.setDraft(`cmd:${args}`);
          return { toast: '命令已执行' };
        },
      });
      ctx.ui.panel({ id: 'main', render: () => '<div class="p-main">main</div>' });
      ctx.ui.panel({
        id: 'console',
        render: (view) => `<div class="p-console">${Number(view.data.count) || 0}</div>`,
        onAction: (action, payload, view) => {
          if (action === 'inc') {
            view.setData({ count: (Number(view.data.count) || 0) + 1 });
            return { toast: '计数 +1' };
          }
          return {};
        },
      });
      ctx.ui.panel({
        id: 'broken',
        render: () => {
          throw new Error('插槽炸了');
        },
        onAction: () => ({}),
      });
      ctx.ui.settings({
        id: 'card',
        render: (view) => `<div class="s-card">${view.data.note || 'none'}</div>`,
        onAction: (action, payload, view) => {
          view.setData({ note: String(payload.fields.note || '') });
          return { toast: '设置卡已保存' };
        },
      });
      ctx.ui.inputAction({
        id: 'insert',
        run: (runCtx) => {
          runCtx.setDraft(`@${runCtx.draft}`);
          return { toast: '插入动作已执行' };
        },
      });
      ctx.ui.renderer({
        id: 'v2-echo',
        tool: 'v2_echo',
        render: (view) => `<div class="r-echo">${String(view.value?.echoed || '')}</div>`,
        onAction: (action, payload, view) => {
          if (action === 'reuse') {
            view.setDraft(`re:${String(payload.value?.echoed || '')}`);
            return { toast: '结果已复用' };
          }
          return {};
        },
      });
      // Long timer: must be cancelled when the plugin is disabled/removed.
      ctx.setTimeout(() => {}, 60000);
    },
  });
  registerImporter('v2-good', makeV2Good);
  registerImporter('v2-limited', () => ({
    name: 'v2-limited',
    apply(ctx) {
      ctx.tools.register({
        name: 'limited_probe',
        description: '探测未声明能力',
        parameters: {},
        execute: async () => {
          const out = {};
          const probe = async (key, fn) => {
            try {
              await fn();
              out[key] = 'ALLOWED';
            } catch (err) {
              out[key] = String(err?.message || err);
            }
          };
          await probe('fsRead', () => ctx.fs.readFile('a.txt'));
          await probe('fsWrite', () => ctx.fs.writeFile('a.txt', 'x'));
          await probe('prompt', () => ctx.systemPrompt.section({ name: 'nope', text: 'x' }));
          await probe('hook', () => ctx.on('tools/post-execute', () => {}));
          await probe('command', () => ctx.commands.register({ name: 'nope', run() {} }));
          await probe('panel', () => ctx.ui.panel({ id: 'nope', render: () => '' }));
          await probe('fetch', () => ctx.fetch('https://example.com/'));
          await probe('storage', () => ctx.storage.get('k'));
          await probe('shell', () => ctx.shell.exec('echo hi'));
          return JSON.stringify(out);
        },
      });
    },
  }));
  registerImporter('v2-badslot', () => ({
    name: 'v2-badslot',
    apply(ctx) {
      // Declared readonly, but tries to register an interactive handler -> activation must fail cleanly.
      ctx.ui.panel({ id: 'ro', mode: 'readonly', render: () => 'x', onAction: () => ({}) });
    },
  }));
  registerImporter('v2-throw', () => ({
    name: 'v2-throw',
    apply() {
      throw new Error('apply 炸了');
    },
  }));
  registerImporter('v2-upgradable', () => {
    const meta = findPlugin('v2-upgradable');
    return {
      name: 'v2-upgradable',
      apply(ctx) {
        if (meta && meta.version === '2.0.0' && upgradeShouldFail) throw new Error('新版本 apply 抛错');
        ctx.tools.register({
          name: 'up_tool',
          description: '版本工具',
          parameters: {},
          execute: async () => `v${meta ? meta.version : '?'}`,
        });
      },
    };
  });

  t.after(async () => {
    try {
      await mod.setPluginEnabled('v2-good', false);
    } catch { /* ignore */ }
  });

  try {
    mod._runtime.runtime.local = true;
    assert.equal(mod.PLUGIN_RUNTIME_VERSION, '1.5.0');
    assert.equal(mod.PLUGIN_SHIMS.length, 8, '8 DSH compatibility shims remain available');
    assert.deepEqual(mod.PLUGIN_SHIMS, ['@deepseek-ai/dsh-tools', '@deepseek-ai/schemastery', 'node:fs', 'node:path', 'node:os', 'node:crypto', 'node:url', 'node:perf_hooks']);

    const list = await mod.syncPlugins();
    assert.equal(list.length, 5);
    const byId = (id) => list.find((p) => p.id === id);
    assert.equal(byId('v2-good').status, 'active');
    assert.equal(byId('v2-good').manifestVersion, 2);
    assert.equal(byId('v2-limited').status, 'active');
    assert.equal(byId('v2-badslot').status, 'error');
    assert.match(byId('v2-badslot').error, /SLOT_READONLY/);
    assert.equal(byId('v2-throw').status, 'error');
    assert.match(byId('v2-throw').error, /apply 炸了/);
    assert.equal(byId('v2-upgradable').status, 'active');
    assert.equal(byId('v2-upgradable').version, '1.0.0');

    // A bad plugin does not take down the host or the healthy plugins.
    assert.equal(byId('v2-good').toolCount, 1);
    assert.equal(byId('v2-good').sectionCount, 1);
    assert.equal(byId('v2-good').hookCount, 1);
    assert.equal(byId('v2-good').panelCount, 3);
    assert.equal(byId('v2-good').settingsCount, 1);
    assert.equal(byId('v2-good').inputActionCount, 1);
    assert.equal(byId('v2-good').rendererCount, 1);
    assert.equal(byId('v2-good').commandCount, 1);
    assert.equal(mod.isPluginTool('boom_tool'), false, 'crashed plugin registered no tools');
    assert.equal(mod.isPluginTool('v2_echo'), true);
    assert.equal(mod.isPluginTool('up_tool'), true);

    let snap = mod._pluginRuntimeSnapshot();
    const snapOf = (id) => snap.find((r) => r.id === id);
    assert.equal(snapOf('v2-good').timers, 1, 'plugin timer is tracked');
    assert.equal(snapOf('v2-good').manifestVersion, 2);
    assert.equal(snapOf('v2-good').panels, 3);
    assert.equal(snapOf('v2-limited').panels, 0);
    assert.equal(snapOf('v2-badslot').panels, 0, 'failed activation cleaned its partial slots');
    assert.equal(snapOf('v2-badslot').tools.length, 0);

    // UI slot listing + rendering (readonly view + interactive view + error boundary).
    const panels = mod.pluginPanelSlots();
    assert.equal(panels.filter((p) => p.pluginId === 'v2-good').length, 3);
    assert.equal(panels.find((p) => p.id === 'main').mode, 'readonly');
    assert.equal(panels.find((p) => p.id === 'console').mode, 'interactive');
    assert.equal(mod.pluginSettingsSlots().map((s) => s.id).join(','), 'card');
    assert.equal(mod.pluginInputActionSlots().map((s) => s.id).join(','), 'insert');
    assert.deepEqual(mod.pluginCommandList().map((c) => c.name), ['v2cmd']);
    const renderer = mod.pluginRendererForTool('v2_echo');
    assert.equal(renderer.id, 'v2-echo');
    assert.equal(renderer.tool, 'v2_echo');
    assert.equal(mod.pluginRendererForTool('unknown_tool'), null);

    let out = mod.renderPluginSlot('panel', 'v2-good', 'main');
    assert.equal(out.ok, true);
    assert.match(out.html, /p-main/);
    out = mod.renderPluginSlot('panel', 'v2-good', 'broken');
    assert.equal(out.ok, false, 'slot render exception is isolated');
    assert.match(out.error, /插槽炸了/, 'slot error is reported back to the host');
    out = mod.renderPluginSlot('settings', 'v2-good', 'card');
    assert.equal(out.ok, true);
    assert.match(out.html, /s-card/);
    out = mod.renderPluginSlot('renderer', 'v2-good', 'v2-echo', { value: { echoed: '你好 v2' } });
    assert.equal(out.ok, true);
    assert.match(out.html, /你好 v2/);
    assert.equal(mod.renderPluginSlot('panel', 'no-such-plugin', 'x').ok, false);

    // Interactive view: onAction mutates slot data, re-render reflects it, readonly rejects actions.
    const toasts = [];
    let draft = '';
    const composerApi = { getDraft: () => draft, setDraft: (v) => { draft = String(v); }, toast: (m, type) => toasts.push([m, type || 'info']) };
    let res = await mod.invokePluginSlotAction({ kind: 'settings', pluginId: 'v2-good', slotId: 'card', action: 'save', fields: { note: '新配置' }, api: composerApi });
    assert.equal(res.toast, '设置卡已保存');
    assert.equal(mod.getPluginSlotData('v2-good', 'card').note, '新配置');
    assert.match(mod.renderPluginSlot('settings', 'v2-good', 'card').html, /新配置/);
    await mod.invokePluginSlotAction({ kind: 'panel', pluginId: 'v2-good', slotId: 'console', action: 'inc', data: mod.getPluginSlotData('v2-good', 'console') });
    res = await mod.invokePluginSlotAction({ kind: 'panel', pluginId: 'v2-good', slotId: 'console', action: 'inc', data: mod.getPluginSlotData('v2-good', 'console'), api: composerApi });
    assert.equal(res.toast, '计数 +1');
    assert.equal(mod.getPluginSlotData('v2-good', 'console').count, 2);
    assert.match(mod.renderPluginSlot('panel', 'v2-good', 'console').html, />2</);
    await assert.rejects(
      () => mod.invokePluginSlotAction({ kind: 'panel', pluginId: 'v2-good', slotId: 'main', action: 'inc', api: composerApi }),
      /SLOT_READONLY/,
      'readonly view rejects onAction',
    );
    
    // Input-area action, slash command and renderer action can write back to the composer draft.
    res = await mod.runPluginInputAction('v2-good', 'insert', { ...composerApi, getDraft: () => 'hello' });
    assert.equal(res.toast, '插入动作已执行');
    assert.equal(draft, '@hello', 'input action writes draft back');
    draft = '';
    res = await mod.runPluginCommand('/v2cmd', '参数', composerApi);
    assert.equal(res.toast, '命令已执行');
    assert.equal(draft, 'cmd:参数', 'plugin command writes draft back');
    res = await mod.invokePluginSlotAction({ kind: 'renderer', pluginId: 'v2-good', slotId: 'v2-echo', action: 'reuse', value: { echoed: '结果A' }, api: composerApi });
    assert.equal(res.toast, '结果已复用');
    assert.equal(draft, 're:结果A', 'renderer action receives tool value and writes draft');
    assert.deepEqual(toasts.map((t) => t[0]), ['设置卡已保存', '计数 +1', '插入动作已执行', '命令已执行', '结果已复用']);

    // Declared capabilities work: tool + fs sandbox + storage + prompt + hook.
    const exec = await mod.executePluginTool('v2_echo', { text: 'hi', fs: 'write' });
    assert.equal(exec.ok, true, exec.error || 'v2_echo ok');
    assert.equal(exec.ui.kind, 'plugin');
    assert.equal(exec.ui.pluginId, 'v2-good');
    assert.equal(exec.ui.value.echoed, 'hi');
    assert.equal(exec.ui.value.fsBack, 'hello', 'ctx.fs reads what it wrote inside the sandbox');
    assert.equal(exec.ui.value.stored, 7, 'storage capability works');
    assert.ok(sandboxFiles.has('C:\\Temp\\sandbox\\home\\plugin-note.txt'), 'ctx.fs resolves relative paths inside sandbox home');
    assert.equal(mod.hasPluginHooks('tools/post-execute'), true);
    const post = await mod.runPluginPostExecute({ name: 'v2_echo' }, { ok: true, modelText: 'raw-text', ui: exec.ui });
    assert.equal(post.modelText, 'raw-text');
    assert.equal(mod.pluginSystemSections().filter((s) => s.pluginId === 'v2-good').length, 1);
    assert.equal(mod.pluginSystemSections()[0].text, '来自 v2-good 的提示词');

    // Undeclared capabilities are denied with CAPABILITY_DENIED instead of silently working.
    const probe = await mod.executePluginTool('limited_probe', {});
    assert.equal(probe.ok, true, probe.error || 'probe ok');
    const denied = JSON.parse(probe.modelText);
    assert.match(denied.fsRead, /CAPABILITY_DENIED: .*fs\.read/);
    assert.match(denied.fsWrite, /CAPABILITY_DENIED: .*fs\.write/);
    assert.match(denied.prompt, /CAPABILITY_DENIED: .*prompts/);
    assert.match(denied.hook, /CAPABILITY_DENIED: .*hooks/);
    assert.match(denied.command, /CAPABILITY_DENIED: .*commands/);
    assert.match(denied.panel, /CAPABILITY_DENIED: .*ui\.slot/);
    assert.match(denied.fetch, /CAPABILITY_DENIED: .*http\.fetch/);
    assert.match(denied.storage, /CAPABILITY_DENIED: .*storage/);
    assert.match(denied.shell, /CAPABILITY_DENIED: .*shell/);
    assert.ok(Object.values(denied).every((v) => /CAPABILITY_DENIED/.test(String(v))), 'none of the undeclared capabilities silently succeeded');

    // node:fs sandbox shim honors the same capability gate (and does not swallow CAPABILITY_DENIED).
    const fsShimText = fs.readFileSync(path.join(RUNTIME_DIR, 'node-fs.js'), 'utf8');
    const fsShim = await import(`data:text/javascript;base64,${Buffer.from(fsShimText).toString('base64')}`);
    globalThis.__BOUNDLSS_CAP_SCOPE__ = { pluginId: 'v2-limited', caps: ['tools'], legacy: false };
    assert.throws(() => fsShim.existsSync('C:\\Temp\\sandbox\\home\\a.txt'), /CAPABILITY_DENIED: 插件 v2-limited 未声明能力 fs\.read/, 'existsSync reports CAPABILITY_DENIED instead of returning false');
    globalThis.__BOUNDLSS_CAP_SCOPE__ = { pluginId: 'v2-limited', caps: ['fs.read'], legacy: false };
    assert.throws(() => fsShim.writeFileSync('C:\\Temp\\sandbox\\home\\a.txt', 'x', 'utf8'), /CAPABILITY_DENIED: .*fs\.write/, 'writeFileSync denied without fs.write');
    assert.throws(() => fsShim.mkdirSync('C:\\Temp\\sandbox\\home\\sub', { recursive: true }), /CAPABILITY_DENIED: .*fs\.write/, 'recursive mkdirSync rethrows CAPABILITY_DENIED');
    assert.throws(() => fsShim.appendFileSync('C:\\Temp\\sandbox\\home\\a.txt', 'x'), /CAPABILITY_DENIED: .*fs\.write/);
    globalThis.__BOUNDLSS_CAP_SCOPE__ = prevCapScope;

    // Upgrade: activation failure of the new version rolls back to the previous version automatically.
    upgradeShouldFail = true;
    targetVersion = '2.0.0';
    const upFail = await mod.upgradePluginFromFolder('v2-upgradable', 'C:\\upgrades\\v2-upgradable');
    assert.equal(upgradeCalls.length, 1);
    assert.equal(rollbackCalls.length, 1, 'failed activation triggered rollback API');
    assert.deepEqual(rollbackCalls[0], { id: 'v2-upgradable', backupId: 'backup-2.0.0' });
    assert.equal(upFail.rolledBack, true);
    assert.equal(upFail.active, false);
    assert.match(upFail.rollbackReason, /新版本 apply 抛错/);
    let upItem = (await mod.syncPlugins()).find((p) => p.id === 'v2-upgradable');
    assert.equal(upItem.version, '1.0.0', 'old version restored');
    assert.equal(upItem.status, 'active');
    assert.equal((await mod.executePluginTool('up_tool', {})).modelText, 'v1.0.0');

    // Upgrade success: new version stays active and registered.
    upgradeShouldFail = false;
    targetVersion = '2.0.0';
    const upOk = await mod.upgradePluginFromFolder('v2-upgradable', 'C:\\upgrades\\v2-upgradable');
    assert.equal(upOk.rolledBack, false);
    assert.equal(upOk.active, true);
    upItem = (await mod.syncPlugins()).find((p) => p.id === 'v2-upgradable');
    assert.equal(upItem.version, '2.0.0');
    assert.equal(upItem.status, 'active');
    assert.equal((await mod.executePluginTool('up_tool', {})).modelText, 'v2.0.0');

    // Manual rollback API helper restores previous version and keeps plugin active.
    const rb = await mod.rollbackPluginById('v2-upgradable', 'backup-2.0.0');
    assert.equal(rb.ok, true);
    assert.equal((await mod.syncPlugins()).find((p) => p.id === 'v2-upgradable').version, '1.0.0');
    assert.equal((await mod.executePluginTool('up_tool', {})).modelText, 'v1.0.0');

    // Disable: removes tools, prompts, hooks, commands, slots and timers completely.
    await mod.setPluginEnabled('v2-good', false);
    assert.equal(mod._pluginRuntimeSnapshot().find((r) => r.id === 'v2-good').status, 'inactive');
    assert.equal(mod.isPluginTool('v2_echo'), false, 'tool removed');
    assert.equal(mod.isPluginTool('limited_probe'), true, 'other plugins untouched');
    assert.equal(mod.hasPluginHooks('tools/post-execute'), false, 'hook removed');
    assert.equal(mod.pluginPanelSlots().some((p) => p.pluginId === 'v2-good'), false, 'panel slots removed');
    assert.equal(mod.pluginSettingsSlots().length, 0, 'settings slots removed');
    assert.equal(mod.pluginInputActionSlots().length, 0, 'input actions removed');
    assert.equal(mod.pluginRendererForTool('v2_echo'), null, 'renderer removed');
    assert.equal(mod.pluginCommandList().length, 0, 'command removed');
    assert.equal(mod.pluginSystemSections().filter((s) => s.pluginId === 'v2-good').length, 0, 'prompt section removed');
    snap = mod._pluginRuntimeSnapshot();
    assert.equal(snapOf('v2-good').timers, 0, 'timers cleaned on disable');
    assert.equal(snapOf('v2-good').panels, 0);
    assert.equal(snapOf('v2-good').hooks.length, 0);
    assert.equal(snapOf('v2-good').tools.length, 0);
    assert.equal(mod.renderPluginSlot('panel', 'v2-good', 'main').ok, false);
    await assert.rejects(() => mod.runPluginCommand('v2cmd', '', composerApi), /不存在/);
    await assert.rejects(() => mod.invokePluginSlotAction({ kind: 'settings', pluginId: 'v2-good', slotId: 'card', action: 'save', fields: {}, api: composerApi }), /不存在/);
    await assert.rejects(() => mod.runPluginInputAction('v2-good', 'insert', composerApi), /不存在/);

    // Re-enable restores everything; remove cleans up for good.
    await mod.setPluginEnabled('v2-good', true);
    assert.equal(mod.isPluginTool('v2_echo'), true);
    assert.equal(mod.pluginPanelSlots().filter((p) => p.pluginId === 'v2-good').length, 3);
    assert.equal(mod.pluginCommandList().length, 1);
    assert.equal(mod.renderPluginSlot('panel', 'v2-good', 'main').ok, true);
    snap = mod._pluginRuntimeSnapshot();
    assert.equal(snapOf('v2-good').timers, 1);

    await mod.removePluginById('v2-good');
    assert.equal(mod.isPluginTool('v2_echo'), false);
    assert.equal(mod.pluginPanelSlots().length, 0);
    snap = mod._pluginRuntimeSnapshot();
    assert.equal(snap.find((r) => r.id === 'v2-good'), undefined, 'removed plugin record is gone');
  } finally {
    globalThis.__BOUNDLSS_CAP_SCOPE__ = prevCapScope;
    globalThis.fetch = prevFetch;
    globalThis.localStorage = prevStorage;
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
  const uiConvPlan = {
    ok: true, id: 'cjs-ui', name: 'cjs-ui', version: '0.3.0', kind: 'native', entry: 'index.js',
    sourceFormat: 'commonjs', sourceFormatLabel: 'CommonJS（require / module.exports）',
    alreadyUsable: false, convertible: true, needsConversion: true,
    targetManifest: 2, targetManifestLabel: '清单 v2', targetReason: '静态推断出能力与贡献点，可升级为清单 v2',
    capabilities: ['tools'], contributes: { tools: ['cjs_ui_echo'] },
    steps: [
      { key: 'detect', title: '识别来源格式', detail: 'CommonJS', status: 'done' },
      { key: 'rewrite', title: '改写模块与依赖', detail: '1 个文件', status: 'done' },
      { key: 'shims', title: '补齐兼容垫片', detail: 'events', status: 'done' },
      { key: 'manifest', title: '生成清单 v2', detail: 'tools: cjs_ui_echo', status: 'done' },
      { key: 'preflight', title: '预检', detail: '自动复核', status: 'done' },
    ],
    rewrites: [{ file: 'index.js', out: 'index.js', action: 'CommonJS → ESM' }],
    features: ['CommonJS → ESM', '垫片 events', '自动升级清单 v2', '改写 1 个文件'],
    shims: ['events'], warnings: [], blockers: [],
    summary: '将改写 1 个文件，补齐 1 个垫片，目标清单 v2',
    converter: { engine: 'rust', version: '1.0.0' }, sourcePath: 'C:\\demo\\cjs-ui',
  };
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
    if (s === '/api/plugins/preflight') {
      const { source } = JSON.parse(body || '{}');
      if (!String(source).includes('cjs-ui')) {
        return jsonRes({ ok: true, id: 'demo-install', name: 'demo-install', entry: 'index.js', preflight: { ok: true, installable: true, summary: '预检通过', missing: [], problems: [], errorCount: 0, warningCount: 0 }, installed: false });
      }
      return jsonRes({
        ok: true, id: 'cjs-ui', name: 'cjs-ui', entry: 'index.js', sourcePath: 'C:\\demo\\cjs-ui', installed: false, needsConversion: true,
        preflight: { ok: false, installable: false, summary: '该文件夹不是标准插件（缺少 package.json / plugin.json），可由 Rust 转换工具自动转换后植入', missing: [], problems: [], errorCount: 1, warningCount: 0 },
        conversionPlan: uiConvPlan,
      });
    }
    if (s === '/api/framework/convert/run') {
      if (!serverPlugins.some((p) => p.id === 'cjs-ui')) {
        serverPlugins.push({
          id: 'cjs-ui', name: 'cjs-ui', version: '0.3.0', description: 'Rust 转换器生成的插件', kind: 'native', entry: 'index.js', icon: '',
          compat: { ok: true, shimmed: [], unsupported: [] }, hasConfig: false,
          preflight: { ok: true, installable: true, summary: '预检通过', missing: [], problems: [], errorCount: 0, warningCount: 0 },
          conversion: { engine: 'rust', version: '1.0.0', sourceFormat: 'commonjs' },
        });
      }
      return jsonRes({ ok: true, id: 'cjs-ui', name: 'cjs-ui', converted: true, alreadyUsable: false, installed: true, preflight: { ok: true, installable: true }, conversion: { engine: 'rust', version: '1.0.0', sourceFormat: 'commonjs' }, conversionPlan: uiConvPlan });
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
  // Sidebar entry shows active plugin count after boot sync (2 external + 4 built-in modules: browser/computer/diagnose/skills).
  await app.wait(() => (app.q('[data-action="go-view"][data-view="plugins"]')?.textContent || '').includes('6'), 'plugin nav count');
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
  assert.match(app.q('.plugin-deck-stats').textContent.replace(/\s+/g, ' '), /7\s*已植入/);
  assert.match(app.q('.plugin-deck-stats').textContent.replace(/\s+/g, ' '), /6\s*运行中/);
  assert.match(app.q('.plugin-deck-stats').textContent.replace(/\s+/g, ' '), /6\s*工具/);
  assert.match(app.q('.plugin-deck-stats').textContent.replace(/\s+/g, ' '), /8\s*提示词\s*\/\s*钩子/);
  assert.match(app.q('.plugin-deck').textContent, /插件插槽/);
  assert.match(app.q('.plugin-deck').textContent, /boundlss\\plugins/);
  assert.equal(app.q('.native-plugin-card[data-native-plugin="converter"]'), null, 'converter card removed from plugin page');
  assert.equal(app.q('[data-action="plugin-convert-open"]'), null, 'converter entry removed from plugin page');
  assert.ok(!(app.q('.plugins-view')?.textContent || '').includes('Rust 插件转换器'), 'converter no longer listed as plugin');
  assert.ok(app.q('.native-plugin-card[data-native-plugin="computer"]'), 'built-in Rust computer operator card rendered');
  assert.match(app.q('.native-plugin-card[data-native-plugin="computer"]').textContent, /电脑操作/);
  assert.ok(app.q('.native-plugin-card[data-native-plugin="diagnose"]'), 'built-in Rust diagnose card rendered');
  assert.match(app.q('.native-plugin-card[data-native-plugin="diagnose"]').textContent, /诊断/);

  // Built-in headless browser plugin switch: on by default, toggles status, counters, sidebar badge and persists.
  const builtinCard = app.q('.native-plugin-card[data-native-plugin="browser"]');
  assert.ok(builtinCard, 'built-in browser card rendered');
  assert.match(builtinCard.textContent, /运行中/);
  assert.equal(builtinCard.querySelector('input[data-change="builtin-plugin-toggle"]')?.checked, true, 'built-in browser switch on by default');
  app.change('.native-plugin-card[data-native-plugin="browser"] input[data-change="builtin-plugin-toggle"]', false);
  await app.wait(() => /已停用/.test(app.q('.native-plugin-card[data-native-plugin="browser"]')?.textContent || ''), 'built-in browser switched off');
  const builtinOff = app.q('.native-plugin-card[data-native-plugin="browser"]');
  assert.ok(builtinOff.classList.contains('is-off'), 'off style applied to built-in card');
  assert.equal(builtinOff.querySelector('input[data-change="builtin-plugin-toggle"]')?.checked, false);
  const offStats = app.q('.plugin-deck-stats').textContent.replace(/\s+/g, ' ');
  assert.match(offStats, /7\s*已植入/);
  assert.match(offStats, /5\s*运行中/);
  assert.match(offStats, /5\s*工具/);
  assert.match(offStats, /7\s*提示词\s*\/\s*钩子/);
  assert.ok((app.q('[data-action="go-view"][data-view="plugins"]')?.textContent || '').includes('5'), 'sidebar active plugin badge follows built-in switch');
  await app.wait(() => app.snapshot()?.settings?.enableBrowser === false, 'built-in switch persisted to settings');
  app.change('.native-plugin-card[data-native-plugin="browser"] input[data-change="builtin-plugin-toggle"]', true);
  await app.wait(() => /运行中/.test(app.q('.native-plugin-card[data-native-plugin="browser"]')?.textContent || ''), 'built-in browser switched back on');
  assert.match(app.q('.plugin-deck-stats').textContent.replace(/\s+/g, ' '), /6\s*运行中/);
  assert.match(app.q('.plugin-deck-stats').textContent.replace(/\s+/g, ' '), /8\s*提示词\s*\/\s*钩子/);
  await app.wait(() => app.snapshot()?.settings?.enableBrowser === true, 'built-in switch re-enabled in settings');

  // Built-in Rust computer operator switch: independent card, hides native tool, persists setting.
  app.change('.native-plugin-card[data-native-plugin="computer"] input[data-change="builtin-plugin-toggle"]', false);
  await app.wait(() => /已停用/.test(app.q('.native-plugin-card[data-native-plugin="computer"]')?.textContent || ''), 'computer operator switched off');
  assert.match(app.q('.plugin-deck-stats').textContent.replace(/\s+/g, ' '), /5\s*运行中/);
  await app.wait(() => app.snapshot()?.settings?.enableComputer === false, 'computer switch persisted to settings');
  app.change('.native-plugin-card[data-native-plugin="computer"] input[data-change="builtin-plugin-toggle"]', true);
  await app.wait(() => /运行中/.test(app.q('.native-plugin-card[data-native-plugin="computer"]')?.textContent || ''), 'computer operator switched back on');
  await app.wait(() => app.snapshot()?.settings?.enableComputer === true, 'computer switch re-enabled in settings');

  // Built-in diagnose/fix switch.
  app.change('.native-plugin-card[data-native-plugin="diagnose"] input[data-change="builtin-plugin-toggle"]', false);
  await app.wait(() => /已停用/.test(app.q('.native-plugin-card[data-native-plugin="diagnose"]')?.textContent || ''), 'diagnose switched off');
  assert.match(app.q('.plugin-deck-stats').textContent.replace(/\s+/g, ' '), /5\s*运行中/);
  await app.wait(() => app.snapshot()?.settings?.enableDiagnoseFix === false, 'diagnose switch persisted to settings');
  app.change('.native-plugin-card[data-native-plugin="diagnose"] input[data-change="builtin-plugin-toggle"]', true);
  await app.wait(() => /运行中/.test(app.q('.native-plugin-card[data-native-plugin="diagnose"]')?.textContent || ''), 'diagnose switched back on');
  await app.wait(() => app.snapshot()?.settings?.enableDiagnoseFix === true, 'diagnose switch re-enabled in settings');
  assert.match(app.q('.plugin-deck-stats').textContent.replace(/\s+/g, ' '), /6\s*运行中/);

  // Unified skill hub card: single auto-routing plugin, toggle hides tool/prompt and persists.
  const skillsCard = app.q('.native-plugin-card[data-native-plugin="skills"]');
  assert.ok(skillsCard, 'built-in skill hub card rendered');
  assert.match(skillsCard.textContent, /技能中枢/);
  assert.match(skillsCard.textContent, /自动路由/);
  assert.match(skillsCard.textContent, /<code>skill<\/code>|skill/);
  app.change('.native-plugin-card[data-native-plugin="skills"] input[data-change="builtin-plugin-toggle"]', false);
  await app.wait(() => /已停用/.test(app.q('.native-plugin-card[data-native-plugin="skills"]')?.textContent || ''), 'skill hub switched off');
  assert.match(app.q('.plugin-deck-stats').textContent.replace(/\s+/g, ' '), /5\s*运行中/);
  await app.wait(() => app.snapshot()?.settings?.enableSkills === false, 'skill hub switch persisted to settings');
  app.change('.native-plugin-card[data-native-plugin="skills"] input[data-change="builtin-plugin-toggle"]', true);
  await app.wait(() => /运行中/.test(app.q('.native-plugin-card[data-native-plugin="skills"]')?.textContent || ''), 'skill hub switched back on');
  await app.wait(() => app.snapshot()?.settings?.enableSkills === true, 'skill hub switch re-enabled in settings');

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

  // Converter is a core framework service now: reachable from install modal preflight when source needs conversion.
  app.click('.page-head [data-action="plugin-install-open"]');
  await app.wait(() => app.q('[data-overlay="plugin-install"]'), 'install modal for convert');
  app.input('#plugin-install-path', 'C:\\demo\\cjs-ui');
  app.click('[data-overlay="plugin-install"] [data-action="plugin-preflight-run"]');
  await app.wait(() => app.q('[data-overlay="plugin-install"] .plugin-conversion'), 'conversion plan rendered');
  const planText = app.q('[data-overlay="plugin-install"] .plugin-conversion').textContent.replace(/\s+/g, ' ');
  assert.match(planText, /核心转换计划/);
  assert.match(planText, /目标：清单 v2/);
  assert.match(planText, /CommonJS → ESM/);
  assert.match(planText, /垫片 events/);
  assert.match(planText, /识别来源格式/);
  const cta = app.q('[data-overlay="plugin-install"] .plugin-conversion-cta');
  assert.ok(cta, 'conversion CTA rendered when preflight is blocked but convertible');
  assert.match(cta.textContent, /内置转换内核/);
  app.click('[data-overlay="plugin-install"] [data-action="plugin-convert-submit"]');
  await app.wait(() => app.q('[data-overlay="plugin-install"]') && /内置转换并植入/.test(app.q('[data-overlay="plugin-install"]')?.textContent || ''), 'core convert modal');
  app.click('[data-overlay="plugin-install"] [data-action="plugin-install-submit"]');
  await app.wait(() => !app.q('[data-overlay="plugin-install"]') && app.q('.plugin-card[data-plugin-id="cjs-ui"]'), 'converted plugin card');
  const convCall = fetchLog.find((f) => f.url === '/api/framework/convert/run');
  assert.ok(convCall, 'core convert/run called');
  assert.equal(JSON.parse(convCall.body).source, 'C:\\demo\\cjs-ui');
  assert.equal(JSON.parse(convCall.body).install, true);
  const convCard = app.q('.plugin-card[data-plugin-id="cjs-ui"]');
  assert.match(convCard.textContent, /内核转换/, 'converted badge shown on card');
  assert.match(convCard.querySelector('.plugin-conversion-note')?.textContent || '', /核心转换自 commonjs · 引擎 rust/, 'conversion note shown');
  await app.wait(() => app.q('.plugin-card[data-plugin-id="cjs-ui"]')?.classList.contains('status-active'), 'converted plugin active');

  // Separate test page (empty state) is covered by the fresh boot helpers in ui-local.
  assert.deepEqual(errors, [], `no jsdom errors: ${errors.join('; ')} ${logs.join('; ')}`);
});

// ---------------------------------------------------------------------------
// 5) Local UI v2: plugin page badges/starters, settings card, input action,
//    slash command, preflight envelope unpack and install gating
// ---------------------------------------------------------------------------

test('local UI v2: plugin page v2 cards, settings/input/slash slots, preflight unpack and official examples', async () => {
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

  const baseMeta = (over) => ({
    kind: 'native',
    entry: 'index.js',
    icon: '',
    compat: { ok: true, shimmed: [], unsupported: [] },
    hasConfig: false,
    preflight: { ok: true, installable: true, summary: '', missing: [], problems: [], errorCount: 0, warningCount: 0 },
    ...over,
  });
  const reportMeta = baseMeta({
    id: 'report-v2',
    name: '工作区报告生成',
    version: '1.0.0',
    description: '清单 v2 官方示例：工具、提示词、钩子、命令、右栏、设置卡、输入动作、结果渲染器',
    manifestVersion: 2,
    compatMode: 'v2',
    capabilities: ['tools', 'prompts', 'hooks', 'commands', 'ui.slot', 'storage'],
    effectiveCapabilities: ['tools', 'prompts', 'hooks', 'commands', 'ui.slot', 'storage'],
    toolCount: 1,
    sectionCount: 1,
    hookCount: 1,
    panelCount: 1,
    settingsCount: 1,
    inputActionCount: 1,
    rendererCount: 1,
    commandCount: 1,
    tools: ['workspace_report'],
    contributes: {
      tools: ['workspace_report'],
      prompts: ['workspace-report'],
      hooks: ['tools/post-execute'],
      commands: [{ name: 'report', title: '工作区报告', description: '生成工作区报告' }],
      panels: [{ id: 'report-panel', title: '工作区报告', icon: 'fileText', mode: 'readonly' }],
      settings: [{ id: 'report-settings', title: '报告设置', icon: 'sliders', mode: 'interactive' }],
      inputActions: [{ id: 'quick-report', title: '一键填写报告', icon: 'fileText', mode: 'interactive' }],
      renderers: [{ id: 'report-card', tool: 'workspace_report', mode: 'interactive' }],
    },
  });
  const blockedMeta = baseMeta({
    id: 'blocked-v2',
    name: '缺能力的插件',
    version: '0.1.0',
    description: '声明了提示词但没有声明 prompts 能力',
    manifestVersion: 2,
    compatMode: 'v2',
    capabilities: [],
    effectiveCapabilities: [],
    contributes: { prompts: ['bad-prompt'] },
    preflight: {
      ok: false,
      installable: false,
      summary: '缺什么：capability prompts；为什么不能装：清单声明了提示词片段，但 capabilities 未声明 prompts',
      missing: ['capability prompts'],
      errorCount: 1,
      warningCount: 0,
      problems: [{ severity: 'error', code: 'MISSING_CAPABILITY', title: '缺 prompts 能力', missing: 'capability prompts', reason: '清单声明了提示词片段，但 capabilities 未声明 prompts', fix: '在 capabilities 中加入 "prompts"' }],
    },
  });
  let serverPlugins = [reportMeta, blockedMeta];
  const fetchLog = [];
  const importerCalls = [];
  let badInstallCalls = 0;
  let templateBody = null;
  const fetchJson = (url, init) => (init.body ? JSON.parse(String(init.body)) : {});
  win.fetch = async (url, init = {}) => {
    const s = String(url);
    const body = fetchJson(s, init);
    fetchLog.push({ url: s, method: init.method || 'GET', body: init.body ? String(init.body) : '' });
    if (s === '/api/plugins/list') {
      return jsonRes({ ok: true, dir: 'C:\\Users\\Demo\\AppData\\Local\\boundlss\\plugins', sandboxHome: 'C:\\Temp\\sandbox\\home', sandboxRoot: 'C:\\Temp\\sandbox', plugins: serverPlugins });
    }
    if (s === '/api/plugins/upgrade-workspace') {
      const target = serverPlugins.find((p) => p.id === body.id);
      const folder = `C:\\Users\\Demo\\AppData\\Local\\boundlss\\plugin-upgrade-workspaces\\${body.id}`;
      return jsonRes({
        ok: true,
        id: body.id,
        name: target?.name || body.id,
        version: target?.version || '0.1.0',
        workspaceFolder: folder,
        workspaceName: `插件 AI 升级 · ${target?.name || body.id}`,
        runtimeVersion: '1.5.0',
        preflight: target?.preflight,
        compat: target?.compat,
      });
    }
    if (s === '/api/plugins/preflight') {
      const src = String(body.source || '');
      if (src.includes('bad-plugin')) {
        return jsonRes({
          ok: true,
          id: 'bad-demo',
          sourcePath: src,
          installed: false,
          preflight: {
            ok: false,
            installable: false,
            summary: '缺什么：capability prompts；为什么不能装：清单声明了提示词片段，但 capabilities 未声明 prompts',
            missing: ['capability prompts'],
            errorCount: 1,
            warningCount: 0,
            problems: [{ severity: 'error', code: 'MISSING_CAPABILITY', title: '缺 prompts 能力', missing: 'capability prompts', reason: '清单声明了提示词片段，但 capabilities 未声明 prompts', fix: '在 capabilities 中加入 "prompts"' }],
          },
        });
      }
      return jsonRes({ ok: true, id: 'fixture-good', sourcePath: src, installed: false, preflight: { ok: true, installable: true, summary: '预检通过', missing: [], errorCount: 0, warningCount: 0, problems: [] } });
    }
    if (s === '/api/plugins/install') {
      const src = String(body.source || '');
      if (src.includes('bad-plugin')) {
        badInstallCalls += 1;
        return jsonRes({ ok: false, error: '缺什么：capability prompts；为什么不能装：清单声明了提示词片段，但 capabilities 未声明 prompts' }, 400);
      }
      if (!serverPlugins.some((p) => p.id === 'fixture-good')) {
        serverPlugins.push(baseMeta({ id: 'fixture-good', name: '预检通过的插件', version: '1.0.0', description: '来自预检通过后植入的插件', manifestVersion: 2, compatMode: 'v2', capabilities: ['tools'], effectiveCapabilities: ['tools'], toolCount: 1, tools: ['good_tool'], contributes: { tools: ['good_tool'] } }));
      }
      return jsonRes({ ok: true, id: 'fixture-good', name: '预检通过的插件' });
    }
    if (s === '/api/plugins/install-example') {
      if (!serverPlugins.some((p) => p.id === 'boundlss-https-query')) {
        serverPlugins.push(baseMeta({ id: 'boundlss-https-query', name: 'HTTPS 查询', version: '1.0.0', description: '官方示例：HTTPS 查询', manifestVersion: 2, compatMode: 'v2', capabilities: ['tools'], effectiveCapabilities: ['tools'], toolCount: 1, tools: ['https_query'], contributes: { tools: ['https_query'] } }));
      }
      return jsonRes({ ok: true, id: 'boundlss-https-query', name: 'HTTPS 查询' });
    }
    if (s === '/api/plugins/install-template') {
      templateBody = body;
      if (!serverPlugins.some((p) => p.id === 'boundlss-starter-plugin')) {
        serverPlugins.push(baseMeta({ id: 'boundlss-starter-plugin', name: '我的插件模板', version: '0.1.0', description: '从插件模板创建', manifestVersion: 2, compatMode: 'v2', capabilities: ['tools'], effectiveCapabilities: ['tools'], toolCount: 1, tools: ['starter_echo'], contributes: { tools: ['starter_echo'] } }));
      }
      return jsonRes({ ok: true, id: 'boundlss-starter-plugin', name: '我的插件模板', template: true });
    }
    if (s.startsWith('/api/proxy?')) return jsonRes({ data: [] });
    throw new Error(`unexpected fetch: ${s}`);
  };
  win.__BOUNDLSS_PLUGIN_IMPORTER__ = async (url) => {
    const id = decodeURIComponent(String(url).split('/')[2]);
    importerCalls.push({ id, url });
    if (id === 'report-v2') {
      return {
        name: '工作区报告生成',
        apply(ctx) {
          ctx.tools.register({
            name: 'workspace_report',
            description: '生成工作区报告',
            parameters: {},
            execute: async () => ({ title: '示例报告', items: 3 }),
          });
          ctx.systemPrompt.section({ name: 'workspace-report', order: 450, text: '需要报告时调用 workspace_report。' });
          ctx.on('tools/post-execute', async (_exec, _result, next) => next());
          ctx.commands.register({
            name: 'report',
            title: '工作区报告',
            description: '生成工作区报告',
            run(args, runCtx) {
              runCtx.setDraft(`生成工作区报告${args ? `：${args}` : ''}`);
              return { toast: '已填入报告命令' };
            },
          });
          ctx.ui.panel({ id: 'report-panel', render: () => '<div class="report-panel">最近一次工作区报告</div>' });
          ctx.ui.settings({
            id: 'report-settings',
            render: (view) => `<div class="report-settings-card">备注：${String(view.data.note || '（空）')}</div><input data-plugin-field="note" value="${String(view.data.note || '')}"><button type="button" class="btn btn-sm" data-plugin-action="save">保存备注</button>`,
            onAction: (action, payload, view) => {
              view.setData({ note: String(payload.fields?.note || '') });
              return { toast: '备注已保存' };
            },
          });
          ctx.ui.inputAction({
            id: 'quick-report',
            title: '一键填写报告',
            run: (runCtx) => {
              runCtx.setDraft(`【工作区报告】资料：${runCtx.workspace?.name || '默认工作区'}`);
              return { toast: '已填入输入框' };
            },
          });
          ctx.ui.renderer({
            id: 'report-card',
            tool: 'workspace_report',
            render: (view) => `<div class="report-renderer">${String(view.value?.title || '')}</div>`,
            onAction: () => ({}),
          });
        },
      };
    }
    const toolName = id === 'fixture-good' ? 'good_tool' : id === 'boundlss-https-query' ? 'https_query' : 'starter_echo';
    return {
      name: id,
      apply(ctx) {
        ctx.tools.register({ name: toolName, description: '测试工具', parameters: {}, execute: async () => 'ok' });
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
    async wait(fn, label, timeout) {
      return waitFor(fn, label, timeout);
    },
  };
  await waitFor(() => doc.querySelector('#app-shell') || doc.querySelector('.boot-fatal'), 'app mount');
  assert.equal(doc.querySelector('.boot-fatal'), null, 'app boots without fatal error');

  // 1) Input-area action slot registered by a v2 plugin: fills composer draft.
  await app.wait(() => app.q('.hero-tools .plugin-input-action[data-plugin-id="report-v2"][data-slot-id="quick-report"]'), 'plugin input action button');
  const inputActionBtn = app.q('.plugin-input-action[data-plugin-id="report-v2"]');
  assert.match(inputActionBtn.textContent, /一键填写报告/);
  app.click(inputActionBtn);
  await app.wait(() => (app.q('#composer-input')?.value || '').includes('【工作区报告】'), 'input action writes composer draft');
  assert.match(app.q('#composer-input').value, /默认工作区|工作区/);

  // 2) Slash command contributed by plugin appears alongside skills and runs.
  app.input('#composer-input', '/rep');
  await app.wait(() => app.q('.slash-item[data-plugin-cmd="1"]'), 'plugin slash command entry');
  const slashItem = app.q('.slash-item[data-plugin-cmd="1"]');
  assert.match(slashItem.textContent, /工作区报告/);
  app.click(slashItem);
  await app.wait(() => app.q('#composer-input')?.value === '生成工作区报告', 'slash command writes draft');
  assert.match(doc.body.textContent, /已填入报告命令/);

  // 3) Plugins page: v2 badge, declared capabilities, slot counters, blocked preflight line, starters.
  app.click('[data-action="go-view"][data-view="plugins"]');
  await app.wait(() => app.q('.plugins-view') && app.qa('.plugin-card').length === 2, 'v2 plugins view cards');
  const rcard = app.q('.plugin-card[data-plugin-id="report-v2"]');
  assert.ok(rcard.classList.contains('status-active'), 'v2 report plugin active');
  assert.ok(rcard.querySelector('.plugin-kind.v2'), '清单 v2 badge rendered');
  assert.match(rcard.textContent, /清单 v2/);
  const declared = rcard.querySelector('.plugin-declared-caps')?.textContent || '';
  assert.match(declared, /capabilities/);
  assert.match(declared, /ui\.slot/);
  assert.match(declared, /hooks/);
  const capsText = rcard.querySelector('.plugin-caps')?.textContent.replace(/\s+/g, ' ') || '';
  assert.match(capsText, /右栏 1/);
  assert.match(capsText, /设置卡 1/);
  assert.match(capsText, /输入动作 1/);
  assert.match(capsText, /结果渲染 1/);
  assert.match(capsText, /命令 1/);
  assert.match(rcard.querySelector('.plugin-tool-chips')?.textContent || '', /workspace_report/);
  const bcard = app.q('.plugin-card[data-plugin-id="blocked-v2"]');
  assert.ok(bcard.classList.contains('status-blocked'), 'missing-capability plugin blocked');
  const badLine = bcard.querySelector('.plugin-preflight-line.bad, .plugin-error')?.textContent || '';
  assert.match(badLine, /缺什么：.*capability prompts/);
  assert.match(badLine, /为什么不能装：/);
  assert.equal(bcard.querySelector('input[data-change="plugin-toggle"]')?.disabled, true, 'blocked v2 plugin switch disabled');
  assert.equal(app.qa('.plugin-starter').length, 3, 'three official examples shown');
  assert.ok(app.q('.plugin-starter[data-id="boundlss-text-kit"]'));
  assert.ok(app.q('.plugin-starter[data-id="boundlss-https-query"]'));
  assert.ok(app.q('.plugin-starter[data-id="boundlss-workspace-report"]'));
  assert.ok(app.q('[data-action="plugin-template-create"]'), 'template button shown');

  // 3b) Plugins page layout: workshop deck fuses the official examples; switches live in title rows; actions sit in card footers.
  assert.ok(app.q('.plugin-list .native-plugin-card[data-native-plugin="browser"]'), 'built-in card shares plugin list');
  assert.ok(app.q('.plugin-list .plugin-card[data-plugin-id="report-v2"]'), 'installed cards share plugin list');
  assert.ok(app.q('.plugin-deck .plugin-starters'), 'official examples fused inside workshop deck');
  const pluginsHtml = app.q('.plugins-view')?.innerHTML || '';
  assert.ok(pluginsHtml.indexOf('plugin-starters') < pluginsHtml.indexOf('data-native-plugin="browser"'), 'fused workshop deck appears before plugin list');
  assert.ok(app.q('.native-plugin-card .plugin-title-row .plugin-switch input[data-change="builtin-plugin-toggle"]'), 'built-in switch lives in title row');
  const reportFoot = app.q('.plugin-card[data-plugin-id="report-v2"] .plugin-card-foot');
  assert.ok(reportFoot, 'plugin action bar rendered as card footer');
  assert.equal(reportFoot.querySelector('[data-action="plugin-upgrade-open"]'), null, 'no unconditional manual upgrade action');
  assert.equal(reportFoot.querySelector('[data-action="plugin-ai-upgrade"]'), null, 'compatible plugin shows no AI upgrade prompt');
  const blockedFoot = app.q('.plugin-card[data-plugin-id="blocked-v2"] .plugin-card-foot');
  assert.ok(blockedFoot, 'blocked plugin footer rendered');
  assert.ok(blockedFoot.querySelector('[data-action="plugin-ai-upgrade"]'), 'incompatible plugin shows AI upgrade action');
  assert.match(blockedFoot.querySelector('[data-action="plugin-ai-upgrade"]').textContent || '', /发送到工作区升级/);
  assert.match(app.q('.plugin-starter[data-id="boundlss-text-kit"] .plugin-starter-cta')?.textContent || '', /植入/);
  assert.equal(app.qa('.plugin-starters').length, 1, 'only one fused starter section');

  // 4) Settings modal: plugin extension tab lists interactive settings card, saves state and re-renders.
  app.click('.conn-card[data-action="open-settings"]');
  await app.wait(() => app.q('[data-overlay="settings"]'), 'settings modal');
  assert.ok(app.q('.settings-nav-item[data-action="settings-tab"][data-tab="plugins"]'), 'plugin settings tab');
  app.click('.settings-nav-item[data-action="settings-tab"][data-tab="plugins"]');
  await app.wait(() => app.q('.plugin-slot-card[data-plugin-id="report-v2"][data-slot-id="report-settings"]'), 'plugin settings card');
  const sCard = app.q('.plugin-slot-card[data-plugin-id="report-v2"][data-slot-id="report-settings"]');
  assert.equal(sCard.dataset.slotMode, 'interactive');
  assert.match(sCard.textContent, /交互卡片/);
  assert.match(sCard.textContent, /备注：（空）/);
  app.input('.plugin-slot-card[data-plugin-id="report-v2"] [data-plugin-field="note"]', '今日测试');
  app.click('.plugin-slot-card[data-plugin-id="report-v2"] [data-plugin-action="save"]');
  await app.wait(() => (app.q('.plugin-slot-card[data-plugin-id="report-v2"][data-slot-id="report-settings"]')?.textContent || '').includes('备注：今日测试'), 'settings card state saved and re-rendered');
  assert.match(app.q('.plugin-slot-card[data-plugin-id="report-v2"]').textContent, /交互卡片/);
  assert.match(doc.body.textContent, /备注已保存/);
  app.click('[data-overlay="settings"] .modal-head [data-action="modal-close"]');
  await app.wait(() => !app.q('[data-overlay="settings"]'), 'settings modal closed');

  // 5) Install modal preflight: nested backend envelope must unpack, bad plugin gated before install.
  app.click('.page-head [data-action="plugin-install-open"]');
  await app.wait(() => app.q('[data-overlay="plugin-install"]'), 'install modal');
  app.input('#plugin-install-path', 'C:\\demo\\bad-plugin');
  app.click('[data-action="plugin-preflight-run"]');
  await app.wait(() => app.q('.plugin-preflight.bad'), 'preflight failed panel');
  const pfBad = app.q('.plugin-preflight');
  const pfBadText = pfBad.textContent.replace(/\s+/g, ' ');
  assert.match(pfBadText, /预检未通过，不能植入/);
  assert.match(pfBadText, /错误 1 · 提示 0/, 'nested errorCount/warningCount unpacked');
  assert.match(app.q('.plugin-preflight-summary').textContent, /缺什么：capability prompts/);
  assert.match(pfBadText, /缺 prompts 能力/);
  assert.match(pfBadText, /缺什么/);
  assert.match(pfBadText, /为什么不能装/);
  assert.match(pfBadText, /建议/);
  assert.match(pfBadText, /在 capabilities 中加入 "prompts"/);
  app.click('[data-action="plugin-install-submit"]');
  await app.wait(() => app.q('[data-overlay="plugin-install"] .plugin-error'), 'blocked install error line');
  assert.match(app.q('[data-overlay="plugin-install"] .plugin-error').textContent.replace(/\s+/g, ' '), /缺什么：.*capability prompts/);
  assert.match(app.q('[data-overlay="plugin-install"] .plugin-error').textContent.replace(/\s+/g, ' '), /为什么不能装：/);
  assert.equal(badInstallCalls, 0, 'blocked plugin never posted to /api/plugins/install');
  assert.ok(!fetchLog.some((f) => f.url === '/api/plugins/install' && f.body.includes('bad-plugin')), 'no install request for blocked plugin');

  app.input('#plugin-install-path', 'C:\\demo\\good-plugin');
  app.click('[data-action="plugin-preflight-run"]');
  await app.wait(() => app.q('.plugin-preflight.ok'), 'preflight passed panel');
  const pfOkText = app.q('.plugin-preflight').textContent.replace(/\s+/g, ' ');
  assert.match(pfOkText, /预检通过，可以植入/);
  assert.match(pfOkText, /错误 0 · 提示 0/);
  app.click('[data-action="plugin-install-submit"]');
  await app.wait(() => !app.q('[data-overlay="plugin-install"]') && app.q('.plugin-card[data-plugin-id="fixture-good"].status-active'), 'preflighted plugin installed and active');
  const installCall = fetchLog.find((f) => f.url === '/api/plugins/install');
  assert.equal(JSON.parse(installCall.body).source, 'C:\\demo\\good-plugin');
  assert.ok(fetchLog.filter((f) => f.url === '/api/plugins/preflight').some((f) => f.body.includes('good-plugin')), 'preflight called with good path');

  // 6) Official example and template buttons POST to backend and hot-insert new cards.
  app.click('.plugin-starter[data-id="boundlss-https-query"]');
  await app.wait(() => app.q('.plugin-card[data-plugin-id="boundlss-https-query"].status-active'), 'official example installed active');
  const exampleCall = fetchLog.find((f) => f.url === '/api/plugins/install-example');
  assert.equal(JSON.parse(exampleCall.body).id, 'boundlss-https-query');
  assert.match(doc.body.textContent, /已植入官方示例「HTTPS 查询」/);
  app.click('[data-action="plugin-template-create"]');
  await app.wait(() => app.q('.plugin-card[data-plugin-id="boundlss-starter-plugin"].status-active'), 'template plugin created active');
  assert.ok(fetchLog.some((f) => f.url === '/api/plugins/install-template'), 'template endpoint called');
  assert.equal(templateBody && templateBody.id, '', 'template uses default id');
  assert.match(doc.body.textContent, /已从模板创建插件「我的插件模板」/);
  assert.ok(importerCalls.some((c) => c.id === 'boundlss-starter-plugin'), 'template plugin imported');
  assert.ok(importerCalls.some((c) => c.id === 'boundlss-https-query'), 'example plugin imported');
  assert.ok(importerCalls.some((c) => c.id === 'report-v2'), 'v2 report plugin imported');

  // 7) Incompatibility-only AI upgrade: clicking sends the plugin task to a dedicated workspace.
  //    With no model connected yet, the generated upgrade prompt stays in the workspace composer.
  app.click('.plugin-card[data-plugin-id="blocked-v2"] [data-action="plugin-ai-upgrade"]');
  await app.wait(() => app.q('.view-chat') && (app.q('.crumb-ws')?.textContent || '').includes('插件 AI 升级 · 缺能力的插件'), 'AI upgrade workspace opened');
  await app.wait(() => (app.q('#composer-input')?.value || '').includes('MISSING_CAPABILITY'), 'AI upgrade prompt written to workspace composer');
  const upgradeDraft = app.q('#composer-input').value;
  assert.match(upgradeDraft, /插件 ID（必须保持不变）：blocked-v2/);
  assert.match(upgradeDraft, /capability prompts/);
  assert.match(upgradeDraft, /plugin-upgrade-workspaces\\blocked-v2/);
  assert.match(upgradeDraft, /manifestVersion 为 2/);
  assert.equal(app.q('[data-overlay="plugin-install"]'), null, 'manual folder upgrade modal never opened');
  assert.ok(fetchLog.some((f) => f.url === '/api/plugins/upgrade-workspace' && JSON.parse(f.body || '{}').id === 'blocked-v2'), 'workspace staging endpoint called');

  assert.deepEqual(errors, [], `no jsdom errors: ${errors.join('; ')} ${logs.join('; ')}`);
});