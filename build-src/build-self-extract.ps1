# Build a single-file self-extracting boundlss package (Rust x64 native SFX).
param([switch]$SkipDesktopBuild)

$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here
$rustDir = Join-Path $here 'rust'
$appDir = Join-Path $root 'boundlss-desktop'
$outExe = Join-Path $root 'boundlss-self-extract.exe'
. (Join-Path $here 'build-env.ps1')

if (-not $SkipDesktopBuild) {
  $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  if (-not (Test-Path -LiteralPath $psExe)) { $psExe = 'powershell.exe' }
  & $psExe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $here 'build-desktop.ps1')
  if ($LASTEXITCODE -ne 0) { throw 'desktop build failed' }
}

$required = @('boundlss.exe', 'WebView2Loader.dll', 'README.md')
foreach ($name in $required) {
  if (-not (Test-Path -LiteralPath (Join-Path $appDir $name))) {
    throw "desktop payload missing: $name"
  }
}

Write-Output 'packing embedded payload (BLSF)...'
& node (Join-Path $here 'pack-sfx.mjs')
if ($LASTEXITCODE -ne 0) { throw 'payload pack failed' }

$tools = Initialize-RustEnv

Write-Output 'compiling single-file self-extractor (rust x64)...'
Push-Location -LiteralPath $rustDir
try {
  & $tools.Cargo build --release --offline --bin boundlss-self-extract
  if ($LASTEXITCODE -ne 0) { throw 'cargo sfx build failed' }
} finally {
  Pop-Location
}

Copy-Item -LiteralPath (Join-Path $rustDir 'target\release\boundlss-self-extract.exe') -Destination $outExe -Force
$item = Get-Item -LiteralPath $outExe
Write-Output ("built {0}: {1:N0} bytes" -f $item.Name, $item.Length)

$desktopDir = [Environment]::GetFolderPath('DesktopDirectory')
if ([string]::IsNullOrWhiteSpace($desktopDir)) {
  $desktopDir = Join-Path ([Environment]::GetFolderPath('UserProfile')) 'Desktop'
}
if (-not [string]::IsNullOrWhiteSpace($desktopDir) -and (Test-Path -LiteralPath $desktopDir)) {
  $desktopCopy = Join-Path $desktopDir 'boundlss-self-extract.exe'
  Copy-Item -LiteralPath $outExe -Destination $desktopCopy -Force
  Write-Output ("copied to desktop: {0}" -f $desktopCopy)
}