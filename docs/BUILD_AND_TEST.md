# 构建与测试指南

本文档面向从源码构建、运行自动化测试与发布新版本的开发者。日常下载安装见根目录 [README](../README.md)，按版本学习与开发思路见 [LEARNING_PATH.md](LEARNING_PATH.md)。

## 1. 环境要求

**运行环境（最终用户）**

- Windows 10 / 11 x64
- Microsoft Edge WebView2 Runtime（Windows 11 通常预装；Windows 10 安装 Evergreen Runtime）
- 不需要 .NET、Node.js、Python 或 VC++ Redistributable

**构建环境（开发者）**

| 组件 | 版本 / 说明 |
| --- | --- |
| Node.js | 20+；仅用于 esbuild、打包脚本与 `npm test` |
| Rust | MSVC 目标 `x86_64-pc-windows-msvc`；开发时使用 `1.101.0`，较新的稳定版同样适用 |
| Visual Studio 2022 C++ 生成工具 | 需要 `link.exe`（Hostx64\x64）与 Windows SDK 库（`rc.exe`、`kernel32.lib`、`user32.lib`、`gdi32.lib`、`shell32.lib`、`winhttp.lib`、`ole32.lib`、`advapi32.lib` 等） |
| Windows SDK | 10.0.19041 或更新 |
| WebView2 NuGet Loader | 仓库已带 `build-src/desktop/vendor/webview2/runtimes/win-x64/native/WebView2Loader.dll`（`Microsoft.Web.WebView2` 1.0.4402.50）；如需更换版本，从 NuGet 下载同名包后替换该文件即可 |

### 自动探测构建环境

`build-src/build-env.ps1` 提供共享发现函数，两个构建脚本都会自动 dot-source：

- **Rust 工具链**：依次检查环境变量 `BOUNDLSS_RUST_TC` → PATH 中的 `cargo.exe` → `%USERPROFILE%\.cargo` → `%USERPROFILE%\.rust-toolchain\active`。
- **MSVC / Windows SDK**：通过 `vswhere.exe` 查找 VS 2022 BuildTools / Community / Professional / Enterprise，或探测 `C:\Program Files\Microsoft Visual Studio\2022\*`、`C:\Program Files (x86)\Microsoft Visual Studio\2022\*`。
- **`Initialize-RustEnv`** 组装 `PATH`、`LIB`、`INCLUDE`、Windows SDK 版本目录，并返回 `cargo.exe`、`rc.exe` 路径；找不到时直接给出可读的错误提示。
- 不需要也不接受个人电脑写死的用户目录路径；如需指定非标准工具链，设置 `BOUNDLSS_RUST_TC` 即可。
- **PowerShell 启动器**：npm 脚本通过 `build-src/run-ps.mjs` 调用 `.ps1`，按 `BOUNDLSS_PWSH` → PATH 中的 `pwsh` / `powershell` → `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` → `%ProgramFiles%\PowerShell\7\pwsh.exe` 顺序查找，兼容只装了 Windows PowerShell 5 或 PowerShell 7 的机器。也可以直接运行 `pwsh -NoProfile -ExecutionPolicy Bypass -File build-desktop.ps1`。

## 2. 安装依赖

```powershell
cd build-src
npm ci
```

`npm ci` 只安装构建/测试用的 devDependencies（esbuild、jsdom、@resvg/resvg-js、MCP SDK 等），不会下载 Rust crate——Rust 工程没有任何第三方依赖，可离线构建（`cargo build --release --offline`）。

## 3. 构建

### 3.1 桌面版与绿色目录

```powershell
cd build-src
npm run build:desktop
```

`build-desktop.ps1` 的步骤：

1. `node build.mjs`：用 esbuild 把 `src/`、`styles.css` 打成 `desktop/web/{index.html, app.js, app.css}`；同时（需要时）构建 `harness-lite-workbench/`。
2. 使用 `rc.exe` 在 `rust/` 目录内以相对路径编译 `app.rc`（图标 `../desktop/app.ico`、清单 `../desktop/app.manifest`）生成 `rust/app.res`。
3. `cargo build --release --offline --bin boundlss`（MSVC x64，release 配置 `opt-level=2`、`lto=true`、`codegen-units=1`、`panic="abort"`、`strip=true`）。
4. 组装 `..\boundlss-desktop\`：`boundlss.exe`、`WebView2Loader.dll`（来自 vendor，按哈希判断是否复制）、`README.md`（来自仓库根）。任何一步失败脚本会以非零状态退出。

产物位置（相对仓库根）：

```text
boundlss-desktop/boundlss.exe
boundlss-desktop/WebView2Loader.dll
boundlss-desktop/README.md
```

### 3.2 单文件自解压安装器

```powershell
cd build-src
npm run build:sfx
```

`build-self-extract.ps1` 默认先执行桌面版构建（可传 `-SkipDesktopBuild` 跳过，适合只改了 README/载荷重新打包），然后：

1. `node pack-sfx.mjs`：把 `boundlss-desktop/{boundlss.exe, WebView2Loader.dll, README.md}` 打包为 `rust/sfx_payload.bin`（BLSF 格式见 [ARCHITECTURE.md](ARCHITECTURE.md#8-自解压安装器与-blsf-格式)）。
2. `cargo build --release --offline --bin boundlss-self-extract`，通过 `include_bytes!("../sfx_payload.bin")` 把载荷编进安装器。
3. `boundlss-self-extract.exe` 先复制到仓库根 `boundlss-self-extract.exe`，再复制到当前用户桌面（若桌面目录存在），实现根目录、桌面与发布包同步。

> 修改 `README.md` 后请重新运行 `npm run build:sfx`（或至少执行桌面构建与 SFX 构建），否则 `boundlss-desktop/README.md` 与安装器里内嵌的仍是旧手册。

### 3.3 只构建前端

```powershell
cd build-src
npm run build
```

输出到 `build-src/desktop/web/` 与 `harness-lite-workbench/`（取决于 `build.mjs` 当前配置）。修改前端源码后如果没有重新构建桌面版，`boundlss.exe` 内嵌的仍是上一次构建的 `app.js` / `app.css`。

### 3.4 图标

```powershell
cd build-src
npm run icon
```

`make-icon.ps1` 从 `desktop/icon-source.png`（无水印原始素材）裁切并生成 1536 母版、插件/前端用 PNG 与 `desktop/app.ico`（多尺寸 16–256）。重新构建桌面版时 `app.rc` 会把 `app.ico` 编进 exe。图标修改后请同步更新 `docs/assets/logo.png`。

### 3.5 原子构建产物与 `.gitignore`

以下为可重新生成的中间产物，不提交仓库：`node_modules/`、`build-src/rust/target/`、`build-src/rust/app.res`、`build-src/rust/sfx_payload.bin`、`*.pdb`、`*.log`。`boundlss-desktop/` 与根 `boundlss-self-extract.exe` 是发布产物，仓库中保留最新版本；旧版本请直接替换，不要保留历史副本。

## 4. 自动化测试

```powershell
cd build-src
npm test
```

`package.json` 的 `test` 脚本等价于：

```text
node --test --test-concurrency=1 test/core.test.mjs test/ui-local.test.mjs test/ui-workbench.test.mjs test/desktop.test.mjs test/static.test.mjs test/plugins.test.mjs test/kernel.test.mjs test/v12.test.mjs test/v13.test.mjs test/v15.test.mjs
```

`--test-concurrency=1` 表示按文件串行；每个文件内部测试用例逐个执行。当前基线 **106 项全部通过**（10 个测试文件：旧 9 文件 94 项 + `v15.test.mjs` 11 项含子测试；含 `kernel.test.mjs` v1.1 内核验收 + 原生多语言运行时验收、`plugins.test.mjs` v1.2 插件平台验收、`v12.test.mjs` v1.2.0 MCP/检查点/OpenAPI 验收、`v13.test.mjs` 证据式写入门禁/技能通道/离线知识包/预检信任边界验收、`v15.test.mjs` v1.4 本地知识层与 v1.5 DSH 兼容桥/可选本地能力包验收，`ui-local.test.mjs` 运行中心 UI 集成测试与设置内 MCP 面板 / 归档对话 / 过程折叠 / 续写 / 错误卡 / 未绑定工作区文件夹引导测试、工作区图片上传/预览/持久化测试、生成中后台导航并并发启动第二会话测试、回到底部结构断言、**输入框「+」计划/目标菜单与运行时绑定/旧面板隐藏测试**，以及 `core.test.mjs` 回答框架 / 回复风格 / Markdown 高亮 / 续写 / 归档状态 / 未绑定工作区预检 / 工作区图片多模态上下文与纯文本回退 / 多会话独立生成状态测试）。除 `kernel.test.mjs` 的内置无头浏览器验收会真实启动系统 Edge / Chrome headless（一次性临时 profile，测试结束调用 `browser close`）外，其余测试不驱动真实浏览器自动化工具；测试不修改用户的真实桌面快捷方式（临时桌面目录通过环境变量隔离），但会真实启动 `boundlss.exe --server-only` / `--smoke-test` 与安装器窗口，因此请在无残留 `boundlss.exe` 进程时运行。v1.1 内核测试与插件 v2 测试使用临时 `--server-only` 实例，数据目录自动隔离，不会污染 `%LOCALAPPDATA%\boundlss\audit` 或用户插件目录；`v12.test.mjs` 额外通过 `BOUNDLSS_DATA_DIR` / `BOUNDLSS_CHECKPOINT_DIR` 把检查点与 MCP 配置隔离到临时目录，并用真实 Node stdio 假 MCP 服务验证握手、工具发现、执行、RPC 与移除清理；`v15.test.mjs` 通过隔离的 `BOUNDLSS_DATA_DIR` 验证知识层与能力包，并用本机 Node HTTP 服务与 `csc.exe` 编译的 fake whisper 可执行文件覆盖 `http_fetch` 与 `transcribe_audio` 成功路径，不访问外网、不下载模型。`desktop.test.mjs` 会校验当前 `boundlss-self-extract.exe` 解压出的 `boundlss.exe` 与 `boundlss-desktop\boundlss.exe` 字节一致，因此**改完 Rust / 前端 / README 后必须重建桌面版与 SFX**，否则该断言会失败。

> 建议在低 CPU 环境让测试以较低优先级运行，例如：

```powershell
$p = Start-Process npm.cmd -ArgumentList 'test' -WorkingDirectory (Get-Location) -PassThru -WindowStyle Hidden -RedirectStandardOutput test-out.log -RedirectStandardError test-err.log
$p.PriorityClass = 'BelowNormal'
$p.WaitForExit()
Get-Content test-out.log -Tail 30
```

### 4.1 测试文件职责

| 文件 | 类型 | 覆盖内容 |
| --- | --- | --- |
| `core.test.mjs` | Node 单元测试（25 项） | 状态清理与备份、Markdown 安全、SSE 流式解析、工具调用、GitHub、子智能体、上下文压缩、权限与工作区上下文、回答框架 / 回复风格 / Markdown 高亮 / 续写 / 归档状态 / 未绑定工作区预检、工作区图片多模态上下文与图片 400 自动回退纯文本、多会话独立生成状态等核心逻辑 |
| `ui-local.test.mjs` | jsdom UI 测试（22 项） | 加载真实的 `build-src/desktop/web/index.html` 与 `app.js`，走通设置/模型连接/流式对话/技能/快捷任务/工作区/文本与图片文件上传（缩略图/预览/持久化/不支持类型拦截）/GitHub 搜索与引用/手动压缩/子智能体/备份导出导入/停止与重新生成/持久化与重置、布局与插件页交互、**设置 → MCP 服务面板添加服务**、**设置 → 归档对话标签页（侧栏不设入口 / 搜索 / 只读查看 / 恢复 / 删除并返回设置 / 重启水合）**、**后台生成中打开设置/回首页/新建会话并并发启动第二会话、侧栏运行标记、切回后台会话继续流式与停止、无阻断提示**、**回到底部按钮位于 `.chat-stage` 且含图标圆**、**输入框「+」菜单计划/目标发送：模式提示与占位符、计划回复自动创建 Plan Canvas 并绑定会话/内嵌卡片/chip 解绑、目标注入系统提示词并持久化、旧「记忆与计划」设置标签与右侧计划标签隐藏**；运行中心测试校验副标题无版本号、任务审核标记（人工审批 / 无需审核 / 完全权限：无需审核）与审计「审核」列 |
| `ui-workbench.test.mjs` | jsdom 冒烟 | 豆包工作台版宿主 `postMessage` 握手与 RPC，工作台清单/CSP 约束 |
| `desktop.test.mjs` | 真实进程集成 | PE 头检查（x64、GUI 子系统、无控制台）、源码与体积约束、`--server-only` HTTP 契约（静态资源、404/405/413、HTTPS-only 代理、真实 GitHub API 代理）、`--smoke-test` 真实 WebView2 冒烟、最小化/还原/最大化、托盘后台运行（关闭窗口后进程存活、服务健康、二次启动唤醒、托盘退出）、SFX `--extract-only` 幂等/覆盖/越界拒绝与 GUI 安装器打开关闭、默认端口 `47913` |
| `static.test.mjs` | 静态不变量 | 工作台清单/CSP/图标；桌面内嵌前端无外链/内联脚本，CSS 无 `url()`/`@import`；Rust 源码安全不变量（HTTPS-only、4 MB 上限、TLS 校验未关闭、右键过滤、文件夹选择、无 `cmd.exe`/外部浏览器）；旧 C# 源码与托管 DLL 已移除 |
| `plugins.test.mjs` | 后端 + 运行时集成（7 项） | 临时 `--server-only` 实例的本地头/同源守卫、示例插件安装/冲突/覆盖/移除、DSH 扫描过滤与兼容预检、沙箱文件 API 与越界拒绝、插件静态资源与 8 个垫片；esbuild + Node 中加载 `plugins.js` 验证工具/提示词/钩子/热重载/清理/权限门控；jsdom 走通插件页卡片、配置、启停、植入、扫描与移除确认；**v1.2 新增**：清单 v2 预检（能力/贡献点/未知能力/不支持钩子/运行时版本/空贡献提示与「缺什么·为什么不能装」摘要）、安装/升级/回滚与 `.history` 历史备份、3 个官方示例与 4 文件模板、`CAPABILITY_DENIED / CONTRIBUTE_DENIED / SLOT_READONLY / SLOT_INTERACTIVE` 运行时门控、四类 UI 插槽（只读/交互、`view.setData/setDraft/toast`、输入区动作、结果渲染器与斜杠命令）、插件定时器禁用清理、坏插件隔离；jsdom 覆盖插件页 v2 卡片与能力 chip、设置页交互卡片保存、输入区动作写入草稿、`/` 命令、工具结果自定义渲染、预检嵌套结果解包与安装拦截、官方示例/模板按钮热插入 |
| `kernel.test.mjs` | v1.1 内核集成验收 | 真实 `--server-only` 实例：本地头/Origin 守卫；`/api/tools/catalog` 版本/六段流水线/22 个原生描述符（含 `browser` / `computer` / `diagnose` / `polyglot` / `skill` / 知识层 / 能力包工具）/必填字段/5 档权限/6 种来源（含 `mcp`）；五档权限 ×（7 个原有原生 + 4 外部）= 55 格矩阵与磁盘未改动校验（`autoReview` 格携带 `reviewed:true`）；内置无头浏览器全链路（系统 Edge headless：`chat` 拒绝、`readOnly` 快照/ref/只读动作、`readOnly` 拒绝点击、`workspaceWrite` 点击/输入/选择/脚本、PNG 截图与 `image` 产物、`target="_blank"` 新标签页附着、`wait` 选择器、`autoReview` 未复核拒绝与复核放行、`close` 释放）；原生电脑操作验收（`list_windows` 真实窗口枚举、`state` 控件树、`screenshot` PNG 与 image 产物、`chat`/`readOnly` 交互动作拒绝、`close` 不关闭真实窗口、JobCenter 日志）；诊断基线验收（静态指纹与 JSON 证据、`workspaceWrite` 拒绝命令、`autoReview` 未复核拦截、`fullAccess` 通过/失败/超时分类、`verify` 指纹比对与 `matchesBaseline`、证据文件与任务日志）；原生多语言运行时验收（`detect` 运行时清单与版本、`analyze` JS/Python 项目主语言/框架/入口/推荐命令/工具链缺口、`run` 显式命令与 `task=test` 自动解析 `npm test`、失败命令退出码与排障提示、`troubleshoot` 静态 `ModuleNotFoundError` 分类与运行失败 `node-module-missing` 分类、`chat`/`readOnly`/`workspaceWrite` 权限拒绝与 `autoReview` 复核放行、JobCenter 日志）；`autoReview` 联动验收：缺失 `reviewed` 返回 `AUTO_REVIEW_REQUIRED` 且不落盘、`reviewed:true` 记为 `reviewed`、`fullAccess` 记为 `auto`（无需审核）、`phase:"review"` 记录 `AUTO_REVIEW_DENIED / AUTO_REVIEW_FAILED` 失败任务与审计 `allowed:false`；`INVALID_ARGS / UNKNOWN_TOOL / UNKNOWN_MODE / WORKSPACE_SCOPE_DENIED`；审批 202 → 拒绝/批准 → 异步执行、封套、日志、产物；外部工具注册与 `track` 全生命周期（重复 finish 幂等、progress 100、摘要覆盖）；长命令刷新恢复、取消 API < 500 ms、执行器 1 秒内感知、Job Object 杀掉进程树、事件序列；SSE `text/event-stream` 与 `Last-Event-ID` 重连不重放旧事件；审计 tail/export（NDJSON 完整字段、各类结果均有记录、产物打开只接受任务产物）；旧 `/api/fs/*`、`/api/exec` 兼容并写入 `sessionId:"legacy"` 审计 |
| `v12.test.mjs` | v1.2.0 新能力验收（6 项） | 隔离数据目录启动 `--server-only`：`/api/health`（`edition:"无界"`、`version:"1.5.0"`、`toolHost:"v2"`、`capabilities.polyglotRuntime/pluginConverterCore`、`framework` 3.1 四项能力与 `coreServices:["plugin-converter"]`、`endpoints/permissionModes/toolSources`）与 `/api/openapi.json` 3.1 结构、关键路径（含 `/api/framework/convert/analyze|run`）、安全方案、未知 `/api/*` JSON 404；检查点在 `fs_edit` / `fs_write` 前自动快照、结果携带 `checkpoint`、任务详情与列表可查、回滚恢复原内容、新建文件回滚被删除、缺失任务 `CHECKPOINT_NOT_FOUND`、只读拒绝不落盘；真实 Node stdio 假 MCP 服务（`initialize`、`tools/list`、`tools/call`）经 `/api/mcp/add` 连接并发现 `mcp.test-echo.echo`，`inputSchema` 入 ToolHost 目录，`/api/tools/execute` 全权限执行并产生任务记录，`chat` 档拒绝，`/api/mcp/rpc` 的 `initialize / tools/list / tools/call`（含提权与拒绝路径），重连与移除后工具立即摘除；非法配置返回 `INVALID_ARGS` / `MCP_NOT_FOUND` |
| `v13.test.mjs` | v1.3.0 新能力验收（10 个测试项，含子测试） | 前端 3 项：证据式写入门禁（无证据拒绝、口头“已检查”不算、不同路径/失败读取不算、同路径成功读取放行、父目录 `fs_list` 放行新文件、豁免/关闭/只读类工具不受限、同目标连续 3 次拦截后带 `gateWarning` 放行）；技能通道（`mergeSkillCatalog`、`/apple-design` 命令展开、旧参考资料在 ≥2 条后续助手消息后折叠、最近结果不折叠）；统一技能中枢（只暴露单个 `skill` 工具、旧 9 名不出现、系统提示词无固定目录、`enableSkills` 关闭后隐藏、斜杠命令展开指向 `skill(action="auto")`）。Rust 集成 1 项含 6 个子测试：health 版本 `1.3.0` 与技能/设计/doctor 能力标记、内置知识包文件数与 Apple HIG/modern-web 计数、离线 `skill_list/skill_read/skill_search`、`skill_doctor`（含 `NEED_SETUP` 不阻塞与错误码 `retryable`）、9 个新工具经 ToolHost（参数校验统一错误封套、对比度、颜色 token lint、无障碍 lint）、纯 `SKILL.md` 技能包转换识别/预检/不执行脚本的安全安装、缺失引用阻断、内置同名技能阻止覆盖；统一技能中枢（`skill(action="auto")` 选中 `apple-design`、`POST /api/skills/route` 选中 `click-path-audit`、未命中不加载正文、强制 `tdd` 的 `max_chars` 截断、`list=14`、`read/search/hig/web/contrast/tokens/a11y/doctor` 分发、非法参数 `INVALID_ARGS`、旧 `skill_list` 兼容别名） |

| `v15.test.mjs` | v1.4 / v1.5 新能力验收（11 个测试项，含子测试） | 隔离数据目录启动 `--server-only`：DSH 0.4 兼容 RPC（`listBundles` 返回 `runtimeVersion` 与 `bundles`、`listVersionExemptions`、`setVersionExemption`、`listVersions`、`updateBundle`、`METHOD_NOT_FOUND` 与 `POST /api/plugins/dsh/list` 别名）；长期记忆写入与 `{version,entries}` 文件格式、冻结快照不随会话中修改变化并附 `changedText` 变更注记、`refresh:true` 重新冻结、USER 级需 `explicitUserRequest`、本地会话同步/检索、技能库体检（失效引用告警）、归档移出 installed 并写 ledger、按名称恢复、`cron` 缺配置任务创建为 `blocked_config` 且 `claim` 零模型调用并仅首次带通知、有效任务 `run-now` 后可 claim 并上报结果；评测 SHA-256 指纹、6 组配对样本比较晋升、样本不足不晋升、激活失败自动回滚且 `activeConfigId` 不变、append-only 计数；`http_fetch` 本机 HTTP RSS 抓取与截断、拒绝 `file://` 与带凭据 URL、404 错误封套、只读档拒绝；`daily_brief` 同批重复 URL 保留最高分整条、分数排序与 `maxItems` 截断、跨日 URL 去重、全部重复 `written:false`、只读档拒绝；`transcribe_audio` 状态探测、扩展名与缺失文件错误、只读档拒绝、fake whisper 可执行文件真实成功路径写出带正文 Markdown；`/api/capabilities/status` 中文模块名与就绪状态、`autoDownloadModels:false`；前端验证旧设置面板/右侧计划标签隐藏、输入框「+」计划/目标菜单与模式草稿、`autoBindPlanFromTurn` 自动保存并绑定计划、目标注入系统提示词、内嵌计划卡片与绑定 chip、记忆写入/快照冻结/变更注记、会话检索、批注阻塞/解决批注/verdict 与版本冲突拒绝 |

### 4.2 常用定向运行

```powershell
cd build-src
node --test --test-concurrency=1 test/core.test.mjs
node --test --test-concurrency=1 test/kernel.test.mjs
node --test --test-concurrency=1 test/plugins.test.mjs
node --test --test-concurrency=1 --test-name-pattern="local UI v2" test/plugins.test.mjs
node --test --test-name-pattern="run center" test/ui-local.test.mjs
node --test --test-name-pattern="tray" test/desktop.test.mjs
node --test --test-concurrency=1 test/v15.test.mjs
```

> `desktop.test.mjs` 与 `plugins.test.mjs` 需要先生成 `boundlss.exe`、`boundlss-self-extract.exe`（即先执行 `npm run build:sfx`），否则会因产物缺失或版本过旧失败。低 CPU 环境构建时建议设置 `CARGO_BUILD_JOBS=2` 并以 `BelowNormal` 优先级运行构建脚本。

> 只改了 Rust 源码（例如 `plugins.rs` 清理 warning 或官方示例 renderer）后，必须重新执行 `npm run build:desktop` 再执行 `npm run build:sfx`（或直接 `npm run build:sfx` 会先构建桌面），否则 `boundlss-desktop\boundlss.exe`、SFX 载荷、`SHA256SUMS.txt` 与测试断言会不一致。

### 4.3 自检参数

```powershell
# 真实窗口冒烟：加载内嵌 UI 后写报告并退出
.\boundlss-desktop\boundlss.exe --smoke-test "$env:TEMP\boundlss-smoke.json"
Get-Content "$env:TEMP\boundlss-smoke.json"

# 仅启动本地服务（返回实际端口）
.\boundlss-desktop\boundlss.exe --server-only "$env:TEMP\boundlss-port.txt"
$port = Get-Content "$env:TEMP\boundlss-port.txt"
Invoke-RestMethod "http://127.0.0.1:$port/api/health"
Invoke-RestMethod "http://127.0.0.1:$port/api/tools/catalog" -Headers @{ 'X-Boundlss-Local' = '1' }
Invoke-RestMethod "http://127.0.0.1:$port/api/jobs/list" -Headers @{ 'X-Boundlss-Local' = '1' }

# 经 ToolHost 执行一次原生工具（标准结果封套）
$body = @{ tool='fs_read'; args=@{ path='README.md' }; mode='readOnly'; workspaceRoot=(Get-Location).Path } | ConvertTo-Json -Depth 5
Invoke-RestMethod "http://127.0.0.1:$port/api/tools/execute" -Method Post -ContentType 'application/json' -Headers @{ 'X-Boundlss-Local' = '1' } -Body $body

# 导出工具审计 JSONL（需本地头）
Invoke-WebRequest "http://127.0.0.1:$port/api/audit/export" -Headers @{ 'X-Boundlss-Local' = '1' } -OutFile "$env:TEMP\boundlss-audit.jsonl"

# 查看 OpenAPI 3.1 文档与健康巡检
Invoke-RestMethod "http://127.0.0.1:$port/api/health"
Invoke-RestMethod "http://127.0.0.1:$port/api/openapi.json"

# 查看 MCP 服务与检查点（需本地头）
Invoke-RestMethod "http://127.0.0.1:$port/api/mcp/list" -Headers @{ 'X-Boundlss-Local' = '1' }
Invoke-RestMethod "http://127.0.0.1:$port/api/checkpoints/list" -Headers @{ 'X-Boundlss-Local' = '1' }

# 安装器只解压
.\boundlss-self-extract.exe --extract-only "$env:TEMP\bls-extract-check"
```

`--smoke-test` 报告包含页面就绪耗时、控制器就绪耗时、版本、页面标题与 WebView2 结果，可用于回归启动性能。测试结束后若发现残留进程，可确认无未保存会话后结束 `boundlss.exe` / `msedgewebview2.exe`（仅测试启动的进程，避免误杀用户自己的 Edge）。

## 5. 发布新版本清单

1. 修改 `build-src/rust/src/lib.rs` 的 `APP_VERSION`（与 `Cargo.toml` 的 `version` 保持一致）；若插件平台有破坏性变更，同时修改 `build-src/rust/src/plugins.rs` 与 `build-src/src/plugins.js` 的 `PLUGIN_RUNTIME_VERSION`，并同步官方示例的 `engines.boundlss`（当前示例写 `>=1.2.0`，兼容 1.2.x；运行时版本为 1.5.0）。修改 `build-src/resources/packs/` 后先运行 `node build-src/build-packs.mjs` 重新生成 `build-src/rust/resources/packs.pack`，再构建 Rust。
2. `npm run build:sfx`（内部会先构建桌面版，把 README 与二进制同步到 `boundlss-desktop/`、仓库根与桌面）。
3. 运行全套 `npm test` 并保留通过记录（当前基线 106 项，10 个测试文件）。
4. 更新 `README.md` / `docs/` 中与版本相关的数字（不要写入二进制自身的 SHA256，因为重新打包会改变二进制）；重新计算并覆盖仓库根 `SHA256SUMS.txt`：
   - 只保留最新构建产物与文档，不保留旧版副本；
   - 如需显示图示，使用 `docs/assets/` 中随仓库维护的截图与 SVG。
5. 提交并打标签（如 `v1.5.0`），推送仓库；在 GitHub Releases 创建同名 Release，上传仓库根的 `boundlss-self-extract.exe` 作为资产，并把 `SHA256` 写入 Release 说明与仓库根 `SHA256SUMS.txt`：

```powershell
Get-FileHash .\boundlss-self-extract.exe, .\boundlss-desktop\boundlss.exe -Algorithm SHA256
```

> 本地发布流程与 GitHub 推送解耦：先在本地完成构建、测试与 `SHA256SUMS.txt`，确认后再手动推送/发布；若在本地重新构建了 `boundlss-desktop` 或 README，必须重新运行 `npm run build:sfx`，确保 SFX 内嵌载荷与 `boundlss-desktop/`、`SHA256SUMS.txt` 一致。

6. 用另一台干净的 Windows x64 机器下载 Release 资产，双击安装并确认：
   - 原生安装器界面正常、可选择安装目录、可创建桌面快捷方式；
   - 首次启动显示白色 UI 与调色器联动的默认外观；
   - 关闭窗口后托盘保留图标，再次启动可唤醒，托盘菜单可退出；
   - 设置中可填写 API Key 并连接模型；
   - 插件页可一键植入 3 个官方示例与插件模板，卡片显示清单 v2 / 兼容徽章与能力 chip；交互设置卡片、右侧面板 Tab、输入区动作与工具结果自定义渲染可用；预检不通过的插件明确显示「缺什么 / 为什么不能装」并阻止植入；停用/启用彻底清理插槽与定时器；升级失败自动回滚；
   - 运行中心可列出任务、审批/取消、打开产物并导出审计 JSONL；任务卡显示「人工审批 / 自动审查（已复核、已拒绝、审核失败、未复核）/ 完全权限：无需审核」；界面不显示版本号；托盘提示显示运行中任务数并在任务完成时弹出气泡；
   - v1.2.1 新增：`GET /api/framework` 返回 `boundlss-core-rust` 3.1 四项能力与 `coreServices:["plugin-converter"]`，插件页只保留三张可启停原生能力卡片（无头浏览器 / 电脑操作 / 诊断与修复基线），多语言运行时 `polyglot` 始终启用；`polyglot` 可探测本机运行时、分析主流语言项目并给出 install/build/run/test/lint 命令；**设置 → MCP 服务** 标签页（插件页不再显示 MCP 面板）可添加 stdio MCP 服务并看到已连接与工具 chip，移除二次确认后工具立即从工具表消失；侧栏会话归档后从工作区列表隐藏，归档管理位于「设置 → 归档对话」标签页（侧栏底部无归档入口），该标签页内搜索/只读查看（无输入框）/恢复/删除（取消与确认均返回设置归档页）与重启水合均正常；`fs_edit / fs_write / fs_delete` 任务详情出现检查点摘要与「回滚此次修改」，点击后文件内容恢复或新建文件被删除；`GET /api/health` 显示 `edition:"无界"` 与 `toolHost:"v2"`，`GET /api/openapi.json` 可打开完整 3.1 文档。
   - 插件页「技能中枢」卡片只显示摘要，点击图标或标题打开「技能中枢 · 技能管理」弹窗，内显示内置技能 / 离线知识包（Apple HIG 原文 / modern-web-guidance / demolab / ECC 精选）/ 已安装技能分组与离线标识，支持新建/编辑/删除/启停，侧栏不再有独立技能入口；`/apple-design` 可展开技能提示；`skill_doctor` 返回知识包完整性、HIG 124 篇与 modern-web 217 篇统计；无证据直接写文件被门禁拦下并显示证据卡，读取后可写入；连续 3 次同一写入被门禁拦下后带警告放行；`/api/skills/preflight` 拒绝缺失引用与内置同名技能，纯 `SKILL.md` 安装不执行脚本。
   - v1.4 / v1.5 新增：**输入框左下角「+」菜单（豆包同款 计划 / 目标）**——选「计划」输入任务描述后，模型首回合收到「先输出可执行计划、不要直接执行」运行时指令，回复自动保存为本地 Plan Canvas 并绑定当前会话（回复下方内嵌「计划已绑定当前会话 · v1」卡片，输入框上方出现「计划」绑定 chip，可解除绑定；后续回合系统提示词带已绑定计划 ID 并可在工具权限允许时用 `plan_canvas` get/update）；选「目标」后目标写入会话并持续注入系统提示词，输入框上方出现「目标」chip 可解绑；原设置「记忆与计划」大面板与右侧检查器「计划」标签已移除，旧 `settingsTab='knowledge'`/`inspectorTab='plan'` 自动回退；长期记忆仍由运行时每回合自动冻结注入（会话内修改附 `changedText` 变更注记）。底层仍保留长期记忆（`memory/rules/user` 三层，用户级需显式确认）、会话检索、Plan Canvas 批注/verdict/版本冲突/归档、cron 预检/claim、技能库体检归档恢复与 ledger、评测比较与激活回滚，以及可选能力包（文档转换 / 本地语音 / 求解器 / 文风体检 / 每日简报）状态与管理 API；`http_fetch` 抓取公开 HTTP(S) 页面、`daily_brief` 生成去重后的每日简报、`transcribe_audio` 用本地 whisper.cpp 写出转写 Markdown；`POST /api/plugins/dsh/rpc` 可用 `listBundles / listVersionExemptions / setVersionExemption / listVersions / updateBundle` 管理旧 DSH 插件兼容；`GET /api/health` 版本显示 `1.5.0`。

## 6. 故障排查

| 现象 | 处理 |
| --- | --- |
| `cargo.exe` 找不到 | 安装 Rust 并选择 MSVC 工具链；或设置 `BOUNDLSS_RUST_TC` 指向工具链目录（包含 `bin\cargo.exe`） |
| `rc.exe` / `link.exe` 找不到 | 安装 Visual Studio 2022 C++ 生成工具与 Windows SDK；运行 `vswhere` 确认已安装；在 “Developer PowerShell for VS 2022” 中重试 |
| WebView2Loader.dll missing under vendor | 从 NuGet 下载 `Microsoft.Web.WebView2` 1.0.4402.50，把 `runtimes/win-x64/native/WebView2Loader.dll` 复制到 `build-src/desktop/vendor/webview2/runtimes/win-x64/native/` |
| 复制 `boundlss.exe` 失败（文件占用） | 关闭正在运行的 boundlss（托盘右键“退出 boundlss”），确认任务管理器中无残留 `boundlss.exe` 后重试 |
| `--smoke-test` 超时或页面空白 | 确认系统 WebView2 Runtime 已安装；设置 `BOUNDLSS_RUST_DEBUG=1` 后查看 `%TEMP%\boundlss-rust-debug.log`；检查是否有代理/安全软件拦截 `http://127.0.0.1` |
| 测试偶发端口占用 | 默认端口 `47913`，占用时自动回退至 `47914–47920`；确认 47913–47920 未被其它服务长期占用 |
| 安装器界面文字模糊 | 应用为 Per-Monitor DPI 感知；请确认 Windows 显示缩放设置正常，或重新运行 `npm run build:sfx` 使用最新版本 |
| `desktop.test.mjs` 报 `sfx extracts byte-identical boundlss.exe` | SFX 内嵌载荷比 `boundlss-desktop\boundlss.exe` 旧；重新执行 `npm run build:sfx`（或 `node run-ps.mjs build-self-extract.ps1 -SkipDesktopBuild`）后重算 `SHA256SUMS.txt` |
| 插件预检失败 / 无法植入 | 打开「植入插件」弹窗查看预检面板的「缺什么 / 为什么不能装 / 建议」；按错误码修正清单（例如在 `capabilities` 补对应能力或在 `contributes` 声明工具名）；详见 [PLUGIN_GUIDE.md](PLUGIN_GUIDE.md) |
| 插件运行时报 `CAPABILITY_DENIED` / `CONTRIBUTE_DENIED` | 清单 v2 要求能力与贡献点双重声明：先确认 `capabilities` 包含所需能力，再确认 `contributes` 列出具体工具/提示词/钩子/命令/插槽 id，然后重载或重启插件 |
| 插件插槽报 `SLOT_READONLY` / `SLOT_INTERACTIVE` | 只读插槽不能注册或触发 `onAction`；交互插槽（面板/设置/渲染器）必须提供 `onAction`，输入区动作必须提供 `run`；让清单 `mode` 与运行时注册的 `mode` 保持一致 |
| GitHub 下载慢 | 可先克隆仓库或使用代理下载 Release 资产；boundlss 自行代理模型请求时会沿用系统（含 VPN）代理设置 |