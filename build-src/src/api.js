import { runtime } from './bridge.js';
import { getProvider, providerReady, isChatModelId } from './state.js';

const CJK_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF\u3000-\u303F]/g;

export function estimateTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  const cjk = (s.match(CJK_RE) || []).length;
  const other = s.length - cjk;
  return Math.ceil(cjk * 1.0 + other / 3.8);
}

export function estimateMessagesTokens(messages) {
  let total = 3;
  for (const m of messages || []) {
    total += 4;
    if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (typeof part === 'string') total += estimateTokens(part);
        else if (part?.type === 'text') total += estimateTokens(part.text || '');
        else if (part?.type === 'image_url' || part?.type === 'image') total += 850;
      }
    } else {
      total += estimateTokens(m.content || '');
    }
    if (m.tool_calls) total += estimateTokens(JSON.stringify(m.tool_calls));
  }
  return total;
}

export function cleanBaseUrl(baseUrl) {
  let u = String(baseUrl || '').trim().replace(/\/+$/, '');
  u = u.replace(/\/(chat\/completions|models)$/i, '');
  return u;
}

export function buildEndpoint(settings, path) {
  const base = cleanBaseUrl(settings.baseUrl || getProvider(settings.provider).baseUrl);
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

export function validateProviderSettings(settings) {
  if (!settings || !settings.provider) return '尚未选择模型服务商';
  if (settings.provider === 'custom' && !runtime.local) return '当前工作台版不支持自定义服务商，请改用 boundlss 桌面版';
  const base = cleanBaseUrl(settings.baseUrl);
  if (!base) return '请填写接口地址（Base URL）';
  if (!/^https:\/\//i.test(base)) return '接口地址必须以 https:// 开头';
  if (!settings.apiKey) return '请填写 API Key';
  if (!settings.model) return '请填写或选择模型名称';
  return '';
}

export function normalizeApiError(err, status) {
  const statusCode = status || err?.status || 0;
  let raw = '';
  if (!(err instanceof Error)) raw = typeof err === 'string' ? err : JSON.stringify(err || {});
  else raw = err.message || String(err);
  raw = raw.replace(/^Error:\s*/i, '').trim();
  const e = new Error(raw || '请求失败');
  e.code = err?.code || statusCode || 'unknown';
  e.status = statusCode;
  e.retryable = false;
  if (statusCode === 401) {
    e.message = 'API Key 无效或未授权（401）。请检查 Key 是否填写正确、是否有该模型的权限。';
  } else if (statusCode === 402) {
    e.message = '账户余额或额度不足（402）。请前往服务商控制台充值或更换 Key。';
  } else if (statusCode === 403) {
    e.message = `无权访问该模型或接口（403）：${raw || '请检查 Key 权限、模型名称与账户状态。'}`;
  } else if (statusCode === 404) {
    e.message = `接口或模型不存在（404）：${raw || '请检查 Base URL 与模型名称。'}`;
  } else if (statusCode === 429) {
    e.message = '请求过于频繁或额度已用尽（429）。请稍后重试，或检查账户限额。';
    e.retryable = true;
  } else if (statusCode >= 500) {
    e.message = `模型服务暂时不可用（${statusCode}）：${raw || '请稍后重试。'}`;
    e.retryable = true;
  } else if (!statusCode) {
    const msg = raw || '';
    if (/abort/i.test(msg) || /AbortError/.test(err?.name || '')) {
      e.message = '请求已取消';
      e.code = 'aborted';
    } else if (/Failed to fetch|NetworkError|fetch failed|Load failed/i.test(msg) || err?.name === 'TypeError') {
      e.message = '网络请求失败：请检查网络与接口地址；若该服务商不允许跨域（CORS）访问，工作台版会被拦截，可改用 boundlss 桌面版。';
      e.retryable = true;
    } else {
      e.message = msg || '请求失败，请稍后重试。';
    }
  }
  return e;
}

function parseErrorBody(text) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  try {
    const j = JSON.parse(raw);
    return j?.error?.message || j?.message || j?.error || raw.slice(0, 500);
  } catch {
    return raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 300);
  }
}

async function transportFetch(url, init, settings) {
  if (runtime.local && runtime.platform?.proxyFetch) {
    return runtime.platform.proxyFetch(url, init);
  }
  return fetch(url, init);
}

function authHeaders(settings, extra = {}) {
  return {
    Authorization: `Bearer ${settings.apiKey}`,
    ...extra,
  };
}

export function buildChatPayload({ settings, messages, tools, stream = true }) {
  const payload = {
    model: settings.model,
    messages,
    temperature: Number(settings.temperature),
    max_tokens: Math.max(128, Number(settings.maxTokens) || 4096),
    stream: !!stream,
  };
  if (stream) payload.stream_options = { include_usage: true };
  if (['low', 'medium', 'high'].includes(settings.reasoningEffort)) payload.reasoning_effort = settings.reasoningEffort;
  if (Array.isArray(tools) && tools.length) {
    payload.tools = tools;
    payload.tool_choice = 'auto';
  }
  return payload;
}

function postChat(settings, payload, signal) {
  return transportFetch(buildEndpoint(settings, '/chat/completions'), {
    method: 'POST',
    headers: authHeaders(settings, { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }),
    body: JSON.stringify(payload),
    signal,
  }, settings);
}

function contentFromParts(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((p) => (typeof p === 'string' ? p : p?.type === 'image_url' || p?.type === 'image' ? '' : p?.text || p?.content || '')).join('');
  }
  if (value && typeof value === 'object' && typeof value.text === 'string') return value.text;
  return '';
}

function hasImageContentParts(messages) {
  return (messages || []).some(
    (m) => Array.isArray(m?.content) && m.content.some((p) => p && (p.type === 'image_url' || p.type === 'image')),
  );
}

function stripImageContentParts(messages) {
  return (messages || []).map((m) => {
    if (!m || !Array.isArray(m.content)) return m;
    const hasImage = m.content.some((p) => p && (p.type === 'image_url' || p.type === 'image'));
    if (!hasImage) return m;
    const text = m.content
      .map((p) => (typeof p === 'string' ? p : p?.type === 'text' ? p.text || '' : ''))
      .filter(Boolean)
      .join('\n');
    return {
      ...m,
      content: `${text ? `${text}\n\n` : ''}[系统提示：当前模型接口不支持图片输入，已跳过工作区图片内容，仅使用文字继续。]`,
    };
  });
}

function normalizeUsage(u, fallbackPrompt, fallbackCompletion) {
  const prompt = Number(u?.prompt_tokens ?? u?.input_tokens ?? u?.promptTokens);
  const completion = Number(u?.completion_tokens ?? u?.output_tokens ?? u?.completionTokens);
  if (Number.isFinite(prompt) || Number.isFinite(completion)) {
    return {
      prompt: Number.isFinite(prompt) ? prompt : fallbackPrompt,
      completion: Number.isFinite(completion) ? completion : fallbackCompletion,
      total: Number(u?.total_tokens) || (Number.isFinite(prompt) ? prompt : fallbackPrompt) + (Number.isFinite(completion) ? completion : fallbackCompletion),
    };
  }
  return { prompt: fallbackPrompt, completion: fallbackCompletion, total: fallbackPrompt + fallbackCompletion };
}

function makeCallId(index) {
  return `call_${Date.now().toString(36)}_${index}_${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Stream a chat completion. Calls callbacks with incremental deltas.
 * Returns { content, reasoning, toolCalls, usage, finishReason }.
 */
export async function streamChat({ settings, messages, tools, signal, onContent, onReasoning, onToolCalls, onUsage, maxRetries = 0 }) {
  const invalid = validateProviderSettings(settings);
  if (invalid) throw normalizeApiError(new Error(invalid));
  const basePayload = buildChatPayload({ settings, messages, tools, stream: true });
  let attempt = 0;
  let dropStreamOptions = false;
  let dropReasoningEffort = false;
  let dropTemperature = false;
  let dropImages = false;
  for (;;) {
    const payload = { ...basePayload };
    if (dropStreamOptions) delete payload.stream_options;
    if (dropReasoningEffort) delete payload.reasoning_effort;
    if (dropTemperature) delete payload.temperature;
    let res;
    try {
      res = await postChat(settings, payload, signal);
    } catch (err) {
      const ne = normalizeApiError(err);
      if (ne.code === 'aborted' || signal?.aborted) {
        const ae = new Error('请求已取消');
        ae.code = 'aborted';
        ae.name = 'AbortError';
        throw ae;
      }
      if (attempt < maxRetries && ne.retryable) {
        attempt++;
        await sleepBackoff(attempt, signal);
        continue;
      }
      throw ne;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const rawMsg = parseErrorBody(text);
      if (res.status === 400) {
        const m = String(rawMsg || text).toLowerCase();
        let patched = false;
        if (!dropStreamOptions && /stream_options|include_usage|stream option/.test(m)) {
          dropStreamOptions = true;
          patched = true;
        }
        if (!dropReasoningEffort && payload.reasoning_effort && /reasoning_effort|reasoning effort|unsupported.*reasoning|reasoning.*(?:not support|unknown|invalid)/.test(m)) {
          dropReasoningEffort = true;
          patched = true;
        }
        if (!dropTemperature && payload.temperature !== undefined && /temperature/.test(m)) {
          dropTemperature = true;
          patched = true;
        }
        if (
          !dropImages &&
          hasImageContentParts(messages) &&
          /image|vision|multimodal|expected.*string|valid string|content\s*type|content.*array|array.*content/.test(m)
        ) {
          dropImages = true;
          basePayload.messages = stripImageContentParts(messages);
          patched = true;
        }
        if (patched) continue;
      }
      const ne = normalizeApiError(new Error(rawMsg || `HTTP ${res.status}`), res.status);
      if (attempt < maxRetries && ne.retryable) {
        attempt++;
        await sleepBackoff(attempt, signal);
        continue;
      }
      throw ne;
    }
    return { ...(await consumeResponse(res, { messages, tools, onContent, onReasoning, onToolCalls, onUsage })), imagesDropped: dropImages };
  }
}

async function sleepBackoff(attempt, signal) {
  const ms = Math.min(8000, 900 * Math.pow(2, attempt - 1));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    if (signal) {
      const onAbort = () => {
        clearTimeout(timer);
        const e = new Error('请求已取消');
        e.code = 'aborted';
        e.name = 'AbortError';
        reject(e);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

async function consumeResponse(res, { messages, tools, onContent, onReasoning, onToolCalls, onUsage }) {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const promptEstimate = estimateMessagesTokens(messages) + (tools?.length ? estimateTokens(JSON.stringify(tools)) : 0);
  let content = '';
  let reasoning = '';
  let usage = null;
  let finishReason = '';
  const toolsByIndex = new Map();

  const toolSnapshot = () =>
    Array.from(toolsByIndex.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([idx, t]) => ({
        id: t.id || makeCallId(idx),
        name: t.name,
        arguments: t.arguments,
      }));

  const applyDelta = (delta) => {
    if (!delta) return;
    const c = contentFromParts(delta.content);
    if (c) {
      content += c;
      onContent?.(c);
    }
    const r = contentFromParts(delta.reasoning_content) || contentFromParts(delta.reasoning) || contentFromParts(delta.thinking);
    if (r) {
      reasoning += r;
      onReasoning?.(r);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (let j = 0; j < delta.tool_calls.length; j++) {
        const tc = delta.tool_calls[j] || {};
        const idx = Number.isInteger(tc.index) ? tc.index : toolsByIndex.size ? Math.max(...toolsByIndex.keys()) + 1 : 0;
        const current = toolsByIndex.get(idx) || { id: '', name: '', arguments: '' };
        if (tc.id) current.id = tc.id;
        const fn = tc.function || {};
        if (fn.name) current.name += fn.name;
        if (typeof fn.arguments === 'string') current.arguments += fn.arguments;
        toolsByIndex.set(idx, current);
      }
      onToolCalls?.(toolSnapshot());
    }
  };

  const applyUsage = (u) => {
    if (!u) return;
    if (typeof u !== 'object') return;
    const n = normalizeUsage(u, promptEstimate, estimateTokens(content + reasoning));
    usage = n;
    onUsage?.(n);
  };

  if (!contentType.includes('text/event-stream') && contentType.includes('application/json')) {
    // Non-streaming JSON response fallback
    const data = await res.json().catch(() => null);
    if (!data) throw normalizeApiError(new Error('模型返回了无法解析的响应'));
    if (data.error) throw normalizeApiError(new Error(data.error.message || JSON.stringify(data.error)), res.status);
    const choice = data.choices?.[0];
    const msg = choice?.message || {};
    applyDelta(msg);
    if (Array.isArray(msg.tool_calls)) {
      toolsByIndex.clear();
      msg.tool_calls.forEach((tc, idx) => {
        toolsByIndex.set(idx, {
          id: tc.id || makeCallId(idx),
          name: tc.function?.name || '',
          arguments: tc.function?.arguments || '',
        });
      });
      onToolCalls?.(toolSnapshot());
    }
    finishReason = choice?.finish_reason || 'stop';
    applyUsage(data.usage);
  } else {
    const reader = res.body?.getReader();
    if (!reader) throw normalizeApiError(new Error('当前环境不支持流式读取响应'));
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let done = false;
    const processEventData = (dataStr) => {
      const trimmed = dataStr.trim();
      if (!trimmed || trimmed === '[DONE]') return;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (obj.error) {
        const e = normalizeApiError(new Error(obj.error.message || JSON.stringify(obj.error)));
        throw e;
      }
      applyUsage(obj.usage);
      const choice = obj.choices?.[0];
      if (!choice) return;
      if (choice.delta) applyDelta(choice.delta);
      else if (choice.message) applyDelta(choice.message);
      if (choice.finish_reason) finishReason = choice.finish_reason;
    };
    while (!done) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let sepIdx;
      while ((sepIdx = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const sepMatch = buffer.slice(sepIdx).match(/^\r?\n\r?\n/);
        const block = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + (sepMatch ? sepMatch[0].length : 2));
        const dataLines = block
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).replace(/^ /, ''));
        if (dataLines.length) processEventData(dataLines.join('\n'));
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const dataLines = buffer
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).replace(/^ /, ''));
      if (dataLines.length) processEventData(dataLines.join('\n'));
    }
  }

  const toolCalls = toolSnapshot();
  const finalUsage = usage || normalizeUsage(null, promptEstimate, estimateTokens(content + reasoning + (toolCalls.length ? JSON.stringify(toolCalls) : '')));
  return { content, reasoning, toolCalls, usage: finalUsage, finishReason };
}

function normalizeModelEntry(raw) {
  if (typeof raw === 'string') {
    const id = raw.trim().replace(/^models\//i, '');
    return id ? { id } : null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || raw.name || raw.model || raw.model_id || raw.slug || '').trim().replace(/^models\//i, '');
  if (!id) return null;
  const entry = { id };
  const c = raw.created ?? raw.created_at ?? raw.createdAt ?? raw.release_date ?? raw.released;
  let ts = 0;
  if (typeof c === 'number' && Number.isFinite(c) && c > 0) {
    if (c > 1e12) ts = c;
    else if (c > 1e8) ts = c * 1000;
  } else if (typeof c === 'string' && c.trim()) {
    const n = Number(c);
    if (Number.isFinite(n) && n > 0 && n > 1e8) ts = n > 1e12 ? n : n * 1000;
    else {
      const parsed = Date.parse(c);
      if (Number.isFinite(parsed) && parsed > 0) ts = parsed;
    }
  }
  if (ts > 0) entry.created = ts;
  return entry;
}

export async function listModelEntries(settings) {
  const invalid = validateProviderSettings({ ...settings, model: settings.model || 'placeholder' });
  if (invalid) throw normalizeApiError(new Error(invalid));
  let res;
  try {
    res = await transportFetch(buildEndpoint(settings, '/models'), {
      method: 'GET',
      headers: authHeaders(settings, { Accept: 'application/json' }),
    }, settings);
  } catch (err) {
    throw normalizeApiError(err);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw normalizeApiError(new Error(parseErrorBody(text) || `HTTP ${res.status}`), res.status);
  }
  const data = await res.json().catch(() => null);
  const arr = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : Array.isArray(data?.models) ? data.models : [];
  let entries = [];
  const seen = new Set();
  for (const raw of arr) {
    const e = normalizeModelEntry(raw);
    if (!e || seen.has(e.id)) continue;
    seen.add(e.id);
    entries.push(e);
  }
  // 过滤明显的非对话模型（embedding / tts / 图像 / 审核等）；若全被过滤则回退保留原始列表。
  const chatEntries = entries.filter((e) => isChatModelId(e.id));
  if (chatEntries.length) entries = chatEntries;
  if (entries.some((e) => e.created)) entries.sort((a, b) => (b.created || 0) - (a.created || 0));
  return entries.slice(0, 300);
}

export async function listModels(settings) {
  const entries = await listModelEntries(settings);
  return entries.map((e) => e.id);
}

export async function testConnection(settings) {
  const invalid = validateProviderSettings(settings);
  if (invalid) throw normalizeApiError(new Error(invalid));
  const started = Date.now();
  let modelEntries = [];
  try {
    modelEntries = await listModelEntries(settings);
  } catch (err) {
    // Some compatible providers do not expose /models; fall back to a tiny chat probe on 404.
    if (err?.status === 404) {
      const probe = await streamChat({
        settings: { ...settings, maxTokens: 16, reasoningEffort: 'auto' },
        messages: [{ role: 'user', content: 'ping' }],
        stream: true,
      });
      if (!probe || typeof probe.content !== 'string') throw err;
    } else {
      throw err;
    }
  }
  return { latency: Date.now() - started, models: modelEntries.map((e) => e.id), modelEntries };
}

export async function chatWithTools({ settings, messages, tools, signal, callbacks, maxRetries = 2 }) {
  return streamChat({ settings, messages, tools, signal, ...callbacks, maxRetries });
}

export async function completeOnce({ settings, messages, signal, maxTokens = 900, maxRetries = 1 }) {
  let text = '';
  const res = await streamChat({
    settings: { ...settings, maxTokens: Math.max(128, Number(maxTokens) || 900) },
    messages,
    signal,
    maxRetries,
    onContent: (d) => {
      text += d;
    },
  });
  return { text: res.content || text, usage: res.usage };
}