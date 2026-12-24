"use strict";

const fs = require("node:fs");
const crypto = require("node:crypto");
const os = require("node:os");
const path = require("node:path");

const extensionRoot = process.env.PUI_UPDATE_EXTENSION_DIR || path.join(os.homedir(), ".pi", "agent", "extensions", "pui-update");
const manifestFile = path.join(extensionRoot, "manifest.json");
const ownedFiles = ["index.ts", "updater.js", "pui-release.js", "pui-config.js"];
const supportsQuit = process.platform === "win32" || process.platform === "darwin";

// Keep legacy command-line clients without browser headers. Browser mutations
// must originate from this Pi Web server, including the same loopback port.
function allowMutation(request, requireOrigin = false) {
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;
  const origin = request.headers.get("origin");
  if (origin === null) return !requireOrigin;
  const host = request.headers.get("host");
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host) && origin === `http://${host}`;
}

function installed() {
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  const expectedKeys = ["files", "identityHash", "managed", "owner", "puiVersion", "schemaVersion"];
  const core = { owner: manifest.owner, schemaVersion: manifest.schemaVersion, puiVersion: manifest.puiVersion, managed: manifest.managed, files: manifest.files };
  const expected = crypto.createHash("sha256").update(JSON.stringify(core)).digest("hex");
  if (manifest.owner !== "PUI" || manifest.schemaVersion !== 1 || !/^\d+\.\d+\.\d+$/.test(manifest.puiVersion || "")
    || JSON.stringify(Object.keys(manifest).sort()) !== JSON.stringify(expectedKeys) || !manifest.files || Array.isArray(manifest.files)
    || JSON.stringify(Object.keys(manifest.files).sort()) !== JSON.stringify([...ownedFiles].sort())
    || manifest.identityHash !== expected) throw new Error("Installed PUI identity is invalid");
  const root = path.resolve(extensionRoot);
  if (JSON.stringify(fs.readdirSync(root).sort()) !== JSON.stringify([...ownedFiles, "manifest.json"].sort())) throw new Error("Installed PUI identity file shape is invalid");
  for (const [relative, expectedHash] of Object.entries(manifest.files)) {
    if (typeof relative !== "string" || !relative || path.isAbsolute(relative) || relative.includes("\\") || relative.split("/").includes("..") || path.posix.normalize(relative) !== relative || !/^[a-f0-9]{64}$/.test(expectedHash)) throw new Error("Installed PUI identity contains an invalid file entry");
    const target = path.resolve(root, relative);
    if (!target.startsWith(`${root}${path.sep}`) || !fs.existsSync(target) || !fs.statSync(target).isFile()) throw new Error(`Installed PUI identity file is missing: ${relative}`);
    if (crypto.createHash("sha256").update(fs.readFileSync(target)).digest("hex") !== expectedHash) throw new Error(`Installed PUI identity file hash mismatch: ${relative}`);
  }
  return manifest;
}

function updater() {
  return require(path.join(extensionRoot, "updater.js"));
}

function newerThan(candidate, current) {
  if (!/^\d+\.\d+\.\d+$/.test(candidate || "")) return false;
  const left = candidate.split(".").map(Number);
  const right = current.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index];
  }
  return false;
}

function activeTransaction(lockFile, status) {
  try {
    const lock = JSON.parse(fs.readFileSync(lockFile, "utf8"));
    if (!Number.isInteger(lock.pid) || lock.pid <= 0 || lock.id !== status.id) return false;
    process.kill(lock.pid, 0);
    return true;
  } catch { return false; }
}

function statusMatchesInstalled(status, installedVersion, lockFile) {
  if (status.result === "success") return status.target === installedVersion;
  if (status.result === "rolled-back") return status.restored === installedVersion;
  if (status.result === "aborted") return newerThan(status.target, installedVersion);
  if (status.result === "recovery-required") return true;
  if (status.result) return false;
  return activeTransaction(lockFile, status);
}

async function getUpdate() {
  try {
    const manifest = installed();
    const { LOCK_FILE, STATUS_FILE, chooseStableUpdate } = updater();
    if (fs.existsSync(STATUS_FILE)) {
      const statusText = fs.readFileSync(STATUS_FILE, "utf8");
      const status = JSON.parse(statusText);
      // Restart and quit statuses have no target. Active and failed states remain actionable;
      // a completed restart is delivered once, then removed so it cannot suppress
      // normal GitHub update discovery after the client reloads.
      if (!status.target && (status.phase === "restarting" || (supportsQuit && status.phase === "quitting" && fresh(status))
        || status.result === "restarted" || (status.phase === "failed" && status.result === "failed"))) {
        if (status.result === "restarted" && fs.readFileSync(STATUS_FILE, "utf8") === statusText) fs.unlinkSync(STATUS_FILE);
        return { ...status, currentVersion: manifest.puiVersion };
      }
      if (status.target && statusMatchesInstalled(status, manifest.puiVersion, LOCK_FILE)) return { ...status, currentVersion: manifest.puiVersion };
      if (fs.readFileSync(STATUS_FILE, "utf8") === statusText) fs.unlinkSync(STATUS_FILE);
    }
    const response = await fetch("https://api.github.com/repos/Anbeeld/PUI/releases/latest", {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "PUI update bridge" },
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`);
    const release = await response.json();
    const latestVersion = chooseStableUpdate(manifest.puiVersion, release, null);
    return {
      currentVersion: manifest.puiVersion,
      latestVersion: latestVersion || manifest.puiVersion,
      updateAvailable: Boolean(latestVersion),
      releaseUrl: latestVersion ? `https://github.com/Anbeeld/PUI/releases/tag/v${latestVersion}` : "",
    };
  } catch (error) {
    return { updateAvailable: false, error: error.message };
  }
}

async function startUpdate(target) {
  const manifest = installed();
  assertAvailable(updater());
  const response = await fetch("https://api.github.com/repos/Anbeeld/PUI/releases/latest", {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "PUI update bridge" },
    cache: "no-store",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`);
  const release = await response.json();
  if (installed().identityHash !== manifest.identityHash) throw new Error("Installed PUI changed during update discovery");
  const updaterModule = updater();
  const { chooseStableUpdate, spawnDetached } = updaterModule;
  const advertised = chooseStableUpdate(manifest.puiVersion, release, null);
  if (!advertised || advertised !== target) throw new Error("Advertised update changed; check again before installing");
  assertAvailable(updaterModule);
  const pid = spawnDetached(target);
  pendingUpdatePid = pid;
  return { accepted: true, target, pid };
}

function cancelUpdate() {
  installed();
  const updaterModule = updater();
  const { LOCK_FILE, STATUS_FILE } = updaterModule;
  if (!fs.existsSync(STATUS_FILE)) throw new Error("No active update to cancel");
  let status;
  try { status = JSON.parse(fs.readFileSync(STATUS_FILE, "utf8")); }
  catch { throw new Error("No active update to cancel"); }
  if (!status || !status.target || status.result != null || !activeTransaction(LOCK_FILE, status)) {
    throw new Error("No active update to cancel");
  }
  if (!["preparing", "waiting"].includes(status.phase) || status.cancellable === false) {
    throw new Error("Update can no longer be cancelled");
  }
  if (typeof updaterModule.requestCancel === "function") {
    updaterModule.requestCancel(status.id);
  } else if (typeof updaterModule.cancelGateFile === "function") {
    const gateFile = updaterModule.cancelGateFile(status.id);
    try {
      fs.writeFileSync(gateFile, "cancel", { flag: "wx" });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let state = null;
      try { state = fs.readFileSync(gateFile, "utf8").trim(); } catch {}
      if (state !== "cancel") throw new Error("Update can no longer be cancelled");
    }
  } else {
    throw new Error("Update cancellation is not supported by the installed updater");
  }
  return { accepted: true, cancelled: true, id: status.id, target: status.target };
}

function acknowledge(failureId = null, updateStatus = null) {
  installed();
  const { STATUS_FILE } = updater();
  if (!fs.existsSync(STATUS_FILE)) return { acknowledged: true };
  const statusText = fs.readFileSync(STATUS_FILE, "utf8");
  const status = JSON.parse(statusText);
  const failed = !status.target && status.phase === "failed" && status.result === "failed";
  // A different tab may have started or finished another action since this card appeared.
  if (failureId !== null && (!failed || status.id !== failureId)) return { acknowledged: false };
  if (supportsQuit && failureId === null) {
    if (!status.id || !status.target || updateStatus !== JSON.stringify([status.id, status.target, status.phase, status.result])) {
      return { acknowledged: false };
    }
  }
  if (failed || ["success", "rolled-back", "aborted", "restarted"].includes(status.result)) {
    if (fs.readFileSync(STATUS_FILE, "utf8") !== statusText) return { acknowledged: false };
    fs.unlinkSync(STATUS_FILE);
  }
  return { acknowledged: true };
}

function fresh(status) {
  return Number.isFinite(status.at) && Date.now() - status.at < 5 * 60 * 1000;
}

// Update staging acquires the worker lock before publishing any progress.
// Cover the small window between spawn and lock publication in this server.
let pendingUpdatePid;
function workerAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

function workerActive(lockFile) {
  if (pendingUpdatePid && workerAlive(pendingUpdatePid)) return true;
  pendingUpdatePid = undefined;
  try {
    const lock = JSON.parse(fs.readFileSync(lockFile, "utf8"));
    const pid = lock?.pid ?? lock;
    return !Number.isInteger(pid) || pid <= 0 || workerAlive(pid);
  } catch (error) {
    return error.code !== "ENOENT";
  }
}

// A status without a result means work is in flight: an apply only when its
// transaction process is alive, a restart only while its timestamp is fresh.
function busyStatus(updaterModule) {
  const { STATUS_FILE, LOCK_FILE } = updaterModule;
  if (!fs.existsSync(STATUS_FILE)) return null;
  let status;
  try { status = JSON.parse(fs.readFileSync(STATUS_FILE, "utf8")); } catch { return null; }
  if (status.result !== null && status.result !== undefined) return null;
  if (status.target) return activeTransaction(LOCK_FILE, status) ? status : null;
  return fresh(status) ? status : null;
}

function assertAvailable(updaterModule) {
  if (workerActive(updaterModule.LOCK_FILE) || busyStatus(updaterModule)) {
    throw new Error(supportsQuit ? "An update, restart or quit is already in progress" : "An update or restart is already in progress");
  }
}

function launch(phase, confirmed = false) {
  installed();
  const updaterModule = updater();
  assertAvailable(updaterModule);
  // The updater's default transaction ID is shared by all launches in this server.
  const attempt = supportsQuit ? { id: crypto.randomUUID() } : {};
  updaterModule.writeStatus({ ...attempt, phase, result: null, at: Date.now() });
  try {
    return phase === "quitting" ? updaterModule.quitPiWeb(confirmed) : updaterModule.restartPiWeb();
  } catch (error) {
    updaterModule.writeStatus({ ...attempt, phase: "failed", result: "failed", error: error.message });
    if (supportsQuit) error.failureId = attempt.id;
    throw error;
  }
}

function restart() {
  return launch("restarting");
}

async function quit(confirmed) {
  if (!supportsQuit) throw new Error("Quit PUI requires Windows or macOS");
  if (confirmed !== true) {
    installed();
    const updaterModule = updater();
    assertAvailable(updaterModule);
    if (await updaterModule.piWebBusy()) return { requiresConfirmation: true };
  }
  // Revalidate ownership and exclusion after the asynchronous activity check.
  return launch("quitting", confirmed === true);
}

module.exports = { acknowledge, allowMutation, cancelUpdate, getUpdate, installed, quit, restart, startUpdate };
