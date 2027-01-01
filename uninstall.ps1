$ErrorActionPreference = 'SilentlyContinue'
$TargetDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\quota-auto-resume'

Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" | Where-Object {
  $_.ProcessId -ne $PID -and $_.CommandLine -like '*-File*floating-ball.ps1*'
} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

if (Test-Path $TargetDir) {
  Remove-Item -Path $TargetDir -Recurse -Force
  Write-Host "Removed plugin directory: $TargetDir" -ForegroundColor Green
} else {
  Write-Host "Plugin directory not found: $TargetDir"
}
Write-Host 'Note: saved state under ~/.gemini/antigravity/plugin_data/quota-auto-resume was preserved; delete manually if desired.'
