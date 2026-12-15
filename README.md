# OMP Freehand

Freehand is a plugin for [OMP](https://github.com/can1357/oh-my-pi) that changes what the model sees and what tools it gets, without replacing OMP as the runtime. Model calls, permissions, retry and fallback, compaction execution, subagents and rendering all stay with OMP. Freehand adds a choice of prompt styles, reversible editing of the model's own context (a `freehand_context` tool and an editable transcript file), a context meter, and optional progress and context reminders that ride on requests OMP is already making.

Presets run on a spectrum from pure Freehand to stock OMP (see [Presets](#presets)). A preset is a starting point: every setting it sets can be changed per model, per role, by routing rule or for one session, and the result saved as a custom preset.

## Install

OMP loads the TypeScript entry directly. No build, Node.js installation or `npm install` is needed to run Freehand; Git must be on your PATH. Choose one installation method; loading both copies can register duplicate tools.

### From GitHub

```sh
omp plugin install github:nocthulhu/omp-freehand
omp plugin list
omp plugin doctor
```

Pin a release with `github:nocthulhu/omp-freehand#v1.0.5`. Run the same install command again to update. To uninstall, run `omp plugin uninstall omp-freehand`.

### OMP Marketplace

Add the catalog once, then install, update and remove the plugin through it:

```sh
omp plugin marketplace add nocthulhu/omp-freehand
omp plugin install omp-freehand@freehand-marketplace
omp plugin upgrade omp-freehand@freehand-marketplace
omp plugin uninstall omp-freehand@freehand-marketplace
```

To test an unpublished checkout, run `omp plugin marketplace add ./` from its root instead.

### Development link

To run from a working checkout, link its absolute path. Keep the folder in place while linked.

```sh
omp plugin link <absolute path to this folder>
omp plugin list
omp plugin doctor
```

### First run

Restart OMP and run `/freehand status`. Nothing is assigned by default: with no session preset, exact model or role config, or matching Models or Agents rule, Freehand leaves OMP untouched as stock OMP. Try `/freehand preset balanced` for this session only.

Settings are native OMP plugin settings. Inspect and change them with:

```sh
omp plugin config list omp-freehand --json
omp plugin config set omp-freehand agents "main=balanced"
```

or in Freehand's own screens (below). `omp plugin doctor` reports whether settings are being read through the native loader or the native CLI fallback; CLI fallback runs at startup and reload only, never per turn. Check `/freehand doctor` inside a session if settings seem not to apply.

## Recovery

If OMP will not start, open a terminal in the affected project and use the bundled script (Node and `omp` on `PATH`; add `--profile NAME` before the subcommand for a named profile):

```sh
node "<Freehand folder>/scripts/freehand.mjs" status
node "<Freehand folder>/scripts/freehand.mjs" disable   # also: enable
```

Restart OMP afterwards. Disabling stops the managed plugin from loading on the next launch; it does not delete saved settings or sessions. `status` reports what OMP has saved or resolved for that directory, not what a running session is using.

Without Node, `omp plugin disable omp-freehand` / `omp plugin enable omp-freehand` do the same job. If the plugin manager itself is unreachable, start `omp --no-extensions` for a one-off recovery session (omit any `-e` path for Freehand; this bypasses all auto-discovered extensions for that launch).

Presets apply only where something assigns one. With no session preset, exact model or role config, or matching Models or Agents rule, a target stays on stock OMP, so removing assignments returns that target to stock OMP; a saved feature value never selects a preset on its own.

## Presets

Thirteen built-ins, ordered from pure Freehand to stock OMP. `off` sits outside the spectrum and turns Freehand off for the target; `stock` leaves OMP untouched. No preset is a saved global default: one applies only where a session preset, exact model or role config, a Models rule or an Agents rule assigns it, and a target that nothing assigns runs stock OMP.

| Preset | Use it when |
|---|---|
| `unchained` | Shell only, nothing steering the model: no skills, full transcript, no reminders. |
| `freehand` | Freehand's descriptive prompt with shell, subagents and wait; the model keeps its own context. |
| `freehand-core` | `freehand` plus OMP's `read`, `grep` and `write`; compact skills, lazy MCP tools. |
| `freehand-omp` | Freehand prompt over all OMP tools; context cleanup only when it repays the cache rebuild; compact skills, lazy MCP tools. |
| `raw` | Raw prompt, OMP tools, last-resort compaction, no cues, cost-gated cleanup reminders; compact skills, lazy MCP tools. |
| `autonomous` | OMP tools with the Freehand prompt, adaptive telemetry and periodic cleanup reminders, for long unattended work with a person checking in; compact skills, lazy MCP tools. |
| `headless` | Non-interactive runs (CI, scripts): no UI telemetry, cost-gated context reminders; compact skills, lazy MCP tools. |
| `lite` | Small or cheap models: minimal prompt, core tools, no skills, lazy MCP tools, periodic cleanup reminders. |
| `worker` | Subagents: minimal prompt, OMP tools, quiet; compact skills, lazy MCP tools. |
| `balanced` | Everyday interactive default: minimal prompt, telemetry, progress and context reminders; compact skills, native MCP tools. |
| `guided` | OMP's normal prompt plus Freehand cues, progress updates and reminders. |
| `native` | OMP's normal prompt; Freehand tools available, widget telemetry, cost-gated cleanup reminders. |
| `stock` | OMP untouched: no Freehand hooks, prompt edits or tool overrides. |

Presets are capability tradeoffs to choose by what you want in a session, not rankings for any particular model. Reminder defaults follow the preset table in `/freehand guide`: progress updates are on for `freehand`, `freehand-core`, `freehand-omp`, `balanced` and `guided`, and off for the rest. Context reminders are adaptive for those five plus `headless`, `raw` and `native`, periodic for `autonomous` and `lite`, and off for the rest.

### How presets are built

Every setting in a preset follows one rule based on the preset's place on the Freehand to OMP spectrum, its scenario (interactive and watched, long unattended, headless, small model, or subagent), or both:

| Setting | Rule |
|---|---|
| Tool access | `bash` on Unchained and Pure Freehand; `hybrid` on Freehand + Basic Tools and for small models; `native` everywhere else. `bash` and `hybrid` trim only OMP's built-in tools; MCP servers' and other plugins' tools stay available. |
| Prompt style | `descriptive` on the first three Freehand rungs; `raw` on Raw; `freehand` on Freehand + OMP Tools, Autonomous and Headless; `minimal` for small models, subagents and Balanced; `normal` from Guided on. |
| Skill list | `off` on Unchained and for small models; `catalog` on Pure Freehand; `compact` on Freehand + Basic Tools, Freehand + OMP Tools, Raw, Autonomous, Headless, Subagent Worker and Balanced; `native` from Guided on (OMP's own `skillful` setting). |
| MCP tools | `lazy` on Freehand + Basic Tools, Freehand + OMP Tools, Raw, Autonomous, Headless, Lite and Subagent Worker; `native` everywhere else (`strict` is opt-in). |
| Memory tools | `lean` on the pure Freehand rungs and for small models and subagents; `native` from Freehand + OMP Tools on. |
| Context access | Transcript file where tools are bash only; tool plus file on Freehand + Basic Tools and Freehand + OMP Tools; tool everywhere else. |
| Transcript scope | `full` only on Unchained; `safe` everywhere else. |
| Auto-prune | `off` only on Unchained; `native` everywhere else. |
| Compaction | `freehand` on Unchained, Pure Freehand and Freehand + Basic Tools; `last-resort` on Raw; `native` everywhere else. The reserve stays at the default 95. |
| Todo reminders, TTSR, intent tracing, shell output | Off on the pure Freehand rungs (shell output raw there); native from Freehand + OMP Tools on. |
| Policy cues | On for `freehand`, `freehand-core`, `freehand-omp`, `autonomous`, `balanced`, `guided` and `native`. Off for `unchained`, `raw`, `headless`, `lite` and `worker`. |
| Telemetry | `meter` on the four Freehand rungs; `auto` on Raw and Balanced; `adaptive` for long unattended runs and on Guided; `ui` on Native; `manual` where the scenario is headless, a small model or a subagent. |
| Meter style | `freehand` where telemetry is meter; `percent` everywhere else. |
| Edit timing | `cache-aware` on Freehand + OMP Tools, for long unattended and headless runs, on Balanced and on Guided; `immediate` everywhere else (`cold-only` is opt-in). |
| Progress updates | On where a person watches an interactive session (Pure Freehand, Freehand + Basic Tools, Freehand + OMP Tools, Balanced, Guided); off everywhere else. Silent thresholds stay at the defaults. |
| Context reminders | `adaptive` in every main-session preset; `periodic` for long unattended runs (every 16 rounds) and small models (every 8 rounds); off on Unchained, Subagent Worker, Full OMP and Off. |
| Adaptive reminder repeat | Every 12 tool rounds on the Freehand rungs and Guided, 16 on Balanced and headless runs, 24 on Raw, 32 on Native, while cleanup still pays. `0` (no repeat) elsewhere. |
| All other settings | Schema defaults in every preset: project context kept, context edits enabled, media edits `drop`, essential discovery, pulse interval 8, pressure threshold 60, status bar on. |

A preset sets tool access, prompt style, skills, MCP tools, memory and telemetry. Fields a preset leaves open come from your saved feature settings, and you can override any of them for a model, role or session. `skillMode` and `mcpMode` are configurable per model, per role and per preset in `/freehand config` and in native plugin settings. `bash` and `hybrid` tool access trim only OMP's built-in tools: tools from MCP servers and other plugins stay available.

## Settings workspace and precedence

Bare `/freehand` (alias: `/freehand settings`) opens a fullscreen workspace with four tabs (**1 Targets**, **2 Presets**, **3 Config**, **4 Advanced**) and keeps the selected target and active-session summary visible throughout. In 1 Targets you pick an OMP model role or an exact model; 2 Presets lists the built-ins and your saved custom presets, with **Edit current config** first. Applying a preset only opens a draft in 3 Config, and nothing is saved until you review and confirm it there. Press **Ctrl+S** to open the review from the Config list or a value editor, then **Enter** to confirm. 4 Advanced holds this-session actions (meter details, transcript review and rollback, completion check), diagnostics, raw settings and routing rules, reload, and reset of all model and role configs. `/freehand menu` opens the same session actions as a quick menu. Where the interactive screen is unavailable, RPC hosts get native dialogs with the same actions and headless sessions get text status.

Precedence, highest first:

1. A session override (`/freehand preset <name>`, `/freehand agents`, `/freehand models`).
2. An exact model config, then an exact role config. They never merge; a config with zero overrides still shadows routing until removed. An agent's own roles apply whatever model the agent runs, including a fallback or a model chosen at spawn: `default` for the main agent and its `/tan` clones; for a sub-agent, the role OMP recorded when spawning it (`@slow` when asked for), then its name, then the `@role` its definition asks for (scout's `@smol`). Any other role applies only to sessions running the model it is bound to in OMP. A model config still comes first: when a retry fallback moves a session to a model with its own config, that config takes over for the remaining requests (its prompt text from the next prompt, as OMP keeps the prompt across fallback hops).
3. Routing rules: the first matching `models` rule, then the agent's entry in `agents`. Unlisted agents stay stock.
4. Saved feature settings, for the fields the chosen preset leaves open. They never select a preset.

With no session override, no exact config and no matching rule, a session runs stock OMP untouched, whatever feature settings are saved. An exact model or role config replaces the saved feature fields rather than filling them in, and a global `toolProfile=off` still applies as a safety floor. Switching models re-resolves at the next prompt: a session that becomes `stock` gets its native tools, prompt and settings back, and one that leaves `stock` starts Freehand fresh.

Custom presets are named combinations: `name=base+setting:value`, separated by `;` (for example `lean=freehand+compaction:native+editTiming:cache-aware`). A custom preset extends one built-in base (not `stock` or `off`) with concrete setting overrides; it cannot contain routing, tool discovery or permission grants. Manage them in **2 Presets** (`r` rename, `d`/`x` delete when unreferenced) or with `omp plugin config set omp-freehand customPresets "…"`.

```sh
omp plugin config set omp-freehand agents "main=freehand,task=worker,scout=stock"
omp plugin config set omp-freehand models "@smol=stock,*opus*=freehand-omp"
```

## Context tools and transcript

`freehand_context` lets the model inspect and trim its own tool results. Edits are journaled overlays: originals are kept and every edit is reversible. `drop` accepts 1–100 exact IDs in one batch, applies every applicable ID as a single reversible entry, and reports the skipped IDs by reason; it fails only when none can be dropped. `shorten`, `restore` and `reset` work the same way.

`freehand_context action="skills"` searches all verified skills locally in `catalog`, `compact`, `full` and `off` modes, with IDF-weighted token and light-stem ranking, informative-token multi-term filtering, project tie-breaking, and browse-mode family summaries. With `mcpMode=lazy`, `freehand_context action="mcp"` searches deferred MCP servers and enables them on demand (automatically yielding when OMP's `mcp.evalNamespaces` is active with `eval`); opt-in `mcpMode=strict` enforces per-session gating even when `mcp.evalNamespaces` is enabled.

The transcript file (`contextAccess=file|both`) is written beside the session's other artifacts as `local://freehand-transcript.json` (subagents in scope get their own `freehand-transcript.<agent>.json`). The model edits it directly; edits are adopted before the next request and at turn end. Invalid edits are rejected whole and reported; if the provider then rejects the request for shape reasons (HTTP 400/413/415/422, invalid request, tool pairing or validation errors), the adopted edit is reverted. Rate limits, 5xx, network errors and aborts revert nothing. Real messages are never reordered, and tool calls and their results are omitted together.

With `editTiming=cache-aware`, an edit is held while the prompt cache is warm (respecting OMP's keepalive / long-retention / idle-warming window and `provider.appendOnlyContext`) unless it touches only recent output or its rebuild cost pays back within the compaction-bounded expected remaining requests (10–100); `cold-only` holds edits until the cache cools, the model switches, or pressure crosses the threshold; `immediate` applies every edit at once. Adaptive context reminders use the same economics: they fire only when at least 8k tokens (or 2% of the window, if larger) of stale output can be removed and the cleanup pays for its cache rebuild, and they state the measured cost when catalog prices are known.

When a cleanup alert arrives, `freehand` asks the model to trim stale tool results in the transcript file. `freehand-core` and `freehand-omp` also expose `freehand_context` and explain how to use it. Set `cues=off` to remove this guidance without disabling adaptive reminders.

The meter (`telemetry=meter`) writes one neutral line per interval (turns, context use, tokens and cost when known) through OMP's native `tool_result` channel; it never adds advice. `cues=off` removes Freehand's policy line and any advice in pulses. Telemetry modes are `manual`, `auto`, `adaptive` (a cue only on a trigger: pressure, a cold-cache model switch, or a cleanup that pays back), `ui` (widget only, nothing model-facing) and `meter`.

Progress updates remind the main interactive session after a silent stretch (default: 5 consecutive silent responses or 60 seconds with at least one, up to 3 per user request; visible assistant text resets the counts). Context reminders are separate: `adaptive` as above, or `periodic` (the `autonomous` and `lite` preset defaults; every 16 completed assistant tool rounds, or 8 under `lite`). Both are passive: attached to the next existing request, with no new model call and no early stop. Neither runs in `stock`/`off` sessions, headless sessions, or subagents.

Compaction stays OMP's; Freehand only picks the trigger. `native` leaves OMP's settings alone. `freehand` sets a session-only fixed threshold of context window minus 16384 tokens. `last-resort` lets OMP compact at `compactionReserve` percent. Manual `/compact` and overflow recovery are native in all modes.

## Commands

| Command | What it does |
|---|---|
| `/freehand` | Open the settings workspace (or text status where no screen is available). |
| `/freehand menu` | Quick this-session actions: meter details, transcript review/rollback, range summary, completion check. |
| `/freehand configs` / `/freehand presets` | Open **1 Targets** / **2 Presets**. |
| `/freehand guide` | Try a preset for this session after reviewing its tradeoffs. |
| `/freehand explain` | Which preset won, what is applied, and why. |
| `/freehand preset <name>` | Session-only preset; `auto` returns to saved routing. Saved settings do not change. |
| `/freehand agents <list>` / `/freehand models <rules>` | Override saved routing for this process; `reset` returns to saved settings, `models none` clears. |
| `/freehand configure` | Native choices for session preferences and explicit effort grants. |
| `/freehand settings advanced` / `status` / `reload` | **4 Advanced**, applied-settings status, explicit reload of saved settings. |
| `/freehand explore` | Turn/batch groups, bounded original previews, history search, confirmed restore. |
| `/freehand telemetry ui\|adaptive\|meter` · `telemetry interval <n>` | Telemetry mode and cadence for this session. |
| `/freehand statusbar on\|off` | Show or hide the `FH:` status entry. |
| `/freehand compaction native\|last-resort` · `compaction reserve <n>` | Compaction policy and status. |
| `/freehand access tool\|file\|both` · `transcript safe\|full` | Context surface and transcript scope. |
| `/freehand transcript rollback` | Review the latest transcript transaction and confirm a rollback when reversible. |
| `/freehand prompt descriptive` · `prompt context on\|off` · `skills compact\|off` · `mcp lazy\|strict` · `editTiming cold-only` · `mediaEdits drop\|off` | Prompt, skill, MCP, edit timing and media edit controls for this session. |
| `/freehand tools custom` | Choose the tools for this session. Toggle rows, then apply or cancel. |
| `/freehand effort max` | Explicit exact-model effort permission. Presets and routing never grant effort. |
| `/freehand perf` / `/freehand doctor` / `/freehand status` | Local counters, native-settings diagnostics, applied preset and source. |
| `/freehand update` | Check GitHub Releases now and print the matching OMP upgrade command if a newer version is available. |

In an active Freehand session, run `/freehand tools custom` for a session-only on/off menu. Select a row to toggle it, then **Apply staged changes** or **Cancel**. The menu lists the tools OMP knows about, including MCP and extension tools. Tools disabled by OMP are visible but cannot be enabled here. OMP's wait/yield tools stay on when available; Freehand context and memory access follow their own settings. Select at least one tool to apply the custom profile. In headless mode use `/freehand tools custom read,bash` with exact names from `/freehand tools`.

## Settings reference

Defaults below are the schema defaults; most settings also accept `inherit`, which follows the selected preset and then the schema default (stock OMP behavior when nothing is assigned). Every setting is explained in the editor, in `/freehand settings advanced`, and in `omp plugin config list omp-freehand`.

| Setting | Default | Purpose |
|---|---|---|
| `agents` | `main` | Where Freehand applies and each agent's preset, e.g. `main=freehand,task=worker,scout=stock`. |
| `models` | empty | Per-model rules, e.g. `@smol=stock,*opus*=freehand`. Beats the agent's preset. |
| `customPresets` | empty | Named `base+setting:value` combinations, `;`-separated. |
| `targetConfigs` | empty | Exact model and role configs, managed in **1 Targets**. |
| `promptMode` | `inherit` | `normal` / `minimal` / `freehand` / `raw` / `descriptive`. An explicit native template takes precedence. |
| `promptProjectContext` | `true` | Keep project/user context (AGENTS, rules, workstation, memories) in the descriptive prompt. |
| `toolProfile` | `inherit` | `native` / `hybrid` (core OMP tools) / `bash` (bash plus OMP-native task tools) / `off`. `hybrid` and `bash` keep MCP servers' and other plugins' tools; only OMP built-ins are trimmed. Global `off` pauses Freehand’s filtering, prompt changes and native overrides; it takes precedence over presets and routing rules. |
| `skillMode` | `inherit` | `native` / `compact` / `catalog` / `full` / `off`. `native` leaves OMP's `skillful` setting untouched. `compact`, `catalog`, and `full` override OMP's `skillful=false` so skills never vanish: when `freehand_context action=skills` is active, `compact` and `full` show the compact index (no full descriptions duplicated alongside search) and `off` hides the prompt list while keeping `action=skills` searchable; when `freehand_context` is hidden (`contextAccess=file`), `compact`, `catalog`, and `full` keep the full prompt list. |
| `memoryMode` | `inherit` | `native` / `lean`; applies where memory tools are exposed. |
| `mcpMode` | `inherit` | `native` / `lazy` / `strict`. `lazy` holds top-level MCP server tools off the active tool list, yields automatically when OMP's `mcp.evalNamespaces` is active with `eval`, and lets the model enable servers on demand via `freehand_context action=mcp`. `strict` enforces per-session gating even when `mcp.evalNamespaces` is on. Both fail open when `freehand_context` is hidden (`contextAccess=file`). |
| `telemetry` | `inherit` | `manual` / `auto` / `adaptive` / `ui` / `meter`. |
| `telemetryInterval` | `8` | Completed turns between pulses or meter lines (1–128). |
| `pressureThreshold` | `60` | Context percent (0–95, step 5) at which adaptive telemetry adds a pulse. |
| `meterStyle` | `inherit` (`percent`) | `freehand` format or compact `percent` format. |
| `cues` | `inherit` (on) | `off` removes the policy line and pulse advice. |
| `progressUpdates` | `inherit` | Progress reminders in silent stretches, main interactive sessions only. |
| `progressSilentTurns` / `progressSilentSeconds` / `progressMaxReminders` | `5` / `60` / `3` | Silence thresholds (1–128 turns, 1–600 s) and per-request cap (1–10). |
| `contextReminders` | `inherit` | `off` / `adaptive` (cost-gated) / `periodic` (`autonomous` and `lite` defaults). |
| `contextReminderInterval` | `16` (`lite`: `8`) | Completed assistant tool rounds between periodic reminders (1–128). |
| `contextAccess` | `inherit` (`tool`) | `tool`: `freehand_context` only · `file`: transcript file only · `both`. |
| `transcriptScope` | `inherit` (`safe`) | `safe`: tool results, groups and notes · `full`: also user/assistant text. |
| `contextEditing` | `inherit` | `enabled` / `paused`; originals retained either way. |
| `editTiming` | `inherit` (`immediate`) | `immediate` / `cache-aware` (hold edits whose rebuild does not pay) / `cold-only` (hold until cache cools, model switches, or pressure threshold is crossed). |
| `mediaEdits` | `inherit` (`drop`) | `drop` (allow reversibly dropping image/snapcompact tool results while keeping raw media in branch history) / `off` (text-only edits; media results stay visible in `inspect` as non-editable). |
| `compaction` | `inherit` (`native`) | `native` / `freehand` (window − 16384) / `last-resort` (percent threshold). |
| `compactionReserve` | `95` | Percent (50–99) at which last-resort compaction triggers. |
| `reminders` | `inherit` (`native`) | OMP's own TODO reminders: `native` / `off`. Separate from progress/context reminders. |
| `ttsr` / `intentTracing` | `inherit` (`native`) | `off` disables them for the session only. |
| `bashOutput` | `inherit` (`native`) | `raw` disables the shell minimizer and output cap. |
| `autoPrune` | `inherit` (`native`) | `off` disables OMP's supersede-reads and useless-result pruning. |
| `discovery` | `inherit` | `essential` / `discoverable` tool discovery for `freehand_context` (startup). |
| `statusIndicator` | `true` | `FH:` status-bar entry showing the active preset. |
| `quietStartup` | `true` | Suppress the routine startup notice. |
| `updateCheck` | `true` | Check GitHub Releases in the background (cached 24h) on interactive main session start and print the matching OMP upgrade command when a newer release exists. Set `false` (or `OMP_FREEHAND_NO_UPDATE_CHECK=1`) to disable automatic checks; `/freehand update` always works on demand. |
| `promptCache` | `true` | Cache Freehand's own prompt/skill rewriting within a session. Provider cache is unaffected. |

## Scripts

Not needed at runtime:

- `node scripts/freehand.mjs status|disable|enable`: recovery and managed-plugin changes (above).
- `npm run bench:local`: synthetic local CPU numbers only; no token savings claimed.
- `npm run bench:omp -- …` (`scripts/benchmark-omp.mjs`): external comparison runner. It prints a plan and spawns nothing by default; only an explicit `--execute` with `--model` makes model calls, in disposable profiles, with before/after hashes of your user config files, which it never writes.
- `npm run check:result -- -- <command> [args...]` (`scripts/check-omp-result.mjs`): the completion-check validator as a standalone CLI; one JSON receipt, exit 0 pass / 1 fail / 124 timeout / 126 unsupported / 127 not found / 2 usage. The command runs directly, with no shell.

OMP owns model calls, permissions, compaction execution, subagents and rendering. Freehand builds on those native surfaces (prompt projection, reversible context overlays, the transcript file, reporting, optional reminders); it has no subagent budget, model router or UI engine of its own.

For live checks against a real OMP install, see [docs/LIVE_TEST.md](docs/LIVE_TEST.md). Draft requests for upstream OMP contracts Freehand would use are in [docs/UPSTREAM.md](docs/UPSTREAM.md).

## Development

Use Node.js 22.19 or newer and `npm ci` for development. The plugin has no runtime dependencies.

- `npm test`: the test suite (Node 22+, no install needed).
- `npm run typecheck`: strict `tsc` over `src/`. Host modules are declared in `types/omp-host.d.ts`.
- `npm run format` / `npm run format:check`: Prettier.

Run the full platform checks locally. Both commands run type checking, formatting, tests and a Marketplace install/configuration/uninstall check in a disposable OMP profile.

- Linux: run `npm run test:linux` with Docker Desktop (Linux containers) or Docker Engine. The build downloads Node 22, npm dependencies and a checksum-verified OMP 19.5.1 binary. Tests run offline in a temporary Linux x64 container.
- macOS: on a Mac with Node 22 and OMP on PATH, run `npm ci` then `npm run test:macos`. The script checks the OS before running. A Linux container on a Mac is not a macOS test.

Sources use only erasable TypeScript syntax (no enums, namespaces or parameter properties) because OMP strips types instead of compiling them.

Layout:

- `src/index.ts`: plugin entry; wires host services into `src/core.ts`, which builds the runtime.
- `src/runtime/`: session lifecycle, hooks, the `freehand_context` tool and the `/freehand` command. Each module exports a `createX(deps)` function; `runtime/context.ts` defines the shared runtime type.
- `src/settings/`: preset tables, setting resolution, model and role routing, custom presets, native settings IO, and the settings workspace and config editor. `src/settings.ts` is its public entry.
- `src/transcript/`: the editable transcript file: building, parsing, adopting edits and range replacement. `src/transcript.ts` is its public entry.
- Other `src/*.ts` files are single-purpose modules: prompt rewriting (`prompt.ts`), context replay (`context.ts`), cache economics (`context-economics.ts`), reminders, telemetry and meter (`resources.ts`), UI dialogs (`ui.ts`), the host adapter (`native.ts`).
- `tests/`: `node:test` files; `tests/helpers/freehand-host.mjs` is a fake host for end-to-end plugin tests.

## License

[MIT](LICENSE)
