const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");

const repoRoot = path.resolve(__dirname, "..");
const {
  compareVersions,
  effectiveStack,
  managedComposition,
  loadRelease,
  resolveUpgradeRoute,
  validateRelease,
} = require(path.join(repoRoot, "lib", "pui-release.js"));

test("the repository release pins every managed direct component", () => {
  const release = loadRelease(repoRoot);
  assert.deepEqual(validateRelease(release), []);
  assert.equal(release.version, "1.5.3");
  assert.equal(release.stack.reasoningSummaryPatch.revision, 27, "Pi must serialize shell and mutation batches");
  assert.equal(release.stack.backgroundTasksPromptPatch.revision, 8, "Background tasks must support session-local cancellation");
  assert.equal(release.stack.sessionCommunicationPatch.revision, 4, "Pi Web must prepare MCP for goal prompts");
  assert.deepEqual(release.stack.skillLoaderExtension, {
    schemaVersion: 1,
    target: "~/.pi/agent/extensions/pui-skill-loader",
    files: ["core.ts", "index.ts", "package.json", "pui-extension-transaction.cjs"],
    manifest: "manifest.json",
  });
  assert.deepEqual(release.stack.reasoningSummaryExtension, {
    schemaVersion: 1,
    target: "~/.pi/agent/extensions/pui-reasoning-summary",
    files: ["core.ts", "index.ts", "package.json"],
    manifest: "manifest.json",
  });
  assert.deepEqual(release.stack.sessionTitleExtension, {
    schemaVersion: 1,
    target: "~/.pi/agent/extensions/pui-session-title",
    files: ["core.ts", "index.ts", "package.json"],
    manifest: "manifest.json",
  });
  assert.deepEqual(release.stack.sessionTitles, { schemaVersion: 1, models: [] });
  assert.deepEqual(release.stack.sessionCommunicationExtension, {
    schemaVersion: 1,
    target: "~/.pi/agent/extensions/pui-session-communication",
    files: ["core.ts", "index.ts", "package.json"],
    manifest: "manifest.json",
  });
  assert.deepEqual(release.stack.modelCatalogExtension, {
    schemaVersion: 1,
    target: "~/.pi/agent/extensions/pui-model-catalog",
    files: ["core.ts", "index.ts", "package.json", "resolver.ts"],
    manifest: "manifest.json",
  });
  assert.deepEqual(release.stack.modelPolicyExtension, {
    schemaVersion: 1,
    target: "~/.pi/agent/extensions/pui-model-policy",
    files: ["core.ts", "index.ts", "package.json"],
    manifest: "manifest.json",
  });
  assert.equal(Object.hasOwn(release.stack, "modelPolicy"), false, "optional model policy must not ship a generated config");
  assert.equal(release.stack.configPaths.puiModelPolicy, "~/.config/pui/model-policy.json");
  assert.deepEqual(release.stack.sessionCommunicationPatch, {
    schemaVersion: 1,
    revision: 4,
    piWebPackage: "@agegr/pi-web",
    piWebVersion: "0.22.2",
    chunk: ".next/server/chunks/6429.js",
    sidecar: ".next/server/pui-session-broker.cjs",
    backupSuffix: ".pui-session-original",
    manifest: ".next/server/.pui-session-communication.json",
  });
  assert.deepEqual(release.stack.reasoningSummaries.modelModes, {});
  for (const spec of Object.values(release.managed)) {
    assert.match(spec, /@\d+\.\d+\.\d+$/);
    assert.doesNotMatch(spec, /@latest$/);
  }
});

test("v1.5.0 requires an exact WebView2 SDK pin and a positive desktop revision", () => {
  const release = loadRelease(repoRoot);
  release.version = "1.5.0";
  for (const [field, invalid] of [
    ["revision", [undefined, 0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]],
    ["sdkVersion", [undefined, "latest", "1.0.0", "1.0.1.2-beta", ["1.0.1.2"]]],
    ["sdkSha256", [undefined, "a".repeat(63), "x".repeat(64), ["a".repeat(64)]]],
  ]) {
    for (const value of invalid) {
      const changed = structuredClone(release);
      changed.stack.desktop[field] = value;
      assert.ok(validateRelease(changed).some(error => error.includes("desktop." + field)), field);
    }
  }
  release.stack.desktop.revision++;
  assert.deepEqual(validateRelease(release), []);
  delete release.stack.desktop;
  assert.match(validateRelease(release).join(), /desktop/);
  release.version = "1.4.1";
  assert.deepEqual(validateRelease(release), []);
});

test("separate Mac revisions require catalog builds while historical shared releases stay valid", () => {
  const release = loadRelease(repoRoot);
  release.version = "1.5.1";
  for (const value of [undefined, null, 0, 8, 9.5, "11", 12, Number.MAX_SAFE_INTEGER + 1]) {
    release.stack.desktop.macRevision = value;
    assert.match(validateRelease(release).join(), /desktop.macRevision/);
  }
  delete release.stack.desktop.macRevision;
  assert.match(validateRelease(release).join(), /desktop.macRevision/);
  release.version = "1.5.0";
  release.stack.desktop.revision = 3;
  assert.deepEqual(validateRelease(release), []);
});

test("split desktop releases require the complete published web icon set", () => {
  const { BROWSER_SIZES, PWA_SIZES, MASKABLE_SIZES, APPLE_ICONS } = require("../lib/pui-icons.js");
  const release = loadRelease(repoRoot);
  release.repoRoot = path.join(repoRoot, "tests", "fixtures");
  const errors = validateRelease(release);
  const expected = [
    ...[...BROWSER_SIZES, ...PWA_SIZES].map(size => `icon-${size}.png`),
    ...MASKABLE_SIZES.map(size => `maskable-${size}.png`),
    ...APPLE_ICONS.map(([name]) => name),
  ];
  assert.ok(errors.includes("missing required release file lib/pui-icons.js"));
  const prefix = "missing required release file assets/icons/";
  assert.deepEqual(errors.filter(e => e.startsWith(prefix) && e.endsWith(".png"))
    .map(e => e.slice(prefix.length)).sort(), expected.sort());
  delete release.stack.desktop.macRevision;
  release.stack.desktop.revision = 3;
  release.version = "1.5.0";
  assert.ok(!validateRelease(release).includes(prefix + "maskable-1024.png"));
});

test("Windows and Mac app sources are required only from v1.5.0 onward", () => {
  const release = loadRelease(repoRoot);
  release.repoRoot = path.join(repoRoot, "tests", "fixtures");
  release.version = "1.5.0";
  release.stack.desktop.revision = 7;
  release.stack.desktop.macRevision = 11;
  const missing = validateRelease(release);
  delete release.stack.desktop.macRevision;
  release.stack.desktop.revision = 8;
  const legacy = validateRelease(release);
  for (const file of ["Assets.car", "PUI.icns"]) {
    const error = "missing required release file assets/icons/macos/" + file;
    assert.ok(missing.includes(error), file);
    assert.ok(!legacy.includes(error), file);
  }
  release.version = "1.4.1";
  const historical = validateRelease(release);
  for (const file of [
    "restart.ps1", "lib/pui-windows-runtime.ps1", "lib/pui-app-mode.js", "lib/pui-app-mode.ps1",
    "lib/pui-desktop-build.ps1", "desktop/Pui.cs",
    "restart.sh", "lib/pui-mac-app-mode.js", "lib/pui-mac-build.js", "desktop/Pui.swift", "assets/icons/icon-512.png",
    "desktop/MacIcon.swift", "assets/icons/maskable-512.png",
    ...[16, 24, 32, 48, 64, 128, 256].map(size => `assets/icons/icon-${size}.png`),
  ]) {
    const error = "missing required release file " + file;
    assert.ok(missing.includes(error), file);
    assert.ok(!historical.includes(error), file);
  }
});

test("release validation rejects rolling managed versions", () => {
  const release = loadRelease(repoRoot);
  release.stack.upstream.gui.version = "latest";
  assert.match(validateRelease(release).join("\n"), /gui.*exact version/i);
  const mismatched = loadRelease(repoRoot);
  mismatched.stack.piPackages[0] = "npm:@gotgenes/pi-subagents@99.0.0";
  assert.match(validateRelease(mismatched).join("\n"), /piPackages.*upstream/i);
  const stale = loadRelease(repoRoot);
  stale.stack.backgroundTasksPromptPatch.revision = 7;
  assert.match(validateRelease(stale).join("\n"), /backgroundTasksPromptPatch.revision must be at least 8/);
  const invalidPromptPatch = loadRelease(repoRoot);
  invalidPromptPatch.stack.backgroundTasksPromptPatch.bundle = "other.js";
  assert.match(validateRelease(invalidPromptPatch).join("\n"), /backgroundTasksPromptPatch.*bundle/i);
  const invalidSubagentsPatch = loadRelease(repoRoot);
  invalidSubagentsPatch.stack.subagentsPromptPatch.files = ["other.ts"];
  assert.match(validateRelease(invalidSubagentsPatch).join("\n"), /subagentsPromptPatch.*files/i);
  for (const files of [["src/../../outside.ts"], ["src/tools\\..\\..\\outside.ts"], ["src/tools/agent-tool.ts", "src/tools/agent-tool.ts"]]) {
    const unsafeSubagentsPatch = loadRelease(repoRoot);
    unsafeSubagentsPatch.stack.subagentsPromptPatch.files = files;
    assert.match(validateRelease(unsafeSubagentsPatch).join("\n"), /subagentsPromptPatch.*files/i);
  }
  const invalidSubagentsMapping = loadRelease(repoRoot);
  invalidSubagentsMapping.stack.subagents.modelMappings = { sol: 42 };
  assert.match(validateRelease(invalidSubagentsMapping).join("\n"), /subagents\.modelMappings.*string/i);
  for (const field of ["maxConcurrent", "maxQueued"]) {
    const invalidLimit = loadRelease(repoRoot);
    invalidLimit.stack.subagents[field] = 0;
    assert.match(validateRelease(invalidLimit).join("\n"), new RegExp(`subagents\\.${field}.*positive integer`, "i"));
  }
  for (const modelMappings of [{ " sol ": "luna" }, { Sol: "luna", sol: "terra" }]) {
    const ambiguousMappings = loadRelease(repoRoot);
    ambiguousMappings.stack.subagents.modelMappings = modelMappings;
    assert.match(validateRelease(ambiguousMappings).join("\n"), /subagents\.modelMappings/i);
  }
  const invalidReasoningModes = loadRelease(repoRoot);
  invalidReasoningModes.stack.reasoningSummaries.modelModes["gpt-5.6-sol"] = "verbose";
  assert.match(validateRelease(invalidReasoningModes).join("\n"), /reasoningSummaries\.modelModes/i);
  const invalidReasoningExtension = loadRelease(repoRoot);
  invalidReasoningExtension.stack.reasoningSummaryExtension.files = ["index.ts"];
  assert.match(validateRelease(invalidReasoningExtension).join("\n"), /reasoningSummaryExtension\.files/i);
  const invalidReasoningPath = loadRelease(repoRoot);
  invalidReasoningPath.stack.configPaths.puiReasoningSummaries = "~/.pi/other.json";
  assert.match(validateRelease(invalidReasoningPath).join("\n"), /puiReasoningSummaries/i);
  const invalidTitleModels = loadRelease(repoRoot);
  invalidTitleModels.stack.sessionTitles.models = ["luna", "LUNA"];
  assert.match(validateRelease(invalidTitleModels).join("\n"), /sessionTitles\.models/i);
  const invalidTitleExtension = loadRelease(repoRoot);
  invalidTitleExtension.stack.sessionTitleExtension.target = "~/.pi/agent/extensions/other";
  assert.match(validateRelease(invalidTitleExtension).join("\n"), /sessionTitleExtension/i);
  const invalidTitlePath = loadRelease(repoRoot);
  invalidTitlePath.stack.configPaths.puiSessionTitles = "~/.pi/other.json";
  assert.match(validateRelease(invalidTitlePath).join("\n"), /puiSessionTitles/i);
  const invalidCommunicationExtension = loadRelease(repoRoot);
  invalidCommunicationExtension.stack.sessionCommunicationExtension.target = "~/.pi/agent/extensions/other";
  assert.match(validateRelease(invalidCommunicationExtension).join("\n"), /sessionCommunicationExtension/i);
  const invalidCommunicationPatch = loadRelease(repoRoot);
  invalidCommunicationPatch.stack.sessionCommunicationPatch.piWebVersion = "0.0.0";
  assert.match(validateRelease(invalidCommunicationPatch).join("\n"), /sessionCommunicationPatch/i);
  const invalidModelCatalogExtension = loadRelease(repoRoot);
  invalidModelCatalogExtension.stack.modelCatalogExtension.target = "~/.pi/agent/extensions/other";
  assert.match(validateRelease(invalidModelCatalogExtension).join("\n"), /modelCatalogExtension/i);
  const invalidModelPolicyExtension = loadRelease(repoRoot);
  invalidModelPolicyExtension.stack.modelPolicyExtension.target = "~/.pi/agent/extensions/other";
  assert.match(validateRelease(invalidModelPolicyExtension).join("\n"), /modelPolicyExtension/i);
  const invalidModelPolicyPath = loadRelease(repoRoot);
  invalidModelPolicyPath.stack.configPaths.puiModelPolicy = "~/.pi/other.json";
  assert.match(validateRelease(invalidModelPolicyPath).join("\n"), /puiModelPolicy/i);

  const invalidFooter = loadRelease(repoRoot);
  invalidFooter.stack.mcp.footerStatus = "visible";
  assert.match(validateRelease(invalidFooter).join("\n"), /mcp\.footerStatus/i);
  const invalidSkillLoader = loadRelease(repoRoot);
  invalidSkillLoader.stack.skillLoaderExtension.target = "~/.pi/agent/extensions/other";
  assert.match(validateRelease(invalidSkillLoader).join("\n"), /skillLoaderExtension/i);
});

test("active releases require the Pi #8782 and repository skills helpers and verifiers", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-backport-release-files-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const release = loadRelease(repoRoot);
  release.repoRoot = temp;
  const errors = validateRelease(release).join("\n");
  assert.match(errors, /missing required release file lib\/pui-pi-8782-backport\.js/);
  assert.match(errors, /missing required release file tests\/verify-pi-8782-backport\.js/);
  assert.match(errors, /missing required release file lib\/pui-repository-skills\.js/);
  assert.match(errors, /missing required release file tests\/verify-repository-skills\.js/);
});

test("1.4.0 permits native reasoning defaults while validating explicit modes and keys", () => {
  const release = loadRelease(repoRoot);
  for (const modes of [{}, { "openai/gpt-5.6-sol": "concise" }]) {
    release.stack.reasoningSummaries.modelModes = modes;
    assert.deepEqual(validateRelease(release), []);
  }
  for (const modes of [[], null, { " bad": "auto" }, { "": "detailed" }, { model: "invalid" }]) {
    release.stack.reasoningSummaries.modelModes = modes;
    assert.match(validateRelease(release).join("\n"), /reasoningSummaries\.modelModes/);
  }
});

test("1.4.0 requires native Playwright and retires the adapter without breaking historical releases", () => {
  const release = loadRelease(repoRoot);
  const historical = structuredClone(release);
  assert.equal(Object.hasOwn(release.stack.mcp, "footerStatus"), false);
  const unsafe = structuredClone(release);
  unsafe.stack.mcp.footerStatus = "off";
  assert.match(validateRelease(unsafe).join("\n"), /mcp.footerStatus/);
  historical.version = "1.3.6";
  historical.stack.mcp.footerStatus = "off";
  delete historical.stack.configPaths.mcpNative;
  delete historical.stack.mcp.exposure;
  delete historical.stack.mcp.toolExposure;
  historical.stack.upstream.mcpAdapter = { npm: "pi-mcp-adapter", version: "2.29.0" };
  historical.stack.piPackages.push("npm:pi-mcp-adapter@2.29.0");
  historical.stack.reasoningSummaries.modelModes = {};
  assert.match(validateRelease(historical).join("\n"), /reasoningSummaries\.modelModes/);
  historical.stack.reasoningSummaries.modelModes = {
    "gpt-5.6-sol": "detailed",
    "gpt-5.6-terra": "detailed",
    "gpt-5.6-luna": "detailed",
  };
  assert.deepEqual(validateRelease(historical), []);
  for (const mutate of [
    s => s.upstream.mcpAdapter = historical.stack.upstream.mcpAdapter,
    s => s.retiredPiPackages = [],
    s => s.configPaths.mcpNative = s.configPaths.mcpShared,
    s => s.mcp.exposure = "direct",
    s => s.mcp.args.pop(),
    s => s.mcp.command = "other",
    s => delete s.mcp.toolExposure.browser_click,
    s => s.mcp.toolExposure.browser_other = "direct",
  ]) {
    const changed = structuredClone(release);
    mutate(changed.stack);
    assert.match(validateRelease(changed).join("\n"), /MCP/i);
  }
});

test("release validation permits future prompt revisions with the stable ownership schema", () => {
  const future = loadRelease(repoRoot);
  future.version = "1.2.2";
  future.stack.mcp.footerStatus = "off";
  future.stack.backgroundTasksPromptPatch.revision = 3;
  future.stack.subagentsPromptPatch.revision = 5;
  assert.deepEqual(validateRelease(future), []);
});

test("reasoning-summary ownership starts with v1.2.0", () => {
  const historical = loadRelease(repoRoot);
  historical.version = "1.1.3";
  historical.stack.mcp.footerStatus = "off";
  delete historical.stack.reasoningSummaryPatch;
  assert.deepEqual(validateRelease(historical), []);
});

test("release validation remains compatible with pre-patch historical releases", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-historical-release-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const historical = loadRelease(repoRoot);
  historical.version = "1.1.1";
  historical.repoRoot = temp;
  delete historical.stack.backgroundTasksPromptPatch;
  delete historical.stack.subagentsPromptPatch;
  const historicalFiles = [
    "install.ps1", "install.sh", "update.ps1", "update.sh", "doctor.ps1", "doctor.sh", "uninstall.ps1", "uninstall.sh",
    "lib/pui-updater.js", "lib/pui-update-extension.js", "lib/pui-web-integration.js", "lib/pui-update-bridge.cjs", "lib/pui-goal-patch.js", "lib/pui-native-check.js",
    "extensions/pui-update/index.ts", "assets/pui-update-client.js",
  ];
  for (const file of historicalFiles) {
    const target = path.join(temp, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "fixture");
  }

  assert.deepEqual(validateRelease(historical), []);
});

test("upgrade routes follow explicit checkpoints and reject cycles", async () => {
  const manifests = new Map([
    ["3.0.0", { version: "3.0.0", upgradeVia: "2.0.0" }],
    ["2.0.0", { version: "2.0.0", upgradeVia: "1.5.0" }],
    ["1.5.0", { version: "1.5.0" }],
  ]);
  const route = await resolveUpgradeRoute("1.0.0", "3.0.0", async (version) => manifests.get(version));
  assert.deepEqual(route, ["1.5.0", "2.0.0", "3.0.0"]);

  const alreadyPastCheckpoint = await resolveUpgradeRoute("2.1.0", "3.0.0", async (version) => manifests.get(version));
  assert.deepEqual(alreadyPastCheckpoint, ["3.0.0"]);

  manifests.set("1.5.0", { version: "1.5.0", upgradeVia: "3.0.0" });
  await assert.rejects(
    resolveUpgradeRoute("1.0.0", "3.0.0", async (version) => manifests.get(version)),
    /cycle/i,
  );
});

test("version comparison is monotonic", () => {
  assert.equal(compareVersions("1.0.0", "1.0.1"), -1);
  assert.equal(compareVersions("2.0.0", "1.9.9"), 1);
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
  assert.throws(() => compareVersions("latest", "1.0.0"), /semantic version/i);
});

test("CI validates release metadata and exact managed prompt artifacts", () => {
  const workflow = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "tests.yml"), "utf8");
  const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.match(workflow, /npm run release:validate/);
  assert.match(workflow, /GITHUB_REF_TYPE/);
  assert.match(workflow, /package\.json/);
  assert.equal(packageJson.scripts["release:verify-prompt-patches"], "node tests/verify-prompt-patches.js");
  assert.match(workflow, /npm run release:verify-prompt-patches/);
  assert.equal(fs.existsSync(path.join(repoRoot, "tests", "verify-prompt-patches.js")), true);
  assert.equal(packageJson.scripts["release:verify-reasoning-summary"], "node tests/verify-reasoning-summary.js");
  assert.match(workflow, /npm run release:verify-reasoning-summary/);
  assert.equal(fs.existsSync(path.join(repoRoot, "tests", "verify-reasoning-summary.js")), true);
});

test("v1.3.6 validates the bounded startup catalog refresh configuration", () => {
  const release = loadRelease(repoRoot);
  for (const timeoutMs of [undefined, 0, -1, "30000", Infinity]) {
    const invalid = structuredClone(release);
    invalid.stack.piWeb.modelRefresh.timeoutMs = timeoutMs;
    assert.ok(validateRelease(invalid).some(error => error.includes("piWeb.modelRefresh.timeoutMs")));
  }
});

test("v1.4.0 sees its required pin, but effective packages and installed identity retire FFF", () => {
  const release = loadRelease(repoRoot);
  const { stack } = release;
  assert.equal(stack.upstream.fuzzyFileFinder?.npm, "pi-fff");
  assert.equal(stack.upstream.fuzzyFileFinder.version, "0.1.14");
  assert.equal(stack.piPackages.filter(p => p === "npm:pi-fff@0.1.14").length, 1);
  assert.equal(Object.hasOwn(release.managed, "fuzzyFileFinder"), false);
  const cli = (...args) => require("node:child_process").execFileSync(process.execPath,
    [path.join(repoRoot, "lib/pui-release.js"), "effective", repoRoot, ...args], { encoding: "utf8" });
  const active = JSON.parse(cli());
  assert.deepEqual(active, effectiveStack(stack));
  assert.deepEqual(cli("piPackages").trim().split(/\r?\n/), active.piPackages);
  assert.equal(active.piPackages.some(p => p.includes("pi-fff")), false);
  assert.equal(active.retiredPiPackages.filter(p => p === "npm:pi-fff").length, 1);
  assert.equal(Object.hasOwn(active.upstream, "fuzzyFileFinder"), false);
  assert.deepEqual(managedComposition(active), release.managed);
  for (const mutate of [
    s => delete s.upstream.fuzzyFileFinder,
    s => s.upstream.fuzzyFileFinder.version = "0.1.15",
    s => s.piPackages.push("npm:pi-fff@0.1.14"),
    s => s.retiredPiPackages.push("npm:pi-fff"),
    s => s.retiredPiPackages.push("npm:pi-fff@0.1.14"),
    s => s.retiredPiPackages.push("npm:pi-web-access"),
    s => s.upstream.other = s.upstream.fuzzyFileFinder,
  ]) {
    const modified = structuredClone(release);
    mutate(modified.stack);
    assert.ok(validateRelease(modified).length);
  }
  const malformed = structuredClone(release);
  malformed.version = "1.4.0";
  assert.match(validateRelease(malformed).join("\n"), /pi-fff/);
});

test("1.4.0 certifies the complete Pi 1.x composition and goal policy", () => {
  const release = loadRelease(repoRoot);
  release.stack.retiredPiPackages = release.stack.retiredPiPackages.filter(spec => spec !== "npm:pi-fff");
  assert.match(validateRelease(release).join("\n"), /pi-fff/);
  assert.equal(managedComposition(release.stack).fuzzyFileFinder, "pi-fff@0.1.14");
  release.stack.reasoningSummaryPatch.revision = 26;
  assert.match(validateRelease(release).join("\n"), /reasoningSummaryPatch.revision must be at least 27/);
  release.version = "1.4.1";
  release.stack.reasoningSummaryPatch.revision = 25;
  assert.match(validateRelease(release).join("\n"), /reasoningSummaryPatch.revision must be at least 26/);
  release.stack.reasoningSummaryPatch.revision = 24;
  release.version = "1.4.0";
  delete release.stack.goalReviewPatch;
  assert.deepEqual(validateRelease(release), []);
  assert.equal(release.stack.upstream.agentRuntime.version, "1.10.0");
  assert.equal(release.stack.upstream.gui.version, "0.22.2");
  assert.equal(release.stack.mcp.args[1], "@playwright/mcp@0.0.87");
  for (const [mutate, expected] of [
    [s => delete s.goal, /goal.continuationLimits/],
    [s => s.goal.continuationLimits.noProgressTurns = "3", /goal.continuationLimits/],
    [s => s.goal.continuationLimits.automaticTurns = 25, /goal.continuationLimits/],
    [s => s.piPackages.pop(), /piPackages/],
    [s => s.piPackages[1] = s.piPackages[0], /piPackages/],
    [s => delete s.upstream.accounts, /accounts/],
    [s => s.upstream.agentRuntime.npm = "other", /agentRuntime/],
    [s => s.sessionCommunicationPatch.revision--, /sessionCommunicationPatch/],
    [s => s.reasoningSummaryPatch.revision--, /reasoningSummaryPatch/],
  ]) {
    const modified = structuredClone(release);
    mutate(modified.stack);
    assert.match(validateRelease(modified).join("\n"), expected);
  }
});

test("CI tests the minimum Node and supported LTS releases", () => {
  for (const name of ["integration", "tests"]) {
    const workflow = fs.readFileSync(path.join(repoRoot, ".github", "workflows", name + ".yml"), "utf8");
    assert.match(workflow, /actions\/checkout@v7\.0\.1/);
    assert.match(workflow, /actions\/setup-node@v7\.2\.0/);
    assert.match(workflow, /26\.15\.0/);
    assert.match(workflow, /22\.24\.0/);
    if (name === "tests") {
      assert.ok(workflow.includes(loadRelease(repoRoot).stack.minimumNode));
      assert.match(workflow, /24\.24\.0/);
    }
  }
});

test("web search patch is required and confined to the runtime bundle", () => {
  const release = loadRelease(repoRoot);
  assert.deepEqual(release.stack.webAccessPatch, {
    schemaVersion: 1, revision: 1, packagePath: "node_modules/pi-web-access",
    bundle: "dist/index.js", backupSuffix: ".pui-original", manifestSuffix: ".pui-manifest.json",
  });
  release.stack.webAccessPatch.bundle = "../index.js";
  assert.match(validateRelease(release).join(), /webAccessPatch/);
  delete release.stack.webAccessPatch;
  assert.match(validateRelease(release).join(), /webAccessPatch/);
});

test("1.4.1 requires pinned review sources and ownership metadata", () => {
  const release = loadRelease(repoRoot);
  for (const change of [
    s => delete s.goalReviewPatch,
    s => s.goalReviewPatch.originals["index.ts"] = "not-a-hash",
    s => s.goalReviewPatch.originals["../other.ts"] = "0".repeat(64),
  ]) {
    const changed = structuredClone(release);
    change(changed.stack);
    assert.match(validateRelease(changed).join(), /goalReviewPatch/);
  }
});
