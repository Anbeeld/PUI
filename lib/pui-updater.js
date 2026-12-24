#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { assertDefaultProfile, configCandidatePaths, webConfigCandidatePaths, assertSafeMcpBackup, assertSafeMcpPath } = require("./pui-config.js");
const { compareVersions, effectiveStack, loadRelease, macUsesCatalog, resolveUpgradeRoute, validateRelease } = require("./pui-release.js");

const STATUS_FILE = path.join(os.tmpdir(), "pui-update-status.json");
const LOCK_FILE = path.join(os.tmpdir(), "pui-update.lock");
// Update evidence must outlive a reboot, so the log and a diagnostic status copy live
// in the persistent agent state directory. The tmpdir status and lock files stay where
// they are: the Pi Web bridge resolves both from this module in the same user tmpdir.
const UPDATE_STATE_DIR = path.join(os.homedir(), ".pi", "agent", "state", "pui-update");
const UPDATE_LOG_FILE = path.join(UPDATE_STATE_DIR, "last.log");
const STATUS_COPY_FILE = path.join(UPDATE_STATE_DIR, "last-status.json");
const TRANSACTION_ID = process.env.PUI_UPDATE_ID || `${Date.now()}-${process.pid}`;
const CERTIFIED_FILES = ["index.ts", "updater.js", "pui-release.js", "pui-config.js"];

function cancelGateFile(id = TRANSACTION_ID) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    throw new Error("Invalid update transaction ID");
  }
  return path.join(os.tmpdir(), `pui-update-cancel-${id}.gate`);
}

function readCancelGate(gateFile) {
  try { return fs.readFileSync(gateFile, "utf8").trim(); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function createCancelledError() {
  return Object.assign(new Error("Update cancelled"), { cancelled: true });
}

function assertNotCancelled(gateFile) {
  if (gateFile && readCancelGate(gateFile) === "cancel") throw createCancelledError();
}

function claimCommitGate(gateFile) {
  if (!gateFile) return;
  try {
    fs.writeFileSync(gateFile, "commit", { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const state = readCancelGate(gateFile);
    if (state === "cancel") throw createCancelledError();
    if (state !== "commit") throw new Error("Unexpected update cancel gate state");
  }
}

function requestCancel(id) {
  const gateFile = cancelGateFile(id);
  try {
    fs.writeFileSync(gateFile, "cancel", { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const state = readCancelGate(gateFile);
    if (state === "cancel") return { cancelled: true, gateFile };
    throw new Error("Update can no longer be cancelled");
  }
  return { cancelled: true, gateFile };
}

function cleanupCancelGate(gateFile) {
  if (!gateFile) return;
  try { fs.unlinkSync(gateFile); } catch {}
}

function chooseStableUpdate(current, release, skipped) {
  if (!release || release.draft || release.prerelease || !/^v\d+\.\d+\.\d+$/.test(release.tag_name || "")) return null;
  const version = release.tag_name.slice(1);
  if (version === skipped || compareVersions(version, current) <= 0) return null;
  return version;
}

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function readCertifiedManifest(file) {
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  const expectedKeys = ["files", "identityHash", "managed", "owner", "puiVersion", "schemaVersion"];
  const files = manifest && manifest.files;
  const core = { owner: manifest.owner, schemaVersion: manifest.schemaVersion, puiVersion: manifest.puiVersion, managed: manifest.managed, files };
  const expected = crypto.createHash("sha256").update(JSON.stringify(core)).digest("hex");
  if (manifest.owner !== "PUI" || manifest.schemaVersion !== 1 || !/^\d+\.\d+\.\d+$/.test(manifest.puiVersion || "")
    || JSON.stringify(Object.keys(manifest).sort()) !== JSON.stringify(expectedKeys)
    || !files || Array.isArray(files) || JSON.stringify(Object.keys(files).sort()) !== JSON.stringify([...CERTIFIED_FILES].sort())
    || manifest.identityHash !== expected) throw new Error("Installed PUI identity is invalid or modified");
  const root = path.dirname(file);
  if (JSON.stringify(fs.readdirSync(root).sort()) !== JSON.stringify([...CERTIFIED_FILES, "manifest.json"].sort())) throw new Error("Installed PUI identity file shape is invalid");
  for (const [relative, expectedHash] of Object.entries(files)) {
    if (typeof relative !== "string" || !relative || path.isAbsolute(relative) || relative.includes("\\") || relative.split("/").includes("..") || path.posix.normalize(relative) !== relative || !/^[a-f0-9]{64}$/.test(expectedHash)) {
      throw new Error("Installed PUI identity contains an invalid file entry");
    }
    const target = path.resolve(root, relative);
    if (target !== root && !target.startsWith(`${root}${path.sep}`) || !fs.existsSync(target) || !fs.statSync(target).isFile()) throw new Error(`Installed PUI identity file is missing: ${relative}`);
    const actualHash = crypto.createHash("sha256").update(fs.readFileSync(target)).digest("hex");
    if (actualHash !== expectedHash) throw new Error(`Installed PUI identity file hash mismatch: ${relative}`);
  }
  return manifest;
}

function expandHome(file) {
  return file.replace(/^~(?=$|[\\/])/, os.homedir());
}

function backupConfigFiles(stack, backupRoot) {
  return backupConfigFilesForStacks([stack], backupRoot);
}

const MIGRATION_KEYS = ["piSettings", "mcpNative", "mcpShared"];

function configCandidates(stacks, legacy = false) {
  const keys = ["piSettings", "piWebAccess", "mcpShared", "mcpNative", "piFffFeatures", "piGoal", "askUserQuestion", "puiSubagents", "puiReasoningSummaries", "puiSessionTitles", "puiModelPolicy"];
  const candidates = [];
  for (const [index, stack] of stacks.entries()) {
    for (const key of keys) {
      if (typeof stack.configPaths?.[key] !== "string") continue;
      let paths = [path.resolve(expandHome(stack.configPaths[key]))];
      if (key === "askUserQuestion" && typeof stack.askUserQuestion?.configRelativePath === "string") {
        paths = configCandidatePaths(stack.configPaths[key], stack.askUserQuestion.configRelativePath);
      } else if (!legacy && key === "piWebAccess" && stack.configPaths.piAgentDir) {
        paths = webConfigCandidatePaths(stack.configPaths[key], stack.configPaths.piAgentDir);
      }
      candidates.push({ key, paths, firstApply: index === Math.min(1, stacks.length - 1) });
    }
  }
  return candidates;
}

function selectConfigPaths(candidates, staged = false) {
  return candidates.map(({ key, paths, firstApply }) => {
    const [preferred, fallback] = paths;
    const useFallback = fallback && !fs.existsSync(preferred) && (key !== "piWebAccess" || fs.existsSync(fallback));
    const index = useFallback ? 1 : 0;
    if (staged && firstApply && (key === "piWebAccess" || key === "askUserQuestion")) {
      const expected = key === "piWebAccess" ? process.env.PUI_SNAPSHOT_WEB_PATH : process.env.PUI_SNAPSHOT_ASK_PATH;
      if (!expected || path.resolve(expected) !== paths[index]) throw new Error(`Staged config selection changed: ${key}`);
    }
    return index;
  });
}

function configInventory(candidates, backupRoot, selection) {
  if (!Array.isArray(selection) || selection.length !== candidates.length) throw new Error("Incomplete config selection");
  const seen = new Set();
  const backups = [];
  for (const [index, { key, paths }] of candidates.entries()) {
    const choice = selection[index];
    if (!Number.isInteger(choice) || choice < 0 || choice >= paths.length) throw new Error("Invalid config selection");
    const file = paths[choice];
    const identity = process.platform === "win32" ? file.toLowerCase() : file;
    if (seen.has(identity)) continue;
    seen.add(identity);
    const backup = path.join(backupRoot, `${backups.length}-${key}.json`);
    backups.push({ file, backup, migration: MIGRATION_KEYS.includes(key) });
  }
  return backups;
}

function backupConfigFilesForStacks(stacks, backupRoot, legacy = false) {
  const candidates = configCandidates(stacks, legacy);
  return saveConfigInventory(configInventory(candidates, backupRoot, selectConfigPaths(candidates)), backupRoot);
}

function saveConfigInventory(backups, backupRoot) {
  // Check every migration source before writing anything. Persist only the
  // bytes that passed validation, even if the path changes afterwards.
  const checked = backups.map(entry => entry.migration ? assertSafeMcpBackup(entry.file) : undefined);
  fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  for (const [index, entry] of backups.entries()) {
    const data = checked[index];
    entry.existed = entry.migration ? data !== null : fs.existsSync(entry.file);
    if (!entry.existed) continue;
    if (entry.migration) fs.writeFileSync(entry.backup, data, { mode: 0o600, flag: "wx" });
    else fs.copyFileSync(entry.file, entry.backup);
  }
  return backups;
}

function backupPackagePatchFilesForStacks(stacks, backupRoot, agentNpmRoot = path.join(os.homedir(), ".pi", "agent", "npm")) {
  fs.mkdirSync(backupRoot, { recursive: true });
  const seen = new Set();
  const backups = [];
  for (const config of stacks.flatMap(stack => [stack.backgroundTasksPromptPatch, stack.webAccessPatch])) {
    if (!config || typeof config.packagePath !== "string" || typeof config.bundle !== "string") continue;
    const packageDir = path.resolve(agentNpmRoot, config.packagePath);
    const bundle = path.join(packageDir, config.bundle);
    const files = [bundle];
    if (typeof config.backupSuffix === "string") files.push(`${bundle}${config.backupSuffix}`);
    if (typeof config.manifestSuffix === "string") files.push(`${bundle}${config.manifestSuffix}`);
    for (const file of files) {
      const identity = process.platform === "win32" ? file.toLowerCase() : file;
      if (seen.has(identity)) continue;
      seen.add(identity);
      const backup = path.join(backupRoot, `${backups.length}-package-patch-${path.basename(file)}`);
      const existed = fs.existsSync(file);
      if (existed) fs.copyFileSync(file, backup);
      backups.push({ file, backup, existed });
    }
  }
  return backups;
}

function backupSubagentFilesForStacks(stacks, backupRoot, agentNpmRoot = path.join(os.homedir(), ".pi", "agent", "npm")) {
  fs.mkdirSync(backupRoot, { recursive: true });
  const seen = new Set();
  const backups = [];
  for (const stack of stacks) {
    const config = stack.subagentsPromptPatch;
    if (!config || typeof config.packagePath !== "string" || !Array.isArray(config.files) || typeof config.backupSuffix !== "string" || typeof config.manifest !== "string") continue;
    const packageDir = path.resolve(agentNpmRoot, config.packagePath);
    const files = [
      ...config.files.map((relative) => path.join(packageDir, ...relative.split("/"))),
      ...config.files.map((relative) => path.join(packageDir, ...relative.split("/")) + config.backupSuffix),
      path.join(packageDir, config.manifest),
    ];
    for (const file of files) {
      const identity = process.platform === "win32" ? file.toLowerCase() : file;
      if (seen.has(identity)) continue;
      seen.add(identity);
      const backup = path.join(backupRoot, `${backups.length}-subagents-${path.basename(file)}`);
      const existed = fs.existsSync(file);
      if (existed) fs.copyFileSync(file, backup);
      backups.push({ file, backup, existed });
    }
  }
  return backups;
}

const PACKAGE_ROOT = path.join(os.homedir(), ".pi", "agent", "npm", "node_modules");
const PACKAGE_PATCHES = [
  { name: "@narumitw/pi-goal", helper: "pui-goal-patch.js", base: "dist",
    allowed: /^dist\/(?:index\.ts\.pui\.json|(?:index\.ts|chunks\/[\w.-]+\.(?:js|ts))(?:\.pui-original)?)$/ },
  // Preserve an older installed adapter during rollback without loading a retired patch.
  { name: "pi-mcp-adapter", legacyFile: "index.ts", allowed: /^index\.ts$/ },
];

function packageFile(name, patch) {
  if (typeof name !== "string" || !patch.allowed.test(name)) throw new Error("Invalid package snapshot path");
  let file = PACKAGE_ROOT;
  for (const part of [...patch.name.split("/"), ...name.split("/")]) {
    file = path.join(file, part);
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Package snapshot path is linked");
  }
  return file;
}

function packageVersion(dir, patch) {
  const manifest = path.join(dir, "package.json");
  if (!fs.existsSync(manifest)) return null;
  const pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
  if (pkg.name !== patch.name || typeof pkg.version !== "string") throw new Error("Unexpected package identity");
  return pkg.version;
}

// The installed updater has no patch modules. Use the staged release's inventory
// for both transaction-level backups and the older updater's script-level guard.
function snapshotPackages(root, helperDir = __dirname, configPaths) {
  if (!fs.existsSync(root)) fs.mkdirSync(root, { mode: 0o700 });
  if (!fs.lstatSync(root).isDirectory() || fs.readdirSync(root).length) throw new Error("Expected empty package snapshot directory");
  const configs = configPaths ? migrationFiles(configPaths) : [];
  const entries = PACKAGE_PATCHES.map((patch) => {
    const dir = path.join(PACKAGE_ROOT, patch.name);
    const version = packageVersion(dir, patch);
    const sources = !version ? [] : patch.legacyFile ? [path.join(dir, patch.legacyFile)]
      : require(path.join(helperDir, patch.helper)).artifactFiles(path.join(dir, patch.base));
    const files = sources.map((source) => {
      const name = path.relative(dir, source).split(path.sep).join("/");
      const file = packageFile(name, patch);
      const data = fs.existsSync(file) ? fs.readFileSync(file, "base64") : null;
      return { name, data };
    });
    return { name: patch.name, version, files };
  });
  // Direct staged applies have no outer worker to restore configuration.
  for (const { name, data } of configs) entries.push({ name, data: data?.toString("base64") ?? null });
  const data = JSON.stringify(entries);
  fs.writeFileSync(path.join(root, "packages.json"), data, { flag: "wx", mode: 0o600 });
  fs.writeFileSync(path.join(root, "packages.sha256"), crypto.createHash("sha256").update(data).digest("hex"), { flag: "wx", mode: 0o600 });
}

function migrationFiles(paths, check = assertSafeMcpBackup) {
  return MIGRATION_KEYS.map(name => {
    const file = path.resolve(expandHome(paths[name]));
    return { name, file, data: check(file) };
  });
}

function restorePackages(root, configPaths) {
  const data = fs.readFileSync(path.join(root, "packages.json"), "utf8");
  if (crypto.createHash("sha256").update(data).digest("hex") !== fs.readFileSync(path.join(root, "packages.sha256"), "utf8")) {
    throw new Error("Package snapshot integrity check failed");
  }
  const entries = JSON.parse(data);
  const configs = configPaths ? migrationFiles(configPaths, assertSafeMcpPath) : [];
  if (!Array.isArray(entries) || entries.length !== PACKAGE_PATCHES.length + configs.length) throw new Error("Incomplete package snapshot");
  const changes = PACKAGE_PATCHES.flatMap((patch, index) => {
    const entry = entries[index];
    if (entry.name !== patch.name || !Array.isArray(entry.files)) throw new Error("Invalid package snapshot");
    const dir = path.join(PACKAGE_ROOT, patch.name);
    // A package replacement must be rolled back by the previous certified
    // lifecycle script. Never copy files from one package version into another.
    if (!entry.version || entry.version !== packageVersion(dir, patch)) return [];
    return entry.files.map(({ name, data }) => {
      const file = packageFile(name, patch);
      if (data === null && !/\.pui-original$|\.pui\.json$/.test(name)) return null;
      if (data !== null && (typeof data !== "string" || Buffer.from(data, "base64").toString("base64") !== data)) throw new Error("Invalid package snapshot content");
      return { file, data };
    });
  });
  for (const [index, { name, file }] of configs.entries()) {
    const entry = entries[PACKAGE_PATCHES.length + index];
    if (entry.name !== name || (entry.data !== null && (typeof entry.data !== "string" ||
        Buffer.from(entry.data, "base64").toString("base64") !== entry.data))) throw new Error("Invalid config snapshot");
    changes.push({ file, data: entry.data });
  }
  for (const change of changes) {
    if (!change) continue;
    if (change.data === null) {
      if (fs.existsSync(change.file)) fs.unlinkSync(change.file);
    } else {
      fs.mkdirSync(path.dirname(change.file), { recursive: true });
      fs.writeFileSync(change.file, change.data, "base64");
    }
  }
}

function restoreConfigFiles(backups) {
  for (const entry of backups) if (entry.migration) assertSafeMcpPath(entry.file);
  for (const entry of backups) {
    if (entry.existed) {
      fs.mkdirSync(path.dirname(entry.file), { recursive: true });
      fs.copyFileSync(entry.backup, entry.file);
    } else if (fs.existsSync(entry.file)) fs.unlinkSync(entry.file);
  }
}

function backupSkillLoaderForStacks(stacks, backupRoot) {
  const targets = [...new Set(stacks
    .map((stack) => stack.skillLoaderExtension?.target)
    .filter((target) => typeof target === "string")
    .map((target) => path.resolve(expandHome(target))))];
  if (targets.length > 1) throw new Error("Update route contains conflicting skill-loader targets");
  const target = targets[0] || path.join(os.homedir(), ".pi", "agent", "extensions", "pui-skill-loader");
  const existed = fs.existsSync(target);
  if (existed) fs.cpSync(target, backupRoot, { recursive: true, errorOnExist: true });
  return { target, backupRoot, existed };
}

function restoreSkillLoaderBackup(backup) {
  if (fs.existsSync(backup.target)) fs.rmSync(backup.target, { recursive: true, force: true });
  if (backup.existed) {
    fs.mkdirSync(path.dirname(backup.target), { recursive: true });
    fs.cpSync(backup.backupRoot, backup.target, { recursive: true, errorOnExist: true });
  }
}

function backupReasoningSummaryExtensionForStacks(stacks, backupRoot) {
  const targets = [...new Set(stacks
    .map((stack) => stack.reasoningSummaryExtension?.target)
    .filter((target) => typeof target === "string")
    .map((target) => path.resolve(expandHome(target))))];
  if (targets.length > 1) throw new Error("Update route contains conflicting reasoning-summary extension targets");
  const target = targets[0] || path.join(os.homedir(), ".pi", "agent", "extensions", "pui-reasoning-summary");
  const existed = fs.existsSync(target);
  if (existed) fs.cpSync(target, backupRoot, { recursive: true, errorOnExist: true });
  return { target, backupRoot, existed };
}

function restoreReasoningSummaryExtensionBackup(backup) {
  if (fs.existsSync(backup.target)) fs.rmSync(backup.target, { recursive: true, force: true });
  if (backup.existed) {
    fs.mkdirSync(path.dirname(backup.target), { recursive: true });
    fs.cpSync(backup.backupRoot, backup.target, { recursive: true, errorOnExist: true });
  }
}

function backupSessionTitleExtensionForStacks(stacks, backupRoot) {
  const targets = [...new Set(stacks
    .map((stack) => stack.sessionTitleExtension?.target)
    .filter((target) => typeof target === "string")
    .map((target) => path.resolve(expandHome(target))))];
  if (targets.length > 1) throw new Error("Update route contains conflicting session-title extension targets");
  const target = targets[0] || path.join(os.homedir(), ".pi", "agent", "extensions", "pui-session-title");
  const existed = fs.existsSync(target);
  if (existed) fs.cpSync(target, backupRoot, { recursive: true, errorOnExist: true });
  return { target, backupRoot, existed };
}

function backupSessionCommunicationExtensionForStacks(stacks, backupRoot) {
  const targets = [...new Set(stacks
    .map((stack) => stack.sessionCommunicationExtension?.target)
    .filter((target) => typeof target === "string")
    .map((target) => path.resolve(expandHome(target))))];
  if (targets.length > 1) throw new Error("Update route contains conflicting session communication extension targets");
  const target = targets[0] || path.join(os.homedir(), ".pi", "agent", "extensions", "pui-session-communication");
  const existed = fs.existsSync(target);
  if (existed) fs.cpSync(target, backupRoot, { recursive: true, errorOnExist: true });
  return { target, backupRoot, existed };
}

function backupModelCatalogExtensionForStacks(stacks, backupRoot) {
  const targets = [...new Set(stacks
    .map((stack) => stack.modelCatalogExtension?.target)
    .filter((target) => typeof target === "string")
    .map((target) => path.resolve(expandHome(target))))];
  if (targets.length > 1) throw new Error("Update route contains conflicting model catalog extension targets");
  const target = targets[0] || path.join(os.homedir(), ".pi", "agent", "extensions", "pui-model-catalog");
  const existed = fs.existsSync(target);
  if (existed) fs.cpSync(target, backupRoot, { recursive: true, errorOnExist: true });
  return { target, backupRoot, existed };
}

function backupModelPolicyExtensionForStacks(stacks, backupRoot) {
  const targets = [...new Set(stacks
    .map((stack) => stack.modelPolicyExtension?.target)
    .filter((target) => typeof target === "string")
    .map((target) => path.resolve(expandHome(target))))];
  if (targets.length > 1) throw new Error("Update route contains conflicting model policy extension targets");
  const target = targets[0] || path.join(os.homedir(), ".pi", "agent", "extensions", "pui-model-policy");
  const existed = fs.existsSync(target);
  if (existed) fs.cpSync(target, backupRoot, { recursive: true, errorOnExist: true });
  return { target, backupRoot, existed };
}

function isIntactOwnedExtension(target, expectedFiles) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(target, "manifest.json"), "utf8"));
    if (manifest.owner !== "PUI" || manifest.schemaVersion !== 1 || !manifest.files || typeof manifest.files !== "object") return false;
    if (JSON.stringify(fs.readdirSync(target).sort()) !== JSON.stringify([...expectedFiles, "manifest.json"].sort())) return false;
    if (JSON.stringify(Object.keys(manifest.files).sort()) !== JSON.stringify([...expectedFiles].sort())) return false;
    return expectedFiles.every((relative) =>
      crypto.createHash("sha256").update(fs.readFileSync(path.join(target, relative))).digest("hex") === manifest.files[relative]);
  } catch {
    return false;
  }
}

function restoreSessionTitleExtensionBackup(backup) {
  if (fs.existsSync(backup.target) && !isIntactOwnedExtension(backup.target, ["core.ts", "index.ts", "package.json"])) {
    throw new Error(`Session-title extension changed after backup; preserving drift at ${backup.target}`);
  }
  if (fs.existsSync(backup.target)) fs.rmSync(backup.target, { recursive: true, force: true });
  if (backup.existed) {
    fs.mkdirSync(path.dirname(backup.target), { recursive: true });
    fs.cpSync(backup.backupRoot, backup.target, { recursive: true, errorOnExist: true });
  }
}

function restoreSessionCommunicationExtensionBackup(backup) {
  if (fs.existsSync(backup.target) && !isIntactOwnedExtension(backup.target, ["core.ts", "index.ts", "package.json"])) {
    throw new Error(`Session communication extension changed after backup; preserving drift at ${backup.target}`);
  }
  if (fs.existsSync(backup.target)) fs.rmSync(backup.target, { recursive: true, force: true });
  if (backup.existed) {
    fs.mkdirSync(path.dirname(backup.target), { recursive: true });
    fs.cpSync(backup.backupRoot, backup.target, { recursive: true, errorOnExist: true });
  }
}

function restoreModelCatalogExtensionBackup(backup) {
  if (fs.existsSync(backup.target) && !isIntactOwnedExtension(backup.target, ["core.ts", "index.ts", "package.json", "resolver.ts"])) {
    throw new Error(`Model catalog extension changed after backup; preserving drift at ${backup.target}`);
  }
  if (fs.existsSync(backup.target)) fs.rmSync(backup.target, { recursive: true, force: true });
  if (backup.existed) {
    fs.mkdirSync(path.dirname(backup.target), { recursive: true });
    fs.cpSync(backup.backupRoot, backup.target, { recursive: true, errorOnExist: true });
  }
}

function restoreModelPolicyExtensionBackup(backup) {
  if (fs.existsSync(backup.target) && !isIntactOwnedExtension(backup.target, ["core.ts", "index.ts", "package.json"])) {
    throw new Error(`Model policy extension changed after backup; preserving drift at ${backup.target}`);
  }
  if (fs.existsSync(backup.target)) fs.rmSync(backup.target, { recursive: true, force: true });
  if (backup.existed) {
    fs.mkdirSync(path.dirname(backup.target), { recursive: true });
    fs.cpSync(backup.backupRoot, backup.target, { recursive: true, errorOnExist: true });
  }
}

// Keep trusted destinations in the worker. The child returns only bounded
// indices and a checksum covering the selection, absence flags and contents.
function configSnapshotDigest(entries, selection) {
  const hash = crypto.createHash("sha256");
  hash.update(JSON.stringify(selection));
  for (const { file, backup, migration, existed } of entries) {
    const digest = existed ? crypto.createHash("sha256").update(fs.readFileSync(backup)).digest("hex") : null;
    hash.update(JSON.stringify([file, backup, migration, digest]));
  }
  return hash.digest("hex");
}

function verifiedConfigSnapshot(root, candidates) {
  const { selection, digest } = JSON.parse(fs.readFileSync(path.join(root, "ready.json"), "utf8"));
  const inventory = configInventory(candidates, root, selection);
  const entries = inventory.map(entry => {
    const stat = fs.lstatSync(entry.backup, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Invalid config backup file");
    return { ...entry, existed: Boolean(stat) };
  });
  if (configSnapshotDigest(entries, selection) !== digest) {
    throw new Error("Config snapshot integrity check failed");
  }
  return entries;
}

// Only the first staged apply knows when all idle retries have finished. Publish
// its complete configuration snapshot in the private transaction directory
// before mutation so the outer worker can also roll back a later validation error.
function publishConfigSnapshot(root) {
  const candidates = JSON.parse(fs.readFileSync(path.join(root, "candidates.json"), "utf8"));
  const selection = selectConfigPaths(candidates, true);
  const entries = saveConfigInventory(configInventory(candidates, root, selection), root);
  const pending = path.join(root, "pending.json");
  fs.writeFileSync(pending, JSON.stringify({ selection, digest: configSnapshotDigest(entries, selection) }), { flag: "wx", mode: 0o600 });
  fs.renameSync(pending, path.join(root, "ready.json"));
}

async function runTransaction(options) {
  const writeStatus = options.writeStatus || (async () => {});
  const gateFile = options.cancelGateFile ?? (options.transactionId ? cancelGateFile(options.transactionId) : null);
  let configBackups, snapshotRoot, candidates;
  let mutated = false;
  try {
    assertNotCancelled(gateFile);
    await writeStatus({ target: options.target, phase: "preparing", result: null, cancellable: true });
    assertNotCancelled(gateFile);
    if (options.prepare) await options.prepare();
    assertNotCancelled(gateFile);
    await writeStatus({ target: options.target, phase: "waiting", result: null, cancellable: true });
    while (true) {
      assertNotCancelled(gateFile);
      await options.waitForIdle();
      assertNotCancelled(gateFile);
      if (!(await options.standaloneBusy())) break;
      assertNotCancelled(gateFile);
      await delay(options.busyDelayMs ?? 2000);
    }
    claimCommitGate(gateFile);
    await writeStatus({ target: options.target, phase: "installing", result: null, cancellable: false });
    if (options.config) {
      const { version, stacks, root } = options.config;
      if (compareVersions(version, "1.4.0") >= 0) {
        fs.mkdirSync(root, { mode: 0o700 });
        candidates = configCandidates(stacks);
        fs.writeFileSync(path.join(root, "candidates.json"), JSON.stringify(candidates), { flag: "wx", mode: 0o600 });
        snapshotRoot = root;
      } else {
        // Older checkpoints lack the staged snapshot protocol.
        configBackups = backupConfigFilesForStacks(stacks, root, true);
      }
    }
    mutated = true;
    await options.apply(options.target, snapshotRoot);
    await writeStatus({ target: options.target, phase: "verifying", result: null, cancellable: false });
    await options.validate(options.target);
    const result = { target: options.target, phase: "complete", result: "success" };
    await writeStatus(result);
    return result;
  } catch (error) {
    if (!mutated || error.preflightAborted) {
      await writeStatus({
        target: options.target,
        phase: "failed",
        result: "aborted",
        ...(error.cancelled ? { cancelled: true, error: "Update cancelled" } : { error: error.message }),
      });
      throw error;
    }
    try {
      await writeStatus({ target: options.target, phase: "restoring", result: null, cancellable: false });
      if (snapshotRoot) configBackups = verifiedConfigSnapshot(snapshotRoot, candidates);
      if (configBackups) restoreConfigFiles(configBackups);
      await options.rollback(options.current);
      await options.validate(options.current);
      const result = { target: options.target, phase: "complete", result: "rolled-back", restored: options.current, error: error.message };
      await writeStatus(result);
      return result;
    } catch (rollbackError) {
      const result = { target: options.target, phase: "recovery-required", result: "recovery-required", error: rollbackError.message, updateError: error.message };
      await writeStatus(result);
      return result;
    }
  }
}

function writeFileAtomic(filePath, payload) {
  const tempFile = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tempFile, payload, { flag: "wx" });
    fs.renameSync(tempFile, filePath);
  } catch (error) {
    try { fs.unlinkSync(tempFile); } catch {}
    throw error;
  }
}

function writeStatus(status) {
  const next = { id: TRANSACTION_ID, ...status };
  const payload = `${JSON.stringify(next, null, 2)}\n`;
  writeFileAtomic(STATUS_FILE, payload);
  // The temporary status file stays authoritative: the Pi Web bridge resolves it from
  // this module in the same user tmpdir. Preserve the outer update's mirror
  // until its Mac app guard observes the result. The bridge publishes restart
  // and quit statuses before launching a worker, including after legacy updates.
  try {
    if (process.platform === "darwin") {
      const support = path.join(os.homedir(), "Library/Application Support/PUI");
      const lock = path.join(support, "app-mode.lock");
      if (fs.existsSync(lock)) {
        const id = fs.readFileSync(lock, "utf8");
        if (/^[a-f\d-]{36}$/.test(id)) {
          const { outer } = JSON.parse(fs.readFileSync(path.join(support, id, "plan.json"), "utf8"));
          if (outer && next.id !== outer) return;
        }
      }
    }
    fs.mkdirSync(UPDATE_STATE_DIR, { recursive: true });
    writeFileAtomic(STATUS_COPY_FILE, payload);
  } catch {}
}

function acquireLock(purpose) {
  // The desktop host uses File.ReadAllText with FileShare.Read. Publish and
  // close the write handle before launching it, retaining the exclusive file.
  const payload = `${JSON.stringify({ pid: process.pid, id: TRANSACTION_ID, purpose, macCatalog: true })}\n`;
  const publish = () => fs.writeFileSync(LOCK_FILE, payload, { flag: "wx" });
  try {
    publish();
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const text = fs.readFileSync(LOCK_FILE, "utf8");
    let lock;
    try { lock = JSON.parse(text); } catch { throw new Error("PUI lifecycle lock is unreadable or being acquired"); }
    const pid = typeof lock === "object" && lock !== null ? lock.pid : lock;
    let active = Number.isInteger(pid) && pid > 0;
    if (active) { try { process.kill(pid, 0); } catch (error) { active = error.code !== "ESRCH"; } }
    if (active) throw new Error(`PUI update already in progress (PID ${pid})`);
    // A competing recovery can finish during the PID probe. Serialize only
    // stale replacement and recheck the exact owner before removing anything.
    const recovery = LOCK_FILE + ".recover";
    fs.writeFileSync(recovery, payload, { flag: "wx" });
    try {
      if (fs.readFileSync(LOCK_FILE, "utf8") !== text) throw new Error("PUI lifecycle lock ownership changed");
      fs.unlinkSync(LOCK_FILE);
      publish();
    } finally {
      fs.unlinkSync(recovery);
    }
  }
  return () => {
    if (fs.readFileSync(LOCK_FILE, "utf8") !== payload) throw new Error("PUI lifecycle lock ownership changed");
    fs.unlinkSync(LOCK_FILE);
  };
}

async function piWebHealthy() {
  try {
    const response = await fetch("http://127.0.0.1:30141/", { signal: AbortSignal.timeout(2000) });
    return response.ok;
  } catch { return false; }
}

const LEGACY_MAC_BUNDLE_FILES = ["Contents/Info.plist", "Contents/MacOS/PUI", "Contents/Resources/PUI.icns", "Contents/_CodeSignature/CodeResources"];
const MAC_BUNDLE_FILES = [...LEGACY_MAC_BUNDLE_FILES, "Contents/Resources/Assets.car"];

function validateMacState(text, manifest) {
  if (text === null) return null;
  const m = JSON.parse(text);
  if (m && Object.keys(m).sort().join() === "agent,files,mode,node,piweb,revision,url" &&
      (m.agent === null || (typeof m.agent === "string" && /^[a-f0-9]{64}$/.test(m.agent))) &&
      typeof m.node === "string" && path.isAbsolute(m.node) && typeof m.piweb === "string" &&
      path.isAbsolute(m.piweb) && path.basename(m.piweb) === "pi-web" && /^http:\/\/127\.0\.0\.1:\d+$/.test(m.url) &&
      m.files && typeof m.files === "object" && !Array.isArray(m.files)) {
    if (m.mode === "Web" && m.revision === 0 && !Object.keys(m.files).length) return m;
    const expected = macUsesCatalog(m.revision) ? MAC_BUNDLE_FILES : LEGACY_MAC_BUNDLE_FILES;
    if (m.mode === "Desktop" && Number.isSafeInteger(m.revision) && m.revision > 0 &&
        Object.keys(m.files).length === expected.length &&
        expected.every(f => typeof m.files[f] === "string" && /^[a-f0-9]{64}$/.test(m.files[f]))) return m;
  }
  throw Error("Invalid PUI app manifest " + manifest);
}

function macBundleFiles(bundle) {
  const files = {};
  function visit(file) {
    const stat = fs.lstatSync(file);
    const key = path.relative(bundle, file).split(path.sep).join("/");
    if (stat.isDirectory()) {
      if (key && !MAC_BUNDLE_FILES.some(name => name.startsWith(key + "/"))) throw Error("Unexpected Mac bundle directory");
      for (const name of fs.readdirSync(file)) visit(path.join(file, name));
    } else if (file !== bundle && stat.isFile() && stat.nlink === 1) {
      if (key === "__proto__") throw new Error("Unexpected Mac bundle entry");
      files[key] = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    } else {
      throw new Error("Unexpected link or special file in Mac bundle");
    }
  }
  visit(bundle);
  return files;
}

function macBundleMatches(bundle, files) {
  try {
    const actual = macBundleFiles(bundle);
    const executable = path.join(bundle, "Contents/MacOS/PUI");
    if (!actual["Contents/MacOS/PUI"] || !(fs.statSync(executable).mode & 0o100)) return false;
    fs.accessSync(executable, fs.constants.X_OK);
    return Object.keys(actual).length === Object.keys(files).length
      && Object.entries(actual).every(([key, value]) => files[key] === value);
  } catch { return false; }
}

function macLaunchAgentText(piweb, envPath) {
  if (!path.isAbsolute(piweb) || path.basename(piweb) !== "pi-web"
    || !envPath.startsWith(path.dirname(piweb) + ":") || /[\r\n\0]/.test(piweb + envPath)) {
    throw new Error("Invalid Mac LaunchAgent paths");
  }
  const xml = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.pui.piweb</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(piweb)}</string>
    <string>--no-open</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PI_WEB_SKIP_VERSION_CHECK</key><string>1</string>
    <key>PATH</key><string>${xml(envPath)}</string>
  </dict>
</dict>
</plist>
`;
}

function macAgentProgram(plist) {
  const stat = fs.lstatSync(plist, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unverified Pi Web LaunchAgent");
  return macAgentProgramFromText(fs.readFileSync(plist, "utf8"));
}

function macAgentProgramFromText(text) {
  const values = [...text.matchAll(/<string>([^<]*)<\/string>/g)].map(([, value]) =>
    value.replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&amp;", "&"));
  if (values.length === 5 && text === macLaunchAgentText(values[1], values[4])) return values[1];
  throw new Error("Unverified Pi Web LaunchAgent");
}

function macPathLauncher(envPath) {
  return envPath.split(":").filter(dir => path.isAbsolute(dir))
    .map(dir => path.join(dir, "pi-web")).find(file => fs.existsSync(file));
}

function macLegacyAgentMatches(plist, envPath = process.env.PATH || "") {
  try {
    const program = macAgentProgram(plist);
    const preserved = path.resolve(path.dirname(plist), "../Application Support/PUI/unowned-launch-agent");
    if (fs.lstatSync(preserved, { throwIfNoEntry: false }) || !program || program !== macPathLauncher(envPath)) return false;
    const text = fs.readFileSync(plist, "utf8");
    // The original installer prepended the shim directory to PATH. A worker
    // spawned by Pi Web already inherits that exact prefixed value.
    return text === macLaunchAgentText(program, path.dirname(program) + ":" + envPath)
      || text === macLaunchAgentText(program, envPath);
  } catch { return false; }
}

function macLaunchAgentMatches(plist, piweb) {
  try {
    const program = macAgentProgram(plist);
    return !!program && (!piweb || program === piweb);
  } catch { return false; }
}

// The installed updater has no checkout. Only the per-user record selects the
// implementation. Never take an executable path or arguments from that file.
function desktopLauncher(local, action) {
  const marker = path.join(local, "PUI", "app-mode.json");
  const invalid = () => { throw new Error("Invalid Windows app-mode record"); };
  const folder = fs.lstatSync(path.dirname(marker), { throwIfNoEntry: false });
  if (folder && !folder.isDirectory()) invalid();
  const stat = fs.lstatSync(marker, { throwIfNoEntry: false });
  // Undefined denotes an unrecorded legacy installation. Explicit Web returns
  // null and can be launched even when startup registration was disabled.
  if (!stat) return undefined;
  if (!stat.isFile() || stat.nlink !== 1) invalid();
  const record = JSON.parse(fs.readFileSync(marker, "utf8").replace(/^\uFEFF/, ""));
  const shape = (value, keys) => value && typeof value === "object" && !Array.isArray(value)
    && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());
  const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  if (!shape(record, ["mode", "revision", "files", "shortcuts"])) invalid();
  const { mode, revision, files, shortcuts } = record;
  if (mode === "Web") {
    if (revision !== 0 || !shape(files, []) || !shape(shortcuts, [])) invalid();
    return null;
  }
  const names = ["PUI.exe", "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll", "WebView2Loader.dll", "LICENSE.txt"];
  if (mode !== "Desktop" || !Number.isSafeInteger(revision) || revision < 1 || !shape(files, names)
    || !shape(shortcuts, ["menu", "startup"]) || !hash(shortcuts.menu)
    || !(shortcuts.startup === null || hash(shortcuts.startup))) invalid();
  const root = path.join(local, "Programs", "PUI");
  if (!fs.lstatSync(path.dirname(root)).isDirectory() || !fs.lstatSync(root).isDirectory()) invalid();
  for (const name of names) {
    const file = path.join(root, name);
    const entry = fs.lstatSync(file);
    if (!hash(files[name]) || !entry.isFile() || entry.nlink !== 1
      || crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== files[name]) {
      throw new Error(`PUI desktop artifact is modified: ${name}`);
    }
  }
  const arg = action === "restart" ? "--restart" : action === "quit" ? "--quit" : "--ensure-update";
  return { file: path.join(root, "PUI.exe"), args: [arg], stopsExisting: true, recovery: null, newProcessGroup: true };
}

// Windows must keep the console allocated by cmd.exe hidden so Pi Web's Next.js
// child inherits that hidden console. Detaching cmd.exe itself leaves it without
// a console, which lets the later node process allocate a new visible window.
// The canonical Startup VBS supplies the required hidden window style, while this
// worker's HTTP health gate observes whether its asynchronous launch succeeded.
// Supervisor-based POSIX specs stop the existing instance themselves, and each one
// carries the recovery launch that revives a job the lifecycle script booted out of
// its supervisor domain (`launchctl unload` / `systemctl --user stop`).
function piWebLaunchSpec(overrides = {}) {
  const platform = overrides.platform || process.platform;
  const exists = overrides.existsSync || ((p) => fs.existsSync(p));
  const read = overrides.readFileSync || ((p) => fs.readFileSync(p, "utf8"));
  const home = overrides.home || os.homedir();
  if (platform === "win32") {
    const local = overrides.localAppData || process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const desktop = desktopLauncher(local, overrides.action);
    if (desktop || overrides.action === "quit") return desktop;
    const appData = overrides.appData || process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const piWebCmd = overrides.piWebCmd || path.join(appData, "npm", "pi-web.cmd");
    const launcherVbs = overrides.launcherVbs || path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "pui-piweb.vbs");
    const expectedVbs = `Set WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run "cmd /c set PI_WEB_SKIP_VERSION_CHECK=1&&""${piWebCmd}"" --no-open", 0, False`;
    if (!exists(piWebCmd)) throw new Error(`Pi Web launcher is missing: ${piWebCmd}`);
    if (!exists(launcherVbs)) {
      if (desktop !== null) throw new Error(`Pi Web hidden launcher is missing: ${launcherVbs}`);
      if (!path.isAbsolute(piWebCmd) || /["\r\n]/.test(piWebCmd)) throw new Error("Invalid Pi Web launcher path");
      // Preserve the no-autostart choice. A short-lived PowerShell process
      // gives the npm shim a hidden console without installing a Startup VBS.
      const command = `$ErrorActionPreference = 'Stop'
$env:PI_WEB_SKIP_VERSION_CHECK = '1'
$shell = New-Object -ComObject WScript.Shell
exit $shell.Run('"%ComSpec%" /d /v:off /s /c ""%PUI_WEB_CMD%" --no-open"', 0, $false)`;
      return {
        file: path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")],
        piWebCmd, stopsExisting: false, recovery: null,
      };
    }
    const registration = read(launcherVbs);
    if (registration !== expectedVbs && registration !== expectedVbs.replace("\r\n", "\n")) {
      throw new Error(`Pi Web hidden launcher is modified: ${launcherVbs}`);
    }
    return { file: overrides.wscriptExecutable || "wscript.exe", args: [launcherVbs], stopsExisting: false, recovery: null };
  }
  // A generic command cannot verify a loaded job or listener. Darwin callers
  // must use macControl, including update and rollback recovery.
  if (platform === "darwin") throw new Error("Mac launch requires verified runtime control");
  if (platform === "linux") {
    const unit = path.join(home, ".config", "systemd", "user", "pui-piweb.service");
    if (exists(unit)) {
      return {
        file: "systemctl",
        args: ["--user", "restart", "pui-piweb"],
        stopsExisting: true,
        recovery: { file: "systemctl", args: ["--user", "start", "pui-piweb"] },
      };
    }
  }
  // Without a supervisor the launcher serves Pi Web in the foreground, so it can only
  // be started detached and fire-and-forget: no launcher exit status ever arrives.
  return { file: "pi-web", args: ["--no-open"], stopsExisting: false, recovery: null, detached: true };
}

const LAUNCHER_STDERR_LIMIT = 2000;

function launcherCommand(spec) {
  return [spec.file, ...(spec.args || [])].join(" ");
}

// Run one launcher command and report what it actually did. A non-zero exit is a
// normal outcome here: the caller decides whether a recovery launch is required.
function runLauncher(spec) {
  return new Promise((resolve) => {
    const base = { command: launcherCommand(spec), code: null, signal: null };
    let settled = false;
    let stderr = "";
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve({ ...base, ...result, stderr: stderr.trim() });
    };
    let child;
    try {
      // Desktop waits for startup but leaves the backend running after this
      // worker exits. Keep it outside the Node worker's Windows job object.
      const env = { ...process.env };
      if (spec.piWebCmd) env.PUI_WEB_CMD = spec.piWebCmd;
      if (spec.requireIdle !== undefined) env.PUI_QUIT_REQUIRE_IDLE = spec.requireIdle ? "1" : "0";
      child = spawn(spec.file, spec.args || [], {
        env,
        stdio: spec.newProcessGroup ? "ignore" : ["ignore", "pipe", "pipe"],
        windowsHide: true, detached: spec.newProcessGroup === true,
      });
    } catch (error) {
      finish({ error });
      return;
    }
    child.stderr?.on("data", (chunk) => {
      if (stderr.length >= LAUNCHER_STDERR_LIMIT) return;
      stderr = (stderr + chunk.toString()).slice(0, LAUNCHER_STDERR_LIMIT);
    });
    child.on("error", (error) => finish({ error }));
    child.on("close", (code, signal) => finish({ code, signal }));
  });
}

// Detached launcher for compositions without a supervisor. Its spawn result is
// observed so a missing binary still reports an error, but its lifetime is not.
async function startDetachedLauncher(spec) {
  const base = { command: launcherCommand(spec), code: null, signal: null, stderr: "", detached: true };
  let child;
  try {
    child = spawn(spec.file, spec.args || [], { detached: true, stdio: "ignore", windowsHide: true, env: spec.env });
  } catch (error) {
    return { ...base, error };
  }
  child.on("error", () => {});
  child.unref();
  const error = await new Promise((resolve) => {
    child.once("spawn", () => resolve(null));
    child.once("error", (spawnError) => resolve(spawnError));
  });
  return error ? { ...base, error } : base;
}

function launcherSucceeded(attempt) {
  return !attempt.error && (attempt.detached ? true : attempt.code === 0);
}

// A failed primary launch is not the end of the recovery path, so relaunch reports
// every attempt instead of throwing: callers gate success on Pi Web health anyway.
async function relaunchPiWeb(spec = piWebLaunchSpec()) {
  const attempts = [spec.detached ? await startDetachedLauncher(spec) : await runLauncher(spec)];
  if (!launcherSucceeded(attempts[0]) && spec.recovery) attempts.push(await runLauncher(spec.recovery));
  return { ok: attempts.some(launcherSucceeded), attempts };
}

async function ensurePiWebRunning(options = {}) {
  if ((options.platform || process.platform) === "darwin") {
    await macControl("recover", options);
    return { ok: true, attempts: [] };
  }
  const healthy = options.piWebHealthy || piWebHealthy;
  const relaunch = options.relaunchPiWeb || relaunchPiWeb;
  if (await healthy()) return { ok: true, attempts: [] };
  return relaunch();
}

function isLauncherFailure(attempt) {
  if (attempt.detached) return Boolean(attempt.error);
  return Boolean(attempt.error || attempt.signal || (typeof attempt.code === "number" && attempt.code !== 0));
}

function describeLauncherAttempt(attempt) {
  const detail = attempt.stderr ? `: ${attempt.stderr}` : "";
  if (attempt.error) return `${attempt.command} failed: ${attempt.error.message}${detail}`;
  if (typeof attempt.code === "number") return `${attempt.command} exited ${attempt.code}${detail}`;
  if (attempt.signal) return `${attempt.command} was terminated by ${attempt.signal}${detail}`;
  return `${attempt.command} did not report an exit status`;
}

function launcherFailureDetails(launch) {
  const failures = ((launch && launch.attempts) || []).filter(isLauncherFailure);
  return failures.length ? ` (${failures.map(describeLauncherAttempt).join("; ")})` : "";
}

function scriptEnvironment(clearFailureInjection = false, canDefer = false) {
  const env = { ...process.env, PUI_APPLY_STAGED: "1", PUI_NONINTERACTIVE: "1" };
  // The installed-identity requirement belongs to the detached worker running the
  // installed extension; a staged release tree has no certified lib/manifest.json
  // beside its own updater copy, so its lifecycle scripts must not inherit it.
  delete env.PUI_REQUIRE_INSTALLED_IDENTITY;
  delete env.PUI_CAN_DEFER_IDLE;
  delete env.PUI_CONFIG_SNAPSHOT;
  if (canDefer && !clearFailureInjection) env.PUI_CAN_DEFER_IDLE = "1";
  if (clearFailureInjection) delete env.PUI_FAIL_AT;
  return env;
}

const SCRIPT_CAPTURE_LIMIT = 16 * 1024 * 1024;

function readCapturedFd(fd, limit = SCRIPT_CAPTURE_LIMIT) {
  const size = Math.min(fs.fstatSync(fd).size, limit);
  if (size <= 0) return "";
  const buffer = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const bytes = fs.readSync(fd, buffer, offset, size - offset, offset);
    if (bytes === 0) break;
    offset += bytes;
  }
  return buffer.subarray(0, offset).toString("utf8");
}

function runScript(repoRoot, args = [], options = {}) {
  const windows = process.platform === "win32";
  const command = windows ? "powershell.exe" : "bash";
  const script = path.join(repoRoot, windows ? "update.ps1" : "update.sh");
  const scriptArgs = windows ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-ApplyStaged"] : [script, "--apply-staged"];
  const capture = Boolean(options.logFile);
  const env = scriptEnvironment(options.clearFailureInjection, capture && options.canDefer);
  if (options.snapshotRoot) env.PUI_CONFIG_SNAPSHOT = options.snapshotRoot;
  if (capture) {
    // Capture via a temp file in os.tmpdir() instead of pipes: on Windows,
    // libuv spawns with bInheritHandles=TRUE, so detached grandchildren
    // (guard processes) inherit pipe write handles and deadlock spawnSync.
    const captureFile = path.join(os.tmpdir(), `pui-script-${crypto.randomUUID()}.log`);
    const fd = fs.openSync(captureFile, "wx+", 0o600);
    let result;
    let output = "";
    try {
      result = spawnSync(command, [...scriptArgs, ...args], {
        windowsHide: true,
        stdio: ["ignore", fd, fd],
        env,
      });
      output = readCapturedFd(fd);
    } finally {
      try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(captureFile); } catch {}
    }
    try {
      fs.appendFileSync(options.logFile, `\n=== ${options.label || path.basename(repoRoot)} ===\n${output}`);
      if (output) process.stdout.write(output);
      if (result.error) throw result.error;
      if (result.status === 0) return;
      const detail = output.trim().split(/\r?\n/).filter(Boolean).slice(-4).join(" | ");
      throw new Error(`PUI apply failed with exit ${result.status}${detail ? `: ${detail}` : ""}`);
    } catch (error) {
      // Preserve the child's mutation boundary even when the log is unwritable.
      // A failing child can also use these exit codes after mutation.
      const busy = result.status === 75 && (
        /^\s*active Pi Web sessions appeared; update deferred without stopping them\s*$/m.test(output) ||
        /^\s*standalone Pi became active; update deferred without stopping it\s*$/m.test(output)
      );
      const rejected = result.status === 76 && /^\s*PUI update aborted before mutation\s*$/m.test(output);
      if (options.canDefer && (busy || rejected)) error.preflightAborted = true;
      throw error;
    }
  }
  const result = spawnSync(command, [...scriptArgs, ...args], { windowsHide: true, stdio: "inherit", env });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`PUI apply failed with exit ${result.status}`);
}

function globalPackageRoot() {
  const windows = process.platform === "win32";
  const result = spawnSync(windows ? "cmd.exe" : "npm", windows ? ["/d", "/c", "npm root -g"] : ["root", "-g"], {
    encoding: "utf8", windowsHide: true, timeout: 30000,
  });
  if (result.status !== 0 || !path.isAbsolute(result.stdout.trim())) throw new Error("Cannot locate global packages after rollback");
  return result.stdout.trim();
}

function validatePackageVersions(stack, globalRoot = globalPackageRoot(), modules = PACKAGE_ROOT) {
  stack = effectiveStack(stack);
  for (const [key, pkg] of Object.entries(stack.upstream)) {
    // Playwright is an npx config pin, not a persistent Pi package.
    const global = key === "agentRuntime" || key === "gui";
    if (!global && !stack.piPackages.includes(`npm:${pkg.npm}@${pkg.version}`)) continue;
    const dir = path.join(global ? globalRoot : modules, pkg.npm);
    if (packageVersion(dir, { name: pkg.npm }) !== pkg.version) throw new Error(`Rollback did not restore ${pkg.npm}@${pkg.version}`);
  }
}

async function rollbackScriptWithRecovery(options) {
  let scriptError = null;
  try { options.runScript(); }
  catch (error) { scriptError = error; }
  try {
    await options.validatePackages();
    await options.ensurePiWebRunning();
    // A historical lifecycle script may have completed composition restoration
    // and failed only at its own restart boundary. Accept that case solely when
    // the restored certified identity and live update bridge validate.
    if (scriptError) await options.validateInstalled(options.version);
  } catch (recoveryError) {
    if (scriptError) throw new Error(`${scriptError.message}; recovery validation failed: ${recoveryError.message}`);
    throw recoveryError;
  }
  if (scriptError && !/VBS restart failed|could not launch pi-web hidden|pi-web did not reach stable running state|managed pi-web service did not reach running state|Pi Web could not be restarted after the update|failed to restart .*pi.?web/i.test(scriptError.message)) throw scriptError;
}

async function fetchJson(url) {
  const response = await fetch(url, { headers: { Accept: "application/vnd.github+json", "User-Agent": "PUI updater" }, signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`);
  return response.json();
}

async function fetchBuffer(url) {
  const response = await fetch(url, { headers: { "User-Agent": "PUI updater" }, signal: AbortSignal.timeout(30000), redirect: "follow" });
  if (!response.ok) throw new Error(`Download returned HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function validateNpmAvailability(managed) {
  await Promise.all(Object.values(managed).map(async (spec) => {
    const separator = spec.lastIndexOf("@");
    const name = spec.slice(0, separator);
    const version = spec.slice(separator + 1);
    const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}/${version}`, { method: "HEAD", signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`npm does not provide ${name}@${version}`);
  }));
}

async function stageRelease(version, transactionRoot, gateFile = null) {
  assertNotCancelled(gateFile);
  const release = await fetchJson(`https://api.github.com/repos/Anbeeld/PUI/releases/tags/v${version}`);
  assertNotCancelled(gateFile);
  if (release.draft || release.prerelease || release.tag_name !== `v${version}`) throw new Error(`v${version} is not a stable matching PUI release`);
  const archive = path.join(transactionRoot, `pui-v${version}.tar.gz`);
  fs.writeFileSync(archive, await fetchBuffer(`https://github.com/Anbeeld/PUI/archive/refs/tags/v${version}.tar.gz`));
  assertNotCancelled(gateFile);
  const destination = path.join(transactionRoot, `v${version}`);
  fs.mkdirSync(destination);
  const extracted = spawnSync("tar", ["-xzf", archive, "-C", destination], { encoding: "utf8", windowsHide: true });
  assertNotCancelled(gateFile);
  if (extracted.status !== 0) throw new Error(`Could not extract PUI v${version}: ${extracted.stderr}`);
  const entries = fs.readdirSync(destination, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  if (entries.length !== 1) throw new Error(`Unexpected PUI v${version} archive layout`);
  const repoRoot = path.join(destination, entries[0].name);
  const manifest = loadRelease(repoRoot);
  const errors = validateRelease(manifest);
  if (manifest.version !== version) errors.push(`tag v${version} does not match package.json ${manifest.version}`);
  for (const required of ["update.ps1", "update.sh", "doctor.ps1", "doctor.sh", "lib/pui-updater.js"]) {
    if (!fs.existsSync(path.join(repoRoot, required))) errors.push(`missing required release file ${required}`);
  }
  if (errors.length) throw new Error(errors.join("; "));
  await validateNpmAvailability(manifest.managed);
  assertNotCancelled(gateFile);
  return { repoRoot, manifest };
}

async function piWebBusy(options = {}) {
  const fetchImpl = options.fetch || fetch;
  const response = await fetchImpl("http://127.0.0.1:30141/api/agent/running", { cache: "no-store", signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const state = await response.json();
  const children = options.legacy && state?.subagentsActiveSessionIds === undefined ? [] : state?.subagentsActiveSessionIds;
  if (!Array.isArray(state?.runningSessionIds) || !Array.isArray(children)) {
    throw Object.assign(new Error("invalid activity response"), { invalid: true });
  }
  return Boolean(state.runningSessionIds.length || children.length);
}

async function piWebIdle(options = {}) {
  const processList = options.listPiWebProcesses || listPiWebProcesses;
  assertNotCancelled(options.cancelGateFile);
  try {
    if (await piWebBusy(options)) throw Object.assign(new Error("Pi Web is busy"), { busy: true });
  } catch (error) {
    if (error.cancelled || error.invalid) throw error;
    if (error.busy) {
      assertNotCancelled(options.cancelGateFile);
      await (options.delay || delay)(2000);
      assertNotCancelled(options.cancelGateFile);
      return piWebIdle(options);
    }
    let processes;
    try { processes = processList(); }
    catch (processError) { throw new Error(`Could not verify Pi Web idle state: ${error.message}; process inspection failed: ${processError.message}`); }
    if (processes.length === 0) return;
    throw new Error(`Could not verify Pi Web idle state: ${error.message}`);
  }
}

function isStandalonePiCommand(line) {
  if (/@agegr[\\/]pi-web|pui-updater/i.test(line)) return false;
  return /[\\/]node_modules[\\/]@earendil-works[\\/]pi-coding-agent[\\/]/i.test(line)
    || /(?:^|[\\/\s])pi(?:\.cmd|\.exe)?(?:\s|$)/i.test(line);
}

async function standalonePiBusy() {
  const result = process.platform === "win32"
    ? spawnSync("powershell.exe", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Select-Object -ExpandProperty CommandLine"], { encoding: "utf8", windowsHide: true })
    : spawnSync("ps", ["-eo", "args="], { encoding: "utf8", windowsHide: true });
  if (result.status !== 0) throw new Error("Could not inspect standalone Pi processes");
  return result.stdout.split(/\r?\n/).some(isStandalonePiCommand);
}

// Next.js retitles its server process, so a live Pi Web also appears as a bare
// `next-server (v16.3.1)` command line whose parent is the managed shim.
const NEXT_SERVER_TITLE = /^next-server(?:\s|$)/;

function isPiWebProcess(line) {
  return /[\\/]node_modules[\\/]@agegr[\\/]pi-web[\\/]/i.test(line)
    || /[\\/]bin[\\/]pi-web(?:\.js)?(?=[\s"']|$)/i.test(line);
}

function listPiWebProcesses(options = {}) {
  const platform = options.platform || process.platform;
  const run = options.spawnSync || spawnSync;
  const windows = platform === "win32";
  const result = windows
    ? run("powershell.exe", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)|$($_.CommandLine)\" }"], { encoding: "utf8", windowsHide: true })
    : run("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8", windowsHide: true });
  if (result.status !== 0) throw new Error("Could not inspect running processes");
  const entries = [];
  for (const raw of result.stdout.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    if (windows) {
      const sep = raw.indexOf("|");
      if (sep < 0) continue;
      const pid = Number(raw.slice(0, sep));
      const cmdLine = raw.slice(sep + 1);
      if (Number.isInteger(pid) && pid > 0 && isPiWebProcess(cmdLine)) entries.push({ pid, line: cmdLine });
      continue;
    }
    const match = raw.match(/^\s*(\d+)\s+(\d+)\s+([\s\S]*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (Number.isInteger(pid) && pid > 0) entries.push({ pid, ppid: Number(match[2]), line: match[3] });
  }
  if (windows) return entries;
  // Only the retitled child of a matched Pi Web root is added: unrelated children
  // such as the detached update worker must never look like a live Pi Web.
  const roots = entries.filter((entry) => isPiWebProcess(entry.line));
  const rootPids = new Set(roots.map((entry) => entry.pid));
  const retitled = entries.filter((entry) => !rootPids.has(entry.pid) && rootPids.has(entry.ppid) && NEXT_SERVER_TITLE.test(entry.line.trim()));
  return [...roots, ...retitled].map(({ pid, line }) => ({ pid, line }));
}

function killPiWebProcesses(options = {}) {
  const list = options.listPiWebProcesses || listPiWebProcesses;
  const kill = options.kill || ((pid, signal) => process.kill(pid, signal));
  for (const { pid } of list()) {
    if (pid === process.pid) continue;
    try { kill(pid, "SIGKILL"); } catch {}
  }
}

// Keep command lines inside PowerShell. With no checkout or extra files in the
// installed extension, hold verified process handles through the entire stop
// operation so a recycled PID cannot redirect termination to another process.
const WINDOWS_STOP_MANAGED = String.raw`
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:APPDATA 'npm\node_modules\@agegr\pi-web'
$entry = Join-Path $root 'bin\pi-web.js'
$next = Join-Path $root 'node_modules\next\dist\bin\next'
$port = [int]$env:PUI_CONTROL_PORT
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$all = Get-CimInstance Win32_Process -Filter ('SessionId=' + (Get-Process -Id $PID).SessionId)
$byParent = $all | Group-Object ParentProcessId -AsHashTable -AsString
function Get-NodeScript($row) {
  if ($row.Name -ne 'node.exe' -or $row.CommandLine -notmatch '^\s*(?:"[^"]+"|\S+)\s+(?:"([^"]+)"|(\S+))\s*(.*)$') { return }
  $scriptPath = $Matches[1] + $Matches[2]
  $arguments = $Matches[3]
  if ($scriptPath -notmatch '^(?:[A-Z]:[\\/]|\\\\)') { return }
  return @{ path = [IO.Path]::GetFullPath($scriptPath); arguments = $arguments }
}
function Get-VerifiedHandle($row) {
  $proc = Get-Process -Id $row.ProcessId -ErrorAction SilentlyContinue
  if (!$proc) { return }
  $null = $proc.Handle
  if ($proc.HasExited -or [Math]::Abs(($proc.StartTime - $row.CreationDate).TotalMilliseconds) -gt 1) { return }
  if ((Invoke-CimMethod -InputObject $row -MethodName GetOwnerSid).Sid -ne $me) { throw 'Unverified Pi Web process owner' }
  return $proc
}
# Walk only the managed server's active workload. Skip detached lifecycle
# commands, independent Pi agents and other applications with their subtrees.
function Get-Workload($parent, $kind) {
  foreach ($row in $byParent[[string]$parent.ProcessId]) {
    if ($row.CreationDate -lt $parent.CreationDate -or !$row.CommandLine) { continue }
    $line = $row.CommandLine
    if ($line -match '(?:^|[\\/\s"])(?:pi(?:\.cmd|\.exe)?|PUI\.exe|(?:pui-)?updater\.js)(?:[\s"]|$)|@earendil-works[\\/]pi-coding-agent[\\/]') { continue }
    $js = Get-NodeScript $row
    if ($js -and $js.arguments -eq '--headless --browser chrome --isolated' -and
        $js.path -match '\\node_modules\\@playwright\\mcp\\cli\.js$') {
      $childKind = 'mcp'
    } elseif ($kind -in 'server','shell' -and $js -and $js.path -match '\\node_modules\\npm\\bin\\npx-cli\.js$' -and
              # npx.cmd can forward each token in quotes. Keep grouped arguments distinct.
              ($js.arguments -replace '(?<!\S)"([^"\s]+)"(?!\S)', '$1') -match '^-y @playwright/mcp@\d+\.\d+\.\d+ --headless --browser chrome --isolated$') {
      $childKind = 'npx'
    # npm runs the Playwright shim via cmd. Only the MCP CLI owns browser children.
    } elseif ($kind -eq 'npx' -and $row.Name -eq 'cmd.exe' -and
              $line -match '^\s*(?:"[^"]+"|\S+)\s+/d /s /c ("?)playwright-mcp --headless --browser chrome --isolated\1$') {
      $childKind = 'mcp-shell'
    } elseif ($kind -eq 'mcp' -and $row.Name -in 'chrome.exe','chrome-headless-shell.exe','headless_shell.exe','chromium.exe') {
      $childKind = 'mcp'
    } elseif ($kind -in 'server','shell' -and $row.Name -in 'bash.exe','sh.exe','cmd.exe','powershell.exe','pwsh.exe' -and $line -match '\s(?:-c|-lc|-Command|/c)\s') {
      $childKind = 'shell'
    } else { continue }
    $handle = Get-VerifiedHandle $row
    if ($handle) {
      Get-Workload $row $childKind
      $handle
    }
  }
}
$pairs = @()
foreach ($launcher in $all) {
  $js = Get-NodeScript $launcher
  if (!$js -or $js.path -ne $entry) { continue }
  foreach ($child in $byParent[[string]$launcher.ProcessId]) {
    $server = Get-NodeScript $child
    if (!$server -or $server.path -ne $next -or $server.arguments -ne "start -p $port -H 127.0.0.1" -or $child.CreationDate -lt $launcher.CreationDate) { continue }
    $wrapper = Get-VerifiedHandle $launcher
    $backend = Get-VerifiedHandle $child
    if ($wrapper -and $backend) {
      $pairs += @{ launcher = $wrapper; server = $backend; jobs = @(Get-Workload $child 'server') }
    }
  }
}
if ($pairs.Count -gt 1) { throw 'Ambiguous Pi Web ownership' }
function Test-Listening {
  return [bool]([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() |
    Where-Object { $_.Port -eq $port -and $_.Address.ToString() -in '127.0.0.1','0.0.0.0','::' })
}
if (Test-Listening) {
  $owners = @(Get-NetTCPConnection -LocalPort $port -State Listen |
    Where-Object { $_.LocalAddress -in '127.0.0.1','0.0.0.0','::' } |
    Select-Object -ExpandProperty OwningProcess -Unique)
  if ($pairs.Count -ne 1 -or $owners.Count -ne 1 -or $owners[0] -ne $pairs[0].server.Id) {
    throw 'Pi Web endpoint is occupied by an unverified process'
  }
}
function Stop-Verified($proc) {
  if (!$proc.HasExited) {
    try { $proc.Kill() } catch { if (!$proc.HasExited) { throw } }
    if (!$proc.WaitForExit(5000)) { throw 'Pi Web process did not stop' }
  }
}
foreach ($pair in $pairs) {
  # The desktop mutex and process verification can outlast an earlier idle sample.
  if ($env:PUI_QUIT_REQUIRE_IDLE -eq '1') {
    $state = Invoke-RestMethod "http://127.0.0.1:$port/api/agent/running" -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 3
    if ($state -is [pscustomobject] -and !$state.PSObject.Properties['subagentsActiveSessionIds'] -and
        (Test-Path -LiteralPath (Join-Path $root 'package.json') -PathType Leaf) -and
        (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version -ceq '0.8.11') {
      $state | Add-Member NoteProperty subagentsActiveSessionIds @()
    }
    if ($state -isnot [pscustomobject] -or $state.runningSessionIds -isnot [array] -or $state.subagentsActiveSessionIds -isnot [array]) {
      throw 'Invalid activity response from Pi Web'
    }
    if ($state.runningSessionIds.Count -or $state.subagentsActiveSessionIds.Count) {
      exit 75
    }
  }
  Stop-Verified $pair.launcher
  # Pi Web ties Next's lifetime to launcher IPC. Allow its shutdown deadline.
  if (!$pair.server.WaitForExit(5500)) { Stop-Verified $pair.server }
  foreach ($job in $pair.jobs) { Stop-Verified $job }
}
if (Test-Listening) { throw 'Pi Web endpoint remains occupied. No unverified process was stopped.' }
`;

function stopManagedPiWeb({ appData = process.env.APPDATA, port = 30141, requireIdle = false } = {}) {
  if (process.platform !== "win32") throw new Error("Managed desktop shutdown requires Windows");
  const ps = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = spawnSync(ps, ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_STOP_MANAGED], {
    encoding: "utf8", windowsHide: true, timeout: 60000,
    env: { ...process.env, APPDATA: appData, PUI_CONTROL_PORT: String(port), PUI_QUIT_REQUIRE_IDLE: requireIdle ? "1" : "0" },
  });
  if (result.error) throw result.error;
  if (result.status === 75) throw Object.assign(new Error("Pi Web has active work. Choose Quit PUI again to confirm."), { exitCode: 75 });
  if (result.status !== 0) throw new Error(`Could not stop managed Pi Web: ${result.stderr.trim()}`);
}

// Inspect only the configured listener and its launcher. A port match, a
// retitled Next.js process, or a parent PID alone never authorizes shutdown.
function macRun(file, args) {
  return spawnSync(file, args, { encoding: "utf8", timeout: 10000, windowsHide: true });
}

function macDisabled(run = macRun, uid = os.userInfo().uid) {
  const result = run("/bin/launchctl", ["print-disabled", "gui/" + uid]);
  if (result.status !== 0) throw new Error("Could not inspect disabled LaunchAgents");
  return /^\s*"com\.pui\.piweb"\s*=>\s*disabled\s*$/m.test(result.stdout);
}

function macListener(run) {
  const result = run("/usr/sbin/lsof", ["-nP", "-iTCP:30141", "-sTCP:LISTEN", "-Fp"]);
  if (result.status === 1 && !result.stdout && !result.stderr) return null;
  const pids = result.stdout?.match(/^p\d+$/gm);
  if (result.status !== 0 || pids?.length !== 1) throw new Error("Could not identify a unique Pi Web listener");
  return Number(pids[0].slice(1));
}

function macPiWebScript(piweb) {
  const script = piweb && fs.existsSync(piweb) && fs.realpathSync(piweb);
  if (!script || !script.endsWith("/node_modules/@agegr/pi-web/bin/pi-web.js")) throw new Error("Missing or unverified Pi Web launcher");
  return script;
}

function macLauncher(run, uid, pid, piweb) {
  const reject = () => { throw new Error("Pi Web endpoint is occupied by an unverified process"); };
  function row(id) {
    const result = run("/bin/ps", ["-ww", "-p", String(id), "-o", "pid=,uid=,ppid=,args="]);
    if (result.status !== 0) reject();
    for (const line of result.stdout.split("\n")) {
      const fields = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
      if (fields && Number(fields[1]) === id && Number(fields[2]) === uid) {
        return { parent: Number(fields[3]), command: fields[4].trim() };
      }
    }
    reject();
  }
  const script = macPiWebScript(piweb);
  const root = path.dirname(path.dirname(script));
  const server = row(pid);
  const next = root + "/node_modules/next/dist/bin/next start -p 30141 -H 127.0.0.1";
  if (!NEXT_SERVER_TITLE.test(server.command) && !server.command.endsWith(" " + next)) reject();
  const cwd = run("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]);
  if (cwd.status !== 0 || !cwd.stdout.split("\n").includes("n" + root)) reject();
  const launcher = row(server.parent);
  if (![piweb, script].some(entry => ["", " --no-open"].some(args => {
    const suffix = " " + entry + args;
    return launcher.command.endsWith(suffix) && /^(?:\/.*\/)?node$/.test(launcher.command.slice(0, -suffix.length));
  }))) reject();
  return server.parent;
}

async function macHealth(options = {}) {
  const home = options.home || os.homedir();
  const version = options.version || readCertifiedManifest(path.join(home, ".pi/agent/extensions/pui-update/manifest.json")).puiVersion;
  const request = options.fetch || fetch;
  const attempts = options.healthAttempts ?? 30;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const get = endpoint => request("http://127.0.0.1:30141" + endpoint, { redirect: "error", signal: AbortSignal.timeout(3000) });
      const [root, bridge] = await Promise.all([get("/"), get("/api/app-update?identity=1"), piWebBusy(options)]);
      if (root.status === 200 && bridge.ok && (await bridge.json()).currentVersion === version) return;
    } catch (error) {
      if (error.invalid) throw error;
    }
    if (attempt + 1 < attempts) await delay(options.healthDelayMs ?? 2000);
  }
  throw new Error("Pi Web or the installed PUI bridge did not become healthy");
}

// Both modes keep the existing user LaunchAgent when enabled. When disabled,
// the verified npm shim forwards SIGTERM and supervises its own Next.js child.
async function macControl(action, options = {}) {
  const home = options.home || os.homedir();
  const uid = options.uid ?? os.userInfo().uid;
  const run = options.run || macRun;
  if (!["start", "ensure", "restart", "quit", "stop", "recover", "inspect"].includes(action)) throw new Error("Invalid Mac lifecycle command");
  const marker = path.join(home, "Library/Application Support/PUI/app-mode.json");
  const bundle = path.join(home, "Applications/PUI.app");
  const plist = path.join(home, "Library/LaunchAgents/com.pui.piweb.plist");
  const agent = macAgentProgram(plist);
  let state;
  if (fs.lstatSync(marker, { throwIfNoEntry: false })) {
    const stat = fs.lstatSync(marker);
    if (!stat.isFile() || stat.nlink !== 1 || !fs.lstatSync(path.dirname(marker)).isDirectory()) throw new Error("Invalid Mac app-mode file");
    state = validateMacState(fs.readFileSync(marker, "utf8"), marker);
    if (state.url !== "http://127.0.0.1:30141") throw new Error("Invalid Mac app-mode endpoint");
    if (agent && (state.piweb !== agent || state.agent !== crypto.createHash("sha256").update(fs.readFileSync(plist)).digest("hex"))) {
      throw new Error("Conflicting Pi Web LaunchAgent");
    }
  }
  const desktop = state?.mode === "Desktop";
  if (action === "ensure" && !desktop) throw new Error("PUI Desktop is not installed");
  const executable = path.join(bundle, "Contents/MacOS/PUI");
  if (action !== "stop" && desktop && (!macBundleMatches(bundle, state.files)
    || !fs.lstatSync(path.dirname(bundle)).isDirectory())) {
    throw new Error("Modified Mac app bundle");
  }
  const envPath = options.envPath ?? process.env.PATH ?? "";
  if (agent && !state && !macLegacyAgentMatches(plist, envPath)) throw new Error("Unverified legacy Pi Web LaunchAgent");
  const piweb = agent || state?.piweb || macPathLauncher(envPath);
  const label = "gui/" + uid + "/com.pui.piweb";
  const job = run("/bin/launchctl", ["print", label]);
  const loaded = job.status === 0;
  if (!loaded && job.status !== 113) throw new Error("Cannot inspect Pi Web LaunchAgent");
  if (loaded) {
    const lines = job.stdout.split("\n").map(line => line.trim());
    const index = lines.indexOf("arguments = {");
    if (!agent || !lines.includes("path = " + plist) || !lines.includes("program = " + agent)
      || index < 0 || lines[index + 1] !== agent || lines[index + 2] !== "--no-open" || lines[index + 3] !== "}") {
      throw new Error("Unverified loaded Pi Web LaunchAgent");
    }
  }

  const listener = macListener(run);
  const requireIdle = (action === "quit" && !options.confirmed) || options.requireIdle;
  if (listener && requireIdle) {
    const pkg = path.resolve(path.dirname(macPiWebScript(piweb)), "..", "package.json");
    const legacy = options.requireIdle && fs.existsSync(pkg) && JSON.parse(fs.readFileSync(pkg, "utf8")).version === "0.8.11";
    if (await piWebBusy({ ...options, legacy })) throw new Error("Pi Web has active work. Choose Quit PUI again to confirm.");
  }
  const launcher = listener && macLauncher(run, uid, listener, piweb);
  if (loaded && launcher && !job.stdout.split("\n").some(line => line.trim() === "pid = " + launcher)) {
    throw new Error("Pi Web listener does not belong to its LaunchAgent");
  }
  if (action === "inspect") {
    if (loaded && !listener) throw new Error("Loaded Pi Web LaunchAgent has no listener");
    if (!listener) return "stopped";
    await macHealth({ ...options, healthAttempts: 1 });
    return loaded ? "loaded" : "detached";
  }
  const willStart = action === "restart" || (!listener && ["ensure", "start", "recover"].includes(action));
  const useAgent = willStart && agent && !macDisabled(run, uid);
  const detachFromAgent = willStart && loaded && !useAgent;
  if (loaded && !listener && (requireIdle || detachFromAgent)
    && (!/^\s*state = not running\s*$/m.test(job.stdout) || /^\s*pid\s*=/m.test(job.stdout))) {
    throw new Error("Cannot verify that the Pi Web LaunchAgent is idle");
  }
  if (willStart) macPiWebScript(piweb);
  if (detachFromAgent || ["restart", "quit", "stop"].includes(action)) {
    if (loaded) {
      if (run("/bin/launchctl", ["unload", plist]).status !== 0
        || (detachFromAgent && run("/bin/launchctl", ["print", label]).status !== 113)) {
        throw new Error("Failed to unload Pi Web LaunchAgent");
      }
    } else if (launcher) {
      (options.kill || process.kill)(launcher, "SIGTERM");
    }
    for (let i = 0; i < 30 && macListener(run); i++) await delay(250);
    if (macListener(run)) throw new Error("Pi Web endpoint remains occupied");
  }
  if (["ensure", "start", "restart", "recover"].includes(action)) {
    if (willStart) {
      const spec = useAgent
        ? { file: "/bin/launchctl", args: loaded && action !== "restart" ? ["kickstart", label] : ["load", plist] }
        : { file: piweb, args: ["--no-open"], detached: true, env: { ...process.env, PI_WEB_SKIP_VERSION_CHECK: "1" } };
      const launch = await (options.relaunchPiWeb || relaunchPiWeb)(spec);
      if (!launch.ok) throw new Error("Pi Web launch failed" + launcherFailureDetails(launch));
    }
    if (action === "recover" && !state) {
      // Pre-Desktop releases expose the installed version on the normal
      // bridge endpoint during rollback, without the identity query.
      const version = options.version || readCertifiedManifest(path.join(home, ".pi/agent/extensions/pui-update/manifest.json")).puiVersion;
      await waitForInstalledBridge(version, options.fetch, options.healthAttempts);
    } else {
      await macHealth(options);
    }
    if (willStart) {
      const started = macListener(run);
      if (!started) throw new Error("Pi Web did not start");
      macLauncher(run, uid, started, piweb);
    }
    if (action === "ensure") return !listener;
  }
  if (desktop && (action === "quit" || action === "restart")) {
    const result = await (options.runLauncher || runLauncher)({
      file: executable, args: [action === "quit" ? "--close-window" : "--reload"],
    });
    if (!launcherSucceeded(result)) throw new Error(describeLauncherAttempt(result));
  }
}

function spawnLifecycle(command, args = []) {
  const child = spawn(process.execPath, [__filename, command, ...args], detachedSpawnOptions());
  child.on("error", (error) => {
    // Without a PID the bridge already reported the synchronous launch failure.
    if (child.pid) writeStatus({ phase: "failed", result: "failed", error: error.message });
  });
  if (!child.pid) throw new Error(`Could not launch PUI ${command} worker`);
  child.unref();
  return { accepted: true, pid: child.pid };
}

function restartPiWeb() { return spawnLifecycle("restart"); }
function quitPiWeb(confirmed) { return spawnLifecycle("quit", confirmed === true ? ["--confirmed"] : []); }

async function quitPiWebCommand(options = {}) {
  const platform = options.platform || process.platform;
  if (!["win32", "darwin"].includes(platform)) throw new Error("Quit PUI requires Windows or macOS");
  const write = options.writeStatus || writeStatus;
  (options.sleepMs || sleepMs)(options.initialDelayMs ?? 1500);
  write({ phase: "quitting", result: null, at: Date.now() });
  try {
    if (platform === "darwin") {
      await macControl("quit", options);
      write({ phase: "complete", result: "quit" });
      return;
    }
    const spec = (options.piWebLaunchSpec || piWebLaunchSpec)({ action: "quit" });
    // Work can start while the bridge flushes its response and the worker starts.
    const requireIdle = options.confirmed !== true;
    if (requireIdle && await piWebBusy(options)) {
      throw new Error("Pi Web has active work. Choose Quit PUI again to confirm.");
    }
    if (spec) {
      const result = await (options.runLauncher || runLauncher)({ ...spec, requireIdle });
      if (!launcherSucceeded(result)) throw new Error(describeLauncherAttempt(result));
    } else {
      (options.stopManagedPiWeb || stopManagedPiWeb)({ requireIdle });
    }
    write({ phase: "complete", result: "quit" });
  } catch (error) {
    write({ phase: "failed", result: "failed", error: error.message });
    process.exitCode = 1;
  }
}

// Stop Pi Web, relaunch it via the autostart launcher, and only report success
// after the server answers HTTP again; failures are written to the status file
// so the UI shows them instead of silently leaving Pi Web down. A failed launch
// reports the launcher diagnostics, because a booted-out supervisor job is the
// difference between "Pi Web is slow" and "the launch was rejected".
async function restartPiWebCommand(options = {}) {
  const write = options.writeStatus || writeStatus;
  const launchSpec = options.piWebLaunchSpec || piWebLaunchSpec;
  const relaunch = options.relaunchPiWeb || relaunchPiWeb;
  const healthy = options.piWebHealthy || piWebHealthy;
  const listProcesses = options.listPiWebProcesses || listPiWebProcesses;
  const killProcesses = options.killPiWebProcesses || killPiWebProcesses;
  const pause = options.sleepMs || sleepMs;
  const healthAttempts = options.healthAttempts ?? 30;
  const healthDelayMs = options.healthDelayMs ?? 2000;
  // Let the HTTP response flush before killing Pi Web.
  pause(options.initialDelayMs ?? 1500);
  write({ phase: "restarting", result: null, at: Date.now() });
  try {
    if ((options.platform || process.platform) === "darwin") {
      await macControl("restart", options);
      write({ phase: "complete", result: "restarted" });
      return;
    }
    const spec = launchSpec({ action: "restart" });
    if (!spec.stopsExisting && (options.platform || process.platform) === "win32") {
      (options.stopManagedPiWeb || stopManagedPiWeb)();
    } else if (!spec.stopsExisting) {
      try { killProcesses(); } catch {}
      for (let attempt = 0; attempt < 30 && listProcesses().length > 0; attempt += 1) pause(500);
      const remaining = listProcesses();
      if (remaining.length > 0) throw new Error(`Could not stop Pi Web (PIDs ${remaining.map((p) => p.pid).join(", ")})`);
    }
    const launch = await relaunch(spec);
    if (spec.args[0] === "--restart" && !launch.ok) throw new Error(`Desktop restart failed${launcherFailureDetails(launch)}`);
    for (let attempt = 0; attempt < healthAttempts; attempt += 1) {
      if (await healthy()) { write({ phase: "complete", result: "restarted" }); return; }
      await new Promise((resolve) => setTimeout(resolve, healthDelayMs));
    }
    throw new Error(`Pi Web did not become healthy after restart${launcherFailureDetails(launch)}`);
  } catch (error) {
    if (require.main === module && process.platform === "darwin") console.error(error.message);
    write({ phase: "failed", result: "failed", error: error.message });
    process.exitCode = 1;
  }
}

function validateSkillLoaderIdentity(version, root = path.join(os.homedir(), ".pi", "agent", "extensions", "pui-skill-loader")) {
  const manifestFile = path.join(root, "manifest.json");
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")); }
  catch { throw new Error("Installed PUI skill loader identity is missing or invalid"); }
  const core = { owner: manifest.owner, schemaVersion: manifest.schemaVersion, puiVersion: manifest.puiVersion, files: manifest.files };
  const expectedManifestKeys = ["files", "identityHash", "owner", "puiVersion", "schemaVersion"];
  if (manifest.owner !== "PUI" || manifest.schemaVersion !== 1 || manifest.puiVersion !== version ||
      JSON.stringify(Object.keys(manifest).sort()) !== JSON.stringify(expectedManifestKeys) ||
      manifest.identityHash !== crypto.createHash("sha256").update(JSON.stringify(core)).digest("hex") ||
      JSON.stringify(Object.keys(manifest.files || {}).sort()) !== JSON.stringify(["core.ts", "index.ts", "package.json", "pui-extension-transaction.cjs"])) {
    throw new Error("Installed PUI skill loader identity is missing or invalid");
  }
  const expectedFiles = ["core.ts", "index.ts", "manifest.json", "package.json", "pui-extension-transaction.cjs"];
  if (JSON.stringify(fs.readdirSync(root).sort()) !== JSON.stringify(expectedFiles)) {
    throw new Error("Installed PUI skill loader identity is missing or invalid");
  }
  for (const [relative, expected] of Object.entries(manifest.files)) {
    const file = path.join(root, relative);
    if (!fs.existsSync(file) || crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== expected) {
      throw new Error(`Installed PUI skill loader file mismatch: ${relative}`);
    }
  }
}

function validateReasoningSummaryExtensionIdentity(version, root = path.join(os.homedir(), ".pi", "agent", "extensions", "pui-reasoning-summary")) {
  const manifestFile = path.join(root, "manifest.json");
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")); }
  catch { throw new Error("Installed PUI reasoning-summary extension identity is missing or invalid"); }
  const core = { owner: manifest.owner, schemaVersion: manifest.schemaVersion, puiVersion: manifest.puiVersion, files: manifest.files };
  const expectedManifestKeys = ["files", "identityHash", "owner", "puiVersion", "schemaVersion"];
  const expectedFiles = ["core.ts", "index.ts", "manifest.json", "package.json"];
  if (manifest.owner !== "PUI" || manifest.schemaVersion !== 1 || manifest.puiVersion !== version ||
      manifest.identityHash !== crypto.createHash("sha256").update(JSON.stringify(core)).digest("hex") ||
      JSON.stringify(Object.keys(manifest).sort()) !== JSON.stringify(expectedManifestKeys) ||
      JSON.stringify(Object.keys(manifest.files || {}).sort()) !== JSON.stringify(["core.ts", "index.ts", "package.json"]) ||
      JSON.stringify(fs.readdirSync(root).sort()) !== JSON.stringify(expectedFiles)) {
    throw new Error("Installed PUI reasoning-summary extension identity is missing or invalid");
  }
  for (const [relative, expected] of Object.entries(manifest.files)) {
    const file = path.join(root, relative);
    if (!fs.existsSync(file) || crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== expected) {
      throw new Error(`Installed PUI reasoning-summary extension file mismatch: ${relative}`);
    }
  }
}

function validateSessionTitleExtensionIdentity(version, root = path.join(os.homedir(), ".pi", "agent", "extensions", "pui-session-title")) {
  const manifestFile = path.join(root, "manifest.json");
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")); }
  catch { throw new Error("Installed PUI session-title extension identity is missing or invalid"); }
  const core = { owner: manifest.owner, schemaVersion: manifest.schemaVersion, puiVersion: manifest.puiVersion, files: manifest.files };
  const expectedManifestKeys = ["files", "identityHash", "owner", "puiVersion", "schemaVersion"];
  const expectedFiles = ["core.ts", "index.ts", "manifest.json", "package.json"];
  if (manifest.owner !== "PUI" || manifest.schemaVersion !== 1 || manifest.puiVersion !== version ||
      manifest.identityHash !== crypto.createHash("sha256").update(JSON.stringify(core)).digest("hex") ||
      JSON.stringify(Object.keys(manifest).sort()) !== JSON.stringify(expectedManifestKeys) ||
      JSON.stringify(Object.keys(manifest.files || {}).sort()) !== JSON.stringify(["core.ts", "index.ts", "package.json"]) ||
      JSON.stringify(fs.readdirSync(root).sort()) !== JSON.stringify(expectedFiles)) {
    throw new Error("Installed PUI session-title extension identity is missing or invalid");
  }
  for (const [relative, expected] of Object.entries(manifest.files)) {
    const file = path.join(root, relative);
    if (!fs.existsSync(file) || crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== expected) {
      throw new Error(`Installed PUI session-title extension file mismatch: ${relative}`);
    }
  }
}

function validateSessionCommunicationExtensionIdentity(version, root = path.join(os.homedir(), ".pi", "agent", "extensions", "pui-session-communication")) {
  const manifestFile = path.join(root, "manifest.json");
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")); }
  catch { throw new Error("Installed PUI session communication extension identity is missing or invalid"); }
  const core = { owner: manifest.owner, schemaVersion: manifest.schemaVersion, puiVersion: manifest.puiVersion, files: manifest.files };
  const expectedManifestKeys = ["files", "identityHash", "owner", "puiVersion", "schemaVersion"];
  const expectedFiles = ["core.ts", "index.ts", "manifest.json", "package.json"];
  if (manifest.owner !== "PUI" || manifest.schemaVersion !== 1 || manifest.puiVersion !== version ||
      manifest.identityHash !== crypto.createHash("sha256").update(JSON.stringify(core)).digest("hex") ||
      JSON.stringify(Object.keys(manifest).sort()) !== JSON.stringify(expectedManifestKeys) ||
      JSON.stringify(Object.keys(manifest.files || {}).sort()) !== JSON.stringify(["core.ts", "index.ts", "package.json"]) ||
      JSON.stringify(fs.readdirSync(root).sort()) !== JSON.stringify(expectedFiles)) {
    throw new Error("Installed PUI session communication extension identity is missing or invalid");
  }
  for (const [relative, expected] of Object.entries(manifest.files)) {
    const file = path.join(root, relative);
    if (!fs.existsSync(file) || crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== expected) {
      throw new Error(`Installed PUI session communication extension file mismatch: ${relative}`);
    }
  }
}

function validateModelCatalogExtensionIdentity(version, root = path.join(os.homedir(), ".pi", "agent", "extensions", "pui-model-catalog")) {
  const manifestFile = path.join(root, "manifest.json");
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")); }
  catch { throw new Error("Installed PUI model catalog extension identity is missing or invalid"); }
  const core = { owner: manifest.owner, schemaVersion: manifest.schemaVersion, puiVersion: manifest.puiVersion, files: manifest.files };
  const expectedManifestKeys = ["files", "identityHash", "owner", "puiVersion", "schemaVersion"];
  const expectedFiles = ["core.ts", "index.ts", "manifest.json", "package.json", "resolver.ts"];
  if (manifest.owner !== "PUI" || manifest.schemaVersion !== 1 || manifest.puiVersion !== version ||
      manifest.identityHash !== crypto.createHash("sha256").update(JSON.stringify(core)).digest("hex") ||
      JSON.stringify(Object.keys(manifest).sort()) !== JSON.stringify(expectedManifestKeys) ||
      JSON.stringify(Object.keys(manifest.files || {}).sort()) !== JSON.stringify(["core.ts", "index.ts", "package.json", "resolver.ts"]) ||
      JSON.stringify(fs.readdirSync(root).sort()) !== JSON.stringify(expectedFiles)) {
    throw new Error("Installed PUI model catalog extension identity is missing or invalid");
  }
  for (const [relative, expected] of Object.entries(manifest.files)) {
    const file = path.join(root, relative);
    if (!fs.existsSync(file) || crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== expected) {
      throw new Error(`Installed PUI model catalog extension file mismatch: ${relative}`);
    }
  }
}

function validateModelPolicyExtensionIdentity(version, root = path.join(os.homedir(), ".pi", "agent", "extensions", "pui-model-policy")) {
  const manifestFile = path.join(root, "manifest.json");
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")); }
  catch { throw new Error("Installed PUI model policy extension identity is missing or invalid"); }
  const core = { owner: manifest.owner, schemaVersion: manifest.schemaVersion, puiVersion: manifest.puiVersion, files: manifest.files };
  const expectedManifestKeys = ["files", "identityHash", "owner", "puiVersion", "schemaVersion"];
  const expectedFiles = ["core.ts", "index.ts", "manifest.json", "package.json"];
  if (manifest.owner !== "PUI" || manifest.schemaVersion !== 1 || manifest.puiVersion !== version ||
      manifest.identityHash !== crypto.createHash("sha256").update(JSON.stringify(core)).digest("hex") ||
      JSON.stringify(Object.keys(manifest).sort()) !== JSON.stringify(expectedManifestKeys) ||
      JSON.stringify(Object.keys(manifest.files || {}).sort()) !== JSON.stringify(["core.ts", "index.ts", "package.json"]) ||
      JSON.stringify(fs.readdirSync(root).sort()) !== JSON.stringify(expectedFiles)) {
    throw new Error("Installed PUI model policy extension identity is missing or invalid");
  }
  for (const [relative, expected] of Object.entries(manifest.files)) {
    const file = path.join(root, relative);
    if (!fs.existsSync(file) || crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== expected) {
      throw new Error(`Installed PUI model policy extension file mismatch: ${relative}`);
    }
  }
}

function validateInstalledExtensionIdentities(version, roots = {}) {
  if (compareVersions(version, "1.3.0") < 0) return;
  validateSkillLoaderIdentity(version, roots.skillLoader);
  validateReasoningSummaryExtensionIdentity(version, roots.reasoningSummary);
  validateSessionTitleExtensionIdentity(version, roots.sessionTitle);
  if (compareVersions(version, "1.3.2") >= 0) {
    validateSessionCommunicationExtensionIdentity(version, roots.sessionCommunication);
    validateModelCatalogExtensionIdentity(version, roots.modelCatalog);
    validateModelPolicyExtensionIdentity(version, roots.modelPolicy);
  }
}

async function validateInstalled(version) {
  const extension = path.join(os.homedir(), ".pi", "agent", "extensions", "pui-update", "manifest.json");
  const manifest = readCertifiedManifest(extension);
  if (manifest.puiVersion !== version) throw new Error(`Installed PUI identity is ${manifest.puiVersion}, expected ${version}`);
  validateInstalledExtensionIdentities(version);
  await waitForInstalledBridge(version);
}

async function waitForInstalledBridge(version, request = fetch, attempts = 30) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const [root, bridge] = await Promise.all([
        request("http://127.0.0.1:30141/", { signal: AbortSignal.timeout(3000) }),
        request("http://127.0.0.1:30141/api/app-update", { signal: AbortSignal.timeout(3000) }),
      ]);
      // Active transaction status attests the installed version without a release lookup.
      if (root.ok && bridge.ok && (await bridge.json())?.currentVersion === version) return;
    } catch {}
    if (attempt + 1 < attempts) await delay(2000);
  }
  throw new Error("Pi Web or the PUI update bridge did not become healthy");
}

async function applyTarget(target) {
  assertDefaultProfile();
  const releaseLock = acquireLock();
  const gateFile = cancelGateFile(TRANSACTION_ID);
  const transactionRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pui-update-"));
  let retainEvidence = false;
  try {
    writeStatus({ target, phase: "preparing", result: null, cancellable: true });
    assertNotCancelled(gateFile);
    const manifestFile = path.join(os.homedir(), ".pi", "agent", "extensions", "pui-update", "manifest.json");
    const currentManifest = readCertifiedManifest(manifestFile);
    const staged = new Map();
    const stage = async (version) => {
      assertNotCancelled(gateFile);
      if (!staged.has(version)) staged.set(version, await stageRelease(version, transactionRoot, gateFile));
      assertNotCancelled(gateFile);
      return staged.get(version);
    };
    fs.mkdirSync(UPDATE_STATE_DIR, { recursive: true });
    fs.writeFileSync(UPDATE_LOG_FILE, `PUI update v${currentManifest.puiVersion} -> v${target}\n`);
    const targetRelease = await stage(target);
    const currentRelease = await stage(currentManifest.puiVersion);
    if (JSON.stringify(currentRelease.manifest.managed) !== JSON.stringify(currentManifest.managed)) {
      throw new Error("Installed identity does not match the previous certified release composition");
    }
    const route = await resolveUpgradeRoute(currentManifest.puiVersion, target, async (version) => (await stage(version)).manifest);
    const routeReleases = [];
    for (const version of route) routeReleases.push(await stage(version));
    assertNotCancelled(gateFile);
    const transactionStacks = [currentRelease.manifest.stack, ...routeReleases.map((release) => release.manifest.stack)];
    const packageSnapshot = path.join(transactionRoot, "package-backups");
    snapshotPackages(packageSnapshot, path.join(targetRelease.repoRoot, "lib"));
    const packagePatchBackups = backupPackagePatchFilesForStacks(transactionStacks, path.join(transactionRoot, "package-patch-backups"));
    const subagentBackups = backupSubagentFilesForStacks(transactionStacks, path.join(transactionRoot, "subagent-backups"));
    const skillLoaderBackup = backupSkillLoaderForStacks(transactionStacks, path.join(transactionRoot, "skill-loader-backup"));
    const reasoningSummaryExtensionBackup = backupReasoningSummaryExtensionForStacks(transactionStacks, path.join(transactionRoot, "reasoning-summary-extension-backup"));
    const sessionTitleExtensionBackup = backupSessionTitleExtensionForStacks(transactionStacks, path.join(transactionRoot, "session-title-extension-backup"));
    const sessionCommunicationExtensionBackup = backupSessionCommunicationExtensionForStacks(transactionStacks, path.join(transactionRoot, "session-communication-extension-backup"));
    const modelCatalogExtensionBackup = backupModelCatalogExtensionForStacks(transactionStacks, path.join(transactionRoot, "model-catalog-extension-backup"));
    const modelPolicyExtensionBackup = backupModelPolicyExtensionForStacks(transactionStacks, path.join(transactionRoot, "model-policy-extension-backup"));
    assertNotCancelled(gateFile);
    const result = await runTransaction({
      current: currentManifest.puiVersion,
      target,
      cancelGateFile: gateFile,
      prepare: async () => {},
      waitForIdle: () => piWebIdle({ legacy: transactionStacks[0].upstream.gui.version === "0.8.11", cancelGateFile: gateFile }),
      standaloneBusy: standalonePiBusy,
      config: { version: route[0], stacks: transactionStacks, root: path.join(transactionRoot, "config-backups") },
      apply: async (_target, snapshotRoot) => {
        for (const [index, version] of route.entries()) {
          runScript(routeReleases[index].repoRoot, [], { snapshotRoot: index === 0 ? snapshotRoot : undefined, canDefer: index === 0, logFile: UPDATE_LOG_FILE, label: `apply v${version}` });
          await ensurePiWebRunning();
        }
      },
      validate: validateInstalled,
      rollback: async () => {
        restoreConfigFiles(packagePatchBackups);
        restoreConfigFiles(subagentBackups);
        restorePackages(packageSnapshot);
        restoreSkillLoaderBackup(skillLoaderBackup);
        restoreReasoningSummaryExtensionBackup(reasoningSummaryExtensionBackup);
        restoreSessionTitleExtensionBackup(sessionTitleExtensionBackup);
        restoreSessionCommunicationExtensionBackup(sessionCommunicationExtensionBackup);
        restoreModelCatalogExtensionBackup(modelCatalogExtensionBackup);
        restoreModelPolicyExtensionBackup(modelPolicyExtensionBackup);
        await rollbackScriptWithRecovery({
          version: currentManifest.puiVersion,
          validatePackages: () => validatePackageVersions(currentRelease.manifest.stack),
          runScript: () => runScript(currentRelease.repoRoot, [], { clearFailureInjection: true, logFile: UPDATE_LOG_FILE, label: `restore v${currentManifest.puiVersion}` }),
          ensurePiWebRunning,
          validateInstalled,
        });
      },
      writeStatus: async (status) => writeStatus(status),
    });
    retainEvidence = result.result === "recovery-required";
    if (retainEvidence) writeStatus({ ...result, evidence: transactionRoot });
    return result;
  } catch (error) {
    let existing = null;
    try { existing = JSON.parse(fs.readFileSync(STATUS_FILE, "utf8")); } catch {}
    if (!existing || existing.id !== TRANSACTION_ID || !existing.result) {
      writeStatus({
        target,
        phase: "failed",
        result: "aborted",
        ...(error.cancelled ? { cancelled: true, error: "Update cancelled" } : { error: error.message }),
        log: UPDATE_LOG_FILE,
      });
    }
    throw error;
  } finally {
    cleanupCancelGate(gateFile);
    releaseLock();
    if (!retainEvidence) { try { fs.rmSync(transactionRoot, { recursive: true, force: true }); } catch {} }
  }
}

async function reapplyLocal(repoRoot, currentManifest) {
  const releaseLock = acquireLock();
  const gateFile = cancelGateFile(TRANSACTION_ID);
  const transactionRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pui-update-"));
  let retainEvidence = false;
  try {
    writeStatus({ target: currentManifest.puiVersion, phase: "preparing", result: null, cancellable: true });
    assertNotCancelled(gateFile);
    fs.mkdirSync(UPDATE_STATE_DIR, { recursive: true });
    fs.writeFileSync(UPDATE_LOG_FILE, `PUI local reapply v${currentManifest.puiVersion}\n`);
    const previous = await stageRelease(currentManifest.puiVersion, transactionRoot, gateFile);
    assertNotCancelled(gateFile);
    if (JSON.stringify(previous.manifest.managed) !== JSON.stringify(currentManifest.managed)) throw new Error("Installed identity does not match the previous certified release composition");
    const localRelease = loadRelease(repoRoot);
    const transactionStacks = [previous.manifest.stack, localRelease.stack];
    const packageSnapshot = path.join(transactionRoot, "package-backups");
    snapshotPackages(packageSnapshot, path.join(repoRoot, "lib"));
    const packagePatchBackups = backupPackagePatchFilesForStacks(transactionStacks, path.join(transactionRoot, "package-patch-backups"));
    const subagentBackups = backupSubagentFilesForStacks(transactionStacks, path.join(transactionRoot, "subagent-backups"));
    const skillLoaderBackup = backupSkillLoaderForStacks(transactionStacks, path.join(transactionRoot, "skill-loader-backup"));
    const reasoningSummaryExtensionBackup = backupReasoningSummaryExtensionForStacks(transactionStacks, path.join(transactionRoot, "reasoning-summary-extension-backup"));
    const sessionTitleExtensionBackup = backupSessionTitleExtensionForStacks(transactionStacks, path.join(transactionRoot, "session-title-extension-backup"));
    const sessionCommunicationExtensionBackup = backupSessionCommunicationExtensionForStacks(transactionStacks, path.join(transactionRoot, "session-communication-extension-backup"));
    const modelCatalogExtensionBackup = backupModelCatalogExtensionForStacks(transactionStacks, path.join(transactionRoot, "model-catalog-extension-backup"));
    const modelPolicyExtensionBackup = backupModelPolicyExtensionForStacks(transactionStacks, path.join(transactionRoot, "model-policy-extension-backup"));
    assertNotCancelled(gateFile);
    const result = await runTransaction({
      current: currentManifest.puiVersion,
      target: currentManifest.puiVersion,
      cancelGateFile: gateFile,
      prepare: async () => {},
      waitForIdle: () => piWebIdle({ legacy: transactionStacks[0].upstream.gui.version === "0.8.11", cancelGateFile: gateFile }),
      standaloneBusy: standalonePiBusy,
      config: { version: localRelease.version, stacks: transactionStacks, root: path.join(transactionRoot, "config-backups") },
      apply: async (_target, snapshotRoot) => { runScript(repoRoot, [], { snapshotRoot, canDefer: true, logFile: UPDATE_LOG_FILE, label: `reapply v${currentManifest.puiVersion}` }); await ensurePiWebRunning(); },
      validate: validateInstalled,
      rollback: async () => {
        restoreConfigFiles(packagePatchBackups);
        restoreConfigFiles(subagentBackups);
        restorePackages(packageSnapshot);
        restoreSkillLoaderBackup(skillLoaderBackup);
        restoreReasoningSummaryExtensionBackup(reasoningSummaryExtensionBackup);
        restoreSessionTitleExtensionBackup(sessionTitleExtensionBackup);
        restoreSessionCommunicationExtensionBackup(sessionCommunicationExtensionBackup);
        restoreModelCatalogExtensionBackup(modelCatalogExtensionBackup);
        restoreModelPolicyExtensionBackup(modelPolicyExtensionBackup);
        await rollbackScriptWithRecovery({
          version: currentManifest.puiVersion,
          validatePackages: () => validatePackageVersions(previous.manifest.stack),
          runScript: () => runScript(previous.repoRoot, [], { clearFailureInjection: true, logFile: UPDATE_LOG_FILE, label: `restore v${currentManifest.puiVersion}` }),
          ensurePiWebRunning,
          validateInstalled,
        });
      },
      writeStatus: async (status) => writeStatus(status),
    });
    retainEvidence = result.result === "recovery-required";
    if (retainEvidence) writeStatus({ ...result, evidence: transactionRoot });
    return result;
  } catch (error) {
    let existing = null;
    try { existing = JSON.parse(fs.readFileSync(STATUS_FILE, "utf8")); } catch {}
    if (!existing || existing.id !== TRANSACTION_ID || !existing.result) {
      writeStatus({
        target: currentManifest.puiVersion,
        phase: "failed",
        result: "aborted",
        ...(error.cancelled ? { cancelled: true, error: "Update cancelled" } : { error: error.message }),
        log: UPDATE_LOG_FILE,
      });
    }
    throw error;
  } finally {
    cleanupCancelGate(gateFile);
    releaseLock();
    if (!retainEvidence) { try { fs.rmSync(transactionRoot, { recursive: true, force: true }); } catch {} }
  }
}

function manualUpdateGuidance(localVersion, installedVersion) {
  return `v${localVersion} is not a published GitHub release (installed identity is v${installedVersion}). The default update fetches a certified release from GitHub. To apply the local working copy at v${localVersion}, run with the staged-apply flag: ./update.ps1 -ApplyStaged (Windows) or ./update.sh --apply-staged (macOS/Linux).`;
}

async function manualUpdate(repoRoot) {
  assertDefaultProfile();
  const targetRelease = loadRelease(repoRoot);
  const errors = validateRelease(targetRelease);
  if (errors.length) throw new Error(errors.join("; "));
  const installedManifest = path.join(os.homedir(), ".pi", "agent", "extensions", "pui-update", "manifest.json");
  if (!fs.existsSync(installedManifest)) {
    runScript(repoRoot);
    return { result: "bootstrap", target: targetRelease.version };
  }
  const currentManifest = readCertifiedManifest(installedManifest);
  const current = currentManifest.puiVersion;
  if (current === targetRelease.version) {
    return reapplyLocal(repoRoot, currentManifest);
  }
  try {
    return await applyTarget(targetRelease.version);
  } catch (error) {
    if (/HTTP 404/.test(error.message)) throw new Error(manualUpdateGuidance(targetRelease.version, current));
    throw error;
  }
}

async function latestStable(current) {
  const release = await fetchJson("https://api.github.com/repos/Anbeeld/PUI/releases/latest");
  return chooseStableUpdate(current, release, null);
}

function detachedSpawnOptions() {
  return {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    cwd: os.tmpdir(),
    env: { ...process.env, PUI_REQUIRE_INSTALLED_IDENTITY: "1" },
  };
}

function sleepMs(ms) {
  spawnSync(process.execPath, ["-e", `setTimeout(()=>{},${ms})`], { stdio: "ignore", windowsHide: true });
}

function spawnDetached(target) {
  assertDefaultProfile();
  const child = spawn(process.execPath, [__filename, "apply", target], detachedSpawnOptions());
  child.on("error", (error) => {
    // Without a PID the caller already reported the synchronous launch failure.
    if (child.pid) writeStatus({ target, phase: "failed", result: "aborted", error: error.message });
  });
  if (!child.pid) throw new Error("Could not launch PUI update worker");
  child.unref();
  return child.pid;
}

function updateExitCode(result) {
  if (result?.result === "success" || result?.result === "bootstrap") return 0;
  const detail = result?.error ? `: ${result.error}` : "";
  console.error(`PUI update ended with ${result?.result || "unknown"}${detail}`);
  return 1;
}

function main(argv) {
  const [command, value] = argv;
  if (command === "snapshot-packages" && value) {
    snapshotPackages(path.resolve(value), __dirname, require("../stack.json").configPaths);
    if (process.env.PUI_CONFIG_SNAPSHOT) publishConfigSnapshot(process.env.PUI_CONFIG_SNAPSHOT);
    return 0;
  }
  if (command === "restore-packages" && value) { restorePackages(path.resolve(value), require("../stack.json").configPaths); return 0; }
  if (command === "status") {
    process.stdout.write(fs.existsSync(STATUS_FILE) ? fs.readFileSync(STATUS_FILE) : "{}\n");
    return 0;
  }
  if (command === "latest") {
    return latestStable(value).then((version) => console.log(version || "")).then(() => 0);
  }
  if (command === "start" && /^\d+\.\d+\.\d+$/.test(value || "")) {
    console.log(JSON.stringify({ pid: spawnDetached(value) }));
    return 0;
  }
  if (command === "standalone-busy") return standalonePiBusy().then((busy) => busy ? 75 : 0);
  if (command === "apply" && /^\d+\.\d+\.\d+$/.test(value || "")) return applyTarget(value).then(updateExitCode);
  if (command === "manual" && value) return manualUpdate(path.resolve(value)).then(updateExitCode);
  if (command === "stop-managed") {
    if (value && !["--idle", "--force"].includes(value)) throw new Error("Invalid shutdown policy");
    const requireIdle = value === "--idle" || (!value && process.env.PUI_QUIT_REQUIRE_IDLE === "1");
    try { stopManagedPiWeb({ requireIdle }); }
    catch (error) {
      if (requireIdle && error.exitCode === 75) return 75;
      throw error;
    }
    return 0;
  }
  if (process.platform === "darwin") {
    // The repository's install/update/uninstall scripts own their lifecycle lock.
    if (command === "stop-mac") return macControl("stop", { requireIdle: value === "--idle" }).then(() => 0);
    if (command === "mac-disabled") { console.log(macDisabled() ? "yes" : "no"); return 0; }
    if (command === "recover-mac") return ensurePiWebRunning().then(() => 0);
    if (command === "start-mac") return macControl("start").then(() => 0);
    if (command === "mac-health") return macHealth().then(() => 0);
    if (command === "inspect-mac") return macControl("inspect").then(status => { console.log(status); return 0; });
    if (command === "ensure-mac") {
      const release = acquireLock(command);
      return macControl("ensure").then(started => { if (started) console.log("started"); return 0; }).finally(release);
    }
  }
  if (command === "restart" || command === "quit") {
    let release = () => {};
    if (["win32", "darwin"].includes(process.platform)) {
      try {
        release = acquireLock(command);
      } catch (error) {
        writeStatus({ phase: "failed", result: "failed", error: error.message });
        throw error;
      }
    }
    return (command === "restart" ? restartPiWebCommand() : quitPiWebCommand({ confirmed: value === "--confirmed" }))
      .then(() => process.exitCode || 0).finally(release);
  }
  console.error("Usage: pui-updater.js <status|latest CURRENT|start TARGET|apply TARGET|manual REPO_ROOT|restart|quit|stop-managed|start-mac|recover-mac|stop-mac [--idle]|mac-health|mac-disabled|inspect-mac|ensure-mac|standalone-busy|snapshot-packages DIR|restore-packages DIR>");
  return 64;
}

module.exports = { validatePackageVersions, LOCK_FILE, STATUS_COPY_FILE, STATUS_FILE, UPDATE_LOG_FILE, UPDATE_STATE_DIR, acquireLock, applyTarget, backupPackagePatchFilesForStacks, backupSubagentFilesForStacks, backupSkillLoaderForStacks, backupReasoningSummaryExtensionForStacks, backupSessionTitleExtensionForStacks, backupSessionCommunicationExtensionForStacks, backupModelCatalogExtensionForStacks, backupModelPolicyExtensionForStacks, backupConfigFiles, backupConfigFilesForStacks, chooseStableUpdate, detachedSpawnOptions, ensurePiWebRunning, isPiWebProcess, isStandalonePiCommand, killPiWebProcesses, listPiWebProcesses, loadRelease, manualUpdate, manualUpdateGuidance, piWebIdle, piWebLaunchSpec, readCertifiedManifest, relaunchPiWeb, restartPiWeb, restartPiWebCommand, restoreConfigFiles, restoreSkillLoaderBackup, restoreReasoningSummaryExtensionBackup, restoreSessionTitleExtensionBackup, restoreSessionCommunicationExtensionBackup, restoreModelCatalogExtensionBackup, restoreModelPolicyExtensionBackup, rollbackScriptWithRecovery, runLauncher, runScript, runTransaction, scriptEnvironment, sleepMs, spawnDetached, stageRelease, validateNpmAvailability, validateRelease, validateSkillLoaderIdentity, validateReasoningSummaryExtensionIdentity, validateSessionTitleExtensionIdentity, validateSessionCommunicationExtensionIdentity, validateModelCatalogExtensionIdentity, validateModelPolicyExtensionIdentity, validateInstalledExtensionIdentities, waitForInstalledBridge, writeStatus };
Object.assign(module.exports, { cancelGateFile, requestCancel, macListener, macRun, MAC_BUNDLE_FILES, validateMacState, macBundleFiles, macBundleMatches, macLaunchAgentText, macAgentProgramFromText, macLaunchAgentMatches, macLegacyAgentMatches, macControl, piWebBusy, quitPiWeb, quitPiWebCommand, reapplyLocal, stopManagedPiWeb, updateExitCode });
if (require.main === module) {
  try {
    const manifestFile = path.join(__dirname, "manifest.json");
    if (process.env.PUI_REQUIRE_INSTALLED_IDENTITY === "1" || fs.existsSync(manifestFile)) readCertifiedManifest(manifestFile);
    Promise.resolve(main(process.argv.slice(2))).then((code) => { process.exitCode = code; }).catch((error) => { console.error(error.message); process.exitCode = 1; });
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
