// v1.4–v1.5 local knowledge surfaces: long-term memory, Plan Canvas, cron,
// skill health/archive, capabilities and evaluation audit. All data stays local.
import {
  state,
  providerReady,
  getActiveSession,
  mergeSkillCatalog,
  fmtTime,
  fmtDateTime,
} from './state.js';
import { icon } from './icons.js';
import { renderMarkdown, escapeHtml as esc, escapeAttr as attr } from './markdown.js';

function isDesktopShell() {
  try {
    return typeof window !== 'undefined' && window.__BOUNDLSS_DESKTOP__ === true;
  } catch {
    return false;
  }
}

function localAvailable() {
  try {
    if (typeof window === 'undefined') return false;
    if (window.__BOUNDLSS_DESKTOP__ === true) return true;
    const host = String(window.location?.hostname || '');
    return host === '127.0.0.1' || host === 'localhost';
  } catch {
    return false;
  }
}

export async function knowledgeApi(path, body = {}, method = 'POST') {
  if (!localAvailable()) throw new Error('该能力仅在 boundlss 本地版可用');
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Boundlss-Local': '1' },
    body: method === 'GET' ? undefined : JSON.stringify(body && typeof body === 'object' ? body : {}),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!data || typeof data !== 'object') throw new Error(`本地服务返回错误（HTTP ${res.status}）`);
  if (!res.ok) throw new Error(data.error || `本地服务返回错误（HTTP ${res.status}）`);
  return data;
}

function cache() {
  if (!state.ui.knowledgeCache || typeof state.ui.knowledgeCache !== 'object') {
    state.ui.knowledgeCache = {
      loadedAt: 0,
      loading: false,
      error: '',
      memory: null,
      stats: null,
      plans: [],
      planDetail: null,
      selectedPlanId: '',
      cron: [],
      caps: null,
      skillCheck: null,
      ledger: [],
      evalList: null,
      searchResults: null,
      searchQuery: '',
      includeArchived: false,
    };
  }
  return state.ui.knowledgeCache;
}

export function knowledgeDraft() {
  if (!state.ui.knowledgeDraft || typeof state.ui.knowledgeDraft !== 'object') {
    state.ui.knowledgeDraft = {};
  }
  const d = state.ui.knowledgeDraft;
  const part = (key, defaults) => {
    if (!d[key] || typeof d[key] !== 'object') d[key] = { ...defaults };
    for (const [k, v] of Object.entries(defaults)) if (d[key][k] === undefined) d[key][k] = v;
    return d[key];
  };
  return {
    memory: part('memory', { title: '', content: '', level: 'memory', explicitUserRequest: false }),
    plan: part('plan', { title: '', content: '', bind: true }),
    planEdit: part('planEdit', { title: '', content: '', planId: '' }),
    annot: part('annot', { selector: 'plan', snippet: '', comment: '' }),
    verdict: part('verdict', { note: '' }),
    cron: part('cron', { name: '', schedule: '0 9 * * *', prompt: '', requiresSkills: '', requiresCommands: '' }),
    search: part('search', { query: '' }),
  };
}

export function setKnowledgeField(path, value) {
  const d = knowledgeDraft();
  const [group, field] = String(path || '').split('.');
  if (!group || !field || !d[group]) return;
  d[group][field] = value;
  if (path === 'memory.includeArchived') cache().includeArchived = value === true;
}

function tsLabel(ms) {
  const n = Number(ms) || 0;
  if (!n) return '—';
  try {
    return new Date(n).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return String(n);
  }
}

function shortText(text, max = 120) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function levelLabel(level) {
  if (level === 'user') return 'USER · 用户级';
  if (level === 'rules') return 'RULES · 工作区规则';
  return 'MEMORY · 常驻记忆';
}

function statusChip(status) {
  const map = {
    active: ['已审核', 'ok'],
    unreviewed: ['待审核', 'warn'],
    archived: ['已归档', 'muted'],
    open: ['待处理', 'warn'],
    resolved: ['已解决', 'ok'],
    done: ['完成', 'ok'],
    error: ['失败', 'danger'],
    blocked_config: ['缺配置', 'danger'],
    scheduled: ['已排期', 'ok'],
    queued: ['已排队', 'warn'],
    due: ['待执行', 'warn'],
  };
  const [label, tone] = map[status] || [status || '未知', 'muted'];
  return `<span class="kn-chip ${tone}">${esc(label)}</span>`;
}

/* ------------------------------- Local API glue ------------------------------ */

let syncingSessions = false;
let syncQueued = false;
const syncedAt = new Map();

export async function prepareMemoryForTurn(session, workspaceId = '') {
  if (!session || !isDesktopShell()) return { text: String(session?.memorySnapshotText || ''), changedText: '', created: false };
  try {
    const res = await knowledgeApi('/api/memory/snapshot', {
      sessionId: session.id,
      workspaceId: workspaceId || session.workspaceId || '',
    });
    if (res?.ok) {
      return { text: String(res.text || ''), changedText: String(res.changedText || ''), created: !!res.created };
    }
  } catch {
    /* memory is best-effort; a missing local service must never block chat */
  }
  return { text: String(session.memorySnapshotText || ''), changedText: '', created: false };
}

function planTitleFromReply(userText, assistantText) {
  const heading = String(assistantText || '')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => /^#{1,3}\s+\S/.test(line));
  if (heading) {
    const t = heading.replace(/^#{1,3}\s+/, '').replace(/[《》]/g, '').trim();
    if (t) return t.slice(0, 60);
  }
  const fallback = String(userText || '').replace(/\s+/g, ' ').trim().slice(0, 36);
  return fallback || '未命名计划';
}

// Runtime binding: when the user sends a message through the composer's “计划” entry,
// the assistant's reply is saved as a local Plan Canvas and bound to the session.
export async function autoBindPlanFromTurn(session, { userText = '', assistantText = '' } = {}) {
  if (!session || !localAvailable()) return { ok: false, skipped: true };
  const content = String(assistantText || '').trim();
  if (!content) return { ok: false, error: '没有可保存的计划正文' };
  const title = planTitleFromReply(userText, content);
  try {
    const res = await knowledgeApi('/api/plans/create', { title, content, sessionId: session.id || '' });
    if (!res?.ok || !res.plan?.id) return { ok: false, error: res?.error || '计划保存失败' };
    session.planCanvasId = String(res.plan.id);
    session.planCanvasTitle = String(res.plan.title || title);
    session.updatedAt = Date.now();
    const c = state.ui.knowledgeCache;
    if (c && Array.isArray(c.plans)) c.plans = [res.plan, ...c.plans.filter((p) => p && p.id !== res.plan.id)];
    return { ok: true, planId: session.planCanvasId, plan: res.plan };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export async function refreshMemorySnapshot(session, workspaceId = '') {
  if (!session || !localAvailable()) return { ok: false, error: '本地版不可用' };
  try {
    const res = await knowledgeApi('/api/memory/snapshot', {
      sessionId: session.id,
      workspaceId: workspaceId || session.workspaceId || '',
      refresh: true,
    });
    if (!res?.ok) return { ok: false, error: res?.error || '快照刷新失败' };
    return { ok: true, text: String(res.text || ''), changedText: String(res.changedText || '') };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export function syncSessionsToMemory() {
  if (!isDesktopShell()) return;
  if (syncingSessions) {
    syncQueued = true;
    return;
  }
  const sessions = (state.sessions || [])
    .filter((s) => !s.archived && Array.isArray(s.messages) && s.messages.length)
    .slice()
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, 120)
    .map((s) => {
      const messages = (s.messages || [])
        .filter((m) => (m.type === 'user' || m.type === 'assistant') && String(m.content || '').trim())
        .slice(-400)
        .map((m) => ({ role: m.type, content: String(m.content || '').slice(0, 24000) }));
      return { id: s.id, title: s.title || '未命名对话', workspaceId: s.workspaceId || '', updatedAt: s.updatedAt || 0, messages };
    })
    .filter((s) => s.messages.length && syncedAt.get(s.id) !== s.updatedAt);
  if (!sessions.length) return;
  syncingSessions = true;
  (async () => {
    try {
      const res = await knowledgeApi('/api/memory/sessions/sync', { sessions });
      if (res?.ok) {
        for (const s of sessions) syncedAt.set(s.id, s.updatedAt);
      }
    } catch {
      /* local archive sync is best-effort */
    } finally {
      syncingSessions = false;
      if (syncQueued) {
        syncQueued = false;
        setTimeout(() => syncSessionsToMemory(), 1200);
      }
    }
  })();
}

export async function pendingPlanFeedback(session) {
  const planId = String(session?.planCanvasId || '').trim();
  if (!planId || !localAvailable()) return { shouldBlock: false };
  try {
    const pending = await knowledgeApi('/api/plans/pending', { id: planId });
    if (!pending?.ok || !pending.shouldBlock || !String(pending.feedbackText || '').trim()) return { shouldBlock: false };
    let signature = `${planId}|${pending.pendingCount || 0}|${String(pending.feedbackText || '').length}`;
    try {
      const detail = await knowledgeApi('/api/plans/get', { id: planId });
      if (detail?.ok && detail.plan) {
        const p = detail.plan;
        const openIds = (p.annotations || []).filter((a) => a.status !== 'resolved').map((a) => a.id).join(',');
        signature = `${planId}|v${p.version || 1}|${openIds}|${p.verdict?.decision || ''}|${p.verdict?.at || ''}`;
      }
    } catch {
      /* fall back to the coarse signature above */
    }
    return { shouldBlock: true, planId, signature, feedbackText: String(pending.feedbackText || '') };
  } catch {
    return { shouldBlock: false };
  }
}

let loadingPromise = null;

export async function ensureKnowledgeLoaded({ force = false } = {}) {
  const c = cache();
  if (!localAvailable()) {
    c.error = '本地能力仅在 boundlss 本地版可用';
    return c;
  }
  if (loadingPromise && !force) return loadingPromise;
  if (!force && c.loadedAt && Date.now() - c.loadedAt < 5000) return c;
  c.loading = true;
  loadingPromise = (async () => {
    const modelConfigured = providerReady();
    const safe = (p, body) => p.then((r) => r).catch(() => null);
    const [memory, stats, plans, cron, caps, ledger, evalList, skillCheck] = await Promise.all([
      safe(knowledgeApi('/api/memory/list', { includeArchived: true })),
      safe(knowledgeApi('/api/memory/stats', {})),
      safe(knowledgeApi('/api/plans/list', {})),
      safe(knowledgeApi('/api/cron/list', { modelConfigured })),
      safe(knowledgeApi('/api/capabilities/status', {})),
      safe(knowledgeApi('/api/memory/skills/ledger', {})),
      safe(knowledgeApi('/api/eval/list', {})),
      force || !c.skillCheck ? safe(knowledgeApi('/api/memory/skills/check', {})) : Promise.resolve(c.skillCheck),
    ]);
    if (!memory && !plans && !caps) {
      c.error = '无法读取本地知识接口，请确认 boundlss 本地服务正在运行';
    } else {
      c.error = '';
      c.loadedAt = Date.now();
    }
    if (memory?.ok) c.memory = memory;
    if (stats?.ok) c.stats = stats;
    if (plans?.ok) c.plans = Array.isArray(plans.plans) ? plans.plans : [];
    if (cron?.ok) c.cron = Array.isArray(cron.jobs) ? cron.jobs : [];
    if (caps) c.caps = caps;
    if (ledger?.ok) c.ledger = Array.isArray(ledger.entries) ? ledger.entries : [];
    if (evalList?.ok) c.evalList = evalList;
    if (skillCheck?.ok) c.skillCheck = skillCheck;
    const selected = c.selectedPlanId || state.ui.inspectorPlanId || getActiveSession()?.planCanvasId || '';
    if (selected && (c.plans || []).some((p) => p.id === selected)) {
      try {
        const detail = await knowledgeApi('/api/plans/get', { id: selected });
        if (detail?.ok) {
          c.planDetail = detail.plan;
          c.selectedPlanId = selected;
          state.ui.inspectorPlanId = selected;
          syncPlanEditDraft(detail.plan);
        }
      } catch {
        /* ignore detail load failure */
      }
    }
    c.loading = false;
    return c;
  })().finally(() => {
    loadingPromise = null;
    cache().loading = false;
  });
  return loadingPromise;
}

export async function ensurePlanDetail(id) {
  const planId = String(id || '').trim();
  if (!planId || !localAvailable()) return null;
  const c = cache();
  try {
    const detail = await knowledgeApi('/api/plans/get', { id: planId });
    if (detail?.ok && detail.plan) {
      c.planDetail = detail.plan;
      c.selectedPlanId = planId;
      state.ui.inspectorPlanId = planId;
      syncPlanEditDraft(detail.plan);
      return detail.plan;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function syncPlanEditDraft(plan) {
  const d = knowledgeDraft();
  if (!plan) return;
  if (d.planEdit.planId !== plan.id) {
    d.planEdit.planId = plan.id;
    d.planEdit.title = plan.title || '';
    d.planEdit.content = plan.content || '';
    d.annot.selector = 'plan';
    d.annot.snippet = '';
    d.annot.comment = '';
    d.verdict.note = '';
  }
}

/* ------------------------------- Settings panel ------------------------------ */

export function renderKnowledgeSettingsPanel() {
  if (!localAvailable()) {
    return `<div class="settings-section"><div class="kn-notice">${icon('info', 14)} <span>长期记忆、Plan Canvas、定时任务与本地能力包仅在 boundlss 本地版可用。</span></div></div>`;
  }
  const c = cache();
  const d = knowledgeDraft();
  const memoryEntries = Array.isArray(c.memory?.entries) ? c.memory.entries : [];
  const counts = c.memory?.counts || { total: 0, active: 0, unreviewed: 0, archived: 0 };
  const shownEntries = c.includeArchived ? memoryEntries : memoryEntries.filter((e) => e.status !== 'archived');
  const session = getActiveSession();
  const boundPlanId = session?.planCanvasId || '';
  const plans = Array.isArray(c.plans) ? c.plans : [];
  const selectedId = c.selectedPlanId || '';
  const detail = c.planDetail && c.planDetail.id === selectedId ? c.planDetail : null;
  const jobs = Array.isArray(c.cron) ? c.cron : [];
  const caps = c.caps;
  const check = c.skillCheck;
  const ledger = Array.isArray(c.ledger) ? c.ledger : [];
  const restoredPaths = new Set(ledger.filter((e) => e.action === 'restore' && e.from).map((e) => String(e.from)));
  const archivedLedger = ledger
    .filter((e) => e.action === 'archive' && e.to && !restoredPaths.has(String(e.to)))
    .slice(-6)
    .reverse();
  const loading = c.loading ? `<div class="kn-loading">${icon('refresh', 13)} 正在读取本地数据…</div>` : '';
  return `<div class="kn-wrap">
    <div class="kn-top">
      <div class="kn-top-text">${icon('sparkles', 15)} <span>本地知识层 · 数据保存在本机数据目录；修改即时生效，无需点击「保存设置」。</span></div>
      <button type="button" class="btn btn-sm" data-action="kn-refresh" ${c.loading ? 'disabled' : ''}>${icon('refresh', 13)} 刷新全部</button>
    </div>
    ${c.error ? `<div class="kn-notice danger">${icon('alert', 14)} <span>${esc(c.error)}</span></div>` : ''}
    ${loading}

    <section class="kn-section" id="kn-memory">
      <div class="kn-sec-head">
        <div><h3>${icon('book', 15)} 长期记忆</h3><p>会话开始时冻结快照；会话中修改只落盘，并在下一条用户消息附「已变更条目」注记。默认 <code>unreviewed</code> 仅作上下文，不作为可执行策略。</p></div>
        <div class="kn-stats">
          <span class="kn-stat"><b>${counts.total || 0}</b> 总</span>
          <span class="kn-stat"><b>${counts.active || 0}</b> 已审核</span>
          <span class="kn-stat"><b>${counts.unreviewed || 0}</b> 待审</span>
          <span class="kn-stat"><b>${counts.archived || 0}</b> 归档</span>
        </div>
      </div>
      <div class="kn-card">
        <div class="kn-form-grid">
          <label class="field kn-span2"><span>标题（可选）</span><input type="text" data-input="knowledge" data-path="memory.title" value="${attr(d.memory.title)}" maxlength="80" placeholder="留空则取内容前 28 字"></label>
          <label class="field"><span>层级</span><select data-input="knowledge" data-path="memory.level">
            <option value="memory" ${d.memory.level === 'memory' ? 'selected' : ''}>MEMORY · 常驻记忆</option>
            <option value="rules" ${d.memory.level === 'rules' ? 'selected' : ''}>RULES · 工作区规则</option>
            <option value="user" ${d.memory.level === 'user' ? 'selected' : ''}>USER · 用户级全局</option>
          </select></label>
          <label class="kn-check"><input type="checkbox" data-change="knowledge" data-path="memory.explicitUserRequest" ${d.memory.explicitUserRequest ? 'checked' : ''}><span>用户明确要求记住（写入 USER 级必勾）</span></label>
          <label class="field kn-span2"><span>记忆内容</span><textarea rows="3" data-input="knowledge" data-path="memory.content" placeholder="例如：回答时优先给出可执行步骤，不要长篇寒暄">${esc(d.memory.content)}</textarea></label>
        </div>
        <div class="kn-actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="kn-memory-write">${icon('plus', 13)} 写入记忆</button>
          <span class="kn-hint">写入后为待审核；确认无误后再点「设为已审核」。</span>
        </div>
      </div>
      <div class="kn-toolbar">
        <label class="kn-check"><input type="checkbox" data-change="knowledge" data-path="memory.includeArchived" ${c.includeArchived ? 'checked' : ''}><span>显示已归档</span></label>
        <div class="kn-toolbar-right">
          ${session ? `<span class="kn-hint">当前会话快照：${String(session.memorySnapshotText || '').length ? `已冻结 ${String(session.memorySnapshotText || '').length} 字符` : '尚未冻结'}</span><button type="button" class="btn btn-sm" data-action="kn-memory-refresh-snapshot">${icon('refresh', 12)} 刷新当前会话快照</button>` : ''}
        </div>
      </div>
      ${
        shownEntries.length
          ? `<div class="kn-list">${shownEntries
              .map(
                (e) => `<div class="kn-item ${e.status === 'archived' ? 'is-muted' : ''}">
                  <div class="kn-item-main">
                    <div class="kn-item-title"><span class="kn-level">${esc(levelLabel(e.level))}</span><b>${esc(e.title || '未命名')}</b>${statusChip(e.status)}<span class="kn-meta">v${e.rev || 1} · ${esc(tsLabel(e.updatedAt))}</span></div>
                    <div class="kn-item-body">${esc(shortText(e.content, 220))}</div>
                  </div>
                  <div class="kn-item-actions">
                    ${e.status !== 'active' ? `<button type="button" class="btn btn-sm" data-action="kn-memory-promote" data-id="${attr(e.id)}">${icon('check', 12)} 设为已审核</button>` : ''}
                    ${e.status !== 'archived' ? `<button type="button" class="btn btn-sm" data-action="kn-memory-archive" data-id="${attr(e.id)}">${icon('archive', 12)} 归档</button>` : ''}
                  </div>
                </div>`,
              )
              .join('')}</div>`
          : `<div class="kn-empty">还没有记忆条目。写入长期偏好或工作区规则后，新会话会从冻结快照读取。</div>`
      }
      <div class="kn-card kn-subcard">
        <div class="kn-subhead">${icon('search', 14)} 本地会话检索 <span class="kn-meta">零 LLM 调用 · 仅搜索已同步到本机的历史会话</span></div>
        <div class="kn-inline-form">
          <input type="text" data-input="knowledge" data-path="search.query" value="${attr(d.search.query)}" placeholder="输入关键词，如：计划画布 / 定时任务" data-key="kn-search">
          <button type="button" class="btn btn-sm btn-primary" data-action="kn-search-sessions">${icon('search', 13)} 搜索</button>
        </div>
        ${
          c.searchResults === null
            ? ''
            : Array.isArray(c.searchResults) && c.searchResults.length
              ? `<div class="kn-list kn-search-list">${c.searchResults
                  .slice(0, 12)
                  .map(
                    (r) => `<div class="kn-item"><div class="kn-item-main"><div class="kn-item-title"><b>${esc(r.title || r.sessionId || '会话')}</b><span class="kn-meta">${esc(r.role || '')} · ${esc(tsLabel(r.updatedAt))} · 得分 ${Number(r.score || 0).toFixed(1)}</span></div><div class="kn-item-body">${esc(r.snippet || '')}</div></div></div>`,
                  )
                  .join('')}</div>`
              : `<div class="kn-empty">没有找到匹配的本地会话记录。发送几轮对话后会自动同步历史索引。</div>`
        }
      </div>
    </section>

    <section class="kn-section" id="kn-plans">
      <div class="kn-sec-head">
        <div><h3>${icon('file', 15)} Plan Canvas 计划画布</h3><p>右侧「计划」面板可渲染计划 Markdown、添加批注与审批；待处理批注或 <code>request-changes</code> 会在回合结束时推回主智能体。计划正文每次修改版本 +1 并清空旧 verdict。</p></div>
        <div class="kn-inline-actions">
          <button type="button" class="btn btn-sm" data-action="kn-open-plan-canvas">${icon('panelRight', 13)} 在右侧打开</button>
          <button type="button" class="btn btn-sm" data-action="kn-plans-refresh">${icon('refresh', 12)} 刷新</button>
        </div>
      </div>
      <div class="kn-card">
        <div class="kn-subhead">${icon('plus', 13)} 新建计划</div>
        <div class="kn-form-grid">
          <label class="field"><span>标题</span><input type="text" data-input="knowledge" data-path="plan.title" value="${attr(d.plan.title)}" maxlength="100" placeholder="例如：v1.5 更新计划"></label>
          <label class="kn-check"><input type="checkbox" data-change="knowledge" data-path="plan.bind" ${d.plan.bind ? 'checked' : ''}><span>创建后绑定到当前会话</span></label>
          <label class="field kn-span2"><span>计划正文（Markdown）</span><textarea rows="4" data-input="knowledge" data-path="plan.content" placeholder="# 目标&#10;## 步骤&#10;- ...">${esc(d.plan.content)}</textarea></label>
        </div>
        <div class="kn-actions"><button type="button" class="btn btn-primary btn-sm" data-action="kn-plan-create">${icon('plus', 13)} 创建计划</button></div>
      </div>
      ${
        plans.length
          ? `<div class="kn-plan-list">${plans
              .map(
                (p) => `<button type="button" class="kn-plan-pill ${selectedId === p.id ? 'active' : ''}" data-action="kn-plan-select" data-id="${attr(p.id)}">
                  <span class="kn-plan-pill-title">${esc(p.title || '未命名计划')}</span>
                  <span class="kn-meta">v${p.version || 1}</span>
                  ${Number(p.pendingCount || 0) > 0 ? `<span class="kn-chip warn">待处理 ${Number(p.pendingCount || 0)}</span>` : ''}
                  ${boundPlanId === p.id ? `<span class="kn-chip ok">当前会话</span>` : ''}
                  ${p.archived ? `<span class="kn-chip muted">已归档</span>` : ''}
                </button>`,
              )
              .join('')}</div>`
          : `<div class="kn-empty">还没有计划。创建一份 Markdown 计划后，可在右侧「计划」面板批注和审批。</div>`
      }
      ${
        detail
          ? `<div class="kn-plan-detail">
              <div class="kn-plan-head">
                <div><b>${esc(detail.title)}</b> <span class="kn-meta">v${detail.version || 1} · 更新于 ${esc(tsLabel(detail.updatedAt))}</span></div>
                <div class="kn-inline-actions">
                  ${boundPlanId === detail.id ? `<span class="kn-chip ok">已绑定当前会话</span><button type="button" class="btn btn-sm" data-action="kn-plan-unbind">解绑</button>` : `<button type="button" class="btn btn-sm" data-action="kn-plan-bind" data-id="${attr(detail.id)}">${icon('pin', 12)} 绑定当前会话</button>`}
                  <button type="button" class="btn btn-sm" data-action="kn-plan-archive" data-id="${attr(detail.id)}">${icon('archive', 12)} ${detail.archived ? '恢复' : '归档'}</button>
                </div>
              </div>
              <div class="kn-plan-render md-body">${renderMarkdown(detail.content || '')}</div>
              <div class="kn-subhead">${icon('edit', 13)} 编辑正文 <span class="kn-meta">版本 v${detail.version || 1}；保存后正文变化会清空旧审批</span></div>
              <div class="kn-form-grid">
                <label class="field kn-span2"><span>标题</span><input type="text" data-input="knowledge" data-path="planEdit.title" value="${attr(d.planEdit.planId === detail.id ? d.planEdit.title : detail.title || '')}"></label>
                <label class="field kn-span2"><span>正文 Markdown</span><textarea rows="6" data-input="knowledge" data-path="planEdit.content">${esc(d.planEdit.planId === detail.id ? d.planEdit.content : detail.content || '')}</textarea></label>
              </div>
              <div class="kn-actions"><button type="button" class="btn btn-sm btn-primary" data-action="kn-plan-edit-save" data-id="${attr(detail.id)}">${icon('save', 13)} 保存正文</button></div>
              <div class="kn-subhead">${icon('message', 13)} 批注 <span class="kn-meta">${(detail.annotations || []).filter((a) => a.status !== 'resolved').length} 条待处理</span></div>
              <div class="kn-form-grid">
                <label class="field"><span>选择器 selector</span><input type="text" data-input="knowledge" data-path="annot.selector" value="${attr(d.annot.selector)}" placeholder="plan 或章节/段落标识"></label>
                <label class="field"><span>摘录 snippet（可选）</span><input type="text" data-input="knowledge" data-path="annot.snippet" value="${attr(d.annot.snippet)}" placeholder="引用原文片段，便于定位"></label>
                <label class="field kn-span2"><span>批注内容</span><textarea rows="2" data-input="knowledge" data-path="annot.comment" placeholder="说明需要修改的地方">${esc(d.annot.comment)}</textarea></label>
              </div>
              <div class="kn-actions"><button type="button" class="btn btn-sm btn-primary" data-action="kn-plan-annotate" data-id="${attr(detail.id)}">${icon('plus', 13)} 添加批注</button></div>
              ${
                (detail.annotations || []).length
                  ? `<div class="kn-list">${detail.annotations
                      .map(
                        (a) => `<div class="kn-item ${a.status === 'resolved' ? 'is-muted' : ''}">
                          <div class="kn-item-main">
                            <div class="kn-item-title">${statusChip(a.status)}<span class="kn-meta">${esc(a.author || 'user')} · ${esc(a.selector || 'plan')} · ${esc(tsLabel(a.createdAt))}</span></div>
                            ${a.snippet ? `<div class="kn-quote">「${esc(shortText(a.snippet, 120))}」</div>` : ''}
                            <div class="kn-item-body">${esc(a.comment || '')}</div>
                          </div>
                          ${a.status !== 'resolved' ? `<div class="kn-item-actions"><button type="button" class="btn btn-sm" data-action="kn-plan-resolve" data-id="${attr(detail.id)}" data-annotation-id="${attr(a.id)}">${icon('check', 12)} 已解决</button></div>` : ''}
                        </div>`,
                      )
                      .join('')}</div>`
                  : `<div class="kn-empty">暂无批注。添加后若未解决，会阻止该会话回合直接结束。</div>`
              }
              <div class="kn-subhead">${icon('shieldCheck', 13)} 审批 verdict <span class="kn-meta">${detail.verdict ? `${esc(detail.verdict.decision)} · v${detail.verdict.version || detail.version || 1} · ${esc(tsLabel(detail.verdict.at))}` : '尚未审批'}</span></div>
              <div class="kn-inline-form">
                <input type="text" data-input="knowledge" data-path="verdict.note" value="${attr(d.verdict.note)}" placeholder="审批说明（可选）">
                <button type="button" class="btn btn-sm" data-action="kn-plan-verdict" data-decision="approve" data-id="${attr(detail.id)}">${icon('check', 12)} 批准</button>
                <button type="button" class="btn btn-sm" data-action="kn-plan-verdict" data-decision="request-changes" data-id="${attr(detail.id)}">${icon('edit', 12)} 要求修改</button>
              </div>
            </div>`
          : ''
      }
    </section>

    <section class="kn-section" id="kn-cron">
      <div class="kn-sec-head">
        <div><h3>${icon('clock', 15)} 定时任务 cron</h3><p>调度前零 Token 预检（模型/技能/命令依赖）；缺配置标记 <code>blocked_config</code> 且只提醒一次；不自动执行 shell 命令；结果写入本地记录。当前模型：${providerReady() ? '<span class="ok-text">已配置</span>' : '<span class="warn-text">未配置</span>'}。</p></div>
        <button type="button" class="btn btn-sm" data-action="kn-cron-refresh">${icon('refresh', 12)} 刷新</button>
      </div>
      <div class="kn-card">
        <div class="kn-form-grid">
          <label class="field"><span>名称</span><input type="text" data-input="knowledge" data-path="cron.name" value="${attr(d.cron.name)}" maxlength="60" placeholder="例如：每日简报"></label>
          <label class="field"><span>调度</span><input type="text" data-input="knowledge" data-path="cron.schedule" value="${attr(d.cron.schedule)}" placeholder="0 9 * * * / every:60 / 每60分钟"></label>
          <label class="field"><span>依赖技能（逗号分隔，可选）</span><input type="text" data-input="knowledge" data-path="cron.requiresSkills" value="${attr(d.cron.requiresSkills)}" placeholder="例如：web, tdd"></label>
          <label class="field"><span>依赖命令（逗号分隔，可选）</span><input type="text" data-input="knowledge" data-path="cron.requiresCommands" value="${attr(d.cron.requiresCommands)}" placeholder="例如：node, git"></label>
          <label class="field kn-span2"><span>任务提示词</span><textarea rows="3" data-input="knowledge" data-path="cron.prompt" placeholder="到期后发送给主智能体的任务说明">${esc(d.cron.prompt)}</textarea></label>
        </div>
        <div class="kn-actions"><button type="button" class="btn btn-sm btn-primary" data-action="kn-cron-create">${icon('plus', 13)} 创建定时任务</button><span class="kn-hint">支持 cron（分 时 日 月 周）、every:N、每N分钟；使用当前模型配置做预检。</span></div>
      </div>
      ${
        jobs.length
          ? `<div class="kn-list">${jobs
              .map((j) => {
                const pf = j.preflight || {};
                const blockers = Array.isArray(pf.blockers) ? pf.blockers : Array.isArray(j.blockers) ? j.blockers : [];
                return `<div class="kn-item">
                  <div class="kn-item-main">
                    <div class="kn-item-title"><b>${esc(j.name || j.id)}</b>${statusChip(j.lastStatus || 'scheduled')}${j.enabled === false ? '<span class="kn-chip muted">已停用</span>' : ''}<span class="kn-meta">${esc(j.schedule || '')} · 下次 ${esc(tsLabel(j.nextRunAt))}</span></div>
                    <div class="kn-item-body">${esc(shortText(j.prompt, 160))}</div>
                    ${blockers.length ? `<div class="kn-blockers">${blockers.map((b) => `<span class="kn-chip danger">${esc(b.code || 'BLOCKER')}：${esc(b.message || b.detail || '')}</span>`).join('')}</div>` : ''}
                    ${j.lastResult ? `<div class="kn-meta">最近结果（${esc(j.lastStatus || '')}）：${esc(shortText(j.lastResult, 160))}</div>` : ''}
                  </div>
                  <div class="kn-item-actions">
                    <button type="button" class="btn btn-sm" data-action="kn-cron-run" data-id="${attr(j.id)}">${icon('play', 12)} 立即运行</button>
                    <button type="button" class="btn btn-sm" data-action="kn-cron-toggle" data-id="${attr(j.id)}" data-enabled="${j.enabled === false ? 'true' : 'false'}">${j.enabled === false ? '启用' : '停用'}</button>
                    <button type="button" class="btn btn-sm" data-action="kn-cron-delete" data-id="${attr(j.id)}">${icon('trash', 12)} 删除</button>
                  </div>
                </div>`;
              })
              .join('')}</div>`
          : `<div class="kn-empty">还没有定时任务。cron 只在本地应用运行时由前端触发到期任务；应用未运行不会偷跑。</div>`
      }
    </section>

    <section class="kn-section" id="kn-capabilities">
      <div class="kn-sec-head">
        <div><h3>${icon('puzzle', 15)} 可选本地能力包</h3><p>重依赖不默认捆绑：默认离线、不自动下载模型、可卸载；未安装时返回 <code>NEED_SETUP</code> 与安装说明，不会自动下载。</p></div>
        <button type="button" class="btn btn-sm" data-action="kn-cap-refresh">${icon('refresh', 12)} 重新探测</button>
      </div>
      ${
        caps && caps.modules
          ? `<div class="kn-cap-grid">${Object.values(caps.modules)
              .map(
                (m) => `<div class="kn-cap ${m.ready ? 'ready' : 'missing'}">
                  <div class="kn-cap-head"><b>${esc(m.name || m.label || m.id || '能力')}</b>${m.ready ? `<span class="kn-chip ok">就绪</span>` : `<span class="kn-chip warn">未安装 / 需配置</span>`}</div>
                  <div class="kn-cap-detail">${esc(m.detail || '')}</div>
                  ${m.version ? `<div class="kn-meta">版本：${esc(m.version)}</div>` : ''}
                  ${m.installHint ? `<div class="kn-cap-hint">${esc(m.installHint)}</div>` : ''}
                </div>`,
              )
              .join('')}
            <div class="kn-cap-note">${icon('shield', 13)} 默认离线：${caps.defaultOffline ? '是' : '否'} · 自动下载模型：${caps.autoDownloadModels ? '是' : '否'} · 数据目录：${esc(caps.dataDir || '')}</div>
          </div>`
          : `<div class="kn-empty">${c.caps ? '能力状态为空' : '尚未读取能力状态，点击「刷新全部」重试。'}</div>`
      }
    </section>

    <section class="kn-section" id="kn-skills-health">
      <div class="kn-sec-head">
        <div><h3>${icon('shieldCheck', 15)} 技能库体检与归档</h3><p>检查已安装技能的体积、引用文件数量与失效路径；低使用技能只归档、可恢复，不自动硬删除，操作写入 ledger。</p></div>
        <button type="button" class="btn btn-sm" data-action="kn-skill-check">${icon('refresh', 12)} 运行体检</button>
      </div>
      ${
        check
          ? `<div class="kn-card">
              <div class="kn-inline-stats"><span>${icon('check', 13)} 检查 ${Number((check.skills || []).length)} 个已安装技能</span><span>${icon('alert', 13)} ${Number((check.warnings || []).length)} 条警告</span><span>${icon('archive', 13)} ${Number((check.archiveCandidates || []).length)} 个可归档候选</span></div>
              ${(check.warnings || []).length ? `<div class="kn-list kn-compact">${check.warnings
                .map((w) => `<div class="kn-item"><div class="kn-item-main"><div class="kn-item-title"><span class="kn-chip warn">${esc(w.code || 'WARN')}</span><b>${esc(w.skill || '')}</b></div><div class="kn-item-body">${esc(w.message || '')}</div></div></div>`)
                .join('')}</div>` : ''}
              ${(check.archiveCandidates || []).length ? `<div class="kn-subhead">${icon('archive', 13)} 低使用候选（仅归档、可恢复）</div><div class="kn-list kn-compact">${check.archiveCandidates
                .map((a) => `<div class="kn-item"><div class="kn-item-main"><div class="kn-item-title"><b>${esc(a.name)}</b><span class="kn-meta">使用 ${a.uses || 0} 次</span></div><div class="kn-item-body">${esc(a.note || '')}</div></div><div class="kn-item-actions"><button type="button" class="btn btn-sm" data-action="kn-skill-archive" data-name="${attr(a.name)}">${icon('archive', 12)} 归档</button></div></div>`)
                .join('')}</div>` : ''}
              ${archivedLedger.length ? `<div class="kn-subhead">${icon('clock', 13)} 最近归档（可恢复）</div><div class="kn-list kn-compact">${archivedLedger
                .map((l) => `<div class="kn-item"><div class="kn-item-main"><div class="kn-item-title"><b>${esc(l.skill || '')}</b><span class="kn-meta">${esc(tsLabel(l.at))}</span></div><div class="kn-item-body">${esc(l.to || '')}</div></div><div class="kn-item-actions"><button type="button" class="btn btn-sm" data-action="kn-skill-restore" data-archive-path="${attr(l.to || '')}" data-name="${attr(l.skill || '')}">恢复</button></div></div>`)
                .join('')}</div>` : ''}
            </div>`
          : `<div class="kn-empty">尚未运行体检。</div>`
      }
    </section>

    <section class="kn-section" id="kn-eval">
      <div class="kn-sec-head">
        <div><h3>${icon('chart', 15)} 评测与防篡改审计</h3><p>配置/提示词/技能变更使用 SHA-256 内容寻址；评测记录 append-only，历史禁止修改删除，激活失败自动回滚。</p></div>
        <button type="button" class="btn btn-sm" data-action="kn-eval-refresh">${icon('refresh', 12)} 刷新</button>
      </div>
      <div class="kn-card kn-eval-card">
        ${renderEvalSummary(c.evalList)}
      </div>
    </section>
  </div>`;
}

function renderEvalSummary(list) {
  if (!list || !list.ok) return `<div class="kn-empty">尚未读取评测记录。</div>`;
  const counts = list.counts && typeof list.counts === 'object' ? list.counts : {};
  const count = (key, value) => Number(counts[key] ?? (Array.isArray(value) ? value.length : Number(value) || 0)) || 0;
  const records = count('records', list.records);
  const decisions = count('decisions', list.decisions);
  const evidence = count('evidence', list.evidence);
  return `<div class="kn-inline-stats"><span>${icon('chart', 13)} 评测记录 ${records}</span><span>${icon('check', 13)} 晋级/回滚决策 ${decisions}</span><span>${icon('shieldCheck', 13)} 证据 ${evidence}</span></div>
    <div class="kn-hint">完整记录位于本机数据目录 <code>knowledge/eval/</code>，可通过 <code>/api/eval/*</code> 追加记录、对比基线与激活回滚；未提供修改/删除接口。</div>`;
}

/* ------------------------------- Plan inspector ------------------------------ */

export function renderInspectorPlanCanvas(session) {
  if (!localAvailable()) {
    return `<div class="insp-section"><div class="insp-card"><div class="insp-empty">Plan Canvas 仅在 boundlss 本地版可用。</div></div></div>`;
  }
  const c = cache();
  const plans = Array.isArray(c.plans) ? c.plans : [];
  const boundId = session?.planCanvasId || '';
  const selectedId = state.ui.inspectorPlanId || boundId || c.selectedPlanId || '';
  const detail = c.planDetail && c.planDetail.id === selectedId ? c.planDetail : null;
  const d = knowledgeDraft();
  return `<div class="insp-section kn-insp-plan">
    <div class="insp-card">
      <div class="insp-card-title">${icon('file', 15)} 计划列表 <span class="count-pill">${plans.length}</span></div>
      ${
        plans.length
          ? `<div class="kn-plan-pills">${plans
              .filter((p) => !p.archived)
              .slice(0, 10)
              .map(
                (p) => `<button type="button" class="kn-plan-pill ${selectedId === p.id ? 'active' : ''}" data-action="kn-plan-select" data-id="${attr(p.id)}">${esc(shortText(p.title || '未命名计划', 16))}${Number(p.pendingCount || 0) > 0 ? `<span class="kn-dot"></span>` : ''}${boundId === p.id ? `<span class="kn-bound-tag">已绑</span>` : ''}</button>`,
              )
              .join('')}</div>`
          : `<div class="insp-empty">还没有计划。到「设置 → 记忆与计划」创建一份 Markdown 计划。</div>`
      }
      <div class="insp-btn-row">
        <button type="button" class="btn btn-sm" data-action="kn-open-knowledge" data-section="plans">${icon('plus', 13)} 新建 / 管理计划</button>
        ${detail ? (boundId === detail.id ? `<button type="button" class="btn btn-sm" data-action="kn-plan-unbind">解绑会话</button>` : `<button type="button" class="btn btn-sm" data-action="kn-plan-bind" data-id="${attr(detail.id)}">${icon('pin', 12)} 绑定本会话</button>`) : ''}
      </div>
    </div>
    ${
      detail
        ? `<div class="insp-card">
            <div class="kn-insp-plan-head">
              <div><b>${esc(detail.title || '未命名计划')}</b><span class="kn-meta">v${detail.version || 1}</span></div>
              <button type="button" class="icon-btn xs" data-action="kn-plans-refresh" title="刷新">${icon('refresh', 13)}</button>
            </div>
            <div class="kn-insp-plan-badges">
              ${boundId === detail.id ? `<span class="kn-chip ok">已绑定当前会话</span>` : `<span class="kn-chip muted">未绑定</span>`}
              ${(detail.annotations || []).filter((a) => a.status !== 'resolved').length ? `<span class="kn-chip warn">待处理 ${(detail.annotations || []).filter((a) => a.status !== 'resolved').length}</span>` : ''}
              ${detail.verdict ? `<span class="kn-chip ${detail.verdict.decision === 'approve' ? 'ok' : 'warn'}">${detail.verdict.decision === 'approve' ? '已批准' : '要求修改'}</span>` : ''}
            </div>
            <div class="kn-insp-plan-md md-body">${renderMarkdown(detail.content || '')}</div>
            <div class="kn-subhead">${icon('message', 13)} 批注</div>
            ${
              (detail.annotations || []).length
                ? `<div class="kn-ann-list">${detail.annotations
                    .map(
                      (a) => `<div class="kn-ann ${a.status === 'resolved' ? 'is-muted' : ''}">
                        <div class="kn-ann-head">${statusChip(a.status)}<span class="kn-meta">${esc(a.selector || 'plan')} · ${esc(tsLabel(a.createdAt))}</span></div>
                        ${a.snippet ? `<div class="kn-quote">「${esc(shortText(a.snippet, 80))}」</div>` : ''}
                        <div class="kn-ann-body">${esc(a.comment || '')}</div>
                        ${a.status !== 'resolved' ? `<button type="button" class="btn btn-xs" data-action="kn-plan-resolve" data-id="${attr(detail.id)}" data-annotation-id="${attr(a.id)}">${icon('check', 11)} 标记已解决</button>` : ''}
                      </div>`,
                    )
                    .join('')}</div>`
                : `<div class="insp-empty">暂无批注。点选文字不会自动定位，可在下方选择器与摘录里记录定位。</div>`
            }
            <div class="kn-ann-form">
              <div class="kn-inline-form kn-compact-form">
                <input type="text" data-input="knowledge" data-path="annot.selector" value="${attr(d.annot.selector)}" placeholder="selector，如 plan / 第2节" aria-label="批注选择器">
                <input type="text" data-input="knowledge" data-path="annot.snippet" value="${attr(d.annot.snippet)}" placeholder="原文摘录（可选）" aria-label="批注摘录">
              </div>
              <textarea rows="2" data-input="knowledge" data-path="annot.comment" placeholder="给计划的修改意见或批注">${esc(d.annot.comment)}</textarea>
              <div class="kn-inline-actions">
                <button type="button" class="btn btn-sm btn-primary" data-action="kn-plan-annotate" data-id="${attr(detail.id)}">${icon('plus', 12)} 添加批注</button>
                <button type="button" class="btn btn-sm" data-action="kn-plan-verdict" data-decision="approve" data-id="${attr(detail.id)}">${icon('check', 12)} 批准</button>
                <button type="button" class="btn btn-sm" data-action="kn-plan-verdict" data-decision="request-changes" data-id="${attr(detail.id)}">要求修改</button>
              </div>
              <input type="text" data-input="knowledge" data-path="verdict.note" value="${attr(d.verdict.note)}" placeholder="审批说明（可选）" aria-label="审批说明">
            </div>
            ${detail.verdict?.note ? `<div class="kn-hint">审批说明：${esc(detail.verdict.note)}</div>` : ''}
          </div>`
        : plans.length
          ? `<div class="insp-card"><div class="insp-empty">选择一个计划查看 Markdown 正文、批注与审批。</div></div>`
          : ''
    }
  </div>`;
}

/* ------------------------------- Action handler ------------------------------ */

async function reloadKnowledge(force = true) {
  await ensureKnowledgeLoaded({ force });
  const c = cache();
  if (c.selectedPlanId) await ensurePlanDetail(c.selectedPlanId);
  return c;
}

export async function handleKnowledgeAction(action, el, helpers = {}) {
  const { showToast = () => {}, scheduleRender = () => {} } = helpers;
  const c = cache();
  const d = knowledgeDraft();
  const id = el?.dataset?.id || '';
  const data = el?.dataset || {};
  const active = getActiveSession();
  const refresh = async (force = true) => {
    await reloadKnowledge(force);
    scheduleRender({ immediate: true });
  };
  const toast = (message, type = 'info', ms) => showToast(message, type, ms);
  const failToast = (err) => toast(err?.message || '操作失败', 'error', 4200);
  const failResult = (res) => {
    const msg = res?.error || '操作失败';
    if (res?.code === 'USER_SCOPE_REQUIRES_EXPLICIT') toast('用户级全局记忆需要勾选「用户明确要求记住」后再写入', 'warn', 4200);
    else toast(msg, 'warn', 4200);
  };

  if (!String(action || '').startsWith('kn-')) return false;

  try {
    switch (action) {
      case 'kn-refresh':
        await refresh(true);
        toast('已刷新本地知识数据', 'success', 1800);
        return true;
      case 'kn-memory-write': {
        const body = {
          title: d.memory.title,
          content: d.memory.content,
          level: d.memory.level || 'memory',
          explicitUserRequest: d.memory.explicitUserRequest === true,
        };
        if (!String(body.content || '').trim()) return toast('请填写记忆内容', 'warn'), true;
        const res = await knowledgeApi('/api/memory/write', body);
        if (!res?.ok) return failResult(res), true;
        d.memory.title = '';
        d.memory.content = '';
        d.memory.explicitUserRequest = false;
        await refresh(true);
        toast('已写入记忆（默认待审核，仅作上下文参考）', 'success', 3000);
        return true;
      }
      case 'kn-memory-promote':
      case 'kn-memory-archive': {
        if (!id) return true;
        const res = await knowledgeApi(action === 'kn-memory-promote' ? '/api/memory/promote' : '/api/memory/archive', { id });
        if (!res?.ok) return failResult(res), true;
        await refresh(true);
        toast(action === 'kn-memory-promote' ? '已设为已审核记忆' : '已归档记忆（不进入快照）', 'success', 2200);
        return true;
      }
      case 'kn-memory-refresh-snapshot': {
        if (!active) return toast('当前没有活动会话', 'warn'), true;
        const res = await refreshMemorySnapshot(active, active.workspaceId || '');
        if (!res.ok) return toast(res.error || '刷新快照失败', 'error', 3200), true;
        active.memorySnapshotText = res.text || '';
        active.memorySnapshotAt = Date.now();
        scheduleRender({ immediate: true });
        toast('已按当前记忆刷新本会话冻结快照', 'success', 2400);
        return true;
      }
      case 'kn-search-sessions': {
        const q = String(d.search.query || '').trim();
        if (!q) return toast('请输入检索关键词', 'warn', 2000), true;
        try {
          const res = await knowledgeApi('/api/memory/session_search', { query: q, limit: 20 });
          if (!res?.ok) return failResult(res), true;
          c.searchResults = Array.isArray(res.results) ? res.results : [];
          c.searchQuery = q;
          scheduleRender({ immediate: true });
          toast(`本地检索命中 ${c.searchResults.length} 条（0 次 LLM 调用）`, 'info', 2400);
        } catch (err) {
          c.searchResults = [];
          failToast(err);
          scheduleRender({ immediate: true });
        }
        return true;
      }
      case 'kn-plan-create': {
        const content = String(d.plan.content || '').trim();
        if (!content) return toast('请填写计划正文', 'warn', 2200), true;
        const res = await knowledgeApi('/api/plans/create', {
          title: String(d.plan.title || '').trim() || '未命名计划',
          content,
          sessionId: active?.id || '',
        });
        if (!res?.ok) return failResult(res), true;
        const plan = res.plan;
        c.selectedPlanId = plan.id;
        state.ui.inspectorPlanId = plan.id;
        if (d.plan.bind && active) {
          active.planCanvasId = plan.id;
          try {
            helpers.saveNow?.();
          } catch {
            /* ignore */
          }
        }
        d.plan.title = '';
        d.plan.content = '';
        await reloadKnowledge(true);
        scheduleRender({ immediate: true });
        toast(d.plan.bind && active ? '已创建计划并绑定到当前会话' : '已创建计划', 'success', 2600);
        return true;
      }
      case 'kn-plan-select': {
        if (!id) return true;
        c.selectedPlanId = id;
        state.ui.inspectorPlanId = id;
        await ensurePlanDetail(id);
        scheduleRender({ immediate: true });
        return true;
      }
      case 'kn-plans-refresh': {
        await reloadKnowledge(true);
        if (state.ui.inspectorPlanId) await ensurePlanDetail(state.ui.inspectorPlanId);
        scheduleRender({ immediate: true });
        return true;
      }
      case 'kn-plan-bind': {
        const planId = id || state.ui.inspectorPlanId || c.selectedPlanId;
        if (!planId) return true;
        if (!active) return toast('当前没有活动会话可绑定', 'warn', 2400), true;
        active.planCanvasId = planId;
        state.ui.inspectorPlanId = planId;
        try {
          helpers.saveNow?.();
        } catch {
          /* ignore */
        }
        scheduleRender({ immediate: true });
        toast('计划已绑定当前会话；待处理批注会在回合结束时推回主智能体', 'success', 3200);
        return true;
      }
      case 'kn-plan-unbind': {
        if (!active?.planCanvasId) return true;
        delete active.planCanvasId;
        try {
          helpers.saveNow?.();
        } catch {
          /* ignore */
        }
        scheduleRender({ immediate: true });
        toast('已解除当前会话与计划的绑定', 'info', 2000);
        return true;
      }
      case 'kn-plan-archive': {
        if (!id) return true;
        const current = c.planDetail && c.planDetail.id === id ? c.planDetail : (c.plans || []).find((p) => p.id === id);
        const res = await knowledgeApi('/api/plans/archive', { id, restore: !!current?.archived });
        if (!res?.ok) return failResult(res), true;
        await refresh(true);
        return true;
      }
      case 'kn-plan-edit-save': {
        if (!id) return true;
        const plan = c.planDetail && c.planDetail.id === id ? c.planDetail : (c.plans || []).find((p) => p.id === id);
        const title = String(d.planEdit.title || '').trim();
        const content = String(d.planEdit.content || '').trim();
        if (!content) return toast('计划正文不能为空', 'warn', 2200), true;
        const res = await knowledgeApi('/api/plans/update', { id, title, content, expectedVersion: plan?.version || 1, note: 'settings-edit' });
        if (!res?.ok) {
          if (res?.code === 'VERSION_CONFLICT') toast(res.error || '计划版本冲突，请刷新后重试', 'warn', 4200);
          else failResult(res);
          return true;
        }
        d.planEdit.planId = '';
        await reloadKnowledge(true);
        await ensurePlanDetail(id);
        scheduleRender({ immediate: true });
        toast(res.changed ? `计划已更新到 v${res.plan?.version || ''}` : '计划未变化', 'success', 2400);
        return true;
      }
      case 'kn-plan-annotate': {
        const planId = id || c.selectedPlanId || state.ui.inspectorPlanId;
        if (!planId) return true;
        const comment = String(d.annot.comment || '').trim();
        if (!comment) return toast('请填写批注内容', 'warn', 2200), true;
        const res = await knowledgeApi('/api/plans/annotate', {
          id: planId,
          selector: String(d.annot.selector || '').trim() || 'plan',
          snippet: String(d.annot.snippet || '').trim(),
          comment,
        });
        if (!res?.ok) return failResult(res), true;
        d.annot.comment = '';
        d.annot.snippet = '';
        await refresh(true);
        if (planId) await ensurePlanDetail(planId);
        scheduleRender({ immediate: true });
        toast('已添加批注；未解决前会在回合结束时推回主智能体', 'success', 3000);
        return true;
      }
      case 'kn-plan-resolve': {
        const planId = id || c.selectedPlanId || state.ui.inspectorPlanId;
        const annotationId = data.annotationId || '';
        if (!planId || !annotationId) return true;
        const res = await knowledgeApi('/api/plans/resolve', { id: planId, annotationId });
        if (!res?.ok) return failResult(res), true;
        await refresh(true);
        await ensurePlanDetail(planId);
        scheduleRender({ immediate: true });
        toast('批注已标记为已解决', 'success', 2000);
        return true;
      }
      case 'kn-plan-verdict': {
        const planId = id || c.selectedPlanId || state.ui.inspectorPlanId;
        const decision = data.decision || 'approve';
        if (!planId) return true;
        const plan = c.planDetail && c.planDetail.id === planId ? c.planDetail : (c.plans || []).find((p) => p.id === planId);
        const res = await knowledgeApi('/api/plans/verdict', { id: planId, decision, note: d.verdict.note || '', version: plan?.version || 1 });
        if (!res?.ok) return failResult(res), true;
        d.verdict.note = '';
        await refresh(true);
        await ensurePlanDetail(planId);
        scheduleRender({ immediate: true });
        toast(decision === 'approve' ? '已批准当前版本计划' : '已要求修改；待处理反馈会推回主智能体', 'success', 2800);
        return true;
      }
      case 'kn-open-plan-canvas': {
        state.ui.inspectorOpen = true;
        state.ui.inspectorTab = 'plan';
        if (active?.planCanvasId) state.ui.inspectorPlanId = active.planCanvasId;
        await reloadKnowledge(false);
        if (state.ui.inspectorPlanId) await ensurePlanDetail(state.ui.inspectorPlanId);
        if (state.ui.modal?.type === 'settings') {
          if (typeof helpers.closeModal === 'function') helpers.closeModal();
          else state.ui.modal = null;
        }
        scheduleRender({ immediate: true });
        return true;
      }
      case 'kn-open-knowledge': {
        if (typeof helpers.openSettings === 'function') helpers.openSettings('knowledge');
        else {
          state.ui.settingsTab = 'knowledge';
          state.ui.modal = { type: 'settings' };
        }
        await refresh(false);
        return true;
      }
      case 'kn-cron-create': {
        const prompt = String(d.cron.prompt || '').trim();
        if (!prompt) return toast('请填写任务提示词', 'warn', 2200), true;
        const split = (s) => String(s || '').split(/[,，\n]/).map((x) => x.trim()).filter(Boolean);
        const res = await knowledgeApi('/api/cron/create', {
          name: String(d.cron.name || '').trim() || '定时任务',
          schedule: String(d.cron.schedule || '').trim(),
          prompt,
          workspaceId: active?.workspaceId || '',
          sessionId: active?.id || '',
          requiresSkills: split(d.cron.requiresSkills),
          requiresCommands: split(d.cron.requiresCommands),
          modelConfigured: providerReady(),
          enabled: true,
        });
        if (!res?.ok) return failResult(res), true;
        d.cron.name = '';
        d.cron.prompt = '';
        await refresh(true);
        if (res.blocked) toast('定时任务已保存，但预检未通过（blocked_config），不会调用模型；请按阻塞项补配置', 'warn', 4800);
        else toast('已创建定时任务', 'success', 2400);
        return true;
      }
      case 'kn-cron-run': {
        if (!id) return true;
        const res = await knowledgeApi('/api/cron/run-now', { id, modelConfigured: providerReady() });
        if (!res?.ok) {
          const blockers = (res?.job?.preflight?.blockers || []).map((b) => b.message || b.code).join('；');
          toast(blockers ? `预检未通过：${blockers}` : res?.error || '无法立即运行', 'warn', 4200);
          await refresh(true);
          return true;
        }
        await refresh(true);
        toast('已排入立即执行队列；应用运行时会由前端触发主智能体执行', 'info', 3200);
        return true;
      }
      case 'kn-cron-toggle': {
        if (!id) return true;
        const res = await knowledgeApi('/api/cron/update', { id, enabled: data.enabled === 'true' });
        if (!res?.ok) return failResult(res), true;
        await refresh(true);
        return true;
      }
      case 'kn-cron-delete': {
        if (!id) return true;
        const res = await knowledgeApi('/api/cron/delete', { id });
        if (!res?.ok) return failResult(res), true;
        await refresh(true);
        toast('已删除定时任务', 'info', 1800);
        return true;
      }
      case 'kn-cron-refresh':
        await refresh(true);
        return true;
      case 'kn-cap-refresh': {
        try {
          const caps = await knowledgeApi('/api/capabilities/status', {});
          if (caps) c.caps = caps;
          scheduleRender({ immediate: true });
          toast('已重新探测本地能力包', 'success', 1800);
        } catch (err) {
          failToast(err);
        }
        return true;
      }
      case 'kn-skill-check': {
        try {
          const res = await knowledgeApi('/api/memory/skills/check', {});
          if (res?.ok) c.skillCheck = res;
          scheduleRender({ immediate: true });
          toast(`体检完成：${Number((res?.warnings || []).length)} 条警告`, 'success', 2200);
        } catch (err) {
          failToast(err);
        }
        return true;
      }
      case 'kn-skill-archive': {
        const name = data.name || '';
        if (!name) return true;
        const res = await knowledgeApi('/api/memory/skills/archive', { name });
        if (!res?.ok) return failResult(res), true;
        state.skills = (state.skills || []).filter((s) => !(s.name === name && String(s.path || '').startsWith('installed/')));
        try {
          const list = await knowledgeApi('/api/skills/list', {}, 'GET');
          if (list) {
            const catalog = {};
            for (const s of [...(list.bundled || []), ...(list.installed || [])]) catalog[String(s.id || s.path || s.name)] = s;
            mergeSkillCatalog(Object.values(catalog));
            if (list.packs) state.skillPacks = list.packs;
          }
        } catch {
          /* refresh catalog best-effort */
        }
        await refresh(true);
        toast(`技能 ${name} 已归档（可恢复，不会硬删除）`, 'success', 3000);
        return true;
      }
      case 'kn-skill-restore': {
        const archivePath = data.archivePath || '';
        const name = data.name || '';
        if (!archivePath && !name) return true;
        const res = await knowledgeApi('/api/memory/skills/restore', { archivePath, name });
        if (!res?.ok) return failResult(res), true;
        try {
          const list = await knowledgeApi('/api/skills/list', {}, 'GET');
          if (list) {
            for (const s of [...(list.bundled || []), ...(list.installed || [])]) mergeSkillCatalog([s]);
            if (list.packs) state.skillPacks = list.packs;
          }
        } catch {
          /* ignore */
        }
        await refresh(true);
        toast(`已恢复技能 ${name || ''}`, 'success', 2400);
        return true;
      }
      case 'kn-eval-refresh': {
        try {
          const res = await knowledgeApi('/api/eval/list', {});
          if (res?.ok) c.evalList = res;
          scheduleRender({ immediate: true });
        } catch (err) {
          failToast(err);
        }
        return true;
      }
      default:
        return false;
    }
  } catch (err) {
    failToast(err);
    scheduleRender({ immediate: true });
    return true;
  }
}

/* ------------------------------ Cron front-end loop --------------------------- */

let cronTimer = null;
let cronBusy = false;

export async function claimAndRunCronJobs({ runTurn, createSession, showToast, scheduleRender }) {
  if (!localAvailable() || cronBusy) return;
  cronBusy = true;
  try {
    const c = await ensureKnowledgeLoaded({ force: false });
    const res = await knowledgeApi('/api/cron/claim', { modelConfigured: providerReady() });
    if (!res?.ok) return;
    for (const notice of res.blockedNotices || []) {
      const blockers = (notice.blockers || []).map((b) => b.message || b.code).join('；');
      showToast?.(`定时任务「${notice.name || notice.id}」预检未通过，已暂停且不再重复提醒：${blockers || '缺配置'}`, 'warn', 5200);
    }
    const jobs = Array.isArray(res.jobs) ? res.jobs : [];
    const listAfterClaim = await knowledgeApi('/api/cron/list', { modelConfigured: providerReady() }).catch(() => null);
    if (listAfterClaim?.ok) c.cron = Array.isArray(listAfterClaim.jobs) ? listAfterClaim.jobs : [];
    scheduleRender?.();
    for (const job of jobs) {
      let session = null;
      if (job.sessionId) session = (state.sessions || []).find((s) => s.id === job.sessionId) || null;
      if (!session) session = (state.sessions || []).find((s) => s.cronJobId === job.id) || null;
      if (!session) {
        const wsId = job.workspaceId && (state.workspaces || []).some((w) => w.id === job.workspaceId) ? job.workspaceId : state.activeWorkspaceId;
        session = createSession?.({
          workspaceId: wsId,
          title: `定时 · ${String(job.name || '任务').slice(0, 18)}`,
          mode: 'office',
          activate: false,
        });
        if (session) {
          session.cronJobId = job.id;
          session.titleEdited = true;
        }
      }
      if (!session) {
        await knowledgeApi('/api/cron/result', { id: job.id, status: 'error', summary: '无法创建定时任务会话' }).catch(() => null);
        continue;
      }
      if (state.generating?.sessionId === session.id) {
        await knowledgeApi('/api/cron/result', { id: job.id, status: 'error', summary: '目标会话正在生成中，本次跳过' }).catch(() => null);
        continue;
      }
      try {
        const prompt = `【定时任务：${job.name || '未命名'}】\n${job.prompt || ''}\n\n请直接执行以上任务并给出结果摘要。`;
        const result = await runTurn(session, prompt, { cronRun: true });
        const summary = String(
          [...(session.messages || [])].reverse().find((m) => m.type === 'assistant' && m.content)?.content || result?.error || '已完成',
        ).replace(/\s+/g, ' ').slice(0, 260);
        await knowledgeApi('/api/cron/result', {
          id: job.id,
          status: result?.status === 'done' ? 'done' : 'error',
          summary: result?.status === 'done' ? summary : result?.error || '执行失败',
        }).catch(() => null);
        showToast?.(`定时任务「${job.name || job.id}」${result?.status === 'done' ? '已完成' : '执行失败'}`, result?.status === 'done' ? 'success' : 'warn', 3200);
      } catch (err) {
        await knowledgeApi('/api/cron/result', { id: job.id, status: 'error', summary: String(err?.message || err).slice(0, 260) }).catch(() => null);
        showToast?.(`定时任务「${job.name || job.id}」执行失败：${String(err?.message || err).slice(0, 80)}`, 'error', 4200);
      }
      scheduleRender?.();
    }
    if (jobs.length) {
      const listAfterRun = await knowledgeApi('/api/cron/list', { modelConfigured: providerReady() }).catch(() => null);
      if (listAfterRun?.ok) {
        c.cron = Array.isArray(listAfterRun.jobs) ? listAfterRun.jobs : [];
        scheduleRender?.();
      }
    }
  } catch {
    /* cron is best-effort while the app is open */
  } finally {
    cronBusy = false;
  }
}

export function initKnowledgeAutomation(callbacks = {}) {
  if (cronTimer || !isDesktopShell()) return;
  const tick = () => {
    try {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (state.generating?.sessionId) return; // do not stack another model turn while busy
      void claimAndRunCronJobs(callbacks);
    } catch {
      /* ignore */
    }
  };
  cronTimer = setInterval(tick, 60_000);
  if (typeof cronTimer?.unref === 'function') cronTimer.unref();
  setTimeout(() => {
    try {
      syncSessionsToMemory();
      tick();
    } catch {
      /* ignore */
    }
  }, 1800);
}

export function stopKnowledgeAutomation() {
  if (cronTimer) clearInterval(cronTimer);
  cronTimer = null;
}
