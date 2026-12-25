import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const WB = path.join(ROOT, 'harness-lite-workbench', 'com.doubao', 'workbench', 'web');
const html = fs.readFileSync(path.join(WB, 'home.html'), 'utf8').replace(/<script[\s\S]*?<\/script>/gi, '');
const js = fs.readFileSync(path.join(WB, 'home.js'), 'utf8');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, label = 'condition', timeout = 5000) {
  const start = Date.now();
  for (;;) {
    let v = false;
    try {
      v = await fn();
    } catch {
      v = false;
    }
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error(`waitFor timeout: ${label}`);
    await sleep(15);
  }
}
function json(obj, init = {}) {
  return new Response(JSON.stringify(obj), { status: init.status || 200, headers: { 'content-type': 'application/json', ...(init.headers || {}) } });
}
function sse(events) {
  const text = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test('workbench bundle: host handshake, chat fetch, host download/open-link RPC, no browser storage usage', async () => {
  const errors = [];
  const logs = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push(e.message));
  vc.on('error', (...a) => logs.push(a.join(' ')));
  vc.on('warn', (...a) => logs.push(a.join(' ')));
  vc.on('info', (...a) => logs.push(a.join(' ')));
  const dom = new JSDOM(html, { url: 'https://workbench.local/', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc });
  const win = dom.window;
  const doc = win.document;
  win.AbortController = globalThis.AbortController;
  win.TextDecoder = globalThis.TextDecoder;
  win.TextEncoder = globalThis.TextEncoder;
  win.Response = Response;
  win.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };

  const outbound = [];
  const rpcCalls = [];
  let rpcId = 1;
  win.postMessage = (data) => {
    outbound.push(data);
    if (!data || data.jsonrpc !== '2.0' || !data.method) return;
    const respond = (result) => {
      setTimeout(() => {
        win.dispatchEvent(new win.MessageEvent('message', { data: { jsonrpc: '2.0', id: data.id, result }, source: win }));
      }, 0);
    };
    if (data.method === 'ui/initialize') {
      respond({
        protocolVersion: data.params?.protocolVersion || '2025-06-18',
        hostCapabilities: {},
        hostInfo: { name: 'mock-workbench-host', version: '1.0.0' },
        hostContext: {},
      });
    } else if (data.method === 'ui/download-file') {
      rpcCalls.push({ method: data.method, params: data.params });
      respond({});
    } else if (data.method === 'ui/open-link') {
      rpcCalls.push({ method: data.method, params: data.params });
      respond({});
    } else if (data.method && data.method.startsWith('ui/request-display-mode')) {
      respond({ mode: 'fullscreen' });
    }
  };

  const fetches = [];
  win.fetch = async (url, init = {}) => {
    const s = String(url);
    fetches.push({ url: s, method: init.method || 'GET', headers: init.headers || {}, body: init.body ? String(init.body) : '' });
    if (s === 'https://api.deepseek.com/chat/completions') {
      return sse([
        { choices: [{ delta: { content: '工作台版回复正常。' } }] },
        { choices: [], usage: { prompt_tokens: 9, completion_tokens: 4 } },
      ]);
    }
    return json({ error: { message: 'unexpected fetch' } }, { status: 404 });
  };

  win.eval(js);
  await waitFor(() => doc.querySelector('#app-shell') || doc.querySelector('.boot-fatal'), 'workbench mount');
  assert.equal(doc.querySelector('.boot-fatal'), null, doc.body.textContent.slice(0, 300));
  assert.ok(doc.documentElement.classList.contains('platform-workbench'));
  assert.ok(doc.querySelector('#app-shell').classList.contains('view-home'));
  assert.ok(doc.querySelector('.hero-title').textContent.includes('无界工作，无限可能'));
  assert.ok(outbound.some((m) => m.method === 'ui/initialize'), 'ui/initialize sent');
  assert.ok(outbound.some((m) => m.method === 'ui/notifications/initialized'), 'initialized notification sent');
  assert.equal(win.localStorage.length, 0, 'workbench must not write localStorage');

  const click = (sel) => {
    const el = typeof sel === 'string' ? doc.querySelector(sel) : sel;
    if (!el) throw new Error(`click target not found: ${sel}`);
    el.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
    return el;
  };
  const input = (sel, value) => {
    const el = doc.querySelector(sel);
    if (!el) throw new Error(`input target not found: ${sel}`);
    el.value = value;
    el.dispatchEvent(new win.Event('input', { bubbles: true }));
    return el;
  };

  // configure provider key in workbench memory (no local custom provider)
  click('.home-top [data-action="open-settings"]');
  await waitFor(() => doc.querySelector('#settings-panel'), 'settings modal');
  assert.equal(doc.querySelector('input[data-change="settings-provider"][value="custom"]'), null, 'custom provider hidden in workbench');
  assert.equal(doc.querySelector('input[data-field="apiKey"]').value, '');
  input('input[data-field="apiKey"]', 'sk-wb-test');
  input('input[data-field="model"]', 'deepseek-chat');
  click('[data-action="settings-save"]');
  await waitFor(() => !doc.querySelector('#settings-panel'), 'settings saved');

  // send a chat message directly to provider API
  input('#composer-input', '工作台你好');
  click('[data-action="hero-send"]');
  await waitFor(() => doc.querySelector('.app').classList.contains('view-chat'), 'chat view');
  await waitFor(() => doc.querySelector('.msg-assistant .msg-content')?.textContent.includes('工作台版回复正常。') && !doc.querySelector('.msg-assistant.is-streaming'), 'assistant reply');
  const chatFetch = fetches.find((f) => f.url === 'https://api.deepseek.com/chat/completions');
  assert.ok(chatFetch, 'direct provider fetch');
  const auth = chatFetch.headers.Authorization || chatFetch.headers.authorization;
  assert.equal(auth, 'Bearer sk-wb-test');
  const sentBody = JSON.parse(chatFetch.body);
  assert.equal(sentBody.model, 'deepseek-chat');
  assert.ok(sentBody.messages.some((m) => m.role === 'user' && m.content === '工作台你好'));

  // backup export via host downloadFile RPC
  click('[data-action="open-settings"]');
  await waitFor(() => doc.querySelector('#settings-panel'), 'settings modal again');
  click('[data-action="settings-tab"][data-tab="data"]');
  await waitFor(() => doc.querySelector('[data-action="backup-export"]'), 'data tab');
  click('[data-action="backup-export"]');
  await waitFor(() => rpcCalls.some((c) => c.method === 'ui/download-file'), 'host download rpc');
  const dl = rpcCalls.find((c) => c.method === 'ui/download-file');
  assert.ok(Array.isArray(dl.params.contents) && dl.params.contents.length === 1);
  const resource = dl.params.contents[0].resource;
  assert.equal(resource.mimeType, 'application/json');
  assert.match(resource.uri, /^file:\/\/\/boundlss-backup-\d{8}-\d{4}\.json$/);
  const backup = JSON.parse(resource.text);
  assert.equal(backup.app, 'boundlss');
  assert.equal(backup.settings.apiKey, undefined, 'backup excludes key');
  assert.ok(backup.sessions && Object.keys(backup.sessions).length === 1);
  await waitFor(() => doc.body.textContent.includes('已导出 JSON 备份'), 'export toast');

  // external link via host openLink RPC (provider console link in model settings)
  click('[data-action="settings-tab"][data-tab="model"]');
  await waitFor(() => doc.querySelector('a[data-external-link]'), 'external link in settings');
  click(doc.querySelector('a[data-external-link]'));
  await waitFor(() => rpcCalls.some((c) => c.method === 'ui/open-link'), 'host open-link rpc');
  const linkCall = rpcCalls.find((c) => c.method === 'ui/open-link');
  assert.match(linkCall.params.url, /^https:\/\//);

  // workbench memory never persisted
  assert.equal(win.localStorage.length, 0, 'no localStorage writes after full flow');
  assert.equal(win.sessionStorage.length, 0, 'no sessionStorage writes');
  assert.equal(errors.filter((e) => !/Not implemented/.test(e)).length, 0, errors.join('\n'));
  dom.window.close();
});