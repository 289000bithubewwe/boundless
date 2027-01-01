import { runtime } from './bridge.js';
import { clampBgBubbleTint, clampBgDialogTint, clampBgIntensity, DEFAULT_BG_BUBBLE_TINT, DEFAULT_BG_COLOR, DEFAULT_BG_DIALOG_TINT, DEFAULT_BG_INTENSITY, normalizeBgColor } from './theme.js';
import {
  DEFAULT_PERMISSION_MODE,
  normalizePermissionMode,
  isDefaultablePermissionMode,
  permissionCapabilities,
} from './permissions.js';
import { DEFAULT_CHAT_MODE, normalizeChatMode } from './modes.js';

export const APP_NAME = 'boundlss';
export const APP_VERSION = '1.5.0';
export const MAX_STEPS = 8;
export const MAX_SUBAGENT_STEPS = 6;

export const PROVIDERS = {
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    badge: 'DS',
    color: '#4D6BFE',
    baseUrl: 'https://api.deepseek.com',
    consoleUrl: 'https://platform.deepseek.com/api_keys',
    keyHint: 'sk-...',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    modelLabels: { 'deepseek-chat': 'V3 通用对话', 'deepseek-reasoner': 'R1 深度思考' },
    contextWindow: 65536,
    note: '官方 API，支持工具调用与深度思考',
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    badge: 'OR',
    color: '#6366F1',
    baseUrl: 'https://openrouter.ai/api/v1',
    consoleUrl: 'https://openrouter.ai/settings/keys',
    keyHint: 'sk-or-...',
    models: ['deepseek/deepseek-chat', 'deepseek/deepseek-r1', 'anthropic/claude-sonnet-4.5', 'openai/gpt-4.1-mini', 'openai/gpt-5-mini', 'google/gemini-2.5-flash', 'qwen/qwen3-coder', 'x-ai/grok-4'],
    modelLabels: {
      'deepseek/deepseek-chat': 'DeepSeek V3 通用',
      'deepseek/deepseek-r1': 'DeepSeek R1 推理',
      'anthropic/claude-sonnet-4.5': 'Claude Sonnet 4.5',
      'openai/gpt-4.1-mini': 'GPT-4.1 mini',
      'openai/gpt-5-mini': 'GPT-5 mini',
      'google/gemini-2.5-flash': 'Gemini 2.5 Flash',
      'qwen/qwen3-coder': 'Qwen3 Coder',
      'x-ai/grok-4': 'Grok 4',
    },
    contextWindow: 131072,
    note: '一个 Key 调用多家模型，按量计费',
  },
  siliconflow: {
    id: 'siliconflow',
    name: '硅基流动',
    badge: 'SF',
    color: '#7C3AED',
    baseUrl: 'https://api.siliconflow.cn/v1',
    consoleUrl: 'https://cloud.siliconflow.cn/account/ak',
    keyHint: 'sk-...',
    models: ['deepseek-ai/DeepSeek-V3', 'deepseek-ai/DeepSeek-R1', 'Qwen/Qwen2.5-72B-Instruct', 'Qwen/Qwen3-235B-A22B', 'moonshotai/Kimi-K2-Instruct'],
    modelLabels: {
      'deepseek-ai/DeepSeek-V3': 'DeepSeek V3',
      'deepseek-ai/DeepSeek-R1': 'DeepSeek R1 推理',
      'Qwen/Qwen2.5-72B-Instruct': 'Qwen2.5 72B',
      'Qwen/Qwen3-235B-A22B': 'Qwen3 235B',
      'moonshotai/Kimi-K2-Instruct': 'Kimi K2',
    },
    contextWindow: 65536,
    note: '国内直连，聚合多种开源模型',
  },
  moonshot: {
    id: 'moonshot',
    name: 'Moonshot / Kimi',
    badge: 'KM',
    color: '#111827',
    baseUrl: 'https://api.moonshot.cn/v1',
    consoleUrl: 'https://platform.moonshot.cn/console/api-keys',
    keyHint: 'sk-...',
    models: ['kimi-k2-0905-preview', 'kimi-latest', 'moonshot-v1-128k', 'moonshot-v1-32k', 'moonshot-v1-8k'],
    modelLabels: {
      'kimi-k2-0905-preview': 'Kimi K2 0905 预览',
      'kimi-latest': 'Kimi 最新通用版',
      'moonshot-v1-128k': 'Moonshot v1 128K 长文',
      'moonshot-v1-32k': 'Moonshot v1 32K',
      'moonshot-v1-8k': 'Moonshot v1 8K 轻量',
    },
    contextWindow: 131072,
    note: 'Kimi 系列模型，长上下文',
  },
  zhipu: {
    id: 'zhipu',
    name: '智谱 GLM',
    badge: 'GL',
    color: '#2563EB',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    consoleUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
    keyHint: '...',
    models: ['glm-4.6', 'glm-4.5', 'glm-4.5-air', 'glm-4-plus'],
    modelLabels: {
      'glm-4.6': 'GLM-4.6 旗舰',
      'glm-4.5': 'GLM-4.5 通用',
      'glm-4.5-air': 'GLM-4.5 Air 轻量',
      'glm-4-plus': 'GLM-4 Plus',
    },
    contextWindow: 131072,
    note: 'GLM 系列，工具调用友好',
  },
  dashscope: {
    id: 'dashscope',
    name: '阿里云百炼',
    badge: 'QW',
    color: '#FF6A00',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    consoleUrl: 'https://bailian.console.aliyun.com/',
    keyHint: 'sk-...',
    models: ['qwen-max', 'qwen-plus', 'qwen-turbo', 'qwen3-coder-plus', 'qwen-long', 'qwq-plus'],
    modelLabels: {
      'qwen-max': 'Qwen Max 旗舰',
      'qwen-plus': 'Qwen Plus 均衡',
      'qwen-turbo': 'Qwen Turbo 快速',
      'qwen3-coder-plus': 'Qwen3 Coder Plus',
      'qwen-long': 'Qwen Long 长文档',
      'qwq-plus': 'QwQ Plus 推理',
    },
    contextWindow: 131072,
    note: '通义千问兼容模式接口',
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    badge: 'OA',
    color: '#10A37F',
    baseUrl: 'https://api.openai.com/v1',
    consoleUrl: 'https://platform.openai.com/api-keys',
    keyHint: 'sk-...',
    models: ['gpt-5', 'gpt-5-mini', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'o4-mini'],
    modelLabels: {
      'gpt-5': 'GPT-5 旗舰',
      'gpt-5-mini': 'GPT-5 mini',
      'gpt-4.1': 'GPT-4.1',
      'gpt-4.1-mini': 'GPT-4.1 mini',
      'gpt-4o': 'GPT-4o 多模态',
      'o4-mini': 'o4-mini 推理',
    },
    contextWindow: 131072,
    note: '需要可访问 api.openai.com 的网络环境',
  },
  volcengine: {
    id: 'volcengine',
    name: '火山引擎 · 豆包',
    badge: 'DB',
    color: '#3370FF',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    consoleUrl: 'https://console.volcengine.com/ark',
    keyHint: '火山方舟 API Key',
    models: ['doubao-seed-1-6-250615', 'doubao-1-5-pro-32k-250115', 'doubao-1-5-lite-32k-250115', 'deepseek-v3-250324'],
    modelLabels: {
      'doubao-seed-1-6-250615': '豆包 Seed 1.6',
      'doubao-1-5-pro-32k-250115': '豆包 1.5 Pro 32K',
      'doubao-1-5-lite-32k-250115': '豆包 1.5 Lite 32K',
      'deepseek-v3-250324': 'DeepSeek V3',
    },
    contextWindow: 131072,
    note: 'OpenAI 兼容；也可填写推理接入点 ID（ep-…）',
  },
  hunyuan: {
    id: 'hunyuan',
    name: '腾讯混元',
    badge: 'HY',
    color: '#0052D9',
    baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    consoleUrl: 'https://console.cloud.tencent.com/hunyuan/api-key',
    keyHint: 'sk-...',
    models: ['hunyuan-turbos-latest', 'hunyuan-t1-latest', 'hunyuan-large', 'hunyuan-standard'],
    modelLabels: {
      'hunyuan-turbos-latest': '混元 Turbo S 最新',
      'hunyuan-t1-latest': '混元 T1 深度思考',
      'hunyuan-large': '混元 Large',
      'hunyuan-standard': '混元 Standard',
    },
    contextWindow: 131072,
    note: '腾讯混元 OpenAI 兼容接口',
  },
  qianfan: {
    id: 'qianfan',
    name: '百度千帆',
    badge: 'QF',
    color: '#2932E1',
    baseUrl: 'https://qianfan.baidubce.com/v2',
    consoleUrl: 'https://console.bce.baidu.com/qianfan/ais/console/apiKey',
    keyHint: 'bce-v3/...',
    models: ['ernie-4.5-turbo-128k', 'ernie-4.5-turbo-vl-32k', 'ernie-x1-turbo-32k', 'ernie-speed-128k'],
    modelLabels: {
      'ernie-4.5-turbo-128k': '文心 4.5 Turbo 128K',
      'ernie-4.5-turbo-vl-32k': '文心 4.5 多模态 32K',
      'ernie-x1-turbo-32k': '文心 X1 Turbo 推理',
      'ernie-speed-128k': '文心 Speed 128K',
    },
    contextWindow: 131072,
    note: '百度智能云千帆 v2 兼容接口',
  },
  minimax: {
    id: 'minimax',
    name: 'MiniMax',
    badge: 'MM',
    color: '#E73562',
    baseUrl: 'https://api.minimaxi.com/v1',
    consoleUrl: 'https://platform.minimaxi.com/user-center/basic-information/interface-key',
    keyHint: 'eyJ...',
    models: ['MiniMax-M2', 'MiniMax-Text-01', 'abab6.5s-chat'],
    modelLabels: {
      'MiniMax-M2': 'MiniMax M2 推理',
      'MiniMax-Text-01': 'Text-01 长文本',
      'abab6.5s-chat': 'abab6.5s 通用',
    },
    contextWindow: 131072,
    note: 'MiniMax 开放平台兼容接口',
  },
  stepfun: {
    id: 'stepfun',
    name: '阶跃星辰',
    badge: 'ST',
    color: '#6D28D9',
    baseUrl: 'https://api.stepfun.com/v1',
    consoleUrl: 'https://platform.stepfun.com/interface-key',
    keyHint: 'sk-...',
    models: ['step-3', 'step-2-16k', 'step-1-8k', 'step-1-flash'],
    modelLabels: {
      'step-3': 'Step 3 旗舰',
      'step-2-16k': 'Step 2 16K',
      'step-1-8k': 'Step 1 8K',
      'step-1-flash': 'Step 1 Flash 轻量',
    },
    contextWindow: 131072,
    note: '阶跃星辰多模态与推理模型',
  },
  spark: {
    id: 'spark',
    name: '讯飞星火',
    badge: 'XF',
    color: '#1677FF',
    baseUrl: 'https://spark-api-open.xf-yun.com/v1',
    consoleUrl: 'https://console.xfyun.cn/services/cbm',
    keyHint: 'APIKey:APISecret',
    models: ['4.0Ultra', 'generalv3.5', 'generalv3', 'lite'],
    modelLabels: {
      '4.0Ultra': '星火 4.0 Ultra',
      'generalv3.5': '星火 3.5',
      'generalv3': '星火 3.0',
      'lite': '星火 Lite 轻量',
    },
    contextWindow: 131072,
    note: 'Key 格式为 APIKey:APISecret',
  },
  xai: {
    id: 'xai',
    name: 'xAI Grok',
    badge: 'XA',
    color: '#111827',
    baseUrl: 'https://api.x.ai/v1',
    consoleUrl: 'https://console.x.ai/',
    keyHint: 'xai-...',
    models: ['grok-4', 'grok-3', 'grok-3-mini', 'grok-code-fast-1'],
    modelLabels: {
      'grok-4': 'Grok 4 旗舰',
      'grok-3': 'Grok 3',
      'grok-3-mini': 'Grok 3 mini',
      'grok-code-fast-1': 'Grok Code Fast',
    },
    contextWindow: 131072,
    note: 'xAI 官方 OpenAI 兼容接口',
  },
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    badge: 'GM',
    color: '#4285F4',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    consoleUrl: 'https://aistudio.google.com/apikey',
    keyHint: 'AIza...',
    models: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'],
    modelLabels: {
      'gemini-2.5-pro': 'Gemini 2.5 Pro',
      'gemini-2.5-flash': 'Gemini 2.5 Flash',
      'gemini-2.5-flash-lite': 'Gemini 2.5 Flash Lite',
      'gemini-2.0-flash': 'Gemini 2.0 Flash',
    },
    contextWindow: 131072,
    note: 'Google AI Studio 的 OpenAI 兼容端点',
  },
  groq: {
    id: 'groq',
    name: 'Groq',
    badge: 'GQ',
    color: '#F55036',
    baseUrl: 'https://api.groq.com/openai/v1',
    consoleUrl: 'https://console.groq.com/keys',
    keyHint: 'gsk_...',
    models: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'openai/gpt-oss-120b', 'qwen/qwen3-32b'],
    modelLabels: {
      'llama-3.3-70b-versatile': 'Llama 3.3 70B',
      'llama-3.1-8b-instant': 'Llama 3.1 8B 极速',
      'openai/gpt-oss-120b': 'GPT-OSS 120B',
      'qwen/qwen3-32b': 'Qwen3 32B',
    },
    contextWindow: 131072,
    note: '超高速推理，OpenAI 兼容',
  },
  mistral: {
    id: 'mistral',
    name: 'Mistral AI',
    badge: 'MS',
    color: '#FF7000',
    baseUrl: 'https://api.mistral.ai/v1',
    consoleUrl: 'https://console.mistral.ai/api-keys/',
    keyHint: '...',
    models: ['mistral-large-latest', 'mistral-medium-latest', 'mistral-small-latest', 'codestral-latest'],
    modelLabels: {
      'mistral-large-latest': 'Mistral Large 旗舰',
      'mistral-medium-latest': 'Mistral Medium',
      'mistral-small-latest': 'Mistral Small 轻量',
      'codestral-latest': 'Codestral 代码',
    },
    contextWindow: 131072,
    note: 'Mistral 官方 OpenAI 兼容接口',
  },
  together: {
    id: 'together',
    name: 'Together AI',
    badge: 'TG',
    color: '#0F6FFF',
    baseUrl: 'https://api.together.xyz/v1',
    consoleUrl: 'https://api.together.ai/settings/api-keys',
    keyHint: '...',
    models: ['meta-llama/Llama-3.3-70B-Instruct-Turbo', 'deepseek-ai/DeepSeek-R1', 'Qwen/Qwen2.5-72B-Instruct-Turbo', 'mistralai/Mixtral-8x7B-Instruct-v0.1'],
    modelLabels: {
      'meta-llama/Llama-3.3-70B-Instruct-Turbo': 'Llama 3.3 70B Turbo',
      'deepseek-ai/DeepSeek-R1': 'DeepSeek R1 推理',
      'Qwen/Qwen2.5-72B-Instruct-Turbo': 'Qwen2.5 72B Turbo',
      'mistralai/Mixtral-8x7B-Instruct-v0.1': 'Mixtral 8x7B',
    },
    contextWindow: 131072,
    note: '托管开源模型聚合，OpenAI 兼容',
  },
  fireworks: {
    id: 'fireworks',
    name: 'Fireworks AI',
    badge: 'FW',
    color: '#7C3AED',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    consoleUrl: 'https://fireworks.ai/account/api-keys',
    keyHint: 'fw_...',
    models: ['accounts/fireworks/models/deepseek-r1', 'accounts/fireworks/models/llama-v3p3-70b-instruct', 'accounts/fireworks/models/qwen3-235b-a22b'],
    modelLabels: {
      'accounts/fireworks/models/deepseek-r1': 'DeepSeek R1',
      'accounts/fireworks/models/llama-v3p3-70b-instruct': 'Llama 3.3 70B',
      'accounts/fireworks/models/qwen3-235b-a22b': 'Qwen3 235B',
    },
    contextWindow: 131072,
    note: 'Fireworks 高速推理 API',
  },
  nvidia: {
    id: 'nvidia',
    name: 'NVIDIA NIM',
    badge: 'NV',
    color: '#76B900',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    consoleUrl: 'https://build.nvidia.com/settings/api-keys',
    keyHint: 'nvapi-...',
    models: ['deepseek-ai/deepseek-r1', 'meta/llama-3.3-70b-instruct', 'qwen/qwen2.5-coder-32b-instruct'],
    modelLabels: {
      'deepseek-ai/deepseek-r1': 'DeepSeek R1',
      'meta/llama-3.3-70b-instruct': 'Llama 3.3 70B',
      'qwen/qwen2.5-coder-32b-instruct': 'Qwen2.5 Coder 32B',
    },
    contextWindow: 131072,
    note: 'NVIDIA 托管模型 OpenAI 兼容接口',
  },
  'github-models': {
    id: 'github-models',
    name: 'GitHub Models',
    badge: 'GH',
    color: '#24292F',
    baseUrl: 'https://models.github.ai/inference',
    consoleUrl: 'https://github.com/settings/tokens',
    keyHint: 'github_pat_...',
    models: ['openai/gpt-4.1', 'openai/gpt-4o', 'meta/Llama-3.3-70B-Instruct', 'deepseek/DeepSeek-R1'],
    modelLabels: {
      'openai/gpt-4.1': 'GPT-4.1',
      'openai/gpt-4o': 'GPT-4o',
      'meta/Llama-3.3-70B-Instruct': 'Llama 3.3 70B',
      'deepseek/DeepSeek-R1': 'DeepSeek R1',
    },
    contextWindow: 131072,
    note: '使用 GitHub Token 调用，OpenAI 兼容',
  },
  custom: {
    id: 'custom',
    name: '自定义兼容接口',
    badge: 'API',
    color: '#0EA5E9',
    baseUrl: '',
    consoleUrl: '',
    keyHint: 'sk-...',
    models: [],
    modelLabels: {},
    contextWindow: 65536,
    note: '经本机代理转发到任意 HTTPS OpenAI 兼容接口',
    localOnly: true,
  },
};

export const WORKBENCH_PROVIDER_IDS = ['deepseek', 'openrouter', 'siliconflow', 'moonshot', 'zhipu', 'dashscope', 'openai'];

export const CONTEXT_OPTIONS = [
  { label: '32K', value: 32768 },
  { label: '64K', value: 65536 },
  { label: '128K', value: 131072 },
  { label: '200K', value: 200000 },
  { label: '256K', value: 262144 },
];

export function mergeSkillCatalog(items) {
  if (!Array.isArray(items)) return 0;
  let added = 0;
  const haveIds = new Set(state.skills.map((s) => s.id));
  const haveCmds = new Set(state.skills.map((s) => s.command));
  for (const x of items) {
    if (!x || !x.command || !x.name) continue;
    const rec = {
      id: String(x.id || uid('skill')),
      name: String(x.name).slice(0, 60),
      command: normalizeCommand(x.command),
      description: String(x.description || '').slice(0, 300),
      prompt: String(x.prompt || '').slice(0, 4000),
      enabled: x.enabled !== false,
      builtin: true,
      icon: String(x.icon || 'sparkles'),
      pack: String(x.pack || ''),
      source: String(x.source || 'bundled'),
      path: String(x.path || ''),
      offline: x.offline === true,
      prerequisite: x.prerequisite && typeof x.prerequisite === 'object' ? x.prerequisite : null,
    };
    if (!rec.command) continue;
    const existing = state.skills.find((s) => s.id === rec.id || s.command === rec.command);
    if (existing) {
      Object.assign(existing, {
        description: rec.description || existing.description,
        prompt: rec.prompt || existing.prompt,
        pack: rec.pack || existing.pack,
        source: rec.source || existing.source,
        path: rec.path || existing.path,
        offline: rec.offline,
        prerequisite: rec.prerequisite || existing.prerequisite || null,
      });
      haveIds.add(existing.id);
      haveCmds.add(existing.command);
      continue;
    }
    if (!haveIds.has(rec.id) && !haveCmds.has(rec.command)) {
      state.skills.push(rec);
      haveIds.add(rec.id);
      haveCmds.add(rec.command);
      added += 1;
    }
  }
  return added;
}

export const BUILTIN_SKILLS = [
  {
    id: 'skill_review',
    name: '代码审查',
    command: 'review',
    description: '从正确性、边界条件、安全性、可维护性审查代码',
    prompt: '请从正确性、边界条件、安全性、可维护性与测试覆盖五个维度审查我提供的代码或方案。按严重级别（阻断 / 重要 / 建议）列出问题，每条给出原因与可执行的修改建议；如信息不足，先指出还需要哪些上下文。',
    enabled: true,
    builtin: true,
    icon: 'code',
  },
  {
    id: 'skill_research',
    name: '深度调研',
    command: 'research',
    description: '拆解问题、检索 GitHub 证据并输出结构化结论',
    prompt: '请先明确调研范围与关键问题，再给出证据充分的结论。涉及开源项目、工具或最新生态时，调用 GitHub 工具检索核实并引用仓库全名与链接，不要编造数据。最终输出：摘要、关键发现、对比（可用表格）、风险与局限、参考链接。',
    enabled: true,
    builtin: true,
    icon: 'search',
  },
  {
    id: 'skill_plan',
    name: '方案拆解',
    command: 'plan',
    description: '把目标拆成可执行步骤、里程碑与验收标准',
    prompt: '请把我的目标拆解为可执行方案：先给一句话结论，再列出分阶段步骤（含依赖、产出、验收标准）、关键风险与应对、可选的更轻替代路径。优先最小可行路径，避免空泛表述。',
    enabled: true,
    builtin: true,
    icon: 'list',
  },
  {
    id: 'skill_summary',
    name: '要点提炼',
    command: 'summary',
    description: '提炼核心观点、关键事实与行动项',
    prompt: '请提炼输入内容的核心结论、关键事实/数据、可执行行动项和仍存疑的问题。删除重复与铺垫，不编造未出现的信息；输出尽量精炼，便于快速阅读。',
    enabled: true,
    builtin: true,
    icon: 'compress',
  },
  {
    id: 'skill_rewrite',
    name: '精准改写',
    command: 'rewrite',
    description: '不改原意，优化结构、语气与可读性',
    prompt: '请在不改变原意与关键事实的前提下改写内容，使结构更清晰、表达更自然、语气更专业。先给出改写后的完整版本，再用 2–4 条说明关键修改。',
    enabled: true,
    builtin: true,
    icon: 'edit',
  },
  {
    id: 'skill_weekly',
    name: '周报整理',
    command: 'weekly',
    description: '把零散记录整理成结构化周报',
    prompt: '请把以下零散记录整理成一份周报，包含：本周完成、关键进展与数据、问题与风险、下周计划。语言简洁、结果导向，不编造未提供的工作内容。',
    enabled: false,
    builtin: true,
    icon: 'calendar',
  },
  {
    id: 'skill_browser_operator',
    name: '浏览器操作',
    command: 'browser',
    description: '用 Rust 原生浏览器读取页面快照、点击输入并截图',
    prompt: '请使用内置 Rust 原生浏览器工具 browser 完成我的网页任务。先 open 打开目标网址并读取快照；点击、输入、选择优先使用快照里的元素引用（如 e3），页面变化后先重新 read 再操作；需要留证时使用 screenshot；不要编造未读取到的页面内容，结束时 close 释放浏览器。如果当前权限或插件开关不允许，请直接说明需要切换到哪个权限或到插件页开启。',
    enabled: true,
    builtin: true,
    icon: 'globe',
  },
  {
    id: 'skill_computer_operator',
    name: '电脑操作',
    command: 'computer',
    description: '用 Rust 原生桌面控制枚举窗口、截图并操作键鼠',
    prompt: '请使用内置 Rust 原生电脑操作工具 computer 完成我的桌面任务。先用 list_apps / list_windows 找到目标窗口，再用 state 读取控件树和引用（e1/e2…）；坐标统一按目标窗口归一化 0-1000，有 ref 时优先点 ref 的 center；每次关键操作后调用一次 state 或 screenshot 观察结果再继续；Chromium/Electron/游戏自绘界面子控件不完整时，结合 screenshot 用坐标操作。不要操作无关窗口；如果权限或开关不允许，请直接说明。',
    enabled: true,
    builtin: true,
    icon: 'monitor',
  },
  {
    id: 'skill_diagnose_fix',
    name: '诊断修复',
    command: 'bugfix',
    description: '用 Rust 诊断基线复现失败、定位根因并回归复验',
    prompt: '请按代码故障诊断修复流程处理这个问题：1）先用 diagnose（action=baseline，command 填失败测试或复现命令）建立故障基线，保留退出码、输出与指纹；2）阅读相关代码，沿执行路径找到第一个有证据的分叉并确定根因；3）修改前确认影响面，用 fs_edit / fs_write 做根因级修复，不要吞错、放宽断言或只改表象；4）用同一入口 re-run，调用 diagnose（action=verify，baseline_fingerprint 填基线指纹）复验并补充回归测试；5）交付说明决定性证据、根因、改动与验证结果。运行复现命令需要「完全权限」或「自动审查」。',
    enabled: true,
    builtin: true,
    icon: 'pulse',
  },
  {
    id: 'skill_polyglot_runtime',
    name: '多语言运行时',
    command: 'polyglot',
    description: '用 Rust 底层运行时检测工具链、分析主流语言项目、运行命令并排查报错',
    prompt: '请使用内置 Rust 原生多语言运行时工具 polyglot 处理这个开发任务：1）先 action=detect 查看本机已安装的运行时与版本（Node/Python/Java/.NET/C/C++/Go/Ruby/PHP/Rust 等）；2）用 action=analyze（cwd 填项目目录）识别项目主语言、框架、入口与 install/build/run/test/lint 推荐命令；3）需要验证时用 action=run，优先传 task（install/build/run/test/lint），由工具自动选择该语言的包管理器与命令；4）失败或遇到报错时用 action=troubleshoot（可带 command 或 error 文本）获取分类、原因与修复建议，再据此定位并修复；5）如实转述退出码、stdout/stderr 与缺失工具链提示，不要编造命令或运行结果。detect/analyze/静态排障在「仅可查看」可用；执行安装、构建、运行、测试命令需要「完全权限」或「自动审查」。',
    enabled: true,
    builtin: true,
    icon: 'layers',
  },
];

export const BUILTIN_QUICK_TASKS = [
  {
    id: 'task_radar',
    title: 'GitHub 项目雷达',
    badge: '调研',
    icon: 'github',
    desc: '搜索近期热门 AI Agent 开源项目，横向对比并给出选型建议。',
    prompt: '请调用 GitHub 工具搜索近期热门的 AI Agent 开源项目，挑选 5 个有代表性的仓库，读取必要信息后从定位、活跃度、上手难度、生态与风险五个维度做对比，最后给出不同场景下的选型建议，并附上仓库链接。',
  },
  {
    id: 'task_parallel',
    title: '并行调研一个主题',
    badge: '子智能体',
    icon: 'bot',
    desc: '拆成 3 个独立子任务，派发子智能体并行调研后汇总简报。',
    prompt: '请并行调研「MCP（Model Context Protocol）生态现状」：先拆成 3 个互不重叠的子任务（热门开源项目、典型应用场景、风险与局限），分别派发给 3 个子智能体并允许它们使用 GitHub 工具，最后整合为一份带来源链接的简报，注明哪些结论来自子智能体。',
  },
  {
    id: 'task_repo',
    title: '仓库深读',
    badge: 'GitHub',
    icon: 'repo',
    desc: '读取仓库详情与 README，输出定位、亮点、风险与上手路径。',
    prompt: '请帮我深读一个 GitHub 仓库：先用一句话向我确认仓库名（owner/repo），然后调用 GitHub 工具读取仓库详情与 README，输出：项目定位、核心能力、技术特点、活跃度与维护风险、适合谁用、快速上手步骤。',
  },
  {
    id: 'task_review',
    title: '方案评审',
    badge: '思考',
    icon: 'target',
    desc: '从目标、约束、风险、替代方案四个角度评审方案。',
    prompt: '请从目标是否清晰、关键约束、主要风险、更优替代方案四个角度评审我的方案，指出最值得先验证的假设，并给出明确的「建议 / 修改后推进 / 不建议」结论。我的方案是：\n\n',
  },
];

export const HERO_SUGGESTIONS = [
  { label: 'GitHub 热门 AI 项目', icon: 'github', text: '请调用 GitHub 工具找几个近期热门的 AI Agent 开源项目，比较它们的特点并给出选型建议。' },
  { label: '并行调研一个主题', icon: 'bot', text: '请把「MCP 生态现状」拆成 3 个子任务，派发给 3 个子智能体并行调研（可使用 GitHub 工具），最后汇总成一份带来源的简报。' },
  { label: '评审我的方案', icon: 'target', text: '请从目标、约束、风险、替代方案四个角度评审我的方案：\n\n' },
  { label: '整理本周周报', icon: 'calendar', text: '请把以下零散记录整理成一份结构清晰的周报：\n\n' },
];

export const STRATEGY_LABELS = { auto: '自动压缩', manual: '手动压缩' };

export function uid(prefix = 'id') {
  const rand = Math.random().toString(36).slice(2, 9);
  const time = Date.now().toString(36).slice(-5);
  return `${prefix}_${time}${rand}`;
}

export function nowMs() {
  return Date.now();
}

export function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

export function getProvider(id) {
  return PROVIDERS[id] || PROVIDERS.deepseek;
}

export function availableProviderIds() {
  if (runtime.local) return Object.keys(PROVIDERS);
  return [...WORKBENCH_PROVIDER_IDS];
}

export function modelLabelFor(providerId, modelId) {
  const p = getProvider(providerId);
  return (p.modelLabels && p.modelLabels[modelId]) || '';
}

export const REASONING_LEVELS = [
  { value: 'auto', label: '自动', desc: '不发送推理强度参数，由模型默认决定' },
  { value: 'low', label: 'Low', desc: '更快、更省 token，适合简单问答' },
  { value: 'medium', label: 'Medium', desc: '速度与质量均衡' },
  { value: 'high', label: 'Ultra', desc: '深度推理，适合复杂任务（发送 high）' },
];

export function normalizeReasoningEffort(value) {
  return ['low', 'medium', 'high'].includes(value) ? value : 'auto';
}

export function reasoningLabel(value) {
  const v = normalizeReasoningEffort(value);
  return (REASONING_LEVELS.find((x) => x.value === v) || REASONING_LEVELS[0]).label;
}

export function settingsCatalogKey(settings) {
  const s = settings || {};
  const provider = s.provider || 'deepseek';
  const p = getProvider(provider);
  const base = String(s.baseUrl || (provider === 'custom' ? '' : p.baseUrl) || '').trim().replace(/\/+$/, '');
  return `${provider}|${base}`;
}

export function normalizeModelCatalog(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    let id = '';
    let created = 0;
    if (typeof item === 'string') {
      id = item.trim().replace(/^models\//i, '');
    } else if (item && typeof item === 'object') {
      id = String(item.id || item.name || item.model || '').trim().replace(/^models\//i, '');
      const c = Number(item.created || item.createdAt || 0);
      if (Number.isFinite(c) && c > 0) {
        if (c > 1e12) created = c;
        else if (c > 1e8) created = c * 1000;
      }
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(created ? { id, created } : { id });
    if (out.length >= 300) break;
  }
  return out;
}

// DeepSeek 官方 /models 只返回调用别名，不返回 release 日期；这里按官方文档映射到带版本的实际模型名。
const MODEL_VERSION_META = {
  'deepseek-flash': { name: 'DeepSeek V4.1 Flash', code: 'DeepSeek-V4.1-Flash', version: '1214' },
  'deepseek-v4-pro': { name: 'DeepSeek V4 Pro', code: 'DeepSeek-V4-Pro', version: '0813' },
};

function modelVersionMeta(modelId) {
  const key = String(modelId || '').trim().replace(/^models\//i, '').replace(/^.*\//, '').toLowerCase();
  return MODEL_VERSION_META[key] || null;
}

const MODEL_BRAND_WORDS = {
  deepseek: 'DeepSeek', gpt: 'GPT', chatgpt: 'ChatGPT', openai: 'OpenAI', claude: 'Claude', anthropic: 'Anthropic',
  gemini: 'Gemini', google: 'Google', qwen: 'Qwen', qwq: 'QwQ', glm: 'GLM', zhipu: 'GLM', kimi: 'Kimi', moonshot: 'Moonshot',
  doubao: 'Doubao', seed: 'Seed', llama: 'Llama', mistral: 'Mistral', grok: 'Grok', ernie: 'ERNIE', hunyuan: 'Hunyuan',
  minimax: 'MiniMax', step: 'Step', spark: 'Spark', nemotron: 'Nemotron', sonnet: 'Sonnet', opus: 'Opus', haiku: 'Haiku',
  pro: 'Pro', flash: 'Flash', turbo: 'Turbo', lite: 'Lite', plus: 'Plus', max: 'Max', mini: 'Mini', air: 'Air',
  reasoner: 'Reasoner', chat: 'Chat', instruct: 'Instruct', preview: 'Preview', code: 'Code', coder: 'Coder',
  vision: 'Vision', thinking: 'Thinking', latest: 'Latest', free: 'Free', omni: 'Omni', audio: 'Audio',
  realtime: 'Realtime', distil: 'Distil', instruct4: 'Instruct', long: 'Long', fast: 'Fast',
};

export function humanizeModelId(modelId) {
  let raw = String(modelId || '').trim().replace(/^models\//i, '');
  if (!raw) return '';
  if (/[\u4e00-\u9fff]/.test(raw)) return raw;
  const slash = raw.lastIndexOf('/');
  if (slash >= 0) raw = raw.slice(slash + 1);
  // 版本日期单独作为徽标展示，模型名中不再重复日期片段。
  const dated = /(?:[-_](?:20\d{2}[-_]?)?\d{2}[-_]?\d{2})$/.exec(raw);
  if (dated && modelDateBadge(raw)) raw = raw.slice(0, dated.index);
  const parts = raw.split(/[-_]+/).filter(Boolean);
  if (!parts.length) return raw;
  return parts
    .map((part) => {
      const low = part.toLowerCase();
      if (MODEL_BRAND_WORDS[low]) return MODEL_BRAND_WORDS[low];
      if (/^\d/.test(part)) return part;
      if (/^[A-Z0-9.]+$/.test(part) && part.length <= 5) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

export function modelDisplayName(providerId, modelId) {
  const id = String(modelId || '').trim().replace(/^models\//i, '');
  if (!id) return '';
  const meta = modelVersionMeta(id);
  if (meta) return meta.name;
  // 预设里带明确中文名且不含英文模型号的，沿用预设标签；其余统一美化模型 ID。
  const preset = modelLabelFor(providerId, id);
  if (preset && /[\u4e00-\u9fff]/.test(preset) && !/[A-Za-z]/.test(preset)) return preset;
  return humanizeModelId(id) || preset || id;
}

// 模型菜单主行使用官方带连字符的版本名，例如 DeepSeek-V4.1-Flash。
export function modelMenuName(providerId, modelId) {
  const meta = modelVersionMeta(modelId);
  if (meta) return meta.code;
  return modelDisplayName(providerId, modelId);
}

export function modelDateBadge(entry) {
  const id = typeof entry === 'string' ? entry : entry?.id || '';
  const meta = modelVersionMeta(id);
  if (meta) return meta.version;
  const created = typeof entry === 'object' ? Number(entry?.created) || 0 : 0;
  if (created > 0) {
    const d = new Date(created);
    if (!Number.isNaN(d.getTime())) return `${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  }
  const s = String(id || '');
  // 完整日期：20250807 / 2025-08-07（gpt-4o-20250807、claude-sonnet-4-20250514 等）
  let m = s.match(/(?:^|[-_])(20\d{2})[-_]?(\d{2})[-_]?(\d{2})(?:$|[-_])/);
  if (m) {
    const mo = Number(m[2]);
    const day = Number(m[3]);
    if (mo >= 1 && mo <= 12 && day >= 1 && day <= 31) return `${m[2]}${m[3]}`;
  }
  // 6 位短日期：YYMMDD（deepseek-v3-250324）
  m = s.match(/(?:^|[-_])(\d{2})(\d{2})(\d{2})(?:$|[-_])/);
  if (m) {
    const mo = Number(m[2]);
    const day = Number(m[3]);
    if (mo >= 1 && mo <= 12 && day >= 1 && day <= 31) return `${m[2]}${m[3]}`;
  }
  // 4 位短日期：MMDD（如 deepseek-v3.1-1214）
  m = s.match(/(?:^|[-_])(\d{2})(\d{2})(?:$|[-_])/);
  if (m) {
    const mo = Number(m[1]);
    const day = Number(m[2]);
    if (mo >= 1 && mo <= 12 && day >= 1 && day <= 31) return `${m[1]}${m[2]}`;
  }
  return '';
}

export function isChatModelId(id) {
  const s = String(id || '').toLowerCase();
  if (!s) return false;
  return !/(embed|embedding|whisper|tts|dall-?e|gpt-image|image-?gen|text-to-image|moderation|rerank|bge-|m3e|flux|stable-?diffusion|sora|veo|imagen|music|voice|speech|transcribe|realtime|audio|asr|ocr|similarity)/.test(s);
}

function initialSettings() {
  return {
    provider: 'deepseek',
    model: 'deepseek-chat',
    apiKey: '',
    baseUrl: PROVIDERS.deepseek.baseUrl,
    apiStatus: 'unconfigured',
    apiMessage: '',
    apiLatency: null,
    lastTestAt: null,
    githubToken: '',
    temperature: 0.7,
    maxTokens: 4096,
    contextWindow: 65536,
    autoCompress: true,
    compressThreshold: 0.72,
    keepRecentMessages: 6,
    enableGitHub: true,
    enableSubagents: true,
    enableBrowser: true,
    enableComputer: true,
    enableDiagnoseFix: true,
    enableSkills: true,
    evidenceGate: true,
    defaultPermissionMode: DEFAULT_PERMISSION_MODE,
    maxSubagents: 3,
    maxSubagentDepth: 1,
    subagentModel: '',
    responseStyle: 'auto',
    customSystemPrompt: '',
    rememberKeys: false,
    reasoningEffort: 'auto',
    bgColor: DEFAULT_BG_COLOR,
    bgIntensity: DEFAULT_BG_INTENSITY,
    bgDialogTint: DEFAULT_BG_DIALOG_TINT,
    bgBubbleTint: DEFAULT_BG_BUBBLE_TINT,
    modelCatalog: [],
    modelCatalogAt: 0,
    modelCatalogKey: '',
  };
}

export function createWorkspace(name = '默认工作区', description = '通用任务与日常问答', folderPath = '') {
  const t = nowMs();
  const path = String(folderPath || '').trim().slice(0, 500);
  const folderName = path ? path.split(/[\\/]/).filter(Boolean).pop() || path : '';
  return {
    id: uid('ws'),
    name,
    description,
    instructions: '',
    files: [],
    folderName,
    folderPath: path,
    createdAt: t,
    updatedAt: t,
  };
}

export function normalizeMessageQuote(q) {
  if (!q || typeof q !== 'object') return null;
  const text = String(q.text || '').replace(/\r\n?/g, '\n').trim();
  if (!text) return null;
  const role = q.role === 'user' ? 'user' : 'assistant';
  return {
    id: String(q.id || '').slice(0, 80),
    role,
    author: String(q.author || (role === 'user' ? '你' : 'boundlss')).slice(0, 40),
    text: text.slice(0, 2000),
    createdAt: Number(q.createdAt) || nowMs(),
  };
}

export function createSession({ workspaceId, title = '新会话', mode = DEFAULT_CHAT_MODE, tools = null, permissionMode = null, activate = true } = {}) {
  const t = nowMs();
  const s = state.settings;
  const session = {
    id: uid('s'),
    workspaceId: workspaceId || state.activeWorkspaceId,
    title,
    mode: normalizeChatMode(mode),
    permissionMode: normalizePermissionMode(permissionMode || state.heroPermissionMode || s.defaultPermissionMode || DEFAULT_PERMISSION_MODE),
    tools: tools || { github: s.enableGitHub, subagents: s.enableSubagents },
    messages: [],
    draft: '',
    draftMode: '',
    quote: null,
    pinnedContext: [],
    goal: null,
    planCanvasId: '',
    planCanvasTitle: '',
    usage: { prompt: 0, completion: 0, requests: 0 },
    titleEdited: title !== '新会话',
    archived: false,
    archivedAt: 0,
    createdAt: t,
    updatedAt: t,
  };
  state.sessions[session.id] = session;
  if (activate) {
    state.activeSessionId = session.id;
    state.view = 'chat';
  }
  touchWorkspace(session.workspaceId);
  return session;
}

export function touchSession(id) {
  const s = state.sessions[id];
  if (s) s.updatedAt = nowMs();
}

export function touchWorkspace(id) {
  const w = state.workspaces.find((x) => x.id === id);
  if (w) w.updatedAt = nowMs();
}

export function getActiveSession() {
  return state.activeSessionId ? state.sessions[state.activeSessionId] || null : null;
}

export function getActiveWorkspace() {
  return state.workspaces.find((w) => w.id === state.activeWorkspaceId) || state.workspaces[0];
}

export function getWorkspaceForSession(session) {
  return state.workspaces.find((w) => w.id === session?.workspaceId) || getActiveWorkspace();
}

export function sessionsForWorkspace(workspaceId) {
  return Object.values(state.sessions)
    .filter((s) => s.workspaceId === workspaceId && !s.archived)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function allSessionsSorted() {
  return Object.values(state.sessions).sort((a, b) => b.updatedAt - a.updatedAt);
}

export function archivedSessionsSorted() {
  return Object.values(state.sessions)
    .filter((s) => s && s.archived)
    .sort((a, b) => (Number(b.archivedAt) || b.updatedAt || 0) - (Number(a.archivedAt) || a.updatedAt || 0));
}

export function archivedSessionCount() {
  return Object.values(state.sessions).reduce((n, s) => n + (s && s.archived ? 1 : 0), 0);
}

export function archiveSession(id) {
  const s = state.sessions[id];
  if (!s || s.archived) return false;
  const t = nowMs();
  s.archived = true;
  s.archivedAt = t;
  s.updatedAt = t;
  if (state.activeSessionId === id) {
    state.activeSessionId = null;
    if (state.view === 'chat') state.view = 'home';
  }
  return true;
}

export function unarchiveSession(id) {
  const s = state.sessions[id];
  if (!s || !s.archived) return false;
  s.archived = false;
  s.archivedAt = 0;
  s.updatedAt = nowMs();
  if (!state.expandedWorkspaceIds.includes(s.workspaceId)) state.expandedWorkspaceIds.push(s.workspaceId);
  return true;
}

export function setActiveSession(id) {
  if (!state.sessions[id]) return;
  state.activeSessionId = id;
  state.view = 'chat';
  const s = state.sessions[id];
  if (s?.workspaceId) {
    state.activeWorkspaceId = s.workspaceId;
    if (!state.expandedWorkspaceIds.includes(s.workspaceId)) state.expandedWorkspaceIds.push(s.workspaceId);
  }
  state.ui.inspectorTab = 'overview';
}

export function deleteSession(id) {
  const s = state.sessions[id];
  if (!s) return;
  delete state.sessions[id];
  if (state.activeSessionId === id) {
    state.activeSessionId = null;
    state.view = 'home';
  }
}

export function deleteWorkspace(id) {
  if (state.workspaces.length <= 1) return false;
  state.workspaces = state.workspaces.filter((w) => w.id !== id);
  for (const s of Object.values(state.sessions)) {
    if (s.workspaceId === id) delete state.sessions[s.id];
  }
  state.subagents = state.subagents.filter((r) => r.standalone || r.parentWorkspaceId !== id);
  if (state.activeWorkspaceId === id) {
    state.activeWorkspaceId = state.workspaces[0].id;
    state.activeSessionId = null;
    state.view = 'home';
  }
  return true;
}

export function getSessionPermissionMode(session) {
  if (session) {
    return normalizePermissionMode(session.permissionMode || state.settings.defaultPermissionMode || DEFAULT_PERMISSION_MODE);
  }
  return normalizePermissionMode(state.heroPermissionMode || state.settings.defaultPermissionMode || DEFAULT_PERMISSION_MODE);
}

export function activeGithubEnabled() {
  const s = getActiveSession();
  const caps = permissionCapabilities(getSessionPermissionMode(s));
  if (!caps.github) return false;
  if (s) return !!(s.tools && s.tools.github && state.settings.enableGitHub);
  return !!(state.heroTools.github && state.settings.enableGitHub);
}

export function activeSubagentsEnabled() {
  const s = getActiveSession();
  const caps = permissionCapabilities(getSessionPermissionMode(s));
  if (!caps.subagents) return false;
  if (s) return !!(s.tools && s.tools.subagents && state.settings.enableSubagents);
  return !!(state.heroTools.subagents && state.settings.enableSubagents);
}

export function createInitialState() {
  const ws = createWorkspace();
  return {
    view: 'home',
    activeWorkspaceId: ws.id,
    activeSessionId: null,
    expandedWorkspaceIds: [ws.id],
    workspaces: [ws],
    sessions: {},
    skills: clone(BUILTIN_SKILLS),
    quickTasks: clone(BUILTIN_QUICK_TASKS),
    subagents: [],
    plugins: [],
    pluginPrefs: {},
    github: {
      query: '',
      sort: 'best-match',
      results: null,
      total: 0,
      loading: false,
      error: '',
      errorKind: '',
      rate: null,
      page: 1,
    },
    settings: initialSettings(),
    usageTotals: { prompt: 0, completion: 0, requests: 0, compressions: 0 },
    heroDraft: '',
    heroComposerMode: '',
    heroTools: { github: true, subagents: true },
    heroPermissionMode: null,
    heroMode: DEFAULT_CHAT_MODE,
    ui: {
      sidebarOpen: false,
      sidebarCollapsed: false,
      inspectorOpen: false,
      heroWsOpen: false,
      modeMenuOpen: false,
      composerPlusOpen: false,
      composerPlusSurface: 'chat',
      permissionMenuOpen: false,
      modelMenu: { open: false, view: 'main', from: 'main' },
      modelCatalogLoading: false,
      modelCatalogError: '',
      inspectorTab: 'overview',
      modal: null,
      settingsTab: 'model',
      slash: { open: false, index: 0 },
      sessionSearch: '',
      archiveQuery: '',
      scrollAway: false,
      flashAction: null,
      repoDetail: null,
      lastGithubFocus: null,
      workspaceEditId: null,
      subagentDetailId: null,
      pluginsLoading: false,
      pluginsLoaded: false,
      pluginsError: '',
      pluginsDir: '',
      runCenter: {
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
      },
    },
    drafts: {
      settings: null,
      workspace: null,
      workspaceNew: { name: '', description: '' },
      skill: null,
      quickTask: null,
      subagent: { role: '', task: '', context: '', useGithub: true },
      pluginInstall: null,
      pluginConfig: null,
      pluginScan: null,
      rename: null,
      confirm: null,
      importText: '',
      exportText: null,
    },
    generating: {
      active: false,
      sessionId: null,
      messageId: null,
      abort: null,
      phase: '',
      bySession: {},
    },
    bootedAt: nowMs(),
  };
}

export const state = createInitialState();

function syncGeneratingFields() {
  if (!state.generating || typeof state.generating !== 'object') {
    state.generating = { active: false, sessionId: null, messageId: null, abort: null, phase: '', bySession: {} };
  }
  if (!state.generating.bySession || typeof state.generating.bySession !== 'object') state.generating.bySession = {};
  const runs = Object.values(state.generating.bySession).filter(Boolean);
  const latest = runs[runs.length - 1] || null;
  state.generating.active = runs.length > 0;
  state.generating.sessionId = latest?.sessionId || null;
  state.generating.messageId = latest?.messageId || null;
  state.generating.abort = latest?.abort || null;
  state.generating.phase = latest?.phase || '';
}

export function resetGeneratingState() {
  state.generating = { active: false, sessionId: null, messageId: null, abort: null, phase: '', bySession: {} };
}

export function getGenerationForSession(sessionId) {
  if (!sessionId) return null;
  const runs = state.generating?.bySession || {};
  return runs[sessionId] || null;
}

export function isGeneratingSession(sessionId) {
  return !!getGenerationForSession(sessionId);
}

export function anyGenerating() {
  const runs = state.generating?.bySession || {};
  return Object.keys(runs).length > 0;
}

export function activeGenerationSessionIds() {
  return Object.keys(state.generating?.bySession || {});
}

export function beginGeneration(sessionId, controller) {
  if (!state.generating || typeof state.generating !== 'object') resetGeneratingState();
  if (!state.generating.bySession || typeof state.generating.bySession !== 'object') state.generating.bySession = {};
  const run = {
    active: true,
    sessionId,
    messageId: null,
    abort: controller,
    phase: '正在连接模型…',
    startedAt: nowMs(),
  };
  state.generating.bySession[sessionId] = run;
  syncGeneratingFields();
  return run;
}

export function updateGeneration(sessionId, patch = {}) {
  const run = getGenerationForSession(sessionId);
  if (!run) return null;
  Object.assign(run, patch);
  syncGeneratingFields();
  return run;
}

export function finishGeneration(sessionId, controller = null) {
  const runs = state.generating?.bySession || {};
  const run = runs[sessionId];
  if (!run) {
    syncGeneratingFields();
    return false;
  }
  if (controller && run.abort && run.abort !== controller) return false;
  delete runs[sessionId];
  syncGeneratingFields();
  return true;
}

export function firstActiveGeneration() {
  const runs = state.generating?.bySession || {};
  const id = Object.keys(runs)[0];
  return id ? runs[id] : null;
}

export function getSettingsDraft() {
  return state.drafts.settings;
}

export function replaceStateFromBackup(data, { keepSecrets = false, restoreActivity = false } = {}) {
  if (!data || typeof data !== 'object') throw new Error('备份文件格式不正确');
  if (!Array.isArray(data.workspaces) || !data.workspaces.length) throw new Error('备份中缺少工作区数据');
  if (!data.sessions || typeof data.sessions !== 'object') throw new Error('备份中缺少会话数据');
  const derived = createInitialState();
  // workspaces
  derived.workspaces = data.workspaces.map((w) => ({
    id: String(w.id || uid('ws')),
    name: String(w.name || '未命名工作区').slice(0, 60),
    description: String(w.description || '').slice(0, 200),
    instructions: String(w.instructions || '').slice(0, 8000),
    files: Array.isArray(w.files)
      ? w.files.slice(0, 60).map((f) => ({
          id: String(f.id || uid('file')),
          name: String(f.name || '未命名文件').slice(0, 120),
          size: Number(f.size) || 0,
          chars: Number(f.chars) || String(f.content || '').length,
          content: String(f.content || '').slice(0, 200000),
          addedAt: Number(f.addedAt) || nowMs(),
        }))
      : [],
    folderName: String(w.folderName || ''),
    folderPath: String(w.folderPath || '').trim().slice(0, 500),
    createdAt: Number(w.createdAt) || nowMs(),
    updatedAt: Number(w.updatedAt) || nowMs(),
  }));
  const validWs = new Set(derived.workspaces.map((w) => w.id));
  const rawBackupDefaultPermission = normalizePermissionMode(data.settings?.defaultPermissionMode, DEFAULT_PERMISSION_MODE);
  const backupDefaultPermission = isDefaultablePermissionMode(rawBackupDefaultPermission) ? rawBackupDefaultPermission : DEFAULT_PERMISSION_MODE;
  derived.sessions = {};
  for (const [key, s] of Object.entries(data.sessions)) {
    if (!s || typeof s !== 'object') continue;
    const wid = validWs.has(s.workspaceId) ? s.workspaceId : derived.workspaces[0].id;
    const sid = String(s.id || key || uid('s'));
    derived.sessions[sid] = {
      id: sid,
      workspaceId: wid,
      title: String(s.title || '新会话').slice(0, 80),
      mode: normalizeChatMode(s.mode),
      permissionMode: normalizePermissionMode(s.permissionMode, backupDefaultPermission),
      tools: {
        github: s.tools?.github !== false,
        subagents: s.tools?.subagents !== false,
      },
      messages: Array.isArray(s.messages)
        ? s.messages.filter((m) => m && typeof m === 'object').map((m) => normalizeImportedMessage(m))
        : [],
      draft: '',
      draftMode: '',
      quote: null,
      pinnedContext: Array.isArray(s.pinnedContext)
        ? s.pinnedContext.slice(0, 30).map((p) => ({
            id: String(p.id || uid('pin')),
            title: String(p.title || '引用资料').slice(0, 160),
            content: String(p.content || '').slice(0, 12000),
            url: String(p.url || ''),
            createdAt: Number(p.createdAt) || nowMs(),
          }))
        : [],
      goal:
        s.goal && typeof s.goal === 'object' && String(s.goal.text || '').trim()
          ? {
              text: String(s.goal.text).slice(0, 4000),
              createdAt: Number(s.goal.createdAt) || Number(s.goal.updatedAt) || nowMs(),
              updatedAt: Number(s.goal.updatedAt) || Number(s.goal.createdAt) || nowMs(),
            }
          : null,
      planCanvasId: String(s.planCanvasId || '').slice(0, 80),
      planCanvasTitle: String(s.planCanvasTitle || '').slice(0, 160),
      usage: {
        prompt: Number(s.usage?.prompt) || 0,
        completion: Number(s.usage?.completion) || 0,
        requests: Number(s.usage?.requests) || 0,
      },
      titleEdited: s.titleEdited !== false,
      archived: s.archived === true,
      archivedAt: s.archived === true ? Number(s.archivedAt) || Number(s.updatedAt) || nowMs() : 0,
      createdAt: Number(s.createdAt) || nowMs(),
      updatedAt: Number(s.updatedAt) || nowMs(),
    };
  }
  derived.activeWorkspaceId = validWs.has(data.activeWorkspaceId) ? data.activeWorkspaceId : derived.workspaces[0].id;
  derived.activeSessionId = data.activeSessionId && derived.sessions[data.activeSessionId] && !derived.sessions[data.activeSessionId].archived ? data.activeSessionId : null;
  derived.expandedWorkspaceIds = [derived.activeWorkspaceId];
  derived.view = derived.activeSessionId ? 'chat' : 'home';
  if (Array.isArray(data.skills) && data.skills.length) {
    derived.skills = data.skills
      .filter((x) => x && x.command && x.name)
      .slice(0, 40)
      .map((x) => ({
        id: String(x.id || uid('skill')),
        name: String(x.name).slice(0, 40),
        command: normalizeCommand(x.command),
        description: String(x.description || '').slice(0, 200),
        prompt: String(x.prompt || '').slice(0, 4000),
        enabled: x.enabled !== false,
        builtin: !!x.builtin,
        icon: String(x.icon || 'sparkles'),
        pack: String(x.pack || ''),
        source: String(x.source || ''),
        path: String(x.path || ''),
        offline: x.offline === true,
      }));
    // Framework built-in skills are compiled into newer releases; keep them visible for
    // existing profiles whose saved skill list predates them.
    const haveSkillIds = new Set(derived.skills.map((x) => x.id));
    const haveCommands = new Set(derived.skills.map((x) => x.command));
    for (const b of BUILTIN_SKILLS) {
      if (!haveSkillIds.has(b.id) && !haveCommands.has(b.command)) derived.skills.push(clone(b));
    }
  }
  if (Array.isArray(data.quickTasks) && data.quickTasks.length) {
    derived.quickTasks = data.quickTasks
      .filter((x) => x && x.title && x.prompt)
      .slice(0, 30)
      .map((x) => ({
        id: String(x.id || uid('qt')),
        title: String(x.title).slice(0, 40),
        badge: String(x.badge || '自定义').slice(0, 12),
        icon: String(x.icon || 'bolt'),
        desc: String(x.desc || '').slice(0, 140),
        prompt: String(x.prompt).slice(0, 8000),
        builtin: !!x.builtin,
      }));
  }
  if (data.settings && typeof data.settings === 'object') {
    const incoming = data.settings;
    const s = { ...derived.settings };
    for (const key of [
      'provider', 'model', 'baseUrl', 'temperature', 'maxTokens', 'contextWindow', 'autoCompress',
      'compressThreshold', 'keepRecentMessages', 'enableGitHub', 'enableSubagents', 'enableBrowser', 'enableComputer', 'enableDiagnoseFix', 'enableSkills', 'evidenceGate', 'maxSubagents',
      'maxSubagentDepth', 'subagentModel', 'responseStyle', 'customSystemPrompt', 'rememberKeys', 'defaultPermissionMode',
      'bgColor', 'bgIntensity', 'bgDialogTint', 'bgBubbleTint',
    ]) {
      if (incoming[key] !== undefined) s[key] = incoming[key];
    }
    // API keys and tokens are never imported from backups unless explicitly restoring a local snapshot
    s.apiKey = keepSecrets ? String(incoming.apiKey || '').trim() : '';
    s.githubToken = keepSecrets ? String(incoming.githubToken || '').trim() : '';
    s.rememberKeys = keepSecrets ? incoming.rememberKeys === true : false;
    if (keepSecrets) {
      s.apiStatus = ['configured', 'verified', 'error'].includes(incoming.apiStatus) ? incoming.apiStatus : 'configured';
      s.apiMessage = String(incoming.apiMessage || '');
      s.apiLatency = Number(incoming.apiLatency) || null;
      s.lastTestAt = Number(incoming.lastTestAt) || null;
    } else {
      s.apiStatus = 'unconfigured';
      s.apiMessage = '';
      s.lastTestAt = null;
    }
    derived.settings = sanitizeSettings(s);
  }
  if (data.usageTotals) {
    derived.usageTotals = {
      prompt: Number(data.usageTotals.prompt) || 0,
      completion: Number(data.usageTotals.completion) || 0,
      requests: Number(data.usageTotals.requests) || 0,
      compressions: Number(data.usageTotals.compressions) || 0,
    };
  }
  if (restoreActivity) {
    derived.activeWorkspaceId = validWs.has(data.activeWorkspaceId) ? data.activeWorkspaceId : derived.workspaces[0].id;
    derived.activeSessionId = data.activeSessionId && derived.sessions[data.activeSessionId] && !derived.sessions[data.activeSessionId].archived ? data.activeSessionId : null;
    derived.view = derived.activeSessionId ? 'chat' : 'home';
  }
  if (Array.isArray(data.subagents)) {
    derived.subagents = data.subagents
      .filter((r) => r && r.id && r.role)
      .slice(-60)
      .map((r) => ({
        id: String(r.id),
        role: String(r.role).slice(0, 40),
        task: String(r.task || '').slice(0, 4000),
        context: String(r.context || '').slice(0, 4000),
        model: String(r.model || ''),
        depth: Number(r.depth) || 1,
        parentSessionId: r.parentSessionId || null,
        parentToolEventId: r.parentToolEventId || null,
        parentSubagentId: r.parentSubagentId || null,
        status: ['done', 'error', 'stopped'].includes(r.status) ? r.status : 'stopped',
        steps: Array.isArray(r.steps) ? r.steps.slice(-20) : [],
        result: String(r.result || '').slice(0, 30000),
        error: String(r.error || '').slice(0, 1000),
        usage: { prompt: Number(r.usage?.prompt) || 0, completion: Number(r.usage?.completion) || 0, requests: Number(r.usage?.requests) || 0 },
        useGithub: r.useGithub !== false,
        standalone: !!r.standalone,
        createdAt: Number(r.createdAt) || nowMs(),
        startedAt: Number(r.startedAt) || 0,
        finishedAt: Number(r.finishedAt) || 0,
      }));
  }
  derived.pluginPrefs = sanitizePluginPrefs(data.pluginPrefs);
  return derived;
}

export function sanitizePluginPrefs(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, p] of Object.entries(raw)) {
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(id) || id.startsWith('.') || !p || typeof p !== 'object') continue;
    out[id] = {
      enabled: p.enabled !== false,
      config: p.config && typeof p.config === 'object' && !Array.isArray(p.config) ? p.config : {},
    };
    if (Array.isArray(p.configFields) && p.configFields.length) {
      out[id].configFields = p.configFields
        .filter((f) => f && typeof f === 'object' && typeof f.key === 'string' && f.key)
        .slice(0, 40)
        .map((f) => {
          const item = {
            key: String(f.key).slice(0, 80),
            type: ['string', 'number', 'boolean', 'array', 'object', 'any'].includes(f.type) ? f.type : 'string',
          };
          if (typeof f.description === 'string' && f.description) item.description = f.description.slice(0, 240);
          if (typeof f.default === 'string' || typeof f.default === 'number' || typeof f.default === 'boolean') item.default = f.default;
          if (Array.isArray(f.enumOptions)) item.enumOptions = f.enumOptions.filter((v) => typeof v === 'string' || typeof v === 'number').slice(0, 40).map(String);
          if (f.hidden === true) item.hidden = true;
          return item;
        });
    }
  }
  return out;
}

function normalizeImportedMessage(m) {
  if (m.type === 'compression') {
    return {
      id: String(m.id || uid('cmp')),
      type: 'compression',
      auto: !!m.auto,
      mode: m.mode === 'local' ? 'local' : 'model',
      summary: String(m.summary || '').slice(0, 16000),
      beforeTokens: Number(m.beforeTokens) || 0,
      afterTokens: Number(m.afterTokens) || 0,
      coveredMessages: Number(m.coveredMessages) || 0,
      note: String(m.note || ''),
      createdAt: Number(m.createdAt) || nowMs(),
    };
  }
  if (m.type === 'user') {
    const quote = normalizeMessageQuote(m.quote);
    const runtimeMode = m.runtimeMode === 'plan' || m.runtimeMode === 'goal' ? m.runtimeMode : '';
    return {
      id: String(m.id || uid('m')),
      type: 'user',
      content: String(m.content || ''),
      createdAt: Number(m.createdAt) || nowMs(),
      ...(quote ? { quote } : {}),
      ...(runtimeMode ? { runtimeMode } : {}),
    };
  }
  return {
    id: String(m.id || uid('m')),
    type: 'assistant',
    content: String(m.content || ''),
    reasoning: String(m.reasoning || ''),
    toolEvents: Array.isArray(m.toolEvents)
      ? m.toolEvents.map((t) => ({
          id: String(t.id || uid('t')),
          callId: String(t.callId || t.id || uid('c')),
          name: String(t.name || 'tool'),
          args: t.args && typeof t.args === 'object' ? t.args : {},
          status: t.status === 'done' ? 'done' : t.status === 'error' ? 'error' : 'done',
          resultText: String(t.resultText || ''),
          result: t.result || null,
          error: String(t.error || ''),
          subagentId: t.subagentId || null,
          startedAt: Number(t.startedAt) || 0,
          finishedAt: Number(t.finishedAt) || 0,
        }))
      : [],
    usage: m.usage || null,
    model: String(m.model || ''),
    error: String(m.error || ''),
    autoUpgradeNotice: !!m.autoUpgradeNotice,
    planCard:
      m.planCard && typeof m.planCard === 'object' && String(m.planCard.id || '').trim()
        ? {
            id: String(m.planCard.id).trim(),
            title: String(m.planCard.title || '').slice(0, 160),
            version: Math.max(1, Number(m.planCard.version) || 1),
          }
        : null,
    stopped: !!m.stopped,
    streaming: false,
    createdAt: Number(m.createdAt) || nowMs(),
  };
}

export const RESPONSE_STYLES = [
  { id: 'auto', label: '自动（推荐）', hint: '按问题复杂度自适应：简单问题简短回答，复杂任务给出清晰结构与必要细节。' },
  { id: 'concise', label: '精简', hint: '优先给结论和最短可行步骤，少用标题与表格，适合快速问答。' },
  { id: 'standard', label: '标准', hint: '结论先行，附必要依据、步骤与验证方式，长度适中。' },
  { id: 'detailed', label: '详细', hint: '补充关键依据、边界条件、风险与替代方案，仍避免重复和空话。' },
];

export function normalizeResponseStyle(value) {
  const s = String(value || '').trim().toLowerCase();
  return RESPONSE_STYLES.some((x) => x.id === s) ? s : 'auto';
}

export function sanitizeSettings(raw) {
  const s = { ...initialSettings(), ...raw };
  const providerOk = availableProviderIds().includes(s.provider) ? s.provider : 'deepseek';
  s.provider = providerOk;
  if (providerOk !== 'custom') {
    s.baseUrl = PROVIDERS[providerOk].baseUrl;
  } else {
    s.baseUrl = String(s.baseUrl || '').trim().replace(/\/+$/, '');
  }
  s.model = String(s.model || '').trim();
  s.apiKey = String(s.apiKey || '').trim();
  s.githubToken = String(s.githubToken || '').trim();
  s.temperature = clampNumber(Number(s.temperature), 0, 1.5, 0.7);
  s.maxTokens = Math.round(clampNumber(Number(s.maxTokens), 128, 32768, 4096));
  s.contextWindow = Math.round(clampNumber(Number(s.contextWindow), 8192, 1048576, 65536));
  s.compressThreshold = clampNumber(Number(s.compressThreshold), 0.5, 0.92, 0.72);
  s.keepRecentMessages = Math.round(clampNumber(Number(s.keepRecentMessages), 2, 12, 6));
  s.maxSubagents = Math.round(clampNumber(Number(s.maxSubagents), 1, 5, 3));
  s.maxSubagentDepth = Math.round(clampNumber(Number(s.maxSubagentDepth), 1, 2, 1));
  s.autoCompress = s.autoCompress !== false;
  s.enableGitHub = s.enableGitHub !== false;
  s.enableSubagents = s.enableSubagents !== false;
  s.enableBrowser = s.enableBrowser !== false;
  s.enableComputer = s.enableComputer !== false;
  s.enableDiagnoseFix = s.enableDiagnoseFix !== false;
  s.enableSkills = s.enableSkills !== false;
  s.defaultPermissionMode = normalizePermissionMode(s.defaultPermissionMode, DEFAULT_PERMISSION_MODE);
  if (!isDefaultablePermissionMode(s.defaultPermissionMode)) s.defaultPermissionMode = DEFAULT_PERMISSION_MODE;
  s.rememberKeys = s.rememberKeys === true;
  s.subagentModel = String(s.subagentModel || '').trim();
  s.responseStyle = normalizeResponseStyle(s.responseStyle);
  s.customSystemPrompt = String(s.customSystemPrompt || '').slice(0, 4000);
  s.reasoningEffort = normalizeReasoningEffort(s.reasoningEffort);
  s.bgColor = normalizeBgColor(s.bgColor);
  s.bgIntensity = clampBgIntensity(s.bgIntensity);
  s.bgDialogTint = clampBgDialogTint(s.bgDialogTint);
  s.bgBubbleTint = clampBgBubbleTint(s.bgBubbleTint);
  s.modelCatalog = normalizeModelCatalog(s.modelCatalog);
  s.modelCatalogAt = Number(s.modelCatalogAt) > 0 ? Number(s.modelCatalogAt) : 0;
  s.modelCatalogKey = String(s.modelCatalogKey || '');
  if (s.modelCatalogKey !== settingsCatalogKey(s)) {
    s.modelCatalog = [];
    s.modelCatalogAt = 0;
    s.modelCatalogKey = '';
  }
  if (!s.apiKey) {
    s.apiStatus = 'unconfigured';
    s.apiMessage = '';
  } else if (!['verified', 'error'].includes(s.apiStatus)) {
    s.apiStatus = 'configured';
  }
  return s;
}

export function clampNumber(n, min, max, fallback) {
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function normalizeCommand(cmd) {
  return String(cmd || '').trim().replace(/^\/+/, '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24);
}

export function defaultModelForProvider(providerId) {
  const p = getProvider(providerId);
  return p.models[0] || '';
}

export function makeTitle(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '新会话';
  return clean.length > 26 ? `${clean.slice(0, 26)}…` : clean;
}

export function fmtTokens(n) {
  n = Number(n) || 0;
  if (n < 1000) return String(Math.round(n));
  if (n < 10000) return `${(n / 1000).toFixed(1)}K`;
  if (n < 1000000) return `${Math.round(n / 1000)}K`;
  return `${(n / 1000000).toFixed(2)}M`;
}

export function fmtCompact(n) {
  n = Number(n) || 0;
  if (n < 1000) return String(n);
  if (n < 10000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1000000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1000000).toFixed(1)}M`;
}

export function fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

export function fmtDuration(ms) {
  ms = Math.max(0, Number(ms) || 0);
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`;
  const m = Math.floor(s / 60);
  const sec = Math.round(s % 60);
  return `${m}m ${sec}s`;
}

export function fmtRelative(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 60 * 1000) return '刚刚';
  if (diff < 3600 * 1000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400 * 1000) return `${Math.floor(diff / 3600000)} 小时前`;
  if (diff < 7 * 86400 * 1000) return `${Math.floor(diff / 86400000)} 天前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

export function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function fmtDateTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function fmtDate(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function todayLabel() {
  const d = new Date();
  const weeks = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日 · ${weeks[d.getDay()]}`;
}

export function providerReady(settings = state.settings) {
  return !!(settings.apiKey && settings.model && settings.baseUrl && (settings.provider !== 'custom' || /^https:\/\//i.test(settings.baseUrl)));
}

export function statusLabel(settings = state.settings) {
  if (!providerReady(settings)) return '未配置模型';
  if (settings.apiStatus === 'verified') return '已连接';
  if (settings.apiStatus === 'error') return '连接异常';
  return '已配置';
}