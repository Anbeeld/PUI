param([Parameter(Mandatory)][string]$Fixture)
$ErrorActionPreference = "Stop"
if ($Fixture -ne $env:TEMP -or $Fixture -ne $env:USERPROFILE) { throw "Expected isolated profile" }
function Assert-UninstallLock {
  $lock = Get-Content -LiteralPath "$env:TEMP\pui-update.lock" -Raw | ConvertFrom-Json
  if (!$lock.id -or $lock.pid -ne $PID -or $lock.purpose -ne "uninstall") { throw "Invalid uninstall lock" }
}
function node {
  $global:LASTEXITCODE = 0
  if ($args[0] -like "*\pui-app-mode.js") {
    & $env:NODE_BINARY @args
    $global:LASTEXITCODE = $LASTEXITCODE
  } elseif ($args[0] -like "*\pui-web-integration.js" -and $args[1] -eq "remove") {
    Assert-UninstallLock
    Write-Host "LOCKED BRIDGE"
  }
}
function pi { throw "No packages registered" }
function npm {
  Assert-UninstallLock
  $global:LASTEXITCODE = 0
  if ($args[0] -eq "root") { return $env:TEMP }
  Write-Host "LOCKED $args"
  if ($env:FAIL_REMOVE -and $args[2] -eq "@earendil-works/pi-coding-agent") { $global:LASTEXITCODE = 1 }
}
& "$Fixture\uninstall.ps1" -Full
