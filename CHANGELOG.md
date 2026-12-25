# Changelog

## v1.5.4

- Replaced three built-in subagents with two. `Worker` runs scoped local commands and edits files. `Explorer` uses `bash` for read-only local, Git, and PR inspection and can research web sources. It activates deferred web tools only when the parent registers `web_enable`.
- Simplified both prompts to describe capabilities and limits. The caller’s prompt specifies the task, such as inspection, research, checks, review, or implementation.
- Retired the built-in `Explore` and `Research` names without aliases. Unknown types fail closed, and custom profiles remain supported.
- Updated the subagents policy patch to revision 22 with upgrade and restore support for verified revision 21 installations.
- Removed the shipped `gpt-*-astra`, `gpt-*-sol`, and `gpt-*-terra` mappings to `gpt-*-luna` so subagents inherit the parent model by default. Updates retire untouched defaults and preserve user-configured mappings.

## v1.5.3

- Redesigned the in-app update controls with a leftmost bottom-right update button that shows a checking spinner, brief up-to-date confirmation, and blue update-available state, paired with slim hover and persistent (`×`) tooltips, hourly background update checks, and matched crisp 16×16 icons across the update, restart, and quit buttons.
- Replaced the bottom-right update card with a centered update modal over a dimmed non-interactive backdrop that displays 4-stage update progress (`preparing`, `waiting`, `installing`, `verifying`) and terminal outcomes.
- Added race-safe pre-mutation update cancellation (`POST /api/app-update` with `{ action: "cancel" }`) enabled during `preparing` and `waiting` and disabled once `installing` begins.

## v1.5.2

- Fixed a Windows self-update deadlock where detached rollback-guard processes inherited `spawnSync` pipe write handles and caused staged script runs to hang indefinitely. `runScript` now captures output through a temporary file in `os.tmpdir()` instead of pipes.
- Fixed an outer-transaction rollback-guard filename collision in `pui-session-communication-patch`, which previously shared `pui-session-communication-guard.json` with the session-communication extension. Hardened the patch guard with a grace period, explicit owner cleanup, `status.result` checks, and `guard-status-mismatch` handling.
- Hardened updater status, lifecycle, and bridge behavior: `writeStatus` now writes atomically via temp-file rename; `applyTarget` and `reapplyLocal` publish an initial `preparing` status and record `aborted` on early failure; `apply` and `manual` CLI commands return a non-zero exit code when an update fails or rolls back; `spawnDetached` handles child errors and missing PIDs; `restart` and `quit` publish failed status on lock errors; Linux now enforces the same cross-origin mutation checks, identity validation, and concurrency guards in the Pi Web update bridge; and update-start error banners include a close button.
- Tightened Pi Web integration verification to check the injected `<script>` tag and route replacement content alongside manifest hashes.
- Fixed Windows and macOS app-mode liveness checks to treat `EPERM` from `process.kill(pid, 0)` as a running process instead of throwing. On Windows, app-mode rollback now closes a running `PUI.exe` before restoring Desktop binaries.
- Fixed rollback ordering in `update.ps1` and `update.sh` so rollback snapshots remain intact until Desktop app-mode commit succeeds, and interrupted-update Pi Web recovery reports failure accurately.

## v1.5.1

- Unified PUI’s [icon artwork](docs/patches.md#icon-artwork) into a single 4×4 block `π` source (`assets/icons/logo.json` in emerald `#44A579`, coral `#E48A7A`, and yellow `#EAB65D`). `lib/generate-icons.js` now generates and verifies all web, PWA, Apple touch, and maskable PNGs (including `maskable-1024.png`) as well as the macOS Icon Composer vector (`PUI.svg`), replacing the old recoloring script.
- Bumped `ICON_VERSION` to `"4"` and fixed icon reapply and uninstall behavior. PUI no longer writes `.pui-original` backups for PUI-created icons, so reapply updates them cleanly in place and uninstall removes them cleanly instead of restoring stale older PUI icons. Reapplying icons onto an already-patched Pi Web build now also updates the favicon cache-busting query string on both `image/x-icon` and `image/png` links so browsers load the updated favicons.
- Windows Desktop (`desktop.revision` `7`) embeds an 8-frame `PUI.ico` (16–256 px, including 36 px) with transparent optical padding on larger frames, updates window icons cleanly across DPI changes, and sets application metadata so Task Manager displays `PUI`.
- macOS Desktop (`desktop.macRevision` `11`) now ships prebuilt adaptive Icon Composer (`Assets.car`) and fallback (`PUI.icns`) icon assets, removes `iconutil` and the `swift` interpreter from runtime build prerequisites (requiring `swiftc`, `codesign`, and the macOS SDK), and tracks macOS and Windows Desktop revisions independently so updates on one platform no longer force rebuilds on the other. macOS users upgrading through the published v1.5.0 updater receive the white-tile fallback icon (`PUI.icns`) first; the adaptive Icon Composer icon is added on the next update, or sooner by running `./install.sh --reinstall-app`.

## v1.5.0

- PUI now builds a native app locally on [Windows](docs/windows.md) with WebView2 and on [macOS](docs/macos.md) with Swift and WebKit. The app stays open across browser restarts. On Windows it has its own WebView2 profile and adapts to each monitor’s display scale.
- New installs on Windows and macOS default to Desktop. Upgrades automatically switch to Desktop when no mode is saved. The update log explains the switch and the Web mode option.
- Installs and updates reuse a verified matching app. Each new Windows build automatically downloads and verifies the WebView2 SDK (about 9.4 MB) from NuGet.
- If a build is needed and local Desktop prerequisites are missing or unsupported, PUI warns and saves Web mode for future updates. Download, build, signing or verification errors stop setup.
- PUI can switch between Desktop and Web or repair the app and login settings without reinstalling Pi or changing packages, Pi settings or sessions.
- Desktop and browser clients share one Pi Web server. Autostart launches it silently at login, and upgrades preserve disabled autostart. Opening the app starts the server if needed and opens or focuses a single window.
- Closing either desktop window leaves work running, as does Command-Q on macOS. On Windows and macOS, **Quit PUI** asks before interrupting active work, stops the server for all clients and closes the desktop window.
- Windows restarts now use the saved app mode. On macOS, PUI can start and restart Pi Web even when login startup is disabled. Restart checks server health before reporting success.
- Windows and macOS verify which process owns the Pi Web port before shutdown. Installs and updates defer shutdown if new work starts. PUI can recover interrupted changes to the app and login settings without overwriting conflicting edits.
- Pi Web shows the installed PUI version in the new-session heading and blocks cross-origin browser requests to update, restart or quit PUI.
- On Windows and macOS, if another tab clears the update result, tabs that detect the target version restore Restart and Quit and offer **Reload PUI** without claiming the update succeeded.
- Doctor checks the saved mode, login settings, desktop app files and revision, and Windows shortcuts. Uninstall removes verified app and login files while preserving modified shortcuts, modified Mac apps and the Windows WebView2 profile.
- Pi now [runs tool calls in order](docs/patches.md#tool-call-ordering) when a response uses the built-in `write`, `edit`, `bash` or `powershell` tool. This keeps tests from starting before an earlier edit finishes. Independent reads can still run in parallel.

## v1.4.1

- By default, the same model [reviews proposed goal completion](docs/patches.md#goal-completion-review) in the current session before the final report. Review and repairs count against the goal budget. The optional final report can incur a separate charge.
- If review pauses, check `/goal`, resolve the issue and use `/goal resume`. Increase an exhausted budget first. When offered in the original interactive session, `/goal finish-unreviewed` lets you confirm completion despite the outstanding issue.
- To skip review for new goals, set `completionReview.enabled` to `false` in `~/.pi/agent/pi-goal.json` and run `/reload`. Existing goals keep their review setting.
- Refresh provider catalogs from the [Pi Web model picker](docs/patches.md#pi-web-model-picker-refresh) without closing the menu or losing your filter.
- Retired `pi-fff` and restored Pi’s file tools with concise search guidance. Approve the [normal Pi Web update](docs/patches.md#native-mcp-upgrade) from the published v1.4.0 release to remove FFF automatically and keep its settings. The v1.4.0 updater still checks npm for `pi-fff@0.1.14`.
- Windows Pi sessions default Python I/O to UTF-8 unless `PYTHONIOENCODING` or `PYTHONUTF8` is set.
- `bg_kill` now reports missing tasks and failed termination attempts as tool errors.
- In Pi Web, use **■ Stop all background tasks** beside the task counts to request a graceful stop for every running task in the current session. Other sessions keep running.
- Pi Web no longer shows “to expand” beside background task counts. The terminal shortcut still works.
- Each loaded `pi-web-access` module runs one search at a time per provider across batches. Quota errors trigger a 10-second cooldown. Gemini’s API and browser share a queue but have separate cooldowns, so browser fallback can still run when enabled.
- When compaction drops the last user message, Pi Web includes its text verbatim in the model’s summary up to 4,000 UTF-8 bytes, or a pointer for longer messages. [`session_recall`](docs/patches.md#compaction-recall) retrieves limited excerpts from compacted history. Both respect edits and deletions and avoid substituting older text for an image-only message.
- Doctor now verifies the goal review and web search patches and reports the review setting for new goals.
- If restoring a background task or web access patch would mix package versions or delete a newly installed entry point, PUI skips that restore and retains the snapshot for recovery.

## v1.4.0

- Pi Web now waits for MCP preparation before starting, editing or resuming a goal. This reduces mid-session tool changes that can invalidate the prompt cache.
- Updated `load_skill` guidance to batch needed references and reuse loaded content across tools. Fresh file reads remain available for editing and verification.
- Pi Web shows the objective alongside `/goal` or `/goal edit` for recognized starts and edits. Resumes show only `/goal resume`. Automatic continuations from older sessions stay out of user bubbles. Stored messages and model prompts are unchanged.
- Pi Web and the CLI now discover `.claude/skills`, `.github/skills`, `.gemini/skills` and `.codex/skills` in trusted Git repositories. [Personal directories for these tools](README.md#skill-discovery) stay opt-in through Pi settings.
- Matched web routing to the active configuration file. Research respects `toolActivation: "none"` for deferred web tools. Model policy filters late MCP declarations.
- Restored Pi’s file-tool guidance and clarified question previews and concurrent background work. Model switches now remove the fallback `read` instruction when access is denied. Subagent prompts identify their tools as defaults before policy filtering.
- Install, update, uninstall and doctor reject a `PI_CODING_AGENT_DIR` outside the default profile to prevent managing the wrong MCP configuration. Rollback preserves unrelated MCP edits made while waiting for idle.
- **First native MCP upgrade** — The 1.3.6 and adapter-based 1.4.0 updaters reject this release format. Finish active work and use the [new checkout update entry point](docs/patches.md#native-mcp-upgrade).
- Updated the 11 remaining managed packages, including Pi 1.10.0 and Pi Web 0.22.2. Adapted PUI branding, icons, reasoning summaries, session communication and update controls to the new Web build.
- Switched to Pi’s native between-turn compaction. A smaller Pi Web fix delivers steering received during virtual-model compaction without an extra model request.
- Fixed session titles when a custom message starts a turn. Skill instructions now follow tool availability during a run, and `pui-model-policy` now enforces nested/deferred tool calls plus optional per-model `skills` allow/deny rules alongside `tools`.
- Updated subagents to 27.0.0. Built-in agents can ask the parent a question and send progress updates through native channels. The parent answers by resuming the child. Upstream now handles more of the inherited prompt cleanup. Background requests through the service API respect the same limits of 128 running and 512 queued agents per extension instance.
- Retired the `/goal` source patch. Install and update restore verified originals. Native parsing preserves literal quotes and multiline edits. Native status and completion reports replace PUI’s status text and completion card. The report is on by default and can incur a separate model charge outside the goal budget. Set `completionSummary.enabled` to `false` in `pi-goal.json` to stop at the tool result.
- New reasoning-summary configurations leave the provider’s defaults intact. Updates preserve existing GPT-5.6 overrides. See [how to opt back into provider defaults](docs/patches.md#reasoning-summary-defaults).
- Replaced `pi-mcp-adapter` with Pi built-in MCP. Playwright now connects at startup and runs isolated headless Chrome with six direct tools and deferred access to the rest. PUI preserves edited entries and stops on conflicts. Uninstall backs up Pi settings before full removal.
- The new updater waits for active child sessions and checks the bridge version after restart. Recovery verifies restored package versions. Native terminal repair reports approval and rebuild failures and supports older npm versions without `approve-scripts`.

## v1.3.6

- Added `restart.ps1` and `restart.sh` to stop and relaunch Pi Web using the existing platform launch methods, then verify HTTP health, without installing packages or changing configuration or autostart registration. Active sessions are interrupted; run from a separate terminal after finishing work.
- Refresh configured Pi provider catalogs on every Pi Web startup, including autostart and Restart, before the server starts. Refresh has a 30-second limit and warns before falling back to cached catalogs on failure; `--help` does not refresh, enabled `PI_OFFLINE` skips network refresh, and terminal Pi is unchanged.
- Changed default subagent mappings so `gpt-*-astra`, `gpt-*-sol`, and `gpt-*-terra` parents across providers select the highest available numeric-version `gpt-*-luna` child. Custom exact/fuzzy mappings and explicit overrides retain priority; unavailable Luna falls back to the parent. Updates replace untouched retired exact defaults with the new family rules while preserving custom mappings; deleting an old exact default does not suppress a newly shipped family rule.

## v1.3.5

- Fixed Pi Web crashing and leaving PUI offline when a background task ended, due to interaction with Pi Web's ten-minute idle timer.

## v1.3.4

- Fixed in-app updates failing: the detached worker's `PUI_REQUIRE_INSTALLED_IDENTITY` requirement leaked into the staged lifecycle scripts, so their own `lib/pui-updater.js standalone-busy` idle gate demanded a certified `lib/manifest.json` that no release archive contains, failed with `ENOENT` after Pi Web had already been stopped, and rolled the update back.
- Fixed Pi Web showing empty Thinking blocks for models that report reasoning through non-Responses APIs.

## v1.3.3

- Fixed interrupted updates leaving Pi Web down on macOS and Linux. Any failure after the service manager was stopped skipped the final restart step and left the LaunchAgent booted out, which `launchctl kickstart` cannot revive. An exit trap now reloads or kickstarts the LaunchAgent, starts the systemd unit, or relaunches the stopped `pi-web --no-open`, then waits for HTTP 200. Windows recovers the same way from its exit path.
- Fixed Pi Web process detection in the Unix lifecycle scripts, which missed the launchd-spawned agent and the `.../bin/pi-web` shim, leaving the idle gate, stop verification, and leftover cleanup ineffective. Detection now reads the process snapshot and stops the process holding the Pi Web port when the retitled Next.js child would otherwise survive.
- Fixed the update dialog hanging on "Restarting Pi Web…" forever. Polling now ends after 15 status-free responses or 15 minutes without an answer, with Reload and Keep waiting; an unreachable Pi Web is reported instead of staying on "Preparing update…"; and a rolled-back update shows its reason.
- Moved update evidence to `~/.pi/agent/state/pui-update/` (`last.log`, `last-status.json`) so it survives a reboot, and made the updater fall back from `launchctl kickstart` to `launchctl load` while reporting the launcher command, exit code, and stderr.

## v1.3.2

- Added Pi Web-only session collaboration through `session_list`, `session_get`, `session_send`, `session_start`, and `session_abort`. Sessions exchange attributed, untrusted task input, start background work with completion notifications, resume stopped targets, and abort only caller-owned work; `session_get` locates the persisted log without loading it. Sending or starting requires an explicit user request, as do model and effort overrides. Fuzzy model selectors and lower supported effort fallback are available, while unrestricted recursive collaboration can create loops or extra cost.
- Added `model_list` and a shared resolver for authenticated model IDs, limits, capabilities, costs, reasoning efforts, and ranked fuzzy matches. The resolver rejects ambiguous selections and prefers stable aliases or the newest dated version. An optional exact-model `model-policy.json` can allow or deny tools, removing prohibited tool metadata and blocking stale calls.
- Preserved retained subagent IDs, statuses, collection state, reconciliation state, and next actions across compaction through a runtime-generated session ledger. Added `abort_subagent` to stop one running or queued subagent without changing terminal records, and moved subagent model selection to the shared resolver.
- Added a fixed-width, accessible "Copy ID" control before "Full history" in Pi Web. It copies the active session ID and displays "Copied!" for three seconds without shifting the toolbar.
- Fixed the Pi Web restart control on Windows by relaunching through the canonical Startup VBS, keeping Pi Web and its Next.js child hidden while retaining HTTP recovery checks. The requesting tab now recognizes recovery when another tab consumes the one-shot completion status instead of falsely timing out after 90 seconds.
- Updated Pi Web peer-message cards to use compact Goal-completion typography and render message newlines without changing persisted or model-facing content. Successful managed-package reconciliation now hides npm and funding chatter, while failures retain complete buffered output.

## v1.3.1

- Gave Explore `bash` access for code inspection, Git revision comparison, and PR retrieval without a command whitelist. Its assignment remains read-only; shell access is not a sandbox. Worker now covers decided changes, builds, tests, and experiments rather than command-based investigation.
- Revised subagent system and tool guidance to assign one owner per evidence question, merge overlapping investigations, defer parent revalidation until collection, and require coverage evidence rather than completion labels. Explore must account for every assigned audit item and relevant tests, and stop repeating scans once no unresolved question remains.
- Added regression coverage for Explore capabilities, routing and handoff contracts, and migration/restoration of the previous subagent patch revision.
- Kept live `Goal complete` cards expanded when Pi Web reuses a previously collapsed custom-message component; they now match their correctly expanded state after session reload.
- Hardened automatic session titles by requiring the final value inside strict `<pui-session-title>` markers, ignoring explanatory text outside them, and rejecting malformed or oversized marked values instead of persisting truncated prose.
- Moved skill-loading process guidance into the base system prompt's tool guidelines; the per-turn skill-loader hook now contributes only the discovered skill catalog.

## v1.3.0

- Added automatic session titles with configurable exact or fuzzy model priorities and active-model fallback. Generation runs alongside the first turn, requests no reasoning when supported and otherwise uses the model's lightest advertised reasoning level, uses a direct-prohibition prompt and a 1,024-token output ceiling so reasoning models can still reach visible title text, and preserves manual renames.
- Added per-model reasoning-summary policy for Responses APIs. Exact provider/model settings override bare model IDs, and new configs default the GPT-5.6 variants to `detailed`.
- Added a PUI-owned `load_skill` tool for explicit skill and reference loading. It accepts one or several references per call and includes the parent skill when needed; built-in subagents can use it, and Pi Web distinguishes reference loads in tool-call headers. Its prompt directs loading at task start and material phase changes, including matching parts of mixed tasks and required references.
- Tightened subagent routing around independent, non-duplicated deliverables while keeping decisions in main. Lone-child dispatches now name child-owned and excluded inputs plus concurrent main work, main performs reserved work before waiting, repeated equivalent Worker scans stop once evidence suffices, and missing handoff fields remain incomplete. Provider errors, blank responses, and turn-limit results no longer count as completed, explicit `max_turns` values override profile defaults, and GPT-6 Astra plus GPT-5.6 Sol and Terra now default their subagents to GPT-5.6 Luna.
- Isolated background-task runtime state per extension instance to prevent cross-session task and callback leakage.
- Added 120-second watchdogs for install and update package/model commands and disabled npm audits in those workflows.
- Kept optimistic `/goal` start, edit, and resume commands visible until the generated goal turn or idle recovery takes over, regardless of event order.

## v1.2.2

- Consolidated subagent guidance and added capability and readable-input checks before spawning or resuming. Parents now keep sole-critical-path follow-ups and verdicts in main and bound narrow investigations; built-in agents declare their exact tools, preserve inherited authority and project instructions without duplicate parent metadata, and stop early when required evidence or execution is unavailable.
- Fixed Windows update and rollback relaunches by starting the absolute `pi-web.cmd` shim in a detached hidden process instead of depending on the fire-and-forget Startup VBS wrapper. Rollback from older releases now recovers from their restart-only failure only after the restored certified identity and live bridge validate.
- Allowed the updater to recover when Pi Web is already down only when no managed Pi Web process exists; an unreachable activity endpoint still fails closed while a managed process is present. Staged-script output is retained in `%TEMP%\pui-update-last.log`, and failures include the useful tail instead of only an exit code.
- Stopped completed restart status from suppressing update discovery, made the client consume that status and immediately check again, and surfaced retained restart failures after a reload. Windows doctor now fails when configured autostart is down or its launcher is missing or modified.

## v1.2.1

- Changed subagents so they only take on substantial work that can run at the same time as main work or another subagent. Sequential work stays with main. Built-in subagents run in the background by default, explicit foreground requests still work, and `Explore` does a quick targeted search unless asked to investigate more deeply.

## v1.2.0

- Replaced the built-in subagent profiles with execution-focused `Worker`, read-only local `Explore`, and read-only external `Research`. Unknown types fail closed, custom profiles can override defaults case-insensitively, each Pi instance permits 128 running and 512 queued background agents, and background completions reach an active parent at the next turn boundary instead of waiting for the run to settle.
- Made successful `/goal` completion visible as a durable, expanded `Goal complete` message without another model request. The summary is now the complete user-facing response, accepts up to Pi's 50 KB UTF-8 tool-output limit without truncation, reuses Pi Web's roomier compaction typography only for the completion body, and leaves rejected calls and original tool details in Process.
- Added exact-version Responses API reasoning-summary display to Pi Web and standalone Pi. Parser-produced summaries stream as ordinary text, persisted, deferred, and exported summaries require validated signatures, raw reasoning remains hidden, and entirely bold summaries render as italics.
- Rendered recognized pi-goal start and resume prompts in Pi Web as canonical `/goal …` and `/goal resume` commands without changing stored prompts or model context. Active extension-started goal runs now retain the optimistic command while Pi Web waits for the persisted transcript instead of briefly removing it after submission.
- Preserved line breaks, indentation, tabs, and repeated spaces in new `/goal` objectives instead of flattening parsed tokens into one line. Subcommand, token-budget, quote-removal, validation, and `/goal edit` behavior remain compatible.
- Collapsed Pi Web subagent completion notifications to a timestamped tool-like row whose entire header toggles the existing content, Copy, and Details actions by mouse or keyboard. Extension-started completions now also appear live after a streaming reconnect.
- Made Pi Web update-integration changes transactional, so failed apply or removal operations restore the previous state. The update bridge and detached worker now reject missing, extra, or hash-drifted installed extension files before loading updater code.
- Made doctor fail when managed `mcpFooterStatus` is missing or drifted and verify Pi Web's actually installed runtime version rather than its dependency declaration. Uninstall preserves modified or unrecognized Pi Web autostart files with a warning and backs up MCP JSON before removing its owned server; Unix install now confirms every detected Pi Web process stopped before package mutation.
- Kept Unix lifecycle scripts on LF line endings in Windows worktrees so mounted checkouts run directly under WSL and other Linux environments.

## v1.1.2

- Backported upstream Pi #8782 to PUI's pinned Pi Web runtime so long tool loops compact before the next provider request instead of overrunning the configured context threshold. This is a temporary Pi Web-only compatibility shim until PUI can pin the first released Pi version containing the fix; standalone `pi` remains stock 0.84.3.
- Added configurable default model and reasoning behavior for `@gotgenes/pi-subagents`. Parent-to-child mappings live in `~/.config/pui/subagents.json`, initially with the exact pair `openai-codex/gpt-5.6-sol` → `openai-codex/gpt-5.6-luna`. Custom entries can use fuzzy model search. New defaults from later PUI updates will be added without restoring mappings the user deleted. When model is omitted, a matching mapping is used, otherwise the subagent inherits the parent model. Omitted `thinking` inherits the parent session's active reasoning level. Explicit `model` or `thinking` arguments still win.
- Replaced `@99percentpeople/pi-background-tasks`'s 27 overlapping system-prompt guidelines and verbose tool/schema descriptions with an exact compact PUI-owned set.
- Added compact PUI-managed structured-question guidance for `@juicesharp/rpiv-ask-user-question`.
- Disabled pi-fff's `agentTools` feature in the PUI defaults while retaining autocomplete, built-in read enhancement, and built-in grep enhancement.

## v1.1.1

- Shrunk the Pi Web footer widget-trigger cell from its fixed 70% shelf basis to content width so a single extension widget no longer leaves a large empty gap next to the status text, and removed the now-adjacent duplicate right border on the last trigger.

## v1.1.0

- Updated all managed upstream components to their latest releases: `@agegr/pi-web` 0.8.11, `pi-mcp-adapter` 2.29.0, `@narumitw/pi-goal` 0.54.3, `@narumitw/pi-accounts` 0.49.11, and `@narumitw/pi-usage` 0.52.3 (`@earendil-works/pi-coding-agent` 0.84.3, `@gotgenes/pi-subagents` 19.3.5, `pi-web-access` 0.25.0, `@playwright/mcp` 0.0.79, `@juicesharp/rpiv-ask-user-question` 2.7.1, and `pi-fff` 0.1.12 were already current). Re-validated the pi-goal `formatStatus` patch and the Pi Web update bridge against the bumped builds.
- Made the Pi Web update bridge's route matcher derive its expected version from `stack.json` so a Pi Web bump no longer requires editing the bridge source.
- Configured `@narumitw/pi-goal` for unlimited automatic `/goal` turns by setting `continuationLimits.automaticTurns` to `null` in `~/.pi/agent/pi-goal.json`, applied across install, update, and diagnostics.
- Replaced pi-goal's terse `usage · automatic 0/25` status line with a readable `Goal: <status> · <reason> · <counter>` format (e.g. `Goal: paused · usage · 0/25`), with the counter omitted when turns are unlimited, via a PUI-managed, idempotent, version-anchored patch that replaces the installed `formatStatus` function. Completed goals retain elapsed time in `Goal: complete · <elapsed>` and still clear after upstream's eight-second completion-status timer; the patch re-applies on every install and update and fails fast on pi-goal version drift.
- Hid the `pi-mcp-adapter` footer status (`MCP: N server(s) enabled`) from the extension status bar by setting `mcpFooterStatus` to `off` in `~/.config/mcp/mcp.json`, applied across install, update, and diagnostics.
- Configured the `pi-fff` extension to suppress per-session startup notices while keeping fuzzy path resolution, content search, and autocomplete active, applied across install, update, and diagnostics.
- Added the exact managed `@99percentpeople/pi-background-tasks` pin at 2.1.1. Install and update now verify its required `node-pty` binding, approve only that dependency's lifecycle scripts when a bundled prebuild cannot load, and fail closed if a rebuild still cannot produce a working native binding.
- Made the manual updater surface an actionable message when the local repo version is not a published GitHub release, pointing to `-ApplyStaged` / `--apply-staged` instead of failing with a raw `GitHub returned HTTP 404`.
- The Pi Web update card now always shows a close button (including during install and on terminal results) and re-appears with its reload action when an update the user dismissed reaches a terminal status.
- Windows entry points (`install.ps1`, `update.ps1`, `uninstall.ps1`, `doctor.ps1`) now stay open after finishing or failing so output can be read, unless they are driven as a non-interactive child (suppressed via `PUI_NONINTERACTIVE`).
- Added an always-visible Restart PUI button to the Pi Web update card surface. It reuses the card styling, sits below the update notification, and triggers a one-command Pi Web restart (kill + relaunch) through a new `PUT /api/app-update` action, then reloads the page once Pi Web is back.
- Hardened the updater's Pi Web reinstall and restart steps: it now polls until the stopped Pi Web process is actually gone, retries `npm install` on transient `EBUSY` (Windows file-lock release), requires consecutive HTTP 200 responses after relaunch, and surfaces the real npm/health error if recovery still fails.

## v1.0.6

- Added the exact managed `@narumitw/pi-accounts` pin across install, update, diagnostics, full uninstall, and documentation.

## v1.0.5

- Fixed Windows updates by passing the managed Playwright MCP definition through a temporary file that Windows PowerShell 5.1 preserves correctly.

## v1.0.4

- Added exact managed pins for `@juicesharp/rpiv-ask-user-question` and `pi-fff` across install, update, diagnostics, and full uninstall workflows.
- Documented structured questions, fuzzy file navigation, ownership boundaries, and required cross-platform compatibility checks.
- Prevented stale successful update records from showing the wrong installed version on first load.
- Made updates reconcile compatible Playwright MCP entries to the exact managed version before validation.
- Promoted six common Playwright operations, starting with `browser_navigate`, to direct Pi tools while keeping the remaining MCP surface proxied on demand.

## v1.0.3

- Pinned every PUI-managed direct component, including Playwright MCP, to an exact release version.
- Added an installed PUI identity extension, exact Pi Web update bridge, and Pi Web-themed update card.
- Added a shared detached transaction worker with idle gating, explicit checkpoint routing, temporary status, automatic rollback, and recovery-required reporting.
- Made manual updates use the same transaction path and expanded read-only doctor and ownership-safe uninstall checks.
- Hardened reinstall and update safety across Windows, macOS, and Linux by failing closed when Pi Web activity cannot be verified and recognizing npm-launched standalone Pi processes.

## v1.0.2

- Adjusted browser and PWA title composition so the PUI label appears once in each context.
- Added content-hash versioning to PUI-modified client bundles.
- Marked all Unix lifecycle scripts as executable for direct launch on macOS and Linux.

## v1.0.1

- Refreshed PUI icon assets.
- Added versioning to icon references, including browser metadata, the PWA manifest, and the service-worker precache.
