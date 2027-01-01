import test from 'node:test';
import assert from 'node:assert/strict';
import {
  state,
  createInitialState,
  createSession,
  createWorkspace,
  sanitizeSettings,
  replaceStateFromBackup,
  normalizeCommand,
  normalizeMessageQuote,
  providerReady,
  modelDisplayName,
  modelMenuName,
  modelDateBadge,
  settingsCatalogKey,
  normalizeReasoningEffort,
  reasoningLabel,
  RESPONSE_STYLES,
  normalizeResponseStyle,
  PROVIDERS,
  WORKBENCH_PROVIDER_IDS,
  availableProviderIds,
  APP_NAME,
  APP_VERSION,
  BUILTIN_SKILLS,
  getSessionPermissionMode,
  activeGithubEnabled,
  activeSubagentsEnabled,
  archiveSession,
  unarchiveSession,
  sessionsForWorkspace,
  archivedSessionsSorted,
  archivedSessionCount,
  beginGeneration,
  updateGeneration,
  finishGeneration,
  getGenerationForSession,
  isGeneratingSession,
  anyGenerating,
  activeGenerationSessionIds,
  resetGeneratingState,
} from '../src/state.js';
import {
  PERMISSION_MODES,
  DEFAULT_PERMISSION_MODE,
  normalizePermissionMode,
  isPermissionMode,
  permissionInfo,
  defaultablePermissionModes,
  isDefaultablePermissionMode,
  permissionCapabilities,
  isPathInsideWorkspace,
  resolveToolTargetPath,
  checkToolPermission,
} from '../src/permissions.js';
import { localFsToolDefs, executeLocalFsTool } from '../src/local-fs.js';
import { parseAutoReviewOutput, runAutoReview, addReviewUsage } from '../src/auto-review.js';
import { runtime } from '../src/bridge.js';
import { estimateTokens, cleanBaseUrl, buildEndpoint, validateProviderSettings, normalizeApiError, streamChat, testConnection, completeOnce, buildChatPayload, listModelEntries, listModels } from '../src/api.js';
import { computeContextState, sessionContextState, compressContext, runMainTurn, buildModelMessages, buildWorkspaceContext, workspaceImageFiles, getCompressionState, buildSystemPrompt, buildToolDefs, githubAllowed, subagentsAllowed } from '../src/agent.js';
import { normalizeRepo, validateRepoName, executeGithubTool, githubErrorMessage, searchRepos } from '../src/github.js';
import { executeSpawnTool, snapshotSubagentRun, createSubagentRun, startStandaloneSubagent, cancelSubagent, deleteSubagentRun, runningSubagentCount, setSubagentUpdateHook } from '../src/subagents.js';
import { renderMarkdown, stripMarkdown, escapeHtml } from '../src/markdown.js';
import { highlightCode } from '../src/syntax.js';
import { BG_PRESETS, DEFAULT_BG_BUBBLE_TINT, DEFAULT_BG_COLOR, DEFAULT_BG_DIALOG_TINT, DEFAULT_BG_INTENSITY, applyBackgroundTheme, bgWheelPoint, clampBgBubbleTint, clampBgDialogTint, clampBgIntensity, computeBackgroundTheme, findBgPreset, hexToHsv, hsvToHex, normalizeBgColor } from '../src/theme.js';
import { CHAT_MODES, DEFAULT_CHAT_MODE, normalizeChatMode, isChatMode, modeInfo, chatModePrompt, chatModeCapabilities, isToolAllowedInChatMode } from '../src/modes.js';

function resetAll() {
  const fresh = createInitialState();
  for (const k of Object.keys(state)) delete state[k];
  Object.assign(state, fresh);
  runtime.local = true;
  runtime.platform = null;
}

function sseResponse(events, { status = 200, headers = {} } = {}) {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const ev of events) {
        const text = typeof ev === 'string' ? ev : `data: ${JSON.stringify(ev)}\n\n`;
        controller.enqueue(enc.encode(text));
      }
      controller.enqueue(enc.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(stream, { status, headers: { 'content-type': 'text/event-stream', ...headers } });
}

function jsonResponse(obj, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } });
}

test('state: initial state, providers, sanitize and backup restore', () => {
  resetAll();
  assert.equal(APP_NAME, 'boundlss');
  assert.equal(APP_VERSION, '1.5.0');
  assert.equal(state.settings.provider, 'deepseek');
  assert.equal(state.settings.rememberKeys, false);
  assert.ok(state.workspaces.length >= 1);
  assert.equal(state.activeWorkspaceId, state.workspaces[0].id);
  const wsWithFolder = createWorkspace('本地项目', '带文件夹', 'D:\\Projects\\demo-ws');
  assert.equal(wsWithFolder.folderPath, 'D:\\Projects\\demo-ws');
  assert.equal(wsWithFolder.folderName, 'demo-ws');
  assert.ok(state.skills.some((s) => s.command === 'weekly' && s.enabled === false));
  assert.ok(WORKBENCH_PROVIDER_IDS.length === 7);
  assert.equal(PROVIDERS.custom.localOnly, true);
  assert.ok(availableProviderIds().length >= 21, 'desktop exposes broad OpenAI-compatible provider set');
  for (const [id, p] of Object.entries(PROVIDERS)) {
    if (id === 'custom') continue;
    assert.match(p.baseUrl, /^https:\/\//, `${id} baseUrl https`);
    assert.ok(p.models.length >= 2, `${id} has multiple model versions`);
    assert.equal(new Set(p.models).size, p.models.length, `${id} models unique`);
    for (const m of p.models) assert.ok(p.modelLabels && p.modelLabels[m], `${id} label for ${m}`);
  }
  for (const id of ['volcengine', 'hunyuan', 'qianfan', 'minimax', 'stepfun', 'spark', 'xai', 'gemini', 'groq', 'mistral', 'together', 'fireworks', 'nvidia', 'github-models']) {
    assert.ok(PROVIDERS[id], `provider ${id} registered`);
  }
  assert.equal(providerReady(state.settings), false);

  // sanitize
  const s = sanitizeSettings({ provider: 'openai', model: 'gpt-4.1-mini', apiKey: 'sk-x', temperature: 99, maxTokens: 10, contextWindow: 10, compressThreshold: 2, keepRecentMessages: 0, maxSubagents: 99, maxSubagentDepth: 9, enableGitHub: true, enableSubagents: true, rememberKeys: true, customSystemPrompt: 'hi' });
  assert.equal(s.provider, 'openai');
  assert.equal(s.contextWindow, 8192);
  assert.equal(s.compressThreshold, 0.92);
  assert.equal(s.keepRecentMessages, 2);
  assert.equal(s.maxSubagents, 5);
  assert.equal(s.maxSubagentDepth, 2);
  assert.equal(s.rememberKeys, true);
  assert.equal(s.temperature, 1.5);
  assert.equal(s.maxTokens, 128);

  // backup doesn't include secrets and replace clears secrets when not keeping
  state.settings.apiKey = 'sk-secret';
  state.settings.githubToken = 'ghp_secret';
  state.settings.rememberKeys = false;
  const session = createSession(state.activeWorkspaceId);
  session.title = '测试会话';
  session.messages.push({ id: 'm1', type: 'user', content: 'hello', createdAt: 1 });
  state.sessions[session.id] = session;
  state.activeSessionId = session.id;
  const backup = {
    app: APP_NAME,
    version: APP_VERSION,
    workspaces: JSON.parse(JSON.stringify(state.workspaces)),
    sessions: { [session.id]: JSON.parse(JSON.stringify(session)) },
    skills: JSON.parse(JSON.stringify(state.skills)),
    quickTasks: JSON.parse(JSON.stringify(state.quickTasks)),
    subagents: [],
    settings: { ...s, apiKey: 'should-not-restore', githubToken: 'should-not-restore' },
    activeWorkspaceId: state.activeWorkspaceId,
    activeSessionId: session.id,
    expandedWorkspaceIds: [state.activeWorkspaceId],
    usageTotals: { prompt: 5, completion: 3, requests: 1, compressions: 0 },
  };
  const next = replaceStateFromBackup(backup, { keepSecrets: false, restoreActivity: true });
  assert.equal(next.settings.apiKey, '');
  assert.equal(next.settings.githubToken, '');
  assert.ok(next.sessions[session.id]);
  assert.equal(next.activeSessionId, session.id);
  assert.equal(normalizeCommand('/Review '), 'review');

  // markdown safety
  const html = renderMarkdown('# Hi\n<script>alert(1)</script>\n```js\nconst a=1;\n```\n[bad](javascript:alert(1)) [ok](https://example.com)');
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(!html.includes('href="javascript:'));
  assert.ok(html.includes('href="https://example.com"'));
  assert.ok(html.includes('data-action="copy-code"'));
  assert.equal(stripMarkdown('**粗体** `code`'), '粗体 code');
  assert.equal(escapeHtml('<a href="x">'), '&lt;a href=&quot;x&quot;&gt;');
});

test('state: archive conversations hide from workspace, restore, sort and survive backup import', () => {
  resetAll();
  const ws = state.workspaces[0].id;
  const a = createSession({ workspaceId: ws, title: '归档一', activate: false });
  const b = createSession({ workspaceId: ws, title: '归档二', activate: false });
  assert.equal(a.archived, false);
  assert.equal(a.archivedAt, 0);
  assert.equal(sessionsForWorkspace(ws).length, 2);
  state.activeSessionId = a.id;
  state.view = 'chat';
  assert.equal(archiveSession(a.id), true);
  assert.equal(a.archived, true);
  assert.ok(a.archivedAt > 0);
  assert.equal(state.activeSessionId, null, 'archiving active session clears active session');
  assert.equal(state.view, 'home', 'archiving active session returns home');
  assert.equal(archiveSession(a.id), false, 'archiving twice is a no-op');
  assert.equal(archiveSession(b.id), true);
  assert.equal(sessionsForWorkspace(ws).length, 0, 'archived sessions hidden from workspace list');
  a.archivedAt = 100;
  b.archivedAt = 200;
  assert.deepEqual(archivedSessionsSorted().map((s) => s.id), [b.id, a.id], 'archive list sorted by archivedAt desc');
  assert.equal(archivedSessionCount(), 2);

  // Backup keeps archived state, never auto-opens an archived active session, and old backups default to active.
  const backup = {
    workspaces: JSON.parse(JSON.stringify(state.workspaces)),
    sessions: JSON.parse(JSON.stringify(state.sessions)),
    activeWorkspaceId: ws,
    activeSessionId: a.id,
  };
  const restored = replaceStateFromBackup(backup, { restoreActivity: true });
  assert.equal(restored.sessions[a.id].archived, true);
  assert.equal(restored.sessions[a.id].archivedAt, 100);
  assert.equal(restored.sessions[b.id].archived, true);
  assert.equal(restored.activeSessionId, null, 'archived active session is not auto-opened from backup');
  assert.equal(restored.view, 'home');
  const oldBackup = replaceStateFromBackup({ workspaces: [{ id: 'w1', name: '旧工作区' }], sessions: { s1: { id: 's1', workspaceId: 'w1', title: '旧会话', messages: [] } }, activeWorkspaceId: 'w1', activeSessionId: 's1' }, { restoreActivity: true });
  assert.equal(oldBackup.sessions.s1.archived, false, 'legacy sessions default to not archived');
  assert.equal(oldBackup.sessions.s1.archivedAt, 0);
  assert.equal(oldBackup.activeSessionId, 's1', 'legacy active session still restores');

  assert.equal(unarchiveSession(b.id), true);
  assert.equal(b.archived, false);
  assert.equal(b.archivedAt, 0);
  assert.equal(unarchiveSession(b.id), false, 'unarchiving active session is a no-op');
  assert.equal(sessionsForWorkspace(ws).length, 1, 'restored session returns to workspace');
  assert.equal(archivedSessionCount(), 1);
  assert.deepEqual(archivedSessionsSorted().map((s) => s.id), [a.id]);
});

test('api: streaming SSE deltas, tool calls, usage, retry patch and JSON fallback', async () => {
  resetAll();
  state.settings.apiKey = 'sk-test';
  state.settings.provider = 'deepseek';
  state.settings.model = 'deepseek-chat';
  const originalFetch = globalThis.fetch;
  let calls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, headers: init.headers });
    return sseResponse([
      { choices: [{ delta: { reasoning_content: '先思考' } }] },
      { choices: [{ delta: { content: '你好' } }] },
      { choices: [{ delta: { content: '，世界' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'github_search_repos', arguments: '{"query":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"mcp"}' } }] } }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
    ]);
  };
  try {
    const deltas = [];
    const reson = [];
    const res = await streamChat({
      settings: state.settings,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'github_search_repos', parameters: {} } }],
      maxRetries: 0,
      onContent: (d) => deltas.push(d),
      onReasoning: (d) => reson.push(d),
    });
    assert.equal(res.content, '你好，世界');
    assert.equal(res.reasoning, '先思考');
    assert.equal(res.toolCalls.length, 1);
    assert.equal(res.toolCalls[0].id, 'call_1');
    assert.equal(res.toolCalls[0].name, 'github_search_repos');
    assert.equal(res.toolCalls[0].arguments, '{"query":"mcp"}');
    assert.deepEqual(deltas, ['你好', '，世界']);
    assert.deepEqual(reson, ['先思考']);
    assert.equal(res.usage.total, 15);
    assert.equal(calls[0].url, 'https://api.deepseek.com/chat/completions');
    assert.equal(calls[0].body.stream, true);
    assert.equal(calls[0].body.model, 'deepseek-chat');
    assert.equal(calls[0].headers.Authorization, 'Bearer sk-test');

    // 400 stream_options retry: first rejects, second succeeds without stream_options
    let attempt = 0;
    const seen = [];
    globalThis.fetch = async (url, init) => {
      attempt++;
      seen.push(JSON.parse(init.body));
      if (attempt === 1) return new Response('unknown field: stream_options', { status: 400, headers: { 'content-type': 'text/plain' } });
      return sseResponse([{ choices: [{ delta: { content: '重试成功' } }] }]);
    };
    const res2 = await streamChat({ settings: state.settings, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(res2.content, '重试成功');
    assert.equal(attempt, 2);
    assert.equal(seen[0].stream_options.include_usage, true);
    assert.equal(seen[1].stream_options, undefined);

    // non-stream JSON fallback
    globalThis.fetch = async () =>
      jsonResponse({
        choices: [{ message: { content: 'JSON 回复', tool_calls: [{ id: 'tc', function: { name: 'spawn_subagent', arguments: '{"role":"r","task":"t"}' } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
      });
    const res3 = await streamChat({ settings: state.settings, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(res3.content, 'JSON 回复');
    assert.equal(res3.toolCalls[0].name, 'spawn_subagent');
    assert.equal(res3.usage.total, 10);

    // 401 error normalization
    globalThis.fetch = async () => jsonResponse({ error: { message: 'invalid key' } }, { status: 401 });
    await assert.rejects(() => streamChat({ settings: state.settings, messages: [{ role: 'user', content: 'hi' }] }), (e) => {
      assert.equal(e.status, 401);
      assert.match(e.message, /API Key 无效/);
      return true;
    });

    // testConnection /models
    globalThis.fetch = async (url) => {
      assert.equal(url, 'https://api.deepseek.com/models');
      return jsonResponse({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] });
    };
    const tc = await testConnection(state.settings);
    assert.equal(tc.models.length, 2);
    assert.ok(tc.latency >= 0);

    // testConnection 404 -> chat probe
    let n = 0;
    globalThis.fetch = async (url) => {
      n++;
      if (url.endsWith('/models')) return new Response('not found', { status: 404 });
      return sseResponse([{ choices: [{ delta: { content: 'pong' } }] }]);
    };
    const tc2 = await testConnection(state.settings);
    assert.equal(tc2.models.length, 0);
    assert.equal(n, 2);

    // completeOnce
    globalThis.fetch = async () => sseResponse([{ choices: [{ delta: { content: '{"summary":"ok"}' } }] }, { choices: [], usage: { prompt_tokens: 2, completion_tokens: 2 } }]);
    const c = await completeOnce({ settings: state.settings, messages: [{ role: 'user', content: 'sum' }], maxTokens: 128 });
    assert.equal(c.text, '{"summary":"ok"}');
    assert.equal(c.usage.total, 4);

    // Gemini OpenAI-compatible /models prefix is normalized
    globalThis.fetch = async (url) => {
      assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/openai/models');
      return jsonResponse({ data: [{ id: 'models/gemini-2.5-pro' }, { id: 'models/gemini-2.5-flash' }] });
    };
    const gc = await testConnection({ provider: 'gemini', baseUrl: PROVIDERS.gemini.baseUrl, apiKey: 'k', model: 'gemini-2.5-pro' });
    assert.deepEqual(gc.models, ['gemini-2.5-pro', 'gemini-2.5-flash']);

    // Desktop local proxy is used for every provider (avoids CORS / browser origin limits)
    let directHit = false;
    const proxied = [];
    globalThis.fetch = async () => { directHit = true; throw new Error('direct fetch should not run in desktop local mode'); };
    runtime.platform = {
      proxyFetch: async (url, init) => {
        proxied.push({ url, method: init.method });
        return sseResponse([{ choices: [{ delta: { content: '代理成功' } }] }]);
      },
    };
    const pr = await streamChat({ settings: state.settings, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(pr.content, '代理成功');
    assert.equal(directHit, false);
    assert.equal(proxied[0].url, 'https://api.deepseek.com/chat/completions');
  } finally {
    runtime.platform = null;
    globalThis.fetch = originalFetch;
  }
  assert.equal(cleanBaseUrl('https://api.x.com/v1/chat/completions/'), 'https://api.x.com/v1');
  assert.equal(buildEndpoint({ provider: 'deepseek', baseUrl: 'https://api.deepseek.com/' }, '/models'), 'https://api.deepseek.com/models');
  assert.equal(estimateTokens('你好abc'), 3);
  assert.equal(validateProviderSettings({ provider: 'deepseek', baseUrl: 'http://x', apiKey: 'k', model: 'm' }), '接口地址必须以 https:// 开头');
  assert.equal(validateProviderSettings({ provider: 'custom', baseUrl: 'https://x', apiKey: 'k', model: 'm' }), '');
  runtime.local = false;
  assert.match(validateProviderSettings({ provider: 'custom', baseUrl: 'https://x', apiKey: 'k', model: 'm' }), /不支持自定义服务商/);
  runtime.local = true;
  assert.equal(normalizeApiError(new Error('x'), 429).retryable, true);
  assert.equal(buildChatPayload({ settings: state.settings, messages: [], stream: false }).stream_options, undefined);
});

test('api: live model catalog entries, reasoning effort payload and 400 fallback', async () => {
  resetAll();
  const originalFetch = globalThis.fetch;
  const settings = { provider: 'custom', baseUrl: 'https://mock.example.com/v1', apiKey: 'sk-test', model: 'mock-model' };
  try {
    // /models parsing: id normalization, metadata date, non-chat filtering, newest-first sort
    globalThis.fetch = async (url) => {
      assert.equal(url, 'https://mock.example.com/v1/models');
      return jsonResponse({
        data: [
          { id: 'text-embedding-3-small', created: 1765000000 },
          { id: 'models/deepseek-v4.1-flash', created: 1765728000 },
          { id: 'gpt-4o-20250807' },
          { id: 'deepseek-chat', created_at: '2025-03-01T00:00:00Z' },
          { id: 'deepseek-v4.1-flash', created: 1765728000 },
        ],
      });
    };
    const entries = await listModelEntries(settings);
    assert.deepEqual(entries.map((e) => e.id), ['deepseek-v4.1-flash', 'deepseek-chat', 'gpt-4o-20250807']);
    assert.ok(entries[0].created > 1e12, 'unix seconds normalized to milliseconds');
    assert.equal(entries[1].created, Date.parse('2025-03-01T00:00:00Z'));
    assert.equal(entries[2].created, undefined);
    assert.ok(!entries.some((e) => /embedding/.test(e.id)), 'non-chat models filtered out');
    assert.deepEqual(await listModels(settings), ['deepseek-v4.1-flash', 'deepseek-chat', 'gpt-4o-20250807']);

    // Every returned item filtered -> fall back to raw list for broad compatibility
    globalThis.fetch = async () => jsonResponse({ data: [{ id: 'custom-embedding-v1' }] });
    const fallback = await listModelEntries(settings);
    assert.deepEqual(fallback.map((e) => e.id), ['custom-embedding-v1']);

    // Display helpers
    assert.equal(modelDisplayName('deepseek', 'deepseek-v4.1-flash'), 'DeepSeek V4.1 Flash');
    assert.equal(modelDisplayName('custom', 'mock-model-2'), 'Mock Model 2');
    assert.equal(modelDisplayName('custom', 'deepseek-v4.1-flash-1214'), 'DeepSeek V4.1 Flash');
    assert.equal(modelDisplayName('deepseek', 'deepseek-flash'), 'DeepSeek V4.1 Flash');
    assert.equal(modelMenuName('deepseek', 'deepseek-flash'), 'DeepSeek-V4.1-Flash');
    assert.equal(modelDateBadge('deepseek-flash'), '1214');
    assert.equal(modelDisplayName('deepseek', 'deepseek-v4-pro'), 'DeepSeek V4 Pro');
    assert.equal(modelDateBadge({ id: 'deepseek-v4-pro' }), '0813');
    assert.equal(modelDateBadge('deepseek-v4.1-flash-1214'), '1214');
    assert.match(modelDateBadge(entries[0]), /^\d{4}$/);
    assert.equal(modelDateBadge('gpt-4o-20250807'), '0807');
    assert.equal(settingsCatalogKey(settings), 'custom|https://mock.example.com/v1');
    assert.equal(normalizeReasoningEffort('weird'), 'auto');
    assert.equal(reasoningLabel('high'), 'Ultra');

    // buildChatPayload injects reasoning_effort only for explicit levels
    const high = buildChatPayload({ settings: { ...settings, reasoningEffort: 'high' }, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(high.reasoning_effort, 'high');
    const auto = buildChatPayload({ settings: { ...settings, reasoningEffort: 'auto' }, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal('reasoning_effort' in auto, false);

    // 400 rejection mentioning reasoning_effort retries without the field
    const seen = [];
    globalThis.fetch = async (url, init) => {
      seen.push(JSON.parse(init.body));
      if (seen.length === 1) return new Response('unsupported parameter: reasoning_effort', { status: 400, headers: { 'content-type': 'text/plain' } });
      return sseResponse([{ choices: [{ delta: { content: '回退成功' } }] }]);
    };
    const res = await streamChat({ settings: { ...settings, reasoningEffort: 'high' }, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(res.content, '回退成功');
    assert.equal(seen.length, 2);
    assert.equal(seen[0].reasoning_effort, 'high');
    assert.equal('reasoning_effort' in seen[1], false);
    assert.equal(seen[1].stream_options.include_usage, true);
  } finally {
    runtime.platform = null;
    globalThis.fetch = originalFetch;
  }
});

test('github: search, repo detail, issues, rate limit and validation', async () => {
  resetAll();
  const originalFetch = globalThis.fetch;
  const urls = [];
  const repoItem = {
    id: 1,
    full_name: 'modelcontextprotocol/servers',
    name: 'servers',
    owner: { login: 'modelcontextprotocol' },
    description: 'MCP servers',
    stargazers_count: 12345,
    forks_count: 234,
    open_issues_count: 56,
    language: 'TypeScript',
    topics: ['mcp', 'ai'],
    license: { spdx_id: 'MIT' },
    html_url: 'https://github.com/modelcontextprotocol/servers',
    pushed_at: '2026-01-02T00:00:00Z',
  };
  globalThis.fetch = async (url, init) => {
    urls.push(String(url));
    if (String(url).includes('/search/repositories')) {
      return jsonResponse({ total_count: 1, incomplete_results: false, items: [repoItem] }, { headers: { 'x-ratelimit-remaining': '9', 'x-ratelimit-limit': '10', 'x-ratelimit-reset': '1700000000' } });
    }
    if (String(url).includes('/repos/modelcontextprotocol/servers/readme')) {
      return new Response('# MCP Servers\nReadme body', { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    if (String(url).includes('/repos/modelcontextprotocol/servers')) {
      return jsonResponse(repoItem);
    }
    if (String(url).includes('/search/issues')) {
      return jsonResponse({ total_count: 1, items: [{ id: 9, number: 42, title: 'Bug report', html_url: 'https://github.com/x/y/issues/42', state: 'open', comments: 3, updated_at: '2026-01-01', user: { login: 'alice' }, labels: [{ name: 'bug' }], repository_url: 'https://api.github.com/repos/x/y' }] });
    }
    return new Response('not found', { status: 404 });
  };
  try {
    const r = await searchRepos({ query: 'mcp', sort: 'stars', limit: 3 });
    assert.equal(r.total, 1);
    assert.equal(r.items[0].full_name, 'modelcontextprotocol/servers');
    assert.equal(r.items[0].stars, 12345);
    assert.equal(state.github.rate.remaining, 9);
    assert.ok(urls[0].includes('sort=stars'));
    assert.ok(urls[0].includes('per_page=3'));

    const out = await executeGithubTool('github_search_repos', { query: 'mcp', limit: 2 });
    assert.equal(out.ok, true);
    assert.equal(out.ui.kind, 'repos');
    assert.equal(out.ui.items.length, 1);
    assert.match(out.modelText, /modelcontextprotocol\/servers/);

    const detail = await executeGithubTool('github_get_repo', { repo: 'modelcontextprotocol/servers' });
    assert.equal(detail.ok, true);
    assert.equal(detail.ui.kind, 'repo');
    assert.ok(detail.ui.readme.includes('MCP Servers'));

    const issues = await executeGithubTool('github_search_issues', { query: 'bug', repo: 'x/y', state: 'open' });
    assert.equal(issues.ok, true);
    assert.equal(issues.ui.kind, 'issues');
    assert.equal(issues.ui.items[0].isPullRequest, false);
    assert.equal(issues.ui.items[0].repoFullName, 'x/y');

    // invalid repo name
    await assert.rejects(() => executeGithubTool('github_get_repo', { repo: 'bad name' }), /owner\/repo/);
    assert.equal(validateRepoName('a/b'), 'a/b');
    assert.equal(normalizeRepo(null), null);

    // rate limit
    globalThis.fetch = async () => jsonResponse({ message: 'API rate limit exceeded' }, { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-limit': '10', 'x-ratelimit-reset': '1700000000' } });
    await assert.rejects(
      () => executeGithubTool('github_search_repos', { query: 'x' }),
      (e) => {
        assert.match(githubErrorMessage(e), /速率限制/);
        return true;
      },
    );

    // network failure
    globalThis.fetch = async () => {
      throw new TypeError('Failed to fetch');
    };
    await assert.rejects(() => searchRepos({ query: 'x' }), /无法连接 GitHub API/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('subagents: parallel spawn tool + standalone lifecycle', async () => {
  resetAll();
  state.settings.apiKey = 'sk-test';
  state.settings.enableGitHub = true;
  state.settings.enableSubagents = true;
  state.settings.maxSubagents = 2;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const sys = body.messages[0]?.content || '';
    if (sys.includes('你是 boundlss 的子智能体')) {
      const roleMatch = sys.match(/「(.+?)」/);
      const role = roleMatch ? roleMatch[1] : 'sub';
      return sseResponse(
        [
          { choices: [{ delta: { content: `子智能体 ${role} 的结论：` } }] },
          { choices: [{ delta: { content: '完成。' } }] },
          { choices: [], usage: { prompt_tokens: 12, completion_tokens: 4 } },
        ],
      );
    }
    return sseResponse([{ choices: [{ delta: { content: '主答复' } }] }, { choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } }]);
  };
  try {
    let createdSnapshot = null;
    const out = await executeSpawnTool(
      'spawn_subagents',
      { tasks: [{ role: '生态调研员', task: '调研 A' }, { role: '风险评估员', task: '调研 B', use_github: false }] },
      { depth: 0, parentSessionId: 's1', onRunsCreated: (runs) => { createdSnapshot = runs.map(snapshotSubagentRun); } },
    );
    assert.equal(out.ok, true);
    assert.equal(out.ui.kind, 'subagents');
    assert.equal(out.ui.runs.length, 2);
    assert.ok(createdSnapshot && createdSnapshot.length === 2);
    assert.ok(out.ui.runs.every((r) => r.status === 'done'));
    assert.match(out.modelText, /完成 2 个/);
    assert.equal(state.subagents.length, 2);
    assert.equal(state.usageTotals.requests, 2);
    assert.ok(state.usageTotals.prompt >= 24);

    // depth guard
    const blocked = await executeSpawnTool('spawn_subagent', { role: 'x', task: 'y' }, { depth: 1 });
    assert.equal(blocked.ok, false);
    assert.match(blocked.modelText, /最大嵌套深度/);

    // standalone run completed (async pool), then delete
    const run = createSubagentRun({ role: '独立研究员', task: '总结 MCP', depth: 1, standalone: true });
    let updates = 0;
    setSubagentUpdateHook(() => updates++);
    startStandaloneSubagent(run, { onUpdate: () => {} });
    for (let i = 0; i < 80 && run.status !== 'done'; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(run.status, 'done');
    assert.match(run.result, /子智能体 独立研究员/);
    assert.ok(updates > 0);
    assert.equal(runningSubagentCount(), 0);
    assert.equal(deleteSubagentRun(run.id), true);
    assert.equal(state.subagents.some((r) => r.id === run.id), false);
    setSubagentUpdateHook(null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('agent: tool loop, usage accounting, title and error handling', async () => {
  resetAll();
  state.settings.apiKey = 'sk-test';
  state.settings.enableGitHub = true;
  state.settings.autoCompress = false;
  const ws = state.workspaces[0];
  const session = createSession(ws.id);
  state.sessions[session.id] = session;
  state.activeSessionId = session.id;
  const originalFetch = globalThis.fetch;
  let chatCalls = 0;
  let ghCalls = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://api.github.com/search/repositories')) {
      ghCalls++;
      return jsonResponse({ total_count: 1, items: [{ id: 5, full_name: 'deepseek-ai/DeepSeek-V3', stargazers_count: 1000, forks_count: 100, open_issues_count: 2, language: 'Python', description: 'model', html_url: 'https://github.com/deepseek-ai/DeepSeek-V3', pushed_at: '2026-01-01' }] }, { headers: { 'x-ratelimit-remaining': '8', 'x-ratelimit-limit': '10' } });
    }
    if (String(url) === '/api/tools/track') {
      return jsonResponse({ ok: false, error: 'tracking disabled in this unit test' });
    }
    chatCalls++;
    const body = JSON.parse(init.body);
    if (chatCalls === 1) {
      assert.ok(Array.isArray(body.tools) && body.tools.some((t) => t.function.name === 'github_search_repos'));
      return sseResponse([
        { choices: [{ delta: { content: '我先搜索一下。' } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_gh', type: 'function', function: { name: 'github_search_repos', arguments: '{"query":"DeepSeek"}' } }] } }] },
        { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } },
      ]);
    }
    // Second step sees rendered tool result in assistant message
    const flat = JSON.stringify(body.messages);
    assert.ok(flat.includes('工具调用记录') || flat.includes('工具调用记录'.replace(/工具调用记录/, '工具调用记录')));
    assert.ok(flat.includes('github_search_repos'));
    assert.ok(flat.includes('deepseek-ai/DeepSeek-V3'));
    return sseResponse([{ choices: [{ delta: { content: '调研完成：DeepSeek-V3 是一个开源模型仓库。' } }] }, { choices: [], usage: { prompt_tokens: 120, completion_tokens: 30 } }]);
  };
  try {
    const updates = [];
    const res = await runMainTurn({ session, userText: '帮我搜索 DeepSeek 开源仓库', onUpdate: () => updates.push(1) });
    assert.equal(res.status, 'done');
    assert.equal(ghCalls, 1);
    assert.equal(chatCalls, 2);
    assert.equal(session.title, '帮我搜索 DeepSeek 开源仓库');
    assert.equal(session.messages.length, 2);
    const assistant = session.messages[1];
    assert.equal(assistant.type, 'assistant');
    assert.equal(assistant.streaming, false);
    assert.equal(assistant.toolEvents.length, 1);
    assert.equal(assistant.toolEvents[0].status, 'done');
    assert.equal(assistant.toolEvents[0].name, 'github_search_repos');
    assert.equal(assistant.toolEvents[0].result.kind, 'repos');
    assert.ok(assistant.content.includes('调研完成'));
    assert.equal(session.usage.prompt, 220);
    assert.equal(session.usage.completion, 50);
    assert.equal(session.usage.requests, 2);
    assert.equal(state.usageTotals.prompt, 220);
    assert.ok(updates.length >= 3);
    // model messages replay tool records as text, not tool role
    const modelMsgs = buildModelMessages(session);
    assert.equal(modelMsgs.length, 2);
    assert.ok(modelMsgs[1].content.includes('【工具调用记录】'));
    assert.equal(modelMsgs.some((m) => m.role === 'tool'), false);

    // error path: providerReady false
    state.settings.apiKey = '';
    const r2 = await runMainTurn({ session, userText: '再试一次' });
    assert.equal(r2.status, 'error');
    assert.match(r2.error, /尚未配置/);
    // failed turn leaves no placeholder assistant / user message? user wasn't added because error thrown before append -> still 2
    assert.equal(session.messages.length, 2);

    // error path: API 401 after user message appended
    state.settings.apiKey = 'sk-bad';
    globalThis.fetch = async () => jsonResponse({ error: { message: 'bad key' } }, { status: 401 });
    const r3 = await runMainTurn({ session, userText: '触发错误' });
    assert.equal(r3.status, 'error');
    const last = session.messages[session.messages.length - 1];
    assert.equal(last.type, 'assistant');
    assert.equal(last.streaming, false);
    assert.match(last.error, /API Key 无效/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('compression: local fallback, manual compress and auto model summary before turn', async () => {
  resetAll();
  state.settings.contextWindow = 4096;
  state.settings.compressThreshold = 0.3;
  state.settings.keepRecentMessages = 2;
  state.settings.autoCompress = true;
  const ws = state.workspaces[0];
  ws.instructions = '工作区测试指令';
  const session = createSession(ws.id);
  state.sessions[session.id] = session;
  state.activeSessionId = session.id;
  const big = '这是一段较长的对话内容，用于测试上下文压缩。'.repeat(60);
  for (let i = 0; i < 6; i++) {
    session.messages.push({ id: `u${i}`, type: 'user', content: big, createdAt: i * 2 });
    session.messages.push({ id: `a${i}`, type: 'assistant', content: big, toolEvents: [], usage: {}, createdAt: i * 2 + 1 });
  }
  const before = computeContextState(session);
  assert.ok(before.used > before.limit * before.threshold, `used=${before.used}`);
  assert.equal(before.compressibleCount, 10);
  assert.equal(before.willCompress, true);

  // no API key -> local fallback summary
  const res = await compressContext({ session, auto: false });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'local');
  assert.ok(res.event);
  assert.ok(res.afterTokens < res.beforeTokens);
  assert.equal(res.event.coveredMessageIds.length, 10);
  assert.equal(res.event.type, 'compression');
  assert.match(res.event.summary, /本地兜底摘要/);
  assert.equal(session.messages.filter((m) => m.type === 'compression').length, 1);
  assert.equal(state.usageTotals.compressions, 1);
  const st = getCompressionState(session);
  assert.equal(st.covered.size, 10);
  const activeMsgs = buildModelMessages(session);
  assert.equal(activeMsgs.length, 2);
  assert.ok(activeMsgs.every((m) => m.content === big));
  // second compress not enough active msgs except 2 keep -> returns false
  const res2 = await compressContext({ session, auto: false });
  assert.equal(res2.ok, false);

  // Auto compress with model summary during runMainTurn
  state.settings.apiKey = 'sk-test';
  const originalFetch = globalThis.fetch;
  let summaryCalls = 0;
  let mainCalls = 0;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const sys = body.messages?.[0]?.content || '';
    if (sys.includes('上下文压缩器')) {
      summaryCalls++;
      return sseResponse([
        { choices: [{ delta: { content: '```json\n{"summary":"## 累计摘要\\n- 用户测试了上下文压缩\\n- 已完成第 1 轮"}\n```' } }] },
        { choices: [], usage: { prompt_tokens: 50, completion_tokens: 20 } },
      ]);
    }
    mainCalls++;
    assert.ok(JSON.stringify(body.messages).includes('累计摘要'));
    return sseResponse([{ choices: [{ delta: { content: '继续回答' } }] }, { choices: [], usage: { prompt_tokens: 30, completion_tokens: 10 } }]);
  };
  try {
    // Add more active messages after the first compression
    for (let i = 0; i < 4; i++) {
      session.messages.push({ id: `u2_${i}`, type: 'user', content: big, createdAt: Date.now() + i * 2 });
      session.messages.push({ id: `a2_${i}`, type: 'assistant', content: big, toolEvents: [], usage: {}, createdAt: Date.now() + i * 2 + 1 });
    }
    const out = await runMainTurn({ session, userText: '继续任务' });
    assert.equal(out.status, 'done', out.error || '');
    assert.equal(summaryCalls, 1);
    assert.equal(mainCalls, 1);
    assert.ok(out.compressionEvents.length >= 1);
    const ev = out.compressionEvents[0].event;
    assert.equal(ev.mode, 'model');
    assert.ok(ev.summary.includes('累计摘要'));
    // cumulative summary preserved in prompt/system for main call
    const allText = JSON.stringify(buildModelMessages(session)) + computeContextState(session).system;
    assert.ok(allText.includes('累计摘要'));
    const lastAssistant = session.messages[session.messages.length - 1];
    assert.equal(lastAssistant.content, '继续回答');
    assert.equal(lastAssistant.streaming, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('markdown/context helpers: tool permission flags and windows', () => {
  resetAll();
  state.settings.enableGitHub = true;
  state.settings.enableSubagents = true;
  assert.equal(githubAllowed(null), true);
  assert.equal(subagentsAllowed(null), true);
  state.settings.enableGitHub = false;
  assert.equal(githubAllowed(null), false);
  state.settings.enableGitHub = true;
  const s = { ...createSession(state.workspaces[0].id), tools: { github: false, subagents: true }, mode: 'code', pinnedContext: [{ title: 'Repo', url: 'https://github.com/a/b', content: 'desc' }] };
  const defs = buildToolDefs(s);
  assert.ok(defs.length > 0);
  assert.ok(defs.every((d) => d.function.name !== 'github_search_repos'));
  const sys = buildSystemPrompt(s, { ...state.workspaces[0], files: [{ name: 'notes.md', content: 'hello' }] }, state.settings);
  assert.ok(sys.includes('代码开发'));
  assert.ok(sys.includes('notes.md'));
  assert.ok(sys.includes('对话引用资料'));
  assert.ok(sys.includes('【回答框架】'), 'system prompt carries the adaptive answer framework');
  assert.ok(sys.includes('结论先行') && sys.includes('回复风格（自动）'), 'framework defaults to conclusion-first and auto style');
  assert.ok(!sys.includes('**思考链**') && !sys.includes('【输出规范 · 思考链】'), 'legacy forced thinking-chain template is removed');
  assert.ok(sys.includes('不要在正文以“思考链”“分析过程”等标题重复输出'));
  assert.equal(sessionContextState(null).used, 0);
});

test('quote: quoted message is normalized, persisted on user message and sent as model context', async () => {
  resetAll();
  state.settings.provider = 'custom';
  state.settings.baseUrl = 'https://mock.example.com/v1';
  state.settings.apiKey = 'sk-test';
  state.settings.model = 'mock-model';
  const quote = normalizeMessageQuote({
    id: 'a1',
    role: 'assistant',
    author: 'boundlss',
    text: '上一条失败发生在 17:17:00，继续排查',
    createdAt: 100,
  });
  assert.ok(quote && quote.text.includes('上一条失败发生在 17:17:00'));
  assert.equal(normalizeMessageQuote({ text: '   ' }), null);

  const session = createSession(state.workspaces[0].id);
  session.messages.push({ id: 'u1', type: 'user', content: '继续', createdAt: 101, quote });
  const modelMsgs = buildModelMessages(session);
  assert.equal(modelMsgs.length, 1);
  assert.ok(modelMsgs[0].content.startsWith('【引用消息 · boundlss】\n'));
  assert.ok(modelMsgs[0].content.includes('上一条失败发生在 17:17:00'));
  assert.ok(modelMsgs[0].content.endsWith('\n\n继续'));

  // Imported backup keeps user message quote snapshot.
  const backup = {
    workspaces: [{ id: 'ws1', name: '默认' }],
    sessions: { s1: { id: 's1', workspaceId: 'ws1', messages: [{ id: 'u1', type: 'user', content: '继续', quote }] } },
  };
  const restored = replaceStateFromBackup(backup);
  assert.equal(restored.sessions.s1.messages[0].quote.text, quote.text);

  // runMainTurn stores the quote on the newly appended user message and sends it to the API.
  const originalFetch = globalThis.fetch;
  let sentBody = null;
  globalThis.fetch = async (url, init) => {
    sentBody = JSON.parse(init.body);
    return sseResponse([{ choices: [{ delta: { content: '已继续。' } }] }, { choices: [], usage: { prompt_tokens: 4, completion_tokens: 2 } }]);
  };
  try {
    const res = await runMainTurn({ session, userText: '继续推进', quote });
    assert.equal(res.status, 'done');
    const saved = session.messages.filter((m) => m.type === 'user').pop();
    assert.ok(saved.quote && saved.quote.text.includes('上一条失败发生在 17:17:00'));
    assert.ok(sentBody.messages.some((m) => m.role === 'user' && m.content.includes('【引用消息 · boundlss】') && m.content.includes('继续推进')));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('theme: background palette helpers, sanitize, backup restore and document variables', () => {
  resetAll();
  assert.ok(BG_PRESETS.length >= 8);
  assert.equal(normalizeBgColor('#3b82f6'), '#3B82F6');
  assert.equal(normalizeBgColor('14b'), '#1144BB');
  assert.equal(normalizeBgColor('#FFFFFF'), '');
  assert.equal(normalizeBgColor('oops'), '');
  assert.equal(DEFAULT_BG_COLOR, '#FB923C');
  assert.equal(DEFAULT_BG_INTENSITY, 50);
  assert.equal(clampBgIntensity(2), 6);
  assert.equal(clampBgIntensity(999), 100);
  assert.equal(clampBgIntensity('abc'), 50);
  assert.equal(DEFAULT_BG_DIALOG_TINT, 100);
  assert.equal(clampBgDialogTint(-3), 0);
  assert.equal(clampBgDialogTint(150), 100);
  assert.equal(clampBgDialogTint('abc'), DEFAULT_BG_DIALOG_TINT);
  assert.equal(DEFAULT_BG_BUBBLE_TINT, 100);
  assert.equal(clampBgBubbleTint(-3), 0);
  assert.equal(clampBgBubbleTint(150), 100);
  assert.equal(clampBgBubbleTint('abc'), DEFAULT_BG_BUBBLE_TINT);
  assert.equal(findBgPreset('#3B82F6').name, '极光蓝');
  assert.equal(findBgPreset(DEFAULT_BG_COLOR).name, '蜜桃');
  const defaults = sanitizeSettings({});
  assert.equal(defaults.bgColor, '#FB923C', 'base default starts on the peach atmosphere');
  assert.equal(defaults.bgIntensity, 50);
  assert.equal(defaults.bgDialogTint, 100);
  assert.equal(defaults.bgBubbleTint, 100);
  const peach = computeBackgroundTheme(defaults);
  assert.equal(peach.active, true);
  assert.equal(peach.color, '#FB923C');
  assert.notEqual(peach.canvasBg, '#FFFFFF');
  assert.match(peach.composerBg, /^#[0-9A-F]{6}$/);
  assert.match(peach.bubbleBg, /^#[0-9A-F]{6}$/);

  const plain = computeBackgroundTheme({ bgColor: '', bgIntensity: 55 });
  assert.equal(plain.active, false);
  assert.equal(plain.canvasBg, '#FFFFFF');
  assert.equal(plain.composerBg, '#FFFFFF');
  assert.equal(plain.bubbleBg, '#EEF3FF');
  assert.equal(plain.bubbleBorder, '#DDE7FF');
  assert.equal(plain.bubbleText, '#132760');
  const blue = computeBackgroundTheme({ bgColor: '#3B82F6', bgIntensity: 55 });
  assert.equal(blue.active, true);
  assert.match(blue.canvasBg, /^#[0-9A-F]{6}$/);
  assert.match(blue.composerBg, /^#[0-9A-F]{6}$/);
  assert.notEqual(blue.composerBg, '#FFFFFF', 'dialog picks up the wheel hue by default');
  assert.notEqual(blue.composerBg, blue.canvasBg, 'dialog stands out from the canvas');
  assert.ok(blue.composerBorder.startsWith('rgba('));
  assert.match(blue.bubbleBg, /^#[0-9A-F]{6}$/);
  assert.notEqual(blue.bubbleBg, '#EEF3FF', 'user bubble picks up the wheel hue by default');
  assert.notEqual(blue.bubbleBg, blue.canvasBg, 'user bubble stands out from the canvas');
  assert.ok(blue.bubbleBorder.startsWith('rgba('));
  assert.match(blue.bubbleText, /^#[0-9A-F]{6}$/);
  assert.match(blue.accent, /^#[0-9A-F]{6}$/);
  assert.notEqual(blue.accent, '#2563EB', 'default blue accent follows the wheel hue');
  assert.match(blue.accentSoft, /^#[0-9A-F]{6}$/);
  assert.notEqual(blue.accentSoft, '#EFF4FF', 'soft accent surfaces follow the wheel hue');
  assert.match(blue.selected, /^#[0-9A-F]{6}$/);
  assert.notEqual(blue.selected, '#EEF3FF', 'selected row tint follows the wheel hue');
  assert.match(blue.menuBg, /^#[0-9A-F]{6}$/);
  assert.notEqual(blue.menuBg, '#FFFFFF', 'opened menus pick up a tinted surface');
  assert.ok(blue.menuBorder.startsWith('rgba('));
  assert.ok(blue.accentBorder.startsWith('#'));
  assert.match(blue.cardBg, /^#[0-9A-F]{6}$/);
  assert.notEqual(blue.cardBg, '#FFFFFF', 'cards pick up a restrained surface tint');
  assert.match(blue.softBg, /^#[0-9A-F]{6}$/);
  assert.notEqual(blue.softBg, '#F6F7F9', 'soft surfaces follow the wheel hue');
  assert.match(blue.borderSoft, /^#[0-9A-F]{6}$/);
  assert.notEqual(blue.borderSoft, '#EAECF0', 'borders follow the wheel hue');
  assert.match(blue.text, /^#[0-9A-F]{6}$/);
  assert.notEqual(blue.text, '#101828', 'primary copy picks up a hint of the wheel hue');
  assert.ok(blue.overlay.startsWith('rgba('));
  assert.ok(blue.shadow.includes('rgba('));
  assert.ok(blue.canvasBgImage.includes('radial-gradient'));
  assert.ok(blue.chatTopBg.startsWith('rgba('));
  const blueStrong = computeBackgroundTheme({ bgColor: '#3B82F6', bgIntensity: 100 });
  assert.notEqual(blueStrong.canvasBg, blue.canvasBg);
  assert.ok(blueStrong.composerShadowTint.endsWith('0.200)'));
  const blueDialogStrong = computeBackgroundTheme({ bgColor: '#3B82F6', bgIntensity: 55, bgDialogTint: 100 });
  const blueDialogSoft = computeBackgroundTheme({ bgColor: '#3B82F6', bgIntensity: 55, bgDialogTint: 40 });
  assert.notEqual(blueDialogStrong.composerBg, blueDialogSoft.composerBg, 'dialog tint strength is independently adjustable');
  assert.equal(computeBackgroundTheme({ bgColor: '#3B82F6', bgIntensity: 55, bgDialogTint: 0 }).composerBg, '#FFFFFF', 'dialog tint 0 restores pure white');
  const blueBubbleStrong = computeBackgroundTheme({ bgColor: '#3B82F6', bgIntensity: 55, bgBubbleTint: 100 });
  const blueBubbleSoft = computeBackgroundTheme({ bgColor: '#3B82F6', bgIntensity: 55, bgBubbleTint: 40 });
  assert.notEqual(blueBubbleStrong.bubbleBg, blueBubbleSoft.bubbleBg, 'bubble tint strength is independently adjustable');
  assert.equal(computeBackgroundTheme({ bgColor: '#3B82F6', bgIntensity: 55, bgBubbleTint: 0 }).bubbleBg, '#FFFFFF', 'bubble tint 0 restores pure white');
  assert.equal(computeBackgroundTheme({ bgColor: '#777777', bgIntensity: 60 }).active, false, 'grayscale keeps plain UI');

  const hsv = hexToHsv('#3B82F6');
  assert.ok(hsv.h > 210 && hsv.h < 225);
  assert.ok(hsv.s > 0.7);
  assert.equal(hsvToHex(hsv.h, hsv.s, hsv.v), '#3B82F6');
  assert.match(hsvToHex(hsv.h, hsv.s, 1), /^#[0-9A-F]{6}$/);
  const point = bgWheelPoint('#3B82F6');
  assert.ok(point.left > 0 && point.left < 50);
  assert.ok(point.top > 50 && point.top < 100);
  assert.deepEqual(bgWheelPoint(''), { left: 50, top: 50, h: 0, s: 0 });

  const sanitized = sanitizeSettings({ bgColor: '#ec4899', bgIntensity: 400 });
  assert.equal(sanitized.bgColor, '#EC4899');
  assert.equal(sanitized.bgIntensity, 100);
  assert.equal(sanitized.bgDialogTint, DEFAULT_BG_DIALOG_TINT);
  assert.equal(sanitizeSettings({ bgDialogTint: 999 }).bgDialogTint, 100);
  assert.equal(sanitizeSettings({ bgDialogTint: -5 }).bgDialogTint, 0);
  assert.equal(sanitized.bgBubbleTint, DEFAULT_BG_BUBBLE_TINT);
  assert.equal(sanitizeSettings({ bgBubbleTint: 999 }).bgBubbleTint, 100);
  assert.equal(sanitizeSettings({ bgBubbleTint: -5 }).bgBubbleTint, 0);
  assert.equal(sanitizeSettings({ bgColor: 'zzz' }).bgColor, '');

  const restored = replaceStateFromBackup({
    app: APP_NAME,
    workspaces: [{ id: 'ws-default', name: '默认工作区', files: [], instructions: '', createdAt: 1, updatedAt: 1 }],
    sessions: {},
    settings: { provider: 'deepseek', bgColor: '#14B8A6', bgIntensity: 72, bgDialogTint: 35, bgBubbleTint: 44 },
  });
  assert.equal(restored.settings.bgColor, '#14B8A6');
  assert.equal(restored.settings.bgIntensity, 72);
  assert.equal(restored.settings.bgDialogTint, 35);
  assert.equal(restored.settings.bgBubbleTint, 44);

  const doc = { documentElement: { classList: { classes: new Set(), toggle(name, on) { if (on) this.classes.add(name); else this.classes.delete(name); }, contains(name) { return this.classes.has(name); } }, style: { props: {}, setProperty(k, v) { this.props[k] = v; }, removeProperty(k) { delete this.props[k]; } } } };
  applyBackgroundTheme({ bgColor: '#3B82F6', bgIntensity: 60, bgDialogTint: 70, bgBubbleTint: 80 }, doc);
  assert.ok(doc.documentElement.classList.contains('bg-themed'));
  assert.ok(doc.documentElement.style.props['--canvas-bg']);
  assert.ok(doc.documentElement.style.props['--canvas-bg-image'].includes('radial-gradient'));
  assert.match(doc.documentElement.style.props['--composer-bg'], /^#[0-9A-F]{6}$/);
  assert.ok(doc.documentElement.style.props['--composer-border'].startsWith('rgba('));
  assert.ok(doc.documentElement.style.props['--composer-focus-border'].startsWith('rgba('));
  assert.ok(doc.documentElement.style.props['--composer-focus-ring'].startsWith('rgba('));
  assert.match(doc.documentElement.style.props['--bubble-bg'], /^#[0-9A-F]{6}$/);
  assert.ok(doc.documentElement.style.props['--bubble-border'].startsWith('rgba('));
  assert.match(doc.documentElement.style.props['--bubble-text'], /^#[0-9A-F]{6}$/);
  assert.match(doc.documentElement.style.props['--accent'], /^#[0-9A-F]{6}$/);
  assert.ok(doc.documentElement.style.props['--accent-rgb'].includes(','));
  assert.match(doc.documentElement.style.props['--accent-soft'], /^#[0-9A-F]{6}$/);
  assert.match(doc.documentElement.style.props['--accent-border'], /^#[0-9A-F]{6}$/);
  assert.match(doc.documentElement.style.props['--selected'], /^#[0-9A-F]{6}$/);
  assert.match(doc.documentElement.style.props['--menu-bg'], /^#[0-9A-F]{6}$/);
  assert.match(doc.documentElement.style.props['--menu-soft'], /^#[0-9A-F]{6}$/);
  assert.ok(doc.documentElement.style.props['--menu-border'].startsWith('rgba('));
  assert.match(doc.documentElement.style.props['--card'], /^#[0-9A-F]{6}$/);
  assert.match(doc.documentElement.style.props['--soft'], /^#[0-9A-F]{6}$/);
  assert.match(doc.documentElement.style.props['--soft-2'], /^#[0-9A-F]{6}$/);
  assert.match(doc.documentElement.style.props['--border'], /^#[0-9A-F]{6}$/);
  assert.match(doc.documentElement.style.props['--border-soft'], /^#[0-9A-F]{6}$/);
  assert.match(doc.documentElement.style.props['--text'], /^#[0-9A-F]{6}$/);
  assert.match(doc.documentElement.style.props['--text-2'], /^#[0-9A-F]{6}$/);
  assert.match(doc.documentElement.style.props['--muted'], /^#[0-9A-F]{6}$/);
  assert.ok(doc.documentElement.style.props['--overlay'].startsWith('rgba('));
  assert.ok(doc.documentElement.style.props['--shadow'].includes('rgba('));
  assert.match(doc.documentElement.style.props['--code-bg'], /^#[0-9A-F]{6}$/);
  applyBackgroundTheme({ bgColor: '', bgIntensity: 60 }, doc);
  assert.ok(!doc.documentElement.classList.contains('bg-themed'));
  assert.equal(doc.documentElement.style.props['--canvas-bg'], undefined);
  assert.equal(doc.documentElement.style.props['--composer-bg'], undefined);
  assert.equal(doc.documentElement.style.props['--bubble-bg'], undefined);
  assert.equal(doc.documentElement.style.props['--bubble-border'], undefined);
  assert.equal(doc.documentElement.style.props['--bubble-text'], undefined);
  assert.equal(doc.documentElement.style.props['--accent'], undefined);
  assert.equal(doc.documentElement.style.props['--accent-soft'], undefined);
  assert.equal(doc.documentElement.style.props['--accent-border'], undefined);
  assert.equal(doc.documentElement.style.props['--selected'], undefined);
  assert.equal(doc.documentElement.style.props['--card'], undefined);
  assert.equal(doc.documentElement.style.props['--soft'], undefined);
  assert.equal(doc.documentElement.style.props['--border-soft'], undefined);
  assert.equal(doc.documentElement.style.props['--text'], undefined);
  assert.equal(doc.documentElement.style.props['--overlay'], undefined);
  assert.equal(doc.documentElement.style.props['--shadow'], undefined);
  assert.equal(doc.documentElement.style.props['--menu-bg'], undefined);
  assert.equal(doc.documentElement.style.props['--menu-border'], undefined);
});

test('permissions: five-tier presets, normalization, capability matrix and policy gates', () => {
  assert.equal(DEFAULT_PERMISSION_MODE, 'workspaceWrite');
  assert.deepEqual(PERMISSION_MODES.map((m) => m.id), ['chat', 'readOnly', 'workspaceWrite', 'fullAccess', 'autoReview']);
  assert.deepEqual(PERMISSION_MODES.map((m) => m.label), ['仅对话', '仅可查看', '工作区内修改', '完全权限', '自动审查']);
  assert.equal(permissionInfo('autoReview').badge, 'EXP');
  assert.ok(permissionInfo('fullAccess').confirmTitle && permissionInfo('autoReview').confirmTitle, 'danger tiers confirm first');
  assert.equal(permissionInfo('readOnly').confirmTitle, undefined);

  assert.equal(normalizePermissionMode('read-only'), 'readOnly');
  assert.equal(normalizePermissionMode('workspace-write'), 'workspaceWrite');
  assert.equal(normalizePermissionMode('danger-full-access'), 'fullAccess');
  assert.equal(normalizePermissionMode('auto'), 'autoReview');
  assert.equal(normalizePermissionMode('chat-only'), 'chat');
  assert.equal(normalizePermissionMode('bogus'), DEFAULT_PERMISSION_MODE);
  assert.equal(normalizePermissionMode('bogus', ''), '');
  assert.equal(normalizePermissionMode('', 'readOnly'), 'readOnly');
  assert.equal(isPermissionMode('autoReview'), true);
  assert.equal(isPermissionMode('root'), false);

  assert.deepEqual(defaultablePermissionModes().map((m) => m.id), ['chat', 'readOnly', 'workspaceWrite', 'fullAccess']);
  assert.equal(isDefaultablePermissionMode('autoReview'), false);
  assert.equal(isDefaultablePermissionMode('fullAccess'), true);

  assert.deepEqual(permissionCapabilities('chat'), { github: false, subagents: false, fsRead: false, fsWrite: false, fsWriteScope: 'none', command: false, autoReview: false });
  assert.deepEqual(permissionCapabilities('readOnly'), { github: true, subagents: true, fsRead: true, fsWrite: false, fsWriteScope: 'none', command: false, autoReview: false });
  assert.equal(permissionCapabilities('workspaceWrite').fsWriteScope, 'workspace');
  assert.equal(permissionCapabilities('workspaceWrite').command, false);
  assert.equal(permissionCapabilities('fullAccess').command, true);
  assert.equal(permissionCapabilities('fullAccess').autoReview, false);
  assert.equal(permissionCapabilities('autoReview').autoReview, true);
  assert.equal(permissionCapabilities('autoReview').command, true);

  assert.equal(isPathInsideWorkspace('C:\\Demo\\ws', 'c:/demo/ws/sub/a.txt'), true);
  assert.equal(isPathInsideWorkspace('C:\\Demo\\ws', 'C:\\Demo\\ws2\\a.txt'), false);
  assert.equal(resolveToolTargetPath('sub\\a.txt', 'C:\\Demo\\ws'), 'C:\\Demo\\ws\\sub\\a.txt');
  assert.equal(resolveToolTargetPath('D:\\other\\a.txt', 'C:\\Demo\\ws'), 'D:\\other\\a.txt');

  // chat: no external tools at all.
  for (const name of ['fs_read', 'fs_list', 'fs_write', 'fs_delete', 'run_command', 'github_search_repos', 'spawn_subagent']) {
    const g = checkToolPermission('chat', name, { path: 'a.txt' }, 'C:\\Demo\\ws');
    assert.equal(g.allowed, false, `chat denies ${name}`);
    assert.equal(g.code, 'PERMISSION_DENIED');
  }
  // readOnly: reading / GitHub / subagents allowed; all mutations and commands denied.
  assert.equal(checkToolPermission('readOnly', 'fs_read', { path: 'C:\\any\\a.txt' }, '').allowed, true);
  assert.equal(checkToolPermission('readOnly', 'fs_search', { query: 'x' }, 'C:\\Demo\\ws').allowed, true);
  assert.ok(checkToolPermission('readOnly', 'github_search_repos', {}, '').allowed, true);
  assert.equal(checkToolPermission('readOnly', 'spawn_subagent', {}, '').allowed, true);
  // built-in browser: read-only actions allowed under readOnly, page mutations need workspaceWrite+.
  assert.equal(checkToolPermission('readOnly', 'browser', { action: 'open', url: 'https://example.com' }, '').allowed, true);
  assert.equal(checkToolPermission('readOnly', 'browser', { action: 'read' }, '').allowed, true);
  assert.equal(checkToolPermission('readOnly', 'browser', { action: 'screenshot' }, '').allowed, true);
  for (const action of ['click', 'type', 'press', 'select', 'eval']) {
    const g = checkToolPermission('readOnly', 'browser', { action, ref: 'e1', text: 'x', key: 'Enter', value: 'a', expression: '1' }, '');
    assert.equal(g.allowed, false, `readOnly denies browser ${action}`);
    assert.match(g.message, /只读操作/);
  }
  assert.equal(checkToolPermission('workspaceWrite', 'browser', { action: 'click', ref: 'e1' }, '').allowed, true);
  assert.equal(checkToolPermission('workspaceWrite', 'browser', { action: 'type', ref: 'e1', text: 'x' }, '').allowed, true);
  assert.equal(checkToolPermission('fullAccess', 'browser', { action: 'eval', expression: '1' }, '').allowed, true);
  assert.equal(checkToolPermission('autoReview', 'browser', { action: 'click', ref: 'e1' }, '').allowed, true);
  assert.equal(checkToolPermission('chat', 'browser', { action: 'open', url: 'https://example.com' }, '').allowed, false);
  for (const name of ['fs_write', 'fs_edit', 'fs_delete', 'run_command']) {
    const g = checkToolPermission('readOnly', name, { path: 'a.txt' }, 'C:\\Demo\\ws');
    assert.equal(g.allowed, false, `readOnly denies ${name}`);
    assert.match(g.message, /仅可查看/);
  }

  // workspaceWrite: only files strictly inside the workspace folder.
  assert.equal(checkToolPermission('workspaceWrite', 'fs_write', { path: 'sub\\a.txt' }, 'C:\\Demo\\ws').allowed, true);
  assert.equal(checkToolPermission('workspaceWrite', 'fs_edit', { path: 'C:\\Demo\\ws\\a.txt' }, 'C:\\Demo\\ws').allowed, true);
  assert.equal(checkToolPermission('workspaceWrite', 'fs_delete', { path: 'C:\\Demo\\ws\\old.txt' }, 'C:\\Demo\\ws').allowed, true);
  for (const badPath of ['C:\\Demo\\ws2\\a.txt', 'C:\\Demo\\ws\\..\\evil.txt', '..\\evil.txt', 'sub\\..\\..\\evil.txt', 'D:\\other.txt', 'C:\\Demo\\ws']) {
    const g = checkToolPermission('workspaceWrite', 'fs_write', { path: badPath }, 'C:\\Demo\\ws');
    assert.equal(g.allowed, false, `workspaceWrite denies ${badPath}`);
    assert.equal(g.code, 'WORKSPACE_SCOPE_DENIED');
  }
  let g = checkToolPermission('workspaceWrite', 'fs_write', { path: 'a.txt' }, '');
  assert.equal(g.allowed, false);
  assert.equal(g.code, 'WORKSPACE_REQUIRED');
  g = checkToolPermission('workspaceWrite', 'run_command', { command: 'dir' }, 'C:\\Demo\\ws');
  assert.equal(g.allowed, false);
  assert.match(g.message, /不允许执行本机命令/);

  // fullAccess / autoReview: unrestricted fs and commands.
  assert.equal(checkToolPermission('fullAccess', 'fs_write', { path: 'D:\\other\\a.txt' }, '').allowed, true);
  assert.equal(checkToolPermission('fullAccess', 'run_command', { command: 'dir' }, '').allowed, true);
  assert.equal(checkToolPermission('autoReview', 'fs_delete', { path: 'D:\\other\\a.txt' }, '').allowed, true);
  assert.equal(checkToolPermission('autoReview', 'run_command', { command: 'dir' }, '').allowed, true);
  // Unknown names pass the JS policy gate (native/bridge still rejects unknown endpoints).
  assert.equal(checkToolPermission('readOnly', 'some_future_tool', {}, '').allowed, true);
});

test('permissions state: defaults, sanitize, backup restore and capability-aware tool enabling', () => {
  resetAll();
  assert.equal(state.settings.defaultPermissionMode, 'workspaceWrite');
  assert.equal(sanitizeSettings({ defaultPermissionMode: 'readOnly' }).defaultPermissionMode, 'readOnly');
  assert.equal(sanitizeSettings({ defaultPermissionMode: 'autoReview' }).defaultPermissionMode, 'workspaceWrite', 'auto-review cannot be a default');
  assert.equal(sanitizeSettings({ defaultPermissionMode: 'bogus' }).defaultPermissionMode, 'workspaceWrite');
  assert.equal(state.heroPermissionMode, null);

  state.settings.enableGitHub = true;
  state.settings.enableSubagents = true;
  state.heroTools.github = true;
  state.heroTools.subagents = true;
  state.heroPermissionMode = 'chat';
  assert.equal(activeGithubEnabled(), false);
  assert.equal(activeSubagentsEnabled(), false);
  state.heroPermissionMode = 'readOnly';
  assert.equal(activeGithubEnabled(), true);
  assert.equal(activeSubagentsEnabled(), true);
  state.heroPermissionMode = null;

  const byDefault = createSession({ workspaceId: state.activeWorkspaceId });
  assert.equal(getSessionPermissionMode(byDefault), 'workspaceWrite');
  const heroChat = createSession({ workspaceId: state.activeWorkspaceId, activate: false });
  state.heroPermissionMode = 'chat';
  const nextHero = createSession({ workspaceId: state.activeWorkspaceId, activate: false });
  assert.equal(nextHero.permissionMode, 'chat', 'new sessions inherit hero permission');
  const explicit = createSession({ workspaceId: state.activeWorkspaceId, permissionMode: 'readOnly', activate: false });
  assert.equal(explicit.permissionMode, 'readOnly', 'explicit session permission wins');
  heroChat.permissionMode = 'chat';
  state.sessions[heroChat.id].tools.github = true;
  state.sessions[heroChat.id].tools.subagents = true;
  assert.equal(getSessionPermissionMode(heroChat), 'chat');
  // activeGithubEnabled/subagents reads the active session's permission cap.
  state.activeSessionId = heroChat.id;
  state.view = 'chat';
  assert.equal(activeGithubEnabled(), false);
  assert.equal(activeSubagentsEnabled(), false);
  state.heroPermissionMode = null;

  // Backup restore preserves valid session permissions but never imports autoReview as default.
  const backup = {
    app: APP_NAME,
    version: APP_VERSION,
    workspaces: JSON.parse(JSON.stringify(state.workspaces)),
    sessions: {
      s1: {
        id: 's1', workspaceId: state.activeWorkspaceId, title: '权限备份', mode: 'office', permissionMode: 'autoReview',
        tools: { github: true, subagents: true }, messages: [], usage: { prompt: 0, completion: 0, requests: 0 }, createdAt: 1, updatedAt: 1,
      },
      s2: { id: 's2', workspaceId: state.activeWorkspaceId, title: '未知权限', mode: 'office', permissionMode: 'bogus', messages: [], createdAt: 1, updatedAt: 1 },
    },
    settings: { defaultPermissionMode: 'autoReview' },
    activeWorkspaceId: state.activeWorkspaceId,
    activeSessionId: 's1',
  };
  const next = replaceStateFromBackup(backup, { restoreActivity: true });
  assert.equal(next.settings.defaultPermissionMode, 'workspaceWrite');
  assert.equal(next.sessions.s1.permissionMode, 'autoReview');
  assert.equal(next.sessions.s2.permissionMode, 'workspaceWrite');
});

test('permissions tools: dynamic tool defs, subagent inheritance and local bridge gating', async () => {
  resetAll();
  const ws = state.workspaces[0];
  ws.folderPath = 'C:\\BoundlssTestWorkspace';
  state.settings.enableGitHub = true;
  state.settings.enableSubagents = true;
  const session = createSession({ workspaceId: ws.id, permissionMode: 'chat' });
  const namesFor = (mode) => {
    session.permissionMode = mode;
    return buildToolDefs(session).map((t) => t.function.name);
  };
  assert.deepEqual(namesFor('chat'), []);
  const ro = namesFor('readOnly');
  assert.ok(ro.includes('fs_list') && ro.includes('fs_read') && ro.includes('fs_search'));
  assert.ok(ro.includes('browser'), 'readOnly exposes the built-in browser');
  assert.ok(ro.includes('computer'), 'readOnly exposes native computer operator');
  assert.ok(ro.includes('diagnose'), 'readOnly exposes static diagnose baseline');
  assert.ok(ro.includes('polyglot'), 'readOnly exposes polyglot detect/analyze/static troubleshoot');
  assert.ok(ro.includes('github_search_repos') && ro.includes('spawn_subagent'));
  assert.ok(!ro.includes('fs_write') && !ro.includes('fs_edit') && !ro.includes('fs_delete') && !ro.includes('run_command'));
  const ww = namesFor('workspaceWrite');
  assert.ok(ww.includes('fs_write') && ww.includes('fs_edit') && ww.includes('fs_delete'));
  assert.ok(ww.includes('browser'));
  assert.ok(!ww.includes('run_command'));
  const fa = namesFor('fullAccess');
  assert.ok(fa.includes('run_command') && fa.includes('fs_delete') && fa.includes('browser'));
  const ar = namesFor('autoReview');
  assert.ok(ar.includes('run_command') && ar.includes('fs_write') && ar.includes('browser'));
  assert.equal(localFsToolDefs('chat').length, 0);
  assert.equal(localFsToolDefs('readOnly').length, 18);
  assert.equal(localFsToolDefs('workspaceWrite').length, 21);
  assert.equal(localFsToolDefs('fullAccess').length, 22);
  const skillDef = localFsToolDefs('readOnly').find((d) => d.function?.name === 'skill');
  assert.ok(skillDef && skillDef.function.parameters.required.includes('action'), 'single skill hub def has action schema');
  assert.deepEqual(skillDef.function.parameters.properties.action.enum, ['auto', 'list', 'read', 'search', 'doctor', 'hig', 'web', 'contrast', 'tokens', 'a11y']);
  for (const legacy of ['skill_list', 'skill_read', 'skill_search', 'skill_doctor', 'ui_hig_search', 'web_guidance_search', 'ui_contrast_check', 'ui_color_tokens_lint', 'ui_a11y_lint']) {
    assert.ok(!localFsToolDefs('fullAccess').some((d) => d.function?.name === legacy), `legacy skill tool ${legacy} no longer exposed`);
  }
  const browserDef = localFsToolDefs('readOnly').find((d) => d.function?.name === 'browser');
  assert.ok(browserDef && browserDef.function.parameters.required.includes('action'), 'browser def has action schema');
  assert.ok(browserDef.function.parameters.properties.action.enum.includes('open'));
  const computerDef = localFsToolDefs('readOnly').find((d) => d.function?.name === 'computer');
  assert.ok(computerDef && computerDef.function.parameters.properties.action.enum.includes('list_windows'));
  assert.ok(computerDef.function.parameters.properties.action.enum.includes('click'));
  const diagnoseDef = localFsToolDefs('readOnly').find((d) => d.function?.name === 'diagnose');
  assert.ok(diagnoseDef && diagnoseDef.function.parameters.properties.action.enum.includes('baseline'));
  assert.ok(diagnoseDef.function.parameters.properties.action.enum.includes('verify'));
  const polyDef = localFsToolDefs('readOnly').find((d) => d.function?.name === 'polyglot');
  assert.ok(polyDef && polyDef.function.parameters.required.includes('action'), 'polyglot def has action schema');
  assert.deepEqual(polyDef.function.parameters.properties.action.enum, ['detect', 'analyze', 'run', 'troubleshoot']);
  assert.deepEqual(polyDef.function.parameters.properties.task.enum, ['install', 'build', 'run', 'test', 'lint']);

  // Built-in browser plugin switch: when off every mode hides the tool, counts drop and calls fail before the bridge.
  state.settings.enableBrowser = false;
  try {
    for (const mode of ['readOnly', 'workspaceWrite', 'fullAccess', 'autoReview']) {
      assert.ok(!namesFor(mode).includes('browser'), `browser hidden when plugin switch is off (${mode})`);
      assert.ok(!localFsToolDefs(mode).some((d) => d.function?.name === 'browser'), `browser def omitted when plugin switch is off (${mode})`);
    }
    assert.equal(localFsToolDefs('readOnly').length, 17);
    assert.equal(localFsToolDefs('workspaceWrite').length, 20);
    assert.equal(localFsToolDefs('fullAccess').length, 21);
  } finally {
    state.settings.enableBrowser = true;
  }
  assert.equal(sanitizeSettings({ enableBrowser: false }).enableBrowser, false);
  assert.equal(sanitizeSettings({}).enableBrowser, true);

  // Rust computer operator switch: independent from browser; when off tool defs disappear and calls fail before bridge.
  state.settings.enableComputer = false;
  try {
    for (const mode of ['readOnly', 'workspaceWrite', 'fullAccess', 'autoReview']) {
      assert.ok(!namesFor(mode).includes('computer'), `computer hidden when switch is off (${mode})`);
    }
    assert.ok(namesFor('readOnly').includes('browser') && namesFor('readOnly').includes('diagnose'));
    assert.equal(localFsToolDefs('readOnly').length, 17);
  } finally {
    state.settings.enableComputer = true;
  }
  state.settings.enableDiagnoseFix = false;
  try {
    for (const mode of ['readOnly', 'workspaceWrite', 'fullAccess', 'autoReview']) {
      assert.ok(!namesFor(mode).includes('diagnose'), `diagnose hidden when switch is off (${mode})`);
    }
    assert.equal(localFsToolDefs('readOnly').length, 17);
  } finally {
    state.settings.enableDiagnoseFix = true;
  }
  state.settings.enableSkills = false;
  try {
    for (const mode of ['readOnly', 'workspaceWrite', 'fullAccess', 'autoReview']) {
      assert.ok(!localFsToolDefs(mode).some((d) => d.function?.name === 'skill'), `skill hidden when plugin switch is off (${mode})`);
    }
    assert.equal(localFsToolDefs('readOnly').length, 17);
  } finally {
    state.settings.enableSkills = true;
  }
  assert.equal(sanitizeSettings({ enableComputer: false }).enableComputer, false);
  assert.equal(sanitizeSettings({}).enableComputer, true);
  assert.equal(sanitizeSettings({ enableDiagnoseFix: false }).enableDiagnoseFix, false);
  assert.equal(sanitizeSettings({}).enableDiagnoseFix, true);
  assert.equal(sanitizeSettings({ enableSkills: false }).enableSkills, false);
  assert.equal(sanitizeSettings({}).enableSkills, true);
  assert.ok(BUILTIN_SKILLS.some((s) => s.command === 'browser' && s.id === 'skill_browser_operator'));
  assert.ok(BUILTIN_SKILLS.some((s) => s.command === 'computer' && s.id === 'skill_computer_operator'));
  assert.ok(BUILTIN_SKILLS.some((s) => s.command === 'bugfix' && s.id === 'skill_diagnose_fix'));
  assert.ok(BUILTIN_SKILLS.some((s) => s.command === 'polyglot' && s.id === 'skill_polyglot_runtime'));

  // Local tool execution re-checks permissions before any bridge call.
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;
  let bridgeCalls = 0;
  globalThis.window = { __BOUNDLSS_DESKTOP__: true };
  globalThis.fetch = async (url) => {
    bridgeCalls++;
    if (String(url) === '/api/tools/execute') return jsonResponse({ ok: true, jobId: 'job_local_1', state: 'succeeded', result: { ok: true, path: 'C:\\BoundlssTestWorkspace\\a.txt', existed: false, appended: false, bytes: 1 } });
    throw new Error(`unexpected fetch ${url}`);
  };
  try {
    state.settings.enableBrowser = false;
    const offOut = await executeLocalFsTool('browser', { action: 'read' }, { mode: 'readOnly', workspaceFolder: ws.folderPath });
    assert.equal(offOut.ok, false);
    assert.equal(offOut.code, 'PLUGIN_DISABLED');
    assert.equal(bridgeCalls, 0, 'disabled built-in browser never hits the bridge');
    state.settings.enableBrowser = true;
    state.settings.enableComputer = false;
    const compOff = await executeLocalFsTool('computer', { action: 'list_apps' }, { mode: 'readOnly', workspaceFolder: ws.folderPath });
    assert.equal(compOff.ok, false);
    assert.equal(compOff.code, 'PLUGIN_DISABLED');
    assert.equal(bridgeCalls, 0, 'disabled computer operator never hits the bridge');
    state.settings.enableComputer = true;
    state.settings.enableDiagnoseFix = false;
    const diagOff = await executeLocalFsTool('diagnose', { action: 'baseline' }, { mode: 'readOnly', workspaceFolder: ws.folderPath });
    assert.equal(diagOff.ok, false);
    assert.equal(diagOff.code, 'PLUGIN_DISABLED');
    assert.equal(bridgeCalls, 0, 'disabled diagnose never hits the bridge');
    state.settings.enableDiagnoseFix = true;
    const compReadOnlyWrite = await executeLocalFsTool('computer', { action: 'click', x: 500, y: 500 }, { mode: 'readOnly', workspaceFolder: ws.folderPath });
    assert.equal(compReadOnlyWrite.ok, false);
    assert.equal(compReadOnlyWrite.code, 'PERMISSION_DENIED');
    const diagCommandDenied = await executeLocalFsTool('diagnose', { action: 'baseline', command: 'npm test' }, { mode: 'workspaceWrite', workspaceFolder: ws.folderPath });
    assert.equal(diagCommandDenied.ok, false);
    assert.equal(diagCommandDenied.code, 'PERMISSION_DENIED');
    // polyglot: readOnly static analyze/troubleshoot allowed; run/task execution gated like command tools.
    const polyRunDenied = await executeLocalFsTool('polyglot', { action: 'run', command: 'npm test' }, { mode: 'workspaceWrite', workspaceFolder: ws.folderPath });
    assert.equal(polyRunDenied.ok, false);
    assert.equal(polyRunDenied.code, 'PERMISSION_DENIED');
    const polyTaskDenied = await executeLocalFsTool('polyglot', { action: 'run', task: 'test' }, { mode: 'readOnly', workspaceFolder: ws.folderPath });
    assert.equal(polyTaskDenied.ok, false);
    assert.equal(polyTaskDenied.code, 'PERMISSION_DENIED');
    const polyTroubleshootDenied = await executeLocalFsTool('polyglot', { action: 'troubleshoot', task: 'test' }, { mode: 'workspaceWrite', workspaceFolder: ws.folderPath });
    assert.equal(polyTroubleshootDenied.ok, false);
    assert.equal(polyTroubleshootDenied.code, 'PERMISSION_DENIED');
    const polyBadAction = await executeLocalFsTool('polyglot', { action: 'compile' }, { mode: 'readOnly', workspaceFolder: ws.folderPath });
    assert.equal(polyBadAction.ok, false);
    assert.equal(polyBadAction.code, 'INVALID_ARGS');
    assert.equal(bridgeCalls, 0, 'computer/diagnose/polyglot gates reject before bridge');
    let out = await executeLocalFsTool('fs_write', { path: 'a.txt', content: 'x' }, { mode: 'chat', workspaceFolder: ws.folderPath });
    assert.equal(out.ok, false);
    assert.equal(out.code, 'PERMISSION_DENIED');
    out = await executeLocalFsTool('fs_write', { path: 'a.txt', content: 'x' }, { mode: 'readOnly', workspaceFolder: ws.folderPath });
    assert.equal(out.ok, false);
    assert.equal(bridgeCalls, 0, 'denied local tool never reaches bridge');
    out = await executeLocalFsTool('fs_write', { path: 'C:\\Windows\\evil.txt', content: 'x' }, { mode: 'workspaceWrite', workspaceFolder: ws.folderPath });
    assert.equal(out.ok, false);
    assert.equal(out.code, 'WORKSPACE_SCOPE_DENIED');
    assert.equal(bridgeCalls, 0);
    out = await executeLocalFsTool('fs_write', { path: 'a.txt', content: 'x' }, { mode: 'workspaceWrite', workspaceFolder: ws.folderPath });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(bridgeCalls, 1);
    out = await executeLocalFsTool('run_command', { command: 'whoami' }, { mode: 'workspaceWrite', workspaceFolder: ws.folderPath });
    assert.equal(out.ok, false);
    assert.equal(out.code, 'PERMISSION_DENIED');
    assert.equal(bridgeCalls, 1);
    globalThis.window = undefined;
    out = await executeLocalFsTool('fs_write', { path: 'a.txt', content: 'x' }, { mode: 'fullAccess', workspaceFolder: '' });
    assert.equal(out.ok, false);
    assert.match(out.error, /桌面版/);
  } finally {
    globalThis.window = originalWindow;
    globalThis.fetch = originalFetch;
  }

  // Subagents inherit the active session permission and lose GitHub when it is chat-only.
  session.permissionMode = 'workspaceWrite';
  state.activeSessionId = session.id;
  const run1 = createSubagentRun({ role: '文件助手', task: '读一下目录', parentSessionId: session.id });
  assert.equal(run1.permissionMode, 'workspaceWrite');
  assert.equal(run1.useGithub, true);
  session.permissionMode = 'chat';
  const run2 = createSubagentRun({ role: '对话助手', task: '继续讨论', parentSessionId: session.id });
  assert.equal(run2.permissionMode, 'chat');
  assert.equal(run2.useGithub, false);
  const run3 = createSubagentRun({ role: '只读助手', task: '只读', parentSessionId: session.id, permissionMode: 'readOnly' });
  assert.equal(run3.permissionMode, 'readOnly');
  assert.equal(run3.useGithub, true);
});

test('auto-review: JSON parsing, fail-closed decisions and usage accounting', async () => {
  resetAll();
  state.settings.apiKey = 'sk-test';
  assert.deepEqual(parseAutoReviewOutput('```json\n{"risk":"low","decision":"allow","reason":"只读检索"}\n```'), { ok: true, risk: 'low', decision: 'allow', reason: '只读检索' });
  assert.equal(parseAutoReviewOutput('前缀 {"risk":"medium","decision":"deny","reason":"未授权"} 后缀').decision, 'deny');
  assert.equal(parseAutoReviewOutput('').ok, false);
  assert.equal(parseAutoReviewOutput('not json').ok, false);
  assert.equal(parseAutoReviewOutput('{"risk":"extreme","decision":"allow"}').ok, false);
  assert.equal(parseAutoReviewOutput('{"risk":"low","decision":"maybe"}').ok, false);

  const originalFetch = globalThis.fetch;
  const reply = (content, usage) => sseResponse([
    { choices: [{ delta: { content } }] },
    { choices: [], usage: usage || { prompt_tokens: 0, completion_tokens: 0 } },
  ]);
  try {
    globalThis.fetch = async () => reply('{"risk":"medium","decision":"allow","reason":"工作区内写入"}', { prompt_tokens: 11, completion_tokens: 7 });
    const allow = await runAutoReview({ settings: state.settings, toolName: 'fs_write', args: { path: 'a.txt', content: 'x' }, workspaceFolder: 'C:\\demo', userRequest: '写个文件' });
    assert.equal(allow.ok, true);
    assert.equal(allow.allow, true);
    assert.equal(allow.risk, 'medium');
    assert.equal(allow.usage.prompt, 11);
    const sess = createSession({ workspaceId: state.activeWorkspaceId, permissionMode: 'autoReview' });
    const beforePrompt = state.usageTotals.prompt;
    addReviewUsage(sess, allow.usage);
    assert.equal(sess.usage.prompt, 11);
    assert.equal(sess.usage.completion, 7);
    assert.equal(sess.usage.requests, 1);
    assert.equal(state.usageTotals.prompt, beforePrompt + 11);

    // High risk is never auto-allowed, even if the reviewer outputs allow.
    globalThis.fetch = async () => reply('{"risk":"high","decision":"allow","reason":"危险但放行"}');
    const forced = await runAutoReview({ settings: state.settings, toolName: 'fs_delete', args: { path: 'C:\\x' }, workspaceFolder: '' });
    assert.equal(forced.ok, true);
    assert.equal(forced.allow, false);
    assert.equal(forced.decision, 'deny');

    globalThis.fetch = async () => reply('{"risk":"low","decision":"deny","reason":"用户未授权"}');
    const deny = await runAutoReview({ settings: state.settings, toolName: 'fs_read', args: { path: 'a.txt' }, workspaceFolder: 'C:\\demo' });
    assert.equal(deny.allow, false);
    assert.equal(deny.failed, undefined);

    globalThis.fetch = async () => reply('这不是 JSON');
    const bad = await runAutoReview({ settings: state.settings, toolName: 'fs_read', args: { path: 'a.txt' }, workspaceFolder: 'C:\\demo' });
    assert.equal(bad.allow, false);
    assert.equal(bad.failed, true);
    assert.match(bad.error, /JSON/);

    globalThis.fetch = async () => jsonResponse({ error: { message: 'review offline' } }, { status: 500 });
    const fail = await runAutoReview({ settings: state.settings, toolName: 'run_command', args: { command: 'dir' }, workspaceFolder: 'C:\\demo' });
    assert.equal(fail.allow, false);
    assert.equal(fail.failed, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('agent permissions: chat exposes no tools and blocks hallucinated calls', async () => {
  resetAll();
  state.settings.apiKey = 'sk-test';
  state.settings.enableGitHub = true;
  state.settings.enableSubagents = true;
  state.settings.autoCompress = false;
  const ws = state.workspaces[0];
  ws.folderPath = 'C:\\BoundlssTestWorkspace';
  const session = createSession({ workspaceId: ws.id, permissionMode: 'chat' });
  const originalFetch = globalThis.fetch;
  let mainCalls = 0;
  let bridgeCalls = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('/api/')) { bridgeCalls++; throw new Error('local bridge must not be called in chat mode'); }
    mainCalls++;
    const body = JSON.parse(init.body);
    if (mainCalls === 1) {
      assert.equal((body.tools || []).length, 0, 'chat mode offers zero tools to the model');
      return sseResponse([
        { choices: [{ delta: { tool_calls: [
          { index: 0, id: 'call_fs', type: 'function', function: { name: 'fs_write', arguments: JSON.stringify({ path: 'a.txt', content: 'hi' }) } },
          { index: 1, id: 'call_gh', type: 'function', function: { name: 'github_search_repos', arguments: JSON.stringify({ query: 'x' }) } },
        ] } }] },
        { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } },
      ]);
    }
    return sseResponse([{ choices: [{ delta: { content: '仅对话模式下不会执行工具。' } }] }, { choices: [], usage: { prompt_tokens: 120, completion_tokens: 30 } }]);
  };
  try {
    const res = await runMainTurn({ session, userText: '写个文件' });
    assert.equal(res.status, 'done');
    assert.equal(bridgeCalls, 0);
    const assistant = session.messages[session.messages.length - 1];
    assert.equal(assistant.toolEvents.length, 2);
    for (const ev of assistant.toolEvents) {
      assert.equal(ev.status, 'error');
      assert.equal(ev.permissionMode, 'chat');
      assert.match(ev.resultText, /PERMISSION_DENIED/);
      assert.match(ev.resultText, /仅对话/);
    }
    assert.ok(assistant.content.includes('仅对话模式'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('agent permissions: workspaceWrite allows in-workspace writes but blocks outside paths and commands', async () => {
  resetAll();
  state.settings.apiKey = 'sk-test';
  state.settings.evidenceGate = false;
  state.settings.enableGitHub = true;
  state.settings.enableSubagents = true;
  state.settings.autoCompress = false;
  const ws = state.workspaces[0];
  ws.folderPath = 'C:\\BoundlssTestWorkspace';
  const session = createSession({ workspaceId: ws.id, permissionMode: 'workspaceWrite' });
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  let mainCalls = 0;
  const bridgeCalls = [];
  globalThis.window = { __BOUNDLSS_DESKTOP__: true };
  globalThis.fetch = async (url, init) => {
    const s = String(url);
    if (s.startsWith('/api/')) {
      bridgeCalls.push({ url: s, headers: init.headers || {}, body: JSON.parse(init.body) });
      return jsonResponse({ ok: true, jobId: 'job_in_ws', state: 'succeeded', result: { ok: true, path: 'C:\\BoundlssTestWorkspace\\note.txt', existed: false, appended: false, bytes: 2 } });
    }
    mainCalls++;
    const body = JSON.parse(init.body);
    if (mainCalls === 1) {
      const names = (body.tools || []).map((t) => t.function.name);
      assert.ok(names.includes('fs_write') && names.includes('fs_read') && names.includes('fs_delete'));
      assert.ok(!names.includes('run_command'), 'workspaceWrite does not expose commands');
      return sseResponse([{ choices: [{ delta: { tool_calls: [
        { index: 0, id: 'call_in', type: 'function', function: { name: 'fs_write', arguments: JSON.stringify({ path: 'note.txt', content: 'hi' }) } },
        { index: 1, id: 'call_out', type: 'function', function: { name: 'fs_write', arguments: JSON.stringify({ path: 'C:\\Windows\\evil.txt', content: 'bad' }) } },
        { index: 2, id: 'call_cmd', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'whoami' }) } },
      ] } }] }, { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } }]);
    }
    return sseResponse([{ choices: [{ delta: { content: '处理完成。' } }] }, { choices: [], usage: { prompt_tokens: 120, completion_tokens: 30 } }]);
  };
  try {
    const res = await runMainTurn({ session, userText: '写 note.txt 并执行命令' });
    assert.equal(res.status, 'done');
    assert.equal(bridgeCalls.length, 1, 'only the in-workspace write reaches the ToolHost');
    assert.equal(bridgeCalls[0].url, '/api/tools/execute');
    assert.equal(bridgeCalls[0].headers['X-Boundlss-Local'], '1');
    assert.equal(bridgeCalls[0].body.tool, 'fs_write');
    assert.equal(bridgeCalls[0].body.args.path, 'note.txt');
    assert.equal(bridgeCalls[0].body.mode, 'workspaceWrite');
    assert.equal(bridgeCalls[0].body.workspaceRoot, 'C:\\BoundlssTestWorkspace');
    const assistant = session.messages[session.messages.length - 1];
    assert.equal(assistant.toolEvents.length, 3);
    const inEv = assistant.toolEvents.find((e) => e.callId === 'call_in');
    const outEv = assistant.toolEvents.find((e) => e.callId === 'call_out');
    const cmdEv = assistant.toolEvents.find((e) => e.callId === 'call_cmd');
    assert.equal(inEv.status, 'done');
    assert.equal(outEv.status, 'error');
    assert.match(outEv.resultText, /WORKSPACE_SCOPE_DENIED/);
    assert.match(outEv.resultText, /工作区/);
    assert.equal(cmdEv.status, 'error');
    assert.match(cmdEv.resultText, /不允许执行本机命令/);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  }
});

test('agent auto-review: allows reviewed call, records usage, and fail-closed blocks denial/failure', async () => {
  resetAll();
  state.settings.apiKey = 'sk-test';
  state.settings.evidenceGate = false;
  state.settings.enableGitHub = true;
  state.settings.enableSubagents = true;
  state.settings.autoCompress = false;
  const ws = state.workspaces[0];
  ws.folderPath = 'C:\\BoundlssTestWorkspace';
  const session = createSession({ workspaceId: ws.id, permissionMode: 'autoReview' });
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  globalThis.window = { __BOUNDLSS_DESKTOP__: true };
  let mainCalls = 0;
  let reviewCalls = 0;
  let bridgeCalls = 0;
  let reviewMode = 'allow';
  let lastExecuteBody = null;
  const trackCalls = [];
  globalThis.fetch = async (url, init) => {
    const s = String(url);
    if (s.startsWith('/api/tools/execute')) {
      bridgeCalls++;
      lastExecuteBody = JSON.parse(init.body);
      return jsonResponse({ ok: true, jobId: 'job_auto_1', state: 'succeeded', result: { ok: true, path: 'C:\\BoundlssTestWorkspace\\auto.txt', existed: false, appended: false, bytes: 3 } });
    }
    if (s.startsWith('/api/tools/track')) {
      const trackBody = JSON.parse(init.body);
      trackCalls.push(trackBody);
      return jsonResponse({ ok: false, recorded: true, jobId: `job_review_${trackCalls.length}`, state: 'failed', code: trackBody.decision === 'failed' ? 'AUTO_REVIEW_FAILED' : 'AUTO_REVIEW_DENIED' });
    }
    if (s.startsWith('/api/jobs/list')) {
      return jsonResponse({ ok: true, jobs: [], metrics: { activeCount: 0, waitingApprovalCount: 0, succeededCount: 0, failedCount: 0, cancelledCount: 0, totalCount: 0 }, latestSeq: 0 });
    }
    const body = JSON.parse(init.body);
    const sys = String(body.messages?.[0]?.content || '');
    if (sys.includes('自动审查器')) {
      reviewCalls++;
      assert.equal(Array.isArray(body.tools) && body.tools.length > 0, false, 'reviewer receives no tool definitions');
      let content = '{"risk":"low","decision":"allow","reason":"工作区内写入"}';
      if (reviewMode === 'deny') content = '{"risk":"medium","decision":"deny","reason":"用户未授权删除"}';
      if (reviewMode === 'garbage') content = 'not-json';
      return sseResponse([
        { choices: [{ delta: { content } }] },
        { choices: [], usage: { prompt_tokens: 11, completion_tokens: 7 } },
      ]);
    }
    mainCalls++;
    if (mainCalls === 1) {
      const names = (body.tools || []).map((t) => t.function.name);
      assert.ok(names.includes('fs_write') && names.includes('run_command'), 'autoReview exposes full tool set');
      return sseResponse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_reviewed', type: 'function', function: { name: 'fs_write', arguments: JSON.stringify({ path: 'auto.txt', content: 'abc' }) } }] } }] },
        { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } },
      ]);
    }
    return sseResponse([{ choices: [{ delta: { content: '审查通过并写入。' } }] }, { choices: [], usage: { prompt_tokens: 120, completion_tokens: 30 } }]);
  };
  try {
    const res = await runMainTurn({ session, userText: '写 auto.txt' });
    assert.equal(res.status, 'done');
    assert.equal(reviewCalls, 1);
    assert.equal(bridgeCalls, 1);
    assert.equal(lastExecuteBody.mode, 'autoReview');
    assert.equal(lastExecuteBody.reviewed, true, 'reviewed allow flag is forwarded to ToolHost');
    assert.equal(trackCalls.length, 0, 'allowed call does not record a blocked review');
    const assistant1 = session.messages[session.messages.length - 1];
    const ev1 = assistant1.toolEvents[0];
    assert.equal(ev1.status, 'done');
    assert.equal(ev1.permissionMode, 'autoReview');
    assert.equal(ev1.review.allow, true);
    assert.equal(ev1.review.risk, 'low');
    assert.equal(session.usage.prompt, 231, 'main 220 + review 11');
    assert.equal(session.usage.completion, 57, 'main 50 + review 7');
    assert.equal(session.usage.requests, 3, 'two main requests + one review request');

    // Reviewer denial: tool must not execute and the denial is surfaced to the model.
    reviewMode = 'deny';
    mainCalls = 0;
    reviewCalls = 0;
    bridgeCalls = 0;
    const res2 = await runMainTurn({ session, userText: '再写一次' });
    assert.equal(res2.status, 'done');
    assert.equal(reviewCalls, 1);
    assert.equal(bridgeCalls, 0, 'denied call never reaches native bridge');
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(trackCalls.length, 1, 'denied auto-review is recorded in JobCenter');
    assert.equal(trackCalls[0].phase, 'review');
    assert.equal(trackCalls[0].decision, 'denied');
    assert.equal(trackCalls[0].mode, 'autoReview');
    assert.equal(trackCalls[0].source, 'native');
    assert.equal(trackCalls[0].risk, 'medium');
    assert.match(trackCalls[0].reason, /用户未授权删除/);
    const ev2 = session.messages[session.messages.length - 1].toolEvents[0];
    assert.equal(ev2.status, 'error');
    assert.equal(ev2.review.allow, false);
    assert.equal(ev2.review.decision, 'deny');
    assert.match(ev2.resultText, /AUTO_REVIEW_DENIED/);
    assert.match(ev2.resultText, /用户未授权删除/);

    // Reviewer failure (invalid JSON): fail closed.
    reviewMode = 'garbage';
    mainCalls = 0;
    reviewCalls = 0;
    bridgeCalls = 0;
    const res3 = await runMainTurn({ session, userText: '第三次' });
    assert.equal(res3.status, 'done');
    assert.equal(reviewCalls, 1);
    assert.equal(bridgeCalls, 0, 'failed review never executes the call');
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(trackCalls.length, 2, 'failed auto-review is recorded in JobCenter');
    assert.equal(trackCalls[1].phase, 'review');
    assert.equal(trackCalls[1].decision, 'failed');
    assert.match(trackCalls[1].error, /JSON/);
    const ev3 = session.messages[session.messages.length - 1].toolEvents[0];
    assert.equal(ev3.status, 'error');
    assert.equal(ev3.review.failed, true);
    assert.match(ev3.resultText, /AUTO_REVIEW_FAILED/);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  }
});

test('modes: original office/code presets plus five DSH-style modes with real capability gating', async () => {
  resetAll();
  assert.equal(DEFAULT_CHAT_MODE, 'office');
  assert.deepEqual(CHAT_MODES.map((m) => m.id), ['office', 'code', 'standard', 'chat', 'ptc', 'minimal', 'creative']);
  assert.deepEqual(CHAT_MODES.map((m) => m.label), ['日常办公', '代码开发', '标准模式', '聊天模式', 'PTC 模式', '极简模式', '创造模式']);
  assert.ok(CHAT_MODES.every((m) => m.desc.length > 12 && m.prompt.includes(m.label)), 'every mode has description and tailored prompt');
  assert.equal(normalizeChatMode('customizer'), 'creative');
  assert.equal(normalizeChatMode('programmatic-tool-calling'), 'ptc');
  assert.equal(normalizeChatMode('unknown-mode'), 'office');
  assert.equal(normalizeChatMode('', 'code'), 'code');
  assert.equal(isChatMode('minimal'), true);
  assert.equal(isChatMode('nope'), false);
  assert.equal(modeInfo('web').label, '聊天模式');
  assert.match(chatModePrompt('chat'), /当前模式：聊天模式/);

  assert.deepEqual(chatModeCapabilities('chat'), { github: true, subagents: false, fsRead: false, fsWrite: false, command: false, alwaysCompress: false });
  assert.deepEqual(chatModeCapabilities('minimal'), { github: false, subagents: false, fsRead: true, fsWrite: false, command: true, alwaysCompress: true });
  assert.equal(isToolAllowedInChatMode('chat', 'fs_read'), false);
  assert.equal(isToolAllowedInChatMode('chat', 'github_search_repos'), true);
  assert.equal(isToolAllowedInChatMode('minimal', 'run_command'), true);
  assert.equal(isToolAllowedInChatMode('minimal', 'fs_write'), false);
  assert.equal(isToolAllowedInChatMode('minimal', 'github_search_repos'), false);
  assert.equal(isToolAllowedInChatMode('standard', 'fs_write'), true);

  state.settings.enableGitHub = true;
  state.settings.enableSubagents = true;
  const ws = state.workspaces[0];
  ws.folderPath = 'C:\\BoundlssTestWorkspace';
  const minimal = createSession({ workspaceId: ws.id, mode: 'minimal', permissionMode: 'fullAccess', activate: false });
  assert.equal(minimal.mode, 'minimal');
  assert.equal(createSession({ workspaceId: ws.id, mode: 'daily', activate: false }).mode, 'office');

  const minimalTools = buildToolDefs(minimal).map((d) => d.function.name);
  assert.ok(minimalTools.includes('fs_list') && minimalTools.includes('fs_read') && minimalTools.includes('fs_search'));
  assert.ok(minimalTools.includes('browser'), 'minimal mode keeps the built-in browser');
  assert.ok(minimalTools.includes('run_command'));
  assert.ok(!minimalTools.some((n) => /^fs_(write|edit|delete)$/.test(n)), 'minimal mode exposes no write tools');
  assert.ok(!minimalTools.includes('github_search_repos'), 'minimal mode exposes no GitHub tools');
  assert.ok(!minimalTools.some((n) => n.startsWith('spawn_subagent')), 'minimal mode exposes no subagent tools');
  const minimalPrompt = buildSystemPrompt(minimal, ws, state.settings);
  assert.ok(minimalPrompt.includes('当前模式：极简模式'));
  assert.ok(!minimalPrompt.includes('本地写入工具：'));
  assert.ok(minimalPrompt.includes('本机命令工具：run_command'));

  state.settings.contextWindow = 1000;
  state.settings.compressThreshold = 0.9;
  state.settings.autoCompress = false;
  const chunk = '极简模式上下文压缩测试。'.repeat(30);
  for (let i = 0; i < 4; i++) {
    minimal.messages.push({ id: `mu${i}`, type: 'user', content: chunk, createdAt: i * 2 });
    minimal.messages.push({ id: `ma${i}`, type: 'assistant', content: chunk, toolEvents: [], usage: {}, createdAt: i * 2 + 1 });
  }
  const ctx = computeContextState(minimal);
  assert.equal(ctx.threshold, 0.6, 'minimal mode lowers compression threshold to 0.6');
  assert.ok(ctx.used > ctx.limit * 0.6, `used=${ctx.used}`);
  assert.equal(ctx.willCompress, true, 'minimal mode compresses eagerly even with autoCompress off');

  // Chat mode + fullAccess: local tools stay hidden; runtime still blocks a hallucinated call.
  const chat = createSession({ workspaceId: ws.id, mode: 'chat', permissionMode: 'fullAccess', activate: false });
  const chatTools = buildToolDefs(chat).map((d) => d.function.name);
  assert.ok(chatTools.includes('github_search_repos'), 'chat mode may keep GitHub when allowed');
  assert.ok(!chatTools.some((n) => /^fs_/.test(n) || n === 'run_command' || n === 'browser' || n.startsWith('spawn_subagent')), 'chat mode hides local, browser and subagent tools');
  const chatPrompt = buildSystemPrompt(chat, ws, state.settings);
  assert.ok(chatPrompt.includes('当前模式：聊天模式'));
  assert.ok(!chatPrompt.includes('本地文件读取工具：'));
  assert.ok(!chatPrompt.includes('子智能体工具'));
  const chatStrict = createSession({ workspaceId: ws.id, mode: 'chat', permissionMode: 'chat', activate: false });
  assert.deepEqual(buildToolDefs(chatStrict).map((d) => d.function.name), [], 'chat mode + chat tier exposes zero tools');
  const chatStrictPrompt = buildSystemPrompt(chatStrict, ws, state.settings);
  assert.ok(!chatStrictPrompt.includes('github_search_repos'), 'chat tier keeps GitHub description out of prompt');

  state.settings.provider = 'custom';
  state.settings.baseUrl = 'https://mode.example.com/v1';
  state.settings.apiKey = 'sk-mode-test';
  state.settings.model = 'mode-test-model';
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  globalThis.window = { __BOUNDLSS_DESKTOP__: true };
  let mainCalls = 0;
  let bridgeCalls = 0;
  globalThis.fetch = async (url, init) => {
    const s = String(url);
    if (s.startsWith('/api/')) {
      bridgeCalls++;
      return jsonResponse({ ok: true });
    }
    mainCalls++;
    if (mainCalls === 1) {
      const names = (JSON.parse(init.body).tools || []).map((t) => t.function.name);
      assert.ok(!names.some((n) => /^fs_|run_command|spawn_subagent/.test(n)), 'chat mode request carries no local/subagent tools');
      return sseResponse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_blocked', type: 'function', function: { name: 'fs_write', arguments: JSON.stringify({ path: 'C:\\BoundlssTestWorkspace\\x.txt', content: 'x' }) } }] } }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
      ]);
    }
    return sseResponse([{ choices: [{ delta: { content: '只能对话，不能写文件。' } }] }, { choices: [], usage: { prompt_tokens: 12, completion_tokens: 6 } }]);
  };
  try {
    const res = await runMainTurn({ session: chat, userText: '帮我写文件' });
    assert.equal(res.status, 'done');
    assert.equal(bridgeCalls, 0, 'mode gate blocks fs_write before the native bridge');
    const ev = chat.messages[chat.messages.length - 1].toolEvents[0];
    assert.equal(ev.status, 'error');
    assert.match(ev.resultText, /TOOL_DISABLED/);
    assert.match(ev.resultText, /聊天模式/);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  }
});

test('response style: sanitize, prompt hints and adaptive framework', () => {
  resetAll();
  assert.deepEqual(RESPONSE_STYLES.map((x) => x.id), ['auto', 'concise', 'standard', 'detailed']);
  assert.equal(normalizeResponseStyle(' concise '), 'concise');
  assert.equal(normalizeResponseStyle('invalid'), 'auto');
  assert.equal(sanitizeSettings({ responseStyle: 'detailed' }).responseStyle, 'detailed');
  assert.equal(sanitizeSettings({ responseStyle: 'nope' }).responseStyle, 'auto');
  const session = createSession(state.workspaces[0].id);
  const ws = state.workspaces[0];
  const detailed = buildSystemPrompt(session, ws, { ...state.settings, responseStyle: 'detailed' });
  assert.ok(detailed.includes('【回答框架】'));
  assert.ok(detailed.includes('回复风格（详细）'));
  assert.ok(detailed.includes('代码/工程'));
  assert.ok(!detailed.includes('**思考链**'), 'no forced visible thinking-chain template');
  const concise = buildSystemPrompt(session, ws, { ...state.settings, responseStyle: 'concise' });
  assert.ok(concise.includes('回复风格（精简）'));
  const custom = buildSystemPrompt(session, ws, { ...state.settings, responseStyle: 'auto', customSystemPrompt: '始终用表格回答' });
  assert.ok(custom.includes('【用户自定义指令（与默认格式冲突时以此为准）】'));
});

test('local fs: unbound workspace asks for a folder instead of failing an empty-path call', async () => {
  const ws = { ...state.workspaces[0], id: 'ws-unbound-test', folderPath: '', folderName: '' };
  const session = { id: 's-unbound-test', workspaceId: ws.id, permissionMode: 'readOnly', mode: 'code', pinnedContext: [], compressedHistory: [] };
  state.activeSessionId = session.id;
  state.sessions[session.id] = session;
  state.workspaces.push(ws);
  state.activeWorkspaceId = ws.id;
  state.settings.customSystemPrompt = '';
  try {
    const prompt = buildSystemPrompt(session, ws, state.settings);
    assert.match(prompt, /当前工作区尚未绑定本地文件夹/);
    assert.match(prompt, /不要省略 path 调用 fs_list \/ fs_search/);
    assert.match(prompt, /不要先发起一个必然失败的工具调用/);

    const defs = localFsToolDefs('readOnly');
    const listDef = defs.find((d) => d.function?.name === 'fs_list');
    assert.match(listDef.function.description, /尚未绑定本地文件夹，必须传入绝对路径/);

    const originalWindow = globalThis.window;
    const originalFetch = globalThis.fetch;
    let bridgeCalls = 0;
    globalThis.window = { __BOUNDLSS_DESKTOP__: true };
    globalThis.fetch = async (url) => {
      bridgeCalls++;
      if (String(url) === '/api/tools/execute') return jsonResponse({ ok: true, state: 'succeeded', result: { ok: true, path: 'C:\\Temp', entries: [], total: 0, truncated: false } });
      throw new Error(`unexpected fetch ${url}`);
    };
    try {
      const listOut = await executeLocalFsTool('fs_list', {}, { mode: 'readOnly', workspaceFolder: '' });
      assert.equal(listOut.ok, false);
      assert.equal(listOut.code, 'WORKSPACE_FOLDER_REQUIRED');
      assert.equal(listOut.ui.kind, 'workspace-required');
      assert.match(listOut.modelText, /选择文件夹/);
      assert.equal(bridgeCalls, 0, 'empty-path fs_list is rejected before the native bridge');
      const searchOut = await executeLocalFsTool('fs_search', { query: 'readme' }, { mode: 'readOnly', workspaceFolder: '' });
      assert.equal(searchOut.code, 'WORKSPACE_FOLDER_REQUIRED');
      const readOut = await executeLocalFsTool('fs_read', { path: 'notes.md' }, { mode: 'readOnly', workspaceFolder: '' });
      assert.equal(readOut.code, 'WORKSPACE_FOLDER_REQUIRED');
      assert.match(readOut.error, /相对路径/);
      assert.equal(bridgeCalls, 0);
      const absOut = await executeLocalFsTool('fs_list', { path: 'C:\\Temp' }, { mode: 'readOnly', workspaceFolder: '' });
      assert.equal(absOut.ok, true);
      assert.equal(bridgeCalls, 1, 'absolute paths still work without a bound folder');
    } finally {
      globalThis.window = originalWindow;
      globalThis.fetch = originalFetch;
    }
  } finally {
    delete state.sessions[session.id];
    state.workspaces = state.workspaces.filter((w) => w.id !== ws.id);
    state.activeWorkspaceId = state.workspaces[0].id;
    state.activeSessionId = null;
  }
});

test('markdown: GFM lists, callouts, tables, images, code highlighting and streaming safety', () => {
  const md = [
    '## 结论',
    '',
    '先看 **重点** 和 ``a`b``。',
    '',
    '- 一级',
    '  - 二级',
    '  - [x] 已完成',
    '- [ ] 未完成',
    '',
    '> [!WARNING]',
    '> 注意备份',
    '',
    '| 项目 | 状态 |',
    '| :--- | ---: |',
    '| A | 正常 |',
    '',
    '```js title="app.js"',
    'const x = "hello"; // note',
    'console.log(42);',
    '```',
    '',
    '![示例](https://example.com/pic.png)',
  ].join('\n');
  const html = renderMarkdown(md);
  assert.ok(html.includes('<ul class="md-list"><li>一级<ul class="md-list">'), 'nested list rendered');
  assert.ok(html.includes('class="md-task-item"') && html.includes('checked'), 'task list rendered');
  assert.ok(html.includes('md-callout-warning') && html.includes('注意备份'), 'callout rendered');
  assert.ok(html.includes('<th style="text-align:left">项目</th>') && html.includes('<td style="text-align:right">正常</td>'), 'table alignment kept');
  assert.ok(html.includes('<code class="md-code-inline">a`b</code>'), 'double-backtick inline code works');
  assert.ok(html.includes('<span class="md-code-title">app.js</span>') && html.includes('class="language-js"'), 'code title and language label');
  assert.ok(html.includes('<span class="tok-kw">const</span>') && html.includes('<span class="tok-com">// note</span>'), 'syntax highlighting applied');
  assert.ok(html.includes('<img class="md-image"') && html.includes('loading="lazy"'), 'safe image rendered');
  // Streaming unclosed fence must still render a code card.
  const partial = renderMarkdown('```python\nprint("hi")\n');
  assert.ok(partial.includes('md-code') && partial.includes('language-py') && !partial.includes('```'), 'unclosed fence tolerated');
  // Single-column table separator and escaped pipe cells.
  const oneCol = renderMarkdown('| 列 |\n| --- |\n| a\\|b |');
  assert.ok(oneCol.includes('md-table') && oneCol.includes('a|b'), 'single-column table and escaped pipes');
  // XSS safety.
  const xss = renderMarkdown('[x](javascript:alert(1)) ![x](javascript:evil) <img src=x onerror=alert(1)> <script>alert(1)</script>');
  assert.ok(!xss.includes('href="javascript:'), 'javascript link not emitted');
  assert.ok(xss.includes('&lt;img src=x onerror=alert(1)&gt;') && xss.includes('&lt;script&gt;'), 'raw HTML escaped');
  assert.ok(!xss.includes('<img ') && !xss.includes('<script>'), 'no executable markup injected');
  assert.ok(highlightCode('<img src=x onerror=1>', 'js').includes('&lt;img'), 'highlighter escapes source');
  assert.equal(stripMarkdown('**粗体** [链接](https://example.com) `code`'), '粗体 链接 code');
});

test('agent: continuation resumes a stopped assistant message without duplicating history', async () => {
  resetAll();
  state.settings.provider = 'custom';
  state.settings.baseUrl = 'https://continue.example.com/v1';
  state.settings.apiKey = 'sk-continue-test';
  state.settings.model = 'continue-model';
  const session = createSession(state.workspaces[0].id);
  const user = { id: 'u1', type: 'user', content: '分两段说明', createdAt: 1 };
  const stopped = {
    id: 'a1', type: 'assistant', content: '第一段。', reasoning: '', toolEvents: [], usage: { prompt: 5, completion: 3, total: 8 },
    model: 'continue-model', provider: 'custom', streaming: false, stopped: true, error: '', createdAt: 2, finishedAt: 3,
  };
  session.messages.push(user, stopped);
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  globalThis.window = { __BOUNDLSS_DESKTOP__: true };
  let seen = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('/api/')) return jsonResponse({ ok: true });
    seen.push(JSON.parse(init.body));
    return sseResponse([
      { choices: [{ delta: { content: '第二段。' } }] },
      { choices: [], usage: { prompt_tokens: 7, completion_tokens: 4 } },
    ]);
  };
  try {
    const res = await runMainTurn({ session, userText: '', continueLast: true });
    assert.equal(res.status, 'done');
    assert.equal(session.messages.length, 2, 'no duplicate user/assistant bubbles');
    assert.equal(session.messages[0].id, 'u1');
    assert.equal(session.messages[1].id, 'a1');
    assert.equal(session.messages[1].content, '第一段。\n\n第二段。');
    assert.equal(session.messages[1].stopped, false);
    assert.equal(session.messages[1].streaming, false);
    assert.equal(session.messages[1].usage.prompt, 12);
    assert.equal(session.messages[1].usage.completion, 7);
    assert.equal(seen.length, 1);
    const msgs = seen[0].messages;
    assert.equal(msgs[msgs.length - 2].role, 'assistant');
    assert.equal(msgs[msgs.length - 2].content, '第一段。');
    assert.equal(msgs[msgs.length - 1].role, 'user');
    assert.match(msgs[msgs.length - 1].content, /从已生成内容的断点处继续回答/);
    assert.ok(!msgs.some((m) => m.content === ''), 'no empty user prompt sent');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  }
});

test('images: workspace image context, multimodal payload and text-only fallback', async () => {
  resetAll();
  state.settings.provider = 'custom';
  state.settings.baseUrl = 'https://vision.example.com/v1';
  state.settings.apiKey = 'sk-vision-test';
  state.settings.model = 'vision-model';
  const ws = state.workspaces[0];
  const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  ws.files = [
    { id: 'txt1', kind: 'text', name: '说明.md', size: 12, chars: 12, content: '文字资料内容', addedAt: 1 },
    { id: 'img1', kind: 'image', name: '参考图.png', mime: 'image/png', size: 68, storedBytes: 68, width: 1, height: 1, dataUrl, chars: 0, content: '', addedAt: 2 },
  ];
  const session = createSession(ws.id);
  session.messages.push({ id: 'u1', type: 'user', content: '请看工作区图片', createdAt: 1 });
  assert.equal(workspaceImageFiles(ws).length, 1);
  const ctx = buildWorkspaceContext(ws, session);
  assert.match(ctx, /文字资料内容/, 'text workspace file still included');
  assert.match(ctx, /工作区图片资料/, 'image metadata included in context');
  assert.match(ctx, /参考图\.png/, 'image filename included');
  assert.ok(!ctx.includes('data:image'), 'raw image data is not duplicated into system prompt');
  const modelMsgs = buildModelMessages(session);
  assert.ok(Array.isArray(modelMsgs[0].content), 'user message upgraded to multimodal content parts');
  assert.equal(modelMsgs[0].content[0].type, 'text');
  assert.equal(modelMsgs[0].content[1].type, 'image_url');
  assert.equal(modelMsgs[0].content[1].image_url.url, dataUrl);
  assert.ok(computeContextState(session).used >= 850, 'image token budget counted in context usage');

  // Text-only endpoint rejects image parts with 400; client strips images and retries once.
  const originalFetch = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    const hasImage = Array.isArray(body.messages?.[0]?.content);
    if (hasImage) {
      return jsonResponse({ error: { message: 'image_url is not supported by this model' } }, { status: 400 });
    }
    return sseResponse([
      { choices: [{ delta: { content: '已忽略图片并用文字回答' } }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
    ]);
  };
  try {
    const res = await streamChat({
      settings: state.settings,
      messages: modelMsgs,
      maxRetries: 0,
    });
    assert.equal(res.imagesDropped, true, 'fallback marks images dropped');
    assert.equal(res.content, '已忽略图片并用文字回答');
    assert.equal(bodies.length, 2, 'retried once after image rejection');
    assert.ok(Array.isArray(bodies[0].messages[0].content), 'first request tried multimodal content');
    assert.equal(typeof bodies[1].messages[0].content, 'string', 'fallback request uses plain text content');
    assert.match(bodies[1].messages[0].content, /当前模型接口不支持图片输入/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('generation state: tracks multiple sessions independently without locking navigation', () => {
  resetAll();
  resetGeneratingState();
  const c1 = new AbortController();
  const c2 = new AbortController();
  beginGeneration('s1', c1);
  assert.equal(anyGenerating(), true);
  assert.equal(isGeneratingSession('s1'), true);
  assert.equal(isGeneratingSession('s2'), false);
  beginGeneration('s2', c2);
  updateGeneration('s1', { messageId: 'm1', phase: '正在生成回复…' });
  updateGeneration('s2', { messageId: 'm2', phase: '正在执行工具…' });
  assert.deepEqual(activeGenerationSessionIds().sort(), ['s1', 's2']);
  assert.equal(getGenerationForSession('s1').phase, '正在生成回复…');
  assert.equal(getGenerationForSession('s2').phase, '正在执行工具…');
  assert.equal(state.generating.active, true, 'legacy active flag stays true while any run is active');
  assert.equal(finishGeneration('s1', c1), true);
  assert.equal(isGeneratingSession('s1'), false);
  assert.equal(isGeneratingSession('s2'), true, 'other session keeps generating');
  assert.equal(anyGenerating(), true);
  assert.equal(finishGeneration('s2', c2), true);
  assert.equal(anyGenerating(), false);
  assert.equal(state.generating.active, false);
  assert.equal(state.generating.sessionId, null);
});