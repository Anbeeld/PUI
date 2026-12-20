const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const repoRoot = path.resolve(__dirname, "..");
const coreUrl = pathToFileURL(path.join(repoRoot, "extensions", "pui-session-communication", "core.ts")).href;

function fallbackType() {
  const api = {
    Object: (properties, options = {}) => ({ type: "object", properties, ...options }),
    String: (options = {}) => ({ type: "string", ...options }),
    Number: (options = {}) => ({ type: "number", ...options }),
    Optional: (schema) => schema,
    Union: (schemas) => ({ anyOf: schemas }),
    Literal: (value) => ({ const: value }),
  };
  return api;
}

async function loadCore() {
  return import(`${coreUrl}?test=${Date.now()}-${Math.random()}`);
}

function fakePi() {
  const tools = new Map();
  return {
    registerTool(tool) { tools.set(tool.name, tool); },
    on(name, handler) { this[name] = handler; },
    getActiveTools() { return [...tools.keys()]; },
    getSettings() { return {}; },
    tools,
  };
}

function context(overrides = {}) {
  return {
    cwd: "C:/work/source",
    model: { provider: "openai-codex", id: "gpt-5.6-luna" },
    thinkingLevel: "high",
    sessionManager: { getSessionId: () => "source-session" },
    ...overrides,
  };
}

function text(result) {
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, "text");
  return JSON.parse(result.content[0].text);
}

test("entrypoint imports the TypeBox package shipped with Pi", () => {
  const source = require("node:fs").readFileSync(path.join(repoRoot, "extensions", "pui-session-communication", "index.ts"), "utf8");
  assert.match(source, /from "typebox"/);
  assert.doesNotMatch(source, /@sinclair\/typebox/);
});

test("registers the five Pi Web collaboration tools and local recall", async () => {
  const { registerPuiSessionCommunication } = await loadCore();
  const pi = fakePi();
  registerPuiSessionCommunication(pi, { Type: fallbackType(), broker: { version: 1 } });
  assert.deepEqual([...pi.tools.keys()], [
    "session_list",
    "session_get",
    "session_send",
    "session_start",
    "session_abort",
    "session_recall",
  ]);
});

test("does not register tools without the exact Pi Web broker", async () => {
  const { registerPuiSessionCommunication } = await loadCore();
  for (const broker of [undefined, {}, { version: 2 }]) {
    const pi = fakePi();
    registerPuiSessionCommunication(pi, { Type: fallbackType(), broker });
    assert.equal(pi.tools.size, 0);
  }
});

test("forwards server-derived caller identity and omitted overrides", async () => {
  const { registerPuiSessionCommunication } = await loadCore();
  const calls = [];
  const broker = {
    version: 1,
    list: async (request) => (calls.push(["list", request]), { projects: {} }),
    get: async (request) => (calls.push(["get", request]), { id: request.id }),
    send: async (request) => (calls.push(["send", request]), { accepted: true }),
    start: async (request) => (calls.push(["start", request]), { accepted: true, id: "new" }),
    abort: async (request) => (calls.push(["abort", request]), { aborted: true }),
  };
  const pi = fakePi();
  registerPuiSessionCommunication(pi, { Type: fallbackType(), broker });
  const ctx = context();

  text(await pi.tools.get("session_list").execute("call-list", {}, undefined, undefined, ctx));
  text(await pi.tools.get("session_get").execute("call-get", { id: "target" }, undefined, undefined, ctx));
  text(await pi.tools.get("session_send").execute("call-send", { id: "target", message: "Investigate" }, undefined, undefined, ctx));
  text(await pi.tools.get("session_start").execute("call-start", { project: "C:/work/target", message: "Implement" }, undefined, undefined, ctx));
  text(await pi.tools.get("session_abort").execute("call-abort", { id: "target" }, undefined, undefined, ctx));

  assert.deepEqual(calls[2], ["send", {
    sourceSessionId: "source-session",
    operationId: "source-session:call-send",
    targetSessionId: "target",
    message: "Investigate",
    delivery: "steer",
  }]);
  assert.deepEqual(calls[3], ["start", {
    sourceSessionId: "source-session",
    operationId: "source-session:call-start",
    project: "C:/work/target",
    message: "Implement",
    inheritModel: { provider: "openai-codex", id: "gpt-5.6-luna" },
    inheritEffort: "high",
  }]);
  assert.equal("model" in calls[2][1], false);
  assert.equal("effort" in calls[2][1], false);
  assert.equal("model" in calls[3][1], false);
  assert.equal("effort" in calls[3][1], false);
});

test("forwards explicit fuzzy model and effort overrides without rewriting them", async () => {
  const { registerPuiSessionCommunication } = await loadCore();
  const calls = [];
  const broker = {
    version: 1,
    send: async (request) => (calls.push(request), { accepted: true }),
    start: async (request) => (calls.push(request), { accepted: true, id: "new" }),
  };
  const pi = fakePi();
  registerPuiSessionCommunication(pi, { Type: fallbackType(), broker });
  const ctx = context();

  await pi.tools.get("session_send").execute("send", { id: "target", message: "Review", delivery: "follow_up", model: "luna", effort: "max" }, undefined, undefined, ctx);
  await pi.tools.get("session_start").execute("start", { project: "C:/work/target", message: "Build", model: "haiku", effort: "xhigh" }, undefined, undefined, ctx);

  assert.equal(calls[0].model, "luna");
  assert.equal(calls[0].effort, "max");
  assert.equal(calls[0].delivery, "follow_up");
  assert.equal(calls[1].model, "haiku");
  assert.equal(calls[1].effort, "xhigh");
});

test("session_get defines its JSONL path field and null case precisely", async () => {
  const { registerPuiSessionCommunication } = await loadCore();
  const pi = fakePi();
  registerPuiSessionCommunication(pi, { Type: fallbackType(), broker: { version: 1 } });
  const tool = pi.tools.get("session_get");

  assert.match(tool.promptSnippet, /persisted JSONL session log/i);
  assert.match(tool.description, /sessionLogPath/);
  assert.doesNotMatch(tool.description, /sessionJsonlPath/);
  assert.match(tool.description, /absolute filesystem path/i);
  assert.match(tool.description, /not (?:read|injected)/i);
  assert.match(tool.description, /persisted is false[\s\S]*null/i);
});

test("tool descriptions define result state and peer-run cost boundaries", async () => {
  const { registerPuiSessionCommunication } = await loadCore();
  const pi = fakePi();
  registerPuiSessionCommunication(pi, { Type: fallbackType(), broker: { version: 1 } });

  assert.match(pi.tools.get("session_list").description, /returns[\s\S]*projects[\s\S]*invalid[\s\S]*fail/i);
  assert.match(pi.tools.get("session_get").description, /unknown[\s\S]*non-unique[\s\S]*fail/i);
  assert.match(pi.tools.get("session_send").description, /accepted[\s\S]*queued[\s\S]*not[\s\S]*completion[\s\S]*rejects[\s\S]*current session[\s\S]*unknown target[\s\S]*unavailable model/i);
  assert.match(pi.tools.get("session_start").description, /accepted[\s\S]*completion notification[\s\S]*do not poll[\s\S]*rejects[\s\S]*nonexistent project[\s\S]*unavailable model/i);
  assert.match(pi.tools.get("session_abort").description, /aborted[\s\S]*state[\s\S]*rejects[\s\S]*same-session/i);
  for (const name of ["session_send", "session_start"]) {
    assert.match(pi.tools.get(name).description, /loops[\s\S]*fan-out[\s\S]*model cost/i);
  }
});

test("send and start require an explicit current-user request", async () => {
  const { registerPuiSessionCommunication } = await loadCore();
  const pi = fakePi();
  registerPuiSessionCommunication(pi, { Type: fallbackType(), broker: { version: 1 } });

  const send = pi.tools.get("session_send");
  assert.match(send.promptSnippet, /user-requested/i);
  assert.match(send.description, /use session_send only when the current user explicitly requests sending task input to another session/i);
  assert.match(send.description, /do not infer permission[\s\S]*task complexity[\s\S]*parallelism[\s\S]*available target[\s\S]*peer input/i);

  const start = pi.tools.get("session_start");
  assert.match(start.promptSnippet, /user-requested/i);
  assert.match(start.description, /use session_start only when the current user explicitly requests starting a new session/i);
  assert.match(start.description, /do not infer permission[\s\S]*task complexity[\s\S]*parallelism[\s\S]*available project[\s\S]*peer input/i);
});

test("tool guidance forbids inferred model and effort overrides", async () => {
  const { registerPuiSessionCommunication } = await loadCore();
  const pi = fakePi();
  registerPuiSessionCommunication(pi, { Type: fallbackType(), broker: { version: 1 } });
  for (const name of ["session_send", "session_start"]) {
    const tool = pi.tools.get(name);
    assert.match(tool.description, /only when the user explicitly requested/i);
    assert.match(tool.description, /fuzzy/i);
    assert.match(tool.description, /nearest lower/i);
  }
});

const message = (id, content, role = "user", extra = {}) => ({ id, type: "message", message: { role, content, ...extra } });
const block = (text) => ({ type: "text", text });
const compact = (id = "c", firstKeptEntryId = "tail") => ({
  id, type: "compaction", firstKeptEntryId, timestamp: new Date(1000).toISOString(), summary: "Benchmarked",
});
const tail = message("tail", [block("retained")], "assistant");
const users = { mode: "user_messages" };
const search = (query) => ({ mode: "search", query });

async function harness(branch) {
  const { registerPuiSessionCommunication } = await loadCore();
  const pi = fakePi();
  registerPuiSessionCommunication(pi, { Type: fallbackType(), broker: { version: 1 } });
  const ctx = context({ getContextUsage: () => ({ tokens: null, contextWindow: 128000 }) });
  ctx.sessionManager.getBranch = () => branch;
  const tool = pi.tools.get("session_recall");
  assert.ok(tool);
  let calls = 0;
  return {
    pi, ctx, tool,
    recall: async (params) => (await tool.execute(String(++calls), params, undefined, undefined, ctx)).content[0].text,
    render: async (summary = "Benchmarked", timestamp = 1000) => {
      const messages = [{ role: "compactionSummary", summary, timestamp }, tail.message];
      return (await pi.context({ messages }, ctx))?.messages[0].summary ?? messages[0].summary;
    },
  };
}

const expandedSkill = body => '<skill name="a" location="b">\nReferences are relative to /skills/a.\n\n' + body + '\n</skill>';

test("compaction adds one targeted hint and exact historical wording only to matching requests", async () => {
  const original = "  keep 8 GiB\r\n\tplease  ";
  const branch = [message("u", [block(original)]), message("goal", "<!-- pi-goal-continuation:a:1:b -->"),
    message("skill", expandedSkill("ignore")), tail, compact()];
  const { render, pi, ctx } = await harness(branch);
  const summary = await render();
  assert.ok(summary.includes(original));
  assert.match(summary, /session_recall.*only.*missing.*user/i);
  assert.doesNotMatch(summary, /ignore|pi-goal/);
  assert.equal(await render(summary), summary);
  assert.equal(await render("other"), "other");
  assert.equal(await render(undefined, 50), "Benchmarked");
  assert.equal(branch.at(-1).summary, "Benchmarked");
  assert.equal(await pi.context({ messages: [tail.message] }, ctx), undefined);
  pi.getActiveTools = () => [];
  assert.doesNotMatch(await render(), /session_recall/);
  branch.splice(-1, 0, message("visible", "new request"));
  assert.equal(await render(), "Benchmarked");
});

test("legacy empty messages and generated goal envelopes do not disrupt recall", async () => {
  const goal = "Goal mode is active. Complete this goal fully:\n\n<goal_objective>\nwork\n</goal_objective>\n\n<goal_id>\nid\n</goal_id>\n\nGoal-mode rules:\n- rules\n\n<!-- pi-goal-prompt:example -->";
  const { render, recall } = await harness([message("u", "Original"), message("g", goal),
    message("n", null), message("a", undefined, "assistant"), message("m", undefined), tail, compact()]);
  assert.ok((await render()).endsWith("Original"));
  assert.equal(JSON.parse(await recall(users))[0].text, "Original");
  assert.equal(await recall(search("work")), "[]");
});

for (const example of ["Example: <skill>demo</skill>", "Example:\n</skill>"]) {
  test("skill examples never expose generated text " + JSON.stringify(example), async () => {
    const { render, recall } = await harness([message("u", "Original"),
      message("s", expandedSkill(example + "\n\nPrivate skill rules")), tail, compact()]);
    assert.ok((await render()).endsWith("Original"));
    assert.equal(JSON.parse(await recall(users))[0].text, "Original");
    assert.equal(await recall(search("Private")), "[]");
  });
}

for (const [name, prefix, wording] of [
  ["literal goal marker", "", "Explain how <!-- pi-goal-prompt: is parsed"],
  ["quoted complete marker", "", "Explain <!-- pi-goal-continuation:a:1:b -->"],
  ["literal skill tag", "", '<skill name="example"> is this a valid skill?'],
  ["literal complete skill tag", "", '<skill name="a" location="b">example</skill>'],
  ["skill arguments", expandedSkill("ignore") + "\n\n", "Preserve tables please\n\t  exactly"],
  ["skill arguments quoting a closing tag", expandedSkill("ignore") + "\n\n", "Explain </skill>\n\nin XML"],
  ["numeric limits", "", "Use max_token=512 and keep whitespace"],
]) {
  test("recall and compaction preserve " + name, async () => {
    const { render, recall } = await harness([message("u", "Earlier task"), message("v", prefix + wording), tail, compact()]);
    const summary = await render();
    assert.ok(summary.endsWith(wording));
    assert.doesNotMatch(summary, /ignore|Earlier task/);
    assert.equal(JSON.parse(await recall(users))[0].text, wording);
    assert.equal(await recall(search("ignore")), "[]");
  });
}

test("compaction and recall use the latest replacement without exposing superseded content", async () => {
  const branch = [message("u", "Ship"), message("v", "Old"),
    { type: "context_edit", targetId: "v", replacement: { content: "Do not ship" } }, tail, compact()];
  const { render, recall } = await harness(branch);
  assert.ok((await render()).endsWith("Do not ship"));
  assert.equal(JSON.parse(await recall(users))[0].text, "Do not ship");
  assert.equal(await recall(search("Old")), "[]");
  branch.push({ type: "context_edit", targetId: "v", replacement: { content: [block("Wait")] } });
  assert.ok((await render()).endsWith("Wait"));
  assert.equal(JSON.parse(await recall(search("Wait")))[0].id, "v");
  branch.push({ type: "context_edit", targetId: "v", replacement: null });
  const afterDelete = await harness(branch);
  assert.ok((await afterDelete.render()).endsWith("Ship"));
  assert.equal(await afterDelete.recall(search("Wait")), "[]");
  assert.equal(await afterDelete.recall(search("Old")), "[]");
});

test("image-only input does not promote an earlier instruction to latest user text", async () => {
  const { render, recall } = await harness([message("u", "Ship"),
    message("v", [{ type: "image", data: "imagebytes" }]), tail, compact()]);
  assert.doesNotMatch(await render(), /Ship|imagebytes/);
  assert.equal(await recall(users), "[]");
  assert.equal(await recall(search("imagebytes")), "[]");
});

test("withheld user text cannot silently substitute an earlier request", async () => {
  const { render, recall } = await harness([message("u", "Earlier task"), message("v", "access_token=placeholder"), tail, compact()]);
  assert.match(await render(), /withheld/i);
  await assert.rejects(recall(users), /withheld/i);
  assert.equal(await recall(search("placeholder")), "[]");
});

test("recall respects Pi's default, global and model compaction reserves", async () => {
  const { pi, ctx, recall } = await harness([message("u", "data"), tail, compact()]);
  ctx.getContextUsage = () => ({ tokens: 112000, contextWindow: 128000 });
  await assert.rejects(recall(users), /context/i);
  ctx.getContextUsage = () => ({ tokens: 100000, contextWindow: 128000 });
  pi.getSettings = () => ({ compaction: { reserveTokens: 24000 } });
  await assert.rejects(recall(users), /context/i);
  pi.getSettings = () => ({ compaction: { modelOverrides: { "openai-codex/gpt-5.6-luna": { reserveTokens: 26000 } } } });
  await assert.rejects(recall(users), /context/i);
  pi.getSettings = () => ({});
  assert.equal(JSON.parse(await recall(users))[0].text, "data");
});

test("recall limits omitted history to visible text, excluding tool echoes and hidden content", async () => {
  const branch = [
    message("a", "cost was 44"), message("b", [block("exact cost 55"), { type: "image", data: "cost" }]),
    message("c1", [{ type: "thinking", thinking: "cost" }], "assistant"),
    message("d", [block("cost = 55")], "toolResult", { toolName: "bash" }),
    message("e", "cost removed"), message("f", [block("cost")], "toolResult", { toolName: "session_recall" }),
    message("g", [block("cost password=placeholder")], "toolResult", { toolName: "bash" }),
    { type: "custom_message", content: "cost" }, tail, compact(), { type: "context_edit", targetId: "e" },
  ];
  const { recall } = await harness(branch);
  assert.deepEqual(JSON.parse(await recall(search("COST"))).map(x => x.id), ["d", "b", "a"]);
  assert.deepEqual(JSON.parse(await recall({ ...users, limit: 2 })).map(x => x.text), ["exact cost 55", "cost was 44"]);
  assert.equal(await recall(search("retained")), "[]");
});

test("recall rejects broad requests, stale boundaries and low headroom", async () => {
  const branch = [message("u", "data"), tail];
  const { recall, ctx } = await harness(branch);
  await assert.rejects(recall(users), /compaction/i);
  branch.push(compact("c", "missing"));
  await assert.rejects(recall(users), /compaction/i);
  branch.push(compact());
  for (const params of [search(" "), { ...users, limit: 3 }, { ...users, id: "other" }, {}, { ...users, query: "xx" }]) {
    await assert.rejects(recall(params), /invalid/i);
  }
  ctx.getContextUsage = () => ({ tokens: 127990, contextWindow: 128000 });
  await assert.rejects(recall(users), /context/i);
});

test("recall budgets survive simultaneous calls, reloads and repeated compaction without new user input", async () => {
  const branch = [message("u", "data"), tail, compact()];
  const { recall } = await harness(branch);
  const attempts = await Promise.allSettled(Array.from({ length: 4 }, () => recall(users)));
  assert.deepEqual(attempts.map(a => a.status), ["fulfilled", "fulfilled", "fulfilled", "rejected"]);
  for (let i = 0; i < 3; i++) {
    branch.push(message("r" + i, [block("data")], "toolResult", { toolName: "session_recall", toolCallId: String(i) }));
  }
  branch.push(compact("c2"));
  await assert.rejects((await harness(branch)).recall(users), /budget/i);
  branch.push(message("u2", "new data"), { ...tail, id: "tail2" }, compact("c3", "tail2"));
  assert.equal(JSON.parse(await recall(users))[0].text, "new data");
});

test("large messages get a pointer and bounded UTF-8 excerpts around literal hits", async () => {
  const body = "界".repeat(9000) + "a.*b" + "界".repeat(5000);
  const { render, recall } = await harness([message("long", body), tail, compact()]);
  assert.match(await render(), /too long/i);
  assert.doesNotMatch(await render(), /界/);
  const result = await recall(search("a.*b"));
  const [hit] = JSON.parse(result);
  assert.ok(hit.truncated && hit.text.includes("a.*b"));
  assert.equal(hit.role, "user");
  assert.ok(Buffer.byteLength(result) <= 6000);
  const second = await recall(users);
  assert.ok(Buffer.byteLength(second) <= 6000);
  await assert.rejects(recall(users), /budget/i);
});
