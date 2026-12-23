# Windows app modes

**Implementation specification** · PUI v1.5.0 · Baseline v1.4.1 (`44adfb6`)

On Windows, PUI opens in a locally built WebView2 window by default. Users can keep the browser or PWA experience by choosing Web mode. Both modes connect to the same Pi Web backend. Closing a window leaves ongoing work running. **Quit PUI** stops the backend for all connected clients.

## Installation and mode changes

| Windows command | Result |
| --- | --- |
| `./install.ps1` | Default to Desktop on a fresh installation. Honor a previously recorded choice. |
| `./install.ps1 -AppMode Desktop` | Select the native application. |
| `./install.ps1 -AppMode Web` | Use the existing browser setup and optional PWA installation. Skip native build prerequisites. |
| `./install.ps1 -ReinstallApp -AppMode Desktop` | Switch to Desktop or force a local rebuild. |
| `./install.ps1 -ReinstallApp -AppMode Web` | Switch to Web or recreate the browser integration. |

Require an existing PUI installation for `-ReinstallApp`. Replace only the app integration, including shortcuts and startup registration. Leave Pi, Pi Web, installed packages, settings, sessions and authentication intact. Leave browser-installed PWAs under the user's control. Preserve the existing `-NoBrowser` option to suppress the initial window and `-NoPwa` to skip app integration and autostart. See [macOS app modes](patches.md#macos-app-modes) for the Mac equivalent. Linux retains its browser and PWA workflow.

Record the resulting mode per user. On update, default legacy installations without a recorded mode to Desktop and respect disabled autostart. Preserve Web across updates whether chosen explicitly or through automatic fallback. A missing executable in Desktop mode calls for repair. Reject invalid state before changing the installation.

## Desktop build and reuse

Check Node.js, npm and Git for full installs and staged updates. For app-only reinstalls, check Node.js and verify the existing installation. Check the [required PowerShell commands](windows.md#prerequisites) for each operation. With `-NoPwa`, require launch and health commands for recovery only if Pi Web is running. Missing required tools stop the operation in either mode. Prepare the new app before stopping Pi Web, changing packages or replacing app integration.

Check local Desktop prerequisites only when a new executable is required. For a missing or unsupported architecture, .NET Framework, WebView2 Runtime, C# compiler or ZIP support, warn with the reasons and select Web. Apply this rule to default, recorded and explicit Desktop selections, including forced app reinstalls. Skip these checks and the SDK download for Web and verified matching builds. Reuse still requires working runtimes to open the window.

Build `%LOCALAPPDATA%\Programs\PUI\PUI.exe` from C# source with the local .NET Framework compiler. Use the installed WebView2 Runtime and verify the pinned SDK download before extracting the required assemblies, matching native loader and license. Use [PUI's icons](../assets/icons/) for the executable and Start menu shortcut. Keep persistent data in `%LOCALAPPDATA%\PUI\WebView2`, separate from personal browser cookies and extensions. Restarting Chrome or Edge must leave the PUI window open.

Track the desktop revision in [stack.json](../stack.json) separately from the release version in [package.json](../package.json). Reuse a verified matching build through backend updates. Bump the revision when the wrapper needs to change so users who skip releases still rebuild. Repair missing or damaged managed artifacts safely. Preserve unrelated files and report ownership conflicts. Build failures must identify the failed prerequisite or step and leave the previous working mode recoverable.

## Launch, restart and quit

Use the recorded mode for installation, Windows login, [restart.ps1](../restart.ps1), in-app actions, update and recovery. In Desktop mode route backend launches and restarts through the executable. In Web mode retain direct Pi Web startup and the existing hidden Startup launcher.

- **Logon.** When autostart is enabled, start Pi Web silently. The Desktop startup shortcut invokes the executable in the background. Exit the launcher once the backend is ready. Leave no resident wrapper, tray process or additional service.
- **Open.** Launching `PUI.exe` reuses a healthy backend or starts Pi Web silently and waits for readiness at the configured loopback endpoint. Open one window or focus the existing one. Concurrent launches must not duplicate servers. Report startup failures visibly.
- **Close.** The title-bar close button and Alt+F4 release the window and WebView2 resources. Leave Pi Web and background work running.
- **Restart PUI.** Restart Pi Web, verify readiness and reconnect the UI. Preserve the interruption warning. The restart script can also start a stopped backend in either mode.
- **Quit PUI.** Warn and require confirmation before interrupting active work. On cancellation, keep everything running. On confirmation, shut down the managed Pi Web process and its owned children, then close the native window. Browser clients lose their connection. Do not automatically restart or add a listener for recovery. To start again, open the native app or run `./restart.ps1`.

In both modes, place two icon buttons in the lower-right corner with **Restart PUI** on the left and **Quit PUI** on the right. Use the existing Restart dimensions, styling and hover behavior. Give Quit a cross icon. Provide matching tooltips and accessible names.

Serialize conflicting lifecycle actions. Preserve the installed bridge's identity checks. Verify ownership before stopping processes. Never terminate unrelated Node processes, standalone Pi or the update worker based on a port, process name or ancestry alone.

## Update, rollback and removal

Keep the existing idle checks and installed-version validation. Prevent ordinary launches from racing an update while it intentionally stops Pi Web. Validate backend and bridge health before reporting success.

The v1.4.1 updater can still roll back after [staged apply](../update.ps1) returns. It relies on the canonical `pui-piweb.vbs` launcher for recovery. Keep that path available until the outer transaction succeeds, then retire the owned legacy registration so only one launcher remains. A failed transition must restore the previous mode, startup registration, usable wrapper if present, and matching backend.

[Doctor](../doctor.ps1) checks the selected mode, startup registration and expected backend health without changing state. Check wrapper integrity and revision in Desktop mode. [Uninstall](../uninstall.ps1) removes verified PUI-owned app files and integration entries. Preserve changed shortcuts, user data and unrelated settings.

## Acceptance evidence

Use isolated Windows profiles, a test endpoint and controlled backend processes. Exercise the repository entry points without changing a live installation.

| Scenario | Required observation |
| --- | --- |
| Fresh Desktop and Web installations | Desktop builds locally and runs independently of Chrome. Web works without build tools. Startup and initial-window opt-outs still apply. |
| App-only switches in both directions | Only app integration changes. Subsequent updates honor the selected mode. |
| Legacy update and failed outer validation | Success respects disabled autostart and leaves only the selected launcher when enabled. Failure restores the legacy launcher and backend. |
| Ordinary update, skipped revision, damage and forced reinstall | Reuse skips build checks and downloads. A revision change, damage or forced Desktop reinstall requests a verified build. |
| Missing local Desktop prerequisites on a required build | Full install, app reinstall and update warn and persist Web, even for an explicit Desktop request. Switching back works once prerequisites are present. |
| Missing shared tools or failed SDK download, checksum, compilation or runtime test | Stop with an error before replacing the app or changing packages. |
| Login, concurrent launch, close and relaunch | Hidden login, one backend and at most one desktop window. Work survives closing the window. |
| Restart and Quit in both modes | Verify order, styling, cancellation, busy confirmation, shutdown, restart from stopped state and survival of unrelated processes. |
| Doctor, recovery and uninstall | Detect drift, recover the previous mode after failure and preserve user-modified entries. |

Run [repository verification](../AGENTS.md), including the complete Node suite, both script parser checks and isolated lifecycle checks.
