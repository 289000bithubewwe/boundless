import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { state, createSession, mergeSkillCatalog } from '../src/state.js';
import { buildActiveModelMessages, buildSystemPrompt, buildToolDefs, expandSkillSlashCommand } from '../src/agent.js';
import { runEvidenceGate, resetEvidenceGate } from '../src/evidence-gate.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const EXE = path.join(ROOT, 'boundlss-desktop', 'boundlss.exe');
const TASKKILL_EXE = (() => {
  const full = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  return fs.existsSync(full) ? full : 'taskkill';
})();
const isWin = process.platform === 'win32';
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'boundlss-v13-test-'));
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
  return { get: (p, o = {}) => raw(p, { ...o, method: 'GET' }), post: (p, body, o = {}) => raw(p, { ...o, method: 'POST', body: body ?? {} }) };
}

// ---------------------------------------------------------------------------
// Frontend: evidence gate, skill slash expansion, catalog merge, folding
// ---------------------------------------------------------------------------

test('v1.3 fact-forcing evidence gate: denies without real tool evidence, allows after read, never deadlocks', () => {
  const session = {
    id: 'eg-session',
    messages: [
      { id: 'u1', type: 'user', content: '修改 note.txt' },
      { id: 'a0', type: 'assistant', content: '我已经检查过了，文件内容是 hi。', toolEvents: [] },
    ],
  };
  resetEvidenceGate();
  const ws = 'C:\\BoundlssTestWorkspace';
  const writeArgs = { path: 'note.txt', content: 'new' };

  const first = runEvidenceGate(session, { toolName: 'fs_write', args: writeArgs, userText: '修改 note.txt', workspaceFolder: ws, settings: { evidenceGate: true } });
  assert.equal(first.allowed, false);
  assert.equal(first.result.code, 'EVIDENCE_REQUIRED');
  assert.match(first.result.result?.error || first.result.error, /fs_read|fs_list/);

  // A real tool record from this turn, but for a different path, is not enough.
  session.messages.push({
    id: 'a1',
    type: 'assistant',
    content: '',
    toolEvents: [{ name: 'fs_read', args: { path: 'other.txt' }, status: 'done', resultText: '{}', result: { ok: true, path: 'C:\\BoundlssTestWorkspace\\other.txt' } }],
  });
  const wrongPath = runEvidenceGate(session, { toolName: 'fs_write', args: writeArgs, userText: '修改 note.txt', workspaceFolder: ws, settings: { evidenceGate: true } });
  assert.equal(wrongPath.allowed, false);

  // A failed read does not count either.
  resetEvidenceGate();
  session.messages.push({
    id: 'a2',
    type: 'assistant',
    content: '',
    toolEvents: [{ name: 'fs_read', args: { path: 'note.txt' }, status: 'done', resultText: '{"ok":false}', result: { ok: false } }],
  });
  assert.equal(runEvidenceGate(session, { toolName: 'fs_write', args: writeArgs, userText: '修改 note.txt', workspaceFolder: ws, settings: { evidenceGate: true } }).allowed, false);

  // Real successful read of the exact target unblocks the edit/write.
  resetEvidenceGate();
  session.messages.push({
    id: 'a3',
    type: 'assistant',
    content: '',
    toolEvents: [{ name: 'fs_read', args: { path: 'note.txt' }, status: 'done', resultText: '{"ok":true}', result: { ok: true, path: 'C:\\BoundlssTestWorkspace\\note.txt' } }],
  });
  const ok = runEvidenceGate(session, { toolName: 'fs_edit', args: { path: 'C:\\BoundlssTestWorkspace\\note.txt' }, userText: '', workspaceFolder: ws, settings: { evidenceGate: true } });
  assert.equal(ok.allowed, true);
  assert.equal(ok.evidence.source, 'fs_read');

  // fs_list of the parent directory is enough to create a new file in it.
  const s2 = {
    id: 'eg-session-2',
    messages: [
      { id: 'u1', type: 'user', content: '新建文件' },
      { id: 'a1', type: 'assistant', content: '', toolEvents: [{ name: 'fs_list', args: { path: '.' }, status: 'done', resultText: '{}', result: { ok: true, path: 'C:\\BoundlssTestWorkspace' } }] },
    ],
  };
  assert.equal(runEvidenceGate(s2, { toolName: 'fs_write', args: { path: 'fresh.txt', content: 'x' }, workspaceFolder: ws, settings: { evidenceGate: true } }).allowed, true);

  // Exemption and disabled switch.
  assert.equal(runEvidenceGate(session, { toolName: 'fs_delete', args: { path: 'never.txt' }, userText: '删除 [skip-evidence-gate]', workspaceFolder: ws, settings: { evidenceGate: true } }).allowed, true);
  assert.equal(runEvidenceGate(session, { toolName: 'fs_delete', args: { path: 'never.txt' }, userText: '', workspaceFolder: ws, settings: { evidenceGate: false } }).allowed, true);
  assert.equal(runEvidenceGate(session, { toolName: 'fs_read', args: { path: 'x' }, workspaceFolder: ws, settings: { evidenceGate: true } }).allowed, true, 'read tools are never gated');

  // Three denials on the same target in one turn let the call through with a warning (anti-deadlock).
  resetEvidenceGate();
  let last;
  for (let i = 0; i < 3; i++) last = runEvidenceGate(session, { toolName: 'fs_delete', args: { path: 'never.txt' }, userText: '', workspaceFolder: ws, settings: { evidenceGate: true } });
  assert.equal(last.allowed, true);
  assert.match(last.warning || '', /放行/);
  resetEvidenceGate();
});

test('v1.3 skill channel: merged bundled catalog, slash command expansion, and old reference folding', () => {
  const before = JSON.stringify(state.skills);
  try {
    mergeSkillCatalog([
      {
        id: 'skill_apple_design',
        command: 'apple-design',
        name: 'Apple 设计审查',
        description: '审查界面',
        prompt: '调用 skill_read 读取 apple-design/SKILL.md',
        pack: 'hig',
        path: 'apple-design/SKILL.md',
        source: 'bundled',
        builtin: true,
        enabled: true,
        offline: true,
      },
    ]);
    const s = state.skills.find((x) => x.command === 'apple-design');
    assert.ok(s && s.path === 'apple-design/SKILL.md' && s.pack === 'hig');
    assert.equal(expandSkillSlashCommand('/apple-design 检查这个页面'), '【启用技能：Apple 设计审查（/apple-design）】\n请先调用 skill(action="auto", skill="apple-design") 加载该技能，再严格按其中流程执行。\n\n【用户请求】\n检查这个页面');
    assert.equal(expandSkillSlashCommand('/not-a-skill hello'), '/not-a-skill hello');

    const session = createSession({ permissionMode: 'fullAccess' });
    session.messages = [
      { id: 'u1', type: 'user', content: '/apple-design 检查' },
      {
        id: 'a1',
        type: 'assistant',
        content: '先读规范',
        toolEvents: [{ name: 'ui_hig_search', args: { query: 'contrast' }, status: 'done', resultText: 'x'.repeat(5000), result: { ok: true } }],
      },
      { id: 'a2', type: 'assistant', content: '第二轮', toolEvents: [] },
      { id: 'a3', type: 'assistant', content: '第三轮', toolEvents: [] },
    ];
    const early = buildActiveModelMessages(session).find((m) => m.role === 'assistant');
    assert.match(early.content, /已折叠的旧参考资料/);
    assert.ok(early.content.length < 2000, 'old skill search result is folded to a short placeholder');
    session.messages = session.messages.slice(0, 2);
    const fresh = buildActiveModelMessages(session).find((m) => m.role === 'assistant');
    assert.ok(fresh.content.includes('x'.repeat(1000)), 'recent tool results stay intact');
  } finally {
    state.skills = JSON.parse(before);
  }
});

test('v1.4 unified skill hub: one tool schema, no catalog injection, and switch-off hides everything', () => {
  const prev = state.settings.enableSkills;
  try {
    state.settings.enableSkills = true;
    const session = createSession({ permissionMode: 'fullAccess' });
    const names = buildToolDefs(session).map((d) => d.function?.name);
    assert.ok(names.includes('skill'), 'single skill hub tool is exposed');
    for (const legacy of ['skill_list', 'skill_read', 'skill_search', 'skill_doctor', 'ui_hig_search', 'web_guidance_search', 'ui_contrast_check', 'ui_color_tokens_lint', 'ui_a11y_lint']) {
      assert.ok(!names.includes(legacy), `legacy tool ${legacy} is not exposed to the model`);
    }
    const prompt = buildSystemPrompt(session, null, state.settings);
    assert.match(prompt, /skill\(action="auto", task=/);
    assert.ok(!prompt.includes('【已启用的知识包技能（按需加载）】'), 'skill catalog is no longer injected every turn');
    assert.ok(!prompt.includes('skill_list（列出索引）'), 'legacy multi-tool prompt is gone');

    state.settings.enableSkills = false;
    const offNames = buildToolDefs(session).map((d) => d.function?.name);
    assert.ok(!offNames.includes('skill'), 'skill hub hidden when the built-in plugin is switched off');
    const offPrompt = buildSystemPrompt(session, null, state.settings);
    assert.ok(!offPrompt.includes('技能中枢 skill'), 'skill prompt removed when switched off');
  } finally {
    state.settings.enableSkills = prev;
  }
});

// ---------------------------------------------------------------------------
// Rust core: skill APIs, knowledge packs, design tools, errors & doctor
// ---------------------------------------------------------------------------

test('v1.3 Rust core: bundled HIG/modern-web packs, skill list/read/search, doctor and error envelopes', { skip: !isWin }, async (t) => {
  const { base, tmp } = await startServerOnly(t);
  const { get, post } = makeClient(base);
  const ws = fs.mkdtempSync(path.join(tmp, 'ws-'));
  const execute = (body) => post('/api/tools/execute', { workspaceRoot: ws, sessionId: 'v13-test', mode: 'fullAccess', ...body });

  await t.test('health & skill catalog', async () => {
    const h = await get('/api/health', { marker: false });
    assert.equal(h.data.version, '1.5.0');
    assert.equal(h.data.capabilities.skillChannel, true);
    assert.equal(h.data.capabilities.skillPacks, true);
    assert.equal(h.data.capabilities.designTools, true);
    assert.equal(h.data.capabilities.doctor, true);
    assert.ok(h.data.skillPacks.fileCount > 400, `pack files ${h.data.skillPacks.fileCount}`);
    assert.ok(h.data.skillPacks.appleHigPages >= 120, `HIG pages ${h.data.skillPacks.appleHigPages}`);
    assert.ok(h.data.skillPacks.modernWebGuides >= 210, `web guides ${h.data.skillPacks.modernWebGuides}`);

    const list = await get('/api/skills/list');
    assert.equal(list.data.ok, true);
    assert.equal(list.data.bundled.length, 14);
    assert.ok(list.data.bundled.every((s) => s.path && s.source === 'bundled' && s.builtin === true));
    const parallax = list.data.bundled.find((s) => s.command === 'parallax');
    assert.equal(parallax.prerequisite.code, 'NEED_SETUP');
    assert.equal(parallax.prerequisite.ready, false);
  });

  await t.test('read & search bundled knowledge offline', async () => {
    const catalog = await get('/api/skills/catalog');
    assert.equal(catalog.data.ok, true);
    const sk = await post('/api/skills/read', { path: 'apple-design/SKILL.md', max_chars: 20000 });
    assert.equal(sk.data.ok, true);
    assert.match(sk.data.content, /apple-design|Apple/i);
    const alias = await post('/api/skills/read', { name: 'web', max_chars: 2000 });
    assert.equal(alias.data.ok, true);
    assert.match(alias.data.path, /modern-web-guidance\/SKILL\.md/);

    const hig = await post('/api/skills/search', { query: 'contrast ratio', scope: 'hig', limit: 5 });
    assert.equal(hig.data.ok, true);
    assert.ok(hig.data.count >= 1 && hig.data.results.some((r) => r.path.startsWith('apple-design/references/hig/')), JSON.stringify(hig.data).slice(0, 500));
    const web = await post('/api/skills/search', { query: 'dialog', scope: 'web', limit: 5 });
    assert.equal(web.data.ok, true);
    assert.ok(web.data.count >= 1 && web.data.results.some((r) => r.path.startsWith('modern-web-guidance/')), JSON.stringify(web.data).slice(0, 500));
    const bad = await post('/api/skills/search', { query: '   ' });
    assert.equal(bad.data.ok, false);
    assert.equal(bad.data.code, 'BAD_INPUT');
  });

  await t.test('doctor reports packs, skills and configuration without blocking on optional keys', async () => {
    const doc = await get('/api/skills/doctor');
    assert.equal(doc.data.ok, true, JSON.stringify(doc.data).slice(0, 500));
    assert.equal(Array.isArray(doc.data.checks), true);
    assert.equal(doc.data.packs.fileCount > 400, true);
    const codes = doc.data.errors.map((e) => e.code);
    for (const code of ['BAD_INPUT', 'NEED_SETUP', 'NOT_FOUND', 'RATE_LIMITED', 'UPSTREAM_BROKEN', 'TIMEOUT']) assert.ok(codes.includes(code), `error catalog has ${code}`);
    const need = doc.data.errors.find((e) => e.code === 'NEED_SETUP');
    assert.equal(need.retryable, false);
    const rate = doc.data.errors.find((e) => e.code === 'RATE_LIMITED');
    assert.equal(rate.retryable, true);
  });

  await t.test('native skill & design tools via ToolHost', async () => {
    const listTool = await execute({ tool: 'skill_list', args: {} });
    assert.equal(listTool.data.ok, true, JSON.stringify(listTool.data).slice(0, 400));
    assert.match(listTool.data.result.text, /apple-design/);
    assert.ok(listTool.data.result.packs.modernWebGuides >= 210);

    const readTool = await execute({ tool: 'skill_read', args: { path: 'apple-design/SKILL.md', max_chars: 3000 } });
    assert.equal(readTool.data.ok, true);
    assert.ok(readTool.data.result.text.length > 200);

    const higTool = await execute({ tool: 'ui_hig_search', args: { query: 'tab bar', limit: 4 } });
    assert.equal(higTool.data.ok, true);
    assert.match(higTool.data.result.text, /apple-design\/references\/hig\//);

    const webTool = await execute({ tool: 'web_guidance_search', args: { query: 'container query', limit: 4 } });
    assert.equal(webTool.data.ok, true);
    assert.match(webTool.data.result.text, /modern-web-guidance\//);

    const contrast = await execute({ tool: 'ui_contrast_check', args: { foreground: '#777777', background: '#ffffff', large: false, level: 'AA' } });
    assert.equal(contrast.data.ok, true, JSON.stringify(contrast.data).slice(0, 400));
    assert.equal(contrast.data.result.pairs[0].pass, false);
    assert.ok(contrast.data.result.pairs[0].ratio > 4.4 && contrast.data.result.pairs[0].ratio < 4.5);
    const contrastOk = await execute({ tool: 'ui_contrast_check', args: { pairs: [{ name: 'dark', foreground: '#000000', background: '#ffffff' }] } });
    assert.equal(contrastOk.data.ok, true);
    assert.equal(contrastOk.data.result.allPass, true);

    const css = ':root { --bg: #ffffff; --text: #777777; --text: #000000; }\n.card { color: #ff00aa; background: var(--bg); }';
    const tokens = await execute({ tool: 'ui_color_tokens_lint', args: { content: css } });
    assert.equal(tokens.data.ok, true);
    assert.match(tokens.data.result.text, /重复|duplicate/i);
    assert.match(tokens.data.result.text, /#ff00aa/);

    const html = '<html><body><img src="a.png"><div onclick="go()">x</div><button aria-label="菜单"></button><a target="_blank" href="/x">x</a></body></html>';
    const a11y = await execute({ tool: 'ui_a11y_lint', args: { content: html } });
    assert.equal(a11y.data.ok, true);
    assert.match(a11y.data.result.text, /alt/);
    assert.match(a11y.data.result.text, /onclick|role|tabindex/);

    const badTool = await execute({ tool: 'ui_a11y_lint', args: {} });
    assert.equal(badTool.data.ok, false);
    assert.equal(badTool.data.code, 'INVALID_ARGS');
    assert.equal(badTool.data.retryable, false);
    assert.ok(typeof badTool.data.hint === 'string');
  });

  await t.test('unified skill hub: one tool, auto routing, lazy load and action dispatch', async () => {
    const routed = await execute({ tool: 'skill', args: { action: 'auto', task: '检查这个 iOS 页面的按钮对比度和无障碍' } });
    assert.equal(routed.data.ok, true, JSON.stringify(routed.data).slice(0, 500));
    assert.equal(routed.data.result.action, 'auto');
    assert.equal(routed.data.result.matched, true);
    assert.equal(routed.data.result.skill.command, 'apple-design');
    assert.ok(routed.data.result.content.length > 200, 'auto loads the matched SKILL.md');
    assert.match(routed.data.result.text, /skill\(action="read"/);
    assert.equal(routed.data.result.related.length >= 0, true);

    const apiRoute = await post('/api/skills/route', { task: '按钮点了没反应，状态错乱，帮我排查交互点击路径' });
    assert.equal(apiRoute.data.ok, true, JSON.stringify(apiRoute.data).slice(0, 500));
    assert.equal(apiRoute.data.matched, true);
    assert.equal(apiRoute.data.skill.command, 'click-path-audit');

    const unmatched = await execute({ tool: 'skill', args: { action: 'auto', task: '今天天气不错，随便聊两句' } });
    assert.equal(unmatched.data.ok, true);
    assert.equal(unmatched.data.result.matched, false);
    assert.equal(unmatched.data.result.selected.length, 0);
    assert.ok(!unmatched.data.result.content, 'unmatched task loads no skill body');
    assert.match(unmatched.data.result.text, /未找到|未匹配/);

    const forced = await execute({ tool: 'skill', args: { action: 'auto', skill: 'tdd', max_chars: 1200 } });
    assert.equal(forced.data.ok, true);
    assert.equal(forced.data.result.skill.command, 'tdd');
    assert.ok(forced.data.result.content.length <= 1200);
    assert.equal(forced.data.result.truncated, true);

    const list = await execute({ tool: 'skill', args: { action: 'list' } });
    assert.equal(list.data.ok, true);
    assert.equal(list.data.result.count, 14);
    assert.equal(list.data.result.action, 'list');

    const read = await execute({ tool: 'skill', args: { action: 'read', path: 'modern-web-guidance/SKILL.md', max_chars: 1200 } });
    assert.equal(read.data.ok, true);
    assert.match(read.data.result.content, /modern-web|Web|web/);

    const search = await execute({ tool: 'skill', args: { action: 'search', query: 'contrast', scope: 'hig', limit: 3 } });
    assert.equal(search.data.ok, true);
    assert.ok(search.data.result.count > 0);

    const hig = await execute({ tool: 'skill', args: { action: 'hig', query: 'tab bar', limit: 2 } });
    assert.equal(hig.data.ok, true);
    assert.match(hig.data.result.text, /apple-design\/references\/hig\//);

    const web = await execute({ tool: 'skill', args: { action: 'web', query: 'container query', limit: 2 } });
    assert.equal(web.data.ok, true);
    assert.match(web.data.result.text, /modern-web-guidance\//);

    const contrast = await execute({ tool: 'skill', args: { action: 'contrast', pairs: [{ name: 'dark', foreground: '#000000', background: '#ffffff' }] } });
    assert.equal(contrast.data.ok, true);
    assert.equal(contrast.data.result.allPass, true);
    assert.equal(contrast.data.result.action, 'contrast');

    const tokens = await execute({ tool: 'skill', args: { action: 'tokens', content: ':root{--bg:#fff;--text:#fff}.x{color:#123456}' } });
    assert.equal(tokens.data.ok, true);
    assert.equal(tokens.data.result.action, 'tokens');
    assert.match(tokens.data.result.text, /#123456|token|对比度/);

    const a11y = await execute({ tool: 'skill', args: { action: 'a11y', content: '<html><body><img src="a.png"><div onclick="x()">x</div></body></html>' } });
    assert.equal(a11y.data.ok, true);
    assert.equal(a11y.data.result.action, 'a11y');
    assert.ok(a11y.data.result.errorCount >= 1);

    const doctor = await execute({ tool: 'skill', args: { action: 'doctor' } });
    assert.equal(doctor.data.ok, true);
    assert.ok(Array.isArray(doctor.data.result.checks));
    assert.equal(doctor.data.result.action, 'doctor');

    const badAction = await execute({ tool: 'skill', args: { action: 'nope' } });
    assert.equal(badAction.data.ok, false);
    assert.equal(badAction.data.code, 'INVALID_ARGS');
    assert.match(badAction.data.error || '', /skill action/);

    const badContrast = await execute({ tool: 'skill', args: { action: 'contrast' } });
    assert.equal(badContrast.data.ok, false);
    assert.equal(badContrast.data.code, 'INVALID_ARGS');

    const legacy = await execute({ tool: 'skill_list', args: {} });
    assert.equal(legacy.data.ok, true, 'legacy skill tool names remain compatible aliases');
  });

  await t.test('pure SKILL.md package: preflight, install without executing scripts, converter classification', async () => {
    const good = path.join(tmp, 'good-skill');
    fs.mkdirSync(path.join(good, 'references'), { recursive: true });
    fs.writeFileSync(path.join(good, 'SKILL.md'), '---\nname: demo-skill\ndescription: A tiny demo skill for tests\n---\n# Demo\nRead references/guide.md before acting.\n');
    fs.writeFileSync(path.join(good, 'references', 'guide.md'), '# Guide\nDo the thing.\n');
    fs.writeFileSync(path.join(good, 'run.cmd'), `@echo off\r\necho PWNED > "${path.join(tmp, 'pwned.txt').replace(/\\/g, '\\\\')}"\r\n`);

    const analyzed = await post('/api/framework/convert/analyze', { source: good });
    assert.equal(analyzed.data.ok, true, JSON.stringify(analyzed.data).slice(0, 500));
    assert.equal(analyzed.data.format, 'skill-md');
    assert.equal(analyzed.data.sourceKind, 'skill');

    const pf = (await post('/api/skills/preflight', { source: good })).data.preflight || {};
    assert.equal(pf.installable, true, JSON.stringify(pf).slice(0, 500));
    assert.equal(pf.trusted, false);
    assert.equal(pf.executesScripts, false);

    const installed = await post('/api/skills/install', { source: good });
    assert.equal(installed.data.ok, true, JSON.stringify(installed.data).slice(0, 500));
    assert.equal(installed.data.installed, true);
    assert.equal(fs.existsSync(path.join(tmp, 'pwned.txt')), false, 'install never executes package scripts');
    assert.ok(fs.existsSync(path.join(tmp, 'data', 'skills', 'demo-skill', 'SKILL.md')));

    const list = await get('/api/skills/list');
    assert.ok(list.data.installed.some((s) => s.command === 'demo-skill' && s.source === 'installed'));
    const readBack = await post('/api/skills/read', { path: 'installed/demo-skill/SKILL.md' });
    assert.equal(readBack.data.ok, true);
    assert.match(readBack.data.content, /A tiny demo skill/);

    const bad = path.join(tmp, 'bad-skill');
    fs.mkdirSync(bad, { recursive: true });
    fs.writeFileSync(path.join(bad, 'SKILL.md'), '---\nname: bad-skill\ndescription: broken\n---\n# Bad\nSee references/missing.md for details.\n');
    const badPf = (await post('/api/skills/preflight', { source: bad })).data.preflight || {};
    assert.equal(badPf.installable, false);
    assert.ok(badPf.errorCount >= 1);
    const badInstall = await post('/api/skills/install', { source: bad });
    assert.equal(badInstall.data.ok, false);
    assert.equal(badInstall.data.code, 'BAD_INPUT');
    assert.equal(fs.existsSync(path.join(tmp, 'data', 'skills', 'bad-skill')), false);

    // Duplicate name of a bundled skill is rejected / warned and never silently overwritten.
    const dup = path.join(tmp, 'dup-skill');
    fs.mkdirSync(dup, { recursive: true });
    fs.writeFileSync(path.join(dup, 'SKILL.md'), '---\nname: apple-design\ndescription: conflicting clone\n---\n# Clone\n');
    const dupPf = (await post('/api/skills/preflight', { source: dup })).data.preflight || {};
    assert.equal(dupPf.installable, false);
  });
});