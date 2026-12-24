"use strict";

// A desktop installation is a closed list of files. Never act on paths read
// from the manifest. The WebView2 profile lives outside this inventory.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { atomicWriteFile, backupFile, readJsonSafe, writeJson } = require("./pui-config.js");

const files = ["PUI.exe", "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll", "WebView2Loader.dll", "LICENSE.txt"];
const isHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const hash = bytes => bytes == null ? null : crypto.createHash("sha256").update(bytes).digest("hex");
const record = (value, keys) => value && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const canonicalBat = '@echo off\r\nset PI_WEB_SKIP_VERSION_CHECK=1\r\n"%APPDATA%\\npm\\pi-web.cmd" --no-open\r\n';
// Match the complete legacy script, including its final CRLF. PowerShell
// could write ASCII, UTF-8 with BOM, or UTF-16LE with BOM.
const batHashes = new Set([hash(canonicalBat), hash("\ufeff" + canonicalBat),
  hash(Buffer.from("\ufeff" + canonicalBat, "utf16le"))]);

function inventory([local, programs, startup, roaming]) {
  if (![local, programs, startup, roaming].every(p => path.isAbsolute(p))) throw new Error("Missing Windows app folder");
  const dir = path.join(local, "PUI");
  const bin = path.join(local, "Programs", "PUI");
  const shim = path.join(roaming, "npm", "pi-web.cmd");
  if (/["\r\n%]/.test(shim)) throw new Error("Unsafe Pi Web launcher path");
  const vbs = 'Set WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run "cmd /c set PI_WEB_SKIP_VERSION_CHECK=1&&""' + shim + '"" --no-open", 0, False';
  const targets = {
    ...Object.fromEntries(files.map(name => [name, path.join(bin, name)])),
    menu: path.join(programs, "PUI.lnk"), startup: path.join(startup, "PUI.lnk"),
    vbs: path.join(startup, "pui-piweb.vbs"), bat: path.join(startup, "pui-piweb.bat"),
    manifest: path.join(dir, "app-mode.json"),
  };
  for (const folder of [path.dirname(bin), bin, dir]) {
    const stat = fs.lstatSync(folder, { throwIfNoEntry:false });
    if (stat && !stat.isDirectory()) throw new Error("Unsafe app folder " + folder);
  }
  return { targets, dir, vbs, lock:path.join(dir, "app-mode.lock") };
}

function read(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry:false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe app artifact " + file);
  return fs.readFileSync(file);
}

// The 1.4.1 PowerShell here-string inherited its checkout's line ending.
function ownedVbs(app, digest) {
  return digest === hash(app.vbs) || digest === hash(app.vbs.replace("\r\n", "\n"));
}

function getManifest(file) {
  if (read(file) === null) return null;
  const { value: m, ok } = readJsonSafe(file);
  if (ok && record(m, ["mode", "revision", "files", "shortcuts"])) {
    if (m.mode === "Web" && m.revision === 0 && record(m.files, []) && record(m.shortcuts, [])) return m;
    if (m.mode === "Desktop" && Number.isSafeInteger(m.revision) && m.revision > 0
      && record(m.files, files) && files.every(k => isHash(m.files[k]))
      && record(m.shortcuts, ["menu", "startup"]) && isHash(m.shortcuts.menu)
      && (m.shortcuts.startup === null || isHash(m.shortcuts.startup))) return m;
  }
  throw new Error("Invalid app mode manifest " + file);
}

function validateLauncherOwnership(app, current, m) {
  const t = app.targets;
  if (current.vbs && !ownedVbs(app, current.vbs)) throw new Error("Modified Startup launcher " + t.vbs);
  if (current.bat && !batHashes.has(current.bat)) throw new Error("Modified Startup launcher " + t.bat);
  for (const key of ["menu", "startup"]) {
    if (current[key] && current[key] !== m?.shortcuts[key]) throw new Error("Modified or unowned shortcut " + t[key]);
  }
}

function inspect(app, { verify = false, revision, prepare = false } = {}) {
  const t = app.targets;
  const m = getManifest(t.manifest);
  const desktop = m?.mode === "Desktop";
  const current = Object.fromEntries(Object.entries(t).map(([key, file]) => [key, hash(read(file))]));
  // A lost license needs repair, but the verified binaries can still close
  // the existing window and release their file handles before replacement.
  const runnable = desktop && files.every(name => name === "LICENSE.txt" || current[name] === m.files[name]);
  const healthy = !desktop || (runnable && current["LICENSE.txt"] === m.files["LICENSE.txt"]);
  if (prepare || verify) {
    validateLauncherOwnership(app, current, m);
    if (verify && current.bat && (m || current.vbs)) throw new Error("Duplicate Startup launcher " + t.bat);
    for (const key of ["menu", "startup"]) {
      if (verify && desktop && current[key] !== m.shortcuts[key]) throw new Error("Missing shortcut " + t[key]);
    }
    if (verify && desktop) {
      if (!healthy) throw new Error("Desktop integrity check failed");
      if (m.revision !== revision) throw new Error("Unexpected desktop revision " + m.revision);
      if (current.vbs && !fs.existsSync(app.lock)) throw new Error("Duplicate Startup launcher");
    }
  }
  // A temporary recovery launcher is not the user's Web startup choice.
  const pending = verify && m?.mode === "Web" && current.vbs && fs.existsSync(app.lock)
    ? app.data || transaction(app, read(app.lock)?.toString()).data : null;
  const startupNames = (desktop ? ["startup"] : ["vbs", "bat"])
    .filter(k => current[k] && !(k === "vbs" && pending?.legacyRecovery && !pending.autostart))
    .map(k => path.basename(t[k]));
  const state = { mode:m?.mode || "Legacy", revision:m?.revision || 0, healthy, runnable,
    autostart:startupNames.length > 0, startupNames };
  return { state, current, m };
}

const lifecycleLock = () => readJsonSafe(path.join(os.tmpdir(), "pui-update.lock")).value;

function running(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (e) { if (e.code === "ESRCH") return false; if (e.code === "EPERM") return true; throw e; }
  return true;
}

function activeUpdate(install = false) {
  const lock = lifecycleLock();
  if (install && lock?.purpose === "install" && lock.pid === process.ppid) return null;
  return lock?.id && running(lock.pid) ? lock.id : null;
}

const status = () => readJsonSafe(path.join(os.tmpdir(), "pui-update-status.json")).value;

function recoveryLock(app) {
  try { return read(app.lock)?.toString(); }
  catch (error) {
    // The detached guard can unlink the lock between lstat and read.
    if (error.code !== "ENOENT") throw error;
  }
}

function recover(app, locked = false) {
  const id = recoveryLock(app);
  if (id === undefined) return;
  const busy = () => { throw new Error("App change in progress, check " + app.lock); };
  const owner = lifecycleLock();
  const phase = status();
  const restoring = owner?.id && owner.id === phase?.id && phase.phase === "restoring" && running(owner.pid);
  // Entry points serialize recovery with the lifecycle lock. Standalone
  // helpers must take it too, especially for older journals without a PID.
  const borrowed = process.env.PUI_APPLY_STAGED === "1" && owner?.id && owner.id === phase?.id &&
    ["installing", "restoring"].includes(phase.phase) && running(owner.pid);
  if (!locked && owner?.pid !== process.ppid && !borrowed) {
    const release = require("./pui-updater.js").acquireLock("recover");
    try { return recover(app, true); } finally { release(); }
  }
  const removal = /^remove:([1-9]\d*)$/.exec(id);
  if (removal) {
    if (running(Number(removal[1]))) busy();
    return fs.unlinkSync(app.lock);
  }
  if (!isId(id)) busy();
  let tx, ready;
  try {
    tx = transaction(app, id);
    ready = read(path.join(tx.stage, "ready"))?.toString();
  } catch (error) {
    // resolve releases the lock before deleting the journal and ready marker.
    if (recoveryLock(app) === undefined) return;
    throw error;
  }
  const d = tx.data;
  if (ready !== undefined && (!d.outer || ready !== d.outer && !/^[1-9]\d*$/.test(ready))) throw new Error("Invalid app guard");
  // Older detached guards publish the outer id and poll for three seconds.
  if (ready && (restoring || ready === d.outer || running(Number(ready)))) {
    for (let i=0; i<50 && fs.existsSync(app.lock); i++) sleep(100);
  }
  const live = running(d.ownerPid) || running(d.applyPid) || running(Number(ready)) ||
    (d.outer && activeUpdate() === d.outer && !restoring);
  const current = recoveryLock(app);
  if (current === undefined) return;
  if (current !== id || live) busy();
  if (d.after) validateRecovery(tx);
  resolve(tx, d.outer && guardSucceeded(tx, phase, require("./pui-updater.js")));
}

function inspectAvailable(app, prepare = false) {
  recover(app);
  const snapshot = inspect(app, { prepare });
  if (snapshot.state.mode === "Legacy") {
    const phase = status();
    if (phase?.phase === "restoring" && phase.id && activeUpdate() === phase.id) snapshot.state.preserveLegacy = true;
  }
  return snapshot;
}

function preflight(app, target = "auto") {
  const { state, current } = inspectAvailable(app, true);
  // Legacy rollback validates its launchers without claiming Desktop files.
  if (state.preserveLegacy) return { state };
  const mode = target === "auto" ? (state.mode === "Web" ? "Web" : "Desktop") : target;
  if (!["Web", "Desktop"].includes(mode)) throw new Error("Unknown app mode");
  if (mode === "Desktop" && state.mode !== "Desktop" && files.some(name => current[name])) throw new Error("Unowned desktop files conflict");
  return { state, current, mode };
}

function plan(app, [target, revision, type, startup, force, previousVersion]) {
  const owner = activeUpdate(type === "install");
  const phase = owner && status();
  if (owner && (type !== "update" || phase?.id !== owner || !["installing", "restoring"].includes(phase.phase))) {
    throw new Error("PUI update in progress");
  }
  // A rollback script applies the previous release after the original
  // guard has restored the wrapper. Its work must not be undone again.
  const outer = phase?.phase === "installing" ? owner : null;
  const { state, current, mode } = preflight(app, target);
  if (state.preserveLegacy) return state;
  const desktop = mode === "Desktop";
  const rev = desktop ? Number(revision) : 0;
  if (desktop && (!Number.isSafeInteger(rev) || rev < 1)) throw new Error("Invalid desktop revision");
  const build = desktop && (!state.healthy || force === "true" || state.revision !== rev);
  const autostart = startup === "auto" ? type !== "update" || state.autostart : startup === "true";
  const id = crypto.randomUUID();
  const stage = path.join(app.dir, id);
  const data = { id, mode, revision:rev, build, autostart, outer, current, target:phase?.target, ownerPid:process.ppid,
    reuseLinks:desktop && !build && current.menu !== null && autostart === state.autostart,
    close:state.runnable && (build || !desktop),
    legacyRecovery:state.mode === "Legacy" && Boolean(outer)
      && require("./pui-release.js").compareVersions(previousVersion, "1.5.0") < 0 };
  fs.mkdirSync(app.dir, { recursive:true });
  fs.mkdirSync(stage);
  fs.mkdirSync(path.join(stage, "build"));
  writeJson(path.join(stage, "plan.json"), data);
  try {
    fs.writeFileSync(app.lock, id, { flag:"wx", mode:0o600 });
    return data;
  } catch (e) {
    cleanup({ ...app, stage });
    throw e;
  }
}

const isId = value => typeof value === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(value);

function transaction(app, id) {
  if (!isId(id) || read(app.lock)?.toString() !== id) throw new Error("Invalid app transaction");
  const dir = path.join(app.dir, id);
  if (!fs.lstatSync(dir).isDirectory() || !fs.lstatSync(path.join(dir, "build")).isDirectory()) throw new Error("Unsafe app staging folder");
  const data = JSON.parse(read(path.join(dir, "plan.json")));
  const hashes = obj => obj && typeof obj === "object" && !Array.isArray(obj) &&
    Object.entries(obj).every(([k,v]) => Object.hasOwn(app.targets, k) && (v === null || isHash(v)));
  if (data?.id !== id || !record(data.current, Object.keys(app.targets)) || !hashes(data.current) ||
      (data.after !== undefined && !hashes(data.after)) ||
      !["Web", "Desktop"].includes(data.mode) || !Number.isSafeInteger(data.revision) ||
      (data.mode === "Web" ? data.revision !== 0 || data.build : data.revision < 1) ||
      !["build","autostart","legacyRecovery","reuseLinks","close"].every(k => typeof data[k] === "boolean") ||
      ![data.ownerPid, data.applyPid].every(pid => pid === undefined || Number.isInteger(pid) && pid > 0) ||
      !(data.outer === null || typeof data.outer === "string" && data.outer)) throw new Error("Invalid app snapshot");
  return { ...app, stage:dir, data };
}

function replace(file, bytes) {
  if (bytes === null) fs.unlinkSync(file);
  else atomicWriteFile(file, bytes);
}

function plannedChanges(tx, prior) {
  const { data:d, stage, targets:t } = tx;
  const desktop = d.mode === "Desktop";
  const staged = name => {
    const bytes = read(path.join(stage, "build", name));
    if (!bytes?.length) throw new Error("Missing staged file " + name);
    return bytes;
  };
  const m = { mode:d.mode, revision:d.revision, files:{}, shortcuts:{} };
  const changes = {};
  for (const name of files) {
    if (d.build) changes[name] = staged(name);
    else if (!desktop && prior?.mode === "Desktop" && d.current[name]) {
      if (d.current[name] === prior.files[name]) changes[name] = null;
      else console.error("Preserving modified " + t[name]);
    }
    if (desktop) m.files[name] = d.build ? hash(changes[name]) : d.current[name];
  }
  for (const key of ["menu", "startup"]) {
    if (d.reuseLinks) {
      m.shortcuts[key] = d.current[key];
      continue;
    }
    changes[key] = desktop && (key === "menu" || d.autostart) ? staged(key + ".lnk") : null;
    if (desktop) m.shortcuts[key] = hash(changes[key]);
  }
  changes.vbs = (!desktop && d.autostart) || d.legacyRecovery ? tx.vbs : null;
  changes.bat = null;
  changes.manifest = JSON.stringify(m, null, 2) + "\n";
  for (const key of Object.keys(changes)) {
    // A rollback by the previous worker can regenerate the same launcher
    // with the other line ending. Keep its snapshot even when unchanged.
    if (hash(changes[key]) === d.current[key] && !(key === "vbs" && d.legacyRecovery)) delete changes[key];
  }
  return changes;
}

// A stale journal alone cannot authorize replacing an installed file.
// Reconstruct the exact write set from the prior manifest and staged bytes.
function validateRecovery(tx) {
  const { data:d, stage, targets:t } = tx;
  const before = key => Object.hasOwn(d.after, key) ? path.join(stage, key + ".before") : t[key];
  for (const key of new Set(["manifest", ...Object.keys(d.after)])) {
    if (hash(read(before(key))) !== d.current[key]) throw new Error("Invalid app backup " + key);
  }
  const prior = getManifest(before("manifest"));
  validateLauncherOwnership(tx, d.current, prior);
  const changes = plannedChanges(tx, prior);
  if (!record(d.after, Object.keys(changes)) || Object.keys(changes).some(k => hash(changes[k]) !== d.after[k])) {
    throw new Error("Invalid app replacement snapshot");
  }
}

function apply(tx) {
  const { data:d, stage, targets:t } = tx;
  d.applyPid = process.pid;
  writeJson(path.join(stage, "plan.json"), d);
  const prior = getManifest(t.manifest);
  const changes = plannedChanges(tx, prior);
  d.after = {};
  for (const [key, file] of Object.entries(t)) {
    const bytes = read(file);
    if (hash(bytes) !== d.current[key]) throw new Error("Changed during app setup " + file);
    if (!Object.hasOwn(changes, key)) continue;
    if (bytes) {
      fs.writeFileSync(path.join(stage, key + ".before"), bytes, { flag:"wx" });
      if (key === "manifest" || files.includes(key) && prior?.files[key] !== d.current[key]) backupFile(file);
    }
    d.after[key] = hash(changes[key]);
  }
  writeJson(path.join(stage, "plan.json"), d);
  for (const key of Object.keys(d.after)) replace(t[key], changes[key]);
  return { ...inspect(tx, { verify:true, revision:d.revision }).state, id:d.id, build:d.build };
}

const binaryFiles = files.filter(name => name !== "LICENSE.txt");

function desktopProcessRunning(exe) {
  if (process.platform !== "win32") return false;
  const list = spawnSync("tasklist", ["/FI", "IMAGENAME eq PUI.exe", "/NH", "/FO", "CSV"], {
    windowsHide: true, encoding: "utf8", timeout: 10000,
  });
  if (!list.error && list.status === 0 && !String(list.stdout || "").toLowerCase().includes('"pui.exe"')) return false;
  const probe = spawnSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-Command",
    "if (Get-Process -Name PUI -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $env:PUI_TARGET_EXE }) { exit 0 } else { exit 1 }",
  ], {
    windowsHide: true, stdio: "ignore", timeout: 15000,
    env: { ...process.env, PUI_TARGET_EXE: path.resolve(exe) },
  });
  return probe.status === 0;
}

function rollback(tx) {
  const { data:d, targets:t, stage } = tx;
  const failures = [];
  if (binaryFiles.some(name => Object.hasOwn(d.after || {}, name))) {
    let runnable = false;
    try { runnable = inspect(tx).state.runnable; } catch {}
    if (runnable && desktopProcessRunning(t["PUI.exe"])) {
      const result = spawnSync(t["PUI.exe"], ["--close-window"], {
        windowsHide: true, stdio: "ignore", timeout: 120000,
      });
      if (result.status !== 0) {
        const message = (result.error || new Error("Could not run PUI --close-window")).message;
        fs.writeFileSync(path.join(stage, "rollback-error.txt"), message + "\n", { flag:"wx", mode:0o600 });
        throw new Error(message);
      }
    }
  }
  for (const [key, file] of Object.entries(t)) {
    if (!Object.hasOwn(d.after || {}, key)) continue;
    try {
      const current = hash(read(file));
      if (current === d.current[key]) continue;
      const before = read(path.join(stage, key + ".before"));
      const rewritten = key === "vbs" && d.legacyRecovery && ownedVbs(tx, current);
      if (hash(before) !== d.current[key] || (current !== d.after[key] && !rewritten)) throw new Error("App rollback conflict " + file);
      replace(file, before);
    } catch (error) {
      failures.push(error.message);
    }
  }
  if (failures.length) {
    // The detached guard has no stderr. Retain the snapshot with its errors.
    const message = failures.join("\n");
    fs.writeFileSync(path.join(stage, "rollback-error.txt"), message + "\n", { flag:"wx", mode:0o600 });
    throw new Error(message);
  }
}

function resolve(tx, commit) {
  const { data:d, targets:t } = tx;
  try {
    if (!commit) rollback(tx);
    else if (d.legacyRecovery && (d.mode === "Desktop" || !d.autostart) && ownedVbs(tx, hash(read(t.vbs)))) fs.unlinkSync(t.vbs);
  } finally {
    if (read(tx.lock)?.toString() !== d.id) throw new Error("App lock ownership changed");
    fs.unlinkSync(tx.lock);
  }
  cleanup(tx);
}

function cleanup({ stage, targets:t }) {
  const outputs = [...files, "menu.lnk", "startup.lnk"].map(name => path.join("build", name));
  for (const name of [...outputs, "plan.json", "ready", ...Object.keys(t).map(k => k + ".before")]) {
    const file = path.join(stage, name);
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
  for (const dir of [path.join(stage, "build"), stage]) {
    if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
  }
}

const installedManifest = path.join(os.homedir(), ".pi", "agent", "extensions", "pui-update", "manifest.json");

function guardSucceeded(tx, state, { readCertifiedManifest, STATUS_COPY_FILE }) {
  const { outer, target, mode, revision, guardIdentity } = tx.data;
  if (state?.id === outer && state.result) return state.result === "success";
  const copy = readJsonSafe(STATUS_COPY_FILE).value;
  if (copy?.id === outer && copy.result) return copy.result === "success";
  // A subsequent lifecycle action can replace both status records in one
  // polling interval. Only the exact identity observed by the guard suffices.
  if (!state?.id || state.id === outer || !target || !isHash(guardIdentity) ||
      (copy?.id === outer && copy.phase === "restoring")) return false;
  try {
    const installed = readCertifiedManifest(installedManifest);
    const app = getManifest(tx.targets.manifest);
    return installed.puiVersion === target && installed.identityHash === guardIdentity
      && app?.mode === mode && app.revision === revision;
  } catch { return false; }
}

// The installed 1.4.1 worker can reject an otherwise successful staged
// apply. Keep its VBS launch path available until its rollback also ends.
function guard(tx) {
  const { outer, legacyRecovery } = tx.data;
  // The staged checkout can disappear as soon as the outer worker exits.
  const updater = require("./pui-updater.js");
  const plan = path.join(tx.stage, "plan.json");
  const identity = readJsonSafe(installedManifest).value?.identityHash;
  tx.data.guardIdentity = isHash(identity) ? identity : null;
  writeJson(plan, tx.data);
  fs.writeFileSync(path.join(tx.stage, "ready"), String(process.pid), { flag:"wx" });
  let missingSince;
  for (;;) {
    const state = status();
    if (state?.id === outer) {
      if (state.result) return resolve(tx, state.result === "success");
      if (state.phase === "restoring") {
        if (tx.data.guardIdentity) {
          delete tx.data.guardIdentity;
          writeJson(plan, tx.data);
        }
        if (!legacyRecovery) return resolve(tx, false);
      }
    }
    if (activeUpdate() === outer) missingSince = null;
    else if (!missingSince) missingSince = Date.now();
    else if (Date.now() - missingSince > 3000) {
      return resolve(tx, guardSucceeded(tx, state, updater));
    }
    sleep(100);
  }
}

function commit(tx, folders) {
  if (!tx.data.outer || !Object.keys(tx.data.after).length && !tx.data.legacyRecovery) return resolve(tx, true);
  if (activeUpdate() !== tx.data.outer) throw new Error("PUI update transaction ended early");
  const child = spawn(process.execPath, [__filename, "guard", ...folders, tx.data.id], {
    stdio:"ignore", detached:true, windowsHide:true,
  });
  child.unref();
  for (let i=0; i<50; i++) {
    if (fs.existsSync(path.join(tx.stage, "ready"))) return;
    sleep(100);
  }
  throw new Error("App rollback guard did not start");
}

function remove(app, stopBackend) {
  const lock = lifecycleLock();
  const borrowed = lock?.purpose === "uninstall" && lock.id && lock.pid === process.ppid;
  const release = borrowed ? null : require("./pui-updater.js").acquireLock("uninstall");
  try {
    fs.mkdirSync(app.dir, { recursive:true });
    recover(app, true);
    const id = "remove:" + process.pid;
    fs.writeFileSync(app.lock, id, { flag:"wx", mode:0o600 });
    try { removeLocked(app, stopBackend); }
    finally {
      if (read(app.lock)?.toString() !== id) throw new Error("App lock ownership changed");
      fs.unlinkSync(app.lock);
    }
  } finally { release?.(); }
}

function removeLocked(app, stopBackend) {
  const { state, current, m } = inspect(app);
  if (state.runnable) {
    for (const action of stopBackend ? ["--stop", "--close-window"] : ["--close-window"]) {
      const result = spawnSync(app.targets["PUI.exe"], [action], {
        windowsHide:true, stdio:"ignore", timeout:action === "--stop" ? 0 : 120000,
      });
      if (result.status !== 0) throw result.error || new Error("Could not run PUI " + action);
    }
  } else if (stopBackend) {
    require("./pui-updater.js").stopManagedPiWeb();
  }
  const expected = { ...m?.files, ...m?.shortcuts, vbs:hash(app.vbs), bat:hash(canonicalBat) };
  for (const [key, value] of Object.entries(expected)) {
    if (!current[key]) continue;
    const digest = hash(read(app.targets[key]));
    const owned = key === "vbs" ? ownedVbs(app, digest) : key === "bat" ? batHashes.has(digest) : value && value === digest;
    if (owned) fs.unlinkSync(app.targets[key]);
    else console.error("Preserving modified " + app.targets[key]);
  }
  if (m) {
    if (hash(read(app.targets.manifest)) !== current.manifest) throw new Error("App manifest changed during removal");
    backupFile(app.targets.manifest);
    fs.unlinkSync(app.targets.manifest);
  }
}

function main([action, ...args]) {
  const folders = args.splice(0, 4);
  const app = inventory(folders);
  if (action === "preflight") return preflight(app, args[0]).state;
  if (action === "get" && args[0] === "prepare") return inspectAvailable(app).state;
  if (action === "get" || action === "verify") return inspect(app, { verify:action === "verify", revision:Number(args[0]) }).state;
  if (action === "plan") return plan(app, args);
  if (action === "remove") return remove(app, args[0] === "stop");
  const tx = transaction(app, args[0]);
  if (action === "apply") return apply(tx);
  if (action === "commit") return commit(tx, folders);
  if (action === "undo") return resolve(tx, false);
  if (action === "guard") return guard(tx);
  throw new Error("Unknown app action");
}

try { console.log(JSON.stringify(main(process.argv.slice(2)) || {})); }
catch (error) { console.error(error.message); process.exitCode = 1; }
