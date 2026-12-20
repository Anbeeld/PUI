"use strict";

// Called by verify-prompt-patches after applying the patch in a disposable npm install.
// No transcript, account, model server or credential from the caller is used.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { setTimeout: delay } = require("node:timers/promises");
const { upstream } = require("../stack.json");

const cases = {
  ordinary: ["windows", "linux", "proposal", "report"],
  local: ["windows", "proposal", "reject", "linux", "proposal", "accept", "report"],
  hosted: ["windows", "proposal", "reject", "linux", "proposal", "accept", "report"],
  guarded: ["proposal", "forbidden", "blocked"],
  malformed: ["proposal", "prose", "prose"],
  repeated: ["proposal", "reject", "proposal", "reject"],
  outage: ["proposal", "error"],
  disabled: ["proposal", "report"],
  quiet: ["windows", "linux", "proposal", "accept"],
  bothOff: ["proposal"],
};

module.exports = function verify(root) {
  for (const scenario of Object.keys(cases)) {
    const home = fs.mkdtempSync(path.join(root, "synthetic-"));
    const env = { HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: home, TEMP: home, TMP: home };
    for (const key of ["PATH", "SystemRoot", "COMSPEC", "PATHEXT"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const result = spawnSync(process.execPath, [__filename, root, scenario],
      { cwd: home, env, stdio: "inherit", timeout: 60000 });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, scenario);
  }
  console.log("Scripted Pi goal review passed. Prefix checks use simulated requests, not live cache or judgment measurements.");
};

const note = "Both platforms passed.";
const userOverride = "State that the user finished without review approval and identify unresolved issues.";
const goal = "Verify both Windows and Linux checks.";
const history = "Synthetic baseline observation. ".repeat(2048);
const gap = { requirement: "Verify Linux", evidence: "Only Windows passed.", nextStep: "Run the Linux check." };

function reply(index, name, args) {
  const delta = name ? { role: "assistant", tool_calls: [{ index: 0, id: "call_" + index, type: "function",
    function: { name, arguments: JSON.stringify(args) } }] } : { role: "assistant", content: "Synthetic report." };
  const chunk = { id: "fixture-" + index, object: "chat.completion.chunk", model: "fixture", created: 1,
    choices: [{ index: 0, delta, finish_reason: name ? "tool_calls" : "stop" }],
    // Synthetic adapter accounting only. The provider does not tokenize this fixture.
    usage: { prompt_tokens: 10240, completion_tokens: 10, total_tokens: 10250,
      prompt_tokens_details: { cached_tokens: index === 1 ? 0 : 8192 } } };
  return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } });
}

function checkPrefix(previous, current) {
  const { messages: before, ...original } = previous;
  const { messages: after, ...next } = current;
  assert.deepEqual(next, original, "tools, model, cache and request options must stay stable");
  assert.ok(after.length > before.length, "the next request must append content");
  for (let i = 0; i < before.length; i++) {
    assert.ok(JSON.stringify(before[i]) === JSON.stringify(after[i]), "wire prefix changed at message " + i);
  }
}

function respond(step, index, req, goalId) {
  const tail = JSON.stringify(req.messages.at(-1));
  const proposal = { goal_id: goalId, summary: note };
  if (step === "proposal") return reply(index, "goal_complete", proposal);
  if (step === "report") {
    assert.match(JSON.stringify(req.messages), /<completion_note>Both platforms passed\.<\/completion_note>/);
    return reply(index);
  }
  if (step === "linux" || step === "windows") {
    if (index === 4) assert.match(tail, /Run the Linux check/);
    return reply(index, "platform_check", { platform: step });
  }
  assert.match(tail, /Review required/i);
  assert.match(tail, /goal_complete/);
  if (step === "prose") return reply(index);
  if (step === "error") return new Response("Synthetic provider failure", { status: 400 });
  if (step === "forbidden") return reply(index, "platform_check", { platform: "forbidden" });
  const review = {
    accept: { verdict: "accept", reason: "Windows and Linux checks both returned passed.", findings: [] },
    reject: { verdict: "continue", reason: "Linux is unverified.", findings: [gap] },
    blocked: { verdict: "blocked", reason: "The Linux host requires authorization.",
      findings: [{ requirement: "Verify Linux", evidence: "Host inaccessible", nextStep: "Request access." }] },
  }[step];
  assert.ok(review, "unexpected provider call " + index);
  return reply(index, "goal_complete", { ...proposal, review });
}

function checkTrace(steps, requests, executions, branch, goalId) {
  assert.deepEqual(executions, steps.filter(step => step === "windows" || step === "linux"));
  const replies = branch.filter(entry => entry.message?.role === "assistant");
  assert.equal(replies.length, requests.length);
  let offset = 0;
  for (const [i, { message }] of replies.entries()) {
    const messages = requests[i].messages;
    const added = JSON.stringify(messages.slice(offset));
    offset = messages.length;
    assert.equal(added.split("<completion_note>").length - 1, steps[i] === "report" ? 1 : 0,
      "wire report count at request " + (i + 1));
    assert.equal(added.split(userOverride).length - 1, steps[i] === "report" && steps[i - 1] === "blocked" ? 1 : 0,
      "user override qualification at request " + (i + 1));
    const { usage } = message;
    if (steps[i] === "error") {
      assert.equal(message.stopReason, "error");
      assert.deepEqual([usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.totalTokens],
        [0, 0, 0, 0, 0], "the simulated HTTP 400 supplies no usage");
      continue;
    }
    assert.equal(usage.cacheRead, i ? 8192 : 0, "adapter cache-read tokens");
    assert.equal(usage.cacheWrite, 0, "adapter cache-write tokens");
    assert.equal(usage.input, i ? 2048 : 10240, "adapter uncached input tokens");
    assert.equal(usage.output, 10, "adapter output tokens");
    assert.equal(usage.totalTokens, 10250, "adapter total tokens");
  }
  const reports = branch.filter(entry => entry.customType === "goal-summary");
  assert.equal(reports.length, steps.includes("report") ? 1 : 0, "stored report count");
  for (const report of reports) {
    assert.equal(report.type, "custom_message");
    assert.equal(report.details.goalId, goalId);
    assert.equal(report.display, false);
    assert.ok(branch.indexOf(report) > branch.indexOf(replies.at(-2)), "premature stored report");
    assert.ok(branch.indexOf(report) < branch.indexOf(replies.at(-1)), "late stored report");
  }
}

async function run(scenario) {
  const pkg = dep => path.join(process.argv[2], "node_modules", dep.npm);
  const cwd = process.cwd();
  const settings = {};
  if (["disabled", "bothOff", "ordinary"].includes(scenario)) settings.completionReview = { enabled: false };
  if (["quiet", "bothOff"].includes(scenario)) settings.completionSummary = { enabled: false };
  fs.writeFileSync(path.join(cwd, "pi-goal.json"), JSON.stringify(settings));

  // Exercise the real OpenAI-compatible serializer. Intercept before the transport
  // so the hosted-shaped fixture never contacts a remote endpoint.
  const hosted = scenario === "hosted";
  const baseUrl = hosted ? "https://fixture.invalid/v1" : "http://127.0.0.1:1/v1";
  const steps = cases[scenario];
  const requests = [], executions = [], notices = [], confirmations = [];
  let failure, goalId;
  globalThis.fetch = async (url, options) => {
    try {
      assert.equal(String(url), baseUrl + "/chat/completions");
      const req = JSON.parse(options.body);
      if (hosted) assert.ok(req.prompt_cache_key, "missing hosted session routing key");
      if (!requests.length) assert.ok(JSON.stringify(req.messages).includes(history.trim()), "lost synthetic history");
      if (requests.length) checkPrefix(requests.at(-1), req);
      if (requests.length === 1) {
        const changed = structuredClone(req);
        changed.tools[0].function.description += " Changed control.";
        assert.throws(() => checkPrefix(requests[0], changed), /tools, model, cache/);
      }
      requests.push(req);
      goalId ??= JSON.stringify(req.messages).match(/<goal_id>\\n([^\\]+)\\n<\/goal_id>/)[1];
      return respond(steps[requests.length - 1], requests.length, req, goalId);
    } catch (error) {
      failure ??= error;
      return new Response("Fixture failed", { status: 400 });
    }
  };
  const pi = await import(pathToFileURL(path.join(pkg(upstream.agentRuntime), "dist/index.js")));
  const settingsManager = pi.SettingsManager.inMemory({ retry: { enabled: false } });
  const resourceLoader = new pi.DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager,
    noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
    additionalExtensionPaths: [path.join(pkg(upstream.goal), "dist/index.ts")] });
  await resourceLoader.reload();
  const modelRuntime = await pi.ModelRuntime.create({ refreshOnCreate: false });
  modelRuntime.registerProvider("fixture", { api: "openai-completions", baseUrl, apiKey: "synthetic",
    models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"], contextWindow: 128000,
      maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: { promptCacheKeyMode: hosted ? "enabled" : "disabled" } }] });
  const sessionManager = pi.SessionManager.inMemory(cwd);
  sessionManager.appendMessage({ role: "user", content: history, timestamp: Date.now() });
  const { session, extensionsResult } = await pi.createAgentSession({ cwd, agentDir: cwd,
    modelRuntime, model: modelRuntime.getModel("fixture", "fixture"), settingsManager, resourceLoader,
    noTools: "builtin", sessionManager,
    customTools: [{ name: "platform_check", label: "Platform check", description: "Run one synthetic platform check.",
      parameters: { type: "object", properties: { platform: { type: "string" } }, required: ["platform"] },
      async execute(_id, { platform }) {
        executions.push(platform);
        return { content: [{ type: "text", text: platform + " passed." }], details: {} };
      } }] });
  assert.deepEqual(extensionsResult.errors, []);
  const uiContext = { setStatus() {}, notify: text => notices.push(text),
    confirm: async (title, message) => { confirmations.push([title, message]); return confirmations.length > 1; } };
  const state = () => sessionManager.getBranch().findLast(entry => entry.customType === "goal-state")?.data.goal;
  async function settle() {
    for (let i = 0; i < 250 && !failure && (requests.length < steps.length || session.isStreaming); i++) await delay(20);
    if (failure) throw failure;
    assert.equal(requests.length, steps.length, "unexpected model turn count for " + scenario);
    assert.equal(session.isStreaming, false);
    const branch = sessionManager.getBranch();
    if (steps.at(-1) === "report" && ["guarded", "local"].includes(scenario)) {
      const mislabeled = structuredClone(requests);
      const report = mislabeled.at(-1);
      const rendered = JSON.stringify(report.messages);
      report.messages = JSON.parse(scenario === "guarded" ? rendered.replace(userOverride, "")
        : rendered.replace("Goal mode is inactive.", "Goal mode is inactive. " + userOverride));
      assert.throws(() => checkTrace(steps, mislabeled, executions, branch, goalId), /user override qualification/);
    }
    if (scenario === "outage") {
      const wrongUsage = structuredClone(branch);
      wrongUsage.find(entry => entry.message?.role === "assistant").message.usage.input++;
      assert.throws(() => checkTrace(steps, requests, executions, wrongUsage, goalId), /uncached input tokens/);
    }
    if (scenario === "ordinary") {
      const wrongCache = structuredClone(branch);
      wrongCache.find(entry => entry.message?.role === "assistant").message.usage.cacheWrite++;
      assert.throws(() => checkTrace(steps, requests, executions, wrongCache, goalId), /cache-write tokens/);
      const early = structuredClone(requests);
      early[0].messages.push({ role: "user", content: "<completion_note>" });
      assert.throws(() => checkTrace(steps, early, executions, branch, goalId), /wire report count/);
      const duplicate = branch.find(entry => entry.customType === "goal-summary");
      assert.throws(() => checkTrace(steps, requests, executions, [...branch, duplicate], goalId), /stored report count/);
    }
    checkTrace(steps, requests, executions, branch, goalId);
  }
  try {
    await session.bindExtensions({ mode: "tui", uiContext, onError: error => { failure ??= error; } });
    await session.prompt("/goal " + goal);
    await settle();
    if (["malformed", "repeated", "outage"].includes(scenario)) {
      assert.equal(state().status, "paused");
      assert.ok(state().reviewPause);
      assert.equal(confirmations.length, 0);
      console.log(scenario, requests.length, "model calls, paused");
      return;
    }
    if (scenario === "guarded") {
      assert.equal(state().status, "paused");
      await session.prompt("/goal finish-unreviewed");
      await settle();
      assert.equal(state().status, "paused", "declining confirmation must preserve the proposal");
      steps.push("report");
      await session.prompt("/goal finish-unreviewed");
      await settle();
      assert.equal(confirmations.length, 2);
      assert.ok(confirmations.every(pair => pair.join(" ").includes(note)));
      assert.match(notices.join(" "), /without review approval/i);
    }
    assert.equal(state(), null);
    console.log(scenario, requests.length, "model calls,", executions.length, "platform checks");
  } finally {
    session.dispose();
  }
}

if (require.main === module) run(process.argv[3]).then(() => process.exit(0), error => { console.error(error); process.exit(1); });
