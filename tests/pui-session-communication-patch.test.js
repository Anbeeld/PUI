const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const vm = require("node:vm");

const repoRoot = path.resolve(__dirname, "..");

// The guard CLI resolves the updater's transaction files through os.tmpdir(),
// which prefers TMPDIR on POSIX and TEMP/TMP on Windows. Override all three so
// the fixture directory is the one the CLI actually reads.
const temporaryEnv = (temp) => ({ ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp });

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-session-communication-patch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, ".next", "server", "chunks"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@agegr/pi-web", version: "0.22.2" }));
  fs.writeFileSync(path.join(root, ".next", "server", "chunks", "6429.js"), 'prefix;class Y{route(a,E){let r=this.mcpHost&&!this.inner.isStreaming?(0,E.Ai)("string"==typeof a.message?a.message:"",this.extensionCommandCandidates()):"none";return r}constructor(a){this.sessionId=a;this._alive=!0;this.pendingPromptCount=0;this.manualCompactionWork=new Set;this.shellRunning=false;this.inner={isStreaming:!1,isCompacting:!1,isBashRunning:!1}}isRunning(){return this._alive&&(this.pendingPromptCount>0||this.inner.isStreaming||this.inner.isCompacting||this.manualCompactionWork.size>0||this.shellRunning)}}globalThis.__puiTestSession=Y;var e=c(75430),f=c(55511),g=c(29021),h=c(49507),i=c(18904),j=c(28994),k=c(53303),l=c(40402),m=c(58864);function L(){return globalThis.__piSessions}function U(a){return L().get(a)}function Z(a={}){return []}async function ah(a,b,c,d={}){return{session:L().get(a),realSessionId:a}}d()}catch(a){d(a)}})},57815:suffix');
  return root;
}

test("only model-producing goal commands upgrade skipped MCP preparation to wait", (t) => {
  const { patchText } = require("../lib/pui-session-communication-patch.js");
  const source = fs.readFileSync(path.join(fixture(t), ".next/server/chunks/6429.js"), "utf8");
  const context = {};
  vm.runInNewContext(patchText(source).text.match(/class Y\{.*?globalThis\.__puiTestSession=Y;/s)[0], context);
  const session = new context.__puiTestSession("goal");
  session.extensionCommandCandidates = () => [];
  const route = (message, mode = "none") => session.route({ message }, { Ai: () => mode });
  assert.equal(route("/goal start", "wait"), "none");
  session.mcpHost = {};
  for (const message of ["/goal start", "/goal --tokens 300 task", "/goal edit new\ntask", "/goal resume ", "/goal statuscheck"]) {
    assert.equal(route(message), "wait", message);
  }
  for (const message of ["/goal", "/goal   ", "/goal status", "/goal pause", "/goal stop", "/goal clear", "/goal edit", "/goal resume extra", "/goals task", "/other", null]) {
    assert.equal(route(message), "none", message);
  }
  assert.equal(route("/goal status", "wait"), "wait");
  assert.equal(route("/mcp", "register"), "register");
  session.inner.isStreaming = true;
  assert.equal(route("/goal start", "wait"), "none");
  assert.equal(patchText(source.replace("E.Ai", "E.other")).reason, "anchor-missing");
});

test("patched Pi Web sessions stay active only while their own background tasks run", (t) => {
  const root = fixture(t);
  const { patchText, BACKGROUND_ACTIVITY_SYMBOL } = require("../lib/pui-session-communication-patch.js");
  const original = fs.readFileSync(path.join(root, ".next", "server", "chunks", "6429.js"), "utf8");
  const transformed = patchText(original);
  assert.equal(transformed.ok, true);
  const runtime = transformed.text.match(/class Y\{.*?globalThis\.__puiTestSession=Y;/s)?.[0];
  assert.ok(runtime, "session fixture remains executable after patching");
  const context = { globalThis: {} };
  vm.runInNewContext(runtime, context);
  const Session = context.globalThis.__puiTestSession;
  const first = new Session("session-a");
  const second = new Session("session-b");
  first.manualCompactionWork.add("pending");
  assert.equal(first.isRunning(), true);
  first.manualCompactionWork.clear();
  first.shellRunning = true;
  assert.equal(first.isRunning(), true);
  first.shellRunning = false;
  assert.equal(first.isRunning(), false);
  context.globalThis[Symbol.for(BACKGROUND_ACTIVITY_SYMBOL)] = new Map([
    ["session-a", () => true],
    ["session-b", () => false],
  ]);
  assert.equal(first.isRunning(), true);
  assert.equal(second.isRunning(), false);
  context.globalThis[Symbol.for(BACKGROUND_ACTIVITY_SYMBOL)].set("session-a", () => false);
  assert.equal(first.isRunning(), false);
});

test("patch installs a versioned broker sidecar and exact owned transform", (t) => {
  const root = fixture(t);
  const patch = require("../lib/pui-session-communication-patch.js");
  assert.equal(patch.apply(repoRoot, root).ok, true);
  assert.equal(patch.verify(repoRoot, root).ok, true);
  assert.match(fs.readFileSync(path.join(root, ".next", "server", "chunks", "6429.js"), "utf8"), /pui-session-communication:broker-v4/);
  assert.equal(fs.readFileSync(path.join(root, ".next", "server", "pui-session-broker.cjs"), "utf8"), fs.readFileSync(path.join(repoRoot, "assets", "pui-session-broker.cjs"), "utf8"));
});

test("apply migrates an intact prior broker patch to the idle-aware revision", (t) => {
  const root = fixture(t);
  const patch = require("../lib/pui-session-communication-patch.js");
  const chunk = path.join(root, ".next", "server", "chunks", "6429.js");
  const backup = `${chunk}.pui-session-original`;
  const sidecarFile = path.join(root, ".next", "server", "pui-session-broker.cjs");
  const manifestFile = path.join(root, ".next", "server", ".pui-session-communication.json");
  const original = fs.readFileSync(chunk, "utf8");
  const endToken = "d()}catch(a){d(a)}})},57815:";
  const end = original.indexOf(endToken, original.indexOf("async function ah(a,b,c,d={}){"));
  const legacyInjection = '/* pui-session-communication:broker-v1 */require("../pui-session-broker.cjs").install({SessionManager:e.SessionManager,getSession:I,startSession:P,listActive:K,pathExists:h.existsSync,realpath:G,randomUUID:g.randomUUID,invalidate:n.mD});';
  const legacy = original.slice(0, end) + legacyInjection + original.slice(end);
  const sidecar = fs.readFileSync(path.join(repoRoot, "assets", "pui-session-broker.cjs"), "utf8");
  fs.writeFileSync(backup, original);
  fs.writeFileSync(chunk, legacy);
  fs.writeFileSync(sidecarFile, sidecar);
  fs.writeFileSync(manifestFile, JSON.stringify(patch.createManifest(original, legacy, sidecar)));

  assert.equal(patch.apply(repoRoot, root).action, "updated");
  assert.equal(patch.verify(repoRoot, root).ok, true);
  assert.match(fs.readFileSync(chunk, "utf8"), /pui-session-communication:broker-v4/);
});

test("patch is idempotent, detects drift, and only restores intact ownership", (t) => {
  const root = fixture(t);
  const patch = require("../lib/pui-session-communication-patch.js");
  const original = fs.readFileSync(path.join(root, ".next", "server", "chunks", "6429.js"), "utf8");
  patch.apply(repoRoot, root);
  assert.equal(patch.apply(repoRoot, root).action, "already-patched");
  fs.appendFileSync(path.join(root, ".next", "server", "chunks", "6429.js"), "drift");
  assert.equal(patch.verify(repoRoot, root).reason, "installed-drift");
  assert.equal(patch.remove(root).action, "preserved");
  assert.notEqual(fs.readFileSync(path.join(root, ".next", "server", "chunks", "6429.js"), "utf8"), original);
});

test("remove restores the original chunk and removes only owned sidecars", (t) => {
  const root = fixture(t);
  const patch = require("../lib/pui-session-communication-patch.js");
  const chunk = path.join(root, ".next", "server", "chunks", "6429.js");
  const original = fs.readFileSync(chunk, "utf8");
  patch.apply(repoRoot, root);
  assert.equal(patch.remove(root).action, "restored");
  assert.equal(fs.readFileSync(chunk, "utf8"), original);
  assert.equal(fs.existsSync(path.join(root, ".next", "server", "pui-session-broker.cjs")), false);
});

test("snapshot restores all broker patch artifacts", (t) => {
  const root = fixture(t);
  const patch = require("../lib/pui-session-communication-patch.js");
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "pui-session-communication-snapshot-"));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  patch.apply(repoRoot, root);
  assert.equal(patch.snapshot(state, root).ok, true);
  patch.remove(root);
  assert.equal(patch.restoreSnapshot(state, root).ok, true);
  assert.equal(patch.verify(repoRoot, root).ok, true);
});

test("snapshot restore preserves artifacts changed or deleted after the snapshot", (t) => {
  const root = fixture(t);
  const patch = require("../lib/pui-session-communication-patch.js");
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "pui-session-communication-drift-"));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  patch.apply(repoRoot, root);
  assert.equal(patch.snapshot(state, root).ok, true);
  const chunk = path.join(root, ".next", "server", "chunks", "6429.js");
  fs.appendFileSync(chunk, "live-change");
  const sidecar = path.join(root, ".next", "server", "pui-session-broker.cjs");
  fs.unlinkSync(sidecar);
  assert.equal(patch.restoreSnapshot(state, root).ok, true);
  assert.match(fs.readFileSync(chunk, "utf8"), /live-change$/);
  assert.equal(fs.existsSync(sidecar), false);
});

test("a later invocation recovers an interrupted artifact transaction", (t) => {
  const root = fixture(t);
  const patch = require("../lib/pui-session-communication-patch.js");
  const chunk = path.join(root, ".next", "server", "chunks", "6429.js");
  const original = fs.readFileSync(chunk, "utf8");
  assert.equal(patch.beginArtifactTransaction(root).ok, true);
  fs.writeFileSync(chunk, "partial write");
  fs.writeFileSync(path.join(root, ".next", "server", "pui-session-broker.cjs"), "partial sidecar");

  assert.equal(patch.apply(repoRoot, root).ok, true);
  assert.equal(patch.verify(repoRoot, root).ok, true);
  assert.equal(fs.readFileSync(`${chunk}.pui-session-original`, "utf8"), original);
});

test("spawn-guard CLI distinguishes a direct update from a started guard", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-session-communication-guard-cli-"));
  const state = path.join(temp, "snapshot");
  fs.mkdirSync(state);
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [
    path.join(repoRoot, "lib", "pui-session-communication-patch.js"),
    "spawn-guard",
    state,
    "1.3.2",
    path.join(temp, "pi-web"),
  ], { encoding: "utf8", env: temporaryEnv(temp) });

  assert.equal(result.status, 75, result.stderr || result.stdout);
  assert.match(result.stdout, /"action":"not-needed"/);
  assert.equal(fs.existsSync(path.join(state, "guard-ready")), false);
});

test("spawn-guard CLI reports an existing transaction guard distinctly", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-session-communication-guard-cli-"));
  const state = path.join(temp, "snapshot");
  fs.mkdirSync(state);
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const id = `test-${process.pid}`;
  fs.writeFileSync(path.join(temp, "pui-update.lock"), JSON.stringify({ id, pid: process.pid }));
  fs.writeFileSync(path.join(temp, "pui-update-status.json"), JSON.stringify({ id, target: "1.3.2", step: "1.3.2" }));
  fs.writeFileSync(path.join(temp, "pui-session-communication-patch-guard.json"), JSON.stringify({ id, pid: process.pid }));
  const result = spawnSync(process.execPath, [
    path.join(repoRoot, "lib", "pui-session-communication-patch.js"),
    "spawn-guard",
    state,
    "1.3.2",
    path.join(temp, "pi-web"),
  ], { encoding: "utf8", env: temporaryEnv(temp) });

  assert.equal(result.status, 76, result.stderr || result.stdout);
  assert.match(result.stdout, /"action":"already-guarded"/);
});

test("spawn-guard does not collide with extension guard file and validates active transaction", async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-session-communication-guard-collision-"));
  const state = path.join(temp, "snapshot");
  const root = fixture(t);
  fs.mkdirSync(state);
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const id = `collision-${process.pid}`;
  const lockFile = path.join(temp, "pui-update.lock");
  const statusFile = path.join(temp, "pui-update-status.json");
  const patchGuardFile = path.join(temp, "pui-session-communication-patch-guard.json");
  const extGuardFile = path.join(temp, "pui-session-communication-guard.json");

  // Completed status, non-integer pid, or mismatched step must return not-needed (75).
  for (const [lock, status] of [
    [{ id, pid: process.pid }, { id, target: "1.3.2", step: "1.3.2", result: "success" }],
    [{ id, pid: String(process.pid) }, { id, target: "1.3.2", step: "1.3.2" }],
    [{ id, pid: process.pid }, { id, target: "1.3.2", step: "1.3.1" }],
  ]) {
    fs.writeFileSync(lockFile, JSON.stringify(lock));
    fs.writeFileSync(statusFile, JSON.stringify(status));
    const skipped = spawnSync(process.execPath, [
      path.join(repoRoot, "lib", "pui-session-communication-patch.js"),
      "spawn-guard", state, "1.3.2", root,
    ], { encoding: "utf8", env: temporaryEnv(temp) });
    assert.equal(skipped.status, 75, skipped.stderr || skipped.stdout);
  }

  // Extension guard file exists for the same transaction; patch guard must still start.
  fs.writeFileSync(lockFile, JSON.stringify({ id, pid: process.pid }));
  fs.writeFileSync(statusFile, JSON.stringify({ id, target: "1.3.2", step: "1.3.2", result: null }));
  fs.writeFileSync(extGuardFile, JSON.stringify({ id, pid: process.pid, stateDir: path.join(temp, "ext-snap") }));
  const started = spawnSync(process.execPath, [
    path.join(repoRoot, "lib", "pui-session-communication-patch.js"),
    "spawn-guard", state, "1.3.2", root,
  ], { encoding: "utf8", env: temporaryEnv(temp) });
  assert.equal(started.status, 0, started.stderr || started.stdout);
  assert.match(started.stdout, /"action":"guard-started"/);
  const owner = JSON.parse(fs.readFileSync(patchGuardFile, "utf8"));
  assert.equal(owner.id, id);
  assert.equal(owner.stateDir, path.resolve(state));
  assert.equal(Number.isInteger(owner.pid), true);

  for (let i = 0; i < 60 && !fs.existsSync(path.join(state, "guard-ready")); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(fs.existsSync(path.join(state, "guard-ready")), true);
  fs.writeFileSync(statusFile, JSON.stringify({ id, target: "1.3.2", step: "1.3.2", result: "success" }));
  for (let i = 0; i < 60 && (fs.existsSync(state) || fs.existsSync(patchGuardFile)); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(fs.existsSync(state), false);
  assert.equal(fs.existsSync(patchGuardFile), false);
  assert.equal(fs.existsSync(extGuardFile), true);
});

test("guardSnapshot validates initial status, honors grace period, and preserves snapshot on restore failure", (t) => {
  const patch = require("../lib/pui-session-communication-patch.js");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-session-communication-guard-unit-"));
  const root = fixture(t);
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const statusFile = path.join(temp, "status.json");
  const lockFile = path.join(temp, "lock.json");
  const ownerFile = path.join(temp, "guard.json");

  // Initial status mismatch must fail without writing guard-ready.
  const mismatchState = path.join(temp, "mismatch");
  fs.mkdirSync(mismatchState);
  fs.writeFileSync(statusFile, JSON.stringify({ id: "other", target: "1.3.2", result: null }));
  const mismatch = patch.guardSnapshot(mismatchState, root, "tx-1", { statusFile, lockFile, ownerFile, intervalMs: 20, graceMs: 100 });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, "guard-status-mismatch");
  assert.equal(fs.existsSync(path.join(mismatchState, "guard-ready")), false);

  // Restore failure must preserve stateDir and return ok: false.
  const brokenState = path.join(temp, "broken");
  fs.mkdirSync(brokenState);
  fs.writeFileSync(statusFile, JSON.stringify({ id: "tx-2", target: "1.3.2", result: "rolled-back" }));
  fs.writeFileSync(ownerFile, JSON.stringify({ id: "tx-2", pid: process.pid, stateDir: path.resolve(brokenState) }));
  const broken = patch.guardSnapshot(brokenState, root, "tx-2", { statusFile, lockFile, ownerFile, intervalMs: 20, graceMs: 50 });
  assert.equal(broken.ok, false);
  assert.equal(fs.existsSync(brokenState), true);

  // Grace period must not restore immediately on first missing lock poll.
  const graceState = path.join(temp, "grace");
  patch.apply(repoRoot, root);
  assert.equal(patch.snapshot(graceState, root).ok, true);
  fs.writeFileSync(statusFile, JSON.stringify({ id: "tx-3", target: "1.3.2", result: null }));
  fs.writeFileSync(ownerFile, JSON.stringify({ id: "tx-3", pid: process.pid, stateDir: path.resolve(graceState) }));
  const start = Date.now();
  const expired = patch.guardSnapshot(graceState, root, "tx-3", { statusFile, lockFile, ownerFile, intervalMs: 25, graceMs: 250 });
  const elapsed = Date.now() - start;
  assert.equal(expired.ok, true);
  assert.equal(expired.action, "restored");
  assert.ok(elapsed >= 200, `expected grace period wait >= 200ms, got ${elapsed}ms`);
  assert.equal(fs.existsSync(graceState), false);
  assert.equal(fs.existsSync(ownerFile), false);
});

test("patch rejects wrong package versions and changed anchors", (t) => {
  const root = fixture(t);
  const patch = require("../lib/pui-session-communication-patch.js");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@agegr/pi-web", version: "0.8.12" }));
  assert.equal(patch.apply(repoRoot, root).reason, "version-mismatch");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@agegr/pi-web", version: "0.22.2" }));
  fs.writeFileSync(path.join(root, ".next", "server", "chunks", "6429.js"), "changed");
  assert.equal(patch.apply(repoRoot, root).reason, "anchor-missing");
});
