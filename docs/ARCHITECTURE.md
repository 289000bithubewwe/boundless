# boundlss 架构说明

本文档说明 Rust x64 桌面版的进程模型、线程与生命周期、启动优化、本地接口安全边界、五档权限、托盘后台运行、插件子系统以及 BLSF 打包格式。上层使用说明见根目录 [README](../README.md)。

![架构总览](assets/architecture.svg)

## 1. 设计目标

1. **完全本地**：无 Electron、无 .NET、无 Node 运行时；前端静态资源经 `include_bytes!` 编译进 `boundlss.exe`，运行时不读取磁盘网页文件。
2. **轻量原生**：Rust 代码不依赖任何第三方 crate；Win32、GDI、COM、ShellLink、WinHTTP 通过手写 FFI 调用，所有依赖均为 Windows 系统自带 DLL。
3. **可离线复现构建**：`cargo build --release --offline`；前端由 esbuild 在构建期打包；`webview2` 目录只保留运行所需的 x64 `WebView2Loader.dll` 与许可文件。
4. **本地安全优先**：本地服务只绑定回环地址；文件/命令/插件接口需要本地头与同源校验；文件访问受五档权限、路径归并、前缀与 reparse point 校验保护；代理仅允许 `https://`。
5. **独立设计**：白色 UI、蜜桃默认外观、侧栏停靠条、两行输入区、插件插槽均为 boundlss 自己的产品表达，不照抄参考项目的页面与代码。

## 2. 源码地图

| 文件 | 职责 | 关键点 |
| --- | --- | --- |
| `rust/src/lib.rs` | 模块导出与版本号 | `APP_VERSION = "1.0.0"` |
| `rust/src/win.rs` | 手写 Win32 / GDI / COM / ShellLink / WinHTTP / DWM / Shell_NotifyIconW FFI | 结构体对齐、`unsafe` 调用集中处、工具函数（窗口样式、DWM 属性、UTF-16 转换等） |
| `rust/src/json.rs` | 手写 JSON 值、解析器与序列化 | 供本地服务与插件接口使用 |
| `rust/src/plugins.rs` | 插件后端：列表、植入、示例、移除、DSH 扫描、兼容预检、沙箱文件 API | 插件数据目录、8 个垫片、示例 `boundlss-text-kit` |
| `rust/src/server.rs` | 进程内 HTTP/1.1 本地服务 | 静态资源、`/api/health`、`/api/proxy` 入口、`/api/fs/*`、`/api/exec`、`/api/plugins/*`、`/plugin-runtime/*` |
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
8. 注册托盘图标（`Shell_NotifyIconW`，提示 `boundlss · 后台运行中`）；页面发送 `window-ready` 后按需设置窗口标题等。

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
| 本地服务线程 | `TcpListener` 接收连接，解析 HTTP 请求，处理静态资源、代理、文件/命令、插件 API；代理通过 WinHTTP 同步调用并流式写回响应 |
| WebView2 内部线程 | 由系统 WebView2 Runtime 管理（网络、渲染、GPU 等进程） |

关键同步：

- 控件与窗口句柄只在 UI 线程访问；后台回调（WebView2 完成回调）通过 `PostMessageW` 投递到主窗口处理，避免跨线程操作 HWND。
- `AppState` 保存 `main_hwnd`、`port`、`quitting`、`hidden_to_tray`、WebView2 接口指针（controller/core/env 及可选 `ICoreWebView2_19` 内存档位接口）、挂起完成回调与托盘数据。
- **退出顺序**：设置 `quitting` → 移除托盘图标 → 停止托盘隐藏逻辑 → 调用 `ICoreWebView2Controller::Close` → 按引用计数释放 controller / core / env（回调中 AddRef 的对象配对 Release）→ `DestroyWindow` → `PostQuitMessage`。实测退出后无残留 `msedgewebview2.exe`。
- **隐藏到托盘**：关闭按钮 / `Alt+F4` / `WM_CLOSE` 在非退出状态调用 `hide_to_tray`：记录 `hidden_to_tray=true`，调用 `ShowWindow(SW_HIDE)`，并隐藏 WebView2 控制器（不挂起、不关闭）。本地服务线程与页面 JS 定时器/流式请求继续运行。
- **最小化**：`WM_SIZE` 为 `SIZE_MINIMIZED` 时隐藏 controller、设置 `ICoreWebView2_19::MemoryUsageTargetLevel=LOW` 并调用 `TrySuspend`（复用同一个完成回调）；还原时 `Resume`、恢复正常内存档位、显示 controller。隐藏到托盘与最小化是两条独立路径，避免后台任务被挂起。
- **Explorer 重启**：`TaskbarCreated` 消息到达时重新 `Shell_NotifyIconW(NIM_ADD)` 挂载托盘图标。
- **托盘菜单**：`WM_RBUTTONUP` / `WM_CONTEXTMENU` 设置前台窗口并弹出 `TrackPopupMenu`（“打开 boundlss” / “退出 boundlss”）；菜单项通过 `WM_COMMAND` 分发，“退出”才设置 `quitting` 并关闭窗口。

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
| `/api/fs/*` | POST | `X-Boundlss-Local: 1` + 同源 `Origin`（若有） | 权限文件操作；详见第 6 节 |
| `/api/exec` | POST | 同上 | PowerShell 执行 |
| `/api/plugins/list` | POST | 同上 | 已安装插件列表、DSH 扫描结果、沙箱路径 |
| `/api/plugins/install` | POST | 同上 | 从文件夹植入/覆盖（`id`, `source`, `replace`） |
| `/api/plugins/install-example` | POST | 同上 | 安装内置示例插件 |
| `/api/plugins/remove` | POST | 同上 | 移除插件与元数据 |
| `/api/plugins/scan-dsh` | POST | 同上 | 重新扫描本机 DSH 插件目录并返回预检/兼容信息 |
| `/api/plugins/sandbox/fs` | POST | 同上 | 插件沙箱文件操作 |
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

| 档位 | 读取/搜索 | 写入/编辑/删除 | 上传文件内容给模型 | PowerShell 执行 | 插件工具 |
| --- | --- | --- | --- | --- | --- |
| `chat` 仅对话 | 否 | 否 | 否 | 否 | 拒绝 |
| `readOnly` 仅可查看 | 是（工作区） | 否 | 是（仅工作区） | 否 | 允许 |
| `workspaceWrite` 工作区内修改 | 是（工作区） | 仅工作区 | 是（仅工作区） | 否 | 允许 |
| `fullAccess` 完全权限 | 任意（系统保护路径除外） | 任意（系统保护路径除外） | 是 | 是 | 允许 |
| `autoReview` 自动审查 | 任意（系统保护路径除外） | 任意，但删除/写入前记录审查规则并标记 | 是 | 是 | 允许 |

后端强制点：

1. 所有 `/api/fs/*`、`/api/exec` 请求携带前端当前权限档位；后端按档位独立拒绝，不信任前端 UI 隐藏。
2. 路径归一化：解析 `.`/`..`，转绝对路径；工作区模式下校验必须位于选中工作区根下（大小写无关前缀比较，并拒绝仅字符串前缀相似但非子路径的情况）；逐级检查 reparse point（符号链接/目录联接）防止逃逸。
3. 受保护路径：删除/写入拒绝 Windows、Program Files、Users 根等系统敏感目录。
4. `edit` 要求 `oldText` 唯一匹配（或 `replaceAll: true`）；`delete` 目录要求 `recursive: true`；`write` 创建父目录需在工作区内。
5. `search` 在文本文件中匹配关键词，返回相对路径、行号与摘录，限制结果条数与单文件大小。
6. `/api/exec` 仅 `fullAccess` / `autoReview` 可用：`CreateNoWindow` 启动 PowerShell（`-NoLogo -NoProfile -NonInteractive -EncodedCommand`），stdout/stderr 两线程排空防止管道阻塞，超时（默认 60 秒，可请求参数限制）杀进程树；返回 UTF-8 输出与退出码。

## 7. 插件子系统

插件子系统分三层：

1. **后端 `plugins.rs`**：`%LOCALAPPDATA%\boundlss\plugins` 下的插件目录与 `plugins-meta.json` 元数据（启用状态、配置、缓存）。植入时校验清单与入口、限制 2400 文件 / 80 MB，先写临时目录再原子重命名；移除时删除目录并清理元数据。DSH 扫描读取 `%USERPROFILE%\.dsh\plugins` 与 `%USERPROFILE%\.dsh\profiles\*\node_modules`，过滤依赖噪声与 `@deepseek-ai` 包，对候选入口做静态依赖扫描并返回兼容/阻塞原因。
2. **兼容垫片 `/plugin-runtime/`**：8 个纯 JS 模块，前端用 importmap 将 `@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery`、`node:fs`、`node:path`、`node:os`、`node:crypto`、`node:url`、`node:perf_hooks` 映射到这些垫片；`node:fs` 通过 `/api/plugins/sandbox/fs` 限制在沙箱目录内。
3. **前端运行时 `src/plugins.js`**：动态 `import()` 加载插件入口，构造 `ctx`（tools / systemPrompt / on / logger / effect / inject / get / storage / config / paths / fetch / http），执行 `apply(ctx, config)`；把工具注册进主智能体与子智能体工具表，把提示词段注入系统提示词，把 `tools/post-execute` 与 `agent/pre-step` 钩子挂到执行链；配置保存后热重载；停用/重载/移除时通过 `effect` 清理注册。

完整插件 API、配置 schema、示例与限制见 [PLUGIN_GUIDE.md](PLUGIN_GUIDE.md)，流程图见 [assets/plugin-flow.svg](assets/plugin-flow.svg)。

## 8. 自解压安装器与 BLSF 格式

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

## 9. 数据目录

| 路径 | 内容 |
| --- | --- |
| `%LOCALAPPDATA%\boundlss\WebView2` | WebView2 用户数据目录：`localStorage` 中的会话、设置、外观、密钥（开启记住时） |
| `%LOCALAPPDATA%\boundlss\plugins\<id>` | 已植入插件文件 |
| `%LOCALAPPDATA%\boundlss\plugins-meta.json` | 插件启用状态、配置、配置 schema 缓存 |
| `%LOCALAPPDATA%\boundlss\plugin-sandbox\home` | 插件 `os.homedir()` 与沙箱文件根 |
| `%LOCALAPPDATA%\boundlss\plugin-sandbox\tmp` | 插件 `os.tmpdir()` |
| `%LOCALAPPDATA%\Programs\boundlss` | 自解压安装器默认安装目录 |

环境变量：`BOUNDLSS_PLUGIN_DATA_DIR` 覆盖插件数据根（便携/测试用）；`BOUNDLSS_DSH_HOME` 覆盖 DSH 扫描根；`BOUNDLSS_RUST_DEBUG=1` 打开 Rust 调试日志。

## 10. 测试与质量保障

测试矩阵（`build-src/test/`）覆盖核心状态逻辑、桌面与工作台两套 UI 的 jsdom 冒烟、真实 WebView2 冒烟、本地服务 HTTP 契约、权限越界、代理 HTTPS 限制与真实 GitHub API、托盘后台运行、自解压包解压幂等/覆盖、插件后端与前端运行时。详见 [BUILD_AND_TEST.md](BUILD_AND_TEST.md) 与 README 的“构建与自动化自检”。