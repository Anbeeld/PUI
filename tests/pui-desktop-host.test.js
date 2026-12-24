const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const stack = require("../stack.json");

test("Desktop revision and exact WebView2 build inputs are independent of the backend release", () => {
  assert.equal(stack.desktop?.revision, 7);
  assert.equal(stack.desktop.macRevision, 11);
  assert.equal(stack.desktop.sdkVersion, "1.0.4402.50");
  assert.equal(stack.desktop.sdkSha256, "ce932a5fc2e49a050839434eec3d31f8ff0b7cb8e2ffcc79cb541b256f4b1f2b");
});

test("Desktop prerequisites check both runtime registrations and require build tools only for builds",
  { skip: process.platform !== "win32" }, () => {
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", String.raw`
      $ErrorActionPreference = "Stop"
      Set-StrictMode -Version Latest
      . ./lib/pui-desktop-build.ps1
      function Get-PuiDesktopRegistryValue($Hive, $Path, $Name) {
        if ($Hive -eq "LocalMachine" -and $Path -eq 'SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' -and $Name -eq "Release") {
          return $net
        }
        if ($Path -ne 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}' -or $Name -ne "pv") {
          throw "Unexpected registry query"
        }
        return $runtime[$Hive.ToString()]
      }
      function Test-Path($LiteralPath, $PathType) {
        $framework = if ([Environment]::Is64BitOperatingSystem) { "Framework64" } else { "Framework" }
        if ($LiteralPath -ne "$env:WINDIR\Microsoft.NET\$framework\v4.0.30319\csc.exe" -or $PathType -ne "Leaf") {
          throw "Unexpected compiler path"
        }
        return $compilerAvailable
      }
      function Add-Type($AssemblyName) {
        if ($AssemblyName -ne "System.IO.Compression.FileSystem" -or !$zipAvailable) { throw "Missing ZIP support" }
      }
      function Invoke-WebRequest { throw "Unexpected download" }
      $env:PROCESSOR_ARCHITEW6432 = $null
      $env:PROCESSOR_ARCHITECTURE = "AMD64"
      $net = 394801
      $runtime = @{ LocalMachine="0.0.0.0"; CurrentUser="invalid" }
      $compilerAvailable = $false
      $zipAvailable = $false
      $cases = @{}
      $cases.missing = @(Get-PuiDesktopMissingPrerequisite -Build $true)
      $cases.reuseMissing = @(Get-PuiDesktopMissingPrerequisite -Build $false)
      $net = 394802
      $runtime.CurrentUser = "125.0.1.12"
      $cases.reuse = @(Get-PuiDesktopMissingPrerequisite -Build $false)
      $zipAvailable = $true
      $cases.noCompiler = @(Get-PuiDesktopMissingPrerequisite -Build $true)
      $compilerAvailable = $true
      $runtime = @{ LocalMachine="120.0.1.4" }
      $env:PROCESSOR_ARCHITECTURE = "x86"
      $cases.machine = @(Get-PuiDesktopMissingPrerequisite -Build $true)
      $env:PROCESSOR_ARCHITEW6432 = "ARM64"
      $net = 533319
      $cases.oldArm = @(Get-PuiDesktopMissingPrerequisite -Build $false)
      $net = 533320
      $cases.arm = @(Get-PuiDesktopMissingPrerequisite -Build $true)
      $env:PROCESSOR_ARCHITEW6432 = "unsupported"
      $cases.other = @(Get-PuiDesktopMissingPrerequisite -Build $true)
      $env:PROCESSOR_ARCHITEW6432 = $null
      function Get-Command($Name) { if ($Name -ne "Invoke-WebRequest") { throw "Unexpected command query" } }
      $cases.noDownloader = @(Get-PuiDesktopMissingPrerequisite -Build $true)
      $cases.reuseNoDownloader = @(Get-PuiDesktopMissingPrerequisite -Build $false)
      $net = $null
      $runtime = @{}
      $cases.unregistered = @(Get-PuiDesktopMissingPrerequisite -Build $false)
      $cases | ConvertTo-Json -Compress
    `], { encoding: "utf8", cwd: path.resolve(__dirname, "..") });
    assert.equal(result.status, 0, result.stderr);
    const cases = JSON.parse(result.stdout);
    assert.equal(cases.missing.length, 4);
    assert.match(cases.missing.join(" "), /ZIP|Compression/);
    assert.equal(cases.reuseMissing.length, 2);
    assert.match(cases.reuseMissing.join(" "), /\.NET Framework 4\.6\.2/);
    assert.match(cases.reuseMissing.join(" "), /WebView2 Runtime/);
    assert.deepEqual(cases.reuse, []);
    assert.equal(cases.noCompiler.length, 1);
    assert.match(cases.noCompiler[0], /csc\.exe/);
    assert.deepEqual(cases.machine, []);
    assert.equal(cases.oldArm.length, 1);
    assert.match(cases.oldArm[0], /\.NET Framework 4\.8\.1/);
    assert.deepEqual(cases.arm, []);
    assert.equal(cases.other.length, 1);
    assert.match(cases.other[0], /architecture/);
    assert.deepEqual(cases.noDownloader, []);
    assert.deepEqual(cases.reuseNoDownloader, []);
    assert.deepEqual(cases.unregistered, cases.reuseMissing);
  });

test("Desktop build rejects an invalid endpoint and tampered SDK before extraction",
  { skip: process.platform !== "win32" }, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pui-build-test-"));
    t.after(() => fs.rmdirSync(dir));
    const result = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `
      $ErrorActionPreference = "Stop"
      . ./lib/pui-desktop-build.ps1
      $stack = Get-Content -Raw ./stack.json | ConvertFrom-Json
      function Invoke-WebRequest { param($Uri,$OutFile,[switch]$UseBasicParsing)
        if ($Uri -cne "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.4402.50/microsoft.web.webview2.1.0.4402.50.nupkg") { throw "unexpected SDK URL" }
        [IO.File]::WriteAllText($OutFile, "not the SDK")
        Write-Host "fixture downloaded"
      }
      foreach ($expected in @("endpoint", "SHA256")) {
        if ($expected -eq "endpoint") { $stack.piWeb.url = "https://example.invalid" }
        else { $stack = Get-Content -Raw ./stack.json | ConvertFrom-Json }
        try {
          Build-PuiDesktop -Root $PWD -Stack $stack -Destination $env:BUILD_FIXTURE
          throw "unexpected success"
        } catch {
          if ($_.Exception.Message -notmatch $expected) { throw }
          Write-Output $expected
        }
      }
    `], { encoding: "utf8", cwd: path.resolve(__dirname, ".."), env: { ...process.env, BUILD_FIXTURE: dir } });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split(/\r?\n/).map(line => line.trim()), [
      "endpoint",
      `Downloading Microsoft WebView2 SDK ${stack.desktop.sdkVersion} from NuGet (about 9.4 MB)...`,
      "fixture downloaded",
      "Verifying WebView2 SDK SHA-256...",
      "SHA256",
    ]);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
