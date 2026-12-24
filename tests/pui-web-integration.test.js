const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const repoRoot = path.resolve(__dirname, "..");
const {
  applyIntegration,
  finalizeIntegration,
  removeIntegration,
  verifyIntegration,
  patchIndex,
  patchRoute,
} = require(path.join(repoRoot, "lib", "pui-web-integration.js"));

function piWebFixture(root) {
  fs.mkdirSync(path.join(root, ".next", "server", "app", "api", "app-update"), { recursive: true });
  fs.mkdirSync(path.join(root, ".next", "server", "app"), { recursive: true });
  fs.mkdirSync(path.join(root, "public"), { recursive: true });
  fs.mkdirSync(path.join(root, "bin"), { recursive: true });
  fs.writeFileSync(path.join(root, "bin", "pi-web.js"), `"use strict";
if (process.argv.includes("--help")) process.exit(0);
const nextArgs = ["start", "-p", port];
nextArgs.push("-H", hostname);
startServer();
`);
  fs.mkdirSync(path.join(root, ".next", "static", "chunks", "app"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@agegr/pi-web", version: "0.22.2" }));
  fs.writeFileSync(path.join(root, ".next", "server", "app", "api", "app-update", "route.js"), 'x={62445:(a,b,c)=>{"use strict";c.r(b),c.d(b,{GET:()=>l,dynamic:()=>g});let g="force-dynamic",k="0.22.2";let u="registry.npmjs.org/@agegr%2Fpi-web/latest"},63033:a=>{}}');
  fs.writeFileSync(path.join(root, ".next", "server", "app", "index.html"), '<html><body><script src="/_next/static/chunks/app/page-build.js?pui=a1b2c3d4e5f6"></script>PUI</body></html>');
  fs.writeFileSync(path.join(root, ".next", "static", "chunks", "app", "page-build.js"), "branding bytes");
}

test("apply restores every pre-operation byte when a later integration write fails", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-web-transaction-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  piWebFixture(root);
  const before = new Map();
  for (const file of [".next/server/app/api/app-update/route.js", ".next/server/app/index.html", ".next/server/app/api/app-update/route.js.pui-update-original", ".next/server/app/index.html.pui-update-original", "pui-update-bridge.cjs", "public/pui-update.js", ".pui-update-integration.json", "bin/pi-web.js", "bin/pi-web.js.pui-update-original", "pui-model-refresh.cjs"]) {
    const target = path.join(root, file);
    before.set(file, fs.existsSync(target) ? fs.readFileSync(target) : null);
  }
  const previous = process.env.PUI_FAIL_INTEGRATION_AT;
  process.env.PUI_FAIL_INTEGRATION_AT = "client";
  try { assert.throws(() => applyIntegration({ repoRoot, piWebRoot: root }), /injected/i); }
  finally { if (previous === undefined) delete process.env.PUI_FAIL_INTEGRATION_AT; else process.env.PUI_FAIL_INTEGRATION_AT = previous; }
  for (const [file, bytes] of before) assert.equal(fs.existsSync(path.join(root, file)), bytes !== null, file);
  for (const [file, bytes] of before) if (bytes !== null) assert.deepEqual(fs.readFileSync(path.join(root, file)), bytes, file);
});

test("remove restores every pre-operation byte when a later removal fails", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-web-remove-transaction-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  piWebFixture(root);
  applyIntegration({ repoRoot, piWebRoot: root });
  const files = [".next/server/app/api/app-update/route.js", ".next/server/app/index.html", ".next/server/app/api/app-update/route.js.pui-update-original", ".next/server/app/index.html.pui-update-original", "pui-update-bridge.cjs", "public/pui-update.js", ".pui-update-integration.json", "bin/pi-web.js", "bin/pi-web.js.pui-update-original", "pui-model-refresh.cjs"];
  const before = new Map(files.map((file) => { const target = path.join(root, file); return [file, fs.existsSync(target) ? fs.readFileSync(target) : null]; }));
  const previous = process.env.PUI_FAIL_INTEGRATION_AT;
  process.env.PUI_FAIL_INTEGRATION_AT = "remove-client";
  try { assert.throws(() => removeIntegration(root), /injected/i); }
  finally { if (previous === undefined) delete process.env.PUI_FAIL_INTEGRATION_AT; else process.env.PUI_FAIL_INTEGRATION_AT = previous; }
  for (const [file, bytes] of before) assert.equal(fs.existsSync(path.join(root, file)), bytes !== null, file);
  for (const [file, bytes] of before) if (bytes !== null) assert.deepEqual(fs.readFileSync(path.join(root, file)), bytes, file);
});

test("Pi Web integration fails closed on an unexpected package layout", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-web-invalid-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@agegr/pi-web", version: "0.22.2" }));
  assert.throws(() => applyIntegration({ repoRoot, piWebRoot: root }), /expected.*app-update/i);
});

test("integration finalization versions its owned index from the final client bundle", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-web-finalize-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  piWebFixture(root);
  const index = path.join(root, ".next", "server", "app", "index.html");
  const originalIndex = fs.readFileSync(index, "utf8");
  applyIntegration({ repoRoot, piWebRoot: root });
  const client = path.join(root, ".next", "static", "chunks", "app", "page-build.js");
  fs.writeFileSync(client, "final reasoning-patched bytes");
  const version = crypto.createHash("sha256").update(fs.readFileSync(client)).digest("hex").slice(0, 12);
  assert.equal(finalizeIntegration({ repoRoot, piWebRoot: root }).ok, true);
  assert.match(fs.readFileSync(index, "utf8"), new RegExp(`page-build\\.js\\?pui=${version}`));
  assert.equal(verifyIntegration({ repoRoot, piWebRoot: root }).ok, true);
  assert.equal(removeIntegration(root).action, "removed");
  assert.equal(fs.readFileSync(index, "utf8"), originalIndex);
});

test("client update UI encodes modal confirm, exact skip, progress, cancel, rollback, and reload semantics", () => {
  const client = fs.readFileSync(path.join(repoRoot, "assets", "pui-update-client.js"), "utf8");
  assert.match(client, /localStorage/);
  assert.match(client, /Skip v\$\{info\.latestVersion\}/);
  assert.match(client, /Update now/);
  assert.match(client, /Reload PUI/);
  assert.match(client, /location\.reload/);
  assert.match(client, /\.pui-modal-backdrop\s*\{[^}]*position:\s*fixed[^}]*inset:\s*0[^}]*z-index:\s*2147483647/s);
  assert.match(client, /action:\s*"cancel"/);
  assert.match(client, /Restoring previous version/);
  assert.match(client, /aborted/);
  assert.match(client, /method:\s*"DELETE"/);
});

test("client update modal follows Pi Web theme CSS variables and spacing system", () => {
  const client = fs.readFileSync(path.join(repoRoot, "assets", "pui-update-client.js"), "utf8");
  for (const token of ["--bg-panel", "--bg", "--text", "--text-muted", "--border", "--accent", "--accent-hover", "--bg-hover", "--font-sans"]) {
    assert.match(client, new RegExp(`var\\(${token.replace("-", "\\-")}`), token);
  }
  assert.match(client, /\.pui-modal\s*\{[^}]*padding:\s*24px[^}]*gap:\s*16px/s);
  assert.match(client, /\.pui-modal-btn\s*\{[^}]*height:\s*36px/s);
  assert.match(client, /\.pui-modal-stages\s*\{[^}]*gap:\s*10px/s);
  assert.match(client, /\.pui-modal-footer\s*\{[^}]*padding-top:\s*16px/s);
});

test("client update progress uses PUI-only branding and matched 16x16 corner icons", () => {
  const client = fs.readFileSync(path.join(repoRoot, "assets", "pui-update-client.js"), "utf8");
  assert.match(client, /Installing update\. PUI is restarting…/);
  assert.match(client, /waiting:\s*"Waiting for active sessions…"/);
  assert.match(client, /M8 2\.5v7\.75/, "16x16 download glyph");
  assert.match(client, /M2\.5 8a5\.5 5\.5 0 1 0 5\.5-5\.5 5\.9 5\.9 0 0 0-4\.1 1\.7L2\.5 5\.6/, "16x16 restart glyph");
  assert.match(client, /M3\.25 3\.25l9\.5 9\.5M12\.75 3\.25l-9\.5 9\.5/, "16x16 quit glyph");
  assert.match(client, /viewBox="0 0 16 16"[^>]*stroke-width="1\.5"/);
});

test("bottom-right 3-button cluster shares 28x28 footprint, positioning, and theming", () => {
  const client = fs.readFileSync(path.join(repoRoot, "assets", "pui-update-client.js"), "utf8");
  assert.match(client, /\.pui-corner-slot\s*\{[^}]*right:\s*4px[^}]*bottom:\s*4px[^}]*z-index:\s*2147483646/s);
  assert.match(client, /\.pui-corner-slot--mid\s*\{\s*right:\s*36px;\s*\}/);
  assert.match(client, /\.pui-corner-slot--left\s*\{\s*right:\s*68px;\s*\}/);
  const block = client.match(/\.pui-download-button,\s*\.pui-quit-button,\s*\.pui-restart-button\s*\{([^}]*)\}/s);
  assert.ok(block, "corner button shared style block exists");
  assert.match(block[1], /width:\s*28px/, "compact 28px width");
  assert.match(block[1], /height:\s*28px/, "compact 28px height");
  assert.match(block[1], /border-radius:\s*7px/);
  assert.match(block[1], /z-index:\s*2147483646/);
  assert.match(block[1], /background:\s*transparent/, "glyph-only resting state");
  assert.match(block[1], /border:\s*(?:none|0)/, "no resting border");
  assert.doesNotMatch(block[1], /box-shadow/, "no shadow");
  assert.match(block[1], /color:\s*rgb\(128,\s*136,\s*150\)/, "resting glyph uses muted RGB color");
  assert.doesNotMatch(block[1], /filter/, "glyph brightness uses color rather than a filter");
  assert.match(client, /\.pui-restart-button:hover:not\(:disabled\)\s*\{[^}]*color:\s*rgb\(96,\s*106,\s*122\)/s, "hover glyph uses a slightly darker muted RGB color");
  assert.match(client, /\.pui-restart-button:hover:not\(:disabled\)\s*\{[^}]*var\(--bg-hover/s, "light-grey hover background");
});

test("bridge integration verification checks the exact pinned Pi Web version", () => {
  const stack = require(path.join(repoRoot, "stack.json"));
  assert.equal(stack.upstream.gui.version, "0.22.2");
  assert.equal(typeof verifyIntegration, "function");
});

function bridgeStatusFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-update-stale-"));
  const extensionRoot = path.join(root, "pui-update");
  const statusFile = path.join(root, "status.json");
  const lockFile = path.join(root, "lock.json");
  fs.mkdirSync(extensionRoot);
  const core = { owner: "PUI", schemaVersion: 1, puiVersion: "1.0.4", managed: {}, files: {} };
  const manifest = {
    ...core,
    identityHash: crypto.createHash("sha256").update(JSON.stringify(core)).digest("hex"),
  };
  fs.writeFileSync(path.join(extensionRoot, "updater.js"), [
    `module.exports = { STATUS_FILE: ${JSON.stringify(statusFile)}, LOCK_FILE: ${JSON.stringify(lockFile)}, chooseStableUpdate: () => null, restartPiWeb: () => ({ accepted: true, pid: 123 }),`,
    `writeStatus: (status) => { require("node:fs").writeFileSync(${JSON.stringify(statusFile)}, JSON.stringify({ id: "fixture", ...status })); } };`,
  ].join("\n"));
  for (const name of ["index.ts", "pui-release.js", "pui-config.js"]) fs.writeFileSync(path.join(extensionRoot, name), `// ${name}`);
  manifest.files = Object.fromEntries(["index.ts", "updater.js", "pui-release.js", "pui-config.js"].map((name) => [
    name,
    crypto.createHash("sha256").update(fs.readFileSync(path.join(extensionRoot, name))).digest("hex"),
  ]));
  const updatedCore = { owner: manifest.owner, schemaVersion: manifest.schemaVersion, puiVersion: manifest.puiVersion, managed: manifest.managed, files: manifest.files };
  manifest.identityHash = crypto.createHash("sha256").update(JSON.stringify(updatedCore)).digest("hex");
  fs.writeFileSync(path.join(extensionRoot, "manifest.json"), JSON.stringify(manifest));

  const bridgePath = path.join(repoRoot, "lib", "pui-update-bridge.cjs");
  const previousExtensionRoot = process.env.PUI_UPDATE_EXTENSION_DIR;
  const previousFetch = global.fetch;
  process.env.PUI_UPDATE_EXTENSION_DIR = extensionRoot;
  global.fetch = async () => ({ ok: true, json: async () => ({ tag_name: "v1.0.4" }) });
  delete require.cache[require.resolve(bridgePath)];
  t.after(() => {
    if (previousExtensionRoot === undefined) delete process.env.PUI_UPDATE_EXTENSION_DIR;
    else process.env.PUI_UPDATE_EXTENSION_DIR = previousExtensionRoot;
    global.fetch = previousFetch;
    delete require.cache[require.resolve(bridgePath)];
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { bridgePath, extensionRoot, lockFile, statusFile };
}

test("bridge rejects a drifted installed updater before loading it", async (t) => {
  const { bridgePath, extensionRoot } = bridgeStatusFixture(t);
  fs.appendFileSync(path.join(extensionRoot, "updater.js"), "\n// drift");
  const result = await require(bridgePath).getUpdate();
  assert.match(result.error || "", /hash mismatch/i);
  assert.equal(result.updateAvailable, false);
});

test("bridge verifies installed updater bytes before acknowledge and restart", (t) => {
  const { bridgePath, extensionRoot } = bridgeStatusFixture(t);
  const bridge = require(bridgePath);
  fs.appendFileSync(path.join(extensionRoot, "updater.js"), "\n// drift");
  assert.throws(() => bridge.acknowledge(), /hash mismatch/i);
  assert.throws(() => bridge.restart(), /hash mismatch/i);
});

test("bridge discards stale terminal statuses for a different installed version", async (t) => {
  const { bridgePath, statusFile } = bridgeStatusFixture(t);
  for (const status of [
    { id: "old-success", target: "1.0.3", phase: "complete", result: "success" },
    { id: "old-rollback", target: "1.0.3", restored: "1.0.3", phase: "complete", result: "rolled-back" },
    { id: "old-abort", target: "1.0.3", phase: "failed", result: "aborted" },
  ]) {
    fs.writeFileSync(statusFile, JSON.stringify(status));
    const result = await require(bridgePath).getUpdate();
    assert.equal(result.currentVersion, "1.0.4");
    assert.equal(result.updateAvailable, false);
    assert.equal(result.result, undefined);
    assert.equal(fs.existsSync(statusFile), false);
  }
});

test("bridge discards orphaned progress but retains the active transaction", async (t) => {
  const { bridgePath, lockFile, statusFile } = bridgeStatusFixture(t);
  const progress = { id: "active", target: "1.0.5", phase: "installing", result: null };

  fs.writeFileSync(statusFile, JSON.stringify(progress));
  let result = await require(bridgePath).getUpdate();
  assert.equal(result.updateAvailable, false);
  assert.equal(result.phase, undefined);
  assert.equal(fs.existsSync(statusFile), false);

  fs.writeFileSync(statusFile, JSON.stringify(progress));
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, id: progress.id }));
  result = await require(bridgePath).getUpdate();
  assert.equal(result.currentVersion, "1.0.4");
  assert.equal(result.target, "1.0.5");
  assert.equal(result.phase, "installing");
  assert.equal(fs.existsSync(statusFile), true);
});

test("bridge retains terminal status that matches the installed identity", async (t) => {
  const { bridgePath, statusFile } = bridgeStatusFixture(t);
  fs.writeFileSync(statusFile, JSON.stringify({ id: "rollback", target: "1.0.5", restored: "1.0.4", phase: "complete", result: "rolled-back" }));

  const result = await require(bridgePath).getUpdate();
  assert.equal(result.currentVersion, "1.0.4");
  assert.equal(result.result, "rolled-back");
  assert.equal(result.restored, "1.0.4");
  assert.equal(fs.existsSync(statusFile), true);
});

test("bridge restart marks the restarting phase before spawning the restarter", async (t) => {
  const { bridgePath, statusFile } = bridgeStatusFixture(t);
  const result = await require(bridgePath).restart();
  assert.equal(result.accepted, true);
  const status = JSON.parse(fs.readFileSync(statusFile, "utf8"));
  assert.equal(status.phase, "restarting");
  assert.equal(status.result, null);
  assert.ok(Number.isFinite(status.at), "restart status carries a freshness timestamp");
});

test("bridge restart refuses to overlap an in-flight restart or update", async (t) => {
  const { bridgePath, lockFile, statusFile } = bridgeStatusFixture(t);

  fs.writeFileSync(statusFile, JSON.stringify({ id: "fresh", phase: "restarting", result: null, at: Date.now() }));
  assert.throws(() => require(bridgePath).restart(), /already in progress/);

  fs.writeFileSync(statusFile, JSON.stringify({ id: "active", target: "1.0.5", phase: "installing", result: null }));
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, id: "active" }));
  assert.throws(() => require(bridgePath).restart(), /already in progress/);
});

test("bridge restart proceeds over a stale restart status", async (t) => {
  const { bridgePath, statusFile } = bridgeStatusFixture(t);
  fs.writeFileSync(statusFile, JSON.stringify({ id: "stale", phase: "restarting", result: null, at: Date.now() - 10 * 60 * 1000 }));
  const result = await require(bridgePath).restart();
  assert.equal(result.accepted, true);
});

test("bridge consumes a completed restart once while retaining active and failed restart statuses", async (t) => {
  const { bridgePath, statusFile } = bridgeStatusFixture(t);
  const bridge = require(bridgePath);
  for (const status of [
    { id: "r1", phase: "restarting", result: null, at: Date.now() },
    { id: "r3", phase: "failed", result: "failed", error: "boom" },
  ]) {
    fs.writeFileSync(statusFile, JSON.stringify(status));
    const result = await bridge.getUpdate();
    assert.equal(result.currentVersion, "1.0.4");
    assert.equal(result.phase, status.phase);
    assert.equal(fs.existsSync(statusFile), true, "actionable restart status must be retained");
  }

  fs.writeFileSync(statusFile, JSON.stringify({ id: "r2", phase: "complete", result: "restarted" }));
  const completed = await bridge.getUpdate();
  assert.equal(completed.result, "restarted");
  assert.equal(fs.existsSync(statusFile), false, "completed restart must not suppress future update discovery");
  const discovered = await bridge.getUpdate();
  assert.equal(discovered.result, undefined);
  assert.equal(discovered.currentVersion, "1.0.4");
});

test("uninstall preserves a Pi Web integration whose ownership manifest changed", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-web-owned-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  piWebFixture(root);
  applyIntegration({ repoRoot, piWebRoot: root });
  const manifestFile = path.join(root, ".pui-update-integration.json");
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  manifest.piWebVersion = "9.9.9";
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  assert.deepEqual(removeIntegration(root), { action: "preserved", reason: "modified" });
});

function response(body, ok = true) {
  return { ok, json: async () => body };
}

function appHarness(fetchImpl, { windows = false, mac = false, src, confirm = () => true, holdTimers = false } = {}) {
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.listeners = {}; this.dataset = {}; this.style = {}; this.removed = false; this._text = ""; }
    set textContent(value) { this._text = String(value); this.children = []; }
    get textContent() { return this._text + this.children.map((child) => typeof child === "string" ? child : child.textContent).join(""); }
    append(...children) { for (const child of children) { if (child instanceof Element) child.parent = this; this.children.push(child); } }
    appendChild(child) { if (child instanceof Element) child.parent = this; this.children.push(child); return child; }
    replaceChildren(...children) { this._text = ""; this.children = []; this.append(...children); }
    addEventListener(name, listener) { this.listeners[name] = listener; }
    setAttribute(name, value) { this[name] = value; }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); this.removed = true; }
    async click() { return this.listeners.click?.(); }
  }
  const body = new Element("body");
  let reloads = 0;
  const storage = new Map();
  let nextTimerId = 1;
  const deferredTimers = new Map();
  const intervals = new Map();
  const context = {
    URL,
    document: { readyState: "complete", body, currentScript: { src, dataset: windows ? { puiWindows: "true" } : mac ? { puiMac: "true" } : {} }, createElement: (tag) => new Element(tag) },
    fetch: fetchImpl,
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => { storage.set(key, String(value)); },
    },
    location: { reload: () => { reloads += 1; } },
    confirm,
    setTimeout: (callback, delay = 0) => {
      const id = nextTimerId++;
      if (holdTimers && delay === 2500) {
        deferredTimers.set(id, callback);
        return id;
      }
      const handle = setImmediate(() => {
        if (deferredTimers.has(id)) {
          deferredTimers.delete(id);
          callback();
        }
      });
      deferredTimers.set(id, handle);
      return id;
    },
    clearTimeout: (id) => {
      const entry = deferredTimers.get(id);
      if (entry && typeof entry !== "function") clearImmediate(entry);
      deferredTimers.delete(id);
    },
    setInterval: (callback, delay = 0) => {
      const id = nextTimerId++;
      intervals.set(id, { callback, delay });
      return id;
    },
    clearInterval: (id) => {
      intervals.delete(id);
    },
    console,
  };
  vm.runInNewContext(fs.readFileSync(path.join(repoRoot, "assets", "pui-update-client.js"), "utf8"), context);
  const findFirst = (predicate) => {
    const visit = (node) => {
      if (node instanceof Element && predicate(node)) return node;
      if (node instanceof Element) for (const child of node.children) { const found = visit(child); if (found) return found; }
      return null;
    };
    return visit(body);
  };
  const findAll = (predicate) => {
    const results = [];
    const visit = (node) => {
      if (node instanceof Element && predicate(node)) results.push(node);
      if (node instanceof Element) for (const child of node.children) visit(child);
    };
    visit(body);
    return results;
  };
  const findButton = (label) => findFirst((node) => node.tag === "button" && node.textContent === label);
  const findClose = () => findFirst((node) => node.tag === "button" && /\bpui-update-close\b/.test(node.className || ""));
  const findModalClose = () => findFirst((node) => node.tag === "button" && /\bpui-modal-close\b/.test(node.className || ""));
  const findDownload = () => findFirst((node) => node.tag === "button" && /\bpui-download-button\b/.test(node.className || ""));
  const findRestart = () => findFirst((node) => node.tag === "button" && /\bpui-restart-button\b/.test(node.className || ""));
  const findQuit = () => findFirst((node) => node.tag === "button" && /\bpui-quit-button\b/.test(node.className || ""));
  const findModalBackdrop = () => findFirst((node) => /\bpui-modal-backdrop\b/.test(node.className || ""));
  const findModal = () => findFirst((node) => /\bpui-modal\b/.test(node.className || "") && node.role === "dialog");
  const findCard = () => findFirst((node) => /\bpui-update-card\b/.test(node.className || ""));
  const findTooltipClose = () => findFirst((node) => node.tag === "button" && /\bpui-slim-tooltip-close\b/.test(node.className || ""));
  const findTooltipTrigger = () => findFirst((node) => node.tag === "button" && /\bpui-slim-tooltip-trigger\b/.test(node.className || ""));
  const openConfirm = async () => { await findDownload().click(); };
  const startUpdate = async () => { await openConfirm(); return findButton("Update now").click(); };
  const flushTimers = () => {
    const pending = [...deferredTimers.entries()].filter(([, fn]) => typeof fn === "function");
    for (const [id, fn] of pending) { deferredTimers.delete(id); fn(); }
  };
  const triggerIntervals = () => {
    for (const { callback } of [...intervals.values()]) callback();
  };
  return {
    body, storage, findFirst, findAll, findButton, findClose, findModalClose,
    findDownload, findRestart, findQuit, findModalBackdrop, findModal, findCard,
    findTooltipClose, findTooltipTrigger, openConfirm, startUpdate, flushTimers,
    intervals, triggerIntervals,
    reloads: () => reloads,
  };
}

async function settle(turns = 8) {
  for (let index = 0; index < turns; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

// The harness runs setTimeout callbacks immediately, so the client polls without
// real time passing and a turn count does not map to a poll count. settleUntil
// waits for an observable card state instead of guessing how many turns to run.
async function settleUntil(predicate, turns = 20000) {
  for (let index = 0; index < turns; index += 1) {
    if (predicate()) return true;
    await settle(1);
  }
  return predicate();
}

test("startup consumes a completed service restart and immediately checks for PUI updates", async () => {
  const calls = [];
  let getCount = 0;
  const harness = appHarness(async (_url, options = {}) => {
    const method = options.method || "GET";
    calls.push(method);
    if (method === "DELETE") return response({ acknowledged: true });
    getCount += 1;
    if (getCount === 1) return response({ currentVersion: "1.0.0", phase: "complete", result: "restarted" });
    return response({ currentVersion: "1.0.0", latestVersion: "1.1.0", updateAvailable: true });
  });
  await settle();
  assert.ok(calls.includes("DELETE"), "completed restart was acknowledged");
  assert.match(harness.findDownload().className, /\bis-available\b/, "update discovery ran after restart cleanup");
  assert.equal(harness.findTooltipTrigger().textContent, "Update to v1.1.0");
  assert.equal(harness.findCard(), null, "update available does not render old bottom-right card");
});

test("app update flow survives backend restart and offers reload after success", async () => {
  const calls = [];
  let getCount = 0;
  const harness = appHarness(async (_url, options = {}) => {
    const method = options.method || "GET";
    calls.push(method);
    if (method === "POST") return response({ accepted: true });
    if (method === "DELETE") return response({ acknowledged: true });
    getCount += 1;
    if (getCount === 1) return response({ currentVersion: "1.0.0", latestVersion: "1.1.0", updateAvailable: true });
    if (getCount === 2) throw new Error("backend restarting");
    return response({ target: "1.1.0", result: "success", phase: "complete" });
  });
  await settle();
  await harness.startUpdate();
  await settle();
  const modal = harness.findModal();
  assert.ok(modal, "terminal success renders in centered modal");
  assert.equal(harness.findCard(), null, "old bottom-right card is not used for updates");
  assert.match(modal.textContent, /PUI v1\.1\.0 installed/);
  assert.match(modal.textContent, /Reload PUI to switch to the new version\./);
  const reload = harness.findButton("Reload PUI");
  assert.ok(reload);
  await reload.click();
  assert.equal(harness.reloads(), 1);
  assert.ok(calls.includes("DELETE"));
});

test("app update flow reports a validated rollback", async () => {
  let getCount = 0;
  const harness = appHarness(async (_url, options = {}) => {
    if (options.method === "POST") return response({ accepted: true });
    getCount += 1;
    if (getCount === 1) return response({ currentVersion: "1.0.0", latestVersion: "1.1.0", updateAvailable: true });
    return response({ target: "1.1.0", restored: "1.0.0", result: "rolled-back", phase: "complete" });
  });
  await settle();
  await harness.startUpdate();
  await settle();
  const modal = harness.findModal();
  assert.ok(modal, "rollback renders in centered modal");
  assert.match(modal.textContent, /PUI v1\.0\.0 was restored/);
  assert.ok(harness.findButton("Reload PUI"));
  assert.ok(harness.findButton("Close"));
});

test("a terminal aborted update modal keeps a Close button that acknowledges and closes", async () => {
  const calls = [];
  const harness = appHarness(async (_url, options = {}) => {
    calls.push(options.method || "GET");
    if (options.method === "DELETE") return response({ acknowledged: true });
    return response({ currentVersion: "1.0.5", result: "aborted", phase: "failed" });
  });
  await settle();
  const modal = harness.findModal();
  assert.ok(modal, "aborted renders in centered modal");
  assert.match(modal.textContent, /Update was not applied/);
  assert.match(modal.textContent, /No changes were made\. PUI v1\.0\.5 is still installed\./);
  const close = harness.findButton("Close");
  assert.ok(close, "aborted modal has a Close button");
  await close.click();
  assert.ok(calls.includes("DELETE"), "Close acknowledges aborted update");
  assert.equal(harness.findModal(), null, "modal closed");
});

test("an active update modal stays centered through progress and transitions directly to terminal success", async () => {
  let getCount = 0;
  let releaseSuccess = false;
  const harness = appHarness(async (_url, options = {}) => {
    if (options.method === "POST") return response({ accepted: true });
    if (options.method === "DELETE") return response({ acknowledged: true });
    getCount += 1;
    if (getCount === 1) return response({ currentVersion: "1.0.0", latestVersion: "1.1.0", updateAvailable: true });
    if (releaseSuccess) return response({ target: "1.1.0", result: "success", phase: "complete" });
    return response({ target: "1.1.0", phase: "installing", result: null, cancellable: false });
  });
  await settle();
  await harness.openConfirm();
  // Fire Update now without awaiting: poll() loops on "installing" until we flip the status.
  harness.findButton("Update now").click();
  await settle();
  assert.ok(harness.findModal(), "progress renders in centered modal");
  assert.equal(harness.findModalClose(), null, "progress modal has no close X");
  assert.equal(harness.findButton("Cancel").disabled, true, "Cancel is disabled during installing");
  releaseSuccess = true;
  await settle();
  assert.match(harness.findModal().textContent, /PUI v1\.1\.0 installed/);
  assert.ok(harness.findButton("Reload PUI"), "reload action appeared after the status changed to terminal");
});

test("an update whose POST cannot reach PUI explains the failure instead of spinning on preparing", async () => {
  const harness = appHarness(async (_url, options = {}) => {
    if ((options.method || "GET") === "GET") return response({ currentVersion: "1.0.0", latestVersion: "1.1.0", updateAvailable: true });
    throw new Error("connect ECONNREFUSED 127.0.0.1:3000");
  });
  await settle();
  await harness.startUpdate();
  await settle();
  const modal = harness.findModal();
  assert.ok(modal, "unreachable POST renders in centered modal");
  assert.match(modal.textContent, /Could not reach PUI/);
  assert.match(modal.textContent, /The update was not started\. Reload PUI and then try again\./);
  assert.doesNotMatch(modal.textContent, /Preparing update/);
  const reload = harness.findButton("Reload PUI");
  assert.ok(reload, "a reload action is offered when the update was never started");
  assert.match(reload.className, /pui-modal-btn--primary/);
  await reload.click();
  assert.equal(harness.reloads(), 1);
});

test("an update that stops reporting status ends polling and points the user at a reload", async () => {
  let stage = "discovery";
  let installingReads = 0;
  let polls = 0;
  let complete = false;
  const harness = appHarness(async (_url, options = {}) => {
    const method = options.method || "GET";
    if (method === "POST") { stage = "progress"; return response({ accepted: true }); }
    if (stage === "discovery") { stage = "idle"; return response({ currentVersion: "1.0.0", latestVersion: "1.1.0", updateAvailable: true }); }
    polls += 1;
    if (complete) return response({ target: "1.1.0", result: "success", phase: "complete" });
    if (stage === "progress") {
      installingReads += 1;
      if (installingReads <= 3) return response({ target: "1.1.0", phase: "installing", result: null });
      stage = "idle";
    }
    // The bridge deletes a stale transaction status and answers with discovery only.
    return response({ currentVersion: "1.0.0", updateAvailable: false });
  });
  await settle();
  await harness.openConfirm();
  // Do not await click(): poll() keeps the update flow alive until it terminates.
  harness.findButton("Update now").click();
  const surfaced = await settleUntil(() => /PUI stopped reporting update progress/.test(harness.body.textContent));
  assert.ok(surfaced, `status-gap modal appeared (body: ${harness.body.textContent})`);
  assert.ok(harness.findModal(), "status-gap renders in centered modal");
  assert.match(harness.findModal().textContent, /Reload PUI to see the installed version\./);
  assert.doesNotMatch(harness.findModal().textContent, /Installing update\. PUI is restarting…/);
  const pollsAtCard = polls;
  await settle(30);
  assert.equal(polls, pollsAtCard, "polling stops calling fetch while the modal asks the user to act");
  assert.ok(harness.findButton("Reload PUI"), "the modal offers a reload");
  complete = true;
  await harness.findButton("Keep waiting").click();
  const resumed = await settleUntil(() => polls > pollsAtCard && /PUI v1\.1\.0 installed/.test(harness.body.textContent), 500);
  assert.ok(resumed, `polling resumed after the user kept waiting (body: ${harness.body.textContent})`);
});

test("an update that PUI never answers gives up after fifteen minutes and resumes when the user keeps waiting", async () => {
  // The harness runs setTimeout callbacks immediately, so one unanswered poll
  // stands in for one second of polling. The stub holds two of those polls open
  // so the test can inspect the modal mid-outage instead of racing the loop.
  const holds = [100, 1000];
  let stage = "discovery";
  let polls = 0;
  let unanswered = 0;
  let holding = false;
  let releaseHold = null;
  let complete = false;
  const harness = appHarness(async (_url, options = {}) => {
    const method = options.method || "GET";
    if (method === "POST") { stage = "installing"; return response({ accepted: true }); }
    if (stage === "discovery") { stage = "idle"; return response({ currentVersion: "1.0.0", latestVersion: "1.1.0", updateAvailable: true }); }
    polls += 1;
    if (complete) return response({ target: "1.1.0", result: "success", phase: "complete" });
    if (stage === "installing") { stage = "down"; return response({ target: "1.1.0", phase: "installing", result: null }); }
    unanswered += 1;
    if (holds.includes(unanswered)) {
      holding = true;
      return new Promise((_resolve, reject) => {
        releaseHold = () => { holding = false; reject(new Error("connect ECONNREFUSED 127.0.0.1:3000")); };
      });
    }
    throw new Error("connect ECONNREFUSED 127.0.0.1:3000");
  });
  const observeOutage = async (count, label) => {
    assert.ok(await settleUntil(() => holding && unanswered === count, 5000), `${label} (unanswered polls: ${unanswered})`);
    assert.match(harness.findModal().textContent, /Installing update\. PUI is restarting…/, `${label}: progress is still shown while PUI is unanswered`);
    assert.doesNotMatch(harness.findModal().textContent, /has not responded for 15 minutes/, `${label}: an outage is not reported as fifteen minutes yet`);
    const release = releaseHold;
    release();
    assert.ok(await settleUntil(() => !holding, 500), `${label}: polling continues`);
  };
  await settle();
  await harness.openConfirm();
  harness.findButton("Update now").click();
  // 100 unanswered one-second polls is under two minutes: a restarting PUI must not be given up on yet.
  await observeOutage(100, "under two minutes of continuous unreachability");
  const gaveUp = await settleUntil(() => /PUI has not responded for 15 minutes/.test(harness.body.textContent));
  assert.ok(gaveUp, `unreachable modal appeared after ${unanswered} unanswered polls (body: ${harness.body.textContent})`);
  assert.ok(unanswered >= 850 && unanswered <= 950, `gave up after ${unanswered} unanswered one-second polls (expected about 15 minutes)`);
  assert.match(harness.findModal().textContent, /The update may still be running\. Reload PUI to check the result\./);
  assert.ok(harness.findButton("Reload PUI"), "the modal offers a reload");
  const pollsAtCard = polls;
  await settle(30);
  assert.equal(polls, pollsAtCard, "polling stops calling fetch while the modal asks the user to act");
  await harness.findButton("Keep waiting").click();
  const resumed = await settleUntil(() => polls > pollsAtCard && /Installing update\. PUI is restarting…/.test(harness.body.textContent), 500);
  assert.ok(resumed, `progress returned after the user kept waiting (body: ${harness.body.textContent})`);
  // 100 polls past the modal: keeping waiting restarted the measurement instead
  // of immediately reporting the same continuous outage again.
  await observeOutage(1000, "after the user kept waiting");
  complete = true;
  assert.ok(await settleUntil(() => /PUI v1\.1\.0 installed/.test(harness.body.textContent), 500), "the resumed poll still reports a terminal status");
});

test("a rolled-back update reports the recorded reason alongside the restored version", async () => {
  let getCount = 0;
  const harness = appHarness(async (_url, options = {}) => {
    if (options.method === "POST") return response({ accepted: true });
    getCount += 1;
    if (getCount === 1) return response({ currentVersion: "1.0.0", latestVersion: "1.1.0", updateAvailable: true });
    return response({
      target: "1.1.0",
      restored: "1.0.0",
      result: "rolled-back",
      phase: "complete",
      error: "verification failed: PUI v1.1.0 did not report its installed version",
    });
  });
  await settle();
  await harness.startUpdate();
  await settle();
  assert.match(harness.findModal().textContent, /Update failed\. PUI v1\.0\.0 was restored\./);
  assert.match(harness.findModal().textContent, /Reason: verification failed: PUI v1\.1\.0 did not report its installed version/);
});

test("bridge restart delegates to the updater and returns acceptance", async (t) => {
  const { bridgePath } = bridgeStatusFixture(t);
  const result = await require(bridgePath).restart();
  assert.equal(result.accepted, true);
});

test("patched app-update route exposes a PUT restart action", () => {
  const original = 'x={62445:(a,b,c)=>{"use strict";c.r(b),c.d(b,{GET:()=>l,dynamic:()=>g});let g="force-dynamic",k="0.22.2";let u="registry.npmjs.org/@agegr%2Fpi-web/latest"},63033:a=>{}}';
  const patched = patchRoute(original, "0.22.2");
  assert.ok(patched.includes('releaseUrl:""'), "native update notice must remain suppressed");
  assert.match(patched, /PUT:\(\)=>k/);
  assert.match(patched, /f\.restart\(\)/);
});

function windowsBridge(t, platform = "win32") {
  const { bridgePath, extensionRoot, lockFile, statusFile } = bridgeStatusFixture(t);
  const updater = require(path.join(extensionRoot, "updater.js"));
  updater.piWebBusy = async () => false;
  updater.quitPiWeb = () => ({ accepted: true, pid: 456 });
  updater.chooseStableUpdate = () => "1.0.5";
  updater.spawnDetached = () => process.pid;
  const mod = { exports: {} };
  vm.compileFunction(fs.readFileSync(bridgePath, "utf8"), ["module", "require", "process"])(
    mod, require, { platform, env: process.env, kill: process.kill },
  );
  return { bridge: mod.exports, extensionRoot, lockFile, statusFile, updater };
}

test("Windows Quit challenges active work without side effects and serializes all launches", async (t) => {
  const { bridge, updater, statusFile } = windowsBridge(t);
  let launches = 0;
  updater.piWebBusy = async () => true;
  updater.quitPiWeb = (confirmed) => {
    assert.equal(confirmed, true);
    const status = JSON.parse(fs.readFileSync(statusFile));
    assert.equal(status.phase, "quitting");
    assert.equal(status.result, null);
    assert.ok(Number.isFinite(status.at));
    launches++;
    return { accepted: true, pid: 456 };
  };
  for (const confirmation of [false, "true", null]) {
    assert.equal((await bridge.quit(confirmation)).requiresConfirmation, true);
    assert.equal(fs.existsSync(statusFile), false);
    assert.equal(launches, 0);
  }
  assert.equal((await bridge.quit(true)).pid, 456);
  assert.equal((await bridge.getUpdate()).phase, "quitting");
  bridge.acknowledge();
  assert.throws(() => bridge.restart(), /already in progress/);
  await assert.rejects(bridge.quit(true), /already in progress/);
  await assert.rejects(bridge.startUpdate("1.0.5"), /already in progress/);
  assert.equal(launches, 1);
  updater.writeStatus({ phase: "complete", result: "quit" });
  assert.equal((await bridge.getUpdate()).latestVersion, "1.0.5");
  assert.equal(fs.existsSync(statusFile), false);
});

test("Quit fails closed on activity errors, competing workers, and changed installed bytes", async (t) => {
  const { bridge, updater, extensionRoot, statusFile, lockFile } = windowsBridge(t);
  updater.piWebBusy = async () => { throw new Error("invalid activity"); };
  await assert.rejects(bridge.quit(false), /invalid activity/);
  updater.piWebBusy = async () => {
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, id: "staging" }));
    return false;
  };
  await assert.rejects(bridge.quit(false), /already in progress/);
  assert.throws(() => bridge.restart(), /already in progress/);
  fs.unlinkSync(lockFile);
  updater.piWebBusy = async () => {
    fs.appendFileSync(path.join(extensionRoot, "updater.js"), "// drift");
    return false;
  };
  await assert.rejects(bridge.quit(false), /hash mismatch/);
  await assert.rejects(bridge.quit(true), /hash mismatch/);
  assert.equal(fs.existsSync(statusFile), false);
});

test("an accepted Windows update blocks restart and Quit even before its worker publishes a lock", async (t) => {
  const { bridge, lockFile } = windowsBridge(t);
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 2147483647, id: "stale" }));
  assert.equal((await bridge.startUpdate("1.0.5")).accepted, true);
  assert.throws(() => bridge.restart(), /already in progress/);
  await assert.rejects(bridge.quit(false), /already in progress/);
});

function windowsHandlers(bridge, platform = "win32") {
  const original = 'x={62445:(a,b,c)=>{let k="0.22.2";"registry.npmjs.org/@agegr%2Fpi-web/latest"},63033:a=>{}}';
  const context = { require: () => bridge };
  vm.runInNewContext(patchRoute(original, "0.22.2", platform), context);
  const handlers = {};
  const load = () => ({ NextResponse: { json: (body, { status = 200 } = {}) => ({ body, status }) } });
  load.r = () => {};
  load.d = (_, defs) => { for (const [key, get] of Object.entries(defs)) Object.defineProperty(handlers, key, { get }); };
  context.x[62445]({}, handlers, load);
  return handlers;
}

test("patched Windows mutations reject foreign origins and DELETE remains acknowledgment only", async (t) => {
  const { bridge, statusFile, extensionRoot, updater } = windowsBridge(t);
  updater.quitPiWeb = confirmed => {
    assert.equal(confirmed, false);
    return { accepted: true, pid: 456 };
  };
  const handlers = windowsHandlers(bridge);
  const request = (origin, site = "same-origin") => ({
    headers: new Headers({ host: "127.0.0.1:30141", ...(origin && { origin }), "sec-fetch-site": site }),
    json: async () => ({ target: "1.0.5", confirmed: false }),
  });
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    for (const origin of ["http://example.com", "null", "http://127.0.0.1:31111"]) {
      assert.equal((await handlers[method](request(origin))).status, 403);
    }
    assert.equal((await handlers[method](request(null, "cross-site"))).status, 403);
  }
  assert.equal((await handlers.DELETE(request(null))).body.acknowledged, true);
  assert.equal((await handlers.PATCH(request(null))).status, 403);
  assert.equal(fs.existsSync(statusFile), false);
  updater.restartPiWeb = () => { throw Object.assign(new Error("launch failed"), { detail: "internal" }); };
  const failure = await handlers.PUT(request("http://127.0.0.1:30141"));
  assert.equal(failure.status, 409);
  assert.deepEqual(Object.keys(failure.body).sort(), ["error", "failureId"]);
  assert.equal(failure.body.failureId, JSON.parse(fs.readFileSync(statusFile)).id);
  const reply = await handlers.PATCH(request("http://127.0.0.1:30141"));
  assert.equal(reply.status, 202);
  assert.equal(reply.body.pid, 456);
  fs.writeFileSync(statusFile, "invalid status");
  let network = 0;
  global.fetch = async () => { network++; throw new Error("network unavailable"); };
  const probe = { nextUrl: new URL("http://127.0.0.1:30141/api/app-update?identity=1") };
  const identity = await handlers.GET(probe);
  assert.equal(identity.status, 200);
  assert.deepEqual({ ...identity.body }, { currentVersion: "1.0.4" });
  fs.unlinkSync(statusFile);
  assert.equal((await handlers.GET(probe)).body.currentVersion, "1.0.4");
  assert.equal(network, 0);
  fs.appendFileSync(path.join(extensionRoot, "updater.js"), "// drift");
  assert.equal((await handlers.GET(probe)).status, 409);
});

test("macOS includes same-origin Quit and shows shell recovery to disconnected clients", async t => {
  assert.match(patchIndex("<body></body>", "1.5.0", "darwin"), /data-pui-mac="true"/);
  const { bridge, updater } = windowsBridge(t, "darwin");
  const handlers = windowsHandlers(bridge, "darwin");
  const request = origin => ({ headers: new Headers({ host: "127.0.0.1:30141", origin }), json: async () => ({ confirmed: false }) });
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    assert.equal((await handlers[method](request("http://example.org"))).status, 403);
  }
  updater.piWebBusy = async () => true;
  assert.equal((await handlers.PATCH(request("http://127.0.0.1:30141"))).body.requiresConfirmation, true);
  updater.piWebBusy = async () => false;
  assert.equal((await handlers.PATCH(request("http://127.0.0.1:30141"))).body.accepted, true);
  assert.throws(() => bridge.restart(), /in progress/);
  let quitting = false;
  const harness = appHarness(async (_, options = {}) => {
    if (quitting) throw new Error("offline");
    if (options.method === "PATCH") quitting = true;
    return response({ accepted: quitting });
  }, { mac: true });
  await settle();
  const download = harness.findDownload();
  const restart = harness.findRestart();
  const quit = harness.findQuit();
  assert.match(download.parent.className, /pui-corner-slot--left/);
  assert.match(restart.parent.className, /pui-corner-slot--mid/);
  assert.equal(quit["aria-label"], "Quit PUI");
  assert.equal(quit.title, undefined, "no native title on corner button with custom tooltip");
  await quit.click();
  await settle();
  assert.match(harness.body.textContent, /run bash \.\/restart\.sh/);
  assert.doesNotMatch(harness.body.textContent, /restart\.ps1/);
});

test("the installed server platform gates Quit independently of browser platform", async (t) => {
  const html = "<body></body>";
  assert.match(patchIndex(html, "1.5.0", "win32"), /data-pui-windows="true"/);
  assert.doesNotMatch(patchIndex(html, "1.5.0", "darwin"), /data-pui-windows/);
  const route = 'x={62445:(a,b,c)=>{let k="0.22.2";"registry.npmjs.org/@agegr%2Fpi-web/latest"},63033:a=>{}}';
  assert.doesNotMatch(patchRoute(route, "0.22.2", "linux"), /PATCH:/);
  const { bridge } = windowsBridge(t, "linux");
  await assert.rejects(bridge.quit(true), /Windows/);
  const harness = appHarness(async () => response({}));
  assert.equal(harness.findQuit(), null);
  assert.match(harness.findDownload().parent.className, /pui-corner-slot--mid/, "Linux download button sits at right: 36px");
  assert.equal(harness.findRestart().parent.className, "pui-corner-slot", "Linux restart button sits at right: 4px");
});

test("Windows Download, Restart, and Quit share placement and styling; cancelling busy Quit keeps all usable", async () => {
  const calls = [];
  let warning;
  const harness = appHarness(async (_url, options = {}) => {
    if (!options.method) return response({});
    calls.push([options.method, JSON.parse(options.body).confirmed]);
    return response({ requiresConfirmation: true });
  }, { windows: true, confirm: (prompt) => { warning = prompt; return false; } });
  await settle();
  const download = harness.findDownload();
  const restart = harness.findRestart();
  const quit = harness.findQuit();
  assert.equal(download["aria-label"], "Check updates");
  assert.equal(restart["aria-label"], "Restart PUI");
  assert.equal(quit["aria-label"], "Quit PUI");
  assert.equal(download.title, undefined);
  assert.equal(restart.title, undefined);
  assert.equal(quit.title, undefined);
  assert.match(quit.innerHTML, /<svg[^>]*viewBox="0 0 16 16"[^>]*>.*M3\.25 3\.25l9\.5 9\.5M12\.75 3\.25l-9\.5 9\.5/);
  assert.match(quit.className, /pui-quit-button/);
  assert.match(harness.body.textContent, /\.pui-download-button,\s*\.pui-quit-button,\s*\.pui-restart-button\s*\{/);
  assert.match(harness.body.textContent, /\.pui-corner-slot--mid\s*\{\s*right:\s*36px/);
  assert.match(harness.body.textContent, /\.pui-corner-slot--left\s*\{\s*right:\s*68px/);
  assert.match(download.parent.className, /pui-corner-slot--left/);
  assert.match(restart.parent.className, /pui-corner-slot--mid/);
  await quit.click();
  assert.match(warning, /interrupt.*active/i);
  assert.deepEqual(calls, [["PATCH", false]]);
  assert.equal(download.disabled, false);
  assert.equal(restart.disabled, false);
  assert.equal(quit.disabled, false);
});

function windowsClient(bridge, platform = "win32", version = "1.0.4") {
  const handlers = windowsHandlers(bridge, platform);
  const origin = "http://127.0.0.1:30141";
  const src = new URL(patchIndex("<body></body>", version, platform).match(/src="([^"]+)"/)[1], origin).href;
  return appHarness(async (url, options = {}) => {
    const reply = await handlers[options.method || "GET"]({
      nextUrl: new URL(url, origin),
      headers: new Headers({ host: "127.0.0.1:30141", origin, ...options.headers }),
      json: async () => JSON.parse(options.body),
    });
    return response(reply.body, reply.status < 400);
  }, { windows: platform === "win32", mac: platform === "darwin", src });
}

test("macOS reload acknowledges a legacy tab's success only in the installed client and resumes discovery", async t => {
  const { bridge, updater, statusFile } = windowsBridge(t, "darwin");
  updater.writeStatus({ id: "legacy", target: "1.0.4", phase: "complete", result: "success" });
  assert.equal((await bridge.getUpdate()).result, "success");
  assert.equal(bridge.acknowledge().acknowledged, false);
  const older = windowsClient(bridge, "darwin", "1.0.3");
  await settle();
  assert.ok(older.findButton("Reload PUI"));
  assert.equal(fs.existsSync(statusFile), true);
  const current = windowsClient(bridge, "darwin");
  await settle();
  assert.equal(current.findButton("Reload PUI"), null);
  assert.equal(fs.existsSync(statusFile), false);
  assert.match(current.findDownload().className, /\bis-available\b/);
});

test("macOS polling releases Restart and Quit when a new tab acknowledges the installed update first", async t => {
  const { bridge, updater, statusFile } = windowsBridge(t, "darwin");
  const update = { id: "t", target: "1.0.4" };
  let installing = false;
  let complete = false;
  let deletes = 0;
  const shared = {
    ...bridge,
    startUpdate() { installing = true; return { accepted: true }; },
    getUpdate() {
      if (complete) return bridge.getUpdate();
      if (installing) return { ...update, phase: "installing", result: null };
      return { currentVersion: "1.0.3", latestVersion: update.target, updateAvailable: true };
    },
    acknowledge(...args) { deletes++; return bridge.acknowledge(...args); },
  };
  const original = windowsClient(shared, "darwin", "1.0.3");
  await settle();
  await original.openConfirm();
  original.findButton("Update now").click();
  await settle();
  assert.match(original.findModal().textContent, /Installing/);
  assert.equal(original.findRestart().disabled, true);
  assert.equal(original.findDownload().disabled, true);
  updater.writeStatus({ ...update, phase: "complete", result: "success" });
  complete = true;
  const fresh = windowsClient(shared, "darwin");
  await settle(30);
  assert.match(fresh.findDownload().className, /\bis-available\b/);
  assert.equal(fs.existsSync(statusFile), false);
  assert.match(original.findModal().textContent, /PUI reports v1\.0\.4/);
  assert.equal(original.findRestart().disabled, false);
  assert.equal(original.findDownload().disabled, false);
  assert.equal(original.findQuit().disabled, false);
  await original.findButton("Reload PUI").click();
  assert.equal(original.reloads(), 1);
  assert.equal(deletes, 1, "the old tab has no terminal status to acknowledge");
});

test("macOS polling releases a same-version tab after a peer acknowledges success", async t => {
  const { bridge, updater, statusFile } = windowsBridge(t, "darwin");
  const update = { id: "same-version", target: "1.0.4" };
  let deletes = 0;
  const shared = {
    ...bridge,
    acknowledge(...args) { deletes++; return bridge.acknowledge(...args); },
  };
  const polling = windowsClient({
    ...shared,
    getUpdate() {
      return deletes
        ? { currentVersion: update.target, updateAvailable: false }
        : { ...update, phase: "verifying", result: null };
    },
  }, "darwin", update.target);
  await settle();
  assert.match(polling.findModal().textContent, /Verifying/);
  assert.equal(polling.findRestart().disabled, true);
  updater.writeStatus({ ...update, phase: "complete", result: "success" });
  windowsClient(shared, "darwin", update.target);
  await settle(30);
  assert.equal(fs.existsSync(statusFile), false);
  assert.equal(polling.findRestart().disabled, false);
  assert.equal(polling.findQuit().disabled, false);
  assert.match(polling.findModal().textContent, /PUI reports v1\.0\.4/);
  assert.match(polling.findModal().textContent, /Update outcome unavailable/);
  assert.doesNotMatch(polling.findModal().textContent, /PUI v1\.0\.4 installed/);
  await polling.findButton("Reload PUI").click();
  assert.equal(polling.reloads(), 1);
  assert.equal(deletes, 1);
});

for (const version of ["1.0.3", "1.0.4"]) {
  test(`Windows v${version} polling releases Restart and Quit after a peer acknowledges success`, async t => {
    const { bridge, updater, statusFile } = windowsBridge(t);
    const update = { id: "shared", target: "1.0.4" };
    let deletes = 0;
    const shared = {
      ...bridge,
      acknowledge(...args) { deletes++; return bridge.acknowledge(...args); },
    };
    const polling = windowsClient({
      ...shared,
      getUpdate() {
        return deletes ? bridge.getUpdate() : { ...update, phase: "installing", result: null };
      },
    }, "win32", version);
    await settle();
    const quit = polling.findQuit();
    assert.match(polling.findModal().textContent, /Installing/);
    assert.equal(polling.findRestart().disabled, true);
    assert.equal(quit.disabled, true);
    updater.writeStatus({ ...update, phase: "complete", result: "success" });
    const peer = windowsClient(shared);
    await settle();
    await peer.findButton("Reload PUI").click();
    await settle(30);
    assert.equal(fs.existsSync(statusFile), false);
    assert.equal(polling.findRestart().disabled, false);
    assert.equal(quit.disabled, false);
    assert.match(polling.findModal().textContent, /PUI reports v1\.0\.4/);
    assert.match(polling.findModal().textContent, /Update outcome unavailable/);
    assert.doesNotMatch(polling.findModal().textContent, /PUI v1\.0\.4 installed/);
    await polling.findButton("Reload PUI").click();
    assert.equal(polling.reloads(), 1);
    assert.equal(deletes, 1);
  });
}

test("macOS discovery after interrupted verification cannot certify update success", async t => {
  const { bridge, updater, statusFile } = windowsBridge(t, "darwin");
  const update = { id: "orphan", target: "1.0.4", phase: "verifying", result: null };
  updater.writeStatus(update);
  let reads = 0;
  let deletes = 0;
  const original = windowsClient({
    ...bridge,
    getUpdate() { return ++reads === 1 ? update : bridge.getUpdate(); },
    acknowledge() { deletes++; },
  }, "darwin", "1.0.3");
  await settle(30);
  assert.equal(fs.existsSync(statusFile), false, "the bridge discarded the orphaned status");
  assert.doesNotMatch(original.body.textContent, /PUI v1\.0\.4 installed/);
  assert.match(original.body.textContent, /Update outcome unavailable/);
  assert.equal(original.findRestart().disabled, false);
  await original.findButton("Reload PUI").click();
  assert.equal(original.reloads(), 1);
  assert.equal(deletes, 0);
});

test("macOS reload preserves and displays a failure replacing the success during DELETE", async t => {
  const { bridge, updater, statusFile } = windowsBridge(t, "darwin");
  updater.writeStatus({ id: "old", target: "1.0.4", phase: "complete", result: "success" });
  const current = windowsClient({
    ...bridge,
    acknowledge(...args) {
      updater.writeStatus({ id: "new", target: "1.0.5", phase: "complete", result: "rolled-back", restored: "1.0.4" });
      return bridge.acknowledge(...args);
    },
  }, "darwin");
  await settle();
  assert.equal(JSON.parse(fs.readFileSync(statusFile)).id, "new");
  assert.match(current.body.textContent, /PUI v1\.0\.4 was restored/);
});

test("Reload PUI in an older Windows tab cannot acknowledge another client's Quit or Restart failure", async (t) => {
  const { bridge, updater, statusFile } = windowsBridge(t);
  updater.quitPiWeb = updater.restartPiWeb = () => { throw new Error("launch failed"); };
  for (const finder of ["findQuit", "findRestart"]) {
    updater.writeStatus({ id: "old", target: "1.0.4", phase: "complete", result: "success" });
    const first = windowsClient(bridge);
    const second = windowsClient(bridge);
    await settle();
    await second[finder]().click();
    assert.match(second.body.textContent, /launch failed/);
    const failure = fs.readFileSync(statusFile, "utf8");
    await first.findButton("Reload PUI").click();
    assert.equal(first.reloads(), 1);
    assert.ok(fs.existsSync(statusFile), "stale Reload PUI erased the launch failure");
    assert.equal(fs.readFileSync(statusFile, "utf8"), failure);
    await second.findClose().click();
    assert.equal(fs.existsSync(statusFile), false);
  }
});

test("Windows update acknowledgments only consume the displayed transaction and terminal state", async (t) => {
  const { bridge, updater, statusFile } = windowsBridge(t);
  const success = { id: "old", target: "1.0.4", phase: "complete", result: "success" };
  const rollback = { ...success, target: "1.0.5", result: "rolled-back", restored: "1.0.4" };
  for (const newer of [
    { ...success, id: "new" },
    { ...success, target: "1.0.5" },
    { ...success, phase: "failed", result: "aborted" },
    rollback,
    { id: "new", phase: "complete", result: "restarted" },
  ]) {
    updater.writeStatus(success);
    const harness = windowsClient(bridge);
    await settle();
    updater.writeStatus(newer);
    await harness.findButton("Reload PUI").click();
    assert.ok(fs.existsSync(statusFile), "a newer status must survive Reload PUI");
    assert.deepEqual(JSON.parse(fs.readFileSync(statusFile)), newer);
  }
  for (const status of [success, rollback, { id: "abort", target: "1.0.5", phase: "failed", result: "aborted" }]) {
    updater.writeStatus(status);
    const harness = windowsClient(bridge);
    await settle();
    if (status.result === "aborted") await harness.findButton("Close").click();
    else await harness.findButton("Reload PUI").click();
    assert.equal(fs.existsSync(statusFile), false, status.result);
  }
});

test("an unqualified Windows DELETE from a legacy client preserves newer status", async (t) => {
  const { bridge, updater, statusFile } = windowsBridge(t);
  const handlers = windowsHandlers(bridge);
  for (const status of [
    { id: "new", phase: "failed", result: "failed" },
    { id: "new", phase: "complete", result: "success", target: "1.0.4" },
  ]) {
    updater.writeStatus(status);
    const result = await handlers.DELETE({ headers: new Headers() });
    assert.equal(result.body.acknowledged, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(statusFile)), status);
  }
});

test("POSIX keeps unqualified update acknowledgment", (t) => {
  const posix = windowsBridge(t, "linux");
  posix.updater.writeStatus({ id: "old", phase: "complete", result: "success", target: "1.0.4" });
  assert.equal(posix.bridge.acknowledge().acknowledged, true);
  assert.equal(fs.existsSync(posix.statusFile), false);
});

test("Windows update polling stops on another client's lifecycle failure and dismisses only that failure", async () => {
  const calls = [];
  let failureId;
  const harness = appHarness(async (_url, options = {}) => {
    calls.push(options.method || "GET");
    if (options.method === "DELETE") {
      failureId = options.headers["X-PUI-Failure-Id"];
      return response({ acknowledged: true });
    }
    if (failureId) return response({ updateAvailable: true, latestVersion: "1.0.6" });
    if (calls.length <= 2) return response({ id: "old", target: "1.0.5", phase: "verifying" });
    if (calls.length > 101) return new Promise(() => {});
    return response({ id: "new", phase: "failed", result: "failed", error: "ownership conflict" });
  }, { windows: true });
  await settleUntil(() => /ownership conflict/.test(harness.body.textContent) || calls.length > 101);
  await settle();
  assert.equal(calls.length, 3, "polling ends on the first failure");
  assert.match(harness.body.textContent, /PUI action did not complete: ownership conflict/);
  assert.equal(harness.findModal(), null, "progress modal closed on lifecycle failure");
  assert.equal(harness.findRestart().disabled, false);
  assert.equal(harness.findDownload().disabled, false);
  assert.equal(harness.findQuit().disabled, false);
  await harness.findClose().click();
  assert.equal(failureId, "new");
  assert.deepEqual(calls, ["GET", "GET", "GET", "DELETE", "GET"]);
  assert.match(harness.findDownload().className, /\bis-available\b/);
});

for (const replacement of [
  { id: "restart", phase: "restarting" },
  { id: "quit", phase: "quitting" },
  { id: "other", target: "1.0.5", phase: "verifying" },
  { id: "update", target: "1.0.5", phase: "unknown" },
]) {
  test(`Windows update polling bounds unrelated ${replacement.phase} progress and can resume`, async () => {
    const update = { id: "update", target: "1.0.5", phase: "verifying" };
    let reads = 0;
    let resume = false;
    let finish = false;
    let challenge;
    const harness = appHarness(async (_url, options = {}) => {
      if (options.method === "PATCH") {
        await new Promise(resolve => { challenge = resolve; });
        return response({ requiresConfirmation: true });
      }
      reads++;
      if (reads > 1001) return new Promise(() => {});
      if (finish) return response({ ...update, phase: "complete", result: "success" });
      if (reads <= 120 || resume) return response(update);
      return response(replacement);
    }, { windows: true, confirm: () => false });
    const quit = harness.findQuit();
    await settleUntil(() => harness.findButton("Keep waiting") || reads > 1001);
    await settle();
    assert.equal(reads, 135, "only 15 consecutive unrelated responses count as missing progress");
    assert.match(harness.findModal().textContent, /PUI stopped reporting update progress/);
    assert.ok(harness.findButton("Reload PUI"));
    assert.equal(quit.disabled, false);
    assert.equal(harness.findRestart().disabled, false);
    const quitting = quit.click();
    await harness.findButton("Keep waiting").click();
    challenge();
    await quitting;
    assert.ok(harness.findButton("Keep waiting"), "a pending Quit must not consume the resume action");
    resume = true;
    await harness.findButton("Keep waiting").click();
    await settle();
    assert.equal(quit.disabled, true);
    assert.equal(harness.findRestart().disabled, true);
    assert.match(harness.findModal().textContent, /Verifying/);
    finish = true;
    assert.ok(await settleUntil(() => /PUI v1\.0\.5 installed/.test(harness.body.textContent)));
    assert.equal(quit.disabled, false);
    assert.equal(harness.findRestart().disabled, false);
  });
}

for (const timing of ["before", "during", "after"]) {
  test(`cancelling Windows Quit preserves startup discovery resolved ${timing} the activity check`, async () => {
    const calls = [];
    let discover, challenge;
    const harness = appHarness(async (_url, options = {}) => {
      calls.push(options.method || "GET");
      if (options.method === "PATCH") {
        await new Promise(resolve => { challenge = resolve; });
        return response({ requiresConfirmation: true });
      }
      await new Promise(resolve => { discover = resolve; });
      return response({ updateAvailable: true, latestVersion: "1.0.5" });
    }, { windows: true, confirm: () => false });
    if (timing === "before") { discover(); await settle(); }
    const quitting = harness.findQuit().click();
    if (timing === "during") { discover(); await settle(); }
    challenge();
    await quitting;
    if (timing === "after") discover();
    await settle();
    assert.deepEqual(calls, ["GET", "PATCH"]);
    assert.match(harness.findDownload().className, /\bis-available\b/);
  });
}

test("late startup discovery cannot replace an accepted Windows Quit", async () => {
  let release;
  const calls = [];
  const harness = appHarness(async (_url, options = {}) => {
    calls.push(options.method || "GET");
    if (calls.length === 1) {
      await new Promise(resolve => { release = resolve; });
      return response({ updateAvailable: true, latestVersion: "1.0.5" });
    }
    if (options.method === "PATCH") return response({ accepted: true });
    throw new Error("disconnected");
  }, { windows: true });
  await harness.findQuit().click();
  release();
  await settle();
  assert.deepEqual(calls, ["GET", "PATCH", "GET"]);
  assert.match(harness.body.textContent, /Pi Web disconnected/);
  assert.doesNotMatch(harness.findDownload().className, /\bis-available\b/);
});

test("late startup discovery cannot replace a Windows Quit failure before dismissal", async () => {
  let release;
  const calls = [];
  const harness = appHarness(async (_url, options = {}) => {
    calls.push(options.method || "GET");
    if (calls.length === 1) await new Promise(resolve => { release = resolve; });
    if (options.method === "PATCH") return response({ error: "launch failed", failureId: "quit" }, false);
    if (options.method === "DELETE") return response({ acknowledged: true });
    return response({ updateAvailable: true, latestVersion: "1.0.5" });
  }, { windows: true });
  await harness.findQuit().click();
  assert.match(harness.body.textContent, /launch failed/);
  release();
  await settle();
  await harness.findClose().click();
  assert.deepEqual(calls, ["GET", "PATCH", "DELETE", "GET"]);
  assert.match(harness.findDownload().className, /\bis-available\b/);
});

test("a Windows failure acknowledgment during the next Quit check cannot start stale discovery", async () => {
  const calls = [];
  let acknowledge, rejectQuit;
  const harness = appHarness(async (_url, options = {}) => {
    calls.push(options.method || "GET");
    if (options.method === "DELETE") {
      await new Promise(resolve => { acknowledge = resolve; });
      return response({ acknowledged: true });
    }
    if (options.method === "PATCH") {
      await new Promise(resolve => { rejectQuit = resolve; });
      return response({ failureId: "new", error: "launch failed" }, false);
    }
    return response({ id: "old", phase: "failed", result: "failed" });
  }, { windows: true });
  await settle();
  const dismissal = harness.findClose().click();
  const quitting = harness.findQuit().click();
  acknowledge();
  await settle();
  rejectQuit();
  await Promise.all([dismissal, quitting]);
  assert.deepEqual(calls, ["GET", "DELETE", "PATCH"]);
  assert.match(harness.body.textContent, /launch failed/);
});

test("a late Windows Quit acknowledgment cannot restart discovery over a newer Restart failure", async () => {
  let release;
  const calls = [];
  const harness = appHarness(async (_url, options = {}) => {
    calls.push(options.method || "GET");
    if (options.method === "PATCH") return response({ error: "quit failed", failureId: "quit" }, false);
    if (options.method === "PUT") return response({ error: "restart failed", failureId: "restart" }, false);
    if (options.method === "DELETE") {
      await new Promise(resolve => { release = resolve; });
      return response({ acknowledged: true });
    }
    return response({ updateAvailable: true, latestVersion: "1.0.5" });
  }, { windows: true });
  await settle();
  await harness.findQuit().click();
  const dismissal = harness.findClose().click();
  await harness.findRestart().click();
  release();
  await dismissal;
  assert.deepEqual(calls, ["GET", "PATCH", "DELETE", "PUT"]);
  assert.match(harness.body.textContent, /restart failed/);
});

test("dismissing a Windows Quit activity check error resumes update discovery once without DELETE", async (t) => {
  const { bridge, updater, statusFile } = windowsBridge(t);
  updater.piWebBusy = async () => { throw new Error("invalid activity"); };
  const calls = [];
  const harness = windowsClient({
    ...bridge,
    getUpdate: () => { calls.push("GET"); return bridge.getUpdate(); },
    acknowledge: (...args) => { calls.push("DELETE"); return bridge.acknowledge(...args); },
  });
  await settle();
  assert.match(harness.findDownload().className, /\bis-available\b/);
  await harness.findQuit().click();
  assert.match(harness.body.textContent, /invalid activity/);
  assert.equal(fs.existsSync(statusFile), false);
  await harness.findClose().click();
  await settle();
  assert.match(harness.findDownload().className, /\bis-available\b/, "the available update should return after dismissal");
  assert.deepEqual(calls, ["GET", "GET"]);
});

test("dismissing a failed Windows Quit acknowledges the worker and resumes update discovery", async (t) => {
  const { bridge, updater, statusFile } = windowsBridge(t);
  updater.quitPiWeb = () => {
    updater.writeStatus({ id: "quit-worker", phase: "failed", result: "failed", error: "ownership conflict" });
    return { accepted: true, pid: 456 };
  };
  const harness = windowsClient(bridge);
  await settle();
  await harness.findQuit().click();
  assert.match(harness.body.textContent, /ownership conflict/);
  assert.equal((await bridge.getUpdate()).id, "quit-worker");
  await harness.findClose().click();
  await settle();
  assert.equal(fs.existsSync(statusFile), false);
  assert.match(harness.findDownload().className, /\bis-available\b/);
  assert.equal(harness.reloads(), 0);
});

test("Windows Quit and Restart launch errors can be dismissed without erasing another tab's failure", async (t) => {
  const { bridge, updater, statusFile } = windowsBridge(t);
  const failLaunch = () => { throw new Error("worker unavailable"); };
  updater.quitPiWeb = updater.restartPiWeb = failLaunch;
  for (const finder of ["findQuit", "findRestart"]) {
    const first = windowsClient(bridge);
    const second = windowsClient(bridge);
    await settle();
    const fail = async (client) => {
      await client[finder]().click();
      assert.match(client.body.textContent, /worker unavailable/);
      const status = JSON.parse(fs.readFileSync(statusFile));
      assert.equal(status.result, "failed");
      assert.ok(status.id);
      return status;
    };
    const old = await fail(first);
    const current = await fail(second);
    assert.notEqual(old.id, current.id);
    await first.findClose().click();
    await settle();
    assert.deepEqual(JSON.parse(fs.readFileSync(statusFile)), current);
    await second.findClose().click();
    await settle();
    assert.equal(fs.existsSync(statusFile), false);
    assert.match(second.findDownload().className, /\bis-available\b/);
  }
});

test("dismissing a Windows lifecycle failure at startup only clears the displayed failure", async (t) => {
  const { bridge, updater, statusFile } = windowsBridge(t);
  const failure = { id: "old", phase: "failed", result: "failed", error: "worker failed" };
  for (const newer of [
    { ...failure, id: "new" },
    { id: "new", phase: "restarting", result: null, at: Date.now() },
    { id: "new", phase: "complete", result: "success", target: "1.0.4" },
  ]) {
    updater.writeStatus(failure);
    const harness = windowsClient(bridge);
    await settle();
    assert.match(harness.body.textContent, /worker failed/);
    updater.writeStatus(newer);
    await harness.findClose().click();
    await settle();
    assert.deepEqual(JSON.parse(fs.readFileSync(statusFile)), newer);
  }
  updater.writeStatus(failure);
  const harness = windowsClient(bridge);
  await settle();
  await harness.findClose().click();
  await settle();
  assert.match(harness.findDownload().className, /\bis-available\b/);
});

test("confirmed Quit stops polling on disconnect without reload or restart; a failed worker restores controls", async () => {
  for (const failed of [false, true]) {
    const calls = [];
    const harness = appHarness(async (_url, options = {}) => {
      if (!calls.length && !options.method) return response({});
      calls.push(options.method || "GET");
      if (options.method === "PATCH") return response(JSON.parse(options.body).confirmed ? { accepted: true } : { requiresConfirmation: true });
      if (failed) return response({ result: "failed", error: "ownership conflict" });
      throw new Error("offline");
    }, { windows: true });
    await settle();
    const quit = harness.findQuit();
    await quit.click();
    await settle();
    assert.deepEqual(calls, ["PATCH", "PATCH", "GET"]);
    assert.equal(harness.reloads(), 0);
    assert.equal(quit.disabled, !failed);
    assert.equal(harness.findRestart().disabled, !failed);
    assert.equal(harness.findDownload().disabled, !failed);
    if (failed) assert.match(harness.body.textContent, /ownership conflict/);
  }
});

test("idle Quit sends one request and excludes Restart and Download while awaiting shutdown", async () => {
  const calls = [];
  let disconnected = false;
  const harness = appHarness(async (_url, options = {}) => {
    if (options.method) {
      calls.push(options.method);
      return response({ accepted: true });
    }
    if (!calls.length) return response({ updateAvailable: true, latestVersion: "1.0.5" });
    if (disconnected) throw new Error("offline");
    return response({ phase: "quitting" });
  }, { windows: true, confirm: () => { calls.push("confirm"); return false; } });
  await settle();
  const download = harness.findDownload();
  const quit = harness.findQuit();
  const quitting = quit.click();
  await settle();
  assert.equal(quit.disabled, true);
  assert.equal(harness.findRestart().disabled, true);
  assert.equal(download.disabled, true);
  await download.click();
  await harness.findTooltipTrigger().click();
  await harness.findRestart().click();
  await quit.click();
  assert.equal(harness.findModal(), null, "Download and tooltip clicks are ignored while Quit is busy");
  disconnected = true;
  await quitting;
  assert.deepEqual(calls, ["PATCH"]);
  assert.match(harness.body.textContent, /Pi Web disconnected/);
  assert.equal(harness.reloads(), 0);
});

test("the restart button reuses PUI styling, sits below the update card, and reloads after Pi Web comes back", async () => {
  const calls = [];
  let stage = "up-old";
  const harness = appHarness(async (_url, options = {}) => {
    const method = options.method || "GET";
    calls.push(method);
    if (method === "PUT") { stage = "up-old-brief"; return response({ accepted: true }); }
    if (stage === "up-old-brief") { stage = "down"; return response({ currentVersion: "1.1.0", updateAvailable: false }); }
    if (stage === "down") { stage = "up-new"; throw new Error("connection refused"); }
    return response({ currentVersion: "1.1.0", updateAvailable: false });
  });
  await settle();
  const restart = harness.findRestart();
  assert.ok(restart, "restart button is always present");
  assert.match(restart.className, /pui-restart-button/);
  await restart.click();
  await settle();
  assert.ok(calls.includes("PUT"), "PUT restart request sent");
  assert.equal(harness.reloads(), 1, "page reloaded after Pi Web came back");
});

test("restart flow shows progress on the card and reloads on completion", async () => {
  let clicked = false;
  let restartingReads = 0;
  const harness = appHarness(async (_url, options = {}) => {
    const method = options.method || "GET";
    if (method === "PUT") { clicked = true; return response({ accepted: true }); }
    if (!clicked) return response({ currentVersion: "1.1.0", updateAvailable: false });
    if (restartingReads < 2) { restartingReads += 1; return response({ phase: "restarting", result: null }); }
    return response({ phase: "complete", result: "restarted" });
  });
  await settle();
  const restart = harness.findRestart();
  await restart.click();
  await settle();
  assert.match(harness.body.textContent, /Restarting Pi Web…/, "progress is visible while the restart runs");
  assert.equal(harness.reloads(), 1, "reload after success restores a fresh, active button");
});

test("restart flow reloads after another client consumes the completed restart status", async () => {
  let clicked = false;
  let restartingDelivered = false;
  const harness = appHarness(async (_url, options = {}) => {
    const method = options.method || "GET";
    if (method === "PUT") { clicked = true; return response({ accepted: true }); }
    if (!clicked) return response({ currentVersion: "1.1.0", updateAvailable: false });
    if (!restartingDelivered) {
      restartingDelivered = true;
      return response({ phase: "restarting", result: null });
    }
    // A different tab can consume the one-shot completed status before this
    // tab's next poll, leaving only an ordinary healthy discovery response.
    return response({ currentVersion: "1.1.0", updateAvailable: false });
  });
  await settle();
  await harness.findRestart().click();
  await settle(100);
  assert.equal(harness.reloads(), 1, "a healthy response after observed restart progress proves Pi Web returned");
});

test("restart flow reports failure and reactivates the button", async () => {
  let clicked = false;
  let phase = "restarting";
  const harness = appHarness(async (_url, options = {}) => {
    const method = options.method || "GET";
    if (method === "PUT") { clicked = true; return response({ accepted: true }); }
    if (!clicked) return response({ currentVersion: "1.1.0", updateAvailable: false });
    let status;
    if (phase === "restarting") { phase = "failed"; status = { phase: "restarting", result: null }; }
    else status = { phase: "failed", result: "failed", error: "Pi Web did not become healthy after restart" };
    return response(status);
  });
  await settle();
  const restart = harness.findRestart();
  await restart.click();
  await settle();
  assert.match(harness.body.textContent, /restart did not complete.*did not become healthy/i);
  assert.equal(restart.disabled, false, "button reactivated after a failed restart");
  assert.ok(harness.findClose(), "restart failure card can be dismissed");
});

test("a rejected restart request keeps the button usable and explains the conflict", async () => {
  const harness = appHarness(async (_url, options = {}) => {
    if ((options.method || "GET") === "PUT") return response({ error: "An update or restart is already in progress" }, false);
    return response({ currentVersion: "1.1.0", updateAvailable: false });
  });
  await settle();
  const restart = harness.findRestart();
  await restart.click();
  await settle();
  assert.match(harness.body.textContent, /already in progress/);
  assert.equal(restart.disabled, false, "button reactivated after a rejected restart");
  assert.equal(harness.reloads(), 0);
});

test("every integrated Pi Web launch refreshes catalogs before the server, but help does not", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-startup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  piWebFixture(root);
  const launcher = path.join(root, "bin", "pi-web.js");
  const original = fs.readFileSync(launcher, "utf8");
  applyIntegration({ repoRoot, piWebRoot: root });
  const events = [];
  const context = {
    port: "30141", hostname: "127.0.0.1",
    process: { argv: [], exit: () => { throw new Error("help exit"); } },
    require: (name) => {
      assert.equal(name, "../pui-model-refresh.cjs");
      return { refreshModels: (options) => { assert.equal(options.timeoutMs, 30000); events.push("refresh"); } };
    },
    startServer: () => events.push("server"),
  };
  const patched = fs.readFileSync(launcher, "utf8");
  vm.runInNewContext(patched, context);
  vm.runInNewContext(patched, { ...context });
  assert.deepEqual(events, ["refresh", "server", "refresh", "server"]);
  context.process.argv = ["--help"];
  assert.throws(() => vm.runInNewContext(patched, { ...context }), /help exit/);
  assert.equal(events.length, 4);
  const once = fs.readFileSync(launcher);
  applyIntegration({ repoRoot, piWebRoot: root });
  assert.deepEqual(fs.readFileSync(launcher), once);
  assert.equal(removeIntegration(root).action, "removed");
  assert.equal(fs.readFileSync(launcher, "utf8"), original);
  assert.equal(fs.existsSync(path.join(root, "pui-model-refresh.cjs")), false);
});

test("verified four-file integration migrates and modified startup artifacts are preserved", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-startup-migrate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  piWebFixture(root);
  applyIntegration({ repoRoot, piWebRoot: root });
  const launcher = path.join(root, "bin", "pi-web.js");
  const original = fs.readFileSync(`${launcher}.pui-update-original`);
  const manifestFile = path.join(root, ".pui-update-integration.json");
  const legacy = JSON.parse(fs.readFileSync(manifestFile));
  delete legacy.files["bin/pi-web.js"];
  delete legacy.files["pui-model-refresh.cjs"];
  const { identityHash, ...core } = legacy;
  legacy.identityHash = crypto.createHash("sha256").update(JSON.stringify(core)).digest("hex");
  fs.writeFileSync(manifestFile, JSON.stringify(legacy));
  fs.writeFileSync(launcher, original);
  fs.unlinkSync(`${launcher}.pui-update-original`);
  fs.unlinkSync(path.join(root, "pui-model-refresh.cjs"));
  assert.equal(verifyIntegration({ repoRoot, piWebRoot: root }).ok, false);
  applyIntegration({ repoRoot, piWebRoot: root });
  assert.equal(verifyIntegration({ repoRoot, piWebRoot: root }).ok, true);
  fs.appendFileSync(launcher, "// user change");
  const changed = fs.readFileSync(launcher);
  assert.throws(() => applyIntegration({ repoRoot, piWebRoot: root }), /Modified.*preserved/);
  assert.deepEqual(fs.readFileSync(launcher), changed);
  assert.equal(removeIntegration(root).action, "preserved");
});

test("startup write failure restores the pristine integration and every new artifact", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-startup-rollback-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  piWebFixture(root);
  const launcher = fs.readFileSync(path.join(root, "bin", "pi-web.js"));
  const previous = process.env.PUI_FAIL_INTEGRATION_AT;
  process.env.PUI_FAIL_INTEGRATION_AT = "startup";
  try { assert.throws(() => applyIntegration({ repoRoot, piWebRoot: root }), /Injected/); }
  finally { if (previous === undefined) delete process.env.PUI_FAIL_INTEGRATION_AT; else process.env.PUI_FAIL_INTEGRATION_AT = previous; }
  assert.deepEqual(fs.readFileSync(path.join(root, "bin", "pi-web.js")), launcher);
  for (const file of ["pui-model-refresh.cjs", "bin/pi-web.js.pui-update-original", ".pui-update-integration.json"]) assert.equal(fs.existsSync(path.join(root, file)), false);
});

test("reconciliation updates an older owned refresh sidecar without stacking launcher or index patches", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-startup-reconcile-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  piWebFixture(root);
  applyIntegration({ repoRoot, piWebRoot: root });
  const manifestFile = path.join(root, ".pui-update-integration.json");
  const sidecar = path.join(root, "pui-model-refresh.cjs");
  fs.writeFileSync(sidecar, "// previous certified sidecar");
  const manifest = JSON.parse(fs.readFileSync(manifestFile));
  manifest.files["pui-model-refresh.cjs"] = crypto.createHash("sha256").update(fs.readFileSync(sidecar)).digest("hex");
  const { identityHash, ...core } = manifest;
  manifest.identityHash = crypto.createHash("sha256").update(JSON.stringify(core)).digest("hex");
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  assert.equal(verifyIntegration({ repoRoot, piWebRoot: root }).reason, "startup-refresh-outdated");
  applyIntegration({ repoRoot, piWebRoot: root });
  assert.equal(verifyIntegration({ repoRoot, piWebRoot: root }).ok, true);
  assert.equal(fs.readFileSync(path.join(root, "bin", "pi-web.js"), "utf8").split("PUI_MODEL_REFRESH_V1").length, 2);
  assert.equal(fs.readFileSync(path.join(root, ".next/server/app/index.html"), "utf8").split('/pui-update.js?pui=').length, 2);
});

test("reconciliation replaces a certified older bridge and client even when Pi Web and startup refresh are unchanged", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-controls-upgrade-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  piWebFixture(root);
  const { identityHash, ...core } = applyIntegration({ repoRoot, piWebRoot: root });
  const manifestFile = path.join(root, ".pui-update-integration.json");
  const files = ["pui-update-bridge.cjs", "public/pui-update.js"];
  const originals = files.map((file) => core.files[file]);
  for (const file of files) {
    fs.writeFileSync(path.join(root, file), "// previous release");
    core.files[file] = crypto.createHash("sha256").update("// previous release").digest("hex");
  }
  fs.writeFileSync(manifestFile, JSON.stringify({
    ...core, identityHash: crypto.createHash("sha256").update(JSON.stringify(core)).digest("hex"),
  }));
  assert.equal(verifyIntegration({ repoRoot, piWebRoot: root }).ok, false);
  const updated = applyIntegration({ repoRoot, piWebRoot: root });
  assert.deepEqual(files.map((file) => updated.files[file]), originals);
  assert.equal(removeIntegration(root).action, "removed");
  assert.doesNotMatch(fs.readFileSync(path.join(root, ".next/server/app/index.html"), "utf8"), /pui-update\.js/);
});

test("Linux bridge enforces lock concurrency and origin checks on mutations", async (t) => {
  const { bridge, lockFile } = windowsBridge(t, "linux");
  const handlers = windowsHandlers(bridge, "linux");
  const request = (origin, site = "same-origin") => ({
    headers: new Headers({ host: "127.0.0.1:30141", ...(origin !== undefined && origin !== null ? { origin } : {}), ...(site ? { "sec-fetch-site": site } : {}) }),
    json: async () => ({ target: "1.0.5" }),
  });
  for (const method of ["POST", "PUT", "DELETE"]) {
    for (const origin of ["http://example.com", "null", "http://127.0.0.1:31111"]) {
      assert.equal((await handlers[method](request(origin))).status, 403, `${method} ${origin}`);
    }
    assert.equal((await handlers[method](request(null, "cross-site"))).status, 403, `${method} cross-site`);
  }
  assert.equal((await handlers.DELETE(request(null, null))).body.acknowledged, true);
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, id: "staging" }));
  assert.throws(() => bridge.restart(), /already in progress/);
  await assert.rejects(bridge.startUpdate("1.0.5"), /already in progress/);
  fs.unlinkSync(lockFile);
  assert.equal((await bridge.startUpdate("1.0.5")).accepted, true);
  assert.throws(() => bridge.restart(), /already in progress/);
  await assert.rejects(bridge.startUpdate("1.0.5"), /already in progress/);
});

test("verifyIntegration detects outdated PUI version query in index.html and outdated route.js", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-verify-drift-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  piWebFixture(root);
  const manifestFile = path.join(root, ".pui-update-integration.json");
  const indexFile = path.join(root, ".next", "server", "app", "index.html");
  const routeFile = path.join(root, ".next", "server", "app", "api", "app-update", "route.js");
  applyIntegration({ repoRoot, piWebRoot: root });
  assert.equal(verifyIntegration({ repoRoot, piWebRoot: root }).ok, true);

  const resign = () => {
    const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
    for (const name of Object.keys(manifest.files)) {
      manifest.files[name] = crypto.createHash("sha256").update(fs.readFileSync(path.join(root, name))).digest("hex");
    }
    const { identityHash, ...core } = manifest;
    manifest.identityHash = crypto.createHash("sha256").update(JSON.stringify(core)).digest("hex");
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  };

  // Simulate an older certified PUI version query string in index.html
  const currentIndex = fs.readFileSync(indexFile, "utf8");
  fs.writeFileSync(indexFile, currentIndex.replace(/\?pui=\d+\.\d+\.\d+/, "?pui=0.0.1"));
  resign();
  assert.deepEqual(verifyIntegration({ repoRoot, piWebRoot: root }), { ok: false, reason: "update-controls-outdated" });
  applyIntegration({ repoRoot, piWebRoot: root });
  assert.equal(verifyIntegration({ repoRoot, piWebRoot: root }).ok, true);

  // Simulate an older certified route.js body
  const currentRoute = fs.readFileSync(routeFile, "utf8");
  fs.writeFileSync(routeFile, currentRoute.replace("PUI_UPDATE_BRIDGE_V1", "PUI_UPDATE_BRIDGE_V0"));
  resign();
  assert.deepEqual(verifyIntegration({ repoRoot, piWebRoot: root }), { ok: false, reason: "update-controls-outdated" });
  applyIntegration({ repoRoot, piWebRoot: root });
  assert.equal(verifyIntegration({ repoRoot, piWebRoot: root }).ok, true);
});

test("non-OK POST /api/app-update renders a dismissable error modal", async () => {
  const harness = appHarness(async (_url, options = {}) => {
    if ((options.method || "GET") === "GET") return response({ currentVersion: "1.0.0", latestVersion: "1.1.0", updateAvailable: true });
    return response({ error: "Update already in progress" }, false);
  });
  await settle();
  await harness.startUpdate();
  await settle();
  const modal = harness.findModal();
  assert.ok(modal, "non-OK POST error renders in centered modal");
  assert.match(modal.textContent, /Update already in progress/);
  const close = harness.findButton("Close");
  assert.ok(close, "non-OK POST error modal must have a Close button");
  await close.click();
  assert.equal(harness.findModal(), null);
});

test("changed sidecars and launcher originals are preserved by apply and uninstall", (t) => {
  for (const artifact of ["pui-model-refresh.cjs", "bin/pi-web.js.pui-update-original"]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-startup-drift-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    piWebFixture(root);
    applyIntegration({ repoRoot, piWebRoot: root });
    const file = path.join(root, artifact);
    fs.appendFileSync(file, "// user customization");
    const before = fs.readFileSync(file);
    assert.equal(verifyIntegration({ repoRoot, piWebRoot: root }).ok, false);
    assert.throws(() => applyIntegration({ repoRoot, piWebRoot: root }), /Modified.*preserved/);
    assert.equal(removeIntegration(root).action, "preserved");
    assert.deepEqual(fs.readFileSync(file), before);
  }
});

test("Mac progress shows a blocked rollback without losing the active transaction", async () => {
  let blocked = true;
  const harness = appHarness(async () => response({
    id: "active", target: "1.1.0", phase: blocked ? "installing" : "complete",
    result: blocked ? null : "rolled-back", restored: "1.0.0",
    error: blocked ? "Rollback paused until Pi Web stops safely." : "Validation failed",
  }), { mac: true });
  await settle();
  const progress = harness.body.textContent;
  blocked = false;
  await settle();
  assert.match(progress, /Rollback paused until Pi Web stops safely/);
  assert.match(harness.body.textContent, /PUI v1\.0\.0 was restored/);
});

test("POST /api/app-update with action cancel succeeds during preparing/waiting, rejects installing/inactive, and enforces origin checks", async (t) => {
  const { bridge, extensionRoot, lockFile, statusFile, updater } = windowsBridge(t);
  const realUpdater = require(path.join(repoRoot, "lib", "pui-updater.js"));
  const gateDir = fs.mkdtempSync(path.join(os.tmpdir(), "pui-bridge-cancel-"));
  t.after(() => fs.rmSync(gateDir, { recursive: true, force: true }));
  updater.cancelGateFile = (id) => {
    realUpdater.cancelGateFile(id);
    return path.join(gateDir, `pui-update-cancel-${id}.gate`);
  };
  updater.requestCancel = (id) => {
    const gateFile = updater.cancelGateFile(id);
    try {
      fs.writeFileSync(gateFile, "cancel", { flag: "wx" });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const state = fs.readFileSync(gateFile, "utf8").trim();
      if (state !== "cancel") throw new Error("Update can no longer be cancelled");
    }
    return { cancelled: true, gateFile };
  };
  const handlers = windowsHandlers(bridge);
  const postReq = (body, origin = "http://127.0.0.1:30141", site = "same-origin") => ({
    headers: new Headers({
      host: "127.0.0.1:30141",
      ...(origin !== null ? { origin } : {}),
      ...(site !== null ? { "sec-fetch-site": site } : {}),
    }),
    json: async () => body,
  });

  // Cross-origin cancel is rejected with 403
  assert.equal((await handlers.POST(postReq({ action: "cancel" }, "http://example.com"))).status, 403);
  assert.equal((await handlers.POST(postReq({ action: "cancel" }, null, "cross-site"))).status, 403);

  // No active update -> 409
  const noActive = await handlers.POST(postReq({ action: "cancel" }));
  assert.equal(noActive.status, 409);

  // Preparing phase -> 202 and idempotent second call
  const prepId = "tx-prep-1";
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, id: prepId }));
  fs.writeFileSync(statusFile, JSON.stringify({ id: prepId, target: "1.0.5", phase: "preparing", result: null, cancellable: true }));
  const prepRes = await handlers.POST(postReq({ action: "cancel" }));
  assert.equal(prepRes.status, 202);
  assert.deepEqual(prepRes.body, { accepted: true, cancelled: true, id: prepId, target: "1.0.5" });
  assert.equal(fs.readFileSync(updater.cancelGateFile(prepId), "utf8"), "cancel");
  const prepIdempotent = await handlers.POST(postReq({ action: "cancel" }));
  assert.equal(prepIdempotent.status, 202);
  assert.deepEqual(prepIdempotent.body, { accepted: true, cancelled: true, id: prepId, target: "1.0.5" });

  // Waiting phase -> 202
  const waitId = "tx-wait-1";
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, id: waitId }));
  fs.writeFileSync(statusFile, JSON.stringify({ id: waitId, target: "1.0.5", phase: "waiting", result: null, cancellable: true }));
  const waitRes = await handlers.POST(postReq({ action: "cancel" }));
  assert.equal(waitRes.status, 202);
  assert.deepEqual(waitRes.body, { accepted: true, cancelled: true, id: waitId, target: "1.0.5" });
  assert.equal(fs.readFileSync(updater.cancelGateFile(waitId), "utf8"), "cancel");

  // Waiting phase where commit already won the gate race -> 409
  const commitId = "tx-commit-race-1";
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, id: commitId }));
  fs.writeFileSync(statusFile, JSON.stringify({ id: commitId, target: "1.0.5", phase: "waiting", result: null, cancellable: true }));
  fs.writeFileSync(updater.cancelGateFile(commitId), "commit");
  const commitRace = await handlers.POST(postReq({ action: "cancel" }));
  assert.equal(commitRace.status, 409);
  assert.match(commitRace.body.error, /can no longer be cancelled/i);

  // Installing phase -> 409
  const instId = "tx-inst-1";
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, id: instId }));
  fs.writeFileSync(statusFile, JSON.stringify({ id: instId, target: "1.0.5", phase: "installing", result: null, cancellable: false }));
  const instRes = await handlers.POST(postReq({ action: "cancel" }));
  assert.equal(instRes.status, 409);
  assert.match(instRes.body.error, /can no longer be cancelled/i);

  // Terminal status -> 409
  fs.writeFileSync(statusFile, JSON.stringify({ id: instId, target: "1.0.5", phase: "complete", result: "success" }));
  const doneRes = await handlers.POST(postReq({ action: "cancel" }));
  assert.equal(doneRes.status, 409);

  // Start update still works on POST { target }
  fs.unlinkSync(lockFile);
  fs.unlinkSync(statusFile);
  const startRes = await handlers.POST(postReq({ target: "1.0.5" }));
  assert.equal(startRes.status, 202);
  assert.equal(startRes.body.accepted, true);
  assert.equal(startRes.body.target, "1.0.5");

  // Drifted installed identity rejects cancel
  fs.appendFileSync(path.join(extensionRoot, "updater.js"), "\n// drift");
  const driftRes = await handlers.POST(postReq({ action: "cancel" }));
  assert.equal(driftRes.status, 409);
  assert.match(driftRes.body.error, /hash mismatch/i);
});

test("download button passive click runs checking animation, shows transient up-to-date feedback, and returns to passive", async () => {
  let resolveCheck;
  let calls = 0;
  const harness = appHarness(async () => {
    calls += 1;
    if (calls === 1) return response({ currentVersion: "1.8.2", updateAvailable: false });
    await new Promise((resolve) => { resolveCheck = resolve; });
    return response({ currentVersion: "1.8.2", updateAvailable: false });
  }, { windows: true, holdTimers: true });
  await settle();

  const download = harness.findDownload();
  const hoverTip = harness.findFirst((n) => /\bpui-hover-tip\b/.test(n.className || "") && n.parent === download.parent);
  const statusTip = harness.findFirst((n) => /\bpui-slim-tooltip\b/.test(n.className || "") && !/\bhas-close\b/.test(n.className || "") && !/\bpui-hover-tip\b/.test(n.className || "") && n.parent === download.parent);

  // Passive state
  assert.doesNotMatch(download.className, /\bis-available\b|\bis-checking\b/);
  assert.match(download.innerHTML, /M8 2\.5v7\.75/);
  assert.equal(download["aria-label"], "Check updates");
  assert.equal(hoverTip.textContent, "Check updates");
  assert.equal(hoverTip.style.display, "");
  assert.equal(statusTip.style.display, "none");

  // Click passive button -> checking state
  download.click();
  await settle(2);
  assert.match(download.className, /\bis-checking\b/);
  assert.match(download.innerHTML, /class="pui-spin"/);
  assert.equal(statusTip.style.display, "");
  assert.equal(statusTip.textContent, "Checking updates…");
  assert.equal(hoverTip.style.display, "none", "hover tooltip hidden while checking tooltip is shown");

  // Resolve check with no update -> transient up-to-date state
  resolveCheck();
  await settle();
  assert.doesNotMatch(download.className, /\bis-checking\b|\bis-available\b/);
  assert.match(download.innerHTML, /M5\.6 8\.2l1\.6 1\.6 3\.3-3\.5/, "check-circle SVG shown for up to date");
  assert.equal(statusTip.style.display, "");
  assert.equal(statusTip.textContent, "Up to date");
  assert.equal(hoverTip.style.display, "none", "hover tooltip hidden while up-to-date tooltip is shown");

  // Flush 2.5s timer -> back to passive
  harness.flushTimers();
  assert.match(download.innerHTML, /M8 2\.5v7\.75/, "returns to download SVG");
  assert.equal(statusTip.style.display, "none");
  assert.equal(hoverTip.style.display, "");
  assert.equal(hoverTip.textContent, "Check updates");
});

test("update found turns button blue with persistent dismissable tooltip and opens centered confirm modal", async () => {
  const harness = appHarness(async () => response({
    currentVersion: "1.8.2",
    latestVersion: "1.9.0",
    updateAvailable: true,
  }), { windows: true });
  await settle();

  const download = harness.findDownload();
  const persistentTip = harness.findFirst((n) => /\bhas-close\b/.test(n.className || "") && n.parent === download.parent);
  const hoverTip = harness.findFirst((n) => /\bpui-hover-tip\b/.test(n.className || "") && n.parent === download.parent);

  assert.match(download.className, /\bis-available\b/, "button turns blue when update found");
  assert.equal(persistentTip.style.display, "", "persistent tooltip is visible");
  assert.equal(harness.findTooltipTrigger().textContent, "Update to v1.9.0");
  assert.equal(hoverTip.style.display, "none", "hover tooltip hidden while persistent tooltip is visible");

  // Dismiss persistent tooltip via X: button stays blue, hover tooltip enabled with "Update to v1.9.0"
  await harness.findTooltipClose().click();
  assert.equal(persistentTip.style.display, "none");
  assert.match(download.className, /\bis-available\b/, "button stays blue after dismissing tooltip");
  assert.equal(hoverTip.style.display, "");
  assert.equal(hoverTip.textContent, "Update to v1.9.0");

  // Clicking blue button opens centered confirm modal over backdrop
  await download.click();
  const backdrop = harness.findModalBackdrop();
  const modal = harness.findModal();
  assert.ok(backdrop, "modal backdrop exists");
  assert.ok(modal, "modal dialog exists");
  assert.equal(modal["aria-modal"], "true");
  assert.equal(harness.findCard(), null, "old bottom-right card is not rendered");
  assert.match(modal.textContent, /Update PUI to v1\.9\.0/);
  assert.match(modal.textContent, /Current version: v1\.8\.2/);
  assert.match(modal.textContent, /PUI will download the release, wait for active sessions to finish, install the update, and restart automatically\./);

  // Cancel closes modal and keeps button blue
  await harness.findButton("Cancel").click();
  assert.equal(harness.findModal(), null);
  assert.match(download.className, /\bis-available\b/);

  // Reopen and close via header X also keeps button blue
  await download.click();
  assert.ok(harness.findModal());
  await harness.findModalClose().click();
  assert.equal(harness.findModal(), null);
  assert.match(download.className, /\bis-available\b/);

  // Reopen and Skip saves SKIP_KEY and returns button to passive
  await download.click();
  await harness.findButton("Skip v1.9.0").click();
  assert.equal(harness.findModal(), null);
  assert.equal(harness.storage.get("pui.skippedVersion"), "1.9.0");
  assert.doesNotMatch(download.className, /\bis-available\b/);
  assert.equal(hoverTip.textContent, "Check updates");
});

test("progress modal renders 4-stage checklist and stage-aware Cancel button across cancellable and locked phases", async () => {
  const postBodies = [];
  let phase = "preparing";
  let cancellable = true;
  let result = null;
  let cancelled = false;
  let cancelStatusOk = true;
  let getCount = 0;

  const harness = appHarness(async (_url, options = {}) => {
    const method = options.method || "GET";
    if (method === "POST") {
      const body = JSON.parse(options.body);
      postBodies.push(body);
      if (body.action === "cancel") {
        if (!cancelStatusOk) return response({ error: "Update can no longer be cancelled" }, false);
        return response({ accepted: true, cancelled: true });
      }
      return response({ accepted: true });
    }
    if (method === "DELETE") return response({ acknowledged: true });
    getCount += 1;
    if (getCount === 1) return response({ currentVersion: "1.8.2", latestVersion: "1.9.0", updateAvailable: true });
    return response({ id: "tx-1", currentVersion: "1.8.2", target: "1.9.0", phase, result, cancellable, cancelled });
  }, { windows: true });

  await settle();
  await harness.openConfirm();
  harness.findButton("Update now").click();
  await settle(3);

  // Preparing: Step 1 of 4, 20%, Cancel enabled, no right-side badges
  let modal = harness.findModal();
  assert.ok(modal);
  assert.match(modal.textContent, /Updating PUI to v1\.9\.0/);
  assert.match(modal.textContent, /Step 1 of 4/);
  assert.match(modal.textContent, /20%/);
  for (const label of ["Preparing update", "Waiting for active sessions", "Installing update", "Verifying update"]) {
    assert.ok(modal.textContent.includes(label), `checklist includes ${label}`);
  }
  assert.doesNotMatch(modal.textContent, /Restarting PUI/);
  assert.doesNotMatch(modal.textContent, /\bCancellable\b|\bLocked\b/);
  assert.match(modal.textContent, /You can cancel before installation starts\./);
  assert.equal(harness.findButton("Cancel").disabled, false);

  // Waiting: Step 2 of 4, 40%, Cancel still enabled
  phase = "waiting";
  await settle(3);
  modal = harness.findModal();
  assert.match(modal.textContent, /Step 2 of 4/);
  assert.match(modal.textContent, /40%/);
  assert.equal(harness.findButton("Cancel").disabled, false);

  // Clicking Cancel sends POST { action: "cancel" }, shows disabled "Cancelling…", then transitions to "Update cancelled"
  const cancelPromise = harness.findButton("Cancel").click();
  assert.equal(harness.findButton("Cancelling…").disabled, true);
  await cancelPromise;
  assert.deepEqual(postBodies, [{ target: "1.9.0" }, { action: "cancel" }]);

  phase = "failed";
  result = "aborted";
  cancelled = true;
  await settle(3);
  modal = harness.findModal();
  assert.match(modal.textContent, /Update cancelled/);
  assert.match(modal.textContent, /No changes were made\. PUI v1\.8\.2 is still installed\./);
  await harness.findButton("Close").click();
  assert.equal(harness.findModal(), null);

  // Verify locked phases (installing, verifying, restoring) disable Cancel
  for (const lockedPhase of ["installing", "verifying", "restoring"]) {
    let finishLocked = false;
    const lockedHarness = appHarness(async () => {
      if (!finishLocked) {
        return response({ id: `tx-${lockedPhase}`, currentVersion: "1.8.2", target: "1.9.0", phase: lockedPhase, result: null, cancellable: false });
      }
      return response({ id: `tx-${lockedPhase}`, currentVersion: "1.8.2", target: "1.9.0", phase: "complete", result: "success" });
    }, { windows: true });
    await settle(3);
    const lockedModal = lockedHarness.findModal();
    assert.ok(lockedModal, `${lockedPhase} opens centered modal`);
    const cancelBtn = lockedHarness.findButton("Cancel");
    assert.ok(cancelBtn, `Cancel button must be rendered during ${lockedPhase}`);
    assert.equal(cancelBtn.disabled, true, `Cancel must be disabled during ${lockedPhase}`);
    assert.match(lockedModal.textContent, /Installation has started\. Cancel is unavailable\./);
    if (lockedPhase === "restoring") {
      assert.match(lockedModal.textContent, /Restoring previous version…/);
    }
    finishLocked = true;
    await settle(4);
    assert.match(lockedHarness.findModal().textContent, /PUI v1\.9\.0 installed/);
  }
});

test("progress modal stays monotonically on Step 3 of 4 across mid-install restart without jumping backward", async () => {
  let state = "discovery";
  const harness = appHarness(async (_url, options = {}) => {
    if (options.method === "POST") {
      state = "installing-before-restart";
      return response({ accepted: true });
    }
    if (state === "discovery") return response({ currentVersion: "1.8.2", latestVersion: "1.9.0", updateAvailable: true });
    if (state === "installing-before-restart" || state === "installing-after-restart") {
      return response({ id: "tx-mono", currentVersion: "1.8.2", target: "1.9.0", phase: "installing", result: null, cancellable: false });
    }
    if (state === "unreachable") {
      throw new Error("connect ECONNREFUSED 127.0.0.1:30141");
    }
    if (state === "verifying") {
      return response({ id: "tx-mono", currentVersion: "1.9.0", target: "1.9.0", phase: "verifying", result: null, cancellable: false });
    }
    return response({ id: "tx-mono", currentVersion: "1.9.0", target: "1.9.0", phase: "complete", result: "success" });
  }, { windows: true });

  await settle();
  await harness.openConfirm();
  harness.findButton("Update now").click();
  await settle(3);

  // Installing before restart: Step 3 of 4 (75%)
  let modal = harness.findModal();
  assert.match(modal.textContent, /Step 3 of 4/);
  assert.match(modal.textContent, /75%/);
  assert.match(modal.textContent, /Installing update\. Keep PUI open until it finishes\./);
  assert.equal(harness.findButton("Cancel").disabled, true);

  // Backend goes unreachable mid-install: stays on Step 3 of 4 (75%) with restarting subtitle
  state = "unreachable";
  await settle(3);
  modal = harness.findModal();
  assert.match(modal.textContent, /Step 3 of 4/);
  assert.match(modal.textContent, /75%/);
  assert.match(modal.textContent, /Installing update\. PUI is restarting…/);
  assert.equal(harness.findButton("Cancel").disabled, true);

  // Backend returns still in installing: stays smoothly on Step 3 of 4 (75%) with normal installing subtitle
  state = "installing-after-restart";
  await settle(3);
  modal = harness.findModal();
  assert.match(modal.textContent, /Step 3 of 4/);
  assert.match(modal.textContent, /75%/);
  assert.match(modal.textContent, /Installing update\. Keep PUI open until it finishes\./);

  // Advances to verifying: Step 4 of 4 (95%)
  state = "verifying";
  await settle(3);
  modal = harness.findModal();
  assert.match(modal.textContent, /Step 4 of 4/);
  assert.match(modal.textContent, /95%/);
  assert.match(modal.textContent, /Verifying update…/);

  // Complete
  state = "done";
  await settle(3);
  assert.match(harness.findModal().textContent, /PUI v1\.9\.0 installed/);
});

test("hourly periodic check surfaces newly available updates and preserves tooltip dismissal per version", async () => {
  let latest = null;
  let getCount = 0;
  const harness = appHarness(async () => {
    getCount += 1;
    if (!latest) return response({ currentVersion: "1.8.2", updateAvailable: false });
    return response({ currentVersion: "1.8.2", latestVersion: latest, updateAvailable: true });
  }, { windows: true });

  await settle();
  assert.equal(getCount, 1, "startup check ran once");
  assert.equal(harness.intervals.size, 1, "one periodic interval is scheduled");
  assert.equal([...harness.intervals.values()][0].delay, 3600000, "periodic check runs every 1 hour");

  const download = harness.findDownload();
  const persistentTip = harness.findFirst((n) => /\bhas-close\b/.test(n.className || "") && n.parent === download.parent);
  assert.doesNotMatch(download.className, /\bis-available\b/);
  assert.equal(persistentTip.style.display, "none");

  // Hourly tick discovers v1.9.0 -> blue button + persistent tooltip
  latest = "1.9.0";
  harness.triggerIntervals();
  await settle();
  assert.equal(getCount, 2);
  assert.match(download.className, /\bis-available\b/);
  assert.equal(persistentTip.style.display, "");
  assert.equal(harness.findTooltipTrigger().textContent, "Update to v1.9.0");

  // User dismisses tooltip for v1.9.0
  await harness.findTooltipClose().click();
  assert.equal(persistentTip.style.display, "none");

  // Next hourly tick still sees v1.9.0 -> tooltip stays dismissed
  harness.triggerIntervals();
  await settle();
  assert.equal(getCount, 3);
  assert.match(download.className, /\bis-available\b/);
  assert.equal(persistentTip.style.display, "none", "dismissed tooltip must not reopen for the same version");

  // Next hourly tick discovers newer v1.10.0 -> tooltip reopens for v1.10.0
  latest = "1.10.0";
  harness.triggerIntervals();
  await settle();
  assert.equal(getCount, 4);
  assert.match(download.className, /\bis-available\b/);
  assert.equal(persistentTip.style.display, "", "tooltip reopens when a newer version is discovered");
  assert.equal(harness.findTooltipTrigger().textContent, "Update to v1.10.0");
});

test("hourly periodic check skips firing while a modal, manual check, restart, or quit check is active", async () => {
  let getCount = 0;
  let resolveManualCheck = null;
  let resolveQuitChallenge = null;
  let mode = "idle";

  const harness = appHarness(async (_url, options = {}) => {
    const method = options.method || "GET";
    if (method === "PATCH") {
      await new Promise((resolve) => { resolveQuitChallenge = resolve; });
      return response({ requiresConfirmation: true });
    }
    getCount += 1;
    if (mode === "hold-manual") {
      await new Promise((resolve) => { resolveManualCheck = resolve; });
      return response({ currentVersion: "1.8.2", updateAvailable: false });
    }
    return response({ currentVersion: "1.8.2", latestVersion: "1.9.0", updateAvailable: true });
  }, { windows: true, confirm: () => false });

  await settle();
  assert.equal(getCount, 1);

  // 1. Skip while confirm modal is open
  await harness.openConfirm();
  assert.ok(harness.findModal());
  harness.triggerIntervals();
  await settle();
  assert.equal(getCount, 1, "hourly check skips while modal is open");
  await harness.findButton("Cancel").click();

  // 2. Skip while quitCheck is active (also disables buttons)
  const quitting = harness.findQuit().click();
  await settle(2);
  harness.triggerIntervals();
  await settle();
  assert.equal(getCount, 1, "hourly check skips while quitCheck is active");
  resolveQuitChallenge();
  await quitting;

  // 3. Skip while manual check is in progress
  await harness.openConfirm();
  await harness.findButton("Skip v1.9.0").click();
  mode = "hold-manual";
  harness.findDownload().click();
  await settle(2);
  assert.equal(getCount, 2, "manual check started");
  harness.triggerIntervals();
  await settle();
  assert.equal(getCount, 2, "hourly check skips while manual check is in progress");
  resolveManualCheck();
  await settle();

  // 4. Fires again once idle
  mode = "idle";
  harness.triggerIntervals();
  await settle();
  assert.equal(getCount, 3, "hourly check resumes once idle");
});

test("manual update check superseded by a concurrent Restart failure recovers from checking state", async () => {
  let resolveManualCheck;
  let getCount = 0;
  const harness = appHarness(async (_url, options = {}) => {
    if (options.method === "PUT") {
      return response({ error: "restart failed", failureId: "r-1" }, false);
    }
    if (options.method === "DELETE") {
      return response({ acknowledged: true });
    }
    getCount += 1;
    if (getCount === 1) return response({ currentVersion: "1.8.2", updateAvailable: false });
    if (getCount === 2) {
      await new Promise((resolve) => { resolveManualCheck = resolve; });
      return response({ currentVersion: "1.8.2", updateAvailable: false });
    }
    return response({ currentVersion: "1.8.2", latestVersion: "1.9.0", updateAvailable: true });
  }, { windows: true });

  await settle();
  const download = harness.findDownload();
  // Start manual check -> enters checking spinner
  download.click();
  await settle(2);
  assert.match(download.className, /\bis-checking\b/);

  // Concurrent Restart fails and supersedes the manual check
  await harness.findRestart().click();
  assert.doesNotMatch(download.className, /\bis-checking\b/, "checking state clears when superseded");
  assert.equal(download.disabled, false);

  // Late resolution of superseded manual check must not re-enter checking or freeze button
  resolveManualCheck();
  await settle();
  assert.doesNotMatch(download.className, /\bis-checking\b/);
  assert.match(download.innerHTML, /M8 2\.5v7\.75/);

  // Clicking Download again works normally and discovers the update
  await download.click();
  await settle();
  assert.match(download.className, /\bis-available\b/);
  assert.equal(harness.findTooltipTrigger().textContent, "Update to v1.9.0");
});

test("a 409 cancel race transitions the progress modal cleanly to non-cancellable state", async () => {
  let stage = "waiting";
  const harness = appHarness(async (_url, options = {}) => {
    if (options.method === "POST") {
      const body = JSON.parse(options.body);
      if (body.action === "cancel") return response({ error: "Update can no longer be cancelled" }, false);
      return response({ accepted: true });
    }
    if (stage === "done") return response({ id: "tx-race", target: "1.9.0", phase: "complete", result: "success" });
    return response({ id: "tx-race", target: "1.9.0", phase: stage, result: null, cancellable: stage === "waiting" });
  }, { windows: true });

  await settle(2);
  assert.equal(harness.findButton("Cancel").disabled, false);
  await harness.findButton("Cancel").click();
  assert.equal(harness.findButton("Cancel").disabled, true, "409 locks Cancel immediately");
  assert.match(harness.findModal().textContent, /Installation has started\. Cancel is unavailable\./);
  stage = "done";
  await settle(4);
  assert.match(harness.findModal().textContent, /PUI v1\.9\.0 installed/);
});

test("recovery-required terminal status renders in centered modal with Close button", async () => {
  const harness = appHarness(async () => response({
    id: "tx-rec",
    target: "1.9.0",
    phase: "failed",
    result: "recovery-required",
    error: "backup missing",
  }), { windows: true });
  await settle();
  const modal = harness.findModal();
  assert.ok(modal);
  assert.equal(harness.findCard(), null);
  assert.match(modal.textContent, /Update failed and needs manual recovery: backup missing/);
  await harness.findButton("Close").click();
  assert.equal(harness.findModal(), null);
});
