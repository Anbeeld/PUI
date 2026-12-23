#requires -Version 5.1
<#
.SYNOPSIS
  PUI installer for native Windows 10 or 11.
.DESCRIPTION
  Opinionated batteries-included composition profile for vanilla Pi.
  Installs Pi Web, vanilla Pi runtime, and the Pi packages listed in stack.json,
  configures free keyless web, Playwright MCP, native filesystem tools, and optional Desktop or Web autostart.
  Installs a small inert update extension, lightweight skill loader, and Pi Web bridge; no PUI daemon or fork is added.
.PARAMETER AppMode
  Choose Desktop or Web. Default to the recorded mode, or Desktop on first install.
  Missing Desktop prerequisites automatically select Web, even with -AppMode Desktop.
.PARAMETER ReinstallApp
  Rebuild or switch only the Windows app integration for an existing installation.
.PARAMETER NoPwa
  Skip PWA/app integration and Pi Web autostart. Pi Web is still installed.
.PARAMETER NoBrowser
  Do not open the initial desktop window or browser page.
.PARAMETER KeylessRoute
  Promote PUI's keyless providers (exa, duckduckgo) to primary when an existing
  user provider would otherwise override the keyless route. User providers are
  preserved after them.
.EXAMPLE
  ./install.ps1
.EXAMPLE
  ./install.ps1 -NoPwa
.NOTES
  Uses lib/pui-config.js (Node) for all JSON merges so merge logic is shared/tested cross-platform.
#>
[CmdletBinding()]
param(
  [switch]$NoPwa,
  [switch]$NoBrowser,
  [switch]$KeylessRoute,
  [ValidateSet("Desktop","Web")][string]$AppMode,
  [switch]$ReinstallApp
)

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
$Lib = Join-Path $ScriptDir "lib\pui-config.js"
$Stack = Get-Content (Join-Path $ScriptDir "stack.json") -Raw | ConvertFrom-Json
$script:GateResults = [ordered]@{}
$script:Failures = @()
$script:SessionCommunicationPatchSnapshot = $null
$script:SessionCommunicationPatchCommitted = $true
$prepared = $null
$app = $null
$appCommitted = $false
$recoverBackend = $false
$installLock = $null
. (Join-Path $ScriptDir "lib\pui-app-mode.ps1")
. (Join-Path $ScriptDir "lib\pui-windows-runtime.ps1")

function Wait-IfInteractive {
  if ($env:PUI_NONINTERACTIVE) { return }
  try { Write-Host ""; Read-Host -Prompt "Press Enter to close this window" | Out-Null } catch {}
}

try {

function Write-Phase($n, $t) { Write-Host "`n=== Phase $n — $t ===" -ForegroundColor Cyan }
function Write-Gate($g, $t, $pass) {
  $script:GateResults[$g] = $pass
  if ($pass) { Write-Host "[GATE $g PASS] $t" -ForegroundColor Green }
  else { Write-Host "[GATE $g FAIL] $t" -ForegroundColor Red; $script:Failures += $g }
}
function Invoke-NodeConfig {
  param([string[]]$CfgArgs)
  $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
  $prev = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $out = & node $Lib @CfgArgs 2>&1
    $code = $LASTEXITCODE
  } finally { $ErrorActionPreference = $prev }
  return @{ exit = $code; out = ($out -join "`n") }
}
function Invoke-Npm {
  # Run npm without ErrorActionPreference=Stop treating stderr warnings as terminating.
  # Uses cmd /c to fully isolate stderr from PowerShell's error stream.
  param([string[]]$NpmArgs)
  $argStr = $NpmArgs | ForEach-Object { 
    if ($_ -match '\s') { "`"$_`"" } else { $_ }
  }
  $cmdLine = "npm " + ($argStr -join " ")
  $prev = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $out = cmd /c $cmdLine 2>&1
    $code = $LASTEXITCODE
  } finally { $ErrorActionPreference = $prev }
  return @{ exit = $code; out = ($out -join "`n") }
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
function Expand-Path($p) {
  if ($p -match '^~') { return (Join-Path $env:USERPROFILE ($p -replace '^~[\\/]?','')) }
  return $p
}
function Test-Command($n) { return [bool](Get-Command $n -ErrorAction SilentlyContinue) }

# Resolve the actual @earendil-works/pi-coding-agent version used by installed
# pi-web: prefer the installed module tree (nested, then hoisted); fall back to
# extracting an exact semver from the dependency spec. Returns $null if unknown.
function Get-PiWebCodingAgentVersion {
  $globalRoot = & npm root -g
  $pwPkg = Join-Path (Join-Path (Join-Path $globalRoot "@agegr") "pi-web") "package.json"
  if (-not (Test-Path $pwPkg)) { return $null }
  $nested = Join-Path (Join-Path (Join-Path (Join-Path (Join-Path $globalRoot "@agegr") "pi-web") "node_modules") "@earendil-works") "pi-coding-agent\package.json"
  $hoisted = Join-Path (Join-Path (Join-Path (Join-Path $globalRoot "node_modules") "@earendil-works") "pi-coding-agent") "package.json"
  foreach ($caPkg in @($nested, $hoisted)) {
    if (Test-Path $caPkg) {
      try {
        $v = (Get-Content $caPkg -Raw | ConvertFrom-Json).version
        if ($v) { return [string]$v }
      } catch { }
    }
  }
  try {
    $dep = (Get-Content $pwPkg -Raw | ConvertFrom-Json).dependencies.'@earendil-works/pi-coding-agent'
    if ($dep -and ($dep -match '(\d+\.\d+\.\d+)')) { return $Matches[1] }
  } catch { }
  return $null
}

$piWebUrl = [string]$Stack.piWeb.url

function Start-InstalledApp($App) {
  Start-PiWebHidden -App $App -Reuse
  if (-not (Wait-PiWebHealthy)) { throw "Pi Web did not become healthy at $piWebUrl" }
  Write-Host "  $($App.Mode) mode, Pi Web healthy at $piWebUrl"
}

function Open-InstalledApp($App) {
  if ($NoBrowser) { return }
  if ($App.Mode -eq "Desktop") {
    Start-Process -FilePath $App.Exe
  } else {
    Start-Process -FilePath $piWebUrl
    Write-Host "To install the PWA, choose 'Install app' in the browser." -ForegroundColor Yellow
  }
}

if ($ReinstallApp) {
  if ($NoPwa) { throw "-ReinstallApp cannot be used with -NoPwa" }
  Assert-PuiWindowsCommands -AppOnly
  $null = Get-RequiredToolVersion Node
  $installLock = Enter-PuiLifecycle install
  & node (Join-Path $ScriptDir "lib\pui-update-extension.js") verify $ScriptDir | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "-ReinstallApp requires an installed PUI matching this release" }
  if (-not (Test-Path -LiteralPath "$env:APPDATA\npm\pi-web.cmd" -PathType Leaf)) { throw "Installed Pi Web launcher is missing" }
  & node (Join-Path $ScriptDir "lib\pui-web-integration.js") verify $ScriptDir "$env:APPDATA\npm\node_modules\@agegr\pi-web" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Installed Pi Web bridge verification failed" }
  $prepared = Prepare-PuiAppMode -Root $ScriptDir -Stack $Stack -Mode $AppMode -Rebuild -AllowWebFallback
  $app = Set-PuiAppMode -Prepared $prepared
  Start-InstalledApp $app
  Complete-PuiAppMode -App $app
  $appCommitted = $true
  Exit-PuiLifecycle $installLock
  $installLock = $null
  Open-InstalledApp $app
  return
}

# Resolve paths from stack.json
$piAgentDir = Expand-Path $Stack.configPaths.piAgentDir
$piSettings = Expand-Path $Stack.configPaths.piSettings
$mcpNative = Expand-Path $Stack.configPaths.mcpNative
$mcpShared = Expand-Path $Stack.configPaths.mcpShared
$piGoalSettings = Expand-Path $Stack.configPaths.piGoal
$puiSubagentsConfig = Expand-Path $Stack.configPaths.puiSubagents
$puiReasoningSummaries = Expand-Path $Stack.configPaths.puiReasoningSummaries
$puiSessionTitles = Expand-Path $Stack.configPaths.puiSessionTitles
$puiModelPolicy = Expand-Path $Stack.configPaths.puiModelPolicy

# ----------------------------------------------------------------------------
# Phase 1 — prerequisite detection (G1)
# ----------------------------------------------------------------------------
Write-Phase 1 "prerequisite detection"
$g1 = $true
$prereqReport = @()

try { Assert-PuiWindowsCommands -NoPwa:$NoPwa }
catch {
  Write-Host "  $_" -ForegroundColor Red
  Write-Gate G1 "prerequisites" $false
  exit 1
}

# OS
$os = (Get-CimInstance Win32_OperatingSystem).Caption
if ($os -notmatch "Windows 10|Windows 11") {
  $prereqReport += "OS: $os (Windows 10/11 required)"; $g1 = $false
} else { $prereqReport += "OS: $os" }

# Tools used for package installation
$env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
foreach ($tool in "Node","npm","Git") {
  try { $prereqReport += Get-RequiredToolVersion $tool }
  catch { $prereqReport += $_.Exception.Message; $g1 = $false }
}

# Playwright automation is independent of the Windows app mode.
$chrome = @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA) | Where-Object {
  $_ -and (Test-Path -LiteralPath "$_\Google\Chrome\Application\chrome.exe" -PathType Leaf)
}
if (-not $chrome -and -not (Test-Command chrome.exe)) {
  Write-Warning "Chrome was not detected. Install Chrome to use Playwright browser automation."
}
if (-not (Test-Command $Stack.mcp.command)) {
  Write-Warning "$($Stack.mcp.command) was not detected. Playwright browser automation requires this command."
}

# network (lightweight npm ping)
try { $ping = Invoke-RestMethod "https://registry.npmjs.org/-/ping?write=true" -TimeoutSec 10; $prereqReport += "Network: OK" }
catch { $prereqReport += "Network: npm registry unreachable"; $g1 = $false }

$prereqReport | ForEach-Object { Write-Host "  $_" }
Write-Gate G1 "prerequisites" $g1
if (-not $g1) {
  Write-Host "`nPrerequisite failure. Install missing items and re-run. PUI does not auto-install Node or Git." -ForegroundColor Yellow
  Write-Host "  Node >= $($Stack.minimumNode): https://nodejs.org/" -ForegroundColor Yellow
  Write-Host "  Git for Windows: https://git-scm.com/download/win" -ForegroundColor Yellow
  exit 1
}

$installLock = Enter-PuiLifecycle install
if ($NoPwa) {
  # A failed reinstall must be able to restart a previously running backend.
  if (@(Get-PiWebPid).Count -gt 0) { Assert-PuiWindowsCommands -AppOnly }
  $previousApp = Get-PuiAppMode
} else {
  $prepared = Prepare-PuiAppMode -Root $ScriptDir -Stack $Stack -Mode $AppMode -AllowWebFallback
  $previousApp = $prepared.Previous
}
# Web and -NoPwa must be able to stop and recover Pi Web without a working CLR.
if ($previousApp.Mode -eq "Desktop" -and ($NoPwa -or $prepared.Mode -eq "Web")) {
  $previousApp = @{ Mode = "Web" }
}

# ----------------------------------------------------------------------------
# Phase 2 — preserve existing state (G2)
# ----------------------------------------------------------------------------
$pkgs = @(& node (Join-Path $ScriptDir "lib\pui-release.js") effective $ScriptDir piPackages)
if ($LASTEXITCODE -ne 0) { exit 1 }
Write-Phase 2 "preserve existing state"
$g2 = $true
$piWebAccess = [string](& node $Lib "resolve-web-config-path" ([string]$Stack.configPaths.piWebAccess) ([string]$Stack.configPaths.piAgentDir))
if ($LASTEXITCODE -ne 0 -or -not $piWebAccess) { Write-Host "  web config path resolution failed" -ForegroundColor Red; exit 1 }
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { $askResolved = (& node $Lib "resolve-config-path" ([string]$Stack.configPaths.askUserQuestion) ([string]$Stack.askUserQuestion.configRelativePath) 2>&1 | Select-Object -Last 1); $askResolveExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
$askUserConfig = [string]($askResolved)
$askUserConfig = $askUserConfig.Trim()
if ($askResolveExit -ne 0 -or -not $askUserConfig) { Write-Host "  ask-user-question config path resolution failed: $askUserConfig" -ForegroundColor Red; exit 1 }
& node $Lib "assert-safe-mcp-backup" $mcpNative $mcpShared $piSettings | Out-Null
if ($LASTEXITCODE -ne 0) { exit 1 }
$filesToChange = @($piSettings, $piWebAccess, $mcpNative, $mcpShared, $piGoalSettings, $askUserConfig, $puiSubagentsConfig, $puiReasoningSummaries, $puiSessionTitles, $puiModelPolicy) | Select-Object -Unique
foreach ($f in $filesToChange) {
  if (Test-Path $f) {
    $bk = Invoke-NodeConfig -CfgArgs @("backup", $f)
    if ($bk.exit -ne 0) {
      Write-Host "  backup failed: $f — $($bk.out)" -ForegroundColor Red
      $g2 = $false
      continue
    }
    Write-Host "  backed up: $($bk.out.Trim())"
    $r = Invoke-NodeConfig -CfgArgs @("validate", $f)
    if ($r.exit -ne 0) {
      Write-Host "  INVALID JSON (not overwritten): $f" -ForegroundColor Red
      Write-Host "    $($r.out)" -ForegroundColor Red
      $g2 = $false
    } elseif ($f -eq $puiReasoningSummaries) {
      $r = Invoke-NodeConfig -CfgArgs @("validate-reasoning-summary-modes", $f)
      if ($r.exit -ne 0) {
        Write-Host "  INVALID reasoning-summary configuration (not overwritten): $f" -ForegroundColor Red
        Write-Host "    $($r.out)" -ForegroundColor Red
        $g2 = $false
      }
    } elseif ($f -eq $puiSessionTitles) {
      $r = Invoke-NodeConfig -CfgArgs @("validate-session-titles", $f)
      if ($r.exit -ne 0) {
        Write-Host "  INVALID session-title configuration (not overwritten): $f" -ForegroundColor Red
        Write-Host "    $($r.out)" -ForegroundColor Red
        $g2 = $false
      }
    } elseif ($f -eq $puiModelPolicy) {
      $r = Invoke-NodeConfig -CfgArgs @("validate-model-policy", $f)
      if ($r.exit -ne 0) {
        Write-Host "  INVALID model-policy configuration (not overwritten): $f" -ForegroundColor Red
        Write-Host "    $($r.out)" -ForegroundColor Red
        $g2 = $false
      }
    }
  }
}
& node $Lib "preflight-mcp" $mcpNative $mcpShared $piSettings | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Gate G2 "preservation" $false; exit 1 }
Write-Gate G2 "preservation" $g2
if (-not $g2) {
  Write-Host "`nPreservation failed. Fix the reported JSON or backup error before re-running." -ForegroundColor Yellow
  exit 1
}

# ----------------------------------------------------------------------------
# Phase 3 — Pi Web and Pi core (G3)
# ----------------------------------------------------------------------------
Write-Phase 3 "Pi Web + Pi runtime parity"

# A reinstall also replaces shared managed runtimes. Check Pi Web while it is
# still alive so active work is never mistaken for an idle/unreachable server.
Remove-Item Env:PUI_REQUIRE_INSTALLED_IDENTITY -ErrorAction SilentlyContinue
& node (Join-Path $ScriptDir "lib\pui-updater.js") standalone-busy
if ($LASTEXITCODE -eq 75) { Write-Host "  standalone Pi is active; install deferred" -ForegroundColor Yellow; exit 75 }
if ($LASTEXITCODE -ne 0) { Write-Host "  could not verify standalone Pi idle state" -ForegroundColor Red; exit 1 }
$backendWasRunning = @(Get-PiWebPid).Count -gt 0
if ($backendWasRunning) {
  # Pi Web may have started while configuration was being backed up.
  if ($NoPwa) { Assert-PuiWindowsCommands -AppOnly }
  try { $runningState = Invoke-RestMethod "$piWebUrl/api/agent/running" -TimeoutSec 3 -ErrorAction Stop }
  catch { Write-Host "  could not verify Pi Web idle state; install aborted" -ForegroundColor Red; exit 1 }
  if ($null -eq $runningState) { Write-Host "  Pi Web returned an invalid activity response; install aborted" -ForegroundColor Red; exit 1 }
  $activeChildren = $runningState.subagentsActiveSessionIds
  if (-not $runningState.PSObject.Properties['subagentsActiveSessionIds']) {
    $installedWeb = Join-Path (& npm root -g) "@agegr\pi-web\package.json"
    if (Test-Path -LiteralPath $installedWeb) {
      try { if ((Get-Content -LiteralPath $installedWeb -Raw | ConvertFrom-Json).version -eq "0.8.11") { $activeChildren = @() } } catch {}
    }
  }
  if ($runningState.runningSessionIds -isnot [array] -or $activeChildren -isnot [array]) { Write-Host "  Pi Web returned an invalid activity response; install aborted" -ForegroundColor Red; exit 1 }
  if ($runningState.runningSessionIds.Count -gt 0 -or $activeChildren.Count -gt 0) { Write-Host "  active Pi Web sessions detected; install deferred without stopping them" -ForegroundColor Yellow; exit 75 }
}

# Stop any running pi-web process before npm install (avoids EBUSY on Windows).
$busy = $false
Stop-PuiBackend $previousApp -Busy ([ref]$busy)
if ($busy) { Write-Host "  active Pi Web sessions detected; install deferred without stopping them" -ForegroundColor Yellow; exit 75 }
$recoverBackend = $backendWasRunning
if (-not (Wait-PiWebStopped)) { throw "Could not stop Pi Web before package mutation" }

# The identity requirement belongs to the detached worker running the installed
# extension; a staged release tree has no certified lib/manifest.json beside it.
Remove-Item Env:PUI_REQUIRE_INSTALLED_IDENTITY -ErrorAction SilentlyContinue
& node (Join-Path $ScriptDir "lib\pui-updater.js") standalone-busy
if ($LASTEXITCODE -eq 75) { Write-Host "  standalone Pi is active; install deferred" -ForegroundColor Yellow; exit 75 }
if ($LASTEXITCODE -ne 0) { Write-Host "  could not verify standalone Pi idle state" -ForegroundColor Red; exit 1 }

Write-Host "  installing @agegr/pi-web (global)..."
$piWebSpec = "$($Stack.upstream.gui.npm)@$($Stack.upstream.gui.version)"
try {
  $r = Invoke-Npm -NpmArgs @("install","-g","--ignore-scripts",$piWebSpec)
} catch {
  Write-Host "  Invoke-Npm threw: $($_.Exception.Message)" -ForegroundColor Red
  Write-Gate G3 "pi-web install" $false; exit 1
}
if ($r.exit -ne 0) { Write-Host "  npm output: $($r.out)" -ForegroundColor Red; Write-Gate G3 "pi-web install" $false; exit 1 }

# Refresh PATH for just-installed globals
$env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")

$piWebCodingAgentVer = [string]$Stack.upstream.agentRuntime.version
Write-Host "  PUI pins pi-coding-agent $piWebCodingAgentVer"

$g3 = $true
if (-not (Test-Command pi-web)) { Write-Host "  pi-web not on PATH"; $g3 = $false }

# A fresh machine does not get the standalone `pi` command from pi-web's
# private dependency tree. Install it first, then verify PATH and parity.
$piRuntimeSpec = "$($Stack.upstream.agentRuntime.npm)@$piWebCodingAgentVer"
$piVer = $null
if (Test-Command pi) { $piVer = ((Invoke-PiBounded -PiArgs @("--version")).out -replace '[^0-9.]','') }
if (-not $piVer -or ($piWebCodingAgentVer -and $piVer -ne $piWebCodingAgentVer)) {
  Write-Host "  installing standalone pi from $piRuntimeSpec..."
  $r = Invoke-Npm -NpmArgs @("install","-g","--ignore-scripts",$piRuntimeSpec)
  if ($r.exit -ne 0) { Write-Host "  pi install failed: $($r.out)" -ForegroundColor Red; $g3 = $false }
  $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
}
if (-not (Test-Command pi)) {
  Write-Host "  pi not on PATH"
  $g3 = $false
} else {
  $piVer = ((Invoke-PiBounded -PiArgs @("--version")).out -replace '[^0-9.]','')
  Write-Host "  pi --version: $piVer"
  if ($piWebCodingAgentVer -and $piVer -ne $piWebCodingAgentVer) {
    Write-Host "  runtime mismatch: pi=$piVer pi-web=$piWebCodingAgentVer" -ForegroundColor Red
    $g3 = $false
  }
}
Write-Gate G3 "runtime parity" $g3
if (-not $g3) { exit 1 }

# Apply the temporary exact-version Pi virtual compaction steering patch before any
# restart. This is fatal: launching an unpatched PUI Pi Web is unsupported.
$globalRoot = & npm root -g
$piWebPkgRoot = Join-Path (Join-Path $globalRoot "@agegr") "pi-web"
$backportScript = Join-Path $ScriptDir "lib\pui-pi-8782-backport.js"
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $backportScript apply $ScriptDir $piWebPkgRoot 2>&1 | Out-Null; $backportExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($backportExit -ne 0) { Write-Host "  Pi virtual compaction steering patch could not be applied; install aborted" -ForegroundColor Red; exit 1 }
Write-Host "  Pi virtual compaction steering patch applied to Pi Web runtime"

$standalonePiRoot = Join-Path $globalRoot "@earendil-works\pi-coding-agent"
$reasoningPatchScript = Join-Path $ScriptDir "lib\pui-reasoning-summary-patch.js"
$integrationScript = Join-Path $ScriptDir "lib\pui-web-integration.js"
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $reasoningPatchScript migrate-legacy $ScriptDir $piWebPkgRoot $standalonePiRoot 2>&1 | Out-Null; $reasoningMigrationExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($reasoningMigrationExit -ne 0) { Write-Host "  previous reasoning-summary ownership could not be migrated; install aborted" -ForegroundColor Red; exit 1 }

# Override pi-web branding: improved icons, favicon, service worker cache-bust,
# and PUI title/metadata. All setup-time, re-applied on update, restored on
# uninstall. Failures are warned, not fatal.
$puiIconsDir = Join-Path $ScriptDir "assets\icons"
if (Test-Path $puiIconsDir) {
  try {
    $piWebIconsDir = Join-Path $piWebPkgRoot "public\icons"
    if (Test-Path $piWebIconsDir) {
      Write-Host "  applying complete PUI icon set..."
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
      Write-Host "  branding override applied (icons, favicon, SW cache-bust, title/metadata)"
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
if ($reasoningPatchExit -ne 0) { Write-Host "  reasoning-summary compatibility patch could not be applied; install aborted" -ForegroundColor Red; exit 1 }
Write-Host "  Responses reasoning-summary display patch applied to Pi Web and standalone Pi"
$sessionCommunicationPatch = Join-Path $ScriptDir "lib\pui-session-communication-patch.js"
$script:SessionCommunicationPatchSnapshot = Join-Path ([System.IO.Path]::GetTempPath()) ("pui-session-broker-install-" + [guid]::NewGuid().ToString("N"))
$script:SessionCommunicationPatchCommitted = $false
New-Item -ItemType Directory -Path $script:SessionCommunicationPatchSnapshot -Force | Out-Null
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $sessionCommunicationPatch snapshot $script:SessionCommunicationPatchSnapshot $piWebPkgRoot 2>&1 | Out-Null; $sessionCommunicationPatchSnapshotExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($sessionCommunicationPatchSnapshotExit -ne 0) { Remove-Item $script:SessionCommunicationPatchSnapshot -Recurse -Force -ErrorAction SilentlyContinue; $script:SessionCommunicationPatchSnapshot = $null; throw "Pi Web session communication broker snapshot could not be created" }
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $sessionCommunicationPatch apply $ScriptDir $piWebPkgRoot 2>&1 | Out-Null; $sessionCommunicationPatchExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($sessionCommunicationPatchExit -ne 0) { Write-Host "  Pi Web session communication broker patch could not be applied; install aborted" -ForegroundColor Red; exit 1 }
Write-Host "  Pi Web session communication broker patch applied"
& node $integrationScript finalize $ScriptDir $piWebPkgRoot 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "  Pi Web update integration finalization failed; install aborted" -ForegroundColor Red; exit 1 }

# ----------------------------------------------------------------------------
# Phase 4 — Pi packages (G4)
# ----------------------------------------------------------------------------
Write-Phase 4 "Pi packages"
$g4 = $true
# Remove packages that PUI previously managed but has explicitly retired.
$configured = if (Test-Path -LiteralPath $piSettings) { (Get-Content -LiteralPath $piSettings -Raw | ConvertFrom-Json).packages } else { @() }
foreach ($spec in @($Stack.retiredPiPackages)) {
  if ($configured | Where-Object { $_ -is [string] -and ($_ -ceq $spec -or $_.StartsWith("$spec@")) }) {
    Write-Host "  retiring $spec"
    $remove = Invoke-PiBounded -PiArgs @("remove", $spec)
    if ($remove.exit -ne 0) {
      if ($remove.out) { $remove.out -split "`r?`n" | ForEach-Object { if ($_) { Write-Host "    $_" } } }
      Write-Host "  FAILED to retire: $spec" -ForegroundColor Red
      exit 1
    }
  }
}
foreach ($spec in $pkgs) {
  Write-Host "  reconciling managed extension $spec..."
  $piInstall = Invoke-PiBounded -PiArgs @("install", $spec)
  if ($piInstall.exit -ne 0) {
    if ($piInstall.out) { $piInstall.out -split "`n" | ForEach-Object { if ($_) { Write-Host "    $_" } } }
    Write-Host "  failed to install $spec" -ForegroundColor Red
    $g4 = $false
  } else {
    Write-Host "    reconciled managed extension $spec"
    $setResult = Invoke-NodeConfig -CfgArgs @("set-package", $piSettings, $spec)
    if ($setResult.exit -ne 0) { Write-Host "  managed pin reconciliation failed: $($setResult.out)" -ForegroundColor Red; $g4 = $false }
  }
}
$extensionScript = Join-Path $ScriptDir "lib\pui-update-extension.js"
& node $extensionScript install $ScriptDir 2>&1 | ForEach-Object { Write-Host "    $_" }
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI update extension install failed" -ForegroundColor Red; $g4 = $false }
$skillLoaderScript = Join-Path $ScriptDir "lib\pui-skill-loader-extension.js"
& node $skillLoaderScript install $ScriptDir 2>&1 | ForEach-Object { Write-Host "    $_" }
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI skill loader extension install failed" -ForegroundColor Red; $g4 = $false }
$reasoningSummaryExtensionScript = Join-Path $ScriptDir "lib\pui-reasoning-summary-extension.js"
& node $reasoningSummaryExtensionScript install $ScriptDir 2>&1 | ForEach-Object { Write-Host "    $_" }
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI reasoning-summary extension install failed" -ForegroundColor Red; $g4 = $false }
$sessionTitleExtensionScript = Join-Path $ScriptDir "lib\pui-session-title-extension.js"
& node $sessionTitleExtensionScript install $ScriptDir 2>&1 | ForEach-Object { Write-Host "    $_" }
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI session-title extension install failed" -ForegroundColor Red; $g4 = $false }
$sessionCommunicationExtensionScript = Join-Path $ScriptDir "lib\pui-session-communication-extension.js"
& node $sessionCommunicationExtensionScript install $ScriptDir 2>&1 | ForEach-Object { Write-Host "    $_" }
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI session communication extension install failed" -ForegroundColor Red; $g4 = $false }
$modelCatalogExtensionScript = Join-Path $ScriptDir "lib\pui-model-catalog-extension.js"
& node $modelCatalogExtensionScript install $ScriptDir 2>&1 | ForEach-Object { Write-Host "    $_" }
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI model catalog extension install failed" -ForegroundColor Red; $g4 = $false }
$modelPolicyExtensionScript = Join-Path $ScriptDir "lib\pui-model-policy-extension.js"
& node $modelPolicyExtensionScript install $ScriptDir 2>&1 | ForEach-Object { Write-Host "    $_" }
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI model policy extension install failed" -ForegroundColor Red; $g4 = $false }
$r = Invoke-NodeConfig -CfgArgs @("validate-model-policy", $puiModelPolicy)
if ($r.exit -ne 0) { Write-Host "  model-policy configuration is invalid and was not overwritten: $($r.out)" -ForegroundColor Red; $g4 = $false }
elseif (Test-Path $puiModelPolicy) { Write-Host "  model-policy configuration valid: $puiModelPolicy" }
else { Write-Host "  model-policy configuration not configured (unrestricted)" }

$askGuidance = $Stack.askUserQuestion.guidance | ConvertTo-Json -Depth 10 -Compress
$askGuidanceFile = [System.IO.Path]::GetTempFileName()
try {
  [System.IO.File]::WriteAllText($askGuidanceFile, $askGuidance, [System.Text.UTF8Encoding]::new($false))
  $r = Invoke-NodeConfig -CfgArgs @("set-owned-fields", $askUserConfig, "guidance", "@$askGuidanceFile")
} finally { Remove-Item $askGuidanceFile -Force -ErrorAction SilentlyContinue }
if ($r.exit -ne 0) { Write-Host "  ask-user-question guidance reconciliation failed: $($r.out)" -ForegroundColor Red; $g4 = $false }
else { Write-Host "  ask-user-question guidance configured" }

$reasoningSummaryDefaults = $Stack.reasoningSummaries.modelModes | ConvertTo-Json -Depth 10 -Compress
$reasoningSummaryDefaultsFile = [System.IO.Path]::GetTempFileName()
try {
  [System.IO.File]::WriteAllText($reasoningSummaryDefaultsFile, $reasoningSummaryDefaults, [System.Text.UTF8Encoding]::new($false))
  $r = Invoke-NodeConfig -CfgArgs @("ensure-reasoning-summary-modes", $puiReasoningSummaries, "@$reasoningSummaryDefaultsFile")
} finally { Remove-Item $reasoningSummaryDefaultsFile -Force -ErrorAction SilentlyContinue }
if ($r.exit -ne 0) { Write-Host "  reasoning-summary configuration is invalid and was not overwritten: $($r.out)" -ForegroundColor Red; $g4 = $false }
else { Write-Host "  reasoning-summary modes ready: $puiReasoningSummaries" }

$sessionTitleDefaults = ConvertTo-Json -InputObject @($Stack.sessionTitles.models) -Compress
$sessionTitleDefaultsFile = [System.IO.Path]::GetTempFileName()
try {
  [System.IO.File]::WriteAllText($sessionTitleDefaultsFile, $sessionTitleDefaults, [System.Text.UTF8Encoding]::new($false))
  $r = Invoke-NodeConfig -CfgArgs @("ensure-session-titles", $puiSessionTitles, "@$sessionTitleDefaultsFile")
} finally { Remove-Item $sessionTitleDefaultsFile -Force -ErrorAction SilentlyContinue }
if ($r.exit -ne 0) { Write-Host "  session-title configuration is invalid and was not overwritten: $($r.out)" -ForegroundColor Red; $g4 = $false }
else { Write-Host "  session-title models ready: $puiSessionTitles" }

$subagentDefaults = $Stack.subagents.modelMappings | ConvertTo-Json -Depth 10 -Compress
$subagentDefaultsFile = [System.IO.Path]::GetTempFileName()
try {
  [System.IO.File]::WriteAllText($subagentDefaultsFile, $subagentDefaults, [System.Text.UTF8Encoding]::new($false))
  $r = Invoke-NodeConfig -CfgArgs @("reconcile-model-mappings", $puiSubagentsConfig, "@$subagentDefaultsFile")
} finally { Remove-Item $subagentDefaultsFile -Force -ErrorAction SilentlyContinue }
if ($r.exit -ne 0) { Write-Host "  subagent model mapping reconciliation failed: $($r.out)" -ForegroundColor Red; $g4 = $false }
else { Write-Host "  subagent fuzzy model mappings configured: $puiSubagentsConfig" }

# Apply stack-owned continuation limits and migrate verified legacy ownership to goal review.
$goalCfg = $Stack.goal | ConvertTo-Json -Depth 10 -Compress
$goalCfgFile = [System.IO.Path]::GetTempFileName()
[System.IO.File]::WriteAllText($goalCfgFile, $goalCfg, [System.Text.UTF8Encoding]::new($false))
$r = Invoke-NodeConfig -CfgArgs @("merge-object", $piGoalSettings, "@$goalCfgFile")
Remove-Item $goalCfgFile -Force -ErrorAction SilentlyContinue
if ($r.exit -ne 0) { Write-Host "  pi-goal settings merge failed: $($r.out)" -ForegroundColor Red; $g4 = $false }
$goalPatchScript = Join-Path $ScriptDir "lib\pui-goal-patch.js"
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $goalPatchScript apply-review 2>&1 | ForEach-Object { Write-Host "    $_" }; $goalPatchExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($goalPatchExit -ne 0) { Write-Host "  pi-goal review installation failed" -ForegroundColor Red; Write-Gate G4 "packages" $false; exit 1 }
& node $goalPatchScript verify-review | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "  pi-goal verification failed" -ForegroundColor Red; Write-Gate G4 "packages" $false; exit 1 }

# Verify the node-pty native binding for @99percentpeople/pi-background-tasks.
# node-pty ships prebuilds, so this usually passes; if not, approve and rebuild it.
$nativeCheck = Join-Path $ScriptDir "lib\pui-native-check.js"
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $nativeCheck ensure (Join-Path $piAgentDir "npm") 2>&1 | ForEach-Object { Write-Host "    $_" }; $nativeExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($nativeExit -ne 0) { Write-Host "  pi-background-tasks native (node-pty) binding could not be verified or rebuilt; install aborted. Install the required compiler toolchain and rerun install.ps1." -ForegroundColor Red; $g4 = $false }
$backgroundPatch = Join-Path $ScriptDir "lib\pui-background-tasks-patch.js"
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $backgroundPatch apply 2>&1 | ForEach-Object { Write-Host "    $_" }; $backgroundPatchExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($backgroundPatchExit -ne 0) { Write-Host "  pi-background-tasks compatibility patch could not be applied (version or bundle drift); install aborted." -ForegroundColor Red; $g4 = $false }
else { Write-Host "  pi-background-tasks guidance, runtime isolation, idle activity, and PTY kill guard applied" }
$webAccessPatch = Join-Path $ScriptDir "lib\pui-web-access-patch.js"
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $webAccessPatch apply 2>&1 | ForEach-Object { Write-Host "    $_" }; $webAccessPatchExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($webAccessPatchExit -ne 0) { Write-Host "  pi-web-access compatibility patch could not be applied (version or bundle drift); install aborted." -ForegroundColor Red; $g4 = $false }
else { Write-Host "  pi-web-access provider search limits applied" }
$subagentsPatch = Join-Path $ScriptDir "lib\pui-subagents-patch.js"
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $subagentsPatch apply 2>&1 | Out-Null; $subagentsPatchExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($subagentsPatchExit -ne 0) { Write-Host "  pi-subagents policy patch could not be applied (version or metadata drift); install aborted." -ForegroundColor Red; $g4 = $false }
else { Write-Host "  pi-subagents policy applied" }
# Verify packages are visible (pi list)
$r = Invoke-PiBounded -PiArgs @("list")
if ($r.exit -eq 0) {
  Write-Host "  pi list:"; $r.out -split "`n" | ForEach-Object { if ($_) { Write-Host "    $_" } }
  foreach ($p in @("pi-subagents","pi-web-access","pi-goal","pi-accounts","pi-usage","rpiv-ask-user-question","pi-background-tasks")) {
    if ($r.out -notmatch $p) { Write-Host "  package not visible: $p" -ForegroundColor Yellow }
  }
} else { Write-Host "  pi list failed: $($r.out)" -ForegroundColor Yellow }
Write-Gate G4 "packages" $g4
if (-not $g4) { exit 1 }

# ----------------------------------------------------------------------------
# Phase 5 — Pi default tools (G5)
# ----------------------------------------------------------------------------
Write-Phase 5 "native filesystem tools"
$toolsJson = ($Stack.defaultTools | ForEach-Object { '"'+$_+'"' }) -join ","
$toolsJson = "[$toolsJson]"
$toolsFile = [System.IO.Path]::GetTempFileName()
[System.IO.File]::WriteAllText($toolsFile, $toolsJson, [System.Text.UTF8Encoding]::new($false))
$r = Invoke-NodeConfig -CfgArgs @("default-tools-merge", $piSettings, "@$toolsFile")
Remove-Item $toolsFile -Force -ErrorAction SilentlyContinue
if ($r.exit -ne 0) { Write-Host "  $($r.out)"; Write-Gate G5 "filesystem" $false; exit 1 }
Write-Host "  $($r.out)"
$g5 = $true
if (Test-Path $piSettings) {
  $settings = Get-Content $piSettings -Raw | ConvertFrom-Json
  $dt = $settings.defaultTools
  foreach ($t in $Stack.defaultTools) { if ($dt -notcontains $t) { $g5 = $false } }
} else { $g5 = $false }
# Verify no filesystem MCP installed by PUI (we only added playwright)
Write-Gate G5 "filesystem" $g5
if (-not $g5) { exit 1 }

# ----------------------------------------------------------------------------
# Phase 6 — free keyless web configuration (G6)
# ----------------------------------------------------------------------------
Write-Phase 6 "free keyless web"
$webCfg = @{
  searchRouting = $Stack.webAccess.searchRouting
  fetchRouting = $Stack.webAccess.fetchRouting
  workflow = $Stack.webAccess.workflow
} | ConvertTo-Json -Depth 10 -Compress
$webCfgFile = [System.IO.Path]::GetTempFileName()
[System.IO.File]::WriteAllText($webCfgFile, $webCfg, [System.Text.UTF8Encoding]::new($false))
$r = Invoke-NodeConfig -CfgArgs @("merge-object", $piWebAccess, "@$webCfgFile")
Remove-Item $webCfgFile -Force -ErrorAction SilentlyContinue
if ($r.exit -ne 0) { Write-Host "  $($r.out)"; Write-Gate G6 "free web" $false; exit 1 }
Write-Host "  $($r.out)"

# G6 functional check requires a running pi session with web_access; deferred to G9 smoke/manual gate.
# Here we verify the config is structurally present AND the primary provider is keyless.
$g6 = $true
$wa = Get-Content $piWebAccess -Raw | ConvertFrom-Json
if (-not $wa.searchRouting -or -not $wa.fetchRouting) { $g6 = $false }
if ($wa.searchRouting.providers -notcontains "duckduckgo") { $g6 = $false }
if ($wa.fetchRouting.allowRemoteHostedProviders -ne $false) { $g6 = $false }
# Deterministic keyless route: the primary search provider must be a verified
# zero-key provider (exa or duckduckgo). A foreign primary means an existing
# An existing primary provider would override PUI's keyless route.
$primaryProvider = ""
try { $primaryProvider = [string]$wa.searchRouting.providers[0] } catch { }
if ($primaryProvider -ne "exa" -and $primaryProvider -ne "duckduckgo") {
  if ($KeylessRoute) {
    $providersJson = ($Stack.webAccess.searchRouting.providers | ForEach-Object { '"'+$_+'"' }) -join ","
    $provFile = [System.IO.Path]::GetTempFileName()
    [System.IO.File]::WriteAllText($provFile, "[$providersJson]", [System.Text.UTF8Encoding]::new($false))
    $r = Invoke-NodeConfig -CfgArgs @("prioritize", $piWebAccess, "searchRouting.providers", "@$provFile")
    Remove-Item $provFile -Force -ErrorAction SilentlyContinue
    if ($r.exit -eq 0) {
      Write-Host "  keyless route promoted to primary (-KeylessRoute): exa, duckduckgo first; user providers preserved after."
      Write-Host "  $($r.out)"
    } else {
      Write-Host "  prioritize failed: $($r.out)" -ForegroundColor Red; $g6 = $false
    }
  } else {
    Write-Host "  WARNING: existing primary search provider '$primaryProvider' overrides PUI's keyless route." -ForegroundColor Yellow
    Write-Host "    PUI cannot certify the keyless default with this configuration." -ForegroundColor Yellow
    Write-Host "    Re-run with -KeylessRoute to promote exa/duckduckgo to primary (user providers are kept, not deleted)." -ForegroundColor Yellow
    $g6 = $false
  }
}
Write-Gate G6 "free web (config)" $g6
if (-not $g6) { exit 1 }

# ----------------------------------------------------------------------------
# Phase 7 — MCP + Playwright (G7)
# ----------------------------------------------------------------------------
Write-Phase 7 "MCP + Playwright"
& node $Lib "apply-mcp" $mcpNative $mcpShared $piSettings | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Gate G7 "mcp (config)" $false; exit 1 }
& node $Lib "verify-mcp" $mcpNative $mcpShared $piSettings | Out-Null
$g7 = $LASTEXITCODE -eq 0
Write-Gate G7 "mcp (config)" $g7
if (-not $g7) { exit 1 }

# ----------------------------------------------------------------------------
# Phase 8 — Windows app and logon integration (G8)
# ----------------------------------------------------------------------------
if (-not $NoPwa) {
  Write-Phase 8 "Windows app integration"
  $app = Set-PuiAppMode -Prepared $prepared
  Start-InstalledApp $app
  Write-Gate G8 "app route" $true
} else {
  Write-Phase 8 "Windows app integration (skipped via -NoPwa)"
  Write-Host "  Pi Web installed; manual start: pi-web"
  Write-Gate G8 "app route (skipped)" $true
}

# ----------------------------------------------------------------------------
# Phase 9 — end-to-end validation (G9)
# ----------------------------------------------------------------------------
Write-Phase 9 "end-to-end smoke"
$g9 = $true
$smoke = @()

# 1. Pi CLI starts
$r = Invoke-PiBounded -PiArgs @("--version")
if ($r.exit -eq 0) { $smoke += "[PASS] 1. pi --version: $($r.out.Trim())" } else { $smoke += "[FAIL] 1. pi --version"; $g9 = $false }

# 2. Pi Web serves
if ($NoPwa) {
  $smoke += "[SKIP] 2. pi-web health (no-pwa; not started)"
} else {
  $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
  try { $resp = Invoke-WebRequest $piWebUrl -TimeoutSec 5 -UseBasicParsing; if ($resp.StatusCode -eq 200) { $smoke += "[PASS] 2. pi-web serves local page" } else { $smoke += "[FAIL] 2. pi-web status $($resp.StatusCode)"; $g9 = $false } }
  catch { $smoke += "[FAIL] 2. pi-web health: $_"; $g9 = $false }
  finally { $ErrorActionPreference = $prev }
}

# 3. runtime parity
$piVer = ((Invoke-PiBounded -PiArgs @("--version")).out -replace '[^0-9.]','')
$pwCA = Get-PiWebCodingAgentVersion
if ($pwCA -and $piVer -eq $pwCA) { $smoke += "[PASS] 3. runtime parity ($piVer)" }
elseif (-not $pwCA) { $smoke += "[WARN] 3. runtime parity (pi-web coding-agent version not resolvable)" }
else { $smoke += "[WARN] 3. runtime parity: pi=$piVer vs pi-web=$pwCA" }

# 4. Required Pi packages load
$r = Invoke-PiBounded -PiArgs @("list")
$piListStr = ""
if ($r.exit -eq 0) {
  $piListStr = $r.out
  $allPkg = $true
  foreach ($p in @("pi-subagents","pi-web-access","pi-goal","pi-accounts","pi-usage","rpiv-ask-user-question","pi-background-tasks")) { if ($r.out -notmatch $p) { $allPkg = $false } }
  if ($allPkg) { $smoke += "[PASS] 4. all required packages visible" } else { $smoke += "[FAIL] 4. missing packages"; $g9 = $false }
} else { $smoke += "[FAIL] 4. pi list failed"; $g9 = $false }

# 5/6. filesystem tools (read/find/grep) — structural check; functional needs a pi session.
$st = Get-Content $piSettings -Raw | ConvertFrom-Json
$dtOk = ($Stack.defaultTools | Where-Object { $st.defaultTools -notcontains $_ }).Count -eq 0
if ($dtOk) { $smoke += "[PASS] 5/6. defaultTools present (read/find/grep/ls)" } else { $smoke += "[FAIL] 5/6. missing defaultTools"; $g9 = $false }

# 7/8. web keyless — functional check requires a running pi session with no creds.
# Structural verification already done in G6. Mark as structural-pass, functional deferred.
$wa = Get-Content $piWebAccess -Raw | ConvertFrom-Json
if ($wa.searchRouting.providers -contains "duckduckgo" -and $wa.fetchRouting.allowRemoteHostedProviders -eq $false) {
  $smoke += "[PASS] 7/8. keyless web routing configured (duckduckgo + http only)"
} else { $smoke += "[FAIL] 7/8. keyless web misconfigured"; $g9 = $false }

# 11. Playwright MCP entry present
& node $Lib "verify-mcp" $mcpNative $mcpShared $piSettings | Out-Null
if ($LASTEXITCODE -eq 0) { $smoke += "[PASS] 11. playwright MCP entry present" }
else { $smoke += "[FAIL] 11. playwright MCP missing"; $g9 = $false }

# 12. pi-goal extension loaded (structural — package visible)
if ($piListStr -match "pi-goal") { $smoke += "[PASS] 12. pi-goal package visible" }
else { $smoke += "[FAIL] 12. pi-goal not visible"; $g9 = $false }
if ($piListStr -match "pi-background-tasks") { $smoke += "[PASS] 13. pi-background-tasks package visible" }
else { $smoke += "[FAIL] 13. pi-background-tasks not visible"; $g9 = $false }

# 9/10. subagent smoke — deferred to manual release gate (requires a live model session).
$smoke += "[DEFERRED] 9/10. two parallel subagents + retrieval — manual release gate (needs live model)"

# 13. Pi Web uses same normal Pi environment — architectural by design;
#     live same-config verification is part of the manual release gate.
$smoke += "[INFO] 13. Pi Web reads ~/.pi/agent by design; same-config verification deferred to manual release gate"

# 14. Windows native — no WSL
$wslDeps = @("wsl","wsl.exe") | Where-Object { Test-Command $_ }
if ($wslDeps.Count -eq 0) { $smoke += "[PASS] 14. no WSL dependency in PUI run" }
else { $smoke += "[PASS] 14. WSL present on machine but PUI does not use it" }

# An already-open Desktop window is expected during a same-revision reinstall.
if (-not $NoPwa) {
  $verified = Get-PuiAppMode -Verify -Stack $Stack
  if ($verified.Mode -ne $app.Mode) { throw "The Windows app mode changed during installation" }
  $smoke += "[PASS] 15. Windows app integration verified ($($verified.Mode))"
}

$smoke | ForEach-Object { Write-Host "  $_" }
Write-Gate G9 "acceptance smoke" $g9

# ----------------------------------------------------------------------------
# Summary
# ----------------------------------------------------------------------------
Write-Host "`n=== PUI install summary ===" -ForegroundColor Cyan
$script:GateResults.GetEnumerator() | ForEach-Object {
  $status = if ($_.Value) { "PASS" } else { "FAIL" }
  $color = if ($_.Value) { "Green" } else { "Red" }
  Write-Host "  $($_.Key): $status" -ForegroundColor $color
}

if ($script:Failures.Count -gt 0) {
  Write-Host "`nFailed gates: $($script:Failures -join ', ')" -ForegroundColor Red
  exit 1
}

if ($app) {
  Complete-PuiAppMode -App $app
  $appCommitted = $true
}
$recoverBackend = $false
$script:SessionCommunicationPatchCommitted = $true
if ($script:SessionCommunicationPatchSnapshot) { Remove-Item $script:SessionCommunicationPatchSnapshot -Recurse -Force -ErrorAction SilentlyContinue; $script:SessionCommunicationPatchSnapshot = $null }
Exit-PuiLifecycle $installLock
$installLock = $null
if ($app) { Open-InstalledApp $app }
Write-Host "`nPUI setup complete. Pi remains the runtime; the update extension and Pi Web integration stay installed, along with the skill-loader extension." -ForegroundColor Green
Write-Host "Run ./doctor.ps1 anytime for diagnostics." -ForegroundColor Green
} finally {
  try {
    if ($prepared -and -not $appCommitted) { Undo-PuiAppMode -App $prepared }
    if ($script:SessionCommunicationPatchSnapshot -and -not $script:SessionCommunicationPatchCommitted) {
      $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
      try { & node (Join-Path $ScriptDir "lib\pui-session-communication-patch.js") restore-snapshot $script:SessionCommunicationPatchSnapshot $piWebPkgRoot 2>&1 | Out-Null; $restoreExit = $LASTEXITCODE }
      finally { $ErrorActionPreference = $prev }
      if ($restoreExit -eq 0) { Remove-Item $script:SessionCommunicationPatchSnapshot -Recurse -Force -ErrorAction SilentlyContinue }
      else { Write-Host "  FAILED to restore Pi Web session communication artifacts; recovery snapshot retained at $script:SessionCommunicationPatchSnapshot" -ForegroundColor Red }
    }
    if ($recoverBackend) {
      try {
        Start-PiWebHidden -App $previousApp -Reuse
        if (-not (Wait-PiWebHealthy)) { throw "Pi Web did not become healthy at $piWebUrl" }
      } catch { Write-Host "  Failed to restore the previous Pi Web backend: $_" -ForegroundColor Red }
    }
  } finally {
    if ($installLock) { Exit-PuiLifecycle $installLock }
    Wait-IfInteractive
  }
}
