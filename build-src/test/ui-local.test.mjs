import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const LOCAL_DIR = path.join(ROOT, 'build-src', 'desktop', 'web');
const INDEX_HTML = fs.readFileSync(path.join(LOCAL_DIR, 'index.html'), 'utf8');
const APP_JS = fs.readFileSync(path.join(LOCAL_DIR, 'app.js'), 'utf8');
const NodeResponse = globalThis.Response;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, label = 'condition', timeout = 4000) {
  const start = Date.now();
  for (;;) {
    try {
      const v = fn();
      if (v) return v;
    } catch {
      /* retry */
    }
    if (Date.now() - start > timeout) throw new Error(`waitFor timeout: ${label}`);
    await sleep(15);
  }
}

function sse(events) {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(c) {
      for (const ev of events) c.enqueue(enc.encode(typeof ev === 'string' ? ev : `data: ${JSON.stringify(ev)}\n\n`));
      c.enqueue(enc.encode('data: [DONE]\n\n'));
      c.close();
    },
  });
  return new NodeResponse(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
function json(obj, init = {}) {
  return new NodeResponse(JSON.stringify(obj), { status: init.status || 200, headers: { 'content-type': 'application/json', ...(init.headers || {}) } });
}

async function bootLocal({ storage = {}, fetchHandler, timeout = 4000 } = {}) {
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
  for (const [k, v] of Object.entries(storage)) win.localStorage.setItem(k, v);
  const fetchLog = [];
  const downloads = [];
  const opened = [];
  win.AbortController = globalThis.AbortController;
  win.TextDecoder = globalThis.TextDecoder;
  win.TextEncoder = globalThis.TextEncoder;
  win.Response = NodeResponse;
  win.URL.createObjectURL = () => 'blob:mock-download';
  win.URL.revokeObjectURL = () => {};
  win.HTMLAnchorElement.prototype.click = function () {
    if (this.download) downloads.push({ download: this.download, href: this.href });
  };
  win.open = (url) => {
    opened.push(String(url));
    return { closed: false };
  };
  Object.defineProperty(win.navigator, 'clipboard', { value: { writeText: async () => {} }, configurable: true });
  win.fetch = async (url, init = {}) => {
    const s = String(url);
    fetchLog.push({ url: s, method: init.method || 'GET', body: init.body ? String(init.body) : '' });
    if (!fetchHandler) throw new Error(`unexpected fetch: ${s}`);
    const res = await fetchHandler(s, init);
    if (res) return res;
    throw new Error(`unhandled fetch: ${s}`);
  };
  win.eval(APP_JS);
  await waitFor(() => doc.querySelector('#app-shell') || doc.querySelector('.boot-fatal'), 'app mount', timeout);
  const fatal = doc.querySelector('.boot-fatal');
  if (fatal) throw new Error(`boot fatal: ${fatal.textContent}`);
  const helpers = {
    dom,
    win,
    doc,
    errors,
    logs,
    fetchLog,
    downloads,
    opened,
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
    text() {
      return doc.body.textContent.replace(/\s+/g, ' ');
    },
    async wait(fn, label, timeout) {
      return waitFor(fn, label, timeout);
    },
    sleep,
  };
  return helpers;
}

function makeRouter() {
  const handlers = [];
  const add = (fn) => handlers.push(fn);
  const fn = async (url, init) => {
    for (const h of handlers) {
      const res = await h(url, init);
      if (res) return res;
    }
    return null;
  };
  return { add, fn };
}

test('local UI: boot, navigate, settings custom provider test/save, chat SSE, local persistence', async () => {
  const router = makeRouter();
  const proxyTargets = [];
  router.add(async (url, init) => {
    if (url.startsWith('/api/proxy?target=')) {
      const target = decodeURIComponent(url.split('target=')[1]);
      proxyTargets.push({ target, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
      if (target.endsWith('/models')) return json({ data: [{ id: 'mock-model' }, { id: 'mock-model-2' }] });
      if (target.endsWith('/chat/completions')) {
        return sse([
          { choices: [{ delta: { reasoning_content: '思考中' } }] },
          { choices: [{ delta: { content: '你好！' } }] },
          { choices: [{ delta: { content: '我是 mock 模型。' } }] },
          { choices: [], usage: { prompt_tokens: 21, completion_tokens: 9, total_tokens: 30 } },
        ]);
      }
    }
    return null;
  });
  const app = await bootLocal({ fetchHandler: router.fn });
  try {
    assert.equal(app.doc.title.includes('boundlss'), true);
    assert.ok(app.doc.documentElement.classList.contains('platform-local'));
    assert.ok(app.q('#app-shell').classList.contains('view-home'));
    assert.ok(app.q('.hero-title').textContent.includes('无界工作，无限可能'));
    assert.equal(app.qa('.feat-card').length, 0, 'duplicate feature cards removed from home');
    assert.equal(app.q('.hero-features'), null, 'home feature grid removed');
    assert.equal(app.q('.sidebar-close-btn'), null, 'sidebar close button removed');
    const collapseBtn = app.q('.sidebar-head [data-action="toggle-sidebar-collapse"]');
    assert.ok(collapseBtn, 'sidebar collapse button exists');
    assert.equal(collapseBtn.getAttribute('title'), '收起侧栏');
    app.click(collapseBtn);
    await app.wait(() => app.q('.app').classList.contains('sidebar-collapsed'), 'sidebar collapses');
    await app.wait(() => app.snapshot()?.sidebarCollapsed === true, 'collapse state persists');
    assert.ok(app.q('.home-top [data-action="open-sidebar"]'), 'topbar reopen control available');
    app.click('.home-top [data-action="open-sidebar"]');
    await app.wait(() => !app.q('.app').classList.contains('sidebar-collapsed'), 'sidebar expands');
    await app.wait(() => app.snapshot()?.sidebarCollapsed === false, 'expanded state persists');
    assert.ok(!app.q('.app').classList.contains('inspector-open'), 'task panel closed by default');
    assert.ok(!app.q('#inspector') || !app.q('#inspector').classList.contains('open'), 'inspector not open by default');
    assert.equal(app.q('.ws-picker select'), null, 'native select replaced by custom white dropdown');
    assert.equal(app.q('.ws-picker').hasAttribute('title'), false, 'no native grey tooltip on workspace picker');
    app.click('[data-action="toggle-hero-ws"]');
    await app.wait(() => app.q('.ws-menu') && app.q('.ws-option'), 'custom workspace menu opens');
    assert.ok(app.q('.ws-menu').classList.contains('ws-menu'));
    app.click('.ws-option');
    await app.wait(() => !app.q('.ws-menu'), 'workspace menu closes after pick');
    assert.equal(app.q('.ws-picker-name').textContent, '默认工作区');
    assert.ok(app.q('#composer-input'));
    assert.ok(app.q('[data-action="hero-send"]'));
    assert.equal(app.q('.view-home .hero-sub'), null, 'hero subtitle text removed');
    const homeHtml = app.q('.view-home').innerHTML;
    const composerIdx = homeHtml.indexOf('hero-composer');
    assert.ok(composerIdx > -1, 'home composer present');
    assert.equal(homeHtml.indexOf('hero-suggestions'), -1, 'home suggestion chips removed');
    assert.equal(app.q('.view-home .env-pill'), null, 'home top local pill removed');
    const bannerIdx = Math.max(homeHtml.indexOf('key-banner'), homeHtml.indexOf('hero-ready'));
    const footerIdx = homeHtml.indexOf('home-foot');
    assert.ok(bannerIdx > composerIdx && footerIdx > bannerIdx, 'model status banner stays below composer and above footer');
    assert.ok(app.q('.ws-row [data-action="workspace-delete-confirm"]'), 'sidebar workspace delete button available');

    // initial hydrate with empty storage -> rememberKeys defaults true; persistence scheduled
    await app.wait(() => app.snapshot(), 'initial snapshot');
    assert.equal(app.snapshot().app, 'boundlss');
    assert.equal(app.snapshot().settings.rememberKeys, true);

    // navigation through views (技能功能已并入插件页「技能中枢」，侧栏不再有独立技能入口)
    assert.equal(app.q('.side-nav [data-action="go-view"][data-view="skills"]'), null, 'standalone skills nav removed');
    for (const [view, actionSel, selector] of [
      ['github', '.side-nav [data-action="go-view"][data-view="github"]', '.gh-searchbar'],
      ['plugins', '.side-nav [data-action="go-view"][data-view="plugins"]', '.native-plugin-card[data-native-plugin="skills"]'],
      ['subagents', '.side-nav [data-action="go-view"][data-view="subagents"]', '.dispatch-card'],
      ['tasks', '.side-nav [data-action="go-view"][data-view="tasks"]', '.qt-card'],
      ['workspace', '.workspace-list [data-action="open-workspace"]', '.workspace-layout'],
    ]) {
      app.click(actionSel);
      await app.wait(() => app.q('.app').classList.contains(`view-${view}`), `view ${view}`);
      assert.ok(app.q(selector), `${view} selector ${selector}`);
    }
    assert.equal(app.q('.plugins-view .skills-hub-panel'), null, 'skill management panel hidden from inline plugin card');
    app.click('.brand[data-action="go-home"]');
    await app.wait(() => app.q('.app').classList.contains('view-home'), 'back home');

    // open settings and configure custom provider
    app.click('.home-top [data-action="open-settings"]');
    await app.wait(() => app.q('#settings-panel'), 'settings modal');
    // compact provider picker exposes 20+ providers and per-provider model/version cards
    assert.ok(app.q('.provider-picker-btn'), 'provider picker available');
    app.click('[data-action="settings-toggle-providers"]');
    await app.wait(() => app.q('.provider-picker.open .provider-menu'), 'provider menu opens');
    assert.ok(app.q('input[data-change="settings-provider"][value="volcengine"]'), 'expanded provider listed');
    assert.ok(app.q('input[data-change="settings-provider"][value="gemini"]'), 'gemini compatible provider listed');
    const volcRadio = app.q('input[data-change="settings-provider"][value="volcengine"]');
    volcRadio.checked = true;
    volcRadio.dispatchEvent(new app.win.Event('change', { bubbles: true }));
    await app.wait(() => app.q('input[data-field="model"]') && app.q('input[data-field="model"]').value === 'doubao-seed-1-6-250615', 'provider switch resets model');
    assert.equal(app.qa('.model-option').length, 0, 'no preset model cards before API returns models');
    assert.ok(app.q('.field-count').textContent.includes('暂无返回模型'), 'model panel says nothing returned yet');
    const customRadio = app.q('input[data-change="settings-provider"][value="custom"]');
    assert.ok(customRadio, 'custom provider option visible in local build');
    customRadio.checked = true;
    customRadio.dispatchEvent(new app.win.Event('change', { bubbles: true }));
    await app.wait(() => app.q('input[data-field="baseUrl"]') && !app.q('input[data-field="baseUrl"]').hasAttribute('readonly'), 'custom base url editable');
    app.input('input[data-field="apiKey"]', 'sk-local-test');
    app.input('input[data-field="baseUrl"]', 'https://mock.example.com/v1');
    app.input('input[data-field="model"]', 'mock-model');
    app.click('[data-action="settings-test"]');
    await app.wait(() => app.text().includes('连接成功') && app.text().includes('延迟'), 'test connection ok');
    // fetched models should populate datalist
    assert.ok(app.q('#model-options option[value="mock-model-2"]'));
    assert.ok(proxyTargets.some((t) => t.target === 'https://mock.example.com/v1/models' && t.method === 'GET'));
    const fetchedCards = app.qa('.model-option');
    assert.equal(fetchedCards.length, 2, 'model cards come from API returned models');
    assert.ok(fetchedCards[0].textContent.includes('Mock Model'));
    assert.ok(fetchedCards[1].textContent.includes('Mock Model 2'));

    app.click('[data-action="settings-save"]');
    await app.wait(() => !app.q('#settings-panel'), 'settings closed');
    const snap1 = app.snapshot();
    assert.equal(snap1.settings.provider, 'custom');
    assert.equal(snap1.settings.apiKey, 'sk-local-test');
    assert.equal(snap1.settings.baseUrl, 'https://mock.example.com/v1');
    assert.equal(snap1.settings.model, 'mock-model');
    assert.equal(snap1.settings.apiStatus, 'verified');
    assert.equal(snap1.settings.rememberKeys, true);

    // send from hero
    app.input('#composer-input', '你好 boundlss');
    app.click('[data-action="hero-send"]');
    await app.wait(() => app.q('.app').classList.contains('view-chat'), 'chat view opened');
    await app.wait(() => app.text().includes('我是 mock 模型。') && !app.q('.msg-assistant.is-streaming'), 'assistant done', 5000);
    const chatCall = proxyTargets.find((t) => t.target.endsWith('/chat/completions') && t.body);
    assert.ok(chatCall, 'chat call proxied');
    assert.equal(chatCall.body.model, 'mock-model');
    assert.equal(chatCall.body.stream, true);
    assert.ok(chatCall.body.messages.some((m) => m.role === 'system' && m.content.includes('boundlss')));
    assert.ok(app.q('.msg-user .user-bubble').textContent.includes('你好 boundlss'));
    assert.ok(app.q('.msg-assistant .msg-content').textContent.includes('我是 mock 模型。'));
    assert.ok(app.q('.msg-assistant .reasoning-body').textContent.includes('思考中'));
    assert.ok(app.q('.msg-assistant .msg-usage').textContent.includes('21'));
    assert.ok(app.q('.chat-top .crumb-title').textContent.includes('你好 boundlss'));
    assert.ok(app.q('#inspector'));
    assert.ok(!app.q('.app').classList.contains('inspector-open'), 'task panel stays closed after sending');
    app.click('[data-action="toggle-inspector"]');
    await app.wait(() => app.q('.app').classList.contains('inspector-open'), 'task panel opens on click');
    app.click('.chat-top [data-action="toggle-inspector"]');
    await app.wait(() => !app.q('.app').classList.contains('inspector-open'), 'task panel closes on click');

    const snap2 = app.snapshot();
    assert.ok(snap2.activeSessionId);
    const sess = snap2.sessions[snap2.activeSessionId];
    assert.ok(sess);
    assert.equal(sess.messages.length, 2);
    assert.equal(sess.messages[0].content, '你好 boundlss');
    assert.ok(sess.messages[1].content.includes('我是 mock 模型。'));
    assert.equal(sess.messages[1].streaming, false);
    assert.equal(sess.usage.prompt, 21);
    assert.equal(snap2.usageTotals.prompt, 21);

    // settings in chat: switch data tab, disable rememberKeys -> snapshot strips key
    const openBtn = app.q('[data-action="open-settings"]');
    assert.ok(openBtn, 'settings button available in chat');
    openBtn.click();
    await app.wait(() => app.q('#settings-panel'), 'settings modal reopened');
    app.click('[data-action="settings-tab"][data-tab="data"]');
    await app.wait(() => app.q('input[data-field="rememberKeys"]'), 'data tab');
    assert.equal(app.q('input[data-field="rememberKeys"]').checked, true);
    const rk = app.q('input[data-change="settings-check"][data-field="rememberKeys"]');
    rk.checked = false;
    rk.dispatchEvent(new app.win.Event('change', { bubbles: true }));
    app.click('[data-action="settings-save"]');
    await app.wait(() => !app.q('#settings-panel'), 'settings closed 2');
    const snap3 = app.snapshot();
    assert.equal(snap3.settings.rememberKeys, false);
    assert.equal(snap3.settings.apiKey, '');
    assert.equal(snap3.settings.githubToken, '');
    // in-memory key still works this session: send second message without reload
    app.input('#composer-input', '第二条消息');
    app.click('[data-action="chat-send"]');
    await app.wait(() => app.qa('.msg-user').length === 2, 'second user msg');
    await app.wait(() => app.qa('.msg-assistant').length === 2 && !app.q('.msg-assistant.is-streaming'), 'second assistant done', 5000);
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }
});

test('local UI: GitHub search, paging, repo detail, pin to new chat, external link fallback', async () => {
  const router = makeRouter();
  let repoCalls = 0;
  const mkItem = (i) => ({
    id: i + 1,
    full_name: i === 0 ? 'modelcontextprotocol/servers' : `acme/repo-${i + 1}`,
    name: i === 0 ? 'servers' : `repo-${i + 1}`,
    owner: { login: i === 0 ? 'modelcontextprotocol' : 'acme' },
    description: `MCP server collection ${i + 1}`,
    stargazers_count: 1000 - i,
    forks_count: 100 + i,
    open_issues_count: i,
    language: 'TypeScript',
    topics: ['mcp', 'ai'],
    license: { spdx_id: 'MIT' },
    html_url: `https://github.com/${i === 0 ? 'modelcontextprotocol/servers' : `acme/repo-${i + 1}`}`,
    pushed_at: '2026-01-02T00:00:00Z',
    archived: false,
  });
  router.add(async (url, init) => {
    if (url.startsWith('https://api.github.com/search/repositories')) {
      const u = new URL(url);
      const page = Number(u.searchParams.get('page') || 1);
      const items = Array.from({ length: 8 }, (_, i) => mkItem((page - 1) * 8 + i));
      return json({ total_count: 12, incomplete_results: false, items }, { headers: { 'x-ratelimit-remaining': '9', 'x-ratelimit-limit': '10', 'x-ratelimit-reset': '1700000000' } });
    }
    if (url === 'https://api.github.com/repos/modelcontextprotocol/servers/readme') {
      return new NodeResponse('# MCP Servers\n\nA collection of reference implementations.', { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    if (url === 'https://api.github.com/repos/modelcontextprotocol/servers') {
      repoCalls++;
      return json(mkItem(0));
    }
    return null;
  });
  const app = await bootLocal({ fetchHandler: router.fn });
  try {
    app.click('.side-nav [data-action="go-view"][data-view="github"]');
    await app.wait(() => app.q('.gh-searchbar'), 'github view');
    app.input('#github-query', 'mcp');
    app.click('.gh-searchbar [data-action="github-search"]');
    await app.wait(() => app.qa('.gh-card').length === 8, 'search results');
    assert.ok(app.text().includes('modelcontextprotocol/servers'));
    assert.ok(app.text().includes('找到约 12 个仓库'));
    assert.ok(app.text().includes('剩余 9/10'));
    // next page enabled, go page 2
    const nextBtn = app.q('.gh-pager [data-action="github-page"][data-page="2"]');
    assert.ok(nextBtn && !nextBtn.disabled);
    nextBtn.click();
    await app.wait(() => app.qa('.gh-card').length === 8 && app.qa('.gh-card')[0].textContent.includes('repo-9'), 'page 2 results');
    // prev page back
    app.click('.gh-pager [data-action="github-page"][data-page="1"]');
    await app.wait(() => app.qa('.gh-card')[0]?.textContent.includes('modelcontextprotocol/servers'), 'page 1 again');

    // open repo detail
    const detailBtn = app.qa('.gh-card .gh-actions [data-action="github-repo-detail"]').find((b) => b.dataset.repo === 'modelcontextprotocol/servers');
    assert.ok(detailBtn);
    detailBtn.click();
    await app.wait(() => app.q('.modal-overlay[data-overlay="repo"]') && app.text().includes('A collection of reference implementations.'), 'repo detail modal');
    assert.ok(app.text().includes('README 摘要'));
    assert.ok(app.text().includes('Stars'));
    // pin repo from modal -> closes, opens chat, creates session with pinned context
    const pinBtn = app.q('.modal-overlay[data-overlay="repo"] [data-action="pin-repo"]');
    assert.ok(pinBtn);
    pinBtn.click();
    await app.wait(() => app.q('.app').classList.contains('view-chat') && !app.q('.modal-overlay'), 'pinned opens chat');
    await app.wait(() => app.q('#inspector') && app.q('#inspector').textContent.includes('modelcontextprotocol/servers'), 'inspector shows repo');
    assert.ok(app.q('.chat-composer .pin-count'), 'pin count shown');
    assert.ok(app.q('.msg-user, .chat-empty'), 'chat area ready');

    // external link opens via window.open success path
    app.click('.side-nav [data-action="go-view"][data-view="github"]');
    await app.wait(() => app.qa('.gh-card').length === 8, 'github view again');
    assert.ok(app.qa('.gh-card a[data-external-link]').length > 0);
    app.click(app.qa('.gh-card a[data-external-link]')[0]);
    await app.wait(() => app.opened.length === 1, 'window.open called');
    assert.match(app.opened[0], /^https:\/\/github\.com\//);
    // failure path: window.open returns null -> link modal
    app.win.open = () => null;
    app.click(app.qa('.gh-card a[data-external-link]')[0]);
    await app.wait(() => app.q('.modal-overlay[data-overlay="link"]'), 'link fallback modal');
    assert.ok(app.q('#link-fallback-text').value.startsWith('https://github.com/'));
    app.click('.modal-overlay[data-overlay="link"] [data-action="modal-close"]');
    await app.wait(() => !app.q('.modal-overlay'), 'link modal closed');

    // persisted snapshot has session with pinnedContext (debounced save)
    await app.wait(() => {
      const s = app.snapshot();
      if (!s) return false;
      const sess = Object.values(s.sessions || {}).find((x) => (x.pinnedContext || []).length > 0);
      return !!sess && sess.pinnedContext[0].content.includes('modelcontextprotocol/servers');
    }, 'pinned context persisted');
    assert.equal(repoCalls, 1, 'repo detail cached and not refetched on pin');
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }
});

test('local UI: skill/quick-task CRUD, slash menu, workspace create/save, file upload/remove, quick task run', async () => {
  const router = makeRouter();
  router.add(async (url) => {
    if (url.startsWith('/api/proxy?target=')) {
      const target = decodeURIComponent(url.split('target=')[1]);
      if (target.endsWith('/models')) return json({ data: [{ id: 'mock-model' }] });
      if (target.endsWith('/chat/completions')) return sse([{ choices: [{ delta: { content: 'ok' } }] }, { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }]);
    }
    return null;
  });
  const app = await bootLocal({ fetchHandler: router.fn });
  try {
    // skill create (skill management is hidden in 技能中枢 modal; plugin card keeps only its summary)
    app.click('.side-nav [data-action="go-view"][data-view="plugins"]');
    await app.wait(() => app.q('.view-plugins .native-plugin-card[data-native-plugin="skills"]'), 'skill hub card in plugins view');
    assert.equal(app.q('.view-plugins .skills-hub-panel'), null, 'skill management panel not inline on plugin page');
    app.click('.native-plugin-card[data-native-plugin="skills"] [data-action="skills-hub-open"]');
    await app.wait(() => app.q('.skills-hub-modal .skills-hub-panel'), 'skills hub modal opens');
    app.click('.skills-hub-modal [data-action="skill-new"]');
    await app.wait(() => app.q('#skill-name'), 'skill modal');
    app.input('#skill-name', '发布说明');
    app.input('[data-input="skill"][data-field="command"]', 'release-notes');
    app.input('[data-input="skill"][data-field="description"]', '根据变更生成发布说明');
    app.input('[data-input="skill"][data-field="prompt"]', '请根据以下变更生成发布说明：\n');
    app.click('[data-action="skill-save"]');
    await app.wait(() => !app.q('#skill-name') && app.qa('.skills-hub-modal .entity-card').some((c) => c.textContent.includes('发布说明') && c.textContent.includes('/release-notes')), 'skill card created and hub modal restored');
    // skill invalid duplicate command rejected
    app.click('.skills-hub-modal [data-action="skill-new"]');
    await app.wait(() => app.q('#skill-name'), 'skill modal 2');
    app.input('#skill-name', '重复');
    app.input('[data-input="skill"][data-field="command"]', '/release-notes');
    app.input('[data-input="skill"][data-field="prompt"]', 'x');
    app.click('[data-action="skill-save"]');
    await app.wait(() => app.text().includes('已被技能'), 'duplicate skill warning');
    assert.ok(app.q('.modal-overlay'), 'modal remains after invalid save');
    app.click('.modal-overlay [data-action="modal-close"]');
    await app.wait(() => !app.q('.modal-overlay'), 'modal closed');

    // quick task create
    app.click('.side-nav [data-action="go-view"][data-view="tasks"]');
    await app.wait(() => app.q('.qt-card'), 'tasks view');
    app.click('.page-head [data-action="quick-task-new"]');
    await app.wait(() => app.q('#qt-title'), 'qt modal');
    app.input('#qt-title', '竞品分析');
    app.input('[data-input="quick-task"][data-field="badge"]', '调研');
    app.input('[data-input="quick-task"][data-field="desc"]', '对比三个竞品');
    app.input('[data-input="quick-task"][data-field="prompt"]', '请对比以下三个竞品：\n');
    app.click('[data-action="quick-task-save"]');
    await app.wait(() => app.qa('.qt-card').some((c) => c.textContent.includes('竞品分析')), 'quick task card created');
    // run custom quick task -> opens chat with draft preset
    const myQt = app.qa('.qt-card').find((c) => c.textContent.includes('竞品分析'));
    myQt.querySelector('[data-action="quick-task-run"]').click();
    await app.wait(() => app.q('.app').classList.contains('view-chat'), 'quick task opens chat');
    assert.equal(app.q('#composer-input').value, '请对比以下三个竞品：');
    assert.equal(app.q('.composer-footnote'), null, 'chat disclaimer footnote removed');
    assert.ok(app.q('.chat-top .crumb-title').textContent.includes('竞品分析'));

    // new chat creates and activates a blank session without deleting the existing one
    const oldRows = app.qa('.session-row').length;
    assert.ok(!app.q('.new-chat-btn').classList.contains('btn-primary'), 'new chat button uses white style');
    app.click('.new-chat-btn[data-action="new-session"]');
    await app.wait(() => app.q('.mode-select-modal'), 'mode select appears before new session');
    app.click('.new-session-mode[data-mode="office"]');
    await app.wait(() => app.q('.app').classList.contains('view-chat') && app.q('.chat-top .crumb-title')?.textContent.includes('新会话'), 'new chat session created');
    assert.equal(app.qa('.session-row').length, oldRows + 1, 'session list grows');
    assert.ok(app.qa('.session-row').some((row) => row.textContent.includes('竞品分析')), 'old session preserved');
    assert.equal(app.q('.msg'), null);
    app.input('#composer-input', '/rel');
    await app.wait(() => app.q('#slash-menu') && app.q('#slash-menu').textContent.includes('发布说明'), 'slash menu visible');
    const composer = app.q('#composer-input');
    composer.dispatchEvent(new app.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await app.wait(() => app.q('#composer-input').value === '/release-notes ', 'slash applied');
    // slash no result hides menu
    app.input('#composer-input', '/nonexistent');
    await app.wait(() => !app.q('#slash-menu'), 'slash menu hidden when no match');

    // workspace create via sidebar +
    app.click('.side-workspaces [data-action="workspace-new-open"]');
    await app.wait(() => app.q('#workspace-new-name'), 'workspace modal');
    app.input('#workspace-new-name', '研究与资料');
    app.input('[data-input="workspace-new"][data-field="description"]', '存放调研资料');
    app.input('[data-input="workspace-new"][data-field="folderPath"]', 'D:\\Projects\\research');
    app.click('[data-action="workspace-create"]');
    await app.wait(() => app.q('.app').classList.contains('view-workspace') && app.q('.ws-detail [data-input="workspace"][data-field="name"]')?.value === '研究与资料', 'workspace view created');
    assert.equal(app.q('.ws-detail [data-input="workspace"][data-field="folderPath"]')?.value, 'D:\\Projects\\research', 'workspace folder path shown');
    // save workspace instructions
    app.input('[data-input="workspace"][data-field="instructions"]', '回答请引用工作区资料');
    app.click('[data-action="workspace-save"]');
    await app.wait(() => app.text().includes('工作区已保存'), 'workspace saved toast');

    // visual upload dropzone is a single clickable button with Doubao-style copy
    const uploadZone = app.q('#workspace-dropzone');
    assert.ok(uploadZone && uploadZone.tagName === 'BUTTON', 'workspace dropzone is a clickable button');
    assert.equal(uploadZone.dataset.action, 'attach-workspace-file', 'dropzone triggers the native file picker');
    assert.ok(uploadZone.textContent.includes('上传文件或图片'), 'dropzone has visual upload title');
    assert.ok(uploadZone.querySelector('.upload-chips'), 'dropzone shows supported file/image chips');

    // upload text file through #file-input
    const file = new app.win.File(['# 调研笔记\nboundlss 文件注入测试'], 'notes.md', { type: 'text/markdown' });
    const fileInput = app.q('#file-input');
    assert.ok(fileInput.getAttribute('accept').includes('.png'), 'file picker accepts png images');
    assert.ok(fileInput.getAttribute('accept').includes('image/jpeg'), 'file picker accepts jpeg images');
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    fileInput.dispatchEvent(new app.win.Event('change', { bubbles: true }));
    await app.wait(() => app.q('.file-item') && app.q('.file-item').textContent.includes('notes.md'), 'file uploaded');
    assert.ok(app.text().includes('1 个文件'), 'workspace counts text upload');
    // upload image through #file-input
    const pngBytes = Uint8Array.from(
      atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='),
      (c) => c.charCodeAt(0),
    );
    const img = new app.win.File([pngBytes], '参考图.png', { type: 'image/png' });
    const fiImg = app.q('#file-input');
    Object.defineProperty(fiImg, 'files', { value: [img], configurable: true });
    fiImg.dispatchEvent(new app.win.Event('change', { bubbles: true }));
    await app.wait(() => app.q('.file-item.is-image') && app.q('.file-item.is-image').textContent.includes('参考图.png'), 'image uploaded');
    assert.ok(app.q('.file-item.is-image .file-thumb'), 'image file shows thumbnail');
    assert.ok(app.q('.file-item.is-image .file-image-preview img'), 'image file has preview image');
    assert.ok(app.text().includes('图片'), 'image metadata shown');
    assert.ok(app.text().includes('2 个文件'), 'workspace counts text and image uploads');
    // unsupported binary file rejected
    const bin = new app.win.File([new Uint8Array([1, 2, 3])], 'archive.zip', { type: 'application/zip' });
    const fi2 = app.q('#file-input');
    Object.defineProperty(fi2, 'files', { value: [bin], configurable: true });
    fi2.dispatchEvent(new app.win.Event('change', { bubbles: true }));
    await app.wait(() => app.text().includes('不支持的文件类型'), 'unsupported file warning');
    assert.equal(app.qa('.file-item').length, 2);

    // snapshot holds file content & image data & skill & quick task after debounce
    await app.wait(() => {
      const s = app.snapshot();
      if (!s) return false;
      const ws = s.workspaces.find((w) => w.name === '研究与资料');
      return (
        ws &&
        ws.folderPath === 'D:\\Projects\\research' &&
        ws.folderName === 'research' &&
        (ws.files || []).some((f) => f.name === 'notes.md' && f.content.includes('boundlss 文件注入测试')) &&
        (ws.files || []).some((f) => f.name === '参考图.png' && f.kind === 'image' && String(f.dataUrl).startsWith('data:image/png;base64,')) &&
        ws.instructions.includes('引用工作区资料') &&
        s.skills.some((k) => k.command === 'release-notes') &&
        s.quickTasks.some((q) => q.title === '竞品分析')
      );
    }, 'workspace/file/image/skills persisted');

    // remove files
    app.click('.file-item.is-image [data-action="remove-workspace-file"]');
    await app.wait(() => !app.q('.file-item.is-image') && app.q('.file-item'), 'image removed');
    app.q('.file-item [data-action="remove-workspace-file"]').click();
    await app.wait(() => !app.q('.file-item'), 'file removed');
    assert.ok(app.text().includes('还没有资料文件'));

    // delete workspace directly from the sidebar trash button with confirm dialog
    const researchGroup = app.qa('.workspace-list .ws-group').find((g) => g.textContent.includes('研究与资料'));
    assert.ok(researchGroup, 'created workspace appears in sidebar');
    const wsDeleteBtn = researchGroup.querySelector('[data-action="workspace-delete-confirm"]');
    assert.ok(wsDeleteBtn, 'sidebar workspace delete button exists');
    wsDeleteBtn.click();
    await app.wait(() => app.q('.modal-overlay[data-overlay="confirm"]'), 'workspace delete confirm');
    app.click('[data-action="confirm-ok"]');
    await app.wait(() => !app.text().includes('研究与资料') && app.q('.app').classList.contains('view-home'), 'workspace deleted from sidebar');
    assert.equal(app.qa('.workspace-list .ws-group').length, 1, 'at least one workspace remains');

    // delete custom skill via confirm (inside hidden 技能中枢管理弹窗)
    app.click('.side-nav [data-action="go-view"][data-view="plugins"]');
    await app.wait(() => app.q('.view-plugins .native-plugin-card[data-native-plugin="skills"]'), 'plugins view again');
    app.click('.native-plugin-card[data-native-plugin="skills"] [data-action="skills-hub-open"]');
    await app.wait(() => app.qa('.skills-hub-modal .entity-card').some((c) => c.textContent.includes('发布说明')), 'skills hub modal again');
    const skillCard = app.qa('.skills-hub-modal .entity-card').find((c) => c.textContent.includes('发布说明'));
    skillCard.querySelector('[data-action="skill-delete-confirm"]').click();
    await app.wait(() => app.q('.modal-overlay[data-overlay="confirm"]'), 'skill delete confirm');
    app.click('[data-action="confirm-ok"]');
    await app.wait(() => app.q('.skills-hub-modal') && !app.qa('.skills-hub-modal .entity-card').some((c) => c.textContent.includes('发布说明')), 'skill deleted and hub modal restored');
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }
});

test('local UI: hydrate saved session without key, rememberKeys restore, reset excludes secrets', async () => {
  const storage = {};
  // Build a valid snapshot using the app itself? Easier: boot app with memory, configure, chat, then reuse localStorage from test 1 logic is isolated; here create snapshot via module-level import? Use a fresh boot and simple text flow.
  const router = makeRouter();
  router.add(async (url) => {
    if (url.startsWith('/api/proxy?target=')) {
      const target = decodeURIComponent(url.split('target=')[1]);
      if (target.endsWith('/models')) return json({ data: [{ id: 'mock-model' }] });
      if (target.endsWith('/chat/completions')) return sse([{ choices: [{ delta: { content: '持久化回复' } }] }, { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } }]);
    }
    return null;
  });
  let app1 = await bootLocal({ fetchHandler: router.fn });
  // configure + rememberKeys true then chat via UI
  app1.click('.home-top [data-action="open-settings"]');
  await app1.wait(() => app1.q('#settings-panel'), 'settings');
  const customRadio = app1.q('input[data-change="settings-provider"][value="custom"]');
  customRadio.checked = true;
  customRadio.dispatchEvent(new app1.win.Event('change', { bubbles: true }));
  await app1.wait(() => app1.q('input[data-field="baseUrl"]') && !app1.q('input[data-field="baseUrl"]').hasAttribute('readonly'), 'custom editable');
  app1.input('input[data-field="apiKey"]', 'sk-persist');
  app1.input('input[data-field="baseUrl"]', 'https://mock.example.com/v1');
  app1.input('input[data-field="model"]', 'mock-model');
  app1.click('[data-action="settings-save"]');
  await app1.wait(() => !app1.q('#settings-panel'), 'settings close');
  app1.input('#composer-input', '记住我');
  app1.click('[data-action="hero-send"]');
  await app1.wait(() => app1.text().includes('持久化回复') && !app1.q('.msg-assistant.is-streaming'), 'reply done', 5000);
  const snapWithKey = app1.snapshot();
  assert.equal(snapWithKey.settings.apiKey, 'sk-persist');
  assert.ok(snapWithKey.activeSessionId);
  const savedRaw = app1.win.localStorage.getItem('boundlss.state.v1');
  // close app1; also flush pagehide not needed since saveNow already wrote
  app1.dom.window.close();

  // reopen with stored snapshot
  const app2 = await bootLocal({ storage: { 'boundlss.state.v1': savedRaw }, fetchHandler: router.fn });
  try {
    assert.ok(app2.q('.app').classList.contains('view-chat'), 'restored to chat view');
    assert.ok(app2.q('.msg-user .user-bubble').textContent.includes('记住我'));
    assert.ok(app2.q('.msg-assistant .msg-content').textContent.includes('持久化回复'));
    assert.ok(app2.q('#inspector'));
    assert.ok(!app2.q('.app').classList.contains('inspector-open'), 'task panel remains closed by default after restore');
    // key restored from storage when rememberKeys true -> settings shows masked value? input value has key
    app2.click('[data-action="open-settings"]');
    await app2.wait(() => app2.q('#settings-panel'), 'settings on restored');
    assert.equal(app2.q('input[data-field="apiKey"]').value, 'sk-persist');
    assert.equal(app2.q('input[data-field="provider"]'), null);
    // close settings, test new session action via Ctrl+K? use button
    app2.click('[data-action="modal-close"]');
    await app2.wait(() => !app2.q('#settings-panel'), 'closed');
    app2.click('.sidebar [data-action="new-session"], [data-action="new-session"]');
    await app2.wait(() => app2.q('.mode-select-modal'), 'new session asks mode');
    app2.click('.new-session-mode[data-mode="office"]');
    await app2.wait(() => app2.q('.app').classList.contains('view-chat') && app2.q('.chat-top .crumb-title')?.textContent.includes('新会话'), 'new session creates chat');
    assert.ok(app2.q('#composer-input'));
    assert.ok(app2.qa('.session-row').some((row) => row.textContent.includes('记住我')), 'existing session kept after new session');

    // reset all data with confirm modal: cancel first, confirm second
    app2.click('.sidebar [data-action="open-settings"]');
    await app2.wait(() => app2.q('#settings-panel'), 'settings for reset');
    app2.click('[data-action="settings-tab"][data-tab="data"]');
    await app2.wait(() => app2.q('[data-action="reset-all-confirm"]'), 'data tab');
    app2.click('[data-action="reset-all-confirm"]');
    await app2.wait(() => app2.q('.modal-overlay[data-overlay="confirm"]'), 'confirm modal');
    // clicking overlay should NOT close confirm
    app2.q('.modal-overlay[data-overlay="confirm"]').click();
    await app2.sleep(30);
    assert.ok(app2.q('.modal-overlay[data-overlay="confirm"]'), 'confirm modal stays on overlay click');
    // cancel (closes modal stack), then reopen settings -> data -> confirm reset
    app2.click('.modal-overlay[data-overlay="confirm"] [data-action="modal-close"]');
    await app2.wait(() => !app2.q('.modal-overlay'), 'confirm closed');
    app2.click('.sidebar [data-action="open-settings"]');
    await app2.wait(() => app2.q('#settings-panel'), 'settings reopen for reset');
    app2.click('[data-action="settings-tab"][data-tab="data"]');
    await app2.wait(() => app2.q('[data-action="reset-all-confirm"]'), 'data tab again');
    app2.click('[data-action="reset-all-confirm"]');
    await app2.wait(() => app2.q('[data-action="confirm-ok"]'), 'confirm ok btn');
    app2.click('[data-action="confirm-ok"]');
    await app2.wait(() => !app2.q('.modal-overlay'), 'reset done');
    const freshSnap = app2.snapshot();
    assert.equal(freshSnap.settings.apiKey, '');
    assert.equal(freshSnap.settings.rememberKeys, true);
    assert.equal(freshSnap.sessions && Object.keys(freshSnap.sessions).length, 0);
    assert.equal(app2.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app2.errors.join('\n'));
  } finally {
    app2.dom.window.close();
  }
});

test('local UI: manual context compression, summary injection, standalone subagent + quote, backup export/fallback/import', async () => {
  const calls = [];
  const router = makeRouter();
  router.add(async (url, init) => {
    if (url.startsWith('/api/proxy?target=')) {
      const target = decodeURIComponent(url.split('target=')[1]);
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ target, body });
      if (target.endsWith('/models')) return json({ data: [{ id: 'mock-model' }] });
      if (target.endsWith('/chat/completions')) {
        const sys = String(body?.messages?.[0]?.content || '');
        if (sys.includes('你是 boundlss 的上下文压缩器')) {
          return sse([
            { choices: [{ delta: { content: JSON.stringify({ summary: '- 用户目标：验证上下文压缩\n- 已确认：boundlss 保留最近 2 条消息' }) } }] },
            { choices: [], usage: { prompt_tokens: 40, completion_tokens: 18 } },
          ]);
        }
        if (sys.includes('你是 boundlss 的子智能体')) {
          return sse([
            { choices: [{ delta: { content: 'MCP 生态调研结论：GitHub 上 MCP 仓库活跃，推荐关注 modelcontextprotocol/servers。' } }] },
            { choices: [], usage: { prompt_tokens: 33, completion_tokens: 22 } },
          ]);
        }
        const msgs = body?.messages || [];
        const lastUser = [...msgs].reverse().find((m) => m.role === 'user')?.content || '';
        return sse([
          { choices: [{ delta: { content: `回复：${lastUser} 的结论` } }] },
          { choices: [], usage: { prompt_tokens: 12, completion_tokens: 6 } },
        ]);
      }
    }
    return null;
  });
  const app = await bootLocal({ fetchHandler: router.fn });
  try {
    // configure provider
    app.click('.home-top [data-action="open-settings"]');
    await app.wait(() => app.q('#settings-panel'), 'settings open');
    const customRadio = app.q('input[data-change="settings-provider"][value="custom"]');
    customRadio.checked = true;
    customRadio.dispatchEvent(new app.win.Event('change', { bubbles: true }));
    await app.wait(() => app.q('input[data-field="baseUrl"]') && !app.q('input[data-field="baseUrl"]').hasAttribute('readonly'), 'custom editable');
    app.input('input[data-field="apiKey"]', 'sk-sub-test');
    app.input('input[data-field="baseUrl"]', 'https://mock.example.com/v1');
    app.input('input[data-field="model"]', 'mock-model');
    app.click('[data-action="settings-save"]');
    await app.wait(() => !app.q('#settings-panel'), 'settings saved');
    // configure generation: keepRecent=2, contextWindow=8192, threshold=0.5
    app.click('.home-top [data-action="open-settings"]');
    await app.wait(() => app.q('#settings-panel'), 'settings reopen');
    app.click('[data-action="settings-tab"][data-tab="generation"]');
    await app.wait(() => app.q('input[data-field="keepRecentMessages"]'), 'generation tab');
    app.input('input[data-field="keepRecentMessages"]', '2');
    app.input('input[data-field="compressThreshold"]', '0.5');
    const cw = app.q('select[data-field="contextWindow"]');
    assert.ok(cw, 'context window select');
    cw.value = '8192';
    cw.dispatchEvent(new app.win.Event('change', { bubbles: true }));
    app.click('[data-action="settings-save"]');
    await app.wait(() => !app.q('#settings-panel'), 'generation saved');
    const cfgSnap = app.snapshot();
    assert.equal(cfgSnap.settings.keepRecentMessages, 2);
    assert.equal(cfgSnap.settings.contextWindow, 8192);
    assert.equal(cfgSnap.settings.compressThreshold, 0.5);

    // two turns -> 4 messages
    app.input('#composer-input', '第一问');
    app.click('[data-action="hero-send"]');
    await app.wait(() => app.qa('.msg-assistant').length === 1 && !app.q('.msg-assistant.is-streaming'), 'turn 1 done');
    app.input('#composer-input', '第二问');
    app.click('[data-action="chat-send"]');
    await app.wait(() => app.qa('.msg-assistant').length === 2 && !app.q('.msg-assistant.is-streaming'), 'turn 2 done');
    assert.equal(app.qa('.msg-user').length, 2);
    assert.equal(app.qa('.msg-assistant').length, 2);

    // manual compression from inspector context tab
    app.click('[data-action="set-inspector-tab"][data-tab="context"]');
    await app.wait(() => app.q('[data-action="manual-compress"]'), 'context tab');
    const compressBtn = app.q('[data-action="manual-compress"]');
    assert.ok(!compressBtn.disabled, 'compress button enabled when compressible messages exist');
    assert.ok(app.q('#inspector').textContent.includes('可压缩较早消息'));
    compressBtn.click();
    await app.wait(() => app.q('.compress-event') && app.text().includes('上下文已手动压缩'), 'compression event shown');
    assert.ok(app.q('.compress-event').textContent.includes('模型摘要'));
    assert.ok(app.q('.compress-event .cmp-tokens').textContent.includes('tokens'));
    assert.ok(app.text().includes('用户目标：验证上下文压缩'));
    assert.ok(app.q('#inspector .insp-summary').textContent.includes('boundlss 保留最近 2 条消息'));
    // original messages remain visible in transcript
    assert.equal(app.qa('.msg-user').length, 2);
    assert.equal(app.qa('.msg-assistant').length, 2);
    const compressCall = calls.find((c) => String(c.body?.messages?.[0]?.content || '').includes('上下文压缩器'));
    assert.ok(compressCall, 'compressor model call made');
    assert.equal(compressCall.body.stream, true, 'compressor streams summary JSON');
    // snapshot has compression event and summary
    await app.wait(() => {
      const s = app.snapshot();
      if (!s) return false;
      const sess = s.sessions[s.activeSessionId];
      return sess && (sess.messages || []).some((m) => m.type === 'compression' && String(m.summary || '').includes('boundlss 保留最近 2 条消息'));
    }, 'compression persisted');

    // third turn: compressed context excludes old messages and injects cumulative summary
    const beforeThird = calls.length;
    app.input('#composer-input', '第三问');
    app.click('[data-action="chat-send"]');
    await app.wait(() => app.qa('.msg-assistant').length === 3 && !app.q('.msg-assistant.is-streaming'), 'turn 3 done');
    const thirdCall = calls.slice(beforeThird).find((c) => c.target.endsWith('/chat/completions') && (c.body?.messages || []).some((m) => m.role === 'user' && String(m.content || '').includes('第三问')));
    assert.ok(thirdCall, 'third turn call');
    const sentSystem = thirdCall.body.messages[0].content;
    assert.ok(sentSystem.includes('【此前对话的累计摘要】'), 'summary block injected');
    assert.ok(sentSystem.includes('boundlss 保留最近 2 条消息'));
    assert.ok(!thirdCall.body.messages.some((m) => String(m.content || '').includes('第一问')), 'covered old message not resent');
    assert.ok(thirdCall.body.messages.some((m) => String(m.content || '').includes('第二问')), 'recent message resent');
    assert.ok(thirdCall.body.messages.some((m) => String(m.content || '').includes('第三问')));

    // standalone subagent dispatch
    app.click('.side-nav [data-action="go-view"][data-view="subagents"]');
    await app.wait(() => app.q('.dispatch-card'), 'subagents page');
    app.input('#sub-role', '开源生态调研员');
    app.input('#sub-task', '分析 MCP 生态并给出结论');
    app.input('textarea[data-input="subagent"][data-field="context"]', '聚焦 GitHub 仓库');
    app.click('[data-action="subagent-dispatch"]');
    await app.wait(() => app.q('.subagent-page-card.status-done') && app.text().includes('已完成'), 'subagent done');
    const subCard = app.q('.subagent-page-card.status-done');
    assert.ok(subCard.textContent.includes('开源生态调研员'));
    assert.ok(subCard.textContent.includes('MCP 生态调研结论'));
    assert.ok(subCard.textContent.includes('手动派发'));
    assert.equal(calls.filter((c) => String(c.body?.messages?.[0]?.content || '').includes('你是 boundlss 的子智能体')).length, 1, 'subagent called model once');
    // quote subagent result into conversation
    const quoteBtn = subCard.querySelector('[data-action="quote-subagent"]');
    assert.ok(quoteBtn);
    app.click(quoteBtn);
    await app.wait(() => app.q('.app').classList.contains('view-chat') && app.q('#inspector').textContent.includes('子智能体结果'), 'quoted to chat');
    await app.wait(() => {
      const s = app.snapshot();
      if (!s) return false;
      const sess = s.sessions[s.activeSessionId];
      return (sess?.pinnedContext || []).some((p) => p.title.includes('开源生态调研员') && p.content.includes('MCP 生态调研结论'));
    }, 'subagent quote persisted');

    // backup export success path
    app.click('[data-action="open-settings"]');
    await app.wait(() => app.q('#settings-panel'), 'settings for backup');
    app.click('[data-action="settings-tab"][data-tab="data"]');
    await app.wait(() => app.q('[data-action="backup-export"]'), 'data tab');
    app.click('[data-action="backup-export"]');
    await app.wait(() => app.downloads.length === 1, 'backup download triggered');
    assert.match(app.downloads[0].download, /^boundlss-backup-\d{8}-\d{4}\.json$/);
    await app.wait(() => app.text().includes('已导出 JSON 备份'), 'export toast');

    // backup export fallback path: URL.createObjectURL throws -> export-text modal
    app.win.URL.createObjectURL = () => {
      throw new Error('createObjectURL blocked');
    };
    app.click('[data-action="backup-export"]');
    await app.wait(() => app.q('.modal-overlay[data-overlay="export-text"]') && app.q('#export-textarea'), 'export fallback modal');
    const exportedText = app.q('#export-textarea').value;
    assert.ok(!exportedText.includes('sk-sub-test'), 'backup excludes API key');
    const backup = JSON.parse(exportedText);
    assert.equal(backup.app, 'boundlss');
    assert.equal(backup.settings.apiKey, undefined);
    assert.equal(backup.settings.githubToken, undefined);
    assert.ok(Object.keys(backup.sessions).length >= 1);
    assert.ok(backup.kills === undefined);
    assert.equal(backup.subagents.length, 1);
    assert.ok(backup.subagents[0].result.includes('MCP 生态调研结论'));
    // close fallback modal, then invalid import shows error and keeps modal
    app.click('.modal-overlay[data-overlay="export-text"] [data-action="modal-close"]');
    await app.wait(() => !app.q('.modal-overlay'), 'export modal closed');
    app.click('[data-action="open-settings"]');
    await app.wait(() => app.q('#settings-panel'), 'settings reopen for import');
    app.click('[data-action="settings-tab"][data-tab="data"]');
    await app.wait(() => app.q('[data-action="import-text-open"]'), 'data tab import');
    app.click('[data-action="import-text-open"]');
    await app.wait(() => app.q('#import-textarea'), 'import modal');
    app.input('#import-textarea', '{ not valid json');
    app.click('[data-action="import-text-submit"]');
    await app.wait(() => app.text().includes('导入失败：不是有效的 JSON 内容'), 'invalid import warning');
    assert.ok(app.q('.modal-overlay[data-overlay="import-text"]'), 'import modal stays on invalid JSON');
    // valid import with extra workspace
    const imported = JSON.parse(exportedText);
    imported.workspaces.push({
      ...imported.workspaces[0],
      id: 'ws_imported_test',
      name: '导入工作区',
      description: '来自 JSON 备份',
      instructions: '导入后的工作区指令',
      files: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    app.input('#import-textarea', JSON.stringify(imported));
    app.click('[data-action="import-text-submit"]');
    await app.wait(() => !app.q('.modal-overlay') && app.q('.app').classList.contains('view-home'), 'valid import applied');
    assert.ok(app.text().includes('导入工作区'));
    await app.wait(() => {
      const s = app.snapshot();
      return s && s.workspaces.some((w) => w.id === 'ws_imported_test' && w.name === '导入工作区');
    }, 'imported workspace persisted');
    const afterImport = app.snapshot();
    assert.equal(afterImport.settings.apiKey, '', 'imported settings have no API key');
    assert.equal(afterImport.settings.rememberKeys, true);
    assert.ok(afterImport.skills.some((s) => s.builtin));
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }
});

test('local UI: stop generation and regenerate last reply', async () => {
  let mode = 'hang';
  let chatCalls = 0;
  const router = makeRouter();
  router.add(async (url, init) => {
    if (url.startsWith('/api/proxy?target=')) {
      const target = decodeURIComponent(url.split('target=')[1]);
      if (target.endsWith('/models')) return json({ data: [{ id: 'mock-model' }] });
      if (target.endsWith('/chat/completions')) {
        chatCalls++;
        if (mode === 'hang') {
          return await new Promise((resolve, reject) => {
            const sig = init.signal;
            const abort = () => {
              const e = new Error('The operation was aborted');
              e.name = 'AbortError';
              reject(e);
            };
            if (sig?.aborted) abort();
            else sig?.addEventListener('abort', abort, { once: true });
          });
        }
        return sse([
          { choices: [{ delta: { content: '重新生成的完整回复' } }] },
          { choices: [], usage: { prompt_tokens: 8, completion_tokens: 5 } },
        ]);
      }
    }
    return null;
  });
  const app = await bootLocal({ fetchHandler: router.fn });
  try {
    app.click('.home-top [data-action="open-settings"]');
    await app.wait(() => app.q('#settings-panel'), 'settings open');
    const customRadio = app.q('input[data-change="settings-provider"][value="custom"]');
    customRadio.checked = true;
    customRadio.dispatchEvent(new app.win.Event('change', { bubbles: true }));
    await app.wait(() => app.q('input[data-field="baseUrl"]') && !app.q('input[data-field="baseUrl"]').hasAttribute('readonly'), 'custom editable');
    app.input('input[data-field="apiKey"]', 'sk-stop-test');
    app.input('input[data-field="baseUrl"]', 'https://mock.example.com/v1');
    app.input('input[data-field="model"]', 'mock-model');
    app.click('[data-action="settings-save"]');
    await app.wait(() => !app.q('#settings-panel'), 'settings saved');

    app.input('#composer-input', '请开始生成');
    app.click('[data-action="hero-send"]');
    await app.wait(() => app.q('.app').classList.contains('view-chat') && app.q('[data-action="stop-generation"]') && app.q('.msg-assistant.is-streaming'), 'generating state visible');
    assert.ok(app.q('.msg-assistant.is-streaming'), 'assistant streaming');
    app.click('[data-action="stop-generation"]');
    await app.wait(() => app.q('.msg-stopped') && !app.q('.msg-assistant.is-streaming'), 'stopped shown');
    await app.wait(() => app.text().includes('已停止生成'), 'stop toast');
    assert.ok(app.q('.msg-stopped').textContent.includes('已停止生成'));
    assert.equal(app.q('[data-action="stop-generation"]'), null, 'send button restored');
    const stoppedSnap = app.snapshot();
    const stoppedSess = stoppedSnap.sessions[stoppedSnap.activeSessionId];
    assert.equal(stoppedSess.messages.length, 2);
    assert.equal(stoppedSess.messages[1].stopped, true);

    // regenerate last reply with normal response
    mode = 'normal';
    const regenBtn = app.q('[data-action="regenerate-last"]');
    assert.ok(regenBtn, 'regenerate button present after stop');
    app.click(regenBtn);
    await app.wait(() => app.q('.msg-assistant .msg-content')?.textContent.includes('重新生成的完整回复') && !app.q('.msg-assistant.is-streaming'), 'regenerated reply');
    assert.equal(app.qa('.msg-user').length, 1);
    assert.equal(app.qa('.msg-assistant').length, 1);
    assert.equal(chatCalls, 2, 'model called again for regenerate');
    await app.wait(() => {
      const s = app.snapshot();
      const sess = s?.sessions?.[s.activeSessionId];
      return sess && sess.messages.length === 2 && sess.messages[1].content.includes('重新生成的完整回复');
    }, 'regenerated content persisted');
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }
});

test('local UI: generation keeps running in background while navigating and starting another chat', async () => {
  const router = makeRouter();
  let firstAborted = false;
  router.add(async (url, init) => {
    if (url.startsWith('/api/proxy?target=')) {
      const target = decodeURIComponent(url.split('target=')[1]);
      if (target.endsWith('/models')) return json({ data: [{ id: 'mock-model' }] });
      if (target.endsWith('/chat/completions')) {
        const body = JSON.parse(init.body || '{}');
        const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === 'user');
        const text = typeof lastUser?.content === 'string' ? lastUser.content : '';
        if (text.includes('第一个任务')) {
          return await new Promise((resolve, reject) => {
            const abort = () => {
              firstAborted = true;
              const e = new Error('The operation was aborted');
              e.name = 'AbortError';
              reject(e);
            };
            if (init.signal?.aborted) abort();
            else init.signal?.addEventListener('abort', abort, { once: true });
          });
        }
        return sse([
          { choices: [{ delta: { content: '第二个任务完成' } }] },
          { choices: [], usage: { prompt_tokens: 8, completion_tokens: 5 } },
        ]);
      }
    }
    return null;
  });
  const app = await bootLocal({ fetchHandler: router.fn });
  try {
    app.click('.home-top [data-action="open-settings"]');
    await app.wait(() => app.q('#settings-panel'), 'settings open');
    const customRadio = app.q('input[data-change="settings-provider"][value="custom"]');
    customRadio.checked = true;
    customRadio.dispatchEvent(new app.win.Event('change', { bubbles: true }));
    await app.wait(() => app.q('input[data-field="baseUrl"]') && !app.q('input[data-field="baseUrl"]').hasAttribute('readonly'), 'custom editable');
    app.input('input[data-field="apiKey"]', 'sk-bg-test');
    app.input('input[data-field="baseUrl"]', 'https://mock.example.com/v1');
    app.input('input[data-field="model"]', 'mock-model');
    app.click('[data-action="settings-save"]');
    await app.wait(() => !app.q('#settings-panel'), 'settings saved');

    app.input('#composer-input', '第一个任务');
    app.click('[data-action="hero-send"]');
    await app.wait(() => app.q('.app').classList.contains('view-chat') && app.q('[data-action="stop-generation"]') && app.q('.msg-assistant.is-streaming'), 'first chat generating');
    assert.equal(app.qa('.session-row.is-running').length, 1, 'running indicator appears on session row');

    // Settings can open while generation continues; no blocking toast.
    app.click('.chat-top [data-action="open-settings"]');
    await app.wait(() => app.q('#settings-panel'), 'settings open during generation');
    assert.ok(app.q('.session-row.is-running'), 'background running marker remains under settings modal');
    app.click('.settings-modal [data-action="modal-close"]');
    await app.wait(() => !app.q('#settings-panel'), 'settings closed');

    // Home navigation and new chat are not locked while background generation runs.
    app.click('.brand[data-action="go-home"]');
    await app.wait(() => app.q('.app').classList.contains('view-home'), 'return home while generating');
    assert.ok(app.q('.session-row.is-running'), 'background running marker remains in sidebar');
    app.click('.new-chat-btn[data-action="new-session"]');
    await app.wait(() => app.q('.mode-select-modal'), 'mode select available while generating');
    app.click('.new-session-mode[data-mode="office"]');
    await app.wait(() => app.q('.app').classList.contains('view-chat') && app.q('.crumb-title')?.textContent.includes('新会话'), 'second chat opened');
    assert.equal(app.q('.msg-assistant.is-streaming'), null, 'new chat does not inherit streaming UI');
    assert.equal(app.q('[data-action="stop-generation"]'), null, 'other chat shows send instead of stop');
    assert.ok(app.q('[data-action="chat-send"]'), 'send available in non-generating session');
    assert.ok(app.q('.session-row.is-running'), 'first session still generating in background');

    // Send a second prompt while the first session is still generating.
    app.input('#composer-input', '第二个任务');
    app.click('[data-action="chat-send"]');
    await app.wait(() => app.text().includes('第二个任务完成') && !app.q('.msg-assistant.is-streaming'), 'second chat completes concurrently');
    assert.equal(firstAborted, false, 'first run did not abort');
    assert.ok(app.q('.session-row.is-running'), 'first session still marked running');

    // Switch back to the background session, see live output and stop it.
    app.click('.session-row.is-running');
    await app.wait(() => app.q('.msg-user')?.textContent.includes('第一个任务') && app.q('[data-action="stop-generation"]') && app.q('.msg-assistant.is-streaming'), 'background session resumes streaming view');
    app.click('[data-action="stop-generation"]');
    await app.wait(() => app.q('.msg-stopped') && app.q('[data-action="chat-send"]'), 'background session stopped');
    assert.equal(firstAborted, true, 'first run aborted on stop');
    assert.ok(!app.qa('.toast').some((t) => t.textContent.includes('请先停止当前回复再切换')), 'no navigation blocking toast shown');
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }
});

test('local UI: model picker follows live API catalog, reasoning level and team collaboration', async () => {
  const proxyTargets = [];
  let modelCalls = 0;
  const router = makeRouter();
  router.add(async (url, init) => {
    if (url.startsWith('/api/proxy?target=')) {
      const target = decodeURIComponent(url.split('target=')[1]);
      proxyTargets.push({ target, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
      if (target.endsWith('/models')) {
        modelCalls++;
        const data =
          modelCalls === 1
            ? [
                { id: 'text-embedding-3-small', created: 1766000000 },
                { id: 'deepseek-v4.1-flash', created: 1765728000 },
                { id: 'mock-model-2', created: 1750000000 },
              ]
            : [
                { id: 'deepseek-v4.1-flash', created: 1765728000 },
                { id: 'mock-model-2', created: 1750000000 },
                { id: 'mock-model-3', created: 1766400000 },
              ];
        return json({ data });
      }
      if (target.endsWith('/chat/completions')) {
        return sse([
          { choices: [{ delta: { content: '收到，模型切换成功。' } }] },
          { choices: [], usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } },
        ]);
      }
    }
    return null;
  });
  const app = await bootLocal({ fetchHandler: router.fn });
  try {
    // 1) Not connected: no preset / other-provider models are shown
    assert.ok(app.q('.model-pill'), 'model pill exists');
    assert.ok(app.q('.model-pill').textContent.includes('未接入模型'));
    app.click('.model-pill');
    await app.wait(() => app.q('.mp-main'), 'main model menu opens');
    assert.equal(app.qa('.mp-main .mp-row').length, 3, 'main panel has 3 rows');
    const mainText = app.q('.mp-main').textContent;
    assert.ok(mainText.includes('模型') && mainText.includes('推理等级') && mainText.includes('智能体团队协作'));
    assert.equal(app.qa('.mp-model-row').length, 0, 'no models listed before connecting');
    app.click('.mp-main [data-action="model-menu-view"][data-view="models"]');
    await app.wait(() => app.q('.mp-empty'), 'empty models view');
    const emptyText = app.q('.mp-empty').textContent;
    assert.ok(emptyText.includes('尚未接入模型'));
    assert.ok(!/DeepSeek-V3|GPT-4|Claude|Gemini/.test(emptyText), 'no unconnected provider presets shown');
    app.click('[data-action="model-menu-open-settings"]');
    await app.wait(() => app.q('#settings-panel') && !app.q('.model-popover'), 'settings opens from picker');

    // 2) Connect a custom OpenAI-compatible API and save
    const customRadio = app.q('input[data-change="settings-provider"][value="custom"]');
    customRadio.checked = true;
    customRadio.dispatchEvent(new app.win.Event('change', { bubbles: true }));
    await app.wait(() => app.q('input[data-field="baseUrl"]') && !app.q('input[data-field="baseUrl"]').hasAttribute('readonly'), 'custom editable');
    app.input('input[data-field="apiKey"]', 'sk-picker-test');
    app.input('input[data-field="baseUrl"]', 'https://mock.example.com/v1');
    app.input('input[data-field="model"]', 'mock-model-2');
    app.click('[data-action="settings-test"]');
    await app.wait(() => app.text().includes('连接成功'), 'connection test ok');
    assert.equal(modelCalls, 1);
    app.click('[data-action="settings-save"]');
    await app.wait(() => !app.q('#settings-panel'), 'settings saved');
    await app.wait(() => app.snapshot()?.settings?.modelCatalog?.length === 2, 'catalog persisted after save');
    const snapSaved = app.snapshot();
    assert.equal(snapSaved.settings.modelCatalogKey, 'custom|https://mock.example.com/v1');
    assert.equal(snapSaved.settings.modelCatalog[0].id, 'deepseek-v4.1-flash');
    assert.ok(snapSaved.settings.modelCatalog[0].created > 1e12, 'created timestamp persisted');

    // 3) Picker shows live API models with update badge and active check
    app.click('.model-pill');
    await app.wait(() => app.q('.mp-main'), 'main model menu reopens');
    assert.ok(app.q('.model-pill').textContent.includes('Mock Model 2'));
    assert.ok(app.q('.mp-badge'), 'date badge displayed in main row');
    assert.ok(app.q('.mp-main').textContent.includes('开启'), 'team collaboration on by default');
    app.click('.mp-main [data-action="model-menu-view"][data-view="models"]');
    await app.wait(() => app.qa('.mp-model-row').length === 2, 'live models listed, embedding filtered');
    const rows = app.qa('.mp-model-row');
    assert.ok(rows[0].textContent.includes('DeepSeek V4.1 Flash'));
    assert.ok(rows[0].querySelector('.mp-tag.is-latest'), 'newest model tagged');
    assert.match(rows[0].querySelector('.mp-tag').textContent.trim(), /^\d{4}$/, 'update version number tag');
    assert.ok(rows[1].classList.contains('active'), 'current model checked');
    assert.ok(rows[1].querySelector('svg'), 'active check icon');
    assert.ok(app.q('.mp-row-foot').textContent.includes('推理强度'));

    // 4) Reasoning level sub-view + selection
    app.click('.mp-row-foot');
    await app.wait(() => app.qa('.mp-reason-row').length === 4, 'reasoning levels listed');
    app.click('[data-action="model-menu-reasoning"][data-value="high"]');
    await app.wait(() => app.qa('.mp-model-row').length === 2, 'returns to models view');
    app.click('.mp-back[data-view="main"]');
    await app.wait(() => app.q('.mp-main'), 'back to main view');
    assert.ok(app.q('.mp-main').textContent.includes('Ultra'), 'reasoning row reflects high');
    assert.ok(app.q('.mp-main').textContent.includes('Mock Model 2'), 'main view reflects model');

    // 5) Manual refresh reloads latest API models
    app.click('.mp-main [data-action="model-menu-view"][data-view="models"]');
    await app.wait(() => app.q('.mp-icon-btn'), 'models view before refresh');
    app.click('.mp-icon-btn[data-action="model-menu-refresh"]');
    await app.wait(() => app.qa('.mp-model-row').length === 3, 'manual refresh updates catalog');
    assert.equal(modelCalls, 2);
    assert.ok(app.qa('.mp-model-row')[0].textContent.includes('Mock Model 3'), 'newest returned model first');

    // 6) Pick model, close popover, settings persisted
    app.click('.mp-model-row[data-model="deepseek-v4.1-flash"]');
    await app.wait(() => !app.q('.model-popover'), 'popover closes after pick');
    const pillText = app.q('.model-pill').textContent;
    assert.ok(pillText.includes('DeepSeek V4.1 Flash'));
    assert.ok(pillText.includes('Ultra'), 'pill shows reasoning level');
    await app.wait(() => app.snapshot()?.settings?.model === 'deepseek-v4.1-flash' && app.snapshot().settings.reasoningEffort === 'high', 'model and reasoning persisted');
    await app.wait(() => app.snapshot()?.settings?.modelCatalog?.length === 3, 'refreshed catalog persisted');
    assert.ok(app.q('.model-pill-tag'), 'pill shows date tag');

    // 7) Chat request carries selected model and reasoning_effort
    app.input('#composer-input', '测试模型选择');
    app.click('[data-action="hero-send"]');
    await app.wait(() => app.q('.app').classList.contains('view-chat'), 'chat opened');
    await app.wait(() => app.text().includes('收到，模型切换成功。') && !app.q('.msg-assistant.is-streaming'), 'assistant reply done', 5000);
    const chatCall = proxyTargets.filter((t) => t.target.endsWith('/chat/completions')).pop();
    assert.equal(chatCall.body.model, 'deepseek-v4.1-flash');
    assert.equal(chatCall.body.reasoning_effort, 'high');

    // 8) Team collaboration toggle in chat session + Esc closes menu
    app.click('.model-pill');
    await app.wait(() => app.q('.mp-main'), 'menu opens in chat');
    assert.ok(app.q('.mp-main').textContent.includes('开启'));
    app.click('[data-action="model-menu-toggle-team"]');
    await app.wait(() => app.q('.mp-main') && app.q('.mp-main').textContent.includes('关闭'), 'team collaboration toggled off');
    await app.wait(() => {
      const s = app.snapshot();
      const sess = s?.sessions?.[s.activeSessionId];
      return sess && sess.tools && sess.tools.subagents === false;
    }, 'session team toggle persisted');
    app.win.document.dispatchEvent(new app.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await app.wait(() => !app.q('.model-popover'), 'Esc closes model menu');
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }
});

test('local UI: model catalog auto-refreshes from configured API on boot', async () => {
  const proxyTargets = [];
  const router = makeRouter();
  router.add(async (url) => {
    if (url.startsWith('/api/proxy?target=')) {
      const target = decodeURIComponent(url.split('target=')[1]);
      proxyTargets.push({ target, method: 'GET' });
      if (target.endsWith('/models')) return json({ data: [{ id: 'auto-model-1', created: 1766500000 }, { id: 'auto-model-2', created: 1765000000 }] });
    }
    return null;
  });
  const saved = {
    app: 'boundlss',
    activeWorkspaceId: 'ws-default',
    workspaces: [{ id: 'ws-default', name: '默认工作区', files: [], instructions: '', createdAt: 1, updatedAt: 1 }],
    sessions: {},
    settings: {
      provider: 'custom',
      baseUrl: 'https://auto.example.com/v1',
      apiKey: 'sk-auto-test',
      model: 'auto-model-2',
      rememberKeys: true,
      modelCatalog: [],
      modelCatalogAt: 0,
      modelCatalogKey: '',
      reasoningEffort: 'auto',
    },
  };
  const app = await bootLocal({ storage: { 'boundlss.state.v1': JSON.stringify(saved) }, fetchHandler: router.fn });
  try {
    await app.wait(() => proxyTargets.some((t) => t.target === 'https://auto.example.com/v1/models' && t.method === 'GET'), 'boot auto refresh called /models', 3000);
    app.click('.model-pill');
    await app.wait(() => app.q('.mp-main'), 'menu open');
    app.click('.mp-main [data-action="model-menu-view"][data-view="models"]');
    await app.wait(() => app.qa('.mp-model-row').length >= 2, 'auto-fetched models displayed', 3000);
    const names = app.qa('.mp-model-row').map((r) => r.textContent);
    assert.ok(names[0].includes('Auto Model 1'), 'newest auto-fetched model first');
    assert.ok(names.some((n) => n.includes('Auto Model 2')));
    assert.ok(app.qa('.mp-model-row')[0].querySelector('.mp-tag'), 'version number badge shown for returned model');
    assert.ok(app.q('.mp-model-row.active'), 'configured model marked active');
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }
});

test('local UI: DeepSeek /models aliases show versioned model name and 1214 badge', async () => {
  const router = makeRouter();
  router.add(async (url) => {
    if (url.startsWith('/api/proxy?target=')) {
      const target = decodeURIComponent(url.split('target=')[1]);
      if (target.endsWith('/models')) return json({ data: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] });
    }
    return null;
  });
  const saved = {
    app: 'boundlss',
    activeWorkspaceId: 'ws-default',
    workspaces: [{ id: 'ws-default', name: '默认工作区', files: [], instructions: '', createdAt: 1, updatedAt: 1 }],
    sessions: {},
    settings: {
      provider: 'deepseek',
      apiKey: 'sk-deepseek-alias-test',
      model: 'deepseek-flash',
      rememberKeys: true,
      modelCatalog: [],
      modelCatalogAt: 0,
      modelCatalogKey: '',
      reasoningEffort: 'auto',
    },
  };
  const app = await bootLocal({ storage: { 'boundlss.state.v1': JSON.stringify(saved) }, fetchHandler: router.fn });
  try {
    await app.wait(() => app.q('.model-pill')?.textContent.includes('1214'), 'pill shows versioned DeepSeek model', 3000);
    const pillText = app.q('.model-pill').textContent;
    assert.ok(pillText.includes('DeepSeek V4.1 Flash'), 'alias resolved to real model name');
    assert.ok(pillText.includes('1214 更新'), 'pill shows release badge');
    app.click('.model-pill');
    await app.wait(() => app.q('.mp-main'), 'menu open');
    assert.ok(app.q('.mp-main').textContent.includes('DeepSeek-V4.1-Flash'), 'main row uses official hyphenated model code');
    assert.equal(app.q('.mp-badge').textContent.trim(), '1214');
    app.click('.mp-main [data-action="model-menu-view"][data-view="models"]');
    await app.wait(() => app.qa('.mp-model-row').length === 2, 'API models listed');
    const rows = app.qa('.mp-model-row').map((r) => r.textContent);
    assert.ok(rows[0].includes('DeepSeek V4.1 Flash') && rows[0].includes('1214'));
    assert.ok(rows[1].includes('DeepSeek V4 Pro') && rows[1].includes('0813'));
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }
});

test('local UI: mode chosen once on new session, folder picker bridge fills workspace path', async () => {
  const router = makeRouter();
  router.add(async (url) => {
    if (url.startsWith('/api/proxy?target=')) {
      const target = decodeURIComponent(url.split('target=')[1]);
      if (target.endsWith('/models')) return json({ data: [{ id: 'mode-test-model', created: 1766500000 }] });
      if (target.endsWith('/chat/completions')) return sse([{ choices: [{ delta: { content: '好的，开始。' } }] }]);
    }
    return null;
  });
  const saved = {
    app: 'boundlss',
    activeWorkspaceId: 'ws-default',
    workspaces: [{ id: 'ws-default', name: '默认工作区', files: [], instructions: '', createdAt: 1, updatedAt: 1 }],
    sessions: {},
    settings: {
      provider: 'custom',
      baseUrl: 'https://mode.example.com/v1',
      apiKey: 'sk-mode-test',
      model: 'mode-test-model',
      rememberKeys: true,
      modelCatalog: [],
      modelCatalogAt: 0,
      modelCatalogKey: '',
      reasoningEffort: 'auto',
    },
  };
  const app = await bootLocal({ storage: { 'boundlss.state.v1': JSON.stringify(saved) }, fetchHandler: router.fn });
  try {
    // Hero composer: old segmented control removed; DSH-style mode dropdown with descriptions and check.
    assert.equal(app.q('.seg-control'), null, 'old segmented mode control removed');
    assert.ok(app.q('.hero-composer .mode-picker'), 'hero mode picker present');
    assert.ok(app.q('.hero-composer .mode-picker-btn').textContent.includes('日常办公'));
    app.click('.hero-composer .mode-picker-btn');
    await app.wait(() => app.q('.hero-composer .mode-menu'), 'hero mode menu opens');
    const modeOpts = app.qa('.hero-composer .mode-option');
    assert.equal(modeOpts.length, 7, 'original two modes plus five DSH-style modes offered');
    assert.deepEqual(modeOpts.map((o) => o.dataset.mode), ['office', 'code', 'standard', 'chat', 'ptc', 'minimal', 'creative']);
    assert.equal(app.q('.hero-composer .mode-menu-sep'), null, 'no separator heading between presets and extra modes');
    assert.ok(!app.q('.hero-composer .mode-menu').textContent.includes('更多模式'), 'mode menu shows a clean flat list');
    assert.ok(app.q('.hero-composer .mode-option small').textContent.length > 8, 'mode option has description');
    assert.ok(app.q('.hero-composer .mode-option.active svg'), 'current mode checked');
    app.click('.hero-composer .mode-option[data-mode="minimal"]');
    await app.wait(() => app.q('.hero-composer .mode-picker-btn').textContent.includes('极简模式') && !app.q('.mode-menu'), 'new minimal mode switches');
    await app.wait(() => app.snapshot()?.heroMode === 'minimal', 'new mode persisted to state');
    app.click('.hero-composer .mode-picker-btn');
    await app.wait(() => app.q('.hero-composer .mode-menu'), 'hero mode menu reopens');
    app.click('.hero-composer .mode-option[data-mode="code"]');
    await app.wait(() => app.q('.hero-composer .mode-picker-btn').textContent.includes('代码开发') && !app.q('.mode-menu'), 'hero mode switched');

    // Clicking new chat forces a one-time mode choice before any session is created.
    app.click('.new-chat-btn');
    await app.wait(() => app.q('.mode-select-modal'), 'mode select modal opens');
    const forcedOpts = app.qa('.new-session-mode');
    assert.equal(forcedOpts.length, 7, 'seven forced mode options');
    assert.deepEqual(forcedOpts.map((o) => o.dataset.mode), ['office', 'code', 'standard', 'chat', 'ptc', 'minimal', 'creative']);
    assert.ok(app.q('.mode-select-note').textContent.includes('不可更改'), 'modal explains mode is locked');
    assert.equal(app.q('.mode-select-modal [data-action="modal-close"]'), null, 'mandatory modal has no skip/close button');
    assert.equal(app.q('.app').classList.contains('view-home'), true, 'session not created before choosing mode');

    app.click('.new-session-mode[data-mode="office"]');
    await app.wait(() => app.q('.app').classList.contains('view-chat') && app.q('.chat-mode-badge'), 'new chat created after choosing mode');
    assert.equal(app.q('.chat-top .seg-control'), null, 'old mode segmented control removed from chat topbar');
    assert.equal(app.q('.chat-composer .mode-picker'), null, 'mode is not selectable in chat composer');
    assert.equal(app.q('.chat-mode-badge').tagName, 'SPAN', 'chat mode badge is non-interactive');
    assert.ok(app.q('.chat-mode-badge').textContent.includes('日常办公'));

    // Conversation runs in the chosen mode and mode cannot be changed afterwards.
    app.input('#composer-input', '写一段说明');
    app.click('[data-action="chat-send"]');
    await app.wait(() => app.text().includes('好的，开始。') && !app.q('.msg-assistant.is-streaming'), 'assistant reply done');
    await app.wait(() => {
      const s = app.snapshot();
      return s?.sessions?.[s.activeSessionId]?.mode === 'office';
    }, 'session mode persisted');
    const s1 = app.snapshot();
    const firstSession = s1.sessions[s1.activeSessionId];
    assert.ok(firstSession.messages.length >= 2);
    assert.equal(app.q('[data-action="set-session-mode"]'), null, 'no mode switch action after creation');

    // Next new session asks for mode again; previous conversation is kept.
    app.click('.new-chat-btn');
    await app.wait(() => app.q('.mode-select-modal'), 'mode modal opens for next session');
    app.click('.new-session-mode[data-mode="code"]');
    await app.wait(() => app.q('.app').classList.contains('view-chat') && app.q('.chat-mode-badge')?.textContent.includes('代码开发'), 'second session uses chosen code mode');
    await app.wait(() => Object.keys(app.snapshot().sessions).length === 2, 'new conversation created');
    assert.ok(app.snapshot().sessions[firstSession.id].messages.length >= 2, 'previous conversation preserved');

    // Native pick-folder bridge: click 选择文件夹 sends WebView2 message and result populates path + name.
    const posted = [];
    app.win.chrome = {
      webview: {
        postMessage(raw) {
          const msg = JSON.parse(raw);
          posted.push(msg);
          app.win.setTimeout(() => {
            app.win.dispatchEvent(new app.win.MessageEvent('message', { data: { type: 'pick-folder-result', requestId: msg.requestId, canceled: false, path: 'D:\\Work\\Docs' } }));
          }, 0);
        },
      },
    };
    app.click('.side-workspaces [data-action="workspace-new-open"]');
    await app.wait(() => app.q('.modal [data-action="workspace-pick-folder"]'), 'workspace modal folder button');
    app.click('[data-action="workspace-pick-folder"]');
    await app.wait(() => app.q('#workspace-new-folder')?.value === 'D:\\Work\\Docs', 'folder path filled from native dialog');
    assert.equal(posted.length, 1);
    assert.equal(posted[0].type, 'pick-folder');
    assert.equal(app.q('#workspace-new-name').value, 'Docs', 'workspace name inferred from folder');
    app.click('[data-action="workspace-create"]');
    await app.wait(() => app.q('.app').classList.contains('view-workspace'), 'workspace created');
    await app.wait(() => (app.snapshot()?.workspaces || []).some((w) => w.name === 'Docs'), 'workspace persisted');
    const ws = app.snapshot().workspaces.find((w) => w.name === 'Docs');
    assert.equal(ws.folderPath, 'D:\\Work\\Docs');
    assert.equal(ws.folderName, 'Docs');
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }
});

test('local UI: background color wheel studio previews, cancels, saves and persists', async () => {
  const app = await bootLocal();
  try {
    assert.ok(app.q('.home-top [data-action="open-bg-studio"]'), 'home header exposes palette quick entry');
    app.click('.home-top [data-action="open-bg-studio"]');
    await app.wait(() => app.q('#appearance-panel'), 'appearance panel opens');
    assert.equal(app.qa('.bg-preset').length, 10, 'ten curated atmosphere presets');
    assert.ok(app.q('.bg-preset.active[data-color="#FB923C"]'), 'peach starts selected as the base default');
    assert.equal(app.q('#bg-hex-input').value, 'FB923C', 'default hex is peach');
    assert.ok(app.doc.documentElement.classList.contains('bg-themed'), 'default theme is the peach atmosphere');
    assert.equal(app.q('#bg-intensity').value, '50', 'base default intensity is 50%');
    assert.equal(app.q('#bg-strength-value').textContent, '50%');
    assert.equal(app.q('#bg-dialog-tint').value, '100', 'base default dialog tint is 100%');
    assert.equal(app.q('#bg-dialog-value').textContent, '100%');
    assert.equal(app.q('#bg-bubble-tint').value, '100', 'base default bubble tint is 100%');
    assert.equal(app.q('#bg-bubble-value').textContent, '100%');
    assert.equal(app.q('[data-action="bg-reset"]').textContent, '恢复默认');

    app.click('.bg-preset[data-color="#3B82F6"]');
    assert.ok(app.q('.bg-preset[data-color="#3B82F6"]').classList.contains('active'));
    assert.equal(app.q('#bg-hex-input').value, '3B82F6');
    assert.equal(app.q('#bg-color-name').textContent, '极光蓝');
    assert.ok(app.doc.documentElement.classList.contains('bg-themed'), 'preset applies live preview immediately');
    assert.match(app.doc.documentElement.style.getPropertyValue('--canvas-bg'), /^#[0-9A-F]{6}$/);
    const themedAccent = app.doc.documentElement.style.getPropertyValue('--accent');
    assert.match(themedAccent, /^#[0-9A-F]{6}$/);
    assert.notEqual(themedAccent, '#2563EB', 'blue accents, borders and buttons follow the wheel hue');
    assert.match(app.doc.documentElement.style.getPropertyValue('--accent-soft'), /^#[0-9A-F]{6}$/);
    assert.match(app.doc.documentElement.style.getPropertyValue('--selected'), /^#[0-9A-F]{6}$/);
    assert.match(app.doc.documentElement.style.getPropertyValue('--menu-bg'), /^#[0-9A-F]{6}$/);
    assert.ok(app.doc.documentElement.style.getPropertyValue('--menu-border').startsWith('rgba('));
    assert.ok(app.q('#bg-preview').style.getPropertyValue('--prev-canvas'), 'mini preview gets live canvas color');
    assert.equal(app.q('#bg-dialog-tint').value, '100', 'dialog tint slider starts at default strength');
    assert.equal(app.q('#bg-dialog-value').textContent, '100%');
    const defaultDialogBg = app.doc.documentElement.style.getPropertyValue('--composer-bg');
    assert.match(defaultDialogBg, /^#[0-9A-F]{6}$/);
    assert.notEqual(defaultDialogBg, '#FFFFFF', 'composer interior follows the selected wheel hue');
    assert.equal(app.q('#bg-preview').style.getPropertyValue('--prev-composer'), defaultDialogBg, 'mini preview composer uses the same dialog color');
    app.input('#bg-dialog-tint', '0');
    assert.equal(app.q('#bg-dialog-value').textContent, '纯白');
    assert.equal(app.doc.documentElement.style.getPropertyValue('--composer-bg'), '#FFFFFF', 'dialog tint 0 restores pure white composer');
    app.input('#bg-dialog-tint', '78');
    assert.equal(app.q('#bg-dialog-value').textContent, '78%');
    assert.notEqual(app.doc.documentElement.style.getPropertyValue('--composer-bg'), defaultDialogBg, 'dragging dialog tint deepens the composer color');
    assert.equal(app.q('#bg-bubble-tint').value, '100', 'bubble tint slider starts at default strength');
    assert.equal(app.q('#bg-bubble-value').textContent, '100%');
    const defaultBubbleBg = app.doc.documentElement.style.getPropertyValue('--bubble-bg');
    assert.match(defaultBubbleBg, /^#[0-9A-F]{6}$/);
    assert.notEqual(defaultBubbleBg, '#EEF3FF', 'user bubble follows the selected wheel hue');
    assert.notEqual(defaultBubbleBg, app.doc.documentElement.style.getPropertyValue('--canvas-bg'), 'user bubble stands out from the canvas');
    assert.match(app.doc.documentElement.style.getPropertyValue('--bubble-text'), /^#[0-9A-F]{6}$/);
    assert.equal(app.q('#bg-preview').style.getPropertyValue('--prev-bubble'), defaultBubbleBg, 'mini preview bubble uses the same bubble color');
    app.input('#bg-bubble-tint', '0');
    assert.equal(app.q('#bg-bubble-value').textContent, '纯白');
    assert.equal(app.doc.documentElement.style.getPropertyValue('--bubble-bg'), '#FFFFFF', 'bubble tint 0 restores pure white bubble');
    app.input('#bg-bubble-tint', '78');
    assert.equal(app.q('#bg-bubble-value').textContent, '78%');
    assert.notEqual(app.doc.documentElement.style.getPropertyValue('--bubble-bg'), defaultBubbleBg, 'dragging bubble tint deepens the bubble color');

    app.input('#bg-intensity', '80');
    assert.equal(app.q('#bg-strength-value').textContent, '80%');
    const strongCanvas = app.doc.documentElement.style.getPropertyValue('--canvas-bg');
    app.input('#bg-intensity', '40');
    assert.notEqual(app.doc.documentElement.style.getPropertyValue('--canvas-bg'), strongCanvas, 'intensity changes backdrop strength');

    app.change('#bg-hex-input', '14b8a6');
    assert.equal(app.q('#bg-hex-input').value, '14B8A6');
    assert.equal(app.q('#bg-color-name').textContent, '薄荷青');
    assert.ok(app.q('.bg-preset[data-color="#14B8A6"]').classList.contains('active'));

    app.click('.modal [data-action="modal-close"]');
    await app.wait(() => !app.q('#appearance-panel'), 'appearance modal closes');
    assert.ok(app.doc.documentElement.classList.contains('bg-themed'), 'cancel restores saved default peach background');
    assert.equal(app.snapshot()?.settings?.bgColor ?? '#FB923C', '#FB923C', 'cancel does not persist bg color');
    assert.notEqual(app.snapshot()?.settings?.bgColor, '#14B8A6', 'cancel drops the drafted teal color');
    assert.equal(app.snapshot()?.settings?.bgIntensity ?? 50, 50);
    assert.equal(app.snapshot()?.settings?.bgDialogTint ?? 100, 100);
    assert.equal(app.snapshot()?.settings?.bgBubbleTint ?? 100, 100);

    app.click('.home-top [data-action="open-bg-studio"]');
    await app.wait(() => app.q('#appearance-panel'), 'appearance panel reopens');
    app.click('.bg-preset[data-color=""]');
    assert.ok(!app.doc.documentElement.classList.contains('bg-themed'), 'plain white preset still gives a pure white preview');
    assert.equal(app.q('#bg-hex-input').value, 'FFFFFF');
    assert.equal(app.q('#bg-color-name').textContent, '素白');
    app.click('[data-action="bg-reset"]');
    assert.ok(app.doc.documentElement.classList.contains('bg-themed'), 'restore default returns to the peach preview');
    assert.ok(app.q('.bg-preset.active[data-color="#FB923C"]'), 'restore default selects peach');
    assert.equal(app.q('#bg-intensity').value, '50');
    assert.equal(app.q('#bg-dialog-tint').value, '100');
    assert.equal(app.q('#bg-bubble-tint').value, '100');
    const wheel = app.q('#bg-wheel');
    const beforeNudge = app.q('#bg-hex-input').value;
    wheel.dispatchEvent(new app.win.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    assert.ok(app.doc.documentElement.classList.contains('bg-themed'), 'keyboard nudging wheel keeps a themed color');
    assert.notEqual(app.q('#bg-hex-input').value, beforeNudge, 'keyboard nudging wheel changes the picked color');
    assert.notEqual(app.q('#bg-hex-input').value, 'FFFFFF');

    Object.defineProperty(wheel, 'getBoundingClientRect', { configurable: true, value: () => ({ left: 100, top: 100, width: 164, height: 164, right: 264, bottom: 264 }) });
    wheel.dispatchEvent(new app.win.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: 264, clientY: 182 }));
    app.win.dispatchEvent(new app.win.MouseEvent('mouseup', { bubbles: true }));
    assert.equal(app.q('.bg-preset.active'), null, 'custom wheel color clears preset selection');
    assert.equal(app.q('#bg-color-name').textContent, '自定义');

    app.click('.bg-preset[data-color="#EC4899"]');
    app.input('#bg-intensity', '64');
    app.input('#bg-dialog-tint', '73');
    const savedDialogBg = app.doc.documentElement.style.getPropertyValue('--composer-bg');
    assert.notEqual(savedDialogBg, '#FFFFFF');
    app.input('#bg-bubble-tint', '71');
    const savedBubbleBg = app.doc.documentElement.style.getPropertyValue('--bubble-bg');
    assert.notEqual(savedBubbleBg, '#FFFFFF');
    const savedAccent = app.doc.documentElement.style.getPropertyValue('--accent');
    assert.match(savedAccent, /^#[0-9A-F]{6}$/);
    assert.notEqual(savedAccent, themedAccent, 'switching presets recolors the accent family');
    app.click('[data-action="settings-save"]');
    await app.wait(() => !app.q('#appearance-panel'), 'appearance settings saved');
    assert.ok(app.doc.documentElement.classList.contains('bg-themed'));
    assert.equal(app.doc.documentElement.style.getPropertyValue('--composer-bg'), savedDialogBg, 'saved dialog color stays applied after closing settings');
    assert.equal(app.doc.documentElement.style.getPropertyValue('--bubble-bg'), savedBubbleBg, 'saved bubble color stays applied after closing settings');
    assert.match(app.doc.documentElement.style.getPropertyValue('--accent'), /^#[0-9A-F]{6}$/);
    assert.equal(app.doc.documentElement.style.getPropertyValue('--accent'), savedAccent, 'saved accent family stays applied after closing settings');
    assert.ok(app.q('.home-top .bg-trigger.has-theme'), 'saved theme marks quick trigger');
    await app.wait(() => app.snapshot()?.settings?.bgColor === '#EC4899', 'background color persisted');
    assert.equal(app.snapshot().settings.bgIntensity, 64);
    assert.equal(app.snapshot().settings.bgDialogTint, 73);
    assert.equal(app.snapshot().settings.bgBubbleTint, 71);

    app.click('.home-top [data-action="open-bg-studio"]');
    await app.wait(() => app.q('#appearance-panel'), 'appearance panel opens again');
    app.click('[data-action="bg-reset"]');
    assert.ok(app.doc.documentElement.classList.contains('bg-themed'), 'restore default keeps the peach theme preview');
    assert.ok(app.q('.bg-preset.active[data-color="#FB923C"]'), 'restore default switches back to peach');
    assert.equal(app.q('#bg-hex-input').value, 'FB923C');
    assert.equal(app.q('#bg-intensity').value, '50', 'restore default resets intensity to 50%');
    assert.equal(app.q('#bg-dialog-tint').value, '100', 'restore default resets dialog tint to 100%');
    assert.equal(app.q('#bg-bubble-tint').value, '100', 'restore default resets bubble tint to 100%');
    assert.match(app.doc.documentElement.style.getPropertyValue('--composer-bg'), /^#[0-9A-F]{6}$/);
    assert.match(app.doc.documentElement.style.getPropertyValue('--bubble-bg'), /^#[0-9A-F]{6}$/);
    assert.match(app.doc.documentElement.style.getPropertyValue('--accent'), /^#[0-9A-F]{6}$/);
    assert.match(app.doc.documentElement.style.getPropertyValue('--menu-bg'), /^#[0-9A-F]{6}$/);
    assert.match(app.doc.documentElement.style.getPropertyValue('--selected'), /^#[0-9A-F]{6}$/);
    app.click('[data-action="settings-save"]');
    await app.wait(() => !app.q('#appearance-panel'), 'reset saved');
    await app.wait(() => app.snapshot()?.settings?.bgColor === '#FB923C', 'reset persisted');
    assert.equal(app.snapshot().settings.bgIntensity, 50);
    assert.equal(app.snapshot().settings.bgDialogTint, 100);
    assert.equal(app.snapshot().settings.bgBubbleTint, 100);
    assert.ok(app.doc.documentElement.classList.contains('bg-themed'));
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }
});

test('local UI: quote a previous message and show it in composer and sent user bubble', async () => {
  const router = makeRouter();
  const chatBodies = [];
  let chatCount = 0;
  router.add(async (url, init) => {
    if (url.startsWith('/api/proxy?target=')) {
      const target = decodeURIComponent(url.split('target=')[1]);
      if (target.endsWith('/models')) return json({ data: [{ id: 'quote-test-model' }] });
      if (target.endsWith('/chat/completions')) {
        chatBodies.push(JSON.parse(init.body));
        chatCount++;
        const text = chatCount === 1
          ? '**思考链** 1. 上一条失败发生在 17:17:00，本机进程已重启。\n\n**结论** 已定位。'
          : '好的，继续处理。';
        return sse([{ choices: [{ delta: { content: text } }] }, { choices: [], usage: { prompt_tokens: 8, completion_tokens: 4 } }]);
      }
    }
    return null;
  });
  const saved = {
    app: 'boundlss',
    activeWorkspaceId: 'ws-default',
    workspaces: [{ id: 'ws-default', name: '默认工作区', files: [], instructions: '', createdAt: 1, updatedAt: 1 }],
    sessions: {},
    settings: {
      provider: 'custom',
      baseUrl: 'https://quote.example.com/v1',
      apiKey: 'sk-quote-test',
      model: 'quote-test-model',
      rememberKeys: true,
      modelCatalog: [],
      modelCatalogAt: 0,
      modelCatalogKey: '',
      reasoningEffort: 'auto',
    },
  };
  const app = await bootLocal({ storage: { 'boundlss.state.v1': JSON.stringify(saved) }, fetchHandler: router.fn });
  try {
    app.input('#composer-input', '查一下失败原因');
    app.click('[data-action="hero-send"]');
    await app.wait(() => app.text().includes('已定位') && !app.q('.msg-assistant.is-streaming'), 'first reply done');

    const quoteBtn = app.q('.msg-assistant [data-action="quote-msg"]');
    assert.ok(quoteBtn, 'assistant message exposes quote action');
    app.click(quoteBtn);
    await app.wait(() => app.q('.quote-draft'), 'quote preview appears in composer');
    assert.ok(app.q('.quote-draft-label').textContent.includes('boundlss'));
    assert.ok(app.q('.quote-draft-text').textContent.includes('上一条失败发生在 17:17:00'));

    app.input('#composer-input', '继续');
    app.click('[data-action="chat-send"]');
    await app.wait(() => app.text().includes('好的，继续处理。') && !app.q('.msg-assistant.is-streaming') && !app.q('.quote-draft'), 'quoted turn done');

    const userMsgs = app.qa('.msg-user');
    const lastUser = userMsgs[userMsgs.length - 1];
    assert.ok(lastUser.querySelector('.user-bubble').textContent.includes('继续'));
    assert.ok(lastUser.querySelector('.user-quote'), 'sent user bubble shows quoted excerpt');
    assert.ok(lastUser.querySelector('.user-quote').textContent.includes('上一条失败发生在 17:17:00'));
    assert.equal(userMsgs[0].querySelector('.user-quote'), null, 'unquoted message has no quote block');

    const sentUser = chatBodies[chatBodies.length - 1].messages.filter((m) => m.role === 'user').pop();
    assert.ok(sentUser.content.includes('【引用消息 · boundlss】'));
    assert.ok(sentUser.content.includes('上一条失败发生在 17:17:00'));
    assert.ok(sentUser.content.endsWith('继续'));

    await app.wait(() => {
      const snap = app.snapshot();
      const s = snap?.sessions?.[snap.activeSessionId];
      const m = s?.messages?.filter((x) => x.type === 'user').pop();
      return m?.quote?.text?.includes('上一条失败发生在 17:17:00');
    }, 'quote snapshot persisted');

    const ticks = app.qa('.chat-timeline .chat-tick');
    assert.equal(ticks.length, 2, 'chat timeline has one tick per conversation turn');
    assert.ok(ticks[ticks.length - 1].classList.contains('active'), 'latest turn tick is active');
    const firstWrap = ticks[0].closest('.chat-tick-wrap');
    assert.ok(firstWrap.querySelector('.chat-tick-pop-title').textContent.includes('查一下失败原因'), 'tick preview shows user question');
    assert.ok(firstWrap.querySelector('.chat-tick-pop-body').textContent.includes('上一条失败发生在 17:17:00'), 'tick preview shows assistant reply');
    assert.ok(app.q('.chat-timeline-scroller'), 'turn rail keeps marks in an inner scroller');
    const preview = app.q('.chat-timeline-preview');
    assert.ok(preview && preview.hidden, 'shared DSH-style preview starts hidden');
    ticks[0].dispatchEvent(new app.win.MouseEvent('mouseover', { bubbles: true }));
    assert.ok(app.q('.chat-timeline').classList.contains('preview-open'), 'hovering a turn mark opens the shared preview');
    assert.equal(preview.hidden, false);
    assert.ok(preview.querySelector('.chat-tick-pop-title').textContent.includes('查一下失败原因'));
    assert.ok(preview.querySelector('.chat-tick-pop-body').textContent.includes('上一条失败发生在 17:17:00'));
    ticks[0].dispatchEvent(new app.win.MouseEvent('mouseout', { bubbles: true, relatedTarget: app.q('.chat-thread') }));
    assert.ok(!app.q('.chat-timeline').classList.contains('preview-open'), 'leaving the rail closes the shared preview');
    app.click(ticks[0]);
    await app.wait(() => ticks[0].classList.contains('active') && !ticks[ticks.length - 1].classList.contains('active'), 'clicking a tick moves active marker');
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }
});

test('local UI: five-tier permission picker, confirmations, tool chip blocking and default setting', async () => {
  const router = makeRouter();
  router.add(async (url) => {
    if (url.startsWith('/api/proxy?target=')) {
      const target = decodeURIComponent(url.split('target=')[1]);
      if (target.endsWith('/models')) return json({ data: [{ id: 'perm-ui-model' }] });
    }
    return null;
  });
  const saved = {
    app: 'boundlss',
    activeWorkspaceId: 'ws-perm',
    workspaces: [{ id: 'ws-perm', name: '权限测试区', files: [], instructions: '', folderPath: 'C:\\PermWorkspace', createdAt: 1, updatedAt: 1 }],
    sessions: {},
    settings: {
      provider: 'custom',
      baseUrl: 'https://perm.example.com/v1',
      apiKey: 'sk-perm-test',
      model: 'perm-ui-model',
      rememberKeys: true,
      enableGitHub: true,
      enableSubagents: true,
      modelCatalog: [],
      modelCatalogAt: 0,
      modelCatalogKey: '',
      reasoningEffort: 'auto',
    },
  };
  const app = await bootLocal({ storage: { 'boundlss.state.v1': JSON.stringify(saved) }, fetchHandler: router.fn });
  try {
    // Hero picker: exactly five tiers in DSH order, with EXP badge and check on the active one.
    const heroBtn = app.q('.hero-composer .perm-picker .perm-btn');
    assert.ok(heroBtn, 'hero permission picker exists');
    assert.ok(heroBtn.textContent.includes('工作区内修改'), 'default hero permission is workspaceWrite');
    assert.ok(app.q('.hero-composer .tool-chip[data-tool="github"]') && !app.q('.hero-composer .tool-chip[data-tool="github"]').classList.contains('chip-blocked'));
    app.click('.hero-composer .perm-btn');
    await app.wait(() => app.q('.hero-composer .perm-menu'), 'permission menu opens');
    const opts = app.qa('.hero-composer .perm-opt');
    assert.equal(opts.length, 5, 'five permission tiers offered');
    assert.deepEqual(opts.map((o) => o.dataset.mode), ['chat', 'readOnly', 'workspaceWrite', 'fullAccess', 'autoReview']);
    assert.deepEqual(opts.map((o) => o.querySelector('.perm-opt-label').textContent.trim()), ['仅对话', '仅可查看', '工作区内修改', '完全权限', '自动审查']);
    assert.equal(app.qa('.hero-composer .perm-opt .perm-badge').length, 1, 'only auto-review carries a badge');
    assert.equal(app.q('.hero-composer .perm-opt .perm-badge').textContent.trim(), 'EXP');
    assert.equal(app.q('.hero-composer .perm-opt.active').dataset.mode, 'workspaceWrite', 'active tier checked');
    assert.ok(app.q('.hero-composer .perm-menu-note').textContent.includes('工作区'), 'menu shows current tier explanation');
    assert.ok(app.q('.hero-composer .perm-menu-foot').textContent.includes('桌面端原生执行'), 'menu explains real desktop behaviour');
    assert.ok(!app.q('.hero-composer .perm-menu-foot').textContent.includes('沙箱'), 'footer no longer claims a sandbox bridge');
    // Chat toolbar: primary controls on the left, GitHub/subagent tools grouped on the right.
    assert.ok(app.q('.hero-composer .chat-tools') === null, 'hero toolbar keeps its own .hero-tools group');
    assert.ok(app.q('.hero-composer .hero-tools'), 'hero tools group present');
    assert.ok(app.q('.hero-composer .perm-menu'), 'hero permission menu opens below picker (still open here)');

    // Chat tier applies immediately, keeps the menu open, and forces GitHub/subagent chips off + disabled.
    app.click('.hero-composer .perm-opt[data-mode="chat"]');
    await app.wait(() => app.q('.hero-composer .perm-btn-label').textContent.trim() === '仅对话', 'chat tier applied');
    await app.wait(() => app.snapshot()?.heroPermissionMode === 'chat', 'hero permission persisted');
    assert.ok(app.q('.hero-composer .perm-menu'), 'permission menu stays open after choosing a tier');
    assert.equal(app.q('.hero-composer .perm-opt.active').dataset.mode, 'chat', 'active check moves without reopening');
    assert.ok(app.q('.hero-composer .perm-menu-note').textContent.includes('只进行普通对话'), 'note updates live to the chosen tier');
    assert.ok(!app.q('.hero-composer .perm-menu-foot').textContent.includes('子智能体继承当前权限'), 'chat footer drops the inherited-subagent suffix');
    for (const tool of ['github', 'subagents']) {
      const chip = app.q(`.hero-composer .tool-chip[data-tool="${tool}"]`);
      assert.ok(chip, `${tool} chip stays visible`);
      assert.ok(chip.disabled, `${tool} chip disabled in chat`);
      assert.ok(chip.classList.contains('chip-blocked'), `${tool} chip marked blocked`);
      assert.ok(!chip.classList.contains('on'), `${tool} chip not active`);
    }

    // Without reopening, click another tier directly: selection, copy and tool chips all follow.
    app.click('.hero-composer .perm-opt[data-mode="readOnly"]');
    await app.wait(() => app.q('.hero-composer .perm-btn-label').textContent.trim() === '仅可查看', 'readOnly applied from the still-open menu');
    await app.wait(() => app.snapshot()?.heroPermissionMode === 'readOnly', 'readOnly persisted');
    assert.ok(app.q('.hero-composer .perm-menu'), 'menu remains open after switching to readOnly');
    assert.equal(app.q('.hero-composer .perm-opt.active').dataset.mode, 'readOnly', 'active check follows the second click');
    assert.ok(app.q('.hero-composer .perm-menu-note').textContent.includes('可查看本地文件'), 'note reflects readOnly');
    assert.ok(app.q('.hero-composer .perm-menu-foot').textContent.includes('桌面端只读访问'), 'footer reflects readOnly');
    assert.ok(app.q('.hero-composer .perm-menu-foot').textContent.includes('子智能体继承当前权限'), 'readOnly footer keeps inherited-subagent suffix');
    for (const tool of ['github', 'subagents']) {
      const chip = app.q(`.hero-composer .tool-chip[data-tool="${tool}"]`);
      assert.ok(!chip.disabled && !chip.classList.contains('chip-blocked'), `${tool} allowed again in readOnly without reopening the menu`);
    }
    // Clicking the already-active tier also keeps the menu open.
    app.click('.hero-composer .perm-opt[data-mode="readOnly"]');
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(app.q('.hero-composer .perm-menu'), 'clicking the active tier keeps the menu open');

    // Back to chat, then full access requires explicit confirmation; menu stays open behind the dialog.
    app.click('.hero-composer .perm-opt[data-mode="chat"]');
    await app.wait(() => app.q('.hero-composer .perm-btn-label').textContent.trim() === '仅对话' && app.snapshot()?.heroPermissionMode === 'chat', 'chat re-applied without reopening');
    app.click('.hero-composer .perm-opt[data-mode="fullAccess"]');
    await app.wait(() => app.q('.modal'), 'full access opens confirm modal');
    assert.ok(app.q('.modal').textContent.includes('确认启用完全权限'), 'confirm explains full access risk');
    assert.ok(app.q('.hero-composer .perm-menu'), 'permission menu stays mounted behind the confirm dialog');
    app.click('.modal [data-action="modal-close"]');
    await app.wait(() => !app.q('.modal'), 'modal closed');
    assert.ok(app.q('.hero-composer .perm-btn-label').textContent.trim() === '仅对话', 'cancel keeps chat tier');
    assert.ok(app.q('.hero-composer .perm-menu'), 'menu still open after cancelling confirmation');
    assert.equal(app.q('.hero-composer .perm-opt.active').dataset.mode, 'chat', 'active tier unchanged after cancel');

    // Confirming activates full access and re-enables tool chips (heroTools stayed enabled); menu stays open.
    app.click('.hero-composer .perm-opt[data-mode="fullAccess"]');
    await app.wait(() => app.q('.modal'), 'confirm modal again');
    app.click('.modal [data-action="confirm-ok"]');
    await app.wait(() => app.q('.hero-composer .perm-btn-label').textContent.trim() === '完全权限', 'full access applied');
    await app.wait(() => app.snapshot()?.heroPermissionMode === 'fullAccess', 'fullAccess persisted');
    assert.ok(!app.q('.hero-composer .tool-chip[data-tool="github"]').classList.contains('chip-blocked'));
    assert.ok(app.q('.hero-composer .perm-menu'), 'menu stays open after confirming full access');
    assert.equal(app.q('.hero-composer .perm-opt.active').dataset.mode, 'fullAccess');

    // Auto review tier: confirmation, EXP badge in trigger, applies to the next session; menu still open.
    app.click('.hero-composer .perm-opt[data-mode="autoReview"]');
    await app.wait(() => app.q('.modal') && app.q('.modal').textContent.includes('自动审查'), 'auto review confirm modal');
    app.click('.modal [data-action="confirm-ok"]');
    await app.wait(() => app.q('.hero-composer .perm-btn-label').textContent.trim() === '自动审查', 'auto review applied');
    assert.equal(app.q('.hero-composer .perm-btn .perm-badge').textContent.trim(), 'EXP');
    await app.wait(() => app.snapshot()?.heroPermissionMode === 'autoReview', 'autoReview persisted for hero');
    assert.ok(app.q('.hero-composer .perm-menu'), 'menu stays open after confirming auto review');
    assert.equal(app.q('.hero-composer .perm-opt.active').dataset.mode, 'autoReview');

    // Menu stays open until toggle / outside click / Escape; verify each close path explicitly.
    app.click('.hero-composer .perm-btn');
    await app.wait(() => !app.q('.hero-composer .perm-menu'), 'toggle button closes the menu');
    app.click('.hero-composer .perm-btn');
    await app.wait(() => app.q('.hero-composer .perm-menu'), 'menu reopens via toggle');
    app.win.document.dispatchEvent(new app.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await app.wait(() => !app.q('.hero-composer .perm-menu'), 'Escape closes the permission menu');
    app.click('.hero-composer .perm-btn');
    await app.wait(() => app.q('.hero-composer .perm-menu'), 'menu reopens before outside click');
    app.click('.home-top');
    await app.wait(() => !app.q('.hero-composer .perm-menu'), 'outside click closes the permission menu');

    // Start a new session: inherits hero permission, then switch session tier with confirmation.
    app.click('.new-chat-btn');
    await app.wait(() => app.q('.mode-select-modal'), 'new session mode modal');
    app.click('.new-session-mode[data-mode="office"]');
    await app.wait(() => app.q('.app').classList.contains('view-chat') && app.q('.chat-composer .perm-btn'), 'chat view opens with permission picker');
    // Chat composer toolbar: permission + add/skill on the left, GitHub/subagent tools right-aligned group.
    assert.ok(app.q('.chat-composer .composer-toolbar.chat-toolbar'), 'chat toolbar has grouped layout');
    assert.ok(app.q('.chat-composer .chat-tools .tool-chip[data-tool="github"]'), 'GitHub chip lives in the right-side tool group');
    assert.ok(app.q('.chat-composer .chat-tools .tool-chip[data-tool="subagents"]'), 'subagent chip lives in the right-side tool group');
    const toolbarHtml = app.q('.chat-composer .composer-toolbar').innerHTML;
    assert.ok(toolbarHtml.indexOf('perm-picker') < toolbarHtml.indexOf('attach-chat-file'), 'permission picker comes first');
    assert.ok(toolbarHtml.indexOf('attach-chat-file') < toolbarHtml.indexOf('chat-tools'), 'add/skill controls stay on the left');
    assert.ok(app.q('.chat-composer .perm-btn-label').textContent.trim() === '自动审查', 'new session inherits hero permission');
    const sessionId = await app.wait(() => {
      const snap = app.snapshot();
      return snap?.activeSessionId && snap.sessions?.[snap.activeSessionId] ? snap.activeSessionId : '';
    }, 'new session persisted');
    assert.equal(app.snapshot().sessions[sessionId].permissionMode, 'autoReview');
    app.click('.chat-composer .perm-btn');
    await app.wait(() => app.q('.chat-composer .perm-menu'), 'session permission menu opens');
    assert.equal(app.qa('.chat-composer .perm-opt').length, 5);
    app.click('.chat-composer .perm-opt[data-mode="readOnly"]');
    await app.wait(() => app.q('.chat-composer .perm-btn-label').textContent.trim() === '仅可查看', 'session switched to readOnly');
    await app.wait(() => app.snapshot().sessions[sessionId].permissionMode === 'readOnly', 'session permission persisted');
    assert.ok(app.q('.chat-composer .perm-menu'), 'chat permission menu stays open after picking a tier');
    assert.ok(app.q('.chat-composer .tool-chip[data-tool="github"]') && !app.q('.chat-composer .tool-chip[data-tool="github"]').disabled, 'GitHub allowed again in readOnly');
    // Click full access directly in the still-open menu; the dialog sits above it and cancel leaves it open.
    app.click('.chat-composer .perm-opt[data-mode="fullAccess"]');
    await app.wait(() => app.q('.modal'), 'session full access confirm');
    assert.ok(app.q('.chat-composer .perm-menu'), 'chat menu remains mounted behind the dialog');
    app.click('.modal [data-action="modal-close"]');
    await app.wait(() => !app.q('.modal'), 'session confirm cancelled');
    assert.ok(app.q('.chat-composer .perm-btn-label').textContent.trim() === '仅可查看', 'cancel keeps readOnly');
    assert.equal(app.snapshot().sessions[sessionId].permissionMode, 'readOnly');
    assert.ok(app.q('.chat-composer .perm-menu'), 'chat menu stays open after cancelling confirmation');
    assert.equal(app.q('.chat-composer .perm-opt.active').dataset.mode, 'readOnly', 'active tier unchanged after session cancel');

    // Settings: default permission offers only four safe defaults (no autoReview).
    app.click('.sidebar [data-action="open-settings"]');
    await app.wait(() => app.q('#settings-panel'), 'settings panel opens');
    app.click('[data-action="settings-tab"][data-tab="generation"]');
    await app.wait(() => app.q('select[data-field="defaultPermissionMode"]'), 'generation tab shows default permission');
    const select = app.q('select[data-field="defaultPermissionMode"]');
    assert.deepEqual(Array.from(select.options).map((o) => o.value), ['chat', 'readOnly', 'workspaceWrite', 'fullAccess']);
    assert.equal(select.value, 'workspaceWrite');
    app.change('select[data-field="defaultPermissionMode"]', 'readOnly');
    app.click('[data-action="settings-save"]');
    await app.wait(() => !app.q('#settings-panel'), 'settings saved');
    await app.wait(() => app.snapshot()?.settings?.defaultPermissionMode === 'readOnly', 'default permission persisted');
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }
});
test('local UI: run center lists jobs, logs, approve/cancel, artifacts and audit JSONL export', async () => {
  const now = Date.now();
  const mkJob = (over) => ({
    tool: 'fs_read',
    source: 'native',
    title: '任务',
    state: 'succeeded',
    mode: 'readOnly',
    sessionId: 's-run',
    argsSummary: '',
    summary: '',
    createdAt: now - 4000,
    startedAt: now - 3900,
    endedAt: now - 3800,
    updatedAt: now - 3800,
    durationMs: 100,
    progress: -1,
    logs: [],
    artifacts: [],
    error: '',
    code: '',
    resultSummary: '',
    cancelRequested: false,
    reviewed: false,
    approval: { mode: 'auto', state: 'auto', note: '' },
    hasResult: false,
    ...over,
  });
  const jobs = [
    mkJob({
      id: 'job-wait',
      tool: 'fs_write',
      title: '等待审批任务',
      state: 'waiting_approval',
      mode: 'workspaceWrite',
      argsSummary: '写入 approval.txt',
      logs: [
        { at: now - 3000, level: 'info', message: '参数校验通过' },
        { at: now - 2900, level: 'warn', message: '等待人工审批' },
      ],
      approval: { mode: 'required', state: 'pending', note: '' },
    }),
    mkJob({
      id: 'job-ok',
      tool: 'fs_read',
      title: '成功任务',
      argsSummary: '读取 README.md',
      logs: [{ at: now - 3800, level: 'info', message: '读取完成' }],
      artifacts: [
        { kind: 'file', label: 'README.md', path: 'C:\\Work\\README.md', action: 'read' },
        { kind: 'text', label: 'stdout', text: 'line1\nline2' },
      ],
      result: { ok: true, content: 'hello' },
      hasResult: true,
    }),
    mkJob({
      id: 'job-fail',
      tool: 'run_command',
      title: '失败任务',
      state: 'failed',
      mode: 'fullAccess',
      code: 'TOOL_ERROR',
      error: '退出码 1',
      logs: [{ at: now - 2800, level: 'error', message: '命令退出码 1' }],
    }),
    mkJob({
      id: 'job-run',
      tool: 'run_command',
      title: '运行中任务',
      state: 'running',
      mode: 'fullAccess',
      progress: 40,
      argsSummary: 'Start-Sleep -Seconds 20',
      summary: '执行中',
      startedAt: now - 1000,
      endedAt: 0,
      durationMs: 0,
      logs: [{ at: now - 900, level: 'info', message: '开始执行' }],
    }),
  ];
  let seq = 10;
  const approveCalls = [];
  const cancelCalls = [];
  const artifactCalls = [];
  const clearCalls = [];
  const auditEntry = {
    at: new Date(now - 3500).toISOString(),
    atMs: now - 3500,
    jobId: 'job-fail',
    tool: 'fs_write',
    source: 'native',
    mode: 'workspaceWrite',
    argsSummary: '写入 C:\\secret\\x.txt',
    approval: 'auto',
    allowed: false,
    ok: false,
    state: 'failed',
    code: 'WORKSPACE_SCOPE_DENIED',
    error: '目标路径不在工作区内',
    durationMs: 2,
  };
  const snapshot = (j) => {
    const copy = { ...j };
    delete copy.result;
    return copy;
  };
  const detail = (j) => ({ ...j });
  const recompute = () => {
    const count = (st) => jobs.filter((j) => j.state === st).length;
    const activeCount = jobs.filter((j) => ['queued', 'running', 'waiting_approval'].includes(j.state)).length;
    return {
      activeCount,
      runningCount: count('running') + count('queued'),
      queuedCount: count('queued'),
      waitingApprovalCount: count('waiting_approval'),
      succeededCount: count('succeeded'),
      failedCount: count('failed'),
      cancelledCount: count('cancelled'),
      totalCount: jobs.length,
      lastFinishedCounter: 0,
      lastFinished: null,
    };
  };
  const router = makeRouter();
  router.add(async (url, init) => {
    if (url === '/api/plugins/list') return json({ ok: true, plugins: [], sandboxHome: 'C:\\sandbox', sandboxRoot: 'C:\\sandbox' });
    if (url.startsWith('/api/jobs/list')) return json({ ok: true, jobs: jobs.map(snapshot), metrics: recompute(), latestSeq: seq, nowMs: Date.now() });
    if (url.startsWith('/api/jobs/get')) {
      const id = new URLSearchParams(url.split('?')[1] || '').get('id');
      const job = jobs.find((j) => j.id === id);
      return job ? json({ ok: true, job: detail(job) }) : json({ ok: false, code: 'JOB_NOT_FOUND', error: '任务不存在' });
    }
    if (url === '/api/jobs/approve') {
      const body = JSON.parse(init.body || '{}');
      approveCalls.push(body);
      const job = jobs.find((j) => j.id === body.jobId);
      if (!job) return json({ ok: false, code: 'JOB_NOT_FOUND' });
      seq += 1;
      if (body.approved) {
        job.state = 'succeeded';
        job.approval = { mode: 'required', state: 'approved', note: '人工批准' };
        job.startedAt = now;
        job.endedAt = now + 10;
        job.result = { ok: true };
        job.hasResult = true;
        job.artifacts = [{ kind: 'file', label: 'approval.txt', path: 'C:\\Work\\approval.txt', action: 'created' }];
        job.logs.push({ at: now, level: 'info', message: '人工审批通过，执行完成' });
        return json({ ok: true, jobId: job.id, state: 'running', approval: job.approval });
      }
      job.state = 'cancelled';
      job.code = 'APPROVAL_DENIED';
      job.error = '审批被拒绝';
      job.approval = { mode: 'required', state: 'rejected', note: '' };
      return json({ ok: true, jobId: job.id, state: 'cancelled', code: 'APPROVAL_DENIED' });
    }
    if (url === '/api/jobs/cancel') {
      const body = JSON.parse(init.body || '{}');
      cancelCalls.push(body);
      const job = jobs.find((j) => j.id === body.jobId);
      if (!job) return json({ ok: false, code: 'JOB_NOT_FOUND' });
      seq += 1;
      job.state = 'cancelled';
      job.code = 'CANCELLED';
      job.error = '已手动停止';
      job.cancelRequested = true;
      job.endedAt = Date.now();
      return json({ ok: true, jobId: job.id, state: 'cancelled', job: snapshot(job) });
    }
    if (url === '/api/jobs/clear') {
      clearCalls.push(true);
      const keep = jobs.filter((j) => ['queued', 'running', 'waiting_approval'].includes(j.state));
      const removed = jobs.length - keep.length;
      jobs.length = 0;
      jobs.push(...keep);
      seq += 1;
      return json({ ok: true, removed, jobs: jobs.map(snapshot), metrics: recompute() });
    }
    if (url.startsWith('/api/audit/tail')) {
      return json({ ok: true, entries: [auditEntry], total: 1, file: 'C:\\data\\boundlss\\audit\\tool-audit.jsonl' });
    }
    if (url === '/api/audit/export') {
      const line = JSON.stringify(auditEntry);
      return new NodeResponse(`${line}\n`, {
        status: 200,
        headers: {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'content-disposition': 'attachment; filename="boundlss-tool-audit.jsonl"',
        },
      });
    }
    if (url === '/api/tools/artifact/open') {
      const body = JSON.parse(init.body || '{}');
      artifactCalls.push(body);
      return json({ ok: true, jobId: body.jobId, path: body.path });
    }
    return null;
  });
  const app = await bootLocal({ fetchHandler: router.fn });
  try {
    await app.wait(() => app.q('.side-nav [data-action="go-view"][data-view="runCenter"]'), 'run center nav item');
    const nav = app.q('.side-nav [data-action="go-view"][data-view="runCenter"]');
    assert.ok(nav.textContent.includes('运行中心'));
    await app.wait(() => app.q('.side-nav [data-action="go-view"][data-view="runCenter"] .side-count')?.textContent.trim() === '2', 'sidebar shows active running task count badge');
    assert.ok(app.q('.side-nav [data-action="go-view"][data-view="runCenter"] .side-count').classList.contains('live'), 'active badge uses live style');
    app.click('.side-nav [data-action="go-view"][data-view="runCenter"]');
    await app.wait(() => app.q('.view.rc-view') && app.qa('.rc-job').length === 4, 'run center view with 4 jobs');
    assert.equal(app.q('.rc-head h1').textContent.replace(/\s+/g, ' ').trim(), '运行中心');
    assert.ok(app.text().includes('平台工具内核 ·'));
    assert.equal(app.text().includes('平台工具内核 v1.1'), false, 'run center subtitle carries no version number');
    assert.equal(/\bv\d+\.\d+(\.\d+)?\b/.test(app.q('.rc-head').textContent), false, 'run center header exposes no version');
    assert.match(app.q('.rc-job[data-job-id="job-wait"] .rc-approval-chip').textContent, /人工审批：待审批/);
    assert.match(app.q('.rc-job[data-job-id="job-ok"] .rc-approval-chip').textContent, /无需审核/);
    assert.match(app.q('.rc-job[data-job-id="job-run"] .rc-approval-chip').textContent, /完全权限：无需审核/);
    assert.equal(app.qa('.rc-job .rc-approval-chip').length, 4, 'every job card carries an approval/review chip');
    assert.equal(app.qa('.rc-stats .rc-stat').length, 6);
    assert.equal(app.q('.rc-stat-running .rc-stat-value').textContent.trim(), '2');
    assert.equal(app.q('.rc-stat-waiting .rc-stat-value').textContent.trim(), '1');
    assert.equal(app.q('.rc-stat-succeeded .rc-stat-value').textContent.trim(), '1');
    assert.equal(app.q('.rc-stat-failed .rc-stat-value').textContent.trim(), '1');
    assert.equal(app.q('.rc-stat-total .rc-stat-value').textContent.trim(), '4');

    // Cards: approve/reject only on waiting, cancel only on running, numeric progress renders a bar.
    assert.ok(app.q('.rc-job[data-job-id="job-wait"] [data-action="rc-approve"]'));
    assert.ok(app.q('.rc-job[data-job-id="job-wait"] [data-action="rc-reject"]'));
    assert.ok(!app.q('.rc-job[data-job-id="job-wait"] [data-action="rc-cancel"]'));
    assert.ok(app.q('.rc-job[data-job-id="job-run"] [data-action="rc-cancel"]'));
    assert.ok(!app.q('.rc-job[data-job-id="job-run"] [data-action="rc-approve"]'));
    const bar = app.q('.rc-job[data-job-id="job-run"] .rc-progress-bar');
    assert.ok(bar, 'numeric job progress renders as progress bar');
    assert.ok(bar.getAttribute('style').includes('width:40%'));
    assert.ok(app.q('.rc-job[data-job-id="job-ok"] .rc-artifact-chip[data-action="rc-open-artifact"]'));
    assert.ok(app.q('.rc-job[data-job-id="job-ok"] .rc-artifact-chip[data-action="rc-open-text"]'));

    // Filter tabs.
    app.click('.rc-filter[data-filter="waiting"]');
    await app.wait(() => app.qa('.rc-job').length === 1 && app.q('.rc-job').dataset.jobId === 'job-wait', 'waiting filter');
    app.click('.rc-filter[data-filter="failed"]');
    await app.wait(() => app.qa('.rc-job').length === 1 && app.q('.rc-job').dataset.jobId === 'job-fail', 'failed filter');
    app.click('.rc-filter[data-filter="all"]');
    await app.wait(() => app.qa('.rc-job').length === 4, 'all filter');

    // Detail: logs, result envelope, artifact open, text artifact overlay.
    app.click('.rc-job[data-job-id="job-ok"] [data-action="rc-detail"]');
    await app.wait(() => app.q('.rc-detail h3')?.textContent.includes('成功任务'), 'detail panel shows selected job');
    assert.ok(app.q('.rc-detail .rc-logs').textContent.includes('读取完成'));
    assert.ok(app.q('.rc-detail .rc-result-pre').textContent.includes('"ok": true'));
    app.click('.rc-detail .rc-artifact-chip[data-action="rc-open-artifact"]');
    await app.wait(() => artifactCalls.length === 1, 'artifact open request');
    assert.deepEqual(artifactCalls[0], { jobId: 'job-ok', path: 'C:\\Work\\README.md' });
    await app.wait(() => app.text().includes('已在资源管理器中定位产物'), 'artifact toast');
    app.click('.rc-detail .rc-artifact-chip[data-action="rc-open-text"]');
    await app.wait(() => app.q('.rc-artifact-overlay') && app.q('.rc-artifact-pre').textContent.includes('line2'), 'text artifact overlay');
    app.click('.rc-artifact-overlay [data-action="rc-close-artifact"]');
    await app.wait(() => !app.q('.rc-artifact-overlay'), 'text artifact overlay closes');

    // Approve waiting job.
    app.click('.rc-job[data-job-id="job-wait"] [data-action="rc-approve"]');
    await app.wait(() => approveCalls.length === 1, 'approve request sent');
    assert.deepEqual(approveCalls[0], { jobId: 'job-wait', approved: true });
    await app.wait(() => app.q('.rc-job[data-job-id="job-wait"] .rc-badge')?.textContent.includes('成功'), 'waiting job becomes succeeded after approval');
    assert.ok(app.text().includes('已批准，开始执行'));
    await app.wait(() => app.q('.rc-stat-succeeded .rc-stat-value').textContent.trim() === '2', 'stats updated after approval');

    // Cancel running job.
    app.click('.rc-job[data-job-id="job-run"] [data-action="rc-cancel"]');
    await app.wait(() => cancelCalls.length === 1, 'cancel request sent');
    assert.deepEqual(cancelCalls[0], { jobId: 'job-run' });
    await app.wait(() => app.q('.rc-job[data-job-id="job-run"] .rc-badge')?.textContent.includes('已取消'), 'running job becomes cancelled');
    assert.ok(app.text().includes('已发送取消请求'));
    await app.wait(() => app.q('.rc-stat-cancelled .rc-stat-value').textContent.trim() === '1', 'stats updated after cancel');

    // Audit panel + JSONL export.
    app.click('[data-action="rc-audit-toggle"]');
    await app.wait(() => app.q('.rc-audit-panel'), 'audit panel opens');
    app.click('.rc-audit-panel [data-action="rc-audit-refresh"]');
    await app.wait(() => app.qa('.rc-audit-table tbody tr').length === 1, 'audit table row');
    const auditText = app.q('.rc-audit-table tbody tr').textContent;
    assert.ok(auditText.includes('fs_write'));
    assert.ok(auditText.includes('拒绝'));
    assert.ok(auditText.includes('WORKSPACE_SCOPE_DENIED'));
    app.click('.rc-audit-panel [data-action="rc-export-audit"]');
    await app.wait(() => app.fetchLog.some((f) => f.url === '/api/audit/export'), 'audit export fetched');
    await app.wait(() => app.downloads.length >= 1, 'audit JSONL download triggered');
    assert.equal(app.downloads[app.downloads.length - 1].download, 'boundlss-tool-audit.jsonl');

    // Clear finished: all jobs became terminal → list becomes empty.
    app.click('[data-action="rc-clear"]');
    await app.wait(() => clearCalls.length === 1, 'clear request sent');
    await app.wait(() => app.qa('.rc-job').length === 0 && app.q('.rc-empty-card'), 'empty state after clear');
    assert.ok(app.q('.rc-empty-card').textContent.includes('暂无任务'));
    assert.equal(app.q('.rc-stat-total .rc-stat-value').textContent.trim(), '0');
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }
});

test('local UI: run center links autoReview states and marks fullAccess as no-review', async () => {
  const now = Date.now();
  const mk = (over) => ({
    id: 'job',
    tool: 'fs_write',
    source: 'native',
    title: '任务',
    state: 'succeeded',
    mode: 'autoReview',
    sessionId: 's-review',
    argsSummary: '',
    summary: '',
    createdAt: now,
    startedAt: now,
    endedAt: now,
    updatedAt: now,
    durationMs: 12,
    progress: -1,
    logs: [],
    artifacts: [],
    error: '',
    code: '',
    resultSummary: '',
    cancelRequested: false,
    reviewed: false,
    approval: { mode: 'auto', state: 'auto', note: '' },
    hasResult: false,
    ...over,
  });
  const jobs = [
    mk({ id: 'job-reviewed', title: '自动审查通过', reviewed: true, approval: { mode: 'auto', state: 'reviewed', note: '自动审查通过，已复核' } }),
    mk({ id: 'job-denied', title: '自动审查拒绝', state: 'failed', code: 'AUTO_REVIEW_DENIED', error: '自动审查拒绝 fs_write：高风险写入', approval: { mode: 'auto', state: 'denied', note: '风险 high · 高风险写入' } }),
    mk({ id: 'job-review-failed', title: '审查器失败', state: 'failed', code: 'AUTO_REVIEW_FAILED', error: '自动审查失败（审查模型超时），该工具未执行。', approval: { mode: 'auto', state: 'review_failed', note: '审查器错误：审查模型超时' } }),
    mk({ id: 'job-full', title: '完全权限任务', mode: 'fullAccess', tool: 'fs_read', approval: { mode: 'auto', state: 'auto', note: '完全权限，无需审核' } }),
  ];
  const auditEntries = [
    { at: new Date(now).toISOString(), atMs: now, jobId: 'job-reviewed', tool: 'fs_write', source: 'native', mode: 'autoReview', approval: 'reviewed', reviewed: true, allowed: true, ok: true, state: 'succeeded', code: '', error: '', argsSummary: '', durationMs: 5 },
    { at: new Date(now).toISOString(), atMs: now, jobId: 'job-denied', tool: 'fs_write', source: 'native', mode: 'autoReview', approval: 'denied', reviewed: false, allowed: false, ok: false, state: 'failed', code: 'AUTO_REVIEW_DENIED', error: '自动审查拒绝', argsSummary: '', durationMs: 3 },
    { at: new Date(now).toISOString(), atMs: now, jobId: 'job-full', tool: 'fs_read', source: 'native', mode: 'fullAccess', approval: 'auto', reviewed: false, allowed: true, ok: true, state: 'succeeded', code: '', error: '', argsSummary: '', durationMs: 2 },
  ];
  const router = makeRouter();
  router.add(async (url) => {
    if (url === '/api/plugins/list') return json({ ok: true, plugins: [], sandboxHome: 'C:\\sandbox', sandboxRoot: 'C:\\sandbox' });
    if (url.startsWith('/api/jobs/list')) {
      return json({
        ok: true,
        jobs,
        metrics: { activeCount: 0, runningCount: 0, queuedCount: 0, waitingApprovalCount: 0, succeededCount: 2, failedCount: 2, cancelledCount: 0, totalCount: 4, lastFinishedCounter: 0, lastFinished: null },
        latestSeq: 1,
        nowMs: Date.now(),
      });
    }
    if (url.startsWith('/api/jobs/get')) {
      const id = new URLSearchParams(url.split('?')[1] || '').get('id');
      const job = jobs.find((j) => j.id === id);
      return job ? json({ ok: true, job }) : json({ ok: false, code: 'JOB_NOT_FOUND', error: '任务不存在' });
    }
    if (url.startsWith('/api/audit/tail')) return json({ ok: true, entries: auditEntries, total: auditEntries.length });
    return null;
  });
  const app = await bootLocal({ fetchHandler: router.fn });
  try {
    await app.wait(() => app.q('.side-nav [data-action="go-view"][data-view="runCenter"]'), 'run center nav item');
    app.click('.side-nav [data-action="go-view"][data-view="runCenter"]');
    await app.wait(() => app.qa('.rc-job').length === 4, 'auto review jobs rendered');
    const chip = (id) => app.q(`.rc-job[data-job-id="${id}"] .rc-approval-chip`)?.textContent.replace(/\s+/g, ' ').trim() || '';
    assert.match(chip('job-reviewed'), /自动审查：已复核/);
    assert.match(chip('job-denied'), /自动审查：已拒绝/);
    assert.match(chip('job-review-failed'), /自动审查：审核失败/);
    assert.match(chip('job-full'), /完全权限：无需审核/);
    assert.ok(app.q('.rc-job[data-job-id="job-reviewed"] .rc-approval-chip').classList.contains('rc-approval-reviewed'));

    // Detail exposes the approval/review note (e.g. why auto review denied the call).
    app.click('.rc-job[data-job-id="job-denied"] [data-action="rc-detail"]');
    await app.wait(() => app.q('.rc-detail h3')?.textContent.includes('自动审查拒绝'), 'denied job detail opens');
    assert.ok(app.q('.rc-detail .rc-approval-line')?.textContent.includes('风险 high'));

    // Audit table adds the 审核 column and maps reviewed/denied/fullAccess labels.
    app.click('[data-action="rc-audit-toggle"]');
    await app.wait(() => app.qa('.rc-audit-table tbody tr').length === 3, 'audit rows render');
    const heads = app.qa('.rc-audit-table thead th').map((x) => x.textContent.trim());
    assert.ok(heads.includes('审核'), 'audit table has 审核 column');
    const auditText = app.q('.rc-audit-table').textContent;
    assert.ok(auditText.includes('已复核'));
    assert.ok(auditText.includes('已拒绝'));
    assert.ok(auditText.includes('无需审核（完全权限）'));
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }
});

test('local UI: MCP panel moved from plugins page into settings tab and stays interactive', async () => {
  const calls = [];
  let servers = [];
  let tools = [];
  const router = makeRouter();
  router.add(async (url, init) => {
    if (url === '/api/plugins/list') return json({ ok: true, plugins: [], sandboxHome: 'C:\\sandbox', sandboxRoot: 'C:\\sandbox' });
    if (url === '/api/mcp/list') {
      calls.push({ url, method: init.method || 'GET' });
      return json({ ok: true, servers, tools, endpoint: '/api/mcp/rpc', configFile: 'C:\\Users\\demo\\boundlss\\mcp\\servers.json', warning: '' });
    }
    if (url === '/api/mcp/add') {
      const body = JSON.parse(init.body || '{}');
      calls.push({ url, body });
      servers = [{ id: 'fs-demo', name: body.name || 'fs-demo', command: body.command, args: body.args || [], connected: true, cachedToolCount: 1 }];
      tools = [{ id: 'mcp.fs-demo.read_file', serverId: 'fs-demo', serverName: 'fs-demo', toolName: 'read_file', title: '读取文件', description: '读取本机文件' }];
      return json({ ok: true, serverId: 'fs-demo', servers, tools, endpoint: '/api/mcp/rpc', configFile: 'C:\\Users\\demo\\boundlss\\mcp\\servers.json' });
    }
    return null;
  });
  const app = await bootLocal({ fetchHandler: router.fn });
  try {
    // Plugins page no longer embeds the MCP bidir bridge panel.
    app.click('.side-nav [data-action="go-view"][data-view="plugins"]');
    await app.wait(() => app.q('.plugins-view'), 'plugins view');
    assert.equal(app.q('.plugins-view #mcp-panel'), null, 'MCP panel removed from plugins view');
    assert.equal(app.q('.plugins-view .mcp-panel'), null, 'no MCP panel inside plugins page');
    assert.ok(!app.q('.plugins-view').textContent.includes('接入外部 MCP 服务'), 'plugins page no longer mentions MCP bridge panel');
    assert.ok(!app.q('.plugins-view').textContent.includes('MCP 双向桥'), 'plugins page MCP badge removed');

    // Settings modal exposes a dedicated local MCP services tab.
    app.click('.conn-card[data-action="open-settings"]');
    await app.wait(() => app.q('[data-overlay="settings"]'), 'settings modal');
    const tab = app.q('.settings-nav-item[data-action="settings-tab"][data-tab="mcp"]');
    assert.ok(tab, 'MCP settings tab exists in local desktop');
    assert.match(tab.textContent, /MCP 服务/);
    app.click(tab);
    await app.wait(() => app.q('#settings-panel #mcp-panel') && app.q('#mcp-add-command'), 'MCP panel rendered inside settings');
    assert.ok(app.q('#settings-panel .settings-mcp-wrap #mcp-panel'), 'MCP panel nested in settings panel wrap');
    assert.ok(calls.some((c) => c.url === '/api/mcp/list'), 'opening MCP tab loads MCP config');
    assert.match(app.q('#settings-panel #mcp-panel').textContent.replace(/\s+/g, ' '), /接入外部 MCP 服务/);
    assert.match(app.q('#settings-panel #mcp-panel').textContent.replace(/\s+/g, ' '), /还没有接入 MCP 服务/);

    // Add flow still works from inside the settings modal and re-renders the row.
    app.input('#mcp-add-name', 'fs-demo');
    app.input('#mcp-add-command', 'node');
    app.input('#mcp-add-args', '"D:\\mcp\\server.js" --root D:\\work');
    app.click('#mcp-panel [data-action="mcp-add"]');
    await app.wait(() => app.q('#mcp-panel .mcp-server-row') && app.q('#mcp-panel .mcp-server-row').textContent.includes('fs-demo'), 'MCP server row added inside settings');
    const addCall = calls.find((c) => c.url === '/api/mcp/add');
    assert.ok(addCall, 'mcp add request sent');
    assert.equal(addCall.body.command, 'node');
    assert.deepEqual(addCall.body.args, ['D:\\mcp\\server.js', '--root', 'D:\\work']);
    assert.ok(app.q('#mcp-panel .mcp-tool-chip'), 'discovered tool chip shown in settings MCP panel');
    assert.match(app.q('#mcp-panel .mcp-tool-chip').textContent, /mcp\.fs-demo\.read_file/);
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }
});

test('local UI: archive conversations (settings archive tab, sidebar hide, read-only view, restore, delete, hydrate)', async () => {
  const router = makeRouter();
  router.add(async (url) => {
    if (url === '/api/plugins/list') return json({ ok: true, plugins: [], sandboxHome: 'C:\\sandbox', sandboxRoot: 'C:\\sandbox' });
    if (url === '/api/mcp/list') return json({ ok: true, servers: [], tools: [], endpoint: '/api/mcp/rpc', configFile: 'C:\\Users\\demo\\boundlss\\mcp\\servers.json', warning: '' });
    if (url.startsWith('/api/proxy?target=')) {
      const target = decodeURIComponent(url.split('target=')[1]);
      if (target.endsWith('/models')) return json({ data: [{ id: 'mock-model' }] });
      if (target.endsWith('/chat/completions')) {
        return sse([{ choices: [{ delta: { content: '归档测试回复' } }] }, { choices: [], usage: { prompt_tokens: 4, completion_tokens: 3 } }]);
      }
    }
    return null;
  });
  const app = await bootLocal({ fetchHandler: router.fn });
  let rawArchived = '';
  try {
    // Configure a mock custom provider and produce one conversation.
    app.click('.home-top [data-action="open-settings"]');
    await app.wait(() => app.q('#settings-panel'), 'settings');
    const customRadio = app.q('input[data-change="settings-provider"][value="custom"]');
    customRadio.checked = true;
    customRadio.dispatchEvent(new app.win.Event('change', { bubbles: true }));
    await app.wait(() => app.q('input[data-field="baseUrl"]') && !app.q('input[data-field="baseUrl"]').hasAttribute('readonly'), 'custom editable');
    app.input('input[data-field="apiKey"]', 'sk-archive');
    app.input('input[data-field="baseUrl"]', 'https://mock.example.com/v1');
    app.input('input[data-field="model"]', 'mock-model');
    app.click('[data-action="settings-save"]');
    await app.wait(() => !app.q('#settings-panel'), 'settings close');
    app.input('#composer-input', '需要归档的对话');
    app.click('[data-action="hero-send"]');
    await app.wait(() => app.text().includes('归档测试回复') && app.qa('.session-row').length === 1, 'chat created', 5000);

    // Archive entry is NOT in the sidebar (unlike the old workspace-footer button); it lives in Settings.
    assert.equal(app.q('.sidebar .ws-archive-entry'), null, 'sidebar has no archive entry block');
    assert.equal(app.q('.sidebar [data-action="open-archive"]'), null, 'sidebar has no archive entry button');
    assert.ok(app.q('.session-row [data-action="archive-session"]'), 'session row archive button exists');
    app.click('.session-row [data-action="archive-session"]');
    await app.wait(() => app.q('.app').classList.contains('view-home') && app.qa('.session-row').length === 0, 'archiving active chat returns home and hides row');
    await app.wait(() => {
      const snap = app.snapshot();
      return snap && Object.values(snap.sessions || {}).some((s) => s.title.includes('需要归档的对话') && s.archived === true && s.archivedAt > 0);
    }, 'archived flag persisted in snapshot');
    rawArchived = app.win.localStorage.getItem('boundlss.state.v1');
    assert.ok(rawArchived.includes('"archived":true'), 'snapshot json keeps archived state');
    assert.equal(app.q('.settings-nav-item[data-tab="archive"]'), null, 'settings modal is closed');
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }

  // Reopen with the stored snapshot: archived session is hidden from sidebar and never auto-opened as a normal chat.
  const app2 = await bootLocal({ storage: { 'boundlss.state.v1': rawArchived }, fetchHandler: router.fn });
  try {
    assert.ok(app2.q('.app').classList.contains('view-home'), 'archived active session hydrates to home');
    assert.equal(app2.qa('.session-row').length, 0, 'archived session not shown under workspace');
    assert.equal(app2.q('.sidebar [data-action="open-archive"]'), null, 'sidebar archive entry stays removed after reload');

    // Open archive from Settings → 归档对话 (mirrors Doubao / DeepSeek Harness placement).
    app2.click('.conn-card[data-action="open-settings"]');
    await app2.wait(() => app2.q('.settings-modal'), 'settings modal opens');
    const archiveTab = app2.q('.settings-nav-item[data-tab="archive"]');
    assert.ok(archiveTab, 'settings has archive tab');
    assert.match(archiveTab.textContent, /归档对话/);
    assert.equal(archiveTab.querySelector('.settings-nav-count')?.textContent.trim(), '1', 'settings archive tab shows archived count after reload');
    app2.click('.settings-nav-item[data-tab="archive"]');
    await app2.wait(() => app2.q('.settings-archive') && app2.qa('.settings-archive .archive-card').length === 1, 'archive panel lists archived chat inside settings');
    assert.equal(app2.q('.app').classList.contains('view-home'), true, 'opening archive tab does not leave the home view');
    assert.match(app2.q('.settings-modal .modal-foot-note').textContent, /即时生效/);
    const card = app2.q('.settings-archive .archive-card');
    assert.match(card.textContent, /需要归档的对话/);
    assert.match(card.textContent, /归档测试回复/);
    assert.match(card.textContent.replace(/\s+/g, ' '), /默认工作区/);
    assert.match(card.textContent.replace(/\s+/g, ' '), /2 条消息/);

    // Search filters archived cards inside the settings panel.
    app2.input('#archive-search', '不存在的关键词');
    await app2.wait(() => app2.q('.archive-card').hidden && app2.q('#archive-no-match')?.hidden === false, 'archive search hides non-matching card');
    assert.match(app2.q('#archive-no-match').textContent, /不存在的关键词/);
    app2.input('#archive-search', '归档测试回复');
    await app2.wait(() => !app2.q('.archive-card').hidden && app2.q('#archive-no-match')?.hidden === true, 'archive search matches message content');

    // Open archived conversation from settings: settings modal closes and full history stays visible read-only.
    app2.click('.archive-card [data-action="open-session"]');
    await app2.wait(() => app2.q('.app').classList.contains('view-chat') && app2.q('.archived-banner'), 'archived chat opens read-only');
    assert.equal(app2.q('.settings-modal'), null, 'opening archived chat closes settings modal');
    assert.ok(app2.text().includes('需要归档的对话'));
    assert.ok(app2.text().includes('归档测试回复'));
    assert.match(app2.q('.archived-banner').textContent.replace(/\s+/g, ' '), /已归档对话/);
    assert.equal(app2.q('#composer-input'), null, 'archived chat has no composer input');
    assert.ok(app2.q('.archived-composer'), 'archived composer restore bar shown');
    assert.equal(app2.q('.crumb-title[data-action="rename-session-open"]'), null, 'archived title cannot be renamed inline');

    // "返回归档" on the archived banner jumps straight to Settings → 归档对话.
    app2.click('.archived-banner [data-action="open-archive"]');
    await app2.wait(() => app2.q('.settings-modal') && app2.q('.settings-archive') && app2.qa('.archive-card').length === 1, 'banner button opens settings archive tab');
    assert.equal(app2.q('.settings-nav-item[data-tab="archive"]').classList.contains('active'), true);
    app2.click('.settings-modal .modal-head [data-action="modal-close"]');
    await app2.wait(() => !app2.q('.settings-modal') && app2.q('.archived-banner'), 'closing settings returns to read-only archived chat');

    // Restore from archived chat: becomes editable and returns to workspace sidebar.
    app2.click('.archived-banner [data-action="unarchive-session"]');
    await app2.wait(() => app2.q('#composer-input') && app2.q('.archived-banner') === null && app2.qa('.session-row').length === 1, 'restore brings back composer and sidebar row');
    await app2.wait(() => {
      const snap = app2.snapshot();
      return snap && Object.values(snap.sessions || {}).some((s) => s.title.includes('需要归档的对话') && s.archived === false && s.archivedAt === 0);
    }, 'restore persisted');
    app2.click('.conn-card[data-action="open-settings"]');
    await app2.wait(() => app2.q('.settings-modal'), 'settings reopens after restore');
    assert.equal(app2.q('.settings-nav-item[data-tab="archive"] .settings-nav-count'), null, 'archive count badge hides when zero');
    app2.click('.settings-nav-item[data-tab="archive"]');
    await app2.wait(() => app2.q('.settings-archive .archive-empty'), 'archive tab shows empty state after restore');
    app2.click('.settings-modal .modal-head [data-action="modal-close"]');
    await app2.wait(() => !app2.q('.settings-modal'), 'settings closes after empty archive check');

    // Archive again, then delete from Settings → 归档对话 via confirm dialog; cancel and confirm both return to settings.
    app2.click('.session-row [data-action="archive-session"]');
    await app2.wait(() => app2.qa('.session-row').length === 0 && app2.q('.app').classList.contains('view-home'), 'archived again');
    app2.click('.conn-card[data-action="open-settings"]');
    await app2.wait(() => app2.q('.settings-modal'), 'settings opens before delete');
    app2.click('.settings-nav-item[data-tab="archive"]');
    await app2.wait(() => app2.qa('.settings-archive .archive-card').length === 1, 'archive card listed before delete');
    app2.click('.archive-card [data-action="delete-session-confirm"]');
    await app2.wait(() => app2.q('.modal-overlay[data-overlay="confirm"]'), 'delete confirm for archived chat');
    assert.match(app2.q('.modal-overlay[data-overlay="confirm"]').textContent, /删除已归档对话/);
    app2.click('.modal-overlay[data-overlay="confirm"] [data-action="modal-close"]');
    await app2.wait(() => app2.q('.settings-modal') && app2.qa('.settings-archive .archive-card').length === 1, 'cancelling delete returns to settings archive tab');
    app2.click('.archive-card [data-action="delete-session-confirm"]');
    await app2.wait(() => app2.q('.modal-overlay[data-overlay="confirm"]'), 'delete confirm reopens');
    app2.click('[data-action="confirm-ok"]');
    await app2.wait(() => app2.q('.settings-modal') && app2.qa('.settings-archive .archive-card').length === 0 && app2.q('.settings-archive .archive-empty'), 'archived chat deleted and stays in settings archive tab');
    assert.equal(app2.q('.settings-nav-item[data-tab="archive"] .settings-nav-count'), null, 'archive count badge gone after delete');
    assert.equal(app2.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app2.errors.join('\n'));
  } finally {
    app2.dom.window.close();
  }
});

test('local UI: assistant process summary, copy feedback, continue generation and response style setting', async () => {
  const router = makeRouter();
  const chatBodies = [];
  router.add(async (url, init) => {
    if (url.startsWith('/api/proxy?target=')) {
      const target = decodeURIComponent(url.split('target=')[1]);
      if (target.endsWith('/models')) return json({ data: [{ id: 'msg-model' }] });
      if (target.endsWith('/chat/completions')) {
        chatBodies.push(JSON.parse(init.body));
        return sse([
          { choices: [{ delta: { content: '续写完成。' } }] },
          { choices: [], usage: { prompt_tokens: 9, completion_tokens: 4 } },
        ]);
      }
    }
    return null;
  });
  const partial = '## 结论\n\n| 项目 | 状态 |\n| --- | --- |\n| A | 正常 |\n\n下一步：\n\n- 检查配置\n- [x] 已备份';
  const saved = {
    app: 'boundlss',
    activeWorkspaceId: 'ws-msg',
    workspaces: [{ id: 'ws-msg', name: '回复测试区', files: [], instructions: '', createdAt: 1, updatedAt: 1 }],
    activeSessionId: 's-msg',
    sessions: {
      's-msg': {
        id: 's-msg',
        workspaceId: 'ws-msg',
        title: '回复展示测试',
        createdAt: 1,
        updatedAt: 2,
        messages: [
          { id: 'u1', type: 'user', content: '帮我分析一下', createdAt: 1 },
          {
            id: 'a1', type: 'assistant', content: partial, reasoning: '先看约束，再给结论。',
            toolEvents: [{ id: 't1', callId: 'c1', name: 'fs_read', args: { path: 'app.js' }, status: 'done', resultText: 'const ok = true;', startedAt: 10, finishedAt: 120 }],
            usage: { prompt: 12, completion: 8, total: 20 }, model: 'msg-model', stopped: true, error: '', createdAt: 2,
          },
        ],
      },
    },
    settings: {
      provider: 'custom',
      baseUrl: 'https://msg.example.com/v1',
      apiKey: 'sk-msg-test',
      model: 'msg-model',
      rememberKeys: true,
      responseStyle: 'auto',
      modelCatalog: [],
      modelCatalogAt: 0,
      modelCatalogKey: '',
      reasoningEffort: 'auto',
    },
  };
  const app = await bootLocal({ storage: { 'boundlss.state.v1': JSON.stringify(saved) }, fetchHandler: router.fn });
  try {
    const copied = [];
    Object.defineProperty(app.win.navigator, 'clipboard', {
      value: { writeText: async (text) => { copied.push(String(text)); } },
      configurable: true,
    });
    assert.ok(app.q('.msg-assistant .msg-content table.md-table'), 'table markdown rendered');
    assert.ok(app.q('.msg-assistant .msg-content input.md-task-check'), 'task checkbox rendered');
    assert.ok(app.q('.msg-assistant .process-block'), 'process block rendered');
    assert.equal(app.q('.msg-assistant .process-block').hasAttribute('open'), false, 'finished process block collapses by default');
    assert.ok(app.q('.msg-assistant .process-summary').textContent.includes('调用 1 个工具'));
    assert.ok(app.q('.msg-assistant .reasoning-body').textContent.includes('先看约束'));
    assert.ok(app.q('.msg-assistant .tool-card') && !app.q('.msg-assistant .tool-card').hasAttribute('open'), 'finished tool card starts collapsed');
    assert.ok(app.q('.msg-assistant [data-action="continue-last"]'), 'stopped reply offers continue action');
    assert.ok(app.q('.msg-user [data-action="copy-msg"]'), 'user message offers copy action');
    assert.ok(app.q('.scroll-bottom-btn') && app.q('.scroll-bottom-btn').hidden, 'scroll-to-bottom button starts hidden');
    assert.ok(app.q('.chat-stage > .chat-main#chat-scroll'), 'chat scroll area sits inside chat-stage');
    assert.ok(app.q('.chat-stage > .scroll-bottom-btn'), 'scroll-to-bottom button is anchored inside chat-stage');
    assert.ok(app.q('.scroll-bottom-btn .scroll-bottom-ic'), 'scroll-to-bottom button has integrated icon badge');

    // Copy feedback updates the button in place.
    const copyBtn = app.q('.msg-assistant [data-action="copy-msg"]');
    app.click(copyBtn);
    await app.wait(() => copied.length === 1, 'assistant markdown copied');
    assert.equal(copied[0], partial);
    await app.wait(() => app.q('.msg-assistant [data-action="copy-msg"]').classList.contains('is-copied'), 'copy feedback class');
    assert.equal(app.q('.msg-assistant [data-action="copy-msg"] span').textContent, '已复制');
    assert.ok(app.text().includes('已复制回复内容'));

    // Continue generation resumes the same assistant message instead of creating a new turn.
    app.click('[data-action="continue-last"]');
    await app.wait(() => app.q('.msg-assistant .msg-content')?.textContent.includes('续写完成。') && !app.q('.msg-assistant.is-streaming'), 'continued reply done');
    assert.equal(app.qa('.msg-user').length, 1, 'continuation adds no new user bubble');
    assert.equal(app.qa('.msg-assistant').length, 1, 'continuation reuses the assistant bubble');
    assert.equal(app.q('.msg-stopped'), null, 'stopped notice cleared after continuation');
    assert.equal(app.q('[data-action="continue-last"]'), null, 'continue action disappears after completion');
    assert.equal(chatBodies.length, 1);
    const sent = chatBodies[0].messages;
    assert.equal(sent[sent.length - 1].role, 'user');
    assert.match(sent[sent.length - 1].content, /从已生成内容的断点处继续回答/);
    await app.wait(() => {
      const snap = app.snapshot();
      const sess = snap?.sessions?.[snap.activeSessionId];
      return sess?.messages?.length === 2 && sess.messages[1].content.includes('续写完成。') && sess.messages[1].stopped === false;
    }, 'continued reply persisted on the same message');

    // Response style setting is editable and persisted.
    app.click('.conn-card[data-action="open-settings"]');
    await app.wait(() => app.q('.settings-modal'), 'settings open');
    app.click('.settings-nav-item[data-tab="generation"]');
    await app.wait(() => app.q('select[data-field="responseStyle"]'), 'response style select visible');
    const styleSel = app.q('select[data-field="responseStyle"]');
    styleSel.value = 'detailed';
    styleSel.dispatchEvent(new app.win.Event('change', { bubbles: true }));
    app.click('[data-action="settings-save"]');
    await app.wait(() => !app.q('.settings-modal'), 'settings saved');
    await app.wait(() => app.snapshot()?.settings?.responseStyle === 'detailed', 'response style persisted');
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }
});

test('local UI: unbound workspace tool card offers a direct folder setup action', async () => {
  const router = makeRouter();
  router.add(async (url) => {
    if (url.startsWith('/api/proxy?target=')) {
      const target = decodeURIComponent(url.split('target=')[1]);
      if (target.endsWith('/models')) return json({ data: [{ id: 'setup-model' }] });
    }
    return null;
  });
  const saved = {
    app: 'boundlss',
    activeWorkspaceId: 'ws-empty',
    workspaces: [{ id: 'ws-empty', name: '默认工作区', description: '', files: [], instructions: '', folderPath: '', folderName: '', createdAt: 1, updatedAt: 1 }],
    activeSessionId: 's-setup',
    sessions: {
      's-setup': {
        id: 's-setup', workspaceId: 'ws-empty', title: '列出目录', mode: 'code', permissionMode: 'readOnly', createdAt: 1, updatedAt: 2,
        messages: [
          { id: 'su1', type: 'user', content: '列出当前工作区目录', createdAt: 1 },
          {
            id: 'sa1', type: 'assistant', content: '当前工作区还没有绑定本地文件夹，请先在「工作区」中选择一个文件夹。', reasoning: '', createdAt: 2, model: 'setup-model',
            toolEvents: [
              {
                id: 'te-setup', name: 'fs_list', args: {}, status: 'error', startedAt: 1, finishedAt: 2,
                error: '当前工作区尚未绑定本地文件夹：请在「工作区 → 本地文件夹」选择一个文件夹，或传入绝对路径后再试。',
                result: { kind: 'workspace-required', message: '当前工作区尚未绑定本地文件夹', action: 'open-workspace-folder' },
              },
              {
                id: 'te-legacy', name: 'fs_list', args: {}, status: 'error', startedAt: 3, finishedAt: 4,
                error: '未指定目录，且当前工作区没有设置本地文件夹。',
                result: { kind: 'error', message: '未指定目录，且当前工作区没有设置本地文件夹。' },
              },
            ],
          },
        ],
      },
    },
    settings: {
      provider: 'custom', baseUrl: 'https://setup.example.com/v1', apiKey: 'sk-setup-test', model: 'setup-model',
      rememberKeys: true, responseStyle: 'auto', modelCatalog: [], modelCatalogAt: 0, modelCatalogKey: '',
    },
  };
  const app = await bootLocal({ storage: { 'boundlss.state.v1': JSON.stringify(saved) }, fetchHandler: router.fn });
  try {
    assert.equal(app.qa('.tool-card.status-setup').length, 2, 'both new and historical workspace-required failures render as setup cards');
    const card = app.q('.tool-card.status-setup');
    assert.ok(card, 'workspace-required tool event renders as setup card, not red failure');
    assert.equal(card.getAttribute('data-tool-status'), 'setup');
    assert.ok(card.hasAttribute('open'), 'setup card is expanded');
    assert.ok(card.querySelector('.tool-status').textContent.includes('需要设置'));
    assert.equal(card.querySelector('.error-inline'), null, 'raw failure box is replaced by guided setup hint');
    assert.ok(card.textContent.includes('还没有绑定本地文件夹'));
    const btn = card.querySelector('[data-action="open-workspace-folder"]');
    assert.ok(btn && btn.textContent.includes('去设置'));
    app.click(btn);
    await app.wait(() => app.q('.ws-detail [data-input="workspace"][data-field="folderPath"]'), 'setup action opens workspace page');
    await app.wait(() => app.dom.window.document.activeElement === app.q('.ws-detail [data-input="workspace"][data-field="folderPath"]'), 'folder input receives focus');
    assert.equal(app.q('.ws-detail [data-input="workspace"][data-field="folderPath"]').value, '');
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }
});

test('local UI: friendly error card and plugin auto-upgrade notice card', async () => {
  const router = makeRouter();
  router.add(async (url) => {
    if (url.startsWith('/api/proxy?target=')) {
      const target = decodeURIComponent(url.split('target=')[1]);
      if (target.endsWith('/models')) return json({ data: [{ id: 'notice-model' }] });
    }
    return null;
  });
  const saved = {
    app: 'boundlss',
    activeWorkspaceId: 'ws-notice',
    workspaces: [{ id: 'ws-notice', name: '通知测试区', files: [], instructions: '', createdAt: 1, updatedAt: 1 }],
    activeSessionId: 's-error',
    sessions: {
      's-error': {
        id: 's-error', workspaceId: 'ws-notice', title: '错误提示', createdAt: 1, updatedAt: 2,
        messages: [
          { id: 'eu1', type: 'user', content: '测试错误', createdAt: 1 },
          { id: 'ea1', type: 'assistant', content: '', reasoning: '', toolEvents: [], error: '401 unauthorized: invalid api key', stopped: false, createdAt: 2, model: 'notice-model' },
        ],
      },
      's-notice': {
        id: 's-notice', workspaceId: 'ws-notice', title: '自动升级通知', createdAt: 3, updatedAt: 4,
        messages: [
          { id: 'nu1', type: 'user', content: '升级插件', createdAt: 3 },
          { id: 'na1', type: 'assistant', content: '已完成插件 **HTTPS 查询** 的自动升级，预检通过并已重新加载。', autoUpgradeNotice: true, createdAt: 4, model: 'notice-model' },
        ],
      },
    },
    settings: {
      provider: 'custom', baseUrl: 'https://notice.example.com/v1', apiKey: 'sk-notice-test', model: 'notice-model',
      rememberKeys: true, responseStyle: 'auto', modelCatalog: [], modelCatalogAt: 0, modelCatalogKey: '', reasoningEffort: 'auto',
    },
  };
  const app = await bootLocal({ storage: { 'boundlss.state.v1': JSON.stringify(saved) }, fetchHandler: router.fn });
  try {
    const copied = [];
    Object.defineProperty(app.win.navigator, 'clipboard', {
      value: { writeText: async (text) => { copied.push(String(text)); } },
      configurable: true,
    });
    const err = app.q('.msg-error');
    assert.ok(err && err.textContent.includes('请求失败'), 'error card shown');
    assert.match(err.textContent, /API Key/, 'auth error gets friendly hint');
    assert.ok(err.querySelector('[data-action="retry-last"]'), 'error card has retry action');
    assert.ok(err.querySelector('[data-action="open-settings"]'), 'error card has settings action');
    const copyErr = err.querySelector('[data-action="copy-error"]');
    app.click(copyErr);
    await app.wait(() => copied.length === 1, 'error copied');
    assert.equal(copied[0], '401 unauthorized: invalid api key');
    await app.wait(() => app.q('.msg-error [data-action="copy-error"]').classList.contains('is-copied'), 'copy error feedback');
    app.click('.msg-error [data-action="open-settings"]');
    await app.wait(() => app.q('.settings-modal'), 'error action opens settings');
    app.click('.settings-modal .modal-head [data-action="modal-close"]');
    await app.wait(() => !app.q('.settings-modal'), 'settings closed');

    // Open the plugin auto-upgrade notice session from the sidebar.
    app.click('.session-row[data-id="s-notice"]');
    await app.wait(() => app.q('.msg-notice .upgrade-notice'), 'notice card rendered');
    assert.ok(app.q('.upgrade-notice-head').textContent.includes('插件自动升级'));
    assert.ok(app.q('.msg-notice .msg-content').textContent.includes('已完成插件'));
    assert.ok(app.q('.msg-notice .msg-content strong').textContent.includes('HTTPS 查询'), 'notice markdown still renders');
    assert.equal(app.q('.msg-notice .process-block'), null, 'notice card keeps a compact dedicated layout');
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }
});

test('local UI: composer plus menu sends Plan and Goal bound to runtime, legacy panels hidden', async () => {
  const router = makeRouter();
  const chatBodies = [];
  const planCreates = [];
  let chatCount = 0;
  router.add(async (url, init) => {
    if (url.startsWith('/api/proxy?target=')) {
      const target = decodeURIComponent(url.split('target=')[1]);
      if (target.endsWith('/models')) return json({ data: [{ id: 'mode-test-model' }] });
      if (target.endsWith('/chat/completions')) {
        chatBodies.push(JSON.parse(init.body || '{}'));
        chatCount++;
        const text = chatCount === 1
          ? '# 执行计划\n- 第一步：整理需求\n- 第二步：验证结果'
          : '目标已记录，我会按 30 秒验收。';
        return sse([{ choices: [{ delta: { content: text } }] }, { choices: [], usage: { prompt_tokens: 9, completion_tokens: 5 } }]);
      }
    }
    if (url === '/api/memory/snapshot') return json({ ok: true, text: '', changedText: '', created: false });
    if (url === '/api/memory/sync') return json({ ok: true });
    if (url === '/api/plans/create') {
      const body = JSON.parse(init.body || '{}');
      planCreates.push(body);
      return json({ ok: true, plan: { id: 'plan-ui-1', title: body.title, content: body.content, version: 1, sessionId: body.sessionId, annotations: [] } });
    }
    if (url === '/api/plans/pending') return json({ ok: true, shouldBlock: false });
    if (url === '/api/cron/list') return json({ ok: true, jobs: [] });
    return null;
  });
  const saved = {
    app: 'boundlss',
    activeWorkspaceId: 'ws-mode',
    workspaces: [{ id: 'ws-mode', name: '模式测试区', files: [], instructions: '', createdAt: 1, updatedAt: 1 }],
    sessions: {},
    settings: {
      provider: 'custom', baseUrl: 'https://mode.example.com/v1', apiKey: 'sk-mode-test', model: 'mode-test-model',
      rememberKeys: true, responseStyle: 'auto', modelCatalog: [], modelCatalogAt: 0, modelCatalogKey: '', reasoningEffort: 'auto',
    },
  };
  const app = await bootLocal({ storage: { 'boundlss.state.v1': JSON.stringify(saved) }, fetchHandler: router.fn });
  try {
    // Home composer: “+” opens Doubao-style Plan / Goal menu.
    app.click('[data-action="toggle-composer-plus"][data-surface="hero"]');
    await app.wait(() => app.q('.composer-plus-menu'), 'plus menu opens');
    const items = app.qa('.composer-plus-item');
    assert.equal(items.length, 2, 'plan and goal entries');
    assert.ok(items[0].textContent.includes('计划') && items[0].textContent.includes('执行前会先输出计划'));
    assert.ok(items[1].textContent.includes('目标') && items[1].textContent.includes('成果定义越清晰效果越好'));
    items[0].click();
    await app.wait(() => app.q('.runtime-mode-draft[data-mode="plan"]'), 'plan chip shows in composer');
    assert.ok(app.q('#composer-input').getAttribute('placeholder').includes('描述你的任务，执行前会先输出计划'));
    app.input('#composer-input', '帮我搭建发布流程');
    assert.ok(app.q('.runtime-mode-draft[data-mode="plan"]'), 'mode chip persists while typing');
    app.click('[data-action="hero-send"]');
    await app.wait(() => app.text().includes('第二步：验证结果') && !app.q('.msg-assistant.is-streaming'), 'plan reply done', 5000);

    // Model receives the Plan runtime instruction on the first turn only.
    assert.equal(chatBodies.length, 1);
    const sentUser = chatBodies[0].messages.filter((m) => m.role === 'user').pop();
    assert.ok(sentUser.content.includes('【本轮运行时模式：计划】'));
    assert.ok(sentUser.content.includes('帮我搭建发布流程'));
    assert.ok(sentUser.content.includes('先不要直接执行任务'));
    assert.equal(planCreates.length, 1, 'plan reply auto-saved as Plan Canvas');
    assert.equal(planCreates[0].title, '执行计划');
    assert.match(planCreates[0].content, /第二步：验证结果/);
    assert.ok(planCreates[0].sessionId, 'plan create carries sessionId');

    // Inline plan card + binding chip + message tag; plan remains bound in snapshot.
    await app.wait(() => app.q('.runtime-plan-card') && app.q('.runtime-bind-chip'), 'plan card and binding chip render');
    assert.ok(app.q('.runtime-plan-card').textContent.includes('计划已绑定当前会话'));
    assert.ok(app.q('.runtime-plan-card').textContent.includes('执行计划'));
    assert.ok(app.q('.runtime-bind-chip').textContent.includes('计划') && app.q('.runtime-bind-chip').textContent.includes('执行计划'));
    assert.ok(app.q('.msg-user .msg-runtime-tag').textContent.includes('计划'));
    await app.wait(() => app.snapshot()?.sessions?.[app.snapshot().activeSessionId]?.planCanvasId === 'plan-ui-1', 'plan binding persisted');
    const snap1 = app.snapshot();
    const sess1 = snap1.sessions[snap1.activeSessionId];
    assert.equal(sess1.planCanvasTitle, '执行计划');
    assert.equal(sess1.messages[0].runtimeMode, 'plan');

    // Chat composer: select Goal, send, target is persisted and injected into system prompt.
    app.click('[data-action="toggle-composer-plus"][data-surface="chat"]');
    await app.wait(() => app.q('.composer-plus-menu [data-mode="goal"]'), 'chat plus menu opens');
    app.click('.composer-plus-menu [data-mode="goal"]');
    await app.wait(() => app.q('.runtime-mode-draft[data-mode="goal"]'), 'goal chip shows');
    app.input('#composer-input', '把耗时降到 30 秒内');
    app.click('[data-action="chat-send"]');
    await app.wait(() => app.text().includes('目标已记录') && !app.q('.msg-assistant.is-streaming'), 'goal reply done', 5000);
    assert.equal(chatBodies.length, 2);
    const goalSystem = chatBodies[1].messages.find((m) => m.role === 'system').content;
    assert.ok(goalSystem.includes('【当前会话目标（运行时绑定，持续生效）】'));
    assert.ok(goalSystem.includes('把耗时降到 30 秒内'));
    assert.ok(chatBodies[1].messages.some((m) => m.role === 'user' && String(m.content).includes('【本轮运行时模式：目标】')));
    await app.wait(() => app.qa('.runtime-bind-chip').length === 2, 'goal chip appears next to plan chip');
    assert.ok(app.text().includes('目标') && app.text().includes('把耗时降到 30 秒内'));
    const tags = app.qa('.msg-user .msg-runtime-tag').map((el) => el.textContent.trim());
    assert.ok(tags.some((t) => t.includes('计划')) && tags.some((t) => t.includes('目标')));
    await app.wait(() => {
      const s = app.snapshot();
      return s?.sessions?.[s.activeSessionId]?.goal?.text === '把耗时降到 30 秒内';
    }, 'goal binding persisted');

    // Unbind plan from the compact chip (plan file itself remains untouched on disk).
    app.click('.runtime-bind-chip [data-action="clear-session-plan"]');
    await app.wait(() => app.qa('.runtime-bind-chip').length === 1, 'plan binding chip removed');
    await app.wait(() => !app.snapshot().sessions[app.snapshot().activeSessionId].planCanvasId, 'plan unbind persisted');

    // Settings modal no longer exposes the legacy huge 「记忆与计划」 panel, inspector has no plan tab.
    app.click('[data-action="open-settings"]');
    await app.wait(() => app.q('.settings-modal'), 'settings opens');
    assert.equal(app.q('[data-action="settings-tab"][data-tab="knowledge"]'), null, 'knowledge settings tab removed');
    assert.ok(!app.text().includes('记忆与计划'), 'legacy panel text hidden');
    app.click('.settings-modal .modal-head [data-action="modal-close"]');
    await app.wait(() => !app.q('.settings-modal'), 'settings closes');
    app.click('[data-action="toggle-inspector"]');
    await app.wait(() => app.q('#inspector') && app.q('.app').classList.contains('inspector-open'), 'inspector opens');
    assert.equal(app.q('#inspector [data-action="set-inspector-tab"][data-tab="plan"]'), null, 'inspector plan tab removed');
    assert.equal(app.errors.filter((e) => !/Not implemented/.test(e)).length, 0, app.errors.join('\n'));
  } finally {
    app.dom.window.close();
  }
});
