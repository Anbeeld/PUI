const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const { verify, ensure, rebuildNodePty, backupNpmProject, nodePtyDir, piAgentNpmRoot, platformTag } =
  require("../lib/pui-native-check.js");

// Build a fake pi-agent npm root with a stub node-pty that either loads or fails.
function fakeRoot({ loadable = true, nested = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-native-"));
  const dir = nested
    ? path.join(root, "node_modules", "@99percentpeople", "pi-background-tasks", "node_modules", "node-pty")
    : path.join(root, "node_modules", "node-pty");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "pi-extensions", private: true }));
  if (nested) {
    const backgroundDir = path.join(root, "node_modules", "@99percentpeople", "pi-background-tasks");
    fs.writeFileSync(
      path.join(backgroundDir, "package.json"),
      JSON.stringify({ name: "@99percentpeople/pi-background-tasks", version: "2.2.0" }),
    );
  }
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "node-pty", version: "1.2.0-beta.14", main: "index.js" }),
  );
  fs.writeFileSync(
    path.join(dir, "index.js"),
    loadable
      ? "module.exports = { spawn: () => {} };\n"
      : "module.exports = require('./missing.node');\n",
  );
  return root;
}

test("verify reports ok when node-pty loads", () => {
  const root = fakeRoot({ loadable: true });
  const r = verify(root);
  assert.equal(r.ok, true);
  assert.equal(r.action, "loaded");
  assert.equal(r.platform, platformTag());
});

test("verify reports failure when node-pty cannot load", () => {
  const root = fakeRoot({ loadable: false });
  const r = verify(root);
  assert.equal(r.ok, false);
  assert.equal(typeof r.reason, "string");
  assert.equal(r.platform, platformTag());
});

test("verify follows a node-pty nested under background tasks", () => {
  const root = fakeRoot({ loadable: true, nested: true });
  assert.equal(
    nodePtyDir(root),
    fs.realpathSync(path.join(root, "node_modules", "@99percentpeople", "pi-background-tasks", "node_modules", "node-pty")),
  );
  assert.equal(verify(root).ok, true);
});

test("rebuildNodePty approves node-pty scripts and rebuilds the package", () => {
  const root = fakeRoot({ loadable: false });
  const calls = [];
  const runner = (command, args, options) => {
    calls.push({ command, args, options });
    return { status: 0, stdout: "", stderr: "" };
  };
  const r = rebuildNodePty(root, runner);
  assert.equal(r.ok, true);
  assert.equal(calls.length, 2);
  const npmArgs = (command) => {
    const npmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    if (process.platform === "win32" && fs.existsSync(npmCli)) return [npmCli, command, "node-pty", "--prefix", root];
    if (process.platform === "win32") return ["/d", "/s", "/c", "npm.cmd", command, "node-pty", "--prefix", root];
    return [command, "node-pty", "--prefix", root];
  };
  assert.deepEqual(calls[0].args, npmArgs("approve-scripts"));
  assert.deepEqual(calls[1].args, npmArgs("rebuild"));
  const expectedCommand = process.platform === "win32"
    ? (fs.existsSync(path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")) ? process.execPath : (process.env.ComSpec || "cmd.exe"))
    : "npm";
  assert.equal(calls[0].command, expectedCommand);
  assert.equal(calls[0].options.cwd, root);
  assert.equal(calls[1].options.cwd, root);
  const backups = fs.readdirSync(root).filter((name) => name.startsWith("package.json.pui-backup-"));
  assert.equal(backups.length, 1, "approval mutation is backed up");
});

test("ensure re-verifies node-pty after a successful rebuild", () => {
  const root = fakeRoot({ loadable: false });
  const calls = [];
  const runner = (command, args, options) => {
    calls.push({ command, args, options });
    if (args.includes("rebuild")) {
      fs.writeFileSync(path.join(nodePtyDir(root), "index.js"), "module.exports = { spawn: () => {} };\n");
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  const r = ensure(root, runner);
  assert.equal(r.ok, true);
  assert.equal(r.action, "rebuilt");
  assert.equal(calls.length, 2);
});

for (const [status, loadable] of [[0, true], [1, true], [0, false]]) {
  test(`npm without approve-scripts requires a successful scoped rebuild and reload (status ${status}, loadable ${loadable})`, () => {
    const root = fakeRoot({ loadable: false });
    const calls = [];
    const result = ensure(root, (_command, args) => {
      calls.push(args.slice(-4));
      if (args.includes("approve-scripts")) {
        return { status: 1, stdout: 'Unknown command: "approve-scripts"\r\n\r\nTo see a list of supported npm commands, run:\r\n  npm help\r\n' };
      }
      if (loadable) fs.writeFileSync(path.join(nodePtyDir(root), "index.js"), "module.exports = {};\n");
      return { status };
    });
    assert.deepEqual(calls, [
      ["approve-scripts", "node-pty", "--prefix", root],
      ["rebuild", "node-pty", "--prefix", root],
    ]);
    assert.equal(result.ok, status === 0 && loadable);
    if (!result.ok) assert.equal(result.rebuildStatus, status);
  });
}

test("approval failures other than the exact npm unknown-command diagnostic stop recovery", () => {
  const root = fakeRoot({ loadable: false });
  for (const failure of [
    { status: 1, stdout: 'Unknown command: "other"' },
    { status: 1, stderr: 'npm error Unknown command: "approve-scripts"' },
    { status: null, error: new Error("spawn failed") },
  ]) {
    const result = ensure(root, (_command, args) => {
      assert.ok(args.includes("approve-scripts"));
      return failure;
    });
    assert.equal(result.ok, false);
    assert.equal(result.rebuildStatus, null);
  }
});

for (const [approval, rebuild] of [[1, 0], [0, 1]]) {
  test(`ensure propagates npm failure even if node-pty loads (approval ${approval}, rebuild ${rebuild})`, () => {
    const root = fakeRoot({ loadable: false });
    const calls = [];
    const runner = (command, args) => {
      const approving = args.includes("approve-scripts");
      calls.push(approving ? "approve-scripts" : "rebuild");
      fs.writeFileSync(path.join(nodePtyDir(root), "index.js"), "module.exports = { spawn() {} };\n");
      return { status: approving ? approval : rebuild };
    };
    const result = ensure(root, runner);
    assert.equal(verify(root).ok, true);
    assert.equal(result.ok, false);
    assert.equal(result.approvalStatus, approval);
    assert.equal(result.rebuildStatus, approval ? null : rebuild);
    assert.deepEqual(calls, approval ? ["approve-scripts"] : ["approve-scripts", "rebuild"]);
    assert.match(result.reason, approval ? /approve-scripts/ : /rebuild/);
  });
}

test("verify reports failure when node-pty is not installed", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-native-"));
  const r = verify(root);
  assert.equal(r.ok, false);
  assert.match(r.reason, /not installed/);
});

test("backupNpmProject rejects invalid npm metadata before approval", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-native-"));
  fs.writeFileSync(path.join(root, "package.json"), "{invalid");
  const r = backupNpmProject(root);
  assert.equal(r.ok, false);
  assert.match(r.reason, /invalid npm project metadata/);
  assert.equal(fs.readdirSync(root).filter((name) => name.startsWith("package.json.pui-backup-")).length, 0);
});

test("ensure returns loaded when node-pty already loads", () => {
  const root = fakeRoot({ loadable: true });
  const r = ensure(root);
  assert.equal(r.ok, true);
  assert.equal(r.action, "loaded");
});

test("ensure reports an actionable failure when approval or rebuild cannot restore the binding", () => {
  const root = fakeRoot({ loadable: false });
  const runner = () => ({ status: 1, stdout: "", stderr: "rebuild failed" });
  const r = ensure(root, runner);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "npm approve-scripts node-pty failed");
  assert.match(r.hint, /build tools/);
  assert.match(r.hint, /PUI install or update entry point/);
  assert.equal(r.platform, platformTag());
});

test("default paths point at the pi agent npm root", () => {
  assert.equal(piAgentNpmRoot(), path.join(os.homedir(), ".pi", "agent", "npm"));
  assert.equal(nodePtyDir(), path.join(os.homedir(), ".pi", "agent", "npm", "node_modules", "node-pty"));
});
test("native checks cannot resolve a different profile from a parent npm tree", () => {
  const root = fakeRoot({ nested: true });
  const profile = path.join(root, "child");
  fs.mkdirSync(profile);
  assert.equal(verify(profile).ok, false);
});
