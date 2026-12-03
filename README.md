# OpenCode Codex Quota Continue

A local OpenCode plugin that resumes unfinished work after a Codex usage limit resets. It includes model-free session controls and per-session retry scheduling.

Uses the OpenCode V2 server, RPC, and CLI plugin APIs (validated on 2.1.3; idle-lifecycle fix targets 2.2.5). The installer supports custom config directories and preserves JSONC comments.

## Install

Requirements: OpenCode, Python 3.10 or newer, and an existing OpenAI/Codex connection in OpenCode. Node.js 22 or newer is needed only to run the JavaScript tests. No npm dependencies or API keys are needed by the plugin.

From a clone or an extracted copy of this repository:

```sh
python3 scripts/install.py
```

Open the session you want to resume and select `/auto-continue-on` from slash-command autocomplete. If the command is missing, use `/reload` to reload plugins.

By default, sessions start with auto-continue **off**. Enabling it checks an existing quota-blocked conversation, so you do not have to submit another model request to arm the timer.

For a custom configuration location:

```sh
python3 scripts/install.py --config-dir "/path/to/opencode/config"
```

The default location is `$OPENCODE_CONFIG_DIR` when set, otherwise `$XDG_CONFIG_HOME/opencode`, otherwise `~/.config/opencode`.

## Commands

These are CLI commands: use slash-command autocomplete to select them.

| Command | Action |
| --- | --- |
| `/auto-continue` | Opens the on/off/status menu for the current session. |
| `/auto-continue-on` | Enables automatic quota continuation for this session. |
| `/auto-continue-off` | Disables automatic continuation and cancels scheduled retry timers. |
| `/auto-continue-status` | Shows enablement and the next retry time. |
| `/codex-usage` | Shows available Codex usage and reset times without a model turn. |
| `/quota-continue` | Manually resumes unfinished work with a labeled turn. |

The on/off/status UI calls the server through plugin RPC without requesting a model response, so controls work while Codex is quota-blocked. `/codex-usage` also appears as **Codex usage and reset times** in the CLI command palette. Automatic retries durably queue the configured continuation prompt through the V2 session inbox. `/quota-continue` remains available for manual recovery.

## How continuation works

- Watches session/assistant errors for the configured providers (OpenAI by default).
- Reads reset timestamps and retry delays from available error bodies and messages. V2 does not retain response limit headers in stored session errors; missing headers are not evidence of remaining quota.
- **Checks the weekly window before the five-hour window.** When a quota error arrives, and again just before each continuation is sent, the plugin reads live Codex usage (the same source as `/codex-usage`). An exhausted weekly window blocks requests even when the five-hour window is at 0%, so the retry waits for the weekly reset instead of spending a request at the five-hour reset. If both are free (or Codex credits are available), the continuation proceeds; if the usage check fails, the reset information in the error is used.
- Stored V2 errors (`provider.quota`) keep the Codex limit headers inside the JSON response body. The plugin reads them from there and uses a window's reset only when that window is at **100% usage**. A weekly window at 77% does not postpone a retry for an exhausted five-hour window, and a weekly window at 100% wins over a five-hour window at 9%.
- While live Codex usage shows an exhausted window, checks again **every minute** or at the reported reset plus a 15-second buffer, whichever comes first. If you use a Codex usage reset, the next successful check can resume the session. An unavailable early check preserves the scheduled retry deadline. Without live usage or a usable reset time, the fallback retry interval is **10 minutes**.
- Uses the session's active model, agent, and reasoning variant during automatic continuation.
- See **Subagents** below for how interrupted child sessions are resumed.
- Waits while the session is busy or OpenCode is performing its own native retries.
- Avoids duplicate queued retries and stops scheduling on normal completion or explicit user abort.
- If quota is detected while auto-continue is off, writes a notice to the OpenCode log explaining how to enable it.

### Subagents

OpenCode V2 runs subagents as background child sessions through the `subagent` tool, and the tool can resume an existing child by its `sessionID`. Without guidance, models often abandoned children stopped by the usage limit and launched new ones with overlapping prompts. With `resumeSubagents` (on by default):

- Child sessions inherit their parent's auto-continue setting unless set explicitly. A child stopped by the quota is resumed in place, with its context intact, once the limit resets. Its result reaches the parent as the usual `<subagent>` report.
- Children are resumed first. The parent's continuation is sent a few seconds later and lists each interrupted child's `sessionID`: children being resumed automatically are marked "wait for its report", and other unfinished children (other errors, or auto-continue turned off for that child) come with an instruction to resume them using the subagent tool and their `sessionID`, not to start new ones.
- Until those children finish, the same guidance is added to the parent's later requests, including manual "continue" prompts. Children whose failure the parent already handled in a later completed turn are not listed.
- Turning auto-continue off for a parent also cancels its children's scheduled continuations. If the parent itself re-sends work to a child through the subagent tool, that child's scheduled continuation is cancelled to avoid duplicates.

Native retries may run before OpenCode emits its terminal quota error. The plugin's scheduling notice appears when that error is received.

**Keep OpenCode running and the computer awake.** Session enablement preferences persist across restarts; retry timers are runtime state. Use status after a restart to inspect the affected session. Turning the feature off cancels scheduled retry timers; it does not retract work already admitted to OpenCode's durable inbox or interrupt an active request.

### Unattended quota waits

OpenCode normally unloads idle project services after 60 minutes. This unloads the plugin and cancels its timers—even when a quota reset is still hours away. Opening a plugin command loads the project again, which can make continuation appear to require manual interaction.

Version 0.3.1's installer prevents this by setting the documented server option in the global `opencode.jsonc` (or an existing `opencode.json`):

```json
{
  "experimental": { "location_idle_timeout": false }
}
```

This keeps loaded project services in memory while OpenCode runs. A project-level configuration can override the global value; remove such an override for projects needing unattended retries. `install.py --check` checks the global setting, not every project override.

The setting prevents idle eviction; it does not start a stopped service or eagerly load projects after a service restart. After restarting, open the relevant project/session or activate its plugins once with `opencode api get /api/plugin --header 'x-opencode-directory:/absolute/project/path'`. Saved retry state is reconciled when that location loads. Sleeping computers cannot execute timers until they wake.

## Settings

Edit `~/.config/opencode/quota-continue/settings.json` (or the equivalent under your custom config directory), then use `/reload` to reload the plugin.

```json
{
  "enabled": true,
  "defaultSessionEnabled": false,
  "providers": ["openai"],
  "fallbackIntervalMs": 600000,
  "resetBufferMs": 15000,
  "usageCheck": true,
  "usagePollIntervalMs": 60000,
  "resumeSubagents": true
}
```

| Setting | Meaning |
| --- | --- |
| `enabled` | Master switch for the server plugin. |
| `defaultSessionEnabled` | Default for sessions without a saved enablement preference; explicit session choices take precedence. |
| `providers` | OpenCode provider IDs whose quota errors should trigger continuation. |
| `fallbackIntervalMs` | Polling interval when the reset time is unavailable; defaults to 600,000 ms. |
| `resetBufferMs` | Extra wait after a known reset; defaults to 15,000 ms. |
| `usageCheck` | Read live Codex usage (weekly window first) to schedule and confirm continuations; defaults to `true`. |
| `usagePollIntervalMs` | Maximum time between live usage checks for a confirmed Codex block. Defaults to 60,000 ms; minimum 1,000 ms. Idle sessions do not poll Codex. |
| `resumeSubagents` | Resume interrupted subagent sessions and tell the parent to resume children rather than start new ones; defaults to `true`. |
| `prompt` | Instructions queued for an automatic continuation. Subagent guidance is appended when relevant. |

`settings.example.json` contains the complete defaults. Reinstallation preserves the installed settings file, except that an unchanged earlier default `prompt` is upgraded to the current default. Missing fields use the packaged defaults.

## Updates and upgrade resilience

The installer puts a **self-contained copy** in OpenCode's user config directory:

```text
~/.config/opencode/
├── plugins/codex-quota-continue.js     # auto-discovered server entrypoint
├── commands/quota-continue.md         # named continuation command
├── quota-continue/
│   ├── core.mjs
│   ├── defaults.mjs
│   ├── rpc.mjs
│   ├── server.mjs
│   ├── tui.mjs
│   ├── usage.mjs
│   ├── settings.json                  # your settings; preserved on update
│   └── install-manifest.json
├── cli.json                            # V2 CLI plugin registration
└── opencode.jsonc                      # disable idle eviction (or existing opencode.json)
```

It does not patch the OpenCode binary or put plugin code in Homebrew, npm, or OpenCode's package cache. **Normal OpenCode upgrades should preserve the installation**, because these are user configuration files outside the application installation. Moving or deleting the source clone also does not remove the installed copy.

This does not guarantee compatibility with future OpenCode API changes, survive explicit deletion of the config directory, or bypass `--pure`/external-plugin disabling. After an OpenCode upgrade, restart it and check that `opencode api get /api/plugin` reports `codex-quota-continue` as active.

To update the plugin after new source changes:

```sh
git pull --ff-only
python3 scripts/install.py
```

For a zip download, replace the extracted files and run the installer directly. Use `/reload` to load the updated plugin.

To check that the currently checked-out source is installed correctly:

```sh
python3 scripts/install.py --check
```

If the check reports missing or outdated plugin files or manifest, rerun the installer. Installation is idempotent: it preserves settings and unrelated config entries, avoids duplicate TUI registration, and retains JSONC comments. In `cli.json`, the plugin is registered as `"./quota-continue"`; upgrades migrate the old `"./quota-continue/tui.mjs"` registration to the directory form, preserving the first registration's options. Changed existing files are backed up under `<config-dir>/.quota-continue-backups/` before replacement.

## Uninstall

Quit OpenCode, then run from the repository root:

```sh
python3 scripts/uninstall.py
```

This removes the plugin code, server entrypoint, continuation command, and both old file and new directory registrations in `cli.json`. It preserves unrelated plugins, configuration, JSONC comments, and your `quota-continue/settings.json` so reinstalling restores your settings. The original CLI configuration is backed up before editing. Persisted preferences in OpenCode's plugin storage are not deleted, including with `--purge`.

Uninstall also leaves the shared `experimental.location_idle_timeout` setting intact. Remove it manually to restore OpenCode's default idle unloading if no other workflow needs it.

To also delete the settings:

```sh
python3 scripts/uninstall.py --purge
```

Preview the changes or target a custom config directory:

```sh
python3 scripts/uninstall.py --dry-run
python3 scripts/uninstall.py --config-dir "/path/to/opencode/config"
```

Uninstall is safe to run repeatedly. Existing installer backups and any additional user-created files remain. Restart OpenCode afterward to unload the plugin from any still-running instance.

## Tests

From the repository root:

```sh
npm test
python3 -B -m unittest discover -s tests -p 'test_*.py'
```

The first command uses Node's built-in test runner; `npm install` is unnecessary. Installer tests use temporary config directories and verify reinstall/repair behavior, settings preservation, existing JSON/JSONC config, and paths containing spaces.

After installing, optional live checks are:

```sh
python3 -B tests/smoke-test.py
python3 -B tests/tui-smoke-test.py
```

The server smoke test starts a temporary OpenCode server, creates/deletes a test session, and checks controls without producing model turns. The TUI test opens the slash-command menu in a temporary terminal (macOS/Linux). Live checks expect the default `defaultSessionEnabled: false` setting and an available `openai/gpt-6.1-sol` model.

## Repository layout

- `src/`: server plugin, continuation scheduler, TUI controls, and defaults.
- `commands/`: OpenCode command definition.
- `scripts/install.py`: dependency-free install, update, repair, and verification.
- `scripts/uninstall.py`: uninstall, optional settings purge, and dry-run preview.
- `tests/`: quota regressions, command behavior, installer tests, and live checks.

The repository contains no credentials, session history, or machine-specific config. The quota regression fixture includes only error text, usage percentages, and reset times.

## Share the repository

You can share a zip of this source folder (excluding `.git`), or create a commit and publish it to a Git remote. Recipients run `python3 scripts/install.py` from their copy; the installation has no dependency on your username or filesystem paths.

Once the source is committed, publish from the repository root using the GitHub CLI:

```sh
gh api user --jq .login
gh repo create opencode-codex-quota-continue --public --source=. --remote=origin --push
```

No remote URL is required for local installation or repair.
