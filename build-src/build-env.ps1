# Shared build environment discovery for boundlss (Windows x64, PowerShell 5.1+ compatible).
# Finds a Rust toolchain (BOUNDLSS_RUST_TC / cargo on PATH / rustup default) and MSVC + Windows SDK.

function Resolve-RustToolchain {
  $candidates = New-Object System.Collections.Generic.List[string]
  if ($env:BOUNDLSS_RUST_TC) { $candidates.Add($env:BOUNDLSS_RUST_TC) }
  $cmd = Get-Command cargo.exe -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) {
    $candidates.Add((Split-Path -Parent (Split-Path -Parent $cmd.Source)))
  }
  if ($env:USERPROFILE) {
    $candidates.Add((Join-Path $env:USERPROFILE '.cargo'))
    $candidates.Add((Join-Path $env:USERPROFILE '.rust-toolchain\active'))
  }
  foreach ($tc in $candidates) {
    if (-not $tc) { continue }
    $cargo = Join-Path $tc 'bin\cargo.exe'
    if (Test-Path -LiteralPath $cargo) {
      return @{ Cargo = $cargo; Toolchain = $tc }
    }
  }
  throw 'Rust toolchain not found. Install Rust from https://rustup.rs or set BOUNDLSS_RUST_TC to a toolchain root containing bin\cargo.exe.'
}

function Resolve-MsvcBase {
  $pf86 = ${env:ProgramFiles(x86)}
  $vswhere = if ($pf86) { Join-Path $pf86 'Microsoft Visual Studio\Installer\vswhere.exe' } else { $null }
  if ($vswhere -and (Test-Path -LiteralPath $vswhere)) {
    $vsPath = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath | Select-Object -First 1
    if ($vsPath) {
      $candidate = Join-Path $vsPath 'VC\Tools\MSVC'
      if (Test-Path -LiteralPath $candidate) { return $candidate }
    }
  }
  $pf = $env:ProgramFiles
  if ($pf) {
    foreach ($edition in @('BuildTools', 'Community', 'Professional', 'Enterprise')) {
      $candidate = Join-Path $pf ("Microsoft Visual Studio\2022\{0}\VC\Tools\MSVC" -f $edition)
      if (Test-Path -LiteralPath $candidate) { return $candidate }
    }
  }
  throw 'MSVC 2022 C++ build tools not found. Install Visual Studio Build Tools with the "Desktop development with C++" workload.'
}

function Initialize-RustEnv {
  $rust = Resolve-RustToolchain
  $tc = $rust.Toolchain
  $cargo = $rust.Cargo

  $msvcBase = Resolve-MsvcBase
  $msvcDir = Get-ChildItem -LiteralPath $msvcBase -Directory | Sort-Object Name -Descending | Select-Object -First 1
  if (-not $msvcDir) { throw "MSVC toolchain not found under $msvcBase" }

  $pf86 = ${env:ProgramFiles(x86)}
  if (-not $pf86) { throw 'ProgramFiles(x86) is not defined on this system.' }
  $sdkRoot = Join-Path $pf86 'Windows Kits\10'
  $libRoot = Join-Path $sdkRoot 'Lib'
  if (-not (Test-Path -LiteralPath $libRoot)) { throw "Windows 10/11 SDK not found under $sdkRoot" }
  $sdkVer = Get-ChildItem -LiteralPath $libRoot -Directory |
    Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'um\x64') } |
    Sort-Object Name -Descending | Select-Object -First 1
  if (-not $sdkVer) { throw "Windows SDK x64 libraries not found under $libRoot" }

  $msvc = $msvcDir.FullName
  $sdkBin = Join-Path $sdkRoot ("bin\{0}\x64" -f $sdkVer.Name)
  $env:Path = "{0}\bin;{1}\bin\Hostx64\x64;{2};{3}" -f $tc, $msvc, $sdkBin, $env:Path
  $env:LIB = "{0}\lib\x64;{1}\Lib\{2}\um\x64;{1}\Lib\{2}\ucrt\x64" -f $msvc, $sdkRoot, $sdkVer.Name
  $env:INCLUDE = "{0}\include;{1}\Include\{2}\um;{1}\Include\{2}\shared;{1}\Include\{2}\ucrt" -f $msvc, $sdkRoot, $sdkVer.Name
  return @{ Cargo = $cargo; Rc = (Join-Path $sdkBin 'rc.exe'); Toolchain = $tc }
}