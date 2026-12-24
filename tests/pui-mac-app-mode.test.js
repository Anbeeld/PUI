const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui mac "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home };
  const root = path.resolve(__dirname, "..");
  const lib = path.join(home, "lib");
  fs.mkdirSync(lib);
  for (const file of ["pui-mac-app-mode.js", "pui-config.js", "pui-updater.js", "pui-release.js"]) {
    fs.copyFileSync(path.join(root, "lib", file), path.join(lib, file));
  }
  fs.copyFileSync(path.join(root, "stack.json"), path.join(home, "stack.json"));
  fs.writeFileSync(path.join(lib, "pui-mac-build.js"), `
    const fs = require("node:fs"), path = require("node:path");
    exports.missingPrerequisites = () => {
      if (process.env.BUILD === "skip") throw Error("unexpected probe");
      return process.env.BUILD === "missing" ? ["Swift unavailable"] : [];
    };
    exports.build = ({destination, revision}) => {
      if (process.env.BUILD === "interrupt") process.kill(process.pid, "SIGKILL");
      if (process.env.BUILD === "error") throw Error("compile failed");
      const files = ["Info.plist", "MacOS/PUI", "Resources/PUI.icns", "_CodeSignature/CodeResources"];
      if (revision >= 9 && revision !== 12) files.push("Resources/Assets.car");
      for (const file of files) {
        const target = path.join(destination, "Contents", file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, "#!/bin/sh\\nexit 0\\n", { mode: 0o755 });
      }
    };
  `);
  const app = path.join(home, "Applications/PUI.app");
  const exe = path.join(app, "Contents/MacOS/PUI");
  const state = path.join(home, "Library/Application Support/PUI/app-mode.json");
  const plist = path.join(home, "Library/LaunchAgents/com.pui.piweb.plist");
  const bin = path.join(home, "bin/pi-web");
  fs.mkdirSync(path.dirname(bin));
  fs.writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  env.PATH = path.dirname(bin) + ":" + env.PATH;
  const diagnostics = [];
  const run = (...args) => {
    const result = spawnSync(process.execPath, [path.join(lib, "pui-mac-app-mode.js"), ...args], { env, encoding: "utf8" });
    if (result.stderr) diagnostics.push(result.stderr);
    if (result.status !== 0) throw Error(result.stderr);
    return result.stdout.trim();
  };
  function prepare(type = "update", mode = "auto") {
    const id = run("prepare", type, mode);
    run("apply", id, bin);
    return id;
  }
  return { home, env, exe, app, state, plist, bin, run, prepare, diagnostics };
}

const unix = { skip: process.platform === "win32" };

test("Mac desktop reuse is independent of the Windows revision", unix, t => {
  const { home, run, state, prepare, env } = fixture(t);
  run("commit", prepare("install", "Desktop"));
  const stackFile = path.join(home, "stack.json");
  const stack = JSON.parse(fs.readFileSync(stackFile));
  assert.equal(JSON.parse(fs.readFileSync(state)).revision, stack.desktop.macRevision);
  stack.desktop.revision++;
  fs.writeFileSync(stackFile, JSON.stringify(stack));
  env.BUILD = "skip";
  run("commit", prepare());
  assert.equal(run("verify"), "Desktop");
});

test("old update parent gets four files until the next modern update or app reinstall", unix, async t => {
  const { home, app, run, state, prepare, env } = fixture(t);
  const owner = { pid: process.pid, id: "old-parent" };
  const lock = path.join(home, "pui-update.lock");
  const status = path.join(home, "pui-update-status.json");
  const catalog = path.join(app, "Contents/Resources/Assets.car");
  fs.writeFileSync(lock, JSON.stringify(owner));
  fs.writeFileSync(status, JSON.stringify({ id: owner.id, phase: "installing" }));
  env.PUI_APPLY_STAGED = "1";
  assert.equal(run("lock", "update", "123", String(owner.pid)), "borrowed");
  run("commit", prepare());
  fs.writeFileSync(status, JSON.stringify({ id: owner.id, result: "success" }));
  const appLock = path.join(path.dirname(state), "app-mode.lock");
  for (let i=0; i<100 && fs.existsSync(appLock); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(!fs.existsSync(appLock));
  const fallback = JSON.parse(fs.readFileSync(state));
  assert.equal(fallback.revision, 12);
  assert.equal(Object.keys(fallback.files).length, 4);
  assert.ok(!fs.existsSync(catalog));
  assert.equal(run("verify"), "Desktop");

  fs.writeFileSync(lock, JSON.stringify({ ...owner, macCatalog: true }));
  fs.writeFileSync(status, JSON.stringify({ id: owner.id, phase: "installing" }));
  const upgraded = prepare();
  assert.ok(fs.existsSync(catalog));
  assert.equal(run("verify"), "Desktop");
  run("undo", upgraded);
  assert.deepEqual(JSON.parse(fs.readFileSync(state)), fallback);
  assert.ok(!fs.existsSync(catalog));
  fs.unlinkSync(lock);
  delete env.PUI_APPLY_STAGED;
  run("commit", prepare("reinstall", "Desktop"));
  assert.ok(fs.existsSync(catalog));
  assert.equal(run("verify"), "Desktop");
});

test("Mac catalog ownership follows the desktop revision through upgrade, rollback and removal", unix, t => {
  const { home, app, run, state, prepare } = fixture(t);
  const stackFile = path.join(home, "stack.json");
  const stack = JSON.parse(fs.readFileSync(stackFile));
  const catalog = path.join(app, "Contents/Resources/Assets.car");
  stack.desktop.macRevision = 8;
  fs.writeFileSync(stackFile, JSON.stringify(stack));
  run("commit", prepare());
  const legacy = fs.readFileSync(state, "utf8");
  assert.ok(!fs.existsSync(catalog));
  stack.desktop.macRevision = 9;
  fs.writeFileSync(stackFile, JSON.stringify(stack));
  fs.writeFileSync(catalog, "foreign");
  assert.throws(() => prepare(), /Unowned files/);
  assert.equal(fs.readFileSync(catalog, "utf8"), "foreign");
  fs.unlinkSync(catalog);
  const id = prepare();
  assert.equal(run("verify"), "Desktop");
  assert.ok(fs.existsSync(catalog));
  run("undo", id);
  assert.equal(fs.readFileSync(state, "utf8"), legacy);
  assert.ok(!fs.existsSync(catalog));
  run("commit", prepare());
  fs.appendFileSync(catalog, "edited");
  assert.throws(() => run("verify"), /integrity/);
  run("remove");
  assert.match(fs.readFileSync(catalog, "utf8"), /edited$/);
});

// Windows can reuse a child PID immediately under a parallel test load.
const exitedPid = 0x7fffffff;
function interruptedApply(fixture, type = "install", mode = "Web") {
  const id = fixture.prepare(type, mode);
  const file = path.join(path.dirname(fixture.state), id, "plan.json");
  const plan = JSON.parse(fs.readFileSync(file));
  assert.ok(Number.isSafeInteger(plan.applyPid) && plan.applyPid > 0);
  plan.applyPid = exitedPid;
  fs.writeFileSync(file, JSON.stringify(plan));
  return id;
}

for (const change of ["empty directory", "missing execute permission"]) {
  test("Mac uninstall preserves a bundle with " + change, unix, t => {
    const { app, exe, run, prepare } = fixture(t);
    run("commit", prepare("update", "Desktop"));
    if (change === "empty directory") fs.mkdirSync(path.join(app, "custom"));
    else fs.chmodSync(exe, 0o644);
    run("remove");
    assert.ok(fs.existsSync(exe));
  });
}

test("Mac lifecycle recovers interrupted Web apply only after its owner exits", t => {
  const context = fixture(t);
  const { run, prepare, home, state, plist } = context;
  const pid = String(process.pid);
  const id = prepare("install", "Web");
  assert.throws(() => run("lock", "uninstall", pid), /App transaction in progress/);
  assert.equal(run("verify"), "Web");
  run("undo", id);
  for (const purpose of ["install", "update", "uninstall"]) {
    fs.writeFileSync(path.join(home, "pui-update.lock"), JSON.stringify({ pid: exitedPid, id: "abandoned" }));
    interruptedApply(context);
    const next = run("lock", purpose, pid);
    assert.ok(!fs.existsSync(state) && !fs.existsSync(plist));
    run("unlock", next, pid);
  }
});

test("Mac recovery preserves concurrent changes, rejects unsafe locks and honors outer success", t => {
  const context = fixture(t);
  const { run, home, state, plist } = context;
  const support = path.dirname(state);
  const lock = path.join(support, "app-mode.lock");
  const pid = String(process.pid);
  fs.mkdirSync(support, { recursive: true });
  fs.writeFileSync(lock, "../outside");
  assert.throws(() => run("lock", "install", pid), /Invalid app transaction/);
  fs.unlinkSync(lock);
  const owner = { pid: exitedPid, id: "abandoned" };
  const status = path.join(home, "pui-update-status.json");
  fs.writeFileSync(path.join(home, "pui-update.lock"), JSON.stringify(owner));
  fs.writeFileSync(status, JSON.stringify({ id: owner.id, phase: "installing" }));
  const id = interruptedApply(context, "update");
  const ready = path.join(support, id, "ready");
  fs.writeFileSync(ready, pid);
  assert.throws(() => run("lock", "uninstall", pid), /App transaction in progress/);
  fs.writeFileSync(ready, String(exitedPid));
  fs.writeFileSync(status, JSON.stringify({ id: owner.id, result: "success" }));
  run("unlock", run("lock", "install", pid), pid);
  assert.equal(run("verify"), "Web");
  assert.ok(!fs.existsSync(lock));
  fs.writeFileSync(path.join(home, "pui-update.lock"), JSON.stringify(owner));
  interruptedApply(context);
  fs.appendFileSync(plist, "custom");
  assert.throws(() => run("lock", "update", pid), /rollback conflict/);
  assert.ok(fs.existsSync(lock));
  assert.match(fs.readFileSync(plist, "utf8"), /custom$/);
});

test("Mac restoring updater reclaims its own interrupted apply before guard launch", t => {
  const context = fixture(t);
  const { run, home, env, state } = context;
  const owner = { id: "outer", pid: process.pid };
  const status = path.join(home, "pui-update-status.json");
  env.PUI_APPLY_STAGED = "1";
  fs.writeFileSync(path.join(home, "pui-update.lock"), JSON.stringify(owner));
  fs.writeFileSync(status, JSON.stringify({ id: owner.id, phase: "installing" }));
  const id = interruptedApply(context, "update");
  const file = path.join(path.dirname(state), id, "plan.json");
  const plan = JSON.parse(fs.readFileSync(file));
  const borrow = () => run("lock", "update", "123", String(owner.pid));
  assert.throws(borrow, /App transaction in progress/);
  fs.writeFileSync(status, JSON.stringify({ id: owner.id, phase: "restoring" }));
  for (const change of [{ outer: "different" }, { applyPid: process.pid }]) {
    fs.writeFileSync(file, JSON.stringify({ ...plan, ...change }));
    assert.throws(borrow, /App transaction in progress/);
    assert.equal(run("verify"), "Web");
  }
  fs.writeFileSync(file, JSON.stringify(plan));
  assert.equal(borrow(), "borrowed");
  assert.equal(run("verify"), "Legacy");
});

test("Mac recovery rejects a foreign LaunchAgent with a matching journal hash", t => {
  const context = fixture(t);
  const { run, prepare, state, plist, env } = context;
  run("commit", prepare("install", "Web"));
  env.PATH += ":/changed";
  const file = path.join(path.dirname(state), interruptedApply(context), "plan.json");
  const plan = JSON.parse(fs.readFileSync(file));
  delete plan.ownerPid;
  const prior = JSON.parse(plan.prior);
  const foreign = path.join(context.home, "foreign", "pi-web");
  const canonical = require("../lib/pui-updater").macLaunchAgentText(foreign, path.dirname(foreign) + ":" + env.PATH);
  for (const registration of [plan.registration + "<!-- foreign -->", canonical]) {
    prior.agent = require("node:crypto").createHash("sha256").update(registration).digest("hex");
    fs.writeFileSync(file, JSON.stringify({ ...plan, registration, prior: JSON.stringify(prior) }));
    assert.throws(() => run("lock", "install", String(process.pid)), /Invalid app transaction plan/);
    assert.equal(fs.readFileSync(plist, "utf8"), plan.launch);
    assert.equal(fs.readFileSync(state, "utf8"), plan.after);
  }
});

test("Mac recovery requires the saved Desktop bundle or an already restored original", unix, t => {
  const context = fixture(t);
  const { run, prepare, home, app, state, plist } = context;
  run("commit", prepare("update", "Desktop"));
  fs.writeFileSync(path.join(home, "pui-update.lock"), JSON.stringify({ pid: exitedPid, id: "abandoned" }));
  const id = interruptedApply(context);
  const support = path.dirname(state);
  const previous = path.join(support, id, "previous.app");
  const saved = path.join(home, "saved.app");
  fs.renameSync(previous, saved);
  const pid = String(process.pid);
  const recover = () => run("lock", "install", pid);
  for (const replacement of [false, true]) {
    if (replacement) fs.mkdirSync(app);
    assert.throws(recover, /rollback conflict/);
    assert.equal(run("verify"), "Web");
    assert.ok(fs.existsSync(plist));
    assert.equal(fs.readFileSync(path.join(support, "app-mode.lock"), "utf8"), id);
    assert.equal(fs.existsSync(app), replacement);
  }
  fs.rmdirSync(app);
  fs.renameSync(saved, app);
  run("unlock", recover(), pid);
  assert.equal(run("verify"), "Desktop");
  assert.ok(!fs.existsSync(plist));
});

for (const mode of ["Desktop", "Web"]) {
  test("Mac recovers an interrupted " + mode + " commit after preserving a modified app", unix, t => {
    const context = fixture(t);
    const { run, prepare, home, state, exe } = context;
    run("commit", prepare("install", "Desktop"));
    const prior = fs.readFileSync(state, "utf8");
    fs.writeFileSync(exe, "custom");
    fs.writeFileSync(path.join(home, "pui-update.lock"), JSON.stringify({ pid: exitedPid, id: "abandoned" }));
    const id = interruptedApply(context, "reinstall", mode);
    const support = path.dirname(state);
    const backup = path.join(support, "modified-" + id + ".app");
    fs.renameSync(path.join(support, id, "previous.app"), backup);
    const saved = path.join(backup, "Contents/MacOS/PUI");
    const pid = String(process.pid);
    fs.writeFileSync(saved, "edited after interruption");
    assert.throws(() => run("lock", "install", pid), /rollback conflict/);
    assert.equal(fs.readFileSync(saved, "utf8"), "edited after interruption");
    assert.equal(run("verify"), mode);
    fs.writeFileSync(saved, "custom");
    for (let i=0; i<2; i++) run("unlock", run("lock", "install", pid), pid);
    assert.equal(fs.readFileSync(exe, "utf8"), "custom");
    assert.equal(fs.readFileSync(state, "utf8"), prior);
    assert.ok(!fs.existsSync(path.join(support, "app-mode.lock")));
  });
}

test("Mac commit refuses to overwrite an existing backup path", unix, t => {
  const { run, prepare, state, exe } = fixture(t);
  run("commit", prepare("install", "Desktop"));
  fs.writeFileSync(exe, "custom");
  const id = prepare("reinstall", "Desktop");
  const backup = path.join(path.dirname(state), "modified-" + id + ".app");
  fs.mkdirSync(backup);
  assert.throws(() => run("commit", id), /backup conflict/);
  run("undo", id);
  assert.deepEqual(fs.readdirSync(backup), []);
  assert.equal(fs.readFileSync(exe, "utf8"), "custom");
});

test("Mac rollback checks the previous bundle before moving the new Desktop app", unix, t => {
  const { run, prepare, app, state, exe } = fixture(t);
  run("commit", prepare("update", "Desktop"));
  const id = prepare("reinstall", "Desktop");
  const stage = path.join(path.dirname(state), id);
  const previous = path.join(stage, "previous.app");
  const info = path.join(previous, "Contents/Info.plist");
  const original = fs.readFileSync(info);
  fs.appendFileSync(info, "foreign");
  assert.throws(() => run("undo", id), /rollback conflict/);
  assert.ok(fs.existsSync(exe));
  fs.writeFileSync(info, original);
  fs.renameSync(app, path.join(stage, "PUI.app"));
  run("undo", id);
  assert.equal(run("verify"), "Desktop");
});

test("Mac apply rejects executable permission drift after preparation", unix, t => {
  const { run, prepare, exe, bin } = fixture(t);
  run("commit", prepare("install", "Desktop"));
  const id = run("prepare", "reinstall", "Desktop");
  fs.chmodSync(exe, 0o644);
  assert.throws(() => run("apply", id, bin), /files changed/);
  run("undo", id);
  assert.equal(fs.statSync(exe).mode & 0o777, 0o644);
});

test("Mac rollback preserves executable permissions captured before repair", unix, t => {
  const { run, prepare, exe, state } = fixture(t);
  run("commit", prepare("install", "Desktop"));
  fs.chmodSync(exe, 0o755);
  const id = prepare("reinstall", "Desktop");
  const previous = path.join(path.dirname(state), id, "previous.app/Contents/MacOS/PUI");
  const replacementMode = fs.statSync(exe).mode & 0o777;
  fs.chmodSync(previous, 0o644);
  assert.throws(() => run("undo", id), /rollback conflict/);
  assert.equal(fs.statSync(exe).mode & 0o777, replacementMode);
  fs.chmodSync(previous, 0o755);
  fs.chmodSync(exe, replacementMode ^ 0o010);
  assert.throws(() => run("undo", id), /changed during rollback/);
  fs.chmodSync(exe, replacementMode);
  run("undo", id);
  assert.equal(run("verify"), "Desktop");
  fs.chmodSync(exe, 0o644);
  const repair = prepare("update", "Desktop");
  assert.equal(run("verify"), "Desktop");
  run("undo", repair);
  assert.equal(fs.statSync(exe).mode & 0o777, 0o644);
});

test("Mac recovers legacy journals without deleting foreign staging files", t => {
  const { run, prepare, state } = fixture(t);
  const stage = path.join(path.dirname(state), prepare("install", "Web"));
  const file = path.join(stage, "plan.json");
  const plan = JSON.parse(fs.readFileSync(file));
  delete plan.ownerPid;
  delete plan.applyPid;
  const pid = String(process.pid);
  fs.writeFileSync(file, JSON.stringify({ ...plan, registration: "foreign" }));
  assert.throws(() => run("lock", "install", pid), /Invalid app transaction plan/);
  assert.equal(run("verify"), "Web");
  fs.writeFileSync(file, JSON.stringify(plan));
  const custom = path.join(stage, "custom");
  fs.writeFileSync(custom, "keep");
  run("unlock", run("lock", "install", pid), pid);
  assert.equal(run("verify"), "Legacy");
  assert.equal(fs.readFileSync(custom, "utf8"), "keep");
});

test("Mac announces the switch to PUI Desktop only for a legacy update with prerequisites", unix, t => {
  const { run, prepare, diagnostics, env, exe } = fixture(t);
  run("undo", prepare("install"));
  env.BUILD = "missing";
  run("undo", prepare());
  assert.doesNotMatch(diagnostics.join(""), /switch to PUI Desktop/);
  env.BUILD = "error";
  assert.throws(() => prepare(), /compile failed/);
  assert.match(diagnostics.at(-1), /switch to PUI Desktop[\s\S]+\.\/install\.sh --app-mode Web[\s\S]+\.\/install\.sh --reinstall-app --app-mode Web[\s\S]+compile failed/);
  diagnostics.length = 0;
  delete env.BUILD;
  run("commit", prepare());
  fs.unlinkSync(exe);
  run("commit", prepare());
  assert.equal(diagnostics.join("").match(/switch to PUI Desktop/g)?.length, 1);
});

test("Mac legacy updates default to Desktop, preserve disabled startup, reuse, repair and roll back", unix, t => {
  const { run, prepare, state, plist, exe, env } = fixture(t);
  run("undo", prepare());
  for (const file of [state, plist, exe]) assert.ok(!fs.existsSync(file));
  run("commit", prepare());
  assert.equal(run("verify"), "Desktop");
  assert.ok(!fs.existsSync(plist));
  env.BUILD = "skip";
  run("commit", prepare());
  fs.unlinkSync(exe);
  assert.throws(() => run("verify"), /integrity/);
  assert.throws(() => prepare(), /unexpected probe/);
  delete env.BUILD;
  run("commit", prepare());
  assert.equal(run("verify"), "Desktop");
  env.BUILD = "error";
  assert.throws(() => prepare("reinstall"), /compile failed/);
  assert.equal(run("verify"), "Desktop");
  run("undo", prepare("install", "Web"));
  assert.equal(run("verify"), "Desktop");
  assert.ok(!fs.existsSync(plist));
});

test("Mac automatically records Web only for missing prerequisites and honors mode switches", unix, t => {
  const { run, prepare, plist, exe, env } = fixture(t);
  env.BUILD = "missing";
  run("commit", prepare("install", "Desktop"));
  assert.equal(run("verify"), "Web");
  assert.ok(fs.existsSync(plist));
  env.BUILD = "skip";
  run("commit", prepare());
  assert.equal(run("verify"), "Web");
  delete env.BUILD;
  run("commit", prepare("reinstall", "Desktop"));
  assert.ok(fs.existsSync(exe));
  run("commit", prepare("reinstall", "Web"));
  assert.ok(!fs.existsSync(exe));
  assert.equal(run("verify"), "Web");
});

test("Mac refuses unowned app paths and preserves modified entries on removal", unix, t => {
  const { run, prepare, state, plist, exe, app, env } = fixture(t);
  fs.mkdirSync(app, { recursive: true });
  assert.throws(() => prepare(), /unowned/i);
  fs.rmdirSync(app);
  run("commit", prepare("install"));
  fs.writeFileSync(exe, "custom");
  fs.writeFileSync(plist, fs.readFileSync(plist, "utf8").replace("</string>\n  </dict>", ":/custom</string>\n  </dict>"));
  assert.throws(() => prepare(), /LaunchAgent/);
  run("remove");
  assert.equal(fs.readFileSync(exe, "utf8"), "custom");
  assert.ok(fs.readFileSync(plist, "utf8").includes(":/custom"));
  assert.ok(!fs.existsSync(state));
  env.PATH += ":/custom";
  run("remove");
  assert.ok(fs.existsSync(plist));
  assert.equal(run("owned-agent"), "no");
  assert.throws(() => prepare(), /LaunchAgent/);
});

test("Mac legacy registration requires the active Pi Web bin and matching PATH", unix, t => {
  const { run, prepare, plist, bin, env } = fixture(t);
  const { macLaunchAgentText } = require("../lib/pui-updater");
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  for (const [program, search] of [[bin, env.PATH + ":/custom"], ["/opt/bin/pi-web", "/usr/bin:/custom"]]) {
    fs.writeFileSync(plist, macLaunchAgentText(program, path.dirname(program) + ":" + search));
    assert.equal(run("owned-agent"), "no");
    assert.throws(() => prepare(), /LaunchAgent/);
    run("remove");
    assert.ok(fs.existsSync(plist));
  }
  fs.writeFileSync(plist, macLaunchAgentText(bin, path.dirname(bin) + ":" + env.PATH));
  assert.equal(run("owned-agent"), "yes");
  run("commit", prepare());
  assert.equal(run("verify"), "Desktop");
});

test("Mac guard restores prior state when the outer update starts rollback", unix, async t => {
  const { run, prepare, home, state, exe } = fixture(t);
  const status = path.join(home, "pui-update-status.json");
  const owner = { pid: process.pid, id: "test-owner" };
  fs.writeFileSync(path.join(home, "pui-update.lock"), JSON.stringify(owner));
  fs.writeFileSync(status, JSON.stringify({ id: owner.id, phase: "installing" }));
  run("commit", prepare());
  assert.ok(fs.existsSync(state) && fs.existsSync(exe));
  fs.writeFileSync(status, JSON.stringify({ id: owner.id, phase: "restoring" }));
  const lock = path.join(path.dirname(state), "app-mode.lock");
  for (let i=0; i<100 && fs.existsSync(lock); i++) await new Promise(resolve => setTimeout(resolve, 50));
  for (const file of [lock, state, exe]) assert.ok(!fs.existsSync(file), file);
});

test("Mac app-only entry point verifies the installation, honors opt-outs, and undoes failed startup", unix, t => {
  const { home, env, run, state, exe, plist } = fixture(t);
  const lib = path.join(home, "lib");
  const bin = path.join(home, "bin");
  fs.copyFileSync(path.join(__dirname, "../install.sh"), path.join(home, "install.sh"));
  fs.copyFileSync(path.join(__dirname, "../lib/pui-stack.js"), path.join(lib, "pui-stack.js"));
  const stub = (name, script) => fs.writeFileSync(path.join(bin, name), "#!/bin/sh\n" + script + "\n", { mode: 0o755 });
  stub("uname", "echo Darwin");
  stub("sw_vers", "echo macOS");
  stub("launchctl", 'echo "state = running"');
  stub("open", 'test ! -e "$HOME/pui-update.lock" || exit 1\necho "$1" >> "$HOME/opened"');
  for (const name of ["pi", "npm", "curl", "git"]) stub(name, 'touch "$HOME/unexpected"; exit 1');
  for (const name of ["pui-update-extension", "pui-web-integration"]) {
    fs.writeFileSync(path.join(lib, name + ".js"), 'if (process.argv[2] !== "verify" || process.env.NO_IDENTITY) process.exit(1);');
  }
  fs.renameSync(path.join(lib, "pui-updater.js"), path.join(lib, "original.js"));
  fs.writeFileSync(path.join(lib, "pui-updater.js"), [
    'module.exports = require("./original");',
    'if (require.main === module && (process.argv[2] !== "start-mac" || process.env.FAIL_START)) process.exit(1);',
  ].join("\n"));
  env.PATH = bin + ":" + path.dirname(process.execPath) + ":/usr/bin:/bin";
  const install = (...args) => {
    const result = spawnSync("bash", ["install.sh", "--reinstall-app", ...args], { cwd: home, env, encoding: "utf8" });
    assert.ok(!fs.existsSync(path.join(home, "pui-update.lock")));
    assert.ok(!fs.existsSync(path.join(home, "unexpected")));
    return result;
  };
  assert.equal(install("--no-pwa").status, 64);
  assert.equal(install("--app-mode", "bad").status, 64);
  env.NO_IDENTITY = "1";
  assert.equal(install().status, 1);
  assert.ok(!fs.existsSync(state));
  delete env.NO_IDENTITY;
  const desktop = install("--no-browser");
  assert.equal(desktop.status, 0, desktop.stderr);
  assert.equal(run("verify"), "Desktop");
  const opened = path.join(home, "opened");
  assert.ok(!fs.existsSync(opened));
  env.FAIL_START = "1";
  assert.equal(install("--app-mode", "Web").status, 1);
  assert.equal(run("verify"), "Desktop");
  assert.ok(fs.existsSync(exe) && fs.existsSync(plist));
  delete env.FAIL_START;
  const web = install("--app-mode", "Web");
  assert.equal(web.status, 0, web.stderr);
  assert.equal(run("verify"), "Web");
  assert.equal(fs.readFileSync(opened, "utf8").trim(), require("../stack.json").piWeb.url);
  assert.equal(install("--app-mode", "Desktop").status, 0);
  assert.ok(fs.readFileSync(opened, "utf8").includes(path.join(home, "Applications/PUI.app")));
  run("remove");
  for (const file of [exe, state, plist]) assert.ok(!fs.existsSync(file));
});

test("Mac Web verification rejects an endpoint that differs from the stack", unix, t => {
  const { prepare, run, state } = fixture(t);
  run("commit", prepare("install", "Web"));
  const record = JSON.parse(fs.readFileSync(state));
  record.url = "http://127.0.0.1:30142";
  fs.writeFileSync(state, JSON.stringify(record));
  assert.throws(() => run("verify"), /endpoint mismatch/);
});

test("Mac staged update rejects missing shared tools or old Node before acquiring the lock", unix, t => {
  const { home, env } = fixture(t);
  const source = fs.readFileSync(path.join(__dirname, "../update.sh"), "utf8");
  const prefix = source.slice(0, source.indexOf("PLIST_LABEL="));
  assert.ok(prefix.includes("lock update") && !prefix.includes("stop-mac"));
  fs.writeFileSync(path.join(home, "update.sh"), prefix);
  fs.copyFileSync(path.join(__dirname, "../package.json"), path.join(home, "package.json"));
  fs.copyFileSync(path.join(__dirname, "../lib/pui-stack.js"), path.join(home, "lib/pui-stack.js"));
  fs.writeFileSync(path.join(home, "lib/pui-mac-app-mode.js"), 'console.error("reached lock"); process.exit(1)');
  env.PUI_CAN_DEFER_IDLE = "1";
  for (const tool of ["git", "npm", "uname"]) {
    fs.writeFileSync(path.join(home, "bin", tool), "#!/bin/sh\n" + (tool === "uname" ? "echo Darwin" :
      'test "$FAIL_TOOL" != "' + tool + '" && echo version'), { mode: 0o755 });
  }
  for (const tool of ["git", "npm", "node", "none"]) {
    const stack = { ...require("../stack.json"), minimumNode: tool === "node" ? "999.0.0" : process.versions.node };
    fs.writeFileSync(path.join(home, "stack.json"), JSON.stringify(stack));
    const result = spawnSync("bash", ["update.sh", "--apply-staged"], {
      cwd: home, env: { ...env, FAIL_TOOL: tool }, encoding: "utf8",
    });
    assert.equal(result.status, 76, result.stderr);
    assert.equal(result.stderr.includes("reached lock"), tool === "none", result.stderr);
    if (tool !== "none") assert.match(result.stderr, new RegExp(tool, "i"));
  }
});

test("Mac interrupted build and abandoned preparation never block later transactions", unix, t => {
  const { env, run, prepare, state } = fixture(t);
  env.BUILD = "interrupt";
  assert.throws(() => prepare("install"));
  const lock = path.join(path.dirname(state), "app-mode.lock");
  assert.ok(!fs.existsSync(lock));
  delete env.BUILD;
  run("prepare", "install", "Desktop");
  assert.ok(!fs.existsSync(lock));
  const discarded = run("prepare", "install", "Web");
  run("undo", discarded);
  run("commit", prepare("install"));
  assert.equal(run("verify"), "Desktop");
});

test("Mac uninstall rejects an active app transaction before stopping the backend", unix, t => {
  const { home, env, prepare, run } = fixture(t);
  const id = prepare("install");
  fs.copyFileSync(path.join(__dirname, "../uninstall.sh"), path.join(home, "uninstall.sh"));
  fs.copyFileSync(path.join(__dirname, "../lib/pui-stack.js"), path.join(home, "lib/pui-stack.js"));
  fs.writeFileSync(path.join(home, "bin/uname"), "#!/bin/sh\necho Darwin\n", { mode: 0o755 });
  const updater = path.join(home, "lib/pui-updater.js");
  fs.renameSync(updater, path.join(home, "lib/original.js"));
  fs.writeFileSync(updater, 'module.exports = require("./original"); if (require.main === module) require("node:fs").writeFileSync("attempted", "yes");');
  const result = spawnSync("bash", ["uninstall.sh"], { cwd: home, env, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /App transaction in progress/);
  assert.ok(!fs.existsSync(path.join(home, "attempted")));
  assert.ok(!fs.existsSync(path.join(home, "pui-update.lock")));
  assert.throws(() => prepare("install"), /App transaction in progress/);
  run("undo", id);
});

test("Mac guard retains outer success across immediate restart and quit status writes", unix, async t => {
  const { home, env, run, prepare, state } = fixture(t);
  const status = path.join(home, "pui-update-status.json");
  const owner = { pid: process.pid, id: "test-owner" };
  fs.writeFileSync(path.join(home, "pui-update.lock"), JSON.stringify(owner));
  fs.writeFileSync(status, JSON.stringify({ id: owner.id, phase: "installing" }));
  const id = prepare();
  // Pause before guard launch to reproduce an entire lifecycle write between polls.
  const result = spawnSync(process.execPath, ["-e", `
    Object.defineProperty(process, "platform", { value: "darwin" });
    const { writeStatus } = require("./lib/pui-updater");
    writeStatus({ id: "test-owner", phase: "complete", target: "1.5.0", result: "success" });
    writeStatus({ id: "restart", phase: "restarting", result: null });
    writeStatus({ id: "restart", phase: "complete", result: "restarted" });
    writeStatus({ id: "quit", phase: "complete", result: "quit" });
  `], { cwd: home, env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(fs.readFileSync(status)).result, "quit");
  run("commit", id);
  fs.unlinkSync(path.join(home, "pui-update.lock"));
  const lock = path.join(path.dirname(state), "app-mode.lock");
  for (let i=0; i<120 && fs.existsSync(lock); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(!fs.existsSync(lock));
  assert.equal(run("verify"), "Desktop");
});

test("Mac uninstall with edited registration requires a stopped backend", unix, t => {
  const { home, env, prepare, run, plist, state } = fixture(t);
  run("commit", prepare("install", "Web"));
  fs.appendFileSync(plist, "<!-- edited -->");
  fs.copyFileSync(path.join(__dirname, "../uninstall.sh"), path.join(home, "uninstall.sh"));
  fs.copyFileSync(path.join(__dirname, "../lib/pui-stack.js"), path.join(home, "lib/pui-stack.js"));
  fs.writeFileSync(path.join(home, "bin/uname"), "#!/bin/sh\necho Darwin\n", { mode: 0o755 });
  fs.writeFileSync(path.join(home, "bin/npm"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  fs.writeFileSync(path.join(home, "probes.js"), `
    require("node:child_process").spawnSync = (file) => {
      if (file.endsWith("launchctl")) return { status: 113 };
      if (file.endsWith("lsof")) return { status: 0, stdout: "p4123\\n" };
      throw Error("unexpected command " + file);
    };
  `);
  env.NODE_OPTIONS = "--require=./probes.js";
  const result = spawnSync("bash", ["uninstall.sh"], { cwd: home, env, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Stop Pi Web/);
  assert.ok(fs.existsSync(state) && fs.existsSync(plist));
});

test("Mac running(pid) treats EPERM as a live process instead of rethrowing", t => {
  const context = fixture(t);
  const { home, env, state } = context;
  const id = interruptedApply(context, "install", "Web");
  const planFile = path.join(path.dirname(state), id, "plan.json");
  const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
  plan.applyPid = 424242;
  fs.writeFileSync(planFile, JSON.stringify(plan));
  const result = spawnSync(process.execPath, ["-e", `
    const orig = process.kill;
    process.kill = (pid, sig) => {
      if (pid === 424242) { const e = new Error("EPERM"); e.code = "EPERM"; throw e; }
      return orig.call(process, pid, sig);
    };
    require(process.argv[1]);
  `, path.join(home, "lib", "pui-mac-app-mode.js"), "lock", "install", String(process.pid)], {
    env, encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /App transaction in progress/);
  assert.doesNotMatch(result.stderr, /EPERM/);
});
