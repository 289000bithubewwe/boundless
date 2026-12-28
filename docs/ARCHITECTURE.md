# boundlss 架构说明

本文档说明 Rust x64 桌面版的进程模型、线程与生命周期、启动优化、本地接口安全边界、五档权限、托盘后台运行、v1.1 平台工具内核、v1.2 插件平台 2.0、v1.2.1 核心框架化与多语言运行时，以及 BLSF 打包格式。上层使用说明见根目录 [README](../README.md)，按版本学习请见 [LEARNING_PATH.md](LEARNING_PATH.md)。

![架构总览](https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/architecture.svg)

## 1. 设计目标

1. **完全本地**：无 Electron、无 .NET、无 Node 运行时；前端静态资源经 `include_bytes!` 编译进 `boundlss.exe`，运行时不读取磁盘网页文件。
2. **轻量原生**：Rust 代码不依赖任何第三方 crate；Win32、GDI、COM、ShellLink、WinHTTP 通过手写 FFI 调用，所有依赖均为 Windows 系统自带 DLL。
3. **可离线复现构建**：`cargo build --release --offline`；前端由 esbuild 在构建期打包；`webview2` 目录只保留运行所需的 x64 `WebView2Loader.dll` 与许可文件。
4. **本地安全优先**：本地服务只绑定回环地址；文件/命令/插件接口需要本地头与同源校验；文件访问受五档权限、路径归并、前缀与 reparse point 校验保护；代理仅允许 `https://`。
5. **独立设计**：白色 UI、可调色器联动的主色变量、侧栏停靠条、两行输入区、插件插槽平台、运行中心均为 boundlss 自己的产品表达，不照抄参考项目的页面与代码。
6. **工具安全运行（v1.1）**：所有工具统一注册进 ToolHost，按固定链路「参数校验 → 权限判定 → 自动审查/审批 → 执行 → 标准结果封套 → 写入审计」执行；权限由 Rust 侧 PermissionBroker 最终裁决，`autoReview` 必须由自动审查器复核并携带 `reviewed:true`，`fullAccess` 无需审核，任务由 JobCenter 跟踪，审计不可绕过。

## 2. 源码地图

| 文件 | 职责 | 关键点 |
| --- | --- | --- |
| `rust/src/lib.rs` | 模块导出与版本号 | `APP_VERSION = "1.2.1"` |
| `rust/src/win.rs` | 手写 Win32 / GDI / COM / ShellLink / WinHTTP / DWM / Shell_NotifyIconW / Job Object FFI | 结构体对齐、`unsafe` 调用集中处、`CreateJobObjectW` / `AssignProcessToJobObject` / `TerminateJobObject`、工具函数 |
| `rust/src/json.rs` | 手写 JSON 值、解析器与序列化 | 供本地服务、工具内核与插件接口使用 |
| `rust/src/tools.rs` | v1.1 ToolHost | 统一 `ToolDescriptor`、11 个原生描述符（含 `browser` / `computer` / `diagnose` / `polyglot`）、外部工具注册、`track` 生命周期、固定执行流水线、标准结果封套、`legacy_execute` 兼容层、产物打开校验、`catalog.framework` 能力快照 |
| `rust/src/policy.rs` | v1.1 PermissionBroker | 五档权限 × 原生/外部工具判定、错误码归一化、`capabilities()` 能力摘要、内置四项核心能力动作分层（浏览器只读/写类；电脑操作只读动作/交互动作；诊断静态基线/带命令；多语言 detect/analyze/静态 troubleshoot 与 run/带命令 troubleshoot） |
| `rust/src/browser.rs` | 内置 Rust 原生无头浏览器插件 | 自动发现系统 Edge / Chrome、headless 启动与一次性临时 profile、手写最小 RFC6455 WebSocket + CDP、页面快照与稳定元素 ref、点击/输入/按键/选择/滚动/等待/导航/脚本/PNG 截图、新标签页附着、后台保活与空闲回收、Job Object 退出清理 |
| `rust/src/computer.rs` | Rust 原生桌面电脑操作 | Win32 `EnumWindows` / `QueryFullProcessImageNameW` 枚举窗口、`EnumChildWindows` 控件树与 ref、归一化坐标 0–1000、`PrintWindow(PW_RENDERFULLCONTENT)` / `BitBlt` + 手写 PNG 编码器截图、`SendInput` 键鼠/Unicode/组合键、`WM_SETTEXT`、`close` 仅解绑不清窗口 |
| `rust/src/diagnose.rs` | Rust 原生诊断与修复基线 | 采集 git HEAD/分支/脏状态/diff、复用 PowerShell 执行器运行复现命令、FNV-1a 64 位指纹、分类 `baseline-only / reproduced / timeout / environment-error / passed`、`verify` + `baseline_fingerprint` 比对、JSON 证据写入 `%LOCALAPPDATA%\boundlss\diagnose\` |
| `rust/src/polyglot.rs` | Rust 原生多语言运行时与排障 | 一次性索引 PATH + 并行探测 26 项工具链版本；BFS 扫描项目（深度 6、最多 3200 文件）识别 10 种语言/框架/入口/依赖清单；生成 install/build/run/test/lint 推荐命令；复用 PowerShell 执行器受控运行；14+ 条跨语言报错规则输出分类、证据与修复建议 |
| `rust/src/converter.rs` | Rust 核心插件转换服务 | 原 `plugins/plugin_convert.rs` 迁入核心：识别 CommonJS/ESM/DSH/清单 v2/无清单脚本，改写模块与依赖、补齐垫片、生成清单并复用预检植入；只通过 `/api/framework/convert/*` 暴露，`/api/plugins/convert/*` 已移除 |
| `rust/src/framework.rs` | Rust 核心框架元数据 | `boundlss-core-rust` 3.1 四项能力（`browser-operator` / `computer-operator` / `coding-diagnose-fix` / `polyglot-runtime`）与 `coreServices`（`plugin-converter`）的工具、设置槽、动作/只读动作、模块、摘要与内置方法论提示词；`snapshot()` / `health_summary()` |
| `rust/src/jobs.rs` | v1.1 JobCenter | 六态任务、进度（0–100）、日志、产物、审批挂起/决策、取消标记、超时、`audit_entry`、`metrics`、终态清理 |
| `rust/src/events.rs` | v1.1 EventBus | 最近 600 条事件环形队列、单调 `seq`、按序回放、`job.*` / `tools.updated` 事件 |
| `rust/src/audit.rs` | v1.1 JSONL 审计 | `%LOCALAPPDATA%\boundlss\audit\tool-audit.jsonl`（`BOUNDLSS_DATA_DIR` 覆盖）、追加、计数、tail、导出 |
| `rust/src/plugins.rs` | 插件平台 2.0 后端：列表、清单 v2 解析（`capabilities` / `contributes`）、预检、安装、升级、回滚（`.history` 备份）、示例与模板、移除、DSH 扫描、兼容预检、沙箱文件 API | 插件数据目录、8 个垫片；3 个官方示例 + 4 文件插件模板；`PLUGIN_RUNTIME_VERSION = "1.2.1"` |
| `rust/src/server.rs` | 进程内 HTTP/1.1 本地服务 | 静态资源、`/api/health`、`/api/proxy` 入口、`/api/fs/*`、`/api/exec`、`/api/plugins/*`、`/plugin-runtime/*`、`/api/tools/*`、`/api/jobs/*`、`/api/events` SSE、`/api/audit/*` |
| `rust/src/proxy.rs` | HTTPS-only WinHTTP 流式代理 | 读取系统代理（VPN 可用）、白名单请求头、4 MB 上限、30 s 超时、流式响应 |
| `rust/src/webview.rs` | WebView2 宿主（手写 COM） | 动态加载 `WebView2Loader.dll`、环境/控制器创建、设置项、右键菜单裁剪、WebMessage、TrySuspend、内存档位 |
| `rust/src/desktop.rs` | 主窗口、消息循环、WebMessage 桥、托盘、单实例、自检 | 无边框窗口、`WM_NCCALCSIZE`/`WM_NCHITTEST`、DWM 白框、文件夹选择、托盘菜单、`--smoke-test` / `--server-only` |
| `rust/src/sfx.rs` | 原生 GDI 自解压安装器 | BLSF 解压、目录校验、原子替换、快捷方式、启动、三阶段界面 |
| `rust/src/bin/boundlss.rs` | 桌面主程序入口 | Windows GUI 子系统，无控制台 |
| `rust/src/bin/boundlss-self-extract.rs` | 安装器入口 | Windows GUI 子系统，无控制台 |

前端源码（`build-src/src/`）与 Rust 壳严格解耦：前端只依赖相对路径 API（`/api/...`、`/plugins/...`、`/plugin-runtime/...`）与 `window.chrome.webview` 消息桥；因此同一份前端可以构建为桌面内嵌版与 `harness-lite-workbench` 版。

## 3. 启动流程与优化

### 3.1 正常启动顺序

1. 解析命令行（`--smoke-test` / `--server-only` / `--port`）。
2. 单实例互斥量 `Local\boundlss.desktop.v1`：
   - 已在运行：查找已有主窗口；若其隐藏在托盘，则发送 `WM_SHOW_FROM_TRAY` 唤醒并置前；当前进程 15 ms 内退出 0。
   - 未运行：继续初始化。
3. 启动本地 HTTP 服务线程：绑定 `127.0.0.1:47913`，占用时尝试 `47914–47920`，记录实际端口。
4. 注册窗口类，隐藏创建主窗口（不设置 `WS_VISIBLE`），避免 `CreateWindowExW` 因首次显示阻塞。
5. 在 `WM_CREATE` 后立即发起 WebView2 环境创建（后台调度）。
6. 继续 DWM 白色标题栏/无边框设置、首帧显示与布局；WebView2 环境初始化与首帧并行。
7. 环境就绪后创建控制器，设置参数（用户数据目录、背景色、状态栏关、DevTools 关、默认右键菜单开、缩放控件关、内置错误页关、浏览器快捷键关、非客户区支持开），加载 `http://127.0.0.1:<port>/`。
8. 注册托盘图标（`Shell_NotifyIconW`，提示 `boundlss · 后台运行中`，有运行中任务时提示 `boundlss · 后台运行中 · N 个任务运行中`）；页面发送 `window-ready` 后按需设置窗口标题等。
9. 工具内核（ToolHost / JobCenter / EventBus / Audit）随首次调用懒初始化，不创建常驻线程、不增加启动阶段 I/O；等待审批批准后才会为 `run_command` 等任务启动执行线程。

### 3.2 实测性能（本机 Windows 11 x64）

| 阶段 | C# WinForms 旧版 | Rust x64 新版 |
| --- | --- | --- |
| 进入 WebView2 初始化 | 首窗显示与 DWM 之后，约 565 ms 延迟 | `WM_CREATE` 后约 2 ms |
| 控制器就绪 | 约 1.65 s | 约 1.29 s |
| `--smoke-test` 页面就绪脚本 | 约 6015 ms | 约 3.2–3.8 s（最快 3235 ms，约快 42%） |
| 端到端 wall time（包括收尾） | 约 8001 ms | 约 6.2–7.2 s |

编译选项（`Cargo.toml`）：

```toml
[profile.release]
opt-level = 2
lto = true
codegen-units = 1
panic = "abort"
strip = true
```

桌面 exe 不依赖 `std` 动态库与 VC++ 运行库 DLL（MSVC 静态 CRT），`WebView2Loader.dll` 是唯一外部运行文件；安装器 exe 为单文件（内嵌 BLSF 载荷）。

### 3.3 自检参数

- `boundlss.exe --smoke-test <report.json>`：正常启动窗口与 WebView2，页面就绪后写 JSON 报告（包含版本、耗时、页面标题、状态等）并退出。测试脚本用该参数验证真实窗口链路。
- `boundlss.exe --server-only <portfile> [port]`：只启动本地 HTTP 服务线程，把实际端口写入文件并保持运行；用于集成测试与插件后端测试，不创建窗口。
- `boundlss.exe --port <port>`：指定本地服务端口（仍仅绑定 `127.0.0.1`）。

## 4. 线程与生命周期

| 线程 | 职责 |
| --- | --- |
| UI 主线程 | Win32 消息循环、窗口绘制与缩放、DWM、托盘图标与 `TrackPopupMenu`、WebView2 COM 对象创建/销毁与事件分发、WebMessage 桥 |
| 本地服务线程 | `TcpListener` 接收连接，解析 HTTP 请求，处理静态资源、代理、文件/命令、插件 API、工具内核 API 与 SSE；代理通过 WinHTTP 同步调用并流式写回响应 |
| 工具执行线程 | 仅在审批通过后异步执行原生工具（`boundlss-tool`），通过 `Arc<AtomicBool>` 取消标记 + 10 ms 轮询感知取消；`run_command` 的 PowerShell 进程被分配到带 `KILL_ON_JOB_CLOSE` 的 Job Object，取消/超时调用 `TerminateJobObject` 终止整棵进程树，失败时回退 `child.kill()` + `taskkill` |
| WebView2 内部线程 | 由系统 WebView2 Runtime 管理（网络、渲染、GPU 等进程） |

关键同步：

- 控件与窗口句柄只在 UI 线程访问；后台回调（WebView2 完成回调）通过 `PostMessageW` 投递到主窗口处理，避免跨线程操作 HWND。
- `AppState` 保存 `main_hwnd`、`port`、`quitting`、`hidden_to_tray`、WebView2 接口指针（controller/core/env 及可选 `ICoreWebView2_19` 内存档位接口）、挂起完成回调与托盘数据。
- **退出顺序**：设置 `quitting` → 移除托盘图标 → 停止托盘隐藏逻辑 → 调用 `ICoreWebView2Controller::Close` → 按引用计数释放 controller / core / env（回调中 AddRef 的对象配对 Release）→ `DestroyWindow` → `PostQuitMessage`。实测退出后无残留 `msedgewebview2.exe`。
- **隐藏到托盘**：关闭按钮 / `Alt+F4` / `WM_CLOSE` 在非退出状态调用 `hide_to_tray`：记录 `hidden_to_tray=true`，调用 `ShowWindow(SW_HIDE)`，并隐藏 WebView2 控制器（不挂起、不关闭）。本地服务线程与页面 JS 定时器/流式请求继续运行。
- **最小化**：`WM_SIZE` 为 `SIZE_MINIMIZED` 时隐藏 controller、设置 `ICoreWebView2_19::MemoryUsageTargetLevel=LOW` 并调用 `TrySuspend`（复用同一个完成回调）；还原时 `Resume`、恢复正常内存档位、显示 controller。隐藏到托盘与最小化是两条独立路径，避免后台任务被挂起。
- **Explorer 重启**：`TaskbarCreated` 消息到达时重新 `Shell_NotifyIconW(NIM_ADD)` 挂载托盘图标。
- **托盘菜单**：`WM_RBUTTONUP` / `WM_CONTEXTMENU` 设置前台窗口并弹出 `TrackPopupMenu`（“打开 boundlss” / “退出 boundlss”）；菜单项通过 `WM_COMMAND` 分发，“退出”才设置 `quitting` 并关闭窗口。
- **托盘任务联动（v1.1）**：`AppState::sync_tray_jobs` 定时读取 `jobs::metrics()`：托盘提示显示运行中任务数（`active = queued + running + waiting_approval`），通过 `NIM_MODIFY` 更新；检测到新的 `lastFinished` 任务时通过 `NIF_INFO` 弹出托盘气泡通知（成功/失败/取消 + 工具名），并用 `lastNotifiedJobId` 去重。`WM_CLOSE` 或最小化隐藏到托盘时，任务与本地服务继续运行。

调试日志：`BOUNDLSS_RUST_DEBUG=1` 时会写入 `%TEMP%\boundlss-rust-debug.log`，包含 `tray add ok=True/False`、`hidden to tray`、`shown from tray`、`taskbar recreated, re-add tray icon` 等。

## 5. 本地 HTTP 服务与安全边界

### 5.1 绑定与响应

- 仅绑定 `127.0.0.1`，默认端口 `47913`，占用时依次尝试 `47914–47920`。
- 支持 `GET / POST / OPTIONS`（按路由校验，非法方法 405 并附 `Allow`）。
- 响应安全头：`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`；API 响应 `Cache-Control: no-store`。
- 请求体上限 4 MB（按 `Content-Length` 用 `i64` 解析，超限返回 413），未知路径 404，畸形请求 400。
- 所有 JSON 响应带 `application/json; charset=utf-8`。

### 5.2 路由表

| 路由 | 方法 | 守卫 | 说明 |
| --- | --- | --- | --- |
| `/` `/index.html` `/app.js` `/app.css` | GET | 无 | 内嵌静态资源（编译期 `include_bytes!`） |
| `/favicon.ico` | GET | 无 | 204 |
| `/api/health` | GET | 无 | 健康检查与版本 |
| `/api/proxy?target=` | GET/POST/OPTIONS | 仅 `https://`、同源/本地头 OR 前端请求 | WinHTTP 转发；详见 5.3 |
| `/api/fs/*` | POST | `X-Boundlss-Local: 1` + 同源 `Origin`（若有） | 旧权限文件接口，经 `legacy_execute` 进入 ToolHost；详见第 6、7 节 |
| `/api/exec` | POST | 同上 | 旧 PowerShell 执行接口，经 `legacy_execute` 进入 ToolHost |
| `/api/framework` | GET | 本地头 + 同源 | Rust 核心框架：`engine / version / native / capabilityCount / capabilities`（四项能力的工具、设置槽、模块、动作、只读动作、摘要与内置提示词）与 `coreServices`（`plugin-converter` 模块、版本、支持格式、端点、调用方） |
| `/api/framework/convert/analyze` | POST | 本地头 + 同源 | 核心转换服务：分析插件目录并返回转换计划（来源格式、改写文件、垫片、目标清单、阻断项） |
| `/api/framework/convert/run` | POST | 本地头 + 同源 | 核心转换服务：转换并预检/植入插件（`source / install / replace`）；插件安装、扫描与预检预览内部同样调用该核心 |
| `/api/tools/catalog` | GET/POST | 本地头 + 同源 | 工具目录、六段流水线、11 个原生描述符（含 `browser` / `computer` / `diagnose` / `polyglot`）、`framework` 快照、外部工具、权限能力与来源 |
| `/api/tools/execute` | POST | 本地头 + 同源 | ToolHost 固定链路执行原生工具；审批挂起返回 202 |
| `/api/tools/register` | POST | 本地头 + 同源 | 注册外部工具描述符（拒绝 `native` 重名） |
| `/api/tools/track` | POST | 本地头 + 同源 | 外部工具 `begin / log / progress / artifact / finish / cancel` |
| `/api/tools/artifact/open` | POST | 本地头 + 同源 | 在资源管理器定位任务产物（只接受任务产物列表内路径） |
| `/api/jobs/list`、`/api/jobs/get?id=`、`/api/jobs/metrics` | GET | 本地头 + 同源 | 任务列表/详情/指标 |
| `/api/jobs/approve`、`/api/jobs/cancel`、`/api/jobs/clear` | POST | 本地头 + 同源 | 审批、取消、清理已结束任务 |
| `/api/events` | GET | 同源 `Origin`（如有；EventSource 无法带自定义头） | SSE 实时事件流；支持 `Last-Event-ID`，20 秒轮换、5 秒心跳 |
| `/api/events/poll`、`/api/audit/tail` | GET | 本地头 + 同源 | 事件轮询兜底、审计 tail |
| `/api/audit/export` | GET | 本地头 + 同源 | 导出 `boundlss-tool-audit.jsonl`（`application/x-ndjson`） |
| `/api/plugins/list` | POST | 同上 | 已安装插件列表（含 `manifestVersion`、`capabilities`、`effectiveCapabilities`、`contributes`、预检摘要、历史备份数）、沙箱路径、运行时版本 |
| `/api/plugins/preflight` | POST | 同上 | 清单 v2 预检：返回插件信息 + 嵌套 `preflight`（`ok / installable / summary / missing / problems / errorCount / warningCount`），不修改插件目录 |
| `/api/plugins/install` | POST | 同上 | 从文件夹植入/覆盖（`id`, `source`, `replace`）；预检不通过直接拒绝并返回「缺什么 / 为什么不能装」 |
| `/api/plugins/upgrade` | POST | 同上 | 按新目录清单 id 升级已安装插件：先备份到 `.history/<id>/<backupId>` 再替换，返回 `backupId` / `previousVersion` |
| `/api/plugins/rollback` | POST | 同上 | 回滚到历史备份（`id` + 可选 `backupId`，默认最近）；回滚前先备份当前版本并删除被恢复记录，可反复切换 |
| `/api/plugins/examples` | POST | 同上 | 列出 3 个官方示例元信息（id、标题、说明、已安装状态） |
| `/api/plugins/install-example` | POST | 同上 | 一键植入指定官方示例（`id`；兼容旧版无参调用默认文本工具） |
| `/api/plugins/install-template` | POST | 同上 | 从模板创建四文件插件骨架（`id` / `title` 可选，`id` 缺省 `boundlss-starter-plugin`） |
| `/api/plugins/remove` | POST | 同上 | 移除插件 |
| `/api/plugins/scan-dsh` | POST | 同上 | 重新扫描本机 DSH 插件目录并返回预检/兼容信息 |
| `/api/plugins/sandbox/fs` | POST | 同上 | 插件沙箱文件操作（`stat / readFile / writeFile / appendFile / mkdir / readdir / unlink / rm / rename / mkdtemp / realpath`） |
| `/plugins/<id>/<rel>` | GET | 路径穿越检查 | 插件静态资源；`Cache-Control: no-store` |
| `/plugin-runtime/<shim>.js` | GET | 白名单文件名 | 8 个兼容垫片 |

同源判定：请求带 `Origin` 时只接受 `http://127.0.0.1:<port>`、`http://localhost:<port>`、`https://127.0.0.1:<port>`、`https://localhost:<port>`；无 `Origin` 的本机工具请求仍需 `X-Boundlss-Local: 1`。跨站网页无法附带自定义头（会触发 CORS 预检），因此无法读取或调用本地操作接口。

### 5.3 HTTPS 代理

- 仅接受 `https://` 开头的目标 URL；`http://`、`file://`、其它 scheme 返回 400。
- 使用 WinHTTP：`WinHttpOpen` → `WinHttpSetTimeouts`（解析/连接/发送/接收各 30 秒）→ `WinHttpConnect` → `WinHttpOpenRequest` → 写入白名单请求头 → `WinHttpSendRequest` → `WinHttpReceiveResponse`。
- 转发请求头白名单：`Authorization`、`Content-Type`、`Accept`、`HTTP-Referer`、`X-Title`；响应头转发 `Content-Type`、`Cache-Control`、`Retry-After`、`X-Request-Id` 等与流式输出有关的头；跳转不自动跟随，返回 3xx 给前端。
- 代理配置：`WinHttpOpen` 使用系统默认代理设置（`WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY` 回退 `DEFAULT_PROXY`），并可读取 WinINET 代理（含 VPN 软件的本地代理）用于兼容；**不关闭 TLS 证书校验**。
- 响应体流式写回：读一块写一块，SSE 不聚合；上游连接失败返回 502，超时返回 504。
- 测试期验证：通过本机系统 VPN 代理访问 GitHub API 成功；`http://` 目标被拒绝。

## 6. 五档权限模型

| 档位 | 读取/搜索 | 写入/编辑/删除 | 上传文件内容给模型 | PowerShell 执行 | 外部工具（GitHub / 插件 / 子智能体 / 内置） |
| --- | --- | --- | --- | --- | --- |
| `chat` 仅对话 | 否 | 否 | 否 | 否 | 全部拒绝 |
| `readOnly` 仅可查看 | 是（工作区） | 否 | 是（仅工作区） | 否 | 允许 |
| `workspaceWrite` 工作区内修改 | 是（工作区） | 仅工作区 | 是（仅工作区） | 否 | 允许 |
| `fullAccess` 完全权限 | 任意（系统保护路径除外） | 任意（系统保护路径除外） | 是 | 是 | 允许 |
| `autoReview` 自动审查 | 任意（系统保护路径除外） | 任意，但每次工具调用前由当前模型审查；执行请求必须带 `reviewed:true` | 是 | 是 | 审查放行后允许（同样需 `reviewed:true`） |

后端强制点：

1. **PermissionBroker（`policy.rs`）是最终裁决者**：所有原生工具经 `check_native(mode, tool, args, workspaceRoot)`，所有外部工具经 `check_external(mode, source, tool)`；`chat` 拒绝一切；未知权限返回 `UNKNOWN_MODE`；原生工具分为 read（`fs_list` / `fs_read` / `fs_search`）、write（`fs_write` / `fs_edit` / `fs_delete`）、command（`run_command`）与 browser（`browser`）四类；`browser` 在 `readOnly` 仅允许只读动作 `open / read / screenshot / wait / scroll / back / forward / reload / close`，写类动作 `click / type / press / select / eval` 需要 `workspaceWrite` / `fullAccess` / `autoReview`。拒绝时返回稳定错误码：`PERMISSION_DENIED`、`WORKSPACE_SCOPE_DENIED`、`WORKSPACE_REQUIRED`、`REPARSE_POINT_DENIED`、`INVALID_ARGS`、`UNKNOWN_MODE` 等。
2. **路径归一化**：解析 `.`/`..`，转绝对路径；工作区模式下校验必须位于选中工作区根下（大小写无关前缀比较，并拒绝仅字符串前缀相似但非子路径的情况）；逐级检查 reparse point（符号链接/目录联接）防止逃逸。
3. **受保护路径**：删除/写入拒绝 Windows、Program Files、Users 根等系统敏感目录。
4. `edit` 要求 `oldText` 唯一匹配（或 `replaceAll: true`）；`delete` 目录要求 `recursive: true`；`write` 创建父目录需在工作区内。
5. `search` 在文本文件中匹配关键词，返回相对路径、行号与摘录，限制结果条数与单文件大小。
6. `run_command` 仅 `fullAccess` / `autoReview` 可用：`CreateNoWindow` 启动 PowerShell（`-NoLogo -NoProfile -NonInteractive -EncodedCommand`），stdout/stderr 两线程排空防止管道阻塞，超时（默认 60 秒，可请求 `timeout_ms` 1000–60000）或取消时通过 Job Object 终止进程树；返回 UTF-8 输出与退出码。
7. **审批门控**：即使权限判定通过，`approvalMode:"required"` 或 `requireApproval:true` 的任务也会停在 `waiting_approval`，不会执行；只有 `POST /api/jobs/approve` 批准后才启动执行线程，拒绝则以 `APPROVAL_DENIED` 取消并写审计。
8. **自动审查联动**：`autoReview` 权限下，ToolHost 只接受携带 `reviewed:true` 的执行或 `track begin` 请求（前端在自动审查器放行后才传入）；缺失时返回 `AUTO_REVIEW_REQUIRED` 失败任务且不执行。审查拒绝/失败由前端调用 `POST /api/tools/track` 的 `phase:"review"` 记录为失败任务（`AUTO_REVIEW_DENIED` / `AUTO_REVIEW_FAILED`），审批状态 `denied` / `review_failed`，审计 `allowed:false`。`fullAccess` 不经过审查，审批状态 `auto`，运行中心标注「完全权限：无需审核」。

## 7. 平台工具内核（v1.1）

### 7.1 模块关系

```text
前端（local-fs.js / agent.js / run-center.js）
   │  /api/tools/execute（原生）   /api/tools/track（外部）
   ▼
ToolHost (tools.rs)
   ├─ 1. 参数校验        validate_native_args / 外部工具入参检查
   ├─ 2. 权限判定        PolicyBroker (policy.rs)
   ├─ 3. 自动审查/审批   autoReview 需 reviewed=true（否则 AUTO_REVIEW_REQUIRED）；approvalMode=required → waiting_approval → /api/jobs/approve
   ├─ 4. 执行            server::execute_native_direct / 前端外部执行 + track log/progress/artifact
   ├─ 5. 标准结果封套    ok / jobId / tool / source / state / code / error / durationMs / approval / artifacts / logs / result
   └─ 6. 写入审计        audit.rs → %LOCALAPPDATA%\boundlss\audit\tool-audit.jsonl
JobCenter (jobs.rs) ◄── EventBus (events.rs) ──► /api/events SSE / /api/events/poll
   └─ metrics() ──► desktop.rs 托盘提示（运行中任务数）与完成气泡
```

### 7.2 ToolDescriptor 与工具注册

- 字段：`id`、`source`、`inputSchema`、`outputSchema`、`sideEffect`、`timeout`、`cancellable`、`parallelSafe`、`requiredPermission`、`renderer`，并附带 `title`、`description`、`class`。
- 来源：`native`、`github`、`plugin`、`subagent`、`builtin`。
- `GET /api/tools/catalog` 返回版本、`pipeline` 六段数组、`counts`、`tools`（原生 + 外部）、`permissions`（五档 `fsRead / fsWrite / fsWriteScope / command / external`）与 `sources`。
- 原生工具：`fs_list`、`fs_read`、`fs_search`、`fs_write`、`fs_edit`、`fs_delete`、`run_command`、`browser`。其中 `fs_search` 标记为可取消且并行安全；`run_command` 与 `browser` 可取消、不可并行；其余写工具不可并行。`browser` 的 `requiredPermission` 为 `browser`、`sideEffect` 为 `network`、`timeout` 为 45 秒、`renderer` 为 `browser`、`class` 为 `browser`。
- 外部工具：`/api/tools/register` 注册描述符；`track` `phase:"begin"` 时也会 upsert 描述符并创建任务。拒绝 `source:"native"`、未知来源、非法工具名（只允许字母数字 `_ - .` 且不能 `__` 开头）。同名 native 工具不能被外部覆盖。
- 外部工具 `track` 阶段：`begin` 创建任务并做 `check_external`（`autoReview` 需 `reviewed:true`）；`log` 追加日志；`progress` 设置 0–100 百分比并推送 `job.progress`；`artifact` 记录产物；`finish` 以 `succeeded / failed / cancelled` 终态结束（覆盖 `summary` 与 `resultSummary`，重复 finish 保持幂等）；`cancel` 转发取消请求；`review` 记录自动审查拒绝/失败（`decision:"denied"` 或 `"failed"`，支持 `native` 与外部来源），生成终态失败任务并写审计。

### 7.3 JobCenter 状态机

```text
create ──► queued ──► running ──► succeeded
                │          ├─────► failed
                │          └─────► cancelled
                └──► waiting_approval ──(批准)──► running ──► succeeded / failed / cancelled
                                       └─(拒绝)──► cancelled (APPROVAL_DENIED)
```

- 任务快照包含：`id`、`tool`、`source`、`title`、`state`、`mode`、`sessionId`、`summary`、`resultSummary`、`progress`（`running` 时为 0–100，其余 -1）、`logs`（带时间与级别）、`artifacts`、`result`、`error`、`code`、`approval`（mode/state/note）、`pending`（等待审批时的工具与参数）、`cancelRequested`、`createdAt / startedAt / endedAt`、`durationMs`。
- 终态判定：`succeeded | failed | cancelled`；`jobs/clear` 只清理终态任务。
- `metrics` 提供 `active`（`queued + running + waiting_approval`）、各状态计数、`lastFinished` 与 `lastFinishedNotifiedAt` 等，供托盘与运行中心统计使用。
- 取消：`request_cancel` 设置 `AtomicBool` 并立即返回（约 16 ms）；若任务仍在 `waiting_approval` 直接以取消结束；执行线程每 10 ms 检查取消标记；`run_command` 的 `stop_child_tree` 优先调用 `TerminateJobObject` 结束整棵进程树，失败时回退 `child.kill()` + `taskkill`；`fs_search` 在执行过程中轮询取消。

### 7.4 EventBus 与 SSE

- 环形队列最多保留最近 600 条事件；每条事件有单调递增 `seq`、`type`、`jobId`、`at`/`atMs` 与载荷。
- 事件：`job.created`、`job.updated`、`job.progress`、`job.cancel_requested`、`job.finished`、`tools.updated`。
- `/api/events` SSE：响应头 `text/event-stream; charset=utf-8`、`Cache-Control: no-cache, no-transform`、`X-Accel-Buffering: no`；每条事件写 `id: <seq>` 与 `data: <json>`；每 5 秒发 `: ping` 心跳；连接 20 秒后轮换（前端 EventSource 自动重连）。
- 重连续传：优先使用请求头 `Last-Event-ID`，其次 URL `since`；若无任何游标则从当前最新序号开始（只推送新事件）。修复了重连时 `since=0` 覆盖 `Last-Event-ID` 导致重放 600 条事件的缺陷。
- `GET /api/events/poll?since=&limit=` 作为非 SSE 客户端的轮询兜底，默认返回 `since` 之后最新 200 条（最多 600 条）与 `latestSeq`。

### 7.5 审计日志

- 路径：`%LOCALAPPDATA%\boundlss\audit\tool-audit.jsonl`；若设置 `BOUNDLSS_DATA_DIR` 则使用 `<该目录>\audit\tool-audit.jsonl`（`--server-only` 模式默认隔离到 `<portFile目录>\boundlss-data`，测试不污染用户真实审计）。
- 写入：任务进入终态时由 `jobs::finish` 统一构造 `audit_entry` 并追加一行 JSON；失败、权限拒绝、参数错误、审批拒绝、自动审查通过/拒绝/失败/未复核、取消、外部工具、旧接口兼容调用（`sessionId:"legacy"`）都会记录。`allowed` 表示本次是否通过权限/工具级允许（`INVALID_ARGS / PERMISSION_DENIED / UNKNOWN_MODE / UNKNOWN_TOOL / WORKSPACE_SCOPE_DENIED / WORKSPACE_REQUIRED / REPARSE_POINT_DENIED / TASK_NOT_FOUND / AUTO_REVIEW_DENIED / AUTO_REVIEW_FAILED / AUTO_REVIEW_REQUIRED` 记为 `false`）。
- 记录字段：`at`、`atMs`、`jobId`、`tool`、`source`、`title`、`mode`、`sessionId`、`argsSummary`、`summary`、`approval`、`allowed`、`ok`、`state`、`code`、`error`、`resultSummary`、`durationMs`、`startedAt`、`endedAt`、`reviewed`。
- `GET /api/audit/tail?limit=` 返回最近记录、总条数与文件路径；`GET /api/audit/export` 返回完整 JSONL（`application/x-ndjson; charset=utf-8`，`Content-Disposition: attachment; filename="boundlss-tool-audit.jsonl"`）。
- 打开产物：`POST /api/tools/artifact/open` 只接受该任务 `artifacts` 中记录过的路径，否则返回 `ARTIFACT_NOT_FOUND`；文件已被删除时返回 `ARTIFACT_MISSING`；路径存在时通过 `explorer.exe /select,<path>` 定位。

### 7.6 内置无头浏览器插件（`browser.rs`）

- **设计目标**：为 AI 提供轻量、快速、小体量的原生无头浏览能力，不引入 Node / Playwright / 内置 Chromium，也不新增第三方 Rust crate；全部逻辑随 `boundlss.exe` 一起编译。
- **浏览器发现**：优先读取环境变量 `BOUNDLSS_BROWSER_EXE`；否则按 `ProgramFiles(x86)` → `ProgramFiles` → `LOCALAPPDATA` 顺序查找 `Microsoft\Edge\Application\msedge.exe` 与 `Google\Chrome\Application\chrome.exe`；未找到返回 `BROWSER_UNAVAILABLE`。
- **启动与隔离**：仅首次调用 `browser` 时懒启动，不拖慢程序启动；参数包含 `--headless=new`（失败回退 `--headless`）、`--remote-debugging-port=0`、`--user-data-dir=%LOCALAPPDATA%\boundlss\browser\run-<pid>-<seq>`、`--no-first-run`、`--disable-extensions`、`--disable-background-networking`、`--disable-sync`、`--mute-audio`、`--hide-scrollbars`、`--window-size=1280,900`、`about:blank`；`CreateProcess` 带 `CREATE_NO_WINDOW`，进程加入 `KILL_ON_JOB_CLOSE` Job Object。
- **CDP 驱动**：从临时 profile 的 `DevToolsActivePort` 第一行读取调试端口，通过 HTTP `/json/list` 找 page target 的 `webSocketDebuggerUrl`，再用 Rust 手写的最小 RFC6455 WebSocket 客户端收发 CDP JSON（读取超时 20 秒）；启用 `Page`、`Runtime`、`DOM`，设置 `Page.setDownloadBehavior=deny` 禁止下载；导航后等待 `document.readyState == complete`（最长 10 秒）。
- **页面快照**：通过 `Runtime.evaluate` 在页面注入 `window.__blssBrowse`（Map，保持元素 ref 稳定），返回 `title / url / text / interactive[] / truncated / textLength / tabCount`；正文默认最多 4000 字符（`max_chars` / `maxChars` 200–20000），最多 60 个可交互元素（`e1`、`e2`…，带 tag / type / name / value / ref）；`screenshot` 的 PNG 保存到 `%LOCALAPPDATA%\boundlss\browser\shots\shot-<unix_ms>.png`。
- **动作集**：`open`（导航并返回快照）、`read`（重新快照）、`click`、`type`、`press`、`select`、`scroll`（`down / up / top / bottom` + `amount`）、`wait`（`selector` 或 `ms`，最长 10 秒，可取消）、`back`、`forward`、`reload`、`eval`（页面 JS，返回紧凑结果，最长 20000 字符）、`screenshot`（可选 `full_page`，尺寸 clamp 320–2000 × 200–6000）、`close`（释放浏览器进程与临时 profile）。
- **新标签页与对话框**：`click` 触发 `target="_blank"` 时通过 `/json/list` 发现新 page target 并用 `/json/close` 关闭旧页，自动附着到新标签页（结果带 `newTab:true`）；`Page.javascriptDialogOpening` 自动 `Page.handleJavaScriptDialog(accept=true)`。
- **后台保活与回收**：浏览器实例首次就绪后常驻复用；后台 reaper 线程每 15 秒检查，空闲超过 300 秒自动关闭并清理 profile；`browser` 动作 `close` 立即释放；`lib.rs` 退出路径调用 `browser::shutdown_browser()`，Job Object 兜底保证不残留浏览器进程。
- **权限与审计**：`policy.rs` 的 `is_browser_tool` / `is_browser_read_action` 做动作级权限分层；`tools.rs` 负责描述符、参数校验（动作白名单、open 需 url、click/type/select 需 ref 或 selector、type 需 text、press 需 key、select 需 value、scroll direction 白名单、eval 需 expression）、标准封套、JobCenter 日志/summary、截图 `image` 产物与审计；`autoReview` 与 `fullAccess` 沿用统一门控规则。

### 7.7 前端运行中心与托盘

- 前端源码 `src/run-center.js`：侧栏 `data-view="runCenter"` 入口（`ui.runCenter` 状态），渲染统计卡 `.rc-stat-*`、状态筛选、搜索、任务卡、详情面板（标准封套、日志、产物）、审批/拒绝/取消按钮、产物打开按钮与审计面板。SSE 断线时保持轮询兜底，刷新页面自动重新拉取任务并订阅事件。
- 本地工具调用迁移：`src/local-fs.js` 改为调用 `/api/tools/execute` 并解析标准封套（自动映射旧的 `{ok, content, error}` 形状）；`src/agent.js` 通过 `/api/tools/track` 把外部工具（GitHub、插件、子智能体、内置）纳入 JobCenter 与审计；`runTrackedTool` 对 `autoReview` 模式做 `reviewed===true` 双保险校验。自动审查放行时向 ToolHost 传入 `reviewed:true`；拒绝/失败时调用 `trackAutoReviewBlocked()` 发送 `phase:"review"`，任务与审计同步可见。
- 运行中心审批状态中文映射：`pending→待审批`、`approved→已批准`、`denied→已拒绝`、`auto→无需审核`、`reviewed→已复核`、`review_failed→审核失败`、`review_required→未复核`；任务卡 chip 区分「人工审批：…」「自动审查：…」「完全权限：无需审核」；详情面板展示审批/审核备注；审计表新增「审核」列；运行中心副标题、首页底部与关于面板均不显示版本号。
- 托盘：`desktop.rs` 的 `sync_tray_jobs` 根据 `jobs::metrics()` 更新提示文字（运行中任务数），并在检测到新的 `lastFinished` 任务时通过 `Shell_NotifyIconW(NIM_MODIFY, NIF_INFO)` 弹出气泡；无任务时回落到 `boundlss · 后台运行中`。

## 8. 插件平台 2.0（v1.2）

插件平台把外部扩展能力拆成“清单声明 → 预检 → 生命周期 → 运行时门控 → UI 插槽渲染”五段，后端与前端职责如下：

1. **后端 `plugins.rs`（清单与生命周期）**：
   - 解析 `plugin.json` / `package.json`，识别 `manifestVersion: 2` 与旧版兼容模式；v2 读取 `capabilities`（10 个已知能力：`tools / prompts / hooks / commands / ui.slot / storage / fs.read / fs.write / http.fetch / shell`）与 `contributes`（`tools / prompts / hooks / commands / panels / settings / inputActions / renderers` 及别名），校验名称、重复项、插槽 `mode`、结果渲染器 `tool`、钩子白名单与 `engines.boundlss` 语义化版本范围。
   - 生成 `preflight`：`severity / code / title / missing / reason / fix` 问题列表与 `summary`（“缺什么：…；为什么不能装：…”）；`installable` 仅由 error 决定，warning 不阻止安装。`/api/plugins/preflight` 返回插件完整信息 + 嵌套 `preflight`；`/api/plugins/install` 与 `/api/plugins/upgrade` 都会再次预检，防止绕过界面。
   - 目录布局：`<数据根>\plugins\<id>` 为已安装插件，`<数据根>\plugins\.history\<id>\<backupId>` 为升级/回滚备份；植入先写 `.staging-<id>-<pid>` 再原子重命名，最多 2400 文件 / 80 MB，跳过 `.git` 与符号链接。
   - 官方示例与模板：`boundlss-text-kit`（旧版兼容）、`boundlss-https-query`、`boundlss-workspace-report`、`boundlss-starter-plugin`（四文件模板）均作为 Rust 内嵌字符串由安装接口写入插件目录，返回结构与其他插件一致；示例使用当前 `PLUGIN_RUNTIME_VERSION`。
2. **兼容垫片 `/plugin-runtime/`**：8 个纯 JS 模块，前端用 importmap 映射 `@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery`、`node:fs`、`node:path`、`node:os`、`node:crypto`、`node:url`、`node:perf_hooks`；`node:fs` 通过 `/api/plugins/sandbox/fs` 限制在沙箱目录内，v2 下经 `__BOUNDLSS_CHECK_CAPABILITY__` 校验当前插件作用域的 `fs.read` / `fs.write`。
3. **前端运行时 `src/plugins.js`（能力门控与插槽注册表）**：
   - 动态 `import()` 加载插件入口并执行 `apply(ctx, config)`；为每次激活创建记录 `{ meta, tools, sections, hooks, disposers, timers, slotData, config, status, error }`，所有注册都带插件作用域（`runWithPluginScope`）。
   - 能力门控：`requireCapability` 检查 `effectiveCapabilities`（v2 为清单能力，旧版为 Legacy 能力集），缺失抛 `CAPABILITY_DENIED`；`requireDeclared` 检查 `contributes`，缺失抛 `CONTRIBUTE_DENIED`。`ctx.storage / http.fetch / shell / fs / tools / systemPrompt / on / commands / ui` 均先过门控，`ctx.setTimeout / setInterval` 进入插件定时器集合便于禁用清理。
   - 插槽注册表：`pluginPanels / pluginSettingsCards / pluginInputActions / pluginRenderers / pluginCommands` 五个 Map；`registerPluginSlot` 强制 `ui.slot` 能力、`contributes` 声明、清单/运行时 `mode` 一致、只读禁 `onAction`（`SLOT_READONLY`）、交互必须有 `onAction/run`（`SLOT_INTERACTIVE`）。
   - 插槽渲染与交互：`renderPluginSlot(kind, pluginId, slotId, view)` 捕获异常返回 `{ ok, html, error }`，坏插件只影响自己的卡片；`makeSlotView` 提供 `data / fields / value / toolName / setData / setDraft / toast`；`invokePluginSlotAction` 在插件作用域内调用 `onAction(action, payload, view)` 并支持返回 `{ toast, draft }`；`runPluginInputAction` 传入 `runCtx`（`draft / workspace / session / setDraft / toast`）；`runPluginCommand` 处理 `/命令`。
   - 生命周期：`activatePluginRecord` 先停用旧记录；失败时 `cleanupRecord` 清理并记录错误。`cleanupRecord` 顺序为定时器 → `effect` 清理函数 → 工具 → 提示词/钩子 → 四类插槽与命令 → 释放 `ctx`。`setPluginEnabled`、重载、移除均走同一清理路径。
4. **UI 集成（`src/ui.js` + `src/events.js`）**：
   - 插件页：v2 清单徽章、能力 chip、贡献点计数（工具/提示词/钩子/命令/面板/设置/输入动作/渲染器）、预检摘要、官方示例与模板按钮、植入/升级弹窗（预检嵌套结果解包与提交拦截）、回滚按钮、开关/配置/重载/移除。
   - 右侧任务面板：启用插件的 `panel` 插槽注册为 Tab，按 `order` 排序；`events.js` 统一监听 `[data-plugin-action]` 点击并收集 `[data-plugin-field]`，调用插槽 `onAction`。
   - 设置 → MCP 服务（仅本地桌面版）：从插件页迁入的「MCP 双向桥」面板渲染在独立标签页中（`renderMcpPanel()`，打开标签时调用 `/api/mcp/list`）；添加、重连、移除即时生效并写入本机 `mcp/servers.json`。
   - 设置 → 插件扩展：渲染 `settings` 插槽卡片（只读/交互）。
   - 输入区工具栏：`renderPluginInputActionButtons` 在首页与对话输入区渲染输入动作按钮；`/` 命令面板渲染插件命令并在选择时调用 `runPluginCommand`。
   - 对话工具结果：`pluginRendererForTool(toolName)` 命中时优先用插件渲染器展示，工具结果事件缓存原始 `value`（`rememberPluginToolValue`）供交互再次读取，同时保留原始 JSON 折叠。
   - 所有插件 UI 颜色统一使用调色器注入的 `--accent*` / 中性变量，切换背景调色器即时联动。
5. **与工具内核联动**：插件工具通过 `/api/tools/track` 以 `source:"plugin"` 登记任务并进入 JobCenter 与审计；`chat` 模式拒绝插件工具，`fullAccess` 无需审核，`autoReview` 必须审查器放行后才传 `reviewed:true`；`ctx.shell` 走 ToolHost `run_command`，不绕过权限与审计。

完整插件 API、清单 v2 字段、UI 插槽视图契约、预检错误码与示例见 [PLUGIN_GUIDE.md](PLUGIN_GUIDE.md)，流程图见 [https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/plugin-flow.svg](https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/plugin-flow.svg)。

## 8.5 v1.2.0 新增（v1.2.1 沿用）：MCP 双向桥、检查点与 OpenAPI

1. **MCP 客户端（`rust/src/mcp.rs`）**：`McpState` 持久化 `<数据根>\mcp\servers.json`（字段 `id / name / command / args / env / cwd / timeoutMs / enabled / cachedTools`）。`spawn_conn` 启动子进程并以换行分隔 JSON-RPC 2.0 通信；读取线程把响应按 `id` 分发给等待中的请求，支持超时、服务端 `ping` 自动应答与进程退出检测；`spawn_initialized` 完成 `initialize → notifications/initialized → tools/list`（`nextCursor` 分页）并以 `id = mcp.<server>.<tool>`、`source = "mcp"` 生成 ToolHost 描述符，`inputSchema` 原样透传。`tools::sync_mcp_tools` 负责增量同步并广播 `tools.updated`。
2. **MCP 服务端（`/api/mcp/rpc`）**：同一模块处理入站 JSON-RPC 2.0：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`；`tools/call` 把请求封装为 ToolHost 请求（`sessionId:"mcp-rpc"`，权限取自 `params._meta.mode` 或顶层 `mode`，默认 `readOnly`），复用 `tools::execute_http` 的权限判定、JobCenter、审批与审计，返回 `content / isError / structuredContent`。
3. **执行链接入**：`tools::execute_http` 识别 `mcp.*` 工具来源为 `mcp`，策略层与插件同样要求 `readOnly` 及以上（`chat` 档拒绝），`autoReview` 仍强制 `reviewed:true`，`execute_resolved` 调用 `mcp::call_tool` 并把结果写入 JobCenter 与审计。`desktop.rs` 启动时调用 `mcp::startup_sync()`，仅从配置缓存水合描述符，不阻塞启动、不自动拉起所有子进程。
4. **检查点（`rust/src/checkpoints.rs`）**：`tools::execute_resolved` 在执行 `fs_write / fs_edit / fs_delete` 前调用 `snapshot_before(job_id, tool, args, workspace_root)`；manifest 与备份分别写入 `<数据根>\checkpoints\<jobId>\manifest.json` 与 `backup/`；受 `MAX_FILES=600`、`MAX_BYTES=32MB` 限制，超限返回 `complete:false`（回滚给出 `CHECKPOINT_INCOMPLETE`）。快照成功后把 `checkpoint` 附到工具成功结果；`restore(job_id)` 逐条校验路径合法性、拒绝根目录/无效路径、按 `existed` 与目录类型恢复或删除文件，成功后发出 `checkpoint.restored` 事件并写入 `checkpoint.restore` 审计。HTTP 路由 `/api/checkpoints/list`（GET）与 `/api/checkpoints/restore`（POST）。
5. **OpenAPI 与健康巡检（`rust/src/openapi.rs` + `server.rs`）**：`document()` 生成 OpenAPI 3.1.0 文档（全部主要路径、`LocalMarker` apiKey 安全方案、`x-boundlss` 能力扩展）；`GET /api/openapi.json` 与 `GET /api/health` 无需本机标记，后者返回 `edition:"无界"`、`toolHost:"v2"`、`capabilities / endpoints / permissionModes / toolSources`。
6. **前端**：`src/mcp.js` 管理 MCP 面板状态与操作并导出工具定义/执行器；`ui.js` 在设置弹窗的「MCP 服务」标签页渲染「MCP 双向桥」面板（插件页不再展示 MCP 面板）；`events.js` 在打开设置 / 切到 MCP 标签时触发加载并绑定添加/重连/移除；`agent.js` 把 `mcp.*` 工具注入模型工具表并接入 `toolSourceFor`；`run-center.js` 读取任务详情 `job.result.checkpoint` 并在详情显示「回滚此次修改」按钮；`permissions.js` 允许 `mcp.*` 在 `readOnly` 及以上调用。
7. **归档对话（豆包 / DeepSeek Harness 同款）**：会话对象新增 `archived:boolean` 与 `archivedAt:number`。`state.js` 提供 `archiveSession / unarchiveSession / archivedSessionsSorted / archivedSessionCount`；`sessionsForWorkspace()` 只返回未归档会话，归档当前会话会清空 `activeSessionId` 并回到首页。本地快照与 JSON 备份自动携带归档字段，`replaceStateFromBackup()` 与本地水合兼容旧数据（缺省未归档）且不会把已归档会话自动打开。UI 侧：侧栏会话行提供归档按钮，侧栏底部不再设置归档入口；归档管理位于设置弹窗的「归档对话」独立标签页（参考豆包「设置 → 已归档内容」与 DeepSeek Harness「设置 → 归档会话」），标签在存在归档时显示数量角标，支持标题/工作区/消息内容搜索、消息预览、条数与归档时间；点击「查看」会关闭设置并以只读方式打开归档会话（顶部归档提示条含「返回归档」与恢复按钮 + 底部恢复栏，无输入框，发送/重新生成/重命名均被拦截），可一键恢复到原工作区或二次确认永久删除；归档页内删除确认取消或完成后都会回到设置归档标签页。

## 8.6 v1.2.1 新增：核心框架化、多语言运行时与设置中心归位

1. **`framework.rs` 单一事实来源**：声明 `boundlss-core-rust` 3.1 的四项底层能力（`browser-operator` / `computer-operator` / `coding-diagnose-fix` / `polyglot-runtime`）与核心服务 `plugin-converter`，输出每项能力的工具、设置槽、模块、动作、只读动作、摘要与内置方法论提示词；`snapshot()`、`health_summary()`、`/api/framework`、`/api/health.framework`、`/api/tools/catalog.framework` 与 OpenAPI `x-boundlss` 共用同一份元数据。
2. **多语言运行时 `polyglot.rs`**：`detect` 一次性索引 PATH 并并行探测 26 项工具链；`analyze` 以 BFS（深度 6、最多 3200 文件）扫描项目清单与扩展名，识别 10 种语言、框架、入口、依赖清单并生成 `install / build / run / test / lint` 推荐命令；`run` 复用 `run_command` 的 PowerShell 执行器与 Job Object 进程树管理；`troubleshoot` 对 stdout/stderr 或离线错误文本做跨语言分类并给出证据与修复建议。`tools.rs` 注册 `polyglot` 描述符（`source="native"`、类别 `diagnose`、超时 90 s、可取消、渲染器 `polyglot`），`policy.rs` 对 detect/analyze/静态 troubleshoot 与执行类动作分层。
3. **插件转换器核心服务化**：`converter.rs` 不再出现在插件页卡片，而是作为 `/api/framework/convert/analyze|run` 核心服务由插件安装、DSH 扫描与预检内部调用；`/api/plugins/convert/*` 已移除。
4. **插件页与设置中心信息架构**：插件页仅保留三张可启停原生能力卡片（`settings.enableBrowser / enableComputer / enableDiagnoseFix`），`polyglot` 始终启用、不占插件统计；MCP 管理面板迁入「设置 → MCP 服务」标签页；归档对话管理迁入「设置 → 归档对话」标签页，侧栏底部不再有归档入口。
5. **版本与测试**：`APP_VERSION`、`Cargo.toml`、前端 `APP_VERSION` / `PLUGIN_RUNTIME_VERSION` 与 Rust `PLUGIN_RUNTIME_VERSION` 同步为 `1.2.1`；插件 `engines.boundlss` 判断内核版本为 `(1, 2, 1)`，兼容 `>=1.2.0` 清单。全套 8 个测试文件、74 个测试点覆盖以上能力。

## 9. 自解压安装器与 BLSF 格式

`boundlss-self-extract.exe` 是一个独立的 Rust GUI 可执行文件（`bin/boundlss-self-extract.rs` + `sfx.rs`），编译时通过 `include_bytes!("../sfx_payload.bin")` 把整个 `boundlss-desktop` 载荷嵌入自身。

BLSF 归档格式（全部小端）：

```text
偏移  长度  内容
0     4     魔数 "BLSF"（ASCII）
4     4     u32 文件数量 count
随后 count 个条目：
      u16  文件名 UTF-8 字节数 n
      n    文件名（相对路径，正斜杠分隔）
      u32  文件大小 size
      size 文件内容
```

安装器行为：

- 校验归档魔数、逐项读取；文件名只允许相对路径且拒绝 `..`、绝对路径与驱动器前缀，防止目录穿越。
- 目标目录：默认 `%LOCALAPPDATA%\Programs\boundlss`；若用户选择目录为磁盘根（如 `D:\`）或 UNC 共享根，则自动追加 `\boundlss`；不覆盖系统目录。
- 解压策略：目标文件已存在且字节一致则跳过（幂等）；不一致则写入 `.sfx-tmp` 后替换；目录不存在则逐级创建。
- 创建桌面快捷方式：通过 `IShellLinkW` + `IPersistFile` 指向 `<install>\boundlss.exe`，工作目录为安装目录；失败不影响安装完成。
- 可选安装后运行：`ShellExecuteW` 启动 `boundlss.exe` 后安装器退出。
- 界面：Win32 GDI 双缓冲绘制、DPI 感知，三阶段（选项 → 安装进度 → 完成）；标题栏支持拖动、最小化和关闭；主按钮 148×44 胶囊。
- 静默参数：`--extract-only <dir>`（只解压，不建快捷方式不启动，供测试）与 `--dir <dir>`（解压到指定目录并启动）。

## 10. 数据目录

| 路径 | 内容 |
| --- | --- |
| `%LOCALAPPDATA%\boundlss\WebView2` | WebView2 用户数据目录：`localStorage` 中的会话、设置、外观、密钥（开启记住时） |
| `%LOCALAPPDATA%\boundlss\plugins\<id>` | 已植入插件文件（含 3 个官方示例与模板生成插件） |
| `%LOCALAPPDATA%\boundlss\plugins\.history\<id>\<backupId>` | v1.2 插件升级/回滚前的历史备份（`backupId` 形如 `<时间戳>-<版本>[-序号]`）；插件启用状态、配置与表单 schema 缓存在前端 `localStorage` 的 `state.pluginPrefs` |
| `%LOCALAPPDATA%\boundlss\plugin-sandbox\home` | 插件 `os.homedir()` 与沙箱文件根 |
| `%LOCALAPPDATA%\boundlss\plugin-sandbox\tmp` | 插件 `os.tmpdir()` |
| `%LOCALAPPDATA%\boundlss\audit\tool-audit.jsonl` | v1.1 工具调用审计日志（JSONL，追加写入，可导出） |
| `%LOCALAPPDATA%\boundlss\checkpoints\<jobId>\` | v1.2.0 文件变更检查点：`manifest.json` + `backup/` 原文件副本（上限 600 文件 / 32 MB） |
| `%LOCALAPPDATA%\boundlss\mcp\servers.json` | v1.2.0 MCP 服务配置与已发现工具缓存 |
| `%LOCALAPPDATA%\boundlss\browser\run-<pid>-<seq>` | 内置无头浏览器一次性临时 profile（空闲回收或退出时清理） |
| `%LOCALAPPDATA%\boundlss\browser\shots\shot-<unix_ms>.png` | 内置无头浏览器截图产物 |
| `%LOCALAPPDATA%\Programs\boundlss` | 自解压安装器默认安装目录 |

环境变量：`BOUNDLSS_PLUGIN_DATA_DIR` 覆盖插件数据根（便携/测试用）；`BOUNDLSS_DATA_DIR` 覆盖审计与数据根（`--server-only` 模式自动隔离为 `<portFile目录>\boundlss-data`）；`BOUNDLSS_DSH_HOME` 覆盖 DSH 扫描根；`BOUNDLSS_BROWSER_EXE` 指定内置无头浏览器使用的 Edge / Chrome 可执行文件；`BOUNDLSS_RUST_DEBUG=1` 打开 Rust 调试日志。

## 11. 测试与质量保障

测试矩阵（`build-src/test/`）覆盖核心状态逻辑、桌面与工作台两套 UI 的 jsdom 冒烟、真实 WebView2 冒烟、本地服务 HTTP 契约、权限越界、代理 HTTPS 限制与真实 GitHub API、托盘后台运行、自解压包解压幂等/覆盖、v1.1 工具内核的 55 格权限矩阵、固定流水线、审批、JobCenter 恢复、取消时效、SSE 重连、审计导出、内置无头浏览器真实 Edge headless 全链路验收与运行中心 UI，以及 v1.2 插件平台 2.0 的清单 v2 预检、升级/回滚 `.history`、3 个官方示例与模板、能力门控/贡献点门控/UI 插槽运行时、只读交互校验、定时器清理与坏插件隔离、插件页 v2/输入区动作/斜杠命令/设置卡片/结果渲染器/preflight 解包与拦截的 jsdom UI 集成，以及 v1.2.0 的 health/OpenAPI、检查点回滚与 MCP 双向桥（`v12.test.mjs`）。当前基线 **74 / 74 通过**（`core / ui-local / ui-workbench / desktop / static / plugins / kernel / v12` 串行运行）。详见 [BUILD_AND_TEST.md](BUILD_AND_TEST.md) 与 README 的“构建与自动化自检”。