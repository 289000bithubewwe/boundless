# 无界 boundlss · 学习与开发路线

> 旧版本不是“过期的安装包”，而是这个项目从 0 到 1 的**四级台阶**。
> 这篇文档把 **v1.0.0 → v1.1.0 → v1.2.0 → v1.2.1 → v1.3.0 → v1.4.0 → v1.5.0** 的真实演进过程拆成可照着读、照着改、照着做一遍的学习路线；GitHub Releases 上的旧版本会长期作为**学习版**保留，并与本文档互相链接。

---

## 1. 为什么每个旧版本都值得保留

很多开源项目只保留最新版，旧版只剩一个 tag。boundlss 特意把 **v1.0.0、v1.1.0、v1.2.0** 保留为学习版，因为每一次大版本都解决了一个完整的工程问题，而不是零散地堆功能：

| 版本 | 定位 | 这一版真正教你的东西 | 适合怎么读 |
| --- | --- | --- | --- |
| **v1.0.0 最老学习版** | Rust x64 原生桌面智能工作台基础版 | 怎样不依赖 Electron / .NET，把「Win32 桌面壳 + WebView2 + 内嵌前端 + 本地 HTTP + HTTPS-only 代理 + 单文件自解压安装器」做成一个真能跑的本地 AI 工作台 | 先跑起来，再顺着启动入口读桌面壳与本地服务，理解“一个单 exe 是怎么装下整个应用的” |
| **v1.1.0 学习版** | 平台工具内核 · 运行中心 · 自动审查与审计 | 为什么工具不能散落在各处直接执行：统一 **ToolDescriptor → ToolHost → 六段执行链路**，五档权限矩阵（`PermissionBroker`），任务生命周期（`JobCenter`），事件流（`EventBus` / SSE），JSONL 审计（`audit.rs`），以及前端「运行中心」 | 重点读“一个工具调用如何从模型/ToolHost/权限/审批/任务/事件/审计走完整条链路”，这是整个平台的地基 |
| **v1.2.0 学习版** | 插件平台 2.0 · MCP 双向桥 · 检查点回滚 · OpenAPI | 怎样把“能用”的插件系统升级为**有边界的扩展平台**：清单 v2 的 `capabilities` / `contributes`、UI 插槽、安装/升级/回滚/禁用隔离、MCP 客户端与服务端、文件修改前自动检查点与一键回滚、OpenAPI 3.1 发现文档 | 重点读“扩展点设计 + 生命周期 + 状态安全”，并对照 v1.2.1 思考：哪些能力应该下沉为底层，而不是继续当插件？ |
| **v1.5.0 当前版** | DSH 0.4 旧插件兼容桥 · 可选本地能力包 · 22 个原生工具 | 怎样在不破坏插件平台 2.0 的前提下，用一层 RPC 兼容桥接住上游旧插件的版本范围与豁免；怎样把文档转换、本地语音、求解器、中文文风体检、抓取与每日简报做成**默认离线、不自动下载模型、缺依赖明确 `NEED_SETUP`**的可选能力包，并全部纳入 ToolHost 权限链与审计 | 重点读 `dsh.rs`、`capabilities.rs`、`policy.rs` 的 `is_knowledge_tool` / 能力工具动作分层与 `test/v15.test.mjs`，理解“可选能力 = 清晰依赖探测 + 标准错误封套 + 可卸载” |
| **v1.4.0 学习版（并入 v1.5）** | 本地知识层：长期记忆冻结快照 · 会话检索 · Plan Canvas · cron · 技能体检归档 · 评测审计 | 怎样把“记忆、计划、定时、技能治理、评测”做成零依赖本地文件层：快照冻结与变更注记、零 LLM 检索、计划版本冲突与批注阻塞、缺配置零 Token 预检、技能归档可恢复且写 ledger、append-only 评测与激活失败自动回滚 | 重点读 `knowledge.rs`、`eval.rs`、`src/knowledge.js`，理解“状态文件格式即契约、读写兼容与失败回滚同样重要” |
| **v1.3.0 学习版** | 真 `SKILL.md` 技能通道 · 离线设计知识包 · 证据式写入门禁 | 怎样把“技能”从提示词片段做成有索引、预检、信任边界、按需读取、`/命令` 展开和上下文折叠的真正通道；怎样用离线归档内置 Apple HIG/modern-web/demolab/ECC 原文而保持上游许可；怎样用证据门禁迫使模型先读真实文件/证据再修改，同时用计数放行避免死锁 | 重点读 `skills.rs`、`packs.rs`、`design.rs`、`src/evidence-gate.js`，再对比 v1.2.1 的“技能只是提示词”模型，理解“可验证技能 + 确定性工具 + 上下文预算”的设计 |
| **v1.2.1 学习版** | Rust 核心框架 3.1 · 多语言运行时 · 四大底层能力 · 设置中心统一管理 | 怎样把浏览器操作、电脑操作、代码诊断修复、多语言运行时**收进 Rust 底层框架**，把插件转换器变成核心服务，并让一个本地 AI 平台面对 Python / Java / C# / C++ / Go / Ruby / PHP / Node.js / Rust 等**老牌语言项目也能分析、运行、排查问题** | 重点读 `framework.rs` 与 `polyglot.rs`，再对比 v1.2.0 的插件页/插件转换器实现，理解“平台内核能力 vs 可插拔插件”的边界 |

对应的 GitHub Release：

- 当前最新版：[v1.5.0](https://github.com/289000bithubewwe/boundless/releases/tag/v1.5.0)
- 学习版：[v1.2.1](https://github.com/289000bithubewwe/boundless/releases/tag/v1.2.1) · [v1.2.0](https://github.com/289000bithubewwe/boundless/releases/tag/v1.2.0) · [v1.1.0](https://github.com/289000bithubewwe/boundless/releases/tag/v1.1.0) · [v1.0.0](https://github.com/289000bithubewwe/boundless/releases/tag/v1.0.0)
- 学习版源码分支：[learning-edition](https://github.com/289000bithubewwe/boundless/tree/learning-edition)

---

## 2. 三种推荐阅读方式

### 路线 A：第一次接触这个项目（从跑到读，约 1～2 天）

1. 按第 3 节跑通当前版构建与测试，确认 106 项测试全部通过。
2. 启动 `boundlss.exe`，亲手体验五件事：插件页技能中枢卡片里的离线知识包与 `/apple-design`、尝试无证据直接写文件被门禁拦下、在首页/对话输入框左下角 `+` 选择「计划」或「目标」观察运行时绑定与内嵌计划卡片（再解绑 chip）、设置里的「MCP 服务」「归档对话」、运行中心的一次工具调用、以及调用一次可选能力状态（缺依赖返回 `NEED_SETUP` 而不是悄悄下载）。
3. 读本文第 4 节源码地图，只追一条线：**前端发起工具调用 → Rust `/api/tools/execute` → ToolHost → PermissionBroker → JobCenter → audit**。
4. 再按第 5 节的版本阶梯，从 v1.0.0 开始看“最早的壳”是怎么搭的，最后回到 v1.5.0 看“知识层沉淀 + 可选能力包 + 兼容桥”。

### 路线 B：按主题深挖（适合有经验的开发者）

| 想学什么 | 先读哪个版本 | 核心文件 | 配套文档 |
| --- | --- | --- | --- |
| Win32 桌面壳 / WebView2 / 嵌入资源 | v1.0.0 | `build-src/rust/src/desktop.rs`、`webview.rs`、`win.rs`、`sfx.rs` | `docs/ARCHITECTURE.md` |
| 本地 HTTP 服务、静态资源、HTTPS 代理 | v1.0.0 | `server.rs`、`proxy.rs` | `docs/ARCHITECTURE.md` |
| 工具内核、权限、审批、审计 | v1.1.0 | `tools.rs`、`policy.rs`、`jobs.rs`、`events.rs`、`audit.rs` | `README.md`、`docs/ARCHITECTURE.md` |
| 前端状态管理与纯白 UI | 任意版本 | `build-src/src/state.js`、`ui.js`、`events.js`、`run-center.js`、`styles.css` | `README.md` |
| 插件平台 2.0 / 清单 v2 / UI 插槽 | v1.2.0 | `plugins.rs`、`build-src/src/plugins.js`、`docs/PLUGIN_GUIDE.md` | `docs/PLUGIN_GUIDE.md` |
| MCP 客户端 / 服务端 | v1.2.0（v1.2.1 迁入设置） | `mcp.rs`、`build-src/src/mcp.js`、`ui.js` | `README.md` MCP 章节 |
| 检查点与回滚 | v1.2.0 | `checkpoints.rs` | `README.md`、`docs/ARCHITECTURE.md` |
| OpenAPI 与健康巡检 | v1.2.0 | `openapi.rs`、`server.rs` 的 `/api/health` | `README.md` 本地接口表 |
| 底层框架化 / 能力元数据 / 方法论提示词 | v1.2.1 | `framework.rs`、`server.rs` 的 `/api/framework` | `README.md` 核心框架章节 |
| 多语言运行时与跨语言排障 | v1.2.1 | `polyglot.rs`、`tools.rs` 的 `polyglot` 描述符 | `README.md`、`docs/ARCHITECTURE.md` |
| 真 `SKILL.md` 技能通道 / 预检 / 安全安装 | v1.3.0 | `skills.rs`、`converter.rs`、`build-src/src/agent.js` | `README.md` v1.3.0 更新要点、`docs/ARCHITECTURE.md` 8.9 |
| 离线知识包与全文检索 | v1.3.0 | `packs.rs`、`build-src/build-packs.mjs`、`resources/packs/` | `docs/THIRD_PARTY_NOTICES.md` |
| 证据式写入门禁 / 确定性 UI 检查 | v1.3.0 | `build-src/src/evidence-gate.js`、`design.rs`、`policy.rs` | `docs/ARCHITECTURE.md` 8.9、`test/v13.test.mjs` |
| 长期记忆快照 / 会话检索 / 技能体检归档 | v1.4.0 | `knowledge.rs`、`src/knowledge.js` | `docs/ARCHITECTURE.md` 8.10、`test/v15.test.mjs` |
| Plan Canvas / cron 预检 / 评测审计 | v1.4.0 | `knowledge.rs`、`eval.rs`、`src/knowledge.js` | `docs/ARCHITECTURE.md` 8.10 |
| DSH 0.4 兼容 RPC / 版本豁免 | v1.5.0 | `dsh.rs`、`plugins.rs` | `README.md` 本地接口表、`test/v15.test.mjs` |
| 可选本地能力包（MinerU / whisper.cpp / solver / 文风 / 简报） | v1.5.0 | `capabilities.rs`、`tools.rs`、`policy.rs` | `docs/ARCHITECTURE.md` 8.10、`test/v15.test.mjs` |
| 插件转换器（格式识别 / CJS→ESM / 垫片 / 清单生成） | v1.2.0 → v1.2.1 | `converter.rs`、`plugins.rs` 预检 | `docs/PLUGIN_GUIDE.md` |
| 构建、测试与发布 | 最新版 | `build-src/build-desktop.ps1`、`build-self-extract.ps1`、`test/*.mjs`、`.github/ci-release.ps1` | `docs/BUILD_AND_TEST.md` |

### 路线 C：想自己做同类产品（按开发顺序复刻）

直接跳到第 8 节「从 0 复刻的 12 步开发路线」，每一步都有目标、产出文件与验收方式。

---

## 3. 先跑起来：环境、构建、自检

### 3.1 环境

- Windows 10 / 11 x64，系统自带或已安装 Microsoft Edge WebView2 Runtime。
- 构建期：Rust（MSVC x64 工具链，`x86_64-pc-windows-msvc`）、Visual Studio 2022 C++ 生成工具、Windows 10/11 SDK、Node.js 20+。
- 运行期：**不需要** .NET、Electron 或独立 Node.js；`boundlss.exe` 是单个原生 Rust 可执行文件。

### 3.2 最短路径

```powershell
cd build-src
npm ci
npm run build:desktop   # 前端 bundle → 资源 → cargo release → 组装 boundlss-desktop
npm run build:sfx       # 生成单文件自解压安装包
npm test                # 10 个测试文件，当前基线 106 / 106 通过
```

### 3.3 不进桌面也能观察内核

```powershell
# 启动仅本地服务的实例（不打开 WebView2 窗口），并在 portfile 写入实际端口
.\boundlss-desktop\boundlss.exe --server-only "$env:TEMP\bl-port.txt" 47913

$port = (Get-Content "$env:TEMP\bl-port.txt").Trim()
Invoke-RestMethod "http://127.0.0.1:$port/api/health"
Invoke-RestMethod "http://127.0.0.1:$port/api/openapi.json"
Invoke-RestMethod "http://127.0.0.1:$port/api/framework" -Headers @{ 'X-Boundlss-Local' = '1' }
Invoke-RestMethod "http://127.0.0.1:$port/api/tools/catalog" -Headers @{ 'X-Boundlss-Local' = '1' }
```

观察三件事：

1. `/api/health` 的 `version` 与 `framework` 字段，是“当前版本 + 内核能力”的唯一运行时摘要。
2. `/api/framework` 返回 4 项能力（`browser-operator`、`computer-operator`、`coding-diagnose-fix`、`polyglot-runtime`）与核心服务 `plugin-converter`，以及内置方法论提示词。
3. `/api/tools/catalog` 列出全部原生工具描述符，`pipeline` 固定为 `validate → policy → approval → execute → envelope → audit`。

### 3.4 测试文件怎么读

测试不是“跑完就算”，每一个文件都对应一层设计契约：

| 测试文件 | 验证的核心契约 |
| --- | --- |
| `core.test.mjs` | 前端状态、归档、Markdown、SSE 解析、工具调用、GitHub、子智能体、上下文压缩、权限与备份兼容、工作区图片多模态上下文与纯文本回退、多会话独立生成状态 |
| `ui-local.test.mjs` | jsdom 加载真实桌面前端，走通设置（含 MCP 服务 / 归档对话）、对话、技能、工作区、备份、运行中心、图片上传/预览/持久化、后台生成中导航与并发第二会话、回到底部结构等 UI 流程 |
| `ui-workbench.test.mjs` | 豆包工作台宿主 `postMessage` RPC 冒烟 |
| `desktop.test.mjs` | Rust exe / SFX 二进制格式与体积、本地服务 HTTP 契约、真实 WebView2 冒烟、托盘/单实例/最小化、SFX 解压一致性 |
| `static.test.mjs` | 静态安全不变量：CSP、无外链/内联脚本、HTTPS-only 代理、体积上限、右键菜单过滤、无旧 C# 残留 |
| `plugins.test.mjs` | 插件平台 2.0 后端与前端集成：清单 v2 预检、升级/回滚 `.history`、3 个官方示例、能力/贡献点门控、UI 插槽、8 个 DSH 兼容垫片、沙箱 |
| `kernel.test.mjs` | v1.1 工具内核：55 格权限矩阵、六段链路、真实 Edge free 浏览器、原生电脑操作、诊断基线、多语言运行时、autoReview、审批、任务取消、SSE、审计 |
| `v12.test.mjs` | v1.2.0 起的新能力：`/api/health` 与 `/api/framework`、`/api/openapi.json`、检查点回滚、MCP 双向桥 |

---

## 4. 源码地图：从入口到内核

```text
build-src/
├─ src/                         双端共享前端源码（纯 ES Modules，无框架）
│  ├─ state.js                  应用状态、会话/工作区/归档、备份导入导出、APP_VERSION
│  ├─ events.js                 事件绑定与动作分发（设置、MCP、归档、运行中心）
│  ├─ ui.js                     主要页面渲染（侧栏、设置弹窗各标签页、归档只读页等）
│  ├─ plugins.js                插件运行时（清单 v2、能力/贡献点门控、UI 插槽、生命周期）
│  ├─ run-center.js             运行中心 UI（任务、日志、审批、取消、检查点回滚、审计导出）
│  ├─ mcp.js                    MCP 设置面板前端
│  ├─ permissions.js            五档权限能力和工具判定
│  ├─ modes.js                  工作模式（日常办公 / 代码开发 / 标准 / 聊天 / PTC / 极简 / 创造）
│  ├─ agent.js / api.js / auto-review.js / subagents.js / github.js / markdown.js …
│  └─ app.js / main-local.js / main-workbench.js / platform-*.js  入口与平台适配
├─ styles.css                   白色 UI 样式（主题变量 --accent* 与调色器联动）
├─ build.mjs                    esbuild 打包桌面版和工作台版前端
├─ rust/
│  ├─ Cargo.toml / Cargo.lock   版本号（当前 1.5.0），零第三方 crate
│  └─ src/
│     ├─ lib.rs                 模块导出与 APP_VERSION
│     ├─ bin/boundlss.rs        桌面主程序入口
│     ├─ bin/boundlss-self-extract.rs  自解压安装器入口
│     ├─ desktop.rs             Win32 主窗口、消息循环、WebMessage 桥、托盘、单实例、smoke
│     ├─ webview.rs             手写 WebView2 COM 宿主、右键菜单过滤、内存挂起
│     ├─ win.rs                 Win32 / GDI / COM / ShellLink / WinHTTP / Job Object FFI
│     ├─ sfx.rs                 原生 GDI 安装器 + BLSF 解压 + 快捷方式
│     ├─ server.rs              本地 HTTP 服务、/api/* 路由、静态资源、SSE、文件沙箱
│     ├─ proxy.rs               WinHTTP HTTPS-only 流式代理
│     ├─ tools.rs               ToolHost：ToolDescriptor、执行链路、标准结果封套
│     ├─ policy.rs              PermissionBroker：五档权限 × 工具类别/来源
│     ├─ jobs.rs                JobCenter：任务状态、日志、进度、产物、审批、取消
│     ├─ events.rs              EventBus：环形事件队列、序号、SSE 数据源
│     ├─ audit.rs               JSONL 审计：追加、计数、tail、导出
│     ├─ browser.rs             Rust 原生无头浏览器（系统 Edge/Chrome + 最小 CDP WS 驱动）
│     ├─ computer.rs            Rust 原生桌面电脑操作（Win32 窗口/控件树/截图/键鼠）
│     ├─ diagnose.rs            诊断与修复基线（git 状态 + 复现命令 + 稳定指纹 + 证据）
│     ├─ polyglot.rs            多语言运行时：工具链探测、项目分析、受控执行、跨语言排障
│     ├─ converter.rs           核心插件转换服务：格式识别、模块改写、垫片、清单生成
│     ├─ framework.rs           核心框架元数据：四项能力、coreServices、动作/提示词
│     ├─ plugins.rs             插件平台 2.0 后端：清单 v2、预检、示例模板、生命周期、沙箱
│     ├─ mcp.rs                 MCP 客户端（stdio）+ 本地 JSON-RPC 服务端
│     ├─ checkpoints.rs         工作区检查点与回滚
│     ├─ openapi.rs             OpenAPI 3.1 文档生成
│     └─ json.rs                手写 JSON 解析 / 序列化
├─ test/                        10 个测试文件（106 个测试点）
└─ plugin-runtime/              8 个 DSH / Node 兼容垫片
```

**阅读原则：先看契约，再看实现。** 每个模块最容易先读的是文件顶部的 `//!` 模块注释、公开常量、数据结构定义（如 `ToolDescriptor`）和路由表，而不是一上来逐行读函数体。

---

## 5. 五段演进与开发思路

### 5.1 v1.0.0：最小可用桌面壳——先让“单 exe 工作台”站起来

**要解决的问题**：不装 .NET、不装 Electron、不依赖常驻 Node，也要有一个白色 UI 的本地 AI 工作台，并且能把 API 请求安全地转发到模型服务。

**开发思路（倒推设计）**：

1. **壳选 Win32 + WebView2**：Rust 直接调用 Win32 API 建窗口，用 WebView2 承载前端；前端资源（`index.html` / `app.js` / `app.css` / 图标 / manifest）用 `rc.exe` 编译进可执行文件，桌面目录只留 `boundlss.exe` + `WebView2Loader.dll`。
2. **内核选本地 HTTP**：前端不直接碰文件系统或网络，只打 `http://127.0.0.1:<port>/api/*`；服务只监听回环地址，本地敏感接口要求 `X-Boundlss-Local: 1` 且校验同源 `Origin`。
3. **模型请求走 Rust HTTPS-only 代理**：`/api/proxy?target=https://...` 拒绝 `http://`，转发白名单请求头，请求体限 4 MB，响应流式写回（SSE 不聚合），不记录请求体与 Key；代理走系统 WinHTTP/WinINET 设置，因此开启系统代理/VPN 时也能用。
4. **前端不引框架**：纯 ES Modules + 一套 `state.js` 状态 + 字符串模板渲染，构建只用 esbuild 打成单文件 `app.js`，体积小、加载快、白屏时间短。
5. **交付选单文件自解压（SFX）**：`pack-sfx.mjs` 把 `boundlss-desktop/` 打成 BLSF 归档嵌入安装器；`sfx.rs` 用原生 GDI 画安装界面，解压时防目录穿越、同内容跳过、不同内容先写 `.sfx-tmp` 再原子替换。

**关键文件**：`desktop.rs`、`webview.rs`、`win.rs`、`server.rs`、`proxy.rs`、`sfx.rs`、`build-src/src/state.js`、`ui.js`、`events.js`。

**动手练习**：

- 画出“双击 `boundlss-self-extract.exe` → 解压 → 启动 `boundlss.exe` → WebView2 加载内嵌页面 → 页面请求 `/api/health`”的调用链。
- 在 `proxy.rs` 里找到 HTTPS-only 检查点，尝试写一个测试说明为什么 `http://` 必须被拒绝。
- 思考：为什么把 `WebView2Loader.dll` 留在 exe 旁边，而不是一起嵌进 exe？（提示：WebView2 Runtime 是系统组件，Loader 是 x64 原生桥接 DLL，按需加载。）

---

### 5.2 v1.1.0：平台工具内核——把“工具执行”变成一条受控流水线

**要解决的问题**：早期文件、命令、GitHub、浏览器等工具各自有调用路径，权限检查、错误格式、日志与取消行为不一致，无法审计，也无法支撑后续插件和外部工具。

**开发思路（先定不变量，再填功能）**：

1. **一切工具都有统一描述符 `ToolDescriptor`**：`id / source / inputSchema / outputSchema / sideEffect / timeout / cancellable / parallelSafe / requiredPermission / renderer`。模型工具表、前端展示、权限矩阵、审计都从同一份描述符读取，避免多份元数据漂移。
2. **固定六段执行链路**：`validate（参数校验）→ policy（权限判定）→ approval（审批/自动审查）→ execute（执行）→ envelope（标准结果封套）→ audit（JSONL 审计）`。任何工具，无论原生、插件、MCP 还是外部注册，都走同一条链。
3. **五档权限是产品语义，不是 UI 装饰**：`chat`（仅对话）/ `readOnly`（仅可查看）/ `workspaceWrite`（工作区内修改）/ `fullAccess`（完全权限）/ `autoReview`（自动审查）。`policy.rs` 按“工具类别 × 权限档位 × 参数（如路径是否越界、浏览器动作是读还是写）”裁决，而不是简单按工具名前缀。
4. **把长任务建模为 JobCenter**：每次工具执行生成任务，记录状态、日志、进度、产物、审批、取消令牌、指标；`events.rs` 用递增序号 + 环形队列驱动 SSE，支持 `Last-Event-ID` 续传；`audit.rs` 独立追加 JSONL，拒绝/失败/取消也留痕。
5. **前端运行中心是内核的镜子**：任务列表、详情、日志、审批、取消、回滚、审计导出都直接映射内核 API；前端不自己推断执行结果，只渲染标准封套。

**关键文件**：`tools.rs`、`policy.rs`、`jobs.rs`、`events.rs`、`audit.rs`、`server.rs` 的 `/api/tools/*`、`/api/jobs/*`、`/api/events`、`/api/audit/*`；前端 `run-center.js`、`permissions.js`、`auto-review.js`。

**动手练习**：

- 对照 `test/kernel.test.mjs` 的 55 格权限矩阵，自己列一张“5 档 × v1.1 的 11 个原生工具”的表并解释每格结论，再补上 v1.3 的 9 个只读知识/设计工具在不同权限档下的预期。
- 在 `tools.rs` 里追一次 `run_command` 的执行：从参数校验到 Job Object 托管、取消时杀进程树、结果封套字段。
- 思考：为什么 `autoReview` 的复核标记必须由后端强制校验 `reviewed:true`，而不能只信前端？（答案：前端可被篡改；权限边界必须在受信任侧。）

---

### 5.3 v1.2.0 学习版：插件平台 2.0、MCP、检查点与 OpenAPI

**要解决的问题**：插件“能加载”不等于“可控”；外部工具生态不能只有自家插件；模型改文件前必须能回滚；外部程序需要标准方式发现平台能力。

**开发思路（四条主线）**：

1. **插件平台 2.0：先声明，后授权，再贡献**
   - 清单 v2 强制 `manifestVersion: 2`、`capabilities`、`contributes`；未声明能力却调用 → `CAPABILITY_DENIED`；声明了扩展点却没在 `contributes` 里列出 → `CONTRIBUTE_DENIED`。
   - 四类 UI 插槽：右侧面板 Tab、设置页卡片、输入区动作、工具结果自定义渲染；只读视图禁止 `onAction`（`SLOT_READONLY`），单个插槽抛错只降级为错误卡，不拖垮主界面。
   - 生命周期：安装/升级前预检；升级先备份 `.history/<id>/`，新版本激活失败自动回滚；禁用时清理工具、提示词、钩子、命令、四类槽位与插件定时器。
   - 兼容：旧清单/DSH 插件进入兼容模式，保留 8 个垫片与 `node:fs` 沙箱，但 `node:fs` 读写受 `fs.read / fs.write` 门控。

2. **MCP 双向桥：把“外部工具”接进同一条 ToolHost 链**
   - 客户端：`mcp.rs` 启动 stdio 子进程，完成 `initialize → notifications/initialized → tools/list` 握手，把发现的工具以 `mcp.<服务>.<工具>` 注册进 ToolHost，自动带 `inputSchema`；权限、审批、JobCenter、审计全部复用。
   - 服务端：`POST /api/mcp/rpc` 提供本地 JSON-RPC 2.0（`initialize / ping / tools/list / tools/call`），默认 `readOnly`，可通过 `_meta.mode` / 顶层 `mode` 提权，但依然走 ToolHost 管线。
   - 交互决策：v1.2.0 最初把 MCP 面板放在插件页；v1.2.1 根据真实使用反馈迁入「设置 → MCP 服务」，因为 MCP 是**连接配置**，不是插件。

3. **检查点与一键回滚：修改前先留后路**
   - `fs_write / fs_edit / fs_delete` 执行前按任务创建快照，记录原文件 / 目录树 / `existed:false`；上限 600 文件 / 32 MB，超出标记 `complete:false` 并拒绝不安全回滚。
   - 回滚前逐项校验路径与备份完整性；新建文件删除、覆盖/编辑/删除恢复原内容；写入 `checkpoint.restored` 事件与审计。
   - 开发思路：**“可回滚”必须是强一致承诺**，宁可标记不完整并拒绝回滚，也不能只恢复一半让用户误以为安全。

4. **OpenAPI 3.1 与健康巡检：让能力可发现、可验证**
   - `/api/openapi.json` 输出全部主要路径、`LocalMarker` 安全方案与 `x-boundlss` 扩展；`/api/health` 返回结构化摘要，未知 `/api/*` 统一 JSON 404。
   - 文档与实现同源：路由表与能力元数据从代码生成，避免 README、OpenAPI、实际接口三份漂移。

**关键文件**：`plugins.rs`、`mcp.rs`、`checkpoints.rs`、`openapi.rs`、`build-src/src/plugins.js`、`mcp.js`、`build-src/test/plugins.test.mjs`、`v12.test.mjs`。

**动手练习**：

- 写一个清单 v2 插件：先不声明 `tools` 能力但注册工具，观察 `CAPABILITY_DENIED`；补上声明与 `contributes.tools` 后再试。
- 在 `checkpoints.rs` 里找出“超过 600 文件 / 32 MB 就拒绝回滚”的判断，并解释为什么不能边回滚边忽略失败项。
- 思考：MCP 工具直接调用和通过 ToolHost 调用，权限、取消、审计行为会差在哪里？为什么不能图省事直连？

---

### 5.4 v1.2.1 学习版：Rust 核心框架 3.1——把关键能力收进底层，并拥抱老牌语言

**要解决的问题**：

1. 无头浏览器、电脑操作、代码诊断、多语言运行时如果继续以“插件卡片”或零散提示词存在，会被用户误当成可随手关闭的附加品，能力元数据、权限判定、提示词方法论也分散在多处。
2. 插件转换器本质是插件安装/扫描流程的内部核心服务，不应该占据插件页的一张“插件卡”。
3. boundlss 自身用 Rust 写成，但用户和 AI 面对的项目大量是 Python、Java、C#、C/C++、Go、Ruby、PHP、Node.js 等老牌语言——平台必须能**探测运行时、分析项目、给出构建/运行/测试命令、执行并针对报错排障**，否则“AI 工作台”只能服务 Rust/JS 项目。

**开发思路（框架化，而不是再堆一层 UI）**：

1. **`framework.rs` 作为单一事实来源**
   - 定义 `FRAMEWORK_ENGINE = "boundlss-core-rust"`、`FRAMEWORK_VERSION = "3.1"`，内置四项能力：`browser-operator`（`browser.rs`）、`computer-operator`（`computer.rs`）、`coding-diagnose-fix`（`diagnose.rs` + 文件/检查点工具）、`polyglot-runtime`（`polyglot.rs`）。
   - 每项能力输出：`id / name / tool / setting / engine:"rust" / native:true / module / actions / readOnlyActions / summary / prompt`。这里的 `prompt` 就是模型使用该能力的**内置方法论**，不再散落在外部技能文件。
   - `coreServices` 声明 `plugin-converter`（`converter.rs`）：`alwaysOn:true`，模块、支持格式、端点（`/api/framework/convert/analyze|run`）、调用方（安装/扫描/预检）与摘要；插件页不再显示转换器卡片。
   - 同步到 `/api/framework`、`/api/health` 的 `framework` 字段、`/api/tools/catalog` 与 OpenAPI `x-boundlss`；`plugins.list` 的统计只保留三张可启停原生能力卡（browser / computer / diagnose），`polyglot` 始终启用、不占插件计数。

2. **多语言运行时 `polyglot.rs`：四个动作解决“老牌语言能不能跑”**
   - `detect`：探测本机 26 项工具链与版本（Node/npm/pnpm/yarn/bun、Python/pip/uv、Java/Maven/Gradle、Kotlin、.NET、C/C++ 编译器与构建工具、Go、Ruby、PHP、Rust 等），输出可用/缺失与安装建议。
   - `analyze`：根据项目文件（`package.json`、`pyproject.toml` / `requirements.txt`、`pom.xml` / `build.gradle`、`.csproj` / `.sln`、`CMakeLists.txt`、`go.mod`、`Gemfile`、`composer.json`、`Cargo.toml` 等）识别主语言、框架、入口文件，并生成 `install / build / run / test / lint` 推荐命令。
   - `run`：受控执行。可传显式 `command`，也可传 `task` 自动选择推荐命令；执行经 ToolHost 六段链路、JobCenter 日志与审计，受五档权限约束（`readOnly` 只能 detect/analyze/静态排障，执行类动作需 `fullAccess` 或 `autoReview`）。
   - `troubleshoot`：对失败输出或报错文本做跨语言分类（依赖缺失、版本不兼容、编译错误、测试失败、权限、网络、运行时异常等），给出证据与修复建议；可配合 `diagnose` 的 baseline/verify 保留失败指纹并复验修复。
   - 设计要点：**不凭模型记忆猜命令**，而是让平台扫描真实项目文件与真实工具链后给出命令；`readOnly / workspaceWrite / fullAccess` 分层仍然生效。

3. **为什么把“浏览器/电脑/诊断/多语言/转换器”下沉，而不是继续当插件**
   - 这些是 AI 工作台完成真实工作的**基础设施**（看网页、看桌面、复现/验证、跑其他语言、装插件前转换），需要和权限、审计、运行中心、模型提示词同生命周期，不能因为插件被禁用就从平台消失。
   - 插件系统仍然保留其价值：第三方业务工具、提示词、UI 扩展、命令与渲染器仍以插件方式接入；但“平台自带的底层能力”有独立的能力面板、元数据接口与内置方法论。
   - 产品边界：v1.2.1 仍然保留三张可启停原生能力卡（浏览器 / 电脑 / 诊断），多语言运行时作为始终启用的底层工具；MCP 与归档对话从“功能塞在插件页/侧栏”迁到「设置」下的独立标签页，符合“连接配置、数据管理归设置，业务扩展归插件”的信息架构。

4. **设置中心的信息架构调整**
   - 「设置 → MCP 服务」：添加 stdio MCP 服务、查看连接状态/工具 chip、重连、行内二次确认移除；打开标签时拉取 `/api/mcp/list`，配置独立保存、即时生效。
   - 「设置 → 归档对话」：侧栏每条会话悬停可归档；归档后从工作区列表收起但不删除消息；设置内独立标签页带数量角标，支持标题/工作区/消息搜索、只读查看完整历史、「恢复对话」、二次确认删除；侧栏底部不再保留归档入口。
   - 学习点：好的信息架构不是“哪里能塞就塞哪里”，而是按用户心智归类：**执行能力 → 插件页 / 运行中心；连接与数据管理 → 设置；主流程 → 侧栏与会话**。

**关键文件**：`framework.rs`、`polyglot.rs`、`converter.rs`、`server.rs`（`/api/framework`）、`plugins.rs`（`list` 统计与 `converter` 服务调用）、`build-src/src/ui.js`（设置标签页）、`state.js`（归档状态）、`build-src/test/v12.test.mjs` / `kernel.test.mjs`。

**动手练习**：

- 在本机找一个 Python 或 Java 项目目录，启动 `boundlss --server-only`，用 `polyglot` 依次执行 `detect → analyze → run(task=test) → troubleshoot`，记录每一步的返回字段。
- 打开 `framework.rs`，对照 `/api/framework` 的 JSON 输出，说明每项能力为什么同时需要 `actions` 与 `readOnlyActions`。
- 对比 v1.2.0 的插件页截图/代码与 v1.2.1 的插件页：数一数少了哪些卡片、多了哪些元数据，并解释这一变化对权限与提示词一致性的意义。
- 思考：如果明天要新增一项底层能力（例如“数据库操作”），按 `framework.rs` 的结构需要改哪几处？要避免哪些重复定义？

### 5.5 v1.3.0：可验证的技能与设计质量——从“告诉模型”到“让模型拿出证据”

**要解决的问题**：

1. 旧技能的 prompt 塞在状态里，没有真实的 `SKILL.md` 文件通道、安装预检、信任边界和按需读取；大段参考资料反复进入上下文，浪费 Token。
2. 设计类回答容易凭模型记忆讲规范，缺少可引用的 HIG / 现代 Web 规范原文和可重复执行的对比度、token、无障碍检查。
3. 模型可能没有读取文件就凭空 `fs_write / fs_edit`，把“先看后改”停留在提示词里，无法约束。

**开发思路**：

1. **真技能通道（`skills.rs` + `packs.rs`）**：从内置归档或本地技能目录读取 `SKILL.md`；`preflight` 检查大小/文件数/frontmatter/必填章节/缺失引用/重名并区分 error/warning；缺失引用阻断安装；安装只复制文件到暂存目录再原子替换，明确 `trusted:false`、`executesScripts:false`，绝不执行技能脚本。`skill_list` 只给索引，`skill_read` 按需读原文（默认 40k、最大 120k），`skill_search` 全文检索。
2. **离线知识包**：`build-packs.mjs` 把固定 commit 的 Apple HIG 原文（124 篇）、modern-web-guidance（217 篇）、demolab（4 技能）与 ECC（8 技能）原文与许可打包为 `packs.pack`，Rust `include_bytes!` 嵌入 exe；来源与许可见 `docs/THIRD_PARTY_NOTICES.md`。
3. **确定性 UI 工具（`design.rs`）与错误封套**：`ui_contrast_check` 算 WCAG 对比度；`ui_color_tokens_lint` 扫描整个 CSS 的 token 声明与 raw color；`ui_a11y_lint` 做静态无障碍检查；`skill_doctor` 体检知识包与配置。ToolHost 失败统一带 `code/error/hint/retryable/nextAction`。
4. **证据式写入门禁（`evidence-gate.js`）**：在 `agent.js` 执行写类工具前调用 `runEvidenceGate`；只认当前用户回合内真实成功的 `fs_read`（同路径）、`fs_list`（父目录）、`fs_search`（覆盖范围）、设计 lint（同路径）与 `diagnose/polyglot.analyze`（cwd 覆盖）证据；未命中返回 `EVIDENCE_REQUIRED` 证据卡；支持显式豁免，同一目标连续拦 3 次后带 `gateWarning` 放行，避免卡死。
5. **上下文预算（`agent.js`）**：`expandSkillSlashCommand` 支持 `/command` 展开；`foldOlder` 在同一活跃历史后续已有 ≥2 条助手消息时，把较早的大段知识检索/读取结果折叠为短占位，需要时可重新读取。前端启动时合并内置/已安装技能目录，全部技能管理（来源分组、离线标识、启停、新建编辑删除）集中在插件页「技能中枢」的弹窗中（点击卡片图标或标题打开），卡片本身只显示摘要，不再有独立技能页。

**关键文件**：`packs.rs`、`skills.rs`、`design.rs`、`evidence-gate.js`、`agent.js`、`local-fs.js`、`ui.js`、`build-src/build-packs.mjs`、`build-src/test/v13.test.mjs`。

**动手练习**：

- 用 `/api/skills/preflight` 检查一个包含缺失引用或脚本的 `SKILL.md` 包，解释为什么“预检通过”不等于“可信并自动执行”。
- 不调用 `fs_read` 直接让模型写一个文件，观察证据卡；再用 `fs_list` 覆盖目录后重试，说明门禁的证据匹配规则。
- 打开 `design.rs` 的 `color_tokens_lint`，构造一行两个 `--token` 定义的 CSS，验证它不会漏检。

### 5.6 v1.4.0 / v1.5.0 当前版：本地知识层与可选能力包——从“一次性对话”到“可沉淀、可预检、可回滚”

**要解决的问题**：

1. 对话里的长期偏好、技能与计划散落在提示词或内存里，没有冻结快照、变更注记和零模型成本的本地检索；计划画布没有版本冲突与批注阻塞。
2. 定时任务缺配置时仍会调用模型甚至盲目执行命令；技能越装越多却没有体检、归档与恢复账本；评测结果没有防篡改记录与激活失败回滚。
3. 上游旧 DSH 插件版本范围不兼容时缺少兼容桥；文档转换、本地语音、求解器、中文文风与每日简报若强行绑定云服务或自动下载模型，会破坏本地与离线原则。

**开发思路**：

1. **零依赖知识层（`knowledge.rs` + `eval.rs`）**：`<数据根>/knowledge/` 下用 JSON 与 JSONL 保存记忆（`memory/rules/user` 三层，`WORKSPACE_WRITE` 默认 `unreviewed`，USER 级需 `explicitUserRequest`）、冻结快照 `memory/snapshots/<session>.json` 与 `changedText` 变更注记、会话同步/检索、计划画布、cron、`skill-ledger.jsonl` 与 `eval/`；写入用临时文件 + 重命名，服务端读取同时兼容 `{version,entries}` 与裸数组。
2. **防篡改评测**：记录/决策/证据只追加不提供修改删除接口；按 SHA-256 内容寻址保存对象；配对比较按 variant×case×seed 取最新并要求样本阈值；`activate` 失败或 `forceRollback` 时自动恢复前一 `activeConfigId`。
3. **DSH 0.4 兼容桥（`dsh.rs`）**：`/api/plugins/dsh/rpc`（及 `/api/plugins/dsh/list` 别名）提供 `listBundles / listVersionExemptions / setVersionExemption / listVersions / updateBundle`，统一 `{ ok, value }` 或 `{ ok:false, error:{ code, message } }` 封套，保留 `/api/plugins/*` 的本机头 + POST 守卫。
4. **可选本地能力包（`capabilities.rs`）**：默认离线、可卸载、不自动下载模型；`/api/capabilities/status` 暴露 `document / speech / solver / writing_voice / daily_brief` 状态与中文安装提示；`http_fetch` 只允许公开 http/https 且通过本机 curl 参数数组受控拉取，无 shell/自定义头/密钥；`daily_brief` 同批与跨日去重、按分数排序并按配额截断；`transcribe_audio` 仅本机 whisper.cpp，读取结果后再清理临时目录，缺二进制或 `ggml-*.bin` 返回 `NEED_SETUP`；`document_convert` 仅 MinerU 4.x，禁用遥测与自动下载。
5. **统一权限与审计**：新工具全部注册进 `tools.rs` 的 22 个原生描述符；`policy.rs` 把 `http_fetch` 归为只读知识工具，`transcribe_audio` / `daily_brief` 的 `status` 只读、写入动作要求 `workspaceWrite / fullAccess / autoReview`；前端不再把知识层做成设置页大面板，而是由输入框左下角 `+` 菜单的「计划 / 目标」在运行时发送（`runtimeModeInstruction` + `autoBindPlanFromTurn` 绑定会话，`agent.js` 注入目标与已绑定计划 ID），记忆每回合自动冻结；能力卡等管理渲染保留为内部辅助函数，不在主导航暴露；不把“未安装”包装成错误。

**关键文件**：`knowledge.rs`、`eval.rs`、`dsh.rs`、`capabilities.rs`、`server.rs`、`tools.rs`、`policy.rs`、`src/knowledge.js`、`src/local-fs.js`、`src/permissions.js`、`test/v15.test.mjs`。

**动手练习**：

- 写入一条 `memory` 记忆并创建冻结快照，再修改同一记忆后重新读取快照，解释为什么 `text` 不变而 `changedText` 出现新增/更新/归档行；`refresh:true` 做了什么？
- 创建一个缺模型或技能的 cron 任务，观察 `blocked_config` 与 `claim` 的 `llmCalls:0`；再补全配置并 `run-now`，说明为什么“缺配置只提醒一次”比反复失败更省 Token。
- 调用 `activate` 时故意让其失败，检查 `state.json` 的 `activeConfigId` 是否保持原值，并对照 `decisions.jsonl` 解释回滚证据链。
- 用 `capabilities/status` 查看本机五个模块的就绪状态，说明为什么 `NEED_SETUP` 属于正常能力探测而不是崩溃。

---

## 6. 横向专题：贯穿所有版本的工程方法

### 6.1 权限不是 UI，而是执行链的一等公民

- 前端 `permissions.js` 只做第一层体验提示与交互确认；真正裁决在 `policy.rs`。
- 后端 `meta: require_local` 校验 `X-Boundlss-Local: 1` + 同源 Origin，非本机页面无法调用文件、插件、命令、工具接口。
- 新接入一种工具（原生、插件、MCP、外部注册）时，先回答三个问题：它属于哪类副作用？只读/写入如何区分？越界路径或命令如何拦截？然后再写 handler。

### 6.2 先写契约测试，再改实现

- 测试里大量断言直接来自产品契约，例如 `pipeline` 必须等于六段数组、`framework.capabilities` 的顺序与模块名、健康检查的版本号、`desktop.test.mjs` 验证 SFX 解压出的 exe 与桌面目录字节一致。
- 改版本号或重构 API 时，先跑全套测试，失败项就是“契约清单”，不要为了变绿去放宽断言。
- 低优先级构建：`CARGO_BUILD_JOBS=2`、进程优先级 `BelowNormal`，避免占满本机 CPU。

### 6.3 本地可复现的构建与自解压

- `build-desktop.ps1` 自动探测 Rust / MSVC / Windows SDK，执行前端 bundle → `rc.exe app.rc` → `cargo build --release --offline` → 复制 exe、DLL、README。
- `build-self-extract.ps1` 先打包 BLSF scratch，再编译 SFX，最后复制到仓库根和桌面。
- 改完前端、Rust 或 README 后，必须重建桌面版与 SFX 并重算 `SHA256SUMS.txt`，否则 `desktop.test.mjs` 的字节一致断言会失败。

### 6.4 文档即产品的一部分

- `README.md` 是主入口，`docs/ARCHITECTURE.md` 讲架构与线程/数据流，`docs/BUILD_AND_TEST.md` 讲构建/测试/发布，`docs/PLUGIN_GUIDE.md` 讲插件开发，本文档讲学习与开发路线。
- 学习版 Release 说明统一附「学习版说明」与推荐阅读顺序，并链接到本文档；版本号只存在于构建元数据、文档与 Release，界面不显示版本号。

---

## 7. 学习效果自检清单

读完对应版本后，尝试不看文档回答：

- [ ] v1.0.0：`boundlss.exe` 启动后，端口如何选择？如果 47913 被占用会发生什么？为什么？
- [ ] v1.0.0：为什么本地 `/api` 需要 `X-Boundlss-Local` + 同源校验？没有它会被谁利用？
- [ ] v1.1.0：一个工具调用从进入 `/api/tools/execute` 到写入审计，完整经过哪六段？哪一段失败会返回什么错误码？
- [ ] v1.1.0：`autoReview` 与 `fullAccess` 的差异是什么？为什么前者仍然可能误放行？
- [ ] v1.2.0：清单 v2 中 `capabilities` 与 `contributes` 分别防什么问题？`SLOT_READONLY` 在什么情况下出现？
- [ ] v1.2.0：检查点上限 600 文件 / 32 MB 的设计动机是什么？`complete:false` 时为什么拒绝回滚？
- [ ] v1.2.0：MCP 客户端工具如何进入 ToolHost？MCP 服务端 `tools/call` 默认是什么权限档？
- [ ] v1.2.1：四项底层能力分别对应哪个 `.rs` 文件？`coreServices` 里有什么？为什么 `polyglot` 不占插件统计？
- [ ] v1.2.1：`polyglot` 的 `analyze` 依靠哪些项目文件识别语言与命令？为什么不能只靠模型记忆？
- [ ] v1.2.1：MCP 服务与归档对话为什么放在「设置」而不是插件页/侧栏底部？
- [ ] v1.3.0：技能预检的哪些检查是阻断错误？为什么 `install_skill` 明确 `executesScripts:false`？
- [ ] v1.3.0：证据式写入门禁认哪些真实工具记录？为什么 `fs_list` 可覆盖新文件、失败读取却不算证据？
- [ ] v1.3.0：`foldOlder` 为什么只折叠较早的大段参考资料而不是最近一次读取？`skill_doctor` 的 `NEED_SETUP` 为什么不让整体体检失败？
- [ ] v1.4.0：长期记忆冻结快照为什么在会话中继续修改时保持正文不变、只把变化写入 `changedText`？`USER` 级记忆为什么必须显式确认？
- [ ] v1.4.0：`cron claim` 为什么能保证 `llmCalls:0`？Plan Canvas 的 `expectedVersion` 与 `verdict` 清空规则分别防什么问题？
- [ ] v1.5.0：DSH 兼容 RPC 为什么保留 POST + 本机头而不做 GET 直读？`http_fetch` 为什么不允许自定义请求头与内嵌凭据 URL？`transcribe_audio` 为什么必须先读临时结果再清理目录？
- [ ] v1.5.0：可选本地能力包为什么要求“默认离线、不自动下载模型、缺依赖返回 `NEED_SETUP`”？`daily_brief` 的同批去重与跨日去重分别解决什么？

---

## 8. 从 0 复刻的 12 步开发路线

如果你要自己做一个类似的本地 AI 工作台，可以按以下顺序推进；每一步都以“可运行 + 可验证”为完成标准：

1. **搭最小桌面壳**：Rust + Win32 创建窗口，WebView2 加载一个内嵌 `index.html`；能用 `--smoke-test` 自检退出。
2. **加本地 HTTP 服务**：只监听 `127.0.0.1`，提供 `/api/health`、静态资源与本地请求守卫；前端能拉到数据。
3. **加 HTTPS-only 代理**：支持流式响应与系统代理，拒绝 `http://`，限制请求体大小；用真实模型接口或测试端点验证。
4. **做白色 UI 与 BYOK 设置**：模型服务商配置、会话状态、本地持久化、备份导入导出；先保证无 Key 也能启动。
5. **抽象工具描述符与 ToolHost**：定义 `ToolDescriptor` 与六段执行链路，先把文件读写、列目录、搜索、命令跑通。
6. **加权限与审批**：五档权限模型 + 自动审查 + JSONL 审计；写权限矩阵测试，覆盖拒绝、越界、审批挂起与取消。
7. **加 JobCenter / EventBus / SSE / 运行中心**：任务可查询、可取消、可刷新恢复；前端运行中心展示日志、产物、审批与审计导出。
8. **加原生浏览器与桌面操作**：先做只读动作（open/read/screenshot；list_windows/state/screenshot），再做写入动作；进程挂 Job Object，空闲回收。
9. **加诊断基线与多语言运行时**：`diagnose` 做 baseline/verify 指纹；`polyglot` 做 detect/analyze/run/troubleshoot，接入权限与 JobCenter。
10. **加插件平台 2.0**：清单 v2、能力/贡献点门控、UI 插槽、安装/升级/回滚/禁用清理、兼容垫片与沙箱；内置示例与模板。
11. **加 MCP、检查点与 OpenAPI**：MCP 客户端/服务端并入 ToolHost；文件写操作前快照与回滚；自动生成 OpenAPI 与健康检查。
12. **框架化、打包与发布**：把平台基础设施收进 `framework.rs` 与核心服务；统一设置中心；构建桌面版与 SFX、跑全套测试、写清学习路线并用 CI 发布。

---

## 9. 常见误区

- **“旧版只是功能少，没什么可学”**：错。v1.0.0 的桌面壳与 SFX、v1.1.0 的工具内核、v1.2.0 的插件生命周期与检查点，都是 v1.5.0 仍在使用的骨架；跳过旧版直接读最新版，容易只看到结果、看不懂为什么这样分层。
- **“Rust 小众，所以平台只能服务 Rust”**：错。boundlss 自己的底层是 Rust，但 `polyglot.rs` 正是为 Python / Java / C# / C/C++ / Go / Ruby / PHP / Node.js 等老牌语言项目提供探测、分析、运行与排障的桥；AI 不需要“重写项目”，平台负责把真实工具链和命令组织起来。
- **“插件越多越好，底层能力也做成插件更灵活”**：错。基础设施能力如果做成可禁用插件，权限、提示词、审计和生命周期会被拆散；平台自带能力进底层框架，第三方业务扩展才走插件。
- **“只要前端禁用按钮就安全了”**：错。权限判定必须在 Rust 侧；前端只负责体验与确认，任何本地接口都要有本地头与同源校验。
- **“测试失败就改断言”**：错。测试是契约，失败先判断是实现回归还是契约确实要升级；版本升级时同步更新版本断言是合理变更，但不能放宽安全与一致性断言。

---

## 10. 结语：把版本当成教材，而不是历史包袱

boundlss 的每个学习版都保留了当时完整可运行的源码、可下载产物与说明：

- **v1.0.0** 教你“怎么把一个本地 AI 工作台装进一个原生 exe”；
- **v1.1.0** 教你“怎么让所有工具在同一套权限、任务与审计体系里运行”；
- **v1.2.0** 教你“怎么设计可扩展、可回滚、可被外部发现的插件平台”；
- **v1.2.1** 教你“怎么把关键能力收进底层框架，并让平台真正服务多语言项目”；
- **v1.3.0** 教你“怎么把技能做成有信任边界和预检的真实文件通道，并用证据门禁与确定性工具让模型的设计和修改可验证”；
- **v1.4.0** 教你“怎么用零依赖本地文件层沉淀长期记忆、计划画布、定时预检、技能治理与可回滚的评测审计”；
- **v1.5.0** 教你“怎么用兼容 RPC 接住上游旧插件，并把文档转换、本地语音、求解器、文风与每日简报做成默认离线、缺依赖透明、统一走权限链的可选能力包”。

读完、跑完、改完，再回到最新版对照差异，你会得到的不是一份 API 记忆，而是一套能迁移到其他本地 AI / 桌面工具 / 自动化平台上的工程方法。