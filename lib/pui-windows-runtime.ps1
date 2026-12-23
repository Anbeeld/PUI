function Assert-PuiWindowsCommands {
  param([switch]$AppOnly, [switch]$NoPwa)
  $required = @("Invoke-RestMethod")
  if (!$AppOnly) { $required += "Get-CimInstance", "Get-NetTCPConnection" }
  if (!$NoPwa) { $required += "Invoke-WebRequest", "Start-Process" }
  $missing = foreach ($name in $required) {
    if (!(Get-Command $name -ErrorAction SilentlyContinue)) { $name }
  }
  if ($missing) { throw "Missing required PowerShell commands: $($missing -join ', ')" }
}

function Get-RequiredToolVersion([string]$Name) {
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) { throw "${Name}: NOT FOUND" }
  $toolVersion = & $Name --version 2>$null
  if ($LASTEXITCODE -ne 0 -or -not $toolVersion) { throw "${Name}: --version failed" }
  if ($Name -eq "Node") {
    $version = $null
    if (-not [version]::TryParse(($toolVersion -replace '^v',''), [ref]$version) -or
        $version -lt [version]$Stack.minimumNode) {
      throw "Node: $toolVersion (requires >= $($Stack.minimumNode))"
    }
  }
  return "${Name}: $toolVersion"
}

# The updater, Web bridge and Desktop host all observe this per-user lock.
# Close the file after writing it so the host can open it with FileShare.Read.
function Enter-PuiLifecycle {
  param([ValidateSet("install","restart","staged","uninstall")][string]$Purpose)
  $temp = if ($env:TEMP) { $env:TEMP } else { [IO.Path]::GetTempPath() }
  $path = Join-Path $temp "pui-update.lock"
  if ($Purpose -eq "staged" -and $env:PUI_APPLY_STAGED -eq "1" -and (Test-Path -LiteralPath $path)) {
    # Only the actual transaction worker may lend its lock to this child.
    # The 1.4.1 worker keeps its write handle open while the script runs.
    $owner = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
    $parent = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID" -ErrorAction Stop).ParentProcessId
    if ($owner.id -and $owner.pid -eq $parent) {
      $status = Get-Content -LiteralPath (Join-Path $temp "pui-update-status.json") -Raw | ConvertFrom-Json
      if ($status.id -ceq $owner.id -and $status.phase -in "installing","restoring") { return }
    }
    if ($owner.pid -eq $parent) { throw "PUI lifecycle lock belongs to another operation" }
  }
  # Direct staged apply has no outer transaction or deferred rollback guard.
  $record = @{ pid = $PID; purpose = $Purpose }
  if ($Purpose -ne "staged") { $record.id = [guid]::NewGuid().ToString() }
  $state = $record | ConvertTo-Json -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($state)
  try { $stream = [IO.File]::Open($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None) }
  catch [IO.IOException] {
    # Share the updater's stale replacement exclusion. The handle releases
    # the recovery file even if PowerShell exits during replacement.
    $recovery = [IO.FileStream]::new("$path.recover", [IO.FileMode]::CreateNew, [IO.FileAccess]::Write,
      [IO.FileShare]::None, 4096, [IO.FileOptions]::DeleteOnClose)
    try {
      $text = [IO.File]::ReadAllText($path)
      $existing = $text | ConvertFrom-Json -ErrorAction Stop
      $ownerPid = if ($text -match '^\s*\{') { $existing.pid } elseif ($text -match '^\s*\d+\s*$') { $existing }
      if (($ownerPid -isnot [int] -and $ownerPid -isnot [long]) -or $ownerPid -le 0 -or $ownerPid -gt [int]::MaxValue) {
        throw "Invalid PUI lifecycle lock at $path"
      }
      try {
        [Diagnostics.Process]::GetProcessById($ownerPid).Dispose()
        throw "PUI update already in progress (PID $ownerPid)"
      } catch [ArgumentException] {
        # GetProcessById reports an exited owner with ArgumentException.
      }
      if ([IO.File]::ReadAllText($path) -cne $text) { throw "PUI lifecycle lock ownership changed" }
      [IO.File]::Delete($path)
      $stream = [IO.File]::Open($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    } finally { $recovery.Dispose() }
  }
  try { $stream.Write($bytes, 0, $bytes.Length) }
  finally { $stream.Dispose() }
  return @{ Path = $path; State = $state }
}

function Exit-PuiLifecycle($Lock) {
  if ([IO.File]::ReadAllText($Lock.Path) -cne $Lock.State) { throw "PUI lifecycle lock ownership changed" }
  [IO.File]::Delete($Lock.Path)
}

# These observations only gate idle checks and package mutation. Never use a
# port owner or a WMI command-line match as a termination target.
function Get-PiWebPid {
  $entry = [regex]::Escape("$env:APPDATA\npm\node_modules\@agegr\pi-web\bin\pi-web.js")
  foreach ($proc in @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop)) {
    if ($proc.CommandLine -match ('^\s*(?:"[^"]+"|\S+)\s+"?' + $entry + '"?(?:\s|$)')) { $proc.ProcessId }
  }
  foreach ($listener in @(Get-NetTCPConnection -LocalPort $Stack.piWeb.port -State Listen -ErrorAction SilentlyContinue)) {
    if ($listener.LocalAddress -in "127.0.0.1","0.0.0.0","::") { $listener.OwningProcess }
  }
}

function Wait-PiWebStopped {
  for ($wait = 0; $wait -lt 15; $wait += 1) {
    if (@(Get-PiWebPid).Count -eq 0) { return $true }
    Start-Sleep -Seconds 1
  }
  return (@(Get-PiWebPid).Count -eq 0)
}

function Invoke-PuiDesktop($App, [string]$Action) {
  if (-not $App.Healthy) { throw "Desktop app needs repair. Run ./install.ps1 -ReinstallApp -AppMode Desktop" }
  # Start-Process -Wait also waits for the backend, which must outlive the launcher.
  $launcher = Start-Process -FilePath $App.Exe -ArgumentList $Action -WindowStyle Hidden -PassThru -ErrorAction Stop
  $null = $launcher.Handle
  # Keep the lifecycle lock until the launcher's shutdown worker has exited.
  $null = $launcher.WaitForExit()
  if ($launcher.ExitCode -ne 0) { throw "Desktop $Action failed (exit $($launcher.ExitCode))" }
}

function Stop-PuiBackend($App, [ref]$Busy) {
  # Serialize with in-flight Desktop launches, including older wrappers that
  # force shutdown or depend on an installed updater awaiting repair.
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $mutex = [Threading.Mutex]::new($false, "Local\PUI-$sid-$($Stack.piWeb.port)-lifecycle")
  $held = $false
  try {
    try { $held = $mutex.WaitOne(90000) }
    catch [Threading.AbandonedMutexException] { $held = $true }
    if (!$held) { throw "PUI is busy." }
    $policy = if ($Busy) { "--idle" } else { "--force" }
    & node (Join-Path $PSScriptRoot "pui-updater.js") stop-managed $policy
    if ($Busy -and $LASTEXITCODE -eq 75) { $Busy.Value = $true; return }
    if ($LASTEXITCODE -ne 0) { throw "Could not stop managed Pi Web" }
  } finally {
    if ($held) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
  }
}

function Wait-PiWebHealthy {
  param([int]$Attempts = 30, [int]$Consecutive = 2)
  $healthyCount = 0
  for ($attempt = 0; $attempt -lt $Attempts; $attempt += 1) {
    try {
      $response = Invoke-WebRequest $Stack.piWeb.url -UseBasicParsing -TimeoutSec 5 -ErrorAction Stop
      if ([int]$response.StatusCode -eq 200) {
        $state = Invoke-RestMethod "$($Stack.piWeb.url)/api/agent/running" -TimeoutSec 5 -ErrorAction Stop
        if ($state.runningSessionIds -isnot [array] -or $state.subagentsActiveSessionIds -isnot [array]) { return $false }
        $healthyCount += 1
        if ($healthyCount -ge $Consecutive) { return $true }
      } else { $healthyCount = 0 }
    } catch { $healthyCount = 0 }
    if ($attempt + 1 -lt $Attempts) { Start-Sleep -Seconds 2 }
  }
  return $false
}

function Start-PiWebHidden {
  param($App, [switch]$Restart, [switch]$Reuse)
  if ($App.Mode -eq "Desktop") {
    $action = if ($Restart) { "--restart" } else { "--ensure-update" }
    Invoke-PuiDesktop $App $action
    return
  }
  if ($Restart) { Stop-PuiBackend $App }
  elseif ($Reuse -and (Wait-PiWebHealthy -Attempts 1 -Consecutive 1)) { return }
  $piWebCmd = "$env:APPDATA\npm\pi-web.cmd"
  if (-not (Test-Path -LiteralPath $piWebCmd -PathType Leaf)) { throw "Pi Web launcher is missing: $piWebCmd" }
  $previousSkipVersionCheck = $env:PI_WEB_SKIP_VERSION_CHECK
  try {
    $env:PI_WEB_SKIP_VERSION_CHECK = "1"
    $launchArgs = '/d /v:off /s /c ""{0}" --no-open"' -f $piWebCmd
    Start-Process -FilePath $env:ComSpec -ArgumentList $launchArgs -WindowStyle Hidden -ErrorAction Stop | Out-Null
  } catch {
    throw "Could not launch Pi Web: $($_.Exception.Message)"
  } finally {
    $env:PI_WEB_SKIP_VERSION_CHECK = $previousSkipVersionCheck
  }
}
