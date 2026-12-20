const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

// Stop at the first lifecycle phase. Never run the uninstaller against the host.
for (const ps of [false, true]) {
  const file = ps ? "uninstall.ps1" : "uninstall.sh";
  const shell = ps ? (process.platform === "win32" ? "powershell.exe" : "pwsh")
    : process.platform === "win32" ? path.join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "bash";
  test(`${file} full uninstall backs up and validates Pi settings before any change`, (t) => {
    const source = fs.readFileSync(path.join(__dirname, "..", file), "utf8").replaceAll("\r", "");
    const start = source.indexOf("\n", source.indexOf("=== PUI uninstall"));
    const stop = source.indexOf("# 1. remove");
    assert.ok(start > 0 && stop > start && stop < source.search(/^\s*(?:& )?pi remove /m));
    const preflight = source.slice(start, stop);
    if (ps && process.platform !== "win32" && spawnSync(shell, ["-Version"]).error?.code === "ENOENT") {
      return t.skip("PowerShell unavailable");
    }
    for (const scenario of ["backup-error", "malformed", "scalar", "null", "empty", "valid", "missing", "integration-only", "unsafe-native", "unsafe-settings", "malformed-native", "malformed-native-integration-only", "valid-native"]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pui-full-"));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const original = { malformed: "{", scalar: '{"packages":"npm:pi-fff"}', null: '{"packages":null}', empty: "{}" }[scenario]
        ?? '{"packages":["npm:pi-fff"]}';
      if (scenario === "unsafe-native") fs.mkdirSync(path.join(dir, "native.json"));
      if (scenario === "malformed-native" || scenario === "malformed-native-integration-only") fs.writeFileSync(path.join(dir, "native.json"), "{");
      if (scenario === "valid-native") fs.writeFileSync(path.join(dir, "native.json"), '{"mcpServers":{}}');
      if (scenario === "unsafe-settings") fs.mkdirSync(path.join(dir, "settings.json"));
      else if (scenario !== "missing") fs.writeFileSync(path.join(dir, "settings.json"), original);
      const helper = scenario === "backup-error" ? "fail.js" : require.resolve("../lib/pui-config.js");
      fs.writeFileSync(path.join(dir, "fail.js"), 'process.exit(process.argv[2] === "backup" ? 1 : 0)');
      const full = scenario !== "integration-only" && scenario !== "malformed-native-integration-only";
      const probe = ps ? `
$ErrorActionPreference = "Stop"
$Full = $${full}
$Lib = $env:TEST_HELPER
$ScriptDir = $env:TEST_REPO_ROOT
$Stack = @{configPaths=@{piSettings="settings.json";mcpNative="native.json"}}
function Expand-Path($p) { return $p }
${preflight}
Write-Output "mutation reached"
` : `
set -euo pipefail
FULL=${Number(full)}
LIB="$TEST_HELPER"
SCRIPT_DIR="$TEST_REPO_ROOT"
jget() { if [ "$1" = configPaths.mcpNative ]; then echo native.json; else echo settings.json; fi; }
expand_path() { echo "$1"; }
${preflight}
echo "mutation reached"
`;
      const result = spawnSync(shell, ps ? ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(probe, "utf16le").toString("base64")] : ["-s"], {
        cwd: dir, input: ps ? undefined : probe, encoding: "utf8", timeout: 15000, windowsHide: true,
        env: { ...process.env, TEST_HELPER: helper, TEST_REPO_ROOT: path.resolve(__dirname, "..") },
      });
      const fail = ["backup-error", "malformed", "scalar", "null", "unsafe-native", "unsafe-settings", "malformed-native", "malformed-native-integration-only"].includes(scenario);
      assert.equal(result.status, fail ? 1 : 0, scenario + result.stderr);
      assert.equal(result.stdout.includes("mutation reached"), !fail);
      const backups = fs.readdirSync(dir).filter(name => name.startsWith("settings.json.pui-backup-"));
      assert.equal(backups.length, Number(full && !["missing", "backup-error", "unsafe-native", "unsafe-settings", "malformed-native"].includes(scenario)));
      if (backups.length) assert.equal(fs.readFileSync(path.join(dir, backups[0]), "utf8"), original);
    }
  });
}
