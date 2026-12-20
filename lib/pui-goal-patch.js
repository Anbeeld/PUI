#!/usr/bin/env node
// Apply completion review or retire verified legacy patches. Keep this filename
// and artifactFiles for previous installed updaters using the staged release.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const { compareVersions } = require("./pui-release.js");
const { upstream: { goal: target }, goalReviewPatch: review } = require("../stack.json");

function defaultGoalDist() {
  return path.join(os.homedir(), ".pi", "agent", "npm", "node_modules", "@narumitw", "pi-goal", "dist");
}

// Unlike existsSync, report inaccessible paths instead of treating them as absent.
function fileInfo(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function validHashEntries(entries) {
  return Array.isArray(entries) && [2, 3].includes(entries.length) && entries.every(entry =>
    entry && typeof entry === "object" && !Array.isArray(entry) &&
    Object.keys(entry).length === 2 &&
    typeof entry.file === "string" && entry.file.length > 0 && path.basename(entry.file) === entry.file &&
    typeof entry.sha256 === "string" && /^[a-f0-9]{64}$/.test(entry.sha256),
  );
}

function readManifest(distDir) {
  const file = manifestPath(distDir);
  if (!fileInfo(file)?.isFile()) return { ok: false, reason: "ownership-missing" };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return { ok: false, reason: "manifest-drift" };
    throw error;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "manifest-drift" };
  }
  if (parsed.owner === "PUI-goal-review") return { ok: false, reason: "review" };
  const keys = Object.keys(parsed).sort();
  const validKeys = JSON.stringify(keys) === JSON.stringify(["originals", "owner", "version"]) ||
    JSON.stringify(keys) === JSON.stringify(["originals", "owner", "patched", "version"]);
  // Only canonical, older pins qualify for stale-sidecar cleanup. A damaged
  // version must never bypass same-version source ownership checks.
  if (!validKeys || parsed.owner !== "PUI" || typeof parsed.version !== "string" ||
      !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(parsed.version) ||
      compareVersions(parsed.version, target.version) > 0 ||
      !validHashEntries(parsed.originals) || (parsed.patched !== undefined && (!validHashEntries(parsed.patched) || parsed.patched.length !== parsed.originals.length))) {
    return { ok: false, reason: "manifest-drift" };
  }
  return { ok: true, manifest: parsed };
}

function backupPathForEntry(distDir, fileName) {
  return fileName === "index.ts"
    ? path.join(distDir, "index.ts.pui-original")
    : path.join(distDir, "chunks", fileName + ".pui-original");
}

// The earliest 0.58.2 manifest recorded only original hashes. Recognize
// exactly its published-bundle output without retaining the retired transforms.
const LEGACY_COMPLETION_HASHES = [
  "336c64fa6c1982ad4e3fa6b27ceddc8f91e6dfa8edc061d9adb0069bac6a3d4a",
  "f5dec53177761e0660c08ec340fe29446e5d80584005fd66c25cf2a394a29310",
  "78bcf591606123a9b164d9a963ee1f594ae252fe262478f7afaddcb409701668",
];

function matchesPriorPatch(record, files, current) {
  if (record.patched) return record.patched.every((item, i) =>
    item.file === path.basename(files[i]) && item.sha256 === sha256(current[i]));
  return files.length === 3 && LEGACY_COMPLETION_HASHES.every((hash, i) => hash === sha256(current[i]));
}

function manifestPath(distDir) {
  return path.join(distDir, "index.ts.pui.json");
}

function matchesPackage(distDir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(distDir, "..", "package.json"), "utf8"));
    return Boolean(pkg) && pkg.name === target.npm && pkg.version === target.version;
  } catch (error) {
    if (error && (error.code === "ENOENT" || error instanceof SyntaxError)) return false;
    throw error;
  }
}

function regular(file) {
  const info = fileInfo(file);
  return info?.isFile() && info.nlink === 1;
}

function sourceFiles(distDir) {
  const chunks = path.join(distDir, "chunks");
  if (!fileInfo(chunks)?.isDirectory()) return [];
  const runtime = [], settings = [];
  for (const name of fs.readdirSync(chunks)) {
    if (!/^chunk-[\w.-]+\.(?:js|ts)$/.test(name)) continue;
    const file = path.join(chunks, name);
    if (!regular(file)) return [];
    const text = fs.readFileSync(file, "utf8");
    if (text.includes("function formatStatus(goal, automaticTurnLimit")) runtime.push(file);
    if (/completionSummary: \{ enabled: (true|false) \}/.test(text)) settings.push(file);
  }
  return [...runtime, path.join(distDir, "index.ts"), ...settings];
}

function validNames(record) {
  const names = record.originals.map(item => item.file);
  return new Set(names).size === names.length &&
    names.every((name, i) => i === 1 ? name === "index.ts" : /^chunk-[\w.-]+\.(?:js|ts)$/.test(name)) &&
    (!record.patched || record.patched.every((item, i) => item.file === names[i]));
}

// Also snapshot obsolete backups before cleanup. Never derive paths from
// arbitrary manifest entries, even for a different installed version.
function artifactFiles(distDir = defaultGoalDist()) {
  const sources = sourceFiles(distDir);
  for (const file of reviewFiles(distDir)) if (fileInfo(file)) sources.push(file);
  const files = new Set([...sources, ...sources.map(file => file + ".pui-original"), manifestPath(distDir)]);
  const loaded = readManifest(distDir);
  if (loaded.ok) {
    if (!validNames(loaded.manifest)) throw new Error("Invalid goal snapshot chunk");
    for (const { file, sha256: expected } of loaded.manifest.originals) {
      const backup = backupPathForEntry(distDir, file);
      if (!fileInfo(backup)) continue;
      if (!regular(backup) || sha256(fs.readFileSync(backup)) !== expected) throw new Error("Goal snapshot backup drift");
      files.add(backup);
    }
  }
  return [...files];
}

function inspect(distDir) {
  if (!matchesPackage(distDir)) return { ok: false, reason: "version-mismatch" };
  const root = path.dirname(distDir);
  if (![path.dirname(root), root, distDir, path.join(distDir, "chunks")].every(dir => fileInfo(dir)?.isDirectory())) {
    return { ok: false, reason: "unsafe-path" };
  }
  if (regular(manifestPath(distDir)) && readManifest(distDir).reason === "review") return reviewState(distDir);
  const sources = sourceFiles(distDir);
  if (sources.length !== 3 || new Set(sources).size !== 3 || !sources.every(regular)) {
    return { ok: false, reason: "ownership-drift" };
  }
  const current = sources.map(file => fs.readFileSync(file));
  const native = !current.some(data => data.includes("/* pui-goal-patch:")) &&
    current[2].includes("completionSummary: { enabled: true }");
  const manifest = manifestPath(distDir);
  const existing = sources.map(file => file + ".pui-original").filter(fileInfo);
  if (!fileInfo(manifest)) {
    return native && !existing.length ? { ok: true } : { ok: false, reason: "ownership-missing" };
  }
  if (!regular(manifest)) return { ok: false, reason: "unsafe-path" };
  const loaded = readManifest(distDir);
  if (!loaded.ok) return loaded;
  const record = loaded.manifest;
  if (!validNames(record)) return { ok: false, reason: "manifest-drift" };
  const replaced = record.version !== target.version;
  const backups = record.originals.map(item => backupPathForEntry(distDir, item.file));
  if (existing.some(file => !backups.includes(file))) return { ok: false, reason: "ownership-drift" };
  const sidecars = new Map();
  for (const [i, file] of backups.entries()) {
    if (replaced && !fileInfo(file)) continue;
    if (!regular(file)) return { ok: false, reason: "ownership-drift" };
    const bytes = fs.readFileSync(file);
    if (sha256(bytes) !== record.originals[i].sha256) return { ok: false, reason: "backup-drift" };
    sidecars.set(file, bytes);
  }
  sidecars.set(manifest, fs.readFileSync(manifest));
  // Never copy bytes across versions. A package reinstall may already have
  // reset the sources, leaving only the verified sidecars to retire.
  if (replaced) return native ? { ok: true, sidecars, restore: [] } : { ok: false, reason: "version-mismatch" };
  const files = sources.slice(0, backups.length);
  if (!files.every((file, i) => file + ".pui-original" === backups[i]) ||
      backups.some(file => sidecars.get(file).includes("/* pui-goal-patch:")) ||
      !(backups[2] ? sidecars.get(backups[2]) : current[2]).includes("completionSummary: { enabled: true }")) {
    return { ok: false, reason: "manifest-drift" };
  }
  const reset = files.every((_, i) => current[i].equals(sidecars.get(backups[i])));
  if (!reset && !matchesPriorPatch(record, files, current)) return { ok: false, reason: "ownership-drift" };
  const restore = reset ? [] : files.map((file, i) => ({ file, backup: backups[i], prior: current[i] }));
  return { ok: true, sidecars, restore };
}

function verify(distDir = defaultGoalDist()) {
  const check = inspect(distDir);
  return check.sidecars ? { ok: false, reason: "legacy-patch" } : check;
}

function remove(distDir = defaultGoalDist()) {
  if (!fileInfo(distDir)) return { ok: true, action: "absent" };
  const check = inspect(distDir);
  if (!check.ok) return check;
  if (!check.sidecars) return { ok: true, action: "absent" };
  const changed = [], removed = [];
  try {
    for (const source of check.restore) {
      changed.push(source);
      fs.copyFileSync(source.backup, source.file);
    }
    for (const file of check.sidecars.keys()) {
      fs.unlinkSync(file);
      removed.push(file);
    }
  } catch (error) {
    for (const source of changed) fs.writeFileSync(source.file, source.prior);
    for (const file of removed) fs.writeFileSync(file, check.sidecars.get(file), { flag: "wx" });
    throw error;
  }
  return { ok: true, action: "restored" };
}

// Use the original inventory paths so 1.4.0 can snapshot a staged upgrade.
// A review manifest is distinct from every retired PUI patch.
function reviewFiles(distDir) {
  return Object.keys(review.originals).map(name => {
    if (!/^(?:index\.ts|chunks\/chunk-[\w-]+\.ts)$/.test(name)) throw new Error("Unsafe goal source");
    return path.join(distDir, name);
  });
}

function reviewOutput(originals) {
  const input = Object.fromEntries(Object.keys(review.originals).map((name, i) => [name, originals[i].toString("utf8")]));
  const output = require("./pui-goal-review-transform.js").transform(input);
  return Object.keys(review.originals).map(name => Buffer.from(output[name]));
}

function reviewManifest(output) {
  return Buffer.from(JSON.stringify({
    owner: "PUI-goal-review", version: target.version, revision: review.revision,
    originals: review.originals, patched: output.map(sha256),
  }) + "\n");
}

function reviewState(distDir) {
  if (!matchesPackage(distDir)) return { ok: false, reason: "version-mismatch" };
  const root = path.dirname(distDir);
  if (![path.dirname(root), root, distDir, path.join(distDir, "chunks")].every(dir => fileInfo(dir)?.isDirectory())) {
    return { ok: false, reason: "unsafe-path" };
  }
  const manifest = manifestPath(distDir);
  const files = reviewFiles(distDir);
  const backups = files.map(file => file + ".pui-original");
  if (![...files, ...backups, manifest].every(regular)) return { ok: false, reason: "review-missing" };
  const originals = backups.map(file => fs.readFileSync(file));
  if (!pinned(originals)) return { ok: false, reason: "backup-drift" };
  const output = reviewOutput(originals);
  if (!fs.readFileSync(manifest).equals(reviewManifest(output))) return { ok: false, reason: "manifest-drift" };
  const current = files.map(file => fs.readFileSync(file));
  const reset = pinned(current);
  if (!reset && !current.every((bytes, i) => bytes.equals(output[i]))) return { ok: false, reason: "ownership-drift" };
  const sidecars = new Map(backups.map((file, i) => [file, originals[i]]));
  sidecars.set(manifest, reviewManifest(output));
  const restore = reset ? [] : files.map((file, i) => ({ file, backup: backups[i], prior: current[i] }));
  return { ok: true, sidecars, restore, reset };
}

function pinned(bytes) {
  return Object.values(review.originals).every((expected, i) => sha256(bytes[i]) === expected);
}

function verifyReview(distDir = defaultGoalDist()) {
  const state = reviewState(distDir);
  if (!state.ok) return state;
  return state.reset ? { ok: false, reason: "review-missing" } : { ok: true };
}

function applyReview(distDir = defaultGoalDist()) {
  const state = inspect(distDir);
  if (!state.ok) return state;
  if (state.reset === false) return { ok: true, action: "unchanged" };
  const files = reviewFiles(distDir);
  if (!files.every(regular)) return { ok: false, reason: "source-missing" };
  const prior = files.map(file => fs.readFileSync(file));
  const originals = files.map((file, i) => {
    const entry = state.restore?.find(source => source.file === file);
    return entry ? state.sidecars.get(entry.backup) : prior[i];
  });
  if (!pinned(originals)) return { ok: false, reason: "source-drift" };
  const output = reviewOutput(originals);
  const created = [];
  function create(file, data) {
    const fd = fs.openSync(file, "wx");
    created.push(file);
    try { fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
  }
  if (state.sidecars) {
    const removed = remove(distDir);
    if (!removed.ok) return removed;
  }
  let writes = 0;
  try {
    files.forEach((file, i) => create(file + ".pui-original", originals[i]));
    create(manifestPath(distDir), reviewManifest(output));
    for (const file of files) fs.writeFileSync(file, output[writes++]);
    const verified = verifyReview(distDir);
    if (!verified.ok) throw new Error(verified.reason);
    return { ok: true, action: "applied" };
  } catch (error) {
    for (const file of created) fs.unlinkSync(file);
    for (const [file, data] of state.sidecars || []) fs.writeFileSync(file, data, { flag: "wx" });
    files.forEach((file, i) => {
      if (i < writes || state.sidecars) fs.writeFileSync(file, prior[i]);
    });
    throw error;
  }
}

function policy(file) {
  const data = fileInfo(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid settings");
  const value = data.completionReview;
  if (value === undefined) return "enabled";
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      (value.enabled !== undefined && typeof value.enabled !== "boolean")) throw new Error("Invalid review policy");
  return value.enabled === false ? "opted out" : "enabled";
}

function main([command, flag, dir, ...extra]) {
  if (command === "review-policy" && flag && !dir) {
    try { console.log(policy(flag)); return 0; } catch { console.error("Invalid pi-goal review settings"); return 1; }
  }
  const commands = { verify, remove, "apply-review": applyReview, "verify-review": verifyReview };
  if (!Object.hasOwn(commands, command) || extra.length ||
      (flag !== undefined && (flag !== "--dir" || !dir))) {
    console.error("Usage: pui-goal-patch.js verify|remove|apply-review|verify-review [--dir <pi-goal dist>] or review-policy <settings>");
    return 64;
  }
  const result = commands[command](dir);
  if (result.ok) console.log(JSON.stringify(result));
  else console.error("pi-goal patch: " + result.reason);
  return result.ok ? 0 : command === "remove" ? 2 : 1;
}

module.exports = { verify, remove, artifactFiles, applyReview, verifyReview };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
