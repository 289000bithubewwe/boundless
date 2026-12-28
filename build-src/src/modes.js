// Conversation modes for boundlss.
// Keeps the original office/code presets and adds DeepSeek-Harness-style presets
// (standard / chat / PTC / minimal / creative) with real tool & prompt behaviour.

export const DEFAULT_CHAT_MODE = 'office';

export const CHAT_MODES = [
  {
    id: 'office',
    label: '日常办公',
    icon: 'book',
    desc: '处理文档、资料整理、写作与日常问答，适合大多数任务。',
    prompt:
      '当前模式：日常办公。回答清晰、结构分明、可直接使用：先给结论或可执行方案，再补充必要解释；避免空泛与冗余。',
  },
  {
    id: 'code',
    label: '代码开发',
    icon: 'code',
    desc: '面向代码阅读、调试、实现与项目排查，适合编程和工程任务。',
    prompt:
      '当前模式：代码开发。偏重工程严谨性：给出可运行代码/命令时说明前置条件、边界情况与风险；涉及文件改动时给出明确路径与差异要点；不编造未经验证的 API 或版本号。',
  },
  {
    id: 'standard',
    label: '标准模式',
    icon: 'layers',
    desc: '处理代码、文件和资料，按需使用检索、编辑和终端等工具。',
    prompt:
      '当前模式：标准模式。处理代码、文件和资料，适合大多数任务；根据当前权限按需使用检索、文件与终端等工具，先理解目标再动手，修改文件前确认路径与影响范围。',
  },
  {
    id: 'chat',
    label: '聊天模式',
    icon: 'message',
    desc: '纯对话问答，可按需检索 GitHub；不读写文件、不运行命令。',
    prompt:
      '当前模式：聊天模式。专注对话式问答与资料整理；不要读写本地文件、不要执行本机命令、也不要派发子智能体。需要外部资料时，仅在当前权限与设置允许时使用 GitHub 检索，并如实说明无法联网核实的部分。',
    caps: { github: true, subagents: false, fsRead: false, fsWrite: false, command: false },
  },
  {
    id: 'ptc',
    label: 'PTC 模式',
    icon: 'gitFork',
    desc: '包含标准模式全部能力，更适合批量调用工具并汇总结果。',
    prompt:
      '当前模式：PTC 模式。具备标准模式的全部能力，并优先面向批量任务：先拆分并规划工具调用，能并行时用 spawn_subagents 并行检索或处理，再对多份结果做筛选、整理、去重、统计与汇总，最终输出结构化结论，避免堆砌原始工具输出。',
  },
  {
    id: 'minimal',
    label: '极简模式',
    icon: 'compress',
    desc: '只留读取与终端等基础工具，回答精简并优先压缩上下文。',
    prompt:
      '当前模式：极简模式。仅保留最精简的提示与基础能力：可读取本地文本文件，权限允许时可运行本机命令；不主动调用 GitHub 或子智能体。回答尽量直接简短，减少铺垫与重复；上下文压缩会优先启用，适合测试和对比模型的基础表现。',
    caps: { github: false, subagents: false, fsRead: true, fsWrite: false, command: true, alwaysCompress: true },
  },
  {
    id: 'creative',
    label: '创造模式',
    icon: 'palette',
    desc: '用对话定制 boundlss：编写技能、修改界面与功能。',
    prompt:
      '当前模式：创造模式。用对话帮助用户定制 boundlss：可以编写或修改工作区内的代码与技能提示词、调整界面与功能，或组合工具和提示词形成新的工作流程；动手前先确认目标与边界，交付可运行结果、改动位置与简短使用说明。',
  },
];

const CHAT_MODE_MAP = new Map(CHAT_MODES.map((m) => [m.id, m]));

const MODE_CAPS_DEFAULT = {
  github: true,
  subagents: true,
  fsRead: true,
  fsWrite: true,
  command: true,
  alwaysCompress: false,
};

const MODE_ALIASES = {
  daily: 'office',
  office: 'office',
  code: 'code',
  standard: 'standard',
  default: 'standard',
  chat: 'chat',
  web: 'chat',
  ptc: 'ptc',
  'programmatic-tool-calling': 'ptc',
  minimal: 'minimal',
  creative: 'creative',
  customizer: 'creative',
};

export function normalizeChatMode(value, fallback = DEFAULT_CHAT_MODE) {
  const raw = String(value ?? '').trim();
  if (!raw) return fallback;
  if (CHAT_MODE_MAP.has(raw)) return raw;
  const alias = MODE_ALIASES[raw.toLowerCase()];
  return alias && CHAT_MODE_MAP.has(alias) ? alias : fallback;
}

export function isChatMode(value) {
  return CHAT_MODE_MAP.has(String(value ?? '').trim());
}

export function modeInfo(mode) {
  return CHAT_MODE_MAP.get(normalizeChatMode(mode)) || CHAT_MODE_MAP.get(DEFAULT_CHAT_MODE);
}

export function chatModePrompt(mode) {
  return modeInfo(mode).prompt;
}

/** Mode-level capability switches (further combined with the permission tier). */
export function chatModeCapabilities(mode) {
  return { ...MODE_CAPS_DEFAULT, ...(modeInfo(mode).caps || {}) };
}

export function isToolAllowedInChatMode(mode, toolName) {
  const caps = chatModeCapabilities(mode);
  const name = String(toolName || '');
  if (name.startsWith('github_')) return caps.github;
  if (name === 'spawn_subagent' || name === 'spawn_subagents') return caps.subagents;
  if (/^fs_(list|read|search)$/.test(name)) return caps.fsRead;
  if (/^fs_(write|edit|delete)$/.test(name)) return caps.fsWrite;
  if (name === 'run_command') return caps.command;
  if (name === 'browser') return caps.fsRead;
  if (name === 'computer') return caps.fsRead;
  if (name === 'diagnose') return caps.fsRead;
  if (name === 'polyglot') return caps.fsRead;
  return true;
}