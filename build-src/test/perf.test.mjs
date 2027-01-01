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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'boundlss-perf-test-'));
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
  return { child, port, base: `http://127.0.0.1:${port}` };
}

async function request(base, p, { method = 'GET', body, marker = true } = {}) {
  const headers = {};
  if (marker) headers['X-Boundlss-Local'] = '1';
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${p}`, {
    method,
    headers,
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

test('perf report exposes startup trace, 64B mailbox and prewarmed hot core', async (t) => {
  const { base } = await startServerOnly(t);
  const health = await request(base, '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.capabilities.hotCore, true);
  assert.equal(health.data.capabilities.microMailbox, true);
  assert.equal(health.data.capabilities.startupTrace, true);
  assert.equal(health.data.endpoints.perf, '/api/perf/report');
  assert.equal(health.data.perf.hotCoreReady, true);
  assert.ok(health.data.perf.hotCoreHandlers >= 4);
  assert.equal(health.data.perf.slotBytes, 64);
  assert.equal(health.data.perf.ringCapacity, 64);

  const report = await request(base, '/api/perf/report');
  assert.equal(report.status, 200);
  assert.equal(report.data.ok, true);
  assert.equal(report.data.version, '1.5.0');
  assert.equal(report.data.design.slotBytes, 64);
  assert.equal(report.data.design.payloadBytes, 40);
  assert.equal(report.data.design.mailboxName, 'Local\\boundlss.mailbox.v1');
  assert.equal(report.data.hotCore.slotBytes, 64);
  assert.match(report.data.design.coldStartNote, /冷启动/);
  assert.ok(Array.isArray(report.data.startup.stages));
  const names = report.data.startup.stages.map((s) => s.name);
  assert.ok(names.includes('server:bound'), `expected server:bound in ${names.join(',')}`);
  assert.ok(names.includes('server_ready') || names.includes('server:bound'));
  // Server-only mode must not create the desktop wake mapping.
  assert.equal(report.data.hotCore.sharedMailboxReady, false);

  const openapi = await request(base, '/api/openapi.json');
  assert.equal(openapi.status, 200);
  const perfPath = openapi.data.paths['/api/perf/report'];
  assert.ok(perfPath, 'openapi documents /api/perf/report');
  const benchPath = openapi.data.paths['/api/perf/bench'];
  assert.ok(benchPath, 'openapi documents /api/perf/bench');
});

test('perf benchmark runs hot dispatch and mailbox ping-pong and reports percentiles', async (t) => {
  const { base } = await startServerOnly(t);
  const res = await request(base, '/api/perf/bench', { method: 'POST', body: { iterations: 5000, warmup: 500 } });
  assert.equal(res.status, 200);
  const d = res.data;
  assert.equal(d.ok, true);
  assert.equal(d.iterations, 5000);
  assert.ok(d.tscHz > 1e8, 'calibrated TSC frequency');
  assert.ok(d.timerOverheadNs > 0);
  assert.equal(d.includesTimerOverhead, true);
  for (const key of ['hotDispatch', 'mailboxRoundtrip']) {
    const s = d[key];
    assert.ok(s && !s.error, `${key} benchmark returns samples: ${JSON.stringify(s)}`);
    assert.equal(s.samples, 5000);
    assert.ok(s.p50Ns > 0 && s.p99Ns >= s.p50Ns && s.maxNs >= s.p99Ns, `${key} percentiles ordered`);
    assert.ok(s.p50Us > 0 && s.p50Us < 5000, `${key} p50 is not stalled (${s.p50Us} us)`);
  }
  assert.equal(typeof d.hotDispatchWithinTarget, 'boolean');
  assert.equal(typeof d.mailboxWithinTarget, 'boolean');

  const report = await request(base, '/api/perf/report');
  assert.equal(report.status, 200);
  assert.equal(report.data.lastBenchmark.ok, true);
  assert.equal(report.data.lastBenchmark.iterations, 5000);
  assert.equal(report.data.lastBenchmark.hotDispatch.samples, 5000);
});

test('perf endpoints still require the local marker header', async (t) => {
  const { base } = await startServerOnly(t);
  const report = await request(base, '/api/perf/report', { marker: false });
  assert.equal(report.status, 403);
  const bench = await request(base, '/api/perf/bench', { method: 'POST', body: {}, marker: false });
  assert.equal(bench.status, 403);
});
