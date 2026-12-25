// boundlss plugin runtime — DSH (Cordis) package compatible, with its own plug-in
// "slot" lifecycle: install → activate → tools / prompt / hooks → hot reload.
import { state, nowMs } from './state.js';
import { runtime, isLocal } from './bridge.js';
import { setPluginToolPredicate } from './permissions.js';

const PLUGIN_IMPORT_MAP = {
  '@deepseek-ai/dsh-tools': '/plugin-runtime/dsh-tools.js',
  '@deepseek-ai/schemastery': '/plugin-runtime/schemastery.js',
  'node:fs': '/plugin-runtime/node-fs.js',
  'node:path': '/plugin-runtime/node-path.js',
  'node:os': '/plugin-runtime/node-os.js',
  'node:crypto': '/plugin-runtime/node-crypto.js',
  'node:url': '/plugin-runtime/node-url.js',
  'node:perf_hooks': '/plugin-runtime/node-perf_hooks.js',
  'fs': '/plugin-runtime/node-fs.js',
  'path': '/plugin-runtime/node-path.js',
  'os': '/plugin-runtime/node-os.js',
  'crypto': '/plugin-runtime/node-crypto.js',
  'url': '/plugin-runtime/node-url.js',
  'perf_hooks': '/plugin-runtime/node-perf_hooks.js',
};

function ensurePluginImportMap() {
  if (__BOUNDLSS_PLUGIN_DESKTOP__ !== true || typeof document === 'undefined') return;
  if (document.querySelector('script[type="importmap"][data-boundlss-plugins]')) return;
  const s = document.createElement('script');
  s.type = 'importmap';
  s.dataset.boundlssPlugins = '1';
  s.textContent = JSON.stringify({ imports: PLUGIN_IMPORT_MAP });
  (document.head || document.documentElement).appendChild(s);
}

const pluginTools = new Map(); // tool name -> { pluginId, pluginName, tool }
const runtimePlugins = new Map(); // plugin id -> runtime record
const bootImporter = typeof globalThis !== 'undefined' && typeof globalThis.__BOUNDLSS_PLUGIN_IMPORTER__ === 'function' ? globalThis.__BOUNDLSS_PLUGIN_IMPORTER__ : null;
let importer = bootImporter || ((url) => import(url));
let updateHook = null;
let reloadSeq = 0;
let lastExecContext = { permissionMode: 'workspaceWrite', workspaceFolder: '' };

export function setPluginUpdateHook(fn) {
  updateHook = typeof fn === 'function' ? fn : null;
}

export function setPluginImporterForTest(fn) {
  importer = typeof fn === 'function' ? fn : (url) => import(url);
}

function notify() {
  try {
    updateHook?.();
  } catch {
    /* ignore */
  }
}

function ensurePrefs() {
  if (!state.pluginPrefs || typeof state.pluginPrefs !== 'object') state.pluginPrefs = {};
  return state.pluginPrefs;
}

export function pluginDirLabel() {
  return state.ui?.pluginsDir || '';
}

export function pluginRuntimeStats() {
  let active = 0;
  let tools = 0;
  let sections = 0;
  let hooks = 0;
  for (const p of state.plugins || []) {
    if (p.status === 'active') active += 1;
    tools += Number(p.toolCount) || 0;
    sections += Number(p.sectionCount) || 0;
    hooks += Number(p.hookCount) || 0;
  }
  return { installed: (state.plugins || []).length, active, tools, sections, hooks };
}

export function activePluginCount() {
  return (state.plugins || []).filter((p) => p.status === 'active').length;
}

// ---------------------------------------------------------------------------
// HTTP bridge (local loopback server)
// ---------------------------------------------------------------------------

async function pluginApi(endpoint, payload = {}) {
  const res = await fetch(`/api/plugins/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-boundlss-local': '1' },
    body: JSON.stringify(payload),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* ignore */
  }
  if (!res.ok) throw new Error(data?.error || `插件服务请求失败（HTTP ${res.status}）`);
  if (!data || data.ok !== true) throw new Error(data?.error || '插件服务返回失败');
  return data;
}

// ---------------------------------------------------------------------------
// Global shims required by plugins: Buffer / process / sandbox env
// ---------------------------------------------------------------------------

function applyPluginEnv(data) {
  const env = globalThis.__BOUNDLSS_PLUGIN_ENV__ || (globalThis.__BOUNDLSS_PLUGIN_ENV__ = {});
  env.sandboxHome = String(data?.sandboxHome || env.sandboxHome || '');
  env.sandboxRoot = String(data?.sandboxRoot || env.sandboxRoot || '');
  env.sandboxTmp = env.sandboxRoot ? env.sandboxRoot.replace(/[\\/]+$/, '') + '\\tmp' : env.sandboxTmp || '';
  env.cwd = env.cwd || env.sandboxHome || '';
}

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function base64ToBytes(input) {
  const clean = String(input || '').replace(/[^A-Za-z0-9+/=]/g, '');
  const out = [];
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = B64_CHARS.indexOf(clean[i]);
    const c1 = B64_CHARS.indexOf(clean[i + 1]);
    const c2 = clean[i + 2] === '=' ? 0 : B64_CHARS.indexOf(clean[i + 2]);
    const c3 = clean[i + 3] === '=' ? 0 : B64_CHARS.indexOf(clean[i + 3]);
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out.push((n >> 16) & 255);
    if (clean[i + 2] !== '=') out.push((n >> 8) & 255);
    if (clean[i + 3] !== '=') out.push(n & 255);
  }
  return Uint8Array.from(out);
}

function setupPluginGlobals() {
  const g = globalThis;
  if (!g.__BOUNDLSS_PLUGIN_ENV__) {
    g.__BOUNDLSS_PLUGIN_ENV__ = { sandboxHome: '', sandboxRoot: '', sandboxTmp: '', cwd: '' };
  }
  if (!g.Buffer) {
    const enc = (s) => new TextEncoder().encode(String(s));
    g.Buffer = {
      from(input, encoding) {
        if (typeof input === 'string') {
          if (encoding === 'base64') return base64ToBytes(input);
          if (encoding === 'hex') {
            const bytes = new Uint8Array(Math.floor(input.length / 2));
            for (let i = 0; i < bytes.length; i += 1) bytes[i] = parseInt(input.slice(i * 2, i * 2 + 2), 16) || 0;
            return bytes;
          }
          return enc(input);
        }
        if (input instanceof Uint8Array) return input;
        if (input && input.buffer) return new Uint8Array(input.buffer, input.byteOffset || 0, input.byteLength);
        if (Array.isArray(input)) return Uint8Array.from(input);
        return new Uint8Array(0);
      },
      byteLength(value, encoding) {
        if (encoding === 'base64') return base64ToBytes(String(value)).byteLength;
        if (encoding === 'hex') return Math.floor(String(value).length / 2);
        return enc(value).byteLength;
      },
      isBuffer(value) {
        return value instanceof Uint8Array;
      },
      alloc(size) {
        return new Uint8Array(Number(size) || 0);
      },
      concat(list) {
        const items = (list || []).map((x) => (x instanceof Uint8Array ? x : Uint8Array.from(x || [])));
        const total = items.reduce((n, x) => n + x.length, 0);
        const out = new Uint8Array(total);
        let off = 0;
        for (const x of items) {
          out.set(x, off);
          off += x.length;
        }
        return out;
      },
    };
  }
  if (!g.process) {
    g.process = {
      platform: 'win32',
      arch: 'x64',
      env: {},
      versions: { node: '20.0.0-boundlss', boundlss: '1.0.0' },
      cwd: () => {
        const e = g.__BOUNDLSS_PLUGIN_ENV__ || {};
        return e.cwd || e.sandboxHome || 'C:\\';
      },
      nextTick(fn, ...args) {
        queueMicrotask(() => fn(...args));
      },
      on() {
        return g.process;
      },
      once() {
        return g.process;
      },
      off() {
        return g.process;
      },
      removeListener() {
        return g.process;
      },
      emit() {
        return false;
      },
      hrtime: {
        bigint() {
          return BigInt(Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1e6));
        },
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Tool / schema helpers
// ---------------------------------------------------------------------------

function normalizeProperty(spec) {
  if (!spec || typeof spec !== 'object') return { type: 'string' };
  const out = { ...spec };
  if (out.type === 'object' && out.properties) {
    out.properties = Object.fromEntries(Object.entries(out.properties).map(([k, v]) => [k, normalizeProperty(v)]));
    if (out.additionalProperties === undefined) out.additionalProperties = false;
    if (Array.isArray(out.required) && out.required.length === 0) delete out.required;
  } else if (out.type === 'array' && out.items) {
    out.items = normalizeProperty(out.items);
  }
  if (out.required === false) delete out.required;
  return out;
}

function normalizeToolParameters(params) {
  if (!params || typeof params !== 'object') {
    return { type: 'object', properties: {}, additionalProperties: false };
  }
  if (params.type === 'object' || params.properties) {
    const props = {};
    const required = Array.isArray(params.required) ? [...params.required] : [];
    for (const [key, raw] of Object.entries(params.properties || {})) {
      if (!raw || typeof raw !== 'object') continue;
      const spec = normalizeProperty(raw);
      if (spec.required === true) {
        if (!required.includes(key)) required.push(key);
        delete spec.required;
      } else delete spec.required;
      props[key] = spec;
    }
    const out = { type: 'object', properties: props, additionalProperties: params.additionalProperties === true };
    if (required.length) out.required = required;
    if (params.description) out.description = String(params.description);
    return out;
  }
  // DSH DSL map: { key: { type, required: true } }
  const props = {};
  const required = [];
  for (const [key, raw] of Object.entries(params)) {
    if (!raw || typeof raw !== 'object') continue;
    const spec = normalizeProperty(raw);
    if (spec.required === true) {
      required.push(key);
      delete spec.required;
    } else delete spec.required;
    props[key] = spec;
  }
  const out = { type: 'object', properties: props, additionalProperties: false };
  if (required.length) out.required = required;
  return out;
}

function normalizePluginTool(def) {
  if (!def || typeof def !== 'object') throw new Error('无效的插件工具定义');
  const name = String(def.name || '').trim();
  if (!name) throw new Error('插件工具缺少 name');
  const execute = def.execute || def.run || def.handler;
  if (typeof execute !== 'function') throw new Error(`插件工具 ${name} 缺少 execute(args, exec)`);
  return {
    ...def,
    name,
    description: String(def.description || ''),
    parameters: normalizeToolParameters(def.parameters),
    execute,
    output: def.output || null,
    timeoutMs: Number(def.timeoutMs) > 0 ? Number(def.timeoutMs) : 0,
    presentCall: typeof def.presentCall === 'function' ? def.presentCall : null,
  };
}

function blocksToText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          if (typeof item.text === 'string') return item.text;
          if (typeof item.content === 'string') return item.content;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if (Array.isArray(value.content)) return blocksToText(value.content);
    if (Array.isArray(value.blocks)) return blocksToText(value.blocks);
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function withTimeout(promise, ms, message) {
  if (!ms || !Number.isFinite(Number(ms))) return Promise.resolve(promise);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message || '插件操作超时')), Number(ms));
    Promise.resolve(promise).then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Context factory
// ---------------------------------------------------------------------------

function pluginFetch(url, init = {}) {
  if (__BOUNDLSS_PLUGIN_DESKTOP__ === true) {
    const endpoint = `/api/proxy?target=${encodeURIComponent(String(url))}`;
    return fetch(endpoint, {
      method: init.method || 'POST',
      headers: init.headers || {},
      body: init.body,
      signal: init.signal,
    });
  }
  return Promise.reject(new Error('工作台版不提供插件网络代理，请使用桌面版'));
}

function pluginStorageArea() {
  if (__BOUNDLSS_PLUGIN_DESKTOP__ === true) {
    try {
      return globalThis.localStorage || null;
    } catch {
      return null;
    }
  }
  return null;
}

function makeLogger(id) {
  const prefix = `[插件 ${id}]`;
  return {
    info: (...args) => console.info(prefix, ...args),
    warn: (...args) => console.warn(prefix, ...args),
    error: (...args) => console.error(prefix, ...args),
    debug: (...args) => console.debug(prefix, ...args),
    log: (...args) => console.log(prefix, ...args),
  };
}

function createPluginContext(rec, config) {
  const id = rec.id;
  const logger = makeLogger(id);
  const ctx = {
    pluginId: id,
    config,
    logger,
    paths: {
      get home() {
        return globalThis.__BOUNDLSS_PLUGIN_ENV__?.sandboxHome || '';
      },
      get sandbox() {
        return globalThis.__BOUNDLSS_PLUGIN_ENV__?.sandboxHome || '';
      },
      get workspace() {
        return lastExecContext.workspaceFolder || '';
      },
    },
    effect(fn) {
      try {
        const d = fn();
        if (typeof d === 'function') rec.disposers.push(d);
        else if (d && typeof d.dispose === 'function') rec.disposers.push(() => d.dispose());
      } catch (err) {
        logger.warn('effect 执行失败：', err?.message || err);
      }
      return () => {};
    },
    on(event, handler) {
      if (typeof handler !== 'function') return () => {};
      const arr = rec.hooks.get(event) || [];
      arr.push(handler);
      rec.hooks.set(event, arr);
      return () => {
        const list = rec.hooks.get(event);
        if (!list) return;
        const i = list.indexOf(handler);
        if (i >= 0) list.splice(i, 1);
      };
    },
    tools: {
      register(def) {
        const tool = normalizePluginTool(def);
        const existing = pluginTools.get(tool.name);
        if (existing && existing.pluginId !== id) {
          throw new Error(`工具名冲突：${tool.name} 已被插件 ${existing.pluginId} 注册`);
        }
        pluginTools.set(tool.name, { pluginId: id, pluginName: rec.meta.name || id, tool });
        rec.tools.set(tool.name, tool);
        return () => {
          if (pluginTools.get(tool.name)?.pluginId === id) pluginTools.delete(tool.name);
          rec.tools.delete(tool.name);
        };
      },
      unregister(name) {
        const entry = pluginTools.get(name);
        if (entry && entry.pluginId === id) pluginTools.delete(name);
        rec.tools.delete(name);
      },
      list() {
        return Array.from(rec.tools.values());
      },
      get(name) {
        return rec.tools.get(name);
      },
    },
    systemPrompt: {
      section(sec) {
        if (!sec || !sec.name || (typeof sec.text !== 'string' && typeof sec.text !== 'function')) {
          throw new Error('systemPrompt.section 需要 name 与 text');
        }
        const entry = {
          pluginId: id,
          pluginName: rec.meta.name || id,
          name: String(sec.name),
          order: Number.isFinite(Number(sec.order)) ? Number(sec.order) : 500,
          text: sec.text,
          interpolate: sec.interpolate !== false,
          config,
        };
        rec.sections = rec.sections.filter((s) => s.name !== entry.name);
        rec.sections.push(entry);
        return () => {
          rec.sections = rec.sections.filter((s) => s !== entry);
        };
      },
      sections() {
        return rec.sections.map((s) => ({ ...s }));
      },
    },
    inject(_names, cb) {
      if (typeof cb === 'function') return cb(ctx);
      return ctx;
    },
    get(name) {
      if (name === 'tools') return ctx.tools;
      if (name === 'systemPrompt') return ctx.systemPrompt;
      if (name === 'logger') return ctx.logger;
      if (name === 'storage') return ctx.storage;
      return undefined;
    },
    storage: {
      get(key, fallback) {
        try {
          const area = pluginStorageArea();
          if (!area) return fallback;
          const raw = area.getItem(`boundlss.plugin.storage.${id}.${key}`);
          return raw === null ? fallback : JSON.parse(raw);
        } catch {
          return fallback;
        }
      },
      set(key, value) {
        try {
          const area = pluginStorageArea();
          if (!area) return false;
          area.setItem(`boundlss.plugin.storage.${id}.${key}`, JSON.stringify(value));
          return true;
        } catch {
          return false;
        }
      },
      remove(key) {
        try {
          const area = pluginStorageArea();
          if (!area) return;
          area.removeItem(`boundlss.plugin.storage.${id}.${key}`);
        } catch {
          /* ignore */
        }
      },
    },
    fetch: pluginFetch,
    http: { fetch: pluginFetch },
  };
  return ctx;
}

function pickPluginDef(mod) {
  if (!mod) return null;
  if (typeof mod.apply === 'function') {
    return { apply: mod.apply, Config: mod.Config || null, name: mod.name || '', inject: mod.inject };
  }
  const d = mod.default;
  if (d && typeof d.apply === 'function') {
    return { apply: d.apply, Config: d.Config || mod.Config || null, name: d.name || mod.name || '', inject: d.inject || mod.inject };
  }
  if (typeof d === 'function') {
    return { apply: d, Config: mod.Config || d.Config || null, name: d.name || mod.name || '', inject: mod.inject };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Activation lifecycle
// ---------------------------------------------------------------------------

function cleanupRecord(rec) {
  if (!rec) return;
  for (let i = rec.disposers.length - 1; i >= 0; i -= 1) {
    try {
      rec.disposers[i]();
    } catch {
      /* ignore */
    }
  }
  rec.disposers = [];
  for (const name of rec.tools.keys()) {
    if (pluginTools.get(name)?.pluginId === rec.id) pluginTools.delete(name);
  }
  rec.tools.clear();
  rec.sections = [];
  rec.hooks = new Map();
  rec.ctx = null;
}

function deactivateRecord(rec) {
  if (!rec) return;
  cleanupRecord(rec);
  rec.status = 'inactive';
  rec.module = null;
  rec.error = '';
}

function refreshItemFromRecord(item, rec) {
  if (!item) return;
  if (!rec) {
    item.tools = [];
    item.toolCount = 0;
    item.sectionCount = 0;
    item.hookCount = 0;
    return;
  }
  item.tools = Array.from(rec.tools.keys());
  item.toolCount = rec.tools.size;
  item.sectionCount = Array.isArray(rec.sections) ? rec.sections.length : 0;
  let hooks = 0;
  if (rec.hooks && typeof rec.hooks.forEach === 'function') {
    rec.hooks.forEach((list) => {
      hooks += list.length;
    });
  }
  item.hookCount = hooks;
  if (Array.isArray(rec.configSchema)) item.configFields = rec.configSchema;
  else if (item.configFields === undefined) item.configFields = null;
  if (rec.config && typeof rec.config === 'object') item.config = { ...rec.config };
  if (rec.loadedAt) item.loadedAt = rec.loadedAt;
  if (rec.meta?.runtimeName) item.runtimeName = rec.meta.runtimeName;
}

async function activatePluginRecord(item) {
  const id = item.id;
  const prev = runtimePlugins.get(id);
  if (prev) deactivateRecord(prev);
  const rec = {
    id,
    meta: { id, name: item.name || id, version: item.version || '', entry: item.entry || 'index.js', packageName: item.packageName || '' },
    status: 'loading',
    module: null,
    ctx: null,
    tools: new Map(),
    sections: [],
    hooks: new Map(),
    disposers: [],
    config: null,
    configSchema: null,
    loadedAt: 0,
    error: '',
  };
  runtimePlugins.set(id, rec);
  try {
    const entry = String(item.entry || 'index.js')
      .split('/')
      .filter(Boolean)
      .map(encodeURIComponent)
      .join('/');
    reloadSeq += 1;
    const url = `/plugins/${encodeURIComponent(id)}/${entry}?v=${Date.now()}_${reloadSeq}`;
    const mod = await importer(url);
    const def = pickPluginDef(mod);
    if (!def || typeof def.apply !== 'function') throw new Error('插件入口缺少 apply(ctx, config) 导出');
    rec.module = mod;
    const pref = ensurePrefs()[id] || null;
    const rawConfig = pref && pref.config && typeof pref.config === 'object' ? pref.config : {};
    let resolved = { ...rawConfig };
    const schema = def.Config || mod.Config || null;
    if (schema) {
      if (typeof schema.toUI === 'function') {
        const ui = schema.toUI();
        rec.configSchema = Array.isArray(ui?.fields) ? ui.fields : [];
      }
      if (typeof schema.resolve === 'function') {
        try {
          resolved = schema.resolve(rawConfig);
        } catch {
          resolved = { ...rawConfig };
        }
      }
    }
    rec.config = resolved;
    const ctx = createPluginContext(rec, resolved);
    rec.ctx = ctx;
    await def.apply(ctx, resolved);
    rec.status = 'active';
    rec.loadedAt = nowMs();
    rec.error = '';
    return rec;
  } catch (err) {
    cleanupRecord(rec);
    rec.status = 'error';
    rec.module = null;
    rec.error = err?.message ? String(err.message) : String(err);
    return rec;
  }
}

// ---------------------------------------------------------------------------
// Public lifecycle APIs
// ---------------------------------------------------------------------------

export async function initPluginsOnBoot() {
  if (!isLocal()) return [];
  try {
    return await syncPlugins();
  } catch (err) {
    console.warn('[boundlss] 插件初始化跳过：', err?.message || err);
    return [];
  }
}

export async function syncPlugins({ reloadAll = false, reloadId = '' } = {}) {
  if (!isLocal()) {
    state.ui.pluginsLoaded = true;
    state.ui.pluginsLoading = false;
    state.ui.pluginsError = '工作台版不支持本地插件；请使用 boundlss 桌面版植入插件。';
    notify();
    return [];
  }
  ensurePluginImportMap();
  state.ui.pluginsLoading = true;
  state.ui.pluginsError = '';
  notify();
  let data;
  try {
    data = await pluginApi('list');
  } catch (err) {
    state.ui.pluginsLoading = false;
    state.ui.pluginsLoaded = true;
    state.ui.pluginsError = err?.message || String(err);
    notify();
    throw err;
  }
  applyPluginEnv(data);
  setupPluginGlobals();
  const metas = Array.isArray(data.plugins) ? data.plugins : [];
  const prefs = ensurePrefs();
  const metaIds = new Set(metas.map((m) => m.id));
  for (const [id, rec] of Array.from(runtimePlugins.entries())) {
    if (!metaIds.has(id)) {
      deactivateRecord(rec);
      runtimePlugins.delete(id);
    }
  }
  for (const id of Object.keys(prefs)) {
    if (!metaIds.has(id)) delete prefs[id];
  }
  const prevItems = new Map((state.plugins || []).map((p) => [p.id, p]));
  const nextItems = metas.map((meta) => {
    const prev = prevItems.get(meta.id);
    const pref = prefs[meta.id];
    const enabled = pref ? pref.enabled !== false : true;
    const item = {
      ...meta,
      enabled,
      status: prev?.status === 'active' || prev?.status === 'error' || prev?.status === 'loading' ? prev.status : 'inactive',
      error: prev?.error || '',
      tools: prev?.tools || [],
      toolCount: prev?.toolCount || 0,
      sectionCount: prev?.sectionCount || 0,
      hookCount: prev?.hookCount || 0,
      configFields: prev?.configFields || (Array.isArray(pref?.configFields) && pref.configFields.length ? pref.configFields : null),
      config: pref?.config && typeof pref.config === 'object' ? pref.config : prev?.config || {},
      loadedAt: prev?.loadedAt || 0,
    };
    return item;
  });
  state.plugins = nextItems;
  for (const item of state.plugins) {
    const compatOk = item.compat?.ok !== false;
    if (!compatOk) {
      const rec = runtimePlugins.get(item.id);
      if (rec) deactivateRecord(rec);
      item.status = 'blocked';
      item.error = `不兼容：${(item.compat?.unsupported || []).map((u) => `${u.specifier}（${u.reason}）`).join('；')}`;
      refreshItemFromRecord(item, runtimePlugins.get(item.id));
      continue;
    }
    if (!item.enabled) {
      const rec = runtimePlugins.get(item.id);
      if (rec) deactivateRecord(rec);
      item.status = 'inactive';
      item.error = '';
      refreshItemFromRecord(item, runtimePlugins.get(item.id));
      continue;
    }
    if (reloadAll || reloadId === item.id) {
      const rec = runtimePlugins.get(item.id);
      if (rec) deactivateRecord(rec);
    }
    let rec = runtimePlugins.get(item.id);
    if (!rec || rec.status !== 'active') {
      item.status = 'loading';
      item.error = '';
      notify();
      rec = await activatePluginRecord(item);
    }
    refreshItemFromRecord(item, rec);
    item.status = rec.status;
    item.error = rec.error || '';
    if (Array.isArray(item.configFields) && item.configFields.length) {
      const cur = prefs[item.id] || {};
      prefs[item.id] = {
        enabled: cur.enabled !== false,
        config: cur.config && typeof cur.config === 'object' ? cur.config : {},
        configFields: item.configFields,
      };
    }
  }
  state.ui.pluginsDir = data.dir || '';
  state.ui.pluginsLoaded = true;
  state.ui.pluginsLoading = false;
  state.ui.pluginsError = '';
  notify();
  return state.plugins;
}

export async function installPluginFromFolder(sourcePath, { replace = false } = {}) {
  const data = await pluginApi('install', { source: sourcePath, replace: !!replace });
  const prefs = ensurePrefs();
  const prev = prefs[data.id] || {};
  prefs[data.id] = {
    enabled: true,
    config: prev.config && typeof prev.config === 'object' ? prev.config : {},
  };
  await syncPlugins({ reloadId: data.id });
  return data;
}

export async function installExamplePlugin() {
  const data = await pluginApi('install-example', {});
  const prefs = ensurePrefs();
  const prev = prefs[data.id] || {};
  prefs[data.id] = {
    enabled: true,
    config: prev.config && typeof prev.config === 'object' ? prev.config : {},
  };
  await syncPlugins({ reloadId: data.id });
  return data;
}

export async function removePluginById(id) {
  await pluginApi('remove', { id });
  const rec = runtimePlugins.get(id);
  if (rec) deactivateRecord(rec);
  runtimePlugins.delete(id);
  const prefs = ensurePrefs();
  delete prefs[id];
  state.plugins = (state.plugins || []).filter((p) => p.id !== id);
  notify();
}

export async function setPluginEnabled(id, enabled) {
  const item = (state.plugins || []).find((p) => p.id === id);
  if (!item) return;
  const prefs = ensurePrefs();
  prefs[id] = { ...(prefs[id] || {}), enabled: !!enabled };
  item.enabled = !!enabled;
  if (!enabled) {
    const rec = runtimePlugins.get(id);
    if (rec) deactivateRecord(rec);
    item.status = 'inactive';
    item.error = '';
    refreshItemFromRecord(item, rec);
    notify();
    return;
  }
  if (item.compat?.ok === false) {
    item.status = 'blocked';
    item.error = `不兼容：${(item.compat?.unsupported || []).map((u) => `${u.specifier}（${u.reason}）`).join('；')}`;
    notify();
    return;
  }
  item.status = 'loading';
  item.error = '';
  notify();
  const rec = await activatePluginRecord(item);
  refreshItemFromRecord(item, rec);
  item.status = rec.status;
  item.error = rec.error || '';
  notify();
}

export async function reloadPluginById(id) {
  const item = (state.plugins || []).find((p) => p.id === id);
  if (!item) throw new Error('插件不存在');
  if (item.compat?.ok === false) throw new Error(item.error || '插件与当前运行时不兼容');
  if (!item.enabled) throw new Error('插件已停用，请先启用');
  item.status = 'loading';
  item.error = '';
  notify();
  const rec = await activatePluginRecord(item);
  refreshItemFromRecord(item, rec);
  item.status = rec.status;
  item.error = rec.error || '';
  notify();
  return rec;
}

export async function savePluginConfig(id, config) {
  const item = (state.plugins || []).find((p) => p.id === id);
  if (!item) throw new Error('插件不存在');
  const prefs = ensurePrefs();
  const nextConfig = config && typeof config === 'object' ? config : {};
  prefs[id] = { ...(prefs[id] || {}), config: nextConfig };
  item.config = { ...nextConfig };
  if (item.enabled && item.compat?.ok !== false) {
    const rec = await reloadPluginById(id);
    return rec;
  }
  notify();
  return null;
}

export async function scanDshPlugins() {
  if (!isLocal()) throw new Error('工作台版不支持扫描本机 DSH 插件');
  return pluginApi('scan-dsh', {});
}

// ---------------------------------------------------------------------------
// Runtime integration (agent loop)
// ---------------------------------------------------------------------------

export function isPluginTool(name) {
  return pluginTools.has(name);
}

// Let the pure permission policy module recognize active plugin tools.
setPluginToolPredicate(isPluginTool);

export function getPluginToolInfo(name) {
  return pluginTools.get(name) || null;
}

export function pluginToolDefs() {
  const out = [];
  for (const rec of runtimePlugins.values()) {
    if (rec.status !== 'active') continue;
    for (const tool of rec.tools.values()) {
      out.push({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description || `插件 ${rec.meta.name} 提供的工具`,
          parameters: tool.parameters,
        },
      });
    }
  }
  return out;
}

export function pluginSystemSections() {
  const sections = [];
  for (const rec of runtimePlugins.values()) {
    if (rec.status !== 'active') continue;
    for (const s of rec.sections) sections.push(s);
  }
  sections.sort((a, b) => a.order - b.order || String(a.name).localeCompare(String(b.name)));
  const out = [];
  for (const s of sections) {
    try {
      const text = typeof s.text === 'function' ? s.text(s.config || {}) : String(s.text || '');
      if (text && text.trim()) out.push({ name: s.name, pluginId: s.pluginId, pluginName: s.pluginName || s.pluginId, text: text.trim() });
    } catch {
      /* ignore one bad section */
    }
  }
  return out;
}

export async function executePluginTool(name, args, ctx = {}) {
  const entry = pluginTools.get(name);
  if (!entry) return { ok: false, error: `插件工具不存在：${name}`, modelText: '' };
  const rec = runtimePlugins.get(entry.pluginId);
  const tool = entry.tool;
  const prevCtx = lastExecContext;
  lastExecContext = {
    permissionMode: ctx.permissionMode || 'workspaceWrite',
    workspaceFolder: ctx.workspaceFolder || '',
  };
  const envObj = globalThis.__BOUNDLSS_PLUGIN_ENV__;
  if (envObj) envObj.cwd = lastExecContext.workspaceFolder || envObj.sandboxHome || '';
  try {
    const execCtx = {
      name: tool.name,
      arguments: args || {},
      sessionId: ctx.sessionId || '',
      workspaceFolder: ctx.workspaceFolder || '',
      permissionMode: ctx.permissionMode || '',
      signal: ctx.signal || null,
      pluginId: entry.pluginId,
      config: rec?.config || {},
      log: rec?.ctx?.logger || console,
    };
    const raw = Promise.resolve().then(() => tool.execute(args || {}, execCtx));
    const value = tool.timeoutMs > 0 ? await withTimeout(raw, tool.timeoutMs, `插件工具 ${tool.name} 执行超时`) : await raw;
    let modelText = '';
    try {
      if (tool.output && typeof tool.output.render === 'function') {
        modelText = blocksToText(await tool.output.render(args || {}, value, execCtx));
      } else if (typeof tool.render === 'function') {
        modelText = blocksToText(await tool.render(args || {}, value, execCtx));
      }
    } catch {
      modelText = '';
    }
    if (!modelText) modelText = blocksToText(value);
    return {
      ok: true,
      modelText,
      ui: {
        kind: 'plugin',
        pluginId: entry.pluginId,
        pluginName: rec?.meta?.name || entry.pluginName || entry.pluginId,
        toolName: tool.name,
        value,
      },
    };
  } catch (err) {
    return { ok: false, error: err?.message ? String(err.message) : String(err), modelText: '' };
  } finally {
    lastExecContext = prevCtx;
    if (globalThis.__BOUNDLSS_PLUGIN_ENV__) {
      globalThis.__BOUNDLSS_PLUGIN_ENV__.cwd = prevCtx.workspaceFolder || globalThis.__BOUNDLSS_PLUGIN_ENV__.sandboxHome || '';
    }
  }
}

function collectHooks(event) {
  const list = [];
  for (const rec of runtimePlugins.values()) {
    if (rec.status !== 'active') continue;
    const handlers = rec.hooks.get(event);
    if (handlers && handlers.length) {
      for (const fn of handlers) list.push({ pluginId: rec.id, fn });
    }
  }
  return list;
}

export function hasPluginHooks(event) {
  return collectHooks(event).length > 0;
}

/**
 * Run `tools/post-execute` plugin hooks. Hook signature `(exec, result, next)`:
 * calling `await next()` yields the incoming result; returning
 * `{ kind: 'accept', content: [...] }` replaces what the model sees.
 */
export async function runPluginPostExecute(execInfo, out) {
  if (!out) return out;
  const hooks = collectHooks('tools/post-execute');
  if (!hooks.length) return out;
  const inputText = out.ok === false ? out.error || out.modelText || '' : out.modelText || '';
  const result = {
    content: [{ type: 'text', text: String(inputText) }],
    ok: out.ok !== false,
    value: out.ui?.value,
  };
  const payload = {
    name: execInfo?.name || '',
    arguments: execInfo?.arguments && typeof execInfo.arguments === 'object' ? execInfo.arguments : {},
    sessionId: execInfo?.sessionId || '',
    permissionMode: execInfo?.permissionMode || '',
  };
  let index = 0;
  const dispatch = async () => {
    if (index >= hooks.length) return { kind: 'accept' };
    const hook = hooks[index++];
    try {
      const decision = await withTimeout(Promise.resolve(hook.fn(payload, result, dispatch)), 5000, 'post-execute hook 超时');
      if (decision && typeof decision === 'object') return decision;
      return { kind: 'accept' };
    } catch (err) {
      console.warn(`[boundlss] 插件 ${hook.pluginId} 的 tools/post-execute 钩子异常：`, err?.message || err);
      if (index < hooks.length) return dispatch();
      return { kind: 'accept' };
    }
  };
  try {
    const first = await dispatch();
    let finalDecision = first;
    // A hook that returns next() without awaiting may yield a nested decision.
    if (finalDecision && finalDecision.kind === 'accept' && Array.isArray(finalDecision.content)) {
      const text = blocksToText(finalDecision.content);
      if (text) out.modelText = text;
    }
    if (finalDecision && finalDecision.kind === 'reject') {
      out.ok = false;
      out.error = String(finalDecision.message || '插件拦截了工具结果');
      out.modelText = '';
    }
  } catch (err) {
    console.warn('[boundlss] 插件 post-execute 汇总失败：', err?.message || err);
  }
  return out;
}

/**
 * Run `agent/pre-step` plugin hooks. Each handler receives
 * `({ session, step, messages, phase }, next)` and may return a messages array
 * or `{ messages }`.
 */
export async function runPluginPreStep(payload) {
  const hooks = collectHooks('agent/pre-step');
  if (!hooks.length) return payload.messages;
  let messages = Array.isArray(payload.messages) ? payload.messages : [];
  for (const hook of hooks) {
    try {
      const res = await withTimeout(
        Promise.resolve(
          hook.fn(
            { ...payload, messages },
            async () => ({ messages }),
          ),
        ),
        3000,
        'pre-step hook 超时',
      );
      if (Array.isArray(res)) messages = res;
      else if (res && Array.isArray(res.messages)) messages = res.messages;
    } catch (err) {
      console.warn(`[boundlss] 插件 ${hook.pluginId} 的 agent/pre-step 钩子异常：`, err?.message || err);
    }
  }
  return messages;
}

// Re-exported for tests / UI helpers.
export function _pluginRuntimeSnapshot() {
  return Array.from(runtimePlugins.values()).map((r) => ({
    id: r.id,
    status: r.status,
    error: r.error,
    tools: Array.from(r.tools.keys()),
    sections: r.sections.length,
    hooks: Array.from(r.hooks.entries()).map(([k, v]) => [k, v.length]),
  }));
}

export const PLUGIN_RUNTIME_VERSION = '1.0.0';
export const PLUGIN_SHIMS = ['@deepseek-ai/dsh-tools', '@deepseek-ai/schemastery', 'node:fs', 'node:path', 'node:os', 'node:crypto', 'node:url', 'node:perf_hooks'];
export const _runtime = { runtime };