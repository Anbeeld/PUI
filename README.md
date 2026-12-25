# PUI — Pi as a Modern Harness App

*/ˌpiː juː ˈaɪ/*

PUI turns the [vanilla Pi harness](https://github.com/earendil-works/pi) into a modern AI workspace for Windows, macOS or your browser, similar to Claude Code, Codex, or OpenCode. It adds a UI, web search, subagents, `/goal`, and more, all installed in one command.

Pi is a great harness, one of the most efficient on the market. But it's minimalistic by nature, so you don't get a desktop app experience out of the box. PUI solves this by composing open-source projects from the Pi ecosystem at setup time. It adds no resident PUI service and does not maintain a Pi fork.

[![Support my work!](https://anbeeld.com/images/support.jpg)](https://anbeeld.com/support)

## Features

- **Use the desktop app.** Built locally by default on [Windows](docs/windows.md) and [macOS](docs/macos.md) with a dedicated window and shortcuts. It runs against a local Pi Web server that can start at login, so closing the window leaves active work running.
- **Or run in a browser or PWA.** Open the same local Pi Web server at `http://127.0.0.1:30141` (the default on Linux, or via Web mode on Windows and macOS), and optionally install it as a PWA for an app-like window.
- **Parallelize work with subagents.** Delegate independent background tasks to *Explorer* for read-only code, Git, and PR inspection, web research, or checks, and to *Worker* for scoped local commands and file edits.
- **Work toward a goal.** Set a session objective with `/goal`. By default, the same model [reviews the evidence](docs/patches.md#goal-completion-review) before marking the goal complete, and can resume work or pause for your decision.
- **Search the web without API keys.** Built-in web search through anonymous Exa and DuckDuckGo, plus direct page fetching with no API keys required.
- **Automate the browser with Playwright.** Preconfigured Playwright MCP with isolated headless Chrome for browser automation and page inspection.
- **Run commands in the background.** Start long-running builds, tests, or dev servers, inspect or interact with their output, and stop running tasks from Pi Web without blocking your chat.
- **Ask before guessing.** Let the model ask structured questions with typed choices and optional free-form answers.
- **Discover and load skills.** Automatically finds repository skills in `.claude/skills`, `.github/skills`, `.gemini/skills`, and `.codex/skills` inside trusted Git repositories alongside Pi's native paths, and loads skill instructions on demand. See [Skill discovery](#skill-discovery).
- **Coordinate work across Pi Web sessions.** Let a session inspect other sessions, hand off tasks, start or resume background sessions, and stop work it started. Sending to or starting another session happens only when you explicitly ask.
- **Keep context after compaction.** If compaction drops your last message, Pi Web adds it to the summary when it fits, and the agent can [recall earlier excerpts](docs/patches.md#compaction-recall) from the current branch.
- **Switch between subscription accounts.** Use multiple accounts across supported OAuth providers.
- **Track usage and limits.** Check provider usage and quotas for the current account with `/usage`, or toggle Codex Fast mode with `/fast`.
- **Keep models up to date.** Refresh provider catalogs beside **Filter models** in Pi Web without losing your filter, and let agents look up available authenticated models (including fuzzy names such as `gpt 6`).
- **Control tools and skills per model.** Optionally allow or deny specific tools and skills for individual provider/model pairs in `~/.config/pui/model-policy.json`.
- **Name sessions automatically.** New chats receive a concise title in the background without delaying your main turn, while manual renames take precedence.
- **Install and update as one profile.** PUI pins exact component versions and checks for updates. See the [changelog](CHANGELOG.md) for release notes.

![PUI workspace in Pi Web](docs/screenshot.jpg)

## Requirements

- Windows 10 or 11, macOS, or Linux
- For Windows Desktop, the WebView2 Runtime and .NET Framework. Local builds also need the C# compiler and access to NuGet. See [Windows prerequisites](docs/windows.md#prerequisites).
- For macOS Desktop builds, Swift and the macOS SDK from Xcode Command Line Tools, plus `codesign`. See [Mac prerequisites](docs/macos.md#prerequisites).
- Node.js 22.19.0 or newer (`node --version`)
- npm, which is bundled with Node.js
- The default Pi profile (`~/.pi/agent`). Install, update and uninstall stop before making changes if `PI_CODING_AGENT_DIR` points elsewhere. Doctor also rejects a different profile.
- Git
- `curl` on Linux and macOS
- Chrome for the configured Playwright MCP server
- systemd on Linux only when using the default autostart setup

PUI does not install Node.js, Git, or Chrome. By default, it starts Pi Web at login using a per-user Startup item on Windows, a LaunchAgent on macOS, or a systemd user service on Linux. The Windows Desktop launcher exits after starting Pi Web at login. The prerequisite check stops before setup if a required command is missing or Node.js is too old.

Background PTY tasks use prebuilt `node-pty` binaries on supported systems and fall back to a local source rebuild when needed; see [background tasks](docs/patches.md#background-tasks) for details.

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

- **Restart:** Starts or restarts Pi Web without changing packages, configuration, or autostart, and checks HTTP health before reporting success. Because it interrupts active sessions, finish work first and run it from a separate terminal rather than a Pi Web session.
- **Close or quit on Windows and macOS:** Closing the desktop window leaves Pi Web and active work running. **Restart PUI** and **Quit PUI** in the lower right affect all clients; Quit asks before interrupting active work and leaves Pi Web stopped until you reopen the app or run the restart script.
- **Update:** Waits for Pi Web sessions, subagents, and managed Pi work to become idle, applies the exact versions for the target release, validates the result, and rolls back to the previous certified release on failure. Logs are kept at `~/.pi/agent/state/pui-update/last.log` and `last-status.json`.
- **Doctor:** Runs read-only diagnostics on the installed identity, exact package composition, Pi Web bridge, configuration, autostart, app mode, and server health.
- **Uninstall:** Reverses verified PUI-owned integration and patches while preserving modified files, user projects, sessions, authentication, skills, and unrelated settings. Add `-Full` / `--full` to also remove managed packages, Pi Web, and standalone Pi; remove any browser-installed PWA manually from your browser's app settings.

See the [Windows](docs/windows.md), [macOS](docs/macos.md), and [Linux](docs/linux.md) guides for platform details, the [patch reference](docs/patches.md) for upgrade and ownership rules, and the [changelog](CHANGELOG.md) for release notes.

## Components

PUI is a setup and composition layer built on the work of other open-source projects. Its runtime capabilities come from the maintainers and contributors of the projects below. Thank you to everyone who builds, documents, reviews, and maintains them.

| Upstream project | Role in PUI |
|---|---|
| [`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi) 1.10.0 | Base Pi agent runtime used by the CLI and Pi Web |
| [`@agegr/pi-web`](https://github.com/agegr/pi-web) 0.22.2 | Local browser GUI and PWA entry point |
| [`@gotgenes/pi-subagents`](https://github.com/gotgenes/pi-packages) 27.0.0 | In-process subagent extension |
| [`pi-web-access`](https://github.com/nicobailon/pi-web-access) 0.48.0 | Web search and direct HTTP fetching |
| [`@playwright/mcp`](https://github.com/microsoft/playwright-mcp) 0.0.87 | Isolated headless Chrome through Pi built-in MCP |
| [`@narumitw/pi-goal`](https://github.com/narumiruna/pi-extensions/tree/main/packages/pi-goal) 0.58.2 | Session-scoped goal mode |
| [`@narumitw/pi-accounts`](https://github.com/narumiruna/pi-extensions/tree/main/packages/pi-accounts) 0.54.13 | Named subscription OAuth account switching |
| [`@narumitw/pi-usage`](https://github.com/narumiruna/pi-extensions/tree/main/packages/pi-usage) 0.71.3 | Provider usage and limits, and Codex Fast mode |
| [`@juicesharp/rpiv-ask-user-question`](https://github.com/juicesharp/rpiv-mono/tree/main/packages/rpiv-ask-user-question) 2.16.0 | Structured questions and typed user choices |
| [`@99percentpeople/pi-background-tasks`](https://github.com/99percentpeople/pi-extensions/tree/master/extensions/background-tasks) 2.2.0 | Background pipe/PTY tasks with attachable output; native `node-pty` dependency |

Please see each upstream repository for its license, contribution history, and project-specific terms. For PUI's own extensions and repository layout, see the [component reference](docs/components.md).

## Configuration and patches

Each PUI release pins its exact package versions and managed settings in [`stack.json`](stack.json). Before editing an existing JSON file, PUI creates a timestamped backup, validates the input, and structurally merges only its owned fields so unrelated user settings stay intact. In-place patches to Pi, Pi Web, and managed extensions are version-anchored and hash-verified, so drift stops mutation and rollback or uninstall restores verified originals without overwriting user changes.

- [Patch reference](docs/patches.md): managed configuration files, patch contracts, ownership boundaries, rollback, and uninstall rules
- [Component reference](docs/components.md): upstream packages, PUI-owned extensions, and repository layout
- Platform guides: [Windows](docs/windows.md), [macOS](docs/macos.md), and [Linux](docs/linux.md)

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

PUI is released under the [MIT License](LICENSE). Upstream components retain their own licenses. PUI is an independent, unofficial project not affiliated with or endorsed by Earendil or Pi; the PUI icon is adapted from Pi's block logo.

## Looking for skills to add into PUI?

- [AGENTS.md: Evidence, Parallelization, Validation](https://github.com/Anbeeld/AGENTS.md)
- [WRITING.md: AI Writing Rules](https://github.com/Anbeeld/WRITING.md)
- [PROMPTING.md: AI Instruction Designer](https://github.com/Anbeeld/PROMPTING.md)
- [RESUME.md: AI Resume/CV Rules](https://github.com/Anbeeld/RESUME.md)

[![Support my work!](https://anbeeld.com/images/support.jpg)](https://anbeeld.com/support)
