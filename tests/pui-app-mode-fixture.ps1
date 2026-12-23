param([string]$Fixture)
$ErrorActionPreference = "Stop"
$env:APPDATA = $env:LOCALAPPDATA = $env:TEMP = $env:TMP = $Fixture
. (Join-Path $PSScriptRoot '..\lib\pui-app-mode.ps1')
function Get-PuiStartupApproval([string]$Name) { return $script:approval[$Name] }
$script:approval = @{}
function Get-PuiAppFolders {
  [pscustomobject]@{ Local=$Fixture; Startup=(Join-Path $Fixture "startup"); Programs=(Join-Path $Fixture "menu") }
}
$null = New-Item -ItemType Directory -Path (Join-Path $Fixture lib)
$script:probes = @()
$script:builds = 0
@'
function Get-PuiDesktopMissingPrerequisite([bool]$Build) {
  $script:probes += $Build
  if ($script:missing) { 'fixture runtime unavailable' }
}
function Build-PuiDesktop {
  param([string]$Root, [string]$Destination, $Stack)
  $script:builds += 1
  if ($Stack.fail) { throw 'fixture compiler failure' }
  foreach ($name in @('PUI.exe','Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll','LICENSE.txt')) {
    [IO.File]::WriteAllText((Join-Path $Destination $name), $name)
  }
  [IO.File]::Copy((Join-Path $Root 'probe.exe'), (Join-Path $Destination 'PUI.exe'), $true)
}
'@ | Set-Content -LiteralPath (Join-Path $Fixture 'lib\pui-desktop-build.ps1')
Add-Type -OutputAssembly (Join-Path $Fixture 'probe.exe') -OutputType ConsoleApplication -TypeDefinition @'
using System.IO;
public class Probe {
  public static int Main(string[] args) {
    var root = Path.GetTempPath();
    File.AppendAllText(Path.Combine(root, "closed"), args[0]);
    return File.Exists(Path.Combine(root, "pui-update.lock")) &&
      File.Exists(Path.Combine(root, @"PUI\app-mode.lock")) ? 0 : 1;
  }
}
'@
$stack = @{desktop=@{revision=1}}
$foreign = Join-Path $Fixture 'Programs\PUI\PUI.exe'
$null = New-Item -ItemType Directory -Path (Split-Path $foreign)
[IO.File]::WriteAllText($foreign, "unowned")
try { Get-PuiAppMode -Preflight; throw 'accepted unrelated desktop executable' }
catch { if ($_.Exception.Message -notmatch 'Unowned desktop files') { throw } }
if ((Get-PuiAppMode -Preflight -Mode web).Mode -ne 'Legacy') { throw 'Web opt-out failed' }
$script:missing = $true
try { Prepare-PuiAppMode -Root $Fixture -Stack $stack; throw 'missing dependency ignored' }
catch { if ($_.Exception.Message -notmatch 'fixture runtime unavailable') { throw } }
$prepared = Prepare-PuiAppMode -Root $Fixture -Stack $stack -AllowWebFallback -WarningVariable warning
if ("$warning" -notmatch 'fixture runtime unavailable' -or $prepared.Mode -ne 'Web' -or $prepared.Previous.Mode -ne 'Legacy') {
  throw 'failed to select Web before checking Desktop ownership'
}
$web = Set-PuiAppMode -Prepared $prepared
if ($web.Mode -ne 'Web' -or $script:builds -or [IO.File]::ReadAllText($foreign) -ne 'unowned') { throw 'Web affected Desktop' }
Complete-PuiAppMode -App $web
$script:probes = @()
$prepared = Prepare-PuiAppMode -Root $Fixture -Stack $stack -Update
if ($prepared.Mode -ne 'Web' -or $script:probes.Count) { throw 'recorded Web probed Desktop' }
Undo-PuiAppMode -App $prepared
$prepared = Prepare-PuiAppMode -Root $Fixture -Stack $stack -Mode Web -Rebuild
if ($script:probes.Count) { throw 'explicit Web probed Desktop' }
Undo-PuiAppMode -App $prepared
Remove-PuiAppMode
$script:missing = $false
Remove-Item -LiteralPath $foreign
$prepared = Prepare-PuiAppMode -Root $Fixture -Stack $stack
if ($script:builds -ne 1 -or (Test-Path $foreign) -or (Get-PuiAppMode).Mode -ne 'Legacy') { throw 'staging changed the installation' }
Undo-PuiAppMode -App $prepared
if (Get-ChildItem -LiteralPath (Join-Path $Fixture PUI) -Directory) { throw 'deferred build left staging artifacts' }
$prepared = Prepare-PuiAppMode -Root $Fixture -Stack $stack
$app = Set-PuiAppMode -Prepared $prepared
if ($script:builds -ne 2 -or ($script:probes -join ',') -ne 'True,True') { throw 'duplicate or missing build' }
if (!$app.Healthy -or $app.Mode -ne "Desktop" -or !(Test-Path $app.Exe)) { throw 'failed to build' }
Complete-PuiAppMode -App $app
$script:missing = $true
$script:probes = @()
foreach ($update in @($true,$false)) {
  $prepared = Prepare-PuiAppMode -Root $Fixture -Stack $stack -Update:$update -AllowWebFallback
  if ($prepared.Mode -ne 'Desktop' -or $prepared.build -or $script:probes.Count -or $script:builds -ne 2) {
    throw 'matching Desktop checked build dependencies or fell back to Web'
  }
  Undo-PuiAppMode -App $prepared
}
$stack.desktop.revision = 2
$script:approval["PUI.lnk"] = 3
$prepared = Prepare-PuiAppMode -Root $Fixture -Stack $stack -Update -AllowWebFallback
if (($script:probes -join ',') -ne 'True' -or $script:builds -ne 2) { throw 'revision change failed to preflight build' }
$web = Set-PuiAppMode -Prepared $prepared
if ($web.Mode -ne 'Web' -or (Test-Path (Join-Path $Fixture closed))) { throw 'fallback launched an unusable executable' }
if ($web.Autostart -or (Test-Path (Join-Path $Fixture 'startup\pui-piweb.vbs'))) { throw 'fallback enabled disabled startup' }
Undo-PuiAppMode -App $prepared
$stack.desktop.revision = 1
$script:approval.Remove("PUI.lnk")
$script:missing = $false
$w = New-Object -ComObject WScript.Shell
$link = $w.CreateShortcut((Join-Path $Fixture "startup\PUI.lnk"))
if ($link.TargetPath -ne $app.Exe -or $link.Arguments -ne '--background') { throw 'bad startup' }
$link = $w.CreateShortcut((Join-Path $Fixture "menu\PUI.lnk"))
if ($link.TargetPath -ne $app.Exe -or $link.Arguments) { throw 'bad menu' }
$stack.fail = $true
try { Set-PuiAppMode -Root $Fixture -Stack $stack -Rebuild; throw 'missing error' }
catch { if ($_.Exception.Message -notmatch 'fixture compiler failure') { throw } }
try { Prepare-PuiAppMode -Root $Fixture -Stack $stack -Rebuild -AllowWebFallback; throw 'missing error' }
catch { if ($_.Exception.Message -notmatch 'fixture compiler failure') { throw } }
$check = Get-PuiAppMode -Stack $stack -Verify
if (!$check.Healthy) { throw 'failed to preserve app' }
$closed = Join-Path $Fixture 'closed'
foreach ($lock in @('pui-update.lock', 'PUI\app-mode.lock')) {
  $file = Join-Path $Fixture $lock
  [IO.File]::WriteAllText($file, (@{id="active";pid=$PID} | ConvertTo-Json))
  try { Remove-PuiAppMode; throw 'uninstall accepted lock' }
  catch { if ($_.Exception.Message -notmatch 'in progress') { throw } }
  if ((Test-Path $closed) -or !(Test-Path $app.Exe)) { throw 'closed or removed during update' }
  Remove-Item -LiteralPath $file
}
Remove-PuiAppMode
if ([IO.File]::ReadAllText($closed) -ne '--close-window' -or (Test-Path $app.Exe)) { throw 'uninstall failed' }
$stack.fail = $false
$lock = Join-Path $Fixture 'pui-update.lock'
[IO.File]::WriteAllText($lock, (@{id="install";pid=$PID;purpose="install"} | ConvertTo-Json))
$web = Set-PuiAppMode -Root $Fixture -Stack $stack -Mode Web
Complete-PuiAppMode -App $web
Remove-Item -LiteralPath $lock
Remove-Item -LiteralPath (Join-Path $Fixture 'PUI\app-mode.json')
$vbs = Join-Path $Fixture 'startup\pui-piweb.vbs'
$original = [IO.File]::ReadAllBytes($vbs)
[IO.File]::WriteAllText($vbs, "edited")
try { Get-PuiAppMode -Preflight; throw 'accepted edited Startup launcher' }
catch { if ($_.Exception.Message -notmatch 'Modified Startup launcher') { throw } }
[IO.File]::WriteAllBytes($vbs, $original)
$script:approval["pui-piweb.vbs"] = 3
if ((Get-PuiAppMode).Autostart) { throw 'disabled VBS reported active' }
if ((Get-PuiAppMode -Preflight).Autostart) { throw 'preflight ignored disabled VBS' }
$desktop = Set-PuiAppMode -Root $Fixture -Stack $stack -Update
Complete-PuiAppMode -App $desktop
if ($desktop.Autostart -or (Test-Path (Join-Path $Fixture 'startup\PUI.lnk'))) { throw 'migration enabled disabled startup' }
$script:approval["pui-piweb.vbs"] = 2
$desktop = Set-PuiAppMode -Root $Fixture -Stack $stack
Complete-PuiAppMode -App $desktop
$script:approval["PUI.lnk"] = 7
if ((Get-PuiAppMode -Verify -Stack $stack).Autostart) { throw 'disabled shortcut reported active' }
$script:approval["PUI.lnk"] = 6
if (!(Get-PuiAppMode -Verify -Stack $stack).Autostart) { throw 'approved shortcut missing' }
Remove-Item -LiteralPath (Join-Path $Fixture 'Programs\PUI\LICENSE.txt')
if ((Get-PuiAppMode).Healthy) { throw 'missing license not detected' }
$script:missing = $true
$prepared = Prepare-PuiAppMode -Root $Fixture -Stack $stack -Update -AllowWebFallback
if ($prepared.Mode -ne 'Web' -or $prepared.Previous.Healthy) { throw 'damaged Desktop skipped repair prerequisites' }
Undo-PuiAppMode -App $prepared
$script:missing = $false
Remove-PuiAppMode -StopBackend
if ([IO.File]::ReadAllText($closed) -ne '--close-window--stop--close-window') { throw 'verified desktop did not stop and close with missing license' }
$bat = Join-Path $Fixture 'startup\pui-piweb.bat'
$content = '@echo off', 'set PI_WEB_SKIP_VERSION_CHECK=1', '"%APPDATA%\npm\pi-web.cmd" --no-open', ''
[IO.File]::WriteAllText($bat, ($content -join [Environment]::NewLine), [Text.Encoding]::Unicode)
$script:approval["pui-piweb.bat"] = 3
if ((Get-PuiAppMode -Preflight).Autostart) { throw 'disabled BAT reported active' }
$desktop = Set-PuiAppMode -Root $Fixture -Stack $stack -Update
if ($desktop.Autostart -or (Test-Path $bat)) { throw 'disabled BAT not retired correctly' }
Undo-PuiAppMode -App $desktop
if (!(Test-Path $bat)) { throw 'missing BAT on rollback' }
Remove-PuiAppMode
[IO.File]::WriteAllText($lock, (@{id="rollback"; pid=$PID} | ConvertTo-Json))
$status = Join-Path $Fixture 'pui-update-status.json'
[IO.File]::WriteAllText($status, (@{id="rollback";phase="restoring"} | ConvertTo-Json))
$script:missing = $true
$script:probes = @()
[IO.File]::WriteAllText($foreign, "unowned")
$rollback = Set-PuiAppMode -Root $Fixture -Stack $stack -Update -PreviousVersion "1.5.0"
if ($rollback.Mode -ne 'Legacy') { throw 'rollback migrated a missing app record' }
Complete-PuiAppMode -App $rollback
Undo-PuiAppMode -App $rollback
if ($script:probes.Count -or [IO.File]::ReadAllText($foreign) -ne 'unowned') { throw 'rollback touched unrelated Desktop integration' }
if ((Get-PuiAppMode -Preflight).Mode -ne 'Legacy') { throw 'recovery preflight rejected Legacy' }
[IO.File]::WriteAllText($vbs, "modified")
try { Set-PuiAppMode -Root $Fixture -Stack $stack -Update; throw 'rollback accepted a modified launcher' }
catch { if ($_.Exception.Message -notmatch 'Modified Startup launcher') { throw } }
if ([IO.File]::ReadAllText($vbs) -ne 'modified') { throw 'rollback changed the user launcher' }
if (Test-Path (Join-Path $Fixture 'PUI\app-mode.json')) { throw 'rollback created an app record' }
Write-Host 'APP-MODE-OK'
