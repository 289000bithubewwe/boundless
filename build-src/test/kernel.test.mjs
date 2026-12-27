import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const EXE = path.join(ROOT, 'boundlss-desktop', 'boundlss.exe');
const TASKKILL_EXE = (() => {
  const full = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  return fs.existsSync(full) ? full : 'taskkill';
})();
const PS_EXE = (() => {
  const full = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(full) ? full : 'powershell.exe';
})();
const isWin = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, label, tries = 120, interval = 50) {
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'boundlss-kernel-test-'));
  const portFile = path.join(tmp, 'port.txt');
  const child = spawn(EXE, ['--server-only', portFile], { stdio: 'ignore', windowsHide: true });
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
  return { child, port, base: `http://127.0.0.1:${port}` };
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

test('v1.1 platform tool kernel: ToolHost, PermissionBroker, JobCenter, EventBus SSE, audit', { skip: !isWin }, async (t) => {
  const { base } = await startServerOnly(t);
  const { get, post, raw: rawBase } = makeClient(base);
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'boundlss-v11-ws-'));
  const probePath = path.join(ws, 'probe.txt');
  fs.writeFileSync(probePath, 'hello v11 tool kernel-token\n', 'utf8');
  t.after(() => {
    try {
      fs.rmSync(ws, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  const execute = (body) => post('/api/tools/execute', body);
  const track = (body) => post('/api/tools/track', body);
  const jobDetail = async (id) => {
    const r = await get(`/api/jobs/get?id=${encodeURIComponent(id)}`);
    assert.equal(r.status, 200);
    return r.data;
  };

  await t.test('catalog, descriptor schema and local guard', async () => {
    const noMarker = await get('/api/tools/catalog', { marker: false });
    assert.equal(noMarker.status, 403, 'kernel API requires X-Boundlss-Local marker');
    const badOrigin = await post('/api/tools/execute', { tool: 'fs_read', args: { path: probePath }, mode: 'readOnly', workspaceRoot: ws }, { origin: 'http://evil.example' });
    assert.equal(badOrigin.status, 403, 'cross-origin POST is rejected');
    const goodOrigin = await post('/api/tools/execute', { tool: 'fs_read', args: { path: probePath }, mode: 'readOnly', workspaceRoot: ws }, { origin: base });
    assert.equal(goodOrigin.status, 200, 'same-origin POST is accepted');

    const cat = await get('/api/tools/catalog');
    assert.equal(cat.status, 200);
    const c = cat.data;
    assert.equal(c.ok, true);
    assert.equal(c.version, '1.2.0');
    assert.equal(c.toolHost, 'ToolHost');
    assert.deepEqual(c.pipeline, ['validate', 'policy', 'approval', 'execute', 'envelope', 'audit']);
    assert.equal(c.counts.native, 8);
    assert.equal(c.counts.total, c.tools.length);
    assert.deepEqual(
      c.tools.filter((x) => x.source === 'native').map((x) => x.id).sort(),
      ['browser', 'fs_delete', 'fs_edit', 'fs_list', 'fs_read', 'fs_search', 'fs_write', 'run_command'],
    );
    const requiredFields = ['id', 'source', 'inputSchema', 'outputSchema', 'sideEffect', 'timeout', 'cancellable', 'parallelSafe', 'requiredPermission', 'renderer'];
    for (const tool of c.tools) {
      for (const f of requiredFields) assert.ok(f in tool, `descriptor ${tool.id} has ${f}`);
      assert.ok(tool.inputSchema && typeof tool.inputSchema === 'object', `${tool.id} inputSchema object`);
      assert.ok(tool.outputSchema && typeof tool.outputSchema === 'object', `${tool.id} outputSchema object`);
      assert.ok(typeof tool.timeout === 'number' && tool.timeout > 0, `${tool.id} timeout number`);
      assert.equal(typeof tool.cancellable, 'boolean');
      assert.equal(typeof tool.parallelSafe, 'boolean');
      for (const s of ['id', 'source', 'sideEffect', 'requiredPermission', 'renderer']) assert.ok(typeof tool[s] === 'string' && tool[s].length > 0, `${tool.id}.${s}`);
    }
    const byId = Object.fromEntries(c.tools.map((x) => [x.id, x]));
    assert.equal(byId.fs_read.requiredPermission, 'read');
    assert.equal(byId.fs_read.sideEffect, 'read');
    assert.equal(byId.fs_read.parallelSafe, true);
    assert.equal(byId.fs_read.cancellable, false);
    assert.equal(byId.fs_write.requiredPermission, 'write');
    assert.equal(byId.run_command.requiredPermission, 'command');
    assert.equal(byId.run_command.sideEffect, 'execute');
    assert.equal(byId.run_command.cancellable, true);
    assert.equal(byId.run_command.parallelSafe, false);
    assert.equal(byId.run_command.renderer, 'terminal');
    assert.equal(byId.fs_search.cancellable, true);
    assert.equal(byId.browser.requiredPermission, 'browser');
    assert.equal(byId.browser.sideEffect, 'network');
    assert.equal(byId.browser.cancellable, true);
    assert.equal(byId.browser.parallelSafe, false);
    assert.equal(byId.browser.renderer, 'browser');
    assert.equal(byId.browser.title, '无头浏览器');
    assert.ok(byId.browser.inputSchema.required.includes('action'));
    assert.ok(Array.isArray(byId.browser.inputSchema.properties.action.enum));
    assert.ok(byId.browser.inputSchema.properties.action.enum.includes('open'));
    assert.ok(byId.browser.inputSchema.properties.action.enum.includes('screenshot'));
    assert.deepEqual(c.permissions.map((p) => p.mode), ['chat', 'readOnly', 'workspaceWrite', 'fullAccess', 'autoReview']);
    assert.ok(c.permissions.every((p) => typeof p.fsRead === 'boolean' && typeof p.command === 'boolean' && typeof p.external === 'boolean'));
    assert.deepEqual(c.sources, ['native', 'github', 'plugin', 'subagent', 'builtin', 'mcp']);
  });

  await t.test('five permission tiers × native/external tool matrix', async () => {
    const modes = ['chat', 'readOnly', 'workspaceWrite', 'fullAccess', 'autoReview'];
    const externalSources = ['github', 'subagent', 'plugin', 'builtin'];
    const rows = [];
    for (const mode of modes) {
      const canRead = mode !== 'chat';
      const canWrite = ['workspaceWrite', 'fullAccess', 'autoReview'].includes(mode);
      const canCommand = ['fullAccess', 'autoReview'].includes(mode);
      // autoReview 权限在 ToolHost 侧强制要求 reviewed=true（由自动审查器复核后传入）
      const reviewed = mode === 'autoReview';
      // native read
      let r = await execute({ tool: 'fs_read', args: { path: probePath }, mode, workspaceRoot: ws, sessionId: 'matrix', reviewed });
      assert.equal(r.status, 200);
      assert.equal(r.data.ok, canRead, `${mode} × fs_read`);
      assert.ok(r.data.jobId, `${mode} × fs_read creates a job`);
      if (canRead) {
        assert.equal(r.data.state, 'succeeded');
        assert.match(r.data.result.content, /hello v11 tool kernel/);
      } else {
        assert.equal(r.data.code, 'PERMISSION_DENIED');
        assert.match(r.data.error, /仅对话/);
      }
      rows.push([mode, 'fs_read', canRead]);
      // native write
      const outFile = path.join(ws, `matrix-${mode}.txt`);
      r = await execute({ tool: 'fs_write', args: { path: outFile, content: `data-${mode}`, overwrite: true }, mode, workspaceRoot: ws, sessionId: 'matrix', reviewed });
      assert.equal(r.data.ok, canWrite, `${mode} × fs_write`);
      if (canWrite) {
        assert.equal(fs.readFileSync(outFile, 'utf8'), `data-${mode}`);
        assert.equal(r.data.artifacts[0].kind, 'file');
        assert.equal(r.data.artifacts[0].path, outFile);
      } else {
        assert.equal(r.data.code, 'PERMISSION_DENIED');
        assert.equal(fs.existsSync(outFile), false, `${mode} write denied before touching disk`);
      }
      rows.push([mode, 'fs_write', canWrite]);
      // native command
      r = await execute({ tool: 'run_command', args: { command: 'Write-Output "v11-matrix"' }, mode, workspaceRoot: ws, sessionId: 'matrix', reviewed });
      assert.equal(r.data.ok, canCommand, `${mode} × run_command`);
      if (canCommand) {
        assert.equal(r.data.state, 'succeeded');
        assert.equal(r.data.result.exitCode, 0);
        assert.match(r.data.result.stdout, /v11-matrix/);
      } else {
        assert.equal(r.data.code, 'PERMISSION_DENIED');
      }
      rows.push([mode, 'run_command', canCommand]);
      // native fs_list (read class)
      r = await execute({ tool: 'fs_list', args: { path: ws }, mode, workspaceRoot: ws, sessionId: 'matrix', reviewed });
      assert.equal(r.data.ok, canRead, `${mode} × fs_list`);
      if (canRead) assert.ok(r.data.artifacts.some((a) => a.kind === 'folder'));
      else assert.equal(r.data.code, 'PERMISSION_DENIED');
      rows.push([mode, 'fs_list', canRead]);
      // native fs_search (read class)
      r = await execute({ tool: 'fs_search', args: { query: 'kernel-token', path: ws, max_results: 5 }, mode, workspaceRoot: ws, sessionId: 'matrix', reviewed });
      assert.equal(r.data.ok, canRead, `${mode} × fs_search`);
      if (canRead) assert.ok(r.data.artifacts.some((a) => a.kind === 'folder'));
      else assert.equal(r.data.code, 'PERMISSION_DENIED');
      rows.push([mode, 'fs_search', canRead]);
      // native fs_edit (write class)
      const editFile = path.join(ws, `matrix-edit-${mode}.txt`);
      fs.writeFileSync(editFile, 'alpha beta', 'utf8');
      r = await execute({ tool: 'fs_edit', args: { path: editFile, old_text: 'alpha', new_text: 'gamma' }, mode, workspaceRoot: ws, sessionId: 'matrix', reviewed });
      assert.equal(r.data.ok, canWrite, `${mode} × fs_edit`);
      if (canWrite) {
        assert.equal(fs.readFileSync(editFile, 'utf8'), 'gamma beta');
        assert.equal(r.data.artifacts[0].action, 'edited');
      } else {
        assert.equal(r.data.code, 'PERMISSION_DENIED');
        assert.equal(fs.readFileSync(editFile, 'utf8'), 'alpha beta', `${mode} edit denied before touching disk`);
      }
      rows.push([mode, 'fs_edit', canWrite]);
      // native fs_delete (write class)
      const delFile = path.join(ws, `matrix-delete-${mode}.txt`);
      fs.writeFileSync(delFile, 'to be deleted', 'utf8');
      r = await execute({ tool: 'fs_delete', args: { path: delFile }, mode, workspaceRoot: ws, sessionId: 'matrix', reviewed });
      assert.equal(r.data.ok, canWrite, `${mode} × fs_delete`);
      if (canWrite) {
        assert.equal(fs.existsSync(delFile), false);
        assert.equal(r.data.artifacts[0].kind, 'deleted');
      } else {
        assert.equal(r.data.code, 'PERMISSION_DENIED');
        assert.equal(fs.existsSync(delFile), true, `${mode} delete denied before touching disk`);
      }
      rows.push([mode, 'fs_delete', canWrite]);
      // external tools via /api/tools/track
      for (const source of externalSources) {
        const allowed = mode !== 'chat';
        const tool = `matrix_${source}_tool`;
        const b = await track({ phase: 'begin', tool, source, mode, sessionId: 'matrix', title: `${source} 矩阵`, args: { q: 'matrix' }, reviewed });
        assert.equal(b.status, 200);
        if (!allowed) {
          assert.equal(b.data.ok, false, `${mode} × ${source}`);
          assert.equal(b.data.code, 'PERMISSION_DENIED');
          assert.equal(b.data.state, 'failed');
        } else {
          assert.equal(b.data.ok, true, `${mode} × ${source}`);
          assert.equal(b.data.state, 'running');
          assert.ok(b.data.jobId);
          const f = await track({ phase: 'finish', jobId: b.data.jobId, ok: true, summary: `${source} 完成` });
          assert.equal(f.data.ok, true);
          assert.equal(f.data.state, 'succeeded');
        }
        rows.push([mode, source, allowed]);
      }
    }
    // Sanity: 5 modes × (7 original native tools + 4 external) = 55 cells, each asserted above.
    // The built-in browser tool is covered end-to-end in its own subtest below.
    assert.equal(rows.length, 55);
    const jobs = await get('/api/jobs/list?limit=100');
    assert.equal(jobs.data.ok, true);
    assert.ok(jobs.data.jobs.length >= 55);
    assert.ok(jobs.data.metrics.succeededCount > 0 && jobs.data.metrics.failedCount > 0);
    assert.equal(jobs.data.metrics.activeCount, 0, 'matrix leaves no active jobs');
  });

  await t.test('autoReview linkage: reviewed gate, fullAccess no-review, blocked review jobs and audit', async () => {
    // 1) autoReview without reviewed=true must NOT execute (ToolHost-side gate).
    const bypassFile = path.join(ws, 'review-bypass.txt');
    let r = await execute({ tool: 'fs_write', args: { path: bypassFile, content: 'nope', overwrite: true }, mode: 'autoReview', workspaceRoot: ws, sessionId: 'review-link' });
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, false);
    assert.equal(r.data.state, 'failed');
    assert.equal(r.data.code, 'AUTO_REVIEW_REQUIRED');
    assert.equal(r.data.approval.state, 'review_required');
    assert.equal(fs.existsSync(bypassFile), false, 'unreviewed autoReview call never touches disk');
    const bypassJobId = r.data.jobId;
    assert.ok(bypassJobId);
    let d = await jobDetail(bypassJobId);
    assert.equal(d.job.reviewed, false);
    assert.equal(d.job.approval.mode, 'auto');
    assert.equal(d.job.approval.state, 'review_required');
    assert.ok(d.job.logs.some((l) => /自动审查未通过/.test(l.message)));

    // 2) autoReview with reviewed=true executes; job + approval reflect reviewed.
    const okFile = path.join(ws, 'review-ok.txt');
    r = await execute({ tool: 'fs_write', args: { path: okFile, content: 'reviewed-ok', overwrite: true }, mode: 'autoReview', workspaceRoot: ws, sessionId: 'review-link', reviewed: true });
    assert.equal(r.data.ok, true, JSON.stringify(r.data));
    assert.equal(r.data.state, 'succeeded');
    assert.equal(r.data.approval.state, 'reviewed');
    assert.equal(fs.readFileSync(okFile, 'utf8'), 'reviewed-ok');
    const reviewedJobId = r.data.jobId;
    d = await jobDetail(reviewedJobId);
    assert.equal(d.job.reviewed, true);
    assert.equal(d.job.approval.state, 'reviewed');
    assert.match(d.job.approval.note, /自动审查/);

    // 3) external tool under autoReview also requires reviewed=true; then records reviewed state.
    r = await track({ phase: 'begin', tool: 'review_plugin_tool', source: 'plugin', mode: 'autoReview', sessionId: 'review-link', args: { x: 1 } });
    assert.equal(r.data.ok, false);
    assert.equal(r.data.state, 'failed');
    assert.equal(r.data.code, 'AUTO_REVIEW_REQUIRED');
    const extBypassId = r.data.jobId;
    assert.ok(extBypassId);
    d = await jobDetail(extBypassId);
    assert.equal(d.job.approval.state, 'review_required');

    r = await track({ phase: 'begin', tool: 'review_plugin_tool', source: 'plugin', mode: 'autoReview', sessionId: 'review-link', args: { x: 1 }, reviewed: true });
    assert.equal(r.data.ok, true, JSON.stringify(r.data));
    assert.equal(r.data.state, 'running');
    const extOkId = r.data.jobId;
    d = await jobDetail(extOkId);
    assert.equal(d.job.reviewed, true);
    assert.equal(d.job.approval.state, 'reviewed');
    let f = await track({ phase: 'finish', jobId: extOkId, ok: true, summary: '已复核执行' });
    assert.equal(f.data.state, 'succeeded');
    d = await jobDetail(extOkId);
    assert.equal(d.job.approval.state, 'reviewed', 'finish keeps reviewed approval state');

    // 4) fullAccess stays exempt from review ("无需审核").
    r = await execute({ tool: 'fs_read', args: { path: probePath }, mode: 'fullAccess', workspaceRoot: ws, sessionId: 'review-link' });
    assert.equal(r.data.ok, true);
    d = await jobDetail(r.data.jobId);
    assert.equal(d.job.approval.mode, 'auto');
    assert.equal(d.job.approval.state, 'auto');
    assert.equal(d.job.reviewed, false);
    assert.match(d.job.approval.note, /无需审核/);
    const fullJobId = r.data.jobId;

    // 5) phase=review records auto-review denials/failures as failed jobs (native + external), no side effects.
    const deniedFile = path.join(ws, 'review-denied.txt');
    let rec = await track({
      phase: 'review',
      tool: 'fs_write',
      source: 'native',
      mode: 'autoReview',
      sessionId: 'review-link',
      args: { path: deniedFile, content: 'x', overwrite: true },
      title: '写入 review-denied.txt',
      decision: 'denied',
      risk: 'high',
      reason: '写入重要文件且未获用户明确授权',
    });
    assert.equal(rec.data.ok, false);
    assert.equal(rec.data.recorded, true);
    assert.equal(rec.data.state, 'failed');
    assert.equal(rec.data.code, 'AUTO_REVIEW_DENIED');
    assert.equal(rec.data.approval.state, 'denied');
    const deniedId = rec.data.jobId;
    d = await jobDetail(deniedId);
    assert.equal(d.job.state, 'failed');
    assert.equal(d.job.code, 'AUTO_REVIEW_DENIED');
    assert.equal(d.job.approval.state, 'denied');
    assert.match(d.job.approval.note, /风险 high · 写入重要文件/);
    assert.ok(d.job.logs.some((l) => /自动审查拒绝/.test(l.message)));
    assert.equal(fs.existsSync(deniedFile), false, 'denied review never touches disk');

    rec = await track({
      phase: 'review',
      tool: 'review_plugin_tool',
      source: 'plugin',
      mode: 'autoReview',
      sessionId: 'review-link',
      args: { x: 2 },
      decision: 'failed',
      error: '审查模型超时',
    });
    assert.equal(rec.data.recorded, true);
    assert.equal(rec.data.code, 'AUTO_REVIEW_FAILED');
    assert.equal(rec.data.approval.state, 'review_failed');
    const failedReviewId = rec.data.jobId;
    d = await jobDetail(failedReviewId);
    assert.equal(d.job.state, 'failed');
    assert.equal(d.job.approval.state, 'review_failed');
    assert.match(d.job.error, /审查模型超时/);
    assert.ok(d.job.logs.some((l) => /自动审查失败/.test(l.message)));

    // 6) audit tail carries reviewed / approval / allowed=False for intercepted calls.
    const tail = await get('/api/audit/tail?limit=300');
    const rows = tail.data.entries.filter((e) => e.sessionId === 'review-link');
    const row = (id) => rows.find((e) => e.jobId === id);
    assert.ok(row(bypassJobId) && row(bypassJobId).allowed === false && row(bypassJobId).code === 'AUTO_REVIEW_REQUIRED' && row(bypassJobId).approval === 'review_required');
    assert.ok(row(reviewedJobId) && row(reviewedJobId).allowed === true && row(reviewedJobId).reviewed === true && row(reviewedJobId).approval === 'reviewed');
    assert.ok(row(extOkId) && row(extOkId).allowed === true && row(extOkId).reviewed === true && row(extOkId).approval === 'reviewed');
    assert.ok(row(fullJobId) && row(fullJobId).allowed === true && row(fullJobId).reviewed === false && row(fullJobId).approval === 'auto');
    assert.ok(row(deniedId) && row(deniedId).allowed === false && row(deniedId).code === 'AUTO_REVIEW_DENIED' && row(deniedId).approval === 'denied');
    assert.ok(row(failedReviewId) && row(failedReviewId).allowed === false && row(failedReviewId).code === 'AUTO_REVIEW_FAILED' && row(failedReviewId).approval === 'review_failed');
  });

  await t.test('pipeline: validation, policy rejection, approval gate and standard envelope', async () => {
    // invalid args → INVALID_ARGS, no execution
    let r = await execute({ tool: 'fs_read', args: {}, mode: 'readOnly', workspaceRoot: ws, sessionId: 'pipeline' });
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, false);
    assert.equal(r.data.state, 'failed');
    assert.equal(r.data.code, 'INVALID_ARGS');
    assert.match(r.data.error, /缺少必填参数 path/);
    let d = await jobDetail(r.data.jobId);
    assert.equal(d.ok, true);
    assert.equal(d.job.state, 'failed');
    assert.ok(d.job.logs.some((l) => /参数校验失败/.test(l.message)));

    // unknown tool
    r = await execute({ tool: 'fs_does_not_exist', args: {}, mode: 'fullAccess', workspaceRoot: ws });
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, false);
    assert.equal(r.data.code, 'UNKNOWN_TOOL');

    // unknown permission mode
    r = await execute({ tool: 'fs_read', args: { path: probePath }, mode: 'rootMode', workspaceRoot: ws, sessionId: 'pipeline' });
    assert.equal(r.data.ok, false);
    assert.equal(r.data.code, 'UNKNOWN_MODE');
    assert.match(r.data.error, /未知权限模式/);

    // workspace escape rejection
    const escaped = path.join(os.tmpdir(), `boundlss-escape-${Date.now()}.txt`);
    r = await execute({ tool: 'fs_write', args: { path: escaped, content: 'nope', overwrite: true }, mode: 'workspaceWrite', workspaceRoot: ws, sessionId: 'pipeline' });
    assert.equal(r.data.ok, false);
    assert.equal(r.data.code, 'WORKSPACE_SCOPE_DENIED');
    assert.equal(fs.existsSync(escaped), false);

    // approval required → waiting_approval → reject
    const rejectFile = path.join(ws, 'rejected.txt');
    r = await execute({ tool: 'fs_write', args: { path: rejectFile, content: 'should not exist' }, mode: 'workspaceWrite', workspaceRoot: ws, approvalMode: 'required', sessionId: 'pipeline' });
    assert.equal(r.status, 202);
    assert.equal(r.data.ok, true);
    assert.equal(r.data.state, 'waiting_approval');
    assert.equal(r.data.approval.mode, 'required');
    assert.equal(r.data.approval.state, 'pending');
    const rejectId = r.data.jobId;
    assert.ok(rejectId);
    assert.equal(fs.existsSync(rejectFile), false, 'write waits for approval before executing');
    let rej = await post('/api/jobs/approve', { jobId: rejectId, approved: false });
    assert.equal(rej.data.ok, true);
    assert.equal(rej.data.state, 'cancelled');
    assert.equal(rej.data.code, 'APPROVAL_DENIED');
    assert.equal(fs.existsSync(rejectFile), false);
    d = await jobDetail(rejectId);
    assert.equal(d.job.state, 'cancelled');
    assert.equal(d.job.approval.state, 'denied');

    // approval required → page "refresh" (fresh list/get) → approve → executes asynchronously
    const approveFile = path.join(ws, 'approved.txt');
    r = await execute({ tool: 'fs_write', args: { path: approveFile, content: 'approved-content' }, mode: 'workspaceWrite', workspaceRoot: ws, approvalMode: 'required', sessionId: 'pipeline' });
    assert.equal(r.status, 202);
    const approveId = r.data.jobId;
    // Simulate a page reload: independent list/get calls must recover the waiting task.
    const relist = await get('/api/jobs/list?limit=100');
    assert.ok(relist.data.jobs.some((j) => j.id === approveId && j.state === 'waiting_approval'), 'refresh recovers waiting task from list');
    const refor = await jobDetail(approveId);
    assert.equal(refor.job.state, 'waiting_approval');
    assert.equal(refor.job.approval.state, 'pending');
    const app = await post('/api/jobs/approve', { jobId: approveId, approved: true });
    assert.equal(app.data.ok, true);
    assert.equal(app.data.state, 'running');
    const done = await waitFor(async () => {
      const x = await jobDetail(approveId);
      return x.ok && ['succeeded', 'failed'].includes(x.job.state) ? x.job : null;
    }, 'approved job completion');
    assert.equal(done.state, 'succeeded');
    assert.equal(fs.readFileSync(approveFile, 'utf8'), 'approved-content');
    assert.equal(done.result.ok, true);
    assert.ok(done.artifacts.some((a) => a.kind === 'file' && a.path === approveFile));
    assert.ok(Array.isArray(done.logs) && done.logs.length >= 1);
    assert.ok(done.startedAt > 0 && done.endedAt >= done.startedAt);

    // Standard envelope fields on a synchronous /api/tools/execute response
    r = await execute({ tool: 'fs_write', args: { path: path.join(ws, 'envelope.txt'), content: 'env', overwrite: true }, mode: 'workspaceWrite', workspaceRoot: ws, sessionId: 'pipeline' });
    for (const key of ['ok', 'jobId', 'tool', 'source', 'state', 'code', 'error', 'durationMs', 'startedAt', 'endedAt', 'approval', 'artifacts', 'logs', 'result']) {
      assert.ok(key in r.data, `envelope has ${key}`);
    }
    assert.equal(r.data.source, 'native');
    assert.equal(r.data.tool, 'fs_write');
    assert.equal(r.data.state, 'succeeded');
    assert.equal(r.data.result.ok, true);
    assert.equal(typeof r.data.durationMs, 'number');
  });

  await t.test('external tool registration + tracked lifecycle (log/progress/artifact/finish)', async () => {
    const before = await get('/api/events/poll');
    const since = before.data.latestSeq;
    const reg = await post('/api/tools/register', {
      source: 'plugin',
      tools: [
        {
          id: 'demo_echo',
          title: '演示回显',
          description: '回显输入文本',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
          outputSchema: { type: 'object', properties: { value: { type: 'string' } } },
          sideEffect: 'external',
          timeout: 5000,
          cancellable: false,
          parallelSafe: true,
          requiredPermission: 'plugin',
          renderer: 'generic',
        },
      ],
    });
    assert.equal(reg.data.ok, true);
    assert.deepEqual(reg.data.registered, ['demo_echo']);
    const badReg = await post('/api/tools/register', { source: 'native', tools: [{ id: 'x_tool' }] });
    assert.equal(badReg.data.ok, false);
    const dupNative = await post('/api/tools/register', { source: 'plugin', tools: [{ id: 'fs_read', title: '假冒原生' }] });
    assert.equal(dupNative.data.ok, true);
    assert.ok(dupNative.data.skipped.includes('fs_read'), 'external tools cannot shadow native ids');

    const cat = await get('/api/tools/catalog');
    const desc = cat.data.tools.find((x) => x.id === 'demo_echo');
    assert.ok(desc, 'registered external tool appears in catalog');
    assert.equal(desc.source, 'plugin');
    assert.equal(desc.timeout, 5000);
    assert.equal(desc.cancellable, false);
    assert.equal(desc.parallelSafe, true);
    assert.equal(desc.requiredPermission, 'plugin');
    assert.equal(desc.renderer, 'generic');

    const begin = await track({ phase: 'begin', tool: 'demo_echo', source: 'plugin', mode: 'fullAccess', sessionId: 's-track', args: { text: 'hi' }, title: '演示回显' });
    assert.equal(begin.data.ok, true);
    const jobId = begin.data.jobId;
    let r = await track({ phase: 'log', jobId, message: '步骤一', level: 'info' });
    assert.equal(r.data.ok, true);
    r = await track({ phase: 'progress', jobId, progress: 45, note: '处理中' });
    assert.equal(r.data.ok, true);
    let mid = await jobDetail(jobId);
    assert.equal(mid.job.progress, 45, 'progress is stored as percent 0-100');
    r = await track({ phase: 'artifact', jobId, artifact: { kind: 'text', label: '回显结果', text: 'echo:hi' } });
    assert.equal(r.data.ok, true);
    r = await track({ phase: 'finish', jobId, ok: true, summary: '回显完成', result: { ok: true, value: 'hi' } });
    assert.equal(r.data.ok, true);
    assert.equal(r.data.state, 'succeeded');
    const d = await jobDetail(jobId);
    assert.equal(d.job.state, 'succeeded');
    assert.equal(d.job.source, 'plugin');
    assert.equal(d.job.summary, '回显完成');
    assert.equal(d.job.resultSummary, '回显完成');
    assert.equal(d.job.progress, 100, 'succeeded job snaps progress to 100%');
    assert.ok(d.job.logs.some((l) => l.message === '步骤一'));
    assert.ok(d.job.artifacts.some((a) => a.kind === 'text' && a.label === '回显结果' && a.text === 'echo:hi'));
    assert.equal(d.job.hasResult, true);
    assert.equal(d.job.result.value, 'hi');

    // idempotent finish after terminal state keeps succeeded
    r = await track({ phase: 'finish', jobId, ok: false, error: 'late' });
    assert.equal(r.data.ok, true);
    assert.equal(r.data.state, 'succeeded');

    // tools.updated event emitted for registration / begin
    const ev = await get(`/api/events/poll?since=${since}`);
    assert.ok(ev.data.events.some((e) => e.type === 'tools.updated'), 'tools.updated event emitted');
    assert.ok(ev.data.events.some((e) => e.type === 'job.created' && e.jobId === jobId));
    assert.ok(ev.data.events.some((e) => e.type === 'job.finished' && e.jobId === jobId));
  });

  await t.test('JobCenter: cancel within 1s, process tree killed, refresh recovery and events', async () => {
    const before = await get('/api/jobs/list?limit=100');
    const seqBefore = before.data.latestSeq;
    const marker = 'boundlss-v11-cancel-marker';
    const command = `$m='${marker}'; Start-Sleep -Seconds 20; Write-Output $m`;
    const longReq = post('/api/tools/execute', { tool: 'run_command', args: { command, timeout_ms: 60000 }, mode: 'fullAccess', workspaceRoot: ws, sessionId: 'cancel-test' });
    let jobId = '';
    await waitFor(async () => {
      const list = await get('/api/jobs/list?limit=100');
      const job = list.data.jobs.find((j) => j.tool === 'run_command' && j.sessionId === 'cancel-test' && j.state === 'running');
      if (job) jobId = job.id;
      return !!job;
    }, 'long command enters running state');

    // Simulated page refresh while running: list + detail still expose the live task.
    const refreshList = await get('/api/jobs/list?limit=100');
    assert.ok(refreshList.data.jobs.some((j) => j.id === jobId && j.state === 'running'), 'running task recovered after refresh');
    const live = await jobDetail(jobId);
    assert.equal(live.job.state, 'running');
    assert.ok(Array.isArray(live.job.logs) && live.job.logs.length >= 1);

    const t0 = Date.now();
    const cancelled = await post('/api/jobs/cancel', { jobId });
    const cancelApiMs = Date.now() - t0;
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.data.ok, true);
    assert.equal(cancelled.data.state, 'cancelled');
    assert.ok(cancelApiMs < 500, `cancel API responds quickly (took ${cancelApiMs} ms; flag set for executor)`);
    const longRes = await longReq;
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1000, `cancel reached executor within 1s (took ${elapsed} ms)`);
    assert.equal(longRes.status, 200);
    assert.equal(longRes.data.ok, false);
    assert.equal(longRes.data.state, 'cancelled');
    assert.equal(longRes.data.code, 'CANCELLED');
    const after = await jobDetail(jobId);
    assert.equal(after.job.state, 'cancelled');
    assert.equal(after.job.cancelRequested, true);

    // Verify the spawned PowerShell process tree is really gone.
    await sleep(450);
    const q = spawnSync(
      PS_EXE,
      [
        '-NoProfile',
        '-Command',
        "$m='boundlss-v11-cancel-'+'marker'; @(Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($m) }).Count",
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 10000 },
    );
    assert.equal(String(q.stdout || '').trim(), '0', 'cancelled command process tree is terminated');

    // Events: created → updated/running → cancel_requested → finished(cancelled)
    const ev = await get(`/api/events/poll?since=${seqBefore}&limit=600`);
    assert.equal(ev.data.ok, true);
    const mine = ev.data.events.filter((e) => e.jobId === jobId);
    const types = mine.map((e) => e.type);
    assert.ok(types.includes('job.created'), `events include job.created: ${types.join(',')}`);
    assert.ok(types.includes('job.updated'), `events include job.updated: ${types.join(',')}`);
    assert.ok(types.includes('job.cancel_requested'), `events include job.cancel_requested: ${types.join(',')}`);
    assert.ok(types.includes('job.finished'), `events include job.finished: ${types.join(',')}`);
    const seqs = ev.data.events.map((e) => e.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'event seq is monotonic');
    const finished = mine.filter((e) => e.type === 'job.finished').pop();
    assert.equal(finished.job.state, 'cancelled');

    // clear finished jobs
    const cleared = await post('/api/jobs/clear', {});
    assert.equal(cleared.data.ok, true);
    assert.ok(cleared.data.removed > 0);
    const empty = await get('/api/jobs/list?limit=100');
    assert.equal(empty.data.jobs.length, 0);
    assert.equal(empty.data.metrics.totalCount, 0);
  });

  await t.test('SSE /api/events streams live job events', async () => {
    const baseline = await get('/api/events/poll');
    const since = baseline.data.latestSeq;
    const ac = new AbortController();
    const sseRes = await fetch(`${base}/api/events?since=${since}`, {
      headers: { 'X-Boundlss-Local': '1' },
      signal: ac.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type'), /text\/event-stream/);
    assert.match(sseRes.headers.get('cache-control'), /no-cache/);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const reading = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          if (buffer.includes('job.finished') && buffer.includes('job.created')) break;
        }
      } catch {
        /* aborted */
      }
    })();
    // Trigger a job after the stream is open.
    const r = await execute({ tool: 'fs_list', args: { path: ws }, mode: 'readOnly', workspaceRoot: ws, sessionId: 'sse-test' });
    assert.equal(r.data.ok, true);
    await Promise.race([reading, sleep(5000)]);
    try {
      ac.abort();
    } catch {
      /* ignore */
    }
    const dataLines = buffer
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => JSON.parse(l.slice(6)));
    assert.ok(dataLines.length >= 2, `expect >=2 SSE events, got ${dataLines.length}`);
    assert.ok(dataLines.some((e) => e.type === 'job.created' && e.jobId === r.data.jobId), 'SSE job.created for executed job');
    assert.ok(dataLines.some((e) => e.type === 'job.finished' && e.jobId === r.data.jobId), 'SSE job.finished for executed job');
    assert.ok(dataLines.every((e) => typeof e.seq === 'number' && typeof e.type === 'string' && typeof e.at === 'string' && typeof e.atMs === 'number'));
    const ids = [...buffer.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    assert.ok(ids.length >= 2 && ids.every((n, i) => i === 0 || n > ids[i - 1]), 'SSE ids strictly increase');

    // Reconnect behaviour: EventSource reuses ?since=0, but Last-Event-ID must take precedence
    // so the ring buffer is not replayed on every reconnect.
    const maxSeq = Math.max(...dataLines.map((e) => e.seq));
    const ac2 = new AbortController();
    const sse2 = await fetch(`${base}/api/events?since=0`, { headers: { 'Last-Event-ID': String(maxSeq) }, signal: ac2.signal });
    assert.equal(sse2.status, 200);
    const rd2 = sse2.body.getReader();
    let buf2 = '';
    const read2 = (async () => {
      try {
        for (;;) {
          const { value, done } = await rd2.read();
          if (done) break;
          buf2 += decoder.decode(value, { stream: true });
        }
      } catch {
        /* aborted */
      }
    })();
    await sleep(300);
    try {
      ac2.abort();
    } catch {
      /* ignore */
    }
    await Promise.race([read2, sleep(200)]);
    assert.ok(buf2.includes(': connected'), 'reconnected SSE stream is established');
    assert.equal(buf2.includes('data: '), false, 'Last-Event-ID suppresses replay of old events even with since=0 in URL');
  });

  await t.test('audit JSONL tail/export and artifact open guard', async () => {
    const tail = await get('/api/audit/tail?limit=500');
    assert.equal(tail.data.ok, true);
    assert.ok(tail.data.entries.length > 10);
    assert.ok(tail.data.total >= tail.data.entries.length);
    const exported = await get('/api/audit/export');
    assert.equal(exported.status, 200);
    assert.match(exported.res.headers.get('content-type'), /ndjson/);
    assert.match(exported.res.headers.get('content-disposition') || '', /attachment; filename="boundlss-tool-audit\.jsonl"/);
    const lines = exported.text.split('\n').filter((l) => l.trim());
    assert.equal(lines.length, tail.data.total, 'exported JSONL has one line per audit record');
    const rows = lines.map((l) => JSON.parse(l));
    const required = ['at', 'atMs', 'jobId', 'tool', 'source', 'title', 'mode', 'sessionId', 'argsSummary', 'summary', 'approval', 'allowed', 'ok', 'state', 'code', 'error', 'resultSummary', 'durationMs', 'startedAt', 'endedAt', 'reviewed'];
    for (const key of required) assert.ok(key in rows[0], `audit JSONL has field ${key}`);
    assert.ok(rows.some((r) => r.tool === 'fs_read' && r.mode === 'chat' && r.allowed === false && r.code === 'PERMISSION_DENIED'), 'denied call recorded with allowed=false');
    assert.ok(rows.some((r) => r.tool === 'fs_read' && r.mode === 'readOnly' && r.allowed === true && r.ok === true && r.state === 'succeeded'), 'allowed call recorded');
    assert.ok(rows.some((r) => r.tool === 'fs_write' && r.code === 'APPROVAL_DENIED' && r.ok === false), 'approval rejection audited');
    assert.ok(rows.some((r) => r.tool === 'demo_echo' && r.source === 'plugin' && r.state === 'succeeded'), 'external tool finish audited');
    assert.ok(rows.some((r) => r.tool === 'run_command' && r.code === 'CANCELLED' && r.state === 'cancelled'), 'cancelled command audited');
    assert.ok(rows.some((r) => r.code === 'INVALID_ARGS' && r.allowed === false), 'validation failure audited');

    const noMarker = await get('/api/audit/export', { marker: false });
    assert.equal(noMarker.status, 403);

    // Artifact open must only accept paths recorded in that job's artifacts.
    const rejected = await post('/api/tools/artifact/open', { jobId: rows.find((r) => r.tool === 'fs_read' && r.ok)?.jobId || 'missing', path: 'C:\\Windows\\win.ini' });
    assert.equal(rejected.data.ok, false);
    assert.ok(['ARTIFACT_NOT_FOUND', 'JOB_NOT_FOUND'].includes(rejected.data.code));
  });

  await t.test('legacy /api/fs/* and /api/exec stay wire-compatible through ToolHost + audit', async () => {
    const legacyFile = path.join(ws, 'legacy.txt');
    let r = await post('/api/fs/write', { path: legacyFile, content: 'legacy-v11', mode: 'workspaceWrite', workspaceRoot: ws });
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, true);
    assert.equal(r.data.path, legacyFile);
    assert.equal(r.data.existed, false);
    assert.equal(fs.readFileSync(legacyFile, 'utf8'), 'legacy-v11');
    r = await post('/api/fs/read', { path: legacyFile, mode: 'readOnly', workspaceRoot: ws });
    assert.equal(r.data.ok, true);
    assert.match(r.data.content, /legacy-v11/);
    r = await post('/api/fs/write', { path: 'C:\\Windows\\boundlss-legacy-nope.txt', content: 'x', mode: 'workspaceWrite', workspaceRoot: ws });
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, false);
    assert.match(r.data.error, /工作区/);
    r = await post('/api/exec', { command: 'Write-Output "legacy-exec"', mode: 'fullAccess', workspaceRoot: ws });
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, true);
    assert.match(r.data.stdout, /legacy-exec/);
    assert.equal(r.data.cancelled, false);

    const tail = await get('/api/audit/tail?limit=500');
    const legacy = tail.data.entries.filter((e) => e.sessionId === 'legacy');
    assert.ok(legacy.some((e) => e.tool === 'fs_write' && e.ok === true), 'legacy fs_write audited');
    assert.ok(legacy.some((e) => e.tool === 'run_command' && e.ok === true), 'legacy /api/exec audited');
    assert.ok(legacy.some((e) => e.tool === 'fs_write' && e.ok === false), 'legacy denied write audited');
  });

  await t.test('native headless browser plugin: snapshot, refs, permissions, screenshot, new tab, audit', async () => {
    const page1 = path.join(ws, 'browser-page-1.html');
    const page2 = path.join(ws, 'browser-page-2.html');
    fs.writeFileSync(
      page1,
      `<!doctype html><html><head><meta charset="utf-8"><title>Boundlss Browser Test</title></head><body>
      <h1>Hello Browser</h1><p id="status">idle</p>
      <button id="btn" onclick="const s=document.getElementById('status'); s.textContent='Clicked '+(++window.n);">Click Me</button>
      <input id="name" aria-label="Name" placeholder="your name">
      <button id="sub" onclick="document.getElementById('status').textContent='Submitted: '+document.getElementById('name').value">Submit</button>
      <select id="color" aria-label="Color"><option value="red">Red</option><option value="blue">Blue</option></select>
      <button id="show" onclick="document.getElementById('status').textContent='Color: '+document.getElementById('color').value">Show Color</button>
      <a href="${path.basename(page2)}" target="_blank">Open Page 2</a>
      <script>window.n=0;</script></body></html>`,
      'utf8',
    );
    fs.writeFileSync(page2, '<!doctype html><html><head><meta charset="utf-8"><title>Page Two</title></head><body><h1>Second Page Content</h1><button>Second Button</button></body></html>', 'utf8');
    const url1 = pathToFileURL(page1).href;
    const bro = (args, mode, extra = {}) => execute({ tool: 'browser', args, mode, workspaceRoot: ws, sessionId: 'browser-test', ...extra });

    // chat tier: browser completely blocked
    let r = await bro({ action: 'open', url: url1 }, 'chat');
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, false);
    assert.equal(r.data.code, 'PERMISSION_DENIED');
    assert.match(r.data.error, /仅对话/);

    // readOnly: open returns a compact snapshot with interactive refs
    r = await bro({ action: 'open', url: url1 }, 'readOnly');
    assert.equal(r.data.ok, true, JSON.stringify(r.data));
    assert.equal(r.data.state, 'succeeded');
    assert.equal(r.data.result.action, 'open');
    assert.equal(r.data.result.title, 'Boundlss Browser Test');
    assert.match(r.data.result.text, /Hello Browser/);
    const refOf = (name) => r.data.result.interactive.find((x) => x.name === name)?.ref;
    const btnRef = refOf('Click Me');
    const nameRef = r.data.result.interactive.find((x) => x.tag === 'input' && x.name === 'Name')?.ref;
    const subRef = refOf('Submit');
    const colorRef = refOf('Color');
    const showRef = refOf('Show Color');
    const linkRef = refOf('Open Page 2');
    for (const [k, v] of [['btn', btnRef], ['input', nameRef], ['submit', subRef], ['color', colorRef], ['show', showRef], ['link', linkRef]]) {
      assert.ok(v, `snapshot exposes ${k} ref`);
    }
    assert.ok(r.data.jobId);
    const openJob = await jobDetail(r.data.jobId);
    assert.equal(openJob.job.tool, 'browser');
    assert.equal(openJob.job.source, 'native');
    assert.ok(openJob.job.logs.some((l) => /浏览器动作 open/.test(l.message)), 'browser action logged in JobCenter');

    // readOnly: page mutation actions denied before reaching browser
    r = await bro({ action: 'click', ref: btnRef }, 'readOnly');
    assert.equal(r.data.ok, false);
    assert.equal(r.data.code, 'PERMISSION_DENIED');
    assert.match(r.data.error, /只读操作/);

    // workspaceWrite: click, type, select and eval all work through element refs
    r = await bro({ action: 'click', ref: btnRef }, 'workspaceWrite');
    assert.equal(r.data.ok, true, JSON.stringify(r.data));
    assert.match(r.data.result.text, /Clicked 1/);
    r = await bro({ action: 'type', ref: nameRef, text: '小明' }, 'workspaceWrite');
    assert.equal(r.data.ok, true, JSON.stringify(r.data));
    assert.match(r.data.result.summary, /已填写/);
    r = await bro({ action: 'click', ref: subRef }, 'workspaceWrite');
    assert.equal(r.data.ok, true);
    assert.match(r.data.result.text, /Submitted: 小明/);
    r = await bro({ action: 'select', ref: colorRef, value: 'Blue' }, 'workspaceWrite');
    assert.equal(r.data.ok, true, JSON.stringify(r.data));
    assert.equal(r.data.result.target.value, 'blue');
    r = await bro({ action: 'click', ref: showRef }, 'workspaceWrite');
    assert.match(r.data.result.text, /Color: blue/);
    r = await bro({ action: 'eval', expression: 'document.title + " | " + document.getElementById("status").textContent' }, 'workspaceWrite');
    assert.equal(r.data.ok, true, JSON.stringify(r.data));
    assert.match(r.data.result.text, /Boundlss Browser Test \| Color: blue/);

    // readOnly screenshot: returns a real PNG file and an image artifact in the job
    r = await bro({ action: 'screenshot' }, 'readOnly');
    assert.equal(r.data.ok, true, JSON.stringify(r.data));
    assert.ok(fs.existsSync(r.data.result.path), 'screenshot file exists');
    const png = fs.readFileSync(r.data.result.path);
    assert.equal(png.slice(0, 8).toString('hex'), '89504e470d0a1a0a', 'screenshot is a PNG');
    assert.ok(r.data.artifacts.some((a) => a.kind === 'image' && a.path === r.data.result.path), 'screenshot artifact recorded');
    const shotJob = await jobDetail(r.data.jobId);
    assert.ok(shotJob.job.artifacts.some((a) => a.kind === 'image'), 'artifact visible in JobCenter');

    // target=_blank link switches the session to the new tab
    r = await bro({ action: 'click', ref: linkRef }, 'workspaceWrite');
    assert.equal(r.data.ok, true, JSON.stringify(r.data));
    assert.equal(r.data.result.newTab, true, 'new tab attached');
    assert.equal(r.data.result.title, 'Page Two');
    assert.match(r.data.result.text, /Second Page Content/);
    r = await bro({ action: 'wait', selector: 'h1', ms: 1500 }, 'readOnly');
    assert.equal(r.data.ok, true);
    assert.equal(r.data.result.matched, true);

    // autoReview: gate enforced, reviewed=true executes through the same ToolHost pipeline
    r = await bro({ action: 'open', url: url1 }, 'autoReview');
    assert.equal(r.data.ok, false);
    assert.equal(r.data.code, 'AUTO_REVIEW_REQUIRED');
    r = await bro({ action: 'open', url: url1 }, 'autoReview', { reviewed: true });
    assert.equal(r.data.ok, true, JSON.stringify(r.data));
    assert.equal(r.data.approval.state, 'reviewed');
    assert.equal(r.data.result.title, 'Boundlss Browser Test');

    // close releases the background browser
    r = await bro({ action: 'close' }, 'readOnly');
    assert.equal(r.data.ok, true);
    assert.equal(r.data.result.closed, true);
  });
});