const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const { remove, verify, artifactFiles } = require("../lib/pui-goal-patch.js");
const sha = text => crypto.createHash("sha256").update(text).digest("hex");

function goalFixture(t, count = 0) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui-goal-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const tmp = path.join(home, "dist");
  fs.mkdirSync(path.join(tmp, "chunks"), { recursive: true });
  const pkg = path.join(home, "package.json");
  fs.writeFileSync(pkg, JSON.stringify({ name: "@narumitw/pi-goal", version: "0.58.2" }));
  const files = ["chunks/chunk-runtime.ts", "index.ts", "chunks/chunk-defaults.ts"].map(name => path.join(tmp, name));
  const native = ["function formatStatus(goal, automaticTurnLimit) {}", "native entry", "  completionSummary: { enabled: true },"];
  const patched = ["/* pui-goal-patch:structured-status */\n" + native[0],
    "/* pui-goal-patch:completion-call */", native[2].replace("true", "false")];
  const manifest = path.join(tmp, "index.ts.pui.json");
  for (const [i, file] of files.entries()) {
    fs.writeFileSync(file, i < count ? patched[i] : native[i]);
    if (i < count) fs.writeFileSync(file + ".pui-original", native[i]);
  }
  const record = bytes => files.slice(0, count).map((file, i) => ({ file: path.basename(file), sha256: sha(bytes[i]) }));
  if (count) fs.writeFileSync(manifest, JSON.stringify({ owner: "PUI", version: "0.58.2", originals: record(native), patched: record(patched) }));
  return { tmp, pkg, manifest, files, native, file: files[0], entry: files[1] };
}

function bytes(dir) {
  return Object.fromEntries(fs.readdirSync(dir, { recursive: true }).sort()
    .filter(name => fs.lstatSync(path.join(dir, name)).isFile())
    .map(name => [name, fs.readFileSync(path.join(dir, name))]));
}

test("native goal remains untouched across checks and cleanup, and apply is retired", t => {
  const { tmp } = goalFixture(t);
  const before = bytes(tmp);
  assert.equal(verify(tmp).ok, true);
  assert.equal(remove(tmp).action, "absent");
  assert.equal(spawnSync(process.execPath, [require.resolve("../lib/pui-goal-patch.js"), "apply", "--dir", tmp]).status, 64);
  assert.deepEqual(bytes(tmp), before);
});

for (const count of [2, 3]) {
  test("retires " + count + "-file goal patch once and preserves native bytes", t => {
    const { tmp, files, native, manifest } = goalFixture(t, count);
    assert.equal(verify(tmp).ok, false);
    assert.equal(remove(tmp).action, "restored");
    assert.equal(fs.existsSync(manifest), false);
    assert.deepEqual(files.map(file => fs.readFileSync(file, "utf8")), native);
    for (const file of files) assert.equal(fs.existsSync(file + ".pui-original"), false);
    assert.equal(verify(tmp).ok, true);
    assert.equal(remove(tmp).action, "absent");
  });
  test("retires verified backups after pristine reset for " + count + " files", t => {
    const { tmp, files, native } = goalFixture(t, count);
    files.forEach((file, i) => fs.writeFileSync(file, native[i]));
    assert.equal(remove(tmp).action, "restored");
    assert.deepEqual(files.map(file => fs.readFileSync(file, "utf8")), native);
    assert.equal(verify(tmp).ok, true);
  });
}

test("invalid or newer versions never authorize deleting backups after a native reset", t => {
  const { tmp, files, native, entry, manifest, pkg } = goalFixture(t, 3);
  files.forEach((file, i) => fs.writeFileSync(file, native[i]));
  fs.appendFileSync(entry, "// edit");
  for (const metadata of [manifest, pkg]) {
    const original = fs.readFileSync(metadata);
    for (const version of [" ", "invalid", "0.58", "0.058.1", "0.58.2 ", "0.58.3", 42]) {
      fs.writeFileSync(metadata, JSON.stringify({ ...JSON.parse(original), version }));
      const before = bytes(path.dirname(tmp));
      const reason = metadata === manifest ? "manifest-drift" : "version-mismatch";
      assert.equal(verify(tmp).reason, reason, JSON.stringify(version));
      assert.equal(remove(tmp).reason, reason, JSON.stringify(version));
      assert.deepEqual(bytes(path.dirname(tmp)), before);
    }
    fs.writeFileSync(metadata, original);
  }
});

for (const [name, change] of Object.entries({
  "modified entry": f => fs.appendFileSync(f.entry, "user edit"),
  "modified backup": f => fs.appendFileSync(f.files[2] + ".pui-original", "user edit"),
  "missing backup": f => fs.unlinkSync(f.file + ".pui-original"),
  "missing manifest": f => fs.unlinkSync(f.manifest),
  "invalid manifest": f => fs.writeFileSync(f.manifest, "bad"),
  "incorrect owner": f => fs.writeFileSync(f.manifest, fs.readFileSync(f.manifest, "utf8").replace("PUI", "other")),
  "mixed reset": f => fs.writeFileSync(f.entry, f.native[1]),
  "unknown legacy outputs": f => {
    const record = JSON.parse(fs.readFileSync(f.manifest));
    delete record.patched;
    fs.writeFileSync(f.manifest, JSON.stringify(record));
  },
  "linked source": f => fs.linkSync(f.entry, path.join(f.tmp, "extra")),
  "linked backup": f => fs.linkSync(f.entry + ".pui-original", path.join(f.tmp, "extra")),
  "missing settings source": f => fs.unlinkSync(f.files[2]),
})) test("preserves all bytes on " + name, t => {
  const fixture = goalFixture(t, 3);
  change(fixture);
  const before = bytes(fixture.tmp);
  assert.equal(verify(fixture.tmp).ok, false);
  assert.equal(remove(fixture.tmp).ok, false);
  assert.deepEqual(bytes(fixture.tmp), before);
});

test("unowned patch without any sidecars is not reported clean", t => {
  const { tmp, entry } = goalFixture(t);
  fs.appendFileSync(entry, "/* pui-goal-patch:completion-call */");
  assert.equal(verify(tmp).ok, false);
  assert.equal(remove(tmp).ok, false);
});

test("failed sidecar removal recovers the complete legacy patch for retry", t => {
  const { tmp, manifest } = goalFixture(t, 3);
  const before = bytes(tmp);
  const unlink = fs.unlinkSync;
  try {
    fs.unlinkSync = file => { if (file === manifest) throw Error("busy"); unlink(file); };
    assert.throws(() => remove(tmp), /busy/);
  } finally { fs.unlinkSync = unlink; }
  assert.deepEqual(bytes(tmp), before);
  assert.equal(remove(tmp).action, "restored");
});

test("goal CLI propagates unreadable entry, chunk and ownership metadata", (t) => {
  const r = goalFixture(t, 3);
  const { tmp } = r;
  const cli = require.resolve("../lib/pui-goal-patch.js");
  const stub = path.join(tmp, "deny-read.cjs");
  for (const [method, target] of [["readFileSync", r.entry], ["readFileSync", r.file], ["lstatSync", r.entry + ".pui.json"]]) {
    fs.writeFileSync(stub, `
      const fs = require("node:fs");
      const original = fs.${method};
      fs.${method} = (file, ...args) => {
        if (file === ${JSON.stringify(target)}) throw Object.assign(Error("read denied"), { code: "EACCES" });
        return original(file, ...args);
      };
    `);
    const result = spawnSync(process.execPath, ["--require", stub, cli, "remove", "--dir", tmp]);
    assert.equal(result.status, 1, target);
    assert.match(String(result.stderr), /read denied/);
    assert.equal(verify(tmp).reason, "legacy-patch");
  }
  assert.equal(remove(tmp).action, "restored");
  assert.equal(remove(tmp).action, "absent");
});

test("goal CLI distinguishes drift from an operational removal failure", (t) => {
  const r = goalFixture(t, 3);
  const { tmp } = r;
  const cli = require.resolve("../lib/pui-goal-patch.js");
  const failCopy = "require('node:fs').copyFileSync = () => { throw Error('write failed') };";
  const stub = path.join(tmp, "deny-copy.cjs");
  fs.writeFileSync(stub, failCopy);
  const failed = spawnSync(process.execPath, ["--require", stub, cli, "remove", "--dir", tmp]);
  assert.equal(failed.status, 1);
  assert.match(String(failed.stderr), /write failed/);
  fs.appendFileSync(r.entry, "// user edit");
  assert.equal(spawnSync(process.execPath, [cli, "remove", "--dir", tmp]).status, 2);
  assert.ok(fs.readFileSync(r.entry, "utf8").endsWith("// user edit"));
});

test("missing or corrupt package.json returns version-mismatch and exit 2 on remove instead of crashing", (t) => {
  const cli = require.resolve("../lib/pui-goal-patch.js");

  const missingPkg = goalFixture(t, 3);
  fs.unlinkSync(missingPkg.pkg);
  assert.equal(verify(missingPkg.tmp).reason, "version-mismatch");
  assert.equal(remove(missingPkg.tmp).reason, "version-mismatch");
  assert.equal(spawnSync(process.execPath, [cli, "remove", "--dir", missingPkg.tmp]).status, 2);

  const corruptPkg = goalFixture(t, 3);
  fs.writeFileSync(corruptPkg.pkg, "{corrupt json", "utf8");
  assert.equal(verify(corruptPkg.tmp).reason, "version-mismatch");
  assert.equal(remove(corruptPkg.tmp).reason, "version-mismatch");
  assert.equal(spawnSync(process.execPath, [cli, "remove", "--dir", corruptPkg.tmp]).status, 2);
});

function packageFixture(t, count) {
  const { tmp } = goalFixture(t, count);
  const home = path.dirname(tmp);
  const goal = path.join(home, ".pi", "agent", "npm", "node_modules", "@narumitw", "pi-goal");
  const dist = path.join(goal, "dist");
  fs.cpSync(tmp, dist, { recursive: true });
  fs.copyFileSync(path.join(home, "package.json"), path.join(goal, "package.json"));
  const run = command => {
    const result = spawnSync(process.execPath, [require.resolve("../lib/pui-updater.js"), command, path.join(home, "snapshot")], {
      env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: "utf8", windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
  };
  return { run, dist };
}

for (const count of [2, 3]) test("transaction restores retired " + count + "-file patch on later failure", t => {
  const { run, dist } = packageFixture(t, count);
  const before = bytes(dist);
  run("snapshot-packages");
  assert.equal(remove(dist).action, "restored");
  assert.equal(verify(dist).ok, true);
  run("restore-packages");
  assert.deepEqual(bytes(dist), before);
  assert.equal(verify(dist).reason, "legacy-patch");
});

test("package rollback after goal cleanup restores obsolete owned backups and leaves unrelated files alone", t => {
  const { run, dist } = packageFixture(t);
  const staleChunkBackup = path.join(dist, "chunks", "chunk-OLD00000.ts.pui-original");
  fs.writeFileSync(staleChunkBackup, "// stale 0.58.1 chunk", "utf8");
  const staleManifest = {
    owner: "PUI",
    version: "0.58.1",
    originals: [
      { file: "chunk-OLD00000.ts", sha256: sha("// stale 0.58.1 chunk") },
      { file: "index.ts", sha256: sha("// stale 0.58.1 index") },
      { file: "chunk-defaults.ts", sha256: sha("// stale 0.58.1 defaults") },
    ],
  };
  const manifest = path.join(dist, "index.ts.pui.json");
  fs.writeFileSync(manifest, JSON.stringify(staleManifest));
  const unrelated = path.join(dist, "chunks", "chunk-extra.ts.pui-original");
  fs.writeFileSync(unrelated, "untouched");
  fs.appendFileSync(staleChunkBackup, "user edit");
  assert.throws(() => artifactFiles(dist), /backup drift/);
  assert.equal(remove(dist).reason, "backup-drift");
  fs.writeFileSync(staleChunkBackup, "// stale 0.58.1 chunk");
  fs.writeFileSync(manifest, JSON.stringify(staleManifest).replace("chunk-OLD00000.ts", "unrelated.txt"));
  assert.throws(() => artifactFiles(dist), /Invalid goal snapshot chunk/);
  assert.equal(remove(dist).reason, "manifest-drift");
  fs.writeFileSync(manifest, JSON.stringify(staleManifest));
  run("snapshot-packages");
  const cleaned = remove(dist);
  assert.equal(cleaned.ok, true, JSON.stringify(cleaned));
  assert.equal(cleaned.action, "restored");
  assert.equal(verify(dist).ok, true);
  assert.equal(fs.existsSync(staleChunkBackup), false);
  fs.writeFileSync(unrelated, "user edit");
  run("restore-packages");
  assert.equal(fs.readFileSync(manifest, "utf8"), JSON.stringify(staleManifest));
  assert.equal(fs.readFileSync(staleChunkBackup, "utf8"), "// stale 0.58.1 chunk");
  assert.equal(fs.readFileSync(unrelated, "utf8"), "user edit");
  for (const file of [path.join(dist, "index.ts"), path.join(dist, "chunks", "chunk-runtime.ts")]) assert.equal(fs.existsSync(file + ".pui-original"), false);
});

function reviewFixture(t, legacy = 0) {
  const fixture = goalFixture(t, legacy);
  const { tmp, files, native } = fixture;
  const root = path.dirname(tmp);
  const lib = path.join(root, "lib");
  fs.mkdirSync(lib);
  for (const file of ["pui-release.js", "pui-goal-patch.js"]) {
    fs.copyFileSync(path.join(__dirname, "../lib", file), path.join(lib, file));
  }
  const originals = Object.fromEntries(files.map((file, i) =>
    [path.relative(tmp, file).split(path.sep).join("/"), sha(native[i])]));
  fs.writeFileSync(path.join(root, "stack.json"), JSON.stringify({
    upstream: require("../stack.json").upstream, goalReviewPatch: { revision: 1, originals },
  }));
  fs.writeFileSync(path.join(lib, "pui-goal-review-transform.js"),
    'exports.transform = sources => Object.fromEntries(Object.entries(sources).map(([key, text]) => [key, "review " + text]));');
  const helper = path.join(lib, "pui-goal-patch.js");
  return { ...fixture, ...require(helper), helper };
}

test("review patch migrates legacy ownership once and restores native bytes", t => {
  const { tmp, files, native, applyReview, verifyReview, remove, helper } = reviewFixture(t, 3);
  assert.equal(verifyReview(tmp).ok, false);
  assert.equal(applyReview(tmp).action, "applied");
  const after = bytes(tmp);
  assert.equal(applyReview(tmp).action, "unchanged");
  assert.deepEqual(bytes(tmp), after);
  assert.equal(verifyReview(tmp).ok, true);
  const settings = path.join(tmp, "pi-goal.json");
  const status = () => spawnSync(process.execPath, [helper, "review-policy", settings], { encoding: "utf8" });
  fs.writeFileSync(settings, '{"completionReview":{"enabled":false}}');
  assert.equal(status().stdout.trim(), "opted out");
  fs.writeFileSync(settings, '{"completionReview":{"enabled":"false"}}');
  assert.equal(status().status, 1);
  assert.equal(remove(tmp).action, "restored");
  assert.deepEqual(files.map(file => fs.readFileSync(file, "utf8")), native);
});

test("review patch refuses edited originals, outputs, backups and metadata", t => {
  const { tmp, files, manifest, applyReview, verifyReview, remove } = reviewFixture(t);
  const original = bytes(tmp);
  fs.appendFileSync(files[1], "user edit");
  assert.equal(applyReview(tmp).ok, false);
  assert.match(fs.readFileSync(files[1], "utf8"), /user edit$/);
  fs.writeFileSync(files[1], original["index.ts"]);
  assert.equal(applyReview(tmp).ok, true);
  for (const file of [files[1], files[0] + ".pui-original", manifest]) {
    const saved = fs.readFileSync(file);
    fs.appendFileSync(file, "user edit");
    const before = bytes(tmp);
    for (const operation of [applyReview, verifyReview, remove]) assert.equal(operation(tmp).ok, false);
    assert.deepEqual(bytes(tmp), before);
    fs.writeFileSync(file, saved);
  }
  assert.equal(remove(tmp).ok, true);
  assert.deepEqual(bytes(tmp), original);
});

test("review patch rolls back partial source writes and legacy cleanup", t => {
  for (const count of [0, 3]) {
    const { tmp, files, applyReview } = reviewFixture(t, count);
    const before = bytes(tmp);
    const write = fs.writeFileSync;
    let injected = false;
    const mock = t.mock.method(fs, "writeFileSync", (file, ...args) => {
      if (file === files[1] && !injected) {
        injected = true;
        throw new Error("injected write failure");
      }
      return write(file, ...args);
    });
    assert.throws(() => applyReview(tmp), /injected write failure/);
    mock.mock.restore();
    assert.deepEqual(bytes(tmp), before);
  }
});

test("transaction rollback restores native sources or an installed review including every sidecar", t => {
  for (const installed of [false, true]) {
    const { run, dist } = packageFixture(t);
    const { applyReview, remove } = reviewFixture(t);
    if (installed) assert.equal(applyReview(dist).ok, true);
    const before = bytes(dist);
    run("snapshot-packages");
    assert.equal((installed ? remove : applyReview)(dist).ok, true);
    run("restore-packages");
    assert.deepEqual(bytes(dist), before);
  }
});
