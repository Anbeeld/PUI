#!/usr/bin/env node
"use strict";

const stack = require("../stack.json");
const config = stack.webAccessPatch;
const sentinel = `/* pui-web-access-patch:v${config.revision} */`;

// The upstream limit belongs to a single query batch. Each loaded search module
// shares these provider queues across batches, explicit searches and fallbacks.
const scheduler = `${sentinel}
const puiTails = new Map();
const puiCooldowns = new Map();

async function puiQuota(provider, run, key = provider) {
  if ((puiCooldowns.get(key) ?? 0) > Date.now()) {
   throw new Error(provider + " rate limit cooldown. Request skipped.");
  }
  try {
   return await run();
  } catch (error) {
   if (classifyProviderError(provider, error).kind === "quota") {
    puiCooldowns.set(key, Date.now() + 10_000);
   }
   throw error;
  }
}

function puiSchedule(provider, options, run) {
 const work = (puiTails.get(provider) ?? Promise.resolve()).then(async () => {
  if (options.signal?.aborted) throw new Error("Aborted");
  return provider === "gemini" ? run() : puiQuota(provider, run);
 });
 // A cancelled caller can return immediately, but only a settled operation
 // releases the slot. Queued cancellations skip the network call above.
 const tail = work.then(() => {}, () => {});
 puiTails.set(provider, tail);
 return awaitWithAbort(work, options.signal);
}

function searchWithResolvedProvider(provider, query, options, useCurrentModel = false) {
 return puiSchedule(provider, options, () => puiRunProvider(provider, query, options, useCurrentModel));
}

async function puiRunProvider(`;

function patchText(text) {
  if (text.includes(sentinel)) return { patched: false, reason: "already-patched", text };
  const allGemini = 'if (provider !== "gemini") return searchWithResolvedProvider(provider, query, options);';
  const api = 'puiQuota("gemini", () => searchWithGeminiApi(query, options), "gemini-api")';
  const replacements = [
    ["async function searchWithResolvedProvider(", scheduler],
    // Legacy auto and the Gemini API-only branch of "all" bypass the dispatcher.
    ["const result = await searchWithOpenAI(query, options, options.extensionContext);",
      'const result = await puiSchedule("openai", options, () => searchWithOpenAI(query, options, options.extensionContext));'],
    ['take(await searchWithExa(query, options), "exa")',
      'take(await puiSchedule("exa", options, () => searchWithExa(query, options)), "exa")'],
    ['take(await searchWithGemini(query, options, false), "gemini")',
      'take(await puiSchedule("gemini", options, () => searchWithGemini(query, options, false)), "gemini")'],
    // Gemini catches quota errors internally. Observe each transport before
    // the catch so an exhausted API does not suppress the browser fallback.
    ["await searchWithGeminiApi(query, options)", "await " + api, 3],
    ["await searchWithGeminiWeb(query, options)",
      'await puiQuota("gemini", () => searchWithGeminiWeb(query, options), "gemini-web")'],
    [allGemini + "\n  const result = await " + api + ";",
      allGemini + '\n  const result = await puiSchedule("gemini", options, () => ' + api + ');'],
  ];
  let next = text;
  for (const [anchor, replacement, count = 1] of replacements) {
    if (next.split(anchor).length !== count + 1) {
      return { patched: false, reason: "source-drift", field: anchor, text };
    }
    next = next.replaceAll(anchor, replacement);
  }
  return { patched: true, text: next };
}

module.exports = require("./pui-package-patch.js")({
  upstream: stack.upstream.webAccess,
  config,
  sentinel,
  guard: "pui-web-access-guard.json",
  script: __filename,
  patchText,
});

if (require.main === module) process.exitCode = module.exports.main(process.argv.slice(2));
