"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { randomUUID, createHash } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { spawn, execFileSync } = require("node:child_process");
const { atomicWriteFile, backupFile, readJsonSafe, writeJson } = require("./pui-config");
const { LOCK_FILE, STATUS_FILE, STATUS_COPY_FILE, acquireLock, validateMacState, macBundleFiles,
  macListener, macRun, macBundleMatches, macLegacyAgentMatches, macLaunchAgentMatches, macAgentProgramFromText, macLaunchAgentText } = require("./pui-updater");
const { MAC_ICNS_REVISION } = require("./pui-release");
const { desktop, piWeb } = require("../stack.json");

const home = os.homedir();
const support = path.join(home, "Library/Application Support/PUI");
const manifest = path.join(support, "app-mode.json");
const lock = path.join(support, "app-mode.lock");
const plist = path.join(home, "Library/LaunchAgents/com.pui.piweb.plist");
const bundle = path.join(home, "Applications/PUI.app");
const executable = path.join(bundle, "Contents/MacOS/PUI");
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const sleep = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);

function read(file) {
  const info = stat(file);
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1) throw Error("Unsafe PUI file " + file);
  return fs.readFileSync(file, "utf8");
}

function checkFolders() {
  for (const dir of [support, path.dirname(bundle), path.dirname(plist)]) {
    if (stat(dir) && !stat(dir).isDirectory()) throw Error("Unsafe PUI directory " + dir);
  }
}

// Borrow only the transaction running this shell as its direct child.
// Direct install, uninstall and staged apply own the lock for the shell lifetime.
function enter(purpose, shell, parent) {
  const owner = readJsonSafe(LOCK_FILE).value;
  const status = readJsonSafe(STATUS_FILE).value;
  if (purpose === "update" && process.env.PUI_APPLY_STAGED === "1" && owner?.id &&
      owner.pid === Number(parent) && status?.id === owner.id && ["installing", "restoring"].includes(status.phase)) {
    recover(status.phase === "restoring" ? owner : null);
    return "borrowed";
  }
  const release = acquireLock(purpose);
  const id = randomUUID();
  try {
    recover();
    writeJson(LOCK_FILE, { pid: Number(shell), id, purpose });
  } catch (error) { release(); throw error; }
  return id;
}

function leave(id, shell) {
  if (id === "borrowed") return;
  const owner = readJsonSafe(LOCK_FILE).value;
  if (owner?.id !== id || owner.pid !== Number(shell)) throw Error("PUI lifecycle lock ownership changed");
  fs.unlinkSync(LOCK_FILE);
}

const validate = text => validateMacState(text, manifest);

const digest = text => createHash("sha256").update(text).digest("hex");

function ownedAgent(m) {
  if (!m) return macLegacyAgentMatches(plist);
  return macLaunchAgentMatches(plist, m.piweb) && m.agent === digest(read(plist));
}

function healthy(m) {
  return m?.mode === "Desktop" && macBundleMatches(bundle, m.files);
}

function executableMode(app) {
  const info = stat(path.join(app, "Contents/MacOS/PUI"));
  return info ? info.mode & 0o7777 : null;
}

function sameOriginal(app, p) {
  if (!stat(app) || !isDeepStrictEqual(macBundleFiles(app), p.current)) return false;
  const mode = executableMode(app);
  // Older journals have no permissions snapshot. Require a present
  // executable to retain owner execute permission in that case.
  return p.currentMode === undefined ? mode === null || !!(mode & 0o100) : mode === p.currentMode;
}

function sameBuild(app, p) {
  return macBundleMatches(app, p.built) && (p.builtMode === undefined || executableMode(app) === p.builtMode);
}

function verify() {
  const m = validate(read(manifest));
  if (stat(plist) && !ownedAgent(m)) throw Error("Modified PUI LaunchAgent");
  if (!m) return "Legacy";
  if (m.url !== piWeb.url) throw Error("Pi Web endpoint mismatch");
  if (m.mode === "Desktop") {
    if (!healthy(m)) throw Error("Desktop integrity check failed");
    if (m.revision !== desktop.macRevision && m.revision !== MAC_ICNS_REVISION) throw Error("Desktop revision mismatch");
    fs.accessSync(m.node, fs.constants.X_OK);
    fs.accessSync(m.piweb, fs.constants.X_OK);
  }
  return m.mode;
}

function prepare(type, requested) {
  const owner = readJsonSafe(LOCK_FILE).value;
  const status = readJsonSafe(STATUS_FILE).value;
  const phase = type === "update" && owner?.id && status?.id === owner.id && status.phase;
  if (stat(lock)) throw Error("App transaction in progress: " + lock);
  const prior = read(manifest);
  const m = validate(prior);
  const registration = read(plist);
  if (registration !== null && !ownedAgent(m)) throw Error("Modified PUI LaunchAgent");
  let mode = requested === "auto" ? m?.mode || "Desktop" : requested;
  if (!["Desktop", "Web"].includes(mode)) throw Error("Invalid app mode");
  if (phase === "restoring" && !m) return "legacy";
  const managed = m?.mode === "Desktop" && stat(bundle);
  if (mode === "Desktop" && stat(bundle) && !managed) throw Error("Unowned app at " + bundle);
  const current = managed ? macBundleFiles(bundle) : null;
  if (current && Object.keys(current).some(f => !Object.hasOwn(m.files, f))) throw Error("Unowned files in " + bundle);
  const currentMode = current ? executableMode(bundle) : null;
  // A pre-catalog parent still checks the exact old bundle shape after this
  // script returns. Direct installs, repairs and newer workers use the catalog.
  const legacyParent = phase === "installing" && owner.macCatalog !== true;
  const revision = legacyParent ? MAC_ICNS_REVISION : desktop.macRevision;
  const reusable = !legacyParent && healthy(m) && m.revision === revision && m.url === piWeb.url;
  const id = randomUUID();
  const stage = path.join(support, id);
  fs.mkdirSync(support, { recursive: true });
  fs.mkdirSync(stage, { mode: 0o700 });
  try {
    let built = null;
    if (mode === "Desktop" && (!reusable || type === "reinstall")) {
      const builder = require("./pui-mac-build");
      const missing = builder.missingPrerequisites();
      if (missing.length) {
        console.error("Warning: Desktop unavailable (" + missing.join(", ") + "). Selecting Web mode.");
        mode = "Web";
      } else {
        if (type === "update" && !m) {
          console.error("This update plans to switch to PUI Desktop.");
          console.error("For browser or PWA use, replace the update command with this release's full installer command ./install.sh --app-mode Web");
          console.error("After the update, switch back to Web mode with ./install.sh --reinstall-app --app-mode Web");
        }
        const destination = path.join(stage, "PUI.app");
        builder.build({ root: path.resolve(__dirname, ".."), destination, revision, url: piWeb.url });
        built = macBundleFiles(destination);
      }
    }
    const builtMode = built ? executableMode(path.join(stage, "PUI.app")) : null;
    writeJson(path.join(stage, "plan.json"), { id, prior, current, currentMode, registration, mode, revision, built, builtMode, ownerPid: owner?.pid || process.ppid,
      startup: type !== "update" || registration !== null, outer: phase === "installing" ? owner.id : null });
    return id;
  } catch (error) {
    if (stat(stage)) fs.rmSync(stage, { recursive: true });
    throw error;
  }
}

function transaction(id, action) {
  if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/.test(id)) throw Error("Invalid app transaction");
  const stage = path.join(support, id);
  if (!stat(stage)?.isDirectory()) throw Error("Unsafe app staging directory");
  const plan = JSON.parse(read(path.join(stage, "plan.json")));
  if (plan.id !== id) throw Error("Invalid app transaction plan");
  // The shell owns the lifecycle lock until apply. Only an applied change
  // needs a second lock that can outlive the shell during outer rollback.
  if (action === "undo" && !plan.after && !stat(lock)) return { stage, plan };
  if (action === "apply") {
    if (plan.after) throw Error("Already applied app transaction");
    plan.applyPid = process.pid;
    writeJson(path.join(stage, "plan.json"), plan);
    fs.writeFileSync(lock, id, { flag: "wx", mode: 0o600 });
  } else if (read(lock) !== id) throw Error("Invalid app transaction");
  return { stage, plan };
}

function apply({ stage, plan: p }, piweb) {
  const m = validate(p.prior);
  const desktopMode = p.mode === "Desktop";
  const replacement = p.built || (!desktopMode && p.current);
  const next = { mode: p.mode, revision: desktopMode ? p.revision : 0,
    files: desktopMode ? p.built || m.files : {}, node: process.execPath, piweb, url: piWeb.url };
  p.launch = p.startup ? macLaunchAgentText(piweb, path.dirname(piweb) + ":" + process.env.PATH) : null;
  next.agent = p.launch ? digest(p.launch) : null;
  p.after = JSON.stringify(next, null, 2) + "\n";
  validate(p.after);
  if (read(manifest) !== p.prior || read(plist) !== p.registration ||
      (p.current && !sameOriginal(bundle, p)) || (!p.current && desktopMode && stat(bundle))) {
    throw Error("PUI files changed during setup");
  }
  if (p.built && !sameBuild(path.join(stage, "PUI.app"), p)) throw Error("Staged app changed");
  if (p.prior !== p.after) backupFile(manifest);
  if (replacement && p.current && healthy(m)) execFileSync(executable, ["--close-window"], { timeout: 15000 });
  writeJson(path.join(stage, "plan.json"), p);
  if (replacement && p.current) fs.renameSync(bundle, path.join(stage, "previous.app"));
  if (p.built) {
    fs.mkdirSync(path.dirname(bundle), { recursive: true });
    fs.renameSync(path.join(stage, "PUI.app"), bundle);
  }
  if (p.launch !== p.registration) atomicWriteFile(plist, p.launch);
  if (p.prior !== p.after) atomicWriteFile(manifest, p.after);
  return verify();
}

function restore(file, before, after) {
  const current = read(file);
  if (current === before) return;
  if (current !== after) throw Error("App rollback conflict at " + file);
  if (before === null) fs.unlinkSync(file);
  else atomicWriteFile(file, before);
}

function finish({ stage, plan: p }, commit) {
  const previous = path.join(stage, "previous.app");
  const staged = path.join(stage, "PUI.app");
  const backup = path.join(support, "modified-" + p.id + ".app");
  if (!commit && p.after) {
    // Commit may have moved a modified original out of staging before
    // releasing the journal. Validate it before touching the replacement.
    let saved = stat(previous) ? previous : null;
    if (!saved && p.current && (p.built || p.mode === "Web") && stat(backup) && !sameOriginal(bundle, p)) {
      saved = backup;
    }
    if ((saved || p.current) && !sameOriginal(saved || bundle, p)) throw Error("App rollback conflict");
    if (p.built && (saved || !p.current) && !stat(staged) && stat(bundle)) {
      if (!sameBuild(bundle, p)) throw Error("App changed during rollback");
      fs.renameSync(bundle, staged);
    }
    if (saved) {
      if (stat(bundle) || !sameOriginal(saved, p)) throw Error("App rollback conflict");
      fs.renameSync(saved, bundle);
    }
    restore(manifest, p.prior, p.after);
    restore(plist, p.registration, p.launch);
  }
  if (stat(previous) && (!macBundleMatches(previous, validate(p.prior)?.files) || !sameOriginal(previous, p))) {
    if (stat(backup)) throw Error("App backup conflict at " + backup);
    fs.renameSync(previous, backup);
    console.error("Preserved modified bundle at " + backup);
  }
  // Leave the recovery journal intact until the transaction is complete.
  const unexpected = fs.readdirSync(stage).some(name => !["plan.json", "ready", "previous.app", "PUI.app"].includes(name))
    || (stat(staged) && !sameBuild(staged, p));
  if (read(lock) === p.id) fs.unlinkSync(lock);
  if (unexpected) console.error("Preserved modified app staging directory at " + stage);
  else fs.rmSync(stage, { recursive: true });
}

// A staged script can succeed before its parent validates the installed bridge.
// Keep the snapshot alive across that boundary, including a legacy rollback.
function active(id) {
  const owner = readJsonSafe(LOCK_FILE).value;
  return owner?.id === id && running(owner.pid);
}

function running(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; if (error.code === "EPERM") return true; throw error; }
}

function validRegistration(text, prior) {
  if (text === null) return true;
  if (prior) {
    try { return macAgentProgramFromText(text) === prior.piweb && digest(text) === prior.agent; }
    catch { return false; }
  }
  // Legacy records have no saved hash. Match the two PATH forms accepted
  // by the installer before restoring any login command from the journal.
  if (stat(path.join(support, "unowned-launch-agent"))) return false;
  const search = process.env.PATH || "";
  const dir = search.split(":").find(dir => path.isAbsolute(dir) && stat(path.join(dir, "pi-web")));
  if (!dir) return false;
  const piweb = path.join(dir, "pi-web");
  const prefix = path.dirname(piweb) + ":";
  return text === macLaunchAgentText(piweb, prefix + search)
    || (search.startsWith(prefix) && text === macLaunchAgentText(piweb, search));
}

// Only the next lifecycle owner may resolve an interrupted apply. Older
// guards wrote the outer id instead of a PID and poll for up to three seconds.
function recover(restoring) {
  const id = read(lock);
  if (id === null) return;
  const tx = transaction(id, "recover");
  const { stage, plan: p } = tx;
  const ready = read(path.join(stage, "ready"));
  if (ready && (restoring || ready === p.outer)) {
    for (let i=0; i<50 && stat(lock); i++) sleep();
    if (!stat(lock)) return;
  }
  const ownRollback = restoring && p.outer === restoring.id && p.ownerPid === restoring.pid;
  if (running(p.applyPid) || running(Number(ready)) ||
      (!ownRollback && (running(p.ownerPid) || (p.outer && active(p.outer))))) {
    throw Error("App transaction in progress: " + lock);
  }
  const prior = validate(p.prior);
  if (p.after) {
    const after = validate(p.after);
    if (after.mode !== p.mode || (p.built && !isDeepStrictEqual(after.files, p.built)) ||
        (p.launch === null ? null : digest(p.launch)) !== after.agent ||
        !validRegistration(p.registration, prior)) {
      throw Error("Invalid app transaction plan");
    }
  }
  const status = readJsonSafe(STATUS_FILE).value;
  const result = status?.id === p.outer ? status : readJsonSafe(STATUS_COPY_FILE).value;
  finish(tx, Boolean(p.outer && result?.id === p.outer && result.result === "success"));
}

function guard(tx) {
  const { outer } = tx.plan;
  fs.writeFileSync(path.join(tx.stage, "ready"), String(process.pid), { flag: "wx" });
  let missing = 0;
  for (;;) {
    const status = readJsonSafe(STATUS_FILE).value;
    if (status?.id === outer) {
      if (status.result) return finish(tx, status.result === "success");
      if (status.phase === "restoring") return finish(tx, false);
    }
    if (active(outer)) missing = 0;
    else if (++missing > 30) {
      const saved = readJsonSafe(STATUS_COPY_FILE).value;
      return finish(tx, saved?.id === outer && saved.result === "success");
    }
    sleep();
  }
}

function commit(tx) {
  if (!tx.plan.outer) return finish(tx, true);
  if (readJsonSafe(LOCK_FILE).value?.id !== tx.plan.outer) throw Error("Update ended early");
  const child = spawn(process.execPath, [__filename, "guard", tx.plan.id], { detached: true, stdio: "ignore" });
  child.unref();
  for (let i=0; i<50; i++) {
    if (stat(path.join(tx.stage, "ready"))) return;
    sleep();
  }
  throw Error("Mac app rollback guard did not start");
}

function remove() {
  if (stat(lock)) throw Error("App transaction in progress");
  const m = validate(read(manifest));
  if (m?.mode === "Desktop" && stat(bundle)) {
    if (macBundleMatches(bundle, m.files)) {
      if (healthy(m)) execFileSync(executable, ["--close-window"], { timeout: 15000 });
      if (!macBundleMatches(bundle, m.files)) throw Error("App changed during removal");
      fs.rmSync(bundle, { recursive: true });
    } else console.error("Preserving modified " + bundle);
  }
  if (m) {
    // Losing the manifest must never let a later run adopt a changed plist
    // as legacy just because the current PATH happens to match the edit.
    if (stat(plist) && !ownedAgent(m)) {
      const marker = path.join(support, "unowned-launch-agent");
      if (!stat(marker)) fs.writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
    }
    backupFile(manifest);
    fs.unlinkSync(manifest);
  }
  if (stat(plist)) {
    if (ownedAgent(m)) fs.unlinkSync(plist);
    else console.error("Preserving modified " + plist);
  }
}

function main([action, ...args]) {
  if (action === "unlock") return leave(...args);
  checkFolders();
  if (action === "lock") return enter(...args);
  if (action === "prepare") return prepare(...args);
  if (action === "verify") return verify();
  if (action === "remove") return remove();
  if (action === "require-stopped") {
    const job = macRun("/bin/launchctl", ["print", "gui/" + os.userInfo().uid + "/com.pui.piweb"]);
    if (job.status !== 113 || macListener(macRun)) throw Error("Stop Pi Web and unload the modified LaunchAgent before uninstalling");
    return;
  }
  if (action === "owned-agent") return ownedAgent(validate(read(manifest))) ? "yes" : "no";
  if (args[0] === "legacy") return "Legacy";
  const tx = transaction(args[0], action);
  if (action === "apply") return apply(tx, args[1]);
  if (action === "commit") return commit(tx);
  if (action === "guard") {
    try { return guard(tx); }
    catch (error) {
      fs.writeFileSync(path.join(tx.stage, "rollback-error.txt"), error.message + "\n", { flag: "wx", mode: 0o600 });
      throw error;
    }
  }
  if (action === "undo") return finish(tx, false);
  throw Error("Invalid Mac app action");
}

try { process.stdout.write(main(process.argv.slice(2)) || ""); }
catch (error) { console.error(error.message); process.exitCode = 1; }
