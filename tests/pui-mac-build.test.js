const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");
const { build, missingPrerequisites } = require("../lib/pui-mac-build");
const { piWeb, desktop } = require("../stack.json");

const root = path.resolve(__dirname, "..");
const options = { root, url: piWeb.url, revision: desktop.revision };

test("Mac app build rejects external URLs and never overwrites an existing destination", () => {
  assert.throws(() => build({ ...options, destination: root, url: "http://example.org" }), /loopback/);
  assert.throws(() => build({ ...options, destination: root }), /EEXIST/);
});

test("Mac prerequisites report unsupported platforms without invoking Xcode", () => {
  assert.match(missingPrerequisites("linux", "arm64").join(), /macOS/);
  assert.match(missingPrerequisites("darwin", "ia32").join(), /ia32/);
});

test("Mac app compiles, signs, and checks WebKit without installed state or a backend", (t) => {
  const missing = missingPrerequisites();
  if (missing.length) { t.skip(missing.join(", ")); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pui build "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const destination = path.join(dir, "PUI.app");
  build({ ...options, destination });
  execFileSync("/usr/bin/codesign", ["--verify", "--strict", destination]);
  const contents = path.join(destination, "Contents");
  const plist = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", path.join(contents, "Info.plist")]));
  assert.equal(plist.CFBundleVersion, String(desktop.revision));
  assert.equal(plist.CFBundleExecutable, "PUI");
  assert.equal(plist.PUIURL, piWeb.url);
  const icon = path.join(contents, "Resources", plist.CFBundleIconFile);
  const iconset = path.join(dir, "Extracted.iconset");
  execFileSync("/usr/bin/iconutil", ["-c", "iconset", icon, "-o", iconset]);
  const retina = path.join(iconset, "icon_512x512@2x.png");
  assert.ok(fs.existsSync(retina), "Missing 1024px Retina icon");
  const result = execFileSync("/usr/bin/xcrun", ["swift", "-", retina], { input: `
    import AppKit
    let icon = NSBitmapImageRep(data: try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))!
    print(icon.pixelsWide, icon.pixelsHigh)
    for (x, y) in [(99, 512), (100, 512), (100, 100), (200, 200), (512, 512), (512, 360)] {
      let color = icon.colorAt(x: x, y: y)!.usingColorSpace(.sRGB)!
      if color.alphaComponent < 0.1 { print("clear") }
      else if color.redComponent < 0.2 && color.greenComponent > 0.4 && color.blueComponent > 0.5 { print("teal") }
      else if min(color.redComponent, color.greenComponent, color.blueComponent) > 0.85 { print("white") }
      else { print("other") }
    }
  ` });
  assert.equal(result.toString().trim(), "1024 1024\nclear\nteal\nclear\nteal\nteal\nwhite");
  const exe = path.join(contents, "MacOS", plist.CFBundleExecutable);
  execFileSync(exe, ["--check-runtime"], { env: { HOME: dir }, timeout: 15000 });
  assert.throws(() => execFileSync(exe, ["--unknown"], { timeout: 5000 }), { status: 64 });
});

function windowFixture(t, url, updater) {
  const missing = missingPrerequisites();
  if (missing.length) { t.skip(missing.join(", ")); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pui window "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const destination = path.join(dir, "PUI.app");
  build({ ...options, destination, url });
  const env = { HOME: dir, CFFIXED_USER_HOME: dir, PATH: "/usr/bin:/bin" };
  const support = path.join(dir, "Library/Application Support/PUI");
  const ext = path.join(dir, ".pi/agent/extensions/pui-update");
  fs.mkdirSync(support, { recursive: true });
  fs.mkdirSync(ext, { recursive: true });
  fs.writeFileSync(path.join(support, "app-mode.json"), JSON.stringify({
    mode: "Desktop", node: process.execPath, piweb: "/usr/bin/pi-web", url,
  }));
  fs.writeFileSync(path.join(ext, "updater.js"), `
    require("node:fs").appendFileSync(process.env.HOME + "/calls", process.argv[2] + "\\n");
    ${updater}
  `);
  const launch = (...args) => spawn(path.join(destination, "Contents/MacOS/PUI"), args, { env, timeout: 8000 });
  const delay = require("node:timers/promises").setTimeout;
  const wait = async (condition) => {
    for (let i = 0; i < 100; i++) {
      if (condition()) return;
      await delay(50);
    }
    assert.fail("Timed out waiting for " + condition);
  };
  const calls = path.join(dir, "calls");
  return { launch, wait, delay, calls };
}

test("Mac close waits for a starting app to exit before an immediate reopen", async (t) => {
  const fixture = windowFixture(t, "http://127.0.0.1:1", `
    const parent = process.ppid;
    setInterval(() => { if (parent !== process.ppid) process.exit(0); }, 100);
    setTimeout(() => process.exit(1), 8000);
  `);
  if (!fixture) return;
  const { launch, wait, delay, calls } = fixture;
  for (let i = 1; i <= 2; i++) {
    const app = launch();
    await wait(() => fs.existsSync(calls) && fs.readFileSync(calls, "utf8") === "ensure-mac\n".repeat(i));
    // Simulate a busy startup run loop that cannot process close immediately.
    app.kill("SIGSTOP");
    const close = launch("--close-window");
    try {
      await delay(350);
      assert.equal(close.exitCode, null);
    } finally {
      app.kill("SIGCONT");
    }
    await wait(() => close.exitCode === 0);
    await wait(() => app.exitCode === 0);
  }
});

test("Mac reopen rechecks Pi Web without replacing healthy pages or allowing automatic popups", async (t) => {
  if (process.platform !== "darwin") return t.skip("requires macOS");
  const requests = [];
  const server = require("node:http").createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    res.end(req.url === "/" ? '<script>window.open("/popup");fetch("/ready")</script>' : "");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const fixture = windowFixture(t, `http://127.0.0.1:${server.address().port}`, `
    if (require("node:fs").existsSync(process.env.HOME + "/recover")) console.log("started");
  `);
  if (!fixture) return;
  const { launch, wait, delay, calls } = fixture;
  const app = launch();
  try {
    await wait(() => requests.includes("/ready"));
    const duplicate = launch();
    await wait(() => duplicate.exitCode === 0);
    await wait(() => fs.readFileSync(calls, "utf8") === "ensure-mac\nensure-mac\n");
    await delay(300);
    assert.equal(requests.filter(url => url === "/").length, 1);
    assert.equal(requests.includes("/popup"), false);
    fs.writeFileSync(path.join(path.dirname(calls), "recover"), "");
    launch();
    await wait(() => requests.filter(url => url === "/ready").length === 2);
  } finally {
    const close = launch("--close-window");
    await wait(() => close.exitCode === 0 && app.exitCode === 0);
  }
});
