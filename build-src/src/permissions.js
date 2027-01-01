// Five-tier permission presets for boundlss.
// Semantics follow DeepSeek Harness permission presets (read-only / workspace-write /
// full-access / experimental auto-review) and add a strict chat-only tier.
// This module is pure: it does not import app state so it can be unit-tested directly.

export const DEFAULT_PERMISSION_MODE = 'workspaceWrite';

// Registered by plugins.js so this module stays free of state/app imports.
let pluginToolPredicate = null;
export function setPluginToolPredicate(fn) {
  pluginToolPredicate = typeof fn === 'function' ? fn : null;
}

export const PERMISSION_MODES = [
  {
    id: 'chat',
    label: '仅对话',
    icon: 'message',
    badge: '',
    desc: '只进行普通对话，不加载任何工具；模型不会读写文件、执行命令或调用 GitHub / 子智能体。',
    foot: '不加载本地工具 · 只基于对话与已有资料回答',
    risk: 'safe',
  },
  {
    id: 'readOnly',
    label: '仅可查看',
    icon: 'eye',
    badge: '',
    desc: '可查看本地文件与目录、搜索内容，并使用 GitHub 与子智能体；写入、修改、删除和执行命令都会被拒绝。',
    foot: '桌面端只读访问 · 写入、删除与命令均会被拦截',
    risk: 'safe',
  },
  {
    id: 'workspaceWrite',
    label: '工作区内修改',
    icon: 'edit',
    badge: '',
    desc: '可在当前工作区文件夹内新建、修改和删除文件；工作区之外的路径和本机命令会被拒绝。',
    foot: '桌面端原生执行 · 写入仅限当前工作区，越界路径会被拒绝',
    risk: 'normal',
  },
  {
    id: 'fullAccess',
    label: '完全权限',
    icon: 'bolt',
    badge: '',
    desc: '可读写本机任意位置的文件并运行 PowerShell 命令；切换时确认一次，之后操作直接执行、不再逐次询问。建议只在信任的任务中使用。',
    foot: '桌面端本机直接执行 · 不受工作区限制，操作前不逐次确认',
    risk: 'danger',
    confirmTitle: '确认启用完全权限？',
    confirmMessage:
      '完全权限不受工作区限制：模型可以读写本机任意文件并执行 PowerShell 命令，操作前不会逐次弹窗确认，可能修改或删除重要文件、运行外部程序。请仅在信任当前任务时启用。',
    confirmLabel: '启用完全权限',
  },
  {
    id: 'autoReview',
    label: '自动审查',
    icon: 'shieldCheck',
    badge: 'EXP',
    desc: '具备完全权限，但每次工具调用前都会由当前模型复查；复查未通过或失败时调用不会执行，并会额外消耗 token。',
    foot: '桌面端本机直接执行 · 每次工具调用前由当前模型审查',
    risk: 'danger',
    confirmTitle: '确认启用自动审查（实验）？',
    confirmMessage:
      '自动审查不使用沙箱：模型以完全权限运行，每次工具调用前由与当前会话相同的模型审查目标、范围与效果。审查拒绝或失败的调用不会执行，但实验性审查可能误放行或误拒绝，并会消耗额外 token。',
    confirmLabel: '启用自动审查',
  },
];

const PERMISSION_MAP = new Map(PERMISSION_MODES.map((m) => [m.id, m]));

const ALIASES = {
  readonly: 'readOnly',
  'read-only': 'readOnly',
  'workspace-write': 'workspaceWrite',
  workspacwrite: 'workspaceWrite',
  'danger-full-access': 'fullAccess',
  fullaccess: 'fullAccess',
  'full-access': 'fullAccess',
  auto: 'autoReview',
  autoreview: 'autoReview',
  'auto-review': 'autoReview',
  chatonly: 'chat',
  'chat-only': 'chat',
};

/** Normalize any persisted/user value; returns `fallback` (which may be '') when unknown. */
export function normalizePermissionMode(value, fallback = DEFAULT_PERMISSION_MODE) {
  const raw = String(value ?? '').trim();
  if (!raw) return fallback;
  if (PERMISSION_MAP.has(raw)) return raw;
  const alias = ALIASES[raw.toLowerCase()];
  if (alias && PERMISSION_MAP.has(alias)) return alias;
  return fallback;
}

export function isPermissionMode(value) {
  return PERMISSION_MAP.has(String(value ?? '').trim());
}

export function permissionInfo(mode) {
  return PERMISSION_MAP.get(normalizePermissionMode(mode)) || PERMISSION_MAP.get(DEFAULT_PERMISSION_MODE);
}

/** Modes that may be stored as the default for future sessions (auto-review stays per-session). */
export function defaultablePermissionModes() {
  return PERMISSION_MODES.filter((m) => m.id !== 'autoReview');
}

export function isDefaultablePermissionMode(mode) {
  const id = normalizePermissionMode(mode, '');
  return !!id && id !== 'autoReview' && PERMISSION_MAP.has(id);
}

/** Capability matrix that drives both tool exposure and runtime enforcement. */
export function permissionCapabilities(mode) {
  switch (normalizePermissionMode(mode)) {
    case 'chat':
      return { github: false, subagents: false, fsRead: false, fsWrite: false, fsWriteScope: 'none', command: false, autoReview: false };
    case 'readOnly':
      return { github: true, subagents: true, fsRead: true, fsWrite: false, fsWriteScope: 'none', command: false, autoReview: false };
    case 'fullAccess':
      return { github: true, subagents: true, fsRead: true, fsWrite: true, fsWriteScope: 'any', command: true, autoReview: false };
    case 'autoReview':
      return { github: true, subagents: true, fsRead: true, fsWrite: true, fsWriteScope: 'any', command: true, autoReview: true };
    case 'workspaceWrite':
    default:
      return { github: true, subagents: true, fsRead: true, fsWrite: true, fsWriteScope: 'workspace', command: false, autoReview: false };
  }
}

export function isLocalFsTool(name) {
  return /^fs_(list|read|search|write|edit|delete)$/.test(String(name || ''));
}

export function isLocalWriteTool(name) {
  return /^fs_(write|edit|delete)$/.test(String(name || ''));
}

export function isBrowserTool(name) {
  return String(name || '') === 'browser';
}

// Browser actions that only observe pages; readOnly may use these.
export function isBrowserReadOnlyAction(action) {
  return ['open', 'read', 'screenshot', 'wait', 'scroll', 'back', 'forward', 'reload', 'close'].includes(String(action || '').trim().toLowerCase());
}

export function isComputerTool(name) {
  return String(name || '') === 'computer';
}

// Desktop actions that only observe windows; readOnly may use these.
export function isComputerReadOnlyAction(action) {
  return ['list_apps', 'list_windows', 'state', 'screenshot', 'close'].includes(String(action || '').trim().toLowerCase());
}

export function isDiagnoseTool(name) {
  return String(name || '') === 'diagnose';
}

export function isPolyglotTool(name) {
  return String(name || '') === 'polyglot';
}

export function isSkillKnowledgeTool(name) {
  return [
    'skill',
    'skill_list',
    'skill_read',
    'skill_search',
    'skill_doctor',
    'ui_hig_search',
    'web_guidance_search',
    'ui_contrast_check',
    'ui_color_tokens_lint',
    'ui_a11y_lint',
  ].includes(String(name || ''));
}

export function isKnowledgeAutomationTool(name) {
  return ['memory', 'session_search', 'plan_canvas', 'cron', 'document_convert', 'solver', 'writing_voice_stats', 'http_fetch', 'transcribe_audio', 'daily_brief'].includes(String(name || ''));
}

export function isKnowledgeReadOnlyAction(name, action) {
  const a = String(action || '').trim().toLowerCase();
  switch (String(name || '')) {
    case 'memory':
      return !a || a === 'list' || a === 'snapshot';
    case 'plan_canvas':
      return !a || a === 'list' || a === 'get' || a === 'pending';
    case 'cron':
      return !a || a === 'list' || a === 'preflight';
    case 'document_convert':
      return !a || a === 'status';
    case 'session_search':
    case 'solver':
    case 'writing_voice_stats':
    case 'http_fetch':
      return true;
    case 'transcribe_audio':
    case 'daily_brief':
      return !a || a === 'status';
    default:
      return true;
  }
}

// Every tool executed by the native Rust ToolHost (filesystem, command, browser, computer, diagnose, polyglot, skills, design checks).
export function isNativeLocalTool(name) {
  return isLocalFsTool(name) || String(name || '') === 'run_command' || isBrowserTool(name) || isComputerTool(name) || isDiagnoseTool(name) || isPolyglotTool(name) || isSkillKnowledgeTool(name) || isKnowledgeAutomationTool(name);
}

export function isAbsoluteLocalPath(p) {
  const s = String(p || '').trim();
  return /^[A-Za-z]:[\\/]/.test(s) || /^\\\\[^\\]+\\[^\\]+/.test(s) || /^\//.test(s);
}

function normalizePathForCompare(p) {
  let s = String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  // Windows drive/UNC paths compare case-insensitively; keep POSIX semantics otherwise.
  if (/^[A-Za-z]:/.test(s) || /^\/\//.test(s)) s = s.toLowerCase();
  return s;
}

export function isPathInsideWorkspace(root, target) {
  const r = normalizePathForCompare(root);
  const t = normalizePathForCompare(target);
  if (!r || !t) return false;
  if (t === r) return true;
  return t.startsWith(r.endsWith('/') ? r : `${r}/`);
}

export function resolveToolTargetPath(rawPath, workspaceFolder) {
  const p = String(rawPath || '').trim();
  if (!p) return '';
  if (isAbsoluteLocalPath(p)) return p;
  const root = String(workspaceFolder || '').trim();
  if (!root) return '';
  const cleaned = root.replace(/[\\/]+$/, '');
  const sep = cleaned.includes('\\') || /^[A-Za-z]:/.test(cleaned) ? '\\' : '/';
  return `${cleaned}${sep}${p.replace(/^[\\/]+/, '')}`;
}

/**
 * Policy check shared by main agent, subagents and tests. Execution still re-checks in
 * the native bridge (canonical path + reparse point walk) so this is not the only guard.
 */
export function checkToolPermission(mode, toolName, args = {}, workspaceFolder = '') {
  const cur = normalizePermissionMode(mode);
  const info = permissionInfo(cur);
  const caps = permissionCapabilities(cur);
  const name = String(toolName || '');
  const deny = (message, code = 'PERMISSION_DENIED') => ({ allowed: false, code, message, mode: cur, label: info.label });

  if (name.startsWith('github_')) {
    if (!caps.github) return deny(`当前权限「${info.label}」不允许调用外部工具。`);
    return { allowed: true, mode: cur };
  }
  if (name === 'spawn_subagent' || name === 'spawn_subagents') {
    if (!caps.subagents) return deny(`当前权限「${info.label}」不允许派发子智能体。`);
    return { allowed: true, mode: cur };
  }
  if (/^fs_(list|read|search)$/.test(name)) {
    if (!caps.fsRead) return deny(`当前权限「${info.label}」不允许调用工具；请切换到「仅可查看」或更高权限。`);
    return { allowed: true, mode: cur };
  }
  if (isLocalWriteTool(name)) {
    if (!caps.fsWrite) {
      return deny(`当前权限「${info.label}」禁止修改文件；请切换到「工作区内修改」或更高权限。`);
    }
    if (caps.fsWriteScope === 'workspace') {
      const root = String(workspaceFolder || '').trim();
      if (!root) {
        return deny('当前权限「工作区内修改」需要先在当前工作区设置本地文件夹；也可以切换到「完全权限」。', 'WORKSPACE_REQUIRED');
      }
      const rawPath = args && typeof args === 'object' ? args.path : '';
      if (!String(rawPath || '').trim()) {
        return deny('缺少要修改的文件路径（path）。', 'INVALID_ARGS');
      }
      const target = resolveToolTargetPath(rawPath, root);
      if (!target || !isPathInsideWorkspace(root, target) || /(^|[\\/])\.\.([\\/]|$)/.test(target)) {
        return deny(`当前权限「工作区内修改」只能修改工作区「${root}」内的文件；目标路径不在工作区内。`, 'WORKSPACE_SCOPE_DENIED');
      }
      if (normalizePathForCompare(target) === normalizePathForCompare(root)) {
        return deny('当前权限「工作区内修改」不能直接修改或删除工作区根目录本身。', 'WORKSPACE_SCOPE_DENIED');
      }
    }
    return { allowed: true, mode: cur };
  }
  if (name === 'run_command') {
    if (!caps.command) {
      return deny(`当前权限「${info.label}」不允许执行本机命令；请切换到「完全权限」或「自动审查」。`);
    }
    return { allowed: true, mode: cur };
  }
  if (name === 'browser') {
    if (!caps.fsRead) {
      return deny(`当前权限「${info.label}」不允许使用无头浏览器；请切换到「仅可查看」或更高权限。`);
    }
    const action = String(args && typeof args === 'object' ? args.action : '').trim().toLowerCase();
    if (!isBrowserReadOnlyAction(action) && !caps.fsWrite) {
      return deny(`当前权限「${info.label}」只允许无头浏览器的只读操作（open / read / screenshot / wait 等）；点击、输入、按键、选择和执行脚本需要「工作区内修改」或更高权限。`);
    }
    return { allowed: true, mode: cur };
  }
  if (isComputerTool(name)) {
    if (!caps.fsRead) {
      return deny(`当前权限「${info.label}」不允许使用电脑操作；请切换到「仅可查看」或更高权限。`);
    }
    const action = String(args && typeof args === 'object' ? args.action : '').trim().toLowerCase();
    if (!isComputerReadOnlyAction(action) && !caps.fsWrite) {
      return deny(`当前权限「${info.label}」只允许电脑操作的只读动作（list_apps / list_windows / state / screenshot）；激活窗口、点击、输入、按键、设置值、滚动和拖动需要「工作区内修改」或更高权限。`);
    }
    return { allowed: true, mode: cur };
  }
  if (isDiagnoseTool(name)) {
    if (!caps.fsRead) {
      return deny(`当前权限「${info.label}」不允许使用诊断工具；请切换到「仅可查看」或更高权限。`);
    }
    const command = String(args && typeof args === 'object' ? args.command || '' : '').trim();
    const action = String(args && typeof args === 'object' ? args.action || '' : '').trim().toLowerCase();
    if (command && !caps.command) {
      return deny(`当前权限「${info.label}」不允许运行复现/测试命令；diagnose 仅可做静态基线，运行命令请切换到「完全权限」或「自动审查」。`);
    }
    if (action && action !== 'baseline' && action !== 'verify') {
      return deny('diagnose 仅支持 baseline / verify 动作。', 'INVALID_ARGS');
    }
    return { allowed: true, mode: cur };
  }
  if (isPolyglotTool(name)) {
    if (!caps.fsRead) {
      return deny(`当前权限「${info.label}」不允许使用多语言运行时工具；请切换到「仅可查看」或更高权限。`);
    }
    const action = String(args && typeof args === 'object' ? args.action || '' : '').trim().toLowerCase();
    if (!['detect', 'analyze', 'run', 'troubleshoot'].includes(action)) {
      return deny('polyglot 仅支持 detect / analyze / run / troubleshoot 动作。', 'INVALID_ARGS');
    }
    const task = String(args && typeof args === 'object' ? args.task || '' : '').trim().toLowerCase();
    if (task && !['install', 'build', 'run', 'test', 'lint'].includes(task)) {
      return deny('polyglot 的 task 仅支持 install / build / run / test / lint。', 'INVALID_ARGS');
    }
    const command = String(args && typeof args === 'object' ? args.command || '' : '').trim();
    const needsCommand = action === 'run' || (action === 'troubleshoot' && (command || task));
    if (needsCommand && !caps.command) {
      return deny(`当前权限「${info.label}」不允许运行项目命令；polyglot 仅可做运行时检测、项目分析与静态排障，运行/执行类动作请切换到「完全权限」或「自动审查」。`);
    }
    return { allowed: true, mode: cur };
  }
  if (isKnowledgeAutomationTool(name)) {
    if (!caps.fsRead) {
      return deny(`当前权限「${info.label}」不允许使用记忆、计划画布或本地能力包；请切换到「仅可查看」或更高权限。`);
    }
    const action = String(args && typeof args === 'object' ? args.action || '' : '').trim().toLowerCase();
    if (isKnowledgeReadOnlyAction(name, action)) return { allowed: true, mode: cur };
    if (!caps.fsWrite) {
      return deny(`当前权限「${info.label}」只能读取记忆/计划/定时任务或查看能力状态；写入、修改、审批、运行定时任务等动作需要「工作区内修改」或更高权限。`);
    }
    if (caps.fsWriteScope === 'workspace' && !String(workspaceFolder || '').trim() && !['memory', 'plan_canvas', 'cron', 'transcribe_audio', 'daily_brief'].includes(name)) {
      return deny('当前权限「工作区内修改」需要先在当前工作区设置本地文件夹；也可以切换到「完全权限」。', 'WORKSPACE_REQUIRED');
    }
    return { allowed: true, mode: cur };
  }
  if (isSkillKnowledgeTool(name)) {
    if (!caps.fsRead) {
      return deny(`当前权限「${info.label}」不允许读取内置技能/知识库或运行设计检查；请切换到「仅可查看」或更高权限。`);
    }
    const action = String(args && typeof args === 'object' ? args.action || '' : '').trim().toLowerCase();
    if (name === 'ui_a11y_lint' || name === 'ui_color_tokens_lint' || (name === 'skill' && (action === 'a11y' || action === 'tokens'))) {
      const target = String(args && typeof args === 'object' ? args.path || '' : '').trim();
      if (caps.fsWriteScope === 'workspace' && target && isAbsoluteLocalPath(target) && !isPathInsideWorkspace(workspaceFolder || '', target)) {
        return deny(`当前权限「${info.label}」只能读取工作区「${workspaceFolder}」内的文件；请改传工作区内的相对路径或复制文本到 content 参数。`, 'WORKSPACE_SCOPE_DENIED');
      }
    }
    return { allowed: true, mode: cur };
  }
  if (/^mcp\./i.test(name)) {
    if (!caps.fsRead) {
      return deny(`当前权限「${info.label}」不允许调用 MCP 工具；请切换到「仅可查看」或更高权限。`);
    }
    return { allowed: true, mode: cur, mcp: true };
  }
  if (pluginToolPredicate && pluginToolPredicate(name)) {
    if (!caps.fsRead) {
      return deny(`当前权限「${info.label}」不允许调用插件工具；请切换到「仅可查看」或更高权限。`);
    }
    return { allowed: true, mode: cur, plugin: true };
  }
  return { allowed: true, mode: cur };
}