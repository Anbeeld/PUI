const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const repoRoot = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(repoRoot, file), "utf8");
// Comments may name a mechanism the script must no longer rely on.
const codeOnly = (content) => content.split(/\r?\n/).filter((line) => !/^\s*#/.test(line)).join("\n");
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const unixEntryPoints = ["install.sh", "update.sh", "uninstall.sh", "doctor.sh"];

test("install and update preserve UTF-8 detection in Windows PowerShell 5.1", () => {
  for (const script of ["install.ps1", "update.ps1"]) {
    assert.ok(read(script).startsWith("\uFEFF"), script + " requires a UTF-8 BOM for Windows PowerShell 5.1");
  }
});

test("lifecycle scripts consume effective pins so legacy compatibility pins stay retired", () => {
  for (const entry of ["install", "update", "doctor", "uninstall"]) {
    const ps = codeOnly(read(entry + ".ps1"));
    const sh = codeOnly(read(entry + ".sh"));
    assert.match(ps, /\$pkgs = @\(& node \(Join-Path \$ScriptDir "lib\\pui-release\.js"\) effective \$ScriptDir piPackages\)\s+if \(\$LASTEXITCODE -ne 0\)/, entry);
    assert.doesNotMatch(ps, /\$Stack\.piPackages/i, entry);
    if (entry === "uninstall") {
      assert.match(ps, /\$managedPackages = \$pkgs \+ @\(\$Stack\.retiredPiPackages\)/);
      assert.match(sh, /effective_stack="\$\(node "\$SCRIPT_DIR\/lib\/pui-release\.js" effective "\$SCRIPT_DIR"\)" \|\| exit 1/);
      assert.match(sh, /JSON\.parse\(process\.argv\[1\]\)[^]*?"\$effective_stack" "\$settings_file"/);
    } else {
      assert.match(ps, /foreach \(\$spec in \$pkgs\)/, entry);
      assert.match(sh, /managed_packages="\$\(node "\$SCRIPT_DIR\/lib\/pui-release\.js" effective "\$SCRIPT_DIR" piPackages\)" \|\| exit 1/, entry);
      assert.match(sh, /for spec in \$managed_packages; do/, entry);
      assert.doesNotMatch(sh, /s\.piPackages/, entry);
    }
  }
});

test("install, update and doctor use the effective web config on both platforms", () => {
  for (const entry of ["install", "update", "doctor"]) {
    assert.match(read(entry + ".ps1"), /\$piWebAccess = .*resolve-web-config-path.*configPaths\.piWebAccess.*configPaths\.piAgentDir/);
    assert.match(read(entry + ".sh"), /PI_WEB_ACCESS=.*resolve-web-config-path.*configPaths\.piWebAccess.*configPaths\.piAgentDir/);
  }
  assert.match(read("update.ps1"), /"validate" \$piWebAccess/);
  assert.match(read("update.sh"), /validate "\$PI_WEB_ACCESS"/);
});

test("Unix entry points are executable in Git", () => {
  const result = spawnSync("git", ["ls-files", "--stage", "--", ...unixEntryPoints], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);

  const modes = new Map(
    result.stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [mode, , , file] = line.split(/\s+/);
        return [file, mode];
      }),
  );
  for (const file of unixEntryPoints) assert.equal(modes.get(file), "100755", file);
});

test("Unix entry points retain LF endings in Windows worktrees", () => {
  assert.match(read(".gitattributes"), /^\*\.sh text eol=lf$/m);
  for (const file of unixEntryPoints) {
    assert.equal(fs.readFileSync(path.join(repoRoot, file)).includes(Buffer.from("\r\n")), false, file);
  }
});

test("all Unix entry points use the shared stack reader", () => {
  for (const file of unixEntryPoints) {
    const content = read(file);
    assert.match(content, /lib\/pui-stack\.js/);
    assert.doesNotMatch(content, /process\.stdout\.write\(JSON\.stringify\(v\)\)/);
  }
});

test("Unix lifecycle JavaScript snippets pass filesystem paths as arguments", () => {
  for (const file of unixEntryPoints) {
    assert.doesNotMatch(read(file), /require\(['"]\$(?:STACK|PIWEB_PKG|PI_SETTINGS|PI_WEB_ACCESS|MCP_SHARED|nested|hoisted|pw_pkg)/, file);
  }
});

test("Unix branding does not depend on platform-specific sed -i", () => {
  for (const file of ["install.sh", "update.sh"]) {
    assert.doesNotMatch(read(file), /sed -i/);
  }
});

test("lifecycle scripts disable npm's stall-prone audit step for pi-managed installs", () => {
  for (const file of ["install.sh", "update.sh", "install.ps1", "update.ps1"]) {
    const content = read(file);
    assert.match(content, /npm_config_audit\s*=\s*"?false"?/, `${file}: audit disabled before any npm or pi usage`);
    const disableIndex = content.search(/npm_config_audit\s*=\s*"?false"?/);
    const firstNpmUse = content.search(/(?:& npm |npm install|run_pi_bounded|Invoke-PiBounded)/);
    assert.ok(disableIndex !== -1 && firstNpmUse !== -1 && disableIndex < firstNpmUse, `${file}: npm_config_audit must be set before the first npm/pi invocation`);
  }
});

test("managed package reconciliation suppresses successful npm noise without hiding failures", () => {
  for (const file of ["install.sh", "update.sh", "install.ps1", "update.ps1"]) {
    assert.match(read(file), /npm_config_fund\s*=\s*"?false"?/, `${file}: funding notices disabled`);
  }
  for (const file of ["install.sh", "update.sh"]) {
    const content = read(file);
    assert.match(content, /run_pi_bounded --quiet-success install "\$spec"/, `${file}: package installs request quiet success output`);
    assert.match(content, /if \[ "\$code" -ne 0 \] \|\| \[ "\$quiet_success" -eq 0 \]; then[\s\S]*sed 's\/\^\/    \/' "\$tmp"/, `${file}: failures retain buffered command output`);
  }
  for (const file of ["install.ps1", "update.ps1"]) {
    const content = read(file);
    assert.match(content, /if \(\$pi\w*\.exit -ne 0\) \{[\s\S]*\$pi\w*\.out[\s\S]*failed to install \$spec/, `${file}: failed installs print buffered output`);
    assert.match(content, /reconciled managed extension \$spec/, `${file}: successful installs print one concise status`);
  }
});

test("network-facing pi commands are watchdog-bounded in every lifecycle script", () => {
  for (const file of ["install.sh", "update.sh"]) {
    const content = read(file);
    assert.match(content, /run_pi_bounded\(\) \{/, `${file}: bounded pi runner`);
    assert.match(content, /PI_TIMEOUT_SECONDS=120/, `${file}: per-call timeout`);
    assert.match(content, /kill -TERM -- "-\$pid"/, `${file}: watchdog kills the pi process group`);
    for (const verb of ["install", "remove"]) {
      assert.doesNotMatch(content, new RegExp(`(?<![\\w/-])pi ${verb} "\\.\\$spec"`), `${file}: raw pi ${verb} must go through the bounded runner`);
    }
    if (file === "update.sh") {
      assert.doesNotMatch(content, /(?<![-\w])pi update --models/, "update.sh: raw model refresh must go through the bounded runner");
    }
  }
  for (const file of ["install.ps1", "update.ps1"]) {
    const content = read(file);
    assert.match(content, /function Invoke-PiBounded/, `${file}: bounded pi runner`);
    assert.match(content, /WaitForExit\(\$TimeoutMs\)/, `${file}: bounded wait`);
    assert.match(content, /taskkill \/PID \$proc\.Id \/T \/F/, `${file}: watchdog kills the pi process tree`);
    assert.match(content, /timed out after/, `${file}: timeout surfaces a clear message`);
    assert.match(content, /Invoke-PiBounded -PiArgs @\("install", \$spec\)/, `${file}: pi install goes through the bounded runner`);
    assert.doesNotMatch(content, /& pi (install|remove)/, `${file}: raw pi install/remove is forbidden`);
    if (file === "update.ps1") assert.doesNotMatch(content, /& pi update --models/, "update.ps1: raw model refresh is forbidden");
  }
});

test("updaters delegate to the shared transaction worker and retain only model refresh", () => {
  const shell = read("update.sh");
  assert.match(shell, /lib\/pui-updater\.js/);
  assert.doesNotMatch(shell, /pi update --extensions/);
  assert.doesNotMatch(shell, /pi update --models[^\n]*\|\| true/);

  const powershell = read("update.ps1");
  assert.match(powershell, /lib[\\/]pui-updater\.js/);
  assert.doesNotMatch(powershell, /pi update --extensions/);
  assert.match(powershell, /modelsExit/);
});

test("PowerShell retirement handles mixed package strings and object registrations", (t) => {
  const shell = process.platform === "win32" ? "powershell.exe" : "pwsh";
  if (process.platform !== "win32" && spawnSync(shell, ["-Version"]).error?.code === "ENOENT") {
    return t.skip("PowerShell unavailable");
  }
  const script = read("update.ps1");
  const start = script.indexOf("$installedPackages = @()");
  const end = script.indexOf("foreach ($spec in $pkgs)", start);
  assert.ok(start > 0 && end > start);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pui-retire-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const custom = { source: "npm:example", extensions: ["./extension.ts"] };
  const packages = [custom, "npm:pi-fff@0.1.14", "npm:pi-mcp-adapter@7.0.1", "npm:other", "npm:@sting8k/pi-vcc"];
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ packages }));
  const probe = [
    '$ErrorActionPreference = "Stop"',
    '$piSettings = "settings.json"',
    '$Stack = Get-Content $env:TEST_STACK -Raw | ConvertFrom-Json',
    'function Invoke-PiBounded($PiArgs) { Add-Content calls.txt ($PiArgs -join " "); return @{ exit = 0 } }',
    script.slice(start, end),
    'if ($installedPackages[0].source -ne "npm:example" -or $installedPackages -notcontains "npm:other") { throw "lost custom package" }',
  ].join("\n");
  const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(probe, "utf16le").toString("base64")], {
    cwd: dir, env: { ...process.env, TEST_STACK: path.join(repoRoot, "stack.json") }, windowsHide: true, encoding: "utf8", timeout: 15000,
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.deepEqual(fs.readFileSync(path.join(dir, "calls.txt"), "utf8").trim().split(/\r?\n/), [
    "remove npm:@sting8k/pi-vcc", "remove npm:pi-mcp-adapter", "remove npm:pi-fff",
  ]);
});

test("updaters reconcile the exact managed Playwright MCP definition before validation", () => {
  for (const file of ["update.ps1", "update.sh"]) {
    const content = read(file);
    const reconciliation = content.indexOf("apply-mcp");
    const migrationBoundary = content.indexOf("config-migration");

    assert.notEqual(reconciliation, -1, `${file}: missing MCP reconciliation`);
    assert.ok(reconciliation < migrationBoundary, `${file}: MCP reconciliation must precede the migration boundary`);
    assert.match(content, /mcpShared|MCP_SHARED/, `${file}: shared MCP config path`);
    assert.match(content, /configPaths\.mcpNative/, `${file}: native MCP path`);
  }
});

test("Windows updater passes MCP paths to the helper without inline JSON", () => {
  assert.match(read("update.ps1"), /node \$Lib "apply-mcp" \$mcpNative \$mcpShared \$piSettings/);
});

test("installer completion text names the retained PUI integration", () => {
  for (const file of ["install.ps1", "install.sh"]) {
    const content = read(file);
    assert.doesNotMatch(content, /just a normal Pi installation/);
    assert.match(content, /update extension and Pi Web integration (?:stay|remain) installed/i);
  }
});

test("Windows entry points stay open after running unless driven as a non-interactive child", () => {
  for (const file of ["install.ps1", "update.ps1", "uninstall.ps1", "doctor.ps1"]) {
    const content = read(file);
    assert.match(content, /function Wait-IfInteractive/, `${file}: Wait-IfInteractive helper`);
    assert.match(content, /PUI_NONINTERACTIVE/, `${file}: non-interactive guard`);
    const lastFinally = content.lastIndexOf("} finally {");
    assert.notEqual(lastFinally, -1, `${file}: outer finally present`);
    assert.ok(content.indexOf("Wait-IfInteractive", lastFinally) !== -1, `${file}: finally pause on every exit path`);
  }
  const update = read("update.ps1");
  assert.match(update, /\$env:PUI_NONINTERACTIVE = "1"[\s\S]*& \$doctorScript/, "update.ps1 suppresses the pause for the doctor smoke-suite child");
  const updater = fs.readFileSync(path.join(repoRoot, "lib", "pui-updater.js"), "utf8");
  assert.match(updater, /PUI_NONINTERACTIVE: "1"/, "spawned update runs inherit the non-interactive marker");
});

test("both staged apply paths expose the same material failure-injection boundaries", () => {
  const boundaries = ["package-reconciliation", "config-migration", "pi-web-integration", "pi-8782-backport", "extension-replacement", "restart-health", "target-validation"];
  for (const file of ["update.ps1", "update.sh"]) {
    const content = read(file);
    for (const boundary of boundaries) assert.match(content, new RegExp(boundary), `${file}: ${boundary}`);
  }
});

test("Pi #8782 backport is applied at the Pi Web runtime seam and is fatal", () => {
  for (const file of ["install.ps1", "install.sh", "update.ps1", "update.sh"]) {
    const content = read(file);
    const npmInstall = content.indexOf(file.endsWith(".ps1")
      ? (file.startsWith("install") ? "installing @agegr/pi-web" : "updating @agegr/pi-web")
      : "npm install -g --ignore-scripts");
    const apply = content.indexOf("pui-pi-8782-backport.js");
    const restart = content.indexOf(file.endsWith(".ps1") ? "restarting pi-web" : "restarting LaunchAgent");
    assert.ok(npmInstall !== -1 && apply > npmInstall, `${file}: backport follows Pi Web installation`);
    assert.ok(restart === -1 || apply < restart, `${file}: backport precedes Pi Web restart`);
    assert.match(content, /pui-pi-8782-backport\.js/);
    assert.doesNotMatch(content.slice(apply, apply + 700), /\|\| true|catch \{\s*\}/, `${file}: backport failure is not ignored`);
  }
  const shellInstall = read("install.sh");
  assert.match(shellInstall, /pui-pi-8782-backport\.js" apply "\$SCRIPT_DIR" "\$PIWEB_PKG_ROOT"/);
  const shellUpdate = read("update.sh");
  const shellApply = shellUpdate.indexOf("pui-pi-8782-backport.js");
  assert.match(shellUpdate, /pui-pi-8782-backport\.js" apply "\$SCRIPT_DIR" "\$PIWEB_PKG_ROOT"/);
  assert.match(shellUpdate, /pui_fail pi-8782-backport/);
  assert.ok(shellUpdate.indexOf("pui_fail pi-8782-backport") > shellApply, "update.sh: backport failure boundary follows application");
  const psInstall = read("install.ps1");
  assert.match(psInstall, /pui-pi-8782-backport\.js[\s\S]*apply \$ScriptDir \$piWebPkgRoot/);
  const psUpdate = read("update.ps1");
  const psApply = psUpdate.indexOf("pui-pi-8782-backport.js");
  assert.match(psUpdate, /pui-pi-8782-backport\.js[\s\S]*apply \$ScriptDir \$piWebPkgRoot/);
  assert.match(psUpdate, /Assert-NoInjectedFailure "pi-8782-backport"/);
  assert.ok(psUpdate.indexOf('Assert-NoInjectedFailure "pi-8782-backport"') > psApply, "update.ps1: backport failure boundary follows application");
});

test("Pi Web artifact verifier extracts archives from its temporary working directory", () => {
  const verifier = read("tests/verify-pi-web-integration.js");
  assert.match(verifier, /spawnSync\("tar", \["-xf", archive, "-C", "\."\], \{ cwd: temp/);
});

test("session communication patch and extension span every lifecycle", () => {
  for (const file of ["install.sh", "update.sh", "install.ps1", "update.ps1"]) {
    const content = read(file);
    assert.match(content, /pui-session-communication-patch\.js/);
    assert.match(content, /pui-session-communication-extension\.js/);
  }
  for (const file of ["doctor.sh", "doctor.ps1"]) {
    assert.match(read(file), /pui-session-communication-patch\.js[\s\S]*verify/);
    assert.match(read(file), /pui-session-communication-extension\.js[\s\S]*verify/);
  }
  for (const file of ["uninstall.sh", "uninstall.ps1"]) {
    assert.match(read(file), /pui-session-communication-patch\.js[\s\S]*remove/);
    assert.match(read(file), /pui-session-communication-extension\.js[\s\S]*remove/);
  }
});

test("model catalog extension spans every lifecycle", () => {
  for (const file of ["install.sh", "update.sh", "install.ps1", "update.ps1"]) {
    assert.match(read(file), /pui-model-catalog-extension\.js[\s\S]*install/);
  }
  for (const file of ["doctor.sh", "doctor.ps1"]) assert.match(read(file), /pui-model-catalog-extension\.js[\s\S]*verify/);
  for (const file of ["uninstall.sh", "uninstall.ps1"]) assert.match(read(file), /pui-model-catalog-extension\.js[\s\S]*remove/);
});

test("model policy extension and optional configuration span every lifecycle", () => {
  for (const file of ["install.sh", "update.sh", "install.ps1", "update.ps1"]) {
    const content = read(file);
    assert.match(content, /pui-model-policy-extension\.js[\s\S]*install/);
    assert.match(content, /validate-model-policy/);
    assert.doesNotMatch(content, /ensure-model-policy/);
  }
  for (const file of ["doctor.sh", "doctor.ps1"]) {
    const content = read(file);
    assert.match(content, /not configured \(unrestricted\)/);
  }
  for (const file of ["doctor.sh", "doctor.ps1"]) {
    assert.match(read(file), /pui-model-policy-extension\.js[\s\S]*verify/);
    assert.match(read(file), /validate-model-policy/);
  }
  for (const file of ["uninstall.sh", "uninstall.ps1"]) assert.match(read(file), /pui-model-policy-extension\.js[\s\S]*remove/);
});

test("session communication lifecycle snapshots are ordered and cleaned safely", () => {
  const installShell = read("install.sh");
  const shellSnapshot = installShell.indexOf("session-broker-install");
  const shellApply = installShell.indexOf("pui-session-communication-patch.js\" apply");
  assert.ok(shellSnapshot !== -1 && shellSnapshot < shellApply);
  assert.match(installShell, /restore_session_communication_patch_on_exit/);
  const installPowerShell = read("install.ps1");
  assert.ok(installPowerShell.indexOf("pui-session-broker-install-") < installPowerShell.indexOf("$sessionCommunicationPatch apply"));
  assert.match(installPowerShell, /SessionCommunicationPatchSnapshot[\s\S]*restore-snapshot/);
  for (const [file, guard] of [["update.sh", "SESSION_COMMUNICATION_PATCH_GUARD_EXIT"], ["update.ps1", "$sessionCommunicationPatchGuardExit"]]) {
    const content = read(file);
    assert.match(content, file === "update.sh" ? /SESSION_COMMUNICATION_PATCH[\s\S]*snapshot/ : /sessionCommunicationPatchSnapshotScript[\s\S]*snapshot/);
    assert.match(content, new RegExp(guard.replace(/[.$]/g, "\\$&")));
    assert.match(content, /spawn-guard/);
  }
});

test("Pi #8782 backport doctor and uninstall operations are symmetric", () => {
  assert.match(read("doctor.sh"), /pui-pi-8782-backport\.js.*verify/);
  assert.match(read("doctor.ps1"), /pui-pi-8782-backport\.js[\s\S]*verify[\s\S]*\$ScriptDir[\s\S]*\$piWebRoot/);
  assert.match(read("uninstall.sh"), /pui-pi-8782-backport\.js" remove "\$PIWEB_ROOT"/);
  assert.match(read("uninstall.ps1"), /pui-pi-8782-backport\.js[\s\S]*remove \$piWebRoot/);
});

test("introducing staged updates locally roll back all managed prompt artifacts", () => {
  const powershell = read("update.ps1");
  const psSnapshot = powershell.indexOf("snapshot $backgroundSnapshot");
  const psPackages = powershell.indexOf("package-reconciliation");
  const psGuard = powershell.indexOf("spawn-guard");
  const psCommit = powershell.indexOf("$backgroundPatchCommitted = $true");
  const psTarget = powershell.indexOf("target-validation");
  const psSubagentSnapshot = powershell.indexOf("snapshot $subagentsSnapshot");
  const psSkillSnapshot = powershell.indexOf("snapshot $skillLoaderSnapshot");
  const psTitleSnapshot = powershell.indexOf("snapshot $sessionTitleSnapshot");
  const psModelCatalogSnapshot = powershell.indexOf("snapshot $modelCatalogSnapshot");
  const psModelPolicySnapshot = powershell.indexOf("snapshot $modelPolicySnapshot");
  assert.ok(psSnapshot !== -1 && psSnapshot < psPackages, "update.ps1: background snapshot must precede package mutation");
  assert.ok(psSubagentSnapshot !== -1 && psSubagentSnapshot < psPackages, "update.ps1: subagent snapshot must precede package mutation");
  assert.ok(psSkillSnapshot !== -1 && psSkillSnapshot < psPackages, "update.ps1: skill-loader snapshot must precede package mutation");
  assert.ok(psTitleSnapshot !== -1 && psTitleSnapshot < psPackages, "update.ps1: session-title snapshot must precede package mutation");
  assert.ok(psModelCatalogSnapshot !== -1 && psModelCatalogSnapshot < psPackages, "update.ps1: model-catalog snapshot must precede package mutation");
  assert.ok(psModelPolicySnapshot !== -1 && psModelPolicySnapshot < psPackages, "update.ps1: model-policy snapshot must precede package mutation");
  assert.ok(psGuard > psTarget && psCommit > psGuard, "update.ps1: outer-transaction guard must own the snapshot after target validation");
  assert.match(powershell, /backgroundGuardExit -eq 76/, "update.ps1: checkpoint routes reuse one transaction guard");
  assert.match(powershell, /guard-ready/, "update.ps1: guard startup must be acknowledged before return");
  assert.match(powershell, /finally \{[\s\S]*restore-snapshot[\s\S]*Wait-IfInteractive\s*\}/, "update.ps1: failure finally restores prompt artifacts");

  const shell = read("update.sh");
  const shSnapshot = shell.indexOf('snapshot "$BACKGROUND_SNAPSHOT"');
  const shPackages = shell.indexOf("package-reconciliation");
  const shGuard = shell.indexOf("spawn-guard");
  const shCommit = shell.indexOf("BACKGROUND_PATCH_COMMITTED=1");
  const shTarget = shell.indexOf("target-validation");
  const shSubagentSnapshot = shell.indexOf('snapshot "$SUBAGENTS_SNAPSHOT"');
  const shSkillSnapshot = shell.indexOf('snapshot "$SKILL_LOADER_SNAPSHOT"');
  const shTitleSnapshot = shell.indexOf('snapshot "$SESSION_TITLE_SNAPSHOT"');
  const shModelCatalogSnapshot = shell.indexOf('snapshot "$MODEL_CATALOG_SNAPSHOT"');
  const shModelPolicySnapshot = shell.indexOf('snapshot "$MODEL_POLICY_SNAPSHOT"');
  assert.ok(shSnapshot !== -1 && shSnapshot < shPackages, "update.sh: background snapshot must precede package mutation");
  assert.ok(shSubagentSnapshot !== -1 && shSubagentSnapshot < shPackages, "update.sh: subagent snapshot must precede package mutation");
  assert.ok(shSkillSnapshot !== -1 && shSkillSnapshot < shPackages, "update.sh: skill-loader snapshot must precede package mutation");
  assert.ok(shTitleSnapshot !== -1 && shTitleSnapshot < shPackages, "update.sh: session-title snapshot must precede package mutation");
  assert.ok(shModelCatalogSnapshot !== -1 && shModelCatalogSnapshot < shPackages, "update.sh: model-catalog snapshot must precede package mutation");
  assert.ok(shModelPolicySnapshot !== -1 && shModelPolicySnapshot < shPackages, "update.sh: model-policy snapshot must precede package mutation");
  assert.ok(shGuard > shTarget && shCommit > shGuard, "update.sh: outer-transaction guard must own the snapshot after target validation");
  assert.match(shell, /BACKGROUND_GUARD_EXIT" -eq 76/, "update.sh: checkpoint routes reuse one transaction guard");
  assert.match(shell, /guard-ready/, "update.sh: guard startup must be acknowledged before return");
  assert.match(shell, /trap finish_update_on_exit EXIT/, "update.sh: failure trap restores prompt artifacts and Pi Web");
  assert.ok(powershell.indexOf("$subagentsPatchCommitted = $true") > psTarget, "update.ps1: subagents guard must own its snapshot after target validation");
  assert.ok(shell.indexOf("SUBAGENTS_PATCH_COMMITTED=1") > shTarget, "update.sh: subagents guard must own its snapshot after target validation");
  assert.ok(powershell.indexOf("$skillLoaderSnapshotCommitted = $true") > psTarget, "update.ps1: skill-loader guard must own its snapshot after target validation");
  assert.ok(shell.indexOf("SKILL_LOADER_SNAPSHOT_COMMITTED=1") > shTarget, "update.sh: skill-loader guard must own its snapshot after target validation");
  assert.ok(powershell.indexOf("$modelCatalogSnapshotCommitted = $true") > psTarget, "update.ps1: model-catalog guard must own its snapshot after target validation");
  assert.ok(shell.indexOf("MODEL_CATALOG_SNAPSHOT_COMMITTED=1") > shTarget, "update.sh: model-catalog guard must own its snapshot after target validation");
  assert.ok(powershell.indexOf("$modelPolicySnapshotCommitted = $true") > psTarget, "update.ps1: model-policy guard must own its snapshot after target validation");
  assert.ok(shell.indexOf("MODEL_POLICY_SNAPSHOT_COMMITTED=1") > shTarget, "update.sh: model-policy guard must own its snapshot after target validation");
  const subagentsPatch = fs.readFileSync(path.join(repoRoot, "lib", "pui-subagents-patch.js"), "utf8");
  assert.match(subagentsPatch, /command === "guard-snapshot"/, "subagents guard exposes the guard-snapshot command");
  assert.match(subagentsPatch, /writeFileSync\(path\.join\(stateDir, "guard-ready"\)/, "subagents guard writes its ready marker");
});

test("install and update refuse unverified or busy subagents, allowing the old Web response only on the legacy version", (t) => {
  const psShell = process.platform === "win32" ? "powershell.exe" : "pwsh";
  const hasPs = process.platform === "win32" || spawnSync(psShell, ["-Version"]).error?.code !== "ENOENT";
  for (const name of ["install", "update"]) {
    const powershell = read(name + ".ps1");
    assert.match(powershell, /subagentsActiveSessionIds/);
    assert.match(powershell, /0\.8\.11/);
    const code = read(name + ".sh").match(/node -e '([^'\n]*subagentsActiveSessionIds[^'\n]*)'/)[1];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pui-activity-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "package.json");
    const status = (version, values) => {
      fs.writeFileSync(file, JSON.stringify({ version }));
      return spawnSync(process.execPath, ["-e", code, JSON.stringify({ runningSessionIds: [], ...values }), file]).status;
    };
    assert.equal(status("0.8.11", {}), 0);
    assert.equal(status("0.22.2", {}), 2);
    assert.equal(status("0.22.2", { subagentsActiveSessionIds: null }), 2);
    assert.equal(status("0.22.2", { subagentsActiveSessionIds: [] }), 0);
    assert.equal(status("0.22.2", { subagentsActiveSessionIds: ["pending"] }), 75);

    if (hasPs) {
      const startMarker = 'Invoke-RestMethod "';
      const startIdx = powershell.indexOf(startMarker);
      const catchLineEnd = powershell.indexOf("\n", powershell.indexOf("could not verify Pi Web idle state", startIdx));
      const blockEnd = name === "install"
        ? powershell.indexOf("\n}", catchLineEnd)
        : powershell.indexOf("Start-Sleep -Seconds 2", catchLineEnd);
      assert.ok(startIdx > 0 && catchLineEnd > startIdx && blockEnd > catchLineEnd, `${name}.ps1: activity block extractable`);
      const activityCheck = powershell.slice(catchLineEnd + 1, blockEnd);
      const pkgDir = path.join(dir, "global", "@agegr", "pi-web");
      const pkgFile = path.join(pkgDir, "package.json");
      const runPs = (runningExpr, pkgContent) => {
        fs.rmSync(path.join(dir, "global"), { recursive: true, force: true });
        if (pkgContent !== undefined) {
          fs.mkdirSync(pkgDir, { recursive: true });
          fs.writeFileSync(pkgFile, pkgContent);
        }
        const probe = [
          '$ErrorActionPreference = "Stop"',
          '$stopPhase = $false',
          '$deferredIdle = $false',
          '$env:PUI_CAN_DEFER_IDLE = "1"',
          `function npm { return '${path.join(dir, "global").replaceAll("'", "''")}' }`,
          `$runningState = ${runningExpr}`,
          name === "update" ? "while ($true) {" : "",
          activityCheck,
          name === "update" ? "}" : "",
          'Write-Output "IDLE_OK"',
        ].join("\n");
        return spawnSync(psShell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(probe, "utf16le").toString("base64")], {
          cwd: dir, encoding: "utf8", windowsHide: true, timeout: 15000,
        });
      };

      const nullRes = runPs("$null", undefined);
      assert.equal(nullRes.status, 1, `${name}.ps1 null response: ${nullRes.stdout}${nullRes.stderr}`);
      assert.match(nullRes.stdout + nullRes.stderr, /invalid activity response/, `${name}.ps1 null response message`);

      const missingPkgRes = runPs("[pscustomobject]@{ runningSessionIds = @() }", undefined);
      assert.equal(missingPkgRes.status, 1, `${name}.ps1 missing package.json: ${missingPkgRes.stdout}${missingPkgRes.stderr}`);
      assert.match(missingPkgRes.stdout + missingPkgRes.stderr, /invalid activity response/, `${name}.ps1 missing package.json message`);
      assert.doesNotMatch(missingPkgRes.stdout + missingPkgRes.stderr, /ItemNotFoundException|Cannot find path/, `${name}.ps1 missing package.json must not throw`);

      const corruptPkgRes = runPs("[pscustomobject]@{ runningSessionIds = @() }", "{");
      assert.equal(corruptPkgRes.status, 1, `${name}.ps1 corrupt package.json: ${corruptPkgRes.stdout}${corruptPkgRes.stderr}`);
      assert.match(corruptPkgRes.stdout + corruptPkgRes.stderr, /invalid activity response/, `${name}.ps1 corrupt package.json message`);

      const legacyRes = runPs("[pscustomobject]@{ runningSessionIds = @() }", JSON.stringify({ version: "0.8.11" }));
      assert.equal(legacyRes.status, 0, `${name}.ps1 0.8.11 fallback: ${legacyRes.stdout}${legacyRes.stderr}`);
      assert.match(legacyRes.stdout, /IDLE_OK/);

      const modernMissingRes = runPs("[pscustomobject]@{ runningSessionIds = @() }", JSON.stringify({ version: "0.22.2" }));
      assert.equal(modernMissingRes.status, 1, `${name}.ps1 0.22.2 missing field: ${modernMissingRes.stdout}${modernMissingRes.stderr}`);
      assert.match(modernMissingRes.stdout + modernMissingRes.stderr, /invalid activity response/);

      const modernNullRes = runPs("[pscustomobject]@{ runningSessionIds = @(); subagentsActiveSessionIds = $null }", JSON.stringify({ version: "0.22.2" }));
      assert.equal(modernNullRes.status, 1, `${name}.ps1 0.22.2 null field: ${modernNullRes.stdout}${modernNullRes.stderr}`);

      const modernIdleRes = runPs("[pscustomobject]@{ runningSessionIds = @(); subagentsActiveSessionIds = @() }", JSON.stringify({ version: "0.22.2" }));
      assert.equal(modernIdleRes.status, 0, `${name}.ps1 0.22.2 idle: ${modernIdleRes.stdout}${modernIdleRes.stderr}`);
      assert.match(modernIdleRes.stdout, /IDLE_OK/);

      const modernBusyRes = runPs('[pscustomobject]@{ runningSessionIds = @(); subagentsActiveSessionIds = @("pending") }', JSON.stringify({ version: "0.22.2" }));
      assert.equal(modernBusyRes.status, 75, `${name}.ps1 0.22.2 busy: ${modernBusyRes.stdout}${modernBusyRes.stderr}`);
    }
  }
});

test("staged apply rechecks Pi Web idle immediately before stopping the server", () => {
  const powershell = read("update.ps1");
  assert.ok(powershell.indexOf("/api/agent/running") < powershell.indexOf("Stop-PuiBackend"));

  const shell = read("update.sh");
  const idle = shell.indexOf("/api/agent/running");
  const mutation = shell.indexOf("npm install -g");
  assert.ok(idle !== -1 && mutation !== -1 && idle < mutation, "update.sh: idle check must precede package mutation");
  const stopPhase = shell.slice(idle, mutation);
  for (const stop of ['stop-mac --idle', 'systemctl --user stop "$SERVICE_NAME"', "stop_piweb_processes"]) {
    assert.ok(stopPhase.includes(stop), `update.sh: ${stop} must run after the idle check and before package mutation`);
  }
});

test("staged apply verifies Pi Web is actually stopped before mutating the global package", () => {
  const powershell = read("update.ps1");
  const psStop = powershell.indexOf("Stop-PuiBackend");
  const psAbort = powershell.indexOf("could not stop Pi Web");
  const psInstall = powershell.indexOf("updating @agegr/pi-web...");
  assert.ok(psStop !== -1 && psAbort > psStop, "update.ps1: stop verification must follow the stop attempt");
  assert.ok(psAbort !== -1 && psAbort < psInstall, "update.ps1: must abort before the pi-web npm install when Pi Web is still running");
  assert.match(read("lib/pui-windows-runtime.ps1"), /Get-NetTCPConnection/, "update.ps1: port-listener fallback covers WMI enumeration misses");

  const shell = read("update.sh");
  const shStop = shell.indexOf("stop_piweb_processes", shell.indexOf('stop-mac --idle', shell.indexOf("STOP_PHASE=1")));
  const shAbort = shell.indexOf("could not stop Pi Web");
  const shInstall = shell.indexOf('echo "  updating @agegr/pi-web..."');
  assert.ok(shStop !== -1 && shAbort > shStop, "update.sh: stop verification must follow the process stop");
  assert.ok(shAbort !== -1 && shAbort < shInstall, "update.sh: must abort before the pi-web npm install when Pi Web is still running");
  assert.match(shell, /piweb_running[\s\S]*could not stop Pi Web/, "update.sh: stop verification reads the process snapshot");
});

test("an interrupted update starts the stopped service manager and waits for health", () => {
  const shell = read("update.sh");
  const helpers = shell.slice(shell.indexOf("PIWEB_PS_PATTERN="), shell.indexOf("stop_piweb_processes() {"));
  const recovery = shell.slice(shell.indexOf("# Any abort between stopping Pi Web"), shell.indexOf("finish_update_on_exit() {"));
  assert.ok(helpers && recovery, "update.sh: recovery helpers must be extractable");

  // Each leg gets its own port and stub service manager: a healthy endpoint makes
  // the recovery short-circuit, and a second leg must start from "Pi Web is down".
  const leg = (OS_NAME, expectations) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pui-recover-"));
    const binDir = path.join(dir, "bin");
    const fixture = (file) => path.join(dir, file).replaceAll(path.sep, "/");
    const calls = fixture("calls.txt");
    const spawned = fixture("pids.txt");
    const server = fixture("server.js");
    const probe = fixture("probe.sh");
    const plist = fixture("com.pui.piweb.plist");
    fs.mkdirSync(binDir, { recursive: true });
    const port = spawnSync(process.execPath, ["-e", "const s=require('net').createServer();s.listen(0,()=>{console.log(s.address().port);s.close()})"], { encoding: "utf8" }).stdout.trim();
    fs.writeFileSync(server, "require('fs').appendFileSync(process.argv[3],process.pid+'\\n');require('http').createServer((q,s)=>{s.writeHead(200);s.end('ok')}).listen(Number(process.argv[2]),'127.0.0.1')\n");
    const stub = [
      "#!/usr/bin/env bash",
      `printf '%s\\n' "$*" >>"${calls}"`,
      '[ "$1" = print ] && exit 1',
      `node "${server}" "${port}" "${spawned}" >/dev/null 2>&1 &`,
      `for _ in $(seq 1 50); do curl -sf --max-time 1 "http://127.0.0.1:${port}" >/dev/null 2>&1 && break; sleep 0.1; done`,
      "exit 0",
      "",
    ].join("\n");
    for (const name of ["launchctl", "systemctl"]) {
      fs.writeFileSync(path.join(binDir, name), stub);
      fs.chmodSync(path.join(binDir, name), 0o755);
    }
    fs.writeFileSync(probe, [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      `PIWEB_URL="http://127.0.0.1:${port}"`,
      "SERVICE_NAME=pui-piweb",
      "PLIST_LABEL=com.pui.piweb",
      `PLIST="${plist}"`,
      "SCRIPT_DIR=.",
      'node() { [ "$1" = ./lib/pui-updater.js ] && [ "$2" = recover-mac ] && launchctl "$2"; }',
      helpers,
      recovery,
      "AUTOSTART_CONFIGURED=1",
      "PIWEB_STOPPED=1",
      "PIWEB_HEALTHY=0",
      "PIWEB_RECOVERY_ATTEMPTED=0",
      'if recover_piweb_service; then echo "recovered=$PIWEB_HEALTHY"; else echo "recovery-failed"; fi',
      "",
    ].join("\n"));
    try {
      const bash = process.platform === "win32" ? path.join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "bash";
      const result = spawnSync(bash, [probe], { encoding: "utf8", env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, OS_NAME } });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /recovered=1/, `${OS_NAME}: recovery must reach health`);
      const recorded = fs.readFileSync(calls, "utf8");
      for (const expected of expectations(plist)) {
        assert.match(recorded, expected, `${OS_NAME}: ${expected} must be invoked`);
      }
    } finally {
      if (fs.existsSync(spawned)) {
        for (const pid of fs.readFileSync(spawned, "utf8").split(/\s+/).filter(Boolean)) {
          try { process.kill(Number(pid), "SIGKILL"); } catch {}
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  leg("macOS", () => [/recover-mac/]);
  leg("Linux", () => [/--user start pui-piweb/]);
});

test("Unix Pi Web detection matches the installed package and the npm bin shim", { skip: process.platform === "win32" }, () => {
  const shell = read("update.sh");
  const start = shell.indexOf("PIWEB_PS_PATTERN=");
  const end = shell.indexOf("stop_piweb_processes() {");
  assert.ok(start !== -1 && end > start, "update.sh: Pi Web detection helpers must be present");
  const helper = shell.slice(start, end);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pui-detect-"));
  const shim = path.join(dir, "bin", "pi-web");
  const probeFile = path.join(dir, "probe.sh");
  fs.mkdirSync(path.dirname(shim), { recursive: true });
  fs.writeFileSync(shim, "setTimeout(() => {}, 60000);\n");
  fs.writeFileSync(probeFile, `${helper}\npiweb_running && echo RUNNING || echo IDLE\nprintf 'pids:%s\\n' "$(piweb_pids | tr '\\n' ' ')"\nprintf 'self:%s\\n' "$$"\n`);
  const probe = () => spawnSync("bash", [probeFile], { encoding: "utf8" });
  const detectedPids = (output) => (output.match(/^pids:(.*)$/m) || ["", ""])[1].trim().split(/\s+/).filter(Boolean);
  let shimProcess = null;
  let unrelated = null;
  try {
    const selfPid = (probe().stdout.match(/^self:(\d+)$/m) || [])[1];
    assert.ok(selfPid, "the probe reports its own pid");
    assert.ok(!detectedPids(probe().stdout).includes(selfPid), "detection must not match the probe itself");

    shimProcess = spawn(process.execPath, [shim, "--no-open"], { stdio: "ignore" });
    const deadline = Date.now() + 10000;
    let seen = detectedPids(probe().stdout);
    while (Date.now() < deadline && !seen.includes(String(shimProcess.pid))) {
      spawnSync("sleep", ["0.2"]);
      seen = detectedPids(probe().stdout);
    }
    assert.ok(seen.includes(String(shimProcess.pid)), `the npm bin shim invocation must be detected: ${seen.join(",")}`);

    unrelated = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    seen = detectedPids(probe().stdout);
    assert.ok(!seen.includes(String(unrelated.pid)), "an unrelated node process must not be detected as Pi Web");
    assert.ok(seen.includes(String(shimProcess.pid)), "the shim stays detected while other nodes run");
  } finally {
    if (shimProcess) shimProcess.kill("SIGKILL");
    if (unrelated) unrelated.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("updater process helpers never spawn visible console windows on Windows", () => {
  const updater = fs.readFileSync(path.join(repoRoot, "lib", "pui-updater.js"), "utf8");
  // Keep each invocation separate, joining an options object that opens at EOL.
  const spawnLines = updater.split(/spawnSync\(/).slice(1).map(call =>
    call.replace(/, \{\r?\n[ \t]*/, ", { ").split(/\r?\n/, 1)[0]);
  assert.ok(spawnLines.length > 0, "expected spawnSync call sites in pui-updater.js");
  for (const line of spawnLines) assert.match(line, /windowsHide:\s*true/, line.trim());
});

test("staged apply requires stable Windows Pi Web health after restart", () => {
  const powershell = read("update.ps1");
  const runtime = read("lib/pui-windows-runtime.ps1");
  assert.match(runtime, /function Wait-PiWebStopped/, "update.ps1: restart must verify the old process is gone");
  assert.match(runtime, /function Wait-PiWebHealthy/, "update.ps1: restart must use a shared health gate");
  assert.match(runtime, /StatusCode -eq 200/, "update.ps1: health gate must require HTTP 200");
  assert.match(runtime, /-ErrorAction Stop/, "update.ps1: health failures must be catchable");

  const restart = powershell.indexOf("restarting pi-web");
  const restartStop = powershell.indexOf("Stop-PuiBackend $previousApp", restart);
  const restartLaunch = powershell.indexOf("Start-PiWebHidden", restartStop);
  const stopGate = powershell.indexOf("Wait-PiWebStopped", restartStop);
  const healthGate = powershell.indexOf("Wait-PiWebHealthy", restartLaunch);
  assert.ok(restartStop !== -1 && stopGate > restartStop && stopGate < restartLaunch, "update.ps1: restart must wait for Pi Web to stop before launch");
  assert.ok(restartLaunch !== -1 && healthGate > restartLaunch, "update.ps1: stable health gate must follow the restart");
  assert.match(powershell, /Start-PiWebHidden -App \$app/, "update.ps1: the restart uses the shared hidden launcher");
  assert.match(runtime, /function Start-PiWebHidden \{[\s\S]*Start-Process -FilePath \$env:ComSpec/, "update.ps1: the shared launcher starts the absolute hidden command");
  assert.match(powershell, /pi-web hidden launch requested/);
  assert.match(powershell, /pi-web restarted hidden and is running and healthy/);

  const doctor = read("doctor.ps1");
  assert.match(doctor, /Wait-PiWebHealthy -Attempts 1 -Consecutive 1/, "doctor.ps1: check both Web endpoints in one probe");
  assert.match(runtime, /Invoke-WebRequest \$Stack.piWeb.url -UseBasicParsing -TimeoutSec 5 -ErrorAction Stop/, "doctor.ps1: health failures must be terminating and catchable");
  assert.match(runtime, /StatusCode -eq 200[\s\S]+\/api\/agent\/running/, "doctor.ps1: require HTTP 200 and an activity response");
  assert.match(doctor, /Pi Web health" "FAIL"/, "doctor.ps1: a configured but down Pi Web must fail diagnostics");
});

test("staged apply restarts Pi Web through the absolute hidden command and gates on health", () => {
  const powershell = read("update.ps1");
  const runtime = read("lib/pui-windows-runtime.ps1");
  assert.match(runtime, /Start-Process -FilePath \$env:ComSpec/, "update.ps1: restart must use a detached hidden command");
  assert.match(runtime, /\$env:PI_WEB_SKIP_VERSION_CHECK = "1"/, "update.ps1: restart must suppress Pi Web's competing updater");
  assert.match(powershell, /Get-PiWebPid/, "update.ps1: restart stop must reuse the hardened pi-web detection");
  const restart = powershell.indexOf("restarting pi-web");
  const healthGate = powershell.indexOf("HTTP 200 within 60s");
  const smokeSuite = powershell.indexOf("running smoke suite");
  assert.ok(restart !== -1 && restart < healthGate, "update.ps1: health gate must follow the restart");
  assert.ok(healthGate !== -1 && healthGate < smokeSuite, "update.ps1: health gate must precede the smoke suite");

  const shell = read("update.sh");
  assert.match(shell, /HTTP 200 within 60s/, "update.sh: restart must stay health-gated");
});

test("installers refuse to replace shared runtimes without both idle gates", () => {
  for (const file of ["install.ps1", "install.sh"]) {
    const content = read(file);
    const piWebIdle = content.indexOf("/api/agent/running");
    const stop = file.endsWith(".ps1") ? content.indexOf("Stop-PuiBackend") : content.indexOf("if ! stop_existing_piweb_autostart");
    const standalone = content.lastIndexOf("standalone-busy");
    const mutation = file.endsWith(".ps1")
      ? content.indexOf('Invoke-Npm -NpmArgs @("install"', stop)
      : content.indexOf("npm install -g", stop);
    assert.ok(piWebIdle !== -1 && piWebIdle < stop, `${file}: Pi Web idle gate`);
    assert.ok(standalone !== -1 && stop < standalone && standalone < mutation, `${file}: standalone Pi idle gate`);
  }
});

test("staged apply rechecks standalone Pi after stopping Pi Web and before package mutation", () => {
  for (const file of ["update.ps1", "update.sh"]) {
    const content = read(file);
    const stop = content.indexOf(file.endsWith(".ps1") ? "Stop-PuiBackend" : 'stop-mac --idle', file.endsWith(".sh") ? content.indexOf("STOP_PHASE=1") : 0);
    const standalone = content.lastIndexOf("standalone-busy");
    const mutation = content.indexOf("npm install -g", stop);
    assert.ok(stop < standalone && standalone < mutation, file);
  }
});

test("standalone Pi idle gate drops the detached worker's installed-identity requirement", () => {
  for (const file of ["install.ps1", "update.ps1"]) {
    const content = codeOnly(read(file));
    const scope = file === "update.ps1" ? content.slice(content.indexOf("$stagedRun = $true")) : content;
    const neutralized = scope.indexOf("Remove-Item Env:PUI_REQUIRE_INSTALLED_IDENTITY");
    const firstUpdater = scope.indexOf("pui-updater.js");
    const standalone = scope.indexOf("standalone-busy");
    assert.ok(neutralized !== -1, `${file}: the identity requirement must be cleared before any pui-updater.js call`);
    assert.ok(firstUpdater !== -1 && neutralized < firstUpdater, `${file}: clearing must precede the first pui-updater.js call (including snapshot-packages/restore-packages)`);
    assert.ok(neutralized < standalone, `${file}: clearing must precede the standalone gate`);
  }
  for (const file of ["install.sh", "update.sh"]) {
    const content = codeOnly(read(file));
    if (file === "update.sh") {
      const scope = content.slice(content.indexOf('if [ "${1:-}" = "--apply-staged" ]; then shift; fi'));
      const neutralized = scope.indexOf("unset PUI_REQUIRE_INSTALLED_IDENTITY");
      const firstUpdater = scope.indexOf("pui-updater.js");
      assert.ok(neutralized !== -1, `${file}: the identity requirement must be unset on entering staged-apply mode`);
      assert.ok(firstUpdater !== -1 && neutralized < firstUpdater, `${file}: unset must precede the first pui-updater.js call (including snapshot-packages/restore-packages)`);
    } else {
      const neutralized = content.indexOf("env -u PUI_REQUIRE_INSTALLED_IDENTITY");
      const firstUpdater = content.indexOf("pui-updater.js");
      assert.ok(neutralized !== -1, `${file}: the identity requirement must be cleared before the gate`);
      assert.ok(firstUpdater !== -1 && neutralized < firstUpdater, `${file}: clearing must precede the first pui-updater.js call`);
    }
  }
});

test("uninstall preserves native Playwright entries with user-modified exposure or tools", (t) => {
  const { serverName, command, args, exposure, toolExposure } = require("../stack.json").mcp;
  const server = { command, args, exposure, toolExposure };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pui-native-removal-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [i, playwright] of [
    server,
    { ...server, exposure: "direct" },
    { ...server, toolExposure: { ...toolExposure, browser_click: "deferred" } },
    { ...server, extra: true },
  ].entries()) {
    const file = path.join(dir, i + ".json");
    const other = { command: "example" };
    const original = JSON.stringify({ mcpServers: { playwright, other } });
    fs.writeFileSync(file, original);
    const result = spawnSync(process.execPath, ["lib/pui-config.js", "remove-server", file, serverName], { cwd: repoRoot });
    assert.equal(result.status, i ? 2 : 0);
    const current = fs.readFileSync(file, "utf8");
    if (i) assert.equal(current, original);
    else assert.deepEqual(JSON.parse(current), { mcpServers: { other } });
    const backups = fs.readdirSync(dir).filter(name => name.startsWith(i + ".json.pui-backup-"));
    assert.equal(backups.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, backups[0]), "utf8"), original);
  }
});

test("uninstall preserves drifted autostart entries and removes only canonical entries", () => {
  const shell = read("uninstall.sh");
  assert.match(shell, /cmp -s|diff -q/, "uninstall.sh: exact content comparison");
  assert.match(shell, /LaunchAgent.*differs|LaunchAgent.*preserving|preserving.*LaunchAgent/i);
  assert.match(shell, /systemd.*differs|systemd.*preserving|preserving.*systemd/i);
  assert.match(shell, /pui-piweb\.service/);

  const powershell = read("uninstall.ps1");
  assert.match(powershell, /Remove-PuiAppMode -StopBackend/);
  const app = read("lib/pui-app-mode.js");
  assert.match(app, /key === "vbs" \? ownedVbs[\s\S]*?Preserving modified/);
  assert.match(app, /pui-piweb\.bat/);
  assert.match(app, /batHashes = new Set\(\[hash\(canonicalBat\)/);
  assert.match(app, /key === "bat" \? batHashes\.has\(digest\)[\s\S]*?if \(owned\) fs\.unlinkSync[\s\S]*?else console\.error\("Preserving modified/);
});

test("doctor fails on missing or drifted native MCP configuration", () => {
  for (const file of ["doctor.sh", "doctor.ps1"]) {
    assert.match(read(file), /verify-mcp[\s\S]{0,400}Playwright MCP[\s\S]{0,100}FAIL/);
  }
});

test("doctor verifies the installed Pi Web runtime instead of its dependency declaration", () => {
  for (const file of ["doctor.sh", "doctor.ps1"]) {
    const content = read(file);
    assert.match(content, /pi-web[\s\S]*node_modules[\s\S]*pi-coding-agent[\s\S]*package\.json/, file);
  }
  assert.doesNotMatch(read("doctor.sh"), /dependencies.*pi-coding-agent/);
  assert.doesNotMatch(read("doctor.ps1"), /dependencies\.'@earendil-works\/pi-coding-agent'/);
});

test("Unix install always stops a detected Pi Web process before package mutation", () => {
  const install = read("install.sh");
  const stopPhase = install.slice(install.indexOf("stop_existing_piweb_autostart"), install.lastIndexOf("standalone-busy"));
  assert.doesNotMatch(stopPhase, /if has_cmd pi-web/);
  assert.match(stopPhase, /stop_piweb_processes/);
  assert.match(stopPhase, /piweb_running[\s\S]*install aborted/);
});

test("uninstall delegates native Playwright ownership and backup to remove-server", () => {
  for (const file of ["uninstall.sh", "uninstall.ps1"]) {
    const content = read(file);
    assert.match(content, /remove-server.*(?:mcpNative|MCP_NATIVE).*mcp\.serverName/);
    assert.doesNotMatch(content, /mcpShared|MCP_SHARED/);
    assert.match(content, /remove-server[\s\S]{0,180}(?:-eq 2)[\s\S]{0,100}preserving/);
  }
});

test("MCP backup safety checks precede snapshots, backups and mutations", () => {
  for (const phase of ["install", "update", "uninstall"]) {
    for (const ext of ["ps1", "sh"]) {
      const file = phase + "." + ext;
      const script = codeOnly(read(file));
      const guard = script.indexOf("assert-safe-mcp-backup");
      const backup = script.search(/[" ]backup[" ]|[" ]snapshot[" ]|snapshot-packages/);
      assert.ok(guard > 0 && guard < backup, file);
      const check = script.slice(guard, guard + 450);
      assert.match(check, /mcpNative|MCP_NATIVE/, file);
      assert.match(check, /piSettings|PI_SETTINGS|settingsFile|settings_file/, file);
      if (phase !== "uninstall") assert.match(check, /mcpShared|MCP_SHARED/, file);
      assert.match(check, /exit 1|throw /, file);
    }
  }
});

test("MCP lifecycle paths preflight before mutation and verify native Playwright", () => {
  for (const file of ["install.ps1", "install.sh", "update.ps1", "update.sh"]) {
    const content = codeOnly(read(file));
    const preflight = content.indexOf("preflight-mcp");
    assert.ok(preflight > 0 && preflight < content.search(/npm install -g|Invoke-Npm -NpmArgs @\("install","-g"/), file);
    assert.match(content, /apply-mcp[\s\S]{0,240}verify-mcp/, file);
    assert.match(content, /preflight-mcp[\s\S]{0,240}exit 1/, file);
    assert.match(content, /configPaths\.mcpNative/, file);
  }
});

test("Windows install and update fail when a JSON backup fails", () => {
  const install = read("install.ps1");
  assert.match(install, /Invoke-NodeConfig -CfgArgs @\("backup", \$f\)[\s\S]*?\.exit -ne 0[\s\S]*?\$g2 = \$false/);

  const update = read("update.ps1");
  assert.match(update, /node \$Lib "backup" \$f[\s\S]*?\$LASTEXITCODE[\s\S]*?-ne 0[\s\S]*?exit 1/);
});

test("installers and updaters treat branding and icon failures as fatal", () => {
  for (const file of ["install.ps1", "install.sh", "update.ps1", "update.sh"]) {
    const content = read(file);
    assert.doesNotMatch(content, /WARNING: (?:icon|text branding)|branding override skipped|icon override skipped/);
  }
});

test("CI runs the complete test suite and fails PowerShell parse errors", () => {
  const workflow = read(".github/workflows/tests.yml");
  assert.doesNotMatch(workflow, /node --test tests\/pui-config\.test\.js/);
  assert.match(workflow, /npm test/);
  assert.match(workflow, /throw .*Parse/i);
  // "$f:" is parsed by PowerShell as a drive-qualified variable and aborts
  // the workflow step before the parse check runs; use "${f}" instead.
  assert.doesNotMatch(workflow, /\$\w+:/);
});

test("Unix lifecycle scripts propagate autostart registration and restart failures", () => {
  const install = read("install.sh");
  assert.doesNotMatch(install, /launchctl load "\$PLIST"[^\n]*\|\| true/);
  assert.doesNotMatch(install, /systemctl --user (?:daemon-reload|enable "\$SERVICE_NAME")[^\n]*\|\| true/);

  const update = read("update.sh");
  assert.doesNotMatch(update, /launchctl load "\$PLIST"[^\n]*\|\| true/);
  assert.doesNotMatch(update, /systemctl --user (?:daemon-reload|restart pui-piweb)[^\n]*\|\| true/);
});

test("macOS LaunchAgents inherit the active Pi Web and Node bin directory", () => {
  for (const file of ["install.sh", "update.sh"]) {
    const content = read(file);
    assert.match(content, /PIWEB_PATH=.*dirname "\$PIWEB_BIN"/);
    assert.match(content, /"\$MAC_APP" apply "\$MAC_APP_ID" "\$PIWEB_BIN"/);
    assert.match(read("lib/pui-mac-app-mode.js"), /macLaunchAgentText\(piweb, path.dirname\(piweb\) \+ ":" \+ process.env.PATH\)/);
    assert.match(read("lib/pui-updater.js"), /<key>PATH<\/key><string>.*xml\(envPath\).*<\/string>/);
  }
});

test("Unix installer leaves Pi Web startup to exactly one service manager", () => {
  const install = read("install.sh");
  const phase = install.slice(install.indexOf("# ---- Phase 8"), install.indexOf("# ---- Phase 9"));

  assert.doesNotMatch(phase, /PI_WEB_SKIP_VERSION_CHECK=1 pi-web --no-open/);
  assert.doesNotMatch(phase, /PIWEB_(?:PID|LOG)/);
  assert.equal((phase.match(/launchctl load "\$PLIST"/g) || []).length, 1);
  assert.equal((phase.match(/systemctl --user restart "\$SERVICE_NAME"/g) || []).length, 1);
});

test("Unix autostart validates the managed service and HTTP endpoint", () => {
  for (const file of ["install.sh", "update.sh"]) {
    const content = read(file);
    assert.match(content, /launchctl print .*PLIST_LABEL/);
    assert.match(content, /state = running/);
    assert.match(content, /systemctl --user is-active --quiet/);
    assert.match(content, /curl -sf --max-time 5 "\$PIWEB_URL"/);
  }
});

test("macOS LaunchAgents restart Pi Web after unsuccessful exits", () => {
  const restartOnFailure = /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/;
  for (const file of ["install.sh", "update.sh"]) {
    const content = read(file);
    assert.match(read("lib/pui-updater.js"), restartOnFailure);
    assert.match(content, /"\$MAC_APP" apply/);
    assert.doesNotMatch(read("lib/pui-updater.js"), /<key>KeepAlive<\/key><false\/>/);
  }
});

test("Unix lifecycle managers are stopped before Pi Web package mutation", () => {
  for (const file of ["install.sh", "update.sh"]) {
    const content = read(file);
    const managerStop = content.indexOf("stop-mac --idle", file === "update.sh" ? content.indexOf("STOP_PHASE=1") : 0);
    const mutation = content.indexOf("npm install -g");
    assert.ok(managerStop !== -1 && mutation !== -1 && managerStop < mutation, `${file}: service manager must stop before package mutation`);
    assert.ok(content.indexOf('systemctl --user stop "$SERVICE_NAME"') < mutation, `${file}: systemd stop must precede package mutation`);
    assert.match(content.slice(managerStop, mutation), /stop_piweb_processes/, `${file}: leftover Pi Web processes must stop before package mutation`);
  }
});

test("Linux autostart starts immediately and inherits the Pi Web Node path", () => {
  const install = read("install.sh");
  assert.match(install, /has_cmd curl/);
  assert.match(install, /has_cmd systemctl/);

  for (const file of ["install.sh", "update.sh"]) {
    const content = read(file);
    assert.match(content, /Environment="PATH=\$PIWEB_PATH"/);
    assert.match(content, /ExecStart="\$PIWEB_BIN" --no-open/);
  }
});

test("Unix doctor distinguishes autostart registration from runtime state", () => {
  const doctor = read("doctor.sh");
  assert.match(doctor, /autostart registration/);
  assert.match(doctor, /autostart runtime/);
  assert.match(doctor, /launchctl print/);
  assert.match(doctor, /state = running/);
  assert.match(doctor, /systemctl --user is-active --quiet/);
  assert.doesNotMatch(doctor, /launchctl list/);
});

test("doctor scripts do not advertise an unimplemented repair mode", () => {
  for (const file of ["doctor.ps1", "doctor.sh"]) {
    assert.doesNotMatch(read(file), /(?:--fix|-Fix)|not implemented/i);
  }
});

test("full uninstall stops Pi Web before removing its global package", () => {
  const powershell = read("uninstall.ps1");
  const stopIndex = powershell.indexOf("Remove-PuiAppMode -StopBackend");
  const uninstallIndex = powershell.indexOf('npm uninstall -g "@agegr/pi-web"');
  assert.notEqual(stopIndex, -1);
  assert.ok(stopIndex < uninstallIndex);

  const shell = read("uninstall.sh");
  assert.doesNotMatch(shell, /npm uninstall -g "@agegr\/pi-web"[^\n]*\|\| true/);
  assert.doesNotMatch(shell, /npm uninstall -g "@earendil-works\/pi-coding-agent"[^\n]*\|\| true/);
});

test("uninstall completion text does not claim Pi remains after full removal", () => {
  for (const file of ["uninstall.ps1", "uninstall.sh"]) {
    assert.doesNotMatch(read(file), /uninstall complete[^\n]*Pi installation remains/i);
  }
});

test("Windows VBS autostart launcher is written without a UTF-8 BOM", () => {
  // Windows Script Host cannot parse UTF-8 with BOM: the EF BB BF prefix
  // surfaces as "Invalid character" (800A0408) at line 1, char 1 on login.
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-vbs-"));
  try {
    const helper = path.join(repoRoot, "lib/pui-app-mode.js");
    const command = (action, ...args) => {
      const result = spawnSync(process.execPath, [helper, action, temp, temp, temp, temp, ...args], {
        env: { ...process.env, TEMP:temp, TMP:temp, TMPDIR:temp }, encoding:"utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const { id } = command("plan", "Web", "1", "install", "true", "false");
    command("apply", id);
    command("commit", id);
    const vbs = fs.readFileSync(path.join(temp, "pui-piweb.vbs"));
    assert.equal(vbs.subarray(0, 3).toString(), "Set");
    assert.match(vbs.toString(), /PI_WEB_SKIP_VERSION_CHECK=1&&""[^\n]+pi-web.cmd"" --no-open", 0, False$/);
    for (const name of ["install", "update"]) assert.match(read(name + ".ps1"), /Set-PuiAppMode/);
  } finally { fs.rmSync(temp, { recursive:true, force:true }); }
});

test("an interrupted Unix update restores Pi Web before it exits", () => {
  const shell = read("update.sh");
  assert.match(shell, /finish_update_on_exit\(\) \{[\s\S]*recover_piweb_service[\s\S]*restore_background_patch_on_exit "\$exit_status"/,
    "update.sh: Pi Web recovery runs before prompt artifact restoration");
  const recovery = shell.slice(shell.indexOf("recover_piweb_service() {"), shell.indexOf("finish_update_on_exit() {"));
  assert.match(recovery, /pui-updater.js" recover-mac/, "update.sh: recovery uses the verified launcher for macOS");
  const updater = read("lib/pui-updater.js");
  assert.match(updater, /command === "recover-mac".*ensurePiWebRunning/);
  assert.match(updater, /"kickstart", label.*"load", plist/, "managed recovery supports loaded and booted-out jobs");
  assert.match(recovery, /systemctl --user start "\$SERVICE_NAME"/, "update.sh: recovery starts the systemd unit");
  assert.match(recovery, /nohup "\$PIWEB_RECOVERY_BIN" --no-open/, "update.sh: recovery relaunches Pi Web without a service manager");
  assert.match(shell, /PIWEB_STOPPED=1[\s\S]*stop_piweb_processes/, "update.sh: stopping Pi Web arms the recovery");

  const powershell = read("update.ps1");
  assert.match(powershell, /function Restore-PiWebAfterInterruptedUpdate/, "update.ps1: interrupted updates restore Pi Web");
  assert.match(powershell, /if \(-not \$piWebStopped -or \$piWebHealthy -or \$piWebRecoveryAttempted\)/, "update.ps1: recovery runs once per update");
  assert.match(powershell, /\$piWebStopped = @\(Get-PiWebPid\)\.Count -gt 0/, "update.ps1: stopping Pi Web arms the recovery");
  assert.match(powershell, /\$piWebHealthy = \$true/, "update.ps1: a healthy restart disarms the recovery");
  assert.match(powershell, /} finally \{[\s\S]*Restore-PiWebAfterInterruptedUpdate/, "update.ps1: the exit path restores Pi Web");
});

test("lifecycle scripts stop only the installed Pi Web package", () => {
  for (const file of ["install.sh", "update.sh"]) {
    const content = read(file);
    assert.doesNotMatch(content, /pkill -f "pi-web"/);
    // pgrep -f cannot see a launchd-spawned Pi Web on macOS (verified: no match
    // for the running agent), so detection must read the process snapshot.
    assert.doesNotMatch(codeOnly(content), /\bpgrep\b/, `${file}: Pi Web detection must not rely on pgrep`);
    assert.match(content, /ps -eo pid=,args=/, `${file}: Pi Web detection reads the process snapshot`);
  }
  for (const file of ["install.ps1", "update.ps1"]) assert.match(read(file), /Stop-PuiBackend \$previousApp/);
  assert.match(read("uninstall.ps1"), /Remove-PuiAppMode -StopBackend/);
  const runtime = read("lib/pui-windows-runtime.ps1");
  assert.match(runtime, /function Stop-PuiBackend[\s\S]+Mutex[\s\S]+stop-managed/);
  assert.doesNotMatch(runtime, /Invoke-PuiDesktop \$App "--stop"/);
  const updater = read("lib/pui-updater.js");
  assert.match(updater, /node_modules.*@agegr.*pi-web/);
  assert.match(updater, /GetOwnerSid[\s\S]+Get-NetTCPConnection[\s\S]+unverified process/);
});

test("Windows shutdown times out at the CIM process and waits for cleanup before releasing locks", () => {
  assert.match(read("lib/pui-updater.js"), /WINDOWS_STOP_MANAGED\], \{[^}]*timeout: 60000/);
  assert.match(read("desktop/Pui.cs"), /worker\.WaitForExit\(\)/);
  assert.match(read("lib/pui-windows-runtime.ps1"), /launcher\.WaitForExit\(\)/);
});

test("goal drift blocks activation and the retired adapter patch is absent", () => {
  for (const ext of ["sh", "ps1"]) {
    for (const phase of ["install", "update", "doctor", "uninstall"]) {
      const s = codeOnly(read(phase + "." + ext));
      assert.doesNotMatch(s, /pui-mcp-adapter-patch|mcpFooterStatus|disableProxyTool/);
      const op = phase === "doctor" ? "verify-review" : phase === "uninstall" ? "remove" : "apply-review";
      const offset = s.indexOf("pui-goal-patch.js");
      assert.ok(offset > 0, phase + " goal");
      const invocation = s.slice(offset, offset + 850);
      assert.match(invocation, new RegExp(`(?:pui-goal-patch[.]js"[)]?|[$]goalPatchScript) ${op}\\b`));
      assert.doesNotMatch(invocation, /(?:pui-goal-patch[.]js"|[$]goalPatchScript) apply(?:\s|$)/);
      if (phase === "install" || phase === "update") {
        assert.match(invocation, /verify-review/);
        assert.match(invocation, /exit 1/);
      }
      if (phase === "doctor") {
        assert.match(invocation, /"pi-goal completion review" "FAIL" "review patch missing or modified"/);
      }
    }
    const update = read("update." + ext);
    for (const point of ["config-migration", "goal-patch", "background-tasks-patch", "web-access-patch", "subagents-patch"]) {
      assert.ok(update.includes((ext === "sh" ? "pui_fail " : 'Assert-NoInjectedFailure "') + point));
    }
    assert.ok(update.indexOf("snapshot-packages") > 0 && update.indexOf("snapshot-packages") < update.indexOf("npm install -g"));
    assert.match(update, /restore-packages/);
    assert.match(read("uninstall." + ext), /remove-server/);
  }
});
test("web search uninstall preserves drift but propagates restoration failures", () => {
  const windows = process.platform === "win32";
  const bash = windows ? path.join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "bash";
  const shell = read("uninstall.sh").match(/^if node .*pui-web-access-patch\.js" remove[^\n]*\n[\s\S]*?^fi$/m)[0];
  const ps = codeOnly(read("uninstall.ps1")).match(/^\$webAccessPatch = [\s\S]*?(?=^\$subagentsPatch = )/m)[0];
  assert.match(ps, /\$webAccessRemoveExit -eq 2/);
  for (const status of [0, 2, 1]) {
    const runs = [spawnSync(bash, ["-c", `node() { return ${status}; }\n${shell}`], { encoding: "utf8" })];
    if (windows) runs.push(spawnSync("powershell.exe", ["-NoProfile", "-Command",
      `$ScriptDir = $PWD.Path; function node { $global:LASTEXITCODE = ${status} }\n${ps}`], { encoding: "utf8" }));
    for (const run of runs) {
      assert.equal(run.status, status === 1 ? 1 : 0, run.stderr);
      assert.equal(run.stdout.includes("preserving"), status === 2);
    }
  }
});

test("full uninstall only requests configured packages and propagates Pi and npm failures", () => {
  const shell = read("uninstall.sh");
  const ps = read("uninstall.ps1");
  for (const s of [shell, ps]) assert.match(s, /configPaths.piSettings/);
  assert.doesNotMatch(shell, /pi remove .*\|\| true/);
  assert.match(ps, /& pi remove .*\r?\n\s*if \(\$LASTEXITCODE -ne 0\)/);
  assert.equal(ps.match(/& npm uninstall .*\r?\n\s*if \(\$LASTEXITCODE -ne 0\)/g)?.length, 2);
});

test("legacy workers wait for subagent idle and newer workers defer before snapshot replay", () => {
  for (const file of ["update.sh", "update.ps1"]) {
    const s = read(file);
    assert.match(s, /PUI_CAN_DEFER_IDLE/);
    assert.match(s, /(?:sleep 2|Start-Sleep -Seconds 2)/);
    assert.match(s, /(?:DEFERRED_IDLE|deferredIdle)/);
  }
});

test("a busy standalone process is detected before shutdown and rechecked after shutdown", () => {
  for (const file of ["update.sh", "update.ps1", "install.sh", "install.ps1"]) {
    const s = codeOnly(read(file));
    const stop = s.indexOf(file.endsWith("ps1") ? "Stop-PuiBackend" : file === "update.sh" ? 'stop-mac --idle' : "if ! stop_existing_piweb_autostart", file === "update.sh" ? s.indexOf("STOP_PHASE=1") : 0);
    assert.ok(s.indexOf("standalone-busy") >= 0 && s.indexOf("standalone-busy") < stop && stop < s.lastIndexOf("standalone-busy"), file);
  }
});

test("staged update preflight cannot restore packages before mutation", () => {
  for (const file of ["update.sh", "update.ps1"]) {
    const s = read(file);
    assert.match(s, /PUI update aborted before mutation/);
    assert.match(s, /exit 76/);
    assert.match(s, /(?:PACKAGES_MUTATED|packagesMutated)/);
  }
});

test("staged preflight waits for legacy workers, defers for current workers and never replays live artifacts", () => {
  const source = read("update.sh");
  const segment = (start, end) => {
    const i = source.indexOf(start), j = source.indexOf(end, i);
    assert.ok(i >= 0 && j > i);
    return source.slice(i, j);
  };
  const probe = [
    "set -e",
    "rm() { :; }",
    "sleep() { :; }",
    "node() { echo unexpected-replay; exit 99; }",
    "restore_background_patch_on_exit() { echo unexpected-replay; exit 99; }",
    "recover_piweb_service() { echo unexpected-restart; exit 98; }",
    "piweb_running() { return 0; }",
    'curl() { [ "$CASE" != unavailable ]; }',
    "calls=0",
    'env() { calls=$((calls+1)); if [ "$CASE" = busy ] && [ "$calls" = 1 ]; then return 75; fi; return 0; }',
    segment("reject_preflight() {", "trap reject_preflight EXIT"),
    segment("finish_update_on_exit() {", 'package_dir="$(mktemp'),
    '[ "$CASE" != backup ] || exit 1',
    'node() { if [ "$1" != -e ]; then echo unexpected-replay; exit 99; fi; [ "$CASE" != malformed ]; }',
    segment("# Final fail-safe idle check", "STOP_PHASE=1"),
    'echo "ready after $calls probes"',
    "trap - EXIT",
  ].join("\n");
  const bash = process.platform === "win32" ? path.join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "bash";
  for (const current of ["0", "1"]) {
    for (const scenario of ["busy", "backup", "malformed", "unavailable"]) {
      const result = spawnSync(bash, ["-s"], { input: probe, encoding: "utf8", timeout: 10000,
        env: { ...process.env, CASE: scenario, PUI_CAN_DEFER_IDLE: current } });
      const output = result.stdout + result.stderr;
      assert.doesNotMatch(output, /unexpected-/);
      if (scenario === "busy") {
        assert.equal(result.status, current === "1" ? 75 : 0, output);
        assert.match(output, current === "1" ? /standalone Pi became active/ : /ready after 2 probes/);
      } else {
        assert.equal(result.status, current === "1" ? 76 : 1, output);
        if (current === "1") assert.match(output, /PUI update aborted before mutation/);
      }
    }
  }
});

test("update.sh stops the service manager on every post-stop retry and keeps AUTOSTART_CONFIGURED sticky", (t) => {
  const source = read("update.sh");
  const start = source.indexOf("# Final fail-safe idle check");
  const end = source.indexOf("PACKAGES_MUTATED=1", start);
  assert.ok(start > 0 && end > start);
  const stopBlock = source.slice(start, end);
  const bash = process.platform === "win32" ? path.join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "bash";

  for (const osName of ["macOS", "Linux"]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pui-post-stop-mgr-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const plist = path.join(dir, "com.pui.piweb.plist").replaceAll(path.sep, "/");
    fs.writeFileSync(plist, "<plist/>");
    const input = [
      "set -euo pipefail",
      `OS_NAME=${osName}`,
      'PLIST_LABEL="com.pui.piweb"',
      `PLIST="${plist}"`,
      'SERVICE_NAME="pui-piweb"',
      'PIWEB_URL="http://127.0.0.1:3999"',
      'SCRIPT_DIR="."',
      'GLOBAL_ROOT="."',
      'LIB=fixture MCP_NATIVE=fixture MCP_SHARED=fixture PI_SETTINGS=fixture package_dir=fixture',
      'jget() { echo fixture; }',
      'back_up_config() { :; }',
      'node() { if [ "$1" = -e ]; then command node "$@"; else case "$2" in resolve-*) echo fixture ;; mac-disabled) echo no ;; stop-mac) [ "$3" = --idle ] && launchctl unload "$PLIST" ;; snapshot-packages|preflight-mcp|validate) return 0 ;; *) return 1 ;; esac; fi; }',
      "AUTOSTART_CONFIGURED=0",
      "PIWEB_STOPPED=0",
      "STOP_PHASE=0",
      "DEFERRED_IDLE=0",
      "calls=0",
      "web=1",
      "loaded=1",
      "piweb_running() { [ \"$web\" = 1 ]; }",
      'stop_piweb_processes() { echo "stop_proc"; web=0; }',
      'launchctl() { if [ "$1" = print ]; then [ "$loaded" = 1 ]; return; fi; echo "launchctl:$1"; loaded=0; web=0; }',
      'systemctl() { if [ "$2" = is-enabled ]; then return 0; fi; echo "systemctl:$2"; web=0; }',
      'env() { calls=$((calls+1)); if [ "$calls" -eq 2 ]; then return 75; fi; return 0; }',
      'sleep() { echo "sleep"; web=1; loaded=1; }',
      'curl() { echo \'{"runningSessionIds":[],"subagentsActiveSessionIds":[]}\'; }',
      stopBlock,
      'echo "done:$AUTOSTART_CONFIGURED"',
    ].join("\n");
    const result = spawnSync(bash, ["-s"], { input, encoding: "utf8", timeout: 10000 });
    assert.equal(result.status, 0, `${osName}: ${result.stdout}${result.stderr}`);
    const events = result.stdout.trim().split(/\r?\n/);
    const expectedStop = osName === "macOS" ? "launchctl:unload" : "systemctl:stop";
    assert.equal(events.filter((e) => e === expectedStop).length, 2, `${osName}: service manager must be stopped on both iterations: ${events.join(", ")}`);
    assert.ok(events.indexOf("sleep") < events.lastIndexOf(expectedStop), `${osName}: second service stop must occur after the standalone-busy wait`);
    assert.equal(events.at(-1), "done:1", `${osName}: AUTOSTART_CONFIGURED must remain sticky`);
  }
});

test("lifecycle parity: snapshot cleanup, retire output, goal-patch stderr, gate tags, and doctor goal PASS", () => {
  const updateSh = read("update.sh");
  assert.ok(
    updateSh.indexOf('PACKAGE_SNAPSHOT="$package_dir"') > 0 &&
    updateSh.indexOf('PACKAGE_SNAPSHOT="$package_dir"') < updateSh.indexOf('snapshot-packages "$package_dir"'),
    "update.sh: assign PACKAGE_SNAPSHOT before snapshot-packages",
  );
  assert.doesNotMatch(updateSh, /rm -rf -- "\$PACKAGE_SNAPSHOT" "\$BACKGROUND_SNAPSHOT"/, "update.sh: guard empty snapshot vars before rm -rf");

  const updatePs = read("update.ps1");
  assert.ok(
    updatePs.indexOf("$packageSnapshot = $packageDir") > 0 &&
    updatePs.indexOf("$packageSnapshot = $packageDir") < updatePs.indexOf("snapshot-packages $packageDir"),
    "update.ps1: assign $packageSnapshot before snapshot-packages",
  );
  assert.match(updatePs, /Remove-Item -LiteralPath \$packageSnapshot -Recurse -Force -ErrorAction SilentlyContinue/, "update.ps1: ignore cleanup errors when removing packageSnapshot");
  const goalBlock = updatePs.slice(updatePs.indexOf("$goalPatchScript ="), updatePs.indexOf('Assert-NoInjectedFailure "goal-patch"'));
  assert.doesNotMatch(goalBlock, /apply-review 2>&1 \| Out-Null/, "update.ps1: preserve stderr on pui-goal-patch.js apply-review");
  assert.doesNotMatch(goalBlock, /throw "pi-goal review installation failed"/, "update.ps1: report goal patch failure with Write-Host + exit 1 instead of throw");
  assert.match(goalBlock, /Write-Host[\s\S]*pi-goal review installation[\s\S]*-ForegroundColor Red[\s\S]*exit 1/, "update.ps1: clean goal patch failure reporting");

  const installPs = read("install.ps1");
  const retireIdx = installPs.indexOf("FAILED to retire:");
  assert.ok(retireIdx > 0);
  assert.match(installPs.slice(retireIdx - 220, retireIdx + 80), /\$remove\.out/, "install.ps1: print $remove.out when pi remove fails");
  assert.match(installPs, /preflight-mcp[\s\S]{0,160}Write-Gate G2 "preservation" \$false; exit 1/, "install.ps1: emit G2 FAIL on preflight-mcp failure");
  assert.match(installPs, /goalPatchExit -ne 0[\s\S]{0,160}Write-Gate G4 "packages" \$false; exit 1/, "install.ps1: emit G4 FAIL on goal review installation failure");
  assert.match(installPs, /pi-goal verification failed[\s\S]{0,80}Write-Gate G4 "packages" \$false; exit 1/, "install.ps1: emit G4 FAIL on goal-patch verify failure");
  assert.match(installPs, /apply-mcp[\s\S]{0,160}Write-Gate G7 "mcp \(config\)" \$false; exit 1/, "install.ps1: emit G7 FAIL on apply-mcp failure");

  const installSh = read("install.sh");
  assert.match(installSh, /preflight-mcp[\s\S]{0,120}gate G2 "preservation" 0; exit 1/, "install.sh: emit G2 FAIL on preflight-mcp failure");
  assert.match(installSh, /pui-goal-patch\.js" apply-review[\s\S]{0,120}gate G4 "packages" 0; exit 1/, "install.sh: emit G4 FAIL on goal review installation failure");
  assert.match(installSh, /pui-goal-patch\.js" verify-review[\s\S]{0,120}gate G4 "packages" 0; exit 1/, "install.sh: emit G4 FAIL on goal-patch verify failure");
  assert.match(installSh, /apply-mcp[\s\S]{0,120}gate G7 "mcp \(config\)" 0; exit 1/, "install.sh: emit G7 FAIL on apply-mcp failure");

  const doctorPs = read("doctor.ps1");
  assert.match(doctorPs, /Status "pi-goal continuation limits"[^\n]*matches stack\.json/, "doctor.ps1: PASS message matches doctor.sh");
});

test("web search patch is managed on both platforms with rollback before activation", () => {
  for (const ext of ["ps1", "sh"]) {
    for (const [phase, action] of [["install", "apply"], ["doctor", "verify"], ["uninstall", "remove"]]) {
      const script = codeOnly(read(phase + "." + ext));
      assert.ok(script.includes("pui-web-access-patch.js"));
      assert.match(script, new RegExp('(pui-web-access-patch.js"|[$]webAccessPatch) ' + action));
    }
    const update = codeOnly(read("update." + ext));
    assert.ok(update.includes("pui-web-access-patch.js"));
    const snapshot = update.search(/(?:WEB_ACCESS_PATCH"|\$webAccessPatch) snapshot/);
    assert.ok(snapshot > 0 && snapshot < update.indexOf("snapshot-packages"));
    assert.match(update, /(?:WEB_ACCESS_PATCH"|\$webAccessPatch) restore-snapshot/);
    assert.match(update, /(?:WEB_ACCESS_PATCH"|\$webAccessPatch) apply/);
    assert.ok(update.search(/(?:WEB_ACCESS_PATCH"|\$webAccessPatch) spawn-guard/) > update.indexOf("target-validation"));
  }
});

test("Mac lifecycle prepares before stopping, commits after validation and opens only after unlock", () => {
  const install = read("install.sh");
  assert.match(install, /--app-mode/);
  assert.match(install, /--reinstall-app/);
  assert.match(install, /pui-update-extension\.js" verify[\s\S]*pui-web-integration\.js" verify[\s\S]*prepare reinstall/);
  assert.match(install, /prepare install[\s\S]*if ! stop_existing_piweb_autostart[\s\S]*mac-health[\s\S]*commit "\$MAC_APP_ID"[\s\S]*unlock[\s\S]*open_mac_app/);
  assert.match(read("update.sh"), /prepare update[\s\S]*stop-mac --idle[\s\S]*apply "\$MAC_APP_ID"[\s\S]*doctor.sh[\s\S]*commit "\$MAC_APP_ID"/);
  assert.match(read("doctor.sh"), /pui-mac-app-mode.js" verify/);
  assert.match(read("uninstall.sh"), /pui-mac-app-mode.js" remove/);
});

test("Mac staged update respects disabled launchd overrides with a retained plist", () => {
  const source = read("update.sh");
  const stop = source.slice(source.indexOf("while :; do", source.indexOf("STOP_PHASE=1")), source.indexOf('  elif [ "$OS_NAME" = "Linux"', source.indexOf("STOP_PHASE=1")));
  const bash = process.platform === "win32" ? path.join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "bash";
  for (const running of [0, 1]) {
    const result = spawnSync(bash, ["-s"], { encoding: "utf8", input: [
      "set -eu", "OS_NAME=macOS PLIST=update.sh SCRIPT_DIR=. AUTOSTART_CONFIGURED=0 PIWEB_STOPPED=0",
      'node() { case "$2" in mac-disabled) echo yes ;; stop-mac) return 0 ;; *) exit 9 ;; esac; }',
      "piweb_running() { return " + (1 - running) + "; }",
      stop, "fi", "break", "done", 'echo "$AUTOSTART_CONFIGURED:$PIWEB_STOPPED"',
    ].join("\n") });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "0:" + running);
  }
});

test("Mac recovery delegates to the verified launcher without unconditional kickstart", () => {
  for (const file of ["install.sh", "update.sh"]) {
    assert.match(read(file), /pui-updater.js" recover-mac/);
    assert.doesNotMatch(read(file), /launchctl kickstart -k/);
  }
});
