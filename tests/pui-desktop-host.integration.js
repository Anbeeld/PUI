// Explicit Windows integration check. Downloads the pinned SDK and renders a local fixture.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { once } = require("node:events");
const { spawn, spawnSync } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const stack = require("../stack.json");

function buildDesktop(env) {
  const build = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", [
    '$ErrorActionPreference = "Stop"',
    '. ./lib/pui-desktop-build.ps1',
    '$stack = Get-Content -Raw ./stack.json | ConvertFrom-Json',
    '$stack.piWeb.url = "http://127.0.0.1:$env:FIXTURE_PORT"',
    '$stack.piWeb.port = [int]$env:FIXTURE_PORT',
    '$result = Build-PuiDesktop -Root $PWD -Destination (Join-Path $env:LOCALAPPDATA "app") -Stack $stack',
    'if ($null -ne $result) { throw "Unexpected Desktop build pipeline output" }',
  ].join("; ")], { env, cwd: path.resolve(__dirname, ".."), encoding: "utf8" });
  assert.equal(build.status, 0, build.stdout + build.stderr);
  assert.deepEqual(build.stdout.trim().split(/\r?\n/).map(line => line.trim()), [
    `Downloading Microsoft WebView2 SDK ${stack.desktop.sdkVersion} from NuGet (about 9.4 MB)...`,
    "Verifying WebView2 SDK SHA-256...",
    "Compiling PUI Desktop...",
    "PUI Desktop build ready.",
  ]);
  assert.deepEqual(fs.readdirSync(path.join(env.LOCALAPPDATA, "app")).sort(), [
    "LICENSE.txt", "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll",
    "PUI.exe", "WebView2Loader.dll",
  ]);
  const versionCheck = spawnSync("powershell.exe", ["-NoProfile", "-Command",
    '(Get-Item -LiteralPath (Join-Path $env:LOCALAPPDATA "app\\PUI.exe")).VersionInfo | Select-Object FileDescription, ProductName | ConvertTo-Json -Compress',
  ], { env, encoding: "utf8" });
  assert.equal(versionCheck.status, 0, versionCheck.stderr);
  assert.deepEqual(JSON.parse(versionCheck.stdout), { FileDescription: "PUI", ProductName: "PUI" });

  // Verify the compiled executable embeds all 8 PNG icon frames with Windows-only optical padding.
  const iconCheck = spawnSync("powershell.exe", ["-NoProfile", "-Command", String.raw`
    $ErrorActionPreference = "Stop"
    Add-Type -AssemblyName System.Drawing
    Add-Type -Name IconRes -Namespace Probe -MemberDefinition '
      public delegate bool EnumResNameProc(IntPtr hModule, IntPtr lpszType, IntPtr lpszName, IntPtr lParam);
      [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true, CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
      public static extern IntPtr LoadLibraryEx(string lpFileName, IntPtr hFile, uint dwFlags);
      [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true)]
      public static extern bool FreeLibrary(IntPtr hModule);
      [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true)]
      public static extern bool EnumResourceNames(IntPtr hModule, IntPtr lpszType, EnumResNameProc lpEnumFunc, IntPtr lParam);
      [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true)]
      public static extern IntPtr FindResource(IntPtr hModule, IntPtr lpName, IntPtr lpType);
      [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true)]
      public static extern IntPtr LoadResource(IntPtr hModule, IntPtr hResInfo);
      [System.Runtime.InteropServices.DllImport("kernel32.dll")]
      public static extern IntPtr LockResource(IntPtr hResData);
      [System.Runtime.InteropServices.DllImport("kernel32.dll")]
      public static extern uint SizeofResource(IntPtr hModule, IntPtr hResInfo);
      public static byte[] ReadRes(IntPtr mod, IntPtr name, int type) {
        IntPtr info = FindResource(mod, name, (IntPtr)type);
        if (info == IntPtr.Zero) return null;
        uint size = SizeofResource(mod, info);
        IntPtr data = LoadResource(mod, info);
        IntPtr ptr = LockResource(data);
        byte[] buf = new byte[size];
        System.Runtime.InteropServices.Marshal.Copy(ptr, buf, 0, (int)size);
        return buf;
      }
      public static System.Collections.Generic.List<IntPtr> ListGroupIcons(IntPtr mod) {
        var list = new System.Collections.Generic.List<IntPtr>();
        EnumResourceNames(mod, (IntPtr)14, (h, t, n, l) => { list.Add(n); return true; }, IntPtr.Zero);
        return list;
      }
    '
    $exePath = Join-Path $env:LOCALAPPDATA "app\PUI.exe"
    $mod = [Probe.IconRes]::LoadLibraryEx($exePath, [IntPtr]::Zero, 0x00000002)
    if ($mod -eq [IntPtr]::Zero) { throw "LoadLibraryEx failed" }
    try {
      $groups = [Probe.IconRes]::ListGroupIcons($mod)
      if ($groups.Count -lt 1) { throw "No RT_GROUP_ICON resource found" }
      $dir = [Probe.IconRes]::ReadRes($mod, $groups[0], 14)
      $count = [BitConverter]::ToUInt16($dir, 4)
      $frames = @()
      for ($i = 0; $i -lt $count; $i++) {
        $off = 6 + 14 * $i
        $w = if ($dir[$off] -eq 0) { 256 } else { [int]$dir[$off] }
        $h = if ($dir[$off + 1] -eq 0) { 256 } else { [int]$dir[$off + 1] }
        $id = [BitConverter]::ToUInt16($dir, $off + 12)
        $bytes = [Probe.IconRes]::ReadRes($mod, [IntPtr]$id, 3)
        if ($bytes.Length -lt 8 -or $bytes[0] -ne 0x89 -or $bytes[1] -ne 0x50) { throw "Frame $($w)x$($h) is not PNG" }
        $ms = [IO.MemoryStream]::new($bytes)
        $bmp = [System.Drawing.Bitmap]::new($ms)
        try {
          $minX = $bmp.Width; $minY = $bmp.Height; $maxX = -1; $maxY = -1
          $colors = [Collections.Generic.HashSet[string]]::new()
          for ($y = 0; $y -lt $bmp.Height; $y++) {
            for ($x = 0; $x -lt $bmp.Width; $x++) {
              $px = $bmp.GetPixel($x, $y)
              if ($px.A -eq 0) { [void]$colors.Add("#000000@0") }
              else {
                [void]$colors.Add(("#{0:X2}{1:X2}{2:X2}@{3}" -f $px.R, $px.G, $px.B, $px.A))
                if ($x -lt $minX) { $minX = $x }; if ($x -gt $maxX) { $maxX = $x }
                if ($y -lt $minY) { $minY = $y }; if ($y -gt $maxY) { $maxY = $y }
              }
            }
          }
          $c00 = $bmp.GetPixel(0, 0)
          $frames += [pscustomobject]@{
            size = $w; height = $h; minX = $minX; minY = $minY; maxX = $maxX; maxY = $maxY
            corner = ("#{0:X2}{1:X2}{2:X2}@{3}" -f $c00.R, $c00.G, $c00.B, $c00.A)
            colors = @($colors | Sort-Object)
          }
        } finally {
          $bmp.Dispose()
          $ms.Dispose()
        }
      }
      $frames | Sort-Object size | ConvertTo-Json -Compress -Depth 3
    } finally {
      [void][Probe.IconRes]::FreeLibrary($mod)
    }
  `], { env, encoding: "utf8" });
  assert.equal(iconCheck.status, 0, iconCheck.stderr);
  const iconFrames = JSON.parse(iconCheck.stdout);
  const expectedPads = [
    [16, 0], [24, 2], [32, 2], [36, 2], [48, 2], [64, 4], [128, 6], [256, 12],
  ];
  assert.equal(iconFrames.length, expectedPads.length);
  for (const [index, [size, pad]] of expectedPads.entries()) {
    const f = iconFrames[index];
    assert.equal(f.size, size);
    assert.equal(f.height, size);
    assert.equal(f.minX, pad, `frame ${size} left padding`);
    assert.equal(f.minY, pad, `frame ${size} top padding`);
    assert.equal(f.maxX, size - 1 - pad, `frame ${size} right padding`);
    assert.equal(f.maxY, size - 1 - pad, `frame ${size} bottom padding`);
    assert.equal(f.corner, pad === 0 ? "#E48A7A@255" : "#000000@0", `frame ${size} top-left pixel`);
    assert.deepEqual(f.colors, ["#000000@0", "#44A579@255", "#E48A7A@255", "#EAB65D@255"], `frame ${size} palette`);
  }
}

test("Desktop DPI awareness in the compiled Windows host without opening a window", async (t) => {
  assert.equal(process.platform, "win32");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pui-dpi-"));
  const listener = http.createServer();
  t.after(() => {
    listener.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const env = { ...process.env, TEMP: dir, TMP: dir, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir,
    FIXTURE_PORT: String(listener.address().port) };
  fs.mkdirSync(path.join(dir, "app"));
  buildDesktop(env);

  // Hold this fixture's lifecycle mutex while Windows loads the real executable.
  const probe = spawnSync("powershell.exe", ["-NoProfile", "-Command", String.raw`
    $ErrorActionPreference = "Stop"
    Add-Type -Name Dpi -Namespace Probe -MemberDefinition '
      [System.Runtime.InteropServices.DllImport("shcore.dll")]
      public static extern int GetProcessDpiAwareness(IntPtr process, out int awareness);'
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $instance = "Local\PUI-$sid-$env:FIXTURE_PORT"
    $lock = [Threading.Mutex]::new($true, "$instance-lifecycle")
    try {
      $app = Start-Process -FilePath "$env:LOCALAPPDATA\app\PUI.exe" -ArgumentList "--close-window" -WindowStyle Hidden -PassThru
      $ready = $null
      $elapsed = [Diagnostics.Stopwatch]::StartNew()
      while (![Threading.EventWaitHandle]::TryOpenExisting("$instance-focus", [ref]$ready)) {
        if ($app.WaitForExit(50) -or $elapsed.ElapsedMilliseconds -gt 10000) { throw "Host failed to initialize" }
      }
      $ready.Dispose()
      $awareness = -1
      if ([Probe.Dpi]::GetProcessDpiAwareness($app.Handle, [ref]$awareness)) { throw "Cannot query DPI" }
      Write-Output "PID=$($app.Id) awareness=$awareness"
    } finally {
      $lock.ReleaseMutex()
      $lock.Dispose()
      if ($app -and (!$app.WaitForExit(10000) -or $app.ExitCode)) { throw "Host failed to exit" }
    }
  `], { env, cwd: dir, encoding: "utf8", windowsHide: true });
  assert.equal(probe.status, 0, probe.stderr);
  t.diagnostic(probe.stdout.trim());
  assert.match(probe.stdout, /awareness=2\b/);
  const exe = fs.readFileSync(path.join(dir, "app", "PUI.exe"));
  for (const entry of ["PerMonitorV2,PerMonitor", "true/pm", 'level="asInvoker"']) {
    assert.ok(exe.includes(Buffer.from(entry)), "embedded manifest requires " + entry);
  }
});

test("real local WebView2 build, isolated profile, serialized launch and lifecycle controls", async (t) => {
  assert.equal(process.platform, "win32");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pui desktop & host-"));
  const file = (...parts) => path.join(dir, ...parts);
  const listener = http.createServer((req, res) => res.end("unrelated"));
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  const url = "http://127.0.0.1:" + port;
  const env = { ...process.env, TEMP: dir, TMP: dir, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir, FIXTURE_PORT: String(port) };
  const exe = file("app", "PUI.exe");
  const invoke = (...args) => {
    // A launcher that waits for "close" must not inherit the backend's lifetime.
    const proc = spawn(exe, args, { cwd: dir, env, windowsHide: true, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const finished = once(proc, "close", { signal: AbortSignal.timeout(30000) }).then(([code]) => code);
    return { proc, finished };
  };
  const run = (...args) => invoke(...args).finished;
  const count = name => fs.existsSync(file(name)) ? fs.readFileSync(file(name), "utf8").length : 0;
  const waitFor = async predicate => {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await delay(200);
    }
    assert.fail("Timed out waiting for " + predicate);
  };
  const windows = [];
  t.after(async () => {
    listener.close();
    for (const { proc } of windows) if (proc.exitCode === null) proc.kill();
    fs.writeFileSync(file("end"), "");
    await waitFor(() => !fs.existsSync(file("live")));
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 150 });
  });
  for (const folder of ["app", "npm", ".pi/agent/extensions/pui-update"]) fs.mkdirSync(file(folder), { recursive: true });
  buildDesktop(env);
  assert.ok(fs.readFileSync(exe).includes(Buffer.from(url, "utf16le")));
  fs.writeFileSync(file("npm", "pi-web.cmd"), '@echo off\r\nnode "%~dp0mock.js" %*\r\n');
  fs.writeFileSync(file("npm", "mock.js"), [
    'const fs=require("node:fs"), path=require("node:path"); process.chdir(process.env.APPDATA);',
    'fs.appendFileSync("launches", "1");',
    'if (process.argv[2]!=="--no-open" || process.env.PI_WEB_SKIP_VERSION_CHECK!=="1") process.exit(3);',
    'fs.writeFileSync("live", ""); process.on("exit",()=>fs.unlinkSync("live"));',
    'setInterval(()=>{if(fs.existsSync("end"))process.exit()},100); setTimeout(()=>process.exit(1),120000);',
    'require("node:http").createServer((req,res)=>{',
    'if(req.url==="/api/agent/running")return res.end(JSON.stringify({runningSessionIds:[],subagentsActiveSessionIds:[]}));',
    'if(req.url==="/stop"){res.end("ok");return setTimeout(()=>process.exit(),50)}',
    'if(req.url==="/rendered")fs.appendFileSync("renders","1");',
    'if(req.url==="/persisted")fs.appendFileSync("persisted","1");',
    'res.setHeader("Content-Type","text/html");res.end(\'<script>if(localStorage.test)fetch("/persisted");localStorage.test=1;fetch("/rendered")</script>\');',
    '}).listen(Number(process.env.FIXTURE_PORT),"127.0.0.1");',
  ].join("\n"));
  fs.writeFileSync(file(".pi/agent/extensions/pui-update/updater.js"), [
    'if(process.argv[2]!=="stop-managed" || process.env.PUI_REQUIRE_INSTALLED_IDENTITY!=="1")process.exit(2);',
    'if(process.env.FAIL_STOP)process.exit(3);',
    'if(process.env.PUI_QUIT_REQUIRE_IDLE==="1" && require("fs").existsSync("late-work"))process.exit(4);',
    'fetch("http://127.0.0.1:"+process.env.FIXTURE_PORT+"/stop").then(()=>setTimeout(()=>process.exit(0),250)).catch(()=>process.exit(0));',
  ].join("\n"));

  assert.notEqual(await run("--background"), 0, "foreign listener must be rejected");
  assert.equal(await (await fetch(url)).text(), "unrelated");
  await new Promise(resolve => listener.close(resolve));
  const lock = file("pui-update.lock");
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, id: "fixture" }));
  env.TMP = file("app"); // Node's os.tmpdir() gives TEMP precedence over TMP.
  for (const action of ["--background", "--restart", "--quit"]) assert.notEqual(await run(action), 0);
  env.TMP = dir;
  assert.equal(count("launches"), 0);
  assert.equal(await run("--ensure-update"), 0);
  fs.writeFileSync(file("late-work"), "");
  env.PUI_QUIT_REQUIRE_IDLE = "1";
  fs.writeFileSync(file("node.exe"), "a file next to a shortcut must not hijack stop commands");
  assert.notEqual(await run("--stop"), 0, "late work must veto an idle-only stop");
  assert.equal((await fetch(url)).status, 200);
  fs.unlinkSync(file("late-work"));
  assert.equal(await run("--stop"), 0);
  fs.writeFileSync(file("late-work"), "");
  fs.unlinkSync(file("node.exe"));
  fs.unlinkSync(lock);
  assert.deepEqual(await Promise.all([run("--background"), run("--background")]), [0, 0]);
  assert.equal(count("launches"), 2);
  assert.equal(count("renders"), 0);
  windows.push(invoke());
  await waitFor(() => count("renders") === 1);
  const windowIconProbe = spawnSync("powershell.exe", ["-NoProfile", "-Command", String.raw`
    $ErrorActionPreference = "Stop"
    Add-Type -Name WinIcon -Namespace Probe -MemberDefinition '
      public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
      [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
      public struct ICONINFO {
        public bool fIcon;
        public int xHotspot;
        public int yHotspot;
        public IntPtr hbmMask;
        public IntPtr hbmColor;
      }
      [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
      public struct BITMAP {
        public int bmType;
        public int bmWidth;
        public int bmHeight;
        public int bmWidthBytes;
        public short bmPlanes;
        public short bmBitsPixel;
        public IntPtr bmBits;
      }
      [System.Runtime.InteropServices.DllImport("user32.dll")]
      public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
      [System.Runtime.InteropServices.DllImport("user32.dll")]
      public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
      [System.Runtime.InteropServices.DllImport("user32.dll")]
      public static extern bool IsWindowVisible(IntPtr hWnd);
      [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
      public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder lpString, int nMaxCount);
      [System.Runtime.InteropServices.DllImport("user32.dll")]
      public static extern uint GetDpiForWindow(IntPtr hWnd);
      [System.Runtime.InteropServices.DllImport("user32.dll")]
      public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
      [System.Runtime.InteropServices.DllImport("user32.dll")]
      public static extern bool GetIconInfo(IntPtr hIcon, out ICONINFO piconinfo);
      [System.Runtime.InteropServices.DllImport("user32.dll")]
      public static extern int GetSystemMetricsForDpi(int nIndex, uint dpi);
      [System.Runtime.InteropServices.DllImport("user32.dll")]
      public static extern int GetSystemMetrics(int nIndex);
      [System.Runtime.InteropServices.DllImport("gdi32.dll")]
      public static extern int GetObject(IntPtr hgdiobj, int cbBuffer, out BITMAP lpvObject);
      [System.Runtime.InteropServices.DllImport("gdi32.dll")]
      public static extern bool DeleteObject(IntPtr hObject);
      public static IntPtr FindMainWindow(uint targetPid) {
        IntPtr found = IntPtr.Zero;
        EnumWindows((hWnd, lParam) => {
          uint pid;
          GetWindowThreadProcessId(hWnd, out pid);
          if (pid == targetPid) {
            if (IsWindowVisible(hWnd)) {
              found = hWnd;
              return false;
            }
            var sb = new System.Text.StringBuilder(64);
            GetWindowText(hWnd, sb, sb.Capacity);
            if (sb.ToString() == "PUI" && found == IntPtr.Zero) found = hWnd;
          }
          return true;
        }, IntPtr.Zero);
        return found;
      }
      public static int[] IconSize(IntPtr hIcon) {
        if (hIcon == IntPtr.Zero) return new int[] { 0, 0 };
        ICONINFO info;
        if (!GetIconInfo(hIcon, out info)) throw new System.ComponentModel.Win32Exception();
        try {
          BITMAP bmp;
          IntPtr target = info.hbmColor != IntPtr.Zero ? info.hbmColor : info.hbmMask;
          if (GetObject(target, System.Runtime.InteropServices.Marshal.SizeOf(typeof(BITMAP)), out bmp) == 0)
            throw new System.ComponentModel.Win32Exception();
          int height = info.hbmColor != IntPtr.Zero ? bmp.bmHeight : bmp.bmHeight / 2;
          return new int[] { bmp.bmWidth, height };
        } finally {
          if (info.hbmColor != IntPtr.Zero) DeleteObject(info.hbmColor);
          if (info.hbmMask != IntPtr.Zero) DeleteObject(info.hbmMask);
        }
      }
      public static int SmallMetric(uint dpi) {
        try { return GetSystemMetricsForDpi(49, dpi); }
        catch (EntryPointNotFoundException) { return GetSystemMetrics(49); }
      }
    '
    $hwnd = [Probe.WinIcon]::FindMainWindow([uint32]$env:TARGET_PID)
    if ($hwnd -eq [IntPtr]::Zero) { throw "Top-level window not found for PID $env:TARGET_PID" }
    $dpi = [Probe.WinIcon]::GetDpiForWindow($hwnd)
    $big = [Probe.WinIcon]::SendMessage($hwnd, 0x007F, [IntPtr]1, [IntPtr]0)
    $small = [Probe.WinIcon]::SendMessage($hwnd, 0x007F, [IntPtr]0, [IntPtr]0)
    $bigSize = [Probe.WinIcon]::IconSize($big)
    $smallSize = [Probe.WinIcon]::IconSize($small)
    $expectedSmall = [Probe.WinIcon]::SmallMetric($dpi)
    [pscustomobject]@{
      dpi = $dpi
      bigHandle = $big.ToInt64().ToString()
      bigWidth = $bigSize[0]
      bigHeight = $bigSize[1]
      smallHandle = $small.ToInt64().ToString()
      smallWidth = $smallSize[0]
      smallHeight = $smallSize[1]
      expectedSmall = $expectedSmall
    } | ConvertTo-Json -Compress
  `], { env: { ...env, TARGET_PID: String(windows[0].proc.pid) }, encoding: "utf8" });
  assert.equal(windowIconProbe.status, 0, windowIconProbe.stderr);
  const winIcon = JSON.parse(windowIconProbe.stdout);
  t.diagnostic(`live WM_GETICON: ${windowIconProbe.stdout.trim()}`);
  const expectedBig = Math.max(16, Math.round(24 * winIcon.dpi / 96));
  const expectedSmall = Math.max(16, winIcon.expectedSmall);
  assert.notEqual(winIcon.bigHandle, "0", "WM_GETICON(ICON_BIG) must be non-zero");
  assert.equal(winIcon.bigWidth, expectedBig, "big icon width must match DPI-scaled 24px slot");
  assert.equal(winIcon.bigHeight, expectedBig, "big icon height must match DPI-scaled 24px slot");
  assert.notEqual(winIcon.smallHandle, "0", "WM_GETICON(ICON_SMALL) must be non-zero");
  assert.equal(winIcon.smallWidth, expectedSmall, "small icon width must match SM_CXSMICON for DPI");
  assert.equal(winIcon.smallHeight, expectedSmall, "small icon height must match SM_CXSMICON for DPI");
  assert.equal(await run(), 0);
  assert.equal(count("renders"), 1);
  assert.equal(await run("--close-window"), 0);
  assert.equal(await windows[0].finished, 0);
  assert.equal((await fetch(url)).status, 200);
  windows.push(invoke());
  await waitFor(() => count("persisted") === 1);
  assert.ok(fs.existsSync(file("PUI", "WebView2")));
  env.FAIL_STOP = "1";
  assert.notEqual(await run("--restart"), 0);
  delete env.FAIL_STOP;
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, purpose: "restart" }));
  assert.equal(await run("--restart"), 0);
  await waitFor(() => count("renders") === 3);
  assert.equal(count("launches"), 3);
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, purpose: "quit" }));
  delete env.PUI_QUIT_REQUIRE_IDLE;
  assert.notEqual(await run("--quit"), 0, "a direct Quit must require idle by default");
  assert.equal((await fetch(url)).status, 200);
  assert.equal(windows[1].proc.exitCode, null);
  env.PUI_QUIT_REQUIRE_IDLE = "0";
  assert.equal(await run("--quit"), 0);
  delete env.PUI_QUIT_REQUIRE_IDLE;
  fs.unlinkSync(file("late-work"));
  assert.equal(await windows[1].finished, 0);
  assert.equal(fs.existsSync(file("live")), false);
  fs.unlinkSync(lock);
  const worker = spawnSync(process.execPath, ["-e", [
    'const child = require("node:child_process").spawn(process.argv[1], ["--restart"],',
    '  { detached: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });',
    'child.on("close", code => process.exit(code ?? 1));',
  ].join("\n"), exe], { cwd: dir, env, timeout: 30000, encoding: "utf8" });
  assert.equal(worker.status, 0, "restart from a stopped backend: " + worker.stderr);
  assert.equal((await fetch(url)).status, 200, "backend survives updater exit");
  assert.equal(count("launches"), 4);
  assert.equal(await run("--quit"), 0);
});
