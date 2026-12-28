$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

function Invoke-Checked([string]$Label, [scriptblock]$Block) {
  & $Block
  if ($LASTEXITCODE -ne 0) { throw "$Label failed (exit $LASTEXITCODE)" }
}

$cargo = Get-Content -LiteralPath 'build-src/rust/Cargo.toml' -Raw
if ($cargo -notmatch '(?m)^version\s*=\s*"([^"]+)"') { throw 'version not found in Cargo.toml' }
$version = $Matches[1]
$tag = "v$version"
Write-Host "release version=$version tag=$tag"

git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
git fetch --tags --force | Out-Null
$tagExists = [bool](git tag -l $tag)
if ($tagExists) {
  Write-Host "$tag already exists; rebuild assets and update release."
} else {
  Write-Host "$tag does not exist; create release."
}

Invoke-Checked 'sync main' { git pull --ff-only origin main }
git add -A
if (-not (git diff --cached --quiet)) {
  git commit -m "feat: boundlss $version (Rust core framework 3.1, polyglot runtime, settings center)"
  Invoke-Checked 'push source payload' { git push origin HEAD:main }
}

Push-Location -LiteralPath 'build-src'
try {
  Invoke-Checked 'npm ci' { npm ci --no-audit --no-fund }
  $env:CARGO_BUILD_JOBS = '2'
  Invoke-Checked 'build desktop' { node run-ps.mjs build-desktop.ps1 }
  Invoke-Checked 'build self-extract' { node run-ps.mjs build-self-extract.ps1 -SkipDesktopBuild }
} finally {
  Pop-Location
}

$sfx = (Get-FileHash -LiteralPath 'boundlss-self-extract.exe' -Algorithm SHA256).Hash.ToLower()
$exe = (Get-FileHash -LiteralPath 'boundlss-desktop/boundlss.exe' -Algorithm SHA256).Hash.ToLower()
$lines = @("$sfx  boundlss-self-extract.exe", "$exe  boundlss-desktop/boundlss.exe")
[System.IO.File]::WriteAllLines((Join-Path $root 'SHA256SUMS.txt'), $lines, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "sfx=$sfx exe=$exe"

$releaseUrl = "https://github.com/289000bithubewwe/boundless/releases/tag/$tag"
$learningUrl = 'https://github.com/289000bithubewwe/boundless/blob/main/docs/LEARNING_PATH.md'
$v120Url = 'https://github.com/289000bithubewwe/boundless/releases/tag/v1.2.0'
$v110Url = 'https://github.com/289000bithubewwe/boundless/releases/tag/v1.1.0'
$v100Url = 'https://github.com/289000bithubewwe/boundless/releases/tag/v1.0.0'

$notes = @(
  '# 🚀 无界 boundlss v1.2.1 — Rust 原生全栈 AI 工作台底座，炸场登场！',
  '',
  '> **不是小修小补，是一次底层换代。** 浏览器操作、电脑操作、代码诊断修复、多语言运行时——还有原本占着插件位的插件转换器——现在全部编译进 `boundlss.exe`，成为 `boundlss-core-rust 3.1` 原生框架的一部分。不是可选插件，不是散落提示词，是 AI 工作台的发动机本身。',
  '>',
  '> **Rust 是骨骼，老牌语言是战场。** 新增 Rust 原生多语言运行时 `polyglot`：探测本机 26 项工具链、分析 10 种主流语言项目、自动生成并执行 `install / build / run / test / lint` 命令、对 14+ 类跨语言报错给出分类和修复建议。Python、Java、Kotlin、C#/.NET、C/C++、JavaScript/TypeScript、Go、Ruby、PHP、Rust 项目，都能在这张工作台上被 AI 分析、运行、排查。',
  '',
  '## ⚡ 为什么这一版值得立刻更新',
  '',
  '- **🔥 底层框架化：四大能力 + 一项核心服务直接长进 exe**',
  '  - `browser-operator` → 原生无头浏览器 `browser`（复用系统 Edge / Chrome，零 Node/Playwright 依赖，紧凑页面快照 + 元素引用 + 截图产物）',
  '  - `computer-operator` → 原生电脑操作 `computer`（Win32 窗口枚举 / 控件树 / PNG 截图 / 键鼠输入，归一化坐标 0–1000）',
  '  - `coding-diagnose-fix` → 原生诊断修复基线 `diagnose`（git 状态 + 复现命令 + 稳定指纹 + JSON 证据 + `verify` 复验）',
  '  - `polyglot-runtime` → 原生多语言运行时 `polyglot`（始终启用，不占插件位）',
  '  - `plugin-converter` → 核心插件转换服务（`converter.rs`）：插件页不再有转换器卡片，安装 / 扫描 / 预检时内部自动调用，支持 CommonJS / ESM / DSH / Cordis / 清单 v2 / 无清单脚本转换',
  '- **🌍 多语言通吃：老牌语言项目也能分析、运行、排障**',
  '  - `detect`：一次性索引 PATH + 并行探测 **26 项**运行时/包管理器/编译器版本，列出可用项、路径与缺失安装建议',
  '  - `analyze`：BFS 扫描项目（深度 6 / 最多 3200 文件），识别 **10 种语言**、框架、入口、依赖清单，生成五类推荐命令',
  '  - `run`：传 `command` 或 `task`（`install / build / run / test / lint`）受控执行，复用 Job Object 进程树管理与取消超时',
  '  - `troubleshoot`：跨语言报错分类（模块缺失、端口占用、JDK 版本、链接错误、.NET SDK / NuGet、Go 模块、测试失败、超时等）并给出证据与修复建议',
  '- **🎛️ 设置中心归位：MCP 服务 + 归档对话**',
  '  - MCP 双向桥从插件页迁入 **设置 → MCP 服务**：stdio 服务配置独立保存、即时生效，支持工具发现、重连、移除与失败原因展示；本地 JSON-RPC 2.0 服务端继续可用',
  '  - 豆包 / DeepSeek Harness 同款 **归档对话** 入驻 **设置 → 归档对话**：侧栏会话悬停归档、独立标签页带数量角标、搜索、只读查看完整历史、一键恢复、二次确认删除；侧栏底部不再占位',
  '- **🧱 全部硬实力完整继承**',
  '  - 插件平台 2.0：清单 v2 `capabilities` / `contributes` 门控、四类 UI 插槽、安装/升级/回滚/禁用隔离、3 个官方示例与插件模板、8 个 DSH / Cordis 兼容垫片',
  '  - 工作区检查点与一键回滚（上限 600 文件 / 32 MB，超出标记不完整并拒绝不安全回滚）',
  '  - OpenAPI 3.1 文档 + `/api/health` 健康巡检 + `/api/framework` 能力发现接口',
  '  - ToolHost 六段执行链路、五档权限 + 自动审查 + JSONL 审计、JobCenter + SSE + 运行中心、系统托盘后台运行',
  '',
  '## 🧠 这一版教给开发者的三件事',
  '',
  '1. **基础设施要长在核心里，第三方扩展才走插件。** 浏览器、电脑、诊断、多语言、转换器如果被做成可随手关闭的插件，权限、提示词、审计和模型工具表就会被拆散；下沉为底层框架后，`/api/framework`、`/api/health`、OpenAPI、工具目录与运行中心共享同一份元数据。',
  '2. **Rust 写的工具，必须能服务不是 Rust 写的世界。** `polyglot.rs` 不靠模型猜命令，而是真实扫描项目文件与工具链，给出可执行的推荐命令和跨语言排障建议。',
  '3. **信息架构按用户心智归位。** 连接配置（MCP）与数据管理（归档）归「设置」，第三方扩展归「插件页」，执行证据与任务归「运行中心」。',
  '',
  '## 🎓 学习版与学习/开发路线（本次重点升级）',
  '',
  '> **v1.2.0、v1.1.0、v1.0.0 全部作为学习版长期保留**，且本次统一更新了更完整的「学习版说明」：每个版本都写清“这一版真正教什么、先读哪个文件、怎么动手练、如何过渡到下一版”。',
  '',
  '| 版本 | 定位 | 学习重点 |',
  '| --- | --- | --- |',
  "| [v1.2.0 学习版]($v120Url) | 插件平台 2.0 的转折点 | 清单 v2 能力/贡献点门控、UI 插槽、生命周期与 .history 回滚、MCP 双向桥、检查点回滚、OpenAPI 3.1；对照 v1.2.1 思考哪些能力应下沉底层 |",
  "| [v1.1.0 学习版]($v110Url) | 平台工具内核的起点 | ToolHost 六段执行链路、ToolDescriptor、五档权限矩阵、自动审查、JobCenter / EventBus / SSE、JSONL 审计、运行中心 |",
  "| [v1.0.0 最老学习版]($v100Url) | 最小原生桌面壳 | Win32 + WebView2 + 内嵌前端、本地 HTTP、HTTPS-only 代理、单文件自解压安装器、零 .NET/Electron 依赖 |",
  '',
  "- 📚 **完整学习与开发路线**：[docs/LEARNING_PATH.md]($learningUrl) —— 四版阶梯、源码地图、推荐阅读顺序、逐版本开发思路、动手练习、自检清单、从 0 复刻的 12 步路线。",
  '- 🎓 学习版源码分支：[learning-edition](https://github.com/289000bithubewwe/boundless/tree/learning-edition)',
  '',
  '## 📦 下载资产',
  '',
  '- `boundlss-self-extract.exe` —— 单文件自解压安装包（推荐，Windows 10/11 x64，系统需 WebView2 Runtime）',
  '- `boundlss-desktop/boundlss.exe` —— 免安装绿色目录主程序（与 `WebView2Loader.dll`、`README.md` 同目录使用）',
  '- `SHA256SUMS.txt` —— 资产校验和',
  '',
  '```text',
  "SHA256 (boundlss-self-extract.exe): $sfx",
  "SHA256 (boundlss-desktop/boundlss.exe): $exe",
  '```',
  '',
  '## 🧪 验证结果',
  '',
  '- **自动化测试：74 / 74 通过**（8 个测试文件串行：`core / ui-local / ui-workbench / desktop / static / plugins / kernel / v12`）。',
  '- 覆盖真实 Edge headless 无头浏览器全链路、原生电脑操作枚举/截图、诊断基线与复验、多语言运行时 detect/analyze/run/troubleshoot、55 格权限矩阵、MCP 双向桥、检查点回滚、插件平台 2.0 后端与前端集成、设置内 MCP 面板、设置内归档对话、SFX 字节一致解压与真实 WebView2 冒烟。',
  '- 版本号：`Cargo.toml` / `Cargo.lock` / `APP_VERSION` / 插件运行时版本统一为 `1.2.1`，`GET /api/health` 与 OpenAPI `info.version` 同步为 `1.2.1`。',
  '',
  '## 🛠️ 升级建议',
  '',
  '- 直接下载并运行新的 `boundlss-self-extract.exe`，选择原安装目录覆盖安装即可；本地会话、工作区、插件、MCP 配置、归档对话与检查点数据保留。',
  '- 升级后可在 `GET /api/framework` 查看四项底层能力与 `coreServices`，在「设置 → MCP 服务」「设置 → 归档对话」体验归位后的设置中心。',
  '',
  '---',
  '',
  "**无界 boundlss v1.2.1 · 本地优先 · Rust 原生 · BYOK · MIT Open Source**"
) -join "`n"
[System.IO.File]::WriteAllText((Join-Path $root 'release-notes.md'), $notes, (New-Object System.Text.UTF8Encoding($false)))

$title = "无界 boundlss v$version — Rust 原生全栈 AI 工作台底座 · 核心框架 3.1 · 多语言运行时 · 四大底层能力"
if ($tagExists) {
  Invoke-Checked 'upload release assets' { gh release upload $tag boundlss-self-extract.exe boundlss-desktop/boundlss.exe SHA256SUMS.txt --clobber }
  Invoke-Checked 'update release' { gh release edit $tag --title $title --notes-file release-notes.md --latest }
} else {
  Invoke-Checked 'create release' {
    gh release create $tag boundlss-self-extract.exe boundlss-desktop/boundlss.exe SHA256SUMS.txt --title $title --notes-file release-notes.md --latest
  }
}
Remove-Item -LiteralPath (Join-Path $root 'release-notes.md') -Force -ErrorAction SilentlyContinue

function Invoke-GitHubApi {
  param(
    [string]$Method,
    [string]$Uri,
    [object]$Body
  )
  $headers = @{
    Authorization = "Bearer $env:GH_TOKEN"
    Accept = 'application/vnd.github+json'
    'X-GitHub-Api-Version' = '2022-11-28'
  }
  if ($null -ne $Body) {
    $json = $Body | ConvertTo-Json -Depth 10
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    return Invoke-RestMethod -Method $Method -Uri $Uri -Headers $headers -ContentType 'application/json; charset=utf-8' -Body $bytes
  }
  return Invoke-RestMethod -Method $Method -Uri $Uri -Headers $headers
}

function Set-ReleaseLearningNote {
  param(
    [string]$ReleaseTag,
    [string]$ReleaseTitle,
    [string]$LearningFocus,
    [string]$ReadingOrder
  )
  $repo = '289000bithubewwe/boundless'
  try {
    $rel = Invoke-GitHubApi -Method Get -Uri "https://api.github.com/repos/$repo/releases/tags/$ReleaseTag"
  } catch {
    Write-Host "$ReleaseTag release lookup failed; skip: $($_.Exception.Message)"
    return
  }
  $body = [string]$rel.body
  $marker = '<!-- boundlss-learning-note:v121 -->'
  $body = [regex]::Replace($body, '(?s)<!-- boundlss-learning-note(?::[^>]*)? -->.*?<!-- /boundlss-learning-note -->\r?\n*', '')
  $body = [regex]::Replace($body, '(?m)^> 🎓 \*\*学习版说明\*\*[^\r\n]*\r?\n(?:\r?\n)*', '')
  $body = $body.TrimStart()

  $block = @(
    $marker,
    "> 🎓 **学习版说明（v1.2.1 学习路线版）**：本版本作为**学习版**长期保留，不是过期的废稿，而是 boundlss 从 0 到 1 的完整教材。最新版请查看 [v1.2.1（无界）]($releaseUrl)。",
    '>',
    "> **这一版重点学什么**：$LearningFocus",
    '>',
    "> **建议阅读顺序**：$ReadingOrder",
    '>',
    "> 📚 完整学习与开发路线（四版阶梯、源码地图、开发思路、动手练习、自检清单、从 0 复刻的 12 步路线）：[docs/LEARNING_PATH.md]($learningUrl)",
    '<!-- /boundlss-learning-note -->',
    '',
    ''
  ) -join "`n"

  $newBody = $block + $body
  $patch = @{
    name = $(if ($rel.name -match '学习版') { $rel.name } else { $ReleaseTitle })
    body = $newBody
  }
  $updated = Invoke-GitHubApi -Method Patch -Uri "https://api.github.com/repos/$repo/releases/$($rel.id)" -Body $patch
  Write-Host "learning note updated for $ReleaseTag => $($updated.name)"
}

Set-ReleaseLearningNote -ReleaseTag 'v1.2.0' `
  -ReleaseTitle 'boundlss v1.2.0 · 学习版 — 插件平台 2.0 · MCP 双向桥 · 检查点回滚 · OpenAPI' `
  -LearningFocus '插件平台 2.0（清单 v2 的 capabilities / contributes 门控、四类 UI 插槽、安装/升级/回滚/禁用隔离）、MCP 客户端与服务端、工作区检查点与一键回滚、OpenAPI 3.1 与健康巡检；这是从“可扩展工作台”走向“平台化”的转折点。对照 v1.2.1 思考：为什么浏览器、电脑操作、诊断修复、多语言运行时与插件转换器应该下沉为 Rust 底层框架，而不是继续做成插件卡片？' `
  -ReadingOrder '先读 `plugins.rs` 与 `plugins.js` 理解扩展边界，再读 `mcp.rs`、`checkpoints.rs`、`openapi.rs`；对照 `README.md` 的 v1.2.0 章节，最后看 v1.2.1 如何把关键能力收进 `framework.rs`。'

Set-ReleaseLearningNote -ReleaseTag 'v1.1.0' `
  -ReleaseTitle 'boundlss v1.1.0 · 学习版 — 平台工具内核 · 运行中心 · 自动审查与审计' `
  -LearningFocus '统一工具内核 ToolHost 与六段执行链路（validate → policy → approval → execute → envelope → audit）、五档权限矩阵与 PermissionBroker、JobCenter 任务生命周期、EventBus / SSE、JSONL 审计、运行中心与托盘任务联动；这是整个平台“所有工具都必须走同一条受控流水线”的地基。' `
  -ReadingOrder '先读 v1.0.0 的桌面壳与本地服务，再按 `tools.rs` → `policy.rs` → `jobs.rs` → `events.rs` → `audit.rs` 顺序读，最后看 `run-center.js` 如何映射内核状态；配合 `kernel.test.mjs` 的 55 格权限矩阵与取消/恢复测试理解契约。'

Set-ReleaseLearningNote -ReleaseTag 'v1.0.0' `
  -ReleaseTitle 'boundlss v1.0.0 · 学习版 — Rust x64 原生桌面智能工作台基础版' `
  -LearningFocus '最小可用的 Rust 原生桌面壳：Win32 + WebView2 宿主、内嵌前端资源、本地 HTTP 服务（仅回环 + 本地头/同源守卫）、HTTPS-only 流式代理、系统托盘、单文件自解压安装器（BLSF）；这是“不依赖 .NET / Electron / 常驻 Node，也能把整个工作台装进一个 exe”的起点。' `
  -ReadingOrder '从 `bin/boundlss.rs`、`desktop.rs`、`webview.rs` 看启动链，再读 `server.rs` 与 `proxy.rs` 理解本地服务边界，最后读 `sfx.rs` 与 `pack-sfx.mjs` 理解 BLSF 自解压；对照 v1.1.0 看工具如何从零散接口演进为 ToolHost。'

git add -A
if (-not (git diff --cached --quiet)) {
  git commit -m "chore(release): sync $version binaries, checksums and learning notes"
  Invoke-Checked 'sync main before artifacts push' { git pull --rebase origin main }
  Invoke-Checked 'push release artifacts' { git push origin HEAD:main }
}
Write-Host "release $tag complete"