// 运行中心：任务列表 / 日志 / 取消 / 审批与自动审查状态 / 产物 / 审计导出 / SSE 实时同步。
// 本模块不依赖 ui.js，避免与 renderApp 形成循环依赖。
import { state } from './state.js';
import { runtime, isLocal } from './bridge.js';
import { permissionCapabilities } from './permissions.js';
import { icon } from './icons.js';
import { escapeHtml as esc, escapeAttr as attr } from './markdown.js';

export const RC_TERMINAL = ['succeeded', 'failed', 'cancelled'];
const RC_STATE_META = {
  queued: { label: '排队中', cls: 'queued' },
  running: { label: '运行中', cls: 'running' },
  waiting_approval: { label: '等待审批', cls: 'waiting' },
  succeeded: { label: '成功', cls: 'succeeded' },
  failed: { label: '失败', cls: 'failed' },
  cancelled: { label: '已取消', cls: 'cancelled' },
};
const RC_SOURCE_LABEL = { native: '原生', github: 'GitHub', plugin: '插件', subagent: '子智能体', builtin: '内置', mcp: 'MCP' };
const RC_FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'active', label: '进行中' },
  { id: 'waiting', label: '等待审批' },
  { id: 'succeeded', label: '成功' },
  { id: 'failed', label: '失败' },
  { id: 'cancelled', label: '已取消' },
];

let updateHook = null;
let notifyHook = null;
let eventSource = null;
let pollTimer = null;
let currentSince = 0;
let bootPromise = null;
const trackedControllers = new Map();
const restoringCheckpoints = new Set();

export function setRunCenterUpdateHook(fn) {
  updateHook = typeof fn === 'function' ? fn : null;
}
export function setRunCenterNotify(fn) {
  notifyHook = typeof fn === 'function' ? fn : null;
}
function rcNotify(message, type = 'info', ms = 2800) {
  try {
    if (notifyHook) notifyHook(message, type, ms);
  } catch {
    /* ignore */
  }
}
function rcUpdate() {
  try {
    if (updateHook) updateHook();
  } catch {
    /* ignore */
  }
}

function rcState() {
  if (!state.ui) state.ui = {};
  if (!state.ui.runCenter || typeof state.ui.runCenter !== 'object') {
    state.ui.runCenter = {
      jobs: [],
      loading: false,
      loaded: false,
      error: '',
      selectedJobId: '',
      detail: null,
      detailLoading: false,
      filter: 'all',
      metrics: null,
      auditEntries: [],
      auditTotal: 0,
      auditOpen: false,
      auditLoading: false,
      sseConnected: false,
      artifactView: null,
    };
  }
  const rc = state.ui.runCenter;
  if (!Array.isArray(rc.jobs)) rc.jobs = [];
  if (!Array.isArray(rc.auditEntries)) rc.auditEntries = [];
  if (!rc.filter) rc.filter = 'all';
  return rc;
}

export function rcIsTerminal(st) {
  return RC_TERMINAL.includes(String(st || ''));
}

function rcClock(ms) {
  const n = Number(ms) || 0;
  if (!n) return '—';
  try {
    const d = new Date(n);
    const p = (x) => String(x).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  } catch {
    return '—';
  }
}

function rcDuration(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 1000) return `${n} ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)} 秒`;
  return `${Math.floor(n / 60000)} 分 ${Math.round((n % 60000) / 1000)} 秒`;
}

function rcJobElapsed(job) {
  if (!job) return 0;
  const d = Number(job.durationMs);
  if (d > 0) return d;
  const started = Number(job.startedAt) || Number(job.createdAt) || 0;
  if (started && !rcIsTerminal(job.state)) return Math.max(0, Date.now() - started);
  return 0;
}

async function rcRequest(path, { method = 'GET', body, signal } = {}) {
  if (!isLocal()) throw new Error('运行中心仅在 boundlss 本地桌面版可用。');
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
  if (!res.ok && res.status !== 202) {
    throw new Error(data?.error || `本地服务返回错误（HTTP ${res.status}）`);
  }
  if (!data || typeof data !== 'object') throw new Error('本地服务返回空响应');
  return data;
}

function upsertJob(light) {
  if (!light || typeof light !== 'object' || !light.id) return;
  const rc = rcState();
  const idx = rc.jobs.findIndex((j) => j && j.id === light.id);
  if (idx >= 0) {
    const prev = rc.jobs[idx];
    const merged = { ...prev, ...light };
    if (!('result' in light) && 'result' in prev) merged.result = prev.result;
    rc.jobs[idx] = merged;
  } else {
    rc.jobs.unshift(light);
    if (rc.jobs.length > 200) rc.jobs.length = 200;
  }
}

function recomputeMetrics() {
  const rc = rcState();
  const jobs = rc.jobs;
  const count = (fn) => jobs.filter(fn).length;
  rc.metrics = {
    activeCount: count((j) => !rcIsTerminal(j.state)),
    runningCount: count((j) => j.state === 'running'),
    queuedCount: count((j) => j.state === 'queued'),
    waitingApprovalCount: count((j) => j.state === 'waiting_approval'),
    succeededCount: count((j) => j.state === 'succeeded'),
    failedCount: count((j) => j.state === 'failed'),
    cancelledCount: count((j) => j.state === 'cancelled'),
    totalCount: jobs.length,
  };
  return rc.metrics;
}

export async function loadJobs({ silent = false } = {}) {
  const rc = rcState();
  if (!silent) {
    rc.loading = true;
    rc.error = '';
    rcUpdate();
  }
  try {
    const data = await rcRequest('/api/jobs/list?limit=100');
    if (data.ok === false) throw new Error(data.error || '读取任务列表失败');
    const jobs = Array.isArray(data.jobs) ? data.jobs : [];
    const selectedId = rc.selectedJobId;
    const prevDetail = rc.detail;
    rc.jobs = jobs;
    if (selectedId) {
      const sel = jobs.find((j) => j.id === selectedId);
      if (sel && prevDetail && prevDetail.id === selectedId) rc.detail = { ...sel, ...prevDetail };
    }
    rc.loaded = true;
    rc.error = '';
    const latest = Number(data.latestSeq) || 0;
    if (latest > currentSince) currentSince = latest;
    if (data.metrics && typeof data.metrics === 'object') rc.metrics = data.metrics;
    else recomputeMetrics();
    return jobs;
  } catch (err) {
    rc.error = err?.message || String(err);
    if (!silent) rcNotify(rc.error, 'error', 3600);
    return rc.jobs;
  } finally {
    rc.loading = false;
    rcUpdate();
  }
}

export async function refreshRunCenter({ silent = false } = {}) {
  const rc = rcState();
  const jobs = await loadJobs({ silent });
  if (rc.selectedJobId) await loadJobDetail(rc.selectedJobId, { silent: true });
  if (rc.auditOpen) await loadAudit();
  void jobs;
  return jobs;
}

export async function loadJobDetail(jobId, { silent = true } = {}) {
  const rc = rcState();
  if (!jobId) return null;
  if (!silent) rc.detailLoading = true;
  try {
    const data = await rcRequest(`/api/jobs/get?id=${encodeURIComponent(jobId)}`);
    if (data.ok && data.job) {
      rc.detail = data.job;
      upsertJob(data.job);
      return data.job;
    }
    if (data.ok === false && /不存在/.test(String(data.error || ''))) {
      rc.detail = null;
    }
    return null;
  } catch {
    return null;
  } finally {
    rc.detailLoading = false;
    rcUpdate();
  }
}

export async function openRunCenterJob(jobId) {
  const rc = rcState();
  rc.selectedJobId = jobId;
  rc.detail = rc.jobs.find((j) => j.id === jobId) || null;
  rcUpdate();
  await loadJobDetail(jobId, { silent: false });
  rcUpdate();
}

export async function cancelJob(jobId) {
  const id = String(jobId || '').trim();
  if (!id) return;
  try {
    const data = await rcRequest('/api/jobs/cancel', { method: 'POST', body: { jobId: id } });
    const tracked = trackedControllers.get(id);
    if (tracked) {
      try {
        tracked.controller.abort();
      } catch {
        /* ignore */
      }
    }
    if (data.job) upsertJob(data.job);
    if (data.ok) {
      rcNotify('已发送取消请求', 'success', 2200);
      await refreshRunCenter({ silent: true });
    } else {
      rcNotify(data.error || '取消失败', 'warn', 3000);
      await refreshRunCenter({ silent: true });
    }
  } catch (err) {
    rcNotify(err?.message || '取消任务失败', 'error', 3600);
  }
  rcUpdate();
}

export async function approveJob(jobId, approved) {
  const id = String(jobId || '').trim();
  if (!id) return;
  try {
    const data = await rcRequest('/api/jobs/approve', { method: 'POST', body: { jobId: id, approved: !!approved } });
    if (data.ok) {
      rcNotify(approved ? '已批准，开始执行' : '已拒绝该工具调用', approved ? 'success' : 'warn', 2400);
    } else {
      rcNotify(data.error || '审批操作失败', 'error', 3200);
    }
  } catch (err) {
    rcNotify(err?.message || '审批操作失败', 'error', 3600);
  }
  await refreshRunCenter({ silent: true });
  rcUpdate();
}

export async function clearFinishedJobs() {
  try {
    const data = await rcRequest('/api/jobs/clear', { method: 'POST', body: {} });
    if (data.ok) {
      const rc = rcState();
      const removed = Number(data.removed) || 0;
      if (rc.selectedJobId && !(data.jobs || []).some((j) => j.id === rc.selectedJobId)) {
        rc.selectedJobId = '';
        rc.detail = null;
      }
      rcNotify(removed > 0 ? `已清理 ${removed} 个已结束任务` : '没有可清理的已结束任务', 'info', 2400);
    }
  } catch (err) {
    rcNotify(err?.message || '清理失败', 'error', 3200);
  }
  await refreshRunCenter({ silent: true });
}

export async function openArtifact(jobId, path) {
  try {
    const data = await rcRequest('/api/tools/artifact/open', { method: 'POST', body: { jobId, path } });
    if (data.ok) rcNotify('已在资源管理器中定位产物', 'success', 2200);
    else rcNotify(data.error || '无法打开产物', 'error', 3200);
  } catch (err) {
    rcNotify(err?.message || '无法打开产物', 'error', 3200);
  }
}

export async function restoreCheckpoint(jobId) {
  const id = String(jobId || '').trim();
  if (!id) throw new Error('缺少任务编号');
  if (restoringCheckpoints.has(id)) return null;
  restoringCheckpoints.add(id);
  rcUpdate();
  try {
    const data = await rcRequest('/api/checkpoints/restore', { method: 'POST', body: { jobId: id } });
    if (!data || data.ok === false) throw new Error(data?.error || '回滚失败');
    rcNotify(`已回滚到修改前的状态：${data.summary || id}`, 'success', 3600);
    await loadJobs({ silent: true });
    await loadJobDetail(id, { silent: true });
    return data;
  } finally {
    restoringCheckpoints.delete(id);
    rcUpdate();
  }
}

export function openTextArtifact(jobId, index) {
  const rc = rcState();
  const job = (rc.detail && rc.detail.id === jobId ? rc.detail : rc.jobs.find((j) => j.id === jobId)) || null;
  const art = Array.isArray(job?.artifacts) ? job.artifacts[Number(index)] : null;
  if (!art) return;
  rc.artifactView = { jobId, label: art.label || '命令输出', text: String(art.text || '') };
  rcUpdate();
}

export async function loadAudit() {
  const rc = rcState();
  rc.auditLoading = true;
  rcUpdate();
  try {
    const data = await rcRequest('/api/audit/tail?limit=100');
    if (data.ok) {
      rc.auditEntries = Array.isArray(data.entries) ? data.entries : [];
      rc.auditTotal = Number(data.total) || rc.auditEntries.length;
    }
  } catch (err) {
    rcNotify(err?.message || '读取审计日志失败', 'error', 3200);
  } finally {
    rc.auditLoading = false;
    rcUpdate();
  }
}

export async function exportAuditJsonl() {
  try {
    if (!isLocal()) throw new Error('仅本地桌面版支持导出审计日志');
    let res;
    try {
      res = await fetch('/api/audit/export', { headers: { 'X-Boundlss-Local': '1' } });
    } catch (err) {
      throw new Error(`本地服务连接失败：${err?.message || '无法访问本机接口'}`);
    }
    if (!res.ok) throw new Error(`导出失败（HTTP ${res.status}）`);
    const text = await res.text();
    const dl = runtime.platform && typeof runtime.platform.downloadText === 'function' ? runtime.platform.downloadText : null;
    if (!dl) throw new Error('当前环境不支持文件下载');
    const out = await dl('boundlss-tool-audit.jsonl', 'application/x-ndjson;charset=utf-8', text);
    if (out && out.isError) throw new Error(out.error || '下载失败');
    const lines = text ? text.split('\n').filter((l) => l.trim()).length : 0;
    rcNotify(`已导出审计日志（${lines} 条 JSONL）`, 'success', 3000);
    return true;
  } catch (err) {
    rcNotify(err?.message || '导出审计日志失败', 'error', 3600);
    return false;
  }
}

/* --------------------------- Tracked external tools -------------------------- */

export async function trackToolBegin(info = {}) {
  try {
    const data = await rcRequest('/api/tools/track', {
      method: 'POST',
      body: {
        phase: 'begin',
        tool: info.tool,
        source: info.source || 'plugin',
        mode: info.mode || '',
        sessionId: info.sessionId || '',
        args: info.args && typeof info.args === 'object' ? info.args : {},
        title: info.title || '',
        descriptor: info.descriptor,
        reviewed: info.reviewed === true,
      },
    });
    if (data.ok && data.jobId) {
      upsertJob({ id: data.jobId, tool: info.tool, source: info.source || 'plugin', state: data.state || 'running', title: info.title || info.tool, createdAt: data.startedAt || Date.now(), startedAt: data.startedAt || Date.now() });
      rcUpdate();
      return data.jobId;
    }
  } catch {
    /* tracking is best-effort */
  }
  return '';
}

/**
 * 记录一次自动审查拒绝/失败（工具未执行）。写入 JobCenter 与审计日志，
 * 使运行中心能看到被自动审查拦截的调用，而不是静默丢弃。
 */
export async function trackAutoReviewBlocked(info = {}) {
  try {
    const review = info.review && typeof info.review === 'object' ? info.review : {};
    const data = await rcRequest('/api/tools/track', {
      method: 'POST',
      body: {
        phase: 'review',
        tool: info.tool,
        source: info.source || 'native',
        mode: info.mode || 'autoReview',
        sessionId: info.sessionId || '',
        args: info.args && typeof info.args === 'object' ? info.args : {},
        title: info.title || '',
        decision: review.failed ? 'failed' : 'denied',
        risk: review.risk || '',
        reason: review.reason || '',
        error: review.error || '',
      },
    });
    if (data && data.jobId) {
      void refreshRunCenter({ silent: true });
      return data.jobId;
    }
  } catch {
    /* tracking is best-effort */
  }
  return '';
}

export async function trackToolFinish(jobId, info = {}) {
  if (!jobId) return;
  try {
    await rcRequest('/api/tools/track', {
      method: 'POST',
      body: { phase: 'finish', jobId, ...info },
    });
  } catch {
    /* ignore */
  }
  void refreshRunCenter({ silent: true });
}

export async function trackToolLog(jobId, message, level = 'info') {
  if (!jobId) return;
  try {
    await rcRequest('/api/tools/track', { method: 'POST', body: { phase: 'log', jobId, message: String(message || ''), level } });
  } catch {
    /* ignore */
  }
}

export async function trackToolProgress(jobId, progress, note = '') {
  if (!jobId) return;
  try {
    await rcRequest('/api/tools/track', { method: 'POST', body: { phase: 'progress', jobId, progress, note } });
  } catch {
    /* ignore */
  }
}

export async function trackToolArtifact(jobId, artifact) {
  if (!jobId) return;
  try {
    await rcRequest('/api/tools/track', { method: 'POST', body: { phase: 'artifact', jobId, artifact } });
  } catch {
    /* ignore */
  }
}

function cleanupTracked(jobId) {
  const tracked = trackedControllers.get(jobId);
  if (!tracked) return;
  try {
    if (tracked.outerSignal && tracked.onAbort) tracked.outerSignal.removeEventListener('abort', tracked.onAbort);
  } catch {
    /* ignore */
  }
  trackedControllers.delete(jobId);
}

/**
 * 包装外部工具（GitHub / 插件 / 子智能体 / 内置）执行：自动登记到 JobCenter，
 * 取消时通过 SSE/运行中心触发 AbortController，使执行器尽快中止。
 */
export async function runTrackedTool(meta, runFn) {
  if (typeof runFn !== 'function') return undefined;
  if (meta && permissionCapabilities(meta.mode).autoReview && meta.reviewed !== true) {
    const msg = '自动审查尚未通过，该工具未执行。';
    return { ok: false, error: msg, code: 'AUTO_REVIEW_REQUIRED', modelText: `[AUTO_REVIEW_REQUIRED] ${msg}`, ui: { kind: 'error', message: msg } };
  }
  if (!isLocal() || !meta) return runFn(meta?.signal);
  const jobId = await trackToolBegin(meta);
  if (!jobId) return runFn(meta.signal);
  const controller = new AbortController();
  const outer = meta.signal;
  const onAbort = () => {
    try {
      controller.abort();
    } catch {
      /* ignore */
    }
  };
  if (outer) {
    if (outer.aborted) controller.abort();
    else outer.addEventListener('abort', onAbort, { once: true });
  }
  trackedControllers.set(jobId, { controller, outerSignal: outer, onAbort });
  try {
    const out = await runFn(controller.signal);
    const ok = !!(out && out.ok !== false);
    const modelText = out?.modelText ? String(out.modelText).slice(0, 2000) : '';
    const errText = ok ? '' : String(out?.error || out?.ui?.message || '执行失败');
    if (ok && modelText) await trackToolLog(jobId, modelText.replace(/\s+/g, ' ').slice(0, 600), 'info');
    cleanupTracked(jobId);
    void trackToolFinish(jobId, {
      ok,
      state: ok ? 'succeeded' : 'failed',
      code: ok ? '' : out?.code || 'TOOL_ERROR',
      error: errText,
      summary: modelText ? modelText.replace(/\s+/g, ' ').slice(0, 240) : errText.slice(0, 240),
      result: out?.ui ? { ok, ui: out.ui } : { ok },
    });
    return out;
  } catch (err) {
    cleanupTracked(jobId);
    const aborted = controller.signal.aborted || err?.name === 'AbortError' || err?.code === 'aborted';
    void trackToolFinish(
      jobId,
      aborted
        ? { state: 'cancelled', code: 'CANCELLED', error: '用户取消了任务' }
        : { ok: false, state: 'failed', code: 'TOOL_ERROR', error: err?.message || String(err) },
    );
    if (aborted) {
      const e = new Error('已手动停止');
      e.name = 'AbortError';
      e.code = 'aborted';
      throw e;
    }
    throw err;
  }
}

/* ------------------------------- Event stream ------------------------------- */

function applyEvent(ev) {
  if (!ev || typeof ev !== 'object') return;
  const seq = Number(ev.seq) || 0;
  if (seq > currentSince) currentSince = seq;
  const rc = rcState();
  const type = String(ev.type || '');
  if (ev.job) upsertJob(ev.job);
  if (type === 'job.finished' && ev.job?.id) {
    const tracked = trackedControllers.get(ev.job.id);
    if (tracked && ev.job.state === 'cancelled') {
      try {
        tracked.controller.abort();
      } catch {
        /* ignore */
      }
    }
    if (rc.selectedJobId === ev.job.id) void loadJobDetail(ev.job.id, { silent: true });
  }
  if (type === 'jobs.cleared') {
    void refreshRunCenter({ silent: true });
    return;
  }
  if (type.startsWith('job.') || type === 'tools.updated') {
    recomputeMetrics();
    rcUpdate();
  }
}

function startPolling() {
  if (pollTimer || typeof setInterval !== 'function') return;
  pollTimer = setInterval(() => {
    if (state.ui.runCenter?.sseConnected) return;
    void fetchEventsOnce();
  }, 2500);
}

async function fetchEventsOnce() {
  if (!isLocal()) return;
  try {
    const data = await rcRequest(`/api/events/poll?since=${currentSince}`);
    if (data.ok && Array.isArray(data.events) && data.events.length) {
      data.events.forEach(applyEvent);
      if (state.ui.runCenter?.selectedJobId) void loadJobDetail(state.ui.runCenter.selectedJobId, { silent: true });
    }
    if (data.latestSeq) currentSince = Math.max(currentSince, Number(data.latestSeq) || 0);
  } catch {
    /* ignore polling failures */
  }
}

export function connectRunCenterEvents() {
  if (eventSource || !isLocal() || typeof EventSource !== 'function') return;
  try {
    eventSource = new EventSource(`/api/events?since=${currentSince || 0}`);
    eventSource.onopen = () => {
      const rc = rcState();
      rc.sseConnected = true;
      rcUpdate();
    };
    eventSource.onerror = () => {
      const rc = rcState();
      rc.sseConnected = false;
      rcUpdate();
    };
    eventSource.onmessage = (ev) => {
      try {
        applyEvent(JSON.parse(ev.data));
      } catch {
        /* ignore malformed event */
      }
    };
    startPolling();
  } catch {
    eventSource = null;
  }
}

export function initRunCenterOnBoot() {
  if (bootPromise) return bootPromise;
  if (!isLocal()) return Promise.resolve();
  const rc = rcState();
  rc.loading = true;
  bootPromise = (async () => {
    await loadJobs({ silent: true });
    connectRunCenterEvents();
  })()
    .catch(() => {})
    .finally(() => {
      rc.loading = false;
    });
  return bootPromise;
}

/* ---------------------------------- Render ---------------------------------- */

const RC_APPROVAL_LABEL = {
  pending: '待审批',
  approved: '已批准',
  denied: '已拒绝',
  auto: '无需审核',
  reviewed: '已复核',
  review_failed: '审核失败',
  review_required: '未复核',
};

function approvalLabel(stateName) {
  const s = String(stateName || '');
  return RC_APPROVAL_LABEL[s] || s || '未知';
}

/** 审批/审核状态 chip：人工审批（required）、自动审查（autoReview）与无需审核（fullAccess 等）语义区分。 */
function approvalChip(job) {
  const ap = job && job.approval;
  if (!ap || !ap.state) return '';
  const state = String(ap.state);
  const mode = String(job.mode || '');
  const autoReviewLike = mode === 'autoReview' || ['reviewed', 'review_failed', 'review_required'].includes(state);
  let text = '';
  if (ap.mode === 'required') text = `人工审批：${approvalLabel(state)}`;
  else if (autoReviewLike) text = `自动审查：${approvalLabel(state)}`;
  else if (mode === 'fullAccess') text = state === 'auto' ? '完全权限：无需审核' : approvalLabel(state);
  else text = approvalLabel(state);
  const note = ap.note ? ` title="${attr(ap.note)}"` : '';
  return `<span class="rc-meta-chip rc-approval-chip rc-approval-${attr(state)}"${note}>${icon('shield', 12)} ${esc(text)}</span>`;
}

function auditApprovalLabel(entry) {
  const e = entry && typeof entry === 'object' ? entry : {};
  const ap = String(e.approval || '');
  if (!ap) return '';
  if (e.reviewed === true) return '已复核';
  if (ap === 'auto' && String(e.mode || '') === 'fullAccess') return '无需审核（完全权限）';
  return approvalLabel(ap);
}

function badge(stateName) {
  const m = RC_STATE_META[stateName] || { label: stateName || '未知', cls: 'queued' };
  return `<span class="rc-badge rc-${m.cls}">${esc(m.label)}</span>`;
}

function renderArtifacts(job, detailed = false) {
  const arts = Array.isArray(job?.artifacts) ? job.artifacts : [];
  if (!arts.length) return '';
  return `<div class="rc-artifacts">${arts
    .map((a, i) => {
      const kind = String(a.kind || 'file');
      const label = a.label || a.path || `产物 ${i + 1}`;
      if (kind === 'text') {
        return `<button type="button" class="rc-artifact-chip" data-action="rc-open-text" data-job-id="${attr(job.id || '')}" data-index="${i}" title="查看文本产物">${icon('file', 13)} ${esc(label)}</button>`;
      }
      if (kind === 'deleted' || a.action === 'deleted') {
        return `<span class="rc-artifact-chip is-deleted" title="产物已删除">${icon('trash', 13)} ${esc(label)}（已删除）</span>`;
      }
      if (a.path) {
        return `<button type="button" class="rc-artifact-chip" data-action="rc-open-artifact" data-job-id="${attr(job.id || '')}" data-path="${attr(a.path)}" title="在资源管理器中打开：${attr(a.path)}">${icon('folder', 13)} ${esc(label)}</button>`;
      }
      if (a.url) {
        return `<a class="rc-artifact-chip" href="${attr(a.url)}" target="_blank" rel="noopener noreferrer">${icon('external', 13)} ${esc(label)}</a>`;
      }
      return `<span class="rc-artifact-chip">${icon('file', 13)} ${esc(label)}</span>`;
    })
    .join('')}${detailed ? '' : ''}</div>`;
}

function renderJobCard(job) {
  if (!job || !job.id) return '';
  const rc = rcState();
  const active = !rcIsTerminal(job.state);
  const waiting = job.state === 'waiting_approval';
  const selected = rc.selectedJobId === job.id;
  // Backend JobCenter stores progress as a number (0-100, negative = unset);
  // older snapshots / tests may provide { percent }. Support both shapes.
  let pct = null;
  if (typeof job.progress === 'number' && Number.isFinite(job.progress) && job.progress >= 0) pct = Math.max(0, Math.min(100, job.progress));
  else if (job.progress && typeof job.progress === 'object' && typeof job.progress.percent === 'number') pct = Math.max(0, Math.min(100, job.progress.percent));
  const logCount = Array.isArray(job.logs) ? job.logs.length : 0;
  const artCount = Array.isArray(job.artifacts) ? job.artifacts.length : 0;
  const source = RC_SOURCE_LABEL[job.source] || job.source || '未知来源';
  const summary = job.summary || job.error || job.resultSummary || '';
  const argsLine = job.argsSummary || '';
  return `<article class="rc-job ${selected ? 'is-selected' : ''} ${active ? 'is-active' : ''}" data-job-id="${attr(job.id)}">
    <div class="rc-job-head">
      <button type="button" class="rc-job-main" data-action="rc-detail" data-id="${attr(job.id)}">
        <span class="rc-job-title">${badge(job.state)} <strong>${esc(job.title || job.tool || '未命名任务')}</strong></span>
        <span class="rc-job-sub">${esc(source)} · ${esc(job.tool || '')}${job.mode ? ` · ${esc(job.mode)}` : ''} · ${esc(rcClock(job.createdAt))}</span>
      </button>
      <div class="rc-job-actions">
        ${waiting ? `<button type="button" class="btn btn-primary btn-xs" data-action="rc-approve" data-job-id="${attr(job.id)}">${icon('check', 13)} 批准</button><button type="button" class="btn btn-xs rc-danger" data-action="rc-reject" data-job-id="${attr(job.id)}">${icon('x', 13)} 拒绝</button>` : ''}
        ${active && !waiting ? `<button type="button" class="btn btn-xs rc-danger" data-action="rc-cancel" data-job-id="${attr(job.id)}">${icon('stop', 13)} 取消</button>` : ''}
        <button type="button" class="btn btn-xs" data-action="rc-detail" data-id="${attr(job.id)}">${icon('eye', 13)} 详情</button>
      </div>
    </div>
    ${argsLine ? `<div class="rc-job-args" title="${attr(argsLine)}">${icon('terminal', 13)} <span>${esc(argsLine)}</span></div>` : ''}
    ${summary ? `<div class="rc-job-summary">${esc(String(summary).slice(0, 260))}</div>` : ''}
    ${pct !== null ? `<div class="rc-progress"><div class="rc-progress-bar" style="width:${pct}%"></div></div>` : ''}
    <div class="rc-job-foot">
      <span class="rc-meta-chip">${icon('clock', 12)} ${esc(rcDuration(rcJobElapsed(job)))}</span>
      <span class="rc-meta-chip">${icon('list', 12)} 日志 ${logCount}</span>
      ${artCount ? `<span class="rc-meta-chip">${icon('folder', 12)} 产物 ${artCount}</span>` : ''}
      ${job.code ? `<span class="rc-meta-chip is-code">${esc(job.code)}</span>` : ''}
      ${approvalChip(job)}
    </div>
    ${renderArtifacts(job)}
  </article>`;
}

function renderJobDetail() {
  const rc = rcState();
  if (!rc.selectedJobId) {
    return `<div class="rc-detail-empty">${icon('layers', 26)}<p>选择一个任务查看执行日志、审批记录、标准结果封套与产物。</p></div>`;
  }
  const job = rc.detail && rc.detail.id === rc.selectedJobId ? rc.detail : rc.jobs.find((j) => j.id === rc.selectedJobId);
  if (!job) return `<div class="rc-detail-empty"><p>任务不存在或已被清理。</p></div>`;
  const logs = Array.isArray(job.logs) ? job.logs : [];
  const argsSummary = job.argsSummary || '';
  const result = rc.detail && rc.detail.id === job.id ? rc.detail.result : job.result;
  const checkpoint = result && typeof result === 'object' && result.checkpoint && typeof result.checkpoint === 'object' ? result.checkpoint : null;
  const canRestore = !!checkpoint && checkpoint.available === true && job.state === 'succeeded';
  const restoring = restoringCheckpoints.has(job.id);
  const raw = result !== undefined && result !== null ? JSON.stringify(result, null, 2) : '';
  return `<div class="rc-detail-head">
      <div><h3>${badge(job.state)} ${esc(job.title || job.tool || '任务详情')}</h3><p class="rc-detail-id">${esc(job.id)}</p></div>
      <button type="button" class="icon-btn sm" data-action="rc-close-detail" title="关闭详情">${icon('x', 16)}</button>
    </div>
    <div class="rc-detail-actions">
      ${job.state === 'waiting_approval' ? `<button type="button" class="btn btn-primary btn-sm" data-action="rc-approve" data-job-id="${attr(job.id)}">${icon('check', 14)} 批准执行</button><button type="button" class="btn btn-sm rc-danger" data-action="rc-reject" data-job-id="${attr(job.id)}">${icon('x', 14)} 拒绝</button>` : ''}
      ${!rcIsTerminal(job.state) && job.state !== 'waiting_approval' ? `<button type="button" class="btn btn-sm rc-danger" data-action="rc-cancel" data-job-id="${attr(job.id)}">${icon('stop', 14)} 取消任务</button>` : ''}
      ${canRestore ? `<button type="button" class="btn btn-sm rc-restore-btn" data-action="rc-restore-checkpoint" data-job-id="${attr(job.id)}" ${restoring ? 'disabled' : ''} title="恢复此次写入 / 编辑 / 删除前的文件状态">${icon('refresh', 14)} ${restoring ? '正在回滚…' : '回滚此次修改'}</button>` : ''}
      <button type="button" class="btn btn-sm" data-action="rc-detail-refresh" data-id="${attr(job.id)}">${icon('refresh', 14)} 刷新详情</button>
    </div>
    ${
      checkpoint
        ? `<div class="rc-checkpoint-line ${canRestore ? '' : 'is-muted'}">${icon('shieldCheck', 14)} <span>检查点：${esc(checkpoint.summary || '已保存修改前状态')}${canRestore ? '，可一键回滚' : checkpoint.available === false ? '（快照不完整，无法回滚）' : ''}</span></div>`
        : ''
    }
    ${
      approvalChip(job)
        ? `<div class="rc-approval-line">${approvalChip(job)}${job.approval?.note ? `<span class="rc-approval-note">${esc(job.approval.note)}</span>` : ''}</div>`
        : ''
    }
    ${argsSummary ? `<pre class="rc-pre rc-args-pre">${esc(argsSummary)}</pre>` : ''}
    ${job.error ? `<div class="rc-error-box">${icon('alert', 14)} <span>${esc(job.error)}${job.code ? `（${esc(job.code)}）` : ''}</span></div>` : ''}
    ${renderArtifacts(job, true)}
    <div class="rc-section-title">${icon('list', 14)} 执行日志（${logs.length}）</div>
    <div class="rc-logs">${
      logs.length
        ? logs
            .map((l) => `<div class="rc-log rc-log-${attr(l.level || 'info')}"><span class="rc-log-time">${esc(rcClock(l.at) || l.atIso || '')}</span><span class="rc-log-level">${esc(l.level || 'info')}</span><span class="rc-log-msg">${esc(l.message || '')}</span></div>`)
            .join('')
        : '<div class="rc-empty-note">暂无日志</div>'
    }</div>
    <div class="rc-section-title">${icon('code', 14)} 标准结果封套${raw ? '' : '（任务未结束或暂无结果）'}</div>
    ${raw ? `<pre class="rc-pre rc-result-pre">${esc(raw.length > 14000 ? `${raw.slice(0, 14000)}\n…` : raw)}</pre>` : '<div class="rc-empty-note">—</div>'}
  `;
}

function renderAuditPanel() {
  const rc = rcState();
  if (!rc.auditOpen) return '';
  const rows = rc.auditEntries
    .map((e) => {
      const allowed = e.allowed !== false;
      const ok = !!e.ok;
      return `<tr>
        <td class="rc-audit-time">${esc(rcClock(e.atMs) || e.at || '')}</td>
        <td>${esc(e.tool || '')}${e.source ? ` <span class="rc-source-tag">${esc(e.source)}</span>` : ''}</td>
        <td>${esc(e.mode || '')}</td>
        <td class="rc-audit-approval">${esc(auditApprovalLabel(e))}</td>
        <td><span class="rc-audit-pill ${allowed ? 'ok' : 'deny'}">${allowed ? '允许' : '拒绝'}</span></td>
        <td><span class="rc-audit-pill ${ok ? 'ok' : 'fail'}">${esc(e.state || (ok ? 'succeeded' : 'failed'))}</span></td>
        <td class="rc-audit-sum" title="${attr(e.argsSummary || '')}">${esc(String(e.argsSummary || '').slice(0, 80))}</td>
        <td>${esc(e.code || '')}</td>
        <td>${esc(rcDuration(e.durationMs || 0))}</td>
      </tr>`;
    })
    .join('');
  return `<section class="rc-audit-panel">
    <div class="rc-panel-head">
      <div><h3>${icon('shieldCheck', 17)} 工具调用审计</h3><p>记录每一次工具调用的权限判定、审核/审批、结果与耗时；可导出为标准 JSONL。</p></div>
      <div class="rc-panel-actions">
        <button type="button" class="btn btn-sm" data-action="rc-audit-refresh">${icon('refresh', 14)} 刷新</button>
        <button type="button" class="btn btn-sm btn-primary" data-action="rc-export-audit">${icon('download', 14)} 导出 JSONL</button>
      </div>
    </div>
    <div class="rc-audit-table-wrap">
      <table class="rc-audit-table">
        <thead><tr><th>时间</th><th>工具</th><th>权限模式</th><th>审核</th><th>判定</th><th>结果</th><th>参数摘要</th><th>错误码</th><th>耗时</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="9" class="rc-empty-note">${rc.auditLoading ? '正在读取审计日志…' : '暂无审计记录'}</td></tr>`}</tbody>
      </table>
    </div>
    <div class="rc-audit-foot">共 ${Number(rc.auditTotal) || rc.auditEntries.length} 条记录，当前显示最近 ${rc.auditEntries.length} 条</div>
  </section>`;
}

function renderArtifactOverlay() {
  const rc = rcState();
  const view = rc.artifactView;
  if (!view) return '';
  return `<div class="rc-artifact-overlay" role="dialog" aria-modal="true" aria-label="文本产物">
    <div class="rc-artifact-modal">
      <div class="rc-detail-head"><div><h3>${icon('file', 17)} ${esc(view.label || '文本产物')}</h3><p class="rc-detail-id">${esc(view.jobId || '')}</p></div><button type="button" class="icon-btn sm" data-action="rc-close-artifact" title="关闭">${icon('x', 16)}</button></div>
      <pre class="rc-pre rc-artifact-pre">${esc(view.text || '（空）')}</pre>
    </div>
  </div>`;
}

export function renderRunCenterView() {
  const rc = rcState();
  const metrics = rc.metrics || recomputeMetrics();
  const filter = rc.filter || 'all';
  const jobs = rc.jobs.filter((j) => {
    if (filter === 'all') return true;
    if (filter === 'active') return !rcIsTerminal(j.state);
    if (filter === 'waiting') return j.state === 'waiting_approval';
    return j.state === filter;
  });
  const stats = [
    { key: 'active', label: '进行中', value: metrics.activeCount || 0, cls: 'running' },
    { key: 'waiting', label: '等待审批', value: metrics.waitingApprovalCount || 0, cls: 'waiting' },
    { key: 'succeeded', label: '成功', value: metrics.succeededCount || 0, cls: 'succeeded' },
    { key: 'failed', label: '失败', value: metrics.failedCount || 0, cls: 'failed' },
    { key: 'cancelled', label: '已取消', value: metrics.cancelledCount || 0, cls: 'cancelled' },
  ];
  return `<div class="view rc-view">
    <header class="page-head rc-head">
      <div>
        <h1>${icon('terminal', 24)} 运行中心</h1>
        <p>平台工具内核 · 校验 → 权限判定 → 审批/自动审查 → 执行 → 标准封套 → 审计。刷新页面后自动接回未完成任务。</p>
      </div>
      <div class="rc-head-actions">
        <span class="rc-sse ${rc.sseConnected ? 'is-on' : ''}" title="${rc.sseConnected ? 'SSE 实时事件已连接' : 'SSE 未连接（使用手动刷新）'}"><i></i>${rc.sseConnected ? '实时同步' : '本地模式'}</span>
        <button type="button" class="btn btn-sm" data-action="rc-refresh">${icon('refresh', 15)} 刷新</button>
        <button type="button" class="btn btn-sm" data-action="rc-clear">${icon('trash', 15)} 清理已结束</button>
        <button type="button" class="btn btn-sm ${rc.auditOpen ? 'btn-primary' : ''}" data-action="rc-audit-toggle">${icon('shieldCheck', 15)} ${rc.auditOpen ? '收起审计' : '审计日志'}</button>
        <button type="button" class="btn btn-sm btn-primary" data-action="rc-export-audit">${icon('download', 15)} 导出 JSONL</button>
      </div>
    </header>
    ${rc.error ? `<div class="rc-error-box">${icon('alert', 14)} <span>${esc(rc.error)}</span></div>` : ''}
    <section class="rc-stats">
      ${stats
        .map(
          (s) => `<div class="rc-stat rc-stat-${s.cls}">
            <span class="rc-stat-value">${Number(s.value) || 0}</span>
            <span class="rc-stat-label">${s.label}</span>
          </div>`,
        )
        .join('')}
      <div class="rc-stat rc-stat-total">
        <span class="rc-stat-value">${Number(metrics.totalCount) || 0}</span>
        <span class="rc-stat-label">任务总数</span>
      </div>
    </section>
    <div class="rc-toolbar">
      <div class="rc-filters">
        ${RC_FILTERS.map((f) => `<button type="button" class="rc-filter ${filter === f.id ? 'active' : ''}" data-action="rc-filter" data-filter="${f.id}">${f.label}</button>`).join('')}
      </div>
      <span class="rc-toolbar-note">${rc.loading ? '同步中…' : `共 ${rc.jobs.length} 个任务 · 非终态任务后台继续运行`}</span>
    </div>
    <div class="rc-layout">
      <section class="rc-list" aria-label="任务列表">
        ${
          jobs.length
            ? jobs.map(renderJobCard).join('')
            : `<div class="rc-empty-card">${icon('layers', 28)}<h3>${rc.loaded ? '暂无任务' : '正在读取任务…'}</h3><p>${rc.loaded ? '在对话中调用本地工具、GitHub、插件或子智能体后，任务会出现在这里；也可以直接通过 /api/tools/execute 发起。' : '运行中心会自动恢复服务端记录的所有任务。'}</p></div>`
        }
      </section>
      <aside class="rc-detail" aria-label="任务详情">
        ${renderJobDetail()}
      </aside>
    </div>
    ${renderAuditPanel()}
    ${renderArtifactOverlay()}
  </div>`;
}

/* --------------------------------- Actions ---------------------------------- */

/** 返回 true 表示该 action 属于运行中心且已处理。 */
export async function handleRunCenterAction(action, el) {
  const rc = rcState();
  const data = el?.dataset || {};
  const jobId = data.jobId || data.id || '';
  switch (String(action || '')) {
    case 'rc-refresh':
      await refreshRunCenter({ silent: false });
      return true;
    case 'rc-clear':
      await clearFinishedJobs();
      return true;
    case 'rc-filter':
      rc.filter = data.filter || 'all';
      rcUpdate();
      return true;
    case 'rc-detail':
      if (jobId) await openRunCenterJob(jobId);
      return true;
    case 'rc-detail-refresh':
      if (jobId || rc.selectedJobId) {
        rc.selectedJobId = jobId || rc.selectedJobId;
        await loadJobDetail(rc.selectedJobId, { silent: false });
        rcUpdate();
      }
      return true;
    case 'rc-close-detail':
      rc.selectedJobId = '';
      rc.detail = null;
      rcUpdate();
      return true;
    case 'rc-cancel':
      await cancelJob(jobId);
      return true;
    case 'rc-approve':
      await approveJob(jobId, true);
      return true;
    case 'rc-reject':
      await approveJob(jobId, false);
      return true;
    case 'rc-open-artifact':
      if (jobId && data.path) await openArtifact(jobId, data.path);
      return true;
    case 'rc-restore-checkpoint':
      if (jobId) {
        try {
          await restoreCheckpoint(jobId);
        } catch (err) {
          rcNotify(`回滚失败：${err?.message || err}`, 'error', 4200);
        }
      }
      return true;
    case 'rc-open-text':
      openTextArtifact(jobId, data.index);
      return true;
    case 'rc-close-artifact':
      rc.artifactView = null;
      rcUpdate();
      return true;
    case 'rc-audit-toggle':
      rc.auditOpen = !rc.auditOpen;
      rcUpdate();
      if (rc.auditOpen) await loadAudit();
      return true;
    case 'rc-audit-refresh':
      await loadAudit();
      return true;
    case 'rc-export-audit':
      await exportAuditJsonl();
      return true;
    default:
      return false;
  }
}

export function runCenterActiveCount() {
  try {
    const rc = state.ui && state.ui.runCenter;
    if (!rc || !Array.isArray(rc.jobs)) return 0;
    return rc.jobs.filter((j) => !rcIsTerminal(j.state)).length;
  } catch {
    return 0;
  }
}

export function runCenterJobCount() {
  try {
    const rc = state.ui && state.ui.runCenter;
    return rc && Array.isArray(rc.jobs) ? rc.jobs.length : 0;
  } catch {
    return 0;
  }
}