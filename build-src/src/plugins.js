// boundlss plugin runtime — DSH (Cordis) package compatible, with its own plug-in
// "slot" lifecycle: install → activate → tools / prompt / hooks → hot reload.
import { state, nowMs, getActiveWorkspace, getActiveSession, getSessionPermissionMode } from './state.js';
import { runtime, isLocal } from './bridge.js';
import { setPluginToolPredicate } from './permissions.js';

export const PLUGIN_RUNTIME_VERSION = '1.5.0';
const LEGACY_CAPABILITIES = ['compat', 'tools', 'prompts', 'hooks', 'storage', 'fs.read', 'fs.write', 'http.fetch'];
const SUPPORTED_HOOKS = ['tools/post-execute', 'agent/pre-step'];
const KNOWN_CAPABILITIES = ['tools', 'prompts', 'hooks', 'commands', 'ui.slot', 'storage', 'fs.read', 'fs.write', 'http.fetch', 'shell'];

const pluginTools = new Map(); // tool name -> { pluginId, pluginName, tool }
const runtimePlugins = new Map(); // plugin id -> runtime record
const pluginPanels = new Map(); // `${pluginId}:${panelId}` -> { pluginId, pluginName, ...def }
const pluginSettingsCards = new Map();
const pluginInputActions = new Map();
const pluginRenderers = new Map(); // `${pluginId}:${rendererId}` -> def
const pluginCommands = new Map(); // command name -> { pluginId, pluginName, ...def }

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
  // Four Rust core framework capabilities ship with the desktop app: headless browser,
  // desktop computer operator, diagnose/fix baseline, and the unified skill hub.
  // They stay installed even when switched off, but only enabled tools count as active.
  const builtinFlags = isLocal()
    ? [
        state.settings?.enableBrowser !== false,
        state.settings?.enableComputer !== false,
        state.settings?.enableDiagnoseFix !== false,
        state.settings?.enableSkills !== false,
      ]
    : [];
const builtinOn = builtinFlags.filter(Boolean).length;
const builtin = {
  installed: builtinFlags.length,
  active: builtinOn,
  tools: builtinOn,
  sections: builtinOn,
  hooks: 0,
};
  return {
    installed: (state.plugins || []).length + builtin.installed,
    active: active + builtin.active,
    tools: tools + builtin.tools,
    sections: sections + builtin.sections,
    hooks: hooks + builtin.hooks,
  };
}

export function activePluginCount() {
  const external = (state.plugins || []).filter((p) => p.status === 'active').length;
  const builtin = isLocal()
    ? [
        state.settings?.enableBrowser !== false,
        state.settings?.enableComputer !== false,
        state.settings?.enableDiagnoseFix !== false,
        state.settings?.enableSkills !== false,
      ].filter(Boolean).length
    : 0;
  return external + builtin;
}

// ---------------------------------------------------------------------------
// HTTP bridge (local loopback server)
// ---------------------------------------------------------------------------

// Core framework API (plugin converter now lives under rust/src/converter.rs, not in the plugin subsystem).
async function frameworkApi(endpoint, payload = {}) {
  const res = await fetch(`/api/framework/${endpoint}`, {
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
  if (!res.ok) throw new Error(data?.error || `核心服务请求失败（HTTP ${res.status}）`);
  if (!data || data.ok !== true) throw new Error(data?.error || '核心服务返回失败');
  return data;
}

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
  // Capability scope consumed by runtime shims (e.g. node:fs sandbox).
  g.__BOUNDLSS_CHECK_CAPABILITY__ = (cap) => {
    const scope = g.__BOUNDLSS_CAP_SCOPE__;
    if (!scope || scope.legacy) return true;
    if (!Array.isArray(scope.caps) || !scope.caps.includes(cap)) {
      throw new Error(`CAPABILITY_DENIED: 插件 ${scope.pluginId} 未声明能力 ${cap}，访问被拒绝。请在 plugin.json 的 capabilities 中加入 "${cap}"。`);
    }
    return true;
  };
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
      versions: { node: '20.0.0-boundlss', boundlss: PLUGIN_RUNTIME_VERSION },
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

function isV2Record(rec) {
  return Number(rec?.meta?.manifestVersion) >= 2;
}

function pluginDisplayName(rec) {
  return rec?.meta?.name || rec?.id || '';
}

function contributesFor(rec) {
  const c = rec?.meta?.contributes && typeof rec.meta.contributes === 'object' ? rec.meta.contributes : {};
  const arr = (v) => (Array.isArray(v) ? v : []);
  return {
    tools: arr(c.tools).map((t) => (typeof t === 'string' ? t : t?.name || '')).filter(Boolean),
    prompts: arr(c.prompts).map((t) => (typeof t === 'string' ? t : t?.name || '')).filter(Boolean),
    hooks: arr(c.hooks).map((t) => (typeof t === 'string' ? t : t?.name || '')).filter(Boolean),
    commands: arr(c.commands),
    panels: arr(c.panels),
    settings: arr(c.settings),
    inputActions: arr(c.inputActions),
    renderers: arr(c.renderers),
  };
}

function recCapabilities(rec) {
  if (isV2Record(rec)) {
    const list = Array.isArray(rec?.meta?.effectiveCapabilities)
      ? rec.meta.effectiveCapabilities
      : Array.isArray(rec?.meta?.capabilities)
        ? rec.meta.capabilities
        : [];
    return list.map((c) => String(c));
  }
  return LEGACY_CAPABILITIES.slice();
}

function requireCapability(rec, cap, feature) {
  if (recCapabilities(rec).includes(cap)) return true;
  if (!isV2Record(rec)) {
    throw new Error(`CAPABILITY_DENIED: 插件 ${rec.id} 的旧版清单未获得能力 ${cap}，无法${feature}。`);
  }
  const declared = (Array.isArray(rec?.meta?.capabilities) ? rec.meta.capabilities : []).join('、') || '（空）';
  throw new Error(`CAPABILITY_DENIED: 缺少能力 ${cap}，无法${feature}。请在 plugin.json 的 capabilities 中声明 "${cap}"（当前已声明：${declared}）。`);
}

function requireDeclared(rec, kind, name, feature) {
  if (!isV2Record(rec)) return true;
  const list = contributesFor(rec)[kind] || [];
  const names = list.map((item) => (typeof item === 'string' ? item : item?.name || '')).filter(Boolean);
  if (names.includes(name)) return true;
  throw new Error(`CONTRIBUTE_DENIED: 未在 plugin.json 的 contributes.${kind} 中声明「${name}」，无法${feature}。请先在清单声明后重载插件。`);
}

function pluginScopeOf(rec) {
  return { pluginId: rec.id, caps: recCapabilities(rec), legacy: !isV2Record(rec) };
}

function runWithPluginScope(rec, fn) {
  const g = globalThis;
  const prev = g.__BOUNDLSS_CAP_SCOPE__ || null;
  g.__BOUNDLSS_CAP_SCOPE__ = pluginScopeOf(rec);
  try {
    return fn();
  } finally {
    g.__BOUNDLSS_CAP_SCOPE__ = prev;
  }
}

async function runWithPluginScopeAsync(rec, fn) {
  const g = globalThis;
  const prev = g.__BOUNDLSS_CAP_SCOPE__ || null;
  g.__BOUNDLSS_CAP_SCOPE__ = pluginScopeOf(rec);
  try {
    return await fn();
  } finally {
    g.__BOUNDLSS_CAP_SCOPE__ = prev;
  }
}

function clearSlotsForPlugin(map, pluginId) {
  for (const [key, value] of Array.from(map.entries())) {
    const owner = value && typeof value === 'object' ? value.pluginId : '';
    if (owner === pluginId) map.delete(key);
  }
}

function normalizeSlotMode(def, declared, kind) {
  let mode = def.mode ? String(def.mode) : declared?.mode ? String(declared.mode) : kind === 'renderer' ? 'interactive' : 'interactive';
  if (mode !== 'readonly' && mode !== 'interactive') {
    throw new Error(`INVALID_SLOT_MODE: ${kind} 的 mode 只能是 readonly 或 interactive，收到「${def.mode}」`);
  }
  if (def.mode && declared?.mode && String(def.mode) !== String(declared.mode)) {
    throw new Error(`CONTRIBUTE_DENIED: ${kind} 运行时 mode=${def.mode} 与清单声明的 mode=${declared.mode} 不一致`);
  }
  return mode;
}

function registerPluginSlot(rec, map, kind, def, { manifestKey, allowedKeys, defaultId = '' } = {}) {
  requireCapability(rec, 'ui.slot', `注册 ${kind} 视图`);
  if (!def || typeof def !== 'object') throw new Error(`${kind} 需要配置对象`);
  const id = String(def.id || defaultId || '').trim();
  if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) throw new Error(`${kind} 需要合法的 id（字母、数字、点、短横线、下划线）`);
  if (kind === 'renderer') {
    const tool = String(def.tool || '').trim();
    if (!tool) throw new Error('结果渲染器 renderer 需要 tool 工具名');
  }
  const declaredList = contributesFor(rec)[manifestKey] || [];
  const declared = declaredList.find((item) => String(item?.id || '') === id);
  if (!declared) {
    throw new Error(`CONTRIBUTE_DENIED: 未在 plugin.json 的 contributes.${manifestKey} 中声明「${id}」，无法注册 ${kind}。`);
  }
  const mode = normalizeSlotMode(def, declared, kind);
  const render = typeof def.render === 'function' ? def.render : null;
  let onAction = typeof def.onAction === 'function' ? def.onAction : null;
  let run = typeof def.run === 'function' ? def.run : typeof def.onClick === 'function' ? def.onClick : null;
  if (mode === 'readonly' && onAction) {
    throw new Error(`SLOT_READONLY: ${kind}「${id}」声明为只读视图，不能注册 onAction 交互处理`);
  }
  if (mode === 'interactive' && !onAction && !run) {
    throw new Error(`SLOT_INTERACTIVE: 交互视图 ${kind}「${id}」需要提供 onAction 或 run 处理函数`);
  }
  if (kind === 'panel' || kind === 'settings' || kind === 'renderer') {
    if (!render) throw new Error(`${kind}「${id}」需要 render(view) 函数`);
  }
  if (kind === 'inputAction' && !run) {
    throw new Error(`输入区动作「${id}」需要 run(api) 函数`);
  }
  if (allowedKeys && def.render && render) {
    // Keep no-op; allowedKeys reserved for future strict checks.
  }
  const entry = {
    pluginId: rec.id,
    pluginName: pluginDisplayName(rec),
    id,
    key: `${rec.id}:${id}`,
    title: String(def.title || def.label || declared.title || id),
    icon: String(def.icon || declared.icon || 'puzzle'),
    mode,
    order: Number.isFinite(Number(def.order)) ? Number(def.order) : 100,
    description: String(def.description || ''),
    tool: kind === 'renderer' ? String(def.tool || '') : '',
    render,
    onAction,
    run,
  };
  map.set(entry.key, entry);
  return () => {
    if (map.get(entry.key) === entry) map.delete(entry.key);
  };
}

function normalizeSandboxPath(p) {
  const raw = String(p == null ? '' : p).replace(/\//g, '\\').trim();
  if (!raw) {
    const home = globalThis.__BOUNDLSS_PLUGIN_ENV__?.sandboxHome || '';
    if (!home) throw new Error('插件沙箱目录尚未就绪');
    return home;
  }
  if (/^[A-Za-z]:\\/.test(raw) || raw.startsWith('\\\\')) return raw;
  const home = globalThis.__BOUNDLSS_PLUGIN_ENV__?.sandboxHome || '';
  if (!home) throw new Error('插件沙箱目录尚未就绪');
  return home.replace(/[\\/]+$/, '') + '\\' + raw.replace(/^\\+/, '');
}

async function pluginSandboxCall(op, args) {
  return pluginApi('sandbox/fs', { op, ...(args || {}) });
}

async function pluginShellExec(rec, command, opts = {}) {
  requireCapability(rec, 'shell', '执行本机命令');
  const cmd = Array.isArray(command) ? command.join(' ') : String(command == null ? '' : command).trim();
  if (!cmd) throw new Error('ctx.shell 命令不能为空');
  const cwd = String(opts.cwd || lastExecContext.workspaceFolder || getActiveWorkspace()?.folderPath || '');
  const mode = opts.mode || getSessionPermissionMode(getActiveSession());
  let res;
  try {
    res = await fetch('/api/tools/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Boundlss-Local': '1' },
      body: JSON.stringify({
        tool: 'run_command',
        args: { command: cmd, ...(cwd ? { cwd } : {}) },
        mode,
        workspaceRoot: cwd,
        sessionId: opts.sessionId || getActiveSession()?.id || '',
        reviewed: false,
      }),
    });
  } catch (err) {
    throw new Error(`本机命令服务连接失败：${err?.message || err}`);
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!data || typeof data !== 'object') throw new Error(`本机命令服务返回错误（HTTP ${res.status}）`);
  if (!res.ok && res.status !== 202) throw new Error(data.error || `本机命令服务返回错误（HTTP ${res.status}）`);
  return data;
}

function makePluginHost() {
  return {
    runtimeVersion: PLUGIN_RUNTIME_VERSION,
    currentWorkspace() {
      const ws = getActiveWorkspace() || {};
      const files = (Array.isArray(ws.files) ? ws.files : []).map((f) => {
        const text = typeof f?.text === 'string' ? f.text : typeof f?.content === 'string' ? f.content : '';
        const chars = Number.isFinite(Number(f?.chars)) ? Number(f.chars) : text.length;
        const size = Number.isFinite(Number(f?.size)) && Number(f.size) > 0 ? Number(f.size) : text.length;
        const name = String(f?.name || f?.title || '未命名资料');
        const dataUrl = typeof f?.dataUrl === 'string' && /^data:image\//i.test(f.dataUrl) ? f.dataUrl : '';
        const isImage = f?.kind === 'image' || !!dataUrl || /^image\//i.test(String(f?.mime || '')) || /\.(png|jpe?g|webp|gif|bmp)$/i.test(name);
        return { id: String(f?.id || ''), name, size, chars, isImage, dataUrl };
      });
      return {
        id: String(ws.id || ''),
        name: String(ws.name || '未命名工作区'),
        description: String(ws.description || ''),
        folderPath: String(ws.folderPath || ''),
        files,
      };
    },
    currentSession() {
      const s = getActiveSession() || {};
      const messages = Array.isArray(s.messages) ? s.messages : [];
      return {
        id: String(s.id || ''),
        title: String(s.title || ''),
        messageCount: messages.filter((m) => m && (m.role === 'user' || m.role === 'assistant')).length,
        permissionMode: s.permissionMode || state.settings?.defaultPermissionMode || 'workspaceWrite',
      };
    },
    permissionMode() {
      return getSessionPermissionMode(getActiveSession());
    },
  };
}

function trackPluginTimer(rec, kind, fn, ms, args = []) {
  if (typeof fn !== 'function') throw new Error('ctx.setTimeout / ctx.setInterval 需要回调函数');
  const delay = Math.max(0, Number(ms) || 0);
  const fire = () => {
    try {
      runWithPluginScope(rec, () => fn(...args));
    } catch (err) {
      rec.ctx?.logger?.warn?.('定时器回调异常：', err?.message || err);
    }
  };
  let handle;
  if (kind === 'interval') {
    handle = setInterval(() => {
      if (rec.status !== 'active') return;
      fire();
    }, delay);
  } else {
    handle = setTimeout(() => {
      rec.timers.delete(handle);
      if (rec.status !== 'active') return;
      fire();
    }, delay);
  }
  rec.timers.add(handle);
  return handle;
}

function clearPluginTimer(rec, handle) {
  rec.timers.delete(handle);
  try {
    clearTimeout(handle);
    clearInterval(handle);
  } catch {
    /* ignore */
  }
}

function createPluginContext(rec, config) {
  const id = rec.id;
  const logger = makeLogger(id);
  const cap = (name, feature) => requireCapability(rec, name, feature);
  const pluginFetchGated = (url, init = {}) => {
    cap('http.fetch', '访问网络（ctx.http.fetch）');
    const target = String(url || '').trim();
    if (!/^https:\/\//i.test(target)) {
      throw new Error('CAPABILITY_LIMIT: 插件网络代理仅允许 https:// 地址');
    }
    return pluginFetch(target, init);
  };
  const ctx = {
    pluginId: id,
    config,
    logger,
    host: makePluginHost(),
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
    capabilities() {
      return recCapabilities(rec).slice();
    },
    hasCapability(name) {
      return recCapabilities(rec).includes(name);
    },
    requireCapability(name) {
      return cap(String(name || ''), `使用能力 ${name}`);
    },
    effect(fn) {
      try {
        const d = runWithPluginScope(rec, () => fn());
        if (typeof d === 'function') rec.disposers.push(d);
        else if (d && typeof d.dispose === 'function') rec.disposers.push(() => d.dispose());
      } catch (err) {
        logger.warn('effect 执行失败：', err?.message || err);
      }
      return () => {};
    },
    setTimeout(fn, ms, ...args) {
      return trackPluginTimer(rec, 'timeout', fn, ms, args);
    },
    clearTimeout(handle) {
      clearPluginTimer(rec, handle);
    },
    setInterval(fn, ms, ...args) {
      return trackPluginTimer(rec, 'interval', fn, ms, args);
    },
    clearInterval(handle) {
      clearPluginTimer(rec, handle);
    },
    on(event, handler) {
      const evt = String(event || '');
      cap('hooks', `注册钩子 ${evt}`);
      if (!SUPPORTED_HOOKS.includes(evt)) {
        throw new Error(`HOOK_UNSUPPORTED: 不支持的钩子事件「${evt}」，可用：${SUPPORTED_HOOKS.join('、')}`);
      }
      requireDeclared(rec, 'hooks', evt, `注册钩子 ${evt}`);
      if (typeof handler !== 'function') return () => {};
      const arr = rec.hooks.get(evt) || [];
      arr.push(handler);
      rec.hooks.set(evt, arr);
      return () => {
        const list = rec.hooks.get(evt);
        if (!list) return;
        const i = list.indexOf(handler);
        if (i >= 0) list.splice(i, 1);
      };
    },
    tools: {
      register(def) {
        cap('tools', '注册工具');
        const tool = normalizePluginTool(def);
        requireDeclared(rec, 'tools', tool.name, `注册工具 ${tool.name}`);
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
        cap('prompts', '注册提示词片段');
        if (!sec || !sec.name || (typeof sec.text !== 'string' && typeof sec.text !== 'function')) {
          throw new Error('systemPrompt.section 需要 name 与 text');
        }
        requireDeclared(rec, 'prompts', String(sec.name), `注册提示词片段 ${sec.name}`);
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
    commands: {
      register(def) {
        cap('commands', '注册斜杠命令');
        if (!def || typeof def !== 'object') throw new Error('commands.register 需要配置对象');
        const name = String(def.name || '').replace(/^\//, '').trim().toLowerCase();
        if (!name || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) {
          throw new Error('斜杠命令名只能是 1-32 位字母、数字、短横线或下划线');
        }
        requireDeclared(rec, 'commands', name, `注册命令 /${name}`);
        const existing = pluginCommands.get(name);
        if (existing && existing.pluginId !== id) {
          throw new Error(`命令名冲突：/${name} 已被插件 ${existing.pluginId} 注册`);
        }
        const run = typeof def.run === 'function' ? def.run : typeof def.execute === 'function' ? def.execute : null;
        if (!run) throw new Error(`命令 /${name} 缺少 run(args, api)`);
        const entry = {
          pluginId: id,
          pluginName: rec.meta.name || id,
          name,
          title: String(def.title || name),
          description: String(def.description || ''),
          icon: String(def.icon || 'terminal'),
          order: Number.isFinite(Number(def.order)) ? Number(def.order) : 100,
          run,
        };
        pluginCommands.set(name, entry);
        return () => {
          if (pluginCommands.get(name) === entry) pluginCommands.delete(name);
        };
      },
      list() {
        return Array.from(pluginCommands.values()).filter((c) => c.pluginId === id);
      },
    },
    command(def) {
      return ctx.commands.register(def);
    },
    ui: {
      panel(def) {
        return registerPluginSlot(rec, pluginPanels, 'panel', def, { manifestKey: 'panels' });
      },
      settings(def) {
        return registerPluginSlot(rec, pluginSettingsCards, 'settings', def, { manifestKey: 'settings' });
      },
      inputAction(def) {
        return registerPluginSlot(rec, pluginInputActions, 'inputAction', def, { manifestKey: 'inputActions' });
      },
      renderer(def) {
        const baseTool = String(def?.tool || '').trim();
        const fallbackId = baseTool ? `${baseTool}-result` : '';
        return registerPluginSlot(rec, pluginRenderers, 'renderer', { ...(def || {}), id: def?.id || fallbackId }, { manifestKey: 'renderers', defaultId: fallbackId });
      },
    },
    fs: {
      get home() {
        return globalThis.__BOUNDLSS_PLUGIN_ENV__?.sandboxHome || '';
      },
      resolve(p) {
        return normalizeSandboxPath(p);
      },
      async readFile(p, opts) {
        cap('fs.read', '读取沙箱文件（ctx.fs.readFile）');
        const enc = typeof opts === 'string' ? opts : opts?.encoding || 'utf8';
        const data = await pluginSandboxCall('readFile', { path: normalizeSandboxPath(p), encoding: enc === 'base64' ? 'base64' : 'utf8' });
        return data.data;
      },
      async writeFile(p, data, opts) {
        cap('fs.write', '写入沙箱文件（ctx.fs.writeFile）');
        const enc = typeof opts === 'string' ? opts : opts?.encoding || 'utf8';
        await pluginSandboxCall('writeFile', { path: normalizeSandboxPath(p), data: String(data == null ? '' : data), encoding: enc === 'base64' ? 'base64' : 'utf8' });
      },
      async appendFile(p, data, opts) {
        cap('fs.write', '追加沙箱文件（ctx.fs.appendFile）');
        const enc = typeof opts === 'string' ? opts : opts?.encoding || 'utf8';
        await pluginSandboxCall('appendFile', { path: normalizeSandboxPath(p), data: String(data == null ? '' : data), encoding: enc === 'base64' ? 'base64' : 'utf8' });
      },
      async readdir(p) {
        cap('fs.read', '列出沙箱目录（ctx.fs.readdir）');
        const data = await pluginSandboxCall('readdir', { path: normalizeSandboxPath(p) });
        return Array.isArray(data.entries) ? data.entries : [];
      },
      async exists(p) {
        cap('fs.read', '检查沙箱文件（ctx.fs.exists）');
        const data = await pluginSandboxCall('stat', { path: normalizeSandboxPath(p) });
        return !!data.exists;
      },
      async stat(p) {
        cap('fs.read', '读取沙箱文件信息（ctx.fs.stat）');
        const data = await pluginSandboxCall('stat', { path: normalizeSandboxPath(p) });
        return { exists: !!data.exists, isFile: !!data.isFile, isDirectory: !!data.isDir, size: Number(data.size) || 0, mtimeMs: Number(data.mtimeMs) || 0 };
      },
      async mkdir(p, opts = {}) {
        cap('fs.write', '创建沙箱目录（ctx.fs.mkdir）');
        await pluginSandboxCall('mkdir', { path: normalizeSandboxPath(p), recursive: opts?.recursive !== false });
      },
      async unlink(p) {
        cap('fs.write', '删除沙箱文件（ctx.fs.unlink）');
        await pluginSandboxCall('unlink', { path: normalizeSandboxPath(p) });
      },
      async rm(p, opts = {}) {
        cap('fs.write', '删除沙箱路径（ctx.fs.rm）');
        await pluginSandboxCall('rm', { path: normalizeSandboxPath(p), recursive: opts?.recursive !== false });
      },
      async rename(from, to) {
        cap('fs.write', '重命名沙箱路径（ctx.fs.rename）');
        await pluginSandboxCall('rename', { from: normalizeSandboxPath(from), to: normalizeSandboxPath(to) });
      },
    },
    shell: {
      exec(command, opts = {}) {
        return pluginShellExec(rec, command, opts);
      },
      run(command, opts = {}) {
        return pluginShellExec(rec, command, opts);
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
      if (name === 'commands') return ctx.commands;
      if (name === 'ui') return ctx.ui;
      if (name === 'fs') return ctx.fs;
      if (name === 'shell') return ctx.shell;
      if (name === 'host') return ctx.host;
      return undefined;
    },
    storage: {
      get(key, fallback) {
        try {
          cap('storage', '读取插件存储（ctx.storage.get）');
          const area = pluginStorageArea();
          if (!area) return fallback;
          const raw = area.getItem(`boundlss.plugin.storage.${id}.${key}`);
          return raw === null ? fallback : JSON.parse(raw);
        } catch (err) {
          if (String(err?.message || '').startsWith('CAPABILITY_DENIED')) throw err;
          return fallback;
        }
      },
      set(key, value) {
        try {
          cap('storage', '写入插件存储（ctx.storage.set）');
          const area = pluginStorageArea();
          if (!area) return false;
          area.setItem(`boundlss.plugin.storage.${id}.${key}`, JSON.stringify(value));
          return true;
        } catch (err) {
          if (String(err?.message || '').startsWith('CAPABILITY_DENIED')) throw err;
          return false;
        }
      },
      remove(key) {
        try {
          cap('storage', '删除插件存储（ctx.storage.remove）');
          const area = pluginStorageArea();
          if (!area) return;
          area.removeItem(`boundlss.plugin.storage.${id}.${key}`);
        } catch (err) {
          if (String(err?.message || '').startsWith('CAPABILITY_DENIED')) throw err;
          /* ignore */
        }
      },
    },
    fetch: pluginFetchGated,
    http: { fetch: pluginFetchGated },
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
  // 1) Timers first: stop async work before tearing down handlers.
  if (rec.timers && typeof rec.timers.forEach === 'function') {
    for (const handle of Array.from(rec.timers)) clearPluginTimer(rec, handle);
  }
  rec.timers = new Set();
  // 2) Plugin-registered disposers.
  for (let i = rec.disposers.length - 1; i >= 0; i -= 1) {
    try {
      rec.disposers[i]();
    } catch {
      /* ignore */
    }
  }
  rec.disposers = [];
  // 3) Tools, prompts, hooks.
  for (const name of rec.tools.keys()) {
    if (pluginTools.get(name)?.pluginId === rec.id) pluginTools.delete(name);
  }
  rec.tools.clear();
  rec.sections = [];
  rec.hooks = new Map();
  // 4) UI slots + commands.
  clearSlotsForPlugin(pluginPanels, rec.id);
  clearSlotsForPlugin(pluginSettingsCards, rec.id);
  clearSlotsForPlugin(pluginInputActions, rec.id);
  clearSlotsForPlugin(pluginRenderers, rec.id);
  clearSlotsForPlugin(pluginCommands, rec.id);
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
    item.panelCount = 0;
    item.settingsCount = 0;
    item.inputActionCount = 0;
    item.rendererCount = 0;
    item.commandCount = 0;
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
  const countOwned = (map) => Array.from(map.values()).filter((v) => v && v.pluginId === rec.id).length;
  item.panelCount = countOwned(pluginPanels);
  item.settingsCount = countOwned(pluginSettingsCards);
  item.inputActionCount = countOwned(pluginInputActions);
  item.rendererCount = countOwned(pluginRenderers);
  item.commandCount = countOwned(pluginCommands);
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
    meta: {
      id,
      name: item.name || id,
      version: item.version || '',
      entry: item.entry || 'index.js',
      packageName: item.packageName || '',
      manifestVersion: Number(item.manifestVersion) || 1,
      compatMode: item.compatMode || '',
      capabilities: Array.isArray(item.capabilities) ? item.capabilities.slice() : [],
      effectiveCapabilities: Array.isArray(item.effectiveCapabilities) ? item.effectiveCapabilities.slice() : [],
      contributes: item.contributes && typeof item.contributes === 'object' ? item.contributes : {},
      preflight: item.preflight || null,
    },
    status: 'loading',
    module: null,
    ctx: null,
    tools: new Map(),
    sections: [],
    hooks: new Map(),
    disposers: [],
    timers: new Set(),
    slotData: new Map(),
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
    const mod = await runWithPluginScopeAsync(rec, () => importer(url));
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
    await runWithPluginScopeAsync(rec, () => def.apply(ctx, resolved));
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

export function pluginPreflightText(itemOrPreflight) {
  const pf = itemOrPreflight && itemOrPreflight.preflight ? itemOrPreflight.preflight : itemOrPreflight;
  if (!pf || typeof pf !== 'object') return '';
  const errors = Array.isArray(pf.problems) ? pf.problems.filter((p) => p && p.severity === 'error') : [];
  if (!errors.length) return pf.summary || '';
  const missing = errors
    .map((e) => `${e.title || '缺少声明'}${e.missing ? `（${e.missing}）` : ''}`)
    .join('；');
  const reasons = errors.map((e) => e.reason || e.fix || '不满足安装条件').join('；');
  return `缺什么：${missing}。为什么不能装：${reasons}`;
}

export function pluginBlockedReason(item) {
  const reasons = [];
  if (item?.compat?.ok === false) {
    reasons.push(`不兼容：${(item.compat?.unsupported || []).map((u) => `${u.specifier}（${u.reason}）`).join('；')}`);
  }
  if (item?.preflight && item.preflight.installable === false) {
    const text = pluginPreflightText(item.preflight);
    if (text) reasons.push(text);
  }
  return reasons.join('；');
}

// “版本不兼容或其他不兼容”才显示 AI 升级入口：运行时/引擎约束、兼容扫描失败、
// 预检阻断（缺能力/缺入口/非法清单等）或插件加载报错；普通提醒（例如旧版清单兼容模式）不触发。
export function pluginIncompatibilityIssues(item) {
  const out = [];
  const seen = new Set();
  const add = (text) => {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!t) return;
    const key = t.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(t);
  };
  if (item?.error) add(item.error);
  if (item?.compat && item.compat.ok === false) {
    const unsupported = Array.isArray(item.compat.unsupported) ? item.compat.unsupported : [];
    if (unsupported.length) {
      for (const u of unsupported) add(`不兼容 ${u?.specifier || '依赖'}：${u?.reason || '当前运行时未提供'}`);
    } else {
      add('插件依赖与当前运行时不兼容');
    }
  }
  const problems = Array.isArray(item?.preflight?.problems) ? item.preflight.problems : [];
  for (const p of problems) {
    if (!p || p.severity !== 'error') continue;
    add(
      `[${p.code || 'ERROR'}] ${p.title || '不兼容'}${p.missing ? `（缺 ${p.missing}）` : ''}${p.reason ? `：${p.reason}` : ''}${p.fix ? `；建议：${p.fix}` : ''}`,
    );
  }
  if (item?.preflight?.installable === false && !out.length) add(item.preflight.summary || '插件预检未通过');
  if (!out.length && item?.status === 'blocked') add('插件与当前运行时或预检不兼容');
  return out;
}

export function pluginAiUpgradePrompt(plugin, prep = {}) {
  const id = String(plugin?.id || prep.id || '');
  const name = String(plugin?.name || prep.name || id || '插件');
  const version = String(plugin?.version || prep.version || '未知');
  const stage = String(prep.workspaceFolder || '');
  const runtimeVersion = String(prep.runtimeVersion || '1.5.0');
  const issues = [];
  const seen = new Set();
  const add = (text) => {
    const t = String(text || '').trim();
    if (!t || seen.has(t)) return;
    seen.add(t);
    issues.push(t);
  };
  for (const line of pluginIncompatibilityIssues(plugin)) add(`- ${line}`);
  const pf = prep.preflight && typeof prep.preflight === 'object' ? prep.preflight : plugin?.preflight || {};
  const problems = Array.isArray(pf.problems) ? pf.problems : [];
  const warnings = [];
  for (const p of problems) {
    if (!p) continue;
    const line = `- [${p.code || 'INFO'}] ${p.title || '提醒'}${p.missing ? `（缺 ${p.missing}）` : ''}${p.reason ? `：${p.reason}` : ''}${p.fix ? `；建议：${p.fix}` : ''}`;
    if (p.severity === 'error') add(line);
    else warnings.push(line);
  }
  if (!issues.length) add('- 当前插件与平台的兼容性/预检未通过，请检查清单和代码并修复所有阻断问题。');
  const status = String(plugin?.status || '').trim();
  const errorLine = plugin?.error ? `\n- 最近一次错误：${String(plugin.error).replace(/\s+/g, ' ').trim()}` : '';
  const warningsBlock = warnings.length ? `\n\n【已有提醒（非阻断，尽量顺带处理）】\n${warnings.join('\n')}` : '';
  return `你是 boundlss 的插件自动升级代理。请直接在当前工作区（插件升级暂存副本）里修改文件，完成插件升级；不要只给建议。

【插件信息】
- 插件 ID（必须保持不变）：${id}
- 名称：${name}
- 当前版本：${version}
- 当前平台：boundlss ${runtimeVersion} / 插件平台 2.0 / 清单 v2
- 当前工作区（直接在这里读写）：${stage}${status ? `\n- 当前状态：${status}` : ''}${errorLine}

【要解决的不兼容问题】
${issues.join('\n')}${warningsBlock}

【升级要求】
1. 先读取当前工作区内的 plugin.json / package.json、入口文件和相关源码，完整理解现有功能后再修改。
2. 将插件升级为 boundlss 原生清单 v2：在根目录写入/更新 plugin.json，设置 manifestVersion 为 2，id 必须保持 "${id}" 不变，递增 version，并把 engines.boundlss 设置为当前版本可满足的约束（例如 ">=1.2.0"）。
3. capabilities 只能从 tools、prompts、hooks、commands、ui.slot、storage、fs.read、fs.write、http.fetch、shell 中选择；contributes 里声明的 tools、prompts、hooks、commands、panels、settings、inputActions、renderers 必须与代码实际注册的名称一致。hooks 仅支持 tools/post-execute 与 agent/pre-step。
4. 保留原有工具名、提示词、配置字段与核心行为；修复版本/运行时约束不兼容、未知能力、缺少能力声明、缺少入口文件、缺失运行时垫片、加载或语法错误等全部问题。依赖只可使用 boundlss 原生 API 或受支持的 8 个垫片（@deepseek-ai/dsh-tools、@deepseek-ai/schemastery、node:fs、node:path、node:os、node:crypto、node:url、node:perf_hooks），其他依赖必须改写为原生实现。
5. 只在当前工作区内读写文件；不要触碰工作区外的已安装插件目录，不要删除与插件无关的文件。确认无引用的旧版 cordis.patch.yml 与旧版 DSH package.json 依赖可以清理。入口代码必须可正常加载为 ESM（如 export function apply(ctx, config)）。
6. 完成后用中文简要列出修改的文件和修复的不兼容点。不要声称已经安装：boundlss 会在本轮结束后自动预检、备份并升级；如果预检或激活失败会保留旧版本，你可以在本会话继续修正。`;
}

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
      panelCount: 0,
      settingsCount: 0,
      inputActionCount: 0,
      rendererCount: 0,
      commandCount: 0,
      configFields: prev?.configFields || (Array.isArray(pref?.configFields) && pref.configFields.length ? pref.configFields : null),
      config: pref?.config && typeof pref.config === 'object' ? pref.config : prev?.config || {},
      loadedAt: prev?.loadedAt || 0,
    };
    return item;
  });
  state.plugins = nextItems;
  for (const item of state.plugins) {
    const blockedReason = pluginBlockedReason(item);
    if (blockedReason) {
      const rec = runtimePlugins.get(item.id);
      if (rec) deactivateRecord(rec);
      item.status = 'blocked';
      item.error = blockedReason;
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

export async function preflightPluginFromFolder(sourcePath) {
  const raw = await pluginApi('preflight', { source: sourcePath });
  // 后端返回的是插件完整信息，真正的预检结果位于 raw.preflight（{ installable, summary, problems, ... }）。
  // 这里把两层摊平，UI 与安装流程统一读取 installable / summary / problems；兼容只返回扁平结构的旧接口与测试 mock。
  const nested = raw && raw.preflight && typeof raw.preflight === 'object' && !Array.isArray(raw.preflight) ? raw.preflight : null;
  const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (!nested) return base;
  return { ...base, ...nested, sourcePath: raw.sourcePath || nested.sourcePath || sourcePath, installed: raw.installed ?? nested.installed };
}

export async function preparePluginAiUpgrade(id) {
  if (!id) throw new Error('缺少要升级的插件标识');
  return pluginApi('upgrade-workspace', { id });
}

export async function analyzePluginForConvert(sourcePath) {
  return frameworkApi('convert/analyze', { source: sourcePath });
}

export async function convertPluginFromFolder(sourcePath, { install = true, replace = false } = {}) {
  const data = await frameworkApi('convert/run', { source: sourcePath, install: !!install, replace: !!replace });
  if (data && data.installed) {
    const prefs = ensurePrefs();
    const prev = prefs[data.id] || {};
    prefs[data.id] = {
      enabled: true,
      config: prev.config && typeof prev.config === 'object' ? prev.config : {},
    };
    await syncPlugins({ reloadId: data.id });
  }
  return data;
}

export async function upgradePluginFromFolder(id, sourcePath) {
  if (!id) throw new Error('缺少要升级的插件标识');
  const data = await pluginApi('upgrade', { source: sourcePath });
  const prefs = ensurePrefs();
  const prev = prefs[data.id] || {};
  prefs[data.id] = {
    enabled: true,
    config: prev.config && typeof prev.config === 'object' ? prev.config : {},
  };
  await syncPlugins({ reloadId: data.id });
  const rec = runtimePlugins.get(data.id);
  if (rec && rec.status === 'active') return { ...data, rolledBack: false, active: true };
  const item = (state.plugins || []).find((p) => p.id === data.id);
  const reason = rec?.error || item?.error || '新版本激活失败';
  let rollbackError = '';
  try {
    await pluginApi('rollback', { id: data.id, backupId: data.backupId || '' });
  } catch (err) {
    rollbackError = err?.message ? String(err.message) : String(err);
  }
  if (rollbackError) {
    throw new Error(`升级后新版本启动失败：${reason}；自动回滚失败：${rollbackError}`);
  }
  await syncPlugins({ reloadId: data.id });
  return { ...data, rolledBack: true, rollbackReason: reason, active: false };
}

export async function rollbackPluginById(id, backupId = '') {
  if (!id) throw new Error('缺少要回滚的插件标识');
  const data = await pluginApi('rollback', { id, backupId: backupId || '' });
  const prefs = ensurePrefs();
  const prev = prefs[id] || {};
  prefs[id] = { ...prev, enabled: true };
  await syncPlugins({ reloadId: id });
  return data;
}

export async function fetchPluginExamples() {
  const data = await pluginApi('examples', {});
  return Array.isArray(data.examples) ? data.examples : [];
}

export async function installTemplatePlugin({ id = '', title = '' } = {}) {
  const data = await pluginApi('install-template', { id, title });
  const prefs = ensurePrefs();
  const prev = prefs[data.id] || {};
  prefs[data.id] = {
    enabled: true,
    config: prev.config && typeof prev.config === 'object' ? prev.config : {},
  };
  await syncPlugins({ reloadId: data.id });
  return data;
}

export async function installExamplePlugin(exampleId = '') {
  const payload = typeof exampleId === 'string'
    ? (exampleId ? { id: exampleId } : {})
    : exampleId && typeof exampleId === 'object'
      ? exampleId
      : {};
  const data = await pluginApi('install-example', payload);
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
  const blocked = pluginBlockedReason(item);
  if (blocked) {
    item.status = 'blocked';
    item.error = blocked;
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
  const blocked = pluginBlockedReason(item);
  if (blocked) throw new Error(blocked || '插件与当前运行时不兼容');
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
  if (item.enabled && !pluginBlockedReason(item)) {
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

// ---------------------------------------------------------------------------
// UI slots / commands / renderers
// ---------------------------------------------------------------------------

function activeSlotEntries(map) {
  const out = [];
  for (const entry of map.values()) {
    const rec = runtimePlugins.get(entry.pluginId);
    if (!rec || rec.status !== 'active') continue;
    out.push(entry);
  }
  out.sort((a, b) => a.order - b.order || String(a.pluginName).localeCompare(String(b.pluginName)) || String(a.id).localeCompare(String(b.id)));
  return out;
}

export function pluginPanelSlots() {
  return activeSlotEntries(pluginPanels).map((e) => ({ ...e }));
}

export function pluginSettingsSlots() {
  return activeSlotEntries(pluginSettingsCards).map((e) => ({ ...e }));
}

export function pluginInputActionSlots() {
  return activeSlotEntries(pluginInputActions).map((e) => ({ ...e }));
}

export function pluginCommandList() {
  const out = activeSlotEntries(pluginCommands).map((e) => ({ ...e }));
  out.sort((a, b) => a.order - b.order || String(a.name).localeCompare(String(b.name)));
  return out;
}

export function pluginRendererForTool(toolName) {
  const name = String(toolName || '');
  if (!name) return null;
  const list = activeSlotEntries(pluginRenderers).filter((e) => e.tool === name);
  return list.length ? { ...list[0] } : null;
}

export function getPluginSlotData(pluginId, slotId) {
  const rec = runtimePlugins.get(pluginId);
  if (!rec || !rec.slotData) return {};
  return { ...(rec.slotData.get(`${pluginId}:${slotId}`) || {}) };
}

const pluginToolValues = new Map(); // tool event id -> value (for renderer actions after re-render)

export function rememberPluginToolValue(eventId, value) {
  if (!eventId) return;
  pluginToolValues.set(String(eventId), value);
  while (pluginToolValues.size > 120) {
    const first = pluginToolValues.keys().next().value;
    pluginToolValues.delete(first);
  }
}

export function getPluginToolValue(eventId) {
  return pluginToolValues.get(String(eventId || ''));
}

export function renderPluginSlot(kind, pluginId, slotId, view = {}) {
  const map = kind === 'panel' ? pluginPanels : kind === 'settings' ? pluginSettingsCards : kind === 'renderer' ? pluginRenderers : null;
  if (!map) return { ok: false, html: '', error: `未知插槽类型：${kind}` };
  const entry = map.get(`${pluginId}:${slotId}`);
  if (!entry) return { ok: false, html: '', error: `插件插槽不存在：${kind} ${pluginId}:${slotId}` };
  const rec = runtimePlugins.get(pluginId);
  if (!rec || rec.status !== 'active') return { ok: false, html: '', error: '插件未启用或已停用' };
  if (typeof entry.render !== 'function') return { ok: false, html: '', error: '该插槽没有 render 函数' };
  try {
    const data = view.data && typeof view.data === 'object' ? view.data : getPluginSlotData(pluginId, slotId);
    const html = runWithPluginScope(rec, () =>
      entry.render({
        pluginId,
        slotId,
        id: slotId,
        mode: entry.mode,
        data,
        fields: view.fields && typeof view.fields === 'object' ? view.fields : {},
        value: view.value,
        args: view.args,
        toolName: view.toolName || entry.tool || '',
      }),
    );
    return { ok: true, html: typeof html === 'string' ? html : String(html == null ? '' : html), error: '' };
  } catch (err) {
    const message = err?.message ? String(err.message) : String(err);
    console.warn(`[boundlss] 插件 ${pluginId} 的 ${kind} 插槽「${slotId}」渲染异常：`, message);
    return { ok: false, html: '', error: message };
  }
}

function makeSlotView(entry, rec, { fields = {}, data = {}, value, api = {} } = {}) {
  const key = entry.key;
  const notifyUser = (msg, type = 'info') => {
    if (msg && typeof api.toast === 'function') api.toast(String(msg), type);
  };
  const view = {
    pluginId: entry.pluginId,
    slotId: entry.id,
    id: entry.id,
    mode: entry.mode,
    fields: fields && typeof fields === 'object' ? fields : {},
    data: data && typeof data === 'object' ? data : {},
    value,
    toolName: entry.tool || '',
    setData(next) {
      if (!rec.slotData) rec.slotData = new Map();
      const merged = next && typeof next === 'object' ? { ...(rec.slotData.get(key) || {}), ...next } : {};
      rec.slotData.set(key, merged);
      view.data = merged;
      notify();
    },
    setDraft(text) {
      if (typeof api.setDraft === 'function') api.setDraft(String(text == null ? '' : text));
    },
    toast(message, type = 'info') {
      notifyUser(message, type);
    },
  };
  return view;
}

export async function invokePluginSlotAction({ kind, pluginId, slotId, action, fields = {}, value, data, api = {} }) {
  const map = kind === 'panel' ? pluginPanels : kind === 'settings' ? pluginSettingsCards : kind === 'renderer' ? pluginRenderers : null;
  if (!map) throw new Error(`未知插槽类型：${kind}`);
  const entry = map.get(`${pluginId}:${slotId}`);
  if (!entry) throw new Error(`插件插槽不存在：${kind} ${pluginId}:${slotId}`);
  if (entry.mode === 'readonly') throw new Error(`SLOT_READONLY: 插槽「${entry.id}」是只读视图，不接受交互操作`);
  const rec = runtimePlugins.get(pluginId);
  if (!rec || rec.status !== 'active') throw new Error('插件未启用或已停用');
  if (typeof entry.onAction !== 'function') throw new Error(`插槽「${entry.id}」没有注册 onAction`);
  const currentData = data && typeof data === 'object' ? data : getPluginSlotData(pluginId, slotId);
  const view = makeSlotView(entry, rec, { fields, data: currentData, value, api });
  const result = await runWithPluginScopeAsync(rec, () => entry.onAction(action, { fields: view.fields, data: view.data, value, pluginId, slotId, action }, view));
  if (result && typeof result === 'object') {
    if (result.toast && typeof api.toast === 'function') api.toast(String(result.toast), result.toastType || 'success');
    if (result.draft !== undefined && typeof api.setDraft === 'function') api.setDraft(String(result.draft));
  }
  return result;
}

export async function runPluginInputAction(pluginId, actionId, api = {}) {
  const entry = pluginInputActions.get(`${pluginId}:${actionId}`);
  if (!entry) throw new Error(`输入区动作不存在：${pluginId}:${actionId}`);
  const rec = runtimePlugins.get(pluginId);
  if (!rec || rec.status !== 'active') throw new Error('插件未启用或已停用');
  if (typeof entry.run !== 'function') throw new Error('该输入区动作没有注册 run');
  const draft = typeof api.getDraft === 'function' ? String(api.getDraft() || '') : '';
  const view = makeSlotView(entry, rec, { fields: { draft }, api });
  const runCtx = {
    pluginId,
    draft,
    workspace: rec.ctx?.host?.currentWorkspace ? rec.ctx.host.currentWorkspace() : null,
    session: rec.ctx?.host?.currentSession ? rec.ctx.host.currentSession() : null,
    setDraft: view.setDraft,
    toast: view.toast,
  };
  const result = await runWithPluginScopeAsync(rec, () => entry.run(runCtx));
  if (result && typeof result === 'object') {
    if (result.toast && typeof api.toast === 'function') api.toast(String(result.toast), result.toastType || 'success');
    if (result.draft !== undefined && typeof api.setDraft === 'function') api.setDraft(String(result.draft));
  }
  return result;
}

export async function runPluginCommand(name, args = '', api = {}) {
  const key = String(name || '').replace(/^\//, '').trim().toLowerCase();
  const entry = pluginCommands.get(key);
  if (!entry) throw new Error(`插件命令不存在：/${key}`);
  const rec = runtimePlugins.get(entry.pluginId);
  if (!rec || rec.status !== 'active') throw new Error('插件未启用或已停用');
  const runCtx = {
    pluginId: entry.pluginId,
    command: key,
    args: String(args || ''),
    draft: typeof api.getDraft === 'function' ? String(api.getDraft() || '') : '',
    setDraft: (text) => {
      if (typeof api.setDraft === 'function') api.setDraft(String(text == null ? '' : text));
    },
    toast: (msg, type = 'info') => {
      if (msg && typeof api.toast === 'function') api.toast(String(msg), type);
    },
  };
  const result = await runWithPluginScopeAsync(rec, () => entry.run(runCtx.args, runCtx));
  if (result && typeof result === 'object') {
    if (result.toast && typeof api.toast === 'function') api.toast(String(result.toast), result.toastType || 'success');
    if (result.draft !== undefined && typeof api.setDraft === 'function') api.setDraft(String(result.draft));
  }
  return result;
}

export async function executePluginTool(name, args, ctx = {}) {
  const entry = pluginTools.get(name);
  if (!entry) return { ok: false, error: `插件工具不存在：${name}`, modelText: '' };
  const rec = runtimePlugins.get(entry.pluginId);
  if (!rec || rec.status !== 'active') return { ok: false, error: `插件 ${entry.pluginId} 未启用，无法执行工具 ${name}`, modelText: '' };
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
      config: rec.config || {},
      log: rec.ctx?.logger || console,
    };
    const raw = runWithPluginScopeAsync(rec, () => Promise.resolve().then(() => tool.execute(args || {}, execCtx)));
    const value = tool.timeoutMs > 0 ? await withTimeout(raw, tool.timeoutMs, `插件工具 ${tool.name} 执行超时`) : await raw;
    let modelText = '';
    try {
      if (tool.output && typeof tool.output.render === 'function') {
        modelText = blocksToText(await runWithPluginScopeAsync(rec, () => tool.output.render(args || {}, value, execCtx)));
      } else if (typeof tool.render === 'function') {
        modelText = blocksToText(await runWithPluginScopeAsync(rec, () => tool.render(args || {}, value, execCtx)));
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
        pluginName: rec.meta?.name || entry.pluginName || entry.pluginId,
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
      for (const fn of handlers) list.push({ pluginId: rec.id, rec, fn });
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
      const decision = await runWithPluginScopeAsync(hook.rec, () => withTimeout(Promise.resolve(hook.fn(payload, result, dispatch)), 5000, 'post-execute hook 超时'));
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
      const res = await runWithPluginScopeAsync(hook.rec, () =>
        withTimeout(
          Promise.resolve(
            hook.fn(
              { ...payload, messages },
              async () => ({ messages }),
            ),
          ),
          3000,
          'pre-step hook 超时',
        ),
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
  const countOwned = (map, id) => Array.from(map.values()).filter((v) => v && v.pluginId === id).length;
  return Array.from(runtimePlugins.values()).map((r) => ({
    id: r.id,
    status: r.status,
    error: r.error,
    manifestVersion: r.meta?.manifestVersion || 1,
    capabilities: recCapabilities(r),
    tools: Array.from(r.tools.keys()),
    sections: r.sections.length,
    hooks: Array.from(r.hooks.entries()).map(([k, v]) => [k, v.length]),
    panels: countOwned(pluginPanels, r.id),
    settings: countOwned(pluginSettingsCards, r.id),
    inputActions: countOwned(pluginInputActions, r.id),
    renderers: countOwned(pluginRenderers, r.id),
    commands: countOwned(pluginCommands, r.id),
    timers: r.timers ? r.timers.size : 0,
  }));
}

export const PLUGIN_SHIMS = ['@deepseek-ai/dsh-tools', '@deepseek-ai/schemastery', 'node:fs', 'node:path', 'node:os', 'node:crypto', 'node:url', 'node:perf_hooks'];
export const _runtime = { runtime };