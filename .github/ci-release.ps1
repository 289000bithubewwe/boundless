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
if (git tag -l $tag) {
  Write-Host "$tag already exists; nothing to publish."
  exit 0
}

Invoke-Checked 'sync main' { git pull --ff-only origin main }
git add -A
if (-not (git diff --cached --quiet)) {
  git commit -m "feat: boundlss $version (plugin platform 2.0, MCP bridge, checkpoints, OpenAPI)"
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

$notes = @(
  '## 无界 boundlss v1.2.0 · 插件平台 2.0',
  '',
  '> 当前最新版本：**无界 boundlss v1.2.0**。v1.1.0 与 v1.0.0 作为**学习版**继续保留在 Releases 中。',
  '',
  '### ✨ 本版重点新功能',
  '',
  '- **插件平台 2.0**：清单 v2 强制能力声明 `capabilities` 与贡献点声明 `contributes`（工具、提示词、钩子、右侧面板、设置项、命令、输入区动作、结果渲染器）；支持右侧面板 Tab、设置页卡片、输入区动作、工具结果自定义渲染四类 UI 插槽；支持安装、升级、失败自动回滚、历史版本回滚、禁用彻底清理；内置插件模板与 3 个官方示例（文本工具、HTTPS 查询、工作区报告生成），预检明确写出「缺什么 / 为什么不能装」。',
  '- **MCP 双向桥（客户端 + 服务端）**：插件页新增「MCP 双向桥」面板，可连接任意 stdio MCP 服务，自动发现工具并以 `mcp.<服务>.<工具>` 注册进 ToolHost，共用五档权限、自动审查 / 审批、任务中心与 JSONL 审计；同时提供本地 JSON-RPC 2.0 服务端 `POST /api/mcp/rpc`（`initialize` / `ping` / `tools/list` / `tools/call`），可被 Claude Desktop、Cline、Codex CLI 等 MCP 客户端调用。',
  '- **工作区检查点与一键回滚**：`fs_write` / `fs_edit` / `fs_delete` 执行前自动创建快照，运行中心任务详情显示「回滚此次修改」；新建文件回滚自动删除，覆盖 / 编辑 / 删除回滚恢复原内容，并写入事件与审计。',
  '- **OpenAPI 3.1 与健康巡检**：`GET /api/openapi.json` 输出完整 OpenAPI 3.1 文档；`GET /api/health` 返回 `edition:"无界"`、`version`、`toolHost:"v2"`、`capabilities`、`endpoints` 等结构化信息。',
  '- **延续 v1.1 能力**：平台工具内核 ToolHost、JobCenter 任务中心、EventBus SSE、运行中心、五档权限矩阵、自动审查与 JSONL 审计、Rust 原生无头浏览器插件、背景调色器联动。',
  '- **保留 DSH / Cordis 兼容**：8 个兼容垫片与 `node:fs` 沙箱继续保留，旧版清单自动进入兼容模式并按能力集授权。',
  '',
  '### 📦 下载资产',
  '',
  '- `boundlss-self-extract.exe` —— 单文件自解压安装包（推荐，Windows 10/11 x64）',
  '- `boundlss-desktop/boundlss.exe` —— 免安装绿色目录主程序',
  '- `SHA256SUMS.txt` —— 资产校验和',
  '',
  '```text',
  'SHA256 (boundlss-self-extract.exe): ' + $sfx,
  'SHA256 (boundlss-desktop/boundlss.exe): ' + $exe,
  '```',
  '',
  '### 🎓 学习版',
  '',
  '- [v1.1.0 学习版](https://github.com/289000bithubewwe/boundlss/releases/tag/v1.1.0)：平台工具内核 · 运行中心 · 自动审查与审计',
  '- [v1.0.0 最老学习版](https://github.com/289000bithubewwe/boundlss/releases/tag/v1.0.0)：Rust x64 原生桌面智能工作台基础版',
  '- [learning-edition 源码分支](https://github.com/289000bithubewwe/boundlss/tree/learning-edition)',
  '',
  '### 🧪 验证',
  '',
  '- 自动化测试：68 / 68 通过（含 MCP 双向桥、检查点回滚、OpenAPI / 健康巡检、插件平台 2.0 与运行中心 UI）',
  '- 完整说明见仓库 [README.md](https://github.com/289000bithubewwe/boundlss#readme)'
) -join "`n"
[System.IO.File]::WriteAllText((Join-Path $root 'release-notes.md'), $notes, (New-Object System.Text.UTF8Encoding($false)))
Invoke-Checked 'create release' {
  gh release create $tag boundlss-self-extract.exe boundlss-desktop/boundlss.exe SHA256SUMS.txt --title "无界 boundlss v$version — 插件平台 2.0 · MCP 双向桥 · 检查点回滚 · OpenAPI" --notes-file release-notes.md --latest
}

$raw = gh release view v1.1.0 --json title,body
if ($LASTEXITCODE -eq 0) {
  $rel = $raw | ConvertFrom-Json
  if ($rel.title -notmatch '学习版') {
    Invoke-Checked 'retitle v1.1.0' { gh release edit v1.1.0 --title 'boundlss v1.1.0 · 学习版 — 平台工具内核 · 运行中心 · 自动审查与审计' }
  }
  if ($rel.body -notmatch '学习版说明') {
    $note = @(
      '> 🎓 **学习版说明**：本版本作为学习版长期保留，适合对照阅读 v1.1 的平台工具内核、运行中心、五档权限与插件插槽实现；最新功能请查看 [v1.2.0（无界）](https://github.com/289000bithubewwe/boundlss/releases/tag/v1.2.0)。',
      '',
      ''
    ) -join "`n"
    [System.IO.File]::WriteAllText((Join-Path $root 'old-v110-notes.md'), ($note + $rel.body), (New-Object System.Text.UTF8Encoding($false)))
    Invoke-Checked 'annotate v1.1.0' { gh release edit v1.1.0 --notes-file old-v110-notes.md }
  }
} else {
  Write-Host 'v1.1.0 release not found; skip'
}

$raw0 = gh release view v1.0.0 --json title,body
if ($LASTEXITCODE -eq 0) {
  $rel0 = $raw0 | ConvertFrom-Json
  if ($rel0.body -notmatch '学习版说明') {
    $note0 = @(
      '> 🎓 **学习版说明**：本版本是最早的 Rust x64 版本，作为学习版长期保留；最新功能请查看 [v1.2.0（无界）](https://github.com/289000bithubewwe/boundlss/releases/tag/v1.2.0)。',
      '',
      ''
    ) -join "`n"
    [System.IO.File]::WriteAllText((Join-Path $root 'old-v100-notes.md'), ($note0 + $rel0.body), (New-Object System.Text.UTF8Encoding($false)))
    Invoke-Checked 'annotate v1.0.0' { gh release edit v1.0.0 --notes-file old-v100-notes.md }
  }
} else {
  Write-Host 'v1.0.0 release not found; skip'
}

git add -A -- boundlss-self-extract.exe boundlss-desktop SHA256SUMS.txt
if (-not (git diff --cached --quiet)) {
  git commit -m "chore(release): sync $version binaries and checksums"
  Invoke-Checked 'sync main before artifacts push' { git pull --rebase origin main }
  Invoke-Checked 'push release artifacts' { git push origin HEAD:main }
}
Write-Host "release $tag complete"