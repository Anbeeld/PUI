const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const repoRoot = path.resolve(__dirname, "..");
const coreUrl = pathToFileURL(path.join(repoRoot, "extensions", "pui-skill-loader", "core.ts")).href;

async function loadCore() {
  return import(`${coreUrl}?test=${Date.now()}-${Math.random()}`);
}

function fakeType() {
  return {
    String(options = {}) { return { type: "string", ...options }; },
    Optional(schema) { return { ...schema, optional: true }; },
    Array(schema, options = {}) { return { type: "array", items: schema, ...options }; },
    Union(schemas, options = {}) { return { anyOf: schemas, ...options }; },
    Object(properties, options = {}) { return { type: "object", properties, ...options }; },
  };
}

function fakePi(activeTools = ["load_skill"]) {
  const handlers = new Map();
  let tool;
  return {
    on(name, handler) { handlers.set(name, handler); },
    registerTool(value) { tool = value; },
    getActiveTools() { return [...activeTools]; },
    handler(name) { return handlers.get(name); },
    get tool() { return tool; },
  };
}

function makeSkill(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-skill-loader-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baseDir = path.join(root, options.name || "prompting");
  const references = path.join(baseDir, "references");
  fs.mkdirSync(references, { recursive: true });
  const filePath = path.join(baseDir, "SKILL.md");
  fs.writeFileSync(filePath, options.body || "# Prompting\n\nFollow the prompting procedure.\n", "utf8");
  for (const [name, content] of Object.entries(options.references || {
    "revision.md": "# Revision\n\nRevise carefully.\n",
    "evaluation.md": "# Evaluation\n\nEvaluate behavior.\n",
  })) fs.writeFileSync(path.join(references, name), content, "utf8");
  return {
    name: options.name || "prompting",
    description: options.description || "Design AI-facing instructions.",
    filePath,
    baseDir,
    sourceInfo: {},
    disableModelInvocation: options.disableModelInvocation === true,
  };
}

function text(result) {
  return result.content.map((part) => part.type === "text" ? part.text : "").join("");
}

async function configure(pi, skill, prompt) {
  return pi.handler("before_agent_start")({
    prompt: "work",
    systemPrompt: prompt,
    systemPromptOptions: {
      selectedTools: pi.getActiveTools(),
      skills: [skill],
      cwd: skill.baseDir,
    },
  }, {});
}

test("structured prompts steer stock discovery tools without adding rules or changing custom snippets", async () => {
  const { registerPuiSkillLoader } = await loadCore();
  const pi = fakePi(["read", "grep", "find", "bash"]);
  registerPuiSkillLoader(pi, fakeType());
  const stock = {
    read: "Read file contents",
    grep: "Search file contents for patterns (respects .gitignore)",
    find: "Find files by glob pattern (respects .gitignore)",
    bash: "Execute bash commands (ls, grep, find, etc.)",
  };
  const start = (options) => pi.handler("before_agent_start")({ systemPromptOptions: options }, {});
  const options = { sections: {}, toolSnippets: { ...stock }, toolGuidelines: { read: ["User rule"] } };
  start(options);
  const once = structuredClone(options);
  start(options);
  assert.deepEqual(options, once);
  assert.deepEqual(options.toolGuidelines, { read: ["User rule"] });
  assert.deepEqual(options.toolSnippets, {
    read: "Read relevant lines (offset, limit)",
    grep: "Prefer for scoped content search (respects .gitignore)",
    find: "Prefer for globs in directories (respects .gitignore)",
    bash: "Run commands. Prefer rg for recursive shell searches if available",
  });
  for (const override of [{ customPrompt: "Custom" }, { forceSystemPrompt: "Forced" }]) {
    const custom = { sections: {}, ...override, toolSnippets: { ...stock } };
    start(custom);
    assert.deepEqual(custom.toolSnippets, stock);
  }
  const custom = { sections: {}, toolSnippets: { read: "Custom read", grep: "External search" } };
  start(custom);
  assert.deepEqual(custom.toolSnippets, { read: "Custom read", grep: "External search" });
});

test("Python pipe encoding defaults only on Windows without explicit overrides", async () => {
  const { defaultPythonIO } = await loadCore();
  for (const [platform, env] of [
    ["linux", {}], ["win32", { PYTHONIOENCODING: "cp1252" }], ["win32", { PYTHONUTF8: "0" }],
  ]) {
    const before = { ...env };
    defaultPythonIO(platform, env);
    assert.deepEqual(env, before);
  }
  const env = {};
  defaultPythonIO("win32", env);
  assert.deepEqual(env, { PYTHONIOENCODING: "utf-8" });
});

test("initial load returns SKILL.md and a compact sorted reference list", async (t) => {
  const { registerPuiSkillLoader, formatOriginalSkills } = await loadCore();
  const skill = makeSkill(t);
  const pi = fakePi();
  registerPuiSkillLoader(pi, fakeType());

  const original = formatOriginalSkills([skill]);
  const changed = await configure(pi, skill, `${original}\nCurrent working directory: ${skill.baseDir}`);
  assert.doesNotMatch(changed.systemPrompt, /At the start of each task and whenever the task or phase materially changes/);
  assert.doesNotMatch(changed.systemPrompt, /Pass `reference` as one listed filename or a list/);
  assert.doesNotMatch(changed.systemPrompt, /<location>|Use the read tool/);
  assert.match(changed.systemPrompt, /<name>prompting<\/name>/);

  const result = await pi.tool.execute("call-1", { name: "prompting" });
  assert.match(text(result), /Instructions:\n# Prompting/);
  assert.match(text(result), /Available references: evaluation\.md, revision\.md/);
  assert.match(text(result), /Reuse SKILL\.md above\. For needed references, call load_skill with the same name and a reference array of filenames\.$/);
  assert.equal(result.details.containsContent, true);
  assert.equal(result.details.kind, "skill");
});

test("skills without references do not suggest a reference call", async (t) => {
  const { registerPuiSkillLoader } = await loadCore();
  const pi = fakePi(["read", "load_skill"]);
  registerPuiSkillLoader(pi, fakeType());
  await configure(pi, makeSkill(t, { references: {} }), "work");
  const result = await pi.tool.execute("main", { name: "prompting" });
  assert.doesNotMatch(text(result), /Available references|reference array/);
});

test("the routing hint never displaces skill content at the line limit", async (t) => {
  const { registerPuiSkillLoader, MAX_OUTPUT_LINES } = await loadCore();
  const pi = fakePi();
  registerPuiSkillLoader(pi, fakeType());
  const body = "line\n".repeat(MAX_OUTPUT_LINES - 7) + "last";
  await configure(pi, makeSkill(t, { body }), "work");
  const result = text(await pi.tool.execute("main", { name: "prompting" }));
  assert.equal(result.split("\n").length, MAX_OUTPUT_LINES);
  assert.ok(result.endsWith(body + "\n\nAvailable references: evaluation.md, revision.md"));
});

test("routing policy is registered as constant base-system-prompt guidance", async () => {
  const { registerPuiSkillLoader } = await loadCore();
  const pi = fakePi();
  registerPuiSkillLoader(pi, fakeType());

  assert.deepEqual(pi.tool.promptGuidelines, [
    "At task start and each material task or phase change, select every skill whose description directly matches any part of the work. Skip adjacent skills. Inspect only enough to resolve unclear matches.",
    "Use `load_skill` instead of `read` or shell commands for SKILL.md and listed references, including repository skills.",
    "Before starting the work, follow each matching skill and load its required references. Batch filenames in one `reference` array per skill when they fit.",
    "Reuse skill and reference content already in context. Do not fetch it again through any tool unless fresh disk contents are needed for editing or verification.",
    "Use file tools for those fresh reads or unsupported assets. Resolve relative paths from the skill directory.",
  ]);
});

test("prompt rewrite changes only the discovered skill catalog", async (t) => {
  const { registerPuiSkillLoader, formatOriginalSkills } = await loadCore();
  const skill = makeSkill(t);
  const pi = fakePi();
  registerPuiSkillLoader(pi, fakeType());
  const footer = `Current working directory: ${skill.baseDir}`;
  const changed = await configure(pi, skill, `Preserve project instructions.${formatOriginalSkills([skill])}\n${footer}`);

  assert.ok(changed.systemPrompt.startsWith("Preserve project instructions."));
  assert.ok(changed.systemPrompt.endsWith(footer));
  assert.match(changed.systemPrompt, /<name>prompting<\/name>\n\s*<description>Design AI-facing instructions\.<\/description>/);
  assert.doesNotMatch(changed.systemPrompt, /use `load_skill`|Use the read tool|Before starting work that matches a description/);
});

test("tool metadata leads with skill selection and documents loading results", async () => {
  const { registerPuiSkillLoader } = await loadCore();
  const pi = fakePi();
  registerPuiSkillLoader(pi, fakeType());

  assert.match(pi.tool.description, /^Use instead of `read` for skill instructions and Markdown references\./);
  assert.match(pi.tool.description, /Exact `name` alone returns SKILL\.md, its directory and reference filenames/);
  assert.match(pi.tool.description, /one listed filename or an array \(no paths, `\.md` optional\)/);
  assert.match(pi.tool.description, /Includes the parent skill if absent from context/);
  assert.match(pi.tool.description, /already-loaded notice/);
  assert.equal(pi.tool.promptSnippet, "Load matching skills and required references before their work begins");
  assert.equal(pi.tool.promptGuidelines.length, 5);
});

test("reference accepts an optional .md suffix after the skill is loaded", async (t) => {
  const { registerPuiSkillLoader } = await loadCore();
  const skill = makeSkill(t);
  const pi = fakePi();
  registerPuiSkillLoader(pi, fakeType());
  await configure(pi, skill, `Current working directory: ${skill.baseDir}`);
  const loadedSkill = await pi.tool.execute("call-1", { name: "prompting" });

  const shortName = await pi.tool.execute("call-2", { name: "prompting", reference: "evaluation" });
  assert.match(text(shortName), /Loaded reference: prompting\/evaluation\.md/);
  assert.match(text(shortName), /# Evaluation/);
  assert.equal(shortName.details.reference, "evaluation.md");

  await pi.handler("context")({ messages: [
    { role: "toolResult", toolName: "load_skill", details: loadedSkill.details },
    { role: "toolResult", toolName: "load_skill", details: shortName.details },
  ] }, {});
  const duplicate = await pi.tool.execute("call-3", { name: "prompting", reference: "evaluation.md" });
  assert.equal(text(duplicate), 'Reference "prompting/evaluation.md" is already loaded.');
  assert.equal(duplicate.details.containsContent, false);
});

test("reference accepts a list of files in one call", async (t) => {
  const { registerPuiSkillLoader } = await loadCore();
  const skill = makeSkill(t);
  const pi = fakePi();
  registerPuiSkillLoader(pi, fakeType());
  await configure(pi, skill, `Current working directory: ${skill.baseDir}`);
  const loadedSkill = await pi.tool.execute("call-1", { name: "prompting" });

  const result = await pi.tool.execute("call-2", { name: "prompting", reference: ["evaluation", "revision"] });
  assert.match(text(result), /Loaded references from skill "prompting": evaluation\.md, revision\.md/);
  assert.match(text(result), /Loaded reference: prompting\/evaluation\.md/);
  assert.match(text(result), /# Evaluation/);
  assert.match(text(result), /Loaded reference: prompting\/revision\.md/);
  assert.match(text(result), /# Revision/);
  assert.deepEqual(result.details.references, ["evaluation.md", "revision.md"]);
  assert.equal(result.details.kind, "reference");
  assert.equal(result.details.containsContent, true);

  await pi.handler("context")({ messages: [
    { role: "toolResult", toolName: "load_skill", details: loadedSkill.details },
    { role: "toolResult", toolName: "load_skill", details: result.details },
  ] }, {});
  const again = await pi.tool.execute("call-3", { name: "prompting", reference: ["evaluation", "revision"] });
  assert.equal(text(again), 'References "prompting/evaluation.md", "prompting/revision.md" are already loaded.');
  assert.equal(again.details.containsContent, false);
});

test("reference list loads only missing files and notes already loaded ones", async (t) => {
  const { registerPuiSkillLoader } = await loadCore();
  const skill = makeSkill(t);
  const pi = fakePi();
  registerPuiSkillLoader(pi, fakeType());
  await configure(pi, skill, `Current working directory: ${skill.baseDir}`);
  const loadedSkill = await pi.tool.execute("call-1", { name: "prompting" });
  const single = await pi.tool.execute("call-2", { name: "prompting", reference: "evaluation" });
  await pi.handler("context")({ messages: [
    { role: "toolResult", toolName: "load_skill", details: single.details },
    { role: "toolResult", toolName: "load_skill", details: { puiSkillLoader: 1, kind: "skill", skill: "prompting", containsContent: true } },
  ] }, {});

  const result = await pi.tool.execute("call-3", { name: "prompting", reference: ["evaluation", "revision"] });
  assert.match(text(result), /Loaded reference: prompting\/revision\.md/);
  assert.match(text(result), /# Revision/);
  assert.match(text(result), /Already loaded: evaluation\.md/);
  assert.doesNotMatch(text(result), /# Evaluation/);
  assert.deepEqual(result.details.references, ["revision.md"]);

  await pi.handler("context")({ messages: [
    { role: "toolResult", toolName: "load_skill", details: loadedSkill.details },
    { role: "toolResult", toolName: "load_skill", details: result.details },
  ] }, {});
  const reloaded = await pi.tool.execute("call-4", { name: "prompting", reference: "evaluation" });
  assert.match(text(reloaded), /# Evaluation/);
});

test("reference lists are validated together before loading anything", async (t) => {
  const { registerPuiSkillLoader } = await loadCore();
  const skill = makeSkill(t);
  const pi = fakePi();
  registerPuiSkillLoader(pi, fakeType());
  await configure(pi, skill, `Current working directory: ${skill.baseDir}`);
  await pi.tool.execute("call-1", { name: "prompting" });

  await assert.rejects(
    () => pi.tool.execute("call-2", { name: "prompting", reference: ["evaluation", "missing"] }),
    /unavailable for skill "prompting".*Available references: evaluation\.md, revision\.md/s,
  );
  const evaluation = await pi.tool.execute("call-3", { name: "prompting", reference: "evaluation" });
  assert.match(text(evaluation), /# Evaluation/);
  await assert.rejects(
    () => pi.tool.execute("call-4", { name: "prompting", reference: ["../x", "revision"] }),
    /filename, not a path/,
  );
  await assert.rejects(
    () => pi.tool.execute("call-5", { name: "prompting", reference: [] }),
    /at least one reference/,
  );
});

test("duplicate references in one call are collapsed", async (t) => {
  const { registerPuiSkillLoader } = await loadCore();
  const skill = makeSkill(t);
  const pi = fakePi();
  registerPuiSkillLoader(pi, fakeType());
  await configure(pi, skill, `Current working directory: ${skill.baseDir}`);
  await pi.tool.execute("call-1", { name: "prompting" });

  const result = await pi.tool.execute("call-2", { name: "prompting", reference: ["revision", "revision.md"] });
  assert.match(text(result), /Loaded reference: prompting\/revision\.md/);
  assert.equal(result.details.reference, "revision.md");
});

test("reference requests include an unloaded parent skill", async (t) => {
  const { registerPuiSkillLoader } = await loadCore();
  const skill = makeSkill(t);
  const pi = fakePi();
  registerPuiSkillLoader(pi, fakeType());
  await configure(pi, skill, `Current working directory: ${skill.baseDir}`);

  const result = await pi.tool.execute("call-1", { name: "prompting", reference: ["evaluation", "revision"] });
  assert.match(text(result), /Loaded skill: prompting/);
  assert.doesNotMatch(text(result), /For needed references, call load_skill/);
  assert.match(text(result), /Instructions:\n# Prompting/);
  assert.match(text(result), /Loaded reference: prompting\/evaluation\.md/);
  assert.match(text(result), /Loaded reference: prompting\/revision\.md/);
  assert.equal(result.details.includesSkill, true);
  assert.deepEqual(result.details.references, ["evaluation.md", "revision.md"]);

  await pi.handler("context")({ messages: [{ role: "toolResult", toolName: "load_skill", details: result.details }] }, {});
  assert.equal(text(await pi.tool.execute("call-2", { name: "prompting" })), 'Skill "prompting" is already loaded.');
  assert.equal(
    text(await pi.tool.execute("call-3", { name: "prompting", reference: ["evaluation", "revision"] })),
    'References "prompting/evaluation.md", "prompting/revision.md" are already loaded.',
  );
});

test("reference loading rejects paths and unavailable files before loading the parent", async (t) => {
  const { registerPuiSkillLoader } = await loadCore();
  const skill = makeSkill(t);
  const pi = fakePi();
  registerPuiSkillLoader(pi, fakeType());
  await configure(pi, skill, `Current working directory: ${skill.baseDir}`);

  await assert.rejects(() => pi.tool.execute("call-1", { name: "prompting", reference: "../evaluation" }), /filename, not a path/);
  await assert.rejects(() => pi.tool.execute("call-2", { name: "prompting", reference: "missing" }), /Available references: evaluation\.md, revision\.md/);
  assert.match(text(await pi.tool.execute("call-3", { name: "prompting" })), /Instructions:\n# Prompting/);
});

test("context reconstruction reloads content removed by compaction or tree navigation", async (t) => {
  const { registerPuiSkillLoader } = await loadCore();
  const skill = makeSkill(t);
  const pi = fakePi();
  registerPuiSkillLoader(pi, fakeType());
  await configure(pi, skill, `Current working directory: ${skill.baseDir}`);

  const loaded = await pi.tool.execute("call-1", { name: "prompting" });
  await pi.handler("context")({ messages: [{ role: "toolResult", toolName: "load_skill", details: loaded.details }] }, {});
  assert.equal(text(await pi.tool.execute("call-2", { name: "prompting" })), 'Skill "prompting" is already loaded.');

  await pi.handler("context")({ messages: [] }, {});
  assert.match(text(await pi.tool.execute("call-3", { name: "prompting" })), /Instructions:\n# Prompting/);
});

test("reference reload includes its parent after the skill leaves context", async (t) => {
  const { registerPuiSkillLoader } = await loadCore();
  const skill = makeSkill(t);
  const pi = fakePi();
  registerPuiSkillLoader(pi, fakeType());
  await configure(pi, skill, `Current working directory: ${skill.baseDir}`);
  await pi.tool.execute("call-1", { name: "prompting" });
  const reference = await pi.tool.execute("call-2", { name: "prompting", reference: "evaluation" });

  await pi.handler("context")({ messages: [{ role: "toolResult", toolName: "load_skill", details: reference.details }] }, {});
  const reloaded = await pi.tool.execute("call-3", { name: "prompting", reference: "evaluation" });
  assert.match(text(reloaded), /Loaded skill: prompting/);
  assert.match(text(reloaded), /Loaded reference: prompting\/evaluation\.md/);
  assert.equal(reloaded.details.includesSkill, true);
});

test("prompt rewrite replaces a noncanonical skill block instead of retaining read guidance", async (t) => {
  const { registerPuiSkillLoader, formatOriginalSkills } = await loadCore();
  const skill = makeSkill(t);
  const pi = fakePi();
  registerPuiSkillLoader(pi, fakeType());
  const modified = formatOriginalSkills([skill]).replace(
    "The following skills provide specialized instructions for specific tasks.",
    "Available specialist instructions:",
  );
  const changed = await configure(pi, skill, `${modified}\nCurrent working directory: ${skill.baseDir}`);
  assert.doesNotMatch(changed.systemPrompt, /use `load_skill`|Use the read tool|<location>/);
  assert.equal((changed.systemPrompt.match(/<available_skills>/g) || []).length, 1);
});

test("prompt rewrite is idempotent over an already rewritten block", async (t) => {
  const { registerPuiSkillLoader } = await loadCore();
  const skill = makeSkill(t);
  const pi = fakePi();
  registerPuiSkillLoader(pi, fakeType());
  const first = await configure(pi, skill, `Current working directory: ${skill.baseDir}`);
  const second = await configure(pi, skill, `First section.\n\n${first.systemPrompt}`);
  assert.equal((second.systemPrompt.match(/<available_skills>/g) || []).length, 1);
  assert.equal(second.systemPrompt.split("Available skills:").length - 1, 1);
});

test("Pi 1.10 projects skills per request as the loader deactivates and reactivates", async (t) => {
  const { registerPuiSkillLoader } = await loadCore();
  const skill = makeSkill(t);
  const active = ["read", "load_skill"];
  const pi = fakePi(active);
  registerPuiSkillLoader(pi, fakeType());
  const sections = { project_context: "Retain this" };
  const result = await pi.handler("before_agent_start")({
    systemPrompt: "Rendered prompt",
    systemPromptOptions: { skills: [skill], sections },
  });
  assert.equal(result, undefined);
  assert.deepEqual(sections, { project_context: "Retain this" });
  const stock = "<skills>Use the read tool <location>demo</location></skills>";
  const messages = [
    { role: "system", sections: { ...sections, skills: stock }, toolsAdded: [{ name: "read" }] },
    { role: "user", content: "Turn" },
    { role: "system", sections: { skills: null, rules: "New rules" } },
    { role: "system", sections: { skills: stock }, toolsRemoved: [{ name: "bash" }] },
  ];
  const original = structuredClone(messages);
  for (const enabled of [true, false, true]) {
    active.splice(1, 1, ...(enabled ? ["load_skill"] : []));
    const request = await pi.handler("context_with_system")({ messages });
    assert.deepEqual(messages, original);
    if (!enabled) {
      assert.equal(request, undefined);
      continue;
    }
    const projected = request.messages;
    assert.match(projected[0].sections.skills, /<name>prompting<\/name>/);
    assert.doesNotMatch(JSON.stringify(projected), /<location>|Use the read tool/);
    assert.equal(JSON.stringify(projected).match(/<available_skills>/g).length, 1);
    assert.equal(projected[0].sections.project_context, "Retain this");
    assert.deepEqual(projected[0].toolsAdded, messages[0].toolsAdded);
    assert.equal(projected[1], messages[1]);
    assert.deepEqual(projected[2].sections, { rules: "New rules" });
    assert.equal(Object.hasOwn(projected[3].sections, "skills"), false);
    assert.deepEqual(projected[3].toolsRemoved, messages[3].toolsRemoved);
  }
});

test("forced Pi prompts retain their skills wrapper without file-reader guidance", async (t) => {
  const { registerPuiSkillLoader } = await loadCore();
  const skill = makeSkill(t);
  const pi = fakePi();
  registerPuiSkillLoader(pi, fakeType());
  for (const reader of ["Use bash to load", "Use the read tool to load", "Load"]) {
    const systemPrompt = `Intro\n\n<skills>\nThe following skills provide specialized instructions for specific tasks.\n${reader} a skill's file when the task matches its description.\n\n<available_skills>old</available_skills>\n</skills>\n\n<cwd>keep</cwd>`;
    const result = await pi.handler("before_agent_start")({
      systemPrompt, systemPromptOptions: { skills: [skill], sections: {}, forceSystemPrompt: systemPrompt },
    });
    assert.match(result.systemPrompt, /^Intro\n\n<skills>\nAvailable skills:/);
    assert.match(result.systemPrompt, /<\/available_skills>\n<\/skills>\n\n<cwd>keep<\/cwd>$/);
    assert.doesNotMatch(result.systemPrompt, /a skill's file/);
  }
});

test("prompt rewrite is gated by active loader and model-invocable skills", async (t) => {
  const { registerPuiSkillLoader, formatOriginalSkills } = await loadCore();
  const skill = makeSkill(t);
  const original = `${formatOriginalSkills([skill])}\nCurrent working directory: ${skill.baseDir}`;

  const inactive = fakePi([]);
  registerPuiSkillLoader(inactive, fakeType());
  assert.equal((await configure(inactive, skill, original)).systemPrompt, original);

  const disabled = fakePi();
  registerPuiSkillLoader(disabled, fakeType());
  const disabledSkill = { ...skill, disableModelInvocation: true };
  assert.equal((await configure(disabled, disabledSkill, "custom prompt")).systemPrompt, "custom prompt");
});

test("oversized skill and reference content fails without partial output", async (t) => {
  const { registerPuiSkillLoader, MAX_OUTPUT_BYTES } = await loadCore();
  const skill = makeSkill(t, { body: "x".repeat(MAX_OUTPUT_BYTES + 1) });
  const pi = fakePi();
  registerPuiSkillLoader(pi, fakeType());
  await configure(pi, skill, `Current working directory: ${skill.baseDir}`);
  await assert.rejects(() => pi.tool.execute("call-1", { name: "prompting" }), /exceeds the load_skill output limit.*No partial content was loaded/s);
});
