import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const EXE = path.join(ROOT, 'boundlss-desktop', 'boundlss.exe');
const TASKKILL_EXE = (() => {
  const full = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  return fs.existsSync(full) ? full : 'taskkill';
})();
const isWin = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 极简 stdio MCP 服务端（换行分隔 JSON-RPC 2.0），用于验证真实握手 / tools/list / tools/call。
const FAKE_MCP_SOURCE = `'use strict';
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
}
function sendError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\\n');
}
rl.on('line', (line) => {
  if (!line || !line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const id = msg.id;
  const method = msg.method || '';
  const params = msg.params || {};
  if (method === 'initialize') {
    return send(id, {
      protocolVersion: params.protocolVersion || '2024-11-05',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'fake-echo', version: '1.0.0' },
    });
  }
  if (method === 'notifications/initialized') return;
  if (method === 'ping') return send(id, {});
  if (method === 'tools/list') {
    return send(id, {
      tools: [{
        name: 'echo',
        title: 'Echo 回声',
        description: 'Echo back the text argument.',
        inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'text to echo' } }, required: ['text'] },
      }],
    });
  }
  if (method === 'tools/call') {
    if (params.name !== 'echo') return sendError(id, -32602, 'unknown tool: ' + params.name);
    const a = params.arguments || {};
    const text = String(a.text == null ? '' : a.text);
    return send(id, {
      content: [{ type: 'text', text: 'MCP-ECHO:' + text }],
      structuredContent: { echoed: text },
      isError: false,
    });
  }
  if (id !== undefined && id !== null) sendError(id, -32601, 'method not found');
});
`;

async function waitFor(fn, label, tries = 160, interval = 50) {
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'boundlss-v12-test-'));
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const portFile = path.join(tmp, 'port.txt');
  const child = spawn(EXE, ['--server-only', portFile], {
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, BOUNDLSS_DATA_DIR: dataDir, BOUNDLSS_CHECKPOINT_DIR: path.join(dataDir, 'checkpoints') },
  });
  t.after(() => {
    try {
      spawnSync(TASKKILL_EXE, ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
  const port = await waitFor(() => {
    if (child.exitCode !== null) throw new Error(`server-only exited with ${child.exitCode}`);
    if (!fs.existsSync(portFile)) return 0;
    const n = Number(fs.readFileSync(portFile, 'utf8').trim());
    return Number.isInteger(n) && n > 0 ? n : 0;
  }, 'server port file');
  return { child, port, base: `http://127.0.0.1:${port}`, tmp, dataDir };
}

function makeClient(base) {
  async function raw(p, { method = 'GET', body, marker = true, origin, headers = {} } = {}) {
    const h = { ...headers };
    if (marker) h['X-Boundlss-Local'] = '1';
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (origin) h.Origin = origin;
    const res = await fetch(`${base}${p}`, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { res, status: res.status, data, text };
  }
  const get = (p, o = {}) => raw(p, { ...o, method: 'GET' });
  const post = (p, body, o = {}) => raw(p, { ...o, method: 'POST', body: body ?? {} });
  return { raw, get, post };
}

test('v1.2 无界: OpenAPI/health, workspace checkpoints and MCP bridge', { skip: !isWin }, async (t) => {
  const { base, tmp } = await startServerOnly(t);
  const { get, post } = makeClient(base);
  const ws = fs.mkdtempSync(path.join(tmp, 'ws-'));
  const execute = (body) => post('/api/tools/execute', { workspaceRoot: ws, sessionId: 'v12-test', ...body }, { origin: base });

  await t.test('health & openapi discovery', async () => {
    const h = await get('/api/health', { marker: false });
    assert.equal(h.status, 200);
    assert.equal(h.data.ok, true);
    assert.equal(h.data.app, 'boundlss');
    assert.equal(h.data.edition, '无界');
    assert.equal(h.data.version, '1.2.1');
    assert.equal(h.data.toolHost, 'v2');
    assert.equal(h.data.capabilities.toolKernel, true);
    assert.equal(h.data.capabilities.checkpoints, true);
    assert.equal(h.data.capabilities.mcpClient, true);
    assert.equal(h.data.capabilities.mcpServer, true);
    assert.equal(h.data.capabilities.openapi, true);
    assert.equal(h.data.capabilities.plugins, '2.0');
    assert.equal(h.data.capabilities.computerOperator, true);
    assert.equal(h.data.capabilities.codingDiagnoseFix, true);
    assert.equal(h.data.capabilities.polyglotRuntime, true);
    assert.equal(h.data.capabilities.pluginConverterCore, true);
    assert.equal(h.data.framework?.engine, 'boundlss-core-rust');
    assert.equal(h.data.framework?.version, '3.1');
    assert.deepEqual(h.data.framework?.tools, ['browser', 'computer', 'diagnose', 'polyglot']);
    assert.deepEqual(h.data.framework?.capabilities, ['browser-operator', 'computer-operator', 'coding-diagnose-fix', 'polyglot-runtime']);
    assert.deepEqual(h.data.framework?.coreServices, ['plugin-converter']);
    assert.deepEqual(h.data.permissionModes, ['chat', 'readOnly', 'workspaceWrite', 'fullAccess', 'autoReview']);
    assert.ok(h.data.toolSources.includes('mcp'));
    assert.equal(h.data.endpoints.openapi, '/api/openapi.json');
    assert.equal(h.data.endpoints.mcpRpc, '/api/mcp/rpc');
    assert.equal(h.data.endpoints.checkpoints, '/api/checkpoints/list');
    assert.equal(h.data.endpoints.framework, '/api/framework');

    const fw = await get('/api/framework');
    assert.equal(fw.status, 200);
    assert.equal(fw.data.ok, true);
    assert.equal(fw.data.engine, 'boundlss-core-rust');
    assert.equal(fw.data.version, '3.1');
    assert.equal(fw.data.native, true);
    assert.equal(fw.data.capabilityCount, 4);
    assert.deepEqual(fw.data.capabilities.map((c) => c.id), ['browser-operator', 'computer-operator', 'coding-diagnose-fix', 'polyglot-runtime']);
    assert.deepEqual(fw.data.capabilities.map((c) => c.tool), ['browser', 'computer', 'diagnose', 'polyglot']);
    assert.deepEqual(fw.data.capabilities.map((c) => c.setting), ['enableBrowser', 'enableComputer', 'enableDiagnoseFix', '']);
    assert.deepEqual(fw.data.capabilities.map((c) => c.module), ['browser.rs', 'computer.rs', 'diagnose.rs', 'polyglot.rs']);
    assert.ok(fw.data.capabilities.every((c) => c.native === true && c.engine === 'rust' && typeof c.prompt === 'string' && c.prompt.length > 40));
    assert.ok(fw.data.capabilities[1].actions.includes('screenshot') && fw.data.capabilities[1].readOnlyActions.includes('list_windows'));
    assert.deepEqual(fw.data.capabilities[2].actions, ['baseline', 'verify']);
    assert.deepEqual(fw.data.capabilities[3].actions, ['detect', 'analyze', 'run', 'troubleshoot']);
    assert.ok(fw.data.capabilities[3].languages.includes('python') && fw.data.capabilities[3].languages.includes('java') && fw.data.capabilities[3].languages.includes('csharp') && fw.data.capabilities[3].languages.includes('cpp'));
    assert.equal(Array.isArray(fw.data.coreServices), true);
    const convSvc = fw.data.coreServices.find((s) => s.id === 'plugin-converter');
    assert.ok(convSvc, 'plugin-converter core service described');
    assert.equal(convSvc.module, 'converter.rs');
    assert.equal(convSvc.alwaysOn, true);
    assert.ok(convSvc.endpoints.includes('/api/framework/convert/analyze') && convSvc.endpoints.includes('/api/framework/convert/run'));
    assert.ok(convSvc.usedBy.includes('plugin-install') && convSvc.usedBy.includes('plugin-scan') && convSvc.usedBy.includes('plugin-preflight-preview'));

    const spec = await get('/api/openapi.json', { marker: false });
    assert.equal(spec.status, 200);
    assert.match(spec.data.openapi, /^3\.1\./);
    assert.equal(spec.data.info.version, '1.2.1');
    assert.match(spec.data.info.title, /无界/);
    for (const p of ['/api/health', '/api/openapi.json', '/api/framework', '/api/framework/convert/analyze', '/api/framework/convert/run', '/api/tools/execute', '/api/checkpoints/list', '/api/checkpoints/restore', '/api/mcp/rpc', '/api/mcp/add', '/api/mcp/list']) {
      assert.ok(spec.data.paths[p], `openapi path ${p}`);
    }
    assert.ok(spec.data.components.securitySchemes.LocalMarker, 'security scheme');
    assert.equal(spec.data['x-boundlss'].toolHost, 'v2');
    assert.equal(spec.data['x-boundlss'].capabilities.computerOperator, true);
    assert.equal(spec.data['x-boundlss'].capabilities.codingDiagnoseFix, true);
    assert.equal(spec.data['x-boundlss'].capabilities.polyglotRuntime, true);
    assert.equal(spec.data['x-boundlss'].capabilities.pluginConverterCore, true);
    assert.equal(spec.data['x-boundlss'].capabilities.framework, 'boundlss-core-rust');
    assert.deepEqual(spec.data['x-boundlss'].frameworkCapabilities.map((c) => c.id), ['browser-operator', 'computer-operator', 'coding-diagnose-fix', 'polyglot-runtime']);

    const missing = await get('/api/definitely-missing');
    assert.equal(missing.status, 404);
    assert.ok(missing.data && typeof missing.data === 'object', 'unknown /api/* returns JSON 404');
  });

  await t.test('checkpoints: auto snapshot before fs_edit and one-click restore', async () => {
    const note = path.join(ws, 'note.txt');
    fs.writeFileSync(note, 'before-edit token\n', 'utf8');
    const r = await execute({ tool: 'fs_edit', args: { path: note, oldText: 'before-edit token', newText: 'after-edit token' }, mode: 'workspaceWrite' });
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, true, r.text);
    assert.equal(r.data.state, 'succeeded');
    assert.equal(fs.readFileSync(note, 'utf8'), 'after-edit token\n');
    const cp = r.data.result?.checkpoint;
    assert.ok(cp && typeof cp === 'object', 'checkpoint object attached to result');
    assert.equal(cp.available, true);
    assert.ok(cp.complete !== false);
    assert.ok(String(cp.summary || '').length > 0);

    const jobId = r.data.jobId;
    assert.ok(jobId);
    const list = await get('/api/checkpoints/list');
    assert.equal(list.status, 200);
    assert.equal(list.data.ok, true);
    assert.ok(Array.isArray(list.data.checkpoints));
    const row = list.data.checkpoints.find((c) => c.jobId === jobId);
    assert.ok(row, 'checkpoint listed by job id');
    assert.equal(row.complete, true);
    assert.ok(row.paths.includes(note) || row.paths.some((p) => p.toLowerCase() === note.toLowerCase()));

    const job = await get(`/api/jobs/get?id=${encodeURIComponent(jobId)}`);
    assert.equal(job.status, 200);
    assert.ok(job.data.job?.result?.checkpoint?.available, 'job detail carries checkpoint metadata');

    const back = await post('/api/checkpoints/restore', { jobId });
    assert.equal(back.status, 200);
    assert.equal(back.data.ok, true, back.text);
    assert.equal(back.data.jobId, jobId);
    assert.ok(Array.isArray(back.data.restored) && back.data.restored.length === 1);
    assert.equal(back.data.restored[0].action, 'restored_file');
    assert.equal(fs.readFileSync(note, 'utf8'), 'before-edit token\n', 'file restored to pre-edit content');
  });

  await t.test('checkpoints: newly created file is removed on restore and snapshot is atomic to tool success', async () => {
    const created = path.join(ws, 'created-by-tool.txt');
    const r = await execute({ tool: 'fs_write', args: { path: created, content: 'hello new file', overwrite: true }, mode: 'workspaceWrite' });
    assert.equal(r.data.ok, true, r.text);
    assert.equal(fs.readFileSync(created, 'utf8'), 'hello new file');
    assert.equal(r.data.result?.checkpoint?.available, true);
    const back = await post('/api/checkpoints/restore', { jobId: r.data.jobId });
    assert.equal(back.data.ok, true, back.text);
    assert.equal(back.data.restored[0].action, 'removed_created');
    assert.equal(fs.existsSync(created), false, 'newly created file removed by restore');

    const missing = await post('/api/checkpoints/restore', { jobId: 'no-such-job' });
    assert.equal(missing.data.ok, false);
    assert.equal(missing.data.code, 'CHECKPOINT_NOT_FOUND');
    const denied = await execute({ tool: 'fs_write', args: { path: path.join(ws, 'blocked.txt'), content: 'x', overwrite: true }, mode: 'readOnly' });
    assert.equal(denied.data.ok, false);
    assert.equal(fs.existsSync(path.join(ws, 'blocked.txt')), false);
  });

  await t.test('mcp: stdio client discovers tools, executes through ToolHost, and removes cleanly', async () => {
    const scriptPath = path.join(tmp, 'fake-mcp.cjs');
    fs.writeFileSync(scriptPath, FAKE_MCP_SOURCE, 'utf8');

    const add = await post('/api/mcp/add', { name: 'Test Echo', command: process.execPath, args: [scriptPath], timeoutMs: 10000 }, { origin: base });
    assert.equal(add.status, 200, add.text);
    assert.equal(add.data.ok, true, add.text);
    assert.ok(!add.data.warning, `mcp connected without warning: ${add.data.warning || ''}`);
    const sid = add.data.serverId;
    assert.equal(sid, 'test-echo');
    const toolId = 'mcp.test-echo.echo';
    const tool = (add.data.tools || []).find((x) => x.id === toolId);
    assert.ok(tool, 'discovered mcp tool is listed');
    assert.equal(tool.serverId, sid);
    assert.equal(tool.inputSchema?.properties?.text?.type, 'string');
    assert.equal(add.data.servers.find((s) => s.id === sid)?.connected, true);

    const list = await get('/api/mcp/list');
    assert.equal(list.data.ok, true);
    assert.equal(list.data.endpoint, '/api/mcp/rpc');
    assert.ok(list.data.tools.some((x) => x.id === toolId));
    assert.equal(typeof list.data.configFile, 'string');
    assert.ok(fs.existsSync(list.data.configFile), 'mcp servers.json persisted');

    const cat = await get('/api/tools/catalog');
    assert.ok(cat.data.tools.some((x) => x.id === toolId && x.source === 'mcp'), 'mcp tool registered in ToolHost catalog');
    assert.ok(cat.data.counts.external >= 1, 'external tool count includes the mcp tool');
    assert.ok(cat.data.sources.includes('mcp'));

    const run = await execute({ tool: toolId, args: { text: 'hello-mcp' }, mode: 'fullAccess' });
    assert.equal(run.status, 200, run.text);
    assert.equal(run.data.ok, true, run.text);
    assert.equal(run.data.state, 'succeeded');
    assert.equal(run.data.result.ok, true);
    assert.equal(run.data.result.text, 'MCP-ECHO:hello-mcp');
    assert.ok(run.data.jobId, 'mcp call tracked as a job');
    const job = await get(`/api/jobs/get?id=${encodeURIComponent(run.data.jobId)}`);
    assert.equal(job.data.job?.tool, toolId);
    assert.equal(job.data.job?.state, 'succeeded');
    assert.equal(job.data.job?.result?.structuredContent?.echoed, 'hello-mcp');

    const denied = await execute({ tool: toolId, args: { text: 'nope' }, mode: 'chat' });
    assert.equal(denied.data.ok, false);
    assert.equal(denied.data.code, 'PERMISSION_DENIED');

    const rpcInit = await post('/api/mcp/rpc', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }, { origin: base });
    assert.equal(rpcInit.status, 200, rpcInit.text);
    assert.equal(rpcInit.data.jsonrpc, '2.0');
    assert.equal(rpcInit.data.id, 1);
    assert.equal(rpcInit.data.result.protocolVersion, '2024-11-05');
    assert.equal(rpcInit.data.result.serverInfo.name, 'boundlss');

    const rpcList = await post('/api/mcp/rpc', { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { origin: base });
    assert.equal(rpcList.data.result.tools.length >= 9, true, 'native + mcp tools visible through inbound MCP server');
    assert.ok(rpcList.data.result.tools.some((x) => x.name === toolId));

    const rpcCall = await post('/api/mcp/rpc', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: toolId, arguments: { text: 'via-rpc' } }, mode: 'fullAccess', workspaceRoot: ws }, { origin: base });
    assert.equal(rpcCall.status, 200, rpcCall.text);
    assert.equal(rpcCall.data.result.isError, false);
    assert.match(rpcCall.data.result.content[0].text, /MCP-ECHO:via-rpc/);

    const rpcDenied = await post('/api/mcp/rpc', { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: toolId, arguments: { text: 'blocked' } }, mode: 'chat', workspaceRoot: ws }, { origin: base });
    assert.equal(rpcDenied.data.result.isError, true);
    assert.notEqual(rpcDenied.data.result.content[0].text, 'MCP-ECHO:blocked');

    const bad = await post('/api/mcp/rpc', { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'mcp.unknown.tool', arguments: {} }, mode: 'fullAccess' }, { origin: base });
    assert.equal(bad.data.result.isError, true);

    const refresh = await post('/api/mcp/refresh', { id: sid }, { origin: base });
    assert.equal(refresh.data.ok, true, refresh.text);
    assert.ok((refresh.data.results || []).some((x) => x.ok !== false));

    const rm = await post('/api/mcp/remove', { id: sid }, { origin: base });
    assert.equal(rm.data.ok, true, rm.text);
    assert.equal((rm.data.servers || []).length, 0);
    assert.equal((rm.data.tools || []).length, 0);
    const catAfter = await get('/api/tools/catalog');
    assert.equal(catAfter.data.tools.some((x) => x.id === toolId), false, 'mcp tools removed from ToolHost on server removal');
  });

  await t.test('mcp: invalid config gives clear preflight-style reasons', async () => {
    const noCmd = await post('/api/mcp/add', { name: 'Broken' }, { origin: base });
    assert.equal(noCmd.data.ok, false);
    assert.equal(noCmd.data.code, 'INVALID_ARGS');
    assert.match(noCmd.data.error, /command/);
    const badRefresh = await post('/api/mcp/refresh', { id: 'missing-server' }, { origin: base });
    assert.equal(badRefresh.data.ok, false);
    assert.equal(badRefresh.data.code, 'MCP_NOT_FOUND');
  });
});