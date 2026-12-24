"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const mode = path.resolve(__dirname, "../lib/pui-app-mode.js");
const canonicalBat = '@echo off\r\nset PI_WEB_SKIP_VERSION_CHECK=1\r\n"%APPDATA%\\npm\\pi-web.cmd" --no-open\r\n';
const files = ["PUI.exe", "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll", "WebView2Loader.dll", "LICENSE.txt"];

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pui app mode "));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const paths = [tmp, path.join(tmp, "Programs menu"), path.join(tmp, "Startup"), path.join(tmp, "Roaming")];
  const bin = path.join(tmp, "Programs/PUI");
  const manifest = path.join(tmp, "PUI/app-mode.json");
  const vbs = path.join(paths[2], "pui-piweb.vbs");
  const bat = path.join(paths[2], "pui-piweb.bat");
  const launcher = path.join(paths[2], "PUI.lnk");
  const menu = path.join(paths[1], "PUI.lnk");
  const journal = path.join(tmp, "PUI");
  function command(action, ...args) {
    const result = spawnSync(process.execPath, [mode, action, ...paths, ...args.map(String)], {
      encoding: "utf8", env: { ...process.env, TEMP:tmp, TMP:tmp, TMPDIR:tmp, USERPROFILE:tmp, HOME:tmp }, timeout:15000,
    });
    if (result.status !== 0) throw new Error(result.stderr || String(result.error));
    return JSON.parse(result.stdout);
  }
  function stage(target = "auto", revision = 1, type = "install", autostart = "auto", rebuild = false, previousVersion = "1.4.1") {
    const plan = command("plan", target, revision, type, autostart, rebuild, previousVersion);
    const stageDir = path.join(journal, plan.id, "build");
    if (plan.build) for (const file of files) fs.writeFileSync(path.join(stageDir, file), file + revision);
    if (plan.mode === "Desktop") {
      fs.writeFileSync(path.join(stageDir, "menu.lnk"), "menu-" + plan.id);
      if (plan.autostart) fs.writeFileSync(path.join(stageDir, "startup.lnk"), "startup-" + plan.id);
    }
    return command("apply", plan.id);
  }
  const finish = app => command("commit", app.id);
  function interrupt(action, ...args) {
    const result = spawnSync(process.execPath, ["-e",
      'process.stdout.write(require("node:child_process").execFileSync(process.execPath, process.argv.slice(1)))',
      mode, action, ...paths, ...args.map(String)], {
      encoding:"utf8", env:{ ...process.env, TEMP:tmp, TMP:tmp, TMPDIR:tmp, USERPROFILE:tmp, HOME:tmp },
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  return { tmp, vbs, bat, launcher, menu, manifest, command, stage, finish, bin, interrupt };
}

test("Windows lifecycle reclaims an exited shell's lock and refuses live or unreadable owners", { skip:process.platform !== "win32" }, t => {
  const { tmp } = fixture(t);
  const lock = path.join(tmp, "pui-update.lock");
  const shell = script => spawnSync("powershell.exe", ["-NoProfile", "-Command",
    "$ErrorActionPreference='Stop'; . ./lib/pui-windows-runtime.ps1; " + script], {
    encoding:"utf8", env:{ ...process.env, TEMP:tmp, TMP:tmp },
  });
  for (const text of [JSON.stringify({ pid: process.pid }), "{", "{}"]) {
    fs.writeFileSync(lock, text);
    assert.notEqual(shell("Enter-PuiLifecycle restart").status, 0);
    assert.equal(fs.readFileSync(lock, "utf8"), text);
    fs.unlinkSync(lock);
  }
  const first = shell("Enter-PuiLifecycle install");
  assert.equal(first.status, 0, first.stderr);
  const next = shell("$lock=Enter-PuiLifecycle restart; Exit-PuiLifecycle $lock");
  assert.equal(next.status, 0, next.stderr);
  assert.ok(!fs.existsSync(lock) && !fs.existsSync(lock + ".recover"));
});

test("interrupted preparation releases only its own staging files on preflight or removal", t => {
  const { tmp, interrupt, command } = fixture(t);
  for (const action of ["preflight", "remove"]) {
    const { id } = interrupt("plan", "Desktop", 1, "install", true, false);
    const stage = path.join(tmp, "PUI", id);
    const extra = path.join(stage, "build", "other");
    fs.writeFileSync(extra, "unrelated");
    assert.equal(command("get").mode, "Legacy");
    assert.ok(fs.existsSync(path.join(tmp, "PUI/app-mode.lock")));
    command(action);
    assert.equal(fs.readFileSync(extra, "utf8"), "unrelated");
    assert.ok(!fs.existsSync(path.join(tmp, "PUI/app-mode.lock")));
  }
});

test("interrupted apply rolls back from a validated journal, including older UUID transactions", t => {
  const { tmp, interrupt, command, stage, finish, manifest, launcher } = fixture(t);
  finish(stage("Desktop"));
  const before = fs.readFileSync(manifest);
  for (const legacy of [false, true]) {
    const { id } = interrupt("plan", "Web", 1, "install", true, false);
    command("apply", id);
    const plan = path.join(tmp, "PUI", id, "plan.json");
    const data = JSON.parse(fs.readFileSync(plan));
    if (legacy) { delete data.ownerPid; delete data.applyPid; }
    fs.writeFileSync(plan, JSON.stringify({ ...data, after:{ ...data.after, "../bad":null } }));
    assert.throws(() => command("preflight"), /Invalid app/);
    assert.equal(command("get").mode, "Web");
    fs.writeFileSync(plan, JSON.stringify(data));
    assert.equal(command("get", "prepare").mode, "Desktop");
    assert.deepEqual(fs.readFileSync(manifest), before);
    assert.ok(fs.existsSync(launcher));
  }
});

for (const prior of ["Web", "Desktop"]) {
  test("interrupted recovery checks ownership of " + prior + " backups even with matching journal hashes", t => {
    const { tmp, interrupt, command, stage, finish, vbs, bat, menu, launcher, manifest } = fixture(t);
    finish(stage(prior));
    if (prior === "Web") fs.writeFileSync(bat, canonicalBat);
    const targets = prior === "Web" ? { vbs, bat } : { menu, startup:launcher };
    const { id } = interrupt("plan", "Web", 1, "install", false, false);
    command("apply", id);
    const dir = path.join(tmp, "PUI", id);
    const plan = path.join(dir, "plan.json");
    const data = JSON.parse(fs.readFileSync(plan));
    const applied = fs.readFileSync(manifest);
    for (const [key, target] of Object.entries(targets)) {
      const backup = path.join(dir, key + ".before");
      const original = fs.readFileSync(backup);
      fs.writeFileSync(backup, "edited");
      const forged = require("node:crypto").createHash("sha256").update("edited").digest("hex");
      fs.writeFileSync(plan, JSON.stringify({ ...data, current:{ ...data.current, [key]:forged } }));
      assert.throws(() => command("preflight"), /Modified Startup launcher|unowned shortcut/);
      assert.ok(!fs.existsSync(target));
      assert.deepEqual(fs.readFileSync(manifest), applied);
      fs.writeFileSync(backup, original);
    }
    fs.writeFileSync(plan, JSON.stringify(data));
    assert.equal(command("preflight").mode, prior);
    for (const target of Object.values(targets)) assert.ok(fs.existsSync(target));
  });
}

test("interrupted recovery rejects forged replacement hashes and preserves later edits", t => {
  const { tmp, interrupt, command, vbs, manifest } = fixture(t);
  const { id } = interrupt("plan", "Web", 1, "install", true, false);
  command("apply", id);
  const plan = path.join(tmp, "PUI", id, "plan.json");
  const data = JSON.parse(fs.readFileSync(plan));
  fs.writeFileSync(vbs, "edited");
  const forged = require("node:crypto").createHash("sha256").update("edited").digest("hex");
  fs.writeFileSync(plan, JSON.stringify({ ...data, after:{ ...data.after, vbs:forged } }));
  assert.throws(() => command("preflight"), /Invalid app/);
  assert.ok(fs.existsSync(manifest));
  fs.writeFileSync(plan, JSON.stringify(data));
  assert.throws(() => command("preflight"), /rollback conflict/);
  assert.equal(fs.readFileSync(vbs, "utf8"), "edited");
  assert.ok(!fs.existsSync(manifest));
});

test("a restoring worker recovers an abandoned apply but leaves a live guard alone", t => {
  const { tmp, interrupt, command, manifest } = fixture(t);
  const lock = path.join(tmp, "pui-update.lock");
  const status = path.join(tmp, "pui-update-status.json");
  fs.writeFileSync(lock, JSON.stringify({ id:"outer", pid:process.pid }));
  fs.writeFileSync(status, JSON.stringify({ id:"outer", phase:"installing" }));
  const { id } = interrupt("plan", "Web", 1, "update", true, false, "1.5.0");
  command("apply", id);
  assert.throws(() => command("preflight"), /in progress/);
  const ready = path.join(tmp, "PUI", id, "ready");
  fs.writeFileSync(ready, String(process.pid));
  fs.writeFileSync(status, JSON.stringify({ id:"outer", phase:"restoring" }));
  assert.throws(() => command("preflight"), /in progress/);
  assert.ok(fs.existsSync(manifest));
  fs.unlinkSync(ready);
  assert.equal(command("preflight").mode, "Legacy");
  assert.ok(!fs.existsSync(manifest));
});

test("canonical BAT migrates once, rolls back byte-for-byte and is preserved after editing", t => {
  const { bat, vbs, launcher, command, stage, finish } = fixture(t);
  fs.mkdirSync(path.dirname(bat));
  fs.writeFileSync(bat, canonicalBat);
  assert.equal(command("verify", 1).autostart, true);
  const desktop = stage("auto", 1, "update");
  assert.equal(desktop.autostart, true);
  assert.ok(fs.existsSync(launcher) && !fs.existsSync(bat));
  command("undo", desktop.id);
  assert.equal(fs.readFileSync(bat, "utf8"), canonicalBat);
  assert.ok(!fs.existsSync(launcher));
  finish(stage("Web"));
  assert.ok(fs.existsSync(vbs) && !fs.existsSync(bat));
  fs.writeFileSync(bat, canonicalBat);
  assert.throws(() => command("verify", 1), /Duplicate/);
  fs.writeFileSync(bat, canonicalBat + "edited");
  assert.throws(() => command("preflight"), /Modified Startup launcher/);
  command("remove");
  assert.equal(fs.readFileSync(bat, "utf8"), canonicalBat + "edited");
  fs.writeFileSync(bat, canonicalBat);
  command("remove");
  assert.ok(!fs.existsSync(bat));
});

for (const boundary of ["app-mode.lock", "plan.json"]) {
  test("restoring preflight tolerates guard cleanup after reading " + boundary, t => {
    const { tmp, stage, manifest } = fixture(t);
    fs.writeFileSync(path.join(tmp, "pui-update.lock"), JSON.stringify({ id:"fixture", pid:process.pid }));
    const phase = phase => fs.writeFileSync(path.join(tmp, "pui-update-status.json"), JSON.stringify({ id:"fixture", phase }));
    phase("installing");
    const { id } = stage("Web", 1, "update", false, false, "1.5.0");
    phase("restoring");
    // Finish the real guard synchronously at a precise point in preflight.
    const result = spawnSync(process.execPath, ["-e", `
      const fs = require("node:fs"), read = fs.readFileSync;
      fs.readFileSync = (file, ...args) => {
        const bytes = read(file, ...args);
        if (typeof file === "string" && require("node:path").basename(file) === "${boundary}") {
          fs.readFileSync = read;
          require("node:child_process").execFileSync(process.execPath,
            [process.argv[1], "guard", ...process.argv.slice(3), "${id}"]);
        }
        return bytes;
      };
      require(process.argv[1]);
    `, mode, "preflight", tmp, path.join(tmp, "Programs menu"), path.join(tmp, "Startup"), path.join(tmp, "Roaming")], {
      encoding:"utf8", timeout:5000, env:{ ...process.env, TEMP:tmp, TMP:tmp, TMPDIR:tmp, USERPROFILE:tmp, HOME:tmp },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).mode, "Legacy");
    assert.ok(!fs.existsSync(manifest));
  });
}

test("1.5.0 reapply rollback releases the guard before restoring a -NoPwa installation", t => {
  const { tmp, stage, finish, command, manifest, vbs, launcher, menu } = fixture(t);
  const status = path.join(tmp, "pui-update-status.json");
  fs.writeFileSync(path.join(tmp, "pui-update.lock"), JSON.stringify({ id:"fixture", pid:process.pid }));
  const phase = phase => fs.writeFileSync(status, JSON.stringify({ id:"fixture", phase, target:"1.5.0", result:null }));
  phase("installing");
  finish(stage("auto", 1, "update", "auto", false, "1.5.0"));
  const temporaryVbs = fs.existsSync(vbs);
  phase("restoring");
  const preflight = command("preflight");
  const rollback = command("plan", "auto", 1, "update", "false", false, "1.5.0");
  assert.equal(temporaryVbs, false);
  assert.equal(preflight.mode, "Legacy");
  assert.equal(rollback.mode, "Legacy");
  assert.equal(rollback.id, undefined);
  for (const file of [manifest, vbs, launcher, menu, path.join(tmp, "PUI/app-mode.lock")]) assert.ok(!fs.existsSync(file));
});

test("mode selection, Web opt-out, Desktop revision, forced rebuild, repair and rollback", t => {
  const { stage, command, finish, vbs, launcher, bin, manifest } = fixture(t);
  const one = stage();
  assert.equal(one.mode, "Desktop");
  assert.ok(one.build && one.healthy);
  finish(one);
  assert.equal(command("verify", 1).autostart, true);
  assert.throws(() => command("verify", 2), /revision/);
  const same = stage("auto", 1, "update");
  assert.equal(same.build, false);
  assert.equal(fs.readFileSync(launcher, "utf8"), "startup-" + one.id);
  finish(same);
  const original = fs.readFileSync(manifest, "utf8");
  const next = stage("auto", 3, "update");
  assert.ok(next.build);
  command("undo", next.id);
  assert.equal(fs.readFileSync(manifest, "utf8"), original);
  assert.equal(command("verify", 1).healthy, true);
  const forced = stage("Desktop", 1, "install", "auto", true);
  assert.ok(forced.build);
  finish(forced);
  fs.unlinkSync(path.join(bin, "PUI.exe"));
  assert.equal(command("get").healthy, false);
  assert.equal(command("preflight").healthy, false);
  assert.throws(() => command("verify", 1), /integrity/);
  const repaired = stage("auto", 1, "update");
  assert.ok(repaired.build && repaired.healthy);
  finish(repaired);
  fs.writeFileSync(path.join(bin, "LICENSE.txt"), "corrupt");
  const damage = stage();
  assert.ok(damage.build && damage.healthy);
  finish(damage);
  fs.writeFileSync(path.join(bin, "keep"), "user");
  finish(stage("Web"));
  assert.equal(command("verify", 1).mode, "Web");
  assert.ok(fs.existsSync(vbs) && !fs.existsSync(launcher));
  assert.ok(!fs.existsSync(path.join(bin, "PUI.exe")));
  assert.equal(fs.readFileSync(path.join(bin, "keep"), "utf8"), "user");
  const web = stage("auto", 3, "update");
  assert.equal(web.mode, "Web");
  assert.equal(web.build, false);
  finish(web);
  finish(stage("Desktop", 3));
  assert.ok(!fs.existsSync(vbs));
  assert.equal(command("verify", 3).revision, 3);
});

test("explicit Web opt-out tolerates missing native artifacts, without deleting changed files", t => {
  const { stage, command, finish, bin, vbs } = fixture(t);
  finish(stage());
  fs.unlinkSync(path.join(bin, "PUI.exe"));
  fs.writeFileSync(path.join(bin, "LICENSE.txt"), "keep");
  finish(stage("Web", 1, "install", "auto", true));
  assert.equal(command("verify", 1).mode, "Web");
  assert.equal(fs.readFileSync(path.join(bin, "LICENSE.txt"), "utf8"), "keep");
  assert.ok(fs.existsSync(vbs));
});

test("missing license allows safe desktop close for upgrades, modified code never runs", t => {
  const { stage, command, finish, bin } = fixture(t);
  finish(stage());
  fs.unlinkSync(path.join(bin, "LICENSE.txt"));
  const plan = command("plan", "auto", 2, "update", "auto", false);
  assert.equal(plan.close, true);
  command("undo", plan.id);
  fs.writeFileSync(path.join(bin, "Microsoft.Web.WebView2.Core.dll"), "changed");
  const damaged = command("plan", "auto", 2, "update", "auto", false);
  assert.equal(damaged.close, false);
  command("undo", damaged.id);
});

test("Web and Legacy removal use checkout stop under both locks and propagate failures", t => {
  const { stage, finish, tmp, vbs, manifest } = fixture(t);
  finish(stage("Web"));
  for (const name of ["pui-app-mode.js", "pui-config.js"]) {
    fs.copyFileSync(path.join(path.dirname(mode), name), path.join(tmp, name));
  }
  fs.writeFileSync(path.join(tmp, "pui-updater.js"), [
    'const fs = require("node:fs");',
    'exports.acquireLock = () => { fs.writeFileSync("update.lock", "active"); return () => fs.unlinkSync("update.lock"); };',
    'exports.stopManagedPiWeb = () => {',
    '  if (!fs.existsSync("update.lock") || !fs.existsSync("PUI/app-mode.lock")) throw Error("missing lock");',
    '  if (fs.existsSync("PUI/app-mode.json")) throw Error("fixture stop failed");',
    '  fs.writeFileSync("stopped", "yes");',
    '};',
  ].join("\n"));
  function stop() {
    return spawnSync(process.execPath, [path.join(tmp, "pui-app-mode.js"), "remove", tmp,
      path.join(tmp, "Programs menu"), path.join(tmp, "Startup"), path.join(tmp, "Roaming"), "stop"],
      { cwd:tmp, encoding:"utf8" });
  }
  assert.match(stop().stderr, /fixture stop failed/);
  assert.ok(fs.existsSync(vbs) && fs.existsSync(manifest));
  fs.unlinkSync(manifest);
  assert.equal(stop().status, 0);
  assert.ok(!fs.existsSync(vbs) && fs.existsSync(path.join(tmp, "stopped")));
});

test("removal borrows only its caller's uninstall lock", t => {
  const { tmp, command, finish, stage, manifest } = fixture(t);
  finish(stage("Web"));
  const lock = path.join(tmp, "pui-update.lock");
  for (const [purpose, pid] of [["install", process.pid], ["uninstall", process.ppid]]) {
    fs.writeFileSync(lock, JSON.stringify({ id:"fixture", purpose, pid }));
    assert.throws(() => command("remove"), /in progress/);
    assert.ok(fs.existsSync(manifest));
  }
  const owned = JSON.stringify({ id:"fixture", purpose:"uninstall", pid:process.pid });
  fs.writeFileSync(lock, owned);
  command("remove");
  assert.equal(fs.readFileSync(lock, "utf8"), owned);
  assert.ok(!fs.existsSync(manifest));
});

test("full Windows uninstall holds its lock through bridge and package removal and releases it on failure", { skip:process.platform !== "win32" }, t => {
  const { tmp, stage, finish, vbs, manifest } = fixture(t);
  const root = path.resolve(__dirname, "..");
  const lib = path.join(tmp, "lib");
  fs.mkdirSync(lib);
  fs.mkdirSync(path.join(tmp, "@agegr/pi-web"), { recursive:true });
  for (const file of ["uninstall.ps1", "stack.json", "lib/pui-app-mode.ps1", "lib/pui-app-mode.js",
    "lib/pui-windows-runtime.ps1", "lib/pui-config.js"]) {
    fs.copyFileSync(path.join(root, file), path.join(tmp, file));
  }
  fs.appendFileSync(path.join(lib, "pui-app-mode.ps1"), '\nfunction Get-PuiAppFolders { @{Local=$env:TEMP; Programs="$env:TEMP\\Programs menu"; Startup="$env:TEMP\\Startup"} }\n');
  fs.writeFileSync(path.join(lib, "pui-updater.js"), [
    'exports.stopManagedPiWeb = () => {',
    '  const lock = JSON.parse(require("node:fs").readFileSync("pui-update.lock"));',
    '  if (lock.pid !== process.ppid || lock.purpose !== "uninstall") throw Error("wrong owner");',
    '};',
  ].join("\n"));
  for (const fail of ["", "1"]) {
    finish(stage("Web"));
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
      path.join(__dirname, "pui-app-uninstall-fixture.ps1"), tmp], {
      cwd:tmp, encoding:"utf8", timeout:20000, windowsHide:true,
      env:{ ...process.env, NODE_BINARY:process.execPath, TEMP:tmp, TMP:tmp, USERPROFILE:tmp, APPDATA:path.join(tmp,"Roaming"),
        LOCALAPPDATA:tmp, PI_CODING_AGENT_DIR:"", PUI_NONINTERACTIVE:"1", FAIL_REMOVE:fail },
    });
    assert.match(result.stdout, /LOCKED BRIDGE[\s\S]*LOCKED uninstall -g @agegr\/pi-web[\s\S]*LOCKED uninstall -g @earendil-works\/pi-coding-agent/, result.stdout + result.stderr);
    if (fail) {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Failed to remove Pi/);
    } else assert.equal(result.status, 0, result.stderr);
    for (const file of [manifest, vbs, path.join(tmp, "pui-update.lock")]) assert.ok(!fs.existsSync(file), file);
  }
});

test("refuse invalid state, links, unclaimed files, concurrent changes and incomplete build", t => {
  const { stage, command, finish, bin, manifest, menu } = fixture(t);
  fs.mkdirSync(path.dirname(manifest), { recursive:true });
  fs.writeFileSync(manifest, "{}");
  assert.throws(() => stage(), /manifest/);
  assert.equal(fs.readFileSync(manifest, "utf8"), "{}");
  fs.unlinkSync(manifest);
  fs.mkdirSync(bin, { recursive:true });
  const app = path.join(bin, "PUI.exe");
  fs.writeFileSync(app, "other");
  assert.throws(() => command("preflight"), /Unowned desktop files/);
  assert.equal(command("preflight", "Web").mode, "Legacy");
  assert.equal(fs.readFileSync(app, "utf8"), "other");
  assert.throws(() => stage(), /owned|conflict/);
  fs.unlinkSync(app);
  const plan = command("plan", "auto", 1, "install", "auto", false);
  assert.throws(() => command("apply", plan.id), /missing|ENOENT/i);
  command("undo", plan.id);
  const active = stage();
  assert.throws(() => stage(), /progress|busy/);
  finish(active);
  const link = path.join(bin, "LICENSE.txt");
  fs.linkSync(link, path.join(bin, "linked"));
  assert.throws(() => stage(), /unsafe/i);
  fs.unlinkSync(path.join(bin, "linked"));
  fs.writeFileSync(menu, "user modified");
  assert.throws(() => stage("Web"), /shortcut/);
  fs.writeFileSync(app, "user app");
  command("remove");
  assert.equal(fs.readFileSync(menu, "utf8"), "user modified");
  assert.equal(fs.readFileSync(app, "utf8"), "user app");
  assert.ok(!fs.existsSync(link));
});

test("preflight detects legacy launcher and shortcut conflicts without changing the installation", t => {
  const { command, tmp, vbs, menu, launcher } = fixture(t);
  for (const file of [vbs, menu, launcher]) {
    fs.mkdirSync(path.dirname(file), { recursive:true });
    fs.writeFileSync(file, "user");
    assert.equal(command("get").mode, "Legacy");
    assert.throws(() => command("preflight"), file === vbs ? /Modified Startup launcher/ : /unowned shortcut/);
    assert.equal(fs.readFileSync(file, "utf8"), "user");
    assert.equal(fs.existsSync(path.join(tmp, "PUI")), false);
    fs.unlinkSync(file);
  }
});

for (const prior of ["Legacy", "Desktop"]) {
  test("late rollback preserves an edited menu shortcut and restores " + prior + " independently", async t => {
    const { command, tmp, stage, finish, menu, launcher, manifest, vbs, bin } = fixture(t);
    if (prior === "Desktop") finish(stage());
    const targets = [manifest, launcher, vbs, ...files.map(name => path.join(bin, name))];
    const snapshot = () => targets.map(file => fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
    const before = snapshot();
    const lock = path.join(tmp, "PUI/app-mode.lock");
    const status = path.join(tmp, "pui-update-status.json");
    fs.writeFileSync(path.join(tmp, "pui-update.lock"), JSON.stringify({ id:"fixture", pid:process.pid }));
    fs.writeFileSync(status, JSON.stringify({ id:"fixture", phase:"installing", result:null }));
    const next = stage("auto", 3, "update");
    finish(next);
    fs.writeFileSync(menu, "edited");
    fs.writeFileSync(status, JSON.stringify({ id:"fixture", phase:"complete", result:"rolled-back" }));
    for (let i=0; i<100 && fs.existsSync(lock); i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(fs.readFileSync(menu, "utf8"), "edited");
    assert.equal(command("get").mode, prior);
    assert.deepEqual(snapshot(), before);
    assert.equal(fs.existsSync(lock), false);
    assert.ok(fs.readFileSync(path.join(tmp, "PUI", next.id, "rollback-error.txt"), "utf8").includes(menu));
    assert.throws(() => command("verify", 1), /shortcut/);
  });
}

for (const outcome of ["installed", "restored", "crashed", "dead guard installed", "dead guard failed", "dead guard replaced"]) {
  test("guard checks installed identity after outer worker exits, " + outcome, async t => {
    const { tmp, stage, finish, command, vbs, interrupt } = fixture(t);
    const extension = path.join(tmp, ".pi/agent/extensions/pui-update");
    const hash = bytes => require("node:crypto").createHash("sha256").update(bytes).digest("hex");
    fs.mkdirSync(extension, { recursive:true });
    function installIdentity(puiVersion, suffix = "") {
      const core = { owner:"PUI", schemaVersion:1, puiVersion, managed:{}, files:{} };
      for (const file of ["index.ts", "updater.js", "pui-release.js", "pui-config.js"]) {
        fs.writeFileSync(path.join(extension, file), file + suffix);
        core.files[file] = hash(file + suffix);
      }
      fs.writeFileSync(path.join(extension, "manifest.json"), JSON.stringify({ ...core, identityHash:hash(JSON.stringify(core)) }));
    }
    installIdentity("1.5.0");
    const lock = path.join(tmp, "pui-update.lock");
    const status = path.join(tmp, "pui-update-status.json");
    fs.writeFileSync(lock, JSON.stringify({ id:"fixture", pid:process.pid }));
    fs.writeFileSync(status, JSON.stringify({ id:"fixture", phase:"installing", target:"1.5.0", result:null }));
    const dead = outcome.startsWith("dead guard");
    if (dead) {
      const { id } = interrupt("plan", "Web", 1, "update", false, false, "1.4.1");
      command("apply", id);
      // Let the real guard publish its readiness, then exit before polling.
      const guard = spawnSync(process.execPath, ["-e", [
        'const fs = require("node:fs"), write = fs.writeFileSync;',
        'fs.writeFileSync = (file, ...args) => { write(file, ...args);',
        '  if (typeof file === "string" && require("node:path").basename(file) === "ready") process.exit(0); };',
        'require(process.argv[1]);',
      ].join("\n"), mode, "guard", tmp, path.join(tmp, "Programs menu"), path.join(tmp, "Startup"), path.join(tmp, "Roaming"), id], {
        encoding:"utf8", timeout:5000, env:{ ...process.env, TEMP:tmp, TMP:tmp, TMPDIR:tmp, USERPROFILE:tmp, HOME:tmp },
      });
      assert.equal(guard.status, 0, guard.stderr);
    } else finish(stage("auto", 1, "update"));
    if (outcome === "restored") installIdentity("1.4.1");
    fs.unlinkSync(lock);
    if (outcome !== "crashed") fs.writeFileSync(status, JSON.stringify({ id:"next", phase:"complete", result:"quit" }));
    if (dead) {
      const copy = path.join(tmp, ".pi/agent/state/pui-update/last-status.json");
      fs.mkdirSync(path.dirname(copy), { recursive:true });
      fs.writeFileSync(copy, outcome === "dead guard failed"
        ? JSON.stringify({ id:"fixture", result:"rolled-back" }) : fs.readFileSync(status));
      if (outcome === "dead guard replaced") installIdentity("1.5.0", "-changed");
      command("preflight");
    }
    const appLock = path.join(tmp, "PUI/app-mode.lock");
    for (let i=0; i<150 && fs.existsSync(appLock); i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(fs.existsSync(appLock), false);
    assert.equal(fs.existsSync(vbs), false);
    assert.equal(command("verify", 1).mode, outcome === "installed" ? "Desktop" : outcome === "dead guard installed" ? "Web" : "Legacy");
  });
}

for (const mode of ["Desktop", "Web"]) for (const originalStartup of ["CRLF", "LF", "BAT", false]) {
  for (const result of ["success", "rolled-back"]) {
    test("v1.4.1 outer update " + mode + " " + result + ", previous startup " + originalStartup, async t => {
      const { stage, command, finish, tmp, launcher, menu, vbs, bat, manifest } = fixture(t);
      const oldBat = originalStartup === "BAT";
      if (oldBat) {
        fs.mkdirSync(path.dirname(bat));
        fs.writeFileSync(bat, canonicalBat);
      } else if (originalStartup) {
        finish(stage("Web"));
        fs.unlinkSync(manifest);
        if (originalStartup === "LF") fs.writeFileSync(vbs, fs.readFileSync(vbs, "utf8").replace("\r\n", "\n"));
      }
      const before = originalStartup && fs.readFileSync(oldBat ? bat : vbs, "utf8");
      const lock = path.join(tmp, "pui-update.lock");
      const status = path.join(tmp, "pui-update-status.json");
      fs.writeFileSync(lock, JSON.stringify({ id:"fixture", pid:process.pid }));
      fs.writeFileSync(status, JSON.stringify({ id:"fixture", phase:"installing", target:"1.5.0", result:null }));
      const app = stage(mode === "Web" ? "Web" : "auto", 1, "update");
      assert.equal(app.autostart, Boolean(originalStartup));
      const verified = command("verify", 1);
      assert.equal(verified.mode, mode);
      assert.equal(verified.autostart, Boolean(originalStartup));
      finish(app);
      assert.ok(fs.existsSync(vbs));
      assert.ok(!fs.existsSync(bat));
      const text = fs.readFileSync(vbs, "utf8");
      assert.ok(text.includes("\r\n"));
      if (result !== "success") {
        fs.writeFileSync(status, JSON.stringify({ id:"fixture", phase:"restoring", result:null }));
        fs.writeFileSync(vbs, text.replace("\r\n", "\n"));
      }
      fs.writeFileSync(status, JSON.stringify({ id:"fixture", phase:"complete", result }));
      for (let i=0; i<100 && fs.existsSync(path.join(tmp, "PUI/app-mode.lock")); i++) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.ok(!fs.existsSync(path.join(tmp, "PUI/app-mode.lock")));
      assert.equal(fs.existsSync(vbs), Boolean(originalStartup) && (result === "success" ? mode === "Web" : !oldBat));
      assert.equal(fs.existsSync(bat), result !== "success" && oldBat);
      if (result !== "success" && originalStartup) assert.equal(fs.readFileSync(oldBat ? bat : vbs, "utf8"), before);
      assert.equal(fs.existsSync(launcher), result === "success" && mode === "Desktop" && Boolean(originalStartup));
      assert.equal(fs.existsSync(menu), result === "success" && mode === "Desktop");
      assert.equal(command("get").mode, result === "success" ? mode : "Legacy");
    });
  }
}

test("PowerShell creates and verifies native shortcuts and preserves existing integration on build failure", { skip: process.platform !== "win32" }, t => {
  const { tmp } = fixture(t);
  const result = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
    path.join(__dirname, "pui-app-mode-fixture.ps1"), tmp], { encoding: "utf8", timeout:30000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /APP-MODE-OK/);
});

test("outer worker entering recovery restores a prior desktop and permits rollback script completion", async t => {
  const { stage, command, finish, tmp, manifest } = fixture(t);
  finish(stage("Desktop", 1, "install", "false"));
  const original = fs.readFileSync(manifest, "utf8");
  const lock = path.join(tmp, "pui-update.lock");
  const status = path.join(tmp, "pui-update-status.json");
  fs.writeFileSync(lock, JSON.stringify({ id:"fixture", pid:process.pid }));
  fs.writeFileSync(status, JSON.stringify({ id:"fixture", phase:"installing", result:null }));
  finish(stage("auto", 3, "update"));
  assert.equal(command("verify", 3).autostart, false);
  fs.writeFileSync(status, JSON.stringify({ id:"fixture", phase:"restoring", result:null }));
  for (let i=0; i<100 && fs.existsSync(path.join(tmp, "PUI/app-mode.lock")); i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(fs.readFileSync(manifest, "utf8"), original);
  const rollback = command("plan", "auto", 1, "update", "auto", false);
  assert.equal(rollback.outer, null);
  command("undo", rollback.id);
});

test("running(pid) treats EPERM as a live process instead of rethrowing", t => {
  const { tmp, interrupt } = fixture(t);
  const { id } = interrupt("plan", "Web", 1, "install", true, false);
  const planFile = path.join(tmp, "PUI", id, "plan.json");
  const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
  plan.ownerPid = 424242;
  fs.writeFileSync(planFile, JSON.stringify(plan));
  const result = spawnSync(process.execPath, ["-e", `
    const orig = process.kill;
    process.kill = (pid, sig) => {
      if (pid === 424242) { const e = new Error("EPERM"); e.code = "EPERM"; throw e; }
      return orig.call(process, pid, sig);
    };
    require(process.argv[1]);
  `, mode, "preflight", tmp, path.join(tmp, "Programs menu"), path.join(tmp, "Startup"), path.join(tmp, "Roaming")], {
    encoding: "utf8", env: { ...process.env, TEMP: tmp, TMP: tmp, TMPDIR: tmp, USERPROFILE: tmp, HOME: tmp },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /App change in progress/);
  assert.doesNotMatch(result.stderr, /EPERM/);
});

test("rollback closes a running Desktop PUI.exe before restoring binary files", { skip: process.platform !== "win32" }, t => {
  const { tmp, stage, finish, bin, manifest } = fixture(t);
  finish(stage("Desktop", 1, "install", "false"));
  const originalManifest = fs.readFileSync(manifest, "utf8");
  const next = stage("auto", 3, "update");
  const logFile = path.join(tmp, "close-log.json");
  const result = spawnSync(process.execPath, ["-e", `
    const cp = require("node:child_process"), fs = require("node:fs");
    const orig = cp.spawnSync;
    const calls = [];
    cp.spawnSync = (file, args, opts) => {
      calls.push({ file, args });
      if (file === "tasklist") return { status: 0, stdout: '"PUI.exe","9999","Console","1","10,000 K"\\r\\n' };
      if (file === "powershell.exe") return { status: 0, stdout: "" };
      if (typeof file === "string" && file.endsWith("PUI.exe") && Array.isArray(args) && args[0] === "--close-window") {
        calls.push({ exeBytesAtClose: fs.readFileSync(file, "utf8") });
        return { status: 0 };
      }
      return orig.call(cp, file, args, opts);
    };
    process.on("exit", () => fs.writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(calls)));
    require(process.argv[1]);
  `, mode, "undo", tmp, path.join(tmp, "Programs menu"), path.join(tmp, "Startup"), path.join(tmp, "Roaming"), next.id], {
    encoding: "utf8", env: { ...process.env, TEMP: tmp, TMP: tmp, TMPDIR: tmp, USERPROFILE: tmp, HOME: tmp },
  });
  assert.equal(result.status, 0, result.stderr);
  const calls = JSON.parse(fs.readFileSync(logFile, "utf8"));
  const closeCall = calls.find(c => typeof c.file === "string" && c.file.endsWith("PUI.exe") && c.args?.[0] === "--close-window");
  assert.ok(closeCall, "expected --close-window call on PUI.exe: " + JSON.stringify(calls));
  const atClose = calls.find(c => "exeBytesAtClose" in c);
  assert.equal(atClose.exeBytesAtClose, "PUI.exe3", "close-window must run before PUI.exe is overwritten");
  assert.equal(fs.readFileSync(path.join(bin, "PUI.exe"), "utf8"), "PUI.exe1");
  assert.equal(fs.readFileSync(manifest, "utf8"), originalManifest);
});
