import {
  state,
  PROVIDERS,
  WORKBENCH_PROVIDER_IDS,
  availableProviderIds,
  getProvider,
  getActiveSession,
  getActiveWorkspace,
  getWorkspaceForSession,
  sessionsForWorkspace,
  archivedSessionsSorted,
  archivedSessionCount,
  providerReady,
  settingsCatalogKey,
  modelDisplayName,
  modelMenuName,
  modelDateBadge,
  REASONING_LEVELS,
  normalizeReasoningEffort,
  reasoningLabel,
  RESPONSE_STYLES,
  normalizeResponseStyle,
  statusLabel,
  CONTEXT_OPTIONS,
  HERO_SUGGESTIONS,
  fmtTokens,
  fmtCompact,
  fmtBytes,
  fmtDuration,
  fmtRelative,
  fmtDateTime,
  fmtDate,
  fmtTime,
  todayLabel,
  getSessionPermissionMode,
  getGenerationForSession,
  isGeneratingSession,
  APP_NAME,
} from './state.js';
import { runtime, isLocal } from './bridge.js';
import { icon, brandMark } from './icons.js';
import { renderMarkdown, escapeHtml as esc, escapeAttr as attr } from './markdown.js';
import { sessionContextState, getCompressionState } from './agent.js';
import { subagentStatusLabel, subagentDuration, runningSubagentCount } from './subagents.js';
import {
  activePluginCount,
  pluginRuntimeStats,
  pluginCommandList,
  pluginInputActionSlots,
  pluginPanelSlots,
  pluginSettingsSlots,
  pluginRendererForTool,
  renderPluginSlot,
  getPluginSlotData,
  rememberPluginToolValue,
  pluginPreflightText,
  pluginIncompatibilityIssues,
} from './plugins.js';
import {
  PERMISSION_MODES,
  permissionInfo,
  permissionCapabilities,
  defaultablePermissionModes,
  normalizePermissionMode,
} from './permissions.js';
import { CHAT_MODES, modeInfo, chatModeCapabilities } from './modes.js';
import { renderMcpPanel } from './mcp.js';
import {
  BG_PRESETS,
  bgWheelPoint,
  clampBgBubbleTint,
  clampBgDialogTint,
  clampBgIntensity,
  computeBackgroundTheme,
  findBgPreset,
  normalizeBgColor,
} from './theme.js';
import { renderRunCenterView, runCenterActiveCount, runCenterJobCount } from './run-center.js';

const mdCache = new Map();

function mdCached(key, content) {
  const s = String(content ?? '');
  const hit = mdCache.get(key);
  if (hit && hit.content === s) return hit.html;
  const html = renderMarkdown(s);
  mdCache.set(key, { content: s, html });
  if (mdCache.size > 180) {
    const first = mdCache.keys().next().value;
    mdCache.delete(first);
  }
  return html;
}

function clip(s, n) {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function statusClass(settings = state.settings) {
  if (!providerReady(settings)) return 'off';
  if (settings.apiStatus === 'verified') return 'ok';
  if (settings.apiStatus === 'error') return 'err';
  return 'warn';
}

function activeSessionOrNull() {
  return getActiveSession();
}

export function computeSlash(draft, skills, index = 0, dismissed = false) {
  const m = String(draft || '').match(/^\/([a-zA-Z0-9_-]*)$/);
  if (!m || dismissed) return { open: false, items: [], index: 0, query: '' };
  const q = m[1].toLowerCase();
  const skillItems = (skills || []).filter((s) => s.enabled && (s.command.startsWith(q) || s.name.toLowerCase().includes(q)));
  const commandItems = pluginCommandList()
    .filter((c) => c.name.startsWith(q) || String(c.title || '').toLowerCase().includes(q))
    .map((c) => ({
      command: c.name,
      name: c.title || c.name,
      description: c.description || `插件「${c.pluginName}」提供的命令`,
      icon: c.icon || 'terminal',
      isPluginCommand: true,
      pluginId: c.pluginId,
      pluginName: c.pluginName,
    }));
  const items = [...commandItems, ...skillItems].slice(0, 8);
  return { open: items.length > 0, items, index: Math.min(Math.max(0, index), Math.max(0, items.length - 1)), query: q };
}

/* ---------------------------------- Sidebar --------------------------------- */

function renderSidebar() {
  const ui = state.ui;
  const settings = state.settings;
  const view = state.view;
  const activeRc = runCenterActiveCount();
  const navItems = [
    { view: 'plugins', icon: 'puzzle', label: '插件', count: activePluginCount() },
    { view: 'subagents', icon: 'bot', label: '子智能体', count: runningSubagentCount() || state.subagents.length, live: runningSubagentCount() > 0 },
    { view: 'runCenter', icon: 'terminal', label: '运行中心', count: activeRc > 0 ? activeRc : runCenterJobCount(), live: activeRc > 0 },
    { view: 'github', icon: 'github', label: 'GitHub 探索' },
    { view: 'tasks', icon: 'bolt', label: '快捷任务' },
  ];
  const workspacesHtml = state.workspaces
    .map((w) => {
      const sessions = sessionsForWorkspace(w.id);
      const expanded = state.expandedWorkspaceIds.includes(w.id);
      const isActive = state.activeWorkspaceId === w.id;
      const editing = view === 'workspace' && (ui.workspaceEditId || state.activeWorkspaceId) === w.id;
      const sessionsHtml = sessions.length
        ? sessions
            .map((s) => {
              const active = view === 'chat' && state.activeSessionId === s.id;
              const running = isGeneratingSession(s.id);
              return `<div class="session-row ${active ? 'active' : ''}${running ? ' is-running' : ''}" data-action="open-session" data-id="${attr(s.id)}" role="button" tabindex="0">
                ${running ? `<span class="session-running" title="后台生成中" aria-label="后台生成中"><span class="spinner-dot sm"></span></span>` : icon('message', 15)}
                <span class="session-title" title="${attr(s.title)}">${esc(s.title)}</span>
                <button type="button" class="icon-btn xs session-archive" data-action="archive-session" data-id="${attr(s.id)}" title="归档会话" aria-label="归档会话">${icon('archive', 13)}</button>
                <button type="button" class="icon-btn xs session-del" data-action="delete-session-confirm" data-id="${attr(s.id)}" title="删除会话" aria-label="删除会话">${icon('trash', 13)}</button>
              </div>`;
            })
            .join('')
        : `<div class="ws-empty">暂无会话</div>`;
      return `<div class="ws-group ${isActive ? 'is-active' : ''} ${editing ? 'is-editing' : ''}">
        <div class="ws-row ${isActive ? 'active' : ''}" data-action="toggle-workspace" data-id="${attr(w.id)}">
          <span class="ws-chevron">${icon(expanded ? 'chevronDown' : 'chevronRight', 14)}</span>
          ${icon('folder', 16)}
          <button type="button" class="ws-name-btn" data-action="open-workspace" data-id="${attr(w.id)}" title="管理此工作区">${esc(w.name)}</button>
          <span class="ws-count">${sessions.length}</span>
          <button type="button" class="icon-btn xs ws-del" data-action="workspace-delete-confirm" data-id="${attr(w.id)}" title="删除工作区">${icon('trash', 13)}</button>
          <button type="button" class="icon-btn xs ws-add-chat" data-action="new-session-in-workspace" data-id="${attr(w.id)}" title="在此工作区新建会话">${icon('plus', 13)}</button>
        </div>
        ${expanded ? `<div class="ws-sessions">${sessionsHtml}<div class="ws-desc">${esc(clip(w.description || '未填写描述', 42))}</div></div>` : ''}
      </div>`;
    })
    .join('');

  return `<aside class="sidebar" id="sidebar" aria-label="导航">
    <div class="sidebar-head">
      <button type="button" class="brand" data-action="go-home" title="回到首页">
        ${brandMark(30)}
        <span class="brand-word">${APP_NAME}</span>
      </button>
      <button type="button" class="icon-btn sm sidebar-collapse-btn" data-action="toggle-sidebar-collapse" title="收起侧栏" aria-label="收起侧栏">${icon('sidebar', 17)}</button>
      </div>
    <button type="button" class="btn new-chat-btn" data-action="new-session">${icon('plus', 17)} <span>新会话</span> <kbd>Ctrl K</kbd></button>
    <nav class="side-nav">
      <div class="side-section-label">工作台</div>
      ${navItems
        .map(
          (it) => `<button type="button" class="side-item ${view === it.view ? 'active' : ''}" data-action="go-view" data-view="${it.view}">
            ${icon(it.icon, 17)}<span class="side-label">${it.label}</span>
            ${it.count !== undefined ? `<span class="side-count ${it.live ? 'live' : ''}">${it.count}</span>` : ''}
          </button>`,
        )
        .join('')}
    </nav>
    <div class="side-workspaces">
      <div class="side-section-head">
        <span class="side-section-label">工作区</span>
        <button type="button" class="icon-btn xs" data-action="workspace-new-open" title="新建工作区">${icon('plus', 15)}</button>
      </div>
      <div class="workspace-list">${workspacesHtml}</div>
    </div>
    <div class="sidebar-foot">
      <div class="sidebar-foot-row">
        <button type="button" class="conn-card" data-action="open-settings" data-tab="model" title="模型与连接设置">
          <span class="status-dot ${statusClass()}"></span>
          <span class="conn-info">
            <span class="conn-title">${esc(getProvider(settings.provider).name)} · ${esc(settings.model || '未选择模型')}</span>
            <span class="conn-sub">${statusLabel()} · ${isLocal() ? '本机运行' : '豆包工作台'}</span>
          </span>
          ${icon('settings', 17)}
        </button>
        ${bgTriggerButton(settings, 'side-bg-btn', 17)}
      </div>
    </div>
  </aside>`;
}

function bgTriggerButton(settings, cls = 'icon-btn', size = 18) {
  const theme = computeBackgroundTheme(settings);
  return `<button type="button" class="${cls} bg-trigger${theme.active ? ' has-theme' : ''}" data-action="open-bg-studio" title="背景调色器" aria-label="背景调色器"${theme.active ? ` style="--picked:${attr(theme.color)}"` : ''}>${icon('palette', size)}</button>`;
}

/* ---------------------------------- Composer -------------------------------- */

function renderSidebarOpenBtn() {
  const label = state.ui.sidebarCollapsed ? '展开侧栏' : '打开侧栏';
  return `<button type="button" class="icon-btn mobile-menu" data-action="open-sidebar" title="${label}" aria-label="${label}">${icon('menu', 20)}</button>`;
}

function renderDesktopWindowChrome() {
  const svgOpen = '<svg viewBox="0 0 14 14" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';
  return `<div class="win-titlebar">
    <div class="win-drag" aria-hidden="true"></div>
    <div class="win-controls">
      <button type="button" class="win-ctl" data-action="window-minimize" title="最小化" aria-label="最小化">${svgOpen}<path d="M2.5 7h9"/></svg></button>
      <button type="button" class="win-ctl" data-action="window-maximize" title="最大化" aria-label="最大化">${svgOpen}<g class="ico-max"><rect x="2.5" y="2.5" width="9" height="9" rx=".6"/></g><g class="ico-restore"><path d="M4.5 2.5h7v7"/><rect x="2.5" y="4.5" width="7" height="7" rx=".6"/></g></svg></button>
      <button type="button" class="win-ctl win-close" data-action="window-close" title="关闭" aria-label="关闭">${svgOpen}<path d="M2.5 2.5l9 9M11.5 2.5l-9 9"/></svg></button>
    </div>
  </div>
  <div class="win-resizers" aria-hidden="true">
    <div class="win-resizer n" data-resize="top"></div>
    <div class="win-resizer s" data-resize="bottom"></div>
    <div class="win-resizer w" data-resize="left"></div>
    <div class="win-resizer e" data-resize="right"></div>
    <div class="win-resizer nw" data-resize="topLeft"></div>
    <div class="win-resizer ne" data-resize="topRight"></div>
    <div class="win-resizer sw" data-resize="bottomLeft"></div>
    <div class="win-resizer se" data-resize="bottomRight"></div>
  </div>`;
}

function timelinePlain(value, limit = 1200) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return limit > 0 ? clip(text, limit) : text;
}

function buildTimelineTurns(messages) {
  const turns = [];
  let current = null;
  for (const m of messages || []) {
    if (!m || (m.type !== 'user' && m.type !== 'assistant')) continue;
    if (m.type === 'user') {
      current = { id: m.id, user: m, assistant: null };
      turns.push(current);
    } else if (current && !current.assistant) {
      current.assistant = m;
    } else {
      current = { id: m.id, user: null, assistant: m };
      turns.push(current);
      current = null;
    }
  }
  return turns;
}

function renderChatTimeline(session) {
  const turns = buildTimelineTurns(session.messages);
  if (turns.length < 2) return '';
  return `<nav class="chat-timeline" id="chat-timeline" aria-label="消息导航">
    <div class="chat-timeline-scroller" id="chat-timeline-scroller">
      <div class="chat-timeline-marks" style="height:${turns.length * 10 + 2}px">
        ${turns
          .map((turn, i) => {
            const userText = timelinePlain(turn.user?.content);
            const assistantText = timelinePlain(turn.assistant?.content || turn.assistant?.reasoning || '');
            const title = userText || assistantText || `第 ${i + 1} 轮`;
            const body = userText ? assistantText : timelinePlain(turn.assistant?.reasoning || '');
            const label = `跳到第 ${i + 1} 轮${turn.user ? '：' + clip(userText || '用户消息', 28) : ''}`;
            return `<div class="chat-tick-wrap" data-tick-index="${i}" style="top:${1 + i * 10}px">
              <button type="button" class="chat-tick" data-action="jump-message" data-target-id="${attr(turn.id)}" aria-label="${attr(label)}"><span class="chat-tick-bar"></span></button>
              <div class="chat-tick-pop chat-tick-data" hidden>
                <div class="chat-tick-pop-title">${esc(title)}</div>
                <div class="chat-tick-pop-body">${esc(body)}</div>
              </div>
            </div>`;
          })
          .join('')}
      </div>
    </div>
    <div class="chat-tick-pop chat-timeline-preview" id="chat-timeline-preview" role="tooltip" hidden>
      <div class="chat-tick-pop-title"></div>
      <div class="chat-tick-pop-body"></div>
    </div>
  </nav>`;
}

export function renderSlashMenu(slash) {
  if (!slash.open) return '';
  return `<div class="slash-menu" id="slash-menu">
    ${slash.items
      .map(
        (s, i) => `<button type="button" class="slash-item ${i === slash.index ? 'active' : ''}" data-action="apply-slash" data-cmd="${attr(s.command)}"${s.isPluginCommand ? ` data-plugin-cmd="1" data-plugin-id="${attr(s.pluginId || '')}"` : ''}>
          <span class="slash-ic">${icon(s.icon || 'sparkles', 16)}</span>
          <span class="slash-main">
            <span class="slash-name">/${esc(s.command)} <span class="slash-title">${esc(s.name)}</span>${s.isPluginCommand ? `<span class="slash-plugin-tag">插件</span>` : ''}</span>
            <span class="slash-desc">${esc(s.description)}</span>
          </span>
        </button>`,
      )
      .join('')}
    <div class="slash-hint">↑↓ 选择 · Enter 确认 · Esc 关闭</div>
  </div>`;
}

function currentTeamEnabled() {
  if (!state.settings.enableSubagents) return false;
  if (state.view === 'chat' && getActiveSession()) return !!(getActiveSession().tools?.subagents ?? false);
  return !!state.heroTools.subagents;
}

function modelMenuCatalog(settings) {
  if (!providerReady(settings)) return [];
  const key = settingsCatalogKey(settings);
  if (settings.modelCatalogKey === key && Array.isArray(settings.modelCatalog)) return settings.modelCatalog;
  return [];
}

function renderModelMenuMainView(settings) {
  const connected = providerReady(settings);
  const name = connected && settings.model ? modelMenuName(settings.provider, settings.model) : '未接入模型';
  const catalog = modelMenuCatalog(settings);
  const entry = catalog.find((e) => e.id === settings.model) || (connected ? { id: settings.model } : null);
  const badge = connected && settings.model ? modelDateBadge(entry || settings.model) : '';
  const effort = reasoningLabel(settings.reasoningEffort);
  const team = currentTeamEnabled();
  return `<div class="mp-main">
    <button type="button" class="mp-row" data-action="model-menu-view" data-view="models">
      <span class="mp-row-label">模型</span>
      <span class="mp-row-value"><span class="mp-row-main">${esc(name)}</span>${badge ? `<span class="mp-badge">${esc(badge)}</span>` : ''}</span>
      ${icon('chevronRight', 15)}
    </button>
    <button type="button" class="mp-row" data-action="model-menu-view" data-view="reasoning">
      <span class="mp-row-label">推理等级</span>
      <span class="mp-row-value">${esc(effort)}</span>
      ${icon('chevronRight', 15)}
    </button>
    <button type="button" class="mp-row ${settings.enableSubagents ? '' : 'is-disabled'}" data-action="${settings.enableSubagents ? 'model-menu-toggle-team' : 'model-menu-open-team-settings'}">
      <span class="mp-row-label">智能体团队协作</span>
      <span class="mp-row-value ${team ? 'is-on' : ''}">${team ? '开启' : '关闭'}</span>
      ${icon('chevronRight', 15)}
    </button>
  </div>`;
}

function renderModelMenuModelsView(settings) {
  const connected = providerReady(settings);
  const loading = !!state.ui.modelCatalogLoading;
  const error = String(state.ui.modelCatalogError || '');
  const catalog = modelMenuCatalog(settings);
  const currentName = settings.model ? modelDisplayName(settings.provider, settings.model) : '';
  let body = '';
  if (!connected) {
    body = `<div class="mp-empty">
      <span class="mp-empty-ic">${icon('key', 20)}</span>
      <strong>尚未接入模型</strong>
      <p>填写 API Key 并测试连接后，这里会自动显示该 API 返回的可用模型；未接入的服务商不会出现在这个列表里。</p>
      <button type="button" class="btn btn-primary btn-sm" data-action="model-menu-open-settings">前往设置填写 API Key</button>
    </div>`;
  } else if (loading && !catalog.length) {
    body = `<div class="mp-state"><span class="spinner-dot"></span><span>正在从 API 获取最新可用模型…</span></div>`;
  } else if (catalog.length) {
    const createdValues = catalog.map((e) => Number(e.created) || 0);
    const maxCreated = createdValues.length ? Math.max(...createdValues) : 0;
    body = `<div class="mp-model-list">${catalog
      .map((e) => {
        const name = modelDisplayName(settings.provider, e.id);
        const badge = modelDateBadge(e);
        const selected = e.id === settings.model;
        const isLatest = maxCreated > 0 && Number(e.created) === maxCreated;
        return `<button type="button" class="mp-model-row ${selected ? 'active' : ''}" data-action="model-menu-pick" data-model="${attr(e.id)}" title="${attr(e.id)}">
          <span class="mp-model-ic">${icon('sparkles', 15)}</span>
          <span class="mp-model-name">${esc(name)}</span>
          <span class="mp-model-tags">${badge ? `<span class="mp-tag">${esc(badge)}</span>` : ''}${isLatest ? '<span class="mp-tag is-latest">最新</span>' : ''}</span>
          ${selected ? icon('check', 15) : ''}
        </button>`;
      })
      .join('')}</div>
      ${error ? `<div class="mp-inline-err">${icon('alert', 13)}<span>刷新失败，仍显示上次同步的模型：${esc(clip(error, 90))}</span></div>` : ''}`;
  } else if (error && settings.model) {
    const badge = modelDateBadge(settings.model);
    body = `<div class="mp-model-list">
      <button type="button" class="mp-model-row active" data-action="model-menu-pick" data-model="${attr(settings.model)}" title="${attr(settings.model)}">
        <span class="mp-model-ic">${icon('sparkles', 15)}</span>
        <span class="mp-model-name">${esc(currentName)}</span>
        <span class="mp-model-tags">${badge ? `<span class="mp-tag">${esc(badge)}</span>` : ''}</span>
        ${icon('check', 15)}
      </button>
    </div>
    <div class="mp-inline-err">${icon('alert', 13)}<span>获取模型列表失败，仍显示已配置的模型：${esc(clip(error, 90))}</span></div>`;
  } else if (error) {
    body = `<div class="mp-empty">
      <span class="mp-empty-ic err">${icon('alert', 20)}</span>
      <strong>获取模型列表失败</strong>
      <p>${esc(clip(error, 160))}</p>
      <div class="mp-empty-actions">
        <button type="button" class="btn btn-sm" data-action="model-menu-refresh">重试</button>
        <button type="button" class="btn btn-sm" data-action="model-menu-open-settings">检查设置</button>
      </div>
    </div>`;
  } else if (settings.model) {
    const badge = modelDateBadge(settings.model);
    body = `<div class="mp-model-list">
      <button type="button" class="mp-model-row active" data-action="model-menu-pick" data-model="${attr(settings.model)}" title="${attr(settings.model)}">
        <span class="mp-model-ic">${icon('sparkles', 15)}</span>
        <span class="mp-model-name">${esc(currentName)}</span>
        <span class="mp-model-tags">${badge ? `<span class="mp-tag">${esc(badge)}</span>` : ''}</span>
        ${icon('check', 15)}
      </button>
    </div>
    <div class="mp-note">该接口未返回 /models 模型列表，当前显示已配置的模型；可继续手动填写，兼容所有 OpenAI 接口。</div>`;
  } else {
    body = `<div class="mp-empty">
      <span class="mp-empty-ic">${icon('bot', 20)}</span>
      <strong>暂无可用模型</strong>
      <p>此 API 暂未返回模型列表。可在设置中手动填写模型 ID，或点击刷新重试。</p>
      <div class="mp-empty-actions">
        <button type="button" class="btn btn-sm" data-action="model-menu-refresh">刷新</button>
        <button type="button" class="btn btn-primary btn-sm" data-action="model-menu-open-settings">前往设置</button>
      </div>
    </div>`;
  }
  return `<div class="mp-head">
    <button type="button" class="mp-back" data-action="model-menu-view" data-view="main">${icon('chevronLeft', 15)}<span>选择模型</span></button>
    <div class="mp-head-actions">
      ${catalog.length ? `<span class="mp-count">API 可用 ${catalog.length}</span>` : ''}
      <button type="button" class="mp-icon-btn ${loading ? 'is-spinning' : ''}" data-action="model-menu-refresh" title="刷新可用模型" aria-label="刷新可用模型" ${loading ? 'disabled' : ''}>${icon('refresh', 14)}</button>
    </div>
  </div>
  <div class="mp-scroll">${body}</div>
  <div class="mp-foot">
    <button type="button" class="mp-row mp-row-foot" data-action="model-menu-view" data-view="reasoning">
      <span class="mp-row-label">推理强度</span>
      <span class="mp-row-value">${esc(reasoningLabel(settings.reasoningEffort))}</span>
      ${icon('chevronRight', 15)}
    </button>
  </div>`;
}

function renderModelMenuReasoningView(settings) {
  const current = normalizeReasoningEffort(settings.reasoningEffort);
  const backView = state.ui.modelMenu?.from === 'models' ? 'models' : 'main';
  return `<div class="mp-head">
    <button type="button" class="mp-back" data-action="model-menu-view" data-view="${backView}">${icon('chevronLeft', 15)}<span>推理等级</span></button>
  </div>
  <div class="mp-scroll">
    <div class="mp-reason-list">${REASONING_LEVELS.map(
      (x) => `<button type="button" class="mp-reason-row ${current === x.value ? 'active' : ''}" data-action="model-menu-reasoning" data-value="${attr(x.value)}">
        <span class="mp-reason-text"><strong>${esc(x.label)}</strong><small>${esc(x.desc)}</small></span>
        ${current === x.value ? icon('check', 15) : ''}
      </button>`,
    ).join('')}</div>
  </div>
  <div class="mp-note mp-note-foot">推理强度会以 reasoning_effort 参数发送；接口不支持时会自动去掉该参数重试，不影响正常对话。</div>`;
}

function renderPermissionPicker(session = null, { disabled = false } = {}) {
  const mode = normalizePermissionMode(getSessionPermissionMode(session));
  const info = permissionInfo(mode);
  const permCaps = permissionCapabilities(mode);
  const open = !!state.ui.permissionMenuOpen && !disabled;
  const options = PERMISSION_MODES.map((m) => {
    const active = m.id === mode;
    return `<button type="button" role="option" aria-selected="${active ? 'true' : 'false'}" class="perm-opt perm-opt-${m.id}${active ? ' active' : ''}" data-action="pick-permission" data-mode="${m.id}" title="${attr(m.desc)}">
      <span class="perm-opt-ic">${icon(m.icon, 16)}</span>
      <span class="perm-opt-label">${esc(m.label)}</span>
      ${m.badge ? `<span class="perm-badge">${esc(m.badge)}</span>` : ''}
      <span class="perm-opt-check">${active ? icon('check', 15) : ''}</span>
    </button>`;
  }).join('');
  return `<div class="perm-picker perm-picker-${mode}${open ? ' open' : ''}">
    <button type="button" class="perm-btn" data-action="toggle-permission-menu" aria-haspopup="listbox" aria-expanded="${open ? 'true' : 'false'}" title="当前权限：${attr(info.label)}。${disabled ? '生成过程中不可切换权限' : '点击切换权限模式'}" ${disabled ? 'disabled' : ''}>
      ${icon(info.icon, 14)}
      <span class="perm-btn-label">${esc(info.label)}</span>
      ${info.badge ? `<span class="perm-badge">${esc(info.badge)}</span>` : ''}
      ${icon('chevronDown', 12, 'perm-chev')}
    </button>
    ${
      open
        ? `<div class="perm-menu" role="listbox" aria-label="权限模式">
            <div class="perm-menu-head"><span>权限模式</span><span class="perm-menu-sub">会话级</span></div>
            <div class="perm-menu-list">${options}</div>
            <div class="perm-menu-note">${esc(info.desc)}</div>
            <div class="perm-menu-foot">${isLocal() ? `${esc(info.foot || info.desc)}${permCaps.subagents ? ' · 子智能体继承当前权限' : ''}` : '工作台版仅控制 GitHub / 子智能体 · 本地文件需桌面版'}</div>
          </div>`
        : ''
    }
  </div>`;
}

function renderToolChip({ target, tool, capAllowed, enabled, settingsEnabled, settingsTitle, iconName, label, disabled }) {
  const on = !!capAllowed && !!enabled && !!settingsEnabled;
  let title = '';
  let extraDisabled = disabled ? ' disabled' : '';
  if (!capAllowed) {
    title = '当前权限或会话模式不允许调用此工具';
    extraDisabled = ' disabled';
  } else if (!settingsEnabled) {
    title = settingsTitle;
    extraDisabled = ' disabled';
  }
  return `<button type="button" class="tool-chip${on ? ' on' : ''}${capAllowed ? '' : ' chip-blocked'}" data-action="${target === 'hero' ? 'toggle-hero-tool' : 'toggle-session-tool'}" data-tool="${tool}"${extraDisabled}${title ? ` title="${attr(title)}"` : ''}>${icon(iconName, 14)} ${esc(label)}</button>`;
}

function renderModelPicker() {
  const settings = state.settings;
  const menu = state.ui.modelMenu || { open: false, view: 'main', from: 'main' };
  const connected = providerReady(settings);
  const name = connected && settings.model ? modelDisplayName(settings.provider, settings.model) : '未接入模型';
  const catalog = modelMenuCatalog(settings);
  const entry = catalog.find((e) => e.id === settings.model) || (connected && settings.model ? { id: settings.model } : null);
  const badge = connected && settings.model && entry ? modelDateBadge(entry) : '';
  const effort = normalizeReasoningEffort(settings.reasoningEffort);
  const effortText = reasoningLabel(effort);
  let body = '';
  if (menu.view === 'models') body = renderModelMenuModelsView(settings);
  else if (menu.view === 'reasoning') body = renderModelMenuReasoningView(settings);
  else body = renderModelMenuMainView(settings);
  return `<div class="model-picker ${menu.open ? 'open' : ''}">
    <button type="button" class="model-pill" data-action="toggle-model-menu" aria-haspopup="dialog" aria-expanded="${menu.open ? 'true' : 'false'}" title="切换模型、推理等级与智能体团队协作">
      ${icon('cpu', 14)}
      <span class="model-pill-name">${esc(name)}</span>
      ${badge ? `<span class="model-pill-tag">${esc(badge)} 更新</span>` : ''}
      ${effort !== 'auto' ? `<span class="model-pill-effort">${esc(effortText)}</span>` : ''}
      ${icon(menu.open ? 'chevronDown' : 'chevronUp', 13)}
    </button>
    ${menu.open ? `<div class="model-popover" role="dialog" aria-label="模型与推理设置">${body}</div>` : ''}
  </div>`;
}

function renderModePicker(currentMode) {
  const current = modeInfo(currentMode);
  const open = !!state.ui.modeMenuOpen;
  const option = (m) => {
    const active = m.id === current.id;
    return `<button type="button" role="option" aria-selected="${active ? 'true' : 'false'}" class="mode-option ${active ? 'active' : ''}" data-action="pick-mode" data-mode="${attr(m.id)}">
      <span class="mode-option-text"><strong>${esc(m.label)}</strong><small>${esc(m.desc)}</small></span>
      ${active ? icon('check', 15) : ''}
    </button>`;
  };
  return `<div class="mode-picker ${open ? 'open' : ''}">
    <button type="button" class="mode-picker-btn" data-action="toggle-mode-menu" aria-haspopup="listbox" aria-expanded="${open ? 'true' : 'false'}" title="选择本次新会话模式">
      ${icon(current.icon, 15)}
      <span class="mode-picker-name">${esc(current.label)}</span>
      ${icon('chevronDown', 14, 'mode-picker-chevron')}
    </button>
    ${
      open
        ? `<div class="mode-menu" role="listbox" aria-label="选择会话模式">
            ${CHAT_MODES.map(option).join('')}
          </div>`
        : ''
    }
  </div>`;
}

export const COMPOSER_MODES = [
  { id: 'plan', label: '计划', icon: 'list', desc: '描述你的任务，执行前会先输出计划', placeholder: '描述你的任务，执行前会先输出计划…' },
  { id: 'goal', label: '目标', icon: 'target', desc: '描述你的目标，成果定义越清晰效果越好', placeholder: '描述你的目标，成果定义越清晰效果越好…' },
];

export function composerModeMeta(mode) {
  return COMPOSER_MODES.find((m) => m.id === mode) || null;
}

function renderComposerPlus(surface, { disabled = false } = {}) {
  const open = !!state.ui.composerPlusOpen && state.ui.composerPlusSurface === surface;
  return `<div class="composer-plus ${open ? 'open' : ''}">
    <button type="button" class="composer-plus-btn" data-action="toggle-composer-plus" data-surface="${surface}" aria-haspopup="menu" aria-expanded="${open ? 'true' : 'false'}" title="${disabled ? '当前会话生成中，完成或停止后可发送计划或目标' : '计划 / 目标'}" aria-label="计划 / 目标" ${disabled ? 'disabled' : ''}>${icon('plus', 16)}</button>
    ${
      open && !disabled
        ? `<div class="composer-plus-menu" role="menu" aria-label="选择发送给 AI 的运行时模式">
            <div class="composer-plus-head">发送给 AI</div>
            ${COMPOSER_MODES.map(
              (m) => `<button type="button" role="menuitem" class="composer-plus-item" data-action="pick-composer-mode" data-surface="${surface}" data-mode="${m.id}">
                <span class="composer-plus-ic">${icon(m.icon, 15)}</span>
                <span class="composer-plus-text"><strong>${m.label}</strong><small>${m.desc}</small></span>
              </button>`,
            ).join('')}
          </div>`
        : ''
    }
  </div>`;
}

function renderComposerModeDraft(mode, surface) {
  const meta = composerModeMeta(mode);
  if (!meta) return '';
  return `<div class="runtime-mode-draft" data-mode="${meta.id}">
    <span class="runtime-mode-ic">${icon(meta.icon, 14)}</span>
    <span class="runtime-mode-copy"><strong>${meta.label}</strong><small>${meta.desc}</small></span>
    <button type="button" class="icon-btn xs" data-action="clear-composer-mode" data-surface="${surface}" title="取消${meta.label}模式" aria-label="取消${meta.label}模式">${icon('x', 12)}</button>
  </div>`;
}

function renderRuntimeBindings(session) {
  if (!session) return '';
  const chips = [];
  if (session.planCanvasId) {
    const title = session.planCanvasTitle || session.planCanvasId;
    chips.push(`<span class="runtime-bind-chip" title="已绑定计划：${attr(title)}">${icon('list', 12)}<span class="rb-label">计划</span><strong>${esc(clip(title, 32))}</strong><button type="button" data-action="clear-session-plan" title="解除计划绑定" aria-label="解除计划绑定">${icon('x', 11)}</button></span>`);
  }
  if (session.goal && String(session.goal.text || '').trim()) {
    const goalText = String(session.goal.text).trim();
    chips.push(`<span class="runtime-bind-chip" title="当前会话目标：${attr(goalText)}">${icon('target', 12)}<span class="rb-label">目标</span><strong>${esc(clip(goalText, 40))}</strong><button type="button" data-action="clear-session-goal" title="解除目标绑定" aria-label="解除目标绑定">${icon('x', 11)}</button></span>`);
  }
  return chips.length ? `<div class="runtime-bind-row">${chips.join('')}</div>` : '';
}

function renderPlanCard(msg) {
  const pc = msg?.planCard;
  if (!pc || !pc.id) return '';
  return `<div class="runtime-plan-card">
    <span class="runtime-plan-ic">${icon('list', 14)}</span>
    <span class="runtime-plan-main">
      <span class="runtime-plan-kicker">计划已绑定当前会话 · v${Math.max(1, Number(pc.version) || 1)}</span>
      <strong>${esc(pc.title || '当前会话计划')}</strong>
    </span>
  </div>`;
}

function renderPluginInputActionButtons() {
  const actions = pluginInputActionSlots();
  if (!actions.length) return '';
  return actions
    .map(
      (a) =>
        `<button type="button" class="ghost-chip plugin-input-action" data-action="plugin-input-action" data-plugin-id="${attr(a.pluginId)}" data-slot-id="${attr(a.id)}" title="${attr(`插件「${a.pluginName}」提供的输入区动作`)}">${icon(a.icon || 'puzzle', 14)} ${esc(a.title || a.id)}</button>`,
    )
    .join('');
}

function renderHeroComposer() {
  const settings = state.settings;
  const draft = state.heroDraft || '';
  const draftMode = composerModeMeta(state.heroComposerMode);
  const slash = computeSlash(draft, state.skills, state.ui.slash.index, state.ui.slash.dismissed);
  const ws = getActiveWorkspace();
  const canSend = !!draft.trim();
  const busy = false;
  const permMode = normalizePermissionMode(getSessionPermissionMode(null));
  const caps = permissionCapabilities(permMode);
  const modeCaps = chatModeCapabilities(state.heroMode);
  return `<div class="composer hero-composer">
    <div class="composer-toolbar hero-toolbar">
      <div class="ws-picker ${state.ui.heroWsOpen ? 'open' : ''}">
        <button type="button" class="ws-picker-btn" data-action="toggle-hero-ws" aria-haspopup="listbox" aria-expanded="${state.ui.heroWsOpen ? 'true' : 'false'}" aria-label="选择会话所属工作区">
          ${icon('folder', 15)}
          <span class="ws-picker-name">${esc(ws.name)}</span>
          ${icon('chevronDown', 14, 'ws-picker-chevron')}
        </button>
        ${
          state.ui.heroWsOpen
            ? `<div class="ws-menu" role="listbox" aria-label="选择会话所属工作区">
                ${state.workspaces
                  .map(
                    (w) => `<button type="button" role="option" aria-selected="${w.id === state.activeWorkspaceId ? 'true' : 'false'}" class="ws-option ${w.id === state.activeWorkspaceId ? 'active' : ''}" data-action="pick-hero-workspace" data-id="${attr(w.id)}"><span>${esc(w.name)}</span>${w.id === state.activeWorkspaceId ? icon('check', 14) : ''}</button>`,
                  )
                  .join('')}
              </div>`
            : ''
        }
      </div>
      ${renderModePicker(state.heroMode)}
      ${renderPermissionPicker(null, { disabled: busy })}
      <div class="hero-tools">
        ${renderToolChip({ target: 'hero', tool: 'github', capAllowed: caps.github && modeCaps.github, enabled: state.heroTools.github, settingsEnabled: settings.enableGitHub, settingsTitle: '已在设置中关闭 GitHub', iconName: 'github', label: 'GitHub', disabled: busy })}
        ${renderToolChip({ target: 'hero', tool: 'subagents', capAllowed: caps.subagents && modeCaps.subagents, enabled: state.heroTools.subagents, settingsEnabled: settings.enableSubagents, settingsTitle: '已在设置中关闭子智能体', iconName: 'bot', label: '子智能体', disabled: busy })}
        ${renderPluginInputActionButtons()}
      </div>
    </div>
    ${renderComposerModeDraft(draftMode?.id, 'hero')}
    <textarea id="composer-input" class="composer-input hero-input" data-input="hero" rows="2" placeholder="${attr(draftMode?.placeholder || '告诉 boundlss 你想完成什么… 输入 / 使用技能')}">${esc(draft)}</textarea>
    ${renderSlashMenu(slash)}
    <div class="composer-foot">
      <div class="composer-hints">
        ${renderComposerPlus('hero')}
        ${renderModelPicker()}
        <button type="button" class="ghost-chip" data-action="attach-hero-file">${icon('paperclip', 14)} 添加资料</button>
        <span class="hint-text ws-hint">${esc(ws.name)} · ${(ws.files || []).length} 个资料</span>
      </div>
      <div class="composer-send">
        <span class="kbd-hint">Enter 发送 · Shift+Enter 换行</span>
        <button type="button" class="send-btn" data-action="hero-send" ${canSend ? '' : 'disabled'} title="发送" aria-label="发送">${icon('send', 19)}</button>
      </div>
    </div>
  </div>`;
}

function renderChatComposer(session) {
  if (session.archived) {
    return `<div class="chat-composer-wrap">
      <div class="composer archived-composer">
        <span class="archived-composer-ic">${icon('archive', 17)}</span>
        <div class="archived-composer-text"><strong>此对话已归档</strong><span>历史消息保留完整，恢复后可继续提问、重新生成或引用消息。</span></div>
        <button type="button" class="btn btn-sm btn-primary-soft" data-action="unarchive-session" data-id="${attr(session.id)}">${icon('refresh', 13)} 恢复对话</button>
      </div>
    </div>`;
  }
  const settings = state.settings;
  const draft = session.draft || '';
  const draftMode = composerModeMeta(session.draftMode);
  const slash = computeSlash(draft, state.skills, state.ui.slash.index, state.ui.slash.dismissed);
  const generatingRun = getGenerationForSession(session.id);
  const generating = !!generatingRun;
  const canSend = !!draft.trim() && !generating;
  const permMode = normalizePermissionMode(getSessionPermissionMode(session));
  const caps = permissionCapabilities(permMode);
  const modeCaps = chatModeCapabilities(session.mode);
  const pendingQuote = session.quote && String(session.quote.text || '').trim() ? session.quote : null;
  const quoteDraftHtml = pendingQuote
    ? `<div class="quote-draft">
        <span class="quote-draft-ic">${icon('quote', 14)}</span>
        <div class="quote-draft-body">
          <span class="quote-draft-label">引用 ${esc(pendingQuote.author || '消息')}</span>
          <span class="quote-draft-text">${esc(quotePreviewText(pendingQuote.text))}</span>
        </div>
        <button type="button" class="icon-btn xs" data-action="clear-quote" title="取消引用" aria-label="取消引用">${icon('x', 12)}</button>
      </div>`
    : '';
  return `<div class="chat-composer-wrap">
    <div class="composer chat-composer">
      <div class="composer-toolbar chat-toolbar">
        ${renderPermissionPicker(session, { disabled: generating })}
        <span class="toolbar-sep"></span>
        <button type="button" class="ghost-chip" data-action="attach-chat-file">${icon('paperclip', 14)} 添加资料</button>
        ${session.pinnedContext?.length ? `<span class="pin-count" title="已引用资料">${icon('pin', 13)} 引用 ${session.pinnedContext.length}</span>` : ''}
        <div class="chat-tools">
          ${renderToolChip({ target: 'session', tool: 'github', capAllowed: caps.github && modeCaps.github, enabled: session.tools.github, settingsEnabled: settings.enableGitHub, settingsTitle: '已在设置中关闭 GitHub', iconName: 'github', label: 'GitHub', disabled: generating })}
          ${renderToolChip({ target: 'session', tool: 'subagents', capAllowed: caps.subagents && modeCaps.subagents, enabled: session.tools.subagents, settingsEnabled: settings.enableSubagents, settingsTitle: '已在设置中关闭子智能体', iconName: 'bot', label: '子智能体', disabled: generating })}
          ${renderPluginInputActionButtons()}
        </div>
      </div>
      ${quoteDraftHtml}
      ${renderRuntimeBindings(session)}
      ${renderComposerModeDraft(draftMode?.id, 'chat')}
      <textarea id="composer-input" class="composer-input" data-input="chat" rows="2" placeholder="${attr(draftMode?.placeholder || '继续对话… 输入 / 调用技能')}">${esc(draft)}</textarea>
      ${renderSlashMenu(slash)}
      <div class="composer-foot">
        <div class="composer-hints">
          ${renderComposerPlus('chat', { disabled: generating })}
          ${renderModelPicker()}
          ${generating ? `<span class="phase-text"><span class="spinner-dot"></span>${esc(generatingRun?.phase || '正在生成…')}</span>` : `<span class="hint-text">上下文自动压缩已${settings.autoCompress ? '开启' : '关闭'}</span>`}
        </div>
        <div class="composer-send">
          <span class="kbd-hint">Enter 发送</span>
          ${
            generating
              ? `<button type="button" class="send-btn stop" data-action="stop-generation" title="停止当前会话生成" aria-label="停止生成">${icon('stop', 18)}</button>`
              : `<button type="button" class="send-btn" data-action="chat-send" ${canSend ? '' : 'disabled'} title="发送" aria-label="发送">${icon('send', 19)}</button>`
          }
        </div>
      </div>
    </div>
  </div>`;
}

/* ----------------------------------- Home ----------------------------------- */

function renderHome() {
  const settings = state.settings;
  const provider = getProvider(settings.provider);
  const ready = providerReady(settings);
  const banner = !ready
    ? `<div class="key-banner">
        <span class="kb-ic">${icon('key', 19)}</span>
        <div class="kb-text"><strong>尚未连接模型</strong><span>boundlss 不内置模型。填写你自己的 API Key 后即可开始对话；支持 DeepSeek、OpenRouter、硅基流动、Kimi、智谱、百炼与 OpenAI 等兼容接口。</span></div>
        <button type="button" class="btn btn-primary btn-sm" data-action="open-settings" data-tab="model">填写 API Key</button>
      </div>`
    : `<div class="hero-ready">
        <span class="status-dot ${statusClass()}"></span>
        <span>${esc(provider.name)} · ${esc(settings.model)} ${settings.apiStatus === 'verified' ? '已连接' : '已配置'} · ${settings.apiKey.slice(0, 2)}••••${settings.apiKey.slice(-4)}</span>
        <button type="button" class="link-btn" data-action="open-settings" data-tab="model">切换模型</button>
      </div>`;
  return `<section class="view view-home">
    <header class="home-top">
      ${renderSidebarOpenBtn()}
      <div class="home-top-spacer"></div>
      <span class="home-date">${esc(todayLabel())}</span>
      ${bgTriggerButton(settings)}
      <button type="button" class="icon-btn" data-action="open-settings" data-tab="model" title="设置">${icon('settings', 18)}</button>
    </header>
    <div class="home-center">
      <div class="hero">
        <div class="hero-brand">${brandMark(44)}<span class="hero-badge">LOCAL · BYOK</span></div>
        <h1 class="hero-title">无界工作，无限可能</h1>
      </div>
      ${renderHeroComposer()}
      ${banner}
    </div>
    <footer class="home-foot">${APP_NAME} · 不内置模型 · 数据与密钥仅保存在你的设备</footer>
  </section>`;
}

/* ----------------------------------- Chat ----------------------------------- */

function toolLabel(name) {
  if (String(name || '').startsWith('mcp.')) return `MCP 工具 · ${String(name).slice(4)}`;
  return (
    {
      github_search_repos: 'GitHub 仓库搜索',
      github_get_repo: '读取 GitHub 仓库',
      github_search_issues: 'GitHub Issue 搜索',
      spawn_subagent: '派发子智能体',
      spawn_subagents: '并行派发子智能体',
      fs_list: '列出目录',
      fs_read: '读取本地文件',
      fs_search: '搜索本地文件',
      fs_write: '写入本地文件',
      fs_edit: '编辑本地文件',
      fs_delete: '删除本地文件',
      run_command: '执行 PowerShell 命令',
      browser: '无头浏览器',
      computer: '电脑操作',
      diagnose: '诊断与修复基线',
      polyglot: '多语言运行时',
      skill: '技能中枢',
      skill_list: '列出技能索引',
      skill_read: '读取技能原文',
      skill_search: '检索技能与指南',
      skill_doctor: '技能库体检',
      ui_hig_search: 'HIG 原文检索',
      web_guidance_search: 'Web 指南检索',
      ui_contrast_check: '对比度检查',
      ui_color_tokens_lint: '颜色 Token 检查',
      ui_a11y_lint: '无障碍静态检查',
      memory: '长期记忆',
      session_search: '本地会话检索',
      plan_canvas: '计划画布',
      cron: '定时任务',
      document_convert: '文档转 Markdown',
      solver: '本地求解器',
      writing_voice_stats: '文风体检',
      http_fetch: '受控网络抓取',
      transcribe_audio: '本地语音转写',
      daily_brief: '每日简报',
    }[name] || name
  );
}

function toolIcon(name) {
  if (name === 'github_search_repos') return 'search';
  if (name === 'github_get_repo') return 'repo';
  if (name === 'github_search_issues') return 'message';
  if (name.startsWith('spawn')) return 'bot';
  if (name === 'fs_list') return 'folder';
  if (name === 'fs_read') return 'eye';
  if (name === 'fs_search') return 'search';
  if (name === 'fs_write' || name === 'fs_edit') return 'edit';
  if (name === 'fs_delete') return 'trash';
  if (name === 'run_command') return 'terminal';
  if (name === 'browser') return 'globe';
  if (name === 'computer') return 'monitor';
  if (name === 'diagnose') return 'pulse';
  if (name === 'polyglot') return 'layers';
  if (name === 'skill') return 'sparkles';
  if (String(name || '').startsWith('skill_') || name === 'web_guidance_search') return 'bookOpen';
  if (String(name || '').startsWith('ui_')) return 'flask';
  if (String(name || '').startsWith('mcp.')) return 'layers';
  return 'bolt';
}

function toolArgsLine(ev) {
  const a = ev.args || {};
  if (ev.name === 'github_search_repos') return `“${clip(a.query || '', 46)}”${a.sort && a.sort !== 'best-match' ? ` · ${a.sort}` : ''}${a.min_stars ? ` · ★≥${a.min_stars}` : ''}`;
  if (ev.name === 'github_get_repo') return `${a.repo || '未指定仓库'}${a.include_readme === false ? ' · 不读 README' : ''}`;
  if (ev.name === 'github_search_issues') return `“${clip(a.query || '', 40)}”${a.repo ? ` · ${a.repo}` : ''}${a.state ? ` · ${a.state}` : ''}`;
  if (ev.name === 'spawn_subagent') return `${a.role || '子智能体'}：${clip(a.task || '', 60)}`;
  if (ev.name === 'skill') {
    const action = String(a.action || 'auto').toLowerCase();
    if (action === 'auto') return `自动路由 · ${clip(a.skill || a.task || a.query || '通用任务', 50)}`;
    if (action === 'search' || action === 'hig' || action === 'web') return `${action} · “${clip(a.query || '', 42)}”`;
    if (action === 'read' || action === 'tokens' || action === 'a11y') return `${action} · ${clip(a.path || a.name || (a.content ? '直接传入内容' : '未指定目标'), 44)}`;
    if (action === 'contrast') {
      if (Array.isArray(a.pairs) && a.pairs.length) return `contrast · ${a.pairs.length} 组配色对比`;
      return `contrast · ${a.foreground || '?'} on ${a.background || '?'}${a.level ? ` · ${a.level}` : ''}`;
    }
    if (action === 'list') return '技能索引';
    if (action === 'doctor') return '体检与错误码';
    return action;
  }
  if (String(ev.name || '').startsWith('skill_')) return `${clip(a.path || a.name || a.query || '全部', 48)}${a.scope ? ` · ${a.scope}` : ''}`;
  if (ev.name === 'ui_hig_search' || ev.name === 'web_guidance_search') return `“${clip(a.query || '', 46)}”`;
  if (ev.name === 'ui_contrast_check') {
    if (Array.isArray(a.pairs) && a.pairs.length) return `${a.pairs.length} 组配色对比`;
    return `${a.foreground || '?'} on ${a.background || '?'}${a.level ? ` · ${a.level}` : ''}`;
  }
  if (ev.name === 'ui_color_tokens_lint' || ev.name === 'ui_a11y_lint') return clip(a.path || (a.content ? '直接传入内容' : '未指定目标'), 48);
  if (ev.name === 'spawn_subagents') return `${Array.isArray(a.tasks) ? a.tasks.length : 0} 个并行子任务：${(a.tasks || []).map((t) => t.role || '子智能体').join('、')}`;
  if (ev.name === 'fs_list' || ev.name === 'fs_read' || ev.name === 'fs_delete') return clip(a.path || '当前工作区', 64);
  if (ev.name === 'fs_search') return `“${clip(a.query || '', 36)}”${a.path ? ` · ${clip(a.path, 40)}` : ''}`;
  if (ev.name === 'fs_write') return `${clip(a.path || '', 54)}${a.append ? ' · 追加' : a.overwrite ? ' · 覆盖' : ' · 新建'}`;
  if (ev.name === 'fs_edit') return `${clip(a.path || '', 54)}${a.replace_all ? ' · 全部替换' : ''}`;
  if (ev.name === 'run_command') return clip(a.command || '', 70);
  if (ev.name === 'computer') {
    const action = String(a.action || 'computer').toLowerCase();
    if (action === 'click') return `点击 ${a.ref || `(${a.x ?? '?'},${a.y ?? '?'})`}${a.button && a.button !== 'left' ? ` · ${a.button}` : ''}`;
    if (action === 'type') return `输入 ${a.ref ? `${a.ref}：` : ''}${clip(a.text || '', 36)}`;
    if (action === 'press') return `按键 ${a.key || ''}`;
    if (action === 'set_value') return `${a.ref || '控件'} = ${clip(a.value || '', 34)}`;
    if (action === 'drag') return `拖动 (${a.from_x ?? a.x1 ?? '?'},${a.from_y ?? a.y1 ?? '?'}) → (${a.to_x ?? a.x2 ?? '?'},${a.to_y ?? a.y2 ?? '?'})`;
    if (action === 'scroll') return `滚动 ${a.direction || 'down'} ${a.amount || 3} 格`;
    if (action === 'screenshot') return '窗口截图';
    if (action === 'list_windows') return clip(a.app || '全部窗口', 42);
    if (action === 'state' || action === 'activate') return a.window ? `窗口 ${a.window}` : clip(a.app || '当前绑定窗口', 42);
    return action;
  }
  if (ev.name === 'diagnose') {
    const action = String(a.action || 'baseline').toLowerCase();
    return `${action === 'verify' ? '复验' : '基线'}${a.command ? ` · ${clip(a.command, 52)}` : ' · 静态'}`;
  }
  if (ev.name === 'polyglot') {
    const action = String(a.action || 'analyze').toLowerCase();
    const labels = { detect: '检测运行时', analyze: '分析项目', run: '运行任务', troubleshoot: '排查问题' };
    const bits = [labels[action] || action];
    if (a.cwd) bits.push(clip(a.cwd, 42));
    if (a.language) bits.push(String(a.language));
    if (a.task) bits.push(`任务 ${a.task}`);
    if (a.command) bits.push(clip(a.command, 42));
    if (action === 'troubleshoot' && a.error) bits.push(clip(a.error, 36));
    return bits.join(' · ');
  }
  if (ev.name === 'browser') {
    const action = String(a.action || 'browser').toLowerCase();
    if (action === 'open') return `打开 ${clip(a.url || '', 60)}`;
    if (action === 'type') return `填写 ${a.ref || a.selector || ''}：${clip(a.text || '', 38)}`;
    if (action === 'press') return `按键 ${a.key || ''}`;
    if (action === 'eval') return clip(a.expression || '', 60);
    if (action === 'screenshot') return a.full_page || a.fullPage ? '整页截图' : '网页截图';
    if (action === 'scroll') return `滚动 ${a.direction || 'down'}`;
    if (action === 'wait') return a.selector || a.text ? `等待 ${clip(a.selector || a.text || '', 40)}` : `等待 ${a.ms || 500}ms`;
    if (a.ref) return `${action} ${a.ref}`;
    if (a.selector) return `${action} ${clip(a.selector, 44)}`;
    return action;
  }
  return clip(JSON.stringify(a), 70);
}

function renderRepoRow(repo, { showDesc = true } = {}) {
  const topics = (repo.topics || []).slice(0, 4).map((t) => `<span class="topic">${esc(t)}</span>`).join('');
  return `<div class="repo-row">
    <div class="repo-row-head">
      ${icon('repo', 15)}
      <button type="button" class="link-btn repo-name" data-action="github-repo-detail" data-repo="${attr(repo.full_name)}">${esc(repo.full_name)}</button>
      ${repo.archived ? '<span class="minor-tag">已归档</span>' : ''}
      <span class="repo-stars" title="Stars">${icon('star', 13)} ${fmtCompact(repo.stars)}</span>
      <span class="repo-lang">${esc(repo.language || '未知语言')}</span>
    </div>
    ${showDesc && repo.description ? `<div class="repo-desc">${esc(clip(repo.description, 150))}</div>` : ''}
    <div class="repo-row-foot">
      <div class="repo-topics">${topics}</div>
      <div class="repo-actions">
        <button type="button" class="link-btn" data-action="github-repo-detail" data-repo="${attr(repo.full_name)}">查看 README</button>
        <button type="button" class="link-btn accent" data-action="pin-repo" data-repo="${attr(repo.full_name)}">${icon('pin', 12)} 引用到对话</button>
        <a class="icon-link" href="${attr(repo.htmlUrl)}" data-external-link="1" title="在 GitHub 打开">${icon('external', 14)}</a>
      </div>
    </div>
  </div>`;
}

function renderRepoDetailBlock(repo, readme) {
  const stats = [
    ['Stars', fmtCompact(repo.stars)],
    ['Forks', fmtCompact(repo.forks)],
    ['Open Issues', fmtCompact(repo.openIssues)],
    ['Watchers', fmtCompact(repo.watchers ?? repo.subscribers ?? 0)],
  ];
  return `<div class="repo-detail-block">
    <div class="repo-row-head">
      ${icon('repo', 16)}
      <button type="button" class="link-btn repo-name" data-action="github-repo-detail" data-repo="${attr(repo.full_name)}">${esc(repo.full_name)}</button>
      <span class="repo-lang">${esc(repo.language || '未知语言')}</span>
      ${repo.license ? `<span class="minor-tag">${esc(repo.license)}</span>` : ''}
      ${repo.archived ? '<span class="minor-tag warn">已归档</span>' : ''}
    </div>
    ${repo.description ? `<div class="repo-desc">${esc(repo.description)}</div>` : ''}
    <div class="repo-stats">${stats.map(([k, v]) => `<span><b>${v}</b>${k}</span>`).join('')}<span><b>${esc(String(repo.pushedAt || repo.updatedAt || '').slice(0, 10) || '—')}</b>最近推送</span></div>
    ${repo.topics?.length ? `<div class="repo-topics">${repo.topics.map((t) => `<span class="topic">${esc(t)}</span>`).join('')}</div>` : ''}
    ${readme ? `<details class="readme-details" open><summary>README 摘要（截断）</summary><pre class="readme-preview">${esc(clip(readme, 2600))}</pre></details>` : '<div class="muted small">未读取到 README（仓库可能没有 README 或读取失败）。</div>'}
    <div class="repo-actions">
      <button type="button" class="btn btn-sm btn-primary-soft" data-action="pin-repo" data-repo="${attr(repo.full_name)}">${icon('pin', 13)} 引用到对话</button>
      <a class="btn btn-sm" href="${attr(repo.htmlUrl)}" data-external-link="1">在 GitHub 打开 ${icon('external', 13)}</a>
    </div>
  </div>`;
}

function renderSubagentRunBlock(run, { compact = false } = {}) {
  const live = state.subagents.find((r) => r.id === run.id) || run;
  const status = live.status || 'queued';
  const running = status === 'running' || status === 'queued';
  const steps = live.steps || [];
  const lastStep = steps[steps.length - 1];
  const tokens = (live.usage?.prompt || 0) + (live.usage?.completion || 0);
  let progress = '';
  if (running) {
    const excerpt = lastStep ? clip((lastStep.content || lastStep.reasoning || '').replace(/\s+/g, ' '), 160) : '';
    const toolName = lastStep?.toolEvents?.length ? lastStep.toolEvents[lastStep.toolEvents.length - 1].name : '';
    progress = `<div class="sub-progress"><span class="spinner-dot"></span><span>${status === 'queued' ? '排队等待调度…' : `正在运行${steps.length ? ` · 第 ${steps.length} 步` : ''}${toolName ? ` · ${esc(toolLabel(toolName))}` : ''}`}</span>${excerpt ? `<em>${esc(excerpt)}</em>` : ''}</div>`;
  }
  let body = '';
  if (status === 'done') {
    const cacheKey = compact ? `subcard:${live.id}` : `subpage:${live.id}`;
    body = `<details class="sub-result" open><summary>子智能体结果</summary><div class="md sub-md">${mdCached(cacheKey, clip(live.result || '', compact ? 3000 : 6000))}</div></details>`;
  } else if (status === 'error') {
    body = `<div class="error-inline">${icon('alert', 14)} ${esc(live.error || '执行失败')}</div>`;
  } else if (status === 'stopped') {
    body = `<div class="stopped-inline">${icon('info', 14)} ${esc(live.error || '已手动停止')}</div>`;
  }
  return `<div class="sub-run status-${status}" data-sub-run="${attr(live.id)}">
    <div class="sub-run-head">
      <span class="sub-avatar">${icon('bot', 16)}</span>
      <div class="sub-run-title">
        <div class="sub-role-line"><strong>${esc(live.role)}</strong>
          <span class="pill status-${status}">${running ? '<span class="spinner-dot sm"></span>' : ''}${esc(subagentStatusLabel(status))}</span>
          ${live.depth > 1 ? `<span class="minor-tag">深度 ${live.depth}</span>` : ''}
          ${live.useGithub ? `<span class="minor-tag">${icon('github', 11)} GitHub</span>` : `<span class="minor-tag">无外部工具</span>`}
        </div>
        <div class="sub-meta">${live.model ? `${esc(live.model)} · ` : ''}${fmtCompact(tokens)} tokens${running ? '' : ` · ${fmtDuration(subagentDuration(live))}`}</div>
      </div>
      <button type="button" class="link-btn sub-trace-btn" data-action="open-subagent-modal" data-id="${attr(live.id)}">查看轨迹</button>
    </div>
    <div class="sub-task">${esc(clip(live.task || '', 180))}</div>
    ${progress}
    ${body}
    ${
      status === 'done'
        ? `<div class="sub-run-foot"><button type="button" class="link-btn accent" data-action="quote-subagent" data-id="${attr(live.id)}">${icon('pin', 13)} 引用到对话</button></div>`
        : ''
    }
  </div>`;
}

function renderToolCard(ev) {
  const status = ev.status || 'done';
  const kind = ev.result?.kind || '';
  const errText = String(ev.error || ev.result?.message || '');
  const needsSetup =
    kind === 'workspace-required' ||
    (status === 'error' && /未指定(搜索)?目录，且当前工作区没有(设置|绑定)本地文件夹|当前工作区尚未绑定本地文件夹/.test(errText));
  const visualStatus = needsSetup ? 'setup' : status;
  const statusText = needsSetup ? '需要设置' : status === 'running' ? '执行中' : status === 'error' ? '失败' : '完成';
  const dur = ev.finishedAt && ev.startedAt ? fmtDuration(ev.finishedAt - ev.startedAt) : '';
  let body = '';
  if (status === 'running') {
    body = `<div class="tool-running"><span class="spinner-dot"></span><span>正在执行 ${esc(toolLabel(ev.name))}…</span></div>`;
  } else if (needsSetup) {
    const ws = getActiveWorkspace();
    const wsName = ws?.name || '当前工作区';
    body = `<div class="tool-setup-hint">
      <span class="tool-setup-ic">${icon('folder', 16)}</span>
      <div class="tool-setup-text">
        <strong>当前工作区「${esc(wsName)}」还没有绑定本地文件夹</strong>
        <span>前往工作区选择一个文件夹后，就能直接列出、搜索和读取其中的文件；也可以提供绝对路径继续。</span>
      </div>
      <button type="button" class="btn btn-sm tool-setup-btn" data-action="open-workspace-folder" data-id="${attr(ws?.id || '')}">${icon('folder', 13)} 去设置</button>
    </div>`;
  } else if (status === 'error') {
    const msg = ev.error || ev.result?.message || '执行失败';
    body = `<div class="error-inline">${icon('alert', 15)}<span>${esc(msg)}</span></div>`;
  } else if (kind === 'repos') {
    const items = ev.result.items || [];
    body = items.length
      ? `<div class="tool-result-meta">找到约 ${fmtCompact(ev.result.total || 0)} 个仓库，展示前 ${items.length} 个</div><div class="repo-list">${items.map((r) => renderRepoRow(r)).join('')}</div>`
      : `<div class="tool-empty">没有找到匹配的仓库，请尝试更宽泛的关键词。</div>`;
  } else if (kind === 'repo') {
    body = renderRepoDetailBlock(ev.result.repo, ev.result.readme);
  } else if (kind === 'issues') {
    const items = ev.result.items || [];
    body = items.length
      ? `<div class="tool-result-meta">找到约 ${fmtCompact(ev.result.total || 0)} 个 Issue / PR</div><div class="issue-list">${items
          .map(
            (it) => `<div class="issue-row">
              <span class="issue-state ${it.state === 'open' ? 'open' : 'closed'}">${it.state === 'open' ? 'OPEN' : 'CLOSED'}</span>
              <span class="issue-title"><a href="${attr(it.htmlUrl)}" data-external-link="1">${esc(it.title)}</a> <span class="muted">#${it.number}${it.repoFullName ? ` · ${esc(it.repoFullName)}` : ''}</span></span>
              <span class="issue-meta">评论 ${it.comments}</span>
            </div>`,
          )
          .join('')}</div>`
      : `<div class="tool-empty">没有找到匹配的 Issue。</div>`;
  } else if (kind === 'subagents') {
    const runs = (ev.result.runs || []).map((r) => state.subagents.find((x) => x.id === r.id) || r);
    body = runs.length ? `<div class="sub-run-list">${runs.map((r) => renderSubagentRunBlock(r, { compact: true })).join('')}</div>` : `<div class="tool-empty">子智能体尚未开始。</div>`;
  } else if (kind === 'plugin') {
    const pname = ev.result?.pluginName || ev.result?.pluginId || '插件';
    const renderer = pluginRendererForTool(ev.name);
    let custom = '';
    if (renderer) {
      rememberPluginToolValue(ev.id, ev.result?.value);
      const rendered = renderPluginSlot('renderer', renderer.pluginId, renderer.id, { value: ev.result?.value, args: ev.arguments, toolName: ev.name });
      if (rendered.ok) {
        custom = `<div class="plugin-result-slot" data-plugin-slot="renderer" data-plugin-id="${attr(renderer.pluginId)}" data-slot-id="${attr(renderer.id)}" data-slot-mode="${attr(renderer.mode)}" data-result-id="${attr(ev.id)}">${rendered.html}</div>`;
      } else {
        custom = `<div class="plugin-slot-error">${icon('alert', 13)} 插件结果渲染器异常：${esc(clip(rendered.error || '未知错误', 200))}</div>`;
      }
    }
    body = `<div class="tool-result-meta">${icon('puzzle', 13)} ${esc(pname)} · 插件工具 <code>${esc(ev.name)}</code>${renderer ? ` · 自定义渲染 <code>${esc(renderer.id)}</code>` : ''}</div>${custom}<details class="tool-raw-details"${custom ? '' : ' open'}><summary>原始结果</summary><pre class="tool-raw">${esc(clip(ev.resultText || '', 2000))}</pre></details>`;
  } else if (kind === 'mcp') {
    const d = ev.result || {};
    const head = [d.title || '', d.tool || ''].filter(Boolean).join(' · ');
    body = `<div class="tool-result-meta">${icon('layers', 13)} ${esc(clip(head || 'MCP 工具', 120))}${d.jobId ? ` · 任务 <code>${esc(d.jobId)}</code>` : ''}</div><pre class="tool-raw">${esc(clip(d.text || ev.resultText || '', 4000))}</pre>`;
  } else if (kind === 'browser') {
    const d = ev.result || {};
    const head = [d.action ? `动作 ${d.action}` : '', d.title || '', d.url || ''].filter(Boolean).join(' · ');
    body = `<div class="tool-result-meta">${icon('globe', 13)} ${esc(clip(head || '无头浏览器', 120))}</div><pre class="tool-raw">${esc(clip(ev.resultText || '', 4000))}</pre>`;
  } else if (kind === 'computer') {
    const d = ev.result || {};
    const head = [d.action ? `动作 ${d.action}` : '', d.title || '', d.path || ''].filter(Boolean).join(' · ');
    body = `<div class="tool-result-meta">${icon('monitor', 13)} ${esc(clip(head || '电脑操作', 140))}</div><pre class="tool-raw">${esc(clip(ev.resultText || d.text || '', 4000))}</pre>`;
  } else if (kind === 'diagnose') {
    const d = ev.result || {};
    const head = [d.action ? `动作 ${d.action}` : '', d.classification || '', d.fingerprint ? `指纹 ${d.fingerprint}` : ''].filter(Boolean).join(' · ');
    body = `<div class="tool-result-meta">${icon('pulse', 13)} ${esc(clip(head || '诊断与修复基线', 140))}</div><pre class="tool-raw">${esc(clip(d.text || ev.resultText || '', 4000))}</pre>`;
  } else if (kind === 'polyglot') {
    const d = ev.result || {};
    const head = [
      d.action ? `动作 ${d.action}` : '',
      d.primaryLanguage ? `主语言 ${d.primaryLanguage}` : '',
      d.command ? `命令 ${clip(d.command, 70)}` : '',
      Number.isFinite(Number(d.exitCode)) && d.exitCode !== null && d.exitCode !== undefined && d.action === 'run' ? `退出码 ${d.exitCode}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    body = `<div class="tool-result-meta">${icon('layers', 13)} ${esc(clip(head || '多语言运行时与排障', 160))}</div><pre class="tool-raw">${esc(clip(d.text || ev.resultText || '', 6000))}</pre>`;
  } else if (kind === 'design') {
    const d = ev.result || {};
    const meta = [d.source || (d.path ? clip(d.path, 70) : ''), d.allPass === false ? '存在未通过项' : d.pass === true ? '通过' : '', d.ratio !== undefined ? `对比度 ${d.ratio}:1` : '', Array.isArray(d.issues) && d.issues.length ? `${d.issues.length} 个问题` : ''].filter(Boolean).join(' · ');
    body = `<div class="tool-result-meta">${icon('flask', 13)} ${esc(clip(meta || '确定性设计检查', 160))}</div><pre class="tool-raw">${esc(clip(d.text || ev.resultText || '', 6000))}</pre>`;
  } else if (kind === 'skill') {
    const d = ev.result || {};
    const action = String(d.action || ev.arguments?.action || '').toLowerCase();
    let meta = '';
    if (action === 'auto') {
      if (d.matched === false) meta = '未命中专用技能 · 直接通用作答（未加载任何技能正文）';
      else {
        const s = d.skill || {};
        meta = [`自动路由 → /${s.command || ''}`, s.name || '', s.score ? `匹配度 ${s.score}` : '', d.truncated ? '已截断（可调大 max_chars 或 action=read 续读）' : ''].filter(Boolean).join(' · ');
      }
    } else {
      meta = [d.path || d.query || '', d.source || '', d.count !== undefined ? `${d.count} 条` : '', d.truncated ? '已截断（可调大 max_chars 或 action=read 读取全文）' : ''].filter(Boolean).join(' · ');
    }
    const fallback = action === 'auto' ? '技能中枢 · 自动路由' : '内置技能与知识包';
    body = `<div class="tool-result-meta">${icon('bookOpen', 13)} ${esc(clip(meta || fallback, 180))}</div><pre class="tool-raw">${esc(clip(d.text || ev.resultText || '', 8000))}</pre>`;
  } else if (kind === 'evidence') {
    body = `<div class="error-inline">${icon('alert', 15)}<span>${esc(ev.error || ev.result?.error || '需要先取得真实工具证据')}</span></div>`;
  } else if (ev.error) {
    body = `<div class="error-inline">${icon('alert', 15)}<span>${esc(ev.error)}</span></div>`;
  } else {
    body = `<pre class="tool-raw">${esc(clip(ev.resultText || '', 2000))}</pre>`;
  }
  const expanded = visualStatus === 'running' || visualStatus === 'error' || visualStatus === 'setup';
  return `<details class="tool-card status-${visualStatus} kind-${kind || 'plain'}"${expanded ? ' open' : ''} data-tool-id="${attr(ev.id)}" data-tool-status="${attr(visualStatus)}">
    <summary class="tool-head">
      <span class="tool-ic">${icon(toolIcon(ev.name), 15)}</span>
      <span class="tool-name">${esc(toolLabel(ev.name))}</span>
      <span class="tool-args">${esc(toolArgsLine(ev))}</span>
      <span class="tool-status s-${visualStatus}">${visualStatus === 'running' ? '<span class="spinner-dot sm"></span>' : visualStatus === 'error' ? icon('alert', 12) : visualStatus === 'setup' ? icon('folder', 12) : icon('check', 12)} ${statusText}</span>
      ${dur ? `<span class="tool-dur">${dur}</span>` : ''}
      <span class="tool-chev">${icon('chevronDown', 14)}</span>
    </summary>
    <div class="tool-body">${body}</div>
  </details>`;
}

function renderToolEvents(events) {
  if (!events || !events.length) return '';
  return `<div class="tool-timeline">${events.map(renderToolCard).join('')}</div>`;
}

function renderCompressionEvent(m) {
  const before = m.beforeTokens || 0;
  const after = m.afterTokens || 0;
  const saved = before > after ? Math.round(((before - after) / Math.max(1, before)) * 100) : 0;
  const count = m.compressedThisRound || m.coveredMessages || 0;
  return `<div class="compress-event">
    <div class="compress-ic">${icon('compress', 16)}</div>
    <div class="compress-main">
      <div class="compress-title">
        <span>${m.auto ? '上下文已自动压缩' : '上下文已手动压缩'}</span>
        <span class="cmp-tokens">${fmtTokens(before)} → ${fmtTokens(after)} tokens${saved > 0 ? ` · 节省 ${saved}%` : ''}</span>
        <span class="tag ${m.mode === 'local' ? 'warn' : 'ok'}">${m.mode === 'local' ? '本地兜底摘要' : '模型摘要'}</span>
      </div>
      <div class="compress-sub">已将较早的 ${count} 条消息合并进累计摘要，最近 ${m.keptMessages || state.settings.keepRecentMessages} 条消息保持原样；完整对话仍保留在下方，仅发送给模型的上下文被压缩。</div>
      <details class="cmp-details"><summary>查看累计摘要</summary><pre class="cmp-summary">${esc(m.summary || '')}</pre></details>
      ${m.note ? `<div class="compress-note">${icon('info', 13)} ${esc(m.note)}</div>` : ''}
    </div>
    <div class="compress-time">${esc(fmtTime(m.createdAt))}</div>
  </div>`;
}

function quotePreviewText(text, limit = 900) {
  return clip(String(text || '').replace(/\s+/g, ' ').trim(), limit);
}

function messageQuoteText(msg) {
  if (!msg) return '';
  if (msg.type === 'user') return String(msg.content || '').trim();
  if (msg.type === 'assistant') return String(msg.content || msg.reasoning || '').trim();
  return '';
}

function assistantErrorHint(text) {
  const s = String(text || '').toLowerCase();
  if (/api[_\s-]?key|401|403|unauthorized|invalid.*key|密钥|鉴权|authentication/.test(s)) return '请到设置检查 API Key、接口地址与模型名称是否匹配。';
  if (/429|rate.?limit|quota|额度|限流|too many/.test(s)) return '请求过于频繁或额度不足，可以稍后重试，或切换模型/服务商。';
  if (/timeout|timed out|network|fetch failed|econn|enotfound|连接|网络|代理/.test(s)) return '请检查网络连接或代理设置后重试。';
  if (/context|token|length|too long|上下文|长度/.test(s)) return '上下文可能过长，可以压缩上下文或减少一次发送的内容。';
  return '';
}

function renderAssistantHeader(msg, streaming, phase = '') {
  return `<div class="msg-head">
    <span class="avatar-bot">${brandMark(24)}</span>
    <span class="msg-author">${APP_NAME}</span>
    ${msg.model ? `<span class="msg-model" title="${attr(msg.model)}">${esc(msg.model)}</span>` : ''}
    ${streaming ? `<span class="msg-stream-tag"><span class="spinner-dot sm"></span>${esc(phase || '生成中')}</span>` : `<span class="msg-meta">${esc(fmtTime(msg.createdAt))}</span>`}
  </div>`;
}

function renderUpgradeNotice(msg) {
  const content = msg.content || '';
  return `<div class="msg msg-assistant msg-notice" data-msg-id="${attr(msg.id)}">
    <div class="upgrade-notice">
      <div class="upgrade-notice-head">
        <span class="upgrade-notice-ic">${icon('sparkles', 15)}</span>
        <strong>插件自动升级</strong>
        <span class="msg-meta">${esc(fmtTime(msg.createdAt))}</span>
      </div>
      ${content ? `<div class="msg-content md">${mdCached(`msg:${msg.id}`, content)}</div>` : ''}
    </div>
  </div>`;
}

function renderReasoningBlock(text) {
  if (!text) return '';
  return `<div class="reasoning">
    <div class="reasoning-head">${icon('sparkles', 14)}<span>思考过程</span><span class="reasoning-meta">${fmtCompact(estimateReasoning(text))} tokens</span></div>
    <div class="reasoning-body">${esc(text).replace(/\n/g, '<br>')}</div>
  </div>`;
}

function renderProcessBlock(msg, streaming) {
  const hasReasoning = !!String(msg.reasoning || '').trim();
  const events = msg.toolEvents || [];
  if (!hasReasoning && !events.length) return '';
  const runningCount = events.filter((ev) => ev.status === 'running').length;
  const hasRunning = runningCount > 0;
  const open = hasRunning || (streaming && !msg.content);
  const metaParts = [];
  if (hasReasoning) {
    if (streaming && !msg.content && !hasRunning) metaParts.push('思考中');
    else {
      const elapsed = msg.finishedAt && msg.createdAt ? Math.max(0, msg.finishedAt - msg.createdAt) : 0;
      metaParts.push(elapsed >= 1000 ? `已思考 ${Math.max(1, Math.round(elapsed / 1000))} 秒` : '已思考');
    }
  }
  if (events.length) metaParts.push(runningCount ? `正在调用 ${runningCount} 个工具` : `调用 ${events.length} 个工具`);
  return `<details class="process-block"${open ? ' open' : ''}>
    <summary class="process-summary">
      ${icon('layers', 14)}
      <span class="process-title">执行过程</span>
      <span class="process-meta">${esc(metaParts.join(' · '))}</span>
      ${hasRunning ? '<span class="spinner-dot sm"></span>' : ''}
      <span class="process-chev">${icon('chevronDown', 14)}</span>
    </summary>
    <div class="process-body">
      ${renderReasoningBlock(msg.reasoning)}
      ${renderToolEvents(events)}
    </div>
  </details>`;
}

function renderMessageError(msg, isLastAssistant) {
  if (!msg.error) return '';
  const hint = assistantErrorHint(msg.error);
  const copyKey = `copy-error:${msg.id}`;
  const copied = state.ui.flashAction?.key === copyKey;
  return `<div class="msg-error" role="alert">
    <span class="msg-error-ic">${icon('alert', 15)}</span>
    <div class="msg-error-body">
      <strong>请求失败</strong>
      <span class="msg-error-text">${esc(msg.error)}</span>
      ${hint ? `<span class="msg-error-hint">${esc(hint)}</span>` : ''}
      <div class="msg-error-actions">
        ${isLastAssistant ? `<button type="button" class="msg-action-btn" data-action="retry-last">${icon('refresh', 13)}<span>重试</span></button>` : ''}
        <button type="button" class="msg-action-btn" data-action="open-settings" data-tab="model">${icon('settings', 13)}<span>打开设置</span></button>
        <button type="button" class="msg-action-btn${copied ? ' is-copied' : ''}" data-action="copy-error" data-id="${attr(msg.id)}">${icon('copy', 13)}<span>${copied ? '已复制' : '复制错误'}</span></button>
      </div>
    </div>
  </div>`;
}

function renderMessageActions(msg, { streaming, isLastAssistant, generating = false }) {
  if (streaming) return '';
  const usage = msg.usage;
  const usageText = usage ? `↑ ${fmtTokens(usage.prompt || 0)} ↓ ${fmtTokens(usage.completion || (usage.total || 0) - (usage.prompt || 0))}` : '';
  const quoteAvailable = !!messageQuoteText(msg);
  const canContinue = isLastAssistant && msg.stopped && !msg.error && !generating;
  const canRegenerate = isLastAssistant && !msg.error && !generating;
  const buttons = [];
  if (msg.content) {
    const copyKey = `copy-msg:${msg.id}`;
    const copied = state.ui.flashAction?.key === copyKey;
    buttons.push(`<button type="button" class="msg-action-btn${copied ? ' is-copied' : ''}" data-action="copy-msg" data-id="${attr(msg.id)}" title="复制 Markdown 原文">${icon('copy', 13)}<span>${copied ? '已复制' : '复制'}</span></button>`);
  }
  if (quoteAvailable) buttons.push(`<button type="button" class="msg-action-btn" data-action="quote-msg" data-id="${attr(msg.id)}" title="引用到输入框">${icon('quote', 13)}<span>引用</span></button>`);
  if (canRegenerate) buttons.push(`<button type="button" class="msg-action-btn" data-action="regenerate-last" title="重新生成上一条回复">${icon('refresh', 13)}<span>重新生成</span></button>`);
  if (canContinue) buttons.push(`<button type="button" class="msg-action-btn accent" data-action="continue-last" data-id="${attr(msg.id)}" title="从停止处继续生成">${icon('play', 13)}<span>继续生成</span></button>`);
  if (!buttons.length && !usageText) return '';
  return `<div class="msg-actions">
    ${buttons.join('')}
    ${usageText ? `<span class="msg-usage">${usageText}</span>` : ''}
  </div>`;
}

function renderMessage(msg, session) {
  if (msg.type === 'compression') return renderCompressionEvent(msg);
  if (msg.type === 'user') {
    const quote = msg.quote && String(msg.quote.text || '').trim() ? msg.quote : null;
    const modeMeta = composerModeMeta(msg.runtimeMode);
    const contentHtml = esc(msg.content || '').replace(/\n/g, '<br>');
    const quoteHtml = quote ? `<div class="user-quote" title="引用的消息">${esc(quotePreviewText(quote.text))}</div>` : '';
    const modeTag = modeMeta ? `<span class="msg-runtime-tag">${icon(modeMeta.icon, 11)} ${modeMeta.label}</span>` : '';
    return `<div class="msg msg-user" data-msg-id="${attr(msg.id)}">
      <div class="msg-head"><span class="msg-author">你</span>${modeTag}<span class="msg-meta">${esc(fmtTime(msg.createdAt))}</span></div>
      <div class="user-bubble">${contentHtml}${quoteHtml}</div>
      <div class="msg-actions msg-user-actions">
        <button type="button" class="msg-action-btn" data-action="copy-msg" data-id="${attr(msg.id)}" title="复制消息">${icon('copy', 13)}<span>复制</span></button>
        <button type="button" class="msg-action-btn" data-action="quote-msg" data-id="${attr(msg.id)}" title="引用到输入框">${icon('quote', 13)}<span>引用</span></button>
      </div>
    </div>`;
  }
  if (msg.type !== 'assistant') return '';
  if (msg.autoUpgradeNotice) return renderUpgradeNotice(msg);
  const genRun = getGenerationForSession(session.id);
  const streaming = !!msg.streaming && !!genRun;
  const isLastAssistant = (() => {
    const list = session.messages.filter((m) => m.type === 'assistant');
    return list.length > 0 && list[list.length - 1].id === msg.id;
  })();
  const hasContent = !!String(msg.content || '').trim();
  return `<div class="msg msg-assistant ${streaming ? 'is-streaming' : ''}${hasContent ? ' has-content' : ''}" data-msg-id="${attr(msg.id)}">
    ${renderAssistantHeader(msg, streaming, genRun?.phase || '')}
    ${renderProcessBlock(msg, streaming)}
    ${msg.content ? `<div class="msg-content md">${mdCached(`msg:${msg.id}`, msg.content)}${streaming ? '<span class="md-cursor"></span>' : ''}</div>` : streaming ? `<div class="typing"><span></span><span></span><span></span></div>` : ''}
    ${renderPlanCard(msg)}
    ${renderMessageError(msg, isLastAssistant)}
    ${msg.stopped ? `<div class="msg-stopped">${icon('info', 14)} 已停止生成${msg.content ? '，以上为已生成内容' : ''}</div>` : ''}
    ${renderMessageActions(msg, { streaming, isLastAssistant, generating: !!genRun })}
  </div>`;
}

function estimateReasoning(text) {
  const s = String(text || '');
  return Math.ceil(s.length / 1.8);
}

function renderChatEmpty(session) {
  return `<div class="chat-empty">
    <div class="chat-empty-brand">${brandMark(36)}</div>
    <h2>开始新的对话</h2>
    <p>当前工作区：<strong>${esc(getWorkspaceForSession(session).name)}</strong> · 在下方输入问题，或从模板开始。</p>
    <div class="hero-suggestions center">${HERO_SUGGESTIONS.map(
      (s, i) => `<button type="button" class="suggest-chip" data-action="use-chat-suggestion" data-index="${i}">${icon(s.icon, 15)}<span>${esc(s.label)}</span></button>`,
    ).join('')}</div>
  </div>`;
}

function renderChatView(session) {
  const ws = getWorkspaceForSession(session);
  const ctx = sessionContextState(session);
  const pct = Math.min(100, Math.round((ctx.used / Math.max(1, ctx.limit)) * 100));
  const pctCls = ctx.used >= ctx.limit * ctx.threshold ? 'warn' : '';
  const messagesHtml = session.messages.length
    ? session.messages.map((m) => renderMessage(m, session)).join('')
    : renderChatEmpty(session);
  return `<section class="view view-chat">
    <header class="chat-top">
      ${renderSidebarOpenBtn()}
      <div class="chat-crumb">
        <button type="button" class="crumb-ws" data-action="open-workspace" data-id="${attr(ws.id)}" title="管理工作区">${icon('folder', 14)} ${esc(ws.name)}</button>
        <span class="crumb-sep">/</span>
        ${session.archived ? `<span class="crumb-title archived-title" title="已归档对话">${esc(session.title)}</span><span class="archived-tag">${icon('archive', 11)} 已归档</span>` : `<button type="button" class="crumb-title" data-action="rename-session-open" title="点击重命名会话">${esc(session.title)} ${icon('edit', 12)}</button>`}
      </div>
      <div class="chat-top-actions">
        <span class="chat-mode-badge" title="会话模式在创建时已锁定，之后不可更改">${icon(modeInfo(session.mode).icon, 14)} ${esc(modeInfo(session.mode).label)}</span>
        <button type="button" class="ctx-pill ${pctCls}" data-action="open-inspector-context" title="查看上下文用量与压缩">
          ${icon('layers', 14)} <span>${fmtTokens(ctx.used)} / ${fmtTokens(ctx.limit)}</span>
          <span class="ctx-bar"><span style="width:${pct}%"></span></span>
        </button>
        <button type="button" class="icon-btn inspector-toggle ${state.ui.inspectorOpen ? 'active' : ''}" data-action="toggle-inspector" title="任务面板">${icon('panelRight', 18)}</button>
        ${bgTriggerButton(state.settings)}
        <button type="button" class="icon-btn" data-action="open-settings" data-tab="model" title="设置">${icon('settings', 18)}</button>
      </div>
    </header>
    ${session.archived ? `<div class="archived-banner" id="archived-banner">${icon('archive', 16)}<div class="archived-banner-text"><strong>已归档对话</strong><span>归档于 ${esc(fmtDateTime(session.archivedAt || session.updatedAt))} · 仅可查看历史记录，恢复后可继续对话。</span></div><div class="archived-banner-actions"><button type="button" class="btn btn-sm" data-action="open-archive">${icon('archive', 13)} 返回归档</button><button type="button" class="btn btn-sm btn-primary-soft" data-action="unarchive-session" data-id="${attr(session.id)}">${icon('refresh', 13)} 恢复对话</button></div></div>` : ''}
    <div class="chat-layout">
      <div class="chat-stage">
        <div class="chat-main" id="chat-scroll">
          <div class="chat-thread" id="chat-thread">${messagesHtml}</div>
        </div>
        <button type="button" class="scroll-bottom-btn" id="scroll-bottom-btn" data-action="scroll-bottom" title="回到底部" aria-label="回到底部"${state.ui.scrollAway ? '' : ' hidden'}>
          <span class="scroll-bottom-ic">${icon('arrowDown', 14)}</span><span>回到底部</span>
        </button>
      </div>
      ${renderChatTimeline(session)}
      ${renderChatComposer(session)}
    </div>
  </section>`;
}

/* --------------------------------- Inspector -------------------------------- */

function collectArtifacts(session) {
  const repos = new Map();
  const issues = new Map();
  const runs = [];
  for (const m of session.messages || []) {
    if (m.type !== 'assistant') continue;
    for (const ev of m.toolEvents || []) {
      const r = ev.result;
      if (!r) continue;
      if (r.kind === 'repos' && Array.isArray(r.items)) r.items.forEach((x) => repos.set(x.full_name, x));
      if (r.kind === 'repo' && r.repo) repos.set(r.repo.full_name, r.repo);
      if (r.kind === 'issues' && Array.isArray(r.items)) r.items.forEach((it) => issues.set(it.htmlUrl || String(it.id), it));
      if (r.kind === 'subagents' && Array.isArray(r.runs)) {
        for (const rr of r.runs) {
          const live = state.subagents.find((x) => x.id === rr.id) || rr;
          if (!runs.find((x) => x.id === live.id)) runs.push(live);
        }
      }
    }
  }
  for (const run of state.subagents) {
    if (run.parentSessionId === session.id && !runs.find((x) => x.id === run.id)) runs.push(run);
  }
  return { repos: Array.from(repos.values()), issues: Array.from(issues.values()), runs };
}

function renderInspectorOverview(session, ws, stats) {
  const artifacts = collectArtifacts(session);
  const settings = state.settings;
  const toolsCount = (session.messages || []).reduce((n, m) => n + (m.type === 'assistant' ? (m.toolEvents || []).length : 0), 0);
  return `<div class="insp-section">
      <div class="insp-card">
        <div class="insp-card-title">${icon('message', 15)} 会话信息</div>
        <div class="kv-list">
          <div class="kv"><span>标题</span><b>${esc(session.title)}</b></div>
          <div class="kv"><span>工作区</span><b>${esc(ws.name)}</b></div>
          <div class="kv"><span>模式</span><b>${esc(modeInfo(session.mode).label)}</b></div>
          <div class="kv"><span>模型</span><b>${esc(getProvider(settings.provider).name)} · ${esc(settings.model)}</b></div>
          <div class="kv"><span>创建时间</span><b>${esc(fmtDateTime(session.createdAt))}</b></div>
        </div>
        <div class="insp-btn-row">
          <button type="button" class="btn btn-sm" data-action="rename-session-open">${icon('edit', 13)} 重命名</button>
          <button type="button" class="btn btn-sm" data-action="new-session">${icon('plus', 13)} 新会话</button>
        </div>
      </div>
      <div class="insp-card">
        <div class="insp-card-title">${icon('sliders', 15)} 本次会话统计</div>
        <div class="stat-grid">
          <div class="stat"><b>${session.usage.requests || 0}</b><span>模型请求</span></div>
          <div class="stat"><b>${fmtTokens(session.usage.prompt || 0)}</b><span>输入 tokens</span></div>
          <div class="stat"><b>${fmtTokens(session.usage.completion || 0)}</b><span>输出 tokens</span></div>
          <div class="stat"><b>${toolsCount}</b><span>工具调用</span></div>
          <div class="stat"><b>${artifacts.runs.length}</b><span>子智能体</span></div>
          <div class="stat"><b>${(session.messages || []).filter((m) => m.type === 'compression').length}</b><span>压缩次数</span></div>
        </div>
      </div>
      <div class="insp-card">
        <div class="insp-card-title">${icon('bolt', 15)} 能力开关</div>
        <div class="kv-list">
          <div class="kv"><span>${icon('github', 13)} GitHub 工具</span><b class="${session.tools.github && settings.enableGitHub ? 'ok-text' : 'muted'}">${session.tools.github && settings.enableGitHub ? '已启用' : '已关闭'}</b></div>
          <div class="kv"><span>${icon('bot', 13)} 子智能体</span><b class="${session.tools.subagents && settings.enableSubagents ? 'ok-text' : 'muted'}">${session.tools.subagents && settings.enableSubagents ? `已启用 · 并行 ${settings.maxSubagents}` : '已关闭'}</b></div>
          <div class="kv"><span>${icon('compress', 13)} 自动压缩</span><b class="${settings.autoCompress ? 'ok-text' : 'muted'}">${settings.autoCompress ? `开启 · ${Math.round(settings.compressThreshold * 100)}% 阈值` : '已关闭'}</b></div>
        </div>
      </div>
    </div>`;
}

function workspaceFileIsImage(f) {
  return !!f && (f.kind === 'image' || (typeof f.dataUrl === 'string' && f.dataUrl.startsWith('data:image/')));
}

function workspaceFileMeta(f) {
  if (workspaceFileIsImage(f)) {
    const dims = f.width && f.height ? `${f.width}×${f.height} · ` : '';
    return `${fmtBytes(f.size)} · ${dims}图片`;
  }
  return `${fmtBytes(f.size)} · ${fmtCompact(f.chars || 0)} 字符`;
}

function renderInspectorArtifacts(session, ws) {
  const artifacts = collectArtifacts(session);
  const files = ws.files || [];
  const pins = session.pinnedContext || [];
  return `<div class="insp-section">
    <div class="insp-card">
      <div class="insp-card-title">${icon('pin', 15)} 已引用资料 <span class="count-pill">${pins.length}</span></div>
      ${
        pins.length
          ? `<div class="artifact-list">${pins
              .map(
                (p) => `<div class="artifact-item">
                  <div class="artifact-main"><div class="artifact-title">${p.url ? `<a href="${attr(p.url)}" data-external-link="1">${esc(p.title)}</a>` : esc(p.title)}</div><div class="artifact-sub">${esc(clip(p.content.replace(/\s+/g, ' '), 80))}</div></div>
                  <button type="button" class="icon-btn xs" data-action="remove-pin" data-id="${attr(p.id)}" title="移除引用">${icon('x', 13)}</button>
                </div>`,
              )
              .join('')}</div>`
          : `<div class="insp-empty">还没有引用资料。在 GitHub 探索页或工具结果中点击「引用到对话」即可加入上下文。</div>`
      }
    </div>
    <div class="insp-card">
      <div class="insp-card-title">${icon('bot', 15)} 子智能体结果 <span class="count-pill">${artifacts.runs.length}</span></div>
      ${
        artifacts.runs.length
          ? `<div class="artifact-list">${artifacts.runs
              .slice()
              .reverse()
              .map(
                (r) => `<div class="artifact-item">
                  <div class="artifact-main"><div class="artifact-title">${esc(r.role)} <span class="pill status-${r.status}">${esc(subagentStatusLabel(r.status))}</span></div><div class="artifact-sub">${esc(clip((r.result || r.error || r.task || '').replace(/\s+/g, ' '), 80))}</div></div>
                  <div class="artifact-btns">
                    <button type="button" class="icon-btn xs" data-action="open-subagent-modal" data-id="${attr(r.id)}" title="查看轨迹">${icon('eye', 13)}</button>
                    ${r.status === 'done' ? `<button type="button" class="icon-btn xs" data-action="quote-subagent" data-id="${attr(r.id)}" title="引用到对话">${icon('pin', 13)}</button>` : ''}
                  </div>
                </div>`,
              )
              .join('')}</div>`
          : `<div class="insp-empty">派发子智能体后，结果会汇总在这里，可一键引用回对话。</div>`
      }
    </div>
    <div class="insp-card">
      <div class="insp-card-title">${icon('repo', 15)} 检索到的仓库 <span class="count-pill">${artifacts.repos.length}</span></div>
      ${
        artifacts.repos.length
          ? `<div class="artifact-list">${artifacts.repos
              .slice(0, 8)
              .map(
                (r) => `<div class="artifact-item">
                  <div class="artifact-main"><div class="artifact-title"><button type="button" class="link-btn" data-action="github-repo-detail" data-repo="${attr(r.full_name)}">${esc(r.full_name)}</button></div><div class="artifact-sub">${icon('star', 11)} ${fmtCompact(r.stars)} · ${esc(r.language || '未知语言')} · ${esc(clip(r.description || '无描述', 46))}</div></div>
                  <button type="button" class="icon-btn xs" data-action="pin-repo" data-repo="${attr(r.full_name)}" title="引用到对话">${icon('pin', 13)}</button>
                </div>`,
              )
              .join('')}</div>`
          : `<div class="insp-empty">在对话中调用 GitHub 工具后，相关仓库会出现在这里。</div>`
      }
    </div>
    <div class="insp-card">
      <div class="insp-card-title">${icon('file', 15)} 工作区资料 <span class="count-pill">${files.length}</span></div>
      ${
        files.length
          ? `<div class="artifact-list">${files
              .map(
                (f) => `<div class="artifact-item"><div class="artifact-main"><div class="artifact-title">${esc(f.name)}</div><div class="artifact-sub">${esc(workspaceFileMeta(f))}</div></div><button type="button" class="icon-btn xs" data-action="remove-workspace-file" data-id="${attr(f.id)}" title="移除资料">${icon('x', 13)}</button></div>`,
              )
              .join('')}</div>`
          : `<div class="insp-empty">还没有工作区资料。上传 txt / md / 代码文件或图片，内容会作为本工作区对话的参考上下文。</div>`
      }
      <button type="button" class="btn btn-sm insp-full-btn" data-action="open-workspace" data-id="${attr(ws.id)}">${icon('folder', 13)} 管理工作区资料</button>
    </div>
  </div>`;
}

function renderInspectorContext(session) {
  const ctx = sessionContextState(session);
  const settings = state.settings;
  const pct = Math.min(100, Math.round((ctx.used / Math.max(1, ctx.limit)) * 100));
  const thPct = Math.round(ctx.threshold * 100);
  const { last } = getCompressionState(session);
  const generating = isGeneratingSession(session.id);
  const canCompress = !generating && ctx.compressibleCount > 0;
  return `<div class="insp-section">
    <div class="insp-card">
      <div class="insp-card-title">${icon('layers', 15)} 上下文用量</div>
      <div class="ctx-big"><b>${fmtTokens(ctx.used)}</b><span>/ ${fmtTokens(ctx.limit)} tokens（${pct}%）</span></div>
      <div class="ctx-meter"><span class="ctx-fill ${ctx.used >= ctx.limit * ctx.threshold ? 'warn' : ''}" style="width:${pct}%"></span><span class="ctx-thresh" style="left:${thPct}%" title="自动压缩阈值 ${thPct}%"></span></div>
      <div class="ctx-legend"><span>自动压缩阈值 ${thPct}%（${fmtTokens(ctx.thresholdTokens)}）</span><span>${settings.autoCompress ? '自动压缩已开启' : '自动压缩已关闭'}</span></div>
      <div class="kv-list">
        <div class="kv"><span>活跃消息</span><b>${ctx.activeCount} 条</b></div>
        <div class="kv"><span>已纳入摘要</span><b>${ctx.coveredCount} 条</b></div>
        <div class="kv"><span>可压缩较早消息</span><b>${ctx.compressibleCount} 条</b></div>
        <div class="kv"><span>保留最近消息</span><b>${settings.keepRecentMessages} 条</b></div>
      </div>
      <div class="ctx-actions">
        <button type="button" class="btn btn-primary btn-sm" data-action="manual-compress" ${canCompress ? '' : 'disabled'}>${icon('compress', 14)} 立即压缩上下文</button>
        <button type="button" class="btn btn-sm" data-action="open-settings" data-tab="generation">${icon('sliders', 13)} 压缩设置</button>
      </div>
      <div class="ctx-hint">${generating ? '该会话正在生成中，压缩暂时不可用；可切换其他会话继续操作。' : canCompress ? (ctx.used >= ctx.limit * ctx.threshold ? '当前已超过阈值，下次发送前会自动压缩。' : '当前用量低于阈值；也可以手动压缩较早消息。') : '活跃消息较少，暂无需压缩。'}</div>
    </div>
    <div class="insp-card">
      <div class="insp-card-title">${icon('compress', 15)} 最新累计摘要</div>
      ${
        last
          ? `<div class="summary-meta"><span class="tag ${last.mode === 'local' ? 'warn' : 'ok'}">${last.mode === 'local' ? '本地兜底' : '模型摘要'}</span><span>${esc(fmtDateTime(last.createdAt))}</span><span>${fmtTokens(last.beforeTokens)} → ${fmtTokens(last.afterTokens)}</span></div>
             <pre class="insp-summary">${esc(clip(last.summary || '', 1600))}</pre>`
          : `<div class="insp-empty">还没有压缩记录。当上下文接近阈值时，较早消息会被自动合并为累计摘要，完整对话仍保留在界面中。</div>`
      }
    </div>
  </div>`;
}

function renderPluginPanelPane(slot) {
  const rendered = renderPluginSlot('panel', slot.pluginId, slot.id, { data: getPluginSlotData(slot.pluginId, slot.id) });
  const inner = rendered.ok
    ? rendered.html
    : `<div class="plugin-slot-error">${icon('alert', 14)}<span>插件面板「${esc(slot.title || slot.id)}」渲染失败：${esc(rendered.error || '未知错误')}</span></div>`;
  return `<div class="plugin-slot-pane" data-plugin-slot="panel" data-plugin-id="${attr(slot.pluginId)}" data-slot-id="${attr(slot.id)}" data-slot-mode="${attr(slot.mode)}">
    <div class="plugin-slot-bar"><span class="plugin-slot-bar-name">${icon(slot.icon || 'puzzle', 13)} ${esc(slot.title || slot.id)}</span><span class="plugin-slot-badge">${esc(slot.pluginName)} · ${slot.mode === 'readonly' ? '只读视图' : '交互视图'}</span></div>
    ${inner}
  </div>`;
}

function renderInspector(session) {
  const ws = getWorkspaceForSession(session);
  const tab = state.ui.inspectorTab === 'plan' ? 'overview' : state.ui.inspectorTab || 'overview';
  const baseTabs = [
    ['overview', '概览', 'list'],
    ['artifacts', '产物', 'repo'],
    ['context', '上下文', 'compress'],
  ];
  const pluginTabs = pluginPanelSlots().map((slot) => ({
    id: `plugin:${slot.pluginId}:${slot.id}`,
    label: slot.title || slot.id,
    icon: slot.icon || 'puzzle',
    slot,
  }));
  const tabs = [...baseTabs, ...pluginTabs.map((t) => [t.id, t.label, t.icon])];
  let body = '';
  const activePluginTab = pluginTabs.find((t) => t.id === tab);
  if (activePluginTab) body = renderPluginPanelPane(activePluginTab.slot);
  else if (tab === 'artifacts') body = renderInspectorArtifacts(session, ws);
  else if (tab === 'context') body = renderInspectorContext(session);
  else body = renderInspectorOverview(session, ws);
  return `<aside class="inspector ${state.ui.inspectorOpen ? 'open' : ''}" id="inspector" aria-label="任务面板">
    <div class="inspector-head">
      <div class="insp-tabs" role="tablist">
        ${tabs
          .map(
            ([id, label, ic]) => `<button type="button" class="insp-tab ${tab === id ? 'active' : ''}" data-action="set-inspector-tab" data-tab="${id}">${icon(ic, 14)} ${label}</button>`,
          )
          .join('')}
      </div>
      <button type="button" class="icon-btn sm" data-action="toggle-inspector" title="收起任务面板">${icon('x', 15)}</button>
    </div>
    <div class="inspector-body">${body}</div>
  </aside>`;
}

/* ----------------------------------- Pages ---------------------------------- */

function pageHead(title, subtitle, actions = '') {
  return `<header class="page-head">
    ${renderSidebarOpenBtn()}
    <div class="page-head-text"><h1>${esc(title)}</h1>${subtitle ? `<p>${esc(subtitle)}</p>` : ''}</div>
    <div class="page-head-actions">${actions}</div>
  </header>`;
}

function renderSkillEntityCard(s) {
  const packNames = { hig: 'Apple HIG 原文', web: 'modern-web-guidance 指南', demolab: 'demolab', ecc: 'ECC 精选' };
  const tagOf =
    s.source === 'bundled'
      ? `<span class="minor-tag accent" title="离线内置知识包：${attr(packNames[s.pack] || s.pack || '')}">${esc(packNames[s.pack] || '知识包')}</span>`
      : s.source === 'installed'
        ? '<span class="minor-tag">已安装 · 纯 SKILL.md</span>'
        : s.builtin
          ? '<span class="minor-tag">内置</span>'
          : '<span class="minor-tag accent">自定义</span>';
  return `<div class="entity-card ${s.enabled ? '' : 'is-off'}" data-skill-id="${attr(s.id)}">
    <div class="entity-head">
      <span class="entity-ic">${icon(s.icon || 'sparkles', 18)}</span>
      <div class="entity-title-wrap">
        <div class="entity-title">${esc(s.name)} ${tagOf}</div>
        <code class="cmd">/${esc(s.command)}</code>
      </div>
      <label class="switch" title="${s.enabled ? '点击停用' : '点击启用'}">
        <input type="checkbox" data-change="toggle-skill" data-id="${attr(s.id)}" ${s.enabled ? 'checked' : ''} aria-label="启用 ${attr(s.name)}">
        <span class="switch-track"></span>
      </label>
    </div>
    <p class="entity-desc">${esc(s.description || '未填写说明')}</p>
    ${s.prerequisite && s.prerequisite.ready === false ? `<div class="plugin-preflight-line warn">${icon('info', 13)}<span>需要配置 ${esc((s.prerequisite.env || []).join(' / ') || '外部服务')} 才能运行完整流程（${esc(s.prerequisite.code || 'NEED_SETUP')}）；可先读取技能说明。</span></div>` : ''}
    ${s.path ? `<div class="plugin-conversion-note">${icon('bookOpen', 12)} 按需读取 <code>${esc(s.path)}</code>${s.offline ? ' · 离线可用' : ''}</div>` : ''}
    <details class="entity-prompt"><summary>查看指令模板</summary><pre>${esc(s.prompt)}</pre></details>
    <div class="entity-actions">
      <button type="button" class="btn btn-sm" data-action="skill-try" data-cmd="${attr(s.command)}">${icon('message', 13)} 在对话中使用</button>
      ${!s.builtin ? `<button type="button" class="link-btn" data-action="skill-edit" data-id="${attr(s.id)}">${icon('edit', 13)} 编辑</button><button type="button" class="link-btn danger" data-action="skill-delete-confirm" data-id="${attr(s.id)}">${icon('trash', 13)} 删除</button>` : ''}
    </div>
  </div>`;
}

function renderSkillsHubPanel(inModal = false) {
  const builtin = state.skills.filter((s) => s.builtin && s.source !== 'bundled');
  const packed = state.skills.filter((s) => s.builtin && s.source === 'bundled');
  const installed = state.skills.filter((s) => s.source === 'installed');
  const custom = state.skills.filter((s) => !s.builtin && s.source !== 'installed');
  const enabledCount = state.skills.filter((s) => s.enabled).length;
  const packs = state.skillPacks && typeof state.skillPacks === 'object' ? state.skillPacks : null;
  return `<div class="skills-hub-panel" data-skills-hub-panel aria-label="技能中枢技能管理">
    ${inModal
      ? `<div class="skills-hub-actions skills-hub-actions-modal"><span class="muted">${enabledCount} / ${state.skills.length} 已启用 · 内置与自定义技能统一由技能中枢自动路由、按需读取正文</span><button type="button" class="btn btn-primary btn-sm" data-action="skill-new">${icon('plus', 14)} 新建技能</button></div>`
      : `<div class="skills-hub-head">
      <div class="skills-hub-heading">
        <h3>${icon('sparkles', 15)} 技能管理</h3>
        <p>内置技能与知识包可单独开关，自定义技能可新建、编辑、删除或直接用 <code>/命令</code> 注入对话；AI 调用时统一由技能中枢自动路由、按需读取正文。</p>
      </div>
      <div class="skills-hub-actions">
        <span class="muted">${enabledCount} / ${state.skills.length} 已启用</span>
        <button type="button" class="btn btn-primary btn-sm" data-action="skill-new">${icon('plus', 14)} 新建技能</button>
      </div>
    </div>`}
    ${packs ? `<div class="pack-banner"><span class="pack-banner-ic">${icon('bookOpen', 16)}</span><div><strong>离线知识包已内置</strong><span>${Number(packs.higPages || packs.appleHigPages || 0)} 篇完整 Apple HIG 原文 · ${Number(packs.modernWebGuides || 0)} 篇 modern-web 指南 · demolab 4 技能 · ECC 精选技能；共 ${Number(packs.fileCount || 0)} 个文件（${(Number(packs.bytes || 0) / 1048576).toFixed(1)} MB），不联网即可检索与读取。</span></div></div>` : ''}
    <div class="section-row"><h2>内置技能</h2><span class="muted">${builtin.length} 个 · 可单独开关</span></div>
    <div class="card-grid hub-skill-grid">${builtin.map(renderSkillEntityCard).join('')}</div>
    ${packed.length ? `<div class="section-row"><h2>内置知识包技能</h2><span class="muted">${packed.length} 个 · 依赖 Apple HIG / modern-web-guidance / demolab / ECC（MIT / Apache-2.0）</span></div><div class="card-grid hub-skill-grid">${packed.map(renderSkillEntityCard).join('')}</div>` : ''}
    ${installed.length ? `<div class="section-row"><h2>已安装技能</h2><span class="muted">${installed.length} 个 · 纯 SKILL.md，安装时不执行任何脚本</span></div><div class="card-grid hub-skill-grid">${installed.map(renderSkillEntityCard).join('')}</div>` : ''}
    <div class="section-row"><h2>我的技能</h2><span class="muted">${custom.length} 个自定义技能</span></div>
    ${
      custom.length
        ? `<div class="card-grid hub-skill-grid">${custom.map(renderSkillEntityCard).join('')}</div>`
        : `<div class="empty-dashed"><span class="entity-ic">${icon('sparkles', 20)}</span><div><strong>还没有自定义技能</strong><p>把反复使用的提示词固化为 / 指令，例如 /代码评审、/周报模板；创建后会在这里管理，并由技能中枢统一按需调用。</p></div><button type="button" class="btn btn-primary btn-sm" data-action="skill-new">${icon('plus', 14)} 新建技能</button></div>`
    }
  </div>`;
}

function pluginStatusMeta(p) {
  if (p.status === 'active') return { label: '运行中', cls: 'active' };
  if (p.status === 'loading') return { label: '加载中', cls: 'loading' };
  if (p.status === 'error') return { label: '加载失败', cls: 'error' };
  if (p.status === 'blocked') return { label: '不兼容', cls: 'blocked' };
  return { label: '已停用', cls: 'off' };
}

function pluginIconUrl(p) {
  if (!p.icon) return '';
  const rel = String(p.icon)
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return rel ? `/plugins/${encodeURIComponent(p.id)}/${rel}` : '';
}

function renderPluginCard(p) {
  const meta = pluginStatusMeta(p);
  const preflight = p.preflight && typeof p.preflight === 'object' ? p.preflight : null;
  const blocked = p.compat?.ok === false || preflight?.installable === false || p.status === 'blocked';
  const kindLabel = p.kind === 'dsh' ? 'DSH 兼容' : 'boundlss 原生';
  const isV2 = Number(p.manifestVersion) >= 2;
  const iconUrl = pluginIconUrl(p);
  const tools = Array.isArray(p.tools) ? p.tools : [];
  const caps = [];
  if (p.toolCount) caps.push(`${icon('terminal', 12)} 工具 ${p.toolCount}`);
  if (p.sectionCount) caps.push(`${icon('book', 12)} 提示词 ${p.sectionCount}`);
  if (p.hookCount) caps.push(`${icon('bolt', 12)} 钩子 ${p.hookCount}`);
  if (p.panelCount) caps.push(`${icon('panelRight', 12)} 右栏 ${p.panelCount}`);
  if (p.settingsCount) caps.push(`${icon('sliders', 12)} 设置卡 ${p.settingsCount}`);
  if (p.inputActionCount) caps.push(`${icon('message', 12)} 输入动作 ${p.inputActionCount}`);
  if (p.rendererCount) caps.push(`${icon('sparkles', 12)} 结果渲染 ${p.rendererCount}`);
  if (p.commandCount) caps.push(`${icon('terminal', 12)} 命令 ${p.commandCount}`);
  const declaredCaps = Array.isArray(p.capabilities) ? p.capabilities.filter((c) => typeof c === 'string' && c) : [];
  const conversion = p.conversion && typeof p.conversion === 'object' ? p.conversion : null;
  const backups = Array.isArray(p.history) ? p.history : [];
  const backupCount = Math.max(Number(p.backupCount) || 0, backups.length);
  const preflightProblems = preflight && Array.isArray(preflight.problems) ? preflight.problems : [];
  const warnings = preflightProblems.filter((x) => x && x.severity !== 'error');
  const incompatIssues = pluginIncompatibilityIssues(p);
  const canConfig = (Array.isArray(p.configFields) && p.configFields.length > 0) || !!p.hasConfig;
  const shimmed = Array.isArray(p.compat?.shimmed) ? p.compat.shimmed : [];
  const toggleTitle = blocked ? '该插件未通过兼容或预检，暂不能启用' : p.enabled ? '点击停用' : '点击启用';
  return `<article class="plugin-card card status-${attr(p.status || 'inactive')} ${blocked ? 'is-blocked' : ''} ${p.enabled ? '' : 'is-off'}" data-plugin-id="${attr(p.id)}">
    <div class="plugin-main">
      <div class="plugin-emblem ${iconUrl ? 'has-img' : ''}">
        ${iconUrl ? `<img src="${attr(iconUrl)}" alt="" draggable="false" onerror="this.remove()">` : icon('puzzle', 22)}
        <span class="plugin-led ${attr(meta.cls)}" title="${attr(meta.label)}"></span>
      </div>
      <div class="plugin-info">
        <div class="plugin-title-row">
          <strong class="plugin-name">${esc(p.name || p.id)}</strong>
          <span class="plugin-version">v${esc(p.version || '0.0.0')}</span>
          <span class="plugin-kind ${p.kind === 'dsh' ? 'dsh' : 'native'}">${esc(kindLabel)}</span>
          ${isV2 ? `<span class="plugin-kind v2" title="清单 v2：能力声明 + 扩展点 + UI 插槽">${icon('shieldCheck', 11)} 清单 v2</span>` : ''}
          ${conversion ? `<span class="plugin-kind v2" title="由底层核心转换内核自动转换">${icon('bolt', 11)} 内核转换</span>` : ''}
          <span class="plugin-status ${attr(meta.cls)}">${meta.cls === 'loading' ? '<span class="spinner-dot sm"></span>' : ''}${esc(meta.label)}</span>
          <label class="switch plugin-switch" title="${attr(toggleTitle)}">
            <input type="checkbox" data-change="plugin-toggle" data-id="${attr(p.id)}" ${p.enabled ? 'checked' : ''} ${blocked ? 'disabled' : ''} aria-label="启用 ${attr(p.name || p.id)}">
            <span class="switch-track"></span>
          </label>
        </div>
        <p class="plugin-desc">${esc(p.description || '这个插件还没有填写说明。')}</p>
        <div class="plugin-caps">
          ${caps.length ? caps.map((c) => `<span class="plugin-cap">${c}</span>`).join('') : `<span class="plugin-cap ghost">未注册扩展点</span>`}
          ${shimmed.length ? `<span class="plugin-shim" title="运行时兼容层：${attr(shimmed.join('、'))}">${icon('shieldCheck', 12)} 兼容垫片 ${shimmed.length}</span>` : ''}
        </div>
        ${declaredCaps.length ? `<div class="plugin-declared-caps" title="插件清单 v2 声明的能力；未声明即不可调用"><span class="plugin-declared-label">capabilities</span>${declaredCaps.slice(0, 12).map((c) => `<code class="plugin-cap-code">${esc(c)}</code>`).join('')}${declaredCaps.length > 12 ? `<span class="muted">+${declaredCaps.length - 12}</span>` : ''}</div>` : ''}
        ${conversion ? `<div class="plugin-conversion-note" title="插件来源格式与核心转换结果">${icon('bolt', 12)} 核心转换自 ${esc(conversion.sourceFormatLabel || conversion.sourceFormat || '未知格式')}${conversion.engine ? ` · 引擎 ${esc(String(conversion.engine))}${conversion.engineVersion ? ` ${esc(String(conversion.engineVersion))}` : ''}` : ''}</div>` : ''}
        ${tools.length ? `<div class="plugin-tool-chips">${tools.slice(0, 8).map((n) => `<code>${esc(n)}</code>`).join('')}${tools.length > 8 ? `<span class="muted">+${tools.length - 8}</span>` : ''}</div>` : ''}
        ${preflight && (!preflight.ok || warnings.length) && !p.error ? `<div class="plugin-preflight-line ${preflight.installable === false ? 'bad' : 'warn'}">${icon(preflight.installable === false ? 'alert' : 'info', 13)}<span>${esc(clip(pluginPreflightText(preflight), 260))}</span></div>` : ''}
        ${p.error ? `<div class="plugin-error">${icon('alert', 14)}<span>${esc(clip(p.error, 320))}</span></div>` : ''}
        ${warnings.length && !blocked ? `<details class="plugin-preflight-details"><summary>${icon('info', 12)} 查看预检提示详情（${warnings.length} 条）</summary><ul>${warnings.slice(0, 6).map((w) => `<li><b>${esc(w.title || '提示')}</b>${w.missing ? ` · 缺什么：${esc(w.missing)}` : ''}${w.reason ? ` · 原因：${esc(w.reason)}` : ''}${w.fix ? ` · 建议：${esc(w.fix)}` : ''}</li>`).join('')}</ul></details>` : ''}
      </div>
    </div>
    <div class="plugin-card-foot">
      ${backups.length ? `<details class="plugin-history"><summary>历史版本 ${backups.length}</summary><ul>${backups.slice(0, 5).map((h) => `<li><code>${esc(h.version || '未知')}</code><span>${esc(h.time || h.timestamp || h.backupId || '')}</span></li>`).join('')}</ul></details>` : `<span class="plugin-foot-note">${icon('shieldCheck', 12)} 升级前自动备份 · 失败自动回滚</span>`}
      <div class="plugin-action-row">
        ${canConfig ? `<button type="button" class="btn btn-sm" data-action="plugin-config-open" data-id="${attr(p.id)}" ${blocked ? 'disabled' : ''}>${icon('sliders', 13)} 配置</button>` : ''}
        ${incompatIssues.length ? `<button type="button" class="btn btn-sm plugin-ai-upgrade-btn" data-action="plugin-ai-upgrade" data-id="${attr(p.id)}" data-name="${attr(p.name || p.id)}" title="检测到不兼容：${attr(clip(incompatIssues.join('；'), 180))}。点击发送到工作区，交给当前连接的 AI 自动升级并生效（保留旧版备份，失败自动回滚）">${icon('sparkles', 13)} 发送到工作区升级</button>` : ''}
        ${backupCount ? `<button type="button" class="btn btn-sm" data-action="plugin-rollback" data-id="${attr(p.id)}" title="回滚到最近一次备份（共 ${backupCount} 个历史备份）">${icon('refresh', 13)} 回滚${backupCount > 1 ? ` (${backupCount})` : ''}</button>` : ''}
        <button type="button" class="btn btn-sm" data-action="plugin-reload" data-id="${attr(p.id)}" ${p.enabled && !blocked ? '' : 'disabled'} title="不重启程序重新加载插件">${icon('refresh', 13)} 重载</button>
        <button type="button" class="link-btn danger" data-action="plugin-remove-confirm" data-id="${attr(p.id)}">${icon('trash', 13)} 移除</button>
      </div>
    </div>
  </article>`;
}

function renderBuiltinBrowserCard() {
  const enabled = state.settings?.enableBrowser !== false;
  const statusLabel = enabled ? '运行中' : '已停用';
  const toggleTitle = enabled ? '点击停用内置无头浏览器' : '点击启用内置无头浏览器';
  return `<article class="native-plugin-card card${enabled ? '' : ' is-off'}" data-native-plugin="browser">
    <div class="plugin-main">
      <div class="plugin-emblem">
        ${icon('globe', 22)}
        <span class="plugin-led ${enabled ? 'active' : 'off'}" title="内置${statusLabel}"></span>
      </div>
      <div class="plugin-info">
        <div class="plugin-title-row">
          <strong class="plugin-name">无头浏览器</strong>
          <span class="plugin-kind native">Rust 原生 · 内置</span>
          <span class="plugin-status ${enabled ? 'active' : 'off'}">${statusLabel}</span>
          <label class="switch plugin-switch" title="${attr(toggleTitle)}">
            <input type="checkbox" data-change="builtin-plugin-toggle" data-plugin="browser" ${enabled ? 'checked' : ''} aria-label="启用内置无头浏览器">
            <span class="switch-track"></span>
          </label>
        </div>
        <p class="plugin-desc">Rust 原生自带浏览器插件：复用系统 Edge / Chrome 无头模式，零额外运行时。给 AI 提供紧凑页面快照、元素引用操作、截图与后台保活复用，完整接入 ToolHost 权限判定、自动审查、审计日志与运行中心。${enabled ? '' : ' 开关已关闭：AI 工具列表与提示词中不再暴露 browser，重新开启立即恢复。'}</p>
        <div class="plugin-card-meta">
          <div class="plugin-caps">
            <span class="plugin-cap">${icon('terminal', 12)} 工具 ${enabled ? 1 : 0}</span>
            <span class="plugin-cap">${icon('globe', 12)} 后台保活</span>
            <span class="plugin-cap">${icon('shieldCheck', 12)} 五档权限</span>
            <span class="plugin-cap">${icon('bolt', 12)} 空闲自动回收</span>
          </div>
          <div class="plugin-tool-chips"><code>browser</code></div>
          <span class="native-plugin-badge">${icon('sparkles', 13)} ${enabled ? '开箱即用' : '开关已关'}</span>
        </div>
      </div>
    </div>
  </article>`;
}

function renderBuiltinComputerCard() {
  const enabled = state.settings?.enableComputer !== false;
  const statusLabel = enabled ? '运行中' : '已停用';
  const toggleTitle = enabled ? '点击停用 Rust 电脑操作' : '点击启用 Rust 电脑操作';
  return `<article class="native-plugin-card card${enabled ? '' : ' is-off'}" data-native-plugin="computer">
    <div class="plugin-main">
      <div class="plugin-emblem">
        ${icon('monitor', 22)}
        <span class="plugin-led ${enabled ? 'active' : 'off'}" title="内置${statusLabel}"></span>
      </div>
      <div class="plugin-info">
        <div class="plugin-title-row">
          <strong class="plugin-name">电脑操作</strong>
          <span class="plugin-kind native">Rust 原生 · 内置</span>
          <span class="plugin-status ${enabled ? 'active' : 'off'}">${statusLabel}</span>
          <label class="switch plugin-switch" title="${attr(toggleTitle)}">
            <input type="checkbox" data-change="builtin-plugin-toggle" data-plugin="computer" ${enabled ? 'checked' : ''} aria-label="启用 Rust 电脑操作">
            <span class="switch-track"></span>
          </label>
        </div>
        <p class="plugin-desc">Rust 原生桌面控制核心：直接调用 Win32 API 枚举应用与窗口、读取 Win32 控件树快照与控件引用、窗口 PNG 截图、激活窗口，以及鼠标点击/拖拽/滚动与键盘输入/组合键。坐标按目标窗口归一化 0-1000，完整接入 ToolHost 权限判定、自动审查、审计日志与运行中心。${enabled ? '' : ' 开关已关闭：AI 工具列表与提示词中不再暴露 computer，重新开启立即恢复。'}</p>
        <div class="plugin-card-meta">
          <div class="plugin-caps">
            <span class="plugin-cap">${icon('terminal', 12)} 工具 ${enabled ? 1 : 0}</span>
            <span class="plugin-cap">${icon('monitor', 12)} 窗口/控件树</span>
            <span class="plugin-cap">${icon('shieldCheck', 12)} 五档权限</span>
            <span class="plugin-cap">${icon('bolt', 12)} Win32 原生</span>
          </div>
          <div class="plugin-tool-chips"><code>computer</code></div>
          <span class="native-plugin-badge">${icon('sparkles', 13)} ${enabled ? '开箱即用' : '开关已关'}</span>
        </div>
      </div>
    </div>
  </article>`;
}

function renderBuiltinSkillsCard() {
  const enabled = state.settings?.enableSkills !== false;
  const statusLabel = enabled ? '运行中' : '已停用';
  const toggleTitle = enabled ? '点击停用技能中枢' : '点击启用技能中枢';
  const skillCount = Array.isArray(state.skills) ? state.skills.length : 0;
  const packStats = state.skillPacks || {};
  return `<article class="native-plugin-card card${enabled ? '' : ' is-off'}" data-native-plugin="skills">
    <div class="plugin-main">
      <div class="plugin-emblem skills-hub-open" data-action="skills-hub-open" role="button" tabindex="0" title="打开技能管理">
        ${icon('sparkles', 22)}
        <span class="plugin-led ${enabled ? 'active' : 'off'}" title="内置${statusLabel}"></span>
      </div>
      <div class="plugin-info">
        <div class="plugin-title-row">
          <strong class="plugin-name skills-hub-open" data-action="skills-hub-open" role="button" tabindex="0" title="打开技能管理">技能中枢</strong>
          <span class="plugin-kind native">Rust 原生 · 内置</span>
          <span class="plugin-status ${enabled ? 'active' : 'off'}">${statusLabel}</span>
          <label class="switch plugin-switch" title="${attr(toggleTitle)}">
            <input type="checkbox" data-change="builtin-plugin-toggle" data-plugin="skills" ${enabled ? 'checked' : ''} aria-label="启用技能中枢">
            <span class="switch-track"></span>
          </label>
        </div>
        <p class="plugin-desc">把内置知识包与已安装技能整合为单个 AI 自动路由插件：只向模型暴露一个 <code>skill</code> 工具，按任务自动选出最匹配的技能并仅加载该 SKILL.md，不再常驻 9 份工具定义与技能目录，未命中时直接通用作答；需要时再按需检索原文或执行对比度、CSS token、无障碍检查。${enabled ? '' : ' 开关已关闭：AI 工具列表与提示词中不再暴露 skill，/技能命令 也不展开。'}</p>
        <div class="plugin-card-meta">
          <div class="plugin-caps">
            <span class="plugin-cap">${icon('terminal', 12)} 工具 ${enabled ? 1 : 0}</span>
            <span class="plugin-cap">${icon('bolt', 12)} 自动路由</span>
            <span class="plugin-cap">${icon('layers', 12)} 按需加载</span>
            <span class="plugin-cap">${icon('book', 12)} ${skillCount || 14} 个技能${packStats.fileCount ? ` · ${packStats.fileCount} 篇离线资料` : ''}</span>
          </div>
          <div class="plugin-tool-chips"><code>skill</code></div>
          <span class="native-plugin-badge">${icon('sparkles', 13)} ${enabled ? '开箱即用 · 省 Token' : '开关已关'}</span>
        </div>
      </div>
    </div>
  </article>`;
}

function renderBuiltinDiagnoseCard() {
  const enabled = state.settings?.enableDiagnoseFix !== false;
  const statusLabel = enabled ? '运行中' : '已停用';
  const toggleTitle = enabled ? '点击停用 Rust 诊断修复' : '点击启用 Rust 诊断修复';
  return `<article class="native-plugin-card card${enabled ? '' : ' is-off'}" data-native-plugin="diagnose">
    <div class="plugin-main">
      <div class="plugin-emblem">
        ${icon('pulse', 22)}
        <span class="plugin-led ${enabled ? 'active' : 'off'}" title="内置${statusLabel}"></span>
      </div>
      <div class="plugin-info">
        <div class="plugin-title-row">
          <strong class="plugin-name">诊断与修复基线</strong>
          <span class="plugin-kind native">Rust 原生 · 内置</span>
          <span class="plugin-status ${enabled ? 'active' : 'off'}">${statusLabel}</span>
          <label class="switch plugin-switch" title="${attr(toggleTitle)}">
            <input type="checkbox" data-change="builtin-plugin-toggle" data-plugin="diagnose" ${enabled ? 'checked' : ''} aria-label="启用 Rust 诊断修复">
            <span class="switch-track"></span>
          </label>
        </div>
        <p class="plugin-desc">Rust 原生代码故障诊断基线：采集 git HEAD/分支/改动状态，运行复现或测试命令并保存退出码、stdout/stderr、稳定指纹与 JSON 证据文件；修复后用 verify 与基线指纹比对复验。配合文件工具与自动检查点完成「先证明失败、再定位根因、最后原入口复验」闭环。${enabled ? '' : ' 开关已关闭：AI 工具列表与提示词中不再暴露 diagnose。'}</p>
        <div class="plugin-card-meta">
          <div class="plugin-caps">
            <span class="plugin-cap">${icon('terminal', 12)} 工具 ${enabled ? 1 : 0}</span>
            <span class="plugin-cap">${icon('pulse', 12)} 失败指纹</span>
            <span class="plugin-cap">${icon('shieldCheck', 12)} 五档权限</span>
            <span class="plugin-cap">${icon('clock', 12)} 基线证据留档</span>
          </div>
          <div class="plugin-tool-chips"><code>diagnose</code></div>
          <span class="native-plugin-badge">${icon('sparkles', 13)} ${enabled ? '开箱即用' : '开关已关'}</span>
        </div>
      </div>
    </div>
  </article>`;
}

function renderPluginConversionPlan(plan) {
  if (!plan || typeof plan !== 'object') return '';
  const already = plan.alreadyUsable === true;
  const ok = plan.convertible === true;
  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  const blockers = Array.isArray(plan.blockers) ? plan.blockers : [];
  const features = Array.isArray(plan.features) ? plan.features : [];
  const targetLabel = plan.targetManifestLabel || (Number(plan.targetManifest) === 2 ? '清单 v2' : '兼容模式清单 v1');
  return `<div class="plugin-conversion ${already ? 'ok' : ok ? 'ready' : 'bad'}" data-conversion-plan="1">
    <div class="plugin-conversion-head">
      ${icon(already ? 'shieldCheck' : ok ? 'bolt' : 'alert', 15)}
      <strong>${already ? '已是可用插件' : ok ? '核心转换计划' : '暂不能自动转换'}</strong>
      ${plan.sourceFormatLabel ? `<span class="plugin-conversion-format">${esc(plan.sourceFormatLabel)}</span>` : ''}
      ${ok || already ? `<span class="plugin-conversion-target">${icon('sliders', 11)} 目标：${esc(targetLabel)}</span>` : ''}
    </div>
    ${plan.summary ? `<p class="plugin-conversion-summary">${esc(plan.summary)}</p>` : ''}
    ${steps.length ? `<ol class="plugin-conversion-steps">${steps.map((s) => `<li><b>${esc(s.title || '')}</b><span>${esc(s.detail || '')}</span></li>`).join('')}</ol>` : ''}
    ${features.length ? `<div class="plugin-conversion-tags">${features.slice(0, 10).map((f) => `<span class="plugin-cap">${esc(f)}</span>`).join('')}</div>` : ''}
    ${blockers.length ? `<ul class="plugin-conversion-blockers">${blockers.slice(0, 20).map((b) => `<li>${icon('alert', 12)}<span>${esc(b)}</span></li>`).join('')}${blockers.length > 20 ? `<li>${icon('alert', 12)}<span>另有 ${blockers.length - 20} 项阻断未显示</span></li>` : ''}</ul>` : ''}
    ${plan.targetReason ? `<p class="plugin-conversion-reason">${esc(plan.targetReason)}</p>` : ''}
  </div>`;
}

function renderPluginStarterRow() {
  const examples = [
    { id: 'boundlss-text-kit', title: '文本工具', desc: '原生清单 v2：文本统计、时间戳换算与 Config 表单', icon: 'edit' },
    { id: 'boundlss-https-query', title: 'HTTPS 查询', desc: '声明 http.fetch，带右侧面板、设置卡与查询工具', icon: 'globe' },
    { id: 'boundlss-workspace-report', title: '工作区报告生成', desc: '提示词、钩子、命令、右栏、设置与结果渲染全套插槽', icon: 'repo' },
  ];
  return `<div class="plugin-starters card">
    <div class="plugin-starters-head">
      <div class="plugin-starters-title">
        <span class="plugin-starters-ic">${icon('sparkles', 15)}</span>
        <div><strong>官方示例与插件模板</strong><span>点「植入」接入示例，或基于模板新建清单 v2 插件；全部走预检与能力门控。</span></div>
      </div>
      <button type="button" class="btn btn-sm" data-action="plugin-template-create" ${!isLocal() ? 'disabled' : ''}>${icon('plus', 13)} 新建插件模板</button>
    </div>
    <div class="plugin-starter-grid">
      ${examples
        .map(
          (e) => `<button type="button" class="plugin-starter" data-action="plugin-example-install" data-id="${attr(e.id)}" ${!isLocal() ? 'disabled' : ''}>
            <span class="plugin-starter-head">
              <span class="plugin-starter-ic">${icon(e.icon, 16)}</span>
              <span class="plugin-starter-text"><strong>${esc(e.title)}</strong><small>${esc(e.desc)}</small></span>
            </span>
            <span class="plugin-starter-foot">
              <span class="plugin-starter-code">${esc(e.id)}</span>
              <span class="plugin-starter-cta">植入 ${icon('chevronRight', 12)}</span>
            </span>
          </button>`,
        )
        .join('')}
    </div>
  </div>`;
}

function compactPluginsDir(dir) {
  const s = String(dir || '');
  const m = s.match(/^[A-Za-z]:\\Users\\[^\\]+\\AppData\\Local\\(.+)$/i);
  return m ? `%LOCALAPPDATA%\\${m[1]}` : s;
}
function renderPluginsView() {
  const stats = pluginRuntimeStats();
  const loading = !!state.ui.pluginsLoading;
  const error = state.ui.pluginsError || '';
  const plugins = state.plugins || [];
  const builtinCard = isLocal()
    ? renderBuiltinBrowserCard() + renderBuiltinComputerCard() + renderBuiltinDiagnoseCard() + renderBuiltinSkillsCard()
    : '';
  const pageActions = `<button type="button" class="btn" data-action="plugin-scan-dsh" ${!isLocal() ? 'disabled' : ''}>${icon('search', 15)} 扫描 DSH 插件</button><button type="button" class="btn btn-primary" data-action="plugin-install-open" ${!isLocal() ? 'disabled' : ''}>${icon('plus', 15)} 植入插件</button>`;
  let listHtml = '';
  if (!isLocal()) {
    listHtml = `<div class="empty-dashed plugin-empty">
      <span class="entity-ic">${icon('puzzle', 22)}</span>
      <div><strong>插件插槽只在桌面版开放</strong><p>工作台版无法读写本机插件目录；请在 boundlss 桌面版或自解压安装版里植入插件。</p></div>
    </div>`;
  } else {
    let items = builtinCard;
    if (loading && !plugins.length) {
      items += `<div class="plugin-loading card"><span class="spinner"></span><span>正在读取插件插槽…</span></div>`;
    } else if (error && !plugins.length) {
      items += `<div class="plugin-load-error card">
        <div class="gh-error-head">${icon('alert', 18)}<strong>读取插件目录失败</strong></div>
        <p>${esc(error)}</p>
        <button type="button" class="btn btn-sm btn-primary" data-action="plugin-refresh">${icon('refresh', 13)} 重试</button>
      </div>`;
    } else if (plugins.length) {
      // 已植入插件紧跟在工坊总览（含官方示例与模板）下方。
      items += plugins.map(renderPluginCard).join('');
    }
    listHtml = `<div class="plugin-list">${items}</div>`;
  }
  return `<section class="view view-page plugins-view">
    ${pageHead('插件', '把能力像卡带插进工作台：兼容 DSH 与清单 v2；接入即生效，停用即摘除。', pageActions)}
    <div class="page-body">
      <div class="plugin-deck">
        <div class="plugin-deck-top">
          <div class="plugin-deck-copy">
            <div class="plugin-deck-meta">
              <span class="plugin-deck-kicker">${icon('puzzle', 14)} 插件插槽</span>
              ${state.ui.pluginsDir ? `<span class="plugin-dir" title="${attr(state.ui.pluginsDir)}">${icon('folder', 12)}<span class="plugin-dir-path">${esc(compactPluginsDir(state.ui.pluginsDir))}</span></span>` : ''}
            </div>
            <div class="plugin-deck-heading">
              <h2>自己的插件工坊</h2>
              <p>DSH 兼容 · 清单 v2 · 四类 UI 插槽</p>
            </div>
          </div>
          <div class="plugin-deck-stats">
            <div class="plugin-stat"><b>${stats.installed}</b><span>已植入</span></div>
            <div class="plugin-stat live"><b>${stats.active}</b><span>运行中</span></div>
            <div class="plugin-stat"><b>${stats.tools}</b><span>工具</span></div>
            <div class="plugin-stat"><b>${stats.sections + stats.hooks}</b><span>提示词 / 钩子</span></div>
          </div>
        </div>
        ${isLocal() ? renderPluginStarterRow() : ''}
      </div>
      ${error && plugins.length ? `<div class="plugin-inline-error">${icon('alert', 14)} ${esc(error)} <button type="button" class="link-btn" data-action="plugin-refresh">重新读取</button></div>` : ''}
      ${loading && plugins.length ? `<div class="plugin-inline-loading"><span class="spinner-dot"></span> 正在整理插件插槽…</div>` : ''}
      ${listHtml}
    </div>
  </section>`;
}

/* ---------------------------------- Archive --------------------------------- */

function renderArchivePanel() {
  const archived = archivedSessionsSorted();
  const query = String(state.ui.archiveQuery || '').trim().toLowerCase();
  let visibleCount = 0;
  const rows = archived
    .map((s) => {
      const ws = state.workspaces.find((w) => w.id === s.workspaceId);
      const msgs = Array.isArray(s.messages) ? s.messages : [];
      const lastText = [...msgs]
        .reverse()
        .find((m) => m && (m.type === 'user' || m.type === 'assistant') && String(m.content || '').trim());
      const preview = lastText ? clip(String(lastText.content || '').replace(/\s+/g, ' ').trim(), 96) : '暂无消息内容';
      const archivedAt = Number(s.archivedAt) || Number(s.updatedAt) || Date.now();
      const haystack = [s.title, ws ? ws.name : '', lastText ? lastText.content : ''].join('\n').toLowerCase();
      const show = !query || haystack.includes(query);
      if (show) visibleCount++;
      return `<article class="archive-card card" data-session-id="${attr(s.id)}" data-search="${attr(haystack)}" ${show ? '' : 'hidden'}>
        <div class="archive-card-main">
          <div class="archive-card-head">
            <button type="button" class="archive-card-title" data-action="open-session" data-id="${attr(s.id)}" title="打开查看已归档对话">${esc(s.title)}</button>
            <span class="archive-tag">${icon('archive', 11)} 已归档</span>
          </div>
          <p class="archive-card-preview">${esc(preview)}</p>
          <div class="archive-card-meta">
            <span>${icon('folder', 12)} ${esc(ws ? ws.name : '已删除工作区')}</span>
            <span>${icon('message', 12)} ${msgs.length} 条消息</span>
            <span>${icon('clock', 12)} 归档于 ${esc(fmtDateTime(archivedAt))}</span>
          </div>
        </div>
        <div class="archive-card-actions">
          <button type="button" class="btn btn-sm" data-action="open-session" data-id="${attr(s.id)}">${icon('eye', 13)} 查看</button>
          <button type="button" class="btn btn-sm btn-primary-soft" data-action="unarchive-session" data-id="${attr(s.id)}">${icon('refresh', 13)} 恢复</button>
          <button type="button" class="btn btn-sm btn-danger-soft" data-action="delete-session-confirm" data-id="${attr(s.id)}" title="永久删除该已归档对话">${icon('trash', 13)} 删除</button>
        </div>
      </article>`;
    })
    .join('');
  return `<section class="settings-section settings-archive" aria-label="归档对话">
    <div class="settings-archive-head">
      <div class="settings-archive-heading">
        <h3>${icon('archive', 16)} 归档对话</h3>
        <p>归档只是从工作区会话列表收起，不会删除任何消息；可在这里只读查看、恢复或永久删除。</p>
      </div>
      <span class="archive-total">${icon('archive', 14)} 共 ${archived.length} 条</span>
    </div>
    ${
      archived.length
        ? `<div class="archive-toolbar card">
            <div class="search-input-wrap">${icon('search', 16)}<input id="archive-search" type="text" data-input="archive-search" value="${attr(state.ui.archiveQuery || '')}" placeholder="搜索归档对话标题或消息内容…" autocomplete="off" aria-label="搜索归档对话"></div>
            <span class="archive-toolbar-hint">${icon('info', 13)} 「查看」只读浏览；「恢复」放回原工作区。</span>
          </div>
          <div class="archive-list" id="archive-list">${rows}</div>
          <div class="archive-no-match card" id="archive-no-match" ${visibleCount ? 'hidden' : ''}>${icon('search', 16)} <span id="archive-no-match-text">没有匹配「${esc(state.ui.archiveQuery || '')}」的归档对话</span></div>`
        : `<div class="empty-state archive-empty">
            <span class="entity-ic">${icon('archive', 26)}</span>
            <h3>还没有归档对话</h3>
            <p>把鼠标移到侧栏某个会话上，点击归档图标即可把它收进这里；归档对话不会出现在工作区会话列表中，随时可以回来查看、恢复或删除。</p>
          </div>`
    }
  </section>`;
}

function renderGithubView() {
  const g = state.github;
  const settings = state.settings;
  const rate = g.rate;
  const quick = ['AI agent framework', 'MCP server', 'Rust game engine', 'DeepSeek'];
  let body = '';
  if (g.loading) {
    body = `<div class="gh-loading">${[1, 2, 3].map(() => `<div class="gh-skeleton card"><span></span><span></span><span></span></div>`).join('')}</div>`;
  } else if (g.error) {
    body = `<div class="gh-error card">
      <div class="gh-error-head">${icon('alert', 18)}<strong>${g.errorKind === 'rate_limit' ? 'GitHub 速率限制' : g.errorKind === 'network' ? '网络连接失败' : '搜索失败'}</strong></div>
      <p>${esc(g.error)}</p>
      <div class="gh-error-actions">
        <button type="button" class="btn btn-sm btn-primary" data-action="github-search">${icon('refresh', 13)} 重试</button>
        <button type="button" class="btn btn-sm" data-action="open-settings" data-tab="github">${icon('key', 13)} 配置 GitHub Token</button>
      </div>
    </div>`;
  } else if (g.results) {
    const items = g.results;
    const total = g.total || 0;
    const hasNext = g.page * 8 < total && items.length >= 8;
    body = items.length
      ? `<div class="gh-summary"><span>找到约 <b>${fmtCompact(total)}</b> 个仓库 · 第 ${g.page} 页</span><div class="gh-pager"><button type="button" class="btn btn-sm" data-action="github-page" data-page="${g.page - 1}" ${g.page <= 1 ? 'disabled' : ''}>${icon('chevronLeft', 14)} 上一页</button><button type="button" class="btn btn-sm" data-action="github-page" data-page="${g.page + 1}" ${hasNext ? '' : 'disabled'}>下一页 ${icon('chevronRight', 14)}</button></div></div>
         <div class="gh-list">${items
           .map(
             (r) => `<article class="gh-card card">
               <div class="gh-card-head">
                 <span class="entity-ic">${icon('repo', 18)}</span>
                 <div class="gh-main">
                   <div class="gh-title-row">
                     <a class="gh-repo-name" href="${attr(r.htmlUrl)}" data-external-link="1">${esc(r.full_name)}</a>
                     ${r.archived ? '<span class="minor-tag warn">已归档</span>' : ''}
                     ${r.license ? `<span class="minor-tag">${esc(r.license)}</span>` : ''}
                   </div>
                   <p class="gh-desc">${esc(r.description || '暂无描述')}</p>
                 </div>
                 <div class="gh-stars" title="Stars">${icon('star', 15)} ${fmtCompact(r.stars)}</div>
               </div>
               <div class="gh-meta-row">
                 ${r.language ? `<span class="lang-dot"></span><span>${esc(r.language)}</span>` : ''}
                 <span>${icon('gitFork', 13)} ${fmtCompact(r.forks)}</span>
                 <span>${icon('message', 13)} ${fmtCompact(r.openIssues)} Issues</span>
                 <span>${icon('clock', 13)} 更新 ${esc(fmtDate(new Date(r.pushedAt || r.updatedAt || Date.now()).getTime()))}</span>
               </div>
               ${r.topics?.length ? `<div class="repo-topics">${r.topics.map((t) => `<span class="topic">${esc(t)}</span>`).join('')}</div>` : ''}
               <div class="gh-actions">
                 <button type="button" class="btn btn-sm" data-action="github-repo-detail" data-repo="${attr(r.full_name)}">${icon('book', 13)} 查看 README</button>
                 <button type="button" class="btn btn-sm btn-primary-soft" data-action="pin-repo" data-repo="${attr(r.full_name)}">${icon('pin', 13)} 引用到对话</button>
                 <a class="gh-open-link" href="${attr(r.htmlUrl)}" data-external-link="1">在 GitHub 打开 ${icon('external', 13)}</a>
               </div>
             </article>`,
           )
           .join('')}</div>`
      : `<div class="empty-state card"><span class="entity-ic">${icon('search', 22)}</span><h3>没有找到相关仓库</h3><p>尝试更宽泛的关键词，或减少关键词数量。</p></div>`;
  } else {
    body = `<div class="empty-state card gh-initial">
      <span class="entity-ic">${icon('github', 24)}</span>
      <h3>探索 GitHub 开源世界</h3>
      <p>搜索公开仓库，查看 README 摘要与 Issue，再把结果引用到当前对话，作为模型的可靠证据。</p>
      <div class="gh-examples">${quick.map((q) => `<button type="button" class="suggest-chip" data-action="github-quick" data-q="${attr(q)}">${icon('search', 14)} ${esc(q)}</button>`).join('')}</div>
    </div>`;
  }
  return `<section class="view view-page">
    ${pageHead('GitHub 探索', '直接连接 api.github.com 搜索公开仓库与 Issue；未配置 Token 时搜索限额约 10 次/分钟。')}
    <div class="page-body">
      <div class="gh-searchbar card">
        <div class="search-input-wrap">${icon('search', 17)}<input id="github-query" type="text" data-input="github-query" data-key="github-search" value="${attr(g.query)}" placeholder="搜索 GitHub 仓库，例如 AI agent、MCP server、owner/repo" autocomplete="off"></div>
        <label class="select-wrap"><span>排序</span><select data-change="github-sort">
          <option value="best-match" ${g.sort === 'best-match' ? 'selected' : ''}>最佳匹配</option>
          <option value="stars" ${g.sort === 'stars' ? 'selected' : ''}>Star 最多</option>
          <option value="updated" ${g.sort === 'updated' ? 'selected' : ''}>最近更新</option>
        </select></label>
        <button type="button" class="btn btn-primary" data-action="github-search" ${g.loading ? 'disabled' : ''}>${icon('search', 15)} 搜索</button>
      </div>
      <div class="gh-info-row">
        <span class="rate-chip">${settings.githubToken ? `${icon('shieldCheck', 14)} 已配置 Token` : `${icon('info', 14)} 未配置 Token · 限额 10 次/分钟`}${rate && rate.remaining !== null && rate.limit !== null ? ` · 剩余 ${rate.remaining}/${rate.limit}` : ''}</span>
        <button type="button" class="link-btn" data-action="open-settings" data-tab="github">${icon('key', 13)} GitHub Token 设置</button>
        <div class="gh-quick"><span class="muted">试试：</span>${quick.map((q) => `<button type="button" class="link-btn" data-action="github-quick" data-q="${attr(q)}">${esc(q)}</button>`).join('')}</div>
      </div>
      ${body}
    </div>
  </section>`;
}

function renderSubagentsView() {
  const d = state.drafts.subagent;
  const runs = state.subagents.slice().sort((a, b) => b.createdAt - a.createdAt);
  const settings = state.settings;
  const running = runningSubagentCount();
  const cards = runs.length
    ? runs
        .map(
          (r) => `<article class="subagent-page-card card status-${r.status}">
            <div class="sub-card-head">
              <span class="entity-ic">${icon('bot', 18)}</span>
              <div class="sub-card-title">
                <div class="sub-role-line"><strong>${esc(r.role)}</strong> <span class="pill status-${r.status}">${r.status === 'running' || r.status === 'queued' ? '<span class="spinner-dot sm"></span>' : ''}${esc(subagentStatusLabel(r.status))}</span>${r.standalone ? '<span class="minor-tag accent">手动派发</span>' : '<span class="minor-tag">对话内</span>'}${r.depth > 1 ? `<span class="minor-tag">深度 ${r.depth}</span>` : ''}${r.useGithub ? `<span class="minor-tag">${icon('github', 11)} GitHub</span>` : ''}</div>
                <div class="sub-meta">${esc(r.model || '当前模型')} · ${fmtCompact((r.usage?.prompt || 0) + (r.usage?.completion || 0))} tokens · ${fmtDuration(subagentDuration(r))} · ${esc(fmtRelative(r.createdAt))}</div>
              </div>
              <div class="sub-card-actions">
                ${r.status === 'running' || r.status === 'queued' ? `<button type="button" class="btn btn-sm danger-ghost" data-action="subagent-stop" data-id="${attr(r.id)}">${icon('stop', 12)} 停止</button>` : ''}
                <button type="button" class="btn btn-sm" data-action="open-subagent-modal" data-id="${attr(r.id)}">${icon('eye', 13)} 查看轨迹</button>
                ${r.status === 'done' ? `<button type="button" class="btn btn-sm btn-primary-soft" data-action="quote-subagent" data-id="${attr(r.id)}">${icon('pin', 13)} 引用结果</button>` : ''}
                ${r.status !== 'running' && r.status !== 'queued' ? `<button type="button" class="icon-btn xs" data-action="subagent-delete" data-id="${attr(r.id)}" title="删除记录">${icon('trash', 13)}</button>` : ''}
              </div>
            </div>
            <div class="sub-card-task">${esc(clip(r.task, 200))}</div>
            ${r.context ? `<details class="sub-card-context"><summary>补充上下文</summary><pre>${esc(clip(r.context, 1200))}</pre></details>` : ''}
            ${
              r.status === 'done'
                ? `<div class="sub-card-result md">${mdCached(`subpage:${r.id}`, clip(r.result || '', 1800))}</div>`
                : r.status === 'error'
                  ? `<div class="error-inline">${icon('alert', 15)}<span>${esc(r.error || '执行失败')}</span></div>`
                  : r.status === 'stopped'
                    ? `<div class="stopped-inline">${icon('info', 15)}<span>${esc(r.error || '已手动停止')}</span></div>`
                    : r.status === 'running' && r.steps?.length
                      ? `<div class="sub-progress-line"><span class="spinner-dot"></span>第 ${r.steps.length} 步：${esc(clip((r.steps[r.steps.length - 1].content || r.steps[r.steps.length - 1].reasoning || '正在调用工具…').replace(/\s+/g, ' '), 140))}</div>`
                      : `<div class="sub-progress-line"><span class="spinner-dot"></span>${r.status === 'queued' ? '等待调度…' : '正在启动…'}</div>`
            }
          </article>`,
        )
        .join('')
    : `<div class="empty-dashed"><span class="entity-ic">${icon('bot', 20)}</span><div><strong>还没有运行记录</strong><p>在上方填写角色与任务，派发一个独立子智能体；主智能体在对话中也会按需并行派发。</p></div></div>`;
  return `<section class="view view-page">
    ${pageHead('子智能体', '独立上下文、独立工具权限的协作智能体。单次最多并行 3 个，嵌套深度可在设置中调整。')}
    <div class="page-body">
      <section class="card dispatch-card">
        <div class="dispatch-head"><h2>${icon('bot', 17)} 派发子智能体</h2><span class="muted">${running} 个运行中 · 并行上限 ${settings.maxSubagents} · 当前模型 ${esc(settings.subagentModel || settings.model || '未配置')}</span></div>
        <div class="form-grid">
          <label class="field"><span>角色</span><input id="sub-role" type="text" data-input="subagent" data-field="role" value="${attr(d.role)}" placeholder="例如：开源生态调研员" maxlength="40"></label>
          <label class="field inline-check"><input type="checkbox" data-change="subagent-check" data-field="useGithub" ${d.useGithub ? 'checked' : ''}><span>允许使用 GitHub 工具</span></label>
          <label class="field span2"><span>任务描述</span><textarea id="sub-task" data-input="subagent" data-field="task" rows="3" placeholder="清晰、独立、可执行的子任务，说明期望输出格式（子智能体看不到当前对话）">${esc(d.task)}</textarea></label>
          <label class="field span2"><span>补充上下文（可选）</span><textarea data-input="subagent" data-field="context" rows="2" placeholder="提供必要的背景信息、约束或已有结论">${esc(d.context)}</textarea></label>
        </div>
        <div class="dispatch-foot">
          <span class="muted small">${settings.enableSubagents ? (providerReady() ? '任务将使用当前配置的模型服务商与 API Key 运行。' : '尚未配置 API Key，派发前请先完成模型接入。') : '子智能体功能已在设置中关闭。'}</span>
          <button type="button" class="btn btn-primary" data-action="subagent-dispatch">${icon('bolt', 15)} 派发任务</button>
        </div>
      </section>
      <div class="section-row"><h2>运行记录</h2><span class="muted">共 ${runs.length} 条</span></div>
      <div class="subagent-list">${cards}</div>
    </div>
  </section>`;
}

function renderTasksView() {
  const cards = state.quickTasks
    .map(
      (t) => `<article class="qt-card card">
        <div class="qt-top"><span class="entity-ic">${icon(t.icon || 'bolt', 18)}</span><span class="minor-tag accent">${esc(t.badge || '模板')}</span>${t.builtin ? '' : '<span class="minor-tag">自定义</span>'}</div>
        <h3 class="qt-title">${esc(t.title)}</h3>
        <p class="qt-desc">${esc(t.desc || '')}</p>
        <details class="qt-prompt"><summary>查看提示词</summary><pre>${esc(t.prompt)}</pre></details>
        <div class="qt-actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="quick-task-run" data-id="${attr(t.id)}">${icon('bolt', 13)} 开始任务</button>
          ${!t.builtin ? `<button type="button" class="link-btn" data-action="quick-task-edit" data-id="${attr(t.id)}">${icon('edit', 13)} 编辑</button><button type="button" class="link-btn danger" data-action="quick-task-delete-confirm" data-id="${attr(t.id)}">${icon('trash', 13)} 删除</button>` : ''}
        </div>
      </article>`,
    )
    .join('');
  return `<section class="view view-page">
    ${pageHead('快捷任务', '用预置模板快速开始一次结构化任务。开始后会新建会话并把模板填入输入框，发送前可自由修改。', `<button type="button" class="btn btn-primary" data-action="quick-task-new">${icon('plus', 16)} 新建模板</button>`)}
    <div class="page-body">
      <div class="card-grid three">${cards}</div>
      <div class="info-strip">${icon('info', 15)} 快捷任务不会自动发送：先检查并按需补充内容，再按 Enter 发送。当前工作区：<strong>${esc(getActiveWorkspace().name)}</strong>。</div>
    </div>
  </section>`;
}

function renderWorkspaceView() {
  const editId = state.ui.workspaceEditId || state.activeWorkspaceId;
  const ws = state.workspaces.find((w) => w.id === editId) || state.workspaces[0];
  const d = state.drafts.workspace && state.drafts.workspace.id === ws.id ? state.drafts.workspace : { id: ws.id, name: ws.name, description: ws.description || '', instructions: ws.instructions || '', folderPath: ws.folderPath || '' };
  const files = ws.files || [];
  const totalBytes = files.reduce((n, f) => n + (Number(f.size) || 0), 0);
  const listHtml = state.workspaces
    .map((w) => {
      const isEdit = w.id === ws.id;
      const count = sessionsForWorkspace(w.id).length;
      return `<button type="button" class="ws-list-item ${isEdit ? 'active' : ''}" data-action="workspace-select" data-id="${attr(w.id)}">
        ${icon('folder', 16)}<span class="ws-list-name">${esc(w.name)}</span><span class="ws-list-meta">${count} 会话</span>${w.id === state.activeWorkspaceId ? '<span class="minor-tag accent">当前</span>' : ''}
      </button>`;
    })
    .join('');
  const filesHtml = files.length
    ? files
        .map((f) => {
          const isImage = workspaceFileIsImage(f);
          return `<div class="file-item${isImage ? ' is-image' : ''}">
            <div class="file-row">
              ${
                isImage && f.dataUrl
                  ? `<img class="file-thumb" src="${attr(f.dataUrl)}" alt="${attr(f.name)}" loading="lazy" decoding="async">`
                  : `<span class="entity-ic sm">${icon(isImage ? 'image' : 'file', 16)}</span>`
              }
              <div class="file-meta"><div class="file-name">${esc(f.name)}</div><div class="muted small">${esc(workspaceFileMeta(f))} · 添加于 ${esc(fmtRelative(f.addedAt))}</div></div>
              <button type="button" class="icon-btn xs" data-action="remove-workspace-file" data-id="${attr(f.id)}" title="移除资料">${icon('x', 14)}</button>
            </div>
            ${
              isImage && f.dataUrl
                ? `<details class="file-preview file-image-preview-wrap"><summary>预览图片</summary><div class="file-image-preview"><img src="${attr(f.dataUrl)}" alt="${attr(f.name)}" loading="lazy" decoding="async"></div></details>`
                : `<details class="file-preview"><summary>预览内容</summary><pre>${esc(clip(f.content, 3000))}</pre></details>`
            }
          </div>`;
        })
        .join('')
    : `<div class="insp-empty">还没有资料文件。上传 txt / md / 代码等文本资料，或 png / jpg / webp 等图片；内容会作为该工作区所有会话的参考上下文。</div>`;
  return `<section class="view view-page">
    ${pageHead('工作区', '工作区把指令、资料文件与会话组织在一起；资料会随每次请求一并发送给模型，注意不要放入敏感信息。', `<button type="button" class="btn" data-action="workspace-new-open">${icon('plus', 15)} 新建工作区</button>`)}
    <div class="page-body workspace-layout">
      <aside class="card ws-side-card">
        <div class="insp-card-title">${icon('folder', 15)} 全部工作区 <span class="count-pill">${state.workspaces.length}</span></div>
        <div class="ws-list">${listHtml}</div>
        ${state.workspaces.length > 1 && !ws.id.startsWith('ws_default') ? '' : ''}
        <button type="button" class="btn btn-sm insp-full-btn" data-action="new-session-in-workspace" data-id="${attr(ws.id)}">${icon('plus', 13)} 在此工作区新建会话</button>
      </aside>
      <div class="ws-detail">
        <section class="card">
          <div class="card-title-row"><h2>${icon('edit', 16)} 基本信息</h2>${ws.id === state.activeWorkspaceId ? '<span class="minor-tag accent">当前工作区</span>' : `<button type="button" class="link-btn" data-action="workspace-set-active" data-id="${attr(ws.id)}">设为当前工作区</button>`}</div>
          <div class="form-grid">
            <label class="field"><span>名称</span><input type="text" data-input="workspace" data-field="name" value="${attr(d.name)}" maxlength="60" placeholder="工作区名称"></label>
            <label class="field"><span>简介</span><input type="text" data-input="workspace" data-field="description" value="${attr(d.description)}" maxlength="120" placeholder="一句话描述这个工作区"></label>
            <div class="field span2"><span>本地文件夹（可选）</span>
              <div class="input-with-btn">
                <input type="text" data-input="workspace" data-field="folderPath" value="${attr(d.folderPath || '')}" placeholder="D:\\Projects\\你的文件夹" spellcheck="false">
                <button type="button" class="btn btn-sm" data-action="workspace-edit-pick-folder" ${d._pickingFolder ? 'disabled' : ''}>${icon('folder', 14)} ${d._pickingFolder ? '选择中…' : '选择文件夹'}</button>
              </div>
              <div class="field-hint">记录工作区对应的电脑文件夹位置；不会上传或自动修改文件夹内容。</div>
            </div>
            <label class="field span2"><span>工作区指令（可选）</span><textarea data-input="workspace" data-field="instructions" rows="3" placeholder="例如：回答使用中文；代码示例用 TypeScript；输出前先给结论…">${esc(d.instructions)}</textarea></label>
          </div>
          <div class="form-actions">
            ${state.workspaces.length > 1 ? `<button type="button" class="link-btn danger" data-action="workspace-delete-confirm" data-id="${attr(ws.id)}">${icon('trash', 13)} 删除工作区</button>` : '<span class="muted small">至少保留一个工作区</span>'}
            <button type="button" class="btn btn-primary" data-action="workspace-save">${icon('save', 14)} 保存工作区</button>
          </div>
        </section>
        <section class="card">
          <div class="card-title-row"><h2>${icon('file', 16)} 工作区资料</h2><span class="muted">${files.length} 个文件 · ${fmtBytes(totalBytes)}</span></div>
          <button type="button" class="upload-drop" id="workspace-dropzone" data-dropzone="workspace" data-action="attach-workspace-file" title="上传文件或图片">
            <span class="upload-ic">${icon('upload', 21)}</span>
            <span class="upload-copy">
              <strong>上传文件或图片</strong>
              <span class="upload-sub">点击选择，或将文件 / 图片拖到这里</span>
              <span class="upload-chips"><span>文本 · TXT / MD / 代码</span><span>图片 · PNG / JPG / WebP</span><span>最多 40 个</span></span>
            </span>
          </button>
          <div class="file-list">${filesHtml}</div>
        </section>
        <section class="card">
          <div class="card-title-row"><h2>${icon('shield', 16)} 数据说明</h2></div>
          <p class="card-note">${isLocal() ? '桌面版中，工作区、资料文件、会话与设置保存在本机应用数据（localStorage，键名 boundlss.state.v1）。清除应用数据会同时清空这些内容，建议在 设置 → 数据 中定期导出 JSON 备份。' : '当前为豆包工作台版，工作区资料仅保存在当前页面内存中，刷新或关闭后清空。请到 设置 → 数据 导出 JSON 备份。'}</p>
        </section>
      </div>
    </div>
  </section>`;
}

/* ---------------------------------- Modals ---------------------------------- */

function settingsTabNav(d, tabs) {
  const archivedCount = archivedSessionCount();
  return `<nav class="settings-nav">${tabs
    .map(([id, label, ic]) => `<button type="button" class="settings-nav-item ${state.ui.settingsTab === id ? 'active' : ''}" data-action="settings-tab" data-tab="${id}">${icon(ic, 15)}<span>${label}</span>${id === 'archive' && archivedCount ? `<span class="settings-nav-count">${archivedCount}</span>` : ''}</button>`)
    .join('')}</nav>`;
}

function settingsModelPanel(d) {
  const providerIds = availableProviderIds();
  const provider = getProvider(d.provider);
  const fetchedEntries = Array.isArray(d._modelEntries) && d._modelEntries.length
    ? d._modelEntries
    : Array.isArray(d._models)
      ? d._models.map((id) => ({ id }))
      : [];
  const shownEntries = fetchedEntries.slice(0, 80);
  const allModelIds = Array.from(new Set([...fetchedEntries.map((e) => e.id), d.model].filter(Boolean)));
  const coreIds = providerIds.filter((id) => WORKBENCH_PROVIDER_IDS.includes(id));
  const moreIds = providerIds.filter((id) => !WORKBENCH_PROVIDER_IDS.includes(id) && id !== 'custom');
  const hasCustom = providerIds.includes('custom');
  const sigPreview = `${d.provider}|${d.baseUrl}|${d.model}|${d.apiKey}`;
  const tested = d._testedSig && d._testedSig === sigPreview;
  const statusText = d._testing ? '正在测试连接…' : d.apiMessage || (d.apiKey ? (tested ? '连接正常' : '已填写 Key，尚未测试') : '尚未填写 API Key');
  const statusCls = d._testing ? 'testing' : d.apiStatus === 'verified' && tested ? 'ok' : d.apiStatus === 'error' ? 'err' : d.apiKey ? 'warn' : '';
  const currentEntry = fetchedEntries.find((e) => e.id === d.model) || (d.model ? { id: d.model } : null);
  const currentBadge = currentEntry ? modelDateBadge(currentEntry) : '';

  const providerOption = (id) => {
    const p = PROVIDERS[id];
    return `<label class="provider-option ${d.provider === id ? 'active' : ''}">
      <input type="radio" name="provider" value="${id}" data-change="settings-provider" ${d.provider === id ? 'checked' : ''}>
      <span class="provider-badge">${esc(p.badge)}</span>
      <span class="provider-option-text"><strong>${esc(p.name)}</strong><small>${esc(p.note)}</small></span>
    </label>`;
  };

  const modelCard = (entry) => {
    const id = entry.id;
    const selected = d.model === id;
    const label = modelDisplayName(d.provider, id) || id;
    const badge = modelDateBadge(entry);
    return `<button type="button" class="model-option ${selected ? 'active' : ''}" data-action="settings-pick-model" data-model="${attr(id)}" title="${attr(id)}">
      <span class="model-option-head">
        <span class="model-option-name-row"><span class="model-option-label">${esc(label)}</span>${badge ? `<span class="model-option-tag">${esc(badge)}</span>` : ''}</span>
        ${selected ? icon('check', 13) : ''}
      </span>
      <span class="model-option-id">${esc(id)}</span>
    </button>`;
  };

  const moreGroup = [...moreIds, ...(hasCustom ? ['custom'] : [])];

  return `<div class="settings-section">
      <h3>模型服务商</h3>
      <p class="section-note">不内置模型。桌面版已内置 ${providerIds.filter((id) => id !== 'custom').length} 家服务商并支持任意 HTTPS OpenAI 兼容接口；所有模型请求均由本机代理转发，不受浏览器跨域限制。Key 不会写入导出备份。</p>
      <div class="provider-picker ${d._providerOpen ? 'open' : ''}">
        <button type="button" class="provider-picker-btn" data-action="settings-toggle-providers" aria-expanded="${d._providerOpen ? 'true' : 'false'}">
          <span class="provider-badge">${esc(provider.badge)}</span>
          <span class="provider-picker-text"><strong>${esc(provider.name)}</strong><small>${esc(provider.note)}</small></span>
          <span class="provider-picker-count">${providerIds.length} 家可选</span>
          ${icon(d._providerOpen ? 'chevronUp' : 'chevronDown', 16)}
        </button>
        <div class="provider-menu">
          <div class="provider-menu-group-label">常用服务商</div>
          <div class="provider-menu-grid">${coreIds.map(providerOption).join('')}</div>
          ${moreGroup.length ? `<div class="provider-menu-group-label">更多 OpenAI 兼容服务商</div>
          <div class="provider-menu-grid">${moreGroup.map(providerOption).join('')}</div>` : ''}
        </div>
      </div>
    </div>
    <div class="settings-section">
      <h3>接口、密钥与模型版本</h3>
      <label class="field"><span>API Key</span>
        <div class="input-with-btn">
          <input type="${d._showKey ? 'text' : 'password'}" data-input="settings" data-field="apiKey" value="${attr(d.apiKey)}" placeholder="${attr(provider.keyHint || 'sk-...')}" autocomplete="off" spellcheck="false">
          <button type="button" class="icon-btn" data-action="settings-toggle-key" title="${d._showKey ? '隐藏' : '显示'}">${icon(d._showKey ? 'eyeOff' : 'eye', 16)}</button>
        </div>
      </label>
      ${provider.consoleUrl ? `<div class="field-hint">还没有 Key？<a href="${attr(provider.consoleUrl)}" data-external-link="1">前往 ${esc(provider.name)} 控制台获取 ${icon('external', 12)}</a></div>` : ''}
      ${d.provider === 'custom' ? `<label class="field"><span>接口地址（Base URL）</span>
        <input type="text" data-input="settings" data-field="baseUrl" value="${attr(d.baseUrl)}" placeholder="https://your-host/v1" spellcheck="false">
      </label>
      <div class="field-hint">仅桌面版可用：填写 OpenAI 兼容服务的根地址（需 https://），例如 https://your-host/v1；请求由本机代理转发。</div>` : ''}
      <div class="field model-field">
        <div class="field-head-row"><span>模型与版本</span><span class="field-count">${fetchedEntries.length ? `接口返回 ${fetchedEntries.length} 个` : d._fetchingModels ? '正在读取…' : '暂无返回模型'}</span></div>
        ${shownEntries.length
          ? `<div class="model-option-list is-fetched">${shownEntries.map(modelCard).join('')}${fetchedEntries.length > shownEntries.length ? `<div class="model-more-note">还有 ${fetchedEntries.length - shownEntries.length} 个未显示，可直接输入完整模型名。</div>` : ''}</div>`
          : `<div class="model-empty">${d._fetchingModels ? '正在从当前 API 读取可用模型…' : '暂无接口返回的模型。填写 API Key 后点击“拉取模型列表”，这里只展示当前 API 真正可用的模型；也可在下方手动输入模型 ID。'}</div>`}
        <div class="input-with-btn model-manual-row">
          <input type="text" data-input="settings" data-field="model" value="${attr(d.model)}" list="model-options" placeholder="也可手动输入任意模型 ID" spellcheck="false">
          <button type="button" class="btn btn-sm" data-action="settings-fetch-models" ${d._fetchingModels ? 'disabled' : ''}>${d._fetchingModels ? '拉取中…' : '拉取模型列表'}</button>
        </div>
        <datalist id="model-options">${allModelIds.map((m) => `<option value="${attr(m)}"></option>`).join('')}</datalist>
        <div class="field-hint">${d.model ? `当前模型：${esc(modelDisplayName(d.provider, d.model) || d.model)}${currentBadge ? `（${esc(currentBadge)}）` : ''}。` : ''}仅显示当前 API 返回的可用模型，未接入的服务商不会出现在这里；所有 OpenAI 兼容模型均支持手动输入模型 ID。</div>
      </div>
      ${d.provider !== 'custom' ? `<label class="field"><span>接口地址（Base URL）</span>
        <input type="text" data-input="settings" data-field="baseUrl" value="${attr(d.baseUrl)}" readonly spellcheck="false">
      </label>` : ''}
      ${d._modelsError ? `<div class="error-inline">${icon('alert', 14)}<span>${esc(d._modelsError)}</span></div>` : ''}
      ${d.apiStatus === 'verified' && tested && (d.lastTestAt || d._testing === false) ? `<div class="field-hint">上次测试：${esc(fmtDateTime(d.lastTestAt))}${d.apiLatency ? ` · 延迟 ${d.apiLatency} ms` : ''}</div>` : ''}
      <div class="test-row">
        <button type="button" class="btn" data-action="settings-test" ${d._testing ? 'disabled' : ''}>${icon('bolt', 14)} ${d._testing ? '正在测试…' : '测试连接'}</button>
        ${d._testMsg ? `<span class="inline-status ${statusCls}">${statusCls === 'testing' ? '<span class="spinner-dot sm"></span>' : ''}${esc(d._testMsg)}</span>` : ''}
      </div>
    </div>`;
}

function settingsGithubPanel(d) {
  const rate = state.github.rate;
  const tokenUrl = 'https://github.com/settings/tokens/new?scopes=&description=boundlss';
  return `<div class="settings-section">
    <h3>GitHub 检索</h3>
    <p class="section-note">GitHub 工具直接访问公开的 GitHub REST API。未配置 Token 时搜索接口限额约 10 次/分钟；填写只读 Token 后提升到 30 次/分钟（仅用于 GitHub 请求）。</p>
    <label class="field inline-check"><input type="checkbox" data-change="settings-check" data-field="enableGitHub" ${d.enableGitHub ? 'checked' : ''}><span>启用 GitHub 工具（<code>github_search_repos</code> / <code>github_get_repo</code> / <code>github_search_issues</code>）</span></label>
    <label class="field"><span>GitHub Token（可选）</span>
      <div class="input-with-btn">
        <input type="${d._showGithubToken ? 'text' : 'password'}" data-input="settings" data-field="githubToken" value="${attr(d.githubToken)}" placeholder="ghp_... 或 github_pat_..." autocomplete="off" spellcheck="false">
        <button type="button" class="icon-btn" data-action="settings-toggle-github-token" title="${d._showGithubToken ? '隐藏' : '显示'}">${icon(d._showGithubToken ? 'eyeOff' : 'eye', 16)}</button>
      </div>
    </label>
    <div class="field-hint">建议使用 Fine-grained Token 或 Classic Token，仅公开读取无需勾选任何 scope。<a href="${attr(tokenUrl)}" data-external-link="1">创建 Token ${icon('external', 12)}</a>${d.githubToken ? ' · Token 只用于 api.github.com 请求，不会发送给模型服务商。' : ''}</div>
    ${rate ? `<div class="rate-box">${icon('info', 14)} 最近一次请求后：剩余 ${rate.remaining ?? '—'} / ${rate.limit ?? '—'}${rate.reset ? ` · 重置时间 ${esc(fmtDateTime(rate.reset * 1000))}` : ''}</div>` : ''}
    <div class="info-strip">${icon('shield', 15)} 公开仓库检索无需登录；请勿在对话或资料中粘贴私密 Token。</div>
  </div>`;
}

function settingsGenerationPanel(d) {
  const defaultPerm = normalizePermissionMode(d.defaultPermissionMode);
  const permHint = permissionInfo(defaultPerm).desc;
  return `<div class="settings-section">
    <h3>默认权限模式</h3>
    <p class="section-note">新建会话会继承这里的默认权限；已有会话保持各自的权限设置。「自动审查（实验）」只能在会话内单独开启，不能设为默认。</p>
    <label class="field"><span>新会话默认权限</span>
      <select data-input="settings" data-field="defaultPermissionMode">
        ${defaultablePermissionModes().map((m) => `<option value="${m.id}" ${defaultPerm === m.id ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}
      </select>
      <div class="field-hint">${esc(permHint)}</div>
    </label>
    <h3>回复风格</h3>
    <p class="section-note">控制内置助手回答的默认篇幅与展开程度。回答结构始终随任务自适应：先给结果，再给必要细节；用户明确要求格式时以用户要求为准。</p>
    <label class="field"><span>回答框架</span>
      <select data-input="settings" data-field="responseStyle">
        ${RESPONSE_STYLES.map((x) => `<option value="${x.id}" ${normalizeResponseStyle(d.responseStyle) === x.id ? 'selected' : ''}>${esc(x.label)}</option>`).join('')}
      </select>
      <div class="field-hint">${esc((RESPONSE_STYLES.find((x) => x.id === normalizeResponseStyle(d.responseStyle)) || RESPONSE_STYLES[0]).hint)}</div>
    </label>
    <h3>生成参数</h3>
    <div class="form-grid two">
      <label class="field"><span>温度（temperature：<b id="temp-label">${Number(d.temperature).toFixed(1)}</b>）</span><input type="range" min="0" max="1.5" step="0.1" data-input="settings" data-field="temperature" value="${attr(d.temperature)}"><div class="range-ends"><span>更稳定 0</span><span>更发散 1.5</span></div></label>
      <label class="field"><span>最大输出 tokens</span><input type="number" min="128" max="32768" step="128" data-input="settings" data-field="maxTokens" value="${attr(d.maxTokens)}"></label>
    </div>
    <h3>上下文与自动压缩</h3>
    <p class="section-note">当发送给模型的上下文估算接近阈值时，boundlss 会把较早消息交给当前模型合并成累计摘要；摘要失败时自动退化为本地兜底摘要。界面中的完整对话不会被删除。</p>
    <label class="field inline-check"><input type="checkbox" data-change="settings-check" data-field="autoCompress" ${d.autoCompress ? 'checked' : ''}><span>启用上下文自动压缩</span></label>
    <div class="form-grid two">
      <label class="field"><span>上下文窗口（tokens）</span>
        <select data-input="settings" data-field="contextWindow">
          ${CONTEXT_OPTIONS.map((o) => `<option value="${o.value}" ${Number(d.contextWindow) === o.value ? 'selected' : ''}>${o.label}（${o.value.toLocaleString()}）</option>`).join('')}
          ${!CONTEXT_OPTIONS.find((o) => o.value === Number(d.contextWindow)) ? `<option value="${attr(d.contextWindow)}" selected>${Number(d.contextWindow).toLocaleString()}</option>` : ''}
        </select>
      </label>
      <label class="field"><span>压缩阈值：<b id="threshold-label">${Math.round(Number(d.compressThreshold) * 100)}%</b>（占用超过即触发）</span><input type="range" min="0.5" max="0.92" step="0.02" data-input="settings" data-field="compressThreshold" value="${attr(d.compressThreshold)}"></label>
      <label class="field"><span>保留最近消息条数（不进入摘要）</span><input type="number" min="2" max="12" step="1" data-input="settings" data-field="keepRecentMessages" value="${attr(d.keepRecentMessages)}"></label>
      <div class="field formula-box"><span>触发表述</span><div class="formula">阈值 token ≈ 上下文窗口 × 压缩阈值<br><b id="formula-tokens">${fmtTokens(Number(d.contextWindow) * Number(d.compressThreshold))}</b> tokens</div></div>
    </div>
    <h3>证据式写入门禁</h3>
    <p class="section-note">修改本地文件前，要求本轮先通过真实工具读取/检索目标文件或目录（不认可模型口头声称“已检查”）。连续拦截 3 次会自动放行以避免卡死；也可在请求中写 [skip-evidence-gate] 临时豁免。</p>
    <label class="field inline-check"><input type="checkbox" data-change="settings-check" data-field="evidenceGate" ${d.evidenceGate !== false ? 'checked' : ''}><span>启用证据式写入门禁（fs_write / fs_edit / fs_delete）</span></label>
    <h3>自定义指令</h3>
    <label class="field"><span>追加到系统提示词（可选）</span><textarea rows="3" data-input="settings" data-field="customSystemPrompt" placeholder="例如：回答先给结论；代码示例使用 Python；不要使用夸张语气…">${esc(d.customSystemPrompt || '')}</textarea></label>
  </div>`;
}

function settingsSubagentsPanel(d) {
  return `<div class="settings-section">
    <h3>子智能体</h3>
    <p class="section-note">子智能体拥有独立上下文与工具权限，可在主对话中被按需派发，也可以在「子智能体」页面手动派发。并行上限与嵌套深度会影响耗时与 token 消耗。</p>
    <label class="field inline-check"><input type="checkbox" data-change="settings-check" data-field="enableSubagents" ${d.enableSubagents ? 'checked' : ''}><span>启用子智能体（主智能体可使用 spawn_subagent / spawn_subagents）</span></label>
    <div class="form-grid two">
      <label class="field"><span>最大并发子智能体</span>
        <select data-input="settings" data-field="maxSubagents">${[1, 2, 3, 4, 5].map((n) => `<option value="${n}" ${Number(d.maxSubagents) === n ? 'selected' : ''}>${n} 个${n === 3 ? '（推荐）' : ''}</option>`).join('')}</select>
      </label>
      <label class="field"><span>最大嵌套深度</span>
        <select data-input="settings" data-field="maxSubagentDepth">${[1, 2].map((n) => `<option value="${n}" ${Number(d.maxSubagentDepth) === n ? 'selected' : ''}>${n} 层${n === 1 ? '（推荐：子智能体不再派发）' : '（子智能体还可再派发一层）'}</option>`).join('')}</select>
      </label>
      <label class="field span2"><span>子智能体模型（可选，留空沿用主模型）</span><input type="text" data-input="settings" data-field="subagentModel" value="${attr(d.subagentModel || '')}" placeholder="例如 deepseek-chat；必须是当前服务商支持的模型" spellcheck="false"></label>
    </div>
    <div class="info-strip">${icon('info', 15)} 子智能体看不到主对话历史，只会收到主智能体填写的任务与上下文。默认最多 6 步，最后一步强制收束输出。</div>
  </div>`;
}

function settingsAppearancePanel(d) {
  const color = normalizeBgColor(d.bgColor);
  const intensity = clampBgIntensity(d.bgIntensity);
  const dialogTint = clampBgDialogTint(d.bgDialogTint);
  const bubbleTint = clampBgBubbleTint(d.bgBubbleTint);
  const theme = computeBackgroundTheme({ bgColor: color, bgIntensity: intensity, bgDialogTint: dialogTint, bgBubbleTint: bubbleTint });
  const preset = findBgPreset(color);
  const active = !!theme.active;
  const picked = color || '#FFFFFF';
  const colorName = active ? (preset?.name || '自定义') : '素白';
  const point = bgWheelPoint(active ? color : '');
  const hexValue = picked.slice(1).toUpperCase();
  const rangeColor = active ? picked : '#2563EB';
  const fillPct = Math.round(((intensity - 6) / 94) * 100);
  const rangeRest = 'var(--border-soft)';
  const rangeTrack = `linear-gradient(90deg, ${rangeColor} 0%, ${rangeColor} ${fillPct}%, ${rangeRest} ${fillPct}%, ${rangeRest} 100%)`;
  const dialogRangeTrack = `linear-gradient(90deg, ${rangeColor} 0%, ${rangeColor} ${dialogTint}%, ${rangeRest} ${dialogTint}%, ${rangeRest} 100%)`;
  const bubbleRangeTrack = `linear-gradient(90deg, ${rangeColor} 0%, ${rangeColor} ${bubbleTint}%, ${rangeRest} ${bubbleTint}%, ${rangeRest} 100%)`;
  const previewVars = `--prev-canvas:${theme.canvasBg};--prev-sidebar:${theme.sidebarBg};--prev-glow-a:${theme.glowA};--prev-glow-b:${theme.glowB};--prev-composer:${theme.composerBg};--prev-composer-border:${theme.composerBorder};--prev-bubble:${theme.bubbleBg};--prev-bubble-border:${theme.bubbleBorder};--prev-bubble-text:${theme.bubbleText};`;
  const presetButtons = BG_PRESETS.map((p) => {
    const isActive = color ? (active && normalizeBgColor(p.color) === color) : !p.color;
    return `<button type="button" class="bg-preset${isActive ? ' active' : ''}" data-action="bg-preset" data-color="${attr(p.color)}" title="${attr(p.name)}">
      <span class="bg-preset-dot" style="background:${p.color || '#FFFFFF'}">${icon('check', 12)}</span>
      <span class="bg-preset-name">${esc(p.name)}</span>
    </button>`;
  }).join('');
  return `<div class="settings-section bg-studio-section" id="appearance-panel">
    <div class="bg-heading">
      <div>
        <h3>背景调色器</h3>
        <p class="section-note">拖动色盘或挑选氛围色，画布、对话框与你的消息气泡会一起染上柔和底色；正文与布局保持原样。</p>
      </div>
      <span class="bg-realtime-pill"><i></i> 实时预览</span>
    </div>
    <div class="bg-studio">
      <div class="bg-wheel-col">
        <div class="bg-wheel-shell">
          <div class="bg-wheel" id="bg-wheel" role="slider" tabindex="0" aria-label="色盘取色" aria-valuetext="${attr(active ? `${colorName} ${color}` : '素白')}">
            <span class="bg-wheel-rim"></span>
            <span class="bg-wheel-knob" id="bg-wheel-knob" style="left:${point.left.toFixed(2)}%;top:${point.top.toFixed(2)}%;background:${picked}"></span>
          </div>
        </div>
        <p class="bg-wheel-hint">拖动圆点取色 · 中心为素白 · 方向键微调</p>
      </div>
      <div class="bg-controls">
        <div class="bg-current">
          <span class="bg-current-swatch" id="bg-current-swatch" style="background:${picked}"></span>
          <div class="bg-current-info">
            <span class="bg-current-label">当前氛围色 <em id="bg-color-name">${esc(colorName)}</em></span>
            <label class="bg-hex-field"><span>#</span><input id="bg-hex-input" type="text" maxlength="6" value="${attr(hexValue)}" autocomplete="off" spellcheck="false" aria-label="十六进制颜色值"></label>
          </div>
          <button type="button" class="btn btn-sm bg-reset-btn" data-action="bg-reset">恢复默认</button>
        </div>
        <div class="bg-presets-head"><span>精选氛围</span><span>点击即刻预览</span></div>
        <div class="bg-presets">${presetButtons}</div>
        <div class="bg-strength">
          <div class="bg-strength-head"><span>氛围浓度</span><b id="bg-strength-value">${intensity}%</b></div>
          <input type="range" id="bg-intensity" min="6" max="100" step="1" data-input="settings" data-field="bgIntensity" value="${intensity}" style="--bg-range-color:${rangeColor};--bg-range-track:${rangeTrack}" aria-label="氛围浓度">
          <div class="range-ends"><span>清透</span><span>浓郁</span></div>
        </div>
        <div class="bg-tint-grid">
          <div class="bg-strength bg-tint-cell">
            <div class="bg-strength-head"><span>对话框底色 <i class="bg-tint-swatch" id="bg-dialog-swatch" style="background:${theme.composerBg}"></i></span><b id="bg-dialog-value">${dialogTint === 0 ? '纯白' : `${dialogTint}%`}</b></div>
            <input type="range" id="bg-dialog-tint" min="0" max="100" step="1" data-input="settings" data-field="bgDialogTint" value="${dialogTint}" style="--bg-range-color:${rangeColor};--bg-range-track:${dialogRangeTrack}" aria-label="对话框底色浓度">
          </div>
          <div class="bg-strength bg-tint-cell">
            <div class="bg-strength-head"><span>用户气泡底色 <i class="bg-tint-swatch" id="bg-bubble-swatch" style="background:${theme.bubbleBg}"></i></span><b id="bg-bubble-value">${bubbleTint === 0 ? '纯白' : `${bubbleTint}%`}</b></div>
            <input type="range" id="bg-bubble-tint" min="0" max="100" step="1" data-input="settings" data-field="bgBubbleTint" value="${bubbleTint}" style="--bg-range-color:${rangeColor};--bg-range-track:${bubbleRangeTrack}" aria-label="用户气泡底色浓度">
          </div>
        </div>
        <div class="bg-tint-hint"><span>0% 纯白</span><span>色相跟随色盘，浓淡独立微调</span></div>
      </div>
    </div>
    <div class="bg-preview-block">
      <div class="bg-preview-head"><span>实时预览</span><span>保存设置后应用到首页、对话与全部页面</span></div>
      <div class="bg-preview" id="bg-preview" style="${previewVars}">
        <div class="bg-prev-side">
          <div class="bg-prev-brand"><span class="bg-prev-logo"></span><span>boundlss</span></div>
          <div class="bg-prev-new">+ 新会话</div>
          <div class="bg-prev-nav"><i></i><span class="bar w70"></span></div>
          <div class="bg-prev-nav active"><i></i><span class="bar w58"></span></div>
          <div class="bg-prev-nav"><i></i><span class="bar w64"></span></div>
          <div class="bg-prev-nav"><i></i><span class="bar w52"></span></div>
          <div class="bg-prev-foot"><span class="bg-prev-dot"></span><span class="bar w72"></span></div>
        </div>
        <div class="bg-prev-main">
          <div class="bg-prev-top"><span class="bg-prev-date"></span><span class="bg-prev-gear"></span></div>
          <div class="bg-prev-bubble-row"><span class="bg-prev-bubble"><i></i><i></i></span></div>
          <div class="bg-prev-center">
            <div class="bg-prev-hero"><span class="bg-prev-logo lg"></span><span class="bg-prev-title">无界工作，无限可能</span></div>
            <div class="bg-prev-composer"><span>有什么可以帮你？</span><i class="bg-prev-send"></i></div>
          </div>
        </div>
      </div>
    </div>
    <p class="bg-tip"><span class="bg-tip-dot" id="bg-tip-dot" style="background:${picked}"></span>点击底部「保存设置」后生效；点「取消」会恢复当前背景、对话框与气泡配色。</p>
  </div>`;
}

function settingsDataPanel(d) {
  const local = isLocal();
  const store = local ? runtime.platform?.getStorageStats?.() : null;
  return `<div class="settings-section">
    <h3>数据与备份</h3>
    ${local
      ? `<label class="field inline-check"><input type="checkbox" data-change="settings-check" data-field="rememberKeys" ${d.rememberKeys ? 'checked' : ''}><span>在本机记住 API Key / GitHub Token（明文保存）</span></label>
         <p class="section-note">桌面版默认保存在本机应用数据（localStorage，键名 <code>boundlss.state.v1</code>）：${store?.saved ? `已自动保存${store.savedAt ? ` · 上次保存 ${esc(fmtTime(store.savedAt))}` : ''}` : '尚未写入保存'}。重启应用无需重新输入 Key；关闭后保存会立即移除已保存的密钥。任何数据都不会上传到第三方服务器。</p>
         <div class="settings-btn-row"><button type="button" class="btn btn-sm" data-action="clear-local-secrets">${icon('key', 13)} 立即清除本机保存的密钥</button><span class="muted small">当前 Key：${state.settings.apiKey ? `已保存（${state.settings.apiKey.slice(0, 2)}••••${state.settings.apiKey.slice(-4)}）` : '未保存'}</span></div>`
      : `<div class="info-strip">${icon('info', 15)} 当前为豆包工作台版：工作区、会话、技能与设置只保存在当前页面内存中，刷新或关闭即清空；请用下方「导出 JSON 备份」保存进度（备份不包含 Key 与 Token）。</div>`}
    <h3>JSON 备份</h3>
    <p class="section-note">导出内容包含：工作区与资料文件、全部会话记录、技能、快捷任务、子智能体结果、非敏感设置与统计数据。<strong>不包含 API Key 与 GitHub Token。</strong>导入会覆盖当前全部数据。</p>
    <div class="settings-btn-row">
      <button type="button" class="btn btn-primary" data-action="backup-export">${icon('download', 14)} 导出 JSON 备份</button>
      <button type="button" class="btn" data-action="backup-import">${icon('upload', 14)} 导入备份文件</button>
      <button type="button" class="btn" data-action="import-text-open">${icon('edit', 14)} 粘贴 JSON 导入</button>
    </div>
    <h3>重置</h3>
    <p class="section-note">清空当前全部工作区、会话、技能与设置，恢复到初始状态。${local ? '同时清除本机保存的数据。' : '此操作不可恢复。'}</p>
    <div class="settings-btn-row">
      <button type="button" class="btn danger-ghost" data-action="reset-all-confirm">${icon('trash', 14)} 清空全部数据</button>
    </div>
  </div>`;
}

const PERF_STAGE_LABELS = {
  entry: '进程入口',
  single_instance: '单实例检查',
  hot_mailbox: '热核信箱',
  mcp_sync: 'MCP 预热',
  'server:bound': '服务绑定',
  server_ready: '服务就绪',
  'window:created': '窗口创建',
  'webview:started': 'WebView 启动',
  'window:visible': '窗口可见',
  'window:shown': '窗口显示',
  'window:chrome': '窗口配色',
  'window:hidden_prewarmed': '后台预热',
  'webview:env': 'WebView 环境',
  'webview:controller': 'WebView 控制器',
  'webview:navigated': '页面加载',
  'ui:ready': '界面就绪',
  message_loop: '消息循环',
};

function perfStageLabel(name) {
  return PERF_STAGE_LABELS[name] || name || '阶段';
}

function formatPerfNs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '—';
  if (n < 1000) return `${n < 100 ? n.toFixed(1) : Math.round(n)} ns`;
  if (n < 1e6) return `${(n / 1000).toFixed(n < 10000 ? 2 : 1)} µs`;
  return `${(n / 1e6).toFixed(2)} ms`;
}

function renderPerfPanel() {
  if (!isLocal()) return '';
  const report = state.ui.perfReport;
  const benchmark = state.ui.perfBench || report?.lastBenchmark;
  const loading = state.ui.perfLoading;
  const startup = report?.startup;
  const core = report?.hotCore;
  const stages = Array.isArray(startup?.stages) ? startup.stages : [];
  const hot = benchmark?.hotDispatch;
  const mailbox = benchmark?.mailboxRoundtrip;
  const hotOk = hot && !hot.error;
  const mailboxOk = mailbox && !mailbox.error;
  const stageHtml = stages.length
    ? `<div class="perf-stages">${stages
        .map(
          (s) =>
            `<span class="perf-stage" title="自进程入口累计 ${Number(s.atMs || 0).toFixed(2)} ms"><span>${esc(perfStageLabel(s.name))}</span><b>${Number(s.deltaMs || 0).toFixed(1)} ms</b></span>`
        )
        .join('')}</div>`
    : `<div class="perf-empty">${loading === 'report' ? '正在读取启动时间线…' : '点击「刷新」读取启动阶段时间线与热核状态。'}</div>`;
  const mailboxSummary = core?.sharedMailboxReady
    ? `已就绪 · ${core.wakeCount ? `已唤醒 ${core.wakeCount} 次` : '常驻待命'}`
    : '未挂载（本地服务模式）';
  const benchmarkNote = benchmark
    ? `<div class="perf-note">${icon('info', 13)} ${Number(benchmark.iterations || 0).toLocaleString()} 次采样 · 计时开销 ${formatPerfNs(benchmark.timerOverheadNs)} · 热核 ${benchmark.hotDispatchWithinTarget ? '达标' : '偏慢'} / 信箱 ${benchmark.mailboxWithinTarget ? '达标' : '偏慢'}${loading === 'bench' ? ' · 正在重测…' : ''}</div>`
    : '';
  return `<div class="settings-section perf-panel">
    <div class="perf-head">
      <div>
        <h3>${icon('bolt', 15)} 热核与启动性能</h3>
        <p>常驻热核、64 字节共享内存信箱与进程内启动时间线。再次启动 boundlss 会直接唤醒已预热窗口，不再新建 WebView2。</p>
      </div>
      <div class="perf-actions">
        <button type="button" class="btn btn-sm" data-action="perf-refresh" ${loading ? 'disabled' : ''}>${icon('refresh', 13)} 刷新</button>
        <button type="button" class="btn btn-primary btn-sm" data-action="perf-bench" ${loading ? 'disabled' : ''}>${icon('play', 13)} ${loading === 'bench' ? '测量中…' : '运行微基准'}</button>
      </div>
    </div>
    <div class="perf-metrics">
      <div class="perf-metric">
        <span>进程内启动时间</span>
        <strong>${startup ? `${Number(startup.totalMs || 0).toFixed(1)} ms` : '—'}</strong>
        <small>${stages.length ? `${stages.length} 个阶段 · 不含 CreateProcess` : '等待采集'}</small>
      </div>
      <div class="perf-metric">
        <span>热核分发 p50 / p99</span>
        <strong>${hotOk ? `${formatPerfNs(hot.p50Ns)} / ${formatPerfNs(hot.p99Ns)}` : '—'}</strong>
        <small>${hotOk ? `目标 ≤ 1 µs / 5 µs · ${benchmark.hotDispatchWithinTarget ? '达标' : '偏慢'}` : '点击运行微基准'}</small>
      </div>
      <div class="perf-metric">
        <span>信箱往返 p50 / p99</span>
        <strong>${mailboxOk ? `${formatPerfNs(mailbox.p50Ns)} / ${formatPerfNs(mailbox.p99Ns)}` : '—'}</strong>
        <small>${mailboxOk ? `64B SPSC · 两线程乒乓 · ${benchmark.mailboxWithinTarget ? '达标' : '偏慢'}` : '点击运行微基准'}</small>
      </div>
      <div class="perf-metric">
        <span>共享内存唤醒通道</span>
        <strong>${esc(mailboxSummary)}</strong>
        <small>${core ? `${core.hotCoreHandlers || 0} 个热核处理器 · ${core.slotBytes || 64}B 槽位` : '等待采集'}</small>
      </div>
    </div>
    <div class="perf-stage-wrap">
      <div class="perf-stage-title"><span>启动时间线</span>${startup ? `<span class="perf-total">自进程入口累计 ${Number(startup.totalMs || 0).toFixed(1)} ms</span>` : ''}</div>
      ${stageHtml}
    </div>
    ${benchmarkNote}
  </div>`;
}

function settingsAboutPanel() {
  return `<div class="settings-section about-panel">
    <div class="about-brand">${brandMark(48)}<div><h3>${APP_NAME}</h3><p>轻量、白色 UI、自带 Key 的本地智能工作台。</p></div></div>
    <div class="about-grid">
      <div class="about-item"><strong>${icon('layers', 15)} 双端同源</strong><p>${isLocal() ? '当前运行在 boundlss 桌面版：独立桌面窗口（WebView2 内核）+ 内置本地服务，数据保存在本机应用数据，可经本机代理转发自定义接口。' : '当前运行在豆包工作台版：Takeover 首页单页应用，状态仅保存在当前页面内存，刷新即清空，请用 JSON 备份保存进度。'}</p></div>
      <div class="about-item"><strong>${icon('key', 15)} 不内置模型</strong><p>所有推理均使用你填写的 API Key 直连所选服务商；请求内容会发送给该服务商，请遵守其隐私与计费条款。</p></div>
      <div class="about-item"><strong>${icon('github', 15)} GitHub 工具</strong><p>直接连接 api.github.com，仅读取公开仓库、README 与 Issue；可选 Token 仅用于提升速率限制。</p></div>
      <div class="about-item"><strong>${icon('bot', 15)} 子智能体</strong><p>独立上下文与工具权限，最多 3 个并行（可配置 1–5），默认嵌套深度 1，最多 6 步后强制收束。</p></div>
      <div class="about-item"><strong>${icon('compress', 15)} 上下文压缩</strong><p>按上下文估算 token 与阈值触发，较早消息合并为累计摘要，保留最近若干条原文；完整对话仅留在界面中。</p></div>
      <div class="about-item"><strong>${icon('shield', 15)} 安全边界</strong><p>无 eval / 外部脚本，Markdown 渲染先转义 HTML；工作台版受 CSP 白名单约束，只允许连接设置中列出的服务商域名与 api.github.com。</p></div>
    </div>
    ${renderPerfPanel()}
    <div class="info-strip">${icon('info', 15)} 纯前端本地工具，不提供任何投资、医疗或法律建议；AI 生成内容可能出错，请核查重要信息。</div>
  </div>`;
}

function settingsPluginsPanel() {
  const slots = pluginSettingsSlots();
  const cards = slots
    .map((slot) => {
      const data = getPluginSlotData(slot.pluginId, slot.id);
      const rendered = renderPluginSlot('settings', slot.pluginId, slot.id, { data });
      const inner = rendered.ok
        ? rendered.html
        : `<div class="plugin-slot-error">${icon('alert', 13)}<span>插件设置卡片「${esc(slot.title || slot.id)}」渲染失败：${esc(rendered.error || '未知错误')}</span></div>`;
      return `<div class="plugin-slot-card card" data-plugin-slot="settings" data-plugin-id="${attr(slot.pluginId)}" data-slot-id="${attr(slot.id)}" data-slot-mode="${attr(slot.mode)}">
        <div class="plugin-slot-bar"><span class="plugin-slot-bar-name">${icon(slot.icon || 'puzzle', 13)} ${esc(slot.title || slot.id)}</span><span class="plugin-slot-badge">${esc(slot.pluginName)} · ${slot.mode === 'readonly' ? '只读卡片' : '交互卡片'}</span></div>
        <div class="plugin-slot-card-body">${inner}</div>
      </div>`;
    })
    .join('');
  return `<div class="settings-section plugin-settings-section">
    <div class="settings-section-head"><h3>插件设置卡片</h3><p>清单 v2 插件通过 <code>ctx.ui.settings(...)</code> 注册的设置页卡片，可直接在设置里查看与交互。</p></div>
    ${
      cards ||
      `<div class="empty-dashed plugin-settings-empty"><span class="entity-ic">${icon('puzzle', 20)}</span><div><strong>还没有插件提供设置卡片</strong><p>植入「工作区报告生成」示例或使用插件模板，即可看到可交互的设置卡片。</p></div><button type="button" class="btn btn-sm" data-action="go-view" data-view="plugins">${icon('puzzle', 13)} 去插件页</button></div>`
    }
  </div>`;
}

function renderSettingsModal(d) {
  if (state.ui.settingsTab === 'knowledge') state.ui.settingsTab = 'model';
  const pluginSettings = pluginSettingsSlots();
  const tabs = [
    ['model', '模型接入', 'key'],
    ['appearance', '外观', 'palette'],
    ...(isLocal() ? [['mcp', 'MCP 服务', 'layers']] : []),
    ...(isLocal() || pluginSettings.length ? [['plugins', '插件扩展', 'puzzle']] : []),
    ['github', 'GitHub', 'github'],
    ['generation', '生成与压缩', 'sliders'],
    ['subagents', '子智能体', 'bot'],
    ['data', '数据', 'download'],
    ['archive', '归档对话', 'archive'],
    ['about', '关于', 'info'],
  ];
  let panel = '';
  if (state.ui.settingsTab === 'appearance') panel = settingsAppearancePanel(d);
  else if (state.ui.settingsTab === 'mcp' && isLocal()) panel = `<div class="settings-mcp-wrap"><div class="settings-section-note">${icon('info', 14)} <span>MCP 服务配置独立保存在本机 JSON 文件中，添加、重连或移除后立即生效，无需点击「保存设置」。</span></div>${renderMcpPanel()}</div>`;
  else if (state.ui.settingsTab === 'plugins') panel = settingsPluginsPanel();
  else if (state.ui.settingsTab === 'github') panel = settingsGithubPanel(d);
  else if (state.ui.settingsTab === 'generation') panel = settingsGenerationPanel(d);
  else if (state.ui.settingsTab === 'subagents') panel = settingsSubagentsPanel(d);
  else if (state.ui.settingsTab === 'data') panel = settingsDataPanel(d);
  else if (state.ui.settingsTab === 'archive') panel = renderArchivePanel();
  else if (state.ui.settingsTab === 'about') panel = settingsAboutPanel();
  else panel = settingsModelPanel(d);
  const footNote =
    state.ui.settingsTab === 'archive'
      ? '归档操作即时生效，无需点击保存设置'
      : state.ui.settingsTab === 'mcp' && isLocal()
        ? 'MCP 操作即时生效，无需点击保存设置'
        : isLocal()
          ? '桌面版：修改需点击保存后生效'
          : '工作台版：设置在本次会话内有效';
  return `<div class="modal-overlay" data-overlay="settings">
    <div class="modal settings-modal" role="dialog" aria-modal="true" aria-label="设置">
      <div class="modal-head">
        <div><h2>设置</h2><p>模型接入、外观、MCP 服务、插件扩展、GitHub、上下文压缩、数据与归档管理</p></div>
        <button type="button" class="icon-btn" data-action="modal-close" title="关闭">${icon('x', 19)}</button>
      </div>
      <div class="settings-layout">
        ${settingsTabNav(d, tabs)}
        <div class="settings-panel" id="settings-panel">${panel}</div>
      </div>
      <div class="modal-foot">
        <span class="modal-foot-note">${footNote}</span>
        <div class="modal-foot-actions">
          <button type="button" class="btn" data-action="modal-close">取消</button>
          <button type="button" class="btn btn-primary" data-action="settings-save">${icon('save', 14)} 保存设置</button>
        </div>
      </div>
    </div>
  </div>`;
}

function renderPrimaryModal() {
  const m = state.ui.modal;
  if (!m) return '';
  if (m.type === 'settings') {
    const d = state.drafts.settings;
    if (!d) return '';
    return renderSettingsModal(d);
  }
  if (m.type === 'confirm') {
    return `<div class="modal-overlay" data-overlay="confirm">
      <div class="modal small-modal" role="dialog" aria-modal="true" aria-label="确认操作">
        <div class="modal-head"><h2>${esc(m.title || '确认操作')}</h2><button type="button" class="icon-btn" data-action="modal-close">${icon('x', 18)}</button></div>
        <div class="modal-body"><p class="confirm-msg">${esc(m.message || '').replace(/\n/g, '<br>')}</p></div>
        <div class="modal-foot"><span></span><div class="modal-foot-actions"><button type="button" class="btn" data-action="modal-close">取消</button><button type="button" class="btn ${m.danger ? 'btn-danger' : 'btn-primary'}" data-action="confirm-ok">${esc(m.confirmLabel || '确认')}</button></div></div>
      </div>
    </div>`;
  }
  if (m.type === 'mode-select') {
    return `<div class="modal-overlay" data-overlay="mode-select">
      <div class="modal small-modal mode-select-modal" role="dialog" aria-modal="true" aria-label="选择新会话模式">
        <div class="modal-head"><h2>选择新会话模式</h2></div>
        <div class="modal-body">
          <p class="mode-select-note">每个新会话只能在此时选择一次模式，创建后不可更改。</p>
          <div class="mode-select-options">
            ${CHAT_MODES.map(
              (mode) => `<button type="button" class="new-session-mode" data-action="choose-new-session-mode" data-mode="${attr(mode.id)}">
                <span class="new-session-mode-icon">${icon(mode.icon, 18)}</span>
                <span class="mode-option-text"><strong>${esc(mode.label)}</strong><small>${esc(mode.desc)}</small></span>
                ${icon('chevronRight', 16)}
              </button>`,
            ).join('')}
          </div>
        </div>
      </div>
    </div>`;
  }
  if (m.type === 'rename-session') {
    return `<div class="modal-overlay" data-overlay="rename">
      <div class="modal small-modal" role="dialog" aria-modal="true" aria-label="重命名会话">
        <div class="modal-head"><h2>重命名会话</h2><button type="button" class="icon-btn" data-action="modal-close">${icon('x', 18)}</button></div>
        <div class="modal-body"><label class="field"><span>会话标题</span><input id="rename-input" type="text" data-input="rename" value="${attr(state.drafts.rename || '')}" maxlength="60" data-key="rename-save" placeholder="输入会话标题"></label></div>
        <div class="modal-foot"><span class="modal-foot-note">按 Enter 保存</span><div class="modal-foot-actions"><button type="button" class="btn" data-action="modal-close">取消</button><button type="button" class="btn btn-primary" data-action="rename-save">保存</button></div></div>
      </div>
    </div>`;
  }
  if (m.type === 'workspace-new') {
    const d = state.drafts.workspaceNew || { name: '', description: '', folderPath: '' };
    return `<div class="modal-overlay" data-overlay="workspace-new">
      <div class="modal small-modal" role="dialog" aria-modal="true" aria-label="新建工作区">
        <div class="modal-head"><h2>新建工作区</h2><button type="button" class="icon-btn" data-action="modal-close">${icon('x', 18)}</button></div>
        <div class="modal-body">
          <label class="field"><span>名称</span><input id="workspace-new-name" type="text" data-input="workspace-new" data-field="name" value="${attr(d.name)}" maxlength="60" placeholder="例如：研究工作区、项目 A"></label>
          <label class="field"><span>简介（可选）</span><input type="text" data-input="workspace-new" data-field="description" value="${attr(d.description)}" maxlength="120" placeholder="一句话描述这个工作区"></label>
          <div class="field"><span>本地文件夹（可选）</span>
            <div class="input-with-btn">
              <input id="workspace-new-folder" type="text" data-input="workspace-new" data-field="folderPath" value="${attr(d.folderPath || '')}" placeholder="选择电脑上的具体文件夹，例如 D:\\Projects" spellcheck="false">
              <button type="button" class="btn btn-sm" data-action="workspace-pick-folder" ${d._pickingFolder ? 'disabled' : ''}>${icon('folder', 14)} ${d._pickingFolder ? '选择中…' : '选择文件夹'}</button>
            </div>
            <div class="field-hint">选择后会记录该文件夹在电脑上的具体位置；留空也可以创建，之后可在工作区里再设置。</div>
          </div>
        </div>
        <div class="modal-foot"><span></span><div class="modal-foot-actions"><button type="button" class="btn" data-action="modal-close">取消</button><button type="button" class="btn btn-primary" data-action="workspace-create">${icon('plus', 14)} 创建工作区</button></div></div>
      </div>
    </div>`;
  }
  if (m.type === 'skills-hub') {
    return `<div class="modal-overlay" data-overlay="skills-hub">
      <div class="modal skills-hub-modal" role="dialog" aria-modal="true" aria-label="技能中枢技能管理">
        <div class="modal-head"><h2>技能中枢 · 技能管理</h2><button type="button" class="icon-btn" data-action="modal-close" aria-label="关闭">${icon('x', 18)}</button></div>
        <div class="modal-body skills-hub-modal-body">${renderSkillsHubPanel(true)}</div>
      </div>
    </div>`;
  }
  if (m.type === 'skill') {
    const d = state.drafts.skill || { id: null, name: '', command: '', description: '', prompt: '', icon: 'sparkles' };
    const icons = ['sparkles', 'code', 'search', 'list', 'compress', 'edit', 'calendar', 'bolt', 'book', 'target'];
    return `<div class="modal-overlay" data-overlay="skill">
      <div class="modal medium-modal" role="dialog" aria-modal="true" aria-label="${d.id ? '编辑技能' : '新建技能'}">
        <div class="modal-head"><h2>${d.id ? '编辑技能' : '新建技能'}</h2><button type="button" class="icon-btn" data-action="modal-close">${icon('x', 18)}</button></div>
        <div class="modal-body">
          <div class="form-grid two">
            <label class="field"><span>技能名称</span><input id="skill-name" type="text" data-input="skill" data-field="name" value="${attr(d.name)}" maxlength="40" placeholder="例如：发布说明生成"></label>
            <label class="field"><span>指令（/ 后的名称）</span><input type="text" data-input="skill" data-field="command" value="${attr(d.command)}" maxlength="24" placeholder="例如 release-notes"></label>
          </div>
          <label class="field"><span>一句话说明</span><input type="text" data-input="skill" data-field="description" value="${attr(d.description)}" maxlength="120" placeholder="它会帮用户做什么"></label>
          <label class="field"><span>注入对话的提示词</span><textarea rows="6" data-input="skill" data-field="prompt" placeholder="当用户输入 /指令 时，这段内容会作为技能指令注入本轮请求。">${esc(d.prompt)}</textarea></label>
          <label class="field"><span>图标</span><select data-input="skill" data-field="icon">${icons.map((ic) => `<option value="${ic}" ${d.icon === ic ? 'selected' : ''}>${ic}</option>`).join('')}</select></label>
        </div>
        <div class="modal-foot"><span class="modal-foot-note">保存后在对话中输入 /${esc(d.command || 'command')} 即可使用</span><div class="modal-foot-actions"><button type="button" class="btn" data-action="modal-close">取消</button><button type="button" class="btn btn-primary" data-action="skill-save">${icon('save', 14)} 保存技能</button></div></div>
      </div>
    </div>`;
  }
  if (m.type === 'quick-task') {
    const d = state.drafts.quickTask || { id: null, title: '', badge: '', desc: '', prompt: '', icon: 'bolt' };
    const icons = ['bolt', 'github', 'bot', 'repo', 'target', 'search', 'list', 'book', 'code'];
    return `<div class="modal-overlay" data-overlay="quick-task">
      <div class="modal medium-modal" role="dialog" aria-modal="true" aria-label="${d.id ? '编辑模板' : '新建模板'}">
        <div class="modal-head"><h2>${d.id ? '编辑快捷任务' : '新建快捷任务'}</h2><button type="button" class="icon-btn" data-action="modal-close">${icon('x', 18)}</button></div>
        <div class="modal-body">
          <div class="form-grid two">
            <label class="field"><span>标题</span><input id="qt-title" type="text" data-input="quick-task" data-field="title" value="${attr(d.title)}" maxlength="40" placeholder="例如：竞品对比"></label>
            <label class="field"><span>标签</span><input type="text" data-input="quick-task" data-field="badge" value="${attr(d.badge)}" maxlength="12" placeholder="例如：调研"></label>
          </div>
          <label class="field"><span>简介</span><input type="text" data-input="quick-task" data-field="desc" value="${attr(d.desc)}" maxlength="140" placeholder="在卡片上展示的一句话说明"></label>
          <label class="field"><span>模板提示词</span><textarea rows="6" data-input="quick-task" data-field="prompt" placeholder="开始任务时会把这段内容填入新会话输入框。">${esc(d.prompt)}</textarea></label>
          <label class="field"><span>图标</span><select data-input="quick-task" data-field="icon">${icons.map((ic) => `<option value="${ic}" ${d.icon === ic ? 'selected' : ''}>${ic}</option>`).join('')}</select></label>
        </div>
        <div class="modal-foot"><span></span><div class="modal-foot-actions"><button type="button" class="btn" data-action="modal-close">取消</button><button type="button" class="btn btn-primary" data-action="quick-task-save">${icon('save', 14)} 保存模板</button></div></div>
      </div>
    </div>`;
  }
  if (m.type === 'plugin-install') {
    const d = state.drafts.pluginInstall || { path: '', error: '', busy: false };
    const upgrade = d.mode === 'upgrade';
    const convert = d.mode === 'convert';
    const pf = d.preflight && typeof d.preflight === 'object' ? d.preflight : null;
    const pfProblems = pf && Array.isArray(pf.problems) ? pf.problems : [];
    const pfBlocked = !!(pf && pf.installable === false);
    const convPlan = pf && pf.conversionPlan && typeof pf.conversionPlan === 'object' ? pf.conversionPlan : null;
    const convReady = !!(convPlan && convPlan.convertible === true);
    const planHtml = (pfBlocked || convert) && convPlan ? renderPluginConversionPlan(convPlan) : '';
    const convertCta = !convert && pfBlocked && convReady
      ? `<div class="plugin-conversion-cta">${icon('bolt', 15)}<div><strong>可由内置转换内核自动转换为可用插件</strong><span>底层 Rust 核心转换服务（converter.rs）自动改写模块 / 补齐垫片 / 生成清单，再走同一套预检植入；原插件目录不会被修改。</span></div><button type="button" class="btn btn-sm btn-primary" data-action="plugin-convert-submit" ${d.busy ? 'disabled' : ''}>${icon('bolt', 13)} 自动转换并植入</button></div>`
      : '';
    const pfTitle = convert
      ? (pfBlocked ? (convReady ? '已识别：可自动转换为可用插件' : '已识别：暂不能自动转换') : (convPlan?.alreadyUsable ? '已是可用插件，可直接植入' : '预检通过，可以植入'))
      : (pfBlocked ? (upgrade ? '预检未通过，不能升级' : '预检未通过，不能植入') : pfProblems.length ? (upgrade ? '预检通过（有提示），可以升级' : '预检通过（有提示），可以植入') : (upgrade ? '预检通过，可以升级' : '预检通过，可以植入'));
    const pfClass = pfBlocked ? (convert && convReady ? 'warn' : 'bad') : pfProblems.length ? 'warn' : 'ok';
    const pfIcon = pfBlocked ? (convert && convReady ? 'bolt' : 'alert') : pfProblems.length ? 'info' : 'shieldCheck';
    const pfHtml = pf
      ? `<div class="plugin-preflight ${pfClass}">
          <div class="plugin-preflight-head">
            ${icon(pfIcon, 15)}
            <strong>${pfTitle}</strong>
            <span class="plugin-preflight-count">错误 ${Number(pf.errorCount) || 0} · 提示 ${Number(pf.warningCount) || 0}</span>
          </div>
          <p class="plugin-preflight-summary">${esc(pf.summary || pluginPreflightText(pf))}</p>
          ${pfProblems.length ? `<ul class="plugin-preflight-list">${pfProblems.slice(0, 10).map((x) => `<li class="sev-${attr(x.severity || 'warning')}"><b>${esc(x.title || '预检问题')}</b>${x.missing ? `<span><em>缺什么</em>${esc(x.missing)}</span>` : ''}${x.reason ? `<span><em>为什么不能装</em>${esc(x.reason)}</span>` : ''}${x.fix ? `<span><em>建议</em>${esc(x.fix)}</span>` : ''}</li>`).join('')}</ul>` : ''}
        </div>`
      : '';
    const modalTitle = convert ? '内置转换并植入' : upgrade ? `升级插件${d.name ? ` · ${esc(d.name)}` : ''}` : '植入插件';
    const modalIcon = convert ? 'bolt' : upgrade ? 'upload' : 'puzzle';
    const noteHtml = convert
      ? '选择任意插件文件夹：底层 Rust 核心转换服务会自动分辨 CommonJS / ESM / DSH 兼容 / 清单 v2 / 无清单脚本，自动改写模块与依赖、补齐垫片并生成可用清单，预检通过后直接植入插件插槽。原文件夹不会被改动。'
      : upgrade
        ? '选择新版本插件目录（清单 v2：<code>capabilities</code> + <code>contributes</code>）或旧版 DSH 插件目录；升级前会自动备份当前版本，升级失败自动回滚到旧版本。'
        : '选一个清单 v2 插件目录（<code>plugin.json</code> / <code>package.json</code>）、旧版 DSH 插件目录或 boundlss 原生插件目录；会整个复制进插件插槽，不影响原目录。';
    const hintHtml = convert
      ? '预检会同时返回内部转换计划（来源格式、改写文件、垫片、目标清单、阻断原因）；点「识别并预检」可以先看计划，再一键转换。'
      : '预检会检查清单字段、<code>capabilities</code> 能力声明、<code>contributes</code> 扩展点与兼容性，并明确写出「缺什么 / 为什么不能装」；通过后才能植入或升级。';
    return `<div class="modal-overlay" data-overlay="plugin-install">
      <div class="modal medium-modal plugin-modal" role="dialog" aria-modal="true" aria-label="${attr(modalTitle)}">
        <div class="modal-head"><h2>${icon(modalIcon, 18)} ${modalTitle}</h2><button type="button" class="icon-btn" data-action="modal-close" ${d.busy ? 'disabled' : ''}>${icon('x', 18)}</button></div>
        <div class="modal-body">
          <div class="plugin-install-note">
            <span class="plugin-install-badge">${icon(convert ? 'bolt' : 'folderPlus', 14)} ${convert ? '核心转换内核' : '本地文件夹'}</span>
            <p>${noteHtml}</p>
          </div>
          <div class="field"><span>插件文件夹路径</span>
            <div class="input-with-btn">
              <input id="plugin-install-path" type="text" data-input="plugin-install" data-field="path" data-key="plugin-install-submit" value="${attr(d.path || '')}" placeholder="${upgrade ? '选择新版本所在的文件夹' : '例如 C:\\Users\\Asus\\.dsh\\plugins\\dsh-token-saver'}" spellcheck="false" ${d.busy ? 'disabled' : ''}>
              <button type="button" class="btn btn-sm" data-action="plugin-install-pick" ${d.busy ? 'disabled' : ''}>${icon('folder', 14)} 选择文件夹</button>
              <button type="button" class="btn btn-sm" data-action="plugin-preflight-run" title="只做识别与预检，不改动插件插槽" ${d.busy || d.preflighting ? 'disabled' : ''}>${icon('shieldCheck', 14)} ${d.preflighting ? (convert ? '识别中…' : '预检中…') : (convert ? '识别并预检' : '预检')}</button>
            </div>
            <div class="field-hint">${hintHtml}</div>
          </div>
          ${pfHtml}
          ${planHtml}
          ${convertCta}
          ${d.error ? `<div class="plugin-error">${icon('alert', 14)}<span>${esc(d.error)}</span></div>` : ''}
        </div>
        <div class="modal-foot"><span class="modal-foot-note">${d.busy ? `<span class="spinner-dot sm"></span> ${convert ? '核心转换内核正在识别、改写、复检并植入…' : '正在处理插件…'}` : convert ? '转换由 Rust 底层架构完成：自动识别 → 模块改写 → 垫片补齐 → 清单生成 → 预检植入' : upgrade ? '升级失败会自动回滚，历史备份保留在插件插槽 .history 中' : '植入后可随时停用、配置、升级或移除'}</span><div class="modal-foot-actions"><button type="button" class="btn" data-action="modal-close" ${d.busy ? 'disabled' : ''}>取消</button><button type="button" class="btn btn-primary" data-action="plugin-install-submit" ${d.busy ? 'disabled' : ''}>${icon(modalIcon, 14)} ${d.busy ? (convert ? '转换并植入中…' : upgrade ? '升级中…' : '植入中…') : convert ? '转换并植入' : upgrade ? '升级插件' : '植入插件'}</button></div></div>
      </div>
    </div>`;
  }
  if (m.type === 'plugin-config') {
    const d = state.drafts.pluginConfig;
    if (!d) return '';
    const fields = Array.isArray(d.fields) ? d.fields.filter((f) => !f.hidden) : [];
    let content = '';
    if (d.mode === 'form' && fields.length) {
      content = `<div class="plugin-config-form">${fields
        .map((f) => {
          const v = d.values && d.values[f.key] !== undefined ? d.values[f.key] : f.default;
          const desc = f.description ? `<div class="field-hint">${esc(f.description)}</div>` : '';
          const label = esc(f.key);
          if (f.type === 'boolean') {
            return `<label class="field inline-check"><input type="checkbox" data-change="plugin-config-bool" data-field="${attr(f.key)}" ${v ? 'checked' : ''}><span>${label}</span></label>${desc}`;
          }
          if (Array.isArray(f.enumOptions) && f.enumOptions.length) {
            return `<label class="field"><span>${label}</span><select data-change="plugin-config-field" data-field="${attr(f.key)}" data-type="${attr(f.type || 'string')}">${f.enumOptions
              .map((opt) => {
                const sv = String(opt);
                return `<option value="${attr(sv)}" ${String(v) === sv ? 'selected' : ''}>${esc(sv)}</option>`;
              })
              .join('')}</select>${desc}</label>`;
          }
          if (f.type === 'number') {
            return `<label class="field"><span>${label}</span><input type="number" step="any" data-input="plugin-config" data-field="${attr(f.key)}" value="${attr(v ?? '')}">${desc}</label>`;
          }
          return `<label class="field"><span>${label}</span><input type="text" data-input="plugin-config" data-field="${attr(f.key)}" value="${attr(v ?? '')}" spellcheck="false">${desc}</label>`;
        })
        .join('')}</div>`;
    } else {
      content = `<label class="field"><span>配置 JSON</span><textarea id="plugin-config-json" rows="12" data-input="plugin-config-json" spellcheck="false" placeholder="{}">${esc(d.jsonText || '{}')}</textarea><div class="field-hint">该插件未导出 Config 表单模式，直接编辑 JSON；保存后自动热重载。</div></label>`;
    }
    return `<div class="modal-overlay" data-overlay="plugin-config">
      <div class="modal medium-modal plugin-modal" role="dialog" aria-modal="true" aria-label="插件配置">
        <div class="modal-head"><h2>${icon('sliders', 18)} ${esc(d.name || '插件')} · 配置</h2><button type="button" class="icon-btn" data-action="modal-close">${icon('x', 18)}</button></div>
        <div class="modal-body">
          ${d.mode === 'form' && fields.length ? `<div class="plugin-config-source">${icon('shieldCheck', 13)} 字段由插件导出的 Config 自动生成</div>` : ''}
          ${content}
          ${d.error ? `<div class="plugin-error">${icon('alert', 14)}<span>${esc(d.error)}</span></div>` : ''}
        </div>
        <div class="modal-foot"><span class="modal-foot-note">${d.busy ? '<span class="spinner-dot sm"></span> 正在保存并热重载…' : '保存后立即热重载插件'}</span><div class="modal-foot-actions"><button type="button" class="btn" data-action="modal-close" ${d.busy ? 'disabled' : ''}>取消</button><button type="button" class="btn btn-primary" data-action="plugin-config-save" ${d.busy ? 'disabled' : ''}>${icon('save', 14)} ${d.busy ? '保存中…' : '保存配置'}</button></div></div>
      </div>
    </div>`;
  }
  if (m.type === 'plugin-scan') {
    const d = state.drafts.pluginScan || { loading: true, candidates: [] };
    let content = '';
    if (d.loading) {
      content = `<div class="modal-loading"><span class="spinner"></span>正在扫描本机 DeepSeek Harness 插件…</div>`;
    } else if (d.error) {
      content = `<div class="gh-error"><div class="gh-error-head">${icon('alert', 18)}<strong>扫描失败</strong></div><p>${esc(d.error)}</p><button type="button" class="btn btn-sm" data-action="plugin-scan-refresh">${icon('refresh', 13)} 重试</button></div>`;
    } else if (!d.exists) {
      content = `<div class="empty-state plugin-scan-empty"><span class="entity-ic">${icon('folder', 20)}</span><h3>没有发现 DSH 目录</h3><p>未在 ${esc(d.root || '用户目录\\.dsh')} 找到 DeepSeek Harness 插件目录。你仍然可以用「植入插件」手动选择插件文件夹。</p></div>`;
    } else if (!Array.isArray(d.candidates) || !d.candidates.length) {
      content = `<div class="empty-state plugin-scan-empty"><span class="entity-ic">${icon('search', 20)}</span><h3>没有找到可植入的插件</h3><p>已扫描 ${esc(d.root || '')} 下的 plugins 与 profiles/*/node_modules，没有发现带清单的插件包。</p></div>`;
    } else {
      content = `<div class="plugin-scan-list">${d.candidates
        .map((c) => {
          const plan = c.conversionPlan && typeof c.conversionPlan === 'object' ? c.conversionPlan : null;
          const blocked = c.compat?.ok === false || c.preflight?.installable === false;
          const busy = d.busyId === c.id;
          const convertible = !c.installed && !!plan && plan.convertible === true;
          const kindLabel = c.kind === 'dsh' ? 'DSH 兼容' : 'boundlss 原生';
          const unsupported = (c.compat?.unsupported || []).map((u) => u.specifier).join('、');
          return `<article class="plugin-scan-row ${c.installed ? 'is-installed' : ''} ${convertible ? 'is-convertible' : ''}" data-scan-id="${attr(c.id)}">
            <span class="plugin-scan-ic">${icon('puzzle', 17)}</span>
            <div class="plugin-scan-info">
              <div class="plugin-title-row">
                <strong>${esc(c.name || c.id)}</strong>
                <span class="plugin-version">v${esc(c.version || '0.0.0')}</span>
                <span class="plugin-kind ${c.kind === 'dsh' ? 'dsh' : 'native'}">${esc(kindLabel)}</span>
                ${convertible ? `<span class="plugin-kind v2">${icon('bolt', 11)} 可自动转换</span>` : ''}
                ${c.installed ? `<span class="plugin-status active">已植入</span>` : ''}
                ${blocked ? `<span class="plugin-status blocked">不兼容</span>` : ''}
              </div>
              <p class="plugin-desc">${esc(c.description || '没有填写说明')}</p>
              <div class="plugin-scan-path" title="${attr(c.sourcePath || '')}">${icon('folder', 12)} ${esc(clip(c.sourcePath || '', 72))}</div>
              ${blocked && unsupported && !convertible ? `<div class="plugin-error">${icon('alert', 13)}<span>可先植入但不会启用：${esc(unsupported)}</span></div>` : ''}
              ${plan && !c.installed ? `<div class="plugin-scan-conv ${convertible ? 'ready' : 'bad'}">${icon(convertible ? 'bolt' : 'alert', 12)}<span>${esc(clip(plan.summary || (convertible ? '可由内置转换内核自动转换为可用插件' : '暂不能自动转换'), 180))}</span></div>` : ''}
            </div>
            <div class="plugin-scan-act">
              ${c.installed
                ? `<span class="muted small">已植入</span>`
                : convertible
                  ? `<button type="button" class="btn btn-sm btn-primary" data-action="plugin-scan-convert" data-id="${attr(c.id)}" data-path="${attr(c.sourcePath || '')}" ${busy ? 'disabled' : ''}>${icon('bolt', 13)} ${busy ? '转换中…' : '转换并植入'}</button>`
                  : `<button type="button" class="btn btn-sm btn-primary-soft" data-action="plugin-scan-install" data-id="${attr(c.id)}" data-path="${attr(c.sourcePath || '')}" ${busy ? 'disabled' : ''}>${icon('plus', 13)} ${busy ? '植入中…' : '植入'}</button>`}
            </div>
          </article>`;
        })
        .join('')}</div>`;
    }
    return `<div class="modal-overlay" data-overlay="plugin-scan">
      <div class="modal large-modal plugin-modal" role="dialog" aria-modal="true" aria-label="扫描本机 DSH 插件">
        <div class="modal-head">
          <div><h2>${icon('search', 18)} 扫描本机 DSH 插件</h2><p class="plugin-scan-root">${d.root ? `扫描位置：${esc(d.root)}` : '查找 DeepSeek Harness 已安装的本地插件包'}</p></div>
          <button type="button" class="icon-btn" data-action="modal-close">${icon('x', 19)}</button>
        </div>
        <div class="modal-body">${content}</div>
        <div class="modal-foot"><span class="modal-foot-note">只读取清单与入口做兼容性预检，不会修改 DSH 原始文件</span><div class="modal-foot-actions"><button type="button" class="btn" data-action="plugin-scan-refresh" ${d.loading ? 'disabled' : ''}>${icon('refresh', 13)} 重新扫描</button><button type="button" class="btn btn-primary" data-action="plugin-install-open">${icon('folderPlus', 13)} 手动选择文件夹</button></div></div>
      </div>
    </div>`;
  }
  if (m.type === 'repo') {
    const rd = state.ui.repoDetail || { loading: true };
    return `<div class="modal-overlay" data-overlay="repo">
      <div class="modal large-modal" role="dialog" aria-modal="true" aria-label="GitHub 仓库详情">
        <div class="modal-head">
          <div><h2>${icon('repo', 18)} ${esc(rd.fullName || '仓库详情')}</h2><p>来自 api.github.com 的公开信息与 README 摘要</p></div>
          <button type="button" class="icon-btn" data-action="modal-close">${icon('x', 19)}</button>
        </div>
        <div class="modal-body">
          ${rd.loading ? `<div class="modal-loading"><span class="spinner"></span>正在读取仓库详情与 README…</div>` : ''}
          ${rd.error ? `<div class="gh-error"><div class="gh-error-head">${icon('alert', 18)}<strong>读取失败</strong></div><p>${esc(rd.error)}</p><button type="button" class="btn btn-sm" data-action="github-repo-detail" data-repo="${attr(rd.fullName)}">${icon('refresh', 13)} 重试</button></div>` : ''}
          ${rd.repo ? renderRepoDetailBlock(rd.repo, rd.readme || '') : ''}
        </div>
        <div class="modal-foot"><span class="modal-foot-note">README 已截断展示，完整内容请在 GitHub 查看</span><div class="modal-foot-actions"><button type="button" class="btn" data-action="modal-close">关闭</button></div></div>
      </div>
    </div>`;
  }
  if (m.type === 'subagent') {
    const run = state.subagents.find((r) => r.id === m.runId);
    if (!run) return `<div class="modal-overlay" data-overlay="subagent"><div class="modal medium-modal"><div class="modal-head"><h2>子智能体记录不存在</h2><button type="button" class="icon-btn" data-action="modal-close">${icon('x', 18)}</button></div></div></div>`;
    const running = run.status === 'running' || run.status === 'queued';
    const tokens = (run.usage?.prompt || 0) + (run.usage?.completion || 0);
    const stepsHtml = (run.steps || []).length
      ? run.steps
          .map(
            (s, i) => `<div class="trace-step">
              <div class="trace-step-head"><span class="trace-dot"></span><strong>步骤 ${i + 1}</strong><span class="muted small">${esc(fmtTime(s.createdAt))}</span></div>
              ${s.reasoning ? `<details class="reasoning"><summary>${icon('sparkles', 13)} 思考过程 <span class="reasoning-meta">${fmtCompact(estimateReasoning(s.reasoning))} tokens</span></summary><div class="reasoning-body">${esc(s.reasoning).replace(/\n/g, '<br>')}</div></details>` : ''}
              ${renderToolEvents(s.toolEvents)}
              ${s.content ? `<div class="md">${mdCached(`trace:${s.id}`, s.content)}</div>` : ''}
            </div>`,
          )
          .join('')
      : `<div class="modal-loading">${running ? '<span class="spinner"></span>子智能体正在启动…' : '没有步骤记录。'}</div>`;
    return `<div class="modal-overlay" data-overlay="subagent">
      <div class="modal large-modal" role="dialog" aria-modal="true" aria-label="子智能体轨迹">
        <div class="modal-head">
          <div>
            <h2>${icon('bot', 18)} ${esc(run.role)} <span class="pill status-${run.status}">${running ? '<span class="spinner-dot sm"></span>' : ''}${esc(subagentStatusLabel(run.status))}</span></h2>
            <p>${esc(run.model || '当前模型')} · ${fmtCompact(tokens)} tokens · ${fmtDuration(subagentDuration(run))}${run.depth > 1 ? ` · 深度 ${run.depth}` : ''}${run.useGithub ? ' · 可调用 GitHub' : ' · 无外部工具'}</p>
          </div>
          <button type="button" class="icon-btn" data-action="modal-close">${icon('x', 19)}</button>
        </div>
        <div class="modal-body trace-body">
          <div class="trace-block"><div class="trace-label">任务</div><div class="trace-task">${esc(run.task)}</div></div>
          ${run.context ? `<details class="trace-block"><summary>补充上下文</summary><pre class="trace-pre">${esc(run.context)}</pre></details>` : ''}
          ${run.status === 'done' ? `<div class="trace-block"><div class="trace-label">最终结果</div><div class="md">${mdCached(`trace-result:${run.id}`, run.result || '')}</div></div>` : ''}
          ${run.status === 'error' ? `<div class="error-inline">${icon('alert', 15)}<span>${esc(run.error || '执行失败')}</span></div>` : ''}
          ${run.status === 'stopped' ? `<div class="stopped-inline">${icon('info', 15)}<span>${esc(run.error || '已手动停止')}</span></div>` : ''}
          <div class="trace-label">执行轨迹（${(run.steps || []).length} 步）</div>
          ${stepsHtml}
          ${running ? `<div class="trace-running"><span class="spinner-dot"></span>子智能体运行中，轨迹将实时更新…</div>` : ''}
        </div>
        <div class="modal-foot">
          <span class="modal-foot-note">${esc(fmtDateTime(run.createdAt))} 创建</span>
          <div class="modal-foot-actions">
            ${running ? `<button type="button" class="btn danger-ghost" data-action="subagent-stop" data-id="${attr(run.id)}">${icon('stop', 13)} 停止运行</button>` : ''}
            ${run.status === 'done' ? `<button type="button" class="btn btn-primary" data-action="quote-subagent" data-id="${attr(run.id)}">${icon('pin', 14)} 引用到对话</button>` : ''}
            <button type="button" class="btn" data-action="modal-close">关闭</button>
          </div>
        </div>
      </div>
    </div>`;
  }
  if (m.type === 'link') {
    return `<div class="modal-overlay" data-overlay="link">
      <div class="modal small-modal" role="dialog" aria-modal="true" aria-label="打开链接">
        <div class="modal-head"><h2>${icon('external', 17)} 打开外部链接</h2><button type="button" class="icon-btn" data-action="modal-close">${icon('x', 18)}</button></div>
        <div class="modal-body">
          <p class="confirm-msg">当前环境未能直接打开链接。请复制下方地址，在浏览器地址栏中打开：</p>
          <textarea id="link-fallback-text" class="code-textarea" rows="3" readonly>${esc(m.url || '')}</textarea>
        </div>
        <div class="modal-foot"><span></span><div class="modal-foot-actions"><button type="button" class="btn btn-primary" data-action="copy-link-fallback">${icon('copy', 14)} 复制链接</button><button type="button" class="btn" data-action="modal-close">关闭</button></div></div>
      </div>
    </div>`;
  }
  if (m.type === 'export-text') {
    const d = state.drafts.exportText || { filename: 'boundlss-backup.json', content: '', downloaded: false };
    return `<div class="modal-overlay" data-overlay="export-text">
      <div class="modal medium-modal" role="dialog" aria-modal="true" aria-label="导出内容">
        <div class="modal-head"><div><h2>${icon('download', 18)} 导出备份文本</h2><p>无法直接下载文件，请复制下方 JSON 自行保存为 ${esc(d.filename)}</p></div><button type="button" class="icon-btn" data-action="modal-close">${icon('x', 19)}</button></div>
        <div class="modal-body"><textarea id="export-textarea" class="code-textarea" rows="14" readonly>${esc(d.content)}</textarea></div>
        <div class="modal-foot"><span class="modal-foot-note">备份不包含 API Key 与 GitHub Token</span><div class="modal-foot-actions"><button type="button" class="btn btn-primary" data-action="copy-export-text">${icon('copy', 14)} 复制 JSON</button><button type="button" class="btn" data-action="modal-close">关闭</button></div></div>
      </div>
    </div>`;
  }
  if (m.type === 'import-text') {
    return `<div class="modal-overlay" data-overlay="import-text">
      <div class="modal medium-modal" role="dialog" aria-modal="true" aria-label="粘贴 JSON 导入">
        <div class="modal-head"><div><h2>${icon('upload', 18)} 粘贴 JSON 导入</h2><p>粘贴导出的 boundlss 备份内容，导入将覆盖当前全部数据</p></div><button type="button" class="icon-btn" data-action="modal-close">${icon('x', 19)}</button></div>
        <div class="modal-body"><textarea id="import-textarea" class="code-textarea" rows="14" data-input="import-text" placeholder="在此粘贴 JSON 备份内容…">${esc(state.drafts.importText || '')}</textarea></div>
        <div class="modal-foot"><span class="modal-foot-note">导入不会恢复 API Key / GitHub Token</span><div class="modal-foot-actions"><button type="button" class="btn" data-action="modal-close">取消</button><button type="button" class="btn btn-primary" data-action="import-text-submit">${icon('upload', 14)} 导入并覆盖</button></div></div>
      </div>
    </div>`;
  }
  return '';
}

/* ---------------------------------- Export ---------------------------------- */

export function renderApp() {
  const session = activeSessionOrNull();
  let view = state.view;
  if (view === 'skills') {
    state.view = 'plugins';
    view = 'plugins';
  }
  if (view === 'chat' && !session) view = 'home';
  const cls = [
    'app',
    `view-${view}`,
    `platform-${runtime.local ? 'local' : 'workbench'}`,
    state.ui.sidebarOpen ? 'sidebar-open' : '',
    state.ui.sidebarCollapsed ? 'sidebar-collapsed' : '',
    state.ui.inspectorOpen ? 'inspector-open' : '',
  ]
    .filter(Boolean)
    .join(' ');
  let main = '';
  if (view === 'home') main = renderHome();
  else if (view === 'chat') main = renderChatView(session);
  else if (view === 'plugins') main = renderPluginsView();
  else if (view === 'runCenter') main = renderRunCenterView();
  else if (view === 'github') main = renderGithubView();
  else if (view === 'subagents') main = renderSubagentsView();
  else if (view === 'tasks') main = renderTasksView();
  else if (view === 'workspace') main = renderWorkspaceView();
  else main = renderHome();
  const inspector = view === 'chat' && session ? renderInspector(session) : '';
  const sidebarBackdrop = state.ui.sidebarOpen && !state.ui.sidebarCollapsed ? `<div class="sidebar-backdrop" data-action="close-sidebar"></div>` : '';
  const inspectorBackdrop = view === 'chat' && state.ui.inspectorOpen ? `<div class="inspector-backdrop" data-action="toggle-inspector"></div>` : '';
  return `<div class="${cls}" id="app-shell">
    ${renderDesktopWindowChrome()}
    ${renderSidebar()}
    ${sidebarBackdrop}
    <main class="main" id="main">${main}</main>
    ${inspector}
    ${inspectorBackdrop}
    <input type="file" id="file-input" class="visually-hidden" multiple accept=".txt,.md,.markdown,.json,.jsonl,.csv,.tsv,.yml,.yaml,.xml,.html,.htm,.css,.scss,.less,.js,.mjs,.cjs,.ts,.tsx,.jsx,.py,.java,.kt,.go,.rs,.c,.h,.cpp,.cs,.rb,.php,.sh,.bat,.ps1,.toml,.ini,.log,.sql,.vue,.svelte,.png,.jpg,.jpeg,.webp,.gif,.bmp,.avif,text/*,image/png,image/jpeg,image/webp,image/gif,image/bmp,image/avif">
    <input type="file" id="backup-file-input" class="visually-hidden" accept=".json,application/json,text/plain">
  </div>`;
}

export function renderModal() {
  return renderPrimaryModal();
}

export function clearMarkdownCache() {
  mdCache.clear();
}