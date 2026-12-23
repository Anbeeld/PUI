const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const vm = require("node:vm");

const repoRoot = path.resolve(__dirname, "..");
const brandingScript = path.join(repoRoot, "lib", "pui-branding.js");
const { applyBranding, replaceBranding, replaceCssLayout, replaceToolCallSummary } = require(brandingScript);

function writeFixture(root, relativePath, content) {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

test("dynamic titles use PUI-first ordering in every display mode", () => {
  const source = replaceBranding(
    'function makeTitle(project){return project?`${project} - Pi Web`:"Pi Web";} makeTitle("anbeeld-com");',
  );

  assert.doesNotMatch(source, /display-mode/);
  const serverTitle = vm.runInNewContext(source);
  const browserTitle = vm.runInNewContext(source, {
    window: { matchMedia: () => ({ matches: false }) },
  });
  const pwaTitle = vm.runInNewContext(source, {
    window: { matchMedia: () => ({ matches: true }) },
  });
  const pwaPuiProjectTitle = vm.runInNewContext(source.replace("anbeeld-com", "PUI"), {
    window: { matchMedia: () => ({ matches: true }) },
  });

  assert.equal(serverTitle, "PUI - anbeeld-com");
  assert.equal(browserTitle, "PUI - anbeeld-com");
  assert.equal(pwaTitle, "PUI - anbeeld-com");
  assert.equal(pwaPuiProjectTitle, "PUI - PUI");
});

test("branding migrates the previous display-mode title expression", () => {
  const previous =
    'const tab=project?typeof window !== "undefined"&&window.matchMedia("(display-mode: standalone)").matches?`PUI - ${project}`:`${project} - PUI`:"PUI";';

  assert.equal(replaceBranding(previous), 'const tab=project?`PUI - ${project}`:"PUI";');
});

test("only the new-session heading gains the current PUI release on install and reapply", () => {
  for (const runtime of ["e", "i"]) {
    const heading = (name) => `(0,${runtime}.jsx)("span",{className:"new-session-brand-name",children:"${name}"})`;
    const versioned = (version) =>
      `(0,${runtime}.jsxs)("span",{className:"new-session-brand-name",children:["PUI ",(0,${runtime}.jsx)("span",{style:{fontSize:"calc(1em - 6px)"},children:"v${version}"})]})`;
    const current = versioned(require("../package.json").version);
    for (const name of ["Pi Web", "PUI", "PUI v0.9.8", "PUI v2.0.1"]) {
      assert.equal(replaceBranding(heading(name)), current);
    }
    for (const version of ["0.9.8", "2.0.1"]) {
      assert.equal(replaceBranding(versioned(version)), current);
    }
    assert.equal(replaceBranding(current), current);
    assert.equal(replaceBranding(heading("Custom")), heading("Custom"));
    const custom = versioned("0.9.8").replace("calc(1em - 6px)", "90%");
    assert.equal(replaceBranding(custom), custom);
  }
  assert.equal(replaceBranding('{className:"other",children:"Pi Web"}'), '{className:"other",children:"PUI"}');
});

test("apply changes only top-level Pi Web branding surfaces to PUI", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-branding-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const serverPage = writeFixture(
    root,
    ".next/server/app/page.js",
    'let m={title:"Pi Web",description:"Pi Web interface for the pi coding agent",applicationName:"Pi Web",appleWebApp:{title:"Pi Web"}};const release="Pi Web v{version} is available. View release notes";const splash=expanded?"0.8.9p0.84.2":"Pi Web";const sidebar={children:"Pi Web"};const tab=project?`${project} - Pi Web`:"Pi Web";',
  );
  const notFoundPage = writeFixture(
    root,
    ".next/server/app/_not-found/page.js",
    'let m={title:"Pi Web",description:"Pi Web interface for the pi coding agent",applicationName:"Pi Web",appleWebApp:{title:"Pi Web"}};',
  );
  const html = writeFixture(
    root,
    ".next/server/app/index.html",
    '<title>Pi Web</title><script src="/_next/static/chunks/app/page-buildhash.js"></script><meta name="description" content="Pi Web interface for the pi coding agent"/><meta name="application-name" content="Pi Web"/><meta name="apple-mobile-web-app-title" content="Pi Web"/>\n[[\\"$\\",\\"title\\",\\"0\\",{\\"children\\":\\"Pi Web\\"}],[\\"$\\",\\"meta\\",\\"1\\",{\\"name\\":\\"description\\",\\"content\\":\\"Pi Web interface for the pi coding agent\\"}],[\\"$\\",\\"meta\\",\\"2\\",{\\"name\\":\\"application-name\\",\\"content\\":\\"Pi Web\\"}],[\\"$\\",\\"meta\\",\\"6\\",{\\"name\\":\\"apple-mobile-web-app-title\\",\\"content\\":\\"Pi Web\\"}]]',
  );
  const manifestBody = writeFixture(
    root,
    ".next/server/app/manifest.webmanifest.body",
    '{"id":"/","name":"Pi Web","short_name":"Pi Web","description":"Local web interface for the pi coding agent"}',
  );
  const manifestRoute = writeFixture(
    root,
    ".next/server/app/manifest.webmanifest/route.js",
    'let manifest={id:"/",name:"Pi Web",short_name:"Pi Web",description:"Local web interface for the pi coding agent"};',
  );
  const rsc = writeFixture(
    root,
    ".next/server/app/index.rsc",
    '[["$","title","0",{"children":"Pi Web"}],["$","meta","1",{"name":"description","content":"Pi Web interface for the pi coding agent"}],["$","meta","2",{"name":"application-name","content":"Pi Web"}],["$","meta","6",{"name":"apple-mobile-web-app-title","content":"Pi Web"}],["chunk","static/chunks/app/page-buildhash.js"]]',
  );
  const clientReferenceManifest = writeFixture(
    root,
    ".next/server/app/page_client-reference-manifest.js",
    'self.__RSC_MANIFEST={entryJSFiles:{"app/page":["static/chunks/app/page-buildhash.js"]}};',
  );
  const clientPage = writeFixture(
    root,
    ".next/static/chunks/app/page-buildhash.js",
    'const release="Pi Web v{version} is available. View release notes";const splash=typewriter(expanded?"0.8.9p0.84.2":"Pi Web",animate);const sidebar={children:"Pi Web"};const tab=project?`${project} - Pi Web`:"Pi Web";',
  );
  const componentDiagnostic = writeFixture(
    root,
    ".next/static/chunks/app/layout-buildhash.js",
    'console.error("Failed to register the Pi Web service worker:", error);',
  );
  const serviceWorker = writeFixture(
    root,
    "public/sw.js",
    'const STATIC_CACHE=`pi-web-static-${CACHE_VERSION}`;',
  );

  const result = spawnSync(process.execPath, [brandingScript, "apply", root], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);

  assert.equal(
    fs.readFileSync(serverPage, "utf8"),
    'let m={title:"PUI",description:"PUI - opinionated Pi setup",applicationName:"PUI",appleWebApp:{title:"PUI"}};const release="Pi Web v{version} is available. View release notes";const splash=expanded?"0.8.9p0.84.2":"PUI";const sidebar={children:"PUI"};const tab=project?`PUI - ${project}`:"PUI";',
  );
  assert.doesNotMatch(fs.readFileSync(notFoundPage, "utf8"), /Pi Web/);
  assert.match(fs.readFileSync(html, "utf8"), /<title>PUI<\/title>/);
  assert.doesNotMatch(fs.readFileSync(html, "utf8"), /Pi Web/);
  assert.deepEqual(JSON.parse(fs.readFileSync(manifestBody, "utf8")), {
    id: "/",
    name: "PUI",
    short_name: "PUI",
    description: "PUI - opinionated Pi setup",
  });
  assert.doesNotMatch(fs.readFileSync(manifestRoute, "utf8"), /Pi Web|Local web interface/);
  assert.doesNotMatch(fs.readFileSync(rsc, "latin1"), /Pi Web/);
  assert.match(fs.readFileSync(clientPage, "utf8"), /Pi Web v\{version\} is available/);
  assert.match(fs.readFileSync(clientPage, "utf8"), /"0\.8\.9p0\.84\.2":"PUI",animate/);
  assert.match(fs.readFileSync(clientPage, "utf8"), /children:"PUI"/);
  assert.doesNotMatch(fs.readFileSync(clientPage, "utf8"), /display-mode/);
  assert.match(fs.readFileSync(clientPage, "utf8"), /`PUI - \$\{project\}`/);
  const clientHash = crypto
    .createHash("sha256")
    .update(fs.readFileSync(clientPage))
    .digest("hex")
    .slice(0, 12);
  const versionedChunk = `page-buildhash.js?pui=${clientHash}`;
  assert.ok(fs.readFileSync(html, "utf8").includes(versionedChunk));
  assert.ok(fs.readFileSync(rsc, "latin1").includes(versionedChunk));
  assert.ok(fs.readFileSync(clientReferenceManifest, "utf8").includes(versionedChunk));
  assert.equal(
    fs.readFileSync(componentDiagnostic, "utf8"),
    'console.error("Failed to register the Pi Web service worker:", error);',
  );
  assert.match(fs.readFileSync(serviceWorker, "utf8"), /-static-\$\{CACHE_VERSION\}-pui-/);
  assert.equal(
    fs.readFileSync(`${serviceWorker}.pui-original`, "utf8"),
    'const STATIC_CACHE=`pi-web-static-${CACHE_VERSION}`;',
  );

  for (const changed of [serverPage, notFoundPage, html, manifestBody, manifestRoute, rsc, clientPage, serviceWorker]) {
    assert.equal(fs.existsSync(`${changed}.pui-original`), true);
  }
  assert.equal(fs.existsSync(`${componentDiagnostic}.pui-original`), false);
});

test("widget trigger cell shrinks to content instead of reserving 70% of the shelf", () => {
  // pi-web stretches the widget trigger cell to 70% of the footer shelf when a
  // status line is present (flex:0 70%), so a single widget leaves a large
  // empty gap between the triggers and the status text.
  const upstreamRule =
    ".extension-status-shelf.has-widgets.has-status .extension-widget-triggers{border-right:1px solid var(--border);flex:0 70%;max-width:70%}";
  const result = replaceCssLayout(`.a{color:red}${upstreamRule}.b{color:blue}`);

  assert.ok(result.includes("flex:0 1 auto;max-width:70%"));
  assert.ok(!result.includes("flex:0 70%"));
  assert.ok(
    result.includes(
      ".extension-status-shelf.has-widgets.has-status .extension-widget-trigger:last-child{border-right:0}",
    ),
  );
  assert.equal(replaceCssLayout(result), result);
  assert.equal(replaceCssLayout(".a{color:red}"), ".a{color:red}");
});

test("apply patches the built CSS layout once and keeps the original", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-branding-layout-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFixture(root, ".next/server/app/page.js", "export {};");
  const upstream =
    ".x{color:red}.extension-status-shelf.has-widgets.has-status .extension-widget-triggers{border-right:1px solid var(--border);flex:0 70%;max-width:70%}.y{color:blue}";
  const css = writeFixture(root, ".next/static/css/app-hash.css", upstream);

  applyBranding(root);
  const patched = fs.readFileSync(css, "utf8");
  assert.ok(patched.includes("flex:0 1 auto;max-width:70%"));
  assert.ok(!patched.includes("flex:0 70%"));
  assert.ok(patched.includes(".extension-widget-trigger:last-child{border-right:0}"));
  assert.equal(fs.readFileSync(`${css}.pui-original`, "utf8"), upstream);

  applyBranding(root);
  assert.equal(fs.readFileSync(css, "utf8"), patched);
  assert.equal(fs.readdirSync(path.dirname(css)).filter((name) => name.endsWith(".pui-original")).length, 1);
});

test("tool-call summary names the skill and its references", () => {
  // Pi Web renders every tool call header as `toolName summary`; its summary
  // only recognizes bash/read-style arguments and otherwise stringifies the
  // first argument, so a load_skill call shows only the skill name whether it
  // loads a skill or a reference.
  const summaryFunction = (id) =>
    `function sum(${id}){let n=Object.keys(${id});return 0===n.length?"":"command"in ${id}?String(${id}.command).slice(0,120):"path"in ${id}?String(${id}.path).slice(0,120):String(${id}[n[0]]).slice(0,120)}`;
  for (const id of ["t", "b"]) {
    const patched = replaceToolCallSummary(summaryFunction(id));
    assert.match(patched, new RegExp(`"reference"in ${id}&&"name"in ${id}`));
    assert.match(patched, new RegExp(`"command"in ${id}\\?String\\(${id}\\.command\\)`));
    assert.equal(
      vm.runInNewContext(`${patched}\nsum({name:"prompting",reference:["evaluation.md","revision.md"]});`),
      "prompting: evaluation.md, revision.md",
    );
    assert.equal(
      vm.runInNewContext(`${patched}\nsum({name:"prompting",reference:"evaluation.md"});`),
      "prompting: evaluation.md",
    );
    assert.equal(vm.runInNewContext(`${patched}\nsum({name:"prompting"});`), "prompting");
    assert.equal(vm.runInNewContext(`${patched}\nsum({command:"ls -la"});`), "ls -la");
    assert.equal(replaceToolCallSummary(patched), patched);
  }
});

test("apply patches the tool-call summary in both Pi Web bundles once and keeps originals", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-branding-summary-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const clientSeam = 'function s(t){let n=Object.keys(t);return 0===n.length?"":"command"in t?String(t.command).slice(0,120):String(t[n[0]]).slice(0,120)}';
  const serverSeam = 'function s(b){let c=Object.keys(b);return 0===c.length?"":"command"in b?String(b.command).slice(0,120):String(b[c[0]]).slice(0,120)}';
  const serverPage = writeFixture(root, ".next/server/app/page.js", serverSeam);
  const clientPage = writeFixture(root, ".next/static/chunks/app/page-hash.js", clientSeam);

  applyBranding(root);
  assert.match(fs.readFileSync(serverPage, "utf8"), /"reference"in b&&"name"in b/);
  assert.match(fs.readFileSync(clientPage, "utf8"), /"reference"in t&&"name"in t/);
  assert.equal(fs.readFileSync(`${serverPage}.pui-original`, "utf8"), serverSeam);
  assert.equal(fs.readFileSync(`${clientPage}.pui-original`, "utf8"), clientSeam);

  applyBranding(root);
  assert.equal(fs.readFileSync(serverPage, "utf8").split('"reference"in b').length - 1, 1);
  assert.equal(fs.readFileSync(clientPage, "utf8").split('"reference"in t').length - 1, 1);
});

test("every install and update entry point applies the shared branding helper", () => {
  for (const script of ["install.ps1", "update.ps1", "install.sh", "update.sh"]) {
    const content = fs.readFileSync(path.join(repoRoot, script), "utf8");
    assert.match(content, /lib[\\/]pui-branding\.js/);
    assert.doesNotMatch(content, /\$brandPairs|patch_brand\(\)/);
  }
});

test("the Unix installer reports applied branding only after helper success", () => {
  const content = fs.readFileSync(path.join(repoRoot, "install.sh"), "utf8");
  assert.match(
    content,
    /if node "\$SCRIPT_DIR\/lib\/pui-branding\.js" apply "\$PIWEB_PKG_ROOT"; then\s+echo "  branding override applied/,
  );
});

test("apply fails when an existing service worker cannot be cache-busted", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-branding-invalid-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, ".next", "server", "app"), { recursive: true });
  writeFixture(root, "public/sw.js", "const CACHE = 'unexpected';");

  const result = spawnSync(process.execPath, [brandingScript, "apply", root], {
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /service worker/i);
});

test("dynamic manifest and sidebar keep custom app names and use PUI as fallback", () => {
  assert.equal(replaceBranding('process.env.PI_WEB_APP_NAME?.trim()||"Pi Web"'), 'process.env.PI_WEB_APP_NAME?.trim()||"PUI"');
  assert.equal(replaceBranding('r?`${a??"0.0.0"}p${c??"0.0.0"}`:"Pi Web")'), 'r?`${a??"0.0.0"}p${c??"0.0.0"}`:"PUI")');
});

test("Web 0.22 tool summary honors references and upstream truncation", () => {
  const source = '(function(a,b,c){let e=a=>{if(a.length<=120)return a;let b=a.charCodeAt(119);return a.slice(0,b>=55296&&b<=56319?119:120)};if("grep"===c||"find"===c){let b=g(a.pattern);return b}return a.name})';
  const patched = replaceToolCallSummary(source);
  const summary = vm.runInNewContext(patched);
  assert.equal(summary({name:"foo",reference:["x","y"]}, null, "load_skill"), "foo: x, y");
  assert.equal(summary({name:"foo",reference:"x"}, null, "load_skill"), "foo: x");
  assert.equal(summary({name:"foo",reference:null}, null, "load_skill"), "foo");
  assert.equal(summary({name:"foo",reference:undefined}, null, "load_skill"), "foo");
  assert.equal(summary({name:"foo",reference:""}, null, "load_skill"), "foo");
  assert.equal(summary({name:"foo",reference:[]}, null, "load_skill"), "foo");
  assert.equal(summary({name:"foo",reference:["  ", null]}, null, "load_skill"), "foo");
  assert.equal(summary({name:"foo",reference:"x"}, null, "another"), "foo");
  assert.equal(replaceToolCallSummary(patched), patched);
});

test("legacy tool summary avoids trailing separator for empty or nullish references", () => {
  const source = 'function sum(t){let n=Object.keys(t);return 0===n.length?"":"command"in t?String(t.command).slice(0,120):String(t[n[0]]).slice(0,120)}';
  const patched = replaceToolCallSummary(source);
  for (const reference of [null, undefined, "", [], ["  ", null]]) {
    assert.equal(
      vm.runInNewContext(`${patched}\nsum(${JSON.stringify({ name: "prompting", reference })});`),
      "prompting",
    );
  }
});

test("apply brands login.html and login client chunks while versioning login references", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pui-branding-login-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const loginHtml = writeFixture(
    root,
    ".next/server/app/login.html",
    '<title>Pi Web</title><meta name="description" content="Pi Web interface for the pi coding agent"/><meta name="application-name" content="Pi Web"/><meta name="apple-mobile-web-app-title" content="Pi Web"/><header><div><h1>Pi Web</h1><p>Sign in to continue</p></div></header><script src="/_next/static/chunks/app/login/page-loginhash.js"></script>',
  );
  const loginClient = writeFixture(
    root,
    ".next/static/chunks/app/login/page-loginhash.js",
    'const h=(0,r.jsx)("h1",{children:"Pi Web"});',
  );
  const loginManifest = writeFixture(
    root,
    ".next/server/app/login/page_client-reference-manifest.js",
    'globalThis.__RSC_MANIFEST={"/login/page":{entryJSFiles:{"app/login/page":["static/chunks/app/login/page-loginhash.js"]}}};',
  );

  applyBranding(root);

  const brandedHtml = fs.readFileSync(loginHtml, "utf8");
  assert.match(brandedHtml, /<h1>PUI<\/h1>/);
  assert.match(brandedHtml, /<title>PUI<\/title>/);
  assert.doesNotMatch(brandedHtml, /Pi Web/);
  assert.equal(fs.readFileSync(loginClient, "utf8"), 'const h=(0,r.jsx)("h1",{children:"PUI"});');

  const loginHash = crypto.createHash("sha256").update(fs.readFileSync(loginClient)).digest("hex").slice(0, 12);
  const versioned = `page-loginhash.js?pui=${loginHash}`;
  assert.ok(brandedHtml.includes(versioned));
  assert.ok(fs.readFileSync(loginManifest, "utf8").includes(versioned));
  assert.equal(fs.existsSync(`${loginHtml}.pui-original`), true);
  assert.equal(fs.existsSync(`${loginClient}.pui-original`), true);
});
