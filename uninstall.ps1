#requires -Version 5.1
<#
.SYNOPSIS
  PUI uninstaller for native Windows. Removes only PUI-added integration by default.
  Preserves user projects, sessions, model auth, AGENTS.md, skills, prompts, themes,
  and unrelated Pi configuration. Leaves Pi and Pi Web installed unless -Full is given.
.PARAMETER Full
  Also uninstall Pi packages, pi-web, and pi itself after removing PUI integration.
#>
[CmdletBinding()]
param([switch]$Full)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if ($env:PI_CODING_AGENT_DIR) {
  & node (Join-Path $ScriptDir "lib\pui-config.js") assert-default-profile
  if (-not $?) { exit 1 }
}
$Stack = Get-Content (Join-Path $ScriptDir "stack.json") -Raw | ConvertFrom-Json
$Lib = Join-Path $ScriptDir "lib\pui-config.js"

function Wait-IfInteractive {
  if ($env:PUI_NONINTERACTIVE) { return }
  try { Write-Host ""; Read-Host -Prompt "Press Enter to close this window" | Out-Null } catch {}
}

try {

$env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")

function Expand-Path($p) { if ($p -match '^~') { return (Join-Path $env:USERPROFILE ($p -replace '^~[\\/]?','')) }; return $p }

Write-Host "=== PUI uninstall (Windows) ===" -ForegroundColor Cyan

$mcpNative = Expand-Path $Stack.configPaths.mcpNative
& node $Lib "assert-safe-mcp-backup" $mcpNative | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Unsafe native MCP config" }
if (Test-Path -LiteralPath $mcpNative) {
  & node $Lib "validate" $mcpNative | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Invalid native MCP config" }
}

# Full removal invokes pi remove, which rewrites the agent settings.
if ($Full) {
  $pkgs = @(& node (Join-Path $ScriptDir "lib\pui-release.js") effective $ScriptDir piPackages)
  if ($LASTEXITCODE -ne 0) { exit 1 }
  $settingsFile = Expand-Path $Stack.configPaths.piSettings
  & node $Lib "assert-safe-mcp-backup" $settingsFile | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Unsafe Pi settings" }
  & node $Lib "backup" $settingsFile | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Pi settings backup failed" }
  & node -e '
    const r = require(process.argv[1]).readJsonSafe(process.argv[2]);
    if (!r.ok || (r.value.packages !== undefined && !Array.isArray(r.value.packages))) process.exit(1);
  ' $Lib $settingsFile
  if ($LASTEXITCODE -ne 0) { throw "Invalid Pi settings or packages list" }
}

# 1. remove Pi Web autostart created by PUI (Startup folder launcher). Compare
# complete canonical content so drifted/user-modified files are preserved.
$startupFolder = [Environment]::GetFolderPath("Startup")
$launcherVbs = Join-Path $startupFolder "pui-piweb.vbs"
$launcherBat = Join-Path $startupFolder "pui-piweb.bat"
$piWebCmd = "$env:APPDATA\npm\pi-web.cmd"
$vbsContent = @"
Set WshShell = CreateObject("WScript.Shell")
WshShell.Run "cmd /c set PI_WEB_SKIP_VERSION_CHECK=1&&""$piWebCmd"" --no-open", 0, False
"@
$batContent = "@echo off`r`nset PI_WEB_SKIP_VERSION_CHECK=1`r`n`"%APPDATA%\npm\pi-web.cmd`" --no-open`r`n"
if (Test-Path $launcherVbs) {
  if (([System.IO.File]::ReadAllText($launcherVbs) -ceq $vbsContent)) {
    Write-Host "  removing canonical autostart launcher: $launcherVbs"
    Remove-Item $launcherVbs -Force
  } else {
    Write-Host "  autostart launcher differs from the complete canonical shape; preserving (user-owned): $launcherVbs" -ForegroundColor Yellow
  }
}
if (Test-Path $launcherBat) {
  if (([System.IO.File]::ReadAllText($launcherBat) -ceq $batContent)) {
    Write-Host "  removing canonical legacy autostart launcher: $launcherBat"
    Remove-Item $launcherBat -Force
  } else {
    Write-Host "  legacy autostart launcher differs from the complete canonical shape; preserving (user-owned): $launcherBat" -ForegroundColor Yellow
  }
}
if (-not (Test-Path $launcherVbs) -and -not (Test-Path $launcherBat)) { Write-Host "  no canonical autostart launcher found" }

# Stop only processes launched from the globally installed Pi Web package. This
# releases Windows' file locks before a full npm uninstall and matches the
# LaunchAgent/systemd stop performed by the Unix uninstaller.
$piWebProcesses = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
  $_.CommandLine -match '[\\/]node_modules[\\/]@agegr[\\/]pi-web[\\/]' -or
  $_.CommandLine -match '[\\/]npm[\\/]pi-web\.cmd(?:"|\s)'
}
foreach ($process in $piWebProcesses) {
  Write-Host "  stopping Pi Web process $($process.ProcessId)"
  Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
}
if ($piWebProcesses) { Start-Sleep -Milliseconds 500 }

# 2. PWA browser app — cannot be removed safely/specifically by a CLI script.
Write-Host "  PWA browser app: remove manually from the browser's app/shortcut settings if installed." -ForegroundColor Yellow

# 3. remove PUI-created Playwright MCP entry (only if it still matches PUI-managed shape)
if (Test-Path -LiteralPath $mcpNative) {
  $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
  try { & node $Lib "remove-server" $mcpNative $Stack.mcp.serverName | Out-Null; $mcpExit = $LASTEXITCODE }
  finally { $ErrorActionPreference = $prev }
  if ($mcpExit -eq 2) { Write-Host "  Playwright edited, preserving." } elseif ($mcpExit -ne 0) { throw "MCP removal failed" }
}

$askUserConfigs = @(& node $Lib "config-candidate-paths" ([string]$Stack.configPaths.askUserQuestion) ([string]$Stack.askUserQuestion.configRelativePath) 2>&1)
$askGuidance = $Stack.askUserQuestion.guidance | ConvertTo-Json -Depth 10 -Compress
$askGuidanceFile = [System.IO.Path]::GetTempFileName()
try {
  [System.IO.File]::WriteAllText($askGuidanceFile, $askGuidance, [System.Text.UTF8Encoding]::new($false))
  foreach ($askUserConfig in @($askUserConfigs | ForEach-Object { $_.ToString().Trim() } | Where-Object { $_ } | Select-Object -Unique)) {
    if (-not (Test-Path $askUserConfig)) { continue }
    $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    try { & node $Lib "remove-owned-fields" $askUserConfig "guidance" "@$askGuidanceFile" 2>&1 | Out-Null; $askRemoveExit = $LASTEXITCODE }
    finally { $ErrorActionPreference = $prev }
    if ($askRemoveExit -eq 0) {
      Write-Host "  backed up and removed PUI-managed ask-user-question guidance from $askUserConfig"
    } elseif ($askRemoveExit -eq 2) {
      Write-Host "  ask-user-question guidance differs from the PUI-managed shape; preserving (user-owned)." -ForegroundColor Yellow
    } else {
      Write-Host "  could not inspect ask-user-question guidance; preserving $askUserConfig." -ForegroundColor Yellow
    }
  }
} finally { Remove-Item $askGuidanceFile -Force -ErrorAction SilentlyContinue }

# 3b. Restore original pi-web files (undo PUI branding/icon overrides).
try {
  $globalRoot = & npm root -g
  $piWebRoot = Join-Path (Join-Path $globalRoot "@agegr") "pi-web"
  $standalonePiRoot = Join-Path $globalRoot "@earendil-works\pi-coding-agent"
  $sessionCommunicationPatch = Join-Path $ScriptDir "lib\pui-session-communication-patch.js"
  $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
  try { & node $sessionCommunicationPatch remove $piWebRoot 2>&1 | Out-Null; $sessionCommunicationRemoveExit = $LASTEXITCODE }
  finally { $ErrorActionPreference = $prev }
  if ($sessionCommunicationRemoveExit -ne 0) { Write-Host "  session communication broker patch differs from its owned shape; preserving." -ForegroundColor Yellow }
  $reasoningPatchScript = Join-Path $ScriptDir "lib\pui-reasoning-summary-patch.js"
  $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
  try { & node $reasoningPatchScript remove $piWebRoot $standalonePiRoot $ScriptDir 2>&1 | Out-Null; $reasoningRemoveExit = $LASTEXITCODE }
  finally { $ErrorActionPreference = $prev }
  if ($reasoningRemoveExit -ne 0) { Write-Host "  reasoning-summary patch differs from its owned shape; preserving." -ForegroundColor Yellow }
  if (Test-Path $piWebRoot) {
    $backportScript = Join-Path $ScriptDir "lib\pui-pi-8782-backport.js"
    $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    try { & node $backportScript remove $piWebRoot 2>&1 | Out-Null; $backportRemoveExit = $LASTEXITCODE }
    finally { $ErrorActionPreference = $prev }
    if ($backportRemoveExit -ne 0) { Write-Host "  Pi virtual compaction steering patch differs from its owned shape; preserving." -ForegroundColor Yellow }
    & node (Join-Path $ScriptDir "lib\pui-web-integration.js") remove $ScriptDir $piWebRoot | Out-Null
    if ($LASTEXITCODE -ne 0) { Write-Host "  PUI update integration differs from its owned shape; preserving." -ForegroundColor Yellow }
    Get-ChildItem $piWebRoot -Recurse -Filter "*.pui-created" -File -ErrorAction SilentlyContinue | ForEach-Object {
      $created = $_.FullName -replace '\.pui-created$', ''
      if (Test-Path $created) { Remove-Item $created -Force }
      Remove-Item $_.FullName -Force
      Write-Host "  removed PUI-created asset: $([IO.Path]::GetFileName($created))"
    }
    Get-ChildItem $piWebRoot -Recurse -Filter "*.pui-original" -File -ErrorAction SilentlyContinue | ForEach-Object {
      $orig = $_.FullName -replace '\.pui-original$', ''
      Copy-Item $_.FullName $orig -Force
      Remove-Item $_.FullName -Force
      Write-Host "  restored original: $($_.Name -replace '\.pui-original$', '')"
    }
  }
} catch { Write-Host "  icon/branding restore skipped: $_" -ForegroundColor Yellow }

& node (Join-Path $ScriptDir "lib\pui-goal-patch.js") remove | Out-Null
if ($LASTEXITCODE -eq 2) { Write-Host "  pi-goal patch could not verify ownership, preserving files." -ForegroundColor Yellow } elseif ($LASTEXITCODE -ne 0) { throw "pi-goal restoration failed" }
$backgroundPatch = Join-Path $ScriptDir "lib\pui-background-tasks-patch.js"
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $backgroundPatch remove 2>&1 | Out-Null; $backgroundRemoveExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($backgroundRemoveExit -eq 0) { Write-Host "  removed the PUI-owned pi-background-tasks compatibility patch when present" }
else { Write-Host "  pi-background-tasks compatibility patch differs from its PUI-owned shape; preserving." -ForegroundColor Yellow }
$webAccessPatch = Join-Path $ScriptDir "lib\pui-web-access-patch.js"
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $webAccessPatch remove 2>&1 | Out-Null; $webAccessRemoveExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($webAccessRemoveExit -eq 0) { Write-Host "  removed the PUI-owned pi-web-access compatibility patch when present" }
elseif ($webAccessRemoveExit -eq 2) { Write-Host "  pi-web-access compatibility patch differs from its PUI-owned shape; preserving." -ForegroundColor Yellow }
else { throw "pi-web-access restoration failed" }
$subagentsPatch = Join-Path $ScriptDir "lib\pui-subagents-patch.js"
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
try { & node $subagentsPatch remove 2>&1 | Out-Null; $subagentsRemoveExit = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
if ($subagentsRemoveExit -eq 0) { Write-Host "  removed the PUI-owned pi-subagents policy patch when present" }
else { Write-Host "  pi-subagents policy patch differs from its PUI-owned shape; preserving." -ForegroundColor Yellow }

& node (Join-Path $ScriptDir "lib\pui-update-extension.js") remove $ScriptDir | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI update extension differs from its owned shape; preserving." -ForegroundColor Yellow }
& node (Join-Path $ScriptDir "lib\pui-skill-loader-extension.js") remove $ScriptDir | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI skill loader extension differs from its owned shape; preserving." -ForegroundColor Yellow }
& node (Join-Path $ScriptDir "lib\pui-reasoning-summary-extension.js") remove $ScriptDir | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI reasoning-summary extension differs from its owned shape; preserving." -ForegroundColor Yellow }
& node (Join-Path $ScriptDir "lib\pui-session-title-extension.js") remove $ScriptDir | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI session-title extension differs from its owned shape; preserving." -ForegroundColor Yellow }
& node (Join-Path $ScriptDir "lib\pui-session-communication-extension.js") remove $ScriptDir | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI session communication extension differs from its owned shape; preserving." -ForegroundColor Yellow }
& node (Join-Path $ScriptDir "lib\pui-model-catalog-extension.js") remove $ScriptDir | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI model catalog extension differs from its owned shape; preserving." -ForegroundColor Yellow }
& node (Join-Path $ScriptDir "lib\pui-model-policy-extension.js") remove $ScriptDir | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "  PUI model policy extension differs from its owned shape; preserving." -ForegroundColor Yellow }
Write-Host "  Preserved: PUI model-policy configuration (user policy is never removed)." -ForegroundColor Green

# 4. optionally remove PUI-selected Pi packages
if ($Full) {
  Write-Host "  -Full: removing PUI-selected Pi packages..."
  $managedPackages = $pkgs + @($Stack.retiredPiPackages) | Select-Object -Unique
  $configured = if (Test-Path -LiteralPath $settingsFile) { (Get-Content -LiteralPath $settingsFile -Raw | ConvertFrom-Json).packages } else { @() }
  foreach ($spec in $managedPackages) {
    $removeSpec = $spec -replace '@\d+\.\d+\.\d+$',''
    # After migration, any adapter registration belongs to the user.
    if ($removeSpec -eq "npm:pi-mcp-adapter") { continue }
    if (-not ($configured | Where-Object { $_ -is [string] -and ($_ -ceq $removeSpec -or $_.StartsWith("$removeSpec@")) })) { continue }
    Write-Host "    pi remove $removeSpec"
    & pi remove $removeSpec | ForEach-Object { Write-Host "      $_" }
    if ($LASTEXITCODE -ne 0) { throw "Failed to remove $removeSpec" }
  }
  Write-Host "  -Full: uninstalling pi-web and pi (npm globals)..."
  & npm uninstall -g "@agegr/pi-web" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Failed to remove Pi Web" }
  & npm uninstall -g "@earendil-works/pi-coding-agent" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Failed to remove Pi" }
} else {
  Write-Host "  Pi packages, pi-web, and pi are left installed (use -Full to remove them too)." -ForegroundColor DarkGray
}

# 5. leave user data intact: sessions, model auth, AGENTS.md, skills, prompts, themes.
Write-Host "  Preserved: ~/.pi/agent (sessions, settings, auth, skills, prompts, themes)." -ForegroundColor Green
Write-Host "  Preserved: unrelated MCP servers and pi-web-access settings." -ForegroundColor Green
Write-Host "  Preserved: pi and pi-web (unless -Full)." -ForegroundColor Green

Write-Host "`nPUI uninstall complete." -ForegroundColor Green
} finally { Wait-IfInteractive }
