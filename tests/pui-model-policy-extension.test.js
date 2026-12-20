const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const repoRoot = path.resolve(__dirname, "..");
const coreUrl = pathToFileURL(path.join(repoRoot, "extensions", "pui-model-policy", "core.ts")).href;

async function loadCore() {
  return import(`${coreUrl}?test=${Date.now()}-${Math.random()}`);
}

function configFile(t, value) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-model-policy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "model-policy.json");
  if (value !== undefined) fs.writeFileSync(file, JSON.stringify(value));
  return file;
}

function validConfig(tools = { deny: ["subagent"] }) {
  return {
    schemaVersion: 1,
    providers: {
      "openai-codex": {
        models: [{ id: "gpt-x", tools }],
      },
    },
  };
}

function fakePi(initial = ["read", "bash", "subagent", "session_start"]) {
  let active = [...initial];
  const handlers = new Map();
  return {
    on(name, handler) {
      const list = handlers.get(name) || [];
      list.push(handler);
      handlers.set(name, list);
    },
    getActiveTools: () => [...active],
    getAllTools: () => ["read", "bash", "subagent", "session_start", "late_tool"].map((name) => ({ name })),
    setActiveTools(names) { active = [...names]; },
    active: () => [...active],
    async emit(name, event, context) {
      let result;
      for (const handler of handlers.get(name) || []) result = await handler(event, context);
      return result;
    },
  };
}

const restricted = { model: { provider: "openai-codex", id: "gpt-x" }, ui: { notify() {} } };
const unrestricted = { model: { provider: "openai-codex", id: "gpt-y" }, ui: { notify() {} } };

test("parses provider-grouped model capability policies strictly including optional skills", async () => {
  const { parseConfig } = await loadCore();
  assert.deepEqual(parseConfig(validConfig()), validConfig());
  assert.deepEqual(parseConfig(validConfig({ allow: ["read", "bash"] })), validConfig({ allow: ["read", "bash"] }));
  const skillsOnly = {
    schemaVersion: 1,
    providers: {
      Local: { models: [{ id: "qwen", skills: { deny: ["orchestrator", "worker"] } }] },
    },
  };
  const toolsAndSkills = {
    schemaVersion: 1,
    providers: {
      Local: {
        models: [{ id: "qwen", tools: { deny: ["subagent"] }, skills: { allow: ["code-review"] } }],
      },
    },
  };
  assert.deepEqual(parseConfig(skillsOnly), skillsOnly);
  assert.deepEqual(parseConfig(toolsAndSkills), toolsAndSkills);
  for (const value of [
    {},
    { schemaVersion: 2, providers: {} },
    { schemaVersion: 1, providers: [] },
    { schemaVersion: 1, providers: { " openai": { models: [] } } },
    { schemaVersion: 1, providers: { openai: { models: [{ id: "x", tools: { allow: [], deny: [] } }] } } },
    { schemaVersion: 1, providers: { openai: { models: [{ id: "x", tools: { deny: [" bad"] } }] } } },
    { schemaVersion: 1, providers: { openai: { models: [{ id: "x", skills: { allow: [], deny: [] } }] } } },
    { schemaVersion: 1, providers: { openai: { models: [{ id: "x", skills: { deny: [" bad"] } }] } } },
    { schemaVersion: 1, providers: { openai: { models: [{ id: "x" }] } } },
    { schemaVersion: 1, providers: { openai: { models: [{ id: "x" }, { id: "x" }] } } },
  ]) assert.equal(parseConfig(value), undefined, JSON.stringify(value));
});

test("per-model skills policy filters system prompt catalog and blocks load_skill only for restricted models", async (t) => {
  const { registerPuiModelPolicy } = await loadCore();
  const pi = fakePi(["read", "bash", "load_skill"]);
  const cfg = {
    schemaVersion: 1,
    providers: {
      "openai-codex": {
        models: [{ id: "gpt-x", skills: { deny: ["orchestrator", "worker"] } }],
      },
    },
  };
  registerPuiModelPolicy(pi, { configPath: configFile(t, cfg) });

  const catalog = "<skills>\nAvailable skills:\n\n<available_skills>\n  <skill>\n    <name>orchestrator</name>\n    <description>Orch</description>\n  </skill>\n  <skill>\n    <name>code-review</name>\n    <description>Review</description>\n  </skill>\n  <skill>\n    <name>worker</name>\n    <description>Worker</description>\n  </skill>\n</available_skills>\n</skills>";

  // context_with_system removes denied skills for restricted model, leaves unrestricted untouched
  const restrictedOut = await pi.emit("context_with_system", {
    messages: [{ role: "system", sections: { preamble: "hi", skills: catalog } }],
  }, restricted);
  assert.match(restrictedOut.messages[0].sections.skills, /<name>code-review<\/name>/);
  assert.doesNotMatch(restrictedOut.messages[0].sections.skills, /<name>orchestrator<\/name>/);
  assert.doesNotMatch(restrictedOut.messages[0].sections.skills, /<name>worker<\/name>/);

  const unrestrictedOut = await pi.emit("context_with_system", {
    messages: [{ role: "system", sections: { preamble: "hi", skills: catalog } }],
  }, unrestricted);
  assert.equal(unrestrictedOut, undefined);

  // before_agent_start filters event.systemPromptOptions.skills in-place for restricted model
  const skillList = [{ name: "orchestrator" }, { name: "code-review" }, { name: "worker" }];
  await pi.emit("before_agent_start", { systemPromptOptions: { skills: skillList, sections: {} } }, restricted);
  assert.deepEqual(skillList.map((s) => s.name), ["code-review"]);

  // tool_call blocks load_skill for denied skill on restricted model, permits allowed skill and unrestricted model
  const blockedSkill = await pi.emit("tool_call", { toolName: "load_skill", input: { name: "orchestrator" } }, restricted);
  assert.equal(blockedSkill.block, true);
  assert.match(blockedSkill.reason, /skill orchestrator/i);
  assert.equal(await pi.emit("tool_call", { toolName: "load_skill", input: { name: "code-review" } }, restricted), undefined);
  assert.equal(await pi.emit("tool_call", { toolName: "load_skill", input: { name: "orchestrator" } }, unrestricted), undefined);
});

test("prohibiting all skills removes orphan skill intro in non-section prompts and hides prohibited names from load_skill errors", async (t) => {
  const { registerPuiModelPolicy } = await loadCore();
  const { registerPuiSkillLoader } = await import(
    `${pathToFileURL(path.join(repoRoot, "extensions", "pui-skill-loader", "core.ts")).href}?test=${Date.now()}-${Math.random()}`
  );
  const pi = fakePi(["read", "load_skill"]);
  const tools = new Map();
  pi.registerTool = (tool) => tools.set(tool.name, tool);
  const fakeType = {
    String: () => ({}), Optional: (v) => v, Array: (v) => v, Union: (v) => v, Object: (v) => v,
  };
  const cfg = {
    schemaVersion: 1,
    providers: {
      "openai-codex": {
        models: [{ id: "gpt-x", skills: { allow: ["code-review"] } }],
      },
      Local: {
        models: [{ id: "tiny", skills: { allow: [] } }],
      },
    },
  };
  // Register skill-loader BEFORE model-policy to exercise reverse load order.
  registerPuiSkillLoader(pi, fakeType);
  registerPuiModelPolicy(pi, { configPath: configFile(t, cfg) });
  t.after(() => { delete globalThis[Symbol.for("pui.model-policy.v1")]; });

  // Non-section prompt with all skills prohibited must strip both the intro heading/paragraph and <available_skills>.
  const tiny = { model: { provider: "Local", id: "tiny" }, ui: { notify() {} } };
  const puiPrompt = "Base intro.\n\nAvailable skills:\n\n<available_skills>\n  <skill>\n    <name>orchestrator</name>\n    <description>Orch</description>\n  </skill>\n</available_skills>\n\nCurrent working directory: /tmp";
  const strippedPui = await pi.emit("before_agent_start", { systemPrompt: puiPrompt, systemPromptOptions: { skills: [] } }, tiny);
  assert.doesNotMatch(strippedPui.systemPrompt, /Available skills:|<available_skills>|orchestrator/);
  assert.match(strippedPui.systemPrompt, /^Base intro\.\n\nCurrent working directory: \/tmp$/);

  const stockPrompt = "Base intro.\n\nThe following skills provide specialized instructions for specific tasks.\nUse the read tool to load a skill's file when the task matches its description.\n\n<available_skills>\n  <skill>\n    <name>orchestrator</name>\n    <description>Orch</description>\n  </skill>\n</available_skills>\n\nFooter";
  const strippedStock = await pi.emit("before_agent_start", { systemPrompt: stockPrompt, systemPromptOptions: { skills: [] } }, tiny);
  assert.doesNotMatch(strippedStock.systemPrompt, /specialized instructions|read tool to load|<available_skills>/);
  assert.match(strippedStock.systemPrompt, /^Base intro\.\n\nFooter$/);

  // Reverse load order: pui-skill-loader saw both skills, but unknown load_skill error must not leak prohibited skill names.
  await pi.emit("before_agent_start", {
    systemPrompt: "Prompt",
    systemPromptOptions: {
      sections: {},
      skills: [
        { name: "orchestrator", description: "Orch", filePath: "/a", baseDir: "/a", disableModelInvocation: false },
        { name: "code-review", description: "Rev", filePath: "/b", baseDir: "/b", disableModelInvocation: false },
      ],
    },
  }, restricted);
  await assert.rejects(
    () => tools.get("load_skill").execute("call-1", { name: "nonexistent" }, undefined, undefined, restricted),
    (err) => /Available skills: code-review\./.test(err.message) && !err.message.includes("orchestrator"),
  );
});

test("deny policy removes tool definitions and restores only policy-removed tools", async (t) => {
  const { registerPuiModelPolicy } = await loadCore();
  const pi = fakePi(["read", "subagent"]); // bash is user-disabled and must remain disabled.
  registerPuiModelPolicy(pi, { configPath: configFile(t, validConfig()) });

  await pi.emit("session_start", {}, restricted);
  assert.deepEqual(pi.active(), ["read"]);

  await pi.emit("model_select", { model: unrestricted.model }, unrestricted);
  assert.deepEqual(pi.active(), ["read", "subagent"]);
});

test("resumed loadout supersedes earlier removals and nested deferred calls are checked separately", async (t) => {
  const { registerPuiModelPolicy } = await loadCore();
  const pi = fakePi(["read", "subagent"]);
  registerPuiModelPolicy(pi, { configPath: configFile(t, validConfig({ deny: ["late_tool", "subagent"] })) });
  await pi.emit("session_start", { reason: "startup" }, restricted);
  const nested = { toolName: "late_tool", parentToolCallId: "codemode-1" };
  assert.equal((await pi.emit("tool_call", nested, restricted)).block, true);
  pi.setActiveTools(["bash"]);
  await pi.emit("session_start", { reason: "resume" }, unrestricted);
  assert.deepEqual(pi.active(), ["bash"]);
  assert.equal(await pi.emit("tool_call", nested, unrestricted), undefined);
});

test("model switches filter historical read guidance from replay even without registered guidelines", async (t) => {
  const { registerPuiModelPolicy } = await loadCore();
  const { registerPuiSkillLoader } = await import(new URL("../pui-skill-loader/core.ts", coreUrl));
  const pi = fakePi(["read", "load_skill"]);
  pi.registerTool = () => {};
  pi.getAllTools = () => [
    { name: "read" },
    { name: "load_skill" },
  ];
  registerPuiSkillLoader(pi, {
    String: () => ({}), Optional: (v) => v, Array: (v) => v, Union: (v) => v, Object: (v) => v,
  });
  registerPuiModelPolicy(pi, { configPath: configFile(t, validConfig({ deny: ["read"] })) });
  t.after(() => { delete globalThis[Symbol.for("pui.model-policy.v1")]; });

  const options = { sections: {}, toolSnippets: { read: "Read file contents" } };
  await pi.emit("before_agent_start", { systemPromptOptions: options }, unrestricted);
  const rule = "Use read to examine files instead of cat or sed.";
  const rules = `<rules>\n- ${rule}\n- Preserve me\n</rules>`;
  const messages = [{ role: "system", sections: { rules, tools: `<tools>\n- read: ${options.toolSnippets.read}\n- load_skill: Keep\n</tools>` }, toolsAdded: [{ name: "read" }] }];
  await pi.emit("model_select", { model: restricted.model }, restricted);
  assert.deepEqual(pi.active(), ["load_skill"]);
  const out = await pi.emit("context_with_system", { messages }, restricted);
  assert.equal(out.messages[0].sections.rules, "<rules>\n- Preserve me\n</rules>");
  assert.equal(out.messages[0].sections.tools, "<tools>\n- load_skill: Keep\n</tools>");
  assert.equal(messages[0].sections.rules, rules);
  await pi.emit("model_select", { model: unrestricted.model }, unrestricted);
  assert.equal(await pi.emit("context_with_system", { messages }, unrestricted), undefined);
});

test("late MCP activation and replayed declarations respect policy without rewriting history", async (t) => {
  const { registerPuiModelPolicy } = await loadCore();
  const pi = fakePi(["read"]);
  const browser = "mcp__playwright__browser_click";
  pi.getAllTools = () => [
    { name: "read", promptGuidelines: ["Shared"] },
    { name: "tool_search" },
    { name: browser, promptGuidelines: ["Click now\nThen wait", "Shared", "Keep this"] },
    { name: "codemode" },
  ];
  registerPuiModelPolicy(pi, { configPath: configFile(t, validConfig({ allow: ["read"] })) });
  await pi.emit("before_agent_start", { systemPromptOptions: { promptGuidelines: ["Keep this"] } }, restricted);
  pi.setActiveTools(["read", "tool_search", browser]);
  const messages = [
    { role: "system", toolsAdded: [{ name: "read" }, { name: "tool_search" }], sections: {
      tools: "<tools>\n- read: Read\n- tool_search: Search\n\nAdditional tools may be available.\n</tools>",
      preamble: "Mention tool_search", codemode: "<codemode>Scripts</codemode>",
    } },
    { role: "user", content: "tool_search" },
    { role: "system", toolsAdded: [{ name: browser }], toolsRemoved: [{ name: "tool_search" }, { name: "read" }],
      sections: { rules: "<rules>\n- Click now\nThen wait\n- Shared\n- Keep this\n</rules>" } },
  ];
  const original = structuredClone(messages);
  await pi.emit("turn_start", {}, restricted);
  const out = await pi.emit("context_with_system", { messages }, restricted);
  assert.deepEqual(out.messages[0].toolsAdded, [{ name: "read" }]);
  assert.equal(out.messages[0].sections.tools, "<tools>\n- read: Read\n\nAdditional tools may be available.\n</tools>");
  assert.equal(out.messages[0].sections.preamble, "Mention tool_search");
  assert.equal(out.messages[0].sections.codemode, undefined);
  assert.deepEqual(out.messages[1], messages[1]);
  assert.equal(out.messages[2].toolsAdded, undefined);
  assert.deepEqual(out.messages[2].toolsRemoved, [{ name: "read" }]);
  assert.equal(out.messages[2].sections.rules, "<rules>\n- Shared\n- Keep this\n</rules>");
  assert.deepEqual(messages, original);
  assert.deepEqual(pi.active(), ["read"]);
  assert.equal(await pi.emit("context_with_system", { messages }, unrestricted), undefined);
});

test("allow policy retains only currently active listed tools", async (t) => {
  const { registerPuiModelPolicy } = await loadCore();
  const pi = fakePi();
  registerPuiModelPolicy(pi, { configPath: configFile(t, validConfig({ allow: ["read", "bash"] })) });
  await pi.emit("session_start", {}, restricted);
  assert.deepEqual(pi.active(), ["read", "bash"]);
});

test("tool-call guard blocks prohibited and stale calls but permits other models", async (t) => {
  const { registerPuiModelPolicy } = await loadCore();
  const pi = fakePi();
  registerPuiModelPolicy(pi, { configPath: configFile(t, validConfig()) });

  const blocked = await pi.emit("tool_call", { toolName: "subagent" }, restricted);
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /model policy/i);
  assert.equal(await pi.emit("tool_call", { toolName: "read" }, restricted), undefined);
  assert.equal(await pi.emit("tool_call", { toolName: "subagent" }, unrestricted), undefined);
});

test("reapplies policy after tool results to hide dynamically activated denied tools", async (t) => {
  const { registerPuiModelPolicy } = await loadCore();
  const pi = fakePi();
  registerPuiModelPolicy(pi, { configPath: configFile(t, validConfig({ deny: ["late_tool"] })) });
  await pi.emit("session_start", {}, restricted);
  pi.setActiveTools([...pi.active(), "late_tool"]);
  await pi.emit("tool_result", {}, restricted);
  assert.equal(pi.active().includes("late_tool"), false);
});

test("invalid policy fails closed while a missing policy is unrestricted", async (t) => {
  const { registerPuiModelPolicy } = await loadCore();
  const invalidPi = fakePi();
  const invalid = configFile(t, { schemaVersion: 1, providers: [] });
  registerPuiModelPolicy(invalidPi, { configPath: invalid });
  await invalidPi.emit("session_start", {}, restricted);
  assert.deepEqual(invalidPi.active(), []);
  assert.equal((await invalidPi.emit("tool_call", { toolName: "read" }, restricted)).block, true);

  const missingPi = fakePi();
  registerPuiModelPolicy(missingPi, { configPath: configFile(t, undefined) });
  await missingPi.emit("session_start", {}, restricted);
  assert.deepEqual(missingPi.active(), ["read", "bash", "subagent", "session_start"]);
});

test("entrypoint identifies the PUI model-policy extension", () => {
  const source = fs.readFileSync(path.join(repoRoot, "extensions", "pui-model-policy", "index.ts"), "utf8");
  assert.match(source, /registerPuiModelPolicy/);
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "extensions", "pui-model-policy", "package.json"), "utf8"));
  assert.equal(pkg.name, "pui-model-policy");
});
