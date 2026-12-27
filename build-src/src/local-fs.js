// Local filesystem / command tools backed by the boundlss desktop bridge.
// Tool exposure is permission-driven; native endpoints re-check mode and path boundaries.
import { checkToolPermission, permissionCapabilities, normalizePermissionMode } from './permissions.js';
import { state } from './state.js';

export function builtinBrowserEnabled() {
  return state.settings?.enableBrowser !== false;
}

export function localBridgeAvailable() {
  try {
    if (typeof window === 'undefined') return false;
    if (window.__BOUNDLSS_DESKTOP__ === true) return true;
    const host = String(window.location?.hostname || '');
    return host === '127.0.0.1' || host === 'localhost';
  } catch {
    return false;
  }
}

async function callToolHost(name, args, mode, workspaceRoot, sessionId, signal, reviewed = false) {
  if (!localBridgeAvailable()) {
    throw new Error('本地工具仅在 boundlss 桌面版可用。');
  }
  let res;
  try {
    res = await fetch('/api/tools/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Boundlss-Local': '1' },
      body: JSON.stringify({
        tool: name,
        args: args && typeof args === 'object' ? args : {},
        mode,
        workspaceRoot,
        sessionId: sessionId || '',
        reviewed: reviewed === true,
      }),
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
  if (!data || typeof data !== 'object') {
    throw new Error(`本地服务返回错误（HTTP ${res.status}）`);
  }
  if (!res.ok && res.status !== 202) {
    throw new Error(data.error || `本地服务返回错误（HTTP ${res.status}）`);
  }
  return data;
}

export function localFsToolDefs(mode) {
  const m = normalizePermissionMode(mode);
  const caps = permissionCapabilities(m);
  if (!caps.fsRead) return [];
  const defs = [
    {
      type: 'function',
      function: {
        name: 'fs_list',
        description:
          '列出本地目录中的文件与子目录（仅一层，最多 200 项），返回类型、大小与修改时间。path 省略时使用当前工作区文件夹；也可传绝对路径或相对工作区文件夹的路径。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '要列出的目录路径；省略则使用工作区文件夹' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'fs_read',
        description:
          '读取本地文本文件内容（UTF-8，自动识别 BOM）。可用 start_line / end_line 指定行范围，max_chars 控制最多返回字符数（默认 12000，最大 60000）。二进制文件与超大文件会被拒绝。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '文件绝对路径，或相对工作区文件夹的路径' },
            start_line: { type: 'integer', description: '起始行号（从 1 开始，可选）' },
            end_line: { type: 'integer', description: '结束行号（包含，可选）' },
            max_chars: { type: 'integer', description: '最多返回字符数，默认 12000，最大 60000' },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'fs_search',
        description:
          '在目录中递归搜索文件名与文本内容（跳过 .git、node_modules、dist 等目录，单文件最多检查 512KB，最多返回 40 条）。path 省略时使用当前工作区文件夹。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '要搜索的文件名片段或文本内容' },
            path: { type: 'string', description: '搜索起始目录；省略则使用工作区文件夹' },
            max_results: { type: 'integer', description: '最多返回条数，1–60，默认 40' },
          },
          required: ['query'],
        },
      },
    },
  ];
  if (caps.fsWrite) {
    const scopeNote = caps.fsWriteScope === 'workspace' ? '仅允许修改当前工作区文件夹内的文件。' : '当前为完全权限，可写入任意本地路径。';
    defs.push(
      {
        type: 'function',
        function: {
          name: 'fs_write',
          description: `创建或写入 UTF-8 文本文件，自动创建父目录。${scopeNote}若目标文件已存在，必须显式传 overwrite:true 才会覆盖；append:true 表示追加内容。单次内容上限 50 万字符。`,
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '文件路径；相对路径以工作区文件夹为基准' },
              content: { type: 'string', description: '要写入的文本内容' },
              overwrite: { type: 'boolean', description: '文件已存在时是否覆盖，默认 false' },
              append: { type: 'boolean', description: '是否追加到文件末尾，默认 false' },
            },
            required: ['path', 'content'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'fs_edit',
          description: `对现有文本文件做精确替换：old_text 必须至少命中一次；默认要求唯一匹配，传 replace_all:true 可替换全部匹配。${scopeNote}`,
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '要编辑的文件路径' },
              old_text: { type: 'string', description: '要查找的原文本（区分大小写，必须匹配）' },
              new_text: { type: 'string', description: '替换后的新文本' },
              replace_all: { type: 'boolean', description: '是否替换全部匹配，默认 false' },
            },
            required: ['path', 'old_text', 'new_text'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'fs_delete',
          description: `删除本地文件；删除目录必须显式传 recursive:true。禁止删除磁盘根目录、工作区根目录、用户主目录等关键位置。${scopeNote}`,
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '要删除的文件或目录路径' },
              recursive: { type: 'boolean', description: '删除目录时是否递归，默认 false' },
            },
            required: ['path'],
          },
        },
      },
    );
  }
  if (caps.command) {
    defs.push({
      type: 'function',
      function: {
        name: 'run_command',
        description:
          '在本机执行一条 PowerShell 命令并返回退出码、stdout 与 stderr（最长 60 秒，超时自动终止）。cwd 省略时使用当前工作区文件夹，未设置工作区文件夹则使用应用目录。仅完全权限与自动审查可用。',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: '要执行的 PowerShell 命令文本' },
            cwd: { type: 'string', description: '工作目录（可选）' },
            timeout_ms: { type: 'integer', description: '超时毫秒数，1000–60000，默认 20000' },
          },
          required: ['command'],
        },
      },
    });
  }
  if (builtinBrowserEnabled()) {
    defs.push({
      type: 'function',
      function: {
        name: 'browser',
        description:
          '内置无头浏览器（Rust 原生自带插件，自动复用系统 Edge/Chrome，零额外安装）：每次调用执行一个动作。open 打开网址并返回紧凑页面快照（正文 + 可交互元素引用，如 e3）；read 重新读取当前页面快照；click / type / press / select 用快照中的 ref 操作元素（ref 失效时先 read）；scroll / wait / back / forward / reload 控制页面；screenshot 保存网页截图到本地；eval 执行页面 JavaScript（需「工作区内修改」或更高权限）；close 关闭浏览器释放资源。open/read/screenshot/wait/scroll/back/forward/reload/close 在「仅可查看」及以上可用；click/type/press/select/eval 需要「工作区内修改」及以上。浏览器在后台保活复用，空闲 5 分钟自动回收。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['open', 'read', 'click', 'type', 'press', 'select', 'scroll', 'wait', 'back', 'forward', 'reload', 'eval', 'screenshot', 'close'],
              description: '要执行的浏览器动作',
            },
            url: { type: 'string', description: 'open：要打开的网址（http/https/file/about:blank；省略协议时自动补全）' },
            ref: { type: 'string', description: '元素引用，来自最近一次页面快照，如 e3（click/type/select/scroll 使用）' },
            selector: { type: 'string', description: 'CSS 选择器（没有 ref 时用于定位元素）' },
            text: { type: 'string', description: 'type：要填入输入框的文本（会替换原内容）' },
            key: { type: 'string', description: 'press：按键，如 Enter / Escape / Tab / Backspace / ArrowDown / PageDown / 单个字符' },
            value: { type: 'string', description: 'select：要选择的选项值或显示文本' },
            direction: { type: 'string', enum: ['down', 'up', 'top', 'bottom'], description: 'scroll：滚动方向，默认 down' },
            amount: { type: 'integer', description: 'scroll：滚动像素，默认 700' },
            ms: { type: 'integer', description: 'wait：等待或条件等待的超时毫秒数（50–10000）' },
            expression: { type: 'string', description: 'eval：要执行的 JavaScript 表达式（支持 await，返回结果转为文本）' },
            full_page: { type: 'boolean', description: 'screenshot：是否截取整页，默认 false' },
            wait_ms: { type: 'integer', description: '动作完成后额外等待的毫秒数（默认 150–350，最大 10000）' },
            max_chars: { type: 'integer', description: '快照正文最多返回字符数，默认 4000，范围 200–20000' },
          },
          required: ['action'],
        },
      },
    });
  }
  return defs;
}

function fail(message, code = 'LOCAL_TOOL_ERROR') {
  return { ok: false, error: message, code, modelText: `工具执行失败：${message}`, ui: { kind: 'error', message } };
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / (1024 * 1024)).toFixed(2)} MB`;
}

export async function executeLocalFsTool(name, args, { mode, workspaceFolder = '', signal, sessionId = '', reviewed = false } = {}) {
  const curMode = normalizePermissionMode(mode);
  const a = args && typeof args === 'object' ? args : {};
  const gate = checkToolPermission(curMode, name, a, workspaceFolder);
  if (!gate.allowed) return fail(gate.message, gate.code);
  const root = String(workspaceFolder || '').trim();
  if (name === 'browser' && !builtinBrowserEnabled()) return fail('内置无头浏览器插件已停用，请到「插件」页重新开启后再试。', 'PLUGIN_DISABLED');
  if (signal?.aborted) return fail('已手动停止', 'ABORTED');

  try {
    // Every native tool call goes through the ToolHost pipeline
    // (validate → policy → autoReview gate → approval → execute → envelope → audit).
    const envelope = await callToolHost(name, a, curMode, root, sessionId, signal, reviewed === true);
    if (signal?.aborted) return fail('已手动停止', 'ABORTED');
    if (envelope.state === 'waiting_approval') {
      const msg = envelope.message || '该工具调用等待人工审批';
      return {
        ok: false,
        error: msg,
        code: 'WAITING_APPROVAL',
        jobId: envelope.jobId || '',
        modelText: `工具调用 ${name} 已暂停：${msg}。请到「运行中心」批准或拒绝（任务 ${envelope.jobId || ''}）。`,
        ui: { kind: 'error', message: msg, jobId: envelope.jobId || '' },
      };
    }
    const rawResult = envelope.result && typeof envelope.result === 'object' ? envelope.result : {};
    if (envelope.ok === false || rawResult.ok === false) {
      return fail(rawResult.error || envelope.error || '工具执行失败', rawResult.code || envelope.code || 'LOCAL_TOOL_ERROR');
    }
    const data = rawResult;
    if (envelope.state === 'cancelled' || data.cancelled) return fail('已手动停止', 'ABORTED');
    if (name === 'fs_list') {
      const entries = Array.isArray(data.entries) ? data.entries : [];
      const lines = entries.map((e) => `${e.type === 'dir' ? '[DIR] ' : '[FILE]'} ${e.name}${e.type === 'file' ? `  (${fmtBytes(e.size)})` : ''}  ${e.modifiedAt || ''}`);
      const header = `目录：${data.path}\n共 ${entries.length} 项${data.truncated ? '（已截断，仅显示前 200 项）' : ''}`;
      const text = `${header}\n${lines.length ? lines.join('\n') : '（空目录）'}`;
      return { ok: true, modelText: text.slice(0, 12000), ui: { kind: 'plain', path: data.path, count: entries.length } };
    }
    if (name === 'fs_read') {
      const content = String(data.content ?? '');
      const meta = `文件：${data.path}\n共 ${data.totalLines} 行，已读取 ${data.startLine}–${data.endLine} 行（${content.length} 字符）${data.truncated ? '；内容已截断，可增大 max_chars 或分段读取' : ''}`;
      const text = `${meta}\n\n${content}`;
      return { ok: true, modelText: text.slice(0, 16000), ui: { kind: 'plain', path: data.path, totalLines: data.totalLines, truncated: !!data.truncated } };
    }
    if (name === 'fs_search') {
      const items = Array.isArray(data.results) ? data.results : [];
      const lines = items.map((r) => (r.kind === 'name' ? `[文件] ${r.path}` : `[内容] ${r.path}:${r.line}: ${r.text}`));
      const text = `在 ${data.root} 搜索「${data.query}」：${items.length} 条结果${data.truncated ? '（结果已截断）' : ''}\n${lines.length ? lines.join('\n') : '（无匹配）'}`;
      return { ok: true, modelText: text.slice(0, 12000), ui: { kind: 'plain', root: data.root, query: data.query } };
    }
    if (name === 'fs_write') {
      const action = data.appended ? '已追加' : data.existed ? '已覆盖' : '已创建';
      const text = `${action}文件：${data.path}（写入 ${fmtBytes(data.bytes)}，UTF-8）`;
      return { ok: true, modelText: text, ui: { kind: 'plain', path: data.path } };
    }
    if (name === 'fs_edit') {
      const text = `已修改文件：${data.path}（替换 ${data.replaced} 处，当前 ${data.totalLines} 行）`;
      return { ok: true, modelText: text, ui: { kind: 'plain', path: data.path } };
    }
    if (name === 'fs_delete') {
      const text = `已删除${data.type === 'dir' ? '目录' : '文件'}：${data.path}`;
      return { ok: true, modelText: text, ui: { kind: 'plain', path: data.path } };
    }
    if (name === 'run_command') {
      const parts = [`退出码：${data.exitCode}${data.timedOut ? '（超时终止）' : ''}${data.cancelled ? '（已取消）' : ''}`, `工作目录：${data.cwd}`];
      if (data.stdout) parts.push(`stdout:\n${data.stdout}`);
      if (data.stderr) parts.push(`stderr:\n${data.stderr}`);
      if (!data.stdout && !data.stderr) parts.push('（无输出）');
      const text = parts.join('\n');
      return { ok: true, modelText: text.slice(0, 16000), ui: { kind: 'plain', exitCode: data.exitCode, timedOut: !!data.timedOut, cancelled: !!data.cancelled } };
    }
    if (name === 'browser') {
      const action = String(data.action || a.action || '').trim().toLowerCase();
      const url = String(data.url || '');
      const title = String(data.title || '');
      if (action === 'close') {
        const text = data.summary || (data.closed ? '无头浏览器已关闭并释放资源。' : '无头浏览器未启动，无需关闭。');
        return { ok: true, modelText: text, ui: { kind: 'browser', action, closed: !!data.closed } };
      }
      if (action === 'screenshot') {
        const text = `已保存网页截图：${data.path}\n网页：${title || '（无标题）'}\nURL：${url}\n大小：${fmtBytes(data.bytes)}${data.fullPage && Number(data.height) > 0 ? ` · 整页 ${Math.round(data.width)}×${Math.round(data.height)}` : ''}`;
        return {
          ok: true,
          modelText: text.slice(0, 4000),
          ui: { kind: 'browser', action, url, title, path: data.path || '', text: `已保存网页截图：${data.path}` },
        };
      }
      if (action === 'type') {
        const tgt = data.target && typeof data.target === 'object' ? data.target : {};
        const label = tgt.label ? ` "${tgt.label}"` : '';
        const text = data.summary || `已填写 ${tgt.tag || '输入框'}${label}（${String(a.text ?? '').length} 字符）`;
        return { ok: true, modelText: text.slice(0, 4000), ui: { kind: 'browser', action, url, title, text } };
      }
      if (action === 'eval') {
        const val = String(data.text ?? '');
        const text = `页面脚本结果${data.truncated ? '（已截断）' : ''}：\n${val || 'undefined'}`;
        return { ok: true, modelText: text.slice(0, 12000), ui: { kind: 'browser', action, url, title, text: val.slice(0, 1200), truncated: !!data.truncated } };
      }
      const lines = [];
      if (title || url) lines.push(`网页：${title || '（无标题）'}`, `URL：${url}`);
      if (action === 'open') lines.push(`已打开网页：${title || url}`);
      if (action === 'click') {
        const tgt = data.target && typeof data.target === 'object' ? data.target : {};
        lines.push(`已点击：${tgt.label || tgt.tag || '元素'}${data.newTab ? '（打开新标签页）' : ''}`);
      }
      if (action === 'select') {
        const tgt = data.target && typeof data.target === 'object' ? data.target : {};
        lines.push(`已选择：${tgt.label || tgt.value || ''}`);
      }
      if (action === 'press' && data.key) lines.push(`已按键：${data.key}`);
      if (action === 'scroll' && data.scroll && typeof data.scroll === 'object') {
        const y = Number(data.scroll.y);
        const max = Number(data.scroll.max);
        if (Number.isFinite(y)) lines.push(`滚动位置：${y}${Number.isFinite(max) ? ` / ${max}` : ''}`);
      }
      const textBody = String(data.text ?? '');
      if (textBody) {
        const meta = data.truncated ? `（正文已截断，共 ${data.textLength ?? textBody.length} 字符，仅展示前 ${textBody.length} 字符）` : '';
        lines.push(`正文${meta}：\n${textBody}`);
      } else {
        lines.push('（页面没有可见正文）');
      }
      const items = Array.isArray(data.interactive) ? data.interactive : [];
      if (items.length) {
        lines.push(`可交互元素（${items.length}）：`);
        for (const it of items.slice(0, 60)) {
          let line = `[${it.ref || '?'}] ${it.role || it.tag || 'element'}`;
          if (it.name) line += ` "${it.name}"`;
          if (it.type) line += ` (${it.type})`;
          if (it.placeholder) line += ` placeholder="${it.placeholder}"`;
          if (it.value) line += ` value="${it.value}"`;
          if (it.href) line += ` → ${it.href}`;
          if (it.disabled) line += ' [禁用]';
          lines.push(line);
        }
      }
      if (action === 'wait' && data.matched === false) lines.push('提示：等待条件超时，已返回当前页面快照。');
      else if (data.note) lines.push(`提示：${data.note}`);
      const text = lines.join('\n');
      return {
        ok: true,
        modelText: text.slice(0, 16000),
        ui: { kind: 'browser', action, url, title, text: textBody.slice(0, 1200), truncated: !!data.truncated, interactiveCount: items.length },
      };
    }
    return fail(`未知工具：${name}`);
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) return fail('已手动停止', 'ABORTED');
    return fail(err?.message || String(err));
  }
}