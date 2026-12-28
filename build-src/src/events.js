import { runtime, isLocal } from './bridge.js';
import {
  state,
  uid,
  nowMs,
  clone,
  getProvider,
  availableProviderIds,
  sanitizeSettings,
  providerReady,
  settingsCatalogKey,
  modelDisplayName,
  reasoningLabel,
  getActiveSession,
  getActiveWorkspace,
  getWorkspaceForSession,
  setActiveSession,
  createSession,
  deleteSession,
  archiveSession,
  unarchiveSession,
  deleteWorkspace,
  createWorkspace,
  sessionsForWorkspace,
  makeTitle,
  normalizeCommand,
  normalizeMessageQuote,
  replaceStateFromBackup,
  createInitialState,
  fmtTokens,
  fmtTime,
  APP_NAME,
  APP_VERSION,
  HERO_SUGGESTIONS,
  getSessionPermissionMode,
} from './state.js';
import { renderApp, renderModal, renderSlashMenu, computeSlash, clearMarkdownCache } from './ui.js';
import { sessionContextState, runMainTurn, compressContext } from './agent.js';
import { listModelEntries, testConnection, validateProviderSettings, normalizeApiError } from './api.js';
import { searchRepos, getRepo, getReadme, githubErrorMessage } from './github.js';
import { createSubagentRun, startStandaloneSubagent, cancelSubagent, deleteSubagentRun, setSubagentUpdateHook } from './subagents.js';
import {
  initPluginsOnBoot,
  setPluginUpdateHook,
  syncPlugins,
  installPluginFromFolder,
  installExamplePlugin,
  installTemplatePlugin,
  preflightPluginFromFolder,
  convertPluginFromFolder,
  upgradePluginFromFolder,
  rollbackPluginById,
  removePluginById,
  setPluginEnabled,
  reloadPluginById,
  savePluginConfig,
  scanDshPlugins,
  pluginPreflightText,
  invokePluginSlotAction,
  runPluginInputAction,
  runPluginCommand,
  getPluginToolValue,
  getPluginSlotData,
} from './plugins.js';
import {
  initRunCenterOnBoot,
  refreshRunCenter,
  setRunCenterUpdateHook,
  setRunCenterNotify,
  handleRunCenterAction,
} from './run-center.js';
import { initMcpOnBoot, loadMcp, setMcpUpdateHook, setMcpNotify, runMcpAction } from './mcp.js';
import { icon } from './icons.js';
import { escapeHtml as esc } from './markdown.js';
import {
  PERMISSION_MODES,
  permissionInfo,
  permissionCapabilities,
  normalizePermissionMode,
  isDefaultablePermissionMode,
} from './permissions.js';
import { normalizeChatMode, chatModeCapabilities } from './modes.js';
import {
  applyBackgroundTheme,
  bgWheelPoint,
  clampBgBubbleTint,
  clampBgDialogTint,
  clampBgIntensity,
  computeBackgroundTheme,
  DEFAULT_BG_BUBBLE_TINT,
  DEFAULT_BG_COLOR,
  DEFAULT_BG_DIALOG_TINT,
  DEFAULT_BG_INTENSITY,
  findBgPreset,
  hexToHsv,
  hsvToHex,
  normalizeBgColor,
} from './theme.js';

const SETTING_KEYS = [
  'provider',
  'model',
  'apiKey',
  'baseUrl',
  'githubToken',
  'temperature',
  'maxTokens',
  'contextWindow',
  'autoCompress',
  'compressThreshold',
  'keepRecentMessages',
  'enableGitHub',
  'enableSubagents',
  'maxSubagents',
  'maxSubagentDepth',
  'subagentModel',
  'customSystemPrompt',
  'rememberKeys',
  'reasoningEffort',
  'bgColor',
  'bgIntensity',
  'bgDialogTint',
  'bgBubbleTint',
  'defaultPermissionMode',
];

const MODEL_CATALOG_TTL_MS = 5 * 60 * 1000;

const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'json', 'jsonl', 'csv', 'tsv', 'yml', 'yaml', 'xml', 'html', 'htm', 'css', 'scss', 'less',
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'java', 'kt', 'go', 'rs', 'c', 'h', 'cpp', 'hpp', 'cs', 'rb', 'php',
  'sh', 'bash', 'bat', 'cmd', 'ps1', 'toml', 'ini', 'cfg', 'conf', 'log', 'sql', 'vue', 'svelte', 'env', 'gitignore',
  'dockerfile', 'makefile', 'gradle', 'properties', 'tex', 'rst', 'proto', 'graphql', 'lua', 'r', 'swift', 'dart',
]);

const NUMBER_FIELDS = new Set([
  'temperature',
  'maxTokens',
  'contextWindow',
  'compressThreshold',
  'keepRecentMessages',
  'maxSubagents',
  'maxSubagentDepth',
  'bgIntensity',
  'bgDialogTint',
  'bgBubbleTint',
]);

let appRoot = null;
let modalRoot = null;
let toastRoot = null;
let renderTimer = null;
let pendingForceScroll = false;
let pendingUploadTarget = null;
let busyCompress = false;
let globalListenersBound = false;
let modelRefreshPromise = null;
let timelinePointerInside = false;
let timelinePreviewTick = null;
let timelineFollow = { rail: null, index: -1, count: -1, height: -1 };
let bgWheelDrag = null;

/* ------------------------------- Render core -------------------------------- */

function captureFocus() {
  const el = document.activeElement;
  if (!el || !el.id) return null;
  let sel = null;
  try {
    if (typeof el.selectionStart === 'number' && ['text', 'search', 'url', 'tel', 'password', ''].includes(el.type || '')) {
      sel = [el.selectionStart, el.selectionEnd];
    }
  } catch {
    sel = null;
  }
  return { id: el.id, sel };
}

function restoreFocus(f) {
  if (!f) return;
  const el = document.getElementById(f.id);
  if (!el || typeof el.focus !== 'function') return;
  try {
    el.focus({ preventScroll: true });
    if (f.sel && typeof el.setSelectionRange === 'function') {
      try {
        el.setSelectionRange(f.sel[0], f.sel[1]);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

const TIMELINE_PITCH = 10;
const TIMELINE_INSET = 6;
const TIMELINE_FADE = 24;

function timelinePreviewElement(rail) {
  return rail ? rail.querySelector('.chat-timeline-preview') : null;
}

function positionTimelinePreview(rail, tick) {
  const pop = timelinePreviewElement(rail);
  if (!pop || !tick) return;
  const wrap = tick.closest ? tick.closest('.chat-tick-wrap') : null;
  if (!wrap) return;
  const rr = rail.getBoundingClientRect();
  const wr = wrap.getBoundingClientRect();
  if (!rr || !wr || (!rr.height && !wr.height)) {
    pop.style.setProperty('--turn-preview-center', '0px');
    return;
  }
  const center = wr.top + wr.height / 2 - rr.top;
  pop.style.setProperty('--turn-preview-center', `${Math.round(center * 10) / 10}px`);
}

function hideTimelinePreview() {
  const rail = document.getElementById('chat-timeline');
  if (rail) {
    rail.classList.remove('preview-open');
    rail.querySelectorAll('.chat-tick-wrap.previewing').forEach((wrap) => wrap.classList.remove('previewing'));
    rail.querySelectorAll('.chat-tick[aria-describedby]').forEach((tick) => tick.removeAttribute('aria-describedby'));
    const pop = timelinePreviewElement(rail);
    if (pop) pop.hidden = true;
  }
  timelinePreviewTick = null;
}

function showTimelinePreview(tick) {
  const rail = tick && tick.closest ? tick.closest('.chat-timeline') : null;
  const wrap = tick && tick.closest ? tick.closest('.chat-tick-wrap') : null;
  const source = wrap ? wrap.querySelector('.chat-tick-data') : null;
  const pop = timelinePreviewElement(rail);
  if (!rail || !wrap || !source || !pop) return;
  if (timelinePreviewTick !== tick) {
    rail.querySelectorAll('.chat-tick-wrap.previewing').forEach((w) => w.classList.remove('previewing'));
    timelinePreviewTick = tick;
    wrap.classList.add('previewing');
    const sourceTitle = source.querySelector('.chat-tick-pop-title');
    const sourceBody = source.querySelector('.chat-tick-pop-body');
    const previewTitle = pop.querySelector('.chat-tick-pop-title');
    const previewBody = pop.querySelector('.chat-tick-pop-body');
    if (previewTitle) previewTitle.textContent = sourceTitle ? sourceTitle.textContent : '';
    if (previewBody) previewBody.textContent = sourceBody ? sourceBody.textContent : '';
    rail.querySelectorAll('.chat-tick[aria-describedby]').forEach((t) => t.removeAttribute('aria-describedby'));
    tick.setAttribute('aria-describedby', 'chat-timeline-preview');
    pop.hidden = false;
    rail.classList.add('preview-open');
  }
  positionTimelinePreview(rail, tick);
}

function updateTimelineScroller(rail) {
  const railScroller = rail ? rail.querySelector('.chat-timeline-scroller') : null;
  if (!railScroller) return;
  const top = railScroller.scrollTop || 0;
  const max = Math.max(0, (railScroller.scrollHeight || 0) - (railScroller.clientHeight || 0));
  railScroller.classList.toggle('fade-top', top > 1);
  railScroller.classList.toggle('fade-bottom', max - top > 1);
  if (timelinePreviewTick && rail.contains(timelinePreviewTick)) positionTimelinePreview(rail, timelinePreviewTick);
}

function syncChatTimeline() {
  const scroller = document.getElementById('chat-scroll');
  const rail = document.getElementById('chat-timeline');
  if (!scroller || !rail) {
    timelinePreviewTick = null;
    timelineFollow = { rail: null, index: -1, count: -1, height: -1 };
    return;
  }
  const band = scroller.clientHeight || 0;
  if (band > 0) rail.style.setProperty('--chat-band', `${band}px`);
  const thread = document.getElementById('chat-thread');
  if (thread) {
    const mr = scroller.getBoundingClientRect();
    const tr = thread.getBoundingClientRect();
    if (mr && mr.width > 0 && tr) {
      const gutter = tr.left - mr.left;
      const compact = gutter < 48;
      rail.classList.toggle('is-compact', compact);
      rail.classList.toggle('is-narrow', gutter < 20);
      rail.style.left = compact ? `${Math.max(0, Math.min(12, gutter - 24))}px` : '';
    }
  }
  if (timelineFollow.rail !== rail) {
    timelineFollow = { rail, index: -1, count: -1, height: -1 };
    timelinePreviewTick = null;
    timelinePointerInside = false;
  }
  const ticks = Array.from(rail.querySelectorAll('.chat-tick[data-target-id]'));
  if (!ticks.length) return;
  const msgs = new Map();
  scroller.querySelectorAll('.msg[data-msg-id]').forEach((node) => {
    if (node.dataset.msgId) msgs.set(node.dataset.msgId, node);
  });
  let active = ticks[ticks.length - 1];
  const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 24;
  if (!atBottom) {
    const sRect = scroller.getBoundingClientRect();
    const anchor = sRect.top + Math.min(Math.max((scroller.clientHeight || 0) * 0.34, 72), 200);
    let bestTop = -Infinity;
    for (const tick of ticks) {
      const msg = msgs.get(tick.dataset.targetId);
      if (!msg) continue;
      const r = msg.getBoundingClientRect();
      if (r.top <= anchor && r.top > bestTop) {
        bestTop = r.top;
        active = tick;
      }
    }
    if (bestTop === -Infinity) {
      let firstTop = Infinity;
      for (const tick of ticks) {
        const msg = msgs.get(tick.dataset.targetId);
        if (!msg) continue;
        const r = msg.getBoundingClientRect();
        if (r.bottom > sRect.top && r.top < firstTop) {
          firstTop = r.top;
          active = tick;
        }
      }
    }
  }
  for (const tick of ticks) tick.classList.toggle('active', tick === active);
  const railScroller = rail.querySelector('.chat-timeline-scroller');
  const activeIndex = ticks.indexOf(active);
  const height = railScroller ? railScroller.clientHeight || 0 : 0;
  if (railScroller && height > 0 && activeIndex >= 0) {
    const prev = timelineFollow;
    const count = ticks.length;
    const changed = prev.index !== activeIndex || prev.count !== count || prev.height !== height;
    if (changed && !timelinePointerInside) {
      const first = prev.index === -1;
      const behavior = !first && prev.count === count && prev.height === height ? 'smooth' : 'auto';
      const center = activeIndex * TIMELINE_PITCH + TIMELINE_INSET;
      const marks = rail.querySelector('.chat-timeline-marks');
      const total = marks && marks.offsetHeight ? marks.offsetHeight : count * TIMELINE_PITCH + 2;
      const current = railScroller.scrollTop || 0;
      const inBand = center >= current + TIMELINE_FADE && center <= current + height - TIMELINE_FADE;
      const target = first || !inBand ? Math.max(0, Math.min(Math.max(0, total - height), center - height / 2)) : current;
      timelineFollow = { rail, index: activeIndex, count, height };
      if (target !== current) {
        try {
          if (typeof railScroller.scrollTo === 'function') railScroller.scrollTo({ top: target, behavior });
          else railScroller.scrollTop = target;
        } catch {
          railScroller.scrollTop = target;
        }
      }
    }
  }
  updateTimelineScroller(rail);
}

function onTimelinePointerOver(e) {
  const target = e.target && typeof e.target.closest === 'function' ? e.target : null;
  if (!target) return;
  if (target.closest('.chat-timeline')) timelinePointerInside = true;
  const tick = target.closest('.chat-tick');
  if (tick) showTimelinePreview(tick);
}

function onTimelinePointerOut(e) {
  const target = e.target && typeof e.target.closest === 'function' ? e.target : null;
  if (!target || !target.closest('.chat-timeline')) return;
  const to = e.relatedTarget;
  if (to && typeof to.closest === 'function' && to.closest('.chat-timeline')) return;
  timelinePointerInside = false;
  hideTimelinePreview();
}

function onTimelineFocusIn(e) {
  const tick = e.target && typeof e.target.closest === 'function' ? e.target.closest('.chat-tick') : null;
  if (tick) showTimelinePreview(tick);
}

function onTimelineFocusOut(e) {
  const target = e.target && typeof e.target.closest === 'function' ? e.target : null;
  if (!target || !target.closest('.chat-timeline')) return;
  const to = e.relatedTarget;
  if (to && typeof to.closest === 'function' && to.closest('.chat-timeline')) return;
  hideTimelinePreview();
}

function renderAll({ forceScroll = false } = {}) {
  if (!appRoot) return;
  const themeSource = state.ui.modal?.type === 'settings' && state.drafts.settings ? state.drafts.settings : state.settings;
  applyBackgroundTheme(themeSource);
  const scroller = document.getElementById('chat-scroll');
  let nearBottom = true;
  let prevTop = 0;
  if (scroller) {
    prevTop = scroller.scrollTop || 0;
    nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 160;
  }
  const focus = captureFocus();
  const settingsPanel = modalRoot ? modalRoot.querySelector('.settings-panel') : null;
  const settingsScroll = settingsPanel ? settingsPanel.scrollTop || 0 : 0;
  const mpScrollEl = appRoot.querySelector('.mp-scroll');
  const mpScroll = mpScrollEl ? mpScrollEl.scrollTop || 0 : 0;
  appRoot.innerHTML = renderApp();
  const mpScrollNew = appRoot.querySelector('.mp-scroll');
  if (mpScrollNew && mpScroll) mpScrollNew.scrollTop = mpScroll;
  if (modalRoot) {
    modalRoot.innerHTML = renderModal();
    const sp2 = modalRoot.querySelector('.settings-panel');
    if (sp2) sp2.scrollTop = settingsScroll;
  }
  const sc2 = document.getElementById('chat-scroll');
  if (sc2) {
    if (forceScroll || nearBottom) sc2.scrollTop = sc2.scrollHeight;
    else sc2.scrollTop = prevTop;
  }
  restoreFocus(focus);
  syncChatTimeline();
  try {
    runtime.platform?.onStateChange?.();
  } catch {
    /* ignore persistence errors */
  }
}

function scheduleRender({ immediate = false, forceScroll = false } = {}) {
  if (forceScroll) pendingForceScroll = true;
  if (immediate) {
    if (renderTimer) {
      clearTimeout(renderTimer);
      renderTimer = null;
    }
    const fs = pendingForceScroll;
    pendingForceScroll = false;
    renderAll({ forceScroll: fs });
    return;
  }
  if (renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    const fs = pendingForceScroll;
    pendingForceScroll = false;
    renderAll({ forceScroll: fs });
  }, 70);
}

function showToast(message, type = 'info', duration = 3200) {
  if (!toastRoot) return;
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  const ic = type === 'success' ? 'check' : type === 'error' ? 'alert' : type === 'warn' ? 'alert' : 'info';
  el.innerHTML = `${icon(ic, 15)}<span>${esc(message)}</span>`;
  toastRoot.appendChild(el);
  while (toastRoot.children.length > 4) toastRoot.removeChild(toastRoot.firstElementChild);
  setTimeout(() => {
    try {
      el.remove();
    } catch {
      /* ignore */
    }
  }, duration);
}

function focusComposer() {
  const el = document.getElementById('composer-input');
  if (!el) return;
  try {
    el.focus({ preventScroll: true });
    const len = el.value.length;
    if (typeof el.setSelectionRange === 'function') el.setSelectionRange(len, len);
  } catch {
    /* ignore */
  }
}

async function copyToClipboard(text) {
  const value = String(text ?? '');
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    /* fallback below */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', 'readonly');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    if (typeof document.execCommand === 'function') ok = document.execCommand('copy');
    ta.remove();
    return !!ok;
  } catch {
    return false;
  }
}

/* -------------------------------- Navigation -------------------------------- */

function guardGenerating() {
  if (state.generating.active) {
    showToast('正在生成中，请先停止当前回复再切换', 'warn');
    return true;
  }
  return false;
}

function cleanFolderPath(value) {
  return String(value || '').trim().slice(0, 500);
}

function folderBaseName(value) {
  const clean = cleanFolderPath(value).replace(/[\\/]+$/, '');
  return clean.split(/[\\/]/).filter(Boolean).pop() || '';
}

function emptyWorkspaceDraft() {
  return { name: '', description: '', folderPath: '' };
}

function ensureWorkspaceDraft(id) {
  const w = state.workspaces.find((x) => x.id === id);
  if (!w) return null;
  state.drafts.workspace = { id: w.id, name: w.name, description: w.description || '', instructions: w.instructions || '', folderPath: w.folderPath || '' };
  return state.drafts.workspace;
}

async function chooseFolderForDraft(draft) {
  if (!draft) return false;
  if (draft._pickingFolder) return false;
  const picker = runtime.platform && typeof runtime.platform.pickFolder === 'function' ? runtime.platform.pickFolder : null;
  if (!picker) {
    showToast('仅桌面版支持打开系统文件夹选择器，请直接填写路径', 'warn', 3600);
    return false;
  }
  draft._pickingFolder = true;
  scheduleRender({ immediate: true });
  try {
    const res = await picker.call(runtime.platform, draft.folderPath || '');
    draft._pickingFolder = false;
    if (res?.error) {
      showToast(res.error, 'warn', 3600);
      scheduleRender({ immediate: true });
      return false;
    }
    if (res && !res.canceled && res.path) {
      draft.folderPath = cleanFolderPath(res.path);
      if ('name' in draft && !String(draft.name || '').trim()) draft.name = folderBaseName(draft.folderPath).slice(0, 60);
      scheduleRender({ immediate: true });
      return true;
    }
    scheduleRender({ immediate: true });
    return false;
  } catch (err) {
    draft._pickingFolder = false;
    showToast(err?.message || '无法打开系统文件夹选择器', 'warn', 3600);
    scheduleRender({ immediate: true });
    return false;
  }
}

function resetSlash() {
  state.ui.slash = { index: 0, dismissed: false };
}

function goHome() {
  if (guardGenerating()) return;
  state.activeSessionId = null;
  state.view = 'home';
  state.ui.workspaceEditId = null;
  state.ui.sidebarOpen = false;
  state.ui.heroWsOpen = false;
  state.ui.modeMenuOpen = false;
  if (state.ui.modelMenu) state.ui.modelMenu.open = false;
  state.heroDraft = '';
  resetSlash();
  scheduleRender({ immediate: true });
  focusComposer();
}

function startNewSession(mode) {
  const ws = getActiveWorkspace();
  const session = createSession({
    workspaceId: ws.id,
    title: '新会话',
    mode: normalizeChatMode(mode),
    tools: { github: state.settings.enableGitHub, subagents: state.settings.enableSubagents },
    activate: true,
  });
  session.titleEdited = false;
  session.draft = state.heroDraft || '';
  state.heroDraft = '';
  if (!state.expandedWorkspaceIds.includes(ws.id)) state.expandedWorkspaceIds.push(ws.id);
  state.ui.workspaceEditId = null;
  state.ui.sidebarOpen = false;
  state.ui.heroWsOpen = false;
  state.ui.modeMenuOpen = false;
  state.ui.modal = null;
  if (state.ui.modelMenu) state.ui.modelMenu.open = false;
  resetSlash();
  scheduleRender({ immediate: true });
  focusComposer();
}

function goNewSession() {
  if (guardGenerating()) return;
  state.ui.heroWsOpen = false;
  state.ui.modeMenuOpen = false;
  state.ui.sidebarOpen = false;
  state.ui.modal = { type: 'mode-select' };
  scheduleRender({ immediate: true });
}

function goView(view) {
  if (!['skills', 'plugins', 'runCenter', 'github', 'subagents', 'tasks', 'workspace'].includes(view)) return;
  if (guardGenerating()) return;
  if (state.ui.modal?.type === 'settings') {
    state.ui.modal = null;
    state.drafts.settings = null;
  }
  if (view === 'workspace') {
    const id = state.activeWorkspaceId;
    state.ui.workspaceEditId = id;
    ensureWorkspaceDraft(id);
  }
  state.view = view;
  state.ui.sidebarOpen = false;
  state.ui.heroWsOpen = false;
  state.ui.modeMenuOpen = false;
  if (state.ui.modelMenu) state.ui.modelMenu.open = false;
  resetSlash();
  scheduleRender({ immediate: true });
  if (view === 'plugins' && isLocal() && !state.ui.pluginsLoading) {
    void syncPlugins().catch((err) => {
      showToast(err?.message || '读取插件目录失败', 'error', 3600);
    });
  }
  if (view === 'runCenter' && isLocal()) {
    void refreshRunCenter({ silent: false }).catch(() => {});
  }
}

/* ---------------------------------- Plugins --------------------------------- */

function openPluginInstallModal() {
  state.drafts.pluginInstall = { mode: 'install', path: '', error: '', busy: false, picking: false, preflight: null, preflightPath: '', preflighting: false };
  state.ui.modal = { type: 'plugin-install' };
  scheduleRender({ immediate: true });
  setTimeout(() => document.getElementById('plugin-install-path')?.focus(), 30);
}

function openPluginUpgradeModal(id) {
  const p = (state.plugins || []).find((x) => x.id === id);
  if (!p) return;
  state.drafts.pluginInstall = { mode: 'upgrade', id, name: p.name || p.id, path: '', error: '', busy: false, picking: false, preflight: null, preflightPath: '', preflighting: false };
  state.ui.modal = { type: 'plugin-install' };
  scheduleRender({ immediate: true });
  setTimeout(() => document.getElementById('plugin-install-path')?.focus(), 30);
}

function openPluginConvertModal(sourcePath = '') {
  state.drafts.pluginInstall = { mode: 'convert', path: sourcePath, preflight: null, preflightPath: '', preflighting: false, error: '', busy: false, picking: false };
  state.ui.modal = { type: 'plugin-install' };
  scheduleRender({ immediate: true });
  setTimeout(() => document.getElementById('plugin-install-path')?.focus(), 30);
}

function pluginInstallPathValue() {
  return String(state.drafts.pluginInstall?.path || '').trim().replace(/^"(.*)"$/, '$1');
}

async function runPluginPreflight(silent = false) {
  const d = state.drafts.pluginInstall;
  if (!d || d.busy || d.preflighting) return null;
  const path = pluginInstallPathValue();
  if (!path) {
    d.error = '请填写或选择插件文件夹路径';
    scheduleRender({ immediate: true });
    return null;
  }
  d.preflighting = true;
  d.error = '';
  if (!silent) scheduleRender({ immediate: true });
  try {
    const pf = await preflightPluginFromFolder(path);
    d.preflight = pf && typeof pf === 'object' ? pf : null;
    d.preflightPath = path;
  } catch (err) {
    d.preflight = null;
    d.error = err?.message || '预检失败';
  }
  d.preflighting = false;
  if (!silent) scheduleRender({ immediate: true });
  return d.preflight;
}

async function pickPluginFolder() {
  const d = state.drafts.pluginInstall;
  if (!d || d.busy || d.picking) return;
  const picker = runtime.platform && typeof runtime.platform.pickFolder === 'function' ? runtime.platform.pickFolder : null;
  if (!picker) {
    showToast('当前环境不支持系统文件夹选择器，请直接填写插件文件夹路径', 'warn', 3600);
    return;
  }
  d.picking = true;
  scheduleRender({ immediate: true });
  try {
    const res = await picker.call(runtime.platform, d.path || '');
    d.picking = false;
    if (res?.error) showToast(res.error, 'warn', 3600);
    else if (res && !res.canceled && res.path) {
      d.path = String(res.path);
      d.error = '';
      d.preflight = null;
      d.preflightPath = '';
    }
    scheduleRender({ immediate: true });
  } catch (err) {
    d.picking = false;
    showToast(err?.message || '无法打开系统文件夹选择器', 'warn', 3600);
    scheduleRender({ immediate: true });
  }
}

async function submitPluginInstall() {
  const d = state.drafts.pluginInstall;
  if (!d || d.busy) return;
  if (d.mode === 'convert') {
    await submitPluginConvert();
    return;
  }
  const path = pluginInstallPathValue();
  if (!path) {
    d.error = '请填写或选择插件文件夹路径';
    scheduleRender({ immediate: true });
    return;
  }
  const upgrade = d.mode === 'upgrade';
  if (upgrade) {
    d.busy = true;
    d.error = '';
    scheduleRender({ immediate: true });
    try {
      const res = await upgradePluginFromFolder(d.id, path);
      state.ui.modal = null;
      state.drafts.pluginInstall = null;
      scheduleRender({ immediate: true });
      if (res.rolledBack) {
        showToast(`新版本激活失败，已自动回滚到旧版本：${res.rollbackReason || '原因未知'}`, 'warn', 5200);
      } else {
        showToast(`已升级插件「${res.name || res.id}」${res.version ? ` 到 v${res.version}` : ''}`, 'success', 3200);
      }
    } catch (err) {
      d.busy = false;
      d.error = err?.message || '升级失败';
      scheduleRender({ immediate: true });
      showToast(d.error, 'error', 4200);
    }
    return;
  }
  d.busy = true;
  d.error = '';
  scheduleRender({ immediate: true });
  try {
    if (!d.preflight || d.preflightPath !== path) {
      try {
        const pf = await preflightPluginFromFolder(path);
        d.preflight = pf && typeof pf === 'object' ? pf : null;
        d.preflightPath = path;
      } catch {
        // 预检接口不可用时继续走安装接口；真正的清单/能力校验由安装接口强制执行。
        d.preflight = null;
      }
    }
    if (d.preflight && d.preflight.installable === false) {
      d.busy = false;
      d.error = pluginPreflightText(d.preflight) || d.preflight.summary || '预检未通过，不能植入';
      scheduleRender({ immediate: true });
      return;
    }
    const meta = await installPluginFromFolder(path, { replace: false });
    state.ui.modal = null;
    state.drafts.pluginInstall = null;
    scheduleRender({ immediate: true });
    showToast(`已植入插件「${meta.name || meta.id}」`, 'success', 3200);
  } catch (err) {
    const msg = err?.message || String(err);
    d.busy = false;
    if (/已存在/.test(msg)) {
      scheduleRender({ immediate: true });
      openConfirm({
        title: '插件已存在',
        message: `${msg}\n要用新版本覆盖已植入的插件吗？已有配置会保留，旧版本会自动备份到 .history 以便回滚。`,
        confirmLabel: '覆盖植入',
        danger: true,
        onOk: async () => {
          try {
            const meta = await installPluginFromFolder(path, { replace: true });
            state.drafts.pluginInstall = null;
            state.ui.modal = null;
            scheduleRender({ immediate: true });
            showToast(`已更新插件「${meta.name || meta.id}」`, 'success', 3200);
          } catch (e) {
            showToast(e?.message || '覆盖植入失败', 'error', 3600);
            scheduleRender({ immediate: true });
          }
        },
      });
      scheduleRender({ immediate: true });
      return;
    }
    d.error = msg;
    scheduleRender({ immediate: true });
    showToast(msg, 'error', 3600);
  }
}

async function submitPluginConvert(d = state.drafts.pluginInstall) {
  if (!d || d.busy) return;
  const path = pluginInstallPathValue();
  if (!path) {
    d.error = '请填写或选择插件文件夹路径';
    scheduleRender({ immediate: true });
    return;
  }
  d.busy = true;
  d.error = '';
  scheduleRender({ immediate: true });
  try {
    const res = await convertPluginFromFolder(path, { install: true, replace: false });
    if (state.drafts.pluginInstall === d) state.drafts.pluginInstall = null;
    state.ui.modal = null;
    scheduleRender({ immediate: true });
    const label = res.name || res.id || '插件';
    if (res.converted) {
      const planTarget = res.conversionPlan?.targetManifest === 2 ? '清单 v2' : res.conversionPlan?.targetManifest === 1 ? '兼容模式 v1' : '';
      showToast(`已用核心转换内核转换并植入「${label}」${planTarget ? `（${planTarget}）` : ''}`, 'success', 3800);
    } else {
      showToast(`「${label}」已是可用插件，已直接植入`, 'success', 3200);
    }
  } catch (err) {
    const msg = err?.message || String(err);
    d.busy = false;
    if (/已存在/.test(msg)) {
      scheduleRender({ immediate: true });
      openConfirm({
        title: '插件已存在',
        message: `${msg}\n要用核心转换内核转换后的版本覆盖已植入的插件吗？已有配置会保留，旧版本会自动备份到 .history 以便回滚。`,
        confirmLabel: '转换并覆盖',
        danger: true,
        onOk: async () => {
          try {
            const res = await convertPluginFromFolder(path, { install: true, replace: true });
            if (state.drafts.pluginInstall === d) state.drafts.pluginInstall = null;
            state.ui.modal = null;
            scheduleRender({ immediate: true });
            showToast(`已用核心转换内核转换并覆盖插件「${res.name || res.id || '插件'}」`, 'success', 3600);
          } catch (e) {
            state.drafts.pluginInstall = d;
            d.busy = false;
            d.error = e?.message || '转换覆盖失败';
            state.ui.modal = { type: 'plugin-install' };
            scheduleRender({ immediate: true });
            showToast(d.error, 'error', 4200);
          }
        },
      });
      scheduleRender({ immediate: true });
      return;
    }
    d.error = msg;
    scheduleRender({ immediate: true });
    showToast(msg, 'error', 4600);
  }
}

function openPluginConfigModal(id) {
  const p = (state.plugins || []).find((x) => x.id === id);
  if (!p) return;
  const fields = Array.isArray(p.configFields) ? p.configFields : [];
  const cur = p.config && typeof p.config === 'object' ? p.config : {};
  const mode = fields.length ? 'form' : 'json';
  const values = {};
  for (const f of fields) values[f.key] = cur[f.key] !== undefined ? cur[f.key] : f.default;
  state.drafts.pluginConfig = {
    id,
    name: p.name || id,
    mode,
    fields,
    values,
    jsonText: JSON.stringify(cur, null, 2),
    error: '',
    busy: false,
  };
  state.ui.modal = { type: 'plugin-config' };
  scheduleRender({ immediate: true });
}

async function savePluginConfigDraft() {
  const d = state.drafts.pluginConfig;
  if (!d || d.busy) return;
  let config = {};
  if (d.mode === 'form') {
    for (const f of d.fields || []) {
      const raw = d.values ? d.values[f.key] : undefined;
      if (f.type === 'boolean') config[f.key] = !!raw;
      else if (f.type === 'number') {
        if (raw !== '' && raw !== undefined && raw !== null && Number.isFinite(Number(raw))) config[f.key] = Number(raw);
      } else if (f.type === 'any') {
        if (raw !== undefined) config[f.key] = raw;
      } else if (raw !== undefined && raw !== null) config[f.key] = String(raw);
    }
  } else {
    try {
      const parsed = JSON.parse(String(d.jsonText || '{}').trim() || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('配置必须是一个 JSON 对象');
      config = parsed;
    } catch (err) {
      d.error = `JSON 无效：${err?.message || err}`;
      scheduleRender({ immediate: true });
      return;
    }
  }
  d.busy = true;
  d.error = '';
  scheduleRender({ immediate: true });
  try {
    await savePluginConfig(d.id, config);
    const name = d.name;
    state.ui.modal = null;
    state.drafts.pluginConfig = null;
    scheduleRender({ immediate: true });
    showToast(`「${name}」配置已保存并热重载`, 'success', 2800);
  } catch (err) {
    d.busy = false;
    d.error = err?.message || '保存配置失败';
    scheduleRender({ immediate: true });
    showToast(d.error, 'error', 3600);
  }
}

async function refreshPluginScan() {
  const d = state.drafts.pluginScan;
  if (!d) return;
  d.loading = true;
  d.error = '';
  scheduleRender({ immediate: true });
  try {
    const res = await scanDshPlugins();
    d.loading = false;
    d.root = res.root || '';
    d.exists = res.exists !== false;
    d.candidates = Array.isArray(res.candidates) ? res.candidates : [];
  } catch (err) {
    d.loading = false;
    d.error = err?.message || '扫描本机 DSH 插件失败';
  }
  scheduleRender({ immediate: true });
}

async function openPluginScanModal() {
  state.drafts.pluginScan = { loading: true, error: '', root: '', exists: false, candidates: [], busyId: '' };
  state.ui.modal = { type: 'plugin-scan' };
  scheduleRender({ immediate: true });
  await refreshPluginScan();
}

async function installScannedPlugin(id, sourcePath) {
  const d = state.drafts.pluginScan;
  if (!d || d.busyId) return;
  d.busyId = id;
  scheduleRender({ immediate: true });
  try {
    const meta = await installPluginFromFolder(sourcePath, { replace: false });
    d.busyId = '';
    const c = (d.candidates || []).find((x) => x.id === id || x.sourcePath === sourcePath);
    if (c) c.installed = true;
    showToast(`已植入插件「${meta.name || meta.id}」`, 'success', 3000);
  } catch (err) {
    const msg = err?.message || String(err);
    d.busyId = '';
    if (/已存在/.test(msg)) {
      const c = (d.candidates || []).find((x) => x.id === id || x.sourcePath === sourcePath);
      if (c) c.installed = true;
      showToast('该插件已经植入过了，可在插件页直接停用、配置或移除', 'warn', 3600);
    } else {
      showToast(msg, 'error', 3600);
    }
  }
  scheduleRender({ immediate: true });
}

async function convertScannedPlugin(id, sourcePath) {
  const d = state.drafts.pluginScan;
  if (!d || d.busyId) return;
  d.busyId = id;
  scheduleRender({ immediate: true });
  try {
    const meta = await convertPluginFromFolder(sourcePath, { install: true, replace: false });
    d.busyId = '';
    const c = (d.candidates || []).find((x) => x.id === id || x.sourcePath === sourcePath);
    if (c) {
      c.installed = true;
      c.converted = true;
    }
    showToast(meta.converted ? `已用核心转换内核转换并植入「${meta.name || meta.id || '插件'}」` : `「${meta.name || meta.id || '插件'}」已是可用插件，已植入`, 'success', 3600);
  } catch (err) {
    const msg = err?.message || String(err);
    d.busyId = '';
    if (/已存在/.test(msg)) {
      scheduleRender({ immediate: true });
      openConfirm({
        title: '插件已存在',
        message: `${msg}\n要用核心转换内核转换后的版本覆盖已植入的插件吗？已有配置会保留，旧版本会自动备份到 .history 以便回滚。`,
        confirmLabel: '转换并覆盖',
        danger: true,
        onOk: async () => {
          try {
            const meta = await convertPluginFromFolder(sourcePath, { install: true, replace: true });
            const scan = state.drafts.pluginScan;
            const c = (scan?.candidates || []).find((x) => x.id === id || x.sourcePath === sourcePath);
            if (c) {
              c.installed = true;
              c.converted = true;
            }
            showToast(`已用核心转换内核转换并覆盖插件「${meta.name || meta.id || '插件'}」`, 'success', 3600);
            if (scan) {
              state.ui.modal = { type: 'plugin-scan' };
              scheduleRender({ immediate: true });
            }
          } catch (e) {
            showToast(e?.message || '转换覆盖失败', 'error', 4200);
            scheduleRender({ immediate: true });
          }
        },
      });
      return;
    }
    showToast(msg, 'error', 4400);
  }
  scheduleRender({ immediate: true });
}

function openPluginRemoveConfirm(id) {
  const p = (state.plugins || []).find((x) => x.id === id);
  if (!p) return;
  openConfirm({
    title: '移除插件',
    message: `确定从插件插槽移除「${p.name || p.id}」吗？\n会删除 boundlss 插件目录里的安装副本，原始插件文件夹不受影响。`,
    confirmLabel: '移除插件',
    danger: true,
    onOk: async () => {
      try {
        await removePluginById(id);
        showToast(`已移除插件「${p.name || p.id}」`, 'success', 2600);
      } catch (err) {
        showToast(err?.message || '移除插件失败', 'error', 3600);
      }
    },
  });
  scheduleRender({ immediate: true });
}

async function refreshPluginsWithToast() {
  try {
    await syncPlugins({ reloadAll: false });
    showToast('插件插槽已刷新', 'success', 2000);
  } catch (err) {
    showToast(err?.message || '刷新插件失败', 'error', 3600);
  }
}

async function installOfficialExample(exampleId) {
  if (!exampleId) return;
  try {
    const meta = await installExamplePlugin(exampleId);
    showToast(`已植入官方示例「${meta.name || meta.id}」`, 'success', 3000);
  } catch (err) {
    const msg = err?.message || String(err);
    showToast(/已存在/.test(msg) ? '该官方示例已经植入过了，可在下方直接启用或升级' : msg, /已存在/.test(msg) ? 'warn' : 'error', 3600);
  }
}

async function createStarterTemplatePlugin() {
  try {
    const meta = await installTemplatePlugin({});
    showToast(`已从模板创建插件「${meta.name || meta.id}」，可在插件插槽目录中继续开发`, 'success', 3800);
  } catch (err) {
    const msg = err?.message || String(err);
    showToast(/已存在/.test(msg) ? '模板插件已经创建过了，可在下方直接启用或查看' : msg, /已存在/.test(msg) ? 'warn' : 'error', 4200);
  }
}

function confirmRollbackPlugin(id) {
  const p = (state.plugins || []).find((x) => x.id === id);
  if (!p) return;
  openConfirm({
    title: '回滚插件',
    message: `确定把「${p.name || p.id}」回滚到最近一次历史备份吗？\n当前版本会先被移除，回滚完成后插件会自动重新启用。`,
    confirmLabel: '回滚插件',
    danger: true,
    onOk: async () => {
      try {
        const res = await rollbackPluginById(id);
        showToast(`已回滚「${p.name || p.id}」${res && res.version ? ` 到 v${res.version}` : ''}`, 'success', 3200);
      } catch (err) {
        showToast(err?.message || '回滚失败', 'error', 4200);
      }
    },
  });
  scheduleRender({ immediate: true });
}

function pluginComposerApi() {
  const session = getActiveSession();
  const onChat = state.view === 'chat' && !!session;
  return {
    getDraft: () => (onChat ? session.draft || '' : state.heroDraft || ''),
    setDraft: (text) => {
      const val = String(text == null ? '' : text);
      if (onChat) session.draft = val;
      else state.heroDraft = val;
    },
    toast: (msg, type = 'success') => showToast(msg, type === 'error' ? 'error' : type === 'warn' ? 'warn' : 'success', 3000),
  };
}

async function handlePluginSlotAction(trigger) {
  const host = trigger.closest('[data-plugin-slot]');
  if (!host) return;
  const kind = host.dataset.pluginSlot;
  const pluginId = host.dataset.pluginId;
  const slotId = host.dataset.slotId;
  const action = trigger.dataset.pluginAction || 'click';
  const fields = {};
  host.querySelectorAll('[data-plugin-field]').forEach((el) => {
    const key = el.dataset.pluginField;
    if (!key) return;
    if (el.type === 'checkbox') fields[key] = !!el.checked;
    else if (el.type === 'number') fields[key] = el.value === '' ? '' : Number(el.value);
    else if (el.tagName === 'SELECT' && el.multiple) fields[key] = Array.from(el.selectedOptions).map((o) => o.value);
    else fields[key] = el.value;
  });
  const resultId = host.dataset.resultId || '';
  const value = kind === 'renderer' && resultId ? getPluginToolValue(resultId) : undefined;
  try {
    await invokePluginSlotAction({
      kind,
      pluginId,
      slotId,
      action,
      fields,
      value,
      data: getPluginSlotData(pluginId, slotId),
      api: pluginComposerApi(),
    });
    if (kind === 'settings') {
      const d = state.drafts.settings;
      if (state.ui.modal?.type === 'settings' && d) state.ui.modal = { type: 'settings' };
    }
    scheduleRender({ immediate: true });
  } catch (err) {
    showToast(err?.message || '插件插槽操作失败', 'error', 3800);
    scheduleRender({ immediate: true });
  }
}

async function handlePluginInputAction(pluginId, slotId) {
  if (!pluginId || !slotId) return;
  try {
    await runPluginInputAction(pluginId, slotId, pluginComposerApi());
    scheduleRender({ immediate: true });
    setTimeout(() => focusComposer(), 20);
  } catch (err) {
    showToast(err?.message || '插件输入区动作失败', 'error', 3800);
    scheduleRender({ immediate: true });
  }
}

async function installExampleWithToast() {
  try {
    const meta = await installExamplePlugin();
    showToast(`已植入示例插件「${meta.name || meta.id}」`, 'success', 3000);
  } catch (err) {
    showToast(err?.message || '安装示例插件失败', 'error', 3600);
  }
}

async function reloadPluginWithToast(id) {
  try {
    const rec = await reloadPluginById(id);
    if (rec.status === 'error') showToast(`重载失败：${rec.error || '插件加载异常'}`, 'error', 4000);
    else showToast('插件已热重载', 'success', 2000);
  } catch (err) {
    showToast(err?.message || '重载插件失败', 'error', 3600);
  }
}

function openWorkspaceView(id) {
  const w = state.workspaces.find((x) => x.id === id);
  if (!w) return;
  if (guardGenerating()) return;
  state.ui.workspaceEditId = id;
  ensureWorkspaceDraft(id);
  if (!state.expandedWorkspaceIds.includes(id)) state.expandedWorkspaceIds.push(id);
  state.view = 'workspace';
  state.ui.sidebarOpen = false;
  scheduleRender({ immediate: true });
}

/* ---------------------------------- Toasts ---------------------------------- */

const TOOL_SHORT = {
  github_search_repos: 'GitHub 仓库搜索',
  github_get_repo: '读取 GitHub 仓库',
  github_search_issues: 'GitHub Issue 搜索',
  spawn_subagent: '派发子智能体',
  spawn_subagents: '并行派发子智能体',
};

/* --------------------------------- Settings --------------------------------- */

function makeSettingsDraft(s) {
  const entries = Array.isArray(s.modelCatalog) ? clone(s.modelCatalog) : [];
  return {
    ...clone(s),
    _models: entries.length ? entries.map((e) => e.id) : null,
    _modelEntries: entries.length ? entries : null,
    _modelsError: '',
    _fetchingModels: false,
    _providerOpen: false,
    _testing: false,
    _testMsg: '',
    _testedSig: '',
    _showKey: false,
    _showGithubToken: false,
  };
}

function settingsSig(d) {
  const base = String(d.baseUrl || '').trim().replace(/\/+$/, '');
  return `${d.provider}|${base}|${String(d.model || '').trim()}|${String(d.apiKey || '').trim()}`;
}

function extractDraftSettings(d) {
  const out = {};
  for (const k of SETTING_KEYS) out[k] = d[k];
  return out;
}

function draftToCandidate(d) {
  const raw = extractDraftSettings(d);
  if (d.provider === 'custom') raw.baseUrl = String(d.baseUrl || '').trim().replace(/\/+$/, '');
  const cand = sanitizeSettings(raw);
  if (!isLocal()) cand.rememberKeys = false;
  return cand;
}

function openSettings(tab = 'model') {
  state.ui.settingsTab = tab || 'model';
  if (state.ui.settingsTab === 'archive') state.ui.archiveQuery = '';
  state.drafts.settings = makeSettingsDraft(state.settings);
  state.ui.modal = { type: 'settings' };
  if (state.ui.modelMenu) state.ui.modelMenu.open = false;
  state.ui.permissionMenuOpen = false;
  if (state.ui.settingsTab === 'mcp' && isLocal()) void loadMcp({ silent: true });
  scheduleRender({ immediate: true });
  if (String(state.settings.apiKey || '').trim()) {
    const d = state.drafts.settings;
    setTimeout(() => {
      if (state.ui.modal?.type !== 'settings' || state.drafts.settings !== d) return;
      if (d._fetchingModels || (d._modelEntries || []).length) return;
      if (String(d.apiKey || '').trim()) settingsFetchModels();
    }, 0);
  }
}

function closeModal() {
  bgWheelDrag = null;
  const prev = state.ui.modal;
  const backToSettings = prev?.returnTo?.type === 'settings' && state.drafts.settings;
  state.ui.modal = null;
  state.ui.repoDetail = null;
  state.ui.subagentDetailId = null;
  state.drafts.rename = null;
  state.drafts.skill = null;
  state.drafts.quickTask = null;
  state.drafts.workspaceNew = emptyWorkspaceDraft();
  state.drafts.importText = '';
  state.drafts.exportText = null;
  if (backToSettings) {
    state.ui.settingsTab = prev.returnTo.tab || 'archive';
    state.ui.modal = { type: 'settings' };
    if (state.ui.settingsTab === 'mcp' && isLocal()) void loadMcp({ silent: true });
  } else {
    state.drafts.settings = null;
  }
  scheduleRender({ immediate: true });
}

function openConfirm({ title, message, confirmLabel = '确认', danger = true, onOk, returnTo = null }) {
  state.ui.modal = { type: 'confirm', title, message, confirmLabel, danger, action: onOk, returnTo };
  scheduleRender({ immediate: true });
}

function applyPermissionMode(mode, scope) {
  const next = normalizePermissionMode(mode, '');
  if (!next) return;
  const info = permissionInfo(next);
  const session = scope === 'session' ? getActiveSession() : null;
  if (session) {
    session.permissionMode = next;
    session.updatedAt = nowMs();
  } else {
    state.heroPermissionMode = next;
  }
  state.ui.permissionMenuOpen = true;
  scheduleRender({ immediate: true });
  runtime.platform?.saveNow?.();
  showToast(`已切换为「${info.label}」${info.badge ? `（${info.badge}）` : ''}`, 'success', 2400);
}

function requestPermissionMode(mode, scope) {
  const next = normalizePermissionMode(mode, '');
  if (!next) return;
  if (state.generating.active) {
    showToast('生成过程中不能切换权限模式', 'warn');
    return;
  }
  const session = scope === 'session' ? getActiveSession() : null;
  if (scope === 'session' && !session) return;
  const current = normalizePermissionMode(session ? getSessionPermissionMode(session) : getSessionPermissionMode(null));
  if (current === next) {
    // Already on this tier: keep the menu open so several tiers can be tried in a row.
    scheduleRender({ immediate: true });
    return;
  }
  const info = permissionInfo(next);
  const apply = () => applyPermissionMode(next, scope);
  if (info.confirmTitle) {
    // Keep the permission menu open behind the confirmation dialog; it is still there after
    // confirming or cancelling so the next click can switch again without reopening.
    openConfirm({
      title: info.confirmTitle,
      message: info.confirmMessage,
      confirmLabel: info.confirmLabel || '确认',
      danger: true,
      onOk: apply,
    });
  } else {
    apply();
  }
}

/* ----------------------------- Background studio --------------------------- */

function refreshAppearanceUI({ syncHex = true } = {}) {
  const d = state.drafts.settings;
  if (!d) return null;
  const theme = applyBackgroundTheme(d);
  const panel = document.getElementById('appearance-panel');
  if (!panel) return theme;
  const rawColor = normalizeBgColor(d.bgColor);
  const active = !!theme.active;
  const picked = rawColor || '#FFFFFF';
  const intensity = clampBgIntensity(d.bgIntensity);
  const dialogTint = clampBgDialogTint(d.bgDialogTint);
  const bubbleTint = clampBgBubbleTint(d.bgBubbleTint);
  const preset = findBgPreset(rawColor);
  const colorName = active ? (preset?.name || '自定义') : '素白';
  const point = bgWheelPoint(active ? rawColor : '');

  const wheel = document.getElementById('bg-wheel');
  if (wheel) wheel.setAttribute('aria-valuetext', active ? `${colorName} ${rawColor}` : '素白');
  const knob = document.getElementById('bg-wheel-knob');
  if (knob) {
    knob.style.left = `${point.left.toFixed(2)}%`;
    knob.style.top = `${point.top.toFixed(2)}%`;
    knob.style.background = picked;
  }
  const swatch = document.getElementById('bg-current-swatch');
  if (swatch) swatch.style.background = picked;
  const nameEl = document.getElementById('bg-color-name');
  if (nameEl) nameEl.textContent = colorName;
  const tipDot = document.getElementById('bg-tip-dot');
  if (tipDot) tipDot.style.background = picked;
  const hexInput = document.getElementById('bg-hex-input');
  if (hexInput && syncHex) hexInput.value = picked.slice(1).toUpperCase();

  const rangeRest = 'var(--border-soft)';
  const slider = document.getElementById('bg-intensity');
  if (slider) {
    const fillPct = Math.round(((intensity - 6) / 94) * 100);
    const rangeColor = active ? rawColor : '#2563EB';
    slider.value = String(intensity);
    slider.style.setProperty('--bg-range-color', rangeColor);
    slider.style.setProperty('--bg-range-track', `linear-gradient(90deg, ${rangeColor} 0%, ${rangeColor} ${fillPct}%, ${rangeRest} ${fillPct}%, ${rangeRest} 100%)`);
  }
  const valueEl = document.getElementById('bg-strength-value');
  if (valueEl) valueEl.textContent = `${intensity}%`;

  const dialogSlider = document.getElementById('bg-dialog-tint');
  if (dialogSlider) {
    dialogSlider.value = String(dialogTint);
    dialogSlider.style.setProperty('--bg-range-color', active ? rawColor : '#2563EB');
    dialogSlider.style.setProperty('--bg-range-track', `linear-gradient(90deg, ${active ? rawColor : '#2563EB'} 0%, ${active ? rawColor : '#2563EB'} ${dialogTint}%, ${rangeRest} ${dialogTint}%, ${rangeRest} 100%)`);
  }
  const dialogValueEl = document.getElementById('bg-dialog-value');
  if (dialogValueEl) dialogValueEl.textContent = dialogTint === 0 ? '纯白' : `${dialogTint}%`;
  const dialogSwatch = document.getElementById('bg-dialog-swatch');
  if (dialogSwatch) dialogSwatch.style.background = theme.composerBg;

  const bubbleSlider = document.getElementById('bg-bubble-tint');
  if (bubbleSlider) {
    bubbleSlider.value = String(bubbleTint);
    bubbleSlider.style.setProperty('--bg-range-color', active ? rawColor : '#2563EB');
    bubbleSlider.style.setProperty('--bg-range-track', `linear-gradient(90deg, ${active ? rawColor : '#2563EB'} 0%, ${active ? rawColor : '#2563EB'} ${bubbleTint}%, ${rangeRest} ${bubbleTint}%, ${rangeRest} 100%)`);
  }
  const bubbleValueEl = document.getElementById('bg-bubble-value');
  if (bubbleValueEl) bubbleValueEl.textContent = bubbleTint === 0 ? '纯白' : `${bubbleTint}%`;
  const bubbleSwatch = document.getElementById('bg-bubble-swatch');
  if (bubbleSwatch) bubbleSwatch.style.background = theme.bubbleBg;

  panel.querySelectorAll('.bg-preset').forEach((btn) => {
    const c = normalizeBgColor(btn.dataset.color);
    const isOn = rawColor ? (active && c === rawColor) : !c;
    btn.classList.toggle('active', isOn);
  });

  const preview = document.getElementById('bg-preview');
  if (preview) {
    preview.style.setProperty('--prev-canvas', theme.canvasBg);
    preview.style.setProperty('--prev-sidebar', theme.sidebarBg);
    preview.style.setProperty('--prev-glow-a', theme.glowA);
    preview.style.setProperty('--prev-glow-b', theme.glowB);
    preview.style.setProperty('--prev-composer', theme.composerBg);
    preview.style.setProperty('--prev-composer-border', theme.composerBorder);
    preview.style.setProperty('--prev-bubble', theme.bubbleBg);
    preview.style.setProperty('--prev-bubble-border', theme.bubbleBorder);
    preview.style.setProperty('--prev-bubble-text', theme.bubbleText);
  }
  return theme;
}

function applyBgHexInput() {
  const d = state.drafts.settings;
  const input = document.getElementById('bg-hex-input');
  if (!d || !input) return false;
  const raw = String(input.value || '').trim().replace(/^#/, '');
  if (!/^([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(raw)) {
    input.value = (normalizeBgColor(d.bgColor) || '#FFFFFF').slice(1).toUpperCase();
    refreshAppearanceUI();
    input.classList.remove('is-invalid');
    void input.offsetWidth;
    input.classList.add('is-invalid');
    setTimeout(() => {
      try {
        input.classList.remove('is-invalid');
      } catch {
        /* ignore */
      }
    }, 420);
    return false;
  }
  const next = normalizeBgColor(raw);
  d.bgColor = next;
  input.value = (next || '#FFFFFF').slice(1).toUpperCase();
  refreshAppearanceUI();
  return true;
}

function setBgFromWheelPoint(clientX, clientY) {
  const d = state.drafts.settings;
  const wheel = document.getElementById('bg-wheel');
  if (!d || !wheel) return;
  const rect = wheel.getBoundingClientRect();
  if (!rect || !rect.width || !rect.height) return;
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const dx = clientX - cx;
  const dy = clientY - cy;
  const sat = Math.min(1, Math.hypot(dx, dy) / (rect.width / 2));
  let hue = (Math.atan2(dx, -dy) * 180) / Math.PI;
  if (hue < 0) hue += 360;
  d.bgColor = sat < 0.05 ? '' : hsvToHex(hue, sat, 1);
  refreshAppearanceUI();
}

function onBgWheelDown(e) {
  const target = e.target;
  const wheel = target && typeof target.closest === 'function' ? target.closest('#bg-wheel') : null;
  if (!wheel || !state.drafts?.settings) return;
  if (typeof e.button === 'number' && e.button !== 0) return;
  e.preventDefault();
  bgWheelDrag = { wheel };
  try {
    wheel.focus({ preventScroll: true });
  } catch {
    /* ignore */
  }
  setBgFromWheelPoint(e.clientX, e.clientY);
}

function onBgWheelMove(e) {
  if (!bgWheelDrag) return;
  setBgFromWheelPoint(e.clientX, e.clientY);
}

function onBgWheelUp() {
  bgWheelDrag = null;
}

function nudgeBgWheel(e) {
  const d = state.drafts.settings;
  if (!d) return;
  const key = e.key;
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) return;
  e.preventDefault();
  const current = normalizeBgColor(d.bgColor);
  const currentTheme = computeBackgroundTheme({ bgColor: current, bgIntensity: d.bgIntensity });
  let hsv;
  if (!currentTheme.active) {
    if (key === 'ArrowDown') return;
    hsv = { h: current ? hexToHsv(current).h : 217, s: 0.68, v: 1 };
  } else {
    hsv = hexToHsv(current);
  }
  const step = e.shiftKey ? 10 : 3;
  if (key === 'ArrowLeft') hsv.h = (hsv.h - step + 360) % 360;
  else if (key === 'ArrowRight') hsv.h = (hsv.h + step) % 360;
  else if (key === 'ArrowUp') hsv.s = Math.min(1, hsv.s + 0.06);
  else if (key === 'ArrowDown') hsv.s = Math.max(0, hsv.s - 0.06);
  d.bgColor = hsv.s < 0.05 ? '' : hsvToHex(hsv.h, hsv.s, 1);
  refreshAppearanceUI();
}

function updateSettingsFormula() {
  const d = state.drafts.settings;
  if (!d) return;
  const out = document.getElementById('formula-tokens');
  if (out) out.textContent = fmtTokens(Math.round(Number(d.contextWindow) * Number(d.compressThreshold)));
  const tLabel = document.getElementById('temp-label');
  if (tLabel) tLabel.textContent = Number(d.temperature).toFixed(1);
  const cLabel = document.getElementById('threshold-label');
  if (cLabel) cLabel.textContent = `${Math.round(Number(d.compressThreshold) * 100)}%`;
}

function applySettingsField(target) {
  const d = state.drafts.settings;
  if (!d) return;
  const field = target.dataset.field;
  if (!field) return;
  let value = target.value;
  if (NUMBER_FIELDS.has(field)) {
    const n = Number(value);
    if (!Number.isFinite(n)) return;
    value = n;
  }
  if (field === 'bgIntensity') {
    d.bgIntensity = clampBgIntensity(value);
    refreshAppearanceUI({ syncHex: false });
    return;
  }
  if (field === 'bgDialogTint') {
    d.bgDialogTint = clampBgDialogTint(value);
    refreshAppearanceUI({ syncHex: false });
    return;
  }
  if (field === 'bgBubbleTint') {
    d.bgBubbleTint = clampBgBubbleTint(value);
    refreshAppearanceUI({ syncHex: false });
    return;
  }
  d[field] = value;
  if (['apiKey', 'baseUrl', 'model'].includes(field)) {
    d._testMsg = '';
    d._testedSig = '';
    d._modelsError = '';
    d.apiStatus = String(d.apiKey || '').trim() ? 'configured' : 'unconfigured';
    d.apiMessage = '';
  }
  if (['contextWindow', 'compressThreshold', 'temperature'].includes(field)) updateSettingsFormula();
}

function onSettingsProviderChange(value) {
  const d = state.drafts.settings;
  if (!d) return;
  if (!availableProviderIds().includes(value)) return;
  d.provider = value;
  const p = getProvider(value);
  d.baseUrl = value === 'custom' ? '' : p.baseUrl;
  d.model = value === 'custom' ? '' : p.models[0] || '';
  d.apiKey = '';
  d._models = null;
  d._modelEntries = null;
  d._modelsError = '';
  d._providerOpen = false;
  d.apiStatus = 'unconfigured';
  d.apiMessage = '';
  d._testMsg = '';
  d._testedSig = '';
  d._showKey = false;
  scheduleRender({ immediate: true });
}

async function settingsFetchModels() {
  const d = state.drafts.settings;
  if (!d || d._fetchingModels) return;
  const requestSig = settingsSig(d);
  d._fetchingModels = true;
  d._modelsError = '';
  scheduleRender({ immediate: true });
  try {
    const cand = draftToCandidate(d);
    if (d.provider === 'custom') cand.baseUrl = String(d.baseUrl || '').trim().replace(/\/+$/, '');
    const entries = await listModelEntries(cand);
    if (state.drafts.settings !== d || settingsSig(d) !== requestSig) return;
    const ids = entries.map((e) => e.id);
    if (ids.length) {
      d._modelEntries = entries;
      d._models = ids;
      d._modelsError = '';
      if (!String(d.model || '').trim()) d.model = ids[0];
      showToast(`已拉取 ${ids.length} 个模型`, 'success');
    } else {
      d._modelEntries = [];
      d._models = [];
      d._modelsError = '接口未返回模型列表，请手动填写模型名称';
      showToast('未获取到模型，请手动填写模型名称', 'warn');
    }
  } catch (err) {
    if (state.drafts.settings !== d || settingsSig(d) !== requestSig) return;
    d._modelsError = err?.message || '拉取模型失败';
    showToast(`拉取模型失败：${d._modelsError.slice(0, 70)}`, 'error', 4200);
  }
  if (state.drafts.settings !== d) return;
  d._fetchingModels = false;
  scheduleRender({ immediate: true });
}

async function settingsTest() {
  const d = state.drafts.settings;
  if (!d || d._testing) return;
  const requestSig = settingsSig(d);
  d._testing = true;
  d._testMsg = '正在连接并验证模型列表…';
  d.apiStatus = 'configured';
  scheduleRender({ immediate: true });
  try {
    const cand = draftToCandidate(d);
    if (d.provider === 'custom') cand.baseUrl = String(d.baseUrl || '').trim().replace(/\/+$/, '');
    const invalid = validateProviderSettings(cand);
    if (invalid) throw normalizeApiError(new Error(invalid));
    const res = await testConnection(cand);
    if (state.drafts.settings !== d || settingsSig(d) !== requestSig) return;
    d._testing = false;
    d.apiStatus = 'verified';
    d.apiLatency = res.latency;
    d.lastTestAt = nowMs();
    d.apiMessage = `连接成功 · 延迟 ${res.latency} ms${res.models?.length ? ` · ${res.models.length} 个模型` : ''}`;
    d._testMsg = d.apiMessage;
    if (Array.isArray(res.modelEntries) && res.modelEntries.length) {
      d._modelEntries = res.modelEntries;
      d._models = res.modelEntries.map((e) => e.id);
      if (!String(d.model || '').trim()) d.model = d._models[0];
    } else if (res.models?.length) {
      d._modelEntries = res.models.map((id) => ({ id }));
      d._models = res.models.slice();
      if (!String(d.model || '').trim()) d.model = d._models[0];
    }
    d._testedSig = settingsSig(d);
    showToast('连接测试成功', 'success');
  } catch (err) {
    if (state.drafts.settings !== d || settingsSig(d) !== requestSig) return;
    d._testing = false;
    d.apiStatus = 'error';
    d.apiLatency = null;
    d.apiMessage = err?.message || '连接测试失败';
    d._testMsg = d.apiMessage;
    d._testedSig = '';
    showToast(`连接测试失败：${d.apiMessage.slice(0, 70)}`, 'error', 4600);
  }
  if (state.drafts.settings !== d) return;
  scheduleRender({ immediate: true });
}

function catalogNeedsRefresh() {
  const s = state.settings;
  if (!providerReady(s)) return false;
  const key = settingsCatalogKey(s);
  if (s.modelCatalogKey !== key) return true;
  if (!Array.isArray(s.modelCatalog) || !s.modelCatalog.length) return true;
  return nowMs() - (Number(s.modelCatalogAt) || 0) > MODEL_CATALOG_TTL_MS;
}

async function refreshModelCatalog({ manual = false } = {}) {
  const settings = state.settings;
  if (!providerReady(settings)) {
    if (manual) showToast('请先在设置中填写 API Key', 'warn');
    return null;
  }
  if (modelRefreshPromise) return modelRefreshPromise;
  const keyAtStart = settingsCatalogKey(settings);
  state.ui.modelCatalogLoading = true;
  state.ui.modelCatalogError = '';
  scheduleRender({ immediate: true });
  modelRefreshPromise = (async () => {
    try {
      const entries = await listModelEntries(settings);
      if (settingsCatalogKey(state.settings) !== keyAtStart) return null;
      state.settings.modelCatalog = entries;
      state.settings.modelCatalogAt = nowMs();
      state.settings.modelCatalogKey = keyAtStart;
      if (!String(state.settings.model || '').trim() && entries.length) state.settings.model = entries[0].id;
      state.ui.modelCatalogError = '';
      if (manual) showToast(entries.length ? `已同步 ${entries.length} 个可用模型` : '接口未返回模型列表', entries.length ? 'success' : 'warn');
      return entries;
    } catch (err) {
      if (settingsCatalogKey(state.settings) === keyAtStart) {
        state.ui.modelCatalogError = err?.message || '获取模型列表失败';
        if (manual) showToast(`刷新模型失败：${state.ui.modelCatalogError.slice(0, 64)}`, 'error', 4200);
      }
      return null;
    } finally {
      state.ui.modelCatalogLoading = false;
      modelRefreshPromise = null;
      scheduleRender({ immediate: true });
    }
  })();
  return modelRefreshPromise;
}

function saveSettings() {
  const d = state.drafts.settings;
  if (!d) return;
  if (d.provider === 'custom') {
    const base = String(d.baseUrl || '').trim().replace(/\/+$/, '');
    if (!/^https:\/\//i.test(base)) {
      showToast('自定义接口地址必须以 https:// 开头', 'error');
      return;
    }
  }
  const cand = draftToCandidate(d);
  const sigNow = settingsSig(d);
  if (!cand.apiKey) {
    cand.apiStatus = 'unconfigured';
    cand.apiMessage = '';
    cand.apiLatency = null;
    cand.lastTestAt = null;
  } else if (d._testedSig && d._testedSig === sigNow && d.apiStatus === 'verified') {
    cand.apiStatus = 'verified';
    cand.apiMessage = d.apiMessage || '';
    cand.apiLatency = d.apiLatency || null;
    cand.lastTestAt = d.lastTestAt || null;
  } else {
    cand.apiStatus = 'configured';
    cand.apiMessage = '';
    cand.apiLatency = null;
    cand.lastTestAt = null;
  }
  const nextKey = settingsCatalogKey(cand);
  const prevKey = settingsCatalogKey(state.settings);
  if (Array.isArray(d._modelEntries)) {
    cand.modelCatalog = clone(d._modelEntries);
    cand.modelCatalogAt = nowMs();
    cand.modelCatalogKey = nextKey;
  } else if (prevKey === nextKey && Array.isArray(state.settings.modelCatalog)) {
    cand.modelCatalog = clone(state.settings.modelCatalog);
    cand.modelCatalogAt = Number(state.settings.modelCatalogAt) || 0;
    cand.modelCatalogKey = state.settings.modelCatalogKey || nextKey;
  } else {
    cand.modelCatalog = [];
    cand.modelCatalogAt = 0;
    cand.modelCatalogKey = '';
  }
  cand.reasoningEffort = d.reasoningEffort || cand.reasoningEffort || 'auto';
  if (isLocal()) cand.rememberKeys = d.rememberKeys === true;
  state.settings = cand;
  state.ui.modal = null;
  state.drafts.settings = null;
  if (state.ui.modelMenu) state.ui.modelMenu.open = false;
  scheduleRender({ immediate: true });
  runtime.platform?.saveNow?.();
  showToast('设置已保存', 'success');
  if (cand.apiKey && catalogNeedsRefresh()) void refreshModelCatalog();
}

function clearLocalSecrets() {
  state.settings.apiKey = '';
  state.settings.githubToken = '';
  state.settings.apiStatus = 'unconfigured';
  state.settings.apiMessage = '';
  state.settings.apiLatency = null;
  state.settings.lastTestAt = null;
  const d = state.drafts.settings;
  if (d) {
    d.apiKey = '';
    d.githubToken = '';
    d.apiStatus = 'unconfigured';
    d.apiMessage = '';
    d.apiLatency = null;
    d.lastTestAt = null;
    d._testMsg = '';
    d._testedSig = '';
  }
  try {
    runtime.platform?.clearSecrets?.();
    runtime.platform?.saveNow?.();
  } catch {
    /* ignore */
  }
  scheduleRender({ immediate: true });
  showToast('已清除本机保存的密钥', 'success');
}

/* ----------------------------------- Data ----------------------------------- */

function normalizedSessionsForBackup() {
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
          toolEvents: (m.toolEvents || []).map((t) => ({
            ...t,
            status: t.status === 'running' ? 'error' : t.status,
            error: t.status === 'running' ? (t.error || '备份时该工具调用尚未完成') : t.error,
          })),
        };
      }),
    };
  }
  return out;
}

export function buildBackupData() {
  const settings = { ...state.settings };
  delete settings.apiKey;
  delete settings.githubToken;
  settings.apiStatus = 'unconfigured';
  settings.apiMessage = '';
  settings.apiLatency = null;
  settings.lastTestAt = null;
  settings.rememberKeys = false;
  return {
    app: APP_NAME,
    version: APP_VERSION,
    exportedAt: new Date().toISOString(),
    workspaces: clone(state.workspaces),
    sessions: clone(normalizedSessionsForBackup()),
    skills: clone(state.skills),
    quickTasks: clone(state.quickTasks),
    subagents: clone(state.subagents.filter((r) => r.status !== 'running' && r.status !== 'queued').slice(-60)),
    pluginPrefs: clone(state.pluginPrefs && typeof state.pluginPrefs === 'object' ? state.pluginPrefs : {}),
    settings,
    usageTotals: { ...state.usageTotals },
  };
}

function dateStamp() {
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function openExportFallback(filename, content) {
  state.ui.modal = { type: 'export-text' };
  state.drafts.exportText = { filename, content };
  state.drafts.settings = null;
  scheduleRender({ immediate: true });
}

async function exportBackup() {
  const data = buildBackupData();
  const content = JSON.stringify(data, null, 2);
  const filename = `boundlss-backup-${dateStamp()}.json`;
  let ok = false;
  let error = '';
  try {
    const res = await runtime.platform?.downloadText?.(filename, 'application/json', content);
    ok = res && !res.isError;
    if (!ok) error = res?.error || '宿主未确认下载成功';
  } catch (err) {
    error = err?.message || '下载失败';
  }
  if (ok) {
    showToast('已导出 JSON 备份（不含 API Key 与 Token）', 'success', 3600);
    return;
  }
  openExportFallback(filename, content);
  if (error) console.warn('[boundlss] 直接下载不可用，已打开可复制文本弹窗：', error);
}

function applyBackupImport(content) {
  if (guardGenerating()) return false;
  let data;
  try {
    data = JSON.parse(String(content || ''));
  } catch {
    showToast('导入失败：不是有效的 JSON 内容', 'error', 4200);
    return false;
  }
  try {
    const next = replaceStateFromBackup(data);
    state.workspaces = next.workspaces;
    state.sessions = next.sessions;
    state.skills = next.skills;
    state.quickTasks = next.quickTasks;
    state.subagents = next.subagents;
    state.pluginPrefs = next.pluginPrefs || {};
    state.settings = next.settings;
    if (isLocal()) state.settings.rememberKeys = true;
    state.usageTotals = next.usageTotals;
    state.activeWorkspaceId = next.activeWorkspaceId;
    state.activeSessionId = null;
    state.expandedWorkspaceIds = next.expandedWorkspaceIds;
    state.view = 'home';
    state.github = next.github;
    state.ui.modal = null;
    state.ui.workspaceEditId = null;
    state.ui.repoDetail = null;
    state.ui.subagentDetailId = null;
    state.ui.sidebarOpen = false;
    state.ui.inspectorOpen = false;
    state.ui.inspectorTab = 'overview';
    state.drafts.settings = null;
    state.drafts.workspace = null;
    state.drafts.skill = null;
    state.drafts.quickTask = null;
    state.drafts.importText = '';
    state.drafts.exportText = null;
    state.drafts.rename = null;
    state.heroDraft = '';
    state.generating = { active: false, sessionId: null, messageId: null, abort: null, phase: '' };
    clearMarkdownCache();
    scheduleRender({ immediate: true });
    if (isLocal()) void syncPlugins().catch(() => {});
    try {
      runtime.platform?.saveNow?.();
    } catch {
      /* ignore */
    }
    showToast('备份导入成功；API Key 与 GitHub Token 需要重新填写', 'success', 4400);
    return true;
  } catch (err) {
    showToast(`导入失败：${err?.message || '格式不正确'}`, 'error', 4400);
    return false;
  }
}

function resetAllData() {
  const fresh = createInitialState();
  Object.assign(state, fresh);
  if (isLocal()) state.settings.rememberKeys = true;
  try {
    runtime.platform?.resetStorage?.();
  } catch {
    /* ignore */
  }
  clearMarkdownCache();
  state.ui.modal = null;
  scheduleRender({ immediate: true });
  try {
    runtime.platform?.saveNow?.();
  } catch {
    /* ignore */
  }
  showToast('已清空全部数据', 'success');
}

/* ------------------------------- External links ------------------------------ */

async function handleOpenLink(url) {
  const u = String(url || '').trim();
  if (!/^https?:\/\//i.test(u)) {
    showToast('仅支持打开 https 链接', 'warn');
    return;
  }
  let failed = false;
  try {
    const res = await runtime.platform?.openExternal?.(u);
    failed = !res || !!res.isError;
  } catch {
    failed = true;
  }
  if (failed) {
    state.ui.modal = { type: 'link', url: u };
    state.drafts.settings = null;
    scheduleRender({ immediate: true });
  }
}

/* ---------------------------------- Files ----------------------------------- */

function readFileText(file) {
  if (file && typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    try {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('读取失败'));
      reader.readAsText(file);
    } catch (err) {
      reject(err);
    }
  });
}

function isTextFile(file) {
  const type = String(file.type || '');
  if (type.startsWith('text/')) return true;
  if (['application/json', 'application/xml', 'application/javascript', 'application/x-yaml'].includes(type)) return true;
  const name = String(file.name || '').toLowerCase();
  const base = name.split('/').pop();
  if (base === 'dockerfile' || base === 'makefile') return true;
  const ext = base.includes('.') ? base.split('.').pop() : '';
  return TEXT_EXT.has(ext);
}

function resolveWorkspaceForFiles() {
  if (state.view === 'workspace') {
    const id = state.ui.workspaceEditId || state.activeWorkspaceId;
    return state.workspaces.find((w) => w.id === id) || getActiveWorkspace();
  }
  const session = getActiveSession();
  if (session) return getWorkspaceForSession(session);
  return getActiveWorkspace();
}

async function addFilesToWorkspace(fileList, workspaceId) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  const ws = state.workspaces.find((w) => w.id === workspaceId) || getActiveWorkspace();
  if (!ws) return;
  if (!Array.isArray(ws.files)) ws.files = [];
  let added = 0;
  let replaced = 0;
  let updated = 0;
  const errors = [];
  for (const file of files) {
    if (!isTextFile(file)) {
      errors.push(`${file.name}（不支持的文件类型）`);
      continue;
    }
    if (Number(file.size) > 200 * 1024) {
      errors.push(`${file.name}（超过 200KB）`);
      continue;
    }
    let content = '';
    try {
      content = await readFileText(file);
    } catch {
      errors.push(`${file.name}（读取失败）`);
      continue;
    }
    const existing = ws.files.find((f) => f.name === file.name);
    if (!existing && ws.files.length >= 40) {
      errors.push('工作区资料已达 40 个上限');
      break;
    }
    const entry = {
      id: existing?.id || uid('file'),
      name: String(file.name || '未命名文件').slice(0, 120),
      size: Number(file.size) || content.length,
      chars: content.length,
      content: content.slice(0, 200000),
      addedAt: nowMs(),
    };
    if (existing) {
      Object.assign(existing, entry);
      replaced++;
    } else {
      ws.files.push(entry);
      added++;
    }
    updated++;
  }
  if (updated) ws.updatedAt = nowMs();
  scheduleRender({ immediate: true });
  if (added || replaced) {
    showToast(`已添加 ${added + replaced} 个资料到「${ws.name}」${replaced ? `（更新 ${replaced} 个）` : ''}`, 'success', 3400);
  }
  if (errors.length) {
    showToast(`部分文件未添加：${errors.slice(0, 3).join('；')}${errors.length > 3 ? ' 等' : ''}`, 'warn', 4800);
  }
}

function triggerFilePicker(workspaceId) {
  pendingUploadTarget = workspaceId || resolveWorkspaceForFiles()?.id || state.activeWorkspaceId;
  const input = document.getElementById('file-input');
  if (input) {
    input.value = '';
    input.click();
  }
}

/* ---------------------------------- GitHub ---------------------------------- */

async function runGithubSearch(page = 1) {
  if (state.github.loading) return;
  const query = String(state.github.query || '').trim();
  if (!query) {
    showToast('请输入要搜索的 GitHub 关键词', 'warn');
    return;
  }
  state.github.loading = true;
  state.github.error = '';
  state.github.errorKind = '';
  state.github.page = Math.max(1, Number(page) || 1);
  scheduleRender({ immediate: true });
  try {
    const res = await searchRepos({ query, sort: state.github.sort, limit: 8, page: state.github.page });
    state.github.results = res.items;
    state.github.total = res.total;
    state.github.incomplete = res.incomplete;
  } catch (err) {
    state.github.error = githubErrorMessage(err);
    state.github.errorKind = err?.kind || 'api';
    state.github.results = null;
    state.github.total = 0;
  }
  state.github.loading = false;
  scheduleRender({ immediate: true });
}

function findRepoData(fullName) {
  const target = String(fullName || '').toLowerCase();
  if (state.ui.repoDetail?.repo && String(state.ui.repoDetail.repo.full_name || '').toLowerCase() === target) {
    return { repo: state.ui.repoDetail.repo, readme: state.ui.repoDetail.readme || '' };
  }
  if (Array.isArray(state.github.results)) {
    const r = state.github.results.find((x) => String(x.full_name || '').toLowerCase() === target);
    if (r) return { repo: r, readme: '' };
  }
  for (const s of Object.values(state.sessions)) {
    for (const m of s.messages || []) {
      if (m.type !== 'assistant') continue;
      for (const ev of m.toolEvents || []) {
        const r = ev.result;
        if (!r) continue;
        if (r.kind === 'repos' && Array.isArray(r.items)) {
          const hit = r.items.find((x) => String(x.full_name || '').toLowerCase() === target);
          if (hit) return { repo: hit, readme: '' };
        }
        if (r.kind === 'repo' && r.repo && String(r.repo.full_name || '').toLowerCase() === target) {
          return { repo: r.repo, readme: r.readme || '' };
        }
      }
    }
  }
  return null;
}

async function openRepoDetail(fullName) {
  const name = String(fullName || '').trim();
  if (!name) return;
  state.ui.repoDetail = { fullName: name, loading: true, repo: null, readme: '', error: '' };
  state.ui.modal = { type: 'repo' };
  state.drafts.settings = null;
  scheduleRender({ immediate: true });
  try {
    const repo = await getRepo(name);
    const readme = await getReadme(name, { maxChars: 5000 });
    if (state.ui.repoDetail && state.ui.repoDetail.fullName === name) {
      Object.assign(state.ui.repoDetail, { loading: false, repo, readme: readme || '', error: '' });
    }
  } catch (err) {
    if (state.ui.repoDetail && state.ui.repoDetail.fullName === name) {
      state.ui.repoDetail.loading = false;
      state.ui.repoDetail.error = githubErrorMessage(err);
    }
  }
  scheduleRender({ immediate: true });
}

/* --------------------------------- Pinning ---------------------------------- */

function pinToConversation({ title, content, url = '' }, { openChat = false } = {}) {
  let session = getActiveSession();
  if (!session) {
    session = createSession({
      workspaceId: state.activeWorkspaceId,
      title: makeTitle(`引用 · ${title}`),
      mode: state.heroMode,
      tools: { github: state.settings.enableGitHub, subagents: state.settings.enableSubagents },
      activate: true,
    });
  }
  session.pinnedContext = Array.isArray(session.pinnedContext) ? session.pinnedContext : [];
  const dup = session.pinnedContext.find(
    (p) => (url && p.url === url) || (p.title === title && String(p.content || '').slice(0, 160) === String(content || '').slice(0, 160)),
  );
  if (dup) {
    showToast('该资料已在当前对话引用中', 'info');
    if (openChat) {
      setActiveSession(session.id);
      state.view = 'chat';
      state.ui.inspectorOpen = true;
      scheduleRender({ immediate: true });
    }
    return;
  }
  session.pinnedContext.push({
    id: uid('pin'),
    title: String(title).slice(0, 160),
    content: String(content).slice(0, 6000),
    url: String(url || '').slice(0, 500),
    createdAt: nowMs(),
  });
  session.updatedAt = nowMs();
  if (openChat) {
    setActiveSession(session.id);
    state.view = 'chat';
    state.ui.inspectorOpen = true;
    state.ui.inspectorTab = 'artifacts';
    state.ui.sidebarOpen = false;
    resetSlash();
  }
  scheduleRender({ immediate: true, forceScroll: openChat });
  showToast('已引用到当前对话，将作为上下文随请求发送', 'success', 3200);
}

async function pinRepo(fullName) {
  const name = String(fullName || '').trim();
  if (!name) return;
  let cache = findRepoData(name);
  let repo = cache?.repo || null;
  let readme = cache?.readme || '';
  if (!repo || !readme) {
    try {
      if (!repo) repo = await getRepo(name);
      if (!readme) readme = await getReadme(name, { maxChars: 1600 });
    } catch (err) {
      showToast(`引用失败：${githubErrorMessage(err)}`, 'error', 4400);
      return;
    }
  }
  const lines = [
    `仓库：${repo.full_name}`,
    `链接：${repo.htmlUrl}`,
    `指标：★${repo.stars} · Fork ${repo.forks} · ${repo.language || '未知语言'}${repo.license ? ` · ${repo.license}` : ''}${repo.archived ? ' · 已归档' : ''}`,
    repo.description ? `简介：${repo.description}` : '',
    readme ? `README 摘要：\n${String(readme).slice(0, 1400)}` : '',
  ].filter(Boolean);
  if (state.ui.modal?.type === 'repo') {
    state.ui.modal = null;
    state.ui.repoDetail = null;
  }
  pinToConversation({ title: `GitHub 仓库 · ${repo.full_name}`, content: lines.join('\n'), url: repo.htmlUrl }, { openChat: true });
}

function quoteSubagent(id) {
  const run = state.subagents.find((r) => r.id === id);
  if (!run) return;
  if (run.status !== 'done') {
    showToast('只有已完成的子智能体结果可以引用', 'warn');
    return;
  }
  if (state.ui.modal?.type === 'subagent') state.ui.modal = null;
  const content = `子智能体「${run.role}」的调研结果：\n任务：${run.task}\n\n${run.result || ''}`;
  pinToConversation({ title: `子智能体结果 · ${run.role}`, content }, { openChat: true });
}

/* --------------------------------- Compress --------------------------------- */

async function manualCompress() {
  const session = getActiveSession();
  if (!session) return;
  if (state.generating.active) {
    showToast('正在生成中，请先停止当前回复', 'warn');
    return;
  }
  if (busyCompress) return;
  const st = sessionContextState(session);
  if (!st.compressibleCount) {
    showToast('活跃消息较少，暂无需压缩', 'info');
    return;
  }
  busyCompress = true;
  state.generating.phase = '正在压缩上下文…';
  scheduleRender({ immediate: true });
  try {
    const res = await compressContext({ session, settings: state.settings, auto: false, protectedIds: [] });
    if (res.ok) {
      showToast(
        `上下文已压缩：${fmtTokens(res.beforeTokens)} → ${fmtTokens(res.afterTokens)} tokens${res.mode === 'local' ? '（本地兜底摘要）' : '（模型摘要）'}`,
        'success',
        4200,
      );
    } else {
      showToast(res.reason || '当前无需压缩', 'info');
    }
  } catch (err) {
    showToast(`压缩失败：${String(err?.message || '未知错误').slice(0, 80)}`, 'error', 4400);
  }
  busyCompress = false;
  scheduleRender({ immediate: true });
}

/* -------------------------------- Main turn --------------------------------- */

function quoteForMessage(msg) {
  if (!msg) return null;
  const text = msg.type === 'user'
    ? String(msg.content || '').trim()
    : msg.type === 'assistant'
      ? String(msg.content || msg.reasoning || '').trim()
      : '';
  if (!text) return null;
  return normalizeMessageQuote({
    id: msg.id,
    role: msg.type === 'user' ? 'user' : 'assistant',
    author: msg.type === 'user' ? '你' : APP_NAME,
    text,
    createdAt: msg.createdAt,
  });
}

async function runTurn(session, text, options = {}) {
  const controller = new AbortController();
  state.generating = { active: true, sessionId: session.id, messageId: null, abort: controller, phase: '正在连接模型…' };
  const phaseTimer = setInterval(() => {
    if (!state.generating.active || state.generating.sessionId !== session.id) return;
    const msg = (session.messages || []).find((m) => m.id === state.generating.messageId);
    if (!msg) return;
    const running = (msg.toolEvents || []).find((t) => t.status === 'running');
    if (running) state.generating.phase = `正在执行 ${TOOL_SHORT[running.name] || '工具'}…`;
    else if (msg.content) state.generating.phase = '正在生成回复…';
    else if (msg.reasoning) state.generating.phase = '正在深度思考…';
    else state.generating.phase = '正在连接模型…';
  }, 500);
  scheduleRender({ immediate: true, forceScroll: true });
  let result;
  try {
    result = await runMainTurn({ session, userText: text, signal: controller.signal, quote: options.quote || null, onUpdate: () => scheduleRender() });
  } catch (err) {
    result = { status: 'error', error: err?.message || '未知错误' };
  }
  clearInterval(phaseTimer);
  if (state.generating.abort === controller) {
    state.generating = { active: false, sessionId: null, messageId: null, abort: null, phase: '' };
  }
  if (result.status === 'error') {
    showToast(`生成失败：${String(result.error || '').slice(0, 90)}`, 'error', 4800);
  } else if (result.status === 'stopped') {
    showToast('已停止生成', 'info', 2200);
  }
  scheduleRender({ immediate: true, forceScroll: true });
  try {
    runtime.platform?.saveNow?.();
  } catch {
    /* ignore */
  }
}

async function sendFromHero() {
  if (state.generating.active) {
    showToast('正在生成中，请先停止当前回复', 'warn');
    return;
  }
  const text = String(state.heroDraft || '').trim();
  if (!text) return;
  if (!providerReady()) {
    showToast('尚未配置模型：请先填写 API Key 与模型名称', 'warn', 3600);
    openSettings('model');
    return;
  }
  const settings = state.settings;
  const ws = getActiveWorkspace();
  const session = createSession({
    workspaceId: ws.id,
    title: makeTitle(text),
    mode: state.heroMode,
    tools: { github: state.heroTools.github && settings.enableGitHub, subagents: state.heroTools.subagents && settings.enableSubagents },
    activate: true,
  });
  session.titleEdited = false;
  state.heroDraft = '';
  session.draft = '';
  resetSlash();
  state.ui.sidebarOpen = false;
  state.ui.heroWsOpen = false;
  state.ui.modeMenuOpen = false;
  await runTurn(session, text);
}

async function sendFromChat() {
  if (state.generating.active) {
    showToast('正在生成中，请先停止当前回复', 'warn');
    return;
  }
  const session = getActiveSession();
  if (!session) return;
  if (session.archived) {
    showToast('该对话已归档，恢复后才能继续对话', 'warn', 3000);
    return;
  }
  const text = String(session.draft || '').trim();
  if (!text) return;
  if (!providerReady()) {
    showToast('尚未配置模型：请先填写 API Key 与模型名称', 'warn', 3600);
    openSettings('model');
    return;
  }
  const pendingQuote = session.quote && String(session.quote.text || '').trim() ? normalizeMessageQuote(session.quote) : null;
  session.draft = '';
  session.quote = null;
  state.ui.modeMenuOpen = false;
  resetSlash();
  await runTurn(session, text, { quote: pendingQuote });
}

function stopGeneration() {
  if (state.generating.abort) {
    state.generating.phase = '正在停止…';
    try {
      state.generating.abort.abort();
    } catch {
      /* ignore */
    }
    scheduleRender({ immediate: true });
  }
}

async function regenerateLast() {
  if (state.generating.active) return;
  const session = getActiveSession();
  if (!session) return;
  if (session.archived) {
    showToast('该对话已归档，恢复后才能重新生成', 'warn', 3000);
    return;
  }
  if (!providerReady()) {
    openSettings('model');
    return;
  }
  let ai = -1;
  for (let i = session.messages.length - 1; i >= 0; i--) {
    if (session.messages[i].type === 'assistant') {
      ai = i;
      break;
    }
  }
  if (ai < 0) return;
  const last = session.messages[ai];
  if (last.error) {
    showToast('该回复请求失败，请使用「把问题放回输入框」', 'info');
    return;
  }
  let ui = -1;
  for (let i = ai - 1; i >= 0; i--) {
    if (session.messages[i].type === 'user') {
      ui = i;
      break;
    }
  }
  if (ui < 0) return;
  const userMsg = session.messages[ui];
  const userText = userMsg.content || '';
  const quote = userMsg.quote || null;
  session.messages = session.messages.filter((_, idx) => idx !== ai && idx !== ui);
  session.updatedAt = nowMs();
  await runTurn(session, userText, { quote });
}

function retryLast() {
  if (state.generating.active) return;
  const session = getActiveSession();
  if (!session) return;
  if (session.archived) {
    showToast('该对话已归档，恢复后才能继续对话', 'warn', 3000);
    return;
  }
  let ai = -1;
  for (let i = session.messages.length - 1; i >= 0; i--) {
    if (session.messages[i].type === 'assistant') {
      ai = i;
      break;
    }
  }
  if (ai < 0) return;
  let ui = -1;
  for (let i = ai - 1; i >= 0; i--) {
    if (session.messages[i].type === 'user') {
      ui = i;
      break;
    }
  }
  if (ui < 0) return;
  const userMsg = session.messages[ui];
  const userText = userMsg.content || '';
  session.messages = session.messages.filter((_, idx) => idx !== ai && idx !== ui);
  session.draft = userText;
  session.quote = userMsg.quote || null;
  session.updatedAt = nowMs();
  scheduleRender({ immediate: true });
  focusComposer();
  showToast('已把问题放回输入框，可修改后重新发送', 'info');
}

/* -------------------------------- Composer UI -------------------------------- */

function autoGrow(el) {
  if (!el || !el.style) return;
  try {
    el.style.height = 'auto';
    const h = Math.min(220, Math.max(44, Number(el.scrollHeight) || 0));
    el.style.height = `${h}px`;
  } catch {
    /* ignore */
  }
}

function currentComposerDraft(el) {
  if (el.dataset.input === 'hero') return state.heroDraft || '';
  const session = getActiveSession();
  return session ? session.draft || '' : '';
}

function refreshSlashMenu(el) {
  const composer = el.closest ? el.closest('.composer') : null;
  if (!composer) return null;
  const draft = currentComposerDraft(el);
  const slash = computeSlash(draft, state.skills, state.ui.slash.index, state.ui.slash.dismissed);
  const existing = composer.querySelector('#slash-menu');
  if (!slash.open) {
    if (existing) existing.remove();
    return slash;
  }
  const holder = document.createElement('div');
  holder.innerHTML = renderSlashMenu(slash);
  const fresh = holder.firstElementChild;
  if (existing) existing.replaceWith(fresh);
  else if (el.insertAdjacentElement) el.insertAdjacentElement('afterend', fresh);
  return slash;
}

function updateComposerSendButton(kind) {
  const action = kind === 'hero' ? 'hero-send' : 'chat-send';
  const btn = appRoot ? appRoot.querySelector(`[data-action="${action}"]`) : null;
  if (!btn) return;
  const draft = kind === 'hero' ? state.heroDraft : getActiveSession()?.draft || '';
  btn.disabled = !String(draft || '').trim() || state.generating.active;
}

function applySlashCommand(cmd) {
  const session = getActiveSession();
  const onChat = state.view === 'chat' && session;
  const text = `/${cmd} `;
  if (onChat) session.draft = text;
  else state.heroDraft = text;
  resetSlash();
  scheduleRender({ immediate: true });
  focusComposer();
}

async function handlePluginSlash(cmd) {
  const name = String(cmd || '').replace(/^\//, '').trim();
  if (!name) return;
  const api = pluginComposerApi();
  const current = api.getDraft();
  if (current.trim().startsWith(`/${name}`)) api.setDraft('');
  resetSlash();
  try {
    await runPluginCommand(name, '', api);
    scheduleRender({ immediate: true });
    focusComposer();
  } catch (err) {
    showToast(err?.message || `插件命令 /${name} 执行失败`, 'error', 3800);
    scheduleRender({ immediate: true });
  }
}

function moveSlashIndex(delta) {
  const session = getActiveSession();
  const draft = state.view === 'chat' && session ? session.draft || '' : state.heroDraft || '';
  const slash = computeSlash(draft, state.skills, state.ui.slash.index, state.ui.slash.dismissed);
  if (!slash.open) return;
  const len = slash.items.length;
  state.ui.slash.index = (slash.index + delta + len) % len;
  state.ui.slash.dismissed = false;
  const el = document.getElementById('composer-input');
  if (el) refreshSlashMenu(el);
}

function saveRename() {
  const session = getActiveSession();
  if (!session) {
    closeModal();
    return;
  }
  const title = String(state.drafts.rename || '').trim();
  if (!title) {
    showToast('会话标题不能为空', 'warn');
    return;
  }
  session.title = title.slice(0, 60);
  session.titleEdited = true;
  session.updatedAt = nowMs();
  state.ui.modal = null;
  state.drafts.rename = null;
  scheduleRender({ immediate: true });
  showToast('会话已重命名', 'success');
}

/* --------------------------------- Actions ---------------------------------- */

async function handleClick(e) {
  const target = e.target;
  if (!target || !target.closest) return;
  if (state.ui.heroWsOpen && !target.closest('.ws-picker')) {
    state.ui.heroWsOpen = false;
    scheduleRender();
  }
  if (state.ui.modeMenuOpen && !target.closest('.mode-picker')) {
    state.ui.modeMenuOpen = false;
    scheduleRender();
  }
  if (state.ui.permissionMenuOpen && !target.closest('.perm-picker') && state.ui.modal?.type !== 'confirm') {
    state.ui.permissionMenuOpen = false;
    scheduleRender();
  }
  if (state.ui.modelMenu?.open && !target.closest('.model-picker')) {
    state.ui.modelMenu.open = false;
    scheduleRender();
  }
  if (state.drafts?.settings?._providerOpen && !target.closest('.provider-picker')) {
    state.drafts.settings._providerOpen = false;
    scheduleRender();
  }
  if (target.classList && target.classList.contains('modal-overlay')) {
    if (state.ui.modal && state.ui.modal.type !== 'confirm' && state.ui.modal.type !== 'mode-select') closeModal();
    return;
  }
  const link = target.closest('a[data-external-link]');
  if (link) {
    e.preventDefault();
    await handleOpenLink(link.getAttribute('href') || '');
    return;
  }
  const slotTrigger = target.closest('[data-plugin-action]');
  if (slotTrigger) {
    await handlePluginSlotAction(slotTrigger);
    return;
  }
  const el = target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  const id = el.dataset.id || '';
  if (action.startsWith('rc-')) {
    await handleRunCenterAction(action, el);
    return;
  }

  switch (action) {
    case 'window-minimize':
    case 'window-maximize':
    case 'window-close':
      postDesktopWindowMessage({ type: 'window-control', action: action.slice('window-'.length) });
      return;
    case 'go-home':
      goHome();
      return;
    case 'new-session':
      goNewSession();
      return;
    case 'choose-new-session-mode':
      startNewSession(normalizeChatMode(el.dataset.mode));
      return;
    case 'open-sidebar':
      if (state.ui.sidebarCollapsed) {
        const wide = typeof document !== 'undefined' && document.documentElement && document.documentElement.clientWidth > 1039;
        state.ui.sidebarCollapsed = false;
        state.ui.sidebarOpen = !wide;
      } else {
        state.ui.sidebarOpen = true;
      }
      scheduleRender({ immediate: true });
      return;
    case 'toggle-sidebar-collapse':
      state.ui.sidebarCollapsed = !state.ui.sidebarCollapsed;
      state.ui.sidebarOpen = false;
      state.ui.heroWsOpen = false;
      state.ui.modeMenuOpen = false;
      if (state.ui.modelMenu) state.ui.modelMenu.open = false;
      scheduleRender({ immediate: true });
      return;
    case 'jump-message': {
      const targetId = el.dataset.targetId || '';
      const scroller = document.getElementById('chat-scroll');
      let msg = null;
      if (scroller && targetId) {
        for (const node of scroller.querySelectorAll('.msg[data-msg-id]')) {
          if (node.dataset.msgId === targetId) {
            msg = node;
            break;
          }
        }
      }
      if (msg) {
        try {
          if (typeof msg.scrollIntoView === 'function') msg.scrollIntoView({ behavior: 'smooth', block: 'start' });
          else if (scroller) scroller.scrollTop = Math.max(0, (msg.offsetTop || 0) - 16);
        } catch {
          /* ignore */
        }
      }
      const rail = document.getElementById('chat-timeline');
      if (rail) rail.querySelectorAll('.chat-tick').forEach((t) => t.classList.toggle('active', t === el));
      return;
    }
    case 'close-sidebar':
      state.ui.sidebarOpen = false;
      scheduleRender({ immediate: true });
      return;
    case 'go-view':
      goView(el.dataset.view);
      return;
    case 'plugin-install-open':
      openPluginInstallModal();
      return;
    case 'plugin-convert-submit': {
      const src = state.drafts.pluginInstall?.path || '';
      openPluginConvertModal(src);
      return;
    }
    case 'plugin-install-pick':
      await pickPluginFolder();
      return;
    case 'plugin-install-submit':
      await submitPluginInstall();
      return;
    case 'plugin-preflight-run':
      await runPluginPreflight(false);
      return;
    case 'plugin-upgrade-open':
      openPluginUpgradeModal(id);
      return;
    case 'plugin-rollback':
      confirmRollbackPlugin(id);
      return;
    case 'plugin-example-install':
      await installOfficialExample(id);
      return;
    case 'plugin-template-create':
      await createStarterTemplatePlugin();
      return;
    case 'plugin-input-action':
      await handlePluginInputAction(el.dataset.pluginId || '', el.dataset.slotId || '');
      return;
    case 'plugin-install-example':
      await installExampleWithToast();
      return;
    case 'plugin-refresh':
      await refreshPluginsWithToast();
      return;
    case 'plugin-config-open':
      openPluginConfigModal(id);
      return;
    case 'plugin-config-save':
      await savePluginConfigDraft();
      return;
    case 'plugin-reload':
      await reloadPluginWithToast(id);
      return;
    case 'plugin-remove-confirm':
      openPluginRemoveConfirm(id);
      return;
    case 'plugin-scan-dsh':
      if (!isLocal()) {
        showToast('工作台版不支持扫描本机 DSH 插件', 'warn', 3000);
        return;
      }
      await openPluginScanModal();
      return;
    case 'plugin-scan-refresh':
      await refreshPluginScan();
      return;
    case 'plugin-scan-install':
      await installScannedPlugin(id, el.dataset.path || '');
      return;
    case 'plugin-scan-convert':
      await convertScannedPlugin(id, el.dataset.path || '');
      return;
    case 'mcp-add':
    case 'mcp-refresh-all':
    case 'mcp-refresh':
    case 'mcp-remove':
      await runMcpAction(action, el);
      return;
    case 'open-workspace':
      openWorkspaceView(id || state.activeWorkspaceId);
      return;
    case 'workspace-new-open':
      state.ui.modeMenuOpen = false;
      state.drafts.workspaceNew = emptyWorkspaceDraft();
      state.ui.modal = { type: 'workspace-new' };
      scheduleRender({ immediate: true });
      setTimeout(() => document.getElementById('workspace-new-name')?.focus(), 0);
      return;
    case 'workspace-pick-folder':
      await chooseFolderForDraft(state.drafts.workspaceNew);
      return;
    case 'workspace-edit-pick-folder':
      await chooseFolderForDraft(state.drafts.workspace);
      return;
    case 'workspace-create': {
      const d = state.drafts.workspaceNew || emptyWorkspaceDraft();
      const name = String(d.name || '').trim() || folderBaseName(d.folderPath).slice(0, 60);
      if (!name) {
        showToast('请填写工作区名称', 'warn');
        return;
      }
      const ws = createWorkspace(name.slice(0, 60), String(d.description || '').trim().slice(0, 120), cleanFolderPath(d.folderPath));
      state.workspaces.push(ws);
      state.activeWorkspaceId = ws.id;
      if (!state.expandedWorkspaceIds.includes(ws.id)) state.expandedWorkspaceIds.push(ws.id);
      state.ui.workspaceEditId = ws.id;
      ensureWorkspaceDraft(ws.id);
      state.activeSessionId = null;
      state.view = 'workspace';
      state.ui.modal = null;
      state.drafts.workspaceNew = emptyWorkspaceDraft();
      scheduleRender({ immediate: true });
      showToast(`已创建工作区「${ws.name}」`, 'success');
      return;
    }
    case 'workspace-select': {
      const w = state.workspaces.find((x) => x.id === id);
      if (!w) return;
      state.ui.workspaceEditId = id;
      ensureWorkspaceDraft(id);
      if (!state.expandedWorkspaceIds.includes(id)) state.expandedWorkspaceIds.push(id);
      scheduleRender({ immediate: true });
      return;
    }
    case 'workspace-save': {
      const d = state.drafts.workspace;
      if (!d) return;
      const ws = state.workspaces.find((w) => w.id === d.id);
      if (!ws) return;
      const name = String(d.name || '').trim();
      if (!name) {
        showToast('工作区名称不能为空', 'warn');
        return;
      }
      ws.name = name.slice(0, 60);
      ws.description = String(d.description || '').trim().slice(0, 120);
      ws.instructions = String(d.instructions || '').trim().slice(0, 8000);
      ws.folderPath = cleanFolderPath(d.folderPath);
      ws.folderName = folderBaseName(ws.folderPath);
      ws.updatedAt = nowMs();
      ensureWorkspaceDraft(ws.id);
      scheduleRender({ immediate: true });
      showToast('工作区已保存', 'success');
      return;
    }
    case 'workspace-set-active': {
      if (!state.workspaces.find((w) => w.id === id)) return;
      state.activeWorkspaceId = id;
      if (!state.expandedWorkspaceIds.includes(id)) state.expandedWorkspaceIds.push(id);
      scheduleRender({ immediate: true });
      showToast('已设为当前工作区', 'success');
      return;
    }
    case 'workspace-delete-confirm': {
      const ws = state.workspaces.find((w) => w.id === id);
      if (!ws) return;
      if (state.workspaces.length <= 1) {
        showToast('至少保留一个工作区', 'warn');
        return;
      }
      const count = sessionsForWorkspace(id).length;
      openConfirm({
        title: '删除工作区',
        message: `确定删除工作区「${ws.name}」吗？\n它的 ${count} 个会话、${(ws.files || []).length} 个资料文件与工作区指令都会被删除，且无法恢复。`,
        confirmLabel: '删除工作区',
        danger: true,
        onOk: () => {
          deleteWorkspace(id);
          const nextId = state.activeWorkspaceId;
          state.ui.workspaceEditId = nextId;
          ensureWorkspaceDraft(nextId);
          if (state.view === 'chat' && !getActiveSession()) state.view = 'home';
          scheduleRender({ immediate: true });
          showToast('工作区已删除', 'success');
        },
      });
      return;
    }
    case 'new-session-in-workspace': {
      if (guardGenerating()) return;
      if (!state.workspaces.find((w) => w.id === id)) return;
      state.activeWorkspaceId = id;
      if (!state.expandedWorkspaceIds.includes(id)) state.expandedWorkspaceIds.push(id);
      state.activeSessionId = null;
      state.view = 'home';
      state.heroDraft = '';
      state.ui.sidebarOpen = false;
      state.ui.workspaceEditId = null;
      state.ui.modeMenuOpen = false;
      resetSlash();
      scheduleRender({ immediate: true });
      focusComposer();
      return;
    }
    case 'toggle-workspace': {
      if (state.ui.workspaceEditId === id && state.view === 'workspace') {
        // still allow collapsing even in workspace view
      }
      if (state.expandedWorkspaceIds.includes(id)) {
        state.expandedWorkspaceIds = state.expandedWorkspaceIds.filter((x) => x !== id);
      } else {
        state.expandedWorkspaceIds.push(id);
      }
      scheduleRender({ immediate: true });
      return;
    }
    case 'open-session': {
      if (guardGenerating()) return;
      if (!state.sessions[id]) return;
      if (state.ui.modal?.type === 'settings') {
        state.ui.modal = null;
        state.drafts.settings = null;
        state.ui.repoDetail = null;
      }
      setActiveSession(id);
      if (!state.expandedWorkspaceIds.includes(state.sessions[id].workspaceId)) state.expandedWorkspaceIds.push(state.sessions[id].workspaceId);
      state.ui.sidebarOpen = false;
      state.ui.workspaceEditId = null;
      resetSlash();
      scheduleRender({ immediate: true, forceScroll: true });
      return;
    }
    case 'delete-session-confirm': {
      const s = state.sessions[id];
      if (!s) return;
      const fromSettingsArchive = state.ui.modal?.type === 'settings' && state.ui.settingsTab === 'archive';
      openConfirm({
        title: s.archived ? '删除已归档对话' : '删除会话',
        message: `确定删除会话「${s.title}」吗？该会话的全部消息、工具结果与引用资料将被删除，且无法恢复。`,
        confirmLabel: '删除会话',
        danger: true,
        returnTo: fromSettingsArchive ? { type: 'settings', tab: 'archive' } : null,
        onOk: () => {
          deleteSession(id);
          if (state.view === 'chat' && !getActiveSession()) state.view = 'home';
          state.ui.repoDetail = null;
          scheduleRender({ immediate: true });
          showToast(s.archived ? '已归档对话已删除' : '会话已删除', 'success');
        },
      });
      return;
    }
    case 'archive-session': {
      const s = state.sessions[id];
      if (!s) return;
      if (s.archived) return;
      if (state.generating.active && state.generating.sessionId === id) {
        showToast('该对话正在生成回复，请先停止生成再归档', 'warn', 3200);
        return;
      }
      const wasActive = state.activeSessionId === id;
      archiveSession(id);
      if (wasActive) {
        state.view = 'home';
        state.ui.inspectorOpen = false;
      }
      showToast('会话已归档，可在「设置 → 归档对话」中查看或恢复', 'success', 3200);
      scheduleRender({ immediate: true });
      return;
    }
    case 'open-archive': {
      state.ui.sidebarOpen = false;
      state.ui.workspaceEditId = null;
      state.ui.heroWsOpen = false;
      resetSlash();
      openSettings('archive');
      return;
    }
    case 'unarchive-session': {
      const s = state.sessions[id];
      if (!s || !s.archived) return;
      unarchiveSession(id);
      showToast(`对话「${s.title}」已恢复到原工作区`, 'success', 3000);
      scheduleRender({ immediate: true });
      return;
    }
    case 'rename-session-open': {
      const session = getActiveSession();
      if (!session) return;
      if (session.archived) {
        showToast('该对话已归档，恢复后才能重命名', 'warn', 2800);
        return;
      }
      state.drafts.rename = session.title || '';
      state.ui.modal = { type: 'rename-session' };
      scheduleRender({ immediate: true });
      setTimeout(() => {
        const input = document.getElementById('rename-input');
        if (input) {
          input.focus();
          try {
            input.select();
          } catch {
            /* ignore */
          }
        }
      }, 0);
      return;
    }
    case 'rename-save':
      saveRename();
      return;
    case 'toggle-permission-menu': {
      if (state.generating.active) return;
      state.ui.permissionMenuOpen = !state.ui.permissionMenuOpen;
      if (state.ui.permissionMenuOpen) {
        state.ui.modeMenuOpen = false;
        state.ui.heroWsOpen = false;
        if (state.ui.modelMenu) state.ui.modelMenu.open = false;
      }
      scheduleRender({ immediate: true });
      return;
    }
    case 'pick-permission': {
      const scope = el.closest('.chat-composer') ? 'session' : 'hero';
      requestPermissionMode(el.dataset.mode, scope);
      return;
    }
    case 'toggle-session-tool': {
      const session = getActiveSession();
      if (!session) return;
      const tool = el.dataset.tool;
      const cap = permissionCapabilities(getSessionPermissionMode(session));
      const modeCaps = chatModeCapabilities(session.mode);
      const toolCap = tool === 'github' ? cap.github && modeCaps.github : cap.subagents && modeCaps.subagents;
      if (!toolCap) {
        showToast(`当前权限或模式不允许调用${tool === 'github' ? ' GitHub' : '子智能体'}工具`, 'warn', 2600);
        return;
      }
      if (!session.tools) session.tools = { github: true, subagents: true };
      session.tools[tool] = !session.tools[tool];
      scheduleRender({ immediate: true });
      showToast(`${tool === 'github' ? 'GitHub 工具' : '子智能体'}已在此会话${session.tools[tool] ? '启用' : '关闭'}`, 'info', 2200);
      return;
    }
    case 'toggle-hero-tool': {
      const tool = el.dataset.tool;
      if (tool === 'github' && !state.settings.enableGitHub) return;
      if (tool === 'subagents' && !state.settings.enableSubagents) return;
      const cap = permissionCapabilities(getSessionPermissionMode(null));
      const modeCaps = chatModeCapabilities(state.heroMode);
      const toolCap = tool === 'github' ? cap.github && modeCaps.github : cap.subagents && modeCaps.subagents;
      if (!toolCap) {
        showToast(`当前权限或模式不允许调用${tool === 'github' ? ' GitHub' : '子智能体'}工具`, 'warn', 2600);
        return;
      }
      state.heroTools[tool] = !state.heroTools[tool];
      scheduleRender({ immediate: true });
      return;
    }
    case 'set-hero-mode':
      state.heroMode = normalizeChatMode(el.dataset.mode);
      state.ui.modeMenuOpen = false;
      scheduleRender({ immediate: true });
      return;
    case 'toggle-mode-menu':
      state.ui.modeMenuOpen = !state.ui.modeMenuOpen;
      state.ui.heroWsOpen = false;
      state.ui.permissionMenuOpen = false;
      scheduleRender({ immediate: true });
      return;
    case 'pick-mode': {
      const mode = normalizeChatMode(el.dataset.mode);
      if (state.view === 'home') {
        state.heroMode = mode;
      } else {
        const session = getActiveSession();
        if (session) {
          session.mode = mode;
          session.updatedAt = nowMs();
        } else {
          state.heroMode = mode;
        }
      }
      state.ui.modeMenuOpen = false;
      scheduleRender({ immediate: true });
      return;
    }
    case 'toggle-hero-ws':
      state.ui.heroWsOpen = !state.ui.heroWsOpen;
      if (state.ui.heroWsOpen) state.ui.modeMenuOpen = false;
      scheduleRender({ immediate: true });
      return;
    case 'pick-hero-workspace': {
      const wsId = el.dataset.id;
      if (state.workspaces.find((w) => w.id === wsId)) {
        state.activeWorkspaceId = wsId;
        if (!state.expandedWorkspaceIds.includes(wsId)) state.expandedWorkspaceIds.push(wsId);
      }
      state.ui.heroWsOpen = false;
      scheduleRender({ immediate: true });
      return;
    }
    case 'use-suggestion': {
      const s = HERO_SUGGESTIONS[Number(el.dataset.index)];
      if (!s) return;
      state.heroDraft = s.text;
      resetSlash();
      scheduleRender({ immediate: true });
      focusComposer();
      return;
    }
    case 'use-chat-suggestion': {
      const session = getActiveSession();
      if (!session) return;
      const s = HERO_SUGGESTIONS[Number(el.dataset.index)];
      if (!s) return;
      session.draft = s.text;
      resetSlash();
      scheduleRender({ immediate: true });
      focusComposer();
      return;
    }
    case 'apply-slash':
      if (el.dataset.pluginCmd === '1' || el.dataset.pluginId) await handlePluginSlash(el.dataset.cmd || '');
      else applySlashCommand(el.dataset.cmd || '');
      return;
    case 'hero-send':
      await sendFromHero();
      return;
    case 'chat-send':
      await sendFromChat();
      return;
    case 'stop-generation':
      stopGeneration();
      return;
    case 'regenerate-last':
      await regenerateLast();
      return;
    case 'retry-last':
      retryLast();
      return;
    case 'quote-msg': {
      const session = getActiveSession();
      const msg = session?.messages.find((m) => m.id === id);
      if (!session || !msg) return;
      const quote = quoteForMessage(msg);
      if (!quote) {
        showToast('这条消息没有可引用的文本', 'info');
        return;
      }
      session.quote = quote;
      scheduleRender({ immediate: true });
      focusComposer();
      return;
    }
    case 'clear-quote': {
      const session = getActiveSession();
      if (!session) return;
      session.quote = null;
      scheduleRender({ immediate: true });
      focusComposer();
      return;
    }
    case 'copy-msg': {
      const session = getActiveSession();
      const msg = session?.messages.find((m) => m.id === id);
      if (!msg) return;
      const text = msg.content || (msg.toolEvents || []).map((t) => t.resultText).filter(Boolean).join('\n\n');
      const ok = await copyToClipboard(text);
      showToast(ok ? '已复制回复内容' : '复制失败，请手动选择文本复制', ok ? 'success' : 'warn');
      return;
    }
    case 'copy-code': {
      const card = el.closest('.md-code');
      const code = card?.querySelector('pre code');
      const text = code?.textContent || '';
      const ok = await copyToClipboard(text);
      const label = el.querySelector('span');
      if (ok && label) {
        label.textContent = '已复制';
        setTimeout(() => {
          try {
            label.textContent = '复制';
          } catch {
            /* ignore */
          }
        }, 1500);
      }
      showToast(ok ? '代码已复制' : '复制失败，请手动选择代码复制', ok ? 'success' : 'warn', 2000);
      return;
    }
    case 'open-settings':
      openSettings(el.dataset.tab || 'model');
      return;
    case 'open-bg-studio':
      openSettings('appearance');
      return;
    case 'toggle-model-menu': {
      const menu = state.ui.modelMenu || (state.ui.modelMenu = { open: false, view: 'main', from: 'main' });
      if (menu.open) {
        menu.open = false;
      } else {
        menu.open = true;
        menu.view = 'main';
        menu.from = 'main';
        state.ui.heroWsOpen = false;
        if (!state.ui.modelCatalogLoading && catalogNeedsRefresh()) void refreshModelCatalog();
      }
      scheduleRender({ immediate: true });
      return;
    }
    case 'model-menu-view': {
      const menu = state.ui.modelMenu;
      if (!menu) return;
      const view = el.dataset.view || 'main';
      if (!['main', 'models', 'reasoning'].includes(view)) return;
      if (view === 'reasoning' && menu.view !== 'reasoning') menu.from = menu.view === 'models' ? 'models' : 'main';
      menu.view = view;
      scheduleRender({ immediate: true });
      return;
    }
    case 'model-menu-refresh':
      await refreshModelCatalog({ manual: true });
      return;
    case 'model-menu-open-settings':
      if (state.ui.modelMenu) state.ui.modelMenu.open = false;
      openSettings('model');
      return;
    case 'model-menu-open-team-settings':
      if (state.ui.modelMenu) state.ui.modelMenu.open = false;
      openSettings('subagents');
      return;
    case 'model-menu-pick': {
      const model = String(el.dataset.model || '').trim();
      if (!model) return;
      state.settings.model = model;
      state.ui.modelCatalogError = '';
      if (state.ui.modelMenu) state.ui.modelMenu.open = false;
      scheduleRender({ immediate: true });
      runtime.platform?.saveNow?.();
      showToast(`已切换模型：${modelDisplayName(state.settings.provider, model)}`, 'success', 2000);
      return;
    }
    case 'model-menu-reasoning': {
      const value = String(el.dataset.value || 'auto');
      state.settings.reasoningEffort = ['auto', 'low', 'medium', 'high'].includes(value) ? value : 'auto';
      if (state.ui.modelMenu) state.ui.modelMenu.view = state.ui.modelMenu.from || 'main';
      scheduleRender({ immediate: true });
      runtime.platform?.saveNow?.();
      showToast(`推理等级：${reasoningLabel(state.settings.reasoningEffort)}`, 'success', 1800);
      return;
    }
    case 'model-menu-toggle-team': {
      if (!state.settings.enableSubagents) {
        showToast('子智能体已在设置中关闭，可前往「设置 → 子智能体」开启', 'warn', 2800);
        return;
      }
      if (state.view === 'chat' && getActiveSession()) {
        const session = getActiveSession();
        if (!session.tools) session.tools = { github: true, subagents: true };
        session.tools.subagents = !session.tools.subagents;
      } else {
        state.heroTools.subagents = !state.heroTools.subagents;
      }
      scheduleRender({ immediate: true });
      return;
    }
    case 'modal-close':
      closeModal();
      return;
    case 'confirm-ok': {
      const m = state.ui.modal;
      if (!m || m.type !== 'confirm') return;
      const fn = m.action;
      const returnTo = m.returnTo;
      state.ui.modal = null;
      try {
        if (typeof fn === 'function') await fn();
      } catch (err) {
        showToast(err?.message || '操作失败', 'error');
      }
      if (returnTo?.type === 'settings' && state.drafts.settings && !state.ui.modal) {
        state.ui.settingsTab = returnTo.tab || 'archive';
        state.ui.modal = { type: 'settings' };
      }
      scheduleRender({ immediate: true });
      return;
    }
    case 'settings-tab': {
      const prevTab = state.ui.settingsTab;
      state.ui.settingsTab = el.dataset.tab || 'model';
      if (state.ui.settingsTab === 'archive' && prevTab !== 'archive') state.ui.archiveQuery = '';
      if (state.ui.settingsTab === 'mcp' && isLocal()) void loadMcp({ silent: true });
      scheduleRender({ immediate: true });
      return;
    }
    case 'settings-save':
      saveSettings();
      return;
    case 'bg-preset': {
      const d = state.drafts.settings;
      if (!d) return;
      d.bgColor = normalizeBgColor(el.dataset.color);
      refreshAppearanceUI();
      return;
    }
    case 'bg-reset': {
      const d = state.drafts.settings;
      if (!d) return;
      d.bgColor = DEFAULT_BG_COLOR;
      d.bgIntensity = DEFAULT_BG_INTENSITY;
      d.bgDialogTint = DEFAULT_BG_DIALOG_TINT;
      d.bgBubbleTint = DEFAULT_BG_BUBBLE_TINT;
      refreshAppearanceUI();
      return;
    }
    case 'settings-test':
      await settingsTest();
      return;
    case 'settings-fetch-models':
      await settingsFetchModels();
      return;
    case 'settings-toggle-providers': {
      const d = state.drafts.settings;
      if (!d) return;
      d._providerOpen = !d._providerOpen;
      scheduleRender({ immediate: true });
      return;
    }
    case 'settings-pick-model': {
      const d = state.drafts.settings;
      if (!d) return;
      const model = String(el.dataset.model || '').trim();
      if (!model) return;
      d.model = model;
      d._testMsg = '';
      d._testedSig = '';
      d._modelsError = '';
      d.apiMessage = '';
      d.apiStatus = d.apiKey ? 'configured' : 'unconfigured';
      scheduleRender({ immediate: true });
      return;
    }
    case 'settings-toggle-key': {
      const d = state.drafts.settings;
      if (!d) return;
      d._showKey = !d._showKey;
      scheduleRender({ immediate: true });
      return;
    }
    case 'settings-toggle-github-token': {
      const d = state.drafts.settings;
      if (!d) return;
      d._showGithubToken = !d._showGithubToken;
      scheduleRender({ immediate: true });
      return;
    }
    case 'clear-local-secrets':
      clearLocalSecrets();
      return;
    case 'backup-export':
      await exportBackup();
      return;
    case 'backup-import': {
      const inp = document.getElementById('backup-file-input');
      if (inp) {
        inp.value = '';
        inp.click();
      }
      return;
    }
    case 'import-text-open':
      state.ui.modal = { type: 'import-text' };
      state.drafts.settings = null;
      state.drafts.importText = '';
      scheduleRender({ immediate: true });
      return;
    case 'import-text-submit': {
      const content = String(state.drafts.importText || '').trim();
      if (!content) {
        showToast('请先粘贴 JSON 备份内容', 'warn');
        return;
      }
      applyBackupImport(content);
      return;
    }
    case 'reset-all-confirm':
      openConfirm({
        title: '清空全部数据',
        message: `确定清空全部数据吗？\n所有工作区、会话、资料文件、技能、快捷任务、子智能体记录与设置都会被重置${isLocal() ? '，并清除本机保存的数据与密钥' : ''}。此操作不可恢复，建议先导出备份。`,
        confirmLabel: '清空全部数据',
        danger: true,
        onOk: () => resetAllData(),
      });
      return;
    case 'copy-export-text': {
      const content = state.drafts.exportText?.content || '';
      const ok = await copyToClipboard(content);
      showToast(ok ? '备份 JSON 已复制' : '复制失败，请手动全选复制', ok ? 'success' : 'warn');
      return;
    }
    case 'copy-link-fallback': {
      const url = state.ui.modal?.url || '';
      const ok = await copyToClipboard(url);
      showToast(ok ? '链接已复制' : '复制失败，请手动复制', ok ? 'success' : 'warn');
      return;
    }
    case 'toggle-inspector':
      state.ui.inspectorOpen = !state.ui.inspectorOpen;
      scheduleRender({ immediate: true });
      return;
    case 'set-inspector-tab':
      state.ui.inspectorOpen = true;
      state.ui.inspectorTab = el.dataset.tab || 'overview';
      scheduleRender({ immediate: true });
      return;
    case 'open-inspector-context':
      state.ui.inspectorOpen = true;
      state.ui.inspectorTab = 'context';
      scheduleRender({ immediate: true });
      return;
    case 'manual-compress':
      await manualCompress();
      return;
    case 'attach-hero-file':
    case 'attach-chat-file':
    case 'attach-workspace-file':
      triggerFilePicker(resolveWorkspaceForFiles()?.id);
      return;
    case 'remove-workspace-file': {
      const ws = resolveWorkspaceForFiles();
      if (!ws) return;
      const f = (ws.files || []).find((x) => x.id === id);
      if (!f) return;
      ws.files = ws.files.filter((x) => x.id !== id);
      ws.updatedAt = nowMs();
      scheduleRender({ immediate: true });
      showToast(`已移除资料「${f.name}」`, 'info');
      return;
    }
    case 'remove-pin': {
      const session = getActiveSession();
      if (!session) return;
      session.pinnedContext = (session.pinnedContext || []).filter((p) => p.id !== id);
      session.updatedAt = nowMs();
      scheduleRender({ immediate: true });
      showToast('已移除引用资料', 'info');
      return;
    }
    case 'skill-new':
      state.drafts.skill = { id: null, name: '', command: '', description: '', prompt: '', icon: 'sparkles' };
      state.ui.modal = { type: 'skill' };
      scheduleRender({ immediate: true });
      setTimeout(() => document.getElementById('skill-name')?.focus(), 0);
      return;
    case 'skill-edit': {
      const s = state.skills.find((x) => x.id === id && !x.builtin);
      if (!s) return;
      state.drafts.skill = { id: s.id, name: s.name, command: s.command, description: s.description || '', prompt: s.prompt || '', icon: s.icon || 'sparkles' };
      state.ui.modal = { type: 'skill' };
      scheduleRender({ immediate: true });
      return;
    }
    case 'skill-save': {
      const d = state.drafts.skill;
      if (!d) return;
      const name = String(d.name || '').trim();
      const command = normalizeCommand(d.command);
      const prompt = String(d.prompt || '').trim();
      if (!name) return showToast('请填写技能名称', 'warn');
      if (!command) return showToast('指令不能为空，只能包含字母、数字、连字符与下划线', 'warn');
      if (!prompt) return showToast('请填写技能提示词', 'warn');
      const clash = state.skills.find((s) => s.command === command && s.id !== d.id);
      if (clash) return showToast(`指令 /${command} 已被技能「${clash.name}」占用`, 'warn');
      const entry = {
        id: d.id || uid('skill'),
        name: name.slice(0, 40),
        command,
        description: String(d.description || '').trim().slice(0, 120),
        prompt: prompt.slice(0, 4000),
        enabled: true,
        builtin: false,
        icon: d.icon || 'sparkles',
      };
      const idx = state.skills.findIndex((s) => s.id === entry.id);
      if (idx >= 0) state.skills[idx] = { ...state.skills[idx], ...entry, enabled: state.skills[idx].enabled };
      else state.skills.push(entry);
      state.ui.modal = null;
      state.drafts.skill = null;
      state.view = state.view === 'home' ? 'skills' : state.view;
      scheduleRender({ immediate: true });
      showToast(`技能 /${command} 已保存`, 'success');
      return;
    }
    case 'skill-try': {
      if (guardGenerating()) return;
      const cmd = el.dataset.cmd || '';
      const sk = state.skills.find((s) => s.command === cmd);
      if (!sk) return;
      if (!sk.enabled) {
        showToast('该技能已停用，请先启用', 'warn');
        return;
      }
      const session = createSession({
        workspaceId: state.activeWorkspaceId,
        title: sk.name,
        mode: state.heroMode,
        tools: { github: state.settings.enableGitHub, subagents: state.settings.enableSubagents },
        activate: true,
      });
      session.titleEdited = false;
      session.draft = `/${sk.command} `;
      state.ui.sidebarOpen = false;
      state.ui.heroWsOpen = false;
      state.ui.workspaceEditId = null;
      resetSlash();
      scheduleRender({ immediate: true });
      focusComposer();
      showToast(`已载入 /${sk.command}，补充内容后发送`, 'info', 2400);
      return;
    }
    case 'skill-delete-confirm': {
      const s = state.skills.find((x) => x.id === id && !x.builtin);
      if (!s) return;
      openConfirm({
        title: '删除技能',
        message: `确定删除自定义技能「${s.name}」（/${s.command}）吗？`,
        confirmLabel: '删除技能',
        danger: true,
        onOk: () => {
          state.skills = state.skills.filter((x) => x.id !== id);
          scheduleRender({ immediate: true });
          showToast('技能已删除', 'success');
        },
      });
      return;
    }
    case 'quick-task-new':
      state.drafts.quickTask = { id: null, title: '', badge: '', desc: '', prompt: '', icon: 'bolt' };
      state.ui.modal = { type: 'quick-task' };
      scheduleRender({ immediate: true });
      setTimeout(() => document.getElementById('qt-title')?.focus(), 0);
      return;
    case 'quick-task-edit': {
      const t = state.quickTasks.find((x) => x.id === id && !x.builtin);
      if (!t) return;
      state.drafts.quickTask = { id: t.id, title: t.title, badge: t.badge || '', desc: t.desc || '', prompt: t.prompt || '', icon: t.icon || 'bolt' };
      state.ui.modal = { type: 'quick-task' };
      scheduleRender({ immediate: true });
      return;
    }
    case 'quick-task-save': {
      const d = state.drafts.quickTask;
      if (!d) return;
      const title = String(d.title || '').trim();
      const prompt = String(d.prompt || '').trim();
      if (!title) return showToast('请填写模板标题', 'warn');
      if (!prompt) return showToast('请填写模板提示词', 'warn');
      const entry = {
        id: d.id || uid('qt'),
        title: title.slice(0, 40),
        badge: String(d.badge || '自定义').trim().slice(0, 12) || '自定义',
        desc: String(d.desc || '').trim().slice(0, 140),
        prompt: prompt.slice(0, 8000),
        icon: d.icon || 'bolt',
        builtin: false,
      };
      const idx = state.quickTasks.findIndex((t) => t.id === entry.id);
      if (idx >= 0) state.quickTasks[idx] = { ...state.quickTasks[idx], ...entry };
      else state.quickTasks.push(entry);
      state.ui.modal = null;
      state.drafts.quickTask = null;
      scheduleRender({ immediate: true });
      showToast('快捷任务模板已保存', 'success');
      return;
    }
    case 'quick-task-run': {
      if (guardGenerating()) return;
      const t = state.quickTasks.find((x) => x.id === id);
      if (!t) return;
      const session = createSession({
        workspaceId: state.activeWorkspaceId,
        title: t.title,
        mode: state.heroMode,
        tools: { github: state.settings.enableGitHub, subagents: state.settings.enableSubagents },
        activate: true,
      });
      session.titleEdited = false;
      session.draft = t.prompt;
      state.ui.sidebarOpen = false;
      state.ui.heroWsOpen = false;
      state.ui.workspaceEditId = null;
      resetSlash();
      scheduleRender({ immediate: true });
      focusComposer();
      showToast('已载入模板，可修改后发送', 'info', 2400);
      return;
    }
    case 'quick-task-delete-confirm': {
      const t = state.quickTasks.find((x) => x.id === id && !x.builtin);
      if (!t) return;
      openConfirm({
        title: '删除快捷任务',
        message: `确定删除自定义快捷任务「${t.title}」吗？`,
        confirmLabel: '删除快捷任务',
        danger: true,
        onOk: () => {
          state.quickTasks = state.quickTasks.filter((x) => x.id !== id);
          scheduleRender({ immediate: true });
          showToast('快捷任务已删除', 'success');
        },
      });
      return;
    }
    case 'github-search':
      await runGithubSearch(1);
      return;
    case 'github-quick': {
      state.github.query = el.dataset.q || '';
      const inp = document.getElementById('github-query');
      if (inp) inp.value = state.github.query;
      await runGithubSearch(1);
      return;
    }
    case 'github-page': {
      const page = Number(el.dataset.page) || 1;
      if (page < 1) return;
      await runGithubSearch(page);
      return;
    }
    case 'github-repo-detail':
      await openRepoDetail(el.dataset.repo || '');
      return;
    case 'pin-repo':
      await pinRepo(el.dataset.repo || '');
      return;
    case 'subagent-dispatch':
      await dispatchSubagent();
      return;
    case 'subagent-stop': {
      const ok = cancelSubagent(id);
      scheduleRender({ immediate: true });
      if (ok) showToast('正在停止子智能体…', 'info', 2200);
      else showToast('该子智能体已结束或无法停止', 'info', 2400);
      return;
    }
    case 'subagent-delete': {
      const ok = deleteSubagentRun(id);
      if (state.ui.modal?.type === 'subagent' && state.ui.modal.runId === id) state.ui.modal = null;
      scheduleRender({ immediate: true });
      if (ok) showToast('已删除子智能体记录', 'info');
      else showToast('运行中的记录不能删除，请先停止', 'warn');
      return;
    }
    case 'open-subagent-modal':
      if (!state.subagents.find((r) => r.id === id)) return;
      state.ui.modal = { type: 'subagent', runId: id };
      state.drafts.settings = null;
      scheduleRender({ immediate: true });
      return;
    case 'quote-subagent':
      quoteSubagent(id);
      return;
    default:
      return;
  }
}

async function dispatchSubagent() {
  const d = state.drafts.subagent;
  const task = String(d.task || '').trim();
  if (!task) {
    showToast('请填写子任务描述', 'warn');
    return;
  }
  if (!providerReady()) {
    showToast('尚未配置模型 API Key，请先完成模型接入', 'warn', 3600);
    openSettings('model');
    return;
  }
  if (!state.settings.enableSubagents) {
    showToast('子智能体功能已在设置中关闭', 'warn');
    return;
  }
  const role = String(d.role || '').trim() || '子智能体';
  const run = createSubagentRun({
    role,
    task,
    context: String(d.context || '').trim(),
    useGithub: d.useGithub !== false && state.settings.enableGitHub,
    standalone: true,
    depth: 1,
  });
  d.task = '';
  d.context = '';
  if (state.view !== 'subagents') state.view = 'subagents';
  state.ui.sidebarOpen = false;
  startStandaloneSubagent(run, { onUpdate: () => scheduleRender() });
  scheduleRender({ immediate: true });
  showToast(`已派发子智能体「${run.role}」，可实时查看轨迹`, 'info', 3000);
}

/* ---------------------------------- Inputs ---------------------------------- */

function handleInput(e) {
  const target = e.target;
  if (!target || !target.dataset) return;
  const kind = target.dataset.input;
  if (!kind) return;
  switch (kind) {
    case 'hero':
      if (state.heroDraft !== target.value) {
        state.heroDraft = target.value;
        state.ui.slash = { index: 0, dismissed: false };
      }
      autoGrow(target);
      refreshSlashMenu(target);
      updateComposerSendButton('hero');
      return;
    case 'chat': {
      const session = getActiveSession();
      if (!session) return;
      if (session.draft !== target.value) {
        session.draft = target.value;
        state.ui.slash = { index: 0, dismissed: false };
      }
      autoGrow(target);
      refreshSlashMenu(target);
      updateComposerSendButton('chat');
      return;
    }
    case 'archive-search': {
      state.ui.archiveQuery = target.value;
      const q = String(target.value || '').trim().toLowerCase();
      let shown = 0;
      for (const card of Array.from(document.querySelectorAll('#archive-list .archive-card'))) {
        const hit = !q || String(card.dataset.search || '').includes(q);
        card.hidden = !hit;
        if (hit) shown++;
      }
      const noMatch = document.getElementById('archive-no-match');
      if (noMatch) noMatch.hidden = shown > 0;
      const noMatchText = document.getElementById('archive-no-match-text');
      if (noMatchText) noMatchText.textContent = `没有匹配「${String(target.value || '').trim()}」的归档对话`;
      return;
    }
    case 'github-query':
      state.github.query = target.value;
      return;
    case 'subagent': {
      const field = target.dataset.field;
      if (field) state.drafts.subagent[field] = target.value;
      return;
    }
    case 'settings':
      applySettingsField(target);
      return;
    case 'workspace':
      if (state.drafts.workspace && target.dataset.field) state.drafts.workspace[target.dataset.field] = target.value;
      return;
    case 'workspace-new':
      if (target.dataset.field) state.drafts.workspaceNew[target.dataset.field] = target.value;
      return;
    case 'skill':
      if (state.drafts.skill && target.dataset.field) state.drafts.skill[target.dataset.field] = target.value;
      return;
    case 'quick-task':
      if (state.drafts.quickTask && target.dataset.field) state.drafts.quickTask[target.dataset.field] = target.value;
      return;
    case 'rename':
      state.drafts.rename = target.value;
      return;
    case 'import-text':
      state.drafts.importText = target.value;
      return;
    case 'plugin-install': {
      const d = state.drafts.pluginInstall;
      if (d && target.dataset.field) {
        const prevPath = d.path;
        d[target.dataset.field] = target.value;
        if (d.error) d.error = '';
        if (target.dataset.field === 'path' && target.value !== prevPath) {
          d.preflight = null;
          d.preflightPath = '';
        }
      }
      return;
    }
    case 'plugin-config': {
      const d = state.drafts.pluginConfig;
      if (d && target.dataset.field) {
        if (!d.values) d.values = {};
        d.values[target.dataset.field] = target.value;
        if (d.error) d.error = '';
      }
      return;
    }
    case 'plugin-config-json': {
      const d = state.drafts.pluginConfig;
      if (d) {
        d.jsonText = target.value;
        if (d.error) d.error = '';
      }
      return;
    }
    default:
      return;
  }
}

async function handleChange(e) {
  const target = e.target;
  if (!target) return;
  if (target.id === 'file-input') {
    const files = Array.from(target.files || []);
    const wsId = pendingUploadTarget || resolveWorkspaceForFiles()?.id || state.activeWorkspaceId;
    pendingUploadTarget = null;
    try {
      target.value = '';
    } catch {
      /* ignore */
    }
    if (files.length) await addFilesToWorkspace(files, wsId);
    return;
  }
  if (target.id === 'backup-file-input') {
    const file = target.files && target.files[0];
    try {
      target.value = '';
    } catch {
      /* ignore */
    }
    if (!file) return;
    let text = '';
    try {
      text = await readFileText(file);
    } catch {
      showToast('读取备份文件失败', 'error');
      return;
    }
    applyBackupImport(text);
    return;
  }
  if (target.id === 'bg-hex-input') {
    applyBgHexInput();
    return;
  }
  const ds = target.dataset || {};
  if (ds.change === 'toggle-skill') {
    const sk = state.skills.find((s) => s.id === ds.id);
    if (sk) {
      sk.enabled = !!target.checked;
      scheduleRender({ immediate: true });
    }
    return;
  }
  if (ds.change === 'builtin-plugin-toggle') {
    const which = String(ds.plugin || target.closest?.('[data-native-plugin]')?.dataset?.nativePlugin || 'browser');
    const meta = {
      browser: { key: 'enableBrowser', label: '内置无头浏览器' },
      computer: { key: 'enableComputer', label: 'Rust 电脑操作' },
      diagnose: { key: 'enableDiagnoseFix', label: 'Rust 诊断修复' },
    }[which];
    if (meta) {
      state.settings[meta.key] = !!target.checked;
      scheduleRender({ immediate: true });
      showToast(target.checked ? `已启用${meta.label}` : `已停用${meta.label}`, 'success', 2200);
    }
    return;
  }
  if (ds.change === 'plugin-toggle') {
    await setPluginEnabled(ds.id, !!target.checked);
    const p = (state.plugins || []).find((x) => x.id === ds.id);
    if (p && target.checked && p.status === 'error') showToast(`插件加载失败：${p.error || '请检查入口文件'}`, 'error', 4000);
    else if (p && target.checked && p.status === 'active') showToast(`已启用插件「${p.name || p.id}」`, 'success', 2200);
    return;
  }
  if (ds.change === 'plugin-config-bool') {
    const d = state.drafts.pluginConfig;
    if (d) {
      if (!d.values) d.values = {};
      d.values[ds.field] = !!target.checked;
      if (d.error) d.error = '';
    }
    return;
  }
  if (ds.change === 'plugin-config-field') {
    const d = state.drafts.pluginConfig;
    if (d) {
      if (!d.values) d.values = {};
      const raw = target.value;
      d.values[ds.field] = ds.type === 'number' && raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : raw;
      if (d.error) d.error = '';
    }
    return;
  }
  if (ds.change === 'plugin-config-number') {
    const d = state.drafts.pluginConfig;
    if (d) {
      if (!d.values) d.values = {};
      d.values[ds.field] = target.value;
    }
    return;
  }
  if (ds.change === 'hero-workspace') {
    const id = target.value;
    if (state.workspaces.find((w) => w.id === id)) {
      state.activeWorkspaceId = id;
      if (!state.expandedWorkspaceIds.includes(id)) state.expandedWorkspaceIds.push(id);
      scheduleRender({ immediate: true });
    }
    return;
  }
  if (ds.change === 'github-sort') {
    state.github.sort = target.value;
    if (state.github.results !== null || String(state.github.query || '').trim()) await runGithubSearch(1);
    else scheduleRender({ immediate: true });
    return;
  }
  if (ds.change === 'settings-provider') {
    onSettingsProviderChange(target.value);
    return;
  }
  if (ds.change === 'settings-check') {
    const d = state.drafts.settings;
    if (!d) return;
    d[ds.field] = !!target.checked;
    return;
  }
  if (ds.change === 'subagent-check') {
    state.drafts.subagent[ds.field] = !!target.checked;
    return;
  }
  if (ds.input === 'settings') {
    applySettingsField(target);
    return;
  }
}

function handleKeydown(e) {
  const target = e.target;
  if (!target || !target.dataset) return;
  if (target.id === 'bg-wheel') {
    nudgeBgWheel(e);
    return;
  }
  if (target.id === 'bg-hex-input' && e.key === 'Enter') {
    e.preventDefault();
    applyBgHexInput();
    target.blur();
    return;
  }
  // generic Enter-to-submit fields
  if (e.key === 'Enter' && target.dataset.key) {
    e.preventDefault();
    const key = target.dataset.key;
    if (key === 'github-search') runGithubSearch(1);
    else if (key === 'rename-save') saveRename();
    else if (key === 'plugin-install-submit') submitPluginInstall();
    return;
  }
  if (target.id !== 'composer-input') return;
  const kind = target.dataset.input;
  if (kind !== 'hero' && kind !== 'chat') return;
  if (e.isComposing || e.keyCode === 229) return;
  const draft = kind === 'hero' ? state.heroDraft || '' : getActiveSession()?.draft || '';
  const slash = computeSlash(draft, state.skills, state.ui.slash.index, state.ui.slash.dismissed);
  if (slash.open) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveSlashIndex(1);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveSlashIndex(-1);
      return;
    }
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
      e.preventDefault();
      const item = slash.items[slash.index];
      if (item) applySlashCommand(item.command);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      state.ui.slash.dismissed = true;
      refreshSlashMenu(target);
      return;
    }
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    if (kind === 'hero') sendFromHero();
    else sendFromChat();
  }
}

/* ------------------------------ Global listeners ----------------------------- */

function onGlobalKeydown(e) {
  if ((e.ctrlKey || e.metaKey) && String(e.key || '').toLowerCase() === 'k') {
    e.preventDefault();
    goNewSession();
    return;
  }
  if (e.key === 'Escape') {
    if (state.drafts?.settings?._providerOpen) {
      e.preventDefault();
      state.drafts.settings._providerOpen = false;
      scheduleRender({ immediate: true });
      return;
    }
    if (state.ui.modelMenu?.open) {
      e.preventDefault();
      state.ui.modelMenu.open = false;
      scheduleRender({ immediate: true });
      return;
    }
    if (state.ui.modal) {
      e.preventDefault();
      closeModal();
      return;
    }
    if (state.ui.permissionMenuOpen) {
      e.preventDefault();
      state.ui.permissionMenuOpen = false;
      scheduleRender({ immediate: true });
      return;
    }
    if (state.ui.modeMenuOpen) {
      e.preventDefault();
      state.ui.modeMenuOpen = false;
      scheduleRender({ immediate: true });
      return;
    }
    if (state.ui.heroWsOpen) {
      e.preventDefault();
      state.ui.heroWsOpen = false;
      scheduleRender({ immediate: true });
      return;
    }
    if (state.ui.sidebarOpen) {
      state.ui.sidebarOpen = false;
      scheduleRender({ immediate: true });
    }
  }
}

function postDesktopWindowMessage(payload) {
  try {
    const webview = typeof window !== 'undefined' && window.chrome ? window.chrome.webview : null;
    if (webview && typeof webview.postMessage === 'function') webview.postMessage(JSON.stringify(payload));
  } catch {
    /* ignore */
  }
}

function onDesktopResizeMouseDown(e) {
  if (e.button !== 0) return;
  if (!document.documentElement || !document.documentElement.classList.contains('desktop-window')) return;
  if (document.documentElement.classList.contains('window-maximized')) return;
  const handle = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-resize]') : null;
  if (!handle) return;
  e.preventDefault();
  postDesktopWindowMessage({ type: 'window-resize', edge: handle.dataset.resize || '' });
}

function onDesktopTitlebarMouseDown(e) {
  if (e.button !== 0) return;
  if (!document.documentElement || !document.documentElement.classList.contains('desktop-window')) return;
  const drag = e.target && typeof e.target.closest === 'function' ? e.target.closest('.win-drag') : null;
  if (!drag) return;
  e.preventDefault();
  if (e.detail >= 2) {
    postDesktopWindowMessage({ type: 'window-control', action: 'maximize' });
    return;
  }
  postDesktopWindowMessage({ type: 'window-drag' });
}

function onDesktopTitlebarDoubleClick(e) {
  if (!document.documentElement || !document.documentElement.classList.contains('desktop-window')) return;
  const drag = e.target && typeof e.target.closest === 'function' ? e.target.closest('.win-drag') : null;
  if (!drag) return;
  e.preventDefault();
  postDesktopWindowMessage({ type: 'window-control', action: 'maximize' });
}

function onDragOver(e) {
  if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
    e.preventDefault();
  }
}

function onDrop(e) {
  if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
  e.preventDefault();
  addFilesToWorkspace(e.dataTransfer.files, resolveWorkspaceForFiles()?.id || state.activeWorkspaceId);
}

function onWindowDrop(e) {
  if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) e.preventDefault();
}

// Keep the native WebView2/Chromium context menu only where text editing or message
// reading makes Cut/Copy/Paste/Select All useful; suppress browser chrome actions elsewhere.
function onNativeContextMenu(e) {
  const target = e.target && typeof e.target.closest === 'function' ? e.target : null;
  if (!target) return;
  if (target.closest('textarea, input, [contenteditable="true"]')) return;
  const messageText = target.closest('.user-bubble, .msg-content, .msg-error, .reasoning-body, .tool-body, .md-pre, .md-code, .user-quote');
  if (!messageText) { e.preventDefault(); return; }
  // Reading surfaces get the native Copy/Select All menu. If no text is selected yet,
  // select the clicked block so WebView2 renders the text menu (with 复制) instead of
  // the browser page menu (返回/刷新/打印).
  const sel = window.getSelection && window.getSelection();
  if (sel && (sel.isCollapsed || !sel.anchorNode || !messageText.contains(sel.anchorNode))) {
    const block = target.closest('p, li, pre, code, h1, h2, h3, h4, blockquote') || messageText;
    const range = document.createRange();
    range.selectNodeContents(block.closest('.md-pre, .md-code, .user-bubble, .msg-content, .msg-error, .reasoning-body, .tool-body, .user-quote') || block);
    sel.removeAllRanges();
    sel.addRange(range);
  }
}

/* ----------------------------------- Mount ---------------------------------- */

export function mount(appEl, modalEl, toastEl) {
  appRoot = appEl;
  modalRoot = modalEl;
  toastRoot = toastEl;
  if (!appRoot) throw new Error('mount: 缺少 #app 容器');
  appRoot.addEventListener('click', handleClick);
  appRoot.addEventListener('input', handleInput);
  appRoot.addEventListener('change', handleChange);
  appRoot.addEventListener('keydown', handleKeydown);
  appRoot.addEventListener('scroll', (e) => {
    const target = e.target;
    if (target && target.id === 'chat-timeline-scroller') {
      const rail = document.getElementById('chat-timeline');
      if (rail) updateTimelineScroller(rail);
      return;
    }
    if (!target || target.id === 'chat-scroll') syncChatTimeline();
  }, true);
  appRoot.addEventListener('mouseover', onTimelinePointerOver);
  appRoot.addEventListener('mouseout', onTimelinePointerOut);
  appRoot.addEventListener('mousedown', onDesktopTitlebarMouseDown);
  appRoot.addEventListener('dblclick', onDesktopTitlebarDoubleClick);
  appRoot.addEventListener('mousedown', onDesktopResizeMouseDown);
  appRoot.addEventListener('focusin', onTimelineFocusIn);
  appRoot.addEventListener('focusout', onTimelineFocusOut);
  appRoot.addEventListener('dragover', onDragOver);
  appRoot.addEventListener('drop', onDrop);
  if (modalRoot) {
    modalRoot.addEventListener('click', handleClick);
    modalRoot.addEventListener('input', handleInput);
    modalRoot.addEventListener('change', handleChange);
    modalRoot.addEventListener('keydown', handleKeydown);
    modalRoot.addEventListener('pointerdown', onBgWheelDown);
    modalRoot.addEventListener('mousedown', onBgWheelDown);
  }
  if (!globalListenersBound) {
    globalListenersBound = true;
    document.addEventListener('keydown', onGlobalKeydown);
    document.addEventListener('contextmenu', onNativeContextMenu);
    window.addEventListener('resize', () => syncChatTimeline());
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('drop', onWindowDrop);
    window.addEventListener('pointermove', onBgWheelMove);
    window.addEventListener('mousemove', onBgWheelMove);
    window.addEventListener('pointerup', onBgWheelUp);
    window.addEventListener('mouseup', onBgWheelUp);
    window.addEventListener('pointercancel', onBgWheelUp);
  }
  setSubagentUpdateHook(() => scheduleRender());
  setPluginUpdateHook(() => scheduleRender());
  setRunCenterUpdateHook(() => scheduleRender());
  setRunCenterNotify((message, type, ms) => showToast(message, type, ms));
  setMcpUpdateHook(() => scheduleRender());
  setMcpNotify((message, type, ms) => showToast(message, type, ms));
  renderAll({ forceScroll: false });
  // Load plugin slots and active plugins after first paint; failures are non-fatal.
  void initPluginsOnBoot();
  void initRunCenterOnBoot();
  initMcpOnBoot();
  try {
    if (isLocal() && state.settings.apiKey && catalogNeedsRefresh()) {
      setTimeout(() => {
        try {
          if (!state.generating.active && !state.ui.modal && !modelRefreshPromise && catalogNeedsRefresh()) void refreshModelCatalog();
        } catch {
          /* ignore background refresh errors */
        }
      }, 650);
    }
  } catch {
    /* ignore */
  }
  return {
    render: renderAll,
    scheduleRender,
    destroy() {
      setSubagentUpdateHook(null);
      setRunCenterUpdateHook(null);
      setRunCenterNotify(null);
      setMcpUpdateHook(null);
      setMcpNotify(null);
    },
  };
}

export const appActions = {
  goNewSession,
  goView,
  openSettings,
  closeModal,
  scheduleRender,
  showToast,
  pinToConversation,
  applyBackupImport,
  buildBackupData,
  resetAllData,
  refreshRunCenter,
  handleRunCenterAction,
};