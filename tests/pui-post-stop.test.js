const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

function idleGate(file, startMarker, endMarker) {
  const source = fs.readFileSync(path.join(__dirname, "..", file), "utf8").replaceAll("\r\n", "\n");
  const end = source.indexOf(endMarker);
  const start = source.lastIndexOf(startMarker, end);
  assert.ok(start >= 0 && end > start);
  return source.slice(start, end);
}

for (const phase of ["install", "update"]) test(`Windows ${phase} defers late work with an old Desktop wrapper and missing installed updater`,
  { skip: process.platform !== "win32" }, () => {
    const command = [
      '$ErrorActionPreference="Stop"; . ./lib/pui-windows-runtime.ps1',
      '$Stack=@{piWeb=@{port=60557}}; $ScriptDir=$PWD.Path; $previousApp=@{Mode="Desktop";Healthy=$true}',
      '$env:PUI_CAN_DEFER_IDLE="1"; $stopPhase=$false',
      'function Get-PiWebPid { 123 }',
      'function Invoke-RestMethod { [pscustomobject]@{runningSessionIds=@();subagentsActiveSessionIds=@()} }',
      'function Invoke-PuiDesktop { throw "old wrapper requires installed updater and forces stop" }',
      'function node { $global:LASTEXITCODE=0; if ($args[1] -eq "stop-managed") {',
      'if ($args[0] -ne (Join-Path $PWD "lib/pui-updater.js") -or $args[2] -ne "--idle") { throw "unsafe stop" }',
      'Write-Host "late work"; $global:LASTEXITCODE=75 } }',
      'function Wait-PiWebStopped { throw "unexpected shutdown" }',
      idleGate(phase + ".ps1", "Remove-Item Env:PUI_REQUIRE_INSTALLED_IDENTITY", "# The identity requirement belongs"),
      ...(phase === "update" ? ["} while ($false)"] : []),
    ].join("\n");
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
      { cwd: path.resolve(__dirname, ".."), encoding: "utf8", timeout: 10000, windowsHide: true });
    assert.equal(result.status, 75, result.stdout + result.stderr);
    assert.match(result.stdout, /late work/);
    if (phase === "update") assert.match(result.stdout, /^\s*active Pi Web sessions appeared; update deferred without stopping them\s*$/m);
  });

test("Windows restart waits for late Web work after package mutation without deferring", { skip: process.platform !== "win32" }, () => {
  const command = [
    '$ErrorActionPreference="Stop"; . ./lib/pui-windows-runtime.ps1',
    '$Stack=@{piWeb=@{port=60558}}; $previousApp=@{Mode="Web"}',
    '$env:PUI_CAN_DEFER_IDLE="1"; $packagesMutated=$true; $script:calls=0',
    'function node {',
    '  if ($args[1] -ne "stop-managed" -or $args[2] -ne "--idle") { throw "unsafe forced stop" }',
    '  $script:calls++; Write-Host "check $script:calls"',
    '  $global:LASTEXITCODE=if ($script:calls -eq 1) { 75 } else { 0 }',
    '}',
    'function Start-Sleep { Write-Host "waiting" }',
    'function Wait-PiWebStopped { Write-Host "verified"; return $true }',
    idleGate("update.ps1", "# 9. The outer transaction", "$app = Set-PuiAppMode"),
  ].join("\n");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
    { cwd: path.resolve(__dirname, ".."), encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /check 1\s+waiting\s+check 2\s+verified/);
});

// Web returns during the post-stop wait. Its first poll has a running child,
// then both Web and standalone are idle. Only then may the second stop run.
for (const current of ["0", "1"]) {
  const worker = current === "1" ? "current" : "legacy";
  const env = { ...process.env, PUI_CAN_DEFER_IDLE: current };
  for (const osName of ["Linux", "macOS"]) test(`Bash rechecks Web after waiting for standalone Pi (${worker}, ${osName})`, () => {
    const bash = process.platform === "win32" ? path.join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "bash";
    const input = [
      "set -e",
      `calls=0 web=1 stops=0 waits=0 OS_NAME=${osName} STOP_PHASE=0 package_dir=fixture AUTOSTART_CONFIGURED=0`,
      "systemctl() { return 1; }",
      'jget() { echo fixture; }',
      'back_up_config() { backed="$backed $1"; }',
      'node() { if [ "$1" = -e ]; then command node "$@"; else case "$2" in',
      'resolve-web-config-path) echo "web-$waits" ;; resolve-config-path) echo "ask-$waits" ;;',
      'mac-disabled) echo no ;; stop-mac) [ "$3" = --idle ] && stop_piweb_processes ;;',
      'validate) checked="$checked $3" ;; preflight-mcp) return 0 ;;',
      'snapshot-packages) echo "snapshot $stops $PUI_SNAPSHOT_WEB_PATH $PUI_SNAPSHOT_ASK_PATH" ;; *) return 1 ;; esac; fi; }',
      "piweb_running() { [ $web = 1 ]; }",
      "stop_piweb_processes() { echo stop; stops=$((stops+1)); web=0; }",
      "env() { calls=$((calls+1)); if [ $calls = 2 ]; then return 75; fi; return 0; }",
      "sleep() { waits=$((waits+1)); echo waiting; web=1; }",
      'curl() { if [ $waits = 1 ]; then echo \'{"runningSessionIds":[],"subagentsActiveSessionIds":["child"]}\'; else echo \'{"runningSessionIds":[],"subagentsActiveSessionIds":[]}\'; fi; }',
      idleGate("update.sh", "# Final fail-safe idle check", "PACKAGES_MUTATED=1"),
      '[ "$backed" = " web-2 ask-2" ] && [ "$checked" = "$backed" ] || exit 9',
      'echo "ready $calls $stops $web $ASK_USER_CONFIG"',
    ].join("\n");
    const result = spawnSync(bash, ["-s"], { input, encoding: "utf8", timeout: 10000, env });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /stop\s+waiting\s+waiting\s+stop\s+snapshot 2 web-2 ask-2\s+ready 6 2 0 ask-2/);
  });

  if (process.platform === "win32") {
    test(`PowerShell rechecks Web after waiting for standalone Pi (${worker})`, () => {
      const command = [
        "$ScriptDir = $PWD.Path",
        "$script:calls = $script:stops = $script:waits = 0; $script:web = 1; $stopPhase = $false",
        "function node { switch ($args[1]) {",
        "'resolve-web-config-path' { return \"web-$script:waits\" } 'resolve-config-path' { return \"ask-$script:waits\" }",
        "'validate' { $script:checked += \" $($args[2])\"; return } 'preflight-mcp' { return }",
        "'snapshot-packages' { Write-Output \"snapshot $script:stops $env:PUI_SNAPSHOT_WEB_PATH $env:PUI_SNAPSHOT_ASK_PATH\"; return } }",
        "$script:calls++; $global:LASTEXITCODE = if ($script:calls -eq 2) { 75 } else { 0 } }",
        'function Backup-PuiConfig($f) { $script:backed += " $f" }',
        "function Start-Sleep { $script:waits++; Write-Output waiting; $script:web = 1 }",
        "function Get-PiWebPid { if ($script:web) { 123 } }",
        "function Stop-PuiBackend { $script:stops++; $script:web = 0 }",
        "function Wait-PiWebStopped { return !$script:web }",
        "function Invoke-RestMethod { $children = @(); if ($script:waits -eq 1) { $children += 'child' }; [pscustomobject]@{ runningSessionIds=@(); subagentsActiveSessionIds=$children } }",
        idleGate("update.ps1", "Remove-Item Env:PUI_REQUIRE_INSTALLED_IDENTITY", "# The identity requirement belongs"),
        idleGate("update.ps1", "# The identity requirement belongs", "$packagesMutated = $true"),
        'if ($script:backed -ne " web-2 ask-2" -or $script:checked -ne $script:backed) { exit 9 }',
        'Write-Output "ready $script:calls $script:stops $script:web $askUserConfig"',
      ].join("\n");
      const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command],
        { encoding: "utf8", timeout: 10000, windowsHide: true, env });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /waiting\s+waiting\s+stopping running pi-web.*\s+snapshot 2 web-2 ask-2\s+ready 6 2 0 ask-2/);
    });
  }
}

test("Mac staged apply starts and verifies a stopped backend without enabling login before returning to a legacy worker", () => {
  const bash = process.platform === "win32" ? path.join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "bash";
  const shell = fs.readFileSync(path.join(__dirname, "..", "update.sh"), "utf8").replaceAll("\r\n", "\n");
  for (const fail of ["none", "start-mac", "mac-health"]) {
    const input = [
      "set -e",
      "OS_NAME=macOS PLIST=update.sh SCRIPT_DIR=. MAC_APP=helper MAC_APP_ID=test MAC_STARTED=0",
      "PIWEB_STOPPED=0 PIWEB_HEALTHY=0 AUTOSTART_CONFIGURED=0 PACKAGE_SNAPSHOT='' PACKAGES_MUTATED=1",
      'env() { return 0; }; piweb_running() { return 1; }; pi-web() { exit 91; }',
      'launchctl() { exit 92; }; recover_piweb_service() { [ "$PIWEB_STOPPED" = 0 ]; }',
      'restore_background_patch_on_exit() { exit "$1"; }; pui_fail() { :; }; bash() { echo doctor; }',
      'node() { case "$2" in',
      'mac-disabled) echo yes ;; apply) echo Desktop ;;',
      'stop-mac|start-mac|mac-health|undo|commit) echo "$2"; if [ "$2" = "$FAIL" ]; then return 17; fi ;;',
      '*) exit 93 ;; esac; }',
      idleGate("update.sh", "finish_update_on_exit() {", 'PACKAGE_SNAPSHOT=""'),
      "trap finish_update_on_exit EXIT",
      idleGate("update.sh", "STOP_PHASE=1", "# Settings may have changed"),
      '[ "$AUTOSTART_CONFIGURED:$PIWEB_STOPPED" = 0:0 ] || exit 94',
      idleGate("update.sh", 'PIWEB_BIN="$(command -v pi-web', 'PUI_VERSION="$(node -p'),
      shell.slice(shell.lastIndexOf('if [ -n "$MAC_APP_ID" ]; then')),
    ].join("\n");
    const result = spawnSync(bash, ["-s"], { input, encoding: "utf8", timeout: 10000, env: { ...process.env, FAIL: fail } });
    const log = result.stdout + result.stderr;
    assert.equal(result.status, fail === "none" ? 0 : 17, log);
    if (fail === "none") assert.match(log, /stop-mac[\s\S]*start-mac[\s\S]*mac-health\s+doctor\s+commit[\s\S]*Update complete/);
    else {
      assert.match(log, new RegExp(fail + "\\s+stop-mac\\s+undo"));
      assert.doesNotMatch(log, /doctor|commit|Update complete/);
    }
  }
});

function macRollback({ owner, started, stopped = 1, mutated = 1, canDefer = 0, fail = "", retries = 1 }) {
  const bash = process.platform === "win32" ? path.join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "bash";
  const input = [
    "set -euo pipefail",
    "OS_NAME=macOS SCRIPT_DIR=. MAC_APP=helper MAC_APP_ID=test MAC_STARTED=" + started + " MAC_LOCK=" + owner,
    "PIWEB_STOPPED=" + stopped + " PIWEB_HEALTHY=" + started + " PACKAGES_MUTATED=" + mutated + " PACKAGE_SNAPSHOT=fixture busy=" + retries,
    "DEFERRED_IDLE=0 STOP_PHASE=1 PUI_CAN_DEFER_IDLE=" + canDefer,
    "BACKGROUND_PATCH_COMMITTED=0 BACKGROUND_PATCH=background BACKGROUND_SNAPSHOT=fixture",
    "WEB_ACCESS_PATCH_COMMITTED=1 SUBAGENTS_PATCH_COMMITTED=1 SESSION_COMMUNICATION_PATCH_COMMITTED=1",
    "REASONING_PATCH_COMMITTED=1 SKILL_LOADER_SNAPSHOT_COMMITTED=1 SESSION_COMMUNICATION_SNAPSHOT_COMMITTED=1",
    "MODEL_CATALOG_SNAPSHOT_COMMITTED=1 MODEL_POLICY_SNAPSHOT_COMMITTED=1 SESSION_TITLE_SNAPSHOT_COMMITTED=1",
    "WEB_ACCESS_SNAPSHOT='' SUBAGENTS_SNAPSHOT='' SESSION_COMMUNICATION_PATCH_SNAPSHOT='' REASONING_SNAPSHOT=''",
    "SKILL_LOADER_SNAPSHOT='' SESSION_COMMUNICATION_SNAPSHOT='' MODEL_CATALOG_SNAPSHOT='' MODEL_POLICY_SNAPSHOT='' SESSION_TITLE_SNAPSHOT=''",
    'sleep() { echo waiting; busy=$((busy-1)); }; rm() { :; }; release_mac_lock() { echo handoff; MAC_LOCK=""; }',
    'exec 3>&1',
    'node() { if [ "$1" = -e ]; then echo notice; return 1; fi; case "$2" in',
    'stop-mac) [ "$3" = --idle ] || exit 90; if [ "$busy" -gt 0 ]; then echo busy; return 1; fi; echo stopped ;;',
    'undo|restore-packages|restore-snapshot) echo "$2" >&3; [ "$2" != "$FAIL" ] ;; *) exit 91 ;; esac; }',
    'recover_piweb_service() { if [ "$PIWEB_STOPPED" = 1 ]; then echo restart; fi; }',
    idleGate("update.sh", "reject_preflight() {", "trap reject_preflight EXIT"),
    idleGate("update.sh", "restore_background_patch_on_exit() {", "# Any abort between"),
    idleGate("update.sh", "finish_update_on_exit() {", 'PACKAGE_SNAPSHOT=""'),
    "trap finish_update_on_exit EXIT",
    "exit 17",
  ].join("\n");
  return spawnSync(bash, ["-s"], { input, encoding: "utf8", timeout: 10000, env: { ...process.env, FAIL: fail } });
}

test("Mac rollback waits for verified idle shutdown before undo and outer restoration", () => {
  for (const owner of ["borrowed", "direct"]) {
    for (const started of [0, 1]) {
      const result = macRollback({ owner, started });
      const stop = started ? "busy\nwaiting\nstopped\n" : "";
      const restart = owner === "direct" ? "restart\n" : "";
      assert.equal(result.stdout, stop + "undo\nrestore-packages\nrestore-snapshot\n" + restart + "handoff\n", result.stderr);
      assert.equal(result.status, 17);
    }
  }
});

test("Mac rollback keeps a stopped backend or incomplete restoration offline", () => {
  for (const fail of ["", "undo", "restore-packages", "restore-snapshot"]) {
    const result = macRollback({ owner: "direct", started: 1, stopped: fail ? 1 : 0, fail });
    assert.equal(result.stdout, "busy\nwaiting\nstopped\nundo\nrestore-packages\nrestore-snapshot\nhandoff\n", result.stderr);
    assert.notEqual(result.status, 0);
  }
});

test("Mac stopped preflight only recovers for a direct invocation or deferrable outer update", () => {
  for (const [owner, canDefer, recover] of [["borrowed", 0, false], ["borrowed", 1, true], ["direct", 0, true]]) {
    const result = macRollback({ owner, started: 0, mutated: 0, canDefer });
    assert.equal(result.stdout, recover ? "undo\nrestart\nhandoff\n" : "undo\nhandoff\n", result.stderr);
    assert.equal(result.status, canDefer ? 76 : 17);
  }
});

test("Persistent Mac shutdown failures report once without permitting live restoration", () => {
  for (const owner of ["borrowed", "direct"]) {
    const result = macRollback({ owner, started: 1, retries: 6 });
    const notices = result.stdout.match(/notice/g) || [];
    assert.equal(notices.length, owner === "borrowed" ? 1 : 0, result.stdout);
    assert.match(result.stdout, /waiting\nstopped\nundo\nrestore-packages\nrestore-snapshot/);
    assert.equal(result.status, 17);
  }
});

test("Mac rollback notices preserve the parent status and reject other transactions", () => {
  const source = fs.readFileSync(path.join(__dirname, "../update.sh"), "utf8");
  const script = source.match(/node -e '([^']*Rollback paused[^']*)' "\$SCRIPT_DIR\/lib\/pui-updater.js" "\$PPID"/)[1];
  for (const phase of ["installing", "restoring", "complete"]) {
    for (const pid of [123, 456]) {
      const status = { id: "outer", target: "1.5.0", phase, result: phase === "complete" ? "success" : null };
      const files = { lock: { id: "outer", pid }, status };
      const writes = [];
      const updater = {
        LOCK_FILE: "lock", STATUS_FILE: "status", UPDATE_LOG_FILE: "log",
        writeStatus(next) { writes.push(next); },
      };
      const io = {
        readFileSync(name) { return JSON.stringify(files[name]); },
        appendFileSync(name, message) { writes.push({ name, message }); },
      };
      const run = () => require("node:vm").runInNewContext(script, {
        process: { argv: ["node", "updater", "123"], exit() { throw Error("rejected"); } },
        require(name) { return name === "node:fs" ? io : updater; },
      });
      if (pid !== 123 || phase === "complete") {
        assert.throws(run, /rejected/);
        assert.equal(writes.length, 0);
      } else {
        run();
        const { error, ...remaining } = writes[0];
        assert.deepEqual(remaining, status);
        assert.match(error, /Rollback paused.*doctor\.sh/);
        assert.deepEqual(writes[1], { name: "log", message: error + "\n" });
      }
    }
  }
});

test("Linux rollback stops a restarted Pi Web before restoring packages/snapshots and recovers after", () => {
  const bash = process.platform === "win32" ? path.join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "bash";
  const input = [
    "set -euo pipefail",
    "OS_NAME=Linux SCRIPT_DIR=. MAC_APP='' MAC_APP_ID='' MAC_LOCK='' MAC_STARTED=0",
    "SERVICE_NAME=pui-piweb AUTOSTART_CONFIGURED=1 PIWEB_STOPPED=1 PIWEB_HEALTHY=1 PIWEB_RECOVERY_ATTEMPTED=0",
    "PACKAGES_MUTATED=1 PACKAGE_SNAPSHOT=fixture DEFERRED_IDLE=0 STOP_PHASE=1 PUI_CAN_DEFER_IDLE=0",
    "BACKGROUND_PATCH_COMMITTED=0 BACKGROUND_PATCH=background BACKGROUND_SNAPSHOT=fixture",
    "WEB_ACCESS_PATCH_COMMITTED=1 SUBAGENTS_PATCH_COMMITTED=1 SESSION_COMMUNICATION_PATCH_COMMITTED=1",
    "REASONING_PATCH_COMMITTED=1 SKILL_LOADER_SNAPSHOT_COMMITTED=1 SESSION_COMMUNICATION_SNAPSHOT_COMMITTED=1",
    "MODEL_CATALOG_SNAPSHOT_COMMITTED=1 MODEL_POLICY_SNAPSHOT_COMMITTED=1 SESSION_TITLE_SNAPSHOT_COMMITTED=1",
    "WEB_ACCESS_SNAPSHOT='' SUBAGENTS_SNAPSHOT='' SESSION_COMMUNICATION_PATCH_SNAPSHOT='' REASONING_SNAPSHOT=''",
    "SKILL_LOADER_SNAPSHOT='' SESSION_COMMUNICATION_SNAPSHOT='' MODEL_CATALOG_SNAPSHOT='' MODEL_POLICY_SNAPSHOT='' SESSION_TITLE_SNAPSHOT=''",
    "running=1",
    "rm() { :; }; sleep() { :; }; release_mac_lock() { :; }",
    "exec 3>&1",
    'piweb_running() { [ "$running" -eq 1 ]; }',
    'systemctl() { echo "systemctl:$*" >&3; if [ "$2" = stop ]; then running=0; fi; return 0; }',
    'stop_piweb_processes() { echo "stop-proc" >&3; running=0; }',
    'node() { case "$2" in restore-packages|restore-snapshot) echo "$2" >&3 ;; *) exit 91 ;; esac; }',
    'recover_piweb_service() { [ "$PIWEB_HEALTHY" -eq 0 ] || { echo "still-healthy" >&3; return 1; }; echo "recover" >&3; return 0; }',
    idleGate("update.sh", "restore_background_patch_on_exit() {", "# Any abort between"),
    idleGate("update.sh", "finish_update_on_exit() {", 'PACKAGE_SNAPSHOT=""'),
    "trap finish_update_on_exit EXIT",
    "exit 17",
  ].join("\n");
  const result = spawnSync(bash, ["-s"], { input, encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 17, result.stderr);
  assert.equal(result.stdout.trim(), "systemctl:--user stop pui-piweb\nrestore-packages\nrestore-snapshot\nrecover");
});

test("Windows update.ps1 stops Pi Web on borrowed-lock post-restart failure and exits 1 when pre-mutation recovery fails", { skip: process.platform !== "win32" }, () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "update.ps1"), "utf8");
  const restoreStart = source.indexOf("function Restore-PiWebAfterInterruptedUpdate");
  const restoreEnd = source.indexOf("Remove-Item Env:PUI_REQUIRE_INSTALLED_IDENTITY", restoreStart);
  const restoreFn = source.slice(restoreStart, restoreEnd);
  const finallyStart = source.indexOf("} finally {", source.indexOf("Complete-PuiAppMode -App $app"));
  const finallyEnd = source.indexOf("# Legacy recovery has no app commit", finallyStart);
  const finallyBlock = source.slice(finallyStart, finallyEnd);
  assert.ok(restoreFn && finallyBlock);

  // 1. Borrowed-lock ($stagedLock = $null) post-restart failure must still stop Pi Web before undo/restore.
  const borrowedCmd = [
    '$ErrorActionPreference = "Stop"',
    '$ScriptDir = $PWD.Path; $stagedRun = $true; $stagedLock = $null; $packagesMutated = $true',
    '$packageCommitted = $false; $prepared = @{ Mode = "Desktop" }; $app = @{ Mode = "Desktop" }',
    '$packageSnapshot = "pkg"; $piWebStopped = $true; $piWebHealthy = $true; $piWebRecoveryAttempted = $false',
    '$deferredIdle = $false; $stopPhase = $false',
    '$sessionCommunicationPatchSnapshot = $null; $sessionCommunicationSnapshot = $null; $modelCatalogSnapshot = $null',
    '$modelPolicySnapshot = $null; $sessionTitleSnapshot = $null; $skillLoaderSnapshot = $null',
    '$reasoningSnapshot = $null; $subagentsSnapshot = $null; $backgroundSnapshot = $null; $webAccessSnapshot = $null',
    'function Stop-PuiBackend($a) { Write-Host "stop-backend" }',
    'function Wait-PiWebStopped { Write-Host "wait-stopped"; return $true }',
    'function Undo-PuiAppMode($App) { Write-Host "undo-app" }',
    'function node { Write-Host "node:$($args[1])"; $global:LASTEXITCODE = 0 }',
    'function Remove-Item { }',
    'function Wait-IfInteractive { }',
    restoreFn,
    'try { throw "doctor failed" ' + finallyBlock,
  ].join("\n");
  const borrowedRes = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", borrowedCmd], {
    cwd: path.resolve(__dirname, ".."), encoding: "utf8", timeout: 10000, windowsHide: true,
  });
  assert.match(borrowedRes.stdout, /stop-backend\s+wait-stopped\s+undo-app\s+node:restore-packages/, borrowedRes.stdout + borrowedRes.stderr);

  // 2. Pre-mutation $stopPhase failure when Pi Web recovery fails must exit 1 (not 76).
  const preMutationCmd = [
    '$ErrorActionPreference = "Stop"',
    '$env:PUI_CAN_DEFER_IDLE = "1"',
    '$ScriptDir = $PWD.Path; $stagedRun = $true; $stagedLock = $null; $packagesMutated = $false',
    '$packageCommitted = $false; $prepared = $null; $app = $null; $previousApp = @{ Mode = "Web" }',
    '$Stack = @{ piWeb = @{ url = "http://127.0.0.1:3141" } }',
    '$piWebStopped = $true; $piWebHealthy = $false; $piWebRecoveryAttempted = $false',
    '$deferredIdle = $false; $stopPhase = $true',
    '$packageSnapshot = $null; $webAccessSnapshot = $null; $backgroundSnapshot = $null; $subagentsSnapshot = $null',
    '$reasoningSnapshot = $null; $skillLoaderSnapshot = $null; $sessionTitleSnapshot = $null; $sessionCommunicationSnapshot = $null',
    '$modelCatalogSnapshot = $null; $modelPolicySnapshot = $null; $sessionCommunicationPatchSnapshot = $null',
    'function Start-PiWebHidden { throw "launch failed" }',
    'function Wait-IfInteractive { }',
    restoreFn,
    'try { exit 1 ' + finallyBlock,
  ].join("\n");
  const preMutationRes = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", preMutationCmd], {
    cwd: path.resolve(__dirname, ".."), encoding: "utf8", timeout: 10000, windowsHide: true,
  });
  assert.equal(preMutationRes.status, 1, preMutationRes.stdout + preMutationRes.stderr);
  assert.doesNotMatch(preMutationRes.stdout, /PUI update aborted before mutation/);
});

test("direct staged-apply defers snapshot deletion until after app-mode commit in update.ps1 and update.sh", () => {
  const ps = fs.readFileSync(path.join(__dirname, "..", "update.ps1"), "utf8");
  const psGuardSection = ps.slice(ps.indexOf("spawn-guard"), ps.indexOf("Complete-PuiAppMode -App $app"));
  assert.doesNotMatch(psGuardSection, /Remove-Item\s+\$\w+Snapshot/, "update.ps1 must not delete snapshots before Complete-PuiAppMode");

  const sh = fs.readFileSync(path.join(__dirname, "..", "update.sh"), "utf8");
  const shGuardSection = sh.slice(sh.indexOf("spawn-guard"), sh.indexOf('node "$MAC_APP" commit "$MAC_APP_ID"'));
  assert.doesNotMatch(shGuardSection, /rm -rf -- "\$\w+SNAPSHOT"/, "update.sh must not delete snapshots before Mac app commit");
});
