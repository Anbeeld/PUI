const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const root = path.resolve(__dirname, "..");
const read = name => fs.readFileSync(path.join(root, name), "utf8");

const mockCommands = String.raw`
  function Get-NetTCPConnection { throw "Unexpected listener query" }
  function Get-Command {
    if ($env:FAILURE -match "^missing:(.+)$" -and $args[0] -in ($Matches[1] -split ",")) { return }
    Microsoft.PowerShell.Core\Get-Command @args
  }
`;

function fixture(t, failure, ...options) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui app entry "));
  t.after(() => fs.rmSync(temp, { recursive:true, force:true }));
  fs.mkdirSync(path.join(temp, "npm"));
  fs.writeFileSync(path.join(temp, "npm/pi-web.cmd"), "fixture");
  const full = !options.includes("-ReinstallApp");
  for (const dir of ["lib", "menu", "startup"]) fs.mkdirSync(path.join(temp, dir));
  if (failure === "reuse" || failure === "upgrade") {
    const revision = require("../stack.json").desktop.revision - Number(failure === "upgrade");
    const digest = require("node:crypto").createHash("sha256").update("fixture").digest("hex");
    const files = {};
    fs.mkdirSync(path.join(temp, "Programs/PUI"), { recursive:true });
    for (const name of ["PUI.exe", "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll", "WebView2Loader.dll", "LICENSE.txt"]) {
      fs.writeFileSync(path.join(temp, "Programs/PUI", name), "fixture");
      files[name] = digest;
    }
    fs.mkdirSync(path.join(temp, "PUI"));
    for (const dir of ["menu", "startup"]) fs.writeFileSync(path.join(temp, dir, "PUI.lnk"), "fixture");
    fs.writeFileSync(path.join(temp, "PUI/app-mode.json"), JSON.stringify({
      mode:"Desktop", revision, files, shortcuts:{menu:digest, startup:digest},
    }));
  }
  for (const file of ["stack.json", "lib/pui-windows-runtime.ps1", "lib/pui-app-mode.ps1", "lib/pui-release.js"]) {
    fs.copyFileSync(path.join(root, file), path.join(temp, file));
  }
  fs.appendFileSync(path.join(temp, "lib/pui-app-mode.ps1"), [
    "",
    'function Get-PuiAppFolders { @{ Local=$env:LOCALAPPDATA; Programs="$env:APPDATA\\menu"; Startup="$env:APPDATA\\startup" } }',
    'function Get-PuiStartupApproval { return $null }',
  ].join("\n"));
  fs.writeFileSync(path.join(temp, "lib/pui-desktop-build.ps1"), [
    'function Get-PuiDesktopMissingPrerequisite($Build) {',
    '  if (!(Test-Path "$env:TEMP\\pui-update.lock")) { throw "unlocked probe" }',
    '  Write-Host "PROBE $Build"',
    '  if ($env:FAILURE -in "runtime","reuse","upgrade") { return "WebView2 Runtime" }',
    '  if ($Build -and $env:FAILURE -in "compiler","busy") { return ".NET Framework compiler csc.exe" }',
    '}',
    'function Build-PuiDesktop { throw "unexpected build" }',
  ].join("\n"));
  let install = read("install.ps1");
  if (full) {
    // Keep prerequisite checks, preservation, idle gates, app apply and smoke.
    // Replace the global installs, package edits and configuration writes.
    const start = install.indexOf('Write-Host "  installing @agegr/pi-web');
    const end = install.indexOf("# Phase 8");
    assert.ok(start > 0 && end > start);
    install = install.slice(0, start) + [
      'Write-Host "PACKAGES"',
      'function Invoke-PiBounded { @{exit=0;out=($Stack.piPackages -join " ")} }',
      'function Get-PiWebCodingAgentVersion {}',
      'Set-Content $piWebAccess ($Stack.webAccess | ConvertTo-Json -Depth 10)',
      '',
    ].join("\n") + install.slice(end);
    fs.mkdirSync(path.join(temp, ".pi/agent"), { recursive:true });
    fs.writeFileSync(path.join(temp, ".pi/agent/settings.json"), JSON.stringify({defaultTools:require("../stack.json").defaultTools}));
    fs.appendFileSync(path.join(temp, "lib/pui-windows-runtime.ps1"), [
      "",
      'function Get-PiWebPid { if ($env:BACKEND -eq "running") { return 100 } }',
      'function Stop-PuiBackend($App) { $env:BACKEND=""; Write-Host "STOP $($App.Mode)" }',
    ].join("\n"));
  }
  fs.writeFileSync(path.join(temp, "install.ps1"), install);
  const code = [
    '$ErrorActionPreference = "Stop"',
    '$env:PUI_NONINTERACTIVE = "1"',
    '$global:LASTEXITCODE = 0',
    mockCommands,
    full ? 'function Get-CimInstance { @{Caption="Windows 11"} }' : 'function Get-CimInstance { throw "unexpected install preflight" }',
    full ? 'function npm { $global:LASTEXITCODE=[int]($env:FAILURE -eq "tools"); "11.0.0" }' : 'function npm { throw "unexpected npm" }',
    'function git { $global:LASTEXITCODE=[int]($env:FAILURE -eq "tools"); "git version 2.0" }',
    'function node {',
    '  $global:LASTEXITCODE=0',
    '  if ($args[0] -eq "--version") { if ($env:FAILURE -eq "old-node") { return "v20.0.0" }; return "v22.19.0" }',
    '  $action = $args[1]',
    '  Write-Host "ACTION $action $($args[6]) $($args[10])"',
    '  if ($args[0] -notlike "*pui-app-mode.js") {',
    '    switch ($action) {',
    '      "backup" { if ($env:BACKEND -eq "late") { $env:BACKEND="running" } }',
    '      "verify" { if ($env:FAILURE -eq "identity") { $global:LASTEXITCODE=1 } }',
    '      "resolve-web-config-path" { "$env:TEMP\\web.json" }',
    '      "resolve-config-path" { "$env:TEMP\\ask.json" }',
    '      "standalone-busy" { if ($env:FAILURE -eq "busy") { $global:LASTEXITCODE=75 } }',
    '    }',
    '    return',
    '  }',
    '  if ($env:FAILURE -eq "apply" -and $action -eq "apply") { $global:LASTEXITCODE=1; return "apply failed" }',
    '  if ($env:FAILURE -notin "desktop","backend") { $args[0]=$env:APP_HELPER; & $env:NODE_BINARY @args; $global:LASTEXITCODE=$LASTEXITCODE; return }',
    '  if ($action -eq "plan") { return (@{id="fixture";mode=$args[6];build=$false;reuseLinks=$true} | ConvertTo-Json -Compress) }',
    '  if ($action -eq "apply") { return (@{id="fixture";mode=$env:MODE;healthy=$true} | ConvertTo-Json -Compress) }',
    '  if ($action -in "preflight","get","commit","undo") { return (@{mode="Legacy";autostart=$false} | ConvertTo-Json -Compress) }',
    '  throw "unexpected operation $action"',
    '}',
    'function Invoke-WebRequest { [pscustomobject]@{ StatusCode=200 } }',
    'function Invoke-RestMethod { [pscustomobject]@{ runningSessionIds=@(); subagentsActiveSessionIds=@() } }',
    'function Start-Sleep {}',
    'function Start-Process {',
    '  param($FilePath, $ArgumentList, $WindowStyle, $ErrorAction, [switch]$PassThru)',
    '  if (!$ArgumentList) { if (Test-Path "$env:TEMP\\pui-update.lock") { throw "opened under lock" }; Write-Host "OPEN $FilePath"; return }',
    '  if ($ArgumentList -ne "--ensure-update") { throw "unexpected start" }',
    '  if (!(Test-Path "$env:TEMP\\pui-update.lock")) { throw "unlocked launch" }',
    '  Write-Host "ENSURE"',
    '  $proc = [pscustomobject]@{ ExitCode = [int]($env:FAILURE -eq "backend"); Handle = 1 }',
    '  $proc | Add-Member ScriptMethod WaitForExit { return $true }',
    '  return $proc',
    '}',
    '& "$env:REPO\\install.ps1" ' + options.join(" "),
    'exit $LASTEXITCODE',
  ].join("\n");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", code], {
    cwd:temp, encoding:"utf8", timeout:15000, windowsHide:true,
    env:{ ...process.env, REPO:temp, NODE_BINARY:process.execPath, APP_HELPER:path.join(root, "lib/pui-app-mode.js"),
      APPDATA:temp, LOCALAPPDATA:temp, USERPROFILE:temp, TEMP:temp, TMP:temp,
      PI_CODING_AGENT_DIR:"", FAILURE:failure.missing ? "missing:" + failure.missing : failure,
      BACKEND:failure.backend || "", MODE:options[options.indexOf("-AppMode") + 1] },
  });
  assert.equal(fs.existsSync(path.join(temp, "pui-update.lock")), false);
  return { ...result, temp };
}

test("full install prepares Web under lock before backups and package changes when csc.exe is missing", { skip:process.platform !== "win32" }, t => {
  const result = fixture(t, "compiler");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /PROBE True[\s\S]+csc\.exe[\s\S]+ACTION plan Web[\s\S]+ACTION backup[\s\S]+STOP [\s\S]+PACKAGES[\s\S]+ACTION apply[\s\S]+Web mode[\s\S]+ACTION verify[\s\S]+ACTION commit[\s\S]+OPEN http/);
  assert.equal(result.stdout.match(/PROBE/g).length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(result.temp, "PUI/app-mode.json"))).mode, "Web");
});

test("app-only forced Desktop falls back to Web without opening a browser if WebView2 is missing", { skip:process.platform !== "win32" }, t => {
  const result = fixture(t, "runtime", "-ReinstallApp", "-AppMode", "Desktop", "-NoBrowser");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /ACTION verify[\s\S]+PROBE True[\s\S]+WebView2 Runtime[\s\S]+ACTION plan Web[\s\S]+Web mode[\s\S]+ACTION commit/);
  assert.doesNotMatch(result.stdout, /OPEN|ENSURE/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(result.temp, "PUI/app-mode.json"))).mode, "Web");
});

test("full install checks Desktop dependencies only for a required rebuild and stops via Web on fallback", { skip:process.platform !== "win32" }, t => {
  const reuse = fixture(t, "reuse", "-NoBrowser");
  assert.equal(reuse.status, 0, reuse.stdout + reuse.stderr);
  assert.match(reuse.stdout, /ACTION plan Desktop false[\s\S]+STOP Desktop[\s\S]+ENSURE[\s\S]+Desktop mode[\s\S]+ACTION commit/);
  assert.doesNotMatch(reuse.stdout, /PROBE|OPEN/);
  const upgrade = fixture(t, "upgrade", "-NoBrowser");
  assert.equal(upgrade.status, 0, upgrade.stdout + upgrade.stderr);
  assert.match(upgrade.stdout, /PROBE True[\s\S]+WebView2 Runtime[\s\S]+STOP Web[\s\S]+Web mode[\s\S]+ACTION commit/);
  assert.doesNotMatch(upgrade.stdout, /ENSURE|OPEN/);
});

test("app-only apply failure unwinds the prepared transaction", { skip:process.platform !== "win32" }, t => {
  const result = fixture(t, "apply", "-ReinstallApp", "-AppMode", "Web");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /apply failed/);
  assert.match(result.stdout, /ACTION apply[\s\S]+ACTION undo/);
  assert.deepEqual(fs.readdirSync(path.join(result.temp, "PUI")), []);
});

test("full install releases app preparation on idle deferral and skips it with -NoPwa", { skip:process.platform !== "win32" }, t => {
  const busy = fixture(t, "busy");
  assert.equal(busy.status, 75, busy.stdout + busy.stderr);
  assert.match(busy.stdout, /ACTION plan Web[\s\S]+install deferred[\s\S]+ACTION undo/);
  assert.doesNotMatch(busy.stdout, /PACKAGES|ACTION apply/);
  assert.deepEqual(fs.readdirSync(path.join(busy.temp, "PUI")), []);
  const skipped = fixture(t, "compiler", "-NoPwa");
  assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
  assert.doesNotMatch(skipped.stdout, /PROBE|ACTION plan|ACTION apply|OPEN|ENSURE/);
});

test("shared dependency failures block Windows installs before app or package changes", { skip:process.platform !== "win32" }, t => {
  const tools = fixture(t, "tools", "-NoPwa");
  assert.equal(tools.status, 1, tools.stdout + tools.stderr);
  assert.match(tools.stdout, /npm: .*failed[\s\S]+Git: .*failed[\s\S]+GATE G1 FAIL/i);
  assert.doesNotMatch(tools.stdout, /ACTION backup|PROBE|PACKAGES/);
  const old = fixture(t, "old-node", "-ReinstallApp", "-AppMode", "Web");
  assert.equal(old.status, 1, old.stdout + old.stderr);
  assert.match(old.stdout + old.stderr, /Node.*22\.19\.0/);
  assert.doesNotMatch(old.stdout, /ACTION verify|ACTION plan/);
});

test("shared PowerShell commands fail before app preparation, backups or packages", { skip:process.platform !== "win32" }, t => {
  for (const command of ["Invoke-WebRequest", "Invoke-RestMethod", "Start-Process", "Get-CimInstance", "Get-NetTCPConnection"]) {
    const install = fixture(t, "missing:" + command, "-AppMode", "Web");
    assert.equal(install.status, 1, install.stdout + install.stderr);
    assert.match(install.stdout, new RegExp(command + "[\\s\\S]+GATE G1 FAIL"));
    assert.doesNotMatch(install.stdout, /ACTION |PROBE|PACKAGES|Using Web mode/);
    const update = stagedValidation(t, "missing:" + command, "Legacy");
    assert.equal(update.status, 76, update.stdout + update.stderr);
    assert.match(update.stdout, new RegExp(command + "[\\s\\S]+PUI update aborted before mutation"));
    assert.doesNotMatch(update.stdout, /APP get|PROBE|BACKUP|STOP|PACKAGES/);
  }
});

test("app-only and -NoPwa installs check only the commands used by their route", { skip:process.platform !== "win32" }, t => {
  for (const command of ["Invoke-WebRequest", "Invoke-RestMethod", "Start-Process"]) {
    const app = fixture(t, "missing:" + command, "-ReinstallApp", "-AppMode", "Desktop");
    assert.equal(app.status, 1, app.stdout + app.stderr);
    assert.match(app.stdout + app.stderr, new RegExp(command));
    assert.doesNotMatch(app.stdout, /ACTION |PROBE|Using Web mode/);
  }
  const app = fixture(t, "missing:Get-CimInstance,Get-NetTCPConnection", "-ReinstallApp", "-AppMode", "Web");
  assert.equal(app.status, 0, app.stdout + app.stderr);
  assert.match(app.stdout, /ACTION commit/);
  const skipped = fixture(t, "missing:Invoke-WebRequest,Start-Process", "-NoPwa");
  assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
  assert.match(skipped.stdout, /PACKAGES/);
  const missing = fixture(t, "missing:Get-NetTCPConnection", "-NoPwa");
  assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.match(missing.stdout, /Get-NetTCPConnection[\s\S]+GATE G1 FAIL/);
  assert.doesNotMatch(missing.stdout, /ACTION |PROBE|PACKAGES/);
});

for (const backend of ["running", "late"]) {
  test(`-NoPwa checks recovery commands before stopping a ${backend} backend`, { skip:process.platform !== "win32" }, t => {
    const result = fixture(t, {backend, missing:"Invoke-WebRequest,Start-Process"}, "-NoPwa");
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /Invoke-WebRequest/);
    assert.match(result.stdout + result.stderr, /Start-Process/);
    if (backend === "running") assert.doesNotMatch(result.stdout, /ACTION backup/);
    else assert.match(result.stdout, /ACTION backup/);
    assert.doesNotMatch(result.stdout, /STOP|PACKAGES/);
  });
}

test("app-only Web installation uses the real transaction and releases both locks", { skip:process.platform !== "win32" }, t => {
  const result = fixture(t, "isolated", "-ReinstallApp", "-AppMode", "Web");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /ACTION commit[\s\S]+OPEN http/);
  const mode = JSON.parse(fs.readFileSync(path.join(result.temp, "PUI/app-mode.json"), "utf8"));
  assert.equal(mode.mode, "Web");
  assert.deepEqual(fs.readdirSync(path.join(result.temp, "PUI")), ["app-mode.json"]);
  assert.deepEqual(fs.readdirSync(path.join(result.temp, "startup")), ["pui-piweb.vbs"]);
  assert.deepEqual(fs.readdirSync(path.join(result.temp, "menu")), []);
});

test("app-only reinstall verifies identity before forcing Desktop and opening after commit", { skip:process.platform !== "win32" }, t => {
  const desktop = fixture(t, "desktop", "-ReinstallApp", "-AppMode", "Desktop");
  assert.equal(desktop.status, 0, desktop.stdout + desktop.stderr);
  assert.match(desktop.stdout, /ACTION verify[\s\S]+ACTION plan Desktop true[\s\S]+ENSURE[\s\S]+ACTION commit[\s\S]+OPEN .*PUI.exe/);
  const web = fixture(t, "", "-ReinstallApp", "-AppMode", "Web", "-NoBrowser");
  assert.equal(web.status, 0, web.stdout + web.stderr);
  assert.match(web.stdout, /ACTION plan Web true[\s\S]+ACTION commit/);
  assert.doesNotMatch(web.stdout, /OPEN|ENSURE|PROBE/);
});

test("app-only reinstall aborts before mutation for missing identity and rolls back backend failure", { skip:process.platform !== "win32" }, t => {
  const missing = fixture(t, "identity", "-ReinstallApp", "-AppMode", "Web");
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /installed PUI/);
  assert.doesNotMatch(missing.stdout, /ACTION plan/);
  const failed = fixture(t, "backend", "-ReinstallApp", "-AppMode", "Desktop");
  assert.notEqual(failed.status, 0);
  assert.match(failed.stdout, /ENSURE[\s\S]+ACTION undo/);
  assert.doesNotMatch(failed.stdout, /ACTION commit|OPEN/);
});

test("only verified managed stops, staged app commit after validation and mode-aware diagnostics", () => {
  for (const name of ["install", "update", "uninstall", "restart"]) {
    assert.doesNotMatch(read(name + ".ps1"), /Stop-Process/);
  }
  const update = read("update.ps1");
  assert.match(update, /Prepare-PuiAppMode .* -Update -PreviousVersion \$previousVersion -AllowWebFallback[\s\S]+snapshot-packages[\s\S]+Set-PuiAppMode -Prepared \$prepared[\s\S]+Wait-PiWebHealthy[\s\S]+& \$doctorScript[\s\S]+Complete-PuiAppMode[\s\S]+Undo-PuiAppMode -App \$prepared/);
  assert.match(update, /Enter-PuiLifecycle staged[\s\S]+Stop-PuiBackend[\s\S]+if \(\$stagedLock\) \{ Assert-PuiBridgeVersion \$puiVersion \}[\s\S]+Complete-PuiAppMode[\s\S]+Exit-PuiLifecycle \$stagedLock/);
  assert.doesNotMatch(update, /skipping pi-web restart/);
  assert.match(read("doctor.ps1"), /Get-PuiAppMode -Verify -Stack \$Stack[\s\S]+\.Autostart[\s\S]+Pi Web health/);
  assert.match(read("uninstall.ps1"), /Remove-PuiAppMode/);
});

test("staged apply preflights app ownership before backups and signals an abort to the 1.4.1 updater", { skip:process.platform !== "win32" }, t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui app preflight "));
  t.after(() => fs.rmSync(temp, { recursive:true, force:true }));
  const code = [
    '$ErrorActionPreference = "Stop"',
    '$global:LASTEXITCODE = 0',
    'function git { "git version 2.0" }',
    'function npm { "11.0.0" }',
    'function node {',
    '  if ($args[0] -eq "--version") { return "v22.19.0" }',
    '  if ($args[1] -eq "effective") { return }',
    '  $lock = Get-Content -LiteralPath "$env:TEMP\\pui-update.lock" -Raw | ConvertFrom-Json',
    '  if ($lock.pid -ne $PID -or $lock.id -or $lock.purpose -ne "staged") { throw "missing direct staged lock" }',
    '  if ($args[1] -eq "get" -and $args[6] -eq "prepare") { return (@{mode="Web";autostart=$false} | ConvertTo-Json -Compress) }',
    '  if ($args[1] -eq "plan") { $global:LASTEXITCODE=1; return "Modified Startup launcher" }',
    '  Write-Host "UNEXPECTED $($args[1])"; throw "unexpected operation"',
    '}',
    // PowerShell initializes its own AppData cache before entering the script.
    '$before = @(Get-ChildItem -LiteralPath $env:TEMP -Force -Recurse).FullName -join "|"',
    '& "$env:REPO\\update.ps1" -ApplyStaged',
    'if ($before -cne (@(Get-ChildItem -LiteralPath $env:TEMP -Force -Recurse).FullName -join "|")) { throw "changed files" }',
    'exit $LASTEXITCODE',
  ].join("\n");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", code], {
    cwd:temp, encoding:"utf8", timeout:15000, windowsHide:true,
    env:{ ...process.env, REPO:root, APPDATA:temp, LOCALAPPDATA:temp, USERPROFILE:temp, TEMP:temp, TMP:temp,
      PI_CODING_AGENT_DIR:"", PUI_CAN_DEFER_IDLE:"1", PUI_NONINTERACTIVE:"1" },
  });
  assert.equal(result.status, 76, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /UNEXPECTED/);
  assert.match(result.stdout, /Modified Startup launcher/);
  assert.match(result.stdout, /^\s*PUI update aborted before mutation\s*$/m);
});

function probe(t, code) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-windows-probe-"));
  t.after(() => fs.rmSync(temp, { recursive:true, force:true }));
  const script = [
    '$ErrorActionPreference="Stop"',
    '$ScriptDir=$env:REPO',
    '$Stack = Get-Content -LiteralPath "$ScriptDir\\stack.json" -Raw | ConvertFrom-Json',
    '. "$ScriptDir\\lib\\pui-windows-runtime.ps1"',
    ...code,
  ].join("\n");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    cwd:temp, windowsHide:true, encoding:"utf8", timeout:15000,
    env:{ ...process.env, REPO:root, APPDATA:temp, LOCALAPPDATA:temp, USERPROFILE:temp, TEMP:temp, TMP:temp, PUI_NONINTERACTIVE:"1" },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

test("doctor rejects unrelated root HTTP 200 without Pi Web activity", { skip:process.platform !== "win32" }, t => {
  const doctor = read("doctor.ps1");
  const health = doctor.slice(doctor.indexOf("# A registered startup"), doctor.indexOf('& node (Join-Path $ScriptDir "lib\\pui-update-extension.js")'));
  const result = probe(t, [
    '$app=@{Autostart=$true}',
    'function Invoke-WebRequest { [pscustomobject]@{StatusCode=200} }',
    'function Invoke-RestMethod { [pscustomobject]@{other="server"} }',
    'function Status($label,$level,$detail) { Write-Output "$label $level" }',
    health,
  ]);
  assert.match(result, /Pi Web health FAIL/);
});

test("a full install failing before app apply restores the previously running backend under lock", { skip:process.platform !== "win32" }, t => {
  const install = read("install.ps1").replaceAll("\r\n", "\n");
  const result = probe(t, [
    '$global:LASTEXITCODE=0; $previousApp=@{Mode="Desktop"}; $app=$null',
    '$installLock=Enter-PuiLifecycle install',
    'function node {}',
    'function Get-PiWebPid { return 100 }',
    'function Invoke-RestMethod { [pscustomobject]@{runningSessionIds=@();subagentsActiveSessionIds=@()} }',
    'function Stop-PuiBackend { Write-Output "stopped" }',
    'function Wait-PiWebStopped { return $true }',
    'function Wait-PiWebHealthy { return $true }',
    'function Start-PiWebHidden($App) { if (!(Test-Path "$env:TEMP\\pui-update.lock")) { throw "unlocked" }; Write-Output "restored $($App.Mode)" }',
    'function Wait-IfInteractive {}',
    'try { try {',
    install.slice(install.indexOf("# A reinstall"), install.indexOf("# The identity requirement belongs")),
    'throw "simulated build failure"',
    install.slice(install.lastIndexOf('} finally {\n  try {')),
    '} catch { Write-Output "failed $_" }',
    'if (Test-Path "$env:TEMP\\pui-update.lock") { throw "lock retained" }',
  ]);
  assert.match(result, /stopped[\s\S]+restored Desktop[\s\S]+failed simulated build failure/);
});

test("a full install reports window launch failure without rolling back the committed session patch", { skip:process.platform !== "win32" }, t => {
  const install = read("install.ps1").replaceAll("\r\n", "\n");
  const result = probe(t, [
    install.slice(install.indexOf("function Open-InstalledApp"), install.indexOf("if ($ReinstallApp)")),
    '$installLock=Enter-PuiLifecycle install',
    '$app=@{Mode="Desktop";Exe="PUI.exe"}; $appCommitted=$false',
    '$snapshot="$env:TEMP\\snapshot"; $null=New-Item -ItemType Directory -Path $snapshot',
    '$script:SessionCommunicationPatchSnapshot=$snapshot; $script:SessionCommunicationPatchCommitted=$false',
    'function Complete-PuiAppMode { Write-Output "committed" }',
    'function Undo-PuiAppMode { Write-Output "undone" }',
    'function node { Write-Host "unexpected $($args[1])"; $global:LASTEXITCODE=0 }',
    'function Wait-IfInteractive {}',
    'function Start-Process { if (Test-Path "$env:TEMP\\pui-update.lock") { throw "opened under lock" }; throw "window failed" }',
    'try { try {',
    install.slice(install.indexOf("if ($app) {\n  Complete-PuiAppMode")),
    '} catch { Write-Output "failed $_" }',
    'if (Test-Path $snapshot) { throw "snapshot retained" }',
  ]);
  assert.match(result, /committed[\s\S]+failed window failed/);
  assert.doesNotMatch(result, /undone|unexpected restore-snapshot|PUI setup complete/);
});

test("staged apply borrows only the calling transaction's open lock during apply or recovery", { skip:process.platform !== "win32" }, t => {
  const result = probe(t, [
    '$env:PUI_APPLY_STAGED="1"',
    'function Get-CimInstance { @{ ParentProcessId=1234 } }',
    '$lock = "$env:TEMP\\pui-update.lock"',
    '$bytes = [Text.Encoding]::UTF8.GetBytes((@{pid=1234;id="outer"} | ConvertTo-Json))',
    '$stream = [IO.File]::Open($lock, "CreateNew", "Write", "ReadWrite")',
    'try {',
    '  $stream.Write($bytes, 0, $bytes.Length); $stream.Flush()',
    '  foreach ($phase in "installing","restoring","waiting") {',
    '    @{id="outer";phase=$phase} | ConvertTo-Json | Set-Content "$env:TEMP\\pui-update-status.json"',
    '    try { if ($null -ne (Enter-PuiLifecycle staged)) { throw "duplicate lock" }; Write-Host "borrowed $phase" }',
    '    catch { if ($phase -ne "waiting") { throw }; Write-Host "refused $phase" }',
    '  }',
    '} finally { $stream.Dispose() }',
    'if (!(Test-Path $lock)) { throw "lost parent lock" }',
  ]);
  assert.match(result, /borrowed installing[\s\S]+borrowed restoring[\s\S]+refused waiting/);
});

function stagedValidation(t, failure, installed) {
  const update = read("update.ps1");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui staged validation "));
  t.after(() => fs.rmSync(temp, { recursive:true, force:true }));
  fs.mkdirSync(path.join(temp, "lib"));
  for (const file of ["stack.json", "lib/pui-windows-runtime.ps1", "lib/pui-updater.js", "lib/pui-config.js", "lib/pui-release.js"]) {
    fs.copyFileSync(path.join(root, file), path.join(temp, file));
  }
  fs.writeFileSync(path.join(temp, "package.json"), '{"version":"1.5.1"}');
  fs.writeFileSync(path.join(temp, "doctor.ps1"), 'Write-Host "DOCTOR"; exit [int]($env:FAILURE -eq "doctor")');
  if (installed) {
    for (const dir of ["menu", "startup"]) fs.mkdirSync(path.join(temp, dir));
    fs.writeFileSync(path.join(temp, "lib/pui-app-mode.ps1"), [
      read("lib/pui-app-mode.ps1"),
      'function Get-PuiAppFolders { @{ Local=$env:LOCALAPPDATA; Programs="$env:APPDATA\\menu"; Startup="$env:APPDATA\\startup" } }',
      'function Get-PuiStartupApproval { return $null }',
    ].join("\n"));
    fs.writeFileSync(path.join(temp, "lib/pui-desktop-build.ps1"), [
      'function Get-PuiDesktopMissingPrerequisite($Build) {',
      '  if (!(Test-Path "$env:TEMP\\pui-update.lock")) { throw "unlocked probe" }',
      '  Write-Host "PROBE $Build"; if ($env:FAILURE -ne "build") { return "WebView2 Runtime" }',
      '}',
      'function Build-PuiDesktop { throw "fixture build failed" }',
    ].join("\n"));
    if (installed !== "Legacy") {
      const mode = installed === "Web" ? "Web" : "Desktop";
      const record = {mode, revision:0, files:{}, shortcuts:{}};
      if (mode === "Desktop") {
        const bin = path.join(temp, "Programs/PUI");
        fs.mkdirSync(bin, {recursive:true});
        const write = (file, bytes) => {
          fs.writeFileSync(file, bytes);
          return require("node:crypto").createHash("sha256").update(bytes).digest("hex");
        };
        record.revision = require("../stack.json").desktop.revision + Number(installed === "Revision");
        for (const name of ["PUI.exe", "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll", "WebView2Loader.dll", "LICENSE.txt"]) {
          record.files[name] = write(path.join(bin, name), name);
        }
        for (const dir of ["menu", "startup"]) record.shortcuts[dir] = write(path.join(temp, dir, "PUI.lnk"), dir);
        if (installed === "Damaged") fs.writeFileSync(path.join(bin, "PUI.exe"), "edited");
      }
      fs.mkdirSync(path.join(temp, "PUI"));
      fs.writeFileSync(path.join(temp, "PUI/app-mode.json"), JSON.stringify(record));
    }
  } else fs.writeFileSync(path.join(temp, "lib/pui-app-mode.ps1"), [
    'function Get-PuiAppMode { if ($active -and $env:FAILURE -eq "wrong-mode") { return @{Mode="Desktop"} }; @{Mode="Web";Autostart=$true} }',
    'function Prepare-PuiAppMode { param($PreviousVersion) Write-Host "PRIOR $PreviousVersion"; @{Mode="Desktop";Previous=(Get-PuiAppMode)} }',
    'function Set-PuiAppMode($Prepared) { $Prepared }',
    'function Complete-PuiAppMode { $global:LASTEXITCODE=0; Write-Host "COMMIT" }',
    'function Undo-PuiAppMode { Write-Host "UNDO" }',
  ].join("\n"));
  const target = path.join(temp, ".pi/agent/extensions/pui-update");
  const prior = require("../lib/pui-update-extension.js").installExtension({ repoRoot:root, target });
  const restoring = failure === "restoring";
  const lock = path.join(temp, "pui-update.lock");
  if (restoring) {
    fs.writeFileSync(lock, JSON.stringify({id:"outer",pid:process.pid}));
    fs.writeFileSync(path.join(temp, "pui-update-status.json"), JSON.stringify({id:"outer",phase:"restoring"}));
  }
  // Keep the staged lock, snapshots, validation and unwind. Replace the package
  // installation and process operations with isolated fixture events.
  const start = update.indexOf('Write-Host "  updating @agegr/pi-web');
  const end = update.indexOf("# 9. The outer transaction");
  assert.ok(start > 0 && end > start);
  const script = update.slice(0, start) + update.slice(end);
  fs.writeFileSync(path.join(temp, "update.ps1"), script);
  fs.appendFileSync(path.join(temp, "lib/pui-windows-runtime.ps1"), [
    "",
    'function Get-PiWebPid {}',
    'function Stop-PuiBackend($App) { Write-Host "STOP $($App.Mode)"; if ($App.Mode -eq "Desktop" -and $env:FAILURE -eq "stop") { throw "unverified process" } }',
    'function Start-PiWebHidden($App) { if (!(Test-Path "$env:TEMP\\pui-update.lock")) { throw "unlocked launch" }; $script:active=$App.Mode; Write-Host "START $active" }',
    'function Wait-PiWebHealthy { Write-Host "HEALTH $active"; return $true }',
    'function Invoke-RestMethod($Uri) {',
    '  Write-Host "GET $Uri"',
    '  if (!$Uri.EndsWith("/api/app-update?identity=1")) { return @{error="GitHub unavailable"} }',
    '  if ($active -eq "Web" -and $env:FAILURE -and $env:FAILURE -ne "broken-recovery") { return @{currentVersion=$env:PRIOR} }',
    '  if ($env:FAILURE) { return @{currentVersion="1.4.1"} }',
    '  return @{currentVersion="1.5.1"}',
    '}',
  ].join("\n"));
  const code = [
    '$global:LASTEXITCODE=0',
    mockCommands,
    'function Get-CimInstance { @{ParentProcessId=[int]$env:OUTER_PID} }',
    'function pi { "fixture" }',
    'function npm { $global:LASTEXITCODE=[int]($env:FAILURE -eq "npm"); if ($args[0] -eq "--version") { return "11.0.0" }; $env:TEMP }',
    'function git { $global:LASTEXITCODE=[int]($env:FAILURE -eq "git"); "git version 2.0" }',
    'function node {',
    '  $global:LASTEXITCODE=0',
    '  if ($args[0] -eq "--version") { if ($env:FAILURE -eq "node") { return "v20.0.0" }; return "v22.19.0" }',
    '  if ($args[0] -eq "-e") { & $env:NODE_BINARY @args; $global:LASTEXITCODE=$LASTEXITCODE; return }',
    '  if ($args[0] -like "*pui-app-mode.js") {',
    '    Write-Host "APP $($args[1]) $($args[6])"',
    '    $args[0]=$env:APP_HELPER; & $env:NODE_BINARY @args; $global:LASTEXITCODE=$LASTEXITCODE; return',
    '  }',
    '  switch ($args[1]) {',
    '    "assert-safe-mcp-backup" { Write-Host "BACKUP" }',
    '    "standalone-busy" { if ($env:FAILURE -eq "busy") { $global:LASTEXITCODE=75 } }',
    '    "resolve-config-path" { "$env:TEMP\\ask.json" }',
    '    "resolve-web-config-path" { "$env:TEMP\\web.json" }',
    '    "spawn-guard" { $global:LASTEXITCODE=75 }',
    '    "restore-packages" { Write-Host "PACKAGES" }',
    '    "restore-snapshot" { Write-Host "SNAPSHOT" }',
    '  }',
    '}',
    '& "$env:TEMP\\update.ps1" -ApplyStaged',
    'exit $LASTEXITCODE',
  ].join("\n");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", code], {
    cwd:temp, windowsHide:true, encoding:"utf8", timeout:15000,
    env:{ ...process.env, APPDATA:temp, LOCALAPPDATA:temp, USERPROFILE:temp, TEMP:temp, TMP:temp,
      NODE_BINARY:process.execPath, PRIOR:prior.puiVersion, PI_CODING_AGENT_DIR:"", PUI_CAN_DEFER_IDLE:installed ? "1" : "",
      PUI_APPLY_STAGED:restoring ? "1" : "", OUTER_PID:String(process.pid),
      APP_HELPER:path.join(root, "lib/pui-app-mode.js"), PUI_FAIL_AT:"", PUI_NONINTERACTIVE:"1", FAILURE:failure },
  });
  assert.equal(fs.existsSync(lock), restoring);
  assert.equal(fs.existsSync(path.join(temp, "PUI/app-mode.lock")), false);
  return { ...result, temp };
}

for (const installed of ["Legacy", "Revision", "Damaged", "Desktop", "Web"]) {
  test("staged updates check desktop dependencies only for a required build from " + installed, { skip:process.platform !== "win32" }, t => {
    const result = stagedValidation(t, "", installed);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /switch to PUI Desktop/);
    if (installed === "Desktop" || installed === "Web") {
      assert.doesNotMatch(result.stdout, /PROBE/);
      assert.ok(result.stdout.includes("APP plan " + installed));
      assert.ok(result.stdout.includes("START " + installed));
    } else {
      assert.match(result.stdout, /PROBE True[\s\S]+WebView2 Runtime[\s\S]+APP plan Web[\s\S]+BACKUP[\s\S]+STOP (Web|Legacy)[\s\S]+APP apply[\s\S]+START Web[\s\S]+DOCTOR[\s\S]+APP commit/);
      assert.doesNotMatch(result.stdout, /STOP Desktop/);
      if (installed === "Damaged") assert.equal(fs.readFileSync(path.join(result.temp, "Programs/PUI/PUI.exe"), "utf8"), "edited");
    }
    const saved = JSON.parse(fs.readFileSync(path.join(result.temp, "PUI/app-mode.json")));
    assert.equal(saved.mode, installed === "Desktop" ? "Desktop" : "Web");
    assert.equal(fs.existsSync(path.join(result.temp, "startup/pui-piweb.vbs")), ["Damaged", "Revision"].includes(installed));
  });
}

test("staged update rejects broken tools and releases prepared Web on idle deferral", { skip:process.platform !== "win32" }, t => {
  for (const tool of ["node", "npm", "git"]) {
    const result = stagedValidation(t, tool, "Legacy");
    assert.equal(result.status, 76, result.stdout + result.stderr);
    assert.match(result.stdout, /PUI update aborted before mutation/);
    assert.match(result.stdout, new RegExp(tool + ": .*" + (tool === "node" ? "22.19.0" : "failed"), "i"));
    assert.doesNotMatch(result.stdout, /PROBE|APP get|BACKUP|STOP|PACKAGES/);
  }
  const busy = stagedValidation(t, "busy", "Legacy");
  assert.equal(busy.status, 75, busy.stdout + busy.stderr);
  assert.match(busy.stdout, /APP plan Web[\s\S]+update deferred[\s\S]+APP undo/);
  assert.doesNotMatch(busy.stdout, /APP apply|STOP|PACKAGES/);
  assert.deepEqual(fs.readdirSync(path.join(busy.temp, "PUI")), []);
});

test("a failed build aborts before backups and a borrowed rollback leaves Legacy unchanged", { skip:process.platform !== "win32" }, t => {
  const build = stagedValidation(t, "build", "Legacy");
  assert.equal(build.status, 76, build.stdout + build.stderr);
  assert.match(build.stdout, /PROBE True[\s\S]+APP plan Desktop[\s\S]+APP undo[\s\S]+fixture build failed/);
  assert.equal(build.stdout.match(/switch to PUI Desktop/g)?.length, 1);
  assert.match(build.stdout, /APP plan Desktop[\s\S]+switch to PUI Desktop.*WebView2 SDK[\s\S]+\.\/install\.ps1 -AppMode Web[\s\S]+\.\/install\.ps1 -ReinstallApp -AppMode Web[\s\S]+APP undo/);
  assert.doesNotMatch(build.stdout, /BACKUP|STOP|PACKAGES|APP apply/);
  assert.deepEqual(fs.readdirSync(path.join(build.temp, "PUI")), []);
  const repair = stagedValidation(t, "build", "Revision");
  assert.equal(repair.status, 76, repair.stdout + repair.stderr);
  assert.match(repair.stdout, /fixture build failed/);
  assert.doesNotMatch(repair.stdout, /switch to PUI Desktop/);
  const restored = stagedValidation(t, "restoring", "Legacy");
  assert.equal(restored.status, 0, restored.stdout + restored.stderr);
  assert.match(restored.stdout, /STOP Legacy[\s\S]+START Legacy[\s\S]+DOCTOR/);
  assert.doesNotMatch(restored.stdout, /PROBE|APP apply|APP commit|switch to PUI Desktop/);
  assert.equal(fs.existsSync(path.join(restored.temp, "PUI/app-mode.json")), false);
});

test("rejected Web fallback restores desktop ownership and recovers without starting the EXE", { skip:process.platform !== "win32" }, t => {
  const result = stagedValidation(t, "doctor", "Damaged");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /APP apply[\s\S]+START Web[\s\S]+DOCTOR[\s\S]+APP undo[\s\S]+PACKAGES[\s\S]+APP preflight[\s\S]+START Web[\s\S]+healthy again/);
  assert.doesNotMatch(result.stdout, /STOP Desktop|START Desktop|APP commit/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(result.temp, "PUI/app-mode.json"))).mode, "Desktop");
  assert.equal(fs.readFileSync(path.join(result.temp, "Programs/PUI/PUI.exe"), "utf8"), "edited");
  assert.deepEqual(fs.readdirSync(path.join(result.temp, "startup")), ["PUI.lnk"]);
});

test("standalone staged apply validates live identity offline before commit", { skip:process.platform !== "win32" }, t => {
  const result = stagedValidation(t, "");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(result.stdout.includes("PRIOR " + require("../package.json").version));
  assert.match(result.stdout, /DOCTOR[\s\S]+GET .*\/api\/app-update\?identity=1[\s\S]+COMMIT/);
  assert.doesNotMatch(result.stdout, /UNDO|STOP Desktop|START Web/);
});

for (const failure of ["bridge", "doctor", "broken-recovery", "wrong-mode", "stop"]) {
  test(`standalone staged apply recovers under lock after rejection (${failure})`, { skip:process.platform !== "win32" }, t => {
    const result = stagedValidation(t, failure);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    if (failure === "doctor") assert.match(result.stdout, /UPDATE FAILED VALIDATION/);
    else assert.match(result.stderr, /Pi Web bridge did not report the installed PUI version 1.5.1/);
    assert.doesNotMatch(result.stdout, /COMMIT|transaction worker will restore/);
    assert.match(result.stdout, /START Desktop[\s\S]+DOCTOR[\s\S]+STOP Desktop/);
    if (failure === "stop") {
      assert.match(result.stdout, /unverified process/);
      assert.doesNotMatch(result.stdout, /PACKAGES|SNAPSHOT|START Web/);
      return;
    }
    assert.match(result.stdout, /STOP Desktop\s+UNDO\s+PACKAGES\s+(?:SNAPSHOT\s+){10}/);
    if (failure === "wrong-mode") {
      assert.match(result.stdout, /previous Windows app mode/);
      assert.doesNotMatch(result.stdout, /START Web|healthy again/);
      return;
    }
    assert.match(result.stdout, /(?:SNAPSHOT\s+){10}[\s\S]*START Web\s+HEALTH Web\s+GET .*\/api\/app-update\?identity=1/);
    if (failure === "broken-recovery") {
      assert.ok(result.stdout.includes("Pi Web bridge did not report the installed PUI version " + require("../package.json").version));
      assert.doesNotMatch(result.stdout, /healthy again/);
    } else assert.match(result.stdout, /healthy again/);
  });
}
