# boundlss 插件开发指南（插件平台 2.0）

boundlss 的插件模块是一个 **桌面端本地插件插槽平台**：把外部能力（工具、系统提示词、钩子、斜杠命令、四类 UI 插槽）插进工作台，并接入主智能体、子智能体、五档权限、运行中心与审计。它参考 DeepSeek Harness / Cordis 插件的 `apply(ctx, config)`、`Config = z.object(...)`、`defineTool(...)` 形态，方便把现成 DSH 插件经兼容预检后植入；但页面、加载链、能力门控、UI 插槽运行时与垫片均为 boundlss 独立实现。

![插件流程图](https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/plugin-flow.svg)

> 当前插件运行时版本：`1.5.0`。界面不显示版本号，“当前运行时版本”仅用于清单 `engines.boundlss` 兼容判断；`>=1.2.0` 的旧插件仍兼容。DSH 0.4 旧插件可通过 `POST /api/plugins/dsh/rpc` 的兼容桥（`listBundles / listVersionExemptions / setVersionExemption / listVersions / updateBundle`）查询版本、设置豁免与兼容更新。

## 1. 快速开始：写一个清单 v2 插件

新建目录 `my-first-plugin/`：

```text
my-first-plugin/
├─ plugin.json
├─ index.js
└─ icon.svg        （可选）
```

`plugin.json`：

```json
{
  "manifestVersion": 2,
  "id": "my-first-plugin",
  "name": "我的第一个插件",
  "version": "1.0.0",
  "description": "清单 v2 示例：工具 + 右侧面板 + 设置卡片",
  "icon": "icon.svg",
  "entry": "index.js",
  "engines": { "boundlss": ">=1.2.0" },
  "capabilities": ["tools", "ui.slot"],
  "contributes": {
    "tools": ["text_summarize_head"],
    "panels": [{ "id": "starter-panel", "title": "文本摘要", "icon": "fileText", "mode": "interactive" }],
    "settings": [{ "id": "starter-settings", "title": "文本摘要设置", "icon": "settings", "mode": "interactive" }]
  }
}
```

`index.js`：

```js
export function apply(ctx) {
  ctx.tools.register({
    name: "text_summarize_head",
    description: "截取一段文本的开头并统计长度。",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "要截取的文本" },
        limit: { type: "number", description: "最多保留的字符数，默认 120" },
      },
      required: ["text"],
      additionalProperties: false,
    },
    async execute(args) {
      const text = String(args?.text || "");
      const limit = Math.max(10, Math.min(1000, Number(args?.limit) || 120));
      const head = text.length > limit ? text.slice(0, limit) + "…" : text;
      return `总长度 ${text.length}，展示前 ${Math.min(text.length, limit)} 字：\n${head}`;
    },
  });

  ctx.ui.panel({
    id: "starter-panel",
    mode: "interactive",
    render(view) {
      const d = view.data || {};
      return `<div class="plugin-panel">
        <p>最近一次摘要：${d.last || "（还没有记录）"}</p>
        <input data-plugin-field="text" value="${d.text || ""}" placeholder="粘贴一段文本">
        <button data-plugin-action="save">生成摘要</button>
      </div>`;
    },
    onAction(action, payload, view) {
      const text = String(payload.fields.text || "");
      const summary = text.length > 60 ? text.slice(0, 60) + "…" : text;
      view.setData({ last: summary, text });
      view.toast("已更新摘要");
    },
  });

  ctx.ui.settings({
    id: "starter-settings",
    mode: "interactive",
    render(view) {
      const note = view.data.note || "";
      return `<div class="plugin-card">
        <input data-plugin-field="note" value="${note}" placeholder="写一条备注">
        <button data-plugin-action="save">保存备注</button>
        <p>当前备注：${note || "（空）"}</p>
      </div>`;
    },
    onAction(action, payload, view) {
      view.setData({ note: String(payload.fields.note || "") });
      view.toast("备注已保存");
    },
  });
}
```

植入步骤：

1. 启动 boundlss 桌面版，点击左侧“插件”。
2. 点「植入插件」→“选择插件文件夹”，选择 `my-first-plugin` 整个文件夹。
3. 弹窗会先调用预检接口并显示清单版本、能力 chip、贡献点、错误/提示数量；通过后点击植入。
4. 插件出现在“已植入插件”列表；卡片显示状态灯与 `1 个工具`、面板/设置/输入动作/渲染器/命令计数。
5. 在对话里输入“帮我截取开头并统计长度：……”，模型会调用 `text_summarize_head`；在会话右侧任务面板可看到「文本摘要」Tab；设置 → 插件扩展里可看到交互设置卡片。

也可以从插件页「官方示例与插件模板」一键创建模板或植入 3 个官方示例，再照着修改。

## 2. 插件清单 v2

boundlss 读取插件目录下的 `plugin.json`（优先）与 `package.json`。字段合并规则：

| 字段 | 来源优先级 | 说明 |
| --- | --- | --- |
| `manifestVersion` | `plugin.json.manifestVersion` → `package.json.manifestVersion` → `package.json.boundlss.manifestVersion` | `2` 进入清单 v2（启用能力门控与 UI 插槽）；缺省或 `1` 进入兼容模式 |
| `id` | `plugin.json.id` → `package.json.name` → 目录名 | 只允许小写字母、数字、`-`、`_`；作为安装目录名与 `/plugins/<id>/` 路由段 |
| `name` | `plugin.json.name` → `package.json.name` | 卡片显示名 |
| `version` | `plugin.json.version` → `package.json.version` | 缺省 `0.0.0` |
| `description` | `plugin.json.description` → `package.json.description` | 卡片副标题 |
| `icon` | `plugin.json.icon` → `package.json.icon` | 插件目录内相对路径，仅允许 `.svg` / `.png`；缺省显示首字母 |
| `entry` | `plugin.json.entry` → `package.json.boundlss.entry` → `package.json.main` → `exports["."]` → `index.js` | ESM 入口文件，相对路径，禁止 `..` |
| `capabilities` | `plugin.json.capabilities` → `package.json.capabilities` → `package.json.boundlss.capabilities` | **仅清单 v2 生效**，见下表；未声明即不可使用对应能力 |
| `contributes` | `plugin.json.contributes` → `package.json.contributes` → `package.json.boundlss.contributes` | **仅清单 v2 生效**，声明工具/提示词/钩子/命令/UI 插槽名称与模式 |
| `engines.boundlss` | `plugin.json.engines.boundlss` → `package.json.engines.boundlss` | 运行时版本范围，如 `>=1.2.0`；不满足会在预检阶段阻止安装 |
| 兼容徽章 | 自动判断 | `package.json` 含 `dsh`、`cordis`、名称以 `dsh-` 开头、依赖 `@deepseek-ai/dsh-tools` 之一 → **DSH 兼容**；含 `plugin.json` 或 `boundlss` 字段 → **boundlss 原生** |

清单 v2 可选辅助字段：`compatMode`、`runtimeName` 等保留字段不参与门控；不要在清单里写 `permissions`（已由 `capabilities` 取代）。

### 2.1 能力清单（`capabilities`）

| 能力 | 允许的 API / 行为 | 未声明时 |
| --- | --- | --- |
| `tools` | `ctx.tools.register` 注册插件工具，并列入 `contributes.tools` | 抛 `CAPABILITY_DENIED`，插件激活失败 |
| `prompts` | `ctx.systemPrompt.section` 注入系统提示词段，名称列入 `contributes.prompts` | 抛 `CAPABILITY_DENIED` |
| `hooks` | `ctx.on('tools/post-execute' \| 'agent/pre-step')`，事件列入 `contributes.hooks` | 抛 `CAPABILITY_DENIED` |
| `commands` | `ctx.commands.register` / `ctx.command` 注册 `/斜杠命令`，列入 `contributes.commands` | 抛 `CAPABILITY_DENIED` |
| `ui.slot` | `ctx.ui.panel / settings / inputAction / renderer` 四类 UI 插槽 | 抛 `CAPABILITY_DENIED` |
| `storage` | `ctx.storage.get / set / remove` | 抛 `CAPABILITY_DENIED` |
| `fs.read` | `ctx.fs` 读操作与 `node:fs` 垫片读操作（`stat/readFile/readdir/exists/realpath` 等） | 抛 `CAPABILITY_DENIED` |
| `fs.write` | `ctx.fs` 写操作与 `node:fs` 垫片写操作（`writeFile/appendFile/mkdir/unlink/rm/rename/mkdtemp` 等） | 抛 `CAPABILITY_DENIED` |
| `http.fetch` | `ctx.http.fetch` / `ctx.fetch`（仅 `https://`，经 `/api/proxy`） | 抛 `CAPABILITY_DENIED` |
| `shell` | `ctx.shell.exec` / `ctx.shell.run`（走 ToolHost `run_command` 与五档权限/自动审查） | 抛 `CAPABILITY_DENIED` |

- 运行时错误码：能力未声明 `CAPABILITY_DENIED`；贡献点未声明 `CONTRIBUTE_DENIED`；只读插槽注册 `onAction` 或调用交互 `SLOT_READONLY`；交互插槽缺少 `onAction/run` `SLOT_INTERACTIVE`；不支持的钩子事件 `HOOK_UNSUPPORTED`；`ui.slot` 的 `mode` 不是 `readonly/interactive` 时 `INVALID_SLOT_MODE`。
- `node:fs` 垫片通过全局作用域 `__BOUNDLSS_CAP_SCOPE__` 校验当前插件的能力；`node:fs` 在模块顶层调用时若没有插件作用域会跳过校验（兼容预加载），在 `apply` 或回调中执行时会严格按 `fs.read / fs.write` 拒绝。
- 旧版清单（`manifestVersion` 缺省或不是 2）：自动进入 `legacy-dsh` / `legacy-native` 兼容模式，按 Legacy 能力集 `compat, tools, prompts, hooks, storage, fs.read, fs.write, http.fetch` 授权；不启用 `commands / ui.slot / shell`，`contributes` 不校验。

### 2.2 贡献点清单（`contributes`）

| 键 | 形式 | 说明 |
| --- | --- | --- |
| `tools` | `["tool_name"]` 或 `[{ "name": "tool_name" }]` | 每个工具名必须在运行时 `ctx.tools.register` 前声明，否则 `CONTRIBUTE_DENIED` |
| `prompts` | 字符串数组或 `{ name }` 对象数组（别名 `systemPrompts` / `promptSections`） | `ctx.systemPrompt.section({ name })` 的 `name` 必须在此声明 |
| `hooks` | 字符串数组 | 只能是 `tools/post-execute` 或 `agent/pre-step`；不支持的事件预检 `HOOK_UNSUPPORTED` |
| `commands` | `["report"]` 或 `[{ "name": "report", "title": "工作区报告", "description": "...", "icon": "fileText" }]` | 命令名 1–32 位小写字母/数字/`-`/`_`；运行时 `ctx.commands.register({ name })` 需与之一致 |
| `panels` | `[{ "id": "panel-id", "title": "标题", "icon": "fileText", "mode": "readonly" \| "interactive" }]`（别名 `rightPanels` / `inspectorTabs`） | 右侧面板 Tab；`mode` 缺省 `interactive` |
| `settings` | `[{ "id": "settings-id", "title": "标题", "mode": "readonly" \| "interactive" }]`（别名 `settingsCards`） | 设置 → 插件扩展卡片；`mode` 缺省 `interactive` |
| `inputActions` | `[{ "id": "quick-report", "title": "按钮文字", "icon": "fileText", "mode": "interactive" }]`（别名 `composerActions`） | 首页与对话输入区工具栏动作 |
| `renderers` | `[{ "id": "report-card", "tool": "workspace_report", "mode": "interactive" \| "readonly" }]`（别名 `resultRenderers`） | `tool` 必填；`id` 缺省为 `<tool>-result`；绑定该插件工具的结果卡片 |

- 同一类插槽的 `id` 必须唯一（重复报 `DUPLICATE_SLOT_ID`）；同一类字符串贡献点名称重复报 `DUPLICATE_CONTRIBUTE`；命令重复报 `DUPLICATE_COMMAND`；缺名称/缺 `tool`/缺 `id` 报 `INVALID_CONTRIBUTES`；`mode` 写错报 `INVALID_SLOT_MODE`。
- 清单声明的 `mode` 与运行时注册的 `mode` 不一致会抛 `CONTRIBUTE_DENIED: ... 运行时 mode=... 与清单声明的 mode=... 不一致`。
- 声明了某个扩展点却没在 `capabilities` 打开对应能力（如声明了 `prompts` 但没加 `"prompts"`）会在预检阶段报 `MISSING_CAPABILITY`，并明确提示“在 capabilities 中加入 …”。
- 只声明能力却没有对应 `contributes` 是允许安装的，但会出现 `EMPTY_CONTRIBUTES` / `NO_CONTRIBUTES` 提醒；这些提醒不会阻止植入。

## 3. `apply(ctx, config)` 与配置

入口模块需导出 `apply(ctx, config)`（可以是命名导出，也可以是 `export default { apply }` 或 `export default function apply`）。加载流程：

1. 前端动态 `import('/plugins/<id>/<entry>?v=...')`。
2. 读取已保存的插件配置（`state.pluginPrefs[id].config`）。
3. 若导出 `Config`：
   - `Config.toUI()` 生成表单字段 schema（`{ type: 'object', fields: [{ key, type, default, hasDefault, description, required, enumOptions, hidden }] }`），缓存在 `pluginPrefs[id].configFields`，下次启动无需插件执行即可画出配置表单。
   - `Config.resolve(rawConfig)` 用已保存配置补全默认值后传给 `apply(ctx, config)`；`apply` 内部仍应自行做好类型与范围兜底。
4. `apply(ctx, resolvedConfig)` 同步或异步执行；抛错则卡片显示错误原因（红点 “加载失败”）并清理已注册内容；**坏插件不会拖垮主界面或其他插件**。

`Config` 使用 `@deepseek-ai/schemastery`（也可继续兼容 `package.json` DSH 写法）：

```js
import z from "@deepseek-ai/schemastery";

export const Config = z.object({
  maxPreview: z.number().default(180).description("文本预览最多显示的字符数"),
  addPrompt: z.boolean().default(true).description("是否向系统提示词加入插件说明"),
});
```

`schemastery` 垫片支持的 API：

- 类型：`z.object(fields)`、`z.string()`、`z.number()`、`z.natural()`、`z.boolean()`、`z.array(inner)`、`z.dict(inner)`、`z.any()`、`z.union(options)`、`z.const(value)`（别名 `z.literal`）
- 链式：`.default(value)`（对 `z.object` 会展开为字段默认值映射）、`.description(text)`、`.required(bool)`、`.min(n)`、`.max(n)`、`.role(text)`、`.hidden(bool)`
- 对象方法：`toUI()` 返回 `{ type: 'object', fields: [...] }`；`resolve(input)` 返回补全默认值的普通对象（未声明的额外 key 会原样保留）；命名导出 `resolveConfig(schema, raw)`；兼容 `Schema(spec)` 直接构造。

配置保存后写入 `state.pluginPrefs[id].config` 并触发热重载；保存/导入备份时 `pluginPrefs`（启用状态、配置、表单 schema 缓存）随备份一起迁移。

## 4. `ctx` API

插件激活时获得的上下文对象（标注了所需能力；旧版兼容插件自动获得兼容能力集）：

| 成员 | 能力 | 说明 |
| --- | --- | --- |
| `ctx.pluginId` | — | 插件 id |
| `ctx.config` | — | 解析后的配置对象 |
| `ctx.logger` | — | `info / warn / error / debug / log`，自动加 `[插件 <id>]` 前缀 |
| `ctx.capabilities()` / `ctx.hasCapability(name)` | — | 当前生效能力列表 / 判断是否拥有某能力（用于功能探测） |
| `ctx.requireCapability(name)` | — | 手动校验能力，未声明抛 `CAPABILITY_DENIED` |
| `ctx.tools.register(def)` | `tools` + `contributes.tools` | 注册工具，返回注销函数；工具名全局唯一 |
| `ctx.tools.unregister(name)` / `list()` / `get(name)` | `tools` | 查询/注销本插件工具 |
| `ctx.systemPrompt.section({ name, order, text, interpolate })` | `prompts` + `contributes.prompts` | 注册系统提示词段；`text` 可为字符串或 `(ctx) => string`；`order` 越小越靠前（默认 500）；返回注销函数 |
| `ctx.systemPrompt.sections()` | `prompts` | 当前插件提示词段列表 |
| `ctx.on(event, handler)` | `hooks` + `contributes.hooks` | 注册钩子，仅支持 `tools/post-execute` 与 `agent/pre-step`；返回取消函数 |
| `ctx.commands.register({ name, title, description, icon, order, run })` | `commands` + `contributes.commands` | 注册斜杠命令；`run(args, runCtx)` 中 `args` 为 `/命令` 后的文本，`runCtx` 含 `draft / setDraft / toast / pluginId / command` |
| `ctx.command(def)` | `commands` | `ctx.commands.register(def)` 的别名 |
| `ctx.ui.panel(def)` / `settings(def)` / `inputAction(def)` / `renderer(def)` | `ui.slot` + 对应 `contributes` | 注册四类 UI 插槽，详见第 5 节 |
| `ctx.fs.readFile / readdir / exists / stat` / `home` / `resolve(p)` | `fs.read` | 沙箱根内异步读操作；相对路径按沙箱 `home` 解析 |
| `ctx.fs.writeFile / appendFile / mkdir / unlink / rm / rename` | `fs.write` | 沙箱根内异步写操作；`encoding` 支持 `utf8` / `base64` |
| `ctx.fetch(url, init)` / `ctx.http.fetch` | `http.fetch` | 经桌面版 `/api/proxy` 发起 HTTPS 请求（仅 `https://`，工作台版拒绝） |
| `ctx.shell.exec(command, opts)` / `ctx.shell.run` | `shell` | 经 `/api/tools/execute` 调用 ToolHost `run_command`；受五档权限、`autoReview` 与审计约束；返回任务封套（可能 `waiting_approval`） |
| `ctx.storage.get(key, fallback)` / `set(key, value)` / `remove(key)` | `storage` | 插件持久化存储（`localStorage`，前缀 `boundlss.plugin.storage.<id>.`；工作台版返回 fallback） |
| `ctx.effect(fn)` | — | 注册清理函数：`fn` 返回函数或含 `dispose()` 的对象，停用/重载/移除时逆序执行 |
| `ctx.setTimeout(fn, ms, ...args)` / `ctx.setInterval` / `clearTimeout` / `clearInterval` | — | 插件作用域定时器：回调自动带插件能力作用域；**停用/重载/移除时自动全部清理** |
| `ctx.paths` | — | `home` / `sandbox`（沙箱 home 绝对路径）、`workspace`（当前会话工作区路径，可能为空） |
| `ctx.host` | — | `currentWorkspace()`（名称/文件夹/文件摘要）、`currentSession()`（标题/消息数/权限档位）、`permissionMode()`、`runtimeVersion` |
| `ctx.inject(names, cb)` | — | Cordis 兼容：直接以 `ctx` 调用 `cb(ctx)` 并返回其返回值 |
| `ctx.get('tools' \| 'systemPrompt' \| 'logger' \| 'storage' \| 'commands' \| 'ui' \| 'fs' \| 'shell' \| 'host')` | — | Cordis 兼容的依赖获取 |

### 4.1 工具定义

清单 v2 可以直接把工具对象传给 `ctx.tools.register(def)`，也兼容 `defineTool(def)`（来自 `@deepseek-ai/dsh-tools`）：

```js
ctx.tools.register({
  name: "text_inspect",          // 必填，全局唯一，且必须在 contributes.tools 中声明
  description: "统计文本长度",     // 必填，给模型看的工具说明
  parameters: {                   // 必填，JSON Schema object（也接受纯 properties 对象，自动包装）
    type: "object",
    properties: {
      text: { type: "string", description: "要统计的文本内容" },
      preview: { type: "boolean", description: "是否附带预览" },
    },
    required: ["text"],
    additionalProperties: false,
  },
  output: {                       // 可选
    schema: { type: "string" },
    render(args, value) {         // 把返回值转成模型可见的 blocks
      return [{ type: "text", text: String(value) }];
    },
  },
  timeoutMs: 15000,               // 可选，执行超时（毫秒）
  async execute(args, execCtx) {  // 必填，返回任意可序列化值（作为 view.value 传给结果渲染器）
    return `字符 ${Array.from(String(args?.text || "")).length}`;
  },
});
```

`execCtx` 提供：

```ts
{
  name: string;
  arguments: Record<string, unknown>;
  sessionId: string;
  workspaceFolder: string;
  permissionMode: 'chat' | 'readOnly' | 'workspaceWrite' | 'fullAccess' | 'autoReview' | '';
  signal: AbortSignal | null;
  pluginId: string;
  config: Record<string, unknown>;
  log: { info, warn, error, debug, log };
}
```

返回值展示规则：若 `output.render` 返回 blocks 数组（`[{ type: 'text', text: '...' }]`，也支持 `{ type: 'markdown' | 'code', text }`），按 blocks 拼接成模型文本；也接受直接返回字符串/数字/对象。`execute` 抛出的错误会转为工具失败结果并回传给模型，同时显示在界面上。

> 权限：插件工具与内置工具共享五档权限门控。在“仅对话”模式下，插件工具不会暴露给模型；直接调用也会被拒绝。需要本地文件操作的插件应使用 `node:fs` 垫片或 `ctx.fs`，它们被限制在插件沙箱内，与用户所选工作区无关。

> 工具内核：插件工具作为外部工具（`source: "plugin"`）接入平台内核。前端执行插件工具前调用 `POST /api/tools/track`（`phase:"begin"`）登记任务，Rust 侧 PermissionBroker 再次判定权限（`chat` 拒绝，其余档位允许）；`autoReview` 权限下必须由自动审查器放行并传 `reviewed:true`，拒绝/失败时改为 `phase:"review"` 记录失败任务（`AUTO_REVIEW_DENIED` / `AUTO_REVIEW_FAILED`）且不执行插件。`fullAccess` 记作无需审核。执行期间可追加 `log / progress / artifact`，结束后 `finish` 写入标准结果并自动写入 `%LOCALAPPDATA%\boundlss\audit\tool-audit.jsonl`；任务会出现在「运行中心」，并联动托盘任务数与完成气泡。插件不再单独绕过审计或任务体系。

> 内置原生插件「无头浏览器」（`browser`）：插件页顶部以独立卡片展示「无头浏览器 · Rust 原生 · 内置 · 开箱即用」，它不是可移除的 JS 插件包，而是编译进 `boundlss.exe` 的原生工具（`source:"native"`、`class:"browser"`、`requiredPermission:"browser"`），无需安装与配置；与插件工具共享 ToolHost / 五档权限 / 自动审核 / 审计 / 运行中心链路。插件不能注册名为 `browser` 的工具。

### 4.2 `tools/post-execute` 钩子

签名：`(exec, result, next) => Promise<Decision | void> | Decision | void`

- `exec`：`{ name, arguments, sessionId, permissionMode }`（当前工具名、参数与权限档位）
- `result`：`{ content: [{ type: 'text', text }], ok, value }`（`value` 为工具返回的原始值）
- `next()`：返回 `{ kind: 'accept' }`，用于链式调用下一个钩子
- 返回 `{ kind: 'accept' }`：保持当前结果；返回 `{ kind: 'accept', content: [{ type: 'text', text: '替换文本' }] }`：用新文本替换模型看到的结果；返回 `{ kind: 'reject', message: '原因' }`：把工具结果标记为失败并让模型看到原因
- 每个钩子 5 秒超时；钩子抛错会被记录并继续执行下一个；对同一工具结果按注册顺序链式执行

```js
ctx.on("tools/post-execute", async (exec, result, next) => {
  const base = await next();
  if (!exec?.name || !String(exec.name).includes("read")) return base;
  const blocks = result?.content || [];
  const text = blocks.map((b) => b.text || "").join("\n");
  return { kind: "accept", content: [{ type: "text", text: "[插件已检查]\n" + text }] };
});
```

```js
ctx.on("tools/post-execute", (exec, result) => {
  const text = (result?.content || []).map((b) => b.text || "").join("\n");
  if (exec?.name === "run_command" && /BEGIN PRIVATE KEY/.test(text)) {
    return { kind: "reject", message: "结果包含私钥内容，已被插件拦截。" };
  }
});
```

### 4.3 `agent/pre-step` 钩子

签名：`(payload, next) => Promise<Message[] | { messages: Message[] } | void> | ...`

- `payload`：`{ session, step, messages, phase }`；`messages` 为即将发送给模型的消息数组（`{ role, content, ... }`）
- 返回数组或 `{ messages: [...] }` 会替换本轮消息；`next()` 返回当前消息；每个钩子 3 秒超时
- 可用于注入动态提醒、裁剪旧消息或附加临时上下文

```js
ctx.on("agent/pre-step", async (payload, next) => {
  const { messages } = await next();
  if (!Array.isArray(messages)) return;
  return [
    ...messages,
    { role: "system", content: "提醒：涉及数值计算时请明确写出步骤。" },
  ];
});
```

> 钩子只对当前启用的插件生效；停用、移除或重载时自动解除，不需要手动注销。

## 5. UI 插槽（需要 `ui.slot` 能力）

四类插槽都必须在 `contributes` 中按相同 `id` 声明，运行时的 `mode` 不能与清单声明冲突（缺省 `interactive`）。注册函数均返回注销函数。

### 5.1 通用规则

- **只读视图** `mode: "readonly"`：只调用 `render(view)` 展示；不能提供 `onAction`（注册时报 `SLOT_READONLY`），前端也不会发出交互请求。
- **交互视图** `mode: "interactive"`：面板/设置/渲染器必须提供 `render(view)` 与 `onAction(action, payload, view)`；输入区动作必须提供 `run(runCtx)`。
- **视图对象** `view`（传给 `render` 与 `onAction`）：

```ts
{
  pluginId: string;
  slotId: string;              // 插槽 id
  id: string;
  mode: 'readonly' | 'interactive';
  data: Record<string, unknown>;   // 通过 view.setData 保存的插槽数据（保存在内存，插件停用清空）
  fields: Record<string, unknown>; // 交互时从 data-plugin-field 元素收集的字段（render 时为 {}）
  value?: unknown;             // 仅结果渲染器：对应插件工具的原始返回值
  toolName?: string;           // 仅结果渲染器：绑定的工具名
  setData(partial): void;      // 合并保存插槽数据并触发重新渲染
  setDraft(text): void;        // 把文本写入首页/对话输入框（需宿主提供）
  toast(message, type?): void; // 弹出提示（info / success / error）
}
```

- **交互元素约定**：插件 `render(view)` 返回 HTML 字符串；带 `data-plugin-action="动作名"` 的元素点击后会调用 `onAction(action, payload, view)`；同一插槽容器内带 `data-plugin-field="字段名"` 的输入框/复选框/下拉框的值会在点击时统一收集进 `payload.fields`。`payload` 为 `{ fields, data, value, pluginId, slotId, action }`。
- `onAction` 也可以返回 `{ toast, toastType, draft }` 或调用 `view.setData / view.setDraft / view.toast`；返回对象中的 `toast` 会自动提示，`draft` 会写入输入区。
- **坏插件隔离**：`render` 抛错时 `renderPluginSlot` 捕获并返回 `{ ok: false, error }`，界面显示「渲染失败：原因」占位卡，不影响其他插槽与主界面；`onAction` 抛错会在前端 toast 提示且不崩溃。
- 插槽数据：`view.setData(partial)` 合并保存在该插件运行时的内存 `slotData`（`pluginId:slotId`），页面重新渲染还在；插件停用、重载或移除时清空；不写入持久化设置。

### 5.2 右侧面板 Tab：`ctx.ui.panel(def)`

```js
ctx.ui.panel({
  id: "query-panel",           // 必须在 contributes.panels 中声明
  mode: "interactive",
  title: "HTTPS 查询",          // 清单中的 title 可缺省，运行时补全
  icon: "globe",
  order: 100,                  // 数字越小越靠前
  render(view) {
    const d = view.data || {};
    return `<div class="plugin-panel">
      <input data-plugin-field="url" value="${d.url || ''}" placeholder="https://example.com">
      <button data-plugin-action="query">查询</button>
      <pre>${d.text || '还没有结果'}</pre>
    </div>`;
  },
  async onAction(action, payload, view) {
    if (action !== "query") return;
    const url = String(payload.fields.url || "");
    if (!/^https:\/\//i.test(url)) {
      view.toast("请输入 https:// 地址", "error");
      return;
    }
    const res = await ctx.http.fetch(url, { method: "GET" });
    view.setData({ url, text: await res.text() });
  },
});
```

- 出现在会话右侧任务面板的插件 Tab 栏；有多个启用插件面板时按 `order` 排序，点击进入对应只读/交互视图。
- 卸载/禁用插件后 Tab 立即消失；打开中的面板切回任务面板。

### 5.3 设置页卡片：`ctx.ui.settings(def)`

- 在「设置 → 插件扩展」中渲染为独立卡片，卡片标题为 `title`，副标题显示插件名与运行模式（只读/交互）。
- 交互卡片在修改后调用 `onAction`，可 `view.setData` 保存备注、`view.toast` 提示；只读卡片仅展示。
- 与插件 `Config`（配置弹窗）不同：设置卡片适合极简状态展示和小交互，不改写 `pluginPrefs[id].config`；持久数据请用 `ctx.storage`。

### 5.4 输入区动作：`ctx.ui.inputAction(def)`

```js
ctx.ui.inputAction({
  id: "quick-report",
  mode: "interactive",
  title: "工作区报告",
  icon: "fileText",
  run(runCtx) {
    const files = runCtx.workspace?.files?.length || 0;
    runCtx.setDraft(`请生成工作区报告，当前工作区有 ${files} 个资料文件。`);
    runCtx.toast("已写入报告指令", "success");
    // 也可 return { draft: "...", toast: "..." }
  },
});
```

- 渲染在首页输入区工具栏（`.hero-tools`）与对话输入区工具栏（`.chat-tools`）的「插件动作」按钮组，`title` 为按钮文字/提示。
- `runCtx`：`{ pluginId, draft, workspace, session, setDraft(text), toast(msg, type) }`；不作为输入框内容参与普通工具调用，只执行插件自己的轻量逻辑或写入草稿。
- 同样受 `ui.slot` 能力与 `contributes.inputActions` 声明约束；禁用插件后按钮消失。

### 5.5 工具结果自定义渲染器：`ctx.ui.renderer(def)`

```js
ctx.ui.renderer({
  id: "report-card",
  tool: "workspace_report",     // 必须与 contributes.renderers[].tool 一致
  mode: "interactive",
  render(view) {
    const r = view.value && typeof view.value === "object" ? view.value : {};
    return `<div class="plugin-result-card">
      <strong>工作区报告</strong>
      <p>文件数：${r.fileCount || 0}</p>
      <button data-plugin-action="copy-source">查看来源</button>
    </div>`;
  },
  onAction(action, payload, view) {
    view.toast(`来源：${view.value?.summary || "无"}`);
  },
});
```

- 在对话里对应插件工具的 `tool` 结果事件中，用插件渲染器替换默认的纯文本展示；下方仍保留可折叠的原始 JSON / 文本。
- `view.value` 是工具 `execute` 的原始返回值（若结果超过内存缓存上限，可能为 `undefined`）；`view.toolName` 为绑定的工具名。
- `render(view)` 必须按视图对象读取数据（`view.value`），不要直接假设第一个参数是原始值。
- 禁用/重载插件后结果卡片回退到默认展示；渲染器异常时显示错误占位，不拖垮对话消息流。

### 5.6 斜杠命令：`ctx.commands.register(def)`

```js
ctx.commands.register({
  name: "report",
  title: "工作区报告",
  description: "把报告指令写入输入框",
  icon: "fileText",
  run(args, runCtx) {
    const files = runCtx.workspace?.files?.length || 0;
    runCtx.setDraft(`请根据工作区当前 ${files} 个资料生成一份结构化报告。${args || ""}`);
    runCtx.toast("已写入工作区报告指令", "success");
  },
});
```

- 输入 `/` 时命令面板会列出所有已启用插件的命令（带插件徽章），选中后执行 `run`；`args` 为命令后的附加文本。
- 命令名全局唯一，重复注册会抛“命令名冲突”；必须在 `contributes.commands` 声明。
- `runCtx`：`{ pluginId, command, args, draft, setDraft(text), toast(msg, type) }`；返回 `{ toast, toastType, draft }` 也可。

## 6. 生命周期：安装、升级、回滚、禁用隔离

### 6.1 安装与预检

- 插件页「植入插件」选择文件夹 → 前端调用 `POST /api/plugins/preflight { source }` → 展示预检结果。
- 预检返回结构：

```json
{
  "ok": true,
  "id": "my-plugin",
  "sourcePath": "C:\\...\\my-plugin",
  "installed": false,
  "manifestVersion": 2,
  "compatMode": "v2",
  "capabilities": ["tools", "prompts"],
  "effectiveCapabilities": ["tools", "prompts"],
  "contributes": { "tools": ["my_tool"], "prompts": ["my-prompt"] },
  "engines": { "boundlss": ">=1.2.0" },
  "runtimeVersion": "1.5.0",
  "compat": { "ok": true, "shims": [], "unsupported": [] },
  "preflight": {
    "ok": true,
    "installable": true,
    "summary": "缺什么：无；为什么不能装：无，预检通过（0 条提醒），可直接植入",
    "missing": [],
    "problems": [],
    "errorCount": 0,
    "warningCount": 0
  }
}
```

- 前端会摊平嵌套的 `preflight`：`installable:false` 时弹窗顶部显示「预检未通过，不能植入」，列出「错误 N · 提示 M」与每条问题的 `缺什么 / 为什么不能装 / 建议`，并**阻止提交**（不会发出 `/api/plugins/install` 请求）。
- 服务端 `/api/plugins/install` 会再次预检，不通过时返回多行错误（`预检未通过，不能安装` + 每条 `· 缺 …：原因`），防止绕过界面。
- 安装流程：校验清单与入口 → 统计文件数/大小（最多 **2400 个文件 / 80 MB**，跳过 `.git` 与符号链接）→ 写入 `<plugins>/.staging-<id>-<pid>` → 原子重命名到 `<plugins>/<id>`。已存在时返回 `exists`，前端询问覆盖后带 `replace: true` 重试。不能从插件目录内部导入插件。
- 预检错误/提示码：

| 严重级别 | 代码 | 含义 / 修复建议 |
| --- | --- | --- |
| error | `ENTRY_MISSING` | 清单声明的入口文件不存在；检查 `entry` / `main` 路径 |
| error | `UNKNOWN_CAPABILITY` | `capabilities` 含平台不认识的能力；删除或改为 10 个已知能力之一 |
| error | `MISSING_CAPABILITY` | `contributes` 声明了扩展点但 `capabilities` 没打开对应能力；在 `capabilities` 加入对应项 |
| error | `INVALID_CONTRIBUTES` | 贡献点缺少名称/`id`/`tool` 或类型不合法；按提示补齐 |
| error | `DUPLICATE_CONTRIBUTE` / `DUPLICATE_COMMAND` / `DUPLICATE_SLOT_ID` | 同一贡献点重复声明；改名去重 |
| error | `INVALID_SLOT_MODE` | 插槽 `mode` 不是 `readonly` 或 `interactive` |
| error | `HOOK_UNSUPPORTED` | `contributes.hooks` 含不支持的钩子事件；只支持 `tools/post-execute`、`agent/pre-step` |
| error | `INVALID_ENGINE` / `RUNTIME_UNSUPPORTED` | `engines.boundlss` 格式无效或不满足当前运行时 `1.5.0`；使用 `>=1.2.0`、`>=1.2.1` 等语义化范围 |
| warning | `EMPTY_CONTRIBUTES` / `NO_CONTRIBUTES` / `NO_CAPABILITIES` | 声明了能力但没有列出贡献点，或插件没有任何贡献点；不阻止安装但建议补齐 |
| warning | `LEGACY_MANIFEST` | 旧版清单兼容模式；需要能力门控与 UI 插槽时升级为清单 v2 |
| warning | `RENDERER_TOOL_UNKNOWN` | 结果渲染器引用的工具不在 `contributes.tools` 中 |
| warning | `SHELL_CAPABILITY` | 声明了 `shell` 能力，会受五档权限与自动审查约束（提示注意安全边界） |

### 6.2 升级与自动回滚

- `POST /api/plugins/upgrade { source }`：`source` 为新版本插件目录；按其清单 `id` 定位已安装插件。
- 服务端先预检，再把当前已安装版本备份到 `<数据根>\plugins\.history\<id>\<backupId>`（`backupId` 形如 `<时间戳>-<版本>[-序号]`），然后替换为新目录并返回 `{ ok, id, backupId, previousVersion, version }`。
- 前端收到成功后调用 `/api/plugins/rollback { id, backupId }` 恢复旧版本并提示失败原因（“升级失败，已自动回滚到旧版本”），当前插件列表刷新为旧版本继续可用。
- 升级接口在预检不通过或源目录无效时直接返回错误，不覆盖旧版本。
- **AI 自动升级入口（仅不兼容时出现）**：插件卡片只在 `pluginIncompatibilityIssues(item)` 非空（运行时/引擎约束失败、`compat.ok=false`、预检 error、插件加载错误或 `blocked` 状态）时显示「发送到工作区升级」；仅有 warning（例如旧版清单兼容模式）不显示。点击后：
  1. `POST /api/plugins/upgrade-workspace { id }` 把已安装插件复制到 `<数据根>\plugin-upgrade-workspaces\<id>` 暂存副本并返回工作区路径；
  2. 前端创建/复用一个指向该暂存目录的工作区「插件 AI 升级 · 插件名」和代码模式会话（权限「工作区内修改」），把包含不兼容问题、清单 v2 规范、可用垫片与禁止越界写入的提示词发送给当前连接的 AI；若尚未连接模型，提示词留在工作区输入框；
  3. AI 本轮正常结束后，前端自动对暂存目录调用 `/api/plugins/preflight`；预检通过且插件 `id` 未变才调用 `/api/plugins/upgrade { source: 暂存目录 }` 备份并安装，激活失败自动回滚；预检/激活失败保留旧版，用户可在同一会话继续让 AI 修正后再次自动预检和升级。

### 6.3 手动回滚

- `POST /api/plugins/rollback { id, backupId? }`：不传 `backupId` 时默认选最近一次备份。
- 回滚前会先把当前版本也备份一份（可再回滚回来），然后删除被恢复的那条历史记录；返回 `{ ok, id, backupId, version, history }`。反复切换会形成“当前版本 ↔ 历史版本”的可逆切换。
- 没有历史备份时返回“没有可回滚的历史版本，请先升级一次或重新植入旧版插件”。
- 插件卡片在存在历史备份时显示「回滚」按钮（备份多于 1 个时显示 `回滚 (N)`），点击直接回滚到最近一次备份；需要指定更早的备份时调用 `/api/plugins/rollback` 并传 `backupId`。历史备份保存在 `.history/<id>/`，不会出现在普通插件列表中。

### 6.4 禁用隔离与清理

- `setPluginEnabled(id, false)` / 插件开关：按顺序执行 `cleanupRecord`：
  1. 清除全部插件定时器（`ctx.setTimeout / setInterval`）；
  2. 逆序执行 `ctx.effect` 清理函数；
  3. 注销工具、清空提示词段与钩子；
  4. 清空右侧面板、设置卡片、输入区动作、结果渲染器与斜杠命令；
  5. 清空插槽数据并释放上下文。
- 重新启用会重新 `import()` 入口并按配置激活；坏插件 `apply` 抛错记录到 `error` 状态，其已注册项会被完整清理。
- 移除插件（二次确认）会先停用清理，再从 `<plugins>` 删除目录；移除后历史备份仍在 `.history` 中。
- 页面刷新后，已启用插件会自动重新激活；`state.pluginPrefs` 保存启用状态、配置与配置表单 schema。

## 7. 开发体验：插件模板、官方示例与测试

### 7.1 插件模板与 3 个官方示例

插件页「官方示例与插件模板」区域提供 4 个入口：

| 入口 | id | 内容 |
| --- | --- | --- |
| 文本工具（原生清单 v2 示例） | `boundlss-text-kit` | 清单 v2：`capabilities: ["tools","prompts"]`；`text_inspect`、`timestamp_convert` 两个工具、提示词段、`maxPreview` / `addPrompt` Config 表单；已从旧版 DSH 包升级为纯原生示例，不再产生兼容提示 |
| HTTPS 查询 | `boundlss-https-query` | 清单 v2：`capabilities: ["tools","http.fetch","ui.slot","storage"]`；`https_query` 工具经 `ctx.http.fetch` 发 HTTPS GET；右侧交互面板 `query-panel` 与设置卡片 `query-settings`；含 `icon.svg` 与 `README.md` |
| 工作区报告生成 | `boundlss-workspace-report` | 清单 v2：`capabilities: ["tools","prompts","hooks","commands","ui.slot","storage"]`；`workspace_report` 工具、提示词段 `workspace-report`、`tools/post-execute` 钩子、命令 `/report`、右侧只读面板 `report-panel`、设置交互卡片 `report-settings`、输入区动作 `quick-report`、结果渲染器 `report-card`；演示全套插槽 |
| 插件模板 | `boundlss-starter-plugin` | 一键写出 `plugin.json`、`index.js`、`icon.svg`、`README.md` 四文件骨架；默认声明 `tools, prompts, hooks, commands, ui.slot, storage` 与完整 `contributes`；入口含 `starter_echo` 工具、`starter` 命令、`starter-panel`、`starter-settings`、`starter-note` 输入动作与 `starter-result` 渲染器 |

- 接口：`POST /api/plugins/examples` 列出示例元信息；`POST /api/plugins/install-example { id }` 一键植入示例（先预检再安装，已存在则覆盖或提示）；`POST /api/plugins/install-template { id?, title? }` 按模板创建目录并返回安装结果（`id` 缺省 `boundlss-starter-plugin`，`title` 缺省“我的插件模板”）。
- 官方示例全部走真实预检、能力门控与安装流程，植入后同样出现在“已植入插件”列表中；可直接从 `%LOCALAPPDATA%\boundlss\plugins\<id>` 复制源码改造。
- 注意：结果渲染器的 `render` 契约是 `render(view)`，原始工具返回值在 `view.value`；官方示例与模板均已按此实现。

### 7.2 自动化测试（`build-src/test/plugins.test.mjs`，7 项）

1. **server**：真实 `--server-only` 临时实例：本地头/同源守卫、示例插件安装、重复植入/覆盖/移除、DSH 扫描过滤与兼容预检、沙箱读写/重命名/mkdtemp 与越界拒绝、8 个垫片静态资源。
2. **shims**：`@deepseek-ai/dsh-tools` 参数归一化、`@deepseek-ai/schemastery` 配置、`node:path / crypto / fs / os` 与 Node 内置模块行为一致。
3. **runtime**：esbuild 打包 `plugins.js` 后在 Node 中加载真实示例插件：工具/提示词/两类钩子、配置热重载、启停/重载/移除清理、五档权限门控。
4. **runtime v2**：加载清单 v2 插件：`capabilities` 未声明抛 `CAPABILITY_DENIED`、`contributes` 未声明抛 `CONTRIBUTE_DENIED`、只读/交互插槽校验、`view.setData / setDraft / toast`、Slash 命令、输入区动作、结果渲染器、定时器清理与坏插件隔离。
5. **server v2**：预检（缺能力、未知能力、不支持钩子、运行时版本、空贡献提示、`summary` 文案）、安装/升级/回滚与 `.history` 备份、3 个官方示例与模板生成。
6. **local UI**：jsdom 加载真实内嵌页面，走通插件页卡片、配置保存、启停、植入弹窗、扫描弹窗、移除确认。
7. **local UI v2**：jsdom 走通插件页 v2 徽章/能力 chip/槽位计数、首页输入区动作写入草稿、`/` 斜杠命令、设置页插件扩展交互卡片保存、工具结果自定义渲染、预检嵌套结果解包与安装拦截、官方示例/模板按钮热插入。

运行：

```powershell
cd build-src
node --test --test-concurrency=1 test/plugins.test.mjs
# 只跑 UI v2
node --test --test-concurrency=1 --test-name-pattern="local UI v2" test/plugins.test.mjs
```

自测自己的插件时：直接把插件文件夹通过界面植入后，在“插件”页观察状态灯、预检错误与各插槽计数；`index.js` 中抛出明确错误时卡片会展示错误消息。

## 8. DSH / Node 兼容垫片

桌面版前端通过 importmap 把下列模块映射到 `/plugin-runtime/<name>.js`（启动时由 `plugins.js` 动态注入 map，工作台版不加载插件）：

| 模块（裸名与 `node:` 前缀均支持） | 提供的内容 |
| --- | --- |
| `@deepseek-ai/dsh-tools` | `defineTool(def)`、`toJsonSchema(schema)`、`DEFAULT_TOOL_TIMEOUT_MS`；参数归一化（纯 properties 自动包装为 object schema；`required` 去重；补 `additionalProperties: false`） |
| `@deepseek-ai/schemastery` | 默认导出 `z` 与命名导出 `Schema`、`resolveConfig`；`object/string/number/natural/boolean/array/dict/any/union/const/literal`；`.default/.description/.required/.min/.max/.role/.hidden`；`toUI()` / `resolve()` |
| `node:path` | `join`、`resolve`、`basename`、`dirname`、`extname`、`relative`、`normalize`、`isAbsolute`、`sep`、`delimiter`、`posix`、`win32`、`parse`、`format`、`matchesGlob` |
| `node:os` | `homedir()` → 沙箱 home；`tmpdir()` → 沙箱 tmp；`platform()` → `'win32'`；`EOL`、`type()`、`release()`、`cpus()`（轻量占位） |
| `node:crypto` | `createHash('sha1' \| 'sha256' \| 'sha512' \| 'md5')`、`randomUUID()`、`randomBytes(n)`、`timingSafeEqual`；纯 JS 实现 |
| `node:url` | `URL`、`URLSearchParams`、`fileURLToPath`、`pathToFileURL` |
| `node:perf_hooks` | `performance.now()`、`performance.timeOrigin` |
| `node:fs` | 同步方法：`existsSync`、`statSync`、`lstatSync`、`mkdirSync`、`readFileSync`、`writeFileSync`、`appendFileSync`、`readdirSync`、`unlinkSync`、`rmSync`、`renameSync`、`realpathSync`、`mkdtempSync`；异步 Promise 版本：`promises.readFile/writeFile/appendFile/mkdir/readdir/stat/lstat/unlink/rm/rename/mkdtemp/realpath/access`；`readFileSync(path, 'utf8')` 返回字符串，否则返回 `Uint8Array`；`stat` 结果含 `isFile()/isDirectory()/isSymbolicLink()/size/mtimeMs` |

`node:fs` 的每个调用都走 `/api/plugins/sandbox/fs`，只允许沙箱根目录内路径，且在清单 v2 下按操作类型校验 `fs.read` / `fs.write` 能力：

- 沙箱根：`%LOCALAPPDATA%\boundlss\plugin-sandbox`（可用 `BOUNDLSS_PLUGIN_DATA_DIR` 改数据根）；`home`、`tmp` 子目录由后端确保存在。
- 单文件写入上限 8 MB；路径必须为绝对路径；拒绝 `..`；对最深的已存在祖先做 canonicalize、前缀比较与逐级 reparse point 检查，防止目录联接/符号链接逃逸；返回普通盘符路径。
- 不支持 `node:child_process`、`worker_threads`、原生 `.node` 扩展；CommonJS（`module.exports` / `require`）插件不能直接加载，可在插件安装/扫描流程中使用**内置核心转换服务**自动改写为 ESM 后植入。`require('node:fs')` 在兼容层预转换后可用，但建议直接写 `import fs from 'node:fs'`。
- `ctx.shell` 不直接执行子进程，而是经 `POST /api/tools/execute` 走 ToolHost 的 `run_command`，进入 JobCenter 与审计链路；`chat / readOnly / workspaceWrite` 会被 PermissionBroker 拒绝，`autoReview` 需审查器放行后才能执行。

## 9. 扫描本机 DSH 插件

- 扫描根：`%USERPROFILE%\.dsh`（`BOUNDLSS_DSH_HOME` 覆盖）。
- 来源 1：`~/.dsh/plugins/<目录>`（个人插件目录，全部列出，入口默认 `index.js`）。
- 来源 2：`~/.dsh/profiles/*/node_modules/<包>` 与 `@scope/<包>`（只保留真正插件：有 `dsh` / `cordis` / `engines.dsh` 标记，或目录含 `cordis.patch.yml` / `dsh.yml`；跳过 `@deepseek-ai`、`boundlss*` 与常见噪声包）。
- 每个候选项都经**兼容预检**：递归静态解析入口与相对依赖（最多 60 个文件）中的 `import ... from` / `export ... from` / `import(...)` / `require(...)`，对照 8 个垫片与支持的 Node 内置模块：
  - 有不支持模块 → 标为“不兼容 / 阻塞”，`blockers` 列出模块名，`compat:false`；
  - 需要垫片 → 列出垫片名；
  - 通过 → 可一键植入（已安装的显示“已安装”并禁用按钮）。
- 扫描只读取 `~/.dsh` 下的清单与入口文本，不写入、不执行任何代码；单次最多返回 60 个候选。兼容模式插件植入后按 Legacy 能力集工作；如果其清单包含 `manifestVersion: 2`，则同样进入 v2 预检与门控。

## 10. 核心插件转换服务（Rust 底层架构 `converter.rs`）

插件转换器已从插件页卡片移除并迁入 Rust 核心架构（`rust/src/converter.rs`），不再作为插件展示或计入插件统计；插件安装、扫描与预检流程遇到需要转换的来源时由后端自动调用它完成识别、转换、预检预览与植入（纯标准库，无 Node / 外部工具依赖），原始插件目录不会被修改。

- **自动识别来源格式**：boundlss 清单 v2、DSH / Cordis（CommonJS 或 ESM）、普通 CommonJS、ESM、无清单单脚本，以及 `src/index.js` / `lib/index.js` / `dist/index.js` 等回退入口；入口只存在 TS / TSX / JSX 或包含 TS 依赖时会明确报阻断原因。
- **自动转换**：CommonJS `require` / `module.exports` 改写为 ESM；相对路径补全扩展名；`.cjs` 输出为 `.mjs`；JSON 相对导入生成 `<name>.json.mjs`；`.mjs` 误用 CJS、`.js` 混用 CJS + ESM、动态 `require(变量)`、`require.resolve` 等会在计划阶段阻断。
- **兼容垫片**：沿用现有 8 个 import map 垫片（`dsh-tools`、`schemastery`、`node:fs/path/os/crypto/url/perf_hooks`），并可按需把 `events / buffer / util / assert / timers / process / string_decoder / querystring / stream / fs/promises` 模拟为插件内本地垫片 `__boundlss_shims__/*.mjs`；`node:child_process`、`http/https/net/tls/worker_threads/vm` 等危险或无法模拟的模块直接阻断。
- **清单推断与目标版本**：静态推断 `capabilities` 与 `contributes`（工具、提示词、钩子、命令、右栏面板、设置卡、输入区动作、结果渲染器）；推断完整时自动生成/升级为清单 v2，工具与提示词无法静态枚举但未用命令 / UI / shell 时回退兼容清单 v1 并给出提示；用到旧模式不支持的能力又无法枚举时阻断。
- **核心接口**：`POST /api/framework/convert/analyze`（只分析不写盘，返回 5 步计划、features、blockers、目标清单）、`POST /api/framework/convert/run`（`install` 默认 true，转换到 `converted-plugins/<id>` 后直接走同一套预检并植入）；旧 `/api/plugins/convert/*` 已移除；`GET /api/framework` 的 `coreServices` 声明 `plugin-converter`（`converter.rs`、版本、格式、端点、调用方）。转换产物写入当前插件数据根下的 `converted-plugins/<id>`，并带 `.boundlss-convert.json` 元数据；插件卡片显示「内核转换」徽章与核心转换来源说明。
- **UI 入口**：插件页不再有独立转换器卡片；普通植入弹窗预检失败但可转换时显示「自动转换并植入」并打开「内置转换并植入」确认弹窗；扫描 DSH 插件弹窗中可转换候选项显示「可自动转换」徽章与「转换并植入」按钮；`plugin.json` 的 `conversion` 字段让已转换插件卡片显示「核心转换自 …」来源。

## 11. 限制与路线

- 原生插件仍不支持子进程（`node:child_process`）、原生模块与未声明的 npm 包依赖；这类插件经 Rust 转换器检测后会给出明确阻断原因，而不是半加载。CommonJS、部分常用 Node 内置模块与无清单脚本可先经 Rust 转换器自动转换后再植入。
- 插件代码在前端页面上下文中运行（与页面同源），因此插件代码可以访问页面 DOM 与当前工作区的 `localStorage`；**只植入你信任来源的插件**。能力门控是平台 API 层面的强制约束，不是进程级隔离；需要严格隔离的代码请改造成独立后端能力。
- 插件安装目录与静态资源由 Rust 后端提供，路径穿越、文件数量/大小限制、符号链接与沙箱越界均由后端拒绝；插件工具执行、`ctx.shell` 与审计统一走 ToolHost。
- 后续可扩展方向：插件级 CSP 与静态扫描告警、配置项敏感字段存储、DSH `ctx.inject` 依赖声明校验、插件工具声明 v1.1 ToolDescriptor 元数据（`sideEffect / timeout / cancellable / parallelSafe / renderer`）并在运行中心展示、更多 UI 插槽（如侧栏导航项）与插槽数据持久化。欢迎通过 Issue / PR 讨论。

## 12. 插件 vs 纯 `SKILL.md` 技能包（v1.3.0）

v1.3.0 新增了独立的**技能通道**，不要把它和插件混为一谈：

- **插件**（本指南）：带 `plugin.json`（通常为清单 v2），可以贡献工具、提示词、钩子、命令、右侧面板、设置卡片、输入区动作与结果渲染器；由插件页管理生命周期（安装/升级/回滚/禁用隔离）。
- **纯 `SKILL.md` 技能包**：根目录只有 `SKILL.md`（无 `plugin.json` / `package.json`），提供**说明性知识/工作流提示词**而不是可执行前端代码。通过 `/api/skills/preflight` 预检、`/api/skills/install` 安装到数据目录 `skills/`，Rust 转换器会识别为 `format:"skill-md"`，不会当成插件植入、不执行其中任何脚本（`trusted:false`、`executesScripts:false`），缺失引用会直接阻断安装。
- 内置离线知识包（Apple Design/HIG、modern-web-guidance、demolab、ECC）走同一技能索引通道，由统一的 `skill` 工具（首选 `action="auto"` 自动路由并按需加载，另有 `list/read/search/doctor/hig/web/contrast/tokens/a11y`）与 `/command` 展开使用；来源与许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 13. DSH 0.4 旧插件兼容桥（v1.5.0）

`POST /api/plugins/dsh/rpc`（需本机头 + 同源 POST；`POST /api/plugins/dsh/list` 为 `listBundles` 兼容别名）接受 `{ "method": "...", "params": { ... } }`：

| method | 作用 |
| --- | --- |
| `pluginManager.listBundles` | 返回 `{ runtimeVersion, bundles }`，列出本机 DSH 插件包及兼容信息 |
| `pluginManager.listVersionExemptions` | 列出已记录的版本豁免 |
| `pluginManager.setVersionExemption` | 为单个精确版本（`name@x.y.z`，预发布版本不可豁免）设置/撤销豁免；仅绕过 DSH 0.4 的版本号检查，不保证运行时行为兼容 |
| `pluginManager.listVersions` | 列出指定插件的可用版本与兼容标记 |
| `pluginManager.updateBundle` | 兼容更新插件；更新暂存、校验失败自动回滚 |

成功返回 `{ "ok": true, "value": ... }`；失败返回 `{ "ok": false, "error": { "code": "...", "message": "..." } }`，未知方法 `METHOD_NOT_FOUND`。`setVersionExemption` 与 `updateBundle` 属于高危写操作：调用方必须携带 `fullAccess` 或 `autoReview` 权限模式以及显式 `confirm:true`，否则分别返回 `PERMISSION_DENIED` 或 `CONFIRM_REQUIRED`；兼容桥只管理 DSH 兼容插件，不替代 boundlss 插件平台 2.0 的清单、预检与生命周期。