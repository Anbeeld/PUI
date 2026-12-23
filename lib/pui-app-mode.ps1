# Windows app lifecycle. Resolve shell folders once per operation, including
# redirected Start menus. The mode record is independent of the Pi version.
function Get-PuiAppFolders {
  [pscustomobject]@{
    Local = $env:LOCALAPPDATA
    Programs = [Environment]::GetFolderPath("Programs")
    Startup = [Environment]::GetFolderPath("Startup")
  }
}

# Task Manager can disable a Startup item without removing its file. Treat
# unknown approval values conservatively and leave the registry untouched.
function Get-PuiStartupApproval {
  param([string]$Name)
  $key = 'HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder'
  $value = [Microsoft.Win32.Registry]::GetValue($key, $Name, $null)
  if ($null -eq $value) { return $null }
  if ($value -is [byte[]] -and $value.Length) { return $value[0] }
  return 0
}

function Invoke-PuiAppHelper {
  param([string]$Action, [string[]]$Values)
  $folders = Get-PuiAppFolders
  $helper = Join-Path $PSScriptRoot "pui-app-mode.js"
  $ErrorActionPreference = "Continue"
  $response = & node $helper $Action $folders.Local $folders.Programs $folders.Startup $env:APPDATA @Values 2>&1
  if ($LASTEXITCODE -ne 0) { throw "App $Action failed: $response" }
  $ErrorActionPreference = "Stop"
  $response | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] } | ForEach-Object { Write-Warning "$_" }
  $result = ($response | Where-Object { $_ -is [string] }) | ConvertFrom-Json
  $result | Add-Member -NotePropertyName Exe -NotePropertyValue (Join-Path $folders.Local 'Programs\PUI\PUI.exe')
  if ($Action -in @('get', 'preflight', 'verify', 'apply') -and $result.autostart) {
    $result.autostart = $false
    foreach ($name in $result.startupNames) {
      $approval = Get-PuiStartupApproval $name
      if ($null -eq $approval -or $approval -in @(2, 6)) { $result.autostart = $true; break }
    }
  }
  return $result
}

function Resolve-PuiAppMode([string]$Mode) {
  switch ($Mode) {
    "Desktop" { "Desktop" }
    "Web" { "Web" }
    "" { "auto" }
    default { throw "Invalid Windows app mode" }
  }
}

function Get-PuiAppMode {
  param([switch]$Verify, $Stack, [switch]$Preflight, [string]$Mode)
  if ($Verify) { return Invoke-PuiAppHelper verify @($Stack.desktop.revision) }
  if ($Preflight) { return Invoke-PuiAppHelper preflight @((Resolve-PuiAppMode $Mode)) }
  return Invoke-PuiAppHelper get
}

function Close-PuiAppWindow {
  param([string]$Exe)
  $process = Start-Process -FilePath $Exe -ArgumentList "--close-window" -WindowStyle Hidden -Wait -PassThru -ErrorAction Stop
  if ($process.ExitCode -ne 0) { throw "Could not release PUI desktop files" }
}

function Prepare-PuiAppMode {
  param(
    [Parameter(Mandatory)][string]$Root, [Parameter(Mandatory)]$Stack,
    [string]$Mode, [switch]$Rebuild, [switch]$Update, [Nullable[bool]]$Autostart,
    [string]$PreviousVersion, [switch]$AllowWebFallback
  )
  $ErrorActionPreference = "Stop"
  $selected = Resolve-PuiAppMode $Mode
  # Inspect without claiming any files. Ownership is checked by plan for
  # the selected route, after resolving explicit Web and any fallback.
  $prior = Invoke-PuiAppHelper get @("prepare")
  if ($selected -eq "auto") {
    $selected = if ($prior.mode -eq "Web") { "Web" } else { "Desktop" }
  }
  $build = $selected -eq "Desktop" -and !$prior.preserveLegacy -and
    ($Rebuild -or !$prior.healthy -or $prior.revision -ne $Stack.desktop.revision)
  if ($build) {
    . (Join-Path $Root 'lib\pui-desktop-build.ps1')
    $missing = @(Get-PuiDesktopMissingPrerequisite -Build $true)
    if ($missing.Count) {
      $reason = "PUI Desktop prerequisites missing: $($missing -join ', ')."
      if (!$AllowWebFallback) { throw "$reason Install the missing dependencies or select -AppMode Web." }
      Write-Warning "$reason Using Web mode."
      $selected = "Web"
    }
  }
  $type = if ($Update) { "update" } else { "install" }
  $startup = if ($null -eq $Autostart) { "auto" } else { $Autostart.ToString().ToLowerInvariant() }
  if ($Update -and $prior.mode -ne $selected -and !$prior.autostart) { $startup = "false" }
  $plan = Invoke-PuiAppHelper plan @($selected, $Stack.desktop.revision, $type, $startup, $Rebuild.ToString().ToLowerInvariant(), $PreviousVersion)
  try {
    $plan | Add-Member -NotePropertyName Previous -NotePropertyValue $prior
    if ($plan.mode -eq "Desktop") {
      $output = Join-Path (Get-PuiAppFolders).Local "PUI\$($plan.id)\build"
      if ($plan.build) {
        if (!$build) { throw "Desktop binaries changed during app preparation" }
        if ($Update -and $prior.mode -eq "Legacy") {
          Write-Host "This update plans to switch to PUI Desktop and download the WebView2 SDK."
          Write-Host "To keep using a browser or PWA, use the full installer for this release instead of updating."
          Write-Host "  ./install.ps1 -AppMode Web"
          Write-Host "After the update, this command switches back to Web mode."
          Write-Host "  ./install.ps1 -ReinstallApp -AppMode Web"
        }
        Build-PuiDesktop -Root $Root -Destination $output -Stack $Stack
      }
    }
    if ($plan.mode -eq "Desktop" -and !$plan.reuseLinks) {
      $shell = New-Object -ComObject WScript.Shell
      foreach ($which in @("menu", "startup")) {
        if ($which -eq "startup" -and !$plan.autostart) { continue }
        $shortcut = $shell.CreateShortcut((Join-Path $output "$which.lnk"))
        $shortcut.TargetPath = $plan.Exe
        $shortcut.IconLocation = "$($plan.Exe),0"
        $shortcut.WorkingDirectory = Split-Path $plan.Exe
        if ($which -eq "startup") { $shortcut.Arguments = "--background" }
        $shortcut.Save()
      }
    }
    return $plan
  } catch {
    Undo-PuiAppMode -App $plan
    throw
  }
}

function Set-PuiAppMode {
  param(
    [Parameter(Mandatory,ParameterSetName="Prepared")]$Prepared,
    [Parameter(Mandatory,ParameterSetName="Direct")][string]$Root,
    [Parameter(Mandatory,ParameterSetName="Direct")]$Stack,
    [string]$Mode, [switch]$Rebuild, [switch]$Update, [Nullable[bool]]$Autostart,
    [string]$PreviousVersion
  )
  $ErrorActionPreference = "Stop"
  $direct = $PSCmdlet.ParameterSetName -eq "Direct"
  if ($direct) { $Prepared = Prepare-PuiAppMode @PSBoundParameters }
  if ($Prepared.preserveLegacy) { return $Prepared }
  try {
    # Web must work without the Desktop runtime. Only ask a verified host
    # to release its files when a matching instance is actually running.
    if ($Prepared.close -and ($Prepared.mode -eq "Desktop" -or
        (Get-Process -Name PUI -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Prepared.Exe }))) {
      if (!(Get-PuiAppMode).runnable) { throw "Desktop binaries changed during app setup" }
      Close-PuiAppWindow -Exe $Prepared.Exe
    }
    return Invoke-PuiAppHelper apply @($Prepared.id)
  } catch {
    if ($direct) { Undo-PuiAppMode -App $Prepared }
    throw
  }
}

function Complete-PuiAppMode {
  param([Parameter(Mandatory)]$App)
  if ($App.preserveLegacy) { return }
  $null = Invoke-PuiAppHelper commit @($App.id)
}

function Undo-PuiAppMode {
  param([Parameter(Mandatory)]$App)
  if ($App.preserveLegacy) { return }
  $null = Invoke-PuiAppHelper undo @($App.id)
}

function Remove-PuiAppMode {
  param([switch]$StopBackend)
  if ($StopBackend) { $null = Invoke-PuiAppHelper remove @('stop') }
  else { $null = Invoke-PuiAppHelper remove }
}
