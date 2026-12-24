// Compiled by the Windows .NET Framework C# 5 compiler. Endpoint comes from stack.json.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("PUI")]
[assembly: AssemblyProduct("PUI")]

static class Pui
{
    static readonly Uri Home = new Uri(Endpoint.Url);
    static readonly string Instance = @"Local\PUI-" + WindowsIdentity.GetCurrent().User.Value + "-" + Home.Port;
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

    static string Folder(string variable)
    {
        string value = Environment.GetEnvironmentVariable(variable);
        if (String.IsNullOrWhiteSpace(value) || !Path.IsPathRooted(value) || value.Contains("\""))
            throw new InvalidOperationException("Invalid " + variable + " path.");
        return Path.GetFullPath(value);
    }

    static void CheckLock(string action)
    {
        // Node's os.tmpdir() checks TEMP first, while Path.GetTempPath() prefers TMP.
        string path = Path.Combine(Environment.GetEnvironmentVariable("TEMP") ?? Path.GetTempPath(), "pui-update.lock");
        if (!File.Exists(path)) return;
        var state = Json.DeserializeObject(File.ReadAllText(path));
        var fields = state as Dictionary<string, object>;
        object pid = state, purpose = null;
        if (fields != null)
        {
            fields.TryGetValue("pid", out pid);
            fields.TryGetValue("purpose", out purpose);
        }
        if (!(pid is int) || (int)pid <= 0) throw new InvalidDataException("Invalid PUI update lock.");
        try { using (Process owner = Process.GetProcessById((int)pid)) if (owner.HasExited) return; }
        catch (ArgumentException) { return; } // Previous transaction died.
        if ((action == "--restart" || action == "--quit") && action == "--" + (purpose as string)) return;
        throw new InvalidOperationException("PUI is updating or restarting. Try again when it finishes.");
    }

    static HttpWebResponse Get(string path)
    {
        var request = (HttpWebRequest)WebRequest.Create(new Uri(Home, path));
        request.AllowAutoRedirect = false;
        request.Proxy = null;
        request.Timeout = request.ReadWriteTimeout = 3000;
        var response = (HttpWebResponse)request.GetResponse();
        if (response.StatusCode == HttpStatusCode.OK) return response;
        response.Close();
        throw new InvalidOperationException("Unexpected response from " + Home);
    }

    static bool Ready()
    {
        // Only start a new server if no one is listening. A different app can also return 200.
        try { using (Get("/")) {} }
        catch (WebException e)
        {
            if (e.Status == WebExceptionStatus.ConnectFailure) return false;
            throw;
        }
        using (var response = Get("/api/agent/running"))
        using (var reader = new StreamReader(response.GetResponseStream()))
        {
            var state = Json.DeserializeObject(reader.ReadToEnd()) as Dictionary<string, object>;
            object runs, children;
            if (state == null || !state.TryGetValue("runningSessionIds", out runs) || !(runs is object[])
                || !state.TryGetValue("subagentsActiveSessionIds", out children) || !(children is object[]))
                throw new InvalidOperationException("Cannot identify Pi Web at " + Home);
        }
        return true;
    }

    static ProcessStartInfo Hidden(string file, string arguments)
    {
        return new ProcessStartInfo(file, arguments) {
            WorkingDirectory = Folder("USERPROFILE"), UseShellExecute = false, CreateNoWindow = true
        };
    }

    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfo
    {
        public int size;
        public IntPtr reserved, desktop, title;
        public int x, y, width, height, cols, rows, fill, flags;
        public short show, reserved2;
        public IntPtr reserved3, stdin, stdout, stderr;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo
    {
        public IntPtr process, thread;
        public int pid, tid;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcess(string application, System.Text.StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string directory,
        ref StartupInfo startup, out ProcessInfo info);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")]
    static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    static void EnsureRunning()
    {
        if (Ready()) return;
        string shim = Path.Combine(Folder("APPDATA"), @"npm\pi-web.cmd");
        if (!File.Exists(shim)) throw new FileNotFoundException("Pi Web launcher missing: " + shim);
        // Process.Start in .NET Framework inherits the updater's pipe handles,
        // preventing its "close" event until the backend exits. Inherit none.
        var startup = new StartupInfo { size = Marshal.SizeOf(typeof(StartupInfo)) };
        var command = new System.Text.StringBuilder("cmd.exe /d /v:off /s /c \"\"%PUI_WEB_CMD%\" --no-open\"");
        ProcessInfo server;
        const uint CreateNoWindow = 0x08000000;
        Environment.SetEnvironmentVariable("PUI_WEB_CMD", shim);
        Environment.SetEnvironmentVariable("PI_WEB_SKIP_VERSION_CHECK", "1");
        Environment.SetEnvironmentVariable("PUI_REQUIRE_INSTALLED_IDENTITY", null);
        if (!CreateProcess(Path.Combine(Environment.SystemDirectory, "cmd.exe"), command, IntPtr.Zero, IntPtr.Zero,
            false, CreateNoWindow, IntPtr.Zero, Folder("USERPROFILE"), ref startup, out server))
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        CloseHandle(server.thread);
        try
        {
            var elapsed = Stopwatch.StartNew();
            while (elapsed.Elapsed.TotalSeconds < 60)
            {
                if (WaitForSingleObject(server.process, 300) != 258) throw new InvalidOperationException("Pi Web exited during startup.");
                if (Ready()) return;
            }
        }
        finally { CloseHandle(server.process); }
        throw new TimeoutException("Pi Web did not become ready at " + Home);
    }

    static string NodePath()
    {
        foreach (string entry in Environment.GetEnvironmentVariable("PATH").Split(';'))
        {
            string dir = entry.Trim().Trim('"');
            if (!Path.IsPathRooted(dir)) continue;
            string node = Path.Combine(dir, "node.exe");
            if (File.Exists(node)) return node;
        }
        throw new FileNotFoundException("Could not find node.exe on PATH.");
    }

    static void StopManaged(bool requireIdle = false)
    {
        // The installed updater owns process identification, including child exclusions.
        string updater = Path.Combine(Folder("USERPROFILE"), @".pi\agent\extensions\pui-update\updater.js");
        if (!File.Exists(updater)) throw new FileNotFoundException("Installed PUI updater is missing.");
        var info = Hidden(NodePath(), "\"" + updater + "\" stop-managed");
        info.EnvironmentVariables["PUI_REQUIRE_INSTALLED_IDENTITY"] = "1";
        info.EnvironmentVariables["PUI_QUIT_REQUIRE_IDLE"] = requireIdle ? "1" : "0";
        using (var worker = Process.Start(info))
        {
            // The updater times out the CIM process itself. Keep the mutex
            // until that process can no longer terminate the backend.
            worker.WaitForExit();
            if (worker.ExitCode != 0) throw new InvalidOperationException("Could not stop managed Pi Web.");
        }
    }

    static bool Acquire(Mutex mutex, int timeout)
    {
        try { return mutex.WaitOne(timeout); }
        catch (AbandonedMutexException) { return true; }
    }

    [STAThread]
    static int Main(string[] args)
    {
        string action = args.Length == 0 ? "" : args[0];
        try
        {
            if (args.Length > 1) return 64;
            if (action == "--check-runtime")
                return String.IsNullOrEmpty(CoreWebView2Environment.GetAvailableBrowserVersionString()) ? 1 : 0;
            using (var lifecycle = new Mutex(false, Instance + "-lifecycle"))
            using (var window = new Mutex(false, Instance + "-window"))
            using (var focus = new EventWaitHandle(false, EventResetMode.AutoReset, Instance + "-focus"))
            using (var close = new EventWaitHandle(false, EventResetMode.AutoReset, Instance + "-close"))
            using (var reload = new EventWaitHandle(false, EventResetMode.AutoReset, Instance + "-reload"))
            {
                if (!Acquire(lifecycle, 90000)) throw new TimeoutException("PUI is busy.");
                try
                {
                    if (action != "--ensure-update" && action != "--stop" && action != "--close-window")
                        CheckLock(action);
                    switch (action)
                    {
                        case "--stop": StopManaged(Environment.GetEnvironmentVariable("PUI_QUIT_REQUIRE_IDLE") == "1"); return 0;
                        case "--quit": StopManaged(Environment.GetEnvironmentVariable("PUI_QUIT_REQUIRE_IDLE") != "0"); goto case "--close-window";
                        case "--close-window":
                            close.Set();
                            if (!Acquire(window, 15000)) throw new TimeoutException("PUI did not close.");
                            window.ReleaseMutex();
                            return 0;
                        case "--restart":
                            StopManaged();
                            EnsureRunning();
                            reload.Set();
                            return 0;
                        case "--background":
                        case "--ensure-update":
                            EnsureRunning();
                            return 0;
                        case "":
                            EnsureRunning();
                            if (!Acquire(window, 0)) { focus.Set(); return 0; }
                            close.Reset();
                            reload.Reset();
                            break;
                        default: return 64;
                    }
                }
                finally { lifecycle.ReleaseMutex(); }
                try { return RunWindow(focus, close, reload); }
                finally { window.ReleaseMutex(); }
            }
        }
        catch (Exception e)
        {
            if (action == "") MessageBox.Show(e.Message, "Could not open PUI", MessageBoxButtons.OK, MessageBoxIcon.Error);
            else Console.Error.WriteLine(e.Message);
            return 1;
        }
    }

    static bool IsLocal(Uri uri)
    {
        return uri.Scheme == Home.Scheme && uri.Host == Home.Host && uri.Port == Home.Port;
    }

    static void OpenExternal(Uri uri)
    {
        if (uri.Scheme == "https" || uri.Scheme == "http")
            Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
    }

    sealed class DesktopWindow : Form
    {
        const int IDI_APPLICATION = 32512;
        const uint IMAGE_ICON = 1;
        const int WM_SETICON = 0x0080;
        const int ICON_SMALL = 0;
        const int ICON_BIG = 1;
        const int SM_CXSMICON = 49;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        static extern IntPtr GetModuleHandle(string moduleName);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr LoadImage(IntPtr hInst, IntPtr name, uint type, int cx, int cy, uint fuLoad);
        [DllImport("user32.dll")]
        static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")]
        static extern bool DestroyIcon(IntPtr hIcon);
        [DllImport("user32.dll")]
        static extern uint GetDpiForWindow(IntPtr window);
        [DllImport("user32.dll")]
        static extern int GetSystemMetrics(int nIndex);
        [DllImport("user32.dll")]
        static extern int GetSystemMetricsForDpi(int nIndex, uint dpi);

        [StructLayout(LayoutKind.Sequential)]
        struct Rect { public int Left, Top, Right, Bottom; }

        IntPtr _bigIcon;
        IntPtr _smallIcon;
        bool _applyingIcons;

        uint CurrentDpi()
        {
            try
            {
                uint dpi = GetDpiForWindow(Handle);
                if (dpi > 0) return dpi;
            }
            catch (EntryPointNotFoundException) { } // Windows 10 before version 1607
            using (var graphics = CreateGraphics()) return (uint)Math.Round(graphics.DpiX);
        }

        static int SmallIconSize(uint dpi)
        {
            int size;
            try { size = GetSystemMetricsForDpi(SM_CXSMICON, dpi); }
            catch (EntryPointNotFoundException) { size = GetSystemMetrics(SM_CXSMICON); }
            return size < 16 ? 16 : size;
        }

        void ApplyWindowIcons(uint dpi)
        {
            IntPtr module = GetModuleHandle(null);
            int bigSize = (int)Math.Round(24.0 * dpi / 96.0);
            if (bigSize < 16) bigSize = 16;
            int smallSize = SmallIconSize(dpi);

            _applyingIcons = true;
            try
            {
                IntPtr newBig = LoadImage(module, (IntPtr)IDI_APPLICATION, IMAGE_ICON, bigSize, bigSize, 0);
                if (newBig != IntPtr.Zero)
                {
                    SendMessage(Handle, WM_SETICON, (IntPtr)ICON_BIG, newBig);
                    if (_bigIcon != IntPtr.Zero) DestroyIcon(_bigIcon);
                    _bigIcon = newBig;
                }

                IntPtr newSmall = LoadImage(module, (IntPtr)IDI_APPLICATION, IMAGE_ICON, smallSize, smallSize, 0);
                if (newSmall != IntPtr.Zero)
                {
                    SendMessage(Handle, WM_SETICON, (IntPtr)ICON_SMALL, newSmall);
                    if (_smallIcon != IntPtr.Zero) DestroyIcon(_smallIcon);
                    _smallIcon = newSmall;
                }
            }
            finally { _applyingIcons = false; }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            ApplyWindowIcons(CurrentDpi());
        }

        protected override void OnLoad(EventArgs e)
        {
            // Preserve the original logical size on the monitor selected by CenterScreen.
            var area = Screen.FromControl(this).WorkingArea;
            double dpi = CurrentDpi();
            int width = Math.Min(area.Width, (int)Math.Round(1200 * dpi / 96));
            int height = Math.Min(area.Height, (int)Math.Round(850 * dpi / 96));
            SetBounds(area.Left + (area.Width - width) / 2, area.Top + (area.Height - height) / 2, width, height);
            base.OnLoad(e);
        }

        protected override void WndProc(ref Message m)
        {
            // Block WinForms' UpdateWindowIcon from overwriting our DPI-matched icons with DefaultIcon.
            if (m.Msg == WM_SETICON && !_applyingIcons)
            {
                m.Result = IntPtr.Zero;
                return;
            }
            // Apply Windows' suggested outer bounds. DockStyle.Fill tracks the new client area.
            const int WM_DPICHANGED = 0x02E0;
            if (m.Msg == WM_DPICHANGED)
            {
                var bounds = (Rect)m.GetLParam(typeof(Rect));
                Bounds = Rectangle.FromLTRB(bounds.Left, bounds.Top, bounds.Right, bounds.Bottom);
                uint dpi = (uint)(m.WParam.ToInt64() & 0xFFFF);
                if (dpi > 0) ApplyWindowIcons(dpi);
                m.Result = IntPtr.Zero;
                return;
            }
            base.WndProc(ref m);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing && IsHandleCreated)
            {
                _applyingIcons = true;
                try
                {
                    if (_bigIcon != IntPtr.Zero) SendMessage(Handle, WM_SETICON, (IntPtr)ICON_BIG, IntPtr.Zero);
                    if (_smallIcon != IntPtr.Zero) SendMessage(Handle, WM_SETICON, (IntPtr)ICON_SMALL, IntPtr.Zero);
                }
                finally { _applyingIcons = false; }
            }
            base.Dispose(disposing);
            if (_bigIcon != IntPtr.Zero)
            {
                DestroyIcon(_bigIcon);
                _bigIcon = IntPtr.Zero;
            }
            if (_smallIcon != IntPtr.Zero)
            {
                DestroyIcon(_smallIcon);
                _smallIcon = IntPtr.Zero;
            }
        }
    }

    static int RunWindow(EventWaitHandle focus, EventWaitHandle close, EventWaitHandle reload)
    {
        Application.EnableVisualStyles();
        int code = 0;
        using (var form = new DesktopWindow { Text = "PUI", StartPosition = FormStartPosition.CenterScreen })
        using (var view = new WebView2 { Dock = DockStyle.Fill })
        using (var events = new System.Windows.Forms.Timer { Interval = 200 })
        {
            form.Controls.Add(view);
            events.Tick += delegate {
                if (close.WaitOne(0)) { form.Close(); return; }
                if (focus.WaitOne(0))
                {
                    if (form.WindowState == FormWindowState.Minimized) form.WindowState = FormWindowState.Normal;
                    form.Activate();
                }
                if (view.CoreWebView2 != null && reload.WaitOne(0)) view.Reload();
            };
            form.Shown += async delegate {
                try
                {
                    string data = Path.Combine(Folder("LOCALAPPDATA"), @"PUI\WebView2");
                    var environment = await CoreWebView2Environment.CreateAsync(null, data);
                    if (form.IsDisposed) return;
                    await view.EnsureCoreWebView2Async(environment);
                    if (form.IsDisposed) return;
                    var web = view.CoreWebView2;
                    web.Settings.AreHostObjectsAllowed = false;
                    web.Settings.IsWebMessageEnabled = false;
                    web.NavigationStarting += (sender, e) => {
                        var target = new Uri(e.Uri);
                        if (IsLocal(target)) return;
                        e.Cancel = true;
                        if (e.IsUserInitiated) OpenExternal(target);
                    };
                    web.NewWindowRequested += (sender, e) => {
                        e.Handled = true;
                        if (!e.IsUserInitiated) return;
                        var target = new Uri(e.Uri);
                        if (IsLocal(target)) view.Source = target;
                        else OpenExternal(target);
                    };
                    web.WindowCloseRequested += delegate { form.Close(); };
                    view.Source = Home;
                }
                catch (Exception e)
                {
                    if (form.IsDisposed) return;
                    code = 1;
                    MessageBox.Show(form, e.Message, "Could not start WebView2", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    form.Close();
                }
            };
            events.Start();
            Application.Run(form);
        }
        return code;
    }
}
