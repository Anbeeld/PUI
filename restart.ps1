# Restart only the installed Pi Web runtime; no package or configuration changes.
[CmdletBinding()]
param()
$ErrorActionPreference = "Stop"
$Stack = Get-Content -Raw (Join-Path $PSScriptRoot "stack.json") | ConvertFrom-Json
. (Join-Path $PSScriptRoot "lib\pui-app-mode.ps1")
. (Join-Path $PSScriptRoot "lib\pui-windows-runtime.ps1")
$lock = Enter-PuiLifecycle restart
try {
  $app = Get-PuiAppMode
  Write-Host "Restarting PUI (active sessions will be interrupted)..."
  Start-PiWebHidden -App $app -Restart
  if (-not (Wait-PiWebHealthy)) { throw "Pi Web did not become healthy after restart at $($Stack.piWeb.url)" }
  Write-Host "PUI restarted and healthy at $($Stack.piWeb.url)"
} finally { Exit-PuiLifecycle $lock }
