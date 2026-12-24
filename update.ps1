#requires -Version 5.1
<#
.SYNOPSIS
  PUI updater for native Windows. Preserves architecture; runs smoke suite after.
#>
[CmdletBinding()]
param([switch]$ApplyStaged)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if ($env:PI_CODING_AGENT_DIR) {
  & node (Join-Path $ScriptDir "lib\pui-config.js") assert-default-profile
  if (-not $?) { exit 1 }
}

# npm's bulk-advisory audit POST stalls indefinitely on pi's large package tree;
# every npm child (including the one inside `pi install`) inherits this setting.
$env:npm_config_audit = "false"
$env:npm_config_fund = "false"

function Wait-IfInteractive {
  if ($env:PUI_NONINTERACTIVE) { return }
  try { Write-Host ""; Read-Host -Prompt "Press Enter to close this window" | Out-Null } catch {}
}

# An abort between stopping Pi Web and the restart step must not leave the logon
# registration in place with no Pi Web process behind it.
$piWebStopped = $false
$piWebHealthy = $false
$piWebRecoveryAttempted = $false
$packageSnapshot = $null
$packageCommitted = $false
$deferredIdle = $false
$packagesMutated = $false
$stopPhase = $false
$stagedRun = $false
$stagedLock = $null
$prepared = $null
$app = $null

try {

if (-not $ApplyStaged -and $env:PUI_APPLY_STAGED -ne "1") {
  & node (Join-Path $ScriptDir "lib\pui-updater.js") manual $ScriptDir
  exit $LASTEXITCODE
}
$stagedRun = $true
Remove-Item Env:PUI_REQUIRE_INSTALLED_IDENTITY -ErrorAction SilentlyContinue
function Assert-NoInjectedFailure([string]$Boundary) {
  if ($env:PUI_FAIL_AT -eq $Boundary) { throw "Injected update failure at $Boundary" }
}

function Invoke-PiBounded {
  param([string[]]$PiArgs, [int]$TimeoutMs = 120000)
  # Network-facing `pi` commands spawn npm children that can stall indefinitely
  # on the registry or on Windows file locks. Bound each call and kill the whole
  # pi process tree on timeout so no orphaned npm survives.
  $piCommands = @(Get-Command pi -All -ErrorAction SilentlyContinue)
  if ($piCommands.Count -eq 0) { return @{ exit = 127; out = "pi not found on PATH" } }
  $piSource = $piCommands[0].Source
  foreach ($candidate in $piCommands) {
    if ($candidate.Source -match '\.(cmd|bat|exe)$') { $piSource = $candidate.Source; break }
  }
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  if ($piSource -match '\.ps1$') {
    $psi.FileName = (Join-Path $PSHOME "powershell.exe")
    $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $piSource + '"'
  } else {
    $psi.FileName = $piSource
    $psi.Arguments = ""
  }
  foreach ($arg in $PiArgs) {
    if ($psi.Arguments) { $psi.Arguments += " " }
    if ($arg -match '[\s"]') { $psi.Arguments += '"' + ($arg -replace '"', '') + '"' } else { $psi.Arguments += $arg }
  }
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  $outTask = $null
  $errTask = $null
  try {
    $proc.Start() | Out-Null
    $outTask = $proc.StandardOutput.ReadToEndAsync()
    $errTask = $proc.StandardError.ReadToEndAsync()
    if (-not $proc.WaitForExit($TimeoutMs)) {
      # The process may exit in the race window before taskkill runs; suppress
      # the failure so ErrorActionPreference=Stop cannot abort the lifecycle.
      $killPreference = $ErrorActionPreference
      $ErrorActionPreference = "Continue"
      try { & taskkill /PID $proc.Id /T /F *> $null } catch {}
      $ErrorActionPreference = $killPreference
      $proc.WaitForExit(15000) | Out-Null
      $code = 124
    } else { $code = $proc.ExitCode }
  } finally {
    if ($outTask) { try { $outTask.Wait(15000) | Out-Null } catch {} }
    if ($errTask) { try { $errTask.Wait(15000) | Out-Null } catch {} }
  }
  $out = ""
  if ($outTask -and $outTask.IsCompleted) { $out += $outTask.Result }
  if ($errTask -and $errTask.IsCompleted -and $errTask.Result) { if ($out) { $out += "`n" }; $out += $errTask.Result }
  if ($code -eq 124) { if ($out) { $out += "`n" }; $out += "pi $($PiArgs -join ' ') timed out after $($TimeoutMs / 1000)s" }
  return @{ exit = $code; out = $out }
}

Write-Host "=== PUI update (Windows) ===" -ForegroundColor Cyan

$env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")

$Stack = Get-Content (Join-Path $ScriptDir "stack.json") -Raw | ConvertFrom-Json
. (Join-Path $ScriptDir "lib\pui-app-mode.ps1")
. (Join-Path $ScriptDir "lib\pui-windows-runtime.ps1")
try {
  Assert-PuiWindowsCommands
  foreach ($tool in "Node","npm","Git") { $null = Get-RequiredToolVersion $tool }
} catch { Write-Host "  Update prerequisite failed: $_" -ForegroundColor Red; exit 1 }
$stagedLock = Enter-PuiLifecycle staged
$pkgs = @(& node (Join-Path $ScriptDir "lib\pui-release.js") effective $ScriptDir piPackages)
if ($LASTEXITCODE -ne 0) { exit 1 }
function Expand-Path($p) { if ($p -match '^~') { return (Join-Path $env:USERPROFILE ($p -replace '^~[\\/]?','')) }; return $p }
$Lib = Join-Path $ScriptDir "lib\pui-config.js"
$piAgentDir = Expand-Path $Stack.configPaths.piAgentDir
function Get-PuiInstalledVersion {
  $manifest = Join-Path $piAgentDir "extensions\pui-update\manifest.json"
  if (-not (Test-Path -LiteralPath $manifest)) { return }
  $version = & node -e 'console.log(require(process.argv[1]).readCertifiedManifest(process.argv[2]).puiVersion)' (Join-Path $ScriptDir "lib\pui-updater.js") $manifest
  if ($LASTEXITCODE -ne 0) { throw "Could not verify the installed PUI identity" }
  return $version
}
try { $previousVersion = Get-PuiInstalledVersion }
catch {
  # An interrupted extension replacement must not prevent certified rollback.
  Write-Warning "Previous PUI identity unavailable: $_"
  $previousVersion = $null
}
try {
  $prepared = Prepare-PuiAppMode -Root $ScriptDir -Stack $Stack -Update -PreviousVersion $previousVersion -AllowWebFallback
} catch { Write-Host "  Windows app preflight failed: $_" -ForegroundColor Red; exit 1 }
$previousApp = $prepared.Previous
# A fallback must be able to stop and recover Pi Web without launching the old EXE.
if ($previousApp.Mode -eq "Desktop" -and $prepared.Mode -eq "Web") {
  $previousApp = @{ Mode = "Web"; Autostart = $previousApp.Autostart }
}

# 1. back up files PUI may modify
$mcpNative = Expand-Path $Stack.configPaths.mcpNative
$mcpShared = Expand-Path $Stack.configPaths.mcpShared
$piSettings = Expand-Path $Stack.configPaths.piSettings
$piGoalSettings = Expand-Path $Stack.configPaths.piGoal
$puiSubagentsConfig = Expand-Path $Stack.configPaths.puiSubagents
$puiReasoningSummaries = Expand-Path $Stack.configPaths.puiReasoningSummaries
$puiSessionTitles = Expand-Path $Stack.configPaths.puiSessionTitles
$puiModelPolicy = Expand-Path $Stack.configPaths.puiModelPolicy

& node $Lib "assert-safe-mcp-backup" $mcpNative $mcpShared $piSettings | Out-Null
if ($LASTEXITCODE -ne 0) { exit 1 }
# The installed transaction worker may predate this patch. Keep a target-script
# snapshot so an introducing update can still restore these non-JSON artifacts.
$skillLoaderExtension = Join-Path $ScriptDir "lib\pui-skill-loader-extension.js"
$skillLoaderSnapshot = Join-Path ([System.IO.Path]::GetTempPath()) ("pui-skill-loader-" + [guid]::NewGuid().ToString("N"))
$skillLoaderSnapshotCommitted = $false
New-Item -ItemType Directory -Path $skillLoaderSnapshot -Force | Out-Null
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $skillLoaderExtension snapshot $skillLoaderSnapshot $ScriptDir 2>&1 | Out-Null; $skillLoaderSnapshotExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($skillLoaderSnapshotExit -ne 0) {
  Remove-Item $skillLoaderSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  $skillLoaderSnapshot = $null
  Write-Host "  could not snapshot PUI skill-loader extension; update aborted" -ForegroundColor Red
  exit 1
}
$sessionTitleExtension = Join-Path $ScriptDir "lib\pui-session-title-extension.js"
$sessionTitleSnapshot = Join-Path ([System.IO.Path]::GetTempPath()) ("pui-session-title-" + [guid]::NewGuid().ToString("N"))
$sessionTitleSnapshotCommitted = $false
New-Item -ItemType Directory -Path $sessionTitleSnapshot -Force | Out-Null
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $sessionTitleExtension snapshot $sessionTitleSnapshot $ScriptDir 2>&1 | Out-Null; $sessionTitleSnapshotExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($sessionTitleSnapshotExit -ne 0) {
  Remove-Item $skillLoaderSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $sessionTitleSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  $skillLoaderSnapshot = $null
  $sessionTitleSnapshot = $null
  Write-Host "  could not snapshot PUI session-title extension; update aborted" -ForegroundColor Red
  exit 1
}
$sessionCommunicationExtension = Join-Path $ScriptDir "lib\pui-session-communication-extension.js"
$sessionCommunicationSnapshot = Join-Path ([System.IO.Path]::GetTempPath()) ("pui-session-communication-" + [guid]::NewGuid().ToString("N"))
$sessionCommunicationSnapshotCommitted = $false
New-Item -ItemType Directory -Path $sessionCommunicationSnapshot -Force | Out-Null
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $sessionCommunicationExtension snapshot $sessionCommunicationSnapshot $ScriptDir 2>&1 | Out-Null; $sessionCommunicationSnapshotExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($sessionCommunicationSnapshotExit -ne 0) {
  Remove-Item $skillLoaderSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $sessionTitleSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $sessionCommunicationSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  $skillLoaderSnapshot = $null
  $sessionTitleSnapshot = $null
  $sessionCommunicationSnapshot = $null
  Write-Host "  could not snapshot PUI session communication extension; update aborted" -ForegroundColor Red
  exit 1
}
$modelCatalogExtension = Join-Path $ScriptDir "lib\pui-model-catalog-extension.js"
$modelCatalogSnapshot = Join-Path ([System.IO.Path]::GetTempPath()) ("pui-model-catalog-" + [guid]::NewGuid().ToString("N"))
$modelCatalogSnapshotCommitted = $false
New-Item -ItemType Directory -Path $modelCatalogSnapshot -Force | Out-Null
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $modelCatalogExtension snapshot $modelCatalogSnapshot $ScriptDir 2>&1 | Out-Null; $modelCatalogSnapshotExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($modelCatalogSnapshotExit -ne 0) {
  foreach ($snapshot in @($skillLoaderSnapshot, $sessionTitleSnapshot, $sessionCommunicationSnapshot, $modelCatalogSnapshot)) { if ($snapshot) { Remove-Item $snapshot -Recurse -Force -ErrorAction SilentlyContinue } }
  $skillLoaderSnapshot = $null
  $sessionTitleSnapshot = $null
  $sessionCommunicationSnapshot = $null
  $modelCatalogSnapshot = $null
  Write-Host "  could not snapshot PUI model catalog extension; update aborted" -ForegroundColor Red
  exit 1
}
$modelPolicyExtension = Join-Path $ScriptDir "lib\pui-model-policy-extension.js"
$modelPolicySnapshot = Join-Path ([System.IO.Path]::GetTempPath()) ("pui-model-policy-" + [guid]::NewGuid().ToString("N"))
$modelPolicySnapshotCommitted = $false
New-Item -ItemType Directory -Path $modelPolicySnapshot -Force | Out-Null
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $modelPolicyExtension snapshot $modelPolicySnapshot $ScriptDir 2>&1 | Out-Null; $modelPolicySnapshotExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($modelPolicySnapshotExit -ne 0) {
  foreach ($snapshot in @($skillLoaderSnapshot, $sessionTitleSnapshot, $sessionCommunicationSnapshot, $modelCatalogSnapshot, $modelPolicySnapshot)) { if ($snapshot) { Remove-Item $snapshot -Recurse -Force -ErrorAction SilentlyContinue } }
  Write-Host "  could not snapshot PUI model policy extension; update aborted" -ForegroundColor Red
  exit 1
}
$backgroundPatch = Join-Path $ScriptDir "lib\pui-background-tasks-patch.js"
$backgroundSnapshot = Join-Path ([System.IO.Path]::GetTempPath()) ("pui-background-task-" + [guid]::NewGuid().ToString("N"))
$backgroundPatchCommitted = $false
New-Item -ItemType Directory -Path $backgroundSnapshot -Force | Out-Null
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $backgroundPatch snapshot $backgroundSnapshot 2>&1 | Out-Null; $backgroundSnapshotExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($backgroundSnapshotExit -ne 0) {
  Remove-Item $backgroundSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $skillLoaderSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $sessionTitleSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $sessionCommunicationSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $modelCatalogSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $modelPolicySnapshot -Recurse -Force -ErrorAction SilentlyContinue
  $backgroundSnapshot = $null
  $skillLoaderSnapshot = $null
  $sessionTitleSnapshot = $null
  $sessionCommunicationSnapshot = $null
  $modelCatalogSnapshot = $null
  $modelPolicySnapshot = $null
  Write-Host "  could not snapshot pi-background-tasks compatibility artifacts; update aborted" -ForegroundColor Red
  exit 1
}
$subagentsPatch = Join-Path $ScriptDir "lib\pui-subagents-patch.js"
$subagentsSnapshot = Join-Path ([System.IO.Path]::GetTempPath()) ("pui-subagents-" + [guid]::NewGuid().ToString("N"))
$subagentsPatchCommitted = $false
New-Item -ItemType Directory -Path $subagentsSnapshot -Force | Out-Null
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $subagentsPatch snapshot $subagentsSnapshot 2>&1 | Out-Null; $subagentsSnapshotExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($subagentsSnapshotExit -ne 0) {
  Remove-Item $backgroundSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $subagentsSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $skillLoaderSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $sessionTitleSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $sessionCommunicationSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $modelCatalogSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $modelPolicySnapshot -Recurse -Force -ErrorAction SilentlyContinue
  $backgroundSnapshot = $null
  $subagentsSnapshot = $null
  $sessionTitleSnapshot = $null
  $sessionCommunicationSnapshot = $null
  $modelCatalogSnapshot = $null
  $modelPolicySnapshot = $null
  Write-Host "  could not snapshot pi-subagents prompt artifacts; update aborted" -ForegroundColor Red
  exit 1
}
$globalRoot = & npm root -g
$reasoningPatch = Join-Path $ScriptDir "lib\pui-reasoning-summary-patch.js"
$reasoningSnapshot = Join-Path ([System.IO.Path]::GetTempPath()) ("pui-reasoning-summary-" + [guid]::NewGuid().ToString("N"))
$reasoningPatchCommitted = $false
$reasoningPiWebRoot = Join-Path (Join-Path $globalRoot "@agegr") "pi-web"
$sessionCommunicationPatchSnapshotScript = Join-Path $ScriptDir "lib\pui-session-communication-patch.js"
$sessionCommunicationPatchSnapshot = Join-Path ([System.IO.Path]::GetTempPath()) ("pui-session-broker-" + [guid]::NewGuid().ToString("N"))
$sessionCommunicationPatchCommitted = $false
New-Item -ItemType Directory -Path $sessionCommunicationPatchSnapshot -Force | Out-Null
$reasoningStandaloneRoot = Join-Path $globalRoot "@earendil-works\pi-coding-agent"
New-Item -ItemType Directory -Path $reasoningSnapshot -Force | Out-Null
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $reasoningPatch snapshot $reasoningSnapshot $ScriptDir $reasoningPiWebRoot $reasoningStandaloneRoot 2>&1 | Out-Null; $reasoningSnapshotExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $sessionCommunicationPatchSnapshotScript snapshot $sessionCommunicationPatchSnapshot $reasoningPiWebRoot 2>&1 | Out-Null; $sessionCommunicationPatchSnapshotExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($sessionCommunicationPatchSnapshotExit -ne 0) {
  foreach ($snapshot in @($backgroundSnapshot, $subagentsSnapshot, $reasoningSnapshot, $skillLoaderSnapshot, $sessionTitleSnapshot, $sessionCommunicationSnapshot, $modelCatalogSnapshot, $modelPolicySnapshot, $sessionCommunicationPatchSnapshot)) { if ($snapshot) { Remove-Item $snapshot -Recurse -Force -ErrorAction SilentlyContinue } }
  Write-Host "  could not snapshot Pi Web session communication artifacts; update aborted" -ForegroundColor Red
  exit 1
}
if ($reasoningSnapshotExit -ne 0) {
  Remove-Item $backgroundSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $subagentsSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $reasoningSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $skillLoaderSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $sessionTitleSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $sessionCommunicationSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $modelCatalogSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $modelPolicySnapshot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $sessionCommunicationPatchSnapshot -Recurse -Force -ErrorAction SilentlyContinue
  $backgroundSnapshot = $null
  $subagentsSnapshot = $null
  $reasoningSnapshot = $null
  $skillLoaderSnapshot = $null
  $sessionTitleSnapshot = $null
  $sessionCommunicationSnapshot = $null
  $modelCatalogSnapshot = $null
  $modelPolicySnapshot = $null
  $sessionCommunicationPatchSnapshot = $null
  Write-Host "  could not snapshot Responses reasoning-summary artifacts; update aborted" -ForegroundColor Red
  exit 1
}

$webAccessPatch = Join-Path $ScriptDir "lib\pui-web-access-patch.js"
$webAccessSnapshot = Join-Path ([System.IO.Path]::GetTempPath()) ("pui-web-access-" + [guid]::NewGuid().ToString("N"))
$webAccessPatchCommitted = $false
New-Item -ItemType Directory -Path $webAccessSnapshot -Force | Out-Null
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $webAccessPatch snapshot $webAccessSnapshot 2>&1 | Out-Null; $webAccessSnapshotExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($webAccessSnapshotExit -ne 0) {
  foreach ($snapshot in @($webAccessSnapshot, $backgroundSnapshot, $subagentsSnapshot, $reasoningSnapshot, $skillLoaderSnapshot, $sessionTitleSnapshot, $sessionCommunicationSnapshot, $modelCatalogSnapshot, $modelPolicySnapshot, $sessionCommunicationPatchSnapshot)) { if ($snapshot) { Remove-Item $snapshot -Recurse -Force -ErrorAction SilentlyContinue } }
  Write-Host "  could not snapshot pi-web-access compatibility artifacts; update aborted" -ForegroundColor Red
  exit 1
}

$packageDir = Join-Path ([System.IO.Path]::GetTempPath()) ("pui-packages-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $packageDir | Out-Null
$packageSnapshot = $packageDir
$backupFiles = @()
function Backup-PuiConfig($f) {
  if (-not (Test-Path -LiteralPath $f)) { return }
  $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
  try {
    $bkOutput = & node $Lib "backup" $f 2>&1
    $bkExit = $LASTEXITCODE
  } finally { $ErrorActionPreference = $prev }
  if ($bkExit -ne 0) { Write-Host "  backup failed: $f — $($bkOutput -join ' ')" -ForegroundColor Red; exit 1 }
  $bk = ($bkOutput | Select-Object -Last 1).ToString().Trim()
  Write-Host "  backed up: $bk"
  $script:backupFiles += $bk
}
foreach ($f in @($mcpNative, $mcpShared, $piSettings, $piGoalSettings, $puiSubagentsConfig, $puiReasoningSummaries, $puiSessionTitles, $puiModelPolicy)) {
  Backup-PuiConfig $f
}
& node $Lib "preflight-mcp" $mcpNative $mcpShared $piSettings | Out-Null
if ($LASTEXITCODE -ne 0) { exit 1 }
if (Test-Path $puiReasoningSummaries) {
  $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
  try { & node $Lib "validate-reasoning-summary-modes" $puiReasoningSummaries 2>&1 | Out-Null; $reasoningSummaryPreflightExit = $LASTEXITCODE }
  finally { $ErrorActionPreference = $prev }
  if ($reasoningSummaryPreflightExit -ne 0) {
    Write-Host "  invalid reasoning-summary configuration backed up and left unchanged: $puiReasoningSummaries" -ForegroundColor Red
    exit 1
  }
}
if (Test-Path $puiSessionTitles) {
  $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
  try { & node $Lib "validate-session-titles" $puiSessionTitles 2>&1 | Out-Null; $sessionTitlePreflightExit = $LASTEXITCODE }
  finally { $ErrorActionPreference = $prev }
  if ($sessionTitlePreflightExit -ne 0) {
    Write-Host "  invalid session-title configuration backed up and left unchanged: $puiSessionTitles" -ForegroundColor Red
    exit 1
  }
}
if (Test-Path $puiModelPolicy) {
  $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
  try { & node $Lib "validate-model-policy" $puiModelPolicy 2>&1 | Out-Null; $modelPolicyPreflightExit = $LASTEXITCODE }
  finally { $ErrorActionPreference = $prev }
  if ($modelPolicyPreflightExit -ne 0) {
    Write-Host "  invalid model-policy configuration backed up and left unchanged: $puiModelPolicy" -ForegroundColor Red
    exit 1
  }
}

# 2. update pi-web
function Assert-PuiBridgeVersion([string]$Version) {
  $bridge = Invoke-RestMethod "$($Stack.piWeb.url)/api/app-update?identity=1" -TimeoutSec 10 -MaximumRedirection 0 -ErrorAction Stop
  if (-not $Version -or $bridge.currentVersion -isnot [string] -or $bridge.currentVersion -cne $Version) {
    throw "Pi Web bridge did not report the installed PUI version $Version"
  }
}

function Restore-PiWebAfterInterruptedUpdate {
  # Once per update: put Pi Web back when this run stopped it and never reached
  # a healthy restart.
  if (-not $piWebStopped -or $piWebHealthy -or $piWebRecoveryAttempted) { return $true }
  $script:piWebRecoveryAttempted = $true
  Write-Host "  restoring Pi Web after it was stopped for the update..." -ForegroundColor Yellow
  try {
    if ($stagedLock -and $app) {
      $recoveredApp = Get-PuiAppMode -Preflight -Mode $prepared.Mode
      if ($recoveredApp.Mode -cne $prepared.Previous.Mode -or $recoveredApp.Autostart -ne $prepared.Previous.Autostart) {
        throw "Could not confirm the previous Windows app mode and startup registration"
      }
      if ($previousApp.Mode -eq "Desktop") { $previousApp = $recoveredApp }
    }
    Start-PiWebHidden -App $previousApp -Reuse
    if (-not (Wait-PiWebHealthy)) { throw "Pi Web did not answer at $($Stack.piWeb.url) within 60s" }
    if ($stagedLock) {
      if (-not $previousVersion -or (Get-PuiInstalledVersion) -cne $previousVersion) {
        throw "Could not confirm the previous PUI identity. Direct staged apply cannot restore a certified release."
      }
      # Older bridges have no offline identity endpoint.
      if ([version]$previousVersion -ge [version]"1.5.0") { Assert-PuiBridgeVersion $previousVersion }
      else { Write-Warning "Only the local manifest could be verified for the legacy bridge." }
    }
    $script:piWebHealthy = $true
    Write-Host "  Pi Web is healthy again at $($Stack.piWeb.url)" -ForegroundColor Yellow
    return $true
  } catch {
    Write-Host "  Pi Web recovery validation failed: $_" -ForegroundColor Red
    return $false
  }
}

Remove-Item Env:PUI_REQUIRE_INSTALLED_IDENTITY -ErrorAction SilentlyContinue
do {
  while ($true) {
    & node (Join-Path $ScriptDir "lib\pui-updater.js") standalone-busy
    if ($LASTEXITCODE -eq 75) {
      if (-not $stopPhase -and $env:PUI_CAN_DEFER_IDLE -eq "1") {
        $deferredIdle = $true
        Write-Host "  standalone Pi became active; update deferred without stopping it" -ForegroundColor Yellow
        exit 75
      }
      Start-Sleep -Seconds 2
      continue
    }
    if ($LASTEXITCODE -ne 0) { Write-Host "  could not verify standalone Pi idle state" -ForegroundColor Red; exit 1 }
    if (@(Get-PiWebPid).Count -eq 0) { break }
    try { $runningState = Invoke-RestMethod "$($Stack.piWeb.url)/api/agent/running" -TimeoutSec 3 -ErrorAction Stop }
    catch { Write-Host "  could not verify Pi Web idle state; update aborted" -ForegroundColor Red; exit 1 }
    if ($null -eq $runningState) { Write-Host "  Pi Web returned an invalid activity response; update aborted" -ForegroundColor Red; exit 1 }
    $activeChildren = $runningState.subagentsActiveSessionIds
    if (-not $runningState.PSObject.Properties['subagentsActiveSessionIds']) {
      $installedWeb = Join-Path (& npm root -g) "@agegr\pi-web\package.json"
      if (Test-Path -LiteralPath $installedWeb) {
        try { if ((Get-Content -LiteralPath $installedWeb -Raw | ConvertFrom-Json).version -eq "0.8.11") { $activeChildren = @() } } catch {}
      }
    }
    if ($runningState.runningSessionIds -isnot [array] -or $activeChildren -isnot [array]) { Write-Host "  Pi Web returned an invalid activity response; update aborted" -ForegroundColor Red; exit 1 }
    if ($runningState.runningSessionIds.Count -eq 0 -and $activeChildren.Count -eq 0) { break }
    if (-not $stopPhase -and $env:PUI_CAN_DEFER_IDLE -eq "1") {
      $deferredIdle = $true
      Write-Host "  active Pi Web sessions appeared; update deferred without stopping them" -ForegroundColor Yellow
      exit 75
    }
    # Legacy transaction workers interpret every failed script as a rollback.
    Start-Sleep -Seconds 2
  }
  $piWebStopped = @(Get-PiWebPid).Count -gt 0 -or $piWebStopped -or $previousApp.Autostart
  Write-Host "  stopping running pi-web if present..."
  $busy = $false
  $priorStop = $stopPhase
  $stopPhase = $true
  Stop-PuiBackend $previousApp -Busy ([ref]$busy)
  if ($busy) {
    $stopPhase = $priorStop
    if (-not $stopPhase -and $env:PUI_CAN_DEFER_IDLE -eq "1") {
      $deferredIdle = $true
      Write-Host "  active Pi Web sessions appeared; update deferred without stopping them" -ForegroundColor Yellow
      exit 75
    }
    Start-Sleep -Seconds 2
    continue
  }
  if (-not (Wait-PiWebStopped)) {
    Write-Host "  could not stop Pi Web before package mutation; update aborted" -ForegroundColor Red
    exit 1
  }

  # The identity requirement belongs to the detached worker running the installed
  # extension; a staged release tree has no certified lib/manifest.json beside it.
  Remove-Item Env:PUI_REQUIRE_INSTALLED_IDENTITY -ErrorAction SilentlyContinue
  # After shutdown an exit would trigger rollback against the active session.
  while ($true) {
    & node (Join-Path $ScriptDir "lib\pui-updater.js") standalone-busy
    if ($LASTEXITCODE -eq 0) { break }
    if ($LASTEXITCODE -ne 75) { Write-Host "  could not verify standalone Pi idle state" -ForegroundColor Red; exit 1 }
    Start-Sleep -Seconds 2
  }
  # Repeat the full idle check if Web returned during the standalone wait.
} while ($busy -or @(Get-PiWebPid).Count -gt 0)

# Settings may have changed during either idle wait, including post-stop retries.
& node $Lib "preflight-mcp" $mcpNative $mcpShared $piSettings | Out-Null
if ($LASTEXITCODE -ne 0) { exit 1 }
$piWebAccess = [string](& node $Lib "resolve-web-config-path" ([string]$Stack.configPaths.piWebAccess) ([string]$Stack.configPaths.piAgentDir))
if ($LASTEXITCODE -ne 0 -or -not $piWebAccess) { Write-Host "  web config path resolution failed" -ForegroundColor Red; exit 1 }
$askUserConfig = [string](& node $Lib "resolve-config-path" ([string]$Stack.configPaths.askUserQuestion) ([string]$Stack.askUserQuestion.configRelativePath))
if ($LASTEXITCODE -ne 0 -or -not $askUserConfig) { Write-Host "  ask-user-question config path resolution failed" -ForegroundColor Red; exit 1 }
Backup-PuiConfig $piWebAccess
Backup-PuiConfig $askUserConfig
& node $Lib "validate" $piWebAccess *> $null
if ($LASTEXITCODE -ne 0) { Write-Host "  invalid web configuration left unchanged: $piWebAccess" -ForegroundColor Red; exit 1 }
& node $Lib "validate" $askUserConfig *> $null
if ($LASTEXITCODE -ne 0) { Write-Host "  invalid ask-user-question configuration left unchanged: $askUserConfig" -ForegroundColor Red; exit 1 }
$previousWebPath = $env:PUI_SNAPSHOT_WEB_PATH
$previousAskPath = $env:PUI_SNAPSHOT_ASK_PATH
try {
  $env:PUI_SNAPSHOT_WEB_PATH = $piWebAccess
  $env:PUI_SNAPSHOT_ASK_PATH = $askUserConfig
  & node (Join-Path $ScriptDir "lib\pui-updater.js") snapshot-packages $packageDir
  if ($LASTEXITCODE -ne 0) { throw "Could not snapshot package artifacts" }
} finally {
  $env:PUI_SNAPSHOT_WEB_PATH = $previousWebPath
  $env:PUI_SNAPSHOT_ASK_PATH = $previousAskPath
}
Remove-Item Env:PUI_CONFIG_SNAPSHOT -ErrorAction SilentlyContinue
$packagesMutated = $true
Write-Host "  updating @agegr/pi-web..."
$piWebSpec = "$($Stack.upstream.gui.npm)@$($Stack.upstream.gui.version)"
$npmExit = 1
$npmErr = ""
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try {
  # npm may report EBUSY briefly after Pi Web stops while Windows releases the directory lock; retry.
  for ($attempt = 1; $attempt -le 5 -and $npmExit -ne 0; $attempt += 1) {
    if ($attempt -gt 1) { Write-Host "  retrying pi-web install (attempt $attempt)..." -ForegroundColor Yellow; Start-Sleep -Seconds 2 }
    $npmErr = (& npm install -g --ignore-scripts $piWebSpec 2>&1 | Out-String)
    $npmExit = $LASTEXITCODE
  }
} finally { $ErrorActionPreference = $prev }
if ($npmExit -ne 0) {
  Write-Host "  pi-web update failed" -ForegroundColor Red
  Write-Host $npmErr -ForegroundColor DarkGray
  exit 1
}

# 3. resolve pi version used by newly installed pi-web
$piWebCodingAgentVer = [string]$Stack.upstream.agentRuntime.version
if ($piWebCodingAgentVer) { Write-Host "  pi-web uses pi-coding-agent $piWebCodingAgentVer" }

# 4. install standalone pi at matching version (only when misaligned)
$env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
$piCur = $null
if (Get-Command pi -ErrorAction SilentlyContinue) { $piCur = ((& pi --version 2>$null) -replace '[^0-9.]','') }
if ($piWebCodingAgentVer -and $piCur -ne $piWebCodingAgentVer) {
  Write-Host "  aligning standalone pi to $piWebCodingAgentVer..."
  $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
  try {
    & npm install -g --ignore-scripts "$($Stack.upstream.agentRuntime.npm)@$piWebCodingAgentVer" 2>&1 | Out-Null
    $npmExit2 = $LASTEXITCODE
  } finally { $ErrorActionPreference = $prev }
  if ($npmExit2 -ne 0) { Write-Host "  pi update failed" -ForegroundColor Red; exit 1 }
} elseif (-not $piWebCodingAgentVer) {
  Write-Host "  could not resolve pi-web coding-agent version; standalone pi left unchanged"
} else {
  Write-Host "  standalone pi already at $piWebCodingAgentVer"
}

# Apply the temporary exact-version Pi virtual compaction steering patch before any
# restart. This is fatal: an unpatched PUI Pi Web is unsupported.
$globalRoot = & npm root -g
$piWebPkgRoot = Join-Path (Join-Path $globalRoot "@agegr") "pi-web"
$backportScript = Join-Path $ScriptDir "lib\pui-pi-8782-backport.js"
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $backportScript apply $ScriptDir $piWebPkgRoot 2>&1 | Out-Null; $backportExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($backportExit -ne 0) { Write-Host "  Pi virtual compaction steering patch could not be applied; update aborted" -ForegroundColor Red; exit 1 }
Assert-NoInjectedFailure "pi-8782-backport"
Write-Host "  Pi virtual compaction steering patch applied to Pi Web runtime"

$standalonePiRoot = Join-Path $globalRoot "@earendil-works\pi-coding-agent"
$reasoningPatchScript = Join-Path $ScriptDir "lib\pui-reasoning-summary-patch.js"
$integrationScript = Join-Path $ScriptDir "lib\pui-web-integration.js"
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $reasoningPatchScript migrate-legacy $ScriptDir $piWebPkgRoot $standalonePiRoot 2>&1 | Out-Null; $reasoningMigrationExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($reasoningMigrationExit -ne 0) { Write-Host "  previous reasoning-summary ownership could not be migrated; update aborted" -ForegroundColor Red; exit 1 }

# Re-apply PUI icon override (npm update overwrites the package files).
$puiIconsDir = Join-Path $ScriptDir "assets\icons"
if (Test-Path $puiIconsDir) {
  try {
    $piWebIconsDir = Join-Path $piWebPkgRoot "public\icons"
    if (Test-Path $piWebIconsDir) {
      Write-Host "  re-applying complete PUI icon set..."
      $iconsScript = Join-Path $ScriptDir "lib\pui-icons.js"
      $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
      try {
        & node $iconsScript apply $puiIconsDir $piWebPkgRoot 2>&1 | ForEach-Object { Write-Host "    $_" }
        $iconsExit = $LASTEXITCODE
      } finally { $ErrorActionPreference = $prev }
      if ($iconsExit -ne 0) { throw "icon helper exited $iconsExit" }
      # Apply only top-level text branding. The shared helper handles each
      # Next.js serialization shape and leaves Pi Web component references intact.
      $brandingScript = Join-Path $ScriptDir "lib\pui-branding.js"
      $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
      try {
        & node $brandingScript apply $piWebPkgRoot 2>&1 | ForEach-Object { Write-Host "    $_" }
        $brandingExit = $LASTEXITCODE
      } finally { $ErrorActionPreference = $prev }
      if ($brandingExit -ne 0) { throw "text branding helper exited $brandingExit" }
      & node $integrationScript apply $ScriptDir $piWebPkgRoot 2>&1 | ForEach-Object { Write-Host "    $_" }
      if ($LASTEXITCODE -ne 0) { throw "Pi Web update integration failed" }
      Assert-NoInjectedFailure "pi-web-integration"
    } else { throw "Pi Web icon directory missing" }
  } catch {
    Write-Host "  PUI branding/icon override failed: $_" -ForegroundColor Red
    exit 1
  }
} else {
  Write-Host "  PUI icon directory missing: $puiIconsDir" -ForegroundColor Red
  exit 1
}

# Apply after branding because both transforms own Pi Web page bundles.
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $reasoningPatchScript apply $ScriptDir $piWebPkgRoot $standalonePiRoot 2>&1 | Out-Null; $reasoningPatchExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($reasoningPatchExit -ne 0) { Write-Host "  reasoning-summary compatibility patch could not be applied; update aborted" -ForegroundColor Red; exit 1 }
Assert-NoInjectedFailure "reasoning-summary-patch"
Write-Host "  Responses reasoning-summary display patch applied to Pi Web and standalone Pi"
$sessionCommunicationPatch = Join-Path $ScriptDir "lib\pui-session-communication-patch.js"
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $sessionCommunicationPatch apply $ScriptDir $piWebPkgRoot 2>&1 | Out-Null; $sessionCommunicationPatchExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($sessionCommunicationPatchExit -ne 0) { Write-Host "  Pi Web session communication broker patch could not be applied; update aborted" -ForegroundColor Red; exit 1 }
Assert-NoInjectedFailure "session-communication-patch"
Write-Host "  Pi Web session communication broker patch applied"
& node $integrationScript finalize $ScriptDir $piWebPkgRoot 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "  Pi Web update integration finalization failed; update aborted" -ForegroundColor Red; exit 1 }

# 5. reconcile the exact PUI-managed extension set.
$installedPackages = @()
if (Test-Path $piSettings) {
  try {
    $settingsPackages = (Get-Content $piSettings -Raw | ConvertFrom-Json).packages
    if ($settingsPackages) { $installedPackages = @($settingsPackages) }
  } catch { Write-Host "  could not read Pi package settings: $_" -ForegroundColor Red; exit 1 }
}
function Test-ManagedPackageInstalled($spec, $packages) {
  return [bool]($packages | Where-Object {
    $_ -is [string] -and ($_ -eq $spec -or $_.StartsWith("$spec@"))
  } | Select-Object -First 1)
}
foreach ($spec in @($Stack.retiredPiPackages)) {
  if (Test-ManagedPackageInstalled $spec $installedPackages) {
    Write-Host "  retiring $spec..."
    $piRemove = Invoke-PiBounded -PiArgs @("remove", $spec)
    if ($piRemove.out) { $piRemove.out -split "`r?`n" | ForEach-Object { if ($_) { Write-Host "    $_" } } }
    $piExit = $piRemove.exit
    if ($piExit -ne 0) { Write-Host "  failed to retire $spec" -ForegroundColor Red; exit 1 }
  }
}
foreach ($spec in $pkgs) {
  Write-Host "  reconciling managed extension $spec..."
  $piInstall = Invoke-PiBounded -PiArgs @("install", $spec)
  if ($piInstall.exit -ne 0) {
    if ($piInstall.out) { $piInstall.out -split "`r?`n" | ForEach-Object { if ($_) { Write-Host "    $_" } } }
    Write-Host "  failed to install $spec" -ForegroundColor Red
    exit 1
  }
  Write-Host "    reconciled managed extension $spec"
  & node (Join-Path $ScriptDir "lib\pui-config.js") set-package $piSettings $spec | Out-Null
  if ($LASTEXITCODE -ne 0) { Write-Host "  failed to set exact managed pin for $spec" -ForegroundColor Red; exit 1 }
}
Assert-NoInjectedFailure "package-reconciliation"

$askGuidance = $Stack.askUserQuestion.guidance | ConvertTo-Json -Depth 10 -Compress
$askGuidanceFile = [System.IO.Path]::GetTempFileName()
try {
  [System.IO.File]::WriteAllText($askGuidanceFile, $askGuidance, [System.Text.UTF8Encoding]::new($false))
  $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
  try { & node $Lib "set-owned-fields" $askUserConfig "guidance" "@$askGuidanceFile" 2>&1 | Out-Null; $askGuidanceExit = $LASTEXITCODE }
  finally { $ErrorActionPreference = $prev }
} finally { Remove-Item $askGuidanceFile -Force -ErrorAction SilentlyContinue }
if ($askGuidanceExit -ne 0) { Write-Host "  ask-user-question guidance reconciliation failed" -ForegroundColor Red; exit 1 }
Write-Host "  ask-user-question guidance reconciled"

$reasoningSummaryDefaults = $Stack.reasoningSummaries.modelModes | ConvertTo-Json -Depth 10 -Compress
$reasoningSummaryDefaultsFile = [System.IO.Path]::GetTempFileName()
try {
  [System.IO.File]::WriteAllText($reasoningSummaryDefaultsFile, $reasoningSummaryDefaults, [System.Text.UTF8Encoding]::new($false))
  $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
  try { & node $Lib "ensure-reasoning-summary-modes" $puiReasoningSummaries "@$reasoningSummaryDefaultsFile" 2>&1 | Out-Null; $reasoningSummaryConfigExit = $LASTEXITCODE }
  finally { $ErrorActionPreference = $prev }
} finally { Remove-Item $reasoningSummaryDefaultsFile -Force -ErrorAction SilentlyContinue }
if ($reasoningSummaryConfigExit -ne 0) { Write-Host "  reasoning-summary configuration is invalid and was not overwritten" -ForegroundColor Red; exit 1 }
Write-Host "  reasoning-summary modes ready: $puiReasoningSummaries"

$sessionTitleDefaults = ConvertTo-Json -InputObject @($Stack.sessionTitles.models) -Compress
$sessionTitleDefaultsFile = [System.IO.Path]::GetTempFileName()
try {
  [System.IO.File]::WriteAllText($sessionTitleDefaultsFile, $sessionTitleDefaults, [System.Text.UTF8Encoding]::new($false))
  $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
  try { & node $Lib "ensure-session-titles" $puiSessionTitles "@$sessionTitleDefaultsFile" 2>&1 | Out-Null; $sessionTitleConfigExit = $LASTEXITCODE }
  finally { $ErrorActionPreference = $prev }
} finally { Remove-Item $sessionTitleDefaultsFile -Force -ErrorAction SilentlyContinue }
if ($sessionTitleConfigExit -ne 0) { Write-Host "  session-title configuration is invalid and was not overwritten" -ForegroundColor Red; exit 1 }
Write-Host "  session-title models ready: $puiSessionTitles"

$subagentDefaults = $Stack.subagents.modelMappings | ConvertTo-Json -Depth 10 -Compress
$subagentDefaultsFile = [System.IO.Path]::GetTempFileName()
try {
  [System.IO.File]::WriteAllText($subagentDefaultsFile, $subagentDefaults, [System.Text.UTF8Encoding]::new($false))
  $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
  try { & node $Lib "reconcile-model-mappings" $puiSubagentsConfig "@$subagentDefaultsFile" 2>&1 | Out-Null; $subagentConfigExit = $LASTEXITCODE }
  finally { $ErrorActionPreference = $prev }
} finally { Remove-Item $subagentDefaultsFile -Force -ErrorAction SilentlyContinue }
if ($subagentConfigExit -ne 0) { Write-Host "  subagent model mapping reconciliation failed" -ForegroundColor Red; exit 1 }
Write-Host "  subagent fuzzy model mappings reconciled: $puiSubagentsConfig"

# Apply stack-owned continuation limits and migrate verified legacy ownership to goal review.
$goalCfg = $Stack.goal | ConvertTo-Json -Depth 10 -Compress
$goalCfgFile = [System.IO.Path]::GetTempFileName()
[System.IO.File]::WriteAllText($goalCfgFile, $goalCfg, [System.Text.UTF8Encoding]::new($false))
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $Lib "merge-object" $piGoalSettings "@$goalCfgFile" 2>&1 | Out-Null; $goalExit = $LASTEXITCODE }
finally { Remove-Item $goalCfgFile -Force -ErrorAction SilentlyContinue; $ErrorActionPreference = $prev }
if ($goalExit -ne 0) { Write-Host "  pi-goal settings reconciliation failed" -ForegroundColor Red; exit 1 }
$goalPatchScript = Join-Path $ScriptDir "lib\pui-goal-patch.js"
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $goalPatchScript apply-review | Out-Null; $goalPatchExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($goalPatchExit -ne 0) { Write-Host "  pi-goal review installation failed" -ForegroundColor Red; exit 1 }
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $goalPatchScript verify-review | Out-Null; $goalVerifyExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($goalVerifyExit -ne 0) { Write-Host "  pi-goal verification failed" -ForegroundColor Red; exit 1 }
Assert-NoInjectedFailure "goal-patch"

# Verify the node-pty native binding for @99percentpeople/pi-background-tasks.
$nativeCheck = Join-Path $ScriptDir "lib\pui-native-check.js"
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $nativeCheck ensure (Join-Path $piAgentDir "npm") 2>&1 | Out-Null; $nativeExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($nativeExit -ne 0) { Write-Host "  pi-background-tasks native (node-pty) binding could not be verified or rebuilt; update aborted. Install the required compiler toolchain and rerun update.ps1." -ForegroundColor Red; exit 1 }
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $backgroundPatch apply 2>&1 | Out-Null; $backgroundPatchExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($backgroundPatchExit -ne 0) { Write-Host "  pi-background-tasks compatibility patch could not be applied (version or bundle drift); update aborted." -ForegroundColor Red; exit 1 }
Assert-NoInjectedFailure "background-tasks-patch"
Write-Host "  pi-background-tasks guidance, runtime isolation, idle activity, and PTY kill guard applied"
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $webAccessPatch apply 2>&1 | Out-Null; $webAccessPatchExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($webAccessPatchExit -ne 0) { Write-Host "  pi-web-access compatibility patch could not be applied (version or bundle drift); update aborted." -ForegroundColor Red; exit 1 }
Assert-NoInjectedFailure "web-access-patch"
Write-Host "  pi-web-access provider search limits applied"
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $subagentsPatch apply 2>&1 | Out-Null; $subagentsPatchExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($subagentsPatchExit -ne 0) { Write-Host "  pi-subagents policy patch could not be applied (version or metadata drift); update aborted." -ForegroundColor Red; exit 1 }
Assert-NoInjectedFailure "subagents-patch"
Write-Host "  pi-subagents policy applied"

Write-Host "  reconciling managed Playwright MCP..."
& node $Lib "apply-mcp" $mcpNative $mcpShared $piSettings | Out-Null
if ($LASTEXITCODE -ne 0) { exit 1 }
& node $Lib "verify-mcp" $mcpNative $mcpShared $piSettings | Out-Null
if ($LASTEXITCODE -ne 0) { exit 1 }
Assert-NoInjectedFailure "config-migration"
& node (Join-Path $ScriptDir "lib\pui-update-extension.js") install $ScriptDir | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI update extension replacement failed" -ForegroundColor Red; exit 1 }
& node (Join-Path $ScriptDir "lib\pui-skill-loader-extension.js") install $ScriptDir | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI skill loader extension replacement failed" -ForegroundColor Red; exit 1 }
& node (Join-Path $ScriptDir "lib\pui-reasoning-summary-extension.js") install $ScriptDir | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI reasoning-summary extension replacement failed" -ForegroundColor Red; exit 1 }
& node (Join-Path $ScriptDir "lib\pui-session-title-extension.js") install $ScriptDir | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI session-title extension replacement failed" -ForegroundColor Red; exit 1 }
& node (Join-Path $ScriptDir "lib\pui-session-communication-extension.js") install $ScriptDir | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI session communication extension replacement failed" -ForegroundColor Red; exit 1 }
& node (Join-Path $ScriptDir "lib\pui-model-catalog-extension.js") install $ScriptDir | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI model catalog extension replacement failed" -ForegroundColor Red; exit 1 }
& node $modelPolicyExtension install $ScriptDir | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI model policy extension replacement failed" -ForegroundColor Red; exit 1 }
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $Lib "validate-model-policy" $puiModelPolicy 2>&1 | Out-Null; $modelPolicyConfigExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($modelPolicyConfigExit -ne 0) { Write-Host "  model-policy configuration is invalid and was not overwritten" -ForegroundColor Red; exit 1 }
if (Test-Path $puiModelPolicy) { Write-Host "  model-policy configuration valid: $puiModelPolicy" }
else { Write-Host "  model-policy configuration not configured (unrestricted)" }
Assert-NoInjectedFailure "extension-replacement"

# 6. refresh model catalogs
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { $modelsResult = Invoke-PiBounded -PiArgs @("update", "--models"); $modelsExit = $modelsResult.exit; if ($modelsResult.out) { $modelsResult.out -split "`r?`n" | ForEach-Object { if ($_) { Write-Host "    $_" } } } } catch { Write-Host "  pi update --models failed: $_" -ForegroundColor Red; $modelsExit = 1 }
finally { $ErrorActionPreference = $prev }
if ($modelsExit -ne 0) { Write-Host "  model catalog refresh failed" -ForegroundColor Red; exit 1 }

# 7. managed pins converge to stack.json; unrelated package pins are preserved.

# 9. The outer transaction needs a live bridge even with autostart disabled.
Write-Host "  restarting pi-web..."
$piWebStopped = $true
# A Web startup launcher can return during package mutation. Wait for late
# work here because the transaction has already passed its deferral point.
do {
  $busy = $false
  Stop-PuiBackend $previousApp -Busy ([ref]$busy)
  if ($busy) { Start-Sleep -Seconds 2 }
} while ($busy)
if (-not (Wait-PiWebStopped)) { throw "Could not stop Pi Web before restart" }
$app = Set-PuiAppMode -Prepared $prepared
Start-PiWebHidden -App $app
Write-Host "    pi-web hidden launch requested ($($app.Mode))"
if (-not (Wait-PiWebHealthy)) { throw "pi-web did not reach stable running state with HTTP 200 within 60s" }
# The transaction worker owns final bridge verification and certified rollback.
if (-not $stagedLock) { $piWebHealthy = $true }

# 10. run smoke suite
Write-Host "`n=== running smoke suite ===" -ForegroundColor Cyan
$doctorScript = Join-Path $ScriptDir "doctor.ps1"
Assert-NoInjectedFailure "restart-health"
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
$prevNonInteractive = $env:PUI_NONINTERACTIVE
$env:PUI_NONINTERACTIVE = "1"
try { & $doctorScript; $doctorExit = $LASTEXITCODE } finally {
  $ErrorActionPreference = $prev
  $env:PUI_NONINTERACTIVE = $prevNonInteractive
}

if ($doctorExit -ne 0) {
  Write-Host "`n=== UPDATE FAILED VALIDATION ===" -ForegroundColor Red
  Write-Host "  Installed versions:" -ForegroundColor Yellow
  if (Get-Command pi -ErrorAction SilentlyContinue) { Write-Host "    pi: $(& pi --version 2>$null)" }
  if (Get-Command pi-web -ErrorAction SilentlyContinue) { Write-Host "    pi-web: $((Get-Command pi-web).Source)" }
  if (Test-Path $piSettings) { Write-Host "  Backups preserved (restore by copying over the live file):" }
  foreach ($b in $backupFiles) { if ($b) { Write-Host "    $b" } }
  if (-not $stagedLock) { Write-Host "  The transaction worker will restore and validate the previous certified PUI release." -ForegroundColor Yellow }
  Write-Host "  Update NOT declared successful." -ForegroundColor Red
  exit 1
}
Assert-NoInjectedFailure "target-validation"
$puiVersion = (Get-Content (Join-Path $ScriptDir "package.json") -Raw | ConvertFrom-Json).version
if ($stagedLock) { Assert-PuiBridgeVersion $puiVersion }
$deferredSnapshotRemovals = @()
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $backgroundPatch spawn-guard $backgroundSnapshot $puiVersion 2>&1 | Out-Null; $backgroundGuardExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($backgroundGuardExit -eq 75) {
  # A direct staged apply has no outer validation; keep snapshots until app-mode commit succeeds.
  $deferredSnapshotRemovals += $backgroundSnapshot
} elseif ($backgroundGuardExit -eq 76) {
  # A checkpoint route already has one transaction-level guard retaining the original snapshot.
  $backgroundPatchCommitted = $true
  $deferredSnapshotRemovals += $backgroundSnapshot
} elseif ($backgroundGuardExit -ne 0) {
  throw "Could not start the outer-transaction background prompt rollback guard"
} else {
  $backgroundGuardReady = Join-Path $backgroundSnapshot "guard-ready"
  for ($guardWait = 0; $guardWait -lt 50 -and -not (Test-Path $backgroundGuardReady); $guardWait += 1) { Start-Sleep -Milliseconds 100 }
  if (-not (Test-Path $backgroundGuardReady)) { throw "Background prompt rollback guard did not become ready" }
  $backgroundPatchCommitted = $true
}
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $webAccessPatch spawn-guard $webAccessSnapshot $puiVersion 2>&1 | Out-Null; $webAccessGuardExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($webAccessGuardExit -eq 75) {
  $deferredSnapshotRemovals += $webAccessSnapshot
} elseif ($webAccessGuardExit -eq 76) {
  $webAccessPatchCommitted = $true
  $deferredSnapshotRemovals += $webAccessSnapshot
} elseif ($webAccessGuardExit -ne 0) {
  throw "Could not start the outer-transaction web search rollback guard"
} else {
  $webAccessGuardReady = Join-Path $webAccessSnapshot "guard-ready"
  for ($guardWait = 0; $guardWait -lt 50 -and -not (Test-Path $webAccessGuardReady); $guardWait += 1) { Start-Sleep -Milliseconds 100 }
  if (-not (Test-Path $webAccessGuardReady)) { throw "Web search rollback guard did not become ready" }
  $webAccessPatchCommitted = $true
}
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $subagentsPatch spawn-guard $subagentsSnapshot $puiVersion 2>&1 | Out-Null; $subagentsGuardExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($subagentsGuardExit -eq 75) {
  $deferredSnapshotRemovals += $subagentsSnapshot
} elseif ($subagentsGuardExit -eq 76) {
  $subagentsPatchCommitted = $true
  $deferredSnapshotRemovals += $subagentsSnapshot
} elseif ($subagentsGuardExit -ne 0) {
  throw "Could not start the outer-transaction subagents prompt rollback guard"
} else {
  $subagentsGuardReady = Join-Path $subagentsSnapshot "guard-ready"
  for ($guardWait = 0; $guardWait -lt 50 -and -not (Test-Path $subagentsGuardReady); $guardWait += 1) { Start-Sleep -Milliseconds 100 }
  if (-not (Test-Path $subagentsGuardReady)) { throw "Subagents prompt rollback guard did not become ready" }
  $subagentsPatchCommitted = $true
}
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $skillLoaderExtension spawn-guard $skillLoaderSnapshot $puiVersion $ScriptDir 2>&1 | Out-Null; $skillLoaderGuardExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($skillLoaderGuardExit -eq 75) {
  $deferredSnapshotRemovals += $skillLoaderSnapshot
} elseif ($skillLoaderGuardExit -eq 76) {
  $skillLoaderSnapshotCommitted = $true
  $deferredSnapshotRemovals += $skillLoaderSnapshot
} elseif ($skillLoaderGuardExit -ne 0) {
  throw "Could not start the outer-transaction skill-loader rollback guard"
} else {
  $skillLoaderGuardReady = Join-Path $skillLoaderSnapshot "guard-ready"
  for ($guardWait = 0; $guardWait -lt 50 -and -not (Test-Path $skillLoaderGuardReady); $guardWait += 1) { Start-Sleep -Milliseconds 100 }
  if (-not (Test-Path $skillLoaderGuardReady)) { throw "Skill-loader rollback guard did not become ready" }
  $skillLoaderSnapshotCommitted = $true
}
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $sessionCommunicationExtension spawn-guard $sessionCommunicationSnapshot $puiVersion $ScriptDir 2>&1 | Out-Null; $sessionCommunicationGuardExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($sessionCommunicationGuardExit -eq 75) {
  $deferredSnapshotRemovals += $sessionCommunicationSnapshot
} elseif ($sessionCommunicationGuardExit -eq 76) {
  $sessionCommunicationSnapshotCommitted = $true
  $deferredSnapshotRemovals += $sessionCommunicationSnapshot
} elseif ($sessionCommunicationGuardExit -ne 0) {
  throw "Could not start the outer-transaction session communication rollback guard"
} else {
  $sessionCommunicationGuardReady = Join-Path $sessionCommunicationSnapshot "guard-ready"
  for ($guardWait = 0; $guardWait -lt 50 -and -not (Test-Path $sessionCommunicationGuardReady); $guardWait += 1) { Start-Sleep -Milliseconds 100 }
  if (-not (Test-Path $sessionCommunicationGuardReady)) { throw "Session communication rollback guard did not become ready" }
  $sessionCommunicationSnapshotCommitted = $true
}
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $modelCatalogExtension spawn-guard $modelCatalogSnapshot $puiVersion $ScriptDir 2>&1 | Out-Null; $modelCatalogGuardExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($modelCatalogGuardExit -eq 75) {
  $deferredSnapshotRemovals += $modelCatalogSnapshot
} elseif ($modelCatalogGuardExit -eq 76) {
  $modelCatalogSnapshotCommitted = $true
  $deferredSnapshotRemovals += $modelCatalogSnapshot
} elseif ($modelCatalogGuardExit -ne 0) {
  throw "Could not start the outer-transaction model catalog rollback guard"
} else {
  $modelCatalogGuardReady = Join-Path $modelCatalogSnapshot "guard-ready"
  for ($guardWait = 0; $guardWait -lt 50 -and -not (Test-Path $modelCatalogGuardReady); $guardWait += 1) { Start-Sleep -Milliseconds 100 }
  if (-not (Test-Path $modelCatalogGuardReady)) { throw "Model catalog rollback guard did not become ready" }
  $modelCatalogSnapshotCommitted = $true
}
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $modelPolicyExtension spawn-guard $modelPolicySnapshot $puiVersion $ScriptDir 2>&1 | Out-Null; $modelPolicyGuardExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($modelPolicyGuardExit -eq 75) {
  $deferredSnapshotRemovals += $modelPolicySnapshot
} elseif ($modelPolicyGuardExit -eq 76) {
  $modelPolicySnapshotCommitted = $true
  $deferredSnapshotRemovals += $modelPolicySnapshot
} elseif ($modelPolicyGuardExit -ne 0) {
  throw "Could not start the outer-transaction model policy rollback guard"
} else {
  $modelPolicyGuardReady = Join-Path $modelPolicySnapshot "guard-ready"
  for ($guardWait = 0; $guardWait -lt 50 -and -not (Test-Path $modelPolicyGuardReady); $guardWait += 1) { Start-Sleep -Milliseconds 100 }
  if (-not (Test-Path $modelPolicyGuardReady)) { throw "Model policy rollback guard did not become ready" }
  $modelPolicySnapshotCommitted = $true
}
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $sessionTitleExtension spawn-guard $sessionTitleSnapshot $puiVersion $ScriptDir 2>&1 | Out-Null; $sessionTitleGuardExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($sessionTitleGuardExit -eq 75) {
  $deferredSnapshotRemovals += $sessionTitleSnapshot
} elseif ($sessionTitleGuardExit -eq 76) {
  $sessionTitleSnapshotCommitted = $true
  $deferredSnapshotRemovals += $sessionTitleSnapshot
} elseif ($sessionTitleGuardExit -ne 0) {
  throw "Could not start the outer-transaction session-title rollback guard"
} else {
  $sessionTitleGuardReady = Join-Path $sessionTitleSnapshot "guard-ready"
  for ($guardWait = 0; $guardWait -lt 50 -and -not (Test-Path $sessionTitleGuardReady); $guardWait += 1) { Start-Sleep -Milliseconds 100 }
  if (-not (Test-Path $sessionTitleGuardReady)) { throw "Session-title rollback guard did not become ready" }
  $sessionTitleSnapshotCommitted = $true
}
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $reasoningPatch spawn-guard $reasoningSnapshot $puiVersion $ScriptDir $reasoningPiWebRoot $reasoningStandaloneRoot 2>&1 | Out-Null; $reasoningGuardExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($reasoningGuardExit -eq 75) {
  $deferredSnapshotRemovals += $reasoningSnapshot
} elseif ($reasoningGuardExit -eq 76) {
  $reasoningPatchCommitted = $true
  $deferredSnapshotRemovals += $reasoningSnapshot
} elseif ($reasoningGuardExit -ne 0) {
  throw "Could not start the outer-transaction reasoning-summary rollback guard"
} else {
  $reasoningGuardReady = Join-Path $reasoningSnapshot "guard-ready"
  for ($guardWait = 0; $guardWait -lt 50 -and -not (Test-Path $reasoningGuardReady); $guardWait += 1) { Start-Sleep -Milliseconds 100 }
  if (-not (Test-Path $reasoningGuardReady)) { throw "Reasoning-summary rollback guard did not become ready" }
  $reasoningPatchCommitted = $true
}

$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $sessionCommunicationPatchSnapshotScript spawn-guard $sessionCommunicationPatchSnapshot $puiVersion $reasoningPiWebRoot 2>&1 | Out-Null; $sessionCommunicationPatchGuardExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($sessionCommunicationPatchGuardExit -eq 75) {
  $deferredSnapshotRemovals += $sessionCommunicationPatchSnapshot
} elseif ($sessionCommunicationPatchGuardExit -eq 76) {
  $sessionCommunicationPatchCommitted = $true
  $deferredSnapshotRemovals += $sessionCommunicationPatchSnapshot
} elseif ($sessionCommunicationPatchGuardExit -ne 0) {
  throw "Could not start the outer-transaction Pi Web session communication rollback guard"
} else {
  $sessionCommunicationPatchGuardReady = Join-Path $sessionCommunicationPatchSnapshot "guard-ready"
  for ($guardWait = 0; $guardWait -lt 50 -and -not (Test-Path $sessionCommunicationPatchGuardReady); $guardWait += 1) { Start-Sleep -Milliseconds 100 }
  if (-not (Test-Path $sessionCommunicationPatchGuardReady)) { throw "Pi Web session communication rollback guard did not become ready" }
  $sessionCommunicationPatchCommitted = $true
}
Complete-PuiAppMode -App $app
foreach ($snapshot in $deferredSnapshotRemovals) {
  if ($snapshot) { Remove-Item -LiteralPath $snapshot -Recurse -Force -ErrorAction SilentlyContinue }
}
$backgroundPatchCommitted = $true
$webAccessPatchCommitted = $true
$subagentsPatchCommitted = $true
$skillLoaderSnapshotCommitted = $true
$sessionCommunicationSnapshotCommitted = $true
$modelCatalogSnapshotCommitted = $true
$modelPolicySnapshotCommitted = $true
$sessionTitleSnapshotCommitted = $true
$reasoningPatchCommitted = $true
$sessionCommunicationPatchCommitted = $true
$piWebHealthy = $true
$packageCommitted = $true
Write-Host "    pi-web restarted hidden and is running and healthy at $($Stack.piWeb.url)"
Write-Host "`nUpdate complete: all doctor checks passed." -ForegroundColor Green
} finally {
  try {
  $restoreBlocked = $false
  if ($prepared -and -not $packageCommitted) {
    if ($app) {
      try {
        Stop-PuiBackend $app
        if (-not (Wait-PiWebStopped)) { throw "Pi Web is still running" }
      } catch {
        $restoreBlocked = $true
        Write-Host "  FAILED to stop rejected Pi Web: $_. Recovery snapshots retained, including $packageSnapshot" -ForegroundColor Red
      }
    }
    if (-not $restoreBlocked) {
      try { Undo-PuiAppMode -App $prepared }
      catch { Write-Host "  FAILED to restore Windows app integration: $_" -ForegroundColor Red }
    }
  }
  if ($stagedRun -and -not $packagesMutated) {
    # No package mutation yet. Replaying snapshots could interrupt live sessions.
    foreach ($snapshot in @($packageSnapshot, $webAccessSnapshot, $backgroundSnapshot, $subagentsSnapshot, $reasoningSnapshot, $skillLoaderSnapshot, $sessionTitleSnapshot, $sessionCommunicationSnapshot, $modelCatalogSnapshot, $modelPolicySnapshot, $sessionCommunicationPatchSnapshot)) {
      if ($snapshot) { Remove-Item -LiteralPath $snapshot -Recurse -Force -ErrorAction SilentlyContinue }
    }
    if ($deferredIdle) { exit 75 }
    if ($stopPhase) {
      if (-not (Restore-PiWebAfterInterruptedUpdate)) { exit 1 }
    }
    if ($env:PUI_CAN_DEFER_IDLE -eq "1") {
      Write-Host "PUI update aborted before mutation"
      exit 76
    }
  } elseif ($stagedRun -and -not $restoreBlocked) {
  if ($packageSnapshot) {
    $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    try {
      if (-not $packageCommitted) { & node (Join-Path $ScriptDir "lib\pui-updater.js") restore-packages $packageSnapshot }
      if ($packageCommitted -or $LASTEXITCODE -eq 0) { Remove-Item -LiteralPath $packageSnapshot -Recurse -Force -ErrorAction SilentlyContinue }
      else { Write-Host "  FAILED to restore package artifacts. Recovery snapshot retained at $packageSnapshot" -ForegroundColor Red }
    } finally { $ErrorActionPreference = $prev }
  }
  if ($sessionCommunicationPatchSnapshot -and -not $sessionCommunicationPatchCommitted) {
    $sessionCommunicationPatchSnapshotResolved = $false
    $previousPreference = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    try { & node $sessionCommunicationPatchSnapshotScript restore-snapshot $sessionCommunicationPatchSnapshot $reasoningPiWebRoot 2>&1 | Out-Null; $sessionCommunicationPatchRestoreExit = $LASTEXITCODE }
    finally { $ErrorActionPreference = $previousPreference }
    if ($sessionCommunicationPatchRestoreExit -eq 0) { $sessionCommunicationPatchSnapshotResolved = $true }
    else { Write-Host "  FAILED to restore Pi Web session communication artifacts; recovery snapshot retained at $sessionCommunicationPatchSnapshot" -ForegroundColor Red }
    if ($sessionCommunicationPatchSnapshotResolved) { Remove-Item $sessionCommunicationPatchSnapshot -Recurse -Force -ErrorAction SilentlyContinue }
  }
  if ($sessionCommunicationSnapshot -and -not $sessionCommunicationSnapshotCommitted) {
    $sessionCommunicationSnapshotResolved = $false
    $previousPreference = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    try { & node $sessionCommunicationExtension restore-snapshot $sessionCommunicationSnapshot $ScriptDir 2>&1 | Out-Null; $sessionCommunicationRestoreExit = $LASTEXITCODE }
    finally { $ErrorActionPreference = $previousPreference }
    if ($sessionCommunicationRestoreExit -eq 0) { $sessionCommunicationSnapshotResolved = $true }
    else { Write-Host "  FAILED to restore PUI session communication extension; recovery snapshot retained at $sessionCommunicationSnapshot" -ForegroundColor Red }
    if ($sessionCommunicationSnapshotResolved) { Remove-Item $sessionCommunicationSnapshot -Recurse -Force -ErrorAction SilentlyContinue }
  }
  if ($modelCatalogSnapshot -and -not $modelCatalogSnapshotCommitted) {
    $modelCatalogSnapshotResolved = $false
    $previousPreference = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    try { & node $modelCatalogExtension restore-snapshot $modelCatalogSnapshot $ScriptDir 2>&1 | Out-Null; $modelCatalogRestoreExit = $LASTEXITCODE }
    finally { $ErrorActionPreference = $previousPreference }
    if ($modelCatalogRestoreExit -eq 0) { $modelCatalogSnapshotResolved = $true }
    else { Write-Host "  FAILED to restore PUI model catalog extension; recovery snapshot retained at $modelCatalogSnapshot" -ForegroundColor Red }
    if ($modelCatalogSnapshotResolved) { Remove-Item $modelCatalogSnapshot -Recurse -Force -ErrorAction SilentlyContinue }
  }
  if ($modelPolicySnapshot -and -not $modelPolicySnapshotCommitted) {
    $modelPolicySnapshotResolved = $false
    $previousPreference = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    try { & node $modelPolicyExtension restore-snapshot $modelPolicySnapshot $ScriptDir 2>&1 | Out-Null; $modelPolicyRestoreExit = $LASTEXITCODE }
    finally { $ErrorActionPreference = $previousPreference }
    if ($modelPolicyRestoreExit -eq 0) { $modelPolicySnapshotResolved = $true }
    else { Write-Host "  FAILED to restore PUI model policy extension; recovery snapshot retained at $modelPolicySnapshot" -ForegroundColor Red }
    if ($modelPolicySnapshotResolved) { Remove-Item $modelPolicySnapshot -Recurse -Force -ErrorAction SilentlyContinue }
  }
  if ($sessionTitleSnapshot -and -not $sessionTitleSnapshotCommitted) {
    $sessionTitleSnapshotResolved = $false
    $previousPreference = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    try { & node $sessionTitleExtension restore-snapshot $sessionTitleSnapshot $ScriptDir 2>&1 | Out-Null; $sessionTitleRestoreExit = $LASTEXITCODE }
    finally { $ErrorActionPreference = $previousPreference }
    if ($sessionTitleRestoreExit -eq 0) { $sessionTitleSnapshotResolved = $true }
    else { Write-Host "  FAILED to restore PUI session-title extension; recovery snapshot retained at $sessionTitleSnapshot" -ForegroundColor Red }
    if ($sessionTitleSnapshotResolved) { Remove-Item $sessionTitleSnapshot -Recurse -Force -ErrorAction SilentlyContinue }
  }
  if ($skillLoaderSnapshot -and -not $skillLoaderSnapshotCommitted) {
    $skillLoaderSnapshotResolved = $false
    $previousPreference = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    try { & node $skillLoaderExtension restore-snapshot $skillLoaderSnapshot $ScriptDir 2>&1 | Out-Null; $skillLoaderRestoreExit = $LASTEXITCODE }
    finally { $ErrorActionPreference = $previousPreference }
    if ($skillLoaderRestoreExit -eq 0) { $skillLoaderSnapshotResolved = $true }
    else { Write-Host "  FAILED to restore PUI skill-loader extension; recovery snapshot retained at $skillLoaderSnapshot" -ForegroundColor Red }
    if ($skillLoaderSnapshotResolved) { Remove-Item $skillLoaderSnapshot -Recurse -Force -ErrorAction SilentlyContinue }
  }
  if ($reasoningSnapshot -and -not $reasoningPatchCommitted) {
    $reasoningSnapshotResolved = $false
    $previousPreference = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    try { & node $reasoningPatch restore-snapshot $reasoningSnapshot $ScriptDir $reasoningPiWebRoot $reasoningStandaloneRoot 2>&1 | Out-Null; $reasoningRestoreExit = $LASTEXITCODE }
    finally { $ErrorActionPreference = $previousPreference }
    if ($reasoningRestoreExit -eq 0) { $reasoningSnapshotResolved = $true }
    else { Write-Host "  FAILED to restore Responses reasoning-summary artifacts; recovery snapshot retained at $reasoningSnapshot" -ForegroundColor Red }
    if ($reasoningSnapshotResolved) { Remove-Item $reasoningSnapshot -Recurse -Force -ErrorAction SilentlyContinue }
  }
  if ($subagentsSnapshot -and -not $subagentsPatchCommitted) {
    $subagentsSnapshotResolved = $false
    $previousPreference = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    try { & node $subagentsPatch restore-snapshot $subagentsSnapshot 2>&1 | Out-Null; $subagentsRestoreExit = $LASTEXITCODE }
    finally { $ErrorActionPreference = $previousPreference }
    if ($subagentsRestoreExit -eq 0) { $subagentsSnapshotResolved = $true }
    else { Write-Host "  FAILED to restore pi-subagents prompt artifacts; recovery snapshot retained at $subagentsSnapshot" -ForegroundColor Red }
    if ($subagentsSnapshotResolved) { Remove-Item $subagentsSnapshot -Recurse -Force -ErrorAction SilentlyContinue }
  }
  if ($backgroundSnapshot -and -not $backgroundPatchCommitted) {
    $backgroundSnapshotResolved = $false
    $previousPreference = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    try { & node $backgroundPatch restore-snapshot $backgroundSnapshot 2>&1 | Out-Null; $backgroundRestoreExit = $LASTEXITCODE }
    finally { $ErrorActionPreference = $previousPreference }
    if ($backgroundRestoreExit -eq 0) { $backgroundSnapshotResolved = $true }
    else { Write-Host "  FAILED to restore pi-background-tasks compatibility artifacts; recovery snapshot retained at $backgroundSnapshot" -ForegroundColor Red }
    if ($backgroundSnapshotResolved) { Remove-Item $backgroundSnapshot -Recurse -Force -ErrorAction SilentlyContinue }
  }
  if ($webAccessSnapshot -and -not $webAccessPatchCommitted) {
    $webAccessSnapshotResolved = $false
    $previousPreference = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    try { & node $webAccessPatch restore-snapshot $webAccessSnapshot 2>&1 | Out-Null; $webAccessRestoreExit = $LASTEXITCODE }
    finally { $ErrorActionPreference = $previousPreference }
    if ($webAccessRestoreExit -eq 0) { $webAccessSnapshotResolved = $true }
    else { Write-Host "  FAILED to restore pi-web-access compatibility artifacts; recovery snapshot retained at $webAccessSnapshot" -ForegroundColor Red }
    if ($webAccessSnapshotResolved) { Remove-Item $webAccessSnapshot -Recurse -Force -ErrorAction SilentlyContinue }
  }
  $null = Restore-PiWebAfterInterruptedUpdate
  }
  } finally {
    if ($stagedLock) { Exit-PuiLifecycle $stagedLock }
    Wait-IfInteractive
  }
}
# Legacy recovery has no app commit to replace the last guard's skip code.
exit 0
