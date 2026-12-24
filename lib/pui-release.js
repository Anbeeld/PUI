#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const VERSION_RE = /^\d+\.\d+\.\d+$/;

// The published v1.5.0 parent validates a four-file Mac bundle after staged
// apply. Reserve a distinct ICNS-only revision so the next update rebuilds it.
const MAC_ICNS_REVISION = 12;
function macUsesCatalog(revision) {
  return revision >= 9 && revision !== MAC_ICNS_REVISION;
}

function parseVersion(version) {
  if (!VERSION_RE.test(version)) throw new Error(`Invalid semantic version: ${version}`);
  return version.split(".").map(Number);
}

function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

// The published 1.4.0 updater requires the original FFF pin before it will
// launch staged apply. Historical stacks without retirement still manage FFF.
function effectiveStack(stack) {
  if (!Array.isArray(stack.retiredPiPackages) || !stack.retiredPiPackages.includes("npm:pi-fff") ||
      stack.upstream?.fuzzyFileFinder?.npm !== "pi-fff" || stack.upstream.fuzzyFileFinder.version !== "0.1.14" ||
      !Array.isArray(stack.piPackages)) return stack;
  const { fuzzyFileFinder, ...upstream } = stack.upstream;
  return { ...stack, upstream, piPackages: stack.piPackages.filter(spec => spec !== "npm:pi-fff@0.1.14") };
}

function managedComposition(stack) {
  const managed = {};
  for (const [name, component] of Object.entries(effectiveStack(stack).upstream || {})) {
    if (typeof component.npm === "string") managed[name] = `${component.npm}@${component.version}`;
  }
  return managed;
}

function loadRelease(repoRoot) {
  const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const stack = JSON.parse(fs.readFileSync(path.join(repoRoot, "stack.json"), "utf8"));
  return {
    repoRoot,
    version: packageJson.version,
    upgradeVia: stack.upgradeVia || null,
    stack,
    managed: managedComposition(stack),
  };
}

function validatePiComposition(stack, version, errors) {
  const limits = stack.goal?.continuationLimits;
  if (limits?.automaticTurns !== null || limits.noProgressTurns !== 3) {
    errors.push("goal.continuationLimits must use null automaticTurns and 3 noProgressTurns");
  }
  const packages = {
    agentRuntime: "@earendil-works/pi-coding-agent",
    gui: "@agegr/pi-web",
    browserAutomation: "@playwright/mcp",
    subagents: "@gotgenes/pi-subagents",
    webAccess: "pi-web-access",
    goal: "@narumitw/pi-goal",
    accounts: "@narumitw/pi-accounts",
    usage: "@narumitw/pi-usage",
    askUserQuestion: "@juicesharp/rpiv-ask-user-question",
    fuzzyFileFinder: "pi-fff",
    backgroundTasks: "@99percentpeople/pi-background-tasks",
  };
  const retired = Array.isArray(stack.retiredPiPackages) ? stack.retiredPiPackages : [];
  if (compareVersions(version, "1.4.1") >= 0) {
    if (new Set(retired).size !== retired.length || retired.some(spec =>
      typeof spec !== "string" || !/^npm:(?:@[\w.-]+\/)?[\w.-]+$/.test(spec))) {
      errors.push("retiredPiPackages must contain unique unversioned npm names");
    }
    if (stack.upstream?.fuzzyFileFinder?.version !== "0.1.14" ||
        !retired.includes("npm:pi-fff")) {
      errors.push("Native search requires retirement of pi-fff with its v1.4.0 compatibility pin");
    }
    for (const entry of Object.values(effectiveStack(stack).upstream || {})) {
      if (retired.includes(`npm:${entry.npm}`)) errors.push(`Active package cannot be retired: ${entry.npm}`);
    }
  } else if (retired.includes("npm:pi-fff")) errors.push("v1.4.0 must manage pi-fff");
  if (Object.values(stack.upstream || {}).some(entry => entry.npm === "pi-mcp-adapter") ||
      !Array.isArray(stack.retiredPiPackages) || !stack.retiredPiPackages.includes("npm:pi-mcp-adapter")) {
    errors.push("Native MCP requires retirement of pi-mcp-adapter");
  }
  const directTools = ["browser_navigate", "browser_snapshot", "browser_click", "browser_type", "browser_wait_for", "browser_take_screenshot"];
  const mcp = stack.mcp;
  const args = ["-y", "@playwright/mcp@" + stack.upstream?.browserAutomation?.version, "--headless", "--browser", "chrome", "--isolated"];
  if (stack.configPaths?.mcpNative !== "~/.pi/agent/mcp.json" || stack.configPaths?.mcpShared !== "~/.config/mcp/mcp.json" ||
      mcp?.serverName !== "playwright" || mcp.command !== "npx" || JSON.stringify(mcp.args) !== JSON.stringify(args) ||
      mcp.exposure !== "deferred" || Object.keys(mcp.toolExposure || {}).length !== directTools.length ||
      !directTools.every(tool => mcp.toolExposure[tool] === "direct")) {
    errors.push("Native MCP requires isolated Playwright, managed config paths and exact tool exposure");
  }
  const extensions = [];
  for (const [key, npm] of Object.entries(packages)) {
    const entry = stack.upstream?.[key];
    if (entry?.npm !== npm) errors.push(`upstream.${key} must target ${npm}`);
    if (!VERSION_RE.test(entry?.version || "")) errors.push(`upstream.${key} must have an exact version`);
    if (!["agentRuntime", "gui", "browserAutomation"].includes(key)) {
      extensions.push(`npm:${npm}@${entry?.version}`);
    }
  }
  if (!Array.isArray(stack.piPackages) || stack.piPackages.length !== extensions.length ||
      !extensions.every(spec => stack.piPackages.includes(spec))) {
    errors.push("piPackages must contain every managed extension exactly once");
  }
  for (const [key, revision] of Object.entries({
    reasoningSummaryPatch: compareVersions(version, "1.5.0") >= 0 ? 27 : compareVersions(version, "1.4.1") >= 0 ? 26 : 24,
    sessionCommunicationPatch: 4,
    subagentsPromptPatch: 20, backgroundTasksPromptPatch: compareVersions(version, "1.4.1") >= 0 ? 8 : 4,
  })) {
    if (!(stack[key]?.revision >= revision)) errors.push(`${key}.revision must be at least ${revision}`);
  }
}

function validateRelease(release) {
  const errors = [];
  if (!VERSION_RE.test(release.version || "")) errors.push("package.json version must be an exact version");
  for (const [name, component] of Object.entries(release.stack.upstream || {})) {
    if (!VERSION_RE.test(component.version || "")) errors.push(`${name} must have an exact version`);
  }
  const piCompositionRequired = VERSION_RE.test(release.version || "") && compareVersions(release.version, "1.4.0") >= 0;
  if (piCompositionRequired) {
    validatePiComposition(release.stack, release.version, errors);
  }
  const desktopRequired = piCompositionRequired && compareVersions(release.version, "1.5.0") >= 0;
  if (desktopRequired) {
    const desktop = release.stack.desktop;
    if (!Number.isSafeInteger(desktop?.revision) || desktop.revision < 1) {
      errors.push("desktop.revision must be a positive integer");
    }
    // Keep the original numeric field for Windows and published validators.
    if (desktop?.macRevision !== undefined || compareVersions(release.version, "1.5.1") >= 0) {
      if (!Number.isSafeInteger(desktop?.macRevision) || !macUsesCatalog(desktop.macRevision)) {
        errors.push("desktop.macRevision must be a catalog revision (9 or higher, excluding 12)");
      }
    }
    if (typeof desktop?.sdkVersion !== "string" || !/^\d+\.\d+\.\d+\.\d+$/.test(desktop.sdkVersion)) {
      errors.push("desktop.sdkVersion must be an exact four-part WebView2 SDK version");
    }
    if (typeof desktop?.sdkSha256 !== "string" || !/^[a-f0-9]{64}$/.test(desktop.sdkSha256)) {
      errors.push("desktop.sdkSha256 must be a lowercase SHA-256 digest");
    }
  }
  for (const spec of Array.isArray(release.stack.piPackages) ? release.stack.piPackages : []) {
    if (typeof spec !== "string") {
      errors.push("piPackages entries must be strings");
      continue;
    }
    if (!/^npm:(?:@[^/]+\/)?[^@]+@\d+\.\d+\.\d+$/.test(spec)) errors.push(`managed Pi package is not exact: ${spec}`);
    const npmName = spec.replace(/^npm:/, "").replace(/@\d+\.\d+\.\d+$/, "");
    const component = Object.values(release.stack.upstream || {}).find((entry) => entry.npm === npmName);
    if (!component || spec !== `npm:${component.npm}@${component.version}`) errors.push(`piPackages entry must match its exact upstream version: ${spec}`);
  }
  const startupRefreshRequired = VERSION_RE.test(release.version || "") && compareVersions(release.version, "1.3.6") >= 0;
  if (startupRefreshRequired && (!Number.isInteger(release.stack.piWeb?.modelRefresh?.timeoutMs) || release.stack.piWeb.modelRefresh.timeoutMs <= 0 || release.stack.piWeb.modelRefresh.timeoutMs > 30000)) {
    errors.push("piWeb.modelRefresh.timeoutMs must be a positive integer no greater than 30000");
  }
  const reasoningSummaryPatchRequired = VERSION_RE.test(release.version || "") && compareVersions(release.version, "1.2.0") >= 0;
  const reasoningSummaryPatch = release.stack.reasoningSummaryPatch;
  if (reasoningSummaryPatchRequired && (!reasoningSummaryPatch || reasoningSummaryPatch.schemaVersion !== 1)) errors.push("reasoningSummaryPatch.schemaVersion must be 1");
  if (reasoningSummaryPatchRequired && (!reasoningSummaryPatch || !Number.isInteger(reasoningSummaryPatch.revision) || reasoningSummaryPatch.revision < 1)) errors.push("reasoningSummaryPatch.revision must be a positive integer");
  if (reasoningSummaryPatchRequired && (!reasoningSummaryPatch || reasoningSummaryPatch.piWebPackage !== "@agegr/pi-web" || reasoningSummaryPatch.piWebVersion !== release.stack.upstream?.gui?.version)) errors.push("reasoningSummaryPatch must target the managed Pi Web package and version");
  if (reasoningSummaryPatchRequired && (!reasoningSummaryPatch || reasoningSummaryPatch.codingAgentPackage !== "@earendil-works/pi-coding-agent" || reasoningSummaryPatch.codingAgentVersion !== release.stack.upstream?.agentRuntime?.version)) errors.push("reasoningSummaryPatch must target the managed Pi runtime and version");
  if (reasoningSummaryPatchRequired && (!reasoningSummaryPatch || reasoningSummaryPatch.aiPackage !== "@earendil-works/pi-ai" || reasoningSummaryPatch.aiVersion !== release.stack.upstream?.agentRuntime?.version)) errors.push("reasoningSummaryPatch must target the managed Pi AI package and version");
  if (reasoningSummaryPatchRequired && (!reasoningSummaryPatch || reasoningSummaryPatch.backupSuffix !== ".pui-reasoning-original" || reasoningSummaryPatch.manifest !== ".pui-reasoning-summary.json")) errors.push("reasoningSummaryPatch ownership metadata is invalid");
  const skillLoaderRequired = VERSION_RE.test(release.version || "") && compareVersions(release.version, "1.3.0") >= 0;
  const skillLoader = release.stack.skillLoaderExtension;
  if (skillLoaderRequired && (!skillLoader || skillLoader.schemaVersion !== 1 ||
      skillLoader.target !== "~/.pi/agent/extensions/pui-skill-loader" || skillLoader.manifest !== "manifest.json" ||
      JSON.stringify(skillLoader.files) !== JSON.stringify(["core.ts", "index.ts", "package.json", "pui-extension-transaction.cjs"]))) {
    errors.push("skillLoaderExtension ownership metadata is invalid");
  }
  const reasoningSummaryExtension = release.stack.reasoningSummaryExtension;
  if (skillLoaderRequired && (!reasoningSummaryExtension || reasoningSummaryExtension.schemaVersion !== 1 ||
      reasoningSummaryExtension.target !== "~/.pi/agent/extensions/pui-reasoning-summary" || reasoningSummaryExtension.manifest !== "manifest.json" ||
      JSON.stringify(reasoningSummaryExtension.files) !== JSON.stringify(["core.ts", "index.ts", "package.json"]))) {
    errors.push("reasoningSummaryExtension.files and ownership metadata are invalid");
  }
  const reasoningSummaries = release.stack.reasoningSummaries;
  const reasoningModeEntries = reasoningSummaries?.modelModes && typeof reasoningSummaries.modelModes === "object" && !Array.isArray(reasoningSummaries.modelModes)
    ? Object.entries(reasoningSummaries.modelModes)
    : null;
  const validReasoningModes = new Set(["auto", "concise", "detailed", "none"]);
  const legacyDetailedModels = ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"];
  if (skillLoaderRequired && (reasoningSummaries?.schemaVersion !== 1 || !reasoningModeEntries ||
      reasoningModeEntries.some(([model, mode]) => model === "" || model !== model.trim() || !validReasoningModes.has(mode)))) {
    errors.push("reasoningSummaries.modelModes must use schema version 1 and valid model names and modes");
  } else if (skillLoaderRequired && !piCompositionRequired &&
      legacyDetailedModels.some((model) => reasoningSummaries.modelModes[model] !== "detailed")) {
    errors.push("reasoningSummaries.modelModes must default every GPT-5.6 variant to detailed in 1.3.x");
  }
  if (skillLoaderRequired && release.stack.configPaths?.puiReasoningSummaries !== "~/.config/pui/reasoning-summaries.json") {
    errors.push("configPaths.puiReasoningSummaries must target ~/.config/pui/reasoning-summaries.json");
  }
  const sessionTitleExtension = release.stack.sessionTitleExtension;
  if (skillLoaderRequired && (!sessionTitleExtension || sessionTitleExtension.schemaVersion !== 1 ||
      sessionTitleExtension.target !== "~/.pi/agent/extensions/pui-session-title" || sessionTitleExtension.manifest !== "manifest.json" ||
      JSON.stringify(sessionTitleExtension.files) !== JSON.stringify(["core.ts", "index.ts", "package.json"]))) {
    errors.push("sessionTitleExtension ownership metadata is invalid");
  }
  const sessionTitleModels = release.stack.sessionTitles?.models;
  const normalizedTitleModels = Array.isArray(sessionTitleModels)
    ? sessionTitleModels.map((selector) => typeof selector === "string" ? selector.toLowerCase() : selector)
    : [];
  if (skillLoaderRequired && (release.stack.sessionTitles?.schemaVersion !== 1 || !Array.isArray(sessionTitleModels) ||
      sessionTitleModels.some((selector) => typeof selector !== "string" || selector === "" || selector !== selector.trim()) ||
      new Set(normalizedTitleModels).size !== normalizedTitleModels.length)) {
    errors.push("sessionTitles.models must contain non-empty, unpadded, case-insensitively unique strings");
  }
  if (skillLoaderRequired && release.stack.configPaths?.puiSessionTitles !== "~/.config/pui/session-titles.json") {
    errors.push("configPaths.puiSessionTitles must target ~/.config/pui/session-titles.json");
  }
  const sessionCommunicationRequired = VERSION_RE.test(release.version || "") && compareVersions(release.version, "1.3.2") >= 0;
  const sessionCommunicationExtension = release.stack.sessionCommunicationExtension;
  if (sessionCommunicationRequired && (!sessionCommunicationExtension || sessionCommunicationExtension.schemaVersion !== 1 ||
      sessionCommunicationExtension.target !== "~/.pi/agent/extensions/pui-session-communication" || sessionCommunicationExtension.manifest !== "manifest.json" ||
      JSON.stringify(sessionCommunicationExtension.files) !== JSON.stringify(["core.ts", "index.ts", "package.json"]))) {
    errors.push("sessionCommunicationExtension ownership metadata is invalid");
  }
  const modelCatalogExtension = release.stack.modelCatalogExtension;
  if (sessionCommunicationRequired && (!modelCatalogExtension || modelCatalogExtension.schemaVersion !== 1 ||
      modelCatalogExtension.target !== "~/.pi/agent/extensions/pui-model-catalog" || modelCatalogExtension.manifest !== "manifest.json" ||
      JSON.stringify(modelCatalogExtension.files) !== JSON.stringify(["core.ts", "index.ts", "package.json", "resolver.ts"]))) {
    errors.push("modelCatalogExtension ownership metadata is invalid");
  }
  const modelPolicyExtension = release.stack.modelPolicyExtension;
  if (sessionCommunicationRequired && (!modelPolicyExtension || modelPolicyExtension.schemaVersion !== 1 ||
      modelPolicyExtension.target !== "~/.pi/agent/extensions/pui-model-policy" || modelPolicyExtension.manifest !== "manifest.json" ||
      JSON.stringify(modelPolicyExtension.files) !== JSON.stringify(["core.ts", "index.ts", "package.json"]))) {
    errors.push("modelPolicyExtension ownership metadata is invalid");
  }
  if (sessionCommunicationRequired && release.stack.configPaths?.puiModelPolicy !== "~/.config/pui/model-policy.json") {
    errors.push("configPaths.puiModelPolicy must target ~/.config/pui/model-policy.json");
  }
  const sessionCommunicationPatch = release.stack.sessionCommunicationPatch;
  if (sessionCommunicationRequired && (!sessionCommunicationPatch || sessionCommunicationPatch.schemaVersion !== 1 ||
      !Number.isInteger(sessionCommunicationPatch.revision) || sessionCommunicationPatch.revision < 1 ||
      sessionCommunicationPatch.piWebPackage !== "@agegr/pi-web" || sessionCommunicationPatch.piWebVersion !== release.stack.upstream?.gui?.version ||
      sessionCommunicationPatch.chunk !== ".next/server/chunks/6429.js" || sessionCommunicationPatch.sidecar !== ".next/server/pui-session-broker.cjs" ||
      sessionCommunicationPatch.backupSuffix !== ".pui-session-original" || sessionCommunicationPatch.manifest !== ".next/server/.pui-session-communication.json")) {
    errors.push("sessionCommunicationPatch ownership metadata is invalid");
  }
  const patches141Required = VERSION_RE.test(release.version || "") && compareVersions(release.version, "1.4.1") >= 0;
  const goalReviewPatch = release.stack.goalReviewPatch;
  if (patches141Required || goalReviewPatch) {
    const originals = goalReviewPatch?.originals;
    if (goalReviewPatch?.revision !== 1 || !originals || Object.keys(originals).length !== 3 ||
        !["index.ts", "chunks/chunk-KOH23F6U.ts", "chunks/chunk-QVX27JEW.ts"].every(file =>
          typeof originals[file] === "string" && /^[a-f0-9]{64}$/.test(originals[file]))) {
      errors.push("goalReviewPatch must identify the three pinned goal sources and revision");
    }
  }
  const webAccessPatch = release.stack.webAccessPatch;
  if (patches141Required || webAccessPatch) {
    if (webAccessPatch?.schemaVersion !== 1 || !Number.isInteger(webAccessPatch.revision) || webAccessPatch.revision < 1 ||
        webAccessPatch.packagePath !== "node_modules/pi-web-access" || webAccessPatch.bundle !== "dist/index.js" ||
        webAccessPatch.backupSuffix !== ".pui-original" || webAccessPatch.manifestSuffix !== ".pui-manifest.json") {
      errors.push("webAccessPatch must target the managed search bundle with valid ownership metadata");
    }
  }
  const backgroundPatchRequired = VERSION_RE.test(release.version || "") && compareVersions(release.version, "1.1.2") >= 0;
  const backgroundPatch = release.stack.backgroundTasksPromptPatch;
  if (backgroundPatchRequired && (!backgroundPatch || backgroundPatch.schemaVersion !== 1)) errors.push("backgroundTasksPromptPatch.schemaVersion must be 1");
  if (backgroundPatchRequired && (!backgroundPatch || !Number.isInteger(backgroundPatch.revision) || backgroundPatch.revision < 1)) errors.push("backgroundTasksPromptPatch.revision must be a positive integer");
  if (backgroundPatchRequired && (!backgroundPatch || backgroundPatch.packagePath !== "node_modules/@99percentpeople/pi-background-tasks")) errors.push("backgroundTasksPromptPatch.packagePath must target the managed package");
  if (backgroundPatchRequired && (!backgroundPatch || backgroundPatch.bundle !== "index.min.js")) errors.push("backgroundTasksPromptPatch.bundle must be index.min.js");
  if (backgroundPatchRequired && (!backgroundPatch || backgroundPatch.backupSuffix !== ".pui-original")) errors.push("backgroundTasksPromptPatch.backupSuffix must be .pui-original");
  if (backgroundPatchRequired && (!backgroundPatch || backgroundPatch.manifestSuffix !== ".pui-manifest.json")) errors.push("backgroundTasksPromptPatch.manifestSuffix must be .pui-manifest.json");
  const subagentsPatch = release.stack.subagentsPromptPatch;
  if (backgroundPatchRequired && (!subagentsPatch || subagentsPatch.schemaVersion !== 1)) errors.push("subagentsPromptPatch.schemaVersion must be 1");
  if (backgroundPatchRequired && (!subagentsPatch || !Number.isInteger(subagentsPatch.revision) || subagentsPatch.revision < 1)) errors.push("subagentsPromptPatch.revision must be a positive integer");
  if (backgroundPatchRequired && (!subagentsPatch || subagentsPatch.packagePath !== "node_modules/@gotgenes/pi-subagents")) errors.push("subagentsPromptPatch.packagePath must target the managed package");
  if (backgroundPatchRequired && (!subagentsPatch || !Array.isArray(subagentsPatch.files) || subagentsPatch.files.length === 0)) errors.push("subagentsPromptPatch.files must be a non-empty array");
  if (backgroundPatchRequired && subagentsPatch && Array.isArray(subagentsPatch.files)) {
    const files = subagentsPatch.files;
    const unsafe = files.some((file) => typeof file !== "string" || !file.startsWith("src/") || file.includes("\\") || path.posix.isAbsolute(file) || path.posix.normalize(file) !== file);
    if (unsafe || new Set(files).size !== files.length) errors.push("subagentsPromptPatch.files must be unique normalized source-relative paths");
  }
  const subagentsConfig = release.stack.subagents;
  if (backgroundPatchRequired && subagentsConfig?.schemaVersion !== 1) errors.push("subagents.schemaVersion must be 1");
  for (const field of ["maxConcurrent", "maxQueued"]) {
    if (backgroundPatchRequired && (!Number.isInteger(subagentsConfig?.[field]) || subagentsConfig[field] < 1)) {
      errors.push(`subagents.${field} must be a positive integer`);
    }
  }
  const mappingEntries = subagentsConfig?.modelMappings && typeof subagentsConfig.modelMappings === "object" && !Array.isArray(subagentsConfig.modelMappings)
    ? Object.entries(subagentsConfig.modelMappings)
    : null;
  const normalizedMappingKeys = mappingEntries ? mappingEntries.map(([parent]) => parent.toLowerCase()) : [];
  if (backgroundPatchRequired && (!mappingEntries || mappingEntries.some(([parent, child]) =>
      parent === "" || parent !== parent.trim() || typeof child !== "string" || child.trim() === "") ||
      new Set(normalizedMappingKeys).size !== normalizedMappingKeys.length)) {
    errors.push("subagents.modelMappings must contain non-empty, unpadded, case-insensitively unique string keys and non-empty string values");
  }
  if (backgroundPatchRequired && release.stack.configPaths?.puiSubagents !== "~/.config/pui/subagents.json") errors.push("configPaths.puiSubagents must target ~/.config/pui/subagents.json");
  if (backgroundPatchRequired && (!subagentsPatch || subagentsPatch.backupSuffix !== ".pui-original")) errors.push("subagentsPromptPatch.backupSuffix must be .pui-original");
  if (backgroundPatchRequired && (!subagentsPatch || subagentsPatch.manifest !== ".pui-subagents-prompt-manifest.json")) errors.push("subagentsPromptPatch.manifest must be .pui-subagents-prompt-manifest.json");
  // 1.3.6 checks this before taking backups. It cannot roll back mcpNative,
  // so an upgrade must start from a checkout with the native-aware updater.
  if (piCompositionRequired && Object.hasOwn(release.stack.mcp || {}, "footerStatus")) {
    errors.push("mcp.footerStatus must be absent for native MCP");
  } else if (backgroundPatchRequired && !piCompositionRequired && release.stack.mcp?.footerStatus !== "off") {
    errors.push("mcp.footerStatus must be off");
  }
  const mcpSpec = (Array.isArray(release.stack.mcp?.args) ? release.stack.mcp.args : []).find((arg) => typeof arg === "string" && arg.includes("@playwright/mcp"));
  const browser = release.stack.upstream?.browserAutomation;
  if (!browser || mcpSpec !== `${browser.npm}@${browser.version}`) errors.push("Playwright MCP must use its exact managed version");
  if (release.upgradeVia && !VERSION_RE.test(release.upgradeVia)) errors.push("upgradeVia must be an exact version");
  if (release.repoRoot) {
    const requiredFiles = [
      "install.ps1", "install.sh", "update.ps1", "update.sh", "doctor.ps1", "doctor.sh", "uninstall.ps1", "uninstall.sh",
      "lib/pui-updater.js", "lib/pui-update-extension.js", "lib/pui-web-integration.js", "lib/pui-update-bridge.cjs", "lib/pui-goal-patch.js", "lib/pui-native-check.js",
      "extensions/pui-update/index.ts", "assets/pui-update-client.js",
    ];
    if (startupRefreshRequired) requiredFiles.push("assets/pui-model-refresh.cjs", "tests/pui-model-refresh.test.js");
    if (skillLoaderRequired) requiredFiles.push("lib/pui-skill-loader-extension.js", "extensions/pui-skill-loader/core.ts", "extensions/pui-skill-loader/index.ts", "extensions/pui-skill-loader/package.json", "extensions/pui-skill-loader/pui-extension-transaction.cjs", "tests/pui-skill-loader-extension.test.js", "tests/pui-skill-loader-install.test.js", "lib/pui-reasoning-summary-extension.js", "extensions/pui-reasoning-summary/core.ts", "extensions/pui-reasoning-summary/index.ts", "extensions/pui-reasoning-summary/package.json", "tests/pui-reasoning-summary-extension.test.js", "tests/pui-reasoning-summary-extension-install.test.js", "lib/pui-session-title-extension.js", "extensions/pui-session-title/core.ts", "extensions/pui-session-title/index.ts", "extensions/pui-session-title/package.json", "tests/pui-session-title-extension.test.js", "tests/pui-session-title-install.test.js");
    if (sessionCommunicationRequired) requiredFiles.push("lib/pui-session-communication-extension.js", "lib/pui-session-communication-patch.js", "assets/pui-session-broker.cjs", "extensions/pui-session-communication/core.ts", "extensions/pui-session-communication/index.ts", "extensions/pui-session-communication/package.json", "tests/pui-session-communication-extension.test.js", "tests/pui-session-communication-install.test.js", "tests/pui-session-communication-patch.test.js", "tests/pui-session-broker.test.js", "lib/pui-model-catalog-extension.js", "extensions/pui-model-catalog/core.ts", "extensions/pui-model-catalog/index.ts", "extensions/pui-model-catalog/package.json", "extensions/pui-model-catalog/resolver.ts", "tests/pui-model-resolution.test.js", "tests/pui-model-catalog-extension.test.js", "tests/pui-model-catalog-install.test.js", "lib/pui-model-policy-extension.js", "extensions/pui-model-policy/core.ts", "extensions/pui-model-policy/index.ts", "extensions/pui-model-policy/package.json", "tests/pui-model-policy-extension.test.js", "tests/pui-model-policy-install.test.js");
    if (reasoningSummaryPatchRequired) requiredFiles.push("lib/pui-reasoning-summary-patch.js", "tests/pui-reasoning-summary.test.js", "tests/verify-reasoning-summary.js");
    if (piCompositionRequired) requiredFiles.push("lib/pui-repository-skills.js", "tests/pui-repository-skills.test.js", "tests/verify-repository-skills.js");
    if (patches141Required) requiredFiles.push("lib/pui-web-access-patch.js", "lib/pui-package-patch.js", "lib/pui-goal-review-transform.js");
    if (desktopRequired) requiredFiles.push(
      "restart.ps1", "lib/pui-windows-runtime.ps1", "lib/pui-app-mode.js", "lib/pui-app-mode.ps1",
      "lib/pui-desktop-build.ps1", "desktop/Pui.cs",
      "restart.sh", "lib/pui-mac-app-mode.js", "lib/pui-mac-build.js", "desktop/Pui.swift", "assets/icons/icon-512.png",
      "desktop/MacIcon.swift", "assets/icons/maskable-512.png",
      ...[16, 24, 32, 48, 64, 128, 256].map(size => `assets/icons/icon-${size}.png`),
    );
    if (desktopRequired && macUsesCatalog(release.stack.desktop?.macRevision ?? release.stack.desktop?.revision)) {
      requiredFiles.push("assets/icons/macos/Assets.car", "assets/icons/macos/PUI.icns");
    }
    // The installed validator cannot import code from an unverified release.
    // Add the remaining web files to the historical Desktop subset above.
    if (desktopRequired && release.stack.desktop?.macRevision !== undefined) requiredFiles.push(
      "lib/pui-icons.js", "assets/icons/apple-touch-icon.png",
      ...[72, 96, 120, 152, 167, 192, 384].map(size => `assets/icons/icon-${size}.png`),
      ...[128, 192, 256, 384, 1024].map(size => `assets/icons/maskable-${size}.png`),
    );
    if (backgroundPatchRequired) requiredFiles.push("lib/pui-background-tasks-patch.js", "lib/pui-subagents-patch.js", "lib/pui-pi-8782-backport.js", "tests/verify-prompt-patches.js", "tests/verify-pi-8782-backport.js");
    for (const required of requiredFiles) if (!fs.existsSync(path.join(release.repoRoot, required))) errors.push(`missing required release file ${required}`);
  }
  return errors;
}

async function resolveUpgradeRoute(installed, target, loadManifest) {
  if (compareVersions(installed, target) >= 0) throw new Error("Target must be newer than installed version");
  const backwards = [];
  const seen = new Set();
  let cursor = target;
  while (true) {
    if (seen.has(cursor)) throw new Error(`Upgrade checkpoint cycle at ${cursor}`);
    seen.add(cursor);
    const manifest = await loadManifest(cursor);
    if (!manifest) throw new Error(`Missing release manifest for ${cursor}`);
    if (manifest.version && manifest.version !== cursor) throw new Error(`Release manifest version mismatch for ${cursor}`);
    backwards.push(cursor);
    if (!manifest.upgradeVia) break;
    const checkpoint = manifest.upgradeVia;
    if (seen.has(checkpoint)) throw new Error(`Upgrade checkpoint cycle at ${checkpoint}`);
    if (compareVersions(checkpoint, installed) <= 0) break;
    if (compareVersions(checkpoint, cursor) >= 0) {
      throw new Error(`Non-monotonic upgrade checkpoint ${checkpoint} for ${cursor}`);
    }
    cursor = checkpoint;
  }
  return backwards.reverse();
}

function main(argv) {
  const [command, repoRoot = process.cwd(), field] = argv;
  if (command !== "validate" && !(command === "effective" && (!field || field === "piPackages"))) {
    console.error("Usage: pui-release.js validate [repo-root] | effective <repo-root> [piPackages]");
    return 64;
  }
  try {
    const release = loadRelease(repoRoot);
    const errors = [];
    if (command === "effective") validatePiComposition(release.stack, release.version, errors);
    else errors.push(...validateRelease(release));
    if (errors.length) {
      for (const error of errors) console.error(`ERROR: ${error}`);
      return 1;
    }
    if (command === "effective") {
      const stack = effectiveStack(release.stack);
      process.stdout.write(field ? stack.piPackages.join("\n") + "\n" : JSON.stringify(stack));
    } else console.log("PUI release manifest valid");
    return 0;
  } catch (error) {
    console.error(`ERROR: ${error.message}`);
    return 1;
  }
}

module.exports = { MAC_ICNS_REVISION, macUsesCatalog, compareVersions, effectiveStack, loadRelease, managedComposition, parseVersion, resolveUpgradeRoute, validateRelease };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
