const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  macBundleFiles, macBundleMatches, macLaunchAgentText, macLaunchAgentMatches, macControl, validateMacState,
} = require("../lib/pui-updater.js");

const macTest = process.platform === "win32" ? test.skip : test;

function fixture(t, { registered = true, desktop = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "PUI Mac & "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bundle = path.join(home, "Applications/PUI.app");
  const executable = path.join(bundle, "Contents/MacOS/PUI");
  const config = path.join(home, "Library/Application Support/PUI/app-mode.json");
  const plist = path.join(home, "Library/LaunchAgents/com.pui.piweb.plist");
  const piweb = path.join(home, "bin/pi-web");
  const root = path.join(home, "lib/node_modules/@agegr/pi-web");
  for (const file of [executable, config, plist, piweb, path.join(root, "bin/pi-web.js")]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  fs.writeFileSync(path.join(root, "bin/pi-web.js"), "");
  fs.symlinkSync(path.join(root, "bin/pi-web.js"), piweb);
  for (const name of ["Contents/MacOS/PUI", "Contents/Info.plist", "Contents/Resources/PUI.icns", "Contents/_CodeSignature/CodeResources"]) {
    fs.mkdirSync(path.dirname(path.join(bundle, name)), { recursive: true });
    fs.writeFileSync(path.join(bundle, name), "fixture", { mode: 0o755 });
  }
  const files = macBundleFiles(bundle);
  const state = { mode: desktop ? "Desktop" : "Web", revision: desktop ? 1 : 0, files: desktop ? files : {},
    piweb, node: process.execPath, url: "http://127.0.0.1:30141" };
  if (registered) fs.writeFileSync(plist, macLaunchAgentText(piweb, path.dirname(piweb) + ":/usr/bin"));
  state.agent = registered ? require("node:crypto").createHash("sha256").update(fs.readFileSync(plist)).digest("hex") : null;
  fs.writeFileSync(config, JSON.stringify(state));
  const events = [];
  const runtime = { running: true, loaded: registered, launcher: "node " + piweb + " --no-open" };
  const options = {
    home, uid: 501, envPath: path.dirname(piweb) + ":/usr/bin", version: "1.5.0", healthAttempts: 1, healthDelayMs: 0,
    run(file, args) {
      const ok = (stdout = "") => ({ stdout, status: 0 });
      if (file.endsWith("launchctl")) {
        if (args[0] === "print-disabled") return ok('"com.pui.piweb" => ' + (runtime.disabled ? "disabled" : "enabled"));
        if (args[0] === "print") return runtime.loaded
          ? ok("  path = " + plist + "\n  program = " + piweb + "\n  arguments = {\n    " + piweb + "\n    --no-open\n  }\n"
            + (runtime.jobStatus ?? "  pid = 22\n"))
          : { status: 113 };
        if (args[0] === "unload" && args[1] === plist) {
          events.push("unload"); runtime.loaded = runtime.running = false; return ok();
        }
      }
      if (file.endsWith("lsof")) {
        if (args.includes("cwd")) return ok("p33\nfcwd\nn" + fs.realpathSync(root) + "\n");
        return runtime.running ? ok("p33\nf10\n") : { status: 1, stdout: "", stderr: "" };
      }
      if (file.endsWith("ps")) {
        return ok("  22 501 1 " + runtime.launcher + "\n  33 501 22 next-server (v16.3.1)\n  44 501 33 node /tmp/updater.js quit\n");
      }
      throw new Error("Unexpected command " + file);
    },
    kill(pid, signal) { events.push([pid, signal]); runtime.running = false; },
    async relaunchPiWeb(spec) {
      events.push([path.basename(spec.file), ...spec.args]);
      runtime.running = true;
      if (!spec.detached) runtime.loaded = true;
      return { ok: true };
    },
    async runLauncher(spec) {
      assert.equal(spec.file, executable); events.push(...spec.args);
      return { code: 0 };
    },
    async fetch(url) {
      assert.ok(runtime.running);
      return { ok: true, status: 200, json: async () => url.endsWith("?identity=1")
        ? { currentVersion: "1.5.0" }
        : { runningSessionIds: [], subagentsActiveSessionIds: runtime.busy ? ["child"] : [] } };
    },
  };
  return { options, runtime, events, piweb, plist, files, bundle, executable };
}

macTest("Mac inventory and canonical LaunchAgent reject drift and links", t => {
  const { piweb, plist, bundle, files, executable } = fixture(t);
  assert.equal(Object.keys(files).length, 4);
  assert.match(files["Contents/MacOS/PUI"], /^[a-f0-9]{64}$/);
  assert.equal(macBundleMatches(bundle, files), true);
  assert.equal(macLaunchAgentMatches(plist, piweb), true);
  assert.match(fs.readFileSync(plist, "utf8"), /&amp;/);
  fs.appendFileSync(plist, "extra");
  assert.equal(macLaunchAgentMatches(plist), false);
  fs.appendFileSync(executable, "changed");
  assert.equal(macBundleMatches(bundle, files), false);
  fs.symlinkSync(executable, path.join(bundle, "other"));
  assert.throws(() => macBundleFiles(bundle));
});

macTest("Mac manifest requires exactly the catalog files for its desktop revision", t => {
  const { files, piweb } = fixture(t);
  const state = { mode: "Desktop", agent: null, piweb, node: process.execPath, url: "http://127.0.0.1:30141" };
  const catalog = { ...files, "Contents/Resources/Assets.car": "a".repeat(64) };
  const parse = (revision, files) => validateMacState(JSON.stringify({ ...state, revision, files }), "fixture");
  assert.deepEqual(parse(8, files).files, files);
  assert.throws(() => parse(8, catalog), /Invalid PUI app manifest/);
  assert.throws(() => parse(9, files), /Invalid PUI app manifest/);
  assert.deepEqual(parse(9, catalog).files, catalog);
  assert.deepEqual(parse(12, files).files, files);
  assert.throws(() => parse(12, catalog), /Invalid PUI app manifest/);
  assert.throws(() => parse(13, files), /Invalid PUI app manifest/);
  assert.throws(() => parse(9, { ...catalog, "Contents/Resources/Assets.car": "invalid" }), /Invalid PUI app manifest/);
  assert.throws(() => parse(9, { ...catalog, extra: "a".repeat(64) }), /Invalid PUI app manifest/);
});

macTest("Mac ownership rejects extra empty directories", t => {
  const { bundle, files } = fixture(t);
  fs.mkdirSync(path.join(bundle, "Contents/Resources/Custom"));
  assert.equal(macBundleMatches(bundle, files), false);
  assert.throws(() => macBundleFiles(bundle), /directory/);
});

macTest("Mac ownership rejects a non-executable app", t => {
  const { bundle, files, executable } = fixture(t);
  for (const mode of [0o644, 0o655]) {
    fs.chmodSync(executable, mode);
    assert.equal(macBundleMatches(bundle, files), false, mode.toString(8));
  }
});

macTest("Mac Desktop reuses a healthy server, restarts through launchd and closes only after verified quit", async t => {
  const { options, events, plist, runtime } = fixture(t);
  assert.equal(await macControl("ensure", options), false);
  assert.deepEqual(events, []);
  await macControl("restart", options);
  assert.deepEqual(events, ["unload", ["launchctl", "load", plist], "--reload"]);
  runtime.busy = true;
  await assert.rejects(macControl("quit", options), /active work/);
  assert.equal(runtime.running, true);
  await macControl("quit", { ...options, confirmed: true });
  assert.deepEqual(events.slice(3), ["unload", "--close-window"]);
  assert.equal(runtime.running, false);
  assert.equal(await macControl("ensure", options), true);
  assert.deepEqual(events.at(-1), ["launchctl", "load", plist]);
});

macTest("Mac Web with disabled login stops only an owned launcher and can start after Quit", async t => {
  const { options, events, runtime, piweb } = fixture(t, { registered: false, desktop: false });
  const launcher = runtime.launcher;
  runtime.launcher = "node /other/bin/pi-web --no-open";
  await assert.rejects(macControl("quit", { ...options, confirmed: true }), /unverified/);
  assert.deepEqual(events, []);
  runtime.launcher = launcher;
  await macControl("quit", options);
  await macControl("restart", options);
  assert.deepEqual(events, [[22, "SIGTERM"], [path.basename(piweb), "--no-open"]]);
});

macTest("Mac refuses conflicting registrations, modified bundles and unhealthy bridge identity", async t => {
  const { options, events, executable, plist } = fixture(t);
  await assert.rejects(macControl("ensure", { ...options, version: "0.0.0" }), /health|identity/);
  fs.appendFileSync(executable, "drift");
  await assert.rejects(macControl("restart", options), /bundle/);
  fs.appendFileSync(plist, "drift");
  await assert.rejects(macControl("stop", options), /LaunchAgent/);
  assert.deepEqual(events, []);
});

macTest("Mac rejects a substituted pi-web executable before trying to launch it", async t => {
  const { options, runtime, piweb, events } = fixture(t, { registered: false });
  runtime.running = false;
  fs.unlinkSync(piweb);
  fs.writeFileSync(piweb, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await assert.rejects(macControl("ensure", options), /unverified/);
  assert.deepEqual(events, []);
});

macTest("Mac disabled-login Quit verifies the actual launcher, child cwd and ephemeral listener", {
  skip: process.platform !== "darwin", timeout: 20000,
}, async t => {
  const { spawn, spawnSync } = require("node:child_process");
  const { once } = require("node:events");
  const { options, piweb } = fixture(t, { registered: false, desktop: false });
  const root = path.dirname(path.dirname(fs.realpathSync(piweb)));
  fs.writeFileSync(piweb, `
    const child = require("node:child_process").spawn(process.execPath, ["server.js"], {
      cwd: require("node:path").dirname(__dirname), stdio: ["ignore", "inherit", "inherit"]
    });
    process.on("SIGTERM", () => child.kill("SIGTERM"));
    child.on("exit", () => process.exit(0));
  `);
  fs.writeFileSync(path.join(root, "server.js"), `
    process.title = "next-server (v16.3.1)";
    const service = require("node:net").createServer();
    service.listen(0, "127.0.0.1", () => console.log(service.address().port));
  `);
  const child = spawn(process.execPath, [piweb, "--no-open"]);
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const [chunk] = await once(child.stdout, "data");
  const port = Number(chunk.toString().trim());
  assert.ok(port > 0 && port !== 30141);
  const exit = once(child, "exit");
  await macControl("quit", {
    ...options, uid: process.getuid(), confirmed: true,
    run(file, args) {
      if (file === "/bin/launchctl") {
        assert.equal(args[0], "print");
        return { status: 113 };
      }
      return spawnSync(file, args.map(arg => arg === "-iTCP:30141" ? "-iTCP:" + port : arg), { encoding: "utf8" });
    },
    kill(pid, signal) {
      assert.equal(pid, child.pid);
      child.kill(signal);
    },
  });
  assert.deepEqual(await exit, [0, null]);
});

macTest("Darwin commands propagate startup failure and unconfirmed activity without closing the window", async t => {
  const previousExitCode = process.exitCode;
  t.after(() => { process.exitCode = previousExitCode; });
  const { restartPiWebCommand, quitPiWebCommand } = require("../lib/pui-updater.js");
  const { options, runtime, events } = fixture(t);
  const statuses = [];
  Object.assign(options, {
    platform: "darwin", sleepMs() {}, writeStatus(value) { statuses.push(value); },
    async relaunchPiWeb() { return { ok: false, attempts: [{ command: "launchctl", code: 113 }] }; },
  });
  runtime.busy = true;
  await quitPiWebCommand(options);
  assert.equal(statuses.at(-1).phase, "failed");
  assert.match(statuses.at(-1).error, /active work/);
  assert.deepEqual(events, []);
  await restartPiWebCommand(options);
  assert.equal(statuses.at(-1).phase, "failed");
  assert.match(statuses.at(-1).error, /launchctl exited 113/);
  assert.deepEqual(events, ["unload"]);
});

macTest("Mac refuses an incomplete desktop record and a missing executable bit before shutdown", async t => {
  const { options, executable, events } = fixture(t);
  fs.chmodSync(executable, 0o644);
  await assert.rejects(macControl("restart", options), /bundle/);
  const marker = path.join(options.home, "Library/Application Support/PUI/app-mode.json");
  const state = JSON.parse(fs.readFileSync(marker));
  delete state.files["Contents/Info.plist"];
  fs.writeFileSync(marker, JSON.stringify(state));
  await assert.rejects(macControl("restart", options), /manifest/);
  assert.deepEqual(events, []);
});


macTest("Mac recognizes a changed login PATH while permitting disabled autostart", async t => {
  const { options, runtime, events, plist, piweb } = fixture(t);
  fs.writeFileSync(plist, macLaunchAgentText(piweb, path.dirname(piweb) + ":/other/bin"));
  await assert.rejects(macControl("ensure", options), /LaunchAgent/);
  fs.unlinkSync(plist);
  runtime.loaded = false;
  assert.equal(await macControl("ensure", options), false);
  assert.deepEqual(events, []);
});

macTest("Darwin updater recovery verifies registration and listener before reusing or loading a legacy agent", async t => {
  const { ensurePiWebRunning } = require("../lib/pui-updater.js");
  const { options, runtime, events, plist } = fixture(t);
  const original = options.run;
  Object.assign(options, {
    platform: "darwin", piWebHealthy: async () => false,
    run(file, args) {
      const result = original(file, args);
      if (args[0] === "print" && runtime.conflict) result.stdout = result.stdout.replace(plist, "/another/job.plist");
      return result;
    },
  });
  runtime.conflict = true;
  await assert.rejects(ensurePiWebRunning(options), /Unverified loaded/);
  runtime.conflict = false;
  await ensurePiWebRunning(options);
  assert.deepEqual(events, []);
  fs.unlinkSync(path.join(options.home, "Library/Application Support/PUI/app-mode.json"));
  runtime.running = runtime.loaded = false;
  const probes = [];
  options.fetch = async url => {
    probes.push(url);
    return { ok: true, status: 200, json: async () => ({ currentVersion: options.version }) };
  };
  await ensurePiWebRunning(options);
  assert.deepEqual(events, [["launchctl", "load", plist]]);
  assert.ok(probes.some(url => url.endsWith("/api/app-update")));
  fs.appendFileSync(plist, "changed");
  await assert.rejects(ensurePiWebRunning(options), /LaunchAgent/);
  assert.equal(events.length, 1);
});

macTest("Darwin recovery never force-kicks an owned job or adds disabled startup", async t => {
  const { ensurePiWebRunning } = require("../lib/pui-updater.js");
  for (const [registered, disabled] of [[true, false], [false, false], [true, true]]) {
    const { options, runtime, events } = fixture(t, { registered });
    runtime.running = false;
    runtime.disabled = disabled;
    if (disabled) runtime.loaded = false;
    await ensurePiWebRunning({ ...options, platform: "darwin" });
    assert.deepEqual(events, [registered && !disabled ? ["launchctl", "kickstart", "gui/501/com.pui.piweb"] : ["pi-web", "--no-open"]]);
  }
});

macTest("Mac unloads a disabled idle agent before detached startup and keeps lifecycle control", async t => {
  for (const action of ["ensure", "recover", "start"]) {
    const { options, events, runtime } = fixture(t);
    Object.assign(runtime, { disabled: true, running: false, jobStatus: "  state = not running\n" });
    await macControl(action, options);
    assert.equal(await macControl("inspect", options), "detached");
    assert.deepEqual(events, ["unload", ["pi-web", "--no-open"]]);
    await macControl("restart", options);
    await macControl("quit", options);
    await macControl("start", options);
    await macControl("stop", options);
    assert.equal(await macControl("inspect", options), "stopped");
    assert.equal(runtime.disabled, true);
  }
});

macTest("Mac idle shutdown requires a verified stopped job when the listener is absent", async t => {
  for (const disabled of [false, true]) {
    const { options, events, runtime } = fixture(t);
    Object.assign(runtime, { disabled, running: false });
    for (const jobStatus of ["  pid = 22\n", "  state = running\n", "", "  state = not running\n  pid = 22\n"]) {
      runtime.jobStatus = jobStatus;
      const message = jobStatus.trim() || "missing state and PID";
      await assert.rejects(macControl("stop", { ...options, requireIdle: true }), /idle/, message);
      await assert.rejects(macControl("quit", options), /idle/, message);
      assert.deepEqual(events, [], message);
    }
    runtime.jobStatus = "  state = not running\n";
    await macControl("stop", { ...options, requireIdle: true });
    assert.deepEqual(events, ["unload"]);
  }
});

macTest("Mac refuses detached startup over a disabled job with a PID or failed unload", async t => {
  const { options, events, runtime } = fixture(t);
  Object.assign(runtime, { disabled: true, running: false });
  await assert.rejects(macControl("ensure", options), /idle/);
  runtime.jobStatus = "  state = not running\n";
  const run = (file, args) => args[0] === "unload" ? { status: 1 } : options.run(file, args);
  await assert.rejects(macControl("start", { ...options, run }), /Failed to unload/);
  const stillLoaded = (file, args) => args[0] === "unload" ? { status: 0 } : options.run(file, args);
  await assert.rejects(macControl("recover", { ...options, run: stillLoaded }), /Failed to unload/);
  assert.deepEqual(events, []);
});

macTest("Mac legacy ownership rejects changed PATH even with the same executable", async t => {
  const { options, events, plist, piweb } = fixture(t);
  fs.unlinkSync(path.join(options.home, "Library/Application Support/PUI/app-mode.json"));
  fs.writeFileSync(plist, macLaunchAgentText(piweb, path.dirname(piweb) + ":/another/path"));
  await assert.rejects(macControl("start", options), /LaunchAgent/);
  assert.deepEqual(events, []);
});

macTest("Mac uninstall preservation marker keeps an unowned registration out of recovery", t => {
  const { macLegacyAgentMatches } = require("../lib/pui-updater.js");
  const { options, plist } = fixture(t);
  assert.equal(macLegacyAgentMatches(plist, options.envPath), true);
  fs.writeFileSync(path.join(options.home, "Library/Application Support/PUI/unowned-launch-agent"), "");
  assert.equal(macLegacyAgentMatches(plist, options.envPath), false);
});

macTest("Mac doctor verifies loaded identity, listener and bridge without starting or stopping Pi Web", async t => {
  const { options, events, runtime, plist } = fixture(t);
  assert.equal(await macControl("inspect", options), "loaded");
  await assert.rejects(macControl("inspect", { ...options, version: "0.0.0" }), /healthy/);
  const other = { ...options, run(file, args) {
    const result = options.run(file, args);
    if (args[0] === "print") result.stdout = result.stdout.replace("pid = 22", "pid = 88");
    return result;
  } };
  await assert.rejects(macControl("inspect", other), /does not belong/);
  runtime.running = false;
  await assert.rejects(macControl("inspect", options), /listener/);
  fs.unlinkSync(plist);
  await assert.rejects(macControl("inspect", options), /Unverified loaded/);
  runtime.loaded = false;
  assert.equal(await macControl("inspect", options), "stopped");
  runtime.running = true;
  assert.equal(await macControl("inspect", options), "detached");
  runtime.launcher = "node /tmp/unrelated.js";
  await assert.rejects(macControl("inspect", options), /unverified/);
  assert.deepEqual(events, []);
});

macTest("Mac doctor never treats a successful curl as proof of Pi Web ownership", () => {
  const doctor = fs.readFileSync(path.join(__dirname, "../doctor.sh"), "utf8");
  const { spawnSync } = require("node:child_process");
  const script = doctor.slice(doctor.indexOf("APP_MODE=Web"));
  const check = (result, loaded) => spawnSync("bash", ["-c", `
    OS_NAME=macOS
    FAILS=0
    status_line() { echo "$1 $2"; if [ "$2" = FAIL ]; then FAILS=$((FAILS+1)); fi; }
    node() {
      case "$2" in
        verify) echo Web ;;
        inspect-mac) [ "$RESULT" != failed ] && echo "$RESULT" ;;
        *) return 1 ;;
      esac
    }
    launchctl() { [ "$LOADED" = yes ] && echo "state = running"; }
    curl() { return 0; }
    ${script}
  `], { encoding: "utf8", env: { ...process.env, RESULT: result, LOADED: loaded } });
  for (const loaded of ["yes", "no"]) {
    const broken = check("failed", loaded);
    assert.equal(broken.status, 1);
    assert.match(broken.stdout, /Pi Web health FAIL/);
    assert.doesNotMatch(broken.stdout, /autostart runtime PASS/);
  }
  const stopped = check("stopped", "no");
  assert.equal(stopped.status, 0);
  assert.match(stopped.stdout, /Pi Web health WARN/);
  const active = check("loaded", "yes");
  assert.equal(active.status, 0);
  assert.match(active.stdout, /Pi Web health PASS/);
});
