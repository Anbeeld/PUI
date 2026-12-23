# The AnyCPU host uses the native .NET Framework process architecture.
function Get-PuiDesktopLoader {
  $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  switch ($arch) {
    "x86" { "x86" }
    "AMD64" { "x64" }
    "ARM64" { "arm64" }
    default { throw "Unsupported Windows architecture: $arch" }
  }
}

function Get-PuiDesktopCompiler {
  $framework = if ([Environment]::Is64BitOperatingSystem) { "Framework64" } else { "Framework" }
  Join-Path $env:WINDIR "Microsoft.NET\$framework\v4.0.30319\csc.exe"
}

function Get-PuiDesktopRegistryValue {
  param([Microsoft.Win32.RegistryHive]$Hive, [string]$Path, [string]$Name)
  $base = $key = $null
  try {
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($Hive, [Microsoft.Win32.RegistryView]::Registry32)
    $key = $base.OpenSubKey($Path)
    if ($key) { return $key.GetValue($Name) }
  } catch [System.Security.SecurityException], [UnauthorizedAccessException], [IO.IOException] {
    # An unreadable machine registration does not rule out a per-user runtime.
    return $null
  } finally {
    if ($key) { $key.Dispose() }
    if ($base) { $base.Dispose() }
  }
}

function Get-PuiDesktopMissingPrerequisite {
  param([Parameter(Mandatory)][bool]$Build)
  try { $loader = Get-PuiDesktopLoader }
  catch { $loader = $null; $_.Exception.Message }

  # The SDK targets net462. Native ARM64 requires .NET Framework 4.8.1.
  $release = Get-PuiDesktopRegistryValue LocalMachine 'SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' Release
  $minimum = if ($loader -eq "arm64") { 533320 } else { 394802 }
  if ($release -isnot [int] -or $release -lt $minimum) {
    $version = if ($loader -eq "arm64") { "4.8.1" } else { "4.6.2" }
    "Could not detect .NET Framework $version or later"
  }

  $client = 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
  foreach ($hive in "LocalMachine", "CurrentUser") {
    $pv = Get-PuiDesktopRegistryValue $hive $client pv
    $found = $pv -is [string] -and ($pv -as [version]) -gt [version]"0.0.0.0"
    if ($found) { break }
  }
  if (!$found) { "Could not detect the Microsoft Edge WebView2 Runtime" }

  if (!$Build) { return }
  $compiler = Get-PuiDesktopCompiler
  if (!(Test-Path -LiteralPath $compiler -PathType Leaf)) { "Missing .NET Framework compiler: $compiler" }
  try { Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction Stop }
  catch { "Missing ZIP support (System.IO.Compression.FileSystem)" }
}

# Build only into an empty staging directory. The caller owns promotion and rollback.
function Build-PuiDesktop {
  param(
    [Parameter(Mandatory)][string]$Root,
    [Parameter(Mandatory)][string]$Destination,
    [Parameter(Mandatory)]$Stack
  )
  $ErrorActionPreference = "Stop"
  $ProgressPreference = "SilentlyContinue"
  $version = $Stack.desktop.sdkVersion
  if ($version -notmatch '^\d+\.\d+\.\d+\.\d+$' -or $Stack.desktop.sdkSha256 -cnotmatch '^[0-9a-f]{64}$') {
    throw "Invalid WebView2 SDK version or SHA256"
  }
  $url = $Stack.piWeb.url
  if ($url -cnotmatch '^http://127\.0\.0\.1:[1-9]\d{0,4}$' -or $Stack.piWeb.port -gt 65535 -or
      $url -cne "http://127.0.0.1:$($Stack.piWeb.port)" -or $Stack.piWeb.host -ne '127.0.0.1') {
    throw "Invalid Desktop Pi Web endpoint"
  }
  $Destination = (Get-Item -LiteralPath $Destination).FullName
  if (!(Test-Path -LiteralPath $Destination -PathType Container) -or (Get-ChildItem -LiteralPath $Destination -Force)) {
    throw "Desktop build requires an empty directory"
  }
  $loader = Get-PuiDesktopLoader
  $compiler = Get-PuiDesktopCompiler
  if (!(Test-Path -LiteralPath $compiler -PathType Leaf)) { throw "Missing .NET Framework compiler: $compiler" }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $package = Join-Path $Destination "sdk.nupkg"
  $icon = Join-Path $Destination "PUI.ico"
  $config = Join-Path $Destination "Endpoint.cs"
  $manifest = Join-Path $Destination "PUI.manifest"
  $exe = Join-Path $Destination "PUI.exe"
  try {
    $uri = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$version/microsoft.web.webview2.$version.nupkg"
    Write-Host "  Downloading Microsoft WebView2 SDK $version from NuGet (about 9.4 MB)..."
    Invoke-WebRequest -Uri $uri -UseBasicParsing -OutFile $package -TimeoutSec 120
    Write-Host "  Verifying WebView2 SDK SHA-256..."
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $digest = [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($package))).Replace("-", "") }
    finally { $sha.Dispose() }
    if ($digest -ne $Stack.desktop.sdkSha256) {
      throw "WebView2 SDK SHA256 mismatch"
    }
    $zip = [IO.Compression.ZipFile]::OpenRead($package)
    try {
      foreach ($entry in @("lib/net462/Microsoft.Web.WebView2.Core.dll", "lib/net462/Microsoft.Web.WebView2.WinForms.dll",
          "build/native/$loader/WebView2Loader.dll", "LICENSE.txt")) {
        $output = Join-Path $Destination ([IO.Path]::GetFileName($entry))
        [IO.Compression.ZipFileExtensions]::ExtractToFile($zip.GetEntry($entry), $output)
      }
    } finally { $zip.Dispose() }

    # ICO directory entries point directly to the committed PNG bytes.
    $sizes = @(16, 24, 32, 48, 64, 128, 256)
    $writer = [IO.BinaryWriter]::new([IO.File]::Create($icon))
    try {
      $writer.Write([uint16]0)
      $writer.Write([uint16]1)
      $writer.Write([uint16]$sizes.Count)
      $offset = 6 + 16 * $sizes.Count
      $images = foreach ($size in $sizes) {
        $png = [IO.File]::ReadAllBytes((Join-Path $Root "assets\icons\icon-$size.png"))
        $edge = [byte]($size % 256)
        $writer.Write([byte[]]@($edge, $edge, 0, 0))
        $writer.Write([uint16]1)
        $writer.Write([uint16]32)
        $writer.Write([int]$png.Length)
        $writer.Write([int]$offset)
        $offset += $png.Length
        ,$png
      }
      foreach ($png in $images) { $writer.Write([byte[]]$png) }
    } finally { $writer.Dispose() }

    [IO.File]::WriteAllText($config, "static class Endpoint { public const string Url = ""$url""; }")
    # Declare scaling before Windows creates any host or WebView2 window.
    [IO.File]::WriteAllText($manifest, @'
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity version="1.0.0.0" name="PUI.app" />
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security><requestedPrivileges>
      <requestedExecutionLevel level="asInvoker" uiAccess="false" />
    </requestedPrivileges></security>
  </trustInfo>
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings>
      <dpiAware xmlns="http://schemas.microsoft.com/SMI/2005/WindowsSettings">true/pm</dpiAware>
      <dpiAwareness xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">PerMonitorV2,PerMonitor</dpiAwareness>
    </windowsSettings>
  </application>
</assembly>
'@)
    $source = Join-Path $Root "desktop\Pui.cs"
    Write-Host "  Compiling PUI Desktop..."
    $compilerOutput = & $compiler /nologo /target:winexe /platform:anycpu /optimize+ "/out:$exe" "/win32icon:$icon" `
      "/win32manifest:$manifest" `
      "/r:$Destination\Microsoft.Web.WebView2.Core.dll" "/r:$Destination\Microsoft.Web.WebView2.WinForms.dll" `
      /r:System.Web.Extensions.dll $config $source
    if ($LASTEXITCODE -ne 0) { throw "Desktop compilation failed: $compilerOutput" }
    $check = Start-Process -FilePath $exe -ArgumentList "--check-runtime" -WindowStyle Hidden -Wait -PassThru
    if ($check.ExitCode -ne 0) { throw "Could not load WebView2. Check the WebView2 Runtime and .NET Framework." }
  } finally {
    foreach ($path in @($icon, $config, $manifest, $package)) {
      if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }
    }
  }
  Write-Host "  PUI Desktop build ready."
}
