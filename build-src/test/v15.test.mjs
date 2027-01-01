import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { state, createSession } from '../src/state.js';
import {
  setKnowledgeField,
  knowledgeDraft,
  autoBindPlanFromTurn,
  handleKnowledgeAction,
  prepareMemoryForTurn,
  pendingPlanFeedback,
} from '../src/knowledge.js';
import { buildSystemPrompt, runtimeModeInstruction } from '../src/agent.js';
import { renderApp, renderModal } from '../src/ui.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const EXE = path.join(ROOT, 'boundlss-desktop', 'boundlss.exe');
const TASKKILL_EXE = (() => {
  const full = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  return fs.existsSync(full) ? full : 'taskkill';
})();
const isWin = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, label, tries = 200, interval = 50) {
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

function buildFakeWhisper(tmp) {
  if (!isWin) return null;
  const cscCandidates = [
    path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  const csc = cscCandidates.find((p) => fs.existsSync(p));
  if (!csc) return null;
  const cs = path.join(tmp, 'FakeWhisper.cs');
  const exe = path.join(tmp, 'fake-whisper.exe');
  fs.writeFileSync(
    cs,
    [
      'using System;',
      'using System.IO;',
      'class P {',
      '  static int Main(string[] a) {',
      '    string of = ""; string lang = "auto"; string model = "";',
      '    for (int i = 0; i < a.Length - 1; i++) {',
      '      if (a[i] == "-of") of = a[i + 1];',
      '      if (a[i] == "-l") lang = a[i + 1];',
      '      if (a[i] == "-m") model = a[i + 1];',
      '    }',
      '    if (of == "" || model == "") return 2;',
      '    File.WriteAllText(of + ".txt", "fake whisper transcript lang=" + lang + " hello-from-local-audio");',
      '    return 0;',
      '  }',
      '}',
    ].join('\n'),
    'utf8',
  );
  const r = spawnSync(csc, ['/nologo', '/out:' + exe, cs], { encoding: 'utf8', windowsHide: true });
  return r.status === 0 && fs.existsSync(exe) ? exe : null;
}

async function startServerOnly(t, extraEnv = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'boundlss-v15-test-'));
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const portFile = path.join(tmp, 'port.txt');
  const child = spawn(EXE, ['--server-only', portFile], {
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, BOUNDLSS_DATA_DIR: dataDir, BOUNDLSS_CHECKPOINT_DIR: path.join(dataDir, 'checkpoints'), ...extraEnv },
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
  async function raw(p, { method = 'GET', body, marker = true, headers = {} } = {}) {
    const h = { ...headers };
    if (marker) h['X-Boundlss-Local'] = '1';
    if (body !== undefined) h['Content-Type'] = 'application/json';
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
  return {
    get: (p, o = {}) => raw(p, { ...o, method: 'GET' }),
    post: (p, body, o = {}) => raw(p, { ...o, method: 'POST', body: body ?? {} }),
  };
}

const toolData = (r) => (r?.data && typeof r.data.result === 'object' && r.data.result ? r.data.result : r?.data) || {};
const toolFailed = (r) => r?.data?.ok === false || toolData(r)?.ok === false || r?.data?.state === 'failed' || r?.data?.state === 'denied';
const toolCode = (r) => toolData(r)?.code || r?.data?.code || '';

test('v1.5 batches 3-5: DSH compat RPC, knowledge/plan/cron/eval APIs, local capabilities and frontend wiring', { skip: !isWin }, async (t) => {
  const fakeWhisper = buildFakeWhisper(os.tmpdir());
  const { base, tmp, dataDir } = await startServerOnly(t, {
    BOUNDLSS_WHISPER_BIN: fakeWhisper || path.join(os.tmpdir(), 'boundlss-v15-missing-whisper.exe'),
  });
  const { get, post } = makeClient(base);
  const ws = fs.mkdtempSync(path.join(tmp, 'ws-'));
  const execute = (body, mode = 'fullAccess') => post('/api/tools/execute', { workspaceRoot: ws, sessionId: 'v15-test', mode, ...body });

  await t.test('batch 3: DSH 0.4 compat RPC envelope, methods and error code', async () => {
    const h = await get('/api/health', { marker: false });
    assert.equal(h.data.version, '1.5.0');
    const list = await post('/api/plugins/dsh/rpc', { method: 'pluginManager.listBundles', params: [] });
    assert.equal(list.data.ok, true, JSON.stringify(list.data).slice(0, 400));
    assert.ok(Array.isArray(list.data.value.bundles));
    assert.ok(list.data.value.runtimeVersion);
    const ex = await post('/api/plugins/dsh/rpc', { method: 'pluginManager.listVersionExemptions', params: [] });
    assert.equal(ex.data.ok, true, JSON.stringify(ex.data).slice(0, 300));
    const versions = await post('/api/plugins/dsh/rpc', { method: 'pluginManager.listVersions', params: { name: 'not-installed-plugin' } });
    assert.equal(versions.data.ok, true, JSON.stringify(versions.data).slice(0, 300));
    const unknown = await post('/api/plugins/dsh/rpc', { method: 'pluginManager.nope', params: [] });
    assert.equal(unknown.data.ok, false);
    assert.equal(unknown.data.error.code, 'METHOD_NOT_FOUND');
    // Legacy alias route stays available (POST, same local-marker guard as all /api/plugins/*).
    const legacy = await post('/api/plugins/dsh/list', {});
    assert.equal(legacy.data.ok, true);
    assert.ok(Array.isArray(legacy.data.value.bundles));
  });

  await t.test('batch 4/5: memory freeze snapshot, session sync search, snapshot change note', async () => {
    const w1 = await post('/api/memory/write', { level: 'memory', title: '偏好一', content: '回答先给结论-冻结快照' });
    assert.equal(w1.data.ok, true, JSON.stringify(w1.data));
    const sid = 'v15-session-freeze';
    const s1 = await post('/api/memory/snapshot', { sessionId: sid, workspaceId: 'ws-1' });
    assert.equal(s1.data.ok, true);
    assert.equal(s1.data.created, true);
    assert.match(s1.data.text, /回答先给结论-冻结快照/);
    const w2 = await post('/api/memory/write', { level: 'memory', title: '偏好二', content: '会话开始后新增的第二条记忆' });
    assert.equal(w2.data.ok, true);
    const s2 = await post('/api/memory/snapshot', { sessionId: sid, workspaceId: 'ws-1' });
    assert.equal(s2.data.created, false);
    assert.equal(s2.data.text, s1.data.text, 'frozen snapshot text must not change mid-session');
    assert.match(s2.data.text, /回答先给结论-冻结快照/);
    assert.doesNotMatch(s2.data.text, /会话开始后新增的第二条记忆/);
    assert.match(s2.data.changedText, /新增/);
    assert.match(s2.data.changedText, /会话开始后新增的第二条记忆/);
    const refreshed = await post('/api/memory/snapshot', { sessionId: sid, workspaceId: 'ws-1', refresh: true });
    assert.equal(refreshed.data.created, true);
    assert.match(refreshed.data.text, /会话开始后新增的第二条记忆/);
    const userDenied = await post('/api/memory/write', { level: 'user', title: '全局', content: '没有明确请求的全局记忆', explicitUserRequest: false });
    assert.equal(userDenied.data.ok, false);
    assert.equal(userDenied.data.code, 'USER_SCOPE_REQUIRES_EXPLICIT');
    // Session sync + zero-LLM local search (Chinese bigram-friendly query)
    const sync = await post('/api/memory/sessions/sync', {
      sessions: [
        { id: 'hist-1', title: '历史排查', workspaceId: 'ws-1', updatedAt: Date.now(), messages: [{ role: 'user', content: '帮我排查量子纠缠演示脚本的渲染问题' }, { role: 'assistant', content: '先定位渲染入口' }] },
      ],
    });
    assert.equal(sync.data.ok, true, JSON.stringify(sync.data));
    const search = await post('/api/memory/session_search', { query: '量子纠缠', limit: 10 });
    assert.equal(search.data.ok, true, JSON.stringify(search.data));
    assert.ok(search.data.results.length >= 1);
    assert.match(JSON.stringify(search.data.results[0]), /量子纠缠/);
  });

  await t.test('batch 4/5: skill health, archive to recoverable ledger and restore', async () => {
    const skillDir = path.join(dataDir, 'skills', 'v15-demo');
    fs.mkdirSync(path.join(skillDir, 'references'), { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: v15-demo\ndescription: v15 archive test\n---\n# Demo\n参见 references/missing-guide.md 与 references/ok.md\n',
      'utf8',
    );
    fs.writeFileSync(path.join(skillDir, 'references', 'ok.md'), 'ok\n', 'utf8');
    const check = await post('/api/memory/skills/check', {});
    assert.equal(check.data.ok, true, JSON.stringify(check.data));
    const report = (check.data.skills || []).find((s) => s.name === 'v15-demo');
    assert.ok(report, 'installed test skill appears in health check');
    assert.ok(report.warnings.some((w) => w.code === 'BROKEN_PATH_WARN'), JSON.stringify(report));
    assert.ok((check.data.archiveCandidates || []).some((c) => c.name === 'v15-demo' && c.action === 'archive-only'));
    const arch = await post('/api/memory/skills/archive', { name: 'v15-demo' });
    assert.equal(arch.data.ok, true, JSON.stringify(arch.data));
    assert.equal(fs.existsSync(path.join(skillDir, 'SKILL.md')), false, 'archived skill removed from installed dir');
    const check2 = await post('/api/memory/skills/check', {});
    assert.ok(!(check2.data.skills || []).some((s) => s.name === 'v15-demo'));
    const ledger1 = await post('/api/memory/skills/ledger', {});
    assert.ok((ledger1.data.entries || []).some((e) => e.action === 'archive' && e.skill === 'v15-demo'));
    const restore = await post('/api/memory/skills/restore', { name: 'v15-demo' });
    assert.equal(restore.data.ok, true, JSON.stringify(restore.data));
    assert.equal(fs.existsSync(path.join(skillDir, 'SKILL.md')), true, 'restored skill returns to installed dir');
    const ledger2 = await post('/api/memory/skills/ledger', {});
    assert.ok((ledger2.data.entries || []).some((e) => e.action === 'restore' && e.skill === 'v15-demo'));
  });

  await t.test('batch 4: cron preflight blocks without LLM calls, warns once; valid job can run-now and be claimed', async () => {
    const blocked = await post('/api/cron/create', {
      name: '缺配置任务',
      schedule: '0 9 * * *',
      prompt: '总结今日内容',
      requiresSkills: ['definitely-missing-skill-v15'],
      requiresCommands: [],
      modelConfigured: false,
      enabled: true,
    });
    assert.equal(blocked.data.ok, true, JSON.stringify(blocked.data));
    assert.equal(blocked.data.blocked, true);
    assert.equal(blocked.data.job.lastStatus, 'blocked_config');
    const c1 = await post('/api/cron/claim', { now: Date.now() });
    assert.equal(c1.data.ok, true);
    assert.equal(c1.data.llmCalls, 0);
    assert.equal(c1.data.claimedCount, 0);
    const notice = (c1.data.blockedNotices || []).find((n) => n.id === blocked.data.job.id);
    assert.ok(notice && notice.kind === 'blocked_config' && notice.blockers.length >= 1, JSON.stringify(c1.data.blockedNotices));
    const c2 = await post('/api/cron/claim', { now: Date.now() + 1000 });
    assert.ok(!(c2.data.blockedNotices || []).some((n) => n.id === blocked.data.job.id), 'blocked job only warns once');
    const okJob = await post('/api/cron/create', {
      name: '每日公开简报',
      schedule: 'every:60',
      prompt: '用 http_fetch 抓取 RSS，并调用 daily_brief 保存',
      requiresSkills: [],
      requiresCommands: [],
      modelConfigured: true,
      enabled: true,
    });
    assert.equal(okJob.data.ok, true);
    assert.equal(okJob.data.blocked, false);
    const runNow = await post('/api/cron/run-now', { id: okJob.data.job.id, modelConfigured: true });
    assert.equal(runNow.data.ok, true, JSON.stringify(runNow.data));
    assert.equal(runNow.data.job.lastStatus, 'due');
    const c3 = await post('/api/cron/claim', { now: Date.now() + 2000, modelConfigured: true });
    assert.equal(c3.data.llmCalls, 0);
    assert.ok((c3.data.jobs || []).some((j) => j.id === okJob.data.job.id), 'due job claimed for frontend execution');
    const result = await post('/api/cron/result', { id: okJob.data.job.id, status: 'done', summary: '完成' });
    assert.equal(result.data.ok, true);
  });

  await t.test('batch 4: evaluation fingerprint, paired compare, activation rollback and append-only list', async () => {
    const fp = await post('/api/eval/fingerprint', { config: { model: 'baseline' }, prompt: '你是助手' });
    assert.equal(fp.data.ok, true);
    assert.match(fp.data.combined, /^sha256:[0-9a-f]{64}$/);
    const exp = 'exp-v15';
    for (let i = 0; i < 6; i++) {
      const id = `case-${i}`;
      const r1 = await post('/api/eval/record', { experimentId: exp, variantId: 'base', caseId: id, seed: i, score: 0.5, passed: false });
      const r2 = await post('/api/eval/record', { experimentId: exp, variantId: 'new', caseId: id, seed: i, score: 0.9, passed: true });
      assert.equal(r1.data.ok, true);
      assert.equal(r2.data.ok, true);
    }
    const cmp = await post('/api/eval/compare', { experimentId: exp, baselineId: 'base', variantId: 'new', minSamples: 5, minAvgDiff: 0.1, minWinRate: 0.8 });
    assert.equal(cmp.data.ok, true, JSON.stringify(cmp.data));
    assert.equal(cmp.data.promoted, true);
    assert.equal(cmp.data.report.samples, 6);
    assert.equal(cmp.data.report.wins, 6);
    const small = await post('/api/eval/compare', { experimentId: exp, baselineId: 'base', variantId: 'new', minSamples: 10 });
    assert.equal(small.data.promoted, false);
    const a1 = await post('/api/eval/activate', { configId: 'cfg-A', content: { model: 'A' } });
    assert.equal(a1.data.ok, true);
    assert.equal(a1.data.status, 'activated');
    assert.equal(a1.data.activeConfigId, 'cfg-A');
    const a2 = await post('/api/eval/activate', { configId: 'cfg-B', verify: { ok: false, error: 'health check failed' } });
    assert.equal(a2.data.ok, true);
    assert.equal(a2.data.status, 'rolled-back');
    assert.equal(a2.data.activeConfigId, 'cfg-A', 'failed activation rolls back to previous active config');
    const ev = await post('/api/eval/evidence', { kind: 'verify', name: 'health', data: { exit: 0 } });
    assert.equal(ev.data.ok, true, JSON.stringify(ev.data));
    const list = await post('/api/eval/list', {});
    assert.equal(list.data.ok, true);
    assert.equal(list.data.active.activeConfigId, 'cfg-A');
    assert.ok(list.data.counts.records >= 12);
    assert.ok(list.data.counts.decisions >= 3);
    assert.ok(list.data.counts.evidence >= 1);
  });

  await t.test('batch 5: http_fetch controlled public fetch, policy and error envelopes', async () => {
    const srv = http.createServer((req, res) => {
      if (req.url === '/rss') {
        res.writeHead(200, { 'Content-Type': 'application/rss+xml; charset=utf-8' });
        res.end('<rss><channel><title>测试订阅源</title></channel></rss>');
      } else if (req.url === '/big') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('0123456789'.repeat(200));
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
      }
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    t.after(() => srv.close());
    const localPort = srv.address().port;
    const ok = await execute({ tool: 'http_fetch', args: { url: `http://127.0.0.1:${localPort}/rss`, maxChars: 500 } }, 'readOnly');
    if (!toolFailed(ok)) {
      const d = toolData(ok);
      assert.match(d.text, /测试订阅源/);
      assert.equal(d.truncated, false);
    } else {
      // curl is optional on non-Windows hosts; the env is Windows but keep a precise failure for visibility.
      assert.equal(toolCode(ok), 'NEED_SETUP', JSON.stringify(ok.data).slice(0, 500));
    }
    const trunc = await execute({ tool: 'http_fetch', args: { url: `http://127.0.0.1:${localPort}/big`, maxChars: 500 } });
    assert.match(toolData(trunc).text, /^0123456789/);
    assert.equal(toolData(trunc).chars, 2000);
    assert.equal(toolData(trunc).truncated, true);
    const badUrl = await execute({ tool: 'http_fetch', args: { url: 'file:///C:/Windows/win.ini' } });
    assert.equal(toolFailed(badUrl), true);
    assert.equal(toolCode(badUrl), 'BAD_INPUT');
    const creds = await execute({ tool: 'http_fetch', args: { url: 'https://user:pass@example.com/feed' } });
    assert.equal(toolCode(creds), 'BAD_INPUT');
    const notFound = await execute({ tool: 'http_fetch', args: { url: `http://127.0.0.1:${localPort}/missing` } });
    assert.equal(toolFailed(notFound), true);
    assert.ok(['FETCH_FAILED', 'TIMEOUT'].includes(toolCode(notFound)), toolCode(notFound));
    const chatDenied = await execute({ tool: 'http_fetch', args: { url: 'https://example.com/' } }, 'chat');
    assert.equal(toolFailed(chatDenied), true);
  });

  await t.test('batch 5: daily_brief quota, score sort, cross-day URL dedupe and permission gates', async () => {
    const items = [
      { title: '条目 A', url: 'https://example.com/a', summary: 'A 摘要', score: 7, source: 'RSS' },
      { title: '条目 B', url: 'https://example.com/b', summary: 'B 摘要', score: 9, source: 'GH' },
      { title: '条目 C', url: 'https://example.com/c', summary: 'C 摘要', score: 8, source: 'RSS' },
      { title: '条目 B 重复', url: 'https://example.com/b/', summary: '重复 URL 只保留最高分', score: 9.5, source: 'GH' },
    ];
    const r1 = await execute({ tool: 'daily_brief', args: { action: 'save', date: '2027-01-01', maxItems: 2, items } }, 'workspaceWrite');
    assert.equal(toolFailed(r1), false, JSON.stringify(r1.data).slice(0, 800));
    const d1 = toolData(r1);
    assert.equal(d1.written, true);
    assert.equal(d1.count, 2);
    assert.deepEqual(d1.titles, ['条目 B 重复', '条目 C']);
    assert.equal(fs.existsSync(path.join(dataDir, 'daily-brief', '2027-01-01.md')), true);
    const md1 = fs.readFileSync(path.join(dataDir, 'daily-brief', '2027-01-01.md'), 'utf8');
    assert.match(md1, /每日简报 2027-01-01/);
    assert.match(md1, /条目 C/);
    assert.doesNotMatch(md1, /条目 A/);
    // Next day: URLs seen on a previous day are skipped, a same-day rewrite from day1 would still be allowed only on day1.
    const r2 = await execute({
      tool: 'daily_brief',
      args: {
        action: 'save',
        date: '2027-01-02',
        maxItems: 5,
        items: [
          { title: '旧闻 B', url: 'https://example.com/b', score: 10 },
          { title: '旧闻 C', url: 'https://example.com/c', score: 10 },
          { title: '新条目 D', url: 'https://example.com/d', score: 6, summary: '新内容' },
        ],
      },
    });
    const d2 = toolData(r2);
    assert.equal(d2.written, true, JSON.stringify(d2));
    assert.equal(d2.count, 1);
    assert.deepEqual(d2.titles, ['新条目 D']);
    assert.equal(d2.skippedDuplicates, 2);
    const r3 = await execute({ tool: 'daily_brief', args: { action: 'save', date: '2027-01-03', items: [{ title: '又是 D', url: 'https://example.com/d', score: 5 }] } });
    const d3 = toolData(r3);
    assert.equal(d3.written, false);
    assert.equal(d3.reason, 'no_new_items');
    const status = await execute({ tool: 'daily_brief', args: { action: 'status' } }, 'readOnly');
    assert.equal(toolData(status).ok, true);
    assert.ok(toolData(status).count >= 2);
    const denied = await execute({ tool: 'daily_brief', args: { action: 'save', date: '2027-01-04', items: [{ title: 'x', score: 1 }] } }, 'readOnly');
    assert.equal(toolFailed(denied), true);
    assert.match(JSON.stringify(denied.data), /PERMISSION_DENIED/);
  });

  await t.test('batch 5: transcribe_audio status, local sidecar wrapper, missing/denied paths', async () => {
    const modelDir = path.join(dataDir, 'models', 'whisper');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'ggml-base.bin'), 'fake-model-bytes');
    const st = await execute({ tool: 'transcribe_audio', args: { action: 'status' } }, 'readOnly');
    assert.equal(toolFailed(st), false, JSON.stringify(st.data).slice(0, 500));
    const speech = toolData(st).speech;
    assert.ok(speech);
    assert.equal(speech.ready, fakeWhisper ? true : speech.ready);
    assert.match(toolData(st).modelDir, /models[\\/]whisper/);
    const audio = path.join(ws, 'sample.wav');
    fs.writeFileSync(audio, 'RIFFfakewav');
    const badExt = path.join(ws, 'not-audio.xyz');
    fs.writeFileSync(badExt, 'x');
    const bad = await execute({ tool: 'transcribe_audio', args: { action: 'transcribe', path: badExt } });
    assert.equal(toolCode(bad), 'BAD_INPUT');
    const missing = await execute({ tool: 'transcribe_audio', args: { action: 'transcribe', path: path.join(ws, 'nope.wav') } });
    assert.equal(toolCode(missing), 'NOT_FOUND');
    const denied = await execute({ tool: 'transcribe_audio', args: { action: 'transcribe', path: audio } }, 'readOnly');
    assert.equal(toolFailed(denied), true);
    assert.match(JSON.stringify(denied.data), /PERMISSION_DENIED/);
    if (fakeWhisper) {
      const tr = await execute({ tool: 'transcribe_audio', args: { action: 'transcribe', path: audio, language: 'zh' } }, 'workspaceWrite');
      assert.equal(toolFailed(tr), false, JSON.stringify(tr.data).slice(0, 800));
      const d = toolData(tr);
      assert.match(d.text, /fake whisper transcript lang=zh/);
      assert.equal(d.modelName, 'ggml-base.bin');
      assert.equal(fs.existsSync(d.outputPath), true);
      const md = fs.readFileSync(d.outputPath, 'utf8');
      assert.match(md, /转写正文/);
      assert.match(md, /hello-from-local-audio/);
    }
  });

  await t.test('batch 5: capabilities endpoint exposes names, ready states and no auto-download policy', async () => {
    const caps = await post('/api/capabilities/status', {});
    assert.equal(caps.data.ok, true);
    assert.ok(Array.isArray(caps.data.modules));
    const byId = Object.fromEntries(caps.data.modules.map((m) => [m.id, m]));
    assert.equal(byId.document.name, '文档转换（MinerU）');
    assert.equal(byId.speech.name, '本地语音（whisper.cpp）');
    assert.equal(byId.daily_brief.name, '每日简报（Horizon 风格）');
    assert.equal(byId.solver.ready, true);
    assert.equal(byId.writing_voice.ready, true);
    assert.equal(caps.data.autoDownloadModels, false);
    assert.equal(caps.data.defaultOffline, true);
    assert.equal(caps.data.uninstallable, true);
    if (fakeWhisper) assert.equal(byId.speech.ready, true);
    assert.match(byId.speech.installHint, /不自动下载模型/);
    assert.match(byId.daily_brief.detail, /http_fetch/);
  });

  await t.test('frontend: composer + menu sends Plan/Goal runtime-bound, legacy big panels hidden', async () => {
    const realFetch = globalThis.fetch;
    const prevWindow = globalThis.window;
    globalThis.window = { __BOUNDLSS_DESKTOP__: true, location: { hostname: '127.0.0.1' } };
    globalThis.fetch = (input, init) => {
      const u = typeof input === 'string' ? input : input?.url || String(input);
      return realFetch(u.startsWith('/') ? base + u : input, init);
    };
    t.after(() => {
      globalThis.fetch = realFetch;
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
      state.ui.modal = null;
      state.ui.composerPlusOpen = false;
      state.heroComposerMode = '';
      state.drafts.settings = null;
    });
    state.ui.knowledgeCache = null;
    state.ui.knowledgeDraft = null;
    state.ui.inspectorPlanId = '';
    state.ui.inspectorOpen = false;
    state.ui.inspectorTab = 'overview';
    state.ui.modal = null;
    state.ui.settingsTab = 'model';
    state.ui.composerPlusOpen = false;
    state.ui.composerPlusSurface = 'hero';
    state.view = 'home';
    state.activeSessionId = null;
    state.heroDraft = '';
    state.heroComposerMode = '';
    const toasts = [];
    const renders = [];
    const helpers = { showToast: (m, type) => toasts.push(`${type || 'info'}:${m}`), scheduleRender: (o) => renders.push(o || true), saveNow: () => {}, openSettings: () => {} };

    // Home composer “+” menu exposes Doubao-style Plan / Goal entries.
    state.ui.composerPlusOpen = true;
    state.ui.composerPlusSurface = 'hero';
    const heroHtml = renderApp();
    assert.match(heroHtml, /composer-plus-menu/);
    assert.match(heroHtml, /data-action="pick-composer-mode"[^>]*data-mode="plan"/);
    assert.match(heroHtml, /data-action="pick-composer-mode"[^>]*data-mode="goal"/);
    assert.match(heroHtml, /描述你的任务，执行前会先输出计划/);
    assert.match(heroHtml, /描述你的目标，成果定义越清晰效果越好/);
    state.ui.composerPlusOpen = false;
    state.heroComposerMode = 'plan';
    const heroPlanHtml = renderApp();
    assert.match(heroPlanHtml, /runtime-mode-draft/);
    assert.match(heroPlanHtml, /执行前会先输出计划…/);
    state.heroComposerMode = 'goal';
    const heroGoalHtml = renderApp();
    assert.match(heroGoalHtml, /成果定义越清晰效果越好…/);
    state.heroComposerMode = '';

    // Settings modal: old huge 「记忆与计划」 tab/panel is gone, legacy tab id falls back to model.
    state.drafts.settings = { ...state.settings };
    state.ui.modal = { type: 'settings' };
    state.ui.settingsTab = 'knowledge';
    const modalHtml = renderModal();
    assert.doesNotMatch(modalHtml, /记忆与计划/);
    assert.doesNotMatch(modalHtml, /data-tab="knowledge"/);
    assert.match(modalHtml, /模型接入/);
    state.ui.modal = null;
    state.ui.settingsTab = 'model';

    // --- Memory freeze via runtime action handlers (no panel needed) ---
    const session = createSession({ workspaceId: state.activeWorkspaceId });
    state.activeSessionId = session.id;
    state.view = 'chat';
    setKnowledgeField('memory.level', 'memory');
    setKnowledgeField('memory.title', '偏好一');
    setKnowledgeField('memory.content', '回答先给结论-UI冻结测试');
    const mc = knowledgeDraft();
    mc.memory.explicitUserRequest = false;
    await handleKnowledgeAction('kn-memory-write', { dataset: {} }, helpers);
    assert.ok(toasts.some((x) => x.includes('已写入记忆')), toasts.join(' | '));
    const snap1 = await prepareMemoryForTurn(session, session.workspaceId || '');
    assert.match(snap1.text, /回答先给结论-UI冻结测试/);
    session.memorySnapshotText = snap1.text;
    setKnowledgeField('memory.title', '偏好二');
    setKnowledgeField('memory.content', '会话中写入-UI变更注记');
    await handleKnowledgeAction('kn-memory-write', { dataset: {} }, helpers);
    const snap2 = await prepareMemoryForTurn(session, session.workspaceId || '');
    assert.equal(snap2.text, snap1.text, 'system prompt snapshot stays frozen during session');
    assert.match(snap2.changedText, /会话中写入-UI变更注记/);
    setKnowledgeField('search.query', '量子纠缠');
    await handleKnowledgeAction('kn-search-sessions', { dataset: {} }, helpers);
    assert.ok(toasts.some((x) => x.includes('本地检索命中')), toasts.join(' | '));

    // --- Runtime Plan binding: a Plan-mode reply is saved as Plan Canvas and bound to the session ---
    const replyText = '# v15 测试计划\n- 第一步：冻结记忆快照\n- 第二步：批注回推';
    const bound = await autoBindPlanFromTurn(session, { userText: 'v15 测试计划', assistantText: replyText });
    assert.equal(bound.ok, true, JSON.stringify(bound));
    const planId = session.planCanvasId;
    assert.ok(planId, 'plan saved and bound to active session');
    assert.equal(session.planCanvasTitle, 'v15 测试计划');
    const detail0 = await post('/api/plans/get', { id: planId });
    assert.equal(detail0.data.ok, true, JSON.stringify(detail0.data).slice(0, 400));
    assert.equal(detail0.data.plan.sessionId, session.id, 'plan record carries sessionId');
    assert.match(detail0.data.plan.content, /批注回推/);

    // --- Runtime Goal binding + system prompt injection ---
    session.goal = { text: '把发布流程做成可验证的计划', createdAt: Date.now(), updatedAt: Date.now() };
    session.messages.push({ id: 'm-plan-card', type: 'assistant', content: '计划已生成', planCard: { id: planId, title: 'v15 测试计划', version: 1 }, toolEvents: [], createdAt: Date.now() });
    const sys = buildSystemPrompt(session, null, state.settings);
    assert.match(sys, /当前会话已绑定计划/);
    assert.ok(sys.includes(planId), 'system prompt names bound plan id');
    assert.match(sys, /当前会话目标/);
    assert.match(runtimeModeInstruction('plan'), /运行时模式：计划/);
    assert.match(runtimeModeInstruction('goal'), /运行时模式：目标/);
    const planUserMsg = { id: 'm-plan-user', type: 'user', content: 'v15 测试计划', runtimeMode: 'plan', createdAt: Date.now() };
    session.messages.push(planUserMsg);

    // Chat UI shows runtime binding chips + inline plan card; old inspector plan tab is gone.
    state.ui.inspectorOpen = true;
    state.ui.inspectorTab = 'plan';
    const chatHtml = renderApp();
    assert.match(chatHtml, /runtime-bind-chip/);
    assert.match(chatHtml, /已绑定计划/);
    assert.match(chatHtml, /计划已绑定当前会话/);
    assert.match(chatHtml, /msg-runtime-tag/);
    assert.match(chatHtml, /composer-plus-btn/);
    assert.doesNotMatch(chatHtml, /data-tab="plan"/);
    state.ui.inspectorTab = 'overview';

    // Annotation → pending feedback blocks turn end → resolve → verdict → version conflict.
    const ann = await post('/api/plans/annotate', { id: planId, selector: 'plan', snippet: '第一步', comment: '请补充验收标准' });
    assert.equal(ann.data.ok, true, JSON.stringify(ann.data).slice(0, 300));
    const detail1 = await post('/api/plans/get', { id: planId });
    const openAnn = (detail1.data.plan.annotations || []).find((a) => a.status !== 'resolved');
    assert.ok(openAnn && openAnn.comment === '请补充验收标准', JSON.stringify(detail1.data.plan.annotations));
    const pending = await pendingPlanFeedback(session);
    assert.equal(pending.shouldBlock, true, 'pending annotation blocks turn end');
    assert.match(pending.feedbackText, /请补充验收标准/);
    const resolved = await post('/api/plans/resolve', { id: planId, annotationId: openAnn.id });
    assert.equal(resolved.data.ok, true, JSON.stringify(resolved.data).slice(0, 300));
    const afterResolve = await pendingPlanFeedback(session);
    assert.equal(afterResolve.shouldBlock, false, 'resolved annotation no longer blocks');
    const verdict = await post('/api/plans/verdict', { id: planId, decision: 'approve', note: '已检查，批准', version: detail1.data.plan.version || 1 });
    assert.equal(verdict.data.ok, true, JSON.stringify(verdict.data).slice(0, 300));
    const detail2 = await post('/api/plans/get', { id: planId });
    assert.equal(detail2.data.plan.verdict?.decision, 'approve', JSON.stringify(detail2.data.plan.verdict));
    const baseVersion = detail2.data.plan.version || 1;
    const updated = await post('/api/plans/update', { id: planId, title: 'v15 测试计划（修订）', content: replyText + '\n- 第三步：完成验证', expectedVersion: baseVersion, note: 'runtime-test' });
    assert.equal(updated.data.ok, true, JSON.stringify(updated.data).slice(0, 300));
    const stale = await post('/api/plans/update', { id: planId, title: '过期修改', content: '旧版本写入', expectedVersion: baseVersion });
    assert.equal(stale.data.ok, false);
    assert.equal(stale.data.code, 'VERSION_CONFLICT');
    assert.ok(renders.length > 0, 'UI scheduleRender called after actions');
  });
});
