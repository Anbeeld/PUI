"use strict";

// Runs in its own process with a disposable HOME and no installed extensions.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { createRequire, syncBuiltinESMExports } = require("node:module");

async function verifyTool(root, skills) {
  const { Type } = await import(pathToFileURL(createRequire(path.join(root, "package.json")).resolve("typebox")));
  const { registerPuiSkillLoader } = await import("../extensions/pui-skill-loader/core.ts");
  let tool;
  const handlers = {};
  registerPuiSkillLoader({
    getActiveTools: () => ["read", "load_skill"],
    on: (name, handler) => { handlers[name] = handler; },
    registerTool: (value) => { tool = value; },
  }, Type);
  const { buildSystemPromptSections } = await import(pathToFileURL(path.join(root, "dist/core/system-prompt.js")));
  const options = {
    cwd: root, sections: {}, skills, selectedTools: ["read", tool.name],
    toolSnippets: { read: "Read file contents", [tool.name]: tool.promptSnippet },
    toolGuidelines: { read: ["Use read to examine files instead of cat or sed."], [tool.name]: tool.promptGuidelines },
  };
  handlers.before_agent_start({ systemPromptOptions: options });
  const sections = buildSystemPromptSections(options);
  const projected = handlers.context_with_system({ messages: [{ role: "system", sections }] });
  const prompt = projected.messages[0].sections;
  assert.doesNotMatch(prompt.skills, /Use the read tool/);
  assert.match(prompt.rules, /Use `load_skill` instead of `read` or shell commands/);
  assert.match(prompt.rules, /Reuse skill and reference content already in context/);
  const params = { name: "sample-claude" };
  assert.match((await tool.execute("a", params)).content[0].text, /repo procedure/);
  assert.match((await tool.execute("b", { ...params, reference: "notes" })).content[0].text, /repo reference/);
  const policy = Symbol.for("pui.model-policy.v1");
  globalThis[policy] = { isSkillProhibited: (_, name) => name === params.name };
  try {
    await assert.rejects(tool.execute("c", params, undefined, undefined, { model: { id: "test" } }), /unavailable/);
  } finally {
    delete globalThis[policy];
  }
}

// Exercise the published tool factories in isolation. Keep Pi's real scheduler
// and replace only the model and I/O so no shell or account is required.
async function verifyScheduling(root, factories, cwd) {
  const resolve = createRequire(path.join(root, "package.json")).resolve;
  const core = path.dirname(resolve("@earendil-works/pi-agent-core/package.json"));
  const { runAgentLoop } = await import(pathToFileURL(path.join(core, "dist/index.js")));
  const tools = ["Bash", "PowerShell", "Write", "Edit", "Read", "Grep", "Find", "Ls"]
    .map(name => factories["create" + name + "Tool"](cwd));
  const trace = [];
  for (const tool of tools) {
    const serial = ["bash", "powershell", "write", "edit"].includes(tool.name);
    assert.equal(tool.executionMode === "sequential", serial, tool.name);
    tool.parameters = { type: "object", properties: {} };
    tool.execute = async (id) => {
      trace.push("start " + id);
      await new Promise(resolve => setImmediate(resolve));
      trace.push("end " + id);
      return { content: [{ type: "text", text: "ok" }] };
    };
  }
  for (const pair of [["write", "bash"], ["edit", "powershell"], ["write", "read"], ["read", "read"]]) {
    trace.length = 0;
    let first = true;
    const stream = () => {
      const content = first ? pair.map((name, i) => ({ type: "toolCall", id: String(i), name, arguments: {} })) : [];
      first = false;
      return Object.assign([], { result: () => ({ role: "assistant", content, stopReason: content.length ? "toolUse" : "stop" }) });
    };
    await runAgentLoop([{ role: "user", content: "test" }], { messages: [], tools },
      { model: {}, convertToLlm: messages => messages }, () => {}, undefined, stream);
    assert.deepEqual(trace, pair[0] === "read"
      ? ["start 0", "start 1", "end 0", "end 1"]
      : ["start 0", "end 0", "start 1", "end 1"], pair.join(" + "));
  }
}

async function verify(root, mode) {
  const home = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "pui-skills-"));
  process.on("exit", () => fs.rmSync(home, { recursive: true, force: true }));
  process.env.HOME = process.env.USERPROFILE = home;
  process.env.PI_CODING_AGENT_DIR = path.join(home, ".pi", "agent");
  // Pi's native trust probe walks above Git roots. On Windows TEMP can sit
  // under a real user profile with its own .agents/skills directory.
  const exists = fs.existsSync;
  fs.existsSync = file => !(typeof file === "string" && !file.startsWith(home + path.sep)
    && file.endsWith(path.join(".agents", "skills"))) && exists(file);
  syncBuiltinESMExports();
  const load = file => import(pathToFileURL(path.join(root, "dist", file)));
  const bundle = mode === "cli";
  const cli = bundle && await load("bundle/chunks/chunk-A6IMDCBN.js");
  await verifyScheduling(root, cli || await load("core/tools/index.js"), home);
  const { DefaultResourceLoader } = cli || await load("core/resource-loader.js");
  const { SettingsManager } = cli || await load("core/settings-manager.js");
  const { hasTrustRequiringProjectResources } = await load(bundle ? "bundle/chunks/chunk-NNJPE6BD.js" : "core/trust-manager.js");
  const repo = path.join(home, "outside", "project");
  const cwd = path.join(repo, "nested");
  const agentDir = path.join(home, ".pi", "agent");
  function write(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  }
  function add(base, dir, name) {
    const file = path.join(base, dir, "skills", name, "SKILL.md");
    write(file, `---\nname: ${name}\ndescription: sample\n---\nrepo procedure\n`);
    return file;
  }
  async function open(projectTrusted, noSkills = false) {
    const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
    const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noSkills, noExtensions: true });
    await loader.reload();
    return loader;
  }
  fs.mkdirSync(cwd, { recursive: true });
  add(home, ".codex", "private");
  add(path.dirname(repo), ".github", "outside");
  assert.equal(hasTrustRequiringProjectResources(cwd), false);
  fs.mkdirSync(path.join(repo, ".git"));
  assert.deepEqual((await open(true)).getSkills().skills, []);
  for (const dir of ["claude", "github", "gemini", "codex"]) {
    const file = add(repo, "." + dir, "sample-" + dir);
    if (dir === "claude") write(path.join(path.dirname(file), "references", "notes.md"), "repo reference");
  }
  assert.equal(hasTrustRequiringProjectResources(cwd), true, mode + " must gate repository skills on trust");
  const nested = add(cwd, ".claude", "sample-claude");
  write(path.join(path.dirname(nested), "references", "notes.md"), "repo reference");
  const denied = add(cwd, ".github", "denied");
  fs.symlinkSync(path.join(home, ".codex", "skills", "private"), path.join(cwd, ".github", "skills", "private"), "junction");
  assert.deepEqual((await open(false)).getSkills().skills, []);
  const native = add(repo, ".agents", "shared");
  add(cwd, ".claude", "shared");
  add(home, ".gemini", "personal");
  add(home, ".gemini", "sample-claude");
  add(repo, "extra", "explicit");
  write(path.join(agentDir, "settings.json"), JSON.stringify({ skills: ["~/.gemini/skills"] }));
  write(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ skills: ["../../extra/skills", "-" + denied.replaceAll("\\", "/")] }));
  assert.deepEqual((await open(true, true)).getSkills().skills, []);
  const loader = await open(true);
  const { skills } = loader.getSkills();
  assert.deepEqual(skills.map(s => s.name).sort(), [
    "explicit", "personal", "sample-claude", "sample-codex", "sample-gemini", "sample-github", "shared",
  ]);
  assert.equal(skills.find(s => s.name === "shared").filePath, native);
  assert.equal(skills.find(s => s.name === "sample-claude").filePath, nested);
  await verifyTool(root, skills);
  add(cwd, ".github", "late");
  await loader.reload();
  assert.ok(loader.getSkills().skills.some(s => s.name === "late"));
  console.log(mode + " tool scheduling, repository skill trust, discovery and load_skill passed");
}

verify(...process.argv.slice(2)).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
