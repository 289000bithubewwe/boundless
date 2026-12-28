import { runtime } from './bridge.js';
import {
  state,
  clone,
  nowMs,
  replaceStateFromBackup,
  APP_NAME,
  APP_VERSION,
} from './state.js';
import { normalizeChatMode } from './modes.js';

const STORAGE_KEY = 'boundlss.state.v1';
const SAVE_DEBOUNCE_MS = 380;

let saveTimer = null;
let lastSavedAt = 0;
let lastError = '';
let listenersBound = false;

function safeGetItem() {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function safeSetItem(value) {
  try {
    window.localStorage.setItem(STORAGE_KEY, value);
    return { ok: true };
  } catch (err) {
    lastError = err?.message || '本机存储写入失败';
    return { ok: false, error: lastError };
  }
}

function safeRemoveItem() {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

function cleanSessions() {
  const out = {};
  for (const [id, s] of Object.entries(state.sessions)) {
    out[id] = {
      ...s,
      draft: '',
      quote: null,
      messages: (s.messages || []).map((m) => {
        if (m.type !== 'assistant') return m;
        return {
          ...m,
          streaming: false,
          toolEvents: (m.toolEvents || []).map((t) =>
            t.status === 'running'
              ? { ...t, status: 'error', error: t.error || '页面刷新时该工具调用尚未完成' }
              : t,
          ),
        };
      }),
    };
  }
  return out;
}

export function buildLocalSnapshot() {
  const settings = clone(state.settings);
  if (!settings.rememberKeys) {
    settings.apiKey = '';
    settings.githubToken = '';
    settings.apiStatus = 'unconfigured';
    settings.apiMessage = '';
    settings.apiLatency = null;
    settings.lastTestAt = null;
  }
  return {
    app: APP_NAME,
    version: APP_VERSION,
    savedAt: nowMs(),
    workspaces: clone(state.workspaces),
    sessions: clone(cleanSessions()),
    skills: clone(state.skills),
    quickTasks: clone(state.quickTasks),
    subagents: clone(state.subagents.filter((r) => r.status !== 'running' && r.status !== 'queued').slice(-60)),
    pluginPrefs: clone(state.pluginPrefs && typeof state.pluginPrefs === 'object' ? state.pluginPrefs : {}),
    settings,
    activeWorkspaceId: state.activeWorkspaceId,
    activeSessionId: state.activeSessionId,
    expandedWorkspaceIds: [...state.expandedWorkspaceIds],
    usageTotals: { ...state.usageTotals },
    github: {
      query: state.github.query || '',
      sort: state.github.sort || 'best-match',
      results: Array.isArray(state.github.results) ? state.github.results : null,
      total: Number(state.github.total) || 0,
      page: Number(state.github.page) || 1,
    },
    heroMode: normalizeChatMode(state.heroMode),
    heroDraft: state.heroDraft || '',
    heroPermissionMode: state.heroPermissionMode || '',
    sidebarCollapsed: !!state.ui.sidebarCollapsed,
  };
}

function persistNow(reason = 'manual') {
  if (state.generating.active) return false;
  const snapshot = buildLocalSnapshot();
  let text;
  try {
    text = JSON.stringify(snapshot);
  } catch {
    return false;
  }
  const res = safeSetItem(text);
  if (res.ok) {
    lastSavedAt = Date.now();
    lastError = '';
    return true;
  }
  console.warn(`[boundlss] 本地保存失败（${reason}）：${res.error}`);
  return false;
}

function schedulePersist() {
  if (state.generating.active) return;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    persistNow('debounced');
  }, SAVE_DEBOUNCE_MS);
}

function hydrate() {
  const raw = safeGetItem();
  if (!raw) {
    state.settings.rememberKeys = true;
    return false;
  }
  try {
    const data = JSON.parse(raw);
    if (!data || data.app !== APP_NAME) throw new Error('不是 boundlss 的本地快照');
    const next = replaceStateFromBackup(data, { keepSecrets: true, restoreActivity: true });
    state.workspaces = next.workspaces;
    state.sessions = next.sessions;
    state.skills = next.skills;
    state.quickTasks = next.quickTasks;
    state.subagents = next.subagents;
    state.pluginPrefs = next.pluginPrefs || {};
    state.settings = next.settings;
    state.usageTotals = next.usageTotals;
    state.activeWorkspaceId = next.activeWorkspaceId;
    state.activeSessionId = next.activeSessionId;
    state.expandedWorkspaceIds = Array.isArray(data.expandedWorkspaceIds)
      ? data.expandedWorkspaceIds.filter((id) => next.workspaces.some((w) => w.id === id))
      : [state.activeWorkspaceId];
    if (!state.expandedWorkspaceIds.includes(state.activeWorkspaceId)) state.expandedWorkspaceIds.push(state.activeWorkspaceId);
    if (state.activeSessionId && state.sessions[state.activeSessionId]?.archived) state.activeSessionId = null;
    state.view = state.activeSessionId && state.sessions[state.activeSessionId] ? 'chat' : 'home';
    state.github = {
      ...state.github,
      query: typeof data.github?.query === 'string' ? data.github.query : '',
      sort: ['best-match', 'stars', 'updated'].includes(data.github?.sort) ? data.github.sort : 'best-match',
      results: Array.isArray(data.github?.results) ? data.github.results : null,
      total: Number(data.github?.total) || 0,
      loading: false,
      error: '',
      errorKind: '',
      rate: null,
      page: 1,
    };
    state.heroMode = normalizeChatMode(data.heroMode);
    state.heroPermissionMode = ['chat', 'readOnly', 'workspaceWrite', 'fullAccess', 'autoReview'].includes(data.heroPermissionMode)
      ? data.heroPermissionMode
      : null;
    state.heroDraft = typeof data.heroDraft === 'string' ? data.heroDraft : '';
    state.ui.sidebarOpen = false;
    state.ui.sidebarCollapsed = !!data.sidebarCollapsed;
    state.ui.inspectorOpen = false;
    state.ui.heroWsOpen = false;
    state.ui.modeMenuOpen = false;
    state.ui.inspectorTab = 'overview';
    state.ui.modal = null;
    state.ui.workspaceEditId = null;
    state.ui.repoDetail = null;
    state.ui.subagentDetailId = null;
    state.drafts.workspace = null;
    state.drafts.settings = null;
    state.drafts.skill = null;
    state.drafts.quickTask = null;
    state.generating = { active: false, sessionId: null, messageId: null, abort: null, phase: '' };
    return true;
  } catch (err) {
    lastError = err?.message || '本地快照读取失败';
    console.warn('[boundlss] 读取本地保存的数据失败，将使用全新状态：', err);
    state.settings.rememberKeys = true;
    return false;
  }
}

async function proxyFetch(targetUrl, init = {}) {
  const endpoint = `/api/proxy?target=${encodeURIComponent(String(targetUrl))}`;
  return fetch(endpoint, {
    method: init.method || 'POST',
    headers: init.headers || {},
    body: init.body,
    signal: init.signal,
  });
}

async function pickFolder(initialPath = '') {
  return new Promise((resolve) => {
    try {
      const webview = typeof window !== 'undefined' ? window.chrome && window.chrome.webview : null;
      if (!webview || typeof webview.postMessage !== 'function') {
        resolve({ canceled: true, path: '', error: '当前环境不支持打开系统文件夹选择器，请直接填写文件夹路径' });
        return;
      }
      const requestId = `folder_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
      let settled = false;
      let timer = null;
      const cleanup = () => {
        try {
          window.removeEventListener('message', onMessage);
        } catch {
          /* ignore */
        }
        if (timer) clearTimeout(timer);
      };
      const onMessage = (event) => {
        if (settled) return;
        let data = event?.data;
        try {
          if (typeof data === 'string') data = JSON.parse(data);
        } catch {
          return;
        }
        if (!data || data.type !== 'pick-folder-result' || data.requestId !== requestId) return;
        settled = true;
        cleanup();
        resolve({ canceled: !!data.canceled, path: String(data.path || '') });
      };
      window.addEventListener('message', onMessage);
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ canceled: true, path: '', error: '选择文件夹超时，请直接填写路径或重试' });
      }, 120000);
      webview.postMessage(JSON.stringify({ type: 'pick-folder', requestId, initialPath: String(initialPath || '') }));
    } catch (err) {
      resolve({ canceled: true, path: '', error: err?.message || '无法打开系统文件夹选择器' });
    }
  });
}

async function openExternal(url) {
  try {
    const win = window.open(String(url), '_blank', 'noopener,noreferrer');
    if (!win) return { isError: true, error: '桌面窗口拦截了外部链接' };
    return { ok: true };
  } catch (err) {
    return { isError: true, error: err?.message || '无法打开链接' };
  }
}

async function downloadText(filename, mimeType, text) {
  try {
    const blob = new Blob([String(text ?? '')], { type: mimeType || 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = String(filename || 'download.txt');
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      try {
        a.remove();
        URL.revokeObjectURL(url);
      } catch {
        /* ignore */
      }
    }, 1500);
    return { ok: true };
  } catch (err) {
    return { isError: true, error: err?.message || '本机下载不可用' };
  }
}

function bindLifecycle() {
  if (listenersBound) return;
  listenersBound = true;
  const flush = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      if (!state.generating.active) persistNow('visibility');
    }
  };
  try {
    document.addEventListener('visibilitychange', flush);
    window.addEventListener('pagehide', () => {
      if (!state.generating.active) persistNow('pagehide');
    });
  } catch {
    /* ignore */
  }
}

export const platform = {
  kind: 'local',
  async connect() {
    runtime.local = true;
    runtime.platform = platform;
    bindLifecycle();
    return { ok: true, mode: 'local', storageKey: STORAGE_KEY };
  },
  hydrate() {
    return hydrate();
  },
  onStateChange() {
    schedulePersist();
  },
  saveNow() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    return persistNow('saveNow');
  },
  clearSecrets() {
    if (state.settings) {
      state.settings.apiKey = '';
      state.settings.githubToken = '';
    }
    return persistNow('clearSecrets');
  },
  resetStorage() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    safeRemoveItem();
    lastSavedAt = 0;
    lastError = '';
  },
  proxyFetch,
  pickFolder,
  openExternal,
  downloadText,
  getStorageStats() {
    let raw = '';
    try {
      raw = safeGetItem() || '';
    } catch {
      raw = '';
    }
    return { available: true, saved: !!raw, bytes: raw.length * 2, savedAt: lastSavedAt, error: lastError, storageKey: STORAGE_KEY };
  },
};

export default platform;