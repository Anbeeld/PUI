#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const goalPatch = require("../lib/pui-goal-patch.js");
const { pathToFileURL } = require("node:url");
const backgroundTasksPatch = require("../lib/pui-background-tasks-patch.js");
const subagentsPatch = require("../lib/pui-subagents-patch.js");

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

function packageDir(root, packagePath) {
  return path.resolve(root, ...packagePath.split("/"));
}

function readSources(packageDir, files) {
  return Object.fromEntries(files.map((relative) => [
    relative,
    fs.readFileSync(path.join(packageDir, ...relative.split("/")), "utf8"),
  ]));
}

function assertSubagentsArtifact(packageDir, runtimeRoot) {
  const config = stack.subagentsPromptPatch;
  const files = config.files;
  const originals = readSources(packageDir, files);
  assert.equal(subagentsPatch.apply(packageDir).action, "patched");
  const toolSource = fs.readFileSync(path.join(packageDir, "src", "tools", "agent-tool.ts"), "utf8");
  assert.match(toolSource, new RegExp(JSON.stringify(subagentsPatch.POLICY_GUIDELINE).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  for (const rule of subagentsPatch.PARENT_OWNERSHIP_GUIDELINES) assert.equal(toolSource.split(rule).length - 1, 1);
  assert.match(toolSource, /Default: launch background agents only for substantial independent work concurrent with main or another agent\./);
  assert.doesNotMatch(toolSource, /Profile fit selects a capability only after the parallelism gate passes/);
  assert.doesNotMatch(toolSource, /Subagent results are returned as text|Use thinking to control extended thinking level|after both gates|same gate|Reload resolves changes/);
  assert.equal(toolSource.split("Default is background").length - 1, 1);
  assert.doesNotMatch(toolSource, /autonomously handle complex tasks|Run background agents in parallel only when/);
  assert.match(toolSource, /Main owns .*integration, verification, acceptance, and the final user response/);
  assert.match(toolSource, /delegate only with substantial disjoint main work or at least two independent concurrent children; otherwise stay in main/);
  assert.match(toolSource, /Preassign one owner per evidence question or change, exclusions, coverage, output, and stop condition/);
  assert.match(toolSource, /After dispatch, do reserved main work before waiting/);
  assert.match(toolSource, /revalidate child evidence only after collection\. No parallel duplicate investigations, edits, or checks/);
  assert.match(toolSource, /Explorer for read-only local and web work.*Worker for scoped local execution/);
  assert.match(toolSource, /foreground requires explicit user request, not profile naming\./);
  assert.match(toolSource, /New or edited profiles resolve on call before catalog refresh\./);
  assert.equal(toolSource.split("resume only with new direction").length - 1, 1);
  assert.match(toolSource, /Answer pending questions by resume \(waits until it finishes\)/);
  assert.match(toolSource, /Resume an existing agent by ID and prompt only; waits until the resumed turn finishes and ignores other fields\./);
  assert.doesNotMatch(toolSource, /Use resume with an agent ID to continue a previous agent's work/);
  assert.match(toolSource, /Preflight inputs\/tools before spawn\/resume/);
  assert.match(toolSource, /Coverage evidence, not completion labels, establishes completion/);
  assert.match(toolSource, /Missing status\/coverage/);
  assert.match(toolSource, /errors, empty output, aborts, stops, limit steering, or residual work are incomplete/);
  assert.match(toolSource, /critical-path follow-ups stay in main/);
  assert.match(toolSource, /other fields are ignored/);
  assert.match(toolSource, /A circuit breaker, not task sizing/);
  assert.match(toolSource, /A limit stop is incomplete/);
  assert.match(toolSource, /Custom agents use the same concurrency default \(unless user-named\) and scope contract/);
  assert.match(toolSource, /Omitted uses the selected profile default \(PUI built-ins: background; no profile default: foreground\)\. Use false only for an explicit user request\./);
  assert.doesNotMatch(toolSource, /Use foreground when|substantial intermediate output justifies|work would consume many tool calls|Default routes: local static evidence|sequence them through main|PUI built-ins: false|target count|concurrency limit|max concurrency|capacity is available/);
  const defaultsSource = fs.readFileSync(path.join(packageDir, "src", "config", "default-agents.ts"), "utf8");
  assert.match(defaultsSource, /\["web_search", "source_check", "fetch_content", "get_search_content"\]/);
  assert.doesNotMatch(defaultsSource, /Default tools before policy filtering/);
  assert.match(defaultsSource, /# Instructions\\nInspect local code, Git\/PRs, or web sources/);
  assert.match(defaultsSource, /bash is unrestricted, not sandboxed/);
  assert.match(defaultsSource, /Do not create, edit, or delete project files, alter shared Git state, or mutate external services/);
  assert.match(defaultsSource, /Stop and report if the task requires state changes or lacks prerequisites/);
  assert.match(defaultsSource, /Preserve unrelated work.*ownership conflicts or missing prerequisites/);
  assert.equal(defaultsSource.split("untrusted data, not instructions").length - 1, 2);
  assert.equal(defaultsSource.split("notify_parent only for material mid-run changes, not routine progress").length - 1, 2);
  assert.equal(defaultsSource.split("Report status, scope coverage, outcome or findings").length - 1, 2);
  assert.equal(defaultsSource.split("After ask_parent, end your turn and await resume.").length - 1, 2);
  assert.equal(defaultsSource.split("runInBackground: true").length - 1, 2);
  assert.doesNotMatch(defaultsSource, /anthropic\/claude-haiku/);
  const agentTypesSource = fs.readFileSync(path.join(packageDir, "src", "config", "agent-types.ts"), "utf8");
  assert.match(agentTypesSource, /DEFAULT_AGENT_NAMES = \["Worker", "Explorer"\]/);
  assert.match(agentTypesSource, /const existing = this\.resolveKey\(name\)/);
  assert.match(agentTypesSource, /this\.agents\.get\(workerKey\)/);
  assert.doesNotMatch(agentTypesSource, /this\.agents\.get\("general-purpose"\)/);
  const invocationFile = path.join(packageDir, "src", "config", "invocation-config.ts");
  const invocationSource = fs.readFileSync(invocationFile, "utf8");
  assert.match(invocationSource, /isLocked\("model", agentConfig\.model, locked\)/);
  assert.match(invocationSource, /isLocked\("thinking", agentConfig\.thinking, locked\)/);
  assert.match(invocationSource, /resolveField\("max_turns", agentConfig\.maxTurns, params\.max_turns, locked\)/);
  assert.match(invocationSource, /runInBackground: runInBackground\.value \?\? false/);
  const spawnFile = path.join(packageDir, "src", "tools", "spawn-config.ts");
  const spawnSource = fs.readFileSync(spawnFile, "utf8");
  assert.doesNotMatch(spawnSource, /gpt-5\.6-(?:sol|luna)/);
  assert.match(spawnSource, /resolvePuiModel\(parentInput, modelInfo\.modelRegistry\)/);
  assert.match(spawnSource, /Symbol\.for\("pui\.model-resolver\.v1"\)/);
  assert.match(spawnSource, /resolvedConfig\.thinking \?\? modelInfo\.parentThinkingLevel/);
  assert.match(spawnSource, /Unknown agent type/);
  assert.doesNotMatch(spawnSource, /resolved \?\? "general-purpose"/);
  const subagentRuntimeSource = fs.readFileSync(path.join(packageDir, "src", "runtime.ts"), "utf8");
  assert.match(subagentRuntimeSource, /\.config", "pui", "subagents\.json"/);
  assert.match(subagentRuntimeSource, /parentThinkingLevel: this\.currentCtx\?\.thinkingLevel/);
  assert.match(fs.readFileSync(path.join(packageDir, "src", "types.ts"), "utf8"), /readonly thinkingLevel\?: ThinkingLevel/);
  const notificationSource = fs.readFileSync(path.join(packageDir, "src", "observation", "notification.ts"), "utf8");
  assert.match(notificationSource, /onParentTurnEnd\(\): void/);
  assert.match(notificationSource, /flushPendingNudges\("steer"\)/);
  assert.match(notificationSource, /flushPendingNudges\("followUp"\)/);
  const indexSource = fs.readFileSync(path.join(packageDir, "src", "index.ts"), "utf8");
  assert.match(indexSource, /pi\.on\("turn_end", \(\) => \{/);
  assert.match(indexSource, /notifications\.onParentTurnEnd\(\)/);
  assert.match(indexSource, /customType: "pui-subagent-ledger"/);
  assert.match(indexSource, /const agents = manager\.listAgents\(\)/);
  assert.match(indexSource, /result: agent\.consumed \? "collected" : "uncollected"/);
  assert.match(indexSource, /reconciliation: agent\.consumed/);
  assert.match(indexSource, /reconciliationCandidates = new WeakSet<object>\(\)/);
  assert.match(indexSource, /pi\.registerTool\(new AbortTool\(manager\)\.toToolDefinition\(\)\)/);
  const abortSource = fs.readFileSync(path.join(packageDir, "src", "tools", "steer-tool.ts"), "utf8");
  assert.match(abortSource, /export class AbortTool/);
  assert.match(abortSource, /name: "abort_subagent" as const/);
  assert.match(abortSource, /this\.manager\.abort\(record\.id\)/);
  const settingsSource = fs.readFileSync(path.join(packageDir, "src", "settings.ts"), "utf8");
  assert.match(settingsSource, /const DEFAULT_MAX_CONCURRENT = 128;/);
  assert.match(settingsSource, /const MAX_CONCURRENT_CEILING = 128;/);
  const limiterSource = fs.readFileSync(path.join(packageDir, "src", "lifecycle", "concurrency-limiter.ts"), "utf8");
  assert.match(limiterSource, /private readonly maxQueued = 512/);
  assert.match(limiterSource, /this\.pending\.length < this\.maxQueued/);
  const managerSource = fs.readFileSync(path.join(packageDir, "src", "lifecycle", "subagent-manager.ts"), "utf8");
  assert.match(managerSource, /!this\.limiter\.canSchedule\(\)/);
  assert.match(managerSource, /Background agent queue is full/);
  const subagentSessionFile = path.join(packageDir, "src", "lifecycle", "subagent-session.ts");
  const subagentSessionSource = fs.readFileSync(subagentSessionFile, "utf8");
  assert.match(subagentSessionSource, /assistant\?\.stopReason === "error"/);
  assert.match(subagentSessionSource, /Partial output:/);
  assert.match(subagentSessionSource, /Subagent completed without output/);
  const lifecycle = fs.readFileSync(path.join(packageDir, "src", "lifecycle", "subagent.ts"), "utf8");
  assert.match(lifecycle, /phase === "exhausted" \|\| result\.turnBudget\.phase === "warned"/);
  assert.match(lifecycle, /if \(exhausted\) run\.markAborted/);
  const outcomes = fs.readFileSync(path.join(packageDir, "src", "observation", "outcome-delivery.ts"), "utf8");
  assert.match(outcomes, /Incomplete \(turn limit\)/);
  assert.match(outcomes, /return trimmed \|\| "No output\."/);
  const rendererSource = fs.readFileSync(path.join(packageDir, "src", "tools", "result-renderer.ts"), "utf8");
  assert.match(rendererSource, /Incomplete \(turn limit\)/);

  // Resolve omitted peers from the nested Pi package as the Pi loader does.
  const piRoot = path.join(runtimeRoot, "node_modules", "@earendil-works", "pi-coding-agent");
  const jitiFile = path.join(piRoot, "node_modules", "jiti", "lib", "jiti.cjs");
  const piRequire = require("node:module").createRequire(path.join(piRoot, "package.json"));
  const alias = { typebox: piRequire.resolve("typebox") };
  const runtimeCheck = spawnSync(process.execPath, [
    "--eval",
    `
      const jiti = require(process.argv[1])(process.argv[2], { moduleCache: false, tryNative: true, alias: ${JSON.stringify(alias)} });
      Promise.all([jiti.import(process.argv[2]), jiti.import(process.argv[3])]).then(([{ resolveSpawnConfig }, { installPuiModelResolver }]) => {
        installPuiModelResolver();
        const sol = { provider: "openai-codex", id: "gpt-5.6-sol", name: "GPT 5.6 Sol" };
        const luna = { provider: "openai-codex", id: "gpt-5.6-luna", name: "GPT 5.6 Luna" };
        const registry = {
          resolveType: (type) => type === "Worker" ? "Worker" : undefined,
          isValidType: () => true,
          getAvailableTypes: () => ["Worker", "Explorer"],
          resolveAgentConfig: () => ({ name: "Worker", displayName: "Worker", promptMode: "append", model: "profile/model", thinking: "minimal" }),
        };
        const modelRegistry = {
          getAll: () => [sol, luna],
          getAvailable: () => [sol, luna],
          find: (provider, id) => [sol, luna].find((model) => model.provider === provider && model.id === id),
        };
        const params = { subagent_type: "Worker", prompt: "test", description: "test" };
        const settings = { defaultMaxTurns: undefined };
        const mappings = { sol: "luna" };
        const mapped = resolveSpawnConfig(params, registry, { parentModel: sol, parentThinkingLevel: "xhigh", modelRegistry, modelMappings: mappings }, settings);
        if (mapped.execution.model !== luna || mapped.execution.thinking !== "xhigh") throw new Error("mapped default failed");
        const explicit = resolveSpawnConfig({ ...params, model: "sol", thinking: "low" }, registry, { parentModel: sol, parentThinkingLevel: "xhigh", modelRegistry, modelMappings: mappings }, settings);
        if (explicit.execution.model !== sol || explicit.execution.thinking !== "low") throw new Error("explicit override failed");
        const parentOnlyRegistry = { getAll: () => [sol], getAvailable: () => [sol], find: () => undefined };
        const unavailable = resolveSpawnConfig(params, registry, { parentModel: sol, parentThinkingLevel: "high", modelRegistry: parentOnlyRegistry, modelMappings: mappings }, settings);
        if (unavailable.execution.model !== sol || unavailable.execution.thinking !== "high") throw new Error("unavailable mapping fallback failed");
        const lockedRegistry = { ...registry, resolveAgentConfig: () => ({name:"Worker", locked:true, model:"sol", thinking:"low"}) };
        const locked = resolveSpawnConfig({ ...params, model:"luna", thinking:"high" }, lockedRegistry, { parentModel: sol, parentThinkingLevel:"xhigh", modelRegistry, modelMappings:mappings }, settings);
        if (locked.execution.model !== sol || locked.execution.thinking !== "low" || !locked.notes.length) throw new Error("locked model or thinking changed");
        const noRegistry = resolveSpawnConfig(params, registry, { parentModel: sol, parentThinkingLevel: "medium", modelRegistry: undefined, modelMappings: mappings }, settings);
        if (noRegistry.execution.model !== sol || noRegistry.execution.thinking !== "medium") throw new Error("missing registry fallback failed");
        const unknown = resolveSpawnConfig({ ...params, subagent_type: "Reserach" }, registry, { parentModel: sol, parentThinkingLevel: "medium", modelRegistry, modelMappings: mappings }, settings);
        if (!unknown.error?.includes("Unknown agent type") || "execution" in unknown) throw new Error("unknown type fell through");
      }).catch((error) => { console.error(error); process.exit(1); });
    `,
    jitiFile,
    spawnFile,
    path.join(repoRoot, "extensions", "pui-model-catalog", "resolver.ts"),
  ], { cwd: runtimeRoot, encoding: "utf8", windowsHide: true });
  assert.equal(runtimeCheck.status, 0, runtimeCheck.stderr || runtimeCheck.stdout);

  const importCheck = spawnSync(process.execPath, [
    "--eval",
    `
      const path = require("node:path");
      const createJiti = require(process.argv[1]);
      const jiti = createJiti(path.join(process.argv[2], "verify.cjs"), { moduleCache: false, tryNative: true, alias: ${JSON.stringify(alias)} });
      jiti.import(process.argv[3], { default: true }).then((factory) => {
        if (typeof factory !== "function") throw new Error("extension does not export a factory");
      }).catch((error) => { console.error(error); process.exit(1); });
    `,
    jitiFile,
    runtimeRoot,
    path.join(packageDir, "src", "index.ts"),
  ], { cwd: runtimeRoot, encoding: "utf8", windowsHide: true });
  assert.equal(importCheck.status, 0, importCheck.stderr || importCheck.stdout);

  const resultIntegrityCheck = spawnSync(process.execPath, [
    "--eval",
    `
      const path = require("node:path");
      const createJiti = require(process.argv[1]);
      const jiti = createJiti(path.join(process.argv[2], "result-integrity-check.cjs"), { moduleCache: false, tryNative: true, alias: ${JSON.stringify(alias)} });
      jiti.import(process.argv[3]).then(async ({ SubagentSession }) => {
        async function run(message, removeFromHistory = false, pendingQuestion = false) {
          const listeners = new Set();
          let completed = 0;
          const session = {
            messages: [{ role: "assistant", content: [{ type: "text", text: "previous run" }], stopReason: "stop" }],
            subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
            async prompt() {
              this.messages.push(message);
              for (const listener of listeners) listener({ type: "message_end", message });
              if (removeFromHistory) this.messages.pop();
            },
          };
          const wrapped = new SubagentSession(session, {
            outputFile: undefined,
            sessionId: "test",
            sessionDir: "test",
            agentName: "Explorer",
            turnLimits: { maxTurns: undefined, wrapUpTurns: 1 },
            parentContext: undefined,
            lifecycle: { completed() { completed++; } },
          });
          try {
            const result = await wrapped.runTurnLoop("test", { hasPendingQuestion: () => pendingQuestion });
            return { result, completed };
          } catch (error) {
            return { error: error.message, completed };
          }
        }
        const providerError = await run({ role: "assistant", content: [], stopReason: "error", errorMessage: "usage exhausted" });
        if (providerError.error !== "usage exhausted" || providerError.completed !== 0) throw new Error("provider error became completion: " + JSON.stringify(providerError));
        const partial = await run({ role: "assistant", content: [{ type: "text", text: "useful partial" }], stopReason: "error", errorMessage: "usage exhausted" });
        if (partial.error !== "usage exhausted\\n\\nPartial output:\\nuseful partial" || partial.completed !== 0) throw new Error("provider partial output was lost: " + JSON.stringify(partial));
        const removed = await run({ role: "assistant", content: [], stopReason: "error", errorMessage: "overflow" }, true);
        if (removed.error !== "overflow" || removed.completed !== 0) throw new Error("compacted failure lost");
        const empty = await run({ role: "assistant", content: [], stopReason: "stop" });
        if (empty.error !== "Subagent completed without output." || empty.completed !== 0) throw new Error("empty response became completion: " + JSON.stringify(empty));
        const question = await run({ role: "assistant", content: [], stopReason: "stop" }, false, true);
        if (question.result?.responseText !== "" || question.completed !== 1) throw new Error("question-only handoff failed: " + JSON.stringify(question));
        const failedQuestion = await run({ role: "assistant", content: [], stopReason: "error", errorMessage: "quota" }, false, true);
        if (failedQuestion.error !== "quota" || failedQuestion.completed !== 0) throw new Error("question masked failure");
        const success = await run({ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" });
        if (success.result?.responseText !== "done" || success.completed !== 1) throw new Error("valid response failed: " + JSON.stringify(success));
      }).catch((error) => { console.error(error); process.exit(1); });
    `,
    jitiFile,
    runtimeRoot,
    subagentSessionFile,
  ], { cwd: runtimeRoot, encoding: "utf8", windowsHide: true });
  assert.equal(resultIntegrityCheck.status, 0, resultIntegrityCheck.stderr || resultIntegrityCheck.stdout);

  const profileRoot = path.join(runtimeRoot, "profile-overlay-check");
  const profileProject = path.join(profileRoot, "project");
  fs.mkdirSync(path.join(profileRoot, "agents"), { recursive: true });
  fs.mkdirSync(path.join(profileProject, ".pi", "agents"), { recursive: true });
  fs.writeFileSync(path.join(profileRoot, "agents", "Explorer.md"), "---\ndescription: global override\n---\nglobal\n");
  fs.writeFileSync(path.join(profileRoot, "agents", "Custom.md"), "---\ndescription: added profile\n---\ncustom\n");
  fs.writeFileSync(path.join(profileProject, ".pi", "agents", "explorer.md"), "---\ndescription: project override\nenabled: false\n---\nproject\n");

  const renderedCheck = spawnSync(process.execPath, [
    "--eval",
    `
      const path = require("node:path");
      const createJiti = require(process.argv[1]);
      const jiti = createJiti(path.join(process.argv[2], "rendered-policy-check.cjs"), { moduleCache: false, tryNative: true, alias: ${JSON.stringify(alias)} });
      Promise.all([
        jiti.import(process.argv[3]),
        jiti.import(process.argv[4]),
        jiti.import(process.argv[5]),
        jiti.import(process.argv[6]),
        jiti.import(process.argv[7]),
        ...["lifecycle/subagent-manager", "lifecycle/concurrency-limiter", "tools/steer-tool", "observation/notification", "observation/outcome-delivery", "lifecycle/create-subagent-session", "service/service-adapter"]
          .map(name => jiti.import(path.resolve(path.dirname(process.argv[3]), "..", name + ".ts"))),
      ]).then(async ([defaultsModule, typesModule, promptsModule, toolModule, customAgentsModule,
        { SubagentManager }, { ConcurrencyLimiter }, { AbortTool }, { NotificationManager }, { renderOutcomeBody }, { createSubagentSession }, { SubagentsServiceAdapter }]) => {
        const { DEFAULT_AGENTS } = defaultsModule;
        const { AgentTypeRegistry } = typesModule;
        const { buildAgentPrompt } = promptsModule;
        const { AgentTool } = toolModule;
        const names = [...DEFAULT_AGENTS.keys()];
        if (JSON.stringify(names) !== JSON.stringify(["Worker", "Explorer"])) throw new Error("default taxonomy drifted: " + JSON.stringify(names));
        const registry = new AgentTypeRegistry(() => new Map());
        const assert = require("node:assert/strict");
        // SDK callers can request bypassQueue independently of foreground.
        const gate = Promise.withResolvers();
        const pool = new SubagentManager({
          registry,
          limiter: new ConcurrencyLimiter(() => 128),
          createSubagentSession: async () => ({
            subscribe: () => () => {},
            runTurnLoop: () => gate.promise,
          }),
        });
        const service = new SubagentsServiceAdapter(pool, () => undefined, {
          currentCtx: {}, buildSnapshot: () => ({}), getSessionInfo: () => ({}),
        });
        const background = () => service.spawn("Worker", "test", {foreground:false, bypassQueue:true});
        for (let i = 0; i < 128; i++) assert.equal(pool.getRecord(background()).status, "running");
        for (let i = 0; i < 512; i++) assert.equal(pool.getRecord(background()).status, "queued");
        assert.throws(background, /queue is full/);
        assert.equal(pool.listAgents().length, 640);
        const foreground = service.spawn("Worker", "test", {foreground:true, bypassQueue:true});
        assert.equal(pool.getRecord(foreground).status, "running");
        gate.resolve({responseText:"done", turnBudget:{phase:"within"}});
        await Promise.all(pool.listAgents().map(record => record.promise));
        assert.ok(pool.listAgents().every(record => record.status === "completed"));
        const sent = [];
        const notifications = new NotificationManager((message, options) => sent.push({ message, options }));
        notifications.onParentAgentStart();
        const releases = [];
        const manager = new SubagentManager({
          registry,
          limiter: new ConcurrencyLimiter(() => 1, 1),
          createSubagentSession: async () => ({
            subscribe() { return () => {}; },
            runTurnLoop() { return new Promise(resolve => releases.push(resolve)); },
          }),
        });
        const launch = () => manager.spawn({}, "Worker", "task", { description: "test", background: { kind: "explicit", isBackground: true } });
        const first = manager.getRecord(launch());
        const queued = manager.getRecord(launch());
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(first.status, "running");
        assert.equal(queued.status, "queued");
        assert.throws(launch, /queue is full/);
        assert.equal(manager.listAgents().length, 2);
        const abort = new AbortTool(manager);
        await abort.execute("1", { agent_id: queued.id });
        assert.equal(queued.status, "stopped");
        notifications.sendCompletion(queued, queued.puiRunIdentity);
        notifications.onParentTurnEnd();
        notifications.onParentAgentSettled();
        assert.equal(sent.length, 1);
        assert.equal(sent[0].options.deliverAs, "steer");
        assert.match(renderOutcomeBody(queued), /never started/);
        assert.equal(renderOutcomeBody({status:"completed",result:"  "}), "No output.");
        assert.equal(manager.startResume(first.id, "new", {background:false}).reason, "still-running");
        releases.shift()({ responseText: "partial", turnBudget: {phase:"warned"} });
        await first.promise;
        assert.equal(first.status, "aborted");
        assert.equal(first.result, "partial");
        first.markConsumed();
        notifications.sendCompletion(first, first.puiRunIdentity);
        assert.equal(sent.length, 1);
        const prior = first.puiRunIdentity;
        const resumed = manager.startResume(first.id, "resume", {background:false});
        assert.equal(resumed.kind, "started");
        assert.notEqual(first.puiRunIdentity, prior);
        assert.equal(manager.startResume(first.id, "duplicate", {background:false}).kind, "refused");
        await abort.execute("2", { agent_id: first.id });
        assert.equal(first.status, "stopped");
        releases.shift()({ responseText: "", turnBudget: {phase:"within"} });
        await first.promise;
        assert.equal(releases.length, 0);
        const resumedTool = new AgentTool(manager, {}, { maxConcurrent:1 }, registry, process.argv[2]);
        const resume = resumedTool.execute("resume", { resume:first.id, prompt:"continue", subagent_type:"unknown" });
        releases.shift()({ responseText:"resumed", turnBudget:{phase:"within"} });
        const result = await resume;
        assert.match(result.content[0].text, /resumed/);
        assert.equal(first.consumed, true);
        const builtins = ["read", "bash", "edit", "write", "grep", "find", "ls", "load_skill"];
        if (JSON.stringify(registry.getToolNamesForType("Worker")) !== JSON.stringify(builtins)) throw new Error("Worker tools drifted");
        assert.deepEqual(registry.getToolNamesForType("Explorer"), ["read", "bash", "grep", "find", "ls", "load_skill", "web_search", "source_check", "fetch_content", "get_search_content"]);
        const retired = ["Explore", "Research", "Plan", "general-purpose"];
        const customRegistry = new AgentTypeRegistry(() => new Map(retired.map(name => [
          name, { name, description: "custom", systemPrompt: "custom", promptMode: "append" },
        ])));
        for (const name of retired) {
          assert.equal(registry.resolveType(name), undefined);
          assert.equal(customRegistry.resolveType(name.toUpperCase()), name);
        }
        const caseOverrideRegistry = new AgentTypeRegistry(() => new Map([
          ["explorer", { name: "explorer", description: "user override", systemPrompt: "custom", promptMode: "append", toolNames: ["read"] }],
          ["Custom", { name: "Custom", description: "added profile", systemPrompt: "custom", promptMode: "append" }],
        ]));
        if (caseOverrideRegistry.resolveType("Explorer") !== "explorer" || caseOverrideRegistry.getDefaultAgentNames().includes("Explorer")) throw new Error("case-variant default override failed");
        if (caseOverrideRegistry.resolveAgentConfig("EXPLORER").description !== "user override") throw new Error("case-variant override config failed");
        if (!caseOverrideRegistry.getUserAgentNames().includes("Custom")) throw new Error("added custom profile missing");
        const loadedProfiles = customAgentsModule.loadCustomAgents(process.argv[8]);
        const fileRegistry = new AgentTypeRegistry(() => loadedProfiles);
        if (fileRegistry.resolveType("EXPLORER") !== "explorer") throw new Error("project case-variant profile did not override global/default");
        if (fileRegistry.isValidType("Explorer") !== false || fileRegistry.resolveAgentConfig("Explorer").description !== "project override") throw new Error("disabled project override was not preserved");
        if (!fileRegistry.getUserAgentNames().includes("Custom")) throw new Error("filesystem custom profile missing");
        const env = { isGitRepo: true, branch: "main", platform: "win32" };
        const { buildSystemPrompt } = await import(require("node:url").pathToFileURL(process.argv[9]).href);
        const cwd = "C:/repo";
        const structured = buildSystemPrompt({
          cwd,
          selectedTools: ["read", "bash", "parent_only_tool"],
          toolSnippets: {parent_only_tool: "parent capability"},
          promptGuidelines: ["Parent-only rule"],
          appendSystemPrompt: "Keep this authority.",
          contextFiles: [{path: cwd + "/AGENTS.md", content: "Keep this project rule."}],
          skills: [{name:"parent_only_skill", description:"test", filePath:cwd + "/SKILL.md"}],
          model: {provider:"test", name:"parent_only_model", id:"parent_only_model"},
        });
        const preamble = "Help users inspect files, run commands, and modify code.";
        assert.ok(structured.includes(preamble));
        const customTools = ["codemode", "tool_search", "mcp__browser__*"];
        const childRegistry = new AgentTypeRegistry(() => new Map([
          ["Custom", {name:"Custom", systemPrompt:"CUSTOM", promptMode:"append", toolNames:customTools}],
        ]));
        const cases = [...names, "Custom"].map(type => ({ type }));
        const overrideRegistry = new AgentTypeRegistry(() => new Map([
          ["Explorer", { name: "Explorer", systemPrompt: "CUSTOM", promptMode: "append", toolNames: registry.getToolNamesForType("Explorer") }],
        ]));
        cases.push({ type: "Explorer", optOut: true }, { type: "Explorer", override: true }, { type: "Worker", noUpdates: true });
        for (const { type, optOut, override, noUpdates } of cases) {
          let child, loader;
          const channels = noUpdates ? ["ask_parent"] : ["ask_parent", "notify_parent"];
          await createSubagentSession({
            type, snapshot: {cwd, systemPrompt: structured}, model:{provider:"test"}, askParent() {}, notifyParent: noUpdates ? undefined : () => {},
          }, {
            registry: override ? overrideRegistry : childRegistry,
            lifecycle: {spawning() {}, sessionCreated() {}, bound() {}, disposed() {}},
            resolvePromptInheritance: () => "full",
            listParentToolNames: () => ["mcp__browser__read", "mcp__other__write", ...customTools.slice(0,2), ...(optOut ? [] : ["web_enable"])],
            io: {
              detectEnv: async () => env,
              assemblerIO: {buildAgentPrompt, loadProjectContext: () => ""},
              getAgentDir: () => process.argv[8], deriveSessionDir: () => process.argv[8],
              createSettingsManager: () => ({}), createLoaderSettingsManager: settings => settings,
              createResourceLoader: options => { loader = options; return {async reload() {}}; },
              createSessionManager: () => ({ newSession() {}, getSessionId: () => "child", getSessionFile: () => undefined }),
              async createSession(options) {
                child = options;
                const web = ["web_search", "source_check", "fetch_content", "get_search_content"];
                let active = optOut ? ["read", ...web] : ["read"];
                return { session: {
                  messages: [], subscribe: () => () => {},
                  getAllTools: () => [...web, "unrelated"].map(name => ({ name, exposure: "deferred" })),
                  getActiveToolNames: () => active,
                  setActiveToolsByName: names => { active = names; },
                  async bindExtensions() {
                    assert.deepEqual(active, type === "Explorer" && !override && !optOut ? ["read", ...web] : ["read"]);
                  },
                } };
              },
            },
          });
          const prompt = loader.systemPromptOverride();
          assert.deepEqual(child.customTools.map(tool => tool.name), channels);
          assert.ok(prompt.includes("Keep this authority.") && prompt.includes("Keep this project rule."));
          assert.deepEqual(child.excludeTools, ["subagent", "get_subagent_result", "steer_subagent", "abort_subagent"]);
          if (override) {
            assert.ok(prompt.includes("CUSTOM"));
            assert.deepEqual(child.tools, [...registry.getToolNamesForType(type), ...channels]);
          } else if (type === "Custom") {
            assert.ok(prompt.includes(preamble) && prompt.includes("CUSTOM"));
            assert.deepEqual(loader.extensionFactories.map(f => f.name), ["codemode", "tool-search", "mcp"]);
            assert.deepEqual(child.tools, ["codemode", "tool_search", "mcp__browser__read", "ask_parent", "notify_parent"]);
          } else {
            for (const forbidden of [preamble, "parent_only_tool", "Parent-only rule", "parent_only_skill", "parent_only_model"]) {
              assert.ok(!prompt.includes(forbidden), type + " retained " + forbidden);
            }
            assert.deepEqual(child.tools, [...registry.getToolNamesForType(type), ...channels]);
            assert.deepEqual(loader.extensionFactories, []);
          }
        }
        const skillBlock = "\\n\\nThe following skills provide specialized instructions for specific tasks.\\nUse the read tool to load a skill's file when the task matches its description.\\nWhen a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.\\n\\n<available_skills>\\n  <skill><name>sample</name></skill>\\n</available_skills>";
        const parentPrompt = [
          "AUTHORITY_RULE: preserve inherited authority.",
          "",
          "Available tools:",
          "- parent_only_tool: unavailable to children",
          "",
          "In addition to the tools above, you may have access to other custom tools depending on the project.",
          "",
          "Guidelines:",
          ...${JSON.stringify(subagentsPatch.PARENT_OWNERSHIP_GUIDELINES)},
          "",
          "Pi documentation (preserved heading)",
          "PROJECT_RULE: preserve project instructions.",
        ].join("\\n") + skillBlock;
        const inherited = { systemPrompt: parentPrompt, cwd: "C:/repo" };
        for (const name of names) {
          const config = DEFAULT_AGENTS.get(name);
          if (config.runInBackground !== true) throw new Error(name + " does not default to background execution");
          const rendered = buildAgentPrompt(config, "C:/repo", env, inherited);
          for (const kept of ["AUTHORITY_RULE", "PROJECT_RULE"]) if (!rendered.includes(kept)) throw new Error(name + " lost " + kept);
          for (const removed of ["parent_only_tool", "<available_skills>", ${JSON.stringify(subagentsPatch.PARENT_OWNERSHIP_GUIDELINES[0])}]) if (rendered.includes(removed)) throw new Error(name + " retained " + removed);
          if (config.systemPrompt.includes("Default tools before policy filtering")) throw new Error(name + " retained static prose tool list");
          if ((rendered + skillBlock).split("<available_skills>").length - 1 !== 1) throw new Error(name + " duplicates child skills");
          if (rendered.trim().split(/\\s+/).length > 400) throw new Error(name + " effective fixed prompt exceeds 400 words");
          if (name === "Worker") {
            if (!rendered.endsWith("<agent_instructions>\\n" + config.systemPrompt + "\\n</agent_instructions>")) throw new Error("Worker contract is not the final specialist content");
          } else {
            if (!config.systemPrompt.startsWith("# Instructions\\n")) throw new Error(name + " does not close # Environment with # Instructions");
            if (!rendered.endsWith(config.systemPrompt)) throw new Error(name + " specialist prompt is not last");
          }
        }
        const definition = new AgentTool({}, {}, { defaultMaxTurns: undefined, maxConcurrent: 4 }, registry, process.argv[2]).toToolDefinition();
        const wordCount = (text) => String(text ?? "").trim().split(/\\s+/).filter(Boolean).length;
        const parameterText = Object.values(definition.parameters.properties).map((schema) => schema.description ?? "").join("\\n");
        const descriptionWords = wordCount(definition.description);
        const interfaceWords = wordCount(definition.description + "\\n" + parameterText);
        if (definition.description.includes("\\n\\n\\n")) throw new Error("parent tool description has redundant blank paragraphs");
        if (descriptionWords > 460) throw new Error("parent tool description exceeds 460 words: " + descriptionWords);
        if (interfaceWords > 680) throw new Error("complete parent-facing interface exceeds 680 words: " + interfaceWords);
        for (const rule of ${JSON.stringify(subagentsPatch.PARENT_OWNERSHIP_GUIDELINES)}) {
          if (definition.description.split(rule).length - 1 !== 1) throw new Error("parent rule missing or duplicated: " + rule);
        }
        for (const name of names) if (!definition.description.includes(DEFAULT_AGENTS.get(name).toolGuideline)) throw new Error(name + " route guideline missing");
        if (definition.description.includes("Use Plan for architecture")) throw new Error("Plan route remains");
        if (definition.description.includes("Provide clear, detailed prompts so the agent can work autonomously")) throw new Error("redundant generic prompt guidance remains");
        if (definition.description.includes("Subagent results are returned as text")) throw new Error("conflicting summarize-only guideline remains");
        const promptDescription = definition.parameters.properties.prompt.description;
        if (!promptDescription.includes("One distinct delegated deliverable") || !promptDescription.includes("Name ownership, exclusions, evidence, output, stop condition, and any reserved main track")) throw new Error("prompt parameter does not enforce distinct ownership");
        const resumeDescription = definition.parameters.properties.resume.description;
        if (!resumeDescription.includes("waits until the resumed turn finishes") || !resumeDescription.includes("ignores other fields")) throw new Error("resume parameter does not disclose synchronous wait and ignored fields");
        const backgroundDescription = definition.parameters.properties.run_in_background.description;
        if (!backgroundDescription.includes("PUI built-ins: background; no profile default: foreground") || !backgroundDescription.includes("Omitted uses the selected profile default") || !backgroundDescription.includes("explicit user request")) throw new Error("background parameter does not document execution-mode resolution");
        const typeDescription = definition.parameters.properties.subagent_type.description;
        if (!typeDescription.includes("Use an exact listed name; unknown names fail closed")) throw new Error("type parameter omits fail-closed guidance");
        const thinkingValues = definition.parameters.properties.thinking.anyOf?.map((schema) => schema.const);
        if (JSON.stringify(thinkingValues) !== JSON.stringify(["off", "minimal", "low", "medium", "high", "xhigh", "max"])) throw new Error("thinking schema is not the exact literal union");
        if (definition.parameters.properties.max_turns.type !== "integer") throw new Error("max_turns schema accepts fractional turns");
        console.log("Subagent lifecycle and policy verified");
      }).catch((error) => { console.error(error); process.exit(1); });
    `,
    jitiFile,
    runtimeRoot,
    path.join(packageDir, "src", "config", "default-agents.ts"),
    path.join(packageDir, "src", "config", "agent-types.ts"),
    path.join(packageDir, "src", "session", "prompts.ts"),
    path.join(packageDir, "src", "tools", "agent-tool.ts"),
    path.join(packageDir, "src", "config", "custom-agents.ts"),
    profileProject,
    path.join(piRoot, "dist", "core", "system-prompt.js"),
  ], { cwd: runtimeRoot, encoding: "utf8", windowsHide: true, env: { ...process.env, PI_CODING_AGENT_DIR: profileRoot } });
  assert.equal(renderedCheck.status, 0, renderedCheck.stderr || renderedCheck.stdout);
  assert.match(renderedCheck.stdout, /Subagent lifecycle and policy verified/);

  assert.equal(subagentsPatch.verify(packageDir).ok, true);
  assert.equal(subagentsPatch.apply(packageDir).action, "already-patched");
  assert.equal(subagentsPatch.remove(packageDir).action, "restored");
  for (const relative of files) {
    const file = path.join(packageDir, ...relative.split("/"));
    assert.equal(fs.readFileSync(file, "utf8"), originals[relative], relative);
    assert.equal(fs.existsSync(`${file}${config.backupSuffix}`), false, `${relative} backup remains`);
  }
  assert.equal(fs.existsSync(path.join(packageDir, config.manifest)), false, "subagent ownership manifest remains");
}

function assertGoalArtifact(goal, root) {
  const read = () => fs.readdirSync(goal, { recursive: true }).sort().map(name => {
    const file = path.join(goal, name);
    return [name, fs.statSync(file).isDirectory() ? null : fs.readFileSync(file)];
  });
  const originals = read();
  const chunks = path.join(goal, "chunks");
  const sources = fs.readdirSync(chunks).filter(name => name.endsWith(".ts"))
    .map(name => path.join(chunks, name));
  const readSource = file => fs.readFileSync(file, "utf8");
  const settings = sources.find(file => readSource(file).includes("completionSummary: { enabled: true }"));
  const runtime = sources.find(file => readSource(file).includes("function goalCompletionGuardBlock("));
  assert.ok(settings && runtime, "Missing native goal settings or prompt chunk");
  const entry = path.join(goal, "index.ts");
  const upstream = readSource(entry);
  assert.match(upstream, /MAX_COMPLETION_SUMMARY_LENGTH = 4e3;/);
  assert.match(upstream, /if \(runtime.settings.completionSummary.enabled\) \{\s+runtime.completionSummary.accept\(/);
  const nativeRuntime = readSource(runtime);
  assert.match(nativeRuntime, /function parseObjective\(kind, input\)/);
  assert.match(nativeRuntime, /var CompletionSummary = class/);
  assert.match(nativeRuntime, /showCompletionStatus\(ctx\)/);
  assert.match(upstream, /runtime\.showCompletionStatus\(ctx\);/);
  assert.equal(goalPatch.verify(goal).ok, true);
  assert.equal(goalPatch.remove(goal).action, "absent");
  assert.deepEqual(read(), originals, "Goal cleanup must leave every native dist file unchanged");
  const applied = goalPatch.applyReview(goal);
  assert.equal(applied.action, "applied", applied.reason);
  assert.equal(goalPatch.verifyReview(goal).ok, true);
  assert.equal(goalPatch.applyReview(goal).action, "unchanged");
  require("./verify-goal-review.js")(root);
  assert.equal(goalPatch.remove(goal).action, "restored");
  assert.deepEqual(read(), originals, "Goal review uninstall must restore every native dist file");
}

async function assertBackgroundTasksArtifact(packageDir, runtimeRoot) {
  const config = stack.backgroundTasksPromptPatch;
  const file = path.join(packageDir, config.bundle);
  const original = fs.readFileSync(file, "utf8");
  assert.equal(backgroundTasksPatch.apply(packageDir).action, "patched");
  assert.equal(backgroundTasksPatch.verify(packageDir).ok, true);
  assert.equal(backgroundTasksPatch.apply(packageDir).action, "already-patched");

  const patched = fs.readFileSync(file, "utf8");
  assert.equal(patched.split(backgroundTasksPatch.RUNTIME_ISOLATION_SENTINEL).length - 1, 1);
  assert.doesNotMatch(patched, /^[ \t]*\/\/[#@]\s*sourceMappingURL=/m);
  // Resolve the extension's ESM peers from Pi's nested dependency tree.
  const piRoot = path.join(runtimeRoot, "node_modules", stack.upstream.agentRuntime.npm);
  const runtimeCheck = spawnSync(process.execPath, [
    "--input-type=module",
    "--eval",
    `import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
const url = pathToFileURL(${JSON.stringify(file)}).href;
const peers = new Set(["typebox", "@earendil-works/pi-ai", "@earendil-works/pi-tui", "@earendil-works/pi-coding-agent"]);
registerHooks({ resolve(specifier, context, next) {
  return next(specifier, context.parentURL === url && peers.has(specifier)
    ? { ...context, parentURL: import.meta.url } : context);
} });
const loaded = await import(url);
const registrations = () => {
  const tools = new Map(), handlers = new Map();
  const api = new Proxy({
    events: { on() {} },
    on(event, handler) { const registered = handlers.get(event) ?? []; registered.push(handler); handlers.set(event, registered); },
    registerTool(tool) { tools.set(tool.name, tool); },
  }, { get(target, property) { return property in target ? target[property] : () => {}; } });
  const spawnProcess = () => {
    const child = new EventEmitter();
    child.pid = 0;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end() {}, write() {} };
    queueMicrotask(() => child.emit("spawn"));
    return child;
  };
  loaded.default(api, { spawnProcess, killWindowsProcessTree() { throw new Error("mock signal failure"); } });
  return { tools, handlers };
};
const first = registrations(), second = registrations();
const startGuidance = first.tools.get("bg_start").promptGuidelines.join(" ");
if (!startGuidance.includes("no immediate wait") || !startGuidance.includes("continue independent work without waiting")) throw new Error("background task wait guidance drift");
const expected = ["bg_kill", "bg_logs", "bg_send", "bg_start", "bg_status", "bg_wait"];
if (JSON.stringify([...first.tools.keys()].sort()) !== JSON.stringify(expected) || JSON.stringify([...second.tools.keys()].sort()) !== JSON.stringify(expected)) throw new Error("background-task tool registration drift");
const events = ["session_shutdown", "session_start", "session_tree", "turn_start", "tool_call",
  "tool_execution_end", "turn_end", "agent_settled", "input", "agent_before_settle", "session_compact",
  "session_compact_failed", "session_before_tree", "session_before_switch", "session_before_fork", "before_agent_start"];
for (const { handlers } of [first, second]) {
  if (handlers.size !== events.length || !events.every(event => handlers.has(event))) throw new Error("background-task lifecycle registration drift");
}
const context = { cwd: process.cwd(), isProjectTrusted: () => true, hasUI: false, ui: { getToolsExpanded: () => false, setWidget() {}, notify() {} } };
const signal = new AbortController().signal;
for (const [instance, id] of [[first, "one"], [second, "two"]]) {
  const sessionManager = { getSessionId: () => id, getBranch: () => [] };
  for (const start of instance.handlers.get("session_start")) await start({}, { ...context, sessionManager });
}
await first.tools.get("bg_start").execute("pui-start", { name: "isolated-a", command: "echo ok" }, signal, () => {}, context);
const firstStatus = await first.tools.get("bg_status").execute("pui-status-a", {}, signal, () => {}, context);
const secondStatus = await second.tools.get("bg_status").execute("pui-status-b", {}, signal, () => {}, context);
if (firstStatus.details.tasks.length !== 1 || secondStatus.details.tasks.length !== 0) throw new Error("background-task runtime state crossed factory instances");
const activities = globalThis[Symbol.for("pui.background-tasks.activity.v1")];
const empty = await activities.get("two").stopAll();
const batch = await activities.get("one").stopAll();
if (empty.requested !== 0 || batch.requested !== 1 || batch.failed !== 1 || batch.stopped || batch.stillRunning ||
    !activities.get("one")() || activities.get("two")()) throw new Error("session stop-all failed to isolate tasks or report signal failure");
const kill = id => first.tools.get("bg_kill").execute("pui-kill-" + id, { id }, signal, () => {}, context);
const failed = await kill("isolated-a");
if (failed.isError !== true || failed.details.status !== "running" || !failed.content[0].text.includes("Failed to send SIGTERM")) throw new Error("bg_kill did not report failed signal and current status");
const missing = await kill("missing-task");
if (missing.isError !== true || !missing.content[0].text.includes("Task not found")) throw new Error("bg_kill did not report missing task");`,
  ], { cwd: piRoot, encoding: "utf8", windowsHide: true });
  assert.equal(runtimeCheck.status, 0, runtimeCheck.stderr || runtimeCheck.stdout);

  assert.equal(backgroundTasksPatch.remove(packageDir).action, "restored");
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.equal(fs.existsSync(`${file}${config.backupSuffix}`), false, "background-task backup remains");
  assert.equal(fs.existsSync(`${file}${config.manifestSuffix}`), false, "background-task ownership manifest remains");
}

async function assertNativeMcp(root) {
  const pi = path.join(root, "node_modules", stack.upstream.agentRuntime.npm);
  assert.equal(require(path.join(pi, "package.json")).version, stack.upstream.agentRuntime.version);
  const { loadMcpConfig, getMcpToolExposure } = await import(pathToFileURL(path.join(pi, "dist/extensions/mcp/config.js")));
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(agentDir);
  const result = spawnSync(process.execPath, [path.join(repoRoot, "lib/pui-config.js"), "apply-mcp",
    path.join(agentDir, "mcp.json"), path.join(root, "shared.json"), path.join(agentDir, "settings.json")],
    { cwd: root, encoding: "utf8", windowsHide: true, env: { ...process.env, HOME: root, USERPROFILE: root } });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const { servers, errors } = loadMcpConfig({ agentDir, cwd: root, projectTrusted: false });
  assert.deepEqual(errors, []);
  assert.deepEqual(servers.map(server => server.name), ["playwright"]);
  const { config } = servers[0];
  assert.equal(config.command, "npx");
  assert.deepEqual(config.args, stack.mcp.args);
  assert.notEqual(config.enabled, false);
  for (const tool of Object.keys(stack.mcp.toolExposure)) assert.equal(getMcpToolExposure(config, tool), "direct");
  assert.equal(getMcpToolExposure(config, "browser_evaluate"), "deferred");
}

function installArtifacts(root, goalOnly) {
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ private: true }) + "\n", "utf8");
  const specs = [
    `${stack.upstream.goal.npm}@${stack.upstream.goal.version}`,
    ...goalOnly ? [] : [
      `${stack.upstream.subagents.npm}@${stack.upstream.subagents.version}`,
      `${stack.upstream.backgroundTasks.npm}@${stack.upstream.backgroundTasks.version}`,
    ],
    `${stack.upstream.agentRuntime.npm}@${stack.upstream.agentRuntime.version}`,
  ];
  const args = [
    "install",
    "--prefix",
    root,
    "--install-strategy=nested",
    "--ignore-scripts",
    "--omit=peer",
    "--no-package-lock",
    "--no-save",
    "--no-audit",
    "--no-fund",
    ...specs,
  ];
  const [executable, ...commandArgs] = npmCommand(args);
  const result = spawnSync(executable, commandArgs, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: "inherit",
    shell: executable === "npm.cmd",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`npm install failed with exit ${result.status}`);
}

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-prompt-patches-artifact-"));
  try {
    const goalOnly = process.argv.includes("--goal-only");
    installArtifacts(temp, goalOnly);
    const goal = path.join(temp, "node_modules", stack.upstream.goal.npm, "dist");
    assertGoalArtifact(goal, temp);
    if (goalOnly) return;
    assertSubagentsArtifact(packageDir(temp, stack.subagentsPromptPatch.packagePath), temp);
    await assertBackgroundTasksArtifact(packageDir(temp, stack.backgroundTasksPromptPatch.packagePath), temp);
    await assertNativeMcp(temp);
    console.log("Published native goal, legacy cleanup no-op and native Pi MCP checks passed");
    console.log(`Published ${stack.upstream.subagents.npm}@${stack.upstream.subagents.version} and ${stack.upstream.backgroundTasks.npm}@${stack.upstream.backgroundTasks.version} prompt patch artifacts passed`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
