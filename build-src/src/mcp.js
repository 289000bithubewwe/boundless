// MCP 双向桥：管理 stdio MCP 服务，并把 MCP 工具注册进模型工具表 / ToolHost 执行链。
// 本模块不依赖 ui.js / agent.js，避免循环依赖。
import { isLocal } from './bridge.js';
import { icon } from './icons.js';
import { escapeHtml as esc, escapeAttr as attr } from './markdown.js';

const MCP_DEFAULT_TIMEOUT = 20000;

let updateHook = null;
let notifyHook = null;
let pendingRemoveId = '';
const snapshot = {
  loaded: false,
  loading: false,
  error: '',
  servers: [],
  tools: [],
  endpoint: '/api/mcp/rpc',
  protocolVersion: '2024-11-05',
  configFile: '',
  warning: '',
  busy: '',
  lastCheckedAt: 0,
};

export function setMcpUpdateHook(fn) {
  updateHook = typeof fn === 'function' ? fn : null;
}
export function setMcpNotify(fn) {
  notifyHook = typeof fn === 'function' ? fn : null;
}
function mcpUpdate() {
  try {
    updateHook?.();
  } catch {
    /* ignore render hook errors */
  }
}
function mcpNotify(message, type = 'info', ms = 2800) {
  try {
    notifyHook?.(message, type, ms);
  } catch {
    /* ignore */
  }
}

export function mcpSnapshot() {
  return snapshot;
}

export function mcpToolCount() {
  return snapshot.tools.length;
}

export function isMcpTool(name) {
  return /^mcp\.[a-z0-9_-]+\./i.test(String(name || '')) || snapshot.tools.some((t) => t.id === name);
}

async function mcpRequest(path, { method = 'GET', body, signal } = {}) {
  if (!isLocal()) throw new Error('MCP 桥仅在 boundlss 本地桌面版可用。');
  const headers = { 'X-Boundlss-Local': '1' };
  if (method !== 'GET') headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new Error(`本地服务连接失败：${err?.message || '无法访问本机接口'}`);
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!data || typeof data !== 'object') throw new Error(`本地服务返回错误（HTTP ${res.status}）`);
  if (!res.ok) throw new Error(data.error || `本地服务返回错误（HTTP ${res.status}）`);
  if (data.ok === false) throw new Error(data.error || 'MCP 操作失败');
  return data;
}

function applyPayload(data) {
  if (!data || typeof data !== 'object') return;
  if (Array.isArray(data.servers)) snapshot.servers = data.servers;
  if (Array.isArray(data.tools)) snapshot.tools = data.tools;
  if (typeof data.endpoint === 'string' && data.endpoint) snapshot.endpoint = data.endpoint;
  if (typeof data.protocolVersion === 'string' && data.protocolVersion) snapshot.protocolVersion = data.protocolVersion;
  if (typeof data.configFile === 'string') snapshot.configFile = data.configFile;
  snapshot.warning = typeof data.warning === 'string' ? data.warning : '';
  snapshot.error = '';
  snapshot.loaded = true;
  snapshot.lastCheckedAt = Date.now();
}

export async function loadMcp({ silent = true } = {}) {
  if (!isLocal()) return snapshot;
  if (snapshot.loading) return snapshot;
  snapshot.loading = true;
  if (!silent) mcpUpdate();
  try {
    const data = await mcpRequest('/api/mcp/list');
    applyPayload(data);
  } catch (err) {
    snapshot.error = err?.message || '读取 MCP 服务失败';
    snapshot.loaded = true;
  } finally {
    snapshot.loading = false;
    mcpUpdate();
  }
  return snapshot;
}

export function initMcpOnBoot() {
  if (!isLocal()) return;
  void loadMcp({ silent: true });
}

function splitArgsText(text) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const part = m[1] ?? m[2] ?? m[3] ?? '';
    if (part) out.push(part);
  }
  return out;
}

function parsePositiveInt(text, fallback) {
  const n = Number.parseInt(String(text || '').trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(120000, Math.max(1000, n));
}

export async function runMcpAction(action, target) {
  if (!isLocal() || snapshot.busy) return;
  if (action !== 'mcp-remove') pendingRemoveId = '';
  try {
    if (action === 'mcp-refresh-all') {
      snapshot.busy = 'refresh-all';
      mcpUpdate();
      const data = await mcpRequest('/api/mcp/refresh', { method: 'POST', body: {} });
      applyPayload(data);
      const failed = (data.results || []).filter((r) => r && r.ok === false).length;
      if (failed > 0) {
        snapshot.warning = `${failed} 个 MCP 服务连接失败，请检查命令、参数或 Node/Python 运行时。`;
        mcpNotify(`MCP 刷新完成，但有 ${failed} 个服务连接失败`, 'warn', 4200);
      } else {
        mcpNotify(`MCP 已刷新：${snapshot.servers.length} 个服务，${snapshot.tools.length} 个工具`, 'success', 3000);
      }
      return;
    }
    if (action === 'mcp-refresh') {
      const id = target?.dataset?.id || '';
      if (!id) return;
      snapshot.busy = `refresh:${id}`;
      mcpUpdate();
      const data = await mcpRequest('/api/mcp/refresh', { method: 'POST', body: { id } });
      const current = await mcpRequest('/api/mcp/list');
      applyPayload(current);
      const row = (data.results || [])[0];
      if (row && row.ok === false) throw new Error(row.error || 'MCP 服务连接失败');
      mcpNotify(`已重新连接 ${id}，发现 ${snapshot.tools.filter((t) => t.serverId === id).length} 个工具`, 'success', 3000);
      return;
    }
    if (action === 'mcp-remove') {
      const id = target?.dataset?.id || '';
      if (!id) return;
      // 行内二次确认：第一次点击变为「确认移除？」，再次点击才真正断开并摘除工具。
      if (pendingRemoveId !== id) {
        pendingRemoveId = id;
        mcpUpdate();
        return;
      }
      pendingRemoveId = '';
      snapshot.busy = `remove:${id}`;
      mcpUpdate();
      const data = await mcpRequest('/api/mcp/remove', { method: 'POST', body: { id } });
      applyPayload(data);
      mcpNotify(`已移除 MCP 服务 ${id}`, 'success', 2600);
      return;
    }
    if (action === 'mcp-add') {
      const name = String(document.getElementById('mcp-add-name')?.value || '').trim();
      const command = String(document.getElementById('mcp-add-command')?.value || '').trim();
      const argsRaw = String(document.getElementById('mcp-add-args')?.value || '').trim();
      const cwd = String(document.getElementById('mcp-add-cwd')?.value || '').trim();
      const timeoutText = String(document.getElementById('mcp-add-timeout')?.value || '').trim();
      if (!command) {
        mcpNotify('请填写启动命令，例如 node / python / cmd.exe', 'warn', 3200);
        document.getElementById('mcp-add-command')?.focus();
        return;
      }
      if (!name && !cwd) {
        // 名称可选：后端会用命令名生成 id；这里只是提前告知。
      }
      snapshot.busy = 'add';
      mcpUpdate();
      const body = {
        name: name || command,
        command,
        args: splitArgsText(argsRaw),
        cwd,
        timeoutMs: parsePositiveInt(timeoutText, MCP_DEFAULT_TIMEOUT),
        env: {},
      };
      let data;
      try {
        data = await mcpRequest('/api/mcp/add', { method: 'POST', body });
      } catch (err) {
        snapshot.busy = '';
        mcpUpdate();
        throw err;
      }
      applyPayload(data);
      for (const id of ['mcp-add-name', 'mcp-add-command', 'mcp-add-args', 'mcp-add-cwd', 'mcp-add-timeout']) {
        const el = document.getElementById(id);
        if (el) el.value = '';
      }
      const sid = data.serverId || '';
      if (data.warning) {
        snapshot.warning = data.warning;
        mcpNotify(`已保存 MCP 服务 ${sid}，但连接失败：${data.warning}`, 'warn', 5200);
      } else {
        const count = snapshot.tools.filter((t) => !sid || t.serverId === sid).length;
        mcpNotify(`已连接 MCP 服务 ${sid}：${count} 个工具已进入工具表`, 'success', 3200);
      }
      return;
    }
  } catch (err) {
    snapshot.error = err?.message || 'MCP 操作失败';
    mcpNotify(snapshot.error, 'error', 4600);
  } finally {
    snapshot.busy = '';
    mcpUpdate();
  }
}

export function mcpToolDefs() {
  if (!snapshot.tools.length) return [];
  const defs = [];
  for (const t of snapshot.tools) {
    const name = String(t.id || '');
    if (!/^mcp\./i.test(name)) continue;
    const schema = t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} };
    defs.push({
      type: 'function',
      function: {
        name,
        description: `[MCP · ${t.serverName || t.serverId || 'server'}] ${t.description || t.title || '外部 MCP 工具'}`.slice(0, 900),
        parameters: schema,
      },
    });
  }
  return defs;
}

function mcpFail(message, code = 'MCP_TOOL_ERROR', jobId = '') {
  return {
    ok: false,
    error: message,
    code,
    jobId,
    modelText: `MCP 工具执行失败：${message}`,
    ui: { kind: 'error', message, jobId },
  };
}

export async function executeMcpTool(name, args, { mode, workspaceRoot, sessionId, signal, reviewed } = {}) {
  if (!isLocal()) return mcpFail('MCP 工具仅在 boundlss 本地桌面版可用。', 'NOT_LOCAL');
  let res;
  try {
    res = await fetch('/api/tools/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Boundlss-Local': '1' },
      body: JSON.stringify({
        tool: name,
        args: args && typeof args === 'object' ? args : {},
        mode,
        workspaceRoot,
        sessionId: sessionId || '',
        reviewed: reviewed === true,
      }),
      signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    return mcpFail(`本地服务连接失败：${err?.message || '无法访问本机接口'}`, 'MCP_CONNECT_FAILED');
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!data || typeof data !== 'object') return mcpFail(`本地服务返回错误（HTTP ${res.status}）`, `HTTP_${res.status}`);
  if (!res.ok && res.status !== 202) return mcpFail(data.error || `本地服务返回错误（HTTP ${res.status}）`, data.code || `HTTP_${res.status}`);
  if (data.state === 'waiting_approval') {
    const msg = data.message || '该 MCP 工具调用等待人工审批';
    return {
      ok: false,
      error: msg,
      code: 'WAITING_APPROVAL',
      jobId: data.jobId || '',
      modelText: `MCP 工具调用 ${name} 已暂停：${msg}。请到「运行中心」批准或拒绝（任务 ${data.jobId || ''}）。`,
      ui: { kind: 'error', message: msg, jobId: data.jobId || '' },
    };
  }
  const raw = data.result && typeof data.result === 'object' ? data.result : {};
  if (data.ok === false || raw.ok === false) {
    return mcpFail(raw.error || data.error || 'MCP 工具执行失败', raw.code || data.code || 'MCP_TOOL_ERROR', data.jobId || '');
  }
  if (data.state === 'cancelled' || raw.cancelled) return mcpFail('已手动停止', 'ABORTED', data.jobId || '');
  const text = String(raw.text ?? '') || JSON.stringify(raw.structuredContent ?? raw.content ?? raw, null, 2);
  const clipped = text.length > 14000 ? `${text.slice(0, 14000)}…（已截断）` : text;
  return {
    ok: true,
    jobId: data.jobId || '',
    modelText: clipped,
    ui: {
      kind: 'mcp',
      title: raw.title || name,
      tool: name,
      serverId: raw.serverId || name.split('.')[1] || '',
      text,
      jobId: data.jobId || '',
    },
  };
}

/* ---------------------------------- UI ---------------------------------- */

function statusInfo(server) {
  if (server.connected) return { cls: 'ok', label: '已连接' };
  if (server.enabled === false) return { cls: 'off', label: '已停用' };
  if (server.lastError) return { cls: 'err', label: '连接失败' };
  return { cls: 'idle', label: '未连接' };
}

function renderMcpServerRow(server) {
  const id = String(server.id || '');
  const st = statusInfo(server);
  const cmd = [server.command, ...(Array.isArray(server.args) ? server.args : [])].join(' ');
  const toolCount = snapshot.tools.filter((t) => t.serverId === id).length || Number(server.cachedToolCount) || 0;
  const refreshing = snapshot.busy === `refresh:${id}`;
  const removing = snapshot.busy === `remove:${id}`;
  const confirming = pendingRemoveId === id;
  return `<div class="mcp-server-row">
    <span class="mcp-status-dot is-${st.cls}" title="${attr(st.label)}"></span>
    <div class="mcp-server-main">
      <div class="mcp-server-title"><strong>${esc(server.name || id)}</strong><code>${esc(id)}</code><span class="mcp-status-text is-${st.cls}">${esc(st.label)}</span></div>
      <div class="mcp-server-cmd" title="${attr(cmd)}">${esc(cmd || '(无启动命令)')}${server.cwd ? ` · cwd ${esc(server.cwd)}` : ''}</div>
      ${server.lastError ? `<div class="mcp-server-error">${icon('alert', 12)} ${esc(server.lastError)}</div>` : ''}
    </div>
    <span class="mcp-tool-count">${toolCount} 个工具</span>
    <div class="mcp-server-actions">
      <button type="button" class="btn btn-sm" data-action="mcp-refresh" data-id="${attr(id)}" ${snapshot.busy ? 'disabled' : ''}>${refreshing ? '<span class="spinner-dot"></span> 连接中' : `${icon('refresh', 12)} 重连`}</button>
      <button type="button" class="btn btn-sm ${confirming ? 'btn-danger' : 'btn-danger-soft'}" data-action="mcp-remove" data-id="${attr(id)}" ${snapshot.busy ? 'disabled' : ''} title="${confirming ? '再次点击确认移除该服务并摘除全部工具' : '移除该 MCP 服务'}">${removing ? '移除中…' : confirming ? `${icon('alert', 12)} 确认移除？` : `${icon('trash', 12)} 移除`}</button>
    </div>
  </div>`;
}

export function renderMcpPanel() {
  if (!isLocal()) return '';
  const servers = snapshot.servers || [];
  const tools = snapshot.tools || [];
  const connected = servers.filter((s) => s.connected).length;
  const loading = snapshot.loading && !snapshot.loaded;
  const busy = !!snapshot.busy;
  const toolPreview = tools.slice(0, 10);
  return `<section class="mcp-panel" id="mcp-panel">
    <div class="mcp-head">
      <div class="mcp-head-copy">
        <span class="plugin-deck-kicker">${icon('layers', 14)} MCP 双向桥</span>
        <h3>接入外部 MCP 服务</h3>
        <p>连接任意 stdio MCP 服务（Node / Python / 可执行文件）。发现的工具会自动注册进 ToolHost，并走同一套权限、自动审查、审批、审计与运行中心；本机同时提供 JSON-RPC 端点 <code>${esc(snapshot.endpoint)}</code> 给外部客户端调用。</p>
      </div>
      <div class="mcp-head-stats">
        <div class="plugin-stat"><b>${servers.length}</b><span>服务</span></div>
        <div class="plugin-stat ${connected ? 'live' : ''}"><b>${connected}</b><span>已连接</span></div>
        <div class="plugin-stat"><b>${tools.length}</b><span>工具</span></div>
      </div>
    </div>
    <div class="mcp-add-row">
      <div class="mcp-field mcp-field-name"><label for="mcp-add-name">名称</label><input id="mcp-add-name" type="text" placeholder="filesystem" autocomplete="off" ${busy ? 'disabled' : ''}></div>
      <div class="mcp-field mcp-field-cmd"><label for="mcp-add-command">启动命令</label><input id="mcp-add-command" type="text" placeholder="node 或 python 或 cmd.exe 或可执行文件路径" autocomplete="off" ${busy ? 'disabled' : ''}></div>
      <div class="mcp-field mcp-field-args"><label for="mcp-add-args">参数（空格分隔，支持引号）</label><input id="mcp-add-args" type="text" placeholder="D:\\mcp-server\\index.js" autocomplete="off" ${busy ? 'disabled' : ''}></div>
      <div class="mcp-field mcp-field-cwd"><label for="mcp-add-cwd">工作目录（可选）</label><input id="mcp-add-cwd" type="text" placeholder="D:\\mcp-server" autocomplete="off" ${busy ? 'disabled' : ''}></div>
      <div class="mcp-field mcp-field-timeout"><label for="mcp-add-timeout">超时 ms</label><input id="mcp-add-timeout" type="number" min="1000" max="120000" step="1000" placeholder="20000" ${busy ? 'disabled' : ''}></div>
      <div class="mcp-add-actions">
        <button type="button" class="btn btn-primary btn-sm" data-action="mcp-add" ${busy ? 'disabled' : ''}>${snapshot.busy === 'add' ? '<span class="spinner-dot"></span> 连接中…' : `${icon('plus', 13)} 添加并连接`}</button>
        <button type="button" class="btn btn-sm" data-action="mcp-refresh-all" ${busy ? 'disabled' : ''}>${snapshot.busy === 'refresh-all' ? '<span class="spinner-dot"></span> 刷新中' : `${icon('refresh', 13)} 全部重连`}</button>
      </div>
    </div>
    ${snapshot.error ? `<div class="mcp-inline mcp-inline-err">${icon('alert', 13)} ${esc(snapshot.error)}</div>` : ''}
    ${snapshot.warning ? `<div class="mcp-inline mcp-inline-warn">${icon('alert', 13)} ${esc(snapshot.warning)}</div>` : ''}
    ${loading
      ? `<div class="mcp-loading"><span class="spinner-dot"></span> 正在读取 MCP 服务配置与连接状态…</div>`
      : servers.length
        ? `<div class="mcp-server-list">${servers.map(renderMcpServerRow).join('')}</div>`
        : `<div class="mcp-empty">${icon('layers', 15)} 还没有接入 MCP 服务。填入启动命令即可连接；首次连接会读取 tools/list 并把工具自动放进模型工具表。</div>`}
    ${toolPreview.length
      ? `<div class="mcp-tool-chips"><span class="mcp-tools-label">已暴露工具</span>${toolPreview
          .map(
            (t) =>
              `<span class="mcp-tool-chip" title="${attr(t.description || '')}"><code>${esc(t.id)}</code><span>${esc(t.title || t.toolName || '')}</span></span>`,
          )
          .join('')}${tools.length > toolPreview.length ? `<span class="mcp-tool-more">+${tools.length - toolPreview.length}</span>` : ''}</div>`
      : ''}
    <div class="mcp-foot">
      <span>${icon('info', 12)} 外部客户端调用 <code>${esc(snapshot.endpoint)}</code> 需带请求头 <code>X-Boundlss-Local: 1</code>；配置写入 <code>${esc(snapshot.configFile || '本地数据目录/mcp/servers.json')}</code>。</span>
    </div>
  </section>`;
}