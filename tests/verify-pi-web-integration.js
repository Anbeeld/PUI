#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { applyIcons } = require("../lib/pui-icons.js");
const { applyBranding } = require("../lib/pui-branding.js");
const { finalizeIntegration, applyIntegration, removeIntegration, verifyIntegration } = require("../lib/pui-web-integration.js");
const sessionCommunicationPatch = require("../lib/pui-session-communication-patch.js");

const repoRoot = path.resolve(__dirname, "..");
const stack = require("../stack.json");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pui-pi-web-fixture-"));
try {
  const npmArguments = ["pack", `${stack.upstream.gui.npm}@${stack.upstream.gui.version}`, "--pack-destination", temp, "--silent"];
  const npmExecPath = process.env.npm_execpath;
  const packed = npmExecPath
    ? spawnSync(process.execPath, [npmExecPath, ...npmArguments], { encoding: "utf8" })
    : spawnSync("npm", npmArguments, { encoding: "utf8" });
  if (packed.error) throw packed.error;
  if (packed.status !== 0) throw new Error(packed.stderr || "npm pack failed");
  const archive = fs.readdirSync(temp).find((name) => name.endsWith(".tgz"));
  // Git's Windows tar treats a drive-letter path as a remote archive. Use
  // the temporary directory as cwd and pass only the archive name.
  const extracted = spawnSync("tar", ["-xf", archive, "-C", "."], { cwd: temp, encoding: "utf8" });
  if (extracted.status !== 0) throw new Error(extracted.stderr || "tar extraction failed");
  const piWebRoot = path.join(temp, "package");
  const piWebPackage = JSON.parse(fs.readFileSync(path.join(piWebRoot, "package.json"), "utf8"));
  if (piWebPackage.dependencies?.[stack.upstream.agentRuntime.npm] !== stack.upstream.agentRuntime.version) {
    throw new Error(`Pi Web does not pin ${stack.upstream.agentRuntime.npm}@${stack.upstream.agentRuntime.version}`);
  }
  const read = (file) => fs.readFileSync(path.join(piWebRoot, file), "utf8");
  const icons = path.join(repoRoot, "assets", "icons");
  assert.ok(applyIcons(icons, piWebRoot) > 0);
  assert.equal(applyIcons(icons, piWebRoot), 0);
  assert.ok(applyBranding(piWebRoot) > 0);
  const layout = read(".next/server/chunks/5083.js");
  assert.ok(layout.includes('applicationName:"PUI"') && layout.includes('icon-32.png?v=4'));
  const manifest = read(".next/server/app/manifest.webmanifest/route.js");
  assert.ok(manifest.includes('PI_WEB_APP_NAME?.trim()||"PUI"') && manifest.includes("maskable-512.png?v=4"));
  assert.ok(manifest.includes('maskable-1024.png?v=4'));
  assert.ok(layout.includes('apple-touch-icon.png?v=4'));
  assert.ok(read("public/sw.js").includes('apple-touch-icon.png?v=4'));
  const app = ".next/static/chunks/app";
  const page = fs.readdirSync(path.join(piWebRoot, app)).find(name => /^page-.*\.js$/.test(name));
  for (const [file, runtime] of [[app + "/" + page, "i"], [".next/server/app/page.js", "e"]]) {
    const content = read(file);
    const heading = 'className:"new-session-brand-name",children:';
    assert.ok(read(file + ".pui-original").includes(`(0,${runtime}.jsx)("span",{${heading}"Pi Web"})`), file);
    const version = `(0,${runtime}.jsx)("span",{style:{fontSize:"calc(1em - 6px)"},children:"v${require("../package.json").version}"})`;
    assert.ok(content.includes(`(0,${runtime}.jsxs)("span",{${heading}["PUI ",${version}]})`), file);
    assert.ok(content.includes(`children:["web v","${stack.upstream.gui.version}"]`), file);
    assert.ok(content.includes(`children:["pi v","${stack.upstream.agentRuntime.version}"]`), file);
    assert.ok(content.includes('if("load_skill"===') && content.includes('??"0.0.0"}`:"PUI")'), file);
    assert.equal(spawnSync(process.execPath, ["--check", path.join(piWebRoot, file)]).status, 0);
  }
  const css = fs.readdirSync(path.join(piWebRoot, ".next/static/css")).map(file => read(".next/static/css/" + file)).join("");
  // The version inherits these heading sizes minus 6px (16px desktop, 14px narrow).
  assert.match(css, /\.new-session-brand-name\{[^}]*font-size:22px[;}]/);
  assert.match(css, /@media \(max-width:640px\)\{(?:[^{}]+\{[^{}]*\})*\.new-session-brand-name\{font-size:20px\}/);
  assert.ok(css.includes(".extension-widget-triggers{flex:none") && css.includes(".extension-widget-trigger:last-child{border-right:0}"));
  applyIntegration({ repoRoot, piWebRoot });
  const sessionPatch = sessionCommunicationPatch.apply(repoRoot, piWebRoot);
  if (!sessionPatch.ok) throw new Error(`session communication patch failed: ${sessionPatch.reason}`);
  const sessionVerification = sessionCommunicationPatch.verify(repoRoot, piWebRoot);
  if (!sessionVerification.ok) throw new Error(`session communication verification failed: ${sessionVerification.reason}`);
  finalizeIntegration({ repoRoot, piWebRoot });
  const verification = verifyIntegration({ repoRoot, piWebRoot });
  if (!verification.ok) throw new Error(`integration verification failed: ${verification.reason}`);
  const route = path.join(piWebRoot, ".next", "server", "app", "api", "app-update", "route.js");
  const syntax = spawnSync(process.execPath, ["--check", route], { encoding: "utf8" });
  if (syntax.status !== 0) throw new Error(syntax.stderr || "patched route syntax check failed");
  const sessionChunk = path.join(piWebRoot, ".next", "server", "chunks", "6429.js");
  const sessionSyntax = spawnSync(process.execPath, ["--check", sessionChunk], { encoding: "utf8" });
  if (sessionSyntax.status !== 0) throw new Error(sessionSyntax.stderr || "patched session chunk syntax check failed");
  // Execute the real RPC webpack module with a synthetic session manager.
  // No Pi profiles, credentials, network or Next server are needed.
  const probe = spawnSync(process.execPath, ["-e", `
    const assert = require("node:assert/strict");
    const modules = require("./.next/server/chunks/6429.js").modules;
    const stubs = {
      75430: {SessionManager:{listAll:async()=>[{id:"x",cwd:process.cwd(),created:new Date(),modified:new Date()}]}},
      55511: require("node:crypto"), 29021: require("node:fs"),
      58864: {dD:require("node:path").resolve}, 12568: {su:()=>({})}, 40402: {mD:()=>{}},
    };
    const load = id => stubs[id] || {};
    load.d = () => {};
    load.a = (_, init) => init(deps => deps, error => {if (error) throw error});
    globalThis.__piSessions = new Map();
    (async () => {
      modules[56429]({}, {}, load);
      const broker = globalThis[Symbol.for("pui.session-broker.v1")];
      assert.equal(broker.version, 1);
      const { projects } = await broker.list();
      assert.equal(Object.values(projects)[0][0].id, "x");
      // Exercise the published command router and the actual preparation block.
      let Ai;
      require("./.next/server/chunks/4698.js").modules[44088]({}, {}, {d: (_, defs) => { Ai = defs.Ai(); }});
      const source = require("node:fs").readFileSync("./.next/server/chunks/6429.js", "utf8");
      const start = source.indexOf("let r=this.mcpHost&&!this.inner.isStreaming?");
      const end = source.indexOf("j||(this.lastRunAborted=!1)", start);
      assert.ok(start >= 0 && end > start);
      const prepare = new (async function(){}).constructor("a", "E", source.slice(start, end));
      for (const [message, expected] of [["hello", true], ["/goal task", true], ["/goal resume", true],
        ["/goal edit revised", true], ["/goal status", undefined], ["/other", undefined]]) {
        let waited;
        const session = {
          inner: {isStreaming:false},
          extensionCommandCandidates: () => [{name:"goal"}, {name:"other"}],
          mcpHost: {prepareForPrompt: async (_, options) => { waited = options.wait; }},
        };
        await prepare.call(session, {message}, {Ai});
        assert.equal(waited, expected, message);
        assert.equal(session.mcpPromptWait == null, true);
      }
    })().catch((error) => {
      console.error(error);
      process.exit(1);
    });
  `], { cwd: piWebRoot, encoding: "utf8" });
  if (probe.status !== 0) throw new Error(probe.stderr || "broker binding failed");
  // Run the exact npm launcher with isolated provider/Next fixtures. This proves
  // refresh ordering without credentials, live network calls, or stopping PUI.
  const launcher = path.join(piWebRoot, "bin", "pi-web.js");
  const launcherSyntax = spawnSync(process.execPath, ["--check", launcher], { encoding: "utf8" });
  if (launcherSyntax.status !== 0) throw new Error(launcherSyntax.stderr || "patched launcher syntax check failed");
  const agentDir = path.join(temp, "agent");
  fs.mkdirSync(agentDir);
  const catalog = path.join(agentDir, "models-store.json");
  const marker = path.join(agentDir, "server-observation.json");
  const runtime = path.join(piWebRoot, "node_modules", "@earendil-works", "pi-coding-agent");
  const next = path.join(piWebRoot, "node_modules", "next", "dist", "bin", "next");
  fs.mkdirSync(runtime, { recursive: true });
  fs.mkdirSync(path.dirname(next), { recursive: true });
  fs.writeFileSync(path.join(runtime, "package.json"), JSON.stringify({ name: stack.upstream.agentRuntime.npm, bin: { pi: "cli.cjs" } }));
  const successfulRefresh = `const fs=require('node:fs'),path=require('node:path');
    if(JSON.stringify(process.argv.slice(2))!==JSON.stringify(['update','--models','--no-approve']))process.exit(7);
    fs.writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR,'models-store.json'),'{"fresh":true}');`;
  fs.writeFileSync(path.join(runtime, "cli.cjs"), successfulRefresh);
  fs.writeFileSync(next, `const fs=require('node:fs'),path=require('node:path');
    const root=process.env.PI_CODING_AGENT_DIR;
    fs.copyFileSync(path.join(root,'models-store.json'),path.join(root,'server-observation.json'));`);
  const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "0" };
  function launch(args = ["--no-open"], launchEnv = env) {
    const run = spawnSync(process.execPath, [launcher, ...args], { env: launchEnv, encoding: "utf8", timeout: 10000 });
    if (run.error || run.status !== 0) throw new Error("Isolated Pi Web startup failed");
    return run;
  }
  for (let run = 0; run < 2; run += 1) {
    fs.writeFileSync(catalog, '{"cached":true}');
    launch();
    assert.deepEqual(JSON.parse(fs.readFileSync(marker)), { fresh: true });
  }
  fs.writeFileSync(path.join(runtime, "cli.cjs"), "process.exit(3)");
  fs.writeFileSync(catalog, '{"cached":true}');
  assert.match(launch().stderr, /starting with cached models/);
  assert.deepEqual(JSON.parse(fs.readFileSync(marker)), { cached: true });
  fs.unlinkSync(marker);
  launch(["--help"]);
  assert.equal(fs.existsSync(marker), false);
  fs.writeFileSync(path.join(runtime, "cli.cjs"), successfulRefresh);
  launch(["--no-open"], { ...env, PI_OFFLINE: "1" });
  assert.deepEqual(JSON.parse(fs.readFileSync(marker)), { cached: true });
  const removed = removeIntegration(piWebRoot);
  if (removed.action !== "removed") throw new Error(`integration removal failed: ${removed.reason}`);
  const sessionRemoved = sessionCommunicationPatch.remove(piWebRoot);
  if (sessionRemoved.action !== "restored") throw new Error(`session communication removal failed: ${sessionRemoved.reason}`);
  console.log(`Pi Web ${stack.upstream.gui.version} integration, startup model refresh, and session-activity fixture passed`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
