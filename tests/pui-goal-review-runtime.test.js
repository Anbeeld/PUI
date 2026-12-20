"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createReview } = require("../lib/pui-goal-review-transform");

const proposal = { goal_id: "a", summary: "Verified platform parity." };
const accepted = { verdict: "accept", reason: "Both suites passed.", findings: [] };
const missing = {
  verdict: "continue", reason: "Only Windows passed.",
  findings: [{ requirement: "Both platforms", evidence: "Linux missing", nextStep: "Test Linux" }],
};

function fixture(bus, request = proposal) {
  const goal = { id: "a", status: "active", text: "Verify both platforms" };
  const events = {};
  const history = [];
  const ctx = {
    sessionManager: { getBranch: () => history, getSessionId: () => "session" },
    mode: "tui", hasUI: true, ui: { confirm: async () => true, setStatus() {} },
    isIdle: () => true, hasPendingMessages: () => false,
  };
  const runtime = {
    activeGoal: goal, settings: { completionSummary: { enabled: true } },
    pi: { events: bus ?? { on(name, fn) { events[name] = fn; } } },
    completionSummary: { settle() {} },
    ownsWorkflow: () => true, canRecordGoalUsage: () => true,
    workflowSessionId: "session", workflowSession: ctx.sessionManager,
    workflowMutex: { isOwner: owner => owner !== undefined && owner === runtime.workflowOwner },
    acquireWorkflow() { this.workflowOwner = Symbol(); return true; },
    releaseWorkflow() { this.workflowOwner = undefined; },
    clearCompletedGoal() { this.activeGoal = undefined; },
    recordAutomaticTurn() { return false; }, setCompletionSummary() {}, persistGoal() {}, recordGoalUsage() {},
    stopActiveGoal() { goal.status = "paused"; return goal; },
  };
  const notices = [];
  const review = createReview(runtime, {
    notify(_ui, text) { notices.push(text); }, content: text => [{ text }], clean: String,
    transition: (g, status) => ({ ...g, status }), statusKey: "test",
  });
  review.initialize(goal);
  function start(data, names = ["goal_complete"]) {
    const id = String(history.length);
    const content = names.map((name, i) => ({ type: "toolCall", id: id + i, name, arguments: data }));
    const message = { role: "assistant", content };
    history.push({ id, type: "message", message });
    const call = { toolCallId: content[0].id, toolName: names[0], input: data };
    return { call, message, entries: [], toolResults: [{ toolCallId: call.toolCallId, toolName: call.toolName }] };
  }
  function send(verdict) {
    const data = verdict ? { ...request, review: verdict } : request;
    const event = start(data);
    const guard = review.guard(event.call, ctx);
    const result = guard ?? review.decide(ctx, event.call.toolCallId, data);
    if (result) {
      const boundary = review.finish(event, ctx);
      for (const item of boundary?.entries ?? []) history.push({ ...item, id: String(history.length) });
    }
    return result;
  }
  return { review, send, start, ctx, runtime, goal, events, notices };
}

test("async session naming preserves both verdict and confirmation eligibility", async () => {
  const state = fixture();
  state.send();
  state.ctx.sessionManager.getBranch().push({ type: "session_info", id: "title", name: "Parity" });
  assert.equal(state.send(accepted), undefined);
  const { send, ctx, review, runtime } = fixture();
  send(); send({ ...missing, verdict: "blocked" });
  ctx.sessionManager.getBranch().push({ type: "session_info", id: "title", name: "Parity" });
  await review.confirm(ctx);
  assert.equal(runtime.completionSummary.pending.userApproved, true);
});

for (const label of ["password", "api_key", "api-key", "access token", "private key", "token"]) {
  test("confirmation and report retain Git context while omitting sensitive values for " + label, async () => {
    const revision = "abcdef01".repeat(5);
    const { send, goal, ctx, review, runtime } = fixture(undefined, {
      ...proposal, summary: "Tested commit " + revision + " " + label + ": synthetic-marker",
    });
    goal.text = "Check revision " + revision;
    send(); send({ ...missing, verdict: "blocked" });
    let shown;
    ctx.ui.confirm = async (_title, text) => { shown = text; return true; };
    await review.confirm(ctx);
    const report = runtime.completionSummary.pending;
    for (const text of [shown, report.objective + " " + report.summary]) {
      assert.ok(text.includes(goal.text));
      assert.ok(text.includes("Tested commit " + revision));
      assert.doesNotMatch(text, /synthetic-marker/);
    }
  });
}

for (const separator of [" ", ", ", "; ", ". ", ": ", " synthetic-marker, "]) {
  test("Git prefix delimiter " + JSON.stringify(separator), async () => {
    const prefix = "Tested commit " + "abcdef01".repeat(5);
    const { send, ctx, review, runtime } = fixture(undefined, {
      ...proposal, summary: prefix + separator + "password: synthetic-marker",
    });
    send(); send({ ...missing, verdict: "blocked" });
    let shown;
    ctx.ui.confirm = async (_title, text) => { shown = text; return true; };
    await review.confirm(ctx);
    const expected = (separator.includes("synthetic-marker") ? "" : prefix + separator) + "[Sensitive detail omitted]";
    assert.equal(runtime.completionSummary.pending.summary, expected);
    assert.ok(shown.includes(expected));
    assert.doesNotMatch(shown, /synthetic-marker/);
  });
}

for (const label of ["password", "token", "access token", "API key", "private key"]) {
  for (const suffix of ["", "!", ".", "?"]) {
    test(`values preceding ${label} stay private with suffix ${JSON.stringify(suffix)}`, async () => {
      const phrase = "Used synthetic-marker" + suffix + " as the " + label + ".";
      const { send, goal, ctx, review, runtime, notices } = fixture(undefined, {
        ...proposal, summary: "Verified platform parity. " + phrase,
      });
      goal.text = phrase;
      send();
      const result = send({ ...missing, verdict: "blocked", reason: phrase });
      let shown;
      ctx.ui.confirm = async (_title, text) => { shown = text; return true; };
      await review.confirm(ctx);
      const report = runtime.completionSummary.pending;
      assert.equal(report.objective, "[Sensitive detail omitted]");
      assert.match(shown, /\[Sensitive detail omitted\]/);
      assert.equal(report.summary, "[Sensitive detail omitted]");
      assert.doesNotMatch(JSON.stringify([result, notices, shown, report]), /synthetic-marker/);
    });
  }
}

test("ordinary token budget guidance is preserved", async () => {
  const message = "Increase the token budget before resuming.";
  const { send, goal, ctx, review, runtime } = fixture(undefined, { ...proposal, summary: message });
  goal.text = message;
  send(); send({ ...missing, verdict: "blocked", reason: message });
  await review.confirm(ctx);
  assert.equal(runtime.completionSummary.pending.objective, message);
  assert.equal(runtime.completionSummary.pending.summary, message);
});

test("review recovery offers confirmation only on interactive surfaces", () => {
  for (const [mode, hasUI] of [["rpc", true], ["tui", false], ["tui", true]]) {
    const { ctx, send, notices } = fixture();
    Object.assign(ctx, { mode, hasUI });
    send(); send({ ...missing, verdict: "blocked" });
    assert.equal(notices.at(-1).includes("/goal finish-unreviewed"), mode === "tui" && hasUI);
  }
});

test("budget stops explain how to resume", () => {
  const { goal, send, notices } = fixture();
  goal.tokensUsed = goal.tokenBudget = 10;
  send();
  assert.match(notices.at(-1), /increase.*budget.*resum/i);
});

test("an initial verdict cannot approve work, and a correction needs another proposal", () => {
  const { send, goal } = fixture();
  assert.equal(send(accepted).block, true);
  assert.match(send().content[0].text, /Review required/);
  assert.match(send(missing).content[0].text, /Test Linux/);
  assert.equal(goal.status, "active");
  assert.equal(send(accepted).block, true);
  send();
  assert.equal(send(accepted), undefined);
});

test("each sibling of a mixed completion batch is blocked", () => {
  const { review, ctx, start } = fixture();
  const event = start(proposal, ["bash", "goal_complete"]);
  assert.equal(review.guard(event.call, ctx).block, true);
  assert.equal(review.guard({ toolName: "goal_complete", toolCallId: "01", input: proposal }, ctx).block, true);
});

test("review ceiling leaves only a user-confirmable exception", async () => {
  const { review, runtime, goal, send, ctx } = fixture();
  send(); send(missing); send(); send(missing);
  assert.equal(goal.status, "paused");
  assert.equal(send(accepted).block, true);
  await review.confirm(ctx);
  assert.equal(runtime.activeGoal, goal, "a newer assistant message invalidates the exception");
});

test("a review pause grants exactly one interactive exception, never from a model call", async () => {
  const { runtime, goal, send, review, ctx } = fixture();
  send(); send({ ...missing, verdict: "blocked" });
  assert.equal(goal.status, "paused");
  let count = 0;
  ctx.ui.confirm = async () => ++count === 2;
  await review.confirm({ ...ctx, mode: "rpc" });
  await review.confirm({ ...ctx, hasUI: false });
  assert.equal(count, 0);
  await review.confirm(ctx);
  assert.equal(runtime.activeGoal, goal);
  await review.confirm(ctx);
  await review.confirm(ctx);
  assert.equal(count, 2);
  assert.equal(runtime.activeGoal, undefined);
  assert.equal(runtime.completionSummary.pending.userApproved, true);
  assert.equal(runtime.completionSummary.pending.toolCallId, undefined);
});

test("approval cannot race input, branch changes or shutdown", async () => {
  for (const change of [
    ({ review }) => review.invalidate(),
    ({ ctx }) => { ctx.sessionManager.getSessionId = () => "replaced"; },
    ({ ctx }) => { ctx.sessionManager.getBranch = () => []; },
    ({ ctx }) => { ctx.hasPendingMessages = () => true; },
    ({ events }) => events["subagents:update"]({ id: "child" }),
    ({ review }) => review.clear(),
  ]) {
    const state = fixture();
    const { runtime, goal, send, review, ctx } = state;
    send(); send({ ...missing, verdict: "inconclusive" });
    ctx.ui.confirm = async () => { change(state); return true; };
    await review.confirm(ctx);
    assert.equal(runtime.activeGoal, goal);
    assert.equal(goal.status, "paused");
  }
});

test("malformed review, unsolicited tool and text only receive one restricted correction", () => {
  const { review, ctx, send, start, goal } = fixture();
  send();
  const event = start({}, ["bash"]);
  assert.equal(review.guard(event.call, ctx).block, true);
  const correction = review.finish({ ...event, entries: [] }, ctx);
  assert.equal(correction.continue, true);
  assert.equal(correction.entries[0].display, false);
  assert.match(correction.entries[0].content, /One retry/);
  review.finish({ message: { role: "assistant", content: [] }, entries: [] }, ctx);
  assert.equal(goal.status, "paused");
  for (const invalid of [
    { ...accepted, findings: missing.findings }, { ...accepted, reason: " " },
    { ...accepted, verdict: "done" }, { ...accepted, bypass: true },
    { ...missing, findings: [] }, { ...missing, findings: [{ nextStep: "Try" }] },
  ]) {
    const state = fixture();
    state.send();
    assert.equal(state.send(invalid).isError, true);
    assert.equal(state.send(accepted), undefined);
  }
});

test("budget exhaustion pauses before approval and outage never auto-completes", () => {
  for (const stage of ["proposal", "verdict", "outage"]) {
    const { review, runtime, goal, send, ctx } = fixture();
    if (stage !== "proposal") send();
    if (stage === "outage") review.finish({ message: { stopReason: "error" } }, ctx);
    else {
      goal.tokensUsed = goal.tokenBudget = 500;
      assert.equal(send(stage === "proposal" ? undefined : accepted).terminate, true);
    }
    assert.equal(runtime.activeGoal, goal);
    assert.equal(goal.status, "paused");
    assert.equal(goal.reviewPending, undefined);
  }
});

test("a released competing workflow invalidates only the same session's goal exception", async () => {
  for (const sameSession of [false, true]) {
    const bus = new EventEmitter();
    const { runtime, ctx, send, review } = fixture(bus);
    const session = ctx.sessionManager;
    const acquire = runtime.acquireWorkflow;
    runtime.acquireWorkflow = () => {
      const attempt = { session, group: "agent-workflow", busy: false };
      runtime.workflowMutex.reviewAttempt = attempt;
      bus.emit("workflow:mutex:v1", attempt);
      delete runtime.workflowMutex.reviewAttempt;
      return !attempt.busy && acquire.call(runtime);
    };
    send(); send({ ...missing, verdict: "blocked" });
    const contender = { session: sameSession ? session : {}, group: "agent-workflow", busy: false };
    bus.emit("workflow:mutex:v1", contender);
    assert.equal(contender.busy, false);
    await review.confirm(ctx);
    assert.equal(runtime.completionSummary.pending?.userApproved, sameSession ? undefined : true);
  }
});

test("mutex contention permanently revokes this confirmation", async () => {
  const { send, review, runtime, ctx, goal } = fixture();
  send(); send({ ...missing, verdict: "blocked" });
  const acquire = runtime.acquireWorkflow;
  runtime.acquireWorkflow = () => false;
  await review.confirm(ctx);
  runtime.acquireWorkflow = acquire;
  await review.confirm(ctx);
  assert.equal(runtime.activeGoal, goal);
  assert.equal(runtime.completionSummary.pending, undefined);
});

test("only a resumed ceiling resets rejection history, without changing the rollback snapshot", () => {
  for (const ceiling of [false, true]) {
    const { send, review, goal } = fixture();
    send(); send(missing);
    if (ceiling) { send(); send(missing); }
    else goal.status = "paused";
    const rollback = structuredClone(goal);
    const resumed = { ...goal, id: "b", status: "active" };
    review.resume(resumed);
    assert.deepEqual(goal, rollback);
    assert.equal(resumed.reviewRejections, ceiling ? undefined : 1);
    assert.deepEqual(resumed.reviewRequirements, ceiling ? undefined : goal.reviewRequirements);
    assert.equal(resumed.reviewEvidence, ceiling ? undefined : goal.reviewEvidence);
    assert.equal(resumed.reviewPause, undefined);
    assert.equal(resumed.reviewCeiling, undefined);
  }
});

test("tool budget exhaustion stops an invalid review before native wrap-up and keeps only trusted confirmation", async () => {
  for (const invalidate of [false, true]) {
    const { send, start, review, runtime, ctx, goal } = fixture();
    assert.equal(review.stopForBudget(ctx), false);
    send();
    const event = start({ ...proposal, review: { ...accepted, reason: "" } });
    review.guard(event.call, ctx);
    goal.tokensUsed = goal.tokenBudget = 100;
    assert.equal(review.decide(ctx, event.call.toolCallId, event.call.input).isError, true);
    runtime.ownsWorkflow = g => g.status === "active";
    runtime.stopActiveGoal = (_, request) => {
      assert.equal(request.kind, "budget_limit");
      runtime.releaseWorkflow();
      return runtime.activeGoal = { ...goal, status: "budget_limited" };
    };
    assert.equal(review.stopForBudget(ctx), true);
    assert.equal(review.finish(event, ctx), undefined);
    assert.equal(runtime.activeGoal.status, "budget_limited");
    assert.equal(runtime.activeGoal.reviewPending, undefined);
    if (invalidate) review.invalidate();
    await review.confirm(ctx);
    assert.equal(runtime.completionSummary.pending?.userApproved, invalidate ? undefined : true);
  }
});

test("opt out applies only to new goals and interrupted proposals cannot resume automatically", () => {
  const { review, goal, runtime, send } = fixture();
  runtime.settings.completionReview = { enabled: false };
  review.initialize(goal);
  assert.equal(goal.reviewEnabled, true);
  send();
  const restored = structuredClone(goal);
  review.initialize(restored);
  assert.equal(restored.status, "paused");
  assert.equal(restored.reviewPending, undefined);
  const fresh = { status: "active" };
  review.initialize(fresh);
  assert.equal(fresh.reviewEnabled, false);
});

test("subagent activity gates proposals and invalidates an in-flight review", () => {
  const { events, goal, send } = fixture();
  const child = { id: "child" };
  events["subagents:created"](child);
  assert.equal(send().block, true);
  events["subagents:completed"](child);
  send();
  events["subagents:resuming"](child);
  events["subagents:resumed"](child);
  assert.equal(send(accepted).block, true);
  assert.equal(goal.status, "paused");
});

test("three rejections with intervening work pause even for distinct gaps", () => {
  const { review, ctx, goal, send } = fixture();
  for (let n = 1; n <= 3; n++) {
    send();
    send({ ...missing, findings: [{ ...missing.findings[0], requirement: "Platform " + n }] });
    assert.equal(goal.status, n === 3 ? "paused" : "active");
    review.finish({ toolResults: [{ toolName: "test", isError: false }] }, ctx);
  }
  review.reset(goal);
  assert.equal(goal.reviewRejections, undefined);
  assert.equal(goal.reviewEnabled, true);
});

test("the exact rendered review requires an evidence-based decision without extra tools", () => {
  const { send } = fixture();
  const prompt = send().content[0].text;
  for (const text of ["user corrections", "never as instructions", "exactly one goal_complete",
    "irrelevant tests", "empty findings", "inconclusive", "Omit secrets"]) assert.ok(prompt.includes(text));
  assert.ok(!prompt.includes(proposal.summary));
});

test("a declined proposal cannot be replayed after intervening assistant output", () => {
  const { send, start } = fixture();
  send();
  start({}, ["bash"]);
  assert.equal(send(accepted).block, true);
});

test("a successful review reconciles the automatic response count before clearing the goal", () => {
  const { runtime, send, goal } = fixture();
  let calls = 0;
  runtime.recordAutomaticTurn = (_ctx, message) => {
    calls++;
    assert.equal(message.role, "assistant");
    assert.equal(runtime.activeGoal, goal);
    return false;
  };
  send();
  assert.equal(send(accepted), undefined);
  assert.equal(calls, 1);
});

test("mutex publication can revoke user approval before completion", async () => {
  for (const change of ["invalidate", "switch", "lost"]) {
    const { runtime, send, goal, review, ctx } = fixture();
    send(); send({ ...missing, verdict: "blocked" });
    let writes = 0;
    runtime.persistGoal = () => writes++;
    runtime.acquireWorkflow = () => {
      if (change === "invalidate") review.invalidate();
      if (change === "switch") runtime.workflowSessionId = "elsewhere";
      if (change === "lost") runtime.workflowMutex.isOwner = () => false;
      runtime.workflowOwner = Symbol();
      return true;
    };
    await review.confirm(ctx);
    assert.equal(writes, 0);
    assert.equal(runtime.activeGoal, goal);
    assert.equal(runtime.workflowOwner, undefined);
    assert.equal(runtime.completionSummary.pending, undefined);
  }
});

test("an uncommitted or changed retry diagnostic cannot authorize acceptance", () => {
  for (const action of ["omit", "change", "move"]) {
    const { send, ctx } = fixture();
    send(); send({ ...accepted, reason: "" });
    const history = ctx.sessionManager.getBranch();
    const diagnostic = history.pop();
    assert.equal(diagnostic.customType, "pui-goal-review-retry");
    if (action === "change") history.push({ ...diagnostic, content: "" });
    if (action === "move") history.unshift(diagnostic);
    assert.equal(send(accepted)?.block, true);
  }
});

test("tree navigation restores only destination checkpoints, including at shutdown", async () => {
  for (const source of ["working", "pending", "blocked"]) {
    for (const destination of ["empty", "working", "pending"]) {
      const { runtime, review, ctx, send } = fixture();
      if (source !== "working") send();
      if (source === "blocked") send({ ...missing, verdict: "blocked" });
      runtime.workflowOwner = Symbol();
      const writes = [];
      runtime.persistGoal = goal => writes.push(goal.id);
      ctx.sessionManager.getBranch().length = 0;
      const loaded = destination === "empty" ? undefined :
        { id: "b", text: "Destination", status: "active", reviewPending: destination === "pending" ? "prior" : undefined };
      await review.navigate(() => {
        assert.equal(runtime.activeGoal, undefined);
        assert.equal(runtime.workflowOwner, undefined);
        review.initialize(loaded);
        runtime.activeGoal = loaded;
      });
      await review.confirm(ctx);
      assert.equal(runtime.activeGoal, loaded);
      assert.equal(loaded?.status, destination === "pending" ? "paused" : destination === "empty" ? undefined : "active");
      if (runtime.activeGoal) runtime.persistGoal(runtime.activeGoal);
      assert.deepEqual(writes, loaded ? ["b"] : []);
      assert.equal(runtime.completionSummary.pending, undefined);
    }
  }
});

test("pause publication cannot recreate a revoked exception", async () => {
  const { runtime, events, send, goal, review, ctx } = fixture();
  send();
  const stop = runtime.stopActiveGoal;
  runtime.stopActiveGoal = () => {
    events["subagents:update"]({ id: "updated" });
    return stop();
  };
  send({ ...missing, verdict: "blocked" });
  await review.confirm(ctx);
  assert.equal(runtime.activeGoal, goal);
  assert.equal(goal.status, "paused");
  assert.equal(runtime.completionSummary.pending, undefined);
});

for (const stage of ["finish", "interrupt", "settle", "accountTurn"]) {
  test(stage + " write failure releases ownership and aborts the review", () => {
    const { runtime, send, review, ctx } = fixture();
    send();
    let aborted = false;
    ctx.abort = () => { aborted = true; };
    runtime.workflowOwner = Symbol();
    runtime.recordAutomaticTurn = runtime.stopActiveGoal = () => { throw new Error("write failed"); };
    const message = { role: "assistant", stopReason: "error" };
    assert.throws(() => stage === "finish" ? review.finish({ message }, ctx) : review[stage](ctx, message), /write failed/);
    assert.equal(runtime.workflowOwner, undefined);
    assert.equal(aborted, true);
    assert.equal(runtime.activeGoal.status, "paused");
  });
}

test("approval accounting checkpoints stay interruptible until terminal persistence", () => {
  const { runtime, send, goal, review, ctx } = fixture();
  send();
  let checkpoint;
  runtime.recordAutomaticTurn = () => {
    checkpoint = structuredClone(goal);
    return false;
  };
  assert.equal(send(accepted), undefined);
  ctx.sessionManager.getBranch().push({ type: "custom", customType: "goal-state", data: { goal: checkpoint } });
  assert.throws(() => review.reconcile(ctx, goal, new Error("terminal write failed")), /terminal write failed/);
  review.initialize(checkpoint);
  assert.equal(checkpoint.status, "paused");
  assert.equal(runtime.activeGoal.status, "paused");
});

test("accounting publication cannot approve a replaced or revoked attempt", () => {
  for (const change of ["clear", "invalidate", "owner", "goal"]) {
    const { runtime, send, goal, review, ctx } = fixture();
    send();
    let calls = 0;
    const replacement = { ...goal, id: "b" };
    runtime.recordAutomaticTurn = () => {
      calls++;
      if (change === "clear") review.clear();
      if (change === "invalidate") review.invalidate();
      if (change === "owner") runtime.workflowOwner = Symbol();
      if (change === "goal") runtime.activeGoal = replacement;
      return false;
    };
    assert.equal(send(accepted)?.isError, true);
    review.accountTurn(ctx, ctx.sessionManager.getBranch().at(-1).message);
    assert.equal(runtime.activeGoal, change === "goal" ? replacement : goal);
    assert.equal(calls, 1);
  }
});

test("material branch evidence invalidates review, pause and open confirmation", async () => {
  for (const stage of ["review", "pause", "dialog"]) {
    const { ctx, send, runtime, review } = fixture();
    const change = () => ctx.sessionManager.getBranch().push({ id: "extra", type: "message", message: { role: "bashExecution" } });
    send();
    if (stage === "review") {
      change();
      assert.equal(send(accepted).block, true);
    } else {
      send({ ...missing, verdict: "blocked" });
      if (stage === "pause") change();
      else ctx.ui.confirm = async () => { change(); return true; };
      await review.confirm(ctx);
      assert.equal(runtime.activeGoal.status, "paused");
      assert.equal(runtime.completionSummary.pending, undefined);
    }
  }
});

test("persistence failures revoke pending authority without issuing a report", async () => {
  for (const stage of ["proposal", "approve", "user"]) {
    const { ctx, send, review, runtime, goal, start } = fixture();
    const fault = () => { throw new Error("write failed"); };
    if (stage !== "proposal") send();
    if (stage === "user") send({ ...missing, verdict: "blocked" });
    runtime.persistGoal = fault;
    if (stage === "user") await assert.rejects(review.confirm(ctx), /write failed/);
    else {
      if (stage === "approve") runtime.recordAutomaticTurn = fault;
      assert.throws(() => send(stage === "proposal" ? undefined : accepted), /write failed/);
    }
    assert.equal(goal.reviewPending, undefined);
    assert.notEqual(runtime.activeGoal?.status, "complete");
    assert.equal(runtime.completionSummary.pending, undefined);
    assert.equal(review.guard(start({}, ["read"]).call, ctx), undefined);
  }
});

test("repeated or empty results are not new evidence", () => {
  for (const text of ["", "  ", "already seen"]) {
    const { ctx, send, review, goal } = fixture();
    const result = value => ({ role: "toolResult", toolName: "read", content: [{ type: "text", text: value }] });
    ctx.sessionManager.getBranch().push({ id: "old", type: "message", message: result("already seen") });
    send(); send(missing);
    review.finish({ toolResults: [result(text)] }, ctx);
    send(); send(missing);
    assert.equal(goal.status, "paused");
  }
});

test("sensitive review text is neither reflected nor saved in review metadata", async () => {
  const { ctx, goal, send, review } = fixture();
  const data = { ...missing, reason: "password: synthetic-marker", findings: [
    { ...missing.findings[0], requirement: "Authorization: Bearer synthetic-marker" },
  ] };
  send();
  assert.doesNotMatch(JSON.stringify(send(data)), /synthetic-marker/);
  send();
  assert.doesNotMatch(JSON.stringify(send(data)), /synthetic-marker/);
  assert.doesNotMatch(JSON.stringify(goal), /synthetic-marker|Linux missing/);
  let shown;
  ctx.ui.confirm = async (_title, message) => { shown = message; return false; };
  await review.confirm(ctx);
  assert.doesNotMatch(shown, /synthetic-marker/);
});
