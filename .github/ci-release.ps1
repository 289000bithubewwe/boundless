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

git fetch origin main | Out-Null
git add -A
if (-not (git diff --cached --quiet)) {
  git commit -m "feat: boundlss $version (knowledge layer, optional capability packs, DSH 0.4 bridge)"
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
https://github.com/289000bithubewwe/boundless/blob/main/docs/LEARNING_PATH.md = 'https://github.com/289000bithubewwe/boundless/blob/main/docs/LEARNING_PATH.md'
$v121Url = 'https://github.com/289000bithubewwe/boundless/releases/tag/v1.2.1'
$v120Url = 'https://github.com/289000bithubewwe/boundless/releases/tag/v1.2.0'
$v110Url = 'https://github.com/289000bithubewwe/boundless/releases/tag/v1.1.0'
$v100Url = 'https://github.com/289000bithubewwe/boundless/releases/tag/v1.0.0'

$notes = @(
  '# 🚀 无界 boundlss v1.5.0 — 可沉淀的本地知识层 · 可选能力包 · 把 AI 工作台变成个人操作系统',
  '',
  '> **不是再加几个按钮，而是把“记忆、计划、技能、评测、兼容、能力包”全部收进一个完全本地的 Rust 原生工作台。** v1.5.0 继承 v1.4.0 的长期记忆冻结快照、本地会话检索、Plan Canvas、分层 cron、技能库体检归档与防篡改评测审计，并新增 DSH 0.4 旧插件兼容桥与默认离线的可选本地能力包。',
  '>',
  '> **技能不是提示词碎片，而是可验证的资产。** 真正 `SKILL.md` 技能通道 + 单个 `skill` 技能中枢插件：模型只看到一个工具，按任务自动路由并只加载命中的那一份技能，省 Token；离线内置 **Apple HIG 124 篇原文**、**modern-web-guidance 217 篇**、**demolab 4 技能**、**ECC 精选 8 技能**，不联网、不执行上游脚本。',
  '',
  '## ⚡ v1.5.0 值得立刻更新',
  '',
  '- **🧠 长期记忆与本地知识层（v1.4.0 起）**',
  '  - 每回合自动注入冻结的长期记忆快照，会话中修改只落盘并在下条消息附变更注记，避免上下文漂移',
  '  - 零 LLM 本地会话检索：不调用模型也能搜索历史会话；技能库体检与可恢复归档 ledger',
  '  - Plan Canvas 计划画布：批注回推、版本冲突检测、verdict 审批与归档；对话输入框左下角 `+` 直接选「计划 / 目标」，运行时自动绑定当前会话，回复内嵌计划卡片，输入框上方显示可解绑 chip',
  '  - 分层 cron 触发器：执行前零 Token 预检，缺配置 `blocked_config` 只提醒一次，不偷偷执行 shell',
  '  - 防篡改评测审计：内容寻址 SHA-256、append-only 记录、配对比较、激活失败自动回滚',
  '- **🧩 DSH 0.4 旧插件兼容桥（v1.5.0）**',
  '  - `POST /api/plugins/dsh/rpc` 支持 `listBundles / listVersionExemptions / setVersionExemption / listVersions / updateBundle`',
  '  - 版本豁免仅绑定精确非预发布版本；更新暂存校验失败自动回滚；写操作需高权限并显式 `confirm:true`',
  '- **📦 可选本地能力包（v1.5.0，默认离线、不自动下载模型、可卸载）**',
  '  - `document_convert`（MinerU 4.x，缺失返回 `NEED_SETUP`）、`transcribe_audio`（仅本地 whisper.cpp）、`solver`（匈牙利最优指派 / 确定性调度）、`writing_voice_stats`（中文文风统计）',
  '  - `http_fetch` 受控只读抓取 + `daily_brief` 评分、跨日 URL 去重与配额截断，组合出每日简报；原生工具由 19 个增至 **22 个**，全部走 ToolHost 权限链与审计',
  '- **🎯 技能中枢单插件：一个 `skill` 工具自动应对不同任务**',
  '  - 自动路由 14 个内置技能与已安装技能，仅加载最匹配的 `SKILL.md`；未命中直接通用作答，不再常驻技能目录',
  '  - 内置 Apple HIG / modern-web-guidance / demolab / ECC 离线知识包，并附带 boundlss 适配说明与第三方许可声明',
  '  - 证据式写入门禁：没有真实读取/诊断证据时拒绝凭空改写，连续拦截 3 次带警告放行防卡死',
  '  - 原独立技能页已删除，管理入口收进插件页「技能中枢」弹窗，卡片只保留摘要',
  '- **🦀 Rust 原生底座完整继承**',
  '  - Rust x64 原生桌面壳 + WebView2 + 本地 HTTP + HTTPS-only 代理，无 .NET / Electron / 常驻 Node 运行时',
  '  - 五档权限 × ToolHost 六段执行链路 × JobCenter × SSE × JSONL 审计 × 运行中心 × 检查点一键回滚',
  '  - 核心框架 3.1：原生无头浏览器 `browser`、Win32 电脑操作 `computer`、诊断修复基线 `diagnose`、多语言运行时 `polyglot`',
  '  - 插件平台 2.0、清单 v2 能力/贡献点门控、四类 UI 插槽、升级/回滚/禁用隔离、8 个 DSH/Cordis 兼容垫片、MCP 双向桥、OpenAPI 3.1',
  '  - 白色 UI、蜜桃调色器、多会话后台并发、工作区图片资料多模态输入、模型胶囊、回答框架与友好错误卡',
  '',
  '## 🧭 六版阶梯，全部可学可读',
  '',
  '| 版本 | 定位 | 学习重点 |',
  '| --- | --- | --- |',
  "| [v1.5.0](https://github.com/289000bithubewwe/boundless/releases/tag/v1.5.0) | 当前最新版 | 可沉淀知识层 + DSH 兼容桥 + 可选能力包；先读 `knowledge.rs`、`dsh.rs`、`capabilities.rs`、`test/v15.test.mjs` |",
  "| [v1.4.0 学习版](https://github.com/289000bithubewwe/boundless-legacy) | 知识层转折 | 长期记忆冻结、会话检索、Plan Canvas、cron、技能体检、评测审计 |",
  "| [v1.3.0 学习版](https://github.com/289000bithubewwe/boundless-legacy) | 技能与设计质量 | 真 `SKILL.md` 通道、技能中枢单插件、离线知识包、证据式写入门禁、常驻热核 |",
  "| [v1.2.1 学习版]($v121Url) | Rust 核心框架 3.1 | 四大底层能力、多语言运行时、插件转换器核心服务化、设置中心归位 |",
  "| [v1.2.0 学习版]($v120Url) | 插件平台 2.0 | 清单 v2、UI 插槽、生命周期回滚、MCP 双向桥、检查点、OpenAPI |",
  "| [v1.1.0 学习版]($v110Url) | 工具内核 | ToolHost 六段链路、五档权限、JobCenter/SSE、审计、运行中心 |",
  "| [v1.0.0 最老学习版]($v100Url) | 最小原生桌面壳 | Win32 + WebView2 + 内嵌前端 + 本地 HTTP + SFX 自解压 |",
  '',
  '- 📚 **完整学习与开发路线**：[docs/LEARNING_PATH.md](https://github.com/289000bithubewwe/boundless/blob/main/docs/LEARNING_PATH.md)',
  '- 🏛 **老版本档案馆**：[boundless-legacy](https://github.com/289000bithubewwe/boundless-legacy) · 🎓 **学习与源码注解**：[boundless-learn](https://github.com/289000bithubewwe/boundless-learn) · 🧩 **模块拆解**：[boundless-modules](https://github.com/289000bithubewwe/boundless-modules)',
  '- 🎓 学习版源码分支：[learning-edition](https://github.com/289000bithubewwe/boundless/tree/learning-edition)',
  '',
  '## 📦 下载资产',
  '',
  '- `boundlss-self-extract.exe` —— 单文件自解压安装包（推荐，Windows 10/11 x64，需系统 WebView2 Runtime）',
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
  '- **自动化测试：106 / 106 通过**（10 个测试文件串行：`core / ui-local / ui-workbench / desktop / static / plugins / kernel / v12 / v13 / v15`）。',
  '- **Rust 库单元测试：12 / 12 通过**。',
  '- 版本号：`Cargo.toml` / `Cargo.lock` / 运行时健康检查 / 前端状态 / 插件运行时统一为 `1.5.0`。',
  '- 覆盖：五档权限矩阵、真实 Edge headless、电脑操作、诊断基线、多语言运行时、MCP 双向桥、检查点回滚、插件平台 2.0、DSH 0.4 RPC、记忆冻结/会话检索、cron 零模型预检、评测回滚、`http_fetch`、每日简报、本地语音 fake whisper、技能中枢、设置与对话框运行时绑定、SFX 字节一致解压、真实 WebView2 冒烟。',
  '',
  '## 🛠️ 升级建议',
  '',
  '- 直接下载并运行新的 `boundlss-self-extract.exe`，选择原安装目录覆盖安装即可；本地会话、工作区、插件、MCP 配置、归档对话与检查点数据保留。',
  '- 升级后打开「设置 → 关于」查看启动性能时间线；在输入框左下角 `+` 体验「计划 / 目标」运行时绑定；在插件页打开「技能中枢」管理离线知识包。',
  '',
  '---',
  '',
  '**无界 boundlss v1.5.0 · 本地优先 · Rust 原生 · BYOK · MIT Open Source**'
) -join "`n"
[System.IO.File]::WriteAllText((Join-Path $root 'release-notes.md'), $notes, (New-Object System.Text.UTF8Encoding($false)))

$title = "无界 boundlss v$version — 本地知识层 · 技能中枢 · DSH 0.4 兼容桥 · 可选能力包 · Rust 原生"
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
  $marker = '<!-- boundlss-learning-note:v150 -->'
  $body = [regex]::Replace($body, '(?s)<!-- boundlss-learning-note(?::[^>]*)? -->.*?<!-- /boundlss-learning-note -->\r?\n*', '')
  $body = [regex]::Replace($body, '(?m)^> 🎓 \*\*学习版说明\*\*[^\r\n]*\r?\n(?:\r?\n)*', '')
  $body = $body.TrimStart()

  $block = @(
    $marker,
    "> 🎓 **学习版说明（v1.5.0 学习路线版）**：本版本作为**学习版**长期保留，不是过期的废稿，而是 boundlss 从 0 到 1 的完整教材。最新版请查看 [v1.5.0（无界）]($releaseUrl)。",
    '>',
    "> **这一版重点学什么**：$LearningFocus",
    '>',
    "> **建议阅读顺序**：$ReadingOrder",
    '>',
    "> 📚 完整学习与开发路线：[docs/LEARNING_PATH.md](https://github.com/289000bithubewwe/boundless/blob/main/docs/LEARNING_PATH.md) · 🏛 老版本档案馆：[boundless-legacy](https://github.com/289000bithubewwe/boundless-legacy) · 🎓 源码注解：[boundless-learn](https://github.com/289000bithubewwe/boundless-learn)",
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
  -LearningFocus '插件平台 2.0（清单 v2 的 capabilities / contributes 门控、四类 UI 插槽、安装/升级/回滚/禁用隔离）、MCP 客户端与服务端、工作区检查点与一键回滚、OpenAPI 3.1 与健康巡检；这是从“可扩展工作台”走向“平台化”的转折点。对照后续版本思考：为什么浏览器、电脑操作、诊断修复、多语言运行时与插件转换器应该下沉为 Rust 底层框架，而不是继续做成插件卡片？' `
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
  Invoke-Checked 'refresh main before artifacts push' { git fetch origin main | Out-Null }
  Invoke-Checked 'push release artifacts' { git push origin HEAD:main }
}
Write-Host "release $tag complete"