const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function fixture(t, server) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pui-mcp-guard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = ["native.json", "shared.json", "settings.json"].map(name => path.join(dir, name));
  const config = '{"mcpServers":{"other":' + server + '}}';
  const contents = [config, config, JSON.stringify({ compaction: { reserveTokens: 8192 }, keybindings: {}, maxTokens: 100 })];
  files.forEach((file, i) => fs.writeFileSync(file, contents[i]));
  const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, "../lib/pui-config.js"), ...args], { encoding: "utf8" });
  return { dir, files, contents, run };
}

for (const [name, server] of [
  ["subscription header", { headers: { "Ocp-Apim-Subscription-Key": "synthetic" } }],
  ["arbitrary header", { headers: { "X-Example": "synthetic" } }],
  ["duplicate headers", '{"hea\\u0064ers":{"X-Example":"synthetic"},"headers":{}}'],
  ["truncated headers", '{"headers":{"X-Example":"synthetic"'],
  ["environment key", { env: { SERVICE_KEY: "synthetic" } }],
  ["encoded query key", { url: "https://example.invalid/mcp?subscription%2Dkey=synthetic" }],
  ["credential field", { subscriptionKey: "synthetic" }],
]) {
  test("MCP backup guard blocks " + name + " before any copy or write", (t) => {
    const { dir, files, contents, run } = fixture(t, typeof server === "string" ? server : JSON.stringify(server));
    for (const args of [["assert-safe-mcp-backup", ...files], ["preflight-mcp", ...files], ["apply-mcp", ...files], ["remove-server", files[0], "playwright"]]) {
      const result = run(...args);
      assert.equal(result.status, 1, args[0]);
      assert.match(result.stderr, /possible credentials/);
      assert.doesNotMatch(result.stdout + result.stderr, /synthetic/);
      assert.equal(fs.readdirSync(dir).length, 3);
      files.forEach((file, i) => assert.equal(fs.readFileSync(file, "utf8"), contents[i]));
    }
  });
}

test("read-only verify-mcp allows authenticated sibling servers without creating backups", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pui-mcp-verify-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { serverName, ...managed } = require("../stack.json").mcp;
  const native = path.join(dir, "native.json");
  const shared = path.join(dir, "shared.json");
  const settings = path.join(dir, "settings.json");
  fs.writeFileSync(native, JSON.stringify({
    mcpServers: {
      [serverName]: managed,
      exa: { url: "https://mcp.exa.ai/mcp", headers: { "x-api-key": "synthetic" } },
      github: { command: "npx", env: { GITHUB_TOKEN: "synthetic" } },
    },
  }));
  fs.writeFileSync(shared, JSON.stringify({ mcpServers: {} }));
  fs.writeFileSync(settings, JSON.stringify({}));
  const result = spawnSync(process.execPath, [path.join(__dirname, "../lib/pui-config.js"), "verify-mcp", native, shared, settings], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readdirSync(dir).length, 3);
});

test("MCP backup allows empty headers, ordinary environment and query values", (t) => {
  const { files, run } = fixture(t, JSON.stringify({
    headers: {}, env: { USER_SETTING: "yes", MONKEY: "test" }, url: "https://example.invalid/mcp?mode=read",
  }));
  assert.equal(run("apply-mcp", ...files).status, 0);
  assert.equal(run("verify-mcp", ...files).status, 0);
});
