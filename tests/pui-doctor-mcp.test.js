const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const root = path.join(__dirname, "..");

if (process.platform === "win32") {
  test("PowerShell doctor checks the exact Playwright server shape without scalar coercion", () => {
    const script = fs.readFileSync(path.join(root, "doctor.ps1"), "utf8");
    const branch = script.slice(script.indexOf("# Native Playwright MCP"), script.indexOf("# pi-background-tasks guidance"));
    assert.match(branch, /Status "Playwright MCP"/);
    const { command, exposure, args, toolExposure } = require("../stack.json").mcp;
    const server = { command, exposure, args, toolExposure };
    const variants = [
      server,
      { ...server, command: [command, "extra"] },
      { ...server, exposure: [exposure] },
      { ...server, args: args.join(" ") },
      { ...server, toolExposure: [toolExposure] },
      { ...server, args: [...args].reverse() },
      { ...server, toolExposure: { ...toolExposure, browser_click: "deferred" } },
      { ...server, extra: true },
      { Command: command, exposure, args, toolExposure },
    ];
    const commandText = [
      "$ErrorActionPreference = 'Stop'",
      "$ScriptDir = $PWD.Path",
      "$Stack = Get-Content stack.json -Raw | ConvertFrom-Json",
      "function Status($label, $state, $detail) { if ($label -eq 'Playwright MCP') { Write-Output $state } }",
      "$Lib = Join-Path $ScriptDir 'lib/pui-config.js'",
      "$mcpNative = [IO.Path]::GetTempFileName()",
      "$mcpShared = $mcpNative + '.shared'",
      "$piSettings = $mcpNative + '.settings'",
      "try {",
      ...variants.flatMap(playwright => [
        `[IO.File]::WriteAllText($mcpNative, '${JSON.stringify({ mcpServers: { playwright } }).replaceAll("'", "''")}')`,
        branch,
      ]),
      "} finally { Remove-Item -LiteralPath $mcpNative }",
    ].join("\n");
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", commandText],
      { cwd: root, encoding: "utf8", windowsHide: true, timeout: 15000 });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.deepEqual(result.stdout.trim().split(/\s+/), variants.map((_, i) => i ? "FAIL" : "PASS"));
  });
}

for (const ps of [false, true]) {
  const file = ps ? "doctor.ps1" : "doctor.sh";
  const shell = ps ? (process.platform === "win32" ? "powershell.exe" : "pwsh")
    : process.platform === "win32" ? path.join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "bash";
  test(`${file} surfaces distinct verify-mcp failure reasons and falls back when empty`, (t) => {
    if (ps && process.platform !== "win32" && spawnSync(shell, ["-Version"]).error?.code === "ENOENT") {
      return t.skip("PowerShell unavailable");
    }
    const script = fs.readFileSync(path.join(root, file), "utf8").replaceAll("\r\n", "\n");
    const snippet = ps
      ? script.slice(script.indexOf("# Native Playwright MCP"), script.indexOf("# pi-background-tasks guidance"))
      : script.slice(script.lastIndexOf("\n", script.indexOf('verify-mcp "$MCP_NATIVE"')) + 1, script.indexOf("# pi-background-tasks guidance"));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pui-doctor-mcp-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { command, exposure, args, toolExposure } = require("../stack.json").mcp;
    const validNative = JSON.stringify({ mcpServers: { playwright: { command, exposure, args, toolExposure } } });
    const silentFail = path.join(dir, "silent-fail.js");
    fs.writeFileSync(silentFail, "process.exit(1);\n");

    const cases = [
      {
        name: "missing-native",
        native: JSON.stringify({ mcpServers: {} }),
        shared: null,
        settings: null,
        expect: /Missing or conflicting native Playwright configuration/,
      },
      {
        name: "shared-conflict",
        native: validNative,
        shared: JSON.stringify({ mcpServers: { playwright: { command: "npx", args: ["@playwright/mcp"] } } }),
        settings: null,
        expect: /Conflicting shared Playwright configuration/,
      },
      {
        name: "adapter-conflict",
        native: validNative,
        shared: null,
        settings: JSON.stringify({ packages: ["npm:pi-mcp-adapter@1.0.0"] }),
        expect: /conflicting pi-mcp-adapter registration/,
      },
      {
        name: "empty-stderr-fallback",
        helper: silentFail,
        native: validNative,
        shared: null,
        settings: null,
        expect: /^missing or mismatched native configuration, or adapter conflict$/,
      },
    ];

    for (const c of cases) {
      const mcpNative = path.join(dir, `${c.name}.native.json`);
      const mcpShared = path.join(dir, `${c.name}.shared.json`);
      const piSettings = path.join(dir, `${c.name}.settings.json`);
      if (c.native !== null) fs.writeFileSync(mcpNative, c.native);
      if (c.shared !== null) fs.writeFileSync(mcpShared, c.shared);
      if (c.settings !== null) fs.writeFileSync(piSettings, c.settings);
      const libPath = c.helper || path.join(root, "lib", "pui-config.js");

      const probe = ps ? [
        "$ErrorActionPreference = 'Stop'",
        "function Status($label, $state, $detail) { Write-Output ($state + '|' + $detail) }",
        `$Lib = '${libPath.replaceAll("'", "''")}'`,
        `$mcpNative = '${mcpNative.replaceAll("'", "''")}'`,
        `$mcpShared = '${mcpShared.replaceAll("'", "''")}'`,
        `$piSettings = '${piSettings.replaceAll("'", "''")}'`,
        snippet,
      ].join("\n") : [
        "set -uo pipefail",
        'status_line() { printf "%s|%s\\n" "$2" "$3"; }',
        `LIB="${libPath.replaceAll(path.sep, "/")}"`,
        `MCP_NATIVE="${mcpNative.replaceAll(path.sep, "/")}"`,
        `MCP_SHARED="${mcpShared.replaceAll(path.sep, "/")}"`,
        `PI_SETTINGS="${piSettings.replaceAll(path.sep, "/")}"`,
        snippet,
      ].join("\n");

      const result = spawnSync(
        shell,
        ps ? ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(probe, "utf16le").toString("base64")] : ["-s"],
        { cwd: root, input: ps ? undefined : probe, encoding: "utf8", windowsHide: true, timeout: 15000 },
      );
      assert.equal(result.status, 0, `${file} (${c.name}): ${result.stderr}`);
      const line = result.stdout.trim();
      const [state, detail] = line.split("|");
      assert.equal(state, "FAIL", `${file} (${c.name}): expected FAIL, got ${line}`);
      assert.doesNotMatch(detail, /^MCP:\s*/, `${file} (${c.name}): leading MCP: prefix must be stripped`);
      assert.match(detail, c.expect, `${file} (${c.name}): detail=${detail}`);
    }
  });
}
