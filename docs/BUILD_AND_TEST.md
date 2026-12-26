# 构建与测试指南

本文档面向从源码构建、运行自动化测试与发布新版本的开发者。日常下载安装见根目录 [README](../README.md)。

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
node --test --test-concurrency=1 test/core.test.mjs test/ui-local.test.mjs test/ui-workbench.test.mjs test/desktop.test.mjs test/static.test.mjs test/plugins.test.mjs test/kernel.test.mjs
```

`--test-concurrency=1` 表示按文件串行；每个文件内部测试用例逐个执行。全套约 55 秒，当前基线 **58 项全部通过**（49 个顶层测试 / 58 个测试点，其中 `kernel.test.mjs` 9 项 v1.1 内核验收、`ui-local.test.mjs` 2 项运行中心 UI 集成测试）。测试全程不驱动真实浏览器，不修改用户的真实桌面快捷方式（临时桌面目录通过环境变量隔离），但会真实启动 `boundlss.exe --server-only` / `--smoke-test` 与安装器窗口，因此请在无残留 `boundlss.exe` 进程时运行。v1.1 内核测试使用临时 `--server-only` 实例，数据目录自动隔离，不会污染 `%LOCALAPPDATA%\boundlss\audit`。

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
| `core.test.mjs` | Node 单元测试 | 状态清理与备份、Markdown 安全、SSE 流式解析、工具调用、GitHub、子智能体、上下文压缩、权限与工作区上下文等核心逻辑 |
| `ui-local.test.mjs` | jsdom UI 测试 | 加载真实的 `build-src/desktop/web/index.html` 与 `app.js`，走通设置/模型连接/流式对话/技能/快捷任务/工作区/文件上传/GitHub 搜索与引用/手动压缩/子智能体/备份导出导入/停止与重新生成/持久化与重置，以及布局与插件页交互；运行中心测试校验副标题无版本号、任务审核标记（人工审批 / 无需审核 / 完全权限：无需审核）与审计「审核」列 |
| `ui-workbench.test.mjs` | jsdom 冒烟 | 豆包工作台版宿主 `postMessage` 握手与 RPC，工作台清单/CSP 约束 |
| `desktop.test.mjs` | 真实进程集成 | PE 头检查（x64、GUI 子系统、无控制台）、源码与体积约束、`--server-only` HTTP 契约（静态资源、404/405/413、HTTPS-only 代理、真实 GitHub API 代理）、`--smoke-test` 真实 WebView2 冒烟、最小化/还原/最大化、托盘后台运行（关闭窗口后进程存活、服务健康、二次启动唤醒、托盘退出）、SFX `--extract-only` 幂等/覆盖/越界拒绝与 GUI 安装器打开关闭、默认端口 `47913` |
| `static.test.mjs` | 静态不变量 | 工作台清单/CSP/图标；桌面内嵌前端无外链/内联脚本，CSS 无 `url()`/`@import`；Rust 源码安全不变量（HTTPS-only、4 MB 上限、TLS 校验未关闭、右键过滤、文件夹选择、无 `cmd.exe`/外部浏览器）；旧 C# 源码与托管 DLL 已移除 |
| `plugins.test.mjs` | 后端 + 运行时集成 | 临时 `--server-only` 实例的本地头/同源守卫、示例插件安装/冲突/覆盖/移除、DSH 扫描过滤与兼容预检、沙箱文件 API 与越界拒绝、插件静态资源与 8 个垫片；esbuild + Node 中加载 `plugins.js` 验证工具/提示词/钩子/热重载/清理/权限门控；jsdom 走通插件页卡片、配置、启停、植入、扫描与移除确认 |
| `kernel.test.mjs` | v1.1 内核集成验收 | 真实 `--server-only` 实例：本地头/Origin 守卫；`/api/tools/catalog` 版本/六段流水线/7 个原生描述符/必填字段/5 档权限/5 种来源；五档权限 ×（7 原生 + 4 外部）= 55 格矩阵与磁盘未改动校验（`autoReview` 格携带 `reviewed:true`）；`autoReview` 联动验收：缺失 `reviewed` 返回 `AUTO_REVIEW_REQUIRED` 且不落盘、`reviewed:true` 记为 `reviewed`、`fullAccess` 记为 `auto`（无需审核）、`phase:"review"` 记录 `AUTO_REVIEW_DENIED / AUTO_REVIEW_FAILED` 失败任务与审计 `allowed:false`；`INVALID_ARGS / UNKNOWN_TOOL / UNKNOWN_MODE / WORKSPACE_SCOPE_DENIED`；审批 202 → 拒绝/批准 → 异步执行、封套、日志、产物；外部工具注册与 `track` 全生命周期（重复 finish 幂等、progress 100、摘要覆盖）；长命令刷新恢复、取消 API < 500 ms、执行器 1 秒内感知、Job Object 杀掉进程树、事件序列；SSE `text/event-stream` 与 `Last-Event-ID` 重连不重放旧事件；审计 tail/export（NDJSON 完整字段、各类结果均有记录、产物打开只接受任务产物）；旧 `/api/fs/*`、`/api/exec` 兼容并写入 `sessionId:"legacy"` 审计 |

### 4.2 常用定向运行

```powershell
cd build-src
node --test --test-concurrency=1 test/core.test.mjs
node --test --test-concurrency=1 test/kernel.test.mjs
node --test --test-concurrency=1 test/plugins.test.mjs
node --test --test-name-pattern="run center" test/ui-local.test.mjs
node --test --test-name-pattern="tray" test/desktop.test.mjs
```

> `desktop.test.mjs` 与 `plugins.test.mjs` 需要先生成 `boundlss.exe`、`boundlss-self-extract.exe`（即先执行 `npm run build:sfx`），否则会因产物缺失或版本过旧失败。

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

# 安装器只解压
.\boundlss-self-extract.exe --extract-only "$env:TEMP\bls-extract-check"
```

`--smoke-test` 报告包含页面就绪耗时、控制器就绪耗时、版本、页面标题与 WebView2 结果，可用于回归启动性能。测试结束后若发现残留进程，可确认无未保存会话后结束 `boundlss.exe` / `msedgewebview2.exe`（仅测试启动的进程，避免误杀用户自己的 Edge）。

## 5. 发布新版本清单

1. 修改 `build-src/rust/src/lib.rs` 的 `APP_VERSION`（与 `Cargo.toml` 的 `version` 保持一致）。
2. `npm run build:sfx`（内部会先构建桌面版，把 README 与二进制同步到 `boundlss-desktop/`、仓库根与桌面）。
3. 运行全套 `npm test` 并保留通过记录。
4. 更新 `README.md` / `docs/` 中与版本相关的数字（不要写入二进制自身的 SHA256，因为重新打包会改变二进制）。
5. 提交并打标签（如 `v1.1.0`），推送仓库；在 GitHub Releases 创建同名 Release，上传仓库根的 `boundlss-self-extract.exe` 作为资产，并把 `SHA256` 写入 Release 说明与仓库根 `SHA256SUMS.txt`：

```powershell
Get-FileHash .\boundlss-self-extract.exe, .\boundlss-desktop\boundlss.exe -Algorithm SHA256
```

> v1.1.0 的本地发布流程与 GitHub 推送解耦：先在本地完成构建、测试与 `SHA256SUMS.txt`，确认后再手动推送/发布；若在本地重新构建了 `boundlss-desktop` 或 README，必须重新运行 `npm run build:sfx`，确保 SFX 内嵌载荷与 `boundlss-desktop/`、`SHA256SUMS.txt` 一致。

6. 用另一台干净的 Windows x64 机器下载 Release 资产，双击安装并确认：
   - 原生安装器界面正常、可选择安装目录、可创建桌面快捷方式；
   - 首次启动显示白色 UI 与蜜桃默认外观；
   - 关闭窗口后托盘保留图标，再次启动可唤醒，托盘菜单可退出；
   - 设置中可填写 API Key 并连接模型；
   - 插件页可安装示例插件并调用其工具；
   - 运行中心可列出任务、审批/取消、打开产物并导出审计 JSONL；任务卡显示「人工审批 / 自动审查（已复核、已拒绝、审核失败、未复核）/ 完全权限：无需审核」；界面不显示版本号；托盘提示显示运行中任务数并在任务完成时弹出气泡。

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
| GitHub 下载慢 | 可先克隆仓库或使用代理下载 Release 资产；boundlss 自行代理模型请求时会沿用系统（含 VPN）代理设置 |