#!/usr/bin/env node
// PUI-managed, version-anchored compatibility patch for
// @99percentpeople/pi-background-tasks.
//
// The upstream 2.2.0 bundle registers six tools with 28 overlapping system-
// prompt guidelines plus verbose descriptions and schema text. It also keeps
// mutable task and persistence state at module scope, which leaks across Pi's
// cached extension-factory instances. PUI compacts the metadata, gives each
// default-factory invocation its own state, publishes session-scoped activity
// for Pi Web's idle gate, and makes each PTY teardown single-shot. Install and
// update reapply the patch after `pi install`; uninstall restores the original
// only while the installed output still exactly matches the owned transform.

"use strict";

const stack = require("../stack.json");

const PATCH_CONFIG = stack.backgroundTasksPromptPatch;
const SENTINEL = `/* pui-background-tasks-patch:compact-guidance-v${PATCH_CONFIG.revision} */`;
const RUNTIME_ISOLATION_SENTINEL = "/* pui-background-tasks-runtime-isolation */";
const ACTIVITY_SENTINEL = "/* pui-background-tasks-session-activity */";
// Pi Web also binds extensions in tui mode. Only its PUI bridge installs the session broker.
const WIDGET_HINT = 'let M=B?"to collapse":"to expand",U=y.length>If.collapsedTaskLimit?';
const WEB_AWARE_HINT = WIDGET_HINT.replace("U=y.length", 'U=!globalThis[Symbol.for("pui.session-broker.v1")]&&y.length');
// Include adjacent bg_kill logic to avoid changing other tools' error handling.
const MISSING_TASK = 'if(!M)return{content:[{type:"text",text:`Task not found: ${z.id}`}],details:{}};if(await M.transportExitPending?.catch(()=>{}),!g(M))';
const STOP_SIGNAL = 'let U=z.force?"SIGKILL":"SIGTERM";try{await Bf(M,U,R),await d(M,R)}';
const FINISHED_STATUS = 'function n(f){return f==="completed"||f==="failed"||f==="stopped"}';
const FAILED_SIGNAL = 'details:{id:M.id,name:M.name,...O(M)}}}return await p(M,z.force?500:2500)';
const MISSING_TASK_ERROR = MISSING_TASK.replace("return{", "return{isError:true,");
const FAILED_SIGNAL_ERROR = FAILED_SIGNAL.replace("details:{", "isError:true,details:{status:M.status,signal:U,");
const PTY_GUARD_SENTINEL = "/* pui-background-tasks-pty-kill-once */";
const BACKGROUND_ACTIVITY_SYMBOL = "pui.background-tasks.activity.v1";
const START_ANCHOR = 'y({name:"bg_start"';
const PTY_TASK_ANCHOR = 'x={kind:"pty",pid:D.pid,pty:D}';
const SESSION_START_ANCHOR = 'f.on("session_start",async(z,R)=>{';
const SESSION_SHUTDOWN_ANCHOR = 'f.on("session_shutdown",async(z,R)=>{';
const FACTORY_ANCHOR = "function r0(f,$={})";

function makePtyKillIdempotent(pty) {
  let killed = false;
  const kill = pty.kill.bind(pty);
  pty.kill = (...args) => {
    if (killed) return undefined;
    killed = true;
    return kill(...args);
  };
  return pty;
}

const PTY_GUARD_SOURCE = makePtyKillIdempotent.toString()
  .replace(/\s+/g, " ")
  .replace("makePtyKillIdempotent", "__puiMakePtyKillIdempotent");
// Serialized into each isolated factory. Keep the registry entry callable for Pi Web's idle gate.
function createBackgroundActivity(registry, sessionId, running, sendStop, probe, waitForExit, isFinished) {
  const activity = () => running.size > 0;
  const ownsSession = () => registry.get(sessionId) === activity;
  let pending;

  async function stopOne(task, signal) {
    await task.transportExitPending;
    if (isFinished(task.status)) return "stopped";
    if (signal.aborted || !ownsSession() || !running.has(task) || task.status !== "running") return "failed";
    await sendStop(task, "SIGTERM", signal);
    await probe(task, signal);
    await waitForExit(task, 2500);
    if (isFinished(task.status)) return "stopped";
    return task.status === "running" ? "stillRunning" : "failed";
  }

  async function stopBatch(tasks) {
    const controller = new AbortController();
    let timer;
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => {
        controller.abort();
        resolve("failed");
      }, 5000);
    });
    try {
      const results = await Promise.all(tasks.map(task =>
        Promise.race([stopOne(task, controller.signal).catch(() => "failed"), deadline])
      ));
      const counts = { requested: tasks.length, stopped: 0, failed: 0, stillRunning: 0 };
      for (const result of results) counts[result]++;
      return counts;
    } finally {
      clearTimeout(timer);
    }
  }

  activity.stopAll = async () => {
    if (!ownsSession()) throw Error("Background task session is no longer active");
    return pending ??= stopBatch([...running]).finally(() => { pending = undefined; });
  };
  return activity;
}

const ISOLATED_RUNTIME_HELPERS = `${ACTIVITY_SENTINEL}
const __puiBackgroundActivityRegistry=globalThis[Symbol.for(${JSON.stringify(BACKGROUND_ACTIVITY_SYMBOL)})]??=new Map;
let __puiBackgroundActivitySessionId, __puiHasActivity;
function __puiPublishBackgroundActivity(a) {
  __puiClearBackgroundActivity();
  __puiBackgroundActivitySessionId = a.sessionManager.getSessionId();
  __puiHasActivity = (${createBackgroundActivity.toString()})(__puiBackgroundActivityRegistry, __puiBackgroundActivitySessionId, h, Bf, d, p, n);
  __puiBackgroundActivityRegistry.set(__puiBackgroundActivitySessionId, __puiHasActivity);
}
function __puiClearBackgroundActivity() {
  if (__puiHasActivity && __puiBackgroundActivityRegistry.get(__puiBackgroundActivitySessionId) === __puiHasActivity) {
    __puiBackgroundActivityRegistry.delete(__puiBackgroundActivitySessionId);
  }
  __puiHasActivity = undefined;
}
${PTY_GUARD_SENTINEL}${PTY_GUARD_SOURCE}`.replace(/\s+/g, " ");

const PUI_GUIDELINES = [
  "Use bg_start only when the user requests background execution, the process must remain available for later interaction, or useful work can proceed concurrently. Otherwise, when the result is needed before continuing, use foreground bash with an appropriate timeout. Set wakeAgent=true only for finite tasks with user permission and no immediate wait.",
  "Calls concerning the same task execute in source order; emit dependent bg_* calls together when needed immediately. Different tasks can run concurrently. When you need a finite task's result immediately, emit bg_start → bg_wait in the same response and add bg_logs only for multiline pipe or PTY output. Otherwise continue independent work without waiting.",
  "Use bg_wait once when finite completion is needed. Do not use it for persistent servers or watchers, poll with bg_status or bg_logs, or wait again after a timeout unless the user asks. A timeout leaves the task running.",
  "Use bg_status only for requested metadata, diagnosis, or listing when the task reference is unknown. Treat a returned Environment as the task's fixed launch host and cwd; an SSH task stays on that target and cwd even if the active workspace changes.",
  "After bg_send, add bg_wait or bg_logs only when completion or fuller output is needed. After bg_kill, add bg_logs only when final output is needed.",
  "Running bg_start tasks survive ordinary agent runs but terminate on reload or shutdown. Finished tasks are retained only through the current run — or the next one when they finish while idle — so collect needed output in the current workflow.",
];

const PUI_TOOL_METADATA = {
  bg_start: {
    description: "Start a background task for later interaction or useful concurrency. Use pipe mode by default and PTY only for interactive or terminal-aware programs. Returns a task reference and launch details.",
    promptSnippet: "Start background work for later use or concurrency",
  },
  bg_wait: {
    description: "Wait for a finite task to finish or time out. Returns status and the latest pipe line when available; timeout leaves the task running.",
    promptSnippet: "Wait for finite task completion",
  },
  bg_status: {
    description: "Inspect task metadata or list retained tasks without waiting. Returns the latest pipe line when available, not multiline pipe or PTY output.",
    promptSnippet: "Inspect task metadata",
  },
  bg_logs: {
    description: "Read retained pipe or parsed PTY output by recent tail or line range.",
    promptSnippet: "Read retained task output",
  },
  bg_send: {
    description: "Send exactly one input or OS signal. Input is exact; keys use <...>, and pipe <C-d> or <EOF> closes stdin. Disconnected tasks accept signals only.",
    promptSnippet: "Send task input or a signal",
  },
  bg_kill: {
    description: "Request SIGTERM, or SIGKILL with force=true. Returns termination status, not task output.",
    promptSnippet: "Stop a task",
  },
};

const ORIGINAL_TOOL_METADATA = {
  bg_start: {
    description: "Start a task asynchronously only when background execution is genuinely needed: for concurrent work, later interaction, or an explicit user request. Its unique name can immediately reference ordered follow-up bg_* calls in the same assistant response.",
    promptSnippet: "Start a genuinely asynchronous task for concurrent work or later interaction",
    guidelines: [
      "Use bg_start only when the user explicitly requests background execution, the process must remain available for later interaction (for example, a server, watcher, or TUI), or you will perform independent useful work concurrently while it runs.",
      "Do not use bg_start merely because a command may be slow. If background execution was not explicitly requested and you need its result before any independent work can proceed, use the bash tool with an appropriate timeout instead of bg_start → bg_wait → bg_logs.",
      "Give each bg_start task a unique name; names are compared case-insensitively across all currently retained tasks.",
      "Use the Environment returned by bg_start and later bg_* results as the task's immutable launch location; an SSH task stays on that target and cwd even if the active workspace changes.",
      "Set bg_start pty=true only for terminal-aware or interactive TUI programs; keep the default pipe mode for ordinary builds and servers.",
      "All bg_start tasks can report unread completions while the current run continues. Missed notifications are never replayed on a later prompt. Set wakeAgent=true only when a finite task should resume an idle session and the user allows it. Reading a final result through a bg_* tool cancels its notification. Leave wakeAgent off for servers, watchers and tasks you will wait on immediately. Never schedule repeated wake-ups to keep the agent running.",
      "For tasks that need immediate inspection or waiting, compose complete bg_* workflows in one assistant response. Every bg_* id accepts a task ID or unique name, and same-task calls execute strictly in source order, not in parallel. For example, emit bg_start(name=\"tests\") → bg_wait(id=\"tests\") → bg_logs(id=\"tests\") together; for an existing task, emit bg_wait → bg_logs together. Different tasks execute in parallel, and bg_status without id is independent.",
      "A running bg_start task survives ordinary agent runs but session reload or shutdown terminates it. A task finishing during a run is normally retained through that run; a task that was still running when the agent settled and then finishes while idle is normally retained through the next run.",
      "Use bg_wait only for finite bg_start tasks whose completion is needed. bg_wait includes the latest pipe log line when available; place bg_logs immediately after bg_wait only when full or multiline pipe output or PTY terminal output is needed. Do not poll either tool.",
    ],
  },
  bg_wait: {
    description: "Wait for a finite task to finish or time out and include its latest pipe log line when available. Use bg_logs for full pipe output or PTY terminal output.",
    promptSnippet: "Wait for finite completion and return the latest pipe log line",
    guidelines: [
      "Use bg_wait once when completion of an already-justified finite bg_start task is required; never create a bg_start task solely so you can wait on it.",
      "bg_wait returns completion status plus the latest pipe log line when available. Emit bg_logs immediately after bg_wait only when full or multiline pipe output or PTY terminal output is needed; do not wait for the bg_wait result before emitting bg_logs.",
      "A bg_wait timeout leaves the task running and still returns the latest pipe log line; a following same-response bg_logs call reads fuller output retained at that point.",
      "Do not use bg_wait for persistent servers or watchers, and do not immediately wait again after a timeout unless the user asks you to keep waiting.",
    ],
  },
  bg_status: {
    description: "Inspect task status and metadata or list current tasks, including each task's latest pipe log line when available. This is not a polling or waiting tool and does not return full or PTY output.",
    promptSnippet: "Inspect background task status with the latest pipe log line",
    guidelines: [
      "Do not poll bg_status after bg_start; use bg_wait once when a finite task's final status is required.",
      "Use bg_status only for requested task metadata, recovering a missing task reference, or diagnosing task state.",
      "Use bg_status without id only when the task ID or name is unknown and a retained-task list is needed.",
      "bg_status includes the latest pipe log line when available; use bg_logs for full or multiline pipe output and for all PTY terminal output.",
    ],
  },
  bg_logs: {
    description: "Read retained pipe or PTY output when the latest pipe line returned by bg_wait or bg_status is insufficient. Place bg_logs after bg_wait in the same response when fuller final output is needed.",
    promptSnippet: "Read full task output when a latest-line summary is insufficient",
    guidelines: [
      "Use bg_logs when you need more than the latest pipe log line returned by bg_wait or bg_status, or when you need any PTY terminal output.",
      "Use bg_logs with tail=N for recent output; omit stream to use the correct default for either pipe or PTY mode.",
      "Do not poll with bg_logs. When fuller finite output is needed, emit bg_wait followed by bg_logs in the same assistant response; source ordering makes bg_logs run after bg_wait.",
    ],
  },
  bg_send: {
    description: "Send text and terminal keys to a running task, or signal a running/disconnected adapter-owned task.",
    promptSnippet: "Send a compact text/key input string or an OS signal to a background task",
    guidelines: [
      "Provide exactly one of bg_send input or signal. bg_send input is exact text; wrap every terminal key in an angle-bracket token such as <C-d>, <A-f>, <Space>, or <Up>, and escape a literal '<' as \\<.",
      "Use bg_send input for terminal keys; use bg_send signal only when an OS process signal is explicitly intended.",
      "For a pipe task, bg_send input=<C-d> or input=<EOF> closes stdin.",
      "When bg_send is followed by waiting or output inspection, emit bg_send → bg_wait → bg_logs together in one assistant response so same-task source ordering avoids extra model rounds.",
      "For a disconnected adapter task, bg_send input is unavailable because the local transport is gone, but bg_send signal may remain usable for cleanup.",
    ],
  },
  bg_kill: {
    description: "Terminate a running or disconnected background task and report the result. Sends SIGTERM by default or SIGKILL with force=true; does not return process output.",
    promptSnippet: "Terminate an unresponsive background task",
    guidelines: [
      "Use bg_kill when a background task must be terminated.",
      "Use bg_kill with force=true to send SIGKILL immediately; otherwise bg_kill sends SIGTERM.",
      "bg_kill returns termination status only. When final output is needed, emit bg_kill followed by bg_logs in the same assistant response.",
    ],
  },
};

const GUIDELINE_TARGETS = {
  bg_start: [PUI_GUIDELINES[0], PUI_GUIDELINES[1]],
  bg_wait: [PUI_GUIDELINES[2]],
  bg_status: [PUI_GUIDELINES[3]],
  bg_logs: [],
  bg_send: [PUI_GUIDELINES[4]],
  bg_kill: [PUI_GUIDELINES[5]],
};

const PARAMETER_REPLACEMENTS = [
  ["A short unique name for the task (case-insensitive among retained tasks)", "Unique case-insensitive task name among retained tasks", 1],
  ["The shell command to run", "Shell command", 1],
  ["Working directory (defaults to current)", "Working directory; defaults to current", 1],
  ["Run in a pseudoterminal for interactive/TUI programs (default: false)", "Use a PTY for interactive or terminal-aware programs; default false", 1],
  ["Initial PTY columns (default: current terminal or 120)", "Initial PTY columns; default: current terminal or 120", 1],
  ["Initial PTY rows (default: current terminal or 30)", "Initial PTY rows; default: current terminal or 30", 1],
  ["Task ID or unique name (case-insensitive)", "Task ID or case-insensitive name", 4],
  ["Maximum seconds to wait (default: 300)", "Maximum wait in seconds; default 300", 1],
  ["Task ID or unique name. If omitted, lists all retained tasks.", "Task ID or case-insensitive name; omit to list retained tasks", 1],
  ["Read last N lines (default: 100)", "Read the last N lines; default 100", 1],
  ["Which stream (default: 'both'); use terminal for explicit PTY output", "Output stream; default 'both'; use terminal for PTY output", 1],
  ["Start from this line (0-indexed). Overrides tail.", "Zero-based first line; overrides tail", 1],
  ["Max lines with from_line (default: 500)", "Maximum range length; default 500", 1],
  ["Exact text; terminal keys must use <...> tokens, for example y<Enter>, <A-f>, or <C-d>", "Exact text or <...> key tokens; escape a literal < as \\<", 1],
  ["Named signal validated against the task's local or adapter execution environment", "Supported named OS signal for the task environment", 1],
  ["Send SIGKILL instead of SIGTERM (default: false)", "Send SIGKILL instead of SIGTERM", 1],
];

function singleQuoted(value) {
  return `'${value
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")}'`;
}

function countOccurrences(text, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while ((index = text.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

function replaceStringLiteral(text, oldValue, newValue, expectedCount) {
  const forms = [...new Set([JSON.stringify(oldValue), singleQuoted(oldValue)])];
  const actual = forms.reduce((sum, form) => sum + countOccurrences(text, form), 0);
  if (actual !== expectedCount) return { ok: false, expected: expectedCount, actual, value: oldValue, text };
  let next = text;
  for (const form of forms) next = next.split(form).join(JSON.stringify(newValue));
  return { ok: true, text: next };
}

function replacementPlan() {
  const replacements = [];
  for (const [name, original] of Object.entries(ORIGINAL_TOOL_METADATA)) {
    const replacement = PUI_TOOL_METADATA[name];
    replacements.push([original.description, replacement.description, 1]);
    replacements.push([original.promptSnippet, replacement.promptSnippet, 1]);
    const targets = GUIDELINE_TARGETS[name];
    original.guidelines.forEach((guideline, index) => replacements.push([guideline, targets[index] || "", 1]));
  }
  replacements.push(...PARAMETER_REPLACEMENTS);
  return replacements;
}

function hasCompactMetadata(text) {
  if (countOccurrences(text, SENTINEL) !== 1 || countOccurrences(text, RUNTIME_ISOLATION_SENTINEL) !== 1 ||
      countOccurrences(text, ISOLATED_RUNTIME_HELPERS) !== 1 || countOccurrences(text, PTY_GUARD_SENTINEL) !== 1 ||
      countOccurrences(text, BACKGROUND_ACTIVITY_SYMBOL) !== 1) return false;
  const expectedMetadataCopies = 2;
  if (countOccurrences(text, WEB_AWARE_HINT) !== expectedMetadataCopies ||
      countOccurrences(text, MISSING_TASK_ERROR) !== expectedMetadataCopies ||
      countOccurrences(text, FAILED_SIGNAL_ERROR) !== expectedMetadataCopies) return false;
  for (const metadata of Object.values(PUI_TOOL_METADATA)) {
    if (countOccurrences(text, JSON.stringify(metadata.description)) + countOccurrences(text, singleQuoted(metadata.description)) !== expectedMetadataCopies) return false;
    if (countOccurrences(text, JSON.stringify(metadata.promptSnippet)) + countOccurrences(text, singleQuoted(metadata.promptSnippet)) !== expectedMetadataCopies) return false;
  }
  for (const guideline of PUI_GUIDELINES) {
    if (countOccurrences(text, JSON.stringify(guideline)) + countOccurrences(text, singleQuoted(guideline)) !== expectedMetadataCopies) return false;
  }
  for (const targets of Object.values(GUIDELINE_TARGETS)) {
    if (countOccurrences(text, `promptGuidelines:${JSON.stringify(targets)}`) !== expectedMetadataCopies) return false;
  }
  for (const [oldValue] of replacementPlan()) {
    if (countOccurrences(text, JSON.stringify(oldValue)) + countOccurrences(text, singleQuoted(oldValue)) !== 0) return false;
  }
  return !/^[ \t]*\/\/[#@]\s*sourceMappingURL=.*$/m.test(text);
}

function isolateDefaultFactory(text) {
  let importEnd = 0;
  let importCount = 0;
  while (text.startsWith("import", importEnd)) {
    const semicolon = text.indexOf(";", importEnd);
    if (semicolon < 0) return { ok: false, reason: "runtime-import-drift", text };
    importEnd = semicolon + 1;
    importCount += 1;
  }
  if (importCount === 0) return { ok: false, reason: "runtime-import-drift", text };

  const exports = [...text.matchAll(/export\s*\{([^}]*)\}\s*;/g)]
    .filter((match) => /\bas\s+default\b/.test(match[1]));
  if (exports.length !== 1) return { ok: false, reason: "runtime-export-drift", text };
  const exportMatch = exports[0];
  const specifiers = exportMatch[1].split(",").map((value) => value.trim()).filter(Boolean);
  const defaults = specifiers.filter((value) => /\bas\s+default$/.test(value));
  if (defaults.length !== 1) return { ok: false, reason: "runtime-export-drift", text };
  const factoryMatch = /^([A-Za-z_$][\w$]*)\s+as\s+default$/.exec(defaults[0]);
  if (!factoryMatch) return { ok: false, reason: "runtime-export-drift", text };

  const sourceMapPattern = /^[ \t]*\/\/[#@]\s*sourceMappingURL=.*(?:\r?\n|$)/gm;
  if ([...text.matchAll(sourceMapPattern)].length !== 1) return { ok: false, reason: "runtime-source-map-drift", text };
  const runtimeBody = text.slice(importEnd, exportMatch.index);
  const staticImportPattern = /import\s*\{[^}]+\}\s*from\s*(?:"[^"]+"|'[^']+')\s*;/g;
  const bodyWithoutImports = runtimeBody.replace(staticImportPattern, "");
  if (/\bimport(?:\s|\{)/.test(bodyWithoutImports) || /\bexport\b/.test(runtimeBody)) return { ok: false, reason: "runtime-import-drift", text };
  const isolatedBody = bodyWithoutImports.replace(SENTINEL, "");
  if (isolatedBody === bodyWithoutImports) return { ok: false, reason: "runtime-sentinel-drift", text };

  const namedSpecifiers = specifiers.filter((value) => value !== defaults[0]);
  const namedExport = namedSpecifiers.length > 0 ? `export{${namedSpecifiers.join(",")}};` : "";
  const suffix = text.slice(exportMatch.index + exportMatch[0].length).replace(sourceMapPattern, "");
  const wrapperName = "__puiBackgroundTasksIsolatedDefault";
  const wrapper = `${RUNTIME_ISOLATION_SENTINEL}function ${wrapperName}(...args){const factory=(()=>{${ISOLATED_RUNTIME_HELPERS}${isolatedBody};return ${factoryMatch[1]}})();return factory(...args)};`;
  return {
    ok: true,
    text: `${text.slice(0, exportMatch.index)}${wrapper}${namedExport}export{${wrapperName} as default};${suffix}`,
  };
}

function patchText(text) {
  if (text.includes(SENTINEL)) {
    return hasCompactMetadata(text)
      ? { patched: false, reason: "already-patched", text }
      : { patched: false, reason: "patched-metadata-drift", text };
  }
  if (countOccurrences(text, START_ANCHOR) !== 1) return { patched: false, reason: "anchor-missing", text };

  let next = text;
  for (const [oldValue, newValue, count] of replacementPlan()) {
    const result = replaceStringLiteral(next, oldValue, newValue, count);
    if (!result.ok) return { patched: false, reason: "metadata-drift", field: result.value, expected: result.expected, actual: result.actual, text };
    next = result.text;
  }
  for (const [name, original] of Object.entries(ORIGINAL_TOOL_METADATA)) {
    const targets = GUIDELINE_TARGETS[name];
    const expanded = targets.concat(Array(Math.max(0, original.guidelines.length - targets.length)).fill(""));
    const expandedArray = `promptGuidelines:${JSON.stringify(expanded)}`;
    if (countOccurrences(next, expandedArray) !== 1) return { patched: false, reason: "guideline-array-drift", field: name, text };
    next = next.replace(expandedArray, `promptGuidelines:${JSON.stringify(targets)}`);
  }
  for (const anchor of [WIDGET_HINT, MISSING_TASK, STOP_SIGNAL, FINISHED_STATUS, FAILED_SIGNAL, PTY_TASK_ANCHOR, SESSION_START_ANCHOR, SESSION_SHUTDOWN_ANCHOR, FACTORY_ANCHOR]) {
    if (countOccurrences(next, anchor) !== 1) return { patched: false, reason: "runtime-anchor-drift", field: anchor, text };
  }
  next = next
    .replace(WIDGET_HINT, WEB_AWARE_HINT)
    .replace(MISSING_TASK, MISSING_TASK_ERROR)
    .replace(FAILED_SIGNAL, FAILED_SIGNAL_ERROR)
    .replace(SESSION_START_ANCHOR, `${SESSION_START_ANCHOR}__puiPublishBackgroundActivity(R);`)
    .replace(SESSION_SHUTDOWN_ANCHOR, `${SESSION_SHUTDOWN_ANCHOR}__puiClearBackgroundActivity();`)
    .replace(PTY_TASK_ANCHOR, 'x={kind:"pty",pid:D.pid,pty:__puiMakePtyKillIdempotent(D)}')
    .replace(START_ANCHOR, `${SENTINEL}${START_ANCHOR}`);
  const isolated = isolateDefaultFactory(next);
  if (!isolated.ok) return { patched: false, reason: isolated.reason, text };
  next = isolated.text;
  if (!hasCompactMetadata(next)) return { patched: false, reason: "verification-failed", text };
  return { patched: true, text: next };
}

const lifecycle = require("./pui-package-patch.js")({
  upstream: stack.upstream.backgroundTasks,
  config: PATCH_CONFIG,
  sentinel: SENTINEL,
  guard: "pui-background-task-guard.json",
  script: __filename,
  patchText,
});

module.exports = {
  ...lifecycle,
  ACTIVITY_SENTINEL,
  BACKGROUND_ACTIVITY_SYMBOL,
  ORIGINAL_TOOL_METADATA,
  PARAMETER_REPLACEMENTS,
  PUI_GUIDELINES,
  PUI_TOOL_METADATA,
  RUNTIME_ISOLATION_SENTINEL,
  makePtyKillIdempotent,
};

if (require.main === module) process.exitCode = lifecycle.main(process.argv.slice(2));
