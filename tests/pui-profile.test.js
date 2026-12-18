const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "..");
const diagnostic = /PI_CODING_AGENT_DIR.*absolute.*default/i;

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui-profile-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home,
    PI_CODING_AGENT_DIR: path.join(home, "alternate"),
  };
  return { home, env, cwd: home, encoding: "utf8", windowsHide: true };
}

test("profile guard permits only an unset or absolute default profile", (t) => {
  const opts = fixture(t);
  const profile = path.join(opts.home, ".pi", "agent");
  const run = (value) => {
    opts.env.PI_CODING_AGENT_DIR = value;
    return spawnSync(process.execPath, [path.join(root, "lib/pui-config.js"), "assert-default-profile"], opts);
  };
  for (const value of [undefined, "", profile, profile + path.sep, profile.replaceAll("\\", "/")]) {
    const result = run(value);
    assert.equal(result.status, 0, result.stderr);
  }
  const invalid = ["~/.pi/agent", ".pi/agent", profile + "\n", path.join(opts.home, "alternate")];
  if (process.platform === "win32") invalid.push("\\" + profile.slice(path.parse(profile).root.length));
  for (const value of invalid) {
    const result = run(value);
    assert.equal(result.status, 1);
    assert.match(result.stderr, diagnostic);
  }
});

for (const suffix of process.platform === "win32" ? ["sh", "ps1"] : ["sh"]) {
  test(`${suffix} lifecycle rejects an alternate profile before loading stack or invoking tools`, (t) => {
    const opts = fixture(t);
    const dir = path.join(opts.home, "fixture");
    fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
    fs.copyFileSync(path.join(root, "lib/pui-config.js"), path.join(dir, "lib/pui-config.js"));
    const bash = process.platform === "win32" ? path.join(process.env.ProgramFiles, "Git/bin/bash.exe") : "bash";
    for (const command of ["install", "update", "uninstall", "doctor"]) {
      const file = command + "." + suffix;
      const source = fs.readFileSync(path.join(root, file), "utf8");
      // Execute the actual startup guard only. Never run the subsequent installer or removal logic.
      const lines = source.split(/\r?\n/);
      const start = lines.findIndex(line => /^(SCRIPT_DIR=|\$ScriptDir =)/.test(line));
      const guard = lines.findIndex(line => line.includes("assert-default-profile"));
      assert.ok(start >= 0 && guard > start && guard <= start + 3, file);
      const script = path.join(dir, file);
      fs.writeFileSync(script, lines.slice(0, guard + (suffix === "sh" ? 2 : 3)).join("\n") + "\nexit 0\n");
      const result = suffix === "sh" ? spawnSync(bash, [script], opts)
        : spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], opts);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, diagnostic);
    }
  });
}

test("in-app and direct update paths reject an alternate profile before launch, lock or staging", (t) => {
  const opts = fixture(t);
  const code = `
    const assert = require("node:assert/strict");
    require("node:child_process").spawn = () => { throw Error("unexpected spawn"); };
    const updater = require("./lib/pui-updater.js");
    assert.throws(() => updater.spawnDetached("1.4.0"), ${diagnostic});
    (async () => {
      await assert.rejects(updater.applyTarget("1.4.0"), ${diagnostic});
      await assert.rejects(updater.manualUpdate("missing"), ${diagnostic});
    })();
  `;
  const result = spawnSync(process.execPath, ["-e", code], { ...opts, cwd: root });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readdirSync(opts.home), []);
});
