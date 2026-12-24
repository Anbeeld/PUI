# PUI components

PUI is a composition profile for vanilla Pi. It requires no separate resident PUI service, retained checkout, or Pi fork. Optional Desktop mode runs a native host process on [Windows](windows.md) (WebView2) or [macOS](macos.md) (WebKit). Closing its window leaves the shared Pi Web server running.

A small installed update extension records the certified PUI version and composition, while an exact-version Pi Web patch provides app-level discovery and explicit update controls.

PUI-managed configuration, build overrides, and patch ownership are documented in [patches.md](patches.md).

## Upstream components

| Capability | Package | Configuration | Notes |
|---|---|---|---|
| Agent runtime | `@earendil-works/pi-coding-agent` | Pi settings | Standalone CLI aligned to Pi Web's bundled version |
| Repository skills | `@earendil-works/pi-coding-agent` | Native Pi `skills` settings and [project discovery](patches.md#repository-skills) | The CLI and Pi Web share the discovery rules used by `load_skill`. |
| GUI | `@agegr/pi-web` | Pi Web build | Loopback `127.0.0.1:30141`; `--no-open` for autostart |
| Subagents | `@gotgenes/pi-subagents` | Pi package entry + PUI-owned source patch + user mapping config | Parallel-only default delegation with background `Worker`, local read-only `Explore`, and external read-only `Research`; children can ask the parent for direction and send progress updates when available; each child receives one scoped deliverable with named ownership, exclusions, and a stopping condition and never chooses or decides, while main completes named non-overlapping work before waiting or at least two children run concurrently; tools and readable inputs are checked before a new assignment, sole-critical-path work stays in main, repeated equivalent Worker scans stop when evidence suffices, and stopped, provider-errored, empty, missing-field, or missing-coverage results remain incomplete with partial output preserved; turn-limit wrap-ups classify as incomplete; built-in children retain authority/project instructions without duplicate parent metadata or skills; fail-closed routing, bounded capacity, completion delivery, model mapping, and reasoning inheritance |
| Web search and fetch | `pi-web-access` | [Effective `web-search.json`](patches.md#web-access) | Per-provider search queues, anonymous Exa, DuckDuckGo fallback, direct HTTP fetch |
| Browser automation | Pi built-in MCP and `@playwright/mcp` | `~/.pi/agent/mcp.json` | Startup connection, isolated headless Chrome, six direct tools and deferred access to other Playwright tools. See [migration requirements](patches.md#native-mcp-upgrade). |
| Goal completion | `@narumitw/pi-goal` | `~/.pi/agent/pi-goal.json` | Session-scoped `/goal` mode with unlimited automatic turns (`automaticTurns=null`), a three-turn no-progress limit, [same-session completion review](patches.md#goal-completion-review) and optional native reports |
| Account switching | `@narumitw/pi-accounts` | Extension-owned account state | Named subscription OAuth accounts across supported providers |
| Provider usage | `@narumitw/pi-usage` | Pi package entry | `/usage` and `/fast` for current-provider limits and Codex Fast mode |
| Structured questions | `@juicesharp/rpiv-ask-user-question` | `~/.config/rpiv-ask-user-question/config.json` | Typed choices, free-form answers, and compact PUI-managed model guidance |
| File navigation | Pi built-in tools | Skill loader | Scoped content searches, glob discovery and targeted reads |
| Background tasks | `@99percentpeople/pi-background-tasks` | Pi package entry + PUI-owned compatibility patch + native dependency | `bg_*` pipe and PTY tasks with compact guidance, per-session activity for Pi Web's idle gate, structured termination failures, single-shot PTY teardown, and verified/rebuildable `node-pty` |

## PUI-owned extensions

| Capability | Extension | Configuration | Notes |
|---|---|---|---|
| Skill loader | `pui-skill-loader` | Pi skill catalog | Adds on-demand `load_skill` for exact skill and reference loading, refines four stock file-tool snippets, and defaults Windows Python I/O to UTF-8 when unset |
| Reasoning-summary modes | `pui-reasoning-summary` | `~/.config/pui/reasoning-summaries.json` | Per-model Responses request modes with provider-qualified precedence; new configurations leave upstream defaults intact and updates preserve existing overrides |
| Automatic session titles | `pui-session-title` | `~/.config/pui/session-titles.json` | Concurrent first-prompt naming through ordered exact-or-fuzzy model selectors with active-model fallback |
| Session communication | `pui-session-communication` + Pi Web server patch and sidecar | Pi Web runtime only | `session_list`, `session_get`, `session_send`, `session_start`, and `session_abort`; sending or starting requires an explicit current-user request; attributed peer input, background starts, stopped-session resume, and caller-owned abort |
| [Compaction recall](patches.md#compaction-recall) | `pui-session-communication` | Pi Web runtime only | Preserves the latest user text when it fits and offers bounded local `session_recall` on the active branch |
| Model catalog | `pui-model-catalog` | Pi model registry | `model_list` groups authenticated models by provider and reports exact IDs, context limits, capabilities, costs, and reasoning efforts; optional fuzzy filtering resolves user-supplied names |
| Model policy | `pui-model-policy` | Optional `~/.config/pui/model-policy.json` | Missing configuration is unrestricted; provider-grouped exact-model `allow` or `deny` rules for `tools`, `skills`, or both control prompt visibility, skill catalog filtering, and execution |
| PUI update identity | `pui-update` | `~/.pi/agent/extensions/pui-update/manifest.json` | Inert unless invoked; no polling or daemon |

## Repository layout

```text
PUI/
|-- AGENTS.md, CLAUDE.md       repository instructions
|-- README.md                  user guide
|-- stack.json                 managed package and configuration metadata
|-- package.json               test commands
|-- assets/icons/              shared logo, generated PNGs and macOS icon assets
|-- desktop/                   Windows and macOS host sources and Mac icon build script
|-- assets/pui-update-client.js update-card client
|-- assets/pui-session-broker.cjs Pi Web session broker sidecar
|-- extensions/pui-update/     installed update extension source
|-- extensions/pui-skill-loader/ installed skill-loader source
|-- extensions/pui-reasoning-summary/ installed request-policy source
|-- extensions/pui-session-title/ installed automatic-title source
|-- extensions/pui-session-communication/ installed session-communication source
|-- extensions/pui-model-catalog/ installed model-catalog source
|-- extensions/pui-model-policy/ installed model-policy source
|-- lib/
|   |-- pui-config.js          structural JSON merge helper
|   |-- pui-stack.js           stack value reader for shell scripts
|   |-- pui-branding.js        Pi Web text, metadata, and footer-layout override
|   |-- pui-icons.js           web icon sizes, installation and cache versioning
|   |-- pui-release.js         exact release and checkpoint validation
|   |-- pui-app-mode.js        Windows app ownership and transactions
|   |-- pui-app-mode.ps1       Windows mode selection and shortcuts
|   |-- pui-desktop-build.ps1  WebView2 SDK verification and local build
|   |-- pui-windows-runtime.ps1 Windows lifecycle lock and Pi Web control
|   |-- pui-mac-build.js       local Swift build, signing and runtime check
|   |-- pui-mac-app-mode.js    macOS app and LaunchAgent transactions
|   |-- pui-updater.js         shared transaction and rollback worker
|   |-- pui-update-extension.js installed identity ownership helper
|   |-- pui-update-bridge.cjs  Pi Web update, restart and quit handlers
|   |-- pui-web-integration.js exact Pi Web bridge patch helper
|   |-- pui-repository-skills.js repository skill discovery patch
|   |-- pui-skill-loader-extension.js skill-loader extension ownership helper
|   |-- pui-background-tasks-patch.js task guidance, isolation and termination reporting
|   |-- pui-package-patch.js shared package backup, ownership and restore logic
|   |-- pui-web-access-patch.js per-provider search queues and quota cooldown
|   |-- pui-goal-patch.js     goal patch ownership, legacy cleanup and rollback inventory
|   |-- pui-goal-review-transform.js  completion review for the pinned goal package
|   |-- pui-subagents-patch.js taxonomy/routing/capability/model/reasoning/completion policy helper
|   |-- pui-pi-8782-backport.js temporary Pi #8782 Pi Web runtime patch and restore helper
|   |-- pui-reasoning-summary-extension.js request-policy extension ownership helper
|   |-- pui-session-title-extension.js automatic-title extension ownership helper
|   |-- pui-session-communication-extension.js session-communication extension ownership helper
|   |-- pui-model-catalog-extension.js model-catalog extension ownership helper
|   |-- pui-model-policy-extension.js model-policy extension ownership helper
|   |-- pui-session-communication-patch.js Pi Web broker injection and sidecar ownership helper
|   |-- pui-reasoning-summary-patch.js Responses summary display patch and ownership helper
|   |-- pui-native-check.js    node-pty verification and rebuild helper
|   `-- generate-icons.js      PNG and Mac vector generator and checker
|-- install.*, update.*        setup and update entry points
|-- restart.ps1, restart.sh    restart the installed Pi Web server
|-- doctor.*, uninstall.*      diagnostics and removal entry points
|-- tests/                     Node test suites
|-- docs/                      platform and verification references
`-- .github/workflows/         static and integration checks
```

The `.sh` scripts support macOS and Linux. macOS offers Desktop and Web modes with a LaunchAgent. Linux uses the browser or PWA with systemd. PowerShell provides Desktop and Web modes on Windows.

## Validation

Run the complete Node suite with:

```bash
npm test
```

CI syntax checks cover four entry points on each platform — install, update, uninstall and doctor. The workflow uses the PowerShell parser on Windows and `bash -n` on macOS and Linux. The restart scripts are outside those parse steps. A scheduled Linux job runs the installer twice to check idempotency. See [upstream verification](upstream-verification.md) for native host and manual release checks.

## Minimum Node.js version

`stack.json` defines `minimumNode` as `22.19.0`, matching Pi Web's documented minimum. Update the field and user documentation together if upstream changes that requirement.
