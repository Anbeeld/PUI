# PUI — Pi as a Modern Harness App

*/ˌpiː juː ˈaɪ/*

PUI turns the [vanilla Pi harness](https://github.com/earendil-works/pi) into a modern AI workspace for Windows, macOS or your browser, similar to Claude Code, Codex, or OpenCode. It adds a UI, web search, subagents, `/goal`, and more, all installed in one command.

Pi is a great harness, one of the most efficient on the market. But it's minimalistic by nature, so you don't get a desktop app experience out of the box. PUI solves this by composing open-source projects from the Pi ecosystem at setup time. It adds no resident PUI service and does not maintain a Pi fork.

[![Support my work!](https://anbeeld.com/images/support.jpg)](https://anbeeld.com/support)

## Features

- **Use Pi from a browser.** Pi Web provides the local GUI. PUI configures it at `http://127.0.0.1:30141` and can start it automatically for the current user. Each startup refreshes configured Pi provider catalogs before the server starts, with a 30-second limit; a failed refresh warns and continues with cached catalogs. Enabling `PI_OFFLINE` skips the network refresh.
- **Use the desktop app.** PUI builds a local app by default on [Windows](docs/windows.md) and [macOS](docs/macos.md). Its WebView2 or WebKit window stays open when you restart your browser. Choose Web mode to open Pi Web in your browser.
- **App-like use via PWA.** Open PUI in a browser and install it as a PWA to use it like an application. This requires user action, so the installer can't do it automatically.
- **Search the web without API keys.** Search the web through anonymous Exa and DuckDuckGo with `web_search`, and fetch content directly over HTTP with `fetch_content`.
- **Collaborate across Pi Web sessions.** The Pi Web-only `session_list`, `session_get`, `session_send`, `session_start`, and `session_abort` tools discover sessions, exchange attributed task input, start background work, resume stopped sessions, and abort caller-owned work. Sending to or starting another session requires an explicit user request.
- **Find models and set access policies.** Refresh provider catalogs beside **Filter models** in Pi Web without losing your filter. The `model_list` tool groups authenticated models by provider and returns each exact `provider/model-id`, context limits, capabilities, costs, and supported reasoning efforts. An optional fuzzy query can resolve names such as `gpt 6`. You can restrict tools and skills independently for each exact provider/model pair.
- **Parallelize work with subagents.** PUI routes code, Git, and PR inspection to *Explore*, external-source research to *Research*, and decided execution to *Worker*.
- **Work toward a goal.** Set a session objective with `/goal`. By default, the same model [reviews the evidence](docs/patches.md#goal-completion-review) before marking the goal complete. It can resume work or pause for your decision.
- **Recover details after compaction.** If compaction drops your last message, Pi Web adds its text to the model’s summary when it fits within 4,000 UTF-8 bytes. [`session_recall`](docs/patches.md#compaction-recall) can retrieve excerpts from the current branch.
- **Ask before guessing.** Let the model ask structured questions with typed choices and optional free-form answers.
- **Switch between subscription accounts.** Use multiple accounts across supported OAuth providers.
- **Track token usage.** View usage and limits for the active provider on the current account with `/usage`, and toggle Codex Fast mode with `/fast`.
- **Run commands in the background.** Check output or interact with running builds, tests and servers. In Pi Web, **■ Stop all background tasks** requests a graceful stop for running tasks in the current session only.
- **Search files and code.** Pi’s built-in tools find paths by glob, search contents with ripgrep and read selected lines.
- **Automate the browser with Playwright.** Pi connects to the Playwright MCP server at startup. Browser automation uses isolated headless Chrome.
- **Install and update as one profile.** PUI pins the component versions and checks for updates. See the [changelog](CHANGELOG.md) for release notes.

![PUI workspace in Pi Web](docs/screenshot.jpg)

## Requirements

- Windows 10 or 11, macOS, or Linux
- For Windows Desktop, the WebView2 Runtime and .NET Framework. Local builds also need the C# compiler and access to NuGet. See [Windows prerequisites](docs/windows.md#prerequisites).
- For macOS Desktop builds, Swift and the macOS SDK from Xcode Command Line Tools, plus `iconutil` and `codesign`. See [Mac prerequisites](docs/macos.md#prerequisites).
- Node.js 22.19.0 or newer (`node --version`)
- npm, which is bundled with Node.js
- The default Pi profile (`~/.pi/agent`). Install, update and uninstall stop before making changes if `PI_CODING_AGENT_DIR` points elsewhere. Doctor also rejects a different profile.
- Git
- `curl` on Linux and macOS
- Chrome for the configured Playwright MCP server
- systemd on Linux only when using the default autostart setup

PUI does not install Node.js, Git, or Chrome. By default, it starts Pi Web at login using a per-user Startup item on Windows, a LaunchAgent on macOS, or a systemd user service on Linux. The Windows Desktop launcher exits after starting Pi Web at login. The prerequisite check stops before setup if a required command is missing or Node.js is too old.

The background-tasks package includes `node-pty` prebuilt binaries for supported x64 and arm64 Windows, macOS, and Linux systems. If a compatible prebuild is unavailable, PUI attempts a source rebuild of `node-pty` using the local Python and C++ toolchain. It requests approval for that package alone and proceeds without approval only when npm reports `approve-scripts` as an unknown command.

## Install

Open a terminal in this repository, then run the platform entry point. Or ask your agent to do so.

Windows (PowerShell):

```powershell
./install.ps1
```

Windows defaults to Desktop on first install. To use a browser or PWA and skip the build, run `./install.ps1 -AppMode Web`. You can [switch or repair the Windows app](docs/windows.md#switch-or-repair-the-windows-app) later without reinstalling Pi.

When PUI needs to build `PUI.exe`, it checks the local Desktop prerequisites. If any are missing, PUI warns and saves Web mode, even with `-AppMode Desktop`. SDK download, verification, or build failures stop setup.

macOS or Linux:

```bash
./install.sh
```

On macOS, the first install builds `~/Applications/PUI.app`. Missing build prerequisites trigger a warning and save Web mode, even with `--app-mode Desktop`. Build, signing or runtime check failures stop setup. To skip the build, run `./install.sh --app-mode Web`. You can [switch or repair the Mac app](docs/macos.md#switch-or-repair-the-mac-app) later without reinstalling Pi. Linux uses the browser or PWA.

Before changing an existing JSON configuration file, the installer creates a timestamped backup. Invalid JSON stops setup safely. For JSON merges, unrelated settings are preserved and PUI manages only the fields and package entries described in [`stack.json`](stack.json).

### Options

| Option | Effect |
|---|---|
| `-AppMode` (Windows) / `--app-mode` (macOS) | Choose `Desktop` for a locally built app or `Web` for the browser. |
| `-ReinstallApp` (Windows) / `--reinstall-app` (macOS) | Rebuild or switch app integration for an existing installation of this release. Accepts the mode and window options. |
| `-NoPwa` / `--no-pwa` | Skip app integration and autostart setup. Start Pi Web manually with `pi-web`. Incompatible with `-ReinstallApp` or `--reinstall-app`. |
| `-NoBrowser` / `--no-browser` | Keep app integration and autostart setup but suppress the initial window or browser page. |
| `-KeylessRoute` / `--keyless-route` | Make PUI's keyless route primary when another primary search provider exists. The other provider remains configured after it. Without this option, the conflict stops installation for an explicit choice. |

## Restart, update, diagnose, and uninstall

PowerShell:

```powershell
./restart.ps1
./update.ps1
./doctor.ps1
./uninstall.ps1
```

macOS or Linux:

```bash
bash ./restart.sh
./update.sh
./doctor.sh
./uninstall.sh
```

- **Restart** starts or restarts Pi Web without installing packages, applying patches, or changing configuration or autostart registration. It uses the selected Windows app mode, macOS LaunchAgent, or Linux systemd user service. Without Unix autostart, it launches `pi-web --no-open` detached. It checks HTTP health before reporting success. Active sessions are interrupted, so finish work first and run it from a separate terminal, not a Pi Web session. The installed startup model refresh still runs normally.
- **Close or quit on Windows and macOS** — Closing the window leaves work running. **Restart PUI** and **Quit PUI** in the lower right affect all clients. Quit asks before interrupting active work and leaves Pi Web stopped. Reopen the desktop app or run `./restart.ps1` on Windows or `bash ./restart.sh` on macOS to bring it back.
- **Upgrading to v1.5.0 on Windows and macOS** — Updates default to Desktop when no mode is recorded, apply the same Web fallback when a build is needed and respect disabled autostart. Updates preserve Web mode whether you chose it or PUI switched automatically. See the [Windows](docs/windows.md) and [Mac](docs/macos.md) guides for recovery steps.
- **Upgrading to v1.4.1** — From the published v1.4.0 release, approve the update in Pi Web as usual. PUI automatically removes `pi-fff` and preserves its settings. No checkout is needed. See [other upgrade paths and recovery limits](docs/patches.md#native-mcp-upgrade) for adapter-based installations and local builds.
- **Update** runs the checkout's transaction worker. It waits for Pi Web sessions, subagents reported by the server and standalone managed Pi work to become idle, applies exact managed versions from the tagged release, validates the result, and restores the previous certified release after a post-mutation failure. Rollback snapshots include configuration changes made while waiting for idle. The updater checks the bridge's reported version before accepting recovery. Model-catalog data may still refresh independently. If an update aborts after stopping Pi Web, its exit path uses the selected Windows app mode, reloads the Unix service manager, or relaunches a manually started `pi-web` and waits for HTTP 200 before returning. Stage and rollback output is kept at `~/.pi/agent/state/pui-update/last.log` with the latest status at `last-status.json`, so a failure stays diagnosable after a reboot.
- **Doctor** checks the installed update-extension identity, exact managed composition, Pi Web bridge, configuration, autostart and health without changing the installation. On Windows and macOS it also checks the app mode. In Desktop mode it verifies the app revision, files and any Windows shortcuts. It verifies the web search and goal review patches and reports whether review is enabled for new goals. A missing or changed native Playwright entry, conflicting legacy configuration or disabled built-in MCP fails the check.
- **Uninstall** removes the intact PUI update extension, the exact managed native Playwright entry and the owned Pi Web bridge. It restores original Pi Web assets and reverses verified patches to goals, background tasks, web access and subagents. It preserves modified or unrecognized autostart files with a warning. On Windows it removes verified app files and shortcuts but preserves modified shortcuts and the WebView2 profile. On macOS it removes a verified PUI.app and preserves a modified bundle. Add `-Full` / `--full` to also remove managed packages, Pi Web, and standalone Pi. User projects, sessions, authentication, skills, and unrelated settings are preserved. A browser-installed PWA must be removed manually from the browser's app or shortcut settings.

Platform details are in [Windows](docs/windows.md), [macOS](docs/macos.md), and [Linux](docs/linux.md). The [component reference](docs/components.md) lists upstream components and repository structure; the [patch reference](docs/patches.md) documents managed files and ownership boundaries.

## Components

PUI is a setup and composition layer built on the work of other open-source projects. Its runtime capabilities come from the maintainers and contributors of the projects below. Thank you to everyone who builds, documents, reviews, and maintains them.

| Upstream project | Role in PUI |
|---|---|
| [`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi) 1.10.0 | Base Pi agent runtime used by the CLI and Pi Web |
| [`@agegr/pi-web`](https://github.com/agegr/pi-web) 0.22.2 | Local browser GUI and PWA entry point |
| [`@gotgenes/pi-subagents`](https://github.com/gotgenes/pi-packages) 27.0.0 | In-process subagent extension |
| PUI session communication | Pi Web-only `session_list`, `session_get`, `session_send`, `session_start`, and `session_abort` tools backed by the PUI-owned session broker |
| PUI compaction recall | Pi Web-only `session_recall` retrieves excerpts from the current session’s compacted history |
| PUI model catalog | `model_list` discovery plus the shared exact-then-fuzzy resolver used by PUI model consumers |
| PUI model policy | Provider-grouped, exact-model capability policy supporting per-model `tools` and `skills` allowlists or denylists |
| [`pi-web-access`](https://github.com/nicobailon/pi-web-access) 0.48.0 | Web search and direct HTTP fetching |
| [`@playwright/mcp`](https://github.com/microsoft/playwright-mcp) 0.0.87 | Isolated headless Chrome through Pi built-in MCP |
| [`@narumitw/pi-goal`](https://github.com/narumiruna/pi-extensions/tree/main/packages/pi-goal) 0.58.2 | Session-scoped goal mode |
| [`@narumitw/pi-accounts`](https://github.com/narumiruna/pi-extensions/tree/main/packages/pi-accounts) 0.54.13 | Named subscription OAuth account switching |
| [`@narumitw/pi-usage`](https://github.com/narumiruna/pi-extensions/tree/main/packages/pi-usage) 0.71.3 | Provider usage and limits, and Codex Fast mode |
| [`@juicesharp/rpiv-ask-user-question`](https://github.com/juicesharp/rpiv-mono/tree/main/packages/rpiv-ask-user-question) 2.16.0 | Structured questions and typed user choices |
| [`@99percentpeople/pi-background-tasks`](https://github.com/99percentpeople/pi-extensions/tree/master/extensions/background-tasks) 2.2.0 | Background pipe/PTY tasks with attachable output; native `node-pty` dependency |

Please see each upstream repository for its license, contribution history, and project-specific terms.

## Patches

PUI owns the configuration and targeted patches that make its upstream components work as one reproducible application without a Pi fork. See the [patch reference](docs/patches.md) for exact files and ownership boundaries.

### Managed configuration

Each release pins its managed composition in [`stack.json`](stack.json). PUI structurally merges its owned values into most configuration files below. The reasoning-summary and session-title files are create-only: PUI writes defaults only when a file is missing and otherwise preserves a valid file byte-for-byte. The [patch reference](docs/patches.md) documents each lifecycle contract.

| File | PUI-owned fields |
|---|---|
| `~/.pi/agent/settings.json` | `defaultTools`, managed package entries, and explicitly retired package entries |
| [Effective `web-search.json`](docs/patches.md#web-access) | Install configures `searchRouting`, `fetchRouting`, and `workflow`. Updates preserve routing. |
| `~/.pi/agent/mcp.json` | complete `mcpServers.playwright` entry with isolated Chrome, deferred exposure and six direct tools |
| `~/.pi/agent/pi-goal.json` | `continuationLimits.automaticTurns` and `continuationLimits.noProgressTurns` |
| `~/.config/rpiv-ask-user-question/config.json` | the `guidance.description`, `guidance.promptSnippet`, and `guidance.promptGuidelines` leaves |
| `~/.config/pui/subagents.json` | `modelMappings` plus the `_pui.defaultMappings` reconciliation metadata |
| `~/.config/pui/reasoning-summaries.json` | Optional per-model `auto`, `concise`, `detailed`, or `none` overrides. New files leave provider defaults intact. [Removing earlier GPT-5.6 overrides](docs/patches.md#reasoning-summary-defaults) |
| `~/.config/pui/session-titles.json` | Create-only ordered exact-or-fuzzy title-model selectors; the active session model is always the final fallback |
| `~/.config/pui/model-policy.json` | Optional policies by provider and exact model. Each model can define one `allow` or `deny` list for `tools` and another for `skills`. A missing file leaves both unrestricted. |
| `~/.pi/agent/npm/package.json` | the exact `node-pty` lifecycle-script approval when a rebuild is required and npm supports approval |

When app integration is enabled, PUI also installs one per-user Pi Web autostart entry (Startup shortcut for Windows Desktop, hidden launcher for Windows Web, LaunchAgent on macOS, or systemd user service on Linux). In-place patches to installed package and Pi Web files are listed under **Code, build, and compatibility changes** below.

### Code, build, and compatibility changes

| Target | Why PUI changes it | PUI-owned change |
|---|---|---|
| [Native MCP migration](docs/patches.md#native-mcp-upgrade) | Pi 1.10.0 includes MCP. | Retires `pi-mcp-adapter` and migrates only the exact PUI Playwright entry from `~/.config/mcp/mcp.json`. Pi connects at startup. Other shared servers require user migration. |
| [Goal completion review](docs/patches.md#goal-completion-review) | An agent can overlook unfinished work when it calls `goal_complete`. | The same model checks the evidence in an extra turn before the goal closes. Automatic session naming leaves the review intact. Review counts toward the goal budget. The optional final report can cost extra outside it. In `~/.pi/agent/pi-goal.json`, set `completionReview.enabled` to `false` to skip review for new goals or `completionSummary.enabled` to `false` to skip the report. Run `/reload` after edits. |
| `@gotgenes/pi-subagents` | Subagents should create substantial concurrency without outsourcing or duplicating the main critical path. | Defines background-default `Explore`, `Research`, and `Worker` with tool lists labeled as defaults before model policy filtering. The parent answers `ask_parent` questions by resuming the child. Children can send progress through `notify_parent` when enabled. Explore can use `bash` when allowed for read-only code/Git/PR investigation (not a sandbox). PUI delegates only distinct scoped deliverables when main has immediate non-overlapping work or at least two agents can run concurrently; names child-owned and excluded files, sources, and actions plus reserved main work; requires one owner per evidence question, main work before waiting, and parent revalidation only after collection; keeps sequential work, choices, verdicts, and sole-critical-path follow-ups in main; requires evidence for requested coverage, including relevant audit tests, and treats missing handoff fields, stopped, limit-steered, missing-coverage, and residual-work results as incomplete; propagates provider errors with partial output instead of false completion and rejects empty final results; preflights tools and readable inputs; preserves authority/project instructions and one skill catalog; fails closed on unknown types; applies inherited reasoning and provider-independent `gpt-*-astra`, `gpt-*-sol`, and `gpt-*-terra` → `gpt-*-luna` version mappings, selecting the highest available numeric version with custom exact/fuzzy mappings and explicit invocation overrides taking precedence for unlocked fields; activates deferred Research web tools only when the parent registry includes `web_enable`, respecting `toolActivation: "none"` and subsequent model policy; bounds background capacity; delivers completions at the next parent turn, and projects a runtime-generated current-session ledger into model context so compaction cannot lose subagent IDs, statuses, collection state, reconciliation state, or next actions; and exposes `abort_subagent` for stopping one running or queued agent by retained ID. |
| [Tool call ordering](docs/patches.md#tool-call-ordering) | A shell command or read can see stale files if it starts before an earlier edit finishes. | Pi runs the entire batch in order when it includes a built-in `write`, `edit`, `bash` or `powershell` call. Read-only batches can still run in parallel. |
| Pi file tools and Windows Python | Broad searches waste context and Windows pipes may use a legacy encoding. | The skill loader updates four stock tool snippets and defaults Python I/O to UTF-8 on Windows when neither Python encoding variable is set. |
| `pi-web-access` | Concurrent search batches can exhaust a provider’s quota. | Each loaded extension module runs one search at a time per provider and applies a 10-second quota cooldown. Gemini API and browser searches share a queue but have separate cooldowns. |
| Repository skills | Teams may keep skills in directories used by other coding tools. | Extends Pi’s trust check and project discovery in Pi Web and the CLI. [Skill discovery](#skill-discovery) uses Pi’s existing catalog and settings. |
| PUI skill loader | Skill descriptions alone do not reliably cause every model to read applicable instructions before acting. | Installs a lightweight `load_skill` tool that loads an exact listed skill on demand, exposes only its direct Markdown reference filenames, and returns one or more selected references together with their parent skill when needed. Its constant base-system-prompt guidelines direct skill loading at task start and material phase changes, including matching parts of mixed tasks. They direct the model to batch needed references, reuse loaded content across tools and reserve fresh file reads for editing or verification. The request hook shows the compact catalog while the tool is active and preserves Pi's normal guidance when inactive. |
| `@99percentpeople/pi-background-tasks` | Overlapping guidance obscures tool selection, module-global runtime state leaks across cached extension instances, and Pi Web otherwise evicts sessions that still own background tasks. | Shows **■ Stop all background tasks** beside the counts in Pi Web while the current session has running tasks. Hides the unsupported expansion hint. Flags failed `bg_kill` requests as errors, reserves immediate waits for results needed now, isolates mutable runtime state per extension instance, publishes session-scoped running-task activity for Pi Web's idle gate, and makes each PTY task's native teardown single-shot. |
| `node-pty` | PTY tasks fail when the packaged native binding cannot load, and repeated Windows ConPTY teardown can corrupt the host Node process. | Verifies the binding and, when needed, requests lifecycle approval where supported and rebuilds it. The background-tasks compatibility patch prevents more than one native close per PTY task. |
| Responses reasoning summaries | Safe summary text should be generated at a user-selected detail level and remain readable without exposing raw reasoning or encrypted replay data. | Installs a request hook that applies exact provider/model overrides before bare model IDs for the three Responses adapters, leaves unmatched models unchanged, treats `none` as omission, and never creates reasoning when it is off. The display patch trusts the parser-owned transient marker only in explicitly live projections, requires validated `summary_text` signatures elsewhere, renders entirely bold summaries as italics, returns stored provider thinking for non-Responses blocks in Pi Web's on-demand thinking route while untrusted Responses blocks stay empty, leaves stored messages unchanged, and transactionally rewinds failed cross-runtime snapshot restoration. |
| Automatic session titles | New sessions should receive useful compact names without delaying their main work or recreating a full agent. | Skips custom-message starts and starts a detached title request from the first expanded user prompt, tries at most four configured exact-or-fuzzy model selectors in order with two provider retries, falls back to the active session model, requests no reasoning when supported, otherwise selects the model's lightest advertised reasoning level, and uses a 1,024-token ceiling plus a direct-prohibition prompt that requires the result inside strict `<pui-session-title>` markers. Only the final non-nested marked value is considered; prose outside the marker is ignored. The request remains one short JSON-framed user message with no system prompt or tools; input is capped at 600 Unicode code points; malformed multi-line, over-12-word, or over-80-code-point title output is rejected rather than truncated; generation cancels with the run, and any explicit or concurrent manual name—including a Pi Web sidebar rename—wins. |
| Pi Web goal-command display | Internal goal instructions can fill a user bubble. | Shows recognized starts, edits and resumes as concise commands in live and reopened chats. Hides recognized automatic continuations from older sessions. Preserves ordinary follow-ups, stored messages and model context. |
| Pi Web subagent notifications | Completion payloads should appear live without occupying transcript space until requested. | Reconciles persisted custom prompts on extension-started streaming reconnects, disarms that reload when a replayed user-message start identifies an ordinary UI run, and collapses `subagent-notification` cards to one tool-like row whose full accessible header toggles expansion; expanded content restores Copy and Details without changing other custom messages. |
| Pi #8782 | Pi now handles between-turn compaction, but virtual routing can miss steering queued during compaction. | Checks for late steering on the virtual route in Pi Web. Direct models and standalone Pi retain native compaction. |
| Pi Web presentation | The app needs PUI identity and icons, while upstream's footer doubles a border, its tool-call headers hide reference arguments, and the current session ID is buried in session details. | Shows `PUI` with a smaller `v<version>` above the Pi Web and Pi versions on the new-session screen, applies branding and browser/PWA icons, versions affected caches, removes the duplicate footer border, shows `skill: references` in tool-call headers for reference loads, and adds a fixed-width ID-card **Copy ID** control immediately before **Full history**. Successful copies show **Copied!** for three seconds without resizing the toolbar. Peer task messages use the same compact typography as compaction and legacy `Goal complete` cards, and their JSON-encoded message body is decoded only for display so source line breaks render correctly. |
| Unix lifecycle scripts | Mounted Windows worktrees need directly runnable shell entry points under WSL and other Linux environments. | Keeps `install.sh`, `update.sh`, `uninstall.sh`, and `doctor.sh` on LF line endings through repository attributes and regression checks. |
| [Windows app modes](docs/patches.md#windows-app-modes) | Users can share one Pi Web server across a desktop window and browser clients. | Reuses a verified matching WebView2 host with per-monitor DPI scaling. When a build is required, stages it up front or switches to Web if local prerequisites are missing. Full installs and updates recheck activity before stopping Pi Web. App-only repairs reuse a healthy server. PUI recovers interrupted app changes from verified snapshots. Verifies managed files and shortcuts, preserves the WebView2 profile and keeps legacy startup available through rollback. |
| [macOS app modes](docs/patches.md#macos-app-modes) | Desktop and browser clients share a single Pi Web backend. | Builds and signs a Swift WebKit app locally with the Safari PWA’s rounded-square icon, reuses a verified build and falls back to Web if build tools are missing. Both modes respect disabled LaunchAgents and recover interrupted app changes. Uninstall preserves bundles with extra directories or a non-executable launcher. |
| [Pi Web updates](docs/patches.md#pi-web-update-and-restart-controls) | Pi Web's updater cannot safely update PUI's exact multi-package composition. | Supports the published v1.4.0 updater while excluding retired FFF from the active installation. Adds PUI's update route, card, restart control, Windows and macOS quit control, bridge, and inert identity extension. Update-integration changes are transactional and installed updater files are hash-verified before code loads. Windows restart workers use the selected app mode and verify recovery over HTTP. The requesting tab tolerates another tab consuming the one-shot completion status. Mac clients acknowledge completed upgrades by transaction ID and show the Bash restart command after Quit. Windows and Mac tabs that see the target version after the update status disappears re-enable Restart and Quit and offer Reload PUI. Completed restart status cannot suppress later discovery. When no mode is recorded, Windows and macOS update scripts announce the switch to Desktop and print Web mode commands before building the app. Approved updates validate and roll back on failure. |
| [Pi Web compaction recall](docs/patches.md#compaction-recall) | Summaries can lose exact values and user wording. | The session extension restores omitted user text within budget, respects edits and deletions, and never substitutes older text for image-only input. `session_recall` retrieves limited excerpts from the active branch. |
| Pi Web session communication, activity and MCP preparation | Pi Web sessions need explicit, attributable collaboration without treating peer task input as user authority, and its idle gate must not shut down a session that still owns running background tasks. | Goal starts, edits and resumes use the same bounded MCP wait as ordinary prompts so connected tools can be available from the first turn. Installs five Pi Web-only tools—`session_list`, `session_get`, `session_send`, `session_start`, and `session_abort`—through the PUI-owned server patch and sidecar, and extends the same exact-version server patch so session activity includes the owning background-task registry entry. `session_send` and `session_start` are used only after an explicit request from the current user, never merely because another session is available or work could be parallelized. Starts run in the background and queue a completion notification; stopped sessions resume. Model selectors are exact or fuzzy, and model/effort overrides are sent only when explicitly requested; effort falls to the nearest lower supported level. |
| [Pi Web model picker refresh](docs/patches.md#pi-web-model-picker-refresh) | Providers can add or remove models while Pi Web is running. | Adds a refresh button beside the chat model filter. The list stays visible while Pi Web refreshes provider catalogs and updates the results in place. |
| Pi Web startup model refresh | A restarted web server should load current configured provider catalogs rather than keep stale model data. | Patches `bin/pi-web.js` to run the owned `pui-model-refresh.cjs` before Next.js starts on manual launches, autostart, and the Restart button. Refresh is bounded to 30 seconds; failure warns and continues with cached catalogs. `--help` does not refresh, enabled `PI_OFFLINE` skips network refresh, and terminal Pi is unchanged. An existing `models-store.json` receives a timestamped backup before refresh; `settings.json` and `models.json` are not edited. |
| PUI model catalog | Models need an exact installed identifier before passing an override to session or subagent tools. | Installs `model_list` and a versioned in-process resolver shared by model discovery, session titles, session communication, and subagents. Exact `provider/model-id` references win, ambiguous bare IDs and tied fuzzy winners are rejected for selection, stable aliases are preferred over dated variants, the newest dated variant wins when no alias exists, and reasoning-effort metadata follows Pi's model support rules. `model_list` reads Pi's authenticated availability snapshot and returns all ranked fuzzy matches with identity, API, context and output limits, capabilities, costs, pricing tiers, and supported effort names. |
| PUI model policy | Different models may require different capability boundaries. | Installs a generic provider-grouped model-policy extension. Each exact-model entry controls `tools`, `skills`, or both with one `allow` or `deny` list per capability. It removes prohibited tools and their tool-owned prompt metadata from subsequent model requests, rechecks restrictions after native MCP activation and tool results, filters replayed tool declarations and the legacy fallback guideline for denied `read`, blocks prohibited tool and `load_skill` calls at execution time (including deferred and nested calls), and strips prohibited skills from prompt catalogs. Invalid policy disables tool execution and hides skills until corrected; unrelated prompt text that mentions a tool or skill is not rewritten. |

JSON changes use timestamped backups and preserve unrelated settings. The reasoning-summary and session-title files are never removed on uninstall and are never rewritten once valid. The optional model-policy file is likewise preserved when present; PUI neither creates it nor treats its absence as a failure. Version-anchored patches verify upstream shape after install and update; patch-specific backups and manifests expose drift and preserve user changes during rollback or uninstall. PUI-named autostart files are likewise removed only while their complete canonical content still matches.

## Skill discovery

In a trusted Git repository, put a skill in a file such as `.claude/skills/review/SKILL.md`. Pi Web and the CLI look for `.claude/skills`, `.github/skills`, `.gemini/skills` and `.codex/skills` from the working directory up to the Git root. Pi’s native `.pi/skills` and `.agents/skills` discovery still works. Use `/reload` after adding skills. The `load_skill` tool uses Pi’s catalog.

To opt into personal skills, add paths to the existing `skills` array in Pi settings. Keep any other entries. For example, to use personal Codex skills everywhere, add this field in `~/.pi/agent/settings.json`.

```json
{ "skills": ["~/.codex/skills"] }
```

To add personal Claude skills only for a trusted project, use `.pi/settings.json` in that working directory.

```json
{ "skills": ["~/.claude/skills"] }
```

The project list adds to the global list. With both examples, this project gets both directories. Relative project paths resolve from `.pi/`. A committed setting with `~/` refers to each user’s own home. See [precedence and trust](docs/patches.md#repository-skills).

## License

PUI is released under the [MIT License](LICENSE). Upstream components retain their own licenses.

## Looking for skills to add into PUI?

- [AGENTS.md: Evidence, Parallelization, Validation](https://github.com/Anbeeld/AGENTS.md)
- [WRITING.md: AI Writing Rules](https://github.com/Anbeeld/WRITING.md)
- [PROMPTING.md: AI Instruction Designer](https://github.com/Anbeeld/PROMPTING.md)
- [RESUME.md: AI Resume/CV Rules](https://github.com/Anbeeld/RESUME.md)

[![Support my work!](https://anbeeld.com/images/support.jpg)](https://anbeeld.com/support)
