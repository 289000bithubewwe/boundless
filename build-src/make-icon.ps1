# Build the boundlss app icon from the selected original artwork.
# - Keeps the full 1536x1536 clean source (no inner downscale/crop loss).
# - Applies an SDF rounded transparent mask so the baked rounded tile has clean transparent corners.
# - Writes full-resolution 1536px boundlss-icon.png master for the app icon.
# - Writes 512x512 RGBA icon.png for the workbench package.
# - Writes multi-size app.ico (16..256) for the desktop executable and window.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$helperCode = @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

public static class BoundlssIcon {
  public static Bitmap RenderRounded(string sourcePath, Rectangle crop, int size, double radiusRatio) {
    using (var src = new Bitmap(sourcePath)) {
      using (var content = new Bitmap(size, size, PixelFormat.Format32bppArgb)) {
        using (var g = Graphics.FromImage(content)) {
          g.Clear(Color.Transparent);
          g.SmoothingMode = SmoothingMode.HighQuality;
          g.InterpolationMode = InterpolationMode.HighQualityBicubic;
          g.PixelOffsetMode = PixelOffsetMode.HighQuality;
          g.CompositingQuality = CompositingQuality.HighQuality;
          g.DrawImage(src, new Rectangle(0, 0, size, size), crop, GraphicsUnit.Pixel);
        }
        var outBmp = new Bitmap(size, size, PixelFormat.Format32bppArgb);
        var rect = new Rectangle(0, 0, size, size);
        var cd = content.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        var od = outBmp.LockBits(rect, ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
        try {
          int stride = cd.Stride;
          int bytes = stride * size;
          byte[] inBuf = new byte[bytes];
          byte[] outBuf = new byte[bytes];
          Marshal.Copy(cd.Scan0, inBuf, 0, bytes);
          double half = size / 2.0;
          double r = size * radiusRatio;
          double inner = half - r;
          const int SS = 8;
          for (int y = 0; y < size; y++) {
            for (int x = 0; x < size; x++) {
              int inside = 0;
              for (int sy = 0; sy < SS; sy++) {
                double py = y + (sy + 0.5) / SS;
                for (int sx = 0; sx < SS; sx++) {
                  double px = x + (sx + 0.5) / SS;
                  double qx = Math.Abs(px - half) - inner;
                  double qy = Math.Abs(py - half) - inner;
                  double ax = Math.Max(qx, 0.0);
                  double ay = Math.Max(qy, 0.0);
                  double dist = Math.Min(Math.Max(qx, qy), 0.0) + Math.Sqrt(ax * ax + ay * ay) - r;
                  if (dist <= 0.0) inside++;
                }
              }
              int i = y * stride + x * 4;
              outBuf[i] = inBuf[i];
              outBuf[i + 1] = inBuf[i + 1];
              outBuf[i + 2] = inBuf[i + 2];
              outBuf[i + 3] = (byte)Math.Round(inBuf[i + 3] * (inside / (double)(SS * SS)));
            }
          }
          Marshal.Copy(outBuf, 0, od.Scan0, bytes);
        } finally {
          content.UnlockBits(cd);
          outBmp.UnlockBits(od);
        }
        return outBmp;
      }
    }
  }
}
'@
$refs = [AppDomain]::CurrentDomain.GetAssemblies() | Where-Object { $_.Location } | ForEach-Object { $_.Location } | Sort-Object -Unique
Add-Type -TypeDefinition $helperCode -ReferencedAssemblies $refs -ErrorAction Stop

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here
$srcPath = Join-Path $here 'desktop\icon-source.png'
$masterPng = Join-Path $root 'boundlss-icon.png'
$workbenchPng = Join-Path $here '..\harness-lite-workbench\com.doubao\assets\icon.png'
$icoPath = Join-Path $here 'desktop\app.ico'
if (-not (Test-Path -LiteralPath $srcPath)) { throw "icon source not found: $srcPath" }

$src = [System.Drawing.Bitmap]::FromFile($srcPath)
try {
  $w = $src.Width
  $h = $src.Height
  # The artwork already fills its canvas edge-to-edge; keep the entire square for maximum pixels.
  $cropSide = [Math]::Min($w, $h)
  $cropRect = New-Object System.Drawing.Rectangle(0, 0, $cropSide, $cropSide)
  # Matches the original artwork's outer rounded-square contour (~305px at 1536px),
  # preserving the tile's natural bevel and shadow instead of clipping its corners.
  $radiusRatio = 0.20

  function New-RoundedTile {
    param([int]$Size)
    # 8x8 subpixel coverage on a rounded-rectangle SDF keeps all four corner arcs smooth at every icon size.
    return [BoundlssIcon]::RenderRounded($srcPath, $cropRect, $Size, $radiusRatio)
  }

  # Full-resolution RGBA master: keeps all 1536x1536 original pixels inside the rounded silhouette.
  $iconMaster = New-RoundedTile -Size $cropSide
  try {
    $iconMaster.Save($masterPng, [System.Drawing.Imaging.ImageFormat]::Png)
  } finally {
    $iconMaster.Dispose()
  }

  function ConvertTo-IcoDib {
    param([System.Drawing.Bitmap]$Bitmap)
    $s = $Bitmap.Width
    $ms = New-Object System.IO.MemoryStream
    $bw = New-Object System.IO.BinaryWriter($ms)
    $xorBytes = $s * $s * 4
    $maskStride = [int]([Math]::Floor(($s + 31) / 32) * 4)
    $maskBytes = $maskStride * $s
    $bw.Write([UInt32]40)
    $bw.Write([Int32]$s)
    $bw.Write([Int32]($s * 2))
    $bw.Write([UInt16]1)
    $bw.Write([UInt16]32)
    $bw.Write([UInt32]0)
    $bw.Write([UInt32]($xorBytes + $maskBytes))
    $bw.Write([Int32]0)
    $bw.Write([Int32]0)
    $bw.Write([UInt32]0)
    $bw.Write([UInt32]0)
    for ($y = $s - 1; $y -ge 0; $y--) {
      for ($x = 0; $x -lt $s; $x++) {
        $c = $Bitmap.GetPixel($x, $y)
        $bw.Write([byte]$c.B)
        $bw.Write([byte]$c.G)
        $bw.Write([byte]$c.R)
        $bw.Write([byte]$c.A)
      }
    }
    for ($y = $s - 1; $y -ge 0; $y--) {
      $row = New-Object byte[] $maskStride
      for ($x = 0; $x -lt $s; $x++) {
        if ($Bitmap.GetPixel($x, $y).A -lt 128) {
          $idx = [int][Math]::Floor($x / 8)
          $row[$idx] = [byte]($row[$idx] -bor (0x80 -shr ($x % 8)))
        }
      }
      $bw.Write($row)
    }
    $bw.Flush()
    $bytes = $ms.ToArray()
    $bw.Dispose()
    $ms.Dispose()
    return $bytes
  }

  # 512x512 RGBA PNG for the workbench package and in-app raster mark.
  $icon512 = New-RoundedTile -Size 512
  try {
    $dir = Split-Path -Parent $workbenchPng
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $icon512.Save($workbenchPng, [System.Drawing.Imaging.ImageFormat]::Png)
  } finally {
    $icon512.Dispose()
  }

  # Small 96px PNG embedded as a data URI for the in-app brand mark.
  $icon96 = New-RoundedTile -Size 96
  try {
    $ms = New-Object System.IO.MemoryStream
    $icon96.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $b64 = [Convert]::ToBase64String($ms.ToArray())
    $ms.Dispose()
    $js = "// Generated by make-icon.ps1. Do not edit by hand.`nexport const BRAND_ICON_DATA_URI = 'data:image/png;base64," + $b64 + "';`n"
    [System.IO.File]::WriteAllText((Join-Path $here 'src\brand-icon.js'), $js, (New-Object System.Text.UTF8Encoding($false)))
  } finally {
    $icon96.Dispose()
  }

  $sizes = @(16, 20, 24, 32, 40, 48, 64, 128, 256)
  $entries = New-Object System.Collections.ArrayList
  foreach ($size in $sizes) {
    $bmp = New-RoundedTile -Size $size
    try {
      if ($size -ge 256) {
        $ms = New-Object System.IO.MemoryStream
        $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $data = $ms.ToArray()
        $ms.Dispose()
      } else {
        $data = ConvertTo-IcoDib -Bitmap $bmp
      }
      [void]$entries.Add([pscustomobject]@{ Size = $size; Data = [byte[]]$data })
    } finally {
      $bmp.Dispose()
    }
  }

  $fs = [System.IO.File]::Create($icoPath)
  $bw = New-Object System.IO.BinaryWriter($fs)
  try {
    $bw.Write([UInt16]0)
    $bw.Write([UInt16]1)
    $bw.Write([UInt16]$entries.Count)
    $offset = 6 + 16 * $entries.Count
    foreach ($e in $entries) {
      $dim = if ($e.Size -ge 256) { 0 } else { [byte]$e.Size }
      $bw.Write([byte]$dim)
      $bw.Write([byte]$dim)
      $bw.Write([byte]0)
      $bw.Write([byte]0)
      $bw.Write([UInt16]1)
      $bw.Write([UInt16]32)
      $bw.Write([UInt32]$e.Data.Length)
      $bw.Write([UInt32]$offset)
      $offset += $e.Data.Length
    }
    foreach ($e in $entries) { $bw.Write($e.Data) }
  } finally {
    $bw.Dispose()
    $fs.Dispose()
  }

  Write-Output ("boundlss-icon.png: {0}x{0} RGBA, {1} bytes" -f $cropSide, (Get-Item -LiteralPath $masterPng).Length)
  Write-Output ("icon.png: {0} bytes" -f (Get-Item -LiteralPath $workbenchPng).Length)
  Write-Output ("app.ico: {0} bytes ({1} sizes)" -f (Get-Item -LiteralPath $icoPath).Length, $entries.Count)
} finally {
  $src.Dispose()
}