#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { version: puiVersion } = require("../package.json");

const DESCRIPTION = "PUI - opinionated Pi setup";

const BRAND_REPLACEMENTS = [
  ['process.env.PI_WEB_APP_NAME?.trim()||"Pi Web"', 'process.env.PI_WEB_APP_NAME?.trim()||"PUI"'],
  ['??"0.0.0"}`:"Pi Web")', '??"0.0.0"}`:"PUI")'],
  ['description:"Pi Web interface for the pi coding agent"', `description:"${DESCRIPTION}"`],
  ['description:"Local web interface for the pi coding agent"', `description:"${DESCRIPTION}"`],
  ['applicationName:"Pi Web"', 'applicationName:"PUI"'],
  ['short_name:"Pi Web"', 'short_name:"PUI"'],
  ['title:"Pi Web"', 'title:"PUI"'],
  ['name:"Pi Web"', 'name:"PUI"'],
  ['"description":"Pi Web interface for the pi coding agent"', `"description":"${DESCRIPTION}"`],
  ['"description":"Local web interface for the pi coding agent"', `"description":"${DESCRIPTION}"`],
  ['"content":"Pi Web interface for the pi coding agent"', `"content":"${DESCRIPTION}"`],
  [
    '"name":"application-name","content":"Pi Web"',
    '"name":"application-name","content":"PUI"',
  ],
  [
    '"name":"apple-mobile-web-app-title","content":"Pi Web"',
    '"name":"apple-mobile-web-app-title","content":"PUI"',
  ],
  ['"short_name":"Pi Web"', '"short_name":"PUI"'],
  ['"name":"Pi Web"', '"name":"PUI"'],
  ['<title>Pi Web</title>', '<title>PUI</title>'],
  ['<h1>Pi Web</h1>', '<h1>PUI</h1>'],
  [
    'name="description" content="Pi Web interface for the pi coding agent"',
    `name="description" content="${DESCRIPTION}"`,
  ],
  ['name="application-name" content="Pi Web"', 'name="application-name" content="PUI"'],
  ['name="apple-mobile-web-app-title" content="Pi Web"', 'name="apple-mobile-web-app-title" content="PUI"'],
  ['children\\":\\"Pi Web\\"', 'children\\":\\"PUI\\"'],
  ['"children":"Pi Web"', '"children":"PUI"'],
  ['children:"Pi Web"', 'children:"PUI"'],
  [
    '\\"content\\":\\"Pi Web interface for the pi coding agent\\"',
    `\\"content\\":\\"${DESCRIPTION}\\"`,
  ],
  [
    '\\"name\\":\\"application-name\\",\\"content\\":\\"Pi Web\\"',
    '\\"name\\":\\"application-name\\",\\"content\\":\\"PUI\\"',
  ],
  [
    '\\"name\\":\\"apple-mobile-web-app-title\\",\\"content\\":\\"Pi Web\\"',
    '\\"name\\":\\"apple-mobile-web-app-title\\",\\"content\\":\\"PUI\\"',
  ],
];

// Restore older 70% layout overrides during reapplication. Pi Web 0.22 uses
// flex:none but still draws both borders, so it needs only LAST_TRIGGER_RULE.
// On older builds, when extension widget triggers and the status
// line share the footer shelf, upstream stretches the trigger cell to a fixed
// 70% of the shelf width (flex:0 70%), so even a single widget leaves a large
// empty gap between the triggers and the status text. Shrinking the basis to
// content (flex:0 1 auto) preserves the 70% cap and the horizontal scroll for
// long widget lists while removing the gap. The last trigger's own right
// border is then removed because it would double the container's separator
// border against the status line.
const TRIGGERS_RULE_UPSTREAM =
  ".extension-widget-triggers{border-right:1px solid var(--border);flex:0 70%;max-width:70%}";
const TRIGGERS_RULE_PATCHED =
  ".extension-widget-triggers{border-right:1px solid var(--border);flex:0 1 auto;max-width:70%}";
const LAST_TRIGGER_RULE =
  ".extension-status-shelf.has-widgets.has-status .extension-widget-trigger:last-child{border-right:0}";

// Pi Web renders every tool call header as `toolName summary`, where the
// summary only recognizes bash/read-style argument names ("command", "path",
// ...) and otherwise stringifies the first argument. For load_skill the first
// argument is the skill name, so a skill load and a reference load display
// identically. Inserting a branch for tools that pass both `name` and
// `reference` makes the header show `skill: ref1, ref2`. The seam exists in
// both the client page chunk and the server page bundle with different
// minified identifiers, so the pattern is identifier-agnostic and anchored at
// the summary chain's start to stay idempotent. Display-only patch.
const TOOL_CALL_SUMMARY_PATTERN =
  /(0===[A-Za-z_$][\w$]*\.length\?"":)"command"in ([A-Za-z_$][\w$]*)\?String\(\2\.command\)\.slice\(0,120\)/g;

function replaceToolCallSummary(content) {
  // Web 0.22 normalizes tool input and defines a surrogate-safe truncator
  // immediately before handling grep/find in both renderers.
  const summary = /let (\w+)=(\w+)=>\{if\(\2\.length<=120\)return \2;let \w+=\2\.charCodeAt\(119\);return \2\.slice\(0,[^}]+\};(?=if\("grep"===(\w+)\|\|"find"===\3\)\{let \w+=\w+\((\w+)\.pattern\))/g;
  return content.replace(summary, (prefix, truncate, _, tool, args) =>
    `${prefix}if("load_skill"===${tool}&&"reference"in ${args}&&"name"in ${args}){let puiRefs=[].concat(${args}.reference??[]).map(puiRef=>String(puiRef??"").trim()).filter(Boolean);if(puiRefs.length)return ${truncate}(${args}.name+": "+puiRefs.join(", "))}`
  ).replace(
    TOOL_CALL_SUMMARY_PATTERN,
    '$1"reference"in $2&&"name"in $2?[String($2.name),[].concat($2.reference??[]).map(r=>String(r??"").trim()).filter(Boolean).join(", ")].filter(Boolean).join(": ").slice(0,120):"command"in $2?String($2.command).slice(0,120)',
  );
}

function replaceCssLayout(content) {
  let result = content.replaceAll(TRIGGERS_RULE_UPSTREAM, TRIGGERS_RULE_PATCHED);
  if ((result.includes(TRIGGERS_RULE_PATCHED) || result.includes(".extension-widget-triggers{border-right:1px solid var(--border)}")) && !result.includes(LAST_TRIGGER_RULE)) {
    result += LAST_TRIGGER_RULE;
  }
  return result;
}

function replaceBranding(content) {
  let result = content;
  for (const [from, to] of BRAND_REPLACEMENTS) {
    result = result.replaceAll(from, to);
  }
  // Match only the stock or PUI-owned heading. Its 22px/20px type gives the
  // inline version a 16px/14px size at Pi Web's own responsive breakpoint.
  result = result.replace(
    /\(0,([A-Za-z_$][\w$]*)\.jsxs?\)\("span",\{className:"new-session-brand-name",children:(?:"PUI(?: v\d+\.\d+\.\d+)?"|\["PUI ",\(0,\1\.jsx\)\("span",\{style:\{fontSize:"calc\(1em - 6px\)"\},children:"v\d+\.\d+\.\d+"\}\)\])\}\)/g,
    (_, runtime) => {
      const version = `(0,${runtime}.jsx)("span",{style:{fontSize:"calc(1em - 6px)"},children:${JSON.stringify(`v${puiVersion}`)}})`;
      return `(0,${runtime}.jsxs)("span",{className:"new-session-brand-name",children:["PUI ",${version}]})`;
    },
  );
  result = result.replace(
    /([A-Za-z_$][\w$]*)\?`\$\{\1\} - Pi Web`:"Pi Web";/g,
    '$1?`PUI - ${$1}`:"PUI";',
  );
  result = result.replace(
    /([A-Za-z_$][\w$]*)\?typeof window !== "undefined"&&window\.matchMedia\("\(display-mode: standalone\)"\)\.matches\?`PUI - \$\{\1\}`:`\$\{\1\} - PUI`:"PUI";/g,
    '$1?`PUI - ${$1}`:"PUI";',
  );
  result = result.replace(
    /(\?"\d+\.\d+\.\d+p\d+\.\d+\.\d+":)"Pi Web"(?=[,);])/g,
    '$1"PUI"',
  );
  return result;
}

function patchFile(file, encoding = "utf8", transform = replaceBranding) {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return false;

  const original = fs.readFileSync(file, encoding);
  const branded = transform(original);
  if (branded === original) return false;

  const backup = `${file}.pui-original`;
  if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
  fs.writeFileSync(file, branded, encoding);
  return true;
}

function listFiles(directory, predicate) {
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && predicate(entry.name))
    .map((entry) => path.join(directory, entry.name));
}

function listFilesRecursive(directory, predicate) {
  if (!fs.existsSync(directory)) return [];
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listFilesRecursive(target, predicate));
    else if (entry.isFile() && predicate(entry.name)) files.push(target);
  }
  return files;
}

function patchServiceWorker(file) {
  if (!fs.existsSync(file)) return false;
  const original = fs.readFileSync(file, "utf8");
  const pattern = /-static-\$\{CACHE_VERSION\}[^`]*`;/;
  if (!pattern.test(original)) {
    throw new Error(`Pi Web service worker cache declaration not found: ${file}`);
  }
  const branded = original.replace(
    pattern,
    `-static-\${CACHE_VERSION}-pui-${Date.now()}\`;`,
  );
  const backup = `${file}.pui-original`;
  if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
  fs.writeFileSync(file, branded, "utf8");
  return true;
}

function clientChunkVersions(files) {
  return files
    .filter((file) => fs.existsSync(`${file}.pui-original`))
    .map((file) => [
      path.basename(file),
      crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 12),
    ]);
}

function patchClientChunkReferences(content, versions) {
  let result = content;
  for (const [name, version] of versions) {
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    result = result.replace(
      new RegExp(`${escapedName}(?:\\?pui=[0-9a-f]+)?`, "g"),
      `${name}?pui=${version}`,
    );
  }
  return result;
}

function applyBranding(piWebRoot) {
  const root = path.resolve(piWebRoot);
  const serverApp = path.join(root, ".next", "server", "app");
  const clientApp = path.join(root, ".next", "static", "chunks", "app");
  if (!fs.existsSync(serverApp)) {
    throw new Error(`Pi Web build output not found: ${serverApp}`);
  }

  const textFiles = [
    path.join(serverApp, "..", "chunks", "5083.js"),
    path.join(serverApp, "login", "page.js"),
    path.join(serverApp, "page.js"),
    path.join(serverApp, "_not-found", "page.js"),
    path.join(serverApp, "index.html"),
    path.join(serverApp, "login.html"),
    path.join(serverApp, "_not-found.html"),
    path.join(serverApp, "pages", "404.html"),
    path.join(serverApp, "manifest.webmanifest", "route.js"),
    path.join(serverApp, "manifest.webmanifest.body"),
  ];
  const clientFiles = listFiles(clientApp, (name) => /^page-.*\.js$/.test(name));
  clientFiles.push(...listFiles(path.join(clientApp, "login"), (name) => /^page-.*\.js$/.test(name)));
  const rscFiles = listFilesRecursive(serverApp, (name) => name.endsWith(".rsc"));
  const cssFiles = listFiles(path.join(root, ".next", "static", "css"), (name) => name.endsWith(".css"));
  const serviceWorker = path.join(root, "public", "sw.js");

  const replaceDisplay = (content) => replaceToolCallSummary(replaceBranding(content));
  let changed = 0;
  for (const file of cssFiles) changed += Number(patchFile(file, "utf8", replaceCssLayout));
  for (const file of new Set(textFiles)) changed += Number(patchFile(file, "utf8", replaceDisplay));
  for (const file of rscFiles) changed += Number(patchFile(file, "latin1", replaceDisplay));
  for (const file of clientFiles) changed += Number(patchFile(file, "utf8", replaceDisplay));
  const versions = clientChunkVersions(clientFiles);
  if (versions.length > 0) {
    const referenceFiles = listFilesRecursive(
      serverApp,
      (name) => /\.(?:html|js|rsc)$/.test(name) && !name.endsWith(".pui-original"),
    );
    for (const file of referenceFiles) {
      changed += Number(
        patchFile(file, "latin1", (content) => patchClientChunkReferences(content, versions)),
      );
    }
  }
  changed += Number(patchServiceWorker(serviceWorker));
  return changed;
}

function main(argv) {
  const [command, piWebRoot] = argv;
  if (command !== "apply" || !piWebRoot) {
    console.error("Usage: pui-branding.js apply <pi-web-package-root>");
    return 1;
  }

  try {
    const changed = applyBranding(piWebRoot);
    console.log(`  PUI text branding applied (${changed} file${changed === 1 ? "" : "s"} changed)`);
    return 0;
  } catch (error) {
    console.error(`  PUI text branding failed: ${error.message}`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { applyBranding, replaceBranding, replaceCssLayout, replaceToolCallSummary };
