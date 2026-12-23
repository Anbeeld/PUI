param([string]$RepoRoot, [string]$FixtureRoot, [string]$Failure, [string]$Mode)
$ErrorActionPreference = "Stop"
$env:APPDATA = $FixtureRoot
$env:PI_WEB_SKIP_VERSION_CHECK = "original"
$env:TEMP = $env:TMP = $env:LOCALAPPDATA = $FixtureRoot
$fixtureMode = $Mode
$global:fixtureRunning = $Failure -ne 'stopped'
$global:fixtureLaunched = $false
function Stop-Process { throw "unsafe process stop" }
function Get-CimInstance { throw "restart must delegate process inspection" }
function node {
  if ($args[1] -eq 'get') {
    return ('{"mode":"' + $fixtureMode + '","healthy":true}')
  }
  if ($args[1] -ne 'stop-managed' -or $fixtureMode -eq 'Desktop') { throw 'unexpected updater call' }
  if ($Failure -eq 'stop') { throw 'fixture stop failure' }
  $global:fixtureRunning = $false
  Write-Host 'STOPPED'
}
$global:LASTEXITCODE = 0
function Start-Process {
  param($FilePath, $ArgumentList, $WindowStyle, $ErrorAction, [switch]$PassThru)
  if (!(Test-Path -LiteralPath "$FixtureRoot\pui-update.lock")) { throw 'missing lifecycle lock' }
  if ($fixtureMode -eq 'Desktop') {
    if ($FilePath -ne "$FixtureRoot\Programs\PUI\PUI.exe" -or $ArgumentList -ne '--restart') { throw 'wrong desktop invocation' }
    $global:fixtureLaunched = $true
    Write-Host 'DESKTOP'
    $proc = [pscustomobject]@{ ExitCode = [int]($Failure -eq 'desktop'); Handle = 1 }
    $proc | Add-Member ScriptMethod WaitForExit { return $true }
    return $proc
  }
  if ($Failure -eq 'launch') { throw 'fixture launch failure' }
  if ($global:fixtureRunning) { throw 'launched before shutdown' }
  if ($WindowStyle -ne 'Hidden') { throw 'launch must be hidden' }
  if ($ArgumentList -notlike '*pi-web.cmd*--no-open*') { throw 'wrong launch arguments' }
  if ($env:PI_WEB_SKIP_VERSION_CHECK -ne '1') { throw 'version check not disabled' }
  $global:fixtureLaunched = $true
}
function Invoke-WebRequest {
  if (-not $global:fixtureLaunched) { throw 'not launched' }
  if ($Failure -eq 'health') { throw 'fixture unhealthy' }
  [pscustomobject]@{ StatusCode = 200 }
}
function Invoke-RestMethod { [pscustomobject]@{ runningSessionIds=@(); subagentsActiveSessionIds=@() } }
function Start-Sleep {}
& (Join-Path $RepoRoot 'restart.ps1')
if (-not $global:fixtureLaunched) { throw 'never launched' }
if ($env:PI_WEB_SKIP_VERSION_CHECK -ne 'original') { throw 'environment not restored' }
Write-Output 'VERIFIED'
