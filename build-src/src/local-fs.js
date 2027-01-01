// Local filesystem / command tools backed by the boundlss desktop bridge.
// Tool exposure is permission-driven; native endpoints re-check mode and path boundaries.
import { checkToolPermission, permissionCapabilities, normalizePermissionMode, isAbsoluteLocalPath } from './permissions.js';
import { state } from './state.js';

export function builtinBrowserEnabled() {
  return state.settings?.enableBrowser !== false;
}

export function builtinComputerEnabled() {
  return state.settings?.enableComputer !== false;
}

export function builtinDiagnoseFixEnabled() {
  return state.settings?.enableDiagnoseFix !== false;
}

export function builtinSkillsEnabled() {
  return state.settings?.enableSkills !== false;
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
          '列出本地目录中的文件与子目录（仅一层，最多 200 项），返回类型、大小与修改时间。path 省略时使用当前工作区文件夹；若当前工作区尚未绑定本地文件夹，必须传入绝对路径 path。也可传相对工作区文件夹的路径。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '要列出的目录路径；省略则使用工作区文件夹（工作区未绑定文件夹时必须传绝对路径）' },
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
            path: { type: 'string', description: '文件绝对路径；工作区已绑定文件夹时也可用相对工作区文件夹的路径' },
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
          '在目录中递归搜索文件名与文本内容（跳过 .git、node_modules、dist 等目录，单文件最多检查 512KB，最多返回 40 条）。path 省略时使用当前工作区文件夹；若当前工作区尚未绑定本地文件夹，必须传入绝对路径 path。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '要搜索的文件名片段或文本内容' },
            path: { type: 'string', description: '搜索起始目录；省略则使用工作区文件夹（工作区未绑定文件夹时必须传绝对路径）' },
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
  if (builtinComputerEnabled()) {
    defs.push({
      type: 'function',
      function: {
        name: 'computer',
        description:
          'Rust 原生电脑操作（Win32 API，零外部运行时）：每次调用执行一个动作。先用 list_apps / list_windows 找到目标窗口，再用 state 读取窗口与 Win32 控件树快照（返回 e1/e2… 控件引用）；click / type / press / set_value 优先用 ref，坐标 x/y 按目标窗口归一化 0-1000（x=0 最左、y=0 最上、500 居中）；screenshot 保存窗口 PNG 截图；drag / scroll 控制鼠标拖拽和滚轮；activate 激活窗口；close 清除会话绑定（不会关闭真实窗口）。关键操作后调用一次 state 或 screenshot 观察。只读动作 list_apps/list_windows/state/screenshot/close 在「仅可查看」及以上可用；activate/click/type/press/set_value/scroll/drag 需要「工作区内修改」及以上。Chromium/Electron/游戏自绘界面子控件不完整时，结合 screenshot 用归一化坐标操作。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['list_apps', 'list_windows', 'state', 'screenshot', 'activate', 'click', 'type', 'press', 'set_value', 'scroll', 'drag', 'close'],
              description: '要执行的电脑操作动作',
            },
            app: { type: 'string', description: '应用选择器：进程名 / 路径 / 窗口标题片段，或 pid:1234' },
            window: { type: 'string', description: '目标窗口 id（来自 list_windows，如 0x1A2B）；省略时使用当前绑定窗口' },
            ref: { type: 'string', description: '控件引用 e1/e2…（来自 state）；click / type 可选，set_value 必填' },
            x: { type: 'number', description: '窗口内归一化 X 坐标 0-1000（click / scroll 可选）' },
            y: { type: 'number', description: '窗口内归一化 Y 坐标 0-1000' },
            button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'click：鼠标按键，默认 left' },
            count: { type: 'integer', description: 'click：点击次数 1-4，默认 1' },
            text: { type: 'string', description: 'type：要输入的文本（支持中文/Unicode）' },
            key: { type: 'string', description: 'press：按键或组合键，如 Enter / Tab / ctrl+a / alt+F4；逗号分隔可发送多个' },
            value: { type: 'string', description: 'set_value：要设置的控件文本（可为空字符串）' },
            direction: { type: 'string', enum: ['up', 'down'], description: 'scroll：滚动方向，默认 down' },
            amount: { type: 'integer', description: 'scroll：滚动格数 1-30，默认 3' },
            from_x: { type: 'number', description: 'drag：起点归一化 X 0-1000' },
            from_y: { type: 'number', description: 'drag：起点归一化 Y 0-1000' },
            to_x: { type: 'number', description: 'drag：终点归一化 X 0-1000' },
            to_y: { type: 'number', description: 'drag：终点归一化 Y 0-1000' },
            include_elements: { type: 'boolean', description: 'state：是否枚举 Win32 子控件，默认 true' },
            max_elements: { type: 'integer', description: 'state：最多返回控件数，默认 120' },
          },
          required: ['action'],
        },
      },
    });
  }
  if (builtinDiagnoseFixEnabled()) {
    defs.push({
      type: 'function',
      function: {
        name: 'diagnose',
        description:
          'Rust 原生代码故障诊断基线：action=baseline 采集 git HEAD/分支/改动状态，并可通过 command 运行复现或测试命令，返回退出码、stdout/stderr、稳定指纹与 JSON 证据文件；修复后用 action=verify 并传入 baseline_fingerprint 与同一 command 复验。静态基线（不传 command）在「仅可查看」及以上可用；运行复现/测试命令需要「完全权限」或「自动审查」。配合 fs_read / fs_search / fs_edit / fs_write / 检查点完成根因级修复与回归验证。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['baseline', 'verify'], description: 'baseline：修复前基线；verify：修复后复验并与基线指纹比对' },
            cwd: { type: 'string', description: '项目/工作目录；省略时使用当前工作区文件夹' },
            command: { type: 'string', description: '复现命令或测试命令（PowerShell）；省略则只记录静态基线' },
            timeout_ms: { type: 'integer', description: '复现命令超时毫秒，1000-60000，默认 20000' },
            label: { type: 'string', description: '可选标签，用于标记本次基线' },
            baseline_fingerprint: { type: 'string', description: 'verify：baseline 返回的 fingerprint，用于判断失败指纹是否仍在' },
          },
          required: ['action'],
        },
      },
    });
  }
  defs.push({
      type: 'function',
      function: {
        name: 'polyglot',
        description:
          'Rust 原生多语言运行时与排障（底层核心能力，始终启用；不限于 Rust）：支持 JavaScript/TypeScript、Python、Java、Kotlin、C#/.NET、C/C++、Go、Ruby、PHP、Rust 等主流语言项目。action=detect 检测本机已安装的运行时与包管理器版本；action=analyze 扫描项目目录，自动识别主语言、框架、入口文件、依赖清单、推荐的 install/build/run/test/lint 命令与缺失工具链；action=run 执行项目命令并返回退出码、stdout/stderr、耗时与失败排障提示（可传 command，或传 task 由工具按语言选择主流包管理器命令，可加 language 指定语言）；action=troubleshoot 对项目与/或报错文本做离线+可选执行排障，返回错误分类、原因与修复建议。detect/analyze/静态 troubleshoot 在「仅可查看」及以上可用；run 与带 command/task 的 troubleshoot 需要「完全权限」或「自动审查」。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['detect', 'analyze', 'run', 'troubleshoot'], description: 'detect：检测运行时；analyze：分析项目；run：运行项目命令；troubleshoot：排查问题' },
            cwd: { type: 'string', description: '项目目录；省略时使用当前工作区文件夹' },
            language: { type: 'string', description: '可选语言标识（如 javascript / python / java / kotlin / csharp / cpp / go / ruby / php / rust），run 按 task 选命令时尤其有用' },
            task: { type: 'string', enum: ['install', 'build', 'run', 'test', 'lint'], description: 'run/troubleshoot：要执行的项目任务，自动选择对应语言的推荐命令' },
            command: { type: 'string', description: 'run/troubleshoot：直接指定要执行的命令（PowerShell）；不传则按 task 自动解析' },
            error: { type: 'string', description: 'troubleshoot：要分析的报错文本或日志片段' },
            timeout_ms: { type: 'integer', description: 'run/troubleshoot 执行命令的超时毫秒数，1000-60000，默认 60000' },
          },
          required: ['action'],
        },
      },
    });
  // v1.4: the nine legacy skill/design definitions stay below only as a migration
  // reference; the model receives the single consolidated `skill` hub tool instead.
  const _legacySkillDefs = [
    {
      type: 'function',
      function: {
        name: 'skill_list',
        description:
          '列出已内置与已安装的真实 SKILL.md 技能（命令、名称、描述、知识包来源、路径）。默认只返回索引以节省 Token；需要正文时用 skill_read 按需读取。',
        parameters: {
          type: 'object',
          properties: {
            include_content: { type: 'boolean', description: '是否内联 SKILL.md 全文，默认 false（不推荐）' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'skill_read',
        description:
          '按需读取内置知识包或已安装技能的完整文本。可传相对路径（如 apple-design/SKILL.md、apple-design/references/hig/...md、modern-web-guidance/guides/...md、demolab/deep-research/SKILL.md、ecc/tdd-workflow/SKILL.md、installed/<name>/SKILL.md），也可直接传技能命令名（如 apple-design / web / tdd）。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '技能/知识文件相对路径' },
            name: { type: 'string', description: '技能命令名或包名（path 为空时使用）' },
            max_chars: { type: 'integer', description: '最多返回字符数，默认 40000，最大 120000' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'skill_search',
        description:
          '在内置知识包（完整 Apple HIG 原文、modern-web-guidance 217 篇指南、demolab、ECC 技能）和已安装技能中全文检索，返回 path、标题、行号和短摘录；再调用 skill_read 读取全文。scope 可选 all / hig / web / demolab / ecc / installed。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '检索关键词（中英文均可）' },
            scope: { type: 'string', description: '范围：all/hig/web/demolab/ecc/installed，默认 all' },
            limit: { type: 'integer', description: '返回条数 1–30，默认 8' },
          },
          required: ['query'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ui_hig_search',
        description: '在完整内置的 Apple HIG 原文中全文检索，返回「文件.md › 行号」与摘录，用于设计审查时引用带出处的规范。可先用英文关键词（contrast、tab bar、Liquid Glass、accessibility）。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '关键词（中英文均可）' },
            limit: { type: 'integer', description: '返回条数 1–20，默认 6' },
          },
          required: ['query'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'web_guidance_search',
        description: '在完整内置的 217 篇 modern-web-guidance 指南中检索现代 HTML/CSS/JS 最佳实践，返回 path 与摘录，再用 skill_read 读取全文。写 Web 界面或排查现代 CSS 问题前优先检索。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '关键词，如 dialog / container query / view transition' },
            limit: { type: 'integer', description: '返回条数 1–20，默认 6' },
          },
          required: ['query'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ui_contrast_check',
        description: '确定性 WCAG 2.x 颜色对比度检查：传 foreground/background，或 pairs 数组批量检查；返回 ratio、AA/AAA 是否通过、等级与所需阈值。支持 #rgb/#rrggbb/rgb()/rgba()/常见命名色；背景必须不透明。',
        parameters: {
          type: 'object',
          properties: {
            foreground: { type: 'string', description: '前景色（文字色）' },
            background: { type: 'string', description: '背景色' },
            large: { type: 'boolean', description: '是否大字号（≥24px 或 ≥18.66px 粗体）' },
            level: { type: 'string', enum: ['AA', 'AAA'], description: '目标等级，默认 AA' },
            pairs: { type: 'array', description: '批量检查：每项 {name, foreground, background, large?}', items: { type: 'object' } },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ui_color_tokens_lint',
        description: '只读静态检查 CSS 自定义属性：统计 token、发现重复定义、找出未走 token 的原始颜色，存在 --bg/--text 类 token 时自动检查 AA 对比度。传 path（CSS 文件）或 content。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'CSS 文件路径' },
            content: { type: 'string', description: '或直接传 CSS 文本' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ui_a11y_lint',
        description: '只读静态无障碍检查（HTML/JSX/CSS）：图片 alt、按钮可访问名称、输入框标签、html lang、正数 tabindex、禁止缩放、target=_blank rel、移除 outline 无替代焦点、非交互元素绑点击等。传 path 或 content。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'HTML/JSX/CSS 文件路径' },
            content: { type: 'string', description: '或直接传文本内容' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'skill_doctor',
        description: '检查内置技能/知识包是否完整、本地技能目录状态、GEMINI_API_KEY 是否配置，并返回统一错误码目录（BAD_INPUT/NEED_SETUP/NOT_FOUND/RATE_LIMITED/UPSTREAM_BROKEN 等）。',
        parameters: { type: 'object', properties: {}, required: [] },
      },
    },
  ];
  if (builtinSkillsEnabled()) {
    defs.push({
      type: 'function',
      function: {
        name: 'skill',
        description:
          '唯一技能/知识/设计入口（单个省 Token 插件，自动路由）。优先用 action="auto" 并传 task（用户任务的自然语言描述）：系统自动选出最匹配的技能，只返回该技能元数据并自动加载其 SKILL.md，不要先调用 list 再逐个读取；未命中则不加载任何技能。也可用 skill 指定技能命令名（apple-design / web / frontend-design / deep-research / research-visuals / plan-orchestrate / council / santa-method / click-path-audit / skill-comply / tdd / compact / 已安装技能）。需要补充原文时再按需调用：action="read"（path 或 name）、action="search"（全库检索，scope 可选 all/hig/web/demolab/ecc/installed）、action="hig"（Apple HIG 原文）、action="web"（modern-web-guidance 217 篇）、action="list"（技能索引）、action="doctor"（体检与错误码）。设计质量检查：action="contrast"（WCAG 对比度，传 foreground+background 或 pairs）、action="tokens"（CSS 变量与对比度）、action="a11y"（无障碍静态检查，传 path 或 content）。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['auto', 'list', 'read', 'search', 'doctor', 'hig', 'web', 'contrast', 'tokens', 'a11y'],
              description: 'auto 自动选技能并加载正文（首选）；其余动作按需调用',
            },
            task: { type: 'string', description: 'auto：用自然语言描述用户任务，系统自动匹配技能' },
            skill: { type: 'string', description: 'auto：可选，强制指定技能命令名（如 apple-design / web / tdd）' },
            path: { type: 'string', description: 'read/tokens/a11y：技能或知识文件相对路径，或 CSS/HTML 文件路径' },
            name: { type: 'string', description: 'read：可选技能命令名' },
            query: { type: 'string', description: 'search/hig/web：检索关键词（中英文均可）' },
            scope: { type: 'string', description: 'search：all/hig/web/demolab/ecc/installed，默认 all' },
            limit: { type: 'integer', description: 'search/hig/web：返回条数上限' },
            max_chars: { type: 'integer', description: 'auto/read：正文最多返回字符数' },
            include_content: { type: 'boolean', description: 'list：是否内联全文，默认 false' },
            foreground: { type: 'string', description: 'contrast：前景色' },
            background: { type: 'string', description: 'contrast：背景色（必须不透明）' },
            large: { type: 'boolean', description: 'contrast：是否大字号' },
            level: { type: 'string', enum: ['AA', 'AAA'], description: 'contrast：目标等级，默认 AA' },
            pairs: { type: 'array', description: 'contrast：批量检查项 [{name,foreground,background,large?}]', items: { type: 'object' } },
            content: { type: 'string', description: 'tokens/a11y：直接传 CSS/HTML 文本' },
          },
          required: ['action'],
        },
      },
    });
  }
  const memActions = ['list', 'snapshot', ...(caps.fsWrite ? ['write', 'promote', 'archive'] : [])];
  const planActions = ['list', 'get', 'pending', ...(caps.fsWrite ? ['create', 'update', 'annotate', 'resolve', 'verdict'] : [])];
  const cronActions = ['list', 'preflight', ...(caps.fsWrite ? ['create', 'update', 'delete', 'run-now', 'claim', 'result'] : [])];
  const docActions = ['status', ...(caps.fsWrite ? ['convert'] : [])];
  defs.push(
    {
      type: 'function',
      function: {
        name: 'memory',
        description:
          '长期记忆（本地持久，零外部依赖）。action=list 列出条目；action=snapshot 查看/刷新当前会话冻结快照；写动作（需工作区写权限）：write 写入一条（默认 unreviewed 仅作上下文，用户级 USER 必须 explicitUserRequest:true）、promote 设为已审核、archive 归档。会话开始时自动冻结快照；中途修改只落盘并在下一条用户消息附变更注记。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: memActions, description: '动作，默认 list' },
            id: { type: 'string', description: 'promote/archive：条目 id' },
            title: { type: 'string', description: 'write：标题（可选）' },
            content: { type: 'string', description: 'write：记忆内容' },
            level: { type: 'string', enum: ['memory', 'rules', 'user'], description: 'write：层级，默认 memory' },
            workspaceId: { type: 'string', description: 'write/snapshot：工作区 id（可选）' },
            sessionId: { type: 'string', description: 'snapshot：会话 id（可选）' },
            refresh: { type: 'boolean', description: 'snapshot：重新冻结快照' },
            explicitUserRequest: { type: 'boolean', description: 'write：用户明确要求记住（USER 级必填 true）' },
            includeArchived: { type: 'boolean', description: 'list：是否包含已归档' },
          },
          required: ['action'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'session_search',
        description: '本地检索已同步的历史会话（纯关键词，零 LLM 调用），返回 sessionId、标题、角色、消息序号、得分与摘录。用于回顾“之前聊过什么”，不要凭空猜测历史内容。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '关键词（空格或中英标点分隔；中文长词自动补二元组）' },
            limit: { type: 'integer', description: '返回条数 1–50，默认 10' },
          },
          required: ['query'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'plan_canvas',
        description:
          'Plan Canvas 计划画布（本地 Markdown 计划 + 批注 + 审批）。读动作：list 列表、get 查看（含批注/verdict/pending 反馈）、pending 查询待处理反馈；写动作（需工作区写权限）：create 创建、update 修改正文（带 expectedVersion；正文变化 version+1 并清空 verdict）、annotate 添加批注、resolve 解决批注、verdict 审批（approve/request-changes）。待处理批注或 request-changes 会在回合结束时推回主智能体。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: planActions, description: '动作，默认 list' },
            id: { type: 'string', description: '计划 id（get/update/annotate/resolve/verdict/pending）' },
            title: { type: 'string', description: 'create/update：标题' },
            content: { type: 'string', description: 'create/update：Markdown 正文' },
            sourcePath: { type: 'string', description: 'create：来源文件路径（可选）' },
            sessionId: { type: 'string', description: 'create：来源会话 id（可选）' },
            expectedVersion: { type: 'integer', description: 'update：期望版本，冲突返回 VERSION_CONFLICT' },
            note: { type: 'string', description: 'update/resolve/verdict：说明（可选）' },
            selector: { type: 'string', description: 'annotate：定位选择器，默认 plan' },
            snippet: { type: 'string', description: 'annotate：原文摘录（可选）' },
            comment: { type: 'string', description: 'annotate：批注内容' },
            author: { type: 'string', description: 'annotate：作者（可选）' },
            annotationId: { type: 'string', description: 'resolve：批注 id' },
            decision: { type: 'string', enum: ['approve', 'request-changes'], description: 'verdict：审批决定' },
            version: { type: 'integer', description: 'verdict：可选版本' },
          },
          required: ['action'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'cron',
        description:
          '本地定时任务（仅在 boundlss 运行时由前端触发；调度前预检，缺配置零模型调用）。支持 every:N、每N分钟、cron（分 时 日 月 周）。读动作：list、preflight；写动作（需工作区写权限）：create、update、delete、run-now、claim、result。缺模型/技能/命令依赖返回 blocked_config；cron 不自动执行 shell 命令。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: cronActions, description: '动作，默认 list' },
            id: { type: 'string', description: '任务 id（update/delete/run-now/result 等）' },
            name: { type: 'string', description: 'create/update：任务名' },
            schedule: { type: 'string', description: 'create/update：调度表达式' },
            prompt: { type: 'string', description: 'create/update：任务提示词' },
            workspaceId: { type: 'string', description: 'create：工作区 id（可选）' },
            sessionId: { type: 'string', description: 'create：绑定会话 id（可选）' },
            modelConfigured: { type: 'boolean', description: '预检/claim：模型是否已配置（可选）' },
            enabled: { type: 'boolean', description: 'create/update：是否启用' },
            reschedule: { type: 'boolean', description: 'update：是否重算下次时间' },
            requiresSkills: { type: 'array', items: { type: 'string' }, description: 'create/update：依赖技能名列表' },
            requiresCommands: { type: 'array', items: { type: 'string' }, description: 'create/update：依赖命令列表' },
            command: { type: 'string', description: 'create/update：仅检查，不会自动执行 shell 命令' },
            now: { type: 'integer', description: 'claim：当前毫秒时间（可选）' },
            status: { type: 'string', enum: ['done', 'error', 'blocked_config'], description: 'result：执行结果状态' },
            summary: { type: 'string', description: 'result：执行摘要' },
          },
          required: ['action'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'document_convert',
        description:
          '本地文档转 Markdown 能力包。action=status 探测 MinerU 4.x；action=convert 转换工作区文件：文本类（txt/md/json/csv/log/html/xml/yaml）内置直接转换；Office/OFD/PDF 需要 MinerU 4.x，未安装返回 NEED_SETUP 与安装说明（不会自动下载模型）。remote 永远禁用，全部本地处理。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: docActions, description: 'status 或 convert' },
            path: { type: 'string', description: 'convert：工作区内文件路径' },
            tier: { type: 'string', enum: ['flash', 'basic', 'standard'], description: 'convert：MinerU 档位（Office/OFD 仅 flash）' },
            remote: { type: 'boolean', description: 'convert：远端转换（固定拒绝）' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'solver',
        description: '确定性本地求解器（内置，零外部依赖）。action=status 查看；action=assignment 用匈牙利算法求最小总成本指派（需 cost 矩阵 n×m 且 n≤m，返回最优指派、总成本与假设）；action=schedule 用确定性贪心列表调度求并行机排程（tasks 含 id/duration/deps，machines 可选，返回排程、makespan 与假设；非最优）。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['status', 'assignment', 'schedule'], description: '动作，默认 status' },
            cost: { type: 'array', items: { type: 'array', items: { type: 'number' } }, description: 'assignment：成本矩阵' },
            tasks: { type: 'array', items: { type: 'object' }, description: 'schedule：任务数组 [{id,duration,deps?}]' },
            machines: { type: 'integer', description: 'schedule：并行机器数（可选）' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'writing_voice_stats',
        description: '中文文风体检（纯本地）。传 text 或工作区文件 path，返回字符/句子统计、平均句长与标准差、套话命中、套话密度、四字排比密度、顿号密度、分数、问题列表与证据片段。用于改写前诊断或成稿自检。',
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: '直接传待检文本' },
            path: { type: 'string', description: '或传工作区文本文件路径' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'http_fetch',
        description: '受控只读抓取公开 http/https 页面（本机 curl，无自定义请求头、不带账号密码，最多重定向 3 次、2.5MB、30 秒）。用于 RSS / GitHub Releases 等公开来源；只返回文本，不会后台自动联网，不携带用户密钥。',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'http:// 或 https:// 公开地址' },
            maxChars: { type: 'integer', description: '返回文本最大字符数，默认 20000，最多 200000' },
            timeoutSec: { type: 'integer', description: '超时秒数，默认 15，范围 3-30' },
          },
          required: ['url'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'transcribe_audio',
        description: '可选本地语音转写（whisper.cpp sidecar，完全离线、不上传音频、不自动下载模型）：action=status 探测环境与模型；action=transcribe 传入用户明确选择的本地音频 path（wav/mp3/m4a/flac/ogg/mp4/webm/aac），可选 model、language，使用 2 线程转写并写入数据目录 transcripts/<文件名>.md。未安装或缺少模型返回 NEED_SETUP 和安装说明。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['status', 'transcribe'], description: '默认 status' },
            path: { type: 'string', description: 'transcribe：用户明确选中的本地音频路径' },
            model: { type: 'string', description: '可选：ggml 模型路径；省略则用数据目录 models/whisper/ggml-*.bin' },
            language: { type: 'string', description: '可选：auto 或 zh/en/ja 等语言码' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'daily_brief',
        description: 'Horizon 风格每日简报（本地确定性整理）：action=status 查看已有简报；action=save 传 date（YYYY-MM-DD，可省略为今天）与 items=[{title,url,summary,score,source}]，按 score 降序、maxItems（默认 8，最多 30）截断、跨日 URL 去重后写入数据目录 daily-brief/YYYY-MM-DD.md。只整理真实抓取并打分的条目，不编造内容；可与 cron + http_fetch 配合。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['status', 'save'], description: '默认 status' },
            date: { type: 'string', description: 'save：YYYY-MM-DD，省略为今天（UTC+8）' },
            maxItems: { type: 'integer', description: 'save：最多收录条数，默认 8' },
            items: {
              type: 'array',
              description: 'save：已抓取并批量打分的条目',
              items: {
                type: 'object',
                properties: {
                  title: { type: 'string' },
                  url: { type: 'string' },
                  summary: { type: 'string' },
                  score: { type: 'number' },
                  source: { type: 'string' },
                },
              },
            },
          },
          required: [],
        },
      },
    },
  );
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
  if (!localBridgeAvailable()) return fail('本地工具仅在 boundlss 桌面版可用。', 'DESKTOP_ONLY');
  const root = String(workspaceFolder || '').trim();
  const pathArg = String(a.path || '').trim();
  if (!root) {
    const defaultPathTool = name === 'fs_list' || name === 'fs_search';
    const relativePathTool = ['fs_read', 'fs_write', 'fs_edit', 'fs_delete'].includes(name) && !!pathArg && !isAbsoluteLocalPath(pathArg);
    if (defaultPathTool ? !pathArg : relativePathTool) {
      const message = defaultPathTool
        ? '当前工作区尚未绑定本地文件夹：请在「工作区 → 本地文件夹」选择一个文件夹，或传入绝对路径后再试。'
        : '当前工作区尚未绑定本地文件夹，无法解析相对路径：请先绑定本地文件夹，或改用绝对路径。';
      return {
        ok: false,
        error: message,
        code: 'WORKSPACE_FOLDER_REQUIRED',
        modelText: `未执行：${message} 不要重复调用相同参数；请直接简短告知用户到「工作区 → 本地文件夹」点击「选择文件夹」，或请用户提供绝对路径/改用绝对路径后继续。`,
        ui: { kind: 'workspace-required', message, action: 'open-workspace-folder' },
      };
    }
  }
  if (name === 'browser' && !builtinBrowserEnabled()) return fail('内置无头浏览器插件已停用，请到「插件」页重新开启后再试。', 'PLUGIN_DISABLED');
  if (name === 'computer' && !builtinComputerEnabled()) return fail('Rust 电脑操作能力已停用，请到「插件」页重新开启后再试。', 'PLUGIN_DISABLED');
  if (name === 'diagnose' && !builtinDiagnoseFixEnabled()) return fail('Rust 诊断修复能力已停用，请到「插件」页重新开启后再试。', 'PLUGIN_DISABLED');
  if (name === 'skill' && !builtinSkillsEnabled()) return fail('技能中枢插件已停用，请到「插件」页重新开启后再试。', 'PLUGIN_DISABLED');
  if (signal?.aborted) return fail('已手动停止', 'ABORTED');

  try {
    // Every native tool call goes through the ToolHost pipeline
    // (validate → policy → autoReview gate → approval → execute → envelope → audit).
    const execArgs = { ...a };
    if (name === 'plan_canvas' && sessionId && !String(execArgs.sessionId || '').trim()) execArgs.sessionId = sessionId;
    const envelope = await callToolHost(name, execArgs, curMode, root, sessionId, signal, reviewed === true);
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
      const msg = rawResult.error || envelope.error || '工具执行失败';
      const code = rawResult.code || envelope.code || 'LOCAL_TOOL_ERROR';
      const hint = rawResult.hint || envelope.hint || '';
      const nextAction = rawResult.nextAction || envelope.nextAction || '';
      const retryable = rawResult.retryable ?? envelope.retryable;
      return {
        ok: false,
        error: msg,
        code,
        hint,
        retryable,
        nextAction,
        modelText: `工具执行失败（${code}）：${msg}${hint ? `\n提示：${hint}` : ''}${nextAction ? `\n下一步：${nextAction}` : ''}${retryable === false ? '\n（此错误不应使用相同参数盲目重试）' : ''}`,
        ui: { kind: 'error', message: msg, code, hint },
      };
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
    if (name === 'computer') {
      const action = String(data.action || a.action || '').trim().toLowerCase();
      const text = String(data.text || '');
      const win = data.window && typeof data.window === 'object' ? data.window : {};
      if (action === 'screenshot') {
        const summary = text || `已截取窗口截图：${data.path || ''}`;
        return {
          ok: true,
          modelText: summary.slice(0, 4000),
          ui: {
            kind: 'computer',
            action,
            path: data.path || '',
            title: win.title || '',
            text: `已保存窗口截图：${data.path || ''}`,
          },
        };
      }
      const fallback = action === 'list_apps' ? '已读取当前可见应用。' : action === 'list_windows' ? '已读取当前可见窗口。' : `电脑操作 ${action || 'computer'} 已完成。`;
      const modelText = (text || fallback).slice(0, 16000);
      return {
        ok: true,
        modelText,
        ui: { kind: 'computer', action, title: win.title || '', text: modelText.slice(0, 1200) },
      };
    }
    if (name === 'diagnose') {
      const action = String(data.action || a.action || 'baseline').trim().toLowerCase();
      const cls = String(data.classification || '');
      const fp = String(data.fingerprint || '');
      const head = `诊断${action === 'verify' ? '复验' : '基线'} · ${cls || 'unknown'} · 指纹 ${fp || '（无）'}`;
      const text = String(data.text || '');
      const modelText = (text || head).slice(0, 16000);
      return {
        ok: true,
        modelText,
        ui: {
          kind: 'diagnose',
          action,
          classification: cls,
          fingerprint: fp,
          path: data.path || '',
          text: modelText.slice(0, 1600),
        },
      };
    }
    if (name === 'polyglot') {
      const action = String(data.action || a.action || 'analyze').trim().toLowerCase();
      const text = String(data.text || '');
      const modelText = (text || `多语言运行时 ${action} 已完成。`).slice(0, 16000);
      return {
        ok: true,
        modelText,
        ui: {
          kind: 'polyglot',
          action,
          cwd: data.cwd || '',
          primaryLanguage: data.primaryLanguage || '',
          command: data.command || '',
          exitCode: data.exitCode === undefined ? null : data.exitCode,
          text: modelText.slice(0, 2400),
        },
      };
    }
    if (
      name === 'skill' ||
      name === 'skill_list' ||
      name === 'skill_read' ||
      name === 'skill_search' ||
      name === 'skill_doctor' ||
      name === 'ui_hig_search' ||
      name === 'web_guidance_search' ||
      name === 'ui_contrast_check' ||
      name === 'ui_color_tokens_lint' ||
      name === 'ui_a11y_lint'
    ) {
      const text = String(data.text || data.content || '').trim();
      const modelText = (text || `${name} 已完成。`).slice(0, 16000);
      const skillAction = name === 'skill' ? String(a.action || data.action || 'auto').trim().toLowerCase() : '';
      const isDesign = name === 'skill'
        ? ['contrast', 'tokens', 'a11y'].includes(skillAction)
        : name.startsWith('ui_') || name === 'web_guidance_search';
      const selected = data.skill && typeof data.skill === 'object' ? data.skill : null;
      const meta = isDesign
        ? [data.source || '', data.allPass === false ? '存在未通过项' : '', data.errorCount ? `${data.errorCount} 个错误` : ''].filter(Boolean).join(' · ')
        : skillAction === 'auto'
          ? (selected ? `/${selected.command} · ${selected.name}` : '未命中专用技能')
          : [data.path || data.query || data.task || '', data.count !== undefined ? `${data.count} 条` : '', data.truncated ? '已截断' : ''].filter(Boolean).join(' · ');
      return {
        ok: true,
        modelText,
        ui: {
          kind: isDesign ? 'design' : 'skill',
          tool: name === 'skill' ? `skill:${skillAction || 'auto'}` : name,
          action: skillAction,
          title: meta,
          text: modelText.slice(0, 4000),
          source: data.source || '',
          path: data.path || '',
          skill: selected ? { command: selected.command || '', name: selected.name || '', score: selected.score } : null,
          matched: data.matched !== false,
        },
      };
    }
    if (
      name === 'memory' ||
      name === 'session_search' ||
      name === 'plan_canvas' ||
      name === 'cron' ||
      name === 'document_convert' ||
      name === 'solver' ||
      name === 'writing_voice_stats' ||
      name === 'http_fetch' ||
      name === 'transcribe_audio' ||
      name === 'daily_brief'
    ) {
      let text = String(data.text || data.content || '').trim();
      if (!text) {
        try {
          text = JSON.stringify(data).slice(0, 6000);
        } catch {
          text = `${name} 已完成。`;
        }
      }
      const modelText = (text || `${name} 已完成。`).slice(0, 24000);
      const planObj = name === 'plan_canvas' && data.plan && typeof data.plan === 'object' ? data.plan : null;
      const planUi = planObj
        ? {
            planId: String(planObj.id || ''),
            planTitle: String(planObj.title || ''),
            planVersion: Math.max(1, Number(planObj.version) || 1),
            planAction: String(data.action || a.action || ''),
          }
        : {};
      return {
        ok: true,
        modelText,
        ui: {
          kind: 'plain',
          tool: name,
          action: String(a.action || data.action || ''),
          title: `${name}${a.action ? `:${a.action}` : ''}`,
          text: modelText.slice(0, 4000),
          ...planUi,
        },
      };
    }
    return fail(`未知工具：${name}`);
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) return fail('已手动停止', 'ABORTED');
    return fail(err?.message || String(err));
  }
}