const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { spawn, spawnSync } = require("node:child_process");

const repoRoot = path.resolve(__dirname, "..");
const installedVersion = require(path.join(repoRoot, "package.json")).version;
const {
  chooseStableUpdate,
  detachedSpawnOptions,
  backupPackagePatchFilesForStacks,
  backupSubagentFilesForStacks,
  backupConfigFiles,
  backupConfigFilesForStacks,
  backupSkillLoaderForStacks,
  backupReasoningSummaryExtensionForStacks,
  backupSessionTitleExtensionForStacks,
  backupSessionCommunicationExtensionForStacks,
  backupModelCatalogExtensionForStacks,
  backupModelPolicyExtensionForStacks,
  restoreConfigFiles,
  restoreSkillLoaderBackup,
  restoreReasoningSummaryExtensionBackup,
  restoreSessionTitleExtensionBackup,
  restoreSessionCommunicationExtensionBackup,
  restoreModelCatalogExtensionBackup,
  restoreModelPolicyExtensionBackup,
  rollbackScriptWithRecovery,
  runScript,
  runTransaction,
  scriptEnvironment,
  ensurePiWebRunning,
  isStandalonePiCommand,
  isPiWebProcess,
  killPiWebProcesses,
  listPiWebProcesses,
  manualUpdateGuidance,
  piWebIdle,
  piWebBusy,
  piWebLaunchSpec,
  quitPiWebCommand,
  stopManagedPiWeb,
  readCertifiedManifest,
  relaunchPiWeb,
  restartPiWebCommand,
  runLauncher,
  validateSkillLoaderIdentity,
  validateReasoningSummaryExtensionIdentity,
  validateSessionTitleExtensionIdentity,
  validateSessionCommunicationExtensionIdentity,
  validateModelCatalogExtensionIdentity,
  validateModelPolicyExtensionIdentity,
  validateInstalledExtensionIdentities,
  waitForInstalledBridge,
  STATUS_COPY_FILE,
  UPDATE_LOG_FILE,
  UPDATE_STATE_DIR,
} = require(path.join(repoRoot, "lib", "pui-updater.js"));

const updaterModulePath = path.join(repoRoot, "lib", "pui-updater.js");

for (const phase of ["outer", "staged", "preflight"]) {
  test(`transaction config rollback uses the last idle boundary (${phase})`, async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui-config-idle-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const native = path.join(home, ".pi", "agent", "mcp.json");
    fs.mkdirSync(path.dirname(native), { recursive: true });
    const saved = JSON.stringify({ mcpServers: { other: { command: "my-app" } } });
    const config = { stacks: [{ configPaths: { mcpNative: native } }], root: path.join(home, "outer"), version: phase === "outer" ? "1.3.6" : "1.4.0" };
    let polls = 0, restored = false;
    const result = runTransaction({
      target: "1.4.0", current: "1.3.6", config, busyDelayMs: 0,
      waitForIdle() { if (!polls) fs.writeFileSync(native, phase === "outer" ? saved : "{}"); },
      standaloneBusy() { return !polls++; },
      apply(_target, snapshotRoot) {
        if (phase !== "outer") {
          fs.writeFileSync(native, saved);
          if (phase === "preflight") throw Object.assign(new Error("snapshot failed"), { preflightAborted: true });
          const child = spawnSync(process.execPath, [updaterModulePath, "snapshot-packages", path.join(home, "stage")], {
            env: { ...process.env, HOME: home, USERPROFILE: home, PUI_CONFIG_SNAPSHOT: snapshotRoot }, encoding: "utf8", windowsHide: true,
          });
          assert.equal(child.status, 0, child.stderr);
        }
        fs.writeFileSync(native, "{}");
        throw new Error("package failure");
      },
      rollback() { restored = true; },
      validate() {},
    });
    if (phase === "preflight") await assert.rejects(result, /snapshot failed/);
    else {
      const status = await result;
      assert.equal(status.error, "package failure");
      assert.equal(status.result, "rolled-back");
    }
    assert.equal(restored, phase !== "preflight");
    assert.equal(fs.readFileSync(native, "utf8"), saved);
  });
}

for (const phase of ["create", "remove", "legacy", "tamper", "mismatch", "missing", "absent"]) {
  test(`transaction binds final Ask and Web selection across idle waits (${phase})`, async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui-config-selection-"));
    const xdg = path.join(home, "xdg");
    const original = { ...process.env };
    t.after(() => {
      for (const key of ["XDG_CONFIG_HOME", "PI_CODING_AGENT_DIR"]) {
        if (original[key] === undefined) delete process.env[key];
        else process.env[key] = original[key];
      }
      fs.rmSync(home, { recursive: true, force: true });
    });
    delete process.env.PI_CODING_AGENT_DIR;
    process.env.XDG_CONFIG_HOME = xdg;
    fs.mkdirSync(path.join(xdg, "pi"), { recursive: true });
    const fallback = ["web.json", "ask.json"].map(name => path.join(home, name));
    const preferred = ["web.json", "ask.json"].map(name => path.join(xdg, "pi", name));
    const stack = { configPaths: { piWebAccess: fallback[0], piAgentDir: home, askUserQuestion: fallback[1] },
      askUserQuestion: { configRelativePath: "pi/ask.json" } };
    const legacy = phase === "legacy";
    const selected = legacy ? [fallback[0], preferred[1]] : phase === "remove" ? fallback :
      phase === "absent" ? [preferred[0], fallback[1]] : preferred;
    const inactive = [...fallback, ...preferred].filter(file => !selected.includes(file));
    const root = path.join(home, "outer");
    let child, rolledBack = false;
    const status = await runTransaction({
      target: "1.4.0", current: "1.3.6",
      config: { stacks: [stack, stack], root, version: legacy ? "1.3.6" : "1.4.0" },
      waitForIdle() {
        if (phase !== "absent") for (const file of fallback) fs.writeFileSync(file, "before");
        if (legacy || phase === "remove") for (const file of preferred) fs.writeFileSync(file, "before");
      },
      standaloneBusy() { return false; },
      apply(_target, snapshotRoot) {
        if (!legacy) {
          for (const file of preferred) {
            if (phase === "remove") fs.unlinkSync(file);
            else if (phase !== "absent") fs.writeFileSync(file, "before");
          }
          child = spawnSync(process.execPath, [updaterModulePath, "snapshot-packages", path.join(home, "stage")], {
            env: { ...process.env, HOME: home, USERPROFILE: home, PUI_CONFIG_SNAPSHOT: snapshotRoot,
              PUI_SNAPSHOT_WEB_PATH: phase === "mismatch" ? fallback[0] : selected[0],
              PUI_SNAPSHOT_ASK_PATH: phase === "missing" ? "" : selected[1] },
            encoding: "utf8", windowsHide: true,
          });
          if (child.status !== 0) throw new Error("publication failed");
          if (phase === "tamper") {
            const ready = path.join(root, "ready.json");
            fs.writeFileSync(ready, JSON.stringify({ ...JSON.parse(fs.readFileSync(ready)), selection: [-1] }));
          }
        }
        for (const file of inactive) fs.writeFileSync(file, "unrelated");
        for (const file of selected) fs.writeFileSync(file, "modified");
        if (phase === "create") throw new Error("package failure");
      },
      validate(version) { if (version === "1.4.0") throw new Error("validation failure"); },
      rollback() { rolledBack = true; },
    });
    if (phase === "mismatch" || phase === "missing") {
      assert.notEqual(child.status, 0);
      assert.match(child.stderr, /Staged config selection changed/);
      assert.equal(fs.existsSync(path.join(root, "ready.json")), false);
      return;
    }
    if (!legacy) assert.equal(child.status, 0, child.stderr);
    assert.equal(status.result, phase === "tamper" ? "recovery-required" : "rolled-back", status.error);
    assert.equal(rolledBack, phase !== "tamper");
    for (const file of selected) {
      if (phase === "absent") assert.equal(fs.existsSync(file), false);
      else assert.equal(fs.readFileSync(file, "utf8"), phase === "tamper" ? "modified" : "before");
    }
    for (const file of inactive) assert.equal(fs.readFileSync(file, "utf8"), "unrelated");
  });
}

for (const damage of ["none", "empty", "missing", "redirect", "backup", "disappear"]) {
  test(`configuration rollback checks the whole staged snapshot before replay (${damage})`, async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui-config-proof-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const native = path.join(home, "native.json"), settings = path.join(home, "settings.json");
    const other = path.join(home, "unrelated.json");
    for (const file of [native, settings, other]) fs.writeFileSync(file, "user");
    const root = path.join(home, "outer");
    let rollback = false;
    const status = await runTransaction({
      target: "1.4.0", current: "1.3.6",
      config: { stacks: [{ configPaths: { piSettings: settings, mcpNative: native } }], root, version: "1.4.0" },
      waitForIdle() {}, standaloneBusy() { return false; },
      apply(_target, snapshotRoot) {
        const child = spawnSync(process.execPath, [updaterModulePath, "snapshot-packages", path.join(home, "stage")], {
          env: { ...process.env, HOME: home, USERPROFILE: home, PUI_CONFIG_SNAPSHOT: snapshotRoot }, encoding: "utf8", windowsHide: true,
        });
        assert.equal(child.status, 0, child.stderr);
        for (const file of [native, settings]) fs.writeFileSync(file, "modified");
      },
      validate(version) {
        if (version !== "1.4.0") return;
        const ready = path.join(root, "ready.json");
        if (damage === "empty") fs.writeFileSync(ready, "[]");
        if (damage === "missing") fs.unlinkSync(ready);
        if (damage === "redirect") fs.writeFileSync(ready, JSON.stringify([{ file: other, existed: false, migration: false }]));
        if (damage === "backup") fs.writeFileSync(path.join(root, "1-mcpNative.json"), "corrupt");
        if (damage === "disappear") fs.unlinkSync(path.join(root, "1-mcpNative.json"));
        throw new Error("failed validation");
      },
      rollback() { rollback = true; },
    });
    assert.equal(fs.readFileSync(other, "utf8"), "user");
    assert.equal(status.result, damage === "none" ? "rolled-back" : "recovery-required");
    assert.equal(rollback, damage === "none");
    for (const file of [native, settings]) assert.equal(fs.readFileSync(file, "utf8"), damage === "none" ? "user" : "modified");
  });
}

// Runs the updater in a child process whose temporary directory and home are test
// owned, so no test ever reads or writes the real ~/.pi or the live status file.
function runUpdaterChild(home, body) {
  const temporary = path.join(home, "tmp");
  fs.mkdirSync(temporary, { recursive: true });
  const source = `const os = require("node:os");\nconst updater = require(${JSON.stringify(updaterModulePath)});\n${body}`;
  const result = spawnSync(process.execPath, ["-e", source], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: temporary, TEMP: temporary, TMP: temporary },
  });
  assert.equal(result.status, 0, `child exited ${result.status}: ${result.stderr}`);
  return { ...JSON.parse(result.stdout), temporary };
}

function certifiedManifest(root, files = { "updater.js": "placeholder" }) {
  const core = { owner: "PUI", schemaVersion: 1, puiVersion: "1.0.0", managed: {}, files };
  return { ...core, identityHash: require("node:crypto").createHash("sha256").update(JSON.stringify(core)).digest("hex") };
}

test("certified manifest accepts a valid installed updater identity", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-manifest-valid-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hashes = {};
  for (const name of ["index.ts", "updater.js", "pui-release.js", "pui-config.js"]) {
    const file = path.join(root, name);
    fs.writeFileSync(file, name === "updater.js" ? "module.exports = {};" : `// ${name}`);
    hashes[name] = require("node:crypto").createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  }
  const manifestFile = path.join(root, "manifest.json");
  fs.writeFileSync(manifestFile, JSON.stringify(certifiedManifest(root, hashes)));
  assert.equal(readCertifiedManifest(manifestFile).puiVersion, "1.0.0");
});

test("certified manifest rejects an incomplete installed extension shape", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-manifest-incomplete-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const updater = path.join(root, "updater.js");
  fs.writeFileSync(updater, "module.exports = {};");
  const hash = require("node:crypto").createHash("sha256").update(fs.readFileSync(updater)).digest("hex");
  const manifestFile = path.join(root, "manifest.json");
  fs.writeFileSync(manifestFile, JSON.stringify(certifiedManifest(root, { "updater.js": hash })));
  assert.throws(() => readCertifiedManifest(manifestFile), /file|shape|identity/i);
});

test("certified manifest rejects a missing or hash-mismatched updater before it can load", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-manifest-files-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const updater = path.join(root, "updater.js");
  fs.writeFileSync(updater, "module.exports = {};");
  const manifestFile = path.join(root, "manifest.json");
  fs.writeFileSync(manifestFile, JSON.stringify(certifiedManifest(root, { "updater.js": "0" })));
  assert.throws(() => readCertifiedManifest(manifestFile), /hash|modified/i);
  fs.writeFileSync(manifestFile, JSON.stringify(certifiedManifest(root, { "../escape.js": "0" })));
  assert.throws(() => readCertifiedManifest(manifestFile), /path|invalid|modified/i);
});

test("transaction config backups restore pre-update user state", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-config-transaction-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const live = path.join(temp, "settings.json");
  fs.writeFileSync(live, JSON.stringify({ user: true, managed: "old" }));
  const backups = backupConfigFiles({ configPaths: { piSettings: live } }, path.join(temp, "backups"));
  fs.writeFileSync(live, JSON.stringify({ user: true, managed: "new" }));
  restoreConfigFiles(backups);
  assert.deepEqual(JSON.parse(fs.readFileSync(live, "utf8")), { user: true, managed: "old" });
});

test("checkpoint routes back up every distinct config surface once", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-route-config-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const current = path.join(temp, "current.json");
  const shared = path.join(temp, "shared.json");
  const checkpoint = path.join(temp, "checkpoint.json");
  const target = path.join(temp, "target.json");
  for (const file of [current, shared, checkpoint, target]) fs.writeFileSync(file, JSON.stringify({ file }));

  const backups = backupConfigFilesForStacks([
    { configPaths: { piSettings: current, mcpShared: shared } },
    { configPaths: { piSettings: checkpoint, mcpShared: shared } },
    { configPaths: { piSettings: target, mcpShared: shared } },
  ], path.join(temp, "backups"));

  assert.deepEqual(new Set(backups.map((entry) => entry.file)), new Set([current, shared, checkpoint, target]));
  assert.equal(backups.filter((entry) => entry.file === shared).length, 1);
});

test("transaction backups include every managed JSON config surface", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-all-config-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const configPaths = Object.fromEntries(
    ["piSettings", "piWebAccess", "mcpShared", "mcpNative", "piFffFeatures", "piGoal", "askUserQuestion", "puiSubagents", "puiReasoningSummaries", "puiSessionTitles", "puiModelPolicy"]
      .map((key) => [key, path.join(temp, `${key}.json`)]),
  );
  for (const file of Object.values(configPaths)) fs.writeFileSync(file, JSON.stringify({ file }));

  const backups = backupConfigFiles({
    configPaths,
    askUserQuestion: { configRelativePath: "rpiv-ask-user-question/config.json" },
  }, path.join(temp, "backups"));

  assert.deepEqual(new Set(backups.map((entry) => entry.file)), new Set(Object.values(configPaths)));
});

test("pre-1.3.0 validation accepts compositions without introduced extensions", () => {
  assert.doesNotThrow(() => validateInstalledExtensionIdentities("1.2.2", {
    skillLoader: path.join(os.tmpdir(), "missing-skill-loader"),
    reasoningSummary: path.join(os.tmpdir(), "missing-reasoning-summary"),
    sessionTitle: path.join(os.tmpdir(), "missing-session-title"),
  }));
  assert.throws(() => validateInstalledExtensionIdentities("1.3.0", {
    skillLoader: path.join(os.tmpdir(), "missing-skill-loader"),
    reasoningSummary: path.join(os.tmpdir(), "missing-reasoning-summary"),
    sessionTitle: path.join(os.tmpdir(), "missing-session-title"),
  }), /skill loader/i);
});

test("transaction validation rejects skill-loader identity drift", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-skill-loader-validation-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const target = path.join(temp, "pui-skill-loader");
  require(path.join(repoRoot, "lib", "pui-skill-loader-extension.js")).installExtension({ repoRoot, target });
  assert.doesNotThrow(() => validateSkillLoaderIdentity(require(path.join(repoRoot, "package.json")).version, target));
  const manifestFile = path.join(target, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  manifest.unexpected = true;
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  assert.throws(() => validateSkillLoaderIdentity(require(path.join(repoRoot, "package.json")).version, target), /identity/);
  delete manifest.unexpected;
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  fs.appendFileSync(path.join(target, "core.ts"), "\nmodified");
  assert.throws(() => validateSkillLoaderIdentity(require(path.join(repoRoot, "package.json")).version, target), /mismatch/);
  fs.rmSync(target, { recursive: true });
  require(path.join(repoRoot, "lib", "pui-skill-loader-extension.js")).installExtension({ repoRoot, target });
  fs.writeFileSync(path.join(target, "extra.ts"), "unowned");
  assert.throws(() => validateSkillLoaderIdentity(require(path.join(repoRoot, "package.json")).version, target), /identity/);
});

test("transaction validation rejects reasoning-summary extension identity drift", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-reasoning-summary-validation-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const target = path.join(temp, "pui-reasoning-summary");
  require(path.join(repoRoot, "lib", "pui-reasoning-summary-extension.js")).installExtension({ repoRoot, target });
  assert.doesNotThrow(() => validateReasoningSummaryExtensionIdentity(require(path.join(repoRoot, "package.json")).version, target));
  fs.appendFileSync(path.join(target, "core.ts"), "\nmodified");
  assert.throws(() => validateReasoningSummaryExtensionIdentity(require(path.join(repoRoot, "package.json")).version, target), /mismatch/);
  fs.rmSync(target, { recursive: true });
  require(path.join(repoRoot, "lib", "pui-reasoning-summary-extension.js")).installExtension({ repoRoot, target });
  fs.writeFileSync(path.join(target, "extra.ts"), "unowned");
  assert.throws(() => validateReasoningSummaryExtensionIdentity(require(path.join(repoRoot, "package.json")).version, target), /identity/);
});

test("transaction validation rejects session-title extension identity drift", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-session-title-validation-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const target = path.join(temp, "pui-session-title");
  require(path.join(repoRoot, "lib", "pui-session-title-extension.js")).installExtension({ repoRoot, target });
  assert.doesNotThrow(() => validateSessionTitleExtensionIdentity(require(path.join(repoRoot, "package.json")).version, target));
  fs.appendFileSync(path.join(target, "core.ts"), "\nmodified");
  assert.throws(() => validateSessionTitleExtensionIdentity(require(path.join(repoRoot, "package.json")).version, target), /mismatch/);
});

test("transaction validation requires session communication identity from v1.3.2", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-session-communication-validation-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const target = path.join(temp, "pui-session-communication");
  require(path.join(repoRoot, "lib", "pui-session-communication-extension.js")).installExtension({ repoRoot, target });
  assert.doesNotThrow(() => validateSessionCommunicationExtensionIdentity(installedVersion, target));
  fs.appendFileSync(path.join(target, "core.ts"), "\nmodified");
  assert.throws(() => validateSessionCommunicationExtensionIdentity(installedVersion, target), /mismatch/);
});

test("transaction validation requires model catalog identity from v1.3.2", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-model-catalog-validation-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const target = path.join(temp, "pui-model-catalog");
  require(path.join(repoRoot, "lib", "pui-model-catalog-extension.js")).installExtension({ repoRoot, target });
  assert.doesNotThrow(() => validateModelCatalogExtensionIdentity(installedVersion, target));
  fs.appendFileSync(path.join(target, "core.ts"), "\nmodified");
  assert.throws(() => validateModelCatalogExtensionIdentity(installedVersion, target), /mismatch/);
});

test("transaction validation and rollback cover the model policy extension", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-model-policy-transaction-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const live = path.join(temp, "pui-model-policy");
  const backup = backupModelPolicyExtensionForStacks([
    { modelPolicyExtension: { target: live } },
  ], path.join(temp, "backup"));
  require(path.join(repoRoot, "lib", "pui-model-policy-extension.js")).installExtension({ repoRoot, target: live });
  assert.doesNotThrow(() => validateModelPolicyExtensionIdentity(installedVersion, live));
  fs.appendFileSync(path.join(live, "core.ts"), "\nmodified");
  assert.throws(() => validateModelPolicyExtensionIdentity(installedVersion, live), /mismatch/);
  assert.throws(() => restoreModelPolicyExtensionBackup(backup), /drift/i);
  fs.rmSync(live, { recursive: true });
  require(path.join(repoRoot, "lib", "pui-model-policy-extension.js")).installExtension({ repoRoot, target: live });
  restoreModelPolicyExtensionBackup(backup);
  assert.equal(fs.existsSync(live), false);
});

test("transaction rollback removes a newly introduced model catalog extension", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-model-catalog-transaction-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const live = path.join(temp, "pui-model-catalog");
  const backup = backupModelCatalogExtensionForStacks([
    { modelCatalogExtension: { target: live } },
  ], path.join(temp, "backup"));
  require(path.join(repoRoot, "lib", "pui-model-catalog-extension.js")).installExtension({ repoRoot, target: live });
  restoreModelCatalogExtensionBackup(backup);
  assert.equal(fs.existsSync(live), false);
});

test("transaction rollback preserves post-backup model catalog drift", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-model-catalog-drift-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const live = path.join(temp, "pui-model-catalog");
  require(path.join(repoRoot, "lib", "pui-model-catalog-extension.js")).installExtension({ repoRoot, target: live });
  const backup = backupModelCatalogExtensionForStacks([
    { modelCatalogExtension: { target: live } },
  ], path.join(temp, "backup"));
  fs.appendFileSync(path.join(live, "core.ts"), "\nuser change");
  assert.throws(() => restoreModelCatalogExtensionBackup(backup), /drift/i);
  assert.match(fs.readFileSync(path.join(live, "core.ts"), "utf8"), /user change/);
});

test("transaction rollback removes a newly introduced session communication extension", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-session-communication-transaction-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const live = path.join(temp, "pui-session-communication");
  const backup = backupSessionCommunicationExtensionForStacks([
    { sessionCommunicationExtension: { target: live } },
  ], path.join(temp, "backup"));
  require(path.join(repoRoot, "lib", "pui-session-communication-extension.js")).installExtension({ repoRoot, target: live });
  restoreSessionCommunicationExtensionBackup(backup);
  assert.equal(fs.existsSync(live), false);
});

test("transaction rollback restores the exact pre-update session-title extension", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-session-title-transaction-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const live = path.join(temp, "pui-session-title");
  fs.mkdirSync(live, { recursive: true });
  fs.writeFileSync(path.join(live, "index.ts"), "old extension");
  const backup = backupSessionTitleExtensionForStacks([
    { sessionTitleExtension: { target: live } },
  ], path.join(temp, "backup"));
  fs.rmSync(live, { recursive: true });
  require(path.join(repoRoot, "lib", "pui-session-title-extension.js")).installExtension({ repoRoot, target: live });
  restoreSessionTitleExtensionBackup(backup);
  assert.equal(fs.readFileSync(path.join(live, "index.ts"), "utf8"), "old extension");
});

test("transaction rollback preserves post-backup session-title drift", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-session-title-drift-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const live = path.join(temp, "pui-session-title");
  require(path.join(repoRoot, "lib", "pui-session-title-extension.js")).installExtension({ repoRoot, target: live });
  const backup = backupSessionTitleExtensionForStacks([
    { sessionTitleExtension: { target: live } },
  ], path.join(temp, "backup"));
  fs.appendFileSync(path.join(live, "core.ts"), "\nuser change");

  assert.throws(() => restoreSessionTitleExtensionBackup(backup), /drift/i);
  assert.match(fs.readFileSync(path.join(live, "core.ts"), "utf8"), /user change/);
});

test("transaction rollback removes a newly introduced session-title extension", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-session-title-introduced-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const live = path.join(temp, "pui-session-title");
  const backup = backupSessionTitleExtensionForStacks([
    { sessionTitleExtension: { target: live } },
  ], path.join(temp, "backup"));
  require(path.join(repoRoot, "lib", "pui-session-title-extension.js")).installExtension({ repoRoot, target: live });
  restoreSessionTitleExtensionBackup(backup);
  assert.equal(fs.existsSync(live), false);
});

test("transaction rollback restores the exact pre-update reasoning-summary extension", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-reasoning-summary-transaction-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const live = path.join(temp, "pui-reasoning-summary");
  fs.mkdirSync(live, { recursive: true });
  fs.writeFileSync(path.join(live, "index.ts"), "old extension");
  const backup = backupReasoningSummaryExtensionForStacks([
    { reasoningSummaryExtension: { target: live } },
  ], path.join(temp, "backup"));
  fs.rmSync(live, { recursive: true });
  fs.mkdirSync(live, { recursive: true });
  fs.writeFileSync(path.join(live, "index.ts"), "new extension");
  restoreReasoningSummaryExtensionBackup(backup);
  assert.equal(fs.readFileSync(path.join(live, "index.ts"), "utf8"), "old extension");
});

test("transaction rollback removes a newly introduced reasoning-summary extension", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-reasoning-summary-introduced-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const live = path.join(temp, "pui-reasoning-summary");
  const backup = backupReasoningSummaryExtensionForStacks([
    { reasoningSummaryExtension: { target: live } },
  ], path.join(temp, "backup"));
  fs.mkdirSync(live, { recursive: true });
  restoreReasoningSummaryExtensionBackup(backup);
  assert.equal(fs.existsSync(live), false);
});

test("transaction rollback restores the exact pre-update skill-loader directory", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-skill-loader-transaction-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const live = path.join(temp, "pui-skill-loader");
  fs.mkdirSync(live, { recursive: true });
  fs.writeFileSync(path.join(live, "index.ts"), "old extension");
  fs.writeFileSync(path.join(live, "manifest.json"), "old manifest");

  const backup = backupSkillLoaderForStacks([
    { skillLoaderExtension: { target: live } },
  ], path.join(temp, "backup"));
  fs.rmSync(live, { recursive: true });
  fs.mkdirSync(live, { recursive: true });
  fs.writeFileSync(path.join(live, "index.ts"), "new extension");

  restoreSkillLoaderBackup(backup);
  assert.equal(fs.readFileSync(path.join(live, "index.ts"), "utf8"), "old extension");
  assert.equal(fs.readFileSync(path.join(live, "manifest.json"), "utf8"), "old manifest");
});

test("transaction rollback removes a newly introduced skill-loader directory", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-skill-loader-introduced-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const live = path.join(temp, "pui-skill-loader");
  const backup = backupSkillLoaderForStacks([
    { skillLoaderExtension: { target: live } },
  ], path.join(temp, "backup"));
  fs.mkdirSync(live, { recursive: true });
  fs.writeFileSync(path.join(live, "index.ts"), "new extension");
  restoreSkillLoaderBackup(backup);
  assert.equal(fs.existsSync(live), false);
});

test("transaction rollback restores background and web bundles and ownership sidecars", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-background-transaction-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const npmRoot = path.join(temp, "npm");
  const packageDir = path.join(npmRoot, "node_modules", "@99percentpeople", "pi-background-tasks");
  const bundle = path.join(packageDir, "index.min.js");
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(bundle, "original bundle");
  const patch = {
    packagePath: "node_modules/@99percentpeople/pi-background-tasks",
    bundle: "index.min.js",
    backupSuffix: ".pui-original",
    manifestSuffix: ".pui-manifest.json",
  };

  const backups = backupPackagePatchFilesForStacks(
    [{}, { backgroundTasksPromptPatch: patch, webAccessPatch: {
      ...patch, packagePath: "node_modules/pi-web-access", bundle: "dist/index.js",
    } }],
    path.join(temp, "backups"),
    npmRoot,
  );
  assert.deepEqual(backups.map((entry) => [path.basename(entry.file), entry.existed]), [
    ["index.min.js", true],
    ["index.min.js.pui-original", false],
    ["index.min.js.pui-manifest.json", false],
    ["index.js", false],
    ["index.js.pui-original", false],
    ["index.js.pui-manifest.json", false],
  ]);

  const webBundle = path.join(npmRoot, "node_modules/pi-web-access/dist/index.js");
  fs.mkdirSync(path.dirname(webBundle), { recursive: true });
  fs.writeFileSync(webBundle, "patched search");
  fs.writeFileSync(bundle, "patched bundle");
  fs.writeFileSync(`${bundle}.pui-original`, "original bundle");
  fs.writeFileSync(`${bundle}.pui-manifest.json`, "owned");
  restoreConfigFiles(backups);
  assert.equal(fs.existsSync(webBundle), false);
  assert.equal(fs.readFileSync(bundle, "utf8"), "original bundle");
  assert.equal(fs.existsSync(`${bundle}.pui-original`), false);
  assert.equal(fs.existsSync(`${bundle}.pui-manifest.json`), false);
});

test("transaction rollback restores subagent prompt files and ownership sidecars", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-subagents-transaction-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const npmRoot = path.join(temp, "npm");
  const packageDir = path.join(npmRoot, "node_modules", "@gotgenes", "pi-subagents");
  const relativeFiles = ["src/tools/agent-tool.ts", "src/config/default-agents.ts", "src/config/invocation-config.ts"];
  for (const relative of relativeFiles) {
    const file = path.join(packageDir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `original ${relative}`);
  }
  const patch = {
    packagePath: "node_modules/@gotgenes/pi-subagents",
    files: relativeFiles,
    backupSuffix: ".pui-original",
    manifest: ".pui-subagents-prompt-manifest.json",
  };

  const backups = backupSubagentFilesForStacks(
    [{}, { subagentsPromptPatch: patch }],
    path.join(temp, "backups"),
    npmRoot,
  );
  assert.equal(backups.length, 7);
  assert.equal(backups.filter((entry) => entry.existed).length, 3);

  for (const relative of relativeFiles) {
    const file = path.join(packageDir, relative);
    fs.writeFileSync(file, `patched ${relative}`);
    fs.writeFileSync(`${file}.pui-original`, `original ${relative}`);
  }
  fs.writeFileSync(path.join(packageDir, patch.manifest), "owned");
  restoreConfigFiles(backups);
  for (const relative of relativeFiles) {
    const file = path.join(packageDir, relative);
    assert.equal(fs.readFileSync(file, "utf8"), `original ${relative}`);
    assert.equal(fs.existsSync(`${file}.pui-original`), false);
  }
  assert.equal(fs.existsSync(path.join(packageDir, patch.manifest)), false);
});

test("transaction backup and rollback use the effective web config, leaving the legacy file alone", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-web-config-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    fs.rmSync(temp, { recursive: true, force: true });
  });
  process.env.PI_CODING_AGENT_DIR = path.join(temp, "agent");
  fs.mkdirSync(process.env.PI_CODING_AGENT_DIR);
  const legacy = path.join(temp, "web-search.json");
  const actual = path.join(process.env.PI_CODING_AGENT_DIR, "web-search.json");
  fs.writeFileSync(legacy, "{}");
  fs.writeFileSync(actual, '{"workflow":"none"}');
  const backups = backupConfigFiles({ configPaths: { piWebAccess: legacy, piAgentDir: path.join(temp, "default") } },
    path.join(temp, "backups"));
  assert.deepEqual(backups.map(entry => entry.file), [actual]);
  fs.writeFileSync(actual, "{}");
  fs.writeFileSync(legacy, '{"custom":true}');
  restoreConfigFiles(backups);
  assert.equal(fs.readFileSync(actual, "utf8"), '{"workflow":"none"}');
  assert.equal(fs.readFileSync(legacy, "utf8"), '{"custom":true}');
});

test("transaction backup follows XDG_CONFIG_HOME for ask-user guidance", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-xdg-config-"));
  const previous = process.env.XDG_CONFIG_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    fs.rmSync(temp, { recursive: true, force: true });
  });
  process.env.XDG_CONFIG_HOME = path.join(temp, "xdg");
  const actual = path.join(process.env.XDG_CONFIG_HOME, "rpiv-ask-user-question", "config.json");
  fs.mkdirSync(path.dirname(actual), { recursive: true });
  fs.writeFileSync(actual, JSON.stringify({ guidance: { existing: true } }));

  const backups = backupConfigFiles({
    configPaths: { askUserQuestion: path.join(temp, "fallback.json") },
    askUserQuestion: { configRelativePath: "rpiv-ask-user-question/config.json" },
  }, path.join(temp, "backups"));

  assert.equal(backups.length, 1);
  assert.equal(backups[0].file, path.resolve(actual));
  assert.equal(backups[0].existed, true);
});

test("rollback script environment clears target failure injection", () => {
  const previous = process.env.PUI_FAIL_AT;
  process.env.PUI_FAIL_AT = "target-validation";
  try {
    assert.equal(scriptEnvironment(false).PUI_FAIL_AT, "target-validation");
    assert.equal(Object.hasOwn(scriptEnvironment(true), "PUI_FAIL_AT"), false);
  } finally {
    if (previous === undefined) delete process.env.PUI_FAIL_AT;
    else process.env.PUI_FAIL_AT = previous;
  }
});

test("staged lifecycle scripts never inherit the installed-identity requirement", () => {
  const previous = process.env.PUI_REQUIRE_INSTALLED_IDENTITY;
  process.env.PUI_REQUIRE_INSTALLED_IDENTITY = "1";
  try {
    assert.equal(Object.hasOwn(scriptEnvironment(false), "PUI_REQUIRE_INSTALLED_IDENTITY"), false,
      "a staged release tree has no certified lib/manifest.json for the detached worker's identity guard");
    assert.equal(Object.hasOwn(scriptEnvironment(true), "PUI_REQUIRE_INSTALLED_IDENTITY"), false);
  } finally {
    if (previous === undefined) delete process.env.PUI_REQUIRE_INSTALLED_IDENTITY;
    else process.env.PUI_REQUIRE_INSTALLED_IDENTITY = previous;
  }
});

test("detached updater starts outside the replaceable Pi Web package tree", () => {
  const options = detachedSpawnOptions();
  assert.equal(options.cwd, os.tmpdir());
  assert.equal(options.detached, true);
  assert.equal(options.windowsHide, true);
  assert.equal(options.env.PUI_REQUIRE_INSTALLED_IDENTITY, "1");
});

test("update lock identifies the active transaction", (t) => {
  const { LOCK_FILE, acquireLock } = require(path.join(repoRoot, "lib", "pui-updater.js"));
  const release = acquireLock();
  t.after(release);
  const lock = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8"));
  assert.equal(lock.pid, process.pid);
  assert.equal(lock.macCatalog, true);
  assert.match(lock.id, /^\d+-\d+$/);
});

test("discovery offers only a newer stable release and honors one exact skip", () => {
  assert.equal(chooseStableUpdate("1.0.0", { tag_name: "v1.1.0", draft: false, prerelease: false }, null), "1.1.0");
  assert.equal(chooseStableUpdate("1.1.0", { tag_name: "v1.1.0", draft: false, prerelease: false }, null), null);
  assert.equal(chooseStableUpdate("1.1.0", { tag_name: "v1.0.0", draft: false, prerelease: false }, null), null);
  assert.equal(chooseStableUpdate("1.0.0", { tag_name: "v1.1.0", draft: false, prerelease: false }, "1.1.0"), null);
  assert.equal(chooseStableUpdate("1.0.0", { tag_name: "v1.2.0", draft: false, prerelease: false }, "1.1.0"), "1.2.0");
  assert.equal(chooseStableUpdate("1.0.0", { tag_name: "v2.0.0-beta.1", draft: false, prerelease: true }, null), null);
  assert.equal(chooseStableUpdate("1.0.0", { tag_name: "v9.0.0", draft: true, prerelease: false }, null), null);
});

test("manual update guidance names both versions and the staged-apply escape hatch", () => {
  const message = manualUpdateGuidance("1.1.0", "1.0.5");
  assert.match(message, /v1\.1\.0 is not a published GitHub release/);
  assert.match(message, /installed identity is v1\.0\.5/);
  assert.match(message, /-ApplyStaged/);
  assert.match(message, /--apply-staged/);
});

test("busy Pi Web and standalone Pi prevent mutation", async () => {
  let checks = 0;
  let mutated = false;
  await runTransaction({
    current: "1.0.0",
    target: "1.1.0",
    waitForIdle: async () => { checks += 1; },
    standaloneBusy: async () => checks === 1,
    apply: async () => { mutated = true; },
    validate: async () => {},
    rollback: async () => {},
    writeStatus: async () => {},
    busyDelayMs: 0,
  });
  assert.equal(checks, 2);
  assert.equal(mutated, true);
});

test("Pi Web idle verification permits recovery when the endpoint and managed process are both absent", async () => {
  await piWebIdle({
    fetch: async () => { throw new Error("connection refused"); },
    listPiWebProcesses: () => [],
  });
});

test("Pi Web idle verification fails closed when a managed process exists but activity cannot be read", async () => {
  await assert.rejects(piWebIdle({
    fetch: async () => { throw new Error("connection refused"); },
    listPiWebProcesses: () => [{ pid: 42, line: "pi-web" }],
  }), /Could not verify Pi Web idle state/);
});

test("standalone Pi detection recognizes npm shim process command lines", () => {
  assert.equal(isStandalonePiCommand("node /home/me/.npm/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"), true);
  assert.equal(isStandalonePiCommand('node.exe C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js'), true);
  assert.equal(isStandalonePiCommand("node /usr/lib/node_modules/@agegr/pi-web/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"), false);
  assert.equal(isStandalonePiCommand("node /tmp/pui-updater.js apply 1.0.3"), false);
});
test("pi-web process detection matches the managed GUI server and excludes the agent and the restarter", () => {
  assert.equal(isPiWebProcess("node /usr/lib/node_modules/@agegr/pi-web/node_modules/next/dist/bin/next start -p 30141"), true);
  assert.equal(isPiWebProcess("node /c/Users/me/AppData/Roaming/npm/node_modules/@agegr/pi-web/bin/pi-web.js --no-open"), true);
  assert.equal(isPiWebProcess("node /home/me/.npm/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"), false);
  assert.equal(isPiWebProcess("node /home/me/.pi/agent/extensions/pui-update/updater.js restart"), false);
});

test("pi-web process detection matches the npm bin shim without matching lookalike commands", () => {
  assert.equal(isPiWebProcess("node /Users/me/.nvm/versions/node/v24.13.0/bin/pi-web --no-open"), true);
  assert.equal(isPiWebProcess("node /usr/local/bin/pi-web.js --no-open"), true);
  assert.equal(isPiWebProcess('node "C:\\Users\\me\\AppData\\Roaming\\npm\\bin\\pi-web.js" --no-open'), true);
  assert.equal(isPiWebProcess("grep pi-web"), false);
  assert.equal(isPiWebProcess("vi pi-web"), false);
  assert.equal(isPiWebProcess("node /Users/me/.pi/agent/extensions/pui-update/updater.js apply 1.3.2"), false);
  assert.equal(isPiWebProcess("node /Users/me/tools/bin/pi-web-helper.js"), false);
});

test("process listing includes the retitled Next.js child but not the detached updater", () => {
  const calls = [];
  const psOutput = [
    "  501     1 node /Users/me/.nvm/versions/node/v24.13.0/bin/pi-web --no-open",
    "  502   501 next-server (v16.3.1)      ",
    "  503   501 node /Users/me/.pi/agent/extensions/pui-update/updater.js apply 1.3.2",
    "  504   501 node /Users/me/tools/node_modules/other/next-server-helper.js",
    "  505     1 next-server (v16.3.1)",
    "  506     1 node /usr/lib/node_modules/@agegr/pi-web/node_modules/next/dist/bin/next start -p 30141",
  ].join("\n");
  const processes = listPiWebProcesses({
    platform: "linux",
    spawnSync: (...args) => { calls.push(args); return { status: 0, stdout: psOutput, stderr: "" }; },
  });
  assert.deepEqual(calls[0][0], "ps");
  assert.deepEqual(calls[0][1], ["-eo", "pid=,ppid=,args="]);
  assert.equal(calls[0][2].windowsHide, true);
  assert.deepEqual(processes.map((process) => process.pid), [501, 506, 502]);
  assert.equal(processes[2].line, "next-server (v16.3.1)      ");
});

test("Windows process listing keeps the pid and command-line pipe format", () => {
  const calls = [];
  const processes = listPiWebProcesses({
    platform: "win32",
    spawnSync: (...args) => {
      calls.push(args);
      return { status: 0, stdout: "1234|node C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@agegr\\pi-web\\bin\\pi-web.js --no-open\r\n5678|node C:\\other\\app.js\r\n", stderr: "" };
    },
  });
  assert.equal(calls[0][0], "powershell.exe");
  assert.deepEqual(processes, [{ pid: 1234, line: "node C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@agegr\\pi-web\\bin\\pi-web.js --no-open" }]);
});

test("stopping Pi Web kills the shim and its retitled child but never the updater itself", () => {
  const killed = [];
  killPiWebProcesses({
    listPiWebProcesses: () => [
      { pid: 501, line: "node /Users/me/.nvm/versions/node/v24.13.0/bin/pi-web --no-open" },
      { pid: 502, line: "next-server (v16.3.1)" },
      { pid: process.pid, line: "node /Users/me/bin/pi-web --no-open" },
    ],
    kill: (pid, signal) => killed.push([pid, signal]),
  });
  assert.deepEqual(killed, [[501, "SIGKILL"], [502, "SIGKILL"]]);

  const isolated = [];
  killPiWebProcesses({
    listPiWebProcesses: () => [{ pid: 501, line: "node /Users/me/bin/pi-web --no-open" }],
    kill: (pid) => { isolated.push(pid); throw new Error("EPERM"); },
  });
  assert.deepEqual(isolated, [501]);
});

test("Windows relaunch uses the canonical VBS so Pi Web descendants inherit a hidden console", () => {
  const piWebCmd = path.join("appdata", "npm", "pi-web.cmd");
  const launcherVbs = path.join("appdata", "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "pui-piweb.vbs");
  const expectedVbs = `Set WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run "cmd /c set PI_WEB_SKIP_VERSION_CHECK=1&&""${piWebCmd}"" --no-open", 0, False`;
  const spec = piWebLaunchSpec({
    platform: "win32",
    appData: "appdata",
    localAppData: "appdata",
    wscriptExecutable: "wscript.exe",
    existsSync: (p) => p === piWebCmd || p === launcherVbs,
    readFileSync: (p) => p === launcherVbs ? expectedVbs : "",
  });
  assert.equal(spec.file, "wscript.exe");
  assert.deepEqual(spec.args, [launcherVbs]);
  assert.equal(spec.stopsExisting, false);
});

test("Windows lifecycle validates the recorded app mode and every desktop artifact before launch", (t) => {
  const localAppData = fs.mkdtempSync(path.join(os.tmpdir(), "pui desktop "));
  t.after(() => fs.rmSync(localAppData, { recursive: true, force: true }));
  const root = path.join(localAppData, "Programs", "PUI");
  const state = path.join(localAppData, "PUI", "app-mode.json");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.dirname(state));
  const files = {};
  for (const name of ["PUI.exe", "WebView2Loader.dll", "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll", "LICENSE.txt"]) {
    fs.writeFileSync(path.join(root, name), name);
    files[name] = require("node:crypto").createHash("sha256").update(name).digest("hex");
  }
  const desktop = { mode: "Desktop", revision: 1, files, shortcuts: { menu: "a".repeat(64), startup: null } };
  const options = { platform: "win32", localAppData, appData: localAppData };
  fs.writeFileSync(state, JSON.stringify(desktop));
  for (const [action, arg] of [["restart", "--restart"], ["quit", "--quit"], [undefined, "--ensure-update"]]) {
    const spec = piWebLaunchSpec({ ...options, action });
    assert.equal(spec.file, path.join(root, "PUI.exe"));
    assert.deepEqual(spec.args, [arg]);
    assert.equal(spec.stopsExisting, true);
    assert.equal(spec.newProcessGroup, true);
    assert.equal(spec.detached, undefined, "worker must still await the desktop launch result");
  }
  const link = path.join(localAppData, "other.exe");
  fs.linkSync(path.join(root, "PUI.exe"), link);
  assert.throws(() => piWebLaunchSpec(options), /PUI.exe/);
  fs.unlinkSync(link);
  fs.writeFileSync(path.join(root, "WebView2Loader.dll"), "damaged");
  assert.throws(() => piWebLaunchSpec(options), /WebView2Loader/);
  for (const invalid of [{}, { ...desktop, revision: 0 }, { ...desktop, files: { "PUI.exe": files["PUI.exe"] } }, { ...desktop, mode: "Web" }]) {
    fs.writeFileSync(state, JSON.stringify(invalid));
    assert.throws(() => piWebLaunchSpec(options), /invalid.*app.mode/i);
  }
  fs.writeFileSync(state, JSON.stringify({ mode: "Web", revision: 0, files: {}, shortcuts: {} }));
  assert.throws(() => piWebLaunchSpec(options), /Pi Web launcher is missing/);
});

test("Quit takes one fail-closed activity sample for both main and subagent sessions", async () => {
  for (const [runningSessionIds, subagentsActiveSessionIds, busy] of [[[], [], false], [["a"], [], true], [[], ["b"], true]]) {
    let probes = 0;
    assert.equal(await piWebBusy({ fetch: async () => {
      probes++;
      return { ok: true, json: async () => ({ runningSessionIds, subagentsActiveSessionIds }) };
    } }), busy);
    assert.equal(probes, 1);
  }
  await assert.rejects(piWebBusy({ fetch: async () => ({ ok: false, status: 503 }) }), /503/);
  await assert.rejects(piWebBusy({ fetch: async () => ({ ok: true, json: async () => ({ runningSessionIds: [] }) }) }), /invalid activity/);
});

test("desktop control lock distinguishes restarts from installations and excludes concurrent quits", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui control "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const result = runUpdaterChild(home, `
    const release = updater.acquireLock("restart");
    try {
      let rejected = false;
      try { updater.acquireLock("quit"); } catch { rejected = true; }
      const lock = JSON.parse(require("node:fs").readFileSync(updater.LOCK_FILE, "utf8"));
      process.stdout.write(JSON.stringify({ rejected, purpose: lock.purpose }));
    } finally { release(); }
  `);
  assert.equal(result.rejected, true);
  assert.equal(result.purpose, "restart");
});

test("live restart lock is readable with the desktop host's File.ReadAllText", { skip: process.platform !== "win32" }, t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui read lock "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const result = runUpdaterChild(home, `
    const release = updater.acquireLock("restart");
    try {
      const child = require("node:child_process").spawnSync("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-Command",
        "$ErrorActionPreference='Stop'; [IO.File]::ReadAllText((Join-Path $env:TEMP 'pui-update.lock'))",
      ], { windowsHide: true, encoding: "utf8" });
      process.stdout.write(JSON.stringify({ code: child.status, out: child.stdout, error: child.stderr }));
    } finally { release(); }
  `);
  assert.equal(result.code, 0, result.error);
  assert.equal(JSON.parse(result.out).purpose, "restart");
});

test("a replaced lifecycle lock survives its previous owner's release", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui replaced lock "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const result = runUpdaterChild(home, `
    const fs = require("node:fs");
    const release = updater.acquireLock("restart");
    fs.writeFileSync(updater.LOCK_FILE, JSON.stringify({ pid: process.pid, id: "replacement" }));
    let error;
    try { release(); } catch (e) { error = e.message; }
    process.stdout.write(JSON.stringify({ error, lock: fs.existsSync(updater.LOCK_FILE) && JSON.parse(fs.readFileSync(updater.LOCK_FILE)) }));
  `);
  assert.equal(result.lock.id, "replacement");
  assert.match(result.error, /ownership changed/);
});

test("two stale recovery attempts cannot both take the lifecycle lock", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui stale lock "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const result = runUpdaterChild(home, `
    const fs = require("node:fs");
    const exited = require("node:child_process").spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
    fs.writeFileSync(updater.LOCK_FILE, JSON.stringify({ pid: exited.pid, id: "stale" }));
    // Interleave two contenders deterministically at the stale-owner probe.
    const probe = process.kill;
    let other, ours;
    process.kill = (pid, signal) => {
      if (pid === exited.pid) {
        process.kill = probe;
        try { other = updater.acquireLock("quit"); } catch (e) { if (e.code !== "EEXIST") throw e; }
      }
      return probe(pid, signal);
    };
    try { ours = updater.acquireLock("restart"); } catch (e) { if (!/in progress|changed/.test(e.message)) throw e; }
    const lock = JSON.parse(fs.readFileSync(updater.LOCK_FILE));
    process.stdout.write(JSON.stringify({ winners: Number(!!ours) + Number(!!other), expected: other ? "quit" : "restart", lock }));
    (ours || other)();
  `);
  assert.equal(result.winners, 1);
  assert.equal(result.lock.purpose, result.expected);
});

test("a desktop launcher can exit without leaving worker pipes attached to the backend", async () => {
  const result = await runLauncher({
    file: process.execPath, newProcessGroup: true,
    args: ["-e", 'require("node:fs").writeSync(2,"inherited pipe");process.exit(9)'],
  });
  assert.equal(result.code, 9);
  assert.equal(result.stderr, "");
});

test("detached Quit carries only explicit confirmation to the worker", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui quit dispatch "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const result = runUpdaterChild(home, `
    const calls = [];
    require("node:child_process").spawn = (_, args) => {
      calls.push(args.slice(1));
      return { pid: 44, on() {}, unref() {} };
    };
    const file = ${JSON.stringify(updaterModulePath)};
    delete require.cache[file];
    for (const confirmed of [false, "true", true]) require(file).quitPiWeb(confirmed);
    process.stdout.write(JSON.stringify({ calls }));
  `);
  assert.deepEqual(result.calls, [["quit"], ["quit"], ["quit", "--confirmed"]]);
});

test("a missing lifecycle worker cannot overwrite the bridge's failure when its spawn error arrives", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui failed quit "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { status } = runUpdaterChild(home, `
    const cp = require("node:child_process");
    const spawn = cp.spawn;
    cp.spawn = () => spawn(require("node:path").join(os.tmpdir(), "missing-worker.exe"));
    const file = ${JSON.stringify(updaterModulePath)};
    delete require.cache[file];
    const worker = require(file);
    try { worker.quitPiWeb(false); }
    catch (error) { worker.writeStatus({ id: "bridge", phase: "failed", result: "failed", error: error.message }); }
    process.once("beforeExit", () => {
      const status = JSON.parse(require("node:fs").readFileSync(worker.STATUS_FILE));
      process.stdout.write(JSON.stringify({ status }));
    });
  `);
  assert.deepEqual(status, { id: "bridge", phase: "failed", result: "failed", error: "Could not launch PUI quit worker" });
});

test("unconfirmed Windows Quit refuses new work or unknown activity after the response delay", async t => {
  const previous = process.exitCode;
  t.after(() => { process.exitCode = previous; });
  for (const desktop of [true, false]) for (const busy of [true, false]) {
    const events = [];
    let status;
    await quitPiWebCommand({
      platform: "win32",
      sleepMs: ms => events.push(ms),
      writeStatus: value => { status = value; },
      fetch: async () => {
        events.push("activity");
        if (!busy) throw new Error("activity unavailable");
        return { ok: true, json: async () => ({ runningSessionIds: [], subagentsActiveSessionIds: ["started"] }) };
      },
      piWebLaunchSpec: () => desktop ? { file: "PUI.exe", args: ["--quit"] } : null,
      runLauncher: async () => { events.push("desktop stop"); return { code: 0 }; },
      stopManagedPiWeb: () => events.push("web stop"),
    });
    assert.deepEqual(events, [1500, "activity"]);
    assert.equal(status.result, "failed");
    assert.match(status.error, busy ? /active.*again/i : /activity unavailable/);
    assert.equal(process.exitCode, 1);
  }
});

test("Windows quit delegates to Desktop or stops managed Web without launching a server", async () => {
  for (const desktop of [true, false]) for (const confirmed of [false, true]) {
    const events = [];
    await quitPiWebCommand({
      platform: "win32", writeStatus: (s) => events.push(s.result || s.phase),
      sleepMs: (ms) => events.push(ms),
      confirmed,
      fetch: async () => {
        events.push("activity");
        return { ok: true, json: async () => ({ runningSessionIds: [], subagentsActiveSessionIds: [] }) };
      },
      piWebLaunchSpec: ({ action }) => {
        assert.equal(action, "quit");
        return desktop ? { file: "PUI.exe", args: ["--quit"] } : null;
      },
      runLauncher: async (spec) => {
        events.push(spec.args[0]);
        return runLauncher({ ...spec, file: process.execPath, args: ["-e",
          `process.exit(process.env.PUI_QUIT_REQUIRE_IDLE === "${confirmed ? "0" : "1"}" ? 0 : 1)`] });
      },
      stopManagedPiWeb: (options) => events.push(["stop", options.requireIdle]),
    });
    assert.deepEqual(events, [1500, "quitting", ...(confirmed ? [] : ["activity"]), desktop ? "--quit" : ["stop", !confirmed], "quit"]);
  }
});

test("Windows restart fails when the desktop command fails even if the old backend answers", async (t) => {
  const before = process.exitCode;
  t.after(() => { process.exitCode = before; });
  const statuses = [];
  await restartPiWebCommand({
    platform: "win32",
    sleepMs: () => {}, writeStatus: s => statuses.push(s),
    piWebLaunchSpec: ({ action }) => ({ file: "PUI.exe", args: ["--" + action], stopsExisting: true }),
    relaunchPiWeb: async spec => ({ ok: false, attempts: [{ command: "PUI.exe " + spec.args[0], code: 1 }] }),
    piWebHealthy: async () => true,
  });
  assert.equal(statuses.at(-1).result, "failed");
  assert.match(statuses.at(-1).error, /PUI.exe --restart exited 1/);
});

test("Windows managed stop follows only npm's Playwright shell to MCP and Chrome", { skip: process.platform !== "win32" }, () => {
  // Exercise the installed PowerShell walker with a synthetic snapshot and no live process handles.
  const source = fs.readFileSync(updaterModulePath, "utf8");
  const walker = source.match(/function Get-NodeScript\b[\s\S]*?(?=\$pairs = @\(\))/)[0];
  const args = require("../stack.json").mcp.args.map(arg => arg.replaceAll("'", "''"));
  const script = String.raw`
    $ErrorActionPreference = 'Stop'
    ${walker}
    function Get-VerifiedHandle($row) { if ($row.ProcessId -ne 10) { $row.ProcessId } }
    function Row($id, $name, $line) {
      @{ ProcessId = $id; Name = $name; CommandLine = $line; CreationDate = $id }
    }
    $cmd = 'C:\Windows\System32\cmd.exe /d /s /c playwright-mcp ${args.slice(2).join(" ")}'
    $cli = '"node" "C:\npm cache\node_modules\.bin\..\@playwright\mcp\cli.js" ${args.slice(2).join(" ")}'
    $npx = 'node "C:\Program Files\nodejs\node_modules\npm\bin\npx-cli.js" '
    $byParent = @{
      '1' = @(Row 2 node.exe ($npx + '${args.join(" ")}'))
      '2' = @(
        Row 3 cmd.exe $cmd
        Row 6 cmd.exe ($cmd + ' & other-command')
        Row 7 chrome.exe 'chrome.exe'
        Row 10 cmd.exe $cmd
      )
      '3' = @(
        Row 4 node.exe $cli
        Row 8 chrome.exe 'chrome.exe'
        Row 9 cmd.exe 'cmd /c other-command'
      )
      '4' = @(Row 5 chrome.exe 'chrome.exe --headless')
      '10' = @(Row 11 node.exe $cli)
    }
    Get-Workload (Row 1 node.exe 'server') 'server'
    # cross-spawn quotes each argument passed through npx.cmd to Node.
    $byParent['0'] = @(Row 1 cmd.exe 'cmd.exe /d /s /c "npx.cmd ${args.map(arg => `^"${arg}^"`).join(" ")}"')
    $byParent['1'] = @(
      Row 2 node.exe ($npx + '"${args.join('" "')}"')
      Row 12 node.exe ($npx + '"${args.join(" ")}"')
      Row 13 node.exe ($npx + '"${args.join('" "')}" "--extra"')
    )
    Get-Workload (Row 0 node.exe 'server') 'server'
  `;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\s+/).map(Number), [5, 4, 3, 2, 5, 4, 3, 2, 1]);
});

test("Windows managed stop protects other servers, standalone Pi and detached workers",
  { skip: process.platform !== "win32" }, t => managedStopFixture(t, false));
test("Windows unconfirmed Quit rechecks main and subagent activity before stopping any verified process",
  { skip: process.platform !== "win32" }, t => managedStopFixture(t, true));

async function managedStopFixture(t, requireIdle) {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), "pui controlled stop "));
  const listener = require("node:net").createServer();
  await new Promise(resolve => listener.listen(0, "127.0.0.1", resolve));
  t.after(() => listener.close());
  const port = listener.address().port;
  const root = path.join(appData, "npm", "node_modules", "@agegr", "pi-web");
  const launcher = path.join(root, "bin", "pi-web.js");
  const next = path.join(root, "node_modules", "next", "dist", "bin", "next");
  const detached = path.join(appData, ".pi", "agent", "extensions", "pui-update", "updater.js");
  const pi = path.join(appData, "node_modules", "@earendil-works", "pi-coding-agent", "cli.js");
  const mcp = path.join(appData, "node_modules", "@playwright", "mcp", "cli.js");
  const report = path.join(appData, "project", "report.js");
  const ready = path.join(appData, "ready.json");
  const children = [];
  t.after(async () => {
    for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill();
    await new Promise(resolve => setTimeout(resolve, 250));
    fs.rmSync(appData, { recursive: true, force: true });
  });
  for (const file of [launcher, next, detached, pi, mcp, report]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'setInterval(() => { if (!require("fs").existsSync(__filename)) process.exit() }, 200); setTimeout(() => process.exit(), 60000)');
  }
  // Avoid libuv's Windows job teardown. Exercise explicit stop and exclusion
  // of processes that really can survive their parent (like the update worker).
  fs.writeFileSync(next, [
    'const attempt = () => require("node:http").createServer((req, res) => {',
    'if (req.url !== "/api/agent/running") return res.writeHead(404).end();',
    'const activity = require("fs").readFileSync(' + JSON.stringify(ready + ".activity") + ', "utf8");',
    'res.writeHead(activity ? 200 : 503, {"Content-Type":"application/json"}).end(activity || "fixture error body");',
    '}).on("error", err => {',
    'if (err.code !== "EADDRINUSE") throw err; setTimeout(attempt, 50);',
    '}).listen(Number(process.argv[4]), "127.0.0.1", () => require("fs").writeFileSync(' + JSON.stringify(ready + ".listening") + ', "ready"));',
    'attempt();',
    'const spawn = (...args) => require("node:child_process").spawn(process.execPath, args, { stdio: "ignore", detached: true, windowsHide: true }).pid;',
    'require("fs").writeFileSync(' + JSON.stringify(ready) + ', JSON.stringify([process.pid,',
    'spawn(' + JSON.stringify(detached) + ', "quit"), spawn(' + JSON.stringify(pi) + '),',
    'spawn(' + JSON.stringify(report) + ', "--package", "@playwright/mcp", "--headless", "--isolated"),',
    'spawn(' + JSON.stringify(mcp) + ', "--headless", "--browser", "chrome", "--isolated")]));',
    'setTimeout(() => process.exit(), 60000);',
  ].join("\n"));
  fs.writeFileSync(launcher, [
    'if (process.argv[2] === "--no-open") require("child_process").spawn(process.execPath,',
    '[' + JSON.stringify(next) + ', "start", "-p", "' + port + '", "-H", "127.0.0.1"], { stdio: "ignore", detached: true, windowsHide: true });',
    'setTimeout(() => process.exit(), 60000);',
  ].join("\n"));
  children.push(spawn(process.execPath, [launcher, "--no-open"], { windowsHide: true }));
  children.push(spawn(process.execPath, [launcher, "--port", "39858"], { windowsHide: true }));
  for (let i = 0; i < 100 && !fs.existsSync(ready); i++) await new Promise(resolve => setTimeout(resolve, 50));
  const [server, worker, standalone, unrelated, browserServer] = JSON.parse(fs.readFileSync(ready, "utf8"));
  const alive = pid => { try { return process.kill(pid, 0); } catch { return false; } };
  for (const pid of [server, worker, standalone, unrelated, browserServer]) assert.equal(alive(pid), true);
  assert.throws(() => stopManagedPiWeb({ appData, port }), /occupied/i);
  assert.equal(alive(server), true);
  assert.equal(alive(children[0].pid), true);
  await new Promise(resolve => listener.close(resolve));
  for (let i = 0; i < 100 && !fs.existsSync(ready + ".listening"); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(fs.existsSync(ready + ".listening"));
  if (requireIdle) {
    // Activity may have changed since the quit worker's earlier idle check.
    for (const [activity, expected, code] of [
      [{ runningSessionIds: ["new"], subagentsActiveSessionIds: [] }, /active work/i, 75],
      [{ runningSessionIds: [], subagentsActiveSessionIds: ["new"] }, /active work/i, 75],
      [{ runningSessionIds: [] }, /invalid activity/i],
      [null, /503/],
    ]) {
      fs.writeFileSync(ready + ".activity", activity ? JSON.stringify(activity) : "");
      assert.throws(() => stopManagedPiWeb({ appData, port, requireIdle: true }), error =>
        expected.test(error.message) && error.exitCode === code);
      for (const pid of [children[0].pid, server, browserServer]) assert.equal(alive(pid), true);
    }
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "0.8.11" }));
    fs.writeFileSync(ready + ".activity", JSON.stringify({ runningSessionIds: ["legacy"] }));
    assert.throws(() => stopManagedPiWeb({ appData, port, requireIdle: true }), { exitCode: 75 });
    fs.writeFileSync(ready + ".activity", JSON.stringify({ runningSessionIds: [], subagentsActiveSessionIds: [] }));
    stopManagedPiWeb({ appData, port, requireIdle: true });
  } else {
    fs.writeFileSync(ready + ".activity", JSON.stringify({ runningSessionIds: ["busy"], subagentsActiveSessionIds: [] }));
    stopManagedPiWeb({ appData, port });
  }
  assert.equal(alive(children[0].pid), false);
  assert.equal(alive(server), false);
  assert.equal(alive(browserServer), false);
  assert.equal(alive(children[1].pid), true);
  assert.equal(alive(worker), true);
  assert.equal(alive(standalone), true);
  assert.equal(alive(unrelated), true);
}

test("recorded Web without autostart can start hidden without editing Startup", { skip: process.platform !== "win32" }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui web & no startup ' "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const launcherVbs = path.join(root, "pui-piweb.vbs");
  const piWebCmd = path.join(root, "pi-web.cmd");
  const marker = path.join(root, "result.txt");
  fs.writeFileSync(piWebCmd, `@echo off\r\n> "${marker}" echo ARGS=%* ENV=%PI_WEB_SKIP_VERSION_CHECK%\r\n`);
  const options = { platform: "win32", localAppData: root, piWebCmd, launcherVbs };
  assert.throws(() => piWebLaunchSpec(options), /hidden launcher is missing/);
  fs.mkdirSync(path.join(root, "PUI"));
  fs.writeFileSync(path.join(root, "PUI", "app-mode.json"), JSON.stringify({mode:"Web", revision:0, files:{}, shortcuts:{}}));
  const spec = piWebLaunchSpec({ ...options, action: "restart" });
  assert.equal(spec.stopsExisting, false);
  const result = await runLauncher(spec);
  assert.equal(result.code, 0, result.stderr);
  for (let attempt = 0; attempt < 30 && !fs.existsSync(marker); attempt++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(fs.readFileSync(marker, "utf8").trim(), "ARGS=--no-open ENV=1");
  assert.equal(fs.existsSync(launcherVbs), false);
  fs.writeFileSync(launcherVbs, "modified");
  assert.throws(() => piWebLaunchSpec(options), /hidden launcher is modified/);
});

test("Windows legacy hidden launcher allows exactly one LF or CRLF separator", () => {
  const piWebCmd = path.join("appdata", "pi-web.cmd");
  const launcherVbs = "pui-piweb.vbs";
  const spec = separator => piWebLaunchSpec({
    platform: "win32", localAppData: "appdata", piWebCmd, launcherVbs,
    existsSync: () => true,
    readFileSync: () => `Set WshShell = CreateObject("WScript.Shell")${separator}WshShell.Run "cmd /c set PI_WEB_SKIP_VERSION_CHECK=1&&""${piWebCmd}"" --no-open", 0, False`,
  });
  for (const separator of ["\r\n", "\n"]) assert.deepEqual(spec(separator).args, [launcherVbs]);
  for (const separator of ["\n\n", "\r\r\n", "\r"]) assert.throws(() => spec(separator), /hidden launcher is modified/);
});

test("Windows relaunch executes a spaced absolute command through the hidden VBS", { skip: process.platform !== "win32" }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui launcher probe "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const piWebCmd = path.join(root, "pi-web.cmd");
  const launcherVbs = path.join(root, "pui-piweb.vbs");
  const marker = path.join(root, "result.txt");
  fs.writeFileSync(piWebCmd, `@echo off\r\n> "${marker}" echo ARGS=%* ENV=%PI_WEB_SKIP_VERSION_CHECK%\r\n`);
  fs.writeFileSync(launcherVbs, `Set WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run "cmd /c set PI_WEB_SKIP_VERSION_CHECK=1&&""${piWebCmd}"" --no-open", 0, False`);
  const spec = piWebLaunchSpec({ platform: "win32", localAppData: root, piWebCmd, launcherVbs, existsSync: (p) => p === piWebCmd || p === launcherVbs });
  const result = spawnSync(spec.file, spec.args, { windowsHide: true });
  assert.equal(result.status, 0);
  for (let attempt = 0; attempt < 30 && !fs.existsSync(marker); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(fs.readFileSync(marker, "utf8").trim(), "ARGS=--no-open ENV=1");
});

test("Windows relaunch rejects a missing or modified hidden launcher", () => {
  const piWebCmd = path.join("appdata", "npm", "pi-web.cmd");
  const launcherVbs = path.join("appdata", "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "pui-piweb.vbs");
  assert.throws(() => piWebLaunchSpec({ platform: "win32", appData: "appdata", localAppData: "appdata", existsSync: () => false }), /launcher is missing.*pi-web\.cmd/i);
  assert.throws(() => piWebLaunchSpec({
    platform: "win32",
    appData: "appdata",
    localAppData: "appdata",
    existsSync: (p) => p === piWebCmd || p === launcherVbs,
    readFileSync: () => "modified",
  }), /hidden launcher is modified/i);
});

test("staged script failures retain output in the transaction log and surface the useful error", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-script-failure-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logFile = path.join(root, "update.log");
  fs.writeFileSync(path.join(root, "update.sh"), "#!/usr/bin/env bash\necho 'launcher health failed' >&2\nexit 7\n");
  fs.chmodSync(path.join(root, "update.sh"), 0o755);
  fs.writeFileSync(path.join(root, "update.ps1"), "Write-Error 'launcher health failed'\nexit 7\n");
  assert.throws(() => runScript(root, [], { logFile, label: "target v1.2.2" }), /launcher health failed/);
  assert.match(fs.readFileSync(logFile, "utf8"), /target v1\.2\.2[\s\S]*launcher health failed/);
});

test("restart relaunch delegates stop+start to the service manager when autostart is managed", () => {
  for (const registered of [true, false]) {
    assert.throws(() => piWebLaunchSpec({ platform: "darwin", home: "/home/u", uid: 501, existsSync: () => registered }), /verified runtime/);
  }

  const unit = path.join("/home/u", ".config", "systemd", "user", "pui-piweb.service");
  const linux = piWebLaunchSpec({ platform: "linux", home: "/home/u", existsSync: (p) => p === unit });
  assert.equal(linux.file, "systemctl");
  assert.deepEqual(linux.args, ["--user", "restart", "pui-piweb"]);
  assert.equal(linux.stopsExisting, true);
});

test("restart relaunch falls back to a detached pi-web spawn on unmanaged POSIX installs", () => {
  const spec = piWebLaunchSpec({ platform: "linux", home: "/home/u", existsSync: () => false });
  assert.equal(spec.file, "pi-web");
  assert.deepEqual(spec.args, ["--no-open"]);
  assert.equal(spec.stopsExisting, false);
});

test("restart relaunch records the supervisor recovery command for a booted-out job", () => {
  // Darwin's verified booted-out recovery is exercised in pui-mac-runtime.test.js.
  const unit = path.join("/home/u", ".config", "systemd", "user", "pui-piweb.service");
  const linux = piWebLaunchSpec({ platform: "linux", home: "/home/u", existsSync: (p) => p === unit });
  assert.deepEqual(linux.recovery, { file: "systemctl", args: ["--user", "start", "pui-piweb"] });
});

test("unmanaged and Windows relaunches keep no supervisor recovery", () => {
  const unmanaged = piWebLaunchSpec({ platform: "linux", home: "/home/u", existsSync: () => false });
  assert.equal(unmanaged.recovery, null);
  // `pi-web --no-open` serves in the foreground, so this launcher stays fire-and-forget.
  assert.equal(unmanaged.detached, true);

  const piWebCmd = path.join("appdata", "npm", "pi-web.cmd");
  const launcherVbs = path.join("appdata", "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "pui-piweb.vbs");
  const expectedVbs = `Set WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run "cmd /c set PI_WEB_SKIP_VERSION_CHECK=1&&""${piWebCmd}"" --no-open", 0, False`;
  const windows = piWebLaunchSpec({
    platform: "win32",
    appData: "appdata",
    localAppData: "appdata",
    existsSync: (p) => p === piWebCmd || p === launcherVbs,
    readFileSync: () => expectedVbs,
  });
  assert.equal(windows.recovery, null);
  assert.equal(windows.detached, undefined);
});

test("launcher diagnostics report a non-zero exit and its stderr instead of swallowing them", async () => {
  const args = ["-e", 'process.stderr.write("Could not find service\\n"); process.exit(113)'];
  const result = await runLauncher({ file: process.execPath, args });
  assert.equal(result.command, [process.execPath, ...args].join(" "));
  assert.equal(result.code, 113);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, "Could not find service");
  assert.equal(result.error, undefined);
});

test("launcher diagnostics resolve a missing launcher and cap captured stderr", async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-launcher-probe-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const missing = await runLauncher({ file: path.join(temp, "missing-launchctl"), args: [] });
  assert.equal(missing.code, null);
  assert.equal(missing.error.code, "ENOENT");

  const noisy = await runLauncher({ file: process.execPath, args: ["-e", 'process.stderr.write("e".repeat(8000))'] });
  assert.equal(noisy.code, 0);
  assert.ok(noisy.stderr.length > 0 && noisy.stderr.length <= 2000, `captured stderr length ${noisy.stderr.length}`);
});

test("relaunch recovers a booted-out LaunchAgent instead of leaving Pi Web down", async () => {
  const launch = await relaunchPiWeb({
    file: process.execPath,
    args: ["-e", 'process.stderr.write("Could not find service \\"com.pui.piweb\\" in domain for user gui: 501\\n"); process.exit(113)'],
    stopsExisting: true,
    recovery: { file: process.execPath, args: ["-e", "process.exit(0)"] },
  });
  assert.equal(launch.ok, true);
  assert.equal(launch.attempts.length, 2);
  assert.equal(launch.attempts[0].code, 113);
  assert.match(launch.attempts[0].stderr, /Could not find service/);
  assert.equal(launch.attempts[1].code, 0);
});

test("relaunch reports both failed attempts when the supervisor recovery also fails", async () => {
  const launch = await relaunchPiWeb({
    file: process.execPath,
    args: ["-e", "process.exit(113)"],
    stopsExisting: true,
    recovery: { file: process.execPath, args: ["-e", 'process.stderr.write("Load failed\\n"); process.exit(1)'] },
  });
  assert.equal(launch.ok, false);
  assert.deepEqual(launch.attempts.map((attempt) => attempt.code), [113, 1]);
});

test("relaunch skips recovery after a successful launch and when no recovery exists", async () => {
  const launched = await relaunchPiWeb({ file: process.execPath, args: ["-e", "process.exit(0)"], stopsExisting: true, recovery: { file: "must-not-run", args: [] } });
  assert.equal(launched.ok, true);
  assert.equal(launched.attempts.length, 1);

  const unsupported = await relaunchPiWeb({ file: process.execPath, args: ["-e", "process.exit(1)"], stopsExisting: false, recovery: null });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.attempts.length, 1);
});

test("detached relaunch reports the spawn result without waiting for the server to exit", async (t) => {
  const started = Date.now();
  const launch = await relaunchPiWeb({ file: process.execPath, args: ["-e", "setTimeout(() => {}, 2000)"], stopsExisting: false, recovery: null, detached: true });
  const elapsed = Date.now() - started;
  assert.equal(launch.ok, true);
  assert.equal(launch.attempts[0].detached, true);
  assert.equal(launch.attempts[0].code, null);
  assert.ok(elapsed < 1500, `detached relaunch waited ${elapsed}ms for the foreground server to exit`);

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-detached-missing-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const missing = await relaunchPiWeb({ file: path.join(temp, "missing-pi-web"), args: ["--no-open"], stopsExisting: false, recovery: null, detached: true });
  assert.equal(missing.ok, false);
  assert.equal(missing.attempts[0].error.code, "ENOENT");
});

test("relaunch recovers when the supervisor launcher cannot be spawned at all", async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-launcher-missing-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const launch = await relaunchPiWeb({
    file: path.join(temp, "missing-systemctl"),
    args: ["--user", "restart", "pui-piweb"],
    stopsExisting: true,
    recovery: { file: process.execPath, args: ["-e", "process.exit(0)"] },
  });
  assert.equal(launch.ok, true);
  assert.equal(launch.attempts[0].error.code, "ENOENT");
  assert.equal(launch.attempts[1].code, 0);
});

test("Pi Web relaunch hands its launch diagnostics to the caller after the health gate", async () => {
  const events = [];
  const result = await ensurePiWebRunning({
    platform: "linux",
    piWebHealthy: async () => { events.push("health"); return false; },
    relaunchPiWeb: async () => {
      events.push("relaunch");
      return { ok: false, attempts: [{ command: "launchctl kickstart -k gui/501/com.pui.piweb", code: 113, signal: null, stderr: "Could not find service" }] };
    },
  });
  assert.deepEqual(events, ["health", "relaunch"]);
  assert.equal(result.ok, false);
  assert.equal(result.attempts[0].code, 113);

  const healthy = await ensurePiWebRunning({
    platform: "linux",
    piWebHealthy: async () => true,
    relaunchPiWeb: async () => { throw new Error("a healthy Pi Web must not be relaunched"); },
  });
  assert.deepEqual(healthy, { ok: true, attempts: [] });
});

test("restart failure records the launcher diagnostics in the status file", async (t) => {
  const previousExitCode = process.exitCode;
  t.after(() => { process.exitCode = previousExitCode; });
  const statuses = [];
  await restartPiWebCommand({
    platform: "linux",
    writeStatus: (status) => statuses.push(status),
    piWebLaunchSpec: () => ({ file: "launchctl", args: ["kickstart", "-k", "gui/501/com.pui.piweb"], stopsExisting: true, recovery: { file: "launchctl", args: ["load", "/home/u/Library/LaunchAgents/com.pui.piweb.plist"] } }),
    relaunchPiWeb: async () => ({
      ok: false,
      attempts: [{ command: "launchctl kickstart -k gui/501/com.pui.piweb", code: 113, signal: null, stderr: 'Could not find service "com.pui.piweb" in domain for user gui: 501' }],
    }),
    piWebHealthy: async () => false,
    sleepMs: () => {},
    initialDelayMs: 0,
    healthAttempts: 1,
    healthDelayMs: 0,
  });
  assert.deepEqual(statuses.map((status) => status.phase), ["restarting", "failed"]);
  assert.equal(statuses[1].result, "failed");
  assert.equal(statuses[1].error, 'Pi Web did not become healthy after restart (launchctl kickstart -k gui/501/com.pui.piweb exited 113: Could not find service "com.pui.piweb" in domain for user gui: 501)');
  assert.equal(process.exitCode, 1);
});

test("restart failure reports every failed attempt including a spawn error", async (t) => {
  const previousExitCode = process.exitCode;
  t.after(() => { process.exitCode = previousExitCode; });
  const statuses = [];
  await restartPiWebCommand({
    platform: "linux",
    writeStatus: (status) => statuses.push(status),
    piWebLaunchSpec: () => ({ file: "systemctl", args: ["--user", "restart", "pui-piweb"], stopsExisting: true, recovery: { file: "systemctl", args: ["--user", "start", "pui-piweb"] } }),
    relaunchPiWeb: async () => ({
      ok: false,
      attempts: [
        { command: "systemctl --user restart pui-piweb", code: null, signal: null, stderr: "", error: new Error("spawn systemctl ENOENT") },
        { command: "systemctl --user start pui-piweb", code: 5, signal: null, stderr: "Failed to start pui-piweb.service" },
      ],
    }),
    piWebHealthy: async () => false,
    sleepMs: () => {},
    initialDelayMs: 0,
    healthAttempts: 1,
    healthDelayMs: 0,
  });
  assert.match(statuses[1].error, /^Pi Web did not become healthy after restart \(systemctl --user restart pui-piweb failed: spawn systemctl ENOENT; systemctl --user start pui-piweb exited 5: Failed to start pui-piweb\.service\)$/);
});

test("restart success reports restarted without a failure status", async () => {
  const statuses = [];
  await restartPiWebCommand({
    platform: "linux",
    writeStatus: (status) => statuses.push(status),
    piWebLaunchSpec: () => ({ file: "launchctl", args: ["kickstart", "-k", "gui/501/com.pui.piweb"], stopsExisting: true, recovery: { file: "launchctl", args: ["load", "/home/u/Library/LaunchAgents/com.pui.piweb.plist"] } }),
    relaunchPiWeb: async () => ({ ok: true, attempts: [{ command: "launchctl kickstart -k gui/501/com.pui.piweb", code: 0, signal: null, stderr: "" }] }),
    piWebHealthy: async () => true,
    sleepMs: () => {},
    initialDelayMs: 0,
  });
  assert.deepEqual(statuses.map((status) => status.phase), ["restarting", "complete"]);
  assert.equal(statuses[1].result, "restarted");
});

test("update evidence lives outside the temporary directory that a reboot wipes", () => {
  assert.equal(UPDATE_STATE_DIR, path.join(os.homedir(), ".pi", "agent", "state", "pui-update"));
  assert.equal(UPDATE_LOG_FILE, path.join(UPDATE_STATE_DIR, "last.log"));
  assert.equal(STATUS_COPY_FILE, path.join(UPDATE_STATE_DIR, "last-status.json"));
});

test("status writes mirror the authoritative temporary status into the persistent state directory", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui-update-state-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const child = runUpdaterChild(home, `
    updater.writeStatus({ phase: "failed", result: "failed", error: "step X" });
    process.stdout.write(JSON.stringify({
      homedir: os.homedir(),
      statusFile: updater.STATUS_FILE,
      copyFile: updater.STATUS_COPY_FILE,
      logFile: updater.UPDATE_LOG_FILE,
    }));
  `);
  const stateDir = path.join(child.homedir, ".pi", "agent", "state", "pui-update");
  assert.equal(child.homedir, home);
  assert.equal(path.dirname(child.copyFile), stateDir);
  assert.equal(child.copyFile, path.join(stateDir, "last-status.json"));
  assert.equal(child.logFile, path.join(stateDir, "last.log"));
  assert.equal(path.basename(child.statusFile), "pui-update-status.json");
  assert.equal(fs.realpathSync(path.dirname(child.statusFile)), fs.realpathSync(child.temporary));
  assert.equal(fs.readFileSync(child.copyFile, "utf8"), fs.readFileSync(child.statusFile, "utf8"));
  const mirrored = JSON.parse(fs.readFileSync(child.copyFile, "utf8"));
  assert.equal(mirrored.phase, "failed");
  assert.equal(mirrored.result, "failed");
  assert.equal(mirrored.error, "step X");
  assert.match(mirrored.id, /^\d+-\d+$/);
});

test("a failing status mirror never breaks the authoritative status write", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui-update-mirror-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, ".pi", "agent", "state"), { recursive: true });
  fs.writeFileSync(path.join(home, ".pi", "agent", "state", "pui-update"), "not a directory");
  const child = runUpdaterChild(home, `
    updater.writeStatus({ phase: "installing", result: null });
    process.stdout.write(JSON.stringify({ statusFile: updater.STATUS_FILE }));
  `);
  assert.equal(JSON.parse(fs.readFileSync(child.statusFile, "utf8")).phase, "installing");
});

test("target apply keeps update evidence in the persistent state directory", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui-update-evidence-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const extensionRoot = path.join(home, ".pi", "agent", "extensions", "pui-update");
  fs.mkdirSync(extensionRoot, { recursive: true });
  const hashes = {};
  for (const name of ["index.ts", "updater.js", "pui-release.js", "pui-config.js"]) {
    const file = path.join(extensionRoot, name);
    fs.writeFileSync(file, name === "updater.js" ? "module.exports = {};" : `// ${name}`);
    hashes[name] = require("node:crypto").createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  }
  fs.writeFileSync(path.join(extensionRoot, "manifest.json"), JSON.stringify(certifiedManifest(extensionRoot, hashes)));
  const child = runUpdaterChild(home, `
    globalThis.fetch = async () => { throw new Error("offline network stub"); };
    updater.applyTarget("9.9.9").then(
      () => process.stdout.write(JSON.stringify({ logFile: updater.UPDATE_LOG_FILE, copyFile: updater.STATUS_COPY_FILE, statusFile: updater.STATUS_FILE, message: "", failed: false })),
      (error) => process.stdout.write(JSON.stringify({ logFile: updater.UPDATE_LOG_FILE, copyFile: updater.STATUS_COPY_FILE, statusFile: updater.STATUS_FILE, message: error.message, failed: true })),
    );
  `);
  assert.equal(child.failed, true);
  assert.match(child.message, /offline network stub/);
  assert.equal(fs.readFileSync(child.logFile, "utf8"), "PUI update v1.0.0 -> v9.9.9\n");
  assert.equal(fs.readFileSync(child.copyFile, "utf8"), fs.readFileSync(child.statusFile, "utf8"));
  assert.equal(JSON.parse(fs.readFileSync(child.copyFile, "utf8")).log, child.logFile);
});

test("target apply succeeds only after target validation", async () => {
  const events = [];
  const result = await runTransaction({
    current: "1.0.0",
    target: "1.1.0",
    prepare: async () => events.push("prepare"),
    waitForIdle: async () => events.push("idle"),
    standaloneBusy: async () => false,
    apply: async (version) => events.push(`apply:${version}`),
    validate: async (version) => events.push(`validate:${version}`),
    rollback: async () => events.push("rollback"),
    writeStatus: async (status) => events.push(`status:${status.phase}`),
  });
  assert.equal(result.result, "success");
  assert.equal(result.target, "1.1.0");
  assert.ok(events.indexOf("apply:1.1.0") < events.indexOf("validate:1.1.0"));
  assert.equal(events.includes("rollback"), false);
});

test("a failure before mutation leaves the current composition untouched", async () => {
  let applied = false;
  let rolledBack = false;
  await assert.rejects(
    runTransaction({
      current: "1.0.0",
      target: "1.1.0",
      prepare: async () => { throw new Error("bad release"); },
      waitForIdle: async () => {},
      standaloneBusy: async () => false,
      apply: async () => { applied = true; },
      validate: async () => {},
      rollback: async () => { rolledBack = true; },
      writeStatus: async () => {},
    }),
    /bad release/,
  );
  assert.equal(applied, false);
  assert.equal(rolledBack, false);
});

test("rollback recovers from an old lifecycle script's restart failure only after certified validation", async () => {
  const events = [];
  await rollbackScriptWithRecovery({
    version: "1.2.0",
    runScript: () => { events.push("script"); throw new Error("old VBS restart failed"); },
    validatePackages: () => events.push("packages"),
    ensurePiWebRunning: async () => events.push("relaunch"),
    validateInstalled: async (version) => events.push(`validate:${version}`),
  });
  assert.deepEqual(events, ["script", "packages", "relaunch", "validate:1.2.0"]);
});

test("rollback preserves an old lifecycle failure when certified recovery validation also fails", async () => {
  await assert.rejects(rollbackScriptWithRecovery({
    version: "1.2.0",
    runScript: () => { throw new Error("old apply failed"); },
    validatePackages: () => {},
    ensurePiWebRunning: async () => {},
    validateInstalled: async () => { throw new Error("identity mismatch"); },
  }), /old apply failed[\s\S]*identity mismatch/);
});

test("post-mutation failure restores and validates the previous certified release", async () => {
  const events = [];
  const result = await runTransaction({
    current: "1.0.0",
    target: "1.1.0",
    prepare: async () => events.push("prepare"),
    waitForIdle: async () => events.push("idle"),
    standaloneBusy: async () => false,
    apply: async () => { events.push("apply"); throw new Error("integration failed"); },
    validate: async (version) => events.push(`validate:${version}`),
    rollback: async (version) => events.push(`rollback:${version}`),
    writeStatus: async (status) => events.push(`status:${status.phase}`),
  });
  assert.equal(result.result, "rolled-back");
  assert.equal(result.restored, "1.0.0");
  assert.ok(events.includes("rollback:1.0.0"));
  assert.ok(events.includes("validate:1.0.0"));
});

test("live bridge must attest the expected release during update and recovery", async () => {
  const current = "1.3.6";
  const target = "1.4.0";
  const check = (version, body) => waitForInstalledBridge(version, async (url) =>
    new Response(url.endsWith("/api/app-update") ? body : "OK"), 1);
  for (const invalid of ["not JSON", "null", "[]", "{}", '{"error":"identity invalid","updateAvailable":false}', '{"currentVersion":"1.2.0"}']) {
    const versions = [];
    const result = await runTransaction({
      current, target,
      waitForIdle: async () => {},
      standaloneBusy: async () => false,
      apply: async () => {},
      rollback: async () => {},
      validate: async (version) => {
        versions.push(version);
        await check(version, invalid);
      },
    });
    assert.deepEqual(versions, [target, current]);
    assert.equal(result.result, "recovery-required");
    assert.match(result.error, /bridge did not become healthy/);
  }
  await check(target, JSON.stringify({ currentVersion: target, phase: "verifying", target }));
  await check(current, JSON.stringify({ currentVersion: current, phase: "restoring", target }));
  await check(current, JSON.stringify({ currentVersion: current, updateAvailable: false }));
});

test("rollback validation failure is recovery-required", async () => {
  const result = await runTransaction({
    current: "1.0.0",
    target: "1.1.0",
    prepare: async () => {},
    waitForIdle: async () => {},
    standaloneBusy: async () => false,
    apply: async () => { throw new Error("install failed"); },
    validate: async () => { throw new Error("health failed"); },
    rollback: async () => {},
    writeStatus: async () => {},
  });
  assert.equal(result.result, "recovery-required");
  assert.match(result.error, /health failed/);
});

test("every material post-mutation boundary restores the previous certified release", async () => {
  for (const boundary of ["package-reconciliation", "config-migration", "pi-web-integration", "pi-8782-backport", "native-mcp", "goal", "background", "subagents", "reasoning", "session-communication", "extension-replacement", "restart-health", "target-validation"]) {
    let restored = false;
    const result = await runTransaction({
      current: "1.0.0",
      target: "1.1.0",
      prepare: async () => {},
      waitForIdle: async () => {},
      standaloneBusy: async () => false,
      apply: async () => { throw new Error(`injected:${boundary}`); },
      validate: async () => {},
      rollback: async (version) => { restored = version === "1.0.0"; },
      writeStatus: async () => {},
    });
    assert.equal(result.result, "rolled-back", boundary);
    assert.equal(restored, true, boundary);
  }
});
test("idle requires both subagents and main or background sessions to settle", async () => {
  const states = [
    { runningSessionIds: [], subagentsActiveSessionIds: ["child"] },
    { runningSessionIds: ["background"], subagentsActiveSessionIds: [] },
    { runningSessionIds: [], subagentsActiveSessionIds: [] },
  ];
  await piWebIdle({
    fetch: async () => ({ ok: true, json: async () => states.shift() }),
    delay: async () => {},
    listPiWebProcesses: () => [{ pid: 10 }],
  });
  assert.equal(states.length, 0);
  for (const subagentsActiveSessionIds of [undefined, null, false, "busy"]) {
    await assert.rejects(piWebIdle({
      fetch: async () => ({ ok: true, json: async () => ({ runningSessionIds: [], subagentsActiveSessionIds }) }),
      listPiWebProcesses: () => [],
    }), /invalid activity response/);
  }
  await piWebIdle({
    legacy: true,
    fetch: async () => ({ ok: true, json: async () => ({ runningSessionIds: [] }) }),
  });
});

function packageFixture(t, seed = () => {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui-package-recovery-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, ".pi", "agent", "npm", "node_modules");
  const goal = path.join(root, "@narumitw", "pi-goal");
  const mcp = path.join(root, "pi-mcp-adapter");
  const snapshot = path.join(home, "backup");
  const run = (command) => spawnSync(process.execPath, [updaterModulePath, command, snapshot], {
    encoding: "utf8", windowsHide: true, env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  const files = [
    [path.join(goal, "package.json"), '{"name":"@narumitw/pi-goal","version":"0.58.2"}'],
    [path.join(mcp, "package.json"), '{"name":"pi-mcp-adapter","version":"7.0.1"}'],
    [path.join(mcp, "index.ts"), "original MCP"],
    [path.join(goal, "dist", "index.ts"), "original goal"],
    [path.join(goal, "dist", "chunks", "chunk-A.ts"), "function formatStatus(goal, automaticTurnLimit"],
    [path.join(goal, "dist", "chunks", "chunk-B.ts"), "  completionSummary: { enabled: true },"],
    [path.join(goal, "dist", "chunks", "chunk-B.ts.pui-original"), "original settings"],
    [path.join(goal, "dist", "index.ts.pui.json"), "manifest"],
    [path.join(goal, "dist", "index.ts.pui-original"), "backup"],
  ];
  for (const [file, value] of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  }
  seed(home);
  const result = run("snapshot-packages");
  assert.equal(result.status, 0, result.stderr);
  return { files, snapshot, run };
}

test("migration rejects sensitive and linked configs before either snapshot can persist them", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui-guard-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const native = path.join(home, ".pi", "agent", "mcp.json");
  const settings = path.join(home, ".pi", "agent", "settings.json");
  fs.mkdirSync(path.dirname(native), { recursive: true });
  fs.writeFileSync(settings, "{}");
  const check = () => {
    const outer = path.join(home, "outer");
    const staged = path.join(home, "staged");
    assert.throws(() => backupConfigFiles({ configPaths: { piSettings: settings, mcpNative: native,
      mcpShared: path.join(home, ".config", "mcp", "mcp.json") } }, outer), /Refusing/);
    assert.equal(fs.existsSync(outer) && fs.readdirSync(outer).length > 0, false);
    const result = spawnSync(process.execPath, [updaterModulePath, "snapshot-packages", staged], {
      env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: "utf8", windowsHide: true,
    });
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stderr, /fixture-value/);
    assert.equal(fs.existsSync(staged) && fs.readdirSync(staged).length > 0, false);
  };
  fs.writeFileSync(native, JSON.stringify({ mcpServers: { other: { env: { GITHUB_TOKEN: "fixture-value" } } } }));
  check();
  fs.unlinkSync(native);
  fs.linkSync(settings, native);
  check();
  fs.unlinkSync(native);
  const linked = path.join(home, ".config");
  fs.symlinkSync(path.join(home, ".pi"), linked, process.platform === "win32" ? "junction" : "dir");
  check();
});

test("rollback restores verified backup over credential-bearing live file while still refusing symlinks", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui-restore-guard-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const native = path.join(home, ".pi", "agent", "mcp.json");
  fs.mkdirSync(path.dirname(native), { recursive: true });
  fs.writeFileSync(native, JSON.stringify({ mcpServers: {} }));
  const backups = backupConfigFiles({ configPaths: { mcpNative: native } }, path.join(home, "backups"));
  fs.writeFileSync(native, JSON.stringify({ mcpServers: { exa: { headers: { "x-api-key": "synthetic" } } } }));
  restoreConfigFiles(backups);
  assert.deepEqual(JSON.parse(fs.readFileSync(native, "utf8")), { mcpServers: {} });
  const other = path.join(home, "other.json");
  fs.writeFileSync(other, "{}");
  fs.unlinkSync(native);
  fs.linkSync(other, native);
  assert.throws(() => restoreConfigFiles(backups), /Refusing linked/);
});

test("staged migration guard restores existing configs and removes newly created native MCP", (t) => {
  let native, shared, settings;
  const { run } = packageFixture(t, home => {
    native = path.join(home, ".pi", "agent", "mcp.json");
    shared = path.join(home, ".config", "mcp", "mcp.json");
    settings = path.join(home, ".pi", "agent", "settings.json");
    fs.mkdirSync(path.dirname(shared), { recursive: true });
    fs.writeFileSync(shared, "original shared");
    fs.writeFileSync(settings, "original settings");
  });
  for (const file of [native, shared, settings]) fs.writeFileSync(file, "changed");
  const restored = run("restore-packages");
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(fs.existsSync(native), false);
  assert.equal(fs.readFileSync(shared, "utf8"), "original shared");
  assert.equal(fs.readFileSync(settings, "utf8"), "original settings");
});

test("staged rollback recovers goal and MCP files including sidecars and skips replaced packages", (t) => {
  const { files, run } = packageFixture(t);
  for (const [file] of files.slice(2)) fs.writeFileSync(file, "failed update");
  const introduced = files[4][0] + ".pui-original";
  fs.writeFileSync(introduced, "new");
  const restored = run("restore-packages");
  assert.equal(restored.status, 0, restored.stderr);
  for (const [file, expected] of files) assert.equal(fs.readFileSync(file, "utf8"), expected);
  assert.equal(fs.existsSync(introduced), false);
  fs.writeFileSync(files[1][0], '{"name":"pi-mcp-adapter","version":"8.0.0"}');
  fs.writeFileSync(files[2][0], "other version");
  assert.equal(run("restore-packages").status, 0);
  assert.equal(fs.readFileSync(files[2][0], "utf8"), "other version");
});

test("package recovery rejects tampered snapshot before replay", (t) => {
  const { files, run, snapshot } = packageFixture(t);
  const target = path.join(snapshot, "packages.json");
  const entries = JSON.parse(fs.readFileSync(target, "utf8"));
  entries[0].files[0].name = "../unrelated.ts";
  fs.writeFileSync(target, JSON.stringify(entries));
  fs.writeFileSync(path.join(snapshot, "packages.sha256"), require("node:crypto").createHash("sha256").update(JSON.stringify(entries)).digest("hex"));
  fs.writeFileSync(files[2][0], "unchanged");
  assert.notEqual(run("restore-packages").status, 0);
  assert.equal(fs.readFileSync(files[2][0], "utf8"), "unchanged");
});

test("package recovery detects a truncated inventory and reports recovery-required", async (t) => {
  const { files, run, snapshot } = packageFixture(t);
  const target = path.join(snapshot, "packages.json");
  const result = await runTransaction({
    current: "1.3.6", target: "1.4.0",
    waitForIdle: async () => {}, standaloneBusy: async () => false,
    apply: async () => {
      fs.writeFileSync(files[2][0], "incomplete");
      const entries = JSON.parse(fs.readFileSync(target, "utf8"));
      entries[1].files.pop();
      fs.writeFileSync(target, JSON.stringify(entries));
      throw new Error("injected:native-mcp");
    },
    rollback: async () => {
      const replay = run("restore-packages");
      if (replay.status) throw new Error(replay.stderr);
    },
    validate: async () => {},
  });
  assert.equal(result.result, "recovery-required");
  assert.match(result.error, /snapshot integrity/);
  assert.equal(result.updateError, "injected:native-mcp");
});

test("only an explicit first-stage idle deferral avoids rollback", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-idle-defer-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const busy = "active Pi Web sessions appeared; update deferred without stopping them";
  const rejected = "PUI update aborted before mutation";
  const standalone = "standalone Pi became active; update deferred without stopping it";
  for (const [canDefer, message, code, aborted, logFailure] of [
    [true, busy, 75, true], [false, busy, 75, false], [true, "after stop", 75, false],
    [true, rejected, 76, true], [false, rejected, 76, false], [true, "after stop", 76, false],
    [true, rejected, 75, false], [true, busy, 76, false],
    [true, standalone, 75, true], [false, standalone, 75, false],
    [true, "standalone Pi became active; update deferred", 75, false],
    [true, busy, 75, true, true], [true, rejected, 76, true, true],
    [true, "after stop", 76, false, true],
  ]) {
    fs.writeFileSync(path.join(root, "update.sh"), `echo 'snapshot failed' >&2\necho '${message}' >&2\nexit ${code}\n`);
    fs.writeFileSync(path.join(root, "update.ps1"), `Write-Host 'snapshot failed'\nWrite-Host '${message}'\nexit ${code}\n`);
    const events = [];
    const run = runTransaction({
      current: "1.3.6", target: "1.4.0", waitForIdle: async () => {}, standaloneBusy: async () => false,
      apply: () => runScript(root, [], { canDefer, logFile: logFailure ? root : path.join(root, "test.log") }),
      rollback: async () => events.push("rollback"), validate: async () => events.push("validate"),
      writeStatus: async (state) => { if (state.result) events.push(state.result); },
    });
    if (aborted) {
      if (logFailure) await assert.rejects(run, /EISDIR|EPERM|EACCES/);
      else await assert.rejects(run, code === 75 ? /deferred/ : /snapshot failed.*aborted before mutation/);
      assert.deepEqual(events, ["aborted"]);
    } else {
      await run;
      assert.deepEqual(events, ["rollback", "validate", "rolled-back"]);
    }
  }
});

test("rollback refuses healthy old identity with wrong installed package versions", async (t) => {
  const { files } = packageFixture(t);
  const modules = path.dirname(path.dirname(files[1][0]));
  const stack = structuredClone(require("../stack.json"));
  const globalRoot = path.join(modules, "global");
  for (const [key, pkg] of Object.entries(stack.upstream)) {
    if (key === "browserAutomation" || key === "fuzzyFileFinder") continue;
    const root = ["agentRuntime", "gui"].includes(key) ? globalRoot : modules;
    const dir = path.join(root, pkg.npm);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: pkg.npm, version: pkg.version }));
  }
  const validate = () => require(updaterModulePath).validatePackageVersions(stack, globalRoot, modules);
  const recover = (version = "1.4.0") => rollbackScriptWithRecovery({
    version, runScript: () => { throw new Error("old VBS restart failed"); },
    ensurePiWebRunning: async () => {}, validateInstalled: async () => {}, validatePackages: validate,
  });
  await recover();
  await assert.rejects(rollbackScriptWithRecovery({
    version: "1.4.0", runScript: () => { throw new Error("npm failed"); },
    ensurePiWebRunning: async () => {}, validateInstalled: async () => {}, validatePackages: validate,
  }), /npm failed/);
  const goal = fs.readFileSync(files[0][0]);
  fs.writeFileSync(files[0][0], '{"name":"@narumitw/pi-goal","version":"0.0.0"}');
  await assert.rejects(recover(), /pi-goal/);
  fs.writeFileSync(files[0][0], goal);
  // Historical compositions still certify their adapter even when the target has retired it.
  stack.upstream.mcpAdapter = { npm: "pi-mcp-adapter", version: "2.29.0" };
  stack.piPackages.push("npm:pi-mcp-adapter@2.29.0");
  await assert.rejects(recover("1.3.6"), /pi-mcp-adapter/);
  fs.writeFileSync(files[1][0], '{"name":"pi-mcp-adapter","version":"2.29.0"}');
  await recover("1.3.6");
  stack.retiredPiPackages = stack.retiredPiPackages.filter(spec => spec !== "npm:pi-fff");
  await assert.rejects(recover("1.3.6"), /pi-fff/);
});

test("runScript does not hang when a staged script spawns a detached child", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-script-detached-"));
  const pidFile = path.join(root, "detached.pid");
  const logFile = path.join(root, "update.log");
  t.after(() => {
    try {
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
        if (Number.isInteger(pid) && pid > 0) process.kill(pid);
      }
    } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  });
  const spawner = path.join(root, "spawn-detached.js");
  fs.writeFileSync(spawner, [
    'const fs = require("node:fs");',
    'const { spawn } = require("node:child_process");',
    'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { detached: true, stdio: "ignore", windowsHide: true });',
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
    "child.unref();",
  ].join("\n"));
  fs.writeFileSync(path.join(root, "update.ps1"), `& ${JSON.stringify(process.execPath)} ${JSON.stringify(spawner)}\nWrite-Output 'staged script completed'\nexit 0\n`);
  fs.writeFileSync(path.join(root, "update.sh"), `#!/usr/bin/env bash\n${JSON.stringify(process.execPath)} ${JSON.stringify(spawner)}\necho 'staged script completed'\nexit 0\n`);
  fs.chmodSync(path.join(root, "update.sh"), 0o755);
  const started = Date.now();
  runScript(root, [], { logFile, label: "detached-child" });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 6000, `runScript waited ${elapsed}ms for detached child`);
  assert.match(fs.readFileSync(logFile, "utf8"), /detached-child[\s\S]*staged script completed/);
});

test("applyTarget and reapplyLocal publish preparing status before staging begins", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui-preparing-status-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const extensionRoot = path.join(home, ".pi", "agent", "extensions", "pui-update");
  fs.mkdirSync(extensionRoot, { recursive: true });
  const hashes = {};
  for (const name of ["index.ts", "updater.js", "pui-release.js", "pui-config.js"]) {
    const file = path.join(extensionRoot, name);
    fs.writeFileSync(file, name === "updater.js" ? "module.exports = {};" : `// ${name}`);
    hashes[name] = require("node:crypto").createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  }
  const manifest = certifiedManifest(extensionRoot, hashes);
  fs.writeFileSync(path.join(extensionRoot, "manifest.json"), JSON.stringify(manifest));
  const child = runUpdaterChild(home, `
    const fs = require("node:fs");
    let duringApply = null;
    let duringReapply = null;
    globalThis.fetch = async () => {
      const current = fs.existsSync(updater.STATUS_FILE) ? JSON.parse(fs.readFileSync(updater.STATUS_FILE, "utf8")) : null;
      if (!duringApply) duringApply = current;
      else duringReapply = current;
      throw new Error("offline staging error");
    };
    (async () => {
      await updater.applyTarget("9.9.9").catch(() => {});
      const afterApply = fs.existsSync(updater.STATUS_FILE) ? JSON.parse(fs.readFileSync(updater.STATUS_FILE, "utf8")) : null;
      if (fs.existsSync(updater.STATUS_FILE)) fs.unlinkSync(updater.STATUS_FILE);
      await updater.reapplyLocal(${JSON.stringify(repoRoot)}, ${JSON.stringify(manifest)}).catch(() => {});
      const afterReapply = fs.existsSync(updater.STATUS_FILE) ? JSON.parse(fs.readFileSync(updater.STATUS_FILE, "utf8")) : null;
      process.stdout.write(JSON.stringify({ duringApply, afterApply, duringReapply, afterReapply }));
    })();
  `);
  assert.equal(child.duringApply?.phase, "preparing");
  assert.equal(child.duringApply?.target, "9.9.9");
  assert.equal(child.duringApply?.result, null);
  assert.equal(child.afterApply?.phase, "failed");
  assert.equal(child.afterApply?.result, "aborted");
  assert.equal(child.duringReapply?.phase, "preparing");
  assert.equal(child.duringReapply?.target, "1.0.0");
  assert.equal(child.duringReapply?.result, null);
  assert.equal(child.afterReapply?.phase, "failed");
  assert.equal(child.afterReapply?.result, "aborted");
});

test("CLI apply and manual exit code returns 1 on rolled-back and recovery-required", (t) => {
  const { updateExitCode } = require(updaterModulePath);
  assert.equal(typeof updateExitCode, "function");
  assert.equal(updateExitCode({ result: "success" }), 0);
  assert.equal(updateExitCode({ result: "bootstrap" }), 0);
  const errors = [];
  const origError = console.error;
  console.error = (...args) => errors.push(args.join(" "));
  t.after(() => { console.error = origError; });
  assert.equal(updateExitCode({ result: "rolled-back", error: "validation failed" }), 1);
  assert.equal(updateExitCode({ result: "recovery-required", error: "rollback failed" }), 1);
  assert.equal(updateExitCode(null), 1);
  assert.match(errors[0], /rolled-back.*validation failed/);
  assert.match(errors[1], /recovery-required.*rollback failed/);
});

test("writeStatus writes atomically via rename and cleans up temp files", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui-atomic-status-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const child = runUpdaterChild(home, `
    const fs = require("node:fs");
    const path = require("node:path");
    const renames = [];
    const origRename = fs.renameSync;
    fs.renameSync = (src, dest) => {
      renames.push([path.dirname(src) === path.dirname(dest), path.basename(dest)]);
      return origRename(src, dest);
    };
    updater.writeStatus({ phase: "installing", result: null });
    const tmpLeftovers = fs.readdirSync(path.dirname(updater.STATUS_FILE)).filter((name) => name.endsWith(".tmp"));
    const stateLeftovers = fs.readdirSync(updater.UPDATE_STATE_DIR).filter((name) => name.endsWith(".tmp"));
    fs.renameSync = () => { throw new Error("injected rename failure"); };
    let failed = false;
    try { updater.writeStatus({ phase: "verifying", result: null }); } catch { failed = true; }
    const afterFailLeftovers = fs.readdirSync(path.dirname(updater.STATUS_FILE)).filter((name) => name.endsWith(".tmp"));
    process.stdout.write(JSON.stringify({ renames, tmpLeftovers, stateLeftovers, failed, afterFailLeftovers }));
  `);
  assert.deepEqual(child.renames, [
    [true, "pui-update-status.json"],
    [true, "last-status.json"],
  ]);
  assert.deepEqual(child.tmpLeftovers, []);
  assert.deepEqual(child.stateLeftovers, []);
  assert.equal(child.failed, true);
  assert.deepEqual(child.afterFailLeftovers, []);
});

test("spawnDetached attaches an error listener and throws when spawn fails without a PID", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui-spawn-detached-fail-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const child = runUpdaterChild(home, `
    const cp = require("node:child_process");
    const path = require("node:path");
    const origSpawn = cp.spawn;
    cp.spawn = () => origSpawn(path.join(os.tmpdir(), "missing-pui-worker.exe"));
    const file = ${JSON.stringify(updaterModulePath)};
    delete require.cache[file];
    const worker = require(file);
    let message = "";
    try { worker.spawnDetached("1.5.0"); }
    catch (error) { message = error.message; }
    process.once("beforeExit", () => {
      process.stdout.write(JSON.stringify({ message }));
    });
  `);
  assert.match(child.message, /Could not launch PUI update worker/);
});

test("detached restart and quit workers write failed status when lock acquisition fails", { skip: !["win32", "darwin"].includes(process.platform) }, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui-lock-fail-worker-"));
  const temporary = path.join(home, "tmp");
  fs.mkdirSync(temporary, { recursive: true });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const lockFile = path.join(temporary, "pui-update.lock");
  const statusFile = path.join(temporary, "pui-update-status.json");
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, id: "active-other", purpose: "apply" }));
  for (const cmd of ["restart", "quit"]) {
    fs.writeFileSync(statusFile, JSON.stringify({ id: "bridge-req", phase: cmd === "restart" ? "restarting" : "quitting", result: null, at: Date.now() }));
    const res = spawnSync(process.execPath, [updaterModulePath, cmd], {
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: temporary, TEMP: temporary, TMP: temporary },
    });
    assert.equal(res.status, 1, `${cmd} should exit 1 when lock is held`);
    const status = JSON.parse(fs.readFileSync(statusFile, "utf8"));
    assert.equal(status.phase, "failed");
    assert.equal(status.result, "failed");
    assert.match(status.error || "", /already in progress/);
  }
});

test("cancelGateFile validates transaction IDs against path traversal and stays in tmpdir", () => {
  const { cancelGateFile } = require(updaterModulePath);
  assert.equal(typeof cancelGateFile, "function");
  for (const bad of ["", ".", "..", "../escape", "a/b", "a\\b", "id with spaces", null, 123]) {
    assert.throws(() => cancelGateFile(bad), /invalid.*transaction/i);
  }
  const gate = cancelGateFile("1700000000000-4242");
  assert.equal(path.dirname(gate), os.tmpdir());
  assert.match(path.basename(gate), /1700000000000-4242/);
});

test("runTransaction publishes cancellable true for preparing/waiting and false for installing/verifying/restoring", async (t) => {
  const { cancelGateFile } = require(updaterModulePath);
  const successStatuses = [];
  const successId = `tx-cancellable-ok-${process.pid}-${Date.now()}`;
  const successGate = cancelGateFile(successId);
  t.after(() => { try { fs.unlinkSync(successGate); } catch {} });

  await runTransaction({
    current: "1.0.0",
    target: "1.1.0",
    cancelGateFile: successGate,
    prepare: async () => {},
    waitForIdle: async () => {},
    standaloneBusy: async () => false,
    apply: async () => {},
    validate: async () => {},
    rollback: async () => {},
    writeStatus: async (s) => successStatuses.push(s),
  });

  const byPhase = (list, phase) => list.find((s) => s.phase === phase);
  assert.equal(byPhase(successStatuses, "preparing")?.cancellable, true);
  assert.equal(byPhase(successStatuses, "waiting")?.cancellable, true);
  assert.equal(byPhase(successStatuses, "installing")?.cancellable, false);
  assert.equal(byPhase(successStatuses, "verifying")?.cancellable, false);

  const rollbackStatuses = [];
  const rollbackId = `tx-cancellable-rb-${process.pid}-${Date.now()}`;
  const rollbackGate = cancelGateFile(rollbackId);
  t.after(() => { try { fs.unlinkSync(rollbackGate); } catch {} });

  const rbResult = await runTransaction({
    current: "1.0.0",
    target: "1.1.0",
    cancelGateFile: rollbackGate,
    prepare: async () => {},
    waitForIdle: async () => {},
    standaloneBusy: async () => false,
    apply: async () => { throw new Error("apply failed"); },
    validate: async () => {},
    rollback: async () => {},
    writeStatus: async (s) => rollbackStatuses.push(s),
  });
  assert.equal(rbResult.result, "rolled-back");
  assert.equal(byPhase(rollbackStatuses, "preparing")?.cancellable, true);
  assert.equal(byPhase(rollbackStatuses, "waiting")?.cancellable, true);
  assert.equal(byPhase(rollbackStatuses, "installing")?.cancellable, false);
  assert.equal(byPhase(rollbackStatuses, "restoring")?.cancellable, false);
});

test("cancelling during preparing or waiting aborts without mutating and records cancelled aborted status", async (t) => {
  const { cancelGateFile, requestCancel } = require(updaterModulePath);

  for (const cancelDuring of ["preparing", "waiting-idle", "waiting-standalone"]) {
    const txId = `tx-cancel-${cancelDuring}-${process.pid}-${Date.now()}`;
    const gate = cancelGateFile(txId);
    t.after(() => { try { fs.unlinkSync(gate); } catch {} });
    const statuses = [];
    let applied = false;
    let rolledBack = false;

    await assert.rejects(
      runTransaction({
        current: "1.0.0",
        target: "1.1.0",
        cancelGateFile: gate,
        busyDelayMs: 0,
        prepare: async () => {
          if (cancelDuring === "preparing") requestCancel(txId);
        },
        waitForIdle: async () => {
          if (cancelDuring === "waiting-idle") {
            let polls = 0;
            await piWebIdle({
              cancelGateFile: gate,
              delay: async () => {
                if (polls === 1) requestCancel(txId);
              },
              fetch: async () => {
                polls += 1;
                return { ok: true, json: async () => ({ runningSessionIds: ["s1"], subagentsActiveSessionIds: [] }) };
              },
            });
          }
        },
        standaloneBusy: async () => {
          if (cancelDuring === "waiting-standalone") {
            requestCancel(txId);
            return true;
          }
          return false;
        },
        apply: async () => { applied = true; },
        validate: async () => {},
        rollback: async () => { rolledBack = true; },
        writeStatus: async (s) => statuses.push(s),
      }),
      /Update cancelled/,
    );

    assert.equal(applied, false, `${cancelDuring} must not mutate`);
    assert.equal(rolledBack, false, `${cancelDuring} must not roll back`);
    assert.equal(statuses.some((s) => s.phase === "installing"), false, `${cancelDuring} must not enter installing`);
    const last = statuses[statuses.length - 1];
    assert.deepEqual(last, {
      target: "1.1.0",
      phase: "failed",
      result: "aborted",
      cancelled: true,
      error: "Update cancelled",
    });
  }
});

test("cancel attempt racing after commit fails and does not interrupt installation", async (t) => {
  const { cancelGateFile, requestCancel } = require(updaterModulePath);
  const txId = `tx-race-commit-${process.pid}-${Date.now()}`;
  const gate = cancelGateFile(txId);
  t.after(() => { try { fs.unlinkSync(gate); } catch {} });

  let applied = false;
  let lateCancelError = null;
  const result = await runTransaction({
    current: "1.0.0",
    target: "1.1.0",
    cancelGateFile: gate,
    waitForIdle: async () => {},
    standaloneBusy: async () => false,
    apply: async () => {
      assert.equal(fs.readFileSync(gate, "utf8").trim(), "commit");
      try { requestCancel(txId); } catch (err) { lateCancelError = err; }
      applied = true;
    },
    validate: async () => {},
    rollback: async () => {},
    writeStatus: async () => {},
  });

  assert.equal(applied, true);
  assert.equal(result.result, "success");
  assert.ok(lateCancelError, "requestCancel after commit must fail");
  assert.match(lateCancelError.message, /can no longer be cancelled/i);
  assert.equal(fs.readFileSync(gate, "utf8").trim(), "commit");
});

test("applyTarget checks cancel gate during preparing and cleans up gate file in finally", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui-apply-cancel-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const extensionRoot = path.join(home, ".pi", "agent", "extensions", "pui-update");
  fs.mkdirSync(extensionRoot, { recursive: true });
  const files = {};
  for (const name of ["index.ts", "updater.js", "pui-release.js", "pui-config.js"]) {
    const file = path.join(extensionRoot, name);
    fs.writeFileSync(file, `// ${name}`);
    files[name] = require("node:crypto").createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  }
  const core = { owner: "PUI", schemaVersion: 1, puiVersion: "1.0.0", managed: {}, files };
  const manifest = { ...core, identityHash: require("node:crypto").createHash("sha256").update(JSON.stringify(core)).digest("hex") };
  fs.writeFileSync(path.join(extensionRoot, "manifest.json"), JSON.stringify(manifest));

  const child = runUpdaterChild(home, `
    const fs = require("node:fs");
    let txId = null;
    let gateFile = null;
    globalThis.fetch = async () => {
      const current = JSON.parse(fs.readFileSync(updater.STATUS_FILE, "utf8"));
      txId = current.id;
      gateFile = updater.cancelGateFile(txId);
      updater.requestCancel(txId);
      return { ok: true, json: async () => ({ tag_name: "v9.9.9", draft: false, prerelease: false }), arrayBuffer: async () => new ArrayBuffer(0) };
    };
    (async () => {
      let errMsg = "";
      try { await updater.applyTarget("9.9.9"); } catch (e) { errMsg = e.message; }
      const finalStatus = JSON.parse(fs.readFileSync(updater.STATUS_FILE, "utf8"));
      const gateExistsAfter = gateFile ? fs.existsSync(gateFile) : null;
      process.stdout.write(JSON.stringify({ errMsg, finalStatus, gateExistsAfter }));
    })();
  `);
  assert.match(child.errMsg, /Update cancelled/);
  assert.equal(child.finalStatus.phase, "failed");
  assert.equal(child.finalStatus.result, "aborted");
  assert.equal(child.finalStatus.cancelled, true);
  assert.equal(child.finalStatus.error, "Update cancelled");
  assert.equal(child.gateExistsAfter, false, "cancel gate file must be cleaned up in finally");
});
