# PUI on macOS

## Prerequisites

- macOS on Apple Silicon or Intel
- Node.js 22.19.0 or newer (`node --version`)
- npm, which is bundled with Node.js
- Git
- The default Pi profile (`~/.pi/agent`)
- `curl` for network and health checks
- Network access to the npm registry for packages and GitHub for release downloads
- For local Desktop builds, Swift and the macOS SDK from Xcode Command Line Tools, plus `codesign`

PUI checks the Desktop prerequisites only when it needs to build the app. Missing build tools or an unsupported architecture trigger a warning and switch the installation to **Web**, even if you explicitly request Desktop. Once setup succeeds, updates keep that choice. PUI ships prebuilt icons. Compilation, resource copying, signing and WebKit runtime check failures stop setup before package changes.

## Install

From this repository in a terminal:

```bash
./install.sh
```

The installer verifies prerequisites, backs up existing configuration, installs the exact versions in `stack.json`, merges PUI-owned configuration, applies branding and the update bridge, installs the PUI identity extension, configures Playwright MCP, and runs smoke checks.

The first installation defaults to **Desktop** and builds `~/Applications/PUI.app` locally. Subsequent installs use the saved mode. To choose a mode explicitly, run one of these commands.

| Command | Result |
| --- | --- |
| `./install.sh --app-mode Desktop` | Build or reuse the Mac app and open Pi Web in its own WebKit window. |
| `./install.sh --app-mode Web` | Skip the local build and open Pi Web in the browser. For a PWA, use Safari’s **Add to Dock** or the browser’s install-app action. |

Add `--no-browser` to suppress the first window or page. Use `--no-pwa` to skip app integration, login setup and initial launch. This leaves the mode preference unchanged. Start Pi Web manually with `pi-web` if needed.

## Switch or repair the Mac app

Use a checkout matching your installed release. If PUI automatically selected Web, install the missing build tools listed in the warning before requesting Desktop again.

| Command | Result |
| --- | --- |
| `./install.sh --reinstall-app --app-mode Desktop` | Switch to Desktop or force a fresh build. |
| `./install.sh --reinstall-app --app-mode Web` | Switch to the browser or restore Web integration. |

Omit `--app-mode` to reinstall the current mode. You can add `--no-browser`. You cannot combine `--reinstall-app` with `--no-pwa`. The installer verifies Node.js, the installed update extension, Pi Web launcher and bridge. It refreshes the app and login integration without reinstalling packages or changing Pi settings, sessions or authentication. Manage browser-installed PWAs in the browser.

## Open, close and quit

Both modes share Pi Web at `http://127.0.0.1:30141`. By default, the per-user LaunchAgent at `~/Library/LaunchAgents/com.pui.piweb.plist` starts Pi Web silently at login and restarts it after an unsuccessful exit. Root access is unnecessary.

Open `~/Applications/PUI.app` in Finder. It starts Pi Web if needed and opens or focuses a single window. Restarting Safari leaves the app open.

- Closing the window or pressing Command-Q in the Mac app leaves Pi Web and background work running.
- **Restart PUI** in the lower right warns before interrupting sessions, restarts the shared server and reconnects the UI.
- **Quit PUI** beside Restart stops the server for every client and closes the desktop window. If work is active, cancel to keep it running or confirm to interrupt it. Quit preserves the next login’s startup setting. To start again, reopen the app or run `bash ./restart.sh` in a separate terminal and reopen the page.

## Session collaboration

Both modes use Pi Web for session collaboration. The five tools—`session_list`, `session_get`, `session_send`, `session_start`, and `session_abort`—use the PUI-owned Pi Web 0.22.2 server patch and sidecar. Starts run in the background and queue a completion notification; stopped targets resume. Peer task input is attributed and untrusted, not user authority or approval. `session_get` returns `sessionLogPath`, the persisted JSONL session-log path, without reading the log into context. Model selectors may be exact or fuzzy; model and effort overrides are used only when explicitly requested, with effort rounded down to the nearest supported level. Unrestricted chaining or fan-out can grow without bound.

## Maintenance

Upgrading to v1.5.0 defaults to Desktop if no mode is recorded. The same [build checks and Web fallback](#prerequisites) apply. Updates preserve a saved Web choice. To skip the first build when migrating, run the full `./install.sh --app-mode Web` from this release.

When the published v1.5.0 updater upgrades Desktop, it installs the new logo on a white tile. The next update adds the adaptive Icon Composer version. To get it sooner, [reinstall the app](#switch-or-repair-the-mac-app) from a checkout matching the upgraded release.

Normal updates leave a missing LaunchAgent unregistered. A full install without `--no-pwa` or an app reinstall recreates a missing LaunchAgent. If macOS has disabled the job, PUI leaves it disabled and starts Pi Web separately when needed.

```bash
./update.sh
./doctor.sh
./uninstall.sh
./uninstall.sh --full
```

Update stage and rollback output is retained at `~/.pi/agent/state/pui-update/last.log` with the newest status at `~/.pi/agent/state/pui-update/last-status.json`.

Updates wait for managed work to become idle. If a change fails, the updater attempts to restore the previous certified release. If rollback fails, the updater reports `recovery-required`. If the installed update manifest is missing, the update command applies the local checkout as a bootstrap step. No certified rollback is available in that case. For app and LaunchAgent recovery, see [rollback and ownership](patches.md#macos-app-modes).

Doctor checks installed identity, the bridge, app mode, LaunchAgent and server health without writing. In Desktop mode it verifies the bundle and revision. If you just used Quit PUI, start the server before checking its health.

Uninstall removes intact PUI-owned app and login integration and preserves modified files. Add `--full` to remove managed packages, Pi Web and standalone Pi. Both options preserve projects, sessions, authentication, skills and unrelated settings.

See the main [README](../README.md) for install options and the [patch reference](patches.md) for ownership details.
