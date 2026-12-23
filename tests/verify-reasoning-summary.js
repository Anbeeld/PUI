#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { applyBranding } = require("../lib/pui-branding.js");
const { applyIntegration, finalizeIntegration, removeIntegration } = require("../lib/pui-web-integration.js");
const patch = require("../lib/pui-reasoning-summary-patch.js");

const repoRoot = path.resolve(__dirname, "..");
const stack = require("../stack.json");

function npmCommand(args) {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath) return [process.execPath, npmExecPath, ...args];
  if (process.platform === "win32") {
    const npmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    if (fs.existsSync(npmCli)) return [process.execPath, npmCli, ...args];
    return ["npm.cmd", ...args];
  }
  return ["npm", ...args];
}

function runNpm(args, options = {}) {
  const [command, ...commandArgs] = npmCommand(args);
  const result = spawnSync(command, commandArgs, { cwd: repoRoot, encoding: "utf8", stdio: "inherit", ...options });
  if (result.error || result.status !== 0) throw result.error || new Error(`npm ${args.join(" ")} exited ${result.status}`);
}

function globalRoot(prefix) {
  const [command, ...args] = npmCommand(["root", "-g", "--prefix", prefix]);
  const result = spawnSync(command, args, { cwd: repoRoot, encoding: "utf8" });
  if (result.error || result.status !== 0) throw result.error || new Error(result.stderr || "npm root failed");
  return result.stdout.trim();
}

function helperPrelude(source, lastFunction) {
  const start = source.indexOf("function pui");
  const functionStart = source.indexOf(`function ${lastFunction}`);
  const open = source.indexOf("{", functionStart);
  assert.ok(start >= 0 && functionStart >= 0 && open >= 0, `${lastFunction} helper missing`);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "\"" || char === "'" || char === "`") { quote = char; continue; }
    if (char === "{") depth += 1;
    else if (char === "}" && --depth === 0) return source.slice(start, index + 1);
  }
  assert.fail(`${lastFunction} helper is unterminated`);
}

function manifestTarget(root, manifest, key) {
  const entry = Object.entries(manifest.files).find(([, record]) => record.key === key);
  assert.ok(entry, `${key} ownership record missing`);
  return path.join(root, ...entry[0].split("/"));
}

async function verifyBehavior(piWebRoot, piAgentRoot, webManifest, temp) {
  const aiFile = manifestTarget(piWebRoot, webManifest, "web-ai-source");
  const aiSource = fs.readFileSync(aiFile, "utf8");
  const aiContext = { globalThis: {} };
  vm.runInNewContext(`${helperPrelude(aiSource, "puiSafeReasoningPartial")}\nglobalThis.safe = puiSafeReasoningPartial;`, aiContext);
  const output = { role: "assistant", api: "openai-responses", provider: "arbitrary-provider", model: "future-reasoning-model", content: [{ type: "thinking", thinking: "raw chain of thought", thinkingSignature: "encrypted", puiReasoningSummaryText: "Safe summary" }] };
  const safe = aiContext.globalThis.safe(output, { id: "future-reasoning-model", api: "openai-responses" });
  assert.equal(safe.content[0].type, "text");
  assert.equal(safe.content[0].text, "Safe summary");
  assert.doesNotMatch(JSON.stringify(safe), /raw chain of thought|encrypted|thinkingSignature/);
  assert.equal(output.content[0].thinking, "raw chain of thought", "provider output was mutated");
  assert.equal(aiContext.globalThis.safe(output, { id: "any-model", api: "openai-completions" }), output, "non-Responses behavior changed");
  assert.equal(aiContext.globalThis.safe(output, { id: "another-model", api: "anthropic-messages" }), output, "unsupported API behavior changed");

  const aiModule = await import(`${pathToFileURL(aiFile).href}?pui-verify=${Date.now()}`);
  const parserOutput = {
    role: "assistant", api: "openai-responses", provider: "arbitrary-provider", model: "future-reasoning-model", content: [], stopReason: "stop",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
  const reasoningItem = { id: "reasoning-1", type: "reasoning", summary: [{ type: "summary_text", text: "Safe summary" }], encrypted_content: "encrypted" };
  const parserEvents = [
    { type: "response.output_item.added", output_index: 0, item: reasoningItem },
    { type: "response.reasoning_summary_text.delta", output_index: 0, delta: "Safe summary" },
    { type: "response.reasoning_text.delta", output_index: 0, delta: "raw chain of thought" },
    { type: "response.output_item.done", output_index: 0, item: reasoningItem },
    { type: "response.completed", response: { id: "response-1", status: "completed", output: [reasoningItem] } },
  ];
  const parserPushed = [];
  await aiModule.processResponsesStream({ async *[Symbol.asyncIterator]() { yield* parserEvents; } }, parserOutput, { push: (event) => parserPushed.push(event) }, {
    id: "future-reasoning-model", api: "openai-responses", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  assert.equal(parserOutput.content[0].thinking, "Safe summary", "persisted provider output changed");
  assert.match(parserOutput.content[0].thinkingSignature, /encrypted_content/, "encrypted replay signature was not preserved");
  for (const event of parserPushed) assert.doesNotMatch(JSON.stringify(event), /raw chain of thought|encrypted_content|thinkingSignature/, `unsafe provider event: ${event.type}`);
  const thinkingEnd = parserPushed.find((event) => event.type === "thinking_end");
  assert.equal(thinkingEnd.content, "Safe summary");
  assert.equal(thinkingEnd.partial.content[0].text, "Safe summary");
  assert.equal(parserPushed.find((event) => event.type === "thinking_delta" && event.delta === "").delta, "");

  const eventsSource = fs.readFileSync(manifestTarget(piWebRoot, webManifest, "web-events-route"), "utf8");
  const eventContext = { globalThis: {} };
  vm.runInNewContext(`${helperPrelude(eventsSource, "puiProjectAgentEvent")}\nglobalThis.project = puiProjectAgentEvent;`, eventContext);
  const message = { role: "assistant", api: "openai-responses", provider: "arbitrary-provider", model: "future-reasoning-model", content: [{ type: "thinking", thinking: "raw chain of thought", thinkingSignature: JSON.stringify({ type: "reasoning", summary: [{ type: "summary_text", text: "Safe summary" }], encrypted_content: "encrypted" }) }] };
  const event = eventContext.globalThis.project({ type: "message_start", message });
  assert.equal(event.message.content[0].text, "Safe summary");
  assert.doesNotMatch(JSON.stringify(event), /raw chain of thought|encrypted_content|thinkingSignature/);

  const thinkingRouteSource = fs.readFileSync(manifestTarget(piWebRoot, webManifest, "web-thinking-route"), "utf8");
  const thinkingSeam = /let ([A-Za-z_$][\w$]*)=puiProjectAssistantMessage\(([A-Za-z_$][\w$]*)\.message\)\.content\[([A-Za-z_$][\w$]*)\];if\(!\1\|\|\("thinking"!==\1\.type&&"text"!==\1\.type\)\)return ([A-Za-z_$][\w$]*)\.NextResponse\.json\(\{error:"Thinking block not found"\},\{status:404\}\);return \4\.NextResponse\.json\(\{thinking:"text"===\1\.type\?\1\.text:\1\.thinking\}\)/;
  const thinkingMatch = thinkingSeam.exec(thinkingRouteSource);
  assert.ok(thinkingMatch, "deferred-thinking route does not serve stored thinking for non-Responses blocks");
  // new Function keeps the returned objects in this realm for deepEqual prototype checks.
  const thinkingRun = new Function("b", "i", "e", `${helperPrelude(thinkingRouteSource, "puiHideUntrustedThinking")}\n${thinkingMatch[0]}`);
  const serveThinking = (message, index) => thinkingRun({ message }, index, { NextResponse: { json: (body, init) => ({ status: init?.status ?? 200, body }) } });
  const nonResponsesMessage = { role: "assistant", api: "openai-completions", provider: "deepseek", model: "deepseek-v4-flash", content: [{ type: "thinking", thinking: "provider chain of thought", thinkingSignature: "reasoning_content" }] };
  assert.deepEqual(serveThinking(nonResponsesMessage, 0), { status: 200, body: { thinking: "provider chain of thought" } }, "non-Responses thinking was dropped");
  assert.deepEqual(serveThinking(message, 0), { status: 200, body: { thinking: "Safe summary" } }, "projected summary text is not served");
  const untrustedMessage = { role: "assistant", api: "openai-responses", provider: "arbitrary-provider", model: "future-reasoning-model", content: [{ type: "thinking", thinking: "raw chain of thought", thinkingSignature: "encrypted" }] };
  assert.deepEqual(serveThinking(untrustedMessage, 0), { status: 200, body: { thinking: "" } }, "untrusted Responses thinking was exposed");

  const exportFile = manifestTarget(piWebRoot, webManifest, "web-export-module");
  const exportSource = fs.readFileSync(exportFile, "utf8");
  assert.equal((exportSource.match(/puiProjectSessionEntries\(sm\.getEntries\(\)\)/g) || []).length, 2, "Pi Web HTML export boundaries are not both projected");
  const exportModule = await import(`${pathToFileURL(exportFile).href}?pui-verify=${Date.now()}`);
  const sessionFile = path.join(temp, "session.jsonl");
  const outputFile = path.join(temp, "session.html");
  fs.writeFileSync(sessionFile, "fixture\n");
  await exportModule.exportSessionToHtml({
    getSessionFile: () => sessionFile,
    getEntries: () => [{ type: "message", id: "entry-1", parentId: null, timestamp: new Date().toISOString(), message }],
    getHeader: () => ({ type: "session", version: 3, id: "session-1", timestamp: new Date().toISOString(), cwd: temp }),
    getLeafId: () => "entry-1",
  }, {}, { outputPath: outputFile });
  const html = fs.readFileSync(outputFile, "utf8");
  const encodedSession = /<script id="session-data" type="application\/json">([^<]+)<\/script>/.exec(html)?.[1];
  assert.ok(encodedSession, "exported session payload missing");
  const exportedSession = Buffer.from(encodedSession, "base64").toString("utf8");
  assert.match(exportedSession, /Safe summary/);
  assert.doesNotMatch(exportedSession, /raw chain of thought|encrypted_content|thinkingSignature/);

  const standaloneSessionFile = path.join(temp, "standalone-session.jsonl");
  const standaloneOutputFile = path.join(temp, "standalone-session.html");
  fs.writeFileSync(standaloneSessionFile, `${JSON.stringify({ type: "session", version: 3, id: "session-1", timestamp: new Date().toISOString(), cwd: temp })}\n${JSON.stringify({ type: "message", id: "entry-1", parentId: null, timestamp: new Date().toISOString(), message })}\n`);
  const standaloneExport = spawnSync(process.execPath, [path.join(piAgentRoot, "dist", "bundle", "cli.js"), "--export", standaloneSessionFile, standaloneOutputFile], { cwd: temp, encoding: "utf8" });
  assert.equal(standaloneExport.status, 0, standaloneExport.stderr || standaloneExport.stdout);
  const standaloneHtml = fs.readFileSync(standaloneOutputFile, "utf8");
  const standaloneEncoded = /<script id="session-data" type="application\/json">([^<]+)<\/script>/.exec(standaloneHtml)?.[1];
  assert.ok(standaloneEncoded, "standalone exported session payload missing");
  const standaloneSession = Buffer.from(standaloneEncoded, "base64").toString("utf8");
  assert.match(standaloneSession, /Safe summary/);
  assert.doesNotMatch(standaloneSession, /raw chain of thought|encrypted_content|thinkingSignature/);
}

// Run the pinned prompt builders, without activating the goal extension.
function goalBuilders(goalRoot) {
  const directory = path.join(goalRoot, "dist", "chunks");
  const chunks = fs.readdirSync(directory).filter(file => file.endsWith(".ts"))
    .map(file => fs.readFileSync(path.join(directory, file), "utf8"));
  const source = chunks.find(chunk => chunk.includes("function buildGoalPrompt("));
  const accounting = chunks.find(chunk => chunk.includes("function formatTokenCount("));
  assert.ok(source && accounting, "published goal prompt modules missing");
  function section(chunk, from, to) {
    const start = chunk.indexOf(from);
    const end = chunk.indexOf(to, start);
    assert.ok(start >= 0 && end > start, "goal bundle drift: " + from);
    return chunk.slice(start, end);
  }
  return vm.runInNewContext([
    section(accounting, "function formatTokenCount(", "function isNonNegativeFiniteNumber("),
    section(source, "// src/prompts.ts", "// src/tool-policy.ts"),
    section(source, "// src/markers.ts", "// src/persistence.ts"),
    "({ buildGoalPrompt, buildResumePrompt, buildWaitingResumePrompt, buildObjectiveUpdatedPrompt, buildContinuePrompt, appendGoalPromptMarker })",
  ].join("\n"), { MIN_GOAL_WAIT_DELAY_MS: Number(/var MIN_GOAL_WAIT_DELAY_MS = ([^;]+);/.exec(accounting)[1]) });
}

// Run the browser transcript gate and the user bubble with minimal JSX hooks.
// This also covers cached messages that never went through either server projection.
function userBubble(source) {
  const gate = /if\(nE\(n\)\)return null;[^{}]*?(?=let s=!1===t.withNotices)/.exec(source);
  const hidden = /function nE\(e\)\{[^}]+\}/.exec(source);
  const start = source.indexOf("function r8(");
  const end = source.indexOf("}function ", start);
  assert.ok(gate && hidden && start >= 0 && end > start, "published user bubble moved");
  const jsx = (type, props) => ({ type, ...props });
  return vm.runInNewContext([
    helperPrelude(source, "puiHideUntrustedThinking"), hidden[0], source.slice(start, end + 1),
    `(function(n){${gate[0]}return r8({message:n})})`,
  ].join("\n"), {
    i: { jsx, jsxs: jsx }, e$: { s: () => ({ t: key => key }) },
    l: { useState: initial => [initial, () => {}], useMemo: fn => fn() },
    rw: { s: () => null }, n6: "session_reference", n8: "", r2: () => "",
    r1: "user-markdown", r5: "copy", ri: image => image.data, n9: { k: "thumbnail" },
  });
}

function verifyGoalBubbles(goalRoot, webRoot, manifest, client) {
  const read = key => fs.readFileSync(manifestTarget(webRoot, manifest, key), "utf8");
  const context = read("web-context");
  const events = read("web-events-route");
  assert.match(context, /([\w$]+)=puiProjectDisplayMessage\(\1\)/);
  assert.match(events, /JSON.stringify\(puiProjectAgentEvent\(/);
  const history = vm.runInNewContext(helperPrelude(context, "puiHideUntrustedThinking") + "\npuiProjectDisplayMessage");
  const project = vm.runInNewContext(helperPrelude(events, "puiProjectAgentEvent") + "\npuiProjectAgentEvent");
  const render = userBubble(client);
  const builders = goalBuilders(goalRoot);
  const marker = crypto.randomUUID();
  const goal = { id: crypto.randomUUID(), text: 'Review "a & b"\n\n  Keep <goal_objective> literal.\n\nDeliver: `notes.md`', iteration: 2, tokensUsed: 400 };
  const wrap = text => builders.appendGoalPromptMarker(text, marker);
  const start = wrap(builders.buildGoalPrompt(goal));
  const command = "/goal " + goal.text;
  const user = text => ({ role: "user", content: [{ type: "text", text }], timestamp: 123 });
  function check(message, expected) {
    const original = structuredClone(message);
    const live = project({ type: "message_end", message }).message;
    const restored = history(message);
    if (expected !== null) {
      for (const item of [restored, live]) assert.equal(item.content[0].text.replaceAll("\r\n", "\n"), expected);
    }
    for (const item of [restored, live, message]) {
      if (expected === null) assert.equal(render(item), null);
      else {
        const markdown = [];
        JSON.stringify(render(item), (_, value) => {
          if (value?.type === "user-markdown") markdown.push(value.children);
          return value;
        });
        assert.deepEqual(markdown, [expected]);
      }
    }
    assert.deepEqual(message, original, "display changed the underlying message");
  }
  check(user(start), command);
  const attached = user(start);
  attached.content.push({ type: "image", data: "AQ==", mimeType: "image/png" });
  check(attached, command);
  assert.match(JSON.stringify(render(attached)), /"src":"AQ=="/);
  check(user(start + "\n"), command);
  check(user(start.replaceAll("\n", "\r\n")), command);
  check(user(wrap(builders.buildGoalPrompt({ ...goal, tokenBudget: 100000 }))), "/goal --tokens 100k " + goal.text);
  check(user(wrap(builders.buildObjectiveUpdatedPrompt(goal))), "/goal edit " + goal.text);
  check(user(wrap(builders.buildResumePrompt(goal, "paused"))), "/goal resume");
  check(user(wrap(builders.buildWaitingResumePrompt(goal, "wait & recheck"))), "/goal resume");
  const auto = builders.buildContinuePrompt(goal, goal.id + ":2:" + marker);
  check(user(auto.replace("active goal", "active /goal")), null);
  check({ role: "custom", customType: "pi-goal-continuation", display: false, content: auto }, null);
  check({ role: "custom", customType: "goal-contract", display: false, content: "Active Goal context:" }, null);
  for (const text of ["Please continue from here.", "Explain this wrapper:\n" + start]) check(user(text), text);
  console.log("Published goal prompts passed history, live and cached user bubble checks");
}

function verifyDisplay(source) {
  const projection = /\(([\w$]+)\.content\?\?\[\]\)\.map\(\(puiBlock,puiIndex\)=>.+?\.filter\(puiItem=>.+?,([\w$]+)\)\)/.exec(source);
  assert.ok(projection, "assistant list projection missing");
  const project = new Function(projection[1], projection[2], `${helperPrelude(source, "puiHideUntrustedThinking")}\nreturn ${projection[0]}`);
  const input = { role: "assistant", api: "openai-responses", content: [
    { type: "thinking", thinking: "raw" },
    { type: "thinking", thinking: "raw", puiReasoningSummaryText: "summary" },
  ] };
  assert.deepEqual(project(input, true), [{ block: { type: "text", text: "summary" }, originalIndex: 1 }]);
  assert.deepEqual(project(input, false), []);
}

// Execute the published client component against a minimal React element
// recorder. Its native button supplies focus and Enter/Space handling.
function verifyNotification(source) {
  const marker = source.indexOf('className:("Goal complete"');
  const component = source.slice(source.lastIndexOf("function ", marker), source.indexOf("}function ", marker) + 1);
  const jsx = (type, props) => ({ type, ...props });
  let open;
  let hook;
  const render = vm.runInNewContext(`(${component})`, {
    e$: { s: () => ({ t: key => key }) },
    i: { jsx, jsxs: jsx, Fragment: "fragment" },
    l: { useState(initial) {
      if (hook++ > 0) return [initial, () => {}];
      open ??= initial;
      return [open, update => { open = update(open); }];
    } },
    iI: value => value, iE: () => [], r2: () => "12:00", n1: { m: "markdown" }, r5: "copy", r4: {},
  });
  function card(customType) {
    hook = 0;
    return render({ message: { customType, details: {}, content: "private excerpt" } }).children;
  }
  const type = "subagent-notification";
  const collapsed = card(type);
  const button = collapsed[0].children[0].children;
  assert.equal(button.type, "button");
  assert.equal(button.disabled, false);
  assert.equal(button["aria-expanded"], false);
  assert.equal(button.children.at(-2).children, "12:00");
  assert.equal(button.children.at(-1).type, "svg");
  assert.doesNotMatch(JSON.stringify(collapsed), /private excerpt|showDetails|copy/);
  button.onClick();
  const expanded = card(type);
  assert.match(JSON.stringify(expanded), /private excerpt/);
  assert.equal(expanded[1].children[0].type, "copy");
  assert.equal(expanded[1].children[1].children, "i18n.showDetails");
  button.onClick();
  assert.doesNotMatch(JSON.stringify(card(type)), /private excerpt/);
  const goal = card("Goal complete");
  const goalButton = goal[0].children[0].children;
  assert.equal(goalButton.disabled, true);
  assert.equal(goalButton.title, undefined);
  assert.equal(goalButton.style.cursor, "default");
  assert.match(JSON.stringify(goal), /private excerpt/);
  assert.equal(goal[1].children[1].children, "i18n.showDetails");
  open = undefined;
  assert.match(JSON.stringify(card("another-extension")), /private excerpt/);
}

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-reasoning-release-"));
  const webPrefix = path.join(temp, "web");
  const standalonePrefix = path.join(temp, "standalone");
  try {
    runNpm(["install", "-g", "--prefix", webPrefix, "--ignore-scripts", `${stack.upstream.gui.npm}@${stack.upstream.gui.version}`]);
    runNpm(["install", "-g", "--prefix", standalonePrefix, "--ignore-scripts", `${stack.upstream.agentRuntime.npm}@${stack.upstream.agentRuntime.version}`]);

    const goalPrefix = path.join(temp, "goal");
    runNpm(["install", "--prefix", goalPrefix, "--ignore-scripts", "--omit=peer", `${stack.upstream.goal.npm}@${stack.upstream.goal.version}`]);
    const piWebRoot = path.join(globalRoot(webPrefix), "@agegr", "pi-web");
    const piAgentRoot = path.join(globalRoot(standalonePrefix), "@earendil-works", "pi-coding-agent");
    assert.ok(applyBranding(piWebRoot) > 0, "published Pi Web branding transform made no change");
    applyIntegration({ repoRoot, piWebRoot });

    const applied = patch.apply({ repoRoot, piWebRoot, piAgentRoot });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(patch.verify({ repoRoot, piWebRoot, piAgentRoot }).ok, true);
    assert.equal(finalizeIntegration({ repoRoot, piWebRoot }).ok, true);

    const webManifest = JSON.parse(fs.readFileSync(path.join(piWebRoot, patch.MANIFEST), "utf8"));
    const standaloneManifest = JSON.parse(fs.readFileSync(path.join(piAgentRoot, patch.MANIFEST), "utf8"));
    assert.equal(Object.keys(webManifest.files).length, 19);
    assert.equal(Object.keys(standaloneManifest.files).length, 8);
    const webAgent = path.resolve(path.dirname(manifestTarget(piWebRoot, webManifest, "web-export-module")), "../../..");
    for (const [root, mode] of [[webAgent, "web"], [piAgentRoot, "sdk"], [piAgentRoot, "cli"]]) {
      const check = spawnSync(process.execPath, [path.join(__dirname, "verify-repository-skills.js"), root, mode], { stdio: "inherit" });
      if (check.error) throw check.error;
      assert.equal(check.status, 0, mode + " repository skills failed");
    }
    const clientBundle = manifestTarget(piWebRoot, webManifest, "web-client-page");
    const clientText = fs.readFileSync(clientBundle, "utf8");
    assert.match(clientText, /Stop all background tasks/);
    assert.match(clientText, /pui_stop_background_tasks/);
    const route = fs.readFileSync(manifestTarget(piWebRoot, webManifest, "web-agent-route"), "utf8");
    const postSource = route.slice(route.indexOf("async function l(a,{params:b})"), route.indexOf("async function m(a,", route.indexOf("pui_stop_background_tasks")));
    let live;
    const context = {
      e: { NextResponse: { json: (body, init) => init?.status ?? body.data } },
      g: { hH: id => id === "this-session" ? live : undefined },
    };
    context[Symbol.for("pui.background-tasks.activity.v1")] = new Map([
      ["this-session", Object.assign(() => true, { stopAll: async () => "stopped" })],
    ]);
    const post = vm.runInNewContext(postSource + ";l", context);
    const stop = () => post({ json: async () => ({ type: "pui_stop_background_tasks" }) }, { params: { id: "this-session" } });
    assert.equal(await stop(), 409, "a stale stop must not resume a saved session");
    live = { sessionId: "this-session", isAlive: () => true };
    assert.equal(await stop(), "stopped");
    verifyGoalBubbles(path.join(goalPrefix, "node_modules", stack.upstream.goal.npm), piWebRoot, webManifest, clientText);
    assert.match(clientText, /"subagent-notification"!==[A-Za-z_$][\w$]*\.customType/, "subagent notifications are not collapsed by default");
    verifyDisplay(clientText);
    verifyDisplay(fs.readFileSync(manifestTarget(piWebRoot, webManifest, "web-server-page"), "utf8"));
    verifyNotification(clientText);
    assert.match(clientText, /points:"2 3\.5 5 6\.5 8 3\.5"/, "subagent notification header chevron is missing");
    assert.match(clientText, /marginLeft:"subagent-notification"===[\w$]+\.customType&&[\w$]+\?0:"auto"/, "subagent notification timestamp is not grouped with its chevron");
    assert.match(clientText, /borderBottom:\("Goal complete"===[\w$]+\.customType\|\|[\w$]+\)\?"1px solid var\(--border\)":"none"/, "collapsed subagent notification is not a single header row");
    assert.match(clientText, /data-pui-copy-id-label/, "session toolbar Copy ID label is missing");
    assert.match(clientText, /width:[A-Za-z_$][\w$]*\?36:88/, "session toolbar Copy ID button is not fixed-width");
    assert.match(clientText, /textContent\s*=\s*"Copied!"[\s\S]*?schedule\([\s\S]*?,\s*3000\)/, "Copy ID success feedback does not last three seconds");
    assert.match(clientText, /puiCopySessionId\([^,]+,[\w$]+\.D,[A-Za-z_$][\w$]*\.id\)/, "Copy ID does not use the active session identity");
    assert.match(clientText, /\("Goal complete"===[A-Za-z_$][\w$]*\.customType\|\|[A-Za-z_$][\w$]*\)\?/, "Goal completion is not forced expanded during live rendering");
    assert.match(clientText, /className:\("Goal complete"===[A-Za-z_$][\w$]*\.customType\|\|"pui-peer-message"===[A-Za-z_$][\w$]*\.customType\)\?"markdown-compaction-message":"markdown-custom-message"/, "Goal completion and peer messages do not reuse compaction typography");
    assert.match(clientText, /"pui-peer-message"===[A-Za-z_$][\w$]*\.customType\?puiPeerMessageDisplayContent\([A-Za-z_$][\w$]*\.content\):[A-Za-z_$][\w$]*\.content/, "Peer-message display content is not decoded");
    assert.match(clientText, /case"connected":[^;]+isStreaming&&\([^;]+\.puiCustomMessageReconcile=!0/, "streaming reconnect does not schedule custom-prompt reconciliation");
    assert.match(clientText, /\.puiCustomMessageReconcile&&\([^;]+\.puiCustomMessageReconcile=!1,[A-Za-z_$][\w$]*\.current&&void [A-Za-z_$][\w$]*\([A-Za-z_$][\w$]*\.current\)/, "first assistant snapshot does not recover persisted custom prompts");
    const clientVersion = crypto.createHash("sha256").update(clientText).digest("hex").slice(0, 12);
    const clientHtml = fs.readFileSync(path.join(piWebRoot, ".next", "server", "app", "index.html"), "utf8");
    assert.ok(clientHtml.includes(`${path.basename(clientBundle)}?pui=${clientVersion}`), "client reference was not versioned from the final reasoning-patched bundle");
    await verifyBehavior(piWebRoot, piAgentRoot, webManifest, temp);

    const removed = patch.remove(piWebRoot, piAgentRoot, repoRoot);
    assert.equal(removed.ok, true, JSON.stringify(removed));
    assert.equal(removeIntegration(piWebRoot).action, "removed");
    console.log(`Published ${stack.upstream.gui.npm}@${stack.upstream.gui.version} and ${stack.upstream.agentRuntime.npm}@${stack.upstream.agentRuntime.version} Responses reasoning-summary artifacts passed`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
