"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");

const UPDATE_STATUS_FILE = path.join(os.tmpdir(), "pui-update-status.json");
const UPDATE_LOCK_FILE = path.join(os.tmpdir(), "pui-update.lock");

module.exports = function packagePatch({ upstream, config: PATCH_CONFIG, sentinel: SENTINEL, guard, script, patchText }) {
  const { npm: PACKAGE_NAME, version: EXPECTED_VERSION } = upstream;
  const UPDATE_GUARD_FILE = path.join(os.tmpdir(), guard);

  function sha256(value) {
    return crypto.createHash("sha256").update(value).digest("hex");
  }

  function defaultPackageDir() {
    return path.join(os.homedir(), ".pi", "agent", "npm", ...PATCH_CONFIG.packagePath.split("/"));
  }

  function bundleFile(packageDir = defaultPackageDir()) {
    return path.join(packageDir, PATCH_CONFIG.bundle);
  }

  function backupFile(packageDir = defaultPackageDir()) {
    return `${bundleFile(packageDir)}${PATCH_CONFIG.backupSuffix}`;
  }

  function manifestFile(packageDir = defaultPackageDir()) {
    return `${bundleFile(packageDir)}${PATCH_CONFIG.manifestSuffix}`;
  }

  function artifactFiles(packageDir = defaultPackageDir()) {
    return [bundleFile(packageDir), backupFile(packageDir), manifestFile(packageDir)];
  }

  function snapshotCore(state) {
    return {
      owner: state.owner,
      schemaVersion: state.schemaVersion,
      packageDir: state.packageDir,
      packageVersion: state.packageVersion,
      artifacts: state.artifacts,
    };
  }

  function snapshot(stateDir, packageDir = defaultPackageDir()) {
    const stateFile = path.join(stateDir, "state.json");
    if (fs.existsSync(stateFile)) return { ok: false, reason: "snapshot-exists", stateDir };
    const installed = readPackage(packageDir, { allowStaleVersion: true });
    if (!installed.ok && installed.reason !== "package-missing") return installed;
    fs.mkdirSync(stateDir, { recursive: true });
    const artifacts = artifactFiles(packageDir).map((file, index) => {
      const existed = fs.existsSync(file);
      const copy = `${index}.artifact`;
      let hash = null;
      if (existed) {
        const content = fs.readFileSync(file);
        fs.writeFileSync(path.join(stateDir, copy), content);
        hash = sha256(content);
      }
      return { existed, copy, hash };
    });
    const state = { owner: "PUI", schemaVersion: 2, packageDir: path.resolve(packageDir), packageVersion: installed.version ?? null, artifacts };
    state.identityHash = sha256(JSON.stringify(snapshotCore(state)));
    fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    return { ok: true, stateDir };
  }

  function restoreSnapshot(stateDir, packageDir = defaultPackageDir()) {
    const stateFile = path.join(stateDir, "state.json");
    if (!fs.existsSync(stateFile)) return { ok: false, reason: "snapshot-missing", stateDir };
    let state;
    try { state = JSON.parse(fs.readFileSync(stateFile, "utf8")); }
    catch (error) { return { ok: false, reason: "snapshot-invalid", error: error.message }; }
    const files = artifactFiles(packageDir);
    if (state.owner !== "PUI" || state.schemaVersion !== 2 || state.packageDir !== path.resolve(packageDir) || !Array.isArray(state.artifacts) || state.artifacts.length !== files.length || state.identityHash !== sha256(JSON.stringify(snapshotCore(state)))) {
      return { ok: false, reason: "snapshot-invalid" };
    }
    for (const [index, artifact] of state.artifacts.entries()) {
      const expectedCopy = `${index}.artifact`;
      if (artifact.copy !== expectedCopy || typeof artifact.existed !== "boolean") return { ok: false, reason: "snapshot-invalid" };
      if (artifact.existed) {
        const copy = path.join(stateDir, expectedCopy);
        if (!fs.existsSync(copy) || sha256(fs.readFileSync(copy)) !== artifact.hash) return { ok: false, reason: "snapshot-drift" };
      } else if (artifact.hash !== null || fs.existsSync(path.join(stateDir, expectedCopy))) {
        return { ok: false, reason: "snapshot-invalid" };
      }
    }
    // Reconciliation may have installed a different package or repaired a missing entry point.
    const installed = readPackage(packageDir, { allowStaleVersion: true });
    if (!installed.ok && installed.reason !== "package-missing") return installed;
    if (state.packageVersion !== (installed.version ?? null) || (!state.artifacts[0].existed && fs.existsSync(files[0]))) {
      return { ok: false, reason: "snapshot-package-mismatch" };
    }
    for (const [index, artifact] of state.artifacts.entries()) {
      const file = files[index];
      if (artifact.existed) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.copyFileSync(path.join(stateDir, artifact.copy), file);
      } else if (fs.existsSync(file)) {
        fs.unlinkSync(file);
      }
    }
    return { ok: true, stateDir };
  }

  function sleepMs(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  }

  function readStatus(file) {
    try { return JSON.parse(fs.readFileSync(file, "utf8")); }
    catch { return null; }
  }

  function removeGuardOwner(ownerFile, transactionId, stateDir) {
    if (!ownerFile || !fs.existsSync(ownerFile)) return;
    const owner = readStatus(ownerFile);
    if (owner && owner.id === transactionId && owner.stateDir === path.resolve(stateDir)) fs.unlinkSync(ownerFile);
  }

  function resolveGuardSnapshot(stateDir, packageDir, restore, options = {}) {
    if (restore) {
      const restored = restoreSnapshot(stateDir, packageDir);
      if (!restored.ok) return { ok: false, reason: `guard-${restored.reason}`, stateDir };
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
    removeGuardOwner(options.ownerFile, options.transactionId, stateDir);
    return { ok: true, action: restore ? "restored" : "committed" };
  }

  function guardSnapshot(stateDir, target, options = {}) {
    const packageDir = options.packageDir || defaultPackageDir();
    const statusFile = options.statusFile || UPDATE_STATUS_FILE;
    const lockFile = options.lockFile || UPDATE_LOCK_FILE;
    const timeoutMs = options.timeoutMs ?? Number.POSITIVE_INFINITY;
    const intervalMs = options.intervalMs ?? 250;
    const initial = readStatus(statusFile);
    if (!initial || typeof initial.id !== "string" || initial.target !== target || (options.transactionId && initial.id !== options.transactionId)) {
      return { ok: false, reason: "guard-status-mismatch" };
    }
    const resolve = (restore) => resolveGuardSnapshot(stateDir, packageDir, restore, {
      ownerFile: options.ownerFile,
      transactionId: initial.id,
    });
    fs.writeFileSync(path.join(stateDir, "guard-ready"), `${initial.id}\n`, "utf8");
    const deadline = Date.now() + timeoutMs;
    const graceMs = options.graceMs ?? 3000;
    let anomalySince = null;
    while (true) {
      const status = readStatus(statusFile);
      if (status && status.id === initial.id && status.result) return resolve(status.result !== "success");
      const lock = readStatus(lockFile);
      const locked = lock && lock.id === initial.id && Number.isInteger(lock.pid) && processIsRunning(lock.pid);
      if (locked) {
        anomalySince = null;
      } else {
        // A result write and lock release can race a poll; only treat a sustained
        // absence as worker death. The status check above keeps running through
        // the grace period, so an observed terminal result always wins.
        if (anomalySince === null) anomalySince = Date.now();
        else if (Date.now() - anomalySince > graceMs) return resolve(true);
      }
      if (Date.now() > deadline) return resolve(true);
      sleepMs(intervalMs);
    }
  }

  function processIsRunning(pid) {
    try { process.kill(pid, 0); return true; }
    catch (error) { return error && error.code === "EPERM"; }
  }

  function activeTransaction(scriptVersion, options = {}) {
    const lockFile = options.lockFile || UPDATE_LOCK_FILE;
    const statusFile = options.statusFile || UPDATE_STATUS_FILE;
    const lock = readStatus(lockFile);
    const status = readStatus(statusFile);
    if (!lock || !status || !Number.isInteger(lock.pid) || typeof lock.id !== "string" || lock.id !== status.id || !processIsRunning(lock.pid)) return null;
    if (status.result != null || typeof status.target !== "string") return null;
    const runsThisScript = typeof status.step === "string" ? status.step === scriptVersion : status.target === scriptVersion;
    return runsThisScript ? { id: status.id, target: status.target } : null;
  }

  function spawnGuard(stateDir, scriptVersion) {
    const transaction = activeTransaction(scriptVersion);
    if (!transaction) return { ok: true, action: "not-needed" };
    const existing = readStatus(UPDATE_GUARD_FILE);
    if (existing && existing.id === transaction.id && Number.isInteger(existing.pid) && processIsRunning(existing.pid)) {
      return { ok: true, action: "already-guarded", pid: existing.pid, target: transaction.target };
    }
    if (fs.existsSync(UPDATE_GUARD_FILE)) fs.unlinkSync(UPDATE_GUARD_FILE);
    const child = spawn(process.execPath, [script, "guard-snapshot", stateDir, transaction.target, UPDATE_GUARD_FILE, transaction.id], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
    if (!Number.isInteger(child.pid)) return { ok: false, reason: "guard-spawn-failed" };
    fs.writeFileSync(UPDATE_GUARD_FILE, `${JSON.stringify({ id: transaction.id, pid: child.pid, stateDir: path.resolve(stateDir) })}\n`, "utf8");
    return { ok: true, action: "guard-started", pid: child.pid, target: transaction.target };
  }

  function manifestCore(manifest) {
    return {
      owner: manifest.owner,
      packageName: manifest.packageName,
      packageVersion: manifest.packageVersion,
      schemaVersion: manifest.schemaVersion,
      bundle: manifest.bundle,
      originalHash: manifest.originalHash,
      patchedHash: manifest.patchedHash,
    };
  }

  function createOwnershipManifest(original, patched, schemaVersion = PATCH_CONFIG.schemaVersion) {
    const manifest = {
      owner: "PUI",
      packageName: PACKAGE_NAME,
      packageVersion: EXPECTED_VERSION,
      schemaVersion,
      bundle: PATCH_CONFIG.bundle,
      originalHash: sha256(original),
      patchedHash: sha256(patched),
    };
    manifest.identityHash = sha256(JSON.stringify(manifestCore(manifest)));
    return manifest;
  }

  function readOwnershipManifest(packageDir, options = {}) {
    const file = manifestFile(packageDir);
    if (!fs.existsSync(file)) return { ok: false, reason: "manifest-missing" };
    try {
      const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
      const expectedKeys = [...Object.keys(manifestCore(manifest)), "identityHash"].sort();
      if (JSON.stringify(Object.keys(manifest).sort()) !== JSON.stringify(expectedKeys)) return { ok: false, reason: "invalid-manifest-shape" };
      if (manifest.owner !== "PUI" || manifest.packageName !== PACKAGE_NAME || manifest.bundle !== PATCH_CONFIG.bundle || (!options.allowStaleVersion && manifest.packageVersion !== EXPECTED_VERSION)) {
        return { ok: false, reason: "invalid-manifest-identity" };
      }
      if (!Number.isInteger(manifest.schemaVersion) || manifest.schemaVersion < 0 || manifest.identityHash !== sha256(JSON.stringify(manifestCore(manifest)))) {
        return { ok: false, reason: "invalid-manifest-hash" };
      }
      return { ok: true, manifest };
    } catch (error) {
      return { ok: false, reason: "invalid-manifest", error: error.message };
    }
  }

  function writeOwnershipManifest(packageDir, original, patched) {
    fs.writeFileSync(manifestFile(packageDir), `${JSON.stringify(createOwnershipManifest(original, patched), null, 2)}\n`, "utf8");
  }

  function readPackage(packageDir, options = {}) {
    const packageFile = path.join(packageDir, "package.json");
    if (!fs.existsSync(packageFile)) return { ok: false, reason: "package-missing" };
    try {
      const manifest = JSON.parse(fs.readFileSync(packageFile, "utf8"));
      if (manifest.name !== PACKAGE_NAME) return { ok: false, reason: "package-name-mismatch", actual: manifest.name };
      if (typeof manifest.version !== "string" || !manifest.version) return { ok: false, reason: "invalid-package" };
      if (!options.allowStaleVersion && manifest.version !== EXPECTED_VERSION) return { ok: false, reason: "version-mismatch", expected: EXPECTED_VERSION, actual: manifest.version };
      return { ok: true, version: manifest.version };
    } catch (error) {
      return { ok: false, reason: "invalid-package", error: error.message };
    }
  }

  function expectedFromBackup(packageDir) {
    const backup = backupFile(packageDir);
    if (!fs.existsSync(backup)) return { ok: false, reason: "backup-missing" };
    const original = fs.readFileSync(backup, "utf8");
    const transformed = patchText(original);
    if (!transformed.patched) return { ok: false, reason: "backup-invalid", detail: transformed.reason };
    return { ok: true, original, patched: transformed.text };
  }

  function apply(packageDir = defaultPackageDir()) {
    const packageResult = readPackage(packageDir);
    if (!packageResult.ok) return packageResult;
    const file = bundleFile(packageDir);
    const backup = backupFile(packageDir);
    const ownershipFile = manifestFile(packageDir);
    if (!fs.existsSync(file)) return { ok: false, reason: "bundle-missing", file };
    let current = fs.readFileSync(file, "utf8");
    const hasBackup = fs.existsSync(backup);
    const hasManifest = fs.existsSync(ownershipFile);

    if (!hasBackup && !hasManifest) {
      if (current.includes(SENTINEL)) return { ok: false, reason: "ownership-missing", file };
      const transformed = patchText(current);
      if (!transformed.patched) return { ok: false, reason: transformed.reason, field: transformed.field, file };
      fs.copyFileSync(file, backup);
      fs.writeFileSync(file, transformed.text, "utf8");
      writeOwnershipManifest(packageDir, current, transformed.text);
      return { ok: true, action: "patched", file };
    }

    if (!hasBackup) return { ok: false, reason: "backup-missing", file };

    if (hasManifest && !current.includes(SENTINEL)) {
      // The pinned upstream version changed and `pi install` replaced the bundle
      // while leaving PUI sidecars: rebase onto the pristine new-version bundle.
      const ownership = readOwnershipManifest(packageDir, { allowStaleVersion: true });
      if (ownership.ok && ownership.manifest.packageVersion !== packageResult.version) {
        const transformed = patchText(current);
        if (!transformed.patched) return { ok: false, reason: transformed.reason, field: transformed.field, file };
        fs.writeFileSync(backup, current, "utf8");
        fs.writeFileSync(file, transformed.text, "utf8");
        writeOwnershipManifest(packageDir, current, transformed.text);
        return { ok: true, action: "rebased", file };
      }
    }

    const expected = expectedFromBackup(packageDir);
    if (!expected.ok) return expected;

    if (!hasManifest) {
      if (current !== expected.original && current !== expected.patched) return { ok: false, reason: "incomplete-owned-shape", file };
      if (current !== expected.patched) fs.writeFileSync(file, expected.patched, "utf8");
      writeOwnershipManifest(packageDir, expected.original, expected.patched);
      return { ok: true, action: current === expected.patched ? "adopted" : "patched", file };
    }

    const ownership = readOwnershipManifest(packageDir);
    if (!ownership.ok) return ownership;
    if (sha256(expected.original) !== ownership.manifest.originalHash) return { ok: false, reason: "backup-hash-mismatch", file };
    const currentHash = sha256(current);
    const isOwnedPatch = currentHash === ownership.manifest.patchedHash;
    const isPristineReset = currentHash === ownership.manifest.originalHash;
    const isDesiredPatch = current === expected.patched;
    if (!isOwnedPatch && !isPristineReset && !isDesiredPatch) return { ok: false, reason: "installed-drift", file };

    const action = isDesiredPatch ? (isOwnedPatch ? "already-patched" : "adopted") : isPristineReset ? "patched" : "updated";
    if (current !== expected.patched) {
      fs.writeFileSync(file, expected.patched, "utf8");
      current = expected.patched;
    }
    writeOwnershipManifest(packageDir, expected.original, current);
    return { ok: true, action, file };
  }

  function verify(packageDir = defaultPackageDir()) {
    const packageResult = readPackage(packageDir);
    if (!packageResult.ok) return packageResult;
    const file = bundleFile(packageDir);
    if (!fs.existsSync(file)) return { ok: false, reason: "bundle-missing", file };
    const expected = expectedFromBackup(packageDir);
    if (!expected.ok) return expected;
    const ownership = readOwnershipManifest(packageDir);
    if (!ownership.ok) return ownership;
    const current = fs.readFileSync(file, "utf8");
    if (sha256(expected.original) !== ownership.manifest.originalHash || sha256(current) !== ownership.manifest.patchedHash || current !== expected.patched) {
      return { ok: false, reason: "installed-drift", file };
    }
    return { ok: true, file };
  }

  function remove(packageDir = defaultPackageDir()) {
    const file = bundleFile(packageDir);
    const backup = backupFile(packageDir);
    const ownershipFile = manifestFile(packageDir);
    const hasFile = fs.existsSync(file);
    const hasBackup = fs.existsSync(backup);
    const hasManifest = fs.existsSync(ownershipFile);
    if (!hasFile && !hasBackup && !hasManifest) return { ok: true, action: "absent" };
    if (hasFile && !hasBackup && !hasManifest && !fs.readFileSync(file, "utf8").includes(SENTINEL)) return { ok: true, action: "absent" };
    if (!hasFile || !hasBackup || !hasManifest) return { ok: false, action: "preserved", reason: "incomplete-owned-shape", file };

    const ownership = readOwnershipManifest(packageDir);
    if (!ownership.ok) return { ok: false, action: "preserved", reason: ownership.reason, file };
    const original = fs.readFileSync(backup, "utf8");
    const current = fs.readFileSync(file, "utf8");
    if (sha256(original) !== ownership.manifest.originalHash) return { ok: false, action: "preserved", reason: "backup-hash-mismatch", file };
    if (sha256(current) !== ownership.manifest.patchedHash && current !== original) return { ok: false, action: "preserved", reason: "modified", file };
    if (current !== original) fs.writeFileSync(file, original, "utf8");
    fs.unlinkSync(backup);
    fs.unlinkSync(ownershipFile);
    return { ok: true, action: "restored", file };
  }

  function main(argv) {
    const command = argv[0] || "apply";
    const dirIndex = argv.indexOf("--dir");
    const packageDir = dirIndex >= 0 ? argv[dirIndex + 1] : defaultPackageDir();
    let result;
    if (command === "apply") result = apply(packageDir);
    else if (command === "verify") result = verify(packageDir);
    else if (command === "remove") result = remove(packageDir);
    else if (command === "snapshot") result = snapshot(argv[1], packageDir);
    else if (command === "restore-snapshot") result = restoreSnapshot(argv[1], packageDir);
    else if (command === "guard-snapshot") result = guardSnapshot(argv[1], argv[2], { packageDir, ownerFile: argv[3], transactionId: argv[4] });
    else if (command === "spawn-guard") result = spawnGuard(argv[1], argv[2]);
    else {
      console.error(`Usage: ${path.basename(script)} [apply|verify|remove] [--dir <package-dir>] | <snapshot|restore-snapshot> <state-dir> [--dir <package-dir>] | <spawn-guard|guard-snapshot> <state-dir> <target-version>`);
      return 64;
    }
    const output = JSON.stringify(result);
    if (result.ok) console.log(output);
    else console.error(output);
    if (command === "spawn-guard" && result.action === "not-needed") return 75;
    if (command === "spawn-guard" && result.action === "already-guarded") return 76;
    if (result.ok) return 0;
    return command === "remove" && result.action === "preserved" ? 2 : 1;
  }

  return {
    EXPECTED_VERSION, SENTINEL, patchText, main,
    activeTransaction, apply, backupFile, bundleFile, createOwnershipManifest,
    defaultPackageDir, guardSnapshot, manifestFile, remove, restoreSnapshot,
    snapshot, spawnGuard, verify,
  };
};
