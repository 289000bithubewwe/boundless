# Build boundlss desktop app (Rust x64 native + WebView2, no console, no external browser).
# Requirements: Node.js, Rust (MSVC x64 target), Visual Studio 2022 C++ build tools, Windows 10/11 SDK.
# Rust toolchain lookup: BOUNDLSS_RUST_TC env var, then `cargo.exe` on PATH, then default rustup locations.
$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here
$desktop = Join-Path $here 'desktop'
$rustDir = Join-Path $here 'rust'
$out = Join-Path $root 'boundlss-desktop'
$vendor = Join-Path $desktop 'vendor\webview2'
. (Join-Path $here 'build-env.ps1')

function Copy-IfChanged([string]$src, [string]$dest) {
  if (Test-Path -LiteralPath $dest) {
    $h1 = (Get-FileHash -LiteralPath $src -Algorithm SHA256).Hash
    $h2 = (Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash
    if ($h1 -eq $h2) { return $false }
  }
  Copy-Item -LiteralPath $src -Destination $dest -Force
  return $true
}

$tools = Initialize-RustEnv
$loaderDll = Join-Path $vendor 'runtimes\win-x64\native\WebView2Loader.dll'
if (-not (Test-Path -LiteralPath $loaderDll)) {
  throw "WebView2Loader.dll missing under $vendor. Download the Microsoft.Web.WebView2 NuGet package and copy runtimes/win-x64/native/WebView2Loader.dll to build-src/desktop/vendor/webview2/runtimes/win-x64/native/."
}

Write-Output '1/5 building offline knowledge packs...'
& node (Join-Path $here 'build-packs.mjs')
if ($LASTEXITCODE -ne 0) { throw 'packs build failed' }

Write-Output '2/5 building embedded web UI...'
& node (Join-Path $here 'build.mjs')
if ($LASTEXITCODE -ne 0) { throw 'web build failed' }

Write-Output '3/5 compiling native resources (icon + manifest)...'
if (-not (Test-Path -LiteralPath $tools.Rc)) { throw "rc.exe not found: $($tools.Rc)" }
Push-Location -LiteralPath $rustDir
try {
  & $tools.Rc /nologo /fo app.res app.rc
  if ($LASTEXITCODE -ne 0) { throw 'rc resource compile failed' }

  Write-Output '4/5 cargo build --release --offline --bin boundlss (x64)...'
  & $tools.Cargo build --release --offline --bin boundlss
  if ($LASTEXITCODE -ne 0) { throw 'cargo build failed' }
} finally {
  Pop-Location
}

New-Item -ItemType Directory -Force -Path $out | Out-Null
Write-Output '5/5 assembling boundlss-desktop...'
$updatedExe = Copy-IfChanged (Join-Path $rustDir 'target\release\boundlss.exe') (Join-Path $out 'boundlss.exe')
$updatedLoader = Copy-IfChanged $loaderDll (Join-Path $out 'WebView2Loader.dll')
$readme = Join-Path $root 'README.md'
$updatedReadme = $false
if (Test-Path -LiteralPath $readme) { $updatedReadme = Copy-IfChanged $readme (Join-Path $out 'README.md') }
Write-Output ("updated: exe={0} loader={1} readme={2}" -f $updatedExe, $updatedLoader, $updatedReadme)

# Remove legacy C#/.NET runtime files that are no longer part of the Rust desktop bundle.
foreach ($legacy in @('boundlss.exe.config', 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll')) {
  $legacyPath = Join-Path $out $legacy
  if (Test-Path -LiteralPath $legacyPath) { Remove-Item -LiteralPath $legacyPath -Force }
}

Get-ChildItem -LiteralPath $out | Select-Object Name, Length | Format-Table -AutoSize | Out-String -Width 160
$total = (Get-ChildItem -LiteralPath $out | Measure-Object -Property Length -Sum).Sum
Write-Output ("built boundlss-desktop (rust x64): {0:N0} bytes total" -f $total)