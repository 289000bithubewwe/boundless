import { state, uid, nowMs, MAX_SUBAGENT_STEPS, providerReady, getSessionPermissionMode } from './state.js';
import { streamChat, estimateTokens } from './api.js';
import { githubToolDefs, executeGithubTool, githubErrorMessage } from './github.js';
import {
  DEFAULT_PERMISSION_MODE,
  normalizePermissionMode,
  permissionCapabilities,
  permissionInfo,
  checkToolPermission,
  isNativeLocalTool,
} from './permissions.js';
import { localFsToolDefs, executeLocalFsTool } from './local-fs.js';
import { pluginToolDefs, pluginSystemSections, isPluginTool, executePluginTool, runPluginPostExecute } from './plugins.js';
import { runAutoReview, addReviewUsage, permissionDeniedResult, autoReviewBlockedResult } from './auto-review.js';
import { trackAutoReviewBlocked } from './run-center.js';

const pool = { active: 0, queue: [] };
const standaloneControllers = new Map();
let updateHook = null;

export function setSubagentUpdateHook(fn) {
  updateHook = typeof fn === 'function' ? fn : null;
}

function emitUpdate() {
  if (updateHook) {
    try {
      updateHook();
    } catch {
      /* ignore render errors */
    }
  }
}

function subagentToolSource(name) {
  const n = String(name || '');
  if (n.startsWith('github_')) return 'github';
  if (n === 'spawn_subagent' || n === 'spawn_subagents') return 'subagent';
  if (isPluginTool(n)) return 'plugin';
  if (isNativeLocalTool(n)) return 'native';
  return 'builtin';
}

export function snapshotSubagentRun(r) {
  return {
    id: r.id,
    role: r.role,
    task: r.task,
    status: r.status,
    result: r.result,
    error: r.error,
    useGithub: r.useGithub,
    permissionMode: r.permissionMode,
    depth: r.depth,
    usage: { ...r.usage },
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    createdAt: r.createdAt,
  };
}

export function subagentStatusLabel(status) {
  return (
    {
      queued: '排队中',
      running: '运行中',
      done: '已完成',
      error: '失败',
      stopped: '已停止',
    }[status] || status
  );
}

export function subagentToolsForDepth(depth, permissionMode = null) {
  const maxDepth = Math.max(1, Number(state.settings.maxSubagentDepth) || 1);
  if (depth >= maxDepth) return [];
  const caps = permissionCapabilities(normalizePermissionMode(permissionMode || state.settings.defaultPermissionMode || DEFAULT_PERMISSION_MODE));
  if (!caps.subagents) return [];
  return spawnToolDefs();
}

export function spawnToolDefs() {
  return [
    {
      type: 'function',
      function: {
        name: 'spawn_subagent',
        description: '派发一个子智能体独立完成子任务。子智能体拥有独立上下文与独立工具权限（可选的 GitHub 工具），不会看到当前对话历史，因此任务描述与必要上下文必须写清楚。适合并行或隔离的调研。',
        parameters: {
          type: 'object',
          properties: {
            role: { type: 'string', description: '子智能体角色名，例如「生态调研员」「代码审阅者」' },
            task: { type: 'string', description: '清晰、独立、可执行的子任务描述，包含期望输出格式' },
            context: { type: 'string', description: '可选，完成任务所需的背景信息（子智能体看不到主对话）' },
            use_github: { type: 'boolean', description: '是否允许该子智能体调用 GitHub 工具，默认 true' },
          },
          required: ['role', 'task'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'spawn_subagents',
        description: '一次并行派发 2–3 个子智能体，各自独立调研后返回结果。需要并行覆盖多个独立子问题时优先使用本工具，而不是多次串行调用。',
        parameters: {
          type: 'object',
          properties: {
            tasks: {
              type: 'array',
              description: '2–3 个互不重叠的子任务',
              minItems: 2,
              maxItems: 3,
              items: {
                type: 'object',
                properties: {
                  role: { type: 'string', description: '子智能体角色名' },
                  task: { type: 'string', description: '清晰、独立、可执行的子任务' },
                  context: { type: 'string', description: '可选背景信息' },
                  use_github: { type: 'boolean', description: '是否允许 GitHub 工具，默认 true' },
                },
                required: ['role', 'task'],
              },
            },
          },
          required: ['tasks'],
        },
      },
    },
  ];
}

export function createSubagentRun({
  role,
  task,
  context = '',
  useGithub = true,
  parentSessionId = null,
  parentToolEventId = null,
  parentSubagentId = null,
  permissionMode = null,
  depth = 1,
  standalone = false,
}) {
  const active = state.activeSessionId ? state.sessions[state.activeSessionId] : null;
  const mode = normalizePermissionMode(
    permissionMode || (active && active.permissionMode) || state.heroPermissionMode || state.settings.defaultPermissionMode || DEFAULT_PERMISSION_MODE,
  );
  const caps = permissionCapabilities(mode);
  const run = {
    id: uid('sub'),
    role: String(role || '子智能体').trim().slice(0, 40) || '子智能体',
    task: String(task || '').trim().slice(0, 4000),
    context: String(context || '').trim().slice(0, 4000),
    model: state.settings.subagentModel || state.settings.model || '',
    permissionMode: mode,
    depth,
    parentSessionId,
    parentToolEventId,
    parentSubagentId,
    status: 'queued',
    steps: [],
    result: '',
    error: '',
    usage: { prompt: 0, completion: 0, requests: 0 },
    useGithub: !!useGithub && !!state.settings.enableGitHub && caps.github,
    standalone: !!standalone,
    createdAt: nowMs(),
    startedAt: 0,
    finishedAt: 0,
  };
  state.subagents.push(run);
  if (state.subagents.length > 80) {
    const removable = state.subagents.findIndex((r) => ['done', 'error', 'stopped'].includes(r.status));
    if (removable >= 0) state.subagents.splice(removable, 1);
  }
  return run;
}

export function submitSubagent(run, { signal, onUpdate, workspaceContext = '', workspaceFolder = '' } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      finishRun(run, 'stopped', { error: '已手动停止' });
      onUpdate?.();
      resolve(run);
      return;
    }
    const options = { signal, onUpdate, workspaceContext, workspaceFolder };
    // Nested (depth >= 2) runs bypass the pool to avoid parent slots waiting on their children.
    if (run.depth >= 2) {
      executeSubagentRun(run, options).then(() => resolve(run));
      return;
    }
    pool.queue.push({ run, options, resolve });
    pumpPool();
  });
}

function pumpPool() {
  const max = Math.max(1, Number(state.settings.maxSubagents) || 3);
  while (pool.active < max && pool.queue.length) {
    const item = pool.queue.shift();
    if (item.options.signal?.aborted) {
      finishRun(item.run, 'stopped', { error: '已手动停止' });
      item.options.onUpdate?.();
      item.resolve(item.run);
      continue;
    }
    pool.active++;
    executeSubagentRun(item.run, item.options)
      .then(() => item.resolve(item.run))
      .catch(() => item.resolve(item.run))
      .finally(() => {
        pool.active--;
        pumpPool();
      });
  }
}

function finishRun(run, status, { error = '', result = '' } = {}) {
  run.status = status;
  if (error) run.error = error;
  if (result) run.result = result;
  run.finishedAt = nowMs();
  run.finishedAt = run.finishedAt || nowMs();
}

function subagentSystemPrompt(run, workspaceContext, workspaceFolder = '') {
  const mode = normalizePermissionMode(run.permissionMode || state.settings.defaultPermissionMode || DEFAULT_PERMISSION_MODE);
  const caps = permissionCapabilities(mode);
  const pinfo = permissionInfo(mode);
  const lines = [
    `你是 boundlss 的子智能体「${run.role}」，负责独立完成主智能体分配的子任务。`,
    '工作原则：',
    '1. 只聚焦分配到的任务，不向用户反问；信息不足时明确说明假设与限制。',
    '2. 需要外部事实、开源项目或社区反馈时，使用可用工具检索并引用来源（仓库全名与链接）；严禁编造数据、链接或版本号。',
    '3. 最终输出结构化、简洁、可被主智能体直接引用：先给结论，再给关键证据与来源链接。',
    '4. 使用与任务相同的语言回答（默认中文）。',
  ];
  const permLine = [`【权限模式】${pinfo.label}${pinfo.badge ? `（${pinfo.badge}）` : ''}（继承自父会话）`, pinfo.desc];
  if (mode === 'workspaceWrite') {
    const folder = String(workspaceFolder || '').trim();
    permLine.push(folder ? `可写文件夹：${folder}。只能修改该文件夹内的文件。` : '当前工作区未绑定本地文件夹：读取、列出、搜索必须提供绝对路径（相对路径和省略 path 不可用）；写入/修改/删除会失败，不要用空 path 调用工具。');
  } else if (mode === 'readOnly') {
    permLine.push('禁止写入、修改、删除或执行命令，只允许读取类操作。');
  } else if (mode === 'fullAccess') {
    permLine.push('可读写任意本地路径并执行 PowerShell 命令，谨慎评估影响范围。');
  } else if (mode === 'autoReview') {
    permLine.push('每次工具调用前会由当前模型审查；被拒绝或审查失败的调用不会执行，不要尝试绕过审查。');
  } else if (mode === 'chat') {
    permLine.push('不允许调用任何工具，请仅基于任务描述与上下文回答。');
  }
  lines.push(permLine.join('\n'));
  const toolLine = [];
  if (run.useGithub && caps.github) toolLine.push('GitHub 工具（仓库搜索、详情/README、Issue 搜索）');
  if (caps.fsRead) {
    toolLine.push('本地读取工具 fs_list / fs_read / fs_search');
    if (!String(workspaceFolder || '').trim()) toolLine.push('注意当前工作区未绑定本地文件夹：fs_list / fs_search 不能省略 path，fs_read 只能用绝对路径');
    if (caps.fsWrite) toolLine.push(caps.fsWriteScope === 'workspace' ? '工作区内写入工具 fs_write / fs_edit / fs_delete' : '本地写入工具 fs_write / fs_edit / fs_delete');
    if (caps.command) toolLine.push('本机 PowerShell 命令工具 run_command');
    if (state.settings?.enableBrowser !== false) toolLine.push(caps.fsWrite ? '内置无头浏览器 browser（可打开网页、读取快照、点击/输入/截图）' : '内置无头浏览器 browser（只读：open / read / screenshot / wait）');
    if (state.settings?.enableComputer !== false) toolLine.push(caps.fsWrite ? '电脑操作 computer（枚举窗口、控件树快照、窗口截图、点击/输入/按键/拖拽）' : '电脑操作 computer（只读：list_apps / list_windows / state / screenshot）');
    if (state.settings?.enableDiagnoseFix !== false) toolLine.push(caps.command ? '诊断基线 diagnose（baseline / verify，可运行复现命令并比对指纹）' : '诊断基线 diagnose（仅静态基线；运行复现命令需要完全权限）');
    toolLine.push(caps.command ? '多语言运行时 polyglot（detect / analyze / run / troubleshoot，支持 JS/TS、Python、Java、Kotlin、C#、C/C++、Go、Ruby、PHP、Rust）' : '多语言运行时 polyglot（只读：detect / analyze / 静态 troubleshoot；运行命令需要完全权限或自动审查）');
    if (state.settings?.enableSkills !== false) toolLine.push('技能中枢 skill（单个自动路由插件：优先 action=auto + task 自动匹配并加载最相关 SKILL.md；按需 read/search/hig/web/contrast/tokens/a11y/doctor）');
  }
  if (caps.subagents) toolLine.push('子智能体派发工具（如果深度允许）');
  lines.push(toolLine.length ? `5. 你可以使用：${toolLine.join('、')}。被权限拒绝时如实说明，不要反复重试。` : '5. 本次任务没有任何可用工具，请仅基于已有上下文与通用知识回答，并说明不确定性。');
  if (run.standalone) {
    lines.push('6. 你是从「子智能体」页面手动派发的独立任务，请直接交付一份完整答案，不要假设存在主对话。');
  }
  if (workspaceContext) lines.push(`\n【工作区上下文】\n${workspaceContext.slice(0, 3000)}`);
  if (run.context) lines.push(`\n【主智能体补充的上下文】\n${run.context}`);
  const pluginSections = pluginSystemSections();
  if (pluginSections.length) lines.push(`\n【插件扩展】\n${pluginSections.map((s) => s.text).join('\n\n')}`);
  return lines.join('\n');
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  const s = String(raw || '').trim();
  if (!s) return {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

async function executeSubagentRun(run, { signal, onUpdate, workspaceContext = '', workspaceFolder = '' } = {}) {
  const pushUpdate = () => {
    emitUpdate();
    onUpdate?.();
  };
  if (signal?.aborted) {
    finishRun(run, 'stopped', { error: '已手动停止' });
    pushUpdate();
    return run;
  }
  if (!providerReady(state.settings)) {
    finishRun(run, 'error', { error: '尚未配置模型 API Key，请先到「设置 → 模型接入」完成配置。' });
    pushUpdate();
    return run;
  }
  run.status = 'running';
  run.startedAt = nowMs();
  run.error = '';
  run.result = '';
  run.steps = [];
  pushUpdate();

  run.permissionMode = normalizePermissionMode(run.permissionMode || state.settings.defaultPermissionMode || DEFAULT_PERMISSION_MODE);
  const runMode = run.permissionMode;
  const runCaps = permissionCapabilities(runMode);
  const rootFolder = String(workspaceFolder || '').trim();
  const runSettings = {
    ...state.settings,
    model: run.model || state.settings.model,
    maxTokens: Math.min(Number(state.settings.maxTokens) || 2048, 2048),
  };
  const system = subagentSystemPrompt(run, workspaceContext, rootFolder);
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: `【子任务】\n${run.task}\n\n请独立完成该子任务，并给出最终结果。` },
  ];
  let lastUpdateAt = 0;
  const throttledUpdate = () => {
    const now = nowMs();
    if (now - lastUpdateAt > 150) {
      lastUpdateAt = now;
      pushUpdate();
    }
  };

  try {
    for (let stepIdx = 0; stepIdx < MAX_SUBAGENT_STEPS; stepIdx++) {
      if (signal?.aborted) throw Object.assign(new Error('已手动停止'), { code: 'aborted' });
      const step = {
        id: uid('ss'),
        content: '',
        reasoning: '',
        toolEvents: [],
        createdAt: nowMs(),
      };
      run.steps.push(step);
      const stepNumber = stepIdx + 1;
      const isLastStep = stepNumber >= MAX_SUBAGENT_STEPS;
      const tools = [];
      if (!isLastStep) {
        if (run.useGithub && runCaps.github) tools.push(...githubToolDefs());
        if (runCaps.fsRead) {
          tools.push(...localFsToolDefs(runMode));
          const names = new Set(tools.map((d) => d.function?.name).filter(Boolean));
          for (const def of pluginToolDefs()) {
            const n = def?.function?.name;
            if (n && !names.has(n)) {
              names.add(n);
              tools.push(def);
            }
          }
        }
        if (run.depth < (Number(state.settings.maxSubagentDepth) || 1) && runCaps.subagents) {
          tools.push(...subagentToolsForDepth(run.depth, runMode));
        }
      }
      const res = await streamChat({
        settings: runSettings,
        messages,
        tools: tools.length ? tools : undefined,
        signal,
        maxRetries: 1,
        onContent: (d) => {
          step.content += d;
          throttledUpdate();
        },
        onReasoning: (d) => {
          step.reasoning += d;
          throttledUpdate();
        },
      });
      run.usage.prompt += res.usage.prompt;
      run.usage.completion += res.usage.completion;
      run.usage.requests += 1;
      state.usageTotals.prompt += res.usage.prompt;
      state.usageTotals.completion += res.usage.completion;
      state.usageTotals.requests += 1;
      if (res.content) step.content = res.content;
      if (res.reasoning) step.reasoning = res.reasoning;

      const calls = res.toolCalls || [];
      if (!calls.length || isLastStep) {
        const result = (step.content || '').trim();
        finishRun(run, 'done', { result: result || '（子智能体未返回文字结果）' });
        pushUpdate();
        return run;
      }

      // Text-based tool transcript for maximum provider compatibility.
      messages.push({
        role: 'assistant',
        content: `${step.content || '（需要调用工具获取信息）'}\n\n[本轮工具调用]\n${calls
          .map((c) => `- ${c.name}(${c.arguments || '{}'})`)
          .join('\n')}`,
      });

      const subagentUserReq = `主智能体分配的子任务：${run.task}${run.context ? `\n补充上下文：${run.context}` : ''}`;
      const toolResults = await Promise.all(
        calls.map(async (call, idx) => {
          const args = parseArgs(call.arguments);
          const ev = {
            id: uid('te'),
            callId: call.id || `call_${stepIdx}_${idx}`,
            name: call.name,
            args,
            status: 'running',
            resultText: '',
            result: null,
            error: '',
            subagentId: null,
            permissionMode: runMode,
            review: null,
            startedAt: nowMs(),
            finishedAt: 0,
          };
          step.toolEvents.push(ev);
          pushUpdate();
          let out;
          let reviewed = false;
          try {
            if (runCaps.autoReview) {
              const review = await runAutoReview({ settings: runSettings, toolName: call.name, args, workspaceFolder: rootFolder, userRequest: subagentUserReq, signal });
              if (review.usage) addReviewUsage(run, review.usage);
              ev.review = review.failed ? { failed: true, error: review.error } : { risk: review.risk, decision: review.decision, reason: review.reason, allow: review.allow };
              pushUpdate();
              if (!review.allow) {
                out = autoReviewBlockedResult(call.name, review);
                void trackAutoReviewBlocked({
                  tool: call.name,
                  source: subagentToolSource(call.name),
                  mode: runMode,
                  sessionId: run.parentSessionId || '',
                  args,
                  review,
                });
              } else {
                reviewed = true;
              }
            }
            if (!out) {
              const gate = checkToolPermission(runMode, call.name, args, rootFolder);
              if (!gate.allowed) {
                out = permissionDeniedResult(call.name, gate.message, gate.code);
              } else if (call.name.startsWith('github_')) {
                if (!run.useGithub) out = permissionDeniedResult(call.name, 'GitHub 工具在当前子智能体未启用。', 'TOOL_DISABLED');
                else out = await executeGithubTool(call.name, args, { signal });
              } else if (isNativeLocalTool(call.name)) {
                out = await executeLocalFsTool(call.name, args, { mode: runMode, workspaceFolder: rootFolder, signal, sessionId: run.parentSessionId || '', reviewed });
              } else if (isPluginTool(call.name)) {
                out = await executePluginTool(call.name, args, {
                  sessionId: run.parentSessionId || '',
                  workspaceFolder: rootFolder,
                  permissionMode: runMode,
                  signal,
                });
              } else if (call.name === 'spawn_subagent' || call.name === 'spawn_subagents') {
                out = await executeSpawnTool(call.name, args, {
                  depth: run.depth,
                  parentSessionId: run.parentSessionId,
                  parentToolEventId: null,
                  parentSubagentId: run.id,
                  permissionMode: runMode,
                  workspaceFolder: rootFolder,
                  signal,
                  onUpdate: pushUpdate,
                  workspaceContext,
                  onRunsCreated: (created) => {
                    ev.subagentId = created[0]?.id || null;
                    ev.result = { kind: 'subagents', runs: created.map(snapshotSubagentRun) };
                    pushUpdate();
                  },
                });
                if (out.ui?.runs?.length) ev.subagentId = out.ui.runs[0].id;
              } else {
                out = { ok: false, modelText: `未知工具：${call.name}`, ui: { kind: 'error', message: `未知工具：${call.name}` } };
              }
            }
          } catch (err) {
            const aborted = err?.code === 'aborted' || err?.name === 'AbortError' || signal?.aborted;
            if (aborted) throw err;
            const msg = call.name.startsWith('github_') ? githubErrorMessage(err) : err?.message || String(err);
            out = { ok: false, modelText: `工具 ${call.name} 执行失败：${msg}`, ui: { kind: 'error', message: msg }, error: msg };
          }
          if (out) {
            out = await runPluginPostExecute(
              { name: call.name, arguments: args, sessionId: run.parentSessionId || '', permissionMode: runMode },
              out,
            );
          }
          ev.status = out.ok ? 'done' : 'error';
          ev.error = out.ok ? '' : out.error || (out.ui && out.ui.message) || '执行失败';
          ev.modelText = out.modelText || '';
          const bigResult = isNativeLocalTool(call.name) || isPluginTool(call.name);
          ev.resultText = String(out.modelText || ev.error || '').slice(0, bigResult ? 12000 : 4000);
          ev.result = out.ui || null;
          ev.finishedAt = nowMs();
          pushUpdate();
          return { call, out, ev };
        }),
      );

      messages.push({
        role: 'user',
        content: `【工具执行结果】\n${toolResults
          .map((r, i) => {
            const bigResult = isNativeLocalTool(r.call.name);
            return `${i + 1}. ${r.call.name} → ${r.out.ok ? '成功' : '失败'}\n${String(r.out.modelText || '').slice(0, bigResult ? 8000 : 6000)}`;
          })
          .join('\n\n')}\n\n请基于以上结果继续完成子任务；若信息已经足够，请直接给出最终结果。`,
      });
    }
    finishRun(run, 'error', { error: '子智能体未能在限定步数内完成。' });
    pushUpdate();
    return run;
  } catch (err) {
    if (err?.code === 'aborted' || err?.name === 'AbortError' || signal?.aborted) {
      finishRun(run, 'stopped', { error: '已手动停止' });
    } else {
      finishRun(run, 'error', { error: err?.message || '子智能体执行失败' });
    }
    pushUpdate();
    return run;
  }
}

export async function executeSpawnTool(name, args, ctx = {}) {
  const depth = Number(ctx.depth) || 0;
  const maxDepth = Math.max(1, Number(state.settings.maxSubagentDepth) || 1);
  const active = state.activeSessionId ? state.sessions[state.activeSessionId] : null;
  const mode = normalizePermissionMode(
    ctx.permissionMode || (active && active.permissionMode) || state.heroPermissionMode || state.settings.defaultPermissionMode || DEFAULT_PERMISSION_MODE,
  );
  const caps = permissionCapabilities(mode);
  if (!caps.subagents) {
    return permissionDeniedResult(name, `当前权限「${permissionInfo(mode).label}」不允许派发子智能体。`);
  }
  if (!state.settings.enableSubagents) {
    return { ok: false, modelText: '子智能体功能已在设置中关闭。', ui: { kind: 'error', message: '子智能体功能已关闭' } };
  }
  if (depth >= maxDepth) {
    return { ok: false, modelText: `已达到子智能体最大嵌套深度（${maxDepth}），无法继续派发。`, ui: { kind: 'error', message: '已达到最大嵌套深度' } };
  }
  const a = args && typeof args === 'object' ? args : {};
  let specs = [];
  if (name === 'spawn_subagent') {
    specs = [{ role: a.role, task: a.task, context: a.context, use_github: a.use_github }];
  } else if (name === 'spawn_subagents') {
    specs = Array.isArray(a.tasks) ? a.tasks.slice(0, 3) : [];
  } else {
    return { ok: false, modelText: `未知的子智能体工具：${name}`, ui: { kind: 'error', message: '未知工具' } };
  }
  specs = specs.filter((s) => s && String(s.task || '').trim());
  if (!specs.length) {
    return { ok: false, modelText: '缺少子任务内容：请为每个子智能体提供 role 与 task。', ui: { kind: 'error', message: '缺少任务内容' } };
  }
  const runs = specs.map((s) =>
    createSubagentRun({
      role: s.role || '子智能体',
      task: s.task,
      context: s.context || '',
      useGithub: s.use_github !== false,
      parentSessionId: ctx.parentSessionId || null,
      parentToolEventId: ctx.parentToolEventId || null,
      parentSubagentId: ctx.parentSubagentId || null,
      permissionMode: mode,
      depth: depth + 1,
      standalone: false,
    }),
  );
  emitUpdate();
  ctx.onRunsCreated?.(runs);
  ctx.onUpdate?.();

  await Promise.all(
    runs.map((run) =>
      submitSubagent(run, {
        signal: ctx.signal,
        onUpdate: ctx.onUpdate,
        workspaceContext: ctx.workspaceContext || '',
        workspaceFolder: ctx.workspaceFolder || '',
      }),
    ),
  );

  const blocks = runs.map((r, i) => {
    const statusText = subagentStatusLabel(r.status);
    const body = r.status === 'done' ? r.result : r.error || '未完成';
    return `${i + 1}. 子智能体「${r.role}」［${statusText}］\n任务：${r.task.slice(0, 200)}\n结果：\n${String(body || '').slice(0, 4500)}`;
  });
  const doneCount = runs.filter((r) => r.status === 'done').length;
  const ok = doneCount > 0;
  return {
    ok,
    modelText: `已派发 ${runs.length} 个子智能体（完成 ${doneCount} 个，${runs.length} 个并行上限内调度）：\n\n${blocks.join('\n\n')}`,
    ui: {
      kind: 'subagents',
      runs: runs.map(snapshotSubagentRun),
    },
    error: ok ? '' : runs.map((r) => r.error).filter(Boolean).join('；') || '所有子智能体均未成功完成',
  };
}

export function startStandaloneSubagent(run, { onUpdate } = {}) {
  const controller = new AbortController();
  standaloneControllers.set(run.id, controller);
  const workspace = state.workspaces.find((w) => w.id === state.activeWorkspaceId) || state.workspaces[0];
  const workspaceContext = workspace
    ? [workspace.name, workspace.description, workspace.instructions].filter(Boolean).join('\n')
    : '';
  const active = state.activeSessionId ? state.sessions[state.activeSessionId] : null;
  run.permissionMode = normalizePermissionMode(
    run.permissionMode || (active && active.permissionMode) || state.heroPermissionMode || state.settings.defaultPermissionMode || DEFAULT_PERMISSION_MODE,
  );
  const caps = permissionCapabilities(run.permissionMode);
  run.standalone = true;
  run.parentSessionId = null;
  run.depth = 1;
  run.useGithub = run.useGithub && state.settings.enableGitHub && caps.github;
  submitSubagent(run, {
    signal: controller.signal,
    onUpdate,
    workspaceContext,
    workspaceFolder: workspace?.folderPath || '',
  }).finally(() => {
    standaloneControllers.delete(run.id);
    emitUpdate();
  });
  return run;
}

export function cancelSubagent(id) {
  const run = state.subagents.find((r) => r.id === id);
  if (!run) return false;
  const ctrl = standaloneControllers.get(id);
  if (ctrl) ctrl.abort();
  if (run.status === 'queued') {
    finishRun(run, 'stopped', { error: '已手动停止' });
    emitUpdate();
    return true;
  }
  if (run.status === 'running' && run.standalone && ctrl) {
    ctrl.abort();
    return true;
  }
  return false;
}

export function deleteSubagentRun(id) {
  const run = state.subagents.find((r) => r.id === id);
  if (!run) return false;
  if (run.status === 'running' || run.status === 'queued') return false;
  state.subagents = state.subagents.filter((r) => r.id !== id);
  return true;
}

export function runningSubagentCount() {
  return state.subagents.filter((r) => r.status === 'running' || r.status === 'queued').length;
}

export function subagentDuration(run) {
  if (!run.startedAt) return 0;
  return (run.finishedAt || nowMs()) - run.startedAt;
}