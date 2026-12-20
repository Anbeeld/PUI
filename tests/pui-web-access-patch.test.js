const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const patch = require("../lib/pui-web-access-patch.js");

const original = `
async function searchWithResolvedProvider(
 provider, query, options, useCurrentModel = false,
) {
 return run(provider, query, options, useCurrentModel);
}
async function auto(query, options) {
 const result = await searchWithOpenAI(query, options, options.extensionContext);
 const response = take(await searchWithExa(query, options), "exa");
 return take(await searchWithGemini(query, options, false), "gemini");
}
async function searchWithGemini(query, options) {
 if (options.model) return await searchWithGeminiApi(query, options);
 try { return await searchWithGeminiApi(query, options); }
 catch { return await searchWithGeminiWeb(query, options); }
}
async function all(query, options) {
 if (provider !== "gemini") return searchWithResolvedProvider(provider, query, options);
  const result = await searchWithGeminiApi(query, options);
}`;

function load(run, now = Date.now) {
  const transformed = patch.patchText(original);
  assert.equal(transformed.patched, true);
  const code = transformed.text;
  return new Function("run", "Date", "classifyProviderError", "awaitWithAbort", "searchWithExa",
    code + "\nreturn searchWithResolvedProvider;")(
    run, { now }, (_, error) => ({ kind: error.message === "429" ? "quota" : "unknown" }),
    (work, signal) => signal ? Promise.race([work, new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(new Error("Aborted")), { once: true }))]) : work,
    () => { throw new Error("unexpected Exa"); });
}

test("concurrent batches share one slot per provider and abort queued work", async () => {
  const calls = [];
  const { promise, resolve } = Promise.withResolvers();
  const search = load(async (provider, query) => {
    calls.push(query);
    if (query === "first") await promise;
    return provider;
  });
  const controller = new AbortController();
  const first = search("exa", "first", {});
  const cancelled = search("exa", "cancel", { signal: controller.signal });
  const second = search("exa", "second", {});
  assert.equal(await search("duckduckgo", "other", {}), "duckduckgo");
  controller.abort();
  await assert.rejects(cancelled, /Aborted/);
  assert.deepEqual(calls, ["first", "other"]);
  resolve();
  await Promise.all([first, second]);
  assert.deepEqual(calls, ["first", "other", "second"]);
});

test("quota opens a finite provider cooldown without retrying or blocking unrelated providers", async () => {
  let now = 100;
  const calls = [];
  const search = load(async (provider, query) => {
    calls.push(query);
    if (query === "429" || query === "network") throw new Error(query);
  }, () => now);
  await Promise.all([
    assert.rejects(search("exa", "429", {}), /429/),
    assert.rejects(search("exa", "skip", {}), /rate limit/i),
  ]);
  await search("duckduckgo", "fallback", {});
  now += 10000;
  await assert.rejects(search("exa", "network", {}), /network/);
  await search("exa", "recover", {});
  assert.deepEqual(calls, ["429", "fallback", "network", "recover"]);
});

test("legacy Gemini catches API quota errors without suppressing its web fallback", async () => {
  const calls = [];
  const search = new Function("searchWithGeminiApi", "searchWithGeminiWeb", "classifyProviderError",
    patch.patchText(original).text + "\nreturn searchWithGemini;")(
    async () => { calls.push("api"); throw new Error("429"); },
    async () => { calls.push("web"); return "result"; },
    () => ({ kind: "quota" }));
  assert.equal(await search("first", {}), "result");
  assert.equal(await search("next", {}), "result");
  await assert.rejects(search("explicit", { model: "fixture" }), /rate limit/);
  assert.deepEqual(calls, ["api", "web", "web"]);
});

for (const before of ["missing", "older", "missing bundle"]) {
  test(`web access rollback preserves a replacement package after ${before} state`, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pui-search-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = patch.bundleFile(dir);
    const state = path.join(dir, "state");
    const version = (version) => fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "pi-web-access", version }));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (before !== "missing") version(before === "older" ? "0.47.0" : patch.EXPECTED_VERSION);
    if (before === "older") fs.writeFileSync(file, "// older");
    assert.equal(patch.snapshot(state, dir).ok, true);
    version(patch.EXPECTED_VERSION);
    fs.writeFileSync(file, original);
    assert.equal(patch.apply(dir).ok, true);
    const result = patch.restoreSnapshot(state, dir);
    assert.equal(patch.verify(dir).ok, true);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "snapshot-package-mismatch");
    assert.ok(fs.existsSync(path.join(state, "state.json")));
  });
}

test("exact web access patch guards source, ownership and rollback", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pui-search-"));
  const file = patch.bundleFile(dir);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const state = path.join(dir, "state");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const version = (version) => fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "pi-web-access", version }));
  version("0.48.1");
  fs.writeFileSync(file, original);
  assert.equal(patch.apply(dir).reason, "version-mismatch");
  version("0.48.0");
  assert.equal(patch.patchText(original.replace("searchWithExa", "missing")).patched, false);
  assert.equal(patch.patchText(original + original).patched, false);
  assert.equal(patch.snapshot(state, dir).ok, true);
  assert.equal(patch.apply(dir).action, "patched");
  assert.equal(patch.apply(dir).action, "already-patched");
  assert.equal(patch.verify(dir).ok, true);
  assert.equal(patch.remove(dir).action, "restored");
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.equal(patch.apply(dir).ok, true);
  fs.appendFileSync(file, "// modified");
  assert.equal(patch.verify(dir).ok, false);
  assert.equal(patch.apply(dir).ok, false);
  assert.equal(patch.remove(dir).action, "preserved");
  assert.equal(patch.restoreSnapshot(state, dir).ok, true);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.equal(fs.existsSync(patch.backupFile(dir)), false);
});
