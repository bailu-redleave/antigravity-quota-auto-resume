$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$Repo = 'bailu-redleave/antigravity-quota-auto-resume'
$TargetDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\quota-auto-resume'

Write-Host 'Installing Antigravity Quota Auto-Resume plugin...' -ForegroundColor Cyan

# Determine if running from a local clone or piped via `irm ... | iex`
$localPlugin = if ($PSScriptRoot) { Join-Path $PSScriptRoot 'plugin' } else { '' }
$tempRoot = $null

try {
  $srcPlugin = $null
  if ($localPlugin -and (Test-Path (Join-Path $localPlugin 'plugin.json'))) {
    $srcPlugin = $localPlugin
    Write-Host "Using local plugin source: $srcPlugin"
  } else {
    $tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("qar-install-" + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null
    $zipPath = Join-Path $tempRoot 'repo.zip'
    $zipUrl = "https://github.com/$Repo/archive/refs/heads/main.zip"
    Write-Host "Downloading $zipUrl ..."
    Invoke-WebRequest -Uri $zipUrl -OutFile $zipPath -UseBasicParsing
    Expand-Archive -Path $zipPath -DestinationPath $tempRoot -Force
    $extracted = Get-ChildItem -Path $tempRoot -Directory | Select-Object -First 1
    $srcPlugin = Join-Path $extracted.FullName 'plugin'
  }

  if (-not (Test-Path (Join-Path $srcPlugin 'plugin.json'))) {
    throw "Plugin manifest not found in $srcPlugin"
  }

  $parentDir = Split-Path $TargetDir -Parent
  if (-not (Test-Path $parentDir)) { New-Item -ItemType Directory -Path $parentDir -Force | Out-Null }
  if (Test-Path $TargetDir) { Remove-Item -Path $TargetDir -Recurse -Force }

  Copy-Item -Path $srcPlugin -Destination $TargetDir -Recurse -Force

  # Ensure UTF-8 BOM on floating-ball.ps1 for Windows PowerShell 5.1
  $ps1 = Join-Path $TargetDir 'sidecars\watcher\floating-ball.ps1'
  if (Test-Path $ps1) {
    $bytes = [System.IO.File]::ReadAllBytes($ps1)
    if (-not ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)) {
      $utf8Bom = New-Object System.Text.UTF8Encoding($true)
      [System.IO.File]::WriteAllText($ps1, [System.Text.Encoding]::UTF8.GetString($bytes), $utf8Bom)
    }
  }

  Write-Host "`nInstalled successfully to: $TargetDir" -ForegroundColor Green
  Write-Host 'Antigravity App will discover the plugin automatically within ~10 seconds (or restart Antigravity App).'
  Write-Host 'On Windows, the desktop floating ball will appear in the bottom-right corner automatically!' -ForegroundColor Cyan
} finally {
  if ($tempRoot -and (Test-Path $tempRoot)) {
    Remove-Item -Path $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
