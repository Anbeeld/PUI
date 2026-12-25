const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");

const LIB = path.join(__dirname, "..", "lib", "pui-config.js");
const {
  deepMerge,
  mergeArrayUnique,
  packageToken,
  setMcpServer,
  removeArrayItemsAtPath,
  setOwnedFieldsAtPath,
  removeOwnedFieldsAtPath,
  ownedFieldsMatchAtPath,
  configCandidatePaths,
  resolveConfigPath,
  resolveWebConfigPath,
  readJsonSafe,
  backupFile,
  writeJson,
  reconcileModelMappings,
  validateModelMappingsConfig,
  validateModelPolicyConfig,
  validateReasoningSummaryModesConfig,
  validateSessionTitlesConfig,
} = require(LIB);

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pui-test-"));
}
function w(d, f, c) { fs.writeFileSync(path.join(d, f), c); }
function rj(d, f) { return JSON.parse(fs.readFileSync(path.join(d, f), "utf8")); }

// ---------- subagent model mappings ----------
test("reconcileModelMappings appends new defaults without resurrecting deleted mappings", () => {
  const existing = {
    schemaVersion: 1,
    modelMappings: { custom: "custom-child" },
    _pui: { defaultMappings: { sol: "luna" } },
    unrelated: true,
  };
  const out = reconcileModelMappings(existing, { sol: "luna", opus: "sonnet" });
  assert.deepEqual(out, {
    schemaVersion: 1,
    modelMappings: { custom: "custom-child", opus: "sonnet" },
    _pui: { defaultMappings: { sol: "luna", opus: "sonnet" } },
    unrelated: true,
  });
});

test("reconcileModelMappings updates untouched defaults and preserves user overrides", () => {
  const defaults = { sol: "new-luna", opus: "new-sonnet" };
  const out = reconcileModelMappings({
    schemaVersion: 1,
    modelMappings: { sol: "old-luna", opus: "custom-sonnet" },
    _pui: { defaultMappings: { sol: "old-luna", opus: "old-sonnet" } },
  }, defaults);
  assert.deepEqual(out.modelMappings, { sol: "new-luna", opus: "custom-sonnet" });
  assert.deepEqual(out._pui.defaultMappings, defaults);
});

test("reconcileModelMappings removes retired untouched defaults and keeps changed ones", () => {
  const out = reconcileModelMappings({
    schemaVersion: 1,
    modelMappings: { retired: "child", customized: "user-child" },
    _pui: { defaultMappings: { retired: "child", customized: "old-child" } },
  }, {});
  assert.deepEqual(out.modelMappings, { customized: "user-child" });
  assert.deepEqual(out._pui.defaultMappings, {});
});

test("reconcileModelMappings retires only untouched v1.5.3 family defaults", () => {
  const defaults = {
    "gpt-*-astra": "gpt-*-luna",
    "gpt-*-sol": "gpt-*-luna",
    "gpt-*-terra": "gpt-*-luna",
  };
  const previous = { schemaVersion: 1, modelMappings: { ...defaults }, _pui: { defaultMappings: defaults } };
  const retired = reconcileModelMappings(previous, {});
  assert.deepEqual(retired.modelMappings, {});
  assert.deepEqual(retired._pui.defaultMappings, {});

  const custom = { "gpt-*-sol": "gpt-*-terra", opus: "sonnet" };
  const modelMappings = { ...defaults, ...custom };
  const edited = reconcileModelMappings({ ...previous, modelMappings }, {});
  assert.deepEqual(edited.modelMappings, custom);
  assert.deepEqual(edited._pui.defaultMappings, {});

  const untracked = reconcileModelMappings({ schemaVersion: 1, modelMappings }, {});
  assert.deepEqual(untracked.modelMappings, modelMappings);
  assert.deepEqual(untracked._pui.defaultMappings, {});
});

test("reconcileModelMappings preserves user key casing without creating a duplicate mapping", () => {
  const canonical = "openai-codex/gpt-5.6-sol";
  const userKey = "OpenAI-Codex/GPT-5.6-Sol";
  const out = reconcileModelMappings({
    schemaVersion: 1,
    modelMappings: { [userKey]: "openai-codex/gpt-5.6-luna" },
    _pui: { defaultMappings: { [canonical]: "openai-codex/gpt-5.6-luna" } },
  }, { [canonical]: "openai-codex/gpt-5.6-terra" });
  assert.deepEqual(out.modelMappings, { [userKey]: "openai-codex/gpt-5.6-terra" });
  assert.deepEqual(out._pui.defaultMappings, { [canonical]: "openai-codex/gpt-5.6-terra" });
});

test("validateModelPolicyConfig accepts provider-grouped capabilities and rejects malformed rules", () => {
  assert.equal(validateModelPolicyConfig({ schemaVersion: 1, providers: {
    openai: { models: [{ id: "gpt-x", tools: { deny: ["subagent"] } }] },
  } }).ok, true);
  assert.equal(validateModelPolicyConfig({ schemaVersion: 1, providers: {
    anthropic: { models: [{ id: "claude-x", tools: { allow: ["read"] } }] },
  } }).ok, true);
  assert.equal(validateModelPolicyConfig({ schemaVersion: 1, providers: {
    Local: { models: [{ id: "qwen", skills: { deny: ["orchestrator", "worker"] } }] },
  } }).ok, true);
  assert.equal(validateModelPolicyConfig({ schemaVersion: 1, providers: {
    Local: { models: [{ id: "qwen", tools: { deny: ["subagent"] }, skills: { allow: ["code-review"] } }] },
  } }).ok, true);
  for (const value of [
    { schemaVersion: 2, providers: {} },
    { schemaVersion: 1, providers: [] },
    { schemaVersion: 1, providers: { openai: { models: [{ id: "gpt-x" }] } } },
    { schemaVersion: 1, providers: { openai: { models: [{ id: "gpt-x", tools: { allow: [], deny: [] } }] } } },
    { schemaVersion: 1, providers: { openai: { models: [{ id: "gpt-x", tools: { deny: [" bad"] } }] } } },
    { schemaVersion: 1, providers: { openai: { models: [{ id: "gpt-x", skills: { allow: [], deny: [] } }] } } },
    { schemaVersion: 1, providers: { openai: { models: [{ id: "gpt-x", skills: { deny: [" bad"] } }] } } },
    { schemaVersion: 1, providers: { openai: { models: [{ id: "gpt-x", skills: { allow: ["a", "a"] } }] } } },
    { schemaVersion: 1, providers: { openai: { models: [{ id: "gpt-x", extra: {} }] } } },
  ]) assert.equal(validateModelPolicyConfig(value).ok, false, JSON.stringify(value));
});

test("model-policy configuration is optional and validates through the CLI when present", (t) => {
  const d = tmpdir();
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const f = path.join(d, "model-policy.json");

  const missing = runCli(["validate-model-policy", f]);
  assert.equal(missing.exit, 0);
  assert.match(missing.out, /OPTIONAL/);
  assert.equal(fs.existsSync(f), false);

  fs.writeFileSync(f, JSON.stringify({ schemaVersion: 1, providers: { openai: { models: [{ id: "x", tools: { deny: ["subagent"] } }] } } }));
  runCli(["validate-model-policy", f]);
});

test("invalid existing model-policy config fails without overwriting", (t) => {
  const d = tmpdir();
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const f = path.join(d, "model-policy.json");
  fs.writeFileSync(f, JSON.stringify({ schemaVersion: 1, providers: [] }));
  assert.notEqual(runCli(["validate-model-policy", f]).exit, 0);
  assert.deepEqual(rj(d, "model-policy.json"), { schemaVersion: 1, providers: [] });
});

test("validateModelMappingsConfig accepts fuzzy strings and rejects malformed mappings", () => {
  assert.equal(validateModelMappingsConfig({ schemaVersion: 1, modelMappings: { sol: "luna" }, _pui: { defaultMappings: { sol: "luna" } } }).ok, true);
  assert.equal(validateModelMappingsConfig({ schemaVersion: 2, modelMappings: {} }).ok, false);
  assert.equal(validateModelMappingsConfig({ schemaVersion: 1, modelMappings: { sol: 42 } }).ok, false);
  assert.equal(validateModelMappingsConfig({ schemaVersion: 1, modelMappings: { Sol: "luna", sol: "terra" } }).ok, false);
  assert.equal(validateModelMappingsConfig({ schemaVersion: 1, modelMappings: { " sol ": "luna" } }).ok, false);
});

test("writeJson atomically preserves the previous file when rename fails", (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, '{"before":true}\n');
  const originalRename = fs.renameSync;
  fs.renameSync = () => { throw new Error("injected rename failure"); };
  try {
    assert.throws(() => writeJson(file, { after: true }), /injected rename failure/);
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(fs.readFileSync(file, "utf8"), '{"before":true}\n');
  assert.deepEqual(fs.readdirSync(dir), ["config.json"]);
});

// ---------- deepMerge ----------
test("deepMerge preserves unrelated existing object keys", () => {
  const base = { a: 1, unrelated: { x: 2 } };
  const pui = { a: 1, b: 2 };
  const out = deepMerge(base, pui, new Set(["a", "b"]));
  assert.deepEqual(out, { a: 1, b: 2, unrelated: { x: 2 } });
});

test("deepMerge deep-merges nested objects", () => {
  const base = { searchRouting: { providers: ["openai"], extra: true } };
  const pui = { searchRouting: { providers: ["exa", "duckduckgo"], useCurrentModel: false } };
  const out = deepMerge(base, pui, new Set(["searchRouting"]));
  // providers arrays merge (not owned at leaf) -> preserves openai + adds
  assert.deepEqual(out.searchRouting.providers, ["openai", "exa", "duckduckgo"]);
  assert.equal(out.searchRouting.useCurrentModel, false);
  assert.equal(out.searchRouting.extra, true);
});

test("deepMerge owned scalar replaces; arrays always dedup", () => {
  const base = { fetchRouting: { providers: ["http", "jina"], allow: true } };
  const pui = { fetchRouting: { providers: ["http"], allowRemoteHostedProviders: false } };
  const out = deepMerge(base, pui, new Set(["fetchRouting"]));
  // arrays dedup (preserve jina + ensure http present)
  assert.deepEqual(out.fetchRouting.providers, ["http", "jina"]);
  // scalar replaced when owned
  assert.equal(out.fetchRouting.allowRemoteHostedProviders, false);
});

test("deepMerge replaces conflicting scalars inside a PUI-owned object", () => {
  const base = {
    searchRouting: { useCurrentModel: true, custom: "keep" },
    fetchRouting: { allowRemoteHostedProviders: true },
  };
  const pui = {
    searchRouting: { useCurrentModel: false },
    fetchRouting: { allowRemoteHostedProviders: false },
  };
  const out = deepMerge(base, pui, new Set(["searchRouting", "fetchRouting"]));
  assert.equal(out.searchRouting.useCurrentModel, false);
  assert.equal(out.fetchRouting.allowRemoteHostedProviders, false);
  assert.equal(out.searchRouting.custom, "keep");
});

test("deepMerge defaultTools dedups and preserves", () => {
  const base = { defaultTools: ["read", "bash", "powershell"] };
  const pui = { defaultTools: ["read", "bash", "edit", "write", "grep", "find", "ls"] };
  const out = deepMerge(base, pui, new Set(["defaultTools"]));
  assert.deepEqual(out.defaultTools, ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);
});

test("removeArrayItemsAtPath removes retired features and preserves other settings", () => {
  const config = {
    enabledFeatures: ["autocomplete", "agentTools", "customFeature"],
    unrelated: { keep: true },
  };
  const removed = removeArrayItemsAtPath(config, "enabledFeatures", ["agentTools"]);
  assert.equal(removed, 1);
  assert.deepEqual(config.enabledFeatures, ["autocomplete", "customFeature"]);
  assert.deepEqual(config.unrelated, { keep: true });
});

test("setOwnedFieldsAtPath replaces managed arrays and preserves unrelated settings", () => {
  const config = {
    guidance: { promptGuidelines: ["user value"], futureField: true },
    collapseKey: "alt+o",
  };
  setOwnedFieldsAtPath(config, "guidance", {
    description: "managed",
    promptGuidelines: ["compact guidance"],
  });
  assert.deepEqual(config, {
    guidance: {
      description: "managed",
      promptGuidelines: ["compact guidance"],
      futureField: true,
    },
    collapseKey: "alt+o",
  });
});

test("owned guidance removal is exact and preserves unrelated settings", () => {
  const managed = { description: "managed", promptGuidelines: ["compact guidance"] };
  const config = {
    guidance: { ...managed, futureField: true },
    collapseKey: "alt+o",
  };
  assert.equal(ownedFieldsMatchAtPath(config, "guidance", managed), true);
  assert.equal(removeOwnedFieldsAtPath(config, "guidance", managed), true);
  assert.deepEqual(config, { guidance: { futureField: true }, collapseKey: "alt+o" });

  const changed = { guidance: { ...managed, description: "user changed" }, collapseKey: "alt+o" };
  assert.equal(ownedFieldsMatchAtPath(changed, "guidance", managed), false);
  assert.equal(removeOwnedFieldsAtPath(changed, "guidance", managed), false);
  assert.equal(changed.guidance.description, "user changed");
});

test("configCandidatePaths includes XDG and legacy paths for ownership cleanup", () => {
  assert.deepEqual(
    configCandidatePaths("~/.config/rpiv-ask-user-question/config.json", "rpiv-ask-user-question/config.json", {
      env: { XDG_CONFIG_HOME: "/tmp/custom-config" },
      home: "/home/example",
    }),
    [
      path.resolve("/tmp/custom-config/rpiv-ask-user-question/config.json"),
      path.resolve("/home/example/.config/rpiv-ask-user-question/config.json"),
    ],
  );
  assert.deepEqual(
    configCandidatePaths("~/.config/rpiv-ask-user-question/config.json", "rpiv-ask-user-question/config.json", {
      env: { XDG_CONFIG_HOME: "relative/config" },
      home: "/home/example",
    }),
    [path.resolve("/home/example/.config/rpiv-ask-user-question/config.json")],
  );
});

test("web config resolution follows pi-web-access 0.48 precedence for fresh and existing profiles", () => {
  const home = tmpdir();
  const legacy = path.join(home, ".pi", "web-search.json");
  const agent = path.join(home, ".pi", "agent", "web-search.json");
  const xdg = path.join(home, "xdg", "pi", "web-search.json");
  const explicit = path.join(home, "custom agent", "web-search.json");
  const env = {};
  const { piWebAccess, piAgentDir } = require("../stack.json").configPaths;
  const resolve = () => resolveWebConfigPath(piWebAccess, piAgentDir, { home, env });
  assert.equal(resolve(), agent);
  env.XDG_CONFIG_HOME = path.join(home, "xdg");
  assert.equal(resolve(), xdg);
  writeJson(legacy, {});
  assert.equal(resolve(), legacy);
  delete env.XDG_CONFIG_HOME;
  assert.equal(resolve(), legacy);
  writeJson(agent, {});
  assert.equal(resolve(), agent);
  env.XDG_CONFIG_HOME = path.join(home, "xdg");
  assert.equal(resolve(), legacy);
  writeJson(xdg, {});
  assert.equal(resolve(), xdg);
  env.PI_CODING_AGENT_DIR = path.dirname(explicit);
  assert.equal(resolve(), explicit);
  assert.equal(execFileSync(process.execPath, [LIB, "resolve-web-config-path", piWebAccess, piAgentDir],
    { encoding: "utf8", env: { ...process.env, ...env } }).trim(), explicit);
  env.PI_CODING_AGENT_DIR = "relative";
  assert.throws(resolve, /absolute/);
});

test("resolveConfigPath uses an existing absolute XDG file and otherwise falls back", () => {
  assert.equal(
    resolveConfigPath("~/.config/rpiv-ask-user-question/config.json", "rpiv-ask-user-question/config.json", {
      env: { XDG_CONFIG_HOME: "/tmp/custom-config" },
      home: "/home/example",
      exists: (file) => file === path.resolve("/tmp/custom-config/rpiv-ask-user-question/config.json"),
    }),
    path.resolve("/tmp/custom-config/rpiv-ask-user-question/config.json"),
  );
  for (const xdg of ["/tmp/missing", "relative/config"]) {
    assert.equal(
      resolveConfigPath("~/.config/rpiv-ask-user-question/config.json", "rpiv-ask-user-question/config.json", {
        env: { XDG_CONFIG_HOME: xdg },
        home: "/home/example",
        exists: () => false,
      }),
      path.resolve("/home/example/.config/rpiv-ask-user-question/config.json"),
    );
  }
});

// ---------- mergeArrayUnique ----------
test("mergeArrayUnique no duplicates idempotent", () => {
  const req = ["read", "bash", "edit"];
  const a = mergeArrayUnique(["read", "powershell"], req);
  const b = mergeArrayUnique(a, req);
  assert.deepEqual(a, b);
  assert.deepEqual(a, ["read", "powershell", "bash", "edit"]);
});

// ---------- setMcpServer ----------
test("setMcpServer adds when absent", () => {
  const cfg = {};
  const def = { command: "npx", args: ["-y", "@playwright/mcp@latest", "--headless"], lifecycle: "lazy" };
  const res = setMcpServer(cfg, "playwright", def, ["command", "args"]);
  assert.equal(res.action, "added");
  assert.deepEqual(cfg.mcpServers.playwright, def);
});

test("setMcpServer updates when same shape, preserves extra fields", () => {
  const cfg = { mcpServers: { playwright: { command: "npx", args: ["-y", "@playwright/mcp@latest", "--headless"], env: { FOO: "bar" } } } };
  const def = { command: "npx", args: ["-y", "@playwright/mcp@latest", "--headless", "--browser", "chrome"], lifecycle: "lazy" };
  const res = setMcpServer(cfg, "playwright", def, ["command", "args"]);
  assert.equal(res.action, "updated");
  assert.deepEqual(cfg.mcpServers.playwright.env, { FOO: "bar" });
  assert.deepEqual(cfg.mcpServers.playwright.args, def.args);
  assert.equal(cfg.mcpServers.playwright.lifecycle, "lazy");
});

test("setMcpServer reports conflict when materially different", () => {
  const cfg = { mcpServers: { playwright: { command: "python", args: ["-m", "myserver"] } } };
  const def = { command: "npx", args: ["-y", "@playwright/mcp@latest"] };
  const res = setMcpServer(cfg, "playwright", def, ["command", "args"]);
  assert.equal(res.action, "conflict");
  assert.deepEqual(cfg.mcpServers.playwright, { command: "python", args: ["-m", "myserver"] });
});

// ---------- readJsonSafe ----------
test("readJsonSafe returns {} for missing file", () => {
  const r = readJsonSafe(path.join(tmpdir(), "nope.json"));
  assert.equal(r.ok, true);
  assert.equal(r.existed, false);
  assert.deepEqual(r.value, {});
});

test("readJsonSafe rejects invalid JSON without throwing", () => {
  const d = tmpdir(); w(d, "bad.json", "{not valid");
  const r = readJsonSafe(path.join(d, "bad.json"));
  assert.equal(r.ok, false);
  assert.equal(r.existed, true);
  assert.ok(r.error);
});

test("readJsonSafe rejects non-object top level", () => {
  const d = tmpdir(); w(d, "arr.json", "[1,2,3]");
  const r = readJsonSafe(path.join(d, "arr.json"));
  assert.equal(r.ok, false);
});

// ---------- backupFile ----------
test("backupFile copies existing and returns path", () => {
  const d = tmpdir(); w(d, "x.json", '{"a":1}');
  const r = backupFile(path.join(d, "x.json"));
  assert.ok(r.backup && fs.existsSync(r.backup));
  assert.equal(rj(d, path.basename(r.backup)).a, 1);
});

test("backupFile returns null backup for missing", () => {
  const r = backupFile(path.join(tmpdir(), "nope.json"));
  assert.equal(r.backup, null);
});

// ---------- packageToken ----------
test("packageToken extracts the first package after npx confirmation flags", () => {
  assert.equal(packageToken(["-y", "@playwright/mcp@latest", "--headless", "--browser", "chrome"]), "@playwright/mcp");
  assert.equal(packageToken(["-y", "@playwright/mcp"]), "@playwright/mcp");
  assert.equal(packageToken(["-y", "other-server", "@playwright/mcp"]), "other-server");
  assert.equal(packageToken(["--package", "@playwright/mcp", "other"]), null);
  assert.equal(packageToken(["--headless"]), null);
  assert.equal(packageToken(null), null);
});

test("setMcpServer conflict when same command but different package (regression)", () => {
  // Regression: packageToken used to return "-y" for both sides, making any
  // two npx servers look compatible. A different package must conflict.
  const cfg = { mcpServers: { playwright: { command: "npx", args: ["-y", "@someother/pkg", "--headless"] } } };
  const def = { command: "npx", args: ["-y", "@playwright/mcp@latest"], lifecycle: "lazy" };
  const res = setMcpServer(cfg, "playwright", def, ["command", "args"]);
  assert.equal(res.action, "conflict");
});

test("setMcpServer compatible same package different flags updates", () => {
  const cfg = { mcpServers: { playwright: { command: "npx", args: ["-y", "@playwright/mcp@latest", "--headless"] } } };
  const def = { command: "npx", args: ["-y", "@playwright/mcp@latest", "--headless", "--browser", "chrome"], lifecycle: "lazy" };
  const res = setMcpServer(cfg, "playwright", def, ["command", "args"]);
  assert.equal(res.action, "updated");
});

test("setMcpServer replaces a compatible rolling package token with the exact managed args", () => {
  const cfg = {
    mcpServers: {
      playwright: {
        command: "npx",
        args: ["-y", "@playwright/mcp@latest", "--headless"],
        env: { USER_SETTING: "preserved" },
      },
    },
  };
  const def = {
    command: "npx",
    args: ["-y", "@playwright/mcp@0.0.79", "--headless", "--browser", "chrome"],
    lifecycle: "lazy",
  };
  const res = setMcpServer(cfg, "playwright", def, ["command", "args"]);
  assert.equal(res.action, "updated");
  assert.deepEqual(cfg.mcpServers.playwright.args, def.args);
  assert.deepEqual(cfg.mcpServers.playwright.env, { USER_SETTING: "preserved" });
});

test("CLI set-server replaces managed direct tools and preserves unrelated MCP fields", () => {
  const d = tmpdir(); const f = path.join(d, "mcp.json");
  w(d, "mcp.json", JSON.stringify({
    settings: { disableProxyTool: false },
    mcpServers: {
      other: { command: "other" },
      playwright: {
        command: "npx",
        args: ["-y", "@playwright/mcp@0.0.79", "--headless", "--browser", "chrome"],
        lifecycle: "eager",
        directTools: ["browser_navigate", "browser_evaluate"],
        env: { USER_SETTING: "preserved" },
      },
    },
  }));
  const directTools = [
    "browser_navigate",
    "browser_snapshot",
    "browser_click",
    "browser_type",
    "browser_wait_for",
    "browser_take_screenshot",
  ];
  const def = {
    command: "npx",
    args: ["-y", "@playwright/mcp@0.0.79", "--headless", "--browser", "chrome"],
    lifecycle: "lazy",
    directTools,
  };

  const res = runCli(["set-server", f, "playwright", JSON.stringify(def)]);
  assert.equal(res.exit, 0);
  const out = rj(d, "mcp.json");
  assert.deepEqual(out.mcpServers.playwright.directTools, directTools);
  assert.equal(out.mcpServers.playwright.lifecycle, "lazy");
  assert.deepEqual(out.mcpServers.playwright.env, { USER_SETTING: "preserved" });
  assert.deepEqual(out.mcpServers.other, { command: "other" });
  assert.equal(out.settings.disableProxyTool, false);
});

// ---------- CLI end-to-end fixtures ----------
function runCli(args, expectExit) {
  try {
    const out = execFileSync(process.execPath, [LIB, ...args], { encoding: "utf8" });
    return { exit: 0, out };
  } catch (e) {
    return { exit: e.status, out: (e.stdout || "") + (e.stderr || "") };
  }
}

test("CLI rejects an existing empty mapping config instead of treating it as missing", () => {
  const d = tmpdir();
  const f = path.join(d, "subagents.json");
  fs.writeFileSync(f, "{}\n");
  const result = runCli(["reconcile-model-mappings", f, JSON.stringify({ sol: "luna" })]);
  assert.notEqual(result.exit, 0);
  assert.match(result.out, /schemaVersion must be 1/);
  assert.deepEqual(rj(d, "subagents.json"), {});
});

test("CLI reconciles new mapping defaults without reviving a removed default", () => {
  const d = tmpdir();
  const f = path.join(d, "subagents.json");
  assert.equal(runCli(["reconcile-model-mappings", f, JSON.stringify({ sol: "luna" })]).exit, 0);
  const initial = rj(d, "subagents.json");
  assert.deepEqual(initial.modelMappings, { sol: "luna" });
  delete initial.modelMappings.sol;
  fs.writeFileSync(f, JSON.stringify(initial));
  assert.equal(runCli(["reconcile-model-mappings", f, JSON.stringify({ sol: "luna", opus: "sonnet" })]).exit, 0);
  assert.deepEqual(rj(d, "subagents.json").modelMappings, { opus: "sonnet" });
  assert.equal(runCli(["validate-model-mappings", f]).exit, 0);
});

test("CLI merge-object fresh fixture", () => {
  const d = tmpdir();
  const f = path.join(d, "settings.json");
  const res = runCli(["merge-object", f, JSON.stringify({ searchRouting: { providers: ["exa"] } })]);
  assert.equal(res.exit, 0);
  assert.equal(rj(d, "settings.json").searchRouting.providers[0], "exa");
});

test("CLI merge-object existing-complex preserves unrelated", () => {
  const d = tmpdir(); const f = path.join(d, "settings.json");
  w(d, "settings.json", JSON.stringify({ defaultTools: ["read", "powershell"], extra: true, searchRouting: { providers: ["openai"], custom: "keep" } }));
  const pui = { searchRouting: { providers: ["exa", "duckduckgo"], useCurrentModel: false, fallbackOn: ["quota"] }, fetchRouting: { providers: ["http"], allowRemoteHostedProviders: false }, workflow: "none" };
  runCli(["merge-object", f, JSON.stringify(pui)]);
  const out = rj(d, "settings.json");
  assert.equal(out.extra, true);
  assert.equal(out.defaultTools[1], "powershell");
  assert.deepEqual(out.searchRouting.providers, ["openai", "exa", "duckduckgo"]);
  assert.equal(out.searchRouting.custom, "keep");
  assert.equal(out.workflow, "none");
  assert.equal(out.fetchRouting.allowRemoteHostedProviders, false);
});

test("CLI default-tools-merge existing-pinned preserves", () => {
  const d = tmpdir(); const f = path.join(d, "settings.json");
  w(d, "settings.json", JSON.stringify({ defaultTools: ["read", "bash", "powershell"] }));
  runCli(["default-tools-merge", f, JSON.stringify(["read", "bash", "edit", "write", "grep", "find", "ls"])]);
  const out = rj(d, "settings.json");
  assert.deepEqual(out.defaultTools, ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);
});

test("CLI default-tools-merge idempotent on second run", () => {
  const d = tmpdir(); const f = path.join(d, "settings.json");
  w(d, "settings.json", JSON.stringify({ defaultTools: ["read", "powershell"] }));
  const req = JSON.stringify(["read", "bash", "edit", "write", "grep", "find", "ls"]);
  runCli(["default-tools-merge", f, req]);
  runCli(["default-tools-merge", f, req]);
  const out = rj(d, "settings.json");
  assert.deepEqual(out.defaultTools, ["read", "powershell", "bash", "edit", "write", "grep", "find", "ls"]);
});

test("CLI remove-array-items removes retired FFF features", () => {
  const d = tmpdir(); const f = path.join(d, "pi-fff.json");
  w(d, "pi-fff.json", JSON.stringify({
    enabledFeatures: ["autocomplete", "agentTools", "customFeature"],
    unrelated: "preserved",
  }));
  const res = runCli(["remove-array-items", f, "enabledFeatures", JSON.stringify(["agentTools"])]);
  assert.equal(res.exit, 0, res.out);
  const out = rj(d, "pi-fff.json");
  assert.deepEqual(out.enabledFeatures, ["autocomplete", "customFeature"]);
  assert.equal(out.unrelated, "preserved");
});

test("CLI set-owned-fields converges guidance without merging prompt arrays", () => {
  const d = tmpdir(); const f = path.join(d, "ask-user.json");
  w(d, "ask-user.json", JSON.stringify({
    guidance: { promptGuidelines: ["user value"], futureField: true },
    collapseKey: "alt+o",
  }));
  const managed = { description: "managed", promptGuidelines: ["compact guidance"] };
  const res = runCli(["set-owned-fields", f, "guidance", JSON.stringify(managed)]);
  assert.equal(res.exit, 0, res.out);
  assert.deepEqual(rj(d, "ask-user.json"), {
    guidance: { promptGuidelines: ["compact guidance"], futureField: true, description: "managed" },
    collapseKey: "alt+o",
  });
});

test("CLI remove-owned-fields refuses drift and removes only exact managed leaves", () => {
  const d = tmpdir(); const f = path.join(d, "ask-user.json");
  const managed = { description: "managed", promptGuidelines: ["compact guidance"] };
  w(d, "ask-user.json", JSON.stringify({ guidance: { ...managed, futureField: true }, collapseKey: "alt+o" }));
  let res = runCli(["remove-owned-fields", f, "guidance", JSON.stringify(managed)]);
  assert.equal(res.exit, 0, res.out);
  const removal = JSON.parse(res.out);
  assert.equal(fs.existsSync(removal.backup), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(removal.backup, "utf8")), {
    guidance: { ...managed, futureField: true }, collapseKey: "alt+o",
  });
  assert.deepEqual(rj(d, "ask-user.json"), { guidance: { futureField: true }, collapseKey: "alt+o" });

  w(d, "ask-user.json", JSON.stringify({ guidance: { ...managed, description: "user changed" }, collapseKey: "alt+o" }));
  res = runCli(["remove-owned-fields", f, "guidance", JSON.stringify(managed)]);
  assert.equal(res.exit, 2, res.out);
  assert.equal(rj(d, "ask-user.json").guidance.description, "user changed");
});

test("CLI set-server fresh", () => {
  const d = tmpdir(); const f = path.join(d, "mcp.json");
  const def = { command: "npx", args: ["-y", "@playwright/mcp@latest", "--headless", "--browser", "chrome"], lifecycle: "lazy" };
  const res = runCli(["set-server", f, "playwright", JSON.stringify(def)]);
  assert.equal(res.exit, 0);
  assert.deepEqual(rj(d, "mcp.json").mcpServers.playwright, def);
});

test("CLI set-server existing-compatible updates preserving other servers", () => {
  const d = tmpdir(); const f = path.join(d, "mcp.json");
  w(d, "mcp.json", JSON.stringify({ mcpServers: { other: { command: "x" }, playwright: { command: "npx", args: ["-y", "@playwright/mcp@latest", "--headless"], env: { K: "v" } } } }));
  const def = { command: "npx", args: ["-y", "@playwright/mcp@latest", "--headless", "--browser", "chrome"], lifecycle: "lazy" };
  const res = runCli(["set-server", f, "playwright", JSON.stringify(def)]);
  assert.equal(res.exit, 0);
  const out = rj(d, "mcp.json");
  assert.deepEqual(out.mcpServers.other, { command: "x" });
  assert.equal(out.mcpServers.playwright.env.K, "v");
  assert.equal(out.mcpServers.playwright.lifecycle, "lazy");
});

test("CLI set-server existing-conflicting exits 2, does not overwrite", () => {
  const d = tmpdir(); const f = path.join(d, "mcp.json");
  w(d, "mcp.json", JSON.stringify({ mcpServers: { playwright: { command: "python", args: ["-m", "srv"] } } }));
  const def = { command: "npx", args: ["-y", "@playwright/mcp@latest"], lifecycle: "lazy" };
  const res = runCli(["set-server", f, "playwright", JSON.stringify(def)]);
  assert.equal(res.exit, 2);
  assert.deepEqual(rj(d, "mcp.json").mcpServers.playwright, { command: "python", args: ["-m", "srv"] });
});

test("CLI set-server idempotent", () => {
  const d = tmpdir(); const f = path.join(d, "mcp.json");
  const def = { command: "npx", args: ["-y", "@playwright/mcp@latest"], lifecycle: "lazy" };
  runCli(["set-server", f, "playwright", JSON.stringify(def)]);
  runCli(["set-server", f, "playwright", JSON.stringify(def)]);
  assert.deepEqual(rj(d, "mcp.json").mcpServers.playwright, def);
});

test("CLI remove-array-items on a missing file writes nothing", () => {
  const d = tmpdir();
  const missing = path.join(d, "absent.json");
  const res = runCli(["remove-array-items", missing, "enabledFeatures", JSON.stringify(["agentTools"])]);
  assert.equal(res.exit, 0, res.out);
  assert.equal(fs.existsSync(missing), false);
});

test("CLI remove-array-items skips writing when nothing changes", () => {
  const d = tmpdir();
  const f = path.join(d, "features.json");
  const before = JSON.stringify({ enabledFeatures: ["autocomplete"] });
  fs.writeFileSync(f, before);
  const res = runCli(["remove-array-items", f, "enabledFeatures", JSON.stringify(["agentTools"])]);
  assert.equal(res.exit, 0, res.out);
  assert.equal(fs.readFileSync(f, "utf8"), before);
});

test("CLI validate invalid file exits 1", () => {
  const d = tmpdir(); const f = path.join(d, "bad.json");
  w(d, "bad.json", "{broken");
  const res = runCli(["validate", f]);
  assert.equal(res.exit, 1);
  assert.match(res.out, /INVALID/);
});

test("CLI validate missing exits 0", () => {
  const d = tmpdir(); const f = path.join(d, "nope.json");
  const res = runCli(["validate", f]);
  assert.equal(res.exit, 0);
});

function mcpFixture() {
  const d = tmpdir();
  const files = ["native.json", "shared.json", "settings.json"].map(name => path.join(d, name));
  const { serverName, ...managed } = require("../stack.json").mcp;
  const old = {
    command: "npx", args: ["-y", "@playwright/mcp@0.0.79", "--headless", "--browser", "chrome"],
    lifecycle: "lazy", directTools: ["browser_navigate", "browser_snapshot", "browser_click", "browser_type", "browser_wait_for", "browser_take_screenshot"],
  };
  return { d, files, old, managed, run: cmd => runCli([cmd, ...files]) };
}

test("CLI upgrades both previous Playwright shapes, then removes only the current shape", () => {
  for (const version of ["0.0.79", "0.0.87"]) {
    const { d, files, old, managed, run } = mcpFixture();
    old.args[1] = "@playwright/mcp@" + version;
    const keep = { command: "y" };
    const shared = { mcpServers: { playwright: old, keep }, settings: { mcpFooterStatus: "off", keep: true } };
    const native = { mcpServers: { keep }, custom: true };
    const settings = { extensions: ["+builtin:mcp"] };
    const originals = [native, shared, settings].map(obj => JSON.stringify(obj));
    files.forEach((f, i) => fs.writeFileSync(f, originals[i]));
    assert.equal(run("preflight-mcp").exit, 0);
    assert.notEqual(run("verify-mcp").exit, 0);
    assert.equal(fs.readdirSync(d).length, 3);
    assert.equal(run("apply-mcp").exit, 0);
    assert.equal(run("verify-mcp").exit, 0);
    assert.equal(run("apply-mcp").exit, 0);
    assert.deepEqual(rj(d, "native.json"), { ...native, mcpServers: { keep, playwright: managed } });
    assert.deepEqual(rj(d, "shared.json"), { ...shared, mcpServers: { keep } });
    assert.equal(fs.readFileSync(files[2], "utf8"), originals[2]);
    for (const contents of originals.slice(0, 2)) {
      assert.ok(fs.readdirSync(d).some(name => name.includes(".pui-backup-") && fs.readFileSync(path.join(d,name),"utf8") === contents));
    }
    assert.equal(runCli(["remove-server", files[0], "playwright"]).exit, 0);
    assert.deepEqual(rj(d, "native.json"), native);
  }
});

test("native MCP fresh install touches only the native file", () => {
  const { d, managed, run } = mcpFixture();
  assert.equal(run("apply-mcp").exit, 0);
  assert.deepEqual(fs.readdirSync(d), ["native.json"]);
  assert.deepEqual(rj(d, "native.json"), { mcpServers: { playwright: managed } });
});

test("MCP conflicts and explicit opt-outs stop before config changes", () => {
  const { files, old, managed, run } = mcpFixture();
  for (const [native = {}, shared = {}, settings = {}] of [
    [{ mcpServers: { playwright: { ...managed, enabled: false } } }],
    [{ mcpServers: { playwright: { ...managed, env: {} } } }],
    [{ mcpServers: [] }], [{}, { mcpServers: null }],
    [{}, { mcpServers: { playwright: { ...old, env: {} } } }],
    [{}, { mcpServers: { other: { command: "other" } } }],
    [{}, {}, { extensions: ["-builtin:mcp"] }],
    [{}, {}, { extensions: ["!builtin:*"] }],
    [{}, {}, { extensions: ["node_modules/pi-mcp-adapter/index.ts"] }],
    [{}, {}, { packages: [{ source: "npm:pi-mcp-adapter@7.0.1" }] }],
    [{}, {}, { packages: ["npm:pi-mcp-adapter@latest"] }],
    [{}, {}, { packages: ["npm:pi-mcp-adapter"] }],
  ]) {
    const contents = [native, shared, settings].map(obj => JSON.stringify(obj));
    files.forEach((f, i) => fs.writeFileSync(f, contents[i]));
    assert.notEqual(run("preflight-mcp").exit, 0);
    assert.notEqual(run("apply-mcp").exit, 0);
    files.forEach((f, i) => assert.equal(fs.readFileSync(f, "utf8"), contents[i]));
  }
});

test("native MCP honors normalized Pi extension overrides and precedence", () => {
  const { files, run } = mcpFixture();
  for (const prefix of ["./", ".\\"]) {
    const name = prefix + "builtin:mcp";
    fs.writeFileSync(files[2], JSON.stringify({ extensions: ["!builtin:*", "+" + name] }));
    assert.equal(run("preflight-mcp").exit, 0);
    fs.writeFileSync(files[2], JSON.stringify({ extensions: ["-" + name, "+builtin:mcp"] }));
    assert.notEqual(run("preflight-mcp").exit, 0);
  }
});

test("adapter retirement requires a complete shared entry and verification rejects leftovers", () => {
  const { files, old, run } = mcpFixture();
  assert.equal(run("apply-mcp").exit, 0);
  for (const spec of ["npm:pi-mcp-adapter@2.29.0", "npm:pi-mcp-adapter@7.0.1", "npm:pi-mcp-adapter"]) {
    fs.writeFileSync(files[1], "{}");
    fs.writeFileSync(files[2], JSON.stringify({ packages: [spec] }));
    assert.notEqual(run("preflight-mcp").exit, 0);
    assert.notEqual(run("verify-mcp").exit, 0);
    fs.writeFileSync(files[1], JSON.stringify({ mcpServers: { playwright: old } }));
    assert.equal(run("preflight-mcp").exit, 0);
    assert.notEqual(run("apply-mcp").exit, 0);
  }
  fs.writeFileSync(files[2], "{}");
  assert.equal(run("apply-mcp").exit, 0);
  assert.equal(run("preflight-mcp").exit, 0);
  assert.equal(run("verify-mcp").exit, 0);
});

test("MCP backups refuse sensitive data before copying any config", () => {
  const { files, d, run } = mcpFixture();
  fs.writeFileSync(files[0], "{}");
  fs.writeFileSync(files[1], "{}");
  const { piPackages, defaultTools } = require("../stack.json");
  const settings = { packages: piPackages, defaultTools, compaction: { reserveTokens: 12000 }, thinkingBudgets: { low: 1024 } };
  fs.writeFileSync(files[2], JSON.stringify(settings));
  const { assertSafeMcpBackup } = require("../lib/pui-config.js");
  assert.equal(run("preflight-mcp").exit, 0);
  for (const value of [
    { env: { GITHUB_TOKEN: "synthetic" } }, { headers: { Authorization: "synthetic" } },
    { apiKey: "synthetic" }, { url: "https://user:synthetic@example.invalid" },
    { args: ["--password", "synthetic"] }, { custom: "Bearer synthetic" }, '{"client_secret":"synthetic"',
  ]) {
    fs.writeFileSync(files[2], typeof value === "string" ? value : JSON.stringify(value));
    for (const cmd of ["preflight-mcp", "apply-mcp"]) {
      const res = run(cmd);
      assert.notEqual(res.exit, 0);
      assert.doesNotMatch(res.out, /synthetic/);
    }
    assert.equal(fs.readdirSync(d).length, 3);
  }
  assert.deepEqual(assertSafeMcpBackup(files[0]), Buffer.from("{}"));
  assert.equal(assertSafeMcpBackup(path.join(d, "absent")), null);
});

for (const [name, value] of [
  ["cloud credentials", { env: { AWS_SECRET_ACCESS_KEY: "synthetic" } }],
  ["URI key", { url: "https://example.invalid/mcp?key=synthetic" }],
  ["encoded URI key", { url: "https://example.invalid/mcp?mode=a&%6Bey=synthetic" }],
  ["access key ID", { env: { AWS_ACCESS_KEY_ID: "synthetic" } }],
]) {
  test("MCP backup rejects " + name + " before copying any file", () => {
    const { files, d, run } = mcpFixture();
    fs.writeFileSync(files[0], "{}");
    fs.writeFileSync(files[1], JSON.stringify({ mcpServers: { shared: value } }));
    for (const res of [runCli(["assert-safe-mcp-backup", ...files]), run("preflight-mcp"), run("apply-mcp")]) {
      assert.notEqual(res.exit, 0);
      assert.match(res.out, /possible credentials/);
      assert.doesNotMatch(res.out, /synthetic/);
    }
    assert.equal(fs.readdirSync(d).length, 2);
  });
}

test("MCP backup rejects linked files, linked parents and nonregular files", () => {
  const { d, files, run } = mcpFixture();
  fs.writeFileSync(files[0], "{}");
  const linked = path.join(tmpdir(), "linked");
  fs.symlinkSync(d, linked, process.platform === "win32" ? "junction" : "dir");
  assert.notEqual(runCli(["preflight-mcp", path.join(linked, "native.json"), ...files.slice(1)]).exit, 0);
  fs.linkSync(files[0], path.join(d, "hardlink"));
  assert.notEqual(run("preflight-mcp").exit, 0);
  assert.notEqual(run("apply-mcp").exit, 0);
  assert.equal(fs.readdirSync(d).length, 2);
  assert.notEqual(runCli(["assert-safe-mcp-backup", d]).exit, 0);
});

test("invalid MCP JSON backed up without exposing content or mutating either file", () => {
  const { d, files, run } = mcpFixture();
  fs.writeFileSync(files[1], "invalid-content");
  const res = run("apply-mcp");
  assert.notEqual(res.exit, 0);
  assert.doesNotMatch(res.out, /invalid-content/);
  assert.equal(fs.existsSync(files[0]), false);
  assert.equal(fs.readFileSync(files[1], "utf8"), "invalid-content");
  assert.ok(fs.readdirSync(d).some(name => name.includes(".pui-backup-")));
});

test("CLI refuses edited Playwright removals, malformed configs and unrelated npx commands", () => {
  const d = tmpdir(); const f = path.join(d, "mcp.json");
  const { serverName, ...def } = require("../stack.json").mcp;
  const { command } = def;
  for (const playwright of [{ ...def, env: {} }, { command }, { ...def, args: ["unrelated"] },
    { ...def, args: ["-y", "some-other-server", "@playwright/mcp"] },
    { ...def, args: ["--package", "@playwright/mcp", "some-other-server"] }]) {
    const contents = JSON.stringify({ mcpServers: { playwright } });
    w(d, "mcp.json", contents);
    assert.equal(runCli(["remove-server", f, "playwright"]).exit, 2);
    if (!playwright.env) assert.equal(runCli(["set-server", f, "playwright", JSON.stringify(def)]).exit, 2);
    assert.equal(fs.readFileSync(f, "utf8"), contents);
  }
  for (const invalid of ["{", '{"mcpServers":[]}']) {
    w(d, "mcp.json", invalid);
    assert.notEqual(runCli(["set-server", f, "playwright", JSON.stringify(def)]).exit, 0);
    assert.equal(fs.readFileSync(f, "utf8"), invalid);
  }
});

test("CLI backup creates timestamped copy", () => {
  const d = tmpdir(); const f = path.join(d, "x.json");
  w(d, "x.json", '{"a":1}');
  const res = runCli(["backup", f]);
  assert.ok(res.out.includes(".pui-backup-"));
});

test("fresh fixture: full PUI web-access merge", () => {
  const d = tmpdir(); const f = path.join(d, "web-search.json");
  const pui = {
    searchRouting: { providers: ["exa", "duckduckgo"], useCurrentModel: false, fallbackOn: ["quota", "transient", "network", "invalid-response", "unsupported"] },
    fetchRouting: { providers: ["http"], allowRemoteHostedProviders: false },
    workflow: "none",
  };
  runCli(["merge-object", f, JSON.stringify(pui)]);
  const out = rj(d, "web-search.json");
  assert.deepEqual(out.searchRouting.providers, ["exa", "duckduckgo"]);
  assert.equal(out.workflow, "none");
  assert.equal(out.fetchRouting.allowRemoteHostedProviders, false);
});

test("existing-complex web-access: preserves api keys + unrelated settings", () => {
  const d = tmpdir(); const f = path.join(d, "web-search.json");
  w(d, "web-search.json", JSON.stringify({ openaiApiKey: "sk-xxx", customThing: true, searchRouting: { providers: ["brave"] } }));
  const pui = {
    searchRouting: { providers: ["exa", "duckduckgo"], useCurrentModel: false, fallbackOn: ["quota"] },
    fetchRouting: { providers: ["http"], allowRemoteHostedProviders: false },
    workflow: "none",
  };
  runCli(["merge-object", f, JSON.stringify(pui)]);
  const out = rj(d, "web-search.json");
  assert.equal(out.openaiApiKey, "sk-xxx");
  assert.equal(out.customThing, true);
  // NOTE: existing providers preserved + pui appended (not replaced) per merge semantics
  assert.deepEqual(out.searchRouting.providers, ["brave", "exa", "duckduckgo"]);
  assert.equal(out.workflow, "none");
});

test("pwa-disabled path: no autostart fields written by config", () => {
  // Autostart is OS-level, not in JSON. Verify nothing pwa-related lands in config.
  const d = tmpdir(); const f = path.join(d, "settings.json");
  runCli(["merge-object", f, JSON.stringify({ defaultTools: ["read", "bash"] })]);
  const out = rj(d, "settings.json");
  assert.equal(out.autostart, undefined);
  assert.equal(out.pwa, undefined);
});

test("CLI prioritize moves PUI providers first, preserves user providers", () => {
  const d = tmpdir(); const f = path.join(d, "web-search.json");
  w(d, "web-search.json", JSON.stringify({ searchRouting: { providers: ["brave", "openai", "duckduckgo", "exa"] } }));
  const res = runCli(["prioritize", f, "searchRouting.providers", JSON.stringify(["exa", "duckduckgo"])]);
  assert.equal(res.exit, 0);
  assert.deepEqual(rj(d, "web-search.json").searchRouting.providers, ["exa", "duckduckgo", "brave", "openai"]);
});

test("CLI prioritize is idempotent", () => {
  const d = tmpdir(); const f = path.join(d, "web-search.json");
  w(d, "web-search.json", JSON.stringify({ searchRouting: { providers: ["brave", "exa"] } }));
  const arg = JSON.stringify(["exa", "duckduckgo"]);
  runCli(["prioritize", f, "searchRouting.providers", arg]);
  runCli(["prioritize", f, "searchRouting.providers", arg]);
  assert.deepEqual(rj(d, "web-search.json").searchRouting.providers, ["exa", "brave"]);
});

test("CLI unpin-package normalizes pinned entries only", () => {
  const d = tmpdir(); const f = path.join(d, "settings.json");
  w(d, "settings.json", JSON.stringify({
    packages: ["npm:pi-web-access@1.2.3", "npm:@gotgenes/pi-subagents@9.9.9", "npm:some-other-pkg@2.0.0"],
    unrelated: true,
  }));
  runCli(["unpin-package", f, "pi-web-access"]);
  runCli(["unpin-package", f, "@gotgenes/pi-subagents"]);
  const out = rj(d, "settings.json");
  assert.deepEqual(out.packages, ["npm:pi-web-access", "npm:@gotgenes/pi-subagents", "npm:some-other-pkg@2.0.0"]);
  assert.equal(out.unrelated, true);
});

test("CLI set-package replaces conflicting managed pins and preserves unrelated packages", () => {
  const d = tmpdir();
  const f = path.join(d, "settings.json");
  w(d, "settings.json", JSON.stringify({
    packages: ["npm:pi-web-access@0.20.0", "npm:unrelated@2.0.0", "npm:pi-web-access@0.21.0"],
  }));
  runCli(["set-package", f, "npm:pi-web-access@0.25.0"]);
  assert.deepEqual(rj(d, "settings.json").packages, ["npm:pi-web-access@0.25.0", "npm:unrelated@2.0.0"]);
});

test("path-with-spaces fixture: CLI merge works on dirs with spaces", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pui-test-"));
  const d = path.join(base, "dir with spaces");
  fs.mkdirSync(d);
  const f = path.join(d, "settings.json");
  w(d, "settings.json", JSON.stringify({ defaultTools: ["read"] }));
  const res = runCli(["default-tools-merge", f, JSON.stringify(["read", "bash"])]);
  assert.equal(res.exit, 0, res.out);
  assert.deepEqual(rj(d, "settings.json").defaultTools, ["read", "bash"]);
});

test("session-title config accepts an ordered exact-or-fuzzy model list", () => {
  assert.equal(validateSessionTitlesConfig({ schemaVersion: 1, models: ["openai-codex/gpt-5.6-luna", "haiku"] }).ok, true);
  for (const value of [
    null,
    {},
    { schemaVersion: 2, models: [] },
    { schemaVersion: 1, models: {} },
    { schemaVersion: 1, models: [""] },
    { schemaVersion: 1, models: [" luna"] },
    { schemaVersion: 1, models: ["luna", "LUNA"] },
  ]) assert.equal(validateSessionTitlesConfig(value).ok, false, JSON.stringify(value));
});

test("session-title config is created only when missing", () => {
  const d = tmpdir(); const f = path.join(d, "session-titles.json");
  const first = runCli(["ensure-session-titles", f, JSON.stringify(["luna"])]);
  assert.equal(first.exit, 0, first.out);
  assert.deepEqual(rj(d, "session-titles.json"), { schemaVersion: 1, models: ["luna"] });

  const exact = '{\n  "schemaVersion": 1,\n  "models": ["haiku"],\n  "userField": true\n}\n';
  fs.writeFileSync(f, exact);
  const second = runCli(["ensure-session-titles", f, JSON.stringify([])]);
  assert.equal(second.exit, 0, second.out);
  assert.equal(fs.readFileSync(f, "utf8"), exact);
});

test("invalid existing session-title config fails without overwriting", () => {
  const d = tmpdir(); const f = path.join(d, "session-titles.json");
  const invalid = '{"schemaVersion":1,"models":["luna","LUNA"]}\n';
  fs.writeFileSync(f, invalid);
  const result = runCli(["ensure-session-titles", f, "[]"]);
  assert.notEqual(result.exit, 0);
  assert.equal(fs.readFileSync(f, "utf8"), invalid);
});

test("reasoning-summary config accepts only the versioned mode contract", () => {
  assert.equal(validateReasoningSummaryModesConfig({ schemaVersion: 1, modelModes: {
    "gpt-5.6-sol": "auto", "gpt-5.6-terra": "concise", "gpt-5.6-luna": "detailed", other: "none",
  }}).ok, true);
  for (const value of [
    null,
    {},
    { schemaVersion: 2, modelModes: {} },
    { schemaVersion: 1, modelModes: [] },
    { schemaVersion: 1, modelModes: { model: "verbose" } },
    { schemaVersion: 1, modelModes: { "": "auto" } },
  ]) assert.equal(validateReasoningSummaryModesConfig(value).ok, false, JSON.stringify(value));
});

test("reasoning-summary config is created only when missing", () => {
  const d = tmpdir(); const f = path.join(d, "reasoning-summaries.json");
  const defaults = require("../stack.json").reasoningSummaries.modelModes;
  const first = runCli(["ensure-reasoning-summary-modes", f, JSON.stringify(defaults)]);
  assert.equal(first.exit, 0, first.out);
  assert.deepEqual(rj(d, "reasoning-summaries.json"), { schemaVersion: 1, modelModes: {} });

  const legacy = JSON.stringify({ schemaVersion: 1, modelModes: {
    "gpt-5.6-sol": "detailed", "gpt-5.6-terra": "detailed", "gpt-5.6-luna": "detailed",
  } }, null, 2) + "\n";
  fs.writeFileSync(f, legacy);
  const upgrade = runCli(["ensure-reasoning-summary-modes", f, JSON.stringify(defaults)]);
  assert.equal(upgrade.exit, 0, upgrade.out);
  assert.equal(fs.readFileSync(f, "utf8"), legacy);

  const exact = '{\n  "schemaVersion": 1,\n  "modelModes": {\n    "gpt-5.6-sol": "none"\n  },\n  "userField": true\n}\n';
  fs.writeFileSync(f, exact);
  const second = runCli(["ensure-reasoning-summary-modes", f, JSON.stringify(defaults)]);
  assert.equal(second.exit, 0, second.out);
  assert.equal(fs.readFileSync(f, "utf8"), exact);
});

test("invalid existing reasoning-summary config fails without overwriting", () => {
  const d = tmpdir(); const f = path.join(d, "reasoning-summaries.json");
  const invalid = '{"schemaVersion":1,"modelModes":{"gpt-5.6-sol":"verbose"}}\n';
  fs.writeFileSync(f, invalid);
  const result = runCli(["ensure-reasoning-summary-modes", f, '{"gpt-5.6-sol":"detailed"}']);
  assert.notEqual(result.exit, 0);
  assert.equal(fs.readFileSync(f, "utf8"), invalid);
});
