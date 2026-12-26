# boundlss 插件开发指南

boundlss 的插件模块是一个 **桌面端本地插件插槽**：把外部能力（工具、系统提示词、执行钩子）像插槽一样插进工作台，并接入主智能体、子智能体与五档权限。它参考 DeepSeek Harness / Cordis 插件的 `apply(ctx, config)`、`Config = z.object(...)`、`defineTool(...)` 形态，方便把现成 DSH 插件经兼容预检后植入；但页面、加载链、运行时与垫片均为 boundlss 独立实现。

![插件流程图](assets/plugin-flow.svg)

## 1. 快速开始：10 分钟做出第一个插件

新建目录 `my-text-tools/`：

```text
my-text-tools/
├─ package.json
├─ index.js
└─ icon.svg        （可选）
```

`package.json`：

```json
{
  "name": "my-text-tools",
  "version": "1.0.0",
  "description": "我的第一个 boundlss 插件",
  "private": true,
  "type": "module",
  "main": "./index.js",
  "icon": "icon.svg"
}
```

`index.js`：

```js
import { defineTool } from "@deepseek-ai/dsh-tools";
import z from "@deepseek-ai/schemastery";
import path from "node:path";

export const name = "my-text-tools";

export const Config = z.object({
  maxLength: z.number().default(200).description("摘要最多输出的字符数"),
  addPrompt: z.boolean().default(true).description("是否向系统提示词加入插件说明"),
});

export function apply(ctx, config) {
  const maxLength = Number(config.maxLength) > 20 ? Number(config.maxLength) : 200;

  ctx.tools.register(defineTool({
    name: "text_summarize_head",
    description: "截取一段文本的开头，返回截取后的内容与长度统计。",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "要截取的文本" },
      },
      required: ["text"],
      additionalProperties: false,
    },
    output: { schema: { type: "string" } },
    async execute(args) {
      const text = String(args?.text || "");
      const head = text.length > maxLength ? text.slice(0, maxLength) + "…" : text;
      return `长度 ${text.length}，截取 ${Math.min(text.length, maxLength)}：\n${head}`;
    },
  }));

  if (config.addPrompt !== false) {
    ctx.systemPrompt.section({
      name: "my-text-tools",
      order: 870,
      text: "插件 my-text-tools 已启用：需要截取文本开头并统计长度时，调用 text_summarize_head。",
      interpolate: false,
    });
  }

  // 可选：演示沙箱路径（os.homedir() 会指向插件沙箱 home）
  ctx.logger.info("[my-text-tools] 已加载，沙箱 home =", path.basename(ctx.paths.home || ""));
}
```

植入步骤：

1. 启动 boundlss 桌面版，点击左侧“插件”。
2. 点「植入插件」→“选择插件文件夹”，选择 `my-text-tools`（需要整个文件夹，而不是单个 `index.js`）。
3. 插件出现在“已植入插件”列表；状态灯亮起并显示 `2 个工具` / `1 段提示词` /兼容垫片数。
4. 在对话里直接输入“帮我截取开头并统计长度：……”，模型会调用 `text_summarize_head`。
5. 点卡片上的“配置”可修改 `maxLength` / `addPrompt`，保存后插件立即热重载，无需重启应用；点“重载”可丢弃缓存重新 `import()` 入口脚本。

也可以把目录改成 DeepSeek Harness 的插件结构（带 `cordis.patch.yml` 与 `@deepseek-ai/dsh-tools` 依赖）后通过“扫描本机 DSH 插件”一键植入。

## 2. 插件清单

boundlss 读取插件目录下的 `plugin.json`（优先）与 `package.json`。字段合并规则：

| 字段 | 来源优先级 | 说明 |
| --- | --- | --- |
| `id` | `plugin.json.id` → `package.json.name` → 目录名 | 只允许小写字母、数字、`-`、`_`；作为安装目录名与 `/plugins/<id>/` 路由段 |
| `name` | `plugin.json.name` → `package.json.name` | 卡片显示名 |
| `version` | `plugin.json.version` → `package.json.version` | 缺省 `0.0.0` |
| `description` | `plugin.json.description` → `package.json.description` | 卡片副标题 |
| `icon` | `plugin.json.icon` → `package.json.icon` | 插件目录内相对路径，仅允许 `.svg` / `.png`；缺省显示首字母 |
| `entry` | `plugin.json.entry` → `package.json.boundlss.entry` → `package.json.main` → `exports["."]` → `index.js` | ESM 入口文件，相对路径，禁止 `..` |
| 兼容徽章 | 自动判断 | `package.json` 含 `dsh`、`cordis`、名称以 `dsh-` 开头、依赖 `@deepseek-ai/dsh-tools` 之一 → 标为 **DSH 兼容**；含 `plugin.json` 或 `boundlss` 字段 → 标为 **boundlss 原生** |

示例 `package.json`（DSH 兼容）：

```json
{
  "name": "dsh-my-plugin",
  "version": "0.3.0",
  "type": "module",
  "main": "./index.js",
  "peerDependencies": {
    "@deepseek-ai/dsh-tools": "*"
  },
  "dsh": {
    "bundle": { "patch": "cordis.patch.yml" }
  }
}
```

> 仓库中不包含 `node_modules` 依赖：插件源码只用 ESM 的相对导入、`node:*` 垫片与 `@deepseek-ai/dsh-tools` / `@deepseek-ai/schemastery` 两个兼容模块。其他 npm 依赖（例如未内联的第三方包）当前不会被解析，请改用相对文件或自行改造。

## 3. `apply(ctx, config)` 与配置

入口模块需导出 `apply(ctx, config)`（可以是命名导出，也可以是 `export default { apply }` 或 `export default function apply`）。加载流程：

1. 前端动态 `import('/plugins/<id>/<entry>?v=...')`。
2. 读取已保存的插件配置（`pluginPrefs[id].config`）。
3. 若导出 `Config`：
   - `Config.toUI()` 生成表单字段 schema（`{ type: 'object', fields: [{ key, type, default, hasDefault, description, required, enumOptions, hidden }] }`），缓存在 `pluginPrefs[id].configFields`，下次启动无需插件执行即可画出配置表单。
   - `Config.resolve(rawConfig)` 用已保存配置补全默认值后传给 `apply(ctx, config)`；`apply` 内部仍应自行做好类型与范围兜底（例如 `Number(cfg.maxPreview) > 20 ? ... : 180`）。
4. `apply(ctx, resolvedConfig)` 同步或异步执行；抛错则卡片显示错误原因并清理已注册内容。

配置示例：

```js
export const Config = z.object({
  maxPreview: z.number().default(180).description("文本预览最多显示的字符数"),
  addPrompt: z.boolean().default(true).description("是否向系统提示词加入插件说明"),
});
```

`schemastery` 垫片支持的 API：

- 类型：`z.object(fields)`、`z.string()`、`z.number()`、`z.natural()`、`z.boolean()`、`z.array(inner)`、`z.dict(inner)`、`z.any()`、`z.union(options)`、`z.const(value)`（别名 `z.literal`）
- 链式：`.default(value)`（对 `z.object` 会展开为字段默认值映射）、`.description(text)`、`.required(bool)`、`.min(n)`、`.max(n)`、`.role(text)`（透传给 schema 元数据，当前表单不渲染自定义角色控件）、`.hidden(bool)`
- 对象方法：`toUI()` 返回 `{ type: 'object', fields: [...] }`；`resolve(input)` 返回补全默认值的普通对象（未声明的额外 key 会原样保留）；也可直接使用命名导出 `resolveConfig(schema, raw)`；兼容 `Schema(spec)` 直接构造。

## 4. `ctx` API

插件激活时获得的上下文对象：

| 成员 | 说明 |
| --- | --- |
| `ctx.pluginId` | 插件 id |
| `ctx.config` | 当前解析后的配置对象（只读使用） |
| `ctx.tools.register(def)` | 注册工具；返回注销函数。工具名全局唯一，与其他插件或内置工具重名会抛错 |
| `ctx.tools.unregister(name)` / `list()` / `get(name)` | 查询/注销本插件工具 |
| `ctx.systemPrompt.section({ name, order, text, interpolate })` | 注册系统提示词段（`text` 可为字符串或 `(ctx) => string` 函数）；`order` 越小越靠前，默认 500；同名覆盖；返回注销函数 |
| `ctx.systemPrompt.sections()` | 当前插件的提示词段列表 |
| `ctx.on(event, handler)` | 注册钩子；返回取消函数。目前支持 `tools/post-execute` 与 `agent/pre-step` |
| `ctx.effect(fn)` | 注册清理函数：`fn` 返回函数或含 `dispose()` 的对象，插件停用/重载/移除时逆序执行 |
| `ctx.logger` | `info / warn / error / debug / log`，自动加 `[插件 <id>]` 前缀 |
| `ctx.storage.get(key, fallback)` / `set(key, value)` / `remove(key)` | 插件持久化存储（`localStorage`，key 前缀 `boundlss.plugin.storage.<id>.`；工作台版返回 fallback） |
| `ctx.paths` | `home` / `sandbox`（沙箱 home 绝对路径）、`workspace`（当前对话工作区路径，可能为空） |
| `ctx.fetch(url, init)` / `ctx.http.fetch` | 通过桌面版 `/api/proxy` 发起 HTTPS 请求（仅 `https://`，工作台版拒绝） |
| `ctx.inject(names, cb)` | 兼容 Cordis：直接以 `ctx` 调用 `cb(ctx)` 并返回其返回值 |
| `ctx.get('tools' \| 'systemPrompt' \| 'logger' \| 'storage')` | Cordis 兼容的依赖获取 |

### 4.1 `defineTool(def)`

```js
import { defineTool } from "@deepseek-ai/dsh-tools";

const tool = defineTool({
  name: "text_inspect",          // 必填，[a-zA-Z0-9_.-]，全局唯一
  description: "统计文本长度",     // 必填，给模型看的工具说明
  parameters: {                   // 必填，JSON Schema object（也接受纯 properties 对象，垫片自动包装）
    type: "object",
    properties: {
      text: { type: "string", description: "要统计的文本内容" },
      preview: { type: "boolean", description: "是否附带预览" },
    },
    required: ["text"],
    additionalProperties: false,
  },
  output: {                       // 可选
    schema: { type: "string" },   // 输出 JSON schema，用于展示/校验
    render(args, value) {         // 把返回值转成模型可见的 blocks
      return [{ type: "text", text: String(value) }];
    },
  },
  timeoutMs: 15000,               // 可选，执行超时（毫秒），缺省 0 表示不设超时
  async execute(args, execCtx) {  // 必填，返回任意可序列化值
    return `字符 ${Array.from(String(args?.text || "")).length}`;
  },
});
```

`defineTool` 返回规范化对象并保留原始字段；模型调用的参数是解析后的 `args`。`execCtx` 提供：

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

返回值展示规则：若 `output.render` 返回 blocks 数组（`[{ type: 'text', text: '...' }]`，也支持 `{ type: 'markdown' | 'code', text }` 等纯文本样式），按 blocks 拼接成模型文本；也接受直接返回字符串/数字/对象。`execute` 抛出的错误会转为工具失败结果并回传给模型，同时显示在界面上。

> 权限：插件工具与内置工具共享五档权限门控。在“仅对话”模式下，built-in 钩子不会把插件工具暴露给模型；直接调用会得到“当前权限不允许执行插件工具”的拒绝。需要本地文件操作的插件应使用 `node:fs` 垫片，它被限制在插件沙箱内，与用户所选工作区无关。

> v1.1 工具内核：插件工具作为外部工具（`source: "plugin"`）接入平台内核。前端执行插件工具前调用 `POST /api/tools/track`（`phase:"begin"`）登记任务，Rust 侧 PermissionBroker 再次判定权限（`chat` 拒绝，其余档位允许）；`autoReview` 权限下必须由自动审查器放行并传 `reviewed:true`，拒绝/失败时改为 `phase:"review"` 记录失败任务（`AUTO_REVIEW_DENIED` / `AUTO_REVIEW_FAILED`）且不执行插件。执行期间可追加 `log / progress / artifact`，结束后 `finish` 写入标准结果并自动写入 `%LOCALAPPDATA%\boundlss\audit\tool-audit.jsonl`；任务会出现在「运行中心」，并联动托盘任务数与完成气泡。插件不再单独绕过审计或任务体系。

### 4.2 `tools/post-execute` 钩子

签名：`(exec, result, next) => Promise<Decision | void> | Decision | void`

- `exec`：`{ name, arguments, sessionId, permissionMode }`（当前工具名、参数与权限档位）
- `result`：`{ content: [{ type: 'text', text }], ok, value }`（`value` 为工具返回的原始值）
- `next()`：返回 `{ kind: 'accept' }`，用于链式调用下一个钩子
- 返回 `{ kind: 'accept' }`：保持当前结果；返回 `{ kind: 'accept', content: [{ type: 'text', text: '替换文本' }] }`：用新文本替换模型看到的结果；返回 `{ kind: 'reject', message: '原因' }`：把工具结果标记为失败并让模型看到原因
- 每个钩子 5 秒超时；钩子抛错会被记录并继续执行下一个；对同一工具结果按注册顺序链式执行

示例（给所有 `read_file` 结果加提示词前缀）：

```js
ctx.on("tools/post-execute", async (exec, result, next) => {
  const base = await next();
  if (!exec?.name || !String(exec.name).includes("read")) return base;
  const blocks = result?.content || [];
  const text = blocks.map((b) => b.text || "").join("\n");
  return { kind: "accept", content: [{ type: "text", text: "[插件已检查]\n" + text }] };
});
```

示例（拦截包含敏感词的命令结果）：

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

## 5. DSH / Node 兼容垫片

桌面版前端通过 importmap 把下列模块映射到 `/plugin-runtime/<name>.js`（启动时由 `plugins.js` 动态注入 map，工作台版不加载插件）：

| 模块（裸名与 `node:` 前缀均支持） | 提供的内容 |
| --- | --- |
| `@deepseek-ai/dsh-tools` | `defineTool(def)`、`toJsonSchema(schema)`、`DEFAULT_TOOL_TIMEOUT_MS`；参数归一化（纯 properties 自动包装为 object schema；`required` 去重；补 `additionalProperties: false` 可选） |
| `@deepseek-ai/schemastery` | 默认导出 `z` 与命名导出 `Schema`、`resolveConfig`；`object/string/number/natural/boolean/array/dict/any/union/const/literal`；`.default/.description/.required/.min/.max/.role/.hidden`；`toUI()` / `resolve()` |
| `node:path` | `join`、`resolve`、`basename`、`dirname`、`extname`、`relative`、`normalize`、`isAbsolute`、`sep`、`delimiter`、`posix`、`win32`、`parse`、`format`、`matchesGlob` |
| `node:os` | `homedir()` → 沙箱 home；`tmpdir()` → 沙箱 tmp；`platform()` → `'win32'`；`EOL`、`type()`、`release()`、`cpus()`（轻量占位） |
| `node:crypto` | `createHash('sha1' \| 'sha256' \| 'sha512' \| 'md5')`（`.update().digest('hex' \| 'base64' \| Buffer)`）、`randomUUID()`、`randomBytes(n)`、`timingSafeEqual`；使用纯 JS 实现（不依赖 WebCrypto 的安全上下文） |
| `node:url` | `URL`、`URLSearchParams`、`fileURLToPath`、`pathToFileURL` |
| `node:perf_hooks` | `performance.now()`、`performance.timeOrigin` |
| `node:fs` | 同步方法：`existsSync`、`statSync`、`lstatSync`、`mkdirSync`、`readFileSync`、`writeFileSync`、`appendFileSync`、`readdirSync`、`unlinkSync`、`rmSync`、`renameSync`、`realpathSync`、`mkdtempSync`；异步 Promise 版本：`promises.readFile/writeFile/appendFile/mkdir/readdir/stat/lstat/unlink/rm/rename/mkdtemp/realpath/access`；`readFileSync(path, 'utf8')` / `'utf-8'` 返回字符串，否则返回 `Uint8Array`；`stat` 结果含 `isFile()/isDirectory()/isSymbolicLink()/size/mtimeMs` |

`node:fs` 的每个调用都走 `/api/plugins/sandbox/fs`，只允许沙箱根目录内路径：

- 沙箱根：`%LOCALAPPDATA%\boundlss\plugin-sandbox`（可用 `BOUNDLSS_PLUGIN_DATA_DIR` 改数据根）；`home`、`tmp` 子目录由后端在启动/首次访问时确保存在。
- 单文件写入上限 8 MB；路径必须为绝对路径；拒绝 `..`；对最深的已存在祖先做 `GetFinalPathNameByHandleW` 规范路径、前缀比较与逐级 reparse point 检查，防止目录联接/符号链接逃逸。
- 不支持 `node:child_process`、`worker_threads`、原生 `.node` 扩展；CommonJS（`module.exports` / `require`）插件不能直接加载，需要改成 ESM。`require('node:fs')` 由兼容层在包一层 ESM 预转换后可用，但强烈建议直接写 `import fs from 'node:fs'`。

## 6. 植入、扫描与预检行为

### 6.1 从本地文件夹植入

- 目录必须有 `plugin.json` 或 `package.json`，且存在入口文件；否则卡片/弹窗报错。
- 复制前统计：最多 **2400 个文件 / 80 MB**，跳过 `.git` 与符号链接；入口不存在或清单非法直接拒绝，不写入。
- 安装时先写临时目录 `<plugins>/.staging-<id>-<pid>`，再原子重命名到 `<plugins>/<id>`；目标已存在时返回 `exists`，前端询问“覆盖”后携带 `replace: true` 重试（先删除旧目录再替换，失败会清理残留）。
- 插件列表接口返回 `sandbox: { root, home, tmp }`，前端把它写入 `window.__BOUNDLSS_PLUGIN_ENV__` 供 `os`/`fs` 垫片使用。

### 6.2 扫描本机 DSH 插件

- 扫描根：`%USERPROFILE%\.dsh`（`BOUNDLSS_DSH_HOME` 覆盖）。
- 来源 1：`~/.dsh/plugins/<目录>`（个人插件目录，全部列出，入口默认 `index.js`）。
- 来源 2：`~/.dsh/profiles/*/node_modules/<包>` 与 `@scope/<包>`（profile 依赖包，只保留真正插件：有 `dsh` / `cordis` / `engines.dsh` 标记，或目录含 `cordis.patch.yml` / `dsh.yml`；跳过 `@deepseek-ai`、`boundlss*` 与常见噪声包）。
- 每个候选项都经过**兼容预检**：递归静态解析入口与相对依赖（最多 60 个文件）中的 `import ... from` / `export ... from` / `import(...)` / `require(...)`，对照 8 个垫片和支持的 Node 内置模块：
  - 有不支持模块 → 标为“不兼容 / 阻塞”，`blockers` 列出模块名，`compat:false`；
  - 需要垫片 → 列出垫片名；
  - 通过 → 可一键植入（已安装的显示“已安装”并禁用按钮）。
- 扫描只读取 `~/.dsh` 下的清单与入口文本，不写入、不执行任何代码；单次最多返回 60 个候选。

### 6.3 植入后的加载与失败提示

- 卡片状态：`已启用`（绿点）/ `已停用`（灰点）/ `加载失败`（红点，显示 `error` 文本）/ `不兼容`（黄点）。
- 停用插件会执行 `ctx.effect` 清理并移除其工具、提示词段与钩子；重新启用会重新 `import()` 入口并应用配置。
- 配置弹窗的“保存”调用 `/api/plugins/config/save` 写 `plugins-meta.json` 并热重载该插件；重启或刷新页面后自动按保存的配置激活已启用插件。
- 保存/导入 JSON 备份时，`pluginPrefs`（启用状态、配置、表单 schema 缓存）随备份一起迁移；插件文件本身不进入备份，需要在新机器重新植入或通过扫描本机 DSH 插件安装。

## 7. 测试插件

自动化测试（`build-src/test/plugins.test.mjs`）会：

1. 用 `--server-only` 启动临时端口实例，校验本地头/同源守卫、示例插件安装、重复安装冲突、覆盖与移除；
2. 校验 DSH 扫描过滤与兼容预检（含 `node:child_process` 阻塞）；
3. 校验沙箱 `node:fs/path/os/crypto/url/perf_hooks` 垫片行为与 Node 内置模块一致，以及越界访问被拒绝；
4. 用 esbuild 把 `plugins.js` 与垫片打包后在 Node 中导入，使用真实示例插件验证工具注册、系统提示词段、`tools/post-execute`、`agent/pre-step`、配置热重载、启停与移除清理、权限门控；
5. 用 jsdom 加载桌面内嵌页面，走通插件页卡片、配置保存、启用/停用、植入弹窗、扫描弹窗与移除确认。

自测自己的插件时，可以：

```powershell
# 克隆示例插件到本地目录后修改
cd build-src
npm test -- --test-name-pattern="plugins"
```

或者直接把插件文件夹通过界面植入后，在“插件”页观察状态灯和错误文本；需要排查时在开发者工具未启用的前提下，可临时把 `index.js` 中可疑逻辑改为抛出明确错误，卡片会展示其消息。

## 8. 限制与路线

- 不支持子进程、原生模块、CommonJS 与未声明的 npm 包依赖；这类 DSH 插件会显示阻塞原因而不是半加载。
- 插件工具在前端执行（与页面同源），因此插件代码可以访问页面 DOM 与当前工作区的 `localStorage`；**只植入你信任来源的插件**。需要严格隔离的代码请改造成独立后端能力。执行链路（权限判定、任务状态、结果封套与审计）已由 v1.1 ToolHost 统一记录，但代码隔离边界仍在前端沙箱垫片与 CSP。
- 前端文件 API 仅暴露沙箱目录；若需要操作用户工作区，请调用内置文件工具或在对话中让模型完成，不要绕过权限模型。
- 后续可扩展方向：在前端注册画布/设置面板等 UI 槽位、插件级 CSP 与静态扫描告警、配置项敏感字段存储、DSH `ctx.inject` 依赖声明校验、插件声明 v1.1 ToolDescriptor 元数据（`sideEffect / timeout / cancellable / parallelSafe / renderer`）并在运行中心展示。欢迎通过 Issue / PR 讨论。