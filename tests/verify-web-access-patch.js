#!/usr/bin/env node
"use strict";

// Run against a pristine pi-web-access npm installation. Exercise the bundled
// routing and abort code without loading local credentials or contacting providers.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const patch = require("../lib/pui-web-access-patch.js");

async function exercise(text) {
  const syntax = spawnSync(process.execPath, ["--input-type=module", "--check"], { input: text });
  assert.equal(syntax.status, 0, "Invalid web access bundle");
  const section = (start, end) => {
    const from = text.indexOf(start);
    const to = text.indexOf(end, from);
    assert.ok(from >= 0 && to > from, "Missing bundle section " + start);
    return text.slice(from, to);
  };
  const code = [
    section("async function awaitWithAbort", "// page-query.ts"),
    section("var SearchProviderError =", "var CONFIG_PATH50"),
    section("function errorMessage35", "async function isResolvedProviderAvailable"),
    section("function weakResult", "async function searchWithGeminiApi"),
    "return search;",
  ].join("\n");
  let active = 0, peak = 0, exa = 0, ddg = 0;
  let geminiApi = 0, geminiWeb = 0;
  const routing = { providers: ["exa", "duckduckgo"], fallbackOn: ["quota"] };
  const config = { searchProvider: "auto", searchRouting: routing, allowedProviders: ["exa"] };
  const mocks = {
    CONFIG_PATH50: "fixture",
    getGeminiWebAvailabilityDiagnostic: () => null,
    async searchWithGeminiApi() {
      geminiApi++;
      throw new Error("HTTP 429");
    },
    async searchWithGeminiWeb(query) {
      geminiWeb++;
      return query === "available" ? { results: [], answer: "web" } : null;
    },
    CredentialResolutionError: class extends Error {},
    OpenAIAlphaSearchUnsupportedError: class extends Error {},
    getSearchConfig: () => config,
    assertSearchProviderSelectionAllowed() {},
    isResolvedProviderAvailable: () => true,
    isExaAvailable: () => true,
    async searchWithExa(query) {
      exa++;
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      if (query === "quota") throw new Error("HTTP 429");
      return { results: [], answer: "ok" };
    },
    async searchWithDuckDuckGo() {
      ddg++;
      return { results: [], answer: "fallback" };
    },
  };
  const search = new Function(...Object.keys(mocks), code)(...Object.values(mocks));
  await Promise.all(Array.from({ length: 9 }, () => search("test")));
  delete config.searchRouting;
  await Promise.all([search("legacy"), search("explicit", { provider: "exa" })]);
  config.searchRouting = routing;
  const results = await Promise.all([search("quota"), search("next")]);
  delete config.searchRouting;
  config.allowedProviders = ["gemini"];
  await Promise.all([1, 2].map(() => assert.rejects(search("unavailable"), /No search provider available/)));
  assert.equal((await search("available")).answer, "web");
  assert.equal(geminiWeb, 3);
  return { peak, exa, ddg, geminiApi, providers: results.map(x => x.provider) };
}

async function verify(dir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  assert.equal(manifest.name, "pi-web-access");
  assert.equal(manifest.version, patch.EXPECTED_VERSION);
  assert.deepEqual(manifest.pi.extensions, ["./dist"]);
  const source = fs.readFileSync(patch.bundleFile(dir), "utf8");
  const candidate = patch.patchText(source);
  assert.equal(candidate.patched, true, candidate.reason);
  const baseline = await exercise(source);
  const patched = await exercise(candidate.text);
  assert.deepEqual(baseline, { peak: 9, exa: 13, ddg: 1, geminiApi: 3, providers: ["duckduckgo", "exa"] });
  assert.deepEqual(patched, { peak: 1, exa: 12, ddg: 2, geminiApi: 1, providers: ["duckduckgo", "duckduckgo"] });
  console.log({ baseline, patched });
}

if (require.main === module) verify(process.argv[2]);
module.exports = verify;
