# PUI on Windows

## Prerequisites

- Windows 10 or 11
- Node.js 22.19.0 or newer (`node --version`)
- npm, which is bundled with Node.js
- Git for Windows
- PowerShell 5.1 or later and the default Pi profile
- Both app modes require `Invoke-RestMethod`, `Invoke-WebRequest` and `Start-Process` to launch and check Pi Web. Full installs and updates also use `Get-CimInstance` and `Get-NetTCPConnection` to check for running processes and listeners.
- For Desktop, the WebView2 Runtime and .NET Framework 4.6.2 or later on x86 and x64, or 4.8.1 or later on ARM64. Local builds also use the .NET Framework C# compiler, .NET ZIP support and access to NuGet.

Full installs and updates check Node.js, npm and Git before changing packages. A missing required tool or an unsupported Node.js version stops setup in either mode. The full installer also checks npm registry access and warns if Chrome or `npx` is missing. Both are needed for Playwright automation in either mode.

**When PUI needs to build `PUI.exe`**, it checks the architecture and local Desktop prerequisites first. If any are missing or unsupported, PUI lists them in a warning and continues in Web mode. This applies to full installs, app reinstalls and updates, even with `-AppMode Desktop`. Once setup succeeds, updates keep Web mode until you [switch back to Desktop](#switch-or-repair-the-windows-app).

Full installs and updates prepare the app before stopping Pi Web or changing packages. Web mode and reuse of a verified matching Desktop build skip the Desktop prerequisite checks and SDK download. The existing app still needs working .NET and WebView2 runtimes to open its window.

Each new build downloads the WebView2 SDK (about 9.4 MB) from NuGet without an extra prompt. PUI verifies the SHA-256 checksum against [stack.json](../stack.json) before extracting the SDK. Download, checksum, compilation or runtime test failures stop setup.

## Install

From this repository in PowerShell:

```powershell
./install.ps1
```

The installer verifies prerequisites, backs up existing configuration, installs the exact versions in `stack.json`, merges PUI-owned configuration, applies branding and the update bridge, installs the PUI identity extension, configures Playwright MCP, and runs smoke checks.

Windows defaults to **Desktop** on first install and remembers the selected mode per user. To choose explicitly, run one of the following commands instead.

| PowerShell command | Result |
| --- | --- |
| `./install.ps1 -AppMode Desktop` | Request a WebView2 window and add PUI to Start when Desktop is available. |
| `./install.ps1 -AppMode Web` | Open Pi Web in the browser. To add a PWA, choose the browser's install-app action at `http://127.0.0.1:30141`. |

Add `-NoBrowser` to suppress the first window or page while keeping startup setup. Use `-NoPwa` to skip app integration, autostart setup and initial launch altogether. If Pi Web is running, `-NoPwa` still requires `Start-Process` and `Invoke-WebRequest` so the installer can restart and check the server after a failure. Start Pi Web manually with `pi-web`. Skipping setup does not record a Web preference.

## Switch or repair the Windows app

Use a checkout matching the installed release. The installer checks Node.js, the installed update extension, Pi Web launcher and bridge before preparing the replacement. If PUI switched to Web automatically, install the missing prerequisites listed in the warning and use the Desktop command below.

| PowerShell command | Result |
| --- | --- |
| `./install.ps1 -ReinstallApp -AppMode Desktop` | Switch to Desktop or force a fresh build, including when the executable is missing. |
| `./install.ps1 -ReinstallApp -AppMode Web` | Switch to Web or recreate its hidden Startup launcher. |

Omit `-AppMode` to reinstall the selected mode. You can add `-NoBrowser`. You cannot combine `-ReinstallApp` with `-NoPwa`. This replaces the app integration, including shortcuts and startup registration, and checks the server. It leaves Pi, Pi Web, installed packages, settings, sessions and authentication intact. Manage browser-installed PWAs in the browser.

## Open, close and quit

Both modes share Pi Web at `http://127.0.0.1:30141`. With autostart enabled, login starts the server silently. Desktop uses a Startup shortcut to `PUI.exe --background` and exits the launcher after startup. Web uses `pui-piweb.vbs`. Neither adds a tray process or service.

Open **PUI** from Start or run `%LOCALAPPDATA%\Programs\PUI\PUI.exe` from the Windows Run dialog. It starts the server if needed and opens or focuses one window. The window follows each monitor's display scale without changing page zoom. Restarting Chrome or Edge leaves the window open. The app keeps its own profile in `%LOCALAPPDATA%\PUI\WebView2`, separate from your browser cookies and extensions.

- Close the window with its title-bar button or Alt+F4 to keep work running.
- **Restart PUI** in the lower right warns before interrupting sessions, restarts the server and reconnects the UI.
- **Quit PUI** to its right stops the server for every client and closes the desktop window. If work is active, cancel the warning to keep running or confirm to interrupt it. Browser clients disconnect. To start again, open the Desktop app or run `./restart.ps1` from a separate PowerShell window and reopen the page. Quit leaves the next login's startup setting intact.

## Session collaboration

Both modes use Pi Web for session collaboration. The five tools—`session_list`, `session_get`, `session_send`, `session_start`, and `session_abort`—use the PUI-owned Pi Web 0.22.2 server patch and sidecar. Starts run in the background and queue a completion notification; stopped targets resume. Peer task input is attributed and untrusted, not user authority or approval. `session_get` returns `sessionLogPath`, the persisted JSONL session-log path, without reading the log into context. Model selectors may be exact or fuzzy; model and effort overrides are used only when explicitly requested, with effort rounded down to the nearest supported level. Unrestricted chaining or fan-out can grow without bound.

## Maintenance

**Upgrading to v1.5.0 defaults to Desktop when no mode is recorded.** The same [prerequisite checks and Web fallback](#prerequisites) apply. The v1.4.1 update screen gives no advance notice of the SDK download.

Normal updates keep autostart off if the Startup entry is missing or disabled in Windows. A full install without `-NoPwa` or an app reinstall recreates a missing entry. Windows can still block a registered entry, so check **Startup apps** after switching modes.

To stay in the browser or PWA and skip the build, run the full v1.5.0 installer with `./install.ps1 -AppMode Web` instead of starting the update. If you already upgraded, [switch to Web](#switch-or-repair-the-windows-app) with `./install.ps1 -ReinstallApp -AppMode Web`. Updates preserve that choice.

```powershell
./update.ps1
./doctor.ps1
./uninstall.ps1
./uninstall.ps1 -Full
```

Interactive installs and direct staged updates show the Web fallback warning or SDK download notice in the console. The regular `./update.ps1` command prints it after the stage finishes. For in-app updates, look in `%USERPROFILE%\.pi\agent\state\pui-update\last.log`. This log includes update and rollback output, with the latest status in `last-status.json` beside it.

Updates wait for managed work to become idle. Desktop updates reuse a verified matching build without downloading the SDK again. A changed desktop revision or damaged files trigger a rebuild. If a transaction fails after mutation, the worker attempts to restore the prior certified release, app and startup registration. If rollback fails, the updater reports `recovery-required`. If the installed update manifest is missing, the update command applies the local checkout as a bootstrap step. No certified rollback is available in that case. See [rollback and ownership](patches.md#windows-app-modes).

If work starts just before shutdown, the installer leaves it running and exits with code 75. An update can also defer at this point. Retry the deferred install or update when the work finishes. If Pi Web restarts during package changes, the updater waits for active work to finish before stopping it again.

If another tab clears the update result, **Reload PUI** lets you check the reported version. The version alone cannot confirm that verification succeeded.

Doctor checks installed identity, bridge, mode, startup registration and server health without writing. In Desktop mode it also verifies the app files, shortcuts and revision. If you just quit and autostart is enabled, start PUI again before checking health.

Uninstall removes verified app files and integration entries. It preserves modified shortcuts and the WebView2 profile. `-Full` also removes managed packages, Pi Web and standalone Pi. Both preserve user projects, sessions, authentication, skills and unrelated settings.

See the main [README](../README.md) for install options and the [patch reference](patches.md) for ownership details.
