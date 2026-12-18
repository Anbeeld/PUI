#!/usr/bin/env node
// Verify and repair the native node-pty dependency used by
// @99percentpeople/pi-background-tasks.

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { backupFile, readJsonSafe } = require("./pui-config.js");

const BACKGROUND_TASKS_PACKAGE = "@99percentpeople/pi-background-tasks";

function piAgentNpmRoot() {
  return path.join(os.homedir(), ".pi", "agent", "npm");
}

function nodePtyDir(root = piAgentNpmRoot()) {
  // A normal require.resolve can escape the managed root and silently
  // certify a different profile or an unrelated ancestor project.
  const modules = path.resolve(root, "node_modules");
  const nested = path.join(modules, BACKGROUND_TASKS_PACKAGE, "node_modules", "node-pty");
  if (fs.existsSync(nested)) return fs.realpathSync(nested);
  return path.join(modules, "node-pty");
}

function platformTag() {
  return `${process.platform}-${process.arch}`;
}

function verify(root = piAgentNpmRoot()) {
  const dir = nodePtyDir(root);
  if (!fs.existsSync(dir)) {
    return { ok: false, reason: "node-pty not installed", platform: platformTag() };
  }
  try {
    require(dir);
    return { ok: true, action: "loaded", platform: platformTag() };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
      platform: platformTag(),
    };
  }
}

function npmCliPath() {
  const candidates = [];
  if (process.env.npm_execpath) candidates.push(process.env.npm_execpath);
  candidates.push(path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"));
  for (const entry of String(process.env.PATH || "").split(path.delimiter)) {
    if (!entry) continue;
    candidates.push(path.join(entry, "node_modules", "npm", "bin", "npm-cli.js"));
  }
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function npmInvocation(args) {
  if (process.platform === "win32") {
    const npmCli = npmCliPath();
    return npmCli ? { command: process.execPath, args: [npmCli, ...args] } : null;
  }
  return { command: "npm", args };
}

function runNpm(root, args, runner) {
  const invocation = npmInvocation(args);
  if (!invocation) return { status: null, error: "npm CLI not found" };
  return runner(invocation.command, invocation.args, {
    cwd: root,
    encoding: "utf8",
    stdio: "pipe",
    windowsHide: true,
  });
}

function backupNpmProject(root) {
  const file = path.join(root, "package.json");
  const parsed = readJsonSafe(file);
  if (!parsed.ok) return { ok: false, reason: `invalid npm project metadata: ${parsed.error}` };
  try {
    return { ok: true, backup: backupFile(file).backup };
  } catch (error) {
    return {
      ok: false,
      reason: `could not back up npm project metadata: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

// Keep approval and rebuild limited to node-pty. A loadable binding cannot
// prove that npm completed successfully.
function rebuildNodePty(root = piAgentNpmRoot(), runner = spawnSync) {
  const dir = nodePtyDir(root);
  if (!fs.existsSync(dir)) {
    return { ok: false, reason: "node-pty not installed" };
  }
  const backup = backupNpmProject(root);
  if (!backup.ok) return backup;

  const approval = runNpm(root, ["approve-scripts", "node-pty", "--prefix", root], runner);
  // npm 10 (bundled with Node 22.19) reports EUNKNOWNCOMMAND on stdout.
  // Only this diagnostic permits rebuilding without explicit approval.
  const unsupported = approval.status === 1 && !approval.error &&
    /^Unknown command: "approve-scripts"(?:\r?\n|$)/.test(approval.stdout);
  if (approval.status !== 0 && !unsupported) {
    return {
      ok: false, reason: "npm approve-scripts node-pty failed",
      approvalStatus: approval.status, rebuildStatus: null, backup: backup.backup,
    };
  }
  const rebuild = runNpm(root, ["rebuild", "node-pty", "--prefix", root], runner);
  return {
    ok: rebuild.status === 0,
    ...(rebuild.status === 0 ? {} : { reason: "npm rebuild node-pty failed" }),
    approvalStatus: approval.status,
    rebuildStatus: rebuild.status,
    backup: backup.backup,
  };
}

function ensure(root = piAgentNpmRoot(), runner = spawnSync) {
  const first = verify(root);
  if (first.ok) return first;

  const rebuild = rebuildNodePty(root, runner);
  if (rebuild.ok && verify(root).ok) return { ok: true, action: "rebuilt", platform: platformTag() };

  return {
    ok: false,
    reason: rebuild.reason || "node-pty native binding missing",
    platform: platformTag(),
    approvalStatus: rebuild.approvalStatus,
    rebuildStatus: rebuild.rebuildStatus,
    hint:
      "Check npm script permissions and install required build tools " +
      "(Python 3 and a C++ compiler, or Visual Studio Build Tools on Windows), " +
      "then rerun the PUI install or update entry point so it can rebuild " +
      "the managed native dependency.",
  };
}

function main(argv) {
  const command = argv[0] || "verify";
  const root = argv[1] || piAgentNpmRoot();
  if (command === "verify") {
    const result = verify(root);
    console.log(JSON.stringify(result));
    return result.ok ? 0 : 1;
  }
  if (command === "ensure") {
    const result = ensure(root);
    console.log(JSON.stringify(result));
    return result.ok ? 0 : 1;
  }
  console.error("Usage: pui-native-check.js [verify|ensure] [pi-agent-npm-root]");
  return 64;
}

module.exports = {
  verify,
  ensure,
  rebuildNodePty,
  nodePtyDir,
  piAgentNpmRoot,
  platformTag,
  backupNpmProject,
};
if (require.main === module) process.exitCode = main(process.argv.slice(2));
