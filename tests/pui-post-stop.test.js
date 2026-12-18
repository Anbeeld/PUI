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

// Web returns during the post-stop wait. Its first poll has a running child,
// then both Web and standalone are idle. Only then may the second stop run.
for (const current of ["0", "1"]) {
  const worker = current === "1" ? "current" : "legacy";
  const env = { ...process.env, PUI_CAN_DEFER_IDLE: current };
  test(`Bash rechecks Web after waiting for standalone Pi (${worker})`, () => {
    const bash = process.platform === "win32" ? path.join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "bash";
    const input = [
      "set -e",
      "calls=0 web=1 stops=0 waits=0 OS_NAME=fixture STOP_PHASE=0 package_dir=fixture",
      'jget() { echo fixture; }',
      'back_up_config() { backed="$backed $1"; }',
      'node() { if [ "$1" = -e ]; then command node "$@"; else case "$2" in',
      'resolve-web-config-path) echo "web-$waits" ;; resolve-config-path) echo "ask-$waits" ;;',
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
        "function Stop-Process { $script:stops++; $script:web = 0 }",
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
