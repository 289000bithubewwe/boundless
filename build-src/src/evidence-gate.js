// Evidence-style write gate (inspired by ECC Fact-Forcing Gate).
//
// Before modifying local state the agent must have *real tool evidence* from
// this user turn: an fs_read / fs_search / fs_list / ui_* lint / diagnose /
// polyglot result that actually executed. Natural-language claims in the model
// output or user-provided project files never count. The gate:
// - only checks write-like tools (fs_write / fs_edit / fs_delete)
// - denies the first attempt with an actionable read hint
// - re-evaluates on later calls, so doing the read unblocks the write
// - never deadlocks: after 3 denials for the same target in one turn it lets
//   the call through with an explicit "gate-exhausted" warning
// - can be disabled in Settings (`evidenceGate: false`) or per request with
//   `[skip-evidence-gate]` / `证据门禁豁免`.

const attempts = new Map();

function normalizePath(p, workspaceFolder = '') {
  let s = String(p || '').trim().replace(/\\/g, '/');
  if (!s) return '';
  if (!/^[a-zA-Z]:\//.test(s) && !s.startsWith('//') && !s.startsWith('/')) {
    const root = String(workspaceFolder || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (root) s = `${root}/${s.replace(/^\/+/, '')}`;
  }
  const parts = [];
  for (const part of s.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  let out = parts.join('/');
  if (/^[a-zA-Z]:/.test(out) || out.startsWith('//')) out = out.toLowerCase();
  return out;
}

function parentDir(p) {
  const i = p.lastIndexOf('/');
  return i > 0 ? p.slice(0, i) : p;
}

function isUnder(target, dir) {
  if (!target || !dir) return false;
  return target === dir || target.startsWith(`${dir.replace(/\/+$/, '')}/`);
}

function lastUserIndex(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.type === 'user') return i;
  }
  return -1;
}

function realEvidenceEvents(session) {
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  const start = Math.max(0, lastUserIndex(messages));
  const events = [];
  for (let i = start; i < messages.length; i++) {
    const m = messages[i];
    if (!m || m.type !== 'assistant' || !Array.isArray(m.toolEvents)) continue;
    for (const ev of m.toolEvents) {
      if (!ev || ev.status !== 'done' || ev.error) continue;
      const data = ev.result && typeof ev.result === 'object' ? ev.result : {};
      if (data.ok === false) continue;
      events.push({ ...ev, _data: data });
    }
  }
  return events;
}

function evidenceCheck(toolName, args, session, workspaceFolder) {
  const target = normalizePath(args?.path || '', workspaceFolder);
  const dir = parentDir(target);
  const events = realEvidenceEvents(session);
  for (const ev of events) {
    const data = ev._data || {};
    const name = ev.name || '';
    const evPath = normalizePath(data.path || ev.args?.path || '', workspaceFolder);
    if (name === 'fs_read' && evPath && evPath === target) {
      return { ok: true, source: 'fs_read', detail: evPath };
    }
    if (name === 'fs_search') {
      const scope = evPath || dir;
      if (isUnder(target, scope) || (scope && target.startsWith(scope))) {
        return { ok: true, source: 'fs_search', detail: scope };
      }
    }
    if (name === 'fs_list') {
      const scope = evPath || dir;
      if (isUnder(target, scope)) return { ok: true, source: 'fs_list', detail: scope };
    }
    if ((name === 'ui_a11y_lint' || name === 'ui_color_tokens_lint') && evPath && evPath === target) {
      return { ok: true, source: name, detail: evPath };
    }
    const cwd = normalizePath(data.cwd || ev.args?.cwd || '', workspaceFolder);
    if (name === 'diagnose' && cwd && isUnder(target, cwd)) {
      return { ok: true, source: 'diagnose', detail: cwd };
    }
    if (name === 'polyglot' && String(ev.args?.action || data.action || '').toLowerCase() === 'analyze' && cwd && isUnder(target, cwd)) {
      return { ok: true, source: 'polyglot.analyze', detail: cwd };
    }
  }
  return { ok: false, sources: events.map((e) => e.name).filter(Boolean) };
}

export function isEvidenceGateEnabled(settings) {
  return settings?.evidenceGate !== false;
}

export function isWriteLikeTool(name) {
  return name === 'fs_write' || name === 'fs_edit' || name === 'fs_delete';
}

export function resetEvidenceGate(sessionId = '') {
  if (!sessionId) attempts.clear();
  else {
    for (const k of [...attempts.keys()]) if (k.startsWith(`${sessionId}:`)) attempts.delete(k);
  }
}

/**
 * Evaluate the gate for one tool call. Returns { allowed: true } or
 * { allowed: false, result } where result is a tool-outcome object.
 */
export function runEvidenceGate(session, { toolName, args, userText = '', workspaceFolder = '', settings = {} } = {}) {
  if (!isWriteLikeTool(toolName)) return { allowed: true };
  if (!isEvidenceGateEnabled(settings)) return { allowed: true, disabled: true };
  const ask = String(userText || '');
  if (/\[skip-evidence-gate\]|证据门禁豁免/.test(ask)) return { allowed: true, exempt: 'user-request' };

  const target = normalizePath(args?.path || '', workspaceFolder);
  if (!target) return { allowed: true }; // let normal argument validation report the error
  const ev = evidenceCheck(toolName, args, session, workspaceFolder);
  if (ev.ok) return { allowed: true, evidence: ev };

  const messages = Array.isArray(session?.messages) ? session.messages : [];
  const userIdx = Math.max(0, lastUserIndex(messages));
  const userKey = messages[userIdx]?.id || String(userIdx);
  const key = `${session?.id || 'session'}:${userKey}:${toolName}:${target}`;
  const count = (attempts.get(key) || 0) + 1;
  attempts.set(key, count);
  if (count >= 3) {
    return {
      allowed: true,
      exhausted: true,
      warning: `证据门禁已连续拦截 ${count - 1} 次，为避免卡死本次放行；未验证写入目标 ${target}。`,
    };
  }
  const missing = toolName === 'fs_write'
    ? `请先调用 fs_read 读取目标文件（若新建文件，先用 fs_list 或 fs_search 查看父目录「${parentDir(target) || target}」），确认真实内容后再写入。`
    : `请先调用 fs_read 读取「${target}」的实际内容，确认真实上下文后再${toolName === 'fs_delete' ? '删除' : '编辑'}。`;
  const message = `证据式写入门禁：尚未对「${target}」取得真实工具证据（本轮已完成的读取/检索/审计记录为空或未覆盖该路径）。${missing}`;
  return {
    allowed: false,
    result: {
      ok: false,
      error: message,
      code: 'EVIDENCE_REQUIRED',
      modelText:
        `[EVIDENCE_REQUIRED] 写入门禁拦截 ${toolName}：${message}\n` +
        `不要用自然语言声称“已检查”来绕过；下一步只能做真实读取（fs_read / fs_list / fs_search 等），取得工具结果后再重试写入。若用户已明确豁免，可在请求中写 [skip-evidence-gate]。`,
      ui: { kind: 'evidence', message, path: target, tool: toolName },
    },
  };
}